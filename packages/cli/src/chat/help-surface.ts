import {
  slashToken,
  type ChatSlashCommand,
  type ChatSlashPaletteEntry
} from "../chat-slash-registry.js";
import {
  renderCommandCheatsheet,
  renderCommandPalette,
  renderCommandQuickstart,
  resolveCommandCategory,
  resolveCommandTurnEffect,
  type ChatCommandPaletteRenderOptions,
  type ChatSurfaceCommand
} from "./command-palette.js";
import {
  CHAT_COMMAND_TURN_EFFECT_LABELS,
  CHAT_COMMAND_TURN_EFFECT_ORDER,
  CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS,
  type ChatCommandTurnEffect
} from "./command-discovery-metadata.js";
import { chatStyle, resolveChatColor } from "./theme.js";
import { chatMaintainerCommandsListed } from "./command-retirement.js";
import {
  CHAT_COMMAND_GUIDE_LOOP,
  CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS,
  displayChatCommandForHuman
} from "./command-center.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { renderReleaseV1Quickstart } from "./release-quickstart.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const HELP_COMMAND_TOKENS = new Set(["/help", "/commands", "/?", "?"]);
const RELEASE_V1_HELP_FLOW = CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS.join(" -> ");
const RELEASE_V1_HELP_NEXT_COMMANDS = [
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

type ChatFrameworkOrganCommand = typeof CHAT_FRAMEWORK_ORGAN_COMMANDS[number];

const RELEASE_V1_ORGAN_COMMANDS = [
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
] as const satisfies readonly ChatFrameworkOrganCommand[];

export interface ChatHelpSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getPalette: () => readonly ChatSlashPaletteEntry[];
  /**
   * The commands the calling surface runs itself (the full-screen TUI's own commands). `/help all` lists
   * them and `/help <name>` finds them in that surface's words. Absent in line mode.
   */
  readonly getSurfaceCommands?: () => readonly ChatSurfaceCommand[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly renderCheatsheet?: (json: boolean) => string;
  readonly renderCommandPalette?: (
    palette: readonly ChatSlashPaletteEntry[],
    options: ChatCommandPaletteRenderOptions
  ) => string;
}

export interface ChatQuickstartSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createHelpSlashCommand<Ctx>(
  input: ChatHelpSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/help",
    aliases: ["/commands", "/?"],
    summary: "show quick help, search, or export the command palette",
    acceptsArgs: true,
    match: (line) => HELP_COMMAND_TOKENS.has(slashToken(line)),
    source: "builtin",
    run: (line) => {
      const inputLine = line.trim();
      const workflow = helpWorkflowCockpit(input);
      const token = inputLine.split(/\s+/, 1)[0]?.toLowerCase() ?? "/help";
      const args = inputLine.split(/\s+/).slice(1);
      const helpJson = input.json || args.includes("--json");
      let categoryRaw: string | undefined;
      let categoryFlagUsed = false;
      let turnEffectRaw: string | undefined;
      let turnEffectFlagUsed = false;
      let home = false;
      let cheatsheet = false;
      let quickstart = false;
      let all = false;
      let release = false;
      const queryParts: string[] = [];
      let unexpectedFlag: string | undefined;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === undefined) {
          continue;
        }
        if (arg === "--json") {
          continue;
        }
        if (arg === "--all") {
          all = true;
          continue;
        }
        if (arg === "--release" || arg === "--runbook") {
          release = true;
          continue;
        }
        if (arg === "--home" || arg === "--quick-help" || arg === "--quickhelp") {
          home = true;
          continue;
        }
        if (arg === "--quickstart") {
          quickstart = true;
          continue;
        }
        if (arg === "--cheatsheet" || arg === "--guide") {
          cheatsheet = true;
          continue;
        }
        if (arg === "--category" || arg === "--group") {
          categoryFlagUsed = true;
          categoryRaw = args[index + 1] ?? "";
          if (categoryRaw.startsWith("--")) {
            unexpectedFlag = categoryRaw;
            break;
          }
          index += 1;
          continue;
        }
        if (arg.startsWith("--category=") || arg.startsWith("--group=")) {
          categoryFlagUsed = true;
          categoryRaw = arg.slice(arg.indexOf("=") + 1);
          continue;
        }
        if (arg === "--effect" || arg === "--turn-effect") {
          turnEffectFlagUsed = true;
          turnEffectRaw = args[index + 1] ?? "";
          if (turnEffectRaw.startsWith("--")) {
            unexpectedFlag = turnEffectRaw;
            break;
          }
          index += 1;
          continue;
        }
        if (arg.startsWith("--effect=") || arg.startsWith("--turn-effect=")) {
          turnEffectFlagUsed = true;
          turnEffectRaw = arg.slice(arg.indexOf("=") + 1);
          continue;
        }
        if (arg.startsWith("--")) {
          unexpectedFlag = arg;
          break;
        }
        queryParts.push(arg);
      }
      if (unexpectedFlag !== undefined) {
        writeOut(input.io, formatHelpArgumentError(inputLine, token, args.join(" "), unexpectedFlag, helpJson, workflow));
        return;
      }
      const queryText = queryParts.join(" ").trim();
      const queryAsAll = categoryRaw === undefined &&
        turnEffectRaw === undefined &&
        queryParts.length === 1 &&
        queryText.toLowerCase() === "all";
      const queryAsRelease = categoryRaw === undefined &&
        turnEffectRaw === undefined &&
        queryParts.length === 1 &&
        ["release", "runbook"].includes(queryText.toLowerCase());
      const queryAsQuickstart = categoryRaw === undefined &&
        turnEffectRaw === undefined &&
        queryParts.length === 1 &&
        queryText.toLowerCase() === "quickstart";
      const queryAsCheatsheet = categoryRaw === undefined &&
        turnEffectRaw === undefined &&
        queryParts.length === 1 &&
        ["cheatsheet", "guide"].includes(queryText.toLowerCase());
      const queryAsHome = categoryRaw === undefined &&
        turnEffectRaw === undefined &&
        queryParts.length === 1 &&
        ["home", "quick-help", "quickhelp"].includes(queryText.toLowerCase());
      const tokenAsHome = categoryRaw === undefined &&
        turnEffectRaw === undefined &&
        queryParts.length === 0 &&
        (token === "/?" || token === "?");
      const bareHelp = (token === "/help" || (token === "/commands" && !helpJson)) &&
        categoryRaw === undefined &&
        turnEffectRaw === undefined &&
        queryParts.length === 0 &&
        !home &&
        !quickstart &&
        !cheatsheet &&
        !release &&
        !all;
      if (release || queryAsRelease) {
        // The release-engineering runbook — kept intact for operators, one level away from bare /help.
        // OT-FIX-TUI-1-c: its commands are maintainer commands, so without OMEGA_MAINTAINER=1 the human view says how
        // to read it instead (as /help /release does). `--json` keeps the home record.
        writeOut(input.io, helpJson || chatMaintainerCommandsListed()
          ? renderReleaseHelpHome(input.getPalette(), helpJson, workflow)
          : renderReleaseRunbookLookup(resolveChatColor(input.io)));
        return;
      }
      if (home || queryAsHome || tokenAsHome || bareHelp) {
        writeOut(input.io, renderHelpHome(input.getPalette(), helpJson, workflow));
        return;
      }
      if (quickstart || queryAsQuickstart) {
        writeOut(input.io, renderReleaseV1Quickstart({
          json: helpJson,
          ...(workflow !== undefined ? { workflow } : {})
        }));
        return;
      }
      if (cheatsheet || queryAsCheatsheet) {
        writeOut(input.io, input.renderCheatsheet?.(helpJson) ?? renderCommandCheatsheet({ json: helpJson, color: resolveChatColor(input.io) }));
        return;
      }
      const implicitCategory = categoryRaw === undefined && queryParts.length === 1
        ? resolveCommandCategory(queryText)
        : undefined;
      const category = categoryRaw !== undefined ? resolveCommandCategory(categoryRaw) : implicitCategory;
      const invalidCategory = categoryFlagUsed && category === undefined ? categoryRaw ?? "" : undefined;
      const turnEffect = turnEffectRaw !== undefined ? resolveCommandTurnEffect(turnEffectRaw) : undefined;
      const invalidTurnEffect = turnEffectFlagUsed && turnEffect === undefined ? turnEffectRaw ?? "" : undefined;
      const query = (category !== undefined && implicitCategory !== undefined) || queryAsAll ? "" : queryText;
      const renderPalette = input.renderCommandPalette ?? renderCommandPalette;
      const surfaceCommands = input.getSurfaceCommands?.();
      const palette = renderPalette(input.getPalette(), {
        json: helpJson,
        color: resolveChatColor(input.io),
        ...(surfaceCommands !== undefined && surfaceCommands.length > 0 ? { surfaceCommands } : {}),
        ...(all || queryAsAll ? { showAll: true } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(invalidCategory !== undefined ? { invalidCategory } : {}),
        ...(turnEffect !== undefined ? { turnEffect } : {}),
        ...(invalidTurnEffect !== undefined ? { invalidTurnEffect } : {}),
        ...(query.length > 0 ? { query } : {})
      });
      writeOut(input.io, helpJson ? palette : wrapOutside(palette, terminalColumns(input.io.stdout)));
    }
  };
}

