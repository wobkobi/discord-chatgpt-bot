// scripts/lib/dceExchanges.ts
// Turns DiscordChatExporter JSON exports into example exchanges for one person: what others
// said, then what that person said back. Pure, so the smoke test runs it on a fixture.

import type { ExampleExchange, ExampleLine } from "@/types/exampleBank";

/** The parts of a DiscordChatExporter message this reads. */
export interface DceMessage {
  id: string;
  type: string;
  timestamp: string;
  content: string;
  author: { id: string; name: string; nickname?: string; isBot?: boolean };
  mentions?: Array<{ id: string; name: string; nickname?: string }>;
  reference?: { messageId?: string | null } | null;
}

/** One exported channel. */
export interface DceExport {
  channel?: { id?: string; name?: string };
  messages: DceMessage[];
}

/** A built exchange with the time of its reply, for recency ordering. */
export interface TimedExchange extends ExampleExchange {
  at: number;
}

export interface ExchangeOptions {
  /** Gap below which the person's consecutive messages count as one burst. */
  burstGapMs: number;
  /** How far back preceding messages still count as context. */
  contextWindowMs: number;
  /** Preceding messages kept as context when the burst is not a Discord reply. */
  maxContext: number;
  /** Longest context line kept. */
  maxContextChars: number;
  minReplyChars: number;
  maxReplyChars: number;
}

export const DEFAULT_EXCHANGE_OPTIONS: ExchangeOptions = {
  burstGapMs: 60_000,
  contextWindowMs: 10 * 60_000,
  maxContext: 3,
  maxContextChars: 300,
  minReplyChars: 2,
  maxReplyChars: 600,
};

/** Message types that carry chat; joins, pins, boosts and the like are skipped. */
const CHAT_TYPES = new Set(["Default", "Reply"]);

const URL_RE = /https?:\/\/\S+/g;

/**
 * Name a person goes by in the export: server nickname, else username.
 * @param who - Author or mention record.
 * @param who.name - Username.
 * @param who.nickname - Server nickname, when set.
 * @returns The name.
 */
function displayName(who: { name: string; nickname?: string }): string {
  return who.nickname?.trim() || who.name;
}

/**
 * Make message text read the way the bot sees chat: user mentions become "@Name" (the export
 * may keep raw <@id> tags; one not in the message's mention list becomes "@someone", since
 * a raw tag copied into a reply would ping a real person), custom emotes become :name:
 * shortcodes, and channel and role tags become plain "#channel" and "@role".
 * @param message - The exported message.
 * @returns Cleaned, trimmed text.
 */
export function cleanContent(message: DceMessage): string {
  const names = new Map((message.mentions ?? []).map((m) => [m.id, displayName(m)]));
  return message.content
    .replace(/<@!?(\d+)>/g, (_, id: string) => `@${names.get(id) ?? "someone"}`)
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/<#\d+>/g, "#channel")
    .replace(/<@&\d+>/g, "@role")
    .trim();
}

/**
 * Find the person's user ID from an ID or a name. A name matches a username or nickname,
 * ignoring case, and must point at exactly one ID.
 * @param exports - Parsed export files.
 * @param who - User ID or name.
 * @returns The ID and the name to attribute replies to (their most used display name).
 * @throws {Error} When nobody matches, or a name matches several people.
 */
export function resolveTarget(exports: DceExport[], who: string): { id: string; name: string } {
  const byId = new Map<string, Map<string, number>>();
  for (const message of exports.flatMap((e) => e.messages)) {
    const names = byId.get(message.author.id) ?? new Map<string, number>();
    const name = displayName(message.author);
    names.set(name, (names.get(name) ?? 0) + 1);
    if (message.author.name !== name)
      names.set(message.author.name, names.get(message.author.name) ?? 0);
    byId.set(message.author.id, names);
  }
  const wanted = who.trim().toLowerCase();
  const ids = byId.has(who.trim())
    ? [who.trim()]
    : [...byId]
        .filter(([, names]) => [...names.keys()].some((n) => n.toLowerCase() === wanted))
        .map(([id]) => id);
  if (ids.length === 0) throw new Error(`Nobody called "${who}" posts in the export`);
  if (ids.length > 1) {
    throw new Error(
      `"${who}" matches several people (${ids.join(", ")}); pass the user ID instead`,
    );
  }
  const id = ids[0]!;
  const [name] = [...byId.get(id)!].sort((a, b) => b[1] - a[1])[0]!;
  return { id, name };
}

/**
 * Build the person's exchanges from one channel. Consecutive messages of theirs less than
 * `burstGapMs` apart are one reply, joined with newlines, so their habit of sending several
 * short messages survives. Context is the message the burst's first message replied to, or
 * else up to `maxContext` messages from others just before it, within `contextWindowMs` and
 * after their own previous message. Bursts that are empty, link-only, or outside the length
 * limits are dropped.
 * @param channel - One parsed export file.
 * @param targetId - The person's user ID.
 * @param options - Grouping and filter limits.
 * @returns Exchanges in channel order.
 */
