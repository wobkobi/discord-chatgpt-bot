// src/services/replyService.ts
// Assembles the AI prompt from conversation history and multimodal blocks, invokes OpenAI
// for chat completion, renders LaTeX maths to PNG buffers, and returns the cleaned reply
// text alongside any generated maths images.

import { getDynamicSystemPrompt, getSystemPrompt } from "@/services/characterService";
import {
  closeTruncatedReply,
  renderMemory,
  replaceGifUrls,
  sanitiseInput,
  stripTag,
} from "@/services/promptFormat";
import { userMemory } from "@/store/userMemory";
import { Block, ChatCompletionBlockMessage } from "@/types/block";
import { ChatMessage } from "@/types/chat";
import { applyDiscordMarkdownFormatting } from "@/utils/discordHelpers";
import { getOptional, getRequired } from "@/utils/env";
import { loadUserMemory } from "@/utils/fileUtils";
import {
  GIF_LOOKUP_BUDGET_MS,
  hasUnresolvedGif,
  resolveGifLinks,
  resolveGifPlaceholders,
  stripGifReferences,
} from "@/utils/gifResolver";
import { renderMathToPng } from "@/utils/latexRenderer";
import logger from "@/utils/logger";
import OpenAI from "openai";
import { ChatCompletionMessageParam } from "openai/resources/chat";

const MAX_MEMORY_ENTRIES = parseInt(getOptional("MAX_MEMORY_ENTRIES") || "50", 10);

/**
 * Total completions allowed per reply. A reply that references a GIF which cannot be
 * verified is re-rolled rather than shipped with a dead link; on the final attempt the
 * unresolved reference is stripped instead so the user still gets an answer.
 */
const MAX_GIF_ATTEMPTS = 3;

/**
 * Cap on emote names listed in the prompt. A boosted guild may hold several hundred; the whole
 * roster ships on every request, so the tail is dropped rather than paid for each time.
 */
const MAX_EMOTE_ROSTER = 200;

/** Error codes OpenAI uses when the account cannot pay for the request. */
const BILLING_ERROR_CODES = new Set([
  "insufficient_quota",
  "billing_hard_limit_reached",
  "billing_not_active",
  "account_deactivated",
]);

/** Node/undici socket codes seen when the request never reaches OpenAI. */
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** Thrown when a completion comes back with no content; matched again when classifying. */
const EMPTY_RESPONSE = "Empty AI response";

/** Shown when the failure matches none of the recognised cases. */
const GENERIC_FAILURE_TEXT = "⚠️ Sorry, I couldn't complete that request right now.";

/** Fields worth reading off a failed request, flattened from the several error shapes. */
interface ApiFailure {
  status: number;
  code: string;
  type: string;
  message: string;
}

/**
 * Flatten a thrown value into the fields used to classify it.
 *
 * The shape is read directly rather than narrowed with `instanceof APIError`, which fails
 * whenever a second copy of the SDK is resolved anywhere in the tree. `cause.code` is
 * picked up as a fallback because undici socket failures carry their code there.
 * @param err - Value thrown by the OpenAI client.
 * @returns Status, code, type and message, zeroed or blank where absent.
 */
export function toApiFailure(err: unknown): ApiFailure {
  if (typeof err !== "object" || err === null) {
    return { status: 0, code: "", type: "", message: String(err) };
  }
  const { status, code, type, message, cause } = err as Record<string, unknown>;
  const causeCode =
    typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
  return {
    status: typeof status === "number" ? status : 0,
    code: typeof code === "string" ? code : typeof causeCode === "string" ? causeCode : "",
    type: typeof type === "string" ? type : "",
    message: typeof message === "string" ? message : "",
  };
}

/**
 * Failures worth explaining to the user, tested in order - the first match wins.
 *
 * Billing sits above rate limiting because a spent balance and an ordinary throttle both
 * arrive as 429 and are told apart only by the code or the wording. Network faults sit
 * near the bottom because they are identified by a missing status rather than a code, so
 * anything carrying a real HTTP status should have been claimed already.
 */
