/**
 * W1-07 — UI-truth contract (polish G2): every value the TUI ADVERTISES must round-trip through the
 * REAL parser/handler that consumes it. Each block pins an offered set (slash-arg picker values,
 * usage-string tokens) to its executable source of truth — the exact validity gate the live handler
 * applies — in BOTH directions: nothing offered is ever rejected, and nothing real stays hidden.
 * Any future drift between what the UI offers and what executes fails here, permanently.
 */
import { describe, expect, it } from "vitest";
import { SLASH_ARG_COMMANDS, slashArgChoices } from "./slash-args.js";
import { allSlashCommandEntries, resolveTuiSlash } from "./slash.js";
import { SPINNER_STYLES, SPINNER_STYLE_NAMES, TUI_THEME_NAMES } from "./theme.js";
import { resolveSkin, SKIN_NAMES } from "./skin.js";
import { CHAT_PERMISSION_MODES, normalizePermissionMode } from "../operator-state.js";
import { CHAT_NATIVE_REASONING_EFFORTS, isEffortMode } from "../operator-effort.js";
import { CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER } from "../workflow-route-override.js";
import { detectImportSources } from "../import-config.js";
import { MOTION_LEVELS } from "./motion.js";
import { createConfigSafetySlashCommands } from "../config-surface.js";
import { createSafetyControlSlashCommands } from "../safety-controls-surface.js";

const values = (command: string): readonly string[] => slashArgChoices(command).map((c) => c.value);

/** The `/import` sources the real detector can read — env-pinned so the test is deterministic + offline. */
const IMPORT_TOOL_IDS = detectImportSources({ HOME: "/nonexistent-ui-truth-home" }).map((s) => s.tool);

/** Extract the value tokens a usage string advertises (e.g. "/skin default|mono" → default, mono). */
function usageTokens(usage: string, command: string): readonly string[] {
  return usage
    .slice(command.length)
    .replace(/[[\]]/g, " ")
    .split(/[\s|]+/)
    .filter((token) => token.length > 0);
}

async function usageFor(command: string): Promise<string> {
  const entry = (await allSlashCommandEntries()).find((c) => c.name === command);
  expect(entry?.usage, `${command} must publish a usage string`).toBeDefined();
  return entry!.usage!;
}

