// The README's TypeScript notes: the docs preload is offline only, and a live checkout run uses
// `node --import tsx` with the resolver-only workspace preload. The docs preload resolves the package names
// but also installs the docs network guard, a test stand-in for model calls, so with it a run never reaches
// a provider. The resolver-only preload maps the README snippets' published `@future-agi/omega-core`
// imports to the built workspace packages and installs no guard.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const STAND_IN_CODE = "OMEGA_MODEL_FETCH_TEST_STAND_IN";
const PRELOAD = "./examples/docs/_shared/preload.ts";
const RESOLVER_PRELOAD = "./examples/docs/_shared/workspace-preload.mjs";
const SNIPPET = "examples/docs/orchestration/crew/crew.ts";
const LIVE_COMMAND = `node --import tsx --import ${RESOLVER_PRELOAD} <file>`;
const root = fileURLToPath(new URL("../../../", import.meta.url));
const readme = readFileSync(join(root, "README.md"), "utf8");

/** Runs `node <args>` from the repo root as a new user would: no NODE_OPTIONS, no inherited keys. */
function runNode(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = mkdtempSync(join(tmpdir(), "omega-readme-preload-"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: home,
    NO_COLOR: "1",
    OMEGA_NO_UPDATE_CHECK: "1",
    ...extraEnv,
  };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      { cwd: root, env, timeout: 90_000 },
      (error, stdout, stderr) => {
        rmSync(home, { recursive: true, force: true });
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

test("the README says the docs preload is offline only and shows the live command without it", () => {
  const note = readme.split("\n").find((line) => line.startsWith("> **Offline preload:**"));
  assert.ok(note, "README has the offline-only preload note");
  assert.ok(note.includes(PRELOAD) && note.includes("NetworkBlockedError"), note);
  // The live command runs a README snippet with tsx and the resolver-only preload: no docs preload on that line.
  const live = [...readme.matchAll(/`([^`\n]+)`/g)]
    .map((match) => match[1]!)
    .find((code) => code.includes(LIVE_COMMAND));
  assert.ok(live, `README shows \`${LIVE_COMMAND}\``);
  assert.ok(!live.includes("preload.ts"), live);
  assert.match(readme, /install and import `@future-agi\/omega-\*`/);
  // The README includes the crew snippet, and that snippet imports the published name.
  assert.ok(readme.includes(`<!-- include: ${SNIPPET}#`));
  assert.match(readFileSync(join(root, SNIPPET), "utf8"), /from "@future-agi\/omega-core"/);
});

test("with the preload, the crew snippet uses the stand-in and its model call is blocked", async () => {
  // A placeholder key only: the preload's network guard stops the request before it leaves the process.
  const run = await runNode(["--import", "tsx", "--import", PRELOAD, SNIPPET], {
    OMEGA_MODEL: "openrouter:qwen/qwen3-coder",
    OPENROUTER_API_KEY: "placeholder-not-a-key",
  });
  assert.notEqual(run.code, 0, run.stdout);
  assert.match(run.stderr, new RegExp(STAND_IN_CODE));
  assert.match(run.stderr, /NetworkBlockedError/);
});

test("with the resolver-only preload, the crew snippet resolves @future-agi/omega-core and uses no stand-in", async () => {
  // No key at all, so the run stops on the missing key before any model request.
  const run = await runNode(["--import", "tsx", "--import", RESOLVER_PRELOAD, SNIPPET]);
  assert.notEqual(run.code, 0, run.stdout);
  assert.doesNotMatch(run.stderr, /ERR_MODULE_NOT_FOUND/);
  assert.doesNotMatch(run.stderr, new RegExp(STAND_IN_CODE));
  assert.doesNotMatch(run.stderr, /NetworkBlockedError/);
  assert.match(run.stderr, /OPENAI_API_KEY/);
});