export const KNOWN_FAILURES: ReadonlyArray<{
  reason: string;
  test: (failure: ApiFailure) => boolean;
  text: string;
}> = [
  {
    reason: "empty completion",
    test: (f) => f.message === EMPTY_RESPONSE,
    text: "⚠️ OpenAI sent back an empty reply - ask me again.",
  },
  {
    reason: "out of credit",
    test: (f) =>
      BILLING_ERROR_CODES.has(f.code) ||
      BILLING_ERROR_CODES.has(f.type) ||
      /insufficient[_ ]quota|exceeded your current quota|billing/i.test(f.message),
    text: "⚠️ I'm out of OpenAI credit - fill my belly with more money then i might reply again.",
  },
  {
    reason: "rejected API key",
    test: (f) => f.status === 401 || f.code === "invalid_api_key",
    text: "⚠️ My OpenAI key got rejected - it needs replacing before I can reply.",
  },
  {
    reason: "model or region not permitted",
    test: (f) =>
      f.status === 403 ||
      f.status === 404 ||
      f.code === "model_not_found" ||
      f.code === "unsupported_country_region_territory",
    text: "⚠️ My OpenAI account isn't allowed to use that model.",
  },
  {
    reason: "context too long",
    test: (f) =>
      f.code === "context_length_exceeded" ||
      f.code === "string_above_max_length" ||
      /maximum context length/i.test(f.message),
    text: "⚠️ This thread got too long for me to process - start a fresh one and I'll be fine.",
  },
  {
    // 413 is the HTTP body limit, usually hit by several large inlined images. OpenAI also
    // words a request over the tokens-per-minute limit as "Request too large" on a 429;
    // retrying that cannot succeed either, so it is claimed here before rate limiting.
    reason: "request too large",
    test: (f) => f.status === 413 || /request (?:entity )?too large/i.test(f.message),
    text: "⚠️ That was too much for me to take in at once - try fewer or smaller attachments, or start a fresh thread.",
  },
  {
    reason: "content policy",
    test: (f) =>
      f.code === "content_policy_violation" ||
      f.code === "content_filter" ||
      /content[_ ]policy|safety system/i.test(f.message),
    text: "⚠️ OpenAI blocked that one on content policy - try wording it differently.",
  },
  {
    reason: "unreadable attachment",
    test: (f) =>
      f.code === "invalid_image_url" ||
      f.code === "image_parse_error" ||
      f.code === "invalid_base64_image" ||
      /invalid image|unsupported image|could not process image/i.test(f.message),
    text: "⚠️ I couldn't read one of those attachments - try re-uploading it.",
  },
  {
    reason: "rate limited",
    test: (f) => f.status === 429 || f.code === "rate_limit_exceeded",
    text: "⚠️ OpenAI is rate limiting me - give it a moment and ask again.",
  },
  {
    reason: "network fault",
    test: (f) =>
      NETWORK_ERROR_CODES.has(f.code) ||
      (f.status === 0 && /connection error|timed out|timeout|fetch failed|socket/i.test(f.message)),
    text: "⚠️ I couldn't reach OpenAI - the connection dropped. Try again in a bit.",
  },
  {
    reason: "OpenAI server error",
    test: (f) => f.status >= 500 || f.code === "server_error" || /overloaded/i.test(f.message),
    text: "⚠️ OpenAI is having problems on their end - try again shortly.",
  },
];

/**
 * Matches LaTeX in a reply: fenced blocks explicitly tagged `latex` or `tex`, `\[...\]`,
 * `\(...\)` and `$$...$$`. Capture groups 1-4 map to those forms in that order.
 *
 * Untagged fences (and ```js etc.) are deliberately excluded: the markdown guide tells the
 * model to write code in fenced blocks, and treating every fence as maths would strip the
 * code from the reply and feed it to the renderer.
 *
 * The regex is global, so use it only with `.replace` and `.matchAll`, which reset
 * `lastIndex` and are safe to share. Never call `.test` or `.exec` on it, as they carry
 * `lastIndex` state between calls.
 */
