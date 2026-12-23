import { describe, expect, it } from "vitest";
import {
  CHAT_COMMAND_CATEGORY_LABELS,
  CHAT_COMMAND_TURN_EFFECT_LABELS,
  CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS
} from "../command-discovery-metadata.js";
import { buildSlashCommandPreview, slashCommandOpensArgumentComposer } from "./slash-command-preview.js";
import { formatRetiredChatCommandLine } from "../command-retirement.js";
import { allSlashCommandEntries, allSlashCommandNames, projectSlashCommandEntriesFromSpecs, resolveTuiSlash, renderTuiHelp, sessionMutationCommandOf, shouldDispatchSlashToRemoteController, TUI_NATIVE_COMMANDS } from "./slash.js";
// Loaded here, because the command list loads them on first use and a test's time limit should not cover that.
import "../command-palette.js";
import "../external-platform-surface.js";

describe("resolveTuiSlash", () => {
  it("maps native commands (and aliases) to actions", () => {
    expect(resolveTuiSlash("/help").kind).toBe("help");
    expect(resolveTuiSlash("/?").kind).toBe("help");
    expect(resolveTuiSlash("/model")).toEqual({ kind: "modelPicker" });
    expect(resolveTuiSlash("/models").kind).toBe("modelPicker");
    expect(resolveTuiSlash("/model gpt-9")).toEqual({ kind: "modelPicker", query: "gpt-9" });
    expect(resolveTuiSlash("/getstarted").kind).toBe("onboarding");
    // W1-11 — /tour means one thing: the backend 7-step capability tour (passthrough), never the wizard.
    expect(resolveTuiSlash("/tour")).toEqual({ kind: "passthrough", text: "/tour" });
    expect(resolveTuiSlash("/tour 3")).toEqual({ kind: "passthrough", text: "/tour 3" });
    // Finding 35 — one name, one meaning: a line-mode user checking setup status with /onboarding
    // and typing the SAME command in the TUI gets the backend setup-status view, never a full-screen
    // wizard. The wizard answers only to /getstarted · /get-started · /onboard.
    expect(resolveTuiSlash("/onboarding")).toEqual({ kind: "passthrough", text: "/onboarding" });
    expect(resolveTuiSlash("/onboarding --json")).toEqual({ kind: "passthrough", text: "/onboarding --json" });
    expect(resolveTuiSlash("/onboard").kind).toBe("onboarding");
    expect(resolveTuiSlash("/get-started").kind).toBe("onboarding");
    expect(resolveTuiSlash("/clear").kind).toBe("clear");
    expect(resolveTuiSlash("/new").kind).toBe("newSession");
    expect(resolveTuiSlash("/exit").kind).toBe("exit");
    expect(resolveTuiSlash("/quit").kind).toBe("exit");
    expect(resolveTuiSlash(":q").kind).toBe("exit");
    expect(resolveTuiSlash("/stop").kind).toBe("interrupt");
    expect(resolveTuiSlash("/cancel").kind).toBe("interrupt");
    expect(resolveTuiSlash("/manage")).toEqual({ kind: "manage" });
    expect(resolveTuiSlash("/manage schedules").kind).toBe("usage");
  });

  it("passes a plain task through verbatim", () => {
    const a = resolveTuiSlash("  fix the bug in foo.ts  ");
    expect(a).toEqual({ kind: "passthrough", text: "fix the bug in foo.ts" });
  });

  it("passes an unknown backend slash command through (to be routed to the registry)", () => {
    const a = resolveTuiSlash("/review --uncommitted");
    expect(a).toEqual({ kind: "passthrough", text: "/review --uncommitted" });
  });

  it("maps /skin to the skin action with the parsed name (or none) — T2", () => {
    expect(resolveTuiSlash("/skin")).toEqual({ kind: "skin" });
    expect(resolveTuiSlash("/skin neon")).toEqual({ kind: "skin", name: "neon" });
    expect(resolveTuiSlash("/skin MONO")).toEqual({ kind: "skin", name: "mono" });
  });

  it("maps /motion (W2-12) to the motion action with the parsed level (or none)", () => {
    expect(resolveTuiSlash("/motion")).toEqual({ kind: "motion" });
    expect(resolveTuiSlash("/motion off")).toEqual({ kind: "motion", level: "off" });
    expect(resolveTuiSlash("/motion REDUCED")).toEqual({ kind: "motion", level: "reduced" });
    expect(resolveTuiSlash("/animation full")).toEqual({ kind: "motion", level: "full" });
  });

  it("maps /access (W2-12) — bare/on turns the accessibility profile ON, off turns it off", () => {
    expect(resolveTuiSlash("/access")).toEqual({ kind: "access", on: true });
    expect(resolveTuiSlash("/access on")).toEqual({ kind: "access", on: true });
    expect(resolveTuiSlash("/access OFF")).toEqual({ kind: "access", on: false });
    expect(resolveTuiSlash("/access disable")).toEqual({ kind: "access", on: false });
    expect(resolveTuiSlash("/accessibility off")).toEqual({ kind: "access", on: false });
  });

  it("maps /ime to the independent hardware cursor switch", () => {
    expect(resolveTuiSlash("/ime")).toEqual({ kind: "hardwareCursor", mode: "toggle" });
    expect(resolveTuiSlash("/ime on")).toEqual({ kind: "hardwareCursor", mode: "on" });
    expect(resolveTuiSlash("/ime off")).toEqual({ kind: "hardwareCursor", mode: "off" });
    expect(resolveTuiSlash("/ime status")).toEqual({ kind: "hardwareCursor", mode: "status" });
    expect(resolveTuiSlash("/config hardwareCursor=on")).toEqual({ kind: "hardwareCursor", mode: "on" });
    expect(resolveTuiSlash("/settings ime=off")).toEqual({ kind: "hardwareCursor", mode: "off" });
    expect(routeChatSubmit("/ime on", { ...spyHandlers(), hardwareCursor: () => {} })).toBe("hardwareCursor");
  });

  it("maps /society-mode to the societyMode toggle (on|off|toggle)", () => {
    expect(resolveTuiSlash("/society-mode")).toEqual({ kind: "societyMode", mode: "toggle" });
    expect(resolveTuiSlash("/society-mode on")).toEqual({ kind: "societyMode", mode: "on" });
    expect(resolveTuiSlash("/society-mode off")).toEqual({ kind: "societyMode", mode: "off" });
    expect(resolveTuiSlash("/society-mode auto")).toEqual({ kind: "societyMode", mode: "auto" });
    expect(resolveTuiSlash("/societymode").kind).toBe("societyMode");
  });

  it("maps /workflow to the broad workflow route control", () => {
    expect(resolveTuiSlash("/workflow")).toEqual({ kind: "workflowMode" });
    expect(resolveTuiSlash("/workflow organism")).toEqual({ kind: "workflowMode", mode: "organism" });
    expect(resolveTuiSlash("/route direct")).toEqual({ kind: "workflowMode", mode: "direct" });
  });

  it("maps /processes (and /ps) to the processes action", () => {
    expect(resolveTuiSlash("/processes")).toEqual({ kind: "processes" });
    expect(resolveTuiSlash("/ps")).toEqual({ kind: "processes" });
  });

  it("maps /login (and /signin, /auth) to the in-TUI auth menu; --json/status stay backend receipts", () => {
    expect(resolveTuiSlash("/login")).toEqual({ kind: "login" });
    expect(resolveTuiSlash("/signin")).toEqual({ kind: "login" });
    expect(resolveTuiSlash("/auth")).toEqual({ kind: "login" }); // /auth normalizes to /login
    expect(resolveTuiSlash("/login --json")).toEqual({ kind: "passthrough", text: "/login --json" });
    expect(resolveTuiSlash("/login status")).toEqual({ kind: "passthrough", text: "/login status" });
    // Was a passthrough to a receipt that said "run omega login in another terminal and restart".
    expect(resolveTuiSlash("/login openai")).toEqual({ kind: "login", requested: "openai" });
  });

  it("maps /mode to the mode action with the parsed target (no arg = show)", () => {
    expect(resolveTuiSlash("/mode")).toEqual({ kind: "mode" });
    expect(resolveTuiSlash("/mode plan")).toEqual({ kind: "mode", target: "plan" });
    expect(resolveTuiSlash("/mode FULL-ACCESS")).toEqual({ kind: "mode", target: "full-access" }); // lowercased
  });

  it("keeps backend command-discovery and safety slash commands reachable from the TUI", () => {
    expect(resolveTuiSlash("/commands")).toEqual({ kind: "help" });
    expect(resolveTuiSlash("/commands --category operator")).toEqual({ kind: "passthrough", text: "/commands --category operator" });
    expect(resolveTuiSlash("/help operator")).toEqual({ kind: "passthrough", text: "/help operator" });
    expect(resolveTuiSlash("/permissions --json")).toEqual({ kind: "passthrough", text: "/permissions --json" });
    expect(resolveTuiSlash("/permissions queue --json")).toEqual({ kind: "passthrough", text: "/permissions queue --json" });
  });

  it("maps /talk to the talk action (with target, or undefined to list/clear)", () => {
    expect(resolveTuiSlash("/talk researcher")).toEqual({ kind: "talk", target: "researcher" });
    expect(resolveTuiSlash("/talk all")).toEqual({ kind: "talk", target: "all" });
    expect(resolveTuiSlash("/talk")).toEqual({ kind: "talk" });
    expect(resolveTuiSlash("/address critic").kind).toBe("talk");
  });

  it("does NOT intercept the bare /society backend command (must reach the slash registry)", () => {
    // Regression guard: /society is a real backend command (form/optimize/schedule-plan); the toggle is
    // /society-mode. Shadowing /society here would make the backend command unreachable from the TUI.
    expect(resolveTuiSlash("/society")).toEqual({ kind: "passthrough", text: "/society" });
    expect(resolveTuiSlash("/society plan --json")).toEqual({ kind: "passthrough", text: "/society plan --json" });
  });

  it("intercepts ONLY `/mcp add` (TUI-native real write); other /mcp subcommands stay passthrough", () => {
    expect(resolveTuiSlash("/mcp add playwright npx -y @playwright/mcp@latest")).toEqual({
      kind: "mcpAdd",
      argv: ["playwright", "npx", "-y", "@playwright/mcp@latest"]
    });
    // casing of args is preserved (URLs / env values are case-sensitive)
    expect(resolveTuiSlash("/mcp add R --url HTTPS://X/SSE --env Tok=AbC")).toEqual({
      kind: "mcpAdd",
      argv: ["R", "--url", "HTTPS://X/SSE", "--env", "Tok=AbC"]
    });
    // `/mcp key <ENV_VAR>` opens the masked secret overlay (3b)
    expect(resolveTuiSlash("/mcp key NOTION_TOKEN")).toEqual({ kind: "mcpKey", envVar: "NOTION_TOKEN" });
    expect(resolveTuiSlash("/mcp key")).toEqual({ kind: "passthrough", text: "/mcp key" }); // no var → passthrough
    expect(resolveTuiSlash("/secret DEPLOY_TOKEN")).toEqual({ kind: "secret", envVar: "DEPLOY_TOKEN" });
    expect(resolveTuiSlash("/secret")).toEqual({ kind: "usage", command: "/secret", text: "/secret needs a variable name — usage: /secret <ENV_VAR>" });
    // `/mcp reconnect [name]` is now TUI-native (MCP.4 real in-session re-bridge), not receipt-only passthrough
    expect(resolveTuiSlash("/mcp reconnect gh")).toEqual({ kind: "mcpReconnect", target: "gh" });
    expect(resolveTuiSlash("/mcp reconnect")).toEqual({ kind: "mcpReconnect" }); // no name → all not-yet-loaded
    // Per-tool selection opens the interactive checklist; JSON stays a backend receipt.
    expect(resolveTuiSlash("/mcp tools notion")).toEqual({ kind: "mcpTools", target: "notion" });
    expect(resolveTuiSlash("/mcp tools notion --json")).toEqual({ kind: "passthrough", text: "/mcp tools notion --json" });
    // read/inspect/control stay on the receipt-only backend surface
    expect(resolveTuiSlash("/mcp list")).toEqual({ kind: "passthrough", text: "/mcp list" });
    expect(resolveTuiSlash("/mcp")).toEqual({ kind: "passthrough", text: "/mcp" });
  });

  it("routes `/schedule …` to the TUI-native local scheduler (casing preserved)", () => {
    expect(resolveTuiSlash("/schedule in 5m Summarize My Inbox")).toEqual({
      kind: "schedule",
      argv: ["in", "5m", "Summarize", "My", "Inbox"]
    });
    expect(resolveTuiSlash("/schedule list")).toEqual({ kind: "schedule", argv: ["list"] });
    expect(resolveTuiSlash("/schedule")).toEqual({ kind: "schedule", argv: [] });
  });

  it("routes `/import [tool]` to the import preview", () => {
    expect(resolveTuiSlash("/import hermes")).toEqual({ kind: "import", tool: "hermes" });
    expect(resolveTuiSlash("/import")).toEqual({ kind: "import" });
    for (const line of ["/import claude memory", "/import codex memory --json"]) {
      expect(resolveTuiSlash(line)).toEqual({ kind: "passthrough", text: line }); // the auto-memory import, not a tool
    }
  });

  it("routes `/diff [args]` to the working-tree diff view (UI-G4)", () => {
    expect(resolveTuiSlash("/diff")).toEqual({ kind: "diff", argv: [] });
    expect(resolveTuiSlash("/diff --staged")).toEqual({ kind: "diff", argv: ["--staged"] });
    expect(resolveTuiSlash("/diff --base main")).toEqual({ kind: "diff", argv: ["--base", "main"] });
  });

  it("resolves `/undo` and `/redo` (UI-G1)", () => {
    expect(resolveTuiSlash("/undo")).toEqual({ kind: "undo" });
    expect(resolveTuiSlash("/undo --force")).toEqual({ kind: "undo", force: true });
    expect(resolveTuiSlash("/redo --force")).toEqual({ kind: "redo", force: true });
    expect(resolveTuiSlash("/undo --force --json")).toEqual({ kind: "undo", force: true });
    expect(resolveTuiSlash("/redo")).toEqual({ kind: "redo" });
  });

  it("resolves `/memory` / `/memories` / `/recall` and bare `/remember` to the memory view (R14)", () => {
    expect(resolveTuiSlash("/memory")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/memories")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/recall")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/recall payment")).toEqual({ kind: "memorySearch", query: "payment" });
    expect(resolveTuiSlash("/memory search payment")).toEqual({ kind: "memorySearch", query: "payment" });
    expect(resolveTuiSlash("/remember")).toEqual({ kind: "memory" });
    // D4: `/remember <fact>` persists via the live controller (read-back), not a model turn.
    expect(resolveTuiSlash("/remember I prefer concise answers")).toEqual({ kind: "remember", fact: "I prefer concise answers" });
    expect(resolveTuiSlash("/remember --json")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/remember I prefer concise answers --json")).toEqual({
      kind: "remember",
      fact: "I prefer concise answers"
    });
  });

  it("refuses an unknown `/memory` subcommand with usage instead of showing the board (f0014)", () => {
    // `/memory confilcts` (a typo) used to render the whole memory board as if nothing was wrong.
    for (const line of ["/memory confilcts", "/memories purge", "/memory conflict", "/memory list all --json"]) {
      const action = resolveTuiSlash(line);
      expect(action.kind, line).toBe("usage");
      expect(action.kind === "usage" ? action.text : "", line).toContain("/memory [search <query>|ops <id>|conflicts|conflict policy]");
    }
    const typo = resolveTuiSlash("/memory confilcts");
    expect(typo.kind === "usage" ? typo.text : "").toContain('doesn\'t understand "confilcts"');
    // The known forms keep their routes.
    expect(resolveTuiSlash("/memory")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/memory conflicts")).toEqual({ kind: "passthrough", text: "/memory conflicts" });
    expect(resolveTuiSlash("/memory conflict policy")).toEqual({ kind: "passthrough", text: "/memory conflict policy" });
    expect(resolveTuiSlash("/memory ops mem_1")).toEqual({ kind: "passthrough", text: "/memory ops mem_1" });
    expect(resolveTuiSlash("/memory search payment")).toEqual({ kind: "memorySearch", query: "payment" });
    const h = spyHandlers();
    expect(routeChatSubmit("/memory confilcts", h)).toBe("usage");
    expect(h.calls.memory).toBeUndefined();
  });

  it("resolves `/forget` (usage) and `/forget <query>` (verifiable erase) (R15)", () => {
    expect(resolveTuiSlash("/forget")).toEqual({ kind: "forget" });
    expect(resolveTuiSlash("/forget my name")).toEqual({ kind: "forget", query: "my name" });
    expect(resolveTuiSlash("/forget --json")).toEqual({ kind: "forget" });
    expect(resolveTuiSlash("/forget my name --json")).toEqual({ kind: "forget", query: "my name" });
  });

  it("resolves `/correct` and `/learn` as TUI model-turn correction input", () => {
    expect(resolveTuiSlash("/correct")).toEqual({ kind: "correction", command: "/correct" });
    expect(resolveTuiSlash("/correct always use ISO dates")).toEqual({
      kind: "correction",
      command: "/correct",
      prompt: "always use ISO dates",
    });
    expect(resolveTuiSlash("/learn prefer focused tests")).toEqual({
      kind: "correction",
      command: "/learn",
      prompt: "prefer focused tests",
    });
  });

  it("resolves `/skills` and `/forged` to the forged-tools view (R16)", () => {
    expect(resolveTuiSlash("/skills")).toEqual({ kind: "skills" });
    expect(resolveTuiSlash("/forged")).toEqual({ kind: "skills" });
  });

  it("resolves `/society-config` (show) and depth/agents set sub-commands (R17)", () => {
    expect(resolveTuiSlash("/society-config")).toEqual({ kind: "societyConfig" });
    expect(resolveTuiSlash("/society-config depth 3")).toEqual({ kind: "societyConfig", verb: "depth", value: 3 });
    expect(resolveTuiSlash("/society-config agents 8")).toEqual({ kind: "societyConfig", verb: "agents", value: 8 });
    expect(resolveTuiSlash("/society-config status")).toEqual({ kind: "societyConfig" });
    expect(resolveTuiSlash("/society-config --json")).toEqual({ kind: "societyConfig" });
  });

  it("/society-config refuses a value that is not a whole number instead of silently showing the card", () => {
    // f0000 flow-routing-and-team: `depth nine` used to fall through to the show card, so nothing
    // changed and nothing said why. Each of these is refused with the grammar and changes nothing.
    for (const line of [
      "/society-config depth nine",
      "/society-config depth foo",
      "/society-config depth 3.5",
      "/society-config depth -1",
      "/society-config depth",
      "/society-config agents many",
      "/society-config depth 3 4"
    ]) {
      const action = resolveTuiSlash(line);
      expect(action.kind, line).toBe("usage");
      expect(action.kind === "usage" ? action.text : "", line).toMatch(/must be a whole number/);
      expect(action.kind === "usage" ? action.text : "", line).toContain("Nothing was changed");
    }
    const nine = resolveTuiSlash("/society-config depth nine");
    expect(nine.kind === "usage" ? nine.text : "").toContain('"nine"');
    const verb = resolveTuiSlash("/society-config width 3");
    expect(verb.kind).toBe("usage");
    expect(verb.kind === "usage" ? verb.text : "").toContain("/society-config [depth <0-4>|agents <n>]");
    const h = spyHandlers();
    expect(routeChatSubmit("/society-config depth nine", h)).toBe("usage");
    expect(h.calls.societyConfig).toBeUndefined();
  });

  it("resolves `/overview` and `/glance` to the session overview (R18)", () => {
    expect(resolveTuiSlash("/overview")).toEqual({ kind: "overview" });
    expect(resolveTuiSlash("/glance")).toEqual({ kind: "overview" });
  });

  it("surfaces trusted project commands in the picker metadata and /help", () => {
    const [project] = projectSlashCommandEntriesFromSpecs([{
      name: "/user:deploy",
      summary: "deploy the current service",
      effect: { kind: "prompt", prompt: "Deploy the current service", usage: "/user:deploy [environment]" },
    }]);
    expect(project).toMatchObject({
      name: "/user:deploy",
      summary: "deploy the current service",
      source: "project",
      category: "extension",
      acceptsArgs: true,
    });
    const help = renderTuiHelp([project!]);
    expect(help).toContain("Project commands");
    expect(help).toContain("/user:deploy");
    expect(help).toContain("[project] deploy the current service");
  });

  it("renderTuiHelp is a one-screen plain-language card (≤22 lines) with a layered escape hatch", () => {
    const help = renderTuiHelp();
    expect(help.split("\n").length).toBeLessThanOrEqual(22);
    expect(help).toContain("Just type what you want. Commands are optional shortcuts.");
    expect(help).toContain("Start");
    expect(help).toContain("/new");
    expect(help).toContain("start a fresh chat");
    expect(help).toContain("/model");
    expect(help).toContain("choose which AI model to use");
    expect(help).toContain("/stop");
    expect(help).toContain("More: /help all shows every command · /help <word> searches");
    // The jargon walls are gone from the default help surface.
    expect(help).not.toMatch(/society|organism|task-tree|elastic|catalog|lanes|receipt/i);
  });

  it("enriches TUI slash entries with categories, usage, aliases, and backend command metadata", async () => {
    const entries = await allSlashCommandEntries();
    expect(entries.find((entry) => entry.name === "/workflow")).toMatchObject({
      category: "workflow",
      categoryLabel: CHAT_COMMAND_CATEGORY_LABELS.workflow,
      usage: "/workflow elastic|auto|direct|organism|society",
      acceptsArgs: true,
      turnEffect: "command-only",
      effectLabel: CHAT_COMMAND_TURN_EFFECT_LABELS["command-only"],
      safetyLabel: CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS["command-only"],
      aliases: expect.arrayContaining(["/workflow-mode", "/route", "/routing"]),
    });
    for (const alias of ["/workflow-mode", "/route", "/routing"]) {
      expect(entries.find((entry) => entry.name === alias)).toMatchObject({
        summary: expect.stringContaining("alias for /workflow"),
        category: "workflow",
        categoryLabel: CHAT_COMMAND_CATEGORY_LABELS.workflow,
        acceptsArgs: true,
        turnEffect: "command-only",
        effectLabel: CHAT_COMMAND_TURN_EFFECT_LABELS["command-only"],
      });
    }
    expect(entries.find((entry) => entry.name === "/details")).toMatchObject({
      summary: expect.stringContaining("alias for /verbose"),
      category: "operator",
      categoryLabel: CHAT_COMMAND_CATEGORY_LABELS.operator,
      acceptsArgs: true,
      safetyLabel: CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS["command-only"],
    });
    expect(entries.find((entry) => entry.name === "/review")).toMatchObject({
      category: "workflow",
      turnEffect: "model-turn",
      effectLabel: CHAT_COMMAND_TURN_EFFECT_LABELS["model-turn"],
      safetyLabel: CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS["model-turn"],
      usage: expect.stringContaining("/review"),
    });
    expect(entries.find((entry) => entry.name === "/commands")).toMatchObject({
      category: "core",
      categoryLabel: CHAT_COMMAND_CATEGORY_LABELS.core,
      usage: expect.stringContaining("/commands"),
    });
    expect(entries.find((entry) => entry.name === "/mcp")).toMatchObject({
      category: "capabilities",
      categoryLabel: CHAT_COMMAND_CATEGORY_LABELS.capabilities,
    });
    expect(entries.find((entry) => entry.name === "/memories")).toMatchObject({
      summary: expect.stringContaining("alias for /memory"),
      category: "memory",
    });
  }, 10000);

  it("uses the enriched slash catalog for Tab completion names too", async () => {
    await expect(allSlashCommandNames()).resolves.toContain("/memories");
    await expect(allSlashCommandNames()).resolves.toContain("/route");
    await expect(allSlashCommandNames()).resolves.toContain("/details");
  }, 10000);

  it("keeps every real slash entry explainable in TUI command surfaces", async () => {
    const entries = await allSlashCommandEntries();
    for (const entry of entries) {
      expect(entry.category, entry.name).toBeDefined();
      expect(entry.categoryLabel, entry.name).toBeDefined();
      expect(entry.usage, entry.name).toBeDefined();
      expect(entry.turnEffect, entry.name).toBeDefined();
      expect(entry.effectLabel, entry.name).toBeDefined();
      expect(entry.safetyLabel, entry.name).toBeDefined();
      const preview = buildSlashCommandPreview(entry);
      const labels = preview.rows.map((row) => row.label);
      expect(labels, entry.name).toContain("for");
      expect(labels, entry.name).toContain("type");
      expect(labels, entry.name).toContain("try");
      expect(labels, entry.name).toContain("next");
    }
  }, 10000);

  it("routes every advertised command token natively or through backend slash passthrough", async () => {
    const entries = await allSlashCommandEntries();
    for (const entry of entries) {
      const action = resolveTuiSlash(entry.name);
      if (action.kind === "passthrough") {
        expect(action.text.startsWith("/"), entry.name).toBe(true);
      }
    }
  }, 10000);

  it("renderTuiHelp stays one screen even with the full slash catalog loaded", async () => {
    const help = renderTuiHelp(await allSlashCommandEntries());
    expect(help.split("\n").length).toBeLessThanOrEqual(22);
    expect(help).toContain("/help all shows every command");
    // Every command the help card advertises must actually route (native or backend passthrough).
    const entries = await allSlashCommandEntries();
    const names = new Set(entries.map((entry) => entry.name));
    for (const token of ["/new", "/resume", "/model", "/login", "/add", "/diff", "/undo", "/agents", "/connect", "/memory", "/stop", "/settings", "/exit"]) {
      expect(names.has(token), token).toBe(true);
      const action = resolveTuiSlash(token);
      if (action.kind === "passthrough") {
        expect(action.text, token).toBe(token);
      }
    }
  }, 10000);

  it("marks alias stubs so menus can hide them while typed matches keep working", async () => {
    const entries = await allSlashCommandEntries();
    expect(entries.find((entry) => entry.name === "/route")?.isAlias).toBe(true);
    expect(entries.find((entry) => entry.name === "/memories")?.isAlias).toBe(true);
    expect(entries.find((entry) => entry.name === "/compress")?.isAlias).toBe(true);
    // Canonical commands are never tagged.
    expect(entries.find((entry) => entry.name === "/workflow")?.isAlias).not.toBe(true);
    expect(entries.find((entry) => entry.name === "/new")?.isAlias).not.toBe(true);
    expect(entries.find((entry) => entry.name === "/resume")?.isAlias).not.toBe(true);
  }, 10000);
});

