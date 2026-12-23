import type { ChatBackgroundTaskStatus } from "./background-tasks.js";
import { receiptCellWidth } from "./tui/receipt-layout.js";
import type { ChatProfileSelection } from "./types.js";

export interface ChatStatuslineCost {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  readonly priced: boolean;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly cacheHitRate?: number;
}

export interface ChatStatuslineBackgroundTask {
  readonly status: ChatBackgroundTaskStatus;
}

export interface ChatStatuslineModeState {
  readonly effort: string;
  readonly raw?: boolean;
  readonly verbose?: boolean;
  readonly keymap?: string;
}

export interface ChatStatuslineAgentState {
  readonly id: string;
  readonly active?: string;
}

export interface ChatStatuslineMemoryState {
  readonly scope: string;
  readonly source?: string;
}

export type ChatStatuslineReadiness = "ready" | "attention" | "blocked";
export type ChatStatuslineResponseStatus = "queued" | "running" | "streaming" | "retrying" | "ready" | "blocked" | "recovery";

export interface ChatStatuslineLearningState {
  readonly enabled: boolean;
  readonly readiness?: ChatStatuslineReadiness;
}

export interface ChatStatuslineQueueState {
  readonly active?: boolean;
  readonly queued: number;
  readonly nextTurnInputs: number;
  readonly afterTurnCommands: number;
  readonly loopCommands?: number;
}

export interface ChatStatuslineInput {
  readonly sessionId: string;
  readonly projectId: string;
  readonly model: string;
  readonly profile?: ChatProfileSelection;
  readonly providerId: string;
  readonly turn: number;
  readonly historyMessages: number;
  readonly pinnedContexts: number;
  readonly cost: ChatStatuslineCost;
  readonly backgroundTasks: readonly ChatStatuslineBackgroundTask[];
  readonly mode?: ChatStatuslineModeState;
  readonly agent?: ChatStatuslineAgentState;
  readonly memory?: ChatStatuslineMemoryState;
  readonly learning?: ChatStatuslineLearningState;
  readonly queue?: ChatStatuslineQueueState;
  readonly responseStatus?: ChatStatuslineResponseStatus;
  readonly responseDetail?: string;
  readonly gitBranch?: string;
  readonly maxWidth?: number;
}

interface StatuslinePart {
  readonly text: string;
  readonly priority: number;
  readonly required: boolean;
}

type CompactStatuslineStyle = "labeled" | "terse";

const STATUSLINE_PREFIX = "status: ";
const STATUSLINE_SEPARATOR = " | ";

export function renderChatStatusline(input: ChatStatuslineInput): string {
  const tokenTotal = input.cost.inputTokens + input.cost.outputTokens;
  const background = summarizeBackgroundTasks(input.backgroundTasks);
  const model = compactModel(input.model, input.providerId);
  const parts = [
    statuslinePart(`turn=${input.turn}`, 70),
    ...optionalStatuslineParts([
      [formatResponseStatusChip(input.responseStatus, input.responseDetail), 110, true],
      [formatModeChip(input.mode), 50],
      [formatAgentChip(input.agent), 60],
      [formatMemoryChip(input.memory), 20],
      [formatQueueChip(input.queue), 105],
      [formatLearningChip(input.learning), 100, true]
    ]),
    statuslinePart(`model=${model}`, 100, true),
    statuslinePart(`session=${input.sessionId}`, 95, true),
    statuslinePart(`project=${input.projectId}`, 40),
    ...optionalStatuslineParts([
      [formatProfileChip(input.profile), 45],
      [formatBranchChip(input.gitBranch), 85]
    ]),
    statuslinePart(`ctx=${input.historyMessages}msg/${input.pinnedContexts}pin`, 90, true),
    statuslinePart(`tok=${tokenTotal}`, 30),
    ...optionalStatuslineParts([[formatCacheChip(input.cost), 25]]),
    statuslinePart(input.cost.priced ? `cost=$${input.cost.usd.toFixed(4)}` : "cost=n/a", 0),
    statuslinePart(`bg=${background}`, 10)
  ];
  return `${renderStatusline(parts, input, model)}\n`;
}

function compactModel(model: string, providerId: string): string {
  return providerId.length > 0 && providerId !== model ? `${model}@${providerId}` : model;
}

function summarizeBackgroundTasks(tasks: readonly ChatStatuslineBackgroundTask[]): string {
  if (tasks.length === 0) {
    return "0";
  }
  const counts = new Map<ChatBackgroundTaskStatus, number>();
  for (const task of tasks) {
    counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
  }
  return (["running", "done", "failed", "stale", "cancelled"] as const)
    .flatMap((status) => {
      const count = counts.get(status) ?? 0;
      return count > 0 ? [`${status}:${count}`] : [];
    })
    .join(",");
}

