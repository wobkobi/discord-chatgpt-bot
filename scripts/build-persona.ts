// scripts/build-persona.ts
// Builds a persona from DiscordChatExporter JSON exports: an example bank of the person's real
// exchanges with embeddings (persona-examples.json), and with --describe a draft persona file
// (persona.draft.json) whose description, styleRules and optional caricature the model writes
// from their messages, for review before it becomes persona.json.
//
//   npx tsx scripts/build-persona.ts --export <folder> --user <id|name> --out <folder>
//     [--describe] [--notes "<caricature notes>"] [--name <display name>] [--max 3000]
//     [--model <chat model>]

import { encodeVector } from "@/services/exampleBank";
import type { ExampleBankFile } from "@/types/exampleBank";
import { getOptional, getRequired } from "@/utils/env";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import OpenAI from "openai";
import path from "path";
import { parseArgs } from "util";
import {
  collectExchanges,
  type DceExport,
  exchangeText,
  resolveTarget,
  type TimedExchange,
  typingStats,
  type TypingStats,
} from "./lib/dceExchanges";

const EMBEDDING_MODEL = "text-embedding-3-small";
/** 512 of the model's 1536 dimensions: a third of the file size for little loss in ranking. */
const EMBEDDING_DIMENSIONS = 512;
/** Inputs per embeddings request; far under the API's 2048-input and 300k-token caps. */
const EMBED_BATCH = 256;
/** Reply bursts shown to the model when drafting the description. */
const DESCRIBE_SAMPLE = 400;
const DEFAULT_DRAFT_MODEL = "gpt-6.1-terra";

const { values: args } = parseArgs({
  options: {
    export: { type: "string" },
    user: { type: "string" },
    out: { type: "string" },
    name: { type: "string" },
    max: { type: "string", default: "3000" },
    describe: { type: "boolean", default: false },
    notes: { type: "string" },
    model: { type: "string" },
  },
});

/**
 * Read every .json file in the export folder (not recursive).
 * @param folder - Folder holding DiscordChatExporter JSON files.
 * @returns The parsed exports.
 * @throws {Error} When the folder has no export files.
 */
function readExports(folder: string): DceExport[] {
  const files = readdirSync(folder).filter((f) => f.toLowerCase().endsWith(".json"));
  const exports = files
    .map((f) => JSON.parse(readFileSync(path.join(folder, f), "utf-8")) as DceExport)
    .filter((e) => Array.isArray(e.messages));
  if (!exports.length) throw new Error(`No DiscordChatExporter JSON files in ${folder}`);
  console.log(`Read ${exports.length} channel export(s) from ${folder}`);
  return exports;
}

/**
 * Embed every exchange in batches, logging progress.
 * @param openai - Client.
 * @param texts - Text per exchange.
 * @returns base64 vectors in input order.
 */
async function embedAll(openai: OpenAI, texts: string[]): Promise<string[]> {
  const out: string[] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH) {
    const batch = texts.slice(start, start + EMBED_BATCH);
    const res = await openai.embeddings.create({
      model: EMBEDDING_MODEL,
      input: batch,
      dimensions: EMBEDDING_DIMENSIONS,
    });
    // The API returns one entry per input with its index; order by it rather than trusting position
    const sorted = [...res.data].sort((a, b) => a.index - b.index);
    out.push(...sorted.map((d) => encodeVector(d.embedding)));
    console.log(`  embedded ${Math.min(start + EMBED_BATCH, texts.length)}/${texts.length}`);
  }
  return out;
}

/**
 * Pick `count` items at random without replacement.
 * @param items - Pool.
 * @param count - How many.
 * @returns The sample.
 */
function sample<T>(items: readonly T[], count: number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, count);
}

/**
 * Ask the chat model for a persona description, and a caricature when notes are given.
 * @param openai - Client.
 * @param name - The person's display name.
 * @param exchanges - Their exchanges.
 * @param stats - Measured typing habits, passed so the description states them exactly.
 * @param notes - Caricature notes from --notes, if any.
 * @returns The drafted fields.
 */
