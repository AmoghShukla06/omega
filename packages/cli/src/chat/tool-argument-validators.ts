import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";

/** A deliberately small, JSON-only subset of JSON Schema for pre-tool-call policy. */
export type ToolArgumentSchema = Readonly<Record<string, unknown>>;

export interface ToolArgumentValidator {
  readonly toolPattern: string;
  readonly schema: ToolArgumentSchema;
  readonly rule: string;
}

export interface ParsedToolArgumentValidators {
  readonly validators: readonly ToolArgumentValidator[];
  readonly errors: readonly string[];
}

const MAX_VALIDATORS = 128;
const MAX_SCHEMA_DEPTH = 8;
const MAX_PATTERN_LENGTH = 512;
/** Links one path may pass through, as Linux allows (`ELOOP` past it). */
const MAX_LINKS = 40;
const SCHEMA_KEYS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "patternFlags",
  "pathGlob",
  "allOf",
  "anyOf",
]);
const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSchemaObject(value: PlainObject): boolean {
  return Object.keys(value).some((key) => SCHEMA_KEYS.has(key));
}

function matchesToolPattern(pattern: string, toolName: string): boolean {
  const p = pattern.trim().toLowerCase();
  const v = toolName.trim().toLowerCase();
  if (p === "*") return true;
  if (!p.includes("*")) return p === v;
  const parts = p.split("*");
  let cursor = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part.length === 0) continue;
    if (index === 0) {
      if (!v.startsWith(part)) return false;
      cursor = part.length;
    } else if (index === parts.length - 1) {
      if (!v.endsWith(part) || v.length - part.length < cursor) return false;
    } else {
      const found = v.indexOf(part, cursor);
      if (found < 0) return false;
      cursor = found + part.length;
    }
  }
  return true;
}

function readFiniteNumber(schema: PlainObject, key: string): number | undefined {
  const value = ownField(schema, key);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function validateSchemaShape(
  schema: PlainObject,
  path: string,
  depth: number,
  errors: string[],
): boolean {
  if (depth > MAX_SCHEMA_DEPTH) {
    errors.push(`${path} exceeds the maximum validator depth of ${MAX_SCHEMA_DEPTH}.`);
    return false;
  }
  const type = ownField(schema, "type");
  if (type !== undefined && (typeof type !== "string" || !TYPES.has(type))) {
    errors.push(`${path}.type must be one of ${[...TYPES].join(", ")}.`);
    return false;
  }
  const properties = ownField(schema, "properties");
  if (properties !== undefined && !isPlainObject(properties)) {
    errors.push(`${path}.properties must be an object.`);
    return false;
  }
  if (isPlainObject(properties)) {
    for (const key of Object.keys(properties)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const child = ownField(properties, key);
      if (
        !isPlainObject(child) ||
        !validateSchemaShape(child, `${path}.properties.${key}`, depth + 1, errors)
      ) {
        return false;
      }
    }
  }
  const required = ownField(schema, "required");
  if (
    required !== undefined &&
    (!Array.isArray(required) ||
      required.some((key) => typeof key !== "string" || key.length === 0))
  ) {
    errors.push(`${path}.required must be an array of non-empty strings.`);
    return false;
  }
  const additionalProperties = ownField(schema, "additionalProperties");
  if (additionalProperties !== undefined && typeof additionalProperties !== "boolean") {
    errors.push(`${path}.additionalProperties must be a boolean.`);
    return false;
  }
  const items = ownField(schema, "items");
  if (
    items !== undefined &&
    (!isPlainObject(items) || !validateSchemaShape(items, `${path}.items`, depth + 1, errors))
  ) {
    errors.push(`${path}.items must be a schema object.`);
    return false;
  }
  const enumValues = ownField(schema, "enum");
  if (enumValues !== undefined && (!Array.isArray(enumValues) || enumValues.length === 0)) {
    errors.push(`${path}.enum must be a non-empty array.`);
    return false;
  }
  for (const key of [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
  ]) {
    if (ownField(schema, key) !== undefined && readFiniteNumber(schema, key) === undefined) {
      errors.push(`${path}.${key} must be a finite number.`);
      return false;
    }
  }
  const pattern = ownField(schema, "pattern");
  if (
    pattern !== undefined &&
    (typeof pattern !== "string" || pattern.length > MAX_PATTERN_LENGTH)
  ) {
    errors.push(`${path}.pattern must be a string of at most ${MAX_PATTERN_LENGTH} characters.`);
    return false;
  }
  const patternFlags = ownField(schema, "patternFlags");
  if (
    patternFlags !== undefined &&
    (typeof patternFlags !== "string" || !/^[dgimsuvy]*$/u.test(patternFlags))
  ) {
    errors.push(`${path}.patternFlags contains unsupported regular-expression flags.`);
    return false;
  }
  const pathGlob = ownField(schema, "pathGlob");
  if (
    pathGlob !== undefined &&
    (typeof pathGlob !== "string" || pathGlob.length === 0 || pathGlob.length > MAX_PATTERN_LENGTH)
  ) {
    errors.push(
      `${path}.pathGlob must be a non-empty string of at most ${MAX_PATTERN_LENGTH} characters.`,
    );
    return false;
  }
  for (const combinator of ["allOf", "anyOf"]) {
    const entries = ownField(schema, combinator);
    if (
      entries !== undefined &&
      (!Array.isArray(entries) ||
        entries.length === 0 ||
        entries.some((entry) => !isPlainObject(entry)))
    ) {
      errors.push(`${path}.${combinator} must be a non-empty array of schema objects.`);
      return false;
    }
    if (Array.isArray(entries)) {
      for (let index = 0; index < entries.length; index += 1) {
        if (
          !validateSchemaShape(
            entries[index] as PlainObject,
            `${path}.${combinator}[${index}]`,
            depth + 1,
            errors,
          )
        )
          return false;
      }
    }
  }
  return true;
}

/** Parse the `toolValidators` object accepted by managed and project settings. */
export function parseToolArgumentValidators(raw: unknown): ParsedToolArgumentValidators {
  if (raw === undefined) return { validators: [], errors: [] };
  if (!isPlainObject(raw))
    return {
      validators: [],
      errors: ["toolValidators must be an object keyed by tool name or pattern."],
    };
  const validators: ToolArgumentValidator[] = [];
  const errors: string[] = [];
  for (const toolPattern of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(toolPattern)) continue;
    if (validators.length >= MAX_VALIDATORS) {
      errors.push(`toolValidators may contain at most ${MAX_VALIDATORS} entries.`);
      break;
    }
    const entry = ownField(raw, toolPattern);
    if (!isPlainObject(entry)) {
      errors.push(`toolValidators.${toolPattern} must be a schema object.`);
      continue;
    }
    const schema = isSchemaObject(entry) ? entry : { type: "object", properties: entry };
    const schemaErrors: string[] = [];
    if (!validateSchemaShape(schema, `toolValidators.${toolPattern}`, 0, schemaErrors)) {
      errors.push(...schemaErrors);
      continue;
    }
    try {
      const pattern = ownField(schema, "pattern");
      const flags = ownField(schema, "patternFlags");
      if (typeof pattern === "string") new RegExp(pattern, typeof flags === "string" ? flags : "u");
    } catch {
      errors.push(`toolValidators.${toolPattern}.pattern is not a valid regular expression.`);
      continue;
    }
    validators.push({
      toolPattern,
      schema,
      rule: `toolValidators.${toolPattern}`,
    });
  }
  return { validators, errors };
}

