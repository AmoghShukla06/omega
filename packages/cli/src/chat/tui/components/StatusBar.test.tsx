import { afterAll, describe, expect, it, vi } from "vitest";

// Ink emits colour only when chalk detects a colour terminal, and chalk reads FORCE_COLOR once at
// module load. Pin TrueColor before importing ink so ANSI background assertions run deterministically.
const savedForceColor = vi.hoisted(() => {
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});

import { render } from "ink-testing-library";
import { DESIGNER_TUI_THEMES } from "../themes.js";
import { StatusBar, cacheExpiryWarning, resolveStatusBarSurface, fmtTokens, fmtCost, permissionModeChipLabel, shortWorkspacePath, workspaceStatusLabel } from "./StatusBar.js";
import { defaultTuiTheme } from "../theme.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import type { TuiStatus } from "../types.js";

afterAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});

const ESC = String.fromCharCode(27);
const ANSI_SGR_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

/** Strip ANSI escapes so assertions on pressure-colored composites work on the plain text. */
function plain(frame: string): string {
  return frame.replace(ANSI_SGR_RE, "");
}

function baseStatus(overrides: Partial<TuiStatus> = {}): TuiStatus {
  return {
    model: "claude-opus-4-8",
    sandbox: false,
    turn: 1,
    inputTokens: 1200,
    outputTokens: 340,
    costUsd: 0.0123,
    costPriced: true,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
    ...overrides
  };
}

describe("prompt-cache expiry warning", () => {
  const requestAt = 1_000;

  it("warns after the route TTL with an estimate and compact-first action", () => {
    expect(cacheExpiryWarning({
      busy: false,
      cacheWriteTtl: "5m",
      cacheWriteTracking: true,
      lastRequestAtMs: requestAt,
      contextUsed: 42_000,
    }, requestAt + 5 * 60_000 - 1)).toBeUndefined();
    expect(cacheExpiryWarning({
      busy: false,
      cacheWriteTtl: "5m",
      cacheWriteTracking: true,
      lastRequestAtMs: requestAt,
      contextUsed: 42_000,
    }, requestAt + 5 * 60_000)).toBe("⚠ next turn will re-send ~42k uncached tokens; /compact first?");
  });

  it("does not warn while a request is running or when the route has no cache TTL", () => {
    const expired = { cacheWriteTtl: "1h" as const, cacheWriteTracking: true, lastRequestAtMs: requestAt, contextUsed: 8_000 };
    expect(cacheExpiryWarning({ ...expired, busy: true }, requestAt + 60 * 60_000)).toBeUndefined();
    expect(cacheExpiryWarning({ ...expired, busy: false, cacheWriteTracking: false }, requestAt + 60 * 60_000)).toBeUndefined();
  });
});

