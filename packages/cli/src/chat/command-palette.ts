import { slashToken, type ChatSlashPaletteEntry } from "../chat-slash-registry.js";
import {
  CHAT_MAINTAINER_COMMANDS,
  CHAT_RETIRED_COMMANDS,
  chatMaintainerCommandsListed, offeredChatCommands
} from "./command-retirement.js";
import { chatStyle } from "./theme.js";
import {
  buildCommandCenterSummary,
  CHAT_COMMAND_GUIDE_LOOP,
  CHAT_COMMAND_GUIDE_LOOP_TOKENS,
  type ChatCommandCenterSummary
} from "./command-center.js";
import { M1_ACCEPTANCE_WORKFLOW_VERIFICATION } from "./m1-acceptance-verification.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  buildChatReleasePriorityPlan,
  CHAT_RELEASE_PRIORITY_STAGES,
  formatChatReleasePriorityPath
} from "./release-priority.js";
import { renderReleaseV1Quickstart } from "./release-quickstart.js";
import {
  CHAT_SETUP_COMMAND_REFERENCE,
  type ChatSetupCommandReference
} from "./setup-wizard.js";
import {
  CHAT_COMMAND_CATEGORY_LABELS,
  CHAT_COMMAND_CATEGORY_ORDER,
  CHAT_COMMAND_TURN_EFFECT_LABELS,
  CHAT_COMMAND_TURN_EFFECT_ORDER,
  CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS,
  type ChatCommandCategory,
  type ChatCommandTurnEffect
} from "./command-discovery-metadata.js";
import {
  buildSlashCommandPreview,
  type SlashCommandPreview
} from "./tui/slash-command-preview.js";
import {
  buildSlashCommandExecutionCoverage,
  type ChatSlashCommandExecutionCoverage
} from "./slash-command-execution-coverage.js";
import {
  slashDiscoveryFlow,
  slashDiscoveryFlowGuide
} from "./tui/slash-discovery.js";

export type { ChatCommandCategory, ChatCommandTurnEffect } from "./command-discovery-metadata.js";
export {
  CHAT_MAINTAINER_COMMANDS,
  CHAT_MAINTAINER_ENV,
  CHAT_RETIRED_COMMANDS,
  chatMaintainerCommandsListed,
  formatRetiredChatCommandLine,
  isUnlistedByDesignCommand
} from "./command-retirement.js";

export const CHAT_COMMAND_PALETTE: ReadonlyArray<readonly [name: string, description: string]> = [
  ["/home", "where things stand — model, cost, running work"],
  ["/now", "the model, the next step and the running work — /now --debug for the full state"],
  ["/help", "show this command palette"],
  ["/quickstart", "show the first-run terminal quickstart cheatsheet"],
  ["/init", "scan the project + seed project memory of its structure"],
  ["/status", "session glance — id (for resume), model, turns, cost"],
  ["/activity", "show loading states, active-turn queue behavior, and interrupt commands"],
  ["/queue", "show active-turn queued commands and next-turn input (/stop or Esc returns queued items to the composer draft)"],
  ["/actions", "show after-turn copy, review, verify, and handoff shortcuts"],
  ["/sessions", "list this project's resumable sessions (newest first) — /sessions live lists the chats running on this machine"],
  ["/cd", "move this chat to another folder — /cd <dir>; asks for trust there and keeps the history"],
  ["/history", "search or inspect the current transcript — /history [query] · --all <query> searches every saved session"],
  ["/usage", "token, cost, turn, context, and background-task usage"],
  ["/tokens", "token/cost usage alias with context and task counts"],
  ["/health", "full chat health report: session, cost, tools, memory, tasks, realtime"],
  ["/doctor", "health check for provider, config, MCP, sandbox, memory, and tasks"],
  ["/debug", "structured chat runtime snapshot for debugging"],
  ["/config", "show effective non-secret chat config"],
  ["/settings", "show effective settings (alias of /config)"],
  ["/language", "choose the chat language — /language auto|en|es|fr|de|pt-BR|ja|zh-CN"],
  ["/debug-config", "structured config/debug settings snapshot"],
  ["/permissions", "what Omega may do without asking — sandbox, approvals, and granted tools"],
  ["/setup", "first-run setup — check progress, verify, and finish onboarding"],
  ["/release", "ship checklist and release status, with verification evidence (maintainers)"],
  ["/release-notes", "local release notes built from shipped evidence (maintainers)"],
  ["/dogfood", "manual pre-release checklist on a real provider (maintainers)"],
  ["/readiness", "ship-readiness report — /readiness [--json] (maintainers)"],
  ["/progress", "checks left before shipping, and the next commands (maintainers)"],
  ["/blockers", "what's blocking a ship, with exact next commands (maintainers)"],
  ["/terminal-setup", "terminal integration status and setup commands"],
  ["/connect", "connect apps and tools — see what's linked and how to add more"],
  ["/channels", "ways to hand work off — terminal and manual channels"],
  ["/notifications", "notification and presence status for terminal, tasks, and messaging"],
  ["/login", "how to connect a provider — prints the omega login commands (the full-screen terminal opens the sign-in menu)"],
  ["/instructions", "show or reload project instruction sources — /instructions [reload]"],
  ["/trust", "trust this folder so Omega reads its AGENTS.md — /trust reset forgets a saved trust"],
  ["/context", "what's in the chat context now, and how to adjust it"],
  ["/copy-context", "copy the current chat context to paste elsewhere"],
  ["/add", "share a file or folder with the chat — /add <path...>"],
  ["/mention", "pin a workspace file/dir as read-only context — /mention <path...>"],
  ["/read-only", "pin file/dir as read-only context — /read-only <path...>"],
  ["/drop", "remove pinned context — /drop <path|all>"],
  ["/map", "show workspace file map"],
  ["/map-refresh", "refresh and show workspace file map"],
  ["/load", "load a workspace file as the next prompt — /load <path>"],
  ["/save", "save latest assistant reply — /save <path>"],
  ["/ls", "list files through the chat sandbox — /ls [path]"],
  ["/run", "run a governed shell command — /run <command>"],
  ["/test", "run tests through the sandbox — /test [command]"],
  ["/lint", "run lint through the sandbox — /lint [command]"],
  ["/git", "run a governed git command — /git <args>"],
  ["/commit", "ask agent to prepare a governed git commit — /commit [message]"],
  ["/diff", "show recent agent edits from this session"],
  ["/branch", "ask the agent to create/switch a governed git branch — /branch <name> (to branch this conversation, use /fork)"],
  ["/workflows", "list saved workflows and their last runs; /workflows help to save or fix one"],
  ["/simplify", "simplify code with a governed cleanup workflow — /simplify [target]"],
  ["/verify", "build a command-only verification plan - /verify [target]"],
  ["/todos", "to-do list built from this session's checks and tasks (maintainers)"],
  ["/copy", "copy the latest assistant reply — /copy <n> picks an earlier one (TUI: pager entry n); /copy code [n] copies one code block"],
  ["/paste", "paste clipboard contents into the next prompt"],
  ["/voice", "set up voice prompt input — terminal system dictation; web microphone button with OMEGA_SPEECH_BASE_URL"],
  ["/last", "show the latest assistant response"],
  ["/review", "code-review a diff — /review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]"],
  ["/code-review", "code-review a diff — /code-review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]"],
  ["/pr-comments", "show PR review-comment inspection commands — /pr-comments [pr]"],
  ["/security-review", "security-review a diff — /security-review [--uncommitted|--staged|--base|--commit <ref>|scope]"],
  ["/eval", "score the last reply against a deterministic judge — /eval <contains|exact|regex> <text>"],
  ["/forge", "show runtime tool-forge status + how to enable it (--forge-tools)"],
  ["/tour", "take a 2-minute guided tour of what omega can do — /tour [step]"],
  ["/getstarted", "interactive first-run wizard — pick a model, index the project, see connectors"],
  // GATE-CT-008 — the palette summary is a CONSTANT and cannot know how this session resolved, so it
  // must not name one. `/browser` reports the resolved answer.
  ["/browser", "show the governed browser tools the agent can drive (Chromium — /browser says headless or visible)"],
  ["/ask", "ask/read-only mode prompt — /ask <question>"],
  ["/code", "implementation mode prompt — /code <task>"],
  ["/architect", "architecture/planning prompt — /architect <problem>"],
  ["/route", "choose how the next task runs — quick answer or a team of agents"],
  ["/workflow", "show repeatable terminal workflow recipes — /workflow [context-diff|m1|list]"],
  ["/new", "start a fresh chat (memory stays)"],
  ["/rewind", "remove recent conversation turns (files untouched) — /rewind [turns] [--conversation|--files|--both] [--include-unscoped] [--dry-run]; file restores ask first, /redo re-applies"],
  ["/retry", "rerun the latest user request as a new model turn"],
  // OMEGA-QA-012 — the durable-task scheduler is a real TUI command (tui/slash.ts routes it to the
  // local scheduler), but it was absent from this palette and listed as discovery-hidden, so
  // `/help schedule` and `/help remind` found nothing. Keywords: schedule, remind, later, repeat.
  ["/schedule", "run a prompt later, on a repeat, or as a reminder — /schedule in 5m <prompt> · every 1h <prompt> · at <iso> <prompt> · list · cancel <id>"],
  ["/clear", "clear chat context; use /cls or /clear screen for screen-only clearing"],
  ["/undo", "revert the agent's most recent file edit this session"],
  ["/redo", "re-apply the most recently undone edit"],
  ["/tools", "what I can do — governed tools + risk (built-in + MCP)"],
  ["/capabilities", "one governed inventory for tools, MCP, apps, plugins, and skills"],
  ["/components", "inspect built-in component wiring (maintainers)"],
  ["/autonomy", "autonomous components and safety rails wired into this chat"],
  ["/framework", "framework internals — memory, tools, agents, realtime (maintainers)"],
  ["/platforms", "see which features work here vs in other tools"],
  ["/realtime", "live session events — list, replay, stats; network only with explicit --live or --probe"],
  ["/agents", "see the agents working for you and what each can do"],
  ["/society", "inspect or propose a team of agents — form does not launch; live toggle is /society-mode"],
  ["/tasks", "list background tasks and their latest results"],
  ["/task-tree", "run or inspect a long task as a plan a team of agents works through"],
  ["/resume-task", "resume a stalled background task — /resume-task <id>"],
  ["/continue-task", "send a follow-up to a background task — /continue-task <id> <message>"],
  ["/workflow-approve", "approve or reject a saved workflow waiting in the background — /workflow-approve <task-id>"],
  ["/cancel-task", "cancel a background task — /cancel-task <id>"],
  ["/task", "show one background task's result — /task <id>"],
  ["/merge-task", "bring a background task's result into this chat — /merge-task <id>"],
  ["/scripts", "code scripts: on, list, inspect or cancel runs — /scripts [on|list|inspect <runId|row number|last>|cancel <runId>]"],
  ["/ps", "process view of active chat/background work"],
  ["/background", "start an agent working in the background — /background [researcher|coder] <task>"],
  ["/deep-research", "start a cited research brief in the background — /deep-research <question>"],
  ["/feedback", "record operator feedback for this session — /feedback <note>"],
  ["/share", "share this chat as a read-only, redacted local page and link — /share · /share list · /share revoke <id>"],
  ["/bug", "record a local bug report — /bug <summary>"],
  ["/raw", "toggle raw text formatting (not answer-check timing) — /raw [on|off]"],
  ["/verbose", "toggle expanded tool/detail rendering - /verbose [on|off]"],
  ["/fast", "toggle the model's fast tier where it has one (else low-effort steering) - /fast [on|off|status]"],
  ["/effort", "show or set reasoning effort for this model - /effort [low|medium|high|xhigh|max]"],
  ["/personality", "set response personality — /personality <style|default>"],
  ["/output-style", "set response output style — /output-style <style|default>"],
  ["/goal", "set or show active session goal — /goal <goal|clear>"],
  ["/side", "add side-channel instruction carried into future turns — /side <note>"],
  ["/btw", "ask a quick side question; the answer is not added to the conversation — /btw <question>"],
  ["/handoff", "package this session for another person or later pickup"],
  ["/recap", "recap what happened this session"],
  ["/export", "export the current transcript as markdown — /export [workspace-relative-file]"],
  ["/fork", "fork this transcript into a new resumable session — /fork [session-id]"],
  ["/checkpoint-fresh", "checkpoint this task and continue in a fresh session from a compact brief"],
  ["/archive", "archive/checkpoint this session transcript"],
  // GATE-TUI-001/004 — both commands are REGISTERED and answer correctly, but had no palette entry,
  // so the menu's entry list did not know them: typing either opened `No command /x — did you mean:`
  // about a command that works. Summaries copied from the registered definitions
  // (`changelog-surface.ts`, `session-lifecycle-surface.ts`) so catalog and registry read alike.
  ["/changelog", "what changed in this build — /changelog [all|<version>]"],
  // Not copied verbatim from `privacy-surface.ts`: the palette forbids internal vocabulary
  // (command-palette.test.ts bans "posture" among others), so this says the same thing in the
  // words a first-day user reads.
  ["/privacy", "what Omega stores on this machine and where; toggle opt-in diagnostics (/privacy diagnostics on)"],
  ["/profiles", "named tenants — separate credentials, budget, memory (one local user; not a security boundary); /profiles [new|use|budget|connection|export]"],
  ["/offload", "hand this session to the personal service to run without a terminal — /offload <task> | confirm | list | review [id]"],
  ["/cloud", "queue this session for an E2B or Daytona sandbox; runs only when a runner is armed — /cloud <task>"],
  ["/delete", "clear this session transcript — requires /delete confirm"],
  ["/resume", "load another session transcript into this chat — /resume <n|session-id> · omega chat --continue reopens the last"],
  ["/title", "set or show the session title — /title <title|clear>"],
  ["/mode", "what Omega can do without asking — /mode [default|auto-edit|plan|full-access]"],
  ["/theme", "set terminal theme mode — /theme auto|plain|color"],
  ["/features", "list or toggle Omega features — /features [list|show|set|reset]"],
  ["/sandbox", "active workspace sandbox status — /sandbox [status|on|off]"],
  ["/statusline", "toggle compact statusline metadata — /statusline [on|off]"],
  ["/agent", "choose which agent handles your prompts — /agent [main|researcher|coder]"],
  ["/apps", "apps and integrations visible to this chat"],
  ["/plugins", "installed plugins and extensions"],
  ["/hooks", "active safety and runtime hooks"],
  ["/ide", "editor/IDE bridge status"],
  ["/keymap", "show the keymap preference — line mode has no vim editing; /keymap vim|default works in the full-screen terminal"],
  ["/vim", "show the vim-keys preference — line mode has no vim editing; /vim on|off works in the full-screen terminal"],
  ["/sandbox-add-read-dir", "record an extra read directory request — /sandbox-add-read-dir <path>"],
  ["/add-dir --write", "grant an extra repository write root for this session — /add-dir --write <path>"],
  ["/approve", "approve a shell command prefix for this session — /approve <command>"],
  ["/logout", "how to log out of connected providers"],
  ["/import", "import a file, or copy settings from another AI CLI - /import <path|status>"],
  ["/skills", "inspect skills, tools, sources, and load status"],
  ["/mcp", "MCP servers, bridged tools, and safe control guidance"],
  ["/resources", "MCP resources available (no servers contacted)"],
  ["/prompts", "MCP prompt templates available (no servers contacted)"],
  ["/model", "show or switch the model mid-session — /model <name>"],
  ["/models", "show model/provider and how to switch"],
  ["/compact", "fold older turns into a summary — /compact [instructions]"],
  ["/delegate", "hand a task to a focused sub-agent — /delegate <researcher|coder> <task>"],
  ["/plan", "dependency-aware, reviewable plan — /plan <goal> [--draft]; runs independent waves with gates; /plan resume · /plan retry [step] · /plan show"],
  ["/memory", "what Omega remembers in this project — search and audit (scoped, fail-closed)"],
  ["/learned", "saved project conventions, with provenance"],
  ["/correct", "submit a convention to the model"],
  ["/audit", "provenance + op-history for a record id (/audit <id>)"],
  ["/rollback", "preview or retract a stored convention — /rollback <id> --dry-run"],
  ["/why", "causal attribution for the last turn + advisory rollback proposal"],
  ["/cost", "session token + USD total"],
  ["/stop", "stop the active turn or session cleanly; queued messages are returned to the composer draft and transcript stays preserved"],
  ["/exit", "end the session (or Ctrl-D / EOF)"]
];

/**
 * TUI-B09 (X19, plan item "catalog entry for /trust added by B08 (X15)") — the words of the `/trust` line.
 * The full-screen `/trust` (TUI-B08) lists itself from TUI_NATIVE_COMMANDS in these words; this line joins
 * {@link CHAT_COMMAND_PALETTE} only when line mode answers `/trust` too, since a catalog line with no handler
 * is the dead end this batch removes. Line mode answers `/trust` (`directory-trust-line-command.ts`), so the line is in it.
 */
export const CHAT_TRUST_COMMAND_PALETTE_ENTRY = [
  "/trust",
  "trust this folder so Omega reads its AGENTS.md — /trust reset forgets a saved trust"
] as const;

const CHAT_COMMAND_DEFAULT_DISCOVERY_TOKENS = [
  "/home",
  "/now",
  "/quickstart",
  "/voice",
  "/help",
  "/actions",
  "/setup",
  "/components",
  "/activity",
  "/commands",
  "/release",
  "/dogfood",
  "/status",
  "/queue",
  "/terminal-setup",
  "/statusline",
  "/context",
  "/add",
  "/mention",
  "/read-only",
  "/copy-context",
  "/connect",
  "/channels",
  "/notifications",
  "/capabilities",
  "/tools",
  "/mcp",
  "/resources",
  "/prompts",
  "/permissions",
  "/workflows",
  "/todos",
  "/verify",
  "/run",
  "/test",
  "/diff",
  "/review",
  "/undo",
  "/framework",
  "/readiness",
  "/progress",
  "/blockers",
  "/handoff",
  "/recap",
  "/sessions"
] as const;

// `/schedule` deliberately absent: it is a real local command (OMEGA-QA-012), not a hosted stub.
const CHAT_COMMAND_DISCOVERY_HIDDEN_TOKENS = new Set([
  "/advisor",
  "/insights",
  "/radio",
  "/loop",
  "/proactive",
  "/batch",
  "/cloud",
  "/install-github-app",
  "/web-setup",
  "/messaging-setup",
  "/install-slack-app",
  "/remote-env",
  "/desktop",
  "/app",
  "/teleport",
  "/tp",
  "/remote-control",
  "/rc",
  "/mobile",
  "/ios",
  "/android",
  "/remote",
  "/remotes",
  "/run-skill-generator",
  "/routines",
  "/ultraplan",
  "/autofix-pr",
  "/ultrareview",
  // TUI-B09 (X19): registered, but not offered. `/retry-start` only means something on the blocked-startup
  // screen, which lists it itself; `/connectors` and `/webhooks` work only when chat is attached to a managed
  // workspace, and that session lists them from tui/slash.ts REMOTE_MANAGED_COMMANDS.
  "/retry-start",
  "/connectors",
  "/webhooks"
]);

const CHAT_COMMAND_DISCOVERY_OUTCOME_ORDER = [
  "start",
  "now",
  "setup",
  "route",
  "society",
  "tasks",
  "memory",
  "tools",
  "connect",
  "realtime",
  "safety",
  "work",
  "handoff"
] as const;

export interface ChatCommandPaletteRenderOptions {
  readonly json?: boolean;
  readonly showAll?: boolean;
  readonly query?: string;
  readonly category?: ChatCommandCategory;
  readonly invalidCategory?: string;
  readonly turnEffect?: ChatCommandTurnEffect;
  readonly invalidTurnEffect?: string;
  readonly color?: boolean;
  /**
   * Commands the calling surface runs itself (the full-screen TUI's own commands). They are listed and
   * looked up like the built-ins, and a surface command replaces a built-in of the same name, because on
   * that surface the typed name runs the surface's handler, not the line-mode one.
   */
  readonly surfaceCommands?: readonly ChatSurfaceCommand[];
}

/** A command the calling surface handles itself, described in the words that surface uses. */
export interface ChatSurfaceCommand {
  readonly name: string;
  readonly summary: string;
  readonly aliases?: readonly string[];
  readonly usage?: string;
  readonly acceptsArgs?: boolean;
  readonly category?: ChatCommandCategory;
  readonly turnEffect?: ChatCommandTurnEffect;
}

export interface ChatCommandPaletteRecord {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly usage: string;
  readonly acceptsArgs: boolean;
  readonly source: "builtin" | "extension";
  readonly category: ChatCommandCategory;
  readonly categoryLabel: string;
  readonly turnEffect: ChatCommandTurnEffect;
  readonly effectLabel: string;
  readonly safetyLabel: string;
  readonly learning: SlashCommandPreview;
  readonly examples?: readonly string[];
  readonly safeNext?: readonly string[];
  readonly nextSteps?: readonly string[];
  readonly safety?: readonly string[];
  readonly notes?: readonly string[];
  readonly quickstart?: ChatCommandQuickstartMetadata;
  readonly setupReference?: ChatSetupCommandReference;
}

export interface ChatCommandActionDetails {
  readonly examples?: readonly string[];
  readonly safeNext?: readonly string[];
  readonly nextSteps?: readonly string[];
  readonly safety?: readonly string[];
  readonly notes?: readonly string[];
}

export interface ChatCommandQuickstartMetadata {
  readonly phase: "M-1";
  readonly label: string;
  readonly role: string;
  readonly commands: readonly string[];
  readonly releaseProof?: ChatCommandReleaseProofMetadata;
}

