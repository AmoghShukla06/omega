import { createHash } from "node:crypto";
import { modelStreamStallStatusOf, screenToolResultSecrets, type JsonObject, type JsonValue, type ModelStreamEvent, type RunOutput, type ToolCall, type ToolResult } from "@omega/core";
import type { SentinelStatus } from "../chat-sentinel.js";
import { statusToolCardDetail, statusToolSummary } from "./status-tool-card-summary.js";
import { orchestrationScriptGateRefusal, orchestrationScriptOutcomeLines } from "./orchestration-script-outcome.js";
import type {
  ChatCommandIo,
  ChatSentinelRecord,
  ChatToolCallRecord,
  ChatToolResultRecord
} from "./types.js";
import {
  commandLineFromArgs,
  contentToText,
  countLines,
  isJsonObject,
  numberField,
  oneLine,
  stringArg,
  stringField,
  truncateText,
  writeOut
} from "./utils.js";
import {
  formatWorkflowTaskTreeExecutionRoutesSummary,
  workflowTaskTreeExecutionCapabilitiesFromJsonObjects,
} from "./workflow-task-tree-execution-capabilities.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { forgeToolCardSummary } from "./forge-surface.js"; import { loadSkillTrustRefusal } from "./load-skill-trust-refusal.js"; import { toolAllowlistRefusal } from "./tool-allowlist-refusal.js";
import { releasedWorktreeContinuation } from "./background-continue-presentation.js";

export function handleStreamRender(
  event: ModelStreamEvent,
  io: ChatCommandIo,
  onText: (text: string) => void,
  rich = false,
  liveStream = false
): void {
  if (event.kind === "model.stream.delta" && event.content !== undefined) {
    const text = contentToText(event.content);
    if (text.length > 0) {
      onText(text);
      const echo = !rich || liveStream;
      if (echo) {
        // QA #13: model-originated deltas are sanitized at the WRITE (not in `onText`, which feeds
        // the transcript accumulator) so raw escape sequences never reach the terminal in line mode.
        const safe = sanitizeExternalTerminalText(text);
        writeOut(io, rich ? safe.replace(/\n/g, "\n  ") : safe);
      }
    }
    return;
  }
  if (event.kind === "model.stream.tool_call" && event.toolCall) {
    writeOut(io, renderToolCallCard(event.toolCall));
  }
  // A stalled model stream sent once more (the stream-idle guard): show its status line.
  const stallStatus = modelStreamStallStatusOf(event);
  if (stallStatus !== undefined) writeOut(io, `\n  ${sanitizeExternalTerminalText(stallStatus)}\n  `);
}

const TOOL_CARD_MAX_WIDTH = 100;
const TOOL_CARD_OUTPUT_LINES = 4;
const TOOL_CARD_ERROR_LINES = 4;

export interface ToolResultRenderOptions {
  readonly verbose?: boolean;
}

function renderToolCallCard(call: ToolCall): string {
  const target = toolCallTarget(call);
  if (call.name === "file_read" || call.name === "file_list") {
    return renderBulletLine(`${call.name === "file_list" ? "list" : "read"} ${target}`.trim());
  }
  if (call.name === "file_search") {
    const query = stringArg(call.arguments, "query");
    return renderBulletLine(`search ${JSON.stringify(query ?? "")}${target ? ` in ${target}` : ""}`);
  }
  if (isToolSearchName(call.name)) {
    const query = stringArg(call.arguments, "query");
    return renderBulletLine(`tool search ${JSON.stringify(query ?? "")}`);
  }
  if (isDelegateName(call.name)) {
    const task = stringArg(call.arguments, "task") ?? stringArg(call.arguments, "objective") ?? stringArg(call.arguments, "prompt");
    return renderBoxHeader(call.name === "delegate_to_society" ? "society" : "delegate", "medium", task ?? "delegated task");
  }
  if (call.name === "file_write") {
    return renderBoxHeader("edit", "high", target);
  }
  if (call.name === "file_delete") {
    return renderBoxHeader("delete", "high", target);
  }
  if (call.name === "edit_file") {
    return renderBoxHeader("edit", "high", target);
  }
  if (isShellCommandName(call.name)) {
    return renderBoxHeader("run", "high", `$ ${commandTextFromArgs(call)}`);
  }
  if (call.name === "find_files") {
    const name = stringArg(call.arguments, "name");
    return renderBulletLine(`find ${JSON.stringify(name ?? "")}${target ? ` in ${target}` : ""}`);
  }
  if (call.name === "grep") {
    const pattern = stringArg(call.arguments, "pattern");
    return renderBulletLine(`grep ${JSON.stringify(pattern ?? "")}${target ? ` in ${target}` : ""}`);
  }
  return renderBulletLine(`${call.name}${target ? ` ${target}` : ""}`);
}

