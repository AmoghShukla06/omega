import {
  createSwarmDispatchExecutor,
  createSwarmHubDispatchClient,
  type SocietyWorkerExecutorContext,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createSwarmHub, type SwarmHub, type SwarmLease } from "./swarm.js";

const hubs: SwarmHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
});

function context(
  id: string,
  role: string,
  extra: Partial<SocietyWorkerExecutorContext> = {},
): SocietyWorkerExecutorContext {
  return {
    subtask: { id, role, successCriterion: "done", dependsOn: [] },
    meshInbox: "",
    dependencyHandoffs: [],
    dependencyContext: "",
    recalledMemory: "",
    adoptedCapabilities: "",
    ...extra,
  };
}

async function leaseNext(
  hub: SwarmHub,
  swarmId: string,
  labels?: Record<string, string>,
): Promise<SwarmLease> {
  for (;;) {
    const lease = await hub.lease({
      swarmId,
      workerId: "worker-1",
      waitMs: 20,
      ...(labels === undefined ? {} : { labels }),
    });
    if (lease !== undefined) return lease;
  }
}

describe("remote society members on the swarm hub", () => {
  it("runs each subtask once per idempotency key and returns its result to the society", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const client = createSwarmHubDispatchClient(hub, { pollMs: 5 });
    const execute = createSwarmDispatchExecutor(client, { swarmId: "swarm-a" });
    const run = (subtaskId: string) =>
      execute({
        societyId: "society",
        nodeId: "root",
        subtaskId,
        objective: `objective ${subtaskId}`,
        assignee: "member",
        meshInbox: "",
        context: context(subtaskId, "implement", {
          askMember: async (memberId, question) => ({ memberId, reply: `answer to ${question}` }),
        }),
      });
    const runs = [run("a"), run("b"), run("a"), run("c")];

    const worked: string[] = [];
    while (worked.length < 3) {
      const lease = await leaseNext(hub, "swarm-a", { role: "implement" });
      expect(lease.item.kind).toBe("society.subtask");
      expect(lease.item.maxAttempts).toBe(3);
      const asked =
        lease.item.subtaskId === "b"
          ? await client.relay(lease.item.idempotencyKey, {
              kind: "ask",
              memberId: "critic",
              question: "why",
            })
          : undefined;
      hub.complete({
        swarmId: "swarm-a",
        leaseId: lease.leaseId,
        fence: lease.fence,
        result: {
          artifact: `${String(lease.item.payload.objective)}${asked === undefined ? "" : ` / ${asked.reply}`}`,
        },
      });
      worked.push(lease.item.idempotencyKey);
    }

    await expect(Promise.all(runs)).resolves.toEqual([
      "objective a",
      "objective b / answer to why",
      "objective a",
      "objective c",
    ]);
    expect(worked.sort()).toEqual(["swarm-a/root/a", "swarm-a/root/b", "swarm-a/root/c"]);
    expect(hub.results("swarm-a").map((result) => result.status)).toEqual(["done", "done", "done"]);
    expect(
      await hub.lease({ swarmId: "swarm-a", workerId: "worker-1", waitMs: 0 }),
    ).toBeUndefined();
  });

  it("retries a lost worker's subtask and still settles the member once", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(hub, { pollMs: 5 }), {
      swarmId: "swarm-b",
    });
    const result = execute({
      societyId: "society",
      subtaskId: "a",
      objective: "objective a",
      assignee: "member",
      meshInbox: "",
      context: context("a", "review"),
    });

    expect(
      await hub.lease({
        swarmId: "swarm-b",
        workerId: "worker-1",
        waitMs: 50,
        labels: { role: "implement" },
      }),
    ).toBeUndefined();
    const first = await leaseNext(hub, "swarm-b", { role: "review" });
    hub.fail({
      swarmId: "swarm-b",
      leaseId: first.leaseId,
      fence: first.fence,
      error: "worker_lost",
      retryable: true,
    });
    const second = await leaseNext(hub, "swarm-b");
    expect(second.item.idempotencyKey).toBe(first.item.idempotencyKey);
    expect(second.item.attempts).toBe(1);
    hub.complete({
      swarmId: "swarm-b",
      leaseId: second.leaseId,
      fence: second.fence,
      result: { artifact: "second worker" },
    });

    await expect(result).resolves.toBe("second worker");
  });

  it("does not retry a failure the member declared", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(hub, { pollMs: 5 }), {
      swarmId: "swarm-c",
    });
    const result = execute({
      societyId: "society",
      subtaskId: "a",
      objective: "objective a",
      assignee: "member",
      meshInbox: "",
      context: context("a", "review"),
    });
    const lease = await leaseNext(hub, "swarm-c");
    hub.fail({
      swarmId: "swarm-c",
      leaseId: lease.leaseId,
      fence: lease.fence,
      error: "the member could not finish",
      retryable: true,
    });

    await expect(result).rejects.toThrow("The swarm subtask failed: the member could not finish.");
    expect(
      await hub.lease({ swarmId: "swarm-c", workerId: "worker-1", waitMs: 0 }),
    ).toBeUndefined();
  });
});
