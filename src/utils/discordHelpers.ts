// src/utils/discordHelpers.ts
// Utilities for normalising Discord messages: fixing mentions, formatting markdown and maths,
// substituting emoji shortcodes, reading display and mention names, constructing chat message
// objects, and stripping URL queries.

import type { MentionNames } from "@/services/promptFormat";
import { ChatMessage } from "@/types/chat";
import logger from "@/utils/logger";
import { Guild, Message } from "discord.js";

/**
 * Escape TeX sequences so they render correctly within Discord markdown by wrapping them in backticks.
 * @param text - Raw text potentially containing LaTeX bracket sequences.
 * @returns The input text with all `\[...\]` sequences escaped.
 */
function fixMathFormatting(text: string): string {
  return text.replace(/\\\[[^\]]*\\\]/g, (m) => `\`${m}\``);
}

/**
 * Normalise Discord mention syntax to `<@id>` so later sanitising can strip it in one form.
 * Other `@` characters are left alone: they belong to URLs, emails and code.
 * @param text - The raw message text containing Discord mentions.
 * @returns The text with unified mention format `<@id>`.
 */
function fixMentions(text: string): string {
  return text.replace(/<@!?(\d+)>/g, "<@$1>").replace(/<(\d+)>/g, "<@$1>");
}

/**
 * Apply Discord markdown preprocessing: normalise mentions then escape TeX maths sequences.
 * @param text - The raw message text to format.
 * @returns The formatted text, safe for Discord display.
 */
export function applyDiscordMarkdownFormatting(text: string): string {
  return fixMathFormatting(fixMentions(text));
}

/**
 * Resolve every emote reference in a message against the guild's live emoji cache.
 *
 * The model writes shortcodes in whatever case it feels like - usually all lowercase, since
 * that is the convention for built-in emoji - so `:britishcat:` has to resolve the emote named
 * `britishCat` rather than ship as literal text. An exact match still wins, because a guild may
 * hold two emotes whose names differ only by case.
 *
 * Shortcodes and already-written tags are matched in one alternation so a well-formed
 * `<:name:id>` is consumed whole. Matching shortcodes on their own rewrites the `:name:` nested
 * inside such a tag and yields `<<:name:id>id>`, which renders as nothing.
 *
 * A tag is re-resolved by name rather than trusted, because an emote that has since been renamed,
 * deleted or re-uploaded carries a dead ID. Resolution goes through `emoji.toString()`, which
 * supplies the `a:` prefix animated emotes require - an animated emote sent as a static
 * `<:name:id>` tag does not render.
 *
 * References that resolve to nothing are dropped along with the spaces or tabs before them,
 * since a literal `:name:` or a dead tag is noise to the reader; newlines are kept so dropping
 * a reference never joins two lines. All-digit shortcodes are left untouched so clock times
 * such as `10:30:45` survive.
 *
 * Code is never rewritten: fenced blocks and inline code spans are passed through as-is, since
 * `std::string::npos` or a slice like `x[1:step:2]` would otherwise lose their `:name:` part.
 * @param text - The message text containing shortcodes or emote tags.
 * @param guild - The Discord guild from which to resolve custom emoji.
 * @returns The text with each reference replaced by a live tag, and unresolvable ones removed.
 */
export function replaceEmojiShortcodes(text: string, guild: Guild): string {
  const resolve = (name: string): string | null => {
    const lower = name.toLowerCase();
    const emoji =
      guild.emojis.cache.find((e) => e.name === name) ??
      guild.emojis.cache.find((e) => e.name?.toLowerCase() === lower);
    return emoji ? emoji.toString() : null;
  };

  const replaceInProse = (prose: string): string =>
    prose.replace(
      /([ \t]*)(?:<a?:([A-Za-z0-9_]+):\d+>|:([A-Za-z0-9_]{2,}):)/g,
      (match: string, space: string, tagName?: string, shortcode?: string) => {
        const name = tagName ?? shortcode;
        if (!name) return match;
        // A bare :30: is a timestamp fragment, not an emote; only tags may be all digits
        if (!tagName && !/[A-Za-z_]/.test(name)) return match;
        const tag = resolve(name);
        return tag ? `${space}${tag}` : "";
      },
    );

  return mapOutsideCode(text, replaceInProse).trim();
}

/**
 * Matches Discord code: a fenced block (an unclosed fence runs to the end of the text, as
 * Discord renders it), a double-backtick span (which may contain single backticks), or a
 * single-backtick span on one line.
 */
