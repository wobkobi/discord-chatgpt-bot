// src/controllers/messageController.ts
// Manages incoming Discord messages: applies rate limits, tracks conversation threads,
// updates long-term memory, triggers AI reply generation, and persists chat state.

import { cloneUserId } from "@/services/characterService";
import {
  MEMORY_REPLY_MAX_CHARS,
  MEMORY_USER_MAX_CHARS,
  formatChannelHistoryLine,
  joinChannelHistory,
  replaceGifUrls,
  resolveMentions,
  truncateForMemory,
} from "@/services/promptFormat";
import { generateReply } from "@/services/replyService";
import { updateCloneMemory } from "@/store/cloneMemory";
import { updateUserMemory } from "@/store/userMemory";
import { ConversationContext } from "@/types/chat";
import { isBotReady } from "@/utils/botState";
import {
  createChatMessage,
  displayNameOf,
  guildEmoteNames,
  guildStickerNames,
  mentionNamesOf,
  replaceEmojiShortcodes,
  resolveStickerTag,
} from "@/utils/discordHelpers";
import { replyChunked } from "@/utils/discordSend";
import { loadConversations, saveConversations } from "@/utils/fileUtils";
import logger from "@/utils/logger";
import {
  clampTimeoutMs,
  getCooldownConfig,
  getCooldownContext,
  getInterjectionChance,
  isCooldownActive,
  manageCooldown,
} from "@/utils/rateControl";
import { extractInputs } from "@/utils/urlExtractor/index";
import { Client, Message } from "discord.js";
import OpenAI from "openai";

/**
 * Maximum number of messages a thread holds before it is reset. Nothing is lost: every
 * exchange is already in long-term memory, which renders the dropped turns once their
 * message IDs leave the thread.
 */
const MESSAGE_LIMIT = 10;

/** Channel messages fetched for a fresh thread; promptFormat trims them to its budget. */
const CHANNEL_HISTORY_FETCH = 20;

/** Maximum threads kept in memory per context before the oldest are dropped. */
const THREAD_LIMIT = 100;

const histories = new Map<string, Map<string, ConversationContext>>();
const idMaps = new Map<string, Map<string, string>>();

/**
 * Per context, the ID of each follow-up chunk of a multi-message reply mapped to the reply's
 * first chunk. History holds one assistant entry per reply, keyed by the first chunk, so a
 * reply to chunk 2+ has its replyToId rewritten through this map or the chain walk would
 * stop there. Held in memory only: after a restart a reply to a follow-up chunk is not
 * found in the ID map either, so it starts a fresh thread.
 */
const chunkAliases = new Map<string, Map<string, string>>();

/**
 * Fetch a context's chunk alias map, creating it on first use.
 * @param contextKey - Guild ID, or user ID for a DM.
 * @returns The context's alias map from {@link chunkAliases}.
 */
function aliasesFor(contextKey: string): Map<string, string> {
  let aliases = chunkAliases.get(contextKey);
  if (!aliases) {
    aliases = new Map();
    chunkAliases.set(contextKey, aliases);
  }
  return aliases;
}

/** In-flight loads per context key, so two quick messages share one disk read. */
const pendingLoads = new Map<string, Promise<void>>();

/**
 * Drop the least recently used threads and their message-ID mappings once a context
 * exceeds {@link THREAD_LIMIT}, keeping long-running instances memory-bounded. Map insertion
 * order doubles as recency because {@link touchThread} re-inserts a thread on every use.
 * Dropped thread IDs are collected first so the ID map is swept once, not once per thread,
 * which matters when a large saved file is trimmed on load.
 * @param convMap - Thread map for one context.
 * @param convIds - Message-ID to thread-ID map for the same context.
 * @param aliases - Chunk alias map for the same context; entries for dropped IDs go too.
 */
