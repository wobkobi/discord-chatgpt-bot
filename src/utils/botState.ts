// src/utils/botState.ts
// Readiness flag shared between the entry point and the message controller. It lives here
// rather than in index.ts so importing the controller (or a command that uses it) never
// pulls in, and starts, the entry point.

let botReady = false;
let stopping = false;

/**
 * Indicates whether the bot has completed initialisation and is ready to process messages.
 * @returns True if initialisation is complete and shutdown has not begun; false otherwise.
 */
export function isBotReady(): boolean {
  return botReady;
}

/**
 * Mark initialisation complete so incoming messages start being handled. Ignored once
 * shutdown has begun, so a startup that finishes mid-shutdown cannot reopen the gate.
 */
export function markBotReady(): void {
  if (!stopping) botReady = true;
}

/** Stop handling new messages for good; called first during shutdown so no new replies start. */
export function markBotNotReady(): void {
  stopping = true;
  botReady = false;
}
