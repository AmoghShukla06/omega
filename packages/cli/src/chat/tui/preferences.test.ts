import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fileTuiPreferencesStore,
  memoryTuiPreferencesStore,
  noColorThemeNotice,
  sanitizeTuiPreferences,
  seedTuiAppearance,
  tuiPreferencesFilePath,
} from "./preferences.js";
import {
  DEFAULT_TUI_THEME_NAME,
  defaultTuiTheme,
  lightTuiTheme,
  nebulaTuiTheme,
  plainTuiTheme,
  setAutoThemeBackground,
  SPINNER_STYLES,
  TUI_SPINNER_FRAMES,
} from "./theme.js";
import { applySkin, resolveSkin } from "./skin.js";

describe("sanitizeTuiPreferences (W1-06)", () => {
  it("keeps only known preferences with currently-valid values", () => {
    expect(
      sanitizeTuiPreferences({
        theme: "Nebula",
        skin: "NEON",
        indicator: "line",
        vim: true,
        verbose: false,
        junk: "x",
      }),
    ).toEqual({ theme: "nebula", skin: "neon", indicator: "line", vim: true, verbose: false });
  });

  it("drops unknown names and wrong types instead of round-tripping garbage", () => {
    expect(sanitizeTuiPreferences({ theme: "sparkles", skin: 4, indicator: {}, vim: "yes", verbose: 1 })).toEqual({});
    expect(sanitizeTuiPreferences(null)).toEqual({});
    expect(sanitizeTuiPreferences([1, 2])).toEqual({});
    expect(sanitizeTuiPreferences("nope")).toEqual({});
  });

  it("W2-12 — keeps a valid motion level (lowercased) and drops an unknown one", () => {
    expect(sanitizeTuiPreferences({ motion: "OFF" })).toEqual({ motion: "off" });
    expect(sanitizeTuiPreferences({ motion: "reduced" })).toEqual({ motion: "reduced" });
    expect(sanitizeTuiPreferences({ motion: "slow" })).toEqual({});
    expect(sanitizeTuiPreferences({ motion: 2 })).toEqual({});
  });

  it("W2-12 — a saved motion level seeds the next launch; absent → full", () => {
    expect(seedTuiAppearance({ motion: "off" }, { noColor: false, fallbackTheme: defaultTuiTheme }).motionLevel).toBe("off");
    expect(seedTuiAppearance({ motion: "reduced" }, { noColor: false, fallbackTheme: defaultTuiTheme }).motionLevel).toBe("reduced");
    expect(seedTuiAppearance({}, { noColor: false, fallbackTheme: defaultTuiTheme }).motionLevel).toBe("full");
  });

  it("W2-11 — keeps only light/dark background entries under non-empty profile keys", () => {
    expect(
      sanitizeTuiPreferences({ backgrounds: { "iTerm.app": "dark", vscode: "light", bad: "mauve", "": "dark", num: 3 } }),
    ).toEqual({ backgrounds: { "iTerm.app": "dark", vscode: "light" } });
    // Wrong shapes and all-invalid maps are dropped entirely, never round-tripped.
    expect(sanitizeTuiPreferences({ backgrounds: "dark" })).toEqual({});
    expect(sanitizeTuiPreferences({ backgrounds: ["dark"] })).toEqual({});
    expect(sanitizeTuiPreferences({ backgrounds: { x: "sparkly" } })).toEqual({});
  });
});

describe("tuiPreferencesFilePath", () => {
  it("lives in the Omega home dir and honors OMEGA_HOME", () => {
    expect(tuiPreferencesFilePath({ OMEGA_HOME: "/tmp/omega-prefs-home" } as NodeJS.ProcessEnv)).toBe(
      path.resolve("/tmp/omega-prefs-home", "tui-preferences.json"),
    );
    expect(tuiPreferencesFilePath({} as NodeJS.ProcessEnv).endsWith(path.join(".omega", "tui-preferences.json"))).toBe(true);
  });
});