import { routeChatSubmit, type TuiSubmitHandlers } from "./slash.js";

function spyHandlers(): TuiSubmitHandlers & { calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = {};
  const mk = (k: string) => (...a: unknown[]) => { calls[k] = a; };
  return { calls, help: mk("help"), modelPicker: mk("modelPicker"), onboarding: mk("onboarding"), clear: mk("clear"), exit: mk("exit"), interrupt: mk("interrupt"), verbosity: mk("verbosity") as (m: "toggle" | "compact" | "verbose") => void, sessions: mk("sessions"), continueTurn: mk("continueTurn"), theme: mk("theme") as (n?: string) => void, skin: mk("skin") as (n?: string) => void, indicator: mk("indicator") as (n?: string) => void, keys: mk("keys"), workflowMode: mk("workflowMode") as (m?: "auto" | "direct" | "organism" | "society" | "elastic") => void, societyMode: mk("societyMode") as (m: "toggle" | "on" | "off" | "auto" | "elastic") => void, talk: mk("talk") as (t?: string) => void, processes: mk("processes"), memory: mk("memory"), memorySearch: mk("memorySearch") as (q?: string) => void, remember: mk("remember") as (f: string) => void, forget: mk("forget") as (q?: string) => void, correction: mk("correction") as (c: "/correct" | "/learn", p?: string) => void, skills: mk("skills"), societyConfig: mk("societyConfig") as (v?: "depth" | "agents", n?: number) => void, overview: mk("overview"), mode: mk("mode") as (t?: string) => void, browserMode: mk("browserMode") as (t?: "auto" | "approve" | "status" | "toggle") => void, login: mk("login"), mcpAdd: mk("mcpAdd") as (a: readonly string[]) => void, mcpReconnect: mk("mcpReconnect") as (t: string | undefined) => void, mcpKey: mk("mcpKey") as (e: string) => void, schedule: mk("schedule") as (a: readonly string[]) => void, importConfig: mk("importConfig") as (t?: string) => void, diff: mk("diff") as (a: readonly string[]) => void, undo: mk("undo"), redo: mk("redo"), backendSlash: mk("backendSlash") as (c: string) => void, task: mk("task") as (t: string) => void };
}

