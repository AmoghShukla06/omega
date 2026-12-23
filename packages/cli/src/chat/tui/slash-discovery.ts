import { CHAT_COMMAND_GUIDE_LOOP_TOKENS } from "../command-center.js";
import { localizedCommandSummary, type OmegaLocale } from "../locale.js";

export interface SlashDiscoveryEntry {
  readonly name: string;
  readonly summary: string;
  readonly aliases?: readonly string[];
  readonly usage?: string;
  readonly acceptsArgs?: boolean;
  readonly category?: string;
  readonly categoryLabel?: string;
  readonly turnEffect?: string;
  readonly effectLabel?: string;
  readonly safetyLabel?: string;
  readonly examples?: readonly string[];
  readonly safeNext?: readonly string[];
  /** True for alias stub entries — kept matchable when typed, never listed in menus. */
  readonly isAlias?: boolean;
  /** True for entries rendered by the curated bare-"/" core view. */
  readonly coreTier?: boolean;
}

export interface SlashDiscoveryFlow {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

export interface SlashDiscoveryGuidance {
  readonly examples: readonly string[];
  readonly safeNext: readonly string[];
}

export interface SlashDiscoveryFlowGuide extends SlashDiscoveryFlow {
  readonly commands: readonly string[];
  readonly examples: readonly string[];
  readonly safeNext: readonly string[];
}

export interface SlashDiscoveryJourneyStep {
  readonly flowId: string;
  readonly commandToken: string;
  readonly command: string;
  readonly label: string;
  readonly detail: string;
  readonly active: boolean;
}

export interface SlashDiscoveryJourneyGuide {
  readonly summary: string;
  readonly steps: readonly SlashDiscoveryJourneyStep[];
}

const SLASH_DISCOVERY_COMMAND_CENTER_SEEDS = new Set<string>([
  "/home",
  "/now",
  "/workflow",
  "/commands",
  "/help",
  "/quickstart",
]);

/**
 * The curated core tier: the ~14 commands a first-time user actually reaches for, in rank order, with
 * plain-language one-liners. Bare "/" lists ONLY these (plus a muted "N more" row); everything else is
 * reachable by typing, via group tabs, or through `/help all`.
 */
export interface SlashCoreTierCommand {
  readonly token: string;
  readonly summary: string;
}

export const SLASH_CORE_TIER: readonly SlashCoreTierCommand[] = [
  { token: "/help", summary: "see what you can do here" },
  { token: "/new", summary: "start a fresh chat" },
  { token: "/resume", summary: "pick up a past conversation" },
  { token: "/model", summary: "choose which AI model to use" },
  { token: "/login", summary: "connect an AI provider (sign in or paste a key)" },
  { token: "/add", summary: "share a file or folder with the chat" },
  { token: "/diff", summary: "see what files were changed" },
  { token: "/undo", summary: "undo the file changes from the last reply" },
  { token: "/agents", summary: "see agents working for you in the background" },
  { token: "/connect", summary: "connect apps and tools" },
  { token: "/memory", summary: "project memory — facts, conventions, session notes" },
  // X-6 (a) — one wording for one command. `/help` renders "show effective settings" from the
  // palette while this tier said "show your settings"; the honesty pin
  // (stories/settings-help-honesty.story.test.ts) reads BOTH and was red at HEAD on the drift.
  // "effective" is the load-bearing word: the dump is the resolved values, not the file you wrote.
  { token: "/settings", summary: "show effective settings — change with /theme /keys /motion" },
  { token: "/stop", summary: "stop the current response" },
  // "your session is saved" over-promised: /exit stops the UI; durability belongs to the checkpointed
  // store (when the session has one), not to this verb — the palette must not claim a save it can't see.
  { token: "/exit", summary: "leave the chat" },
] as const;

export const SLASH_CORE_TIER_SUMMARIES: ReadonlyMap<string, string> = new Map(
  SLASH_CORE_TIER.map((command) => [command.token, command.summary])
);

/** Core slash copy in the user's locale; English remains the stable fallback for unsupported locales. */
export function localizedSlashCoreTier(locale?: OmegaLocale | string): readonly SlashCoreTierCommand[] {
  return SLASH_CORE_TIER.map((command) => ({
    token: command.token,
    summary: localizedCommandSummary(command.token, command.summary, locale),
  }));
}

/** Operator / diagnostics / release tooling: hidden from menus + prefix search unless nothing else matches. */
const SLASH_DISCOVERY_ADVANCED_TOKENS = new Set<string>([
  "/release",
  "/release-notes",
  "/ship",
  "/m1-release",
  "/release-status",
  "/dogfood",
  "/readiness",
  "/progress",
  "/blockers",
  "/components",
  "/framework",
  "/autonomy",
  "/heapdump",
  "/debug",
  "/debug-config",
  "/powerup",
  "/stickers",
  "/passes",
  "/upgrade",
  "/usage-credits",
  "/privacy-settings",
  "/teleport",
  "/tp",
  "/desktop",
  "/app",
  "/mobile",
  "/ios",
  "/android",
  "/remote",
  "/remotes",
  "/remote-control",
  "/rc",
  "/setup-bedrock",
  "/setup-vertex",
  "/claude-api",
  "/experimental",
  "/enable",
  "/disable",
  "/profile",
  "/reload-plugins",
  "/reload-skills",
  "/unarchive",
  "/team-onboarding",
  "/todos",
  "/fewer-permission-prompts",
  "/yolo",
  "/forge",
  "/terminal-setup",
  "/parity",
  "/compat",
]);

export type SlashDiscoveryVisibility = "core" | "standard" | "advanced";

/** Visibility tier for progressive disclosure: core (bare "/"), standard (browse/search), advanced (typed or /help all). */
export function slashDiscoveryVisibility(entry: SlashDiscoveryEntry): SlashDiscoveryVisibility {
  const tokens = slashDiscoveryTokens(entry);
  if (tokens.some((token) => SLASH_CORE_TIER_SUMMARIES.has(token))) {
    return "core";
  }
  if (tokens.some((token) => SLASH_DISCOVERY_ADVANCED_TOKENS.has(token))) {
    return "advanced";
  }
  return "standard";
}

const SLASH_DISCOVERY_PRIORITY_COMMANDS = [
  ...SLASH_CORE_TIER.map((command) => command.token),
  "/status",
  "/sessions",
  "/clear",
  "/compact",
  "/review",
  "/code",
  "/ask",
  "/run",
  "/test",
  "/redo",
  "/tasks",
  "/background",
  "/workflow",
  "/mcp",
  "/tools",
  "/skills",
  "/mode",
  "/permissions",
  "/rewind",
  "/fork",
  "/tokens",
  "/context",
  "/hooks",
  "/sandbox",
  "/doctor",
  "/society",
  "/theme",
  "/onboard",
  "/quickstart",
  ...CHAT_COMMAND_GUIDE_LOOP_TOKENS,
] as const;

const SLASH_DISCOVERY_PRIORITY = new Map<string, number>(
  [...new Set(SLASH_DISCOVERY_PRIORITY_COMMANDS)].map((name, index) => [name, index])
);

const SLASH_DISCOVERY_CATEGORY_PRIORITY: Readonly<Record<string, number>> = {
  core: 100,
  setup: 110,
  workflow: 120,
  team: 130,
  memory: 140,
  capabilities: 150,
  context: 160,
  operator: 170,
  session: 180,
  extension: 190,
};

const SLASH_DISCOVERY_CATEGORY_PURPOSE: Readonly<Record<string, string>> = {
  core: "start, search, and control the current chat",
  setup: "set up provider access, project state, and first-run checks",
  context: "attach files, inspect context, and prepare handoff material",
  workflow: "code, review, test, route, or ship work",
  capabilities: "inspect tools, MCP, apps, plugins, and runtime capabilities",
  team: "delegate work to agents, background lanes, and task trees",
  memory: "inspect, store, or erase project memory with provenance",
  session: "resume, branch, compact, clear, or package conversations",
  operator: "control permissions, sandbox, health, keymaps, and display posture",
  extension: "run project or user extension commands",
};

/**
 * The ONE menu taxonomy (7 outcome groups + "More"). Every command maps to exactly one group; unmapped
 * commands land in "More" instead of leaking internal category labels into the tab strip.
 */
export const SLASH_MENU_GROUP_ORDER = ["basics", "files", "coding", "agents", "apps", "session", "settings", "more"] as const;

export type SlashMenuGroupId = (typeof SLASH_MENU_GROUP_ORDER)[number];

const SLASH_MENU_GROUP_LABELS: Readonly<Record<SlashMenuGroupId, string>> = {
  basics: "Basics",
  files: "Files",
  coding: "Coding",
  agents: "Agents",
  apps: "Apps & tools",
  session: "Session",
  settings: "Settings",
  more: "More",
};

/**
 * TUI-B09 (X19, audit PWR-06) — the Basics group: twelve commands for the first ten minutes, one of them the
 * single "start here" (`/onboard`, also `/getstarted`). It held 54 rows. No other command is ever grouped
 * as Basics; the guides that overlapped with `/onboard` (`/home`, `/now`, `/quickstart`, `/tour`, `/setup`)
 * keep working from their own groups.
 */
export const SLASH_MENU_BASICS_COMMANDS: readonly string[] = [
  "/help", "/onboard", "/model", "/login", "/new", "/resume", "/init", "/status", "/mode", "/clear", "/stop", "/exit",
];

const SLASH_MENU_GROUP_BY_TOKEN: Readonly<Record<string, SlashMenuGroupId>> = {
  "/help": "basics", "/new": "basics", "/clear": "basics", "/resume": "basics", "/continue": "session", "/model": "basics",
  "/models": "settings", "/login": "basics", "/logout": "settings", "/status": "basics", "/home": "session",
  "/now": "session", "/quickstart": "more", "/onboard": "basics", "/getstarted": "basics", "/tour": "more",
  "/overview": "session", "/exit": "basics", "/stop": "basics", "/quit": "basics", "/ask": "coding",
  "/actions": "session", "/setup": "settings", "/instructions": "files", "/init": "basics",
  "/activity": "session", "/queue": "session", "/changelog": "more", "/offload": "agents", "/forge": "apps",
  "/privacy": "settings", "/profiles": "settings", "/terminal-setup": "settings", "/debug-config": "settings",
  "/sandbox-add-read-dir": "settings", "/trust": "settings",
  "/add": "files", "/mention": "files", "/read-only": "files", "/drop": "files", "/map": "files",
  "/map-refresh": "files", "/load": "files", "/save": "files", "/ls": "files", "/context": "files",
  "/copy-context": "files", "/image": "files", "/cd": "files",
  "/code": "coding", "/review": "coding", "/code-review": "coding", "/security-review": "coding",
  "/pr-comments": "coding", "/run": "coding", "/test": "coding", "/lint": "coding", "/git": "coding",
  "/commit": "coding", "/branch": "coding", "/diff": "coding", "/undo": "coding", "/redo": "coding",
  "/architect": "coding", "/plan": "coding", "/simplify": "coding", "/verify": "coding", "/eval": "coding",
  "/agents": "agents", "/society": "agents", "/society-mode": "agents", "/society-config": "agents",
  "/talk": "agents", "/background": "agents", "/tasks": "agents", "/task-tree": "agents", "/task": "agents",
  "/merge-task": "agents", "/resume-task": "agents", "/cancel-task": "agents", "/delegate": "agents",
  "/workflow": "agents", "/route": "agents", "/agent": "agents", "/processes": "agents", "/ps": "agents",
  "/connect": "apps", "/channels": "apps", "/notifications": "apps", "/mcp": "apps", "/tools": "apps",
  "/capabilities": "apps", "/resources": "apps", "/prompts": "apps", "/apps": "apps", "/plugins": "apps",
  "/plugin": "apps", "/skills": "apps", "/browser": "apps", "/chrome": "apps", "/import": "apps",
  "/platforms": "apps", "/realtime": "apps",
  "/sessions": "session", "/share": "session", "/history": "session", "/compact": "session", "/export": "session",
  "/fork": "session", "/archive": "session", "/title": "session", "/rewind": "session", "/retry": "session",
  "/usage": "session", "/tokens": "session", "/cost": "session", "/memory": "session", "/learned": "session",
  "/correct": "session", "/learn": "session", "/forget": "session", "/audit": "session",
  "/rollback": "session", "/why": "session", "/handoff": "session", "/recap": "session", "/goal": "session",
  "/side": "session", "/btw": "session", "/last": "session", "/copy": "session", "/paste": "session", "/delete": "session",
  "/settings": "settings", "/config": "settings", "/theme": "settings", "/skin": "settings",
  "/indicator": "settings", "/keys": "settings", "/keybindings": "settings", "/keymap": "settings",
  "/vim": "settings", "/mode": "basics", "/permissions": "settings", "/sandbox": "settings",
  "/approve": "settings", "/verbose": "settings", "/effort": "settings", "/fast": "settings",
  "/personality": "settings", "/output-style": "settings", "/statusline": "settings", "/color": "settings",
  "/focus": "settings", "/scroll-speed": "settings", "/voice": "settings", "/tui": "settings",
  "/raw": "settings", "/doctor": "settings", "/health": "settings", "/hooks": "settings",
};

const SLASH_MENU_GROUP_BY_CATEGORY: Readonly<Record<string, SlashMenuGroupId>> = {
  core: "basics",
  setup: "basics",
  native: "basics",
  context: "files",
  workflow: "coding",
  capabilities: "apps",
  team: "agents",
  memory: "session",
  session: "session",
  operator: "settings",
  extension: "more",
};

/** The single menu group for a command: explicit token mapping first, category fallback, else "More". */
export function slashDiscoveryMenuGroup(entry: SlashDiscoveryEntry): SlashMenuGroupId {
  const tokens = slashDiscoveryTokens(entry);
  let group: SlashMenuGroupId | undefined;
  for (const token of tokens) {
    group = SLASH_MENU_GROUP_BY_TOKEN[token];
    if (group !== undefined) {
      break;
    }
  }
  const resolved = group ?? SLASH_MENU_GROUP_BY_CATEGORY[entry.category ?? ""] ?? "more";
  // Basics is the curated list only: a core-category command that is not on it goes to More (TUI-B09).
  return resolved === "basics" && !tokens.some((token) => SLASH_MENU_BASICS_COMMANDS.includes(token)) ? "more" : resolved;
}

export function slashMenuGroupLabel(id: string): string {
  return SLASH_MENU_GROUP_LABELS[id as SlashMenuGroupId] ?? "More";
}

export function slashMenuGroupOrder(id: string): number {
  const found = SLASH_MENU_GROUP_ORDER.indexOf(id as SlashMenuGroupId);
  return found === -1 ? SLASH_MENU_GROUP_ORDER.length : found;
}

const SLASH_DISCOVERY_FLOW_BY_TOKEN: Readonly<Record<string, SlashDiscoveryFlow>> = {
  "/home": { id: "start", label: "Start", detail: "good first commands and session overview" },
  "/help": { id: "start", label: "Start", detail: "good first commands and session overview" },
  "/commands": { id: "start", label: "Start", detail: "good first commands and session overview" },
  "/overview": { id: "start", label: "Start", detail: "good first commands and session overview" },
  "/glance": { id: "start", label: "Start", detail: "good first commands and session overview" },
  "/status": { id: "start", label: "Start", detail: "good first commands and session overview" },
  "/model": { id: "start", label: "Start", detail: "good first commands and session overview" },
  "/models": { id: "start", label: "Start", detail: "good first commands and session overview" },
  "/now": { id: "now", label: "Now", detail: "current state, active work, and next action" },
  "/quickstart": { id: "setup", label: "Setup", detail: "first-run setup path" },
  "/onboard": { id: "setup", label: "Setup", detail: "guided onboarding flow" },
  // Finding 35 — /onboarding is the setup STATUS view on every surface (the wizard is /getstarted).
  "/onboarding": { id: "setup", label: "Setup", detail: "setup progress and verification" },
  "/login": { id: "setup", label: "Setup", detail: "provider login and credential setup" },
  "/setup": { id: "setup", label: "Setup", detail: "setup progress and verification" },
  "/workflow": { id: "route", label: "Route", detail: "direct answer, full Omega task tree, fixed society, or elastic society execution" },
  "/workflow-mode": { id: "route", label: "Route", detail: "direct answer, full Omega task tree, fixed society, or elastic society execution" },
  "/route": { id: "route", label: "Route", detail: "direct answer, full Omega task tree, fixed society, or elastic society execution" },
  "/routing": { id: "route", label: "Route", detail: "direct answer, full Omega task tree, fixed society, or elastic society execution" },
  "/society": { id: "society", label: "Team", detail: "inspect or propose a team — form does not launch; /society-mode routes this chat" },
  "/society-mode": { id: "society", label: "Team", detail: "agent teams, fixed society, and elastic delegation" },
  "/societymode": { id: "society", label: "Team", detail: "agent teams, fixed society, and elastic delegation" },
  "/society_mode": { id: "society", label: "Team", detail: "agent teams, fixed society, and elastic delegation" },
  "/agents": { id: "society", label: "Team", detail: "agent teams, fixed society, and elastic delegation" },
  "/talk": { id: "society", label: "Team", detail: "agent teams, fixed society, and elastic delegation" },
  "/background": { id: "tasks", label: "Tasks", detail: "background lanes and task distribution" },
  "/tasks": { id: "tasks", label: "Tasks", detail: "background lanes and task distribution" },
  "/task-tree": { id: "tasks", label: "Tasks", detail: "task-tree progress and next actions" },
  "/merge-task": { id: "tasks", label: "Tasks", detail: "merge a background work artifact" },
  "/memory": { id: "memory", label: "Memory", detail: "project memory and stored conventions" },
  "/memories": { id: "memory", label: "Memory", detail: "project memory and stored conventions" },
  "/learned": { id: "memory", label: "Memory", detail: "stored conventions with provenance" },
  "/correct": { id: "memory", label: "Memory", detail: "submit a convention" },
  "/forget": { id: "memory", label: "Memory", detail: "erase remembered facts with proof" },
  "/capabilities": { id: "tools", label: "Tools", detail: "tools, MCP, apps, plugins, and skills" },
  "/tools": { id: "tools", label: "Tools", detail: "built-in and MCP tool inventory" },
  "/mcp": { id: "tools", label: "Tools", detail: "MCP servers and tool bridge" },
  "/resources": { id: "tools", label: "Tools", detail: "MCP resources" },
  "/prompts": { id: "tools", label: "Tools", detail: "MCP prompt templates" },
  "/apps": { id: "tools", label: "Tools", detail: "app and connector posture" },
  "/plugins": { id: "tools", label: "Tools", detail: "plugins and extensions" },
  "/skills": { id: "tools", label: "Tools", detail: "forged or reusable skills" },
  "/connect": { id: "connect", label: "Connect", detail: "connectors, channels, messaging, and handoff routes" },
  "/connections": { id: "connect", label: "Connect", detail: "connectors, channels, messaging, and handoff routes" },
  "/messaging": { id: "connect", label: "Connect", detail: "connectors, channels, messaging, and handoff routes" },
  "/channels": { id: "connect", label: "Connect", detail: "local channels and messaging posture" },
  "/channel": { id: "connect", label: "Connect", detail: "local channels and messaging posture" },
  "/messaging-status": { id: "connect", label: "Connect", detail: "local channels and messaging posture" },
  "/notifications": { id: "connect", label: "Connect", detail: "notifications and presence posture" },
  "/notify-status": { id: "connect", label: "Connect", detail: "notifications and presence posture" },
  "/presence": { id: "connect", label: "Connect", detail: "notifications and presence posture" },
  "/platforms": { id: "connect", label: "Connect", detail: "platform parity and local alternatives" },
  "/compat": { id: "connect", label: "Connect", detail: "platform parity and local alternatives" },
  "/parity": { id: "connect", label: "Connect", detail: "platform parity and local alternatives" },
  "/desktop": { id: "connect", label: "Connect", detail: "desktop continuation posture" },
  "/app": { id: "connect", label: "Connect", detail: "desktop continuation posture" },
  "/teleport": { id: "connect", label: "Connect", detail: "web-to-terminal continuation posture" },
  "/tp": { id: "connect", label: "Connect", detail: "web-to-terminal continuation posture" },
  "/remote-control": { id: "connect", label: "Connect", detail: "remote-control readiness posture" },
  "/rc": { id: "connect", label: "Connect", detail: "remote-control readiness posture" },
  "/mobile": { id: "connect", label: "Connect", detail: "mobile continuation posture" },
  "/ios": { id: "connect", label: "Connect", detail: "mobile continuation posture" },
  "/android": { id: "connect", label: "Connect", detail: "mobile continuation posture" },
  "/remote": { id: "connect", label: "Connect", detail: "remote app-server handoff posture" },
  "/realtime": { id: "realtime", label: "Realtime", detail: "session continuity, live events, replay, and notifications" },
  "/permissions": { id: "safety", label: "Safety", detail: "approval queue and sandbox posture" },
  "/sandbox": { id: "safety", label: "Safety", detail: "workspace sandbox posture" },
  "/approve": { id: "safety", label: "Safety", detail: "approve a command prefix" },
  "/hooks": { id: "safety", label: "Safety", detail: "lifecycle hooks and deterministic guardrails" },
  "/doctor": { id: "safety", label: "Safety", detail: "health and safety diagnostics" },
  "/rewind": { id: "session", label: "Session", detail: "rewind conversation turns and/or file checkpoints" },
  "/fork": { id: "session", label: "Session", detail: "branch the current conversation into an isolated fork" },
  "/tokens": { id: "session", label: "Session", detail: "inspect token usage, budget, and context window pressure" },
  "/context": { id: "session", label: "Session", detail: "inspect attached files, context leases, and active prompt budget" },
  "/code": { id: "work", label: "Build", detail: "implement, review, test, and inspect changes" },
  "/review": { id: "work", label: "Build", detail: "implement, review, test, and inspect changes" },
  "/code-review": { id: "work", label: "Build", detail: "implement, review, test, and inspect changes" },
  "/run": { id: "work", label: "Build", detail: "implement, review, test, and inspect changes" },
  "/test": { id: "work", label: "Build", detail: "implement, review, test, and inspect changes" },
  "/diff": { id: "work", label: "Build", detail: "implement, review, test, and inspect changes" },
  "/undo": { id: "work", label: "Build", detail: "implement, review, test, and inspect changes" },
  "/redo": { id: "work", label: "Build", detail: "implement, review, test, and inspect changes" },
  "/handoff": { id: "handoff", label: "Handoff", detail: "package session continuation" },
  "/copy-context": { id: "handoff", label: "Handoff", detail: "copy continuation context" },
};

const SLASH_DISCOVERY_GUIDANCE_BY_TOKEN: Readonly<Record<string, SlashDiscoveryGuidance>> = {
  "/home": { examples: ["/home"], safeNext: ["/now", "/workflow"] },
  "/help": { examples: ["/help", "/help workflow"], safeNext: ["/commands", "/now"] },
  "/commands": { examples: ["/commands", "/commands workflow"], safeNext: ["/help workflow", "/now"] },
  "/overview": { examples: ["/overview"], safeNext: ["/now", "/sessions"] },
  "/glance": { examples: ["/glance"], safeNext: ["/now", "/sessions"] },
  "/status": { examples: ["/status"], safeNext: ["/now", "/permissions"] },
  "/model": { examples: ["/model"], safeNext: ["/status", "/workflow"] },
  "/models": { examples: ["/models"], safeNext: ["/model", "/status"] },
  "/now": { examples: ["/now"], safeNext: ["/workflow", "/tasks"] },
  "/quickstart": { examples: ["/quickstart"], safeNext: ["/onboard", "/login"] },
  "/onboard": { examples: ["/onboard"], safeNext: ["/login", "/model"] },
  "/onboarding": { examples: ["/onboarding"], safeNext: ["/login", "/model"] },
  "/login": { examples: ["/login"], safeNext: ["/model", "/quickstart"] },
  "/setup": { examples: ["/setup next"], safeNext: ["/setup check", "/setup verify"] },
  "/workflow": { examples: ["/workflow elastic", "/workflow organism"], safeNext: ["/task-tree --json", "/route last --json"] },
  "/workflow-mode": { examples: ["/workflow-mode elastic", "/workflow-mode organism"], safeNext: ["/task-tree --json", "/route last --json"] },
  "/route": { examples: ["/route elastic", "/workflow organism", "/workflow elastic"], safeNext: ["/route last --json", "/task-tree --json"] },
  "/routing": { examples: ["/routing elastic"], safeNext: ["/route last --json", "/task-tree --json"] },
  "/society": { examples: ["/society --json", "/society plan --json"], safeNext: ["/agents --json", "/society-mode elastic"] },
  "/society-mode": { examples: ["/society-mode elastic", "/society-mode auto"], safeNext: ["/workflow elastic", "/society --json"] },
  "/societymode": { examples: ["/societymode elastic"], safeNext: ["/workflow elastic", "/society --json"] },
  "/society_mode": { examples: ["/society_mode elastic"], safeNext: ["/workflow elastic", "/society --json"] },
  "/agents": { examples: ["/agents --json"], safeNext: ["/society --json", "/background researcher <task>"] },
  "/talk": { examples: ["/talk researcher"], safeNext: ["/society --json", "/workflow society"] },
  "/background": { examples: ["/background researcher <task>", "/background coder <task>"], safeNext: ["/tasks --json", "/task-tree --json"] },
  "/tasks": { examples: ["/tasks --json"], safeNext: ["/task-tree --json", "/merge-task <id>"] },
  "/task-tree": { examples: ["/task-tree run refactor parser --route elastic", "/task-tree drive --route elastic", "/task-tree --json"], safeNext: ["/task-tree drive --route elastic", "/tasks --json", "/route last --json"] },
  "/merge-task": { examples: ["/merge-task <id>"], safeNext: ["/task-tree --json", "/diff"] },
  "/memory": { examples: ["/memory"], safeNext: ["/learned --json", "/forget <query>"] },
  "/memories": { examples: ["/memories"], safeNext: ["/learned --json", "/forget <query>"] },
  "/learned": { examples: ["/learned --json"], safeNext: ["/correct <rule>", "/memory"] },
  "/correct": { examples: ["/correct <rule>"], safeNext: ["/learned --json", "/memory"] },
  "/forget": { examples: ["/forget <query>"], safeNext: ["/memory", "/learned --json"] },
  "/capabilities": { examples: ["/capabilities --json"], safeNext: ["/tools --json", "/mcp list --json"] },
  "/tools": { examples: ["/tools --json"], safeNext: ["/capabilities --json", "/mcp list --json"] },
  "/mcp": { examples: ["/mcp list", "/mcp reconnect"], safeNext: ["/tools --json", "/resources --json"] },
  "/resources": { examples: ["/resources --json"], safeNext: ["/mcp list --json", "/prompts registry --json"] },
  "/prompts": { examples: ["/prompts registry --json"], safeNext: ["/resources --json", "/tools --json"] },
  "/apps": { examples: ["/apps --json"], safeNext: ["/capabilities --json", "/plugins --json"] },
  "/plugins": { examples: ["/plugins --json"], safeNext: ["/apps --json", "/skills --json"] },
  "/skills": { examples: ["/skills"], safeNext: ["/capabilities --json", "/tools --json"] },
  "/connect": { examples: ["/connect --json", "/connect apps --json"], safeNext: ["/channels --json", "/notifications --json"] },
  "/connections": { examples: ["/connections --json"], safeNext: ["/channels --json", "/notifications --json"] },
  "/messaging": { examples: ["/messaging --json"], safeNext: ["/channels --json", "/notifications --json"] },
  "/channels": { examples: ["/channels --json"], safeNext: ["/notifications --json", "/realtime --json"] },
  "/channel": { examples: ["/channel --json"], safeNext: ["/notifications --json", "/realtime --json"] },
  "/messaging-status": { examples: ["/messaging-status --json"], safeNext: ["/notifications --json", "/realtime --json"] },
  "/notifications": { examples: ["/notifications --json"], safeNext: ["/channels --json", "/realtime notifications --once --json"] },
  "/notify-status": { examples: ["/notify-status --json"], safeNext: ["/channels --json", "/realtime notifications --once --json"] },
  "/presence": { examples: ["/presence --json"], safeNext: ["/channels --json", "/realtime notifications --once --json"] },
  "/platforms": { examples: ["/platforms --parity --json", "/platforms --category integration --json"], safeNext: ["/apps --json", "/connect --json"] },
  "/compat": { examples: ["/compat --json"], safeNext: ["/platforms --parity --json", "/apps --json"] },
  "/parity": { examples: ["/parity --json"], safeNext: ["/platforms --json", "/apps --json"] },
  "/desktop": { examples: ["/desktop --json"], safeNext: ["/copy-context --json", "/handoff --json"] },
  "/app": { examples: ["/app --json"], safeNext: ["/copy-context --json", "/handoff --json"] },
  "/teleport": { examples: ["/teleport --json"], safeNext: ["/sessions --json", "/handoff --json"] },
  "/tp": { examples: ["/tp --json"], safeNext: ["/sessions --json", "/handoff --json"] },
  "/remote-control": { examples: ["/remote-control --json"], safeNext: ["/realtime --json", "/tasks --json"] },
  "/rc": { examples: ["/rc --json"], safeNext: ["/realtime --json", "/tasks --json"] },
  "/mobile": { examples: ["/mobile --json"], safeNext: ["/copy-context --json", "/handoff --json"] },
  "/ios": { examples: ["/ios --json"], safeNext: ["/copy-context --json", "/handoff --json"] },
  "/android": { examples: ["/android --json"], safeNext: ["/copy-context --json", "/handoff --json"] },
  "/remote": { examples: ["/remote <endpoint> --json"], safeNext: ["/realtime --json", "/remote-control --json"] },
  "/realtime": { examples: ["/realtime --json", "/realtime notifications --once --json"], safeNext: ["/channels --json", "/framework --json"] },
  "/permissions": { examples: ["/permissions --json", "/permissions queue --json"], safeNext: ["/sandbox --json", "/approve <command>"] },
  "/sandbox": { examples: ["/sandbox --json"], safeNext: ["/permissions --json", "/sandbox-add-read-dir <path>"] },
  "/approve": { examples: ["/approve <command>"], safeNext: ["/permissions queue --json", "/sandbox --json"] },
  "/hooks": { examples: ["/hooks"], safeNext: ["/permissions --json", "/doctor --json"] },
  "/doctor": { examples: ["/doctor --json"], safeNext: ["/permissions --json", "/health --json"] },
  "/rewind": { examples: ["/rewind 1 --dry-run", "/rewind 1 --both"], safeNext: ["/diff", "/fork"] },
  "/fork": { examples: ["/fork"], safeNext: ["/sessions", "/rewind 1 --dry-run"] },
  "/tokens": { examples: ["/tokens"], safeNext: ["/compact", "/context --json"] },
  "/context": { examples: ["/context --json"], safeNext: ["/tokens", "/compact"] },
  "/code": { examples: ["/code <task>"], safeNext: ["/test", "/diff"] },
  "/review": { examples: ["/review --uncommitted"], safeNext: ["/diff", "/test"] },
  "/code-review": { examples: ["/code-review --uncommitted"], safeNext: ["/diff", "/test"] },
  "/run": { examples: ["/run <command>"], safeNext: ["/test", "/diff"] },
  "/test": { examples: ["/test"], safeNext: ["/diff", "/review"] },
  "/diff": { examples: ["/diff", "/diff --staged"], safeNext: ["/review", "/undo"] },
  "/undo": { examples: ["/undo"], safeNext: ["/redo", "/diff"] },
  "/redo": { examples: ["/redo"], safeNext: ["/diff", "/test"] },
  "/handoff": { examples: ["/handoff --json"], safeNext: ["/copy-context --json", "/sessions --json"] },
  "/copy-context": { examples: ["/copy-context --json"], safeNext: ["/handoff --json", "/sessions --json"] },
};

const SLASH_DISCOVERY_KEYWORDS_BY_TOKEN: Readonly<Record<string, readonly string[]>> = {
  "/connect": ["connector", "connectors", "integration", "integrations", "messaging", "whatsapp", "slack"],
  "/connections": ["connector", "connectors", "integration", "integrations", "messaging", "whatsapp", "slack"],
  "/messaging": ["connector", "connectors", "integration", "integrations", "whatsapp", "slack"],
  "/channels": ["channel", "channels", "messaging", "whatsapp", "slack"],
  "/notifications": ["notification", "notifications", "presence", "whatsapp", "slack"],
  "/platforms": ["platform", "platforms", "compatibility", "parity", "integration", "integrations", "whatsapp", "slack", "claude code", "hermes"],
  "/compat": ["platform", "compatibility", "parity", "integration", "whatsapp", "slack"],
  "/parity": ["platform", "compatibility", "parity", "integration", "whatsapp", "slack"],
  "/realtime": ["live", "realtime", "events", "session continuity", "notifications"],
  "/task-tree": ["organism", "execute", "execution", "task tree", "task distribution", "parallel", "roadmap"],
  "/workflow": ["organism", "route", "routing", "task tree", "autonomous", "society", "elastic"],
  "/tasks": ["background", "task", "tasks", "running", "progress", "parallel"],
  "/society": ["team", "teams", "agent", "agents", "subagent", "subagents", "parallel", "fleet", "multi-agent", "hitl", "delegation"],
  "/agents": ["team", "teams", "agent", "agents", "subagent", "subagents", "parallel", "fleet"],
  "/memory": ["remember", "memory", "memories", "learn", "convention", "preference", "bitemporal", "quarantine", "supersede", "portable", "gdpr", "digest"],
  "/rewind": ["time travel", "checkpoint", "checkpoints", "restore", "rollback", "undo turn", "revert conversation"],
  "/fork": ["branch", "branch session", "split conversation", "clone chat", "what if"],
  "/tokens": ["budget", "token inspector", "context window", "context usage", "cost", "how many tokens"],
  "/context": ["context window", "lease", "context lease", "attached files", "prompt size"],
  "/hooks": ["hook", "hooks", "guardrail", "guardrails", "lifecycle", "pre-tool", "post-tool", "automation"],
  "/skills": ["skill", "skills", "skill pack", "marketplace", "hot reload", "playbook"],
  "/mcp": ["model context protocol", "virtual mcp", "tool server", "connector", "connectors"],
  "/sandbox": ["container", "docker", "isolated", "e2b", "daytona", "computer", "safe shell"],
  "/continue": ["cancelled", "interrupted", "resume cancelled", "pick back up"],
  "/permissions": ["approve", "approval", "permission", "permissions", "sandbox", "safe", "safety"],
  "/doctor": ["health", "debug", "fix", "diagnostic", "diagnostics", "safe", "safety"],
  "/review": ["ship", "code review", "review", "bug", "bugs", "diff"],
  "/diff": ["ship", "changes", "review", "git", "diff"],
  "/test": ["verify", "verification", "tests", "ci", "ship"],
  // X-7 — the words people type when they do NOT know the command name. Without these, `/kill` and
  // `/pause` reached the did-you-mean card with three unrelated commands; the recovery card is the
  // only place the product gets to say "you meant this", so intent words belong in it.
  "/stop": ["kill", "abort", "halt", "interrupt", "cancel", "stop it"],
  "/exit": ["quit", "leave", "close", "bye", "log out of chat"],
  "/processes": ["kill", "jobs", "running", "background work", "task manager"],
  "/undo": ["revert", "roll back", "take it back", "unedit"],
  "/model": ["backend", "provider", "switch model", "llm", "which model"],
  "/login": ["auth", "sign in", "api key", "credential", "key"],
  "/compact": ["compress", "shrink", "context full", "summarize history"],
  "/mode": ["yolo", "autonomy", "auto approve", "full access", "unattended"],
  "/export": ["download", "save transcript", "share chat"],
  "/theme": ["color", "colours", "dark mode", "light mode", "appearance"],
};

const SLASH_DISCOVERY_CATEGORY_SAFE_NEXT: Readonly<Record<string, readonly string[]>> = {
  core: ["/commands --json", "/now"],
  setup: ["/setup next --json", "/doctor --json"],
  context: ["/context --json", "/add <path>"],
  workflow: ["/diff", "/test"],
  capabilities: ["/tools --json", "/mcp list --json"],
  team: ["/agents --json", "/tasks --json"],
  memory: ["/memory", "/learned --json"],
  session: ["/sessions", "/handoff --json"],
  operator: ["/permissions --json", "/doctor --json"],
  extension: ["/commands --category extension --json"],
};

const SLASH_DISCOVERY_JOURNEY_STEPS: readonly Omit<SlashDiscoveryJourneyStep, "active">[] = [
  {
    flowId: "start",
    commandToken: "/home",
    command: "/home",
    label: "Start",
    detail: "see session state",
  },
  {
    flowId: "route",
    commandToken: "/workflow",
    command: "/workflow elastic",
    label: "Route",
    detail: "choose how tasks run",
  },
  {
    flowId: "society",
    commandToken: "/society",
    command: "/society --json",
    label: "Team",
    detail: "see the agent team",
  },
  {
    flowId: "tasks",
    commandToken: "/task-tree",
    command: "/task-tree --json",
    label: "Tasks",
    detail: "check task progress",
  },
  {
    flowId: "safety",
    commandToken: "/permissions",
    command: "/permissions --json",
    label: "Safety",
    detail: "check guardrails",
  },
];

export function orderSlashDiscoveryEntries<T extends SlashDiscoveryEntry>(entries: readonly T[]): readonly T[] {
  if (!hasSlashCommandCenter(entries)) {
    return [...entries];
  }
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) =>
      slashDiscoveryRank(a.entry) - slashDiscoveryRank(b.entry)
      || a.index - b.index
      || a.entry.name.localeCompare(b.entry.name)
    )
    .map((item) => item.entry);
}

