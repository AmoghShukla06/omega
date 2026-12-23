/**
 * Readable on any terminal: X02, X12, X13 of the TUI experience audit (ROB-01, ROB-07, ROB-02),
 * through a REAL Ink render of the whole App at 24-bit colour, reading the SGR codes Ink writes.
 *
 *   X02  On a light terminal the default theme drew answers in #e4e4e4 on white and painted cards as a
 *        near-black slab. Body text, the brand and the user's prefix now carry no colour code (the
 *        terminal's own foreground), and `auto` fills no panel when the background is unknown. An
 *        explicitly chosen theme is drawn in full whether or not the terminal answers.
 *   X12  A late answer to the launch's OSC 11 query was typed into the composer and sent to the model
 *        (`]11;rgb:ffff/ffff/ffff\#shell list files`). The App's input guard now drops it.
 *   X13  NO_COLOR still wrote ESC[37m / ESC[90m / ESC[97m. The plain theme now writes no colour SGR at
 *        all: dim (2) and bold (1) carry the hierarchy.
 *
 * The pty proof of the same three, against the CLI itself, is `terminal-appearance.pty.test.ts`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Ink emits colour only when chalk detects a colour terminal, and chalk reads FORCE_COLOR once, at
// import. Set it before any import below is evaluated (vi.hoisted runs first), restore it after.
const savedForceColor = vi.hoisted(() => {
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});

import { ChatApp } from "./App.js";
import { TuiCrashBoundary } from "./components/TuiCrashBoundary.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { DEFAULT_TUI_THEME_NAME, resolveTuiTheme, setAutoThemeBackground } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers, TuiModelOption, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  setAutoThemeBackground(undefined);
});
afterAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});

const ESC = String.fromCharCode(27);
const STATUS: TuiStatus = {
  model: "stub-model", sandbox: true, turn: 1, inputTokens: 120, outputTokens: 40, costUsd: 0,
  costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready",
};
const ANSWER = "The tool returned. First bytes of the result:";
const USER_TEXT = "list the files please";

/** A controller that paints one finished exchange: a user line, an answer, a tool card and a failed one. */
function conversation(): ChatTuiController {
  return {
    start(h: TuiEventHandlers) {
      h.onStatus(STATUS);
      h.onMessage({ id: "u1", role: "user", text: USER_TEXT });
      h.onTool({ id: "t1", name: "terminal_exec", state: "ok", detail: "ls", elapsedMs: 40, output: "README.md\nsrc" });
      h.onTool({ id: "t2", name: "file_write", state: "failed", detail: "/etc/x", elapsedMs: 5, output: "EACCES: permission denied" });
      h.onMessage({ id: "a1", role: "assistant", text: ANSWER });
    },
    submit() {},
    interrupt() {},
    resolveApproval() {},
    stop() {},
  } as unknown as ChatTuiController;
}

const settle = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Every SGR sequence's parameter list, in order (`ESC[1;38;2;1;2;3m` → [1, 38, 2, 1, 2, 3]). */
function sgrRuns(frame: string): number[][] {
  return [...frame.matchAll(new RegExp(`${ESC}\\[([0-9;:]*)m`, "g"))].map((m) =>
    (m[1] ?? "").length === 0 ? [0] : (m[1] ?? "").split(/[;:]/).map(Number));
}

/** The SGR codes that set or reset a COLOUR (fg 30-39, 90-97, 38;…; bg 40-49, 100-107, 48;…). */
function colourCodes(frame: string): number[] {
  const out: number[] = [];
  for (const run of sgrRuns(frame)) {
    for (let i = 0; i < run.length; i += 1) {
      const code = run[i] ?? 0;
      if ((code >= 30 && code <= 49) || (code >= 90 && code <= 97) || (code >= 100 && code <= 107)) out.push(code);
      if (code === 38 || code === 48) i += run[i + 1] === 5 ? 2 : 4; // skip the colour's own arguments
    }
  }
  return out;
}

