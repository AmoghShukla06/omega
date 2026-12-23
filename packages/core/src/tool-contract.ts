import { types as utilTypes } from "node:util";
import { ownField } from "./own-fields.js";
import { restrictingField } from "./declared-field.js"; import { isMcpToolSchema } from "./registered-tool-name.js";
import { CHECKED_JSON_SCHEMA_FORMATS, checkJsonSchemaFormat } from "./json-schema-formats.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * Dependency-free JSON-Schema validation for tool inputs. Omega tools carry an `inputSchema`
 * (JsonObject) but the runtime executes them with ZERO input validation — a model that emits a wrong
 * type / missing required field / bad enum reaches the tool body, which then crashes or misbehaves
 * silently. This kernel validates an input against the tool's own schema and returns MODEL-REPAIRABLE
 * errors, so the loop can hand the agent a `ToolResult{ok:false}` it can correct on the next turn
 * instead of throwing. Covers the JSON-Schema subset Omega tool schemas actually use: `type` (incl.
 * arrays of types + integer), `properties`, `required`, `const`, `enum`, `items`,
 * `additionalProperties` (false or a schema), `if`/`then`/`else`, `patternProperties` values, the common bounds (`minimum`/`maximum`,
 * `exclusiveMinimum`/`exclusiveMaximum`, `minLength`/`maxLength` in code points, `minItems`/`maxItems`), `multipleOf`, `uniqueItems`, `minProperties`/`maxProperties`, `propertyNames`, `dependentRequired`/`dependentSchemas`, `contains` (with `minContains`/`maxContains`), `prefixItems`, `pattern`, `format` (date-time, date, time, email, uri, uuid, ipv4,
 * ipv6, hostname; see `json-schema-formats.ts`), the composition keywords `anyOf`, `oneOf`, `allOf` and
 * `not`, and a local `$ref` (`#/$defs/...`, `#/definitions/...`, any `#/` pointer into the root schema).
 * Schema keywords, map entries and array entries are read through own descriptors, retaining own getter
 * receivers without consulting prototypes or property-get traps. Each field is captured once per validation,
 * including across composition certainty checks and error messages. Only own `properties` entries declare names.
 * Unreadable schema fields, including Proxies under inherited descriptor traps, fail validation closed rather
 * than dropping constraints; schema read failures never expose getter errors in validation feedback.
 * `additionalProperties: false` allows the keys `patternProperties` names (and refuses no key when one of
 * its patterns does not compile).
 *
 * Other keywords (an unknown `format`, a remote `$ref`, `unevaluatedProperties`/`unevaluatedItems`, `$dynamicRef`,
 * a tuple-form `items`, ...) are skipped, so a check can only miss an error, not invent one. `oneOf` and `not` are the two
 * places where a miss could turn into a rejection (two branches "match", or the `not` schema "matches",
 * only because a skipped keyword was not checked), so they reject only on branches that hold no skipped
 * keyword; otherwise they pass the value, as they did before they were checked at all.
 *
 * `pattern` is compiled as an unanchored JavaScript regex with the `u` flag (without it when only that
 * compiles) and cached; a pattern that does not compile either way is ignored. The patterns in the schema of an MCP server's
 * tool are not run when it is called: they are the server's own, and it checks its input by them. Do not pass another schema from an untrusted source.
 */

export interface SchemaValidationError {
  /** JSON-pointer-ish path to the offending value, e.g. "/items/0/name" ("" = root). */
  readonly path: string;
  readonly message: string;
}

export interface SchemaValidationResult {
  readonly valid: boolean;
  readonly errors: readonly SchemaValidationError[];
}

/** Options for {@link validateAgainstSchema}. */
export interface SchemaValidationOptions {
  /**
   * The schema document a local `$ref` (`#/$defs/Cat`) resolves against, when `schema` is one piece of
   * it. Defaults to `schema` itself.
   */
  readonly root?: JsonObject;
}

const MAX_VALIDATION_STEPS = 200_000;
const SCHEMA_TOO_COMPLEX = Symbol("omega.schema.too_complex");

/**
 * Validates a value against a JSON Schema and returns every violation with its path. Covers the subset
 * tool schemas use: `type`, `properties`, `required` (neither reads a field only Object.prototype holds), `const`, `enum`, `items`,
 * `additionalProperties` (false or a schema), the `minimum`/`maximum`/`exclusive*`, `minLength`/`maxLength` and
 * `minItems`/`maxItems` bounds, `multipleOf`, `uniqueItems`, `minProperties`/`maxProperties`, `propertyNames`, `dependentRequired`/`dependentSchemas`, `contains`, `prefixItems`, `pattern`, the `format`s in `json-schema-formats.ts`, `anyOf`, `oneOf`,
 * `allOf`, `not`, `if`/`then`/`else`, `patternProperties` values and a local `$ref`. Other keywords (an unknown `format`, a
 * remote `$ref`, `unevaluatedProperties`, ...) are not checked, and do not make `oneOf` or `not` reject.
 */