export function renderToolResultCard(result: ToolResult, options: ToolResultRenderOptions = {}): string {
  if (!result.ok) {
    const scriptRefusal = orchestrationScriptGateRefusal(result.name, result.content);
    if (scriptRefusal !== undefined) {
      return [
        renderBoundedLine("\n  ↳ ", `${result.name} refused · ${scriptRefusal.code}`),
        ...wrapCardText("  │ ", scriptRefusal.message)
      ].join("\n") + "\n";
    }
    // Directory trust withheld a project skill: a refusal with its code, cause and next step, not a failure.
    const trust = loadSkillTrustRefusal(result.name, result.error, "line"); if (trust !== undefined) return [renderBoundedLine("\n  ↳ ", `${result.name} did not load that skill [${trust.code}]`), renderBoundedLine("  │ ", trust.cause), renderBoundedLine("  │ ", `Next: ${trust.next}`)].join("\n") + "\n";
    const notInSession = toolAllowlistRefusal(result.name, result.error); if (notInSession !== undefined) return [renderBoundedLine("\n  ↳ ", `${result.name} was not run [${notInSession.code}]`), renderBoundedLine("  │ ", notInSession.cause), renderBoundedLine("  │ ", `Next: ${notInSession.next}`)].join("\n") + "\n";
    return renderFailedToolResult(result.name, result.error ?? "denied by sandbox", options);
  }
  const content = isJsonObject(result.content) ? result.content : {};
  const continuationRefusal = releasedWorktreeContinuation(result.name, content);
  if (continuationRefusal !== undefined) return `${renderBoundedLine("\n  ↳ ", continuationRefusal)}\n`;
  const forgeCard = forgeToolCardSummary(result.name, content); if (forgeCard !== undefined) return `${renderBoundedLine("\n  ↳ ", `${result.name} ${forgeCard}`)}\n`; // forge-surface.ts: "not adopted: <reason>", never "ok"
  if (result.name === "file_write") {
    const bytes = numberField(content, "bytes");
    return renderBoxedResult(`applied${bytes !== undefined ? ` · ${bytes} bytes` : ""}`);
  }
  if (result.name === "file_delete") {
    if (content.ok === false) {
      return renderBoxedResult(`refused: ${stringField(content, "error") ?? "not deleted"}`);
    }
    const path = stringField(content, "path");
    return renderBoxedResult(`deleted${path !== undefined ? ` ${path}` : ""}`);
  }
  if (result.name === "edit_file") {
    const failed = content.ok === false ? stringField(content, "error") : undefined;
    if (failed !== undefined) {
      return renderBoxedResult(`failed: ${failed}`);
    }
    const replacements = numberField(content, "replacements");
    return renderBoxedResult(`applied${replacements !== undefined ? ` · ${replacements} replacement${replacements === 1 ? "" : "s"}` : ""}`);
  }
  if (isShellCommandName(result.name)) {
    const exitCode = numberField(content, "exitCode");
    const output = renderCommandOutput(content, options);
    return `${output}\n${renderBoundedLine("  │ ↳ ", `exit ${exitCode ?? "?"} · sandbox: standard`)}\n  └─\n`;
  }
  if (result.name === "file_read") {
    // A refusal (binary file) is not a zero-line read; say so on the card too, not only in the
    // machine-readable summary.
    if (content.ok === false) {
      return renderBoxedResult(`refused: ${stringField(content, "error") ?? "unreadable"}`);
    }
    const text = stringField(content, "content") ?? "";
    const total = numberField(content, "totalLines");
    const suffix = content.truncated === true && total !== undefined
      ? ` of ${total} · next offset ${numberField(content, "nextOffset") ?? "?"}`
      : "";
    return ` → ${linesWord(readLineCount(content, text))}${suffix}\n`;
  }
  if (result.name === "file_move") {
    if (content.ok === false) {
      return renderBoxedResult(`refused: ${stringField(content, "error") ?? "not moved"}`);
    }
    const verb = content.copied === true ? "copied" : "moved";
    return renderBoxedResult(`${verb} ${stringField(content, "from") ?? "?"} → ${stringField(content, "to") ?? "?"}`);
  }
  if (result.name === "file_list") {
    const entries = Array.isArray(content.entries) ? content.entries.length : 0;
    return ` → ${entries} entries\n`;
  }
  if (result.name === "file_search") {
    const hits = numberField(content, "hits") ?? 0;
    const files = numberField(content, "files") ?? 0;
    return ` → ${hits} hits · ${files} ${files === 1 ? "file" : "files"}\n`;
  }
  if (isToolSearchName(result.name)) {
    const count = numberField(content, "count") ?? 0;
    return ` → ${count} ranked tool${count === 1 ? "" : "s"}\n`;
  }
  if (isDelegateName(result.name)) {
    const summary = stringField(content, "summary") ?? (content.ok === false ? stringField(content, "message") : undefined);
    const merged = stringField(content, "mergedArtifact");
    const detail = summary ?? (merged !== undefined ? truncateText(oneLine(merged), 180) : "society completed");
    return renderBoxedResult(detail);
  }
  if (result.name === "continue_task_tree") {
    return renderBoxedResult(`${numberField(content, "startedCount") ?? 0} started · ${numberField(content, "deferredCount") ?? 0} deferred`);
  }
  if (result.name === "task_tree_receipts") {
    return renderBoxedResult(taskTreeReceiptSummary(content));
  }
  // A script run that did not end done: the outcome and code, then its whole message wrapped (a sandbox refusal ends
  // with the repair step, which a cut line would lose).
  const scriptOutcome = orchestrationScriptOutcomeLines(result.name, content);
  if (scriptOutcome.length > 0) {
    const [head, ...messages] = scriptOutcome;
    return [
      renderBoundedLine("\n  │ ↳ ", head!),
      ...messages.flatMap((message) => wrapCardText("  │   ", message)),
      "  └─"
    ].join("\n") + "\n";
  }
  const statusDetail = statusToolCardDetail(result.name, content);
  if (statusDetail !== undefined) {
    return renderBoxedResult(statusDetail);
  }
  if (result.name === "inspect_task_tree") {
    const counts = taskTreeStatusCounts(content);
    const routes = taskTreeExecutionRouteSummary(content);
    return renderBoxedResult(
      `task tree ${content.complete === true ? "complete" : "open"} · ` +
      `${counts.done}/${counts.total} done · ${counts.ready} ready · ${counts.running} running` +
      (routes !== undefined ? ` · ${routes}` : "")
    );
  }
  if (result.name === "drive_task_tree") {
    const finalStatus = jsonObjectField(content, "finalStatus");
    const counts = taskTreeStatusCounts(finalStatus);
    const routes = taskTreeExecutionRouteSummary(finalStatus);
    return renderBoxedResult(societyUnverifiedCardDetail("drive_task_tree", content,
      `drive ${stringField(content, "stopReason") ?? "task tree"} · ` +
      `${numberField(content, "stepCount") ?? 0} steps · ${counts.done}/${counts.total} done` +
      (routes !== undefined ? ` · ${routes}` : "")
    ));
  }
  if (result.name === "run_task_tree") {
    const drive = jsonObjectField(content, "drive");
    const finalStatus = jsonObjectField(drive, "finalStatus");
    const routes = taskTreeExecutionRouteSummary(finalStatus) ?? taskTreeExecutionRouteSummary(content);
    return renderBoxedResult(societyUnverifiedCardDetail("run_task_tree", content,
      `run ${stringField(content, "stopReason") ?? "task tree"} · ${stringField(content, "phase") ?? "task tree"}` +
      (routes !== undefined ? ` · ${routes}` : "")
    ));
  }
  if (result.name === "advance_task_tree") {
    return renderBoxedResult(societyUnverifiedCardDetail("advance_task_tree", content, `advance ${stringField(content, "phase") ?? "task tree"}`));
  }
  if (result.name === "run_task_tree_society") {
    const rawNode = content.node;
    const node = rawNode !== undefined && isJsonObject(rawNode) ? stringField(rawNode, "id") : undefined;
    return renderBoxedResult(societyUnverifiedCardDetail("run_task_tree_society", content, node !== undefined ? `society node ${node}` : "task-tree society"));
  }
  if (result.name === "run_task_tree_direct") {
    const rawNode = content.node;
    const node = rawNode !== undefined && isJsonObject(rawNode) ? stringField(rawNode, "id") : undefined;
    return renderBoxedResult(node !== undefined ? `direct node ${node}` : "task-tree direct");
  }
  if (result.name === "run_task_tree_elastic") {
    const rawNode = content.node;
    const node = rawNode !== undefined && isJsonObject(rawNode) ? stringField(rawNode, "id") : undefined;
    return renderBoxedResult(node !== undefined ? `elastic node ${node}` : "task-tree elastic");
  }
  if (isElasticMemberToolResultName(result.name)) {
    const tool = stringField(content, "tool") ?? result.name.slice("elastic:".length);
    const subtask = stringField(content, "subtask");
    return renderBoxedResult(`elastic ${tool}${subtask !== undefined ? ` · ${truncateText(oneLine(subtask), 120)}` : ""}`);
  }
  if (isSocietyMemberToolResultName(result.name)) {
    const tool = stringField(content, "tool") ?? result.name.slice("society:".length);
    const objective = stringField(content, "objective") ?? stringField(content, "subtaskId");
    return renderBoxedResult(`society ${tool}${objective !== undefined ? ` · ${truncateText(oneLine(objective), 120)}` : ""}`);
  }
  return `${renderBoundedLine("\n  ↳ ", `${result.name} ok`)}\n`;
}

