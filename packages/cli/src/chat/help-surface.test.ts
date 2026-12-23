import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatSlashRegistry, type ChatSlashPaletteEntry } from "../chat-slash-registry.js";
import { CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS, displayChatCommandForHuman } from "./command-center.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { createHelpSlashCommand, createQuickstartSlashCommand } from "./help-surface.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

const palette: ChatSlashPaletteEntry[] = [
  {
    name: "/help",
    aliases: ["/commands"],
    summary: "show command help",
    acceptsArgs: true,
    source: "builtin"
  },
  {
    name: "/run",
    aliases: [],
    summary: "run a governed shell command",
    acceptsArgs: true,
    source: "builtin"
  }
];

const releaseV1OrganCommands = [
  "/memory --json",
  "/capabilities --json",
  "/tools --json",
  "/mcp list --json",
  "/realtime --json",
  "/society --json",
  "/tasks --json",
  "/permissions --json",
  "/components --json",
  "/framework --json",
  "/health --json"
] as const;

const firstRunSetupDisplayCommands = CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS.map(displayChatCommandForHuman);
const firstRunSetupLine = `First-run setup: ${firstRunSetupDisplayCommands.join(" -> ")}`;
const manualHandoffDisplayCommands = CHAT_MANUAL_HANDOFF_COMMANDS.map(displayChatCommandForHuman);
const manualHandoffLine = `Manual handoff: ${manualHandoffDisplayCommands.join(" -> ")}`;
const releaseV1HelpNextCommands = [
  ...CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS,
  "/now --json",
  "/activity --json",
  "/queue --json",
  "/memory --json",
  "/capabilities --json",
  "/tools --json",
  "/mcp list --json",
  "/realtime --json",
  "/society --json",
  "/tasks --json",
  "/permissions --json",
  "/copy-context --json",
  "/readiness --json",
  "/release checklist --json",
  "/actions --json"
] as const;
const releaseV1HelpNextLine = `Next: ${releaseV1HelpNextCommands.map(displayChatCommandForHuman).join("  |  ")}`;
const releaseV1QuickstartNextCommands = CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS;

function helpSurface(input: { readonly json?: boolean; readonly workflowReceipt?: ChatWorkflowTurnReceipt } = {}) {
  const out = capture();
  const registry = new ChatSlashRegistry<void>().register(createHelpSlashCommand<void>({
    io: { stdout: out.stdout },
    json: input.json ?? false,
    getPalette: () => palette,
    ...(input.workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => input.workflowReceipt } : {})
  }));
  return { out, registry };
}

function quickstartSurface(input: { readonly json?: boolean; readonly workflowReceipt?: ChatWorkflowTurnReceipt } = {}) {
  const out = capture();
  const registry = new ChatSlashRegistry<void>().register(createQuickstartSlashCommand<void>({
    io: { stdout: out.stdout },
    json: input.json ?? false,
    ...(input.workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => input.workflowReceipt } : {})
  }));
  return { out, registry };
}