function pruneThreads(
  convMap: Map<string, ConversationContext>,
  convIds: Map<string, string>,
  aliases: Map<string, string>,
): void {
  if (convMap.size <= THREAD_LIMIT) return;
  const dropped = new Set<string>();
  for (const threadId of convMap.keys()) {
    if (convMap.size <= THREAD_LIMIT) break;
    convMap.delete(threadId);
    dropped.add(threadId);
  }
  for (const [msgId, threadId] of convIds) {
    if (!dropped.has(threadId)) continue;
    convIds.delete(msgId);
    aliases.delete(msgId);
  }
}

/**
 * Fetch a thread, creating it if missing, and move it to the most recent end of the map
 * so {@link pruneThreads} evicts by last use rather than by creation.
 * @param convMap - Thread map for one context.
 * @param convIds - Message-ID to thread-ID map for the same context.
 * @param aliases - Chunk alias map for the same context.
 * @param threadId - Thread to fetch.
 * @returns The thread's conversation context.
 */
function touchThread(
  convMap: Map<string, ConversationContext>,
  convIds: Map<string, string>,
  aliases: Map<string, string>,
  threadId: string,
): ConversationContext {
  const existing = convMap.get(threadId);
  if (existing) {
    convMap.delete(threadId);
    convMap.set(threadId, existing);
    return existing;
  }
  const created: ConversationContext = { messages: new Map() };
  convMap.set(threadId, created);
  pruneThreads(convMap, convIds, aliases);
  return created;
}

/**
 * Make sure a context's saved threads are in memory before it is used. Without this, a
 * context that was not preloaded (any DM) would start empty and the next save would
 * overwrite its file. Concurrent callers for the same key await the same load.
 * @param contextKey - Guild ID, or user ID for a DM.
 * @returns Promise that resolves once the context is present in memory.
 */
async function ensureContextLoaded(contextKey: string): Promise<void> {
  if (histories.has(contextKey)) return;
  let pending = pendingLoads.get(contextKey);
  if (!pending) {
    pending = loadConversations(contextKey, histories, idMaps)
      .then(() =>
        pruneThreads(histories.get(contextKey)!, idMaps.get(contextKey)!, aliasesFor(contextKey)),
      )
      .finally(() => pendingLoads.delete(contextKey));
    pendingLoads.set(contextKey, pending);
  }
  await pending;
}

/** Contexts whose threads changed since they were last written to disk. */
const dirtyContexts = new Set<string>();

/** Tail of the save queue, so overlapping saves of one file land in request order. */
let saveQueue: Promise<void> = Promise.resolve();

let saveTimer: NodeJS.Timeout | undefined;

/**
 * Write every dirty context, one file per call so a failure is pinned to its own context.
 * Each key leaves the dirty set before its write starts: saveConversations snapshots the
 * threads synchronously, so a change made while the write is in flight marks the key dirty
 * again and is picked up next time. A failed key goes back in the set for the next save.
 * @returns Promise that resolves once every dirty context is written; rejects if any write failed.
 */
function saveDirtyContexts(): Promise<void> {
  const run = saveQueue.then(async () => {
    const failures: unknown[] = [];
    for (const key of [...dirtyContexts]) {
      const convs = histories.get(key);
      dirtyContexts.delete(key);
      if (!convs) continue;
      try {
        await saveConversations(new Map([[key, convs]]));
      } catch (err) {
        dirtyContexts.add(key);
        failures.push(err);
      }
    }
    if (failures.length) {
      throw new AggregateError(
        failures,
        `Failed to save ${failures.length} conversation context(s)`,
      );
    }
  });
  // Keep the queue alive after a failure so later saves still run
  saveQueue = run.catch(() => {});
  return run;
}

/** Debounce window between the last change and the save. */
const SAVE_DEBOUNCE_MS = 5000;

/** Wait before retrying a failed save; long enough that a persistent disk fault cannot spin. */
const SAVE_RETRY_MS = 30_000;

/**
 * Debounces conversation persistence, writing dirty contexts once `delayMs` passes with no
 * further change. A failed save leaves its keys dirty and schedules a retry after
 * {@link SAVE_RETRY_MS}, unless a newer change has already scheduled a save of its own.
 * @param delayMs - Wait before writing.
 */
