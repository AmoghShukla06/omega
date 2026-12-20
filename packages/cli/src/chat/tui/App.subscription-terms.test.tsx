import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * X03 (FR-01, audit run s11-tour-80): the first-run login menu inside the TUI, rendered by the real Ink
 * into a headless terminal at 80 and 60 columns. A scripted controller stands in for the live one: its
 * `loginOAuth` asks the terms through the hooks exactly as the live controller does, then stops at the
 * browser step (recorded, never run). The real terminal run is login-first-screen.pty.test.ts.
 *
 * Ink paints no repainting region when it believes it runs in CI (`is-in-ci`, read once at import);
 * pinned off for this file before Ink loads, restored afterwards.
 */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { render as inkRender, useInput } from "ink";
import type { AuthOverlayProps } from "./components/AuthOverlay.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";

// Exercise the retained OAuth/terms handler without pretending the production menu offers it.
const retainedHandlerProbe = vi.hoisted(() => ({ enabled: false }));
vi.mock("./components/AuthOverlay.js", async (original) => {
  const actual = await original<typeof import("./components/AuthOverlay.js")>();
  return { ...actual, AuthOverlay: function ProbedOverlay(props: AuthOverlayProps) {
    useInput((text) => { if (retainedHandlerProbe.enabled && text === "3") props.onChoose("browser-openai"); });
    return <actual.AuthOverlay {...props} />;
  } };
});
import { Terminal } from "@xterm/headless";
import { ChatApp } from "./App.js";
import { SUBSCRIPTION_TERMS_NOTICE } from "../../auth-command.js";
import { TERMS_DECLINED_LINE, type TuiOAuthLoginHooks } from "./oauth-login-relay.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class TerminalStdout extends EventEmitter {
  readonly isTTY = true;
  constructor(readonly columns: number, readonly rows: number, private readonly terminal: Terminal) {
    super();
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
}

class KeyStdin extends EventEmitter {
  readonly isTTY = true;
  private pending: string | null = null;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    const chunk = this.pending;
    this.pending = null;
    return chunk;
  }
  type(chunk: string): void {
    this.pending = chunk;
    this.emit("readable");
  }
}

