// @vitest-environment jsdom
// JOURNEY-STUDIO step 7: forking where a finished run ended is refused, with the step before it one click away.
// A finished run (Input, Support, Output) has its Output at step 3, and nothing runs after that step. Where the graph
// has no outgoing edge from Output and no loop edge, opening Edit output and fork (from the map card or the step panel)
// refuses on open (role status) with no editor, no Preview button and no previewFork call. With an outgoing edge or a
// loop edge, the editor and Preview show so the server's dry run decides.
// Real panel and hooks on jsdom; the entry read and the connection are stubbed with the server's answers.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  StudioEntry,
  StudioForkPlan,
  StudioGraphDocument,
  StudioRunView,
} from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { runFromView } from "../run/run-model.js";
import { StepForkActions } from "./ForkActions.js";
import { ForkPanel } from "./ForkPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const held = vi.hoisted(() => ({ previewFork: vi.fn(), fork: vi.fn() }));
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useLoad: () => ({
    state: "ready",
    value: { id: "desk", kind: "workflow" } as unknown as StudioEntry,
  }),
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({
    connection: {
      call: <T,>(request: (api: unknown) => T): T =>
        request({ previewFork: held.previewFork, fork: held.fork }),
    },
  }),
}));
vi.mock("../run/PanelFrame.js", () => ({
  PanelFrame: ({ children }: { children: unknown }) => <section>{children as never}</section>,
}));

const nodes = [
  { id: "input", kind: "input", label: "Input" },
  { id: "support", kind: "agent", label: "Support" },
  { id: "final", kind: "output", label: "Output" },
];
const graph = { nodes, edges: [] } as unknown as StudioGraphDocument;
const graphWithOutgoing = {
  nodes,
  edges: [
    {
      id: "final-support",
      localId: "final-support",
      parentId: null,
      source: "final",
      target: "support",
      kind: "branch",
      label: null,
      condition: null,
      config: null,
    },
  ],
} as unknown as StudioGraphDocument;
const graphWithLoop = {
  nodes,
  edges: [
    {
      id: "support-retry",
      localId: "support-retry",
      parentId: null,
      source: "support",
      target: "support",
      kind: "branch",
      label: null,
      condition: null,
      config: null,
      loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 },
    },
  ],
} as unknown as StudioGraphDocument;
const cp = (
  id: string,
  phase: string,
  superstep: number,
  next: readonly string[],
  nodes: Record<string, unknown>,
) => ({
  id,
  phase,
  superstep,
  createdAt: "",
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: [...next],
  state: { nodes },
});
const view = {
  id: "run_1",
  status: "succeeded",
  threadId: "t1",
  entryId: "desk",
  steps: [
    {
      nodeId: "input",
      kind: "input",
      status: "succeeded",
      superstep: 0,
      output: { message: "Where is order 42?" },
    },
    {
      nodeId: "support",
      kind: "agent",
      status: "succeeded",
      superstep: 1,
      output: { content: "Echo: Where is order 42?" },
    },
    {
      nodeId: "final",
      kind: "output",
      status: "succeeded",
      superstep: 2,
      output: { content: "Echo: Where is order 42?" },
    },
  ],
  checkpoints: [
    cp("c0", "after_superstep", 0, ["support"], { input: { message: "Where is order 42?" } }),
    cp("c1", "after_superstep", 1, ["final"], { support: { content: "Echo: Where is order 42?" } }),
    cp("c2", "after_superstep", 2, [], { final: { content: "Echo: Where is order 42?" } }),
    cp("c3", "finished", 2, [], { final: { content: "Echo: Where is order 42?" } }),
  ],
} as unknown as StudioRunView;

const plan = (over: Partial<StudioForkPlan>): StudioForkPlan => ({
  kind: "fork",
  runId: "run_1",
  checkpointId: "c2",
  step: 3,
  editedNodeIds: ["final"],
  inheritedNodeIds: ["input", "support", "final"],
  reroute: { removedEdgeIds: [], addedEdgeIds: [] },
  frontier: [],
  wasFrontier: [],
  willRun: [],
  nowUnreachable: [],
  inheritedDecisions: [],
  droppedDecisions: [],
  drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false },
  notRewound: ["sandbox files", "outside services", "memory"],
  ...over,
});