function scheduleSave(delayMs = SAVE_DEBOUNCE_MS): void {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    saveDirtyContexts().catch((err) => {
      logger.error("[messageController] Failed to save conversations; retrying later:", err);
      if (!saveTimer && dirtyContexts.size > 0) scheduleSave(SAVE_RETRY_MS);
    });
  }, delayMs);
}

/**
 * Record that a context's threads changed and schedule a debounced save.
 * @param contextKey - Guild ID, or user ID for a DM.
 */
function markDirty(contextKey: string): void {
  dirtyContexts.add(contextKey);
  scheduleSave();
}

/**
 * Cancel any pending debounced save and write every dirty context now. Called on shutdown
 * so the last few seconds of replies are not lost to the debounce window.
 * @returns Promise that resolves once every dirty context has been written; rejects if any write failed.
 */
export async function flushConversations(): Promise<void> {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  await saveDirtyContexts();
}

/** Reply workflows currently running, so shutdown can wait for them before flushing. */
const inFlightReplies = new Set<Promise<void>>();

/**
 * Register a reply workflow in {@link inFlightReplies} until it settles. Used for message
 * replies here and for /ask, so shutdown waits on both.
 * @param task - The running reply.
 * @returns The same promise, for the caller to await.
 */
export function trackReply(task: Promise<void>): Promise<void> {
  inFlightReplies.add(task);
  const done = (): void => {
    inFlightReplies.delete(task);
  };
  // Two-argument then, not finally: finally would re-raise a rejection on a promise no one awaits
  task.then(done, done);
  return task;
}

/**
 * Wait for every reply workflow running right now to finish or fail. The caller applies
 * its own deadline.
 * @returns Promise that resolves once all current replies have settled.
 */
export async function waitForInFlightReplies(): Promise<void> {
  await Promise.allSettled([...inFlightReplies]);
}

/** Tail of each thread's queue, keyed by context and thread; removed once the queue drains. */
const threadTails = new Map<string, Promise<void>>();

/**
 * Run work for one thread after any earlier work for the same thread has finished.
 * Without this, two replies into one thread could both pass the {@link MESSAGE_LIMIT} check,
 * and one reset would wipe the other's in-flight user message.
 * @param key - Context-qualified thread key.
 * @param fn - Work to run while holding the thread.
 * @returns Whatever `fn` resolves to.
 */
async function withThreadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = threadTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolveHeld) => {
    release = resolveHeld;
  });
  // The tail only ever resolves (held is never rejected), so a failed reply cannot jam the queue
  const tail = previous.then(() => held);
  threadTails.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (threadTails.get(key) === tail) threadTails.delete(key);
  }
}

const interjectionTimers = new Map<string, NodeJS.Timeout>();

/** Tracks how many non-bot messages have occurred since the last bot message in each channel. */
const messagesSinceBot = new Map<string, number>();

/**
 * Performs the full reply workflow for a single incoming message.
 * @param message - The Discord message to reply to.
 * @param client - The Discord client instance.
 * @param openai - The OpenAI client instance.
 * @param interject - True if this is a spontaneous interjection rather than a direct reply.
 */
