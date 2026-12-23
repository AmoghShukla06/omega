import type { ModelProvider, ModelResponse, ModelStreamEvent } from "@omega/core";
import {
  ChatSlashRegistry,
  type ChatSlashCommand,
  type ChatSlashPaletteEntry
} from "../chat-slash-registry.js";
import { createActivitySlashCommand } from "./activity-surface.js";
import { createAuthSlashCommands } from "./auth-surface.js";
import { createChannelsSlashCommand } from "./channels-surface.js";
import {
  renderUnknownSlashCommand,
  type ChatCommandPaletteRenderOptions
} from "./command-palette.js";
import { createChatBufferedLineQueueController, lineSource } from "./input-source.js";
import { createChatInputCoordinator, reportUnreadableInput } from "./terminal-io.js";
import {
  createChatOperatorState,
  operatorSnapshot
} from "./operator-state.js";
import { createHelpSlashCommand } from "./help-surface.js";
import { isMaintainerCommandHidden } from "./command-retirement.js";
import { CHAT_HOME_SHORTCUTS, resolveChatHomeShortcut, type ChatHomeShortcut } from "./home-shortcuts.js";
import { createHomeSlashCommand } from "./home-surface.js";
import { createNowSlashCommand } from "./now-surface.js";
import { resolveLearningEnabled } from "./learning-workflow.js";
import { createNotificationsSlashCommand } from "./notifications-surface.js";
import {
  buildChatReleasePriorityPlan,
  type ChatReleasePriorityPlan
} from "./release-priority.js";
import {
  collectProjectInstructions,
  createProjectInstructionSlashCommand
} from "./project-instructions.js";
import { instructionFileCwd } from "./instruction-file-events.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { argvAssertsReducedTrust } from "./directory-trust-argv.js";
import {
  buildM1Readiness,
  createComponentRoutesSlashCommand,
  createM1ReleaseSlashCommand
} from "./readiness-surface.js";
import { resolveMaxRetries } from "./retry-policy.js";
import { createSetupSlashCommand } from "./setup-surface.js";
import { createStatusSlashCommand } from "./status-surface.js";
import type { ChatStartupActionableFailure, ChatStartupFailureContext } from "./startup-runtime.js";
import { createTerminalSetupSlashCommand } from "./terminal-setup-surface.js";
import { createTurnActionsSlashCommand } from "./turn-actions-surface.js";
import type { ChatCommandIo } from "./types.js";
import { createVerificationSlashCommand } from "./verification-surface.js";
import {
  hasFlag,
  numericValueAfter,
  writeOut
} from "./utils.js";
import { chatProviderCredentialEnv } from "./provider-catalog.js";
import { loadChatConfig } from "./config.js";

const STARTUP_REMEDIATION_BLOCK_PROTOCOL = "omega-chat-startup-remediation-block/v0";
const STARTUP_RETRY_PROTOCOL = "omega-chat-startup-retry/v0";
const STARTUP_REMEDIATION_SUMMARY_PROTOCOL = "omega-chat-startup-remediation-summary/v0";
const STARTUP_REMEDIATION_QUICKSTART_PROTOCOL = "omega-chat-startup-remediation-quickstart/v0";
const STARTUP_REMEDIATION_COMMAND_BLOCK_PROTOCOL = "omega-chat-startup-remediation-command-block/v0";
const STARTUP_REMEDIATION_COMMANDS_PROTOCOL = "omega-chat-startup-remediation-commands/v0";
const STARTUP_FIRST_RUN_PATH_PROTOCOL = "omega-chat-startup-first-run-path/v0";
const STARTUP_MANUAL_HANDOFF_COMMANDS = ["/copy-context --json", "/handoff --json"] as const;
const STARTUP_AVAILABLE_HANDOFF_RECEIPT_COMMANDS = [
  "/channels --json",
  "/notifications --json"
] as const;

export const CHAT_STARTUP_RETRY_EXIT_CODE = 75;
/** The exit code when input ends in the remediation shell before chat could start. */
export const CHAT_STARTUP_FAILED_EXIT_CODE = 1;

type StartupFirstRunStepId =
  | "model-auth"
  | "project-context"
  | "memory-transparency"
  | "tools-mcp"
  | "permissions-safety"
  | "realtime-status"
  | "messaging-handoff";

interface StartupFirstRunStep {
  readonly order: number;
  readonly id: StartupFirstRunStepId;
  readonly label: string;
  readonly status: "blocked" | "available-receipt" | "component-receipt" | "manual-handoff-receipt";
  readonly command: string;
  readonly detail: string;
  readonly localCommands: readonly string[];
  readonly hiddenCommands: readonly string[];
}

interface StartupFirstRunPath {
  readonly protocol: typeof STARTUP_FIRST_RUN_PATH_PROTOCOL;
  readonly status: "startup-remediation";
  readonly reason: "startup-auth-failure";
  readonly next: "/instructions --json";
  readonly retryCommand: "/retry-start";
  readonly steps: readonly StartupFirstRunStep[];
  readonly priority: ChatReleasePriorityPlan;
  readonly visibleSafeLocalCommands: readonly string[];
  readonly hiddenBackendCommands: readonly string[];
  readonly shortcuts: readonly ChatHomeShortcut[];
  readonly deliveryBoundary: {
    readonly defaultMessagingDelivery: "manual-paste";
    readonly liveMessagingDelivery: "external-setup-required";
    readonly backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup";
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly receiptOnly: true;
    readonly modelTurn: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
  };
}

const REMEDIATION_PROVIDER: ModelProvider = {
  id: "startup-remediation",
  supports: ["text"] as const,
  async generate(): Promise<ModelResponse> {
    throw new Error("startup remediation mode does not run model turns");
  },
  async *stream(): AsyncIterable<ModelStreamEvent> {
    throw new Error("startup remediation mode does not run model turns");
  }
};

