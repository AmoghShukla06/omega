import { memo } from "react";
import { Box, Text } from "ink";
import { summarizeToolProgressGroup } from "../tool-progress.js";
import type { TuiMessage, WithTheme } from "../types.js";
import { Markdown } from "./Markdown.js";
import { osc8Link, looksLikeDiff, summarizeDiff, diffFileStateLabel, prepareToolDiff, type DiffSummary, type DiffFileState, type DiffAnnotatedLine } from "../markdown-format.js";
import { toolDisplayName } from "../tool-format.js";
import { deriveTuiToolState, isRefusedLookup } from "../tool-result-status.js";
import { statusToolCardDetail } from "../../status-tool-card-summary.js";
import { toolCardBody, isOmegaWireEnvelope, formatToolOutput } from "../tool-card-body.js";
import { commandDiffTints, isFileChangeDiffTool } from "../tool-diff-evidence.js";
import { ReceiptBlock, TRANSCRIPT_BODY_INDENT } from "./ReceiptBlock.js";
import { sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import type { JsonObject } from "@omega/core";
import { ORCHESTRATION_NETWORK_DISABLED_MESSAGE, ORCHESTRATION_OUTCOME_TOOL_NAME } from "../../orchestration-script-outcome.js";
import { bidiVisualText } from "../bidi.js";

/** Speaker gutter: a left bar + space that prefixes each turn's name (`▌ you` / `▌ omega`). */
const GUTTER = "▌ ";
/** Body lines indent to sit under the speaker name (past the gutter bar + space). */
const BODY_INDENT = TRANSCRIPT_BODY_INDENT;
/** Inside the bordered tool CARD the border + paddingX already inset the body, so no extra indent. */
const OUTPUT_INDENT = 0;

/** Compact-only character fold; verbose and pager keep the bounded full source. */
function compactToolBody(text: string): string {
  return text.length > 4000 ? `${text.slice(0, 4000)}\n…(truncated)` : text;
}

/** Count hidden source lines before the compact character cap discards them. */
function compactToolBlock(text: string, max: number): ReturnType<typeof truncateBlock> {
  const preview = truncateBlock(compactToolBody(text), max);
  if (text.length <= 4000) return preview;
  const prefix = text.slice(0, 4000);
  // The artificial truncation marker (and an empty line at a cut newline) is not a source row.
  const prefixLines = prefix.split("\n").length - (prefix.endsWith("\n") ? 1 : 0);
  const shown = Math.min(preview.lines.length, prefixLines);
  return { lines: preview.lines, omitted: text.split("\n").length - shown };
}

/** Human duration for a settled tool card (UI-G6): "(0.8s)" under 10s, "(12s)" above. */
function fmtElapsed(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return sec < 10 ? `(${sec.toFixed(1)}s)` : `(${Math.round(sec)}s)`;
}

/** Truncation footer with a correct plural (UXC-3): "… +1 more line" / "… +4 more lines". */
function moreLines(n: number, fullscreen = false): string {
  return `… +${n} more line${n === 1 ? "" : "s"}${fullscreen ? " · Ctrl-T opens pager" : ""}`;
}

function cleanToolDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  const trimmed = detail.trim();
  return trimmed.length === 0 || trimmed === "." || trimmed === "./" || trimmed === "*"
    ? undefined
    : trimmed;
}

/** Recovery and next-step rows carry commands the operator must be able to copy in full. */
function isActionableToolRow(line: string): boolean {
  return /^\s*(?:recovery|next(?:[- ]step)?|run|fix):/iu.test(line);
}

function displayToolDetail(name: string, detail: string | undefined): string | undefined {
  if (/(?:^|_)(?:society|workflow|organism|memory|tooling|framework|harness|component|realtime|safety|reality|process)_status$/u.test(name)) {
    return undefined;
  }
  return cleanToolDetail(detail);
}

function pluralizeLabel(label: string, count: number): string {
  if (count === 1) return label;
  return /(?:ch|sh|s|x|z)$/u.test(label) ? `${label}es` : `${label}s`;
}