/** Longest string argument a tool-call record keeps; the digest still covers the full value. */
const RECORDED_ARGUMENT_MAX_CHARS = 1_000;

export interface ToolCallRecordOptions {
  /** Keep the (secret-masked) arguments on the record. Default true; `--no-record-tool-arguments` turns it off. */
  readonly recordArguments?: boolean;
}

function boundStrings(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return value.length <= RECORDED_ARGUMENT_MAX_CHARS
      ? value
      : `${value.slice(0, RECORDED_ARGUMENT_MAX_CHARS)}… [${value.length - RECORDED_ARGUMENT_MAX_CHARS} more characters]`;
  }
  if (Array.isArray(value)) return value.map(boundStrings);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, boundStrings(item as JsonValue)]));
  }
  return value;
}

export function toToolCallRecord(call: ToolCall, options: ToolCallRecordOptions = {}): ChatToolCallRecord {
  const argumentDigest = digestJsonValue(call.arguments);
  return {
    id: call.id,
    name: call.name,
    argumentKeys: Object.keys(call.arguments),
    argumentDigest,
    // The same masking the model-bound tool results get, so an audit sees what ran without the secrets in it.
    ...(options.recordArguments === false ? {} : { arguments: boundStrings(screenToolResultSecrets(call.arguments).value) as JsonObject })
  };
}