export interface ChatCommandQuickstartSummary {
  readonly protocol: "omega-chat-command-quickstart/v0";
  readonly firstReleasableChatPhase: {
    readonly phase: "M-1";
    readonly label: string;
    readonly scope: "inspection-path";
    readonly modelTurn: false;
    readonly summary: string;
    readonly commands: readonly string[];
    readonly visibleCommands: readonly string[];
    readonly releaseProof: ChatCommandReleaseProofMetadata;
  };
}

export interface ChatCommandReleaseProofMetadata {
  readonly command: "/release --json";
  readonly receiptProtocol: "omega-chat-m1-release/v0";
  readonly verificationProtocol: "omega-chat-m1-release-verification/v0";
  readonly path: "release.verification";
  readonly checklistCommand: "/release checklist --json";
  readonly checklistProtocol: "omega-chat-m1-release-checklist/v0";
  readonly checklistPath: "releaseChecklist";
  readonly runCommand: "/release run --json";
  readonly runProtocol: "omega-chat-m1-release-run/v0";
  readonly runPath: "releaseRun";
  readonly evidenceCommand: "/release evidence --json";
  readonly evidenceProtocol: "omega-chat-m1-release-run-artifact-inspection/v0";
  readonly evidencePath: "releaseRunArtifact";
  readonly packageCommand: "/release package --json";
  readonly packageProtocol: "omega-chat-m1-release-package/v0";
  readonly packagePath: "releasePackage";
  readonly packageProofCommand: "/release package-proof --json";
  readonly packageProofProtocol: "omega-chat-m1-release-package-proof/v0";
  readonly packageProofPath: "releasePackageProof";
  readonly packageEvidenceCommand: "/release package-evidence --json";
  readonly packageEvidenceProtocol: "omega-chat-m1-release-package-proof-artifact-inspection/v0";
  readonly packageEvidencePath: "releasePackageProofArtifact";
  readonly notesCommand: "/release notes --json";
  readonly notesProtocol: "omega-chat-m1-release-notes/v0";
  readonly notesPath: "releaseNotes";
  readonly handoffPackageProtocol: "omega-chat-m1-release-handoff-package/v0";
  readonly handoffPackagePath: "release.handoffPackage";
  readonly releasePackageSequence: ChatCommandReleasePackageSequenceMetadata;
  readonly description: string;
}

export interface ChatCommandReleasePackageSequenceMetadata {
  readonly protocol: "omega-chat-m1-release-package-sequence/v0";
  readonly command: "/release package --json";
  readonly path: "releasePackage.finalSequence";
  readonly commands: readonly [
    "/release run --json",
    "/release evidence --json",
    "/release package --json",
    "/release package-proof --json",
    "/release package-evidence --json",
    "/copy-context --json",
    "/handoff --json",
    "/sessions --json",
    "/channels --json",
    "/notifications --json"
  ];
  readonly afterRunProofCommand: "/release package --json";
  readonly runnerDisposition: "after-run-proof";
}

export interface ChatCommandCoverageCount {
  readonly total: number;
  readonly visible: number;
}

export interface ChatCommandCoverageBucket<T extends string = string> extends ChatCommandCoverageCount {
  readonly id: T;
  readonly label: string;
}

export interface ChatCommandCoverageFilters {
  readonly query?: string;
  readonly outcome?: { readonly id: string; readonly label: string };
  readonly category?: { readonly id: ChatCommandCategory; readonly label: string };
  readonly effect?: { readonly id: ChatCommandTurnEffect; readonly label: string };
  readonly invalidCategory?: string;
  readonly invalidTurnEffect?: string;
}

export interface ChatCommandCoverageSummary {
  readonly protocol: "omega-chat-command-coverage/v0";
  readonly status: "complete" | "filtered" | "invalid-filter";
  readonly inventory: ChatCommandCoverageCount;
  readonly aliases: ChatCommandCoverageCount;
  readonly acceptsArgs: ChatCommandCoverageCount;
  readonly commandOnly: ChatCommandCoverageCount;
  readonly modelBacked: ChatCommandCoverageCount;
  readonly learnability: ChatCommandLearnabilityCoverage;
  readonly execution: ChatSlashCommandExecutionCoverage;
  readonly sources: readonly ChatCommandCoverageBucket<"builtin" | "extension">[];
  readonly categories: readonly ChatCommandCoverageBucket<ChatCommandCategory>[];
  readonly effects: readonly ChatCommandCoverageBucket<ChatCommandTurnEffect>[];
  readonly filters: ChatCommandCoverageFilters;
  readonly next: readonly string[];
}

export type ChatCommandLearnabilityCriterionId =
  | "category"
  | "usage"
  | "turn-effect"
  | "safety"
  | "preview-card"
  | "try-example"
  | "safe-next";

export interface ChatCommandLearnabilityCriterion {
  readonly id: ChatCommandLearnabilityCriterionId;
  readonly label: string;
  readonly total: number;
  readonly passed: number;
  readonly missing: readonly string[];
}

export interface ChatCommandLearnabilityCoverage {
  readonly protocol: "omega-chat-command-learnability-coverage/v0";
  readonly releaseGate: "REL2-slash-command-learning";
  readonly status: "complete" | "incomplete";
  readonly criteria: readonly ChatCommandLearnabilityCriterion[];
}

export interface ChatCommandDiscoveryTabSummary {
  readonly protocol: "omega-chat-command-tabs/v0";
  readonly outcomes: readonly ChatCommandDiscoveryOutcomeTab[];
  readonly categories: readonly ChatCommandDiscoveryFilterTab<ChatCommandCategory>[];
  readonly effects: readonly ChatCommandDiscoveryFilterTab<ChatCommandTurnEffect>[];
  readonly next: readonly string[];
}

export interface ChatCommandDiscoveryOutcomeTab {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly total: number;
  readonly visible: number;
  readonly commands: readonly string[];
  readonly examples: readonly string[];
  readonly safeNext: readonly string[];
  readonly filterCommand: string;
}

export interface ChatCommandDiscoveryFilterTab<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly total: number;
  readonly visible: number;
  readonly filterCommand: string;
}

export interface ChatCommandCheatsheetSection {
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly string[];
  readonly setupReference?: ChatSetupCommandReference;
  readonly proof?: ChatCommandCheatsheetProof;
}

export interface ChatCommandCheatsheetProof {
  readonly protocol: "omega-chat-command-cheatsheet-proof/v0";
  readonly source: "m1-acceptance";
  readonly verificationCatalog: "chat/m1-acceptance-verification.ts";
  readonly commands: readonly string[];
  readonly guideAliases: readonly string[];
  readonly releaseProof: ChatCommandReleaseProofMetadata;
  readonly queue: {
    readonly command: "/readiness --json";
    readonly path: "readiness.acceptanceRun.commandQueue";
    readonly description: string;
  };
  readonly evidenceCommands: readonly string[];
  readonly passCriteria: readonly string[];
  readonly next: readonly string[];
}

export interface ChatCommandHomeRow {
  readonly name: string;
  readonly displayCommand: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly usage: string;
  readonly category: ChatCommandCategory;
  readonly categoryLabel: string;
  readonly turnEffect: ChatCommandTurnEffect;
  readonly effectLabel: string;
  readonly safetyLabel: string;
  readonly examples?: readonly string[];
  readonly safeNext?: readonly string[];
}

export interface ChatCommandHomeSection {
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly ChatCommandHomeRow[];
}

export interface ChatCommandHomeSummary {
  readonly protocol: "omega-chat-command-home/v0";
  readonly modelTurn: false;
  readonly commandCenter: ChatCommandCenterSummary;
  readonly inventory: ChatCommandCoverageCount;
  readonly tabs: ChatCommandDiscoveryTabSummary;
  readonly sections: readonly ChatCommandHomeSection[];
  readonly effectLabels: readonly ChatCommandHomeEffectLabel[];
  readonly next: readonly string[];
}

export interface ChatCommandHomeEffectLabel {
  readonly id: ChatCommandTurnEffect;
  readonly label: string;
  readonly safetyLabel: string;
  readonly startsModelTurn: boolean;
}

export interface ChatUnknownSlashCommandRenderOptions {
  readonly json?: boolean;
  /** When true, suggest only commands present in the caller's active `palette` instead of the full global palette. */
  readonly activePaletteOnly?: boolean;
}

interface ChatCommandPaletteRecordBuildOptions {
  readonly includeHidden?: boolean;
  /**
   * OT-FIX-TUI-1-d: keep the maintainer commands whatever OMEGA_MAINTAINER says. For code that reads a typed
   * line (the active-turn queue, the full-screen composer's known names), never for a list a user is offered.
   */
  readonly includeMaintainer?: boolean;
}

interface ResolvedCommandOutcomeFilter {
  readonly id: string;
  readonly label: string;
}

interface HostedBackendUnavailableCommand {
  readonly token: string;
  readonly label: string;
  readonly requirement?: "hosted-backend" | "external-integration";
  readonly alternatives: readonly string[];
  readonly inspectCommand: string;
}

const HOSTED_BACKEND_UNAVAILABLE_COMMANDS: readonly HostedBackendUnavailableCommand[] = [
  {
    token: "/advisor",
    label: "hosted advisor/second-model workflow",
    alternatives: ["/models --json", "/agents --json", "/effort high"],
    inspectCommand: "/platforms advisor --json"
  },
  {
    token: "/insights",
    label: "hosted insights dashboard",
    alternatives: ["/handoff --json", "/memory --json", "/health --json", "/sessions --json"],
    inspectCommand: "/platforms insights --json"
  },
  {
    token: "/radio",
    label: "hosted broadcast/status workflow",
    alternatives: ["/handoff --json", "/feedback <note>", "/copy-context --json"],
    inspectCommand: "/platforms radio --json"
  },
  {
    token: "/loop",
    label: "hosted loop/routine automation",
    alternatives: ["/schedule every <interval> <prompt>", "/goal <condition>", "/tasks --json", "/background researcher <task>"],
    inspectCommand: "/platforms loop --json"
  },
  {
    token: "/proactive",
    label: "hosted loop/routine automation",
    alternatives: ["/goal <condition>", "/tasks --json", "/background researcher <task>"],
    inspectCommand: "/platforms loop --json"
  },
  {
    token: "/batch",
    label: "hosted batch orchestration",
    alternatives: ["/agents --json", "/society plan --json", "/background coder <task>", "/tasks --json"],
    inspectCommand: "/platforms batch --json"
  },
  {
    token: "/cloud",
    label: "hosted cloud task launch",
    alternatives: ["/background coder <task>", "/background researcher <task>", "/tasks --json"],
    inspectCommand: "/platforms cloud --json"
  },
  {
    token: "/install-github-app",
    label: "external GitHub app setup",
    requirement: "external-integration",
    alternatives: ["/pr-comments --json", "/review", "/code-review", "/apps --json"],
    inspectCommand: "/platforms install-github-app --json"
  },
  {
    token: "/web-setup",
    label: "external hosted web setup",
    alternatives: ["/login --json", "/apps --json", "/plugins --json", "/doctor --json"],
    inspectCommand: "/platforms web-setup --json"
  },
  {
    token: "/messaging-setup",
    label: "external messaging app setup",
    requirement: "external-integration",
    alternatives: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"],
    inspectCommand: "/platforms messaging-setup --json"
  },
  {
    token: "/install-slack-app",
    label: "external messaging app setup",
    requirement: "external-integration",
    alternatives: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"],
    inspectCommand: "/platforms messaging-setup --json"
  },
  {
    token: "/remote-env",
    label: "hosted cloud-agent environment setup",
    alternatives: ["/models --json", "/setup questions --json", "/setup plan --json", "/setup verify --json"],
    inspectCommand: "/platforms remote-env --json"
  },
  {
    token: "/desktop",
    label: "desktop app continuation",
    requirement: "external-integration",
    alternatives: ["/export --json", "/copy-context --json", "/handoff --json", "/sessions --json"],
    inspectCommand: "/platforms desktop --json"
  },
  {
    token: "/app",
    label: "desktop app continuation",
    requirement: "external-integration",
    alternatives: ["/export --json", "/copy-context --json", "/handoff --json", "/sessions --json"],
    inspectCommand: "/platforms desktop --json"
  },
  {
    token: "/teleport",
    label: "hosted web-to-terminal continuation",
    alternatives: ["/sessions --json", "/resume <session-id>", "/handoff --json"],
    inspectCommand: "/platforms teleport --json"
  },
  {
    token: "/tp",
    label: "hosted web-to-terminal continuation",
    alternatives: ["/sessions --json", "/resume <session-id>", "/handoff --json"],
    inspectCommand: "/platforms teleport --json"
  },
  {
    token: "/remote-control",
    label: "hosted remote-control surface",
    alternatives: ["/activity --json", "/tasks --json", "/handoff --json"],
    inspectCommand: "/platforms remote-control --json"
  },
  {
    token: "/rc",
    label: "hosted remote-control surface",
    alternatives: ["/activity --json", "/tasks --json", "/handoff --json"],
    inspectCommand: "/platforms remote-control --json"
  },
  {
    token: "/mobile",
    label: "mobile app continuation",
    requirement: "external-integration",
    alternatives: ["/copy-context --json", "/export --json", "/handoff --json"],
    inspectCommand: "/platforms mobile --json"
  },
  {
    token: "/ios",
    label: "mobile app continuation",
    requirement: "external-integration",
    alternatives: ["/copy-context --json", "/export --json", "/handoff --json"],
    inspectCommand: "/platforms mobile --json"
  },
  {
    token: "/android",
    label: "mobile app continuation",
    requirement: "external-integration",
    alternatives: ["/copy-context --json", "/export --json", "/handoff --json"],
    inspectCommand: "/platforms mobile --json"
  },
  {
    token: "/remote",
    label: "remote app-server handoff",
    alternatives: ["/handoff --json", "/sessions --json", "/activity --json"],
    inspectCommand: "/platforms remote --json"
  },
  {
    token: "/remotes",
    label: "remote app-server handoff",
    alternatives: ["/handoff --json", "/sessions --json", "/activity --json"],
    inspectCommand: "/platforms remote --json"
  },
  {
    token: "/run-skill-generator",
    label: "hosted skill-generation workflow",
    alternatives: ["/skills --json", "/plan <skill goal>", "/review <skill goal>"],
    inspectCommand: "/platforms run-skill-generator --json"
  },
  {
    token: "/schedule",
    label: "hosted schedule/routine automation",
    alternatives: ["/goal <condition>", "/tasks --json", "/background researcher <task>"],
    inspectCommand: "/platforms schedule --json"
  },
  {
    token: "/routines",
    label: "hosted schedule/routine automation",
    alternatives: ["/schedule every <interval> <prompt>", "/schedule list", "/tasks --json"],
    inspectCommand: "/platforms routines --json"
  },
  {
    token: "/ultraplan",
    label: "hosted cloud planning workflow",
    alternatives: ["/plan <goal>", "/architect <problem>", "/workflows --json"],
    inspectCommand: "/platforms ultraplan --json"
  },
  {
    token: "/autofix-pr",
    label: "hosted PR autofix workflow",
    alternatives: ["/pr-comments --json", "/code-review", "/review", "/test", "/lint"],
    inspectCommand: "/platforms autofix-pr --json"
  },
  {
    token: "/ultrareview",
    label: "hosted ultra-review workflow",
    alternatives: ["/code-review", "/review", "/security-review", "/pr-comments --json"],
    inspectCommand: "/platforms ultrareview --json"
  }
];

const FIRST_RELEASABLE_CHAT_PHASE_LABEL = "First releasable chat-layer phase inspection path";
const CHAT_M1_RELEASE_PACKAGE_SEQUENCE_METADATA: ChatCommandReleasePackageSequenceMetadata = {
  protocol: "omega-chat-m1-release-package-sequence/v0",
  command: "/release package --json",
  path: "releasePackage.finalSequence",
  commands: [
    "/release run --json",
    "/release evidence --json",
    "/release package --json",
    "/release package-proof --json",
    "/release package-evidence --json",
    ...CHAT_MANUAL_HANDOFF_COMMANDS
  ],
  afterRunProofCommand: "/release package --json",
  runnerDisposition: "after-run-proof"
};

const CHAT_M1_RELEASE_PROOF_METADATA: ChatCommandReleaseProofMetadata = {
  command: "/release --json",
  receiptProtocol: "omega-chat-m1-release/v0",
  verificationProtocol: "omega-chat-m1-release-verification/v0",
  path: "release.verification",
  checklistCommand: "/release checklist --json",
  checklistProtocol: "omega-chat-m1-release-checklist/v0",
  checklistPath: "releaseChecklist",
  runCommand: "/release run --json",
  runProtocol: "omega-chat-m1-release-run/v0",
  runPath: "releaseRun",
  evidenceCommand: "/release evidence --json",
  evidenceProtocol: "omega-chat-m1-release-run-artifact-inspection/v0",
  evidencePath: "releaseRunArtifact",
  packageCommand: "/release package --json",
  packageProtocol: "omega-chat-m1-release-package/v0",
  packagePath: "releasePackage",
  packageProofCommand: "/release package-proof --json",
  packageProofProtocol: "omega-chat-m1-release-package-proof/v0",
  packageProofPath: "releasePackageProof",
  packageEvidenceCommand: "/release package-evidence --json",
  packageEvidenceProtocol: "omega-chat-m1-release-package-proof-artifact-inspection/v0",
  packageEvidencePath: "releasePackageProofArtifact",
  notesCommand: "/release notes --json",
  notesProtocol: "omega-chat-m1-release-notes/v0",
  notesPath: "releaseNotes",
  handoffPackageProtocol: "omega-chat-m1-release-handoff-package/v0",
  handoffPackagePath: "release.handoffPackage",
  releasePackageSequence: CHAT_M1_RELEASE_PACKAGE_SEQUENCE_METADATA,
  description: "read the M-1.R0 no-execution release verification proof contract"
};

const FIRST_RELEASABLE_CHAT_PHASE_INSPECTION_PATH: readonly string[] = [
  CHAT_M1_RELEASE_PROOF_METADATA.command,
  CHAT_M1_RELEASE_PROOF_METADATA.checklistCommand,
  CHAT_M1_RELEASE_PROOF_METADATA.runCommand,
  CHAT_M1_RELEASE_PROOF_METADATA.evidenceCommand,
  CHAT_M1_RELEASE_PROOF_METADATA.packageCommand,
  CHAT_M1_RELEASE_PROOF_METADATA.packageProofCommand,
  CHAT_M1_RELEASE_PROOF_METADATA.packageEvidenceCommand,
  CHAT_M1_RELEASE_PROOF_METADATA.notesCommand,
  "/components --json",
  "/framework --json",
  "/readiness --json",
  "/progress --json",
  "/blockers --json"
];

const FIRST_RELEASABLE_CHAT_PHASE_RELEASE_SHORTCUTS: readonly string[] = [
  "/release",
  "/ship",
  "/m1-release",
  "/release-status"
];

const FRAMEWORK_INTEGRATION_INSPECTION_PATH: readonly string[] = [
  "/components --json",
  "/capabilities --json",
  "/tools --json",
  "/mcp list --json",
  "/resources --json",
  "/prompts registry --json",
  "/permissions --json"
];

const RELEASE_TODAY_TERMINAL_CHAT_PATH: readonly string[] = [
  "/now --json",
  "/onboarding --json",
  "/components --json",
  "/activity --json",
  "/queue --json",
  "/actions --json",
  "/commands --json",
  "/release checklist --json",
  "/release run --json",
  "/release evidence --json",
  "/dogfood --json",
  "/copy-context --json",
  "/handoff --json"
];

const CHAT_COMMAND_QUICKSTART_BY_NAME: Partial<Record<string, ChatCommandQuickstartMetadata>> = {
  "/release": firstReleasableChatPhaseRole("release status, feature matrix, deployment readiness, checklist, run, persisted evidence, package verdict, package proof, package evidence, and notes proof contract", CHAT_M1_RELEASE_PROOF_METADATA),
  "/dogfood": firstReleasableChatPhaseRole("manual real-provider TTY release gate"),
  "/components": firstReleasableChatPhaseRole("component versions/routes inventory"),
  "/framework": firstReleasableChatPhaseRole("framework surface inspection"),
  "/readiness": firstReleasableChatPhaseRole("phase readiness receipt"),
  "/progress": firstReleasableChatPhaseRole("checks-left receipt"),
  "/blockers": firstReleasableChatPhaseRole("blocking-check receipt")
};

const CHAT_COMMAND_SETUP_REFERENCE_BY_NAME: Partial<Record<string, ChatSetupCommandReference>> = {
  "/setup": CHAT_SETUP_COMMAND_REFERENCE
};

