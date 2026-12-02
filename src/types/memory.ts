// src/types/memory.ts
/**
 * One long-term memory line. Entries saved before roles were stored hold only `timestamp`
 * and `content`, with the speaker as a "Name said: " or "Replied: " prefix; parseLegacyEntry
 * in promptFormat reads those at render time.
 */
export interface GeneralMemoryEntry {
  /** When the message was sent, in ms since the epoch. */
  timestamp: number;
  /** Message text, with no speaker prefix on current entries. */
  content: string;
  /** Who said it; absent on legacy entries. */
  role?: "user" | "assistant";
  /** Speaker's display name, for user entries. */
  name?: string;
  /** Discord message ID: the user's message, or the first message of the bot's reply. */
  messageId?: string;
  /** Where it was said: a guild ID, "dm" or "ask". Legacy entries with none show everywhere. */
  scope?: string;
}
