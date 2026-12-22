import { describe, expect, it } from "vitest";
import { executeBridgeRun } from "./events.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "@omega/core";

describe("bridge fork frontier pauseAtStart", () => {
  function forkAtFrontier(studioFork: "replay" | "state-edit-continue") {
    let clientCalled = false;
    const workflow: AgentWorkflow = {
      id: "bridge-wf",
      name: "Bridge WF",
      entryNodeIds: ["a"],
      outputNodeId: "c",
      metadata: {
        bridgeFramework: "langgraph",
        bridgeGraph: { nodes: [{ id: "a" }, { id: "b" }, { id: "c" }] },
      },
      nodes: [
        { id: "a", kind: "input" },
        { id: "b", kind: "agent", config: { agentId: "agent" } },
        { id: "c", kind: "output" },
      ],
      edges: [
        { id: "e1", source: "a", target: "b" },
        { id: "e2", source: "b", target: "c" },
      ],
    };
    const sourceCheckpoint: AgentWorkflowCheckpoint = {
      id: "cp-source",
      phase: "after_superstep",
      superstep: 1,
      createdAt: "2026-12-13T00:00:00.000Z",
      completedNodeIds: ["a", "b"],
      scheduledNodeIds: [],
      matchedEdgeIds: [],
      nextNodeIds: ["c"],
      state: {
        input: "hello",
        bridge: {
          entryId: "lg-entry",
          state: "native",
          studioFork,
          ...(studioFork === "replay" ? {} : { studioForkEdit: { values: { count: 2 } } }),
          sdkCheckpoint: { threadId: "t-1", checkpointNs: "", checkpointId: "lg-cp-1" },
        },
      },
    };
    const events: Array<{ kind: string; output?: unknown }> = [];
    const run = executeBridgeRun(
      {
        entry: {
          id: "lg-entry",
          framework: "langgraph",
          checkpointIdentity: "sdk-v1",
          checkpointReplay: "idle-root-sdk-v1",
          stateEditContinue: "idle-root-sdk-v1",
          breakpoints: "per-run-v1",
          state: "native",
          graph: {
            nodes: [
              { id: "a", kind: "agent" },
              { id: "b", kind: "agent" },
              { id: "c", kind: "agent" },
            ],
            edges: [
              { source: "a", target: "b" },
              { source: "b", target: "c" },
            ],
          },
        },
        client: {
          run() {
            clientCalled = true;
            throw new Error("bridge process must not execute past a before-frontier breakpoint");
          },
          cancel: async () => {},
        },
        threads: {
          assertActive: () => {},
          read: () => undefined,
          write: () => {
            throw new Error("should not write thread");
          },
        },
        hidden: new Set(),
        lastLine: () => "",
      } as never,
      workflow,
      "hello",
      {
        sessionId: "t-1",
        breakpoints: { before: ["c"] },
        onEvent: (ev) => {
          events.push({ kind: ev.kind, output: ev.output });
        },
      },
      {
        checkpoint: sourceCheckpoint,
        previousSteps: [],
        previousCheckpoints: [sourceCheckpoint],
        pauseAtStart: true,
      },
    );
    return { run, events, clientCalled: () => clientCalled };
  }

  it("pauses before the frontier node without invoking the bridge process", async () => {
    const { run, events, clientCalled } = forkAtFrontier("replay");
    const output = await run;
    expect(clientCalled()).toBe(false);
    expect(output.status).toBe("waiting");
    expect(output.output).toMatchObject({
      waiting: {
        kind: "breakpoint",
        before: ["c"],
        nextNodeIds: ["c"],
      },
    });
    expect(events.some((e) => e.kind === "workflow.waiting")).toBe(true);
  });

  it("refuses a start pause on an edited fork, as before, instead of writing a checkpoint Continue would refuse", async () => {
    const { run, events, clientCalled } = forkAtFrontier("state-edit-continue");
    await expect(run).rejects.toMatchObject({ code: "checkpoint_not_forkable", status: 409 });
    expect(clientCalled()).toBe(false);
    expect(events).toEqual([]);
  });
});
