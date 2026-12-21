// Omega Agent Harness OS - SDK graduation tests (Phase 8, §3).
//
// Proves the one-file -> daemon-managed mapping: `toManagedAgentSpec` / `AgentProcessHandle.graduate`
// serialize identity + governance into a `ManagedAgentSpecInput` that `createManagedAgentSpec` accepts,
// mapping every field (purpose, admitted tool/skill grants, per-agent memory scope, budget, sandbox,
// schedule, approval) — cost/tokens -> perTask, maxWallMs -> monthly (the process budget the watchdog
// enforces) — and preserving what the managed spec has no field for (scopes) under metadata. Grants are
// admitted-only: a draft tool / un-admitted skill throws its typed refusal,
// a missing account is `not_graduatable` - never a silent drop. Also covers the additive `allowedSkills`
// validation (mirrors allowedTools).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness, isHarnessSdkError, toManagedAgentSpec } from "./harness-os-sdk.js";
import type { HarnessHandle, ToolProbeEnv } from "./harness-os-sdk.js";
import { createManagedAgentSpec, ManagedAgentError } from "./harness-os-managed-agents.js";
import { createMemoryScopeRef } from "./harness-os-contracts.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sdk-grad-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function fixedEnv(withoutCode: number, withCode: number): ToolProbeEnv {
  return {
    executeWithout: async () => ({ exitCode: withoutCode, stdout: "", stderr: "", timedOut: false }),
    executeWith: async () => ({ exitCode: withCode, stdout: "", stderr: "", timedOut: false })
  };
}
const probe = { id: "outcome-1", script: "#!/usr/bin/env sh\nexit 0\n" };

async function startHarness(name: string): Promise<HarnessHandle> {
  return defineHarness({ name, rootDir: scratchDir(), sandbox: "local" }).start();
}

/** An agent handle with an admitted tool + admitted skill, ready to graduate. */
async function admittedAgent(h: HarnessHandle) {
  const tool = h.defineTool({
    name: "converter",
    description: "converts input",
    source: "module.exports = (i) => i;",
    probes: [probe],
    probeEnv: fixedEnv(1, 0)
  });
  await tool.admit();
  const skill = h.defineSkill({ manifest: { name: "writer", version: "1.0.0", description: "the writer skill" } });
  await skill.admit();
  const agent = h.defineAgentProcess({
    name: "Report Writer",
    duty: "produce a verified report",
    scopes: ["fs:read", "fs:write"],
    budget: { maxCostUsd: 1.0, maxTokens: 1000, maxWallMs: 60_000 },
    main: async () => "ok"
  });
  return { tool, skill, agent };
}

