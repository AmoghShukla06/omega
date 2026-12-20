import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Text } from "ink";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Ink writes colour only when chalk detects a colour terminal, and chalk reads FORCE_COLOR once, at
// import. Set it before any import below is evaluated (vi.hoisted runs first) and restore it after,
// so the colour assertions below read the SGR codes a 24-bit terminal would get.
const savedForceColor = vi.hoisted(() => {
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});

import { render } from "ink-testing-library";
import { defaultTuiTheme, lightTuiTheme, neutralTuiTheme, plainTuiTheme, setAutoThemeBackground } from "../theme.js";
import { TuiCrashBoundary } from "./TuiCrashBoundary.js";

const SECRET = "sk-ant-crash-boundary-secret-424242";
const ESC = String.fromCharCode(27);

const homes: string[] = [];
afterEach(() => {
  setAutoThemeBackground(undefined);
  vi.restoreAllMocks();
});
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});

function Thrower(): null {
  throw new Error(`kaboom while painting: Bearer ${SECRET}`);
}

/** A fresh OMEGA_HOME, holding `prefs` as tui-preferences.json when given (what `/theme`, `/skin`, `/access` save). */
function omegaHome(prefs?: Record<string, unknown>): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-crash-card-"));
  homes.push(root);
  const home = path.join(root, ".omega");
  mkdirSync(home, { recursive: true });
  if (prefs !== undefined) writeFileSync(path.join(home, "tui-preferences.json"), `${JSON.stringify(prefs)}\n`);
  return home;
}

/** Render a crash and return its frame (raw, SGR codes included). */
function crashFrame(props: { readonly theme?: typeof defaultTuiTheme; readonly env: NodeJS.ProcessEnv }): string {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { lastFrame } = render(
    <TuiCrashBoundary {...props}>
      <Thrower />
    </TuiCrashBoundary>
  );
  const frame = lastFrame() ?? "";
  expect(frame).toContain("omega chat crashed");
  return frame;
}

/** Each SGR sequence's parameters, in order. */
function sgrRuns(frame: string): number[][] {
  return [...frame.matchAll(new RegExp(`${ESC}\\[([0-9;:]*)m`, "g"))].map((m) =>
    (m[1] ?? "").length === 0 ? [0] : (m[1] ?? "").split(/[;:]/).map(Number));
}

/** The SGR codes that set or reset a colour: 30-49, 90-97, 100-107 (38 and 48 with their arguments). */
function colourCodes(frame: string): number[] {
  const out: number[] = [];
  for (const run of sgrRuns(frame)) {
    for (let i = 0; i < run.length; i += 1) {
      const code = run[i] ?? 0;
      if ((code >= 30 && code <= 49) || (code >= 90 && code <= 97) || (code >= 100 && code <= 107)) out.push(code);
      if (code === 38 || code === 48) i += run[i + 1] === 5 ? 2 : 4;
    }
  }
  return out;
}

