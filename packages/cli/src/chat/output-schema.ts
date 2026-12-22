import { type JsonObject, type JsonValue, validateAgainstSchema } from "@omega/core";

export type OutputJsonSchema = Record<string, unknown> | boolean;

/**
 * `--output-schema` promises to fail closed, so every constraint in the schema is either enforced or refused before
 * the first model call. Core's validator does the checking, but it skips what it does not know. The compile step
 * below therefore hands it only keywords it checks, and names the first constraint it cannot check.
 */
export type CompiledOutputSchema =
  | { readonly ok: true; readonly schema: JsonObject }
  | { readonly ok: false; readonly problem: string };

type Shape =
  | "any"
  | "array"
  | "boolean"
  | "count"
  | "name-map"
  | "names"
  | "number"
  | "number-or-boolean"
  | "pattern"
  | "positive-number"
  | "schema"
  | "schema-list"
  | "schema-map"
  | "types";

const CHECKED_KEYWORDS: ReadonlyMap<string, Shape> = new Map<string, Shape>([
  ["type", "types"],
  ["const", "any"],
  ["enum", "array"],
  ["properties", "schema-map"],
  ["patternProperties", "schema-map"],
  ["additionalProperties", "schema"],
  ["propertyNames", "schema"],
  ["required", "names"],
  ["dependentRequired", "name-map"],
  ["dependentSchemas", "schema-map"],
  ["minProperties", "count"],
  ["maxProperties", "count"],
  ["items", "schema"],
  ["prefixItems", "schema-list"],
  ["contains", "schema"],
  ["minContains", "count"],
  ["maxContains", "count"],
  ["minItems", "count"],
  ["maxItems", "count"],
  ["uniqueItems", "boolean"],
  ["minLength", "count"],
  ["maxLength", "count"],
  ["pattern", "pattern"],
  ["minimum", "number"],
  ["maximum", "number"],
  ["exclusiveMinimum", "number-or-boolean"],
  ["exclusiveMaximum", "number-or-boolean"],
  ["multipleOf", "positive-number"],
  ["allOf", "schema-list"],
  ["anyOf", "schema-list"],
  ["oneOf", "schema-list"],
  ["not", "schema"],
  ["if", "schema"],
  ["then", "schema"],
  ["else", "schema"],
]);

/** Constraints from the JSON Schema drafts that nothing here checks, each with what to write instead. */
const REFUSED_KEYWORDS: ReadonlyMap<string, string> = new Map([
  ["unevaluatedProperties", "use additionalProperties"],
  ["unevaluatedItems", "use items after prefixItems"],
  ["additionalItems", "use prefixItems with items"],
  ["dependencies", "use dependentRequired or dependentSchemas"],
  ["$dynamicRef", "use $ref"],
  ["$recursiveRef", "use $ref"],
  ["extends", "use allOf"],
  ["disallow", "use not"],
  ["divisibleBy", "use multipleOf"],
]);

const TYPES: ReadonlySet<string> = new Set([
  ...["string", "number", "integer", "boolean", "array", "object", "null"],
]);
/** The formats core checks. JSON Schema treats any other `format` as a note, not a constraint. */
const CHECKED_FORMATS: ReadonlySet<string> = new Set([
  ...["date-time", "date", "time", "email", "uri", "uuid", "ipv4", "ipv6", "hostname"],
]);
const MAX_SCHEMA_DEPTH = 256;

class SchemaProblem extends Error {}

