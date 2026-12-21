// Phase 12B — Flagship Work Agent — tests.
//
// Proves the flagship agent is a harness DEFINITION assembled from the OS's public primitives (PRD §7),
// not a bespoke engine: (1) definition validity + the seven-category table with oracle bindings;
// (2) graduation field-mapping — `graduateCategory` -> a real `ManagedAgentSpec` whose budget / scopes /
// allowedTools / allowedSkills / approvalPolicy / sandbox land exactly; (3) the risk-tiered safety floor
// (always-ask action classes + per-category floor + grant allowlist, all typed refusals); (4) the
// OS-first invariant, grep-enforced — the module imports ONLY the SDK surface + contract types, never a
// runtime internal / `createHarnessOs`; (5) a live in-process `.start()` running a governed verify.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  ALWAYS_ASK_ACTION_CLASSES,
  WORK_CATEGORIES,
  WORK_CATEGORY_IDS,
  assertActionClassFloor,
  autonomyToApprovalPolicy,
  defineWorkAgent,
  isWorkAgentError
} from "./harness-os/work-agent/index.js";
import type { WorkAgentHandle } from "./harness-os/work-agent/index.js";
import type { ToolProbeEnv } from "./harness-os-sdk.js";
import { createManagedAgentSpec } from "./harness-os-managed-agents.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-work-agent-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const NODE = process.execPath;
/** A WITH/WITHOUT probe env: baseline fails the outcome, the tool achieves it (an empowerment gain). */
function fixedEnv(withoutCode: number, withCode: number): ToolProbeEnv {
  return {
    executeWithout: async () => ({ exitCode: withoutCode, stdout: "", stderr: "", timedOut: false }),
    executeWith: async () => ({ exitCode: withCode, stdout: "", stderr: "", timedOut: false })
  };
}
const probe = { id: "outcome-1", script: "#!/usr/bin/env sh\nexit 0\n" };

async function startWorkAgent(name: string): Promise<WorkAgentHandle> {
  return defineWorkAgent({ sandbox: "local", name, rootDir: scratchDir() }).start();
}

describe("defineWorkAgent — definition validity + the seven-category table", () => {
  it("boots a durable harness through the SDK and exposes the seven categories", async () => {
    const def = defineWorkAgent({ sandbox: "local", name: "flagship", rootDir: scratchDir() });
    expect(def.categories).toHaveLength(7);
    // Authored through the public harness definition (OS-first invariant): it is startable, not a class.
    expect(typeof def.harness.start).toBe("function");
    const work = await def.start();
    expect(work.name).toBe("flagship");
    expect(work.harness.durable).toBe(true);
    expect(typeof work.harness.os.reality.verify).toBe("function");
    await work.stop();
  });

  it("refuses a config with no sandbox instead of running on the host", () => {
    let caught: unknown;
    try {
      defineWorkAgent({ name: "no-sandbox", rootDir: scratchDir() });
    } catch (error) {
      caught = error;
    }
    expect(isWorkAgentError(caught, "invalid_config")).toBe(true);
    expect(String((caught as Error).message)).toMatch(/config\.sandbox is required/);
    expect(defineWorkAgent({ sandbox: "container", name: "boxed", rootDir: scratchDir() }).name).toBe("boxed");
  });

  it("rejects a blank name with a typed invalid_config", () => {
    expect(() => defineWorkAgent({ name: "" })).toThrow();
    try {
      defineWorkAgent({ name: "  " });
    } catch (error) {
      expect(isWorkAgentError(error, "invalid_config")).toBe(true);
    }
  });

  it("every category binds a verification-story oracle kind, and bare-opinion categories are read-only", () => {
    const oracleKinds = new Set([
      "execution",
      "benchmark",
      "human_review",
      "static_analysis",
      "simulation",
      "model_judge",
      "external",
      "custom"
    ]);
    expect(WORK_CATEGORY_IDS).toHaveLength(7);
    expect(WORK_CATEGORIES.map((c) => c.category).sort()).toEqual([...WORK_CATEGORY_IDS].sort());
    for (const cfg of WORK_CATEGORIES) {
      expect(oracleKinds.has(cfg.verification.oracleKind)).toBe(true);
      expect(["strong", "medium", "weak"]).toContain(cfg.verification.trustTier);
      expect(cfg.toolGrants.length + cfg.skillGrants.length).toBeGreaterThanOrEqual(0);
      // The §3 invariant: a model-opinion story with no quorum/refuter must launch read-only.
      const bareOpinion =
        cfg.verification.oracleKind === "model_judge" &&
        !cfg.verification.requireQuorum &&
        !cfg.verification.requireRefutation;
      if (bareOpinion) expect(cfg.launchReadOnly).toBe(true);
    }
    // Operations is the standing read-only, propose-only category (PRD §9.2 default).
    const ops = WORK_CATEGORIES.find((c) => c.category === "operations");
    expect(ops?.launchReadOnly).toBe(true);
    expect(ops?.launchExclusions).toContain("execute_action");
    // Research (the first-proof workflow, §9.1) survives quorum + refutation + citation binding.
    const research = WORK_CATEGORIES.find((c) => c.category === "research");
    expect(research?.verification.requireQuorum).toBe(true);
    expect(research?.verification.requireRefutation).toBe(true);
    expect(research?.verification.requiresCitationBinding).toBe(true);
  });
});