/** `#rrggbb` as the 24-bit foreground SGR Ink writes for it. */
function fg(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `${ESC}[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
}

describe("TuiCrashBoundary (audit: a render crash must show a card, not vanish into exit-0)", () => {
  it("renders children untouched when nothing throws", () => {
    const { lastFrame } = render(
      <TuiCrashBoundary>
        <Text>hello transcript</Text>
      </TuiCrashBoundary>
    );
    expect(lastFrame() ?? "").toContain("hello transcript");
  });

  it("a component throw renders the crash card with the redacted cause and the stable code", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onCrash = vi.fn();
    const { lastFrame } = render(
      <TuiCrashBoundary onCrash={onCrash} env={{ OMEGA_HOME: omegaHome() }}>
        <Thrower />
      </TuiCrashBoundary>
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("omega chat crashed");
    expect(frame).toContain("internal error");
    expect(frame).toContain("/bug");
    expect(frame).toContain("[TUI-CRASH-001]");
    expect(frame).toContain("kaboom while painting");
    expect(frame).not.toContain(SECRET);
    // The host (entry.tsx) exits non-zero off this callback — it must fire with the redacted detail.
    expect(onCrash).toHaveBeenCalledOnce();
    const detail = onCrash.mock.calls[0]![0] as string;
    expect(detail).toContain("kaboom while painting");
    expect(detail).not.toContain(SECRET);
  });

  it("remounts the presentation once, keeps the first crash recoverable, and makes the next crash terminal", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let allowRecovery = false;
    let throwAgain = false;
    function Crashable() {
      if (!allowRecovery || throwAgain) {
        throw new Error(throwAgain ? "second paint failed" : "first paint failed");
      }
      return <Text>presentation recovered</Text>;
    }
    const onCrash = vi.fn((_detail: string, _error: unknown, recoverable?: boolean) => {
      if (recoverable) allowRecovery = true;
    });
    const env = { OMEGA_HOME: omegaHome() };
    const app = render(
      <TuiCrashBoundary recoverOnce onCrash={onCrash} env={env}>
        <Crashable />
      </TuiCrashBoundary>
    );

    expect(app.lastFrame() ?? "").toContain("reloaded after render error");
    expect(app.lastFrame() ?? "").toContain("presentation recovered");
    expect(onCrash).toHaveBeenNthCalledWith(1, expect.stringContaining("first paint failed"), expect.any(Error), true);

    throwAgain = true;
    app.rerender(
      <TuiCrashBoundary recoverOnce onCrash={onCrash} env={env}>
        <Crashable />
      </TuiCrashBoundary>
    );
    expect(app.lastFrame() ?? "").toContain("omega chat crashed");
    expect(app.lastFrame() ?? "").toContain("second paint failed");
    expect(onCrash).toHaveBeenNthCalledWith(2, expect.stringContaining("second paint failed"), expect.any(Error), false);
    app.unmount();
  });
});

describe("the crash card honours NO_COLOR and `/theme plain`", () => {
  it("under NO_COLOR it writes no colour SGR, even when handed a colour palette: the ✗ glyph and bold carry it", () => {
    const frame = crashFrame({ theme: defaultTuiTheme, env: { NO_COLOR: "1", OMEGA_HOME: omegaHome({ theme: "color" }) } });
    expect(colourCodes(frame)).toEqual([]); // was [31, 39, 31, 39, …]: a hard-coded red border and title
    expect(frame).toContain("✗ omega chat crashed");
    expect(sgrRuns(frame).flat()).toContain(1); // bold
  });

  it("under the plain theme it writes no colour SGR: handed the plain palette, and with `/theme plain` saved", () => {
    expect(colourCodes(crashFrame({ theme: plainTuiTheme, env: { OMEGA_HOME: omegaHome() } }))).toEqual([]);
    const saved = crashFrame({ env: { OMEGA_HOME: omegaHome({ theme: "plain" }) } });
    expect(colourCodes(saved)).toEqual([]);
    expect(saved).toContain("✗ omega chat crashed");
  });

  it("with `/access on` saved (the plain theme and the mono skin) it writes no colour SGR", () => {
    const frame = crashFrame({ env: { OMEGA_HOME: omegaHome({ theme: "plain", skin: "mono", motion: "off", indicator: "line" }) } });
    expect(colourCodes(frame)).toEqual([]);
  });

  it("control: on a colour theme the card takes that theme's danger colour, never the terminal's own red (SGR 31)", () => {
    const dark = crashFrame({ theme: defaultTuiTheme, env: { OMEGA_HOME: omegaHome() } });
    expect(dark).toContain(fg(defaultTuiTheme.danger));
    expect(colourCodes(dark)).not.toContain(31);

    // The saved theme is what the card reads when no palette is handed to it: `/theme light` on a light terminal.
    setAutoThemeBackground("light");
    const light = crashFrame({ env: { OMEGA_HOME: omegaHome({ theme: "light" }) } });
    expect(light).toContain(fg(lightTuiTheme.danger));
    expect(light).not.toContain(fg(defaultTuiTheme.danger));

    // A fresh install opens on `auto`: with the background unknown, that is the neutral palette.
    setAutoThemeBackground(undefined);
    const fresh = crashFrame({ env: { OMEGA_HOME: omegaHome() } });
    expect(fresh).toContain(fg(neutralTuiTheme.danger));
    expect(colourCodes(fresh)).not.toContain(31);
  });

  it("an unreadable or corrupt preferences file counts as none saved: the launch default, as the App opens on, not plain", () => {
    /** An OMEGA_HOME whose tui-preferences.json is corrupt JSON, or a directory (EISDIR on read). */
    const brokenHome = (kind: "corrupt" | "directory"): string => {
      const home = omegaHome();
      const file = path.join(home, "tui-preferences.json");
      if (kind === "corrupt") writeFileSync(file, "{\"theme\": \"plain\", not json\n");
      else mkdirSync(file);
      return home;
    };
    for (const kind of ["corrupt", "directory"] as const) {
      // The background registered at launch decides `auto`: light on a light terminal, neutral when unknown.
      setAutoThemeBackground("light");
      const light = crashFrame({ env: { OMEGA_HOME: brokenHome(kind) } });
      expect(light, kind).toContain(fg(lightTuiTheme.danger));
      setAutoThemeBackground(undefined);
      const unknown = crashFrame({ env: { OMEGA_HOME: brokenHome(kind) } });
      expect(unknown, kind).toContain(fg(neutralTuiTheme.danger));
      expect(colourCodes(unknown), kind).not.toEqual([]); // not the plain palette
    }
  });
});
