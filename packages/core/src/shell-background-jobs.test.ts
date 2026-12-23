// Background shell jobs on a real LocalSandbox: `shell` with `background: true`, `shell_output` and `shell_kill`.
// Deterministic local processes only; no model or provider is involved.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  NoopSandbox, LocalSandbox, RUN_SHELL_JOBS, SANDBOX_BACKGROUND_RUN, createBaselineBashTools, createRunShellJobs,
  type JsonObject, type RunShellJobs, type Sandbox, type SandboxRunCommand, type ToolDefinition, type ToolExecutionContext
} from "./index.js";

let root = "";
const tables: RunShellJobs[] = [];
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "omega-shell-jobs-")); });
afterEach(async () => { for (const table of tables.splice(0)) await table.reap({ timeoutMs: 5_000 }); });
afterAll(() => { if (root !== "") rmSync(root, { recursive: true, force: true }); });

function toolsOf(options: JsonObject = {}): Map<string, ToolDefinition> {
  return new Map(createBaselineBashTools({ backgroundJobs: true, allowNetwork: false, ...options }).map((tool) => [tool.name, tool]));
}
function table(options: Parameters<typeof createRunShellJobs>[0] = {}): RunShellJobs {
  const jobs = createRunShellJobs(options);
  tables.push(jobs);
  return jobs;
}
function contextOf(sandbox: Sandbox, jobs: RunShellJobs | null = table(), extra: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return { sandbox, ...(jobs === null ? {} : { [RUN_SHELL_JOBS]: jobs }), ...extra } as unknown as ToolExecutionContext;
}
const local = (extra: JsonObject = {}) => new LocalSandbox({ mode: "local", root, ...extra } as never);
const call = async (tools: Map<string, ToolDefinition>, name: string, input: JsonObject, context: ToolExecutionContext) =>
  await tools.get(name)!.execute(input, context) as JsonObject;

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) Z/u.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
}
async function eventually(check: () => boolean, ms = 5_000): Promise<boolean> {
  return eventuallyAsync(async () => check(), ms);
}
async function eventuallyAsync(check: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await new Promise((resolve) => setTimeout(resolve, 50)); }
  return check();
}

describe("shell background start", () => {
  it("1: a background start reports running within one second and carries no exitCode", async () => {
    const tools = toolsOf(), context = contextOf(local());
    const started = Date.now();
    const result = await call(tools, "shell", { command: "sleep 5", background: true }, context);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result).toMatchObject({ background: true, state: "running", wallClockMs: 1_800_000 });
    expect(result.jobId).toMatch(/^job_[0-9a-f]{12}$/u);
    expect(Object.hasOwn(result, "exitCode")).toBe(false);
  });

  it("2: a cursor returns only output written after it, and the final read is exited 0", async () => {
    const tools = toolsOf(), context = contextOf(local());
    const gate = join(root, "go-cursor");
    const { jobId } = await call(tools, "shell", { command: `echo first; while [ ! -f ${gate} ]; do sleep 0.05; done; echo second`, background: true }, context);
    let early: JsonObject = {};
    expect(await eventuallyAsync(async () => { early = await call(tools, "shell_output", { jobId, cursor: { stdout: 0, stderr: 0 } }, context); return early.stdout === "first\n"; })).toBe(true);
    expect(early.state).toBe("running");
    writeFileSync(gate, "");
    const late = await call(tools, "shell_output", { jobId, cursor: early.cursor as JsonObject, waitMs: 10_000 }, context);
    expect(late).toMatchObject({ state: "exited", exitCode: 0, stdout: "second\n" });
    const again = await call(tools, "shell_output", { jobId, cursor: { stdout: 0, stderr: 0 } }, context);
    expect(again.stdout).toBe("first\nsecond\n");
    const none = await call(tools, "shell_output", { jobId }, context);
    expect(none.stdout).toBe("");
  });

  it("3: waitMs returns as soon as the job exits", async () => {
    const tools = toolsOf(), context = contextOf(local());
    const { jobId } = await call(tools, "shell", { command: "sleep 0.4; echo done", background: true }, context);
    const started = Date.now();
    const result = await call(tools, "shell_output", { jobId, waitMs: 60_000 }, context);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result).toMatchObject({ state: "exited", exitCode: 0, stdout: "done\n" });
  });

  it("4: shell_kill of `sleep 300 & sleep 300` leaves both pids dead", async () => {
    const tools = toolsOf(), context = contextOf(local());
    const { jobId } = await call(tools, "shell", { command: "sleep 300 & echo \"pid $!\"; sleep 300 & echo \"pid $!\"; wait", background: true }, context);
    let pids: number[] = [];
    await eventuallyAsync(async () => {
      const read = await call(tools, "shell_output", { jobId, cursor: { stdout: 0, stderr: 0 } }, context);
      pids = [...String(read.stdout).matchAll(/pid (\d+)/gu)].map((match) => Number(match[1]));
      return pids.length === 2;
    });
    expect(pids).toHaveLength(2);
    expect(pids.every(pidAlive)).toBe(true);
    const killed = await call(tools, "shell_kill", { jobId }, context);
    expect(killed).toMatchObject({ jobId, state: "killed" });
    expect(await eventually(() => pids.every((pid) => !pidAlive(pid)))).toBe(true);
  });
});