describe("graduation — a category agent -> a real ManagedAgentSpec (fields land exactly)", () => {
  it("maps allowedTools, allowedSkills, scopes, budget, approval, and sandbox from the category", async () => {
    const work = await startWorkAgent("grad-research");

    // Admit a governed tool + skill through the category's allowlist (real ledger admission).
    const tool = work.defineCategoryTool("research", {
      name: "web_fetch",
      description: "fetch a URL into the workspace",
      source: "module.exports = (i) => i;",
      probes: [probe],
      probeEnv: fixedEnv(1, 0)
    });
    expect((await tool.admit()).admitted).toBe(true);
    const skill = work.defineCategorySkill("research", {
      manifest: { name: "synthesize_report", version: "1.0.0", description: "synthesize a cited report" }
    });
    expect((await skill.admit()).admitted).toBe(true);

    const input = work.graduateCategory("research", {
      accountId: "acct-1",
      id: "flagship-research",
      toolGrants: [tool],
      skillGrants: [skill],
      budget: { maxCostUsd: 2.5, maxTokens: 4000, maxWallMs: 90_000 },
      schedule: "0 9 * * 1"
    });

    expect(input.id).toBe("flagship-research");
    expect(input.name).toBe("grad-research:research");
    expect(input.purpose).toBe("Cited report + source bundle"); // deliverable -> purpose
    expect(input.accountId).toBe("acct-1");
    expect(input.allowedTools).toEqual(["web_fetch"]);
    expect(input.allowedSkills).toEqual(["synthesize_report"]);
    // cost/tokens -> perTask; maxWallMs -> monthly (the process budget the daemon wall-watchdog enforces).
    expect(input.budget).toEqual({ perTask: { maxCostUsd: 2.5, maxTokens: 4000 }, monthly: { maxWallMs: 90_000 } });
    expect(input.sandboxPolicy).toEqual({ kind: "local", envPassthrough: [] }); // research sandbox kind
    expect(input.approvalPolicy).toEqual({ riskyActions: "require_approval" }); // fail-closed default
    expect(input.schedule).toBe("0 9 * * 1");
    // Permission scopes have no managed field; they land in metadata, never silently dropped. maxWallMs is a
    // real budget now (monthly), not a dropped note.
    expect(input.metadata).toMatchObject({ graduatedScopes: ["net:read", "fs:workspace"] });
    expect(input.metadata).not.toHaveProperty("droppedMaxWallMs");

    // The managed layer accepts the spec and versions it (same kernels, no rewrite).
    const spec = createManagedAgentSpec(input);
    expect(spec.version).toBe(1);
    expect(spec.allowedTools).toEqual(["web_fetch"]);
    expect(spec.allowedSkills).toEqual(["synthesize_report"]);
    await work.stop();
  });

  it("binds each category's sandbox kind (code graduates to a container spec)", async () => {
    const work = await startWorkAgent("grad-code");
    const input = work.graduateCategory("code", { accountId: "acct-2" });
    expect(input.sandboxPolicy.kind).toBe("container");
    expect(input.allowedTools).toEqual([]);
    expect(createManagedAgentSpec(input).sandboxPolicy.kind).toBe("container");
    await work.stop();
  });

  it("carries a standing command-plan into the graduated spec metadata when a schedule is set (12C.5)", async () => {
    const work = await startWorkAgent("grad-sched");
    const plan = { kind: "command-plan" as const, steps: [{ command: NODE, args: ["-e", "process.exit(0)"] }] };
    const input = work.graduateCategory("research", {
      accountId: "acct-5",
      schedule: "*/5 * * * *",
      scheduledTaskInput: plan,
      scheduledTaskTitle: "nightly research"
    });
    expect(input.schedule).toBe("*/5 * * * *");
    // Lands under the EXACT keys the trigger runtime reads (managed/triggers.ts dispatchSchedule).
    expect(input.metadata?.["scheduledTaskInput"]).toEqual(plan);
    expect(input.metadata?.["scheduledTaskTitle"]).toBe("nightly research");
    // The pre-existing metadata (graduated scopes) is preserved alongside the standing plan.
    expect(input.metadata?.["graduatedScopes"]).toEqual(["net:read", "fs:workspace"]);
    expect(createManagedAgentSpec(input).schedule).toBe("*/5 * * * *");
    await work.stop();
  });

  it("refuses a standing plan with no schedule to fire it (12C.5)", async () => {
    const work = await startWorkAgent("grad-sched-bad");
    const plan = { kind: "command-plan" as const, steps: [{ command: NODE, args: ["-e", "process.exit(0)"] }] };
    try {
      work.graduateCategory("research", { accountId: "acct-6", scheduledTaskInput: plan });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isWorkAgentError(error, "invalid_config")).toBe(true);
    }
    await work.stop();
  });

  it("leaves metadata free of a standing plan when none is supplied (12C.5, backward compatible)", async () => {
    const work = await startWorkAgent("grad-sched-none");
    const input = work.graduateCategory("research", { accountId: "acct-7", schedule: "*/5 * * * *" });
    expect(input.metadata?.["scheduledTaskInput"]).toBeUndefined();
    await work.stop();
  });

  it("a launch-read-only category graduates with risky actions denied, not merely approval-gated", async () => {
    const work = await startWorkAgent("grad-readonly");
    const ops = work.graduateCategory("operations", { accountId: "acct-ro" });
    expect(ops.approvalPolicy).toEqual({ riskyActions: "deny" });
    // A category that is not read-only at launch keeps the approval floor.
    expect(work.graduateCategory("research", { accountId: "acct-rw" }).approvalPolicy).toEqual({ riskyActions: "require_approval" });
    await work.stop();
  });

  it("per-org tightening lowers the risky-action mode to deny (never loosens the floor)", async () => {
    const work = await startWorkAgent("grad-tighten");
    const input = work.graduateCategory("browser", { accountId: "acct-3", tighten: "deny" });
    expect(input.approvalPolicy).toEqual({ riskyActions: "deny" });
    await work.stop();
  });
});

