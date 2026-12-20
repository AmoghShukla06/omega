import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import type { ConnectVendor } from "../connect/store.js";
import { UNUSED_CLAUDE_TOKEN_REASON } from "../connect/backend.js";
import { resolveProjectId } from "./agent-runtime.js";
import {
  CHAT_ACTIVE_TURN_RECOVERY_COMMANDS
} from "./active-turn-input.js";
import {
  resolveChatBackend,
  extractUnknownModelLine,
  isGatewayEndpointMissing,
  isUnknownModelResolutionMessage,
  UNKNOWN_MODEL_FIX
} from "./backend-resolution.js";
import {
  augmentArgsWithConfig,
  loadChatConfigWithDiagnostics,
  type ChatConfig
} from "./config.js";
import { customProviderDefaultModel } from "./custom-providers.js";
import { providerNameNotShown, shownProviderName } from "../provider-name-refusal.js";
import type { ChatConfigDiagnostic } from "./config.js";
import {
  chatProviderBackendChoices,
  chatProviderBackendId,
  chatProviderCatalog,
  chatProviderCatalogEntryForBackend,
  chatProviderDefaultModel,
  chatProviderVendor
} from "./provider-catalog.js";
import {
  buildChatSetupRequiredGuidance,
  formatChatSetupRequiredGuidance,
  type ChatSetupRequiredGuidance
} from "./setup-surface.js";
import { CHAT_FAILURE_RECOVERY_COMMANDS } from "./retry-surface.js";
import { requestedChatBackend } from "./requested-backend.js";
import { chatRequestedModel } from "./session-model-label.js";
import { isRichChatMode } from "./terminal-io.js";

// The startup runtime names the session's model and the name typed for it; its consumers read the label helpers here.
export { chatRequestedModel, formatChatModelLabel, requestedModelName, type ChatRequestedModel } from "./session-model-label.js";
import type { ChatCommandIo } from "./types.js";
import { resolveWorkspaceRoot } from "./workspace-root.js";
import { hasFlag, valueAfter } from "./utils.js";

export const CHAT_STARTUP_LIVE_TERMINAL_UX_PROTOCOL = "omega-chat-startup-live-terminal-ux/v0";
export const CHAT_STARTUP_LOADING_PHASES = [
  "waiting",
  "thinking",
  "tool",
  "composing",
  "retrying",
  "blocked"
] as const;
export const CHAT_STARTUP_TERMINAL_STATES = [
  "queued",
  "running",
  "streaming",
  "retrying",
  "blocked",
  "recovery"
] as const;
export const CHAT_STARTUP_STOP_COMMANDS = ["/stop", "/cancel"] as const;

