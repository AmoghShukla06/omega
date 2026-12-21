import { describe, expect, it } from "vitest";
import {
  ACCESS_OFF_APPEARANCE,
  ACCESS_ON_APPEARANCE,
  accessAppearance,
  accessNotifyToggles,
  accessProfileReceipt,
  allOnNotifyToggles,
  focusOnlyNotifyToggles,
} from "./access-profile.js";
import { NOTIFY_EVENT_KINDS } from "./notify-policy.js";
import { MOTION_LEVELS } from "./motion.js";
import { DEFAULT_TUI_THEME_NAME, TUI_THEME_NAMES, SPINNER_STYLE_NAMES } from "./theme.js";
import { SKIN_NAMES } from "./skin.js";

describe("access-profile (W2-12)", () => {
  it("the ON profile is the calm surface: motion off, plain theme, mono skin, line spinner", () => {
    expect(ACCESS_ON_APPEARANCE).toEqual({ motion: "off", theme: "plain", skin: "mono", indicator: "line" });
  });

  it("the OFF profile restores shipped defaults: full motion, the default theme (`auto`), default skin, braille spinner", () => {
    // X02 made `auto` the theme a launch with no saved theme opens on; `/access off` says it restores
    // the defaults, so it must save that name, never the dark `color` palette (2.6:1 muted on white).
    expect(DEFAULT_TUI_THEME_NAME).toBe("auto");
    expect(ACCESS_OFF_APPEARANCE).toEqual({ motion: "full", theme: DEFAULT_TUI_THEME_NAME, skin: "default", indicator: "braille" });
  });

  it("every appearance value is a REAL, routable option (no dead settings)", () => {
    for (const p of [ACCESS_ON_APPEARANCE, ACCESS_OFF_APPEARANCE]) {
      expect(MOTION_LEVELS).toContain(p.motion);
      expect(TUI_THEME_NAMES).toContain(p.theme);
      expect(SKIN_NAMES).toContain(p.skin);
      expect(SPINNER_STYLE_NAMES).toContain(p.indicator);
    }
  });

  it("accessAppearance selects on/off", () => {
    expect(accessAppearance(true)).toBe(ACCESS_ON_APPEARANCE);
    expect(accessAppearance(false)).toBe(ACCESS_OFF_APPEARANCE);
  });

  it("focus-only silences everything EXCEPT the blocked-on-you approval", () => {
    const toggles = focusOnlyNotifyToggles();
    for (const kind of NOTIFY_EVENT_KINDS) {
      expect(toggles[kind]).toBe(kind === "approval");
    }
  });

  it("all-on turns every notification kind back on", () => {
    const toggles = allOnNotifyToggles();
    for (const kind of NOTIFY_EVENT_KINDS) {
      expect(toggles[kind]).toBe(true);
    }
  });

  it("accessNotifyToggles picks focus-only on, all-on off", () => {
    expect(accessNotifyToggles(true).approval).toBe(true);
    expect(accessNotifyToggles(true)["turn-complete"]).toBe(false);
    expect(accessNotifyToggles(false)["turn-complete"]).toBe(true);
  });

  it("the receipt names the knobs and carries the caller's durability suffix verbatim", () => {
    const on = accessProfileReceipt(true, " (saved)");
    expect(on).toContain("accessibility on");
    expect(on).toContain("motion off");
    expect(on).toContain("focus-only");
    expect(on.endsWith(" (saved)")).toBe(true);

    const off = accessProfileReceipt(false, "", true);
    expect(off).toContain("accessibility off");
    expect(off).toContain("restored previous settings");
    expect(off.endsWith("notifications")).toBe(true);
  });

  it("OFF with nothing saved from /access on (e.g. after a restart) says it reset to defaults", () => {
    const off = accessProfileReceipt(false, " (saved)");
    expect(off).toContain("accessibility off");
    expect(off).toContain("reset to defaults");
    expect(off).not.toContain("restored previous settings");
    expect(off.endsWith(" (saved)")).toBe(true);
  });
});

import { accessProfileStatusLine } from "./access-profile.js";

describe("accessProfileStatusLine", () => {
  it("reports on only when the live knobs match the calm profile, and never changes anything", () => {
    expect(accessProfileStatusLine({ motion: "off", theme: "plain", skin: "mono" })).toContain("accessibility profile: on");
    expect(accessProfileStatusLine({ motion: "full", theme: "color", skin: "default" })).toContain("accessibility profile: off");
    expect(accessProfileStatusLine({ motion: "off", theme: "color", skin: "mono" })).toContain("/access on turns it on");
  });

  it("offers linear mode and names the hardware cursor in the receipt and the status line", () => {
    expect(accessProfileReceipt(true, "")).toContain("hardware cursor at the input");
    expect(accessProfileReceipt(true, "")).toContain("omega chat --no-tui --plain");
    expect(accessProfileStatusLine({ motion: "off", theme: "plain", skin: "mono", hardwareCursor: true })).toContain("hardware cursor on");
    expect(accessProfileStatusLine({ motion: "full", theme: "auto", skin: "default", hardwareCursor: false })).toContain("hardware cursor off");
    expect(accessProfileStatusLine({ motion: "full", theme: "auto", skin: "default" })).toContain("omega chat --no-tui --plain");
  });
});
