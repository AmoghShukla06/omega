import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { withControlPrompt, type ControlPromptSession, type WithControlPrompt } from "./terminal-io.js";
import { withProjectFileMaxRetries, type ChatConfig } from "./config.js";
import { CHAT_HOME_SHORTCUTS, type ChatHomeShortcut } from "./home-shortcuts.js";
import { defaultPackageScriptCommand } from "./package-scripts.js";
import {
  buildChatReleasePriorityPlan,
  formatChatReleasePriorityPath,
  type ChatReleasePriorityPlan
} from "./release-priority.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  CHAT_SETUP_RELEASE_COMMAND,
  CHAT_SETUP_RELEASE_COMMAND_REFERENCE,
  buildChatSetupProgress,
  formatSetupProgress
} from "./setup-progress.js";
import {
  appendSetupSmokeChecks,
  setupStoredCredentialCheck,
  type ChatSetupStoredCredentialSnapshot
} from "./setup-credentials.js";
import {
  CHAT_SETUP_ALIAS_COMMANDS,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_BOOTSTRAP_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  CHAT_SETUP_DELIVERY_BOUNDARY,
  CHAT_SETUP_EXAMPLES,
  CHAT_SETUP_NEXT_ALIASES,
  CHAT_SETUP_MODE_ALIASES,
  CHAT_SETUP_MODE_ORDER,
  CHAT_SETUP_VALID_COMMANDS,
  buildChatSetupAnswerFilePlan,
  buildChatSetupApply,
  buildChatSetupBootstrap,
  buildChatSetupFirstRunSummary,
  buildChatSetupQuestions,
  buildChatSetupNext,
  buildChatSetupPlan,
  buildChatSetupSmoke,
  buildChatSetupVerify,
  formatSetupBootstrap,
  formatSetupApply,
  formatSetupNext,
  formatSetupFirstRunSummary,
  formatSetupQuestions,
  formatSetupPlan,
  formatSetupSmoke,
  formatSetupVerify,
  formatSetupWizardResult,
  liveModelSmokeCheck,
  runChatSetupWizard,
  type ChatSetupBootstrap,
  type ChatSetupDeliveryBoundary,
  type ChatSetupFirstRunSummary,
  type ChatSetupNext,
  type ChatSetupNextStatus,
  type ChatSetupMode,
  type ChatSetupWizardResult
} from "./setup-wizard.js";
import {
  formatSetupCheck,
  formatSetupStatus
} from "./status-formatters.js";
import type { ChatCommandIo } from "./types.js";
import {
  chatProviderBackendId,
  chatProviderCatalogEntryForBackend,
  chatProviderCredentialEnv,
  chatProviderCredentialRequired
} from "./provider-catalog.js";
import {
  valueAfter,
  writeOut
} from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const SETUP_ACTIVATION_HANDOFF_PROTOCOL = "omega-chat-setup-activation-handoff/v0";
const CHAT_SETUP_FIRST_RUN_ENTRYPOINT_COMMAND = "/instructions --json" as const;
const SETUP_ALIAS_TOKENS = new Set<string>(CHAT_SETUP_ALIAS_COMMANDS);
const SETUP_ACCEPTANCE_COMMAND = "/acceptance --json";

export interface ChatSetupSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly cfgArgs: readonly string[];
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly provider: ModelProvider;
  readonly getModel: () => string;
  readonly maxRetries: number;
  readonly isPlain: () => boolean;
  readonly learningEnabled: boolean;
  readonly preactionDeny: boolean;
  readonly tokenBudget: number | undefined;
  readonly costBudgetUsd: number | undefined;
  readonly hasMcpServers: boolean;
  readonly mcpNotes: readonly string[];
  readonly mcpToolCount: number;
  readonly withControlPrompt?: WithControlPrompt;
  readonly getSignal?: () => AbortSignal | undefined;
  readonly resolveStoredCredentials?: () => Promise<ChatSetupStoredCredentialSnapshot>;
  readonly sandboxReadFile: (target: string) => Promise<string>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export type ChatSetupRequiredGuidanceCause = "startup-auth-failure" | "startup-unknown-model" | "startup-unknown-backend" | "project-config" | "provider" | "auth" | "post-wizard";
export type ChatSetupRequiredActionId = "provider" | "auth" | "sandbox" | "apps" | "connect";
export type ChatSetupRequiredActionStatus = "done" | "next" | "available" | "optional";
export type ChatSetupComponentReceiptId = "memory" | "tools" | "mcp" | "realtime" | "permissions" | "tasks";

export interface ChatSetupComponentReceiptSafety {
  readonly receiptOnly: true;
  readonly commandOnly: true;
  readonly runsCommands: false;
  readonly writes: false;
  readonly startsServer: false;
  readonly readsSecrets: false;
  readonly liveNetwork: false;
  readonly modelTurn: false;
}

export interface ChatSetupComponentReceipt {
  readonly id: ChatSetupComponentReceiptId;
  readonly componentId: string;
  readonly label: string;
  readonly status: "available";
  readonly command: string;
  readonly localModules: readonly string[];
  readonly detail: string;
  readonly delivery: "local-receipt" | "receipt-only-until-explicit-live";
  readonly next: readonly string[];
  readonly safety: ChatSetupComponentReceiptSafety;
}

export interface ChatSetupRequiredAction {
  readonly id: ChatSetupRequiredActionId;
  readonly label: string;
  readonly status: ChatSetupRequiredActionStatus;
  readonly command: string;
  readonly detail: string;
  readonly alternatives: readonly string[];
}

export interface ChatSetupActivationHandoff {
  readonly protocol: typeof SETUP_ACTIVATION_HANDOFF_PROTOCOL;
  readonly mode: "first-run-activation";
  readonly status: "not-run";
  readonly backend: string;
  readonly model: string;
  readonly restartCommand: string;
  readonly restartFromWorkspaceCommand: string;
  readonly nextCommand: string;
  readonly commandSequence: {
    readonly inspect: readonly string[];
    readonly configure: readonly string[];
    readonly verify: readonly string[];
    readonly manualHandoff: readonly string[];
    readonly optionalLive: readonly string[];
    readonly startChat: string;
  };
  readonly deliveryBoundary: ChatSetupDeliveryBoundary;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly commandExecution: false;
    readonly topLevelCommandNotRun: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly secretsPrinted: false;
    readonly liveSmokeRequiresExplicitFlag: true;
  };
}