export function createQuickstartSlashCommand<Ctx>(
  input: ChatQuickstartSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/quickstart",
    aliases: ["/cheatsheet", "/start-here", "/start"],
    summary: "show the first-run terminal quickstart cheatsheet",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const inputLine = line.trim();
      const workflow = helpWorkflowCockpit(input);
      const token = inputLine.split(/\s+/, 1)[0]?.toLowerCase() ?? "/quickstart";
      const args = inputLine.split(/\s+/).slice(1);
      const quickstartJson = input.json || args.includes("--json");
      const full = args.includes("--full") || args.includes("--release") || args.includes("--runbook");
      const invalidArg = args.find((arg) => arg !== "--json" && arg !== "--full" && arg !== "--release" && arg !== "--runbook");
      if (invalidArg !== undefined) {
        writeOut(input.io, formatQuickstartArgumentError(inputLine, token, args.join(" "), invalidArg, quickstartJson, workflow));
        return;
      }
      const aliasAsCheatsheet = token === "/cheatsheet";
      writeOut(input.io, full || aliasAsCheatsheet
        ? renderCommandQuickstart({ json: quickstartJson, full: full || aliasAsCheatsheet })
        : renderReleaseV1Quickstart({
          json: quickstartJson,
          ...(workflow !== undefined ? { workflow } : {})
        }));
    }
  };
}

