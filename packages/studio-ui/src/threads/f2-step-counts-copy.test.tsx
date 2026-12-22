// @vitest-environment jsdom
// One count of steps on every surface (U5 review): a wait for a person that the run then resumed is one step
// with the run it resumed, as the map numbers it ("step 2 of 3"), so History, the step panel and Edit state say the
// same. Edit state reads its run in words, not by its id; a phone's view switch says why a run with no chat has no
// History; the CLI reference names the busy-thread refusal of a fork.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioGraphDocument, StudioHistoryPage, StudioRunView } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { ViewToggle } from "../app/ViewToggle.js";
import { ForkStateEdit } from "../fork/ForkStateEdit.js";
import { runFromView } from "../run/run-model.js";
import { StepPanel } from "../state/StepPanel.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const h = vi.hoisted(() => {
  const state = { api: {} as Record<string, unknown> };
  return Object.assign(state, { value: { connection: { call: (work: (api: unknown) => unknown) => work(state.api), info: undefined }, epoch: 1, gate: { kind: "ready" } } });
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => h.value, useLive: () => true }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: {}, runs: {} } }) }));
vi.mock("../drift/ForkabilityChip.js", () => ({ ForkabilityChip: () => null }));
vi.mock("../fork/ForkActions.js", () => ({ StepForkActions: () => null }));

// A turn that waited for an approval and was resumed: core keeps the wait and the resumed step as two checkpoints.
function saved(id: string, minute: number, superstep: number, completed: string[], next: string[], phase = "after_superstep"): StudioCheckpointState {
  return { runId: "run-a", threadId: "thread-one", checkpoint: {
    id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), superstep, phase,
    state: { input: { topic: "refunds" } }, completedNodeIds: completed, scheduledNodeIds: next, nextNodeIds: next, matchedEdgeIds: []
  } } as StudioCheckpointState;
}
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [
  saved("done", 5, 3, ["input", "review", "send"], [], "finished"),
  saved("sent", 4, 3, ["input", "review", "send"], []),
  saved("approved", 3, 2, ["input", "review"], ["send"]),
  saved("asked", 2, 1, ["input"], ["review"], "waiting"),
  saved("input", 1, 0, ["input"], ["review"])
] };
const view = { id: "run-a", runId: "run-a", status: "succeeded", threadId: "thread-one", entryId: "graph", steps: [],
  checkpoints: page.items.map((item) => item.checkpoint).reverse() } as unknown as StudioRunView;
const graph = { nodes: [{ id: "input", kind: "input", label: null }, { id: "review", kind: "approval", label: null }, { id: "send", kind: "tool", label: null }], edges: [] } as unknown as StudioGraphDocument;

let root: Root | undefined, container: HTMLElement | undefined;
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
  h.api = { threadHistory: async () => page, getRun: async () => view, getThread: async () => ({ id: "thread-one", runs: [] }) };
  window.location.hash = "#/t/thread-one?run=run-a";
  container = document.createElement("div"); document.body.append(container);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });
async function settle() { for (let pass = 0; pass < 10; pass++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }

const props = (index: number, kind: string) => ({
  selection: { kind, index, nodeId: "send" }, entryId: "graph", graph, runId: "run-a", run: runFromView(view), stepIndex: undefined, tab: undefined,
  selectTab: () => undefined, readOnly: false, close: () => undefined, openRun: () => undefined, openFork: () => undefined
}) as unknown as PanelProps;

describe("a resumed wait counts as one step everywhere", () => {
  it("History numbers the turn's checkpoints as the map does", async () => {
    root = createRoot(container!);
    act(() => root!.render(<ThreadHistoryDrawer close={() => undefined} entryId="graph" runId="run-a" run={view as never} threadId="thread-one" focus={undefined} />));
    await settle();
    const titles = [...container!.querySelectorAll("summary")].map((item) => item.textContent ?? "").filter((text) => text.startsWith("Step "));
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.some((text) => /of 4\b/.test(text))).toBe(false);
    expect(titles.some((text) => text.startsWith("Step 3 of 3"))).toBe(true);
  });

  it("the step panel names the resumed step 2, as the map does", () => {
    // Strip index 2 is the approved step: the wait at index 1 joins it.
    expect(renderToStaticMarkup(<StepPanel {...props(2, "step")} />)).toMatch(/Step<\/span> 2</);
  });

  it("Edit state names the same step", () => {
    const html = renderToStaticMarkup(<ForkStateEdit {...props(2, "fork")} index={2} nodeId="send" />);
    expect(html).toContain("Edit state at step 2");
  });
});

describe("words in place of a run id", () => {
  it("Edit state on a History checkpoint reads 'this run'", () => {
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "ThreadHistoryDrawer.tsx"), "utf8");
    expect(source).not.toContain("Reading {runId}");
    expect(source).not.toContain("Could not read {runId}");
    expect(source).toContain("Reading this run…");
    expect(source).toContain("Could not read this run to edit its state: ");
  });
});

describe("a phone's view switch for a run with no chat", () => {
  it("says why there is no History", () => {
    const html = renderToStaticMarkup(<ViewToggle mapOpen={false} setMapOpen={() => undefined} segmented={false} mapButton={createRef()} {...{ noHistory: true }} />);
    expect(html).toContain("No History: this run has no chat.");
    expect(renderToStaticMarkup(<ViewToggle mapOpen={false} setMapOpen={() => undefined} segmented={false} mapButton={createRef()} history={{ shown: false, toggle: () => undefined }} />))
      .not.toContain("No History");
  });
});

describe("the CLI reference", () => {
  it("names the busy-thread refusal of a fork", () => {
    const doc = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../docs/public-docs/reference/cli/runs.md"), "utf8");
    const fork = doc.slice(doc.indexOf("## Fork a run from a checkpoint"), doc.indexOf("## Watch a server"));
    expect(fork).toMatch(/409 `thread_busy`/);
  });
});
