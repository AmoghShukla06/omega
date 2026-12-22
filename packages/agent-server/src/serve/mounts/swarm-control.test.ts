import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createSwarmHubControl, type JsonObject } from "@omega/core";
import { SocietyBoardModel, type SocietyBoardEvent } from "@omega/studio-protocol";
import { swarmReceiptHash } from "./swarm-control.js";
import { createSwarmMount, type SwarmHub, type SwarmLease, type SwarmSteerNote } from "./swarm.js";
import type { ServeMount, ServeMountContext } from "./types.js";

const NOTE = "check the failing assertion first";
/** The hub names a member by its idempotency key: swarm, node, subtask. */
const key = (subtaskId: string, nodeId = "squad-a"): string => `alpha/${nodeId}/${subtaskId}`;

interface Caller {
  readonly bearer?: string;
  readonly principal?: ServeMountContext["principal"];
}

const OPERATOR: Caller = { principal: { kind: "token" } };
const WORKER: Caller = { bearer: "swarm-token" };

/** One request through the mount, as `omega serve` hands it over. */
async function call(
  mount: ServeMount,
  method: string,
  pathname: string,
  body: JsonObject = {},
  caller: Caller = OPERATOR,
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    headers: {
      host: "127.0.0.1",
      ...(caller.bearer === undefined ? {} : { authorization: `Bearer ${caller.bearer}` }),
      "x-omega-actor": "someone-else",
    },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as ServeMountContext["req"];
  let answer: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
  await mount.handle({
    method,
    pathname,
    studioPage: false,
    req,
    res: { headersSent: false, once: () => undefined } as unknown as ServeMountContext["res"],
    cors: {},
    tokenAccepted: true,
    principal: caller.principal,
    upstream: { host: "127.0.0.1", port: 1, token: "test" },
    authorize: async () => undefined,
    authorizeAction: async () => undefined,
    draining: () => false,
    health: () => ({ status: 200, body: {} as never }),
    sendJson: (status, value) => {
      answer = { status, body: value as Record<string, unknown> };
    },
    sendError: (status, code, message) => {
      answer = { status, body: { error: { code, message } } };
    },
  } as ServeMountContext);
  return answer;
}

function swarm(shardCount = 1): {
  readonly hub: SwarmHub;
  readonly mount: ServeMount;
  readonly close: () => void;
  readonly enqueue: (
    subtaskId: string,
    extra?: { readonly nodeId?: string; readonly labels?: Record<string, string> },
  ) => string;
} {
  const created = createSwarmMount({
    ownerId: "hub-a",
    shardCount,
    operatorToken: "serve-token",
    approvers: ["ada"],
  });
  created.hub.createSwarm("alpha", "swarm-token");
  return {
    ...created,
    enqueue: (subtaskId, extra = {}) =>
      created.hub.enqueue({
        swarmId: "alpha",
        nodeId: extra.nodeId ?? "squad-a",
        subtaskId,
        kind: "society.subtask",
        payload: { objective: `do ${subtaskId}` },
        ...(extra.labels === undefined ? {} : { labels: extra.labels }),
      }).item.idempotencyKey,
  };
}

const lease = (hub: SwarmHub, labels?: Record<string, string>): Promise<SwarmLease | undefined> =>
  hub.lease({ swarmId: "alpha", workerId: "worker-a", waitMs: 0, ...(labels ? { labels } : {}) });

const beat = (mount: ServeMount, held: SwarmLease, ack?: readonly number[]) =>
  call(
    mount,
    "POST",
    "/swarm/v1/heartbeat",
    {
      swarmId: "alpha",
      workerId: "worker-a",
      leases: [
        {
          leaseId: held.leaseId,
          fence: held.fence,
          ...(ack === undefined ? {} : { ack: [...ack] }),
        },
      ],
    },
    WORKER,
  );