/** The one-screen user help: common tasks in plain words. The JSON shape stays the stable home contract. */
const USER_HELP_SECTIONS: readonly {
  readonly title: string;
  readonly commands: readonly { readonly name: string; readonly hint: string }[];
}[] = [
  {
    title: "Start",
    commands: [
      { name: "/new", hint: "start a fresh chat" },
      { name: "/resume", hint: "pick up a past conversation" },
      { name: "/model", hint: "choose which AI model or backend to use (also /backend)" },
      { name: "/login", hint: "how to connect a provider (prints the omega login commands)" },
      { name: "/tour", hint: "follow a guided path from first task to team work and lessons learned" }
    ]
  },
  {
    title: "Work with files & code",
    commands: [
      { name: "/add <path>", hint: "share a file or folder with the chat" },
      { name: "/diff", hint: "see what files were changed" },
      { name: "/undo", hint: "undo the file changes from the last reply" }
    ]
  },
  {
    title: "Agents & apps",
    commands: [
      { name: "/agents", hint: "see agents working for you in the background" },
      { name: "/connect", hint: "connect apps and tools" },
      { name: "/memory", hint: "project memory — /recall <q> searches · /remember <fact>" }
    ]
  },
  {
    title: "Control",
    commands: [
      { name: "/stop", hint: "stop the current response" },
      { name: "/settings", hint: "show effective settings" },
      { name: "/exit", hint: "leave (your chat is saved)" }
    ]
  }
];