export function toolCallRecordsFromModelStreamEvent(
  event: ModelStreamEvent,
  options: ToolCallRecordOptions = {}
): readonly ChatToolCallRecord[] {
  const records: ChatToolCallRecord[] = [];
  if (event.kind === "model.stream.tool_call" && event.toolCall) {
    records.push(toToolCallRecord(event.toolCall, options));
  }
  if (event.kind === "model.stream.completed" && event.response?.toolCalls?.length) {
    for (const call of event.response.toolCalls) {
      records.push(toToolCallRecord(call, options));
    }
  }
  return records;
}

/**
 * A tool can finish without throwing yet say it failed: `{ ok: false, error }` is the repairable-result
 * shape (`web_fetch` returns it for a refused loopback or private address). The runtime records that as
 * `ok: true`, so a receipt showed a refusal as success. Return the tool's own reason when it did that.
 */
function reportedFailure(result: ToolResult): string | undefined {
  if (!result.ok || !isJsonObject(result.content)) return undefined;
  const content = result.content;
  return content["ok"] === false && typeof content["error"] === "string" ? content["error"] : undefined;
}

/** Maximum length of an emitted tool error string (matches MCP error cap). */
const RECORDED_TOOL_ERROR_MAX_CHARS = 512;

function screenAndBoundToolError(text: string): string {
  const screened = String(screenToolResultSecrets(text).value);
  return screened.length > RECORDED_TOOL_ERROR_MAX_CHARS
    ? `${screened.slice(0, RECORDED_TOOL_ERROR_MAX_CHARS)}...`
    : screened;
}

export function toToolResultRecord(result: ToolResult): ChatToolResultRecord {
  const reported = reportedFailure(result);
  const rawError = result.error ?? reported;
  const error = rawError !== undefined ? screenAndBoundToolError(rawError) : undefined;
  const rawSummary = toolResultSummary(
    error !== undefined && result.error !== undefined ? { ...result, error } : result,
    error
  );
  const summary = String(screenToolResultSecrets(rawSummary).value);
  const exitCode = shellExitCode(result);
  return {
    id: result.id,
    name: result.name,
    ok: result.ok && reported === undefined,
    summary,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(error !== undefined ? { error } : {}),
    ...withTrustRefusal(result.name, rawError)
  };
}

export function usageTokenCount(
  usage: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number } | undefined
): number | undefined {
  if (usage === undefined) {
    return undefined;
  }
  if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) {
    return usage.totalTokens;
  }
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
}

export function turnActionSignature(
  toolCalls: readonly ChatToolCallRecord[],
  toolResults: readonly ToolResult[] = []
): string {
  if (toolCalls.length > 0) {
    return toolCalls
      .map((call) => {
        const keys = [...call.argumentKeys].sort().join(",");
        const digest = call.argumentDigest !== undefined ? `#${call.argumentDigest}` : "";
        return `${call.name}(${keys})${digest}`;
      })
      .join(">");
  }

  if (toolResults.length === 0) {
    return "";
  }

  return toolResults
    .map((result) => {
      const outcome = result.ok ? "ok" : "failed";
      return `${result.name}:${outcome}#${digestJsonValue({
        ok: result.ok,
        summary: toolResultSummary(result)
      })}`;
    })
    .join(">");
}

export function turnMadeProgress(run: RunOutput, content: string): boolean {
  if (run.toolResults.length === 0) {
    return content.trim().length > 0;
  }
  return run.toolResults.some((result) => toolResultShowsProgress(result));
}

export function shouldEmitSentinel(status: SentinelStatus): boolean {
  return status.level !== "ok";
}

export function toChatSentinelRecord(status: SentinelStatus): ChatSentinelRecord {
  return {
    protocol: "omega-chat-sentinel/v0",
    level: status.level,
    summary: status.summary,
    repeatStreak: status.repeatStreak,
    stallStreak: status.stallStreak,
    totalTokens: status.totalTokens,
    totalCostUsd: Number(status.totalCostUsd.toFixed(6)),
    ...(status.recommendation !== undefined ? { recommendation: status.recommendation } : {}),
    ...(status.costBudgetNotice !== undefined ? { costBudgetNotice: status.costBudgetNotice } : {})
  };
}