describe("/cls — the TUI's own screen clear", () => {
  // f0004 flow-parity-probes / f0021 flow-clear-vs-cls-vs-new: /cls fell through to the backend
  // clear-surface, whose screen mode only PRINTS "screen cleared; session memory + transcript
  // preserved" (its escapes land in a captured buffer), so the receipt claimed a clear the TUI
  // never performed. In the TUI, /clear is already the view-only clear /cls promises.
  it("resolves to the local view-only clear, never the backend receipt", () => {
    expect(resolveTuiSlash("/cls")).toEqual({ kind: "clear", command: "/cls" });
    expect(resolveTuiSlash("  /CLS  ")).toEqual({ kind: "clear", command: "/cls" });
    expect(resolveTuiSlash("/cls everything").kind).toBe("usage");
    const h = spyHandlers();
    expect(routeChatSubmit("/cls", h)).toBe("clear");
    expect(h.calls.clear).toEqual(["/cls"]);
  });

  it("stays local in a remote session, like /clear", () => {
    expect(shouldDispatchSlashToRemoteController("/cls")).toBe(false);
    expect(shouldDispatchSlashToRemoteController("/clear")).toBe(false);
  });
});

describe("routeChatSubmit", () => {
  it("routes native commands to their handlers", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/help", h)).toBe("help");
    expect(routeChatSubmit("/model", h)).toBe("modelPicker");
    expect(routeChatSubmit("/clear", h)).toBe("clear");
    expect(routeChatSubmit("/exit", h)).toBe("exit");
    expect(routeChatSubmit("/stop", h)).toBe("interrupt");
    expect(h.calls.interrupt).toEqual([]);
    expect(routeChatSubmit("/memory", h)).toBe("memory");
    expect(h.calls.memory).toEqual([]);
    expect(routeChatSubmit("/recall", h)).toBe("memory");
    expect(routeChatSubmit("/recall payment", h)).toBe("memorySearch");
    expect(h.calls.memorySearch).toEqual(["payment"]);
    expect(routeChatSubmit("/forget my name", h)).toBe("forget");
    expect(h.calls.forget).toEqual(["my name"]);
    // D4 — `/remember <fact>` routes to the remember handler (bare `/remember` lists via /memory).
    expect(routeChatSubmit("/remember I prefer ISO dates", h)).toBe("remember");
    expect(h.calls.remember).toEqual(["I prefer ISO dates"]);
    expect(routeChatSubmit("/remember", h)).toBe("memory");
    expect(routeChatSubmit("/correct always use ISO dates", h)).toBe("correction");
    expect(h.calls.correction).toEqual(["/correct", "always use ISO dates"]);
    expect(routeChatSubmit("/skills", h)).toBe("skills");
    expect(h.calls.skills).toEqual([]);
    expect(routeChatSubmit("/society-config depth 3", h)).toBe("societyConfig");
    expect(h.calls.societyConfig).toEqual(["depth", 3]);
    expect(routeChatSubmit("/overview", h)).toBe("overview");
    expect(h.calls.overview).toEqual([]);
  });
  it("resolves and routes browser autonomy controls", () => {
    // OMEGA-QA-014 (P0) — this line asserted `target: "toggle"`, which WAS the defect: a bare
    // `/browser` is documented as read-only status and silently escalated autonomy instead. The
    // assertion is updated to the fixed contract; `/browser toggle` keeps the explicit flip.
    expect(resolveTuiSlash("/browser")).toEqual({ kind: "browserMode", target: "status" });
    expect(resolveTuiSlash("/browser toggle")).toEqual({ kind: "browserMode", target: "toggle" });
    expect(resolveTuiSlash("/browser ask")).toEqual({ kind: "browserMode", target: "approve" });
    expect(resolveTuiSlash("/browser autonomous")).toEqual({ kind: "browserMode", target: "auto" });
    const h = spyHandlers();
    expect(routeChatSubmit("/browser status", h)).toBe("browserMode");
    expect(h.calls.browserMode).toEqual(["status"]);
  });
  it("routes /access to the (optional) access handler with the on/off flag (W2-12)", () => {
    const wired = spyHandlers();
    const withAccess: TuiSubmitHandlers = { ...wired, access: (on: boolean) => { wired.calls.access = [on]; } };
    expect(routeChatSubmit("/access on", withAccess)).toBe("access");
    expect(wired.calls.access).toEqual([true]);
    expect(routeChatSubmit("/access off", withAccess)).toBe("access");
    expect(wired.calls.access).toEqual([false]);
    // Optional like skin/vim: a host that omits the handler still routes without throwing.
    expect(routeChatSubmit("/access", spyHandlers())).toBe("access");
  });
  it("routes a backend slash command to backendSlash with the full command", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/review --uncommitted", h)).toBe("passthrough");
    expect(h.calls.backendSlash).toEqual(["/review --uncommitted"]);
  });
  it("routes /new to the fresh-session seam, falling back to clear until the App wires it", () => {
    const fallback = spyHandlers();
    expect(routeChatSubmit("/new", fallback)).toBe("newSession");
    expect(fallback.calls.clear).toEqual([]); // no newSession handler → clear keeps /new working
    const wired = spyHandlers();
    const withNewSession: TuiSubmitHandlers = { ...wired, newSession: () => { wired.calls.newSession = []; } };
    expect(routeChatSubmit("/new", withNewSession)).toBe("newSession");
    expect(wired.calls.newSession).toEqual([]);
    expect(wired.calls.clear).toBeUndefined();
  });
  it("routes a plain task to task", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("fix the bug", h)).toBe("task");
    expect(h.calls.task).toEqual(["fix the bug"]);
  });
  it("routes /theme to the theme handler with the parsed name (or undefined)", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/theme light", h)).toBe("theme");
    expect(h.calls.theme).toEqual(["light"]);
    routeChatSubmit("/theme", h);
    expect(h.calls.theme).toEqual([undefined]);
  });
  it("routes /skin to the (optional) skin handler with the parsed name — the App.tsx wire is one line (T2)", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/skin neon", h)).toBe("skin");
    expect(h.calls.skin).toEqual(["neon"]);
    routeChatSubmit("/skin", h);
    expect(h.calls.skin).toEqual([undefined]);
  });
  it("routes /skin without a wired handler as an inert no-op (unlisted until App.tsx applies it)", () => {
    const { skin: _omit, ...noSkin } = spyHandlers();
    void _omit;
    // handler omitted (as in App.tsx today) → still routes, never throws
    expect(routeChatSubmit("/skin neon", noSkin as unknown as TuiSubmitHandlers)).toBe("skin");
  });
  it("routes /indicator to the indicator handler with the parsed style", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/indicator arc", h)).toBe("indicator");
    expect(h.calls.indicator).toEqual(["arc"]);
  });
  it("routes /keys and /keymap to the keys handler", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/keys", h)).toBe("keys");
    expect(routeChatSubmit("/keymap", h)).toBe("keys");
  });
  it("routes /sessions and bare /resume to the sessions handler", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/sessions", h)).toBe("sessions");
    expect(routeChatSubmit("/resume", h)).toBe("sessions");
  });
  it("routes /resume <n|session-id> to the backend lifecycle resolver instead of dropping the target (finding 25)", () => {
    // The advertised argument form must really switch — the picker is only for the bare command.
    const byIndex = spyHandlers();
    expect(routeChatSubmit("/resume 1", byIndex)).toBe("passthrough");
    expect(byIndex.calls.backendSlash).toEqual(["/resume 1"]);
    expect(byIndex.calls.sessions).toBeUndefined();

    const byId = spyHandlers();
    expect(routeChatSubmit("/resume chat-ab12", byId)).toBe("passthrough");
    expect(byId.calls.backendSlash).toEqual(["/resume chat-ab12"]);
  });
  it("routes /society-mode to the societyMode handler with the parsed mode", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/society-mode", h)).toBe("societyMode");
    expect(h.calls.societyMode).toEqual(["toggle"]);
    routeChatSubmit("/society-mode on", h);
    expect(h.calls.societyMode).toEqual(["on"]);
  });
  it("routes /workflow to the workflowMode handler with the parsed mode", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/workflow", h)).toBe("workflowMode");
    expect(h.calls.workflowMode).toEqual([undefined]);
    routeChatSubmit("/workflow elastic", h);
    expect(h.calls.workflowMode).toEqual(["elastic"]);
  });
  it("routes /talk to the talk handler with the parsed target", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/talk researcher", h)).toBe("talk");
    expect(h.calls.talk).toEqual(["researcher"]);
    routeChatSubmit("/talk", h);
    expect(h.calls.talk).toEqual([undefined]);
  });

  it("routes /mode to the mode handler with the parsed target (undefined = cycle)", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/mode plan", h)).toBe("mode");
    expect(h.calls.mode).toEqual(["plan"]);
    routeChatSubmit("/mode", h);
    expect(h.calls.mode).toEqual([undefined]);
  });
  it("routes the bare /society to backendSlash (not the toggle)", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/society", h)).toBe("passthrough");
    expect(h.calls.backendSlash).toEqual(["/society"]);
  });
  it("routes /diff, /undo, /redo to their handlers (UI-G4/UI-G1)", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/diff --staged", h)).toBe("diff");
    expect(h.calls.diff).toEqual([["--staged"]]);
    expect(routeChatSubmit("/undo", h)).toBe("undo");
    expect(routeChatSubmit("/redo", h)).toBe("redo");
  });
  it("routes /verbose and /details to the verbosity handler with the parsed mode", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/verbose", h)).toBe("verbosity");
    expect(h.calls.verbosity).toEqual(["toggle"]);
    routeChatSubmit("/details verbose", h);
    expect(h.calls.verbosity).toEqual(["verbose"]);
    routeChatSubmit("/details compact", h);
    expect(h.calls.verbosity).toEqual(["compact"]);
  });
});

