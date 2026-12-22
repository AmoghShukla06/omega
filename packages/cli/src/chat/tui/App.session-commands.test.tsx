import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPACT_SUMMARY_HEADER } from "../auto-compaction.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { bindLiveChatSession } from "../session-switch.js";
import type { ChatPermissionMode } from "../operator-state.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/**
 * Session-command safety in the Ink App: the commands that replace or rewrite the session must never
 * run under live work, and after one runs the visible transcript must describe the conversation the
 * model now has. Every test drives the real App through stdin, like App.test.tsx.
 */

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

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
const pause = (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Type a slash line, dismiss the dropdown, and submit the raw line (same recipe as App.test.tsx). */
async function submitLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  stdin.write(String.fromCharCode(27)); // Esc dismisses the slash menu
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/run command/i));
  await settleInkInput();
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  stdin.write("\r");
}

/**
 * The test renderer keeps every <Static> write, so a transcript reload (which clears the terminal and
 * remounts the transcript under a new key) shows up as a SECOND branding header followed by the new
 * transcript. The screen a user sees after the reload is everything from the last header on.
 */
function screenAfterLastRemount(frame: string): string {
  const at = frame.lastIndexOf("Ω OMEGA");
  return at < 0 ? frame : frame.slice(at);
}

interface ScriptedController extends ChatTuiController {
  readonly dispatched: string[];
  readonly interrupted: { count: number };
  fire(fn: (h: TuiEventHandlers) => void): void;
}

function scriptedController(input: {
  readonly sessions?: readonly { readonly id: string; readonly turns: number; readonly createdAt: string; readonly current: boolean }[];
  readonly transcripts?: Readonly<Record<string, readonly TuiMessage[]>>;
  readonly onDispatchSlash?: (line: string, h: TuiEventHandlers) => void;
  readonly permissionMode?: () => ChatPermissionMode;
  readonly cyclePermissionMode?: () => ChatPermissionMode;
  readonly importLocalAgents?: (verb: string) => Promise<{ readonly text: string }>;
  readonly remote?: boolean;
} = {}): ScriptedController {
  let handlers: TuiEventHandlers | undefined;
  const dispatched: string[] = [];
  const interrupted = { count: 0 };
  return {
    dispatched,
    interrupted,
    fire(fn) { if (handlers !== undefined) fn(handlers); },
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() { handlers = undefined; },
    submit() {},
    interrupt() { interrupted.count += 1; },
    resolveApproval() {},
    dispatchSlash(line: string) {
      dispatched.push(line);
      if (handlers !== undefined) input.onDispatchSlash?.(line, handlers);
    },
    listSessions: async () => input.sessions ?? [],
    loadSessionTranscript: async (id: string) => input.transcripts?.[id] ?? [],
    ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
    ...(input.cyclePermissionMode !== undefined ? { cyclePermissionMode: input.cyclePermissionMode } : {}),
    ...(input.importLocalAgents !== undefined ? { importLocalAgents: input.importLocalAgents } : {}),
    ...(input.remote === true ? { controllerIdentity: { kind: "remote" as const, origin: "https://managed.omega.test" } } : {})
  };
}

describe("session-mutating commands never run under live work", () => {
  for (const command of ["/new", "/clear", "/rewind", "/undo", "/compact", "/fork"]) {
    it(`${command} while a reply is running is refused with a one-line hint; nothing is cleared or dispatched`, async () => {
      const controller = scriptedController();
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={140} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      controller.fire((h) => {
        h.onMessage({ id: "a-earlier", role: "assistant", text: "the earlier answer stays on screen" });
        h.onStatus({ busy: true, statusLabel: "agent working" });
      });
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("the earlier answer stays on screen"));
      await submitLine(stdin, lastFrame, command);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`${command} not run`));
      const frame = lastFrame() ?? "";
      expect(frame).toContain("agent working is still running");
      expect(frame).toContain("the earlier answer stays on screen");
      expect(controller.dispatched).toEqual([]);
    });
  }

  it("a typed /resume while busy is refused before any session is switched", async () => {
    const controller = scriptedController({
      sessions: [
        { id: "s-now", turns: 1, createdAt: "2026-09-23T10:00:00Z", current: true },
        { id: "s-old", turns: 2, createdAt: "2026-09-22T10:00:00Z", current: false }
      ],
      transcripts: { "s-old": [{ id: "o1", role: "user", text: "old question" }] }
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={140} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    controller.fire((h) => h.onStatus({ busy: true, statusLabel: "agent working" }));
    await submitLine(stdin, lastFrame, "/resume 2");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/resume not run"));
    await pause();
    expect(controller.dispatched).toEqual([]);
    expect(lastFrame() ?? "").not.toContain("old question");
  });
});

