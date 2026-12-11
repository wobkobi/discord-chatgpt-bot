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

import { resolveBotMode } from "@/config/botMode";
import {
  FINE_TUNE_SYSTEM_TEMPLATE,
  formatExampleBlock,
  getSystemPrompt,
  markdownGuide,
  normalisePersonaText,
  validatePersona,
} from "@/services/characterService";
import {
  encodeVector,
  type ExampleBank,
  loadExampleBank,
  parseExampleBank,
  pickExamples,
  selectExamples,
  setExampleBank,
} from "@/services/exampleBank";
import {
  applyStyleRules,
  closeTruncatedReply,
  flattenForMemory,
  formatChannelHistoryLine,
  formatCurrentTime,
  linkMentions,
  MEMORY_USER_MAX_CHARS,
  migrateMemoryEntries,
  parseLegacyEntry,
  renderMemory,
  resolveMentions,
  sanitiseInput,
  snowflakeTime,
  truncateForMemory,
  userLabel,
} from "@/services/promptFormat";
import {
  buildReplyChain,
  exampleQuery,
  FORMULA_RE,
  generateReply,
  KNOWN_FAILURES,
  toApiFailure,
} from "@/services/replyService";
import { migrateUserMemoryFiles } from "@/store/userMemory";
import type { ChatMessage } from "@/types/chat";
import type { GeneralMemoryEntry } from "@/types/memory";
import {
  applyDiscordMarkdownFormatting,
  guildStickerNames,
  replaceEmojiShortcodes,
  resolveReactTag,
  resolveStickerTag,
} from "@/utils/discordHelpers";
import { planPayloads, sendChunked, splitMessage } from "@/utils/discordSend";
import { decrypt, encrypt, loadData, saveData } from "@/utils/fileUtils";
import { hasUnresolvedGif, slugToQuery, stripGifReferences } from "@/utils/gifResolver";
import { trimMemory } from "@/utils/trimMemory";
import { giphyIdFromLink } from "@/utils/urlExtractor/extractGifs";
import { isPrivateHost } from "@/utils/urlExtractor/extractInlineImages";
import { botVersion, findVersion, shortCommit } from "@/utils/version";
import { Collection, Guild, Message, SlashCommandBuilder } from "discord.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import type OpenAI from "openai";
import { tmpdir } from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import {
  buildExchanges,
  collectExchanges,
  type DceExport,
  resolveTarget,
} from "./lib/dceExchanges";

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
  const system = getSystemPrompt("Botty", "plain");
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
  check(
    "prompt",
    "a user named You cannot pass as the bot",
    userLabel(" you ") === "You (user)" && userLabel("Young") === "Young",
  );

  const people = new Map([
    ["10", ["vin diesel 🦑 💜ㄷᗝᑌ", "vinny"]],
    ["11", ["is a 🌊unt"]],
    ["12", ["Sam"]],
    ["13", ["Sam Lee"]],
  ]);
  check(
    "prompt",
    "@names in a reply become mentions, shortened names included",
    linkMentions("No @vin diesel 🦑 is a cunt home @is a 🌊unt home?", people) ===
      "No <@10> is a cunt home <@11> home?" && linkMentions("@VINNY!", people) === "<@10>!",
  );
  check(
    "prompt",
    "longest name wins and partial words or emails are left alone",
    linkMentions("@Sam Lee and @Sam", people) === "<@13> and <@12>" &&
      linkMentions("@Samuel a@Sam @is", people) === "@Samuel a@Sam @is",
  );
  check(
    "prompt",
    "a URL, @everyone or a second mention of the same person is not linked",
    linkMentions("tiktok.com/@sam", people) === "tiktok.com/@sam" &&
      linkMentions("@everyone", new Map([["14", ["everyone"]]])) === "@everyone" &&
      linkMentions("@Sam @Sam @sam", people) === "<@12> @Sam @sam",
  );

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

/**
 * Verify the sticker roster and {@link resolveStickerTag} against a fake guild: names are
 * listed sorted without unavailable ones, a tag resolves case-insensitively and is stripped,
 * an invented or unavailable name is stripped without a sticker, and only one is sent.
 */