export interface ChatSetupRequiredGuidance {
  readonly protocol: "omega-chat-setup-required-guidance/v0";
  readonly status: "setup-required" | "ready";
  readonly cause: ChatSetupRequiredGuidanceCause;
  readonly project: string;
  readonly workspace: string;
  readonly backend: string;
  readonly model: string;
  readonly detail?: string;
  readonly actions: Record<ChatSetupRequiredActionId, ChatSetupRequiredAction>;
  readonly firstRunSummary: ChatSetupFirstRunSummary;
  readonly activationHandoff: ChatSetupActivationHandoff;
  readonly priority: ChatReleasePriorityPlan;
  readonly shortcuts: readonly ChatHomeShortcut[];
  readonly componentReceipts: Record<ChatSetupComponentReceiptId, ChatSetupComponentReceipt>;
  readonly firstRunEntrypoint: typeof CHAT_SETUP_FIRST_RUN_ENTRYPOINT_COMMAND;
  readonly setupNext: string;
  readonly next: string;
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatSetupRequiredGuidanceInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly backend: string;
  readonly model: string;
  readonly hasMcpServers: boolean;
  readonly preactionDeny: boolean;
  readonly cause: ChatSetupRequiredGuidanceCause;
  readonly detail?: string;
  readonly providerReady?: boolean;
}

