// why Approve is blocked, in words, pure. While the editor shows a problem with the edited value, Approve is
// disabled and one line under the editor says what to enter, from the schema of the field the problem names: an amount
// over its maximum reads "Approval is blocked. Enter an amount of EUR 100 or less, then approve the edit." It names no edit
// label: once the value checks, "Approve with edits" can read "Approve EUR 25 (was EUR 80)".
// Approve's own words for an edit: one changed number whose title gives a unit names the value it approves and the
// model's, "Approve EUR 25 (was EUR 80)"; any other edit reads "Approve with edits".

import type { FormField } from "../input/form-schema.js";
import { isRecord } from "../util/shared-guards.js";

/** The first problem the editor shows, with the form field it names (undefined when the form has no field there). */
export interface ApprovalBlock {
  readonly path: string;
  readonly message: string;
  readonly field: FormField | undefined;
}

/** The field the form laid out at `path` (a JSON Pointer), searched through objects and list items. */
export function fieldAtPath(field: FormField | undefined, path: string): FormField | undefined {
  if (field === undefined) return undefined;
  if (field.path === path) return field;
  if (field.kind === "object") {
    for (const property of field.properties) {
      const found = fieldAtPath(property.field, path);
      if (found !== undefined) return found;
    }
  }
  if (field.kind === "list") {
    // Each item's pointer is the list's with its index; the laid-out item field stands for every index.
    const at = /^(.*)\/\d+(\/.*)?$/.exec(path);
    if (at !== null && at[1] === field.path) return fieldAtPath(field.item, `${field.item.path}${at[2] ?? ""}`);
  }
  return undefined;
}

/** The words Approve takes when the edit is not one value with a unit (and while the edited value does not check). */
export const APPROVE_WITH_EDITS = "Approve with edits";

/**
 * Approve's words for an edit: "Approve EUR 25 (was EUR 80)" when the one top-level field changed holds a number
 * in both values and its schema title gives a unit ("Amount (EUR)"; "Weight (kg)" reads "Approve 2.5 kg (was 1 kg)"),
 * else "Approve with edits". `edited` is undefined while the value does not check; `changed` names the fields it changed.
 */
export function approveEditWords(schema: unknown, original: { readonly [key: string]: unknown }, edited: { readonly [key: string]: unknown } | undefined,
  changed: readonly string[]): string {
  if (edited === undefined || changed.length !== 1) return APPROVE_WITH_EDITS;
  const key = changed[0]!;
  const was = original[key];
  const value = edited[key];
  if (typeof was !== "number" || typeof value !== "number" || !Number.isFinite(was) || !Number.isFinite(value)) return APPROVE_WITH_EDITS;
  const title = titleOf(schema, key);
  if (title === undefined) return APPROVE_WITH_EDITS;
  const { before, after } = nounOf(title);
  if (before === "" && after === "") return APPROVE_WITH_EDITS;
  return `Approve ${before}${value}${after} (was ${before}${was}${after})`;
}

/** A top-level property's schema title, when it has one. */
function titleOf(schema: unknown, key: string): string | undefined {
  const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined;
  const property = properties !== undefined && Object.hasOwn(properties, key) ? properties[key] : undefined;
  return isRecord(property) && typeof property.title === "string" && property.title.trim() !== "" ? property.title : undefined;
}

/**
 * "Approval is blocked. …, then approve the edit." for the problem shown; `approve` is the button's words. A blocked edit
 * reads "Approve with edits", a label that changes once the value checks, so the line does not name it; any other
 * label stays on the button and is named: "…, then select Approve 2 of 3."
 */
export function approvalBlockedWords(block: ApprovalBlock, approve: string): string {
  return `Approval is blocked. ${whatToDo(block)}, then ${approve === APPROVE_WITH_EDITS ? "approve the edit" : `select ${approve}`}.`;
}

function whatToDo({ field, message, path }: ApprovalBlock): string {
  if (field?.kind === "number") {
    const { noun, before, after } = nounOf(field.title);
    const bound = /at most/.test(message) && field.maximum !== undefined ? { limit: field.maximum, side: "or less" }
      : /at least/.test(message) && field.minimum !== undefined ? { limit: field.minimum, side: "or more" } : undefined;
    if (bound !== undefined) return `Enter ${article(noun)} ${noun} of ${before}${bound.limit}${after} ${bound.side}`;
  }
  return field !== undefined && path !== "" ? `Fix ${field.title}` : "Fix the value above";
}

/**
 * A field's title as a noun with its unit: "Amount (EUR)" is "amount" with "EUR " before the number, "Weight (kg)"
 * "weight" with " kg" after it; a title with no unit in brackets is the noun.
 */
function nounOf(title: string): { readonly noun: string; readonly before: string; readonly after: string } {
  const unit = /^(.+?)\s*\(([^()]+)\)$/.exec(title.trim());
  const name = unit?.[1] ?? title.trim();
  const noun = /^[A-Z][a-z]/.test(name) ? `${name[0]!.toLowerCase()}${name.slice(1)}` : name;
  if (unit === null || unit[2] === undefined) return { noun, before: "", after: "" };
  return /^[A-Z]{3}$/.test(unit[2]) ? { noun, before: `${unit[2]} `, after: "" } : { noun, before: "", after: ` ${unit[2]}` };
}

function article(noun: string): string {
  return /^[aeiou]/i.test(noun) ? "an" : "a";
}