describe("persistent shell background jobs", () => {
  it("keeps a job alive when the owning turn aborts, then lets the host stop it", async () => {
    const tools = toolsOf();
    const jobs = table({ persistent: true });
    const controller = new AbortController();
    const context = contextOf(local(), jobs, { signal: controller.signal });
    const { jobId } = await call(tools, "shell", { command: "sleep 30", background: true }, context);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await call(tools, "shell_output", { jobId }, context)).toMatchObject({ state: "running" });
    expect((await jobs.stop(String(jobId))).state).toBe("killed");
  });

  // A persistent table outlives turns, not the process: nothing can reattach its jobs after exit.
  it.skipIf(process.platform === "win32" || !existsSync(new URL("../dist/index.js", import.meta.url)))(
    "signals a persistent table's running job when the process exits (skipped: run pnpm build first)",
    () => {
      const core = new URL("../dist/index.js", import.meta.url).href;
      const script = `
        import { createBaselineBashTools, createRunShellJobs, LocalSandbox, RUN_SHELL_JOBS } from ${JSON.stringify(core)};
        const jobs = createRunShellJobs({ persistent: true });
        const shell = createBaselineBashTools({ backgroundJobs: true, allowNetwork: false }).find((tool) => tool.name === "shell");
        const context = { sandbox: new LocalSandbox({ mode: "local", root: ${JSON.stringify(root)} }), [RUN_SHELL_JOBS]: jobs };
        const { jobId } = await shell.execute({ command: "sleep 300 & echo \\"pid $!\\"; wait", background: true }, context);
        for (let tries = 0; tries < 200 && !/pid \\d+/u.test(jobs.poll(jobId).stdout); tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
        process.stdout.write(jobs.poll(jobId, { stdout: 0, stderr: 0 }).stdout);
        process.exit(0);
      `;
      const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
      const pid = Number(/pid (\d+)/u.exec(out.stdout)?.[1]);
      expect(pid, out.stderr).toBeGreaterThan(0);
      try {
        const deadline = Date.now() + 5_000;
        while (pidAlive(pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        expect(pidAlive(pid)).toBe(false);
      } finally {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  );

  it("returns a redacted command line and a host-side output poll", async () => {
    const jobs = table({ persistent: true });
    const context = contextOf(local(), jobs);
    const { jobId } = await call(toolsOf(), "shell", { command: "printf persisted", background: true }, context);
    const poll = await eventuallyAsync(async () => jobs.poll(String(jobId)).stdout === "persisted");
    expect(poll).toBe(true);
    expect(jobs.list()[0]).toMatchObject({ jobId, command: "printf", commandLine: "printf persisted" });
  });
});

describe("shell background isolation and limits", () => {
  it("6: run B cannot list, read or kill run A's job on a shared sandbox", async () => {
    const tools = toolsOf(), sandbox = local();
    const runA = contextOf(sandbox), runB = contextOf(sandbox);
    const { jobId } = await call(tools, "shell", { command: "sleep 30", background: true }, runA);
    expect((await call(tools, "shell_output", {}, runB)).jobs).toEqual([]);
    await expect(call(tools, "shell_output", { jobId }, runB)).rejects.toThrow(/not_found/u);
    await expect(call(tools, "shell_kill", { jobId }, runB)).rejects.toThrow(/not_found/u);
    expect(((await call(tools, "shell_output", {}, runA)).jobs as JsonObject[]).map((job) => job.jobId)).toEqual([jobId]);
    expect(await call(tools, "shell_output", { jobId }, runA)).toMatchObject({ state: "running" });
  });

  it("7a: the fifth concurrent job is refused with too_many_jobs", async () => {
    const tools = toolsOf(), context = contextOf(local());
    for (let index = 0; index < 4; index += 1) await call(tools, "shell", { command: "sleep 30", background: true }, context);
    await expect(call(tools, "shell", { command: "sleep 30", background: true }, context)).rejects.toThrow(/too_many_jobs/u);
  });

  it("7b: a 5 MiB flood reports droppedBytes and keeps the head and the tail", async () => {
    const tools = toolsOf({ maxOutputChars: 4_000_000 }), context = contextOf(local());
    const { jobId } = await call(tools, "shell", { command: "printf HEAD; head -c 5242880 /dev/zero | tr '\\0' a; printf TAIL", background: true }, context);
    const result = await call(tools, "shell_output", { jobId, waitMs: 30_000, cursor: { stdout: 0, stderr: 0 } }, context);
    expect(result).toMatchObject({ state: "exited", exitCode: 0 });
    expect(Number(result.droppedBytes)).toBeGreaterThan(3_000_000);
    expect(String(result.stdout).startsWith("HEAD")).toBe(true);
    expect(String(result.stdout).endsWith("TAIL")).toBe(true);
    expect(String(result.stdout).length).toBeLessThanOrEqual(16 * 1024 + 1024 * 1024);
  });

  it("7c: a read returns at most maxOutputChars per stream and its cursor resumes there", async () => {
    const tools = toolsOf({ maxOutputChars: 100 }), context = contextOf(local());
    const { jobId } = await call(tools, "shell", { command: "head -c 250 /dev/zero | tr '\\0' b", background: true }, context);
    const first = await call(tools, "shell_output", { jobId, waitMs: 10_000 }, context);
    expect(String(first.stdout).length).toBe(100);
    const second = await call(tools, "shell_output", { jobId }, context);
    expect(String(second.stdout).length).toBe(100);
    const third = await call(tools, "shell_output", { jobId }, context);
    expect(String(third.stdout).length).toBe(50);
  });

  it("8: wallClockMs 1000 ends a job as timed_out, and every sandbox.run gets timeoutMs above 0", async () => {
    const runs: SandboxRunCommand[] = [];
    class Recording extends LocalSandbox { override run(command: SandboxRunCommand) { runs.push(command); return super.run(command); } }
    const tools = toolsOf(), context = contextOf(new Recording({ mode: "local", root }));
    const { jobId } = await call(tools, "shell", { command: "sleep 30", background: true, wallClockMs: 1_000 }, context);
    const result = await call(tools, "shell_output", { jobId, waitMs: 10_000 }, context);
    expect(result).toMatchObject({ state: "timed_out", timedOut: true });
    await call(tools, "shell", { command: "sleep 30", background: true, wallClockMs: 1 }, context);
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((command) => typeof command.timeoutMs === "number" && command.timeoutMs > 0)).toBe(true);
  });

  it("9: with the deadline reserve exhausted nothing starts", async () => {
    const runs: SandboxRunCommand[] = [];
    class Recording extends LocalSandbox { override run(command: SandboxRunCommand) { runs.push(command); return super.run(command); } }
    const tools = toolsOf(), jobs = table();
    const context = contextOf(new Recording({ mode: "local", root }), jobs, { deadlineAtMs: Date.now() + 1_000 });
    await expect(call(tools, "shell", { command: "sleep 30", background: true }, context)).rejects.toThrow(/deadline/u);
    expect(runs).toHaveLength(0);
    expect(jobs.list()).toEqual([]);
  });
});

describe("shell background security", () => {
  it("10a: a denylisted line fails with the same error a blocking call gives", async () => {
    const tools = toolsOf(), context = contextOf(local({ commandDenylist: ["curl"] }));
    const blocking = await call(tools, "shell", { command: "curl http://127.0.0.1:9" }, context).then(() => "", (error: Error) => error.message);
    expect(blocking).not.toBe("");
    await expect(call(tools, "shell", { command: "curl http://127.0.0.1:9", background: true }, context)).rejects.toThrow(blocking);
  });

  it("10b: a line the sandbox holds for approval is refused in the background", async () => {
    const tools = toolsOf(), jobs = table();
    const context = contextOf(local({ commandApproval: { requireApprovalFor: ["touch"], ask: "approveTool" } }), jobs);
    await expect(call(tools, "shell", { command: "touch made.txt", background: true }, context)).rejects.toThrow(/approval/iu);
    expect(jobs.list()).toEqual([]);
  });

  it("10c: stdin together with background is refused", async () => {
    const tools = toolsOf(), context = contextOf(local());
    await expect(call(tools, "shell", { command: "cat", stdin: "x", background: true }, context)).rejects.toThrow(/stdin/u);
  });

  it("11: a secret the job printed is redacted in shell_output", async () => {
    const key = "AKIA" + "ABCDEFGHIJKLMNOP";
    const tools = toolsOf(), context = contextOf(local(), table(), { redactToolResultSecrets: true });
    const { jobId } = await call(tools, "shell", { command: `echo aws_access_key_id=${key}`, background: true }, context);
    const result = await call(tools, "shell_output", { jobId, waitMs: 10_000 }, context);
    expect(result.state).toBe("exited");
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("12a: remote and Noop sandboxes give background_unsupported with no exec", async () => {
    const tools = toolsOf();
    for (const mode of ["remote", "none"] as const) {
      const runs: SandboxRunCommand[] = [];
      const sandbox: Sandbox = mode === "none"
        ? Object.assign(new NoopSandbox(), { run: async (command: SandboxRunCommand) => { runs.push(command); return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } })
        : { mode, run: async (command) => { runs.push(command); return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
            readFile: async () => "", writeFile: async () => undefined, listFiles: async () => [], deleteFile: async () => undefined } as Sandbox;
      await expect(call(tools, "shell", { command: "sleep 1", background: true }, contextOf(sandbox))).rejects.toThrow(new RegExp(`background_unsupported.*${mode}`, "u"));
      expect(runs).toHaveLength(0);
    }
  });

  it("12b: without a job table the background tools report background_unavailable", async () => {
    const tools = toolsOf(), context = contextOf(local(), null);
    await expect(call(tools, "shell", { command: "sleep 1", background: true }, context)).rejects.toThrow(/background_unavailable/u);
    await expect(call(tools, "shell_output", {}, context)).rejects.toThrow(/background_unavailable/u);
    await expect(call(tools, "shell_kill", { jobId: "job_000000000000" }, context)).rejects.toThrow(/background_unavailable/u);
  });

  it("13: with the option off the tool schemas match the base byte for byte", () => {
    const surface = (tools: ToolDefinition[]) => createHash("sha256").update(JSON.stringify(tools.map((tool) => ({
      name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations
    })))).digest("hex");
    // Re-pinned with shell's timeoutMs description and the name of the shell that runs the line.
    const base = "b38998689eb7a0eb65e4b157f7ca4a7c547cf67e0f3500a5b76ad4e943825339";
    expect(surface(createBaselineBashTools())).toBe(base);
    expect(surface(createBaselineBashTools({ backgroundJobs: false }))).toBe(base);
    expect(createBaselineBashTools().map((tool) => tool.name)).toEqual(["shell", "grep", "find_files", "edit_file", "fetch_url"]);
    const on = new Map(createBaselineBashTools({ backgroundJobs: true }).map((tool) => [tool.name, tool]));
    expect(on.get("shell_output")?.annotations).toMatchObject({ readOnly: true, approval: { mode: "never" } });
    expect(on.get("shell_kill")).toMatchObject({ mutating: true, annotations: { approval: { mode: "never" } } });
  });
});

describe("shell background table edges", () => {
  const hooked = (run: (command: SandboxRunCommand) => Promise<unknown>): Sandbox => ({
    mode: "remote", [SANDBOX_BACKGROUND_RUN]: run,
    run: async () => { throw new Error("blocking run not expected"); },
    readFile: async () => "", writeFile: async () => undefined, listFiles: async () => [], deleteFile: async () => undefined
  } as unknown as Sandbox);

  it("concurrent starts respect the running limit", async () => {
    const tools = toolsOf(), context = contextOf(local());
    const starts = await Promise.allSettled(Array.from({ length: 6 }, () => call(tools, "shell", { command: "sleep 30", background: true }, context)));
    expect(starts.filter((start) => start.status === "fulfilled")).toHaveLength(4);
    expect(starts.filter((start) => start.status === "rejected").map((start) => String((start as PromiseRejectedResult).reason))).toEqual([
      expect.stringMatching(/too_many_jobs/u), expect.stringMatching(/too_many_jobs/u)
    ]);
  });

  it("a job the table evicts still has what it left behind reaped and logged", async () => {
    const events: JsonObject[] = [];
    const jobs = table({ maxRetained: 1, onEvent: (kind, data) => { if (kind === "shell.orphan_reaped") events.push(data); } });
    const tools = toolsOf(), context = contextOf(local(), jobs), file = join(root, "evicted.pid");
    const first = await call(tools, "shell", { command: `sleep 300 > /dev/null 2>&1 & echo $! > ${file}`, background: true }, context);
    expect(await call(tools, "shell_output", { jobId: first.jobId!, waitMs: 10_000 }, context)).toMatchObject({ state: "exited", exitCode: 0 });
    const pid = Number(readFileSync(file, "utf8").trim());
    expect(pidAlive(pid)).toBe(true);
    await call(tools, "shell", { command: "true", background: true }, context);
    expect(jobs.list().map((job) => job.jobId)).not.toContain(first.jobId);
    await jobs.reap({ timeoutMs: 5_000 });
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
    expect(events).toEqual([expect.objectContaining({ jobId: first.jobId, command: "sleep", pid })]);
  });

  it("a job that ignores the stop is traced as shell.job.reap_incomplete", async () => {
    const events: [string, JsonObject][] = [];
    const jobs = table({ onEvent: (kind, data) => { events.push([kind, data]); } });
    const tools = toolsOf(), context = contextOf(hooked(() => new Promise(() => undefined)), jobs);
    const { jobId } = await call(tools, "shell", { command: "sleep 30", background: true }, context);
    const report = await jobs.reap({ timeoutMs: 100 });
    expect(report.incomplete).toEqual([jobId]);
    expect(events).toContainEqual(["shell.job.reap_incomplete", { jobs: [jobId], waitedMs: 100 }]);
  });

  it("bytes the chunk observers missed are reported as observerGapBytes", async () => {
    const tools = toolsOf(), context = contextOf(hooked(async () => ({ exitCode: 0, stdout: "x", stderr: "", timedOut: false, truncated: true, stdoutTotalBytes: 5_000, stderrTotalBytes: 0 })));
    const { jobId } = await call(tools, "shell", { command: "true", background: true }, context);
    expect(await call(tools, "shell_output", { jobId, waitMs: 1_000 }, context)).toMatchObject({ state: "exited", exitCode: 0, stdout: "x", observerGapBytes: 4_999 });
  });

  it("a read of a running job holds back a short unfinished last line for the next read", async () => {
    const tools = toolsOf(), context = contextOf(local());
    const gate = join(root, "go-partial");
    const { jobId } = await call(tools, "shell", { command: `printf 'line1\\npart'; while [ ! -f ${gate} ]; do sleep 0.05; done; printf 'ial\\n'`, background: true }, context);
    let first: JsonObject = {};
    expect(await eventuallyAsync(async () => { first = await call(tools, "shell_output", { jobId, cursor: { stdout: 0, stderr: 0 } }, context); return first.stdout === "line1\n"; })).toBe(true);
    writeFileSync(gate, "");
    expect(await call(tools, "shell_output", { jobId, waitMs: 10_000 }, context)).toMatchObject({ state: "exited", stdout: "partial\n" });
  });
});
