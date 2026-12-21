// @vitest-environment jsdom
// An agent step's output, edited as a form: History's Edit state (the step's raw state) and Edit output and fork
// (the output with its ids left out) name each field in words a person reads: Answer, Tool results, Things it learned and
// Memories it wrote, not the keys the run writes (content, toolResults, learningItems, memoriesWritten). The boxes keep
// their key test ids, and a problem with a box says its words. Real form and panel on jsdom; the connection is stubbed.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioEntry, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { StateValues } from "../run-options/EditStateDrawer.js";
import { runFromView } from "../run/run-model.js";
import { ForkPanel } from "./ForkPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ navigate: vi.fn(), close: vi.fn(), send: vi.fn(), previewFork: vi.fn(), fork: vi.fn() }));
vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: () => ({ state: "ready", value: { id: "desk", kind: "workflow" } as unknown as StudioEntry })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { call: (work: (api: unknown) => unknown) => work({ send: h.send, previewFork: h.previewFork, fork: h.fork }) }, epoch: 1, gate: { kind: "ready" } }),
  useLive: () => true
}));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => <section>{children as never}</section> }));
vi.mock("./JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("./JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const KEYS = ["content", "toolResults", "learningItems", "memoriesWritten"] as const;
const WORDS: Record<(typeof KEYS)[number], string> = {
  content: "Answer", toolResults: "Tool results (JSON)", learningItems: "Things it learned (count)", memoriesWritten: "Memories it wrote (count)"
};
const output = { content: "Order 42 ships tomorrow.", toolResults: [], learningItems: 0, memoriesWritten: 0 };
// The stored record the run view holds: the record's own ids beside the agent's output.
const stored = { id: "rec_1", runId: "run_1", checkpointId: "c1", nodeId: "agent", agentId: "support", ...output };

const checkpoint: StudioCheckpoint = {
  id: "cp-1", superstep: 1, phase: "after_superstep", createdAt: "2026-11-30T00:00:00Z", completedNodeIds: ["agent"],
  scheduledNodeIds: ["final"], nextNodeIds: ["final"], matchedEdgeIds: [],
  state: { nodes: { agent: { agentId: "support", ...output } } }
};
const graph = { nodes: [{ id: "input", kind: "input", label: null }, { id: "agent", kind: "agent", label: null }], edges: [] } as unknown as StudioGraphDocument;
const cp = (id: string, superstep: number, nodes: Record<string, unknown>) =>
  ({ id, phase: "after_superstep", superstep, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { nodes } });
const view = {
  id: "run_1", status: "succeeded", threadId: "t1", entryId: "desk",
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, output: {} },
    { nodeId: "agent", kind: "agent", status: "succeeded", superstep: 1, output: stored }
  ],
  checkpoints: [cp("c0", 0, { input: {} }), cp("c1", 1, { agent: stored })]
} as unknown as StudioRunView;

let root: Root | undefined, host: HTMLElement | undefined;
beforeEach(() => {
  h.send.mockReset(); h.previewFork.mockReset().mockReturnValue(new Promise(() => undefined)); h.fork.mockReset();
  Element.prototype.scrollIntoView = () => undefined;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; host?.remove(); });

const paths: Record<string, () => void> = {
  "History's Edit state": () => act(() => root!.render(<StateValues checkpoint={checkpoint} nodeId="agent" choices={["agent"]} choose={() => undefined}
    threadId="t1" close={h.close} drawerMounted={{ current: true }} />)),
  "Edit output and fork": () => {
    const props = {
      selection: { kind: "fork", index: 1, nodeId: "agent" }, entryId: "desk", graph, runId: "run_1", run: runFromView(view), stepIndex: undefined, tab: undefined,
      selectTab: () => undefined, readOnly: false, onRun: () => undefined, runNote: undefined, close: () => undefined, openRun: () => undefined
    } as unknown as PanelProps;
    act(() => root!.render(<ForkPanel {...props} />));
  }
};

