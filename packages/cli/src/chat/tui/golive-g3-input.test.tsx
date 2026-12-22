import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createTuiTurnQueue } from "./turn-queue.js";
import { createPressureController, runSettleCleanups } from "./settle-fixture.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const inputEvents = vi.hoisted(() => [] as string[]);
vi.mock("./terminal-input-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./terminal-input-guard.js")>();
  return { ...actual, createTerminalInputGuard: (...args: Parameters<typeof actual.createTerminalInputGuard>) => {
    const guard = actual.createTerminalInputGuard(...args);
    return { ...guard, filter(raw: string) { inputEvents.push(raw); return guard.filter(raw); } };
  } };
});

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => { cleanup(); await runSettleCleanups(); });
const STATUS: TuiStatus = { model: "fixture", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
const settle = (ms = 150): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
function burst(stdin: { write(data: string): void }, text: string): void { for (const char of text) stdin.write(char); }
function controllerReady(controller: ChatTuiController): Promise<void> {
  let resolve!: () => void; let reject!: (error: unknown) => void;
  const ready = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  const start = controller.start.bind(controller);
  controller.start = handlers => {
    const started = Promise.resolve().then(() => start(handlers));
    void started.then(resolve, reject);
    return started;
  };
  return ready;
}
function fixture() {
  let handlers!: TuiEventHandlers;
  const turnQueue = createTuiTurnQueue();
  const submit = vi.fn();
  const dispatchSlash = vi.fn();
  const interrupt = vi.fn();
  const stop = vi.fn();
  const controller = {
    turnQueue, submit, dispatchSlash, interrupt, stop,
    start(h: TuiEventHandlers) { handlers = h; h.onStatus({ busy: false, statusLabel: "ready" }); h.onModelOptions([]); },
    resolveApproval(id: string) { handlers.onApprovalResolved?.(id); },
  } as unknown as ChatTuiController;
  return { controller, turnQueue, submit, dispatchSlash, interrupt, stop, h: () => handlers };
}

describe("G3 real Ink input journeys", () => {
  it.each([
    ["CSI", ["\x1b[1;3A"]],
    ["ESC-prefixed", ["\x1b\x1b[A"]],
    ["ESC-prefixed split reads", ["\x1b", "\x1b[", "A"]],
  ] as const)("CT-12: %s edits only the newest queued item without interrupting", async (_name, chunks) => {
    const f = fixture();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={80} />);
    await settle();
    f.h().onStatus({ busy: true, statusLabel: "agent working" });
    f.turnQueue.add("queued one"); f.turnQueue.add("queued two");
    await settle();
    inputEvents.length = 0;
    for (const chunk of chunks) ui.stdin.write(chunk);
    await settle(400);
    expect(f.interrupt, `guard events: ${JSON.stringify(inputEvents)}`).not.toHaveBeenCalled();
    expect(f.turnQueue.snapshot().items.map(item => item.input), `guard events: ${JSON.stringify(inputEvents)}`).toEqual(["queued one"]);
    expect(ui.lastFrame()).toContain("queued two");
  });

  it.each(["/permissions rules", "/exit"])("CT-26: %s after denied-card typing does not submit the retained draft", async (command) => {
    const f = fixture();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={80} detectReusableLogins={() => []} />);
    await settle();
    f.h().onApproval({ id: "delete", command: "delete fixture.txt", risk: "delete", kind: "file_delete", allowedDecisions: ["once", "deny"] });
    await settle();
    ui.stdin.write("2"); await settle();
    ui.stdin.write("\x1b"); await settle(350);
    burst(ui.stdin, command); ui.stdin.write("\r"); await settle();
    expect(f.submit).not.toHaveBeenCalled();
    if (command === "/exit") expect(f.stop).toHaveBeenCalled();
    else expect(f.dispatchSlash).toHaveBeenCalledWith(command);
    expect(ui.lastFrame()).toContain("2");
  });

  it.each([50, 60, 80])("FR-18: cancelling the key field returns to the same guided login step at %s columns", async (columns) => {
    const f = fixture();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={columns} onboarding detectReusableLogins={() => []} />);
    await settle(); ui.stdin.write("2"); await settle();
    ui.stdin.write("\r"); await settle(); // a digit only highlights; Enter opens the setup
    ui.stdin.write("\r"); await settle();
    expect(ui.lastFrame()).toContain("step 2/6");
    ui.stdin.write("\r"); await settle();
    expect(ui.lastFrame()).toContain("Use an API key");
    ui.stdin.write("1"); await settle();
    expect(ui.lastFrame()).toContain("enter an API key");
    ui.stdin.write("\x1b"); await settle(350);
    expect(ui.lastFrame()).toContain("step 2/6");
    expect(ui.lastFrame()).not.toContain("how do you want to start?");
    ui.stdin.write("S"); ui.stdin.write("\r"); await settle();
    expect(ui.lastFrame()).toContain("step 3/6");
    for (const step of [4, 5, 6]) {
      ui.stdin.write("S"); ui.stdin.write("\r"); await settle();
      expect(ui.lastFrame()).toContain(`step ${step}/6`);
    }
    expect(f.submit).not.toHaveBeenCalled();
  });

  it.each([false, true])("FR-21: first-run prose, status and exit retain submit boundaries (close chooser: %s)", async (closeChooser) => {
    const f = fixture();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={80} onboarding detectReusableLogins={() => []} />);
    await settle();
    burst(ui.stdin, "hello model echo"); ui.stdin.write("\r"); await settle();
    burst(ui.stdin, "/status"); ui.stdin.write("\r"); await settle();
    expect(f.dispatchSlash).toHaveBeenCalledWith("/status");
    expect(ui.lastFrame()).toContain("hello model echo");
    if (closeChooser) { ui.stdin.write("\x1b"); await settle(350); }
    burst(ui.stdin, "/exit"); ui.stdin.write("\r"); await settle();
    expect(f.stop).toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
  });


  it.each(["slash", "model"] as const)("CT-06: a real %s task-tree dispatch feeds the live plan checklist", async (route) => {
    // The operator trusted this workspace: an undecided one runs reduced.
    const { controller, provider } = await createPressureController({ autoFold: false, trusted: true });
    const original = provider.stream.bind(provider);
    const generate = provider.generate.bind(provider);
    provider.generate = async request => request.agent.id === "omega-chat-task-planner"
      ? { content: JSON.stringify({ mode: "tree", rationale: "Inspect then integrate.", nodes: [
        { id: "inspect", title: "Inspect context", objective: "Inspect project files", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Context inspected"], expectedEvidence: ["file references"] },
        { id: "integrate", title: "Integrate evidence", objective: "Integrate the inspected evidence", role: "integrator", lane: "society", dependsOn: ["inspect"], successCriteria: ["Evidence integrated"], expectedEvidence: ["summary"] },
      ] }) }
      : generate(request);
    let requested = false;
    if (route === "model") {
      provider.stream = async function* (request) {
        if (!requested && request.tools?.some(tool => tool.name === "run_task_tree")) {
          requested = true;
          const toolCall = { id: "g3-task-tree", name: "run_task_tree", arguments: { task: "add a CONTRIBUTING file and review it", maxLaunches: 1 } };
          yield { kind: "model.stream.tool_call", toolCall };
          yield { kind: "model.stream.completed", response: { content: "", toolCalls: [toolCall] } };
        } else yield* original(request);
      };
    }
    const ready = controllerReady(controller);
    const ui = render(<ChatApp controller={controller} initialStatus={STATUS} fullscreen columns={80} rows={35} />);
    await ready;
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("type a task"), { timeout: 20_000 });
    controller.setWorkflowMode?.("direct");
    burst(ui.stdin, route === "slash" ? "/task-tree run add a CONTRIBUTING file and review it" : "use the task tree: add a CONTRIBUTING file and review it"); ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.frames.join("\n")).toMatch(/plan \d+\/\d+/), { timeout: 30_000 });
    if (route === "model") expect(requested).toBe(true);
  }, 45_000);

  it("CT-06: in an undecided directory a model task-tree dispatch asks first, and no plan runs before an answer", async () => {
    const { controller, provider } = await createPressureController({ autoFold: false });
    const original = provider.stream.bind(provider);
    let requested = false;
    provider.stream = async function* (request) {
      if (!requested && request.tools?.some(tool => tool.name === "run_task_tree")) {
        requested = true;
        const toolCall = { id: "g3-task-tree", name: "run_task_tree", arguments: { task: "add a CONTRIBUTING file and review it", maxLaunches: 1 } };
        yield { kind: "model.stream.tool_call", toolCall };
        yield { kind: "model.stream.completed", response: { content: "", toolCalls: [toolCall] } };
      } else yield* original(request);
    };
    const ready = controllerReady(controller);
    const ui = render(<ChatApp controller={controller} initialStatus={STATUS} fullscreen columns={80} rows={35} />);
    await ready;
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("type a task"), { timeout: 20_000 });
    controller.setWorkflowMode?.("direct");
    burst(ui.stdin, "use the task tree: add a CONTRIBUTING file and review it"); ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("Omega wants to split this into a task tree"), { timeout: 30_000 });
    expect(requested).toBe(true);
    expect(ui.frames.join("\n")).toContain("this directory is running REDUCED (directory trust)");
    expect(ui.frames.join("\n")).not.toMatch(/plan \d+\/\d+/);
  }, 45_000);
});