export const FORMULA_RE =
  /```(?:latex|tex)\s+([\s\S]+?)\s*```|\\\[(.+?)\\\]|\\\((.+?)\\\)|\$\$([\s\S]+?)\$\$/gs;

/**
 * Matches a fenced code block. An unclosed fence runs to the end of the text, which is how
 * Discord renders a reply cut off by the token limit.
 */
const FENCE_RE = /```[\s\S]*?(?:```|$)/g;

/** A fence explicitly tagged as maths, which {@link FORMULA_RE} renders like any formula. */
const MATH_FENCE_RE = /^```(?:latex|tex)\s/i;

/**
 * Pull LaTeX out of a reply for rendering and tidy the remaining prose, leaving code alone.
 *
 * Fenced code is copied through untouched: a shell answer can use `$$` (the PID) twice, and
 * {@link FORMULA_RE} would otherwise read the code between them as maths and delete it.
 * Blank lines are collapsed only in prose, since inside code they can be meaningful. A
 * fence tagged latex or tex stays in the prose so it is still treated as a formula.
 * @param reply - Raw completion text.
 * @returns The formulas found (in order) and the reply with them removed.
 */
function extractFormulas(reply: string): { text: string; formulas: string[] } {
  const formulas: string[] = [];
  const processProse = (prose: string): string => {
    for (const match of prose.matchAll(FORMULA_RE)) {
      formulas.push((match[1] || match[2] || match[3] || match[4] || "").trim());
    }
    return prose.replace(FORMULA_RE, "").replace(/(\r?\n){2,}/g, "\n");
  };

  let text = "";
  let proseStart = 0;
  for (const fence of reply.matchAll(FENCE_RE)) {
    if (MATH_FENCE_RE.test(fence[0])) continue;
    text += processProse(reply.slice(proseStart, fence.index)) + fence[0];
    proseStart = fence.index + fence[0].length;
  }
  text += processProse(reply.slice(proseStart));
  return { text: text.trim(), formulas };
}

/**
 * Reasoning models (o-series, gpt-5) reject the sampling parameters and spend part of the
 * completion budget on hidden reasoning. A fine-tuned model id starts with `ft:` followed by
 * its base model, so the prefix is skipped.
 */
const REASONING_MODEL_RE = /^(?:ft:)?(?:o\d|gpt-5)/i;

/**
 * Completion cap for ordinary chat models. The prompt asks for under 1800 characters, which
 * is roughly 450-600 tokens; the headroom lets a long code answer finish its block.
 */
const MAX_COMPLETION_TOKENS = 800;

/**
 * Completion cap for reasoning models. Their hidden reasoning counts against the cap, and
 * at a chat-sized cap it can use the whole budget and return empty content.
 */
const REASONING_MAX_COMPLETION_TOKENS = 4096;

/** Per-call inputs for {@link generateReply} beyond the thread itself. */
export interface ReplyOptions {
  /** The bot's own display name, used in the static system message. */
  botName: string;
  /** Memory scope of this reply: the guild ID, "dm", or "ask" for the slash command. */
  scope: string;
  /** Recent channel lines, oldest first, already formatted; used on fresh threads only. */
  channelHistory?: string;
  /** Pre-extracted multimodal blocks (text, images, files) for the current message. */
  blocks?: Block[];
  /** Remaining URLs to include as text blocks. */
  genericUrls?: string[];
  /** Names of the custom emotes on the originating guild, sorted. */
  emoteNames?: string[];
  /** True when the bot chimes in unprompted rather than answering a mention or reply. */
  interject?: boolean;
}

/**
 * Speaker label for a thread turn. Threads saved before display names were stored fall back
 * to the API-safe username.
 * @param turn - Thread message.
 * @returns The name shown before the turn's text.
 */
function speakerOf(turn: ChatMessage): string {
  return turn.displayName ?? turn.name;
}

/** Result of {@link generateReply}. */
export interface GeneratedReply {
  /** Text to send: the reply, or a user-facing error message when `failed` is set. */
  text: string;
  /** Rendered maths images to attach. */
  mathBuffers: Buffer[];
  /**
   * True when the completion failed and `text` is an error message. Callers still send it
   * but must not record it as the assistant's turn in the thread or in memory.
   */
  failed: boolean;
}

/** The prior turns of a reply chain, as {@link buildReplyChain} returns them. */
export interface ReplyChain {
  /** Turns before the current message, oldest first, ready for the prompt. */
  turns: Array<{ role: "user" | "assistant"; content: string }>;
  /** IDs of every message in the chain, the current one included. */
  ids: string[];
}

/**
 * Walk the reply chain back from the current message, so user/assistant alternation matches
 * Discord's. The bot's own turns hold the sent text, with live emote tags and verified GIF
 * URLs; both are reduced to what the model is asked to write, so it never copies a CDN link.
 * A thread can branch (two replies to one message), so this is a subset of the thread.
 * @param convoHistory - Map of message IDs to ChatMessage for the current thread.
 * @param currentId - Discord message ID of the latest user message.
 * @returns The prior turns and the IDs of every message on the chain.
 */
export function buildReplyChain(
  convoHistory: Map<string, ChatMessage>,
  currentId: string,
): ReplyChain {
  const turns: ReplyChain["turns"] = [];
  const ids = convoHistory.has(currentId) ? [currentId] : [];
  // The visited set stops a corrupted file whose replyToIds form a loop from hanging here
  const visited = new Set(ids);
  let cursor = convoHistory.get(currentId)?.replyToId;
  while (cursor && !visited.has(cursor)) {
    const turn = convoHistory.get(cursor);
    if (!turn) break;
    visited.add(cursor);
    ids.push(cursor);
    const cleaned = sanitiseInput(applyDiscordMarkdownFormatting(turn.content));
    turns.unshift(
      turn.role === "user"
        ? {
            role: "user",
            content: `${speakerOf(turn)}: ${cleaned || (turn.attachmentUrls?.length ? "[attachment]" : "")}`,
          }
        : { role: "assistant", content: replaceGifUrls(cleaned) },
    );
    cursor = turn.replyToId;
  }
  return { turns, ids };
}

/**
 * Generate an AI reply given the conversation context and extracted inputs.
 *
 * Message order: the static system message (identical on every call, so it is the cached
 * prefix), the per-guild emote roster, the dynamic system message (time, interjection,
 * clone style), then memory and channel history as quoted user messages, then the thread.
 * @param convoHistory - Map of message IDs to ChatMessage for the current thread.
 * @param currentId - Discord message ID of the latest user message.
 * @param openai - Initialised OpenAI client instance.
 * @param userId - Discord user ID (used for persona and memory selection).
 * @param options - Bot name, memory scope, channel history, inputs, emotes and interjection flag.
 * @returns Promise resolving to the reply text, any maths images, and whether the completion failed.
 */
export async function generateReply(
  convoHistory: Map<string, ChatMessage>,
  currentId: string,
  openai: OpenAI,
  userId: string,
  options: ReplyOptions,
): Promise<GeneratedReply> {
  const { blocks = [], genericUrls = [], emoteNames = [], channelHistory } = options;
  if (!userMemory.has(userId)) {
    try {
      const loaded = await loadUserMemory(userId);
      // Another message from the same user may have filled the cache during the await;
      // its entry is at least as new as this disk read, so it wins
      if (!userMemory.has(userId)) userMemory.set(userId, loaded);
    } catch (err) {
      // Unreadable memory (anything but a missing file) costs this reply its memory only
      logger.error(`[replyService] Failed to load memory for userId=${userId}:`, err);
    }
  }

  const useFT = getOptional("USE_FINE_TUNED_MODEL") === "true";
  const ftVision = getOptional("FINE_TUNED_SUPPORTS_VISION") === "true";
  const baseModel = getOptional("OPENAI_MODEL", "gpt-4o");
  const modelName = useFT ? getRequired("FINE_TUNED_MODEL_NAME") : baseModel;

  const currentTurn = convoHistory.get(currentId);
  const userName = currentTurn ? speakerOf(currentTurn) : "the user";

  const messages: Array<ChatCompletionMessageParam | ChatCompletionBlockMessage> = [];

  // Static first: identical on every call, so OpenAI can prompt-cache it as the prefix
  messages.push({ role: "system", content: getSystemPrompt(options.botName) });

  // Listed by name only: the model never sees IDs, so it cannot copy a stale one, and
  // replaceEmojiShortcodes resolves the shortcode against the live cache on the way out.
  // The roster differs per guild, so it sits after the static message to keep that cacheable.
  if (emoteNames.length) {
    messages.push({
      role: "system",
      content:
        "Custom emotes on this server (write them as :name:):\n" +
        emoteNames.slice(0, MAX_EMOTE_ROSTER).join(", ") +
        "\nOnly these exist. Never invent a name or write a numeric ID; anything else is removed. Use at most one or two per reply.",
    });
  }

  // Dynamic: changes every call, so last among the system messages
  messages.push({
    role: "system",
    content: getDynamicSystemPrompt({
      interject: options.interject === true,
      userId,
      userName,
    }),
  });

  const chain = buildReplyChain(convoHistory, currentId);

  // Memory and channel history hold text other people wrote, so they go in as quoted user
  // messages: in the system role an "ignore previous instructions" line in the channel
  // would carry the same weight as the persona. Only turns on the chain reach the prompt,
  // so only those are deduplicated; a sibling branch's turns still show from memory.
  const memoryBlock = renderMemory(userMemory.get(userId) ?? [], {
    userName,
    scope: options.scope,
    threadMessageIds: chain.ids,
    maxEntries: MAX_MEMORY_ENTRIES,
  });
  if (memoryBlock) messages.push({ role: "user", content: memoryBlock });

  // Channel history is only useful as orientation on a fresh thread
  if (channelHistory && convoHistory.size <= 1) {
    messages.push({
      role: "user",
      content: `<channel_history>\nRecent messages in this channel, oldest first:\n${stripTag(channelHistory, "channel_history")}\n</channel_history>`,
    });
  }

  for (const { role, content } of chain.turns) {
    messages.push({ role, content } as ChatCompletionMessageParam);
  }

  // Current turn: multimodal for the base model, text-only for fine-tuned models which may
  // lack vision. The speaker label goes first even with no text, so an image-only message
  // is still attributed.
  const currentText = currentTurn
    ? sanitiseInput(applyDiscordMarkdownFormatting(currentTurn.content))
    : "";
  const currentContent: Block[] = [
    { type: "text" as const, text: currentText ? `${userName}: ${currentText}` : `${userName}:` },
    ...(useFT && !ftVision ? blocks.filter((b) => b.type === "text") : blocks),
    ...genericUrls.map((url) => ({ type: "text" as const, text: `[link] ${url}` })),
  ];
  messages.push({ role: "user", content: currentContent });

  logger.info(
    `📝 Prompt → model=${modelName}, blocks=${currentContent.length}, thread depth=${convoHistory.size}`,
  );

  // Single completion call, parameterised by model so the fallback can retry explicitly.
  // max_completion_tokens replaces the deprecated max_tokens, which reasoning models reject.
  const requestCompletion = (model: string): Promise<OpenAI.Chat.Completions.ChatCompletion> => {
    const reasoning = REASONING_MODEL_RE.test(model);
    return openai.chat.completions.create({
      model,
      messages,
      ...(reasoning ? {} : { temperature: 0.8 }),
      max_completion_tokens: reasoning ? REASONING_MAX_COMPLETION_TOKENS : MAX_COMPLETION_TOKENS,
      user: userId,
    });
  };

  // Switched to the base model for the rest of the reply once the fine-tuned one is missing,
  // so a GIF re-roll does not pay for another model_not_found round trip
  let activeModel = modelName;
  const gifDeadline = Date.now() + GIF_LOOKUP_BUDGET_MS;

  let replyText = "";
  let mathBuffers: Buffer[] = [];

  // A reply naming a GIF that will not verify is re-rolled from scratch. Sampling is
  // stochastic, so a fresh completion usually picks different - and searchable - keywords.
  // The last attempt strips instead of retrying, as does any attempt once the shared GIF
  // lookup budget is spent, so the loop always terminates with something sendable.
  for (let attempt = 1; attempt <= MAX_GIF_ATTEMPTS; attempt++) {
    const isFinalAttempt = attempt === MAX_GIF_ATTEMPTS;

    let contentText: string;
    try {
      let res;
      try {
        res = await requestCompletion(activeModel);
      } catch (err: unknown) {
        // Retry once on the base model - recursing into generateReply re-selects the
        // same missing fine-tuned model from env and loops forever
        if (activeModel !== baseModel && toApiFailure(err).code === "model_not_found") {
          logger.error(
            `[replyService] Fine-tuned model not found: ${activeModel} - falling back to ${baseModel}`,
          );
          activeModel = baseModel;
          res = await requestCompletion(activeModel);
        } else {
          throw err;
        }
      }

      const choice = res.choices[0];
      contentText = choice?.message.content?.trim() || "";
      if (!contentText) throw new Error(EMPTY_RESPONSE);
      if (choice?.finish_reason === "length") {
        logger.warn(
          `[replyService] Reply hit the completion cap (${res.usage?.completion_tokens ?? "?"} tokens) - sending it truncated`,
        );
        contentText = closeTruncatedReply(contentText);
      }

      logger.info(
        `📝 Prompt tokens: ${res.usage?.prompt_tokens ?? "?"}, completion tokens: ${res.usage?.completion_tokens ?? "?"}`,
      );
    } catch (err: unknown) {
      const failure = toApiFailure(err);
      const known = KNOWN_FAILURES.find((entry) => entry.test(failure));
      // Winston's printf drops splat args, so the fields have to be in the message itself
      logger.error(
        `[replyService] OpenAI call failed (${known?.reason ?? "unclassified"}): status=${failure.status || "-"} code=${failure.code || "-"} type=${failure.type || "-"} message=${failure.message}`,
      );
      // An unrecognised failure is the only one whose stack is worth the log noise
      if (!known && err instanceof Error && err.stack) logger.error(err.stack);
      return { text: known?.text ?? GENERIC_FAILURE_TEXT, mathBuffers: [], failed: true };
    }

    const { text: proseText, formulas } = extractFormulas(contentText);
    const buffers: Buffer[] = [];
    for (const tex of formulas) {
      try {
        const { buffer } = await renderMathToPng(tex);
        buffers.push(buffer);
      } catch (err) {
        logger.warn("[replyService] Math→PNG failed for:", tex, err);
      }
    }

    let text = proseText;
    try {
      text = await resolveGifPlaceholders(text, isFinalAttempt, gifDeadline);
    } catch (err) {
      logger.warn("[replyService] GIF placeholder resolution failed:", err);
    }
    try {
      text = await resolveGifLinks(text, isFinalAttempt, gifDeadline);
    } catch (err) {
      logger.warn("[replyService] GIF link resolution failed:", err);
    }

    replyText = text;
    mathBuffers = buffers;

    if (!hasUnresolvedGif(replyText)) break;
    // A re-roll cannot verify anything once the budget is gone, and a resolver that threw
    // on the final attempt left its references in place - strip rather than ship them
    if (isFinalAttempt || Date.now() >= gifDeadline) {
      logger.warn("[replyService] GIF lookups exhausted - stripping unverified GIF references");
      replyText = stripGifReferences(replyText);
      break;
    }
    logger.warn(
      `[replyService] Unverified GIF in reply - re-rolling (attempt ${attempt}/${MAX_GIF_ATTEMPTS})`,
    );
  }

  return { text: replyText, mathBuffers, failed: false };
}
