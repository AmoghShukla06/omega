// Governed processes: one governed command. Seed a workspace, run setup for its side effects,
// verify one command whose exit code is the ground truth, collect artifacts, and record a
// promotion.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

const node = process.execPath;
const BUILD = "require('fs').copyFileSync('src.txt', 'dist.txt')";
const TEST = "process.exit(require('fs').readFileSync('dist.txt', 'utf8') === 'hello' ? 0 : 1)";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "build-desk",
    rootDir: join(root, "state"),
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const result = await harness.runGovernedCommand({
    files: { "src.txt": "hello" }, // (1)
    setup: [{ command: node, args: ["-e", BUILD] }], // (2)
    command: node, // (3)
    args: ["-e", TEST],
    collect: ["dist.txt"] // (4)
  });
  console.log(`receipt: ${result.receipt.status}`);
  console.log(`decision: ${result.decision.decision} (${result.decision.subject.kind})`);
  const stored = result.artifacts.map((artifact) => artifact.metadata?.relativePath);
  console.log(`artifacts: ${stored.join(", ")}`);
  await harness.stop();
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