function summarizeToolRun(tools: readonly { readonly name: string }[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const label = toolDisplayName(tool.name).toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([label, count]) => `${count} ${pluralizeLabel(label, count)}`);
  return parts.length > 2
    ? `${parts.slice(0, 2).join(" · ")} · +${parts.length - 2} more`
    : parts.join(" · ");
}

function sharedExecutionTarget(tools: readonly { readonly executionTarget?: string }[]): string | undefined {
  const targets = [...new Set(tools.map((tool) => tool.executionTarget).filter((target): target is string => target !== undefined))];
  return targets.length === 1 ? targets[0] : undefined;
}

/** Color for an already-classified diff row (ST12 clean card body — headers/meta are dropped upstream). */
function diffKindColor(theme: WithTheme["theme"], kind: DiffAnnotatedLine["kind"]): string {
  switch (kind) {
    case "add": return theme.success;
    case "del": return theme.danger;
    case "hunk": return theme.accent;
    case "file": return theme.muted;
    default: return theme.muted;
  }
}

/**
 * One clean diff row for a tool card (ST12): a dim old/new line-number gutter + the ±/context line in its
 * kind color. Hunk rows span the gutter (a quiet location separator); content rows show their numbers. This
 * is the Codex-style body — no `--- a/`, `+++ b/`, `index …` noise (dropped by `prepareToolDiff`).
 */
function ToolDiffRow({ theme, row, gutterWidth }: WithTheme & { readonly row: DiffAnnotatedLine; readonly gutterWidth: number }) {
  // S5 — a multi-file boundary: a compact `── path` separator (bold muted), no line-number gutter.
  if (row.kind === "file") {
    return (
      <Box paddingLeft={OUTPUT_INDENT}>
        <Text color={theme.muted} bold wrap="truncate-end">{`── ${row.text}`}</Text>
      </Box>
    );
  }
  const num = (n: number | undefined): string => (n === undefined ? "" : String(n)).padStart(gutterWidth);
  const isContent = row.kind === "add" || row.kind === "del" || row.kind === "context";
  const gutter = isContent ? `${num(row.oldNo)} ${num(row.newNo)} │ ` : `${" ".repeat(gutterWidth)} ${" ".repeat(gutterWidth)} │ `;
  const hasSign = (row.kind === "add" || row.kind === "del") && row.text.length > 0;
  return (
    <Box paddingLeft={OUTPUT_INDENT}>
      <Text wrap="truncate-end">
        <Text color={theme.dim}>{gutter}</Text>
        {hasSign ? (
          <>
            <Text color={diffKindColor(theme, row.kind)} bold>{row.text[0]}</Text>
            <Text color={diffKindColor(theme, row.kind)}>{row.text.slice(1)}</Text>
          </>
        ) : (
          <Text color={diffKindColor(theme, row.kind)} bold={row.kind === "hunk"}>{row.text.length > 0 ? row.text : " "}</Text>
        )}
      </Text>
    </Box>
  );
}

export interface MessageLineProps extends WithTheme {
  readonly message: TuiMessage;
  /** Max tool-output lines before truncation (verbose mode raises this). Defaults to `TOOL_OUTPUT_MAX`. */
  readonly outputMax?: number;
  /** Actual terminal width, used by nested markdown blocks instead of Ink's ambient stdout fallback. */
  readonly columns?: number;
  /** Render assistant replies as raw plain text without styled Markdown or table borders (`--plain`). */
  readonly plain?: boolean;
  /** Inside --fullscreen (overflow="hidden"), wrap tool JSON/receipts instead of single-line clipping. */
  readonly fullscreen?: boolean;
  /** Group consecutive read/search/edit/command tool calls cleanly (Ctrl+O / /verbose expands). */
  readonly progressGrouping?: boolean;
}

