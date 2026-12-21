import { describe, expect, it } from "vitest";
import {
  createSwarmDispatchExecutor,
  type SwarmDispatchHubClient,
  type SwarmDispatchRequest,
} from "./society-swarm-executor.js";

describe("createSwarmDispatchExecutor", () => {
  it("uses the swarm/node/subtask idempotency key and returns the hub artifact", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const client: SwarmDispatchHubClient = {
      enqueue: async (request) => {
        requests.push(request);
      },
      waitForResult: async () => ({ artifact: "remote result" }),
    };
    const execute = createSwarmDispatchExecutor(client, { swarmId: "swarm-1" });

    await expect(
      execute({
        societyId: "society-ignored",
        nodeId: "node-2",
        subtaskId: "task-7",
        objective: "do the remote work",
        assignee: "worker-1",
        meshInbox: "",
        context: { role: "worker" },
      }),
    ).resolves.toBe("remote result");
    expect(requests[0]).toMatchObject({
      swarmId: "swarm-1",
      nodeId: "node-2",
      subtaskId: "task-7",
      idempotencyKey: "swarm-1/node-2/task-7",
    });
  });

  it("reports a hub failure without changing the stable work key", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const failures: Array<{ readonly idempotencyKey: string; readonly error: string }> = [];
    const client: SwarmDispatchHubClient = {
      enqueue: async (request) => {
        requests.push(request);
      },
      waitForResult: async () => {
        throw new Error("worker_lost");
      },
      fail: async (request) => {
        failures.push(request);
      },
    };
    const execute = createSwarmDispatchExecutor(client);

    await expect(
      execute({
        societyId: "swarm-2",
        subtaskId: "task-1",
        objective: "run it",
        assignee: "worker-1",
        meshInbox: "",
        context: {},
      }),
    ).rejects.toThrow("worker_lost");
    expect(requests[0]!.idempotencyKey).toBe("swarm-2/swarm-2/task-1");
    expect(failures).toEqual([
      expect.objectContaining({ idempotencyKey: "swarm-2/swarm-2/task-1", error: "worker_lost" }),
    ]);
  });

  it("deduplicates concurrent calls and includes the subtask kind and role requirement labels", async () => {
    const requests: SwarmDispatchRequest[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client: SwarmDispatchHubClient = {
      enqueue: async (request) => {
        requests.push(request);
      },
      waitForResult: async () => {
        await released;
        return { artifact: "one artifact" };
      },
    };
    const execute = createSwarmDispatchExecutor(client, { swarmId: "swarm-1", maxInFlight: 1 });
    const input = {
      societyId: "society",
      nodeId: "node",
      subtaskId: "task",
      objective: "do it",
      assignee: "worker",
      meshInbox: "",
      context: {
        subtask: { id: "task", role: "implement", successCriterion: "done", dependsOn: [] },
        meshInbox: "",
        dependencyHandoffs: [],
        dependencyContext: "",
        recalledMemory: "",
        adoptedCapabilities: "",
        requires: ["gpu", "implement"],
      },
    } as Parameters<typeof execute>[0];
    const first = execute(input);
    const second = execute(input);
    await Promise.resolve();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "society.subtask",
      idempotencyKey: "swarm-1/node/task",
    });
    expect(requests[0]?.requires).toEqual(["gpu", "implement"]);
    expect(requests[0]?.labels).toEqual({ requires: "gpu,implement" });
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["one artifact", "one artifact"]);
  });

  it("queues remote work above the admission width instead of throwing", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const releases: Array<() => void> = [];
    const client: SwarmDispatchHubClient = {
      enqueue: async (request) => {
        requests.push(request);
      },
      waitForResult: async () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ artifact: "done" }));
        }),
    };
    const execute = createSwarmDispatchExecutor(client, { maxInFlight: 2 });
    const all = ["a", "b", "c"].map((subtaskId) =>
      execute({
        societyId: "swarm",
        subtaskId,
        objective: subtaskId,
        assignee: "worker",
        meshInbox: "",
        context: {
          subtask: { id: subtaskId, role: "implement", successCriterion: "done", dependsOn: [] },
          meshInbox: "",
          dependencyHandoffs: [],
          dependencyContext: "",
          recalledMemory: "",
          adoptedCapabilities: "",
        },
      }),
    );
    await Promise.resolve();
    expect(requests).toHaveLength(2);
    releases.splice(0, 2).forEach((release) => release());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requests).toHaveLength(3);
    releases.splice(0).forEach((release) => release());
    await Promise.all(all);
  });
});