let root: Root;
let host: HTMLElement;
let openFork: ReturnType<typeof vi.fn>;
let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
// `null` mounts with no graph loaded yet (an `undefined` argument would take the default graph).
function mount(
  nodeId: string | undefined,
  index: number,
  doc: StudioGraphDocument | null = graph,
): void {
  const props = {
    selection: { kind: "fork", index, nodeId },
    entryId: "desk",
    graph: doc ?? undefined,
    runId: "run_1",
    run: runFromView(view),
    stepIndex: undefined,
    tab: undefined,
    selectTab: () => undefined,
    readOnly: false,
    onRun: () => undefined,
    runNote: undefined,
    close: () => undefined,
    openRun: () => undefined,
    openFork,
  } as unknown as PanelProps;
  act(() => {
    root.render(<ForkPanel {...props} />);
  });
}
const q = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector);
function type(box: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!;
  act(() => {
    set.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Edits the output's content in the form, then Preview, and waits for the dry run's answer to show. */
async function editAndPreview(answer: StudioForkPlan): Promise<void> {
  held.previewFork.mockResolvedValue({ plan: answer });
  const box = host.querySelector<HTMLTextAreaElement | HTMLInputElement>(
    "[data-testid=state-form] textarea, [data-testid=state-form] input",
  );
  expect(box, "the output's content as a field").not.toBeNull();
  type(box!, "Edited final answer.");
  const preview = q<HTMLButtonElement>('[data-testid="fork-preview"]');
  expect(preview).not.toBeNull();
  await act(async () => {
    preview!.click();
  });
  expect(held.previewFork).toHaveBeenCalledTimes(1);
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  held.previewFork.mockReset();
  held.fork.mockReset();
  openFork = vi.fn();
  writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("JOURNEY-STUDIO step 7: a fork where the finished run ended is refused, with the step before it", () => {
  it("Edit output and fork at the run's last step with no outgoing edge or loop refuses on open, with no editor or previewFork call", () => {
    mount("final", 2);
    const refusal = q('[data-testid="fork-refusal"]');
    expect(refusal, "up-front refusal shows on open").not.toBeNull();
    expect(refusal!.getAttribute("role")).toBe("status");
    expect(refusal!.textContent).toContain(
      "Can't fork here: the run ended at this step, so nothing runs after it.",
    );
    expect(refusal!.textContent).toContain("Edit the step before it:");
    expect(q('[aria-label="Edit"]'), "no Edit section").toBeNull();
    expect(q('[data-testid="state-form"]'), "no form editor").toBeNull();
    expect(q('[data-testid="fork-as-json"]'), "no View as JSON").toBeNull();
    expect(q('[data-testid="fork-preview"]'), "no Preview button").toBeNull();
    expect(q('[data-testid="fork-confirm"]'), "no Fork button").toBeNull();
    expect(q('[data-testid="fork-reason"]'), "no Reason box").toBeNull();
    expect(q('[data-testid="fork-copy-edit"]'), "no Copy your edit on up-front refusal").toBeNull();
    expect(held.previewFork).not.toHaveBeenCalled();
    const before = q<HTMLButtonElement>('[data-testid="fork-step-before"]');
    expect(before?.textContent?.replace(/\s+/g, " ").trim()).toBe("Edit Support at step 2");
    act(() => {
      before!.click();
    });
    expect(openFork).toHaveBeenCalledWith(1, "support");
    expect(held.fork).not.toHaveBeenCalled();
  });

  it("with an outgoing edge from final, the editor and Preview show and a dry run that sends the run on offers Fork", async () => {
    mount("final", 2, graphWithOutgoing);
    expect(q('[data-testid="fork-refusal"]')).toBeNull();
    expect(q('[aria-label="Edit"]')).not.toBeNull();
    await editAndPreview(plan({ frontier: ["support"], willRun: ["support", "final"] }));
    expect(q('[data-testid="fork-refusal"]')).toBeNull();
    expect(q('[data-testid="fork-confirm"]')?.textContent).toBe("Fork");
  });

  it("with a loop edge anywhere in the graph, the editor and Preview show on open", () => {
    mount("final", 2, graphWithLoop);
    expect(q('[data-testid="fork-refusal"]')).toBeNull();
    const box = host.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      "[data-testid=state-form] textarea, [data-testid=state-form] input",
    );
    expect(box, "editor shows on open").not.toBeNull();
    type(box!, "Edited final answer.");
    expect(q('[data-testid="fork-preview"]')).not.toBeNull();
  });

  it("a graph arriving after the editor opened does not take the editor away", () => {
    mount("final", 2, null);
    const box = host.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      "[data-testid=state-form] textarea, [data-testid=state-form] input",
    );
    expect(box).not.toBeNull();
    type(box!, "Draft typed before graph arrived.");
    mount("final", 2, graph);
    expect(q('[data-testid="fork-refusal"]')).toBeNull();
    const kept = host.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      "[data-testid=state-form] textarea, [data-testid=state-form] input",
    );
    expect(kept?.value).toBe("Draft typed before graph arrived.");
    expect(q('[data-testid="fork-preview"]')).not.toBeNull();
  });

  it("the step panel's Edit final at step 3 opens the same up-front refusal", () => {
    const run = runFromView(view);
    function StepToFork() {
      const [picked, setPicked] = useState<
        { readonly index: number; readonly nodeId: string | undefined } | undefined
      >();
      if (picked !== undefined) {
        const props = {
          selection: { kind: "fork", index: picked.index, nodeId: picked.nodeId },
          entryId: "desk",
          graph,
          runId: "run_1",
          run,
          stepIndex: undefined,
          tab: undefined,
          selectTab: () => undefined,
          readOnly: false,
          onRun: () => undefined,
          runNote: undefined,
          close: () => undefined,
          openRun: () => undefined,
          openFork,
        } as unknown as PanelProps;
        return <ForkPanel {...props} />;
      }
      return (
        <StepForkActions
          run={run}
          graph={graph}
          readOnly={false}
          index={2}
          openFork={(index, nodeId) => setPicked({ index, nodeId })}
        />
      );
    }
    act(() => {
      root.render(<StepToFork />);
    });
    const editButton = q<HTMLButtonElement>(
      '[data-testid="step-fork-edit"][data-fork-node="final"]',
    );
    expect(editButton).not.toBeNull();
    act(() => {
      editButton!.click();
    });
    const refusal = q('[data-testid="fork-refusal"]');
    expect(refusal).not.toBeNull();
    expect(refusal!.getAttribute("role")).toBe("status");
    expect(refusal!.textContent).toContain(
      "Can't fork here: the run ended at this step, so nothing runs after it.",
    );
    expect(q('[aria-label="Edit"]')).toBeNull();
    expect(q('[data-testid="fork-preview"]')).toBeNull();
    expect(held.previewFork).not.toHaveBeenCalled();
  });

  it("after-Preview runs-nothing refusal offers Copy your edit, writes typed text to clipboard, and opens step-before with original content", async () => {
    const run = runFromView(view);
    function SwitchableFork() {
      const [target, setTarget] = useState<{
        readonly index: number;
        readonly nodeId: string | undefined;
      }>({ index: 2, nodeId: "final" });
      const props = {
        selection: { kind: "fork", index: target.index, nodeId: target.nodeId },
        entryId: "desk",
        graph: graphWithOutgoing,
        runId: "run_1",
        run,
        stepIndex: undefined,
        tab: undefined,
        selectTab: () => undefined,
        readOnly: false,
        onRun: () => undefined,
        runNote: undefined,
        close: () => undefined,
        openRun: () => undefined,
        openFork: (index: number, nodeId: string | undefined) => {
          openFork(index, nodeId);
          setTarget({ index, nodeId });
        },
      } as unknown as PanelProps;
      return <ForkPanel {...props} />;
    }
    act(() => {
      root.render(<SwitchableFork />);
    });
    await editAndPreview(plan({}));
    const refusal = q('[data-testid="fork-refusal"]');
    expect(refusal, "after-Preview refusal shows").not.toBeNull();
    expect(refusal!.getAttribute("role")).toBe("alert");
    expect(refusal!.textContent).toContain(
      "Can't fork here: the run ended at this step, so nothing runs after it.",
    );
    const copy = q<HTMLButtonElement>('[data-testid="fork-copy-edit"]');
    expect(copy, "Copy your edit button shows beside the step-before link").not.toBeNull();
    expect(copy!.className).toBe("text-button");
    expect(copy!.textContent).toBe("Copy your edit");
    await act(async () => {
      copy!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("Edited final answer.");
    expect(copy!.textContent).toBe("Copied your edit");
    // The typed edit stays on screen beside the refusal: the field still holds it while the refusal shows.
    const kept = host.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      "[data-testid=state-form] textarea, [data-testid=state-form] input",
    );
    expect(kept?.value, "the typed edit stays in the field under the refusal").toBe(
      "Edited final answer.",
    );

    const before = q<HTMLButtonElement>('[data-testid="fork-step-before"]');
    expect(before?.textContent?.replace(/\s+/g, " ").trim()).toBe("Edit Support at step 2");
    act(() => {
      before!.click();
    });
    expect(openFork).toHaveBeenCalledWith(1, "support");
    const targetBox = host.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      "[data-testid=state-form] textarea, [data-testid=state-form] input",
    );
    expect(targetBox, "target panel opens with Support's own form").not.toBeNull();
    expect(targetBox!.value, "target panel keeps Support's original output").toBe(
      "Echo: Where is order 42?",
    );
  });

  it("an edit at the step before (step 2, Output runs next) previews and offers Fork", async () => {
    mount("support", 1);
    await editAndPreview(
      plan({
        checkpointId: "c1",
        step: 2,
        editedNodeIds: ["support"],
        inheritedNodeIds: ["input", "support"],
        frontier: ["final"],
        wasFrontier: ["final"],
        willRun: ["final"],
      }),
    );
    expect(q('[data-testid="fork-refusal"]')).toBeNull();
    expect(q('[data-testid="fork-confirm"]')?.textContent).toBe("Fork");
  });
});