/** `recommendation: false` leaves out the "type /stop" advice, for a one-shot whose chat has exited. */
export function renderSentinelCard(status: ChatSentinelRecord, options: { readonly recommendation?: boolean } = {}): string {
  const header = status.level === "alert"
    ? "  ⚠ sentinel alert"
    : status.level === "warn"
      ? "  ⚠ sentinel warning"
      : "  ◦ sentinel notice";
  const recommendation = status.recommendation !== undefined && options.recommendation !== false
    ? `\n  → ${status.recommendation}`
    : "";
  const costBudgetNotice = status.costBudgetNotice !== undefined ? `\n  ${status.costBudgetNotice}` : "";
  return `${header}: ${status.summary}${recommendation}${costBudgetNotice}\n`;
}

function toolResultShowsProgress(result: ToolResult): boolean {
  if (!result.ok) {
    return false;
  }
  const content = isJsonObject(result.content) ? result.content : {};
  switch (result.name) {
    case "file_write":
    case "file_delete":
    case "file_move":
      // These tools now report a structured refusal (a NUL in the content, a non-empty directory
      // without `recursive`, an occupied destination). A refusal is not progress.
      return content.ok !== false;
    case "terminal_exec":
      return numberField(content, "exitCode") === 0;
    case "file_read":
      return (stringField(content, "content") ?? "").trim().length > 0;
    case "file_list":
      return Array.isArray(content.entries) && content.entries.length > 0;
    case "file_search":
      return (numberField(content, "hits") ?? 0) > 0;
    default:
      return true;
  }
}

