// scripts/build-persona.ts
// Builds a persona from DiscordChatExporter JSON exports: an example bank of the person's real
// exchanges with embeddings (persona-examples.json), and with --describe a draft persona file
// (persona.draft.json) whose description, styleRules and optional caricature the model writes
// from their messages, for review before it becomes persona.json. --describe-only redrafts
// the persona file without rebuilding the bank.
//
//   npx tsx scripts/build-persona.ts --export <folder> --user <id|name> --out <folder>
//     [--describe | --describe-only] [--notes "<caricature notes>"] [--name <display name>] [--max 3000]
//     [--model <chat model>]

import { encodeVector } from "@/services/exampleBank";
import type { BankSource, ExampleBankFile } from "@/types/exampleBank";
import {
  collectExchanges,
  type DceExport,
  DceExportParser,
  exchangeText,
  newestId,
  resolveTarget,
  type TimedExchange,
  typingStats,
  type TypingStats,
} from "@/utils/dceExchanges";
import { getOptional, getRequired } from "@/utils/env";
import { createReadStream, mkdirSync, readdirSync, writeFileSync } from "fs";
import OpenAI from "openai";
import path from "path";
import { parseArgs } from "util";

const EMBEDDING_MODEL = "text-embedding-3-small";
/** 512 of the model's 1536 dimensions: a third of the file size for little loss in ranking. */
const EMBEDDING_DIMENSIONS = 512;
/** Inputs per embeddings request; far under the API's 2048-input and 300k-token caps. */
const EMBED_BATCH = 256;
/**
 * Exchanges shown to the model when drafting the description: mostly ones with context and a
 * reply long enough to carry an opinion or a joke, where character shows, plus random ones
 * for the everyday texture. Short context-free replies ("lol", "oh") say little about who
 * someone is.
 */
const DESCRIBE_SUBSTANTIVE = 220;
const DESCRIBE_RANDOM = 100;
/** Shortest reply counted as substantive. */
const SUBSTANTIVE_REPLY_CHARS = 25;
const DEFAULT_DRAFT_MODEL = "gpt-6.1-terra";

const { values: args } = parseArgs({
  options: {
    export: { type: "string" },
    user: { type: "string" },
    out: { type: "string" },
    name: { type: "string" },
    max: { type: "string", default: "3000" },
    describe: { type: "boolean", default: false },
    "describe-only": { type: "boolean", default: false },
    notes: { type: "string" },
    model: { type: "string" },
  },
});

/**
 * Stream one export file through {@link DceExportParser}. The stream's utf-8 decoding keeps a
 * character split across chunks whole.
 * @param file - Path to the export.
 * @returns The parsed export.
 * @throws {Error} Naming the file, when it is unreadable or not an export.
 */
async function readExport(file: string): Promise<DceExport> {
  const parser = new DceExportParser();
  try {
    for await (const chunk of createReadStream(file, { encoding: "utf-8" })) {
      parser.push(chunk as string);
    }
    return parser.finish();
  } catch (err) {
    throw new Error(`Could not read ${file}: ${(err as Error).message}`, { cause: err });
  }
}

/**
 * Read every .json file in the export folder (not recursive).
 * @param folder - Folder holding DiscordChatExporter JSON files.
 * @returns The parsed exports.
 * @throws {Error} When the folder has no export files, or one cannot be read.
 */
