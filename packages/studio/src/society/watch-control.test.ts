import { describe, expect, it, vi } from "vitest";
import {
  runSocietyTree,
  type Charter,
  type SocietyTreeResult,
  type SocietyTreeStreamEvent,
} from "@omega/core";
import { STUDIO_SOCIETY_PROTOCOL } from "@omega/studio-protocol";
import { controlStudioSociety, StudioSocietyWatch } from "./watch.js";

vi.mock("@omega/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/core")>()),
  runSocietyTree: vi.fn(),
}));

const mockedRunSocietyTree = vi.mocked(runSocietyTree);

describe("Studio society control frames", () => {
  it("writes agent.control through the same studio-society/1 event frame as other stream events", async () => {
    const control: SocietyTreeStreamEvent = {
      protocol: "omega-society-tree-event/v0",
      runId: "tree-run",
      sequence: 0,
      timestamp: "2026-12-20T00:00:00.000Z",
      kind: "agent.control",
      nodeId: "member-1",
      metadata: {
        action: "paused",
        actor: "user:operator",
        taskId: "task-1",
        scope: "member",
        reason: "inspect",
      },
    };
    mockedRunSocietyTree.mockImplementation(
      async (_charter, _candidates, _policy, options = {}) => {
        options.journal?.append(control);
        return {
          rootResult: { succeeded: true, terminationReason: "succeeded" },
        } as unknown as SocietyTreeResult;
      },
    );

    const frames = [] as Array<Record<string, unknown>>;
    const watch = new StudioSocietyWatch({
      prefix: "unit",
      emit: (frame) => frames.push(frame as unknown as Record<string, unknown>),
    });
    await watch.run(
      {
        goal: "Control",
        successCriteria: ["done"],
        budget: { steps: 1, depthRemaining: 0 },
        authorityScope: [],
      } satisfies Charter,
      [],
    );

    expect(frames).toContainEqual(
      expect.objectContaining({
        protocol: STUDIO_SOCIETY_PROTOCOL,
        type: "event",
        kind: "agent.control",
        runId: "tree-run",
        sequence: 0,
        metadata: control.metadata,
      }),
    );
  });

  it("answers not_running for a member verb on an id that is not a task of the run's tree", async () => {
    const answers: unknown[] = [];
    mockedRunSocietyTree.mockImplementation(async () => {
      // The run is registered, but no member task of its tree has the id: nothing may claim delivery.
      for (const action of ["pause", "resume", "stop"] as const) {
        answers.push(
          (
            await controlStudioSociety({
              runId: "studio-run",
              scope: "member",
              taskId: "other-run:member-task:1",
              action,
            })
          ).status,
        );
      }
      return {
        rootResult: { succeeded: true, terminationReason: "succeeded" },
      } as unknown as SocietyTreeResult;
    });
    const watch = new StudioSocietyWatch({
      prefix: "unit",
      runId: "studio-run",
      emit: () => undefined,
    });
    await watch.run(
      {
        goal: "Control",
        successCriteria: ["done"],
        budget: { steps: 1, depthRemaining: 0 },
        authorityScope: [],
      } satisfies Charter,
      [],
    );
    expect(answers).toEqual(["not_running", "not_running", "not_running"]);
  });
});