describe("fileTuiPreferencesStore (W1-06)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-tui-prefs-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is persistent and round-trips preferences through the file", () => {
    const file = path.join(dir, "tui-preferences.json");
    const store = fileTuiPreferencesStore(file);
    expect(store.persistent).toBe(true);
    // Finding 22 — the "(saved)" receipt keys on this return: a landed write reports true.
    expect(store.save({ theme: "nebula", skin: "neon", indicator: "line", vim: true, verbose: true })).toBe(true);
    // A FRESH store (next launch) sees the same preferences.
    expect(fileTuiPreferencesStore(file).load()).toEqual({
      theme: "nebula",
      skin: "neon",
      indicator: "line",
      vim: true,
      verbose: true,
    });
  });

  it("uses OMEGA_THEME per launch without rewriting the saved theme", () => {
    const file = path.join(dir, "tui-preferences.json");
    const config = path.join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ theme: "tokyo-night", skin: "neon" }));
    writeFileSync(config, JSON.stringify({ theme: "tokyo-night", defaultModel: "keep-me" }));
    const baseEnv = { ...process.env, OMEGA_HOME: dir };
    const firstLaunch = fileTuiPreferencesStore(file, { ...baseEnv, OMEGA_THEME: "paper-light" });
    const secondLaunch = fileTuiPreferencesStore(file, { ...baseEnv, OMEGA_THEME: "tokyo-night" });

    const first = firstLaunch.load();
    const second = secondLaunch.load();
    expect(first.theme).toBe("paper-light");
    expect(second.theme).toBe("tokyo-night");
    const firstSeeded = seedTuiAppearance(first, { noColor: false, fallbackTheme: defaultTuiTheme });
    const secondSeeded = seedTuiAppearance(second, { noColor: false, fallbackTheme: defaultTuiTheme });
    expect(firstSeeded.themeName).toBe("paper-light");
    expect(secondSeeded.themeName).toBe("tokyo-night");
    expect(firstSeeded.theme).not.toBe(secondSeeded.theme);

    // Saving another preference from either launch must not persist its ephemeral theme override.
    expect(firstLaunch.save({ ...first, vim: true })).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "tokyo-night", skin: "neon", vim: true });
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ theme: "tokyo-night", defaultModel: "keep-me" });
  });

  it("creates the file owner-only (0600)", () => {
    const file = path.join(dir, "tui-preferences.json");
    fileTuiPreferencesStore(file).save({ theme: "ice" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("missing file → defaults", () => {
    expect(fileTuiPreferencesStore(path.join(dir, "absent.json")).load()).toEqual({});
  });

  it("corrupt JSON → defaults, never an error", () => {
    const file = path.join(dir, "tui-preferences.json");
    writeFileSync(file, "{not json!!");
    expect(fileTuiPreferencesStore(file).load()).toEqual({});
  });

  it("sanitizes on READ; save drops invalid INCOMING values but never strips other on-disk keys", () => {
    const file = path.join(dir, "tui-preferences.json");
    writeFileSync(file, JSON.stringify({ theme: "no-such-theme", vim: true }));
    expect(fileTuiPreferencesStore(file).load()).toEqual({ vim: true });
    fileTuiPreferencesStore(file).save({ theme: "matrix", skin: "no-such-skin" });
    // The invalid incoming skin is dropped; the on-disk vim survives (per-key merge, finding 16).
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "matrix", vim: true });
  });

  // Finding 16 — the exact lost-update: two TUIs open; session 1 runs `/theme nebula` → "(saved)";
  // session 2 (mounted earlier, stale snapshot) later runs `/vim`. The next launch must open with
  // BOTH — session 2's save must not revert session 1's receipt-backed change.
  it("two concurrent TUIs: session 1's '/theme nebula (saved)' survives session 2's later '/vim' save", () => {
    const file = path.join(dir, "tui-preferences.json");
    const session1 = fileTuiPreferencesStore(file);
    const session2 = fileTuiPreferencesStore(file);
    const session2MountSnapshot = session2.load(); // mounted BEFORE session 1 saved — stale
    session1.save({ theme: "nebula" }); // session 1: /theme nebula → "(saved)"
    session2.save({ ...session2MountSnapshot, vim: true }); // session 2: /vim (App saves snapshot+patch)
    // Next launch (a fresh store) sees BOTH changes — the "(saved)" receipts were TRUE.
    expect(fileTuiPreferencesStore(file).load()).toEqual({ theme: "nebula", vim: true });
  });

  // Finding 16 — cross-version safety: keys a NEWER binary wrote (unknown to this one) must
  // round-trip through today's save untouched; the whitelist bites at the READ boundary only.
  it("keeps fields a newer version wrote — unknown keys round-trip through save", () => {
    const file = path.join(dir, "tui-preferences.json");
    writeFileSync(file, JSON.stringify({ theme: "ice", futureKnob: "someday" }));
    fileTuiPreferencesStore(file).save({ theme: "matrix" });
    const raw = JSON.parse(readFileSync(file, "utf8"));
    expect(raw.futureKnob).toBe("someday"); // the future field survived
    expect(raw.theme).toBe("matrix");
    expect(fileTuiPreferencesStore(file).load()).toEqual({ theme: "matrix" }); // read still sanitizes
  });

  it("W2-11 — the per-profile background cache round-trips through the file store", () => {
    const file = path.join(dir, "tui-preferences.json");
    const store = fileTuiPreferencesStore(file);
    expect(store.save({ backgrounds: { "iTerm.app": "light" } })).toBe(true);
    expect(fileTuiPreferencesStore(file).load()).toEqual({ backgrounds: { "iTerm.app": "light" } });
    // The map is one top-level key: a later save replaces it wholesale (callers load-merge first —
    // terminal-background.ts persistTerminalBackgroundProfile owns that contract).
    store.save({ backgrounds: { "iTerm.app": "light", vscode: "dark" } });
    expect(fileTuiPreferencesStore(file).load().backgrounds).toEqual({ "iTerm.app": "light", vscode: "dark" });
  });

  it("save is fail-soft when the path cannot be written — and reports the failure (finding 22)", () => {
    // Parent "dir" is a FILE → mkdir/write must fail internally without throwing.
    const blocker = path.join(dir, "blocker");
    writeFileSync(blocker, "file, not a dir");
    const store = fileTuiPreferencesStore(path.join(blocker, "prefs.json"));
    let outcome: boolean | undefined;
    expect(() => { outcome = store.save({ vim: true }); }).not.toThrow();
    // The swallowed write must surface as `false` so the receipt never prints a false "(saved)".
    expect(outcome).toBe(false);
  });
});