export interface ToolArgumentValidationOptions {
  /** Relative path arguments (and pathGlob patterns) resolve against this directory; default the process cwd. */
  readonly workspaceRoot?: string;
  readonly platform?: NodeJS.Platform;
}

/** Resolve symlinks through the longest existing ancestor, so a new file is judged by where it would land. */
function realpathLenient(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    // Nothing under a name that does not resolve resolves either, so walk down to the first that does not.
    const { root } = path.parse(target);
    const parts = target.slice(root.length).split(path.sep);
    let real = root;
    for (let index = 0; index < parts.length; index += 1) {
      try {
        real = realpathSync.native(path.join(real, parts[index]!));
      } catch {
        return path.join(real, ...parts.slice(index));
      }
    }
    return real;
  }
}

/**
 * Where the kernel finds `value` from `base`, one link at a time: a `..` leaves the real directory
 * before it, so `link/../x` names `x` beside the link's target, never beside the link. Undefined when
 * only the running command can know: a `..` under a name that does not exist yet (the line may create
 * it as a link), an unreadable directory, a link loop, or a link under `/proc` (`/proc/self`,
 * `/proc/<pid>/cwd`, and `/dev/fd` through it), which names the process that reads it. Windows
 * resolves `..` by spelling.
 */
export function physicalPath(base: string, value: string): string | undefined {
  if (process.platform === "win32") return path.resolve(base, value);
  // The segments still to walk, next one last; a link's target is pushed in its place.
  const pending = (path.isAbsolute(value) ? value : `${base}/${value}`).split("/").reverse();
  let at = "/";
  let links = 0;
  for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    let target: string;
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        at = next;
        continue;
      }
      target = readlinkSync(next);
    } catch (error) {
      // A name that is not there, or cannot be (too long, a NUL), resolves the rest by spelling.
      const code = (error as NodeJS.ErrnoException).code;
      const missing =
        code === "ENOENT" ||
        code === "ENOTDIR" ||
        code === "ENAMETOOLONG" ||
        code === "ERR_INVALID_ARG_VALUE";
      if (!missing || pending.includes("..")) return undefined;
      return path.resolve(next, ...pending.reverse());
    }
    links += 1;
    if (next.startsWith("/proc/") || links > MAX_LINKS) return undefined;
    if (path.isAbsolute(target)) at = "/";
    pending.push(...target.split("/").reverse());
  }
  return at;
}