/**
 * True when /help is running inside the startup-remediation shell (setup not finished), where most
 * of the normal core commands are not registered yet, so the default help must not promise them.
 *
 * This used to key on `/retry-start` alone, because that shell was the only registry carrying it.
 * OMEGA-QA-048 registers `/retry-start` everywhere — the blocked-startup screen tells operators to
 * type it, so it must resolve in a healthy session too — which made EVERY session render the
 * pre-setup card. Neither signal is sufficient on its own: the normal registry now also carries
 * `/retry-start`, and a small palette can lack the core tier without startup being blocked. The
 * shell is the conjunction — it offers the retry AND has none of the post-setup core commands.
 */
const STARTUP_BLOCKED_ABSENT_CORE_COMMANDS = ["/model", "/new"] as const;

function paletteIsStartupBlocked(palette: readonly ChatSlashPaletteEntry[]): boolean {
  const names = new Set(palette.map((entry) => entry.name));
  if (!names.has("/retry-start")) {
    return false;
  }
  return STARTUP_BLOCKED_ABSENT_CORE_COMMANDS.every((name) => !names.has(name));
}

/** The pre-setup /help card: never promises commands that only unlock after setup completes. */
function renderStartupBlockedHelpHome(): string {
  return [
    "",
    "  Omega — chat that can read files, run code, and work in the background.",
    "  Setup isn't finished yet, so most commands are waiting until a model is connected.",
    "",
    "  Finish setup",
    "    omega setup     connect a model — run this in another terminal (about a minute)",
    "    /retry-start    continue here once setup is done",
    "",
    "  Meanwhile",
    "    /status         see where startup stands",
    "    /setup          check setup progress",
    "    /exit           leave — nothing is lost",
    "",
    "  More: /help all shows every command · /help <word> searches (e.g. /help setup)",
    ""
  ].join("\n");
}

function renderHelpHome(
  palette: readonly ChatSlashPaletteEntry[],
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  if (json) {
    // The machine contract is unchanged: bare /help --json keeps emitting the full home record.
    return renderReleaseHelpHome(palette, true, workflow);
  }
  if (paletteIsStartupBlocked(palette)) {
    return renderStartupBlockedHelpHome();
  }
  const width = Math.max(...USER_HELP_SECTIONS.flatMap((section) => section.commands.map((command) => command.name.length)));
  return [
    "",
    "  Omega — chat that can read files, run code, and work in the background.",
    "  Just type what you want. Commands are optional shortcuts.",
    "",
    ...USER_HELP_SECTIONS.flatMap((section) => [
      `  ${section.title}`,
      ...section.commands.map((command) => `    ${command.name.padEnd(width)}  ${command.hint}`)
    ]),
    "  More: /help all shows every command · /help <word> searches (e.g. /help git)",
    ""
  ].join("\n");
}

/**
 * `/help release` without OMEGA_MAINTAINER=1 (OT-FIX-TUI-1-c): the runbook walks the maintainer commands, so the view
 * says what it is and how to read it, in the words `/help /release` uses for one maintainer command.
 */
function renderReleaseRunbookLookup(color = false): string {
  const s = chatStyle(color);
  return (
    `\n  ${s.bold("/help release is the release runbook, for the people who ship Omega.")}\n` +
    `  ${s.muted("Its commands are maintainer commands: typed, each runs. The menus, Tab completion and /help all list them only when OMEGA_MAINTAINER=1 is set.")}\n` +
    `  ${s.muted("To read the runbook, set OMEGA_MAINTAINER=1, then /help release")}\n`
  );
}

