// CreateHarnessAgentOptions: where the benchmark agent's tools run. `sandboxFor` supplies each
// task's sandbox, `workdirRoot` is where a task without a workdir gets one, and the two verifier
// options decide what a profile that needs an isolated verifier does without one.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alphaParityProfile, createHarnessAgent, leanProfile } from "@omega/agent-harness";
import { createSandbox, type ModelProvider, type Sandbox } from "@omega/core";

export async function main(provider: ModelProvider) {
  const seeded: string[] = [];
  const recordingSandbox = (_task: unknown, workdir: string): Sandbox => {
    const sandbox = createSandbox({ mode: "local", root: workdir });
    const writeFile = sandbox.writeFile.bind(sandbox);
    sandbox.writeFile = async (path, contents) => {
      seeded.push(path);
      return writeFile(path, contents);
    };
    return sandbox;
  };
  const workdirRoot = mkdtempSync(join(tmpdir(), "omega-harness-root-"));
  const agent = createHarnessAgent({
    provider,
    profile: leanProfile({ webSearch: false }),
    sandboxFor: recordingSandbox, // (1)
    workdirRoot // (2)
  });
  const result = await agent.runTask({
    taskId: "read-data",
    goal: "What does data.txt say?",
    seedFiles: [{ path: "data.txt", contents: "MAGIC-73" }]
  });
  return { result, seeded, workdirRoot };
}

export async function verifier(provider: ModelProvider) {
  const agent = createHarnessAgent({ provider, profile: alphaParityProfile(), sandboxKind: "local" }); // (3)
  const noVerifier = await agent.runTask({ taskId: "fix-bug", goal: "Fix the failing test." });
  let contradiction = "";
  try {
    createHarnessAgent({
      provider,
      profile: alphaParityProfile(),
      executedVerificationIsolationPolicy: "abstain",
      sandboxKind: "local" // (4)
    });
  } catch (error) {
    contradiction = (error as Error).message;
  }
  return { noVerifier, contradiction };
}