async function readExports(folder: string): Promise<DceExport[]> {
  const files = readdirSync(folder).filter((f) => f.toLowerCase().endsWith(".json"));
  const exports: DceExport[] = [];
  for (const f of files) {
    const parsed = await readExport(path.join(folder, f));
    console.log(`Read ${parsed.messages.length} messages from ${f}`);
    exports.push(parsed);
  }
  if (!exports.length) throw new Error(`No DiscordChatExporter JSON files in ${folder}`);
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
  const substantive = exchanges.filter(
    (ex) => ex.context.length && ex.reply.length >= SUBSTANTIVE_REPLY_CHARS,
  );
  const picked = new Set(sample(substantive, DESCRIBE_SUBSTANTIVE));
  for (const ex of sample(exchanges, DESCRIBE_RANDOM + DESCRIBE_SUBSTANTIVE)) {
    if (picked.size >= DESCRIBE_SUBSTANTIVE + DESCRIBE_RANDOM) break;
    picked.add(ex);
  }
  const shown = [...picked].sort((a, b) => a.at - b.at).map((ex) => exchangeText(ex, name));
  const pct = (n: number): string => `${Math.round(n * 100)}%`;
  const system = [
    `You write the character sheet for a Discord bot that imitates a real person, ${name}, in their friend group's server. The bot already gets hundreds of their real messages as examples, so it can copy their spelling, slang and message length from those. Your job is the part examples alone don't carry: who ${name} is.`,
    `Read the exchanges (other people's lines, then ${name}'s reply) and write it in the second person ("You are ...", "You always ..."), plain text, no markdown, 300-450 words. Cover:`,
    "- Their role in the group: instigator, hype man, contrarian, the one everyone roasts, the mum friend, the chaos goblin, and so on. Their energy and attitude.",
    "- Their sense of humour: what kind of jokes, bits and running gags they do, and how mean, dark, dry or absurd it gets.",
    "- Hot takes, strong opinions, obsessions and pet hates, with their actual words.",
    "- How they treat specific friends, by the usernames in the exchanges: who they roast, back up, flirt with, argue with, or defer to.",
    "- What gets them hyped, annoyed, defensive or soft, and how each sounds.",
    "- Signature phrases and reactions, quoted.",
    "- One short paragraph on typing habits only (caps, punctuation, bursts), since the examples show the rest.",
    'Be specific and vivid, and commit: write what they do, not what they sometimes might do. No hedges like "can also be" or "occasionally" unless it is genuinely rare. Keep their edge: if they are crude, rude, petty or unhinged, say so plainly rather than softening it. Do not add rules about what they don\'t do, except one closing line saying they never sound like an AI assistant (no polished paragraphs, bullet lists or offers of help).',
    "Only use what the messages show; don't invent facts about their life.",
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
    `${shown.length} exchanges, oldest first, each ending with ${name}'s reply (a burst sent together is one reply on several lines):`,
    shown.join("\n---\n"),
  ]
    .filter(Boolean)
    .join("\n\n");

  console.log(`Drafting the description with ${model}...`);
  const reasoning = /^(?:o\d|gpt-[56])/i.test(model);
  const res = await openai.chat.completions.create({
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    response_format: { type: "json_object" },
    ...(reasoning ? { reasoning_effort: "medium" as const } : { temperature: 0.8 }),
    max_completion_tokens: 8000,
  });
  const parsed = JSON.parse(res.choices[0]?.message.content ?? "{}") as {
    baseDescription?: string;
    caricature?: string;
  };
  if (!parsed.baseDescription) throw new Error("The model returned no baseDescription");
  return { baseDescription: parsed.baseDescription, caricature: parsed.caricature };
}

/**
 * Each exported channel with its newest message, so the bot can fetch what was posted after
 * the export. An export without a channel ID is left out and gets no catch-up.
 * @param exports - Parsed export files.
 * @returns The sources.
 */
function bankSources(exports: DceExport[]): BankSource[] {
  const sources: BankSource[] = [];
  for (const e of exports) {
    const lastMessageId = newestId(e.messages.map((m) => m.id));
    if (e.channel?.id && lastMessageId) sources.push({ channelId: e.channel.id, lastMessageId });
    else console.warn("An export has no channel ID; the bot can't catch up on that channel");
  }
  return sources;
}

/**
 * Embed every exchange and write persona-examples.json.
 * @param openai - Client.
 * @param name - Name the clone's replies are labelled with, in the bank and its embeddings.
 * @param exchanges - The exchanges.
 * @param outDir - Folder to write into.
 * @param sources - Each exported channel and its newest message, where the bot resumes reading.
 */
async function writeBank(
  openai: OpenAI,
  name: string,
  exchanges: TimedExchange[],
  outDir: string,
  sources: BankSource[],
): Promise<void> {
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
    sources,
    examples: exchanges.map(({ context, reply }, i) => ({ context, reply, vec: vectors[i]! })),
  };
  const bankFile = path.join(outDir, "persona-examples.json");
  writeFileSync(bankFile, JSON.stringify(bank));
  console.log(`Wrote ${bankFile}`);
}

void (async () => {
  if (!args.export || !args.user || !args.out) {
    console.error(
      "Usage: npx tsx scripts/build-persona.ts --export <folder> --user <id|name> --out <folder> [--describe | --describe-only] [--notes <text>] [--name <name>] [--max 3000] [--model <model>]",
    );
    process.exit(1);
  }
  const max = Number(args.max);
  if (!Number.isInteger(max) || max < 1) throw new Error("--max must be a positive whole number");
  if (args.notes && !args.describe && !args["describe-only"]) {
    throw new Error("--notes needs --describe or --describe-only");
  }

  const exports = await readExports(args.export);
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

  const describeOnly = args["describe-only"];
  if (!describeOnly) await writeBank(openai, name, exchanges, args.out, bankSources(exports));

  if (args.describe || describeOnly) {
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
