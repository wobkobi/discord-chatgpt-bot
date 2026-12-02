// src/utils/logger.ts
// Winston logger with console and file transports: daily rotation for combined and
// error-only logs, each with a static "latest.log" symlink. Timestamped lines, error
// stacks included, and an audible bell on error entries.

import { LOGS_DIR, LOGS_ERROR_DIR } from "@/config/paths";
import { getOptional } from "@/utils/env";
import fs from "fs";
import { TransformableInfo } from "logform";
import path from "path";
import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";

const { combine, timestamp, printf, colorize, errors } = winston.format;

// Ensure log directories exist
if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}
if (!fs.existsSync(LOGS_ERROR_DIR)) {
  fs.mkdirSync(LOGS_ERROR_DIR, { recursive: true });
}

// winston keeps the raw extra arguments of logger.x(msg, ...args) under this symbol
// (triple-beam's SPLAT, registered globally so it needs no direct dependency)
const SPLAT = Symbol.for("splat");

// ANSI colour sequences (ESC [ params m); built from a char code to keep a raw control
// character out of the regex literal
const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * Build the body of a log line from the message, any extra arguments, and error stacks.
 * winston 3 handles extra arguments unevenly: when the first one is an object it merges it
 * into info, appending an Error's message to info.message and copying its stack onto
 * info.stack, but any other argument (a string, a number, a second Error) is left only in
 * info[SPLAT] and would otherwise be dropped. Primitives are appended to the first line;
 * stacks go on the following lines. When the stack already contains the whole first line
 * (logger.error(err) with no prefix), the stack is printed alone to avoid repeating it.
 * @param info - The log entry after the timestamp and errors formats have run.
 * @returns The message text, possibly spanning several lines.
 */
function formatBody(info: TransformableInfo): string {
  const stack = typeof info.stack === "string" ? info.stack : undefined;
  const extras: string[] = [];
  const stacks: string[] = [];
  const splat = info[SPLAT];
  if (Array.isArray(splat)) {
    for (const arg of splat as unknown[]) {
      if (arg instanceof Error) {
        // The first Error argument is already on info.stack; only later ones need adding
        if (arg.stack !== stack) stacks.push(arg.stack ?? `${arg.name}: ${arg.message}`);
      } else if (arg === null || typeof arg !== "object") {
        extras.push(String(arg));
      }
    }
  }
  const head = [String(info.message), ...extras].join(" ");
  if (stack === undefined) return [head, ...stacks].join("\n");
  // On a TTY colorize has already wrapped the message in ANSI codes, so compare without them
  const stackRepeatsHead = stack.includes(head.replace(ANSI_SGR, ""));
  return [...(stackRepeatsHead ? [] : [head]), stack, ...stacks].join("\n");
}

/**
 * Custom log format: timestamp, uppercase level, the message with any extra arguments,
 * error stacks on the following lines, and a bell character on error level.
 */
const logFormat = printf((info: TransformableInfo) => {
  const bell = info.level === "error" ? "\u0007" : "";
  return `${bell}[${String(info.timestamp)}] [${info.level.toUpperCase()}]: ${formatBody(info)}`;
});

// Shared format pipeline: attaches timestamps, includes error stacks, and applies custom printf
const commonFormat = combine(
  timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
  errors({ stack: true }),
  logFormat,
);

// Console transport: colourised only when stdout is a real TTY
const consoleTransport = new winston.transports.Console({
  format: process.stdout.isTTY ? combine(colorize({ all: true }), commonFormat) : commonFormat,
});

/**
 * Daily rotating file transport for error-level logs.
 * Retains 14 days and writes a symlink 'latest.log' to the most recent file.
 */
const errorRotateTransport = new DailyRotateFile({
  level: "error",
  dirname: LOGS_ERROR_DIR,
  filename: "error-%DATE%.log",
  datePattern: "YYYY-MM-DD",
  zippedArchive: true,
  maxFiles: "14d",
  symlinkName: path.join(LOGS_ERROR_DIR, "latest.log"),
});

/**
 * Daily rotating file transport for combined logs at configured level.
 * Retains 30 days and writes a symlink 'latest.log' at logsDir.
 */
const combinedRotateTransport = new DailyRotateFile({
  level: getOptional("LOG_LEVEL", "info"),
  dirname: LOGS_DIR,
  filename: "combined-%DATE%.log",
  datePattern: "YYYY-MM-DD",
  zippedArchive: true,
  maxFiles: "30d",
  symlinkName: path.join(LOGS_DIR, "latest.log"),
});

/**
 * Singleton Winston logger instance used across the application.
 * Exports console and file transports with daily rotation and error handling.
 */
const logger = winston.createLogger({
  level: getOptional("LOG_LEVEL", "info"),
  format: commonFormat,
  transports: [consoleTransport, errorRotateTransport, combinedRotateTransport],
});

export default logger;