export function validateAgainstSchema(value: unknown, schema: JsonObject, options: SchemaValidationOptions = {}): SchemaValidationResult {
  const errors: SchemaValidationError[] = [];
  try {
    // An unreadable explicit root is not an absent root: fallback would silently skip local refs.
    const root = readSchema(options, () => restrictingField(options, "root", "The schema validation options")) ?? schema;
    validateNode(value, schema, "", errors, { root, following: new Set(), schemaFields: new WeakMap(), steps: 0, patterns: !isMcpToolSchema(schema) });
  } catch (error) {
    if (error === SCHEMA_TOO_COMPLEX) {
      errors.push({ path: "", message: "schema too complex to validate safely" });
    } else if (error === UNREADABLE_SCHEMA) {
      errors.push({ path: "", message: "schema could not be read safely" });
    } else {
      throw error;
    }
  }
  return { valid: errors.length === 0, errors };
}

interface ValidationContext {
  readonly root: JsonObject;
  /** The `$ref`s being followed at each path, so a reference cycle that never reaches into the value stops. */
  readonly following: Set<string>;
  /** One descriptor read per field for this validation, shared with references and certainty checks. */
  readonly schemaFields: WeakMap<object, Map<string, JsonValue | undefined>>;
  /** Total validateNode invocations in this validation pass, capping exponential `$ref` fan-out. */
  steps: number; readonly patterns: boolean; // patterns: whether `pattern` and `patternProperties` are run; without it each is skipped, as one that does not compile
}

/** A single human/model-readable string, e.g. "input.count must be a number; input.mode must be one of dev, prod". */
export function formatSchemaErrors(errors: readonly SchemaValidationError[], subject = "input"): string {
  return errors
    .map((e) => `${subject}${e.path.replace(/\//g, ".")} ${e.message}`)
    .join("; ");
}

function validateNode(value: unknown, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  context.steps += 1;
  if (context.steps > MAX_VALIDATION_STEPS) {
    throw SCHEMA_TOO_COMPLEX;
  }
  const ref = ownSchemaField(schema, "$ref", context);
  if (typeof ref === "string") {
    // The target applies at the same path; sibling keywords apply too (JSON Schema 2019-09 and later).
    const target = resolveLocalRef(context.root, ref, context);
    const key = `${path}\u0000${ref}`;
    if (target !== undefined && !context.following.has(key)) {
      context.following.add(key);
      try {
        validateNode(value, target, path, errors, context);
      } finally {
        context.following.delete(key);
      }
    }
  }

  if (schemaHasOwn(schema, "const")) {
    const constant = ownSchemaField(schema, "const", context);
    if (!deepEqual(constant, value, context)) {
      errors.push({ path, message: `must equal ${stringifySchemaValue(constant, context)}` });
      return;
    }
  }

  const enumeration = ownSchemaField(schema, "enum", context);
  if (Array.isArray(enumeration)) {
    const options = ownSchemaItems(enumeration, context);
    if (!options.some((option) => deepEqual(option, value, context))) {
      errors.push({ path, message: `must be one of ${options.map((o) => stringifySchemaValue(o, context)).join(", ")}` });
      return;
    }
  }

  const types = normalizeTypes(ownSchemaField(schema, "type", context), context);
  if (types.length > 0 && !types.some((t) => matchesType(value, t))) {
    errors.push({ path, message: `must be ${types.length === 1 ? `a ${types[0]}` : `one of: ${types.join(", ")}`}` });
    return; // type is wrong; deeper checks would be noise
  }

  if (matchesType(value, "object") && typeof value === "object" && value !== null && !Array.isArray(value)) {
    validateObject(value as Record<string, unknown>, schema, path, errors, context);
  }
  if (Array.isArray(value)) {
    validateArray(value, schema, path, errors, context);
  }
  if (typeof value === "string") {
    validateString(value, schema, path, errors, context);
  }
  if (typeof value === "number") {
    validateNumber(value, schema, path, errors, context);
  }
  validateComposition(value, schema, path, errors, context);
}

/**
 * Validates `anyOf`, `oneOf`, `allOf` and `not`, each branch at the same path as the value. A branch that
 * holds a skipped keyword can "match" here and fail a full validator, so `oneOf` counts more than one
 * match, and `not` counts its match, only for branches that hold none (see {@link isFullyChecked}).
 */