function toolResultSummary(result: ToolResult, screenedError?: string): string {
  if (!result.ok) {
    const scriptRefusal = orchestrationScriptGateRefusal(result.name, result.content);
    if (scriptRefusal !== undefined) return `refused · ${scriptRefusal.code}: ${scriptRefusal.message}`;
    return `failed: ${screenedError ?? result.error ?? "denied by sandbox"}`;
  }
  const outcome = isJsonObject(result.content) ? orchestrationScriptOutcomeLines(result.name, result.content) : [];
  if (outcome.length > 0) return outcome.join(": ");
  const reported = reportedFailure(result);
  if (reported !== undefined) {
    return `failed: ${screenedError ?? reported}`;
  }
  const content = isJsonObject(result.content) ? result.content : {};
  if (isElasticMemberToolResultName(result.name)) {
    const tool = stringField(content, "tool") ?? result.name.slice("elastic:".length);
    const subtask = stringField(content, "subtask");
    return `elastic ${tool}${subtask !== undefined ? ` · ${truncateText(oneLine(subtask), 120)}` : ""}`;
  }
  if (isSocietyMemberToolResultName(result.name)) {
    const tool = stringField(content, "tool") ?? result.name.slice("society:".length);
    const objective = stringField(content, "objective") ?? stringField(content, "subtaskId");
    return `society ${tool}${objective !== undefined ? ` · ${truncateText(oneLine(objective), 120)}` : ""}`;
  }
  const statusSummary = statusToolSummary(result.name, content);
  if (statusSummary !== undefined) {
    return statusSummary;
  }
  const exitCode = shellExitCode(result);
  if (exitCode !== undefined) return `exit ${exitCode}`;
  switch (result.name) {
    case "file_write":
      return `applied${numberField(content, "bytes") !== undefined ? ` ${numberField(content, "bytes")} bytes` : ""}`;
    case "terminal_exec":
      return `exit ${numberField(content, "exitCode") ?? "?"}`;
    case "file_read": {
      // A structured refusal (a binary file) is NOT a zero-line read. Summarizing it as one made
      // the tool card claim a success the tool never reported.
      if (content.ok === false) {
        return `refused · ${truncateText(oneLine(stringField(content, "error") ?? "unreadable"), 120)}`;
      }
      const lines = `read ${linesWord(readLineCount(content, stringField(content, "content") ?? ""))}`;
      const total = numberField(content, "totalLines");
      return content.truncated === true && total !== undefined
        ? `${lines} of ${total} · next offset ${numberField(content, "nextOffset") ?? "?"}`
        : lines;
    }
    case "file_move":
      return content.ok === false
        ? `refused · ${truncateText(oneLine(stringField(content, "error") ?? "not moved"), 120)}`
        : `${content.copied === true ? "copied" : "moved"} ${stringField(content, "from") ?? "?"} → ${stringField(content, "to") ?? "?"}`;
    case "file_list":
      return `${Array.isArray(content.entries) ? content.entries.length : 0} entries`;
    case "file_search":
      return `${numberField(content, "hits") ?? 0} hits · ${numberField(content, "files") ?? 0} files`;
    case "tool_search":
      return `${numberField(content, "count") ?? 0} ranked tools`;
    case "delegate_to_society":
      return stringField(content, "summary") ?? stringField(content, "message") ?? "society completed";
    case "continue_task_tree":
      return `${numberField(content, "startedCount") ?? 0} started · ${numberField(content, "deferredCount") ?? 0} deferred`;
    case "task_tree_receipts":
      return taskTreeReceiptSummary(content);
    case "inspect_task_tree": {
      const counts = taskTreeStatusCounts(content);
      const routes = taskTreeExecutionRouteSummary(content);
      return `task tree ${content.complete === true ? "complete" : "open"} · ${counts.done}/${counts.total} done · ${counts.ready} ready` +
        (routes !== undefined ? ` · ${routes}` : "");
    }
    case "drive_task_tree": {
      const finalStatus = jsonObjectField(content, "finalStatus");
      const counts = taskTreeStatusCounts(finalStatus);
      const routes = taskTreeExecutionRouteSummary(finalStatus);
      return societyUnverifiedSummary("drive_task_tree", content,
        `drive ${stringField(content, "stopReason") ?? "task tree"} · ${numberField(content, "stepCount") ?? 0} steps · ${counts.done}/${counts.total} done` +
        (routes !== undefined ? ` · ${routes}` : ""));
    }
    case "run_task_tree": {
      const drive = jsonObjectField(content, "drive");
      const finalStatus = jsonObjectField(drive, "finalStatus");
      const routes = taskTreeExecutionRouteSummary(finalStatus) ?? taskTreeExecutionRouteSummary(content);
      return societyUnverifiedSummary("run_task_tree", content,
        `run ${stringField(content, "stopReason") ?? "task tree"} · ${stringField(content, "phase") ?? "task tree"}` +
        (routes !== undefined ? ` · ${routes}` : ""));
    }
    case "advance_task_tree":
      return societyUnverifiedSummary("advance_task_tree", content, `advance ${stringField(content, "phase") ?? "task tree"}`);
    case "run_task_tree_society": {
      const rawNode = content.node;
      const node = rawNode !== undefined && isJsonObject(rawNode) ? stringField(rawNode, "id") : undefined;
      return societyUnverifiedSummary("run_task_tree_society", content, node !== undefined ? `society node ${node}` : "task-tree society");
    }
    case "run_task_tree_direct": {
      const rawNode = content.node;
      const node = rawNode !== undefined && isJsonObject(rawNode) ? stringField(rawNode, "id") : undefined;
      return node !== undefined ? `direct node ${node}` : "task-tree direct";
    }
    case "run_task_tree_elastic": {
      const rawNode = content.node;
      const node = rawNode !== undefined && isJsonObject(rawNode) ? stringField(rawNode, "id") : undefined;
      return node !== undefined ? `elastic node ${node}` : "task-tree elastic";
    }
    case "inspect_background_tasks":
      return content.mode === "list"
        ? `${backgroundInspectionTotal(content)} background tasks`
        : stringField(content, "id") !== undefined
          ? `task ${stringField(content, "id")} ${content.ok === true ? "ready" : stringField(content, "reason") ?? "not ready"}`
          : "background inspection";
    default:
      return "ok";
  }
}

function isElasticMemberToolResultName(name: string): boolean {
  return name.startsWith("elastic:");
}

function isSocietyMemberToolResultName(name: string): boolean {
  return name.startsWith("society:");
}

function backgroundInspectionTotal(content: JsonObject): number {
  const rawCounts = content.counts;
  const counts = rawCounts !== undefined && isJsonObject(rawCounts) ? rawCounts : {};
  return numberField(counts, "total") ?? 0;
}

/** The task-tree tools whose receipt is, or nests, a fixed-society node result. */
type TaskTreeSocietyReceiptName = "run_task_tree_society" | "advance_task_tree" | "drive_task_tree" | "run_task_tree";

/**
 * `unverified — <reason>` when a fixed-society node result in this receipt says its answer held a runnable block the
 * team's execution check did not run (`delegateResult.verification.verified: false`); undefined otherwise. A
 * `run_task_tree_society` receipt is one such result; `advance_task_tree`, `drive_task_tree` and `run_task_tree` nest
 * them (`nestedSocietyResults`). Distinct reasons are joined by "; ".
 */
function societyUnverifiedNote(name: TaskTreeSocietyReceiptName, content: JsonObject): string | undefined {
  const reasons = nestedSocietyResults(name, content).flatMap((society) => {
    const verification = jsonObjectField(jsonObjectField(society, "delegateResult"), "verification");
    return verification.verified === false ? [stringField(verification, "reason") ?? "not run"] : [];
  });
  return reasons.length > 0 ? `unverified — ${[...new Set(reasons)].join("; ")}` : undefined;
}

/**
 * The fixed-society node results a task-tree receipt carries: a `run_task_tree_society` receipt is one,
 * `advance_task_tree` holds one under `result`, `drive_task_tree` holds an advance receipt per step
 * (`steps[].result`), and `run_task_tree` holds its drive receipt under `drive`. A background, direct or elastic
 * result has no `delegateResult`, so it adds nothing.
 */
