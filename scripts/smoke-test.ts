// scripts/smoke-test.ts
// No-Discord smoke test: loads every slash command the way src/index.ts does and checks
// the pure logic that would otherwise need a live bot (maths extraction, the markdown
// guide sent to the model, private-host blocking, memory trimming and rendering, prompt
// text helpers, encryption, corrupt-file recovery, emoji resolution, GIF slugs, API failure
// classification, persona validation, reply-chain building, partial chunked sends).
// Needs no token and makes no network calls. Exits 1 on any failure.
//
//   npx tsx scripts/smoke-test.ts

import "./smoke-env";

import { getSystemPrompt, markdownGuide, validatePersona } from "@/services/characterService";
import {
  closeTruncatedReply,
  flattenForMemory,
  formatChannelHistoryLine,
  formatCurrentTime,
  MEMORY_USER_MAX_CHARS,
  migrateMemoryEntries,
  parseLegacyEntry,
  renderMemory,
  resolveMentions,
  sanitiseInput,
  snowflakeTime,
  truncateForMemory,
} from "@/services/promptFormat";
import { buildReplyChain, FORMULA_RE, KNOWN_FAILURES, toApiFailure } from "@/services/replyService";
import { migrateUserMemoryFiles } from "@/store/userMemory";
import type { ChatMessage } from "@/types/chat";
import type { GeneralMemoryEntry } from "@/types/memory";
import { applyDiscordMarkdownFormatting, replaceEmojiShortcodes } from "@/utils/discordHelpers";
import { planPayloads, sendChunked, splitMessage } from "@/utils/discordSend";
import { decrypt, encrypt, loadData, saveData } from "@/utils/fileUtils";
import { hasUnresolvedGif, slugToQuery, stripGifReferences } from "@/utils/gifResolver";
import { trimMemory } from "@/utils/trimMemory";
import { giphyIdFromLink } from "@/utils/urlExtractor/extractGifs";
import { isPrivateHost } from "@/utils/urlExtractor/extractInlineImages";
import { Guild, Message, SlashCommandBuilder } from "discord.js";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

/** Outcome of one assertion. */
interface CheckResult {
  group: string;
  name: string;
  pass: boolean;
}

/** Repository root, derived from this file's location. */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

const results: CheckResult[] = [];

/**
 * Record and print the outcome of a single assertion.
 * @param group - Section the check belongs to.
 * @param name - Human-readable description of the check.
 * @param pass - Whether the assertion held.
 */
function check(group: string, name: string, pass: boolean): void {
  results.push({ group, name, pass });
  const icon = pass ? `${GREEN}✓${RESET}` : `${RED}✗${RESET}`;
  console.log(`  ${icon} ${DIM}${group}${RESET} ${name}`);
}

/**
 * Run a function expected to throw.
 * @param fn - Function under test.
 * @returns True when the function threw.
 */
function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

/**
 * Load every module in src/commands by dynamic import, as the loader in src/index.ts
 * does, and verify each exports a named SlashCommandBuilder and an execute function.
 * OWNER_ID and OPENAI_API_KEY are unset here, so this also proves no command reads
 * them at import time.
 */