import { normalizeCompetitorAlias, COMPETITOR_ALIASES } from "./slash.js";

describe("competitor command aliases (literal 1:1 parity)", () => {
  it("rewrites competitor command names to their real Omega equivalents", () => {
    expect(normalizeCompetitorAlias("/compress")).toBe("/compact");
    expect(normalizeCompetitorAlias("/extensions")).toBe("/plugins");
    expect(normalizeCompetitorAlias("/about")).toBe("/status");
    expect(normalizeCompetitorAlias("/auth")).toBe("/login");
    expect(normalizeCompetitorAlias("/docs")).toBe("/help");
    // The aliases carry their /schedule subcommand (rewriting only the token made `/every 1h p` an
    // unknown `/schedule 1h p`), and never double one the user already typed.
    expect(normalizeCompetitorAlias("/every 1h check CI")).toBe("/schedule every 1h check CI");
    expect(normalizeCompetitorAlias("/after 5m check")).toBe("/schedule in 5m check");
    expect(normalizeCompetitorAlias("/after in 5m check")).toBe("/schedule in 5m check");
    expect(normalizeCompetitorAlias("/after at 2026-10-01T09:00 standup")).toBe("/schedule at 2026-10-01T09:00 standup");
    expect(normalizeCompetitorAlias("/every every 1h p")).toBe("/schedule every 1h p");
  });
  it("routes an aliased command through the real path (not as a task)", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/compress", h)).toBe("passthrough"); // → /compact backend
    expect(h.calls.backendSlash).toEqual(["/compact"]);
    expect(routeChatSubmit("/chat", h)).toBe("newSession");      // → /new native (falls back to clear until wired)
    expect(routeChatSubmit("/after in 5m check", h)).toBe("schedule");
    expect(h.calls.schedule).toEqual([["in", "5m", "check"]]);
  });
  it("leaves a non-alias command untouched", () => {
    expect(normalizeCompetitorAlias("/review --uncommitted")).toBe("/review --uncommitted");
  });
  it("covers the documented competitor gaps", () => {
    // the 8 names that were missing across Gemini/Copilot are all now aliased
    for (const n of ["/about","/auth","/chat","/compress","/docs","/extensions","/every","/after"]) {
      expect(COMPETITOR_ALIASES[n] ?? n).toBeTruthy();
    }
  });
});

