/**
 * W2-17 — worked-for separators + exit stats (task-loop G11 slice). Pure text logic (no Ink, no
 * React, no IO) so every threshold + copy decision is unit-verifiable in isolation.
 *
 * Two truths this module renders, both cited from data the session ALREADY has (no fabrication):
 *  1. A settled *long* (or multi-agent) turn prints a closing separator that summarises the work —
 *     `─ worked 2m 03s · 4 tools · 2 agents · /verbose for the receipt ─`. The live controller emits
 *     it at the settle site; `/verbose` reveals the full workflow receipt panel, so the hint is TRUE.
 *  2. On quit, the exit epilogue prints the session's tokens / cost / files-touched before the resume
 *     recipe. Cost is shown ONLY when the run was actually priced (keeps the honest-meters discipline),
 *     and on a managed session it is labelled as the internal-rate meter rather than the invoice;
 *     files-touched is derived from the durable diff evidence the edit tools emit (never from a diff
 *     some other tool merely printed — see `writerCardDiffs`).
 */

import { BILL_LEDGER_COMMAND, INTERNAL_RATE_SUFFIX } from "../../spend-labels.js";

/** What a settled turn worked for — the metrics the separator cites. */
export interface WorkedTurnMetrics {
  /** Wall-clock the turn ran, in ms. */
  readonly elapsedMs: number;
  /** Tool calls this turn made (main-turn calls + society member tool results). */
  readonly tools: number;
  /** Society agents this turn ran (0 for a plain single-agent turn). */
  readonly agents: number;
  /** The pointer that opens a script run this turn made (`Inspect: /scripts inspect <runId>`), shown beside the receipt hint. */
  readonly inspectPointer?: string;
}

export interface WorkedSeparatorOptions {
  /**
   * A turn shorter than this — and with no society agents — prints NO separator (quick turns you
   * never waited on stay quiet). Default 10s, matching the "meaningful turn" bar the completion
   * notification policy uses.
   */
  readonly minMs?: number;
}

/** The default wall-clock bar above which a turn is "long" enough to warrant a closing separator. */
export const WORKED_SEPARATOR_MIN_MS = 10_000;

/** The receipt pointer every separator carries — `/verbose` unfolds the workflow receipt panel. */
export const VERBOSE_RECEIPT_HINT = "/verbose for the receipt";

/**
 * Compact `Hh MMm SSs` / `Mm SSs` / `Ss` duration. Seconds are zero-padded once a larger unit is
 * present (`2m 03s`), bare otherwise (`45s`). Negative/NaN clamp to `0s`.
 */
