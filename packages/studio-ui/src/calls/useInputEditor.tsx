// The editor of a JSON object a person may change before approving it (a tool call's arguments, an approval step's
// input): a typed form built from its schema, with Raw JSON one click away (and the only view when the schema has no
// form), each top-level field the person changed marked "edited" with the first value on hover, and its problems (JSON
// that does not parse is one, so Approve is blocked; a switch of view carries the edit and its problems). One
// concern: the tool card and the approval card each own their buttons and what they send.

import { useMemo, useState, type ReactElement } from "react";
import { formFromSchema } from "../input/form-schema.js";
import { draftFromValue, draftHolding, editedDraftValue, formValue, setDraft, valueProblems, type Draft } from "../input/form-value.js";
import { SchemaForm } from "../input/SchemaForm.js";
import type { Json } from "../state/json-patch.js";
import { editedKeys, isJsonRecord, shortValue, type JsonRecord } from "./tool-decision.js";
import { fieldAtPath, type ApprovalBlock } from "./approval-blocked.js";

export interface InputEditorOptions {
  /** What is edited, in words: "arguments" (a tool call's) or "input" (an approval step's). */
  readonly noun: "arguments" | "input";
  /** The prefix of the editor's test ids: `<testId>-mode`, `-raw`, `-edited`, `-problems`. */
  readonly testId: string;
  /** The interrupt's id with the card's own suffix, so two cards for one interrupt each label their own boxes. */
  readonly id: string;
  /** The suffix the form's field ids take. */
  readonly scope: string;
  readonly schema: unknown;
  readonly original: JsonRecord;
  readonly busy: boolean;
  /** Problems the server named, by field pointer. */
  readonly problems: ReadonlyMap<string, string>;
}

export interface InputEditor {
  readonly mode: "form" | "raw";
  readonly editor: ReactElement;
  /** The top-level fields the person changed, in the model's order. */
  readonly changed: readonly string[];
  /** The value as it stands, when it checks (undefined while it does not); Approve names an edited value from it. */
  readonly value: JsonRecord | undefined;
  /** The person changed the value, also while it does not check (then `changed` is empty). */
  readonly edited: boolean;
  /** The first problem the editor shows, with the field it names: Approve is blocked while there is one. */
  readonly blocked: ApprovalBlock | undefined;
  /** The value to approve with, or undefined when it is refused here (its problems are then shown). */
  read(): JsonRecord | undefined;
  /** Shows one problem about the whole value. */
  refuse(message: string): void;
}

