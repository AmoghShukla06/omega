import { describe, expect, it } from "vitest";
import {
  CHAT_PLAN_KIND,
  ChatPlanParseError,
  chatPlanPrompt,
  executeChatPlan,
  isChatPlanRisk,
  parseChatPlan,
  renderChatPlanCard,
  renderChatPlanReceipt,
  stepNeedsApproval,
  type ChatPlan,
  type ChatPlanExecutorIo,
  type ChatPlanStep,
  type ChatPlanStepConfirm,
  type ChatPlanStepDecision
} from "./chat-plan.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────────────────────────

function step(over: Partial<ChatPlanStep> = {}): ChatPlanStep {
  return {
    id: 1,
    title: "Edit a file",
    intent: "change something",
    risk: "low",
    reversible: true,
    reversibility: "git revert",
    ...over
  };
}

function modelReply(steps: unknown[], summary = "do the thing"): string {
  return [
    "Here is the plan.",
    "```json",
    JSON.stringify({ summary, steps }),
    "```",
    "Let me know."
  ].join("\n");
}

const RAW_STEP = {
  title: "Rename the symbol",
  intent: "rename oldName to newName across the module",
  risk: "moderate",
  reversible: true,
  reversibility: "re-run the rename in reverse",
  preview: "rg -l oldName | xargs sed -i s/oldName/newName/g"
};

// ── isChatPlanRisk / stepNeedsApproval ──────────────────────────────────────────────────────────────

describe("isChatPlanRisk", () => {
  it("accepts the four tiers and rejects anything else", () => {
    for (const tier of ["low", "moderate", "high", "critical"]) {
      expect(isChatPlanRisk(tier)).toBe(true);
    }
    expect(isChatPlanRisk("severe")).toBe(false);
    expect(isChatPlanRisk(2)).toBe(false);
    expect(isChatPlanRisk(undefined)).toBe(false);
  });
});

describe("stepNeedsApproval", () => {
  it("gates high/critical risk and any irreversible step; lets low/moderate reversible steps through", () => {
    expect(stepNeedsApproval(step({ risk: "low", reversible: true }))).toBe(false);
    expect(stepNeedsApproval(step({ risk: "moderate", reversible: true }))).toBe(false);
    expect(stepNeedsApproval(step({ risk: "high", reversible: true }))).toBe(true);
    expect(stepNeedsApproval(step({ risk: "critical", reversible: true }))).toBe(true);
    // irreversible escalates a low-risk step to the gate
    expect(stepNeedsApproval(step({ risk: "low", reversible: false }))).toBe(true);
  });
});

// ── chatPlanPrompt ───────────────────────────────────────────────────────────────────────────────

describe("chatPlanPrompt", () => {
  it("embeds the goal, demands a json block, and forbids executing", () => {
    const prompt = chatPlanPrompt("refactor the auth module");
    expect(prompt).toContain("refactor the auth module");
    expect(prompt).toContain("```json");
    expect(prompt.toLowerCase()).toContain("do not execute");
    expect(prompt).toContain('"risk"');
    expect(prompt).toContain('"reversible"');
  });
});

// ── parseChatPlan (happy path) ─────────────────────────────────────────────────────────────────────

describe("parseChatPlan", () => {
  it("parses a fenced json plan into the typed v0 artifact with 1-based step ids", () => {
    const plan = parseChatPlan(modelReply([RAW_STEP, { ...RAW_STEP, title: "Run the tests", risk: "low" }]), "do the refactor");
    expect(plan.kind).toBe(CHAT_PLAN_KIND);
    expect(plan.goal).toBe("do the refactor");
    expect(plan.summary).toBe("do the thing");
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0]?.id).toBe(1);
    expect(plan.steps[1]?.id).toBe(2);
    expect(plan.steps[0]?.title).toBe("Rename the symbol");
    expect(plan.steps[0]?.risk).toBe("moderate");
    expect(plan.steps[0]?.reversible).toBe(true);
    expect(plan.steps[0]?.preview).toBe("rg -l oldName | xargs sed -i s/oldName/newName/g");
  });

  it("accepts a bare ``` fence (no json tag) and a plan with no surrounding prose", () => {
    const text = "```\n" + JSON.stringify({ steps: [RAW_STEP] }) + "\n```";
    const plan = parseChatPlan(text, "g");
    expect(plan.steps).toHaveLength(1);
    expect(plan.summary).toBeUndefined();
  });

  it("falls back to the outermost object span when there is no fence", () => {
    const text = "prose before " + JSON.stringify({ steps: [RAW_STEP] }) + " prose after";
    const plan = parseChatPlan(text, "g");
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.title).toBe("Rename the symbol");
  });

  it("defaults intent to title and synthesizes a reversibility note when omitted", () => {
    const plan = parseChatPlan(
      modelReply([{ title: "Delete the cache dir", risk: "high", reversible: false }]),
      "g"
    );
    const s = plan.steps[0]!;
    expect(s.intent).toBe("Delete the cache dir");
    expect(s.reversibility).toBe("not reversible");
    expect(s.preview).toBeUndefined();
  });
});