function validateComposition(value: unknown, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const branches = (keyword: string): JsonObject[] => {
    const value = ownSchemaField(schema, keyword, context);
    return Array.isArray(value) ? ownSchemaItems(value, context).flatMap(asSchema) : [];
  };
  const matches = (branch: JsonObject): boolean => {
    const branchErrors: SchemaValidationError[] = [];
    validateNode(value, branch, path, branchErrors, context);
    return branchErrors.length === 0;
  };
  for (const branch of branches("allOf")) {
    validateNode(value, branch, path, errors, context);
  }
  const anyOf = branches("anyOf");
  if (anyOf.length > 0 && !anyOf.some(matches)) {
    errors.push({ path, message: "must match at least one of the anyOf schemas" });
  }
  const oneOf = branches("oneOf");
  if (oneOf.length > 0) {
    const matched = oneOf.filter(matches);
    const exact = matched.filter((branch) => isFullyChecked(branch, context)).length;
    if (matched.length === 0 || exact >= 2) {
      const count = matched.length === 0 || exact === matched.length ? String(matched.length) : `at least ${exact}`;
      errors.push({ path, message: `must match exactly one of the oneOf schemas (matched ${count})` });
    }
  }
  const not = asSchema(ownSchemaField(schema, "not", context) ?? null)[0];
  if (not !== undefined && matches(not) && isFullyChecked(not, context)) {
    errors.push({ path, message: "must not match the not schema" });
  }
  validateConditional(value, schema, path, errors, context);
}

const FALSE_SCHEMA: JsonObject = { not: {} };

// A subschema as an object: `true` matches everything ({}), `false` nothing; anything else is dropped.
function asSchema(value: JsonValue): JsonObject[] {
  if (isJsonObject(value)) return [value];
  if (value === true) return [{}];
  if (value === false) return [FALSE_SCHEMA];
  return [];
}

/**
 * The target of a local `$ref` (`#` or a `#/` JSON pointer into `root`), or undefined for a remote,
 * anchor or broken reference, which is then not checked.
 */
function resolveLocalRef(root: JsonObject, ref: string, context: ValidationContext): JsonObject | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let current: JsonValue | undefined = root;
  for (const encoded of ref.slice(2).split("/")) {
    let token: string;
    try {
      token = decodeURIComponent(encoded).replace(/~1/g, "/").replace(/~0/g, "~");
    } catch {
      return undefined;
    }
    if (Array.isArray(current)) {
      current = /^\d+$/.test(token) ? ownSchemaField(current, String(Number(token)), context) : undefined;
    } else if (isJsonObject(current)) {
      current = ownSchemaField(current, token, context);
    } else {
      return undefined;
    }
  }
  return isJsonObject(current) ? current : undefined;
}

const CHECKED_KEYWORDS = new Set([
  "type", "enum", "const", "properties", "required", "additionalProperties", "items", "minimum", "maximum",
  "minLength", "maxLength", "minItems", "maxItems", "pattern", "format", "anyOf", "oneOf", "allOf", "not", "$ref",
  "exclusiveMinimum", "exclusiveMaximum", "if", "then", "else", "patternProperties", "multipleOf", "uniqueItems", "minProperties", "maxProperties", "propertyNames", "dependentRequired", "dependentSchemas", "contains", "minContains", "maxContains", "prefixItems"
]);
const ANNOTATION_KEYWORDS = new Set([
  "$schema", "$id", "$comment", "$defs", "definitions", "$anchor", "title", "description", "default",
  "examples", "example", "deprecated", "readOnly", "writeOnly", "discriminator"
]);
const KNOWN_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);

/**
 * True when every keyword this schema applies to a value, through nested subschemas and local `$ref`s,
 * is one the validator checks exactly, so "matches here" means "matches". Annotations (`title`,
 * `description`, `x-...`) do not count; `$defs` are only followed through a `$ref`.
 */
function isFullyChecked(schema: JsonObject, context: ValidationContext): boolean {
  const seen = new Set<JsonObject>();
  const pending: JsonObject[] = [schema];
  const pushSchema = (value: JsonValue | undefined): boolean => {
    if (isJsonObject(value)) pending.push(value);
    return isJsonObject(value) || typeof value === "boolean";
  };
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const key of schemaKeys(node)) {
      if (ANNOTATION_KEYWORDS.has(key) || key.startsWith("x-")) continue;
      if (!CHECKED_KEYWORDS.has(key)) return false;
      const keyValue = ownSchemaField(node, key, context);
      switch (key) {
        case "$ref": {
          const target = typeof keyValue === "string" ? resolveLocalRef(context.root, keyValue, context) : undefined;
          if (target === undefined) return false;
          pending.push(target);
          break;
        }
        case "type":
          if (normalizeTypes(keyValue, context).some((type) => !KNOWN_TYPES.has(type))) return false;
          break;
        case "pattern":
          if (typeof keyValue !== "string" || compiledPattern(keyValue, context) === undefined) return false;
          break;
        case "format":
          // An unknown format is not checked, so a value that "passes" it is not known to match.
          if (typeof keyValue !== "string" || !CHECKED_JSON_SCHEMA_FORMATS.includes(keyValue)) return false;
          break;
        case "properties":
          // A `false` property schema (the key must be absent) is not checked.
          if (isJsonObject(keyValue) && schemaKeys(keyValue).some((key) => {
            const sub = ownSchemaField(keyValue, key, context);
            return sub === false || !pushSchema(sub);
          })) return false;
          break;
        case "additionalProperties":
          if (!(keyValue === false || keyValue === true || pushSchema(keyValue))) return false;
          break;
        case "exclusiveMinimum":
        case "exclusiveMaximum":
          if (typeof keyValue !== "number" && typeof keyValue !== "boolean") return false;
          break;
        case "if":
        case "then":
        case "else":
          if (!pushSchema(keyValue)) return false;
          break;
        case "patternProperties":
          if (!isJsonObject(keyValue) || schemaKeys(keyValue).some((source) => compiledPattern(source, context) === undefined || !pushSchema(ownSchemaField(keyValue, source, context)))) return false;
          break;
        case "items":
          if (!(keyValue === true || (isJsonObject(keyValue) && pushSchema(keyValue)))) return false;
          break;
        case "not":
          if (!pushSchema(keyValue)) return false;
          break;
        case "anyOf":
        case "oneOf":
        case "allOf":
          if (!Array.isArray(keyValue) || !ownSchemaItems(keyValue, context).every((branch) => pushSchema(branch))) return false;
          break;
        default: if (!isEndKeywordFullyChecked(key, keyValue, pushSchema, context)) return false;
          break;
      }
    }
  }
  return true;
}

