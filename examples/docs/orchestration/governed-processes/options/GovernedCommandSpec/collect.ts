// GovernedCommandSpec: collect and subjectKind. collect stores matching workspace files as
// artifacts after the verified command runs, and makes "artifact" the default subject kind. It
// needs a harness with a rootDir: without one, the call fails before anything runs.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

const node = process.execPath;
const REPORT = "require('fs').mkdirSync('out'); require('fs').writeFileSync('out/report.md', '#')";

export async function main() {
  const root = tempRoot();
  const sandboxOptions = { baseDir: join(root, "sandboxes") };
  const rootDir = join(root, "state");
  const durable = await defineHarness({ name: "desk", rootDir, sandboxOptions, sandbox: "local" }).start();
  const collected = await durable.runGovernedCommand({
    command: node,
    args: ["-e", REPORT],
    collect: ["out/*.md"]
  });
  const plain = await durable.runGovernedCommand({ command: node, args: ["-e", "0"] });
  const renamed = await durable.runGovernedCommand({
    command: node,
    args: ["-e", "0"],
    subjectKind: "migration"
  });
  await durable.stop();

  const inMemory = await defineHarness({ name: "desk", sandboxOptions, sandbox: "local" }).start();
  const refused = await inMemory
    .runGovernedCommand({ command: node, args: ["-e", REPORT], collect: ["out/*.md"] }) // (1)
    .catch((error: { code?: string }) => error.code);
  await inMemory.stop();
  return {
    root,
    artifacts: collected.artifacts.map((artifact) => artifact.metadata?.relativePath),
    kinds: [collected, plain, renamed].map((result) => result.decision.subject.kind), // (2)
    refused
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