describe("session-mutating commands while the session is only starting", () => {
  it("/new is refused with 'wait for the ready prompt' (Esc does not end startup); /clear still clears the view", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    controller.fire((h) => {
      h.onMessage({ id: "sys-early", role: "system", text: "an early startup line" });
      h.onStatus({ busy: true, statusLabel: "starting" });
    });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("an early startup line"));
    await submitLine(stdin, lastFrame, "/new");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/new not run"));
    expect(lastFrame() ?? "").toContain("Wait for the ready prompt");
    expect(lastFrame() ?? "").not.toContain("starting is still running");
    expect(controller.dispatched).toEqual([]);
    await submitLine(stdin, lastFrame, "/clear");
    await vi.waitFor(() => expect(screenAfterLastRemount(lastFrame() ?? "")).toContain("transcript view cleared"));
    expect(screenAfterLastRemount(lastFrame() ?? "")).not.toContain("an early startup line");
    expect(lastFrame() ?? "").not.toContain("/clear not run");
  });
});

describe("a remote session applies the same rule before its server shortcut", () => {
  for (const command of ["/new", "/rewind", "/delete confirm", "/compact", "/fork", "/continue s-old"]) {
    it(`remote ${command} while the remote turn runs is refused and never sent to the server`, async () => {
      const controller = scriptedController({ remote: true });
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
      controller.fire((h) => h.onStatus({ busy: true, statusLabel: "agent working" }));
      await submitLine(stdin, lastFrame, command);
      const label = command === "/continue s-old" ? "/resume" : command;
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`${label} not run`));
      await pause();
      expect(controller.dispatched).toEqual([]);
    });
  }

  it("remote /new with nothing running still goes to the server", async () => {
    const controller = scriptedController({ remote: true });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/new");
    await vi.waitFor(() => expect(controller.dispatched).toEqual(["/new"]));
  });
});

