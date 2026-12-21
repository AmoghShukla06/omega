// A harness profile's `verifyGateMaxNudges` reaches the strict verify gate as core's `VerifyGatePolicy.maxNudges`, and a
// profile without it keeps the single reminder. A scripted provider, a temp workdir and the harness's own tools; no network.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VERIFY_GATE_NUDGE_TEXT, type JsonObject, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, type HarnessProfile } from "./profiles.js";

const roots: string[] = [];
function workspace(): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "profile-budget-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "p", scripts: { test: "node t.js" } }));
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

class ScriptedProvider implements ModelProvider {
  readonly id = "gate-profile-budget-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly ModelResponse[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest);
    const response = this.script[this.requests.length - 1];
    if (response === undefined) throw new Error(`unexpected request ${this.requests.length}`);
    return response;
  }
}

const write: ModelResponse = { content: "", toolCalls: [{ id: "write-1", name: "file_write", arguments: { path: "answer.txt", content: "42\n" } as JsonObject }] };
const done: ModelResponse = { content: "Done." };

async function run(profile: HarnessProfile, script: readonly ModelResponse[]) {
  const provider = new ScriptedProvider(script);
  const result = await createHarnessAgent({ profile: { ...profile, webSearch: false }, provider, sandboxKind: "local" })
    .runTask({ taskId: "budget", goal: "Write answer.txt.", workdir: workspace(), maxTurns: 12, allowedTools: ["file_write", "shell"] });
  const reminders = (provider.requests.at(-1)?.messages ?? []).filter((message) => message.role === "user" && message.content === VERIFY_GATE_NUDGE_TEXT);
  return { result, provider, reminders };
}

describe("HarnessProfile.verifyGateMaxNudges", () => {
  it("a profile with a budget of 3 sends back three unverified finishes, then allows the fourth and counts it", async () => {
    const { result, provider, reminders } = await run(leanProfile({ verifyGateMaxNudges: 3 }), [write, done, done, done, done]);
    expect(provider.requests).toHaveLength(5);
    expect(reminders).toHaveLength(3);
    expect(result.verifyGate).toMatchObject({ nudges: 3, overridden: 1 });
  });

  it("a profile without a budget sends back one unverified finish", async () => {
    const { result, provider, reminders } = await run(leanProfile(), [write, done, done]);
    expect(provider.requests).toHaveLength(3);
    expect(reminders).toHaveLength(1);
    expect(result.verifyGate).toMatchObject({ nudges: 1, overridden: 1 });
  });

  it("a budget out of range fails the task before any model request", async () => {
    const provider = new ScriptedProvider([write, done]);
    const outcome = await createHarnessAgent({ profile: { ...leanProfile({ verifyGateMaxNudges: 9 }), webSearch: false }, provider, sandboxKind: "local" })
      .runTask({ taskId: "budget", goal: "Write answer.txt.", workdir: workspace(), maxTurns: 12, allowedTools: ["file_write", "shell"] })
      .then((result) => ({ result }), (error: unknown) => ({ error }));
    expect(provider.requests).toHaveLength(0);
    if ("error" in outcome) expect(outcome.error).toBeInstanceOf(RangeError);
    else expect(JSON.stringify(outcome.result)).toContain("verifyGate.maxNudges must be an integer from 1 to 5");
  });
});
