// @vitest-environment jsdom
// JOURNEY-STUDIO step 7, path A: History, the finished run's Finished point. The run (Input, Support, Output)
// ended at step 3, so its end can't be edited or forked; the point says why in a notice (role=status, the fork
// refusal's notice box) with the step before it one click away, as Edit output and fork at the last step does (path B):
// Edit Support at step 2, which opens that edit (the fork takeover at step 2, on the map). Where no output of that step
// can be edited (a Wait's answer), the link replays from it instead. A busy thread says only that it is busy.
// Real drawer on jsdom; the connection and the conversation are stubbed with the server's answers.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  StudioCheckpointState,
  StudioGraphDocument,
  StudioHistoryPage,
  StudioRunView,
} from "@omega/studio-protocol/client";
import { parseRoute } from "../router/routes.js";
import type { RunModel } from "../run/run-model.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const h = vi.hoisted(() => {
  const state = {
    api: {} as Record<string, unknown>,
    status: "succeeded",
    gate: {
      writable: false,
      loading: false,
      lastRunId: "run_1",
      idle: true,
      bridge: false,
      channels: [],
    },
  };
  return Object.assign(state, {
    value: {
      connection: { call: (work: (api: unknown) => unknown) => work(state.api) },
      epoch: 1,
      gate: { kind: "ready" },
    },
  });
});
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => h.value,
  useLive: () => true,
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({
    project: {
      threads: {
        "thread-one": {
          lastRunId: "run_1",
          lastRunStatus: h.status,
          runs: [{ id: "run_1", status: h.status }],
        },
      },
      runs: {},
    },
  }),
}));
vi.mock("../run-options/EditStateDrawer.js", async (original) => ({
  ...(await original<typeof import("../run-options/EditStateDrawer.js")>()),
  useStateEditGate: () => h.gate,
}));

const graph = {
  nodes: [
    { id: "input", kind: "input", label: "Input" },
    { id: "support", kind: "agent", label: "Support" },
    { id: "final", kind: "output", label: "Output" },
  ],
  edges: [],
} as unknown as StudioGraphDocument;
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const cp = (
  id: string,
  phase: string,
  superstep: number,
  completed: string[],
  next: string[],
  minute: number,
) => ({
  id,
  phase,
  superstep,
  createdAt: at(minute),
  completedNodeIds: completed,
  scheduledNodeIds: next,
  matchedEdgeIds: [],
  nextNodeIds: next,
  state: { nodes: Object.fromEntries(completed.map((node) => [node, { content: node }])) },
});
const checkpoints = [
  cp("c0", "after_superstep", 0, ["input"], ["support"], 1),
  cp("c1", "after_superstep", 1, ["input", "support"], ["final"], 2),
  cp("c2", "after_superstep", 2, ["input", "support", "final"], [], 3),
  cp("c3", "finished", 2, ["input", "support", "final"], [], 4),
];
const viewWith = (supportKind: string) =>
  ({
    id: "run_1",
    status: "succeeded",
    threadId: "thread-one",
    entryId: "desk",
    steps: [
      {
        nodeId: "input",
        kind: "input",
        status: "succeeded",
        superstep: 0,
        output: { content: "input" },
      },
      {
        nodeId: "support",
        kind: supportKind,
        status: "succeeded",
        superstep: 1,
        output: { content: "support" },
      },
      {
        nodeId: "final",
        kind: "output",
        status: "succeeded",
        superstep: 2,
        output: { content: "final" },
      },
    ],
    checkpoints,
  }) as unknown as StudioRunView;
const page: StudioHistoryPage = {
  order: "newest_first",
  before: null,
  items: [...checkpoints].reverse().map(
    (checkpoint) =>
      ({
        runId: "run_1",
        threadId: "thread-one",
        checkpoint,
      }) as unknown as StudioCheckpointState,
  ),
};

let root: Root | undefined,
  container: HTMLElement | undefined,
  closed = 0;
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
  h.status = "succeeded";
  h.api = {
    threadHistory: async () => page,
    getRun: async () => viewWith("agent"),
    getThread: async () => ({ id: "thread-one", runs: [] }),
    entryGraph: async () => graph,
  };
  window.location.hash = "#/e/desk?run=run_1";
  closed = 0;
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
});