const UNREADABLE_SCHEMA = Symbol("unreadable schema");
const isSchemaProxy = utilTypes.isProxy;

/** ownField refuses these Proxy descriptors as absent; a schema must instead reject the validation.
 * Check before hasOwn/keys too, since both can invoke an inherited descriptor trap. */
function readSchema<T>(schema: object, read: () => T): T {
  if (isSchemaProxy(schema) && ["getOwnPropertyDescriptor", "getPrototypeOf", "ownKeys"]
    .some((key) => Object.hasOwn(Object.prototype, key))) throw UNREADABLE_SCHEMA;
  try {
    return read();
  } catch {
    throw UNREADABLE_SCHEMA;
  }
}

function schemaKeys(schema: object): string[] {
  return readSchema(schema, () => Object.keys(schema));
}

function schemaHasOwn(schema: object, key: string): boolean {
  return readSchema(schema, () => Object.hasOwn(schema, key));
}

/** Capture an own schema field once per validation, retaining the getter's original receiver.
 * Certainty checks must reuse these values: a later getter result was never validated. */
function ownSchemaField(schema: JsonObject | readonly unknown[], key: string, context: ValidationContext): JsonValue | undefined {
  let fields = context.schemaFields.get(schema);
  if (fields === undefined) {
    fields = new Map();
    context.schemaFields.set(schema, fields);
  }
  if (fields.has(key)) return fields.get(key);
  const value = readSchema(schema, () => Object.hasOwn(schema, key) ? ownField(schema, key) as JsonValue | undefined : undefined);
  fields.set(key, value);
  return value;
}

/** Schema arrays follow the same own-descriptor rule as schema maps, including sparse indices. */
function ownSchemaItems(array: JsonValue[], context: ValidationContext): JsonValue[] {
  const items: JsonValue[] = [];
  const length = ownSchemaField(array, "length", context);
  if (typeof length !== "number") return items;
  for (let index = 0; index < length; index += 1) {
    const item = ownSchemaField(array, String(index), context);
    if (item !== undefined) items.push(item);
  }
  return items;
}

function validateObject(value: Record<string, unknown>, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const propertySchemas = ownSchemaField(schema, "properties", context);
  const properties = isJsonObject(propertySchemas) ? propertySchemas : undefined;
  const requiredSchema = ownSchemaField(schema, "required", context);
  const required = Array.isArray(requiredSchema) ? ownSchemaItems(requiredSchema, context).filter((r): r is string => typeof r === "string") : [];
  for (const key of required) {
    if (declaredField(value, key) === undefined) { // a field only Object.prototype holds is not present
      errors.push({ path: `${path}/${key}`, message: "is required" });
    }
  }
  if (properties) {
    for (const key of schemaKeys(properties)) {
      const sub = ownSchemaField(properties, key, context);
      if (declaredField(value, key) !== undefined && isJsonObject(sub)) {
        validateNode(declaredField(value, key), sub, `${path}/${key}`, errors, context);
      }
    }
  }
  const patternSchemas = ownSchemaField(schema, "patternProperties", context);
  validatePatternPropertyValues(value, patternSchemas, path, errors, context);
  const patterns = patternPropertyMatchers(patternSchemas, context);
  validateAdditionalPropertyValues(value, schema, properties, patterns, path, errors, context); validateObjectKeywords(value, schema, path, errors, context);
  if (ownSchemaField(schema, "additionalProperties", context) === false && patterns !== undefined) {
    for (const key of Object.keys(value)) {
      if ((properties === undefined || !schemaHasOwn(properties, key)) && !patterns.some((pattern) => pattern.test(key))) {
        errors.push({ path: `${path}/${key}`, message: "is not an allowed property" });
      }
    }
  }
}

