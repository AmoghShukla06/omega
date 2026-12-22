// @vitest-environment jsdom
// (JOURNEY-STUDIO step 5): "Compare checkpoints across runs" from a fork's turn opens on another run, the run it
// came from, never on the fork against itself; a link that names one run twice still opens as it was given.
import type { StudioCheckpointState, StudioRunView } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({
  connection: { call: vi.fn() },
  epoch: 1,
  gate: { kind: "ready" },
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const lineage = {
  relation: "fork",
  parentRunId: "run-p",
  parentCheckpointId: "p2",
  parentStep: 2,
  rootRunId: "run-p",
  editedNodeIds: ["check"],
  inheritedNodeIds: ["input"],
  reason: null,
  createdAt: "2026-11-29T04:59:00Z",
};
// Stateless Order router runs (no chat), newest first as the server lists them.
const runs = [
  {
    id: "run-f",
    entryId: "order-router",
    threadId: null,
    status: "succeeded",
    createdAt: "2026-11-29T04:59:00Z",
  },
  {
    id: "run-p",
    entryId: "order-router",
    threadId: null,
    status: "succeeded",
    createdAt: "2026-11-29T04:58:00Z",
  },
];
const views: Record<string, StudioRunView> = {
  "run-f": { ...runs[0], steps: [], checkpoints: [], lineage } as unknown as StudioRunView,
  "run-p": { ...runs[1], steps: [], checkpoints: [] } as unknown as StudioRunView,
};
const saved = (runId: string, id: string, superstep: number): StudioCheckpointState => ({
  runId,
  threadId: null,
  checkpoint: {
    id,
    superstep,
    createdAt: `2026-11-29T04:5${runId === "run-p" ? 8 : 9}:1${superstep}Z`,
    state: { step: id },
    phase: "after_superstep",
    completedNodeIds: [],
    scheduledNodeIds: [],
    nextNodeIds: [],
    matchedEdgeIds: [],
  },
});
const checkpoints: Record<string, StudioCheckpointState[]> = {
  "run-p": [saved("run-p", "p1", 0), saved("run-p", "p2", 1), saved("run-p", "p3", 2)],
  "run-f": [saved("run-f", "f1", 0), saved("run-f", "f2", 1), saved("run-f", "f3", 2)],
};

let host: HTMLDivElement, root: Root;
const select = (id: string) => host.querySelector<HTMLSelectElement>(`[data-testid="${id}"]`)!;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (
    this: HTMLElement,
  ) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  const api = {
    getRun: async (runId: string) => views[runId],
    checkpoint: async (runId: string, id: string) =>
      checkpoints[runId]!.find((item) => item.checkpoint.id === id)!,
    checkpoints: async (runId: string) => ({ items: [...(checkpoints[runId] ?? [])].reverse() }),
    listRuns: async () => ({ runs, nextOffset: null }),
    listThreads: async () => ({ threads: [] }),
    send: async () => undefined,
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) =>
    read(api),
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(hash: string) {
  window.history.replaceState(null, "", hash);
  await act(async () =>
    root.render(
      <checkpointCompareDrawer.Drawer
        close={() => undefined}
        entryId="order-router"
        runId="run-f"
        threadId={undefined}
        run={undefined}
        focus={undefined}
      />,
    ),
  );
  for (let i = 0; i < 3; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

it("opens a fork's comparison on the run it came from, not on the fork itself", async () => {
  await open("#/e/order-router?run=run-f");
  expect(select("compare-left-run").value).toBe("run-f");
  expect(select("compare-left-checkpoint").value).toBe("f3");
  expect(select("compare-right-run").value).toBe("run-p");
  expect(select("compare-right-checkpoint").value).toBe("p3");
  expect(window.location.hash).toBe("#/e/order-router?run=run-f&cmp=run-f%2Cf3%2Crun-p%2Cp3");
});

it("still opens a link that names the same run twice as it was given", async () => {
  await open("#/e/order-router?run=run-f&cmp=run-f%2Cf3%2Crun-f%2Cf2");
  expect(select("compare-left-run").value).toBe("run-f");
  expect(select("compare-left-checkpoint").value).toBe("f3");
  expect(select("compare-right-run").value).toBe("run-f");
  expect(select("compare-right-checkpoint").value).toBe("f2");
});
