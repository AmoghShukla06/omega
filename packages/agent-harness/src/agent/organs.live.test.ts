import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile } from "./profiles.js";

/**
 * LIVE: the harness agent with EVERY organ on, on each vendor this machine can reach. What Omega must do
 * is asserted, not the model's wording: the harness runs the task through the sandbox (the file really is
 * written by a tool the model called), the adversarial-verify organ consults a skeptic over the SAME model
 * under the organ's own agent id, and the run ends completed with the organs composed.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/agent-harness exec vitest run src/agent/organs.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[organs.live] ${liveMatrixSummary(matrix)}`);

const TIMEOUT = 300_000;
// The local default (qwen2.5:0.5b) cannot call a tool, so Ollama joins only when a model that can is named.
const localToolModel = process.env.OMEGA_LIVE_MODEL_OLLAMA !== undefined;

for (const vendor of matrix) {
  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !localToolModel))(`organs on ${vendor.title}`, () => {
    it("every organ on: the model's tool call writes the file and the skeptic is consulted over the same model", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: vendor.vendor === "vertex" ? 5 : 12 });
      const seen: Array<{ agentId: string; model: string }> = [];
      // Every request is capped at 512 output tokens (free-tier vendors reject larger asks) and recorded.
      const spied = Object.create(model) as ModelProvider;
      Object.defineProperties(spied, {
        stream: { value: undefined },
        generate: {
          value: (request: ModelRequest) => {
            seen.push({ agentId: request.agent.id, model: request.agent.model });
            return model.generate({ ...request, maxOutputTokens: Math.min(request.maxOutputTokens ?? 512, 512) });
          }
        }
      });
      const workdir = mkdtempSync(join(tmpdir(), "organs-live-"));
      const handle = createHarnessAgent({
        profile: fullProfile({ maxTurns: 6 }),
        provider: spied,
        instructions: "You are a careful operator. You can only change files by CALLING the file_write tool: never say a file is written unless you called it and it succeeded. When the work is done, reply with one short sentence.",
        env: {},
        sandboxKind: "local"
      });
      try {
        const result = await handle.runTask({
          taskId: `organs-${vendor.vendor}`,
          goal: "Call the file_write tool once with path answer.txt and content 42 (just the two characters 4 and 2, no JSON, no quotes). After the tool succeeds, reply with the single word Done.",
          workdir,
          allowedTools: ["file_write"]
        });
        const written = (() => { try { return readFileSync(join(workdir, "answer.txt"), "utf8"); } catch { return ""; } })();
        // The adversarial-verify organ is a strict judge with one repair retry: the run either completes with the
        // skeptic's acceptance, or fails CLOSED with the organ's own rejection. It never completes unverified.
        const verifiedOrRefused = result.status === "completed" || /Adversarial verification rejected/.test(String(result.error));
        expect(verifiedOrRefused, `status ${result.status} error: ${String(result.error).slice(0, 400)}`).toBe(true);
        if (result.status === "completed") expect(result.toolsUsed).toContain("file_write");
        // The file is the evidence that the model's tool call ran in the sandbox, whatever the skeptic decided.
        expect(written).toContain("42");
        const skeptic = seen.filter((s) => s.agentId === "harness-skeptic");
        expect(skeptic.length).toBeGreaterThanOrEqual(result.status === "completed" ? 1 : 2); // a refusal came after the one repair retry
        expect(new Set(seen.map((s) => s.model))).toEqual(new Set([model.id]));
        expect(model.calls).toBe(seen.length);
      } finally {
        console.info(`[organs.live] ${vendor.vendor}: ${model.calls} call(s), requests by agent ${JSON.stringify(seen.map((s) => s.agentId))}`);
      }
    });
  });
}