async function settle() {
  for (let pass = 0; pass < 10; pass++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}
async function open(run: StudioRunView | undefined) {
  root = createRoot(container!);
  const model =
    run === undefined
      ? undefined
      : { runId: "run_1", status: "succeeded", nodes: {}, checkpoints: run.checkpoints, view: run };
  act(() =>
    root!.render(
      <ThreadHistoryDrawer
        close={() => {
          closed += 1;
        }}
        entryId="desk"
        runId="run_1"
        run={model as unknown as RunModel}
        threadId="thread-one"
        focus={undefined}
        graph={graph}
      />,
    ),
  );
  await settle();
}
/** The Finished point, opened to its details. */
async function finishedPoint(): Promise<HTMLDetailsElement> {
  const cards = [
    ...container!.querySelectorAll<HTMLDetailsElement>('[data-testid="thread-history-checkpoint"]'),
  ];
  const finished = cards.find((card) =>
    card.querySelector("summary")?.textContent?.startsWith("Finished"),
  );
  expect(finished, "the run's Finished point").toBeDefined();
  await act(async () => {
    finished!.open = true;
    finished!.dispatchEvent(new Event("toggle"));
  });
  await settle();
  return finished!;
}

describe("JOURNEY-STUDIO step 7, path A: History's Finished point links the step before it, in a notice", () => {
  for (const shown of [true, false]) {
    it(`says why in a notice and links Edit Support at step 2, which opens that edit (${shown ? "the map's run" : "a run read for it"})`, async () => {
      await open(shown ? viewWith("agent") : undefined);
      const point = await finishedPoint();
      const reason = point.querySelector<HTMLElement>('[data-testid="thread-history-edit-reason"]');
      expect(reason, "the reason the end can't be edited").not.toBeNull();
      expect(reason!.textContent).toContain("the run ended here, so edit the step before it");
      expect(reason!.getAttribute("role"), "said as a notice").toBe("status");
      expect(reason!.classList.contains("fork-notice"), "in the fork refusal's notice box").toBe(
        true,
      );
      const link = reason!.querySelector<HTMLButtonElement>('[data-testid="history-step-before"]');
      expect(link, "the step before it, one click away").not.toBeNull();
      expect(link!.textContent?.replace(/\s+/g, " ").trim()).toBe("Edit Support at step 2");
      act(() => {
        link!.click();
      });
      const route = parseRoute(window.location.hash);
      expect(route).toMatchObject({
        kind: "entry",
        entryId: "desk",
        runId: "run_1",
        step: 2,
        nodeId: "support",
        tab: "fork",
        view: "graph",
      });
      expect(closed, "History closes on the takeover it opened").toBe(1);
    });
  }

  it("replays from step 2 where no output there can be edited (a Wait's answer)", async () => {
    const waits = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === "support" ? { ...node, kind: "wait", label: "Support" } : node,
      ),
    };
    h.api = { ...h.api, getRun: async () => viewWith("wait"), entryGraph: async () => waits };
    await open(undefined);
    const link = (await finishedPoint()).querySelector<HTMLButtonElement>(
      '[data-testid="history-step-before"]',
    );
    expect(link?.textContent?.replace(/\s+/g, " ").trim()).toBe("Replay from step 2");
    act(() => {
      link!.click();
    });
    const route = parseRoute(window.location.hash);
    expect(route).toMatchObject({ runId: "run_1", step: 2, tab: "fork" });
    expect(route.kind === "entry" ? route.nodeId : "not an entry").toBeUndefined();
  });

  it("a busy thread says only that it is busy, with no link", async () => {
    h.status = "running";
    await open(viewWith("agent"));
    const point = await finishedPoint();
    expect(
      point.querySelector('[data-testid="thread-history-edit-reason"]')?.textContent,
    ).toContain("this thread is still running");
    expect(point.querySelector('[data-testid="history-step-before"]')).toBeNull();
  });
});
