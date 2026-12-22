import { describe, expect, it } from "vitest";
import { activeSlashArg, filterSlashArgChoices, slashArgChoices, slashArgDigitsPick, SLASH_ARG_COMMANDS } from "./slash-args.js";

describe("slash-args (S3 — pure)", () => {
  describe("activeSlashArg", () => {
    it("detects a pickable command once there is a space after it", () => {
      expect(activeSlashArg("/effort ")).toEqual({ command: "/effort", partial: "" });
      expect(activeSlashArg("/effort hi")).toEqual({ command: "/effort", partial: "hi" });
      expect(activeSlashArg("/theme da")).toEqual({ command: "/theme", partial: "da" });
      expect(activeSlashArg("/workflow org")).toEqual({ command: "/workflow", partial: "org" });
      expect(activeSlashArg("/route el")).toEqual({ command: "/route", partial: "el" });
      expect(activeSlashArg("/society-mode e")).toEqual({ command: "/society-mode", partial: "e" });
      expect(activeSlashArg("/mode ful")).toEqual({ command: "/mode", partial: "ful" });
    });

    it("is undefined while the command NAME is still being typed (no space → command menu owns it)", () => {
      expect(activeSlashArg("/eff")).toBeUndefined();
      expect(activeSlashArg("/effort")).toBeUndefined();
    });

    it("is undefined for commands without an argument picker", () => {
      expect(activeSlashArg("/help ")).toBeUndefined();
      expect(activeSlashArg("/unknown x")).toBeUndefined();
    });

    it("is undefined for plain (non-slash) text", () => {
      expect(activeSlashArg("just typing")).toBeUndefined();
      expect(activeSlashArg("@path")).toBeUndefined();
    });

    it("is case-insensitive on the command name", () => {
      expect(activeSlashArg("/EFFORT ")).toEqual({ command: "/effort", partial: "" });
    });
  });

  describe("filterSlashArgChoices", () => {
    it("returns all choices when nothing is typed", () => {
      const all = filterSlashArgChoices({ command: "/effort", partial: "" });
      expect(all.map((c) => c.value)).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
    });

    it("prefix-filters by the partial", () => {
      expect(filterSlashArgChoices({ command: "/effort", partial: "h" }).map((c) => c.value)).toEqual(["high"]);
      expect(filterSlashArgChoices({ command: "/theme", partial: "c" }).map((c) => c.value)).toEqual(["catppuccin-mocha", "color"]);
      expect(filterSlashArgChoices({ command: "/workflow", partial: "so" }).map((c) => c.value)).toEqual(["society"]);
      expect(filterSlashArgChoices({ command: "/society-mode", partial: "e" }).map((c) => c.value)).toEqual(["elastic"]);
      expect(filterSlashArgChoices({ command: "/details", partial: "v" }).map((c) => c.value)).toEqual(["verbose"]);
      expect(filterSlashArgChoices({ command: "/mode", partial: "full" }).map((c) => c.value)).toEqual(["full-access"]);
    });

    it("returns nothing for a non-matching partial (menu then closes)", () => {
      expect(filterSlashArgChoices({ command: "/effort", partial: "zzz" })).toEqual([]);
    });

    it("after the prefix matches, finds values by their letters from a word start, with the matched positions", () => {
      const access = filterSlashArgChoices({ command: "/mode", partial: "acc" });
      expect(access.map((c) => c.value)).toEqual(["full-access"]);
      expect(access[0]?.matchPositions).toEqual([5, 6, 7]);
      expect(filterSlashArgChoices({ command: "/effort", partial: "hi" })[0]?.matchPositions).toEqual([0, 1]);
    });

    it("puts a value typed in full first, so Enter on it runs exactly that value", () => {
      const ids = [{ value: "gpt-5-mini", summary: "" }, { value: "gpt-5", summary: "" }];
      const sources = (command: string) => (command === "/model" ? ids : undefined);
      expect(filterSlashArgChoices({ command: "/model", partial: "gpt-5" }, sources).map((c) => c.value)).toEqual(["gpt-5", "gpt-5-mini"]);
    });
  });

  describe("run-time value lists (`/model` ids)", () => {
    const ids = [{ value: "claude-opus-5", summary: "Anthropic" }, { value: "gpt-5", summary: "OpenAI" }];
    const asked: string[] = [];
    const sources = (command: string) => {
      asked.push(command);
      return command === "/model" ? ids : undefined;
    };
    it("opens the picker for a command only a run-time list knows", () => {
      expect(activeSlashArg("/model op")).toBeUndefined();
      expect(activeSlashArg("/model op", sources)).toEqual({ command: "/model", partial: "op" });
      expect(filterSlashArgChoices({ command: "/model", partial: "op" }, sources).map((c) => c.value)).toEqual(["claude-opus-5"]);
      // Asked only for the command on the line, never for a draft without a `/command ` head.
      asked.length = 0;
      expect(activeSlashArg("/model", sources)).toBeUndefined();
      expect(activeSlashArg("hello there", sources)).toBeUndefined();
      expect(asked).toEqual([]);
    });
    it("turns the 1-9 quick-pick off when values contain digits", () => {
      expect(slashArgDigitsPick(ids)).toBe(false);
      expect(slashArgDigitsPick(slashArgChoices("/effort"))).toBe(true);
    });
  });

  describe("registry values are the REAL ones each command accepts (no theater)", () => {
    it("/effort -> off·low·medium·high·xhigh·max (operator-controls-surface; the TUI narrows it to the model's own levels)", () => {
      expect(slashArgChoices("/effort").map((c) => c.value)).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
    });
    it("/theme → ALL live themes incl. the 7 designer themes and legacy palettes (TUI_THEME_NAMES)", () => {
      expect(slashArgChoices("/theme").map((c) => c.value)).toEqual([
        "future-agi",
        "midnight-obsidian",
        "tokyo-night",
        "catppuccin-mocha",
        "nord-frost",
        "solarized-light",
        "paper-light",
        "color",
        "dark",
        "auto",
        "light",
        "plain",
        "forge",
        "nebula",
        "matrix",
        "ice"
      ]);
    });
    it("/skin → default·mono·neon·paper (App skin handler)", () => {
      expect(slashArgChoices("/skin").map((c) => c.value)).toEqual(["default", "mono", "neon", "paper"]);
    });
    it("/verbose aliases → verbose·compact (slash.ts verbosity)", () => {
      for (const command of ["/verbose", "/details", "/verbosity"]) {
        expect(slashArgChoices(command).map((c) => c.value)).toEqual(["verbose", "compact"]);
      }
    });
    it("/workflow aliases → elastic first, then compatibility/fixed routes (workflow-route-override)", () => {
      for (const command of ["/workflow", "/workflow-mode", "/route", "/routing"]) {
        expect(slashArgChoices(command).map((c) => c.value)).toEqual(["elastic", "auto", "direct", "organism", "society"]);
        expect(slashArgChoices(command)[0]).toEqual({
          value: "elastic",
          summary: "elastic - recommended adaptive team route",
        });
      }
    });
    it("/society-mode aliases → elastic first, fixed/compatibility/off after (slash.ts societyMode)", () => {
      for (const command of ["/society-mode", "/societymode", "/society_mode"]) {
        expect(slashArgChoices(command).map((c) => c.value)).toEqual(["elastic", "on", "auto", "off"]);
        expect(slashArgChoices(command)[0]?.summary).toContain("recommended adaptive");
      }
    });
    it("/fast → on·off·status (operator-controls-surface)", () => {
      expect(slashArgChoices("/fast").map((c) => c.value)).toEqual(["on", "off", "status"]);
    });
    it("/indicator aliases → braille·line·arc·circle·bounce·dots·pulse (ALL SPINNER_STYLES keys)", () => {
      for (const command of ["/indicator", "/spinner"]) {
        expect(slashArgChoices(command).map((c) => c.value)).toEqual(["braille", "line", "arc", "circle", "bounce", "dots", "pulse"]);
      }
    });
    it("/mode → default·auto-edit·plan·full-access (slash.ts mode)", () => {
      expect(slashArgChoices("/mode").map((c) => c.value)).toEqual(["default", "auto-edit", "plan", "full-access"]);
    });
    it("/permissions → status·queue·grants·rules·revoke (config-surface + safety-controls-surface), revoke needs an id", () => {
      expect(slashArgChoices("/permissions").map((c) => c.value)).toEqual(["status", "queue", "grants", "rules", "revoke"]);
      expect(slashArgChoices("/permissions").find((c) => c.value === "revoke")?.takesMore).toBe(true);
    });
    it("/motion → full·reduced·off, /vim and /access → on·off·status, /clear → screen·context, /trust → reset", () => {
      expect(slashArgChoices("/motion").map((c) => c.value)).toEqual(["full", "reduced", "off"]);
      expect(slashArgChoices("/vim").map((c) => c.value)).toEqual(["on", "off", "status"]);
      expect(slashArgChoices("/access").map((c) => c.value)).toEqual(["on", "off", "status"]);
      expect(slashArgChoices("/clear").map((c) => c.value)).toEqual(["screen", "context"]);
      expect(slashArgChoices("/trust").map((c) => c.value)).toEqual(["reset"]);
    });
    it("/import → hermes·openclaw — exactly what import-config detectImportSources reads", () => {
      expect(slashArgChoices("/import").map((c) => c.value)).toEqual(["hermes", "openclaw"]);
    });
    it("exposes the command set", () => {
      expect(SLASH_ARG_COMMANDS).toEqual([
        "/effort",
        "/theme",
        "/skin",
        "/verbose",
        "/details",
        "/verbosity",
        "/workflow",
        "/workflow-mode",
        "/route",
        "/routing",
        "/society-mode",
        "/societymode",
        "/society_mode",
        "/fast",
        "/indicator",
        "/spinner",
        "/mode",
        "/import",
        "/permissions",
        "/motion",
        "/animation",
        "/vim",
        "/ime",
        "/hardware-cursor",
        "/access",
        "/accessibility",
        "/clear",
        "/trust"
      ]);
    });
  });
});