/** The foreground in force where `needle` starts: "default" or the SGR that set it ("38;2;r;g;b"). */
function foregroundAt(frame: string, needle: string): string {
  const at = frame.indexOf(needle);
  expect(at, `"${needle}" is on screen`).toBeGreaterThanOrEqual(0);
  let fg = "default";
  for (const m of frame.slice(0, at).matchAll(new RegExp(`${ESC}\\[([0-9;:]*)m`, "g"))) {
    const run = (m[1] ?? "").length === 0 ? [0] : (m[1] ?? "").split(/[;:]/).map(Number);
    for (let i = 0; i < run.length; i += 1) {
      const code = run[i] ?? 0;
      if (code === 0 || code === 39) fg = "default";
      else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) fg = String(code);
      else if (code === 38) {
        const width = run[i + 1] === 5 ? 2 : 4;
        fg = run.slice(i, i + 1 + width).join(";");
        i += width;
      } else if (code === 48) i += run[i + 1] === 5 ? 2 : 4;
    }
  }
  return fg;
}

describe("X02 — body text uses the terminal's own foreground (ROB-01)", () => {
  it("on a LIGHT terminal the answer, the `omega` header and the user's `you` header carry no colour code", async () => {
    setAutoThemeBackground("light"); // what entry.tsx registers after the terminal answers OSC 11 with white
    const { lastFrame } = render(
      <ChatApp controller={conversation()} initialStatus={STATUS} columns={80} theme={resolveTuiTheme("auto")}
        env={{ TERM: "xterm-256color" } as NodeJS.ProcessEnv} />
    );
    await settle();
    const frame = lastFrame() ?? "";
    expect(foregroundAt(frame, ANSWER)).toBe("default");
    expect(foregroundAt(frame, "▌ omega")).toBe("default");
    expect(foregroundAt(frame, "▌ you")).toBe("default");
    expect(frame).toContain(USER_TEXT);
    // The old default's near-white (#ececec) is nowhere in the frame.
    expect(frame).not.toContain(`${ESC}[38;2;236;236;236m`);
  });

  it("with the background UNKNOWN, no panel is filled and the answer is still the terminal's foreground", async () => {
    setAutoThemeBackground(undefined); // no OSC 11 answer, no COLORFGBG, no remembered measurement
    const { lastFrame } = render(
      <ChatApp controller={conversation()} initialStatus={STATUS} columns={80} theme={resolveTuiTheme("auto")}
        env={{ TERM: "xterm-256color" } as NodeJS.ProcessEnv} />
    );
    await settle();
    const frame = lastFrame() ?? "";
    expect(foregroundAt(frame, ANSWER)).toBe("default");
    const backgrounds = colourCodes(frame).filter((code) => (code >= 40 && code <= 48) || (code >= 100 && code <= 107));
    expect(backgrounds, "no background fill of any kind").toEqual([]);
  });
});

