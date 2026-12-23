import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { readChatConfigFileForWrite } from "../config.js";
import { renameSyncWithRetry } from "@omega/core";
import { ensurePrivateOmegaDir } from "../omega-dir.js";
import os from "node:os";
import path from "node:path";
import type { TuiTheme } from "./theme.js";

/**
 * 7 Handcrafted, High-Contrast TrueColor Designer TUI Themes.
 *
 * Persisted cleanly in `~/.omega/config.json` (`theme` key) and hot-swappable live via `/theme`
 * (zero restart) or `omega theme <name>`.
 */
export type DesignerThemeId =
  | "future-agi"
  | "midnight-obsidian"
  | "tokyo-night"
  | "catppuccin-mocha"
  | "nord-frost"
  | "solarized-light"
  | "paper-light";

export const DEFAULT_DESIGNER_THEME_ID: DesignerThemeId = "future-agi";

export interface DesignerTuiTheme extends TuiTheme {
  readonly id: DesignerThemeId;
  readonly label: string;
  readonly description: string;
  readonly appearance: "dark" | "light";
  readonly isDefault?: boolean;
  /** Terminal canvas background hex (for rich panels, modals, and TrueColor preview). */
  readonly canvas: string;
  /** Raised card / modal surface background hex. */
  readonly surface: string;
  /** Explicit high-contrast primary foreground hex for this theme's surface. */
  readonly fg: string;
  /** Active pill/badge styling. */
  readonly badgeBg: string;
  readonly badgeFg: string;
  readonly activeBadge: string;
  /** Diff styling tokens. */
  readonly diffAdd: string;
  readonly diffRemove: string;
  readonly diffHunk: string;
  /** Code block styling tokens. */
  readonly codeBg: string;
  readonly codeFg: string;
  readonly codeKeyword: string;
  readonly codeString: string;
  readonly codeComment: string;
  /** Modal chrome tokens. */
  readonly modalBorder: string;
  readonly modalBg: string;
  /** 5 signature TrueColor swatch hexes shown in `/theme` interactive swatch picker. */
  readonly swatches: readonly [string, string, string, string, string];
}