describe("swarm hub member controls", () => {
  it("pausing a remote member holds its next task while its siblings still lease", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a");
    const first = await lease(hub);
    expect(first?.item.subtaskId).toBe("member-a");
    // The member's lease is lost to infra; its next task waits in the queue.
    hub.fail({
      swarmId: "alpha",
      leaseId: first!.leaseId,
      fence: first!.fence,
      error: "worker_lost",
      retryable: true,
      retryInMs: 0,
    });
    const paused = await call(mount, "POST", "/swarm/v1/swarms/alpha/members/member-a/pause");
    expect(paused).toMatchObject({
      status: 200,
      body: { status: "delivered", members: [key("member-a")] },
    });
    enqueue("member-b");
    expect((await lease(hub))?.item.subtaskId).toBe("member-b");
    expect(await lease(hub)).toBeUndefined();

    await call(mount, "POST", "/swarm/v1/swarms/alpha/members/member-a/resume");
    expect((await lease(hub))?.item.subtaskId).toBe("member-a");
    close();
  });

  it("stop revokes the lease, so the worker aborts on its first heartbeat after it", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a");
    const held = (await lease(hub))!;
    const worker = new AbortController();
    const heartbeat = async (): Promise<void> => {
      const answer = (await beat(mount, held)).body as { readonly lostLeases?: readonly string[] };
      if (answer.lostLeases?.includes(held.leaseId)) worker.abort("lease revoked");
    };

    await heartbeat();
    expect(worker.signal.aborted).toBe(false);
    const stopped = await call(mount, "POST", "/swarm/v1/swarms/alpha/members/member-a/stop", {
      reason: "over budget",
    });
    expect(stopped.body).toMatchObject({ status: "delivered", members: [key("member-a")] });
    await heartbeat();
    expect(worker.signal.aborted).toBe(true);

    // The revoked lease can no longer settle, and the member is not handed out again.
    expect(() => hub.renew({ swarmId: "alpha", leaseId: held.leaseId, fence: held.fence })).toThrow(
      /Unknown swarm lease/u,
    );
    expect(() =>
      hub.complete({ swarmId: "alpha", leaseId: held.leaseId, fence: held.fence }),
    ).toThrow(/Unknown swarm lease/u);
    expect(await lease(hub)).toBeUndefined();
    expect(hub.results("alpha")).toMatchObject([
      { status: "failed", error: "stopped_by_operator" },
    ]);
    close();
  });

  it("stops a queued member before any worker takes it", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a");
    const stopped = await call(mount, "POST", "/swarm/v1/swarms/alpha/members/member-a/stop");
    expect(stopped.body).toMatchObject({ status: "delivered" });
    expect(await lease(hub)).toBeUndefined();
    expect(hub.results("alpha")).toMatchObject([{ status: "failed" }]);
    close();
  });

  it("a steer note reaches a running member's next input and a queued member's lease, until the worker acks it", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a");
    enqueue("member-b");
    const running = (await lease(hub))!;
    const steered = await call(mount, "POST", "/swarm/v1/swarms/alpha/members/member-a/steer", {
      note: NOTE,
    });
    expect(steered.body).toMatchObject({ status: "queued", members: [key("member-a")] });
    expect(JSON.stringify(steered.body)).not.toContain(NOTE);

    // The worker folds what its heartbeat hands over into the member's next model input.
    const handed = (await beat(mount, running)).body as {
      readonly steer?: Record<string, readonly SwarmSteerNote[]>;
    };
    const notes = handed.steer?.[running.leaseId] ?? [];
    expect(notes).toMatchObject([{ note: NOTE, from: "operator" }]);
    // An answer lost on the way is no loss: the note comes again until the worker says it has it.
    expect((await beat(mount, running)).body).toMatchObject({ steer: handed.steer });
    expect((await beat(mount, running, [notes[0]!.id])).body).toEqual({ renewed: 1, lost: 0 });

    await call(mount, "POST", "/swarm/v1/swarms/alpha/members/member-b/steer", { note: NOTE });
    expect((await lease(hub))?.item.steerNotes).toMatchObject([{ note: NOTE }]);
    close();
  });

  it("retry re-enqueues the member under its same idempotency key on its own shard", async () => {
    const { hub, mount, close, enqueue } = swarm(4);
    const keys = ["n1", "n2", "n3", "n4"].map((nodeId) => enqueue(`member-${nodeId}`, { nodeId }));
    const held = (await lease(hub))!;
    await call(mount, "POST", `/swarm/v1/swarms/alpha/members/${held.item.subtaskId}/stop`);
    const retried = await call(
      mount,
      "POST",
      `/swarm/v1/swarms/alpha/members/${held.item.subtaskId}/retry`,
    );
    expect(retried.body).toMatchObject({ status: "delivered" });

    const leased: SwarmLease[] = [];
    for (let next = await lease(hub); next !== undefined; next = await lease(hub))
      leased.push(next);
    const again = leased.find((item) => item.item.subtaskId === held.item.subtaskId)!;
    expect(again.item.idempotencyKey).toBe(held.item.idempotencyKey);
    expect(again.item.id).not.toBe(held.item.id);
    expect(again.shard).toBe(held.shard);
    expect(leased.map((item) => item.item.idempotencyKey).sort()).toEqual([...keys].sort());
    expect(
      hub.complete({ swarmId: "alpha", leaseId: again.leaseId, fence: again.fence }).state,
    ).toBe("done");
    close();
  });

  it("reassign moves a running member to another worker pool under the same key", async () => {
    const { hub, mount, close, enqueue } = swarm();
    const key = enqueue("member-a", { labels: { pool: "cpu" } });
    const held = (await lease(hub, { pool: "cpu" }))!;
    const moved = await call(mount, "POST", "/swarm/v1/swarms/alpha/members/member-a/reassign", {
      labels: { pool: "gpu" },
    });
    expect(moved.body).toMatchObject({ status: "delivered" });
    expect((await beat(mount, held)).body).toMatchObject({ lost: 1, lostLeases: [held.leaseId] });
    expect(await lease(hub, { pool: "cpu" })).toBeUndefined();
    const onGpu = await lease(hub, { pool: "gpu" });
    expect(onGpu?.item).toMatchObject({ idempotencyKey: key, labels: { pool: "gpu" } });
    close();
  });

  it("pauses and stops a whole squad, and holds and releases the swarm", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a", { labels: { squad: "red" } });
    enqueue("member-b", { labels: { squad: "red" } });
    enqueue("member-c", { labels: { squad: "blue" } });
    const paused = await call(mount, "POST", "/swarm/v1/swarms/alpha/squads/red/pause");
    expect(paused.body).toMatchObject({
      status: "delivered",
      members: [key("member-a"), key("member-b")],
    });
    const held = await call(mount, "POST", "/swarm/v1/swarms/alpha/hold");
    expect(held.body).toMatchObject({ scope: "swarm", status: "delivered" });
    expect(await lease(hub)).toBeUndefined();
    await call(mount, "POST", "/swarm/v1/swarms/alpha/release");
    expect((await lease(hub))?.item.subtaskId).toBe("member-c");
    await call(mount, "POST", "/swarm/v1/swarms/alpha/squads/red/stop");
    await call(mount, "POST", "/swarm/v1/swarms/alpha/squads/red/resume");
    expect(await lease(hub)).toBeUndefined();
    expect(hub.results("alpha").filter((result) => result.status === "failed")).toHaveLength(2);
    close();
  });

  it("every action appears on the board and in a hash-chained receipt that never holds the steer text", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a", { labels: { squad: "red" } });
    enqueue("member-b", { labels: { squad: "red" } });
    const verbs: readonly [string, JsonObject?][] = [
      ["members/member-a/pause"],
      ["members/member-a/resume"],
      ["members/member-a/steer", { note: NOTE }],
      ["members/member-a/stop"],
      ["members/member-a/retry"],
      ["members/member-a/reassign", { labels: { pool: "gpu" } }],
      ["squads/red/pause"],
      ["hold"],
      ["release"],
    ];
    // The board already holds the hub's task events: control events continue the swarm's one sequence.
    const board = new SocietyBoardModel({ lineCap: 50 });
    const delegated = ["member-a", "member-b"].map((memberId) =>
      hub.createEvent({
        swarmId: "alpha",
        kind: "agent.task.delegated",
        nodeId: "squad-a",
        metadata: {
          memberId: `squad-a/${memberId}`,
          taskId: key(memberId),
          objective: `do ${memberId}`,
        },
      }),
    );
    for (const event of delegated) board.apply(event as unknown as SocietyBoardEvent);
    for (const [path, body] of verbs)
      expect((await call(mount, "POST", `/swarm/v1/swarms/alpha/${path}`, body)).status).toBe(200);

    const events = hub.controlEvents("alpha");
    const sequences = [...delegated, ...events].map((event) => event.sequence);
    expect(new Set([...delegated, ...events].map((event) => event.runId))).toEqual(
      new Set(["swarm:alpha"]),
    );
    expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b));
    expect(events.map((event) => event.metadata?.verb)).toEqual([
      "pause",
      "resume",
      "steer",
      "stop",
      "retry",
      "reassign",
      "pause",
      "pause",
      "hold",
      "release",
    ]);
    for (const event of events) board.apply(event as unknown as SocietyBoardEvent);
    const memberA = board.members.get("squad-a/member-a")!;
    expect(memberA.lines.filter((line) => line.kind === "control")).toHaveLength(7);
    expect(memberA.steerId).toBe(events[2]!.metadata?.steerId);
    expect(board.members.get("squad-a/member-b")?.status).toBe("paused");
    expect(memberA.task).toBe("do member-a");

    const receipts = (await call(mount, "GET", "/swarm/v1/swarms/alpha/receipts")).body
      .receipts as ReturnType<SwarmHub["receipts"]>;
    expect(receipts.map((receipt) => receipt.action)).toEqual(
      verbs.map(([path]) => path.split("/").at(-1)),
    );
    receipts.forEach((receipt, index) => {
      const { hash, ...body } = receipt;
      expect(hash).toBe(swarmReceiptHash(body));
      expect(receipt.previousHash).toBe(index === 0 ? null : receipts[index - 1]!.hash);
      expect(receipt.actor).toBe("operator");
    });
    expect(receipts[2]).toMatchObject({
      noteLength: NOTE.length,
      noteSha256: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    });
    expect(JSON.stringify({ events, receipts })).not.toContain(NOTE);
    close();
  });

  it("reassign and retry of a running member keep its one item, and the hub reports no failure", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a");
    for (const [verb, body] of [
      ["retry", {}],
      ["reassign", { labels: { pool: "gpu" } }],
    ] as const) {
      const held = (await lease(hub, { pool: "gpu" }))!;
      await call(mount, "POST", `/swarm/v1/swarms/alpha/members/member-a/${verb}`, body);
      expect(hub.results("alpha")).toEqual([]);
      expect((await beat(mount, held)).body).toMatchObject({ lostLeases: [held.leaseId] });
    }
    const moved = (await lease(hub, { pool: "gpu" }))!;
    expect(moved.item).toMatchObject({ attempts: 0, labels: { pool: "gpu" } });
    hub.complete({ swarmId: "alpha", leaseId: moved.leaseId, fence: moved.fence });
    expect(hub.results("alpha")).toMatchObject([{ status: "done" }]);
    close();
  });

  it("stopping the swarm ends every queued and running member and refuses new work until release", async () => {
    const { hub, mount, close, enqueue } = swarm(4);
    enqueue("running", { nodeId: "n1" });
    const held = (await lease(hub))!;
    enqueue("queued", { nodeId: "n2" });
    const stopped = await call(mount, "POST", "/swarm/v1/swarms/alpha/stop");
    expect(stopped.body).toMatchObject({ scope: "swarm", status: "delivered" });
    expect([...(stopped.body.members as string[])].sort()).toEqual([
      key("running", "n1"),
      key("queued", "n2"),
    ]);
    expect((await beat(mount, held)).body).toMatchObject({ lostLeases: [held.leaseId] });
    expect(await lease(hub)).toBeUndefined();
    expect(hub.results("alpha").map((result) => result.error)).toEqual([
      "stopped_by_operator",
      "stopped_by_operator",
    ]);
    expect(hub.queryMembers("alpha").members.map((member) => member.status)).toEqual([
      "stopped",
      "stopped",
    ]);
    expect(() => enqueue("late")).toThrow(/stopped/u);
    await call(mount, "POST", "/swarm/v1/swarms/alpha/release");
    enqueue("late");
    expect((await lease(hub))?.item.subtaskId).toBe("late");
    close();
  });

  it("stops a member whose lease ran out before any sweep, with a receipt", async () => {
    let now = 1_000;
    const { hub, mount, close } = createSwarmMount({
      operatorToken: "serve-token",
      now: () => now,
    });
    hub.createSwarm("alpha", "swarm-token");
    hub.enqueue({ swarmId: "alpha", nodeId: "n", subtaskId: "m", kind: "k", payload: {} });
    await lease(hub);
    now += 40_000;
    hub.createSwarm("alpha", "swarm-token");
    const stopped = await call(mount, "POST", "/swarm/v1/swarms/alpha/members/m/stop");
    expect(stopped).toMatchObject({ status: 200, body: { status: "delivered" } });
    expect(hub.receipts("alpha")).toHaveLength(1);
    expect(hub.results("alpha")).toMatchObject([{ status: "failed" }]);
    close();
  });

  it("refuses to steer a member whose worker said it cannot take a note", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a");
    await hub.lease({ swarmId: "alpha", workerId: "coder", waitMs: 0, steerable: false });
    expect(
      await call(mount, "POST", "/swarm/v1/swarms/alpha/members/member-a/steer", { note: NOTE }),
    ).toMatchObject({ status: 409, body: { error: { code: "steer_unsupported" } } });
    expect(hub.receipts("alpha")).toEqual([]);
    close();
  });

  it("names one member when two nodes share its subtask id", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("first", { nodeId: "n1" });
    enqueue("first", { nodeId: "n2" });
    const bare = await call(mount, "POST", "/swarm/v1/swarms/alpha/members/first/stop");
    expect(bare).toMatchObject({ status: 409, body: { error: { code: "ambiguous_member" } } });
    const stopped = await call(mount, "POST", "/swarm/v1/swarms/alpha/members/first/stop", {
      nodeId: "n1",
    });
    expect(stopped.body).toMatchObject({ status: "delivered", members: [key("first", "n1")] });
    await call(mount, "POST", "/swarm/v1/swarms/alpha/members/first/steer", {
      nodeId: "n2",
      note: NOTE,
    });
    const next = await lease(hub);
    expect(next?.item).toMatchObject({ nodeId: "n2", steerNotes: [{ note: NOTE }] });
    expect(await lease(hub)).toBeUndefined();
    expect(hub.results("alpha")).toMatchObject([{ taskId: key("first", "n1"), status: "failed" }]);
    close();
  });

  it("takes control only from the operator or a named approver, and names the actor from the credential", async () => {
    const { mount, close, enqueue } = swarm();
    enqueue("member-a");
    const path = "/swarm/v1/swarms/alpha/members/member-a/pause";
    expect((await call(mount, "POST", path, {}, WORKER)).status).toBe(401);
    expect(
      (await call(mount, "POST", path, {}, { principal: { kind: "user", id: "mallory" } })).status,
    ).toBe(403);
    expect((await call(mount, "GET", "/swarm/v1/swarms/alpha/receipts", {}, WORKER)).status).toBe(
      401,
    );
    const approved = await call(
      mount,
      "POST",
      path,
      { actor: "operator" },
      {
        principal: { kind: "user", id: "ada" },
      },
    );
    expect(approved.body).toMatchObject({ status: "delivered", receipt: { actor: "ada" } });
    close();
  });

  it("the HTTP client sends each verb to its hub route with the operator credential only", async () => {
    const { hub, mount, close, enqueue } = swarm();
    enqueue("member-a");
    const held = (await lease(hub))!;
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      const authorization = (init.headers as Record<string, string>).authorization ?? "";
      const answer = await call(
        mount,
        String(init.method),
        url.pathname,
        JSON.parse(String(init.body)),
        {
          bearer: authorization.slice("Bearer ".length),
        },
      );
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    }) as unknown as typeof fetch;
    const client = (token: string) =>
      createSwarmHubControl({
        serverUrl: "http://127.0.0.1:4111",
        swarmId: "alpha",
        token,
        fetchImpl,
      });

    await expect(
      client("swarm-token").control({ scope: "member", action: "stop", memberId: "member-a" }),
    ).rejects.toThrow(/HTTP 401/u);
    await expect(
      client("serve-token").control({
        scope: "member",
        action: "steer",
        memberId: "member-a",
        note: NOTE,
      }),
    ).resolves.toBe("queued");
    await expect(client("serve-token").control({ scope: "swarm", action: "hold" })).resolves.toBe(
      "delivered",
    );
    expect((await beat(mount, held)).body).toMatchObject({
      renewed: 1,
      lost: 0,
      steer: { [held.leaseId]: [{ note: NOTE }] },
    });
    expect(hub.receipts("alpha").map((receipt) => receipt.action)).toEqual(["steer", "hold"]);
    close();
  });
});