export function slashDiscoveryRank(entry: SlashDiscoveryEntry): number {
  const tokens = slashDiscoveryTokens(entry);
  for (const token of tokens) {
    const priority = SLASH_DISCOVERY_PRIORITY.get(token);
    if (priority !== undefined) {
      return priority;
    }
  }
  return SLASH_DISCOVERY_CATEGORY_PRIORITY[entry.category ?? ""] ?? 250;
}

/**
 * Search text per entry object. The slash menu filters on every keystroke and builds this string for every
 * command in the catalog; entries are immutable records, so the text is built once per entry and reused.
 */
const SEARCH_TEXT_CACHE = new WeakMap<SlashDiscoveryEntry, string>();

export function slashDiscoverySearchText(entry: SlashDiscoveryEntry): string {
  const cached = SEARCH_TEXT_CACHE.get(entry);
  if (cached !== undefined) {
    return cached;
  }
  const text = buildSlashDiscoverySearchText(entry);
  SEARCH_TEXT_CACHE.set(entry, text);
  return text;
}

function buildSlashDiscoverySearchText(entry: SlashDiscoveryEntry): string {
  const flow = slashDiscoveryFlow(entry);
  const guidance = slashDiscoveryGuidance(entry);
  const keywords = slashDiscoveryKeywords(entry);
  return [
    entry.name,
    flow?.id,
    flow?.label,
    flow?.detail,
    entry.category,
    entry.categoryLabel,
    slashDiscoveryCommandPurpose(entry),
    entry.summary,
    entry.usage,
    entry.turnEffect,
    entry.effectLabel,
    entry.safetyLabel,
    ...(entry.aliases ?? []),
    ...keywords,
    ...guidance.examples,
    ...guidance.safeNext,
    ...slashDiscoveryCategorySafeNext(entry),
    ...(entry.examples ?? []),
    ...(entry.safeNext ?? []),
  ].filter((piece): piece is string => piece !== undefined).join(" ").toLowerCase();
}

