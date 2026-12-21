// @vitest-environment jsdom
// Round 11 of the subagent tree, the conversation list (check C2): a conversation row whose turn ended with a child
// still running reads "Done · 1 subagent running" once its trace tree is read, and plain "Done" (not "Checking
// subagents", step 6) while that read is held; and every listed conversation counts its running children, not
// only the one being viewed (also on a fresh mount, as after a reload). Component test with the trace tree mocked per turn, its reads held, then released: not
// browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent, StudioThread } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ byRun: {} as Record<string, unknown[]>, hold: false, waiting: [] as (() => void)[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    if (held.hold) await new Promise<void>((resolve) => { held.waiting.push(resolve); });
    return { runId, status: "succeeded", live: false, endedAt: "2026-11-25T10:00:09.000Z", subagents: held.byRun[runId] ?? [], nodes: [] };
  })
}));

const { ThreadRow } = await import("./ThreadRow.js");
const { railThread } = await import("./shown-thread.js");

// The child started a few seconds before "now" and has not ended: it runs within its follow window.
const NOW = Date.parse("2026-11-25T10:00:31.000Z");
function child(): StudioSubagent {
  return { id: "s_1", sessionId: "s_1", parentSessionId: null, task: "Task", profileName: "Reviewer", runtime: "shell", status: "interrupted",
    startedAt: "2026-11-25T10:00:01.000Z", endedAt: null, durationMs: null, exitCode: null, code: null, message: null, childRunId: null,
    outputPreview: null, outputRecorded: false, startedByTool: true, children: [] };
}
function threadOf(id: string, runs: readonly { readonly id: string; readonly status: string }[]): StudioThread {
  const last = runs.at(-1)!;
  return {
    id, name: `Conversation ${id}`, entryId: "lead", metadata: {}, status: last.status === "running" ? "busy" : "idle",
    runs: runs.map((run) => ({ ...run, toolCallWaiting: false })), runCount: runs.length, lastRunId: last.id, lastRunStatus: last.status,
    createdAt: "2026-11-25T10:00:00.000Z", updatedAt: "2026-11-25T10:00:09.000Z"
  } as unknown as StudioThread;
}

let root: Root | undefined;
let host: HTMLElement | undefined;
let seen: string[] = [];
let observer: MutationObserver | undefined;
afterEach(async () => {
  observer?.disconnect(); observer = undefined;
  for (const resolve of held.waiting.splice(0)) resolve();
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; held.byRun = {}; held.hold = false; seen = [];
  vi.useRealTimers();
});
async function flush(): Promise<void> {
  for (let tick = 0; tick < 6; tick += 1) await act(async () => { await Promise.resolve(); });
}
const statusText = (threadId: string) =>
  host?.querySelector<HTMLElement>(`[data-testid="thread-row"][data-thread-id="${threadId}"] [data-testid="thread-status"]`)?.textContent ?? "";
/** Every text the thread's status line shows, in order: recorded on each DOM change, so a paint between reads is caught. */
function watch(threadId: string): void {
  observer = new MutationObserver(() => { const text = statusText(threadId); if (seen.at(-1) !== text) seen.push(text); });
  observer.observe(host!, { subtree: true, childList: true, characterData: true, attributes: true });
}
async function render(rows: readonly { readonly thread: StudioThread; readonly current: boolean }[]): Promise<void> {
  if (host === undefined) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  const noop = vi.fn();
  await act(async () => {
    root!.render(
      <ul>
        {rows.map(({ thread, current }) => (
          <ThreadRow key={thread.id} shown={railThread(thread, new Set())} current={current} currentRunId={current ? thread.lastRunId ?? undefined : undefined}
            showEntry={false} openThread={noop} openRun={noop} rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} />
        ))}
      </ul>
    );
  });
}
async function release(): Promise<void> {
  held.hold = false;
  for (const resolve of held.waiting.splice(0)) resolve();
  await flush();
}
const plainDone = (text: string) => /\bDone\b/.test(text) && !text.includes("subagent running");
/** The look step 6 removed: a wait mark in place of the done look while the tree is not read. */
const checking = (text: string) => text.includes("Checking");