describe("safety floor — risk-tiered, un-loosenable (typed refusals)", () => {
  it("risky actions default to require_approval for every tier", () => {
    expect(autonomyToApprovalPolicy("free")).toEqual({ riskyActions: "require_approval" });
    expect(autonomyToApprovalPolicy("ask_first")).toEqual({ riskyActions: "require_approval" });
    expect(autonomyToApprovalPolicy("always_ask")).toEqual({ riskyActions: "require_approval" });
  });

  it("an always-ask action class cannot be configured below always_ask", () => {
    expect([...ALWAYS_ASK_ACTION_CLASSES]).toContain("payments");
    expect(() => assertActionClassFloor("payments", "always_ask")).not.toThrow();
    try {
      assertActionClassFloor("payments", "free");
      throw new Error("should have thrown");
    } catch (error) {
      expect(isWorkAgentError(error, "floor_violation")).toBe(true);
    }
    try {
      assertActionClassFloor("not_a_class", "always_ask");
      throw new Error("should have thrown");
    } catch (error) {
      expect(isWorkAgentError(error, "unknown_action_class")).toBe(true);
    }
  });

  it("refuses a category autonomy override below its floor (browser cannot go free)", () => {
    try {
      defineWorkAgent({ name: "loosen", autonomy: { browser: "free" } });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isWorkAgentError(error, "floor_violation")).toBe(true);
    }
  });

  it("refuses an autonomy override for an unknown category", () => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      defineWorkAgent({ name: "bogus", autonomy: { nope: "free" } as any });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isWorkAgentError(error, "unknown_category")).toBe(true);
    }
  });

  it("refuses a tool grant outside a category's allowlist (both at define + graduate time)", async () => {
    const work = await startWorkAgent("grant-guard");
    // Define-time: a tool name the research category does not declare.
    try {
      work.defineCategoryTool("research", { name: "delete_everything", description: "d", handler: async () => 1 });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isWorkAgentError(error, "grant_out_of_category")).toBe(true);
    }
    // Graduate-time: an admitted tool granted to a category whose allowlist excludes it.
    const tool = work.harness.defineTool({
      name: "web_fetch", // in research's allowlist, NOT in code's
      description: "fetch",
      source: "module.exports = (i) => i;",
      probes: [probe],
      probeEnv: fixedEnv(1, 0)
    });
    await tool.admit();
    try {
      work.graduateCategory("code", { accountId: "acct-4", toolGrants: [tool] });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isWorkAgentError(error, "grant_out_of_category")).toBe(true);
    }
    await work.stop();
  });
});