export function slashDiscoveryCommandPurpose(entry: SlashDiscoveryEntry): string {
  const flow = slashDiscoveryFlow(entry);
  if (flow !== undefined) {
    return `${flow.label}: ${flow.detail}`;
  }
  const categoryPurpose = SLASH_DISCOVERY_CATEGORY_PURPOSE[entry.category ?? ""];
  if (categoryPurpose !== undefined) {
    return `${entry.categoryLabel ?? entry.category}: ${categoryPurpose}`;
  }
  return "Command: run a focused Omega control or workflow action";
}

export function slashDiscoveryFlow(entry: SlashDiscoveryEntry): SlashDiscoveryFlow | undefined {
  for (const token of slashDiscoveryTokens(entry)) {
    const flow = SLASH_DISCOVERY_FLOW_BY_TOKEN[token];
    if (flow !== undefined) {
      return flow;
    }
  }
  return undefined;
}

export function slashDiscoveryGuidance(entry: SlashDiscoveryEntry): SlashDiscoveryGuidance {
  for (const token of slashDiscoveryTokens(entry)) {
    const guidance = SLASH_DISCOVERY_GUIDANCE_BY_TOKEN[token];
    if (guidance !== undefined) {
      return guidance;
    }
  }
  return { examples: [], safeNext: [] };
}

