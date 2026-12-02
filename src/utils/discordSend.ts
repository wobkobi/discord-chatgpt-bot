// src/utils/discordSend.ts
// Splits a reply into payloads that fit Discord's per-message limits (2000 characters,
// 10 attachments) and sends them as a reply followed by follow-ups.

import logger from "@/utils/logger";
import { Message } from "discord.js";

/** Discord's maximum content length for a single message. */
export const DISCORD_MESSAGE_LIMIT = 2000;

/** Discord's maximum number of attachments on a single message. */
export const DISCORD_FILE_LIMIT = 10;

/** Closing fence appended to a chunk that ends inside a code block. */
const FENCE_CLOSE = "\n```";

/** A line that opens or closes a fenced code block; group 1 is the language tag. */
const FENCE_LINE = /^\s*```(\S*)/;

/** Every run of three backticks, used to spot a line that opens and closes a fence inline. */
const FENCE_MARK = /```/g;

/**
 * Longest language tag carried over when a code block is reopened in the next chunk. A
 * longer tag (or code glued to the opening fence) is dropped, so the reopen prefix stays
 * small and cannot push a chunk past the limit.
 */
const MAX_FENCE_TAG = 20;

/** A generated file to attach, such as a rendered maths image. */
export interface OutgoingFile {
  attachment: Buffer;
  name: string;
}

/** One message's worth of content, attachments and stickers. */
export interface SendPayload {
  content?: string;
  files?: OutgoingFile[];
  /** IDs of stickers to send; Discord allows one per message. */
  stickers?: string[];
}

/**
 * Work out the fence state at the end of a piece of text.
 * @param text - Text to scan line by line.
 * @param openFence - Opening fence line (three backticks plus an optional language tag) in effect before the text, or null.
 * @returns The opening fence still in effect after the text, or null when outside a block.
 */
function fenceStateAfter(text: string, openFence: string | null): string | null {
  let fence = openFence;
  for (const line of text.split("\n")) {
    const match = FENCE_LINE.exec(line);
    if (!match) continue;
    if (fence) {
      fence = null;
      continue;
    }
    // An even count of fence marks is a whole code span on one line, which opens nothing
    if ((line.match(FENCE_MARK)?.length ?? 0) % 2 === 0) continue;
    const tag = match[1] ?? "";
    fence = tag.length <= MAX_FENCE_TAG ? `\`\`\`${tag}` : "```";
  }
  return fence;
}

/**
 * Pick where to cut so the piece stays within the budget: the last newline, else the last
 * space, else a hard cut. A hard cut never splits a UTF-16 surrogate pair.
 * @param text - Remaining text, longer than the budget.
 * @param budget - Maximum length of the piece.
 * @returns Index to cut at; the separator (if any) sits at this index.
 */
function findCut(text: string, budget: number): number {
  const window = text.slice(0, budget + 1);
  const newline = window.lastIndexOf("\n", budget);
  if (newline > 0) return newline;
  const space = window.lastIndexOf(" ", budget);
  if (space > 0) return space;
  const code = text.charCodeAt(budget - 1);
  return code >= 0xd800 && code <= 0xdbff && budget > 1 ? budget - 1 : budget;
}

/**
 * Split text into chunks of at most `max` characters. Prefers newline boundaries, then
 * spaces, then a hard cut. When a cut lands inside a fenced code block, the chunk is closed with a
 * fence and the next chunk reopens it with the same language tag, so each message renders
 * on its own. Whitespace-only chunks are dropped, so blank text yields an empty array.
 * @param text - Full reply text.
 * @param max - Maximum characters per chunk.
 * @returns Chunks in order, each at most `max` characters.
 */
export function splitMessage(text: string, max = DISCORD_MESSAGE_LIMIT): string[] {
  const chunks: string[] = [];
  let remaining = text;
  let openFence: string | null = null;

  while (remaining.trim()) {
    // Drop the reopen prefix when it would leave no room for text, so the length guarantee
    // holds even for a tiny max
    let prefix = openFence ? `${openFence}\n` : "";
    if (prefix.length + FENCE_CLOSE.length >= max) prefix = "";
    if (prefix.length + remaining.length <= max) {
      chunks.push(prefix + remaining);
      break;
    }
    // Always reserve room for a closing fence: whether one is needed is only known after
    // the cut, and a few spare characters cost nothing.
    const budget = Math.max(1, max - prefix.length - FENCE_CLOSE.length);
    const cut = findCut(remaining, budget);
    const piece = remaining.slice(0, cut);
    // Drop the separator the cut landed on so the next chunk does not start with it
    remaining = /[\n ]/.test(remaining[cut] ?? "")
      ? remaining.slice(cut + 1)
      : remaining.slice(cut);

    const fenceAfter = fenceStateAfter(piece, openFence);
    const chunk = prefix + piece + (fenceAfter ? FENCE_CLOSE : "");
    if (chunk.trim()) chunks.push(chunk);
    openFence = fenceAfter;
  }
  return chunks;
}

/**
 * Pair text chunks with batches of at most {@link DISCORD_FILE_LIMIT} files. Chunk N carries
 * file batch N; any batches left over once the text runs out go as file-only payloads.
 * A sticker rides on the last payload so it lands after the text, the way a person sends one.
 * @param text - Full reply text.
 * @param files - Files to attach.
 * @param stickerId - Sticker to send with the reply, if any.
 * @returns Payloads in send order; empty when there is no text, no files and no sticker.
 */
