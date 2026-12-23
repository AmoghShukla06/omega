import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileAgentMailboxStore } from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const SESSION = "failed-answer-session";
/** Notes its run in `runs`, asks, and ends with a result once `endAfterMs` have passed. */
const worker = (dir: string, endAfterMs = 0): string =>
  [
    "const fs=require('fs');",
    `fs.appendFileSync(${JSON.stringify(path.join(dir, "runs"))},'x');`,
    "const say=(kind,content)=>process.stdout.write('OMEGA_TURN '+JSON.stringify({kind,content})+'\\n');",
    "say('question','which one?\\nthis or that?');",
    `setTimeout(()=>{fs.writeFileSync(${JSON.stringify(path.join(dir, "ended"))},'');say('result','done');},${endAfterMs});`,
  ].join("");
/** Fails, or runs out of time, for the first question only. */
const firstFails = (dir: string, how: "fails" | "is too slow"): string => {
  const asked = JSON.stringify(path.join(dir, "asked"));
  return [
    `const fs=require('fs'),again=fs.existsSync(${asked});fs.writeFileSync(${asked},'');`,
    "if(again)console.log('this one');",
    how === "fails"
      ? "else{console.error('no key');process.exitCode=3}"
      : "else setInterval(()=>{},1000);",
  ].join("");
};

