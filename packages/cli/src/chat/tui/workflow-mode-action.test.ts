import { describe, expect, it } from "vitest";
import {
  renderWorkflowModeInspect,
  renderWorkflowModeSetReceipt,
  workflowModeGuideItems,
  workflowModeUiRoutingState,
} from "./workflow-mode-action.js";

describe("workflow mode TUI action helpers", () => {
  it("renders inspect and set receipts", () => {
    expect(renderWorkflowModeInspect("auto")).toContain("current: auto");
    expect(renderWorkflowModeInspect("auto")).toContain("options: elastic (elastic society) · auto (smart default) · direct (direct answer) · organism (full Omega task tree) · society (fixed society)");
    // The guide says what `auto` does: the explicit-only default, same as its route description.
    expect(renderWorkflowModeInspect("auto")).toContain("default: answers directly; the task tree or team runs only when you ask for it");
    expect(renderWorkflowModeInspect("auto")).toContain("say \"use the task tree\" or \"use the team\"");
    expect(renderWorkflowModeInspect("auto")).not.toMatch(/complex work uses (?:run_task_tree|task-tree distribution)/);
    expect(renderWorkflowModeSetReceipt("auto")).toContain("workflow -> auto - answers directly");
    expect(renderWorkflowModeSetReceipt("auto")).not.toMatch(/elastic society unless/);
    expect(renderWorkflowModeInspect(undefined)).toContain("current: auto (default)"); // honest default, not "unavailable"
    expect(renderWorkflowModeInspect("organism")).toContain("* organism full Omega task tree");
    expect(renderWorkflowModeInspect("organism")).toContain("continue parked work: /task-tree drive --route elastic");
    expect(renderWorkflowModeSetReceipt("organism")).toContain("selected: /workflow organism (full Omega task tree)");
    expect(renderWorkflowModeSetReceipt("organism")).toContain("next task: Omega splits the task into a tree of smaller tasks");
    expect(renderWorkflowModeSetReceipt("elastic")).toContain("selected: /workflow elastic (elastic society)");
    expect(renderWorkflowModeSetReceipt("elastic")).toContain("next task: Omega splits the task into a tree, sizes the team to it");
    expect(renderWorkflowModeSetReceipt("elastic")).toContain("parked work: /task-tree drive --route elastic");
  });

  it("says what each route does in plain words", () => {
    for (const { mode } of workflowModeGuideItems()) {
      for (const text of [renderWorkflowModeSetReceipt(mode), renderWorkflowModeInspect(mode)]) {
        expect(text).not.toMatch(/full-organism turns|task-tree route|society lane|society routing|fan-out|decomposition|run_task_tree|chat-OS|proof:/u);
      }
    }
  });

  it("keeps every workflow guide mode actionable", () => {
    expect(workflowModeGuideItems().map((item) => item.mode)).toEqual([
      "elastic",
      "auto",
      "direct",
      "organism",
      "society",
    ]);
    for (const item of workflowModeGuideItems()) {
      expect(item.command).toBe(`/workflow ${item.mode}`);
      expect(item.useWhen.length).toBeGreaterThan(20);
      expect(item.runs.length).toBeGreaterThan(20);
      expect(item.inspect).toMatch(/^\/| · \//);
    }
  });

  it("derives local society chip state from workflow mode", () => {
    expect(workflowModeUiRoutingState("direct")).toEqual({ societyMode: false, societyAuto: false });
    expect(workflowModeUiRoutingState("auto")).toEqual({ societyMode: false, societyAuto: false });
    expect(workflowModeUiRoutingState("elastic")).toEqual({ societyMode: true, societyAuto: false });
  });
});