describe("OS-first invariant — the module imports only the SDK surface + contracts (grep-enforced)", () => {
  it("has no direct runtime-internal / createHarnessOs import anywhere in the work-agent module", () => {
    const moduleDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "harness-os", "work-agent");
    const files = ["errors.ts", "types.ts", "categories.ts", "safety-floor.ts", "harness.ts", "index.ts"];
    const importRe = /(?:import|export)[^'"]*from\s*['"]([^'"]+)['"]/g;
    const isAllowed = (spec: string): boolean =>
      spec.startsWith("./") ||
      spec.startsWith("../sdk/") ||
      spec === "../../harness-os-contracts.js" ||
      spec === "../managed/types.js";

    // Strip comments so the enforcement is over CODE, not the doc prose that names the invariant.
    const stripComments = (s: string): string =>
      s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

    for (const file of files) {
      const code = stripComments(readFileSync(path.join(moduleDir, file), "utf8"));
      expect(code, `${file} touches the runtime factory directly`).not.toContain("createHarnessOs");
      expect(code, `${file} imports the runtime module directly`).not.toContain("harness-os-runtime");
      let match: RegExpExecArray | null;
      while ((match = importRe.exec(code)) !== null) {
        const spec = match[1]!;
        expect(isAllowed(spec), `${file} imports a non-SDK/contract module: ${spec}`).toBe(true);
      }
    }
  });
});

describe("live start — a category agent runs a governed verify in-process", () => {
  it("spawns a research agent whose main verifies a real command against reality", async () => {
    const work = await startWorkAgent("live-research");
    const agent = work.defineCategoryAgent("research", async (ctx) => {
      await ctx.exec({ command: NODE, args: ["-e", "require('fs').writeFileSync('report.txt','cited')"] });
      const receipt = await ctx.verify([
        NODE,
        "-e",
        "process.exit(require('fs').readFileSync('report.txt','utf8').includes('cited') ? 0 : 1)"
      ]);
      return receipt.status;
    });
    const run = await agent.start();
    expect(run.error).toBeUndefined();
    expect(run.value).toBe("passed");
    expect(run.record.status).toBe("stopped");
    expect(run.receipts[0]?.status).toBe("passed");
    expect(run.promotions[0]?.decision).toBe("promote");
    await work.stop();
  });
});
