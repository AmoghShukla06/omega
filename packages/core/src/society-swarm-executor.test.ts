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
});