describe("StatusBar (Ink HUD) — CALM DEFAULT essential-only line", () => {
  it("idle renders `<model> · <pct>%` and NOTHING of the retired segments", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ contextUsed: 42000, contextMax: 100000 })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    // Essential-only: model (claude- stripped) and the context percentage.
    expect(frame).toContain("opus-4-8");
    expect(frame).not.toContain("claude-opus-4-8");
    expect(frame).toContain("42%");
    // Retired: no bar chars, no token total, no sandbox/asks-first chips, no idle "ready".
    expect(frame).not.toContain("█");
    expect(frame).not.toContain("░");
    expect(frame).not.toContain("tok");
    expect(frame).not.toContain("sandboxed");
    expect(frame).not.toContain("asks first");
    expect(frame).not.toContain("ready");
  });

  it("the context % is a BARE pressure-colored number — no bar glyphs", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ contextUsed: 42000, contextMax: 100000 })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("42%");
    expect(frame).not.toContain("█");
    expect(frame).not.toContain("░");
  });

  it("busy shows NO spinner/label in the status line (the WorkingIndicator owns the animated 'thinking') — just model + %", () => {
    const { lastFrame, unmount } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ busy: true, statusLabel: "thinking", contextUsed: 42000, contextMax: 100000 })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    // No second spinner and no duplicated "thinking" — that only appeared once "thinking" showed twice.
    expect(frame).not.toContain(TUI_SPINNER_FRAMES[0]);
    expect(frame).not.toContain("thinking");
    expect(frame).toContain("opus-4-8");
    expect(frame).toContain("42%");
    // Exercises clear-on-unmount and stops the live interval from holding the test open.
    unmount();
  });

  it("a non-'ready' idle status label (e.g. interrupted) still shows", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ busy: false, statusLabel: "interrupted" })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("interrupted");
    expect(frame).toContain("opus-4-8");
  });

  it("never appends @providerId to the model — provider plumbing lives in /overview", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ providerId: "vertex" })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("opus-4-8");
    expect(frame).not.toContain("@vertex");
  });

  it("names the IMPLICIT keyless fallback plainly instead of the echo@echo machine token", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ model: "echo", providerId: "echo", keylessFallback: true })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("offline echo — /login");
    expect(frame).toContain("/login");
  });

  it("an EXPLICIT --backend echo run shows 'echo' honestly — never 'no model'", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ model: "echo", providerId: "echo" })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("echo");
    expect(frame).not.toContain("no model");
  });

  it("never shows cost or token totals in the always-on line — both live behind /overview", () => {
    const priced = baseStatus({ costPriced: true, costUsd: 0.0123, inputTokens: 12500, outputTokens: 840 });
    const frame = plain(render(<StatusBar theme={defaultTuiTheme} status={priced} columns={120} />).lastFrame() ?? "");
    expect(frame).not.toContain("$");
    expect(frame).not.toContain("tok");
    // Model is never gated — present on a narrow terminal too.
    const narrow = plain(render(<StatusBar theme={defaultTuiTheme} status={priced} columns={40} />).lastFrame() ?? "");
    expect(narrow).toContain("opus-4-8");
  });

  it("stays silent about the sandbox — 'sandboxed' moved to /status (the danger state screams via full-access)", () => {
    const on = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ sandbox: true })} columns={120} />
    ).lastFrame() ?? "");
    expect(on).not.toContain("sandbox");
  });

  it("shows the temporary task posture and its restore target", () => {
    const { lastFrame } = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({
        mode: "full-access",
        temporaryPermissionMode: { mode: "full-access", restoreTo: "plan" }
      })} columns={120} />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("full access · this task → plan");
  });

  it("keeps the FULL-ACCESS danger tag always-on — it screams with ⚠ + plain words", () => {
    const { lastFrame } = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode: "full-access" })} columns={120} />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("full access"); // plain words, not the full-access machine id
    expect(frame).not.toContain("full-access");
    expect(frame).toContain("⚠");
  });

  it("shows NO chip for the default permission mode — 'asks first' left the always-on line", () => {
    for (const mode of ["default", "on-request"]) {
      const frame = plain(render(
        <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode })} columns={120} />
      ).lastFrame() ?? "");
      expect(frame).not.toContain("asks first");
      // The model is still there — only the mode chip is gone.
      expect(frame).toContain("opus-4-8");
    }
  });

  it("does not render a persistent society/agents tag on the calm line", () => {
    const idle = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus()} columns={120} frames={TUI_SPINNER_FRAMES} society />
    ).lastFrame() ?? "");
    expect(idle).not.toContain("society");
    expect(idle).not.toContain("agent");

    const withCounts = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus()} columns={120} frames={TUI_SPINNER_FRAMES} society societyCounts={{ agents: 3, tools: 7 }} />
    ).lastFrame() ?? "");
    expect(withCounts).not.toContain("agents working");
    expect(withCounts).not.toContain("society");
  });
});