// ── parseChatPlan (fail-closed) ────────────────────────────────────────────────────────────────────

describe("parseChatPlan — fail-closed", () => {
  it("throws when there is no JSON at all", () => {
    expect(() => parseChatPlan("I cannot make a plan, sorry.", "g")).toThrow(ChatPlanParseError);
  });

  it("throws on malformed JSON", () => {
    expect(() => parseChatPlan("```json\n{ steps: [ }\n```", "g")).toThrow(ChatPlanParseError);
  });

  it("throws when steps is missing or empty", () => {
    expect(() => parseChatPlan(modelReply([]), "g")).toThrow(/zero steps/);
    expect(() => parseChatPlan("```json\n{}\n```", "g")).toThrow(/no 'steps'/);
  });

  it("throws on an invalid risk tier", () => {
    expect(() =>
      parseChatPlan(modelReply([{ title: "x", risk: "scary", reversible: true }]), "g")
    ).toThrow(/invalid 'risk'/);
  });

  it("throws on a non-boolean reversible and a missing title", () => {
    expect(() =>
      parseChatPlan(modelReply([{ title: "x", risk: "low", reversible: "yes" }]), "g")
    ).toThrow(/non-boolean 'reversible'/);
    expect(() =>
      parseChatPlan(modelReply([{ risk: "low", reversible: true }]), "g")
    ).toThrow(/missing a 'title'/);
  });
});

// ── renderChatPlanCard ───────────────────────────────────────────────────────────────────────────

describe("renderChatPlanCard", () => {
  it("renders a compact card showing each step with risk + reversibility + a gated footer", () => {
    const plan = parseChatPlan(
      modelReply([
        RAW_STEP,
        { title: "Force-push the branch", intent: "publish", risk: "critical", reversible: false, reversibility: "cannot undo a remote overwrite" }
      ]),
      "ship it"
    );
    const card = renderChatPlanCard(plan);
    expect(card).toContain("plan · 2 steps · goal: ship it");
    expect(card).toContain("1. Rename the symbol");
    expect(card).toContain("risk: moderate · reversible");
    expect(card).toContain("2. Force-push the branch");
    expect(card).toContain("risk: critical · IRREVERSIBLE");
    expect(card).toContain("⚑ gated");
    // exactly one step is gated (the critical/irreversible one)
    expect(card).toContain("1 step will ask for your approval");
  });
});

// ── executeChatPlan ──────────────────────────────────────────────────────────────────────────────

function makeIo(
  over: Partial<ChatPlanExecutorIo> & { confirmAnswers?: ChatPlanStepDecision[] } = {}
): { io: ChatPlanExecutorIo; ran: string[]; confirmed: ChatPlanStepConfirm[]; lines: string[] } {
  const ran: string[] = [];
  const confirmed: ChatPlanStepConfirm[] = [];
  const lines: string[] = [];
  const answers = over.confirmAnswers ?? [];
  let i = 0;
  const io: ChatPlanExecutorIo = {
    runStep: over.runStep ?? (async (s) => {
      ran.push(s.title);
      return { detail: `ran ${s.title}`, toolCallsOk: 1, toolCallsFailed: 0 };
    }),
    writeLine: (line) => lines.push(line),
    ...(over.previousResults !== undefined ? { previousResults: over.previousResults } : {}),
    ...(over.retryStepIds !== undefined ? { retryStepIds: over.retryStepIds } : {}),
    ...(over.confirmAnswers !== undefined
      ? {
          confirm: async (req) => {
            confirmed.push(req);
            return answers[i++] ?? "approved";
          }
        }
      : over.confirm !== undefined
        ? { confirm: over.confirm }
        : {})
  };
  return { io, ran, confirmed, lines };
}

