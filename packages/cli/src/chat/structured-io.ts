import { readFileSync } from "node:fs";
import path from "node:path";
import { type OutputJsonSchema, compileOutputSchema, outputSchemaErrors } from "./output-schema.js";

export type ChatInputFormat = "text" | "jsonl";

function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function readFlagValue(
  args: readonly string[],
  flag: string,
): { readonly present: boolean; readonly value?: string } {
  let present = false;
  let value: string | undefined;
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === flag) {
      present = true;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        value = next;
        i += 1;
      } else {
        value = undefined;
      }
    } else if (token.startsWith(prefix)) {
      present = true;
      value = token.slice(prefix.length);
    }
  }
  return { present, ...(value !== undefined ? { value } : {}) };
}

export function parseChatInputFormatFlag(args: readonly string[]): {
  readonly format: ChatInputFormat;
  readonly error?: string;
} {
  const found = readFlagValue(args, "--input-format");
  if (!found.present) return { format: "text" };
  const normalized = found.value?.trim().toLowerCase();
  if (normalized === "text" || normalized === "jsonl") {
    return { format: normalized };
  }
  return {
    format: "text",
    error: `omega chat did not start: --input-format must be "text" or "jsonl" (received ${JSON.stringify(found.value ?? "")}).`,
  };
}

export function parseJsonlChatLine(
  rawLine: string,
  lineNumber: number,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "invalid JSON";
    return { ok: false, error: `Invalid JSONL input on line ${lineNumber}: ${detail}` };
  }
  if (typeof parsed === "string") {
    if (parsed.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid JSONL input on line ${lineNumber}: message text must not be empty.`,
      };
    }
    return { ok: true, text: parsed };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `Invalid JSONL input on line ${lineNumber}: expected a JSON object or string.`,
    };
  }
  const role = own(parsed, "role");
  if (role !== undefined && typeof role !== "string") {
    return {
      ok: false,
      error: `Invalid JSONL input on line ${lineNumber}: role must be a string when present.`,
    };
  }
  // Every line is sent as what the user says next, so another speaker's words must not pass as the user's.
  if (role !== undefined && role !== "user") {
    return {
      ok: false,
      error: `Invalid JSONL input on line ${lineNumber}: role must be "user" (received ${JSON.stringify(role)}). Earlier turns come from --session or --continue, not from input lines.`,
    };
  }
  for (const key of ["content", "input", "prompt", "message", "text"] as const) {
    const value = own(parsed, key);
    if (typeof value === "string") {
      if (value.trim().length === 0) {
        return {
          ok: false,
          error: `Invalid JSONL input on line ${lineNumber}: ${key} must not be empty.`,
        };
      }
      return { ok: true, text: value };
    }
    if (key === "content" && Array.isArray(value)) {
      const parts: string[] = [];
      for (const item of value) {
        const text = own(item, "text");
        if (typeof text === "string") parts.push(text);
        else {
          return {
            ok: false,
            error: `Invalid JSONL input on line ${lineNumber}: content array entries must carry a string text field.`,
          };
        }
      }
      const joined = parts.join("\n");
      if (joined.trim().length === 0) {
        return {
          ok: false,
          error: `Invalid JSONL input on line ${lineNumber}: content blocks must not be empty.`,
        };
      }
      return { ok: true, text: joined };
    }
  }
  return {
    ok: false,
    error: `Invalid JSONL input on line ${lineNumber}: expected a string "content", "input", "prompt", "message", or "text" field.`,
  };
}

export type { OutputJsonSchema } from "./output-schema.js";

export function loadOutputSchemaFlag(
  args: readonly string[],
  baseDir: string,
): { readonly schema?: OutputJsonSchema; readonly schemaPath?: string; readonly error?: string } {
  const found = readFlagValue(args, "--output-schema");
  if (!found.present) return {};
  if (found.value === undefined || found.value.trim().length === 0) {
    return {
      error: "omega chat did not start: --output-schema requires a path to a JSON Schema file.",
    };
  }
  const resolved = path.isAbsolute(found.value) ? found.value : path.resolve(baseDir, found.value);
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      error: `omega chat did not start: could not read --output-schema file ${resolved} (${detail}).`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "invalid JSON";
    return {
      error: `omega chat did not start: --output-schema file ${resolved} is not valid JSON (${detail}).`,
    };
  }
  if (
    typeof parsed !== "boolean" &&
    (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
  ) {
    return {
      error: `omega chat did not start: --output-schema file ${resolved} must contain a JSON Schema object.`,
    };
  }
  const schema = parsed as OutputJsonSchema;
  const compiled = compileOutputSchema(schema);
  if (!compiled.ok) {
    return {
      error: `omega chat did not start: --output-schema file ${resolved} cannot be enforced: ${compiled.problem}.`,
    };
  }
  return { schema, schemaPath: resolved };
}

export function formatOutputSchemaPromptInstruction(schema: OutputJsonSchema): string {
  return (
    "Output format requirement (--output-schema): reply with ONLY a valid raw JSON value matching this JSON Schema. " +
    "Do not wrap the JSON in markdown code fences or include surrounding prose.\n" +
    JSON.stringify(schema)
  );
}

export function validateJsonAgainstOutputSchema(
  rawText: string,
  schema: OutputJsonSchema,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const trimmed = rawText.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "invalid JSON";
    return { ok: false, errors: [`Output is not valid JSON (${detail}).`] };
  }
  const errors = outputSchemaErrors(parsed, schema);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: parsed };
}
