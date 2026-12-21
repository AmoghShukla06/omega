// @vitest-environment jsdom
// (JOURNEY-MULTIAGENT step 4): a turn of the thread's story shows each ask_agent call its run made as an ask
// row, with no click: the asked agent, the question, how the ask went, the answer and a link to the asked run. The
// turn's run view says it asked (`askCalls`, `pendingAsks`); the rows read the agent step's calls for the question, in
// the words Chat uses (chat-asks.ts). A turn whose run asked no one reads no calls and shows no rows. Read-only: no
// control that writes. Component test with the connection mocked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  StudioAskOutcome,
  StudioNodeToolCall,
  StudioRunView,
} from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";

const held = vi.hoisted(() => ({ calls: new Map<string, unknown[]>(), reads: [] as string[] }));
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
    }),
}));
// The turn's team line (team/useAgentRuns.ts) reads the optional connection: none here, so it reads nothing.
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0 }),
  useOptionalConnection: () => undefined,
}));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunCalls: vi.fn((_api: unknown, runId: string, nodeId: string) => {
    held.reads.push(`${runId}:${nodeId}`);
    return Promise.resolve({
      runId,
      nodeId,
      contentLane: "local",
      throughSeq: 9,
      streaming: null,
      calls: held.calls.get(nodeId) ?? [],
    });
  }),
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { TurnView } = await import("./TurnView.js");

const at = "2026-11-29T10:00:00.000Z";
const QUESTION = "Please verify report.txt for the team room.";
const DONE: StudioAskOutcome = {
  status: "done",
  code: null,
  agentId: "reviewer",
  agentName: "Reviewer",
  sent: 1,
  limit: null,
  runId: "run_reviewer_1",
  open: false,
};
const RESULT = {
  askId: "ask_1",
  status: "done",
  agent: { id: "reviewer", name: "Reviewer" },
  answer: "I verified the report.",
  runId: "run_reviewer_1",
};
const askCall = (extra: Partial<StudioNodeToolCall>): StudioNodeToolCall => ({
  callId: "ask-1",
  toolName: "ask_agent",
  source: "model",
  tag: null,
  status: "succeeded",
  startedAt: at,
  durationMs: 40,
  progress: [],
  error: null,
  arguments: { agent: "reviewer", request: QUESTION },
  ...extra,
});
const steps = [
  { nodeId: "input", kind: "input", status: "succeeded", input: "Is the report ready?" },
  { nodeId: "planner", kind: "agent", status: "succeeded" },
] as unknown as StudioRunView["steps"];
const view = (extra: Partial<StudioRunView>): StudioRunView => ({
  id: "run_planner_1",
  workflowId: "planner",
  traceId: "t1",
  status: "succeeded",
  createdAt: at,
  updatedAt: at,
  startedAt: at,
  endedAt: at,
  output: "Planner: I verified the report.",
  supersteps: 2,
  steps,
  checkpoints: [],
  threadId: "thread_1",
  entryId: "planner",
  ...extra,
});
const props = (
  shown: StudioRunView,
  status: TurnViewProps["record"]["status"] = "succeeded",
): TurnViewProps => {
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
  held.calls.clear();
  held.reads = [];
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

describe("a thread turn shows the asks its run made", () => {
  it("shows an answered ask with no click: the asked agent, the question, done, the answer and the asked run's link", async () => {
    held.calls.set("planner", [
      { kind: "tool", seq: 3, at, call: askCall({ result: RESULT, ask: DONE }) },
    ]);
    await show(
      props(
        view({ askCalls: [{ callId: "ask-1", toolName: "ask_agent", ask: DONE, result: RESULT }] }),
      ),
    );
    const asks = host.querySelector('[data-testid="turn-asks"]');
    expect(asks).not.toBeNull();
    const rows = asks!.querySelectorAll('[data-testid="chat-ask"]');
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.getAttribute("data-state")).toBe("done");
    expect(row.textContent).toContain("Answered by Reviewer");
    expect(row.querySelector('[data-testid="chat-ask-question"]')?.textContent).toBe(
      `“${QUESTION}”`,
    );
    expect(row.querySelector('[data-testid="chat-ask-answer"]')?.textContent).toBe(
      'Reviewer: "I verified the report."',
    );
    const link = row.querySelector<HTMLAnchorElement>('[data-testid="asked-run-link"]');
    expect(link?.textContent).toBe("Open Reviewer's run");
    expect(link?.getAttribute("data-run-id")).toBe("run_reviewer_1");
    expect(link?.getAttribute("href")).toContain("run_reviewer_1");
    expect(held.reads).toEqual(["run_planner_1:planner"]);
    // An answered row offers no button (a waiting row offers Steer: turn-asks-steer-red.test.tsx).
    expect(asks!.querySelectorAll("button")).toHaveLength(0);
  });

  it("shows an ask still waiting while the turn runs, from the run view's pending ask", async () => {
    held.calls.set("planner", [
      {
        kind: "tool",
        seq: 3,
        at,
        call: askCall({ status: "running", askWait: { timeoutMs: 30_000, limit: null } }),
      },
    ]);
    await show(
      props(
        view({
          status: "running",
          endedAt: null,
          output: null,
          pendingAsks: [{ callId: "ask-1", agentId: "reviewer", runId: null }],
        }),
        "running",
      ),
    );
    const row = host.querySelector('[data-testid="turn-asks"] [data-testid="chat-ask"]');
    expect(row?.getAttribute("data-state")).toBe("waiting");
    expect(row?.textContent).toContain("Asked Reviewer · waiting (30.0 s limit)");
  });

  it("shows a failed ask as no answer", async () => {
    const failed: StudioAskOutcome = {
      ...DONE,
      status: "failed",
      code: "ask_target_failed",
      runId: "run_reviewer_2",
    };
    held.calls.set("planner", [
      {
        kind: "tool",
        seq: 3,
        at,
        call: askCall({
          result: { askId: "ask_1", status: "failed", agent: { id: "reviewer", name: "Reviewer" } },
          ask: failed,
        }),
      },
    ]);
    await show(
      props(view({ askCalls: [{ callId: "ask-1", toolName: "ask_agent", ask: failed }] })),
    );
    const row = host.querySelector('[data-testid="turn-asks"] [data-testid="chat-ask"]');
    expect(row?.getAttribute("data-state")).toBe("failed");
    expect(row?.textContent).toContain("No answer from Reviewer · ask_target_failed");
  });

  it("keeps the recorded asks when the step's calls list none: who, how it went, the answer and the link", async () => {
    await show(
      props(
        view({ askCalls: [{ callId: "ask-1", toolName: "ask_agent", ask: DONE, result: RESULT }] }),
      ),
    );
    const row = host.querySelector('[data-testid="turn-asks"] [data-testid="chat-ask"]');
    expect(row?.textContent).toContain("Answered by Reviewer");
    expect(row?.querySelector('[data-testid="chat-ask-answer"]')?.textContent).toBe(
      'Reviewer: "I verified the report."',
    );
    expect(row?.querySelector('[data-testid="asked-run-link"]')?.getAttribute("data-run-id")).toBe(
      "run_reviewer_1",
    );
  });

  it("a turn whose run asked no one reads no calls and shows no ask rows", async () => {
    await show(props(view({})));
    expect(host.querySelector('[data-testid="turn-asks"]')).toBeNull();
    expect(held.reads).toEqual([]);
  });
});
