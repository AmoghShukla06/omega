import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createSocietyTreeControl,
  runSocietyTree,
  type Charter,
  type SocietyRemoteControlRequest,
} from "./society-tree.js";
import { swarmControlPath } from "./swarm-control-client.js";

const candidates = [{ id: "researcher", name: "Researcher", capabilities: "research inspect" }];
const charter: Charter = {
  goal: "Exercise remote member controls",
  successCriteria: ["The member finishes"],
  budget: { steps: 3, depthRemaining: 0 },
  authorityScope: ["inspect"],
};
const plan = createMockDecompositionProvider([
  {
    id: "first",
    objective: "Inspect the first part",
    role: "researcher",
    dependsOn: [],
    successCriterion: "First part is inspected",
  },
]);
const taskId = "remote-run:member-task:1";

describe("society tree control with a remote hub", () => {
  it("sends the TUI and Studio member verbs to the hub as well as gating the local tree", async () => {
    const sent: SocietyRemoteControlRequest[] = [];
    const control = createSocietyTreeControl({
      actor: "user:ada",
      remote: {
        control: async (request) => {
          sent.push(request);
          return request.action === "steer" ? "queued" : "delivered";
        },
      },
    });
    let markStarted!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const finished = new Promise<string>((resolve) => {
      finish = () => resolve("first complete");
    });
    const pending = runSocietyTree(
      charter,
      candidates,
      { societyId: "remote-run" },
      {
        runId: "remote-run",
        control,
        maxWallClockMs: 30_000,
        runtimeOptions: {
          roleSource: "fixed",
          decompositionProvider: plan,
          workerExecutor: async () => {
            markStarted();
            return finished;
          },
        },
      },
    );
    await started;

    expect(control.pause(taskId, "look first")).toBe(true);
    expect(control.resume(taskId)).toBe(true);
    await expect(control.steer(taskId, "check the tests")).resolves.toEqual({
      status: "queued",
      runId: taskId,
    });
    await expect(control.retry(taskId)).resolves.toBe("delivered");
    control.hold("review");
    control.release();
    await expect(control.retry("remote-run:member-task:9")).resolves.toBe("not_running");
    finish();
    const result = await pending;

    expect(sent).toEqual([
      {
        scope: "member",
        action: "pause",
        memberId: "first",
        nodeId: expect.any(String),
        reason: "look first",
      },
      { scope: "member", action: "resume", memberId: "first", nodeId: expect.any(String) },
      {
        scope: "member",
        action: "steer",
        memberId: "first",
        nodeId: expect.any(String),
        note: "check the tests",
      },
      { scope: "member", action: "retry", memberId: "first", nodeId: expect.any(String) },
      { scope: "swarm", action: "hold", reason: "review" },
      { scope: "swarm", action: "release" },
    ]);
    expect(
      result.events.some(
        (event) => event.kind === "agent.control" && event.metadata?.["action"] === "steered",
      ),
    ).toBe(true);
  });

  it("stops the work on the hub when the whole tree is stopped", async () => {
    const sent: SocietyRemoteControlRequest[] = [];
    const control = createSocietyTreeControl({
      remote: { control: async (request) => (sent.push(request), "delivered") },
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pending = runSocietyTree(
      charter,
      candidates,
      { societyId: "remote-run" },
      {
        runId: "remote-run",
        control,
        maxWallClockMs: 30_000,
        runtimeOptions: {
          roleSource: "fixed",
          decompositionProvider: plan,
          workerExecutor: ({ signal }) =>
            new Promise((_resolve, reject) => {
              markStarted();
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
        },
      },
    );
    pending.catch(() => undefined);
    await started;
    control.stopAll("wrong plan");
    await pending.catch(() => undefined);
    expect(sent).toEqual([{ scope: "swarm", action: "stop", reason: "wrong plan" }]);
  });

  it("answers not_running for retry on a local society and for a hub that refuses", async () => {
    await expect(createSocietyTreeControl().retry("any-task")).resolves.toBe("not_running");
    const control = createSocietyTreeControl({
      remote: {
        control: async () => {
          throw new Error("HTTP 401");
        },
      },
    });
    await expect(control.steer("not-a-task", "note")).resolves.toMatchObject({
      status: "not_running",
    });
  });

  it("names each hub route by verb and scope", () => {
    expect(swarmControlPath("alpha", { scope: "member", action: "stop", memberId: "a/b" })).toBe(
      "/swarm/v1/swarms/alpha/members/a%2Fb/stop",
    );
    expect(swarmControlPath("alpha", { scope: "swarm", action: "hold" })).toBe(
      "/swarm/v1/swarms/alpha/hold",
    );
    expect(() => swarmControlPath("alpha", { scope: "member", action: "pause" })).toThrow(
      /memberId/u,
    );
  });
});