export async function runChatStartupRemediationShell(input: {
  readonly args: readonly string[];
  readonly io: ChatCommandIo;
  readonly context: ChatStartupFailureContext;
  readonly message: string;
  /** What went wrong, from the resolver's own detail; its summary is the screen's first line. */
  readonly actionable?: ChatStartupActionableFailure;
  readonly quitCommands: ReadonlySet<string>;
  /** Transfer a stream iterator on retry rather than closing it with the remediation prompt. */
  readonly onRetryInput?: (stdin: AsyncIterable<string>) => void;
}): Promise<number> {
  const { args, context, io } = input;
  if (context.json) {
    writeOut(io, `${input.message}\n`);
  } else {
    // Human startup failure = 4 plain lines: what happened, the one fix, what still works, and a
    // dim details pointer. The full machine-readable report stays behind --json / /setup --json.
    writeOut(io, [
      "",
      input.actionable !== undefined
        ? `  ⚠ Omega can't chat yet: ${withoutTrustCommand(input.actionable.summary)}`
        : `  ⚠ Omega can't chat yet: no working ${context.backend} sign-in or API key was found.`,
      startupFixLine(input.actionable),
      "  While you wait: /now --json shows this session · /help lists what still works · /exit quits.",
      `  Details: ${context.liveTerminalUx.reason} — /setup --json has the full report.`,
      ""
    ].join("\n"));
  }

  const operatorState = createChatOperatorState(context.config.terminalPreferences);
  const isTty = io.isTty ?? Boolean(io.stdout?.isTTY);
  const setupPolicySnapshot = {
    configured: context.config.setup !== undefined,
    completed: context.config.setup?.completedAt !== undefined,
    ...(context.config.setup?.realtimePolicy !== undefined ? { realtimePolicy: context.config.setup.realtimePolicy } : {}),
    ...(context.config.setup?.notificationPolicy !== undefined ? { notificationPolicy: context.config.setup.notificationPolicy } : {}),
    ...(context.config.setup?.smokePreference !== undefined ? { smokePreference: context.config.setup.smokePreference } : {})
  };
  const backgroundTaskCounts = {
    total: 0,
    running: 0,
    done: 0,
    failed: 0,
    stale: 0,
    cancelled: 0
  };
  // A reload passes `fresh`: a new config load applies this moment's trust to the project config's setup fields.
  const readProjectInstructions = (fresh = false) => collectProjectInstructions({
    workspaceRoot: context.workspaceRoot,
    cwd: instructionFileCwd(context.workspaceRoot),
    env: io.env ?? process.env,
    trustAllowsFileInstructions: !argvAssertsReducedTrust(args) && directoryTrustAllowsRelaxations({ workspaceRoot: context.workspaceRoot, env: io.env ?? process.env }), // recorded after startup
    config: fresh ? loadChatConfig(context.workspaceRoot, io.env ?? process.env) : context.config
  });
  let projectInstructionStatus = readProjectInstructions();
  const reloadProjectInstructions = () => {
    projectInstructionStatus = readProjectInstructions(true);
    return projectInstructionStatus;
  };
  const getStartupHomeState = () => ({
    agentId: "omega-chat",
    model: context.model,
    providerId: "startup-remediation",
    workspaceRoot: context.workspaceRoot,
    projectId: context.projectId,
    sessionId: "startup-remediation",
    setupConfigured: context.config.setup?.completedAt !== undefined,
    isTty,
    historyMessages: 0,
    userTurns: 0,
    pinnedContexts: 0,
    backgroundTasks: 0
  });
  const registry = new ChatSlashRegistry<void>();
  let retryRequested = false;
  const inputCoordinator = createChatInputCoordinator(io);
  const buildStartupReadiness = () => buildM1Readiness({
    workspaceRoot: context.workspaceRoot,
    projectId: context.projectId,
    sessionId: "startup-remediation",
    model: context.model,
    providerId: "startup-remediation",
    setupConfigured: context.config.setup?.completedAt !== undefined,
    toolCount: 0,
    mcpToolCount: 0,
    mcpConfigured: context.config.mcpServers?.length ?? 0,
    pinnedContextCount: 0,
    historyMessages: 0,
    userTurns: 0,
    backgroundTasks: backgroundTaskCounts,
    healthStatus: "blocked" as const,
    learningEnabled: resolveLearningEnabled(context.cfgArgs),
    preactionDeny: context.config.preactionDeny === true,
    setupPolicy: {
      ...(context.config.setup?.completedAt !== undefined ? { completedAt: context.config.setup.completedAt } : {}),
      ...(context.config.setup?.mcpPolicy !== undefined ? { mcpPolicy: context.config.setup.mcpPolicy } : {}),
      ...(context.config.setup?.subagentPolicy !== undefined ? { subagentPolicy: context.config.setup.subagentPolicy } : {}),
      ...(context.config.setup?.realtimePolicy !== undefined ? { realtimePolicy: context.config.setup.realtimePolicy } : {}),
      ...(context.config.setup?.notificationPolicy !== undefined ? { notificationPolicy: context.config.setup.notificationPolicy } : {}),
      ...(context.config.setup?.smokePreference !== undefined ? { smokePreference: context.config.setup.smokePreference } : {}),
      ...(context.config.setup?.sandboxRoots !== undefined ? { sandboxRoots: context.config.setup.sandboxRoots } : {}),
      ...(context.config.setup?.verification !== undefined ? { verification: context.config.setup.verification } : {})
    },
    resolveSlashCommand: (command) => registry.resolve(command)?.command.name
  });
  registry
    .registerAll(Object.values(createAuthSlashCommands<void>({
      io,
      json: context.json,
      workspaceRoot: context.workspaceRoot,
      getProviderId: () => "startup-remediation",
      getModel: () => context.model,
      getBackend: () => context.backend
    })))
    .register(createSetupSlashCommand<void>({
      io,
      json: context.json,
      cfgArgs: context.cfgArgs,
      workspaceRoot: context.workspaceRoot,
      projectId: context.projectId,
      config: context.config,
      provider: REMEDIATION_PROVIDER,
      getModel: () => context.model,
      maxRetries: resolveMaxRetries(context.cfgArgs),
      isPlain: () => !context.rich,
      learningEnabled: resolveLearningEnabled(context.cfgArgs),
      preactionDeny: context.config.preactionDeny === true,
      tokenBudget: numericValueAfter(context.cfgArgs, "--token-budget"),
      costBudgetUsd: numericValueAfter(context.cfgArgs, "--cost-budget-usd"),
      hasMcpServers: (context.config.mcpServers?.length ?? 0) > 0,
      mcpNotes: [],
      mcpToolCount: 0,
      ...(inputCoordinator.promptIo.withControlPrompt !== undefined ? { withControlPrompt: inputCoordinator.promptIo.withControlPrompt } : {}),
      sandboxReadFile: async () => {
        throw new Error("startup remediation mode does not read workspace files");
      }
    }))
    .register(createHomeSlashCommand<void>({
      io,
      json: context.json,
      getHome: getStartupHomeState
    }))
    .register(createNowSlashCommand<void>({
      io,
      json: context.json,
      getHome: getStartupHomeState,
      getAssistantText: () => "",
      getEditCount: () => 0
    }))
    .register(createActivitySlashCommand<void>({
      io,
      json: context.json,
      isTty,
      usingReadline: context.usingReadline,
      rich: context.rich,
      activityIndicatorEnabled: false,
      maxRetries: resolveMaxRetries(context.cfgArgs),
      getModel: () => context.model,
      getTurn: () => 0
    }))
    .register(createStatusSlashCommand<void>({
      io,
      json: context.json,
      buildStatus: () => ({
        sessionId: "startup-remediation",
        agentId: "omega-chat",
        model: context.model,
        provider: "startup-remediation",
        projectId: context.projectId,
        workspaceRoot: context.workspaceRoot,
        turns: 0,
        cost: {
          inputTokens: 0,
          outputTokens: 0,
          usd: 0,
          priced: false
        },
        operator: operatorSnapshot(operatorState)
      })
    }))
    .register(createTurnActionsSlashCommand<void>({
      io,
      json: context.json,
      getAssistantText: () => "",
      getEditCount: () => 0
    }))
    .register(createProjectInstructionSlashCommand<void>({
      io,
      json: context.json,
      getStatus: () => projectInstructionStatus,
      reload: reloadProjectInstructions
    }))
    .register(createVerificationSlashCommand<void>({
      io,
      json: context.json
    }))
    .register(createComponentRoutesSlashCommand<void>({
      io,
      json: context.json,
      buildReadiness: buildStartupReadiness
    }))
    .register(createM1ReleaseSlashCommand<void>({
      io,
      json: context.json,
      buildReadiness: buildStartupReadiness
    }))
    .register(createStartupRemediationSummarySlashCommand<void>({
      io,
      json: context.json,
      context,
      isTty
    }))
    .register({
      name: "/model",
      aliases: ["/models"],
      summary: "show the configured model and how to change it before chat starts - /model [--json]",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => {
        const currentModel = context.model ?? "(none configured)";
        const currentBackend = context.backend ?? "(auto)";
        const tokens = line.trim().split(/\s+/u);
        const wantJson = context.json || hasFlag(args, "--json") || tokens.includes("--json");
        if (wantJson) {
          writeOut(
            io,
            `${JSON.stringify({
              ok: true,
              mode: "startup-remediation",
              model: context.model ?? null,
              backend: context.backend ?? null,
              modelTurn: false,
              hint: "Run /setup or /auth login to configure a provider, or restart with omega chat --model <provider:model>."
            })}\n`
          );
          return;
        }
        const arg = line.trim().replace(/^\/models?\s*/u, "").trim();
        const detail =
          arg.length > 0
            ? `Cannot switch directly to "${arg}" while startup is blocked — run /setup or restart with \`omega chat --model ${arg}\`.`
            : `Current model: ${currentModel} (backend: ${currentBackend}). Run /setup or /auth login to configure a provider, or restart with \`omega chat --model <provider:model>\`.`;
        writeOut(io, `${detail}\n`);
      }
    })
    .register(createHelpSlashCommand<void>({
      io,
      json: context.json,
      getPalette: () => registry.palette(),
      renderCheatsheet: (json) => formatStartupRemediationQuickstart(context, json),
      renderCommandPalette: (palette, options) => renderStartupRemediationCommandPalette(context, palette, options)
    }))
    .register(createStartupRemediationQuickstartSlashCommand<void>({
      io,
      json: context.json,
      context
    }))
    .register(createTerminalSetupSlashCommand<void>({
      io,
      json: context.json,
      isTty: io.isTty ?? Boolean(io.stdout?.isTTY),
      usingReadline: context.usingReadline,
      env: io.env ?? process.env,
      getRichRendering: () => context.rich,
      getOperator: () => operatorSnapshot(operatorState),
      restoredInputHistoryEntries: 0
    }))
    .register(createChannelsSlashCommand<void>({
      io,
      json: context.json,
      localSnapshot: {
        protocol: "omega-chat-channels-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: {
          id: "startup-remediation",
          projectId: context.projectId
        },
        terminal: {
          isTty,
          usingReadline: context.usingReadline
        },
        realtime: {
          attached: false
        },
        backgroundTasks: backgroundTaskCounts,
        setup: setupPolicySnapshot,
        commands: {
          status: "/status --json",
          copyContext: "/copy-context --json",
          notifications: "/notifications --json",
          handoff: "/handoff --json",
          sessions: "/sessions --json",
          realtime: "/realtime --json"
        },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          opensBrowser: false,
          startsOAuth: false,
          readsSecrets: false,
          liveNetwork: false,
          writes: false,
          modelTurn: false
        }
      }
    }))
    .register(createNotificationsSlashCommand<void>({
      io,
      json: context.json,
      sessionId: "startup-remediation",
      projectId: context.projectId,
      isTty,
      usingReadline: context.usingReadline,
      localSnapshot: {
        protocol: "omega-chat-notifications-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: {
          id: "startup-remediation",
          projectId: context.projectId
        },
        terminal: {
          isTty,
          usingReadline: context.usingReadline
        },
        realtime: {
          attached: false
        },
        backgroundTasks: {
          ...backgroundTaskCounts,
          attention: 0
        },
        setup: setupPolicySnapshot,
        commands: {
          status: "/status --json",
          tasks: "/tasks --json",
          copyContext: "/copy-context --json",
          channels: "/channels --json",
          release: "/release --json",
          handoff: "/handoff --json",
          sessions: "/sessions --json",
          realtimeNotifications: "/realtime notifications --once --json"
        },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          opensBrowser: false,
          startsOAuth: false,
          readsSecrets: false,
          liveNetwork: false,
          writes: false,
          deliversNotifications: false,
          probesExternalMessaging: false,
          modelTurn: false
        }
      },
      getBackgroundTasks: () => []
    }))
    .registerAll(createStartupRemediationBlockedCommandReceipts<void>({
      io,
      json: context.json,
      context
    }))
    .register({
      name: "/retry-start",
      aliases: ["/restart-chat"],
      summary: "retry startup resolution after auth/setup changes — /retry-start",
      acceptsArgs: true,
      run: (line) => {
        const parsed = parseStartupRetryLine(line, context.json);
        if (!parsed.ok) {
          writeOut(io, formatStartupRetryCommandError(line, parsed.json, parsed.detail));
          return;
        }
        writeOut(io, formatStartupRetryRequested(context, parsed.json));
        retryRequested = true;
      }
    });

  const bufferedLines = createChatBufferedLineQueueController();
  const source = lineSource(io, registry.completionNames(), {
    multiline: false,
    bufferedLineQueue: bufferedLines,
    deferBufferedLines: true,
    onPhysicalSubmission: inputCoordinator.stampPhysicalSubmission
  })[Symbol.asyncIterator]();
  // Readline mounts again with the new registry's completion and history. A pipe or injected
  // iterable instead must resume the same iterator, which can still hold unread lines.
  const readline = io.stdin === undefined && io.isTty !== false && process.stdin.isTTY === true;
  const handOffInput = readline ? undefined : input.onRetryInput;
  inputCoordinator.setActiveIterator(handOffInput === undefined ? source : {
    next: () => source.next(),
    async return() {
      if (!retryRequested) await source.return?.();
      return { done: true, value: undefined };
    }
  }, bufferedLines.dequeue);
  const registryInput = inputCoordinator.activeLineIterable()[Symbol.asyncIterator]();
  try {
    let homeShortcutArmed = !context.json && isTty;
    let blockedTurns = 0;
    for (;;) {
      const next = await registryInput.next();
      if (next.done) {
        // Input ended and chat never started: report the failed start (an explicit quit command exits 0).
        const failure = inputCoordinator.inputError();
        if (failure !== undefined) reportUnreadableInput(io, context.json, failure);
        return CHAT_STARTUP_FAILED_EXIT_CODE;
      }
      const line = next.value.replace(/\r?\n$/, "").trim();
      if (line.length === 0) {
        continue;
      }
      if (input.quitCommands.has(line.toLowerCase())) {
        if (!context.json) {
          writeOut(io, "startup remediation ended (0 turns).\n");
        }
        // A piped script whose prompt was held unsent because no backend started must not exit 0 on /exit.
        return !isTty && blockedTurns > 0 ? CHAT_STARTUP_FAILED_EXIT_CODE : 0;
      }
      const homeShortcutCommand = homeShortcutArmed
        ? resolveChatHomeShortcut(line)
        : undefined;
      if (homeShortcutCommand !== undefined) {
        homeShortcutArmed = false;
        if (!context.json) {
          writeOut(io, `\nshortcut ${line} -> ${homeShortcutCommand}\n`);
        }
        if (!await registry.dispatch(homeShortcutCommand, undefined as never)) {
          writeOut(io, renderUnknownSlashCommand(homeShortcutCommand, registry.palette(), { json: context.json || hasFlag(args, "--json"), activePaletteOnly: true }));
        }
        if (retryRequested) {
          return CHAT_STARTUP_RETRY_EXIT_CODE;
        }
        continue;
      }
      homeShortcutArmed = false;
      const armsHomeShortcut = !context.json && isTty && isStartupHomeControlCenterCommand(line);
      if (await registry.dispatch(line, undefined as never)) {
        if (armsHomeShortcut) {
          homeShortcutArmed = true;
        }
        if (retryRequested) {
          return CHAT_STARTUP_RETRY_EXIT_CODE;
        }
        continue;
      }
      if (line.startsWith("/") || line === "?") {
        writeOut(io, renderUnknownSlashCommand(line, registry.palette(), { json: context.json || hasFlag(args, "--json"), activePaletteOnly: true }));
        continue;
      }
      blockedTurns += 1;
      writeOut(io, formatBlockedModelTurn(line, context.json, startupFixLine(input.actionable)));
    }
  } finally {
    inputCoordinator.close();
    if (retryRequested) handOffInput?.({ [Symbol.asyncIterator]: () => source });
  }
}

