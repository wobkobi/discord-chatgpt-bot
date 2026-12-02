// src/store/userMemory.ts
// Manages long-term memory entries for regular users, stored in memory and persisted to disk.

import { USER_MEM_DIR } from "@/config/paths";
import { migrateMemoryEntries } from "@/services/promptFormat";
import { GeneralMemoryEntry } from "@/types/memory";
import { loadData, loadUserMemory, saveData, saveUserMemory, withKeyLock } from "@/utils/fileUtils";
import logger from "@/utils/logger";
import { trimMemory } from "@/utils/trimMemory";
import fs from "fs/promises";

/** In-memory cache of user memory entries, keyed by Discord user ID. */
export const userMemory = new Map<string, GeneralMemoryEntry[]>();

/**
 * Clears and initialises the in-memory user memory cache.
 */
export function initialiseUserMemory(): void {
  userMemory.clear();
  logger.info("🗂️  User memory cache cleared");
}

/**
 * Appends a new memory entry for a user, trims to the size cap, updates the cache, and persists to disk.
 * The whole load-append-save runs under a per-user lock: without it, two calls for an
 * uncached user both load the same file and the second save drops the first entry.
 * @param userId - Discord user ID for whom to store the memory entry.
 * @param entry - The memory entry to append, containing timestamp and content.
 * @returns Promise that resolves once the memory has been saved.
 */
export async function updateUserMemory(userId: string, entry: GeneralMemoryEntry): Promise<void> {
  try {
    await withKeyLock(`user:${userId}`, async () => {
      const existing = userMemory.get(userId) ?? (await loadUserMemory(userId));
      const trimmed = trimMemory(existing.concat(entry));
      userMemory.set(userId, trimmed);
      await saveUserMemory(userId, trimmed);
    });
    logger.info(`📥 User memory persisted for user ${userId}`);
  } catch (err) {
    logger.error(`[userMemory] Failed to update memory for userId=${userId}:`, err);
  }
}

/**
 * Rewrite every user memory file still holding legacy "Name said: " / "Replied: " entries in
 * the structured format (see {@link migrateMemoryEntries}). Files already structured are read
 * but not written, so later runs cost one decrypt per file. Each file is handled under the
 * same per-user lock as {@link updateUserMemory}, so it is safe while messages are arriving,
 * and a cached copy is replaced with the migrated one. A file that fails to load or save is
 * logged and skipped; the renderer still understands legacy entries, so nothing is lost.
 * @param dir - Folder of user memory files; defaults to the live data folder.
 * @returns Counts of files converted and files that failed.
 */
export async function migrateUserMemoryFiles(
  dir: string = USER_MEM_DIR,
): Promise<{ migrated: number; failed: number }> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { migrated: 0, failed: 0 };
    throw err;
  }

  let migrated = 0;
  let failed = 0;
  // Only "<id>.json": set-aside ".json.corrupt-<ts>" and ".tmp" files must stay untouched
  for (const name of names) {
    const match = /^(\d+)\.json$/.exec(name);
    const userId = match?.[1];
    if (!userId) continue;
    try {
      await withKeyLock(`user:${userId}`, async () => {
        const entries = await loadData<GeneralMemoryEntry[]>(dir, userId, []);
        const updated = migrateMemoryEntries(entries);
        if (!updated) return;
        await saveData(dir, userId, updated);
        if (userMemory.has(userId)) userMemory.set(userId, updated);
        migrated++;
      });
    } catch (err) {
      failed++;
      logger.error(`[userMemory] Failed to migrate memory for userId=${userId}:`, err);
    }
  }
  if (migrated || failed) {
    logger.info(`🗂️  Memory migration: ${migrated} file(s) converted, ${failed} failed`);
  }
  return { migrated, failed };
}
