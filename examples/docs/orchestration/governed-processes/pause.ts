// Governed processes: a pause. While an operator has the process paused, ctx.memory.append is refused
// with `paused` and ctx.exec waits; after resume the command runs and main finishes normally.
import { join } from "node:path";
import { defineHarness, isHarnessSdkError } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "report-desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  let atWork!: () => void;
  const working = new Promise<void>((resolve) => (atWork = resolve));
  let carryOn!: () => void;
  const nextStep = new Promise<void>((resolve) => (carryOn = resolve));
  const writer = harness.defineAgentProcess({
    name: "report-writer",
    main: async (ctx) => {
      atWork();
      await nextStep;
      try {
        ctx.memory.append({ text: "draft saved" });
      } catch (error) {
        console.log(`memory.append while paused: ${isHarnessSdkError(error) ? error.code : error}`); // (1)
      }
      const write = await ctx.exec({ command: process.execPath, args: ["-e", "process.stdout.write('report written')"] }); // (2)
      console.log(`exec after resume: ${write.stdout}`);
      return write.stdout;
    }
  });
  const started = writer.start();
  await working;

  const [row] = harness.os.processes.listProcesses({ status: "running" });
  harness.os.processes.pause(row!.ref.id, { reason: "waiting for the finance numbers" }); // (3)
  carryOn();
  await new Promise((resolve) => setTimeout(resolve, 200));
  console.log(`after 200 ms: ${harness.os.processes.getProcess(row!.ref.id)!.status}`);
  harness.os.processes.resume(row!.ref.id); // (4)
  const result = await started;
  console.log(`status: ${result.record.status}`);
  await harness.stop();
  return { result };
}

if (process.argv[1] === import.meta.filename) await main();
