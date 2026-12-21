import { redactFindings, scanSecretsAndPii } from "@omega/memory";
import type { JsonObject, JsonValue, RunOutput, ToolResult } from "@omega/core";
import stringWidth from "string-width";

import { safeTuiText } from "./tui/error-safety.js";
import { toolDisplayName } from "./tui/tool-format.js";

/**
 * the line `omega chat` prints when the runtime's secret screen (`redactToolResultSecrets`, on in chat) masked
 * a tool's result before the model read it, such as `1 secret masked in handbook.md before the model saw it
 * (github-token)`. The screen records `tool.result.redacted` with how many spans it replaced and which detectors named
 * them; nothing in the CLI read that event, so the masking looked like the model's own choice. The line holds counts,
 * a file name or tool name, and detector ids, and no value or piece of one.
 *
 * Also the line after a turn whose `remember` fact held masked spans the model copied from such a result:
 * `memory: stored with 1 secret masked (github-token)`.
 */

/** The widest the line is, in terminal columns. */
export const TOOL_SECRET_NOTICE_MAX_COLUMNS = 110;

/** The fields of a `tool.result.redacted` event the line reads (`screenModelBoundToolResult` in core's runtime). */
export interface ToolSecretRedaction {
  readonly redactions: number;
  readonly spans?: number;
  readonly detectors?: readonly string[];
  readonly fields?: number;
}

/** One trace event as the chat holds it (`InMemoryTraceSink.events`). */
export interface ToolSecretTraceEvent {
  readonly kind: string;
  readonly data: JsonObject;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function nonNegativeCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** A detector id as the line prints it: no `secret.` prefix, and only the id's own characters. */
function detectorLabel(id: string): string {
  return id.replace(/^secret\./, "").replace(/[^A-Za-z0-9._-]/g, "");
}

function columns(text: string): number {
  return stringWidth(text);
}

/** `text` cut to at most `max` columns, the cut marked with `…`. */
function cutToColumns(text: string, max: number): string {
  if (columns(text) <= max) return text;
  let out = "";
  let width = 0;
  for (const char of text) {
    const next = columns(char);
    if (width + next > max - 1) break;
    out += char;
    width += next;
  }
  return `${out}…`;
}

/**
 * The one line for a result the secret screen masked, at most {@link TOOL_SECRET_NOTICE_MAX_COLUMNS} columns, or
 * `undefined` when the event says nothing was masked. `target` is cut with `…` to fit; it is expected from
 * {@link toolSecretNoticeTarget}, which masks it first.
 */
export function formatToolSecretNotice(event: ToolSecretRedaction, target: string, maxColumns = TOOL_SECRET_NOTICE_MAX_COLUMNS): string | undefined {
  const redactions = nonNegativeCount(event.redactions);
  const fields = nonNegativeCount(event.fields);
  const spans = nonNegativeCount(event.spans);
  // An event without the detail counts each redaction as a secret; a leaf a marker of the injection screen took whole
  // (no secret marker left) counts as one too.
  const secrets = event.spans === undefined && event.fields === undefined ? redactions : spans > 0 ? spans : Math.max(0, redactions - fields);
  if (secrets === 0 && fields === 0) return undefined;
  const counted = [
    ...(secrets > 0 ? [plural(secrets, "secret", "secrets")] : []),
    ...(fields > 0 ? [plural(fields, "secret-named field", "secret-named fields")] : [])
  ].join(" and ");
  const labels = [...new Set((event.detectors ?? []).filter((id): id is string => typeof id === "string").map(detectorLabel))].filter((label) => label.length > 0);
  const suffix = ` before the model saw it${labels.length > 0 ? ` (${labels.join(", ")})` : ""}`;
  const prefix = `${counted} masked in `;
  const room = maxColumns - columns(prefix) - columns(suffix);
  const line = `${prefix}${cutToColumns(target, Math.max(1, room))}${suffix}`;
  return cutToColumns(line, maxColumns);
}

/** `text` with every secret-shaped span replaced, as core's secret screen replaces it (`redactSecretSpans`). */
function redactSecretSpans(text: string): string {
  const findings = scanSecretsAndPii(text).filter((finding) => finding.class === "secret");
  return findings.length === 0 ? text : redactFindings(text, findings);
}

/**
 * Where the line says the secret was: the basename of the call's `path` argument when it has one, else the tool's
 * display name (`file_read` reads `Read`). The model wrote the arguments, so the name passes the secret span pass and
 * the TUI's text screen (`safeTuiText`) before it prints, on one line.
 */
export function toolSecretNoticeTarget(toolName: string, args: unknown): string {
  const raw = args !== null && typeof args === "object" && !Array.isArray(args) && Object.hasOwn(args, "path") ? (args as { readonly path?: unknown }).path : undefined;
  if (typeof raw !== "string") return toolDisplayName(toolName);
  // The whole path is screened before it is cut: a detector that reads a label (`password=`) or a value with a `/` in
  // it matches only on the whole text.
  const screened = safeTuiText(redactSecretSpans(raw)).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
  const basename = screened.split(/[\\/]+/).map((part) => part.replace(/\s+/g, " ").trim()).filter((part) => part.length > 0).at(-1);
  return basename === undefined ? toolDisplayName(toolName) : basename;
}

/**
 * The `tool.result.redacted` event the result screen recorded for call `callId`: the last one recorded after that
 * call's latest `tool.finished` or `tool.replayed` event. The screen of edited arguments records its event before
 * `tool.finished`, so it is not read; a replay screens the same content again, so events are not summed. `undefined`
 * when the screen masked nothing in the result.
 */
export function pickToolResultRedaction(events: readonly ToolSecretTraceEvent[], callId: string): ToolSecretRedaction | undefined {
  let picked: JsonObject | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.data?.callId !== callId) continue;
    if (event.kind === "tool.finished" || event.kind === "tool.replayed") {
      return picked === undefined ? undefined : asRedaction(picked);
    }
    if (event.kind === "tool.result.redacted" && picked === undefined) picked = event.data;
  }
  return undefined;
}

