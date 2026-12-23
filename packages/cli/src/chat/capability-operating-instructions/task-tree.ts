import type { CapabilityInstructionInput } from "./types.js";
import { omegaTaskDistributionInventory } from "../task-distribution-catalog.js";
import { omegaTaskTreeCoreInventory } from "../task-tree-core-catalog.js";

export function taskTreeCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  const taskTree = omegaTaskTreeCoreInventory(names);
  const distribution = omegaTaskDistributionInventory(names);
  const lines: string[] = [];
  if (names.has("plan_task_tree")) {
    lines.push("For complex work that needs an explicit dependency tree before execution, call `plan_task_tree`; it plans nodes, waves, and lane hints only, and does not verify or run subtasks.");
  }
  if (taskTree.organismEntrypoints.includes("run_task_tree")) {
    lines.push("For a new complex task that should start now, prefer `run_task_tree`; it plans, dispatches dependency-ready background lanes, drives ready direct coordinator nodes through `run_task_tree_direct` when available, and drives ready society nodes when no background lane is running yet.");
  }
  if (
    taskTree.organismEntrypoints.includes("dispatch_task_tree") &&
    taskTree.organismEntrypoints.includes("drive_task_tree") &&
    !taskTree.organismEntrypoints.includes("run_task_tree")
  ) {
    lines.push("For complex work that should start now, call `dispatch_task_tree` first; after it returns, use `drive_task_tree` with that dispatch receipt in the same turn, or `latest:true`/`receiptId` in later turns. Do not re-plan when a durable receipt exists.");
  } else if (taskTree.organismEntrypoints.includes("dispatch_task_tree")) {
    lines.push("Use `dispatch_task_tree` instead of `run_task_tree` only when you need the lower-level first-wave dispatch receipt/control path; after it returns, use `drive_task_tree` rather than manual society choreography.");
  }
  if (names.has("task_tree_receipts")) {
    lines.push(
      "Use `task_tree_receipts` only when you need to inspect or choose among durable task-tree receipts; its " +
      "summaries include `laneMix`, `organCoverage`, `preflightAudit`, and `executionCapabilities` when available, " +
      "and you should not re-plan just because the original dispatch receipt has scrolled out of context.",
    );
    lines.push(
      "For recovered full Omega organism/chat-OS receipts, treat partial `executionCapabilities.routes` as remaining " +
      "route evidence: do not claim full background/direct/society execution until background, direct, and an elastic " +
      "or delegated society route are visible or explicitly out of scope.",
    );
  }
  if (taskTree.coreTools.includes("inspect_task_tree")) {
    lines.push(
      "Use `inspect_task_tree` before claiming task-tree progress or choosing a lower-level step; it shows which " +
      "nodes are done, running, ready, waiting, or blocked from the latest durable receipt without starting work, " +
      "includes `laneMix` counts for background/society/direct coverage, and includes `organCoverage` counts for " +
      "external research, runtime organs, capability map, connector apps, and full-stack organ coverage when those nodes exist. " +
      "When `readySocietyParallelTeamRoutes` is present, prefer `advance_task_tree`/`drive_task_tree` with route `society`; " +
      "use route `auto` only as an explicit fixed-society compatibility escape. Either path seeds those listed `parallelTeams`.",
    );
    lines.push(
      "For full Omega organism/chat-OS work, treat partial `laneMix.fullOrganismLaneMix:false` as remaining " +
      "integration evidence: do not claim the three-lane organism breakdown is covered until background, society, " +
      "and direct lane evidence is present or explicitly out of scope.",
    );
    lines.push(
      "For full Omega organism/chat-OS work, treat partial `organCoverage.fullStackOrganCoverage:false` as remaining " +
      "integration evidence: do not claim the full stack is covered until external-research and runtime-organ work " +
      "is present or explicitly out of scope.",
    );
  }
  if (taskTree.coreTools.includes("drive_task_tree")) {
    lines.push("Prefer `drive_task_tree` over manually chaining task-tree tools when the tree should keep moving; it performs a bounded inspect-and-advance loop, stops when background work is running or blocked, and still never replans, merges, or claims verification.");
  }
  if (taskTree.organismEntrypoints.includes("run_task_tree") || taskTree.coreTools.includes("drive_task_tree") || taskTree.organismEntrypoints.includes("advance_task_tree")) {
    lines.push(
      "When you intentionally route a ready society node through delegated fixed society and the work has " +
      "independent isolated or merge-gated approaches, pass `parallelTeams` (any number of short team goals, with " +
      "`depth` 2+) so chat seeds real parallel root sub-societies instead of only a flat role roster.",
    );
  }
  if (taskTree.coreTools.length > 0 && distribution.background.tools.includes("request_background_merge")) {
    lines.push(
      "If `run_task_tree`, `drive_task_tree`, or `inspect_task_tree` returns `merge_pending`, do not answer final yet; " +
      "immediately call `request_background_merge` in the same tool loop with the listed background task id, then follow " +
      "its mergePrompt in the same governed turn. Downstream society evidence is not proof of merged code.",
    );
  }
  if (taskTree.coreTools.includes("drive_task_tree") && names.has("schedule_task")) {
    lines.push(
      "When `run_task_tree` or `drive_task_tree` returns a `continuationHint`, use `schedule_task` with exactly " +
      "`continuationHint.scheduleTask.input` if the user asked for autonomous/ongoing work or the organism run " +
      "needs to resume after background lanes finish; this remains approval-gated and must not bypass safety.",
    );
  }
  if (taskTree.organismEntrypoints.includes("advance_task_tree")) {
    lines.push("Use `advance_task_tree` when you need one explicit governed task-tree step: pass the dispatch receipt directly, or use `latest:true`/`receiptId` to recover a durable receipt. It starts newly unblocked background lanes first, then runs ready direct coordinator nodes through the direct path, runs a contracted society node over workstream nodes (Omega's own workstream plan's society integration, or a planner's society node that is not an integrator or recommendation) through delegated fixed society when `parallelTeams` derive, and otherwise uses elastic fork-join for ready society nodes by default.");
  }
  if (names.has("continue_task_tree")) {
    lines.push("Use `continue_task_tree` only when you specifically need the lower-level background-wave continuation step without society/elastic handoff; pass `latest:true`/`receiptId`, or omit both to continue the latest durable task-tree receipt.");
  }
  if (distribution.society.tools.includes("run_task_tree_society")) {
    lines.push("Use `run_task_tree_society` only when recursive delegated society is explicitly a better fit for a ready task-tree society node than elastic fork-join; pass `parallelTeams` for independent isolated/merge-gated child teams.");
  }
  if (distribution.direct.tools.includes("run_task_tree_direct")) {
    lines.push("Use `run_task_tree_direct` when you need the lower-level direct coordinator handoff for a ready task-tree direct node; it is a single model coordinator artifact, not an elastic society run.");
  }
  if (distribution.society.tools.includes("run_task_tree_elastic")) {
    lines.push("Use `run_task_tree_elastic` when an unblocked task-tree society node can be split into independent parts and you need the lower-level elastic handoff directly.");
  }
  return lines;
}
