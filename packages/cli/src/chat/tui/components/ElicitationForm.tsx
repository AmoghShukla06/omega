import { Box, Text, useInput } from "ink";
import { useMemo, useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import {
  validateElicitationValues,
  type ElicitationField,
  type ElicitationRawValues,
  type ElicitationRequest,
  type ElicitationValidationError
} from "../../elicitation.js";

/**
 * W3-02 — the native Ink form an MCP server's `elicitation/create` request renders as. Reuses the
 * ApprovalOverlay grammar (double border, warn accent, panel fill, dim key hints) so an elicitation
 * feels like the same governed prompt: it does NOT fork that overlay, it mirrors its shape.
 *
 * The same request is also queued durably (see `elicitation.ts`), so answering here and answering
 * out-of-band via `omega permissions` are two doors to one record. Enter submits (validated); Esc
 * or Ctrl-C cancels (server gets `cancel`); Ctrl-D declines (explicit `no`). Field values never
 * leave the screen for the queue file.
 *
 * The form opens DISARMED. It replaces the composer asynchronously — whenever the server asks — so
 * the keys arriving first are usually the end of a sentence the user was typing. Unarmed, printable
 * text goes back to the composer draft, Enter is refused with a visible line, and the first Tab /
 * arrow gives the form the keys without moving anything (the consent-gesture rule the approval and
 * trust prompts already follow). Esc, Ctrl-C and Ctrl-D are explicit and work at once.
 */

interface FormKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
  readonly tab?: boolean;
  readonly shift?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type ElicitationFormAction =
  | { readonly kind: "moveField"; readonly delta: -1 | 1 }
  | { readonly kind: "append"; readonly ch: string }
  | { readonly kind: "backspace" }
  | { readonly kind: "toggleBool" }
  | { readonly kind: "cycleEnum"; readonly delta: -1 | 1 }
  | { readonly kind: "submit" }
  | { readonly kind: "decline" }
  | { readonly kind: "cancel" }
  /** Disarmed only: the first navigation key gives the form the keys and moves nothing. */
  | { readonly kind: "arm" }
  /** Disarmed only: Enter answers nothing; the form says why. */
  | { readonly kind: "refuse" }
  /** Disarmed only: the user is still writing their message — hand the text back to the draft. */
  | { readonly kind: "stray"; readonly text: string }
  | { readonly kind: "noop" };

/** Text may enter a string field when it holds no control byte (Ink delivers a paste as one chunk);
 *  number fields restrict to numeric runs so a stray letter can't land in a number. */
const TEXT_RUN = /^[^\x00-\x1f\x7f]+$/;
const NUMERIC_RUN = /^[0-9.\-]+$/;

/**
 * Pure key dispatch — exported so the keystroke matrix is testable without Ink/stdin. `activeKind`
 * is the highlighted field's kind (undefined ⇒ a zero-field confirm, where only submit/decline/cancel
 * act). Priority: global keys (Esc/Ctrl-D/Enter/field-move) first, then per-kind editing.
 */
export function elicitationFormAction(
  ch: string,
  key: FormKey,
  activeKind: ElicitationField["kind"] | undefined,
  armed = true,
): ElicitationFormAction {
  if (key.escape || (key.ctrl && ch === "c")) return { kind: "cancel" };
  if (key.ctrl && ch.toLowerCase() === "d") return { kind: "decline" };
  if (!armed) {
    if (key.return) return { kind: "refuse" };
    if (key.upArrow || key.downArrow || key.tab || key.leftArrow || key.rightArrow) return { kind: "arm" };
    if (key.ctrl || key.meta) return { kind: "noop" };
    const spoken = sanitizeStrayPromptText(ch);
    return spoken !== undefined ? { kind: "stray", text: spoken } : { kind: "noop" };
  }
  if (key.return) return { kind: "submit" };
  if (key.upArrow || (key.tab && key.shift)) return { kind: "moveField", delta: -1 };
  if (key.downArrow || (key.tab && !key.shift)) return { kind: "moveField", delta: 1 };
  if (activeKind === "boolean") {
    if (ch === " " || key.leftArrow || key.rightArrow) return { kind: "toggleBool" };
    return { kind: "noop" };
  }
  if (activeKind === "enum") {
    if (key.leftArrow) return { kind: "cycleEnum", delta: -1 };
    if (key.rightArrow || ch === " ") return { kind: "cycleEnum", delta: 1 };
    return { kind: "noop" };
  }
  if (activeKind === undefined) return { kind: "noop" }; // zero-field confirm: nothing to type
  if (key.backspace || key.delete) return { kind: "backspace" };
  if (!key.ctrl && !key.meta && ch.length > 0) {
    // A paste arrives with its bracketed-paste markers as separate printable chunks and may carry
    // line breaks; neither belongs in a one-line field.
    const text = sanitizeStrayPromptText(ch)?.replace(/[\r\n\t]+/g, " ");
    const allowed = text !== undefined &&
      (activeKind === "number" || activeKind === "integer" ? NUMERIC_RUN.test(text) : TEXT_RUN.test(text));
    if (allowed) return { kind: "append", ch: text };
  }
  return { kind: "noop" };
}

/** Seed the editable value map from each field's schema default (booleans default false). */
export function initialElicitationValues(fields: readonly ElicitationField[]): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of fields) {
    if (field.kind === "boolean") {
      values[field.name] = field.default === true;
    } else if (field.default !== undefined) {
      values[field.name] = String(field.default);
    } else {
      values[field.name] = "";
    }
  }
  return values;
}

