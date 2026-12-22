import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { foldSocietyTree } from "../../society/fold-tree.js";
import type { SocietyEvent } from "../../society/contract.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "fixture",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: true,
  statusLabel: "society: working",
};
const CTRL_A = "\u0001";
const CTRL_C = "\u0003";
const TREE: SocietyEvent[] = [
  { kind: "plan", nodeId: "root", title: "research the market" },
  {
    kind: "agent.start",
    nodeId: "root",
    agentId: "researcher",
    label: "web-scout",
    task: "scan the market",
  },
];

async function open(): Promise<{
  readonly handlers: TuiEventHandlers;
  readonly stdin: { write(data: string): void };
  readonly frame: () => string;
}> {
  let handlers!: TuiEventHandlers;
  const controller = {
    start(h: TuiEventHandlers) {
      handlers = h;
      h.onStatus(STATUS);
    },
    submit() {},
    interrupt: vi.fn(),
    resolveApproval() {},
    stop() {},
  } as unknown as ChatTuiController;
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
  );
  await vi.waitFor(() => expect(handlers).toBeDefined());
  handlers.onSocietyTree?.(foldSocietyTree(TREE));
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/member(s)? working/));
  return { handlers, stdin, frame: () => lastFrame() ?? "" };
}

describe("Society Watch in the app", () => {
  it("shows both societies of a turn whose events interleave, and Ctrl-C closes it while they run", async () => {
    const { handlers, stdin, frame } = await open();
    for (const [sequence, memberId] of [
      [0, "researcher"],
      [1, "critic"],
    ] as const)
      for (const runId of ["lane-a", "lane-b"]) {
        handlers.onSocietyBoardEvent?.({
          protocol: "omega-society-tree-event/v0",
          runId,
          sequence,
          timestamp: new Date().toISOString(),
          kind: "agent.task.delegated",
          nodeId: "root",
          metadata: { memberId, objective: "scan" },
        });
      }
    stdin.write(CTRL_A);
    await vi.waitFor(() => {
      expect(frame()).toContain("society board");
      expect(frame()).toContain("4 running");
      expect(frame()).toContain("team root (run 2)");
    });
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(frame()).not.toContain("society board"));
    expect(frame()).toMatch(/member(s)? working/);
  });

  it("shows the members of a run whose controller sends trees but no board events, and Ctrl-C closes that too", async () => {
    const { stdin, frame } = await open();
    stdin.write(CTRL_A);
    await vi.waitFor(() => expect(frame()).toContain("scan the market"));
    expect(frame()).toContain("member 1/1");
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(frame()).not.toContain("member 1/1"));
  });
});