const CHAT_COMMAND_ACTION_DETAILS_BY_NAME: Partial<Record<string, ChatCommandActionDetails>> = {
  "/now": {
    examples: [
      "/now",
      "/now --debug",
      "/now --json",
      "/today --json",
      "/next-step"
    ],
    safeNext: [
      "/setup wizard",
      "/context next --json",
      "/activity --json",
      "/components --json",
      "/actions --json",
      "/release checklist --json",
      "/copy-context --json"
    ],
    nextSteps: [
      "Use it as the release cockpit when you need one deterministic next command.",
      "Run the listed lane command explicitly for setup, context, live terminal state, components, after-turn actions, messaging handoff, release proof, or handoff."
    ],
    safety: [
      "Receipt-only: it does not execute commands, run shell, call network, write files, open OAuth/browser, read secrets, or start a model turn.",
      "Backend-only delivery stays hidden; the command points at local/manual chat-layer routes only."
    ],
    notes: [
      "Aliases: /today, /next-step, and /cockpit."
    ]
  },
  "/home": {
    examples: [
      "/home",
      "/home --json",
      "/dashboard --json",
      "/menu"
    ],
    safeNext: [
      "/setup next --json",
      "/onboarding --json",
      "/setup verify --json",
      "/context next --json",
      "/copy-context --json",
      "/handoff --json",
      "/channels --json",
      "/notifications --json",
      "/release --json",
      "/release evidence --json",
      "/release checklist --json"
    ],
    nextSteps: [
      "Use it to return to the terminal control center without restarting the chat.",
      "Run the listed lane commands explicitly for setup, connection, context, work, release, or session actions."
    ],
    safety: [
      "Receipt-only: it does not execute commands, run shell, call network, write files, read secrets, or start a model turn.",
      "The human view reuses the startup welcome and adds live session counters."
    ],
    notes: [
      "Aliases: /dashboard and /menu."
    ]
  },
  "/activity": {
    examples: [
      "/activity",
      "/activity --json",
      "/loading --json",
      "/working"
    ],
    safeNext: [
      "/terminal-setup --json",
      "/statusline on",
      "/commands --effect command-only --json",
      "/stop",
      "/cancel"
    ],
    nextSteps: [
      "Use it to inspect what queued, running, streaming, retrying, and blocked activity states mean.",
      "Use /stop or /cancel during an active turn to interrupt; command-only slash input is queued to drain after the turn."
    ],
    safety: [
      "Receipt-only: it does not execute commands, run shell, call network, write files, read secrets, or start a model turn.",
      "The receipt describes the existing activity indicator and active-turn input policy."
    ],
    notes: [
      "Aliases: /loading and /working."
    ]
  },
  "/queue": {
    examples: [
      "/queue",
      "/queue --json",
      "/queue remove 1",
      "/queue clear --json",
      "/queued --json",
      "/turn-queue"
    ],
    safeNext: [
      "/activity --json",
      "/status --json",
      "/stop",
      "/cancel"
    ],
    nextSteps: [
      "Use it to inspect command-only slash input waiting to drain after an active turn and prompt/model slash input waiting as the next turn.",
      "Use /queue remove <id> or /queue clear when an active-turn submission should not drain after the current response.",
      "Use /activity --json for the full loading-state and queue policy."
    ],
    safety: [
      "Receipt-only: it does not execute queued items, run shell, call network, write files, read secrets, or start a model turn.",
      "It changes only local in-process active-turn queue state."
    ],
    notes: [
      "Aliases: /queued and /turn-queue."
    ]
  },
  "/actions": {
    examples: [
      "/actions",
      "/actions --json",
      "/shortcuts --json",
      "/after-turn"
    ],
    safeNext: [
      "/copy",
      "/last",
      "/diff --json",
      "/test [command]",
      "/copy-context --json",
      "/handoff --json"
    ],
    nextSteps: [
      "Use it after a response to choose the next local operator action without leaving the terminal.",
      "Run the listed commands explicitly for response capture, edit review, verification, or handoff."
    ],
    safety: [
      "Receipt-only: it does not execute commands, run shell, call network, write files, read secrets, or start a model turn.",
      "The receipt only reflects last-response availability and edit count from the current chat process."
    ],
    notes: [
      "Aliases: /shortcuts and /after-turn.",
      "The interactive post-turn footer links to this command."
    ]
  },
  "/help": {
    examples: [
      "/help --home",
      "/help /run",
      "/commands /run --json",
      "/commands --category workflow --json"
    ],
    safeNext: [
      "/help --home",
      "/help --guide",
      "/commands --json",
      "/commands --effect model-turn --json"
    ],
    nextSteps: [
      "Use an exact command token for a detail card.",
      "Use --category or --effect to narrow the palette without a model turn."
    ],
    safety: [
      "Command discovery is deterministic and command-only.",
      "No shell command, model turn, network call, or workspace write is started."
    ],
    notes: [
      "/commands is the machine-readable alias of /help."
    ]
  },
  "/quickstart": {
    examples: [
      "/quickstart",
      "/quickstart --full",
      "/start-here",
      "/commands --quickstart --json"
    ],
    safeNext: [
      "/home",
      "/now --json",
      "/onboarding --json",
      "/setup wizard",
      "/actions --json"
    ],
    nextSteps: [
      "Use it as the first five-minute terminal path: orient, add context, ask for work, inspect results, recover, and hand off.",
      "Use --full when you need the complete release runbook instead of the compact first-run path."
    ],
    safety: [
      "Command-only guide: it does not run setup, call network, write files, read secrets, or start a model turn.",
      "Backend-dependent continuation stays out of the compact path."
    ],
    notes: [
      "Aliases: /cheatsheet, /start-here, and /start.",
      "The compact path is intentionally shorter than /commands --all."
    ]
  },
  "/setup": {
    examples: [
      "/setup next --json",
      "/setup plan --answers .omega/setup.answers.json --json",
      "/setup apply --answers .omega/setup.answers.json --yes --json"
    ],
    safeNext: [
      "/setup next --json",
      "/setup check --json",
      "/setup verify --json",
      "/models --json"
    ],
    nextSteps: [
      "Start with next/check/verify before applying configuration.",
      "Use apply only with --yes when you are ready to write the generated config."
    ],
    safety: [
      "Status, next, bootstrap, check, questions, plan, progress, smoke, and verify are inspection or dry-run oriented by default.",
      "Project config writes require the explicit apply path and confirmation."
    ],
    notes: [
      "Aliases: /onboarding and /onboard."
    ]
  },
  "/connect": {
    examples: [
      "/copy-context --json",
      "/handoff --json",
      "/channels --json",
      "/notifications --json",
      "/messaging --json"
    ],
    safeNext: [
      "/copy-context --json",
      "/handoff --json",
      "/channels --json",
      "/notifications --json"
    ],
    nextSteps: [
      "Start with /copy-context --json -> /handoff --json for the terminal-first manual handoff path.",
      "Inspect channel posture with /channels --json and /notifications --json before explicit app delivery setup.",
      "Backend app delivery setup stays hidden from default command discovery."
    ],
    safety: [
      "Receipt-only: it does not start a server, run shell commands, read secrets, use live delivery, or mutate an app workspace.",
      "External provider approval and channel pairing stay outside the receipt."
    ],
    notes: [
      "Aliases: /connections and /messaging.",
      "Messaging receipts expose omega-chat-messaging-handoff-path/v0; live delivery remains external-setup-required."
    ]
  },
  "/channels": {
    examples: [
      "/channels",
      "/channels --json",
      "/messaging-status --json"
    ],
    safeNext: [
      "/status --json",
      "/copy-context --json",
      "/handoff --json",
      "/sessions --json"
    ],
    nextSteps: [
      "Use it as a terminal chat home for local delivery routes before any explicit external setup.",
      "Run the listed next command explicitly when you want messaging or handoff continuation."
    ],
    safety: [
      "Receipt-only: it does not run checks, open OAuth, start a server, call the network, run shell commands, read secrets, write files, or start a model turn.",
      "Unavailable channels point at safe command-only setup or handoff receipts."
    ],
    notes: [
      "Aliases: /channel and /messaging-status."
    ]
  },
  "/notifications": {
    examples: [
      "/notifications",
      "/notifications --json",
      "/notify-status --json",
      "/presence --json"
    ],
    safeNext: [
      "/status --json",
      "/tasks --json",
      "/realtime notifications --once --json",
      "/channels --json",
      "/handoff --json"
    ],
    nextSteps: [
      "Use it as a local notification and presence receipt before any explicit external messaging setup.",
      "Run the listed next command explicitly when you want notification posture, channel posture, or handoff continuation."
    ],
    safety: [
      "Receipt-only: it does not deliver notifications, probe external messaging, open OAuth, start a server, call the network, run shell commands, write files, or start a model turn.",
      "Background task status comes from the current in-memory task list."
    ],
    notes: [
      "Aliases: /notify-status and /presence."
    ]
  },
    "/theme": {
      examples: [
        "/theme",
        "/theme auto",
        "/theme plain --json",
        "/theme color"
      ],
      safeNext: [
        "/terminal-setup --json",
        "/statusline --json",
        "/commands --category operator --json"
      ],
      nextSteps: [
        "Use auto for normal rich terminal rendering, plain for low-noise output, or color for explicit colored output.",
        "Inspect /terminal-setup --json after changing terminal rendering posture."
      ],
      safety: [
        "Updates in-session operator state only.",
        "No model turn, shell command, network call, secret read, or workspace write is started."
      ],
      notes: [
        "Session-local terminal preference; persistent defaults belong in setup config."
      ]
    },
    "/statusline": {
      examples: [
        "/statusline",
        "/statusline on",
        "/statusline off --json"
      ],
      safeNext: [
        "/terminal-setup --json",
        "/status --json",
        "/commands --category operator --json"
      ],
      nextSteps: [
        "Turn the compact statusline on for dense repeated work and off for cleaner transcript capture.",
        "Use /status --json when scripts need the full structured state."
      ],
      safety: [
        "Updates in-session operator state only.",
        "No model turn, shell command, network call, secret read, or workspace write is started."
      ],
      notes: [
        "Session-local terminal preference; persistent defaults belong in setup config."
      ]
    },
    "/keymap": {
      examples: [
        "/keymap",
        "/keymap --json"
      ],
      safeNext: [
        "/terminal-setup --json",
        "/vim --json",
        "/commands --category operator --json"
      ],
      nextSteps: [
        "Line mode has no vim editing, so here /keymap only shows the preference; /keymap vim or /keymap default is refused and changes nothing.",
        "In the full-screen terminal, /keymap vim turns vim keys on and /keymap default turns them off; the choice is saved.",
        "To start the full-screen terminal with vim keys, set terminalPreferences.keymap to \"vim\" in the chat config."
      ],
      safety: [
        "Reads in-session operator state only.",
        "No model turn, shell command, network call, secret read, or workspace write is started."
      ],
      notes: [
        "The preference comes from terminalPreferences in the chat config; the full-screen composer starts from it when no /vim choice is saved there."
      ]
    },
    "/vim": {
      examples: [
        "/vim",
        "/vim --json"
      ],
      safeNext: [
        "/terminal-setup --json",
        "/keymap --json",
        "/commands --category operator --json"
      ],
      nextSteps: [
        "Line mode has no vim editing, so here /vim only shows the preference; /vim on or /vim off is refused and changes nothing.",
        "In the full-screen terminal, /vim on turns vim keys on and /vim off turns them off; the choice is saved.",
        "To start the full-screen terminal with vim keys, set terminalPreferences.vimMode to true in the chat config."
      ],
      safety: [
        "Reads in-session operator state only.",
        "No model turn, shell command, network call, secret read, or workspace write is started."
      ],
      notes: [
        "The preference comes from terminalPreferences in the chat config; the full-screen composer starts from it when no /vim choice is saved there."
      ]
    },
    "/permissions": {
      examples: [
        "/permissions --json",
        "/permissions queue --json",
        "/permissions grants --json"
      ],
      safeNext: [
        "/sandbox --json",
        "/sandbox-add-read-dir <path>",
        "/approve list --json",
        "/commands --category setup --json"
      ],
      nextSteps: [
        "Use queue/grants when you need the pending request list or the current session approval prefixes.",
        "Use /sandbox-add-read-dir or /approve explicitly only after inspecting the safety posture."
      ],
      safety: [
        "Reads local sandbox, approval, queue, and grant state only.",
        "No model turn, shell command, network call, workspace read, workspace write, or secret read is started."
      ],
    notes: [
      "Subcommands: queue and grants."
    ]
  },
  "/components": {
    examples: [
      "/components --json",
      "/routes --json",
      "/wiring --json"
    ],
    safeNext: [
      "/capabilities --json",
      "/tools --json",
      "/mcp list --json",
      "/permissions --json",
      "/framework --json"
    ],
    nextSteps: [
      "Use it to inspect the release component ledger before relying on memory, tools, MCP, realtime, society/tasks, permissions, or handoff.",
      "Follow the listed component commands explicitly; the receipt itself does not probe servers or run workflows."
    ],
    safety: [
      "Receipt-only: it does not start a model turn, run shell, call network, write files, or read secrets.",
      "Backend-dependent modules remain inventory/receipt-only until an explicit live integration exists."
    ],
    notes: [
      "Aliases: /routes and /wiring.",
      "Pairs with /framework --json for the memory/tools/society/realtime/reliability plane."
    ]
  },
  "/framework": {
    examples: [
      "/framework --json",
      "/components --json",
      "/capabilities --json"
    ],
    safeNext: [
      "/components --json",
      "/memory --json",
      "/tools --json",
      "/society --json",
      "/realtime --json",
      "/permissions --json"
    ],
    nextSteps: [
      "Use it as the framework-plane receipt: memory, tools/MCP, society/tasks, realtime, reliability, safety, and handoff.",
      "For release, verify every framework plane through a command-only receipt before exposing it as a default chat action."
    ],
    safety: [
      "Receipt-only inspection of local chat-layer wiring; it does not run shell, call network, read secrets, write files, or start a model turn.",
      "Hosted/cloud-only capabilities stay compatibility inventory rather than default UX."
    ],
    notes: [
      "Use /components --json for versioned route inventory and /capabilities --json for the combined tool surface."
    ]
  },
    "/sandbox": {
      examples: [
        "/sandbox --json",
        "/sandbox status --json",
      "/sandbox off --json"
    ],
    safeNext: [
      "/permissions --json",
      "/sandbox-add-read-dir <path>",
      "/permissions queue --json",
      "/permissions grants --json"
    ],
    nextSteps: [
      "Use status before changing sandbox posture.",
      "Add extra read roots explicitly with /sandbox-add-read-dir <path>."
    ],
    safety: [
      "Shows or changes local sandbox posture only.",
      "Turning it off reduces file and command isolation for later governed tools."
    ],
      notes: [
        "Use permissions queue/grants to inspect approval state separately."
      ]
    },
    "/sandbox-add-read-dir": {
      examples: [
        "/sandbox-add-read-dir ../shared",
        "/sandbox-add-read-dir project notes --json",
        "/add-dir /tmp/reference --json"
      ],
      safeNext: [
        "/permissions --json",
        "/sandbox --json",
        "/ls <path>",
        "/commands /sandbox-add-read-dir --json",
        "/commands /add-dir --json"
      ],
      nextSteps: [
        "Use it for an explicit extra read/list root needed by later context or listing commands.",
        "Inspect /permissions --json after adding a root to confirm the active session posture."
      ],
      safety: [
        "Records an extra read/list directory in the current chat process.",
        "It does not grant write, delete, or shell execution access outside the workspace."
      ],
      notes: [
        "Extra read roots are session-local and bounded."
      ]
    },
    "/approve": {
      examples: [
        "/approve list --json",
        "/approve git status",
        "/approve revoke git status --json",
        "/approve clear --json"
      ],
      safeNext: [
        "/approve list --json",
        "/permissions grants --json",
        "/run <command>",
        "/approve revoke <prefix>"
      ],
      nextSteps: [
        "Use list before adding or revoking prefixes.",
        "Approve the narrowest command prefix that should bypass repeated high-risk prompts in this session."
      ],
      safety: [
        "Stores session-local shell command prefixes only; it does not run the command.",
        "Denylisted and anti-leak shapes still remain blocked by the safety gates."
      ],
      notes: [
        "Subcommands: list, revoke, and clear."
      ]
    },
  "/release": {
    examples: [
      "/release --json",
      "/release matrix --json",
      "/release deployment --json",
      "/release checklist --json",
      "/release run --json",
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json"
    ],
    safeNext: [
      "/release --json",
      "/release deployment --json",
      "/release checklist --json",
      "/release evidence --json",
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json",
      "/copy-context --json",
      "/handoff --json"
    ],
    nextSteps: [
      "Inspect status and the read-only checklist first, run the safe command-only runner when ready, then inspect evidence and the package verdict.",
      "When the package verdict is ready, run package-proof, inspect package-evidence, then package the handoff.",
      "Use release notes for the human handoff summary."
    ],
    safety: [
      "Status, checklist, evidence, package, package-evidence, and notes receipts do not start a model turn.",
      "Package-proof dispatches only the final package commands through the slash registry and persists compact evidence.",
      "The runner uses the release command queue and records evidence instead of silently executing arbitrary work."
    ],
    notes: [
      "Aliases: /ship, /m1-release, and /release-status."
    ]
  },
  "/dogfood": {
    examples: [
      "/dogfood",
      "/dogfood --json",
      "/tty-check --json"
    ],
    safeNext: [
      "/terminal-setup --json",
      "/quickstart",
      "/activity --json",
      "/actions --json",
      "/copy-context --json",
      "/handoff --json"
    ],
    nextSteps: [
      "Use it before release to separate automated echo/receipt proof from the required real-provider TTY pass.",
      "Run the emitted manual script in an interactive terminal with a non-echo provider before claiming real streaming UX is done."
    ],
    safety: [
      "Receipt-only: it does not run shell, start a model turn, call network, read secrets, open OAuth/browser, or write files.",
      "It records pass criteria and failure signals for human dogfood instead of pretending automated receipts prove TTY feel."
    ],
    notes: [
      "Aliases: /tty-check and /dogfood-tty.",
      "Pairs with /release package --json and /handoff --json for release closeout."
    ]
  },
  "/verify": {
    examples: [
      "/verify m1 release --json",
      "/verify setup --json",
      "/verify code checks --json"
    ],
    safeNext: [
      "/verify m1 release --json",
      "/setup verify --json",
      "/readiness --json",
      "/release --json"
    ],
    nextSteps: [
      "Use the receipt to choose the exact setup, context, code, or release commands to run.",
      "Run the listed commands explicitly when you are ready to generate proof evidence."
    ],
    safety: [
      "Receipt-only: it does not run shell commands, tests, release proof commands, model turns, network calls, or writes.",
      "Every verification step says executesInReceipt: false."
    ],
    notes: [
      "Targets are freeform; release, setup, context, and code targets receive specialized command queues."
    ]
  },
  "/add": {
    examples: [
      "/add src/index.ts",
      "/add packages/cli/src/chat",
      "/add docs --json"
    ],
    safeNext: [
      "/context --json",
      "/map --json",
      "/read-only <path>",
      "/drop <path>"
    ],
    nextSteps: [
      "Pin files you expect the agent may edit.",
      "Use /read-only for references that should not become edit targets."
    ],
    safety: [
      "Pins workspace paths through the chat sandbox.",
      "Pinned editable context is not itself a write; later model turns may use it as an edit target."
    ],
    notes: [
      "Multiple paths are accepted."
    ]
  },
  "/mention": {
    examples: [
      "/mention src/index.ts",
      "/mention @src/index.ts docs",
      "@src/index.ts:1-80"
    ],
    safeNext: [
      "/context --json",
      "/map --json",
      "/add <path>",
      "/drop <path>"
    ],
    nextSteps: [
      "Use /mention for focused read-only context before asking or reviewing.",
      "Use @path inline when you want a one-turn file mention instead of a pinned context entry."
    ],
    safety: [
      "Pins paths as read-only context.",
      "Leading @ is normalized away for /mention arguments."
    ],
    notes: [
      "Multiple paths are accepted.",
      "Inline @<path> (for example @screenshot.png) also attaches local image files for vision-capable models; press Ctrl+V in TUI to paste clipboard images."
    ]
  },
  "/paste": {
    examples: [
      "/paste",
      "/paste --json"
    ],
    safeNext: [
      "/context --json",
      "/model"
    ],
    notes: [
      "In interactive TUI chat, Ctrl+V pastes clipboard text or images directly into the composer."
    ]
  },
  "/model": {
    examples: [
      "/model",
      "/model gpt-5.4",
      "/models --json"
    ],
    safeNext: [
      "/status --json",
      "/permissions"
    ],
    notes: [
      "Select a vision-capable model before sending @<path> or Ctrl+V image attachments."
    ]
  },
  "/read-only": {
    examples: [
      "/read-only README.md",
      "/read-only docs",
      "/readonly package.json --json"
    ],
    safeNext: [
      "/context --json",
      "/map --json",
      "/add <path>",
      "/drop <path>"
    ],
    nextSteps: [
      "Pin stable references, docs, and generated context that should not be edited.",
      "Use /add instead when the file is an intended edit target."
    ],
    safety: [
      "Pins workspace paths as read-only context.",
      "Does not write files or start a model turn."
    ],
    notes: [
      "Alias: /readonly."
    ]
  },
  "/run": {
    examples: [
      "/run git status --short",
      "/run pnpm build",
      "/run --json npm test"
    ],
    safeNext: [
      "/permissions queue --json",
      "/diff --json",
      "/test [command]",
      "/undo --json"
    ],
    nextSteps: [
      "Use for one governed shell command when you need visible terminal evidence.",
      "Prefer /test for configured test commands."
    ],
    safety: [
      "Runs through the governed sandbox and approval policy.",
      "High-risk commands can be blocked or require approval."
    ],
    notes: [
      "Pass --json at the start or end for a machine-readable receipt."
    ]
  },
  "/test": {
    examples: [
      "/test",
      "/test pnpm test",
      "/test npm test --json"
    ],
    safeNext: [
      "/diff --json",
      "/run git status --short",
      "/undo --json",
      "/release run --json"
    ],
    nextSteps: [
      "Run focused verification after an edit.",
      "Provide a command when no package test script is configured."
    ],
    safety: [
      "Runs through the same governed shell path as /run.",
      "Falls back to the configured package test script when available."
    ],
    notes: [
      "Use /lint for lint-only verification."
    ]
  },
  "/diff": {
    examples: [
      "/diff",
      "/diff --json"
    ],
    safeNext: [
      "/undo --json",
      "/redo --json",
      "/context --json",
      "/test [command]"
    ],
    nextSteps: [
      "Inspect recent agent edits before testing, undoing, or handoff.",
      "Use JSON when another tool needs the changed path summary.",
      "Recover with /undo --json or /redo --json, then verify with /test [command]."
    ],
    safety: [
      "Read-only inspection of recent session edits.",
      "No shell command, model turn, or file write is started.",
      "File writes are apply/reject reviewed before they land; /diff only shows what already landed."
    ],
    notes: [
      "Shows up to the five most recent edit deltas.",
      "The JSON receipt includes omega-chat-diff-review/v0 recovery and handoff metadata."
    ]
  },
  "/undo": {
    examples: [
      "/undo",
      "/undo --json"
    ],
    safeNext: [
      "/diff --json",
      "/redo --json",
      "/test [command]",
      "/context --json"
    ],
    nextSteps: [
      "Use after /diff when the most recent agent edit should be reverted.",
      "Run /redo if the revert was accidental."
    ],
    safety: [
      "Writes only the last tracked edit delta back through the sandbox.",
      "Does not run shell commands or start a model turn."
    ],
    notes: [
      "Undo history is scoped to edits tracked in the current chat session."
    ]
  },
  "/background": {
    examples: [
      "/background researcher inspect docs --json",
      "/background coder fix flaky test",
      "/bg researcher summarize release blockers"
    ],
    safeNext: [
      "/tasks --json",
      "/task <id> --json",
      "/merge-task <id> --json",
      "/agents --json"
    ],
    nextSteps: [
      "Use researcher for read-only investigation and coder for implementation work.",
      "Inspect the artifact with /task before merging it into the main turn."
    ],
    safety: [
      "Starts a model-backed background workflow.",
      "Researcher lanes are read-only; coder lanes can use the normal governed tool surface."
    ],
    notes: [
      "Alias: /bg."
    ]
  },
  "/task-tree": {
    examples: [
      "/task-tree --json",
      "/task-tree run refactor the parser --route elastic --json",
      "/task-tree run refactor the parser --until-done",
      "/task-tree drive --route elastic --json",
      "/task-tree drive --until-done --budget-ms 600000"
    ],
    safeNext: [
      "/task-tree --json",
      "/tasks --json",
      "/route last --json",
      "/workflow elastic"
    ],
    nextSteps: [
      "Use run for dependency-shaped work that should decompose into background, direct, society, and elastic lanes.",
      "Use drive to continue the latest durable tree after background lanes settle.",
      "Add --until-done to keep driving as lanes settle: one line per node state change, then done, or not done with what still runs and the command that continues. It starts no new step once --budget-ms (default 900000, 15 minutes) or --max-steps (default 24 for the whole run) runs out; a step already running finishes first."
    ],
    safety: [
      "Inspect mode is command-only; run and drive execute governed task-tree workflow.",
      "Omitted/default routes use elastic society; fixed society is explicit."
    ],
    notes: [
      "This is the full-Omega task distribution control surface."
    ]
  },
  "/merge-task": {
    examples: [
      "/merge-task bg-1",
      "/merge-task bg-1 --json"
    ],
    safeNext: [
      "/tasks --json",
      "/task <id> --json",
      "/diff --json",
      "/test [command]"
    ],
    nextSteps: [
      "Inspect /task output first, then merge the artifact you want reviewed by the main agent.",
      "After merge, existing approval and diff gates still apply."
    ],
    safety: [
      "Routes a completed background artifact into the main governed model turn.",
      "Does not silently apply background changes outside the main turn."
    ],
    notes: [
      "Requires a background task id from /tasks."
    ]
  },
  "/cancel-task": {
    examples: [
      "/cancel-task bg-1",
      "/cancel-task bg-1 --json",
      "/stop-task bg-1 --json"
    ],
    safeNext: [
      "/tasks --json",
      "/task <id> --json",
      "/agents --json"
    ],
    nextSteps: [
      "Use /tasks --json to find the background task id, then cancel running or stale work that should no longer be considered mergeable.",
      "Start a new /background lane if the work is still needed after cancellation."
    ],
    safety: [
      "Does not start a model turn, shell command, network call, or merge.",
      "Marks the task cancelled in chat state; the current background runtime does not expose an active abort handle."
    ],
    notes: [
      "Alias: /stop-task."
    ]
  },
  "/copy-context": {
    examples: [
      "/copy-context",
      "/copy-context --json"
    ],
    safeNext: [
      "/handoff --json",
      "/readiness --json",
      "/release --json",
      "/sessions --json"
    ],
    nextSteps: [
      "Copy the current context snapshot before handoff or release packaging.",
      "Use /context --json first if you need to inspect the same data without copying."
    ],
    safety: [
      "Reads the current chat context snapshot.",
      "Does not run shell commands, start a model turn, or write workspace files."
    ],
    notes: [
      "JSON includes fallback text for environments without a clipboard."
    ]
  },
  "/handoff": {
    examples: [
      "/handoff --json",
      "/handoff next --json",
      "/handover --json"
    ],
    safeNext: [
      "/handoff next --json",
      "/copy-context --json",
      "/release package --json",
      "/sessions --json"
    ],
    nextSteps: [
      "Use next/repair/progress/todo to inspect handoff readiness.",
      "Use the full handoff receipt when another engineer or session needs deterministic continuation context."
    ],
    safety: [
      "Receipt generation is read-only and command-only.",
      "No shell command, model turn, network call, or workspace write is started."
    ],
    notes: [
      "Alias: /handover."
    ]
  },
  "/recap": {
    examples: [
      "/recap --json",
      "/summary --json",
      "/recap"
    ],
    safeNext: [
      "/handoff --json",
      "/copy-context --json",
      "/sessions --json",
      "/release notes --json"
    ],
    nextSteps: [
      "Use /summary --json when a script or another engineer needs a compact local session recap.",
      "Use /handoff --json when the continuation needs the full deterministic handoff receipt."
    ],
    safety: [
      "Builds from local handoff evidence already in the chat process.",
      "No model summary call, shell command, network call, secret read, or workspace write is started."
    ],
    notes: [
      "Alias: /summary.",
      "JSON includes bounded last-turn snippets and the release package sequence."
    ]
  },
  "/history": {
    examples: [
      "/history",
      "/history release blocker --json",
      "/search onboarding --json",
      "/find setup"
    ],
    safeNext: [
      "/history <query> --json",
      "/export --json",
      "/handoff --json",
      "/sessions --json"
    ],
    nextSteps: [
      "Use without a query for recent transcript messages.",
      "Use a query to search the current in-memory transcript before exporting or handing off."
    ],
    safety: [
      "Reads only the current chat transcript already held by the session.",
      "No model turn, shell command, network call, secret read, workspace read, or file write is started."
    ],
    notes: [
      "Aliases: /transcript, /search, and /find."
    ]
  },
  "/retry": {
    examples: [
      "/retry",
      "/again",
      "/rerun",
      "/retry --json"
    ],
    safeNext: [
      "/history --json",
      "/rewind 1 --json",
      "/retry --json",
      "/status --json"
    ],
    nextSteps: [
      "Use it after a weak or interrupted answer to rerun the latest user request as a new attempt.",
      "Use /rewind 1 first when you want to remove the last completed turn before asking again."
    ],
    safety: [
      "Queues a normal governed model turn from the latest user message; it does not run shell commands, read files, write files, or call live network by itself.",
      "JSON mode previews the retry target without queuing a model turn."
    ],
    notes: [
      "Aliases: /again, /rerun, and /regenerate.",
      "Retry appends a new attempt to the transcript; it does not silently delete prior history."
    ]
  },
    "/last": {
      examples: [
        "/last",
        "/last --json",
      "/response --json",
      "/answer"
    ],
    safeNext: [
      "/copy --json",
      "/save <path> --json",
      "/history --json",
      "/retry"
    ],
    nextSteps: [
      "Use it when the last answer has scrolled offscreen or a script needs the latest assistant content.",
      "Use /copy or /save when you want to move the same response into the clipboard or a workspace file."
    ],
    safety: [
      "Reads only the latest assistant response already held by the chat session.",
      "No model turn, shell command, network call, workspace read, workspace write, or secret read is started."
    ],
      notes: [
        "Aliases: /last-reply, /response, and /answer.",
        "JSON includes the full latest assistant content for automation."
      ]
    },
    "/archive": {
      examples: [
        "/archive",
        "/archive --json"
      ],
      safeNext: [
        "/sessions --json",
        "/fork --json",
        "/export --json",
        "/delete confirm --json"
      ],
      nextSteps: [
        "Use it to checkpoint the current transcript before a reset, handoff, or cleanup.",
        "Use /sessions --json after archiving when you need to confirm resumable-session metadata."
      ],
      safety: [
        "Persists archive metadata and the current transcript through the session store.",
        "No model turn, shell command, network call, workspace read, workspace write, or secret read is started."
      ],
      notes: [
        "Project memory and workspace files are not deleted."
      ]
    },
    "/delete": {
      examples: [
        "/delete confirm",
        "/delete confirm --json"
      ],
      safeNext: [
        "/archive --json",
        "/export --json",
        "/sessions --json",
        "/new --json"
      ],
      nextSteps: [
        "Archive or export first when the transcript may be needed later.",
        "Run only the exact confirm form when the current session transcript should be cleared."
      ],
      safety: [
        "Requires the explicit confirm argument before clearing the current transcript.",
        "It does not delete project memory, workspace files, external data, or credentials."
      ],
      notes: [
        "Valid command: /delete confirm."
      ]
    },
    "/import": {
      examples: [
        "/import README.md",
        "/import docs/prompt.md --json",
        "/import status --json",
        "/import claude --json",
        "/import codex --json"
      ],
      safeNext: [
        "/import status --json",
        "/import claude --json",
        "/import codex --json",
        "/context --json",
        "/load <path>",
        "/mention <path>",
        "/commands --effect model-turn --json"
      ],
      nextSteps: [
        "Use /import status --json to inspect Claude/Codex/AGENTS import setup without reading file contents.",
        "Their chat history comes in from the shell: omega sessions import --from claude-code|codex (then /sessions and /resume <n>).",
        "Use JSON mode to preview the file-to-prompt handoff without starting the imported prompt.",
        "Use /mention when the file should be read-only context instead of the next prompt."
      ],
      safety: [
        "Status/Claude/Codex forms read only known setup metadata and do not start a model turn.",
        "File-path imports read one workspace file through the chat sandbox.",
        "Without --json it sets the imported file as the next governed model-turn input."
      ],
      notes: [
        "Path completion is available for workspace entries; setup subcommands are status, claude, codex, and agents."
      ]
    },
    "/memory": {
      examples: [
        "/memory --json",
        "/memories --json",
        "/memory search release --json",
        "/memory conflict policy --json"
      ],
      safeNext: [
        "/memories --json",
        "/memory search <query> --json",
        "/learned --json",
        "/why --json"
      ],
      nextSteps: [
        "Use /memories as the plural alias for the same scoped memory transparency receipt.",
        "Use search, ops, conflicts, or conflict policy when you need a narrower deterministic receipt."
      ],
      safety: [
        "Reads scoped project memory and operation metadata through the local memory surface.",
        "No model turn, shell command, network call, workspace write, or secret read is started."
      ],
      notes: [
        "Alias: /memories."
      ]
    },
    "/security-review": {
      examples: [
        "/security-review",
        "/security-review src/auth --json",
        "/security-review changed files"
      ],
      safeNext: [
        "/security-review [scope] --json",
        "/pr-comments --json",
        "/diff --json",
        "/review [scope]"
      ],
      nextSteps: [
        "Use --json to inspect the generated security-review prompt before starting a turn.",
        "Run without --json when the scoped security review should become the next governed model turn."
      ],
      safety: [
        "JSON mode is command-only and previews the prompt deterministically.",
        "Non-JSON mode starts a governed model turn; it does not run shell commands by itself."
      ],
      notes: [
        "Pairs with /review, /code-review, /pr-comments, and /diff."
      ]
    },
    "/apps": {
      examples: [
        "/apps",
        "/apps --json"
      ],
      safeNext: [
        "/capabilities --json",
        "/plugins --json",
        "/setup next --json",
        "/connect apps --json"
      ],
      nextSteps: [
        "Use it to inspect app and integration posture visible to this chat.",
        "Use /capabilities --json when you need the combined tools, MCP, apps, plugins, and skills inventory."
      ],
      safety: [
        "Receipt-only posture inspection; it does not connect apps, open OAuth, call network, or start a model turn.",
        "External setup remains an explicit follow-up outside this palette surface."
      ],
      notes: [
        "Part of the framework component inspection path."
      ]
    },
    "/plugins": {
      examples: [
        "/plugins",
        "/plugins --json"
      ],
      safeNext: [
        "/capabilities --json",
        "/reload-plugins --json",
        "/tools --json",
        "/apps --json"
      ],
      nextSteps: [
        "Use it to inspect plugin/tool-extension posture before reloading or using extensions.",
        "Use /reload-plugins only when an explicit plugin reload is intended."
      ],
      safety: [
        "Receipt-only posture inspection; it does not install, reload, fetch, or execute plugins.",
        "No model turn, shell command, network call, workspace write, or secret read is started."
      ],
      notes: [
        "Use /plugin for singular plugin-management posture."
      ]
    },
    "/hooks": {
      examples: [
        "/hooks",
        "/hooks --json"
      ],
      safeNext: [
        "/capabilities --json",
        "/permissions --json",
        "/tools --json",
        "/doctor --json"
      ],
      nextSteps: [
        "Use it to inspect active safety/runtime hook posture.",
        "Use /permissions --json when the question is approval or sandbox state."
      ],
      safety: [
        "Receipt-only posture inspection; it does not register hooks, run hooks, or start a model turn.",
        "No shell command, network call, workspace write, or secret read is started."
      ],
      notes: [
        "Part of the framework component inspection path."
      ]
    },
    "/skills": {
      examples: [
        "/skills",
        "/skills --json"
      ],
      safeNext: [
        "/capabilities --json",
        "/reload-skills --json",
        "/tools --json",
        "/memory --json"
      ],
      nextSteps: [
        "Use it to inspect learning, skill, and capability-growth posture.",
        "Use /reload-skills only when an explicit skill reload is intended."
      ],
      safety: [
        "Receipt-only posture inspection; it does not install, reload, or execute skills.",
        "No model turn, shell command, network call, workspace write, or secret read is started."
      ],
      notes: [
        "Part of the framework component inspection path."
      ]
    },
    "/ide": {
      examples: [
        "/ide",
        "/ide --json"
      ],
      safeNext: [
        "/terminal-setup --json",
        "/apps --json",
        "/capabilities --json",
        "/commands --category capabilities --json"
      ],
      nextSteps: [
        "Use it to inspect terminal IDE/editor bridge posture.",
        "Use /terminal-setup --json when the question is local terminal integration."
      ],
      safety: [
        "Receipt-only posture inspection; it does not launch an editor, call network, write files, or start a model turn.",
        "IDE bridge setup remains an explicit follow-up outside this palette surface."
      ],
      notes: [
        "Part of the framework component inspection path."
      ]
    },
    "/feedback": {
      examples: [
        "/feedback useful shortcut",
        "/feedback --json missing keybinding"
      ],
      safeNext: [
        "/feedback <note>",
        "/bug <summary>",
        "/handoff --json",
        "/doctor --json"
      ],
      nextSteps: [
        "Use it for short operator feedback that should stay attached to the current session.",
        "Use /bug when the note is a defect report that needs the bug receipt shape."
      ],
      safety: [
        "Records local in-session operator feedback only.",
        "No model turn, shell command, network call, external send, workspace write, or secret read is started."
      ],
      notes: [
        "Alias: /share."
      ]
    },
    "/logout": {
      examples: [
        "/logout",
        "/logout --json",
        "/signout --json"
      ],
      safeNext: [
        "/login --json",
        "/setup next --json",
        "/models --json",
        "/doctor --json"
      ],
      nextSteps: [
        "Use it to inspect credential logout boundaries for the active chat backend.",
        "Follow the provider-specific external step only when credentials should actually be changed."
      ],
      safety: [
        "Guidance-only receipt; it does not mutate credential stores, revoke tokens, call network, or start a model turn.",
        "No shell command, workspace write, or secret read is started."
      ],
      notes: [
        "Alias: /signout."
      ]
    },
    "/verbose": {
      examples: [
        "/verbose",
      "/verbose on --json",
      "/details off --json"
    ],
    safeNext: [
      "/verbose on",
      "/run <command>",
      "/status --json",
      "/commands --category operator --json"
    ],
    nextSteps: [
      "Turn it on before running commands whose stdout or stderr summary needs more than the compact preview.",
      "Turn it off to return tool-result cards to the default bounded output."
    ],
    safety: [
      "Changes only local rendering state for this chat session.",
      "No model turn, shell command, network call, workspace read, workspace write, or secret read is started."
    ],
    notes: [
      "Alias: /details.",
      "Verbose mode expands tool stdout/stderr and error cards that otherwise show '/verbose to expand'."
    ]
  }
};