async function doReply(
  message: Message,
  client: Client,
  openai: OpenAI,
  interject: boolean,
): Promise<void> {
  const cleanContent = message.content
    .replace(new RegExp(`<@!?${client.user!.id}>`, "g"), "")
    .trim();

  if (message.channel.isTextBased() && "sendTyping" in message.channel) {
    message.channel.sendTyping().catch(() => {});
  }

  const userId = message.author.id;
  const guildId = message.guild?.id ?? null;

  if (userId === cloneUserId) {
    await updateCloneMemory(userId, { timestamp: Date.now(), content: cleanContent });
  }

  const { useCooldown, cooldownTime } = getCooldownConfig(guildId);
  const cdKey = getCooldownContext(guildId, userId);
  if (useCooldown && isCooldownActive(cdKey)) {
    // An interjection was never asked for, so a cooldown warning would be noise
    if (interject) return;
    const warn = await message.reply(`⏳ Cooldown: ${cooldownTime.toFixed(2)}s`);
    setTimeout(() => warn.delete().catch(() => {}), clampTimeoutMs(cooldownTime * 1000));
    return;
  }
  if (useCooldown) manageCooldown(guildId, userId);

  const contextKey = guildId ?? userId;
  await ensureContextLoaded(contextKey);

  const convIds = idMaps.get(contextKey)!;
  const replyToId = message.reference?.messageId;
  const threadId =
    replyToId && convIds.has(replyToId)
      ? convIds.get(replyToId)!
      : `${message.channel.id}-${message.id}`;

  // The cooldown check stays above so a cooled-down message is answered without queueing
  await withThreadLock(`${contextKey}:${threadId}`, () =>
    replyInThread(message, client, openai, interject, contextKey, threadId, cleanContent),
  );
}

/**
 * The part of the reply workflow that reads and writes one thread. Callers hold the
 * thread's lock, so the history, the thread reset and ID mappings never interleave
 * with another reply into the same thread.
 * @param message - The Discord message to reply to.
 * @param client - The Discord client instance.
 * @param openai - The OpenAI client instance.
 * @param interject - True if this is a spontaneous interjection rather than a direct reply.
 * @param contextKey - Guild ID, or user ID for a DM.
 * @param threadId - Thread the message belongs to.
 * @param cleanContent - Message text with the bot's own mention stripped.
 */