function parseJsonOutput(out: { readonly text: () => string }): unknown {
  const line = out.text().split("\n").find((item) => item.trim().length > 0);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("help chat surface", () => {
  it("a healthy session that also offers /retry-start is NOT treated as startup-blocked (OMEGA-QA-048)", async () => {
    // `/retry-start` is registered everywhere now, so its presence alone must not flip /help to the
    // pre-setup card. Before this guard, every normal session rendered "Setup isn't finished yet".
    const out = capture();
    const healthyPalette: ChatSlashPaletteEntry[] = [
      ...palette,
      { name: "/model", aliases: [], summary: "choose a model", acceptsArgs: true, source: "builtin" },
      { name: "/new", aliases: ["/reset"], summary: "start a fresh chat", acceptsArgs: false, source: "builtin" },
      { name: "/retry-start", aliases: ["/restart-chat"], summary: "retry startup", acceptsArgs: true, source: "builtin" }
    ];
    const registry = new ChatSlashRegistry<void>().register(createHelpSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getPalette: () => healthyPalette
    }));
    expect(await registry.dispatch("/help", undefined)).toBe(true);
    const text = out.text();
    expect(text).not.toContain("Setup isn't finished yet");
    expect(text).toContain("Just type what you want. Commands are optional shortcuts.");
  });

  it("never promises post-setup commands while startup is blocked (remediation-shell palette)", async () => {
    const out = capture();
    const blockedPalette: ChatSlashPaletteEntry[] = [
      ...palette,
      { name: "/retry-start", aliases: ["/restart-chat"], summary: "retry startup", acceptsArgs: true, source: "builtin" }
    ];
    const registry = new ChatSlashRegistry<void>().register(createHelpSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getPalette: () => blockedPalette
    }));
    expect(await registry.dispatch("/help", undefined)).toBe(true);
    const text = out.text();
    // One action first: finish setup, then come back with /retry-start.
    expect(text).toContain("Setup isn't finished yet");
    expect(text).toContain("omega setup");
    expect(text).toContain("/retry-start");
    // The normal core tier is NOT advertised — those commands don't dispatch before setup completes.
    expect(text).not.toContain("/new");
    expect(text).not.toContain("/resume");
    expect(text).not.toContain("/model");
    expect(text).not.toContain("/add");
    expect(text.split("\n").length).toBeLessThanOrEqual(18);
  });

  it("renders one-screen plain-language help by default, with the release runbook one level away", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const home = helpSurface();
    expect(await home.registry.dispatch("/help --home", undefined)).toBe(true);
    const homeText = home.out.text();
    expect(homeText).toContain("Omega — chat that can read files, run code, and work in the background.");
    expect(homeText).toContain("Just type what you want. Commands are optional shortcuts.");
    expect(homeText).toContain("/new");
    expect(homeText).toContain("/resume");
    expect(homeText).toContain("/model");
    expect(homeText).toContain("/login");
    expect(homeText).toContain("/tour");
    expect(homeText).toContain("/add <path>");
    expect(homeText).toContain("/stop");
    expect(homeText).toContain("More: /help all shows every command · /help <word> searches");
    // ≤ ~22 lines and no release-engineering vocabulary on the default surface.
    expect(homeText.split("\n").length).toBeLessThanOrEqual(24);
    expect(homeText).not.toContain("Release v1 path");
    expect(homeText).not.toContain("Component Audit:");
    expect(homeText).not.toMatch(/receipt|dogfood|posture/i);

    const release = helpSurface();
    expect(await release.registry.dispatch("/help release", undefined)).toBe(true);
    expect(release.out.text()).toContain("Omega release runbook (operators):");
    expect(release.out.text()).toContain("First-Run Setup:");
    expect(release.out.text()).toContain("Release Readiness:");
    expect(release.out.text()).toContain("/release checklist");
    expect(release.out.text()).toContain(releaseV1HelpNextLine);
    for (const command of CHAT_FRAMEWORK_ORGAN_COMMANDS.map(displayChatCommandForHuman)) {
      expect(release.out.text()).toContain(command);
    }
    // The effect legend renders the SHARED display labels (command-discovery-metadata.ts), not stale copies.
    expect(release.out.text()).toContain("asks the AI: Starts a model turn");
    expect(release.out.text()).toContain("instant — nothing sent to the AI: No model turn");

    const releaseFlag = helpSurface();
    expect(await releaseFlag.registry.dispatch("/help --release", undefined)).toBe(true);
    expect(releaseFlag.out.text()).toContain("Omega release runbook (operators):");

    const bare = helpSurface();
    expect(await bare.registry.dispatch("?", undefined)).toBe(true);
    expect(bare.out.text()).toContain("Just type what you want. Commands are optional shortcuts.");
    expect(bare.out.text()).not.toContain("Commands:");

    const alias = helpSurface();
    expect(await alias.registry.dispatch("/?", undefined)).toBe(true);
    expect(alias.out.text()).toContain("Just type what you want. Commands are optional shortcuts.");
    expect(alias.out.text()).not.toContain("Commands:");

    const commandsDefault = helpSurface();
    expect(await commandsDefault.registry.dispatch("/commands", undefined)).toBe(true);
    expect(commandsDefault.out.text()).toContain("Just type what you want. Commands are optional shortcuts.");
    expect(commandsDefault.out.text()).toContain("/help all");
    expect(commandsDefault.out.text()).not.toContain("Commands:");
    expect(commandsDefault.out.text()).not.toContain("/desktop");

    const commandsAll = helpSurface();
    expect(await commandsAll.registry.dispatch("/commands --all", undefined)).toBe(true);
    expect(commandsAll.out.text()).toContain("Commands:");
    // TUI-B09 (X19, FR-10): the full list names commands that work, once each; no release-proof lines and no
    // retired name such as /desktop (typed, it answers one line).
    expect(commandsAll.out.text()).toContain("    /model ");
    expect(commandsAll.out.text()).not.toContain("Release proof:");
    expect(commandsAll.out.text()).not.toContain("/desktop");

    // `/help all` is the layered escape hatch to the same full catalog.
    const helpAll = helpSurface();
    expect(await helpAll.registry.dispatch("/help all", undefined)).toBe(true);
    expect(helpAll.out.text()).toContain("Commands:");
    expect(helpAll.out.text()).toBe(commandsAll.out.text());

    const json = helpSurface();
    expect(await json.registry.dispatch("/commands home --json", undefined)).toBe(true);
    expect(parseJsonOutput(json.out)).toEqual({
      home: expect.objectContaining({
        protocol: "omega-chat-command-home/v0",
        modelTurn: false,
        releaseV1Priority: ["first-run setup", "live status", "component audit", "manual handoff", "release readiness", "actions"],
        guideLoop: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json"],
        next: releaseV1HelpNextCommands,
        safety: expect.objectContaining({
          commandOnly: true,
          receiptOnly: true,
          backendHeavyHiddenByDefault: true,
          runsCommands: false,
          modelTurn: false
        }),
        sections: expect.arrayContaining([
          expect.objectContaining({
            title: "First-Run Setup",
            commands: expect.arrayContaining([
              expect.objectContaining({ name: "/home", displayCommand: "/home" }),
              expect.objectContaining({ name: "/instructions", displayCommand: "/instructions --json" }),
              expect.objectContaining({ name: "/setup", displayCommand: "/onboarding --json", effectLabel: "instant — nothing sent to the AI" }),
              expect.objectContaining({ name: "/setup", displayCommand: "/setup wizard" }),
              expect.objectContaining({ name: "/setup", displayCommand: "/setup verify --json" })
            ])
          }),
          expect.objectContaining({
            title: "Live Status",
            commands: expect.arrayContaining([
              expect.objectContaining({ name: "/now", displayCommand: "/now --json" }),
              expect.objectContaining({ name: "/activity", displayCommand: "/activity --json" }),
              expect.objectContaining({ name: "/queue", displayCommand: "/queue --json" }),
              expect.objectContaining({ name: "/status", displayCommand: "/status --json" }),
              expect.objectContaining({ name: "/terminal-setup", displayCommand: "/terminal-setup --json" })
            ])
          }),
          expect.objectContaining({
            title: "Component Audit",
            commands: releaseV1OrganCommands.map((command) =>
              expect.objectContaining({
                name: command.split(/\s+/, 1)[0],
                displayCommand: command
              })
            )
          }),
          expect.objectContaining({
            title: "Manual Handoff",
            commands: expect.arrayContaining([
              expect.objectContaining({ name: "/copy-context", displayCommand: "/copy-context --json" }),
              expect.objectContaining({ name: "/handoff", displayCommand: "/handoff --json" })
            ])
          }),
          expect.objectContaining({
            title: "Release Readiness",
            commands: expect.arrayContaining([
              expect.objectContaining({ name: "/release", displayCommand: "/release checklist --json" }),
              expect.objectContaining({ name: "/readiness", displayCommand: "/readiness --json" }),
              expect.objectContaining({ name: "/release", displayCommand: "/release package --json" })
            ])
          }),
          expect.objectContaining({
            title: "Actions",
            commands: expect.arrayContaining([
              expect.objectContaining({ name: "/actions", displayCommand: "/actions --json" }),
              expect.objectContaining({ name: "/context", displayCommand: "/context next --json" }),
              expect.objectContaining({ name: "/test", displayCommand: "/test [command]" }),
              expect.objectContaining({ name: "/diff", displayCommand: "/diff --json" })
            ])
          })
        ])
      })
    });
  });

  it("renders the quickstart through --guide and advertises the flag in JSON errors", async () => {
    const guide = helpSurface();
    expect(await guide.registry.dispatch("/help --guide", undefined)).toBe(true);
    expect(guide.out.text()).toContain("Omega chat quickstart:");
    // OT-FIX-TUI-1-d: the M-1 guide's release queue is a maintainer section, printed for OMEGA_MAINTAINER=1 only.
    expect(guide.out.text()).not.toContain("queue: /readiness --json -> readiness.acceptanceRun.commandQueue");
    vi.stubEnv("OMEGA_MAINTAINER", "1");
    const maintainerGuide = helpSurface();
    expect(await maintainerGuide.registry.dispatch("/help --guide", undefined)).toBe(true);
    expect(maintainerGuide.out.text()).toContain("queue: /readiness --json -> readiness.acceptanceRun.commandQueue");

    const invalid = helpSurface();
    expect(await invalid.registry.dispatch("/help --unknown --json", undefined)).toBe(true);
    expect(parseJsonOutput(invalid.out)).toEqual({
      commandError: expect.objectContaining({
        valid: expect.arrayContaining(["--guide", "--cheatsheet", "--quickstart"])
      })
    });
  });

  it("rejects unknown JSON flags before rendering the command palette", async () => {
    const surface = helpSurface();

    expect(await surface.registry.dispatch("/commands --effect --bogus --json", undefined)).toBe(true);

    expect(parseJsonOutput(surface.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/commands --effect --bogus --json",
        token: "/commands",
        reason: "unexpected-arguments",
        args: "--effect --bogus --json",
        flag: "--bogus",
        valid: expect.arrayContaining(["--category <category>", "--effect <turn-effect>"])
      })
    });
    expect(surface.out.text()).not.toContain("\"commands\"");
  });

  it("rejects unknown flags in human and global JSON modes while preserving free-text query search", async () => {
    const human = helpSurface();
    expect(await human.registry.dispatch("/? --bogus", undefined)).toBe(true);
    expect(human.out.text()).toContain("Command not run: /? received an unknown option.");
    expect(human.out.text()).toContain("Unknown option: --bogus");

    const json = helpSurface({ json: true });
    expect(await json.registry.dispatch("/help --bogus", undefined)).toBe(true);
    expect(parseJsonOutput(json.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/help --bogus",
        token: "/help",
        reason: "unexpected-arguments",
        args: "--bogus"
      })
    });

    const query = helpSurface();
    expect(await query.registry.dispatch("/help governed shell", undefined)).toBe(true);
    expect(query.out.text()).toContain("Commands matching \"governed shell\":");
    expect(query.out.text()).toContain("/run");
  });

  it("renders a command's own usage even when its description names the command (GATE-CT-015)", async () => {
    // `/browser`'s palette summary carries the command name inside a parenthetical
    // ("… (Chromium — /browser says headless or visible)"), which the `— /cmd …` usage convention
    // used to lift verbatim: `usage  /browser says headless or visible)` and the same fragment on
    // `try`, both closing a paren they never opened. The help card must show how to TYPE the
    // command, not a slice of its own sentence.
    const browserPalette: ChatSlashPaletteEntry[] = [
      ...palette,
      // Mirrors the live registration in browser-surface.ts (acceptsArgs: true).
      { name: "/browser", aliases: [], summary: "show the governed browser tools", acceptsArgs: true, source: "builtin" }
    ];
    const out = capture();
    const registry = new ChatSlashRegistry<void>().register(createHelpSlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getPalette: () => browserPalette
    }));

    expect(await registry.dispatch("/help browser", undefined)).toBe(true);
    const text = out.text();
    expect(text).toContain("usage  /browser [args]");
    expect(text).toContain("try    /browser [args]");
    // The regression, precisely: the description's tail must never become the typed form.
    expect(text).not.toContain("usage  /browser says headless or visible)");
    expect(text).not.toContain("try    /browser says headless or visible)");
    // The summary line itself is untouched — it still names the command, which is the point.
    expect(text).toContain("/browser — show the governed browser tools the agent can drive");
  });

  it("renders actionable command details through /help and /commands JSON", async () => {
    const human = helpSurface();
    expect(await human.registry.dispatch("/help /run", undefined)).toBe(true);
    expect(human.out.text()).toContain("/run — ");
    expect(human.out.text()).toContain("usage  /run <command>");
    expect(human.out.text()).toContain("try    /run git status --short");
    expect(human.out.text()).toContain("next   /permissions queue --json");
    expect(human.out.text()).toContain("instant — nothing sent to the AI");

    const json = helpSurface();
    expect(await json.registry.dispatch("/commands /run --json", undefined)).toBe(true);
    expect(parseJsonOutput(json.out)).toEqual({
      commands: expect.objectContaining({
        rows: [
          expect.objectContaining({
            name: "/run",
            examples: expect.arrayContaining(["/run git status --short"]),
            safeNext: expect.arrayContaining(["/diff --json"]),
            nextSteps: expect.arrayContaining(["Use for one governed shell command when you need visible terminal evidence."]),
            safety: expect.arrayContaining(["Runs through the governed sandbox and approval policy."]),
            notes: expect.arrayContaining(["Pass --json at the start or end for a machine-readable receipt."])
          })
        ]
      })
    });

    const connect = helpSurface();
    expect(await connect.registry.dispatch("/commands /connect --json", undefined)).toBe(true);
    expect(parseJsonOutput(connect.out)).toEqual({
      commands: expect.objectContaining({
        rows: [
          expect.objectContaining({
            name: "/connect",
            safeNext: expect.arrayContaining(["/copy-context --json", "/handoff --json", "/notifications --json"]),
            nextSteps: expect.arrayContaining(["Backend app delivery setup stays hidden from default command discovery."]),
            notes: expect.arrayContaining(["Messaging receipts expose omega-chat-messaging-handoff-path/v0; live delivery remains external-setup-required."])
          })
        ]
      })
    });
  });

  it("renders compact quickstart by default and full first-release shortcuts explicitly", async () => {
    const quickstart = quickstartSurface();
    expect(await quickstart.registry.dispatch("/quickstart", undefined)).toBe(true);
    expect(quickstart.out.text()).toContain("Omega chat quickstart:");
    expect(quickstart.out.text()).toContain("Type what you want in plain words — Omega does the work.");
    expect(quickstart.out.text()).toContain("/init         scan this project");
    expect(quickstart.out.text()).toContain("/getstarted   set up a model");
    expect(quickstart.out.text()).toContain("/help         see all commands");
    // The default card is compact: the release-engineering catalog stays behind --json / --full.
    expect(quickstart.out.text().split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(5);
    expect(quickstart.out.text()).not.toContain("First five minutes:");
    expect(quickstart.out.text()).not.toContain("Release Shortcuts: open the M-1 first releasable chat-layer release status aliases");

    const quickstartJson = quickstartSurface();
    expect(await quickstartJson.registry.dispatch("/quickstart --json", undefined)).toBe(true);
    expect(parseJsonOutput(quickstartJson.out)).toEqual({
      quickstart: expect.objectContaining({
        protocol: "omega-chat-quickstart/v1",
        modelTurn: false,
        priority: ["first-run setup", "live status", "component audit", "manual handoff", "release readiness", "actions"],
        displayPriority: ["first-run setup", "live status", "component audit", "manual handoff", "release readiness", "actions"],
        guideLoop: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json"],
        humanGuideLoop: ["/home", "/now", "/quickstart", "/commands", "/help <query>", "/actions"],
        launchpad: {
          start: ["/home", "/now --json"],
          newProject: ["/instructions --json", "/onboarding --json", "/setup verify --json"],
          stuckTerminal: ["/now --json", "/activity --json", "/queue --json"],
          shipPath: ["/components --json", "/copy-context --json", "/release checklist --json", "/actions --json"],
          backendBoundary: "manual-handoff-first"
        },
        next: releaseV1QuickstartNextCommands,
        deliveryBoundary: {
          defaultMessagingDelivery: "manual-paste",
          liveMessagingDelivery: "external-setup-required",
          backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup"
        },
        safety: expect.objectContaining({
          commandOnly: true,
          receiptOnly: true,
          runsCommands: false,
          modelTurn: false
        }),
        sections: [
          expect.objectContaining({
            title: "First-run setup",
            commands: CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS,
            displayCommands: firstRunSetupDisplayCommands
          }),
          expect.objectContaining({ title: "Live status", commands: ["/now --json", "/activity --json", "/queue --json", "/status --json", "/terminal-setup --json"] }),
          expect.objectContaining({ title: "Component audit", commands: releaseV1OrganCommands }),
          expect.objectContaining({ title: "Manual handoff", commands: CHAT_MANUAL_HANDOFF_COMMANDS }),
          expect.objectContaining({ title: "Release readiness", commands: ["/release checklist --json", "/readiness --json", "/release evidence --json", "/release package --json", "/dogfood --json"] }),
          expect.objectContaining({ title: "Start Work", commands: ["/ask <question>", "/code <task>", "/review [scope]", "/add <path>"] }),
          expect.objectContaining({ title: "Actions", commands: ["/actions --json", "/copy", "/last", "/now --json", "/context next --json", "/diff --json", "/test [command]", "/release checklist --json", "/handoff --json"] }),
          expect.objectContaining({ title: "Command help", commands: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json", "/commands --all"] })
        ]
      })
    });

    const commandsQuickstart = helpSurface();
    expect(await commandsQuickstart.registry.dispatch("/commands --quickstart --json", undefined)).toBe(true);
    expect(parseJsonOutput(commandsQuickstart.out)).toEqual(parseJsonOutput(quickstartJson.out));

    const full = quickstartSurface();
    expect(await full.registry.dispatch("/quickstart --full", undefined)).toBe(true);
    expect(full.out.text()).toContain("Start Here: move through the local command guide loop: home, quickstart, inventory, search, and after-turn actions");
    // OT-FIX-TUI-1-d: the release sections of the full guide print for OMEGA_MAINTAINER=1 only.
    expect(full.out.text()).not.toContain("Release Shortcuts:");
    vi.stubEnv("OMEGA_MAINTAINER", "1");
    const maintainerFull = quickstartSurface();
    expect(await maintainerFull.registry.dispatch("/quickstart --full", undefined)).toBe(true);
    expect(maintainerFull.out.text()).toContain("Release Shortcuts: open the M-1 first releasable chat-layer release status aliases for run, evidence, package, package-proof, package-evidence, and notes receipts");
    expect(maintainerFull.out.text()).toContain("/release  ->  /ship  ->  /m1-release  ->  /release-status");

    const cheatsheet = quickstartSurface({ json: true });
    expect(await cheatsheet.registry.dispatch("/cheatsheet --json", undefined)).toBe(true);
    expect(parseJsonOutput(cheatsheet.out)).toEqual({
      cheatsheet: expect.objectContaining({
        sections: expect.arrayContaining([
          expect.objectContaining({
            title: "Start Here",
            intent: "move through the local command guide loop: home, quickstart, inventory, search, and after-turn actions",
            commands: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json"]
          }),
          expect.objectContaining({
            title: "Current Readiness",
            intent: "read the local readiness strip, then jump to setup, context, work, release proof, or handoff",
            commands: ["/now --json", "/home", "/setup next --json", "/context next --json", "/workflows --json", "/release checklist --json", "/copy-context --json"]
          }),
          expect.objectContaining({
            title: "PM Priority",
            intent: "build and verify in order: first-run setup, live status, component audit, manual handoff, release readiness, then actions",
            commands: ["/instructions --json", "/components --json", "/activity --json", "/commands --json", "/release checklist --json"]
          }),
          expect.objectContaining({
            title: "Release Today",
            intent: "ship the terminal chat baseline without exposing backend-only promises",
            commands: ["/now --json", "/onboarding --json", "/components --json", "/activity --json", "/queue --json", "/actions --json", "/commands --json", "/release checklist --json", "/release run --json", "/release evidence --json", "/dogfood --json", "/copy-context --json", "/handoff --json"]
          }),
          expect.objectContaining({
            title: "Messaging Handoff",
            intent: "package context for manual paste, create durable handoff, then inspect channel and notification posture",
            commands: ["/home", "/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
          }),
          expect.objectContaining({
            title: "Local Components",
            intent: "inspect shipped local components, tools, MCP receipts, prompts, and permissions without a model turn",
            commands: [
              "/components --json",
              "/capabilities --json",
              "/tools --json",
              "/mcp list --json",
              "/resources --json",
              "/prompts registry --json",
              "/permissions --json"
            ]
          }),
          expect.objectContaining({
            title: "Release Shortcuts",
            intent: "open the M-1 first releasable chat-layer release status aliases for run, evidence, package, package-proof, package-evidence, and notes receipts",
            commands: ["/release", "/ship", "/m1-release", "/release-status"]
          })
        ])
      })
    });
  });

  it("threads latest workflow cockpit evidence through command discovery receipts and errors", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const receipt = helpWorkflowReceipt();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /help --home --json and /quickstart --json before claiming command discovery readiness.",
      blocker: "needs setup: next action Inspect /help --home --json and /quickstart --json before claiming command discovery readiness.",
      last: expect.objectContaining({ available: true })
    };
    const home = helpSurface({ workflowReceipt: receipt });

    expect(await home.registry.dispatch("/help --home --json", undefined)).toBe(true);

    expect(parseJsonOutput(home.out)).toEqual({
      home: expect.objectContaining({
        protocol: "omega-chat-command-home/v0",
        workflow: expect.objectContaining(expectedWorkflow),
        modelTurn: false
      })
    });

    const humanHome = helpSurface({ workflowReceipt: receipt });

    expect(await humanHome.registry.dispatch("/help --release", undefined)).toBe(true);

    expect(humanHome.out.text()).toContain("Workflow: needs setup: next action Inspect /help --home --json and /quickstart --json before claiming command discovery readiness.");

    const quickstart = quickstartSurface({ workflowReceipt: receipt });

    expect(await quickstart.registry.dispatch("/quickstart --json", undefined)).toBe(true);

    expect(parseJsonOutput(quickstart.out)).toEqual({
      quickstart: expect.objectContaining({
        protocol: "omega-chat-quickstart/v1",
        workflow: expect.objectContaining(expectedWorkflow),
        modelTurn: false
      })
    });

    const invalidHelp = helpSurface({ workflowReceipt: receipt });

    expect(await invalidHelp.registry.dispatch("/help --bogus --json", undefined)).toBe(true);

    expect(parseJsonOutput(invalidHelp.out)).toEqual({
      commandError: expect.objectContaining({
        token: "/help",
        reason: "unexpected-arguments",
        workflow: expect.objectContaining(expectedWorkflow)
      })
    });

    const invalidQuickstart = quickstartSurface({ workflowReceipt: receipt });

    expect(await invalidQuickstart.registry.dispatch("/quickstart --bogus --json", undefined)).toBe(true);

    expect(parseJsonOutput(invalidQuickstart.out)).toEqual({
      commandError: expect.objectContaining({
        token: "/quickstart",
        reason: "unexpected-arguments",
        workflow: expect.objectContaining(expectedWorkflow)
      })
    });
  });
});

function helpWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "command discovery integration work",
      signalCount: 3,
      signals: ["help", "quickstart", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-help",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /help --home --json and /quickstart --json before claiming command discovery readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}
