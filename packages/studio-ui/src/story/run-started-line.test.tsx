// @vitest-environment jsdom
// Studio step 3: starting a run shows one line at the top of its turn, "Run started", and in that same place the
// result once the run settles: its status and the answer's first line ("Run started → Done: Hi there!"), or the error
// ("Run started → Failed: …"), or the step that waits ("Run started → Waiting for you: Warehouse check"). The line is
// the run's own words, read from its status: it stays on screen past the 3 s a toast fades in, while the turn is shown.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";
import type { ConversationRunRecord } from "./useConversation.js";
import type { RunPhase } from "../run/status.js";

vi.mock("../connection/ConnectionProvider.js", () => {
  const value = () => ({
    connection: { pageLink: (hash: string) => hash, info: undefined, call: async () => ({}) },
    gate: { kind: "ready" }, epoch: 0
  });
  return { useConnection: value, useOptionalConnection: value };
});
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null, selectedRowKey: () => undefined }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../failure/FailureCard.js", () => ({ FailureCard: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const { TurnView } = await import("./TurnView.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const at = "2026-11-29T00:00:00Z";
const input = { nodeId: "input", kind: "input", status: "succeeded", input: { message: "Where is my order A-1042?" }, output: { message: "Where is my order A-1042?" } };
const view = (status: string, extra: Record<string, unknown> = {}): StudioRunView => ({
  id: "run_7", workflowId: "order-reply", traceId: "", status, createdAt: at, updatedAt: at, startedAt: at, endedAt: status === "running" ? null : at,
  output: null, supersteps: 1, checkpoints: [], threadId: "thread_1", entryId: "order-reply", steps: [input], ...extra
} as unknown as StudioRunView);
const record = (status: RunPhase, runView: StudioRunView | undefined): ConversationRunRecord =>
  ({ runId: "run_7", status, view: runView, totals: undefined, decisions: [], live: undefined } as unknown as ConversationRunRecord);
const version = { runId: "run_7", number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
const graph = { nodes: [{ id: "input", kind: "input", label: "Question" }, { id: "draft", kind: "agent", label: "Draft reply" },
  { id: "warehouse", kind: "wait", label: "Warehouse check" }, { id: "final", kind: "output", label: "Reply" }], edges: [] } as unknown as TurnViewProps["graph"];
const props = (rec: ConversationRunRecord, selected = true): TurnViewProps => ({ turn: { number: 1, versions: [version] }, version, record: rec,
  parent: undefined, agent: "Order reply", graph, selected, saysPageStatus: selected, atRest: false, last: true,
  level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "#/t/thread_1?run=run_7",
  onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
  canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined, caller: undefined });

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; vi.useRealTimers(); });

function mount(rec: ConversationRunRecord, selected = true) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => { root!.render(<TurnView {...props(rec, selected)} />); });
}
const show = (rec: ConversationRunRecord) => act(() => { root!.render(<TurnView {...props(rec)} />); });
const line = () => host!.querySelector<HTMLElement>('[data-testid="run-started"]');

describe("Studio step 3: a run shows one 'Run started → result' line that stays", () => {
  it("says Run started while the run works, then its status and the answer's first line in the same place, and keeps it past 3 s", () => {
    vi.useFakeTimers();
    mount(record("running", view("running")));
    const started = line();
    expect(started, "a line says the run started").not.toBeNull();
    expect(started!.textContent).toMatch(/^Run started/);
    expect(started!.closest(".turn-head"), "the line sits at the top of the turn").not.toBeNull();
    show(record("succeeded", view("succeeded", { output: "Hi there! Thanks for asking.\nI'm checking with the warehouse now." })));
    const ended = line();
    expect(ended, "the result takes the same place").toBe(started);
    expect(ended!.textContent).toBe("Run started → Done: Hi there! Thanks for asking.");
    expect(ended!.dataset.status).toBe("succeeded");
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(line()?.textContent, "the result stays: no toast fading away").toBe("Run started → Done: Hi there! Thanks for asking.");
  });

  it("says the error of a run that failed", () => {
    mount(record("running", view("running")));
    const started = line();
    show(record("failed", view("failed", { steps: [input, { nodeId: "draft", kind: "agent", status: "failed", error: "The model refused the request: no key set." }] })));
    expect(line()).toBe(started);
    expect(line()!.textContent).toBe("Run started → Failed: The model refused the request: no key set.");
  });

  it("names the step that waits for a person", () => {
    mount(record("running", view("running")));
    show(record("waiting", view("waiting", { steps: [input, { nodeId: "draft", kind: "agent", status: "succeeded", output: "Hi" }, { nodeId: "warehouse", kind: "wait", status: "waiting" }] })));
    expect(line()!.textContent).toBe("Run started → Waiting for you: Warehouse check");
  });

  it("is the shown run's line only: a turn the page does not show has none", () => {
    mount(record("succeeded", view("succeeded", { output: "Hi" })), false);
    expect(line()).toBeNull();
  });
});
