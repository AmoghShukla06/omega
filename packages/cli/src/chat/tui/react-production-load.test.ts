import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadWithProductionReact } from "./react-production-load.js";

const cliRoot = fileURLToPath(new URL("../../../", import.meta.url));
const helperUrl = pathToFileURL(
  path.join(cliRoot, "src", "chat", "tui", "react-production-load.ts"),
).href;

/**
 * Render an Ink tree `renders` times in a fresh Node process (React not loaded yet, NODE_ENV unset,
 * no test-runner variables) and report how many `performance.measure` entries Node holds afterwards.
 */
function measuresAfterRenders(
  renders: number,
  throughHelper: boolean,
): { measures: number; nodeEnv: string | null } {
  const script = `
    const { PassThrough } = await import("node:stream");
    const { loadWithProductionReact } = await import(${JSON.stringify(helperUrl)});
    const load = () => Promise.all([import("react"), import("ink")]);
    const [{ createElement }, { Box, Text, render }] = ${throughHelper ? "await loadWithProductionReact(load)" : "await load()"};
    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
    stdout.resume();
    const row = (turn) => createElement(Box, { flexDirection: "column" },
      createElement(Text, null, "turn " + turn), createElement(Text, null, "done in " + turn + "s"));
    const app = render(row(0), { stdout, patchConsole: false, exitOnCtrlC: false });
    for (let turn = 1; turn <= ${renders}; turn += 1) {
      app.rerender(row(turn));
      await new Promise((resolve) => setImmediate(resolve));
    }
    app.unmount();
    process.stdout.write(JSON.stringify({
      measures: performance.getEntriesByType("measure").length,
      nodeEnv: process.env.NODE_ENV ?? null
    }));
    process.exit(0);
  `;
  const env = { ...process.env };
  for (const name of [
    "NODE_ENV",
    "VITEST",
    "VITEST_POOL_ID",
    "VITEST_WORKER_ID",
    "NODE_TEST_CONTEXT",
    "NODE_OPTIONS",
  ]) {
    delete env[name];
  }
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: cliRoot,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as { measures: number; nodeEnv: string | null };
}

describe("loadWithProductionReact", () => {
  it("sets NODE_ENV=production only while loading, then removes it again", async () => {
    const env: NodeJS.ProcessEnv = {};
    const seen = await loadWithProductionReact(async () => env["NODE_ENV"], env);
    expect(seen).toBe("production");
    expect(Object.hasOwn(env, "NODE_ENV")).toBe(false);
  });

  it("puts back an empty NODE_ENV and restores the environment when the load fails", async () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "" };
    await expect(
      loadWithProductionReact(async () => {
        expect(env["NODE_ENV"]).toBe("production");
        throw new Error("load failed");
      }, env),
    ).rejects.toThrow("load failed");
    expect(env["NODE_ENV"]).toBe("");
  });

  it("keeps a NODE_ENV the user set, and the test runner's build", async () => {
    const development: NodeJS.ProcessEnv = { NODE_ENV: "development" };
    expect(await loadWithProductionReact(async () => development["NODE_ENV"], development)).toBe(
      "development",
    );
    const vitest: NodeJS.ProcessEnv = { VITEST: "true" };
    expect(await loadWithProductionReact(async () => vitest["NODE_ENV"], vitest)).toBeUndefined();
    expect(Object.hasOwn(vitest, "NODE_ENV")).toBe(false);
  });

  it("keeps Node's performance-measure buffer empty across many renders", () => {
    const renders = 200;
    // Loaded without the helper, the development reconciler leaves measures behind on every render:
    // the leak a long TUI session hit. Through the helper the buffer stays empty however long it runs.
    expect(measuresAfterRenders(renders, false).measures).toBeGreaterThan(renders);
    expect(measuresAfterRenders(renders, true)).toEqual({ measures: 0, nodeEnv: null });
  }, 120_000);
});
