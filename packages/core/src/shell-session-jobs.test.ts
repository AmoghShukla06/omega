// Background shell jobs that belong to a host session: they outlive the run that started them, and nothing outlives the
// session or its process. Real LocalSandbox processes and scripted providers; no live model.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  RUN_SHELL_JOBS,
  SANDBOX_BACKGROUND_RUN,
  ToolRegistry,
  createBaselineBashTools,
  createRunShellJobs,
  type AgentSpec,
  type JsonObject,
  type ModelRequest,
  type ModelResponse,
  type Sandbox,
  type SandboxRunCommand,
  type SessionShellJobs,
  type ToolDefinition,
  type ToolExecutionContext,
} from "./index.js";

let root = "";
const tables: SessionShellJobs[] = [];
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "omega-session-jobs-"));
});
afterEach(async () => {
  for (const table of tables.splice(0)) await table.reap({ timeoutMs: 5_000 });
});
afterAll(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

function sessionTable(options: Parameters<typeof createRunShellJobs>[0] = {}): SessionShellJobs {
  const jobs = createRunShellJobs({ ...options, persistent: true });
  tables.push(jobs);
  return jobs;
}
const local = (extra: JsonObject = {}) =>
  new LocalSandbox({ mode: "local", root, ...extra } as never);
const contextOf = (
  jobs: SessionShellJobs,
  extra: Partial<ToolExecutionContext> = {},
  sandbox: Sandbox = local(),
) => ({ sandbox, [RUN_SHELL_JOBS]: jobs, ...extra }) as unknown as ToolExecutionContext;
const tools = new Map<string, ToolDefinition>(
  createBaselineBashTools({ backgroundJobs: true, allowNetwork: false }).map((tool) => [
    tool.name,
    tool,
  ]),
);
const call = async (name: string, input: JsonObject, context: ToolExecutionContext) =>
  (await tools.get(name)!.execute(input, context)) as JsonObject;
const start = async (
  command: string,
  jobs: SessionShellJobs,
  extra: Partial<ToolExecutionContext> = {},
  sandbox?: Sandbox,
) =>
  String(
    (await call("shell", { command, background: true }, contextOf(jobs, extra, sandbox))).jobId,
  );

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/u.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return process.platform !== "linux";
  }
}
async function eventually(check: () => boolean, ms = 8_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}
async function pidFrom(file: string): Promise<number> {
  expect(
    await eventually(() => existsSync(file) && /\d+\n/u.test(readFileSync(file, "utf8")), 20_000),
  ).toBe(true);
  return Number(readFileSync(file, "utf8").trim());
}

