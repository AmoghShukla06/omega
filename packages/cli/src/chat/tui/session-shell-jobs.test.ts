// The full-screen chat's background shell jobs on the real controller: a scripted provider and real local processes.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  RUN_SHELL_JOBS,
  LocalSandbox,
  createBaselineBashTools,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type SessionShellJobs,
  type ToolExecutionContext,
} from "@omega/core";
import { aggregateProcesses, type RunningProcess } from "../process-registry.js";
import {
  EMPTY_TRAY,
  advanceTray,
  trayEntriesFromProcesses,
  type TrayState,
} from "./background-tray.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiApprovalRequest } from "./types.js";
import { createChatShellJobs, type ChatShellJobs } from "./session-shell-jobs.js";
import {
  collector,
  createGitTestWorkspace,
  settledCount,
  systemText,
} from "./settle-fixture.test-helper.js";

const VERIFIED = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

/** Makes the next queued tool call, else answers "ok". Keeps every tool result it was sent. */
class QueuedToolProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly calls: { readonly name: string; readonly arguments: JsonObject }[] = [];
  readonly results = new Map<string, string>();
  private count = 0;

  private respond(request: ModelRequest): ModelResponse {
    if (JSON.stringify(request.messages).includes("VERDICT:")) return VERIFIED;
    for (const message of request.messages) {
      if (message.role === "tool" && message.toolCallId !== undefined)
        this.results.set(message.toolCallId, JSON.stringify(message.content));
    }
    const next = this.calls.shift();
    if (next === undefined) return { content: "ok" };
    this.count += 1;
    return { content: "", toolCalls: [{ id: `call-${this.count}`, ...next }] };
  }
  /** The result of the newest call. */
  get lastResult(): string {
    return this.results.get(`call-${this.count}`) ?? "";
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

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
async function pidFrom(file: string): Promise<number> {
  await vi.waitFor(
    () => {
      expect(existsSync(file) && /\d+\n/u.test(readFileSync(file, "utf8"))).toBe(true);
    },
    { timeout: 10_000 },
  );
  return Number(readFileSync(file, "utf8").trim());
}
const ended = (pid: number, timeout = 8_000) =>
  vi.waitFor(
    () => {
      expect(pidAlive(pid)).toBe(false);
    },
    { timeout },
  );

describe("background shell jobs in the full-screen chat", () => {
  let workspace = "",
    home = "";
  const open: { shutdown?(): Promise<unknown>; stop(): void }[] = [];
  beforeEach(async () => {
    workspace = await createGitTestWorkspace("omega-chat-jobs-");
    home = await mkdtemp(path.join(tmpdir(), "omega-chat-jobs-home-"));
    vi.stubEnv("OMEGA_HOME", home);
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  });
  afterEach(async () => {
    for (const controller of open.splice(0)) await (controller.shutdown?.() ?? controller.stop());
    vi.unstubAllEnvs();
    for (const dir of [workspace, home])
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function chat(options: { readonly headless?: boolean } = {}) {
    const provider = new QueuedToolProvider(),
      c = collector();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace,
      },
      args: ["--model", "fixture", "--no-society-auto", "--max-retries", "0"],
      workspaceRoot: workspace,
      ...options,
    });
    open.push(controller);
    const cards: TuiApprovalRequest[] = [];
    c.handlers.onApproval = (request) => {
      cards.push(request);
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.setWorkflowMode?.("direct");
    const turn = async (
      text: string,
      ...calls: { readonly name: string; readonly arguments: JsonObject }[]
    ): Promise<string> => {
      provider.calls.push(...calls);
      const before = settledCount(c.status);
      controller.submit(text);
      await vi.waitFor(
        () => {
          expect(settledCount(c.status)).toBeGreaterThan(before);
        },
        { timeout: 20_000 },
      );
      return provider.lastResult;
    };
    const slash = async (line: string, done: string | RegExp) => {
      const seen = c.messages.length;
      controller.dispatchSlash!(line);
      await vi.waitFor(
        () => {
          expect(systemText(c.messages.slice(seen))).toMatch(done);
        },
        { timeout: 10_000 },
      );
    };
    /** Starts `command` in the background, in its own turn. */
    const startJob = async (name: string, command: string) => {
      const file = path.join(workspace, `${name}.pid`);
      await turn(`start ${name}`, {
        name: "shell",
        arguments: { command: `echo $$ > ${file}; ${command}`, background: true },
      });
      const pid = await pidFrom(file),
        row = rows().find((shown) => shown.label.includes(`${name}.pid`));
      return { pid, id: row?.id ?? "" };
    };
    const rows = (): RunningProcess[] =>
      controller.listProcesses!().filter((row) => row.kind === "shell");
    return { controller, provider, c, cards, turn, slash, startJob, rows };
  }
  const read = (jobId: string) => ({ name: "shell_output", arguments: { jobId } });

  it("a job keeps running after its turn, shows as one row with its newest line, and a later turn reads it", async () => {
    const { controller, turn, startJob, rows } = await chat();
    const job = await startJob("server", "echo listening; exec sleep 300");
    expect(pidAlive(job.pid)).toBe(true);
    await vi.waitFor(
      () => {
        expect(rows()).toMatchObject([{ id: job.id, status: "running", output: "listening" }]);
      },
      { timeout: 5_000 },
    );
    expect(job.id).toMatch(/^job_[0-9a-f]{12}$/u);
    expect(await turn("how is it going", read(job.id))).toContain("listening");
    expect(rows()).toMatchObject([{ id: job.id, status: "running" }]);
    expect(await controller.killProcess!(job.id)).toMatchObject({ ok: true });
    await ended(job.pid);
    expect(rows()).toMatchObject([{ id: job.id, status: "failed", ended: "stopped" }]);
    expect(await controller.killProcess!(job.id)).toMatchObject({ ok: false });
  }, 60_000);

  it("the approval card says that the command runs in the background, for how long, and past what", async () => {
    const card = async (headless: boolean, args: JsonObject) => {
      const { cards, turn } = await chat({ headless });
      const command = `echo x > ${path.join(workspace, "approved.txt")}`;
      await turn("start it", { name: "shell", arguments: { command, ...args } });
      expect(cards).toHaveLength(1);
      return cards[0]!.background;
    };
    expect(await card(false, { background: true, wallClockMs: 14_400_000 })).toBe(
      "runs in the background · can go on after this turn, for up to 4 hours or until the chat closes",
    );
    expect(await card(true, { background: true })).toBe(
      "runs in the background · for up to 30 minutes, and ends with its turn",
    );
    expect(await card(false, {})).toBeUndefined();
  }, 60_000);

  it("Esc stops the turn's own command and leaves a job with the same command line running", async () => {
    const { controller, provider, startJob, rows } = await chat();
    const job = await startJob("same", "while :; do sleep 1; done");
    await rm(path.join(workspace, "same.pid"));
    provider.calls.push({
      name: "shell",
      arguments: {
        command: `echo $$ > ${path.join(workspace, "same.pid")}; while :; do sleep 1; done`,
      },
    });
    controller.submit("run it here too");
    const foreground = await pidFrom(path.join(workspace, "same.pid"));
    controller.interrupt();
    await ended(foreground);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(pidAlive(job.pid)).toBe(true);
    expect(rows()).toMatchObject([{ id: job.id, status: "running" }]);
  }, 60_000);

  it("a new chat cannot reach the jobs of the one it left, /ps still lists them, and /resume finds them again", async () => {
    const { controller, turn, slash, startJob, rows } = await chat();
    const job = await startJob("left", "echo from the first chat; exec sleep 300");
    await slash("/new", /./u);
    expect(await turn("anything running", { name: "shell_output", arguments: {} })).not.toContain(
      job.id,
    );
    expect(await turn("read it", read(job.id))).toContain("not_found");
    expect(await turn("stop it", { name: "shell_kill", arguments: { jobId: job.id } })).toContain(
      "not_found",
    );
    expect(pidAlive(job.pid)).toBe(true);
    expect(rows()).toMatchObject([
      { id: job.id, status: "running", detail: "background shell of another chat" },
    ]);
    const first = (await controller.listSessions!()).find(
      (session) => session.current !== true,
    )!.id;
    await slash(`/resume ${first}`, /resumed|restored/iu);
    expect(await turn("read it", read(job.id))).toContain("from the first chat");
    expect(rows()).toMatchObject([{ id: job.id, detail: "background shell" }]);
  }, 60_000);

  it("a new chat that reuses the emptied session cannot reach the old jobs either", async () => {
    const { turn, slash, startJob, rows } = await chat();
    const job = await startJob("emptied", "exec sleep 300");
    await slash("/rewind 1", /rew/iu);
    await slash("/new", /./u);
    expect(await turn("anything running", { name: "shell_output", arguments: {} })).not.toContain(
      job.id,
    );
    expect(rows()).toMatchObject([
      { id: job.id, status: "running", detail: "background shell of another chat" },
    ]);
  }, 60_000);

  it("a fork keeps the jobs of the conversation it continues", async () => {
    const { controller, turn, slash, startJob } = await chat();
    const job = await startJob("forked", "echo still here; exec sleep 300");
    await slash("/fork", /fork/iu);
    expect(await turn("read it", read(job.id))).toContain("still here");
    expect(await controller.editTranscriptTurn!(1)).toMatchObject({ ok: true });
    expect(await turn("read it again", read(job.id))).toContain("still here");
  }, 60_000);

  it("a fork from an earlier turn reads from the start: the turns that read the output are not in it", async () => {
    const { turn, slash, startJob } = await chat();
    const job = await startJob("cut", "echo only once; exec sleep 300");
    expect(await turn("read it", read(job.id))).toContain("only once");
    expect(await turn("read it", read(job.id))).not.toContain("only once");
    await slash("/fork 1", /fork/iu);
    expect(await turn("read it", read(job.id))).toContain("only once");
  }, 60_000);

  it("after /rewind the job runs on and its output can be read from the start", async () => {
    const { turn, slash, startJob } = await chat();
    const job = await startJob("rewound", "echo only once; exec sleep 300");
    expect(await turn("read it", read(job.id))).toContain("only once");
    expect(await turn("read it", read(job.id))).not.toContain("only once");
    await slash("/rewind 2", /rew/iu);
    expect(pidAlive(job.pid)).toBe(true);
    expect(await turn("read it", read(job.id))).toContain("only once");
  }, 60_000);

  const stubborn = "trap '' TERM; while :; do sleep 1; done";
  it.each(["stop", "shutdown"] as const)(
    "%s ends a job that ignores SIGTERM",
    async (how) => {
      const { controller, startJob } = await chat();
      const job = await startJob(how, stubborn);
      expect(pidAlive(job.pid)).toBe(true);
      if (how === "stop") controller.stop();
      else await controller.shutdown!();
      await ended(job.pid);
    },
    60_000,
  );

  it.each(["stop", "shutdown"] as const)(
    "%s ends what a finished job left running",
    async (how) => {
      const { controller, startJob, rows } = await chat();
      const file = path.join(workspace, "left-over.pid");
      await startJob("parent", `sleep 300 >/dev/null 2>&1 & echo $! > ${file}`);
      const left = await pidFrom(file);
      await vi.waitFor(
        () => {
          expect(rows()).toMatchObject([
            { status: "running", ended: "command ended, its processes still run" },
          ]);
        },
        { timeout: 20_000 },
      );
      expect(pidAlive(left)).toBe(true);
      if (how === "stop") controller.stop();
      else await controller.shutdown!();
      await ended(left, 20_000);
    },
    60_000,
  );

  it("a headless chat's job ends with its turn", async () => {
    const { turn, rows } = await chat({ headless: true });
    const command = `exec sleep 300.${process.pid}`;
    expect(
      await turn("start it", { name: "shell", arguments: { command, background: true } }),
    ).toContain("job_");
    const listed = () =>
      execFileSync("ps", ["-axo", "command="], { encoding: "utf8" }).includes(command.slice(5));
    await vi.waitFor(
      () => {
        expect(listed()).toBe(false);
      },
      { timeout: 8_000 },
    );
    expect(rows()).toEqual([]);
  }, 60_000);
});

describe("the tables behind it", () => {
  const made: ChatShellJobs[] = [];
  afterEach(async () => {
    for (const jobs of made.splice(0)) await jobs.close();
  });
  const jobsOf = () => {
    const jobs = createChatShellJobs();
    made.push(jobs);
    return jobs;
  };
  const shell = createBaselineBashTools({ backgroundJobs: true, allowNetwork: false }).find(
    (tool) => tool.name === "shell",
  )!;
  const start = async (table: SessionShellJobs, command: string) =>
    String(
      (
        (await shell.execute({ command, background: true }, {
          sandbox: new LocalSandbox({ mode: "local", root: tmpdir() }),
          [RUN_SHELL_JOBS]: table,
        } as unknown as ToolExecutionContext)) as JsonObject
      ).jobId,
    );

  it("a new chat that keeps the old id starts without its jobs, and they stay listed and stoppable", async () => {
    const jobs = jobsOf(),
      id = await start(jobs.forSession("s1"), "exec sleep 300");
    jobs.setAside("s1");
    expect(jobs.forSession("s1").list()).toEqual([]);
    expect(jobs.rows("s1")).toMatchObject([
      { id, state: "running", detail: "background shell of another chat" },
    ]);
    expect(await jobs.stop(id)).toMatchObject({ ok: true });
  });

  it("says how a job ended and shows only the newest finished ones", async () => {
    const jobs = jobsOf(),
      table = jobs.forSession("s1");
    for (let index = 0; index < 7; index += 1)
      await start(table, `echo line ${index}; exit ${index}`);
    await vi.waitFor(
      () => {
        expect(jobs.rows("s1").some((row) => row.state === "running")).toBe(false);
      },
      { timeout: 8_000 },
    );
    const later = Date.now() + 60_000;
    expect(jobs.rows("s1", later).map((row) => [row.output, row.state, row.ended])).toEqual(
      [2, 3, 4, 5, 6].map((index) => [`line ${index}`, "failed", `exit ${index}`]),
    );
    await start(table, "true");
    await vi.waitFor(
      () => {
        expect(jobs.rows("s1").at(-1)).toMatchObject({
          state: "done",
          command: "true",
          reportsEnd: true,
        });
      },
      { timeout: 8_000 },
    );
  });

  it("a job that outlasts five later ones still says how it ended, in /ps and in the tray", async () => {
    const jobs = jobsOf(),
      table = jobs.forSession("s1"),
      go = path.join(await mkdtemp(path.join(tmpdir(), "omega-chat-jobs-go-")), "go");
    const tray = (state: TrayState): TrayState =>
      advanceTray(
        state,
        trayEntriesFromProcesses(aggregateProcesses({ shellJobs: jobs.rows("s1") }), Date.now()),
        Date.now(),
      );
    const id = await start(
      table,
      `while [ ! -e ${go} ]; do sleep 0.1; done; echo 3 failed; exit 3`,
    );
    for (let index = 0; index < 5; index += 1) await start(table, `echo ${index}`);
    await vi.waitFor(
      () => {
        expect(jobs.rows("s1").filter((row) => row.state === "running")).toHaveLength(1);
      },
      { timeout: 20_000 },
    );
    const before = tray(EMPTY_TRAY);
    expect(before.entries).toMatchObject([{ id: `shell:${id}`, status: "running" }]);
    await writeFile(go, "");
    await vi.waitFor(
      () => {
        expect(table.view().some((job) => job.state === "running")).toBe(false);
      },
      { timeout: 20_000 },
    );
    const failed = { id, state: "failed", ended: "exit 3", output: "3 failed" };
    expect(jobs.rows("s1", Date.now() + 60_000)).toContainEqual(expect.objectContaining(failed));
    // Five more end before the tray looks again: it still sees this one.
    for (let index = 0; index < 5; index += 1) await start(table, `echo ${index}`);
    await vi.waitFor(
      () => {
        expect(table.view().some((job) => job.state === "running")).toBe(false);
      },
      { timeout: 20_000 },
    );
    expect(tray(before).entries).toMatchObject([
      { id: `shell:${id}`, status: "failed", reason: "exit 3" },
    ]);
    expect(jobs.rows("s1", Date.now() + 60_000)).toHaveLength(5);
    await rm(path.dirname(go), { recursive: true, force: true });
  }, 90_000);

  it("drops the finished jobs of sessions left long ago, never a running one", async () => {
    const jobs = jobsOf(),
      running = await start(jobs.forSession("s0"), "exec sleep 300");
    for (let index = 1; index <= 8; index += 1)
      await start(jobs.forSession(`s${index}`), `echo ${index}`);
    await vi.waitFor(
      () => {
        expect(jobs.rows("s8").filter((row) => row.state === "running")).toHaveLength(1);
      },
      { timeout: 8_000 },
    );
    jobs.forSession("s9");
    expect(
      jobs
        .forSession("s0")
        .list()
        .map((job) => job.jobId),
    ).toEqual([running]);
    expect(jobs.forSession("s8").list()).toHaveLength(1);
    expect(jobs.forSession("s1").list()).toEqual([]);
  });

  it("close stops the jobs of every session, and none starts after it", async () => {
    const jobs = jobsOf();
    await start(jobs.forSession("s0"), "exec sleep 300");
    await start(jobs.forSession("s1"), "exec sleep 300");
    expect(jobs.rows("s1").map((row) => row.state)).toEqual(["running", "running"]);
    await jobs.close();
    expect(jobs.rows("s1").map((row) => row.state)).toEqual(["failed", "failed"]);
    await expect(start(jobs.forSession("s1"), "exec sleep 300")).rejects.toThrow("has ended");
  });
});