describe("executeChatPlan", () => {
  it("runs non-gated steps in order without prompting", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "read", risk: "low", reversible: true },
      { title: "test", risk: "moderate", reversible: true }
    ]), "g");
    const { io, ran, confirmed } = makeIo();
    const exec = await executeChatPlan(plan, io);
    expect(ran).toEqual(["read", "test"]);
    expect(confirmed).toHaveLength(0); // no gated step → no prompt
    expect(exec.aborted).toBe(false);
    expect(exec.steps.every((s) => s.status === "verified")).toBe(true);
  });

  it("gates a high/critical or irreversible step and runs it when approved", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "edit", risk: "low", reversible: true },
      { title: "delete dir", risk: "high", reversible: false, reversibility: "no" }
    ]), "g");
    const { io, ran, confirmed } = makeIo({ confirmAnswers: ["approved"] });
    const exec = await executeChatPlan(plan, io);
    expect(ran).toEqual(["edit", "delete dir"]);
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.command).toBe("step 2: delete dir");
    expect(confirmed[0]?.risk).toBe("high");
    expect(confirmed[0]?.factor).toBe("irreversible_step");
    expect(exec.aborted).toBe(false);
  });

  it("skips a gated step (but continues the plan) when the operator skips", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "risky", risk: "high", reversible: true },
      { title: "safe after", risk: "low", reversible: true }
    ]), "g");
    const { io, ran } = makeIo({ confirmAnswers: ["skipped"] });
    const exec = await executeChatPlan(plan, io);
    expect(ran).toEqual(["safe after"]); // risky skipped, plan continued
    expect(exec.steps[0]?.status).toBe("skipped");
    expect(exec.steps[1]?.status).toBe("verified");
    expect(exec.aborted).toBe(false);
  });

  it("aborts the rest of the plan and leaves later steps unrun", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "first", risk: "low", reversible: true },
      { title: "stop here", risk: "high", reversible: true },
      { title: "never", risk: "low", reversible: true }
    ]), "g");
    const { io, ran } = makeIo({ confirmAnswers: ["aborted"] });
    const exec = await executeChatPlan(plan, io);
    expect(ran).toEqual(["first"]); // "stop here" aborted, "never" not reached
    expect(exec.aborted).toBe(true);
    expect(exec.steps.map((s) => s.status)).toEqual(["verified", "aborted"]);
    expect(exec.steps).toHaveLength(2); // "never" omitted by construction
  });

  it("FAIL-CLOSED: a gated step with NO confirm handler is skipped, never run", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "dangerous", risk: "critical", reversible: false, reversibility: "no" }
    ]), "g");
    const { io, ran } = makeIo(); // no confirm handler
    const exec = await executeChatPlan(plan, io);
    expect(ran).toEqual([]); // not run unattended
    expect(exec.steps[0]?.status).toBe("skipped");
  });

  it("a throwing confirm denies just that step (skips it) without aborting the plan", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "gated", risk: "high", reversible: true },
      { title: "after", risk: "low", reversible: true }
    ]), "g");
    const { io, ran } = makeIo({
      confirm: async () => {
        throw new Error("ui closed");
      }
    });
    const exec = await executeChatPlan(plan, io);
    expect(ran).toEqual(["after"]);
    expect(exec.steps[0]?.status).toBe("skipped");
    expect(exec.aborted).toBe(false);
  });

  it("captures a step error as detail instead of throwing (session stays intact)", async () => {
    const plan = parseChatPlan(modelReply([{ title: "boom", risk: "low", reversible: true }]), "g");
    const { io } = makeIo({
      runStep: async () => {
        throw new Error("disk full");
      }
    });
    const exec = await executeChatPlan(plan, io);
    expect(exec.steps[0]?.status).toBe("failed");
    expect(exec.steps[0]?.detail).toContain("error: disk full");
    expect(exec.aborted).toBe(false);
  });

  it("a step that throws is printed as failed, never as done", async () => {
    const plan = parseChatPlan(modelReply([{ title: "boom", risk: "low", reversible: true }]), "g");
    const { io, lines } = makeIo({
      runStep: async () => {
        throw new Error("disk full");
      }
    });
    await executeChatPlan(plan, io);
    expect(lines.some((line) => line.includes("✗ step 1 failed — error: disk full"))).toBe(true);
    expect(lines.join("\n")).not.toContain("done");
  });

  it("a step whose model only CLAIMS success (no tool call) is unverified, not done", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "write calc.py", risk: "low", reversible: true },
      { title: "run pytest", risk: "low", reversible: true }
    ]), "g");
    const { io, lines } = makeIo({
      runStep: async (step) => ({
        detail: step.id === 1 ? "Added add(a, b) to calc.py" : "Ran pytest; all tests passed",
        toolCallsOk: 0,
        toolCallsFailed: 0
      })
    });
    const exec = await executeChatPlan(plan, io);
    expect(exec.steps.map((s) => s.status)).toEqual(["unverified", "unverified"]);
    expect(lines.some((line) => line.startsWith("  ? step 2 unverified — Ran pytest; all tests passed (no tool call backs this claim)"))).toBe(true);
    expect(lines.join("\n")).not.toContain("✓");
    const receipt = renderChatPlanReceipt(exec);
    expect(receipt).toContain("plan complete · 0 verified · 2 unverified · 0 failed · 0 skipped");
    expect(receipt).not.toMatch(/\bran\b/);
    expect(receipt).not.toContain("✓");
    expect(receipt).toContain("? 2. run pytest — Ran pytest; all tests passed (no tool call backs this claim)");
  });

  it("a bare-string runStep result carries no evidence and is unverified", async () => {
    const plan = parseChatPlan(modelReply([{ title: "only", risk: "low", reversible: true }]), "g");
    const { io } = makeIo({ runStep: async () => "all good" });
    const exec = await executeChatPlan(plan, io);
    expect(exec.steps[0]?.status).toBe("unverified");
  });

  it("grades tool evidence: all failed is failed, mixed is unverified, all ok is verified", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "a", risk: "low", reversible: true },
      { title: "b", risk: "low", reversible: true },
      { title: "c", risk: "low", reversible: true }
    ]), "g");
    const evidence = [
      { toolCallsOk: 0, toolCallsFailed: 2 },
      { toolCallsOk: 1, toolCallsFailed: 1 },
      { toolCallsOk: 3, toolCallsFailed: 0 }
    ];
    const { io } = makeIo({ runStep: async (step) => ({ detail: "claimed", ...evidence[step.id - 1]! }) });
    const exec = await executeChatPlan(plan, io);
    expect(exec.steps.map((s) => s.status)).toEqual(["failed", "unverified", "verified"]);
    expect(exec.steps[2]?.toolCalls).toEqual({ ok: 3, failed: 0 });
    const receipt = renderChatPlanReceipt(exec);
    expect(receipt).toContain("1 verified · 1 unverified · 1 failed · 0 skipped");
    expect(receipt).toContain("✗ 1. a — claimed (2 tool call(s) failed)");
    expect(receipt).toContain("? 2. b — claimed (1 tool call(s) ok, 1 failed)");
    expect(receipt).toContain("✓ 3. c — claimed");
  });

  it("passes the step preview as the gate command when present", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "rm cache", risk: "high", reversible: false, reversibility: "no", preview: "rm -rf .cache" }
    ]), "g");
    const { io, confirmed } = makeIo({ confirmAnswers: ["approved"] });
    await executeChatPlan(plan, io);
    expect(confirmed[0]?.command).toBe("rm -rf .cache");
  });

  it("parses dependencies, renders them, and runs independent steps in waves", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "inspect", risk: "low", reversible: true, dependsOn: [] },
      { title: "parallel", risk: "low", reversible: true, dependsOn: [] },
      { title: "integrate", risk: "low", reversible: true, dependsOn: [1, 2] }
    ]), "g");
    expect(plan.steps[2]?.dependsOn).toEqual([1, 2]);
    expect(renderChatPlanCard(plan)).toContain("depends on: 1, 2");
    const starts: Array<[string, number]> = [];
    const { io } = makeIo({
      runStep: async (step) => {
        starts.push([step.title, step.id]);
        return { detail: step.title, toolCallsOk: 1, toolCallsFailed: 0 };
      }
    });
    const execution = await executeChatPlan(plan, io);
    expect(starts.map(([title]) => title)).toEqual(["inspect", "parallel", "integrate"]);
    expect(execution.steps.map((step) => step.wave)).toEqual([1, 1, 2]);
  });

  it("blocks dependants when a prerequisite is not verified", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "failed", risk: "low", reversible: true, dependsOn: [] },
      { title: "dependent", risk: "low", reversible: true, dependsOn: [1] },
      { title: "independent", risk: "low", reversible: true, dependsOn: [] }
    ]), "g");
    const { io } = makeIo({ runStep: async (step) => step.id === 1
      ? { detail: "no evidence", toolCallsOk: 0, toolCallsFailed: 1 }
      : { detail: "ran", toolCallsOk: 1, toolCallsFailed: 0 } });
    const execution = await executeChatPlan(plan, io);
    expect(execution.steps.map((step) => step.status)).toEqual(["failed", "blocked", "verified"]);
    expect(execution.steps[1]?.detail).toContain("blocked by step 1");
  });

  it("resumes verified work and retries a failed step without rerunning its prerequisites", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "inspect", risk: "low", reversible: true, dependsOn: [] },
      { title: "fix", risk: "low", reversible: true, dependsOn: [1] },
      { title: "verify", risk: "low", reversible: true, dependsOn: [2] }
    ]), "g");
    const ran: number[] = [];
    const { io } = makeIo({
      previousResults: [
        { id: 1, title: "inspect", status: "verified", wave: 1, toolCalls: { ok: 1, failed: 0 } },
        { id: 2, title: "fix", status: "failed", wave: 2 },
        { id: 3, title: "verify", status: "blocked", wave: 3 }
      ],
      retryStepIds: [2],
      runStep: async (step) => {
        ran.push(step.id);
        return { detail: "retried", toolCallsOk: 1, toolCallsFailed: 0 };
      }
    });
    const execution = await executeChatPlan(plan, io);
    expect(ran).toEqual([2, 3]);
    expect(execution.steps.map((step) => step.status)).toEqual(["verified", "verified", "verified"]);
  });
});

