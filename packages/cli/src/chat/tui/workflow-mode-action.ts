import {
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
  describeChatWorkflowRouteOverride,
  workflowOverrideSocietyRouting,
  type ChatWorkflowRouteOverride,
} from "../workflow-route-override.js";

/** Plain-English name for each route, so the picker reads for non-engineers (not just the internal token). */
const WORKFLOW_ROUTE_PLAIN_LABELS: Readonly<Record<ChatWorkflowRouteOverride, string>> = {
  auto: "smart default",
  direct: "direct answer",
  organism: "full Omega task tree",
  society: "fixed society",
  elastic: "elastic society",
};

export interface TuiWorkflowModeGuideItem {
  readonly mode: ChatWorkflowRouteOverride;
  readonly command: string;
  readonly label: string;
  readonly useWhen: string;
  readonly runs: string;
  readonly inspect: string;
}

const WORKFLOW_MODE_GUIDE: Readonly<Record<ChatWorkflowRouteOverride, TuiWorkflowModeGuideItem>> = {
  auto: {
    mode: "auto",
    command: "/workflow auto",
    label: "smart default",
    useWhen: "default for mixed work; every turn answers directly unless it asks for the task tree or the team",
    runs: "direct answer; say \"use the task tree\" or \"use the team\" to distribute one task (OMEGA_CHAT_ORGANISM_AUTO=1 routes complex work automatically)",
    inspect: "/now · /route last --json",
  },
  direct: {
    mode: "direct",
    command: "/workflow direct",
    label: "just answer",
    useWhen: "narrow questions, tiny edits, or status replies where splitting the work would slow the turn down",
    runs: "one agent answers; no task tree and no team",
    inspect: "/route last --json",
  },
  organism: {
    mode: "organism",
    command: "/workflow organism",
    label: "full Omega task tree",
    useWhen: "work that spans many files or several steps and gains from being split up",
    runs: "Omega splits the task into a tree of smaller tasks, runs them, and checks and merges the results",
    inspect: "/task-tree --json · /tasks --json · /route last --json",
  },
  society: {
    mode: "society",
    command: "/workflow society",
    label: "fixed society",
    useWhen: "reviews, debates, or answers that gain from several points of view",
    runs: "a fixed team of agents works on it and gives one merged answer; a large task is split into a tree first",
    inspect: "/society --json · /agents --json · /route last --json",
  },
  elastic: {
    mode: "elastic",
    command: "/workflow elastic",
    label: "elastic society",
    useWhen: "large work, or work whose size is not known yet",
    runs: "Omega splits the task into a tree, sizes the team to it, works in parallel, and gives one merged answer",
    inspect: "/task-tree --json · /society --json · /route last --json",
  },
};

export function workflowModeGuideItems(): readonly TuiWorkflowModeGuideItem[] {
  return CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER.map((mode) => WORKFLOW_MODE_GUIDE[mode]);
}

export function workflowModeOptionsLine(): string {
  return CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER.map((mode) => `${mode} (${WORKFLOW_ROUTE_PLAIN_LABELS[mode]})`).join(" · ");
}

function workflowModeCurrentLine(current: ChatWorkflowRouteOverride | undefined): string {
  if (current === undefined) {
    return "current: auto (default)";
  }
  return `current: ${describeChatWorkflowRouteOverride(current)}`;
}

function workflowModeGuideLines(selected?: ChatWorkflowRouteOverride): readonly string[] {
  return workflowModeGuideItems().map((item) => {
    const marker = item.mode === selected ? "*" : "-";
    return `${marker} ${item.mode.padEnd(8)} ${item.label} | use: ${item.useWhen} | next task: ${item.runs} | inspect: ${item.inspect}`;
  });
}

export function renderWorkflowModeInspect(current: ChatWorkflowRouteOverride | undefined): string {
  return [
    "workflow routing — how the next task runs",
    `  ${workflowModeCurrentLine(current)}`,
    `  options: ${workflowModeOptionsLine()}`,
    "  default: answers directly; the task tree or team runs only when you ask for it",
    "  full Omega: /workflow organism splits a task into a tree, /workflow elastic also sizes the team to it",
    "  modes:",
    ...workflowModeGuideLines(current).map((line) => `  ${line}`),
    "  continue parked work: /task-tree drive --route elastic",
    "  change: /workflow <mode> · inspect: /now · /route last --json",
  ].join("\n");
}

export function renderWorkflowModeSetReceipt(mode: ChatWorkflowRouteOverride): string {
  const item = WORKFLOW_MODE_GUIDE[mode];
  return [
    `workflow -> ${describeChatWorkflowRouteOverride(mode)}`,
    `selected: ${item.command} (${item.label})`,
    `use when: ${item.useWhen}`,
    `next task: ${item.runs}`,
    `inspect after: ${item.inspect}`,
    ...(mode === "organism" || mode === "society" || mode === "elastic"
      ? ["continue parked work: /task-tree drive --route elastic · see what ran: /home --json"]
      : []),
    `switch modes: ${workflowModeOptionsLine()}`,
  ].join("\n");
}

export function workflowModeUiRoutingState(mode: ChatWorkflowRouteOverride): {
  readonly societyMode: boolean;
  readonly societyAuto: boolean;
} {
  const routing = workflowOverrideSocietyRouting(mode);
  return {
    // The chip reflects an explicit society route; auto (the launch default) has none.
    societyMode: routing.societyModeOn,
    societyAuto: routing.societyAutoMode,
  };
}