function checkStickers(): void {
  const stickers = new Collection<string, { id: string; name: string; available: boolean | null }>([
    ["2", { id: "2", name: "wave", available: true }],
    ["1", { id: "1", name: "Bonk", available: null }],
    ["3", { id: "3", name: "locked", available: false }],
  ]);
  const guild = { stickers: { cache: stickers } } as unknown as Guild;

  const names = guildStickerNames(guild);
  check(
    "sticker",
    "the roster is sorted and skips unavailable stickers",
    names.join(",") === "Bonk,wave",
  );

  const hit = resolveStickerTag("get bonked\n\n[STICKER: bonk]", guild);
  check(
    "sticker",
    "a tag resolves case-insensitively and leaves clean text",
    hit.sticker?.id === "1" && hit.text === "get bonked",
  );

  const two = resolveStickerTag("hi [sticker: wave] [STICKER: Bonk]", guild);
  check(
    "sticker",
    "only the first valid sticker is sent",
    two.sticker?.id === "2" && two.text === "hi",
  );

  const invented = resolveStickerTag("lol\n[STICKER: nope]\n[STICKER: locked]", guild);
  check(
    "sticker",
    "invented and unavailable stickers are stripped without sending",
    !invented.sticker && invented.text === "lol",
  );

  const dm = resolveStickerTag("hey [STICKER: wave]", null);
  check("sticker", "a DM strips the tag and sends nothing", !dm.sticker && dm.text === "hey");

  const untouched = "line one  \n\n\n\nline two  ";
  check(
    "sticker",
    "text without a tag passes through unchanged",
    resolveStickerTag(untouched, guild).text === untouched,
  );
}

/**
 * Verify {@link resolveReactTag}: a guild emote resolves by name in any spelling, a standard
 * emoji passes through, an invented emote or plain word is stripped without a reaction, and a
 * reaction-only reply leaves empty text.
 */
function checkReactions(): void {
  const pog = { name: "Pog", identifier: "Pog:99" };
  const guild = { emojis: { cache: new Collection([["99", pog]]) } } as unknown as Guild;

  const emote = resolveReactTag("nice one\n\n[REACT: :pog:]", guild);
  check(
    "react",
    "a server emote resolves case-insensitively and leaves clean text",
    emote.reaction?.id === "Pog:99" &&
      emote.reaction.label === ":Pog:" &&
      emote.text === "nice one",
  );
  check(
    "react",
    "bare names and full emote tags resolve too",
    resolveReactTag("[react: pog]", guild).reaction?.id === "Pog:99" &&
      resolveReactTag("[REACT: <:pog:1>]", guild).reaction?.id === "Pog:99",
  );
  const unicode = resolveReactTag("[REACT: 😂]", null);
  check(
    "react",
    "a standard emoji reacts even in a DM, and a tag alone leaves no text",
    unicode.reaction?.id === "😂" && unicode.text === "",
  );
  check(
    "react",
    "joined emoji sequences are kept whole",
    resolveReactTag("[REACT: 🧑‍💻]", null).reaction?.id === "🧑‍💻",
  );
  const bad = resolveReactTag("lol [REACT: :nope:] [REACT: laughing out loud]", guild);
  check("react", "invented emotes and words are stripped", !bad.reaction && bad.text === "lol");
  const copied = resolveReactTag("same\n[reacted: :Pog:]", guild);
  check(
    "react",
    "a copied [reacted: x] history note is acted on, not sent as text",
    copied.reaction?.id === "Pog:99" && copied.text === "same",
  );
  const two = resolveReactTag("hi [REACT: nope] [REACT: 🔥] [REACT: 😂]", guild);
  check("react", "the first usable reaction wins", two.reaction?.id === "🔥" && two.text === "hi");
  check(
    "react",
    "a tag cut off by the token cap is stripped",
    resolveReactTag("haha\n[REACT: 🔥", guild).text === "haha",
  );
}

/**
 * Verify stickers on the way out: the sticker rides on the last payload, a sticker-only reply
 * still sends, and a rejected sticker is dropped while the text still goes out.
 */
