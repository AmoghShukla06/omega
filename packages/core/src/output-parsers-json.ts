/**
 * JSON output parsers and model-backed repair, beside the text parsers in `output-parsers.ts` (which stays free of
 * runtime imports so it loads on its own): `jsonParser` (optionally schema-checked), `partialJsonParser` for JSON
 * still arriving, and `withFixingParser` / `withRetryParser`, which ask a model to repair output that fails to parse.
 */
import { randomBytes } from "node:crypto";
import { extractJsonFromReply, type JsonReplyExtractionOptions } from "./json-reply.js";
import { OutputParserError, type OutputParser } from "./output-parsers.js";
import { ownField, ownJsonCopy } from "./own-fields.js";
import { validateAgainstSchema, type SchemaValidationError } from "./tool-contract.js";
import type { JsonObject, JsonValue, ModelProvider, ModelRequest } from "./types.js";

/** One way the parsed JSON breaks the schema: where, and what the schema asks for there. */
export interface OutputSchemaIssue {
  /** JSON Pointer to the value (`""` is the root), built from schema property names and array indexes only. */
  readonly path: string;
  /** What the schema requires at `path`, in the schema's own terms, such as `must be a string`. */
  readonly message: string;
}

/**
 * A {@link jsonParser} failure where the JSON parsed but breaks the schema. The message names only the first
 * failing path; `issues` lists up to 20 problems. Paths keep only array indexes and names the schema declares:
 * a key the schema does not allow is reported at its parent object, and a path stops before any other segment. Like its base class, it keeps no input text.
 */
export class OutputParserSchemaError extends OutputParserError {
  /** JSON Pointer of the first problem (`""` is the root). */
  readonly path: string;
  /** Up to 20 problems, in validation order. */
  readonly issues: readonly OutputSchemaIssue[];

  /** Create the error from the text's length and the problems found; the text itself is not kept. */
  constructor(text: string, issues: readonly OutputSchemaIssue[]) {
    super(text);
    const list = issues.length > 0 ? issues.slice(0, MAX_SCHEMA_ISSUES) : [{ path: "", message: "does not match the schema" }];
    this.name = "OutputParserSchemaError";
    this.path = list[0]!.path;
    this.issues = Object.freeze(list.map((issue) => Object.freeze({ path: issue.path, message: issue.message })));
    this.message = `Output does not match the schema at ${this.path === "" ? "the root" : this.path}.`;
  }
}

const MAX_SCHEMA_ISSUES = 20;

/** Options for {@link jsonParser}. */
export interface JsonParserOptions {
  /**
   * A JSON Schema the parsed value must match, checked with the same validator as tool inputs. It is copied
   * when the parser is made, so later changes to the object do not affect it.
   */
  readonly schema?: JsonObject;
  /**
   * The longest text `parse` reads, in UTF-16 units: longer text throws {@link OutputParserError} without being
   * read. A positive integer.
   *
   * @default 1000000
   */
  readonly maxChars?: number;
}

/** The default {@link JsonParserOptions.maxChars}. */
const DEFAULT_MAX_CHARS = 1_000_000;

/**
 * Parse one JSON value from model text: the whole text, one fenced block (```json or a bare fence), or the first
 * balanced object or array inside prose (the prose scan is bounded). With `schema`, a prose candidate the schema
 * accepts wins over an earlier one it rejects (a `[1]` citation before the answer), and the result is validated:
 * a mismatch throws {@link OutputParserSchemaError} with the failing path. Text that holds no JSON throws
 * {@link OutputParserError}. Errors never contain the text. Keys such as `__proto__` stay own data properties.
 * Text longer than `maxChars` (1,000,000 by default) throws {@link OutputParserError} without being read, and so
 * does fenced text whose whitespace would make matching the fence slow (long whitespace runs, or whitespace right
 * after an opening fence that is never closed, at the start of the text or after prose). With `schema`, a value
 * nested more than 256 levels deep is not checked: it throws {@link OutputParserSchemaError} at the root with the
 * issue `nests too deeply`.
 */
