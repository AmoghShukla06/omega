import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type { TuiStatus } from "./types.js";
import type { ChatSessionSummary } from "../session-controls.js";
import { createTuiElicitationController, type ElicitationResult } from "../elicitation.js";
import { bindLiveChatSession } from "../session-switch.js";
import type { PermissionStore } from "@omega/core";

/**
 * App-level overlay traps: an overlay must never act on the wrong key, never swallow a failure, and
 * never leave the user waiting on work it does not show.
 */

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** A freshly mounted overlay subscribes to keys in a passive effect; give it a beat before typing. */
const settleMount = async (): Promise<void> => { await settleInkInput(); await new Promise((resolve) => setTimeout(resolve, 20)); };

async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  // Esc closes the slash panel the line opened (every panel's footer ends "· esc" / "· esc dismiss").
  // With no panel on screen nothing owns the key, and an idle Esc clears the draft like any other
  // (flow-slash-discovery), so it is pressed only over a panel. The panel paints a frame after the text.
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (/· esc(?: dismiss)?\s*$/mu.test(lastFrame() ?? "")) {
    stdin.write(String.fromCharCode(27)); // Esc dismisses the slash menu
  }
  await vi.waitFor(() => {
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/\bsend\b/i);
    expect(frame).not.toMatch(/run command/i);
  });
  await settleInkInput();
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  stdin.write("\r");
}

describe("MCP secret overlay", () => {
  it("a failed secret write says so instead of printing a success receipt (and the session survives)", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    controller.storeMcpSecret = () => { throw new Error("EACCES: permission denied, open '/home/u/.omega/mcp-secrets.json'"); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/mcp key NOTION_TOKEN");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("enter the MCP secret for NOTION_TOKEN"));
    stdin.write("secret_value_1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    expect(() => stdin.write("\r")).not.toThrow();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("TUI-MCP-SECRET-001"));
    expect(lastFrame() ?? "").not.toContain("✓ stored a secret");
    expect(lastFrame() ?? "").not.toContain("secret_value_1");
  });
});

describe("process panel (/ps)", () => {
  function processController() {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const cancelBackgroundTask = vi.fn();
    controller.listProcesses = () => [
      { id: "bg-1", kind: "background-task", label: "refactor lane", status: "running" },
    ];
    controller.cancelBackgroundTask = cancelBackgroundTask;
    return { controller, cancelBackgroundTask };
  }

  it("Ctrl-C closes the panel and never cancels the selected task", async () => {
    const { controller, cancelBackgroundTask } = processController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/ps");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("refactor lane"));

    stdin.write("\x03");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("refactor lane"));
    expect(cancelBackgroundTask).not.toHaveBeenCalled();
  });

  it("Ctrl-K is not `k`: only the bare key cancels the selected task", async () => {
    const { controller, cancelBackgroundTask } = processController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/ps");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("refactor lane"));

    stdin.write("\x0b"); // Ctrl-K
    await settleInkInput();
    expect(cancelBackgroundTask).not.toHaveBeenCalled();
    stdin.write("k");
    await vi.waitFor(() => expect(cancelBackgroundTask).toHaveBeenCalledWith("bg-1"));
  });
});

describe("MCP elicitation forms", () => {
  function elicitingController() {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    let record = 0;
    const store = {
      createRequest: async () => ({ id: `rec-${++record}` }),
      updateRequest: async () => undefined,
      getRequest: async () => undefined,
    } as unknown as PermissionStore;
    const elicitation = createTuiElicitationController({ store, sessionId: () => "s-1", emitReceipt: () => undefined });
    Object.assign(controller, { elicitation });
    return { controller, elicitation };
  }

  it("a second elicitation queues behind the first instead of orphaning it", async () => {
    const { controller, elicitation } = elicitingController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    const results: Array<[string, ElicitationResult]> = [];
    void elicitation.requestElicitation({ serverName: "alpha", message: "first question?" }).then((r) => results.push(["alpha", r]));
    void elicitation.requestElicitation({ serverName: "beta", message: "second question?" }).then((r) => results.push(["beta", r]));

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('MCP server "alpha"'));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 more waiting"));
    await settleMount();
    stdin.write("\t");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("press Tab to answer"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('MCP server "beta"'));
    // The second form starts DISARMED again (fresh state, not the first form's).
    expect(lastFrame() ?? "").toContain("press Tab to answer");
    await settleMount();
    stdin.write("\t");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("press Tab to answer"));
    stdin.write("\r");
    await vi.waitFor(() => expect(results.map(([server, r]) => [server, r.action])).toEqual([["alpha", "accept"], ["beta", "accept"]]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  });

  it("prose typed as the form appears is kept in the draft and its Enter accepts nothing", async () => {
    const { controller, elicitation } = elicitingController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    const results: ElicitationResult[] = [];
    void elicitation.requestElicitation({ serverName: "gamma", message: "allow?" }).then((r) => results.push(r));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('MCP server "gamma"'));
    await settleMount();
    stdin.write("okay-then");
    await settleInkInput();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter did not answer"));
    expect(results).toEqual([]);
    stdin.write("\x1b"); // Esc cancels the request…
    await vi.waitFor(() => expect(results.map((r) => r.action)).toEqual(["cancel"]));
    // …and the sentence is waiting in the composer.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("okay-then"));
  });
});

