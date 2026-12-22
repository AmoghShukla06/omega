// What the form holds and the JSON it sends: one concern, pure. A draft keeps what was typed (text for text
// and number fields, a box for booleans, the chosen option, an object of drafts, a list of drafts); the
// value is built from it exactly: an optional field left empty is left out, a number is the number typed, and
// nothing else is added. Problems name the field (by pointer) and say what to fix, before any request.

import { jsonEqual, type Json } from "../state/json-patch.js";
import { atPath, type FormField } from "./form-schema.js";

export type Draft = string | boolean | null | { readonly [key: string]: Draft } | readonly Draft[];
type DraftObject = { readonly [key: string]: Draft };

export interface FieldProblem {
  readonly path: string;
  readonly message: string;
}

export type FormResult = { readonly ok: true; readonly value: Json } | { readonly ok: false; readonly problems: readonly FieldProblem[] };

const NUMBER = /^-?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;

/** A fresh draft: declared defaults filled in, lists with as many empty items as they require. */
export function emptyDraft(field: FormField): Draft {
  if (field.default !== undefined) {
    const fromDefault = draftFromValue(field, field.default);
    if (fromDefault !== undefined) return fromDefault;
  }
  switch (field.kind) {
    case "text": case "number": case "choice": return "";
    case "boolean": return null;
    case "object": return Object.fromEntries(field.properties.map((property) => [property.key, emptyDraft(property.field)]));
    case "list": return Array.from({ length: field.minItems ?? 0 }, (_unused, index) => emptyDraft(atPath(field.item, `${field.path}/${index}`)));
  }
}

/** The JSON the draft stands for, or the fields to fix. */
export function formValue(field: FormField, draft: Draft): FormResult {
  const problems: FieldProblem[] = [];
  const value = build(field, draft, true, problems);
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: value ?? null };
}

/** What the draft holds so far, leaving out every field that is empty or not valid yet (for "Raw JSON"). */
export function draftValue(field: FormField, draft: Draft): Json {
  return build(field, draft, true, []) ?? (field.kind === "object" ? {} : null);
}

/**
 * What the draft holds as the person typed it, keeping each value the schema refuses where it can be read (a number
 * over its maximum stays that number, text that is no number stays that text), so a switch to "Raw JSON" carries an
 * edit that does not check; empty fields are left out.
 */
export function editedDraftValue(field: FormField, draft: Draft): Json {
  return build(field, draft, true, [], true) ?? (field.kind === "object" ? {} : null);
}

function build(field: FormField, draft: Draft, required: boolean, problems: FieldProblem[], keep = false): Json | undefined {
  const problem = (message: string, kept?: Json) => { problems.push({ path: field.path, message }); return keep ? kept : undefined; };
  switch (field.kind) {
    case "text": {
      const text = typeof draft === "string" ? draft : "";
      if (text === "") return required ? problem(`Fill in ${field.title}.`) : undefined;
      return text;
    }
    case "number": {
      const text = typeof draft === "string" ? draft.trim() : "";
      if (text === "") return required ? problem(`Fill in ${field.title}.`) : undefined;
      if (!NUMBER.test(text)) return problem(`${field.title} must be a number.`, text);
      const number = Number(text);
      if (field.integer && !Number.isInteger(number)) return problem(`${field.title} must be a whole number.`, number);
      if (field.minimum !== undefined && number < field.minimum) return problem(`${field.title} must be at least ${field.minimum}.`, number);
      if (field.maximum !== undefined && number > field.maximum) return problem(`${field.title} must be at most ${field.maximum}.`, number);
      return number;
    }
    case "boolean":
      return typeof draft === "boolean" ? draft : required ? false : undefined;
    case "choice": {
      const index = typeof draft === "string" && draft !== "" ? Number(draft) : Number.NaN;
      const option = Number.isInteger(index) ? field.options[index] : undefined;
      if (option === undefined) return required ? problem(`Choose ${field.title}.`) : undefined;
      return option;
    }
    case "object": {
      const fields = isDraftObject(draft) ? draft : {};
      const value: Record<string, Json> = {};
      for (const property of field.properties) {
        const child = build(property.field, fields[property.key] ?? emptyDraft(property.field), property.required, problems, keep);
        if (child !== undefined) value[property.key] = child;
      }
      return !required && Object.keys(value).length === 0 ? undefined : value;
    }
    case "list": {
      const items = Array.isArray(draft) ? draft : [];
      if (items.length === 0 && !required) return undefined;
      const value = items.map((item, index) => build(atPath(field.item, `${field.path}/${index}`), item, true, problems, keep) ?? null);
      const at = field.minItems;
      if (at !== undefined && items.length < at) problem(`Add at least ${at} ${at === 1 ? "item" : "items"} to ${field.title}.`);
      if (field.maxItems !== undefined && items.length > field.maxItems) problem(`${field.title} takes at most ${field.maxItems} items.`);
      return value;
    }
  }
}

/** The draft that sends exactly `value`, or undefined when the form cannot show it as it is. */
export function draftFromValue(field: FormField, value: Json): Draft | undefined {
  const draft = toDraft(field, value);
  if (draft === undefined) return undefined;
  const result = formValue(field, draft);
  return result.ok && jsonEqual(result.value, value) ? draft : undefined;
}

/**
 * The draft that holds exactly `value` as typed, also a value the schema refuses that the form can hold (a number over its
 * maximum), so a switch from "Raw JSON" keeps that edit and its problem in the form; else undefined.
 */
export function draftHolding(field: FormField, value: Json): Draft | undefined {
  const draft = toDraft(field, value);
  return draft !== undefined && jsonEqual(editedDraftValue(field, draft), value) ? draft : undefined;
}

