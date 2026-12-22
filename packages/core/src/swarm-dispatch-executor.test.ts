import { describe, expect, it } from "vitest";
import type { SocietyWorkerExecutorContext } from "./society-runtime.js";
import {
  createSwarmDispatchExecutor,
  createSwarmHubDispatchClient,
  type SwarmDispatchExecutorInput,
  type SwarmDispatchHubClient,
  type SwarmDispatchRequest,
  type SwarmHubPort,
  type SwarmHubResult,
} from "./swarm-dispatch-executor.js";

function contextFor(
  id: string,
  extra: Partial<SocietyWorkerExecutorContext> = {},
): SocietyWorkerExecutorContext {
  return {
    subtask: { id, role: "implement", successCriterion: "done", dependsOn: [] },
    meshInbox: "",
    dependencyHandoffs: [],
    dependencyContext: "",
    recalledMemory: "",
    adoptedCapabilities: "",
    ...extra,
  };
}

function inputFor(
  subtaskId: string,
  extra: Partial<SwarmDispatchExecutorInput> = {},
): SwarmDispatchExecutorInput {
  return {
    societyId: "society",
    nodeId: "node",
    subtaskId,
    objective: `do ${subtaskId}`,
    assignee: "worker",
    meshInbox: "",
    context: contextFor(subtaskId),
    ...extra,
  };
}

/** A hub that answers every item at once. */
function instantHub(requests: SwarmDispatchRequest[]): SwarmDispatchHubClient {
  return {
    enqueue: (request) => void requests.push(request),
    waitForResult: async (request) => ({ artifact: `artifact of ${request.idempotencyKey}` }),
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("createSwarmDispatchExecutor", () => {
  it("enqueues a society.subtask under the swarm/node/subtask key with role labels and JSON-only input", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const execute = createSwarmDispatchExecutor(instantHub(requests), { swarmId: "swarm-1" });
    const input = inputFor("task-7", {
      context: contextFor("task-7", { askMember: async (memberId) => ({ memberId, reply: "hi" }) }),
      signal: new AbortController().signal,
    });

    await expect(execute(input)).resolves.toBe("artifact of swarm-1/node/task-7");
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toMatchObject({
      kind: "society.subtask",
      swarmId: "swarm-1",
      nodeId: "node",
      subtaskId: "task-7",
      idempotencyKey: "swarm-1/node/task-7",
      requires: { role: "implement" },
      maxAttempts: 3,
    });
    expect(request!.payload).toMatchObject({
      objective: "do task-7",
      subtask: { id: "task-7", role: "implement" },
      relay: { ask: true, delegate: false },
    });
    // No closure or signal reaches the hub: the payload survives a JSON round trip unchanged.
    expect(JSON.parse(JSON.stringify(request!.payload))).toEqual(request!.payload);
  });

  it("dispatches each key exactly once, even when the runtime calls it again", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const execute = createSwarmDispatchExecutor(instantHub(requests), { swarmId: "s" });
    const results = await Promise.all([
      execute(inputFor("a")),
      execute(inputFor("a")),
      execute(inputFor("b")),
    ]);
    await execute(inputFor("a"));

    expect(results).toEqual([
      "artifact of s/node/a",
      "artifact of s/node/a",
      "artifact of s/node/b",
    ]);
    expect(requests.map((request) => request.idempotencyKey)).toEqual(["s/node/a", "s/node/b"]);
  });

  it("gives a fix round, a peer-review round and each debater its own key", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const execute = createSwarmDispatchExecutor(instantHub(requests), { swarmId: "s" });
    await execute(inputFor("a"));
    await execute(inputFor("a", { context: contextFor("a", { fixRound: { reason: "failed" } }) }));
    await execute(
      inputFor("a", {
        context: contextFor("a", { peerReview: { round: 1, peerId: "p", draft: "d", reply: "r" } }),
      }),
    );
    const debate = { round: 1, rounds: 2, debaters: ["x", "y"], peerAnswers: [] };
    await execute(inputFor("a", { assignee: "x", context: contextFor("a", { debate }) }));
    await execute(inputFor("a", { assignee: "y", context: contextFor("a", { debate }) }));

    expect(requests.map((request) => request.subtaskId)).toEqual([
      "a",
      "a~fix",
      "a~review-1",
      "a~debate-1~x",
      "a~debate-1~y",
    ]);
  });

  it("queues work above the remote width instead of throwing", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const release: (() => void)[] = [];
    const client: SwarmDispatchHubClient = {
      enqueue: (request) => void requests.push(request),
      waitForResult: () =>
        new Promise((resolve) => release.push(() => resolve({ artifact: "done" }))),
    };
    const execute = createSwarmDispatchExecutor(client, { maxInFlight: 2 });
    const all = ["a", "b", "c", "d"].map((id) => execute(inputFor(id)));
    await tick();
    expect(requests).toHaveLength(2);

    release.shift()!();
    await tick();
    expect(requests).toHaveLength(3);
    while (release.length > 0) {
      release.shift()!();
      await tick();
    }
    await expect(Promise.all(all)).resolves.toEqual(["done", "done", "done", "done"]);
    expect(requests).toHaveLength(4);
  });

  it("holds a width above the hard maximum at 10,000 rather than refusing it", () => {
    expect(() =>
      createSwarmDispatchExecutor(instantHub([]), { maxInFlight: 50_000 }),
    ).not.toThrow();
  });

  it("lets a failed key run again", async () => {
    let calls = 0;
    const client: SwarmDispatchHubClient = {
      enqueue: () => undefined,
      waitForResult: async () => {
        calls += 1;
        if (calls === 1) throw new Error("The swarm subtask failed: member gave up.");
        return "second try";
      },
    };
    const execute = createSwarmDispatchExecutor(client);
    await expect(execute(inputFor("a"))).rejects.toThrow("member gave up");
    await expect(execute(inputFor("a"))).resolves.toBe("second try");
  });
});

