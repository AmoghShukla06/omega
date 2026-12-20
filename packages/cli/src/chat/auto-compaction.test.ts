import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ANTI_STALE_SUMMARY_FRAMING,
  AUTO_COMPACT_CONSENT_PCT,
  AUTO_COMPACT_FORECAST_PCT,
  COMPACT_SUMMARY_HEADER,
  autoCompactOptInFilePath,
  autoCompactPreferencesUnreadable,
  autoCompactSavedOptIn,
  createAutoCompactionMonitor,
  formatAutoCompactAutoRunIntro,
  formatAutoCompactConsentPrompt,
  formatAutoCompactFailedNote,
  formatAutoCompactForecastIntro,
  formatAutoCompactHeldInputNote,
  formatAutoCompactLandedAfterReleaseNote,
  formatAutoCompactReleasedNote,
  loadAutoCompactOptIn,
  saveAutoCompactOptIn,
} from "./auto-compaction.js";
import { fileTuiPreferencesStore } from "./tui/preferences.js";

const notOptedIn = (): boolean => false;
const optedIn = (): boolean => true;
const pressure = (pct: number): { used: number; max: number } => ({ used: pct * 10, max: 1000 });

const tempDirs: string[] = [];
const originalAutoCompactEnv = process.env.OMEGA_TUI_AUTO_COMPACT;
function tempStorePath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-autocompact-"));
  tempDirs.push(dir);
  return path.join(dir, "tui-preferences.json");
}
beforeEach(() => {
  delete process.env.OMEGA_TUI_AUTO_COMPACT;
});
afterEach(() => {
  if (originalAutoCompactEnv === undefined) {
    delete process.env.OMEGA_TUI_AUTO_COMPACT;
  } else {
    process.env.OMEGA_TUI_AUTO_COMPACT = originalAutoCompactEnv;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("auto-compaction monitor (one-shot, re-arming 70/90 crossings)", () => {
  it("stays silent below the forecast threshold", () => {
    const monitor = createAutoCompactionMonitor(() => true);
    expect(monitor.evaluate(pressure(0), notOptedIn)).toBeUndefined();
    expect(monitor.evaluate(pressure(69), notOptedIn)).toBeUndefined();
  });

  it("fires the forecast exactly once per upward 70% crossing", () => {
    const monitor = createAutoCompactionMonitor(() => true);
    expect(monitor.evaluate(pressure(71), notOptedIn)).toEqual({ kind: "forecast", pct: 71 });
    expect(monitor.evaluate(pressure(75), notOptedIn)).toBeUndefined(); // still above — one-shot
    expect(monitor.evaluate(pressure(88), notOptedIn)).toBeUndefined();
  });

  it("re-arms the forecast when pressure falls back below 70% (e.g. after /compact)", () => {
    const monitor = createAutoCompactionMonitor(() => true);
    expect(monitor.evaluate(pressure(72), notOptedIn)).toEqual({ kind: "forecast", pct: 72 });
    expect(monitor.evaluate(pressure(40), notOptedIn)).toBeUndefined(); // fold dropped pressure
    expect(monitor.evaluate(pressure(73), notOptedIn)).toEqual({ kind: "forecast", pct: 73 });
  });

  it("fires consent once at 90% without the opt-in, auto-run with it", () => {
    const asking = createAutoCompactionMonitor(() => true);
    asking.evaluate(pressure(75), notOptedIn); // burn the forecast
    expect(asking.evaluate(pressure(91), notOptedIn)).toEqual({ kind: "consent", pct: 91 });
    expect(asking.evaluate(pressure(93), notOptedIn)).toBeUndefined();

    const auto = createAutoCompactionMonitor(() => true);
    auto.evaluate(pressure(75), optedIn);
    expect(auto.evaluate(pressure(92), optedIn)).toEqual({ kind: "auto-run", pct: 92 });
  });

  it("consults the opt-in lazily — never below a 90% crossing", () => {
    const monitor = createAutoCompactionMonitor(() => true);
    let reads = 0;
    const counting = (): boolean => { reads += 1; return false; };
    monitor.evaluate(pressure(50), counting);
    monitor.evaluate(pressure(75), counting);
    monitor.evaluate(pressure(85), counting);
    expect(reads).toBe(0);
    monitor.evaluate(pressure(95), counting);
    expect(reads).toBe(1);
  });

  it("a single jump across both thresholds fires ONLY the 90% action (90 supersedes 70)", () => {
    const monitor = createAutoCompactionMonitor(() => true);
    expect(monitor.evaluate(pressure(96), notOptedIn)).toEqual({ kind: "consent", pct: 96 });
    // Dropping into the 70–90 band re-arms consent but NOT the already-superseded forecast…
    expect(monitor.evaluate(pressure(80), notOptedIn)).toBeUndefined();
    // …and a fresh 90 crossing prompts again.
    expect(monitor.evaluate(pressure(92), notOptedIn)).toEqual({ kind: "consent", pct: 92 });
    // Falling below 70 re-arms everything.
    expect(monitor.evaluate(pressure(10), notOptedIn)).toBeUndefined();
    expect(monitor.evaluate(pressure(71), notOptedIn)).toEqual({ kind: "forecast", pct: 71 });
  });

  it("treats a zero-width window as zero pressure (no divide-by-zero action)", () => {
    const monitor = createAutoCompactionMonitor(() => true);
    expect(monitor.evaluate({ used: 500, max: 0 }, notOptedIn)).toBeUndefined();
  });
});

describe("persisted auto-yes opt-in (autoCompact in tui-preferences.json)", () => {
  it('an explicit stored false overrides the compatibility environment switch', () => {
    const file = tempStorePath();
    const preferences = `${JSON.stringify({ autoCompact: false, vim: true }, null, 2)}\n`;
    writeFileSync(file, preferences);
    process.env.OMEGA_TUI_AUTO_COMPACT = "1";

    expect(loadAutoCompactOptIn(file)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(preferences);
  });

  it('does not let "0" or other env values override the persisted preference', () => {
    const file = tempStorePath();
    for (const value of ["0", "true", "yes", " 1 ", ""]) {
      process.env.OMEGA_TUI_AUTO_COMPACT = value;
      writeFileSync(file, JSON.stringify({ autoCompact: true }));
      expect(loadAutoCompactOptIn(file)).toBe(true);
      writeFileSync(file, JSON.stringify({ autoCompact: false }));
      expect(loadAutoCompactOptIn(file)).toBe(false);
    }
  });

  it("defaults on without an explicit preference; malformed settings do not opt in", () => {
    const file = tempStorePath();
    expect(loadAutoCompactOptIn(file)).toBe(true);
    writeFileSync(file, JSON.stringify({ vim: true }));
    expect(loadAutoCompactOptIn(file)).toBe(true);
    writeFileSync(file, "{broken");
    expect(loadAutoCompactOptIn(file)).toBe(false);
    writeFileSync(file, JSON.stringify({ autoCompact: "yes" }));
    expect(loadAutoCompactOptIn(file)).toBe(false);
  });

  it("does not read OMEGA_TUI_AUTO_COMPACT: every preference state resolves the same with it set to 1", () => {
    const file = tempStorePath();
    const states = [undefined, JSON.stringify({ autoCompact: true }), JSON.stringify({ autoCompact: false }), "{broken", JSON.stringify({ vim: true })];
    for (const state of states) {
      rmSync(file, { force: true });
      if (state !== undefined) writeFileSync(file, state);
      delete process.env.OMEGA_TUI_AUTO_COMPACT;
      const without = loadAutoCompactOptIn(file);
      process.env.OMEGA_TUI_AUTO_COMPACT = "1";
      expect(loadAutoCompactOptIn(file)).toBe(without);
    }
  });

  it("round-trips on/off with an owner-only (0600) file", () => {
    const file = tempStorePath();
    expect(saveAutoCompactOptIn(true, file)).toBe(true);
    expect(loadAutoCompactOptIn(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(saveAutoCompactOptIn(false, file)).toBe(true);
    expect(loadAutoCompactOptIn(file)).toBe(false);
  });

  it("read-merge-writes: other writers' keys survive, and the W1-06 store keeps this key", () => {
    const file = tempStorePath();
    // Another module's key already on disk…
    writeFileSync(file, JSON.stringify({ vim: true, unknownFutureKey: "kept" }));
    expect(saveAutoCompactOptIn(true, file)).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(raw.vim).toBe(true);
    expect(raw.unknownFutureKey).toBe("kept");
    expect(raw.autoCompact).toBe(true);
    // …and a W1-06 preferences save on the SAME file round-trips the opt-in untouched.
    expect(fileTuiPreferencesStore(file).save({ verbose: true })).toBe(true);
    expect(loadAutoCompactOptIn(file)).toBe(true);
    expect(fileTuiPreferencesStore(file).load().verbose).toBe(true);
  });

  it("quarantines a corrupt file before saving the opt-in, preserving its bytes", () => {
    const file = tempStorePath();
    writeFileSync(file, "{corrupt");
    expect(saveAutoCompactOptIn(true, file)).toBe(true);
    const quarantine = readdirSync(path.dirname(file)).find((name) => name.startsWith("tui-preferences.json.corrupt-"));
    expect(quarantine).toBeDefined();
    expect(readFileSync(path.join(path.dirname(file), quarantine!), "utf8")).toBe("{corrupt");
    expect(loadAutoCompactOptIn(file)).toBe(true);
  });

  it("reports an un-landable write honestly (false) instead of pretending it saved", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-autocompact-"));
    tempDirs.push(dir);
    const blocker = path.join(dir, "not-a-dir");
    writeFileSync(blocker, "plain file");
    // Parent "directory" is a regular file → mkdir/write must fail → false.
    expect(saveAutoCompactOptIn(true, path.join(blocker, "tui-preferences.json"))).toBe(false);
  });

  it("resolves the default path inside the OMEGA_HOME-aware connect home", () => {
    const file = autoCompactOptInFilePath({ OMEGA_HOME: "/tmp/omega-home-test" });
    expect(file).toBe(path.join("/tmp/omega-home-test", "tui-preferences.json"));
  });
});

describe("copy is true and names the mechanisms", () => {
  it("thresholds line up with the printed copy", () => {
    expect(AUTO_COMPACT_FORECAST_PCT).toBe(70);
    expect(AUTO_COMPACT_CONSENT_PCT).toBe(90);
  });

  it("the summary header carries the anti-stale framing verbatim", () => {
    expect(COMPACT_SUMMARY_HEADER).toContain("Earlier conversation summary");
    expect(COMPACT_SUMMARY_HEADER).toContain(ANTI_STALE_SUMMARY_FRAMING);
    expect(ANTI_STALE_SUMMARY_FRAMING).toBe("reference only — the latest user message wins");
  });

  it("forecast intro says nothing was folded and names the dry-run", () => {
    const line = formatAutoCompactForecastIntro(72);
    expect(line).toContain("72%");
    expect(line).toContain("/compact --dry-run");
    expect(line).toContain("nothing folded yet");
  });

  it("consent prompt asks the question and names /compact as the ONLY answer that acts", () => {
    const prompt = formatAutoCompactConsentPrompt(91);
    expect(prompt).toContain("compact now? run /compact");
    expect(prompt).toContain("91%");
    expect(prompt).toContain(ANTI_STALE_SUMMARY_FRAMING);
    expect(prompt).toContain("/compact --auto on");
    // It prints right after an assistant reply: an ordinary "yes" belongs to the model, and the
    // prompt must say so rather than offer a [Y/n] it no longer reads.
    expect(prompt).toContain("anything else you type goes to the model as usual");
    expect(prompt).not.toContain("[Y/n]");
  });

  it("auto-run intro does not claim a saved opt-in and names the revoke path", () => {
    const line = formatAutoCompactAutoRunIntro(93);
    expect(line).toContain("auto-compacting");
    expect(line).not.toContain("saved opt-in");
    expect(line).toContain("/compact --auto off");
  });

  it("fold notes say what did and did not happen, and never promise a recall", () => {
    expect(formatAutoCompactFailedNote()).toContain("nothing was folded");
    expect(formatAutoCompactFailedNote()).toContain("/compact retries it");
    expect(formatAutoCompactReleasedNote()).toContain("may still land");
    expect(formatAutoCompactHeldInputNote()).toContain("holding your message");
    expect(formatAutoCompactLandedAfterReleaseNote()).toContain("landed");
  });
});

describe("opted-out and saved-opt-in chats print the K copy byte for byte (CTX-2)", () => {
  // The 893afe43 strings: a stored /compact --auto off sees the consent prompt it saw before the
  // default changed, and a stored /compact --auto on sees the same auto-run intro.
  const kConsentPrompt = [
    "■ context 91% — compact now? run /compact",
    "  /compact folds older turns into a summary (reference only — the latest user message wins) · /compact --auto on folds automatically at 90% from now on",
    "  anything else you type goes to the model as usual — nothing is folded unless you run /compact.",
  ].join("\n");
  const kAutoRunIntro = "■ context 93% — auto-compacting (your saved opt-in · /compact --auto off goes back to asking).";

  it("a stored autoCompact:false gets the K consent prompt", () => {
    const file = tempStorePath();
    writeFileSync(file, `${JSON.stringify({ autoCompact: false })}\n`);
    expect(loadAutoCompactOptIn(file)).toBe(false);
    expect(formatAutoCompactConsentPrompt(91)).toBe(kConsentPrompt);
  });

  it("a stored autoCompact:true gets the K auto-run intro", () => {
    expect(formatAutoCompactAutoRunIntro(93, { savedOptIn: true })).toBe(kAutoRunIntro);
  });

  it("only an own stored autoCompact:true counts as a saved opt-in", () => {
    const file = tempStorePath();
    expect(autoCompactSavedOptIn(file)).toBe(false); // no file: default-on, nothing saved
    writeFileSync(file, `${JSON.stringify({ autoCompact: true })}\n`);
    expect(autoCompactSavedOptIn(file)).toBe(true);
    writeFileSync(file, `${JSON.stringify({ autoCompact: false })}\n`);
    expect(autoCompactSavedOptIn(file)).toBe(false);
    writeFileSync(file, "{not json");
    expect(autoCompactSavedOptIn(file)).toBe(false);
  });

  it("--no-auto-compact gets a consent line that scopes /compact --auto on to other chats", () => {
    const prompt = formatAutoCompactConsentPrompt(91, { disabledForInvocation: true });
    expect(prompt).toContain("/compact --auto on saves automatic folding at 90% for chats without --no-auto-compact");
    expect(prompt).not.toContain("from now on");
    expect(prompt.split("\n")[0]).toBe(kConsentPrompt.split("\n")[0]);
    expect(prompt.split("\n")[2]).toBe(kConsentPrompt.split("\n")[2]);
  });
});


describe("unreadable auto-compaction preferences (CTX-2)", () => {
  it("names a corrupt file as unreadable; a missing or valid file is readable", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-ctx2-prefs-"));
    try {
      const file = path.join(dir, "tui-preferences.json");
      expect(autoCompactPreferencesUnreadable(file)).toBe(false);
      writeFileSync(file, "{not json");
      expect(loadAutoCompactOptIn(file)).toBe(false);
      expect(autoCompactPreferencesUnreadable(file)).toBe(true);
      writeFileSync(file, JSON.stringify({ autoCompact: false }));
      expect(autoCompactPreferencesUnreadable(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
