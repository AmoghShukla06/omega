import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import * as core from "@omega/core";
import type { ModelProvider, ModelResponse, TraceEvent, TraceSink } from "@omega/core";
import { expect, it } from "vitest";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const DRAFT = "Partial task answer";

it("does not publish a capped draft as the final answer under the no-cap sentinel", async () => {
  const requests: number[] = [];
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"],
    async generate(): Promise<ModelResponse> {
      requests.push(requests.length);
      if (requests.length > 1) throw new Error("Unexpected extra request");
      return { content: DRAFT, raw: { finish_reason: "length" } };
    }
  };
  const events: TraceEvent[] = [];
  const outputs: unknown[] = [];
  const sink: TraceSink = {
    record(event) {
      events.push(event);
      const output = core.traceEventDetail(event)?.output;
      if (output !== undefined) outputs.push(output);
    }
  };
  const root = resolve(".omega/output-cap-sentinel");
  mkdirSync(root, { recursive: true });
  const workdir = mkdtempSync(join(root, "harness-"));
  const unregister = core.registerTraceEventDetailConsumer();
  try {
    const agent = createHarnessAgent({
      profile: leanProfile({ maxTurns: Number.MAX_SAFE_INTEGER }), provider, traceSinks: [sink],
      // Same preflight stub as output-cap-recovery-harness.test.ts; no reply here is an answer to verify.
      executedVerifierSandboxFor: () => Object.assign(core.createSandbox({ mode: "none" }), {
        async beginExecutedVerificationAttempt(): Promise<never> { throw new Error("Unexpected verification"); }
      }),
      sandboxKind: "local"
    });
    const result = await agent.runTask({ taskId: "cap", goal: "Finish the task.", workdir });
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ status: "failed", output: "", error: "output truncated before a terminal answer" });
    expect(events.map((event) => event.kind)).not.toContain("run.finished");
    expect(outputs).toEqual([]);
  } finally {
    unregister();
    rmSync(workdir, { recursive: true, force: true });
  }
});