const CHAT_COMMAND_CATEGORY_ALIASES: Record<string, ChatCommandCategory> = {
  basics: "core",
  safety: "setup",
  settings: "setup",
  files: "context",
  file: "context",
  repo: "context",
  code: "workflow",
  coding: "workflow",
  review: "workflow",
  tool: "capabilities",
  tools: "capabilities",
  mcp: "capabilities",
  capability: "capabilities",
  realtime: "capabilities",
  health: "capabilities",
  agents: "team",
  agent: "team",
  background: "team",
  tasks: "team",
  attribution: "memory",
  memories: "memory",
  history: "session",
  sessions: "session",
  control: "operator",
  controls: "operator",
  preferences: "operator",
  extensions: "extension",
  user: "extension"
};

const CHAT_COMMAND_CATEGORY_BY_NAME: Record<string, ChatCommandCategory> = {
  "/home": "core",
  "/now": "core",
  "/help": "core",
  "/quickstart": "core",
  "/init": "core",
  "/status": "core",
  "/activity": "core",
  "/queue": "core",
  "/actions": "core",
  "/usage": "core",
  "/tokens": "core",
  "/cost": "core",
  "/model": "core",
  "/models": "core",
  "/stop": "core",
  "/exit": "core",

  "/setup": "setup",
  "/config": "setup",
  "/settings": "setup",
  "/language": "setup",
  "/debug-config": "setup",
  "/permissions": "setup",
  "/release": "setup",
  "/release-notes": "setup",
  "/dogfood": "setup",
  "/readiness": "setup",
  "/progress": "setup",
  "/blockers": "setup",
  "/terminal-setup": "setup",
  "/connect": "setup",
  "/channels": "setup",
  "/notifications": "setup",
  "/keybindings": "setup",
  "/login": "setup",
  "/instructions": "setup",
  "/trust": "setup",
  "/setup-bedrock": "setup",
  "/setup-vertex": "setup",
  "/claude-api": "setup",
  "/usage-credits": "setup",
  "/passes": "setup",
  "/stickers": "setup",
  "/upgrade": "setup",
  "/privacy-settings": "setup",
  "/reload-plugins": "setup",
  "/reload-skills": "setup",
  "/experimental": "setup",
  "/enable": "setup",
  "/disable": "setup",
  "/profile": "setup",
  "/sandbox-add-read-dir": "setup",
  "/approve": "setup",
  "/logout": "setup",

  "/context": "context",
  "/copy-context": "context",
  "/mention": "context",
  "/add": "context",
  "/cd": "context",
  "/image": "context",
  "/read-only": "context",
  "/drop": "context",
  "/map": "context",
  "/map-refresh": "context",
  "/load": "context",
  "/import": "context",
  "/save": "context",
  "/ls": "context",
  "/compact": "context",

  "/run": "workflow",
  "/test": "workflow",
  "/lint": "workflow",
  "/git": "workflow",
  "/commit": "workflow",
  "/diff": "workflow",
  "/copy": "workflow",
  "/review": "workflow",
  "/code-review": "workflow",
  "/pr-comments": "workflow",
  "/security-review": "workflow",
  "/ask": "workflow",
  "/code": "workflow",
  "/architect": "workflow",
  "/route": "workflow",
  "/workflow": "workflow",
  "/plan": "workflow",
  "/branch": "workflow",
  "/workflows": "workflow",
  "/simplify": "workflow",
  "/verify": "workflow",
  "/powerup": "workflow",
  "/todos": "workflow",
  "/team-onboarding": "workflow",
  "/undo": "workflow",
  "/redo": "workflow",

  "/tools": "capabilities",
  "/capabilities": "capabilities",
  "/components": "capabilities",
  "/autonomy": "capabilities",
  "/framework": "capabilities",
  "/platforms": "capabilities",
  "/desktop": "capabilities",
  "/teleport": "capabilities",
  "/remote-control": "capabilities",
  "/mobile": "capabilities",
  "/remote": "capabilities",
  "/unarchive": "capabilities",
  "/realtime": "capabilities",
  "/apps": "capabilities",
  "/chrome": "capabilities",
  "/plugins": "capabilities",
  "/plugin": "capabilities",
  "/hooks": "capabilities",
  "/ide": "capabilities",
  "/skills": "capabilities",
  "/mcp": "capabilities",
  "/resources": "capabilities",
  "/prompts": "capabilities",
  "/health": "capabilities",
  "/doctor": "capabilities",
  "/debug": "capabilities",

  "/agents": "team",
  "/society": "team",
  "/background": "team",
  "/deep-research": "team",
  "/tasks": "team",
  "/task-tree": "team",
  "/resume-task": "team",
  "/continue-task": "team",
  "/workflow-approve": "team",
  "/cancel-task": "team",
  "/task": "team",
  "/merge-task": "team",
  "/scripts": "team",
  "/ps": "team",
  "/delegate": "team",
  "/agent": "team",

  "/memory": "memory",
  "/learned": "memory",
  "/correct": "memory",
  "/audit": "memory",
  "/rollback": "memory",
  "/why": "memory",

  "/sessions": "session",
  "/history": "session",
  "/last": "session",
  "/new": "session",
  "/rewind": "session",
  "/retry": "session",
  "/clear": "session",
  "/fork": "session",
  "/archive": "session",
  "/delete": "session",
  "/resume": "session",
  "/export": "session",
  "/recap": "session",
  "/title": "session",

  "/feedback": "operator",
  "/share": "session",
  "/bug": "operator",
  "/raw": "operator",
  "/verbose": "operator",
  "/fast": "operator",
  "/effort": "operator",
  "/personality": "operator",
  "/output-style": "operator",
  "/goal": "operator",
  "/side": "operator",
  "/btw": "operator",
  "/voice": "operator",
  "/fewer-permission-prompts": "operator",
  "/yolo": "operator",
  "/heapdump": "operator",

  "/handoff": "session",
  "/mode": "operator",
  "/theme": "operator",
  "/features": "operator",
  "/tui": "operator",
  "/sandbox": "operator",
  "/color": "operator",
  "/focus": "operator",
  "/scroll-speed": "operator",
  "/statusline": "operator",
  "/keymap": "operator",
  "/vim": "operator"
};

