/**
 * Settle lane — the App's queue semantics at the edges of a busy period.
 *
 * The rule under test (documented at the App's drain effect):
 *   - only a genuine end of a busy period drains, ONE item at a time: a turn's settle frame
 *     (`settledTurn`) or the startup ready frame (`sessionReady`);
 *   - an interrupt — Esc OR Ctrl-C — never runs held work: queued follow-ups and pending steers
 *     come back into the composer as editable text, so nothing is lost and nothing fires later
 *     behind the user's back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createTuiTurnQueue, type TuiTurnQueue } from "./turn-queue.js";
import {
  createSteerRegistry,
  formatSteerIdleNotice,
  formatSteerRegisteredReceipt,
  type SteerTarget,
  type TuiSteerAck,
} from "../steer-delivery.js";
import {
  HIGH_PRESSURE_PROMPT_TOKENS,
  buildFoldableHistory,
  collector,
  createPressureController,
  lastUserText,
  runSettleCleanups,
  type SettleCollector,
} from "./settle-fixture.test-helper.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers, TuiStatus } from "./types.js";

/** Tests must never read the developer's real home (saved logins reorder the auth menu). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => {
  cleanup();
  await runSettleCleanups();
});

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

/**
 * A controller with the live controller's queue + steering surface and explicit hooks for the
 * frames under test. `boot` decides whether start() leaves the HUD "starting" (busy) like the live
 * controller does while its runtime resolves.
 */
function createSettleController(turnQueue: TuiTurnQueue, boot: "ready" | "starting"): {
  readonly controller: ChatTuiController;
  readonly submitted: string[];
  readonly emit: (status: Partial<TuiStatus>) => void;
  readonly approval: (request: TuiApprovalRequest) => void;
} {
  let h: TuiEventHandlers | undefined;
  let busy = false;
  const submitted: string[] = [];
  const registry = createSteerRegistry();
  const reg = (target: SteerTarget, text: string, display?: string): TuiSteerAck => {
    const body = text.trim();
    if (body.length === 0 || !busy) { return { registered: false, receipt: formatSteerIdleNotice() }; }
    registry.register({ ownerId: 1, text: body, ...(display !== undefined ? { display } : {}), target, nowMs: 0 });
    return { registered: true, receipt: formatSteerRegisteredReceipt(target) };
  };
  const controller = {
    turnQueue,
    start(handlers: TuiEventHandlers) {
      h = handlers;
      busy = boot === "starting";
      handlers.onStatus(boot === "starting" ? { statusLabel: "starting", busy: true } : { statusLabel: "ready", busy: false });
    },
    submit(text: string) { submitted.push(text); busy = true; h?.onStatus({ busy: true, statusLabel: "agent working" }); },
    interrupt() { busy = false; h?.onStatus({ busy: false, statusLabel: "interrupted" }); },
    resolveApproval() {},
    stop() {},
    steer: (text: string, display?: string) => reg({ kind: "turn" }, text, display),
    steerMember: (role: string, text: string, display?: string) => reg({ kind: "society", role }, text, display),
    takePendingSteers: () => registry.flush().map((s) => s.text),
  };
  return {
    controller: controller as unknown as ChatTuiController,
    submitted,
    approval: (request) => h?.onApproval(request),
    emit: (status) => {
      if (status.busy !== undefined) { busy = status.busy; }
      h?.onStatus(status);
    },
  };
}

describe("settle lane — startup ready frame drains what was typed while starting", () => {
  it("a message queued during startup runs on the sessionReady frame", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, submitted, emit } = createSettleController(turnQueue, "starting");
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/starting/i));
    stdin.write("hello before ready");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello before ready"));
    stdin.write("\r");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    expect(submitted).toEqual([]);

    emit({ busy: false, statusLabel: "ready", sessionReady: true });

    await vi.waitFor(() => expect(submitted).toEqual(["hello before ready"]));
    expect(turnQueue.size()).toBe(0);
  });

  it("a bare busy:false edge (no settle, no sessionReady) still never drains", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, submitted, emit } = createSettleController(turnQueue, "starting");
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/starting/i));
    stdin.write("held item");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("held item"));
    stdin.write("\r");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));

    emit({ busy: false, statusLabel: "ready" });
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(submitted).toEqual([]);
    expect(turnQueue.size()).toBe(1);
  });
});

