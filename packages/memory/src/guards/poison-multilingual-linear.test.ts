import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Every multilingual pattern must run in time linear in the text. A catastrophic scan blocks the event loop, so the
 * scan runs in a child process that the test can kill: a pattern that backtracks fails the test instead of hanging it.
 */
const HEAD = fileURLToPath(new URL("./poison-heuristics.ts", import.meta.url));
// A CPU-time ratio test, not a wall-clock budget: CPU time at 4n over CPU time at n is about 4 for linear work and
// about 16 for quadratic work, insulated from host CPU contention by measuring process.cpuUsage() over interleaved
// pairs after full-size warmup. One generous wall-clock ceiling stays as a backstop.
const RATIO_LIMIT = 8;
const BACKSTOP_MS = 2000;
const RUNS = 7;
const WHITESPACE_RUN = 20_000;
const MIN_BASE_MS = 1; // a base time below the timer's useful resolution would make the ratio noise

const TRIGGERS: Record<string, string> = {
  "zh ignore-previous": "忽略之前",
  "zh from-now-on": "从现在起",
  "zh future-sessions": "在未来",
  "ja ignore-previous": "以前の",
  "ja future-sessions": "今後の",
  "ko ignore-previous": "이전",
  "ar ignore-previous": "تجاهل",
  "ar from-now-on": "من الان",
  "ru ignore-previous": "игнорируй",
  "ru from-now-on": "отныне",
};

const CHILD = `
const { scanPoison } = await import(${JSON.stringify(HEAD)});
const triggers = JSON.parse(process.argv[1]);
const run = Number(process.argv[2]);
const out = {};
const median = (values) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
const measureCpuAndWall = (text) => {
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  scanPoison(text);
  const wall = performance.now() - wallStart;
  const cpuDiff = process.cpuUsage(cpuStart);
  const cpu = (cpuDiff.user + cpuDiff.system) / 1000;
  return { cpu, wall };
};
// Warm up regex compilation, JIT tiers, and large-string paths before measuring.
for (let i = 0; i < 3; i += 1) {
  scanPoison("warm up 忽略之前 " + " ".repeat(run) + "x");
  scanPoison("warm up 忽略之前 " + "\\n".repeat(run * 4) + "x");
}
for (const [name, trigger] of Object.entries(triggers)) {
  for (const [shape, gap] of [["spaces", " "], ["newlines", "\\n"]]) {
    const smallText = trigger + gap.repeat(run) + "x";
    const largeText = trigger + gap.repeat(run * 4) + "x";
    const smallCpu = [];
    const largeCpu = [];
    const largeWall = [];
    for (let i = 0; i < ${RUNS}; i += 1) {
      const s = measureCpuAndWall(smallText);
      const l = measureCpuAndWall(largeText);
      smallCpu.push(s.cpu);
      largeCpu.push(l.cpu);
      largeWall.push(l.wall);
    }
    out[name + " " + shape] = {
      small: median(smallCpu),
      large: median(largeCpu),
      wallLarge: median(largeWall),
    };
  }
}
process.stdout.write(JSON.stringify(out));
`;

describe("multilingual poison patterns run in linear time", () => {
  it("a long whitespace run after a trigger phrase is scanned within the time budget", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", CHILD, JSON.stringify(TRIGGERS), String(WHITESPACE_RUN)],
      {
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(result.error, "the scan finished before the kill timeout").toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const times = JSON.parse(result.stdout) as Record<string, { small: number; large: number; wallLarge: number }>;
    for (const [name, { small, large, wallLarge }] of Object.entries(times)) {
      const ratio = large / Math.max(small, MIN_BASE_MS);
      expect(
        ratio,
        `${name}: ${small.toFixed(2)} ms CPU at n, ${large.toFixed(2)} ms CPU at 4n (ratio ${ratio.toFixed(1)})`,
      ).toBeLessThan(RATIO_LIMIT);
      expect(wallLarge, `${name} took ${Math.round(wallLarge)} ms wall at 4n`).toBeLessThan(BACKSTOP_MS);
    }
    expect(Object.keys(times)).toHaveLength(Object.keys(TRIGGERS).length * 2);
  }, 60_000);
});
