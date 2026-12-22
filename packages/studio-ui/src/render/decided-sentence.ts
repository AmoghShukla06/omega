import { isRecord } from "../util/shared-guards.js";
// A person's step record read as the sentence it means (the story's answer view and the step panel): "You approved
// Review: “Looks right.”", "You chose refund and discount", "You answered: Plan — Pro. Seats — 5." Every field is named
// by its label (the question's own title when the record carries the schema, else the key in words) with its value
// in words (the question's own label for a choice when defined, else a one-word lowercase value capitalised). The runtime's ids
// (nodeId, approvalId, resumeKey) and an empty `input` are never part of it; they stay in Raw.


/** A step id as a name: `plan-change` → "Plan change". */
function stepName(record: Record<string, unknown>): string {
  const own = typeof record.label === "string" && record.label.trim() !== "" ? record.label.trim() : undefined;
  const raw = own ?? (record.nodeId as string).replace(/[-_.]+/g, " ").trim();
  return raw === "" ? "this step" : raw.charAt(0).toUpperCase() + raw.slice(1);
}

const plain = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? String(value));

/** "a", "a and b", "a, b and c". */
function listWords(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)!}`;
}

/** A property's title in the schema the record carries, if any. */
function schemaProperty(schema: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(schema) || !isRecord(schema.properties)) return undefined;
  const property = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
  return isRecord(property) ? property : undefined;
}

/** A field's label: the schema's title, else the key in words ("seat_count" → "Seat count"). */
function fieldLabel(schema: unknown, key: string): string {
  const title = schemaProperty(schema, key)?.title;
  if (typeof title === "string" && title.trim() !== "") return title.trim();
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.]+/g, " ").trim().toLowerCase();
  return words === "" ? key : words.charAt(0).toUpperCase() + words.slice(1);
}

/** A field's value in words: the schema's label for the choice (oneOf title, enumNames), else a plain lowercase word capitalised. */
function valueWords(schema: unknown, key: string, value: unknown): string {
  const property = schemaProperty(schema, key);
  if (property !== undefined) {
    const options = Array.isArray(property.oneOf) ? property.oneOf : Array.isArray(property.anyOf) ? property.anyOf : [];
    const labelled = options.find((option) => isRecord(option) && option.const === value && typeof option.title === "string");
    if (isRecord(labelled)) return labelled.title as string;
    const names = property.enumNames;
    if (Array.isArray(property.enum) && Array.isArray(names)) {
      const at = property.enum.indexOf(value);
      if (at >= 0 && typeof names[at] === "string") return names[at];
    }
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string" && /^[a-z][a-z ]{0,23}$/.test(value)) return value.charAt(0).toUpperCase() + value.slice(1);
  return plain(value);
}

function answerWords(value: unknown, schema?: unknown): { readonly chose: boolean; readonly text: string } {
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean")) {
    return { chose: true, text: listWords(value.map(plain)) };
  }
  if (isRecord(value)) {
    const parts = Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== "")
      .map(([key, item]) => `${fieldLabel(schema, key)} — ${valueWords(schema, key, item)}.`);
    return { chose: false, text: parts.join(" ") };
  }
  if (typeof value === "string") return { chose: false, text: `“${value}”` };
  return { chose: false, text: plain(value) };
}

/** The sentence for a person's wait answer or approval decision record; undefined for any other value. */
export function decidedSentence(output: unknown): string | undefined {
  if (!isRecord(output) || typeof output.nodeId !== "string") return undefined;
  const name = stepName(output);
  if (output.kind === "approval" && typeof output.approved === "boolean") {
    const reason = typeof output.reason === "string" && output.reason.trim() !== "" ? `: “${output.reason.trim()}”` : ".";
    return `You ${output.approved ? "approved" : "rejected"} ${name}${reason}`;
  }
  if (output.kind !== "approval" && "value" in output && output.value !== undefined && output.value !== null) {
    const answer = answerWords(output.value, output.answerSchema);
    if (answer.chose) return `You chose ${answer.text}.`;
    if (isRecord(output.value)) return answer.text === "" ? `You answered ${name}.` : `You answered: ${answer.text}`;
    return `You answered ${name}: ${answer.text}${answer.text.endsWith("”") ? "" : "."}`;
  }
  return undefined;
}

/**
 * A person's step record named as the map names its step: a record with no label of its own takes `label`
 * (the graph's, graph/node-words.ts nodeName), so the step panel says "You answered Warehouse check", not the id in
 * words. Any other value, or a record that names itself, is returned as it is.
 */
export function withStepLabel(output: unknown, label: string | undefined): unknown {
  if (label === undefined || label.trim() === "" || !isRecord(output) || typeof output.nodeId !== "string") return output;
  if (typeof output.label === "string" && output.label.trim() !== "") return output;
  return { ...output, label };
}