export const DESIGNER_TUI_THEMES: Readonly<Record<DesignerThemeId, DesignerTuiTheme>> = {
  "future-agi": {
    id: "future-agi",
    label: "Future AGI",
    description: "Signature dark titanium + electric cobalt & emerald (default)",
    appearance: "dark",
    isDefault: true,
    canvas: "#0b0f17",
    surface: "#121826",
    panel: "#121826",
    fg: "#edf2f7",
    brand: "#60a5fa",
    accent: "#3b82f6",
    accentBright: "#60a5fa",
    highlight: "#34d399",
    text: "#edf2f7",
    muted: "#94a3b8",
    dim: "#64748b",
    success: "#10b981",
    warn: "#f59e0b",
    danger: "#f43f5e",
    border: "#253147",
    glow: "#3b82f6",
    userPrefix: "#60a5fa",
    ctxGood: "#10b981",
    ctxWarn: "#f59e0b",
    ctxBad: "#f43f5e",
    badgeBg: "#1d2a44",
    badgeFg: "#93c5fd",
    activeBadge: "#10b981",
    diffAdd: "#34d399",
    diffRemove: "#fb7185",
    diffHunk: "#60a5fa",
    codeBg: "#0f1522",
    codeFg: "#e2e8f0",
    codeKeyword: "#60a5fa",
    codeString: "#34d399",
    codeComment: "#64748b",
    modalBorder: "#3b82f6",
    modalBg: "#121826",
    swatches: ["#0b0f17", "#121826", "#3b82f6", "#60a5fa", "#10b981"]
  },
  "midnight-obsidian": {
    id: "midnight-obsidian",
    label: "Midnight Obsidian",
    description: "Ultra-clean minimal monochrome high-contrast dark",
    appearance: "dark",
    canvas: "#09090b",
    surface: "#141418",
    panel: "#141418",
    fg: "#fafafa",
    brand: "#ffffff",
    accent: "#e4e4e7",
    accentBright: "#ffffff",
    highlight: "#d4d4d8",
    text: "#fafafa",
    muted: "#a1a1aa",
    dim: "#71717a",
    success: "#e4e4e7",
    warn: "#fbbf24",
    danger: "#f87171",
    border: "#27272a",
    glow: "#d4d4d8",
    userPrefix: "#ffffff",
    ctxGood: "#e4e4e7",
    ctxWarn: "#fbbf24",
    ctxBad: "#f87171",
    badgeBg: "#27272a",
    badgeFg: "#fafafa",
    activeBadge: "#ffffff",
    diffAdd: "#d4d4d8",
    diffRemove: "#f87171",
    diffHunk: "#a1a1aa",
    codeBg: "#111114",
    codeFg: "#f4f4f5",
    codeKeyword: "#ffffff",
    codeString: "#d4d4d8",
    codeComment: "#71717a",
    modalBorder: "#52525b",
    modalBg: "#141418",
    swatches: ["#09090b", "#141418", "#52525b", "#a1a1aa", "#fafafa"]
  },
  "tokyo-night": {
    id: "tokyo-night",
    label: "Tokyo Night",
    description: "Classic developer IDE neon indigo & cyan on deep midnight",
    appearance: "dark",
    canvas: "#1a1b26",
    surface: "#24283b",
    panel: "#24283b",
    fg: "#c0caf5",
    brand: "#7aa2f7",
    accent: "#7aa2f7",
    accentBright: "#7dcfff",
    highlight: "#bb9af7",
    text: "#c0caf5",
    muted: "#9aa5ce",
    dim: "#565f89",
    success: "#9ece6a",
    warn: "#e0af68",
    danger: "#f7768e",
    border: "#3b4261",
    glow: "#7dcfff",
    userPrefix: "#7dcfff",
    ctxGood: "#9ece6a",
    ctxWarn: "#e0af68",
    ctxBad: "#f7768e",
    badgeBg: "#292e42",
    badgeFg: "#7dcfff",
    activeBadge: "#9ece6a",
    diffAdd: "#9ece6a",
    diffRemove: "#f7768e",
    diffHunk: "#7aa2f7",
    codeBg: "#16161e",
    codeFg: "#c0caf5",
    codeKeyword: "#bb9af7",
    codeString: "#9ece6a",
    codeComment: "#565f89",
    modalBorder: "#7aa2f7",
    modalBg: "#24283b",
    swatches: ["#1a1b26", "#24283b", "#7aa2f7", "#7dcfff", "#bb9af7"]
  },
  "catppuccin-mocha": {
    id: "catppuccin-mocha",
    label: "Catppuccin Mocha",
    description: "Warm pastel dark — lavender, sapphire, mauve & peach",
    appearance: "dark",
    canvas: "#1e1e2e",
    surface: "#28283d",
    panel: "#28283d",
    fg: "#cdd6f4",
    brand: "#cba6f7",
    accent: "#89b4fa",
    accentBright: "#b4befe",
    highlight: "#f5c2e7",
    text: "#cdd6f4",
    muted: "#a6adc8",
    dim: "#6c7086",
    success: "#a6e3a1",
    warn: "#fab387",
    danger: "#f38ba8",
    border: "#45475a",
    glow: "#cba6f7",
    userPrefix: "#b4befe",
    ctxGood: "#a6e3a1",
    ctxWarn: "#fab387",
    ctxBad: "#f38ba8",
    badgeBg: "#313244",
    badgeFg: "#b4befe",
    activeBadge: "#a6e3a1",
    diffAdd: "#a6e3a1",
    diffRemove: "#f38ba8",
    diffHunk: "#89b4fa",
    codeBg: "#181825",
    codeFg: "#cdd6f4",
    codeKeyword: "#cba6f7",
    codeString: "#a6e3a1",
    codeComment: "#6c7086",
    modalBorder: "#b4befe",
    modalBg: "#28283d",
    swatches: ["#1e1e2e", "#313244", "#89b4fa", "#cba6f7", "#a6e3a1"]
  },
  "nord-frost": {
    id: "nord-frost",
    label: "Nord Frost",
    description: "Cool Nordic arctic slate with crisp frost & glacier tones",
    appearance: "dark",
    canvas: "#2e3440",
    surface: "#3b4252",
    panel: "#3b4252",
    fg: "#eceff4",
    brand: "#88c0d0",
    accent: "#88c0d0",
    accentBright: "#8fbcbb",
    highlight: "#81a1c1",
    text: "#eceff4",
    muted: "#d8dee9",
    dim: "#7b88a1",
    success: "#a3be8c",
    warn: "#ebcb8b",
    danger: "#bf616a",
    border: "#4c566a",
    glow: "#88c0d0",
    userPrefix: "#88c0d0",
    ctxGood: "#a3be8c",
    ctxWarn: "#ebcb8b",
    ctxBad: "#bf616a",
    badgeBg: "#434c5e",
    badgeFg: "#eceff4",
    activeBadge: "#88c0d0",
    diffAdd: "#a3be8c",
    diffRemove: "#bf616a",
    diffHunk: "#81a1c1",
    codeBg: "#272c36",
    codeFg: "#eceff4",
    codeKeyword: "#81a1c1",
    codeString: "#a3be8c",
    codeComment: "#7b88a1",
    modalBorder: "#88c0d0",
    modalBg: "#3b4252",
    swatches: ["#2e3440", "#3b4252", "#88c0d0", "#81a1c1", "#a3be8c"]
  },
  "solarized-light": {
    id: "solarized-light",
    label: "Solarized Light",
    description: "Crisp daylight warm light — solar blue on parchment",
    appearance: "light",
    canvas: "#fdf6e3",
    surface: "#eee8d5",
    panel: "#eee8d5",
    fg: "#073642",
    brand: "#268bd2",
    accent: "#268bd2",
    accentBright: "#0b5cab",
    highlight: "#2aa198",
    text: "#073642",
    muted: "#586e75",
    dim: "#657b83",
    success: "#6b7d00",
    warn: "#b58900",
    danger: "#dc322f",
    border: "#cbbfa4",
    glow: "#268bd2",
    userPrefix: "#268bd2",
    ctxGood: "#6b7d00",
    ctxWarn: "#b58900",
    ctxBad: "#dc322f",
    badgeBg: "#e4ddc8",
    badgeFg: "#073642",
    activeBadge: "#2aa198",
    diffAdd: "#6b7d00",
    diffRemove: "#dc322f",
    diffHunk: "#268bd2",
    codeBg: "#f5efdc",
    codeFg: "#073642",
    codeKeyword: "#268bd2",
    codeString: "#2aa198",
    codeComment: "#657b83",
    modalBorder: "#268bd2",
    modalBg: "#eee8d5",
    swatches: ["#fdf6e3", "#eee8d5", "#268bd2", "#2aa198", "#cb4b16"]
  },
  "paper-light": {
    id: "paper-light",
    label: "Paper Light",
    description: "Clean high-contrast editorial light — deep ink on warm paper",
    appearance: "light",
    canvas: "#fafaf9",
    surface: "#f1f0ec",
    panel: "#f1f0ec",
    fg: "#18181b",
    brand: "#1d4ed8",
    accent: "#1d4ed8",
    accentBright: "#1e40af",
    highlight: "#0f766e",
    text: "#18181b",
    muted: "#52525b",
    dim: "#71717a",
    success: "#15803d",
    warn: "#b45309",
    danger: "#b91c1c",
    border: "#d4d4d8",
    glow: "#1d4ed8",
    userPrefix: "#1d4ed8",
    ctxGood: "#15803d",
    ctxWarn: "#b45309",
    ctxBad: "#b91c1c",
    badgeBg: "#e4e4e7",
    badgeFg: "#18181b",
    activeBadge: "#1d4ed8",
    diffAdd: "#15803d",
    diffRemove: "#b91c1c",
    diffHunk: "#1d4ed8",
    codeBg: "#f4f4f5",
    codeFg: "#18181b",
    codeKeyword: "#1d4ed8",
    codeString: "#15803d",
    codeComment: "#71717a",
    modalBorder: "#1d4ed8",
    modalBg: "#f1f0ec",
    swatches: ["#fafaf9", "#f1f0ec", "#18181b", "#1d4ed8", "#15803d"]
  }
};