/**
 * Every place a path argument may name: by spelling, as Omega's file tools read it, and as the kernel
 * walks it, as any other program does. Undefined when the kernel's walk is unknown.
 */
export function pathArgumentTargets(base: string, value: string): string[] | undefined {
  const spelled = path.resolve(base, value);
  const physical = physicalPath(path.resolve(base), value);
  if (physical === undefined) return undefined;
  return physical === spelled ? [spelled] : [spelled, physical];
}

/** Where a path argument really points: resolved against the workspace and through symlinks, with `/` separators. */
export function resolvePathArgument(value: string, options: ToolArgumentValidationOptions): string {
  const resolved = realpathLenient(
    path.resolve(path.resolve(options.workspaceRoot ?? process.cwd()), value),
  );
  return (options.platform ?? process.platform) === "win32"
    ? resolved.replaceAll("\\", "/")
    : resolved;
}

/**
 * A path argument matches a pathGlob only by where it really points: both sides are resolved against
 * the workspace and through symlinks, so `src/../../etc/passwd` never passes `src/*`. `*` stays inside one
 * path segment and `**` crosses segments. Case is folded only where the filesystem folds it.
 */
export function pathGlobMatches(
  glob: string,
  value: string,
  options: ToolArgumentValidationOptions,
): boolean {
  return pathGlobMatcher(glob, options)(resolvePathArgument(value, options));
}