function isStartupHomeControlCenterCommand(line: string): boolean {
  const trimmed = line.trim();
  const token = trimmed.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (token !== "/home" && token !== "/dashboard" && token !== "/menu") {
    return false;
  }
  return trimmed.slice(token.length).trim().length === 0;
}

function createStartupRemediationQuickstartSlashCommand<Ctx>(input: {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly context: ChatStartupFailureContext;
}): ChatSlashCommand<Ctx> {
  return {
    name: "/quickstart",
    aliases: ["/cheatsheet", "/start-here", "/start"],
    summary: "show startup-safe setup/auth quickstart - /quickstart [--json]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseStartupQuickstartLine(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatStartupQuickstartCommandError(line, parsed.json, parsed.detail));
        return;
      }
      writeOut(input.io, formatStartupRemediationQuickstart(input.context, parsed.json));
    }
  };
}

function parseStartupQuickstartLine(line: string, globalJson: boolean): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly detail: string } {
  const parts = line.trim().split(/\s+/).filter(Boolean);
  const args = parts.slice(1);
  const json = globalJson || args.includes("--json");
  const unexpected = args.filter((arg) => arg !== "--json");
  if (unexpected.length > 0) {
    return {
      ok: false,
      json,
      detail: "only accepts --json"
    };
  }
  return { ok: true, json };
}