describe("the conversation row paints the running count together with Done (C2, part 1)", () => {
  it("TR11-NO-FLASH-TURN-ENDS: the row of a turn that ends with a child running reads Done while the read is held, then the count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    held.byRun = { run_1: [child()] };
    await render([{ thread: threadOf("thread_a", [{ id: "run_1", status: "running" }]), current: true }]);
    await flush();
    watch("thread_a");
    held.hold = true;
    await render([{ thread: threadOf("thread_a", [{ id: "run_1", status: "succeeded" }]), current: true }]);
    await flush();
    expect(plainDone(statusText("thread_a")), `while the read is held the row reads "${statusText("thread_a")}"`).toBe(true);
    await release();
    expect(statusText("thread_a")).toContain("Done · 1 subagent running");
    expect(seen.filter(checking), `texts painted: ${JSON.stringify(seen)}`).toEqual([]);
  });

  it("TR11-NO-FLASH-FIRST-PAINT: a row mounted with a turn that already ended, child running, paints Done from the first paint, then the count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    held.byRun = { run_1: [child()] };
    held.hold = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    watch("thread_a");
    await render([{ thread: threadOf("thread_a", [{ id: "run_1", status: "succeeded" }]), current: true }]);
    await flush();
    // Done from the first paint (with the count when an earlier read of the turn is kept), not a wait mark.
    expect(statusText("thread_a"), "before the read lands").toContain("Done");
    expect(checking(statusText("thread_a")), `before the read lands the row reads "${statusText("thread_a")}"`).toBe(false);
    await release();
    expect(statusText("thread_a")).toContain("Done · 1 subagent running");
    expect(seen.filter(checking), `texts painted: ${JSON.stringify(seen)}`).toEqual([]);
  });
});

describe("every listed conversation counts its running children (C2, part 2)", () => {
  it("TR11-NONCURRENT-COUNT: a conversation that is not being viewed reads Done · 1 subagent running while its child runs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    held.byRun = { run_a: [child()] };
    await render([
      { thread: threadOf("thread_a", [{ id: "run_a", status: "succeeded" }]), current: false },
      { thread: threadOf("thread_b", [{ id: "run_b", status: "succeeded" }]), current: true }
    ]);
    await flush();
    expect(statusText("thread_a")).toContain("Done · 1 subagent running");
    expect(statusText("thread_b")).toBe("Done");
  });

  it("TR11-NONCURRENT-RELOAD: on a fresh mount with no conversation viewed, a conversation with a running child reads the count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    held.byRun = { run_a: [child()] };
    await render([{ thread: threadOf("thread_a", [{ id: "run_a", status: "succeeded" }]), current: false }]);
    await flush();
    expect(statusText("thread_a")).toContain("Done · 1 subagent running");
  });
});

describe("controls", () => {
  it("TR11-CONTROL-NO-CHILD: a conversation with no running child reads Done, viewed or not", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    await render([
      { thread: threadOf("thread_a", [{ id: "run_a", status: "succeeded" }]), current: false },
      { thread: threadOf("thread_b", [{ id: "run_b", status: "succeeded" }]), current: true }
    ]);
    await flush();
    expect(statusText("thread_a")).toBe("Done");
    expect(statusText("thread_b")).toBe("Done");
  });

  it("TR11-CONTROL-CURRENT: the conversation being viewed keeps its running count (r10)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    held.byRun = { run_a: [child()] };
    await render([{ thread: threadOf("thread_a", [{ id: "run_a", status: "succeeded" }]), current: true }]);
    await flush();
    expect(statusText("thread_a")).toContain("Done · 1 subagent running");
  });
});