export function buildExchanges(
  channel: DceExport,
  targetId: string,
  options: ExchangeOptions = DEFAULT_EXCHANGE_OPTIONS,
): TimedExchange[] {
  const messages = channel.messages
    .filter((m) => CHAT_TYPES.has(m.type))
    .map((m) => ({ ...m, at: Date.parse(m.timestamp), text: cleanContent(m) }))
    .sort((a, b) => a.at - b.at);
  const byId = new Map(messages.map((m) => [m.id, m]));
  // Capped to what the bot shows (EXAMPLE_CONTEXT_MAX_CHARS in characterService), so the
  // embedding matches the text the model sees
  const line = (m: (typeof messages)[number]): ExampleLine => ({
    name: displayName(m.author),
    text: m.text.slice(0, options.maxContextChars),
  });

  const out: TimedExchange[] = [];
  let i = 0;
  while (i < messages.length) {
    const first = messages[i]!;
    if (first.author.id !== targetId) {
      i++;
      continue;
    }
    const burst = [first];
    while (
      i + burst.length < messages.length &&
      messages[i + burst.length]!.author.id === targetId &&
      messages[i + burst.length]!.at - burst[burst.length - 1]!.at < options.burstGapMs
    ) {
      burst.push(messages[i + burst.length]!);
    }

    let context: ExampleLine[] = [];
    const replied = first.reference?.messageId ? byId.get(first.reference.messageId) : undefined;
    if (replied && replied.author.id !== targetId && replied.text) {
      context = [line(replied)];
    } else {
      for (let j = i - 1; j >= 0 && context.length < options.maxContext; j--) {
        const prev = messages[j]!;
        if (prev.author.id === targetId || first.at - prev.at > options.contextWindowMs) break;
        if (prev.text) context.unshift(line(prev));
      }
    }

    const reply = burst
      .map((m) => m.text)
      .filter(Boolean)
      .join("\n");
    const withoutLinks = reply.replace(URL_RE, "").trim();
    if (
      withoutLinks.length >= options.minReplyChars &&
      reply.length <= options.maxReplyChars &&
      !first.author.isBot
    ) {
      out.push({ context, reply, at: burst[burst.length - 1]!.at });
    }
    i += burst.length;
  }
  return out;
}

/**
 * Build exchanges across every channel, drop exact duplicate replies (keeping the newest),
 * and keep the `max` most recent.
 * @param exports - Parsed export files.
 * @param targetId - The person's user ID.
 * @param max - Most exchanges to keep.
 * @param options - Grouping and filter limits.
 * @returns Exchanges, newest first.
 */
export function collectExchanges(
  exports: DceExport[],
  targetId: string,
  max: number,
  options: ExchangeOptions = DEFAULT_EXCHANGE_OPTIONS,
): TimedExchange[] {
  const all = exports
    .flatMap((e) => buildExchanges(e, targetId, options))
    .sort((a, b) => b.at - a.at);
  const seen = new Set<string>();
  const unique = all.filter((ex) => {
    const key = ex.reply.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.slice(0, max);
}

/**
 * The text embedded for one exchange, in the same "Name: text" shape as the reply-time query.
 * @param exchange - The exchange.
 * @param cloneName - Name the reply is attributed to.
 * @returns The text.
 */
export function exchangeText(exchange: ExampleExchange, cloneName: string): string {
  return [
    ...exchange.context.map((l) => `${l.name}: ${l.text}`),
    `${cloneName}: ${exchange.reply}`,
  ].join("\n");
}

/** Typing habits measured over the person's replies, used to suggest styleRules. */
export interface TypingStats {
  lines: number;
  /** Share of lines with letters that have no capital letter. */
  lowercase: number;
  /** Share of lines ending in a single full stop. */
  trailingPeriod: number;
  /** Share of lines with an em or en dash. */
  dashes: number;
  medianReplyChars: number;
}

/**
 * Measure typing habits over the replies.
 * @param exchanges - The person's exchanges.
 * @returns The shares and median reply length.
 */
export function typingStats(exchanges: readonly ExampleExchange[]): TypingStats {
  const lines = exchanges.flatMap((ex) => ex.reply.split("\n")).filter((l) => /\p{L}/u.test(l));
  const share = (test: (l: string) => boolean): number =>
    lines.length ? lines.filter(test).length / lines.length : 0;
  const lengths = exchanges.map((ex) => ex.reply.length).sort((a, b) => a - b);
  return {
    lines: lines.length,
    lowercase: share((l) => l.replace(URL_RE, "") === l.replace(URL_RE, "").toLowerCase()),
    trailingPeriod: share((l) => /(?<!\.)\.\s*$/.test(l)),
    dashes: share((l) => /[–—]/.test(l)),
    medianReplyChars: lengths[Math.floor(lengths.length / 2)] ?? 0,
  };
}
