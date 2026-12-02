// src/utils/shutdown.ts
// Single graceful-shutdown path shared by the signal handlers and /stop. The client is passed
// in rather than imported so this module never pulls in, and starts, the entry point.

import { flushConversations, waitForInFlightReplies } from "@/controllers/messageController";
import { markBotNotReady } from "@/utils/botState";
import logger from "@/utils/logger";
import { Client } from "discord.js";

/** Overall budget for a normal shutdown; Docker kills the container after 10s. */
export const SHUTDOWN_TIMEOUT_MS = 5000;

/** Shorter budget after an uncaught exception, since the process state is already suspect. */
export const CRASH_SHUTDOWN_TIMEOUT_MS = 2000;

/** Part of the budget always left for the conversation flush. */
const FLUSH_RESERVE_MS = 1500;

let shuttingDown = false;

/**
 * Run a step, giving up once the deadline passes so a hung disk or API call cannot block
 * shutdown. Failures are logged, never thrown.
 * @param label - Name of the step for log messages.
 * @param step - Work to run.
 * @param timeoutMs - Time left for the step; zero or less skips straight to the warning.
 * @returns Promise that resolves once the step finishes, fails, or the deadline passes.
 */
async function runWithDeadline(
  label: string,
  step: () => Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolveDeadline) => {
    timer = setTimeout(
      () => {
        logger.warn(`[shutdown] ${label} did not finish within the shutdown budget`);
        resolveDeadline();
      },
      Math.max(timeoutMs, 0),
    );
  });
  try {
    await Promise.race([step(), deadline]);
  } catch (err) {
    logger.error(`[shutdown] ${label} failed:`, err);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shut the bot down: stop accepting messages, let in-flight replies finish, flush
 * conversations, destroy the client and exit. The reply wait and the flush share one
 * budget so the whole sequence fits inside the container's stop grace period. Runs at most
 * once: a second signal, a crash or /stop during shutdown leaves the first run to finish.
 * @param client - Discord client to destroy.
 * @param exitCode - Process exit code.
 * @param timeoutMs - Overall budget for waiting on replies and the flush.
 * @returns Promise that resolves early when a shutdown is already under way; otherwise the process exits first.
 */
export async function shutdown(client: Client, exitCode: number, timeoutMs: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  markBotNotReady();

  const deadlineAt = Date.now() + timeoutMs;
  // Hold part of the budget back for the flush, so a slow reply cannot use all of it and
  // leave nothing for saving
  const flushReserve = Math.min(FLUSH_RESERVE_MS, timeoutMs / 2);
  await runWithDeadline("In-flight replies", waitForInFlightReplies, timeoutMs - flushReserve);
  // The flush still runs after a reply timeout: whatever has been recorded is worth saving
  await runWithDeadline("Conversation flush", flushConversations, deadlineAt - Date.now());

  try {
    await client.destroy();
  } catch (err) {
    logger.error("[shutdown] Error during client.destroy():", err);
  }
  process.exit(exitCode);
}
