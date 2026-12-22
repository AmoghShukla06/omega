// @vitest-environment jsdom
// step 6: a succeeded turn's row in the conversation list says how the turn's asks settled, from the same
// trace-tree read that gives its subagents: "Turn complete · 2 asks answered
// (1 collected later); 1 refused by policy; 1 not sent (limit reached)", "Turn complete · 1 ask still open (...)",
// and plain "Done" while that tree is not
// read. An ask a later turn collected reads "1 collected" on its own turn, apart from that turn's answers.
// Only the turn's own ask calls count (a node with a childRunId was made by a child workflow). Component test with the
// trace tree mocked: not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioAskOutcome, StudioSubagent, StudioThread } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ trees: new Map<string, { nodes: unknown[]; subagents: unknown[] } | "unread">() }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({ getRun: () => Promise.reject(new Error("the run is not read in this test")) })
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn((_api: unknown, runId: string) => {
    const tree = held.trees.get(runId);
    if (tree === "unread") return new Promise(() => undefined);
    return Promise.resolve({ runId, status: "succeeded", live: false, endedAt: "2026-11-27T10:00:30.000Z", subagents: tree?.subagents ?? [], nodes: tree?.nodes ?? [] });
  })
}));

const { ThreadRow } = await import("./ThreadRow.js");
const { railThread } = await import("./shown-thread.js");

const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: "run_desk_1", open: false, ...extra
});
const askNode = (callId: string, toolName: string, ask: StudioAskOutcome | undefined, extra: Record<string, unknown> = {}) => ({
  id: `tool:${callId}`, kind: "tool", parentId: "step:trip-planner:1", nodeId: "trip-planner", occurrence: 1, status: "succeeded",
  startedAt: "2026-11-27T10:00:01.000Z", endedAt: "2026-11-27T10:00:02.000Z", offsetMs: 1000, durationMs: 1000, ...extra,
  call: { callId, toolName, source: "model", tag: null, status: "succeeded", startedAt: "2026-11-27T10:00:01.000Z", durationMs: 1000, progress: [], error: null,
    arguments: toolName === "ask_agent_result" ? { askId: "ask_1" } : { agent: "travel-desk", request: "Lisbon?" }, ...(ask === undefined ? {} : { ask }) }
});
const COLLECTED = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: false, collectedBy: { callId: "collect-1", afterMs: 9_300 } });
const WALK_NODES = [
  { id: "step:trip-planner:1", kind: "step", parentId: null, nodeId: "trip-planner", occurrence: 1, status: "succeeded" },
  askNode("ask-1", "ask_agent", COLLECTED),
  askNode("ask-2", "ask_agent", outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll", runId: null })),
  askNode("ask-3", "ask_agent", outcome({ sent: 2, runId: "run_desk_3" })),
  askNode("collect-1", "ask_agent_result", outcome({ sent: 2 })),
  askNode("ask-5", "ask_agent", outcome({ status: "not_sent", code: "ask_run_limit", sent: 2, limit: 2, runId: null })),
  // A child workflow's own ask: not this turn's.
  askNode("ask-child", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true }), { childRunId: "wf_child" })
];

const thread = (runId: string) => ({
  id: `thread_${runId}`, name: "Lisbon trip", entryId: "trip-planner", metadata: {}, status: "idle", runs: [{ id: runId, status: "succeeded", toolCallWaiting: false }],
  runCount: 1, lastRunId: runId, lastRunStatus: "succeeded", createdAt: "2026-11-27T10:00:00.000Z", updatedAt: "2026-11-27T10:00:30.000Z"
}) as unknown as StudioThread;
function child(extra: Partial<StudioSubagent>): StudioSubagent {
  return { id: "s_1", sessionId: "s_1", parentSessionId: null, task: "Task", profileName: "Reviewer", runtime: "shell", status: "interrupted",
    startedAt: "2026-11-27T10:00:01.000Z", endedAt: null, durationMs: null, exitCode: null, code: null, message: null, childRunId: null,
    outputPreview: null, outputRecorded: false, startedByTool: true, children: [], ...extra };
}

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; held.trees.clear();
  vi.useRealTimers();
});
async function flush(): Promise<void> {
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
}
async function render(runId: string): Promise<{ run: () => string; status: () => string }> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const noop = vi.fn();
  await act(async () => {
    root!.render(
      <ul>
        <ThreadRow shown={railThread(thread(runId), new Set())} current currentRunId={runId} showEntry={false} openThread={noop} openRun={noop}
          rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} />
      </ul>
    );
  });
  await flush();
  return {
    run: () => host!.querySelector('[data-testid="thread-run"]')!.textContent ?? "",
    status: () => host!.querySelector('[data-testid="thread-status"]')!.textContent ?? ""
  };
}