function asRedaction(data: JsonObject): ToolSecretRedaction {
  const detectors = Array.isArray(data.detectors) ? data.detectors.filter((id): id is string => typeof id === "string") : undefined;
  return {
    redactions: nonNegativeCount(data.redactions),
    ...(data.spans !== undefined ? { spans: nonNegativeCount(data.spans) } : {}),
    ...(detectors !== undefined ? { detectors } : {}),
    ...(data.fields !== undefined ? { fields: nonNegativeCount(data.fields) } : {})
  };
}

/**
 * The line for one tool result, from the run's trace: `undefined` when the result screen masked nothing, and for a
 * reviewer's answer (`metadata.reviewerResponded`), which is not tool output.
 */
export function toolSecretNotice(result: ToolResult, args: unknown, events: readonly ToolSecretTraceEvent[], maxColumns = TOOL_SECRET_NOTICE_MAX_COLUMNS): string | undefined {
  const metadata = result.metadata;
  if (metadata !== undefined && metadata !== null && Object.hasOwn(metadata, "reviewerResponded") && metadata.reviewerResponded === true) return undefined;
  if (result.id === undefined) return undefined;
  const redaction = pickToolResultRedaction(events, result.id);
  return redaction === undefined ? undefined : formatToolSecretNotice(redaction, toolSecretNoticeTarget(result.name, args), maxColumns);
}

/** The results whose line the chat printed, so a result prints it once. */
const NOTICED = new WeakSet<ToolResult>();

/** {@link toolSecretNotice}, once per result: `undefined` for a result whose line was taken before. */
export function takeToolSecretNotice(result: ToolResult, args: unknown, events: readonly ToolSecretTraceEvent[]): string | undefined {
  if (NOTICED.has(result)) return undefined;
  const notice = toolSecretNotice(result, args, events);
  if (notice !== undefined) NOTICED.add(result);
  return notice;
}

