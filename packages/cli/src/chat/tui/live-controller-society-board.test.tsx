/**
 * Society Watch's board (Ctrl-A) on the real controller, on every route that runs a society: the fixed society, the
 * elastic one, `delegate_to_society`, and a task tree's society and elastic nodes. The board must hold every member the
 * forwarded trees hold (what the watch showed before it had a board), and the overlay must show them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { SocietyWatchOverlay } from "./components/SocietyWatchOverlay.js";
import { tuiSocietyControlOf } from "./society-control.js";
import { SocietyTurnBoard } from "./society-turn-board.js";
import { EMPTY_WATCH_LEDGER, foldSocietyWatch } from "./society-watch-ledger.js";
import { defaultTuiTheme } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const TASK = "wire omega chat organism through memory, tools, society, and task distribution";
const TREE = JSON.stringify({
  mode: "tree",
  rationale: "Research first, then integrate.",
  nodes: [
    {
      id: "inspect",
      title: "Inspect the seams",
      objective: "Inspect memory, society, tool, and task distribution seams.",
      role: "researcher",
      dependsOn: [],
      successCriteria: ["Seams are identified."],
      expectedEvidence: ["file references"],
    },
    {
      id: "integrate",
      title: "Integrate the organism",
      objective: "Integrate evidence with elastic society and task distribution.",
      role: "integrator",
      dependsOn: ["inspect"],
      successCriteria: ["Integration uses durable receipts."],
      expectedEvidence: ["task-tree receipt"],
    },
  ],
});

/** Answers every planner, member and joiner; the chat agent calls `mainCall` once, then answers. */
class RouteProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly mainCall?: Omit<ToolCall, "id">) {}
  private called = false;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (JSON.stringify(request.messages).includes("VERDICT:"))
      return {
        content:
          'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
      };
    const agent = request.agent.id;
    if (agent === "chat-metacognition-monitor")
      return { content: JSON.stringify({ confidence: 0.8, rationale: "on track" }) };
    if (agent === "omega-chat-task-planner") return { content: TREE };
    if (agent === "society-emergence-orchestrator")
      return { content: '{"fitScore": 80, "rationale": "fits"}' };
    if (agent === "elastic-decomposer")
      return { content: JSON.stringify(["Inspect the first part.", "Inspect the second part."]) };
    if (
      this.mainCall !== undefined &&
      !this.called &&
      request.tools?.some((tool) => tool.name === this.mainCall!.name) === true &&
      !agent.startsWith("chat-s")
    ) {
      this.called = true;
      return { content: "", toolCalls: [{ id: "main-call-1", ...this.mainCall }] };
    }
    return { content: "A short, finished contribution with its evidence." };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (typeof response.content === "string" && response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const { render, cleanup } = createTrackedInkRenderer();

describe("Society Watch's board holds every member, on every route", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    cleanup();
    vi.unstubAllEnvs();
    await (controller?.shutdown?.() ?? Promise.resolve(controller?.stop()));
    controller = undefined;
    if (ws !== undefined)
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    ws = undefined;
  });

  /** One turn on the real controller: the board its events make, the members its trees held, and the controls' answer. */
  async function turn(provider: ModelProvider, mode: string, prompt: string) {
    ws = await mkdtemp(path.join(tmpdir(), "omega-society-board-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    vi.stubEnv("OMEGA_HOME", path.join(ws, ".omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(ws, ".omega-home", "brain"));
    recordDirectoryTrustDecision({
      workspaceRoot: ws,
      decision: "trusted",
      sessionId: "fixture-trusted",
      env: process.env,
    });
    const live = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: [
        "--model",
        "fixture",
        "--max-retries",
        "0",
        "--no-society-auto",
        "--no-society-roster-seed",
      ],
      workspaceRoot: ws,
    });
    controller = live;
    const board = new SocietyTurnBoard();
    let ledger = EMPTY_WATCH_LEDGER;
    const status: Partial<TuiStatus>[] = [];
    const controls = new Set<boolean | undefined>();
    const handlers: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onModelOptions: () => {},
      onExit: () => {},
      onStatus: (next) => status.push(next),
      onApproval: (request) => {
        void live.resolveApproval(request.id, "once");
      },
      onSocietyTree: (tree) => {
        if (tree !== undefined) ledger = foldSocietyWatch(ledger, tree);
      },
      onSocietyBoardEvent: (event) => {
        board.apply(event);
        controls.add(tuiSocietyControlOf(live)?.available?.());
      },
    };
    await live.start(handlers);
    live.setWorkflowMode?.(mode as never);
    live.submit(prompt);
    await vi.waitFor(
      () =>
        expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(
          true,
        ),
      { timeout: 45_000 },
    );
    return { board: board.model, ledger, controls: [...controls] };
  }

  const COMPARE = "compare three caching strategies, then draft a plan, then list the risks";
  it.each([
    {
      route: "the fixed society",
      mode: "society",
      prompt: COMPARE,
      call: undefined,
      controlled: true,
    },
    {
      route: "the elastic society",
      mode: "elastic",
      prompt: COMPARE,
      call: undefined,
      controlled: false,
    },
    {
      route: "delegate_to_society",
      mode: "direct",
      prompt: `Call delegate_to_society for this: ${COMPARE}`,
      call: { name: "delegate_to_society", arguments: { task: COMPARE } },
      controlled: false,
    },
    {
      route: "a task tree's society nodes",
      mode: "society",
      prompt: TASK,
      call: { name: "run_task_tree", arguments: { task: TASK, maxLaunches: 1 } },
      controlled: false,
    },
    {
      route: "a task tree's elastic nodes",
      mode: "elastic",
      prompt: TASK,
      call: { name: "run_task_tree", arguments: { task: TASK, maxLaunches: 1 } },
      controlled: false,
    },
  ])(
    "$route",
    async ({ mode, prompt, call, controlled }) => {
      const { board, ledger, controls } = await turn(new RouteProvider(call), mode, prompt);
      expect(ledger.order.length).toBeGreaterThan(0);
      // A member of a later run in the turn has its run's number after the id the trees use.
      const named = new Set(
        [...board.members.keys()].map((id) => id.replace(/ \(run \d+\)$/u, "")),
      );
      expect([...named].sort()).toEqual([...ledger.order].sort());
      for (const member of board.members.values()) {
        expect(member.task).not.toBeNull();
        expect(member.status).toBe("ok");
      }
      const frame =
        render(
          <SocietyWatchOverlay
            theme={defaultTuiTheme}
            board={board}
            ledger={EMPTY_WATCH_LEDGER}
            onClose={() => {}}
          />,
        ).lastFrame() ?? "";
      expect(frame).not.toContain("still forming");
      expect(frame).toContain(`${board.members.size} done`);
      // Only the fixed society takes Watch's controls; on the other routes they say so.
      expect(controls).toEqual([controlled]);
    },
    60_000,
  );
});