const CODE_SPAN_RE = /```[\s\S]*?(?:```|$)|``[^`]+?``|`[^`\n]+`/g;

/**
 * Apply a transform to the parts of a message that are not code, leaving fenced blocks and
 * inline code spans byte-for-byte intact.
 * @param text - Message text.
 * @param transform - Rewrites one stretch of non-code text.
 * @returns The text with every non-code stretch transformed.
 */
function mapOutsideCode(text: string, transform: (prose: string) => string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(CODE_SPAN_RE)) {
    out += transform(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return out + transform(text.slice(last));
}

/**
 * Reduce a username to the characters OpenAI accepts in a message `name` field.
 * @param username - Discord username.
 * @returns The name with anything outside letters, digits, _ and - replaced, at most 64 chars.
 */
export function apiSafeName(username: string): string {
  return username.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

/**
 * The name people see for a message's author: server nickname, then global display name,
 * then username.
 * @param message - The Discord message.
 * @returns The author's display name.
 */
export function displayNameOf(message: Message): string {
  return message.member?.displayName ?? message.author.globalName ?? message.author.username;
}

/**
 * Collect display names for every user, role and channel a message mentions, so the tags
 * can be shown to the model as readable names. Member nicknames override global names.
 * @param message - The Discord message.
 * @returns Name maps keyed by ID.
 */
export function mentionNamesOf(message: Message): MentionNames {
  const users = new Map<string, string>();
  for (const user of message.mentions.users.values()) {
    users.set(user.id, user.globalName ?? user.username);
  }
  for (const member of message.mentions.members?.values() ?? []) {
    users.set(member.id, member.displayName);
  }
  const roles = new Map<string, string>();
  for (const role of message.mentions.roles.values()) roles.set(role.id, role.name);
  const channels = new Map<string, string>();
  for (const channel of message.mentions.channels.values()) {
    const name = "name" in channel ? channel.name : null;
    if (name) channels.set(channel.id, name);
  }
  return { users, roles, channels };
}

/**
 * List a guild's custom emote names, sorted so the roster text is identical between calls
 * and the per-guild system message stays prompt-cacheable. Read straight off the cache so a
 * rename or a new upload shows up on the next reply.
 * @param guild - The Discord guild.
 * @returns Emote names in code-point order.
 */
export function guildEmoteNames(guild: Guild): string[] {
  return guild.emojis.cache
    .map((e) => e.name)
    .filter((n): n is string => n !== null)
    .sort();
}

/**
 * List the guild's own sticker names, sorted for a cacheable roster like
 * {@link guildEmoteNames}. Stickers the guild cannot use right now (lost boost slots) are
 * left out, since sending one fails.
 * @param guild - The Discord guild.
 * @returns Sticker names in code-point order.
 */
export function guildStickerNames(guild: Guild): string[] {
  return guild.stickers.cache
    .filter((s) => s.available !== false)
    .map((s) => s.name)
    .sort();
}

/**
 * A sticker tag the model writes to send one of the guild's stickers. The name stops at `]`
 * or a line break so a stray `[STICKER:` cannot swallow the rest of the reply.
 */
const STICKER_TAG_RE = /\[sticker:[ \t]*([^\]\n]*?)[ \t]*\]/gi;

/** Result of {@link resolveStickerTag}. */
export interface ResolvedSticker {
  /** Reply text with every sticker tag removed. */
  text: string;
  /** The sticker to send, when a tag named one of the guild's stickers. */
  sticker?: { id: string; name: string };
}

/**
 * Pull `[STICKER: name]` tags out of a reply and resolve the first one that names a usable
 * sticker on this guild (case-insensitive). Every tag is stripped either way: an unknown
 * name is invented, and a second sticker cannot be sent since Discord allows one per message.
 * Without a guild (DMs) the tags are only stripped.
 * @param text - Reply text from the model.
 * @param guild - Guild the reply goes to, or null in a DM.
 * @returns The cleaned text and the sticker to send, if any.
 */
export function resolveStickerTag(text: string, guild: Guild | null): ResolvedSticker {
  let sticker: ResolvedSticker["sticker"];
  let found = false;
  const cleaned = text.replace(STICKER_TAG_RE, (_tag, rawName: string) => {
    found = true;
    if (!sticker && guild) {
      const wanted = rawName.toLowerCase();
      const match = guild.stickers.cache.find(
        (s) => s.available !== false && s.name.toLowerCase() === wanted,
      );
      if (match) sticker = { id: match.id, name: match.name };
    }
    return "";
  });
  if (!found) return { text };
  // A tag on its own line leaves an empty line behind; collapse the gap it opened
  const tidied = cleaned
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return sticker ? { text: tidied, sticker } : { text: tidied };
}

/**
 * Construct a standardised ChatMessage object from a Discord Message.
 * @param message - The original Discord message.
 * @param role - Sender role in the conversation ('user' or 'assistant').
 * @param botName - Bot display name, used as the name when role is 'assistant'.
 * @returns A ChatMessage containing id, role, name, display name, content, optional replyToId, and any image attachments.
 */
export function createChatMessage(
  message: Message,
  role: "user" | "assistant",
  botName?: string,
): ChatMessage {
  const name = role === "user" ? apiSafeName(message.author.username) : (botName ?? "Bot");
  const attachmentUrls = message.attachments.size
    ? Array.from(message.attachments.values())
        .filter((a) => a.contentType?.startsWith("image/"))
        .map((a) => a.url)
    : undefined;
  return {
    id: message.id,
    role,
    name,
    displayName: role === "user" ? displayNameOf(message) : (botName ?? "Bot"),
    userId: role === "user" ? message.author.id : undefined,
    content: message.content,
    replyToId: message.reference?.messageId,
    attachmentUrls,
  };
}

/**
 * Strip query strings from a URL so comparison uses only origin and pathname.
 * @param url - The full URL potentially containing query parameters.
 * @returns The URL without its query string.
 */
export function stripQuery(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    logger.warn("[discordHelpers] stripQuery: invalid URL, returning original", url);
    return url;
  }
}
