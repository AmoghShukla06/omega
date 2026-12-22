// @vitest-environment jsdom
// the run story's ask rows offer Steer for an agent that is still working, and only for those. Component test
// with the connection mocked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";

const held = vi.hoisted(() => ({ steer: vi.fn() }));
const connection = vi.hoisted(() => ({
  info: { capabilities: ["runs", "trace"] },
  call: (work: (api: unknown) => Promise<unknown>) =>
    work({
      entries: async () => ({
        entries: [
          { id: "planner", label: "Planner" },
          { id: "reviewer", label: "Reviewer" },
        ],
      }),
      steer: (...args: unknown[]) => held.steer(...args),
    }),
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0 }),
  useOptionalConnection: () => undefined,
}));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunCalls: vi.fn((_api: unknown, runId: string, nodeId: string) =>
    Promise.resolve({
      runId,
      nodeId,
      contentLane: "local",
      throughSeq: 9,
      streaming: null,
      calls: [],
    }),
  ),
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { TurnView } = await import("./TurnView.js");

const at = "2026-11-29T10:00:00.000Z";
const steps = [
  { nodeId: "input", kind: "input", status: "succeeded", input: "Is it ready?" },
  { nodeId: "planner", kind: "agent", status: "running" },
] as unknown as StudioRunView["steps"];
const view = (extra: Partial<StudioRunView>): StudioRunView => ({
  id: "run_planner_1",
  workflowId: "planner",
  traceId: "t1",
  status: "running",
  createdAt: at,
  updatedAt: at,
  startedAt: at,
  endedAt: null,
  output: null,
  supersteps: 2,
  steps,
  checkpoints: [],
  threadId: "thread_1",
  entryId: "planner",
  ...extra,
});
const props = (shown: StudioRunView, status: TurnViewProps["record"]["status"]): TurnViewProps => {
  const version = {
    runId: shown.id,
    number: 1,
    createdMs: Date.parse(at),
    relation: "as-written",
    parentNumber: undefined,
  } as const;
  return {
    turn: { number: 1, versions: [version] },
    version,
    record: {
      runId: shown.id,
      status,
      view: shown,
      totals: undefined,
      decisions: [],
      live: undefined,
    },
    parent: undefined,
    agent: "Planner",
    graph: undefined,
    selected: true,
    saysPageStatus: true,
    atRest: true,
    last: true,
    level: "answers",
    setLevel: () => undefined,
    canRetry: false,
    selectedNodeId: undefined,
    link: "#/t/thread_1?run=run_planner_1",
    onSelectNode: () => undefined,
    onWhy: () => undefined,
    onPickVersion: () => undefined,
    onRetried: () => undefined,
    onDecided: () => undefined,
    canOpenRecord: true,
    primary: { kind: "composer" },
    activeDecision: undefined,
    onChooseDecision: () => undefined,
    onRetryPlan: () => undefined,
  };
};

let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  held.steer.mockReset();
  window.location.hash = "#/t/thread_1?run=run_planner_1";
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});
async function show(shown: TurnViewProps): Promise<void> {
  root = createRoot(host);
  await act(async () => {
    root!.render(<TurnView {...shown} />);
  });
  for (let i = 0; i < 6; i += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

describe("Steer in the run story's ask rows", () => {
  it("offers Steer on a waiting row; Send posts to the asked run and the receipt shows", async () => {
    held.steer.mockResolvedValue({
      runId: "run_reviewer_3",
      status: "delivered",
      agent: { id: "reviewer", name: "Reviewer" },
      step: 2,
      receipt: "Steer delivered to Reviewer at step 2",
    });
    await show(
      props(
        view({ pendingAsks: [{ callId: "ask-1", agentId: "reviewer", runId: "run_reviewer_3" }] }),
        "running",
      ),
    );
    const steer = host.querySelector<HTMLElement>(
      '[data-testid="turn-asks"] [data-testid="chat-ask-steer"]',
    );
    expect(steer?.getAttribute("aria-label")).toBe("Steer Reviewer");
    await act(async () => {
      steer!.click();
    });
    for (let i = 0; i < 6; i += 1)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Message for Reviewer"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "check totals",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      Array.from(host.querySelectorAll("button"))
        .find((item) => item.textContent === "Send")!
        .click();
    });
    for (let i = 0; i < 6; i += 1)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    expect(held.steer).toHaveBeenCalledWith("run_reviewer_3", "check totals");
    expect(host.querySelector('[data-testid="chat-ask-steer-receipt"]')?.textContent).toBe(
      "Steer delivered to Reviewer at step 2",
    );
  });

  it("offers no Steer on an answered row", async () => {
    const done = {
      status: "done",
      code: null,
      agentId: "reviewer",
      agentName: "Reviewer",
      sent: 1,
      limit: null,
      runId: "run_reviewer_1",
      open: false,
    };
    await show(
      props(
        view({
          status: "succeeded",
          endedAt: at,
          askCalls: [
            {
              callId: "ask-1",
              toolName: "ask_agent",
              ask: done,
              result: { askId: "a", status: "done", answer: "ok", runId: "run_reviewer_1" },
            },
          ],
        } as never),
        "succeeded",
      ),
    );
    expect(
      host
        .querySelector('[data-testid="turn-asks"] [data-testid="chat-ask"]')
        ?.getAttribute("data-state"),
    ).toBe("done");
    expect(host.querySelector('[data-testid="chat-ask-steer"]')).toBeNull();
  });
});