export interface ChatStartupLiveTerminalUx {
  readonly protocol: typeof CHAT_STARTUP_LIVE_TERMINAL_UX_PROTOCOL;
  readonly source: "startup-runtime";
  readonly status: "ready" | "recovery";
  readonly reason: "startup-resolved" | "startup-auth-failure" | "startup-unknown-model" | "startup-unknown-backend";
  readonly backend: string;
  readonly model: string;
  readonly terminal: {
    readonly json: boolean;
    readonly rich: boolean;
    readonly usingReadline: boolean;
  };
  readonly loading: {
    readonly phases: typeof CHAT_STARTUP_LOADING_PHASES;
    readonly terminalStates: typeof CHAT_STARTUP_TERMINAL_STATES;
    readonly startupState: "loading-backend" | "backend-ready" | "setup-required";
    readonly firstTurnState: "waiting";
    readonly activeTurnStatusline: "status=<queued|running|streaming|retrying|blocked>";
    readonly clearsBeforeStreamingText: true;
    readonly transitions: readonly ChatStartupLiveTerminalTransition[];
  };
  readonly streaming: {
    readonly firstTextAction: "clear-transient-activity-line";
    readonly statusline: "status=streaming";
    readonly finalRender: "append-missing-suffix-only";
    readonly duplicateStreamedText: false;
  };
  readonly activeTurn: {
    readonly active: false;
    readonly nextTurn: 1;
    readonly queueChip: "hidden-until-active-or-queued";
    readonly queueCounts: {
      readonly queued: 0;
      readonly nextTurnInputs: 0;
      readonly afterTurnCommands: 0;
    };
    readonly promptText: "queue-next-turn";
    readonly modelTurnSlash: "queue-next-turn";
    readonly unknownSlash: "queue-next-turn";
    readonly commandOnlySlash: "drain-after-active-turn";
    readonly immediateInspectSlash: "live-inspect";
    readonly stopCancel: "abort-active-turn-not-queued";
    readonly recoveryCommands: typeof CHAT_ACTIVE_TURN_RECOVERY_COMMANDS;
  };
  readonly recovery: {
    readonly afterFailureStatus: "recovery";
    readonly afterInterruptStatus: "recovery";
    readonly statusline: "status=recovery";
    readonly automaticReplay: false;
    readonly previewCommand: "/retry --json";
    readonly modelTurnCommand: "/retry";
    readonly inspect: readonly ["/activity --json", "/now --json", "/queue --json", "/status --json", "/history --json", "/last"];
    readonly stop: typeof CHAT_STARTUP_STOP_COMMANDS;
    readonly commands: typeof CHAT_FAILURE_RECOVERY_COMMANDS;
  };
  readonly startupRemediation: {
    readonly modelTurns: "allowed-after-startup" | "blocked-until-setup";
    readonly firstRun: readonly ["/instructions --json", "/onboarding --json"];
    readonly setup: readonly ["/setup check --json", "/setup verify --json", "/setup smoke --json"];
    readonly retryStartup: "retry-start";
    readonly message: string;
  };
  readonly visibleIn: readonly ["/activity --json", "/now --json", "/queue --json", "/status --json", "/actions --json"];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export interface ChatStartupLiveTerminalTransition {
  readonly from: "startup" | "waiting" | "thinking" | "tool" | "composing" | "retrying" | "blocked";
  readonly event: string;
  readonly to: "waiting" | "thinking" | "tool" | "composing" | "retrying" | "blocked" | "recovery" | "ready";
  readonly terminalState: typeof CHAT_STARTUP_TERMINAL_STATES[number] | "ready";
  readonly visible: string;
}

export interface ChatProjectPrerequisite {
  readonly kind: "workspace" | "config" | "tool";
  readonly message: string;
  readonly fix: string;
}

export interface ChatStartupRuntime {
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly config: ChatConfig;
  readonly configDiagnostics: readonly ChatConfigDiagnostic[];
  readonly projectPrerequisites: readonly ChatProjectPrerequisite[];
  readonly cfgArgs: readonly string[];
  readonly rich: boolean;
  readonly usingReadline: boolean;
  readonly provider: ModelProvider;
  /**
   * The session's model: the id the backend resolved (`claude-fable-5-1` for `--model fable`), else the `--model`
   * value, else the provider id. Pricing, the route and the saved session read it.
   */
  readonly model: string;
  /** Opt-in per-turn automatic model selection (`--model auto`). */
  readonly autoModel?: boolean;
  /**
   * The `--model` name as typed (trimmed) when it names a different id than {@link model} (`fable`), else absent.
   * A person reads both as `claude-fable-5-1 (from fable)` (`session-model-label.ts`).
   */
  readonly requestedModel?: string;
  readonly activeProviderId: string;
  readonly chatVendor: ConnectVendor | undefined;
  readonly liveTerminalUx: ChatStartupLiveTerminalUx;
  /**
   * The backend name exactly as requested at launch (`--backend <name>`, trimmed), before catalog
   * resolution canonicalizes aliases (`codex` → `openai`). `undefined` when no backend was named.
   * Benchmark route witnesses attest THIS name: a campaign declares the requested route, while the
   * resolved provider identity travels in the witness's provider fields.
   */
  readonly requestedBackend: string | undefined;
  /** True only when no backend was configured and the implicit echo fallback answered resolution. */
  readonly keylessFallback: boolean;
}

export interface ChatStartupFailureContext {
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly configDiagnostics: readonly ChatConfigDiagnostic[];
  readonly cfgArgs: readonly string[];
  readonly rich: boolean;
  readonly usingReadline: boolean;
  readonly backend: string;
  readonly model: string;
  readonly liveTerminalUx: ChatStartupLiveTerminalUx;
  /** The setup receipt the failure printed; a one-shot's `--json` keeps only its plain fields (chat-command/startup.ts). */
  readonly guidance?: ChatSetupRequiredGuidance;
}

/**
 * X-7 — A STARTUP FAILURE MUST BE READABLE BEFORE IT IS COMPLETE.
 *
 * The failure message the operator gets is the setup-required guidance receipt plus the live-terminal-UX
 * protocol receipt: ~60 lines of machine-shaped `--json` field dumps. Measured against the built CLI in a
 * PTY (`omega chat --backend vertex --model gemini-3.5-flash`), the ONE line that says what actually went
 * wrong — `detail   unknown custom provider: vertex` — was line 4 of 60, and nothing anywhere in those 60
 * lines listed the backend names that WOULD have worked. That is the owner's "unexplained dead start":
 * the product knew the cause and knew the fix and printed neither where a human reads.
 *
 * This is the two-to-five-line answer, built from the SAME facts (the resolver's own detail string and the
 * provider catalog — no invented diagnosis). It is prepended to the human message so it is read first, and
 * carried structurally on the failure so a surface (the TUI) can render it as its own card instead of
 * re-parsing 60 lines of receipt.
 */
export interface ChatStartupActionableFailure {
  /** One line: what went wrong, in the operator's words. */
  readonly summary: string;
  /** Concrete next steps, each `label` + `text`. Every one is runnable in this product. */
  readonly fixes: readonly { readonly label: string; readonly text: string }[];
}

export type ChatStartupRuntimeResolution =
  | { readonly ok: true; readonly runtime: ChatStartupRuntime }
  | {
      readonly ok: false;
      readonly message: string;
      readonly actionable: ChatStartupActionableFailure;
      readonly context: ChatStartupFailureContext;
    };

/** `resolveChatBackend`'s wording when the `--backend` name is not a catalog vendor or a declared custom one. */
const UNKNOWN_BACKEND_DETAIL = /^unknown custom provider:/i;

/** `formatModelWithoutBackendMessage`'s wording: `--model <id>` with no backend named or configured. */
const MODEL_WITHOUT_BACKEND_DETAIL = /^--model (\S+) names no backend\b/u;

function editDistanceWithin(a: string, b: string, limit: number): boolean {
  if (Math.abs(a.length - b.length) > limit) {
    return false;
  }
  let previous = Array.from({ length: b.length + 1 }, (_unused, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i, ...new Array<number>(b.length).fill(0)];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(substitution, (previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1);
    }
    previous = current;
  }
  return (previous[b.length] ?? limit + 1) <= limit;
}

/**
 * A typo'd backend is the common case, and it is the one the operator can fix in one keystroke. Match
 * against backend names AND their aliases; return the BACKEND either way, since that is what `--backend`
 * takes. Undefined when nothing is close — a wrong guess here is worse than no guess.
 */
function closestBackendName(typed: string): string | undefined {
  const needle = typed.trim().toLowerCase();
  if (needle.length === 0) {
    return undefined;
  }
  for (const entry of chatProviderCatalog()) {
    for (const candidate of [entry.backend, ...entry.aliases]) {
      if (candidate === needle) {
        continue;
      }
      if (editDistanceWithin(needle, candidate, needle.length <= 4 ? 1 : 2)) {
        return entry.backend;
      }
    }
  }
  return undefined;
}

/**
 * The backend list as ONE line: as many names as fit, then how many more. The full alias table on
 * screen was the wall this card exists to replace (measured: 3 wrapped lines + an alias line).
 */
function backendChoicesLine(width: number): string {
  const choices = chatProviderBackendChoices();
  let line = "";
  let shown = 0;
  for (const choice of choices) {
    const next = line.length === 0 ? choice : `${line}, ${choice}`;
    if (next.length > width && shown > 0) break;
    line = next;
    shown += 1;
  }
  return shown < choices.length ? `${line}, … (${choices.length} in all)` : line;
}

/** The resolver's first sentence: the problem. The rest of its detail is remediation we restate. */
function leadingSentence(detail: string): string {
  const match = /^(.+?[.!?])(?:\s|$)/u.exec(detail);
  return (match?.[1] ?? detail).trim();
}

/**
 * The model id, provider and shorthand out of a catalog-miss detail (`Unknown model "x" for provider "y"`, then
 * ` (the shorthand "z" names it)` when a shorthand named the id), falling back to what was requested when the
 * detail has another shape.
 */
function unknownModelParts(detail: string, fallback: { readonly model: string; readonly backend: string }): {
  readonly model: string;
  readonly provider: string;
  readonly shorthand?: string;
} {
  const match = /Unknown model "([^"]+)" for provider "([^"]+)"(?: \(the shorthand "([^"]+)" names it\))?/u.exec(detail);
  return {
    model: match?.[1] ?? fallback.model,
    provider: match?.[2] ?? fallback.backend,
    ...(match?.[3] !== undefined ? { shorthand: match[3] } : {})
  };
}

/**
 * The short card: what went wrong in one line, then the ONE next action (plus at most the facts that
 * action needs). Kinds are told apart by the resolver's own detail string, never guessed:
 *  - an unknown `--backend` lists the real names on one line (and leads with the closest match);
 *  - an unknown `--model` is a catalog miss, so it never offers sign-in advice to a signed-in user;
 *  - a missing credential names the vendor's own sign-in and key, then the restart.
 */
export function buildChatStartupActionableFailure(input: {
  readonly backend: string;
  readonly model: string;
  readonly detail: string;
}): ChatStartupActionableFailure {
  const detail = input.detail.trim().split("\n")[0]?.trim() ?? "";
  if (UNKNOWN_BACKEND_DETAIL.test(detail)) {
    const suggestion = closestBackendName(input.backend);
    return {
      summary: chatBackendNameForCard(input.backend, (shown) => `no backend named "${shown}"`, (notShown) => `no backend: ${notShown}`),
      fixes: [
        suggestion !== undefined
          ? { label: "next", text: `start again with --backend ${suggestion}   (closest match)` }
          : { label: "next", text: "start again with --backend <name>, one of:" },
        { label: "backends", text: backendChoicesLine(72) },
        { label: "custom", text: "declare any other name in OMEGA_PROVIDERS_FILE" }
      ]
    };
  }
  // The resolved backend is the echo placeholder here, so "echo could not start" would name a backend
  // the operator never asked for; the problem is the missing backend, and the fix is to name one.
  const modelWithoutBackend = MODEL_WITHOUT_BACKEND_DETAIL.exec(detail);
  if (modelWithoutBackend !== null) {
    const model = modelWithoutBackend[1]!;
    return {
      summary: `--model ${model} names no backend, and none is configured`,
      fixes: [
        { label: "next", text: `start again with --model <vendor>:${model}   (for example --model openai:gpt-4o-mini)` },
        { label: "or", text: `--backend <vendor> --model ${model}` }
      ]
    };
  }
  if (isUnknownModelResolutionMessage(detail)) {
    const { model, provider, shorthand } = unknownModelParts(detail, input);
    return {
      // `--model fable` with a catalog that lacks claude-fable-5-1 names that id and the shorthand typed for it.
      summary: `model "${model}" is not available on ${provider}${shorthand !== undefined ? ` (the shorthand "${shorthand}" names it)` : ""}`,
      fixes: [
        { label: "next", text: `start again without --model (uses ${provider}'s default)` },
        { label: "list", text: "omega models   (the model ids this install knows)" }
      ]
    };
  }
  const fixes: { readonly label: string; readonly text: string }[] = [];
  const entry = chatProviderCatalogEntryForBackend(input.backend);
  if (entry !== undefined && entry.credential === "omega-connect") {
    const isQuarantinedClaudeToken =
      entry.backend === "anthropic" && detail.includes(UNUSED_CLAUDE_TOKEN_REASON);
    if (isQuarantinedClaudeToken) {
      fixes.push({
        label: "Claude sub",
        text: "type /login -> Claude Code, or run `omega login --reuse --default` (`omega chat --backend claude-code`)"
      });
      fixes.push({ label: "API key", text: "run `omega login claude` or set ANTHROPIC_API_KEY=… in this shell" });
      fixes.push({ label: "remove token", text: "omega auth logout --claude-token" });
    } else {
      fixes.push({ label: "sign in", text: `type /login, or run omega connect ${entry.backend}` });
      if (entry.apiKeyEnv !== undefined) {
        fixes.push({ label: "or set", text: `${entry.apiKeyEnv}=… in this shell` });
      }
    }
  } else if (entry !== undefined && entry.credential === "service-account" && entry.apiKeyEnv !== undefined) {
    // The house model authenticates with a Google service-account KEY FILE, so "set VAR=… in this shell"
    // is both imprecise (it wants a path, not a secret) and — measured on a live PTY run of
    // `omega chat --backend vertex` with no credential — SELF-DEFEATING: the TUI renders this card
    // through `safeTuiText`, whose `credential-assignment` rule (chat/local-diagnostics.ts) matches any
    // `<name containing "credential">=<value>` and rewrote the one actionable line on screen to
    // `set: GOOGLE_APPLICATION_CREDENTIALS=[redacted]`. The product hid its own answer from the operator.
    // Phrased without `=`/`:` after the variable name it survives redaction intact — and says more.
    // `startup-runtime.test.ts` pins that round trip so a future rewording cannot silently undo it.
    fixes.push({ label: "point", text: `${entry.apiKeyEnv} at your Google service-account JSON key file (absolute path)` });
    fixes.push({
      label: "create one",
      text: "gcloud iam service-accounts keys create sa.json --iam-account <name>@<project>.iam.gserviceaccount.com"
    });
    fixes.push({ label: "project", text: "GOOGLE_CLOUD_PROJECT — only when the key file carries no project_id" });
  } else if (entry?.credential === "gateway") {
    // The gateway's start fails on a missing endpoint: OMEGA_MODEL_API_KEY alone would not start it.
    fixes.push({ label: "set", text: GATEWAY_ENDPOINT_FIX });
  } else if (entry?.credential === "local-cli") {
    fixes.push({ label: "sign in", text: "run `omega login --reuse` (or `claude auth login --claudeai`)" });
    fixes.push({ label: "or API key", text: "omega login claude  (metered Anthropic Console key)" });
  } else if (entry !== undefined && entry.apiKeyEnv !== undefined) {
    fixes.push({ label: "set", text: `${entry.apiKeyEnv}=… in this shell` });
  }
  fixes.push({ label: "then run", text: `omega chat --backend ${input.backend} --model ${input.model}` });
  // A resolver code (`no_credential: No openai credential ...`) is for scripts; the human line starts at the words.
  const problem = leadingSentence(detail.replace(/^[a-z][a-z_]*:\s+/u, ""));
  return {
    summary: problem.length > 0
      ? `${input.backend} could not start — ${problem}`
      : `${input.backend} could not start — no usable credential was resolved`,
    fixes
  };
}

/** The two-to-five-line human block, indented to match the guidance receipt it precedes. */
export function formatChatStartupActionableFailure(actionable: ChatStartupActionableFailure): string {
  const width = actionable.fixes.reduce((max, fix) => Math.max(max, fix.label.length), 0);
  return [
    `  ✗ ${actionable.summary}`,
    ...actionable.fixes.map((fix) => `      ${fix.label.padEnd(width)}  ${fix.text}`),
    ""
  ].join("\n");
}

export function chatHelpRequested(args: readonly string[]): boolean {
  return hasFlag(args, "--help") || hasFlag(args, "-h") || args[0] === "help";
}

/** The directory a chat session runs in: an explicit workspace, the repository root, or a saved Omega store. */
export function chatWorkspaceRoot(args: readonly string[], io: Pick<ChatCommandIo, "workspace">): string {
  return resolveWorkspaceRoot(process.cwd(), io.workspace ?? valueAfter(args, "--workspace"));
}

const PROJECT_COMMAND_WRAPPERS = new Set(["env", "command", "exec", "sudo", "nice", "timeout"]);
const SHELL_BUILTINS = new Set(["cd", "export", "set", "source", "."]);

function firstProjectCommandToken(command: string): string | undefined {
  const words = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')/gu)?.map((word) => word.replace(/^['"]|['"]$/gu, "")) ?? [];
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index] ?? "")) index += 1;
  while (index < words.length && PROJECT_COMMAND_WRAPPERS.has((words[index] ?? "").toLowerCase())) {
    index += 1;
    while (index < words.length && (words[index] ?? "").startsWith("-")) index += 1;
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index] ?? "")) index += 1;
  }
  const token = words[index];
  if (token === undefined || SHELL_BUILTINS.has(token.toLowerCase()) || token.startsWith("<")) return undefined;
  if (token.includes("&&") || token.includes("||") || token === ";") return undefined;
  return token;
}

