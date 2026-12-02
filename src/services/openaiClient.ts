// src/services/openaiClient.ts
// Shared OpenAI client for the message handler and slash commands, so every caller gets
// the same timeout and connection pool.

import { getRequired } from "@/utils/env";
import OpenAI from "openai";

/**
 * Per-try timeout. A normal chat reply takes a few seconds, so a minute only cuts off a
 * stalled connection; the SDK applies it to each try, not to the whole call.
 */
const REQUEST_TIMEOUT_MS = 60 * 1000;

/**
 * Retries the SDK makes itself on a connection error, timeout, 408, 409, 429 or 5xx, with
 * backoff that honours retry-after. One more than the SDK default of 2, so a brief outage is
 * ridden out rather than shown to the user; worst case is four tries at the timeout above.
 */
const MAX_RETRIES = 3;

let _client: OpenAI | undefined;

/**
 * Returns the shared OpenAI client, constructing it on first use. Lazy so that importing
 * a module that uses it never throws when OPENAI_API_KEY is missing.
 * @returns The shared client.
 * @throws {Error} If OPENAI_API_KEY is not set.
 */
export function getOpenAIClient(): OpenAI {
  _client ??= new OpenAI({
    apiKey: getRequired("OPENAI_API_KEY"),
    timeout: REQUEST_TIMEOUT_MS,
    maxRetries: MAX_RETRIES,
  });
  return _client;
}