function formatStartupRemediationQuickstart(context: ChatStartupFailureContext, json: boolean): string {
  const fixCommands = startupCredentialFixCommands(context);
  const firstRunPath = buildStartupFirstRunPath(context);
  const payload = {
    protocol: STARTUP_REMEDIATION_QUICKSTART_PROTOCOL,
    command: "/quickstart",
    aliases: ["/cheatsheet", "/start-here", "/start"],
    status: "startup-remediation",
    reason: "startup-auth-failure",
    firstRunPath,
    shortcuts: CHAT_HOME_SHORTCUTS,
    start: ["/now --json", "/instructions --json", "/onboarding --json", "/login --json", "/setup wizard", "/retry-start"],
    inspect: ["/status --json", "/activity --json", "/components --json", "/summary --json", "/release checklist --json"],
    handoff: STARTUP_AVAILABLE_HANDOFF_RECEIPT_COMMANDS,
    nextAfterStartup: STARTUP_MANUAL_HANDOFF_COMMANDS,
    components: startupComponentReceiptCommands(),
    help: ["/home", "/commands --json", "/quickstart --json", "/actions --json"],
    fixOutsideChat: fixCommands,
    blockedUntilFixed: [
      "model turns",
      "file and workflow commands",
      "shell checks",
      "workspace edits"
    ],
    safety: {
      receiptOnly: true,
      commandOnly: true,
      modelTurn: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false
    }
  };
  if (json) {
    return `${JSON.stringify({ startupQuickstart: payload })}\n`;
  }
  return [
    "",
    "  Quickstart — finish setup first",
    "  Omega can't chat yet: no working sign-in or API key was found.",
    "  Fix: run `omega setup` in another terminal, then type /retry-start here.",
    "  While you wait: /status shows this session · /setup wizard walks through setup · /login explains sign-in.",
    "  Details: /quickstart --json (full command list and setup path)",
    ""
  ].join("\n");
}

function buildStartupFirstRunPath(context: ChatStartupFailureContext): StartupFirstRunPath {
  return {
    protocol: STARTUP_FIRST_RUN_PATH_PROTOCOL,
    status: "startup-remediation",
    reason: "startup-auth-failure",
    next: "/instructions --json",
    retryCommand: "/retry-start",
    steps: [
      {
        order: 1,
        id: "model-auth",
        label: "Model/auth",
        status: "blocked",
        command: "/login --json",
        detail: `${context.backend}/${context.model} cannot start model turns; fix credentials outside chat, then /retry-start`,
        localCommands: ["/login --json", "/instructions --json", "/onboarding --json", "/setup questions --json"],
        hiddenCommands: startupCredentialFixCommands(context)
      },
      {
        order: 2,
        id: "project-context",
        label: "Project context",
        status: "available-receipt",
        command: "/summary --json",
        detail: `project ${context.projectId}; workspace/session receipts stay local while startup is blocked`,
        localCommands: ["/summary --json", "/now --json", "/instructions --json", "/onboarding --json"],
        hiddenCommands: []
      },
      {
        order: 3,
        id: "memory-transparency",
        label: "Memory/transparency",
        status: "component-receipt",
        command: "/components --json",
        detail: "runtime memory commands are blocked; component coverage shows memory and transparency posture",
        localCommands: ["/components --json"],
        hiddenCommands: ["/memory --json"]
      },
      {
        order: 4,
        id: "tools-mcp",
        label: "Tools/MCP",
        status: "component-receipt",
        command: "/components --json",
        detail: "runtime tools and MCP inventory are blocked; component coverage shows the shipped tools/MCP surface",
        localCommands: ["/components --json"],
        hiddenCommands: ["/tools --json", "/mcp list --json"]
      },
      {
        order: 5,
        id: "permissions-safety",
        label: "Permissions/safety",
        status: "component-receipt",
        command: "/components --json",
        detail: "permission posture is blocked until runtime; setup and component receipts show safety boundaries",
        localCommands: ["/components --json", "/setup verify --json"],
        hiddenCommands: ["/permissions --json"]
      },
      {
        order: 6,
        id: "realtime-status",
        label: "Realtime/status",
        status: "available-receipt",
        command: "/activity --json",
        detail: "local loading, queue, retry, and status receipts are available; no live network starts",
        localCommands: ["/activity --json", "/status --json"],
        hiddenCommands: ["/realtime --live --json"]
      },
      {
        order: 7,
        id: "messaging-handoff",
        label: "Messaging handoff",
        status: "available-receipt",
        command: "/channels --json",
        detail: "local handoff boundary receipts are available now; after startup use /copy-context --json -> /handoff --json for manual-paste export; live app delivery requires explicit external setup",
        localCommands: STARTUP_AVAILABLE_HANDOFF_RECEIPT_COMMANDS,
        hiddenCommands: []
      }
    ],
    priority: buildChatReleasePriorityPlan("/instructions --json"),
    visibleSafeLocalCommands: [
      "/now --json",
      "/instructions --json",
      "/onboarding --json",
      "/setup questions --json",
      "/setup smoke --json",
      "/components --json",
      "/activity --json",
      ...STARTUP_AVAILABLE_HANDOFF_RECEIPT_COMMANDS,
      "/retry-start"
    ],
    hiddenBackendCommands: startupCredentialFixCommands(context),
    shortcuts: CHAT_HOME_SHORTCUTS,
    deliveryBoundary: {
      defaultMessagingDelivery: "manual-paste",
      liveMessagingDelivery: "external-setup-required",
      backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup"
    },
    safety: {
      commandOnly: true,
      receiptOnly: true,
      modelTurn: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false
    }
  };
}

