// HarnessConfig: sandbox and sandboxOptions. sandboxOptions shapes the default local provider:
// where workspaces go, how long a command may run, and how much output is kept. sandbox takes
// "local", "container", or a provider object of your own.
import { join } from "node:path";
import { createLocalSandboxProvider, defineHarness, type SandboxProvider } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

const node = process.execPath;

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "desk",
    sandboxOptions: {
      baseDir: join(root, "sandboxes"),
      defaultTimeoutMs: 300, // (1)
      maxOutputBytes: 64
    },
    sandbox: "local"
  }).start();
  const limited = await harness
    .defineAgentProcess({
      name: "runner",
      main: async (ctx) => {
        const slow = await ctx.exec({ command: node, args: ["-e", "setTimeout(() => {}, 5000)"] });
        const loud = await ctx.exec({
          command: node,
          args: ["-e", "console.log('x'.repeat(500))"]
        });
        return {
          slowTimedOut: slow.timedOut,
          loudBytes: loud.stdout.length,
          loudTruncated: loud.truncated
        };
      }
    })
    .start();
  await harness.stop();

  const seen: string[] = [];
  const local = createLocalSandboxProvider({ baseDir: join(root, "sandboxes") });
  const audited: SandboxProvider = { // (2)
    kind: local.kind,
    createWorkspace: (spec) => local.createWorkspace(spec),
    exec: (workspace, input, onOutput) => {
      seen.push(`exec ${(input.args ?? []).join(" ")}`);
      return local.exec(workspace, input, onOutput);
    },
    collectArtifacts: (workspace, patterns, artifacts, options) =>
      local.collectArtifacts(workspace, patterns, artifacts, options),
    destroyWorkspace: (workspace) => local.destroyWorkspace(workspace)
  };
  const custom = await defineHarness({ name: "audited-desk", sandbox: audited }).start();
  await custom
    .defineAgentProcess({
      name: "runner",
      main: (ctx) => ctx.exec({ command: node, args: ["-e", "0"] })
    })
    .start();
  await custom.stop();
  return { root, limited: limited.value, seen };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