describe("onboarding wizard", () => {
  it("the index step's /init runs as the /init COMMAND, never as a model turn with the text '/init'", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const submitted = vi.fn();
    controller.submit = submitted;
    const dispatchBackend = vi.fn(async () => "project scanned");
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} onboarding dispatchBackend={dispatchBackend} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("how do you want to start"));
    stdin.write("2"); // guided → welcome
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("step 1/"));
    for (const next of ["step 2/", "step 3/", "step 4/", "step 5/"]) {
      stdin.write("S");
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Enter skips this step/));
      stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(next));
    }
    expect(lastFrame() ?? "").toContain("index this project");
    stdin.write("i");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter runs /init now"));
    stdin.write("\r");
    await vi.waitFor(() => expect(dispatchBackend).toHaveBeenCalledWith("/init", expect.any(AbortSignal)));
    expect(submitted).not.toHaveBeenCalledWith("/init");
  });
});

describe("typed /model and the model switch", () => {
  it("/model <vendor> <id> switches to exactly that id (the custom-id path used to loop into the picker)", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const switchModel = vi.fn(async (vendor: string, modelId?: string) => ({ ok: true as const, vendor, model: modelId ?? "default", providerId: vendor }));
    controller.switchModel = switchModel;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model anthropic claude-next-preview");
    await vi.waitFor(() => expect(switchModel).toHaveBeenCalledWith("anthropic", "claude-next-preview"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ model → claude-next-preview"));
    expect(lastFrame() ?? "").not.toContain("pick a model"); // no picker round-trip
  });

  it("a model switch that REJECTS is reported in the transcript instead of floating", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    controller.switchModel = async () => { throw new Error("getaddrinfo ENOTFOUND api.anthropic.com"); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model anthropic");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("TUI-PROVIDER-001"));
    expect(lastFrame() ?? "").toContain("ENOTFOUND");
  });
});

describe("async overlay loads are bounded, deduped and visible", () => {
  it("Ctrl-T with a stalled session record opens the live view after a bounded wait, and only loads once", async () => {
    bindLiveChatSession({}, { sessionId: "chat-pager-stall", recordId: "rec-pager-stall" });
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    controller.dispatchSlash = vi.fn();
    const loadSessionTranscript = vi.fn(() => new Promise<never>(() => undefined)); // never settles
    controller.loadSessionTranscript = loadSessionTranscript;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("\x14"); // Ctrl-T
    await settleInkInput();
    stdin.write("\x14"); // an impatient second press must not start a second load
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("loading the transcript"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("live view"), { timeout: 6_000 });
    expect(loadSessionTranscript).toHaveBeenCalledTimes(1);
  });

  it("Ctrl-X reuses a session list that outlives its deadline instead of starting a second scan", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    let resolveList!: (sessions: readonly ChatSessionSummary[]) => void;
    const listSessions = vi.fn(() => new Promise<readonly ChatSessionSummary[]>((resolve) => {
      resolveList = resolve;
    }));
    controller.listSessions = listSessions;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("\x18"); // Ctrl-X
    await settleInkInput();
    stdin.write("\x18");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("loading sessions"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("session list is taking too long"), { timeout: 10_000 });

    stdin.write("\x18"); // Retry after the bounded wait.
    await settleInkInput();
    expect(listSessions).toHaveBeenCalledTimes(1);
    resolveList([{
      id: "saved-session",
      turns: 1,
      createdAt: "2026-09-23T10:00:00Z",
      current: false
    }]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("resume a session"));
  }, 15_000);
});

describe("quick help (?)", () => {
  it("typing a question that starts with `?` keeps every keystroke in the composer", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("?");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("quick help"));
    await settleMount();
    stdin.write("how do I undo");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("?how do I undo"));
    expect(lastFrame() ?? "").not.toContain("quick help");
  });
});

describe("quick help after a /keymap rebind", () => {
  it("the `?` sheet shows the chords the active keymap gives, not the defaults", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const keymapStore = { load: () => ({ palette: "ctrl+o", "history-search": "meta+h" }), save: () => {} };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} keymapStore={keymapStore} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("?");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("quick help"));
    const frame = lastFrame() ?? "";
    const line = (label: string): string => frame.split("\n").find((row) => row.includes(label)) ?? "";
    expect(line("command palette")).toContain("⌃O");
    expect(line("command palette")).not.toContain("⌃P");
    expect(line("recall or search")).toContain("⌥H");
    expect(line("recall or search")).not.toContain("⌃R");
  });
});

describe("fullscreen wheel", () => {
  it("a wheel report in the fullscreen main view scrolls the transcript and never types into the composer", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={80} rows={24} fullscreen />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    for (let i = 1; i <= 8; i += 1) { controller.submit(`message number ${i}`); }
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/older message/));
    stdin.write("\x1b[<64;10;5M"); // wheel up
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("newer · PgDn"));
    expect(lastFrame() ?? "").not.toContain("[<64");
    stdin.write("\x1b[<65;10;5M"); // wheel down, back to the latest
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("newer · PgDn"));
  });
});