describe("StatusBar — workspace identity", () => {
  it("keeps the short path and branch visible after launch", () => {
    const home = process.env.HOME ?? "/Users/alice";
    const frame = plain(render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ workspacePath: `${home}/projects/omega`, branch: "feature/login" })}
        columns={120}
      />
    ).lastFrame() ?? "");
    expect(shortWorkspacePath(`${home}/projects/omega`, home)).toBe("~/projects/omega");
    expect(frame).toContain("⌂ ~/projects/omega");
    expect(frame).toContain("⑂ feature/login");
    expect(frame).toContain("opus-4-8");
  });

  it("marks running lanes that are editing isolated worktrees elsewhere", () => {
    expect(workspaceStatusLabel({ workspacePath: "/work/omega", branch: "main", backgroundWorktrees: 2 }))
      .toBe("⌂ /work/omega ⑂ main · +2 lanes elsewhere");
    const frame = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ workspacePath: "/work/omega", branch: "main", backgroundWorktrees: 1 })} columns={120} />
    ).lastFrame() ?? "");
    expect(frame).toContain("+1 lane elsewhere");
  });

  it("drops the workspace identity on a narrow terminal so the model and settled summary stay on the line", () => {
    const status = baseStatus({ workspacePath: "/tmp/omega-run/machine-0b1sb7/work", branch: "main" });
    const settle = { text: "✓ done in 2s", outcome: "done" } as const;
    const narrow = plain(render(<StatusBar theme={defaultTuiTheme} status={status} columns={60} settle={settle} />).lastFrame() ?? "");
    expect(narrow).not.toContain("⌂");
    expect(narrow).toContain("opus-4-8");
    expect(narrow).toContain("✓ done in 2s");
    const wide = plain(render(<StatusBar theme={defaultTuiTheme} status={status} columns={120} settle={settle} />).lastFrame() ?? "");
    expect(wide).toContain("⌂ …ega-run/machine-0b1sb7/work ⑂ main");
    expect(wide).toContain("✓ done in 2s");
  });

  it("names a managed worktree without leaking the absolute home directory", () => {
    const home = process.env.HOME ?? "/Users/alice";
    expect(workspaceStatusLabel({ workspacePath: `${home}/.omega/worktrees/fix-auth`, branch: "omega/worktree/fix-auth" }))
      .toBe("⌂ ~/.omega/worktrees/fix-auth ⑂ omega/worktree/fix-auth wt:fix-auth");
    expect(shortWorkspacePath("/Users/alice/a-very-long-project-name-that-needs-clipping", "/Users/alice")).toBe("…ct-name-that-needs-clipping");
  });
});

describe("StatusBar — pure helpers still exported for /overview", () => {
  it("fmtTokens/fmtCost humanize the HUD metrics (premium, not debug-style)", () => {
    expect(fmtTokens(840)).toBe("840");
    expect(fmtTokens(1540)).toBe("1.5k");
    expect(fmtTokens(21360)).toBe("21k");
    expect(fmtTokens(1_250_000)).toBe("1.3M");
    expect(fmtCost(0)).toBe("$0.00");
    expect(fmtCost(0.0034)).toBe("<$0.01"); // sub-cent doesn't read as $0.0000
    expect(fmtCost(0.0934)).toBe("$0.09");
    expect(fmtCost(0.21)).toBe("$0.21");
  });

  it("permissionModeChipLabel still translates the machine ids for /status", () => {
    expect(permissionModeChipLabel("full-access")).toBe("⚠ full access");
    expect(permissionModeChipLabel("default")).toBe("asks first");
    expect(permissionModeChipLabel("read-only")).toBe("read-only");
    expect(permissionModeChipLabel("plan")).toBe("plan (read-only)");
  });
});

describe("StatusBar — single clipped line (never wraps mid-word)", () => {
  const full = baseStatus({ providerId: "anthropic", branch: "main", mode: "on-request", inputTokens: 12500, outputTokens: 840, costUsd: 0.21, costPriced: true, contextUsed: 18000, contextMax: 200000, bgTasks: 1 });
  for (const columns of [100, 96, 80, 60]) {
    it(`renders exactly one line at columns=${columns}`, () => {
      const frame = render(<StatusBar theme={defaultTuiTheme} status={full} columns={columns} />).lastFrame() ?? "";
      const lines = frame.split("\n").filter((l) => l.trim().length > 0);
      expect(lines).toHaveLength(1);
      expect(plain(frame)).toContain("opus-4-8");
      expect(plain(lines[0] ?? "").length).toBeLessThanOrEqual(columns);
    });
  }
});

