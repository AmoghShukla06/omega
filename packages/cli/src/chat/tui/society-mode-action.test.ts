import { describe, expect, it } from "vitest";
import {
  renderSocietyConfigInspect,
  renderSocietyConfigSetReceipt,
  renderSocietyModeSetReceipt,
} from "./society-mode-action.js";

describe("society mode action receipts", () => {
  it("connects fixed society mode to workflow society proof", () => {
    const text = renderSocietyModeSetReceipt("on");

    expect(text).toContain("society mode -> ON");
    expect(text).toContain("fixed society team");
    expect(text).toContain("/workflow society proves the fixed-society task-tree lane");
    expect(text).toContain("/task-tree run <task> --route elastic");
    expect(text).toContain("/society --json");
  });

  it("connects elastic society mode to workflow elastic proof", () => {
    const text = renderSocietyModeSetReceipt("elastic");

    expect(text).toContain("society mode -> ELASTIC");
    expect(text).toContain("adaptive fork-join society");
    expect(text).toContain("/workflow elastic routes complex work through run_task_tree with elastic society");
    expect(text).toContain("/task-tree drive --route elastic");
  });

  it("keeps auto and off modes explicit about workflow overrides", () => {
    expect(renderSocietyModeSetReceipt("auto")).toContain("/workflow elastic uses adaptive task distribution");
    expect(renderSocietyModeSetReceipt("auto")).toContain("/workflow society forces fixed-society task distribution");
    expect(renderSocietyModeSetReceipt("off")).toContain("/workflow elastic or /workflow organism");
  });

  it("renders society config with full-organism route commands", () => {
    const text = renderSocietyConfigInspect({
      mode: "ELASTIC",
      depth: 2,
      maxAgents: 6,
      addressee: "researcher",
    });

    expect(text).toContain("routing: ELASTIC adaptive fork-join lane | talking to researcher");
    expect(text).toContain("depth: 2 recursion levels");
    expect(text).toContain("agents: up to 6");
    expect(text).toContain("full organism routes: /workflow elastic | /workflow society");
    expect(text).toContain("task distribution: /task-tree run <task> --route elastic | /task-tree drive --route elastic");
  });

  it("renders depth and agent setting receipts with inspection commands", () => {
    expect(renderSocietyConfigSetReceipt({ field: "depth", value: 3 })).toContain("society depth -> 3 recursion levels");
    expect(renderSocietyConfigSetReceipt({ field: "agents", value: 8 })).toContain("society agent budget -> up to 8 agents");
    expect(renderSocietyConfigSetReceipt({ field: "agents", value: 8 })).toContain("/workflow elastic");
  });
});
