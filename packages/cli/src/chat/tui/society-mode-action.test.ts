import { describe, expect, it } from "vitest";
import {
  renderSocietyLaunchCard,
  societyLaunchNeedsExplicitConfirmation,
  validateSocietyLaunch,
} from "../../society/society-launch-card.js";
import {
  renderSocietyConfigInspect,
  renderSocietyConfigSetReceipt,
  renderSocietyModeSetReceipt,
  societyLaunchCapForTui,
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

  it("renders every launch-card field and makes a missing cap explicit", () => {
    const text = renderSocietyLaunchCard({
      goal: "Review the release",
      teams: [{ name: "review", members: 4 }],
      members: 4,
      concurrency: 2,
      placement: "local",
      wallClockSeconds: 180,
      approvalPolicy: "ask before writes",
    });

    expect(text).toContain("◇ Start society run?");
    expect(text).toContain("goal          Review the release");
    expect(text).toContain("teams         review (4)");
    expect(text).toContain("concurrency   2");
    expect(text).toContain("placement     local");
    expect(text).toContain("wall clock    180s");
    expect(text).toContain("approvals     ask before writes");
    expect(text).toContain("spend cap     REQUIRED — no swarm starts without a cap");
    expect(validateSocietyLaunch({
      goal: "Review the release", teams: [], members: 4, concurrency: 2,
      placement: "local", wallClockSeconds: 180, approvalPolicy: "ask",
    }).reason).toContain("spend cap is required");
  });

  it("takes the default cap from the run budget before the chat hard budget", () => {
    expect(societyLaunchCapForTui({ runBudget: { costUsd: 0.5 }, hardBudgetUsd: 2 })).toEqual({ kind: "usd", amount: 0.5 });
    expect(societyLaunchCapForTui({ runBudget: { tokens: 20_000 }, hardBudgetUsd: 2 })).toEqual({ kind: "tokens", amount: 20_000 });
    expect(societyLaunchCapForTui({ hardBudgetUsd: 2 })).toEqual({ kind: "usd", amount: 2 });
    expect(societyLaunchCapForTui({})).toBeUndefined();
  });

  it("requires an explicit confirmation only above the large-swarm threshold", () => {
    expect(societyLaunchNeedsExplicitConfirmation(32)).toBe(false);
    expect(societyLaunchNeedsExplicitConfirmation(33)).toBe(true);
    const base = {
      goal: "Review the release", teams: [], concurrency: 8, placement: "local",
      wallClockSeconds: 180, approvalPolicy: "ask", spendCap: { kind: "usd" as const, amount: 1 },
    };
    expect(validateSocietyLaunch({ ...base, members: 33 }).ok).toBe(false);
    expect(validateSocietyLaunch({ ...base, members: 33 }, true).ok).toBe(true);
  });
});
