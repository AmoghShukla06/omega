// Liveness of `organs.adversarialVerify.continueOnRefutation` on the exact composition the benchmark
// entry builds: long-horizon-v2, no web search, no foraging, maxTurns 1000, the option on with 2
// continuations. A judged refutation that exhausts its repairs must go back to work, twice, and then be
// delivered with resolution "refuted". An unjudged refutation never continues, and the option is on by default
// (2 continuations) unless it is set to `false`.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, type ModelProvider, type ModelRequest } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { longHorizonV2Profile, type HarnessProfile } from "./profiles.js";

const benchProfile = (maxContinuations: number | false | undefined): HarnessProfile => {
  const base = longHorizonV2Profile();
  const skeptic = base.organs.adversarialVerify;
  if (skeptic === false || skeptic.mode === "executed_spec") throw new Error("long-horizon-v2 must ship the model skeptic");
  return longHorizonV2Profile({
    webSearch: false,
    organs: {
      ...base.organs,
      foraging: false,
      adversarialVerify: {
        ...skeptic,
        ...(maxContinuations === false ? { continueOnRefutation: false as const }
          : maxContinuations !== undefined ? { continueOnRefutation: { maxContinuations } } : {})
      } as typeof skeptic
    },
    maxTurns: 1000
  });
};

/** The worker runs one shell command, then answers on every later call; the skeptic always answers `verdict`. */
function scripted(verdict: string) {
  const requests: ModelRequest[] = [];
  let workerCalls = 0;
  const provider: ModelProvider = {
    id: "liveness",
    supports: ["text", "tools"],
    async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      if (request.agent.id === "harness-skeptic") {
        if (verdict === "FAIL") throw new Error("skeptic model call failed");
        return { content: verdict };
      }
      workerCalls += 1;
      if (workerCalls === 1) return { content: "", toolCalls: [{ id: "c1", name: "shell", arguments: { command: "echo done" } }] };
      return { content: "ANSWER" };
    }
  };
  return { provider, skeptic: () => requests.filter((r) => r.agent.id === "harness-skeptic").length };
}

async function run(maxContinuations: number | false | undefined, verdict: string) {
  const trace = new InMemoryTraceSink();
  const p = scripted(verdict);
  const result = await createHarnessAgent({ profile: benchProfile(maxContinuations), provider: p.provider, traceSinks: [trace], sandboxKind: "local" })
    .runTask({ taskId: "liveness", goal: "Answer ANSWER.", workdir: mkdtempSync(join(tmpdir(), "refcont-live-")) });
  const kinds = (kind: string) => trace.events.filter((event) => event.kind === kind);
  return { result, kinds, skeptic: p.skeptic };
}

const JUDGED = "VERDICT: WRONG\nFLAW: still wrong";

describe("continueOnRefutation on the benchmark composition", () => {
  it("a judged refutation that exhausts its repairs continues twice, then delivers refuted", async () => {
    const { result, kinds } = await run(2, JUDGED);
    expect(result.status).toBe("completed");
    expect(kinds("model.adversarial_verify.continued").map((e) => (e.data as { count: number }).count)).toEqual([1, 2]);
    const exhausted = kinds("model.adversarial_verify.exhausted").map((e) => e.data as { delivery?: string; resolution?: string });
    expect(exhausted.map((e) => e.delivery)).toEqual(["continued", "continued", "delivered_refuted"]);
    expect(exhausted.at(-1)?.resolution).toBe("refuted");
    expect(result.verification).toMatchObject({ status: "refuted" });
  });

  it("an unjudged refutation never continues", async () => {
    // The skeptic's model call fails on every check, so no check judges the answer.
    const { kinds } = await run(2, "FAIL");
    expect(kinds("model.adversarial_verify.continued")).toHaveLength(0);
  });

  it("with the option set to false nothing continues", async () => {
    const { kinds } = await run(false, JUDGED);
    expect(kinds("model.adversarial_verify.continued")).toHaveLength(0);
  });

  it("without the option the default continues twice", async () => {
    const { kinds } = await run(undefined, JUDGED);
    expect(kinds("model.adversarial_verify.continued").map((e) => (e.data as { count: number }).count)).toEqual([1, 2]);
  });
});