// ── renderChatPlanReceipt ──────────────────────────────────────────────────────────────────────────

describe("executeChatPlan — the operator's stop (Esc / Ctrl-C on a running /plan)", () => {
  it("a stop that lands while a step runs aborts the REST of the plan at the next boundary", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "one", risk: "low", reversible: true },
      { title: "two", risk: "low", reversible: true },
      { title: "three", risk: "low", reversible: true }
    ]), "g");
    const controller = new AbortController();
    const ran: string[] = [];
    const { io } = makeIo({
      runStep: async (step) => {
        ran.push(step.title);
        controller.abort();
        return "done";
      }
    });
    const exec = await executeChatPlan(plan, { ...io, signal: controller.signal });
    expect(ran).toEqual(["one"]);
    expect(exec.aborted).toBe(true);
    expect(exec.steps.map((step) => step.status)).toEqual(["unverified", "aborted"]);
  });

  it("a stop that lands while a GATE is open quits the plan instead of skipping one step and running on", async () => {
    const plan = parseChatPlan(modelReply([
      { title: "delete dir", risk: "high", reversible: false, reversibility: "no" },
      { title: "read", risk: "low", reversible: true }
    ]), "g");
    const controller = new AbortController();
    const { io, ran } = makeIo({
      confirm: async () => {
        controller.abort(); // Esc resolves the open approval as denied
        return "skipped";
      }
    });
    const exec = await executeChatPlan(plan, { ...io, signal: controller.signal });
    expect(ran).toEqual([]);
    expect(exec.aborted).toBe(true);
    expect(exec.steps.map((step) => step.status)).toEqual(["aborted"]);
  });

  it("an already-stopped plan runs nothing", async () => {
    const plan = parseChatPlan(modelReply([{ title: "one", risk: "low", reversible: true }]), "g");
    const controller = new AbortController();
    controller.abort();
    const { io, ran } = makeIo();
    const exec = await executeChatPlan(plan, { ...io, signal: controller.signal });
    expect(ran).toEqual([]);
    expect(exec.aborted).toBe(true);
  });
});