export function formatTurnDuration(ms: number): string {
  const totalSec = Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : 0;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${m}m ${pad(s)}s`;
  return `${s}s`;
}

/**
 * The worked-for separator for a settled turn, or `undefined` when the turn doesn't qualify (short
 * AND single-agent). Tool/agent segments appear only when non-zero and are singular/plural-correct;
 * the `/verbose` receipt hint is always the tail segment.
 */
export function formatWorkedSeparator(
  metrics: WorkedTurnMetrics,
  options?: WorkedSeparatorOptions,
): string | undefined {
  const minMs = options?.minMs ?? WORKED_SEPARATOR_MIN_MS;
  const elapsedMs = Number.isFinite(metrics.elapsedMs) ? Math.max(0, metrics.elapsedMs) : 0;
  const tools = Math.max(0, Math.trunc(metrics.tools));
  const agents = Math.max(0, Math.trunc(metrics.agents));
  // A society run (agents >= 1) is always substantial enough to close out; otherwise gate on wall-clock.
  const qualifies = elapsedMs >= minMs || agents >= 1;
  if (!qualifies) return undefined;
  const segments: string[] = [`worked ${formatTurnDuration(elapsedMs)}`];
  if (tools > 0) segments.push(`${tools} tool${tools === 1 ? "" : "s"}`);
  if (agents > 0) segments.push(`${agents} agent${agents === 1 ? "" : "s"}`);
  if (metrics.inspectPointer !== undefined && metrics.inspectPointer.length > 0) segments.push(metrics.inspectPointer);
  segments.push(VERBOSE_RECEIPT_HINT);
  return `─ ${segments.join(" · ")} ─`;
}

/** The small structural slice of a settled tool result needed for a tool-only answer summary. */
export interface ToolOnlyTurnResultLike {
  readonly name: string;
  readonly ok: boolean;
}

const TOOL_ONLY_WRITER_NAMES = new Set(["edit_file", "file_write", "file_delete", "file_move"]);
const TOOL_ONLY_COMMAND_RE = /(?:^|_)(?:terminal_exec|bash|shell|exec|run|sh)$/u;
const TOOL_ONLY_READ_RE = /(?:^|_)(?:file_read|read_file|file_list|find_files|find|glob)$/u;

function toolOnlyBaseName(name: string): string {
  const laneStripped = name.trim().toLowerCase().replace(/^(?:society|elastic):/u, "");
  return laneStripped.includes("__") ? (laneStripped.split("__").at(-1) ?? laneStripped) : laneStripped;
}

function toolOnlyCount(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

/**
 * A concise assistant answer for a successful turn whose provider returned no final text. It only
 * counts settled successful tool results; the controller separately proves that at least one of
 * those results represents real progress before using this text as a terminal answer.
 */
export function formatToolOnlyTurnSummary(results: readonly ToolOnlyTurnResultLike[]): string | undefined {
  const successful = results.filter((result) => result.ok);
  if (successful.length === 0) return undefined;
  const edited = successful.filter((result) => TOOL_ONLY_WRITER_NAMES.has(toolOnlyBaseName(result.name))).length;
  const commands = successful.filter((result) => TOOL_ONLY_COMMAND_RE.test(toolOnlyBaseName(result.name))).length;
  const read = successful.filter((result) => TOOL_ONLY_READ_RE.test(toolOnlyBaseName(result.name))).length;
  const categorized = edited + commands + read;
  const segments: string[] = [];
  if (edited > 0) segments.push(`edited ${toolOnlyCount(edited, "file")}`);
  if (commands > 0) segments.push(`ran ${toolOnlyCount(commands, "command")}`);
  if (read > 0) segments.push(`read ${toolOnlyCount(read, "file")}`);
  const other = successful.length - categorized;
  if (other > 0 || segments.length === 0) segments.push(`completed ${toolOnlyCount(other > 0 ? other : successful.length, "tool")}`);
  const [first, ...rest] = segments;
  return `${first![0]!.toUpperCase()}${first!.slice(1)}${rest.length > 0 ? `, ${rest.join(", ")}` : ""}.`;
}

/** What the exit epilogue summarises about the whole session. */
export interface ExitStatsInput {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  /** Only when the run was actually metered do we claim a dollar figure (honest-meters discipline). */
  readonly costPriced: boolean;
  /**
   * True for a managed session, whose cost figure is the server's meter at Omega's INTERNAL rate —
   * not the invoice, which settles in `omega account usage` and is $0 on an included/BYO plan. The
   * dollars get qualified when set; a local session bills through no Omega ledger and stays bare.
   */
  readonly internalRateMeter?: boolean;
  /** Distinct files the turns edited (from the durable diff evidence). */
  readonly filesTouched: number;
}

/** `842` · `12.3k` · `1.2M` — compact human token counts (one decimal below 100 of a unit). */
export function formatTokenCount(n: number): string {
  const v = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
  if (v < 1000) return `${v}`;
  if (v < 1_000_000) {
    const k = v / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`;
  }
  const mm = v / 1_000_000;
  return `${mm >= 100 ? Math.round(mm) : mm.toFixed(1)}M`;
}