async function replyInThread(
  message: Message,
  client: Client,
  openai: OpenAI,
  interject: boolean,
  contextKey: string,
  threadId: string,
  cleanContent: string,
): Promise<void> {
  const userId = message.author.id;
  const convIds = idMaps.get(contextKey)!;
  const aliases = aliasesFor(contextKey);
  convIds.set(message.id, threadId);

  const conversation = touchThread(histories.get(contextKey)!, convIds, aliases, threadId);

  const botName = client.user!.displayName;
  // Mentions become "@Name" here, once, so the thread, memory and prompt all hold the same
  // readable text; the message's mention collections are gone once it leaves this handler
  const promptContent = resolveMentions(cleanContent, mentionNamesOf(message));
  const userChat = createChatMessage(message, "user", botName);
  userChat.content = promptContent;
  // A reply to a follow-up chunk points at the first chunk, where the assistant turn lives
  if (userChat.replyToId)
    userChat.replyToId = aliases.get(userChat.replyToId) ?? userChat.replyToId;
  conversation.messages.set(message.id, userChat);
  markDirty(contextKey);

  // Channel history is only used by replyService on new threads; skip the fetch otherwise
  let channelHistory: string | undefined;
  if (conversation.messages.size <= 1) {
    try {
      const fetched = await message.channel.messages.fetch({ limit: CHANNEL_HISTORY_FETCH });
      const now = Date.now();
      const newestFirst = Array.from(fetched.values())
        .filter((msg) => msg.id !== message.id)
        .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
      const lines: string[] = [];
      for (const msg of newestFirst) {
        const line = formatChannelHistoryLine({
          timestamp: msg.createdTimestamp,
          speaker: msg.author.id === client.user!.id ? "You" : displayNameOf(msg),
          content: resolveMentions(msg.content, mentionNamesOf(msg)),
          hasAttachment: msg.attachments.size > 0 || msg.stickers.size > 0,
          now,
        });
        if (line) lines.push(line);
      }
      channelHistory = joinChannelHistory(lines) || undefined;
    } catch (err) {
      logger.error("[messageController] Failed to fetch channel history:", err);
    }
  }

  const { blocks, genericUrls } = await extractInputs(message);

  if (conversation.messages.size >= MESSAGE_LIMIT) {
    // Reset the thread but keep the message being answered - clearing it too would
    // hand generateReply an empty prompt. Old ID mappings die with the history.
    conversation.messages.clear();
    conversation.messages.set(message.id, userChat);
    for (const [msgId, tid] of convIds) {
      if (tid !== threadId || msgId === message.id) continue;
      convIds.delete(msgId);
      aliases.delete(msgId);
    }
    markDirty(contextKey);
  }

  const scope = message.guild ? message.guild.id : "dm";
  const { text, mathBuffers, failed } = await generateReply(
    conversation.messages,
    message.id,
    openai,
    userId,
    {
      botName,
      scope,
      channelHistory,
      blocks,
      genericUrls,
      emoteNames: message.guild ? guildEmoteNames(message.guild) : [],
      stickerNames: message.guild ? guildStickerNames(message.guild) : [],
      interject,
    },
  );

  // Nobody asked for an interjection, so a failure notice would be an unprompted error
  if (failed && interject) {
    logger.warn(`[messageController] Interjection on ${message.id} failed; staying silent`);
    return;
  }

  const attachments = mathBuffers.map((buf, i) => ({ attachment: buf, name: `math-${i}.png` }));
  // A sticker tag is pulled out before emotes resolve, so its name is never read as text.
  // An error notice carries no tag, so this is a no-op on a failed reply.
  const { text: untagged, sticker } = resolveStickerTag(text, message.guild);
  const resolved = message.guild ? replaceEmojiShortcodes(untagged, message.guild) : untagged;
  // A reply that was nothing but unresolvable emotes resolves to an empty string, which the
  // Discord API rejects; send the unresolved text rather than throwing away the whole reply.
  // A sticker on its own is a whole reply, so empty text is kept when one is attached.
  const output = resolved || (sticker ? "" : untagged);
  const sent = await replyChunked(message, output, attachments, sticker?.id);
  const [first] = sent;
  if (!first) {
    logger.warn(`[messageController] Empty reply for message ${message.id}; nothing sent`);
    return;
  }
  // An error message is shown to the user but is not the bot's turn: recording it would
  // feed "I couldn't reach OpenAI" back to the model as something it said
  if (failed) return;

  // Map every sent chunk to the thread; history keeps one assistant entry with the full
  // text (even when a failed follow-up cut the send short) keyed by the first chunk, so a
  // long reply uses one MESSAGE_LIMIT slot. The alias leads a reply to chunk 2+ back to it.
  for (const part of sent) {
    convIds.set(part.id, threadId);
    if (part.id !== first.id) aliases.set(part.id, first.id);
  }
  // The sticker is noted in the text so the model sees what it sent and does not repeat it.
  // Only when it actually went out: a rejected sticker is dropped on send, and noting it
  // anyway would keep a dead name in history for the model to pick again.
  const stickerSent = !!sticker && (sent.at(-1)?.stickers.size ?? 0) > 0;
  const recorded = stickerSent ? `${output}\n[sticker: ${sticker.name}]`.trim() : output;
  conversation.messages.set(first.id, {
    ...createChatMessage(first, "assistant", botName),
    content: recorded,
  });
  markDirty(contextKey);

  // Record both halves of the exchange: storing only the reply leaves long-term memory
  // with no record of anything the user actually said. The message IDs let the renderer
  // skip turns still in the thread, and the scope keeps a DM fact out of guild replies.
  if (promptContent) {
    await updateUserMemory(userId, {
      timestamp: message.createdTimestamp,
      role: "user",
      name: userChat.displayName,
      messageId: message.id,
      scope,
      content: truncateForMemory(promptContent, MEMORY_USER_MAX_CHARS),
    });
  }
  // Store what was actually sent, not the raw completion: an emote the guild does not have is
  // dropped on the way out, and recording the shortcode anyway would feed the invented name
  // back through long-term memory and teach the model to keep using it. GIF URLs become
  // "[GIF]" so the model never sees a CDN link it could copy.
  await updateUserMemory(userId, {
    timestamp: first.createdTimestamp,
    role: "assistant",
    messageId: first.id,
    scope,
    content: truncateForMemory(replaceGifUrls(recorded), MEMORY_REPLY_MAX_CHARS),
  });
}