type StartupBlockedCommandSpec = {
  readonly name: string;
  readonly summary: string;
  readonly replacement: string;
  readonly detail: string;
  readonly componentId?: string;
  readonly componentLabel?: string;
  readonly nextAfterStartup?: readonly string[];
  readonly delivery?: "local-receipt" | "receipt-only-until-explicit-live" | "backend-dependent-hidden";
};

const STARTUP_BLOCKED_COMMANDS = [
  {
    name: "/copy-context",
    summary: "copy this chat to paste elsewhere — available after setup",
    replacement: "/channels --json",
    detail: "context export requires a live chat session; the release-facing manual handoff path remains /copy-context --json -> /handoff --json, with /channels --json available now for delivery boundaries.",
    componentId: "session-handoff",
    componentLabel: "Session handoff",
    nextAfterStartup: ["/copy-context --json", "/handoff --json", "/sessions --json"],
    delivery: "backend-dependent-hidden"
  },
  {
    name: "/handoff",
    summary: "save this chat for another terminal — available after setup",
    replacement: "/channels --json",
    detail: "handoff export requires a live chat session; use /channels --json for the local handoff boundary until /copy-context --json and /handoff --json can emit full receipts after startup.",
    componentId: "session-handoff",
    componentLabel: "Session handoff",
    nextAfterStartup: ["/handoff next --json", "/copy-context --json", "/handoff --json"],
    delivery: "backend-dependent-hidden"
  },
  {
    name: "/sessions",
    summary: "list and resume past sessions — available after setup",
    replacement: "/summary --json",
    detail: "session continuation is unavailable before startup succeeds; use the local summary receipt.",
    componentId: "session-handoff",
    componentLabel: "Session handoff",
    nextAfterStartup: ["/sessions --json", "/resume <session-id>"],
    delivery: "local-receipt"
  },
  {
    name: "/memory",
    summary: "show what Omega remembers — available after setup",
    replacement: "/components --json",
    detail: "memory transparency commands need a live chat runtime; use component coverage until startup is ready.",
    componentId: "memory-learning",
    componentLabel: "Memory and learning",
    nextAfterStartup: ["/memory --json", "/memory search chat --json", "/memory conflicts --json", "/memory conflict policy --json"],
    delivery: "local-receipt"
  },
  {
    name: "/tools",
    summary: "list the tools Omega can use — available after setup",
    replacement: "/components --json",
    detail: "tool inventory needs a live chat runtime; use component coverage for the release-facing tools/MCP receipt.",
    componentId: "tools-mcp-apps",
    componentLabel: "Tools, MCP, apps, plugins, skills, hooks, and IDE",
    nextAfterStartup: ["/capabilities --json", "/tools --json", "/tools --risk low --read-only --json"],
    delivery: "local-receipt"
  },
  {
    name: "/capabilities",
    summary: "show everything Omega can do — available after setup",
    replacement: "/components --json",
    detail: "capability inventory needs live chat runtime state; use component coverage for release-facing capability receipts.",
    componentId: "tools-mcp-apps",
    componentLabel: "Tools, MCP, apps, plugins, skills, hooks, and IDE",
    nextAfterStartup: ["/capabilities --json", "/tools --json", "/mcp list --json"],
    delivery: "local-receipt"
  },
  {
    name: "/mcp",
    summary: "list connected app servers (MCP) — available after setup",
    replacement: "/components --json",
    detail: "MCP inventory needs live chat runtime configuration; default MCP inspection remains command-only after startup.",
    componentId: "tools-mcp-apps",
    componentLabel: "Tools, MCP, apps, plugins, skills, hooks, and IDE",
    nextAfterStartup: ["/mcp --json", "/mcp list --json", "/resources --json", "/prompts --json"],
    delivery: "local-receipt"
  },
  {
    name: "/permissions",
    summary: "show what Omega may do without asking — available after setup",
    replacement: "/components --json",
    detail: "permission posture needs a live chat operator state; use setup and component receipts until startup is ready.",
    componentId: "safety-health",
    componentLabel: "Safety, permissions, and health",
    nextAfterStartup: ["/permissions --json", "/permissions queue --json", "/permissions grants --json", "/setup verify --json"],
    delivery: "local-receipt"
  },
  {
    name: "/tasks",
    summary: "show background work — available after setup",
    replacement: "/actions --json",
    detail: "background task routes need a live session; use local turn actions while startup is blocked.",
    componentId: "society-team",
    componentLabel: "Society and team lanes",
    nextAfterStartup: ["/agents --json", "/society --json", "/tasks --json", "/task <id> --json"],
    delivery: "local-receipt"
  },
  {
    name: "/realtime",
    summary: "live session status and alerts — available after setup",
    replacement: "/activity --json",
    detail: "realtime attach and notification delivery require completed startup; use local activity status.",
    componentId: "realtime-notifications",
    componentLabel: "Realtime and notifications",
    nextAfterStartup: ["/realtime --json", "/realtime list --json", "/realtime notifications --once --json"],
    delivery: "receipt-only-until-explicit-live"
  },
  {
    name: "/cost",
    summary: "session token + USD total - available after setup",
    replacement: "/status --json",
    detail: "no model turn has run yet, so there is no spend to total; /cost works once startup succeeds."
  },
  {
    name: "/approve",
    summary: "approve a shell command prefix - available after setup",
    replacement: "/permissions --json",
    detail: "approvals apply to a live session; inspect the current posture with /permissions --json, then /approve after startup."
  },
  {
    name: "/history",
    summary: "search the transcript - available after setup",
    replacement: "/sessions --json",
    detail: "there is no transcript in this session yet; /sessions --json lists saved ones."
  },
  {
    name: "/compact",
    summary: "fold older turns into a summary - available after setup",
    replacement: "/status --json",
    detail: "there are no turns to fold yet; /compact (with its options) works once startup succeeds."
  }
] as const satisfies readonly StartupBlockedCommandSpec[];

