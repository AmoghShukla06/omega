// The "What you see" blocks of the Societies and subagents troubleshooting page. Each case sets up
// one failure with no API key and prints what the caller gets. A member whose vendor refuses the key
// runs on a replayed 401; a member that never answers is a stand-in provider, which the page does not
// show. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CommandSubagentRunner,
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  createProviderFromModel,
  createShellSubagentProfile,
  defineHarness,
  LocalSandbox,
  runSociety,
  type ModelProvider,
  type SocietyRuntimeOptions
} from "@omega/core";

import { withReplay } from "../../../../_shared/replay-fetch.ts";
import { CANDIDATES, PLAN, ROLES } from "./crew.ts";
import { workerErrors } from "./find-worker-errors.ts";

export { CANDIDATES, PLAN, ROLES };

/** Run the two-member society of the page with these options. */
export function society(options: SocietyRuntimeOptions = {}) {
  return runSociety("Research SQLite writers and review the findings", CANDIDATES, { societyId: "sqlite-research" }, {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    ...options
  });
}

/** The society with members on openai:gpt-4o-mini, while the vendor refuses the key (a replayed 401). */
export async function refusedSociety() {
  const { result, requests } = await withReplay("openai/unauthorized", () =>
    society({ workerProvider: createProviderFromModel("openai:gpt-4o-mini") })
  );
  return { result, requests };
}

const slow: ModelProvider = {
  id: "slow-model",
  supports: ["text"],
  generate: (request) =>
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("too late")), 5_000);
      request.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      });
    })
};

function withDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-hl2-society-")));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function subagent(command: string, args: string[], timeoutMs = 10_000) {
  return withDir(async (root) => {
    const profile = createShellSubagentProfile({ id: "reviewer", name: "Reviewer", command, args, timeoutMs });
    const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
    const result = await new CommandSubagentRunner().run({ task: "Review the diff.", profile, sandbox, parent: { agentId: "lead" } });
    return `status: ${result.status}, exit ${result.exitCode}, stderr: ${JSON.stringify(result.stderr.trim())}`;
  });
}

export const CASES: Readonly<Record<string, () => Promise<string>>> = {
  "illegal-transition": () =>
    withDir(async (dir) => {
      const harness = await defineHarness({ name: "release-desk", rootDir: join(dir, "state"), sandboxOptions: { baseDir: dir }, sandbox: "local" }).start();
      try {
        const crew = harness.defineSociety({ name: "release-crew", members: [{ name: "researcher", duty: "gather evidence" }] });
        const work = crew.assign({ description: "Fix the login timeout" });
        crew.complete(work.workItemId);
        return "completed";
      } finally {
        await harness.stop();
      }
    }),
  placeholder: async () => {
    const result = await society({ placeholderWorkers: true });
    return `status: ${result.status}\n${result.mergedArtifact}`;
  },
  "no-worker": () => society().then(() => "ran", (error: Error) => `${error.name}: ${error.message}`),
  "worker-error": async () => {
    const { result } = await refusedSociety();
    return `status: ${result.status}\n${workerErrors(result).join("\n")}`;
  },
  "wall-clock": async () => {
    const result = await society({ workerProvider: slow, termination: { maxWallClockMs: 300 } });
    return `status: ${result.status}, terminatedBy: ${result.terminatedBy}`;
  },
  "delegate-depth": async () => {
    createDelegateSocietyTool({ workerProvider: createProviderFromModel("openai:gpt-4o-mini"), defaultDepth: 5 });
    return "built";
  },
  "subagent-exit": () => subagent(process.execPath, ["-e", "console.error('lint failed: 3 errors'); process.exit(3)"]),
  "subagent-missing": () => subagent("code-reviewer", []),
  "subagent-timeout": () => subagent(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], 300),
  "not-git": () =>
    withDir(async (dir) => {
      mkdirSync(join(dir, "repo"));
      const run = spawnSync(process.execPath, [resolve("packages/cli/dist/index.js"), "delegated-work", "run",
        "--command", "/bin/sh", "--arg", "-c", "--arg", "true", "--task", "Fix the typo.", "--cwd", "repo", "--capture-patch"], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" }
      });
      return `${run.stdout}${run.stderr}`.trim().replace(join(dir, "repo"), "<dir>") + `\n(exit status ${run.status})`;
    })
};

export async function main(name = "illegal-transition"): Promise<string> {
  const run = CASES[name];
  if (run === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  try {
    return await run();
  } catch (error) {
    const { name: kind, message } = error as Error;
    const code = (error as { code?: string }).code;
    return `${kind}${code ? ` (${code})` : ""}: ${message}`;
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
