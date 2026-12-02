// src/config/index.ts
// Defines, loads and persists per-guild settings: cooldown configuration and interjection rate.

import { DATA_DIR, GUILD_CONFIG_FILE } from "@/config/paths";
import { GuildConfig, GuildCooldownConfig } from "@/types/guild";
import { writeFileAtomic } from "@/utils/fileUtils";
import logger from "@/utils/logger";
import fs from "fs/promises";

/** Default cooldown: on, 2.5s, per-user. */
export const defaultCooldownConfig: GuildCooldownConfig = {
  useCooldown: true,
  cooldownTime: 2.5,
  perUserCooldown: true,
};

/** Default interjection rate: once in 100 messages. */
export const defaultInterjectionRate = 100;

/** In-memory cache of all guilds' settings. */
export const guildConfigs = new Map<string, GuildConfig>();

/**
 * Narrow an unknown value to a plain object.
 * @param value - Value to test.
 * @returns True when the value is a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build a valid config from one guild's saved entry. Each bad field falls back to its
 * default on its own, so one hand-edited typo does not reset the whole guild. The
 * interjection rate is the denominator of a 1-in-N chance, so it is clamped to at least 1
 * to keep the chance a probability.
 * @param guildId - Guild the entry belongs to, for the warning.
 * @param raw - Parsed JSON for that guild.
 * @returns A config with every field present and well-typed.
 */
function sanitiseGuildConfig(guildId: string, raw: unknown): GuildConfig {
  const bad: string[] = [];
  const entry = isRecord(raw) ? raw : {};
  if (!isRecord(raw)) bad.push("entry");
  const cd = isRecord(entry.cooldown) ? entry.cooldown : {};
  if (entry.cooldown !== undefined && !isRecord(entry.cooldown)) bad.push("cooldown");

  const pickBool = (field: "useCooldown" | "perUserCooldown", value: unknown): boolean => {
    if (typeof value === "boolean") return value;
    if (value !== undefined) bad.push(`cooldown.${field}`);
    return defaultCooldownConfig[field];
  };

  let cooldownTime = defaultCooldownConfig.cooldownTime;
  if (
    typeof cd.cooldownTime === "number" &&
    Number.isFinite(cd.cooldownTime) &&
    cd.cooldownTime >= 0
  ) {
    cooldownTime = cd.cooldownTime;
  } else if (cd.cooldownTime !== undefined) {
    bad.push("cooldown.cooldownTime");
  }

  let interjectionRate = defaultInterjectionRate;
  if (typeof entry.interjectionRate === "number" && Number.isFinite(entry.interjectionRate)) {
    interjectionRate = Math.max(1, entry.interjectionRate);
    if (entry.interjectionRate < 1) bad.push("interjectionRate (clamped to 1)");
  } else if (entry.interjectionRate !== undefined) {
    bad.push("interjectionRate");
  }

  const config: GuildConfig = {
    cooldown: {
      useCooldown: pickBool("useCooldown", cd.useCooldown),
      cooldownTime,
      perUserCooldown: pickBool("perUserCooldown", cd.perUserCooldown),
    },
    interjectionRate,
  };
  if (bad.length) {
    logger.warn(
      `[config] Guild ${guildId} has invalid settings, using defaults for: ${bad.join(", ")}`,
    );
  }
  return config;
}

/**
 * Load all guild configs from disk. Falls back to defaults if file missing or malformed.
 * @returns Promise that resolves once all configs have been loaded into the in-memory cache.
 */
export async function loadGuildConfigs(): Promise<void> {
  try {
    const raw = await fs.readFile(GUILD_CONFIG_FILE, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      logger.warn("[config] Guild config file is not a JSON object; using defaults");
      return;
    }
    for (const [guildId, cfg] of Object.entries(parsed)) {
      guildConfigs.set(guildId, sanitiseGuildConfig(guildId, cfg));
    }
    logger.info("✅ Loaded all guild configurations");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      logger.warn("[config] No guild config file found; using defaults");
    } else {
      logger.error("[config] Failed to load guild configurations:", err);
    }
  }
}

/** Tail of the write queue, so saves land on disk in the order they were requested. */
let saveQueue: Promise<void> = Promise.resolve();

/**
 * Save all guild configs back to disk in one JSON file. The snapshot is serialised
 * synchronously at call time and writes are queued, so two overlapping saves cannot leave
 * the older snapshot on disk.
 * @returns Promise that resolves once this snapshot has been written; rejects if the write fails.
 */
export function saveGuildConfigs(): Promise<void> {
  const snapshot = JSON.stringify(Object.fromEntries(guildConfigs), null, 2);
  const write = saveQueue.then(async () => {
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await writeFileAtomic(GUILD_CONFIG_FILE, snapshot);
      logger.info("✅ Saved all guild configurations");
    } catch (err: unknown) {
      logger.error("[config] Failed to save guild configurations:", err);
      throw err;
    }
  });
  // Keep the queue alive after a failure so later saves still run
  saveQueue = write.catch(() => {});
  return write;
}
