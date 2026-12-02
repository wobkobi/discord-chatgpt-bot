// src/utils/fileUtils.ts
// Encryption, directory management, and generic data persistence for memory and conversations.

import { CLONE_MEM_DIR, CONV_DIR, USER_MEM_DIR } from "@/config/paths";
import { ChatMessage, ConversationContext } from "@/types/chat";
import { GeneralMemoryEntry } from "@/types/memory";
import { getRequired } from "@/utils/env";
import logger from "@/utils/logger";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";
import { existsSync } from "fs";
import fs from "fs/promises";
import { join } from "path";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

// Derived once at startup; avoids re-hashing on every encrypt/decrypt call
let _encKey: Buffer | undefined;

/**
 * Returns the cached AES-256 key, deriving it from the environment on first call.
 * @returns The 32-byte encryption key buffer.
 */
function getEncKey(): Buffer {
  if (!_encKey) {
    _encKey = createHash("sha256").update(getRequired("ENCRYPTION_KEY")).digest();
  }
  return _encKey;
}

/**
 * Encrypt a plaintext string using AES-256-GCM.
 * @param plain - The plaintext to encrypt.
 * @returns The encrypted string, encoded as base64.
 */
export function encrypt(plain: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, getEncKey(), iv, { authTagLength: TAG_LENGTH });
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

/**
 * Decrypt a base64-encoded AES-256-GCM ciphertext string back to plaintext.
 * @param enc - The encrypted string in base64.
 * @returns The decrypted plaintext.
 */
export function decrypt(enc: string): string {
  const data = Buffer.from(enc, "base64");
  const iv = data.subarray(0, IV_LENGTH);
  const tag = data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const text = data.subarray(IV_LENGTH + TAG_LENGTH);
  const decipher = createDecipheriv(ALGORITHM, getEncKey(), iv, { authTagLength: TAG_LENGTH });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(text), decipher.final()]).toString("utf8");
}

/**
 * Ensure a directory exists, creating it recursively if needed.
 * @param dir - The directory path to ensure.
 */
export async function ensureDir(dir: string): Promise<void> {
  try {
    if (!existsSync(dir)) {
      await fs.mkdir(dir, { recursive: true });
    }
  } catch (err) {
    logger.error(`[fileUtils] Failed to ensure directory ${dir}:`, err);
  }
}

/**
 * Write a file atomically: write a sibling temp file, then rename it over the target, so a
 * crash mid-write leaves the previous contents intact rather than a truncated file. The temp
 * name carries a random suffix so two overlapping saves of the same file (a debounced save
 * racing a shutdown flush) never write into each other's temp file.
 * @param filePath - Destination path.
 * @param contents - UTF-8 text to write.
 * @returns Promise that resolves once the rename has completed.
 */
export async function writeFileAtomic(filePath: string, contents: string): Promise<void> {
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmpPath, contents, "utf8");
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch((rmErr: unknown) => {
      logger.warn(`[fileUtils] Failed to remove temp file ${tmpPath}:`, rmErr);
    });
    throw err;
  }
}

// Tail of each key's queue. Every stored promise is already settled-safe (never rejects), so
// the next caller can chain on it without inheriting an earlier caller's failure.
const keyLocks = new Map<string, Promise<void>>();

/**
 * Run `fn` only after every earlier call with the same key has settled, so read-modify-write
 * sequences and file writes on one key never interleave. Calls with different keys run
 * concurrently. Not re-entrant: `fn` must never await another `withKeyLock` on its own key,
 * or it waits on itself forever.
 * The map entry is removed once the last queued call settles, so keys seen once (every
 * user ID, every context file) do not accumulate for the life of the process.
 * @param key - Queue name; namespace it (e.g. `user:<id>`, `file:<path>`) so unrelated
 *   callers never share a queue.
 * @param fn - Work to run exclusively for this key.
 * @returns The result of `fn`, or its rejection.
 */
export function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = keyLocks.get(key) ?? Promise.resolve();
  const result = prev.then(fn);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  keyLocks.set(key, tail);
  void tail.then(() => {
    // A later call may have replaced the tail meanwhile; only the last one clears the entry
    if (keyLocks.get(key) === tail) keyLocks.delete(key);
  });
  return result;
}

/**
 * Generic save of JSON-serialisable data to a specified directory with encryption.
 * The data is serialised at call time and writes to the same file are queued, so
 * overlapping saves land in call order and an older snapshot can never rename over a newer
 * one. Write failures are rethrown for the caller to log; nothing is logged here.
 * @param baseDir - The base directory for storage.
 * @param id - Identifier used as the filename (without extension).
 * @param data - The data to serialise and save.
 * @returns Promise that resolves once the file has been written.
 */
export async function saveData<T>(baseDir: string, id: string, data: T): Promise<void> {
  const filePath = join(baseDir, `${id}.json`);
  const contents = encrypt(JSON.stringify(data));
  await ensureDir(baseDir);
  await withKeyLock(`file:${filePath}`, () => writeFileAtomic(filePath, contents));
}

/**
 * Decide whether a decrypt-and-parse failure means the file's contents are unusable, as
 * opposed to a fault outside the file (such as a missing ENCRYPTION_KEY) that must surface.
 * Covers a GCM tag mismatch (a wrong or rotated key, or tampering), Node's ERR_CRYPTO_*
 * codes (an empty file has no IV, a truncated one a short auth tag) and JSON that decrypted
 * but does not parse.
 * @param err - Value thrown by {@link decrypt} or JSON.parse.
 * @returns True when the file should be set aside rather than retried.
 */