export function slashDiscoveryKeywords(entry: SlashDiscoveryEntry): readonly string[] {
  const keywords: string[] = [];
  for (const token of slashDiscoveryTokens(entry)) {
    keywords.push(...(SLASH_DISCOVERY_KEYWORDS_BY_TOKEN[token] ?? []));
  }
  return [...new Set(keywords)];
}

export function slashDiscoveryCategorySafeNext(entry: SlashDiscoveryEntry): readonly string[] {
  const categorySafeNext = SLASH_DISCOVERY_CATEGORY_SAFE_NEXT[entry.category ?? ""];
  if (categorySafeNext === undefined) {
    return [];
  }
  return uniqueStrings([...categorySafeNext, `/help ${entry.name}`]).slice(0, 3);
}

export function slashDiscoveryFlowGuide(
  flowId: string,
  entries: readonly SlashDiscoveryEntry[],
): SlashDiscoveryFlowGuide | undefined {
  const normalizedFlowId = flowId.replace(/^flow:/, "");
  const flowEntries = entries.filter((entry) => slashDiscoveryFlow(entry)?.id === normalizedFlowId);
  const firstFlow = slashDiscoveryFlow(flowEntries[0] ?? { name: "", summary: "" });
  if (firstFlow === undefined) {
    return undefined;
  }
  const examples = uniqueStrings(flowEntries.flatMap((entry) => {
    const guidance = slashDiscoveryGuidance(entry);
    return entry.examples !== undefined && entry.examples.length > 0 ? entry.examples : guidance.examples;
  })).slice(0, 3);
  const safeNext = uniqueStrings(flowEntries.flatMap((entry) => {
    const guidance = slashDiscoveryGuidance(entry);
    return entry.safeNext !== undefined && entry.safeNext.length > 0 ? entry.safeNext : guidance.safeNext;
  })).slice(0, 3);
  return {
    ...firstFlow,
    commands: uniqueStrings(flowEntries.map((entry) => entry.name)).slice(0, 4),
    examples,
    safeNext,
  };
}