export function compileOutputSchema(root: OutputJsonSchema): CompiledOutputSchema {
  const targets = new Map<string, string>();
  const definitions: JsonObject = Object.create(null);

  const compileRef = (ref: unknown, at: string): string => {
    if (typeof ref !== "string") throw malformed("$ref", at);
    if (ref === "#") return ref;
    const known = targets.get(ref);
    if (known !== undefined) return known;
    const target = localRefTarget(root, ref);
    if (target === undefined) {
      throw new SchemaProblem(
        `$ref ${JSON.stringify(ref)} at ${at} does not name a schema in this file`,
      );
    }
    const name = `ref${targets.size}`;
    const compiledRef = `#/$defs/${name}`;
    // Recorded before the target compiles, so a schema that refers to itself ends here.
    targets.set(ref, compiledRef);
    definitions[name] = compile(target, ref, 0);
    return compiledRef;
  };

  const compile = (schema: unknown, at: string, depth: number): JsonObject => {
    if (schema === true) return {};
    if (schema === false) return { not: {} };
    if (!isObject(schema)) throw new SchemaProblem(`${at} is not a schema`);
    if (depth > MAX_SCHEMA_DEPTH) throw new SchemaProblem(`${at} is nested too deep`);
    const compiled: JsonObject = Object.create(null);
    for (const [keyword, value] of Object.entries(schema)) {
      const instead = REFUSED_KEYWORDS.get(keyword);
      if (instead !== undefined) {
        throw new SchemaProblem(`${keyword} at ${at} is not supported (${instead})`);
      }
      if (keyword === "$ref") {
        compiled[keyword] = compileRef(value, at);
      } else if (keyword === "format") {
        if (typeof value !== "string") throw malformed(keyword, at);
        if (CHECKED_FORMATS.has(value)) compiled[keyword] = value;
      } else if (keyword === "items" && Array.isArray(value)) {
        throw new SchemaProblem(`a list of items at ${at} is not supported (use prefixItems)`);
      } else {
        const shape = CHECKED_KEYWORDS.get(keyword);
        // Anything else is a note to the reader (title, description, x-...), which JSON Schema never enforces.
        if (shape !== undefined) compiled[keyword] = compileValue(shape, keyword, value, at, depth);
      }
    }
    return compiled;
  };

  const compileValue = (
    shape: Shape,
    keyword: string,
    value: unknown,
    at: string,
    depth: number,
  ): JsonValue => {
    const inside = `${at}/${keyword}`;
    if (shape === "schema") {
      if (keyword === "additionalProperties" && value === false) return false;
      return compile(value, inside, depth + 1);
    }
    if (shape === "schema-list") {
      if (!Array.isArray(value) || value.length === 0) throw malformed(keyword, at);
      return value.map((entry, index) => compile(entry, `${inside}/${index}`, depth + 1));
    }
    if (shape === "schema-map") {
      if (!isObject(value)) throw malformed(keyword, at);
      const compiled: JsonObject = Object.create(null);
      for (const [name, entry] of Object.entries(value)) {
        if (keyword === "patternProperties" && !compiles(name)) throw badPattern(name, inside);
        compiled[name] = compile(entry, `${inside}/${pointerToken(name)}`, depth + 1);
      }
      return compiled;
    }
    if (shape === "pattern" && typeof value === "string" && !compiles(value)) {
      throw badPattern(value, at);
    }
    if (!hasShape(shape, value)) throw malformed(keyword, at);
    return value as JsonValue;
  };

  try {
    const schema = compile(root, "#", 0);
    return { ok: true, schema: { ...schema, $defs: definitions } };
  } catch (err) {
    if (err instanceof SchemaProblem) return { ok: false, problem: err.message };
    throw err;
  }
}

/** Every way `value` breaks `schema`; empty when it conforms. A check that cannot finish is an error, not a pass. */
export function outputSchemaErrors(value: unknown, schema: OutputJsonSchema): readonly string[] {
  const compiled = compileOutputSchema(schema);
  if (!compiled.ok) return [compiled.problem];
  try {
    return validateAgainstSchema(value, compiled.schema).errors.map(
      (error) => `$${error.path}: ${error.message}`,
    );
  } catch (err) {
    if (err instanceof RangeError) return ["$: nested too deep to check"];
    throw err;
  }
}

function malformed(keyword: string, at: string): SchemaProblem {
  return new SchemaProblem(`${keyword} at ${at} does not have a valid value`);
}

function badPattern(pattern: string, at: string): SchemaProblem {
  return new SchemaProblem(
    `the pattern ${JSON.stringify(pattern)} at ${at} is not a valid regular expression`,
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function hasShape(shape: Shape, value: unknown): boolean {
  switch (shape) {
    case "array":
      return Array.isArray(value);
    case "boolean":
      return typeof value === "boolean";
    case "count":
      return typeof value === "number" && Number.isInteger(value) && value >= 0;
    case "name-map":
      return isObject(value) && Object.values(value).every(isStringList);
    case "names":
      return isStringList(value);
    case "number":
      return typeof value === "number";
    case "number-or-boolean":
      return typeof value === "number" || typeof value === "boolean";
    case "pattern":
      return typeof value === "string";
    case "positive-number":
      return typeof value === "number" && value > 0;
    case "types": {
      const types = Array.isArray(value) ? value : [value];
      return types.length > 0 && types.every((type) => typeof type === "string" && TYPES.has(type));
    }
    default:
      return true;
  }
}

function compiles(pattern: string): boolean {
  return ["u", ""].some((flags) => {
    try {
      new RegExp(pattern, flags);
      return true;
    } catch {
      return false;
    }
  });
}

function pointerToken(name: string): string {
  return name.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** What a `#/` JSON pointer names in `root`, or undefined for a remote, anchor or broken reference. */
function localRefTarget(root: OutputJsonSchema, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const encoded of ref.slice(2).split("/")) {
    let token: string;
    try {
      token = decodeURIComponent(encoded).replaceAll("~1", "/").replaceAll("~0", "~");
    } catch {
      return undefined;
    }
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, token)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[token];
  }
  return current;
}