/**
 * Creates and returns the `messageCreate` event handler.
 * @param openai - The OpenAI client instance.
 * @param client - The Discord client instance.
 * @returns A function to handle `messageCreate` events.
 */
export function handleNewMessage(
  openai: OpenAI,
  client: Client,
): (message: Message) => Promise<void> {
  return async (message: Message): Promise<void> => {
    const chanId = message.channel.id;
    // Bot messages (this bot's own replies included) reset the interjection counter, then
    // stop here before any reply logic.
    if (message.author.bot) {
      messagesSinceBot.set(chanId, 0);
    } else {
      messagesSinceBot.set(chanId, (messagesSinceBot.get(chanId) ?? 0) + 1);
    }

    if (message.author.bot || (message.guild && message.mentions.everyone) || !isBotReady()) {
      return;
    }

    const key = `${chanId}_${message.author.id}`;

    // DM: always reply
    if (!message.guild) {
      try {
        await trackReply(doReply(message, client, openai, false));
      } catch (err) {
        logger.error("[messageController] Error in DM reply workflow:", err);
        await message.reply("⚠️ Sorry, I hit a snag generating that reply.");
      }
      return;
    }

    // Role pings count only for a direct mention: a role the bot happens to hold would
    // otherwise trigger replies. A reply to the bot with ping on still counts, because
    // discord.js puts the replied-to user in mentions.users and ignoreRepliedUser is off.
    const mentioned = message.mentions.has(client.user!.id, {
      ignoreRoles: true,
      ignoreEveryone: true,
    });

    // A real mention wins over a queued interjection, which would otherwise swallow it
    if (mentioned) {
      clearTimeout(interjectionTimers.get(key));
      interjectionTimers.delete(key);
      try {
        await trackReply(doReply(message, client, openai, false));
      } catch (err) {
        logger.error("[messageController] Error in reply workflow:", err);
        await message.reply("⚠️ Sorry, I hit a snag generating that reply.");
      }
      return;
    }

    if (!interjectionTimers.has(key)) {
      const userCount = messagesSinceBot.get(chanId) ?? 0;
      if (userCount < 5 || Math.random() >= getInterjectionChance(message.guild.id)) return;
      // Start the count again so a busy channel cannot queue several interjections at once
      messagesSinceBot.set(chanId, 0);
    }

    // Debounce: further messages from the same user within 2s push the interjection back
    // and make it answer their latest message instead.
    clearTimeout(interjectionTimers.get(key));
    const timer = setTimeout(async () => {
      interjectionTimers.delete(key);
      if (!isBotReady()) return;
      try {
        await trackReply(doReply(message, client, openai, true));
      } catch (err) {
        logger.error("[messageController] Error in interjection reply:", err);
      }
    }, 2000);
    interjectionTimers.set(key, timer);
  };
}

/**
 * Preloads saved conversation threads for all guilds the bot is in. A guild whose file
 * cannot be read is logged and skipped rather than failing the whole preload, which would
 * keep the bot from ever marking itself ready; that context retries on its next message.
 * @param client - The Discord client instance.
 * @returns Promise that resolves once every guild has loaded or failed.
 */
export async function run(client: Client): Promise<void> {
  const guildIds = Array.from(client.guilds.cache.keys());
  const results = await Promise.allSettled(guildIds.map((g) => ensureContextLoaded(g)));
  let failed = 0;
  results.forEach((result, i) => {
    if (result.status === "rejected") {
      failed++;
      logger.error(
        `[messageController] Failed to preload conversations for guild ${guildIds[i]}:`,
        result.reason,
      );
    }
  });
  logger.info(
    failed ? `⚠️ Preload complete with ${failed} failed guild(s)` : "✅ Preload complete",
  );
}
