// What an entry says about itself for Home's agent card (STUDIO-10X §6.2, lane L5): one concern. `description` is the one sentence on what the agent does, taken from what the
// project declares (the workflow's, team's or agent's own `description`); `examples` are up to three inputs a person
// can send as they are (the input schema's own `examples`). Studio never invents either: an entry that declares
// neither has neither, and the card shows no purpose line and no chips.
//
// Served: both are optional fields of the protocol's `StudioEntry` (studio-protocol manifest.ts and its conformance
// component), and routes/entries.ts spreads `projectEntryAbout(entry)` into each entry it lists.

import type { StudioProjectEntry } from "./types.js";

/** The optional fields an entry adds for Home. */
export interface StudioEntryAbout {
  /** One sentence on what the agent does, as the project declares it. */
  readonly description?: string;
  /** Up to three inputs a person can send as they are, as the project declares them. */
  readonly examples?: readonly string[];
}

/** Home shows at most this many example chips. */
export const STUDIO_ENTRY_EXAMPLES_MAX = 3;
/** A description longer than this is not a purpose line; it is left out rather than cut. */
export const STUDIO_ENTRY_DESCRIPTION_MAX = 240;

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const words = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.replace(/\s+/g, " ").trim() : undefined);

/**
 * The about fields for an entry: `declared` is its own description (the workflow's, team's or agent's), `inputSchema`
 * the schema it declares for its input. Examples come from the schema's root `examples` (strings, or objects whose
 * one string field is the text) or, for a one-text-field input, that field's `examples`.
 */
export function studioEntryAbout(declared: unknown, inputSchema: unknown): StudioEntryAbout {
  const description = words(declared);
  const examples = schemaExamples(inputSchema);
  return {
    ...(description === undefined || description.length > STUDIO_ENTRY_DESCRIPTION_MAX ? {} : { description }),
    ...(examples.length === 0 ? {} : { examples })
  };
}

/** The single string field a plain-string input maps to for an object input schema, when unambiguous. */
export function singleTextInputField(schema: unknown): string | undefined {
  if (!isObject(schema)) return undefined;
  const properties = isObject(schema.properties) ? schema.properties : {};
  const textFields = Object.entries(properties).filter(([, field]) => isObject(field) && field.type === "string").map(([name]) => name);
  const required = Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [];
  // The one field a typed sentence fills: the only text field, or the only required one when it is text.
  return textFields.length === 1 && Object.keys(properties).length === 1 ? textFields[0]
    : required.length === 1 && textFields.includes(required[0]!) ? required[0] : undefined;
}

/**
 * Whether a workflow's step templates read `{{input.<field>}}`. A workflow that takes its whole input (an agent
 * step given the raw input) never reads the field, so a plain string must reach it unchanged.
 */
export function workflowReadsInputField(workflow: unknown, field: string): boolean {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const template = new RegExp(`\\{\\{\\s*input\\.${escaped}(?![\\w$])`);
  const seen = new Set<object>();
  const pending: unknown[] = [workflow];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (template.test(value)) return true;
    } else if (typeof value === "object" && value !== null && !seen.has(value)) {
      seen.add(value);
      for (const item of Object.values(value)) pending.push(item);
    }
  }
  return false;
}

/**
 * Map a plain-string run input to the entry's single text field when its input schema expects an object and its
 * workflow reads that field (`{{input.<field>}}`). Otherwise the input is returned unchanged.
 */
export function coerceStudioEntryInput<T>(input: T, inputSchema: unknown, workflow: unknown): T | Record<string, string> {
  if (typeof input !== "string" || !isObject(inputSchema)) return input;
  if (inputSchema.type !== undefined && inputSchema.type !== "object") return input;
  const field = singleTextInputField(inputSchema);
  return field === undefined || !workflowReadsInputField(workflow, field) ? input : { [field]: input };
}

function schemaExamples(schema: unknown): string[] {
  if (!isObject(schema)) return [];
  const properties = isObject(schema.properties) ? schema.properties : {};
  const textField = singleTextInputField(schema);
  const found: string[] = [];
  const add = (value: unknown) => { const text = words(value); if (text !== undefined && !found.includes(text)) found.push(text); };
  for (const item of Array.isArray(schema.examples) ? schema.examples : []) {
    if (typeof item === "string" && schema.type === "string") add(item);
    else if (isObject(item) && textField !== undefined) add(item[textField]);
  }
  const field = textField === undefined ? undefined : properties[textField];
  if (isObject(field) && Array.isArray(field.examples)) for (const item of field.examples) add(item);
  return found.slice(0, STUDIO_ENTRY_EXAMPLES_MAX);
}

/** The about fields of a loaded entry: its workflow's, team's or agent's own description, and its input's examples. */
export function projectEntryAbout(entry: Pick<StudioProjectEntry, "body" | "inputSchema">): StudioEntryAbout {
  const declared = entry.body?.workflow?.description ?? entry.body?.agent?.description;
  return studioEntryAbout(declared, entry.inputSchema);
}