function formatModeChip(mode: ChatStatuslineModeState | undefined): string | undefined {
  if (mode === undefined) {
    return undefined;
  }
  const effort = compactChipValue(mode.effort);
  if (effort === undefined) {
    return undefined;
  }
  const flags = [
    mode.raw === true ? "raw" : undefined,
    mode.verbose === true ? "verbose" : undefined,
    mode.keymap !== undefined && mode.keymap !== "default" ? compactChipValue(mode.keymap, 12) : undefined
  ].filter((value): value is string => value !== undefined);
  return `mode=${[effort, ...flags].join("/")}`;
}

function formatAgentChip(agent: ChatStatuslineAgentState | undefined): string | undefined {
  if (agent === undefined) {
    return undefined;
  }
  const active = agent.active !== undefined ? compactChipValue(agent.active) : undefined;
  const id = compactChipValue(agent.id);
  const value = active ?? id;
  return value === undefined ? undefined : `agent=${value}`;
}

function formatCacheChip(cost: ChatStatuslineCost): string | undefined {
  const read = normalizeStatuslineCount(cost.cacheReadInputTokens);
  const write = normalizeStatuslineCount(cost.cacheWriteInputTokens);
  if (read === 0 && write === 0) return undefined;
  const hitRate = cost.cacheHitRate ?? (cost.inputTokens > 0 ? Math.min(1, read / cost.inputTokens) : undefined);
  const hit = hitRate === undefined ? "" : `/${Math.round(hitRate * 100)}%`;
  return `cache=${read}r/${write}w${hit}`;
}

function formatMemoryChip(memory: ChatStatuslineMemoryState | undefined): string | undefined {
  if (memory === undefined) {
    return undefined;
  }
  const scope = compactChipValue(memory.scope);
  if (scope === undefined) {
    return undefined;
  }
  const source = memory.source !== undefined ? compactChipValue(memory.source, 12) : undefined;
  return `mem=${source === undefined ? scope : `${scope}/${source}`}`;
}

function formatLearningChip(learning: ChatStatuslineLearningState | undefined): string | undefined {
  if (learning === undefined) {
    return undefined;
  }
  const state = learning.enabled ? "on" : "off";
  return learning.readiness === undefined ? `learn=${state}` : `learn=${state}/${learning.readiness}`;
}

function formatQueueChip(queue: ChatStatuslineQueueState | undefined): string | undefined {
  if (!shouldShowQueueChip(queue)) {
    return undefined;
  }
  const queued = normalizeStatuslineCount(queue.queued);
  const inputs = normalizeStatuslineCount(queue.nextTurnInputs);
  const commands = normalizeStatuslineCount(queue.afterTurnCommands) + normalizeStatuslineCount(queue.loopCommands);
  const active = queue.active === true ? "active:" : "";
  return `queue=${active}${queued}/${inputs}next/${commands}cmd`;
}

function formatResponseStatusChip(
  status: ChatStatuslineResponseStatus | undefined,
  detail: string | undefined
): string | undefined {
  if (status === undefined) {
    return undefined;
  }
  const displayStatus = statuslineDisplayStatus(status, detail);
  const compactDetail = detail !== undefined ? compactChipValue(detail, 18) : undefined;
  return compactDetail === undefined ? `status=${displayStatus}` : `status=${displayStatus}/${compactDetail}`;
}

function statuslineDisplayStatus(
  status: ChatStatuslineResponseStatus,
  detail: string | undefined
): ChatStatuslineResponseStatus {
  if (status === "blocked" && (detail === "failed" || detail === "interrupted")) {
    return "recovery";
  }
  return status;
}

function formatCompactLearningChip(
  learning: ChatStatuslineLearningState | undefined,
  style: CompactStatuslineStyle
): string | undefined {
  if (learning === undefined) {
    return undefined;
  }
  const label = style === "labeled" ? "state=" : "st=";
  if (learning.readiness === undefined) {
    return `learn=${learning.enabled ? "on" : "off"}`;
  }
  return `${label}${learning.readiness === "attention" ? "attn" : learning.readiness}`;
}

function statuslinePart(text: string, priority: number, required = false): StatuslinePart {
  return { text, priority, required };
}

function formatProfileChip(profile: ChatProfileSelection | undefined): string | undefined {
  // The default profile, chosen by nobody, is the common case and says nothing.
  if (profile === undefined || profile.source === "default") {
    return undefined;
  }
  const name = compactChipValue(profile.name, 18);
  const source = compactChipValue(profile.source, 10);
  return name === undefined || source === undefined ? undefined : `profile=${name}/${source}`;
}