export function slashDiscoveryJourneyGuide(
  entries: readonly SlashDiscoveryEntry[],
  activeTabId?: string,
): SlashDiscoveryJourneyGuide | undefined {
  if (!slashDiscoveryUsesFlowTabs(entries)) {
    return undefined;
  }
  const visibleTokens = new Set(entries.flatMap((entry) => slashDiscoveryTokens(entry)));
  const activeFlowId = activeTabId?.startsWith("flow:")
    ? activeTabId.slice("flow:".length)
    : activeTabId;
  const steps = SLASH_DISCOVERY_JOURNEY_STEPS
    .filter((step) => visibleTokens.has(step.commandToken))
    .map((step) => ({
      ...step,
      active: activeFlowId === step.flowId,
    }));
  if (steps.length < 3) {
    return undefined;
  }
  return {
    summary: "type the task normally; Omega brings in a team of agents when it helps",
    steps,
  };
}

export function slashDiscoverySuggestions<T extends SlashDiscoveryEntry>(
  query: string,
  entries: readonly T[],
  limit: number = 3,
): readonly T[] {
  const normalizedQuery = normalizeSlashDiscoveryToken(query);
  if (normalizedQuery.length < 2 || limit <= 0) {
    return [];
  }
  return entries
    .map((entry, index) => {
      const score = slashDiscoverySuggestionScore(normalizedQuery, entry);
      return score === undefined ? undefined : { entry, index, score };
    })
    .filter((item): item is { readonly entry: T; readonly index: number; readonly score: number } => item !== undefined)
    .sort((a, b) => a.score - b.score || slashDiscoveryRank(a.entry) - slashDiscoveryRank(b.entry) || a.index - b.index)
    .slice(0, limit)
    .map((item) => item.entry);
}