const CHAT_COMMAND_USAGE_BY_NAME: Partial<Record<string, string>> = {
  "/home": "/home [--json] | /dashboard [--json] | /menu [--json]",
  "/now": "/now [--debug] [--json] | /today [--debug] [--json] | /next-step [--debug] [--json] | /cockpit [--debug] [--json]",
  "/help": "/help [query|--home|--cheatsheet|--quickstart|--guide|--category <category>] [--effect <turn-effect>] [--json] | /? [query] [--json] | /commands [query] [--json]",
  "/quickstart": "/quickstart [--full|--release] [--json] | /cheatsheet [--full|--release] [--json] | /start-here [--full|--release] [--json] | /start [--full|--release] [--json]",
  "/tools": "/tools [query] [--mcp|--builtin] [--source builtin|mcp] [--risk <tier>] [--read-only|--readonly|--writes|--acts] [--json]",
  "/resources": "/resources [--live|--probe] [--json] | /resources read|cat <uri> --live|--probe [--server <name>] [--json]",
  "/prompts": "/prompts [--live|--probe] [--json] | /prompts get|show <name> --live|--probe [--server <name>] [--arg key=value] [--json] | /prompts registry [list|get <name>] [--json]",
  "/capabilities": "/capabilities [--json] | /capability [--json]",
  "/components": "/components [--verbose] [--json] | /routes [--verbose] [--json] | /wiring [--verbose] [--json]",
  "/autonomy": "/autonomy [--json]",
  // `key <ENV_VAR>` exists only in the interactive UI (masked secret overlay) — the plain line-mode
  // /mcp rejects it, so the usage string says so instead of promising it everywhere (QA #12).
  "/mcp": "/mcp [list|get <name>|add <name> <command…>|reconnect <name>|enable [name|all]|disable [name|all]|trust <name>|trust --reset] [--json] | /mcp key <ENV_VAR> (interactive UI only)",
  "/apps": "/apps [--json]",
  "/plugins": "/plugins [--json]",
  "/hooks": "/hooks [--json]",
  "/ide": "/ide [--json]",
  "/skills": "/skills [--json]",
  "/status": "/status [--json]",
  "/activity": "/activity [--json] | /loading [--json] | /working [--json]",
  "/queue": "/queue [remove <id>|edit <id> <text>|clear] [--json] | /queued [--json] | /turn-queue [--json]",
  "/actions": "/actions [--json] | /shortcuts [--json] | /after-turn [--json]",
  "/usage": "/usage [--json] | /stats [--json]",
  "/tokens": "/tokens [--json]",
  "/health": "/health [--json] | /reliability [--json]",
  "/framework": "/framework [--json]",
  "/platforms": "/platforms [query] [--category continue-session|account|cloud-workflow|integration|terminal] [--status local-alternative-available|external-action-required|workflow-equivalent-available] [--include-compat] [--parity] [--coverage native|native-alias|posture|workflow-equivalent] [--json] | /compat [query] [--category <category>] [--status <status>] [--include-compat] [--json] | /parity [query] [--category <category>] [--status <status>] [--json]",
  "/doctor": "/doctor [perf] [--json]",
  "/debug": "/debug [--json]",
  "/models": "/models [--json]",
  "/model": "/model [name] [--json]",
  "/exit": "/exit | /quit | :q",
  "/stop": "/stop | /cancel",
  "/config": "/config [key=value ...] [--help] [--json]",
  "/settings": "/settings [key=value ...] [--help] [--json]",
  "/language": "/language [auto|en|es|fr|de|pt-BR|ja|zh-CN] [--json]",
  "/debug-config": "/debug-config [--json]",
  "/permissions": "/permissions [queue|grants|rules] [--json] | /permissions revoke <id> [--json]",
  "/sandbox-add-read-dir": "/sandbox-add-read-dir <path> [--json] | /add-dir <path> [--json]",
  "/setup": "/setup [status|next|bootstrap|check|questions|plan|apply|progress|smoke|verify] [--json] | /setup wizard | /onboarding [next|bootstrap|check|questions|plan|apply|progress|smoke|verify] [--json] | /onboarding wizard | /onboard [next|bootstrap|check|questions|plan|apply|progress|smoke|verify] [--json] | /onboard wizard",
  "/release": "/release [--json] | /release matrix --json | /release deployment --json | /release checklist --json | /release run --json | /release evidence --json | /release package --json | /release package-proof --json | /release package-evidence --json | /release notes --json | /ship [--json] | /m1-release [--json] | /release-status [--json]",
  "/release-notes": "/release-notes [--json]",
  "/dogfood": "/dogfood [--json] | /tty-check [--json] | /dogfood-tty [--json]",
  "/readiness": "/readiness [--json] | /m1 [--json] | /daily-driver [--json]",
  "/progress": "/progress [--json] | /left [--json] | /remaining [--json] | /todo [--json] | /m1-progress [--json]",
  "/blockers": "/blockers [--json] | /blocked [--json] | /m1-blockers [--json] | /next [--json]",
    "/terminal-setup": "/terminal-setup [--json] | /shell-setup [--json]",
  "/connect": "/connect [setup|apps|messaging|notifications] [--json] | /connections [target] [--json] | /messaging [target] [--json]",
  "/channels": "/channels [--json] | /channel [--json] | /messaging-status [--json]",
  "/notifications": "/notifications [--json] | /notify-status [--json] | /presence [--json]",
  "/keybindings": "/keybindings [--json]",
    "/voice": "/voice [hold|tap|off] [--json]",
    "/mode": "/mode [default|auto-edit|plan|full-access] [--json]",
    "/title": "/title [title|clear] [--json] | /rename [title|clear] [--json]",
    "/theme": "/theme [auto|plain|color] [--json]",
    "/features": "/features [list|show <key>|set <key> <value>|reset <key>] [--json]",
    "/statusline": "/statusline [on|off] [--json]",
    "/keymap": "/keymap [--json]",
    "/vim": "/vim [--json]",
    "/tui": "/tui [default|fullscreen] [--json]",
  "/sandbox": "/sandbox [status|on|off] [--json]",
  "/color": "/color [default|red|blue|green|yellow|purple|orange|pink|cyan] [--json]",
  "/focus": "/focus [--json]",
  "/scroll-speed": "/scroll-speed [--json]",
  "/login": "/login [provider] [--json] | /signin [provider] [--json] | /auth [provider] [--json]",
  "/logout": "/logout [provider] [--json] | /signout [provider] [--json]",
  "/setup-bedrock": "/setup-bedrock [--json]",
  "/setup-vertex": "/setup-vertex [--json]",
  "/claude-api": "/claude-api [--json]",
  "/usage-credits": "/usage-credits [--json] | /extra-usage [--json]",
  "/passes": "/passes [--json]",
  "/stickers": "/stickers [--json]",
  "/upgrade": "/upgrade [--json]",
  "/privacy-settings": "/privacy-settings [--json]",
  "/reload-plugins": "/reload-plugins [--force] [--json]",
  "/reload-skills": "/reload-skills [--json]",
  "/experimental": "/experimental [feature] [--json]",
  "/enable": "/enable <feature> [--json]",
  "/disable": "/disable <feature> [--json]",
  "/profile": "/profile <name> [--json]",
  "/instructions": "/instructions [reload] [--json]",
  "/trust": "/trust [reset]",
  "/workflow": "/workflow [context-diff|m1|list] [--json] | /recipe [context-diff|m1|list] [--json] | /first-task [--json] | /acceptance [--json]",
  "/context": "/context [all|next|repair|progress|todo|release|m1] [--json]",
  "/cd": "/cd <path> [--json]",
  "/mention": "/mention <path...> [--json] | @<path>",
  "/image": "/image <path> [--json]",
  "/map": "/map [query] [--json]",
  "/map-refresh": "/map-refresh [query] [--json]",
  "/new": "/new [--json] | /reset [--json]",
  "/rewind": "/rewind [turns] [--conversation|--files|--both] [--include-unscoped] [--dry-run] [--yes] [--json]",
  "/last": "/last [--json] | /last-reply [--json] | /response [--json] | /answer [--json]",
  "/copy": "/copy [N] [--json] | /copy code [N] [--json]",
  "/retry": "/retry [--json] | /again [--json] | /rerun [--json] | /regenerate [--json]",
  "/clear": "/clear [chat|context|screen] [--json] | /cls [--json]",
  "/compact": "/compact [--dry-run] [--keep-recent <turns>] [instructions] [--json]",
  "/desktop": "/desktop [--json] | /app [--json]",
  "/teleport": "/teleport [--json] | /tp [--json]",
  "/remote-control": "/remote-control [--json] | /rc [--json]",
  "/mobile": "/mobile [--json] | /ios [--json] | /android [--json]",
  "/remote": "/remote <endpoint> [--json]",
  "/unarchive": "/unarchive <session> [--json]",
  "/chrome": "/chrome [--json]",
  "/plugin": "/plugin [subcommand] [--json]",
  "/fewer-permission-prompts": "/fewer-permission-prompts [--json]",
  "/yolo": "/yolo [--json]",
  "/heapdump": "/heapdump [--json]",
  "/handoff": "/handoff [next|repair|progress|todo] [--json] | /handover [--json]",
  "/recap": "/recap [--json] | /summary [--json]",
  "/history": "/history [query] [--json] | /history --all <query> [--json] | /transcript [query] [--json] | /search <query> [--json] | /find <query> [--json]",
  "/verbose": "/verbose [on|off] [--json] | /details [on|off] [--json]",
  "/fast": "/fast [on|off|status] [--json]",
  "/export": "/export [workspace-relative-file] [--json]",
  "/resume": "/resume <n|session-id> [--json]",
  "/archive": "/archive [--json]",
  "/delete": "/delete confirm [--json]",
  "/realtime": "/realtime [list|get|events|replay|stats|close|attach|detach|notifications|--live] [options] [--json]",
  "/approve": "/approve [list|revoke <prefix>|clear|<command-prefix>] [--json]",
  "/import": "/import <path|status|claude|codex|agents> [--json]",
  "/security-review": "/security-review [scope] [--json]",
  "/background": "/background [researcher|coder] <task> [--json]",
  "/tasks": "/tasks [--json]",
  "/task-tree": "/task-tree [--json] | /task-tree run <task> --route elastic [--json] | /task-tree drive [receipt-id] --route elastic [--json] | /task-tree --receipt-id <id> --json",
  "/task": "/task <id> [--json]",
  "/resume-task": "/resume-task <id> [--json]",
  "/continue-task": "/continue-task <id> <message> [--json]",
  "/workflow-approve": "/workflow-approve <task-id> [--reject] [--reason <why>] [--approval <id>] [--json]",
  "/cancel-task": "/cancel-task <id> [--json]",
  "/merge-task": "/merge-task <id> [--json]",
  "/scripts": "/scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]",
  "/delegate": "/delegate <researcher|coder> <task> [--json]",
  "/workflows": "/workflows [help] [--json]",
  "/route": "/route [elastic|auto|direct|organism|society|last] [--json] | /routing [mode|last] [--json] | /workflow-mode [mode|last] [--json]",
  "/simplify": "/simplify [target] [--json]",
  "/verify": "/verify [target] [--json]",
  "/powerup": "/powerup [--json]",
  "/todos": "/todos [--json]",
  "/team-onboarding": "/team-onboarding [--json]",
  "/society": "/society [form --goal <text> [--roster <path> [--roles <path>]]|optimize [--fitness <path> [--current <path>]]|schedule-plan] [--json]",
  "/memory": "/memory [search <query>|ops <id>|conflicts|conflict policy] [--json] | /memories [search <query>|ops <id>|conflicts|conflict policy] [--json]",
  "/forget": "/forget <query> [--yes] | /forget confirm | /forget cancel | /forget undo [--json]",
  "/learned": "/learned [--json]",
  "/audit": "/audit <id> [--json]",
  "/rollback": "/rollback <id> --dry-run [--json] | /rollback <id> [--json]",
  "/correct": "/correct <convention> | /learn <convention>",
  "/why": "/why [--json] | /blame [--json]",
  "/feedback": "/feedback <note> [--json]",
  "/share": "/share [list | revoke <id>] [--json]",
  "/bug": "/bug <summary> [--json] | /report-bug <summary> [--json]",
  "/output-style": "/output-style <style|default> [--json] | /style <style|default> [--json]",
  "/side": "/side <note> [--json]",
  "/btw": "/btw <question> [--json]"
};

const CHAT_COMMAND_STATIC_ALIASES_BY_NAME: Partial<Record<string, readonly string[]>> = {
  "/home": ["/dashboard", "/menu"],
  "/now": ["/today", "/next-step", "/cockpit"],
  "/help": ["/commands", "/?"],
  "/activity": ["/loading", "/working"],
  "/queue": ["/queued", "/turn-queue"],
  "/actions": ["/shortcuts", "/after-turn"],
  "/exit": ["/quit", ":q"],
  "/stop": ["/cancel"],
  "/quickstart": ["/cheatsheet", "/start-here", "/start"],
  "/terminal-setup": ["/shell-setup"],
  "/usage": ["/stats"],
  "/health": ["/reliability"],
  "/setup": ["/onboarding", "/onboard"],
  "/connect": ["/connections", "/messaging"],
  "/channels": ["/channel", "/messaging-status"],
  "/notifications": ["/notify-status", "/presence"],
  "/release": ["/ship", "/m1-release", "/release-status"],
  "/dogfood": ["/tty-check", "/dogfood-tty"],
  "/sandbox-add-read-dir": ["/add-dir"],
  "/readiness": ["/m1", "/daily-driver"],
  "/progress": ["/left", "/remaining", "/todo", "/m1-progress"],
  "/blockers": ["/blocked", "/m1-blockers", "/next"],
  "/components": ["/routes", "/wiring"],
  "/capabilities": ["/capability"],
  "/route": ["/routing", "/workflow-mode"],
  "/workflow": ["/recipe", "/first-task", "/acceptance"],
  "/correct": ["/learn"],
  "/memory": ["/memories"],
  "/bug": ["/report-bug"],
  "/output-style": ["/style"],
  "/verbose": ["/details"],
  "/handoff": ["/handover"],
  "/recap": ["/summary"],
  "/history": ["/transcript", "/search", "/find"],
  "/last": ["/last-reply", "/response", "/answer"],
  "/retry": ["/again", "/rerun", "/regenerate"],
  "/read-only": ["/readonly"],
  "/background": ["/bg"],
  "/cancel-task": ["/stop-task"],
  "/pr-comments": ["/pr_comments", "/review-comments"],
  "/platforms": ["/compat", "/parity"],
  "/desktop": ["/app"],
  "/teleport": ["/tp"],
  "/remote-control": ["/rc"],
  "/mobile": ["/ios", "/android"],
  "/usage-credits": ["/extra-usage"],
  "/title": ["/rename"],
  "/why": ["/blame"],
  "/login": ["/signin", "/auth"],
  "/logout": ["/signout"]
};

const CHAT_COMMAND_STATIC_ACCEPTS_ARGS_BY_NAME: Partial<Record<string, boolean>> = {
  "/mode": true,
  "/home": true,
  "/now": true,
  "/help": true,
  "/quickstart": true,
  "/terminal-setup": true,
  "/usage": true,
  "/health": true,
  "/actions": true,
  "/queue": true,
  "/login": true,
  "/connect": true,
  "/channels": true,
  "/notifications": true,
  "/release": true,
  "/release-notes": true,
  "/dogfood": true,
  "/readiness": true,
  "/progress": true,
  "/blockers": true,
  "/capabilities": true,
  "/components": true,
  "/framework": true,
  "/platforms": true,
  "/autonomy": true,
  "/tools": true,
  "/mcp": true,
  "/resources": true,
  "/prompts": true,
  "/permissions": true,
  "/language": true,
  "/route": true,
  "/sandbox-add-read-dir": true,
  "/approve": true,
  "/copy-context": true,
  "/add": true,
  "/mention": true,
  "/read-only": true,
  "/run": true,
  "/test": true,
  "/diff": true,
  "/undo": true,
  "/realtime": true,
  "/society": true,
  "/apps": true,
  "/plugins": true,
  "/skills": true,
  "/hooks": true,
  "/ide": true,
  "/memory": true,
  "/audit": true,
  "/rollback": true,
  "/correct": true,
  "/history": true,
  "/last": true,
  "/retry": true,
  "/archive": true,
  "/delete": true,
  "/verbose": true,
  "/export": true,
  "/desktop": true,
  "/teleport": true,
  "/remote-control": true,
  "/mobile": true,
  "/remote": true,
  "/unarchive": true,
  "/chrome": true,
  "/plugin": true,
  "/setup-bedrock": true,
  "/setup-vertex": true,
  "/claude-api": true,
  "/usage-credits": true,
  "/passes": true,
  "/stickers": true,
  "/upgrade": true,
  "/privacy-settings": true,
  "/reload-plugins": true,
  "/reload-skills": true,
  "/experimental": true,
  "/enable": true,
  "/disable": true,
  "/profile": true,
    "/voice": true,
    "/theme": true,
    "/features": true,
    "/statusline": true,
    "/keymap": true,
    "/vim": true,
    "/keybindings": true,
  "/tui": true,
  "/sandbox": true,
  "/color": true,
  "/focus": true,
  "/scroll-speed": true,
  "/fewer-permission-prompts": true,
  "/yolo": true,
  "/heapdump": true,
  "/cd": true,
  "/image": true,
  "/import": true,
  "/security-review": true,
  "/workflows": true,
  "/simplify": true,
  "/verify": true,
  "/powerup": true,
  "/todos": true,
  "/team-onboarding": true,
  "/pr-comments": true,
  "/recap": true,
  "/handoff": true,
  "/feedback": true,
  "/share": true,
  "/bug": true,
  "/output-style": true,
  "/logout": true,
  "/activity": true,
  "/background": true,
  "/task-tree": true,
  "/cancel-task": true,
  "/merge-task": true,
  "/scripts": true,
  "/continue-task": true,
  "/workflow-approve": true,
  "/title": true
};

