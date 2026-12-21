// GovernedCommandSpec: files, setup, label and keepWorkspace. files seeds the workspace, setup
// steps run first for their side effects (their exit codes are not checked), and keepWorkspace
// hands the workspace back instead of destroying it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

const node = process.execPath;

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const kept = await harness.runGovernedCommand({
    label: "nightly-build", // (1)
    files: { "input.csv": "a,b\n1,2\n" }, // (2)
    setup: [
      { command: node, args: ["-e", "process.exit(7)"] }, // (3) its exit code is ignored
      { command: node, args: ["-e", "require('fs').writeFileSync('rows.txt', '1')"] }
    ],
    command: node,
    args: ["-e", "process.exit(require('fs').existsSync('rows.txt') ? 0 : 1)"],
    keepWorkspace: true // (4)
  });
  const workspace = kept.workspace!;
  const seeded = readFileSync(join(workspace.rootDir, "input.csv"), "utf8");
  await harness.os.sandbox.destroyWorkspace(workspace); // you own a kept workspace
  const destroyed = !existsSync(workspace.rootDir);
  await harness.stop();
  return { root, receipt: kept.receipt.status, label: workspace.label, seeded, destroyed };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