export function jsonParser<T = JsonValue>(options: JsonParserOptions = {}): OutputParser<T> {
  const schemaOption = ownField(options, "schema");
  const maxCharsOption = ownField(options, "maxChars");
  const maxChars = maxCharsOption === undefined ? DEFAULT_MAX_CHARS : maxCharsOption;
  if (typeof maxChars !== "number" || !Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new RangeError("maxChars must be a positive integer.");
  }
  if (schemaOption !== undefined && !isJsonRecord(schemaOption)) throw new OutputParserError("");
  let schema: JsonObject | undefined;
  let schemaText = "";
  if (schemaOption !== undefined) {
    try {
      schemaText = JSON.stringify(ownJsonCopy(schemaOption));
      schema = JSON.parse(schemaText) as JsonObject;
    } catch {
      throw new OutputParserError("");
    }
  }
  const problems = (value: JsonValue) => schema === undefined ? [] : validateAgainstSchema(value, schema).errors;
  const instructions = schema === undefined
    ? "Return only one JSON value (an object or an array) with no prose around it. A ```json fence is allowed."
    : `Return only JSON that matches this JSON Schema, with no prose around it: ${schemaText}`;
  return {
    parse(text) {
      if (text.length > maxChars || slowFence(text)) throw new OutputParserError(text);
      // Own fields only, so an `accept` inherited from Object.prototype is not read.
      const extractOptions: JsonReplyExtractionOptions = Object.create(null) as JsonReplyExtractionOptions;
      // Each candidate is checked once: the result chosen from prose reuses the check made while choosing it.
      const checked = new Map<JsonValue, readonly SchemaValidationError[]>();
      if (schema !== undefined) {
        Object.defineProperty(extractOptions, "accept", { value: (value: JsonValue) => {
          if (nestsTooDeeply(value)) return false;
          const errors = problems(value);
          checked.set(value, errors);
          return errors.length === 0;
        } });
      }
      const extraction = extractJsonFromReply(text, extractOptions);
      if (!extraction.ok) throw new OutputParserError(text);
      if (schema !== undefined && nestsTooDeeply(extraction.value)) {
        throw new OutputParserSchemaError(text, [{ path: "", message: "nests too deeply" }]);
      }
      const errors = checked.get(extraction.value) ?? problems(extraction.value);
      if (errors.length > 0) throw new OutputParserSchemaError(text, safeSchemaIssues(errors, extraction.value, schema!));
      return extraction.value as T;
    },
    formatInstructions: () => instructions
  };
}

// The fence patterns in json-reply.ts read a reply once. The estimate below stays, so that the same replies are refused.
// One pass of its lazy scan costs about the text's length plus the square of each whitespace run. A reply that
// ends in a fence matches in one pass; any other fenced reply fails only after one pass for every way the opening
// `\s*` (after an optional `json`) can backtrack. Fenced text whose estimate is over this budget is refused.
const MAX_FENCE_MATCH_WORK = 2 ** 26;

// The schema validator recurses once per nesting level, so deeper output is refused before it is checked.
const MAX_SCHEMA_DEPTH = 256;

/** Whether `value` nests objects or arrays more than {@link MAX_SCHEMA_DEPTH} levels deep (an iterative walk). */
function nestsTooDeeply(value: JsonValue): boolean {
  const stack: Array<readonly [JsonValue, number]> = [[value, 1]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [item, depth] = next;
    if (item === null || typeof item !== "object") continue;
    if (depth > MAX_SCHEMA_DEPTH) return true;
    for (const child of Array.isArray(item) ? item : Object.values(item)) {
      if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
    }
  }
  return false;
}

/**
 * Whether a fence match in json-reply.ts would cost more than {@link MAX_FENCE_MATCH_WORK}: the whole-reply
 * pattern for text that starts with a fence, or the any-fence pattern (/```(?:json)?[^\S\n]*\n?([\s\S]*?)```/gi)
 * at an opening fence with no ``` after it, which scans the rest of the text once for every way the whitespace
 * after the opener can backtrack. Fences pair left to right without overlap, as that pattern pairs them, so only
 * an odd last ``` is such an opener (at its last start, inside a longer run of backticks); a closed fence followed by
 * long text costs one pass.
 */
