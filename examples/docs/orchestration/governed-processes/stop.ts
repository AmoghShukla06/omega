// Governed processes: stop a running process. An operator's kill on the process table reaches main:
// ctx.signal aborts with the kill's code, the command main is waiting on is terminated, and start()
// resolves at once instead of after the 30 seconds the command would have taken.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineHarness, type HarnessSdkError } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

// Stands in for a slow export: it marks that it has started, then takes 30 seconds.
const SLOW_EXPORT = 'require("fs").writeFileSync("started", ""); setTimeout(() => {}, 30_000)';

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "export-desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  let workspace: string | undefined;
  const exporter = harness.defineAgentProcess({
    name: "nightly-export",
    main: async (ctx) => {
      workspace = ctx.workspace.rootDir;
      ctx.signal.addEventListener("abort", () => console.log(`main told: ${ctx.signal.reason.code}`)); // (1)
      await ctx.exec({ command: process.execPath, args: ["-e", SLOW_EXPORT] }); // (2)
      return "exported";
    }
  });
  const started = exporter.start();
  while (workspace === undefined || !existsSync(join(workspace, "started"))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const [row] = harness.os.processes.listProcesses({ status: "running" });
  const killedAt = Date.now();
  harness.os.processes.kill(row!.ref.id, { reason: "exporting to the wrong customer" }); // (3)
  const result = await started; // (4)
  const error = result.error as HarnessSdkError;
  console.log(`status: ${result.record.status}`);
  console.log(`error: ${error.code}: ${error.message.replace(row!.ref.id, "<id>")}`);
  console.log(`start() resolved within a second: ${Date.now() - killedAt < 1_000}`);
  await harness.stop();
  return { result };
}

if (process.argv[1] === import.meta.filename) await main();