function isUnreadableContents(err: unknown): boolean {
  if (err instanceof SyntaxError) return true;
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && code.startsWith("ERR_CRYPTO_")) return true;
  // Node reports a GCM tag mismatch as "Unsupported state or unable to authenticate data"
  return (
    err instanceof Error &&
    (err.message.includes("unable to authenticate data") ||
      err.message.includes("Unsupported state"))
  );
}

/**
 * Generic load and decrypt of JSON-serialised data. A missing file yields the fallback. A
 * read failure (permissions, a busy file, a disk error) is logged and rethrown, because a
 * caller that got the fallback would append to an empty value and its next save would
 * rename over the real file.
 * A file whose contents cannot be decrypted or parsed (see {@link isUnreadableContents}) is
 * renamed aside as `.corrupt-<timestamp>` rather than deleted, and the fallback returned:
 * retrying it can never succeed, and rethrowing would block that context or user for good.
 * A key mismatch is the likeliest cause, so restoring the old key can still recover it.
 * @param baseDir - The base directory for storage.
 * @param id - Identifier used as the filename (without extension).
 * @param fallback - Value to return if the file does not exist or was set aside.
 * @returns The loaded data or the provided fallback.
 */
export async function loadData<T>(baseDir: string, id: string, fallback: T): Promise<T> {
  const filePath = join(baseDir, `${id}.json`);
  let enc: string;
  try {
    enc = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    logger.error(`[fileUtils] Failed to read ${filePath}:`, err);
    throw err;
  }

  try {
    return JSON.parse(decrypt(enc)) as T;
  } catch (err) {
    if (!isUnreadableContents(err)) {
      logger.error(`[fileUtils] Failed to load ${filePath}:`, err);
      throw err;
    }
    const asidePath = `${filePath}.corrupt-${Date.now()}`;
    try {
      await fs.rename(filePath, asidePath);
      logger.error(
        `[fileUtils] Could not decrypt or parse ${filePath}; it may be empty, truncated, or ` +
          `written under a different ENCRYPTION_KEY. The file was set aside as ${asidePath}, not deleted.`,
        err,
      );
    } catch (renameErr) {
      logger.error(
        `[fileUtils] Could not decrypt or parse ${filePath} and failed to set it aside:`,
        renameErr,
      );
    }
    return fallback;
  }
}

/**
 * Persists user memory entries to disk.
 * @param uid - Discord user ID.
 * @param entries - Memory entries to save.
 * @returns Promise that resolves when the write completes.
 */
export const saveUserMemory = (uid: string, entries: GeneralMemoryEntry[]): Promise<void> =>
  saveData(USER_MEM_DIR, uid, entries);

/**
 * Loads user memory entries from disk.
 * @param uid - Discord user ID.
 * @returns Promise resolving to the saved entries, or an empty array if none exist.
 */
export const loadUserMemory = (uid: string): Promise<GeneralMemoryEntry[]> =>
  loadData(USER_MEM_DIR, uid, []);

/**
 * Persists clone memory entries to disk.
 * @param uid - Discord user ID.
 * @param entries - Memory entries to save.
 * @returns Promise that resolves when the write completes.
 */
export const saveCloneMemory = (uid: string, entries: GeneralMemoryEntry[]): Promise<void> =>
  saveData(CLONE_MEM_DIR, uid, entries);

/**
 * Loads clone memory entries from disk.
 * @param uid - Discord user ID.
 * @returns Promise resolving to the saved entries, or an empty array if none exist.
 */
export const loadCloneMemory = (uid: string): Promise<GeneralMemoryEntry[]> =>
  loadData(CLONE_MEM_DIR, uid, []);

/**
 * Save all conversation threads for contexts to disk. Each context's inner map is
 * already keyed by thread ID; {@link loadConversations} rebuilds the message-ID
 * mappings from the messages themselves.
 * One failed context does not stop the others being written: each failure is logged with
 * its context key, and a single summary error is thrown once every context has been tried.
 * @param histories - Map of context keys to conversation contexts keyed by thread ID.
 * @returns Promise that resolves once every context has been written.
 */
export async function saveConversations(
  histories: Map<string, Map<string, ConversationContext>>,
): Promise<void> {
  let failed = 0;
  for (const [ctx, convs] of histories.entries()) {
    const out: Record<string, ChatMessage[]> = {};
    for (const [threadId, thread] of convs.entries()) {
      out[threadId] = Array.from(thread.messages.values());
    }
    try {
      await saveData(CONV_DIR, ctx, out);
    } catch (err) {
      failed++;
      logger.error(`[fileUtils] Failed to save conversations for context ${ctx}:`, err);
    }
  }
  if (failed > 0) {
    throw new Error(`Failed to save ${failed} of ${histories.size} conversation contexts`);
  }
}

/**
 * Load all conversation threads for a given context key into memory maps. A load failure
 * other than a missing file rejects without registering the context, so the caller can
 * retry rather than run on an empty context whose next save would overwrite the real file.
 * @param ctx - Context key (guild or direct message key).
 * @param histories - Map to populate with conversation contexts.
 * @param idMaps - Map to populate with ID mappings.
 * @returns Promise that resolves once the context is registered in both maps.
 */
export async function loadConversations(
  ctx: string,
  histories: Map<string, Map<string, ConversationContext>>,
  idMaps: Map<string, Map<string, string>>,
): Promise<void> {
  const raw = await loadData<Record<string, ChatMessage[]>>(CONV_DIR, ctx, {});
  const convMap = new Map<string, ConversationContext>();
  const idMap = new Map<string, string>();
  for (const [threadId, msgs] of Object.entries(raw)) {
    const convo: ConversationContext = { messages: new Map() };
    for (const msg of msgs) {
      convo.messages.set(msg.id, msg);
      idMap.set(msg.id, threadId);
    }
    convMap.set(threadId, convo);
  }
  histories.set(ctx, convMap);
  idMaps.set(ctx, idMap);
}
