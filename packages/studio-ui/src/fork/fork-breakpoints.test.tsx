// @vitest-environment jsdom
// UI regression tests for previewLines and fork/rerun callers forward saved breakpoints.
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { StudioForkPlan, StudioForkRequest } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BreakpointsProvider, type BreakpointsValue } from "../breakpoints/Breakpoints.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import type { StudioConnection } from "../connection/connection.js";
import { previewLines } from "./fork-words.js";
import { RerunFromStep } from "./RerunFromStep.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const basePlan: StudioForkPlan = {
  kind: "replay",
  runId: "run_1",
  checkpointId: "cp_1",
  step: 2,
  editedNodeIds: [],
  inheritedNodeIds: ["draft"],
  reroute: { removedEdgeIds: [], addedEdgeIds: [] },
  frontier: ["reply"],
  wasFrontier: ["reply"],
  willRun: ["reply", "final"],
  nowUnreachable: [],
  inheritedDecisions: [],
  droppedDecisions: [],
  drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false },
  notRewound: ["sandbox files"]
};

describe("Studio UI saved breakpoints on fork & replay", () => {
  it("previewLines surfaces Pauses before and Pauses after lines when the plan has breakpoints", () => {
    const lines = previewLines({ ...basePlan, breakpoints: { before: ["reply"], after: ["final"] } }, (id) => id === "reply" ? "Reply" : id);
    const before = lines.find((line) => line.id === "pause-before");
    const after = lines.find((line) => line.id === "pause-after");
    expect(before?.pieces.map((p) => p.text).join("")).toBe("Pauses before: Reply");
    expect(after?.pieces.map((p) => p.text).join("")).toBe("Pauses after: final");
  });

  it("RerunFromStep sends saved breakpoints from BreakpointsProvider to previewFork and fork", async () => {
    const seenPreview: StudioForkRequest[] = [];
    const seenFork: StudioForkRequest[] = [];
    const api = {
      previewFork: vi.fn(async (_runId: string, req: StudioForkRequest) => {
        seenPreview.push(req);
        return { plan: { ...basePlan, breakpoints: req.breakpoints } };
      }),
      fork: vi.fn(async (_runId: string, req: StudioForkRequest) => {
        seenFork.push(req);
        return { run: { id: "run_2", threadId: "thread_1" }, plan: basePlan };
      })
    };
    const connection = {
      info: { capabilities: ["fork"], project: { name: "demo", found: [], skipped: [] } },
      gate: { kind: "ready" as const },
      epoch: 1,
      offer: undefined,
      offerRefused: undefined,
      subscribe: () => () => undefined,
      subscribeOffer: () => () => undefined,
      probe: async () => undefined,
      networkBack: () => undefined,
      networkGone: () => undefined,
      call: <T,>(fn: (client: typeof api) => Promise<T>) => fn(api)
    } as unknown as StudioConnection;
    const bpValue = {
      set: { before: ["reply"], after: [] },
      rules: { onGraph: () => true, refusal: () => undefined },
      toggle: () => undefined,
      sendable: () => ({ before: ["reply"] })
    } as unknown as BreakpointsValue;
    const run = {
      runId: "run_1",
      status: "succeeded",
      checkpoints: [{ id: "cp_1", phase: "after_superstep", superstep: 1, nextNodeIds: ["reply"], state: {} }],
      view: { steps: [{ nodeId: "reply", superstep: 2, status: "succeeded" }] }
    } as never;

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
    await act(async () => {
      root.render(
        <ConnectionProvider connection={connection}>
          <BreakpointsProvider value={bpValue}>
            <RerunFromStep run={run} nodeId="reply" index={0} extra={{}} ready version="v1" nameOf={(id) => id} openRun={() => undefined} primary />
          </BreakpointsProvider>
        </ConnectionProvider>
      );
    });
    expect(seenPreview).toHaveLength(1);
    expect(seenPreview[0]!.breakpoints).toEqual({ before: ["reply"] });
    expect(host.textContent).toContain("Pauses before: reply");

    const confirm = host.querySelector<HTMLButtonElement>('[data-testid="rerun-confirm"]')!;
    await act(async () => { confirm.click(); });
    expect(seenFork).toHaveLength(1);
    expect(seenFork[0]!.breakpoints).toEqual({ before: ["reply"] });
  });
});