describe("context figure labelling (WOW-4)", () => {
  it("marks the HUD percentage as estimated until provider usage confirms it", () => {
    const estimated = render(
      <StatusBar
        theme={defaultTuiTheme}
        columns={80}
        status={baseStatus({
          contextUsed: 42000,
          contextMax: 100000,
          contextSegments: { system: 1000, pins: 0, history: 40000, toolSchemas: 1000, estimated: true },
        })}
      />
    );
    expect(plain(estimated.lastFrame() ?? "")).toContain("ctx ~42%");

    const confirmed = render(
      <StatusBar
        theme={defaultTuiTheme}
        columns={80}
        status={baseStatus({
          contextUsed: 42000,
          contextMax: 100000,
          contextSegments: { system: 1000, pins: 0, history: 40000, toolSchemas: 1000, estimated: false },
        })}
      />
    );
    expect(plain(confirmed.lastFrame() ?? "")).toContain("ctx 42%");
    expect(plain(confirmed.lastFrame() ?? "")).not.toContain("ctx ~42%");
  });

  it("labels the percentage `ctx N%` so a first-time reader knows what it measures", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        columns={80}
        status={baseStatus({ contextUsed: 42000, contextMax: 100000 })}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("ctx 42%");
    // Usage against the window, not only a percentage (model registry: the window can be set per model).
    expect(frame).toContain("ctx 42% (42k / 100k)");
  });

  it("BUG-014: hides ctx% when running in keylessFallback ('offline echo — /login') mode", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        columns={100}
        status={baseStatus({ model: "echo", keylessFallback: true, contextUsed: 2048, contextMax: 12800 })}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("offline echo — /login");
    expect(frame).not.toContain("ctx");
  });
});

describe("StatusBar — which provider answers", () => {
  const frame = (model: string, vendor: string): string => plain(render(
    <StatusBar theme={defaultTuiTheme} status={baseStatus({ model, vendor })} columns={100} />
  ).lastFrame() ?? "");

  it("tells apart two providers that serve one model id", () => {
    expect(frame("devin/claude-sonnet-5-5", "fx")).toContain("fx/devin/claude-sonnet-5-5");
    expect(frame("devin/claude-sonnet-5-5", "px")).toContain("px/devin/claude-sonnet-5-5");
  });

  it("keeps the short name for a model on the provider that makes it", () => {
    expect(frame("claude-opus-4-8", "anthropic")).toContain("opus-4-8");
    expect(frame("claude-opus-4-8", "anthropic")).not.toContain("anthropic");
  });

  it("gives the room to the settled summary on a narrow terminal", () => {
    const narrow = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ model: "stub-model:latest", vendor: "ollama", contextUsed: 14_000, contextMax: 128_000, statusLabel: "ready" })} columns={60} settle={{ text: "✓ done in 12s · 3 tools", outcome: "done" }} />
    ).lastFrame() ?? "");
    expect(narrow).toContain("✓ done in 12s");
    expect(narrow).not.toContain("ollama/");
  });
});

