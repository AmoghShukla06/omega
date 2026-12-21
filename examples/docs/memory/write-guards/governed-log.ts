// The governed runtime screens every content event it appends to its memory event log.
import { createMemoryScopeRef, defineHarness, MemoryEventLogError } from "@omega/core";

export async function screenOnTheGovernedLog(rootDir: string) {
  const harness = await defineHarness({ name: "memory-desk", rootDir, sandbox: "local" }).start();
  try {
    const scope = createMemoryScopeRef({ id: "user-alice", scope: "user", userId: "alice" });
    const producer = { id: "support-agent", source: "conversation" as const };

    const kept = harness.os.memory.append({ // (1)
      kind: "observe", scope, producer, content: { text: "Alice's email is alice@example.com." }
    });
    console.log(`stored: ${kept.content?.text}`);

    try {
      harness.os.memory.append({
        kind: "observe", scope, producer, content: { text: "Her token is AKIAIOSFODNN7EXAMPLE." }
      });
    } catch (error) {
      if (!(error instanceof MemoryEventLogError)) throw error;
      const blockedBy = JSON.stringify(error.details?.blockedBy);
      console.log(`refused: ${error.code}, blocked by ${blockedBy}`); // (2)
    }
    console.log(`events in the log: ${harness.os.memory.list().length}`);
    return kept;
  } finally {
    await harness.stop();
  }
}

// Plumbing for CI, not part of the example: a throwaway directory for the harness.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-guards-"));
  try {
    return await screenOnTheGovernedLog(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