function nestedSocietyResults(name: TaskTreeSocietyReceiptName, content: JsonObject): readonly JsonObject[] {
  switch (name) {
    case "run_task_tree_society":
      return [content];
    case "advance_task_tree":
      return [jsonObjectField(content, "result")];
    case "drive_task_tree":
      return (Array.isArray(content.steps) ? content.steps : [])
        .flatMap((step) => isJsonObject(step) ? nestedSocietyResults("advance_task_tree", jsonObjectField(step, "result")) : []);
    case "run_task_tree":
      return nestedSocietyResults("drive_task_tree", jsonObjectField(content, "drive"));
  }
}

/** A task-tree card's detail, with the society unverified note (`societyUnverifiedNote`) on a line of its own. */
function societyUnverifiedCardDetail(name: TaskTreeSocietyReceiptName, content: JsonObject, detail: string): string {
  const note = societyUnverifiedNote(name, content);
  return note !== undefined ? `${detail}\n${note}` : detail;
}

/** A task-tree record summary, with ` · ` and the society unverified note (`societyUnverifiedNote`) appended. */
function societyUnverifiedSummary(name: TaskTreeSocietyReceiptName, content: JsonObject, summary: string): string {
  const note = societyUnverifiedNote(name, content);
  return note !== undefined ? `${summary} · ${note}` : summary;
}

function jsonObjectField(content: JsonObject, key: string): JsonObject {
  const value = content[key];
  return value !== undefined && isJsonObject(value) ? value : {};
}

function taskTreeStatusCounts(content: JsonObject): {
  readonly total: number;
  readonly done: number;
  readonly ready: number;
  readonly running: number;
} {
  const rawCounts = content.counts;
  const counts = rawCounts !== undefined && isJsonObject(rawCounts) ? rawCounts : {};
  return {
    total: numberField(counts, "total") ?? 0,
    done: numberField(counts, "done") ?? 0,
    ready: numberField(counts, "ready") ?? 0,
    running: numberField(counts, "running") ?? 0,
  };
}

function taskTreeReceiptSummary(content: JsonObject): string {
  const routes = taskTreeExecutionRouteSummary(content);
  const base = content.mode === "detail"
    ? `task-tree receipt ${stringField(content, "id") ?? stringField(content, "reason") ?? "detail"}`
    : `${numberField(content, "count") ?? 0} task-tree receipts`;
  return routes !== undefined ? `${base} · ${routes}` : base;
}

function taskTreeExecutionRouteSummary(content: JsonObject): string | undefined {
  return formatWorkflowTaskTreeExecutionRoutesSummary(
    workflowTaskTreeExecutionCapabilitiesFromJsonObjects([content]),
    {
      prefix: false,
      separator: " · ",
      style: "short",
    },
  );
}

function digestJsonValue(value: JsonValue): string {
  const canonical = JSON.stringify(canonicalJsonValue(value));
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

function canonicalJsonValue(value: JsonValue): JsonValue {
  if (value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalJsonValue);
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalJsonValue(value[key] as JsonValue);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return String(value);
  }
  return value;
}

function toolCallTarget(call: ToolCall): string {
  return stringArg(call.arguments, "path") ?? "";
}

function isToolSearchName(name: string): boolean {
  return name === "tool_search" || name.endsWith("_tool_search") || name.includes("tool_search");
}

function isDelegateName(name: string): boolean {
  return name === "delegate_to_society" || name.includes("delegate");
}

function isShellCommandName(name: string): boolean {
  return name === "terminal_exec" || name === "shell";
}

/** A finished shell command's exit code; a background job that is still running has none. */
function shellExitCode(result: ToolResult): number | undefined {
  return isShellCommandName(result.name) && isJsonObject(result.content)
    ? numberField(result.content, "exitCode")
    : undefined;
}

function commandTextFromArgs(call: ToolCall): string {
  if (call.name === "terminal_exec") {
    return commandLineFromArgs(call.arguments);
  }
  return stringArg(call.arguments, "command") ?? commandLineFromArgs(call.arguments);
}

function renderBulletLine(body: string): string {
  return renderBoundedLine("\n  ◦ ", body) + "\n";
}

function renderBoxHeader(kind: string, risk: string, title: string): string {
  return renderBoundedLine(`\n  ┌─ ${kind} · ${risk} ── `, title.length > 0 ? title : "(no target)", " ─┐") + "\n";
}

function renderBoxedResult(detail: string): string {
  const lines = excerptCardLines(detail, TOOL_CARD_ERROR_LINES);
  const first = lines[0] ?? "completed";
  const rest = lines.slice(1);
  return [
    renderBoundedLine("\n  │ ↳ ", first),
    ...rest.map((line) => renderBoundedLine("  │   ", line)),
    "  └─"
  ].join("\n") + "\n";
}

