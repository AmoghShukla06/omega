// HarnessProfile.memory and the fields that only label a profile. `memory.persistDir` gives every
// task one durable memory and learning store; `id` and `verificationMode` change what the run is
// recorded as, not what it does.
import { createHarnessAgent, leanProfile } from "@omega/agent-harness";
import type { ModelProvider } from "@omega/core";

export async function main(provider: ModelProvider, persistDir: string) {
  const fresh = createHarnessAgent({ provider, profile: leanProfile({ webSearch: false }), sandboxKind: "local" });
  const durable = createHarnessAgent({
    provider,
    profile: leanProfile({ webSearch: false, memory: { persistDir } }),
    sandboxKind: "local" // (1)
  });
  const relabelled = createHarnessAgent({
    provider,
    profile: leanProfile({
      webSearch: false,
      id: "lean-audit", // (2)
      verificationMode: "executed-spec-audit"
    }),
    sandboxKind: "local"
  });
  const task = { taskId: "note", goal: "Say ok." };
  return {
    fresh: await fresh.runTask(task),
    durable: await durable.runTask(task),
    fingerprints: [fresh, relabelled].map((agent) => agent.composition.profileFingerprint) // (3)
  };
}