export const DESIGNER_THEME_IDS: readonly DesignerThemeId[] = [
  "future-agi",
  "midnight-obsidian",
  "tokyo-night",
  "catppuccin-mocha",
  "nord-frost",
  "solarized-light",
  "paper-light"
] as const;

export const DESIGNER_THEME_LIST: readonly DesignerTuiTheme[] = DESIGNER_THEME_IDS.map(
  (id) => DESIGNER_TUI_THEMES[id]
);

/** Check whether a string names one of the 7 handcrafted designer themes. */
export function isDesignerThemeId(name: string | undefined): name is DesignerThemeId {
  if (!name) return false;
  return Object.prototype.hasOwnProperty.call(DESIGNER_TUI_THEMES, name.trim().toLowerCase());
}

/** Resolve one of the 7 designer themes by id (case-insensitive), or `undefined`. */
export function resolveDesignerTheme(name: string | undefined): DesignerTuiTheme | undefined {
  if (!name) return undefined;
  const key = name.trim().toLowerCase();
  return isDesignerThemeId(key) ? DESIGNER_TUI_THEMES[key] : undefined;
}

/** Extract extended designer theme tokens from any `TuiTheme` (falls back gracefully for legacy themes). */
export function asDesignerThemeTokens(theme: TuiTheme): DesignerTuiTheme {
  const maybe = theme as Partial<DesignerTuiTheme>;
  if (maybe.id !== undefined && isDesignerThemeId(maybe.id)) {
    return DESIGNER_TUI_THEMES[maybe.id];
  }
  return {
    ...DESIGNER_TUI_THEMES["future-agi"],
    ...theme,
    canvas: theme.panel ?? "#111318",
    surface: theme.panel ?? "#171717",
    fg: theme.text || "#e6edf3",
    diffAdd: theme.success || "#10b981",
    diffRemove: theme.danger || "#f43f5e",
    diffHunk: theme.accent || "#3b82f6",
    modalBorder: theme.glow || theme.accent || "#3b82f6",
    modalBg: theme.panel ?? "#171717"
  };
}