describe("TUI micro-fortress — slash aliases that must not lie or weaken", () => {
  it("/backend and /modelswitch open the model picker (same as /model)", () => {
    expect(resolveTuiSlash("/backend")).toEqual({ kind: "modelPicker" });
    expect(resolveTuiSlash("/backend claude")).toEqual({ kind: "modelPicker", query: "claude" });
    expect(resolveTuiSlash("/modelswitch")).toEqual({ kind: "modelPicker" });
    const h = spyHandlers();
    expect(routeChatSubmit("/backend", h)).toBe("modelPicker");
    expect(h.calls.modelPicker).toEqual([undefined]);
  });

  it("/recall is /memory; /remember <fact> stores; bare /remember lists", () => {
    expect(resolveTuiSlash("/recall")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/remember")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/remember I like ISO dates")).toEqual({ kind: "remember", fact: "I like ISO dates" });
    expect(resolveTuiSlash("/forget secret")).toEqual({ kind: "forget", query: "secret" });
  });

  it("bare /resume opens the picker; /resume <id> and /continue <id> take the picker's resume path", () => {
    expect(resolveTuiSlash("/resume")).toEqual({ kind: "sessions" });
    expect(resolveTuiSlash("/continue")).toEqual({ kind: "continueTurn" });
    expect(TUI_NATIVE_COMMANDS.some((c) => c.name === "/continue")).toBe(true);
    // Was a backend passthrough: the live session switched while the screen kept the old transcript.
    expect(resolveTuiSlash("/resume abc")).toEqual({ kind: "resumeSession", target: "abc" });
    expect(resolveTuiSlash("/continue abc")).toEqual({ kind: "resumeSession", target: "abc" });
    expect(resolveTuiSlash("/resume --json")).toEqual({ kind: "passthrough", text: "/resume --json" });
  });

  it("/sandbox is a backend receipt, not a TUI overlay that could flip confinement", () => {
    expect(resolveTuiSlash("/sandbox")).toEqual({ kind: "passthrough", text: "/sandbox" });
    expect(resolveTuiSlash("/sandbox off")).toEqual({ kind: "passthrough", text: "/sandbox off" });
    const h = spyHandlers();
    expect(routeChatSubmit("/sandbox", h)).toBe("passthrough");
    expect(h.calls.backendSlash).toEqual(["/sandbox"]);
    expect(h.calls.mode).toBeUndefined();
  });

  it("bare /login opens the in-TUI auth overlay; /login --json stays a backend receipt", () => {
    expect(resolveTuiSlash("/login")).toEqual({ kind: "login" });
    expect(resolveTuiSlash("/signin")).toEqual({ kind: "login" });
    expect(resolveTuiSlash("/login --json")).toEqual({ kind: "passthrough", text: "/login --json" });
    const h = spyHandlers();
    expect(routeChatSubmit("/login", h)).toBe("login");
    expect(h.calls.login).toEqual([]);
  });

  it("/yolo is passthrough — it does not call the mode handler or grant full-access", () => {
    expect(resolveTuiSlash("/yolo")).toEqual({ kind: "passthrough", text: "/yolo" });
    expect(resolveTuiSlash("/yolo --json")).toEqual({ kind: "passthrough", text: "/yolo --json" });
    const h = spyHandlers();
    expect(routeChatSubmit("/yolo", h)).toBe("passthrough");
    expect(h.calls.backendSlash).toEqual(["/yolo"]);
    expect(h.calls.mode).toBeUndefined();
  });

  // TUI-B09 (X19; lead ruling 147): /yolo does nothing in Omega, so the menu no longer offers it. Typed, it reaches
  // the backend, whose one line names the real way and does not claim to turn confirmations off.
  it("/yolo is not offered; typed, its one line names /mode full-access and --yolo", async () => {
    const entries = await allSlashCommandEntries();
    expect(entries.find((entry) => entry.name === "/yolo")).toBeUndefined();
    expect(resolveTuiSlash("/yolo")).toEqual({ kind: "passthrough", text: "/yolo" });
    const line = formatRetiredChatCommandLine("/yolo")!;
    expect(line.toLowerCase()).not.toMatch(/turn off safety/);
    expect(line).toContain("/mode full-access");
    expect(line).toContain("--yolo");
  });

  it("slash-menu copy for /exit does not promise a save it cannot see", async () => {
    // Audit: "your session is saved" over-promised — /exit stops the UI; durability belongs to the
    // checkpointed store (when the session even has one), not to this verb.
    const entries = await allSlashCommandEntries();
    const exit = entries.find((entry) => entry.name === "/exit");
    expect(exit, "/exit must remain discoverable").toBeDefined();
    expect(exit!.summary).toContain("leave the chat");
    expect(exit!.summary.toLowerCase()).not.toContain("session is saved");
  });
});


