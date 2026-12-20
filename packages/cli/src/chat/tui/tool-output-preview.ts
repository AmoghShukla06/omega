/**
 * tool-output-preview — the ONE place a settled `ToolResult` becomes what the transcript shows.
 *
 * Extracted from live-controller so the rule has a testable seam and exactly one owner. It produces
 * TWO strings per tool result:
 *
 *   - `output` — the card BODY: human-readable prose, always. Never Omega's own wire envelope.
 *   - `raw`    — the untouched pretty receipt, kept for `/verbose` so evidence is hidden, never destroyed.
 *
 * ORDER OF OPERATIONS matters and is the whole point of this module. The previous implementation
 * pretty-printed the structured content and then BYTE-SLICED it at 4000 chars. Every downstream
 * presenter recovered structure with `JSON.parse`, so the slice made all of them throw and bail —
 * a `memory_status` receipt (8.4 KB pretty) rendered as a wall of raw JSON. Summarising happens on the
 * STRUCTURED VALUE here, before any cap, so a cap can never break a parser again.
 */

import { formatTuiToolNotRun } from "./turn-error-copy.js";
import type { JsonObject, ToolResult } from "@omega/core";
import { ownField } from "../../own-fields.js";
import { NO_INTERACTIVE_CHANNEL_REFUSAL } from "../approval-decline-copy.js"; import { toolAllowlistRefusal } from "../tool-allowlist-refusal.js";
import { safeTuiDetailText, safeTuiError, safeTuiText } from "./error-safety.js";
import { toolResultBody, toolCardBody, isOmegaWireEnvelope } from "./tool-card-body.js";
import { taskTreeResultPresentation } from "./task-tree-result-presentation.js";

/** Bound the retained human-readable source. The compact card applies its own 4,000-character fold. */
const OUTPUT_MAX_CHARS = 64_000;
/** Keep the live card small; callers persist anything larger so the pager can reveal it later. */
const CARD_MAX_CHARS = 16_384;
/**
 * Cap for the `/verbose` receipt. Deliberately far above a realistic status receipt (~8.4 KB pretty for
 * `memory_status`) so the raw evidence stays PARSEABLE for the verbose/status-board presenters.
 */
const RAW_MAX_CHARS = 64_000;

export interface ToolOutputPreview {
  /** The card body — human-readable, never a raw JSON envelope. */
  readonly output: string;
  /** The full pretty receipt for `/verbose`. Absent when `output` already IS the raw text. */
  readonly raw?: string;
  /** Complete human-readable body for the session artifact when the card cap would hide it. */
  readonly fullOutput?: string;
}

