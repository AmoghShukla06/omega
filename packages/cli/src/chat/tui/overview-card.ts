import type { ChatWorkflowRouteOverride } from "../workflow-route-override.js";
import { BILL_SETTLES_FRAGMENT, INTERNAL_RATE_SUFFIX } from "../../spend-labels.js";
import { fmtCost, fmtTokens } from "./components/StatusBar.js";
import type { TuiStatus } from "./types.js";
import { workflowLiveHudChip } from "./workflow-live-chip.js";
import { workflowReceiptHudChip } from "./workflow-receipt-chip.js";

export interface TuiOverviewCardInput {
  readonly status: TuiStatus;
  readonly memoryFactCount: number | undefined;
  readonly forgedSkillCount: number;
  readonly society: {
    readonly mode: "AUTO" | "ON" | "OFF" | "ELASTIC";
    readonly depth?: number;
    readonly maxAgents?: number;
    readonly addressee?: string;
  };
  readonly taskCount: number;
  readonly workflowMode?: ChatWorkflowRouteOverride;
}

/**
 * The `/overview` card — "what is going on right now" in plain words. This is also where the
 * detail demoted from the status bar lives: provider id, reasoning effort, and session cost.
 */
export function renderTuiOverviewCard(input: TuiOverviewCardInput): string {
  const status = input.status;
  // A managed session's cost figure is the SERVER's meter at Omega's internal rate, not the invoice —
  // it must say so, because `omega account usage` can settle the same run at $0 (included/BYO). A
  // local session bills through no Omega ledger at all, so it makes neither claim.
  const managedMeter = status.managed !== undefined;
  const modelParts = [
    `${status.model}${status.providerId !== undefined && status.providerId.length > 0 ? ` (${status.providerId})` : ""}`,
    ...(status.mode !== undefined && status.mode.length > 0 ? [status.mode] : []),
    ...(status.effort !== undefined && status.effort.length > 0 ? [`effort ${status.effort}`] : []),
    ...(status.costPriced
      ? [`${fmtCost(status.costUsd)} this session${managedMeter ? ` ${INTERNAL_RATE_SUFFIX}` : ""}`]
      : []),
  ];
  return [
    "◇ Omega — session at a glance",
    `  model      ${modelParts.join(" · ")}`,
    ...(managedMeter && status.costPriced ? [`             ${BILL_SETTLES_FRAGMENT}`] : []),
    ...contextCompositionRows(status),
    `  routing    ${overviewRoutingLine(input)}   (/workflow)`,
    `  memory     ${input.memoryFactCount === undefined ? "—" : `${input.memoryFactCount} fact${input.memoryFactCount === 1 ? "" : "s"} remembered`}   (/memory)`,
    `  skills     ${input.forgedSkillCount} custom tool${input.forgedSkillCount === 1 ? "" : "s"} created   (/skills)`,
    `  agents     ${overviewAgentsLine(input.society)}   (/agents · /society-config)`,
    `  tasks      ${input.taskCount} running/scheduled   (/processes)`,
  ].join("\n");
}

/**
 * W1-01 — the context composition rows: how full the window is and WHAT fills it (system
 * instructions · pinned files · history · tool schemas). Token counts carry a `~` prefix while
 * they are chars/4 estimates; the `~` drops once provider-reported usage confirms the ledger.
 * Rows render only when the live controller has fed contextUsed/contextMax.
 */
function contextCompositionRows(status: TuiStatus): readonly string[] {
  if (status.contextMax === undefined || status.contextMax <= 0 || status.contextUsed === undefined) {
    return [];
  }
  const pct = Math.round((status.contextUsed / status.contextMax) * 100);
  const seg = status.contextSegments;
  // No segment feed → still an estimate (nothing has confirmed the numbers).
  const approx = seg?.estimated !== false;
  const tok = (n: number): string => `${approx ? "~" : ""}${fmtTokens(n)}`;
  const rows = [
    `  context    ${pct}% used — ${tok(status.contextUsed)} of ${fmtTokens(status.contextMax)} tokens   (/compact folds older turns)`,
  ];
  if (seg !== undefined) {
    rows.push(
      `             system ${tok(seg.system)} · pinned files ${tok(seg.pins)} · history ${tok(seg.history)} · tool schemas ${tok(seg.toolSchemas)}`
    );
  }
  return rows;
}

function overviewRoutingLine(input: TuiOverviewCardInput): string {
  const mode = input.workflowMode ?? input.status.workflowReceipt?.routeMode ?? "auto";
  const modeWord = displayWorkflowMode(mode);
  if (input.status.workflowReceipt !== undefined) {
    return `${modeWord} · last turn: ${workflowReceiptHudChip(input.status.workflowReceipt).label}`;
  }
  if (input.status.workflow !== undefined) {
    return `${modeWord} · ${workflowLiveHudChip(input.status.workflow).label}`;
  }
  return `${modeWord} — Omega picks a quick answer or a team per request · no routed turns yet`;
}

/** Plain display words for the workflow route override ids (command args keep the raw ids). */
function displayWorkflowMode(mode: string): string {
  switch (mode) {
    case "direct":
      return "direct answers";
    case "organism":
      return "planned tasks";
    case "society":
      return "fixed team";
    case "elastic":
      return "auto team";
    default:
      return "auto";
  }
}

function overviewAgentsLine(society: TuiOverviewCardInput["society"]): string {
  return [
    displaySocietyMode(society.mode),
    ...(society.depth !== undefined ? [`depth ${society.depth}`] : []),
    ...(society.maxAgents !== undefined ? [`up to ${society.maxAgents} agents`] : []),
    ...(society.addressee !== undefined ? [`talking to ${society.addressee}`] : []),
  ].join(" · ");
}

function displaySocietyMode(mode: TuiOverviewCardInput["society"]["mode"]): string {
  switch (mode) {
    case "AUTO":
      return "auto";
    case "ON":
      return "always on";
    case "ELASTIC":
      return "auto team";
    default:
      return "off";
  }
}