function slowFence(text: string): boolean {
  const trimmed = text.trim();
  let unpaired = false;
  for (const _fence of trimmed.matchAll(/```/g)) unpaired = !unpaired;
  if (unpaired) {
    // The pattern also retries one and two places later inside a longer run of backticks: take the last start.
    const opener = trimmed.lastIndexOf("```");
    const json = trimmed.slice(opener + 3, opener + 7).toLowerCase() === "json" ? 4 : 0;
    const blank = /[^\S\n]*/y;
    blank.lastIndex = opener + 3 + json;
    const run = blank.exec(trimmed)![0].length;
    if ((trimmed.length - opener) * (run + 3) > MAX_FENCE_MATCH_WORK) return true;
  }
  return trimmed.startsWith("```") && slowWholeFence(trimmed);
}

/** Whether the whole-reply fence match on `trimmed`, which starts with a fence, would cost too much. */
function slowWholeFence(trimmed: string): boolean {
  let pass = trimmed.length;
  const runs = /\s+/g;
  for (let match = runs.exec(trimmed); match !== null; match = runs.exec(trimmed)) {
    pass += match[0].length ** 2;
    if (pass > MAX_FENCE_MATCH_WORK) return true;
  }
  if (trimmed.length >= 6 && trimmed.endsWith("```")) return false;
  const json = /^```json/i.test(trimmed) ? 4 : 0;
  const opening = /^\s*/.exec(trimmed.slice(3 + json))![0].length;
  return pass * (opening + 1 + (json > 0 ? 1 : 0)) > MAX_FENCE_MATCH_WORK;
}

/**
 * Parse JSON that is still arriving, such as a streamed reply so far, into its best complete prefix: an open
 * string is closed (a half-written escape, or a trailing high-surrogate escape, is dropped), open objects and arrays are closed, and an incomplete
 * trailing member (`"b": tr`) is dropped; a number still arriving keeps its complete prefix (`-2.` reads as -2).
 * A leading fence is skipped (and a closing fence line ends the value, with anything after it ignored), and so is
 * prose before the first `{` or `[` (text that is not one JSON value on
 * its own, such as `2 items: [`). Returns `undefined` while nothing usable has arrived (empty text, a bare fence,
 * a top-level `tr`, prose with no `{` or `[` yet). A closing
 * bracket that does not match throws {@link OutputParserError}. Each call is independent and returns a new value.
 */
export function partialJsonParser(): OutputParser<JsonValue | undefined> {
  return {
    parse: (text) => parsePartialJson(text, () => { throw new OutputParserError(text); }),
    formatInstructions: () => "Return only one JSON value (an object or an array) with no prose around it."
  };
}

// Bounds the fallback work for one partial parse: how many cut points are kept, and how deep values may nest.
const MAX_PARTIAL_CUTS = 16;
const MAX_PARTIAL_DEPTH = 512;

function parsePartialJson(text: string, fail: () => never): JsonValue | undefined {
  let source = text.replace(/\r\n?/g, "\n").trimStart();
  const fence = /^```[^\n`]*(\n|$)/.exec(source);
  if (fence) {
    if (!fence[1]) return undefined; // The fence line itself is still arriving.
    source = source.slice(fence[0].length).trimStart();
  }
  if (source === "") return undefined;
  const lead = leadingValue(source, fence !== null);
  if (lead === false) {
    const start = source.search(/[{[]/);
    if (start < 0) return undefined;
    source = source.slice(start);
  } else if (typeof lead === "number") source = source.slice(0, lead); // A scalar, then its closing fence line.
  const closers: string[] = [];
  const cuts: { at: number; closers: string }[] = [];
  const cut = (at: number) => {
    cuts.push({ at, closers: [...closers].reverse().join("") });
    if (cuts.length > MAX_PARTIAL_CUTS) cuts.shift();
  };
  let quoted = false, escaped = false, lastEscape = -1;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") { escaped = true; lastEscape = index; }
      else if (char === '"') {
        quoted = false;
        if (closers.length === 0) return parsedOr(source.slice(0, index + 1), fail);
      }
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{" || char === "[") {
      if (closers.length >= MAX_PARTIAL_DEPTH) fail();
      closers.push(char === "{" ? "}" : "]");
      cut(index + 1);
    } else if (char === "}" || char === "]") {
      if (closers.pop() !== char) fail();
      if (closers.length === 0) return parsedOr(source.slice(0, index + 1), fail);
      cut(index + 1);
    } else if (char === "," && closers.length > 0) cut(index);
  }
  let head = source;
  if (quoted) {
    if (escaped) head = source.slice(0, -1);
    else if (source[lastEscape + 1] === "u" && source.length - lastEscape < 6) head = source.slice(0, lastEscape);
    head = withoutTrailingHighSurrogate(head) + '"';
  }
  if (closers.length === 0 && !quoted && fence !== null) head = head.replace(/\n?```[^\n]*$/, ""); // A scalar's closing fence.
  const closing = [...closers].reverse().join("");
  const whole = tryJson(head.trimEnd() + closing);
  if (whole.ok) return whole.value;
  if (!quoted) {
    // A number still arriving keeps its complete prefix (`-2.` reads as -2) rather than losing its member.
    const trimmed = head.trimEnd().replace(/(\d)(?:\.|[eE][+-]?)$/, "$1");
    const number = trimmed === head.trimEnd() ? undefined : tryJson(trimmed + closing);
    if (number?.ok) return number.value;
  }
  for (let index = cuts.length - 1; index >= 0; index -= 1) {
    const candidate = tryJson(source.slice(0, cuts[index]!.at) + cuts[index]!.closers);
    if (candidate.ok) return candidate.value;
  }
  if (closers.length === 0) return undefined; // A top-level number or literal still arriving.
  return fail();
}

/**
 * `head` without a trailing `\\uD800`-`\\uDBFF` escape: a high surrogate whose low half has not arrived would
 * decode to a lone surrogate. The escape counts only when an even number of backslashes comes before it.
 */
function withoutTrailingHighSurrogate(head: string): string {
  const at = head.length - 6;
  if (at < 0 || head[at] !== "\\" || !/^u[dD][89abAB][0-9a-fA-F]{2}$/.test(head.slice(at + 1))) return head;
  let backslashes = 0;
  for (let index = at - 1; index >= 0 && head[index] === "\\"; index -= 1) backslashes += 1;
  return backslashes % 2 === 0 ? head.slice(0, at) : head;
}

/**
 * Whether `source` starts with a JSON value rather than prose: an object or array, or a scalar (string, number,
 * literal, or a prefix of one still arriving) with nothing but whitespace after it (`true`). In a fenced reply, a
 * scalar followed by a closing fence line gives the index where the scalar ends, so the fence and anything after it
 * can be cut. `false` means prose.
 */
function leadingValue(source: string, fenced: boolean): boolean | number {
  if (source[0] === "{" || source[0] === "[") return true;
  let end: number;
  if (source[0] === '"') {
    end = -1;
    for (let index = 1, escaped = false; index < source.length; index += 1) {
      if (escaped) escaped = false;
      else if (source[index] === "\\") escaped = true;
      else if (source[index] === '"') { end = index + 1; break; }
    }
    if (end < 0) return true; // A string still arriving.
  } else {
    const token = /^(?:-?\d+(?:\.\d*)?(?:[eE][+-]?\d*)?|-|[a-z]+)/.exec(source)?.[0];
    if (token === undefined) return false;
    if (/^[a-z]/.test(token) && !["true", "false", "null"].some((literal) => literal.startsWith(token))) return false;
    end = token.length;
  }
  const rest = source.slice(end).trim();
  if (rest === "") return true;
  return fenced && /^```[^\n]*(?:\n|$)/.test(rest) ? end : false;
}

function parsedOr(text: string, fail: () => never): JsonValue {
  const parsed = tryJson(text);
  return parsed.ok ? parsed.value : fail();
}

function tryJson(text: string): { ok: true; value: JsonValue } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as JsonValue };
  } catch {
    return { ok: false };
  }
}

/**
 * Validator problems made safe to show: a key the schema does not allow is reported at its parent object,
 * because the key itself comes from the output.
 */
function safeSchemaIssues(errors: readonly SchemaValidationError[], value: JsonValue, schema: JsonObject): OutputSchemaIssue[] {
  const declared = schemaNames(schema);
  return errors.slice(0, MAX_SCHEMA_ISSUES).map((error) => {
    let path = error.path, message = error.message;
    if (message === "is not an allowed property") {
      path = disallowedKeyParent(path, value, declared);
      message = "has a property the schema does not allow";
    }
    return { path: schemaPath(path, declared), message };
  });
}

/**
 * The parent of a key the schema does not allow. The validator writes `${parent}/${key}`, and the key is output
 * text that may hold "/" or look like an array index. Walk `value` from the root through array indexes and
 * declared names only, and return the first object on the way that owns the rest of the path as a key; return
 * the root when none does, so no part of the key is kept.
 */
function disallowedKeyParent(path: string, value: JsonValue, declared: ReadonlySet<string>): string {
  let node: JsonValue | undefined = value;
  for (let at = 0, steps = 0; node !== undefined && steps < MAX_NAME_WALK; steps += 1) {
    if (isJsonRecord(node) && Object.hasOwn(node, path.slice(at + 1))) return path.slice(0, at);
    const next = path.indexOf("/", at + 1);
    if (next < 0) break;
    const segment = path.slice(at + 1, next);
    if (Array.isArray(node)) node = /^(?:0|[1-9]\d*)$/.test(segment) && Number(segment) < node.length ? node[Number(segment)] : undefined;
    else if (isJsonRecord(node) && declared.has(segment) && Object.hasOwn(node, segment)) node = node[segment];
    else node = undefined;
    at = next;
  }
  return "";
}

/** Keep `path` up to its first segment that is neither an array index nor a name the schema declares. */
function schemaPath(path: string, declared: ReadonlySet<string>): string {
  if (path === "") return "";
  const kept: string[] = [];
  for (const segment of path.slice(1).split("/")) {
    if (!/^\d+$/.test(segment) && !declared.has(segment)) break;
    kept.push(segment);
  }
  return kept.map((segment) => `/${segment}`).join("");
}

// Bounds the walk that collects names from the schema, and the walk to a disallowed key's parent.
const MAX_NAME_WALK = 10_000;

/** Every property name the schema declares under `properties` or `required`, at any depth (up to a bound). */
function schemaNames(schema: JsonObject): Set<string> {
  const names = new Set<string>();
  const stack: JsonValue[] = [schema];
  for (let seen = 0; stack.length > 0 && seen < MAX_NAME_WALK; seen += 1) {
    const item = stack.pop()!;
    if (Array.isArray(item)) {
      // One push per item: spreading a long array into push() overflows the call stack.
      for (let index = 0; index < item.length && stack.length < MAX_NAME_WALK; index += 1) stack.push(item[index]!);
      continue;
    }
    if (!isJsonRecord(item)) continue;
    const properties = Object.hasOwn(item, "properties") ? item.properties : undefined;
    if (isJsonRecord(properties)) for (const key of Object.keys(properties)) names.add(key);
    const required = Object.hasOwn(item, "required") ? item.required : undefined;
    if (Array.isArray(required)) for (const key of required) if (typeof key === "string") names.add(key);
    for (const key of Object.keys(item)) stack.push(item[key]!);
  }
  return names;
}

function isJsonRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A model call for {@link withFixingParser} and {@link withRetryParser}: takes the repair prompt and returns the
 * model's text. Use it to route the repair through the run's own model call; pass a `ModelProvider` otherwise.
 */
export type OutputRepairModelCall = (prompt: string, options: { readonly signal?: AbortSignal }) => string | Promise<string>;

/** Options for {@link withFixingParser} and {@link withRetryParser}. */
export interface OutputRepairOptions {
  /** The model that rewrites failing output: a provider (called once per attempt with one user message) or a function. */
  readonly model: ModelProvider | OutputRepairModelCall;
  /**
   * How many repair calls one parse may make, from 0 to 10. Each call is followed by one parse of its reply.
   *
   * @default 1
   */
  readonly maxAttempts?: number;
  /** Cancels every parse of this parser; a parse can also pass its own signal. */
  readonly signal?: AbortSignal;
}

/** What a repairing parse returns: the parsed value and how many repair calls it took (`0` when the first parse passed). */
export interface RepairedOutput<T> {
  /** The parsed value. */
  readonly value: T;
  /** Repair calls made before a parse passed. */
  readonly attempts: number;
}

/** A parser that repairs failing output with a model: see {@link withFixingParser}. */
export interface FixingOutputParser<T> {
  /** Parse `text`, asking the model to rewrite it while it fails, up to `maxAttempts` times. */
  parse(text: string, options?: { readonly signal?: AbortSignal }): Promise<RepairedOutput<T>>;
  /** The wrapped parser's format instructions. */
  formatInstructions(): string;
}

/** A parser that retries with the original prompt: see {@link withRetryParser}. */
export interface RetryOutputParser<T> {
  /** Parse `text`; while it fails, ask the model again with `prompt`, the failing output and the instructions. */
  parse(text: string, options: { readonly prompt: string; readonly signal?: AbortSignal }): Promise<RepairedOutput<T>>;
  /** The wrapped parser's format instructions. */
  formatInstructions(): string;
}

/** The most repair calls one parse may make. */
const MAX_REPAIR_ATTEMPTS = 10;
/** How much failing output a repair prompt quotes; longer output is cut at this many UTF-16 units. */
const MAX_REPAIR_TEXT = 100_000;

/**
 * Wrap a parser so a failing parse asks the model to rewrite the output (LangChain's OutputFixingParser). The
 * repair prompt holds the parser's format instructions, the fixed error message (and schema issues), and the
 * failing output; the model's reply is parsed again, up to `maxAttempts` times (default 1). It resolves with
 * `{ value, attempts }`, or rejects with the last {@link OutputParserError}, which never holds the output. The
 * output goes to the model only inside the repair prompt. Errors other than parse errors, model failures and
 * aborts pass through unchanged.
 */
export function withFixingParser<T>(parser: OutputParser<T>, options: OutputRepairOptions): FixingOutputParser<Awaited<T>> {
  const repair = repairer(parser, options);
  return {
    parse: async (text, parseOptions) =>
      await repair(text, undefined, parseOptions === undefined || parseOptions === null ? undefined : ownField(parseOptions, "signal")),
    formatInstructions: repair.formatInstructions
  };
}

/**
 * Like {@link withFixingParser}, but each repair call also carries the original prompt, so the model can answer
 * the request again rather than only reformat (LangChain's RetryOutputParser). `prompt` is required.
 */
export function withRetryParser<T>(parser: OutputParser<T>, options: OutputRepairOptions): RetryOutputParser<Awaited<T>> {
  const repair = repairer(parser, options);
  return {
    async parse(text, parseOptions) {
      const prompt = parseOptions === undefined || parseOptions === null ? undefined : ownField(parseOptions, "prompt");
      if (typeof prompt !== "string") throw new TypeError("withRetryParser parse needs the original prompt as a string.");
      return await repair(text, prompt, ownField(parseOptions, "signal"));
    },
    formatInstructions: repair.formatInstructions
  };
}

type Repairer<T> = ((text: string, prompt: string | undefined, signal: AbortSignal | undefined) => Promise<RepairedOutput<T>>) & {
  formatInstructions(): string;
};

function repairer<T>(parser: OutputParser<T>, options: OutputRepairOptions): Repairer<Awaited<T>> {
  const parse = ownField(parser, "parse");
  const formatInstructions = ownField(parser, "formatInstructions");
  if (typeof parse !== "function" || typeof formatInstructions !== "function") {
    throw new TypeError("The output parser needs parse and formatInstructions functions.");
  }
  const model = ownField(options, "model");
  const call = modelCall(model);
  const attemptsOption = ownField(options, "maxAttempts");
  const maxAttempts = attemptsOption === undefined ? 1 : attemptsOption;
  if (typeof maxAttempts !== "number" || !Number.isSafeInteger(maxAttempts) || maxAttempts < 0 || maxAttempts > MAX_REPAIR_ATTEMPTS) {
    throw new RangeError(`maxAttempts must be an integer from 0 to ${MAX_REPAIR_ATTEMPTS}.`);
  }
  const optionSignal = ownField(options, "signal");
  if (optionSignal !== undefined && !(optionSignal instanceof AbortSignal)) throw new TypeError("signal must be an AbortSignal.");
  const instructions = () => String(formatInstructions.call(parser));
  const run = async (text: string, prompt: string | undefined, parseSignal: AbortSignal | undefined): Promise<RepairedOutput<Awaited<T>>> => {
    if (typeof text !== "string") throw new TypeError("The output to parse must be a string.");
    if (parseSignal !== undefined && !(parseSignal instanceof AbortSignal)) throw new TypeError("signal must be an AbortSignal.");
    const signals = [optionSignal, parseSignal].filter((item): item is AbortSignal => item !== undefined);
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    let output = text;
    for (let attempts = 0; ; attempts += 1) {
      signal?.throwIfAborted();
      let failure: OutputParserError;
      try {
        return { value: (await parse.call(parser, output)) as Awaited<T>, attempts };
      } catch (error) {
        if (!(error instanceof OutputParserError)) throw error;
        failure = error;
      }
      if (attempts >= maxAttempts) throw failure;
      output = await cancellable(() => call(repairPrompt(instructions(), output, failure, prompt), signal), signal);
      if (typeof output !== "string") throw new TypeError("The repair model returned no text.");
    }
  };
  return Object.assign(run, { formatInstructions: instructions });
}

/**
 * The repair prompt. The original prompt and the failing output are quoted between two lines that hold a boundary
 * made fresh for each call and absent from both texts, so quoted text cannot end its block and add instructions.
 */
function repairPrompt(instructions: string, output: string, error: OutputParserError, prompt: string | undefined): string {
  let boundary: string;
  do boundary = `=== ${randomBytes(12).toString("hex")} ===`;
  while (output.includes(boundary) || (prompt?.includes(boundary) ?? false));
  const problems = error instanceof OutputParserSchemaError
    ? error.issues.map((issue) => `- ${issue.path === "" ? "(root)" : issue.path} ${issue.message}`).join("\n")
    : "";
  const quoted = output.length > MAX_REPAIR_TEXT ? `${output.slice(0, MAX_REPAIR_TEXT)}\n[output cut at ${MAX_REPAIR_TEXT} characters]` : output;
  return [
    ...(prompt === undefined ? [] : [`Original request (between the two ${boundary} lines):`, boundary, prompt, boundary, ""]),
    "Format instructions:",
    instructions,
    "",
    `The output below was rejected: ${error.message}`,
    ...(problems ? [problems] : []),
    "",
    `Output (between the two ${boundary} lines):`,
    boundary,
    quoted,
    boundary,
    "",
    prompt === undefined
      ? "Rewrite the output so it follows the format instructions. Reply with the corrected output only."
      : "Answer the original request again so the answer follows the format instructions. Reply with the answer only."
  ].join("\n");
}

function modelCall(model: unknown): (prompt: string, signal: AbortSignal | undefined) => Promise<string> {
  if (typeof model === "function") {
    const call = model as OutputRepairModelCall;
    return async (prompt, signal) => await call(prompt, signal === undefined ? {} : { signal });
  }
  if (typeof model !== "object" || model === null) throw new TypeError("model must be a ModelProvider or a function.");
  const generate = ownField(model, "generate");
  const id = ownField(model, "id");
  if (typeof generate !== "function" || typeof id !== "string") throw new TypeError("model must be a ModelProvider or a function.");
  return async (prompt, signal) => {
    const request: ModelRequest = {
      agent: { id: "output-parser-repair", name: "Output parser repair", instructions: "", model: id },
      messages: [{ role: "user", content: prompt }],
      tools: [],
      modalities: ["text"],
      ...(signal === undefined ? {} : { signal })
    };
    const response: unknown = await generate.call(model, request);
    return modelResponseText(response);
  };
}

function modelResponseText(response: unknown): string {
  const content = typeof response === "object" && response !== null ? ownField(response, "content") : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (let index = 0; index < content.length; index += 1) {
    const part: unknown = Object.hasOwn(content, index) ? content[index] : undefined;
    if (typeof part === "object" && part !== null && ownField(part, "type") === "text") {
      const value = ownField(part, "text");
      if (typeof value === "string") text += value;
    }
  }
  return text;
}

// The abort listener is added before the call starts and removed when it settles; a late result is ignored.
async function cancellable<T>(work: () => T | PromiseLike<T>, signal: AbortSignal | undefined): Promise<T> {
  signal?.throwIfAborted();
  if (signal === undefined) return await work();
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve().then(work).then((value) => {
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      }, reject);
    });
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}
