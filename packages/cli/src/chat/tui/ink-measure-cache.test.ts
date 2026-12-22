import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cliRoot = fileURLToPath(new URL("../../../", import.meta.url));

describe("Ink's text-measurement cache (patches/ink@6.8.0.patch)", () => {
  it("stays bounded however many distinct strings a session measures", () => {
    // Every streamed partial, status line and wrap width is a new key; unbounded, 20,000 distinct
    // 1 KB strings would keep about 20 MB alive. Measured in a fresh process so the heap is ours.
    const script = `
      const measureText = (await import(new URL("measure-text.js", import.meta.resolve("ink")))).default;
      const heap = () => { globalThis.gc(); return process.memoryUsage().heapUsed; };
      const before = heap();
      for (let i = 0; i < 20000; i += 1) measureText("turn " + i + " " + "x".repeat(1000));
      const grown = heap() - before;
      const again = measureText("turn 19999 " + "x".repeat(1000));
      process.stdout.write(JSON.stringify({ grown, again }));
    `;
    const run = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
      cwd: cliRoot,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(run.status, run.stderr).toBe(0);
    const { grown, again } = JSON.parse(run.stdout) as {
      grown: number;
      again: { width: number; height: number };
    };
    expect(again).toEqual({ width: 1011, height: 1 });
    expect(grown).toBeLessThan(4 * 1024 * 1024);
  }, 120_000);
});