/** Resolve `~/.omega/config.json` honoring `OMEGA_HOME`. */
export function resolveOmegaConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const omegaHome = env["OMEGA_HOME"]?.trim();
  if (omegaHome) return path.join(path.resolve(omegaHome), "config.json");
  const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || os.homedir();
  return path.join(path.resolve(home), ".omega", "config.json");
}

function readConfigRecord(filePath: string): Record<string, unknown> {
  try {
    if (!existsSync(filePath)) return {};
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Read the active theme name (`OMEGA_THEME` env override, else persisted `~/.omega/config.json`). */
export function loadPersistedThemeFromConfig(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env["OMEGA_THEME"]?.trim().toLowerCase();
  if (fromEnv && isDesignerThemeId(fromEnv)) return fromEnv;
  const cfgPath = resolveOmegaConfigPath(env);
  const cfg = readConfigRecord(cfgPath);
  const raw = typeof cfg["theme"] === "string" ? cfg["theme"].trim().toLowerCase() : undefined;
  return raw && raw.length > 0 ? raw : undefined;
}

/**
 * Persist the chosen theme atomically into `~/.omega/config.json` (read-merge-write, preserving all
 * existing config keys, mode `0600`), and keep `~/.omega/tui-preferences.json` synchronized when present
 * so CLI `omega theme <name>` always takes effect in `omega chat`.
 */
export function savePersistedThemeToConfig(
  themeName: string,
  env: NodeJS.ProcessEnv = process.env
): { readonly ok: boolean; readonly configPath: string; readonly error?: string } {
  const cfgPath = resolveOmegaConfigPath(env);
  const normalized = themeName.trim().toLowerCase();
  try {
    const dir = path.dirname(cfgPath);
    ensurePrivateOmegaDir(dir);
    const existing = readChatConfigFileForWrite(cfgPath, false);
    const next = {
      ...existing,
      theme: normalized
    };
    const tmp = `${cfgPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    try {
      renameSyncWithRetry(tmp, cfgPath);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* preserve the rename error */ }
      throw error;
    }
    chmodSync(cfgPath, 0o600);

    // Keep tui-preferences.json aligned so prior in-TUI picks do not shadow CLI `omega theme <name>`.
    const prefsPath = path.join(dir, "tui-preferences.json");
    if (existsSync(prefsPath)) {
      try {
        const existingPrefs = readConfigRecord(prefsPath);
        const nextPrefs = { ...existingPrefs, theme: normalized };
        const tmpPrefs = `${prefsPath}.${process.pid}.${randomUUID()}.tmp`;
        writeFileSync(tmpPrefs, `${JSON.stringify(nextPrefs, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        chmodSync(tmpPrefs, 0o600);
        try {
          renameSyncWithRetry(tmpPrefs, prefsPath);
        } catch (error) {
          try { unlinkSync(tmpPrefs); } catch { /* preserve the rename error */ }
          throw error;
        }
        chmodSync(prefsPath, 0o600);
      } catch {
        // Best-effort sync; config.json already persisted atomically.
      }
    }
    return { ok: true, configPath: cfgPath };
  } catch (error) {
    return { ok: false, configPath: cfgPath, error: error instanceof Error ? error.message : String(error) };
  }
}

export interface ThemeCliIo {
  readonly stdout: { write(value: string): boolean };
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * CLI handler for `omega theme [list | <name>] [--json]`.
 * Persists the chosen theme in `~/.omega/config.json` and reports the active palette.
 */
export async function themeCliCommand(args: readonly string[], io: ThemeCliIo): Promise<number> {
  const { resolveTuiTheme, TUI_THEME_NAMES } = await import("./theme.js");
  const env = io.env ?? process.env;
  const json = args.includes("--json");

  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(
      [
        "Usage: omega theme [list | set <name> | reset | <name>] [--json]",
        "",
        `Switch Omega's TUI theme (${TUI_THEME_NAMES.length} total, persisted in ~/.omega/config.json):`,
        ...DESIGNER_THEME_LIST.map((t) => `  ${t.id.padEnd(20)} ${t.description}`),
        `Built-in modes/palettes: ${TUI_THEME_NAMES.filter((name) => !isDesignerThemeId(name)).join(", ")}`,
        ""
      ].join("\n")
    );
    return 0;
  }

  const badFlag = args.find((a) => a.startsWith("-") && a !== "--json" && a !== "--help" && a !== "-h");
  if (badFlag !== undefined) {
    const msg = `Unknown theme option "${badFlag}". Usage: omega theme [list | set <name> | reset | <name>] [--json]`;
    if (json) io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else (io.stderr ?? io.stdout).write(`${msg}\n`);
    return 2;
  }

  const positionals = args.filter((a) => !a.startsWith("-")).map((a) => a.toLowerCase());
  const firstPositional = positionals[0];
  const positional =
    firstPositional === "set"
      ? (positionals[1] ?? "")
      : firstPositional === "reset"
        ? DEFAULT_DESIGNER_THEME_ID
        : firstPositional;
  const current = loadPersistedThemeFromConfig(env) ?? DEFAULT_DESIGNER_THEME_ID;

  if (firstPositional === "set" && (!positional || positional.length === 0)) {
    const msg = `Missing theme name after "set". Choose one of: ${TUI_THEME_NAMES.join(", ")}`;
    if (json) io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else (io.stderr ?? io.stdout).write(`${msg}\n`);
    return 2;
  }

  if (!positional || positional === "list" || positional === "current") {
    const builtInThemeNames = TUI_THEME_NAMES.filter((name) => !isDesignerThemeId(name));
    if (json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            current,
            count: TUI_THEME_NAMES.length,
            availableThemes: TUI_THEME_NAMES,
            configPath: resolveOmegaConfigPath(env),
            themes: DESIGNER_THEME_LIST.map((t) => ({
              id: t.id,
              label: t.label,
              appearance: t.appearance,
              description: t.description,
              swatches: t.swatches,
              active: t.id === current
            })),
            builtInModes: builtInThemeNames.map((name) => ({
              id: name,
              active: name === current
            }))
          },
          null,
          2
        )}\n`
      );
      return 0;
    }

    const lines = [
      `Ω Omega TUI Themes (${TUI_THEME_NAMES.length} total; active: ${current})`,
      ""
    ];
    for (const t of DESIGNER_THEME_LIST) {
      const marker = t.id === current ? "●" : "○";
      const badge = t.appearance === "light" ? "[light]" : "[dark ]";
      lines.push(`  ${marker} ${t.id.padEnd(19)} ${badge}  ${t.description}`);
    }
    lines.push("", `  Built-in modes (${builtInThemeNames.length}): ${builtInThemeNames.join(", ")}`);
    lines.push("", "Switch theme: `omega theme <name>` or `/theme` inside `omega chat`.", "");
    io.stdout.write(lines.join("\n"));
    return 0;
  }

  const designerResolved = resolveDesignerTheme(positional);
  const resolved = designerResolved ?? (TUI_THEME_NAMES.includes(positional)
    ? (() => {
        const pal = resolveTuiTheme(positional);
        return {
          id: positional as DesignerThemeId,
          label: positional,
          description: `Built-in ${positional} palette`,
          swatches: [pal.panel ?? "#111318", pal.brand, pal.accent, pal.highlight, pal.success] as const
        };
      })()
    : undefined);
  if (!resolved) {
    const msg = `Unknown theme "${positional}". Choose one of: ${TUI_THEME_NAMES.join(", ")}`;
    if (json) {
      io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      (io.stderr ?? io.stdout).write(`${msg}\n`);
    }
    return 1;
  }

  const resolvedAppearance = "appearance" in resolved ? resolved.appearance : resolved.id.includes("light") ? "light" : "dark";
  const saved = savePersistedThemeToConfig(resolved.id, env);
  if (json) {
    io.stdout.write(
      `${JSON.stringify(
        {
          ok: saved.ok,
          theme: resolved.id,
          label: resolved.label,
          appearance: resolvedAppearance,
          configPath: saved.configPath,
          swatches: resolved.swatches,
          ...(saved.ok ? {} : { error: saved.error ?? `Failed to save theme to ${saved.configPath}` })
        },
        null,
        2
      )}\n`
    );
    return saved.ok ? 0 : 1;
  }

  if (!saved.ok) {
    const detail = saved.error !== undefined && saved.error.length > 0 ? `: ${saved.error}` : "";
    (io.stderr ?? process.stderr).write(
      `Failed to save theme "${resolved.id}" to ${saved.configPath}${detail}\n`
    );
    return 1;
  }

  io.stdout.write(
    [
      `✓ Theme set to ${resolved.label} (${resolved.id}) [${resolvedAppearance}]`,
      `  Palette : ${resolved.swatches.join("  ")}`,
      `  Saved   : ${saved.configPath}`,
      ""
    ].join("\n")
  );
  return 0;
}
