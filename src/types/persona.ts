// src/types/persona.ts
// Shape of persona configuration loaded from JSON
export interface PersonaConfig {
  cloneUserId: string;
  baseDescription: string;
  /** Display name of the cloned user, used in style samples; the bot's name when absent. */
  name?: string;
}
