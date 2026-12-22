// @vitest-environment jsdom
// round 7 (lens): the tool card's foot clearance (decision-foot-clear.ts) and a Timing row's details
// (TraceDetails.tsx) are chunks of their own, outside the page's initial load. Here neither loads. The card keeps an
// edited field clear of the sticky foot without its chunk (the field under the foot scrolls to the middle of the view)
// and the failed import is caught (vitest fails the run on an unhandled rejection); an opened Timing row says its
// details did not load and how to try again, and opening the row again reads the chunk again. Deterministic fixtures
// only: no server and no model.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioTraceStep, StudioTraceTree } from "@omega/studio-protocol/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chunks = vi.hoisted(() => ({ details: 0 }));
vi.mock("./decision-foot-clear.js", () => { throw new Error("The foot clearance chunk did not load."); });
vi.mock("./TraceDetails.js", () => { chunks.details += 1; throw new Error("The details chunk did not load."); });
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));

const { ToolDecisionForm } = await import("./ToolDecisionForm.js");
const { TimingBody } = await import("./TimingView.js");

let host: HTMLDivElement | undefined;
let root: Root | undefined;
const mount = async (element: ReturnType<typeof createElement>) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
  return host;
};
afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount());
  host?.remove();
  host = undefined; root = undefined;
  vi.restoreAllMocks();
});

const interrupt = {
  id: "issue-refund", kind: "tool", input: { order: "A-1042", amount: 80 }, decisions: ["approve", "edit", "reject"],
  tool: { toolName: "issue_refund", callId: "c1", tag: null, risk: null, inputSchema: {
    type: "object", properties: { order: { type: "string", title: "Order" }, amount: { type: "number", title: "Amount (EUR)", minimum: 1, maximum: 100 } },
    required: ["order", "amount"], additionalProperties: false
  } }
} as unknown as StudioInterrupt;

const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

it("scrolls an edited field under the sticky foot to the middle of the view when the clearance chunk does not load", async () => {
  const element = await mount(createElement(ToolDecisionForm, { interrupt, busy: false, problems: new Map(), decide: () => undefined }));
  await act(async () => { Simulate.click(element.querySelector('[data-testid="tool-edit"]')!); });
  const foot = element.querySelector<HTMLElement>(".decision-foot")!;
  foot.style.position = "sticky";
  const amount = element.querySelector<HTMLInputElement>('input[data-field="/amount"]')!;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === foot) return rect(492, 740);
    if (this === amount) return rect(470, 505);
    return rect(0, 0);
  });
  const centered: unknown[] = [];
  amount.scrollIntoView = function (this: HTMLElement, options?: boolean | ScrollIntoViewOptions) { centered.push(options); };
  await act(async () => { amount.focus(); amount.value = "25"; Simulate.change(amount); });
  await vi.waitFor(() => expect(centered).toContainEqual({ block: "center" }));
});

const NONE = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
const FREE = { usd: null, pricedCalls: 0, unpriced: [] };
const STEP: StudioTraceStep = {
  kind: "step", id: "step:draft:1", parentId: null, nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: "2026-11-28T10:00:00.000Z",
  endedAt: "2026-11-28T10:00:01.000Z", offsetMs: null, durationMs: null, nodeKind: "agent", input: null, output: "Hello.", error: null, agentMs: null,
  humanWaitMs: 0, modelCalls: 0, toolCalls: 0, tokens: NONE, cost: FREE
};
const TREE: StudioTraceTree = {
  runId: "run_1", status: "succeeded", live: false, contentLane: "local", throughSeq: 3, startedAt: STEP.startedAt, endedAt: STEP.endedAt,
  wallMs: 1000, agentMs: 1000, humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: 0, tokens: NONE, cost: FREE, nodes: [STEP]
};

it("says in an opened Timing row that its details did not load, and reads the chunk again when the row opens again", async () => {
  const element = await mount(createElement(TimingBody, { loaded: { state: "loaded", tree: TREE, actors: undefined } as never, run: undefined, runId: "run_1", title: (id: string) => id }));
  const row = () => element.querySelector<HTMLElement>('[data-testid="trace-span"][data-kind="step"]')!;
  await act(async () => { Simulate.click(row().querySelector(".trace-label")!); });
  await vi.waitFor(() => expect(row().querySelector('[data-testid="trace-details-failed"]')?.textContent).toBe("Details did not load. Close the row and open it again."));
  const before = chunks.details;
  await act(async () => { Simulate.click(row().querySelector(".trace-label")!); });
  expect(row().querySelector('[data-testid="trace-details-failed"]')).toBeNull();
  await act(async () => { Simulate.click(row().querySelector(".trace-label")!); });
  await vi.waitFor(() => expect(row().querySelector('[data-testid="trace-details-failed"]')).not.toBeNull());
  expect(chunks.details).toBeGreaterThan(before);
});