describe("graduation - one-file agent -> managed spec", () => {
  it("maps every field and createManagedAgentSpec accepts the result", async () => {
    const h = await startHarness("grad-happy");
    const { tool, skill, agent } = await admittedAgent(h);

    const input = agent.graduate({
      accountId: "acct-1",
      toolGrants: [tool],
      skillGrants: [skill],
      schedule: "0 9 * * 1"
    });

    expect(input.id).toBe("report-writer"); // slug of "Report Writer"
    expect(input.name).toBe("Report Writer");
    expect(input.purpose).toBe("produce a verified report"); // duty -> purpose
    expect(input.accountId).toBe("acct-1");
    expect(input.allowedTools).toEqual(["converter"]);
    expect(input.allowedSkills).toEqual(["writer"]);
    expect(input.memoryScope.id).toBe("agent:report-writer");
    expect(input.memoryScope.scope).toBe("agent");
    expect(input.sandboxPolicy).toEqual({ kind: "local", envPassthrough: [] });
    // cost/tokens -> perTask (executor ceiling); maxWallMs -> monthly (the long-lived PROCESS budget the
    // daemon wall-budget watchdog enforces). No longer dropped to metadata — a graduated agent is wall-killable.
    expect(input.budget).toEqual({ perTask: { maxCostUsd: 1.0, maxTokens: 1000 }, monthly: { maxWallMs: 60_000 } });
    expect(input.schedule).toBe("0 9 * * 1");
    expect(input.channels).toEqual([]);
    expect(input.approvalPolicy).toEqual({ riskyActions: "require_approval" }); // fail-closed default
    // Only the label-scopes ride in metadata now; maxWallMs is a real budget, not a dropped note.
    expect(input.metadata).toEqual({ graduatedScopes: ["fs:read", "fs:write"] });

    // The managed layer accepts it and versions it (same kernels, no rewrite).
    const spec = createManagedAgentSpec(input);
    expect(spec.version).toBe(1);
    expect(spec.allowedTools).toEqual(["converter"]);
    expect(spec.allowedSkills).toEqual(["writer"]);
    expect(spec.purpose).toBe("produce a verified report");
    await h.stop();
  });

  it("the pure toManagedAgentSpec matches the handle convenience and round-trips admitted grants", async () => {
    const h = await startHarness("grad-pure");
    const { tool, skill, agent } = await admittedAgent(h);
    const viaHandle = agent.graduate({ accountId: "acct-2", toolGrants: [tool], skillGrants: [skill] });
    const viaPure = toManagedAgentSpec(agent.definition, {
      accountId: "acct-2",
      sandboxKind: "local",
      toolGrants: [tool],
      skillGrants: [skill]
    });
    expect(viaHandle).toEqual(viaPure);
    expect(viaHandle.allowedTools).toEqual(["converter"]);
    expect(viaHandle.allowedSkills).toEqual(["writer"]);
    await h.stop();
  });
});

describe("graduation - fail-closed refusals (never a silent drop)", () => {
  it("throws not_graduatable without an owning account", async () => {
    const h = await startHarness("grad-noacct");
    const agent = h.defineAgentProcess({ name: "orphan", main: async () => 1 });
    expect(() => agent.graduate({ accountId: "  " })).toThrow();
    try {
      agent.graduate({ accountId: "" });
    } catch (error) {
      expect(isHarnessSdkError(error, "not_graduatable")).toBe(true);
    }
    await h.stop();
  });

  it("throws tool_not_admitted for a draft tool grant", async () => {
    const h = await startHarness("grad-drafttool");
    const draft = h.defineTool({ name: "draft-tool", description: "d", handler: async () => 1 });
    const agent = h.defineAgentProcess({ name: "user", main: async () => 1 });
    try {
      agent.graduate({ accountId: "acct-3", toolGrants: [draft] });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isHarnessSdkError(error, "tool_not_admitted")).toBe(true);
    }
    await h.stop();
  });

  it("throws skill_not_admitted for an un-admitted skill grant", async () => {
    const h = await startHarness("grad-unadmskill");
    const skill = h.defineSkill({ manifest: { name: "unadmitted", version: "1.0.0", description: "d" } });
    // NOT admitted (admit() never called).
    const agent = h.defineAgentProcess({ name: "user", main: async () => 1 });
    try {
      agent.graduate({ accountId: "acct-4", skillGrants: [skill] });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isHarnessSdkError(error, "skill_not_admitted")).toBe(true);
    }
    await h.stop();
  });
});

describe("managed spec - additive allowedSkills validation (mirrors allowedTools)", () => {
  const base = {
    id: "a1",
    name: "A1",
    purpose: "do things",
    accountId: "acct",
    memoryScope: createMemoryScopeRef({ id: "agent:a1", scope: "agent", agentId: "a1" }),
    sandboxPolicy: { kind: "local" as const },
    approvalPolicy: { riskyActions: "require_approval" as const }
  };

  it("defaults to [] when absent and trims/dedupes when present", () => {
    expect(createManagedAgentSpec(base).allowedSkills).toEqual([]);
    expect(createManagedAgentSpec({ ...base, allowedSkills: [" s1 ", "s1", "s2"] }).allowedSkills).toEqual(["s1", "s2"]);
  });

  it("rejects a non-string skill entry", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => createManagedAgentSpec({ ...base, allowedSkills: [42 as any] })).toThrow();
  });
});