function renderFailedToolResult(name: string, message: string, options: ToolResultRenderOptions): string {
  const lines = excerptCardLines(message, maxCardLines(TOOL_CARD_ERROR_LINES, options));
  const first = lines[0] ?? "denied by sandbox";
  const rest = lines.slice(1);
  return [
    renderBoundedLine("\n  ↳ ", `${name} failed: ${first}`),
    ...rest.map((line) => renderBoundedLine("  │ ", line))
  ].join("\n") + "\n";
}

function renderCommandOutput(content: Record<string, unknown>, options: ToolResultRenderOptions): string {
  const stdout = typeof content.stdout === "string" ? content.stdout : undefined;
  const stderr = typeof content.stderr === "string" ? content.stderr : undefined;
  const lines = [
    ...excerptLabeledCardLines("out", stdout, maxCardLines(TOOL_CARD_OUTPUT_LINES, options)),
    ...excerptLabeledCardLines("err", stderr, maxCardLines(TOOL_CARD_OUTPUT_LINES, options))
  ];
  return lines.length > 0
    ? `\n${lines.map((line) => renderBoundedLine("  │ ", line)).join("\n")}`
    : "";
}

function maxCardLines(defaultMax: number, options: ToolResultRenderOptions): number {
  return options.verbose === true ? Number.MAX_SAFE_INTEGER : defaultMax;
}

function excerptLabeledCardLines(label: string, text: string | undefined, maxLines: number): string[] {
  return excerptCardLines(text ?? "", maxLines).map((line) => `${label}: ${line}`);
}

function excerptCardLines(text: string, maxLines: number): string[] {
  if (text.length === 0) {
    return [];
  }
  // QA #13: tool stdout/stderr is external text — strip escape/control sequences before it is boxed.
  const lines = sanitizeExternalTerminalText(text)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length <= maxLines) {
    return lines;
  }
  return [
    ...lines.slice(0, maxLines),
    `…  (${lines.length - maxLines} lines hidden — /verbose to expand)`
  ];
}

function renderBoundedLine(prefix: string, value: string, suffix = ""): string {
  const budget = Math.max(1, TOOL_CARD_MAX_WIDTH - visiblePrefixLength(prefix) - suffix.length);
  // Card bodies can carry tool/model-originated text (error messages, summaries); sanitize the VALUE
  // only — the prefix/suffix are Omega's own card chrome (QA #13).
  return `${prefix}${truncateToWidth(oneLine(sanitizeExternalTerminalText(value)), budget)}${suffix}`;
}

/**
 * Text that must reach the operator whole (an orchestration-script refusal and its next step), wrapped at word
 * boundaries to the card width, one bounded line per row, with no line limit. A word longer than a row is split.
 */
function wrapCardText(prefix: string, value: string): string[] {
  const width = Math.max(1, TOOL_CARD_MAX_WIDTH - visiblePrefixLength(prefix));
  const rows: string[] = [];
  let row = "";
  for (const word of oneLine(sanitizeExternalTerminalText(value)).split(" ").filter((part) => part.length > 0)) {
    let rest = word;
    while (rest.length > 0) {
      const candidate = row.length === 0 ? rest : `${row} ${rest}`;
      if (candidate.length <= width) {
        row = candidate;
        rest = "";
      } else if (row.length > 0) {
        rows.push(row);
        row = "";
      } else {
        rows.push(rest.slice(0, width));
        rest = rest.slice(width);
      }
    }
  }
  if (row.length > 0) rows.push(row);
  return rows.map((line) => `${prefix}${line}`);
}

function visiblePrefixLength(prefix: string): number {
  const newline = prefix.lastIndexOf("\n");
  return newline >= 0 ? prefix.length - newline - 1 : prefix.length;
}

function truncateToWidth(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  if (maxChars <= 1) {
    return "…";
  }
  return `${value.slice(0, maxChars - 1)}…`;
}

/** `1 line`, `2 lines`: the count of a file read, as a person writes it. */
function linesWord(count: number): string {
  return `${count} ${count === 1 ? "line" : "lines"}`;
}

/**
 * The lines a file read returned: its inclusive `startLine`..`endLine` window when the result has one, so a page that
 * ends on a blank line counts it; else the lines of its text.
 */
function readLineCount(content: JsonObject, text: string): number {
  const start = numberField(content, "startLine");
  const end = numberField(content, "endLine");
  return start !== undefined && end !== undefined ? Math.max(0, end - start + 1) : countLines(text);
}

/** `--json`: a `load_skill` refusal directory trust gave carries its `{ code, cause, next }` beside the error text. */
function withTrustRefusal(name: string, error: string | undefined): { readonly refusal?: { readonly code: string; readonly cause: string; readonly next: string } } {
  const refusal = loadSkillTrustRefusal(name, error, "line");
  return refusal !== undefined ? { refusal: { code: refusal.code, cause: refusal.cause, next: refusal.next } } : {};
}