type StartupCommandCategory = "core" | "setup" | "capabilities" | "memory" | "team" | "session" | "operator";

interface StartupCommandInventoryRecord {
  readonly command: string;
  readonly aliases?: readonly string[];
  readonly summary: string;
  readonly status: "available-receipt" | "blocked-by-startup-remediation";
  readonly category: StartupCommandCategory;
  readonly turnEffect: "command-only";
  readonly source?: "builtin" | "extension";
  readonly acceptsArgs?: boolean;
  readonly reason?: "startup-auth-failure";
  readonly detail?: string;
  readonly replacement?: string;
  readonly component?: {
    readonly id: string;
    readonly label: string;
    readonly releaseReceipt: "/components --json";
    readonly delivery: NonNullable<StartupBlockedCommandSpec["delivery"]>;
    readonly nextAfterStartup: readonly string[];
  };
  readonly safeNow?: readonly string[];
  readonly safety: {
    readonly commandOnly: true;
    readonly receiptOnly: true;
    readonly modelTurn: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
  };
}

function renderStartupRemediationCommandPalette(
  context: ChatStartupFailureContext,
  palette: readonly ChatSlashPaletteEntry[],
  options: ChatCommandPaletteRenderOptions
): string {
  const availableAll = startupAvailableCommandRecords(palette);
  const blockedAll = STARTUP_BLOCKED_COMMANDS.map(startupBlockedCommandRecord);
  const invalidFilter = options.invalidCategory !== undefined || options.invalidTurnEffect !== undefined;
  const available = invalidFilter ? [] : filterStartupCommandInventory(availableAll, options);
  const blocked = invalidFilter ? [] : filterStartupCommandInventory(blockedAll, options);
  const fixCommands = startupCredentialFixCommands(context);
  const firstRunPath = buildStartupFirstRunPath(context);
  const payload = {
    protocol: STARTUP_REMEDIATION_COMMANDS_PROTOCOL,
    command: "/commands --json",
    status: invalidFilter ? "invalid-filter" as const : "startup-remediation" as const,
    reason: "startup-auth-failure",
    modelTurnsBlocked: true,
    normalCommandInventoryHidden: true,
    firstRunPath,
    shortcuts: CHAT_HOME_SHORTCUTS,
    filters: startupCommandInventoryFilters(options),
    available,
    blocked,
    counts: {
      available: available.length,
      blocked: blocked.length,
      totalAvailable: availableAll.length,
      totalBlocked: blockedAll.length
    },
    next: [
      "/now --json",
      "/instructions --json",
      "/onboarding --json",
      ...STARTUP_AVAILABLE_HANDOFF_RECEIPT_COMMANDS,
      "/setup wizard",
      "/release checklist --json",
      "/quickstart",
      "/summary --json",
      "/actions --json"
    ],
    nextAfterStartup: STARTUP_MANUAL_HANDOFF_COMMANDS,
    retry: "/retry-start",
    fixOutsideChat: fixCommands,
    safety: {
      commandOnly: true,
      receiptOnly: true,
      modelTurn: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false
    }
  };
  if (options.json === true) {
    return `${JSON.stringify({ startupCommands: payload })}\n`;
  }
  // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the list a person reads leaves out the maintainer commands registered here
  // (/components, /release); --json keeps every record.
  const offered = available.filter((entry) => !isMaintainerCommandHidden(entry.command));
  return [
    "",
    "  Commands while setup is pending",
    "  Chat is paused until an AI model is connected, so some commands wait too.",
    `  Work now (${offered.length}): ${offered.map((entry) => entry.command).join(" · ")}`,
    `  Wait for setup (${blocked.length}): ${blocked.map((entry) => entry.command).join(" · ")}`,
    "  Fix: run `omega setup` in another terminal, then type /retry-start here.",
    "  Details: /commands --json",
    ""
  ].join("\n");
}

function startupAvailableCommandRecords(
  palette: readonly ChatSlashPaletteEntry[]
): readonly StartupCommandInventoryRecord[] {
  return [
    ...palette.map((entry) => startupAvailableCommandRecord(entry)),
    startupAvailableCommandRecord({
      name: "/exit",
      aliases: ["/quit"],
      summary: "end startup remediation without starting a model turn",
      acceptsArgs: false,
      source: "builtin"
    })
  ];
}

function startupAvailableCommandRecord(entry: ChatSlashPaletteEntry): StartupCommandInventoryRecord {
  return {
    command: entry.name,
    ...(entry.aliases.length > 0 ? { aliases: entry.aliases } : {}),
    summary: entry.summary,
    status: "available-receipt",
    category: startupCommandCategory(entry.name),
    turnEffect: "command-only",
    source: entry.source,
    acceptsArgs: entry.acceptsArgs,
    safety: startupCommandSafety()
  };
}

function startupBlockedCommandRecord(spec: StartupBlockedCommandSpec): StartupCommandInventoryRecord {
  return {
    command: spec.name,
    summary: spec.summary,
    status: "blocked-by-startup-remediation",
    category: startupCommandCategory(spec.name),
    turnEffect: "command-only",
    reason: "startup-auth-failure",
    detail: spec.detail,
    replacement: spec.replacement,
    ...(spec.componentId !== undefined ? {
      component: {
        id: spec.componentId,
        label: spec.componentLabel ?? spec.componentId,
        releaseReceipt: "/components --json" as const,
        delivery: spec.delivery ?? "local-receipt",
        nextAfterStartup: spec.nextAfterStartup ?? []
      }
    } : {}),
    safeNow: startupBlockedSafeNowCommands(spec, "/setup next --json"),
    safety: startupCommandSafety()
  };
}

function startupCommandSafety(): StartupCommandInventoryRecord["safety"] {
  return {
    commandOnly: true,
    receiptOnly: true,
    modelTurn: false,
    runsShell: false,
    writes: false,
    readsSecrets: false,
    liveNetwork: false
  };
}

function filterStartupCommandInventory(
  records: readonly StartupCommandInventoryRecord[],
  options: ChatCommandPaletteRenderOptions
): readonly StartupCommandInventoryRecord[] {
  const query = normalizeStartupCommandQuery(options.query);
  return records.filter((record) => {
    if (query !== undefined && !startupCommandSearchText(record).includes(query)) {
      return false;
    }
    if (options.category !== undefined && record.category !== options.category) {
      return false;
    }
    if (options.turnEffect !== undefined && record.turnEffect !== options.turnEffect) {
      return false;
    }
    return true;
  });
}

