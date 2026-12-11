// src/types/exampleBank.ts
// Shape of persona-examples.json, written by scripts/build-persona.ts and read at startup in
// persona mode.

/** One line of context before the clone's reply. */
export interface ExampleLine {
  name: string;
  text: string;
}

/** A real exchange: what others said, then what the clone said back. */
export interface ExampleExchange {
  /** Messages the reply answered, oldest first; empty for a standalone message. */
  context: ExampleLine[];
  /** The clone's reply; a burst of quick messages is joined with newlines. */
  reply: string;
}

/** One stored example with its embedding. */
export interface StoredExample extends ExampleExchange {
  /** Unit-length little-endian Float32 vector, base64-encoded. */
  vec: string;
}

/** The file on disk. */
export interface ExampleBankFile {
  version: 1;
  /** Embedding model the vectors came from; queries must use the same one. */
  embeddingModel: string;
  dimensions: number;
  builtAt: string;
  /** Display name of the cloned person, as written in the examples. */
  name: string;
  examples: StoredExample[];
}