export function buildChatSetupRequiredGuidance(input: ChatSetupRequiredGuidanceInput): ChatSetupRequiredGuidance {
  const projectConfigured = input.config.setup?.completedAt !== undefined;
  const credentialRequired = chatProviderCredentialRequired(input.backend);
  const providerConfigured = input.backend.trim().length > 0;
  const credentialReady = input.providerReady ?? !credentialRequired;
  // A catalog miss (`Unknown model "x"`) or unknown backend blocks startup like an auth failure, but is labelled as what it is.
  const startupAuthFailure = input.cause === "startup-auth-failure" || input.cause === "startup-unknown-model" || input.cause === "startup-unknown-backend";
  const providerActionDone = projectConfigured && providerConfigured && input.cause !== "startup-unknown-backend";
  // A catalog or backend miss is not the credential's fault: never tell the operator to /login for a typo.
  const authFailure = input.cause === "startup-auth-failure";
  const authReady = credentialRequired ? (input.cause === "startup-unknown-model" || input.cause === "startup-unknown-backend" ? true : credentialReady && !authFailure) : !authFailure;
  const needsSetup = !projectConfigured || !providerConfigured || !authReady || startupAuthFailure;
  const setupStatus: ChatSetupNextStatus = !projectConfigured
    ? "needs-project-config"
    : !providerConfigured || !authReady || startupAuthFailure
      ? "needs-provider"
      : "ready-to-verify";
  const providerStatus: ChatSetupRequiredActionStatus = providerActionDone ? "done" : "next";
  const authStatus: ChatSetupRequiredActionStatus = authReady ? "done" : "next";
  const sandboxStatus: ChatSetupRequiredActionStatus = projectConfigured && providerActionDone && authReady ? "next" : "available";
  const appsStatus: ChatSetupRequiredActionStatus = input.hasMcpServers ? "done" : "optional";
  const authEnv = setupCredentialRef(input.backend);
  const serviceAccountAuth = chatProviderCatalogEntryForBackend(input.backend)?.credential === "service-account";
  const actions: Record<ChatSetupRequiredActionId, ChatSetupRequiredAction> = {
    provider: {
      id: "provider",
      label: "Provider",
      status: providerStatus,
      command: providerActionDone ? "/models --json" : CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      detail: providerActionDone
        ? `${input.backend} / ${input.model} selected`
        : "write the no-secret answer template, review the plan, then write provider/backend and model config",
      alternatives: [CHAT_SETUP_NEXT_ALIASES[0], "/setup questions --json", CHAT_SETUP_BOOTSTRAP_COMMAND, CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard", "omega setup", "/models --json"]
    },
    auth: {
      id: "auth",
      label: "Auth",
      status: authStatus,
      // A SERVICE-ACCOUNT backend (the house Vertex model) has no login and takes no API key: it wants a
      // path to a Google service-account JSON key file. Offering `/login`, `omega login <b> --api-key` and
      // `omega auth login --<b> --api-key` to a stuck first-run user is three dead ends in a row on the
      // one screen that is supposed to unstick them, so this action names the credential it can actually use.
      command: authReady ? "/setup smoke --json" : serviceAccountAuth ? "/setup check --json" : "/login --json",
      detail: !credentialRequired
        ? "no provider credential required for this backend"
        : serviceAccountAuth
          ? `${input.backend} authenticates with a Google service-account key file${authEnv !== undefined ? ` (${authEnv})` : ""}, not a login or an API key; setup only reports presence and never prints secret values`
          : `credential required for ${input.backend}; setup only reports presence and never prints secret values`,
      alternatives: serviceAccountAuth && authEnv !== undefined
        ? [
            `point ${authEnv} at your Google service-account JSON key file (absolute path)`,
            "gcloud iam service-accounts keys create sa.json --iam-account <name>@<project>.iam.gserviceaccount.com",
            "set GOOGLE_CLOUD_PROJECT only when the key file carries no project_id",
            "omega setup",
            "/setup smoke --json",
            "/setup check --json"
          ]
        : authEnv !== undefined && credentialRequired
          ? [`omega login ${input.backend} --api-key`, `omega auth login --${input.backend} --api-key`, `set ${authEnv} in the chat environment`, "omega setup", "/setup smoke --json", "/setup check --json"]
          : ["/setup smoke --json", "/setup check --json"]
    },
    sandbox: {
      id: "sandbox",
      label: "Sandbox",
      status: sandboxStatus,
      command: "/setup verify --json",
      detail: input.preactionDeny
        ? "verify sandbox roots, anti-leak policy, approvals, and preaction-deny"
        : "verify sandbox roots, anti-leak policy, and approvals",
      alternatives: ["/sandbox --json", "/permissions --json", "/setup check --json"]
    },
    apps: {
      id: "apps",
      label: "Apps",
      status: appsStatus,
      command: "/apps --json",
      detail: input.hasMcpServers
        ? "app/MCP configuration is present; inspect before use"
        : "inspect apps/MCP only when this project needs external tools",
      alternatives: ["/capabilities --json", "/plugins --json", "/tools --json"]
    },
    connect: {
      id: "connect",
      label: "Connect",
      status: "optional",
      command: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      detail: "receipt-only manual messaging handoff; live delivery setup stays external to chat setup",
      alternatives: ["/handoff --json", "/channels --json", "/notifications --json"]
    }
  };
  const nextAction = firstNextSetupAction(actions);
  const setupNext = nextAction.id === "provider" && nextAction.status === "next"
    ? CHAT_SETUP_NEXT_ALIASES[0]
    : nextAction.command;
  return {
    protocol: "omega-chat-setup-required-guidance/v0",
    status: needsSetup ? "setup-required" : "ready",
    cause: input.cause,
    project: input.projectId,
    workspace: input.workspaceRoot,
    backend: input.backend,
    model: input.model,
    ...(input.detail !== undefined ? { detail: redactSetupFailureDetail(input.detail) } : {}),
    actions,
    firstRunSummary: buildChatSetupFirstRunSummary({
      status: setupStatus,
      exactNext: CHAT_SETUP_FIRST_RUN_ENTRYPOINT_COMMAND
    }),
    activationHandoff: buildSetupActivationHandoff({
      workspaceRoot: input.workspaceRoot,
      backend: input.backend,
      model: input.model,
      nextCommand: CHAT_SETUP_FIRST_RUN_ENTRYPOINT_COMMAND,
      setupNextCommand: setupNext
    }),
    priority: buildChatReleasePriorityPlan("/setup next --json"),
    shortcuts: CHAT_HOME_SHORTCUTS,
    componentReceipts: buildSetupComponentReceipts(),
    firstRunEntrypoint: CHAT_SETUP_FIRST_RUN_ENTRYPOINT_COMMAND,
    setupNext,
    next: CHAT_SETUP_FIRST_RUN_ENTRYPOINT_COMMAND,
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

export function formatChatSetupRequiredGuidance(guidance: ChatSetupRequiredGuidance, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupRequired: guidance })}\n`;
  }
  // The automatic startup caller supplies project-config. Explicit /setup views use
  // their own formatters below, so their detail and the JSON receipt stay unchanged.
  if (guidance.cause === "project-config" && guidance.status === "setup-required") {
    return "\n  Setup is incomplete.\n  Use /setup to review setup.\n";
  }
  return [
    "",
    `  setup required: ${guidance.status}`,
    `    receipt       ${guidance.protocol}`,
    `    cause         ${guidance.cause}`,
    ...(guidance.detail !== undefined ? [`    detail        ${guidance.detail}`] : []),
    `    activation    ${guidance.activationHandoff.protocol} · restart: ${guidance.activationHandoff.restartCommand}`,
    `    verify        ${guidance.activationHandoff.commandSequence.verify.join(" | ")}`,
    `    handoff       ${guidance.activationHandoff.deliveryBoundary.manualHandoffCommand} (${guidance.activationHandoff.deliveryBoundary.defaultMessagingDelivery}; live=${guidance.activationHandoff.deliveryBoundary.liveMessagingDelivery})`,
    `    cockpit       /now --json`,
    `    priority      ${formatChatReleasePriorityPath(guidance.priority)}`,
    `    shortcuts     ${guidance.shortcuts.map((shortcut) => `${shortcut.key} ${shortcut.label}`).join(" | ")}`,
    "    receipt-only  guidance only; no setup command is run by this receipt",
    ...formatSetupComponentReceiptLines(guidance.componentReceipts, { indent: "    " }),
    ...formatSetupFirstRunSummary(guidance.firstRunSummary),
    formatSetupGuidanceActionLine("provider", guidance.actions.provider),
    formatSetupGuidanceActionLine("auth", guidance.actions.auth),
    formatSetupGuidanceActionLine("sandbox", guidance.actions.sandbox),
    formatSetupGuidanceActionLine("apps", guidance.actions.apps),
    formatSetupGuidanceActionLine("connect", guidance.actions.connect),
    "    safety        no writes | no server start | no secret reads | no live network | no model turn",
    `    exact next    ${guidance.next}`,
    `    setup action  ${guidance.setupNext}`,
    `    next          ${guidance.next}`,
    ""
  ].join("\n");
}

export function createSetupSlashCommand<Ctx>(
  input: ChatSetupSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/setup",
    aliases: CHAT_SETUP_ALIAS_COMMANDS,
    summary: "first-run setup status, next step, answer-file bootstrap, questions, preview, apply, progress, smoke, verification, or guided wizard — /setup [status|next|bootstrap|check|questions|plan|apply|progress|smoke|verify|wizard]",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseSetupArgs(line, input.json);
      const workflow = setupWorkflowCockpit(input);
      if (!parsed.ok) {
        writeOut(input.io, formatSetupArgumentError(parsed, workflow));
        return;
      }
      const mode = parsed.mode;
      const setupJson = parsed.json;
      const setupHint = "\n  New here? /getstarted walks you through setup step by step.\n";
      if (!setupJson && mode !== "wizard") writeOut(input.io, setupHint);
      const setupBackend = chatProviderBackendId(valueAfter(input.cfgArgs, "--backend"));
      const model = input.getModel();
      if (mode === "wizard") {
        const signal = input.getSignal?.();
        const wizard = (session?: ControlPromptSession) => {
          let prompt = setupHint;
          let ended = session === undefined;
          const answerSource: AsyncIterator<string> = {
            async next() {
              if (ended || session === undefined) return { done: true, value: undefined };
              const answer = await session.readLine((origin) => {
                writeOut(input.io, `\n  Setup · ${sanitizeExternalTerminalText(origin)}\n${prompt}`);
                prompt = "";
              });
              if (answer !== undefined && !session.signal.aborted) return { done: false, value: answer };
              ended = true;
              prompt = "";
              return { done: true, value: undefined };
            }
          };
          return runChatSetupWizard({
            write: (value) => { if (!ended && !session?.signal.aborted) prompt += value; },
            answerSource,
            ...(session !== undefined ? { signal: session.signal } : {}),
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
            config: input.config,
            backend: setupBackend,
            model,
            maxRetries: input.maxRetries,
            plain: input.isPlain(),
            learningEnabled: input.learningEnabled,
            preactionDeny: input.preactionDeny,
            tokenBudget: input.tokenBudget,
            costBudgetUsd: input.costBudgetUsd,
            hasMcpServers: input.hasMcpServers,
            ...(input.io.env !== undefined ? { env: input.io.env } : {})
          });
        };
        const promptIo = input.withControlPrompt === undefined ? input.io : { withControlPrompt: input.withControlPrompt };
        const result = (input.io.oneShot === true ? undefined : await withControlPrompt(promptIo, {
          signal, allowLineSourceFallback: input.io.stdin !== undefined || process.stdin.isTTY === true
        }, wizard)) ?? await wizard();
        const rendered = formatSetupWizardResult(withSetupReleaseWizardResult(result));
        const resultConfig = result.config ?? input.config;
        const resultBackend = chatProviderBackendId(resultConfig.backend ?? setupBackend);
        const resultModel = resultConfig.model ?? model;
        writeOut(input.io, formatSetupOutputWithWorkflow(appendSetupRequiredGuidance(rendered, buildChatSetupRequiredGuidance({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: resultConfig,
          backend: resultBackend,
          model: resultModel,
          hasMcpServers: input.hasMcpServers,
          preactionDeny: resultConfig.preactionDeny ?? input.preactionDeny,
          cause: "post-wizard"
        })), setupJson, workflow));
        return;
      }
      if (mode === "questions") {
        writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupQuestions(buildChatSetupQuestions({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          backend: setupBackend,
          model,
          maxRetries: input.maxRetries,
          plain: input.isPlain(),
          learningEnabled: input.learningEnabled,
          preactionDeny: input.preactionDeny,
          tokenBudget: input.tokenBudget,
          costBudgetUsd: input.costBudgetUsd,
          hasMcpServers: input.hasMcpServers
        }), setupJson), setupJson, workflow));
        return;
      }
      if (mode === "bootstrap") {
        writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupBootstrap(withSetupReleaseBootstrap(buildChatSetupBootstrap({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          backend: setupBackend,
          model,
          maxRetries: input.maxRetries,
          plain: input.isPlain(),
          learningEnabled: input.learningEnabled,
          preactionDeny: input.preactionDeny,
          tokenBudget: input.tokenBudget,
          costBudgetUsd: input.costBudgetUsd,
          hasMcpServers: input.hasMcpServers
        }, {
          write: parsed.write,
          yes: parsed.yes,
          ...(parsed.normalizedCommand !== undefined ? { command: parsed.normalizedCommand } : {})
        })), setupJson), setupJson, workflow));
        return;
      }
      if (mode === "next") {
        const storedCredentials = await setupStoredCredentials(input);
        const next = withSetupReleaseCommandReference(buildChatSetupNext({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          backend: setupBackend,
          model,
          hasMcpServers: input.hasMcpServers,
          learningEnabled: input.learningEnabled,
          preactionDeny: input.preactionDeny,
          ...(input.io.env !== undefined ? { env: input.io.env } : {}),
          storedCredentialBackends: storedCredentials.backends
        }));
        const guidance = buildChatSetupRequiredGuidance({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          backend: setupBackend,
          model,
          hasMcpServers: input.hasMcpServers,
          preactionDeny: input.preactionDeny,
          cause: next.status === "needs-project-config" ? "project-config" : next.status === "needs-provider" ? "auth" : "provider",
          providerReady: next.providerReadiness.credentialReady
        });
        writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupNextWithGuidance(next, setupJson, guidance), setupJson, workflow));
        return;
      }
      if (mode === "plan") {
        const planInput = {
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: withProjectFileMaxRetries(input.workspaceRoot, input.config),
          backend: setupBackend,
          model,
          maxRetries: input.maxRetries,
          plain: input.isPlain(),
          learningEnabled: input.learningEnabled,
          preactionDeny: input.preactionDeny,
          tokenBudget: input.tokenBudget,
          costBudgetUsd: input.costBudgetUsd,
          hasMcpServers: input.hasMcpServers
        };
        const plan = parsed.answers === undefined
          ? buildChatSetupPlan(planInput)
          : buildChatSetupAnswerFilePlan({
            ...planInput,
            answers: parsed.answers,
            ...(parsed.normalizedCommand !== undefined ? { command: parsed.normalizedCommand } : {})
          });
        writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupPlan(plan, setupJson), setupJson, workflow));
        return;
      }
      if (mode === "apply") {
        const storedCredentials = await setupStoredCredentials(input);
        writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupApply(await buildChatSetupApply({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          backend: setupBackend,
          model,
          maxRetries: input.maxRetries,
          plain: input.isPlain(),
          learningEnabled: input.learningEnabled,
          preactionDeny: input.preactionDeny,
          tokenBudget: input.tokenBudget,
          costBudgetUsd: input.costBudgetUsd,
          hasMcpServers: input.hasMcpServers,
          answers: parsed.answers,
          yes: parsed.yes,
          ...(parsed.normalizedCommand !== undefined ? { command: parsed.normalizedCommand } : {}),
          mcpNotes: input.mcpNotes,
          mcpToolCount: input.mcpToolCount,
          ...(input.io.env !== undefined ? { env: input.io.env } : {}),
          storedCredentialBackends: storedCredentials.backends,
          ...(!storedCredentials.ok && storedCredentials.detail !== undefined ? { credentialStoreFailureDetail: storedCredentials.detail } : {}),
          sandboxReadFile: input.sandboxReadFile
        }), setupJson), setupJson, workflow));
        return;
      }
      if (mode === "verify") {
        const storedCredentials = await setupStoredCredentials(input);
        writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupVerify(await buildChatSetupVerify({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          backend: setupBackend,
          model,
          hasMcpServers: input.hasMcpServers,
          mcpNotes: input.mcpNotes,
          mcpToolCount: input.mcpToolCount,
          ...(input.io.env !== undefined ? { env: input.io.env } : {}),
          storedCredentialBackends: storedCredentials.backends,
          ...(!storedCredentials.ok && storedCredentials.detail !== undefined ? { credentialStoreFailureDetail: storedCredentials.detail } : {}),
          sandboxReadFile: input.sandboxReadFile
        }), setupJson), setupJson, workflow));
        return;
      }
      if (mode === "progress") {
        const storedCredentials = await setupStoredCredentials(input);
        const storedCredentialCheck = setupStoredCredentialCheck(setupBackend, input.io.env, storedCredentials);
        writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupProgress(await buildChatSetupProgress({
          next: {
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
            config: input.config,
            backend: setupBackend,
            model,
            hasMcpServers: input.hasMcpServers,
            learningEnabled: input.learningEnabled,
            preactionDeny: input.preactionDeny,
            ...(input.io.env !== undefined ? { env: input.io.env } : {}),
            storedCredentialBackends: storedCredentials.backends
          },
          verify: {
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
            config: input.config,
            backend: setupBackend,
            model,
            hasMcpServers: input.hasMcpServers,
            mcpNotes: input.mcpNotes,
            mcpToolCount: input.mcpToolCount,
            ...(input.io.env !== undefined ? { env: input.io.env } : {}),
            storedCredentialBackends: storedCredentials.backends,
            ...(!storedCredentials.ok && storedCredentials.detail !== undefined ? { credentialStoreFailureDetail: storedCredentials.detail } : {}),
            sandboxReadFile: input.sandboxReadFile
          },
          smoke: {
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
            config: input.config,
            backend: setupBackend,
            model,
            hasMcpServers: input.hasMcpServers,
            mcpNotes: input.mcpNotes,
            mcpToolCount: input.mcpToolCount,
            ...(input.io.env !== undefined ? { env: input.io.env } : {}),
            storedCredentialBackends: storedCredentials.backends,
            sandboxReadFile: input.sandboxReadFile
          },
          ...(storedCredentialCheck !== undefined ? { smokeChecks: [storedCredentialCheck] } : {})
        }), setupJson), setupJson, workflow));
        return;
      }
      if (mode === "smoke") {
        const credentialRef = setupCredentialRef(setupBackend);
        const storedCredentials = await setupStoredCredentials(input);
        const storedCredentialCheck = setupStoredCredentialCheck(setupBackend, input.io.env, storedCredentials);
        const smoke = appendSetupSmokeChecks(await buildChatSetupSmoke({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          backend: setupBackend,
          model,
          hasMcpServers: input.hasMcpServers,
          mcpNotes: input.mcpNotes,
          mcpToolCount: input.mcpToolCount,
          ...(input.io.env !== undefined ? { env: input.io.env } : {}),
          storedCredentialBackends: storedCredentials.backends,
          ...(parsed.liveSmoke ? {
            liveModelSmoke: liveModelSmokeCheck({
              provider: input.provider,
              backend: setupBackend,
              model,
              ...(credentialRef !== undefined ? { credentialRef } : {})
            })
          } : {}),
          sandboxReadFile: input.sandboxReadFile
        }), storedCredentialCheck !== undefined ? [storedCredentialCheck] : []);
        writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupSmoke(smoke, setupJson), setupJson, workflow));
        return;
      }
      if (mode === "check") {
        const setupTestCommand = input.config.setup?.commands?.test ?? defaultPackageScriptCommand(input.workspaceRoot, "test");
        const setupLintCommand = input.config.setup?.commands?.lint ?? defaultPackageScriptCommand(input.workspaceRoot, "lint");
        const commands = {
          ...(input.config.setup?.commands?.build !== undefined ? { build: input.config.setup.commands.build } : {}),
          ...(setupTestCommand !== undefined ? { test: setupTestCommand } : {}),
          ...(setupLintCommand !== undefined ? { lint: setupLintCommand } : {})
        };
        const guidance = buildChatSetupRequiredGuidance({
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          config: input.config,
          backend: setupBackend,
          model,
          hasMcpServers: input.hasMcpServers,
          preactionDeny: input.preactionDeny,
          cause: input.config.setup?.completedAt === undefined ? "project-config" : chatProviderCredentialRequired(setupBackend) ? "auth" : "provider"
        });
        writeOut(input.io, formatSetupCheckWithGuidance(formatSetupCheck({
          json: setupJson,
          backend: setupBackend,
          model,
          workspaceRoot: input.workspaceRoot,
          projectId: input.projectId,
          hasMcpServers: input.hasMcpServers,
          learningEnabled: input.learningEnabled,
          preactionDeny: input.preactionDeny,
          config: input.config,
          configPath: path.join(input.workspaceRoot, ".omega", "chat.config.json"),
          commands
        }), setupJson, guidance, workflow));
        return;
      }
      writeOut(input.io, formatSetupOutputWithWorkflow(formatSetupStatus({
        json: setupJson,
        backend: setupBackend,
        model,
        workspaceRoot: input.workspaceRoot,
        projectId: input.projectId,
        hasMcpServers: input.hasMcpServers,
        learningEnabled: input.learningEnabled,
        preactionDeny: input.preactionDeny,
        config: input.config,
        configPath: path.join(input.workspaceRoot, ".omega", "chat.config.json")
      }), setupJson, workflow));
    }
  };
}

type ChatSetupNextWithGuidance = ChatSetupNext & {
  readonly setupRequiredGuidance: ChatSetupRequiredGuidance;
  readonly nextActions: Record<ChatSetupRequiredActionId, ChatSetupRequiredAction>;
  readonly componentReceipts: Record<ChatSetupComponentReceiptId, ChatSetupComponentReceipt>;
};

function formatSetupNextWithGuidance(
  next: ChatSetupNext,
  json: boolean,
  guidance: ChatSetupRequiredGuidance
): string {
  const enriched = enrichSetupNext(next, guidance);
  // The human setup card is self-sufficient; the guidance tail would only repeat its next/details
  // lines with a second, conflicting CTA. JSON keeps the enriched guidance payload.
  return formatSetupNext(enriched, json);
}

function formatSetupCheckWithGuidance(
  rendered: string,
  json: boolean,
  guidance: ChatSetupRequiredGuidance,
  workflow?: ChatWorkflowCockpitSummary
): string {
  if (!json) {
    return formatSetupOutputWithWorkflow(appendSetupRequiredGuidance(rendered, guidance), json, workflow);
  }
  try {
    const parsed = JSON.parse(rendered.trim()) as { setupCheck?: Record<string, unknown> };
    if (parsed.setupCheck !== undefined) {
      return formatSetupOutputWithWorkflow(`${JSON.stringify({
        setupCheck: {
          ...parsed.setupCheck,
          setupRequiredGuidance: guidance,
          nextActions: guidance.actions,
          componentReceipts: guidance.componentReceipts
        }
      })}\n`, json, workflow);
    }
  } catch {
    return formatSetupOutputWithWorkflow(rendered, json, workflow);
  }
  return formatSetupOutputWithWorkflow(rendered, json, workflow);
}

function enrichSetupNext(next: ChatSetupNext, guidance: ChatSetupRequiredGuidance): ChatSetupNextWithGuidance {
  return {
    ...next,
    steps: next.steps.map((step) => {
      if (step.id === "provider") {
        return {
          ...step,
          alternatives: uniqueSetupActions([
            ...(step.alternatives ?? []),
            guidance.actions.provider.command,
            ...guidance.actions.provider.alternatives,
            guidance.actions.auth.command,
            ...guidance.actions.auth.alternatives
          ])
        };
      }
      if (step.id === "safety") {
        return {
          ...step,
          alternatives: uniqueSetupActions([
            ...(step.alternatives ?? []),
            guidance.actions.sandbox.command,
            ...guidance.actions.sandbox.alternatives
          ])
        };
      }
      if (step.id === "tools") {
        return {
          ...step,
          command: guidance.actions.apps.command,
          alternatives: uniqueSetupActions([
            ...(step.alternatives ?? []),
            ...guidance.actions.apps.alternatives
          ])
        };
      }
      return step;
    }),
    setupRequiredGuidance: guidance,
    nextActions: guidance.actions,
    componentReceipts: guidance.componentReceipts
  };
}

function appendSetupRequiredGuidance(
  rendered: string,
  guidance: ChatSetupRequiredGuidance
): string {
  const block = [
    `  Next: ${guidance.next}`,
    `  Restart to pick up changes: ${guidance.activationHandoff.restartCommand}`,
    "  Details: /setup next --json has the full setup report.",
    ""
  ].join("\n");
  return `${rendered.replace(/\s*$/, "\n")}${block}\n`;
}

function buildSetupComponentReceipts(): Record<ChatSetupComponentReceiptId, ChatSetupComponentReceipt> {
  const safety: ChatSetupComponentReceiptSafety = {
    receiptOnly: true,
    commandOnly: true,
    runsCommands: false,
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false
  };
  return {
    memory: {
      id: "memory",
      componentId: "memory-learning",
      label: "Memory",
      status: "available",
      command: "/memory --json",
      localModules: ["packages/cli/src/chat/memory-transparency-surface.ts", "packages/cli/src/chat/learning-workflow.ts"],
      detail: "inspect project memory, stored conventions, conflicts, and rollback/audit receipts",
      delivery: "local-receipt",
      next: ["/memory --json", "/memory search chat --json", "/memory conflicts --json", "/memory conflict policy --json"],
      safety
    },
    tools: {
      id: "tools",
      componentId: "tools-mcp-apps",
      label: "Tools",
      status: "available",
      command: "/tools --json",
      localModules: ["packages/cli/src/chat/capability-surface.ts", "packages/cli/src/chat/status-formatters.ts"],
      detail: "inspect governed built-in and MCP tools with source, risk, and access posture",
      delivery: "local-receipt",
      next: ["/capabilities --json", "/tools --json", "/tools --risk low --read-only --json"],
      safety
    },
    mcp: {
      id: "mcp",
      componentId: "tools-mcp-apps",
      label: "MCP",
      status: "available",
      command: "/mcp list --json",
      localModules: ["packages/cli/src/chat/capability-surface.ts", "packages/cli/src/chat/mcp-bridge.ts"],
      detail: "inspect configured MCP servers and bridged tools; resource/prompt reads require explicit live/probe flags",
      delivery: "local-receipt",
      next: ["/mcp --json", "/mcp list --json", "/resources --json", "/prompts --json"],
      safety
    },
    realtime: {
      id: "realtime",
      componentId: "realtime-notifications",
      label: "Realtime",
      status: "available",
      command: "/realtime --json",
      localModules: ["packages/cli/src/chat/realtime-surface.ts", "packages/cli/src/chat/notifications-surface.ts"],
      detail: "inspect passive realtime and notification posture; live attach/probes stay explicit after setup",
      delivery: "receipt-only-until-explicit-live",
      next: ["/realtime --json", "/realtime list --json", "/realtime notifications --once --json"],
      safety
    },
    permissions: {
      id: "permissions",
      componentId: "safety-health",
      label: "Permissions",
      status: "available",
      command: "/permissions --json",
      localModules: ["packages/cli/src/chat/safety-controls-surface.ts", "packages/cli/src/chat/setup-wizard.ts"],
      detail: "inspect sandbox roots, approval queue, grants, and preaction-deny posture",
      delivery: "local-receipt",
      next: ["/permissions --json", "/permissions queue --json", "/permissions grants --json", "/setup verify --json"],
      safety
    },
    tasks: {
      id: "tasks",
      componentId: "society-team",
      label: "Tasks",
      status: "available",
      command: "/tasks --json",
      localModules: ["packages/cli/src/chat/team-surface.ts", "packages/cli/src/chat/background-lane-surface.ts"],
      detail: "inspect background task lanes and cancellation/merge receipts; lane starts require explicit commands",
      delivery: "local-receipt",
      next: ["/agents --json", "/society --json", "/tasks --json", "/task <id> --json"],
      safety
    }
  };
}

function formatSetupComponentReceiptLines(
  receipts: Record<ChatSetupComponentReceiptId, ChatSetupComponentReceipt>,
  options: { readonly indent: string }
): readonly string[] {
  const order: readonly ChatSetupComponentReceiptId[] = ["memory", "tools", "mcp", "realtime", "permissions", "tasks"];
  return [
    `${options.indent}component receipts (local/manual only):`,
    ...order.map((id) => {
      const receipt = receipts[id];
      return `${options.indent}  ${id.padEnd(11)} ${receipt.command} · ${receipt.delivery} · ${receipt.detail}`;
    })
  ];
}

function buildSetupActivationHandoff(input: {
  readonly workspaceRoot: string;
  readonly backend: string;
  readonly model: string;
  readonly nextCommand: string;
  readonly setupNextCommand: string;
}): ChatSetupActivationHandoff {
  const restartCommand = `omega chat --backend ${shellQuoteSetupCommandArg(input.backend)} --model ${shellQuoteSetupCommandArg(input.model)}`;
  return {
    protocol: SETUP_ACTIVATION_HANDOFF_PROTOCOL,
    mode: "first-run-activation",
    status: "not-run",
    backend: input.backend,
    model: input.model,
    restartCommand,
    restartFromWorkspaceCommand: `omega chat --workspace ${shellQuoteSetupCommandArg(input.workspaceRoot)} --backend ${shellQuoteSetupCommandArg(input.backend)} --model ${shellQuoteSetupCommandArg(input.model)}`,
    nextCommand: input.nextCommand,
    commandSequence: {
      inspect: ["/setup next --json", "/setup progress --json", "/setup bootstrap --json"],
      configure: uniqueSetupActions([input.nextCommand, input.setupNextCommand, CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "omega setup", "/setup wizard", "/setup apply --answers .omega/setup.answers.json --yes --json"]),
      verify: ["/setup check --json", "/setup verify --json", "/setup smoke --json"],
      manualHandoff: CHAT_MANUAL_HANDOFF_COMMANDS,
      optionalLive: ["/setup smoke --live --json"],
      startChat: restartCommand
    },
    deliveryBoundary: CHAT_SETUP_DELIVERY_BOUNDARY,
    safety: {
      receiptOnly: true,
      runsCommands: false,
      commandExecution: false,
      topLevelCommandNotRun: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      secretsPrinted: false,
      liveSmokeRequiresExplicitFlag: true
    }
  };
}

function formatSetupGuidanceActionLine(label: string, action: ChatSetupRequiredAction): string {
  return formatSetupGuidanceActionBlock(`    ${label.padEnd(13)} ${action.command}`, action);
}

function formatSetupGuidanceActionLineWithStatus(label: string, action: ChatSetupRequiredAction): string {
  return formatSetupGuidanceActionBlock(`    ${action.status.padEnd(9)} ${label.padEnd(9)} ${action.command}`, action);
}

function formatSetupGuidanceActionBlock(header: string, action: ChatSetupRequiredAction): string {
  return [
    header,
    `      detail: ${action.detail}`,
    ...(action.alternatives.length > 0
      ? ["      alternatives:", ...action.alternatives.map((command) => `        - ${command}`)]
      : [])
  ].join("\n");
}

function firstNextSetupAction(actions: Record<ChatSetupRequiredActionId, ChatSetupRequiredAction>): ChatSetupRequiredAction {
  for (const id of ["provider", "auth", "sandbox", "apps", "connect"] as const) {
    if (actions[id].status === "next") {
      return actions[id];
    }
  }
  for (const id of ["provider", "auth", "sandbox", "apps", "connect"] as const) {
    if (actions[id].status === "available" || actions[id].status === "optional") {
      return actions[id];
    }
  }
  return actions.sandbox;
}

function redactSetupFailureDetail(detail: string): string {
  const redacted = detail
    .replace(/\s+/g, " ")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted-secret]")
    .replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g, "[redacted-token]")
    .trim();
  // 600 keeps a key-file path under a long home whole (180 cut it mid-path); a longer detail says it was cut.
  return redacted.length <= 600 ? redacted : `${redacted.slice(0, 599)}…`;
}

function shellQuoteSetupCommandArg(value: string): string {
  if (value === CHAT_MODEL_PLACEHOLDER || /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function uniqueSetupActions(values: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

type ParsedSetupArgs =
  | {
      readonly ok: true;
      readonly json: boolean;
      readonly mode: ChatSetupMode;
      readonly liveSmoke: boolean;
      readonly answers: string | undefined;
      readonly yes: boolean;
      readonly write: boolean;
      readonly normalizedCommand: string | undefined;
    }
  | {
      readonly ok: false;
      readonly json: boolean;
      readonly token: string;
      readonly input: string;
      readonly args: string;
      readonly reason: "unknown-mode" | "invalid-arguments" | "unsupported-json-mode";
      readonly detail: string;
    };

function parseSetupArgs(line: string, globalJson: boolean): ParsedSetupArgs {
  const input = line.trim();
  const token = input.split(/\s+/, 1)[0]?.toLowerCase() ?? "/setup";
  const rawArgs = input.slice(token.length).trim().split(/\s+/).filter(Boolean);
  const json = globalJson || rawArgs.includes("--json");
  const nonJsonArgs = rawArgs.filter((arg) => arg !== "--json");
  const args = rawArgs.join(" ");
  const firstArg = nonJsonArgs[0];
  const modeToken = SETUP_ALIAS_TOKENS.has(token) && nonJsonArgs.length === 0
    ? "next"
    : firstArg !== undefined && !firstArg.startsWith("--")
      ? firstArg.toLowerCase()
      : "";
  const modeArgs = modeToken.length > 0 && !(SETUP_ALIAS_TOKENS.has(token) && nonJsonArgs.length === 0)
    ? nonJsonArgs.slice(1)
    : nonJsonArgs;
  const mode = setupModeFromToken(modeToken);
  if (mode === undefined) {
    return {
      ok: false,
      json,
      token,
      input,
      args,
      reason: "unknown-mode",
      detail: `unknown setup mode '${modeToken}'`
    };
  }

  if (mode === "wizard" && json) {
    return {
      ok: false,
      json,
      token,
      input,
      args,
      reason: "unsupported-json-mode",
      detail: "interactive setup wizard is unavailable with --json"
    };
  }

  if (mode === "apply") {
    const applyArgs = parseSetupApplyArgs(modeArgs);
    if (!applyArgs.ok) {
      return {
        ok: false,
        json,
        token,
        input,
        args,
        reason: "invalid-arguments",
        detail: applyArgs.detail
      };
    }
    return {
      ok: true,
      json,
      mode,
      liveSmoke: false,
      answers: applyArgs.answers,
      yes: applyArgs.yes,
      write: false,
      normalizedCommand: normalizeSetupApplyCommand(applyArgs.answers, applyArgs.yes, json)
    };
  }

  if (mode === "bootstrap") {
    const bootstrapArgs = parseSetupBootstrapArgs(modeArgs);
    if (!bootstrapArgs.ok) {
      return {
        ok: false,
        json,
        token,
        input,
        args,
        reason: "invalid-arguments",
        detail: bootstrapArgs.detail
      };
    }
    return {
      ok: true,
      json,
      mode,
      liveSmoke: false,
      answers: undefined,
      yes: bootstrapArgs.yes,
      write: bootstrapArgs.write,
      normalizedCommand: bootstrapArgs.write ? normalizeSetupBootstrapCommand(bootstrapArgs.write, bootstrapArgs.yes, json) : undefined
    };
  }

  if (mode === "plan") {
    const planArgs = parseSetupPlanArgs(modeArgs);
    if (!planArgs.ok) {
      return {
        ok: false,
        json,
        token,
        input,
        args,
        reason: "invalid-arguments",
        detail: planArgs.detail
      };
    }
    return {
      ok: true,
      json,
      mode,
      liveSmoke: false,
      answers: planArgs.answers,
      yes: false,
      write: false,
      normalizedCommand: planArgs.answers === undefined ? undefined : normalizeSetupPlanCommand(planArgs.answers, json)
    };
  }

  const allowedFlags = mode === "smoke" ? new Set(["--live", "--model-smoke"]) : new Set<string>();
  const flags = modeArgs.filter((arg) => arg.startsWith("--"));
  const positionals = modeArgs.filter((arg) => !arg.startsWith("--"));
  const unexpectedFlags = flags.filter((flag) => !allowedFlags.has(flag));
  if (unexpectedFlags.length > 0 || positionals.length > 0) {
    return {
      ok: false,
      json,
      token,
      input,
      args,
      reason: "invalid-arguments",
      detail: "unexpected setup arguments"
    };
  }

  return {
    ok: true,
    json,
    mode,
    liveSmoke: flags.includes("--live") || flags.includes("--model-smoke"),
    answers: undefined,
    yes: false,
    write: false,
    normalizedCommand: undefined
  };
}

function parseSetupBootstrapArgs(args: readonly string[]): { readonly ok: true; readonly write: boolean; readonly yes: boolean } | { readonly ok: false; readonly detail: string } {
  let write = false;
  let yes = false;
  for (const arg of args) {
    if (arg === "--write") {
      write = true;
      continue;
    }
    if (arg === "--yes" || arg === "-y") {
      yes = true;
      continue;
    }
    return { ok: false, detail: "unexpected setup bootstrap arguments" };
  }
  if (yes && !write) {
    return { ok: false, detail: "setup bootstrap --yes requires --write" };
  }
  return { ok: true, write, yes };
}

function parseSetupPlanArgs(args: readonly string[]): { readonly ok: true; readonly answers: string | undefined } | { readonly ok: false; readonly detail: string } {
  let answers: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--answers") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, detail: "setup plan requires --answers <json-or-file>" };
      }
      answers = value;
      index += 1;
      continue;
    }
    return { ok: false, detail: "unexpected setup plan arguments" };
  }
  return { ok: true, answers };
}

function parseSetupApplyArgs(args: readonly string[]): { readonly ok: true; readonly answers: string | undefined; readonly yes: boolean } | { readonly ok: false; readonly detail: string } {
  let answers: string | undefined;
  let yes = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--answers") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, detail: "setup apply requires --answers <json-or-file>" };
      }
      answers = value;
      index += 1;
      continue;
    }
    if (arg === "--yes" || arg === "-y") {
      yes = true;
      continue;
    }
    return { ok: false, detail: "unexpected setup apply arguments" };
  }
  if (answers === undefined) {
    return { ok: false, detail: "setup apply requires --answers <json-or-file>" };
  }
  return { ok: true, answers, yes };
}

function normalizeSetupPlanCommand(answers: string | undefined, json: boolean): string {
  const parts = ["/setup plan"];
  if (answers !== undefined) {
    parts.push("--answers", answers);
  }
  if (json) {
    parts.push("--json");
  }
  return parts.join(" ");
}

function normalizeSetupApplyCommand(answers: string | undefined, yes: boolean, json: boolean): string {
  if (answers === ".omega/setup.answers.json" && yes && json) {
    return CHAT_SETUP_APPLY_COMMAND;
  }
  const parts = ["/setup apply"];
  if (answers !== undefined) {
    parts.push("--answers", answers);
  }
  if (yes) {
    parts.push("--yes");
  }
  if (json) {
    parts.push("--json");
  }
  return parts.join(" ");
}

function normalizeSetupBootstrapCommand(write: boolean, yes: boolean, json: boolean): string {
  const parts = ["/setup bootstrap"];
  if (write) {
    parts.push("--write");
  }
  if (yes) {
    parts.push("--yes");
  }
  if (json) {
    parts.push("--json");
  }
  return parts.join(" ");
}

function setupModeFromToken(token: string): ChatSetupMode | undefined {
  if (token.length === 0) return "status";
  for (const mode of CHAT_SETUP_MODE_ORDER) {
    const aliases: readonly string[] = CHAT_SETUP_MODE_ALIASES[mode];
    if (aliases.includes(token)) {
      return mode;
    }
  }
  return undefined;
}

function formatSetupArgumentError(
  error: Extract<ParsedSetupArgs, { readonly ok: false }>,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const helpQuery = error.token.replace(/^\//, "") || "setup";
  if (error.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input: error.input,
        token: error.token,
        reason: error.reason,
        ...(error.args.length > 0 ? { args: error.args } : {}),
        detail: error.detail,
        valid: CHAT_SETUP_VALID_COMMANDS,
        examples: CHAT_SETUP_EXAMPLES,
        setupReference: CHAT_SETUP_RELEASE_COMMAND_REFERENCE,
        inventory: CHAT_SETUP_RELEASE_COMMAND_REFERENCE.inventory,
        ...(workflow !== undefined ? { workflow } : {}),
        next: {
          help: `/help ${helpQuery}`,
          commandsJson: `/commands ${helpQuery} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${error.token} ${error.detail}.`,
    error.args.length > 0 ? `  Arguments: ${error.args}` : "  Arguments: none",
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    `  Valid: ${CHAT_SETUP_VALID_COMMANDS.join(" | ")}`,
    `  Try: ${CHAT_SETUP_EXAMPLES.join(" | ")}`,
    `  Search: /help ${helpQuery}`,
    ""
  ].join("\n");
}

function setupWorkflowCockpit(input: Pick<ChatSetupSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function formatSetupOutputWithWorkflow(rendered: string, json: boolean, workflow: ChatWorkflowCockpitSummary | undefined): string {
  if (workflow === undefined) {
    return rendered;
  }
  if (json) {
    try {
      const parsed = JSON.parse(rendered.trim()) as unknown;
      const enriched = addWorkflowToSetupJson(parsed, workflow);
      return `${JSON.stringify(enriched)}\n`;
    } catch {
      return rendered;
    }
  }
  return `${rendered.replace(/\s*$/, "\n")}  workflow      ${formatWorkflowCockpitSummary(workflow)}\n`;
}

function addWorkflowToSetupJson(value: unknown, workflow: ChatWorkflowCockpitSummary): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const keys = Object.keys(value);
  if (keys.length === 1) {
    const key = keys[0];
    if (key !== undefined) {
      const nested = value[key];
      if (isRecord(nested) && nested.workflow === undefined) {
        return {
          [key]: {
            ...nested,
            workflow
          }
        };
      }
    }
  }
  return value.workflow === undefined ? { ...value, workflow } : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withSetupReleaseCommandReference(next: ChatSetupNext): ChatSetupNext {
  return {
    ...next,
    commandReference: CHAT_SETUP_RELEASE_COMMAND_REFERENCE
  };
}

function withSetupReleaseBootstrap(bootstrap: ChatSetupBootstrap): ChatSetupBootstrap {
  return {
    ...bootstrap,
    commands: {
      ...bootstrap.commands,
      accept: appendSetupReleaseCommand(bootstrap.commands.accept),
      sequence: insertSetupReleaseAfterAcceptance(bootstrap.commands.sequence)
    }
  };
}

function withSetupReleaseWizardResult(result: ChatSetupWizardResult): ChatSetupWizardResult {
  return {
    ...result,
    commands: {
      ...result.commands,
      accept: appendSetupReleaseCommand(result.commands.accept),
      sequence: insertSetupReleaseAfterAcceptance(result.commands.sequence)
    }
  };
}

function appendSetupReleaseCommand(commands: readonly string[]): readonly string[] {
  if (commands.includes(CHAT_SETUP_RELEASE_COMMAND)) {
    return commands;
  }
  return [...commands, CHAT_SETUP_RELEASE_COMMAND];
}

function insertSetupReleaseAfterAcceptance(commands: readonly string[]): readonly string[] {
  if (commands.includes(CHAT_SETUP_RELEASE_COMMAND)) {
    return commands;
  }
  const result: string[] = [];
  let inserted = false;
  for (const command of commands) {
    result.push(command);
    if (command === SETUP_ACCEPTANCE_COMMAND && !inserted) {
      result.push(CHAT_SETUP_RELEASE_COMMAND);
      inserted = true;
    }
  }
  if (!inserted) {
    result.push(CHAT_SETUP_RELEASE_COMMAND);
  }
  return result;
}

function setupCredentialRef(backend: string): string | undefined {
  return chatProviderCredentialEnv(backend);
}

async function setupStoredCredentials(input: ChatSetupSlashCommandInput): Promise<ChatSetupStoredCredentialSnapshot> {
  if (input.resolveStoredCredentials === undefined) {
    return { ok: true, backends: [], vendors: [] };
  }
  return await input.resolveStoredCredentials();
}
import { CHAT_MODEL_PLACEHOLDER } from "./provider-catalog-data.js"; // appended so no line above moves
