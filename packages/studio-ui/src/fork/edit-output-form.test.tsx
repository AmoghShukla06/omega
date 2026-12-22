// @vitest-environment jsdom
// Edit output and fork: the fork takeover opened on a step's output shows that output's own fields and text,
// as the readable state form does (fork/state-form.ts), not the stored record as JSON. Internal ids and record keys (id,
// runId, checkpointId, nodeId, createdAt) are neither shown nor asked for, View as JSON shows the JSON, and Preview sends
// the same fork input that editing the JSON sends: the checkpoint and the patch of the changed fields only. One output is
// a plain object; one is a message list. Real panel and hooks on jsdom; the entry read and the connection are stubbed.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntry, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import type { PanelProps } from "../app/registry.js";
import { runFromView } from "../run/run-model.js";
import type { Json } from "../state/json-patch.js";
import { editPatch } from "./fork-words.js";
import { ForkPanel } from "./ForkPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const held = vi.hoisted(() => ({ previewFork: vi.fn(), fork: vi.fn() }));
vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: () => ({ state: "ready", value: { id: "desk", kind: "workflow" } as unknown as StudioEntry })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { call: <T,>(request: (api: unknown) => T): T => request({ previewFork: held.previewFork, fork: held.fork }) } })
}));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => <section>{children as never}</section> }));

// The ids a stored record carries: none of them, nor the keys that hold them, is the output a person edits.
const IDS = ["rec_7f3a9c", "run_5e21bd", "ckpt_0c88aa", "2026-11-29T10:15:00.000Z", "msg_u_41ad", "msg_a_92fe"];
const RECORD_KEYS = ["runId", "checkpointId", "nodeId", "createdAt"];

const reply: Json = {
  id: "rec_7f3a9c", runId: "run_5e21bd", checkpointId: "ckpt_0c88aa", nodeId: "route", createdAt: "2026-11-29T10:15:00.000Z",
  content: "Order A-1001 ships on Monday.", route: "fast", confidence: 0.8
};
const messages: Json = [
  { id: "msg_u_41ad", role: "user", content: "Where is order 43?", createdAt: "2026-11-29T10:15:00.000Z" },
  { id: "msg_a_92fe", role: "assistant", content: "Echo: Where is order 43?", createdAt: "2026-11-29T10:15:00.000Z" }
];

const graph = { nodes: [{ id: "input", kind: "input", label: null }, { id: "route", kind: "function", label: null }, { id: "chat", kind: "agent", label: null }], edges: [{ id: "chat-out", source: "chat", target: "route" }] } as unknown as StudioGraphDocument;
const cp = (id: string, phase: string, superstep: number, nodes: Record<string, unknown>) =>
  ({ id, phase, superstep, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { nodes } });
const view = {
  id: "run_1", status: "succeeded", threadId: "t1", entryId: "desk",
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, output: {} },
    { nodeId: "route", kind: "function", status: "succeeded", superstep: 1, output: reply },
    { nodeId: "chat", kind: "agent", status: "succeeded", superstep: 2, output: messages }
  ],
  checkpoints: [
    cp("c0", "after_superstep", 0, { input: {} }), cp("c1", "after_superstep", 1, { route: reply }),
    cp("c2", "after_superstep", 2, { chat: messages }), cp("c3", "finished", 2, {})
  ]
} as unknown as StudioRunView;

let root: Root;
let host: HTMLElement;
function mount(nodeId: string, index: number): void {
  const props = {
    selection: { kind: "fork", index, nodeId }, entryId: "desk", graph, runId: "run_1", run: runFromView(view), stepIndex: undefined, tab: undefined,
    selectTab: () => undefined, readOnly: false, onRun: () => undefined, runNote: undefined, close: () => undefined, openRun: () => undefined
  } as unknown as PanelProps;
  act(() => { root.render(<ForkPanel {...props} />); });
}
const q = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector);
/** Every box the editor offers, with what it holds and what names it. */
function boxes(): { readonly value: string; readonly name: string; readonly box: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement }[] {
  return [...host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")].map((box) => {
    const named = box.getAttribute("aria-labelledby");
    const label = named === null ? box.closest("label")?.textContent ?? box.getAttribute("aria-label") ?? "" : document.getElementById(named)?.textContent ?? "";
    return { value: box.value, name: label, box };
  });
}
function type(box: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!;
  act(() => { set.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true })); });
}
function click(element: HTMLElement | null): void {
  expect(element).not.toBeNull();
  act(() => { element!.click(); });
}
const buttonNamed = (words: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === words) ?? null;

