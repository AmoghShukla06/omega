// GovernedCommandSpec: command, args and cwd. The command runs with its arguments as an argv list
// (no shell), in the workspace or in `cwd` resolved against it; its exit code is the receipt.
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
  const passing = await harness.runGovernedCommand({
    files: { "pkg/VERSION": "2.4.0" },
    command: node,
    args: ["-e", "process.exit(require('fs').readFileSync('VERSION', 'utf8') === '2.4.0' ? 0 : 1)"],
    cwd: "pkg" // (1)
  });
  const failing = await harness.runGovernedCommand({
    command: node,
    args: ["-e", "process.exit(2)"]
  });
  const literal = await harness.runGovernedCommand({
    command: node,
    args: ["-e", "process.exit(process.argv[1] === '$HOME; echo' ? 0 : 1)", "$HOME; echo"] // (2)
  });
  await harness.stop();
  const line = (result: typeof passing) =>
    `${result.receipt.status} -> ${result.decision.decision}`;
  return { root, passing: line(passing), failing: line(failing), literal: line(literal) };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