describe("renderChatPlanReceipt", () => {
  it("summarizes ran/skipped counts and per-step status, marking an abort", async () => {
    const plan: ChatPlan = parseChatPlan(modelReply([
      { title: "a", risk: "low", reversible: true },
      { title: "b", risk: "high", reversible: true },
      { title: "c", risk: "low", reversible: true }
    ]), "g");
    const { io } = makeIo({ confirmAnswers: ["aborted"] });
    const exec = await executeChatPlan(plan, io);
    const receipt = renderChatPlanReceipt(exec);
    expect(receipt).toContain("plan aborted");
    expect(receipt).toContain("1 verified");
    expect(receipt).toContain("stopped early");
    expect(receipt).toContain("✓ 1. a");
    expect(receipt).toContain("⊘ 2. b");
  });

  it("reports a clean completion when every step is verified", async () => {
    const plan = parseChatPlan(modelReply([{ title: "only", risk: "low", reversible: true }]), "g");
    const { io } = makeIo();
    const exec = await executeChatPlan(plan, io);
    const receipt = renderChatPlanReceipt(exec);
    expect(receipt).toContain("plan complete");
    expect(receipt).toContain("1 verified · 0 unverified · 0 failed · 0 skipped");
    expect(receipt).not.toContain("unverified:");
  });
});