const CHAT_COMMAND_CHEATSHEET_SECTIONS: readonly ChatCommandCheatsheetSection[] = [
  {
    title: "Start Here",
    intent: "move through the local command guide loop: home, quickstart, inventory, search, and after-turn actions",
    commands: CHAT_COMMAND_GUIDE_LOOP
  },
  {
    title: "Current Readiness",
    intent: "read the local readiness strip, then jump to setup, context, work, release proof, or handoff",
    commands: ["/now --json", "/home", "/setup next --json", "/context next --json", "/workflows --json", "/release checklist --json", "/copy-context --json"]
  },
  {
    title: "Release Today",
    intent: "ship the terminal chat baseline without exposing backend-only promises",
    commands: RELEASE_TODAY_TERMINAL_CHAT_PATH
  },
  {
    title: "PM Priority",
    intent: "build and verify in order: first-run setup, live status, component audit, manual handoff, release readiness, then actions",
    commands: CHAT_RELEASE_PRIORITY_STAGES.map((stage) => stage.ownerCommand)
  },
  {
    title: "Messaging Handoff",
    intent: "package context for manual paste, create durable handoff, then inspect channel and notification posture",
    commands: ["/home", "/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
  },
  {
    title: "Set Up",
    intent: "bootstrap credentials, project config, terminal posture, and safety checks",
    commands: ["/release", "/progress", "/blockers", "/readiness", "/onboarding --json", "/setup progress --json", "/setup bootstrap --json", "/setup questions --json", "/setup plan", "/setup plan --answers .omega/setup.answers.json --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup check --json", "/setup verify --json", "/setup smoke --json", "/models --json", "/setup wizard", "/terminal-setup", "/login"],
    setupReference: CHAT_SETUP_COMMAND_REFERENCE
  },
  {
    title: "Inspect",
    intent: "see current session, context, tools, permissions, health, and realtime posture",
    commands: ["/status", "/activity --json", "/context", "/map", "/tools", "/capabilities", "/components --json", "/permissions", "/health", "/realtime"]
  },
  {
    title: "Local Components",
    intent: "inspect shipped local components, tools, MCP receipts, prompts, and permissions without a model turn",
    commands: FRAMEWORK_INTEGRATION_INSPECTION_PATH
  },
  {
    title: "Release Phase",
    intent: "inspect first releasable chat-layer release status, verification proof contract, checklist, safe runner, persisted evidence, read-only package verdict, package proof, package evidence, release notes, components, framework, readiness, progress, and blockers",
    commands: FIRST_RELEASABLE_CHAT_PHASE_INSPECTION_PATH
  },
  {
    title: "Release Shortcuts",
    intent: "open the M-1 first releasable chat-layer release status aliases for run, evidence, package, package-proof, package-evidence, and notes receipts",
    commands: FIRST_RELEASABLE_CHAT_PHASE_RELEASE_SHORTCUTS
  },
  {
    title: "Add Context",
    intent: "carry files, directories, maps, and loaded prompts into future turns",
    commands: ["@path", "/context next --json", "/context release --json", "/mention <path>", "/add <path>", "/read-only <path>", "/load <path>", "/import <path>", "/copy-context"]
  },
  {
    title: "Do Work",
    intent: "ask, implement, review, run commands, inspect diffs, and recover edits",
    commands: ["/workflows --json", "/todos --json", "/workflow context-diff", "/ask <question>", "/code <task>", "/review [scope]", "/run <command>", "/test [command]", "/lint [command]", "/diff", "/undo", "/redo"]
  },
  {
    title: "M-1 Guide",
    intent: "open the acceptance guide, inspect the runnable queue, and package handoff evidence",
    commands: ["/workflow m1 --json", "/release --json", "/release checklist --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/dogfood --json", "/readiness --json", "/progress --json", "/blockers --json", "/context next --json", "/context release --json", "/handoff next --json", "/setup next --json", "/setup bootstrap --json", "/models --json", "/copy-context --json", "/handoff --json"],
    proof: buildM1CheatsheetProof()
  },
  {
    title: "Use The Team",
    intent: "delegate research/coding lanes and merge artifacts through the governed main checkout",
    commands: ["/agents", "/background researcher <task>", "/background coder <task>", "/tasks", "/task <id>", "/cancel-task <id>", "/merge-task <id>", "/delegate researcher <task>"]
  },
  {
    title: "Manage Session",
    intent: "compact, rewind, reset, resume, hand off, stop, or exit without losing project memory",
    commands: ["/compact", "/rewind [turns]", "/last", "/retry", "/new", "/sessions", "/history [query]", "/handoff next --json", "/handoff --json", "/stop", "/exit"]
  }
];

const CHAT_COMMAND_HOME_SECTIONS: readonly {
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly string[];
}[] = [
  {
    title: "Top First-Run",
    intent: "move through the local command guide loop before choosing setup, context, work, or release commands",
    commands: CHAT_COMMAND_GUIDE_LOOP_TOKENS
  },
  {
    title: "PM Priority",
    intent: "build and verify in order: first-run setup, live status, component audit, manual handoff, release readiness, then actions",
    commands: CHAT_RELEASE_PRIORITY_STAGES.map((stage) => stage.ownerCommand)
  },
  {
    title: "Release Today",
    intent: "ship the terminal chat baseline without exposing backend-only promises",
    commands: ["/now", "/setup", "/components", "/activity", "/queue", "/actions", "/help", "/release", "/dogfood", "/copy-context", "/handoff"]
  },
  {
    title: "Current Readiness",
    intent: "read the local readiness strip, then jump to setup, context, work, release proof, or handoff",
    commands: ["/now", "/home", "/setup", "/context", "/workflows", "/release", "/copy-context"]
  },
  {
    title: "Connection and Setup",
    intent: "inspect local/manual connection handoff, permissions, and setup readiness",
    commands: ["/setup", "/channels", "/notifications", "/connect", "/login", "/permissions", "/doctor", "/health"]
  },
  {
    title: "Files and Context",
    intent: "show, pin, trim, map, and copy workspace context before asking for work",
    commands: ["/context", "/mention", "/add", "/read-only", "/drop", "/map", "/copy-context"]
  },
  {
    title: "Checks and Work",
    intent: "plan verification, run governed commands, inspect diffs, review, and recover edits",
    commands: ["/workflows", "/todos", "/verify", "/run", "/test", "/lint", "/diff", "/review", "/undo"]
  }
];

const CHAT_COMMAND_HOME_DISPLAY_COMMANDS: Readonly<Record<string, string>> = {
  "/now": "/now --json",
  "/help": "/help <query>",
  "/commands": "/commands --json",
  "/quickstart": "/quickstart",
  "/actions": "/actions --json",
  "/activity": "/activity --json",
  "/queue": "/queue --json",
  "/onboarding": "/onboarding --json",
  "/setup": "/setup next --json",
  "/context": "/context next --json",
  "/components": "/components --json",
  "/connect": "/copy-context --json",
  "/workflows": "/workflows --json",
  "/todos": "/todos --json",
  "/release": "/release checklist --json",
  "/dogfood": "/dogfood --json",
  "/copy-context": "/copy-context --json",
  "/handoff": "/handoff --json"
};

const CHAT_COMMAND_TURN_EFFECT_BY_NAME: Partial<Record<string, ChatCommandTurnEffect>> = {
  "/ask": "model-turn",
  "/code": "model-turn",
  "/architect": "model-turn",
  "/commit": "model-turn",
  "/branch": "model-turn",
  "/btw": "model-turn",
  "/review": "model-turn",
  "/code-review": "model-turn",
  "/security-review": "model-turn",
  "/simplify": "model-turn",
  "/load": "model-turn",
  "/import": "model-turn",
  "/correct": "model-turn",
  "/plan": "model-workflow",
  "/compact": "model-workflow",
  "/retry": "model-turn",
  "/background": "model-workflow",
  "/deep-research": "model-workflow",
  "/task-tree": "model-workflow",
  "/resume-task": "model-workflow",
  "/continue-task": "model-workflow",
  "/workflow-approve": "model-workflow",
  "/cancel-task": "command-only",
  "/merge-task": "model-workflow",
  "/scripts": "command-only",
  "/delegate": "model-workflow"
};

const CHAT_COMMAND_TURN_EFFECT_ALIASES: Record<string, ChatCommandTurnEffect> = {
  command: "command-only",
  commands: "command-only",
  control: "command-only",
  controls: "command-only",
  "command-only": "command-only",
  "no-turn": "command-only",
  "no-model": "command-only",
  "no-model-turn": "command-only",
  model: "model-turn",
  turn: "model-turn",
  "model-turn": "model-turn",
  workflow: "model-workflow",
  workflows: "model-workflow",
  "model-workflow": "model-workflow",
  "model-backed": "model-workflow",
  "model-backed-workflow": "model-workflow"
};

function firstReleasableChatPhaseRole(role: string, releaseProof?: ChatCommandReleaseProofMetadata): ChatCommandQuickstartMetadata {
  return {
    phase: "M-1",
    label: FIRST_RELEASABLE_CHAT_PHASE_LABEL,
    role,
    commands: FIRST_RELEASABLE_CHAT_PHASE_INSPECTION_PATH,
    ...(releaseProof !== undefined ? { releaseProof } : {})
  };
}

function commandCategory(name: string, source: "builtin" | "extension"): ChatCommandCategory {
  if (source === "extension") {
    return "extension";
  }
  return CHAT_COMMAND_CATEGORY_BY_NAME[name] ?? "core";
}

function commandRecord(
  name: string,
  summary: string,
  source: "builtin" | "extension",
  aliases: readonly string[] = [],
  acceptsArgs = false,
  options: ChatCommandPaletteRecordBuildOptions = {}
): ChatCommandPaletteRecord {
  const category = commandCategory(name, source);
  const staticAliases = source === "builtin" ? CHAT_COMMAND_STATIC_ALIASES_BY_NAME[name] ?? [] : [];
  const quickstart = source === "builtin" ? CHAT_COMMAND_QUICKSTART_BY_NAME[name] : undefined;
  const setupReference = source === "builtin" ? CHAT_COMMAND_SETUP_REFERENCE_BY_NAME[name] : undefined;
  const actionDetails = source === "builtin" ? CHAT_COMMAND_ACTION_DETAILS_BY_NAME[name] : undefined;
  const usage = source === "extension"
    ? `${name}${acceptsArgs ? " [args]" : ""}`
    : commandUsage(name, summary, acceptsArgs);
  const turnEffect = source === "extension" ? "model-turn" : CHAT_COMMAND_TURN_EFFECT_BY_NAME[name] ?? "command-only";
  const record: Omit<ChatCommandPaletteRecord, "learning"> = {
    name,
    aliases: options.includeHidden === true
      ? [...new Set([...aliases, ...staticAliases])]
      : discoverableCommandTokens([...aliases, ...staticAliases]),
    summary,
    usage,
    acceptsArgs,
    source,
    category,
    categoryLabel: CHAT_COMMAND_CATEGORY_LABELS[category],
    turnEffect,
    effectLabel: CHAT_COMMAND_TURN_EFFECT_LABELS[turnEffect],
    safetyLabel: commandRecordSafetyLabel(turnEffect, actionDetails),
    ...(actionDetails !== undefined ? actionDetails : {}),
    ...(quickstart !== undefined ? { quickstart } : {}),
    ...(setupReference !== undefined ? { setupReference } : {})
  };
  return {
    ...record,
    learning: buildSlashCommandPreview(record, { listMaintainer: true })
  };
}

function surfaceCommandRecord(command: ChatSurfaceCommand): ChatCommandPaletteRecord {
  const acceptsArgs = command.acceptsArgs ?? false;
  const turnEffect = command.turnEffect ?? "command-only";
  const category = command.category ?? commandCategory(command.name, "builtin");
  const record: Omit<ChatCommandPaletteRecord, "learning"> = {
    name: command.name,
    // The surface runs every alias it declares, even one line mode retired (`/keybindings` → /keys).
    aliases: [...new Set(command.aliases ?? [])],
    summary: command.summary,
    usage: command.usage ?? `${command.name}${acceptsArgs ? " [args]" : ""}`,
    acceptsArgs,
    source: "builtin",
    category,
    categoryLabel: CHAT_COMMAND_CATEGORY_LABELS[category],
    turnEffect,
    effectLabel: CHAT_COMMAND_TURN_EFFECT_LABELS[turnEffect],
    safetyLabel: CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS[turnEffect]
  };
  return {
    ...record,
    learning: buildSlashCommandPreview(record, { listMaintainer: true })
  };
}

/**
 * The surface's own commands first (so an exact lookup of a name or alias the surface owns finds the
 * surface's entry), then every built-in the surface does not replace.
 */
function withSurfaceCommandRecords(
  records: readonly ChatCommandPaletteRecord[],
  surfaceCommands: readonly ChatSurfaceCommand[] | undefined
): readonly ChatCommandPaletteRecord[] {
  if (surfaceCommands === undefined || surfaceCommands.length === 0) {
    return records;
  }
  const surface = surfaceCommands.map((command) => surfaceCommandRecord(command));
  const surfaceNames = new Set(surface.map((record) => record.name.toLowerCase()));
  return [...surface, ...records.filter((record) => !surfaceNames.has(record.name.toLowerCase()))];
}

function commandRecordSafetyLabel(
  turnEffect: ChatCommandTurnEffect,
  actionDetails: ChatCommandActionDetails | undefined
): string {
  const firstSafety = actionDetails?.safety?.[0]?.trim().replace(/\.$/u, "");
  if (firstSafety !== undefined && firstSafety.length > 0) {
    return firstSafety;
  }
  return CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS[turnEffect];
}

export function resolveCommandCategory(value: string): ChatCommandCategory | undefined {
  const normalized = value.trim().toLowerCase().replace(/^--?/, "").replace(/\s+/g, "-");
  if (normalized.length === 0) {
    return undefined;
  }
  if ((CHAT_COMMAND_CATEGORY_ORDER as readonly string[]).includes(normalized)) {
    return normalized as ChatCommandCategory;
  }
  for (const [category, label] of Object.entries(CHAT_COMMAND_CATEGORY_LABELS) as Array<[ChatCommandCategory, string]>) {
    if (label.toLowerCase().replace(/\s+/g, "-") === normalized) {
      return category;
    }
  }
  return CHAT_COMMAND_CATEGORY_ALIASES[normalized];
}

export function resolveCommandTurnEffect(value: string): ChatCommandTurnEffect | undefined {
  const normalized = value.trim().toLowerCase().replace(/^--?/, "").replace(/\s+/g, "-");
  if (normalized.length === 0) {
    return undefined;
  }
  if ((CHAT_COMMAND_TURN_EFFECT_ORDER as readonly string[]).includes(normalized)) {
    return normalized as ChatCommandTurnEffect;
  }
  return CHAT_COMMAND_TURN_EFFECT_ALIASES[normalized];
}

/**
 * Effect labels rewritten as list HEADINGS. The raw CHAT_COMMAND_TURN_EFFECT_LABELS are sentence
 * fragments ("instant — nothing sent to the AI") that read as broken grammar when suffixed with
 * "commands:", so headings get their own noun-phrase form (fix for the "… to the ai commands:" title).
 */
export function commandTurnEffectHeading(effect: ChatCommandTurnEffect): string {
  switch (effect) {
    case "command-only":
      return "instant commands (nothing sent to the AI)";
    case "model-turn":
      return "asks-the-AI commands";
    case "model-workflow":
      return "AI-workflow commands";
  }
}

export function commandPaletteRecords(
  palette: readonly ChatSlashPaletteEntry[] = [],
  options: ChatCommandPaletteRecordBuildOptions = {}
): readonly ChatCommandPaletteRecord[] {
  const paletteByName = new Map(palette.map((entry) => [entry.name, entry]));
  const includeHidden = options.includeHidden === true;
  // `includeHidden` (/help all, --all) still leaves out the maintainer commands unless OMEGA_MAINTAINER=1 (TUI-B09);
  // `includeMaintainer` keeps them for code that reads a typed line (OT-FIX-TUI-1-d).
  const includeMaintainer = options.includeMaintainer === true;
  const built = CHAT_COMMAND_PALETTE.filter(([name]) => (includeMaintainer && CHAT_MAINTAINER_COMMANDS.includes(name)) || (includeHidden
    ? !CHAT_MAINTAINER_COMMANDS.includes(name) || chatMaintainerCommandsListed()
    : isDiscoverableCommandToken(name))).map(([name, desc]) => {
    const entry = paletteByName.get(name);
    return commandRecord(
      name,
      desc,
      "builtin",
      entry?.aliases ?? [],
      entry?.acceptsArgs ?? CHAT_COMMAND_STATIC_ACCEPTS_ARGS_BY_NAME[name] ?? false,
      options
    );
  });
  const builtinNames = new Set(built.map((entry) => entry.name));
  const extensions = palette
    .filter((entry) => entry.source === "extension" && !builtinNames.has(entry.name))
    .map((entry) => commandRecord(entry.name, entry.summary, "extension", entry.aliases, entry.acceptsArgs, options));
  return [...built, ...extensions];
}

function defaultDiscoveryCommandRecords(all: readonly ChatCommandPaletteRecord[]): readonly ChatCommandPaletteRecord[] {
  const byToken = new Map<string, ChatCommandPaletteRecord>();
  for (const entry of all) {
    for (const token of commandTokens(entry)) {
      byToken.set(normalizeCommandToken(token), entry);
    }
  }
  const seen = new Set<string>();
  const ordered: ChatCommandPaletteRecord[] = [];
  for (const token of CHAT_COMMAND_DEFAULT_DISCOVERY_TOKENS) {
    const entry = byToken.get(normalizeCommandToken(token));
    if (entry === undefined || seen.has(entry.name)) {
      continue;
    }
    seen.add(entry.name);
    ordered.push(entry);
  }
  return ordered;
}

/** GATE-TUI-001..004 — exported so the catalog/registry agreement test can exempt names the build
 * deliberately hides from discovery (hosted stubs, aliases) from the "must be in the menu" rule.
 * TUI-B09: a retired command ({@link CHAT_RETIRED_COMMANDS}) is never discoverable, and a maintainer
 * command ({@link CHAT_MAINTAINER_COMMANDS}) only when `env` has OMEGA_MAINTAINER=1. */
export function isDiscoverableCommandToken(token: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const normalized = token.toLowerCase();
  if (CHAT_COMMAND_DISCOVERY_HIDDEN_TOKENS.has(normalized) || CHAT_RETIRED_COMMANDS[normalized] !== undefined) {
    return false;
  }
  return !CHAT_MAINTAINER_COMMANDS.includes(normalized) || chatMaintainerCommandsListed(env);
}

function discoverableCommandTokens(tokens: readonly string[]): string[] {
  return [...new Set(tokens)].filter((token) => isDiscoverableCommandToken(token));
}

export function renderUnknownSlashCommand(
  line: string,
  palette: readonly ChatSlashPaletteEntry[] = [],
  options: ChatUnknownSlashCommandRenderOptions = {}
): string {
  const trimmed = line.trim();
  const token = slashToken(trimmed);
  const args = token.length > 0 ? trimmed.slice(token.length).trim() : "";
  const unavailableHosted = hostedBackendUnavailableCommand(token);
  if (unavailableHosted !== undefined) {
    return renderHostedBackendUnavailableCommand(trimmed, args, unavailableHosted, options);
  }
  const rows =
    options.activePaletteOnly === true
      ? palette.map((entry) =>
          commandRecord(entry.name, entry.summary, entry.source, entry.aliases, entry.acceptsArgs)
        )
      : commandPaletteRecords(palette);
  const exact = rows.find((entry) => commandTokens(entry).some((candidate) => candidate.toLowerCase() === token));
  const reason = exact !== undefined && !exact.acceptsArgs && args.length > 0
    ? "unexpected-arguments"
    : "unknown-command";
  const suggestions = exact !== undefined && reason === "unexpected-arguments"
    ? [exact]
    : suggestCommandRecords(token, rows);
  const helpQuery = token.replace(/^\//, "");
  const helpCommand = helpQuery.length > 0 ? `/help ${helpQuery}` : "/help";
  if (options.json === true) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: trimmed,
        token,
        reason,
        ...(args.length > 0 ? { args } : {}),
        suggestions,
        next: {
          help: helpCommand,
          commandsJson: `${helpCommand} --json`.replace(/^\/help/, "/commands")
        }
      }
    })}\n`;
  }
  if (reason === "unexpected-arguments" && exact !== undefined) {
    return [
      "",
      `  Command not run: ${exact.name} does not accept arguments.`,
      `  Extra arguments: ${args}`,
      `  Try: ${exact.name}`,
      `  Search: ${helpCommand}`,
      ""
    ].join("\n");
  }
  if (suggestions.length === 0) {
    return [
      "",
      `  Unknown command ${token || trimmed} — /help lists commands.`,
      ""
    ].join("\n");
  }
  const renderedSuggestions = suggestions
    .map((entry) => `  ${entry.name.padEnd(16)} ${entry.summary}${entry.aliases.length > 0 ? ` (aliases: ${entry.aliases.join(", ")})` : ""}`)
    .join("\n");
  return [
    "",
    `  Unknown slash command: ${token || trimmed}`,
    "  Did you mean:",
    renderedSuggestions,
    "  Type /help to see all commands.",
    ""
  ].join("\n");
}

/**
 * GATE-TUI-001..004 — is this token one the build deliberately answers with an honest
 * "needs hosted backend support" refusal rather than registering? Exported so the catalog/registry
 * agreement test can tell a DELIBERATE non-registration from an accidental one; without it that
 * test could only assert "everything resolves", which these commands correctly do not.
 */
export function isHostedBackendUnavailableToken(token: string): boolean {
  return hostedBackendUnavailableCommand(token) !== undefined;
}

/** Every token the chat answers with the "not available in this release" refusal when nothing registers it. */
export function hostedBackendUnavailableTokens(): readonly string[] {
  return HOSTED_BACKEND_UNAVAILABLE_COMMANDS.map((command) => command.token);
}

/**
 * Every token the built-in palette documents (names and static aliases, lower-cased). A token
 * outside it that is not an extension is answered by `renderUnknownSlashCommand`, so `/platforms --parity` reads
 * this set to tell a command the chat runs from one it only lists.
 */
export function chatCommandPaletteTokens(): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const [name] of CHAT_COMMAND_PALETTE) {
    tokens.add(name.toLowerCase());
    for (const alias of CHAT_COMMAND_STATIC_ALIASES_BY_NAME[name] ?? []) tokens.add(alias.toLowerCase());
  }
  return tokens;
}

function hostedBackendUnavailableCommand(token: string): HostedBackendUnavailableCommand | undefined {
  const normalized = token.toLowerCase();
  return HOSTED_BACKEND_UNAVAILABLE_COMMANDS.find((command) => command.token === normalized);
}

function renderHostedBackendUnavailableCommand(
  input: string,
  args: string,
  command: HostedBackendUnavailableCommand,
  options: ChatUnknownSlashCommandRenderOptions
): string {
  const alternatives = command.alternatives.map((candidate) => ({ command: candidate }));
  const requiresHostedBackend = command.requirement !== "external-integration";
  const requirementLabel = requiresHostedBackend ? "hosted backend support" : "external integration setup";
  if (options.json === true) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input,
        token: command.token,
        reason: "hosted-backend-unavailable",
        ...(args.length > 0 ? { args } : {}),
        availability: {
          status: "not-available",
          requiresHostedBackend,
          requiresExternalIntegration: command.requirement === "external-integration",
          registered: false,
          discoverableInCommands: false,
          label: command.label
        },
        alternatives,
        next: {
          inspect: command.inspectCommand,
          commandsJson: "/commands --json"
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${command.token} needs ${requirementLabel} that is not available in this terminal chat build.`,
    `  Status: not available in this release; compatibility inventory only (${command.label}).`,
    ...(args.length > 0 ? [`  Requested args preserved for you: ${args}`] : []),
    "  Local alternatives:",
    ...command.alternatives.map((alternative) => `  ${alternative}`),
    `  Inspect: ${command.inspectCommand}`,
    "  No model turn was started.",
    ""
  ].join("\n");
}