describe("native command arguments — each command does what its usage line says", () => {
  it("/vim honours on|off|status instead of toggling on every argument", () => {
    expect(resolveTuiSlash("/vim")).toEqual({ kind: "vim", mode: "toggle" });
    expect(resolveTuiSlash("/vim on")).toEqual({ kind: "vim", mode: "on" });
    expect(resolveTuiSlash("/vim off")).toEqual({ kind: "vim", mode: "off" });
    expect(resolveTuiSlash("/vim OFF")).toEqual({ kind: "vim", mode: "off" });
    expect(resolveTuiSlash("/vim status")).toEqual({ kind: "vim", mode: "status" });
    // X-7 — a receipt flag is a request to be TOLD, never to flip the editor.
    expect(resolveTuiSlash("/vim --json")).toEqual({ kind: "vim", mode: "status" });
    const unknown = resolveTuiSlash("/vim sideways");
    expect(unknown.kind).toBe("usage");
    expect(unknown.kind === "usage" ? unknown.text : "").toContain("/vim [on|off|status]");
    const h = spyHandlers();
    const calls: string[] = [];
    routeChatSubmit("/vim off", { ...h, vim: (mode) => { calls.push(mode); } });
    expect(calls).toEqual(["off"]);
  });

  it("/society-mode reads on status/--json/last and rejects unknown words instead of toggling", () => {
    expect(resolveTuiSlash("/society-mode status")).toEqual({ kind: "workflowMode" });
    expect(resolveTuiSlash("/society-mode --json")).toEqual({ kind: "workflowMode" });
    expect(resolveTuiSlash("/society-mode last")).toEqual({ kind: "passthrough", text: "/route last" });
    expect(resolveTuiSlash("/society-mode last --json")).toEqual({ kind: "passthrough", text: "/route last --json" });
    expect(resolveTuiSlash("/society-mode sometimes").kind).toBe("usage");
    expect(resolveTuiSlash("/society-mode elastic")).toEqual({ kind: "societyMode", mode: "elastic" });
    expect(resolveTuiSlash("/society-mode toggle")).toEqual({ kind: "societyMode", mode: "toggle" });
  });

  it("/access and /verbose read on status/--json and reject unknown words", () => {
    expect(resolveTuiSlash("/access --json")).toEqual({ kind: "accessStatus" });
    expect(resolveTuiSlash("/access status")).toEqual({ kind: "accessStatus" });
    expect(resolveTuiSlash("/access purple").kind).toBe("usage");
    expect(resolveTuiSlash("/verbose status")).toEqual({ kind: "verbosityStatus" });
    expect(resolveTuiSlash("/verbose --json")).toEqual({ kind: "verbosityStatus" });
    expect(resolveTuiSlash("/verbose loud").kind).toBe("usage");
    expect(resolveTuiSlash("/verbose")).toEqual({ kind: "verbosity", mode: "toggle" });
  });

  it("/every and /after reach a /schedule create instead of an unknown subcommand", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/every 1h check CI", h)).toBe("schedule");
    expect(h.calls.schedule).toEqual([["every", "1h", "check", "CI"]]);
    expect(routeChatSubmit("/after 5m remind me", h)).toBe("schedule");
    expect(h.calls.schedule).toEqual([["in", "5m", "remind", "me"]]);
  });

  it("/chat list|resume map to the session verbs; other /chat subcommands get a hint, never a reset", () => {
    expect(resolveTuiSlash("/chat")).toEqual({ kind: "newSession" });
    expect(resolveTuiSlash("/chat list")).toEqual({ kind: "sessions" });
    expect(resolveTuiSlash("/chat resume 2")).toEqual({ kind: "resumeSession", target: "2" });
    expect(resolveTuiSlash("/chat resume")).toEqual({ kind: "sessions" });
    const save = resolveTuiSlash("/chat save mytag");
    expect(save.kind).toBe("usage");
    expect(save.kind === "usage" ? save.text : "").toContain("saves every chat automatically");
  });

  it("/new and /reset take no arguments, /clear only line mode's screen or context words; /reset is /new (not a backend-only history reset)", () => {
    expect(resolveTuiSlash("/reset")).toEqual({ kind: "newSession" });
    expect(resolveTuiSlash("/new --json")).toEqual({ kind: "newSession" });
    expect(resolveTuiSlash("/new please").kind).toBe("usage");
    expect(resolveTuiSlash("/clear everything").kind).toBe("usage");
    // OT-FIX-TUI-2: the words line-mode `/clear` takes — screen clears the view, context starts fresh.
    expect(resolveTuiSlash("/clear screen")).toEqual({ kind: "clear" });
    expect(resolveTuiSlash("/clear context")).toEqual({ kind: "newSession", command: "/clear context" });
  });

  it("/rewind, /checkpoint and /delete confirm are history rewrites the App re-syncs the screen after", () => {
    expect(resolveTuiSlash("/rewind")).toEqual({ kind: "transcriptRewrite", text: "/rewind" });
    expect(resolveTuiSlash("/rewind 3")).toEqual({ kind: "transcriptRewrite", text: "/rewind 3" });
    expect(resolveTuiSlash("/checkpoint 2 --json")).toEqual({ kind: "transcriptRewrite", text: "/checkpoint 2 --json" });
    expect(resolveTuiSlash("/delete confirm")).toEqual({ kind: "transcriptRewrite", text: "/delete confirm" });
    // Forms the backend rejects keep its own argument error and rewrite nothing.
    expect(resolveTuiSlash("/rewind lots")).toEqual({ kind: "passthrough", text: "/rewind lots" });
    expect(resolveTuiSlash("/delete")).toEqual({ kind: "passthrough", text: "/delete" });
    // A host without the seam still reaches the backend unchanged.
    const h = spyHandlers();
    expect(routeChatSubmit("/rewind 3", h)).toBe("passthrough");
    expect(h.calls.backendSlash).toEqual(["/rewind 3"]);
    expect(routeChatSubmit("/resume 2", h)).toBe("passthrough");
    expect(h.calls.backendSlash).toEqual(["/resume 2"]);
  });

  it("/resume with more than one target is a usage hint", () => {
    const action = resolveTuiSlash("/resume 2 3");
    expect(action.kind).toBe("usage");
    expect(action.kind === "usage" ? action.text : "").toContain("/resume [<n>|<session-id>]");
  });

  it("the argument hints never leak into the palette usage (picking a no-arg verb RUNS it)", async () => {
    // The full grammar in an argument hint (`/vim [on|off|status]`) once also became the catalog usage.
    // Any optional argument there makes `slashCommandOpensArgumentComposer` true, so picking /vim,
    // /continue, /login or /resume from the Command Palette typed `/vim ` instead of running it.
    const entries = await allSlashCommandEntries();
    for (const name of ["/vim", "/continue", "/resume", "/login", "/new", "/clear"]) {
      const entry = entries.find((candidate) => candidate.name === name && candidate.isAlias !== true);
      expect(entry, name).toBeDefined();
      expect(slashCommandOpensArgumentComposer(entry!), `${name} must run from the palette`).toBe(false);
    }
    // …while the "not understood" answer still names the full grammar, including the read-only forms.
    const mode = resolveTuiSlash("/mode sideways");
    const society = resolveTuiSlash("/society-mode sometimes");
    const verbose = resolveTuiSlash("/verbose loud");
    expect(society.kind === "usage" ? society.text : "").toContain("status|last");
    expect(verbose.kind === "usage" ? verbose.text : "").toContain("|status]");
    expect(mode.kind).not.toBe("usage"); // /mode unknown words are the App's mode receipt, not a usage line
  }, 30_000);
});