/**
 * Line mode's lines for a turn (`turn-output.ts`): one per tool result the screen masked, in the run's order, each at
 * most {@link TOOL_SECRET_NOTICE_MAX_COLUMNS} columns with its `indent`. None without the turn's trace events.
 */
export function toolSecretNoticeLines(run: Pick<RunOutput, "toolResults" | "messages">, events: readonly ToolSecretTraceEvent[], indent = 0): string[] {
  if (events.length === 0) return [];
  return run.toolResults.flatMap((result) => {
    const notice = toolSecretNotice(result, toolCallArguments(run.messages, result.id), events, TOOL_SECRET_NOTICE_MAX_COLUMNS - indent);
    return notice === undefined ? [] : [notice];
  });
}

/** The arguments of call `callId` as the model sent them, read from a run's assistant messages. */
export function toolCallArguments(messages: readonly unknown[], callId: string | undefined): JsonValue | undefined {
  if (callId === undefined) return undefined;
  for (const message of messages) {
    const calls = message !== null && typeof message === "object" ? (message as { readonly toolCalls?: unknown }).toolCalls : undefined;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (call !== null && typeof call === "object" && (call as { readonly id?: unknown }).id === callId) {
        return (call as { readonly arguments?: JsonValue }).arguments;
      }
    }
  }
  return undefined;
}

/** A secret marker the screen writes (`[REDACTED:secret.github-token]`); personal-data markers are not secrets. */
const SECRET_MARKER = /\[REDACTED:(secret\.[A-Za-z0-9._-]+)\]/g;

/**
 * What the chat's `remember` tool adds to its result when the fact, as the model sent it, holds secret markers (the
 * model copied a span the screen masked): how many, and the detector ids, each once in the order first found.
 * `undefined` for a fact with no marker. Read from the input, not the stored record: a store whose gate lets secrets
 * through writes the same marker over a raw token, and the masked-write line reports that.
 */
export function rememberSecretsMasked(fact: string): { readonly count: number; readonly detectors: readonly string[] } | undefined {
  const ids = [...fact.matchAll(SECRET_MARKER)].map((match) => match[1]!);
  return ids.length === 0 ? undefined : { count: ids.length, detectors: [...new Set(ids)] };
}

/** The `secretsMasked` field the `remember` result adds for `fact` ({@link rememberSecretsMasked}), or nothing. */
export function rememberToolSecretsField(fact: string): JsonObject {
  const masked = rememberSecretsMasked(fact);
  return masked === undefined ? {} : { secretsMasked: { count: masked.count, detectors: [...masked.detectors] } };
}

/** The name of the chat's own `remember` tool (`createChatMemoryTools`). */
const CHAT_REMEMBER_TOOL = "remember";

/**
 * One line after a turn whose `remember` results report `secretsMasked`: `memory: stored with 1 secret masked
 * (github-token)`, the counts summed over the turn's remember calls. `undefined` when none does.
 */
export function formatRememberSecretsNotice(toolResults: readonly ToolResult[]): string | undefined {
  let count = 0;
  const detectors: string[] = [];
  for (const result of toolResults) {
    if (result.name !== CHAT_REMEMBER_TOOL || result.ok === false) continue;
    const content = result.content;
    if (content === null || typeof content !== "object" || Array.isArray(content)) continue;
    const masked = (content as { readonly secretsMasked?: unknown }).secretsMasked;
    if (masked === null || typeof masked !== "object" || Array.isArray(masked)) continue;
    const { count: n, detectors: ids } = masked as { readonly count?: unknown; readonly detectors?: unknown };
    const added = nonNegativeCount(n);
    if (added === 0) continue;
    count += added;
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string" && !detectors.includes(id)) detectors.push(id);
  }
  if (count === 0) return undefined;
  const labels = detectors.map(detectorLabel).filter((label) => label.length > 0);
  return `memory: stored with ${plural(count, "secret", "secrets")} masked${labels.length > 0 ? ` (${labels.join(", ")})` : ""}`;
}