/**
 * a failed card whose body Omega wrote is prose the operator acts on, so it wraps inside the
 * card; cutting it at the edge hid the one step that helps ("Type /trust …"). Two producers write such a body:
 *  - the tool-error path (turn-error-copy.ts `formatTuiToolNotRun`, error-safety.ts `safeTuiError`), whose cards
 *    carry their stable `[TUI-<AREA>-<NNN>]` code on the first line;
 *  - the live controller's settle notes for a call that never returned ("Tool was not executed because the provider
 *    failed before execution; retrying the turn."), a failed card with neither a receipt (`raw`) nor a summary.
 * Tool OUTPUT keeps the single-row cut: aligned listings, logs and diffs read row by row.
 */
const TUI_CARD_CODE_RE = /\[TUI-[A-Z]+-\d{3}\]/u;
function isProseFailureCard(failed: boolean, tool: { readonly name?: string | undefined; readonly raw?: string | undefined; readonly summary?: string | undefined }, text: string): boolean {
  if (!failed) return false;
  const firstLine = text.split("\n", 1)[0] ?? "";
  return TUI_CARD_CODE_RE.test(firstLine) || isRefusalOrOrchestrationProseCard(tool, firstLine) || (tool.raw === undefined && tool.summary === undefined);
}

/** Max tool-output lines shown inline on the card; the rest collapse into a "+N more lines" hint (ST2c). */
export const TOOL_OUTPUT_MAX = 8;