function formatBranchChip(branch: string | undefined): string | undefined {
  if (branch === undefined || branch.length === 0) {
    return undefined;
  }
  const value = compactChipValue(branch, 24);
  return value === undefined ? undefined : `branch=${value}`;
}
function optionalStatuslineParts(
  parts: readonly (readonly [string | undefined, number, boolean?])[]
): StatuslinePart[] {
  return parts.flatMap(([text, priority, required]) => {
    return text === undefined ? [] : [statuslinePart(text, priority, required ?? false)];
  });
}

function compactChipValue(value: string, maxLength = 24): string | undefined {
  const normalized = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, "-")
    .replace(/\|/g, "/")
    .trim();
  if (normalized.length === 0) {
    return undefined;
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  if (maxLength <= 3) {
    return normalized.slice(0, maxLength);
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function truncateStatusline(line: string, maxWidth: number | undefined): string {
  if (maxWidth === undefined || maxWidth <= 0 || line.length <= maxWidth) {
    return line;
  }
  if (maxWidth <= 3) {
    return ".".repeat(maxWidth);
  }
  return `${line.slice(0, maxWidth - 3)}...`;
}

function renderStatusline(parts: readonly StatuslinePart[], input: ChatStatuslineInput, model: string): string {
  const maxWidth = input.maxWidth;
  // Unbounded output is the existing pipe/script contract: preserve its bytes.
  if (maxWidth === undefined || maxWidth <= 0) {
    return joinStatuslineParts(parts);
  }
  const humanParts = parts.filter((part) =>
    !(part.text.startsWith("model=") && model.trim().length === 0) &&
    !(part.text.startsWith("session=") && input.sessionId.trim().length === 0)
  );
  const fullLine = joinStatuslineParts(humanParts);
  if (receiptCellWidth(fullLine) <= maxWidth) {
    return fullLine;
  }

  let retained = [...humanParts];
  const removable = [...retained]
    .filter((part) => !part.required)
    .sort((left, right) => left.priority - right.priority);
  for (const part of removable) {
    retained = retained.filter((candidate) => candidate !== part);
    const candidateLine = joinStatuslineParts(retained);
    if (receiptCellWidth(candidateLine) <= maxWidth) {
      return candidateLine;
    }
  }

  const compactLine = joinStatuslineParts(buildCompactRequiredParts(input, model, "labeled"));
  if (receiptCellWidth(compactLine) <= maxWidth) {
    return compactLine;
  }
  // Keep whole fields in priority order. An oversized model must not consume the
  // space a complete session could use, or leave an empty/mid-value identifier.
  const fitting: StatuslinePart[] = [];
  for (const part of buildCompactRequiredParts(input, model, "terse")) {
    if (receiptCellWidth(joinStatuslineParts([...fitting, part])) <= maxWidth) {
      fitting.push(part);
    }
  }
  return truncateStatusline(joinStatuslineParts(fitting), maxWidth);
}

function buildCompactRequiredParts(
  input: ChatStatuslineInput,
  model: string,
  style: CompactStatuslineStyle
): StatuslinePart[] {
  const labels = style === "labeled"
    ? { model: "model=", session: "session=", context: "ctx=" }
    : { model: "m=", session: "s=", context: "ctx=" };
  const responseStatus = formatResponseStatusChip(input.responseStatus, input.responseDetail);
  const state = formatCompactLearningChip(input.learning, style);
  const ctx = `${labels.context}${input.historyMessages}/${input.pinnedContexts}`;
  const modelValue = compactChipValue(model.trim(), model.length);
  const sessionValue = compactChipValue(input.sessionId.trim(), input.sessionId.length);
  return [
    ...(responseStatus === undefined ? [] : [statuslinePart(responseStatus, 110, true)]),
    ...(state === undefined ? [] : [statuslinePart(state, 100, true)]),
    ...(modelValue === undefined ? [] : [statuslinePart(`${labels.model}${modelValue}`, 100, true)]),
    ...(sessionValue === undefined ? [] : [statuslinePart(`${labels.session}${sessionValue}`, 95, true)]),
    statuslinePart(ctx, 90, true)
  ];
}

function shouldShowQueueChip(queue: ChatStatuslineQueueState | undefined): queue is ChatStatuslineQueueState {
  if (queue === undefined) {
    return false;
  }
  return queue.active === true || normalizeStatuslineCount(queue.queued) > 0;
}

function normalizeStatuslineCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

function joinStatuslineParts(parts: readonly StatuslinePart[]): string {
  return joinStatuslineText(parts.map((part) => part.text));
}

function joinStatuslineText(parts: readonly string[]): string {
  return `${STATUSLINE_PREFIX}${parts.join(STATUSLINE_SEPARATOR)}`;
}