function validateArray(value: unknown[], schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const minItems = ownSchemaField(schema, "minItems", context);
  const maxItems = ownSchemaField(schema, "maxItems", context);
  if (typeof minItems === "number" && value.length < minItems) {
    errors.push({ path, message: `must have at least ${minItems} item(s)` });
  }
  if (typeof maxItems === "number" && value.length > maxItems) {
    errors.push({ path, message: `must have at most ${maxItems} item(s)` });
  }
  const items = ownSchemaField(schema, "items", context); validateArrayKeywords(value, schema, path, errors, context);
  if (isJsonObject(items)) {
    value.forEach((item, i) => { if (i >= prefixItemCount(schema, context)) validateNode(item, items, `${path}/${i}`, errors, context); });
  }
}

function validateString(value: string, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const minLength = ownSchemaField(schema, "minLength", context);
  const maxLength = ownSchemaField(schema, "maxLength", context);
  // JSON Schema counts characters as code points, so an emoji is one character, not two UTF-16 units.
  const length = typeof minLength === "number" || typeof maxLength === "number" ? codePointLength(value) : 0;
  if (typeof minLength === "number" && length < minLength) {
    errors.push({ path, message: `must be at least ${minLength} character(s)` });
  }
  if (typeof maxLength === "number" && length > maxLength) {
    errors.push({ path, message: `must be at most ${maxLength} character(s)` });
  }
  const pattern = ownSchemaField(schema, "pattern", context);
  if (typeof pattern === "string") {
    const regex = compiledPattern(pattern, context);
    if (regex !== undefined && !regex.test(value)) {
      errors.push({ path, message: `must match the pattern ${pattern}` });
    }
  }
  const format = ownSchemaField(schema, "format", context);
  if (typeof format === "string" && checkJsonSchemaFormat(format, value) === false) {
    errors.push({ path, message: `must be a valid ${format}` });
  }
}

/**
 * The key patterns `patternProperties` names, which `additionalProperties: false` must allow. `[]`
 * when there are none; `undefined` when one does not compile or is not run, so no key can be refused as extra.
 */
function patternPropertyMatchers(patternProperties: JsonValue | undefined, context: ValidationContext): RegExp[] | undefined {
  if (!isJsonObject(patternProperties)) return [];
  const matchers: RegExp[] = [];
  for (const source of schemaKeys(patternProperties)) {
    const pattern = compiledPattern(source, context);
    if (pattern === undefined) return undefined;
    matchers.push(pattern);
  }
  return matchers;
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _char of value) count += 1;
  return count;
}

const PATTERN_CACHE = new Map<string, RegExp | null>();

// A schema `pattern` as a regex (`u` flag, unanchored, as JSON Schema specifies; without `u` when only
// that compiles, such as an identity escape like `\_`), or undefined when it does not compile at all or this check runs none.
// Cached, because a tool's schema is checked on every call.
function compiledPattern(pattern: string, context: ValidationContext): RegExp | undefined {
  let regex = context.patterns ? PATTERN_CACHE.get(pattern) : null;
  if (regex === undefined) {
    regex = tryRegExp(pattern, "u") ?? tryRegExp(pattern, "") ?? null;
    if (PATTERN_CACHE.size >= 512) PATTERN_CACHE.clear();
    PATTERN_CACHE.set(pattern, regex);
  }
  return regex ?? undefined;
}

function tryRegExp(pattern: string, flags: string): RegExp | undefined {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return undefined;
  }
}

function validateNumber(value: number, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const minimum = ownSchemaField(schema, "minimum", context);
  const maximum = ownSchemaField(schema, "maximum", context);
  if (typeof minimum === "number" && value < minimum) {
    errors.push({ path, message: `must be >= ${minimum}` });
  }
  if (typeof maximum === "number" && value > maximum) {
    errors.push({ path, message: `must be <= ${maximum}` });
  }
  validateExclusiveBounds(value, schema, path, errors, context); validateMultipleOf(value, schema, path, errors, context);
}

function normalizeTypes(type: JsonValue | undefined, context: ValidationContext): string[] {
  if (typeof type === "string") return [type];
  if (Array.isArray(type)) return ownSchemaItems(type, context).filter((t): t is string => typeof t === "string");
  return [];
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return typeof value === "object" && value !== null && !Array.isArray(value);
    case "null": return value === null;
    default: return true; // unknown type keyword → don't fail
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Schema reads stay descriptor-based; own input reads go through property access so the registry's
// validation projection can forward getters with the original input receiver.
function deepEqual(a: unknown, b: unknown, context: ValidationContext): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    const length = ownSchemaField(a, "length", context);
    if (typeof length !== "number" || length !== b.length) return false;
    for (let index = 0; index < length; index += 1) {
      const key = String(index);
      if (schemaHasOwn(a, key) && !deepEqual(ownSchemaField(a, key, context), Object.hasOwn(b, key) ? b[index] : undefined, context)) return false;
    }
    return true;
  }
  if (isJsonObject(a) || isJsonObject(b)) {
    if (!isJsonObject(a) || !isJsonObject(b)) return false;
    const leftKeys = schemaKeys(a);
    const rightKeys = Object.keys(b);
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key) => Object.hasOwn(b, key)
        && deepEqual(ownSchemaField(a, key, context), b[key], context));
  }
  return false;
}