describe("step 6: a done turn in the conversation list says how its asks settled", () => {
  it("step 6: a turn whose asks all settled reads Turn complete · 2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached) on its row only", async () => {
    held.trees.set("run_walk", { nodes: WALK_NODES, subagents: [] });
    const { run, status } = await render("run_walk");
    expect(run()).toContain("Turn complete · 2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)");
    expect(status()).toBe("Done");
  });

  it("step 6: a turn with an ask left open reads Turn complete · 1 ask still open (...)", async () => {
    held.trees.set("run_open", { subagents: [], nodes: [
      askNode("ask-1", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true })),
      askNode("ask-3", "ask_agent", outcome({ sent: 2, runId: "run_desk_3" }))
    ] });
    const { run, status } = await render("run_open");
    expect(run()).toContain("Turn complete · 1 ask still open (1 answered)");
    expect(status()).toBe("Done");
  });

  it("step 6: while the turn's tree is not read, its done look reads Done, not Checking subagents", async () => {
    held.trees.set("run_unread", "unread");
    const { run, status } = await render("run_unread");
    expect(run()).toContain("Done");
    expect(run()).not.toContain("Checking");
    expect(status()).toContain("Done");
    expect(status()).not.toContain("Checking");
  });

  it("step 6: a turn with no ask calls reads Done as before, and subagent words follow the ask words", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date("2026-11-27T10:00:31.000Z"));
    held.trees.set("run_plain", { nodes: [], subagents: [] });
    const plain = await render("run_plain");
    expect(plain.run()).toContain("Done");
    expect(plain.run()).not.toContain("asks");
    await act(async () => { root!.unmount(); });
    host?.remove(); root = undefined;
    held.trees.set("run_child", { nodes: [askNode("ask-3", "ask_agent", outcome({}))], subagents: [child({})] });
    const busy = await render("run_child");
    expect(busy.run()).toContain("Turn complete · 1 ask answered · 1 subagent running");
  });
});

describe("an earlier turn's ask a later turn collected", () => {
  const twoTurns = (runIds: readonly string[], statuses: Readonly<Record<string, string>> = {}) => ({
    ...thread(runIds.at(-1)!), id: "thread_later", runs: runIds.map((id) => ({ id, status: statuses[id] ?? "succeeded", toolCallWaiting: false })), runCount: runIds.length
  }) as unknown as StudioThread;
  const draw = async (runIds: readonly string[], statuses: Readonly<Record<string, string>> = {}) => {
    const noop = vi.fn();
    await act(async () => {
      root!.render(
        <ul>
          <ThreadRow shown={railThread(twoTurns(runIds, statuses), new Set())} current currentRunId={runIds.at(-1)} showEntry={false} openThread={noop} openRun={noop}
            rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} />
        </ul>
      );
    });
    await flush();
  };
  const turnText = (runId: string) => host!.querySelector(`[data-testid="thread-run"][data-run-id="${runId}"]`)?.textContent ?? "";

  it("is read again when the later turn ends, and reads collected, not left open", async () => {
    held.trees.set("run_first", { subagents: [], nodes: [
      askNode("ask-1", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true })),
      askNode("ask-3", "ask_agent", outcome({ sent: 2, runId: "run_desk_3" }))
    ] });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await draw(["run_first"]);
    expect(turnText("run_first")).toContain("Turn complete · 1 ask still open (1 answered)");

    // The next turn collects the first turn's open ask; the server's tree of the first turn then shows it collected.
    held.trees.set("run_first", { subagents: [], nodes: [
      askNode("ask-1", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: false, collectedBy: { callId: "collect-9", afterMs: 40_000 } })),
      askNode("ask-3", "ask_agent", outcome({ sent: 2, runId: "run_desk_3" }))
    ] });
    held.trees.set("run_second", { subagents: [], nodes: [askNode("collect-9", "ask_agent_result", outcome({ sent: 2 }))] });
    await draw(["run_first", "run_second"]);
    expect(turnText("run_first")).toContain("Turn complete · 1 ask answered; 1 collected");
    expect(turnText("run_first")).not.toContain("still open");
    expect(turnText("run_second")).toContain("Turn complete · 1 ask answered (1 collected later)");
  });

  const OPEN_FIRST = { subagents: [], nodes: [
    askNode("ask-1", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true })),
    askNode("ask-3", "ask_agent", outcome({ sent: 2, runId: "run_desk_3" }))
  ] };
  const COLLECTED_FIRST = { subagents: [], nodes: [
    askNode("ask-1", "ask_agent", outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: false, collectedBy: { callId: "collect-9", afterMs: 40_000 } })),
    askNode("ask-3", "ask_agent", outcome({ sent: 2, runId: "run_desk_3" }))
  ] };
  const start = async () => {
    held.trees.set("run_first", OPEN_FIRST);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await draw(["run_first"]);
    expect(turnText("run_first")).toContain("Turn complete · 1 ask still open (1 answered)");
    held.trees.set("run_first", COLLECTED_FIRST);
  };

  for (const ended of ["failed", "cancelled"]) {
    it(`is read again when the later turn that collected it ends ${ended}`, async () => {
      await start();
      await draw(["run_first", "run_second"], { run_second: "running" });
      expect(turnText("run_first")).toContain("still open");
      await draw(["run_first", "run_second"], { run_second: ended });
      expect(turnText("run_first")).toContain("Turn complete · 1 ask answered; 1 collected");
      expect(turnText("run_first")).not.toContain("still open");
    });
  }

  it("is read again, once, when the chat sees a later turn collect it while that turn runs", async () => {
    const { getRunTraceTree } = await import("@omega/studio-protocol/client");
    const { askCollectedLater } = await import("./turn-subagents.js");
    await start();
    await draw(["run_first", "run_second"], { run_second: "running" });
    const reads = vi.mocked(getRunTraceTree).mock.calls.length;
    await act(async () => { askCollectedLater(["run_first"]); });
    await flush();
    expect(turnText("run_first")).toContain("Turn complete · 1 ask answered; 1 collected");
    expect(vi.mocked(getRunTraceTree).mock.calls.length).toBe(reads + 1);
    await act(async () => { askCollectedLater(["run_first"]); });
    await flush();
    expect(vi.mocked(getRunTraceTree).mock.calls.length).toBe(reads + 1);
  });
});
