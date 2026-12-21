// Child for harness-os-workspace-sweep.test.ts: start a harness on argv[2] (sandbox base argv[3]),
// run an agent process, print its workspace root, then SIGKILL this process from inside `main`, so
// the `finally` that destroys the workspace never runs.
import { defineHarness } from "./harness-os-sdk.js";

const [rootDir, baseDir] = process.argv.slice(2);
const harness = await defineHarness({ name: "doomed", rootDir: rootDir!, sandboxOptions: { baseDir: baseDir! }, sandbox: "local" }).start();
await harness
  .defineAgentProcess({
    name: "killed-mid-run",
    main: async (ctx) => {
      process.stdout.write(`${ctx.workspace.rootDir}\n`, () => process.kill(process.pid, "SIGKILL"));
      await new Promise(() => {});
    }
  })
  .start();