describe("ui-truth (W1-07) — every advertised option round-trips through the real parser", () => {
  it("every slash-arg picker command offers at least one choice (no dead pickers)", () => {
    for (const command of SLASH_ARG_COMMANDS) {
      expect(values(command).length, `${command} picker must not be empty`).toBeGreaterThan(0);
    }
  });

  it("/theme picker == TUI_THEME_NAMES (the App handler's validity gate) and each value routes intact", () => {
    expect(values("/theme")).toEqual([...TUI_THEME_NAMES]);
    for (const name of values("/theme")) {
      expect(resolveTuiSlash(`/theme ${name}`)).toEqual({ kind: "theme", name });
    }
  });

  it("/skin picker == SKIN_NAMES and every value resolves to a real skin", () => {
    expect(values("/skin")).toEqual([...SKIN_NAMES]);
    for (const name of values("/skin")) {
      expect(resolveSkin(name), `resolveSkin(${name})`).toBeDefined();
      expect(resolveTuiSlash(`/skin ${name}`)).toEqual({ kind: "skin", name });
    }
  });

  it("/indicator + /spinner pickers == SPINNER_STYLES keys and every value is a real style (not the fallback)", () => {
    for (const command of ["/indicator", "/spinner"]) {
      expect(values(command)).toEqual([...SPINNER_STYLE_NAMES]);
      for (const name of values(command)) {
        expect(SPINNER_STYLES[name], `SPINNER_STYLES[${name}]`).toBeDefined();
        expect(resolveTuiSlash(`${command} ${name}`)).toEqual({ kind: "indicator", name });
      }
    }
  });

  it("/mode picker values all normalize, and every real permission mode is offered", () => {
    for (const name of values("/mode")) {
      expect(normalizePermissionMode(name), `normalizePermissionMode(${name})`).toBe(name);
    }
    expect([...values("/mode")].sort()).toEqual([...CHAT_PERMISSION_MODES].sort());
  });

  it("/effort picker == the native reasoning efforts and each value parses", () => {
    expect(values("/effort")).toEqual(["off", ...CHAT_NATIVE_REASONING_EFFORTS]);
    for (const name of values("/effort")) {
      expect(isEffortMode(name), `isEffortMode(${name})`).toBe(true);
    }
  });

  it("/fast picker ⊆ the surface's accepted arguments (operator-controls-surface.ts `valid`)", () => {
    // Pinned to the /fast argument spec in operator-controls-surface.ts (valid: on|off|status|--json).
    const accepted = ["on", "off", "status"];
    for (const name of values("/fast")) {
      expect(accepted, `/fast ${name}`).toContain(name);
    }
  });

  it("/import picker == exactly the sources detectImportSources reads, and each routes with the tool intact", () => {
    expect(values("/import")).toEqual(IMPORT_TOOL_IDS);
    for (const tool of values("/import")) {
      expect(resolveTuiSlash(`/import ${tool}`)).toEqual({ kind: "import", tool });
    }
  });

  it("/import keeps the advertised `apply` verb in the routed action (usage says [apply] — it must execute)", () => {
    expect(resolveTuiSlash("/import hermes apply")).toEqual({ kind: "import", tool: "hermes apply" });
  });

  it("/verbose alias pickers round-trip: each offered value resolves to that exact verbosity mode", () => {
    for (const command of ["/verbose", "/details", "/verbosity"]) {
      for (const mode of values(command)) {
        expect(resolveTuiSlash(`${command} ${mode}`)).toEqual({ kind: "verbosity", mode });
      }
    }
  });

  it("/workflow alias pickers == the discovery-order routes and each resolves to that exact mode", () => {
    for (const command of ["/workflow", "/workflow-mode", "/route", "/routing"]) {
      expect(values(command)).toEqual([...CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER]);
      for (const mode of values(command)) {
        expect(resolveTuiSlash(`${command} ${mode}`)).toEqual({ kind: "workflowMode", mode });
      }
    }
  });

  it("/society-mode alias pickers round-trip: each offered value resolves to that exact society mode", () => {
    for (const command of ["/society-mode", "/societymode", "/society_mode"]) {
      for (const mode of values(command)) {
        expect(resolveTuiSlash(`${command} ${mode}`)).toEqual({ kind: "societyMode", mode });
      }
    }
  });

  it("/permissions picker: each value is claimed by the command that parses it (posture vs saved rules)", () => {
    // Factories only build matchers here; nothing runs, so no surface input is needed.
    const posture = createConfigSafetySlashCommands({} as never).find((command) => command.name === "/permissions")!;
    const rules = createSafetyControlSlashCommands({} as never).filter((command) => command.name.startsWith("/permissions "));
    const owner = (line: string): string | undefined =>
      posture.match?.(line) === true ? "/permissions" : rules.find((command) => command.match?.(line) === true)?.name;
    expect(values("/permissions")).toEqual(["status", "queue", "grants", "rules", "revoke"]);
    for (const value of ["status", "queue", "grants"]) expect(owner(`/permissions ${value}`), value).toBe("/permissions");
    expect(owner("/permissions rules")).toBe("/permissions rules");
    expect(owner("/permissions revoke 3")).toBe("/permissions revoke");
  });

  it("/motion, /vim, /ime, /access, /clear and /trust pickers: every value routes to the action it names", () => {
    expect(values("/motion")).toEqual([...MOTION_LEVELS]);
    for (const command of ["/motion", "/animation"]) {
      for (const level of values(command)) expect(resolveTuiSlash(`${command} ${level}`)).toEqual({ kind: "motion", level });
    }
    for (const mode of values("/vim")) expect(resolveTuiSlash(`/vim ${mode}`)).toEqual({ kind: "vim", mode });
    expect(values("/ime")).toEqual(["on", "off", "status"]);
    for (const mode of values("/ime")) expect(resolveTuiSlash(`/ime ${mode}`)).toEqual({ kind: "hardwareCursor", mode });
    expect(values("/access")).toEqual(["on", "off", "status"]);
    expect(resolveTuiSlash("/access on")).toEqual({ kind: "access", on: true });
    expect(resolveTuiSlash("/access off")).toEqual({ kind: "access", on: false });
    expect(resolveTuiSlash("/access status")).toEqual({ kind: "accessStatus" });
    expect(resolveTuiSlash("/clear screen")).toEqual({ kind: "clear" });
    expect(resolveTuiSlash("/clear context")).toEqual({ kind: "newSession", command: "/clear context" });
    expect(values("/trust")).toEqual(["reset"]);
    expect(resolveTuiSlash("/trust reset")).toEqual({ kind: "trust", reset: true });
  });

  it("usage strings advertise EXACTLY the real value sets (theme/skin/indicator)", async () => {
    expect(usageTokens(await usageFor("/theme"), "/theme")).toEqual([...TUI_THEME_NAMES]);
    expect(usageTokens(await usageFor("/skin"), "/skin")).toEqual([...SKIN_NAMES]);
    expect(usageTokens(await usageFor("/indicator"), "/indicator")).toEqual([...SPINNER_STYLE_NAMES]);
  });

  it("usage strings advertise only executable tokens (import/mode/workflow/society-mode/verbose)", async () => {
    const importTokens = usageTokens(await usageFor("/import"), "/import");
    expect(importTokens).toEqual([...IMPORT_TOOL_IDS, "apply"]);
    for (const token of usageTokens(await usageFor("/mode"), "/mode")) {
      expect(normalizePermissionMode(token), `/mode ${token}`).toBe(token);
    }
    for (const token of usageTokens(await usageFor("/workflow"), "/workflow")) {
      expect(resolveTuiSlash(`/workflow ${token}`)).toEqual({ kind: "workflowMode", mode: token });
    }
    for (const token of usageTokens(await usageFor("/society-mode"), "/society-mode")) {
      expect(resolveTuiSlash(`/society-mode ${token}`)).toEqual({ kind: "societyMode", mode: token });
    }
    for (const token of usageTokens(await usageFor("/verbose"), "/verbose")) {
      expect(resolveTuiSlash(`/verbose ${token}`)).toEqual({ kind: "verbosity", mode: token });
    }
  });
});