function startupCommandInventoryFilters(options: ChatCommandPaletteRenderOptions): {
  readonly query?: string;
  readonly category?: string;
  readonly invalidCategory?: string;
  readonly turnEffect?: string;
  readonly invalidTurnEffect?: string;
} {
  const query = normalizeStartupCommandQuery(options.query);
  return {
    ...(query !== undefined ? { query } : {}),
    ...(options.category !== undefined ? { category: options.category } : {}),
    ...(options.invalidCategory !== undefined ? { invalidCategory: options.invalidCategory } : {}),
    ...(options.turnEffect !== undefined ? { turnEffect: options.turnEffect } : {}),
    ...(options.invalidTurnEffect !== undefined ? { invalidTurnEffect: options.invalidTurnEffect } : {})
  };
}

function normalizeStartupCommandQuery(query: string | undefined): string | undefined {
  const normalized = query?.trim().toLowerCase();
  return normalized !== undefined && normalized.length > 0 ? normalized : undefined;
}

function startupCommandSearchText(record: StartupCommandInventoryRecord): string {
  return [
    record.command,
    ...(record.aliases ?? []),
    record.summary,
    record.status,
    record.reason ?? "",
    record.detail ?? "",
    record.replacement ?? "",
    record.component?.id ?? "",
    record.component?.label ?? ""
  ].join(" ").toLowerCase();
}

function startupCommandCategory(command: string): StartupCommandCategory {
  switch (command) {
    case "/login":
    case "/setup":
    case "/terminal-setup":
    case "/verify":
    case "/release":
    case "/permissions":
      return "setup";
    case "/components":
    case "/connect":
    case "/channels":
    case "/notifications":
    case "/tools":
    case "/capabilities":
    case "/mcp":
      return "capabilities";
    case "/memory":
      return "memory";
    case "/tasks":
      return "team";
    case "/copy-context":
    case "/handoff":
    case "/sessions":
    case "/summary":
      return "session";
    case "/activity":
    case "/status":
    case "/actions":
    case "/realtime":
      return "operator";
    default:
      return "core";
  }
}

function createStartupRemediationBlockedCommandReceipts<Ctx>(input: {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly context: ChatStartupFailureContext;
}): readonly ChatSlashCommand<Ctx>[] {
  return STARTUP_BLOCKED_COMMANDS.map((spec) => ({
    name: spec.name,
    summary: `${spec.summary} - ${spec.name} --json`,
    acceptsArgs: true,
    hidden: true,
    source: "builtin" as const,
    run: (line) => {
      writeOut(input.io, formatStartupRemediationBlockedCommandReceipt(input.context, spec, line, input.json || lineIncludesJsonFlag(line)));
    }
  }));
}

function lineIncludesJsonFlag(line: string): boolean {
  return line.trim().split(/\s+/).slice(1).includes("--json");
}

function formatStartupRemediationBlockedCommandReceipt(
  context: ChatStartupFailureContext,
  spec: StartupBlockedCommandSpec,
  line: string,
  json: boolean
): string {
  const fixCommands = startupCredentialFixCommands(context);
  const firstRunPath = buildStartupFirstRunPath(context);
  const payload = {
    protocol: STARTUP_REMEDIATION_COMMAND_BLOCK_PROTOCOL,
    command: spec.name,
    input: line,
    status: "blocked-by-startup-remediation",
    reason: "startup-auth-failure",
    detail: spec.detail,
    replacement: spec.replacement,
    firstRunPath,
    shortcuts: CHAT_HOME_SHORTCUTS,
    deliveryBoundary: firstRunPath.deliveryBoundary,
    ...(spec.componentId !== undefined ? {
      component: {
        id: spec.componentId,
        label: spec.componentLabel ?? spec.componentId,
        releaseReceipt: "/components --json",
        delivery: spec.delivery ?? "local-receipt",
        nextAfterStartup: spec.nextAfterStartup ?? []
      }
    } : {}),
    safeNow: startupBlockedSafeNowCommands(spec, "/onboarding --json"),
    fixOutsideChat: fixCommands,
    safety: {
      modelTurn: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false
    }
  };
  if (json) {
    return `${JSON.stringify({ startupBlockedCommand: payload })}\n`;
  }
  return [
    "",
    `  ${spec.name} isn't available yet — Omega is still waiting for setup.`,
    `  Fix: run \`omega setup\` in another terminal, then /retry-start and try ${spec.name} again.`,
    `  Startup detail: ${context.liveTerminalUx.reason} · full data: ${spec.name} --json`,
    ""
  ].join("\n");
}

function startupComponentReceiptCommands(): readonly string[] {
  return [
    "/memory --json",
    "/tools --json",
    "/mcp list --json",
    "/permissions --json",
    "/tasks --json",
    "/realtime --json"
  ];
}

function startupBlockedSafeNowCommands(
  spec: StartupBlockedCommandSpec,
  startupPathCommand: "/setup next --json" | "/onboarding --json"
): readonly string[] {
  return uniqueStartupCommands([
    ...(spec.componentId === "session-handoff" ? STARTUP_AVAILABLE_HANDOFF_RECEIPT_COMMANDS : []),
    spec.replacement,
    "/components --json",
    "/status --json",
    "/instructions --json",
    startupPathCommand,
    "/retry-start"
  ]);
}

function uniqueStartupCommands(commands: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const command of commands) {
    if (seen.has(command)) {
      continue;
    }
    seen.add(command);
    result.push(command);
  }
  return result;
}

