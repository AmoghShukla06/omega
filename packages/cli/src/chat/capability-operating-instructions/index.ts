import type { ToolDefinition } from "@omega/core";
import { browserCapabilityInstructions } from "./browser.js";
import { componentCapabilityInstructions } from "./components.js";
import { frameworkCapabilityInstructions } from "./framework.js";
import { generalCapabilityInstructions } from "./general.js";
import { harnessCapabilityInstructions } from "./harness.js";
import { identityCapabilityInstructions } from "./identity.js";
import { localDocumentCapabilityInstructions } from "./local-documents.js";
import { memoryCapabilityInstructions } from "./memory.js";
import { organismStatusCapabilityInstructions } from "./organism-status.js";
import { organismWorkflowPolicyInstructions } from "./organism-workflow.js";
import { realtimeCapabilityInstructions } from "./realtime.js";
import { safetyCapabilityInstructions } from "./safety.js";
import { societyCapabilityInstructions } from "./society.js";
import { taskTreeCapabilityInstructions } from "./task-tree.js";
import { taskTreeRoutingInstructions } from "./task-tree-routing.js";
import { toolingCapabilityInstructions } from "./tooling.js";
import { toolNames, type AvailableToolNames } from "./types.js";
import { webResearchCapabilityInstructions } from "./web-research.js";
import { workflowCapabilityInstructions } from "./workflow.js";

export interface ChatCapabilityInstructionOptions {
  /**
   * Whether the organism escalation guidance (workflow choice rubric, "escalate to run_task_tree")
   * is included. Omitted keeps the historical behaviour — included whenever the task-tree tools
   * are present — which is what `OMEGA_CHAT_TOOL_SURFACE=full` restores. The default core surface
   * passes `false` for the base prompt and `true` only on a request where the organism route is live.
   */
  readonly organismRoute?: boolean;
  /**
   * Registered tools withheld from this prompt's tool list until loaded. Non-empty adds one short
   * section naming what can be loaded through `tool_search`, instead of a section per organ.
   */
  readonly deferredToolNames?: Iterable<string>;
}

/** Every operating-instruction line for exactly `names`, in prompt order. */
export function chatCapabilityOperatingInstructionLines(
  names: AvailableToolNames,
  options: ChatCapabilityInstructionOptions = {},
): string[] {
  const input = { names };
  const organismRoute = options.organismRoute !== false;
  const deferredToolNames = [...(options.deferredToolNames ?? [])];
  return [
    ...identityCapabilityInstructions(input, { onDemand: deferredToolNames.length > 0 }),
    ...generalCapabilityInstructions(input),
    ...webResearchCapabilityInstructions(input),
    ...localDocumentCapabilityInstructions(input),
    ...memoryCapabilityInstructions(input),
    ...organismStatusCapabilityInstructions(input),
    ...toolingCapabilityInstructions(input),
    ...harnessCapabilityInstructions(input),
    ...frameworkCapabilityInstructions(input),
    ...societyCapabilityInstructions(input),
    ...workflowCapabilityInstructions(input),
    ...componentCapabilityInstructions(input),
    ...browserCapabilityInstructions(input),
    ...realtimeCapabilityInstructions(input),
    ...(organismRoute ? organismWorkflowPolicyInstructions(input) : []),
    ...(organismRoute ? taskTreeRoutingInstructions(input) : []),
    ...taskTreeCapabilityInstructions(input),
    ...safetyCapabilityInstructions(input),
    ...deferredToolInstructions(deferredToolNames),
  ];
}

export function chatCapabilityOperatingInstructions(
  tools: readonly ToolDefinition[],
  options: ChatCapabilityInstructionOptions = {},
): string {
  return chatCapabilityOperatingInstructionLines(toolNames(tools), options).join("\n");
}

/**
 * The lines a request gains when deferred tools are loaded into it: everything the loaded tools add
 * on top of the base prompt's lines. Computed as a difference of the SAME builder, so a family's
 * guidance has one source whether it is in the base prompt (`full`) or loaded on demand (`core`).
 */
