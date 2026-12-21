// HarnessConfig: rootDir and planes. Without rootDir the harness keeps everything in memory and has
// no artifact store; with it, state is written under the directory and read back on the next boot.
// planes.artifacts: false turns the artifact store off even with a rootDir.
import { join } from "node:path";
import { defineHarness, type HarnessConfig } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

async function bootAndRun(config: HarnessConfig) {
  const harness = await defineHarness(config).start();
  const run = await harness
    .defineAgentProcess({
      name: "archiver",
      main: async (ctx) => ctx.artifacts.put("nightly totals", { kind: "text" }) // (1)
    })
    .start();
  await harness.stop();
  return {
    durable: harness.durable,
    artifact: run.error === undefined ? "stored" : (run.error as { code?: string }).code
  };
}

export async function main() {
  const root = tempRoot();
  const sandboxOptions = { baseDir: join(root, "sandboxes") };
  const inMemory = await bootAndRun({ name: "desk", sandbox: "local", sandboxOptions });
  const onDisk = await bootAndRun({ name: "desk", rootDir: join(root, "state"), sandbox: "local", sandboxOptions });
  const noArtifacts = await bootAndRun({
    name: "desk",
    rootDir: join(root, "state"), sandbox: "local",
    sandboxOptions,
    planes: { artifacts: false } // (2)
  });

  const rootDir = join(root, "state");
  const reboot = await defineHarness({ name: "desk", rootDir, sandboxOptions, sandbox: "local" }).start();
  const remembered = reboot.os.processes.listProcesses().map((record) => record.status); // (3)
  await reboot.stop();
  return { root, inMemory, onDisk, noArtifacts, remembered };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
