// src/types/persona.ts
// Shape of persona configuration loaded from JSON

/** Post-processing applied to persona-mode replies, outside code, to match the clone's typing. */
export interface StyleRules {
  /** Lowercase all prose; URLs and Discord tokens are left alone. */
  lowercase?: boolean;
  /** Drop a single full stop at the end of each line ("..." is kept). */
  stripTrailingPeriod?: boolean;
  /** Turn em and en dashes into ", ". */
  stripDashes?: boolean;
}

export interface PersonaConfig {
  cloneUserId: string;
  baseDescription: string;
  /** Display name of the cloned user, used in style samples; the bot's name when absent. */
  name?: string;
  /** Example bank path, relative to the persona file; persona-examples.json beside it when absent. */
  examplesFile?: string;
  /** Reply post-processing; none when absent. */
  styleRules?: StyleRules;
  /** Free text naming what to exaggerate on top of the real voice; a faithful clone when absent. */
  caricature?: string;
}