describe("a queue of deliveries when the first question gets no answer", () => {
  let dir: string;
  let mailbox: FileAgentMailboxStore;

  beforeAll(async () => {
    await import("./index.js");
  }, 120_000);
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-failed-answer-"));
    mailbox = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
    const party = (id: string) => ({
      role: "worker" as const,
      endpoint: { id: `agent:${id}`, kind: "subagent" as const },
    });
    await mailbox.saveSession({
      id: SESSION,
      objective: "Finish the queue.",
      createdAt: "2026-06-01T15:40:00.000Z",
      participants: [
        { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
        party("a"),
        party("b"),
      ],
      evidenceRefs: ["proof:session"],
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function queue(workerId: string, count: number): Promise<void> {
    for (let nth = 1; nth <= count; nth += 1) {
      await mailbox.appendDelivery({
        id: `${workerId}${nth}`,
        sessionId: SESSION,
        createdAt: `2026-06-01T15:40:1${nth}.000Z`,
        message: {
          id: `message-${workerId}${nth}`,
          from: { id: "agent:main", kind: "agent" },
          to: { id: `agent:${workerId}`, kind: "subagent" },
          intent: "delegation",
          content: "Answer.",
          timestamp: "2026-06-01T15:40:10.000Z",
        },
        evidenceRefs: ["proof:work"],
      });
    }
  }
  async function run(
    command: string[],
    script: string,
    answer: string,
    onStderr: (text: string) => void = () => {},
  ): Promise<{ code: number; out: string; err: string; runs: number; left: string[] }> {
    let out = "",
      err = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err += String(chunk);
      onStderr(String(chunk));
      return true;
    });
    try {
      const { delegatedWork } = await import("./index.js");
      const [name, ...flags] = command;
      const code = await delegatedWork([
        name!,
        name === "dispatch-run" ? path.join(dir, "plan.json") : SESSION,
        ...flags,
        ...["--mailbox-store", path.join(dir, "mailbox.json")],
        ...["--store", path.join(dir, "work.json")],
        ...["--subagent-session-store", path.join(dir, "subagents.json")],
        ...["--command", process.execPath, "--arg", "-e", "--arg", script],
        ...["--cwd", dir, "--parse-worker-events", "--json"],
        ...["--worker-control-answer-timeout-ms", "3000"],
        ...["--worker-control-answer-command", process.execPath],
        ...["--worker-control-answer-arg", "-e", "--worker-control-answer-arg", answer],
      ]);
      const left = (await mailbox.snapshot(SESSION)).deliveries
        .filter((item) => /^[ab]\d$/u.test(item.id) && item.status !== "acknowledged")
        .map((item) => item.id);
      const runs = (await readFile(path.join(dir, "runs"), "utf8")).length;
      return { code, out, err, runs, left };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }
  const a = ["mailbox-run", "--to", "agent:a", "--claimer", "agent:a"];
  const watch = ["--watch", "--max-idle-polls", "2", "--poll-ms", "20"];
  const says =
    'the question "which one? this or that?" of delivery a1 was not completely answered, so this run will end with exit code 1. ' +
    "worker event delivered, but answering it failed: Worker control answer command ";

  it.each([
    ["--max-deliveries 3", "fails", ["--max-deliveries", "3"], "max-deliveries"],
    ["--max-deliveries 3", "is too slow", ["--max-deliveries", "3"], "max-deliveries"],
    ["--watch", "fails", watch, "max-idle-polls"],
    [
      "--watch --continue-on-failure",
      "fails",
      [...watch, "--continue-on-failure"],
      "max-idle-polls",
    ],
  ] as const)(
    "mailbox-run %s does all the work and exits with 1 when the first answer command %s",
    async (_flags, how, flags, stoppedReason) => {
      await queue("a", 3);
      const result = await run([...a, ...flags], worker(dir), firstFails(dir, how));
      expect(result).toMatchObject({ code: 1, runs: 3, left: [] });
      const json = JSON.parse(result.out);
      expect(json).toMatchObject({ processed: 3, stoppedReason });
      expect(
        json.results.map((item: Record<string, unknown>) => item.workerAnswersIncomplete),
      ).toEqual([1, undefined, undefined]);
      expect(result.err.split(says)).toHaveLength(2);
      expect(result.err).not.toContain("delivery a2");
    },
    60_000,
  );

  it.each([
    ["", []],
    ["--parallel", ["--parallel"]],
    ["--continue-on-failure", ["--continue-on-failure"]],
    ["--max-retries 2", ["--max-retries", "2"]],
  ])(
    "worker-pool %s does the work of both workers once and exits with 1",
    async (_name, flags) => {
      await queue("a", 3);
      await queue("b", 3);
      const pool = ["worker-pool", "--worker", "agent:a", "--worker", "agent:b", ...flags];
      const result = await run(pool, worker(dir), "process.exitCode=3");
      expect(result).toMatchObject({ code: 1, runs: 6, left: [] });
      for (const id of ["a1", "a2", "a3", "b1", "b2", "b3"]) {
        expect(result.err).toContain(`of delivery ${id} was not completely answered`);
      }
    },
    60_000,
  );

  const poolOfA = ["worker-pool", "--worker", "agent:a", "--max-retries", "2"];
  /** The worker fails in its nth run. */
  const failsInRun = (nth: number): string =>
    `${worker(dir)}if(fs.readFileSync(${JSON.stringify(path.join(dir, "runs"))},'utf8').length===${nth})process.exitCode=1;`;
  const workersOf = (out: string) => {
    const json = JSON.parse(out);
    return {
      exitCodes: json.workers.map((item: { exitCode: number }) => item.exitCode),
      receipt: json.poolRecord.artifact.workers,
    };
  };

  it.each([
    ["", []],
    ["--continue-on-failure", ["--continue-on-failure"]],
  ])(
    "worker-pool --max-retries 2 %s still exits with 1 when the retry of another delivery succeeds",
    async (_name, flags) => {
      await queue("a", 2);
      const result = await run([...poolOfA, ...flags], failsInRun(2), firstFails(dir, "fails"));
      expect(result).toMatchObject({ code: 1, runs: 3, left: ["a2"] });
      const { exitCodes, receipt } = workersOf(result.out);
      expect(exitCodes).toEqual([1, 0]);
      expect(receipt).toMatchObject([{ status: "failed", failed: 1, exitCode: 1, attempts: 2 }]);
    },
    60_000,
  );

  it("worker-pool --max-retries 2 still exits with 1 when the mailbox refused a turn and the retry of another delivery succeeds", async () => {
    await queue("a", 2);
    const append = FileAgentMailboxStore.prototype.appendDelivery;
    let refused = 0;
    const spy = vi
      .spyOn(FileAgentMailboxStore.prototype, "appendDelivery")
      .mockImplementation(function (this: FileAgentMailboxStore, input) {
        if (input.message.metadata?.workerTurnKind === "question" && refused++ === 0)
          return Promise.reject(new Error("refused"));
        return append.call(this, input);
      });
    try {
      const flags = [...poolOfA, "--continue-on-failure"];
      const result = await run(flags, failsInRun(2), "console.log('this one')");
      expect(result).toMatchObject({ code: 1, runs: 3, left: ["a2"] });
      expect(workersOf(result.out).exitCodes).toEqual([1, 0]);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it.each([
    ["failed", 1, []],
    ["was recorded as failed with --ack-status", 0, ["--ack-status", "failed"]],
  ])(
    "worker-pool --max-retries 2 exits with 0 when a delivery without an answer %s and its retry gets one",
    async (_name, failingRun, flags) => {
      await queue("a", 1);
      const pool = ["worker-pool", "--worker", "agent:a", "--max-retries", "1", ...flags];
      const result = await run(pool, failsInRun(failingRun), firstFails(dir, "fails"));
      expect(result).toMatchObject({ code: 0, runs: 2, left: ["a1"] });
      const { exitCodes, receipt } = workersOf(result.out);
      expect(exitCodes).toEqual([1, 0]);
      expect(receipt).toMatchObject([{ status: "ready", failed: 0, exitCode: 0, attempts: 2 }]);
    },
    60_000,
  );

  it.each([
    ["mailbox-run --max-deliveries 3", [...a, "--max-deliveries", "3"], 3],
    ["mailbox-run --watch", [...a, ...watch], 3],
    ["worker-pool", ["worker-pool", "--worker", "agent:a", "--worker", "agent:b"], 6],
  ] as const)(
    "%s exits with 0 when every question is answered",
    async (_name, command, runs) => {
      await queue("a", 3);
      if (runs === 6) await queue("b", 3);
      const result = await run([...command], worker(dir), "console.log('this one')");
      expect(result).toMatchObject({ code: 0, err: "", runs, left: [] });
      expect(result.out).not.toContain("workerAnswersIncomplete");
    },
    60_000,
  );

  it("dispatch-run does the work of both workers and exits with 1", async () => {
    const plan = {
      protocol: "omega-delegated-work-dispatch-plan/v0",
      id: "failed-answer-plan",
      sessionId: "failed-answer-plan-session",
      objective: "Finish the plan.",
      from: "agent:main",
      workItems: ["a", "a", "b"].map((to, nth) => ({
        id: `item-${nth}`,
        to: `agent:${to}`,
        content: "Answer.",
        evidenceRefs: ["proof:item"],
      })),
    };
    await writeFile(path.join(dir, "plan.json"), JSON.stringify(plan));
    const result = await run(["dispatch-run"], worker(dir), "process.exitCode=3");
    expect(result).toMatchObject({ code: 1, runs: 3 });
    expect(JSON.parse(result.out)).toMatchObject({ dispatched: 3, processed: 3, acknowledged: 3 });
    expect(result.err.split("was not completely answered")).toHaveLength(4);
  }, 60_000);

  it("masks a credential of the environment in the question, also one broken over two lines", async () => {
    vi.stubEnv("FAILED_ANSWER_TOKEN", "first half second half");
    try {
      await queue("a", 1);
      const asks = `process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'question',content:'is it first half\\nsecond half?'})+'\\n');require('fs').writeFileSync(${JSON.stringify(path.join(dir, "runs"))},'x');`;
      const { err } = await run(a, asks, "process.exitCode=3");
      expect(err).toContain('the question "is it ');
      expect(err).not.toContain("second half");
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it("still stops at a worker that failed", async () => {
    await queue("a", 2);
    const failing = `${worker(dir)}process.exitCode=1;`;
    const result = await run([...a, "--max-deliveries", "2"], failing, "process.exitCode=3");
    expect(result).toMatchObject({ code: 1, runs: 1, left: ["a1", "a2"] });
    expect(JSON.parse(result.out).stoppedReason).toBe("failure");
    expect((await mailbox.getDelivery("a1"))?.status).toBe("failed");
    expect((await mailbox.getDelivery("a2"))?.status).toBe("queued");
  }, 30_000);

  it("reports the failed answer while the worker still runs", async () => {
    await queue("a", 1);
    const ended: boolean[] = [];
    const result = await run(a, worker(dir, 3_000), "process.exitCode=3", (text) => {
      if (text.includes("was not completely answered"))
        ended.push(existsSync(path.join(dir, "ended")));
    });
    expect(ended).toEqual([false]);
    expect(result.code).toBe(1);
  }, 30_000);
});
