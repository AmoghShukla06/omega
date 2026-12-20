import { societyLaunchSpendCapFromBudgets, type SocietyLaunchSpendCap } from "../../society/society-launch-card.js";
import type { SocietyRunBudgetLimits } from "../../society/run-budget.js";

export type TuiSocietyModeReceiptMode = "on" | "off" | "auto" | "elastic";
export type TuiSocietyRoutingReceiptMode = "ON" | "OFF" | "AUTO" | "ELASTIC";

/** Build the launch-card cap from the same limits the running society will enforce. */
export function societyLaunchCapForTui(input: {
  readonly runBudget?: SocietyRunBudgetLimits;
  readonly hardBudgetUsd?: number;
}): SocietyLaunchSpendCap | undefined {
  return societyLaunchSpendCapFromBudgets(input);
}

export interface TuiSocietyRoutingReceiptInput {
  readonly mode: TuiSocietyRoutingReceiptMode;
  readonly depth?: number;
  readonly maxAgents?: number;
  readonly addressee?: string;
  /** Shown only when the opt-in member copies are on. */
  readonly memberCopies?: boolean;
}

export function renderSocietyModeSetReceipt(mode: TuiSocietyModeReceiptMode): string {
  const summary = societyModeSummary(mode);
  return [
    `society mode -> ${summary.mode}`,
    `live lane: ${summary.liveLane}`,
    `full organism: ${summary.fullOrganism}`,
    "task distribution: /task-tree run <task> --route elastic | /task-tree drive --route elastic",
    "inspect: /society --json | /agents --json | /route last --json",
  ].join("\n");
}

export function renderSocietyConfigInspect(input: TuiSocietyRoutingReceiptInput): string {
  return [
    "society config",
    `  routing: ${societyRoutingDescription(input.mode)}${input.addressee !== undefined ? ` | talking to ${input.addressee}` : ""}`,
    `  depth: ${input.depth ?? "engine default"}${input.depth !== undefined ? " recursion levels" : ""}`,
    `  agents: ${input.maxAgents !== undefined ? `up to ${input.maxAgents}` : "engine default"}`,
    ...(input.memberCopies === true ? ["  member copies: on (members work in their own copies; one approval card before the workspace changes)"] : []),
    "  full organism routes: /workflow elastic | /workflow society",
    "  task distribution: /task-tree run <task> --route elastic | /task-tree drive --route elastic",
    "  inspect: /society --json | /agents --json | /route last --json",
    "  change: /society-config depth <0-4> | /society-config agents <n>",
  ].join("\n");
}

export function renderSocietyConfigSetReceipt(input: {
  readonly field: "depth" | "agents";
  readonly value: number;
}): string {
  const label = input.field === "depth" ? "society depth" : "society agent budget";
  const value = input.field === "depth"
    ? `${input.value} recursion level${input.value === 1 ? "" : "s"}`
    : `up to ${input.value} agents`;
  return [
    `${label} -> ${value}`,
    "applies to the next fixed or elastic society turn",
    "full organism routes: /workflow elastic | /workflow society",
    "inspect: /society --json | /agents --json",
  ].join("\n");
}

function societyModeSummary(mode: TuiSocietyModeReceiptMode): {
  readonly mode: TuiSocietyRoutingReceiptMode;
  readonly liveLane: string;
  readonly fullOrganism: string;
} {
  switch (mode) {
    case "on":
      return {
        mode: "ON",
        liveLane: "fixed society team for direct team turns; one input, one merged answer",
        fullOrganism: "/workflow society proves the fixed-society task-tree lane",
      };
    case "off":
      return {
        mode: "OFF",
        liveLane: "direct single-coordinator turns unless /workflow selects organism or society",
        fullOrganism: "/workflow elastic or /workflow organism still starts task distribution when needed",
      };
    case "auto":
      return {
        mode: "AUTO",
        liveLane: "gate chooses direct, fixed society, or elastic society per turn",
        fullOrganism: "/workflow elastic uses adaptive task distribution; /workflow society forces fixed-society task distribution",
      };
    case "elastic":
      return {
        mode: "ELASTIC",
        liveLane: "adaptive fork-join society for direct team turns; one merged answer",
        fullOrganism: "/workflow elastic routes complex work through run_task_tree with elastic society",
      };
  }
}

function societyRoutingDescription(mode: TuiSocietyRoutingReceiptMode): string {
  switch (mode) {
    case "ON":
      return "ON fixed society lane";
    case "OFF":
      return "OFF direct lane unless workflow overrides";
    case "AUTO":
      return "AUTO gate decides direct/fixed/elastic per turn";
    case "ELASTIC":
      return "ELASTIC adaptive fork-join lane";
  }
}

/** The receipt of `/society-config member-copies on|off`. */
export function renderSocietyMemberCopiesSetReceipt(on: boolean): string {
  return [
    `society member copies -> ${on ? "on" : "off"}`,
    on
      ? "the next society turn's members change files and run commands in their own copies under .omega/society-copies; each write and command asks for approval, and one card shows the diff before anything reaches the workspace"
      : "society members are read-only; a task that changes files or runs commands is answered by one agent",
    "applies to the next fixed society turn and to society nodes of /task-tree",
    "inspect: /society-config",
  ].join("\n");
}