const box = <T extends HTMLElement = HTMLElement>(key: string) => host!.querySelector<T>(`[data-testid="state-field-${key}"]`);
/** The words a box is named by (its aria-labelledby). */
const nameOf = (element: HTMLElement) => (element.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
function type(field: HTMLTextAreaElement | HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  act(() => { setter.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
}

describe.each(Object.keys(paths))("an agent step's output in %s", (path) => {
  beforeEach(() => paths[path]!());

  it("names each field in words a person reads, with its kind", () => {
    expect(host!.querySelector('[data-testid="state-form"]'), "the output as a form").not.toBeNull();
    for (const key of KEYS) {
      const found = box(key);
      expect(found, `the box state-field-${key}`).not.toBeNull();
      expect(nameOf(found!).trim(), key).toBe(WORDS[key]);
    }
  });

  it("shows none of the keys the run writes", () => {
    const shown = host!.querySelector('[data-testid="state-form"]')!.textContent ?? "";
    for (const key of KEYS) expect(shown, `the form says ${key}`).not.toMatch(new RegExp(`\\b${key}\\b`));
  });

  it("keeps each field's key behind its words", () => {
    for (const key of KEYS) {
      const label = document.getElementById(box(key)!.getAttribute("aria-labelledby")!)!;
      expect(label.closest("[title]")?.getAttribute("title"), key).toBe(key);
    }
  });

  it("says a Tool results value that does not read in its words", () => {
    type(box<HTMLTextAreaElement>("toolResults")!, "[{");
    const said = [...host!.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent ?? "");
    expect(said).toContain("Tool results isn't valid JSON yet.");
    expect(said.join(" ")).not.toMatch(/toolResults/);
  });

  it("says a Tool results value of another type in its words", () => {
    type(box<HTMLTextAreaElement>("toolResults")!, "{}");
    const said = [...host!.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent ?? "");
    expect(said).toContain("Tool results needs a list, like the value it had.");
  });

  it("says a count that is not a number in its words", () => {
    type(box<HTMLInputElement>("learningItems")!, "some");
    const said = [...host!.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent ?? "");
    expect(said).toContain("Things it learned needs a number.");
  });
});

describe("an object that is not an agent step's output keeps its keys", () => {
  const renderState = (values: Record<string, unknown>) => act(() => root!.render(<StateValues checkpoint={{ ...checkpoint, state: { nodes: { agent: values } } as unknown as StudioCheckpoint["state"] }}
    nodeId="agent" choices={["agent"]} choose={() => undefined} threadId="t1" close={h.close} drawerMounted={{ current: true }} />));

  it("names an answer and tool results without counts by their keys, with no title", () => {
    renderState({ content: "Order 42 ships tomorrow.", toolResults: [], tries: 2 });
    expect(nameOf(box("content")!).trim()).toBe("content");
    expect(nameOf(box("toolResults")!).trim()).toBe("toolResults (JSON)");
    expect(nameOf(box("tries")!).trim(), "a number without words has no (count)").toBe("tries");
    expect(host!.querySelector('[data-testid="state-form"] [title]')).toBeNull();
  });

  it("names a key beside an agent step's output by the key", () => {
    renderState({ ...output, tries: 2 });
    expect(nameOf(box("tries")!).trim()).toBe("tries");
    expect(nameOf(box("content")!).trim()).toBe("Answer");
  });
});

describe("an agent step's output with lists for what it learned and wrote", () => {
  it("names each list in words, as JSON", () => {
    act(() => root!.render(<StateValues checkpoint={{ ...checkpoint, state: { nodes: { agent: { ...output, learningItems: [], memoriesWritten: [] } } } }}
      nodeId="agent" choices={["agent"]} choose={() => undefined} threadId="t1" close={h.close} drawerMounted={{ current: true }} />));
    expect(nameOf(box("learningItems")!).trim()).toBe("Things it learned (JSON)");
    expect(nameOf(box("memoriesWritten")!).trim()).toBe("Memories it wrote (JSON)");
  });
});

describe("Edit as JSON keeps the keys the run writes", () => {
  it("holds the output by its keys", () => {
    paths["History's Edit state"]!();
    act(() => host!.querySelector<HTMLButtonElement>('[data-testid="edit-state-as-json"]')!.click());
    const json = host!.querySelector<HTMLTextAreaElement>('[data-testid="state-json"]')!.value;
    for (const key of KEYS) expect(json).toContain(`"${key}"`);
    expect(json).not.toMatch(/Answer|Tool results/);
  });
});

describe("Edit output and fork sends the edited value by key", () => {
  it("patches the key the Answer box holds", () => {
    paths["Edit output and fork"]!();
    type(box<HTMLTextAreaElement>("content")!, "Order 42 ships on Friday.");
    act(() => host!.querySelector<HTMLButtonElement>('[data-testid="fork-preview"]')!.click());
    expect(h.previewFork).toHaveBeenCalledWith("run_1", { checkpointId: "c1", patch: [{ nodeId: "agent", op: "replace", path: "/content", value: "Order 42 ships on Friday." }] });
  });
});