export function slashDiscoveryUsesFlowTabs(entries: readonly SlashDiscoveryEntry[]): boolean {
  if (!hasSlashCommandCenter(entries)) {
    return false;
  }
  const flowIds = new Set<string>();
  for (const entry of entries) {
    const flow = slashDiscoveryFlow(entry);
    if (flow !== undefined) {
      flowIds.add(flow.id);
    }
  }
  return flowIds.size >= 3;
}

function hasSlashCommandCenter(entries: readonly SlashDiscoveryEntry[]): boolean {
  return entries.some((entry) => slashDiscoveryTokens(entry).some((token) => SLASH_DISCOVERY_COMMAND_CENTER_SEEDS.has(token)));
}

/** True when the entry list looks like the real command catalog (vs a small local picker). */
export function slashDiscoveryHasCommandCenter(entries: readonly SlashDiscoveryEntry[]): boolean {
  return hasSlashCommandCenter(entries);
}

function slashDiscoveryTokens(entry: SlashDiscoveryEntry): readonly string[] {
  return [entry.name, ...(entry.aliases ?? [])]
    .map((token) => token.trim().split(/\s+/)[0]?.toLowerCase() ?? "")
    .filter((token) => token.startsWith("/"));
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

/**
 * X-7 — WHAT A TYPO IS ALLOWED TO COST.
 *
 * A command that cannot run must still say what the user probably meant, and the did-you-mean card is
 * where it says it. Measured over 709 one-edit typos of 46 real commands (deletion, doubled letter,
 * adjacent transposition), the previous scorer put the right command first only 35.8% of the time and
 * returned NOTHING AT ALL for 29 of them — `/hlep` `/sotp` `/eixt` `/cdoe` `/omde` `/kyes` `/ivm`.
 *
 * Two causes, both fixed here:
 *
 * 1. Plain Levenshtein charges 2 for an adjacent transposition, and the threshold for a ≤4-character
 *    query is 1. Every single one of those 29 silent cases was a transposition of a short command, so
 *    the distance could never fit under the bar. {@link boundedEditDistance} is now Damerau (optimal
 *    string alignment): swapping two neighbours costs 1, which is what a typo actually costs a typist.
 *
 * 2. Every token scored alike, so a CATEGORY LABEL outranked a command NAME. `/diff`, `/undo`, and
 *    `/review` all carry the label "Workflow and Code", so `/cod` matched their label as closely as it
 *    matched `/code`'s own name — and won on rank. Likewise `/new`'s category "session" beat
 *    `/sessions` for every misspelling of `/sessions`. Identity tokens (name + aliases) now score in a
 *    strictly better band than semantic tokens (category, flow, keywords, summary, usage): the worst
 *    identity match still beats the best semantic one, so a name is never shadowed by a label. Semantic
 *    matching itself is preserved — an intent word like "whatsapp" with no name match still routes.
 */
const SLASH_SUGGESTION_SEMANTIC_PENALTY = 8;

interface SlashSuggestionToken {
  readonly token: string;
  /** True for the command's own name/aliases — the tokens a user is literally trying to type. */
  readonly identity: boolean;
}

function slashDiscoverySuggestionScore(query: string, entry: SlashDiscoveryEntry): number | undefined {
  let best: number | undefined;
  for (const { token, identity } of slashDiscoverySuggestionTokens(entry)) {
    if (token.length < 2) {
      continue;
    }
    const base = slashDiscoveryTokenScore(query, token);
    if (base === undefined) {
      continue;
    }
    const score = identity ? base : base + SLASH_SUGGESTION_SEMANTIC_PENALTY;
    if (best === undefined || score < best) {
      best = score;
    }
  }
  return best;
}

/** Closeness of one token to the query: 0 exact … 7 worst accepted fuzzy match; undefined = no match. */
function slashDiscoveryTokenScore(query: string, token: string): number | undefined {
  if (token === query) {
    return 0;
  }
  if (token.startsWith(query)) {
    return 1;
  }
  // The user typed the command plus something extra (`/mcpp`, `/statuss`) — still clearly that command.
  if (token.length >= 3 && query.startsWith(token)) {
    return 2;
  }
  if (query.length >= 3 && token.includes(query)) {
    return 3;
  }
  const threshold = query.length <= 4 ? 1 : query.length <= 8 ? 2 : 3;
  const distance = boundedEditDistance(query, token, threshold);
  return distance <= threshold ? 4 + distance : undefined;
}

function slashDiscoverySuggestionTokens(entry: SlashDiscoveryEntry): readonly SlashSuggestionToken[] {
  const flow = slashDiscoveryFlow(entry);
  const identityPieces = [entry.name, ...(entry.aliases ?? [])];
  const semanticPieces = [
    flow?.id,
    flow?.label,
    entry.category,
    entry.categoryLabel,
    ...slashDiscoveryKeywords(entry),
    entry.summary,
    entry.usage,
  ].filter((piece): piece is string => piece !== undefined);
  const seen = new Set<string>();
  const tokens: SlashSuggestionToken[] = [];
  const push = (pieces: readonly string[], identity: boolean): void => {
    for (const piece of pieces) {
      const normalizedWhole = normalizeSlashDiscoveryToken(piece);
      // A command's IDENTITY is its whole name, never a fragment of it. Splitting hyphenated names on
      // word boundaries handed `/society_mode` the identity token "society" (an exact match for every
      // misspelling of `/society`) and handed `/workflow-mode` the token "mode", so both shadowed the
      // real commands. Substring scoring still finds "flow" inside "workflow" without the fragments.
      const candidates = identity
        ? [normalizedWhole]
        : [normalizedWhole, ...piece.split(/[^a-z0-9/]+/i).map(normalizeSlashDiscoveryToken)];
      for (const token of candidates) {
        if (token.length === 0 || seen.has(token)) {
          continue;
        }
        seen.add(token);
        tokens.push({ token, identity });
      }
    }
  };
  // Identity first, so a token that is BOTH a name and a summary word keeps its identity band.
  push(identityPieces, true);
  push(semanticPieces, false);
  return tokens;
}

function normalizeSlashDiscoveryToken(value: string): string {
  return value.toLowerCase().replace(/^\//, "").replace(/[^a-z0-9]+/g, "");
}

/**
 * Damerau (optimal string alignment) edit distance, bounded: an adjacent transposition costs 1, not 2.
 * Returns `maxDistance + 1` as soon as the bound is exceeded, so the common "no match" case stays cheap.
 */
function boundedEditDistance(a: string, b: string, maxDistance: number): number {
  if (Math.abs(a.length - b.length) > maxDistance) {
    return maxDistance + 1;
  }
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = current[0]!;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, beforePrevious[j - 2]! + 1);
      }
      current[j] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > maxDistance) {
      return maxDistance + 1;
    }
    beforePrevious = previous;
    previous = current;
  }
  return previous[b.length]!;
}