/** Nothing the editor shows, holds or names is an internal id or a record key. */
function noRecordKeys(): void {
  const text = host.textContent ?? "";
  for (const id of IDS) expect(text, `the editor shows ${id}`).not.toContain(id);
  for (const key of RECORD_KEYS) expect(text, `the editor shows ${key}`).not.toContain(key);
  for (const { value, name } of boxes()) {
    for (const id of IDS) expect(value, `a box holds ${id}`).not.toContain(id);
    for (const key of [...RECORD_KEYS, "id"]) {
      expect(name.trim(), `a box is named ${key}`).not.toBe(key);
      expect(value, `a box holds the key ${key}`).not.toContain(`"${key}"`);
    }
  }
  expect(q('[data-testid="fork-editor"]'), "the JSON editor is not the first view").toBeNull();
}

beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  held.previewFork.mockReset().mockReturnValue(new Promise(() => undefined));
  held.fork.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("Edit output and fork shows the output's own fields, not the stored record", () => {
  it("a plain object: its own fields, no ids or record keys, and Preview sends the same fork input as the JSON edit", () => {
    mount("route", 1);
    expect(q('[data-testid="state-form"]'), "the output as a form").not.toBeNull();
    const shown = boxes();
    expect(shown.find((item) => item.name.trim() === "content")?.value).toBe("Order A-1001 ships on Monday.");
    expect(shown.find((item) => item.name.trim() === "route")?.value).toBe("fast");
    expect(shown.find((item) => item.name.trim() === "confidence")?.value).toBe("0.8");
    noRecordKeys();
    // Saving: only the changed field, at the same checkpoint, as an edit of the whole record as JSON sends it.
    type(shown.find((item) => item.name.trim() === "content")!.box as HTMLTextAreaElement, "Order A-1001 ships on Friday.");
    click(q('[data-testid="fork-preview"]'));
    expect(held.previewFork).toHaveBeenCalledTimes(1);
    expect(held.previewFork).toHaveBeenCalledWith("run_1", {
      checkpointId: "c1", patch: editPatch("route", reply, { ...(reply as Record<string, Json>), content: "Order A-1001 ships on Friday." })
    });
    expect(held.previewFork.mock.calls[0]![1]).toEqual({ checkpointId: "c1", patch: [{ nodeId: "route", op: "replace", path: "/content", value: "Order A-1001 ships on Friday." }] });
  });

  it("a message list: each message's text, no ids or record keys, and Preview sends the same fork input as the JSON edit", () => {
    mount("chat", 2);
    const shown = boxes();
    expect(shown.map((item) => item.value)).toEqual(expect.arrayContaining(["Where is order 43?", "Echo: Where is order 43?"]));
    noRecordKeys();
    const answer = shown.find((item) => item.value === "Echo: Where is order 43?")!.box as HTMLTextAreaElement;
    type(answer, "Order 43 ships on Friday.");
    click(q('[data-testid="fork-preview"]'));
    const edited = (messages as Record<string, Json>[]).map((message, at) => at === 1 ? { ...message, content: "Order 43 ships on Friday." } : message);
    expect(held.previewFork).toHaveBeenCalledWith("run_1", { checkpointId: "c2", patch: editPatch("chat", messages, edited) });
    expect(held.previewFork.mock.calls[0]![1]).toEqual({ checkpointId: "c2", patch: [{ nodeId: "chat", op: "replace", path: "/1/content", value: "Order 43 ships on Friday." }] });
  });

  it("keeps View as JSON: the stored output as JSON is one toggle away, and the form comes back", () => {
    mount("route", 1);
    click(buttonNamed("View as JSON"));
    expect(q('[data-testid="fork-editor"]'), "the JSON editor").not.toBeNull();
    click(buttonNamed("View as a form"));
    expect(q('[data-testid="state-form"]')).not.toBeNull();
    expect(q('[data-testid="fork-editor"]')).toBeNull();
  });

  it("does not offer Preview before an edit", () => {
    mount("chat", 2);
    expect(q('[data-testid="fork-preview"]')).toBeNull();
    expect(held.previewFork).not.toHaveBeenCalled();
  });
});