/** Error text must use the captured const/enum values too, rather than re-running schema getters. */
function stringifySchemaValue(value: JsonValue | undefined, context: ValidationContext): string | undefined {
  const copies = new WeakMap<object, JsonValue>();
  const copy = (item: JsonValue | undefined): JsonValue | undefined => {
    if (item === null || typeof item !== "object") return item;
    const existing = copies.get(item);
    if (existing !== undefined) return existing;
    if (Array.isArray(item)) {
      const result: JsonValue[] = Object.setPrototypeOf([], null);
      copies.set(item, result);
      const length = ownSchemaField(item, "length", context);
      if (typeof length === "number") {
        for (let index = 0; index < length; index += 1) {
          result[index] = copy(ownSchemaField(item, String(index), context)) ?? null;
        }
      }
      return result;
    }
    const result: JsonObject = Object.create(null);
    copies.set(item, result);
    for (const key of schemaKeys(item)) {
      const field = copy(ownSchemaField(item, key, context));
      if (field !== undefined) result[key] = field;
    }
    return result;
  };
  return JSON.stringify(copy(value));
}

// The read that never takes a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { declaredField } from "./declared-field.js";

// Draft 6+ numeric `exclusiveMinimum`/`exclusiveMaximum`, and the draft-4 boolean form beside `minimum`/`maximum`.
function validateExclusiveBounds(value: number, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const exclusiveMinimum = ownSchemaField(schema, "exclusiveMinimum", context);
  const exclusiveMaximum = ownSchemaField(schema, "exclusiveMaximum", context);
  const lower = typeof exclusiveMinimum === "number" ? exclusiveMinimum : exclusiveMinimum === true ? ownSchemaField(schema, "minimum", context) : undefined;
  const upper = typeof exclusiveMaximum === "number" ? exclusiveMaximum : exclusiveMaximum === true ? ownSchemaField(schema, "maximum", context) : undefined;
  if (typeof lower === "number" && value <= lower) errors.push({ path, message: `must be > ${lower}` });
  if (typeof upper === "number" && value >= upper) errors.push({ path, message: `must be < ${upper}` });
}

// `if` picks `then` or `else`. An `if` that holds a skipped keyword could look matched only because of it,
// so it applies neither branch; a certain mismatch (the validator never invents an error) applies `else`.
function validateConditional(value: unknown, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const condition = asSchema(ownSchemaField(schema, "if", context) ?? null)[0];
  if (condition === undefined) return;
  const conditionErrors: SchemaValidationError[] = [];
  validateNode(value, condition, path, conditionErrors, context);
  const keyword = conditionErrors.length > 0 ? "else" : isFullyChecked(condition, context) ? "then" : undefined;
  if (keyword === undefined) return;
  const branch = asSchema(ownSchemaField(schema, keyword, context) ?? null)[0];
  if (branch !== undefined) validateNode(value, branch, path, errors, context);
}

// Each key a `patternProperties` pattern matches (declared or not) has its value checked against that schema.
// A pattern that does not compile, or is not run, is skipped, never a rejection.
function validatePatternPropertyValues(value: Record<string, unknown>, patternProperties: JsonValue | undefined, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  if (!isJsonObject(patternProperties)) return;
  for (const source of schemaKeys(patternProperties)) {
    const regex = compiledPattern(source, context);
    if (regex === undefined) continue;
    const [sub] = asSchema(ownSchemaField(patternProperties, source, context) ?? null);
    if (sub === undefined) continue;
    for (const key of Object.keys(value)) {
      if (regex.test(key) && declaredField(value, key) !== undefined) validateNode(declaredField(value, key), sub, `${path}/${key}`, errors, context);
    }
  }
}

// An `additionalProperties` schema checks each key that is neither in `properties` nor matched by a pattern.
function validateAdditionalPropertyValues(value: Record<string, unknown>, schema: JsonObject, properties: JsonObject | undefined, patterns: RegExp[] | undefined, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const additional = ownSchemaField(schema, "additionalProperties", context);
  if (!isJsonObject(additional) || schemaKeys(additional).length === 0 || patterns === undefined) return;
  for (const key of Object.keys(value)) {
    if ((properties !== undefined && schemaHasOwn(properties, key)) || patterns.some((pattern) => pattern.test(key))) continue;
    if (declaredField(value, key) !== undefined) validateNode(declaredField(value, key), additional, `${path}/${key}`, errors, context);
  }
}

// The keywords below are checked by the functions after this point (and called from the validators above on their
// own lines, so no cited line moves): multipleOf, uniqueItems, minProperties/maxProperties, propertyNames,
// dependentRequired, dependentSchemas, contains with minContains/maxContains, and prefixItems. A malformed value of
// one of them fails the check closed, as an unreadable schema field does, rather than dropping the constraint.