/** The full release-engineering runbook (operators): reachable via /help release or /help --release. */
function renderReleaseHelpHome(
  palette: readonly ChatSlashPaletteEntry[],
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const home = buildReleaseV1HelpHome(palette);
  if (json) {
    return `${JSON.stringify({
      home: {
        ...home,
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`;
  }
  const width = Math.max(12, ...home.sections.flatMap((section) =>
    section.commands.map((command) => displayChatCommandForHuman(command.displayCommand).length)
  ));
  return [
    "",
    "  Omega release runbook (operators):",
    `  Release v1 path stays compact and command-only: ${RELEASE_V1_HELP_FLOW}.`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Backend-heavy features stay hidden from this default view until explicitly requested.",
    ...home.sections.flatMap((section) => [
      `  ${section.title}: ${section.intent}`,
      ...section.commands.map((command) => `    ${displayChatCommandForHuman(command.displayCommand).padEnd(width)} ${command.summary}`)
    ]),
    "",
    "  Effect labels:",
    ...home.effectLabels.map((effect) => `    ${effect.label}: ${effect.safetyLabel}`),
    "",
    `  Next: ${home.next.map(displayChatCommandForHuman).join("  |  ")}`,
    ""
  ].join("\n");
}

interface ReleaseV1HelpCommandRow {
  readonly name: string;
  readonly displayCommand: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly usage: string;
  readonly category: string;
  readonly categoryLabel: string;
  readonly turnEffect: "command-only";
  // Rendered from CHAT_COMMAND_TURN_EFFECT_LABELS / _SAFETY_LABELS so this deep view can never
  // drift from the source display copy again (it used to hard-code the old label strings).
  readonly effectLabel: string;
  readonly safetyLabel: string;
}

interface ReleaseV1HelpSection {
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly ReleaseV1HelpCommandRow[];
}