describe("X02 — `/access off` restores the shipped default theme, `auto`, not the dark palette", () => {
  /** Generous bounds: this flow is three slash commands through the whole App, on a loaded host too. */
  const WAIT = { timeout: 10_000, interval: 20 };
  /** The frame's text without its SGR codes (the menu footers are matched as text). */
  const plainText = (frame: string | undefined): string => (frame ?? "").replace(new RegExp(`${ESC}\\[[0-9;:]*m`, "g"), "");
  /** Type a slash line, close its menu if one opened, wait out the Alt+Enter window, press Enter. */
  async function submitLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
    stdin.write(line);
    await vi.waitFor(() => expect(plainText(lastFrame())).toContain(line), WAIT);
    await settle(60);
    if (/· esc(?: dismiss)?\s*$/mu.test(plainText(lastFrame()))) stdin.write(ESC);
    await vi.waitFor(() => expect(plainText(lastFrame())).not.toMatch(/· esc(?: dismiss)?\s*$/mu), WAIT);
    await settle(COMPOSER_ALT_ENTER_MS + 10);
    stdin.write("\r");
  }

  it("on a LIGHT terminal `/access on` then `/access off` saves and shows `auto` (the light palette), never `color`", async () => {
    setAutoThemeBackground("light"); // the terminal answered OSC 11 with white
    const dir = mkdtempSync(path.join(tmpdir(), "omega-access-off-"));
    try {
      const omegaHome = path.join(dir, "omega-home");
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={conversation()} initialStatus={STATUS} columns={100} theme={resolveTuiTheme("auto")}
          workspaceRoot={dir} env={{ TERM: "xterm-256color", OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"), WAIT);
      await submitLine(stdin, lastFrame, "/access on");
      await vi.waitFor(() => expect(plainText(lastFrame())).toContain("accessibility on"), WAIT);
      await submitLine(stdin, lastFrame, "/access off");
      await vi.waitFor(() => expect(plainText(lastFrame())).toContain("accessibility off"), WAIT);
      const saved = JSON.parse(readFileSync(path.join(omegaHome, "tui-preferences.json"), "utf8")) as { theme?: unknown };
      expect(saved.theme, "the theme every later launch opens on").toBe(DEFAULT_TUI_THEME_NAME);
      await submitLine(stdin, lastFrame, "/access status");
      await vi.waitFor(() => expect(plainText(lastFrame())).toContain(`${DEFAULT_TUI_THEME_NAME} theme`), WAIT);
      const frame = lastFrame() ?? "";
      // The dark palette's muted #a1a1a1 (2.6:1 on white) and accent #4d9dff (2.8:1) are gone; the
      // light palette's muted #4b5563 is what the secondary text is drawn in.
      expect(frame).not.toContain(`${ESC}[38;2;161;161;161m`);
      expect(frame).not.toContain(`${ESC}[38;2;77;157;255m`);
      expect(frame).toContain(`${ESC}[38;2;75;85;99m`);
      unmount();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("X13 — NO_COLOR writes no colour SGR at all (ROB-02)", () => {
  it("a whole exchange renders with zero 3x / 9x / 38 / 4x / 10x / 48 codes; dim and bold carry the hierarchy", async () => {
    const { lastFrame } = render(
      <ChatApp controller={conversation()} initialStatus={STATUS} columns={80}
        env={{ TERM: "xterm-256color", NO_COLOR: "1" } as NodeJS.ProcessEnv} />
    );
    await settle();
    const frame = lastFrame() ?? "";
    expect(frame).toContain(ANSWER);
    expect(frame).toContain("EACCES");
    expect(colourCodes(frame)).toEqual([]);
    const codes = sgrRuns(frame).flat();
    expect(codes).toContain(2); // dim: hints, secondary text, borders
    expect(codes).toContain(1); // bold: headers, accents, errors
  });
});

describe("X12 — a late OSC 11 answer never reaches the draft or the model (ROB-07)", () => {
  function recordingController(): ChatTuiController & { readonly submitted: string[] } {
    const submitted: string[] = [];
    return {
      submitted,
      start(h: TuiEventHandlers) { h.onStatus({ statusLabel: "ready", busy: false }); },
      submit(text: string) { submitted.push(text); },
      interrupt() {},
      resolveApproval() {},
      stop() {},
    } as unknown as ChatTuiController & { readonly submitted: string[] };
  }

  it.each([
    ["ST-terminated", `${ESC}]11;rgb:ffff/ffff/ffff${ESC}\\`],
    ["BEL-terminated", `${ESC}]11;rgb:ffff/ffff/ffff\u0007`],
  ])("an %s answer and the DA1 answer arriving after mount are dropped; the typed task is sent exactly", async (_label, answer) => {
    const controller = recordingController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={80} env={{ TERM: "xterm-256color" } as NodeJS.ProcessEnv} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(answer); // the terminal's answer, 0.7 s late over a slow link
    await settle(30);
    stdin.write(`${ESC}[?62;22c`); // and the DA1 answer behind it
    await settle(30);
    expect(lastFrame() ?? "").not.toContain("11;rgb");
    stdin.write("#shell list files");
    await settle(30);
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.submitted).toEqual(["#shell list files"]));
    expect(lastFrame() ?? "").not.toContain("]11;");
  });
});

/** A fresh workspace and OMEGA_HOME, with `prefs` saved as tui-preferences.json (what `/theme`, `/skin`, `/access` save). */
function savedPreferences(prefs?: Record<string, unknown>): { readonly root: string; readonly omegaHome: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-appearance-b03b-"));
  const omegaHome = path.join(root, "omega-home");
  mkdirSync(omegaHome, { recursive: true });
  if (prefs !== undefined) writeFileSync(path.join(omegaHome, "tui-preferences.json"), `${JSON.stringify(prefs)}\n`);
  return { root, omegaHome };
}

const WAIT_LONG = { timeout: 10_000, interval: 20 };

/**
 * The crash card's own bytes in a frame: from the start of the line holding its top border to the end.
 * ink-testing-library frames repeat every static line written since mount before the live output, and
 * those lines keep the palette they were drawn in.
 */
function crashCard(frame: string): string {
  const title = frame.indexOf("omega chat crashed");
  expect(title, "the crash card is on screen").toBeGreaterThanOrEqual(0);
  const top = frame.lastIndexOf("╭", title);
  return frame.slice(frame.lastIndexOf("\n", top) + 1);
}
const stripSgr = (frame: string | undefined): string => (frame ?? "").replace(new RegExp(`${ESC}\\[[0-9;:]*m`, "g"), "");

describe("the mono skin draws the brand and the user's prefix in the terminal's own colour", () => {
  it("on a LIGHT terminal at 24-bit colour, `▌ omega` and `▌ you` carry no foreground code, and no white or grey is written", async () => {
    setAutoThemeBackground("light"); // the terminal answered OSC 11 with white
    const { root, omegaHome } = savedPreferences({ skin: "mono" });
    try {
      const { lastFrame } = render(
        <ChatApp controller={conversation()} initialStatus={STATUS} columns={80} theme={resolveTuiTheme("auto")}
          workspaceRoot={root} env={{ TERM: "xterm-256color", OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
      await settle();
      const frame = lastFrame() ?? "";
      expect(foregroundAt(frame, "▌ omega")).toBe("default"); // was 37 (white on white)
      expect(foregroundAt(frame, "▌ you")).toBe("default"); // was 37
      // The skin's accents were white (37), bright white (97) and grey (90): none is written now.
      const named = colourCodes(frame).filter((code) => code === 37 || code === 97 || code === 90);
      expect(named, "no white, bright white or grey from the skin").toEqual([]);
      // Control: the light palette under the skin still draws its own hues (secondary text #4b5563).
      expect(frame).toContain(`${ESC}[38;2;75;85;99m`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("`/access on` (the plain theme under the mono skin, as it saves them) writes no colour SGR on a colour terminal", async () => {
    const { root, omegaHome } = savedPreferences({ theme: "plain", skin: "mono", motion: "off", indicator: "line" });
    try {
      const { lastFrame, frames } = render(
        <ChatApp controller={conversation()} initialStatus={STATUS} columns={80}
          workspaceRoot={root} env={{ TERM: "xterm-256color", OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
      await settle();
      expect(lastFrame() ?? "").toContain("> OMEGA"); // the mono skin's ASCII mark is on
      expect(colourCodes(frames.join(""))).toEqual([]); // was 37, 97 and 90 from the skin
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("NO_COLOR: every main screen of the whole App writes no colour SGR, the crash card included", () => {
  const CATALOG: readonly TuiModelOption[] = [
    { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: false, via: "none" },
    { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
  ];

  /**
   * The exchange above, plus a model catalog, an approval on demand, and a render-time failure on
   * demand: once `crash()` is called, the next render reads `controllerIdentity`, which throws inside
   * ChatApp's render, so the boundary around it shows the crash card. The status it sends carries `busy`,
   * so ChatApp itself renders again: a label-only status goes to the live stream store, which only the
   * working indicator reads, and would never reach that getter.
   */
  function crashableController() {
    let handlers: TuiEventHandlers | undefined;
    let failing = false;
    const controller = {
      get controllerIdentity(): undefined {
        if (failing) throw new Error("render failed for the NO_COLOR proof");
        return undefined;
      },
      start(h: TuiEventHandlers) {
        handlers = h;
        conversation().start(h);
        h.onModelOptions(CATALOG);
      },
      submit() {},
      interrupt() {},
      resolveApproval() {},
      stop() {},
    } as unknown as ChatTuiController;
    return {
      controller,
      approve: (): void => handlers?.onApproval({ id: "ap-1", command: "rm -rf build", risk: "high", factor: "shell", kind: "shell", detail: "deletes ./build" }),
      crash: (): void => { failing = true; handlers?.onStatus({ statusLabel: "working", busy: true }); },
    };
  }

  /** Type a slash line, close its menu if one opened, wait out the Alt+Enter window, press Enter. */
  async function submitLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
    stdin.write(line);
    await vi.waitFor(() => expect(stripSgr(lastFrame())).toContain(line), WAIT_LONG);
    await settle(60);
    if (/· esc(?: dismiss)?\s*$/mu.test(stripSgr(lastFrame()))) stdin.write(ESC);
    await vi.waitFor(() => expect(stripSgr(lastFrame())).not.toMatch(/· esc(?: dismiss)?\s*$/mu), WAIT_LONG);
    await settle(COMPOSER_ALT_ENTER_MS + 10);
    stdin.write("\r");
  }

  it("composer, tool cards, the slash-command picker, the model picker, an approval card and the crash card", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { root, omegaHome } = savedPreferences({ theme: "color" }); // a saved colour theme, which NO_COLOR overrides
    try {
      const env = { TERM: "xterm-256color", NO_COLOR: "1", OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv;
      const live = crashableController();
      const { lastFrame, frames, stdin } = render(
        <TuiCrashBoundary env={env}>
          <ChatApp controller={live.controller} initialStatus={STATUS} columns={100} workspaceRoot={root} env={env} />
        </TuiCrashBoundary>
      );
      const seen = (needle: string): Promise<void> =>
        vi.waitFor(() => expect(stripSgr(lastFrame())).toContain(needle), WAIT_LONG);
      const screens: Record<string, number> = {};
      const mark = (name: string): void => { screens[name] = frames.length; };

      await seen("type a task"); // the composer
      await seen("EACCES"); // the failed tool card
      mark("composer + tool cards");

      stdin.write("/"); // the slash-command picker
      await vi.waitFor(() => expect(stripSgr(lastFrame())).toMatch(/· esc(?: dismiss)?\s*$/mu), WAIT_LONG);
      mark("slash picker");
      stdin.write(ESC);
      await vi.waitFor(() => expect(stripSgr(lastFrame())).not.toMatch(/· esc(?: dismiss)?\s*$/mu), WAIT_LONG);
      stdin.write("\u007f"); // clear the `/` the picker was opened with
      await settle(60);

      await submitLine(stdin, lastFrame, "/model"); // the model picker
      await seen("select model");
      mark("model picker");
      stdin.write(ESC);
      await seen("type a task");

      live.approve(); // an approval card
      await seen("rm -rf build");
      mark("approval card");

      live.crash(); // and the crash card
      await seen("omega chat crashed");
      mark("crash card");

      const all = frames.join("");
      expect(Object.keys(screens)).toEqual(["composer + tool cards", "slash picker", "model picker", "approval card", "crash card"]);
      expect(colourCodes(all)).toEqual([]); // was [31, 39, …]: the crash card's hard-coded red
      expect(colourCodes(crashCard(lastFrame() ?? ""))).toEqual([]);
      expect(sgrRuns(all).flat()).toContain(1); // bold still carries the hierarchy
      expect(stripSgr(lastFrame())).toContain("✗ omega chat crashed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("with NO_COLOR unset, `/theme plain` and then a crash: the crash card writes no colour SGR either", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { root, omegaHome } = savedPreferences();
    try {
      const env = { TERM: "xterm-256color", OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv;
      const live = crashableController();
      const { lastFrame, frames, stdin } = render(
        <TuiCrashBoundary env={env}>
          <ChatApp controller={live.controller} initialStatus={STATUS} columns={100} workspaceRoot={root} env={env} />
        </TuiCrashBoundary>
      );
      await vi.waitFor(() => expect(stripSgr(lastFrame())).toContain("type a task"), WAIT_LONG);
      await submitLine(stdin, lastFrame, "/theme plain");
      await vi.waitFor(() => expect(stripSgr(lastFrame())).toContain("theme → plain"), WAIT_LONG);
      await settle();
      const before = frames.length;
      live.crash();
      await vi.waitFor(() => expect(stripSgr(lastFrame())).toContain("omega chat crashed"), WAIT_LONG);
      const cards = frames.slice(before).filter((frame) => stripSgr(frame).includes("omega chat crashed")).map(crashCard);
      expect(cards.length).toBeGreaterThan(0);
      expect(colourCodes(cards.join(""))).toEqual([]); // was [31, 39, …]: red under `/theme plain`
      expect(stripSgr(cards.at(-1))).toContain("✗ omega chat crashed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("ruling 272 — an explicitly chosen theme always wins, whether or not the terminal reports its background", () => {
  /** The finished exchange above, plus one more finished exchange with a tool card on demand, drawn in the palette then in force. */
  function liveConversation() {
    let handlers: TuiEventHandlers | undefined;
    const controller = {
      start(h: TuiEventHandlers) {
        handlers = h;
        conversation().start(h);
      },
      submit() {},
      interrupt() {},
      resolveApproval() {},
      stop() {},
    } as unknown as ChatTuiController;
    return {
      controller,
      tool: (): void => {
        handlers?.onMessage({ id: "u9", role: "user", text: "and again" });
        handlers?.onTool({ id: "t9", name: "terminal_exec", state: "ok", detail: "ls", elapsedMs: 40, output: "AFTER.md\nsrc" });
        handlers?.onMessage({ id: "a9", role: "assistant", text: "Listed again." });
      },
    };
  }

  /**
   * A tool card's colour SGRs (each distinct `38;…`/`48;…` or named colour it sets, sorted) and how many
   * of its inner rows carry a fill, from the line of the top border above the last `needle` to its bottom.
   */
  function card(frame: string, needle: string): { readonly colours: string[]; readonly rows: number; readonly filled: number } {
    const at = frame.lastIndexOf(needle);
    expect(at, `"${needle}" is on screen`).toBeGreaterThanOrEqual(0);
    const top = frame.lastIndexOf("╭", at);
    const end = frame.indexOf("\n", frame.indexOf("╰", at));
    const bytes = frame.slice(frame.lastIndexOf("\n", top) + 1, end < 0 ? undefined : end);
    const colours = new Set<string>();
    for (const run of sgrRuns(bytes)) {
      for (let i = 0; i < run.length; i += 1) {
        const code = run[i] ?? 0;
        if (code === 38 || code === 48) {
          const width = run[i + 1] === 5 ? 3 : 5;
          colours.add(run.slice(i, i + width).join(";"));
          i += width - 1;
        } else if ((code >= 30 && code <= 37) || (code >= 40 && code <= 47) || (code >= 90 && code <= 97) || (code >= 100 && code <= 107)) {
          colours.add(String(code));
        }
      }
    }
    const inner = bytes.split("\n").slice(1, -1);
    return { colours: [...colours].sort(), rows: inner.length, filled: inner.filter((row) => row.includes(`${ESC}[48;`)).length };
  }

  // A tool card's SGR codes, pinned per palette: the edge and the name in the accent, the detail in muted,
  // the elapsed time in dim, and, where the palette is drawn in full, the fill behind every inner row.
  const DARK_CARD = ["38;2;77;157;255", "38;2;161;161;161", "38;2;110;110;110", "48;2;23;23;23"].sort(); // #4d9dff #a1a1a1 #6e6e6e on #171717
  const LIGHT_CARD = ["38;2;11;87;208", "38;2;75;85;99", "38;2;106;106;106", "48;2;247;247;247"].sort(); // #0b57d0 #4b5563 #6a6a6a on #f7f7f7
  const NEUTRAL_CARD = ["38;2;47;124;246", "38;2;118;118;118", "38;2;128;128;128"].sort(); // #2f7cf6 #767676 #808080, no fill
  const UP = `${ESC}[A`;

  /** Type a slash line, close its menu if one opened, wait out the Alt+Enter window, press Enter. */
  async function submitLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
    stdin.write(line);
    await vi.waitFor(() => expect(stripSgr(lastFrame())).toContain(line), WAIT_LONG);
    await settle(60);
    if (/· esc(?: dismiss)?\s*$/mu.test(stripSgr(lastFrame()))) stdin.write(ESC);
    await vi.waitFor(() => expect(stripSgr(lastFrame())).not.toMatch(/· esc(?: dismiss)?\s*$/mu), WAIT_LONG);
    await settle(COMPOSER_ALT_ENTER_MS + 10);
    stdin.write("\r");
  }

  /** Mount the App as a real launch does: a file-backed OMEGA_HOME and the `auto` resolution as its fallback palette. */
  function launch(prefs: Record<string, unknown> | undefined, env: Record<string, string> = {}) {
    const saved = savedPreferences(prefs);
    const live = liveConversation();
    const mounted = render(
      <ChatApp controller={live.controller} initialStatus={STATUS} columns={80} theme={resolveTuiTheme(DEFAULT_TUI_THEME_NAME)}
        workspaceRoot={saved.root} env={{ TERM: "xterm-256color", OMEGA_HOME: saved.omegaHome, ...env } as NodeJS.ProcessEnv} />
    );
    return { ...mounted, ...saved, live };
  }

  it.each([
    ["dark", DARK_CARD],
    ["color", DARK_CARD],
    ["light", LIGHT_CARD],
  ])("a saved `/theme %s`, with nothing reporting the background: the card is drawn in that palette, its fill included", async (name, expected) => {
    setAutoThemeBackground(undefined); // no OSC 11 answer (or TERM=dumb, never asked), no COLORFGBG, no remembered measurement
    const { lastFrame, root } = launch({ theme: name });
    try {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
      await settle();
      const drawn = card(lastFrame() ?? "", "README.md");
      expect(drawn.colours).toEqual(expected); // was the same without its 48;2 fill
      expect(drawn.rows).toBe(4);
      expect(drawn.filled).toBe(drawn.rows); // was 0
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("`/theme dark` typed in the session, with nothing reporting the background: the next card is drawn in full", async () => {
    setAutoThemeBackground(undefined);
    const { lastFrame, stdin, root, live } = launch(undefined);
    try {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
      expect(card(lastFrame() ?? "", "README.md")).toEqual({ colours: NEUTRAL_CARD, rows: 4, filled: 0 }); // nothing chosen yet
      await submitLine(stdin, lastFrame, "/theme dark");
      await vi.waitFor(() => expect(stripSgr(lastFrame())).toContain("theme → dark"), WAIT_LONG);
      live.tool();
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("AFTER.md"), WAIT_LONG);
      await settle();
      expect(card(lastFrame() ?? "", "AFTER.md")).toEqual({ colours: DARK_CARD, rows: 4, filled: 4 }); // was filled: 0
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("the theme configurator's kept choice, with nothing reporting the background: its preview and the next card are drawn in full", async () => {
    setAutoThemeBackground(undefined);
    const { lastFrame, stdin, root, live, omegaHome } = launch(undefined);
    try {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
      await submitLine(stdin, lastFrame, "/theme");
      await vi.waitFor(() => expect(stripSgr(lastFrame())).toContain("theme — live preview"), WAIT_LONG);
      await settle(80); // let the overlay's useInput settle before the arrow key
      stdin.write(UP); // from `auto` up to `dark`: previewed live
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`${ESC}[48;2;23;23;23m`), WAIT_LONG); // was never filled
      await settle(60);
      stdin.write("\r"); // keep it
      await vi.waitFor(() => expect(stripSgr(lastFrame())).toContain("theme → dark (saved)"), WAIT_LONG);
      const saved = JSON.parse(readFileSync(path.join(omegaHome, "tui-preferences.json"), "utf8")) as { theme?: unknown };
      expect(saved.theme).toBe("dark");
      live.tool();
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("AFTER.md"), WAIT_LONG);
      await settle();
      expect(card(lastFrame() ?? "", "AFTER.md")).toEqual({ colours: DARK_CARD, rows: 4, filled: 4 }); // was filled: 0
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("control: with no theme chosen and nothing reporting the background, `auto` keeps the neutral palette, with no fill", async () => {
    setAutoThemeBackground(undefined);
    for (const prefs of [undefined, { theme: "auto" }]) {
      const { lastFrame, root, unmount } = launch(prefs);
      try {
        await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
        await settle();
        expect(card(lastFrame() ?? "", "README.md"), JSON.stringify(prefs)).toEqual({ colours: NEUTRAL_CARD, rows: 4, filled: 0 });
        unmount();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it.each([
    ["light", LIGHT_CARD],
    ["dark", DARK_CARD],
  ])("control: with no theme chosen, a %s answer chooses the palette as before, its fill included", async (ground, expected) => {
    setAutoThemeBackground(ground as "light" | "dark");
    const { lastFrame, root } = launch(undefined);
    try {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
      await settle();
      expect(card(lastFrame() ?? "", "README.md")).toEqual({ colours: expected, rows: 4, filled: 4 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pin: a saved dark theme on a terminal that reports LIGHT keeps its hues and leaves off only the fill, under which the terminal's own text would vanish", async () => {
    setAutoThemeBackground("light");
    const { lastFrame, root } = launch({ theme: "dark" });
    try {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
      await settle();
      expect(card(lastFrame() ?? "", "README.md")).toEqual({ colours: DARK_CARD.filter((c) => !c.startsWith("48;")), rows: 4, filled: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("NO_COLOR with a saved dark theme and nothing reporting the background still writes no colour SGR", async () => {
    setAutoThemeBackground(undefined);
    const { lastFrame, frames, root } = launch({ theme: "dark" }, { NO_COLOR: "1" });
    try {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ANSWER), WAIT_LONG);
      await settle();
      expect(colourCodes(frames.join(""))).toEqual([]);
      expect(sgrRuns(frames.join("")).flat()).toContain(2); // dim still carries the hierarchy
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
