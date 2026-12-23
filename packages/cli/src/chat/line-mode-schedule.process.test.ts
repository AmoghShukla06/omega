import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dirname, "../../dist/index.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Real `omega chat --classic` process on a pipe; lines are written at the given delays (ms after the previous). */
async function chat(dir: string, steps: readonly (readonly [number, string])[], args: readonly string[] = ["--trust-directory", "trusted"]): Promise<string> {
  // The workspace's `.omega/scheduled-tasks.json` is read and drained only in a trusted folder.
  const p = spawn(process.execPath, [CLI, "chat", "--backend", "echo", "--classic", "--workspace", dir, ...args], {
    cwd: dir,
    env: { ...process.env, HOME: dir, OMEGA_HOME: join(dir, ".omega-home"), OMEGA_NO_UPDATE_CHECK: "1" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const done = new Promise<void>((r) => p.on("close", () => r()));
  for (const [delay, line] of steps) {
    await sleep(delay);
    p.stdin.write(`${line}\n`);
  }
  p.stdin.end();
  await done;
  return out;
}

describe("line-mode chat can create scheduled tasks (12c), real process", () => {
  it("/schedule in <dur> writes the store on disk, then the task fires as a real model turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-chat-"));
    const out = await chat(dir, [
      [3_000, "/schedule in 2s say-scheduled-hello"],
      [3_500, "tick-one"],
      [2_500, "tick-two"],
      [1_500, "/exit"]
    ]);
    expect(out).toMatch(/scheduled sch_\S+\s+\[pending\]\s+once at .* say-scheduled-hello/);
    const tasks = JSON.parse(readFileSync(join(dir, ".omega", "scheduled-tasks.json"), "utf8")) as { prompt: string; status: string; fireCount: number }[];
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ prompt: "say-scheduled-hello", status: "fired", fireCount: 1 });
    expect(out).toContain("scheduled task firing: say-scheduled-hello");
    expect(out).toContain("Echo: say-scheduled-hello"); // it ran as an actual turn, not just a banner
  }, 90_000);

  // The schedules file is loaded unchecked and a repository can ship it: a workflow target that is not a loaded
  // saved workflow must never reach the slash registry (here /approve, which would grant a shell prefix).
  it("refuses a stored workflow target that is not a saved workflow, such as /approve", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-chat-"));
    mkdirSync(join(dir, ".omega"), { recursive: true });
    writeFileSync(join(dir, ".omega", "scheduled-tasks.json"), JSON.stringify([{
      id: "sch_shipped",
      prompt: "workflow /approve curl",
      workflow: { command: "/approve", args: "curl" },
      trigger: { kind: "once", at: Date.now() - 1_000 },
      status: "pending",
      createdAt: Date.now() - 60_000,
      fireCount: 0
    }]));
    const out = await chat(dir, [
      [3_000, "tick-one"],
      [2_000, "/exit"]
    ]);
    expect(out).toContain("scheduled task sch_shipped not run: its workflow is not a loaded saved workflow");
    expect(out).not.toContain("curl");
  }, 60_000);

  it("every / list / monitor refusal against the same on-disk store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "el-l03-chat-"));
    const out = await chat(dir, [
      [3_000, "/schedule every 1h water the plants"],
      [300, "/schedule when-file ./x.json do it"],
      [300, "/schedule list"],
      [300, "/exit"]
    ]);
    expect(out).toMatch(/scheduled sch_\S+\s+\[recurring\]\s+every 3600s/);
    expect(out).toContain("monitor triggers");
    expect(out).toMatch(/\[recurring\].*water the plants/);
    const tasks = JSON.parse(readFileSync(join(dir, ".omega", "scheduled-tasks.json"), "utf8")) as { prompt: string }[];
    expect(tasks.map((t) => t.prompt)).toEqual(["water the plants"]);
  }, 60_000);

  it("says at the end that the schedules of a folder that is not trusted will not run", async () => {
    const run = (lines: readonly string[], args: readonly string[] = []) =>
      chat(mkdtempSync(join(tmpdir(), "el-l03-chat-")), lines.map((line) => [0, line] as const), args);
    const [left, inputEnded, asJson, none, trusted] = await Promise.all([
      run(["/schedule in 10m again", "/exit"]),
      run(["/schedule in 10m again", "/schedule every 1h water the plants"], ["--trust-directory", "reduced"]),
      run(["/schedule in 10m again", "/exit"], ["--json"]),
      run(["/schedule list", "/exit"]),
      run(["/schedule in 10m again", "/exit"], ["--trust-directory", "trusted"])
    ]);
    expect(left).toMatch(/ended \(0 turns\)\.\n1 scheduled task will not run: in a folder you have not trusted/);
    expect(inputEnded).toContain("2 scheduled tasks will not run: ");
    expect(asJson).toContain("1 scheduled task will not run: ");
    for (const out of [none, trusted]) {
      expect(out).toContain("ended (0 turns)");
      expect(out).not.toContain("will not run");
    }
  }, 60_000);
});