export function loadedCapabilityInstructionLines(input: {
  readonly baseNames: AvailableToolNames;
  readonly loadedNames: AvailableToolNames;
  readonly organismRoute: boolean;
}): string[] {
  const base = new Set(chatCapabilityOperatingInstructionLines(input.baseNames, { organismRoute: false }));
  const combined = new Set([...input.baseNames, ...input.loadedNames]);
  return chatCapabilityOperatingInstructionLines(combined, { organismRoute: input.organismRoute })
    .filter((line) => !base.has(line));
}

const DEFERRED_FAMILY_LABELS: readonly (readonly [label: string, test: (name: string) => boolean])[] = [
  ["browser automation (`browser_open` and page actions)", (name) => name.startsWith("browser_")],
  [
    "task trees, background worktree lanes, and society delegation (`run_task_tree`, `start_background_task`, `delegate_to_society`)",
    (name) => /task_tree|background|society/u.test(name) && !name.endsWith("_status"),
  ],
  ["read-only status and diagnostic organs (`workflow_status`, `safety_status`, `tooling_status`, ...)", (name) => name.endsWith("_status")],
  ["PDF and spreadsheet extraction", (name) => name === "extract_pdf" || name === "extract_spreadsheet"],
  ["video/audio transcripts (`video_transcript`)", (name) => name === "video_transcript"],
  ["scheduling (`schedule_task`)", (name) => name === "schedule_task"],
  ["fan-out research and batch fetch (`wide_research`, `web_fetch_many`)", (name) => name === "wide_research" || name === "web_fetch_many"],
];

function deferredToolInstructions(names: readonly string[]): string[] {
  if (names.length === 0) return [];
  const labels = DEFERRED_FAMILY_LABELS.filter(([, test]) => names.some(test)).map(([label]) => label);
  const other = names.filter((name) => !DEFERRED_FAMILY_LABELS.some(([, test]) => test(name)));
  const otherLabel = other.length === 0
    ? []
    : other.length <= 6
      ? [`also ${other.map((name) => `\`${name}\``).join(", ")}`]
      : [`${other.length} more`];
  const families = [...labels, ...otherLabel].join("; ");
  return [
    "# Tools",
    "Your tool list holds the core coding and research tools; do focused work directly with them. More " +
    `registered tools load on demand: ${families}. When a task genuinely needs one, call \`tool_search\` ` +
    "with the capability (or `names` for exact tools); matches become callable on your next step.",
  ];
}

export { browserCapabilityInstructions } from "./browser.js";
export { generalCapabilityInstructions } from "./general.js";
export { identityCapabilityInstructions } from "./identity.js";
export { localDocumentCapabilityInstructions } from "./local-documents.js";
export { harnessCapabilityInstructions } from "./harness.js";
export { memoryCapabilityInstructions } from "./memory.js";
export { organismStatusCapabilityInstructions } from "./organism-status.js";
export { toolingCapabilityInstructions } from "./tooling.js";
export { webResearchCapabilityInstructions } from "./web-research.js";
export { frameworkCapabilityInstructions } from "./framework.js";
export { societyCapabilityInstructions } from "./society.js";
export { workflowCapabilityInstructions } from "./workflow.js";
export { componentCapabilityInstructions } from "./components.js";
export { realtimeCapabilityInstructions } from "./realtime.js";
export {
  ORGANISM_WORKFLOW_COMPLEXITY_SIGNALS,
  organismWorkflowPolicyInstructions,
  taskTreePlannerWorkflowRubric,
} from "./organism-workflow.js";
export { safetyCapabilityInstructions } from "./safety.js";
export { taskTreeCapabilityInstructions } from "./task-tree.js";
export { taskTreeRoutingInstructions } from "./task-tree-routing.js";
export { toolNames } from "./types.js";
export type {
  AvailableToolNames,
  CapabilityInstructionBuilder,
  CapabilityInstructionInput,
} from "./types.js";