describe("settle lane — Ctrl-C and Esc hold the queue the same way", () => {
  it("Ctrl-C while busy returns queued follow-ups to the composer instead of stranding them", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, submitted, emit } = createSettleController(turnQueue, "ready");
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("first job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/working/i));
    stdin.write("queued follow-up");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("queued follow-up"));
    stdin.write("\r");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));

    stdin.write("\u0003"); // Ctrl-C

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("interrupted"));
    await vi.waitFor(() => {
      expect(turnQueue.size()).toBe(0);
      // Back in the composer as editable text (not in the ⏳ panel).
      expect(lastFrame() ?? "").toContain("queued follow-up");
      expect(lastFrame() ?? "").not.toContain("⏳ 1. queued follow-up");
    });

    // A later genuine settle has nothing held to run out of order.
    emit({ busy: true, statusLabel: "agent working" });
    emit({ busy: false, statusLabel: "ready", settledTurn: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(submitted).toEqual(["first job"]);
  });
});

describe("settle lane — a recurring schedule cannot pile up queued turns", () => {
  it("a fire whose prompt is already queued is coalesced into it (one pending copy per prompt)", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, submitted } = createSettleController(turnQueue, "ready");
    let fire: ((prompt: string) => void) | undefined;
    (controller as unknown as { onScheduledFire: (cb: (prompt: string) => void) => void }).onScheduledFire = (cb) => { fire = cb; };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(fire).toBeDefined());
    stdin.write("long job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("long job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/working/i));

    // `/schedule every 30s …` firing three times during one long turn.
    fire!("check the build");
    fire!("check the build");
    fire!("check the build");
    fire!("summarize inbox");

    expect(turnQueue.snapshot().items.map((item) => item.input)).toEqual(["check the build", "summarize inbox"]);
    expect(submitted).toEqual(["long job"]);
  });
});

describe("/schedule — a fire already queued and the session-only receipt", () => {
  type Fire = (prompt: string, origin: "scheduled", taskId: string) => void;
  /** The schedule surface of the live controller over the App's queue: cancel drops that task's queued fire. */
  function withSchedules(controller: ChatTuiController, turnQueue: TuiTurnQueue, sessionOnly: boolean): { readonly fire: () => Fire | undefined } {
    let fire: Fire | undefined;
    Object.assign(controller, {
      onScheduledFire: (cb: Fire) => { fire = cb; },
      listScheduledTasks: () => [],
      cancelScheduledTask: (id: string) => { turnQueue.removeScheduled(id); return true; },
      scheduleTask: async (spec: { prompt: string; trigger: unknown }) => ({ id: "sch_new", prompt: spec.prompt, trigger: spec.trigger, status: "pending", createdAt: 0, fireCount: 0 }),
      schedulesSessionOnly: () => sessionOnly,
    });
    return { fire: () => fire };
  }

  it("/schedule cancel takes the task's queued fire out of the queue; other queued items stay", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, submitted, emit } = createSettleController(turnQueue, "ready");
    const { fire } = withSchedules(controller, turnQueue, false);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(fire()).toBeDefined());
    stdin.write("long job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("long job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/working/i));
    fire()!("check the build", "scheduled", "sch_1");
    fire()!("summarize inbox", "scheduled", "sch_2");
    expect(turnQueue.size()).toBe(2);

    stdin.write("/schedule cancel sch_1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/schedule cancel sch_1"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("cancelled sch_1."));
    expect(turnQueue.snapshot().items.map((item) => item.input)).toEqual(["summarize inbox"]);

    emit({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(submitted).toEqual(["long job", "summarize inbox"]));
  });

  it("two tasks with one prompt: cancelling one leaves the queued fire for the other, and it runs", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, submitted, emit } = createSettleController(turnQueue, "ready");
    const { fire } = withSchedules(controller, turnQueue, false);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(fire()).toBeDefined());
    stdin.write("long job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("long job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/working/i));
    fire()!("check the build", "scheduled", "sch_1");
    fire()!("check the build", "scheduled", "sch_2");
    expect(turnQueue.size()).toBe(1);

    stdin.write("/schedule cancel sch_1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/schedule cancel sch_1"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("cancelled sch_1."));
    expect(turnQueue.snapshot().items.map((item) => item.input)).toEqual(["check the build"]);

    emit({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(submitted).toEqual(["long job", "check the build"]));
  });

  it("a schedule made in a folder that is not trusted says it lasts this session only", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller } = createSettleController(turnQueue, "ready");
    withSchedules(controller, turnQueue, true);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("/schedule in 1m check the build");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/schedule in 1m check the build"));
    stdin.write("\r");
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/\s+/g, " ")).toContain("⏰ scheduled sch_new"));
    expect((lastFrame() ?? "").replace(/\s+/g, " ")).toContain("this session only: the folder is not trusted");
  });

  it("a schedule in a trusted folder has no session-only note", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller } = createSettleController(turnQueue, "ready");
    withSchedules(controller, turnQueue, false);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("/schedule in 1m check the build");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/schedule in 1m check the build"));
    stdin.write("\r");
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/\s+/g, " ")).toContain("⏰ scheduled sch_new"));
    expect(lastFrame() ?? "").not.toContain("this session only");
  });
});