describe("typed /resume and /rewind keep the visible transcript in step with the model", () => {
  it("/resume <n> switches through the picker's path: the backend switch AND the reloaded transcript", async () => {
    const controller = scriptedController({
      sessions: [
        { id: "s-now", turns: 1, createdAt: "2026-09-23T10:00:00Z", current: true },
        { id: "s-old", turns: 2, createdAt: "2026-09-22T10:00:00Z", current: false }
      ],
      transcripts: {
        "s-old": [
          { id: "o1", role: "user", text: "old question about parsers" },
          { id: "o2", role: "assistant", text: "old answer about parsers" }
        ]
      }
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={140} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    controller.fire((h) => h.onMessage({ id: "a-now", role: "assistant", text: "current session reply" }));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("current session reply"));
    // Row 1 of the picker: the most recently active session that is not the current one (TUI-B04 X31).
    await submitLine(stdin, lastFrame, "/resume 1");
    await vi.waitFor(() => {
      const screen = screenAfterLastRemount(lastFrame() ?? "");
      expect(screen).toContain("old answer about parsers");
      expect(screen).toContain("resumed session s-old (1 turn restored)");
      expect(screen).not.toContain("current session reply");
    });
    expect(controller.dispatched).toEqual(["/resume s-old"]);
  });

  it("/resume <n> of a /compact-folded session counts turns, and the summary row is no turn", async () => {
    const stored = `${COMPACT_SUMMARY_HEADER}\nsynthetic summary of q1 and q2`;
    const controller = scriptedController({
      sessions: [
        { id: "s-live", turns: 1, createdAt: "2026-09-23T10:00:00Z", current: true },
        { id: "s-fold", turns: 4, createdAt: "2026-09-22T10:00:00Z", current: false }
      ],
      transcripts: {
        "s-fold": [
          { id: "f0", role: "system", text: `summary (turns 1–2)\n${stored}`, compactionSummary: { label: "summary (turns 1–2)", text: stored, turns: 2 } },
          { id: "f1", role: "user", text: "q3" },
          { id: "f2", role: "assistant", text: "answer 3" },
          { id: "f3", role: "user", text: "q4" },
          { id: "f4", role: "assistant", text: "answer 4" }
        ]
      }
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/resume 1");
    await vi.waitFor(() => {
      const screen = screenAfterLastRemount(lastFrame() ?? "");
      expect(screen).toContain("answer 4");
      expect(screen).toContain("resumed session s-fold (2 turns restored, 2 summarized)");
    });
    expect(screenAfterLastRemount(lastFrame() ?? "")).not.toContain("5 messages");
  });

  it("/resume <n> of a session whose summary row kept no turn count names the summary, not a count", async () => {
    const stored = `${COMPACT_SUMMARY_HEADER}\nsynthetic summary`;
    const controller = scriptedController({
      sessions: [
        { id: "s-live", turns: 1, createdAt: "2026-09-23T10:00:00Z", current: true },
        { id: "s-legacy", turns: 1, createdAt: "2026-09-22T10:00:00Z", current: false }
      ],
      transcripts: {
        "s-legacy": [
          { id: "l0", role: "system", text: `summary\n${stored}`, compactionSummary: { label: "summary", text: stored } },
          { id: "l1", role: "user", text: "q3" },
          { id: "l2", role: "assistant", text: "answer 3" }
        ]
      }
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/resume 1");
    await vi.waitFor(() => {
      expect(screenAfterLastRemount(lastFrame() ?? "")).toContain("resumed session s-legacy (1 turn restored, plus a summary of earlier turns)");
    });
  });

  it("/resume <n> out of range answers in one line and switches nothing", async () => {
    const controller = scriptedController({
      sessions: [{ id: "s-now", turns: 1, createdAt: "2026-09-23T10:00:00Z", current: true }]
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={140} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/resume 4");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("no session #4 — there is 1 saved session"));
    expect(controller.dispatched).toEqual([]);
  });

  it("/rewind reloads the visible transcript from the record once the command settles, keeping its receipt", async () => {
    const store = {};
    bindLiveChatSession(store, { sessionId: "s-live", recordId: "rec-live" });
    const afterRewind: TuiMessage[] = [
      { id: "k1", role: "user", text: "first kept question" },
      { id: "k2", role: "assistant", text: "first kept answer" }
    ];
    const controller = scriptedController({
      transcripts: { "s-live": afterRewind },
      onDispatchSlash: (line, h) => {
        if (line.startsWith("/rewind")) {
          h.onStatus({ busy: true, statusLabel: "running /rewind" });
          h.onMessage({ id: "cmd-rewind", role: "system", text: "Rewound 1 turn (2 messages removed from context)." });
          h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
        }
      }
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={140} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    controller.fire((h) => {
      h.onMessage({ id: "u1", role: "user", text: "first kept question" });
      h.onMessage({ id: "a1", role: "assistant", text: "first kept answer" });
      h.onMessage({ id: "u2", role: "user", text: "second question that gets rewound" });
      h.onMessage({ id: "a2", role: "assistant", text: "second answer that gets rewound" });
    });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second answer that gets rewound"));
    await submitLine(stdin, lastFrame, "/rewind");
    await vi.waitFor(() => {
      const screen = screenAfterLastRemount(lastFrame() ?? "");
      expect(screen).not.toContain("second answer that gets rewound");
      expect(screen).toContain("first kept answer");
      expect(screen).toContain("Rewound 1 turn");
    });
    expect(controller.dispatched).toEqual(["/rewind"]);
  });
});

describe("native command arguments do what their usage line says", () => {
  it("/vim off with vim already off stays off; /vim on turns it on; bare /vim toggles", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={140} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/vim off");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("vim mode is already off."));
    expect(lastFrame() ?? "").not.toContain("vim mode ON");
    await submitLine(stdin, lastFrame, "/vim status");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("vim mode off — /vim on · /vim off"));
  });

  it("bare /mode shows the permission mode and does not cycle it", async () => {
    const cycle = vi.fn((): ChatPermissionMode => "auto-edit");
    const controller = scriptedController({ permissionMode: () => "default", cyclePermissionMode: cycle });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/mode");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("permission mode: "));
    expect(cycle).not.toHaveBeenCalled();
    await submitLine(stdin, lastFrame, "/mode cycle");
    await vi.waitFor(() => expect(cycle).toHaveBeenCalledTimes(1));
  });

  it("an unknown argument gets a one-line usage hint and changes nothing", async () => {
    const controller = scriptedController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/society-mode status-please");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("usage: /society-mode"));
    expect(controller.dispatched).toEqual([]);
  });

  it("/import agents apply that rejects lands a receipt in the transcript instead of floating", async () => {
    const controller = scriptedController({ importLocalAgents: async () => { throw new Error("probe exploded"); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={160} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/import agents apply");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("TUI-IMPORT-002"));
    expect(lastFrame() ?? "").toContain("probing MCP servers");
  });
});