describe("StatusBar — a long model id", () => {
  const model = "accounts/fireworks/models/llama-v3p1-nemotron-70b-instruct";
  const line = (columns: number, overrides: Partial<TuiStatus>): string => {
    const frame = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ model, contextUsed: 16_000, contextMax: 200_000, ...overrides })} columns={columns} />
    ).lastFrame() ?? "");
    expect(frame.split("\n")).toHaveLength(1);
    expect(frame.length).toBeLessThanOrEqual(columns);
    return frame;
  };

  it.each(["internal-gateway", "fw-gateway"])("keeps the whole full-access tag and the context figure at 80 columns (%s)", (vendor) => {
    expect(line(80, { vendor, mode: "full-access" })).toContain(`${vendor}/…/llama-v3p1-nemotron-70b-instruct · ⚠ full access · ctx 8%`);
  });

  it("keeps the whole tag of a task that runs with full access for a moment", () => {
    expect(line(80, { vendor: "internal-gateway", temporaryPermissionMode: { mode: "full-access", restoreTo: "plan" } }))
      .toContain("⚠ full access · this task → plan (read-only)");
  });

  it("keeps the whole tag at every width, after a switch and with an id that has no parts to leave out", () => {
    for (const columns of [120, 100, 80, 79, 60, 40, 32]) {
      for (const overrides of [
        {},
        { statusLabel: "model switched" },
        { model: `local-${"long-".repeat(30)}q4` },
        { requestedModel: { name: "nemotron", model } },
        { model: "echo", keylessFallback: true }
      ]) {
        expect(line(columns, { vendor: "internal-gateway", mode: "full-access", ...overrides })).toContain("⚠ full access");
      }
    }
  });

  it("keeps the whole tag beside a signed-in account with a long name", () => {
    const gateway = { authenticated: true, userName: "A person with a long name", orgName: "An organization with a long name", balanceUsd: 24.82, sessionSpendUsd: 0.014 };
    for (const columns of [120, 80]) {
      expect(line(columns, { vendor: "internal-gateway", mode: "full-access", gateway })).toContain("⚠ full access");
    }
  });

  it("cuts the cold-cache warning and not the permission mode or the model on a narrow terminal", () => {
    const cold = { cacheWriteTtl: "5m", cacheWriteTracking: true, lastRequestAtMs: 1, contextSegments: { estimated: true } } as Partial<TuiStatus>;
    for (const columns of [120, 100, 80, 60, 40, 32]) {
      expect(line(columns, { vendor: "internal-gateway", mode: "full-access", ...cold })).toContain("⚠ full access");
      expect(line(columns, { vendor: "anthropic", model: "claude-opus-4-8", mode: "plan", ...cold })).toContain("opus-4-8 · plan (read-only)");
    }
    expect(line(120, { vendor: "anthropic", model: "claude-opus-4-8", mode: "full-access", ...cold }))
      .toContain("opus-4-8 · ⚠ full access · ⚠ next turn will re-send ~16k uncached tokens; /compact first? · ctx ~8%");
  });

  it("counts the cache figures when it fits the model, so the context figure stays on the line", () => {
    const frame = line(80, { vendor: "internal-gateway", mode: "full-access", cacheReadInputTokens: 12_000, cacheWriteInputTokens: 900 });
    expect(frame).toContain("⚠ full access");
    expect(frame).toContain("cache 12kr/900w · ctx 8%");
  });

  it("drops the workspace identity before the full-access tag, the context figure or the settled summary", () => {
    const place = { workspacePath: "/tmp/omega-run/machine-0b1sb7/work", branch: "feature/a-branch-with-a-long-name", backgroundWorktrees: 2 };
    const settle = { text: "✓ done in 2s", outcome: "done" } as const;
    let shown = 0;
    for (let columns = 80; columns <= 260; columns += 1) {
      const status = baseStatus({ model, vendor: "internal-gateway", mode: "full-access", contextUsed: 16_000, contextMax: 200_000, statusLabel: "ready", ...place });
      const frame = plain(render(<StatusBar theme={defaultTuiTheme} status={status} columns={columns} settle={settle} />).lastFrame() ?? "");
      expect(frame.split("\n")).toHaveLength(1);
      expect(frame).toContain("⚠ full access");
      if (!frame.includes("⌂")) continue;
      shown += 1;
      expect(frame).toContain("+2 lanes elsewhere");
      expect(frame).toContain(`internal-gateway/${model} · ⚠ full access · ctx 8% (16k / 200k) · ✓ done in 2s`);
    }
    expect(shown).toBeGreaterThan(0);
  });

  it("shows the whole id when there is room", () => {
    expect(line(120, { vendor: "internal-gateway", mode: "full-access" })).toContain(`internal-gateway/${model} · ⚠ full access · ctx 8% (16k / 200k)`);
  });
});

describe("StatusBar — the permission mode in force", () => {
  const frame = (mode: string, columns = 80): string => plain(render(
    <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode, contextUsed: 18000, contextMax: 200000 })} columns={columns} />
  ).lastFrame() ?? "");

  it.each([["plan", "plan (read-only)"], ["auto-edit", "auto-edit"]])("shows %s, which Shift+Tab can turn on or off by accident", (mode, label) => {
    expect(frame(mode)).toContain(` · ${label} · `);
    expect(frame(mode, 40)).toContain(label);
  });

  it("adds nothing for the default mode, which asks first", () => {
    expect(frame("default")).toBe(frame("on-request"));
    expect(frame("default")).not.toContain("asks first");
  });
});