/** {@link pathGlobMatches} for many paths: resolves the glob once, and takes paths already resolved. */
export function pathGlobMatcher(
  glob: string,
  options: ToolArgumentValidationOptions,
): (resolved: string) => boolean {
  const platform = options.platform ?? process.platform;
  const root = path.resolve(options.workspaceRoot ?? process.cwd());
  const slashes = (text: string): string =>
    platform === "win32" ? text.replaceAll("\\", "/") : text;
  const wildcard = glob.indexOf("*");
  const split =
    wildcard < 0
      ? -1
      : Math.max(
          glob.lastIndexOf("/", wildcard),
          platform === "win32" ? glob.lastIndexOf("\\", wildcard) : -1,
        );
  const literal = wildcard < 0 ? glob : split < 0 ? "" : glob.slice(0, split) || glob.slice(0, 1);
  const base = slashes(realpathLenient(path.resolve(root, literal)));
  const pattern =
    wildcard < 0 ? base : `${base.replace(/\/$/u, "")}/${slashes(glob.slice(split + 1))}`;
  const source = pattern
    .split(/(\/\*\*\/|\*\*|\*)/u)
    .map((part) =>
      part === "/**/"
        ? "/(?:.*/)?"
        : part === "**"
          ? ".*"
          : part === "*"
            ? "[^/]*"
            : part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"),
    )
    .join("");
  const matcher = new RegExp(
    `^${source}$`,
    platform === "win32" || platform === "darwin" ? "iu" : "u",
  );
  return (resolved) => matcher.test(resolved);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null)
    return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function typeMatches(value: unknown, expected: string): boolean {
  if (expected === "null") return value === null;
  if (expected === "object") return isPlainObject(value);
  if (expected === "array") return Array.isArray(value);
  if (expected === "string") return typeof value === "string";
  if (expected === "boolean") return typeof value === "boolean";
  if (expected === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  return typeof value === "number" && Number.isFinite(value);
}

function describe(value: unknown): string {
  if (typeof value === "string")
    return JSON.stringify(value.length > 80 ? `${value.slice(0, 77)}...` : value);
  if (typeof value === "number" || typeof value === "boolean" || value === null)
    return String(value);
  return Array.isArray(value) ? "array" : "object";
}

function validateSchema(
  value: unknown,
  schema: ToolArgumentSchema,
  path: string,
  options: ToolArgumentValidationOptions,
): string | undefined {
  const type = ownField(schema, "type");
  if (typeof type === "string" && !typeMatches(value, type))
    return `${path} must be a ${type}; received ${describe(value)}.`;
  const constant = ownField(schema, "const");
  if (constant !== undefined && !sameJsonValue(value, constant))
    return `${path} must equal ${describe(constant)}.`;
  const enumValues = ownField(schema, "enum");
  if (
    Array.isArray(enumValues) &&
    !enumValues.some((candidate) => sameJsonValue(value, candidate))
  ) {
    return `${path} must be one of ${enumValues.map(describe).join(", ")}.`;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const minimum = readFiniteNumber(schema, "minimum");
    if (minimum !== undefined && value < minimum) return `${path} must be at least ${minimum}.`;
    const maximum = readFiniteNumber(schema, "maximum");
    if (maximum !== undefined && value > maximum) return `${path} must be at most ${maximum}.`;
    const exclusiveMinimum = readFiniteNumber(schema, "exclusiveMinimum");
    if (exclusiveMinimum !== undefined && value <= exclusiveMinimum)
      return `${path} must be greater than ${exclusiveMinimum}.`;
    const exclusiveMaximum = readFiniteNumber(schema, "exclusiveMaximum");
    if (exclusiveMaximum !== undefined && value >= exclusiveMaximum)
      return `${path} must be less than ${exclusiveMaximum}.`;
    const multipleOf = readFiniteNumber(schema, "multipleOf");
    if (
      multipleOf !== undefined &&
      multipleOf > 0 &&
      Math.abs(value / multipleOf - Math.round(value / multipleOf)) > Number.EPSILON * 10
    ) {
      return `${path} must be a multiple of ${multipleOf}.`;
    }
  }
  if (typeof value === "string") {
    const minLength = readFiniteNumber(schema, "minLength");
    if (minLength !== undefined && value.length < minLength)
      return `${path} must contain at least ${minLength} characters.`;
    const maxLength = readFiniteNumber(schema, "maxLength");
    if (maxLength !== undefined && value.length > maxLength)
      return `${path} must contain at most ${maxLength} characters.`;
    const pattern = ownField(schema, "pattern");
    if (typeof pattern === "string") {
      try {
        const flags = ownField(schema, "patternFlags");
        const expression = new RegExp(pattern, typeof flags === "string" ? flags : "u");
        if (!expression.test(value)) return `${path} must match the configured pattern.`;
      } catch {
        return `${path} has an invalid configured pattern.`;
      }
    }
    const pathGlob = ownField(schema, "pathGlob");
    if (typeof pathGlob === "string") {
      // Every way the path may resolve must match: by spelling, and as the kernel walks it.
      const targets = pathArgumentTargets(options.workspaceRoot ?? process.cwd(), value);
      if (targets === undefined || !targets.every((at) => pathGlobMatches(pathGlob, at, options)))
        return `${path} must match path glob ${JSON.stringify(pathGlob)}.`;
    }
  }
  if (isPlainObject(value)) {
    const required = ownField(schema, "required");
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === "string" && !Object.hasOwn(value, key))
          return `${path}.${key} is required.`;
      }
    }
    const properties = ownField(schema, "properties");
    if (isPlainObject(properties)) {
      for (const key of Object.keys(properties)) {
        if (!Object.hasOwn(value, key) || FORBIDDEN_KEYS.has(key)) continue;
        const child = ownField(properties, key);
        if (isPlainObject(child)) {
          const failure = validateSchema(ownField(value, key), child, `${path}.${key}`, options);
          if (failure !== undefined) return failure;
        }
      }
      if (ownField(schema, "additionalProperties") === false) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(properties, key)) return `${path}.${key} is not an allowed argument.`;
        }
      }
    }
  }
  if (Array.isArray(value)) {
    const items = ownField(schema, "items");
    if (isPlainObject(items)) {
      for (let index = 0; index < value.length; index += 1) {
        const failure = validateSchema(value[index], items, `${path}[${index}]`, options);
        if (failure !== undefined) return failure;
      }
    }
  }
  const allOf = ownField(schema, "allOf");
  if (Array.isArray(allOf)) {
    for (const child of allOf) {
      if (isPlainObject(child)) {
        const failure = validateSchema(value, child, path, options);
        if (failure !== undefined) return failure;
      }
    }
  }
  const anyOf = ownField(schema, "anyOf");
  if (
    Array.isArray(anyOf) &&
    anyOf.length > 0 &&
    !anyOf.some(
      (child) => isPlainObject(child) && validateSchema(value, child, path, options) === undefined,
    )
  ) {
    return `${path} did not satisfy any allowed form.`;
  }
  return undefined;
}

export interface ToolArgumentValidationFailure {
  readonly rule: string;
  readonly reason: string;
}

/** Return the first matching failed rule. Every matching rule is enforced. */
export function validateToolArguments(
  toolName: string,
  argumentsValue: unknown,
  validators: readonly ToolArgumentValidator[],
  options: ToolArgumentValidationOptions = {},
): ToolArgumentValidationFailure | undefined {
  for (const validator of validators) {
    if (!matchesToolPattern(validator.toolPattern, toolName)) continue;
    const reason = validateSchema(argumentsValue, validator.schema, "arguments", options);
    if (reason !== undefined) return { rule: validator.rule, reason };
  }
  return undefined;
}