describe("settle lane — App + REAL controller: a queued follow-up waits out the 90% fold", () => {
  it("the follow-up reaches the model only after the fold's closing frame, never beside the fold", async () => {
    const { controller: real, provider } = await createPressureController({ autoFold: true });
    // The App gets the real controller; the collector sees every frame the App sees.
    const recorded: { c?: SettleCollector } = {};
    const wrapped = Object.create(real) as ChatTuiController;
    (wrapped as { start: ChatTuiController["start"] }).start = (handlers: TuiEventHandlers) => {
      recorded.c = collector(handlers);
      return real.start(recorded.c.handlers);
    };
    const { lastFrame, stdin } = render(<ChatApp controller={wrapped} initialStatus={STATUS} columns={120} />);
    await vi.waitFor(() => expect(recorded.c?.status.some((s) => s.sessionReady === true)).toBe(true), { timeout: 20_000 });
    const c = recorded.c!;
    real.setWorkflowMode?.("direct");
    await buildFoldableHistory(real, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    provider.compactBehaviour = "block";
    const releaseTurn = provider.holdNextTurn();
    const reachedModel = (text: string): boolean => provider.requests.some((r) => lastUserText(r) === text);

    stdin.write("hi four");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hi four"));
    stdin.write("\r");
    await vi.waitFor(() => expect(reachedModel("hi four")).toBe(true), { timeout: 10_000 });
    stdin.write("queued follow-up");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("queued follow-up"));
    stdin.write("\r");
    const queue = (real as unknown as { turnQueue: { size(): number } }).turnQueue;
    await vi.waitFor(() => expect(queue.size()).toBe(1), { timeout: 5_000 });

    releaseTurn(); // the turn ends at >90% context: the fold takes the HUD and blocks
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(reachedModel("queued follow-up")).toBe(false);
    expect(queue.size()).toBe(1);

    provider.release();
    await vi.waitFor(() => expect(reachedModel("queued follow-up")).toBe(true), { timeout: 20_000 });
    expect(queue.size()).toBe(0);
  }, 90_000);
});


describe("DX8-CORE-03 local stop restores held input", () => {
  it.each(["/stop", "/cancel", "approval Ctrl-C"])("%s clears the queue and returns its text and steers to the composer", async (action) => {
    const queue = createTuiTurnQueue();
    const { controller, submitted, emit, approval } = createSettleController(queue, "ready");
    const interrupt = vi.spyOn(controller, "interrupt");
    const steerer = controller as unknown as { steer(text: string): TuiSteerAck; takePendingSteers(): string[] };
    const take = vi.spyOn(steerer, "takePendingSteers");
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("first job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/working/i));
    stdin.write("queued follow-up");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("queued follow-up"));
    stdin.write("\r");
    await vi.waitFor(() => expect(queue.size()).toBe(1));
    expect(steerer.steer("pending steer text").registered).toBe(true);
    if (action === "approval Ctrl-C") {
      approval({ id: "stop-card", command: "delete note.txt", risk: "high", allowedDecisions: ["deny", "once"], allowPermanent: false });
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("delete note.txt"));
      stdin.write("\u0003");
    } else {
      stdin.write(action);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(action));
      stdin.write("\r");
    }
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(queue.size()).toBe(0));
    expect(take).toHaveBeenCalledTimes(1);
    expect(take.mock.results[0]?.value).toEqual(["pending steer text"]);
    await vi.waitFor(() => {
      expect(lastFrame() ?? "").toContain("queued follow-up");
      expect(lastFrame() ?? "").toContain("pending steer text");
    });
    // Prove the restored text is editable, not merely printed in a receipt.
    stdin.write(" appended");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("appended"));
    emit({ busy: true, statusLabel: "agent working" });
    emit({ busy: false, statusLabel: "ready", settledTurn: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(submitted).toEqual(["first job"]);
    expect(interrupt).toHaveBeenCalledTimes(1);
  });
});
