import { describe, expect, it } from "vitest";
import type { ToolDefinition } from "@omega/core";
import {
  chatCapabilityOperatingInstructions,
  loadedCapabilityInstructionLines,
} from "./capability-operating-instructions/index.js";

function tool(name: string): ToolDefinition {
  return { name } as ToolDefinition;
}

describe("capability operating instructions", () => {
  it("teaches the preferred one-call task-tree workflow when run is available", () => {
    const text = chatCapabilityOperatingInstructions([
      tool("run_task_tree"),
      tool("dispatch_task_tree"),
      tool("drive_task_tree"),
      tool("request_background_merge"),
      tool("task_tree_receipts"),
      tool("inspect_task_tree"),
      tool("advance_task_tree"),
      tool("schedule_task"),
      tool("memory_status"),
      tool("organism_status"),
      tool("tooling_status"),
      tool("harness_status"),
      tool("framework_status"),
      tool("society_status"),
      tool("workflow_status"),
      tool("safety_status"),
      tool("component_status"),
      tool("realtime_status"),
    ]);

    expect(text).toContain("prefer `run_task_tree`");
    expect(text).toContain("Inspect before you edit — read the existing code/paths/tests that own a behavior before changing them.");
    expect(text).toContain("Prefer extending existing reusable components");
    expect(text).toContain("do not import or rely on benchmark-specific decomposition modules");
    expect(text).toContain("Use `memory_status`");
    expect(text).toContain("shared society-brain linkage");
    expect(text).toContain("`memory_status.nextActions` are claim blockers");
    expect(text).toContain("recall is required before remembered-context claims");
    expect(text).toContain("Use `recall` for specific remembered content");
    expect(text).toContain("Use `organism_status`");
    expect(text).toContain("full Omega organism");
    expect(text).toContain("background/society/direct lane readiness");
    expect(text).toContain("`organism_status.nextActions` are claim blockers");
    expect(text).toContain("preflight readiness is incomplete");
    expect(text).toContain("Use `tooling_status`");
    expect(text).toContain("MCP bridge/server posture");
    expect(text).toContain("`tooling_status.nextActions` are claim blockers");
    expect(text).toContain("browser-driver, or connector evidence is missing");
    expect(text).toContain("human-reviewed resources/prompts");
    expect(text).toContain("Use `harness_status`");
    expect(text).toContain("Harness OS reality-kernel");
    expect(text).toContain("verified memory/release promotion");
    expect(text).toContain("governed tool admission");
    expect(text).toContain("`harness_status.nextActions` are claim blockers");
    expect(text).toContain("fresh GroundTruthReceipt evidence");
    expect(text).toContain("Use `framework_status`");
    expect(text).toContain("framework/runtime organs");
    expect(text).toContain("metacognition");
    expect(text).toContain("foraging");
    expect(text).toContain("tool forge");
    expect(text).toContain("`framework_status.nextActions` are claim blockers");
    expect(text).toContain("flagship organs, forge, causal attribution, RSI, eval, or runtime-organ evidence");
    expect(text).toContain("Use `society_status`");
    expect(text).toContain("shared society-brain linkage");
    expect(text).toContain("latest workflow evidence");
    expect(text).toContain("`society_status.nextActions` are claim blockers");
    expect(text).toContain("executionCapabilities lack an elastic/delegated society route");
    expect(text).toContain("planned society nodes are not execution proof");
    expect(text).toContain("do not manually simulate fixed/elastic society");
    expect(text).toContain("Use `workflow_status`");
    expect(text).toContain("For progress, status, failure, pause, wait");
    expect(text).toContain("instead of starting or re-planning a task tree");
    expect(text).toContain("latest workflow receipt summary");
    expect(text).toContain("merge-pending ids");
    expect(text).toContain("`workflow_status.nextActions` are claim blockers");
    expect(text).toContain("lane/organ/route evidence is partial");
    expect(text).toContain("current session route receipt");
    expect(text).toContain("Use `component_status`");
    expect(text).toContain("component/release coverage");
    expect(text).toContain("current model-callable tool inventory");
    expect(text).toContain("`component_status.nextActions` are claim blockers");
    expect(text).toContain("release readiness, local wiring, route coverage");
    expect(text).toContain("Use `realtime_status`");
    expect(text).toContain("personal-process visibility");
    expect(text).toContain("without live probes");
    expect(text).toContain("`realtime_status.nextActions` are claim blockers");
    expect(text).toContain("notification receipt follow-up is not requested or ready");
    expect(text).toContain("Workflow choice rubric");
    expect(text).toContain("stay direct for simple factual/conversational turns");
    expect(text).toContain("two or more organism signals");
    expect(text).toContain("Use the organism path by calling `run_task_tree` first");
    expect(text).toContain("Escalate to `run_task_tree`");
    expect(text).toContain("multi-file implementation");
    expect(text).toContain("research plus coding");
    expect(text).toContain("memory, tool, MCP, platform, or society integration");
    expect(text).toContain("local feature/component inventory");
    expect(text).toContain("parallel/backgroundable subtasks");
    expect(text).toContain("distributed subagent team/worktree workflow");
    expect(text).toContain("frontier autonomous chat-system work");
    expect(text).toContain("Pass concise `complexitySignals`");
    expect(text).toContain("direct coordinator nodes, and elastic society nodes");
    expect(text).toContain("do not manually simulate tree/society/background orchestration in prose");
    // Omega's workstream contract is for a request about Omega itself; the planner adds it (SURF-01).
    expect(text).toContain("Only a request about Omega itself");
    expect(text).toContain("so the plan follows the user's own steps");
    expect(text).not.toContain("a roadmap-workstream node and a benchmark-workstream node for run/status evidence");
    expect(text).not.toContain("dedicated roadmap/component, memory, and runtime workstream nodes");
    expect(text).toContain("subagents, teams, isolated worktrees");
    expect(text).toContain("keep merge-review evidence explicit");
    expect(text).toContain("ground the answer in receipts");
    expect(text).toContain("task-tree status, `laneMix`, and `organCoverage` when present");
    expect(text).toContain("missing three-lane organism coverage");
    expect(text).toContain("missing full-stack organ coverage");
    expect(text).toContain("plans, dispatches dependency-ready background lanes");
    expect(text).toContain("drives ready direct coordinator nodes");
    expect(text).toContain("summaries include `laneMix`, `organCoverage`, `preflightAudit`, and `executionCapabilities` when available");
    expect(text).toContain("partial `executionCapabilities.routes`");
    expect(text).toContain("do not claim full background/direct/society execution");
    expect(text).toContain("includes `laneMix` counts for background/society/direct coverage");
    expect(text).toContain("includes `organCoverage` counts for external research, runtime organs, capability map, connector apps");
    expect(text).toContain("readySocietyParallelTeamRoutes");
    expect(text).toContain("prefer `advance_task_tree`/`drive_task_tree` with route `society`");
    expect(text).toContain("use route `auto` only as an explicit fixed-society compatibility escape");
    expect(text).toContain("partial `laneMix.fullOrganismLaneMix:false`");
    expect(text).toContain("do not claim the three-lane organism breakdown is covered until background, society, and direct lane evidence is present");
    expect(text).toContain("partial `organCoverage.fullStackOrganCoverage:false`");
    expect(text).toContain("do not claim the full stack is covered until external-research and runtime-organ work is present");
    expect(text).toContain("Use the direct coordinator path for ready task-tree direct nodes");
    expect(text).toContain("contracted society node over workstream nodes (Omega's own workstream plan's society integration, or a planner's society node that is not an integrator or recommendation) through delegated fixed society");
    expect(text).toContain("otherwise uses elastic fork-join for ready society nodes");
    expect(text).toContain("pass `parallelTeams`");
    expect(text).toContain("real parallel root sub-societies");
    expect(text).toContain("Use `dispatch_task_tree` instead of `run_task_tree` only");
    expect(text).toContain("continuationHint.scheduleTask.input");
    expect(text).toContain("reports `merge_pending`");
    expect(text).toContain("call `request_background_merge`");
    expect(text).toContain("If `run_task_tree`, `drive_task_tree`, or `inspect_task_tree` returns `merge_pending`");
    expect(text).toContain("do not answer final yet");
    expect(text).toContain("immediately call `request_background_merge` in the same tool loop");
    expect(text).toContain("approval-gated");
    expect(text).toContain("Use `safety_status`");
    expect(text).toContain("permission mode");
    expect(text).toContain("session-approved shell prefixes");
    expect(text).toContain("`safety_status.nextActions` are claim blockers");
    expect(text).toContain("background work must pass the merge gate");
    expect(text).toContain("let risky tools continue through Omega approval gates");
    expect(text).toContain("Protected local paths are denied by the chat sandbox");
    expect(text).toContain("variants such as `.env.local` (not templates such as `.env.example`)");
    expect(text).toContain("clone into an explicit");
    expect(text).toContain("instead of checks like `test -d .git`");
    expect(text).toContain("Remote repository URLs ending in `.git` are allowed");
  });

  it("teaches the durable dispatch-to-drive workflow when run is absent", () => {
    const text = chatCapabilityOperatingInstructions([
      tool("dispatch_task_tree"),
      tool("drive_task_tree"),
      tool("task_tree_receipts"),
      tool("inspect_task_tree"),
      tool("advance_task_tree"),
    ]);

    expect(text).toContain("call `dispatch_task_tree` first");
    expect(text).toContain("Use the organism path by calling `dispatch_task_tree` first, then `drive_task_tree`");
    expect(text).toContain("Escalate complex dependency-shaped work into `dispatch_task_tree`");
    expect(text).toContain("use `drive_task_tree` with that dispatch receipt");
    expect(text).toContain("continue with `drive_task_tree` using `latest:true` or `receiptId`");
    expect(text).toContain("Do not re-plan when a durable receipt exists");
    expect(text).toContain("Prefer `drive_task_tree` over manually chaining");
  });

  it("does not advertise absent tools", () => {
    const text = chatCapabilityOperatingInstructions([tool("file_search")]);

    expect(text).not.toContain("dispatch_task_tree");
    expect(text).not.toContain("drive_task_tree");
    expect(text).not.toContain("delegate_to_society");
    expect(text).not.toContain("Workflow choice rubric");
    expect(text).not.toContain("continuationHint.scheduleTask.input");
    expect(text).not.toContain("memory_status");
    expect(text).not.toContain("organism_status");
    expect(text).not.toContain("tooling_status");
    expect(text).not.toContain("framework_status");
    expect(text).not.toContain("society_status");
    expect(text).not.toContain("workflow_status");
    expect(text).not.toContain("safety_status");
    expect(text).not.toContain("component_status");
    expect(text).not.toContain("realtime_status");
    expect(text).not.toContain("Use the full Omega capability stack");
    expect(text).not.toContain("treat each data row as an independent evidence unit");
  });

  it("requires row-specific opened-source evidence for spreadsheet web enrichment", () => {
    const text = chatCapabilityOperatingInstructions([
      tool("extract_spreadsheet"),
      tool("web_search"),
      tool("browser_open"),
    ]);

    expect(text).toContain("classify header or structural rows separately");
    expect(text).toContain("inspect that attachment before open-web retrieval");
    expect(text).toContain("Do not repeatedly reopen unchanged bytes");
    expect(text).toContain("inspect each cell's numberFormat metadata");
    expect(text).toContain("workbook dateSystem");
    expect(text).toContain("dates, percentages, currency, rounded display values");
    expect(text).toContain("preserve the physical order and cardinality of the data rows");
    expect(text).toContain("Never emit an output slot for a header");
    expect(text).toContain("treat each data row as an independent evidence unit");
    expect(text).toContain("Reuse or batch already-opened authoritative content");
    expect(text).toContain("at most one targeted query-and-open sequence per unresolved row");
    expect(text).toContain("a search snippet");
    expect(text).toContain("build a private row ledger in physical order");
    expect(text).toContain("exactly one ledger entry and one output position");
    expect(text).toContain("separate row-specific evidence explicitly supports the same mapping");
    expect(text).toContain("label it unresolved instead of guessing");
  });

  it("advertises only attachment readers present in the active tool surface", () => {
    const pdfOnly = chatCapabilityOperatingInstructions([tool("extract_pdf")]);

    expect(pdfOnly).toContain("`extract_pdf` for PDF");
    expect(pdfOnly).not.toContain("extract_spreadsheet");
    expect(pdfOnly).not.toContain("view_image");
    expect(pdfOnly).not.toContain("file_read");
  });

  it("routes ordinary web research from ranked search candidates through programmatic reads", () => {
    const text = chatCapabilityOperatingInstructions([
      tool("web_search"),
      tool("web_fetch"),
      tool("browser_open"),
    ]);

    expect(text).toContain("ranked candidate set, not as opened-source evidence");
    expect(text).toContain("reduce the request to a compact answer contract");
    expect(text).toContain("accept only evidence explicitly tied to the requested cutoff or edition");
    expect(text).toContain("establish the expected denominator");
    expect(text).toContain("keep one compact covered/unresolved ledger");
    expect(text).toContain("apply rounding only at the requested final step");
    expect(text).toContain("it is not a reason for open-ended browsing");
    expect(text).toContain("at most one equivalent authoritative export/API");
    expect(text).toContain("access failure is not evidence for an answer");
    expect(text).toContain("inspect the best unvisited candidate before reformulating");
    expect(text).toContain("returns no materially new candidates");
    expect(text).toContain("Use `web_fetch` first for ordinary read-only web pages");
    expect(text).toContain("one alternate candidate, not an open-ended search-and-browser loop");
    expect(text).toContain("request them together in one tool-call plan");
    expect(text).toContain("Keep dependent steps sequential");
    expect(text).toContain("For an ordinary read-only URL or PDF");
    expect(text).not.toContain("dashboards, and reading a specific URL in full");
  });

  it("uses a bounded collection reader only when that capability is mounted", () => {
    const withBatch = chatCapabilityOperatingInstructions([
      tool("web_search"),
      tool("web_fetch"),
      tool("web_fetch_many"),
    ]);
    const withoutBatch = chatCapabilityOperatingInstructions([
      tool("web_search"),
      tool("web_fetch"),
    ]);

    expect(withBatch).toContain("validate one representative request");
    expect(withBatch).toContain("use \`web_fetch_many\` once for the ordered collection");
    expect(withBatch).toContain("does not invent pagination or retry failed items");
    expect(withoutBatch).not.toContain("use \`web_fetch_many\`");
  });

  it("does not advertise programmatic fetch when only browser research is available", () => {
    const text = chatCapabilityOperatingInstructions([
      tool("web_search"),
      tool("browser_open"),
    ]);

    expect(text).toContain("ranked candidate set, not as opened-source evidence");
    expect(text).toContain("reading a specific URL in full");
    expect(text).not.toContain("Use `web_fetch` first");
    expect(text).not.toContain("one tool-call plan so safe read-only work can run concurrently");
  });

  it.each([
    ["search and fetch", [tool("web_search"), tool("web_fetch")]],
    ["fetch only", [tool("web_fetch")]],
  ])("does not advertise an absent interactive browser for %s", (_label, tools) => {
    const text = chatCapabilityOperatingInstructions(tools);

    expect(text).toContain("programmatic candidate or source");
    expect(text).not.toContain("Use the interactive browser");
    expect(text).not.toContain("browser/session");
  });

  it("does not advertise scheduled task-tree continuation when schedule_task is absent", () => {
    const text = chatCapabilityOperatingInstructions([
      tool("run_task_tree"),
      tool("drive_task_tree"),
    ]);

    expect(text).toContain("Prefer `drive_task_tree` over manually chaining");
    expect(text).not.toContain("continuationHint.scheduleTask.input");
  });

  it("teaches grounded browser navigation and report filtering", () => {
    const text = chatCapabilityOperatingInstructions([
      tool("browser_open"),
      tool("browser_snapshot"),
      tool("browser_dom_query"),
      tool("browser_table_aggregate"),
      tool("browser_click"),
      tool("browser_type"),
    ]);

    expect(text).toContain("page-action tools are post-action snapshots");
    expect(text).toContain("Do not immediately call `browser_snapshot` after a successful action");
    expect(text).toContain("set `includeScreenshot: false`");
    expect(text).toContain("Set `includeScreenshot: true`");
    expect(text).toContain("image, chart, map, layout, rendering-quality, or visual-comparison");
    expect(text).toContain("A newer accessibility snapshot supersedes all refs");
    expect(text).toContain("take one fresh accessibility snapshot and retry once");
    expect(text).toContain("semantic target or a new ref");
    expect(text).not.toContain("After every interaction (click/type/select)");
    expect(text).toContain("Do not construct or guess a site's internal routes");
    expect(text).toContain("control/selector shown by the latest snapshot");
    expect(text).toContain("prefer a unique role/name or associated label for a labeled control");
    expect(text).toContain("intent survives page re-rendering");
    expect(text).toContain("only when the control is unlabeled or semantic targeting remains ambiguous");
    expect(text).toContain("If two actions fail to reveal useful new state");
    expect(text).toContain("inspect the latest post-action snapshot");
    expect(text).toContain("Fixed delays are capped at 10 seconds");
    expect(text).toContain("prefer a selector/state wait");
    expect(text).toContain("inspect the wait result's post-action snapshot");
    expect(text).toContain("instead of issuing another fixed delay");
    expect(text).toContain("set the page's own scope, date-range, grouping, search, and filter controls");
    expect(text).toContain("An empty default period is not evidence");
    expect(text).toContain("site-wide navigation search is not a substitute for report filters");
    expect(text).toContain("raw transaction rows, entity summaries, status-specific reports, and interval totals are not interchangeable");
    expect(text).toContain("Do not union, intersect, rank, or replace their candidate sets");
    expect(text).toContain("event populations and metric semantics are visibly proven equivalent");
    expect(text).toContain("identity projection can attach an ID or email");
    expect(text).toContain("add a `rowQuery` input with `where` predicates and `select` columns");
    expect(text).toContain("resolved `rowQuery.where`, `rowQuery.select`");
    expect(text).toContain("`matchedRows`, `returnedRows`, `truncated`, and `complete`");
    expect(text).toContain("require `rowQuery.complete: true` before relying on the projected rows");
    expect(text).toContain("independently of the aggregate's top-level `complete`");
    expect(text).toContain("stable IDs, emails, account keys");
    expect(text).toContain("use `browser_dom_query`");
    expect(text).toContain("Require its `complete: true`");
    expect(text).toContain("cannot expose form values, hidden text, HTML, storage, cookies, datasets, or arbitrary attributes");
  });

  it("teaches same-turn merge review even when only run_task_tree can surface merge_pending", () => {
    const text = chatCapabilityOperatingInstructions([
      tool("run_task_tree"),
      tool("request_background_merge"),
    ]);

    expect(text).toContain("If `run_task_tree`, `drive_task_tree`, or `inspect_task_tree` returns `merge_pending`");
    expect(text).toContain("immediately call `request_background_merge` in the same tool loop");
    expect(text).toContain("with the listed background task id");
  });

  it("keeps the organism escalation rubric out unless the organism route is live", () => {
    const tools = [tool("run_task_tree"), tool("drive_task_tree"), tool("inspect_task_tree")];
    const offRoute = chatCapabilityOperatingInstructions(tools, { organismRoute: false });
    expect(offRoute).not.toContain("Workflow choice rubric");
    expect(offRoute).not.toContain("Use the organism path by calling `run_task_tree` first");
    expect(offRoute).not.toContain("Escalate to `run_task_tree`");
    // How to operate the tools themselves stays available once they are loaded.
    expect(offRoute).toContain("prefer `run_task_tree`");

    const onRoute = chatCapabilityOperatingInstructions(tools, { organismRoute: true });
    expect(onRoute).toContain("Workflow choice rubric");
    expect(onRoute).toContain("Escalate to `run_task_tree`");
    // Omitted = the historical behaviour the `full` surface restores.
    expect(chatCapabilityOperatingInstructions(tools)).toContain("Escalate to `run_task_tree`");
  });

  it("names deferred families once instead of emitting a section per organ", () => {
    const text = chatCapabilityOperatingInstructions([tool("file_read"), tool("tool_search")], {
      deferredToolNames: ["browser_open", "browser_click", "run_task_tree", "safety_status", "file_search"],
    });
    expect(text).toContain("# Tools");
    expect(text).toContain("browser automation");
    expect(text).toContain("`run_task_tree`");
    expect(text).toContain("read-only status and diagnostic organs");
    expect(text).toContain("also `file_search`");
    expect(text).not.toContain("drive a REAL web browser");
    expect(text).not.toContain("Use `safety_status`");
    expect(chatCapabilityOperatingInstructions([tool("file_read")])).not.toContain("# Tools");
  });

  it("does not claim the whole capability stack when the organs are deferred", () => {
    const lean = chatCapabilityOperatingInstructions([tool("file_read"), tool("shell"), tool("tool_search")], {
      deferredToolNames: ["browser_open", "run_task_tree", "delegate_to_society", "schedule_task"],
    });
    expect(lean).toContain("# Who you are");
    expect(lean).not.toContain("a real browser you can drive");
    expect(lean).not.toContain("a multi-agent society you can decompose work to");
    expect(lean).not.toContain("Treat these as things you actually DO");
    expect(lean).toContain("load on demand");
    // The full surface keeps the historical paragraph.
    const full = chatCapabilityOperatingInstructions([tool("file_read"), tool("browser_open"), tool("run_task_tree")]);
    expect(full).toContain("a real browser you can drive");
  });

  it("gives a request only the guidance its loaded tools add to the base prompt", () => {
    const baseNames = new Set(["file_read", "shell", "web_search", "web_fetch", "tool_search"]);
    const loaded = loadedCapabilityInstructionLines({
      baseNames,
      loadedNames: new Set(["safety_status"]),
      organismRoute: false,
    });
    expect(loaded.join("\n")).toContain("Use `safety_status`");
    expect(loaded.join("\n")).not.toContain("# Who you are");
    expect(loaded.join("\n")).not.toContain("Protected local paths");
    expect(loadedCapabilityInstructionLines({ baseNames, loadedNames: new Set(), organismRoute: false })).toEqual([]);

    const organism = loadedCapabilityInstructionLines({
      baseNames,
      loadedNames: new Set(["run_task_tree", "drive_task_tree", "inspect_task_tree"]),
      organismRoute: true,
    }).join("\n");
    expect(organism).toContain("Workflow choice rubric");
    expect(organism).toContain("prefer `run_task_tree`");
  });

  it("keeps the sandbox's protected-path guidance whenever a local-path tool is shown", () => {
    expect(chatCapabilityOperatingInstructions([tool("shell")])).toContain("Protected local paths are denied by the chat sandbox");
    expect(chatCapabilityOperatingInstructions([tool("web_search")])).not.toContain("Protected local paths");
  });
});