export function planPayloads(
  text: string,
  files: OutgoingFile[],
  stickerId?: string,
): SendPayload[] {
  const chunks = splitMessage(text);
  const batches: OutgoingFile[][] = [];
  for (let i = 0; i < files.length; i += DISCORD_FILE_LIMIT) {
    batches.push(files.slice(i, i + DISCORD_FILE_LIMIT));
  }
  const payloads: SendPayload[] = [];
  for (let i = 0; i < Math.max(chunks.length, batches.length); i++) {
    const payload: SendPayload = {};
    if (chunks[i] !== undefined) payload.content = chunks[i];
    if (batches[i] !== undefined) payload.files = batches[i];
    payloads.push(payload);
  }
  if (stickerId) {
    const last = payloads.at(-1);
    if (last) last.stickers = [stickerId];
    else payloads.push({ stickers: [stickerId] });
  }
  return payloads;
}

/** Discord's "Invalid sticker sent" error code. */
const INVALID_STICKER_CODE = 50081;

/** Discord's "Invalid form body" error code, used when a sticker ID fails validation. */
const INVALID_FORM_BODY_CODE = 50035;

/**
 * Whether a send failed because of the sticker. Only these are retried: after a timeout or
 * a 5xx the message may already be posted, and a blind retry would post it twice.
 * @param err - Error thrown by the send.
 * @returns True when Discord rejected the sticker itself.
 */
function isStickerError(err: unknown): boolean {
  const { code, rawError } = (err ?? {}) as { code?: unknown; rawError?: unknown };
  if (code === INVALID_STICKER_CODE) return true;
  return code === INVALID_FORM_BODY_CODE && JSON.stringify(rawError ?? "").includes("sticker");
}

/**
 * Send one payload, and if Discord rejected its sticker, try once more without it. A
 * sticker can be deleted or lose its boost slot between the prompt and the send, and that
 * should cost the sticker, not the reply. A sticker-only payload has nothing left to send.
 * @param send - Sender for this payload.
 * @param payload - Payload to send.
 * @returns The sent message, or null when only a sticker was dropped.
 * @throws The send error when it was not about the sticker, or the retry also failed.
 */
async function sendWithStickerFallback(
  send: (payload: SendPayload) => Promise<Message>,
  payload: SendPayload,
): Promise<Message | null> {
  if (!payload.stickers?.length) return send(payload);
  try {
    return await send(payload);
  } catch (err) {
    if (!isStickerError(err)) throw err;
    logger.warn("[discordSend] Discord rejected the sticker; sending without it:", err);
    if (!payload.content && !payload.files?.length) return null;
    return send({ ...payload, stickers: undefined });
  }
}

/**
 * Send a reply through caller-supplied senders: the first payload via `first`, the rest via
 * `rest`, in order.
 *
 * Only a failure on the first payload is thrown, since then the user has seen nothing and
 * the caller should report the error. Once the first message is out, a failed follow-up is
 * logged and sending stops: the messages already sent are returned so the caller can record
 * the reply and map their IDs, rather than answering a half-delivered reply with an error.
 * @param text - Full reply text.
 * @param files - Files to attach.
 * @param first - Sends the first payload (a reply, or an interaction's editReply).
 * @param rest - Sends each follow-up payload.
 * @param stickerId - Sticker to send with the last message, if any.
 * @returns Every message sent, in order; empty when there was nothing to send, and short
 *   of the full plan when a follow-up failed.
 */
export async function sendChunked(
  text: string,
  files: OutgoingFile[],
  first: (payload: SendPayload) => Promise<Message>,
  rest: (payload: SendPayload) => Promise<Message>,
  stickerId?: string,
): Promise<Message[]> {
  const payloads = planPayloads(text, files, stickerId);
  const sent: Message[] = [];
  for (const [i, payload] of payloads.entries()) {
    if (i === 0) {
      const msg = await sendWithStickerFallback(first, payload);
      if (msg) sent.push(msg);
      continue;
    }
    try {
      const msg = await sendWithStickerFallback(rest, payload);
      if (msg) sent.push(msg);
    } catch (err) {
      logger.error(
        `[discordSend] Follow-up ${i + 1} of ${payloads.length} failed to send; the reply was cut short:`,
        err,
      );
      break;
    }
  }
  return sent;
}

/**
 * Reply to a message, splitting the text and files across as many messages as Discord's
 * limits require. Only the first message is a reply (and pings the author); the rest are
 * sent to the channel.
 * @param message - Message being answered.
 * @param text - Full reply text.
 * @param files - Files to attach.
 * @param stickerId - Sticker to send with the last message, if any.
 * @returns Every message sent, in order; see {@link sendChunked} for partial failures.
 */
export function replyChunked(
  message: Message,
  text: string,
  files: OutgoingFile[],
  stickerId?: string,
): Promise<Message[]> {
  const channel = message.channel;
  return sendChunked(
    text,
    files,
    (payload) => message.reply(payload),
    (payload) => (channel.isSendable() ? channel.send(payload) : message.reply(payload)),
    stickerId,
  );
}