export function useInputEditor({ noun, testId, id, scope, schema, original, busy, problems }: InputEditorOptions): InputEditor {
  const field = useMemo(() => {
    const form = schema == null ? undefined : formFromSchema(schema);
    return form?.ok === true ? form.field : undefined;
  }, [schema]);
  const first = field === undefined ? undefined : draftFromValue(field, original as Json);
  const [mode, setMode] = useState<"form" | "raw">(first === undefined ? "raw" : "form");
  const [draft, setDraftState] = useState<Draft>(first ?? null);
  const [text, setText] = useState(() => JSON.stringify(original, null, 2));
  const [firstText] = useState(text);
  // The problems shown: this card's own once a refusal here or an edit set them, else the server's.
  const [local, setLocal] = useState<ReadonlyMap<string, string>>();
  const shown = local ?? problems;
  // A field the person changes drops the problems at it, inside it and above it: they were about a value it holds no
  // more. The new value is checked against the schema as it is typed, so a value the schema refuses says so
  // under its field before any Approve; `checked` holds those problems (none while the JSON does not parse).
  const notObject = `The ${noun} ${noun === "input" ? "is" : "are"} not a JSON object.`;
  const touch = (at: string, checked: readonly (readonly [string, string])[] = []) =>
    setLocal(new Map([...[...shown].filter(([path]) => !(`${path}/`.startsWith(`${at}/`) || at.startsWith(`${path}/`))), ...checked]));
  const problemsOf = (value: Draft): (readonly [string, string])[] => {
    if (field === undefined) return [];
    const result = formValue(field, value);
    return result.ok ? [] : result.problems.map((problem) => [problem.path, problem.message] as const);
  };
  // Raw JSON is checked against the same schema: a value the form could hold is checked as the form checks
  // it, and any other (one the schema refuses, so the form cannot hold it) by the schema's fields, each problem named
  // by its field's title ("Amount (EUR) must be at most 100.").
  // JSON that does not parse, or that is no object, is a problem of the whole value: Approve is blocked before the click.
  const rawProblems = (raw: string): (readonly [string, string])[] => {
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return [["", `The ${noun} ${noun === "input" ? "is" : "are"} not valid JSON.`]]; }
    if (!isJsonRecord(value)) return [["", notObject]];
    if (field === undefined) return [];
    const asDraft = draftFromValue(field, value as Json);
    if (asDraft !== undefined) return problemsOf(asDraft);
    return valueProblems(field, value as Json).map(({ path, message }) => {
      const title = path === "" ? undefined : fieldAtPath(field, path)?.title;
      return [path, title !== undefined && message.startsWith(`${path} `) ? `${title}${message.slice(path.length)}` : message] as const;
    });
  };

  // What the person has: the form's value, or the raw JSON (undefined while it does not parse to an object).
  const current: JsonRecord | undefined = useMemo(() => {
    if (mode === "form" && field !== undefined) {
      const result = formValue(field, draft);
      return result.ok && isJsonRecord(result.value) ? result.value as JsonRecord : undefined;
    }
    try { const value = JSON.parse(text) as unknown; return isJsonRecord(value) ? value as JsonRecord : undefined; } catch { return undefined; }
  }, [mode, field, draft, text]);
  // Raw JSON that parses but that the schema refuses is no value to approve: Approve names none and is blocked.
  const checks = mode === "raw" && current !== undefined ? rawProblems(text).length === 0 : true;
  const changed = current === undefined ? [] : editedKeys(original, current);
  const edited = changed.length > 0
    || (current === undefined && (mode === "form" ? JSON.stringify(draft) !== JSON.stringify(first ?? null) : text !== firstText));
  const [blockedAt] = shown;
  const blocked = blockedAt === undefined ? undefined : { path: blockedAt[0], message: blockedAt[1], field: fieldAtPath(field, blockedAt[0]) };
  const refuse = (message: string) => setLocal(new Map([["", message]]));
  // The problems a switch of view leaves shown: the value's own, so an edit that does not check stays blocked.
  const keepProblems = (checked: readonly (readonly [string, string])[]) => setLocal(checked.length > 0 ? new Map(checked) : undefined);

  const read = (): JsonRecord | undefined => {
    if (mode === "form" && field !== undefined) {
      const result = formValue(field, draft);
      if (!result.ok) { setLocal(new Map(result.problems.map((problem) => [problem.path, problem.message]))); return undefined; }
    } else if (current === undefined) { refuse(notObject); return undefined; }
    setLocal(undefined);
    return current;
  };
  // A switch carries the edit as it stands, also one that does not check, and keeps its problems (and so Approve's block).
  const switchMode = () => {
    if (mode === "form") {
      const next = JSON.stringify(current ?? (field === undefined ? original : editedDraftValue(field, draft)), null, 2);
      setText(next);
      setMode("raw");
      keepProblems(rawProblems(next));
    } else if (field !== undefined && current !== undefined) {
      const next = draftHolding(field, current as Json);
      if (next === undefined) { refuse(`The form cannot show ${noun === "input" ? "this input" : "these arguments"}; keep editing the JSON.`); return; }
      setDraftState(next);
      setMode("form");
      keepProblems(problemsOf(next));
    }
  };
  const rawId = `${noun}-${id}`;
  const editor = (
    <>
      {field !== undefined && (
        <button type="button" className="link-button" data-testid={`${testId}-mode`} onClick={switchMode}>{mode === "form" ? "Raw JSON" : "Form"}</button>
      )}
      {mode === "form" && field !== undefined
        ? <SchemaForm idScope={scope} field={field} draft={draft} problems={shown} readOnly={busy}
          onChange={(path, next) => { const value = setDraft(draft, path, next); setDraftState(value); touch(path, problemsOf(value)); }} />
        : (
          <>
            <label htmlFor={rawId} className="field-label">{noun === "input" ? "Input" : "Arguments"} (JSON)</label>
            <textarea id={rawId} className="decision-raw json-field" rows={6} value={text} data-testid={`${testId}-raw`}
              onChange={(event) => { setText(event.target.value); touch("", rawProblems(event.target.value)); }} />
          </>
        )}
      {changed.length > 0 && (
        <p className="tool-edited" data-testid={`${testId}-edited`}>
          Edited:{" "}
          {changed.map((key, index) => (
            <span key={key}>{index > 0 ? ", " : ""}<code title={`Was: ${shortValue(original[key])}`} data-edited={key}>{key}</code></span>
          ))}
        </p>
      )}
      {shown.size > 0 && (mode === "raw" || field === undefined || shown.has("")) && (
        <ProblemList problems={shown} data-testid={`${testId}-problems`} />
      )}
    </>
  );
  return { mode, editor, changed, value: checks ? current : undefined, edited, blocked, read, refuse };
}

/** Problems as one alert list, each message once; `id` and `data-testid` are the caller's. */
export function ProblemList({ problems, ...named }: { readonly problems: ReadonlyMap<string, string>; readonly id?: string; readonly "data-testid": string }): ReactElement {
  return <ul className="answer-problems" role="alert" {...named}>{[...problems.values()].map((message) => <li key={message}>{message}</li>)}</ul>;
}