function executableOnPath(command: string, workspaceRoot: string, env: NodeJS.ProcessEnv): boolean {
  const resolved = command.includes(path.sep) || (path.sep === "\\" && command.includes("/"))
    ? path.resolve(workspaceRoot, command)
    : undefined;
  const candidates = resolved === undefined
    ? (env.PATH ?? "").split(path.delimiter).filter(Boolean).map((directory) => path.join(directory, command))
    : [resolved];
  const extensions = process.platform === "win32" && path.extname(command) === ""
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  return candidates.some((candidate) => extensions.some((extension) => {
    try {
      const file = `${candidate}${extension}`;
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  }));
}

/**
 * Read-only checks for the project facts that commonly make the first turn fail. No configured
 * command is executed: this only verifies the workspace, config diagnostics, and the executable
 * named first by setup's build/test/lint commands.
 */
export function checkChatProjectPrerequisites(input: {
  readonly workspaceRoot: string;
  readonly config: ChatConfig;
  readonly configDiagnostics?: readonly ChatConfigDiagnostic[];
  readonly env?: NodeJS.ProcessEnv;
}): readonly ChatProjectPrerequisite[] {
  const env = input.env ?? process.env;
  const checks: ChatProjectPrerequisite[] = [];
  try {
    if (!existsSync(input.workspaceRoot)) {
      checks.push({
        kind: "workspace",
        message: `working folder does not exist: ${input.workspaceRoot}`,
        fix: "start omega from an existing folder or correct --workspace"
      });
    } else if (!statSync(input.workspaceRoot).isDirectory()) {
      checks.push({
        kind: "workspace",
        message: `working path is not a folder: ${input.workspaceRoot}`,
        fix: "correct --workspace to a project folder"
      });
    } else {
      accessSync(input.workspaceRoot, constants.R_OK | constants.X_OK);
    }
  } catch {
    checks.push({
      kind: "workspace",
      message: `working folder is not readable: ${input.workspaceRoot}`,
      fix: "check the folder permissions, then retry omega"
    });
  }

  for (const diagnostic of input.configDiagnostics ?? []) {
    if (diagnostic.source !== "project" || (diagnostic.code !== "invalid-json" && diagnostic.code !== "invalid-shape")) continue;
    checks.push({
      kind: "config",
      message: diagnostic.message,
      fix: "repair or remove the project's .omega/chat.config.json, then retry omega"
    });
  }

  for (const [label, command] of Object.entries(input.config.setup?.commands ?? {})) {
    if (typeof command !== "string" || command.trim().length === 0) continue;
    const tool = firstProjectCommandToken(command);
    if (tool === undefined || executableOnPath(tool, input.workspaceRoot, env)) continue;
    checks.push({
      kind: "tool",
      message: `${label} command requires \`${tool}\`, but it is not available on PATH`,
      fix: `install \`${tool}\` or update setup.commands.${label} in .omega/chat.config.json`
    });
  }
  return checks;
}

export function formatChatProjectPrerequisites(prerequisites: readonly ChatProjectPrerequisite[]): string {
  return [
    "Project prerequisites need attention before the first turn:",
    ...prerequisites.flatMap((prerequisite) => [`- ${prerequisite.message}`, `  Fix: ${prerequisite.fix}`])
  ].join("\n");
}

export async function resolveChatStartupRuntime(
  args: readonly string[],
  io: ChatCommandIo, options: { readonly keylessScriptRefusal?: boolean } = {} // only chat-command's entry, never the TUI
): Promise<ChatStartupRuntimeResolution> {
  const json = hasFlag(args, "--json");
  const workspaceRoot = chatWorkspaceRoot(args, io);
  const configLoad = loadChatConfigWithDiagnostics(workspaceRoot, io.env);
  const config = configLoad.config;
  const cfgArgs = augmentArgsWithConfig(args, config, io.env);
  const rich = !hasFlag(cfgArgs, "--plain") && isRichChatMode(io, json);
  const usingReadline = io.stdin === undefined && Boolean(process.stdin.isTTY);
  const backend = await resolveChatBackend(io, cfgArgs, { config, ...(options.keylessScriptRefusal === true ? { keylessScriptRefusal: true } : {}) });
  if (!backend.ok) {
    // `--model openai/gpt-4o-mini` with no --backend asks for openai, and OMEGA_CHAT_LIVE the gateway: name it, never
    // the echo placeholder.
    const setupBackend = chatProviderBackendId(isGatewayEndpointMissing(backend.message) ? "gateway" : requestedChatBackend(cfgArgs));
    const setupModel = valueAfter(cfgArgs, "--model")
      ?? config.model
      ?? customProviderDefaultModel(setupBackend, io.env)
      ?? chatProviderDefaultModel(setupBackend);
    const projectId = resolveProjectId(cfgArgs, workspaceRoot);
    const startupFailureKind = UNKNOWN_BACKEND_DETAIL.test(backend.message)
      ? "startup-unknown-backend" as const
      : isUnknownModelResolutionMessage(backend.message)
        ? "startup-unknown-model" as const
        : "startup-auth-failure" as const;
    const guidance = buildChatSetupRequiredGuidance({
      workspaceRoot,
      projectId,
      config,
      backend: setupBackend,
      model: setupModel,
      hasMcpServers: (config.mcpServers?.length ?? 0) > 0,
      preactionDeny: config.preactionDeny === true,
      cause: startupFailureKind,
      detail: backend.message,
      providerReady: false
    });
    const liveTerminalUx = buildChatStartupLiveTerminalUx({
      json,
      rich,
      usingReadline,
      backend: setupBackend,
      model: setupModel,
      status: "recovery",
      reason: startupFailureKind
    });
    const actionable = buildChatStartupActionableFailure({
      backend: setupBackend,
      model: setupModel,
      detail: backend.message
    });
    const formatted = formatChatStartupFailureMessage(guidance, json, liveTerminalUx, actionable).trim();
    const unknown = extractUnknownModelLine(backend.message);
    return {
      ok: false,
      message: !json && unknown !== undefined
        ? `${unknown}\n${UNKNOWN_MODEL_FIX}\n${formatted}`
        : formatted,
      actionable,
      context: {
        json,
        workspaceRoot,
        projectId,
        config,
        configDiagnostics: configLoad.diagnostics,
        cfgArgs: augmentChatArgsWithMemoryBlocksConfig(cfgArgs, config), // chat/memory-block-flag.ts
        rich,
        usingReadline,
        backend: setupBackend,
        model: setupModel,
        liveTerminalUx,
        guidance
      }
    };
  }
  const provider = backend.provider;
  // The id the backend resolved wins over the typed name it came from (`--model fable` runs claude-fable-5-1), so
  // everything keyed by the model reads that id. A full id, a route that names it, or no resolved id keeps the
  // `--model` value as it was. It is read trimmed, and an empty one counts as not given, so the gateway's header names
  // the id it sends for a padded or empty `--model` too.
  const typedModel = valueAfter(cfgArgs, "--model")?.trim() || undefined;
  const autoModel = typedModel?.toLowerCase() === "auto";
  const effectiveTypedModel = autoModel ? undefined : typedModel;
  const requested = backend.model !== undefined ? chatRequestedModel(effectiveTypedModel, backend.model) : undefined;
  const model = requested?.model ?? effectiveTypedModel ?? backend.model ?? provider.id;
  const activeProviderId = provider.id;
  const requestedBackend = valueAfter(cfgArgs, "--backend")?.trim() || undefined;
  const backendId = chatProviderBackendId(valueAfter(cfgArgs, "--backend"));
  const chatVendor = chatProviderVendor(valueAfter(cfgArgs, "--backend"));
  const liveTerminalUx = buildChatStartupLiveTerminalUx({
    json,
    rich,
    usingReadline,
    backend: backendId,
    model,
    status: "ready",
    reason: "startup-resolved"
  });
  const projectPrerequisites = checkChatProjectPrerequisites({
    workspaceRoot,
    config,
    configDiagnostics: configLoad.diagnostics,
    ...(io.env !== undefined ? { env: io.env } : {})
  });
  return {
    ok: true,
    runtime: {
      json,
      workspaceRoot,
      config,
      configDiagnostics: configLoad.diagnostics,
      projectPrerequisites,
      cfgArgs: augmentChatArgsWithMemoryBlocksConfig(cfgArgs, config), // chat/memory-block-flag.ts
      rich,
      usingReadline,
      provider,
      model,
      ...(autoModel ? { autoModel: true } : {}),
      ...(requested !== undefined ? { requestedModel: requested.name } : {}),
      activeProviderId,
      chatVendor,
      liveTerminalUx,
      requestedBackend,
      keylessFallback: backend.keylessFallback === true
    }
  };
}

export function buildChatStartupLiveTerminalUx(input: {
  readonly json: boolean;
  readonly rich: boolean;
  readonly usingReadline: boolean;
  readonly backend: string;
  readonly model: string;
  readonly status: ChatStartupLiveTerminalUx["status"];
  readonly reason: ChatStartupLiveTerminalUx["reason"];
}): ChatStartupLiveTerminalUx {
  const blocked = input.status === "recovery";
  return {
    protocol: CHAT_STARTUP_LIVE_TERMINAL_UX_PROTOCOL,
    source: "startup-runtime",
    status: input.status,
    reason: input.reason,
    backend: input.backend,
    model: input.model,
    terminal: {
      json: input.json,
      rich: input.rich,
      usingReadline: input.usingReadline
    },
    loading: {
      phases: CHAT_STARTUP_LOADING_PHASES,
      terminalStates: CHAT_STARTUP_TERMINAL_STATES,
      startupState: blocked ? "setup-required" : "backend-ready",
      firstTurnState: "waiting",
      activeTurnStatusline: "status=<queued|running|streaming|retrying|blocked>",
      clearsBeforeStreamingText: true,
      transitions: [
        {
          from: "startup",
          event: "startup-auth-failure",
          to: "recovery",
          terminalState: "recovery",
          visible: "model turns are blocked and setup recovery commands stay visible"
        },
        {
          from: "startup",
          event: "backend-resolved",
          to: "waiting",
          terminalState: "queued",
          visible: "first submitted prompt shows waiting activity and a queued statusline"
        },
        {
          from: "waiting",
          event: "model-started",
          to: "thinking",
          terminalState: "running",
          visible: "activity line updates from waiting to thinking"
        },
        {
          from: "thinking",
          event: "tool-call-started",
          to: "tool",
          terminalState: "running",
          visible: "activity line names the running tool and keeps queue state visible"
        },
        {
          from: "thinking",
          event: "answer-delta",
          to: "composing",
          terminalState: "streaming",
          visible: "transient activity clears before assistant text streams"
        },
        {
          from: "thinking",
          event: "transient-error",
          to: "retrying",
          terminalState: "retrying",
          visible: "bounded retry attempt and compact error are visible"
        },
        {
          from: "retrying",
          event: "attempts-exhausted",
          to: "recovery",
          terminalState: "recovery",
          visible: "turn stops in recovery with explicit retry and inspect commands"
        },
        {
          from: "blocked",
          event: "operator-recovers",
          to: "ready",
          terminalState: "ready",
          visible: "operator chooses retry, rewind, status, or a new prompt"
        }
      ]
    },
    streaming: {
      firstTextAction: "clear-transient-activity-line",
      statusline: "status=streaming",
      finalRender: "append-missing-suffix-only",
      duplicateStreamedText: false
    },
    activeTurn: {
      active: false,
      nextTurn: 1,
      queueChip: "hidden-until-active-or-queued",
      queueCounts: {
        queued: 0,
        nextTurnInputs: 0,
        afterTurnCommands: 0
      },
      promptText: "queue-next-turn",
      modelTurnSlash: "queue-next-turn",
      unknownSlash: "queue-next-turn",
      commandOnlySlash: "drain-after-active-turn",
      immediateInspectSlash: "live-inspect",
      stopCancel: "abort-active-turn-not-queued",
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS
    },
    recovery: {
      afterFailureStatus: "recovery",
      afterInterruptStatus: "recovery",
      statusline: "status=recovery",
      automaticReplay: false,
      previewCommand: "/retry --json",
      modelTurnCommand: "/retry",
      inspect: ["/activity --json", "/now --json", "/queue --json", "/status --json", "/history --json", "/last"],
      stop: CHAT_STARTUP_STOP_COMMANDS,
      commands: CHAT_FAILURE_RECOVERY_COMMANDS
    },
    startupRemediation: {
      modelTurns: blocked ? "blocked-until-setup" : "allowed-after-startup",
      firstRun: ["/instructions --json", "/onboarding --json"],
      setup: ["/setup check --json", "/setup verify --json", "/setup smoke --json"],
      retryStartup: "retry-start",
      message: blocked
        ? "Model turns stay blocked until setup/auth is fixed; retry-start reruns startup resolution."
        : "Startup is resolved; the first model turn begins in waiting state with visible recovery commands."
    },
    visibleIn: ["/activity --json", "/now --json", "/queue --json", "/status --json", "/actions --json"],
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

function formatChatStartupFailureMessage(
  guidance: ChatSetupRequiredGuidance,
  json: boolean,
  liveTerminalUx: ChatStartupLiveTerminalUx,
  actionable: ChatStartupActionableFailure
): string {
  if (json) {
    // `--json` stays a single parseable object — the actionable block is a FIELD here, never text
    // wrapped around the JSON (`chat-command.test.ts` parses this output).
    return `${JSON.stringify({ setupRequired: guidance, startupLiveTerminalUx: liveTerminalUx, startupActionable: actionable })}\n`;
  }
  // The answer first, the receipts after: a human reading top-down now hits the cause and the fix
  // before the ~60 lines of protocol receipt, instead of after them.
  return [
    formatChatStartupActionableFailure(actionable),
    formatChatSetupRequiredGuidance(guidance, false).trimEnd(),
    formatChatStartupLiveTerminalUx(liveTerminalUx)
  ].join("");
}

function formatChatStartupLiveTerminalUx(receipt: ChatStartupLiveTerminalUx): string {
  return [
    "",
    "  live terminal UX:",
    `    receipt       ${receipt.protocol}`,
    `    state         ${receipt.reason} -> ${receipt.status}; active turn=${receipt.activeTurn.active ? "yes" : "no"}`,
    `    loading       ${receipt.loading.phases.join(" -> ")}`,
    `    terminal      ${receipt.loading.terminalStates.join(" -> ")}`,
    `    streaming     ${receipt.streaming.firstTextAction} | final ${receipt.streaming.finalRender}`,
    `    active turn   prompt=${receipt.activeTurn.promptText} | command-only=${receipt.activeTurn.commandOnlySlash} | stop=${receipt.activeTurn.stopCancel}`,
    `    recovery      preview ${receipt.recovery.previewCommand} | run ${receipt.recovery.modelTurnCommand} | inspect ${receipt.recovery.inspect.join(" | ")}`,
    `    startup fix   ${receipt.startupRemediation.firstRun.join(" then ")} | setup ${receipt.startupRemediation.setup.join(" | ")} | ${receipt.startupRemediation.retryStartup}`,
    "    safety        local receipt only | no shell | no writes | no live network | no model turn",
    ""
  ].join("\n");
}

/** What starts the gateway backend: an endpoint, and a key only when that endpoint asks for one. */
export const GATEWAY_ENDPOINT_FIX = "set OMEGA_MODEL_BASE_URL to an OpenAI-compatible endpoint (and OMEGA_MODEL_API_KEY when it needs a key)";

/**
 * The exit code of a one-shot chat whose start failed: 2, a usage error, when the backend (from `--backend` or a saved
 * config) is a name the chat does not know, so nothing was run; else 1, as before.
 */
export function chatStartupFailureExitCode(context: Pick<ChatStartupFailureContext, "guidance">): 1 | 2 {
  const detail = context.guidance?.detail?.trim().split("\n")[0]?.trim() ?? "";
  return UNKNOWN_BACKEND_DETAIL.test(detail) ? 2 : 1;
}

/**
 * A backend name as a startup card or its `--json` record shows it: `shown(name)` when the name is
 * a word within a typo of a backend the catalog lists, else `notShown("the backend name given (not shown)")`, so a key
 * or a passphrase given as `--backend`, or saved as the backend, is never repeated.
 */
export function chatBackendNameForCard(backend: string, shown: (name: string) => string, notShown: (text: string) => string): string {
  const name = shownProviderName(backend, chatProviderCatalog().map((entry) => ({ name: entry.backend, aliases: entry.aliases })));
  return name !== undefined ? shown(name) : notShown(providerNameNotShown("backend"));
}
import { augmentChatArgsWithMemoryBlocksConfig } from "./memory-block-flag.js"; // L4k, appended so no line above moves