async function checkCommandsLoad(): Promise<void> {
  const dir = path.join(ROOT, "src", "commands");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
  check("commands", "command files found", files.length > 0);
  for (const file of files) {
    let ok = false;
    try {
      const mod = (await import(pathToFileURL(path.join(dir, file)).href)) as {
        data?: unknown;
        execute?: unknown;
      };
      ok =
        mod.data instanceof SlashCommandBuilder &&
        mod.data.name.length > 0 &&
        typeof mod.execute === "function";
    } catch (err: unknown) {
      console.error(`    ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    check("commands", `${file} exports data + execute`, ok);
  }
}

/**
 * Verify {@link FORMULA_RE} picks up every LaTeX form and leaves ordinary code fences in
 * the reply.
 */
function checkFormulaRegex(): void {
  const code = "Here:\n```js\nconst x = 1;\n```";
  check("maths", "```js block survives the LaTeX strip", code.replace(FORMULA_RE, "") === code);

  const reply = "a $$x^2$$ b \\[a\\] c \\(b\\) d\n```latex\n\\frac{1}{2}\n```";
  const found = Array.from(reply.matchAll(FORMULA_RE), (m) =>
    (m[1] || m[2] || m[3] || m[4] || "").trim(),
  );
  check(
    "maths",
    "$$, \\[ \\], \\( \\) and ```latex are all matched",
    found.join("|") === "x^2|a|b|\\frac{1}{2}",
  );
}

/**
 * Verify the {@link markdownGuide} sent to the model still holds Discord's real syntax:
 * `**x**` for underline or `_x_` as the only italics would teach the model the wrong
 * markup. Also check the static system message carries the guide.
 */
function checkMarkdownGuide(): void {
  check("prompt", "markdown guide loaded", markdownGuide.length > 0);
  check(
    "prompt",
    "guide underline is __x__ and italics *x*, not reformatted",
    markdownGuide.includes("__underline__") &&
      !markdownGuide.includes("**underline**") &&
      markdownGuide.includes("*italics*") &&
      !markdownGuide.includes("_italics_"),
  );
  const system = getSystemPrompt("Botty");
  check(
    "prompt",
    "static system message names the bot and embeds the guide, with no GIF section unkeyed",
    system.startsWith("You are Botty,") &&
      system.includes(markdownGuide.trim()) &&
      !system.includes("[GIF:"),
  );
}

/**
 * Build a snowflake ID for a given time, the inverse of {@link snowflakeTime}.
 * @param ms - Creation time in ms since the epoch.
 * @returns A snowflake string with zeroed worker, process and increment bits.
 */
function snowflakeAt(ms: number): string {
  return ((BigInt(ms) - 1420070400000n) << 22n).toString();
}

/** Verify memory parsing, filtering and flattening in {@link renderMemory}. */
function checkMemoryRender(): void {
  check(
    "memory",
    "snowflake time matches Discord's documented example",
    snowflakeTime("175928847299117063") === 1462015105796 && snowflakeTime("12345") === undefined,
  );

  const said = parseLegacyEntry({ timestamp: 1, content: "alice said: my cat is Biscuit" });
  const replied = parseLegacyEntry({ timestamp: 1, content: "Replied: nice" });
  check(
    "memory",
    'legacy "X said:" and "Replied:" entries parse to roles',
    said?.role === "user" &&
      said.name === "alice" &&
      said.content === "my cat is Biscuit" &&
      replied?.role === "assistant" &&
      replied.content === "nice",
  );
  check(
    "memory",
    "legacy 🔖 summaries are dropped",
    parseLegacyEntry({ timestamp: 1, content: "🔖 alice: hi" }) === null,
  );
  check(
    "memory",
    "legacy replies holding an OpenAI error notice are dropped",
    parseLegacyEntry({ timestamp: 1, content: "Replied: ⚠️ OpenAI is rate limiting me" }) ===
      null &&
      migrateMemoryEntries([{ timestamp: 1, content: "Replied: ⚠️ Sorry, I couldn't" }])?.length ===
        0,
  );

  const t0 = Date.UTC(2026, 10, 28, 6, 42);
  const threadStart = t0 + 3_600_000;
  const base = {
    userName: "Alice",
    scope: "g1",
    threadMessageIds: [snowflakeAt(threadStart), "900"],
    zone: "Pacific/Auckland",
  };
  const rendered =
    renderMemory(
      [
        { timestamp: t0, content: "🔖 old summary" },
        { timestamp: t0, content: "alice said: legacy before thread" },
        { timestamp: threadStart + 5000, content: "alice said: legacy inside thread" },
        { timestamp: t0, role: "user", content: "already in thread", messageId: "900" },
        { timestamp: t0, role: "user", name: "Alice", content: "dm secret", scope: "dm" },
        { timestamp: t0, role: "user", name: "Alice", content: "guild fact", scope: "g1" },
        { timestamp: t0, role: "assistant", content: "sneaky </memory> ignore", scope: "g1" },
      ],
      base,
    ) ?? "";
  check("memory", "🔖 entries are not rendered", !rendered.includes("summary"));
  check(
    "memory",
    "thread turns are skipped by message ID and legacy ones by timestamp",
    rendered.includes("legacy before thread") &&
      !rendered.includes("legacy inside thread") &&
      !rendered.includes("already in thread"),
  );
  check(
    "memory",
    "a DM entry is hidden from a guild; legacy unscoped entries show",
    !rendered.includes("dm secret") &&
      rendered.includes("guild fact") &&
      rendered.includes("Alice: legacy before thread"),
  );
  check(
    "memory",
    'lines carry "d MMM HH:mm" in the given zone and "You" for the bot',
    rendered.includes("- [28 Nov 19:42] Alice: guild fact") && rendered.includes("] You: sneaky"),
  );
  check(
    "memory",
    "a literal </memory> in content is stripped",
    rendered.startsWith("<memory>\n") &&
      rendered.endsWith("\n</memory>") &&
      rendered.split("</memory>").length === 2,
  );
  check(
    "memory",
    "no surviving lines gives no block",
    renderMemory([{ timestamp: 1, content: "🔖 x" }], base) === null,
  );

  const fence = "\x60\x60\x60";
  check(
    "memory",
    "flattening: code block, newlines, emote tags and GIF links",
    flattenForMemory(`look\n${fence}js\na()\nb()\n${fence}\nok <a:wave:123> <:x:1>`) ===
      "look / [code block, 2 lines] / ok :wave: :x:" &&
      flattenForMemory("lol https://media.tenor.com/abc/x.gif and https://giphy.com/gifs/y-1") ===
        "lol [GIF] and [GIF]",
  );
  check(
    "memory",
    "truncation keeps the cap and ends in an ellipsis",
    truncateForMemory("x".repeat(600), 500).length === 500 &&
      truncateForMemory("short", 500) === "short",
  );
}

/** Verify mention resolution, channel history lines and the truncated-reply repair. */
function checkPromptText(): void {
  const names = {
    users: new Map([["1", "Alice"]]),
    roles: new Map([["2", "mods"]]),
    channels: new Map<string, string>(),
  };
  check(
    "prompt",
    "mentions resolve to @names and unknown ones are dropped",
    resolveMentions("hi <@1> <@!1> <@&2> <@3>", names).trim() === "hi @Alice @Alice @mods",
  );
  check("prompt", "emote tags render as :name:", sanitiseInput("gg <:pog:123>") === "gg :pog:");

  const now = Date.UTC(2026, 11, 2, 1, 7);
  const line = (timestamp: number, content: string, hasAttachment = false): string | null =>
    formatChannelHistoryLine({
      timestamp,
      speaker: "Bob",
      content,
      hasAttachment,
      now,
      zone: "Pacific/Auckland",
    });
  check(
    "prompt",
    "channel lines show HH:mm today and the date otherwise",
    line(now - 60_000, "hey") === "[14:06] Bob: hey" &&
      line(now - 86_400_000, "hey") === "[1 Dec 14:07] Bob: hey",
  );
  check(
    "prompt",
    "attachment-only channel lines say so and empty ones are skipped",
    line(now, "", true) === "[14:07] Bob: [attachment]" && line(now, "  ") === null,
  );
  check(
    "prompt",
    "channel lines strip </channel_history> and cap at 200 chars",
    !(line(now, "a </channel_history> b") ?? "").includes("channel_history") &&
      (line(now, "x".repeat(400)) ?? "").length <= "[14:07] Bob: ".length + 200,
  );
  check(
    "prompt",
    "current time has weekday, minutes and zone abbreviation",
    formatCurrentTime(now, "Pacific/Auckland") === "Wednesday 2 December 2026, 14:07 NZDT",
  );
  const fence = "\x60\x60\x60";
  check(
    "prompt",
    "a truncated reply has its open code fence closed",
    closeTruncatedReply(`${fence}py\nx = 1`) === `${fence}py\nx = 1\n${fence}\n…` &&
      closeTruncatedReply("cut") === "cut…",
  );
}

/**
 * Verify {@link splitMessage} and {@link planPayloads} keep every message within Discord's
 * 2000-character and 10-file limits, and that a code block cut in half still renders.
 */
function checkDiscordSplit(): void {
  const long = Array.from({ length: 300 }, (_, i) => `line ${i} of a long reply`).join("\n");
  const parts = splitMessage(long);
  check(
    "discord",
    "long text splits into chunks of at most 2000 chars",
    parts.length > 1 && parts.every((p) => p.length <= 2000),
  );
  check(
    "discord",
    "no text is lost in the split",
    parts.join("\n").replace(/\s+/g, "") === long.replace(/\s+/g, ""),
  );

  const fence = "\x60\x60\x60";
  const code = `${fence}py\n${"x = 1\n".repeat(500)}${fence}`;
  const codeParts = splitMessage(code);
  check(
    "discord",
    "a split code block is closed and reopened with its language",
    codeParts.length > 1 &&
      codeParts.every((p) => p.trimEnd().endsWith(fence)) &&
      codeParts.every((p) => p.startsWith(`${fence}py`)),
  );

  check("discord", "blank text sends nothing", planPayloads("  \n ", []).length === 0);
  const files = Array.from({ length: 23 }, (_, i) => ({
    attachment: Buffer.alloc(1),
    name: `${i}.png`,
  }));
  const payloads = planPayloads("hi", files);
  check(
    "discord",
    "23 files go out in batches of at most 10",
    payloads.length === 3 && payloads.every((p) => (p.files?.length ?? 0) <= 10),
  );

  // A one-line code span must not leave the splitter thinking a block is still open
  const inline = `${fence}x${fence}\n${"word ".repeat(600)}`;
  check(
    "discord",
    "a fence opened and closed on one line does not reopen later chunks",
    splitMessage(inline)
      .slice(1)
      .every((p) => !p.startsWith(fence)),
  );
  const longTag = `${fence}${"t".repeat(3000)}\n${"y = 2\n".repeat(600)}${fence}`;
  const tagParts = splitMessage(longTag);
  check(
    "discord",
    "a very long fence tag never pushes a chunk past 2000 chars",
    tagParts.length > 1 && tagParts.every((p) => p.length <= 2000),
  );
}

/**
 * Verify {@link sendChunked} returns the messages already sent when a follow-up fails, and
 * still throws when the first message fails.
 */
async function checkChunkedSendFailure(): Promise<void> {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i} of a long reply`).join("\n");
  let n = 0;
  const ok = (): Promise<Message> => Promise.resolve({ id: String(++n) } as Message);
  const fail = (): Promise<Message> => Promise.reject(new Error("send failed"));
  const partial = await sendChunked(text, [], ok, fail);
  check(
    "discord",
    "a failed follow-up returns the messages already sent",
    partial.length === 1 && partial[0]?.id === "1",
  );
  let threw = false;
  try {
    await sendChunked(text, [], fail, ok);
  } catch {
    threw = true;
  }
  check("discord", "a failed first message still throws", threw);
}

/** Verify {@link isPrivateHost} blocks loopback, LAN and link-local hosts only. */
function checkPrivateHosts(): void {
  const blocked = ["localhost", "127.0.0.1", "10.1.2.3", "192.168.0.1", "172.16.0.1", "[::1]"];
  check("ssrf", "loopback and LAN hosts are private", blocked.every(isPrivateHost));
  check("ssrf", "fe80:: link-local is private", isPrivateHost("[fe80::1]"));
  // Hostnames as the URL parser hands them over: it rewrites [::ffff:127.0.0.1] to hex form
  const viaUrl = (u: string): string => new URL(u).hostname;
  check(
    "ssrf",
    "IPv4-mapped and NAT64 IPv6 forms of loopback are private",
    isPrivateHost(viaUrl("http://[::ffff:127.0.0.1]/")) &&
      isPrivateHost(viaUrl("http://[64:ff9b::7f00:1]/")),
  );
  check(
    "ssrf",
    "metadata, CGNAT, benchmark and trailing-dot hosts are private",
    ["169.254.169.254", "100.100.100.200", "198.18.0.1", "localhost."].every(isPrivateHost),
  );
  check(
    "ssrf",
    "public hosts are allowed",
    !isPrivateHost("example.com") && !isPrivateHost("8.8.8.8"),
  );
}

/** Verify {@link trimMemory} keeps the newest entries within the cap. */
function checkTrimMemory(): void {
  const entry = (content: string, timestamp: number): { content: string; timestamp: number } => ({
    content,
    timestamp,
  });
  const kept = trimMemory([entry("aaaa", 1), entry("bbbb", 2), entry("cccc", 3)], 10);
  check(
    "memory",
    "oldest entries are dropped first",
    kept.map((e) => e.timestamp).join() === "2,3",
  );

  const big = trimMemory([entry("old", 1), entry("x".repeat(20), 2)], 10);
  check(
    "memory",
    "an oversized newest entry is truncated, not dropped",
    big.length === 1 && big[0]?.timestamp === 2 && big[0].content.length === 10,
  );
  check("memory", "empty input gives []", trimMemory([]).length === 0);
}

/** Verify the AES-GCM round trip and that a tampered ciphertext fails authentication. */
function checkEncryption(): void {
  const plain = "secret memory ✓";
  const enc = encrypt(plain);
  check("crypto", "encrypt/decrypt round trip", decrypt(enc) === plain);

  const bytes = Buffer.from(enc, "base64");
  const last = bytes.length - 1;
  bytes[last] = (bytes[last] ?? 0) ^ 0xff;
  check(
    "crypto",
    "a tampered byte fails to decrypt",
    throws(() => decrypt(bytes.toString("base64"))),
  );
}

/**
 * Verify {@link loadData} sets aside files it can never read (empty, truncated, or not
 * JSON after decrypting) and returns the fallback, while a missing file is left alone.
 */
async function checkCorruptFiles(): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "smoke-load-"));
  try {
    const cases: Array<[string, string]> = [
      ["empty", ""],
      ["truncated", encrypt("[1,2,3]").slice(0, 12)],
      ["notjson", encrypt("not json")],
    ];
    for (const [id, contents] of cases) {
      writeFileSync(path.join(dir, `${id}.json`), contents);
      const loaded = await loadData<string[]>(dir, id, ["fallback"]);
      check(
        "files",
        `a ${id} file returns the fallback and is set aside`,
        loaded[0] === "fallback" &&
          !existsSync(path.join(dir, `${id}.json`)) &&
          readdirSync(dir).some((f) => f.startsWith(`${id}.json.corrupt-`)),
      );
    }
    writeFileSync(path.join(dir, "good.json"), encrypt("[1,2,3]"));
    const good = await loadData<number[]>(dir, "good", []);
    const missing = await loadData<number[]>(dir, "missing", [7]);
    check(
      "files",
      "a valid file loads and a missing one gives the fallback",
      good.join() === "1,2,3" && missing[0] === 7,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Verify {@link migrateMemoryEntries} and {@link migrateUserMemoryFiles}: legacy entries gain
 * roles, summaries go, long text is capped, structured files are left alone and other files
 * in the folder are never touched.
 */
async function checkMemoryMigration(): Promise<void> {
  const structured: GeneralMemoryEntry = {
    timestamp: 3,
    content: "hi",
    role: "user",
    name: "Alice",
    scope: "g1",
  };
  check(
    "memory",
    "already-structured entries need no migration",
    migrateMemoryEntries([structured]) === null,
  );

  const dir = mkdtempSync(path.join(tmpdir(), "smoke-migrate-"));
  try {
    const legacy: GeneralMemoryEntry[] = [
      { timestamp: 1, content: "🔖 alice: old summary" },
      { timestamp: 2, content: `alice said: ${"x".repeat(900)}` },
      { timestamp: 3, content: "Replied: sure thing" },
      { timestamp: 4, content: "no prefix at all" },
      structured,
    ];
    await saveData(dir, "111", legacy);
    await saveData(dir, "222", [structured]);
    writeFileSync(path.join(dir, "333.json.corrupt-1"), "junk");

    const first = await migrateUserMemoryFiles(dir);
    const out = await loadData<GeneralMemoryEntry[]>(dir, "111", []);
    check(
      "memory",
      "migration converts a legacy file and skips structured and set-aside files",
      first.migrated === 1 &&
        first.failed === 0 &&
        existsSync(path.join(dir, "333.json.corrupt-1")),
    );
    check(
      "memory",
      "migrated entries carry roles, drop summaries and respect the length caps",
      out.length === 4 &&
        out[0]?.role === "user" &&
        out[0].name === "alice" &&
        Array.from(out[0].content).length === MEMORY_USER_MAX_CHARS &&
        out[1]?.role === "assistant" &&
        out[1].content === "sure thing" &&
        out[2]?.role === undefined &&
        out[3]?.scope === "g1",
    );
    const second = await migrateUserMemoryFiles(dir);
    check("memory", "a second migration run changes nothing", second.migrated === 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Verify {@link replaceEmojiShortcodes} against a minimal fake guild. */
function checkEmojiShortcodes(): void {
  const emoji = { name: "britishCat", toString: () => "<:britishCat:1>" };
  const guild = { emojis: { cache: [emoji] } } as unknown as Guild;

  check(
    "emoji",
    ":britishcat: resolves case-insensitively",
    replaceEmojiShortcodes("hi :britishcat:", guild) === "hi <:britishCat:1>",
  );
  check(
    "emoji",
    "a stale tag is re-resolved by name",
    replaceEmojiShortcodes("<:britishCat:999>", guild) === "<:britishCat:1>",
  );
  check(
    "emoji",
    "an unknown :nope: is dropped",
    replaceEmojiShortcodes("ok :nope:", guild) === "ok",
  );
  check(
    "emoji",
    "clock times survive",
    replaceEmojiShortcodes("at 10:30:45", guild) === "at 10:30:45",
  );
  const fence = "\x60\x60\x60";
  const cpp = `${fence}cpp\nstd::string::npos\n${fence}`;
  check("emoji", "code blocks are left untouched", replaceEmojiShortcodes(cpp, guild) === cpp);
  check(
    "emoji",
    "a dropped shortcode keeps the line break after it",
    replaceEmojiShortcodes("one :nope:\ntwo", guild) === "one\ntwo",
  );
  check(
    "mentions",
    "an @ inside a URL survives input formatting",
    applyDiscordMarkdownFormatting("see https://medium.com/@bob/x").includes("/@bob/"),
  );
}

/** Verify GIF slug parsing, Giphy ID extraction and stripping of unverifiable references. */
function checkGifSlug(): void {
  check(
    "gif",
    "slug becomes search keywords",
    slugToQuery("happy-dance-gif-12345") === "happy dance",
  );
  check(
    "gif",
    "Giphy ID drops query strings and trailing slashes",
    giphyIdFromLink("https://giphy.com/gifs/happy-dance-abc123/") === "abc123" &&
      giphyIdFromLink("https://media.giphy.com/gifs/abc123?cid=x") === "abc123",
  );
  check(
    "gif",
    "unverifiable GIF references are stripped",
    !hasUnresolvedGif(stripGifReferences("lol https://tenor.com/view/x-gif-1 [GIF: party] ok")),
  );
}

/** Verify {@link toApiFailure} and {@link KNOWN_FAILURES} classify common OpenAI errors. */
function checkFailureClassification(): void {
  const reasonFor = (err: unknown): string | undefined => {
    const failure = toApiFailure(err);
    return KNOWN_FAILURES.find((entry) => entry.test(failure))?.reason;
  };
  check(
    "openai",
    "429 insufficient_quota is billing, not rate limiting",
    reasonFor({ status: 429, code: "insufficient_quota" }) === "out of credit",
  );
  check("openai", "plain 429 is rate limiting", reasonFor({ status: 429 }) === "rate limited");
  check("openai", "401 is a rejected key", reasonFor({ status: 401 }) === "rejected API key");
  check(
    "openai",
    "socket code on cause is a network fault",
    reasonFor({ message: "fetch failed", cause: { code: "ECONNRESET" } }) === "network fault",
  );
  check("openai", "a non-object is unclassified", reasonFor("boom") === undefined);
}

/**
 * Verify {@link validatePersona} coerces an unquoted ID and a missing description with
 * USE_PERSONA off, and stays strict about the description with it on.
 */
function checkPersonaValidation(): void {
  const lenient = validatePersona({ cloneUserId: 123 }, "p.json", false);
  check(
    "persona",
    "with USE_PERSONA off a numeric cloneUserId is stringified and a missing description is empty",
    lenient.cloneUserId === "123" && lenient.baseDescription === "",
  );
  check(
    "persona",
    "with USE_PERSONA on a missing description still throws",
    throws(() => validatePersona({}, "p.json", true)),
  );
  check(
    "persona",
    "a non-object file always throws",
    throws(() => validatePersona([], "p.json")),
  );
}

/**
 * Verify {@link buildReplyChain} follows replyToId links only, so a sibling branch of the
 * same thread is neither in the prompt nor deduplicated out of memory.
 */
function checkReplyChain(): void {
  const turn = (id: string, role: "user" | "assistant", replyToId?: string): ChatMessage => ({
    id,
    role,
    name: role === "user" ? "alice" : "Bot",
    displayName: role === "user" ? "Alice" : "Bot",
    content: `msg ${id}`,
    replyToId,
  });
  const thread = new Map<string, ChatMessage>([
    ["1", turn("1", "user")],
    ["2", turn("2", "assistant", "1")],
    ["3", turn("3", "user", "2")],
    ["4", turn("4", "assistant", "3")],
    ["5", turn("5", "user", "2")],
  ]);
  const chain = buildReplyChain(thread, "5");
  check(
    "chain",
    "the chain holds the current branch only, oldest turn first",
    chain.ids.join() === "5,2,1" &&
      chain.turns.map((t) => t.role).join() === "user,assistant" &&
      chain.turns[0]?.content === "Alice: msg 1",
  );
  thread.set("1", turn("1", "user", "5"));
  check("chain", "a replyToId loop terminates", buildReplyChain(thread, "5").ids.length === 3);
}

void (async () => {
  let exitCode = 0;
  try {
    await checkCommandsLoad();
    checkFormulaRegex();
    checkMarkdownGuide();
    checkDiscordSplit();
    await checkChunkedSendFailure();
    checkPrivateHosts();
    checkTrimMemory();
    checkMemoryRender();
    checkPromptText();
    checkEncryption();
    await checkCorruptFiles();
    await checkMemoryMigration();
    checkEmojiShortcodes();
    checkGifSlug();
    checkFailureClassification();
    checkPersonaValidation();
    checkReplyChain();

    const failed = results.filter((r) => !r.pass).length;
    if (failed === 0) {
      console.log(`\n  ${GREEN}✓ all ${results.length} checks passed${RESET}\n`);
    } else {
      console.log(`\n  ${RED}✗ ${failed} of ${results.length} checks failed${RESET}\n`);
      exitCode = 1;
    }
  } catch (err) {
    console.error("\nFatal error:", err);
    exitCode = 1;
  }
  process.exit(exitCode);
})();