describe("StatusBar — /statusline off (OMEGA-QA-020)", () => {
  const base = {
    model: "echo", sandbox: false, turn: 1, inputTokens: 0, outputTokens: 0,
    costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready",
    contextUsed: 1000, contextMax: 10_000
  } as const;

  it("paints the HUD when the flag is absent (every surface that never sets it)", () => {
    const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={{ ...base }} columns={80} />);
    expect(lastFrame()).toContain("echo");
  });

  it("paints the HUD when the flag is on", () => {
    const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: true }} columns={80} />);
    expect(lastFrame()).toContain("echo");
  });

  it("renders NOTHING when the flag is off — the receipt and the footer agree", () => {
    const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: false }} columns={80} />);
    expect((lastFrame() ?? "").trim()).toBe("");
  });

  it("keeps the full-access danger tag visible when the flag is off — and nothing else", () => {
    const { lastFrame } = render(
      <StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: false, mode: "full-access" }} columns={80} />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("⚠ full access");
    expect(frame).not.toContain("echo");
    expect(frame).not.toContain("ctx");
  });

  it("hides every other permission mode with the rest of the HUD", () => {
    for (const mode of ["default", "auto-edit", "plan"] as const) {
      const { lastFrame } = render(
        <StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: false, mode }} columns={80} />
      );
      expect((lastFrame() ?? "").trim()).toBe("");
    }
  });
});


describe("StatusBar names the resolved model with the name typed beside it", () => {
  it("--model fable: the HUD reads `fable-5-1 (from fable)`, the compact id then the name typed", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ model: "claude-fable-5-1", requestedModel: { name: "fable", model: "claude-fable-5-1" } })}
        columns={120}
      />
    );
    expect(plain(lastFrame() ?? "")).toContain("fable-5-1 (from fable)");
  });

  it("control: a full id typed as itself, and a typed name another switch has replaced, show the compact id alone", () => {
    for (const status of [
      baseStatus({ model: "claude-fable-5-1" }),
      // The name typed named claude-fable-5-1; the session now runs claude-opus-4-8, so the suffix no longer applies.
      baseStatus({ model: "claude-opus-4-8", requestedModel: { name: "fable", model: "claude-fable-5-1" } })
    ]) {
      const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={status} columns={120} />);
      const frame = plain(lastFrame() ?? "");
      expect(frame).toContain(status.model.replace(/^claude-/u, ""));
      expect(frame).not.toContain("(from ");
    }
  });
});