interface ReleaseV1HelpHome {
  readonly protocol: "omega-chat-command-home/v0";
  readonly modelTurn: false;
  readonly releaseV1Priority: typeof CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS;
  readonly guideLoop: typeof CHAT_COMMAND_GUIDE_LOOP;
  readonly inventory: {
    readonly total: number;
    readonly visible: number;
  };
  readonly sections: readonly ReleaseV1HelpSection[];
  readonly effectLabels: readonly {
    readonly id: ChatCommandTurnEffect;
    readonly label: string;
    readonly safetyLabel: string;
    readonly startsModelTurn: boolean;
  }[];
  readonly next: typeof RELEASE_V1_HELP_NEXT_COMMANDS;
  readonly safety: {
    readonly commandOnly: true;
    readonly receiptOnly: true;
    readonly backendHeavyHiddenByDefault: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

const RELEASE_V1_HELP_SECTIONS: readonly {
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly [name: string, displayCommand: string, summary: string][];
}[] = [
  {
    title: "First-Run Setup",
    intent: "read instructions, finish onboarding, and verify auth/setup before model work, app delivery, or release proof",
    commands: [
      ["/home", "/home", "open the release-v1 command center"],
      ["/instructions", "/instructions --json", "read project and agent instructions first"],
      ["/setup", "/onboarding --json", "show the first-run setup path"],
      ["/setup", "/setup next --json", "inspect the next setup action"],
      ["/setup", "/setup wizard", "run the guided setup writer only when ready"],
      ["/setup", "/setup verify --json", "verify setup posture without reading secrets"]
    ]
  },
  {
    title: "Live Status",
    intent: "inspect the current turn, live terminal, queue, activity, and recovery state",
    commands: [
      ["/now", "/now --json", "show the safest next command"],
      ["/activity", "/activity --json", "show loading, retry, stop, and recovery states"],
      ["/queue", "/queue --json", "inspect active-turn queued commands"],
      ["/status", "/status --json", "show session and queue posture"],
      ["/terminal-setup", "/terminal-setup --json", "inspect terminal readiness without changing setup"]
    ]
  },
  {
    title: "Component Audit",
    intent: "verify receipt-only memory, tools/MCP, realtime, society/tasks, permissions, component, framework, and health wiring",
    commands: frameworkOrganHelpRows()
  },
  {
    title: "Manual Handoff",
    intent: "package context for manual paste while live app delivery remains external setup",
    commands: [
      ["/copy-context", "/copy-context --json", "copy the current context package"],
      ["/handoff", "/handoff --json", "emit durable continuation instructions"],
      ["/channels", "/channels --json", "inspect local channel and handoff boundaries"]
    ]
  },
  {
    title: "Release Readiness",
    intent: "inspect checklist, readiness, persisted proof evidence, package receipts, and real-provider TTY dogfood",
    commands: [
      ["/release", "/release checklist --json", "inspect the ship checklist"],
      ["/readiness", "/readiness --json", "inspect release blockers and command queue"],
      ["/release", "/release evidence --json", "inspect persisted release-run evidence"],
      ["/release", "/release package --json", "inspect the read-only package verdict"],
      ["/dogfood", "/dogfood --json", "show the manual real-provider TTY release gate"]
    ]
  },
  {
    title: "Start Work",
    intent: "start useful model work after setup is understood, or add the file context first",
    commands: [
      ["/ask", "/ask <question>", "ask a focused question as a model turn"],
      ["/code", "/code <task>", "start a coding task with governed tools"],
      ["/review", "/review [scope]", "ask for a review of the current scope"],
      ["/add", "/add <path>", "pin a workspace path before asking for work"]
    ]
  },
  {
    title: "Actions",
    intent: "choose after-turn shortcuts, response capture, live status, context moves, checks, review, release checklist, and handoff",
    commands: [
      ["/actions", "/actions --json", "show after-turn and first-run action groups"],
      ["/copy", "/copy", "copy the latest assistant response"],
      ["/last", "/last", "inspect the latest assistant response"],
      ["/now", "/now --json", "inspect the current live turn and safest next command"],
      ["/context", "/context next --json", "choose the next context move"],
      ["/diff", "/diff --json", "inspect reviewable edits"],
      ["/test", "/test [command]", "run a focused local check when invoked"],
      ["/release", "/release checklist --json", "inspect the ship checklist"],
      ["/handoff", "/handoff --json", "emit durable continuation instructions"]
    ]
  },
  {
    title: "Command Search",
    intent: "open compact command help without surfacing backend-heavy defaults",
    commands: [
      ["/home", "/home", "open the release-v1 command center"],
      ["/now", "/now --json", "show the live status cockpit"],
      ["/quickstart", "/quickstart", "show the compact release-v1 path"],
      ["/help", "/commands --json", "export the curated command inventory"],
      ["/help", "/help <query>", "inspect one command"],
      ["/actions", "/actions --json", "show first-run and after-turn actions"],
      ["/help", "/commands --all", "show the full reference explicitly"]
    ]
  }
];

function frameworkOrganHelpRows(): readonly [name: string, displayCommand: string, summary: string][] {
  return RELEASE_V1_ORGAN_COMMANDS.map((command) => [
    command.split(/\s+/, 1)[0] ?? command,
    command,
    frameworkOrganHelpSummary(command)
  ] as const);
}

function frameworkOrganHelpSummary(command: typeof CHAT_FRAMEWORK_ORGAN_COMMANDS[number]): string {
  switch (command) {
    case "/components --json":
      return "inspect release component wiring after the organ receipts";
    case "/framework --json":
      return "inspect framework planes after memory/tools/realtime receipts";
    case "/capabilities --json":
      return "inspect tools, MCP, apps, plugins, and skills receipt-only";
    case "/tools --json":
      return "inspect governed tool inventory receipt-only";
    case "/mcp list --json":
      return "inspect configured MCP servers receipt-only";
    case "/memory --json":
      return "inspect scoped memory and provenance receipt-only";
    case "/realtime --json":
      return "inspect realtime posture without attaching or probing";
    case "/society --json":
      return "inspect local team and society lanes";
    case "/tasks --json":
      return "inspect background task lanes receipt-only";
    case "/permissions --json":
      return "inspect sandbox and permission posture receipt-only";
    case "/health --json":
      return "inspect local chat health";
  }
  return "inspect local chat component";
}

function buildReleaseV1HelpHome(palette: readonly ChatSlashPaletteEntry[]): ReleaseV1HelpHome {
  const aliasesByName = new Map(palette.map((entry) => [entry.name, entry.aliases]));
  const sections = RELEASE_V1_HELP_SECTIONS.map((section) => ({
    title: section.title,
    intent: section.intent,
    commands: section.commands.map(([name, displayCommand, summary]) =>
      releaseV1HelpCommandRow(name, displayCommand, summary, aliasesByName.get(name) ?? [])
    )
  }));
  const visible = sections.flatMap((section) => section.commands).length;
  return {
    protocol: "omega-chat-command-home/v0",
    modelTurn: false,
    releaseV1Priority: CHAT_COMMAND_RELEASE_V1_PRIORITY_LABELS,
    guideLoop: CHAT_COMMAND_GUIDE_LOOP,
    inventory: {
      total: Math.max(palette.length, visible),
      visible
    },
    sections,
    // One source of truth: the shared display labels from command-discovery-metadata.ts.
    effectLabels: CHAT_COMMAND_TURN_EFFECT_ORDER.map((effect) => ({
      id: effect,
      label: CHAT_COMMAND_TURN_EFFECT_LABELS[effect],
      safetyLabel: CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS[effect],
      startsModelTurn: effect !== "command-only"
    })),
    next: RELEASE_V1_HELP_NEXT_COMMANDS,
    safety: {
      commandOnly: true,
      receiptOnly: true,
      backendHeavyHiddenByDefault: true,
      runsCommands: false,
      writes: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function releaseV1HelpCommandRow(
  name: string,
  displayCommand: string,
  summary: string,
  aliases: readonly string[]
): ReleaseV1HelpCommandRow {
  return {
    name,
    displayCommand,
    aliases,
    summary,
    usage: displayCommand,
    category: "core",
    categoryLabel: "Core",
    turnEffect: "command-only",
    effectLabel: CHAT_COMMAND_TURN_EFFECT_LABELS["command-only"],
    safetyLabel: CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS["command-only"]
  };
}

function helpWorkflowCockpit(input: Pick<ChatHelpSlashCommandInput | ChatQuickstartSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function formatHelpArgumentError(
  input: string,
  token: string,
  args: string,
  flag: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const helpToken = token === "/commands" ? "commands" : "help";
  const valid = [
    "[query]",
    "--json",
    "--all",
    "--home",
    "--release",
    "--cheatsheet",
    "--quickstart",
    "--guide",
    "--category <category>",
    "--effect <turn-effect>"
  ];
  const examples = [
    `${token} --home`,
    `${token} --json`,
    `${token} --all`,
    `${token} --guide`,
    `${token} --category workflow`,
    `${token} --effect command-only --json`
  ];
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token,
        reason: "unexpected-arguments",
        args,
        flag,
        valid,
        examples,
        ...(workflow !== undefined ? { workflow } : {}),
        next: {
          help: "/help help",
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} received an unknown option.`,
    `  Unknown option: ${flag}`,
    `  Extra arguments: ${args}`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    `  Try: ${examples[1]}`,
    "  Search: /help help",
    ""
  ].join("\n");
}

function formatQuickstartArgumentError(
  input: string,
  token: string,
  args: string,
  flag: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const valid = ["--json", "--full", "--release", "--runbook"];
  const examples = [
    `${token}`,
    `${token} --full`,
    `${token} --release`,
    `${token} --json`,
    "/cheatsheet"
  ];
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input,
        token,
        reason: "unexpected-arguments",
        args,
        flag,
        valid,
        examples,
        ...(workflow !== undefined ? { workflow } : {}),
        next: {
          quickstart: "/quickstart",
          fullRunbook: "/quickstart --full",
          quickstartJson: "/quickstart --json",
          commandsJson: "/commands /quickstart --json"
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} received unexpected quickstart arguments.`,
    `  Unknown argument: ${flag}`,
    `  Extra arguments: ${args}`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Try: /quickstart",
    "  Full runbook: /quickstart --full",
    "  Machine receipt: /quickstart --json",
    ""
  ].join("\n");
}
import { terminalColumns, wrapOutside } from "../consent-text.js";
