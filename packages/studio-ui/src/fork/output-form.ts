// Edit output and fork: the step's output as a person reads it, one concern, pure. The stored record carries
// keys of its own (its id, run, checkpoint, node and time): the editor's first view leaves them out of the record and of
// each record in it, and puts them back by key, as they were, before the patch is made. A list is shown whole, ids and
// all: its items can be removed or moved, so an id put back by place could land on another item. So the fork
// request from the form is the request an edit of the whole record as JSON sends. An object reads as its own fields
// (state-form.ts); a tool-result output edits its result fields cleanly without exposing wrapper metadata; a message list
// reads as each message's text. Any other output is edited as JSON.

import { internalKey } from "../compare/change-words.js";
import type { Json } from "../state/json-patch.js";
import { isInternalField } from "../threads/history-value.js";
import { parseEdited } from "./fork-words.js";
import { fieldProblem, formFor, formValue, type FormField, type StateForm } from "./state-form.js";

/** The stored record's own keys, in any spelling (node_id, nodeId), beside the ids internalKey names. */
const RECORD_KEYS: ReadonlySet<string> = new Set(["nodeid", "createdat", "updatedat", "runtimerunid", "runtimetraceid"]);

/** Keys belonging to a serialized tool-step result (`toolResultToJson`: id, name, ok, content, error, metadata). */
const TOOL_RESULT_KEYS: ReadonlySet<string> = new Set(["id", "name", "ok", "content", "error", "metadata"]);

/** Wrapper keys kept untouched on a tool-result fork form so the person edits only the result itself. */
const TOOL_RESULT_ENVELOPE_KEYS: ReadonlySet<string> = new Set(["id", "name", "metadata"]);

/** Labels shown for a tool result's user-facing fields when its content is not itself a nested object form. */
const TOOL_RESULT_FIELD_LABELS: Readonly<Record<string, string>> = Object.freeze({
  content: "Tool result",
  ok: "Succeeded",
  error: "Error"
});

/** A key the record keeps for itself (an id, the node, the time), not a value of the output. */
export function recordKey(key: string): boolean {
  return internalKey(key) || isInternalField(key) || RECORD_KEYS.has(key.replace(/[_\-\s]/g, "").toLowerCase());
}

const isRecord = (value: unknown): value is Record<string, Json> => typeof value === "object" && value !== null && !Array.isArray(value);
const put = (into: Record<string, Json>, key: string, value: Json) => {
  Object.defineProperty(into, key, { value, enumerable: true, writable: true, configurable: true });
};

/** Whether `value` is a serialized tool-step result (`{ id?, name?, ok, content, error?, metadata? }`). */
export function isToolResultOutput(value: unknown): value is Record<string, Json> {
  if (!isRecord(value)) return false;
  if (typeof value["ok"] !== "boolean" || !Object.hasOwn(value, "content")) return false;
  if (Object.hasOwn(value, "name") && typeof value["name"] !== "string") return false;
  if (Object.hasOwn(value, "error") && typeof value["error"] !== "string" && value["error"] !== null) return false;
  return Object.keys(value).every((key) => TOOL_RESULT_KEYS.has(key) || recordKey(key));
}

/** The output without the record's keys, in it and in each record it holds; a list as it is. */
export function readableOutput(value: Json): Json {
  if (!isRecord(value)) return value;
  const shown: Record<string, Json> = {};
  for (const [key, item] of Object.entries(value)) if (!recordKey(key)) put(shown, key, readableOutput(item));
  return shown;
}

/**
 * The edited readable output with the record's keys put back from `stored`, in it and in each record it holds (a list is
 * edited whole, so it is taken as edited): the stored keys keep their order, an edited value takes its key's place, a new
 * key comes after them. A key the edit dropped stays dropped.
 */
export function restoreRecordKeys(edited: Json, stored: Json): Json {
  if (!isRecord(edited) || !isRecord(stored)) return edited;
  const whole: Record<string, Json> = {};
  for (const [key, item] of Object.entries(stored)) {
    if (recordKey(key)) put(whole, key, item);
    else if (Object.hasOwn(edited, key)) put(whole, key, restoreRecordKeys(edited[key]!, item));
  }
  for (const [key, item] of Object.entries(edited)) if (!Object.hasOwn(stored, key)) put(whole, key, item);
  return whole;
}

function readableToolResultFields(record: Record<string, Json>): Record<string, Json> {
  const shown: Record<string, Json> = {};
  for (const [key, item] of Object.entries(record)) {
    if (recordKey(key) || TOOL_RESULT_ENVELOPE_KEYS.has(key)) continue;
    put(shown, key, readableOutput(item));
  }
  return shown;
}

function restoreToolResultEnvelope(edited: Record<string, Json>, stored: Record<string, Json>): Record<string, Json> {
  const whole: Record<string, Json> = {};
  for (const [key, item] of Object.entries(stored)) {
    if (recordKey(key) || TOOL_RESULT_ENVELOPE_KEYS.has(key)) put(whole, key, item);
    else if (Object.hasOwn(edited, key)) put(whole, key, restoreRecordKeys(edited[key]!, item));
  }
  for (const [key, item] of Object.entries(edited)) if (!Object.hasOwn(stored, key)) put(whole, key, item);
  return whole;
}