describe("memoryTuiPreferencesStore", () => {
  it("round-trips in memory and is honestly non-persistent", () => {
    const store = memoryTuiPreferencesStore();
    expect(store.persistent).toBe(false);
    expect(store.load()).toEqual({});
    expect(store.save({ verbose: true })).toBe(true); // applied in-session; `persistent:false` keeps receipts honest
    expect(store.load()).toEqual({ verbose: true });
  });

  it("save merges per key — the same contract as the file store", () => {
    const store = memoryTuiPreferencesStore({ theme: "nebula" });
    store.save({ vim: true });
    expect(store.load()).toEqual({ theme: "nebula", vim: true });
  });
});

describe("seedTuiAppearance (W1-06 mount seeding)", () => {
  const opts = { noColor: false, fallbackTheme: defaultTuiTheme };

  it("empty preferences → the launch defaults (X02: the theme is `auto`, on the palette the launch resolved)", () => {
    expect(DEFAULT_TUI_THEME_NAME).toBe("auto");
    expect(seedTuiAppearance({}, opts)).toEqual({
      theme: defaultTuiTheme,
      themeName: "auto",
      skinName: "default",
      spinnerFrames: TUI_SPINNER_FRAMES,
      vimEnabled: false,
      verbose: false,
      motionLevel: "full",
      hardwareCursor: false,
      progressGrouping: true,
      tips: true,
    });
  });

  it("the hardware cursor option is kept only as a boolean, and a saved choice seeds the next launch", () => {
    expect(sanitizeTuiPreferences({ hardwareCursor: true })).toEqual({ hardwareCursor: true });
    expect(sanitizeTuiPreferences({ hardwareCursor: "yes" })).toEqual({});
    expect(seedTuiAppearance({ hardwareCursor: true }, opts).hardwareCursor).toBe(true);
    const store = memoryTuiPreferencesStore({ motion: "off" });
    expect(store.save({ hardwareCursor: true })).toBe(true);
    expect(store.load()).toEqual({ motion: "off", hardwareCursor: true });
  });

  it("saved theme/skin/indicator/vim/verbose all seed the next launch", () => {
    setAutoThemeBackground("dark"); // nebula is drawn for a dark terminal: its panel is painted there
    const seeded = seedTuiAppearance(
      { theme: "nebula", skin: "neon", indicator: "line", vim: true, verbose: true },
      opts,
    );
    setAutoThemeBackground(undefined);
    expect(seeded.themeName).toBe("nebula");
    expect(seeded.theme).toEqual(applySkin(nebulaTuiTheme, resolveSkin("neon")!));
    expect(seeded.skinName).toBe("neon");
    expect(seeded.spinnerFrames).toEqual(SPINNER_STYLES.line);
    expect(seeded.vimEnabled).toBe(true);
    expect(seeded.verbose).toBe(true);
  });

  it("NO_COLOR always opens plain — a saved color theme/skin never re-introduces hex", () => {
    const seeded = seedTuiAppearance({ theme: "nebula", skin: "neon" }, { noColor: true, fallbackTheme: defaultTuiTheme });
    expect(seeded.theme).toEqual(plainTuiTheme);
    expect(seeded.themeName).toBe("plain");
    // The skin's mark/wordmark rebrand is kept (skinName drives Branding), only its colors are dropped.
    expect(seeded.skinName).toBe("neon");
  });

  it("X02 — a fresh install opens on `auto` and on the fallback palette it was handed, never the dark `color`", () => {
    const seeded = seedTuiAppearance({}, { noColor: false, fallbackTheme: lightTuiTheme });
    expect(seeded.themeName).toBe("auto");
    expect(seeded.theme).toBe(lightTuiTheme);
    // A saved theme still wins over the fallback.
    expect(seedTuiAppearance({ theme: "color" }, { noColor: false, fallbackTheme: lightTuiTheme }).themeName).toBe("color");
  });

  it("invalid saved values fall back to defaults", () => {
    const seeded = seedTuiAppearance({ theme: "sparkles", skin: "gone", indicator: "warp" }, opts);
    expect(seeded.theme).toEqual(defaultTuiTheme);
    expect(seeded.themeName).toBe("auto");
    expect(seeded.skinName).toBe("default");
    expect(seeded.spinnerFrames).toEqual(TUI_SPINNER_FRAMES);
  });
});

describe("noColorThemeNotice (broken-window 4)", () => {
  it("names the mechanism, exactly", () => {
    expect(noColorThemeNotice("color")).toBe('theme "color" needs a color terminal — NO_COLOR is set, staying plain.');
  });
});