describe("StatusBar — how the last busy period ended", () => {
  it("shows the settled summary at the left of the idle line, in place of a plain closing label", () => {
    for (const statusLabel of ["ready", "interrupted", "failed"]) {
      const { lastFrame } = render(
        <StatusBar theme={defaultTuiTheme} status={baseStatus({ statusLabel })} columns={120} settle={{ text: "✓ done in 12s · 3 tools · ~1.2k tokens", outcome: "done" }} />
      );
      const frame = plain(lastFrame() ?? "");
      expect(frame).toContain("✓ done in 12s · 3 tools · ~1.2k tokens");
      expect(frame).not.toContain(statusLabel === "ready" ? "ready" : `${statusLabel} ·`);
    }
  });

  it("comes last, so a narrow line cuts it before the model, the full-access tag or the context figure", () => {
    const status = baseStatus({
      mode: "full-access",
      contextUsed: 12_000,
      contextMax: 100_000,
      gateway: { authenticated: true, userName: "Ada", orgName: "Acme", balanceUsd: 12.5, sessionSpendUsd: 0.25 },
    });
    for (const columns of [40, 80]) {
      const { lastFrame } = render(
        <StatusBar theme={defaultTuiTheme} status={status} columns={columns} settle={{ text: "✗ failed after 4s — the provider is overloaded", outcome: "failed" }} />
      );
      const frame = plain(lastFrame() ?? "");
      expect(frame.split("\n")).toHaveLength(1);
      if (columns === 80) {
        expect(frame).toContain("full access");
        expect(frame).toContain("ctx 12%");
        expect(frame.indexOf("ctx 12%")).toBeLessThan(frame.indexOf("✗ failed") === -1 ? Number.POSITIVE_INFINITY : frame.indexOf("✗ failed"));
      }
      expect(frame).toContain("opus-4-8");
    }
    const wide = plain(render(
      <StatusBar theme={defaultTuiTheme} status={status} columns={200} settle={{ text: "✗ failed after 4s — the provider is overloaded", outcome: "failed" }} />
    ).lastFrame() ?? "");
    expect(wide.trimEnd().endsWith("✗ failed after 4s — the provider is overloaded")).toBe(true);
  });

  it("never covers a more useful idle label, and never shows while busy", () => {
    const hint = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ statusLabel: "no backend" })} columns={120} settle={{ text: "✗ failed after 1s", outcome: "failed" }} />
    );
    expect(plain(hint.lastFrame() ?? "")).toContain("no backend");
    expect(plain(hint.lastFrame() ?? "")).not.toContain("failed after");
    const busy = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ busy: true, statusLabel: "thinking" })} columns={120} settle={{ text: "■ interrupted after 9s", outcome: "interrupted" }} />
    );
    expect(plain(busy.lastFrame() ?? "")).not.toContain("interrupted after");
  });
});

describe("StatusBar — light-theme background canvas on dark terminals", () => {
  it("paints an explicit light ANSI background behind footer and key hints for paper-light and solarized-light", () => {
    const darkSurface = resolveStatusBarSurface(defaultTuiTheme);
    expect(darkSurface.isLightTheme).toBe(false);
    expect(darkSurface.backgroundColor).toBeUndefined();
    expect(darkSurface.footerTextColor).toBe(defaultTuiTheme.muted);

    // Dark theme emits no explicit ANSI background color escape sequence.
    const darkRaw = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ model: "gpt-4o-mini", contextUsed: 12_000, contextMax: 100_000 })}
        columns={100}
      />
    ).lastFrame() ?? "";
    expect(darkRaw).not.toContain(`${ESC}[48;`);

    const expectedBgSgr: Record<"paper-light" | "solarized-light", string> = {
      "paper-light": `${ESC}[48;2;241;240;236m`,
      "solarized-light": `${ESC}[48;2;238;232;213m`
    };

    for (const themeId of ["paper-light", "solarized-light"] as const) {
      const lightTheme = DESIGNER_TUI_THEMES[themeId];
      const surface = resolveStatusBarSurface(lightTheme);
      expect(surface.isLightTheme).toBe(true);
      expect(surface.backgroundColor).toBe(lightTheme.surface);
      expect(surface.footerTextColor).toBe(lightTheme.text);

      const mainRaw = render(
        <StatusBar
          theme={lightTheme}
          status={baseStatus({ model: "gpt-4o-mini", contextUsed: 12_000, contextMax: 100_000 })}
          columns={100}
        />
      ).lastFrame() ?? "";
      expect(plain(mainRaw)).toContain("gpt-4o-mini");
      expect(plain(mainRaw)).toContain("ctx 12%");
      // Explicit 24-bit light surface background SGR is painted behind footer segments.
      expect(mainRaw).toContain(expectedBgSgr[themeId]);

      const keysRaw = render(
        <StatusBar
          theme={lightTheme}
          status={baseStatus()}
          columns={100}
          keys="Enter confirm · Esc cancel"
        />
      ).lastFrame() ?? "";
      expect(plain(keysRaw)).toContain("Enter confirm · Esc cancel");
      expect(keysRaw).toContain(expectedBgSgr[themeId]);
    }
  });

  it("shows cache effectiveness when the provider reports cache usage", () => {
    const frame = plain(render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ cacheReadInputTokens: 1_500, cacheWriteInputTokens: 500, cacheHitRate: 0.75 })}
        columns={120}
      />
    ).lastFrame() ?? "");
    expect(frame).toContain("cache 1.5kr/500w · 75% hit");
  });
});
