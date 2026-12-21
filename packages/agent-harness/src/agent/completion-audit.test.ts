// Deterministic scripted-provider evidence: the harness profile flag reaches core's run option.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, type HarnessProfile } from "./profiles.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/**
 * The serialisation of a result without the fields that differ between runs or between builds (wall-clock times and
 * the attestation digests, which hash the runtime's own code). Everything the run reports about its outcome stays.
 */
function stableJson(result: Awaited<ReturnType<typeof run>>["result"]): string {
  const { startedAtMs: _s, endedAtMs: _e, surfaceParityAttestation: _p, executionCompositionAttestation: _c, transcriptRef, ...rest } =
    result as unknown as Record<string, unknown> & { transcriptRef: { messages: unknown; metadata: Record<string, unknown> } };
  return JSON.stringify({ ...rest, messages: transcriptRef.messages, metadataKeys: Object.keys(transcriptRef.metadata) });
}

/** A synthetic tool that declares it changes state; the harness run offers it next to `file_read`. */
const updateRecord = { name: "update_record", description: "Fixture tool that changes a record", inputSchema: { type: "object" },
  mutating: true, execute: () => ({ ok: true }) } as ToolDefinition;

async function run(profile: HarnessProfile, extraTools: readonly ToolDefinition[] = []) {
  const parent = resolve(process.cwd(), ".omega/completion-audit");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "fixture-"));
  roots.push(root);
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "audit-script", supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> { requests.push(request); return { content: "Done." }; }
  };
  const result = await createHarnessAgent({ profile: { ...profile, webSearch: false }, provider, ...(extraTools.length > 0 ? { extraTools } : {}), sandboxKind: "local" })
    .runTask({ taskId: "completion-audit", goal: "Say done.", workdir: root, maxTurns: 4, allowedTools: ["file_read", ...extraTools.map((t) => t.name)] });
  return { result, requests };
}

describe("harness completionAudit profile flag", () => {
  it("reports the audit counters and offers the plan tool when on", async () => {
    const { result, requests } = await run({ ...leanProfile(), completionAudit: true }, [updateRecord]);
    expect(result.completionAudit).toEqual({ auditTriggered: 0, auditPendingAtEnd: 0, oneActionDeferrals: 0, completionAuditEvaluations: 1 });
    expect(requests[0]!.tools.map((t) => t.name)).toContain("omega_plan_action");
  });

  it("is unchanged when off: no counters, no plan tool", async () => {
    const { result, requests } = await run(leanProfile());
    expect(result.completionAudit).toBeUndefined();
    expect(requests[0]!.tools.map((t) => t.name)).not.toContain("omega_plan_action");
  });

  it("R3: the harness counter block has the exact key set, all non-negative integers", async () => {
    const { result } = await run({ ...leanProfile(), completionAudit: true }, [updateRecord]);
    const block = result.completionAudit as Record<string, number>;
    expect(Object.keys(block).sort()).toEqual(["auditPendingAtEnd", "auditTriggered", "completionAuditEvaluations", "oneActionDeferrals"]);
    for (const value of Object.values(block)) expect(Number.isInteger(value) && value >= 0).toBe(true);
    expect(block["completionAuditEvaluations"]).toBeGreaterThan(0);
  });

  it("H1: on with no mutating tool: no plan tool and no counters", async () => {
    const { result, requests } = await run({ ...leanProfile(), completionAudit: true });
    expect(requests[0]!.tools.map((t) => t.name)).toEqual(["file_read"]);
    expect(result.completionAudit).toBeUndefined();
  });

  it("R4: off has no completion-audit block and a fixed serialisation", async () => {
    const { result } = await run({ ...leanProfile(), verifyGate: "off" }); // the verify gate is on by default; this case pins the audit-off serialisation
    expect(result.completionAudit).toBeUndefined();
    expect(stableJson(result)).toBe(
      "{\"taskId\":\"completion-audit\",\"status\":\"completed\",\"output\":\"Done.\",\"turns\":1,\"toolCalls\":0,\"toolsUsed\":[],\"toolFailures\":0,\"artifacts\":[],\"messages\":[{\"role\":\"system\",\"content\":\"You are Omega, a rigorous autonomous agent. Solve the given task END-TO-END using your tools: inspect before acting, verify every claim by execution or direct observation, and state the final answer plainly. Never claim success you have not verified. When the task asks for a specific output format, produce exactly that format.\"},{\"role\":\"user\",\"content\":\"Say done.\"},{\"role\":\"assistant\",\"content\":\"Done.\"}],\"metadataKeys\":[\"contextPack\",\"contextVersion\"]}"
    );
  });
});
