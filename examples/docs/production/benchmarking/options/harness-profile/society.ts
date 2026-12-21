// HarnessProfile.society: run a task as a group of agents. `flat` decomposes the goal and runs the
// members; `verified` only accepts a result that the task's own check command passes.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarnessAgent, leanProfile, societyProfile } from "@omega/agent-harness";
import type { ModelProvider } from "@omega/core";

const tempDir = () => mkdtempSync(join(tmpdir(), "omega-harness-"));

export async function main(provider: () => ModelProvider) {
  const flat = await createHarnessAgent({
    provider: provider(),
    profile: societyProfile({ webSearch: false }),
    sandboxKind: "local" // (1)
  }).runTask({ taskId: "trip", goal: "Plan a two-day trip." });

  const verified = createHarnessAgent({
    provider: provider(),
    profile: leanProfile({
      webSearch: false,
      society: { mode: "verified", verifiedMaxDepth: 1 } // (2)
    }),
    sandboxKind: "local"
  });
  const goal = "Write hi to out.txt.";
  const dirs = { checked: tempDir(), unchecked: tempDir() };
  const checked = await verified.runTask({
    taskId: "checked",
    goal,
    workdir: dirs.checked,
    metadata: { verifyCommand: "test -f out.txt" } // (3)
  });
  const unchecked = await verified.runTask({ taskId: "unchecked", goal, workdir: dirs.unchecked });
  return { flat, checked, unchecked, dirs };
}