function toDraft(field: FormField, value: Json): Draft | undefined {
  switch (field.kind) {
    case "text": return typeof value === "string" ? value : undefined;
    case "number": return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
    case "boolean": return typeof value === "boolean" ? value : undefined;
    case "choice": {
      const index = field.options.findIndex((option) => jsonEqual(option, value));
      return index < 0 ? undefined : String(index);
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
      const object = value as { readonly [key: string]: Json };
      if (Object.keys(object).some((key) => !field.properties.some((property) => property.key === key))) return undefined;
      const draft: Record<string, Draft> = {};
      for (const property of field.properties) {
        const child = Object.hasOwn(object, property.key) ? toDraft(property.field, object[property.key]!) : emptyDraft(property.field);
        if (child === undefined) return undefined;
        draft[property.key] = child;
      }
      return draft;
    }
    case "list": {
      if (!Array.isArray(value)) return undefined;
      const items = value.map((item, index) => toDraft(atPath(field.item, `${field.path}/${index}`), item));
      return items.every((item) => item !== undefined) ? items as Draft[] : undefined;
    }
  }
}

/** Problems with a value typed as JSON, checked against the same fields (LG-029: before any request). */
export function valueProblems(field: FormField, value: Json): FieldProblem[] {
  const problems: FieldProblem[] = [];
  check(field, value, problems);
  return problems;
}

function check(field: FormField, value: Json, problems: FieldProblem[]): void {
  const where = field.path === "" ? "The input" : field.path;
  const fail = (message: string) => problems.push({ path: field.path, message: `${where} ${message}` });
  switch (field.kind) {
    case "text": if (typeof value !== "string") fail("must be a string."); return;
    case "boolean": if (typeof value !== "boolean") fail("must be true or false."); return;
    case "choice":
      if (!field.options.some((option) => jsonEqual(option, value))) {
        fail(`must be one of ${field.options.map((option) => JSON.stringify(option)).join(", ")}.`);
      }
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) fail("must be a number.");
      else if (field.integer && !Number.isInteger(value)) fail("must be a whole number.");
      else if (field.minimum !== undefined && value < field.minimum) fail(`must be at least ${field.minimum}.`);
      else if (field.maximum !== undefined && value > field.maximum) fail(`must be at most ${field.maximum}.`);
      return;
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) { fail("must be an object."); return; }
      const object = value as { readonly [key: string]: Json };
      for (const property of field.properties) {
        if (Object.hasOwn(object, property.key)) check(property.field, object[property.key]!, problems);
        else if (property.required) problems.push({ path: property.field.path, message: `${where} needs ${property.key}.` });
      }
      if (field.closed) {
        for (const key of Object.keys(object)) {
          if (!field.properties.some((property) => property.key === key)) fail(`has no field ${key}.`);
        }
      }
      return;
    }
    case "list":
      if (!Array.isArray(value)) { fail("must be a list."); return; }
      value.forEach((item, index) => check(atPath(field.item, `${field.path}/${index}`), item, problems));
      if (field.minItems !== undefined && value.length < field.minItems) fail(`needs at least ${field.minItems} items.`);
      if (field.maxItems !== undefined && value.length > field.maxItems) fail(`takes at most ${field.maxItems} items.`);
  }
}

function isDraftObject(draft: Draft): draft is DraftObject {
  return typeof draft === "object" && draft !== null && !Array.isArray(draft);
}

/** The draft with the value at `path` (a pointer the field tree laid out) set to `next`. */
export function setDraft(draft: Draft, path: string, next: Draft): Draft {
  if (path === "") return next;
  const [head, ...rest] = path.slice(1).split("/");
  const key = head!.replace(/~1/g, "/").replace(/~0/g, "~");
  const tail = rest.length === 0 ? "" : `/${rest.join("/")}`;
  if (Array.isArray(draft)) {
    const items = [...draft];
    items[Number(key)] = setDraft(items[Number(key)] ?? null, tail, next);
    return items;
  }
  const object = isDraftObject(draft) ? draft : {};
  return { ...object, [key]: setDraft(object[key] ?? null, tail, next) };
}

/**
 * The text field that a sentence alone fills as a whole input, so the form takes text: the input itself when it is one
 * text; else the one required field when it is text (the others optional); else, with nothing required, the one text
 * field. Undefined when the form asks for more than one text (an order: its id, its amount, its country).
 */
export function textPath(field: FormField): string | undefined {
  if (field.kind === "text") return field.path;
  if (field.kind !== "object") return undefined;
  const required = field.properties.filter((property) => property.required);
  const texts = field.properties.filter((property) => property.field.kind === "text");
  const one = required.length === 1 ? required[0]! : required.length === 0 && texts.length === 1 ? texts[0]! : undefined;
  return one !== undefined && one.field.kind === "text" ? one.field.path : undefined;
}

/** The input sketched for an example: each top-level field it asks for (the required ones, or all when none is), with a stand-in value. */
export function inputSketch(field: FormField): Json {
  if (field.kind !== "object") return standIn(field);
  const required = field.properties.filter((property) => property.required);
  return Object.fromEntries((required.length > 0 ? required : field.properties).map((property) => [property.key, standIn(property.field)]));
}

function standIn(field: FormField): Json {
  if (field.default !== undefined) return field.default;
  switch (field.kind) {
    case "text": return "…";
    case "number": return field.minimum ?? 0;
    case "boolean": return false;
    case "choice": return field.options[0] ?? null;
    case "list": return [];
    case "object": return {};
  }
}

/** The draft value at `path`. */
export function draftAt(draft: Draft, path: string): Draft {
  if (path === "") return draft;
  let current: Draft = draft;
  for (const raw of path.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) current = current[Number(key)] ?? null;
    else if (isDraftObject(current)) current = current[key] ?? null;
    else return null;
  }
  return current;
}