function formatStartupQuickstartCommandError(line: string, json: boolean, detail: string): string {
  const token = line.trim().split(/\s+/, 1)[0] ?? "/quickstart";
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line,
    token,
    reason: "invalid_args",
    detail,
    examples: ["/quickstart", "/quickstart --json", "/start-here"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} ${detail}.`,
    "  Try: /quickstart | /quickstart --json | /start-here",
    ""
  ].join("\n");
}

function createStartupRemediationSummarySlashCommand<Ctx>(input: {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly context: ChatStartupFailureContext;
  readonly isTty: boolean;
}): ChatSlashCommand<Ctx> {
  return {
    name: "/summary",
    aliases: ["/recap"],
    summary: "summarize the blocked startup session without a model turn - /summary --json",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseStartupSummaryLine(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatStartupSummaryCommandError(line, parsed.json, parsed.detail));
        return;
      }
      writeOut(input.io, formatStartupRemediationSummary(input.context, input.isTty, parsed.json));
    }
  };
}

function parseStartupSummaryLine(line: string, globalJson: boolean): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly detail: string } {
  const parts = line.trim().split(/\s+/).filter(Boolean);
  const args = parts.slice(1);
  const json = globalJson || args.includes("--json");
  const unexpected = args.filter((arg) => arg !== "--json");
  if (unexpected.length > 0) {
    return {
      ok: false,
      json,
      detail: "only accepts --json"
    };
  }
  return { ok: true, json };
}

function formatStartupRemediationSummary(context: ChatStartupFailureContext, isTty: boolean, json: boolean): string {
  const fixCommands = startupCredentialFixCommands(context);
  const payload = {
    protocol: STARTUP_REMEDIATION_SUMMARY_PROTOCOL,
    command: "/summary",
    aliases: ["/recap"],
    status: "startup-remediation",
    reason: "startup-auth-failure",
    session: {
      id: "startup-remediation",
      projectId: context.projectId,
      workspace: context.workspaceRoot,
      backend: context.backend,
      model: context.model
    },
    terminal: {
      isTty,
      usingReadline: context.usingReadline,
      rich: context.rich
    },
    setup: {
      configured: context.config.setup !== undefined,
      completed: context.config.setup?.completedAt !== undefined
    },
    commands: {
      now: "/now --json",
      setup: "/setup next --json",
      setupWizard: "/setup wizard",
      verify: "/verify m1 release --json",
      actions: "/actions --json",
      copyContext: "/copy-context --json",
      handoff: "/handoff --json",
      channels: "/channels --json",
      notifications: "/notifications --json",
      retryStart: "/retry-start",
      exit: "/exit"
    },
    fixOutsideChat: fixCommands,
    next: [
      "/now --json",
      "/setup next --json",
      ...STARTUP_AVAILABLE_HANDOFF_RECEIPT_COMMANDS,
      "/verify m1 release --json",
      "/retry-start"
    ],
    nextAfterStartup: STARTUP_MANUAL_HANDOFF_COMMANDS,
    safety: {
      modelTurn: false,
      runsShell: false,
      writes: false,
      readsSecrets: false,
      liveNetwork: false
    }
  };
  if (json) {
    return `${JSON.stringify({ startupSummary: payload })}\n`;
  }
  return [
    "",
    "  Session summary: chat is paused — Omega isn't connected to an AI model yet.",
    `    Model: ${context.model} (${context.backend}) · setup ${payload.setup.completed ? "complete" : "incomplete"}`,
    "    Fix: run `omega setup` in another terminal, then type /retry-start here.",
    "    Details: /summary --json",
    ""
  ].join("\n");
}

function formatStartupSummaryCommandError(line: string, json: boolean, detail: string): string {
  const token = line.trim().split(/\s+/, 1)[0] ?? "/summary";
  const error = {
    input: line,
    token,
    code: "invalid_args",
    detail,
    examples: ["/summary", "/summary --json", "/recap --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} ${detail}.`,
    "  Try: /summary | /summary --json | /recap --json",
    ""
  ].join("\n");
}

function parseStartupRetryLine(line: string, globalJson: boolean): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly detail: string } {
  const parts = line.trim().split(/\s+/).filter(Boolean);
  const args = parts.slice(1);
  const json = globalJson || args.includes("--json");
  const unexpected = args.filter((arg) => arg !== "--json");
  if (unexpected.length > 0) {
    return {
      ok: false,
      json,
      detail: "only accepts --json"
    };
  }
  return { ok: true, json };
}

function formatStartupRetryRequested(context: ChatStartupFailureContext, json: boolean): string {
  const payload = {
    startupRetry: {
      protocol: STARTUP_RETRY_PROTOCOL,
      status: "retry-requested",
      reason: "operator-requested-startup-retry",
      backend: context.backend,
      model: context.model,
      workspace: context.workspaceRoot,
      next: [
        "resolve startup backend again",
        "enter chat if auth/setup is ready",
        "return setup-required remediation if still blocked"
      ],
      safety: {
        modelTurn: false,
        runsShell: false,
        writes: false,
        readsSecrets: false,
        liveNetwork: false
      }
    }
  };
  if (json) {
    return `${JSON.stringify(payload)}\n`;
  }
  return [
    "",
    `  Retrying startup — checking your ${context.backend} sign-in again…`,
    `    Model: ${context.model} · if it works, chat starts right away.`,
    ""
  ].join("\n");
}

function formatStartupRetryCommandError(line: string, json: boolean, detail: string): string {
  const token = line.trim().split(/\s+/, 1)[0] ?? "/retry-start";
  const error = {
    input: line,
    token,
    code: "invalid_args",
    detail,
    examples: ["/retry-start", "/retry-start --json", "/restart-chat"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} ${detail}.`,
    "  Try: /retry-start | /retry-start --json | /restart-chat",
    ""
  ].join("\n");
}

function formatBlockedModelTurn(line: string, json: boolean, fixLine = "  Fix: run `omega setup` in another terminal, then type /retry-start here."): string {
  const fixCommands = ["/now --json", "/login --json", "/setup next --json", "/setup smoke --json", "/retry-start", "/exit"];
  if (json) {
    return `${JSON.stringify({
      startupRemediationBlock: {
        protocol: STARTUP_REMEDIATION_BLOCK_PROTOCOL,
        reason: "startup-auth-failure",
        pendingInputChars: line.length,
        modelTurnQueued: false,
        next: fixCommands,
        safety: {
          modelTurn: false,
          runsShell: false,
          writes: false,
          readsSecrets: false,
          liveNetwork: false
        }
      }
    })}\n`;
  }
  return [
    "",
    "  Message not sent: Omega isn't connected to an AI model yet.",
    fixLine,
    "  (/help shows what still works · /exit quits)",
    ""
  ].join("\n");
}

function startupCredentialFixCommands(context: ChatStartupFailureContext): readonly string[] {
  const credentialEnv = chatProviderCredentialEnv(context.backend);
  if (context.model === CHAT_MODEL_PLACEHOLDER) return [`omega chat --backend ${context.backend} --model ${context.model}`];
  return [
    "omega setup",
    `omega login ${context.backend} --api-key`,
    ...(credentialEnv !== undefined ? [`export ${credentialEnv}=...`] : []),
    `omega chat --backend ${context.backend} --model ${context.model}`
  ];
}

/**
 * The startup shell's one fix. The gateway's fix is its endpoint, and a variable set in another terminal does not
 * reach this chat, so it says to leave and start again; so does a start that needs other flags (a `next` fix). A
 * provider that waits for the person's answer can be answered in another terminal, so that one keeps this chat open;
 * every other backend gets `omega setup` and /retry-start.
 */
function startupFixLine(actionable: ChatStartupActionableFailure | undefined): string {
  const fixes = actionable?.fixes ?? [];
  const confirm = fixes.find((fix) => fix.text.endsWith(CONFIRM_PROVIDER_FIX)); if (confirm !== undefined) return `  Fix: run \`${confirm.text.split("   ")[0]!}\` in this folder in another terminal, then type /retry-start here.`;
  if (fixes[0]?.label === "next") return `  Fix: /exit, then ${fixes[0].text}`;
  return fixes.some((fix) => fix.text === GATEWAY_ENDPOINT_FIX)
    ? `  Fix: /exit, then ${GATEWAY_ENDPOINT_FIX} and start omega chat again.`
    : "  Fix: run `omega setup` in another terminal, then type /retry-start here.";
}

/** `/trust` is not available in this shell, so a reason that offers it names only the command, as the fix below it does. */
function withoutTrustCommand(reason: string): string {
  return `${reason}`.replace("confirm with /trust, or ", "confirm with ").replace("is not trusted (/trust)", "is not trusted");
}

import { CONFIRM_PROVIDER_FIX, GATEWAY_ENDPOINT_FIX } from "./startup-runtime.js";
import { CHAT_MODEL_PLACEHOLDER } from "./provider-catalog-data.js";