function malformedKeyword(path: string, keyword: string): SchemaValidationError {
  return { path, message: `cannot be checked: the schema's ${keyword} is malformed` };
}

function isCount(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** True when the keyword's value is well formed for a certain check; subschemas it holds are queued for the same test. */
function isEndKeywordFullyChecked(key: string, value: JsonValue | undefined, pushSchema: (value: JsonValue | undefined) => boolean, context: ValidationContext): boolean {
  switch (key) {
    case "multipleOf": return typeof value === "number" && Number.isFinite(value) && value > 0;
    case "uniqueItems": return typeof value === "boolean";
    case "minProperties": case "maxProperties": case "minContains": case "maxContains": return isCount(value);
    case "propertyNames": case "contains": return pushSchema(value);
    case "dependentRequired":
      return isJsonObject(value) && schemaKeys(value).every((name) => {
        const names = ownSchemaField(value, name, context);
        return Array.isArray(names) && ownSchemaItems(names, context).every((entry) => typeof entry === "string");
      });
    case "dependentSchemas": return isJsonObject(value) && schemaKeys(value).every((name) => pushSchema(ownSchemaField(value, name, context)));
    case "prefixItems": return Array.isArray(value) && ownSchemaItems(value, context).every((entry) => pushSchema(entry));
    default: return true;
  }
}

// Float-safe, as Studio's checker: 0.3 is a multiple of 0.1 although 0.3 / 0.1 is 2.9999999999999996 in binary
// floating point. The tolerance is measured against the step (and the value's own rounding), not the quotient.
function validateMultipleOf(value: number, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  if (!schemaHasOwn(schema, "multipleOf")) return;
  const step = ownSchemaField(schema, "multipleOf", context);
  if (typeof step !== "number" || !Number.isFinite(step) || step <= 0) {
    errors.push(malformedKeyword(path, "multipleOf"));
    return;
  }
  const nearest = Math.round(value / step) * step;
  const tolerance = Math.max(step * 1e-9, Math.abs(value) * Number.EPSILON * 4);
  if (!Number.isFinite(nearest) || Math.abs(value - nearest) > tolerance) errors.push({ path, message: `must be a multiple of ${step}` });
}

function validateObjectKeywords(value: Record<string, unknown>, schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  const present = Object.keys(value).filter((key) => declaredField(value, key) !== undefined);
  for (const [keyword, below] of [["minProperties", true], ["maxProperties", false]] as const) {
    if (!schemaHasOwn(schema, keyword)) continue;
    const bound = ownSchemaField(schema, keyword, context);
    if (!isCount(bound)) errors.push(malformedKeyword(path, keyword));
    else if (below ? present.length < bound : present.length > bound) {
      errors.push({ path, message: `must have ${below ? "at least" : "at most"} ${bound} property(ies)` });
    }
  }
  if (schemaHasOwn(schema, "propertyNames")) {
    const names = asSchema(ownSchemaField(schema, "propertyNames", context) ?? null)[0];
    if (names === undefined) errors.push(malformedKeyword(path, "propertyNames"));
    else {
      for (const key of Object.keys(value)) {
        const nameErrors: SchemaValidationError[] = [];
        validateNode(key, names, `${path}/${key}`, nameErrors, context);
        for (const error of nameErrors) errors.push({ path: `${path}/${key}`, message: `name ${error.message}` });
      }
    }
  }
  if (schemaHasOwn(schema, "dependentRequired")) {
    const dependencies = ownSchemaField(schema, "dependentRequired", context);
    if (!isJsonObject(dependencies)) errors.push(malformedKeyword(path, "dependentRequired"));
    else {
      for (const name of schemaKeys(dependencies)) {
        const list = ownSchemaField(dependencies, name, context);
        const needed = Array.isArray(list) ? ownSchemaItems(list, context) : undefined;
        if (needed === undefined || !needed.every((entry) => typeof entry === "string")) {
          errors.push(malformedKeyword(path, "dependentRequired"));
          break;
        }
        if (declaredField(value, name) === undefined) continue;
        for (const other of needed as string[]) {
          if (declaredField(value, other) === undefined) errors.push({ path: `${path}/${other}`, message: `is required when ${name} is present` });
        }
      }
    }
  }
  if (schemaHasOwn(schema, "dependentSchemas")) {
    const dependencies = ownSchemaField(schema, "dependentSchemas", context);
    if (!isJsonObject(dependencies)) errors.push(malformedKeyword(path, "dependentSchemas"));
    else {
      for (const name of schemaKeys(dependencies)) {
        const sub = asSchema(ownSchemaField(dependencies, name, context) ?? null)[0];
        if (sub === undefined) {
          errors.push(malformedKeyword(path, "dependentSchemas"));
          break;
        }
        if (declaredField(value, name) !== undefined) validateNode(value, sub, path, errors, context);
      }
    }
  }
}

/** The number of leading positions `prefixItems` describes (0 when absent or malformed); `items` applies past them. */
function prefixItemCount(schema: JsonObject, context: ValidationContext): number {
  const prefix = ownSchemaField(schema, "prefixItems", context);
  if (!Array.isArray(prefix)) return 0;
  const length = ownSchemaField(prefix, "length", context);
  return typeof length === "number" ? length : 0;
}

function validateArrayKeywords(value: unknown[], schema: JsonObject, path: string, errors: SchemaValidationError[], context: ValidationContext): void {
  if (schemaHasOwn(schema, "uniqueItems")) {
    const unique = ownSchemaField(schema, "uniqueItems", context);
    if (typeof unique !== "boolean") errors.push(malformedKeyword(path, "uniqueItems"));
    else if (unique) {
      const seen = new Map<string, number>();
      for (let index = 0; index < value.length; index += 1) {
        // An item too deep to canonicalise ends the check: uniqueItems can then miss a duplicate, not invent one.
        let key: string;
        try { key = canonicalItem(value[index]); } catch { break; }
        const first = seen.get(key);
        if (first !== undefined) {
          errors.push({ path, message: `must have unique items (items ${first} and ${index} are equal)` });
          break;
        }
        seen.set(key, index);
      }
    }
  }
  if (schemaHasOwn(schema, "contains")) {
    const contains = asSchema(ownSchemaField(schema, "contains", context) ?? null)[0];
    const minimum = schemaHasOwn(schema, "minContains") ? ownSchemaField(schema, "minContains", context) : 1;
    const maximum = schemaHasOwn(schema, "maxContains") ? ownSchemaField(schema, "maxContains", context) : undefined;
    if (contains === undefined) errors.push(malformedKeyword(path, "contains"));
    else if (!isCount(minimum)) errors.push(malformedKeyword(path, "minContains"));
    else if (maximum !== undefined && !isCount(maximum)) errors.push(malformedKeyword(path, "maxContains"));
    else {
      let matched = 0;
      value.forEach((item, index) => {
        const itemErrors: SchemaValidationError[] = [];
        validateNode(item, contains, `${path}/${index}`, itemErrors, context);
        if (itemErrors.length === 0) matched += 1;
      });
      if (matched < minimum) errors.push({ path, message: `must contain at least ${minimum} item(s) matching the contains schema` });
      // A contains schema holding a skipped keyword can count an item that a full validator would not, so only a
      // fully checked one can refuse a value for too many matches.
      if (typeof maximum === "number" && matched > maximum && isFullyChecked(contains, context)) {
        errors.push({ path, message: `must contain at most ${maximum} item(s) matching the contains schema` });
      }
    }
  }
  if (schemaHasOwn(schema, "prefixItems")) {
    const prefix = ownSchemaField(schema, "prefixItems", context);
    if (!Array.isArray(prefix)) errors.push(malformedKeyword(path, "prefixItems"));
    else {
      const length = ownSchemaField(prefix, "length", context);
      for (let index = 0; typeof length === "number" && index < length; index += 1) {
        const sub = asSchema(ownSchemaField(prefix, String(index), context) ?? null)[0];
        if (sub === undefined) {
          errors.push(malformedKeyword(path, "prefixItems"));
          break;
        }
        if (index < value.length) validateNode(value[index], sub, `${path}/${index}`, errors, context);
      }
    }
  }
}

/**
 * An array item as canonical JSON (object keys sorted), so equal values compare equal whatever their key order.
 * A value that reaches itself gets a token of its own, so a cycle can only miss a duplicate, not invent one.
 */
let canonicalTokens = 0;
function canonicalItem(item: unknown): string {
  const open = new Set<object>();
  const canonical = (entry: unknown): string => {
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return JSON.stringify(entry);
    if (typeof entry === "number") return Number.isFinite(entry) ? JSON.stringify(entry) : `"\u0000${String(entry)}"`;
    // A value JSON has no form for (undefined, a function, a symbol, a bigint) is not a duplicate of anything.
    if (typeof entry !== "object") return `"\u0000other${canonicalTokens++}"`;
    if (open.has(entry)) return `"\u0000cycle${canonicalTokens++}"`;
    // Only plain objects and arrays have a JSON value here; a Date, Map or class instance is not a duplicate of anything.
    if (!Array.isArray(entry) && ![Object.prototype, null].includes(Object.getPrototypeOf(entry))) return `"\u0000other${canonicalTokens++}"`;
    open.add(entry);
    try {
      if (Array.isArray(entry)) return `[${Array.from({ length: entry.length }, (_unused, index) => canonical(entry[index])).join(",")}]`;
      const record = entry as Record<string, unknown>;
      const keys = Object.keys(record).filter((key) => declaredField(record, key) !== undefined).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(declaredField(record, key))}`).join(",")}}`;
    } finally {
      open.delete(entry);
    }
  };
  return canonical(item);
}