/** A hub with the real dedupe and result-stream shape: one item per key, terminal results in sequence. */
function fakeHub() {
  const items = new Map<string, { payload: unknown; state: string; result?: SwarmHubResult }>();
  const enqueued: string[] = [];
  let sequence = 0;
  const port: SwarmHubPort = {
    enqueue: (input) => {
      const key = `${input.swarmId}/${input.nodeId}/${input.subtaskId}`;
      enqueued.push(key);
      const existing = items.get(key);
      if (existing !== undefined) return { deduped: true, item: { state: existing.state } };
      items.set(key, { payload: input.payload, state: "queued" });
      return { deduped: false, item: { state: "queued" } };
    },
    results: (_swarmId, after = -1) =>
      [...items.values()]
        .flatMap((item) => (item.result === undefined ? [] : [item.result]))
        .filter((result) => result.sequence > after)
        .sort((a, b) => a.sequence - b.sequence),
  };
  const settle = (key: string, status: SwarmHubResult["status"], artifact?: string): void => {
    const item = items.get(key)!;
    item.state = status;
    item.result = {
      sequence: sequence++,
      taskId: key,
      status,
      ...(artifact === undefined ? { error: "member said no" } : { result: { artifact } }),
    };
  };
  return { port, items, enqueued, settle };
}

describe("createSwarmHubDispatchClient", () => {
  it("awaits each member's result on the hub result stream", async () => {
    const hub = fakeHub();
    const client = createSwarmHubDispatchClient(hub.port, { pollMs: 1 });
    const execute = createSwarmDispatchExecutor(client, { swarmId: "s" });
    const a = execute(inputFor("a"));
    const b = execute(inputFor("b"));
    await tick();
    hub.settle("s/node/b", "done", "B");
    hub.settle("s/node/a", "done", "A");

    await expect(Promise.all([a, b])).resolves.toEqual(["A", "B"]);
    expect(hub.enqueued).toEqual(["s/node/a", "s/node/b"]);
  });

  it("rejects when the hub reports the item failed for good", async () => {
    const hub = fakeHub();
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      {
        swarmId: "s",
      },
    );
    const a = execute(inputFor("a"));
    await tick();
    hub.settle("s/node/a", "failed");
    await expect(a).rejects.toThrow("The swarm subtask failed: member said no.");
  });

  it("stops waiting when the member is stopped", async () => {
    const hub = fakeHub();
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      {
        swarmId: "s",
      },
    );
    const stop = new AbortController();
    const a = execute(inputFor("a", { signal: stop.signal }));
    await tick();
    stop.abort(new Error("stopped by the user"));
    await expect(a).rejects.toThrow("stopped by the user");
  });

  it("finds a result that settled before this client read the stream", async () => {
    const hub = fakeHub();
    hub.port.enqueue({
      swarmId: "s",
      nodeId: "node",
      subtaskId: "a",
      kind: "society.subtask",
      payload: {},
    });
    hub.settle("s/node/a", "done", "from an earlier run");
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      {
        swarmId: "s",
      },
    );
    await expect(execute(inputFor("a"))).resolves.toBe("from an earlier run");
  });

  it("relays a remote member's ask and delegation to the planner's runtime while the subtask runs", async () => {
    const hub = fakeHub();
    const client = createSwarmHubDispatchClient(hub.port, { pollMs: 1 });
    const asked: string[] = [];
    const execute = createSwarmDispatchExecutor(client, { swarmId: "s" });
    const a = execute(
      inputFor("a", {
        context: contextFor("a", {
          askMember: async (memberId, question) => (
            asked.push(`ask ${memberId}: ${question}`), { memberId, reply: "42" }
          ),
          delegateToMember: async (memberId, question) => (
            asked.push(`delegate ${memberId}: ${question}`), { memberId, reply: "ok" }
          ),
        }),
      }),
    );
    await tick();

    await expect(
      client.relay("s/node/a", { kind: "ask", memberId: "critic", question: "why?" }),
    ).resolves.toEqual({
      memberId: "critic",
      reply: "42",
    });
    await expect(
      client.relay("s/node/a", { kind: "delegate", memberId: "tester", question: "test it" }),
    ).resolves.toEqual({
      memberId: "tester",
      reply: "ok",
    });
    hub.settle("s/node/a", "done", "A");
    await expect(a).resolves.toBe("A");
    expect(asked).toEqual(["ask critic: why?", "delegate tester: test it"]);
    await expect(
      client.relay("s/node/a", { kind: "ask", memberId: "critic", question: "late" }),
    ).rejects.toThrow("No running swarm subtask has this key.");
  });
});