/** Show the first `max` lines of a block; report how many were omitted. Pure + testable. */
export function truncateBlock(text: string, max: number): { readonly lines: readonly string[]; readonly omitted: number } {
  if (text.length === 0) {
    return { lines: [], omitted: 0 };
  }
  const all = text.split("\n");
  if (all.length <= max) {
    return { lines: all, omitted: 0 };
  }
  return { lines: all.slice(0, max), omitted: all.length - max };
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A refused lookup's envelope fields as plain one-line text (terminal sequences removed), when the receipt carries them. */
function refusalCardFields(receipt: unknown): { readonly cause: string; readonly next: string; readonly code: string } | undefined {
  if (!isJsonObject(receipt) || !isJsonObject(receipt.refusal)) return undefined;
  const { cause, next, code } = receipt.refusal;
  if (typeof cause !== "string" || typeof next !== "string" || typeof code !== "string") return undefined;
  const plain = (text: string): string => sanitizeExternalTerminalText(text).replace(/\s+/gu, " ").trim();
  return { cause: plain(cause), next: plain(next), code: plain(code) };
}

/** The card's raw receipt as a parsed object, or undefined for prose / malformed JSON. */
function parseReceiptObject(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function statusToolBoardLines(name: string, output: string): readonly string[] {
  if (output.trim().length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return [];
  }
  if (!isJsonObject(parsed)) {
    return [];
  }
  const detail = statusToolCardDetail(name, parsed);
  return detail === undefined ? [] : detail.split("\n").filter((line) => line.trim().length > 0);
}

function statusToolBoardTitle(name: string): string {
  // Just the humanized name — "System status", not "Organism Status board" (internal names never
  // headline a transcript card, and "board" is chrome the reader doesn't need).
  return toolDisplayName(name);
}

/**
 * One transcript entry. User → magenta `you` label + plain text. Assistant →
 * an `omega` label + a <Markdown> body. System → muted single block.
 */
/** Per-file diff summary (ST10/ST11): each file's STATE + path (+ rename arrow) + line counts, plus a
 * total line for multi-file diffs — the headline diff affordance mined from Codex/Hermes. */
function DiffSummaryHeader({ theme, summary }: WithTheme & { readonly summary: DiffSummary }) {
  if (summary.files.length === 0) {
    return null;
  }
  const stateColor = (s: DiffFileState): string =>
    s === "added" ? theme.success : s === "deleted" ? theme.danger : s === "renamed" ? theme.accent : theme.muted;
  return (
    <Box flexDirection="column" paddingLeft={OUTPUT_INDENT}>
      {summary.files.length > 1 ? (
        <Box>
          <Text color={theme.muted} bold>{`${summary.files.length} files changed`}</Text>
          <Text color={theme.success}>{`  +${summary.totalAdded}`}</Text>
          <Text color={theme.danger}>{` −${summary.totalRemoved}`}</Text>
        </Box>
      ) : null}
      {summary.files.map((f, i) => {
        const { glyph, verb } = diffFileStateLabel(f.state);
        return (
          <Box key={i}>
            <Text color={stateColor(f.state)} bold>{`${glyph} ${verb} `}</Text>
            <Text color={theme.text}>{f.oldPath !== undefined ? `${f.oldPath} → ${f.path}` : f.path}</Text>
            <Text color={theme.success}>{`  +${f.added}`}</Text>
            <Text color={theme.danger}>{` −${f.removed}`}</Text>
          </Box>
        );
      })}
    </Box>
  );
}

/** The speaker header: a colored gutter bar + bold name, anchoring the turn. Body lines indent under it. */
function SpeakerHeader({ theme, color, name, meta }: WithTheme & { readonly color: string; readonly name: string; readonly meta?: string }) {
  return (
    <Box>
      <Text color={color} bold>{`${GUTTER}${name}`}</Text>
      {meta !== undefined && meta.length > 0 ? <Text color={theme.dim}>{`  ${meta}`}</Text> : null}
    </Box>
  );
}

function thoughtDurationLabel(durationMs: number | undefined): string {
  if (durationMs === undefined) return "0s";
  const seconds = Math.max(0, durationMs) / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

function ThoughtRow({ theme, text, durationMs, expanded }: WithTheme & { readonly text: string; readonly durationMs?: number; readonly expanded: boolean }) {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color={theme.muted} wrap="truncate-end">
        {`Thought for ${thoughtDurationLabel(durationMs)}${expanded ? "" : " · Ctrl-T to inspect"}`}
      </Text>
      {expanded ? <Text color={theme.muted} wrap="wrap">{text}</Text> : null}
    </Box>
  );
}

export const MessageLine = memo(function MessageLine({ theme, message, outputMax = TOOL_OUTPUT_MAX, columns, plain = false, fullscreen = false, progressGrouping = true }: MessageLineProps) {
  if (message.role === "user") {
    // You: magenta gutter + label, text indented under it so the turn reads as one block.
    return (
      <Box flexDirection="column" marginTop={1}>
        <SpeakerHeader theme={theme} color={theme.userPrefix} name="you" />
        <Box paddingLeft={BODY_INDENT}>
          {/* UXC-5: the user's echoed prompt is slightly recessive (muted, not full white) so the
              conversation reads question → ANSWER — the assistant's reply is the focus (Codex convention).
              Color-only; not visible in ink-testing frames (no ANSI), verified in a real terminal. */}
          <Text color={theme.muted} wrap="wrap">{bidiVisualText(message.text)}</Text>
        </Box>
      </Box>
    );
  }

  if (message.role === "assistant") {
    // Omega: brand gutter + label, markdown body indented to align under the name.
    const bodyColumns = columns !== undefined ? Math.max(1, columns - BODY_INDENT) : undefined;
    return (
      <Box flexDirection="column" marginTop={1}>
        <SpeakerHeader theme={theme} color={theme.brand} name="omega" />
        <Box paddingLeft={BODY_INDENT} flexDirection="column">
          {message.reasoning !== undefined && message.reasoning.length > 0 ? (
            <ThoughtRow
              theme={theme}
              text={message.reasoning}
              {...(message.reasoningDurationMs !== undefined ? { durationMs: message.reasoningDurationMs } : {})}
              expanded={fullscreen}
            />
          ) : null}
          {/(?:https?:\/\/|[\w.-]+\/[\w./-]+\.\w+\b|\b[\w-]+\.(?:md|tsx?|jsx?|py|json)\b)/iu.test(message.text)
            ? <Text color={theme.muted}>/links · open or copy references</Text> : null}
          {plain ? (
            <Text wrap="wrap">{bidiVisualText(message.text)}</Text>
          ) : (
            <Markdown theme={theme} text={message.text} {...(bodyColumns !== undefined ? { columns: bodyColumns } : {})} />
          )}
        </Box>
      </Box>
    );
  }

  if (message.role === "tool" && message.toolGroup !== undefined && message.toolGroup.length > 0) {
    const group = message.toolGroup.map((tool) => {
      const state = deriveTuiToolState(tool);
      return state === tool.state ? tool : { ...tool, state };
    });
    if (!progressGrouping || outputMax > TOOL_OUTPUT_MAX || group.some((tool) => tool.state !== "ok")) {
      return (
        <Box flexDirection="column">
          {group.map((tool, index) => (
            <MessageLine
              key={`${message.id}-${index}`}
              theme={theme}
              outputMax={outputMax}
              {...(columns !== undefined ? { columns } : {})}
              {...(fullscreen ? { fullscreen: true } : {})}
              message={{ id: `${message.id}-${index}`, role: "tool", text: tool.detail ?? "", tool: outputMax > TOOL_OUTPUT_MAX && tool.output === undefined && tool.summary !== undefined ? { ...tool, output: tool.summary } : tool }}
            />
          ))}
        </Box>
      );
    }

    const grp = summarizeToolProgressGroup(group);
    const totalMs = grp.totalMs;
    const elapsed = totalMs > 0 ? fmtElapsed(totalMs) : undefined;
    const summary = grp.summary;
    const executionTarget = sharedExecutionTarget(group);
    // Always name the members (path + one-line summary). Hiding them behind a bare
    // "Explored 3 reads" made a basic "what's in these files" turn look empty.
    // Full output bodies still live on standalone cards / `/verbose`.
    const hasDetails = group.some((t) => (t.output !== undefined && t.output.length > 0) || (t.raw !== undefined && t.raw.length > 0));
    return (
      <Box flexDirection="column" marginLeft={BODY_INDENT}>
        <Text wrap="truncate-end">
          <Text color={theme.success} bold>{"✓ "}</Text>
          <Text color={theme.accent}>{grp.title}</Text>
          <Text color={theme.muted}>{` ${summary}`}</Text>
          {elapsed !== undefined ? <Text color={theme.dim} dimColor>{` · ${elapsed}`}</Text> : null}
          {hasDetails ? <Text color={theme.dim} dimColor>{" · Ctrl+O details"}</Text> : null}
          {executionTarget !== undefined ? <Text color={theme.dim}>{` · on remote workspace ${executionTarget}`}</Text> : null}
        </Text>
        {group.map((tool, index) => {
          const detail = displayToolDetail(tool.name, tool.detail);
          return (
            <Box key={index} paddingLeft={2}>
              <Text wrap="truncate-end">
                <Text color={theme.dim}>{"› "}</Text>
                <Text color={theme.accent}>{toolDisplayName(tool.name)}</Text>
                {detail !== undefined ? <Text color={theme.muted}>{` ${detail}`}</Text> : null}
                {tool.summary !== undefined ? <Text color={theme.dim} dimColor>{` · ${tool.summary}`}</Text> : null}
                {tool.executionTarget !== undefined ? <Text color={theme.dim}>{` · on remote workspace ${tool.executionTarget}`}</Text> : null}
              </Text>
            </Box>
          );
        })}
      </Box>
    );
  }

  if (message.role === "tool" && message.tool !== undefined) {
    // A tool result rendered as a bordered CARD (depth + section): the run leaves a distinct, scannable object —
    // a header row (status · name · detail · duration) + the output/diff body — indented under the turn with a
    // top gap. A failed card borders + tints red. The card frame replaces the old flat `⎿`-connector + indents.
    const failed = message.tool.state === "failed";
    // A refused lookup (session_search / recall: query too broad or empty) is a settled call, not an error:
    // it takes a neutral glyph and colour, neither the red failure state nor the green success tick.
    const receiptObject = !failed && message.tool.raw !== undefined ? parseReceiptObject(message.tool.raw) : undefined;
    const refused = receiptObject !== undefined && isRefusedLookup(message.tool.name, receiptObject);
    // A refusal card: the cause and the next step as plain text that wraps at the view width, the code small.
    const refusal = refused ? refusalCardFields(receiptObject) : undefined;
    const statusColor = failed ? theme.danger : refused ? theme.warn : theme.success;
    const verboseCard = outputMax > TOOL_OUTPUT_MAX;
    const rawOutput = message.tool.output ?? "";
    // D — the FULL receipt when the controller condensed the body; the body itself otherwise (and for
    // every transcript written before `raw` existed, so resumed sessions render exactly as before).
    const rawReceipt = message.tool.raw ?? rawOutput;
    const statusBoard = failed ? [] : statusToolBoardLines(message.tool.name, rawReceipt);
    // F28 — the edit card ("N files changed · • Edited <file>") is for a writer's own diff evidence and the
    // `/diff` view only. A shell that PRINTS a diff (`npm test && printf '--- final diff ---' && git diff`)
    // edited nothing: its card stays command output, with any real diff in it tinted below.
    const asDiff = statusBoard.length === 0 && !failed && isFileChangeDiffTool(message.tool.name) && looksLikeDiff(rawOutput);
    // Compute diff summary and row budget over the full diff so file lists, +/- totals, and omitted
    // line counts stay accurate on multi-file or >4,000-char diffs; prepareToolDiff bounds displayed rows.
    const fullDiffOutput = asDiff
      ? (looksLikeDiff(rawReceipt) && rawReceipt.length > rawOutput.length ? rawReceipt : rawOutput)
      : "";
    const diffSummary = asDiff ? (message.tool.diffSummary ?? summarizeDiff(fullDiffOutput)) : undefined;
    const diff = asDiff ? prepareToolDiff(fullDiffOutput, outputMax) : undefined;
    // WOW-1 — the card body is the RESULT, never Omega's own wire envelope. A JSON-shaped output is
    // reduced to the thing the reader asked for (file text · stdout · a listing · the short summary);
    // plain text, diffs, and status boards are untouched. `/verbose` (outputMax raised) keeps the raw
    // receipt, so this hides noise without destroying evidence.
    //
    // The reduction runs ONLY when the controller hasn't already presented the result: a card carrying
    // `raw` came through `previewToolResult`, which reduced the structured envelope UPSTREAM — its
    // `output` IS the body (often the file text or stdout itself). Re-parsing that text as an envelope
    // here ate the bytes whenever the printed document happened to BE JSON (`cat package.json` → the
    // "N lines" summary instead of the file). The card-level rescue stays for `raw`-less outputs:
    // legacy transcripts, the managed lane, and bare-string tool content.
    const controllerPresented = message.tool.raw !== undefined;
    // Live PTY dumped the shell JSON envelope on the card: (1) preview set `raw` and MessageLine
    // trusted `output` byte-for-byte, and (2) `/verbose` (outputMax raised) swapped the body for the
    // wire receipt. Verbose means "don't truncate the listing", not "paint {\"exitCode\":…}".
    // Re-reduce ONLY Omega wire receipts. A catted JSON document has neither marker.
    const dumpedWireEnvelope = isOmegaWireEnvelope(rawOutput);
    const body = asDiff || statusBoard.length > 0
      ? { text: verboseCard ? rawReceipt : rawOutput, condensed: false }
      : dumpedWireEnvelope
        ? toolCardBody(rawOutput, message.tool.summary)
        : controllerPresented
          ? { text: rawOutput, condensed: false }
          : toolCardBody(rawOutput, message.tool.summary);
    // Structured tool output is formatted only at this render boundary. The message and pager still retain
    // `tool.output`, so `/raw` and copy preserve the exact bytes returned by the tool.
    const displayBody = asDiff || statusBoard.length > 0 ? body.text : formatToolOutput(body.text);
    const out = asDiff || statusBoard.length > 0 ? undefined
      : verboseCard ? truncateBlock(displayBody, outputMax) : compactToolBlock(displayBody, outputMax);
    // Tints are computed over the WHOLE body so a hunk that starts above the fold is still followed correctly.
    const tints = out !== undefined && !failed && looksLikeDiff(displayBody) ? commandDiffTints(displayBody.split("\n")) : [];
    const sandboxUnavailable = failed && message.tool.name === "run_orchestration_script"
      && (message.tool.detail === "sandbox_unavailable" || body.text.startsWith("refused · sandbox_unavailable"));
    const hasBody = refusal !== undefined || statusBoard.length > 0 || (diff !== undefined ? diff.rows.length > 0 : out!.lines.length > 0);
    const bodyWrap = fullscreen || (out !== undefined && isProseFailureCard(failed, message.tool, body.text)) ? "wrap" : "truncate-end";
    return (
      <Box flexDirection="column" marginTop={1} marginLeft={BODY_INDENT}
        {...(columns !== undefined ? { width: Math.max(1, columns - BODY_INDENT) } : {})}>
        <Box borderStyle="round" borderColor={failed ? theme.danger : theme.glow} paddingX={1} flexDirection="column" backgroundColor={theme.panel}>
          {/* Card header: status glyph · humanized name · salient target · duration. */}
          {/* One text layout wraps the header as prose. Sibling flex items independently measured
              the long nested-member objective and expanded Static cards beyond the terminal. */}
          <Text wrap="wrap">
            <Text color={statusColor} bold>{failed ? "✗ " : refused ? "○ " : "✓ "}</Text>
            <Text color={theme.accent} bold>{toolDisplayName(message.tool.name)}</Text>
            {message.tool.detail !== undefined && message.tool.detail.length > 0 ? (
              <Text color={theme.muted}>{` · ${message.tool.detail}`}</Text>
            ) : null}
            {message.tool.elapsedMs !== undefined ? (
              <Text color={theme.dim} dimColor>{`  ${fmtElapsed(message.tool.elapsedMs)}`}</Text>
            ) : null}
            {message.tool.executionTarget !== undefined ? (
              <Text color={theme.dim}>{` · on remote workspace ${message.tool.executionTarget}`}</Text>
            ) : null}
            {message.tool.outputPath !== undefined ? (
              <Text color={theme.dim} dimColor>{` · full output ${message.tool.outputPath}`}</Text>
            ) : null}
          </Text>
          {/* A hairline gap between the header and the body so the card reads as header + content. */}
          {hasBody ? <Text> </Text> : null}
          {refusal !== undefined ? (
            <Box paddingLeft={OUTPUT_INDENT} flexDirection="column">
              <Text color={theme.muted} wrap="wrap">{refusal.cause}</Text>
              <Text color={theme.muted} wrap="wrap">{`Next: ${refusal.next}`}</Text>
              <Text color={theme.dim} dimColor>{refusal.code}</Text>
            </Box>
          ) : diff !== undefined && diffSummary !== undefined ? (
            <>
              <DiffSummaryHeader theme={theme} summary={diffSummary} />
              {diff.rows.map((row, j) => (
                <ToolDiffRow key={j} theme={theme} row={row} gutterWidth={diff.gutterWidth} />
              ))}
              {message.tool.diffTruncated === true ? (
                <Box paddingLeft={OUTPUT_INDENT}>
                  <Text color={theme.dim}>
                    {`showing first ${diff.rows.length} of ${message.tool.diffTotalLines ?? (diff.rows.length + diff.omitted)} lines (preview truncated; totals reflect full diff)`}
                  </Text>
                </Box>
              ) : diff.omitted > 0 ? (
                <Box paddingLeft={OUTPUT_INDENT}>
                  <Text color={theme.dim}>{moreLines(diff.omitted, fullscreen)}</Text>
                </Box>
              ) : null}
            </>
          ) : statusBoard.length > 0 ? (
            <>
              <Box paddingLeft={OUTPUT_INDENT}>
                <Text color={theme.highlight} bold>{`◇ ${statusToolBoardTitle(message.tool.name)}`}</Text>
              </Box>
              {statusBoard.map((line, j) => (
                <Box key={j} paddingLeft={OUTPUT_INDENT}>
                  <Text color={line.startsWith("action") ? theme.warn : theme.muted} wrap={fullscreen || line.startsWith("action") || isActionableToolRow(line) || isNetworkOffAdvice(line) || isOrchestrationOutcomeTool(message.tool?.name) ? "wrap" : "truncate-end"}>
                    {line}
                  </Text>
                </Box>
              ))}
            </>
          ) : (
            <>
              {out!.lines.map((l, j) => {
                const tint = tints[j];
                const tinted = tint === "add" || tint === "del" || tint === "hunk";
                const wrapRow = isActionableToolRow(l) || (failed && (
                  /^(?:no_interactive_channel: |Rerun |Type \/tools to see )/u.test(l) || l.endsWith("[TUI-TOOL-008]")
                  || (sandboxUnavailable && /\bdocker pull\b/u.test(l))));
                return (
                  <Box key={j} paddingLeft={OUTPUT_INDENT}>
                    <Text color={failed ? theme.danger : tinted ? diffKindColor(theme, tint) : theme.muted} wrap={bodyWrap === "wrap" || wrapRow ? "wrap" : "truncate-end"} dimColor={!failed && !tinted}>
                      {l.length > 0 ? l : " "}
                    </Text>
                  </Box>
                );
              })}
              {out!.omitted > 0 ? (
                <Box paddingLeft={OUTPUT_INDENT}>
                  <Text color={theme.dim}>{moreLines(out!.omitted, fullscreen)}</Text>
                </Box>
              ) : null}
            </>
          )}
        </Box>
      </Box>
    );
  }

  if (message.answerLinks) {
    return <Box flexDirection="column">{message.answerLinks.map(({ label, href }, i) => (
      <Text key={label}>{i + 1}. {label} · <Text underline color={theme.accent}>{osc8Link("Open", href)}</Text> · /links copy {i + 1}</Text>
    ))}</Box>;
  }

  // system: a quiet aside — a slash-command receipt, a notice, an error — indented to sit under the
  // conversation column. Muted but READABLE (no `dimColor`: the ANSI dim attribute on top of a muted
  // color washed out system notices/errors on dark themes). Layout belongs to ReceiptBlock: one
  // `<Text wrap="wrap">` here let Ink re-wrap already-aligned receipts to column 2 and cut JSON
  // mid-key (OMEGA-QA-001 / OMEGA-QA-009 / OMEGA-QA-010).
  return <ReceiptBlock theme={theme} text={message.text} {...(columns !== undefined ? { columns } : {})} {...(fullscreen ? { fullscreen: true } : {})} />;
});

// sbqc2: the advice under "Ran and was stopped: network is off" is the next step, so it wraps between words.
const isNetworkOffAdvice = (line: string): boolean => line === ORCHESTRATION_NETWORK_DISABLED_MESSAGE;
const isOrchestrationOutcomeTool = (name: string | undefined): boolean => name === ORCHESTRATION_OUTCOME_TOOL_NAME;
const GATE_REFUSAL_HEADLINE_RE = /^Tool \S+ was refused and did not run\. \[[a-z][a-z0-9]*(?:_[a-z0-9]+)+\]$/u;
const ORCHESTRATION_OUTCOME_HEAD_RE = /^(?:refused|failed|paused|cancelled)(?: · |$)/u;
function isRefusalOrOrchestrationProseCard(tool: { readonly name?: string | undefined }, firstLine: string): boolean {
  return GATE_REFUSAL_HEADLINE_RE.test(firstLine)
    || (tool.name === ORCHESTRATION_OUTCOME_TOOL_NAME && ORCHESTRATION_OUTCOME_HEAD_RE.test(firstLine));
}