describe("a session's background jobs across runs", () => {
  function runtimeOf(jobs: SessionShellJobs, script: (request: ModelRequest) => ModelResponse) {
    const trace = new InMemoryTraceSink(),
      sandbox = local(),
      registry = new ToolRegistry({ validateInput: true });
    for (const tool of tools.values()) registry.register(tool);
    const provider = {
      id: "session-jobs-script",
      supports: ["text"] as const,
      async generate(request: ModelRequest) {
        return script(request);
      },
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: registry,
      trace,
      maxTurns: 8,
      sandboxFactory: () => sandbox,
      approveTool: () => ({ approved: true }),
    });
    const spec: AgentSpec = {
      id: "session-jobs",
      name: "Jobs",
      instructions: "Run it",
      model: provider.id,
      tools: [...tools.keys()],
      sandbox: { mode: "local", root },
    };
    return {
      trace,
      run: () =>
        runtime.run(spec, { input: "Run it", sessionId: "session-jobs" }, { shellJobs: jobs }),
    };
  }

  it("a job outlives the run that started it, and a later run reads and stops it", async () => {
    const file = join(root, "across.pid"),
      jobs = sessionTable();
    let step = 0,
      jobId = "",
      read = "";
    const f = runtimeOf(jobs, (request) => {
      step += 1;
      if (step === 1)
        return {
          content: "",
          toolCalls: [
            {
              id: "a",
              name: "shell",
              arguments: {
                command: `echo $$ > ${file}; echo ready; exec sleep 300`,
                background: true,
              },
            },
          ],
        };
      if (step === 2 || step === 5) return { content: "Done." };
      if (step === 3)
        return {
          content: "",
          toolCalls: [{ id: "b", name: "shell_output", arguments: { jobId } }],
        };
      read = JSON.stringify(request.messages.at(-1)?.content);
      return { content: "", toolCalls: [{ id: "c", name: "shell_kill", arguments: { jobId } }] };
    });
    await f.run();
    const pid = await pidFrom(file);
    expect(pidAlive(pid)).toBe(true);
    expect(jobs.view()).toMatchObject([{ state: "running", processGroup: pid }]);
    jobId = jobs.view()[0]!.jobId;
    await f.run();
    expect(read).toContain("ready");
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
    expect(jobs.view()).toMatchObject([{ jobId, state: "killed" }]);
  });

  it("what a blocking call leaves behind still ends with its run", async () => {
    const file = join(root, "blocking.pid");
    let step = 0;
    const f = runtimeOf(sessionTable(), () =>
      (step += 1) === 1
        ? {
            content: "",
            toolCalls: [
              {
                id: "a",
                name: "shell",
                arguments: { command: `sleep 300 >/dev/null 2>&1 & echo $! > ${file}` },
              },
            ],
          }
        : { content: "Done." },
    );
    await f.run();
    const pid = await pidFrom(file);
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
    expect(f.trace.events.filter((event) => event.kind === "shell.orphan_reaped")).toHaveLength(1);
  });

  it("a start whose run was stopped before it learned the job id is undone", async () => {
    const file = join(root, "undone.pid"),
      jobs = sessionTable(),
      turn = new AbortController();
    const starting = start(`echo $$ > ${file}; exec sleep 300`, jobs, { signal: turn.signal });
    setTimeout(() => turn.abort(new Error("stopped by the operator")), 100);
    await expect(starting).rejects.toThrow("stopped by the operator");
    expect(jobs.view().map((job) => job.state)).toEqual(["killed"]);
    if (existsSync(file)) {
      const pid = await pidFrom(file);
      expect(pidAlive(pid)).toBe(false);
    }
  });

  it("stopping the run that started a job leaves the job running", async () => {
    const file = join(root, "stopped-run.pid"),
      jobs = sessionTable(),
      turn = new AbortController();
    await start(`echo $$ > ${file}; exec sleep 300`, jobs, { signal: turn.signal });
    const pid = await pidFrom(file);
    turn.abort(new Error("stopped by the operator"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(pidAlive(pid)).toBe(true);
    expect(jobs.view()).toMatchObject([{ state: "running", processGroup: pid }]);
  });

  it("a line the sandbox refuses or holds for approval starts nothing", async () => {
    const jobs = sessionTable();
    await expect(
      start("curl example.invalid", jobs, {}, local({ commandDenylist: ["curl"] })),
    ).rejects.toThrow(/curl/u);
    const holding = local();
    holding.inspectCommand = (async () => ({ requiresApproval: "network" })) as never;
    await expect(start("sleep 300", jobs, {}, holding)).rejects.toThrow(
      "the sandbox holds this command for approval",
    );
    expect(jobs.view()).toEqual([]);
  });

  it("a job keeps its own result when a protected path changed while it ran, and says so", async () => {
    const jobs = sessionTable(),
      go = join(root, "go-protected");
    const jobId = await start(
      `while [ ! -e ${go} ]; do sleep 0.1; done; echo finished`,
      jobs,
      {},
      local({ antiLeak: { forbiddenPaths: ["protected"] } }),
    );
    writeFileSync(join(root, "protected"), "written by something else");
    writeFileSync(go, "");
    expect(await eventually(() => jobs.view()[0]!.state !== "running")).toBe(true);
    const read = await call("shell_output", { jobId }, contextOf(jobs));
    expect(read).toMatchObject({ state: "exited", exitCode: 0, stdout: "finished\n" });
    expect(read.warning).toContain("protected");
  });

  it("reads start over after resetReads", async () => {
    const jobs = sessionTable(),
      jobId = await start("echo first; exec sleep 300", jobs),
      context = contextOf(jobs);
    expect(await eventually(() => jobs.view()[0]!.lastLine === "first")).toBe(true);
    expect((await call("shell_output", { jobId }, context)).stdout).toBe("first\n");
    expect((await call("shell_output", { jobId }, context)).stdout).toBe("");
    jobs.resetReads();
    expect((await call("shell_output", { jobId }, context)).stdout).toBe("first\n");
  });
});

describe("what a host sees of a session's jobs", () => {
  const credential = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");

  it("masks secrets in the command line and in the newest output line, and keeps both short", async () => {
    const jobs = sessionTable();
    await start(
      `echo token ${credential}; echo ${"y".repeat(400)} >/dev/null; exec sleep 300`,
      jobs,
    );
    expect(await eventually(() => jobs.view()[0]!.lastLine !== undefined)).toBe(true);
    const [job] = jobs.view();
    expect(job!.lastLine).toContain("token");
    expect(JSON.stringify(job)).not.toContain(credential);
    expect(job!.commandLine.length).toBeLessThanOrEqual(240);
  });

  it.each([
    ["a colour code", "\u001b[32m"],
    ["a title sequence", "\u001b]0;t\u0007"],
    ["a zero-width space", "\u200b"],
  ])(
    "reads the text as it will be shown before it masks and cuts: %s inside a value",
    async (_, code) => {
      const jobs = sessionTable(),
        file = join(root, "styled.txt");
      const styled = `${credential.slice(0, 14)}${code}${credential.slice(14)}`;
      writeFileSync(file, `${"w ".repeat(108)}${styled} tail\n`);
      await start(`cat ${file}`, jobs);
      await start(`: '${"w ".repeat(105)}${styled} tail'`, jobs);
      expect(await eventually(() => jobs.view().every((job) => job.state !== "running"))).toBe(
        true,
      );
      const shown = JSON.stringify(jobs.view().map((job) => [job.lastLine, job.commandLine]));
      for (let at = 4; at + 6 <= credential.length; at += 1)
        expect(shown).not.toContain(credential.slice(at, at + 6));
      expect(jobs.view()[0]!.lastLine).toMatch(/^w w /u);
    },
  );

  it("leaves out a running job's unfinished line", async () => {
    const jobs = sessionTable();
    await start(`echo whole; printf 'token ${credential.slice(0, 12)}'; exec sleep 300`, jobs);
    await start(`printf 'token ${credential.slice(0, 12)}'; exec sleep 300`, jobs);
    expect(await eventually(() => jobs.view()[0]!.lastLine === "whole")).toBe(true);
    expect(JSON.stringify(jobs.view().map((job) => job.lastLine ?? ""))).not.toContain(
      credential.slice(0, 12),
    );
  });

  it("shows nothing of a line whose start is no longer in view", async () => {
    const jobs = sessionTable();
    await start("head -c 90000 /dev/zero | tr '\\0' x; echo", jobs);
    expect(await eventually(() => jobs.view()[0]!.state === "exited")).toBe(true);
    expect(jobs.view()[0]!.lastLine).toBeUndefined();
  });

  it("shows the newest line of a long output, from the stream that wrote last", async () => {
    const jobs = sessionTable();
    await start("seq 1 400000; echo problem >&2", jobs);
    expect(await eventually(() => jobs.view()[0]!.state === "exited")).toBe(true);
    expect(jobs.view()[0]!.lastLine).toBe("problem");
    await start("seq 1 400000", jobs);
    expect(await eventually(() => jobs.view()[1]!.state === "exited")).toBe(true);
    expect(jobs.view()[1]!.lastLine).toBe("400000");
  });

  it("gives the model neither the command line nor the process group in the job list", async () => {
    const jobs = sessionTable();
    await start("sleep 300 # private words", jobs);
    const listed = await call("shell_output", {}, contextOf(jobs));
    expect(listed.jobs).toHaveLength(1);
    expect(Object.keys((listed.jobs as JsonObject[])[0]!).sort()).toEqual([
      "command",
      "commandLine",
      "jobId",
      "pid",
      "startedAt",
      "state",
    ]);
  });

  it("shows and stops what a finished job left running", async () => {
    const file = join(root, "left.pid"),
      jobs = sessionTable();
    const jobId = await start(`sleep 300 >/dev/null 2>&1 & echo $! > ${file}`, jobs);
    const pid = await pidFrom(file);
    expect(await eventually(() => jobs.view()[0]!.state === "exited")).toBe(true);
    expect(jobs.view()).toMatchObject([{ jobId, state: "exited", leftRunning: true }]);
    await call("shell_kill", { jobId }, contextOf(jobs));
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
    expect(Object.hasOwn(jobs.view()[0]!, "leftRunning")).toBe(false);
    await expect(jobs.stop("job_unknown")).rejects.toThrow(/not_found/u);
  });

  it("a full table drops the job that ended first, not a long one that just ended", async () => {
    const go = join(root, "full-table.go"),
      jobs = sessionTable({ maxRetained: 3 });
    const long = await start(`while [ ! -e ${go} ]; do sleep 0.05; done; exit 3`, jobs);
    const short = [await start("true", jobs), await start("true", jobs)];
    const settled = (count: number) =>
      eventually(() => jobs.view().filter((job) => job.endedAt !== undefined).length === count);
    expect(await settled(2)).toBe(true);
    writeFileSync(go, "");
    expect(await settled(3)).toBe(true);
    const next = await start("true", jobs);
    expect(jobs.view().map((job) => job.jobId)).toEqual([long, short[1], next]);
  });

  it("says when a job ended, and only once nothing it left behind runs", async () => {
    const file = join(root, "ended-at.pid"),
      jobs = sessionTable();
    await start(`sleep 300 >/dev/null 2>&1 & echo $! > ${file}`, jobs);
    await start("exit 3", jobs);
    expect(await eventually(() => jobs.view().every((job) => job.state === "exited"))).toBe(true);
    const [left, plain] = jobs.view();
    expect(left).toMatchObject({ leftRunning: true });
    expect(left!.endedAt).toBeUndefined();
    expect(Date.parse(plain!.endedAt!)).toBeGreaterThanOrEqual(Date.parse(plain!.startedAt));
    process.kill(await pidFrom(file), "SIGKILL");
    expect(await eventually(() => jobs.view()[0]!.endedAt !== undefined)).toBe(true);
    expect(Date.parse(jobs.view()[0]!.endedAt!)).toBeGreaterThanOrEqual(
      Date.parse(plain!.endedAt!),
    );
  });

  it("stays quick with output that came in very small pieces", async () => {
    let write: (piece: string) => void = () => {};
    const sandbox = {
      mode: "pieces",
      [SANDBOX_BACKGROUND_RUN]: (command: SandboxRunCommand) => {
        write = command.onStdoutChunk!;
        return new Promise(() => {});
      },
    } as unknown as Sandbox;
    const jobs = createRunShellJobs({ persistent: true });
    await start("pieces", jobs, {}, sandbox);
    for (let count = 0; count < 70_000; count += 1) write(count % 50 === 49 ? "\n" : "x");
    const began = performance.now();
    for (let count = 0; count < 40; count += 1) {
      write(`line ${count}\n`);
      expect(jobs.view()[0]!.lastLine).toContain(`line ${count}`);
    }
    expect(performance.now() - began).toBeLessThan(9_000);
    await jobs.reap({ timeoutMs: 0 });
  }, 60_000);

  it("stops what a job left running when the table drops the job", async () => {
    const file = join(root, "dropped.pid"),
      jobs = sessionTable({ maxRetained: 1 });
    await start(`sleep 300 >/dev/null 2>&1 & echo $! > ${file}`, jobs);
    const pid = await pidFrom(file);
    expect(await eventually(() => jobs.view()[0]!.state === "exited")).toBe(true);
    await start("true", jobs);
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
  });
});

describe("the end of a session", () => {
  it("reap stops every job and the table starts no other", async () => {
    const file = join(root, "reaped.pid"),
      jobs = sessionTable();
    await start(`trap '' TERM; echo $$ > ${file}; while :; do sleep 1; done`, jobs);
    const pid = await pidFrom(file);
    expect((await jobs.reap({ timeoutMs: 5_000 })).incomplete).toEqual([]);
    expect(pidAlive(pid)).toBe(false);
    await expect(start("sleep 300", jobs)).rejects.toThrow("this session has ended");
  });

  const posix = process.platform === "win32" ? it.skip : it;
  const guards = (parent: number) =>
    execFileSync("ps", ["-axo", "ppid=,command="], { encoding: "utf8" })
      .split("\n")
      .filter(
        (row) =>
          Number(row.trim().split(/\s+/u)[0]) === parent && row.includes("read -r change group"),
      ).length;

  posix("the guard process lives only while a job runs", async () => {
    expect(await eventually(() => guards(process.pid) === 0)).toBe(true);
    const jobs = sessionTable(),
      jobId = await start("sleep 300", jobs);
    await start("sleep 300", jobs);
    expect(guards(process.pid)).toBe(1);
    await jobs.stop(jobId);
    expect(guards(process.pid)).toBe(1);
    await jobs.reap();
    expect(await eventually(() => guards(process.pid) === 0)).toBe(true);
  });

  // The host process: it starts one job that ignores SIGTERM, then ends the way the test names.
  const host = (file: string, ending: string, options = "{ persistent: true }") => `
    import { LocalSandbox, RUN_SHELL_JOBS, createBaselineBashTools, createRunShellJobs } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    const shell = createBaselineBashTools({ backgroundJobs: true }).find((tool) => tool.name === "shell");
    const context = { sandbox: new LocalSandbox({ mode: "local", root: ${JSON.stringify(root)} }), [RUN_SHELL_JOBS]: createRunShellJobs(${options}) };
    await shell.execute({ command: ${JSON.stringify(`trap '' TERM; echo $$ > ${file}; while :; do sleep 1; done`)}, background: true }, context);
    console.log("started");
    ${ending}`;
  posix.each([
    ["exits", "process.exit(3);"],
    ["exits in a run", "process.exit(3);", "{}"],
    ["throws", "setTimeout(() => { throw new Error('host failed'); }, 50);"],
    ["is killed", "setInterval(() => {}, 1000);"],
  ])(
    "no job outlives a host process that %s",
    async (ending, code, options) => {
      const file = join(root, `host-${ending.replaceAll(" ", "-")}.pid`);
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", host(file, code, options)],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const ended = new Promise((resolve) => child.once("exit", resolve));
      const pid = await pidFrom(file);
      if (ending === "is killed") {
        await new Promise((resolve) => child.stdout.once("data", resolve));
        expect(pidAlive(pid)).toBe(true);
        child.kill("SIGKILL");
      }
      await ended;
      expect(await eventually(() => !pidAlive(pid))).toBe(true);
    },
    60_000,
  );
});