function cap(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}\n…(truncated)` : value;
}

function fullOutput(value: string): string | undefined {
  return value.length > CARD_MAX_CHARS ? value : undefined;
}

function cappedBody(value: string): { readonly output: string; readonly fullOutput?: string } {
  const safe = safeTuiText(value);
  const complete = fullOutput(safe);
  return { output: cap(safe, OUTPUT_MAX_CHARS), ...(complete !== undefined ? { fullOutput: complete } : {}) };
}

/** A unified-diff string an edit tool stashed in `result.content.evidence.diff` (UI-G5), if present. */
export function evidenceDiff(content: unknown): string | undefined {
  if (typeof content !== "object" || content === null) { return undefined; }
  const ev = (content as { evidence?: unknown }).evidence;
  if (typeof ev !== "object" || ev === null) { return undefined; }
  const diff = (ev as { diff?: unknown }).diff;
  return typeof diff === "string" && diff.length > 0 ? diff : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The tool result's presentation for the card (ST2c): error when failed, else a human summary of its
 * content, plus the raw receipt for `/verbose`.
 *
 * An edit tool's unified diff (evidence.diff) is preferred and passed through VERBATIM so the card
 * renders a clean diff (UI-G5/ST12) and `filesTouchedInDiffs` can still read `tool.output` as a diff.
 */
export function previewToolResult(result: ToolResult, summary?: string): ToolOutputPreview {
  if (result.ok === false && result.metadata?.toolWithdrawn === true && result.error === "tool withdrawn") {
    return { output: `Tool ${safeTuiText(result.name)}: tool withdrawn. Check /mcp or /tools before retrying.` };
  }
  if (result.ok === false && typeof result.error === "string" && result.error.length > 0) {
    // Core uses runtimeToolDenied for both deniedTools and allowlist exclusions. The reason distinguishes them.
    if (result.metadata != null && ownField(result.metadata, "runtimeToolDenied") === true && result.error.endsWith(" (not in its runtime tool allowlist).")) {
      const notInSession = toolAllowlistRefusal(result.name, result.error);
      const name = safeTuiDetailText(result.name), detail = safeTuiDetailText(result.error);
      return { output: [
        `Tool ${name} was not allowed in this run — the runtime tool allowlist excluded it.${notInSession === undefined ? "" : ` [${notInSession.code}]`} [TUI-TOOL-008]`,
        notInSession === undefined ? detail : `${notInSession.cause} (${detail})`,
        notInSession !== undefined && result.name === "load_skill" ? `Next: ${notInSession.next}` : `Type /tools to see the session's tool inventory, then ask for the task using a tool this run permits.${notInSession === undefined ? "" : ` Next: ${notInSession.next}`}`
      ].join("\n") };
    }
    // The CAUSE is in hand and must be rendered. Dropping it left every failed tool reading
    // "Tool X couldn't complete. [TUI-TOOL-001] Check the connection and configuration, then retry." — the
    // same eleven words whether the selector was wrong, the site served a CAPTCHA, or the browser had died.
    // The model already receives `result.error` verbatim on the tool result, so withholding it from the
    // transcript only blinded the operator and every offline analysis of a run. `safeTuiError` applies the
    // same redaction + one-line cap to the cause that this module applies to all other external text.
    // GATE-CT-009 — a decline and a skip are not failures; they get their own card and their own
    // next step. Everything else keeps the failure card byte-identical.
    const notRun = formatTuiToolNotRun(result.name, result.error, result.content);
    if (notRun !== undefined) {
      return { output: notRun };
    }
    if (result.error.startsWith(NO_INTERACTIVE_CHANNEL_REFUSAL) && isJsonObject(result.content) && ownField(result.content, "approval") === "rejected") {
      return { output: safeTuiText(result.error) };
    }
    return { output: safeTuiError("TUI-TOOL-001", `Tool ${result.name}`, result.error) };
  }
  const content = result.content;
  if (content === undefined || content === null) { return { output: "" }; }
  const diff = evidenceDiff(content);
  if (diff !== undefined) {
    return cappedBody(diff);
  }
  if (typeof content === "string") {
    // A STRING that is actually an Omega envelope (managed lane, some adapters) used to be capped
    // first. The 4000-char slice broke JSON.parse in every presenter and dumped the wall. Reduce
    // the VALUE before any cap; a markerless JSON DOCUMENT stays verbatim (toolCardBody).
    const trimmed = content.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const asCard = toolCardBody(content, summary);
        if (asCard.condensed || isOmegaWireEnvelope(content)) {
          // Named presenters (memory_status board, stdout, …) live on toolResultBody. Using the
          // string-card outline here turned a managed-lane status receipt into `ok: true\nprotocol:`.
          const taskTree = taskTreeResultPresentation(result.name, parsed, result.ok !== false);
          const body = taskTree?.detail ?? toolResultBody(result.name, parsed, summary).text;
          const raw = cap(safeTuiText(content), RAW_MAX_CHARS);
          const bodyText = safeTuiText(body);
          const shown = bodyText.length > 0 ? bodyText : safeTuiText(content);
          const complete = fullOutput(shown);
          return {
            output: cap(shown, OUTPUT_MAX_CHARS),
            raw,
            ...(complete !== undefined ? { fullOutput: complete } : {})
          };
        }
      } catch {
        // Invalid JSON — fall through to the plain-string cap.
      }
    }
    return cappedBody(content);
  }
  // STRUCTURED content: summarise the VALUE (no cap in play), then cap the prose.
  const taskTree = taskTreeResultPresentation(result.name, content, result.ok !== false);
  const body = taskTree?.detail ?? toolResultBody(result.name, content, summary).text;
  const rawPretty = (() => {
    try { return JSON.stringify(content, null, 2) ?? String(content); } catch { return String(content); }
  })();
  const raw = cap(safeTuiText(rawPretty), RAW_MAX_CHARS);
  const bodyText = safeTuiText(body);
  const shown = bodyText.length > 0 ? bodyText : safeTuiText(rawPretty);
  const complete = fullOutput(shown);
  // Never emit an empty body when a receipt exists — the raw stays reachable through `/verbose`.
  return {
    output: cap(shown, OUTPUT_MAX_CHARS),
    raw,
    ...(complete !== undefined ? { fullOutput: complete } : {})
  };
}

/** Back-compatible single-string preview (the card body only). */
export function previewToolOutput(result: ToolResult, summary?: string): string {
  return previewToolResult(result, summary).output;
}

/** Exposed for the status-board presenter: is this receipt still parseable structure? */
export function parseReceipt(raw: string): JsonObject | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) { return undefined; }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