export interface MessageField { readonly label: string; readonly text: string }

/** A message list (each item a record whose `content` is text): each message's text, named by its place and role. */
export function messageFields(output: Json): readonly MessageField[] | undefined {
  if (!Array.isArray(output) || output.length === 0) return undefined;
  if (!output.every((item) => isRecord(item) && typeof item["content"] === "string")) return undefined;
  return (output as Record<string, Json>[]).map((message, at) => {
    const role = typeof message["role"] === "string" && message["role"].trim() !== "" ? message["role"] : undefined;
    return { label: role === undefined ? `Message ${at + 1}` : `Message ${at + 1} (${role})`, text: message["content"] as string };
  });
}

/** Whether a message list holds more than each message's role and text (View as JSON shows the rest). */
export function messagesHoldMore(output: Json): boolean {
  return Array.isArray(output) && output.some((message) => isRecord(message) && Object.keys(message).some((key) => !recordKey(key) && key !== "role" && key !== "content"));
}

/** What the editor holds: the output's fields (including tool results), its messages' text, or the stored record as JSON. */
export type OutputEdit =
  | { readonly view: "form"; readonly record: Json; readonly form: StateForm; readonly fields: readonly FormField[]; readonly toolResult?: "content" | "fields" }
  | { readonly view: "messages"; readonly record: Json; readonly texts: readonly string[] }
  | { readonly view: "json"; readonly text: string };

/**
 * The readable view of `record`, or undefined when it has none (not an object with values of its own, nor a tool result,
 * nor a message list). Each field keeps the JSON type its key had in `baseline`, the step's own output.
 */
export function readableEdit(record: Json, baseline: Json): Exclude<OutputEdit, { view: "json" }> | undefined {
  const messages = messageFields(record);
  if (messages !== undefined) return { view: "messages", record, texts: messages.map((message) => message.text) };
  if (isToolResultOutput(record)) {
    const baseRecord = isToolResultOutput(baseline) ? baseline : record;
    const content = record["content"]!;
    const baseContent = baseRecord["content"]!;
    if (isRecord(content) && !Object.hasOwn(record, "error")) {
      const contentForm = formFor(readableOutput(content), isRecord(baseContent) ? readableOutput(baseContent) : readableOutput(content));
      if (contentForm !== undefined && contentForm.fields.length > 0) {
        return { view: "form", record, form: contentForm, fields: contentForm.fields, toolResult: "content" };
      }
    }
    const toolForm = formFor(readableToolResultFields(record), readableToolResultFields(baseRecord));
    if (toolForm !== undefined && toolForm.fields.length > 0) {
      const fields = toolForm.fields.map((field) => {
        const label = Object.hasOwn(TOOL_RESULT_FIELD_LABELS, field.key) ? TOOL_RESULT_FIELD_LABELS[field.key] : field.label;
        return label === undefined ? field : { ...field, label };
      });
      return { view: "form", record, form: toolForm, fields, toolResult: "fields" };
    }
  }
  const form = formFor(readableOutput(record), readableOutput(baseline));
  return form === undefined || form.fields.length === 0 ? undefined : { view: "form", record, form, fields: form.fields };
}

/** The editor's first view of a step's output: its readable view, else the stored record as JSON. */
export function firstEdit(output: Json): OutputEdit {
  return readableEdit(output, output) ?? { view: "json", text: JSON.stringify(output, null, 2) };
}

/** The whole stored output the editor holds, with the record's keys, or why it cannot be read. */
export function editedOutput(edit: OutputEdit): { readonly value: Json } | { readonly problem: string } {
  if (edit.view === "messages") {
    const list = edit.record as Record<string, Json>[];
    return { value: list.map((message, at) => edit.texts[at] === message["content"] ? message : { ...message, content: edit.texts[at] ?? "" }) };
  }
  if (edit.view === "form") {
    const stuck = edit.fields.map(fieldProblem).find((found) => found !== undefined);
    if (stuck !== undefined) return { problem: stuck };
    const edited = formValue(edit.form, edit.fields) as Json;
    if (edit.toolResult === "content" && isRecord(edit.record)) {
      const storedContent = edit.record["content"]!;
      const restoredContent = restoreRecordKeys(edited, storedContent);
      const whole: Record<string, Json> = {};
      for (const [key, item] of Object.entries(edit.record)) {
        put(whole, key, key === "content" ? restoredContent : item);
      }
      return { value: whole };
    }
    if (edit.toolResult === "fields" && isRecord(edit.record) && isRecord(edited)) {
      return { value: restoreToolResultEnvelope(edited, edit.record) };
    }
    return { value: restoreRecordKeys(edited, edit.record) };
  }
  return parseEdited(edit.text);
}