async function draftDescription(
  openai: OpenAI,
  name: string,
  exchanges: TimedExchange[],
  stats: TypingStats,
  notes: string | undefined,
): Promise<{ baseDescription: string; caricature?: string }> {
  const model = args.model ?? getOptional("OPENAI_MODEL", DEFAULT_DRAFT_MODEL);
  const replies = sample(exchanges, DESCRIBE_SAMPLE).map(
    (ex) => `- ${ex.reply.replace(/\n/g, " / ")}`,
  );
  const pct = (n: number): string => `${Math.round(n * 100)}%`;
  const system = [
    `You write persona descriptions for a Discord bot that imitates a real person, ${name}, from their messages.`,
    'Write in the second person ("You are ...", "You type ..."), plain text, no markdown, 200-350 words. Be concrete: quote their actual phrases, slang and emoji.',
    "Cover: capitalisation and punctuation; message length and whether they send several short messages; slang, misspellings, emoji and catchphrases; topics they care about and their opinions; how they react to teasing, questions and requests for help; and a short list of things they never do (for example long paragraphs, bullet lists, offering help like an assistant).",
    "Describe how they write and who they come across as. Do not invent facts about their life that the messages do not show.",
    notes
      ? 'Also write "caricature": 80-200 words naming which of their real traits to exaggerate well past life-size for comedy, merged with the user\'s notes. It sits on top of the description, so do not repeat the description; only say what gets turned up.'
      : "",
    `Reply with a JSON object: {"baseDescription": "..."${notes ? ', "caricature": "..."' : ""}}.`,
  ]
    .filter(Boolean)
    .join("\n");
  const user = [
    `Measured over ${stats.lines} lines: ${pct(stats.lowercase)} all lowercase, ${pct(stats.trailingPeriod)} end in a full stop, ${pct(stats.dashes)} use a dash, median message ${stats.medianReplyChars} characters.`,
    notes ? `Caricature notes from the user:\n${notes}` : "",
    `${replies.length} of ${name}'s messages (" / " joins a burst sent together):`,
    ...replies,
  ]
    .filter(Boolean)
    .join("\n");

  console.log(`Drafting the description with ${model}...`);
  const reasoning = /^(?:o\d|gpt-[56])/i.test(model);
  const res = await openai.chat.completions.create({
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    response_format: { type: "json_object" },
    ...(reasoning ? { reasoning_effort: "low" as const } : { temperature: 0.7 }),
    max_completion_tokens: 8000,
  });
  const parsed = JSON.parse(res.choices[0]?.message.content ?? "{}") as {
    baseDescription?: string;
    caricature?: string;
  };
  if (!parsed.baseDescription) throw new Error("The model returned no baseDescription");
  return { baseDescription: parsed.baseDescription, caricature: parsed.caricature };
}

void (async () => {
  if (!args.export || !args.user || !args.out) {
    console.error(
      "Usage: npx tsx scripts/build-persona.ts --export <folder> --user <id|name> --out <folder> [--describe] [--notes <text>] [--name <name>] [--max 3000] [--model <model>]",
    );
    process.exit(1);
  }
  const max = Number(args.max);
  if (!Number.isInteger(max) || max < 1) throw new Error("--max must be a positive whole number");
  if (args.notes && !args.describe) throw new Error("--notes needs --describe");

  const exports = readExports(args.export);
  const target = resolveTarget(exports, args.user);
  const name = args.name ?? target.name;
  const ownMessages = exports
    .flatMap((e) => e.messages)
    .filter((m) => m.author.id === target.id).length;
  const exchanges = collectExchanges(exports, target.id, max);
  if (!exchanges.length) throw new Error(`No usable messages from ${name} in the export`);
  const stats = typingStats(exchanges);

  console.log(`\n${name} (${target.id}): ${ownMessages} messages > ${exchanges.length} exchanges`);
  console.log(
    `  with context: ${exchanges.filter((e) => e.context.length).length}, median reply ${stats.medianReplyChars} chars`,
  );
  console.log("\nFive random exchanges, to check the grouping:");
  for (const ex of sample(exchanges, 5)) console.log(`\n${exchangeText(ex, name)}`);
  console.log("");

  const openai = new OpenAI({ apiKey: getRequired("OPENAI_API_KEY") });
  mkdirSync(args.out, { recursive: true });

  const vectors = await embedAll(
    openai,
    exchanges.map((ex) => exchangeText(ex, name)),
  );
  const bank: ExampleBankFile = {
    version: 1,
    embeddingModel: EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    builtAt: new Date().toISOString(),
    name,
    examples: exchanges.map(({ context, reply }, i) => ({ context, reply, vec: vectors[i]! })),
  };
  const bankFile = path.join(args.out, "persona-examples.json");
  writeFileSync(bankFile, JSON.stringify(bank));
  console.log(`Wrote ${bankFile}`);

  if (args.describe) {
    const drafted = await draftDescription(openai, name, exchanges, stats, args.notes);
    // Rules switch on only for habits the person shows nearly always, or nearly never
    const draft = {
      comment: "Review and edit, then save as persona.json beside persona-examples.json.",
      cloneUserId: target.id,
      name,
      styleRules: {
        lowercase: stats.lowercase >= 0.85,
        stripTrailingPeriod: stats.trailingPeriod <= 0.1,
        stripDashes: stats.dashes <= 0.01,
      },
      baseDescription: drafted.baseDescription,
      ...(drafted.caricature ? { caricature: drafted.caricature } : {}),
    };
    const draftFile = path.join(args.out, "persona.draft.json");
    writeFileSync(draftFile, `${JSON.stringify(draft, null, 2)}\n`);
    console.log(`Wrote ${draftFile}`);
  }
})().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