async function checkStickerSend(): Promise<void> {
  const long = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
  const plan = planPayloads(long, [], "s1");
  check(
    "sticker",
    "the sticker goes on the last message only",
    plan.length > 1 &&
      plan.at(-1)?.stickers?.[0] === "s1" &&
      plan.slice(0, -1).every((p) => !p.stickers),
  );
  const only = planPayloads("", [], "s1");
  check(
    "sticker",
    "a sticker-only reply is one payload",
    only.length === 1 && only[0]?.stickers?.[0] === "s1" && !only[0].content,
  );

  const seen: Array<{ content?: string; stickers?: string[] }> = [];
  const rejectsStickers = (payload: {
    content?: string;
    stickers?: string[];
  }): Promise<Message> => {
    seen.push(payload);
    return payload.stickers
      ? Promise.reject(Object.assign(new Error("Invalid sticker sent"), { code: 50081 }))
      : Promise.resolve({ id: String(seen.length) } as Message);
  };
  const sent = await sendChunked("hello", [], rejectsStickers, rejectsStickers, "gone");
  check(
    "sticker",
    "a rejected sticker is dropped and the text still sends",
    sent.length === 1 && seen.length === 2 && seen[1]?.content === "hello" && !seen[1].stickers,
  );
  const lone = await sendChunked("", [], rejectsStickers, rejectsStickers, "gone");
  check(
    "sticker",
    "a rejected sticker-only reply sends nothing and does not throw",
    lone.length === 0,
  );

  // A timeout may mean the message was posted, so it must not be sent a second time
  let tries = 0;
  const timesOut = (): Promise<Message> => {
    tries++;
    return Promise.reject(new Error("Request timed out"));
  };
  let threw = false;
  try {
    await sendChunked("hello", [], timesOut, timesOut, "s1");
  } catch {
    threw = true;
  }
  check("sticker", "a non-sticker send error is not retried", threw && tries === 1);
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
 * Run {@link generateReply} against a fake OpenAI client that fails in a scripted way, and
 * report what each request carried and what came back.
 * @param failures - Outcomes for the first calls, in order: an entry with a `choice` field is
 *   returned as that completion choice, an empty string as an empty "stop" completion, and
 *   anything else is thrown as an API error with those fields. Later calls reply "hello".
 * @returns The reply, the messages array of every request made, and every full request body.
 */
async function replyAfterFailures(failures: unknown[]): Promise<{
  text: string;
  failed: boolean;
  requests: unknown[][];
  bodies: Record<string, unknown>[];
}> {
  const requests: unknown[][] = [];
  const bodies: Record<string, unknown>[] = [];
  const fake = {
    embeddings: {
      create: () => Promise.resolve({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }),
    },
    chat: {
      completions: {
        create: (body: { messages: unknown[] }) => {
          requests.push(body.messages);
          bodies.push(body);
          const next = failures.shift();
          if (typeof next === "object" && next !== null && "choice" in next) {
            return Promise.resolve({ choices: [next.choice] });
          }
          if (next !== undefined && next !== "") {
            return Promise.reject(Object.assign(new Error("fake failure"), next));
          }
          const content = next === "" ? "" : "hello";
          return Promise.resolve({ choices: [{ message: { content }, finish_reason: "stop" }] });
        },
      },
    },
  } as unknown as OpenAI;
  const thread = new Map<string, ChatMessage>();
  // Seven turns, the last (the user's) being answered, so six are history a retry can cut
  for (let i = 1; i <= 7; i++) {
    const role = i % 2 ? "user" : "assistant";
    thread.set(String(i), {
      id: String(i),
      role,
      name: role === "user" ? "alice" : "Bot",
      content: `turn ${i}`,
      replyToId: i > 1 ? String(i - 1) : undefined,
    });
  }
  const { text, failed } = await generateReply(thread, "7", fake, "0", {
    botName: "Bot",
    scope: "g1",
    blocks: [{ type: "image_url", image_url: { url: "https://cdn.discordapp.com/x.png" } }],
  });
  return { text, failed, requests, bodies };
}

/**
 * Verify the recoveries {@link generateReply} tries before showing an error: an empty reply
 * is asked again, a rejected image is dropped, a too-long context is cut, and an error with
 * no recovery still fails after one request.
 */
async function checkReplyRecovery(): Promise<void> {
  const hasImage = (messages: unknown[] | undefined): boolean =>
    JSON.stringify(messages ?? []).includes('"image_url"');

  const empty = await replyAfterFailures([""]);
  check(
    "openai",
    "an empty completion is asked again before erroring",
    !empty.failed && empty.text === "hello" && empty.requests.length === 2,
  );

  const refusal = await replyAfterFailures([
    {
      choice: {
        message: { content: null, refusal: "I can't help with that." },
        finish_reason: "stop",
      },
    },
  ]);
  check(
    "openai",
    "a refusal is sent as the reply, not retried",
    !refusal.failed && refusal.text === "I can't help with that." && refusal.requests.length === 1,
  );

  const filtered = await replyAfterFailures([
    { choice: { message: { content: "" }, finish_reason: "content_filter" } },
  ]);
  const policyText = KNOWN_FAILURES.find((f) => f.reason === "content policy")?.text;
  check(
    "openai",
    "a filtered empty reply shows the content-policy notice without a retry",
    filtered.failed && filtered.text === policyText && filtered.requests.length === 1,
  );

  const exhausted = await replyAfterFailures([
    { choice: { message: { content: "" }, finish_reason: "length" } },
  ]);
  const [firstCap, retryCap] = exhausted.bodies.map((b) => b.max_completion_tokens as number);
  check(
    "openai",
    "a reply that ran out of tokens is retried once with double the cap",
    !exhausted.failed &&
      exhausted.text === "hello" &&
      exhausted.requests.length === 2 &&
      !!firstCap &&
      retryCap === firstCap * 2,
  );

  const cutTwice = await replyAfterFailures([
    { choice: { message: { content: "part one" }, finish_reason: "length" } },
    { choice: { message: { content: "part one, longer" }, finish_reason: "length" } },
  ]);
  check(
    "openai",
    "a reply cut off twice is sent as it stands, closed with an ellipsis",
    !cutTwice.failed && cutTwice.text === "part one, longer…" && cutTwice.requests.length === 2,
  );

  const retryFails = await replyAfterFailures([
    { choice: { message: { content: "part one" }, finish_reason: "length" } },
    { status: 503 },
  ]);
  check(
    "openai",
    "a failed bigger-budget retry sends the cut-off reply instead of an error",
    !retryFails.failed && retryFails.text === "part one…" && retryFails.requests.length === 2,
  );

  const image = await replyAfterFailures([{ status: 400, code: "invalid_image_url" }]);
  check(
    "openai",
    "a rejected image is retried without images",
    !image.failed &&
      image.requests.length === 2 &&
      hasImage(image.requests[0]) &&
      !hasImage(image.requests[1]),
  );

  const long = await replyAfterFailures([{ status: 400, code: "context_length_exceeded" }]);
  const [before, after] = long.requests;
  check(
    "openai",
    "a too-long context is retried with only the recent turns",
    !long.failed &&
      !!before &&
      !!after &&
      JSON.stringify(before).includes("turn 1") &&
      !JSON.stringify(after).includes("turn 1") &&
      !JSON.stringify(after).includes("turn 2") &&
      JSON.stringify(after).includes("turn 3") &&
      JSON.stringify(after).includes("turn 7"),
  );

  const key = await replyAfterFailures([{ status: 401, code: "invalid_api_key" }]);
  check(
    "openai",
    "an error with no recovery fails after one request",
    key.failed && key.requests.length === 1,
  );
}

/**
 * Verify the default model request: with OPENAI_MODEL unset in plain mode, gpt-6-luna is
 * asked with reasoning off and no temperature, and a cut-off reply retries at low effort.
 */
async function checkDefaultModel(): Promise<void> {
  const saved = { BOT_MODE: process.env.BOT_MODE, OPENAI_MODEL: process.env.OPENAI_MODEL };
  delete process.env.BOT_MODE;
  delete process.env.OPENAI_MODEL;
  try {
    const cut = await replyAfterFailures([
      { choice: { message: { content: "" }, finish_reason: "length" } },
    ]);
    const [first, retry] = cut.bodies;
    check(
      "openai",
      "the default model is gpt-6-luna with reasoning off and no temperature",
      first?.model === "gpt-6-luna" &&
        first.reasoning_effort === "none" &&
        first.temperature === undefined,
    );
    check(
      "openai",
      "a cut-off gpt-6 reply retries with a bigger cap and reasoning still off",
      !cut.failed &&
        retry?.reasoning_effort === "none" &&
        retry.max_completion_tokens === (first?.max_completion_tokens as number) * 2,
    );
    process.env.OPENAI_MODEL = "ft:gpt-6-luna:smoke::abc123";
    const [ftBody] = (await replyAfterFailures([])).bodies;
    check(
      "openai",
      "a gpt-6 fine-tune also gets reasoning off",
      ftBody?.reasoning_effort === "none" && ftBody.temperature === undefined,
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * Verify the fine-tuned path in {@link generateReply}: the fine-tuned model is requested with
 * sampling settings, images are dropped when it has no vision, and a missing fine-tune falls
 * back to the base model. The env is set only for the duration of the check.
 */
async function checkFineTunedModel(): Promise<void> {
  const saved = {
    BOT_MODE: process.env.BOT_MODE,
    FINE_TUNE_NAME: process.env.FINE_TUNE_NAME,
    FINE_TUNED_MODEL_NAME: process.env.FINE_TUNED_MODEL_NAME,
    FINE_TUNED_SUPPORTS_VISION: process.env.FINE_TUNED_SUPPORTS_VISION,
    OPENAI_MODEL: process.env.OPENAI_MODEL,
  };
  process.env.BOT_MODE = "finetune";
  process.env.FINE_TUNE_NAME = "Lisa";
  process.env.FINE_TUNED_MODEL_NAME = "ft:gpt-4.1-mini-2025-04-14:smoke::abc123";
  delete process.env.FINE_TUNED_SUPPORTS_VISION;
  process.env.OPENAI_MODEL = "gpt-4o";
  try {
    const plain = await replyAfterFailures([]);
    const [body] = plain.bodies;
    check(
      "openai",
      "a fine-tuned model is requested with temperature and without images",
      !plain.failed &&
        body?.model === "ft:gpt-4.1-mini-2025-04-14:smoke::abc123" &&
        body.temperature === 0.8 &&
        !JSON.stringify(body.messages).includes('"image_url"'),
    );

    const missing = await replyAfterFailures([{ status: 404, code: "model_not_found" }]);
    check(
      "openai",
      "a missing fine-tuned model falls back to the base model",
      !missing.failed && missing.bodies.length === 2 && missing.bodies[1]?.model === "gpt-4o",
    );
    const systemOf = (messages: unknown[] | undefined): string => {
      const first = messages?.[0] as { content?: unknown } | undefined;
      return typeof first?.content === "string" ? first.content : "";
    };
    const trainingLine = FINE_TUNE_SYSTEM_TEMPLATE.replace("{display_name}", "Lisa");
    check(
      "openai",
      "the fallback request swaps the training-line prompt for the base model's",
      systemOf(missing.requests[0]).startsWith(trainingLine) &&
        systemOf(missing.requests[1]).startsWith("You are Bot,"),
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * Verify {@link resolveBotMode} reads BOT_MODE case-insensitively, defaults to plain and
 * rejects an unknown value. BOT_MODE is restored after each case.
 */
function checkBotMode(): void {
  const saved = process.env.BOT_MODE;
  const withMode = (value: string | undefined, fn: () => unknown): unknown => {
    if (value === undefined) delete process.env.BOT_MODE;
    else process.env.BOT_MODE = value;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env.BOT_MODE;
      else process.env.BOT_MODE = saved;
    }
  };
  check("mode", "BOT_MODE=persona is persona", withMode("persona", resolveBotMode) === "persona");
  check(
    "mode",
    "BOT_MODE is case-insensitive",
    withMode("FineTune", resolveBotMode) === "finetune",
  );
  check(
    "mode",
    "an unknown BOT_MODE throws",
    withMode("fintune", () => throws(resolveBotMode)) === true,
  );
  check("mode", "unset BOT_MODE is plain", withMode(undefined, resolveBotMode) === "plain");
}

/**
 * Verify the boot log's version helpers: the version is read from package.json even from a
 * nested folder, and only a real commit hash is shortened.
 */
function checkVersion(): void {
  const expected = (JSON.parse(readFileSync("package.json", "utf-8")) as { version: string })
    .version;
  check(
    "version",
    "the version is found by climbing to package.json",
    botVersion() === expected && findVersion(path.resolve("src/utils")) === expected,
  );
  check(
    "version",
    "commit hashes shorten to 7 characters and junk is rejected",
    shortCommit("4fe1f65b7ec9abc") === "4fe1f65" &&
      shortCommit("not a sha") === undefined &&
      shortCommit(undefined) === undefined,
  );
}

/**
 * Verify the fine-tune static prompt opens with the exact training line and carries no
 * persona, length rule or formatting guide, which could only pull its short replies longer.
 */
function checkFineTunePrompt(): void {
  const saved = process.env.FINE_TUNE_NAME;
  process.env.FINE_TUNE_NAME = "Lisa";
  try {
    const system = getSystemPrompt("Botty", "finetune");
    check(
      "prompt",
      "fine-tune prompt opens with the training line, without persona, length rule or guide",
      system.startsWith("You are a chatbot that replies in the style of Lisa.\n") &&
        !system.includes("<persona>") &&
        !system.includes("Length:") &&
        !system.includes("**bold**") &&
        !system.includes("\\[ ... \\]"),
    );
  } finally {
    if (saved === undefined) delete process.env.FINE_TUNE_NAME;
    else process.env.FINE_TUNE_NAME = saved;
  }
}

/** Verify {@link normalisePersonaText} strips markdown leftovers but leaves snake_case. */
function checkPersonaText(): void {
  const cleaned = normalisePersonaText('**You** said \\"hi\\" — ok  \n*again*');
  check(
    "persona",
    "escaped quotes, emphasis, dashes and trailing spaces are cleaned and listed",
    cleaned.text === 'You said "hi" - ok\nagain' &&
      ["escaped quotes", "emphasis markers", "em/en dashes", "trailing spaces"].every((fix) =>
        cleaned.fixes.includes(fix),
      ),
  );
  const untouched = normalisePersonaText("snake_case_name and 2 * 3 * 4");
  check(
    "persona",
    "single underscores and spaced asterisks are left alone",
    untouched.text === "snake_case_name and 2 * 3 * 4" && untouched.fixes.length === 0,
  );
}

/**
 * Verify {@link validatePersona} coerces an unquoted ID and a missing description outside
 * persona mode, and stays strict about the description in it.
 */
function checkPersonaValidation(): void {
  const lenient = validatePersona({ cloneUserId: 123 }, "p.json", false);
  check(
    "persona",
    "outside persona mode a numeric cloneUserId is stringified and a missing description is empty",
    lenient.cloneUserId === "123" && lenient.baseDescription === "",
  );
  check(
    "persona",
    "the optional name is kept when it is a string",
    validatePersona({ name: " Lisa " }, "p.json", false).name === "Lisa",
  );
  check(
    "persona",
    "in persona mode a missing description still throws",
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

/**
 * Build a small in-memory example bank. Each reply is the axis its vector points along, so
 * which examples a query picks is predictable.
 * @returns The bank.
 */
function fixtureBank(): ExampleBank {
  const unit = (i: number): number[] => [0, 1, 2, 3].map((d) => (d === i ? 1 : 0));
  return parseExampleBank(
    {
      version: 1,
      embeddingModel: "text-embedding-3-small",
      dimensions: 4,
      builtAt: "2026-12-11T00:00:00Z",
      name: "Clone",
      examples: ["zero", "one", "two", "three"].map((reply, i) => ({
        context: [{ name: "Alice", text: `ask ${i}` }],
        reply,
        vec: encodeVector(unit(i)),
      })),
    },
    "fixture.json",
  );
}

/**
 * Verify the DiscordChatExporter parser: bursts merge, a Discord reply is the context,
 * preceding chat is used otherwise, link-only and bot-only messages are dropped, mentions and
 * emotes are rewritten, and a name resolves to one ID.
 */
function checkExchangeBuilder(): void {
  const at = (s: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const alice = { id: "1", name: "alice", nickname: "Alice" };
  const bob = { id: "2", name: "bob" };
  const bot = { id: "9", name: "somebot", isBot: true };
  const channel: DceExport = {
    messages: [
      { id: "a", type: "Default", timestamp: at(0), content: "anyone up", author: bob },
      { id: "b", type: "Default", timestamp: at(5), content: "beep", author: bot },
      { id: "c", type: "Default", timestamp: at(10), content: "yeah", author: alice },
      {
        id: "d",
        type: "Default",
        timestamp: at(20),
        content: "whats up <@2> <:pog:123>",
        author: alice,
        mentions: [{ id: "2", name: "bob" }],
      },
      { id: "e", type: "Default", timestamp: at(200), content: "look", author: bob },
      {
        id: "f",
        type: "Reply",
        timestamp: at(210),
        content: "nah",
        author: alice,
        reference: { messageId: "a" },
      },
      { id: "g", type: "Default", timestamp: at(400), content: "https://x.y/z", author: alice },
      {
        id: "h",
        type: "ChannelPinnedMessage",
        timestamp: at(500),
        content: "pinned",
        author: alice,
      },
    ],
  };
  const exchanges = buildExchanges(channel, "1");
  check(
    "persona",
    "a burst under a minute apart is one reply with mentions and emotes rewritten",
    exchanges[0]?.reply === "yeah\nwhats up @bob :pog:",
  );
  check(
    "persona",
    "context is the chat just before a burst, bots included",
    exchanges[0]?.context.map((l) => l.text).join("|") === "anyone up|beep",
  );
  check(
    "persona",
    "a Discord reply takes the replied-to message as its only context",
    exchanges[1]?.reply === "nah" &&
      exchanges[1].context.length === 1 &&
      exchanges[1].context[0]?.text === "anyone up",
  );
  check("persona", "link-only and non-chat messages are dropped", exchanges.length === 2);
  check(
    "persona",
    "a name resolves to the one ID that uses it, and its display name",
    resolveTarget([channel], "ALICE").id === "1" && resolveTarget([channel], "1").name === "Alice",
  );
  check(
    "persona",
    "an unknown name throws",
    throws(() => resolveTarget([channel], "carol")),
  );
  const dupes: DceExport = {
    messages: [
      ...channel.messages,
      { id: "i", type: "Default", timestamp: at(900), content: "nah", author: alice },
    ],
  };
  check(
    "persona",
    "duplicate replies keep only the newest, newest first",
    collectExchanges([dupes], "1", 10).filter((e) => e.reply === "nah").length === 1 &&
      collectExchanges([dupes], "1", 10)[0]?.reply === "nah",
  );
}

/**
 * Verify example selection: the nearest examples come back, a failed embedding still yields
 * random picks, and a missing or malformed bank throws.
 */
async function checkExampleBank(): Promise<void> {
  const bank = fixtureBank();
  const near = selectExamples(bank, Float32Array.from([0, 0, 1, 0]), { similar: 1, random: 0 });
  check("persona", "the closest example is picked", near.length === 1 && near[0]?.reply === "two");
  const mixed = selectExamples(bank, Float32Array.from([1, 0, 0, 0]), { similar: 1, random: 2 });
  check(
    "persona",
    "random picks are added without repeats",
    mixed.length === 3 &&
      new Set(mixed.map((e) => e.reply)).size === 3 &&
      mixed.some((e) => e.reply === "zero"),
  );
  const broken = {
    embeddings: { create: () => Promise.reject(new Error("down")) },
  } as unknown as OpenAI;
  const fallback = await pickExamples(broken, bank, "hi");
  check("persona", "a failed query embedding falls back to random examples", fallback.length === 4);
  check(
    "persona",
    "a missing bank file throws",
    throws(() => loadExampleBank(path.join(tmpdir(), "no-such-bank.json"))),
  );
  check(
    "persona",
    "a vector of the wrong length throws",
    throws(() =>
      parseExampleBank(
        {
          version: 1,
          embeddingModel: "m",
          dimensions: 8,
          examples: [{ context: [], reply: "x", vec: encodeVector([1, 0]) }],
        },
        "bad.json",
      ),
    ),
  );
  check(
    "persona",
    "a query of the wrong length still gets the full count, all random",
    selectExamples(bank, Float32Array.from([1, 0]), { similar: 2, random: 1 }).length === 3,
  );
  check(
    "persona",
    "an example with no reply or a malformed context line throws at load",
    throws(() =>
      parseExampleBank(
        {
          version: 1,
          embeddingModel: "m",
          dimensions: 2,
          examples: [{ context: [{ name: "a" }], reply: "x", vec: encodeVector([1, 0]) }],
        },
        "bad.json",
      ),
    ),
  );
  check(
    "persona",
    "a raw mention tag in an example reply cannot ping anyone",
    (formatExampleBlock([{ context: [], reply: "hi <@123>" }], "Clone") ?? "").includes(
      "Clone: hi @someone",
    ),
  );
  const block = formatExampleBlock(near, "Clone") ?? "";
  check(
    "persona",
    "the examples block quotes context then the clone's reply",
    block.startsWith("<examples>") && block.includes("Alice: ask 2\nClone: two"),
  );
  check(
    "persona",
    "the example query keeps the last turns and the current message",
    exampleQuery(
      [
        { role: "user", content: "Alice: one" },
        { role: "assistant", content: "two" },
      ],
      "Alice: three",
      "Bot",
    ) === "Alice: one\nBot: two\nAlice: three",
  );
}

/** Verify each style rule, and that URLs and Discord tokens survive lowercasing. */
function checkStyleRules(): void {
  check(
    "persona",
    "lowercase leaves URLs and emote tokens alone",
    applyStyleRules("Look At https://X.com/AbC <:Pog:1>", { lowercase: true }) ===
      "look at https://X.com/AbC <:Pog:1>",
  );
  check(
    "persona",
    "a single trailing full stop goes, an ellipsis stays",
    applyStyleRules("ok.\nwait...\nfine. ", { stripTrailingPeriod: true }) === "ok\nwait...\nfine ",
  );
  check(
    "persona",
    "dashes become commas, or vanish at the start of a line",
    applyStyleRules("so — yeah\n— nope", { stripDashes: true }) === "so, yeah\nnope",
  );
  check(
    "persona",
    "no rules leaves the text unchanged",
    applyStyleRules("Hi.", undefined) === "Hi.",
  );
  const all = { lowercase: true, stripTrailingPeriod: true, stripDashes: true };
  check(
    "persona",
    "code is untouched and its edges are not read as line ends",
    applyStyleRules("Use e.g. `npm CI` Here.\n```\nKeep. — This\n```", all) ===
      "use e.g. `npm CI` here\n```\nKeep. — This\n```",
  );
  check(
    "persona",
    "a dash between code spans becomes a comma, not nothing",
    applyStyleRules("`a` — `b`", { stripDashes: true }) === "`a`, `b`",
  );
  check(
    "persona",
    "number ranges keep their en dash; a dash after punctuation or at a line end goes",
    applyStyleRules("2020–2021\nok. — fine\nwait —", { stripDashes: true }) ===
      "2020–2021\nok. fine\nwait",
  );
}

/** Verify the persona-mode system prompt: examples rule, caricature section and its order. */
function checkPersonaPrompt(): void {
  const base = { cloneUserId: "", baseDescription: "desc", name: "Clone" };
  const faithful = getSystemPrompt("Bot", "persona", base);
  check(
    "persona",
    "persona mode explains <examples> and has no caricature section without one",
    faithful.includes("<examples> are real past exchanges by Clone") &&
      !faithful.includes("<caricature>"),
  );
  const loud = getSystemPrompt("Bot", "persona", { ...base, caricature: "turn it up" });
  check(
    "persona",
    "a caricature sits after the persona block",
    loud.indexOf("</persona>") < loud.indexOf("<caricature>") && loud.includes("turn it up"),
  );
  check(
    "persona",
    "the fine-tune fallback prompt does not promise <examples>",
    !getSystemPrompt("Bot", "persona", base, false).includes("<examples>"),
  );
  check(
    "persona",
    "null optional fields count as absent",
    validatePersona({ baseDescription: "", caricature: null, examplesFile: null }, "p.json", true)
      .caricature === undefined,
  );
  check(
    "persona",
    "plain mode mentions neither examples nor caricature",
    !getSystemPrompt("Bot", "plain", { ...base, caricature: "x" }).match(/<examples>|<caricature>/),
  );
  check(
    "persona",
    "a non-string caricature throws",
    throws(() => validatePersona({ baseDescription: "", caricature: 5 }, "p.json", true)),
  );
  check(
    "persona",
    "a non-boolean style rule throws",
    throws(() =>
      validatePersona({ baseDescription: "", styleRules: { lowercase: "yes" } }, "p.json", true),
    ),
  );
  check(
    "persona",
    "valid optional fields are kept",
    validatePersona(
      {
        baseDescription: "",
        examplesFile: "bank.json",
        styleRules: { lowercase: true },
        caricature: "x",
      },
      "p.json",
      true,
    ).styleRules?.lowercase === true,
  );
}

/** Verify a persona-mode reply sends the examples as a quoted user message before history. */
async function checkPersonaReply(): Promise<void> {
  const saved = process.env.BOT_MODE;
  process.env.BOT_MODE = "persona";
  setExampleBank(fixtureBank());
  try {
    const { requests, failed } = await replyAfterFailures([]);
    const messages = (requests[0] ?? []) as Array<{ role: string; content: unknown }>;
    const examplesAt = messages.findIndex(
      (m) =>
        m.role === "user" && typeof m.content === "string" && m.content.startsWith("<examples>"),
    );
    const firstTurn = messages.findIndex((m) => m.content === "alice: turn 1");
    check(
      "persona",
      "the request quotes <examples> before the conversation",
      !failed && examplesAt > 0 && firstTurn > examplesAt,
    );
    check(
      "persona",
      "the closest example (axis 0, from the fake embedding) is included",
      typeof messages[examplesAt]?.content === "string" &&
        messages[examplesAt].content.includes("Clone: zero"),
    );
  } finally {
    setExampleBank(null);
    if (saved === undefined) delete process.env.BOT_MODE;
    else process.env.BOT_MODE = saved;
  }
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
    checkStickers();
    checkReactions();
    await checkStickerSend();
    checkGifSlug();
    checkFailureClassification();
    checkBotMode();
    checkFineTunePrompt();
    checkVersion();
    checkPersonaText();
    checkPersonaValidation();
    checkExchangeBuilder();
    await checkExampleBank();
    checkStyleRules();
    checkPersonaPrompt();
    await checkPersonaReply();
    checkReplyChain();
    await checkReplyRecovery();
    await checkDefaultModel();
    await checkFineTunedModel();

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
