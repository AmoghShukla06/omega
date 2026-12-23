import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileAgentMailboxStore,
  FileOmegaDelegatedWorkArtifactStore,
  agentMailboxDeliveryToJson,
  omegaDelegatedWorkArtifactRecordToJson,
} from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const limit = vi.hoisted(() => ({ settleMs: 60_000 }));
vi.mock("./delegated-work-mailbox-control.js", async (original) => ({
  ...(await original<typeof import("./delegated-work-mailbox-control.js")>()),
  delegatedWorkMailboxWorkerEventSettleMs: () => limit.settleMs,
}));

const SESSION = "slow-server-session";
/** Prints one event, then (after `gapMs`, and `noise` characters that are no event) its final answer, and exits at once. */
const worker = (gapMs: number, noise: number): string =>
  [
    "const say=(kind,content)=>process.stdout.write('OMEGA_TURN '+JSON.stringify({kind,content})+'\\n');",
    "say('progress','working');",
    `setTimeout(()=>{process.stdout.write('x'.repeat(${noise})+'\\n');say('result','the final answer');},${gapMs});`,
  ].join("");

describe("delegated-work mailbox-run with a slow Omega server", () => {
  let dir: string;
  let server: Server;
  let serverUrl: string;
  let delivered: unknown[];
  let ack: Record<string, unknown> | undefined;
  /** What the server does with a request after the claim: how long it takes, or that it never answers. */
  let replyAfterMs: (pathname: string) => number;
  /** How the server fails the event delivery with this number, counted from 1: an HTTP status, or no answer at all. */
  let failDelivery: (nth: number) => number | "drop" | undefined;
  let deliveriesSeen: number;
  /** Whether the server holds an answer to each question, and how it fails the request that says the worker has it. */
  let hostedAnswers: boolean;
  let failAnswerAck: number | "drop" | undefined;

  beforeAll(async () => {
    await import("./index.js");
  }, 120_000);

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-slow-server-"));
    delivered = [];
    ack = undefined;
    replyAfterMs = () => 0;
    failDelivery = () => undefined;
    deliveriesSeen = 0;
    hostedAnswers = false;
    failAnswerAck = undefined;
    limit.settleMs = 60_000;
    const mailbox = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
    const work = new FileOmegaDelegatedWorkArtifactStore(path.join(dir, "work.json"));
    await mailbox.saveSession({
      id: SESSION,
      objective: "Finish while the server is slow.",
      createdAt: "2026-06-01T15:40:00.000Z",
      participants: [
        { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
        { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" } },
      ],
      evidenceRefs: ["proof:session"],
    });
    await mailbox.appendDelivery({
      id: "slow-server-work",
      sessionId: SESSION,
      createdAt: "2026-06-01T15:40:10.000Z",
      message: {
        id: "slow-server-work-message",
        from: { id: "agent:main", kind: "agent" },
        to: { id: "agent:worker", kind: "subagent" },
        intent: "delegation",
        content: "Answer.",
        timestamp: "2026-06-01T15:40:10.000Z",
      },
      evidenceRefs: ["proof:work"],
    });
    server = createServer((request, response) => {
      void (async () => {
        const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
        const body = await readJson(request);
        const wait = replyAfterMs(pathname);
        if (wait === Number.POSITIVE_INFINITY) return;
        await new Promise((resolve) => setTimeout(resolve, wait));
        const failure = pathname.endsWith("/deliveries")
          ? failDelivery((deliveriesSeen += 1))
          : pathname.includes("/hosted-answer/")
            ? failAnswerAck
            : undefined;
        if (failure === "drop") {
          response.destroy();
        } else if (failure !== undefined) {
          response.statusCode = failure;
          reply(response, { error: "not now" });
        } else if (pathname === `/agent-mailboxes/${SESSION}`) {
          reply(response, { snapshot: await mailbox.snapshot(SESSION) });
        } else if (pathname.endsWith("/claim")) {
          const claimed = await mailbox.claimNextDelivery(
            { sessionId: SESSION, toId: "agent:worker" },
            body.claimer as never,
            {},
          );
          reply(
            response,
            claimed === undefined
              ? { claimed: false }
              : { claimed: true, delivery: agentMailboxDeliveryToJson(claimed) },
          );
        } else if (pathname.endsWith("/deliveries")) {
          const added = await mailbox.appendDelivery(body as never);
          delivered.push(added.message.content);
          if (hostedAnswers && added.message.metadata?.workerTurnKind === "question") {
            await mailbox.appendDelivery({
              id: "hosted-answer",
              sessionId: SESSION,
              parentDeliveryId: added.id,
              requiresAck: true,
              message: {
                id: "hosted-answer-message",
                from: { id: "agent:main", kind: "agent" },
                to: { id: "agent:worker", kind: "subagent" },
                intent: "response",
                content: "this one",
                timestamp: "2026-06-01T15:40:20.000Z",
                metadata: { workerTurnKind: "answer" },
              },
              evidenceRefs: ["proof:answer"],
            });
          }
          reply(response, { delivery: agentMailboxDeliveryToJson(added) });
        } else if (pathname === "/delegated-work-artifacts") {
          reply(response, {
            delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(
              await work.save(body as never),
            ),
          });
        } else {
          const id = pathname.split("/").at(-2)!;
          if (id !== "hosted-answer") ack = body;
          reply(response, {
            delivery: agentMailboxDeliveryToJson(
              await mailbox.acknowledgeDelivery(id, body as never),
            ),
          });
        }
      })().catch((error: unknown) => {
        response.statusCode = 500;
        reply(response, { error: String(error) });
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
    await rm(dir, { recursive: true, force: true });
  });

  async function run(script: string, ...extra: string[]): ReturnType<typeof runIn> {
    return runIn(["--server", serverUrl], script, extra);
  }
  async function runIn(
    where: string[],
    script: string,
    extra: string[],
  ): Promise<{ code: number; out: string; err: string; ms: number }> {
    let out = "",
      err = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
    const startedAt = Date.now();
    try {
      const { delegatedWork } = await import("./index.js");
      const code = await delegatedWork([
        "mailbox-run",
        SESSION,
        ...where,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        script,
        "--cwd",
        dir,
        "--subagent-session-store",
        path.join(dir, "subagents.json"),
        "--parse-worker-events",
        "--timeout-ms",
        "20000",
        ...extra,
      ]);
      return { code, out, err, ms: Date.now() - startedAt };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }
  /** The same with a local mailbox: `stored` is what the mailbox holds after the work itself. */
  async function runLocal(
    script: string,
    ...extra: string[]
  ): Promise<Awaited<ReturnType<typeof runIn>> & { stored: unknown[]; summary?: string }> {
    const file = path.join(dir, "mailbox.json");
    const where = ["--mailbox-store", file, "--store", path.join(dir, "work.json")];
    expect(ack, "the hosted run of this test has already handled the work").toBeUndefined();
    const result = await runIn(where, script, extra);
    const [work, ...rest] = (await new FileAgentMailboxStore(file).snapshot(SESSION)).deliveries;
    const summary = work?.acknowledgement?.summary;
    return {
      ...result,
      stored: rest.map((delivery) => delivery.message.content),
      ...(summary !== undefined ? { summary } : {}),
    };
  }
  /** Queues more of the same work, which the server then hands out one by one. */
  async function queueMore(...ids: string[]): Promise<FileAgentMailboxStore> {
    const mailbox = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
    const [work] = (await mailbox.snapshot(SESSION)).deliveries;
    for (const id of ids) {
      await mailbox.appendDelivery({
        id,
        sessionId: SESSION,
        message: { ...work!.message, id: `${id}-message` },
        evidenceRefs: ["proof:work"],
      });
    }
    return mailbox;
  }
  /** Makes the local mailbox refuse the turns of one kind. */
  function refuseLocally(kind: string): void {
    const append = FileAgentMailboxStore.prototype.appendDelivery;
    const spy = vi
      .spyOn(FileAgentMailboxStore.prototype, "appendDelivery")
      .mockImplementation(function (this: FileAgentMailboxStore, ...input) {
        return input[0].message.metadata?.workerTurnKind === kind
          ? Promise.reject(new Error("the disk is full"))
          : append.apply(this, input);
      });
    onTestFinished(() => {
      spy.mockRestore();
    });
  }
  const slowEvents = (ms: number) => (pathname: string) =>
    pathname.endsWith("/deliveries") ? ms : 0;

  it("delivers the final answer of a worker that ended while the server was still answering its first event", async () => {
    replyAfterMs = slowEvents(700);
    const { code, out, err } = await run(worker(50, 0), "--json");
    expect(delivered).toEqual(["working", "the final answer"]);
    expect(code).toBe(0);
    expect(err).toBe("");
    expect(JSON.parse(out).results[0]).toMatchObject({
      workerEvents: 2,
      acknowledgement: { status: "acknowledged" },
    });
    expect(JSON.parse(out).results[0]).not.toHaveProperty("workerEventsUndelivered");
  }, 30_000);

  it("delivers a final answer that follows more output than a sandbox keeps for a busy observer", async () => {
    replyAfterMs = slowEvents(700);
    const { code } = await run(worker(50, 200_000), "--json");
    expect(delivered).toEqual(["working", "the final answer"]);
    expect(code).toBe(0);
  }, 30_000);

  it.each([500, 503, "drop"] as const)(
    "does not report success when the final answer is refused: %s",
    async (failure) => {
      failDelivery = (nth) => (nth === 2 ? failure : undefined);
      const { code, out, err } = await run(worker(0, 0), "--json");
      expect(delivered).toEqual(["working"]);
      expect(code).toBe(1);
      const result = JSON.parse(out).results[0];
      expect(result).toMatchObject({ workerEvents: 2, workerEventsUndelivered: 1 });
      expect(result.workerEventParseErrors).toHaveLength(1);
      expect(err).toContain(
        "omega delegated-work mailbox-run: worker event on line 3 was not confirmed as delivered. worker event delivery failed: ",
      );
      expect(err).toContain(
        failure === "drop" ? "may or may not have run" : `failed with ${failure}`,
      );
      expect(err).toContain(`kept in subagent session ${result.subagentSession.id}`);
      expect(ack).toMatchObject({
        status: "handled",
        summary: expect.stringContaining("1 worker event was not confirmed as delivered."),
      });
    },
    30_000,
  );

  it("delivers everything to a slow server that keeps answering, also past the limit in total", async () => {
    limit.settleMs = 1_000;
    replyAfterMs = slowEvents(300);
    const { code, err } = await run(
      `for(let i=1;i<=8;i++)process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:i<8?'progress':'result',content:'event '+i})+'\\n');`,
      "--json",
    );
    expect(delivered).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((i) => `event ${i}`));
    expect(code).toBe(0);
    expect(err).toBe("");
  }, 30_000);

  /** The worker asks, prints its final answer at once and ends; the command that answers it takes `ms`. */
  const askAndEnd = `process.stdout.write(['question','result'].map((kind,i)=>'OMEGA_TURN '+JSON.stringify({kind,content:i?'the final answer':'which one?'})+'\\n').join(''));`;
  const answerAfter = (ms: number): string[] => [
    "--worker-control-answer-timeout-ms",
    "20000",
    "--worker-control-answer-command",
    process.execPath,
    "--worker-control-answer-arg",
    "-e",
    "--worker-control-answer-arg",
    `setTimeout(()=>console.log('this one'),${ms})`,
    "--json",
  ];

  it("waits for a slow answer command: the server answers at once and gets the final answer", async () => {
    limit.settleMs = 600;
    const { code, err } = await run(askAndEnd, ...answerAfter(1_500));
    expect(delivered).toEqual(["which one?", "this one", "the final answer"]);
    expect(err).toBe("");
    expect(code).toBe(0);
  }, 30_000);

  it("waits for a slow answer command with a local mailbox too", async () => {
    limit.settleMs = 600;
    const { code, err, stored } = await runLocal(askAndEnd, ...answerAfter(1_500));
    expect(stored).toEqual(["which one?", "this one", "the final answer"]);
    expect(err).toBe("");
    expect(code).toBe(0);
  }, 30_000);

  it.each([503, "drop"] as const)(
    "does not report success when the answer to a question is refused: %s",
    async (failure) => {
      failDelivery = (nth) => (nth === 2 ? failure : undefined);
      const { code, out, err } = await run(askAndEnd, ...answerAfter(0));
      expect(delivered).toEqual(["which one?", "the final answer"]);
      expect(code).toBe(1);
      const result = JSON.parse(out).results[0];
      expect(result).toMatchObject({ workerEvents: 2, workerAnswersUndelivered: 1 });
      expect(result).not.toHaveProperty("workerEventsUndelivered");
      expect(err).toContain(
        "omega delegated-work mailbox-run: answer to the worker on line 1 was not confirmed as delivered. worker answer delivery failed: ",
      );
      expect(ack).toMatchObject({
        status: "handled",
        summary: expect.stringContaining("1 answer to the worker was not confirmed as delivered."),
      });
    },
    30_000,
  );

  it("does not report success when a local mailbox refuses the final answer", async () => {
    refuseLocally("result");
    const { code, out, err, stored, summary } = await runLocal(worker(0, 0), "--json");
    expect(stored).toEqual(["working"]);
    expect(code).toBe(1);
    expect(JSON.parse(out).stoppedReason).toBe("failure");
    expect(JSON.parse(out).results[0]).toMatchObject({
      workerEvents: 2,
      workerEventsUndelivered: 1,
    });
    expect(err).toContain(
      "omega delegated-work mailbox-run: worker event on line 3 was not confirmed as delivered. worker event delivery failed: the disk is full",
    );
    expect(summary).toContain("1 worker event was not confirmed as delivered.");
  }, 30_000);

  it("does not report success when a local mailbox refuses the answer to a question", async () => {
    refuseLocally("answer");
    const { code, out, err, stored, summary } = await runLocal(askAndEnd, ...answerAfter(0));
    expect(stored).toEqual(["which one?", "the final answer"]);
    expect(code).toBe(1);
    expect(JSON.parse(out).results[0]).toMatchObject({ workerAnswersUndelivered: 1 });
    expect(err).toContain(
      "omega delegated-work mailbox-run: answer to the worker on line 1 was not confirmed as delivered. worker answer delivery failed: the disk is full",
    );
    expect(summary).toContain("1 answer to the worker was not confirmed as delivered.");
  }, 30_000);

  /** The worker only asks, so nothing after the question can show that its answer failed. */
  const askOnly = `process.stdout.write('OMEGA_TURN '+JSON.stringify({kind:'question',content:'which one?'})+'\\n');`;
  const answerWith = (code: string, timeoutMs = 20_000): string[] => [
    "--worker-control-answer-timeout-ms",
    String(timeoutMs),
    "--worker-control-answer-command",
    process.execPath,
    "--worker-control-answer-arg",
    "-e",
    "--worker-control-answer-arg",
    code,
    "--json",
  ];
  const pollForAnswer = [
    "--worker-control-poll-server",
    "--worker-control-poll-ms",
    "20",
    "--json",
  ];
  const expectIncomplete = (
    { code, out, err }: { code: number; out: string; err: string },
    reason: string,
  ): void => {
    expect(code).toBe(1);
    const result = JSON.parse(out).results[0];
    expect(result).toMatchObject({ workerAnswersIncomplete: 1 });
    expect(result).not.toHaveProperty("workerEventsUndelivered");
    expect(result).not.toHaveProperty("workerAnswersUndelivered");
    expect(result.workerEventParseErrors).toHaveLength(1);
    expect(err).toContain(
      `the question "which one?" of delivery slow-server-work was not completely answered, so this run will end with exit code 1. ${reason}`,
    );
    expect(err.split("\n"), "it is said once").toHaveLength(2);
    expect(result.acknowledgement.acknowledgement).toMatchObject({
      status: "handled",
      summary: expect.stringContaining("1 answer to the worker was not completed."),
    });
  };

  describe.each([
    [
      "fails",
      answerWith("console.error('no key');process.exitCode=3"),
      "failed with exit 3: no key\n",
    ],
    [
      "runs out of time",
      answerWith("setInterval(()=>{},1000)", 300),
      "did not finish within 0.3 s.\n",
    ],
  ])("when the command that answers a question %s", (_how, flags, reason) => {
    const says = `worker event delivered, but answering it failed: Worker control answer command ${reason}`;

    it("says so and does not report success", async () => {
      const hosted = await run(askAndEnd, ...flags);
      expect(delivered).toEqual(["which one?", "the final answer"]);
      expectIncomplete(hosted, says);
    }, 30_000);

    it("does the same with a local mailbox", async () => {
      const local = await runLocal(askAndEnd, ...flags);
      expect(local.stored).toEqual(["which one?", "the final answer"]);
      expectIncomplete(local, says);
    }, 30_000);
  });

  describe("when the command prints its answer and ends with 0 once its time is up", () => {
    const flags = [
      "--worker-control-answer-timeout-ms",
      "500",
      "--worker-control-answer-command",
      "/bin/sh",
      "--worker-control-answer-arg",
      "-c",
      "--worker-control-answer-arg",
      "trap 'exit 0' TERM; echo yes; sleep 30 & wait",
      "--json",
    ];

    it.skipIf(process.platform === "win32")(
      "delivers the answer",
      async () => {
        const { code, err } = await run(askAndEnd, ...flags);
        expect(delivered).toEqual(["which one?", "yes", "the final answer"]);
        expect(err).toBe("");
        expect(code).toBe(0);
      },
      30_000,
    );

    it.skipIf(process.platform === "win32")(
      "does the same with a local mailbox",
      async () => {
        const { code, err, stored } = await runLocal(askAndEnd, ...flags);
        expect(stored).toEqual(["which one?", "yes", "the final answer"]);
        expect(err).toBe("");
        expect(code).toBe(0);
      },
      30_000,
    );
  });

  it("does not stop an answer command at once when its time limit is longer than a timer can be", async () => {
    const code = "setTimeout(()=>console.log('this one'),300)";
    const result = await run(askAndEnd, ...answerWith(code, 99_999_999_999));
    expect(delivered).toEqual(["which one?", "this one", "the final answer"]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
  }, 30_000);

  it("goes on with the next delivery of the server after a failed answer and ends with exit code 1", async () => {
    const mailbox = await queueMore("work-2", "work-3");
    const flags = answerWith("process.exitCode=3");
    const { code, out, err } = await run(askAndEnd, ...flags, "--max-deliveries", "3");
    expect(code).toBe(1);
    const { results, stoppedReason } = JSON.parse(out);
    expect(stoppedReason).toBe("max-deliveries");
    expect(
      results.map((result: Record<string, unknown>) => result.workerAnswersIncomplete),
    ).toEqual([1, 1, 1]);
    for (const id of ["slow-server-work", "work-2", "work-3"]) {
      expect((await mailbox.getDelivery(id))?.status).toBe("acknowledged");
      expect(err).toContain(`of delivery ${id} was not completely answered`);
    }
  }, 30_000);

  describe.each(["server", "local mailbox"])(
    "with --watch and a %s that refuses events",
    (where) => {
      const watch = ["--watch", "--poll-ms", "10", "--max-idle-polls", "1"];
      const ids = ["slow-server-work", "work-2", "work-3"];
      const progress = `process.stdout.write('OMEGA_TURN {"kind":"progress","content":"working"}\\n');`;

      async function watchAll(script: string, ...flags: string[]) {
        if (where === "server") failDelivery = () => 503;
        else refuseLocally("progress");
        const mailbox = await queueMore("work-2", "work-3");
        const start = where === "server" ? run : runLocal;
        const { code, out } = await start(script, ...watch, ...flags, "--json");
        const { processed, stoppedReason } = JSON.parse(out);
        const statuses = await Promise.all(
          ids.map(async (id) => (await mailbox.getDelivery(id))?.status),
        );
        return { code, processed, stoppedReason, statuses };
      }

      it("stops after a worker that failed and leaves the other work queued", async () => {
        expect(await watchAll(`${progress}process.exitCode=3`)).toEqual({
          code: 1,
          processed: 1,
          stoppedReason: "failure",
          statuses: ["failed", "queued", "queued"],
        });
      }, 30_000);

      it("runs all work when the workers succeed", async () => {
        expect(await watchAll(progress)).toEqual({
          code: 1,
          processed: 3,
          stoppedReason: "max-idle-polls",
          statuses: ["acknowledged", "acknowledged", "acknowledged"],
        });
      }, 30_000);

      it("runs all work after a worker that failed with --continue-on-failure", async () => {
        expect(
          await watchAll(`${progress}process.exitCode=3`, "--continue-on-failure"),
        ).toMatchObject({ code: 1, processed: 3 });
      }, 30_000);
    },
  );

  it("keeps watching when an answer is incomplete after the server refused an earlier event", async () => {
    failDelivery = (count) => (count === 2 ? 503 : undefined); // the final answer of the first work
    await queueMore("work-2", "work-3");
    const flags = [...answerWith("process.exitCode=3"), "--watch", "--max-idle-polls", "1"];
    const { code, out } = await run(askAndEnd, ...flags, "--poll-ms", "10");
    const { processed, results, stoppedReason } = JSON.parse(out);
    expect(results[0]).toMatchObject({ workerEventsUndelivered: 1 });
    expect({ code, processed, stoppedReason }).toEqual({
      code: 1,
      processed: 3,
      stoppedReason: "max-idle-polls",
    });
  }, 30_000);

  it("stops when the server went silent over an answer, and leaves the next delivery queued", async () => {
    limit.settleMs = 600;
    hostedAnswers = true;
    const mailbox = await queueMore("work-2");
    replyAfterMs = (pathname) =>
      pathname.includes("/hosted-answer/") ? Number.POSITIVE_INFINITY : 0;
    const { code, out } = await run(askOnly, ...pollForAnswer, "--max-deliveries", "2");
    expect(code).toBe(1);
    expect(JSON.parse(out).stoppedReason).toBe("failure");
    expect((await mailbox.getDelivery("work-2"))?.status).toBe("queued");
  }, 30_000);

  it("stops at an event the server refused, and leaves the next delivery queued", async () => {
    const mailbox = await queueMore("work-2");
    failDelivery = (nth) => (nth === 2 ? 503 : undefined);
    const { code, out } = await run(worker(0, 0), "--json", "--max-deliveries", "2");
    expect(code).toBe(1);
    expect(JSON.parse(out).stoppedReason).toBe("failure");
    expect((await mailbox.getDelivery("work-2"))?.status).toBe("queued");
  }, 30_000);

  it("reports success when the worker gets an answer from the server and the server is told so", async () => {
    hostedAnswers = true;
    const { code, err } = await run(askOnly, ...pollForAnswer);
    expect(err).toBe("");
    expect(code).toBe(0);
  }, 30_000);

  it.each([503, "drop"] as const)(
    "does not report success when the server refuses to hear that the worker has its answer: %s",
    async (failure) => {
      hostedAnswers = true;
      failAnswerAck = failure;
      expectIncomplete(
        await run(askOnly, ...pollForAnswer),
        "worker event delivered, but answering it failed: the worker has the answer, but acknowledging it on the server failed: ",
      );
    },
    30_000,
  );

  it("does not report success when the server goes silent on that, also after the worker's last event", async () => {
    limit.settleMs = 600;
    hostedAnswers = true;
    replyAfterMs = (pathname) =>
      pathname.includes("/hosted-answer/") ? Number.POSITIVE_INFINITY : 0;
    expectIncomplete(
      await run(askOnly, ...pollForAnswer),
      "worker event delivered, but getting an answer to it had not finished after 0.6 s",
    );
  }, 30_000);

  it("says when the claim runs out while an answer command without a time limit runs", async () => {
    limit.settleMs = 600;
    const flags = answerWith("setTimeout(()=>console.log('this one'),2_000)", 0);
    const says = "is still running after 0.6 s and has no time limit (its timeout is 0). ";
    const hosted = await run(askAndEnd, ...flags);
    expect(delivered).toEqual(["which one?", "this one", "the final answer"]);
    expect(hosted.err.split(says)).toHaveLength(2);
    const { claimExpiresAt } = JSON.parse(hosted.out).results[0].delivery;
    expect(Date.parse(claimExpiresAt)).toBeGreaterThan(Date.now());
    expect(hosted.err).toContain(
      `The claim on delivery slow-server-work runs out at ${claimExpiresAt}; after that another worker may run the same work. `,
    );
    expect(hosted.code).toBe(0);
  }, 30_000);

  it("says the same with a local mailbox", async () => {
    limit.settleMs = 600;
    const flags = answerWith("setTimeout(()=>console.log('this one'),2_000)", 0);
    const { code, out, err, stored } = await runLocal(askAndEnd, ...flags, "--lease-ms", "90000");
    expect(stored).toEqual(["which one?", "this one", "the final answer"]);
    const { claimedAt, claimExpiresAt } = JSON.parse(out).results[0].delivery;
    expect(Date.parse(claimExpiresAt) - Date.parse(claimedAt)).toBe(90_000);
    expect(err).toContain(
      `The claim on delivery slow-server-work runs out at ${claimExpiresAt}; after that another worker may run the same work. `,
    );
    expect(code).toBe(0);
  }, 30_000);

  it("cuts a very long reason on stderr and keeps it whole in the output", async () => {
    const { code, out, err } = await run(
      askOnly,
      ...answerWith("console.error('E'.repeat(5_000));process.exitCode=3"),
    );
    expect(code).toBe(1);
    const [{ reason }] = JSON.parse(out).results[0].workerEventParseErrors;
    expect(reason).toContain("E".repeat(5_000));
    expect(err).toContain(`exit code 1. ${reason.slice(0, 1_000)}...\n`);
  }, 30_000);

  it("prints no control sequences of the answer command, but keeps its lines", async () => {
    const { err } = await run(
      askOnly,
      ...answerWith(
        "console.error('\\x1b[2J\\x1b]0;title\\x07no key\\nset one');process.exitCode=3",
      ),
    );
    expect(err).toContain("failed with exit 3: no key\nset one\n");
    expect(err).not.toMatch(/[\x07\x1b]/u);
  }, 30_000);

  it("adds what was not confirmed to a summary given with --ack-summary", async () => {
    failDelivery = (nth) => (nth === 2 ? 503 : undefined);
    await run(worker(0, 0), "--ack-summary", "Checked by hand");
    expect(ack).toMatchObject({
      summary: "Checked by hand. 1 worker event was not confirmed as delivered.",
    });
  }, 30_000);

  it("adds it with a local mailbox too", async () => {
    refuseLocally("result");
    const { summary } = await runLocal(worker(0, 0), "--ack-summary", "Checked by hand.");
    expect(summary).toBe("Checked by hand. 1 worker event was not confirmed as delivered.");
  }, 30_000);

  it("leaves a summary given with --ack-summary alone when everything was confirmed", async () => {
    await run(worker(0, 0), "--ack-summary", "Checked by hand");
    expect(ack).toMatchObject({ summary: "Checked by hand" });
  }, 30_000);

  it("names the answer first when the server went silent on it, not the event that waited behind it", async () => {
    limit.settleMs = 600;
    let posted = 0;
    replyAfterMs = (pathname) =>
      pathname.endsWith("/deliveries") && (posted += 1) === 2 ? Number.POSITIVE_INFINITY : 0;
    const { code, err } = await run(askAndEnd, ...answerAfter(0));
    expect(code).toBe(1);
    expect(err).toContain(
      "omega delegated-work mailbox-run: answer to the worker on line 1 was not confirmed as delivered. worker event delivered, but the answer to it is not confirmed: no answer for 0.6 s\n",
    );
    expect(err).toContain(
      "omega delegated-work mailbox-run: worker event on line 2 was not confirmed as delivered. worker event not sent: the one before it had no answer for 0.6 s\n",
    );
  }, 30_000);

  it("gives up on a silent server, names what was not confirmed and does not report success", async () => {
    limit.settleMs = 600;
    replyAfterMs = slowEvents(Number.POSITIVE_INFINITY);
    const { code, out, err } = await run(worker(0, 0), "--json");
    expect(code).toBe(1);
    expect(delivered).toEqual([]);
    const result = JSON.parse(out).results[0];
    expect(result).toMatchObject({ workerEvents: 2, workerEventsUndelivered: 2 });
    expect(result.workerEventParseErrors.map((error: { reason: string }) => error.reason)).toEqual([
      "worker event not confirmed: no answer for 0.6 s, so it may or may not have arrived",
      "worker event not sent: the one before it had no answer for 0.6 s",
    ]);
    expect(err).toContain(
      "omega delegated-work mailbox-run: worker event on line 1 was not confirmed as delivered. worker event not confirmed",
    );
    expect(err).toContain(
      "omega delegated-work mailbox-run: worker event on line 3 was not confirmed as delivered. worker event not sent",
    );
    expect(err).toContain(`kept in subagent session ${result.subagentSession.id}`);
    expect(ack).toMatchObject({
      status: "handled",
      summary: expect.stringContaining("2 worker events were not confirmed as delivered."),
    });
  }, 30_000);

  it("ends when the server stops answering altogether, instead of waiting for each request", async () => {
    limit.settleMs = 600;
    let dead = false;
    replyAfterMs = (pathname) => {
      dead ||= pathname.endsWith("/deliveries");
      return dead ? Number.POSITIVE_INFINITY : 0;
    };
    const failure = await run(worker(0, 0), "--json").then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(failure?.message).toBe("The Omega server did not answer within 0.6 s.");
  }, 15_000);
});

function reply(response: ServerResponse, body: Record<string, unknown>): void {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
}