export function renderCommandHome(
  palette: readonly ChatSlashPaletteEntry[] = [],
  options: { readonly json?: boolean } = {}
): string {
  const home = buildCommandHomeSummary(commandPaletteRecords(palette));
  if (options.json === true) {
    return `${JSON.stringify({ home })}\n`;
  }
  // OT-FIX-TUI-1-d: the release path, component-audit and "PM order" lines and the PM Priority section name
  // maintainer commands, so the human view prints them only for OMEGA_MAINTAINER=1. The --json home keeps them.
  const maintainer = chatMaintainerCommandsListed();
  // OT-FIX-TUI-1-c: and an intent that points at a maintainer command ("release proof") reads without it.
  const sections = maintainer
    ? home.sections
    : home.sections
      .filter((section) => section.title !== "PM Priority")
      .map((section) => ({ ...section, intent: CHAT_COMMAND_OFFERED_SECTION_INTENTS[section.title] ?? section.intent }));
  const visibleRows = sections.flatMap((section) => section.commands);
  const width = Math.max(12, ...visibleRows.map((entry) => entry.displayCommand.length));
  return [
    "",
    "  Omega chat help:",
    "  Default views stay compact and command-only. Use /help <query> for one command, /commands --json for the curated first-run inventory, or /commands --all / --all --json for the full reference.",
    `  Outcome tabs: ${formatCommandOutcomeTabSummary(home.tabs)}`,
    "  Command center:",
    `    next ${home.commandCenter.nextCommand}`,
    ...(maintainer
      ? [
          `    path ${home.commandCenter.primaryPath.map((stage) => stage.label).join(" -> ")}`,
          `    components ${home.commandCenter.componentAuditCommands.join(" -> ")}`
        ]
      : []),
    `    backend ${home.commandCenter.backendBoundary.summary}`,
    ...(maintainer ? [`  PM order: ${formatChatReleasePriorityPath(buildChatReleasePriorityPlan("/commands --json"))}`] : []),
    ...sections.flatMap((section) => [
      `  ${section.title}: ${section.intent}`,
      ...section.commands.map((entry) => formatCommandHomeRow(entry, width))
    ]),
    "",
    "  Effect labels:",
    ...home.effectLabels.map((effect) => `    ${effect.label}: ${effect.safetyLabel}`),
    "",
    `  Next: ${home.next.join("  |  ")}`,
    ""
  ].join("\n");
}

export function renderCommandPalette(
  palette: readonly ChatSlashPaletteEntry[] = [],
  options: ChatCommandPaletteRenderOptions = {}
): string {
  const query = normalizeCommandQuery(options.query);
  const compactDefault = options.json !== true &&
    options.showAll !== true &&
    query === undefined &&
    options.category === undefined &&
    options.invalidCategory === undefined &&
    options.turnEffect === undefined &&
    options.invalidTurnEffect === undefined;
  if (compactDefault) {
    return renderCommandHome(palette);
  }
  const builtins = commandPaletteRecords(palette, { includeHidden: options.showAll === true });
  const all = withSurfaceCommandRecords(builtins, options.surfaceCommands);
  const defaultDiscovery = options.showAll !== true &&
    query === undefined &&
    options.category === undefined &&
    options.invalidCategory === undefined &&
    options.turnEffect === undefined &&
    options.invalidTurnEffect === undefined;
  const byCategory = options.category !== undefined
    ? all.filter((entry) => entry.category === options.category)
    : all;
  const byEffect = options.turnEffect !== undefined
    ? byCategory.filter((entry) => entry.turnEffect === options.turnEffect)
    : byCategory;
  const outcome = options.category === undefined &&
    options.turnEffect === undefined &&
    query !== undefined &&
    query.length > 0 &&
    !query.startsWith("/")
    ? resolveCommandOutcomeFilter(query, all)
    : undefined;
  // An outcome keyword (e.g. "route") deliberately outranks the same-named command so the query
  // groups related commands; a query that is ONLY a command name still resolves exactly below.
  // A surface command replaces the built-in of the same name, but the built-in's other aliases still run
  // (`/reset`, `/backend`, `/recipe`), so a token no listed command owns falls back to that built-in.
  const exact = outcome === undefined && options.category === undefined && options.turnEffect === undefined && query !== undefined && query.length > 0
    ? findCommandRecordByToken(all, query) ?? findCommandRecordByToken(builtins, query)
    : undefined;
  // OT-FIX-TUI-1-d: `/help /release` without OMEGA_MAINTAINER=1. The lists leave the maintainer commands out, so a
  // lookup by one's exact name or alias says how to see it instead of printing search hits that merely mention it.
  const maintainerLookup = exact === undefined && options.category === undefined && options.turnEffect === undefined &&
    query !== undefined && query.startsWith("/") && !chatMaintainerCommandsListed()
    ? findMaintainerCommandRecord(palette, query)
    : undefined;
  const byOutcome = outcome !== undefined
    ? byEffect.filter((entry) => slashDiscoveryFlow(entry)?.id === outcome.id)
    : byEffect;
  const filtered = options.invalidCategory !== undefined || options.invalidTurnEffect !== undefined
    ? []
    : exact !== undefined
      ? [exact]
    : maintainerLookup !== undefined
      ? []
    : defaultDiscovery
      ? defaultDiscoveryCommandRecords(all)
    : outcome !== undefined
      ? byOutcome
    : query !== undefined && query.length > 0
      ? byEffect.filter((entry) => commandSearchText(entry).includes(query))
      : byEffect;
  const tabs = buildCommandDiscoveryTabs(all, filtered);
  if (options.json === true) {
    return `${JSON.stringify({
      commands: {
        protocol: "omega-chat-commands/v0",
        ...(query !== undefined && query.length > 0 ? { query } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
        ...(maintainerLookup !== undefined ? { maintainerCommand: maintainerLookupRecord(query ?? maintainerLookup.name, maintainerLookup) } : {}),
        ...(options.category !== undefined ? { category: { id: options.category, label: CHAT_COMMAND_CATEGORY_LABELS[options.category] } } : {}),
        ...(options.invalidCategory !== undefined ? { invalidCategory: options.invalidCategory, validCategories: CHAT_COMMAND_CATEGORY_ORDER.map((category) => ({ id: category, label: CHAT_COMMAND_CATEGORY_LABELS[category] })) } : {}),
        ...(options.turnEffect !== undefined ? { effect: { id: options.turnEffect, label: CHAT_COMMAND_TURN_EFFECT_LABELS[options.turnEffect] } } : {}),
        ...(options.invalidTurnEffect !== undefined ? { invalidTurnEffect: options.invalidTurnEffect, validEffects: CHAT_COMMAND_TURN_EFFECT_ORDER.map((effect) => ({ id: effect, label: CHAT_COMMAND_TURN_EFFECT_LABELS[effect] })) } : {}),
        count: filtered.length,
        total: all.length,
        commandCenter: buildCommandCenterSummary(options.showAll === true ? "/commands --all --json" : "/commands --json"),
        quickstart: buildCommandQuickstartSummary(filtered),
        coverage: buildCommandCoverage(all, filtered, options, query, outcome),
        tabs,
        categories: CHAT_COMMAND_CATEGORY_ORDER
          .map((category) => ({
            id: category,
            label: CHAT_COMMAND_CATEGORY_LABELS[category],
            count: filtered.filter((entry) => entry.category === category).length
          }))
          .filter((category) => category.count > 0),
        effects: CHAT_COMMAND_TURN_EFFECT_ORDER
          .map((effect) => ({
            id: effect,
            label: CHAT_COMMAND_TURN_EFFECT_LABELS[effect],
            count: filtered.filter((entry) => entry.turnEffect === effect).length
          }))
          .filter((effect) => effect.count > 0),
        rows: filtered
      }
    })}\n`;
  }
  if (exact !== undefined) {
    return renderCommandDetail(exact, options.color === true);
  }
  if (maintainerLookup !== undefined) {
    return renderMaintainerLookup(query ?? maintainerLookup.name, maintainerLookup, options.color === true);
  }
  const s = chatStyle(options.color === true);
  const width = Math.max(12, ...filtered.map((entry) => entry.name.length));
  const rows = filtered.length > 0
    ? query !== undefined && query.length > 0 || options.category !== undefined || options.turnEffect !== undefined
      ? filtered.map((entry) => formatCommandPaletteRow(entry, width)).join("\n")
      : CHAT_COMMAND_CATEGORY_ORDER
        .map((category) => {
          const entries = filtered.filter((entry) => entry.category === category);
          if (entries.length === 0) {
            return undefined;
          }
          // TUI-B09 (FR-10): the full list names each command once, beside its summary. Aliases and usage
          // forms live in `/help <command>`; listing them here wrapped most rows onto a second line.
          return [
            `  ${s.muted(`${CHAT_COMMAND_CATEGORY_LABELS[category]}:`)}`,
            ...entries.map((entry) => `    ${entry.name.padEnd(width)} ${entry.summary}`)
          ].join("\n");
        })
        .filter((section): section is string => section !== undefined)
        .join("\n")
    : "  no commands matched";
  const title = options.invalidCategory !== undefined
    ? `Commands: unknown category "${options.invalidCategory}"`
    : options.invalidTurnEffect !== undefined
      ? `Commands: unknown effect "${options.invalidTurnEffect}"`
      : options.category !== undefined
        ? `${CHAT_COMMAND_CATEGORY_LABELS[options.category]}${options.turnEffect !== undefined ? ` — ${commandTurnEffectHeading(options.turnEffect)}` : " commands"}:`
        : options.turnEffect !== undefined
          ? `${commandTurnEffectHeading(options.turnEffect)}:`
          : outcome !== undefined
            ? `${outcome.label} commands:`
            : query !== undefined && query.length > 0 ? `Commands matching "${query}":` : "Commands:";
  const categoryHint = options.invalidCategory !== undefined
    ? `\n  Valid categories: ${CHAT_COMMAND_CATEGORY_ORDER.join(" · ")}\n`
    : "";
  const effectHint = options.invalidTurnEffect !== undefined
    ? `\n  Valid effects: ${CHAT_COMMAND_TURN_EFFECT_ORDER.join(" · ")}\n`
    : "";
  // TUI-B09 (FR-10): no outcome tabs, tab filters or release-proof protocol lines in the human view; they are
  // maintainer vocabulary. `--json` keeps `tabs`, `commandCenter` and `quickstart.releaseProof`.
  return (
    `\n  ${s.bold(title)}\n` +
    `${rows}\n` +
    categoryHint +
    effectHint +
    `\n  ${s.muted("In-session: `@path` attaches a workspace file or image (or paste images with `Ctrl+V`) · `!command` runs")}\n` +
    `  ${s.muted("one shell command in the sandbox (governed, not a model turn). On a terminal: ↑/↓ recall history, Tab completes.")}\n`
  );
}

function normalizeCommandQuery(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  const unquoted = stripBalancedCommandQueryQuotes(trimmed).trim().toLowerCase();
  return unquoted.length > 0 ? unquoted : undefined;
}

function stripBalancedCommandQueryQuotes(value: string): string {
  if (value.length < 2) {
    return value;
  }
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
}

function resolveCommandOutcomeFilter(
  value: string,
  all: readonly ChatCommandPaletteRecord[]
): ResolvedCommandOutcomeFilter | undefined {
  const query = normalizeCommandOutcomeFilterToken(value);
  if (query.length === 0) {
    return undefined;
  }
  const outcomes = new Map<string, ResolvedCommandOutcomeFilter>();
  for (const entry of all) {
    const flow = slashDiscoveryFlow(entry);
    if (flow === undefined) {
      continue;
    }
    const outcome = { id: flow.id, label: flow.label };
    outcomes.set(normalizeCommandOutcomeFilterToken(flow.id), outcome);
    outcomes.set(normalizeCommandOutcomeFilterToken(flow.label), outcome);
  }
  return outcomes.get(query);
}

function normalizeCommandOutcomeFilterToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildCommandCoverage(
  all: readonly ChatCommandPaletteRecord[],
  visible: readonly ChatCommandPaletteRecord[],
  options: ChatCommandPaletteRenderOptions,
  query: string | undefined,
  outcome: ResolvedCommandOutcomeFilter | undefined
): ChatCommandCoverageSummary {
  const invalid = options.invalidCategory !== undefined || options.invalidTurnEffect !== undefined;
  const filtered = invalid || visible.length !== all.length;
  const filters: ChatCommandCoverageFilters = {
    ...(query !== undefined && query.length > 0 ? { query } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(options.category !== undefined ? { category: { id: options.category, label: CHAT_COMMAND_CATEGORY_LABELS[options.category] } } : {}),
    ...(options.turnEffect !== undefined ? { effect: { id: options.turnEffect, label: CHAT_COMMAND_TURN_EFFECT_LABELS[options.turnEffect] } } : {}),
    ...(options.invalidCategory !== undefined ? { invalidCategory: options.invalidCategory } : {}),
    ...(options.invalidTurnEffect !== undefined ? { invalidTurnEffect: options.invalidTurnEffect } : {})
  };
  return {
    protocol: "omega-chat-command-coverage/v0",
    status: invalid ? "invalid-filter" : filtered ? "filtered" : "complete",
    inventory: coverageCount(all, visible),
    aliases: coverageCount(
      all.flatMap((entry) => entry.aliases),
      visible.flatMap((entry) => entry.aliases)
    ),
    acceptsArgs: coverageCount(
      all.filter((entry) => entry.acceptsArgs),
      visible.filter((entry) => entry.acceptsArgs)
    ),
    commandOnly: coverageCount(
      all.filter((entry) => entry.turnEffect === "command-only"),
      visible.filter((entry) => entry.turnEffect === "command-only")
    ),
    modelBacked: coverageCount(
      all.filter((entry) => entry.turnEffect !== "command-only"),
      visible.filter((entry) => entry.turnEffect !== "command-only")
    ),
    learnability: buildCommandLearnabilityCoverage(visible),
    execution: buildSlashCommandExecutionCoverage(visible),
    sources: [
      coverageBucket("builtin", "Built-in", all, visible, (entry) => entry.source === "builtin"),
      coverageBucket("extension", "Extension", all, visible, (entry) => entry.source === "extension")
    ],
    categories: CHAT_COMMAND_CATEGORY_ORDER.map((category) =>
      coverageBucket(category, CHAT_COMMAND_CATEGORY_LABELS[category], all, visible, (entry) => entry.category === category)
    ),
    effects: CHAT_COMMAND_TURN_EFFECT_ORDER.map((effect) =>
      coverageBucket(effect, CHAT_COMMAND_TURN_EFFECT_LABELS[effect], all, visible, (entry) => entry.turnEffect === effect)
    ),
    filters,
    // OT-FIX-TUI-1-d: a filtered list points at the release inspection path only for OMEGA_MAINTAINER=1, the
    // path's commands being maintainer commands; otherwise at the full reference.
    next: filtered
      ? [...CHAT_COMMAND_GUIDE_LOOP, ...(chatMaintainerCommandsListed() ? FIRST_RELEASABLE_CHAT_PHASE_INSPECTION_PATH : ["/commands --all --json"])]
      : [...CHAT_COMMAND_GUIDE_LOOP, "/commands --category workflow --json", "/commands --effect model-turn --json"]
  };
}

function buildCommandLearnabilityCoverage(visible: readonly ChatCommandPaletteRecord[]): ChatCommandLearnabilityCoverage {
  const criteria: readonly ChatCommandLearnabilityCriterion[] = [
    learnabilityCriterion("category", "category and category label", visible, (entry) =>
      entry.category.length > 0 && entry.categoryLabel.length > 0
    ),
    learnabilityCriterion("usage", "typed usage form", visible, (entry) =>
      entry.usage.trim().length > 0 && entry.usage.trim().startsWith(entry.name)
    ),
    learnabilityCriterion("turn-effect", "turn effect and effect label", visible, (entry) =>
      entry.turnEffect.length > 0 && entry.effectLabel.length > 0
    ),
    learnabilityCriterion("safety", "operator safety label", visible, (entry) =>
      entry.safetyLabel.trim().length > 0
    ),
    learnabilityCriterion("preview-card", "preview card has purpose, press, and type rows", visible, (entry) =>
      commandLearningRowsInclude(entry, ["for", "press", "type"])
    ),
    learnabilityCriterion("try-example", "preview card has a try example", visible, (entry) =>
      commandLearningRowsInclude(entry, ["try"])
    ),
    learnabilityCriterion("safe-next", "preview card has a safe next step", visible, (entry) =>
      commandLearningRowsInclude(entry, ["next"])
    ),
  ];
  return {
    protocol: "omega-chat-command-learnability-coverage/v0",
    releaseGate: "REL2-slash-command-learning",
    status: criteria.every((criterion) => criterion.missing.length === 0) ? "complete" : "incomplete",
    criteria,
  };
}

function learnabilityCriterion(
  id: ChatCommandLearnabilityCriterionId,
  label: string,
  visible: readonly ChatCommandPaletteRecord[],
  predicate: (entry: ChatCommandPaletteRecord) => boolean
): ChatCommandLearnabilityCriterion {
  const missing = visible.filter((entry) => !predicate(entry)).map((entry) => entry.name);
  return {
    id,
    label,
    total: visible.length,
    passed: visible.length - missing.length,
    missing,
  };
}

function commandLearningRowsInclude(
  entry: ChatCommandPaletteRecord,
  labels: readonly string[]
): boolean {
  const rowLabels = new Set(entry.learning.rows.map((row) => row.label));
  return labels.every((label) => rowLabels.has(label));
}

function buildCommandDiscoveryTabs(
  all: readonly ChatCommandPaletteRecord[],
  visible: readonly ChatCommandPaletteRecord[]
): ChatCommandDiscoveryTabSummary {
  const outcomes: ChatCommandDiscoveryOutcomeTab[] = [];
  for (const id of CHAT_COMMAND_DISCOVERY_OUTCOME_ORDER) {
    const total = all.filter((entry) => slashDiscoveryFlow(entry)?.id === id).length;
    if (total === 0) {
      continue;
    }
    const guide = slashDiscoveryFlowGuide(`flow:${id}`, all);
    if (guide === undefined) {
      continue;
    }
    outcomes.push({
      id,
      label: guide.label,
      detail: guide.detail,
      total,
      visible: visible.filter((entry) => slashDiscoveryFlow(entry)?.id === id).length,
      commands: guide.commands,
      examples: guide.examples,
      safeNext: guide.safeNext,
      filterCommand: `/commands ${id} --json`
    });
  }
  return {
    protocol: "omega-chat-command-tabs/v0",
    outcomes,
    categories: CHAT_COMMAND_CATEGORY_ORDER.map((category) => ({
      id: category,
      label: CHAT_COMMAND_CATEGORY_LABELS[category],
      total: all.filter((entry) => entry.category === category).length,
      visible: visible.filter((entry) => entry.category === category).length,
      filterCommand: `/commands --category ${category} --json`
    })),
    effects: CHAT_COMMAND_TURN_EFFECT_ORDER.map((effect) => ({
      id: effect,
      label: CHAT_COMMAND_TURN_EFFECT_LABELS[effect],
      total: all.filter((entry) => entry.turnEffect === effect).length,
      visible: visible.filter((entry) => entry.turnEffect === effect).length,
      filterCommand: `/commands --effect ${effect} --json`
    })),
    next: [
      "/commands --json",
      "/commands route --json",
      "/commands --category workflow --json",
      "/commands --effect model-turn --json",
      "/help <command>"
    ]
  };
}

function buildCommandHomeSummary(all: readonly ChatCommandPaletteRecord[]): ChatCommandHomeSummary {
  const byToken = new Map<string, ChatCommandPaletteRecord>();
  for (const entry of all) {
    for (const token of commandTokens(entry)) {
      byToken.set(normalizeCommandToken(token), entry);
    }
  }
  const sections = CHAT_COMMAND_HOME_SECTIONS.map((section) => ({
    title: section.title,
    intent: section.intent,
    commands: section.commands
      .map((command) => {
        const token = command.trim().split(/\s+/, 1)[0] ?? command;
        const entry = byToken.get(normalizeCommandToken(token));
        return entry === undefined ? undefined : commandHomeRow(entry, command);
      })
      .filter((entry): entry is ChatCommandHomeRow => entry !== undefined)
  }));
  const visibleCommands = sections.flatMap((section) => section.commands);
  return {
    protocol: "omega-chat-command-home/v0",
    modelTurn: false,
    commandCenter: buildCommandCenterSummary("/home"),
    inventory: {
      total: all.length,
      visible: visibleCommands.length
    },
    tabs: buildCommandDiscoveryTabs(all, all),
    sections,
    effectLabels: CHAT_COMMAND_TURN_EFFECT_ORDER.map((effect) => ({
      id: effect,
      label: CHAT_COMMAND_TURN_EFFECT_LABELS[effect],
      safetyLabel: CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS[effect],
      startsModelTurn: effect !== "command-only"
    })),
    next: [
      ...CHAT_COMMAND_GUIDE_LOOP
    ]
  };
}

function commandHomeRow(entry: ChatCommandPaletteRecord, requestedCommand?: string): ChatCommandHomeRow {
  const examples = entry.examples?.slice(0, 2);
  const safeNext = entry.safeNext?.slice(0, 3);
  const requestedToken = requestedCommand?.trim().split(/\s+/, 1)[0];
  return {
    name: entry.name,
    displayCommand: (requestedToken !== undefined ? CHAT_COMMAND_HOME_DISPLAY_COMMANDS[requestedToken] : undefined) ?? CHAT_COMMAND_HOME_DISPLAY_COMMANDS[entry.name] ?? entry.name,
    aliases: entry.aliases,
    summary: entry.summary,
    usage: entry.usage,
    category: entry.category,
    categoryLabel: entry.categoryLabel,
    turnEffect: entry.turnEffect,
    effectLabel: CHAT_COMMAND_TURN_EFFECT_LABELS[entry.turnEffect],
    safetyLabel: commandHomeSafetyLabel(entry),
    ...(examples !== undefined && examples.length > 0 ? { examples } : {}),
    ...(safeNext !== undefined && safeNext.length > 0 ? { safeNext } : {})
  };
}

function commandHomeSafetyLabel(entry: ChatCommandPaletteRecord): string {
  const firstSafety = entry.safety?.[0]?.trim().replace(/\.$/u, "");
  if (firstSafety !== undefined && firstSafety.length > 0) {
    return firstSafety;
  }
  return CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS[entry.turnEffect];
}

function coverageCount(total: readonly unknown[], visible: readonly unknown[]): ChatCommandCoverageCount {
  return { total: total.length, visible: visible.length };
}

function coverageBucket<T extends string>(
  id: T,
  label: string,
  all: readonly ChatCommandPaletteRecord[],
  visible: readonly ChatCommandPaletteRecord[],
  predicate: (entry: ChatCommandPaletteRecord) => boolean
): ChatCommandCoverageBucket<T> {
  return {
    id,
    label,
    total: all.filter(predicate).length,
    visible: visible.filter(predicate).length
  };
}

function buildCommandQuickstartSummary(visible: readonly ChatCommandPaletteRecord[]): ChatCommandQuickstartSummary {
  const visibleNames = new Set(visible.map((entry) => entry.name));
  return {
    protocol: "omega-chat-command-quickstart/v0",
    firstReleasableChatPhase: {
      phase: "M-1",
      label: FIRST_RELEASABLE_CHAT_PHASE_LABEL,
      scope: "inspection-path",
      modelTurn: false,
      summary: "Inspect release status, verification proof contract, checklist, safe command-only runner, persisted run evidence, read-only package verdict, package proof, package evidence, release notes, component versions, framework surface, readiness, progress, and blockers.",
      commands: FIRST_RELEASABLE_CHAT_PHASE_INSPECTION_PATH,
      visibleCommands: FIRST_RELEASABLE_CHAT_PHASE_INSPECTION_PATH.filter((command) =>
        visibleNames.has(command.split(/\s+/, 1)[0] ?? command)
      ),
      releaseProof: CHAT_M1_RELEASE_PROOF_METADATA
    }
  };
}

export function renderCommandCheatsheet(options: { readonly json?: boolean; readonly color?: boolean } = {}): string {
  if (options.json === true) {
    return `${JSON.stringify({
      cheatsheet: {
        protocol: "omega-chat-command-cheatsheet/v0",
        modelTurn: false,
        priority: buildChatReleasePriorityPlan("/quickstart --json"),
        sections: CHAT_COMMAND_CHEATSHEET_SECTIONS
      }
    })}\n`;
  }
  const s = chatStyle(options.color === true);
  // OT-FIX-TUI-1-d: the "PM order" and "Owner commands" lines, the release sections and the release phase name
  // maintainer commands, so the human guide prints them only for OMEGA_MAINTAINER=1; the other sections leave out
  // any maintainer command they list. `--json` keeps every section.
  const maintainer = chatMaintainerCommandsListed();
  const sections = maintainer
    ? CHAT_COMMAND_CHEATSHEET_SECTIONS
    : CHAT_COMMAND_CHEATSHEET_SECTIONS
      .filter((section) => !CHAT_COMMAND_CHEATSHEET_RELEASE_SECTIONS.has(section.title))
      .map((section) => ({
        ...section,
        // OT-FIX-TUI-1-c: an intent that points at a maintainer command ("release proof") reads without it.
        intent: CHAT_COMMAND_OFFERED_SECTION_INTENTS[section.title] ?? section.intent,
        commands: offeredChatCommands(section.commands)
      }))
      .filter((section) => section.commands.length > 0);
  return [
    "",
    `  ${s.bold("Omega chat quickstart:")}`,
    ...(maintainer
      ? [
          `  ${s.muted("PM order:")} ${formatChatReleasePriorityPath(buildChatReleasePriorityPlan("/quickstart"), "  ->  ")}`,
          `  ${s.muted("Owner commands:")} ${CHAT_RELEASE_PRIORITY_STAGES.map((stage) => stage.ownerCommand).join("  ->  ")}`
        ]
      : []),
    ...sections.flatMap((section) => [
      `  ${s.accent(section.title)}: ${s.muted(section.intent)}`,
      `    ${section.commands.join("  ->  ")}`,
      ...(section.setupReference !== undefined
        ? [
            `    setup reference: ${section.setupReference.protocol} -> ${section.setupReference.nextEntrypoints.join(" | ")}`,
            `    setup proof: ${section.setupReference.proofCommands.join(" | ")}`
          ]
        : []),
      ...(section.proof !== undefined
        ? [
            `    guide: ${section.proof.commands.join("  ->  ")}`,
            `    alias: ${section.proof.guideAliases.join("  |  ")}`,
            `    proof: ${section.proof.releaseProof.command} -> ${section.proof.releaseProof.path} (${section.proof.releaseProof.verificationProtocol})`,
            `    checklist: ${section.proof.releaseProof.checklistCommand} -> ${section.proof.releaseProof.checklistPath} (${section.proof.releaseProof.checklistProtocol})`,
            `    run: ${section.proof.releaseProof.runCommand} -> ${section.proof.releaseProof.runPath} (${section.proof.releaseProof.runProtocol})`,
            `    evidence: ${section.proof.releaseProof.evidenceCommand} -> ${section.proof.releaseProof.evidencePath} (${section.proof.releaseProof.evidenceProtocol})`,
            `    package: ${section.proof.releaseProof.packageCommand} -> ${section.proof.releaseProof.packagePath} (${section.proof.releaseProof.packageProtocol})`,
            `    package proof: ${section.proof.releaseProof.packageProofCommand} -> ${section.proof.releaseProof.packageProofPath} (${section.proof.releaseProof.packageProofProtocol})`,
            `    package evidence: ${section.proof.releaseProof.packageEvidenceCommand} -> ${section.proof.releaseProof.packageEvidencePath} (${section.proof.releaseProof.packageEvidenceProtocol})`,
            `    notes: ${section.proof.releaseProof.notesCommand} -> ${section.proof.releaseProof.notesPath} (${section.proof.releaseProof.notesProtocol})`,
            `    sequence: ${formatReleasePackageSequence(section.proof.releaseProof.releasePackageSequence)}`,
            `    handoff package: ${section.proof.releaseProof.command} -> ${section.proof.releaseProof.handoffPackagePath} (${section.proof.releaseProof.handoffPackageProtocol})`,
            `    queue: ${section.proof.queue.command} -> ${section.proof.queue.path}`,
            `    verify: ${section.proof.evidenceCommands.slice(0, 6).join("  |  ")}`
          ]
        : [])
    ]),
    "",
    ...(maintainer ? [`  ${s.muted("Release phase:")} ${FIRST_RELEASABLE_CHAT_PHASE_INSPECTION_PATH.join("  ->  ")}`] : []),
    `  ${s.muted("Search commands: /help <query> · /help --category workflow · /help --effect model-turn")}`,
    `  ${s.muted("Inspect one command: /help /review · Machine inventory: /commands --json")}`,
    ""
  ].join("\n");
}

export function renderCommandQuickstart(options: { readonly json?: boolean; readonly full?: boolean } = {}): string {
  if (options.json === true || options.full === true) {
    return renderCommandCheatsheet(options.json === true ? { json: true } : {});
  }
  return renderReleaseV1Quickstart({ json: false });
}

/**
 * OT-FIX-TUI-1-c: a guide or command-home section's intent as a person reads it without OMEGA_MAINTAINER=1, for the
 * sections whose intent points at a maintainer command. "Current Readiness" jumps to "release proof", run by
 * /release checklist; without the variable it names only the steps the user can run. `--json` keeps each section's own.
 */
const CHAT_COMMAND_OFFERED_SECTION_INTENTS: Readonly<Record<string, string>> = {
  "Current Readiness": "read the local readiness strip, then jump to setup, context, work, or handoff"
};

/** The cheatsheet sections that walk the release itself; the human guide prints them only for OMEGA_MAINTAINER=1. */
const CHAT_COMMAND_CHEATSHEET_RELEASE_SECTIONS: ReadonlySet<string> = new Set([
  "Release Today",
  "PM Priority",
  "Release Phase",
  "Release Shortcuts",
  "M-1 Guide"
]);

/** The maintainer command whose name or alias is exactly `query` (`/release`, `/m1`), whatever OMEGA_MAINTAINER says. */
function findMaintainerCommandRecord(
  palette: readonly ChatSlashPaletteEntry[],
  query: string
): ChatCommandPaletteRecord | undefined {
  return commandPaletteRecords(palette, { includeMaintainer: true }).find((entry) =>
    CHAT_MAINTAINER_COMMANDS.includes(entry.name) &&
    commandTokens(entry).some((candidate) => normalizeCommandToken(candidate) === normalizeCommandToken(query))
  );
}

/** The `maintainerCommand` field of a `--json` lookup by a maintainer command's name or alias. */
function maintainerLookupRecord(query: string, entry: ChatCommandPaletteRecord): {
  readonly name: string;
  readonly aliasOf?: string;
  readonly runsWhenTyped: true;
  readonly listedWhen: "OMEGA_MAINTAINER=1";
} {
  const typed = query.trim().toLowerCase();
  return {
    name: typed,
    ...(typed !== entry.name ? { aliasOf: entry.name } : {}),
    runsWhenTyped: true,
    listedWhen: "OMEGA_MAINTAINER=1"
  };
}

/** `/help /release` without OMEGA_MAINTAINER=1: what the command is, that it runs when typed, and how to list it. */
function renderMaintainerLookup(query: string, entry: ChatCommandPaletteRecord, color = false): string {
  const s = chatStyle(color);
  const record = maintainerLookupRecord(query, entry);
  const what = record.aliasOf !== undefined
    ? `${record.name} is an alias of ${record.aliasOf}, a maintainer command`
    : `${record.name} is a maintainer command`;
  return (
    `\n  ${s.bold(`${what}, for the people who ship Omega.`)}\n` +
    `  ${s.muted("Typed, it runs. The menus, Tab completion and /help all list it only when OMEGA_MAINTAINER=1 is set.")}\n` +
    `  ${s.muted(`To read its card, set OMEGA_MAINTAINER=1, then /help ${entry.name}`)}\n`
  );
}

function buildM1CheatsheetProof(): ChatCommandCheatsheetProof {
  const verification = Object.values(M1_ACCEPTANCE_WORKFLOW_VERIFICATION);
  return {
    protocol: "omega-chat-command-cheatsheet-proof/v0",
    source: "m1-acceptance",
    verificationCatalog: "chat/m1-acceptance-verification.ts",
    commands: ["/workflow m1 --json", "/readiness --json"],
    guideAliases: ["/acceptance --json"],
    releaseProof: CHAT_M1_RELEASE_PROOF_METADATA,
    queue: {
      command: "/readiness --json",
      path: "readiness.acceptanceRun.commandQueue",
      description: "copy the literal runnable M-1 command queue from the readiness receipt"
    },
    evidenceCommands: dedupe([
      ...verification.flatMap((step) => step.evidenceCommands),
      CHAT_M1_RELEASE_PROOF_METADATA.checklistCommand
    ]),
    passCriteria: dedupe(verification.flatMap((step) => step.passCriteria)),
    next: [
      "/workflow m1 --json",
      "/readiness --json",
      "/release --json",
      "/release checklist --json",
      "/release run --json",
      "/release evidence --json",
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json",
      "/copy-context --json",
      "/handoff --json"
    ]
  };
}

function dedupe(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function formatCommandPaletteRow(entry: ChatCommandPaletteRecord, width: number): string {
  const aliases = entry.aliases.length > 0 ? ` (aliases: ${entry.aliases.join(", ")})` : "";
  const usage = entry.usage !== entry.name ? ` · ${entry.usage}` : "";
  const turnEffect = entry.turnEffect !== "command-only" ? ` · ${entry.turnEffect}` : "";
  return `  ${entry.name.padEnd(width)} ${entry.summary}${aliases}${usage}${turnEffect}`;
}

function formatCommandOutcomeTabSummary(tabs: ChatCommandDiscoveryTabSummary): string {
  if (tabs.outcomes.length === 0) {
    return "none";
  }
  return tabs.outcomes
    .map((tab) => `${tab.label} ${tab.visible}/${tab.total}`)
    .join(" · ");
}

function formatCommandHomeRow(entry: ChatCommandHomeRow, width: number): string {
  const aliases = entry.aliases.length > 0 ? ` (aliases: ${entry.aliases.join(", ")})` : "";
  return `    ${entry.displayCommand.padEnd(width)} ${entry.summary}${aliases} [${entry.effectLabel}; safety: ${entry.safetyLabel}]`;
}

function commandSearchText(entry: ChatCommandPaletteRecord): string {
  const quickstart = entry.quickstart;
  const setupReference = entry.setupReference;
  const cheatsheetSections = commandCheatsheetSections(entry);
  return [
    entry.name,
    ...entry.aliases,
    entry.summary,
    entry.usage,
    entry.turnEffect,
    entry.effectLabel,
    entry.safetyLabel,
    entry.category,
    entry.categoryLabel,
    ...entry.learning.badges.map((badge) => badge.label),
    ...entry.learning.rows.flatMap((row) => [row.label, row.value]),
    ...(entry.examples ?? []),
    ...(entry.safeNext ?? []),
    ...(entry.nextSteps ?? []),
    ...(entry.safety ?? []),
    ...(entry.notes ?? []),
    quickstart?.phase,
    quickstart?.label,
    quickstart?.role,
    ...(quickstart?.commands ?? []),
    quickstart?.releaseProof?.command,
    quickstart?.releaseProof?.receiptProtocol,
    quickstart?.releaseProof?.verificationProtocol,
    quickstart?.releaseProof?.path,
    quickstart?.releaseProof?.checklistCommand,
    quickstart?.releaseProof?.checklistProtocol,
    quickstart?.releaseProof?.checklistPath,
    quickstart?.releaseProof?.runCommand,
    quickstart?.releaseProof?.runProtocol,
    quickstart?.releaseProof?.runPath,
    quickstart?.releaseProof?.evidenceCommand,
    quickstart?.releaseProof?.evidenceProtocol,
    quickstart?.releaseProof?.evidencePath,
    quickstart?.releaseProof?.packageCommand,
    quickstart?.releaseProof?.packageProtocol,
    quickstart?.releaseProof?.packagePath,
    quickstart?.releaseProof?.packageProofCommand,
    quickstart?.releaseProof?.packageProofProtocol,
    quickstart?.releaseProof?.packageProofPath,
    quickstart?.releaseProof?.packageEvidenceCommand,
    quickstart?.releaseProof?.packageEvidenceProtocol,
    quickstart?.releaseProof?.packageEvidencePath,
    quickstart?.releaseProof?.notesCommand,
    quickstart?.releaseProof?.notesProtocol,
    quickstart?.releaseProof?.notesPath,
    quickstart?.releaseProof?.releasePackageSequence.command,
    quickstart?.releaseProof?.releasePackageSequence.protocol,
    quickstart?.releaseProof?.releasePackageSequence.path,
    ...(quickstart?.releaseProof?.releasePackageSequence.commands ?? []),
    quickstart?.releaseProof?.releasePackageSequence.afterRunProofCommand,
    quickstart?.releaseProof?.releasePackageSequence.runnerDisposition,
    quickstart?.releaseProof?.handoffPackageProtocol,
    quickstart?.releaseProof?.handoffPackagePath,
    quickstart?.releaseProof?.description,
    ...(setupReference !== undefined ? commandSetupReferenceSearchParts(setupReference) : []),
    ...cheatsheetSections.flatMap((section) => [
      section.title,
      section.intent,
      ...section.commands
    ])
  ]
    .filter((part): part is string => part !== undefined)
    .join(" ")
    .toLowerCase();
}

function commandSetupReferenceSearchParts(reference: ChatSetupCommandReference): readonly string[] {
  return [
    "setup onboarding proof command reference",
    reference.protocol,
    reference.entrypoint,
    ...reference.aliases,
    ...reference.nextEntrypoints,
    ...reference.modeOrder,
    ...reference.aliasModeOrder,
    ...Object.entries(reference.modeAliases).flatMap(([mode, aliases]) => [mode, ...aliases]),
    ...reference.valid,
    ...reference.examples,
    ...reference.scriptSequence,
    ...reference.proofCommands,
    ...reference.routeInspectionCommands
  ];
}

function commandCheatsheetSections(entry: ChatCommandPaletteRecord): readonly ChatCommandCheatsheetSection[] {
  const tokens = new Set(commandTokens(entry).map(normalizeCommandToken));
  return CHAT_COMMAND_CHEATSHEET_SECTIONS.filter((section) =>
    section.commands.some((command) => {
      const token = command.split(/\s+/, 1)[0] ?? command;
      return tokens.has(normalizeCommandToken(token));
    })
  );
}

/**
 * The single-command help card mirrors the TUI's compact learn card: what it does,
 * how to type it, one example, one next step, and whether anything is sent to the AI.
 * Everything else (categories, release metadata, safety notes) stays in the
 * unchanged machine record behind `/commands <name> --json`.
 */
function renderCommandDetail(entry: ChatCommandPaletteRecord, color = false): string {
  const s = chatStyle(color);
  const coach = entry.learning.coach;
  const effectLine = entry.turnEffect === "command-only"
    ? "instant — nothing sent to the AI"
    : "asks the AI";
  return [
    "",
    `  ${entry.name} — ${entry.summary}`,
    `  usage  ${coach.usage}`,
    ...(coach.example !== undefined ? [`  try    ${coach.example}`] : []),
    ...(coach.next !== undefined ? [`  next   ${coach.next}`] : []),
    ...(entry.aliases.length > 0 ? [`  also   ${entry.aliases.join(", ")}`] : []),
    ...(entry.notes?.map((note) => `  note   ${note}`) ?? []),
    `  ${s.muted(effectLine)}`,
    ""
  ].join("\n");
}

function formatReleasePackageSequence(sequence: ChatCommandReleasePackageSequenceMetadata): string {
  return `${sequence.command} -> ${sequence.path} (${sequence.protocol})`;
}

function commandUsage(name: string, summary: string, acceptsArgs: boolean): string {
  const curated = CHAT_COMMAND_USAGE_BY_NAME[name];
  if (curated !== undefined) {
    return curated;
  }
  const usageFromSummary = summary.match(/—\s*(\/\S.*)$/u)?.[1]?.trim();
  if (usageFromSummary !== undefined && usageFromSummary.startsWith(name) && isWholeUsageForm(usageFromSummary)) {
    return usageFromSummary;
  }
  return acceptsArgs ? `${name} [args]` : name;
}

/**
 * GATE-CT-015 — A SUMMARY THAT MENTIONS THE COMMAND IS NOT A USAGE FORM.
 *
 * The convention above is that a summary may END with `— /cmd <typed form>`, and {@link commandUsage}
 * lifts that tail as the command's usage ("simplify code with a governed cleanup workflow —
 * /simplify [target]"). The GATE-CT-008 fix put a `— /browser …` clause INSIDE a PARENTHETICAL
 * ("… (Chromium — /browser says headless or visible)"), so the same match cut the sentence open and
 * the help card rendered `usage  /browser says headless or visible)` and `try    …)` — a prose
 * fragment carrying a closing paren that never opened. Both lines lied about how to type the command.
 *
 * The signal that separates the two is structural, not editorial: a usage form is a WHOLE thing —
 * every bracket it closes, it opened — while a fragment sliced out of the middle of a sentence is
 * not. So a candidate with unbalanced delimiters is rejected and the honest `${name} [args]` fallback
 * stands, no matter how the description happens to mention the command by name. Verified against all
 * 189 palette rows: `/browser` is the only one this rejects.
 */
function isWholeUsageForm(usage: string): boolean {
  const pairs: ReadonlyArray<readonly [open: string, close: string]> = [["(", ")"], ["[", "]"], ["{", "}"]];
  return pairs.every(([open, close]) => {
    let depth = 0;
    for (const char of usage) {
      if (char === open) {
        depth += 1;
      } else if (char === close) {
        depth -= 1;
        if (depth < 0) {
          return false; // closes something it never opened — a fragment, not a form
        }
      }
    }
    return depth === 0;
  });
}

function commandTokens(entry: ChatCommandPaletteRecord): readonly string[] {
  return [entry.name, ...entry.aliases];
}

function findCommandRecordByToken(
  records: readonly ChatCommandPaletteRecord[],
  token: string
): ChatCommandPaletteRecord | undefined {
  const needle = normalizeCommandToken(token);
  return records.find((entry) => commandTokens(entry).some((candidate) => normalizeCommandToken(candidate) === needle));
}

function suggestCommandRecords(token: string, rows: readonly ChatCommandPaletteRecord[], limit = 5): ChatCommandPaletteRecord[] {
  const needle = normalizeCommandToken(token);
  if (needle.length === 0) {
    return rows.slice(0, limit);
  }
  return rows
    .map((entry, index) => {
      const score = Math.min(...commandTokens(entry).map((candidate) => commandSuggestionScore(needle, normalizeCommandToken(candidate))));
      return Number.isFinite(score) ? { entry, score, index } : undefined;
    })
    .filter((item): item is { entry: ChatCommandPaletteRecord; score: number; index: number } => item !== undefined)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .slice(0, limit)
    .map((item) => item.entry);
}

function normalizeCommandToken(value: string): string {
  return value.toLowerCase().replace(/^\//, "").replace(/^user:/, "");
}

function commandSuggestionScore(needle: string, candidate: string): number {
  if (candidate === needle) {
    return 0;
  }
  if (candidate.startsWith(needle)) {
    return 1 + (candidate.length - needle.length) / 100;
  }
  if (needle.startsWith(candidate)) {
    return 3 + (needle.length - candidate.length) / 100;
  }
  const contains = candidate.indexOf(needle);
  if (contains >= 0) {
    return 8 + contains / 100;
  }
  const distance = editDistance(needle, candidate);
  const maxDistance = needle.length <= 4 ? 1 : needle.length <= 8 ? 2 : 3;
  return distance <= maxDistance ? 20 + distance + candidate.length / 100 : Number.POSITIVE_INFINITY;
}

function editDistance(a: string, b: string): number {
  // Damerau-Levenshtein (optimal string alignment): adjacent transpositions
  // cost 1, so typos like "hlep" -> "help" stay within the suggestion window.
  const rows: number[][] = Array.from(
    { length: a.length + 1 },
    (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= a.length; i += 1) {
    const row = rows[i] ?? [];
    const previousRow = rows[i - 1] ?? [];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(
        (previousRow[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        (previousRow[j - 1] ?? 0) + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, (rows[i - 2]?.[j - 2] ?? 0) + 1);
      }
      row[j] = value;
    }
  }
  return rows[a.length]?.[b.length] ?? Math.max(a.length, b.length);
}