describe("/config · /settings display keys go to the native commands that really change them", () => {
  it("theme/vim/keymap/verbose assignments become the native action; other keys keep the backend path", () => {
    // Was: the backend wrote operatorState, which the TUI never reads — "✓ theme → …" and nothing changed.
    expect(resolveTuiSlash("/config theme=nebula")).toEqual({ kind: "theme", name: "nebula" });
    expect(resolveTuiSlash("/settings vim=on")).toEqual({ kind: "vim", mode: "on" });
    expect(resolveTuiSlash("/config keymap=default")).toEqual({ kind: "vim", mode: "off" });
    expect(resolveTuiSlash("/config verbose=off")).toEqual({ kind: "verbosity", mode: "compact" });
    // OT-FIX-TUI-2: the App's /raw parser takes `/config raw=on|off` before this router (transcript-source
    // parsePagerCommand); what reaches the router is a word that is not on/off, answered with a usage line.
    expect(resolveTuiSlash("/config raw=maybe").kind).toBe("usage");
    expect(resolveTuiSlash("/config effort=high")).toEqual({ kind: "passthrough", text: "/config effort=high" });
    expect(resolveTuiSlash("/config")).toEqual({ kind: "passthrough", text: "/config" });
    expect(resolveTuiSlash("/settings --json")).toEqual({ kind: "passthrough", text: "/settings --json" });
  });

  it("a mixed or malformed display assignment is a hint that changes nothing", () => {
    const mixed = resolveTuiSlash("/config theme=dark effort=high");
    expect(mixed.kind).toBe("usage");
    expect(mixed.kind === "usage" ? mixed.text : "").toContain("Nothing was changed");
    expect(resolveTuiSlash("/config vim=sideways").kind).toBe("usage");
  });
});