/** `$0.0421` for sub-dollar spend, `$12.34` at/above a dollar. Never negative. */
export function formatCostUsd(usd: number): string {
  const v = Number.isFinite(usd) ? Math.max(0, usd) : 0;
  return v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(4)}`;
}

/**
 * The one-line exit stats — `─ 18.2k tokens · $0.0421 · 3 files touched ─` — or `undefined` when
 * there is nothing worth stating (no tokens, no cost, no edits). Each segment is included only when
 * it carries real signal, so the line never fabricates a zero.
 */
export function formatExitStats(input: ExitStatsInput): string | undefined {
  const inTok = Number.isFinite(input.inputTokens) ? Math.max(0, Math.trunc(input.inputTokens)) : 0;
  const outTok = Number.isFinite(input.outputTokens) ? Math.max(0, Math.trunc(input.outputTokens)) : 0;
  const tokens = inTok + outTok;
  const files = Math.max(0, Math.trunc(input.filesTouched));
  const segments: string[] = [];
  if (tokens > 0) segments.push(`${formatTokenCount(tokens)} tokens`);
  if (input.costPriced && input.costUsd > 0) {
    segments.push(
      input.internalRateMeter === true
        ? `${formatCostUsd(input.costUsd)} ${INTERNAL_RATE_SUFFIX} (bill: \`${BILL_LEDGER_COMMAND}\`)`
        : formatCostUsd(input.costUsd)
    );
  }
  if (files > 0) segments.push(`${files} file${files === 1 ? "" : "s"} touched`);
  if (segments.length === 0) return undefined;
  return `─ ${segments.join(" · ")} ─`;
}

/** The b-side path of a `diff --git a/… b/…` header, or `undefined`. */
function gitHeaderBPath(line: string): string | undefined {
  // Capture everything after the last ` b/` on the header line (git quotes/space-paths are rare;
  // this handles the common case and dedup absorbs the a/b restatement).
  const match = / b\/(.+)$/.exec(line);
  const path = match?.[1]?.trim();
  return path !== undefined && path.length > 0 ? path : undefined;
}

/** The path from a unified `+++ ` header (skips `/dev/null` deletions + trailing timestamps). */
function plusHeaderPath(line: string): string | undefined {
  let rest = line.slice(4).split("\t")[0]?.trim() ?? "";
  if (rest.startsWith("b/")) rest = rest.slice(2);
  if (rest.length === 0 || rest === "/dev/null") return undefined;
  return rest;
}

/**
 * The DISTINCT file paths a set of unified-diff strings touched — the exit "N files touched" stat.
 * Prefers the `diff --git a/… b/…` header, falling back to the `+++ ` header. Pure and total: plain
 * (non-diff) text yields no paths, so scanning arbitrary tool outputs never false-positives.
 */
export function filesTouchedInDiffs(diffs: readonly string[]): string[] {
  const files = new Set<string>();
  for (const diff of diffs) {
    if (typeof diff !== "string" || diff.length === 0) continue;
    for (const raw of diff.split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (line.startsWith("diff --git ")) {
        const p = gitHeaderBPath(line);
        if (p !== undefined) files.add(p);
      } else if (line.startsWith("+++ ")) {
        const p = plusHeaderPath(line);
        if (p !== undefined) files.add(p);
      }
    }
  }
  return [...files];
}

/** Convenience for the caller: the count of distinct files across the given diff strings. */
export function countFilesTouched(diffs: readonly string[]): number {
  return filesTouchedInDiffs(diffs).length;
}

/** The part of a transcript message a files-touched count reads. */
export interface ToolCardMessageLike {
  readonly role: string;
  readonly tool?: { readonly name?: string; readonly output?: string };
}

/**
 * The card outputs a files-touched count may read: only tool cards whose TOOL wrote files (`isWriter`).
 * A diff in a card is not evidence of a write (GATE-CT-013). Reading every card's output let a shell
 * running `git diff` in a read-only session end it with "N files touched", and let that shell diff raise
 * the first-touch baseline above the writer-only settle count, silencing the `/undo` hint on the turn
 * that really did edit files (F28 follow-up).
 */
export function writerCardDiffs(
  messages: readonly ToolCardMessageLike[],
  isWriter: (tool: { readonly name?: string }) => boolean,
): string[] {
  return messages.flatMap((m) => (m.role === "tool" && m.tool?.output !== undefined && isWriter(m.tool) ? [m.tool.output] : []));
}
