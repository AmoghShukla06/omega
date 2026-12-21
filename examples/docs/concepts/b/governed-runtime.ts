// The governed runtime: a harness boots a process table, and every agent process in it moves
// through the same lifecycle. One process finishes and its checked result is promoted; the other
// crosses its budget and is killed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHarness, type AgentProcessResult } from "@omega/core";

const node = process.execPath;
const WRITE = "require('fs').writeFileSync('notes.txt', 'All systems normal')";
const CHECK = "process.exit(require('fs').existsSync('notes.txt') ? 0 : 1)";

function statusPath(run: AgentProcessResult): string {
  const moves = run.record.events.filter((event) => event.toStatus !== undefined);
  return moves.map((event) => event.toStatus).join(" -> ");
}

export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-harness-"));
  const harness = await defineHarness({ name: "ops-desk", rootDir, sandbox: "local" }).start(); // (1)
  try {
    const writer = harness.defineAgentProcess({
      name: "note-writer",
      budget: { maxCostUsd: 0.1 },
      main: async (ctx) => {
        await ctx.exec({ command: node, args: ["-e", WRITE] }); // (2)
        ctx.recordSpend({ costUsd: 0.02 });
        return ctx.verify([node, "-e", CHECK]); // (3)
      }
    });
    const scanner = harness.defineAgentProcess({
      name: "page-scanner",
      budget: { maxCostUsd: 0.05 },
      main: async (ctx) => {
        for (let page = 1; page <= 5; page += 1) ctx.recordSpend({ costUsd: 0.02 }); // (4)
      }
    });

    const written = await writer.start();
    const scanned = await scanner.start();
    console.log(`note-writer: ${statusPath(written)}`);
    const [receipt, decision] = [written.receipts[0], written.promotions[0]];
    console.log(`  receipt ${receipt?.status}, decision ${decision?.decision}`);
    console.log(`page-scanner: ${statusPath(scanned)} (${scanned.record.endReasonCategory})`);
    const table = harness.os.processes.listProcesses(); // (5)
    console.log(`process table: ${table.map((p) => `${p.identity.role}=${p.status}`).join(", ")}`);
    return { written, scanned, table };
  } finally {
    await harness.stop();
    await rm(rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