const STATUS: TuiStatus = {
  model: "echo", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
  costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready"
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const cleanups: (() => void)[] = [];
afterEach(() => {
  retainedHandlerProbe.enabled = false;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function rowsOf(terminal: Terminal, from: "history" | "viewport"): string[] {
  const buffer = terminal.buffer.active;
  const line = (i: number): string => buffer.getLine(i)?.translateToString(true) ?? "";
  return from === "history"
    ? Array.from({ length: buffer.length }, (_, i) => line(i))
    : Array.from({ length: terminal.rows }, (_, i) => line(buffer.baseY + i));
}
const flat = (rows: readonly string[]): string => rows.join("\n").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");

interface Mounted {
  readonly terminal: Terminal;
  readonly stdin: KeyStdin;
  /** What happened, in order: "card", "proceed", "browser". */
  readonly events: string[];
}

/** A brand-new machine's first screen (no model), then Enter on "connect a model": the login menu. */
async function openLoginMenu(columns: number, rows: number): Promise<Mounted> {
  const terminal = new Terminal({ cols: columns, rows, scrollback: 5000, allowProposedApi: true, convertEol: true });
  const stdout = new TerminalStdout(columns, rows, terminal);
  const stdin = new KeyStdin();
  const events: string[] = [];
  const controller: ChatTuiController = {
    start(h: TuiEventHandlers) {
      h.onModelOptions([{ vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" }]);
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit() {},
    interrupt() {},
    resolveApproval() {},
    async loginOAuth(vendor: string, hooks?: TuiOAuthLoginHooks) {
      const acknowledged = await hooks?.confirmTerms?.({ vendor, notice: SUBSCRIPTION_TERMS_NOTICE }).then((ok) => { events.push("card"); return ok; });
      if (acknowledged !== true) return { ok: false, declined: true, reason: TERMS_DECLINED_LINE };
      hooks?.onProceed?.();
      events.push("proceed");
      await pause(50);
      events.push("browser"); // the stand-in browser step: recorded, nothing opens
      return { ok: false, reason: "the stand-in browser step ends here" };
    },
  };
  const instance = inkRender(
    <ChatApp controller={controller} initialStatus={STATUS} onboarding columns={columns} rows={rows}
      keymapStore={{ load: () => ({}), save: () => {} }} detectReusableLogins={() => []} />,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false }
  );
  cleanups.push(() => { instance.unmount(); instance.cleanup(); terminal.dispose(); });
  await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("connect a model"));
  await pause(150);
  stdin.type("\r");
  await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("log in / add a provider"));
  await pause(150);
  return { terminal, stdin, events };
}

/** The card's notice rows; checks they are the notice in order and that no row breaks early. */
function expectCardWrapped(viewport: readonly string[], columns: number): void {
  const start = viewport.findIndex((row) => row.includes("⚠ "));
  expect(start, viewport.join("\n")).toBeGreaterThanOrEqual(0);
  const rows: string[] = [];
  for (let i = start; i < viewport.length; i += 1) {
    const inner = viewport[i]!.replace(/^│ /, "").replace(/\s*│\s*$/, "");
    if (inner.trim().length === 0) break;
    rows.push(inner.trim());
  }
  expect(rows.join(" ")).toBe(`⚠ ${SUBSCRIPTION_TERMS_NOTICE}`);
  for (let i = 0; i + 1 < rows.length; i += 1) {
    expect(rows[i]!.length + 1 + rows[i + 1]!.split(" ")[0]!.length, `row ${i} breaks early at ${columns} columns`).toBeGreaterThanOrEqual(columns - 4);
  }
  for (const row of viewport) expect(row.length).toBeLessThanOrEqual(columns);
}

describe("the first-run login menu in the TUI (X03)", () => {
  it("row 1 is the highlighted API key, followed by Subscription / OAuth, Anthropic Console, and Future AGI AI Gateway", async () => {
    const { terminal } = await openLoginMenu(80, 24);
    const menu = rowsOf(terminal, "viewport").join("\n");
    expect(menu).toMatch(/▸ {2}1\. Use an API key /);
    expect(menu).toContain("2. Sign in with a subscription / OAuth");
    expect(menu).toContain("3. Sign in to the Anthropic Console");
    expect(menu).toContain("4. Future AGI AI Gateway");
    expect(menu).toContain("Reuse existing login");
  });

  for (const columns of [80, 60]) {
    it(`${columns} columns: choosing OAuth shows a wrapped vendor-specific terms card before starting OAuth`, async () => {
      const { terminal, stdin, events } = await openLoginMenu(columns, 24);
      retainedHandlerProbe.enabled = true;
      stdin.type("3");
      await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("subscription login terms"));
      await pause(100);
      expectCardWrapped(rowsOf(terminal, "viewport"), columns);
      expect(flat(rowsOf(terminal, "history"))).not.toMatch(/starting .* OAuth/i);
      expect(events).toEqual([]);
      await pause(CONSENT_SHORTCUT_ARM_MS + 25);
      stdin.type("y");
      await vi.waitFor(() => expect(events).toEqual(["card", "proceed", "browser"]));
      await vi.waitFor(() => expect(flat(rowsOf(terminal, "history"))).toContain("starting ChatGPT (OpenAI) OAuth sign-in… complete authorization, then return here."));
      expect(flat(rowsOf(terminal, "history"))).not.toMatch(/Re-run interactively|Refusing without acknowledgment/);
    });
  }

  it("Enter on the card does not acknowledge; 'n' returns to the menu with one line and no browser step", async () => {
    const { terminal, stdin, events } = await openLoginMenu(80, 24);
    retainedHandlerProbe.enabled = true;
    stdin.type("3");
    await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("subscription login terms"));
    await pause(100);
    stdin.type("\r");
    await pause(150);
    expect(events).toEqual([]);
    expect(flat(rowsOf(terminal, "viewport"))).toContain("subscription login terms");
    stdin.type("n");
    await vi.waitFor(() => expect(flat(rowsOf(terminal, "history"))).toContain(`${TERMS_DECLINED_LINE} Pick another way to connect below.`));
    await vi.waitFor(() => expect(flat(rowsOf(terminal, "viewport"))).toContain("log in / add a provider"));
    expect(events).toEqual(["card"]);
    const history = flat(rowsOf(terminal, "history"));
    expect(history).not.toMatch(/opening your browser/i);
    expect(history.split("not acknowledged").length - 1).toBe(1);
  });
});