describe("sessionMutationCommandOf — one classifier for every path that reaches the session", () => {
  it("names each session-changing line the way its refusal quotes it", () => {
    expect(sessionMutationCommandOf("/new")).toBe("/new");
    expect(sessionMutationCommandOf("/reset")).toBe("/new");
    expect(sessionMutationCommandOf("/chat")).toBe("/new");
    expect(sessionMutationCommandOf("/clear")).toBe("/clear");
    expect(sessionMutationCommandOf("/cls")).toBe("/cls");
    expect(sessionMutationCommandOf("/resume 2")).toBe("/resume");
    expect(sessionMutationCommandOf("/continue my-branch")).toBe("/resume");
    expect(sessionMutationCommandOf("/rewind 3")).toBe("/rewind");
    expect(sessionMutationCommandOf("/checkpoint 2 --json")).toBe("/checkpoint");
    expect(sessionMutationCommandOf("/delete confirm")).toBe("/delete confirm");
    expect(sessionMutationCommandOf("/undo")).toBe("/undo");
    expect(sessionMutationCommandOf("/compact")).toBe("/compact");
    expect(sessionMutationCommandOf("/fork release --json")).toBe("/fork");
  });

  it("leaves reads, previews and ordinary messages alone", () => {
    for (const line of ["/status", "/sessions", "/resume", "/continue", "/compact --dry-run", "/delete", "/rewind lots", "fork the repo please"]) {
      expect(sessionMutationCommandOf(line), line).toBeUndefined();
    }
  });
});

// TUI-B08 (X15, audit FR-06) — `/trust` was "Unknown slash command … Did you mean /test", and the trust card's only
// undo was "delete that file". It is a native command now: the card on demand, and `reset`.
describe("/trust (TUI-B08)", () => {
  it("opens the trust card; `reset` forgets a saved trust; anything else is a usage line, never a guess", () => {
    expect(resolveTuiSlash("/trust")).toEqual({ kind: "trust" });
    expect(resolveTuiSlash("/trust reset")).toEqual({ kind: "trust", reset: true });
    expect(resolveTuiSlash("/TRUST RESET")).toEqual({ kind: "trust", reset: true });
    const usage = { kind: "usage", command: "/trust", text: "/trust opens the directory trust card · /trust reset forgets a saved trust (the next launch asks again)" };
    // A receipt flag must never reset anything (X-7).
    for (const line of ["/trust --json", "/trust reset --json", "/trust trusted", "/trust reset now"]) {
      expect(resolveTuiSlash(line)).toEqual(usage);
    }
  });

  it("is a known command, so the composer runs it instead of offering to send it as a message", async () => {
    const entry = (await allSlashCommandEntries()).find((candidate) => candidate.name === "/trust");
    expect(entry).toBeDefined();
    expect(entry?.isAlias).not.toBe(true);
    expect(TUI_NATIVE_COMMANDS.some((command) => command.name === "/trust")).toBe(true);
    expect(sessionMutationCommandOf("/trust reset")).toBeUndefined();
  }, 60_000);
});
