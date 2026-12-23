import { formatOmegaShellArgv, type JsonObject, type JsonValue, type ModelStreamEvent, type RunOutput } from "@omega/core";
import { ownField } from "../own-fields.js";
import type { ChatCommandIo } from "./types.js";

export function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) {
    const value = args[index + 1];
    return value !== undefined && !value.startsWith("--") ? value : undefined;
  }
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  const inlineValue = inline?.slice(flag.length + 1);
  return inlineValue !== undefined && !inlineValue.startsWith("--") ? inlineValue : undefined;
}

export function numericValueAfter(args: readonly string[], flag: string): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

export function writeOut(io: ChatCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

export function contentToText(content: ModelStreamEvent["content"] | RunOutput["content"]): string {
  if (content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

export function commandLineFromArgs(args: JsonObject, preserveWhitespace = false): string {
  const command = stringArg(args, "command") ?? "";
  const list = args.args;
  const tail = Array.isArray(list) ? list.filter((value): value is string => typeof value === "string") : [];
  const raw = [command, ...tail].join(" ");
  return preserveWhitespace ? raw : raw.trim();
}

/**
 * An argument-list call as one shell line that keeps every word's boundaries, or undefined when there
 * is no argument list. {@link commandLineFromArgs} joins with spaces, so `["restore", ":!x -S"]` would
 * read as a `-S` flag: a risk grader rates both lines and keeps the higher.
 */
export function quotedCommandLineFromArgs(args: JsonObject): string | undefined {
  const command = stringArg(args, "command");
  const list = args.args;
  if (command === undefined || !Array.isArray(list) || list.length === 0) return undefined;
  return formatOmegaShellArgv([command, ...list.filter((value): value is string => typeof value === "string")]);
}

export function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

export function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function numberField(content: JsonObject, key: string): number | undefined {
  const value = content[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function stringField(content: JsonObject, key: string): string | undefined {
  const value = content[key];
  return typeof value === "string" ? value : undefined;
}

/** The file's content after a `file_write`: the content, or for `mode: "append"` the current text plus it. */
export function fileWriteResult(args: unknown, current: string | null): string {
  const content = ownField(args, "content");
  const text = typeof content === "string" ? content : "";
  return ownField(args, "mode") === "append" ? (current ?? "") + text : text;
}

/** A file's text, and its bytes when they are not that text in UTF-8. */
export function textAndBytes(bytes: Uint8Array): { readonly text: string; readonly bytes?: Uint8Array } {
  const text = Buffer.from(bytes).toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? { text } : { text, bytes };
}

export function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export function excerptLines(text: string | undefined, max: number): string {
  if (!text) {
    return "";
  }
  const lines = text.split("\n").filter((line) => line.length > 0);
  if (lines.length <= max) {
    return lines.join("\n");
  }
  return [...lines.slice(0, max), `…  (${lines.length - max} lines hidden — /verbose to expand)`].join("\n");
}

export function truncateText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

export function requiredStringArg(input: JsonObject, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected non-empty string field: ${key}`);
  }
  return value;
}

export function optionalStringArg(input: JsonObject, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function optionalNumberArg(input: JsonObject, key: string): number | undefined {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function boundedHits(value: number | undefined): number {
  const fallback = 200;
  if (value === undefined) {
    return fallback;
  }
  const parsed = Math.trunc(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.max(1, Math.min(parsed, 1000));
}

export function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function deriveCognitionSignal(input: string): { readonly novelty: number; readonly risk: "low" | "medium" | "high" | "irreversible" } {
  const lower = input.toLowerCase();
  const exploratory = /\?|create|build|design|plan|new |novel|unknown|never|explore/.test(lower);
  const long = input.length > 80;
  const novelty = exploratory || long ? 0.75 : 0.3;
  const risky = /\bforce\b|rm\b|delete\b|drop\b|destroy\b|wipe\b|overwrite\b|truncate\b/.test(lower);
  const risk = risky ? "high" : "low";
  return { novelty, risk };
}