/** Cycle an enum field's current value to the next/previous option (wraps); empty → first/last. */
export function cycleEnumValue(field: ElicitationField, current: string, delta: -1 | 1): string {
  const options = field.options ?? [];
  if (options.length === 0) return current;
  const found = options.findIndex((option) => option.value === current);
  if (found === -1) {
    return (delta === 1 ? options[0]! : options[options.length - 1]!).value;
  }
  const next = (found + delta + options.length) % options.length;
  return options[next]!.value;
}

export interface ElicitationFormProps extends WithTheme {
  readonly request: ElicitationRequest;
  readonly onSubmit: (content: Readonly<Record<string, string | number | boolean>>) => void;
  readonly onDecline: () => void;
  readonly onCancel: () => void;
  /** Text typed before the form had the keys — handed back to the composer draft. */
  readonly onStrayInput?: (text: string) => void;
  /** Further elicitations queued behind this one (shown so none is a surprise). */
  readonly waitingCount?: number;
  readonly columns?: number;
}

function wrap(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest.length > width) {
    out.push(rest.slice(0, width));
    rest = rest.slice(width);
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

function displayValue(field: ElicitationField, value: string | boolean): string {
  if (field.kind === "boolean") return value === true ? "[x] yes" : "[ ] no";
  const str = typeof value === "string" ? value : String(value);
  if (field.kind === "enum") {
    const label = field.options?.find((option) => option.value === str)?.label ?? str;
    return str.length > 0 ? `‹ ${printableName(label)} ›` : "‹ choose ›";
  }
  return str.length > 0 ? printableLine(str) : "(empty)";
}

/** The MCP elicitation form. Thin shell: all keystroke/validation logic is the pure exports above. */
export function ElicitationForm({ theme, request, onSubmit, onDecline, onCancel, onStrayInput, waitingCount = 0, columns = 80 }: ElicitationFormProps) {
  const { fields, serverName, message } = request;
  const [values, setValues] = useState<Record<string, string | boolean>>(() => initialElicitationValues(fields));
  const [active, setActive] = useState(0);
  const [errors, setErrors] = useState<readonly ElicitationValidationError[]>([]);
  // A ref, not state: an arming Tab and the Enter right behind it can land inside one commit.
  const armedRef = useRef(false);
  const [armed, setArmed] = useState(false);
  const [refused, setRefused] = useState(false);

  const inner = Math.max(20, columns - 8);
  const messageLines = useMemo(() => message.split("\n").flatMap((l) => wrap(printableName(l), inner)), [message, inner]);
  const errorFor = (name: string): string | undefined => errors.find((error) => error.field === name)?.message;

  useInput((ch, key) => {
    const field = fields[active];
    const action = elicitationFormAction(ch, key, field?.kind, armedRef.current);
    switch (action.kind) {
      case "arm":
        armedRef.current = true;
        setArmed(true);
        setRefused(false);
        return;
      case "refuse":
        setRefused(true);
        return;
      case "stray":
        onStrayInput?.(action.text);
        return;
      case "cancel":
        onCancel();
        return;
      case "decline":
        onDecline();
        return;
      case "submit": {
        const validation = validateElicitationValues(fields, values as ElicitationRawValues);
        if (validation.ok) {
          onSubmit(validation.content);
        } else {
          setErrors(validation.errors);
        }
        return;
      }
      case "moveField":
        if (fields.length > 0) setActive((s) => Math.min(Math.max(0, s + action.delta), fields.length - 1));
        return;
      case "toggleBool":
        if (field !== undefined) setValues((v) => ({ ...v, [field.name]: !(v[field.name] === true) }));
        return;
      case "cycleEnum":
        if (field !== undefined) setValues((v) => ({ ...v, [field.name]: cycleEnumValue(field, String(v[field.name] ?? ""), action.delta) }));
        return;
      case "append":
        if (field !== undefined) setValues((v) => ({ ...v, [field.name]: `${typeof v[field.name] === "string" ? v[field.name] : ""}${action.ch}` }));
        return;
      case "backspace":
        if (field !== undefined) setValues((v) => ({ ...v, [field.name]: String(v[field.name] ?? "").slice(0, -1) }));
        return;
      default:
        return;
    }
  });

  return (
    <Box borderStyle="double" borderColor={theme.warn} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text>
        <Text bold color={theme.warn}>{`⚠ MCP server "${consentText(serverName, CONSENT_NAME_MAX)}" needs your input`}</Text>
        <Text color={theme.dim}>{" · queued · answerable via omega permissions"}</Text>
      </Text>
      {waitingCount > 0 ? <Text color={theme.dim}>{`${waitingCount} more waiting after this one`}</Text> : null}
      {!armed ? (
        <Text color={refused ? theme.warn : theme.muted}>
          {refused
            ? "you were typing, so Enter did not answer — press Tab to give this form the keys"
            : "press Tab to answer · anything you type now stays in your draft"}
        </Text>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        {messageLines.map((line, i) => (
          <Text key={i} color={theme.text}>{line.length > 0 ? line : " "}</Text>
        ))}
      </Box>

      {fields.length === 0 ? (
        <Box marginTop={1}>
          <Text color={theme.muted}>{armed ? "no fields — enter to allow · ctrl-d to decline" : "no fields — tab, then enter to allow · ctrl-d to decline"}</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {fields.map((field, i) => {
            const focused = i === active;
            const err = errorFor(field.name);
            return (
              <Box key={field.name} flexDirection="column">
                <Text>
                  <Text color={focused ? theme.warn : theme.muted}>{focused ? "› " : "  "}</Text>
                  <Text color={focused ? theme.text : theme.muted} bold={focused}>{consentText(field.title)}</Text>
                  <Text color={theme.dim}>{field.required ? " *" : ""}</Text>
                  <Text color={theme.dim}>{"  "}</Text>
                  <Text color={focused ? theme.accent : theme.muted}>{displayValue(field, values[field.name] ?? "")}</Text>
                  {focused && (field.kind === "string" || field.kind === "number" || field.kind === "integer") ? (
                    <Text color={theme.accent}>{"▍"}</Text>
                  ) : null}
                </Text>
                {focused && field.description !== undefined ? (
                  <Text color={theme.dim}>{`    ${printableName(field.description)}`}</Text>
                ) : null}
                {err !== undefined ? <Text color={theme.danger}>{`    ${printableName(err)}`}</Text> : null}
              </Box>
            );
          })}
        </Box>
      )}

      <Box marginTop={1} flexDirection="column">
        <Text color={theme.dim}>{"↑/↓ field · type to edit · ←/→ or space toggle · enter submit"}</Text>
        <Text color={theme.dim}>{"esc/ctrl-c cancel · ctrl-d decline · this exchange is recorded in the permission queue"}</Text>
      </Box>
    </Box>
  );
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { CONSENT_NAME_MAX, consentText } from "../../../consent-text.js";
import { printableLine, printableName } from "../../terminal-text-sanitizer.js";
