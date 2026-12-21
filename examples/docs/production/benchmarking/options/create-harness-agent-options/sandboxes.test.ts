// What sandboxFor, workdirRoot and the executed-verifier options change about a task's run.
import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { test } from "node:test";
import { alphaParityProfile, createHarnessAgent, type ExecutedVerifierSandbox } from "@omega/agent-harness";
import { createSandbox } from "@omega/core";
import { standInModel } from "../stand-in-model.ts";
import { main, verifier } from "./sandboxes.ts";

test("sandboxFor receives the seeded files; a task without a workdir gets one under workdirRoot", async (t) => {
  const provider = standInModel([{ content: "It says MAGIC-73." }]);
  const { result, seeded, workdirRoot } = await main(provider);
  t.after(() => rmSync(workdirRoot, { recursive: true, force: true }));
  assert.equal(result.status, "completed");
  assert.deepEqual(seeded, ["data.txt"]);
  const made = readdirSync(workdirRoot);
  assert.equal(made.filter((name) => name.startsWith("omega-harness-") && !name.endsWith(".audit")).length, 1);
});

test("a profile that needs an isolated verifier fails closed before any model call", async () => {
  const provider = standInModel([{ content: "Fixed." }]);
  const { noVerifier, contradiction } = await verifier(provider);
  assert.equal(noVerifier.status, "failed");
  assert.deepEqual([noVerifier.preflight?.status, noVerifier.preflight?.reason], ["inconclusive", "isolated-verifier-unavailable"]);
  // A verifier sandbox must be able to start an isolated attempt; a plain local sandbox cannot.
  const plainSandbox = await createHarnessAgent({
    provider,
    profile: alphaParityProfile(),
    executedVerifierSandboxFor: (_task, workdir) =>
      createSandbox({ mode: "local", root: workdir }) as unknown as ExecutedVerifierSandbox,
    sandboxKind: "local"
  }).runTask({ taskId: "fix-bug", goal: "Fix the failing test." });
  assert.deepEqual([plainSandbox.status, plainSandbox.preflight?.reason], ["failed", "isolated-verifier-capability-missing"]);
  assert.equal(provider.requests.length, 0);
  // The profile declares "block"; a contradicting restatement throws instead of overriding it.
  assert.equal(contradiction, 'executed-verification isolation policy is declared "block"; refusing a contradicting "abstain"');
});
