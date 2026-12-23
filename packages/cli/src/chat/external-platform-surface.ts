import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { CHAT_COMMAND_PALETTE, chatCommandPaletteTokens } from "./command-palette.js";
import { CHAT_RETIRED_COMMANDS, formatRetiredChatCommandLine } from "./command-retirement.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { listConnectors, type ConnectorStatus } from "./connectors.js";
import { loadSavedWorkflows } from "./saved-workflows.js";
import { discoverSkillFiles } from "./skill-files.js";
import {
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND
} from "./setup-wizard.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatLocale } from "./locale.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const EXTERNAL_PLATFORM_PROTOCOL = "omega-chat-external-platform/v0";
const EXTERNAL_PLATFORM_INVENTORY_PROTOCOL = "omega-chat-external-platform-inventory/v0";
const EXTERNAL_PLATFORM_PARITY_PROTOCOL = "omega-chat-external-platform-command-parity/v0";
const EXTERNAL_PLATFORM_TERMINAL_UX_PARITY_PROTOCOL = "omega-chat-external-platform-terminal-ux-parity/v0";
const EXTERNAL_PLATFORM_NATIVE_COMMAND_PROOF_PROTOCOL = "omega-chat-external-platform-native-command-proof/v0";
const EXTERNAL_PLATFORM_NATIVE_ALIAS_PROOF_PROTOCOL = "omega-chat-external-platform-native-alias-proof/v0";
const EXTERNAL_PLATFORM_WORKFLOW_PLAN_PROTOCOL = "omega-chat-external-platform-workflow-plan/v0";
const MESSAGING_APP_SETUP_PROTOCOL = "omega-chat-messaging-app-setup/v0";
const SESSION_CONTINUATION_PROTOCOL = "omega-chat-session-continuation/v0";
const ONBOARDING_FLOW_PROTOCOL = "omega-chat-onboarding-flow/v0";
const TEAM_ONBOARDING_INVENTORY_PROTOCOL = "omega-chat-team-onboarding/v1";

export type ExternalPlatformCategory =
  | "continue-session"
  | "account"
  | "cloud-workflow"
  | "integration"
  | "terminal";

const EXTERNAL_PLATFORM_CATEGORIES: readonly ExternalPlatformCategory[] = [
  "continue-session",
  "account",
  "cloud-workflow",
  "integration",
  "terminal"
];

type ExternalPlatformArgumentMode =
  | { readonly kind: "none" }
  | { readonly kind: "optional-enum"; readonly values: readonly string[] }
  | { readonly kind: "required-freeform" }
  | { readonly kind: "freeform" };

type ExternalPlatformCapabilityStatus =
  | "local-alternative-available"
  | "external-action-required"
  | "workflow-equivalent-available";

type ExternalPlatformConnectionState =
  | "connected"
  | "disconnected"
  | "next-action";

type ExternalPlatformParityCoverageKind =
  | "native"
  | "native-alias"
  | "posture"
  | "workflow-equivalent";

type ExternalPlatformBackendBoundaryStatus =
  | "not-required"
  | "not-available";

/**
 * What typing a parity row's command does in this chat, read from the dispatch tables rather than
 * from the row's own label. `runs`: a registered chat command answers it. `guidance-only`: a registered
 * `EXTERNAL_PLATFORM_COMMANDS` card answers it with a receipt that changes nothing. `not-available`: nothing
 * registered answers it, and the chat prints that it is not available in this release.
 */
export type ExternalPlatformParityBehaviour = "runs" | "guidance-only" | "not-available";

interface ExternalPlatformBackendBoundary {
  readonly requiresHostedBackend: boolean;
  readonly status: ExternalPlatformBackendBoundaryStatus;
  readonly defaultAction: "local-terminal-receipt" | "none";
  readonly hiddenFromDefaultOutput: boolean;
}

const EXTERNAL_PLATFORM_CAPABILITY_STATUSES: readonly ExternalPlatformCapabilityStatus[] = [
  "local-alternative-available",
  "external-action-required",
  "workflow-equivalent-available"
];

const HIDDEN_EXTERNAL_PLATFORM_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "/desktop",
  "/teleport",
  "/remote-control",
  "/mobile",
  "/remote"
]);

interface ExternalPlatformCapability {
  readonly status: ExternalPlatformCapabilityStatus;
  readonly connectionState: ExternalPlatformConnectionState;
  readonly reason: string;
  readonly localAvailable: boolean;
  readonly externalActionRequired: boolean;
  readonly futureIntegration: boolean;
  readonly localAlternatives: readonly string[];
  readonly externalActions: readonly string[];
  readonly inspect: readonly string[];
  readonly operatorAction: string;
  readonly safety: {
    readonly noSideEffects: true;
    readonly noModelTurn: true;
    readonly noShell: true;
    readonly noNetwork: true;
    readonly noBrowserLaunch: true;
    readonly noSecretReads: true;
    readonly noWrites: true;
    readonly noServerStart: true;
  };
}

type ExternalPlatformLocalActionKind = "slash-command" | "composer-input" | "host-command";

interface ExternalPlatformLocalAction {
  readonly status: "available";
  readonly kind: ExternalPlatformLocalActionKind;
  readonly command: string;
  readonly template: string;
  readonly usesRequestedArgs: boolean;
  readonly argumentPolicy: "none" | "filled-template" | "inspect-requested-args";
  readonly executesInReceipt: false;
  readonly modelTurn: false;
}

type ExternalPlatformWorkflowPlanArgumentPolicy = "none" | "filled-template" | "inspect-requested-args";

interface ExternalPlatformWorkflowPlan {
  readonly protocol: typeof EXTERNAL_PLATFORM_WORKFLOW_PLAN_PROTOCOL;
  readonly status: "workflow-equivalent";
  readonly sourceCommand: string;
  readonly invokedAs: string;
  readonly category: "cloud-workflow";
  readonly requestedArgs: readonly string[];
  readonly requestedPrompt: string;
  readonly argumentPolicy: ExternalPlatformWorkflowPlanArgumentPolicy;
  readonly localCommands: readonly string[];
  readonly handoffCommands: readonly string[];
  readonly verifyCommands: readonly string[];
  readonly recoverCommands: readonly string[];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly executesCommands: false;
    readonly modelTurn: false;
    readonly runsShell: false;
    readonly network: false;
    readonly browserLaunch: false;
    readonly readsSecrets: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly noModelTurn: true;
    readonly noShell: true;
    readonly noNetwork: true;
    readonly noBrowserLaunch: true;
    readonly noSecretReads: true;
    readonly noWrites: true;
    readonly noServerStart: true;
  };
}

interface ExternalPlatformIntegrationSetup {
  readonly protocol: typeof MESSAGING_APP_SETUP_PROTOCOL;
  readonly providerKind: "messaging-app";
  readonly connectionState: "disconnected";
  readonly status: "external-action-required";
  readonly command: "/messaging-setup";
  readonly invokedAs: string;
  readonly setupStarted: false;
  readonly oauthStarted: false;
  readonly browserOpened: false;
  readonly workspaceMutation: false;
  readonly tokenRead: false;
  readonly modelTurn: false;
  readonly localPreparation: readonly string[];
  readonly externalSteps: readonly string[];
  readonly verification: readonly string[];
  readonly next: readonly string[];
}

type ExternalPlatformContinuationKind = "desktop" | "teleport" | "remote-control" | "mobile" | "remote" | "unarchive";

interface ExternalPlatformContinuationSetup {
  readonly protocol: typeof SESSION_CONTINUATION_PROTOCOL;
  readonly kind: ExternalPlatformContinuationKind;
  readonly status: "receipt-only";
  readonly command: "/desktop" | "/teleport" | "/remote-control" | "/mobile" | "/remote" | "/unarchive";
  readonly aliases: readonly string[];
  readonly currentSessionId: string;
  readonly currentProjectId: string;
  readonly workspaceRoot: string;
  readonly resumableSessionsCommand: "/sessions --json";
  readonly currentResumeCommand: string;
  readonly handoffCommand: "/handoff --json";
  readonly exportCommand: "/export --json";
  readonly copyContextCommand: "/copy-context --json";
  readonly remoteEndpoint?: string;
  readonly remoteAttachCommand?: string;
  readonly targetSessionId?: string;
  readonly targetResumeCommand?: string;
  readonly transferStarted: false;
  readonly browserOpened: false;
  readonly qrPrinted: false;
  readonly socketOpened: false;
  readonly workspaceMutation: false;
  readonly tokenRead: false;
  readonly modelTurn: false;
  readonly localPreparation: readonly string[];
  readonly externalSteps: readonly string[];
  readonly verification: readonly string[];
  readonly next: readonly string[];
}

type ExternalPlatformOnboardingKind = "first-run" | "team";

interface ExternalPlatformOnboardingStep {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly required: boolean;
}

interface ExternalPlatformOnboardingFlow {
  readonly protocol: typeof ONBOARDING_FLOW_PROTOCOL;
  readonly kind: ExternalPlatformOnboardingKind;
  readonly status: "receipt-only";
  readonly command: "/powerup" | "/team-onboarding";
  readonly hostedFlowStarted: false;
  readonly browserOpened: false;
  readonly workspaceMutation: false;
  readonly tokenRead: false;
  readonly modelTurn: false;
  readonly steps: readonly ExternalPlatformOnboardingStep[];
  readonly verification: readonly string[];
  readonly externalSteps: readonly string[];
  readonly next: readonly string[];
}

interface TeamOnboardingItem {
  readonly name: string;
  readonly command?: string;
  readonly description: string;
  readonly scope: "user" | "project" | "workspace" | "plugin";
  readonly source: string;
  readonly connectors: readonly string[];
}

interface TeamOnboardingConnector {
  readonly id: string;
  readonly label: string;
  readonly connected: boolean;
  readonly referencedBy: readonly string[];
  readonly connectCommand?: "/connect --json";
}

interface TeamOnboardingInventory {
  readonly protocol: typeof TEAM_ONBOARDING_INVENTORY_PROTOCOL;
  readonly skills: readonly TeamOnboardingItem[];
  readonly workflows: readonly TeamOnboardingItem[];
  readonly connectors: readonly TeamOnboardingConnector[];
  readonly tryFirst: string;
}

interface ExternalPlatformCommandSpec {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly legacyAliases?: readonly string[];
  readonly summary: string;
  readonly category: ExternalPlatformCategory;
  readonly argumentMode: ExternalPlatformArgumentMode;
  readonly inventoryOnly?: boolean;
  readonly requiresHostedBackend?: boolean;
  readonly hiddenByDefault?: boolean;
  readonly purpose: string;
  readonly external: readonly string[];
  readonly local: readonly string[];
  readonly next: readonly string[];
}

interface ExternalPlatformParityRowSpec {
  readonly externalCommand: string;
  readonly omegaCommand: string;
  readonly coverage: ExternalPlatformParityCoverageKind;
  readonly note: string;
}

interface ExternalPlatformParitySource {
  readonly id: "claude-code-commands" | "claude-code-sdk-slash-commands" | "codex-cli-slash-commands";
  readonly label: string;
  readonly url: string;
  readonly retrievedAt: "2026-06-22";
  readonly proves: readonly string[];
}

interface ExternalPlatformTerminalUxParityRow {
  readonly id:
    | "slash-discovery"
    | "queued-slash-commands"
    | "custom-commands"
    | "context-compaction"
    | "model-permission-controls"
    | "safe-backend-boundary";
  readonly status: "covered";
  readonly sourceIds: readonly ExternalPlatformParitySource["id"][];
  readonly omegaCommands: readonly string[];
  readonly evidence: string;
}

interface ExternalPlatformTerminalUxParity {
  readonly protocol: typeof EXTERNAL_PLATFORM_TERMINAL_UX_PARITY_PROTOCOL;
  readonly status: "covered";
  readonly rows: readonly ExternalPlatformTerminalUxParityRow[];
  readonly next: readonly string[];
}

interface ExternalPlatformNativeCommandProofRow {
  readonly externalCommand: string;
  readonly omegaCommand: string;
  readonly commandToken: string;
  readonly status: "registered" | "missing";
}

interface ExternalPlatformNativeCommandProof {
  readonly protocol: typeof EXTERNAL_PLATFORM_NATIVE_COMMAND_PROOF_PROTOCOL;
  readonly status: "covered" | "needs-action";
  readonly expected: number;
  readonly registered: number;
  readonly missing: number;
  readonly missingCommands: readonly string[];
  readonly rows: readonly ExternalPlatformNativeCommandProofRow[];
  readonly source: "CHAT_COMMAND_PALETTE";
  readonly safety: {
    readonly commandOnly: true;
    readonly noModelTurn: true;
    readonly noShell: true;
    readonly noNetwork: true;
    readonly noWrites: true;
  };
}

interface ExternalPlatformNativeAliasProofRow {
  readonly externalCommand: string;
  readonly omegaCommand: string;
  readonly proofCommand: string;
  readonly status: "registered-local-alias";
  readonly evidence: string;
}

interface ExternalPlatformNativeAliasProof {
  readonly protocol: typeof EXTERNAL_PLATFORM_NATIVE_ALIAS_PROOF_PROTOCOL;
  readonly status: "covered";
  readonly count: number;
  readonly rows: readonly ExternalPlatformNativeAliasProofRow[];
  readonly excludedCompatibilityAliases: readonly string[];
  readonly safety: {
    readonly commandOnly: true;
    readonly noModelTurn: true;
    readonly noShell: true;
    readonly noNetwork: true;
    readonly noWrites: true;
    readonly hostedBackendHidden: true;
  };
}

interface ExternalPlatformWorkflowPlanSpec {
  readonly localCommands: readonly string[];
  readonly handoffCommands?: readonly string[];
  readonly verifyCommands: readonly string[];
  readonly recoverCommands: readonly string[];
  readonly next?: readonly string[];
}

export interface ExternalPlatformCommandReference {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly category: ExternalPlatformCategory;
  readonly usage: string;
  readonly acceptsArgs: true;
  readonly inventoryOnly: boolean;
}

export interface ExternalPlatformSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  readonly getLocale?: () => ChatLocale | string | undefined;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** Starts the local cited-research lane and writes its brief to the workspace when it settles. */
  readonly startDeepResearchTask?: (question: string, json: boolean) => Promise<void>;
}

export type ChatExternalPlatformSlashCommands<Ctx> = readonly ChatSlashCommand<Ctx>[];

export interface ExternalPlatformReceipt {
  readonly protocol: typeof EXTERNAL_PLATFORM_PROTOCOL;
  readonly mode: "local-terminal-receipt-only";
  readonly generatedAt: string;
  readonly command: string;
  readonly invokedAs: string;
  readonly aliases: readonly string[];
  readonly category: ExternalPlatformCategory;
  readonly status: "guidance-only";
  readonly purpose: string;
  readonly requestedArgs: readonly string[];
  readonly session: {
    readonly id: string;
    readonly project: string;
    readonly workspace: string;
  };
  readonly runtime: {
    readonly model: string;
    readonly provider: string;
  };
  readonly boundary: {
    readonly modelTurn: false;
    readonly runsShell: false;
    readonly network: false;
    readonly browserLaunch: false;
    readonly readsSecrets: false;
    readonly writes: false;
    readonly startsServer: false;
  };
  readonly capability: ExternalPlatformCapability;
  readonly localAction: ExternalPlatformLocalAction;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly workflowPlan?: ExternalPlatformWorkflowPlan;
  readonly integrationSetup?: ExternalPlatformIntegrationSetup;
  readonly continuationSetup?: ExternalPlatformContinuationSetup;
  readonly onboardingFlow?: ExternalPlatformOnboardingFlow;
  readonly teamOnboarding?: TeamOnboardingInventory;
  readonly commands: {
    readonly local: readonly string[];
    readonly external: readonly string[];
  };
  readonly next: readonly string[];
}

export interface ExternalPlatformInventoryReceipt {
  readonly protocol: typeof EXTERNAL_PLATFORM_INVENTORY_PROTOCOL;
  readonly mode: "local-terminal-receipt-only";
  readonly generatedAt: string;
  readonly status: "complete" | "filtered";
  readonly summary: {
    readonly commands: number;
    readonly visible: number;
    readonly aliases: number;
    readonly compatibilityOnlyHidden: number;
    readonly categories: readonly ExternalPlatformInventoryBucket<ExternalPlatformCategory>[];
    readonly capabilities: readonly ExternalPlatformInventoryBucket<ExternalPlatformCapabilityStatus>[];
  };
  readonly filters: {
    readonly query?: string;
    readonly category?: ExternalPlatformCategory;
    readonly capabilityStatus?: ExternalPlatformCapabilityStatus;
    readonly includeCompatibility?: true;
  };
  readonly commands: readonly ExternalPlatformInventoryCommand[];
  readonly parityCoverage: ExternalPlatformParityCoverage;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly safety: ExternalPlatformCapability["safety"] & {
    readonly readsSecrets: false;
    readonly writes: false;
    readonly startsServer: false;
  };
  readonly next: readonly string[];
}

export interface ExternalPlatformParityCoverage {
  readonly protocol: typeof EXTERNAL_PLATFORM_PARITY_PROTOCOL;
  readonly mode: "local-terminal-receipt-only";
  readonly source: {
    readonly id: "claude-code-commands";
    readonly label: "Claude Code Commands";
    readonly url: "https://code.claude.com/docs/en/commands";
    readonly retrievedAt: "2026-06-21";
  };
  readonly sources: readonly ExternalPlatformParitySource[];
  readonly terminalUxParity: ExternalPlatformTerminalUxParity;
  readonly nativeCommandProof: ExternalPlatformNativeCommandProof;
  readonly nativeAliasProof: ExternalPlatformNativeAliasProof;
  readonly status: "complete" | "partial" | "filtered";
  readonly total: number;
  readonly visible: number;
  /** Rows labelled `native` or `native-alias` whose command runs in this chat. */
  readonly covered: number;
  /** Rows whose command does not run here: `total` less `covered` and `workflowEquivalent`. */
  readonly missing: number;
  /** `workflow-equivalent` rows whose command runs here, counted apart from `covered`: Omega does the job another way. */
  readonly workflowEquivalent: number; /** Each of those rows, and the Omega command that serves it. */ readonly equivalents: readonly ExternalPlatformParityEquivalent[];
  /** The rule `covered` follows, in words. */
  readonly coverageRule: string;
  /** Every row by what its command does here: runs, prints guidance only, or is not available in this release. */
  readonly behaviourCounts: Record<ExternalPlatformParityBehaviour, number>;
  readonly compatibilityOnlyHidden: number;
  readonly counts: Record<ExternalPlatformParityCoverageKind, number>;
  readonly visibleCounts: Record<ExternalPlatformParityCoverageKind, number>;
  readonly filters: ExternalPlatformParityCoverageFilters;
  readonly rows: readonly ExternalPlatformParityRow[];
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly safety: {
    readonly noRuntimeFetch: true;
    readonly noModelTurn: true;
    readonly noShell: true;
    readonly noNetwork: true;
    readonly noWrites: true;
  };
}

export interface ExternalPlatformParityCoverageFilters {
  readonly query?: string;
  readonly coverage?: ExternalPlatformParityCoverageKind;
  readonly includeCompatibility?: true;
}

export interface ExternalPlatformParityRow {
  readonly externalCommand: string;
  readonly omegaCommand: string;
  readonly coverage: ExternalPlatformParityCoverageKind;
  readonly note: string;
  readonly backend: ExternalPlatformBackendBoundary;
  /** What typing `externalCommand` does in this chat, read from the dispatch tables. */
  readonly behaviour: ExternalPlatformParityBehaviour;
}

export interface ExternalPlatformInventoryBucket<T extends string = string> {
  readonly id: T;
  readonly count: number;
}

export interface ExternalPlatformInventoryCommand {
  readonly command: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly category: ExternalPlatformCategory;
  readonly inventoryOnly: boolean;
  readonly requiresHostedBackend: boolean;
  readonly hiddenByDefault: boolean;
  readonly backend: ExternalPlatformBackendBoundary;
  readonly usage: string;
  readonly argumentMode: string;
  readonly capability: Pick<
    ExternalPlatformCapability,
    "status" | "connectionState" | "reason" | "localAlternatives" | "externalActions" | "inspect" | "operatorAction"
  >;
  readonly localAction: ExternalPlatformLocalAction;
  readonly workflowPlan?: ExternalPlatformWorkflowPlan;
}

const EXTERNAL_PLATFORM_PARITY_SOURCES: readonly ExternalPlatformParitySource[] = [
  {
    id: "claude-code-commands",
    label: "Claude Code Commands",
    url: "https://code.claude.com/docs/en/commands",
    retrievedAt: "2026-06-22",
    proves: ["slash command discovery", "model controls", "permission controls", "context controls", "workflow commands"]
  },
  {
    id: "claude-code-sdk-slash-commands",
    label: "Claude Code SDK Slash Commands",
    url: "https://code.claude.com/docs/en/agent-sdk/slash-commands",
    retrievedAt: "2026-06-22",
    proves: ["custom command directories", "slash_commands listing", "dynamic arguments", "file references", "bash hooks"]
  },
  {
    id: "codex-cli-slash-commands",
    label: "Codex CLI Slash Commands",
    url: "https://developers.openai.com/codex/cli/slash-commands",
    retrievedAt: "2026-06-22",
    proves: ["keyboard-first slash popup", "queued slash commands while a task runs", "compact transcript controls"]
  }
];

const EXTERNAL_PLATFORM_TERMINAL_UX_PARITY: ExternalPlatformTerminalUxParity = {
  protocol: EXTERNAL_PLATFORM_TERMINAL_UX_PARITY_PROTOCOL,
  status: "covered",
  rows: [
    {
      id: "slash-discovery",
      status: "covered",
      sourceIds: ["claude-code-commands", "codex-cli-slash-commands"],
      omegaCommands: ["/help", "/commands --json", "/quickstart", "/home"],
      evidence: "Chat exposes searchable command help, command inventory, quickstart, and home/action launch surfaces."
    },
    {
      id: "queued-slash-commands",
      status: "covered",
      sourceIds: ["codex-cli-slash-commands"],
      omegaCommands: ["/queue --json", "/activity --json", "/actions --json"],
      evidence: "Active-turn queue and activity receipts make pending commands visible while work is running."
    },
    {
      id: "custom-commands",
      status: "covered",
      sourceIds: ["claude-code-sdk-slash-commands"],
      omegaCommands: ["/commands --json", "/import claude --json", "/import codex --json"],
      evidence: "Command inventory and import receipts surface project command packs without executing them from parity output."
    },
    {
      id: "context-compaction",
      status: "covered",
      sourceIds: ["claude-code-commands", "codex-cli-slash-commands"],
      omegaCommands: ["/compact", "/clear", "/rewind [turns]", "/context --json"],
      evidence: "Context size, compaction, clearing, and rewind controls are first-class terminal commands."
    },
    {
      id: "model-permission-controls",
      status: "covered",
      sourceIds: ["claude-code-commands", "codex-cli-slash-commands"],
      omegaCommands: ["/model [name]", "/models --json", "/permissions --json", "/sandbox --json", "/approve <command-prefix>"],
      evidence: "Model selection and permission posture have explicit receipts plus approval and sandbox commands."
    },
    {
      id: "safe-backend-boundary",
      status: "covered",
      sourceIds: ["claude-code-commands"],
      omegaCommands: ["/platforms --json", "/platforms --include-compat --json", "/copy-context --json", "/handoff --json"],
      evidence: "Hosted/cloud-only commands remain hidden by default and degrade to local receipts or handoff guidance."
    }
  ],
  next: ["/platforms --parity --json", "/commands --json", "/queue --json", "/permissions --json", "/compact"]
};

const DEEP_RESEARCH_COMMAND: ExternalPlatformCommandSpec = {
  name: "/deep-research",
  summary: "run a cited local research brief in the background - /deep-research <question>",
  category: "cloud-workflow",
  argumentMode: { kind: "freeform" },
  purpose: "Start Omega's local researcher lane and save a cited Markdown brief under research/.",
  external: [],
  local: ["/deep-research <question>", "/tasks --json", "/task <id> --json"],
  next: ["/tasks --json", "/task <id> --json"]
};

const EXTERNAL_PLATFORM_COMMANDS: readonly ExternalPlatformCommandSpec[] = [
  {
    name: "/desktop",
    aliases: ["/app"],
    summary: "receipt-only desktop continuation/export guidance",
    category: "continue-session",
    argumentMode: { kind: "none" },
    purpose: "Explain how to continue or package this local terminal session for a desktop app workflow.",
    external: ["open the desktop app manually", "use your provider's desktop continuation flow, if it offers one"],
    local: ["/export --json", "/handoff --json", "/sessions --json"],
    next: ["/export --json", "/handoff --json", "/sessions --json"]
  },
  {
    name: "/teleport",
    aliases: ["/tp"],
    summary: "receipt-only hosted web-to-terminal continuation guidance",
    category: "continue-session",
    argumentMode: { kind: "none" },
    purpose: "Show safe local alternatives to importing a hosted web session into this terminal.",
    external: ["use the hosted provider's teleport/import flow if configured"],
    local: ["/resume <session> --json", "/sessions --json", "/handoff --json"],
    next: ["/sessions --json", "/resume <session> --json", "/handoff --json"]
  },
  {
    name: "/remote-control",
    aliases: ["/rc"],
    summary: "receipt-only remote-control setup guidance; no hosted control plane is opened",
    category: "continue-session",
    argumentMode: { kind: "none" },
    purpose: "Expose remote-control readiness without opening a hosted control plane from chat.",
    external: ["use your provider's remote-control feature, if it offers one"],
    local: ["/realtime --json", "/realtime attach <sessionId> --server <url> --json", "/tasks --json"],
    next: ["/realtime --json", "/tasks --json", "/handoff --json"]
  },
  {
    name: "/mobile",
    aliases: ["/ios", "/android"],
    summary: "receipt-only mobile continuation/export guidance",
    category: "continue-session",
    argumentMode: { kind: "none" },
    purpose: "Show mobile handoff options without printing QR codes or opening browsers from chat.",
    external: ["open the mobile app manually", "scan the vendor-provided QR code outside this chat"],
    local: ["/export --json", "/copy-context --json", "/handoff --json"],
    next: ["/copy-context --json", "/export --json", "/handoff --json"]
  },
  {
    name: "/remote",
    summary: "receipt-only remote app-server handoff guidance - /remote <endpoint>",
    category: "continue-session",
    argumentMode: { kind: "freeform" },
    purpose: "Map remote app-server connection intent to Omega's explicit realtime and handoff surfaces without opening sockets from chat.",
    external: ["connect to a remote app server from process startup or the provider host CLI"],
    local: ["/realtime --json", "/remote-control --json", "/handoff --json", "/sessions --json"],
    next: ["/realtime --json", "/remote-control --json", "/handoff --json"]
  },
  {
    name: "/unarchive",
    summary: "archived-session restore receipt - /unarchive <session>",
    category: "continue-session",
    argumentMode: { kind: "freeform" },
    purpose: "Show local session discovery and resume routes without mutating archived session state from this receipt.",
    external: ["restore archived sessions through the host CLI when supported"],
    local: ["/sessions --json", "/resume <session> --json", "/fork --json"],
    next: ["/sessions --json", "/resume <session> --json"]
  },
  {
    name: "/web-setup",
    summary: "external hosted web setup guidance; no OAuth or browser launch from chat",
    category: "integration",
    argumentMode: { kind: "none" },
    inventoryOnly: true,
    hiddenByDefault: true,
    purpose: "Point to safe setup checks for hosted web integrations without OAuth or browser side effects.",
    external: ["connect the hosted web account outside this chat", "verify GitHub/OAuth access in the provider UI"],
    local: ["/login --json", "/apps --json", "/plugins --json", "/doctor --json"],
    next: ["/login --json", "/apps --json", "/plugins --json", "/doctor --json"]
  },
  {
    name: "/remote-env",
    summary: "external cloud-agent environment guidance; not available without a hosted backend",
    category: "integration",
    argumentMode: { kind: "none" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Expose cloud-agent environment setup as explicit external configuration while preserving local provider checks.",
    external: ["choose the hosted/cloud-agent environment in the provider UI"],
    local: ["/models --json", "/setup questions --json", "/setup plan --json", "/setup verify --json", "/doctor --json"],
    next: ["/models --json", "/setup plan --json", "/setup verify --json"]
  },
  {
    name: "/setup-bedrock",
    summary: "Bedrock chat setup posture: use the SDK route with static AWS auth",
    category: "integration",
    argumentMode: { kind: "none" },
    purpose: "Explain that chat supports Amazon Bedrock through --backend bedrock --model <id>, signed with static AWS keys (from the environment or a profile) or AWS_BEARER_TOKEN_BEDROCK, in the region AWS_REGION, AWS_DEFAULT_REGION or the profile names. This command reads and changes no credentials.",
    external: ["configure static AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY (and optional AWS_SESSION_TOKEN), or a static-key AWS profile, outside chat", "or set AWS_BEARER_TOKEN_BEDROCK outside chat", "set AWS_REGION (or the profile's region), then run omega chat --backend bedrock --model <model id>"],
    local: ["/models --json", "/setup questions --json", "/setup verify --json", "/doctor --json"],
    next: ["/models --json", "/setup verify --json", "/doctor --json"]
  },
  {
    name: "/setup-vertex",
    summary: "Google Vertex AI setup posture",
    category: "integration",
    argumentMode: { kind: "none" },
    purpose: "Point Vertex setup to explicit provider configuration without reading cloud credentials from chat.",
    external: ["configure Vertex project, region, credentials, and model pins outside this chat"],
    local: ["/models --json", "/setup questions --json", "/setup plan --json", "/setup verify --json", "/doctor --json"],
    next: ["/models --json", "/setup questions --json", "/setup verify --json"]
  },
  {
    name: "/install-github-app",
    summary: "GitHub app setup posture",
    category: "integration",
    argumentMode: { kind: "none" },
    inventoryOnly: true,
    hiddenByDefault: true,
    purpose: "Explain GitHub app setup boundaries and local PR-review alternatives.",
    external: ["install the provider GitHub app from the browser", "confirm repository access in GitHub"],
    local: ["/pr-comments --json", "/review", "/code-review", "/security-review"],
    next: ["/pr-comments --json", "/review", "/code-review"]
  },
  {
    name: "/messaging-setup",
    legacyAliases: ["/install-slack-app"],
    summary: "manual messaging handoff and external provider setup; no app install from chat",
    category: "integration",
    argumentMode: { kind: "none" },
    inventoryOnly: true,
    hiddenByDefault: true,
    purpose: "Explain messaging app setup boundaries without OAuth, browser launch, delivery, or workspace mutation from chat.",
    external: ["install or approve the chosen messaging app from the provider setup flow outside this terminal"],
    local: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"],
    next: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
  },
  {
    name: "/usage-credits",
    aliases: ["/extra-usage"],
    summary: "usage-credit and billing posture",
    category: "account",
    argumentMode: { kind: "none" },
    purpose: "Show local usage inspection and make billing changes explicit outside chat.",
    external: ["open provider billing/usage-credit settings manually"],
    local: ["/usage --json", "/models --json", "/doctor --json"],
    next: ["/usage --json", "/models --json"]
  },
  {
    name: "/reload-plugins",
    summary: "plugin reload posture - /reload-plugins [--force]",
    category: "integration",
    argumentMode: { kind: "optional-enum", values: ["--force"] },
    purpose: "Show plugin reload posture without mutating active tools or invalidating prompt context from chat.",
    external: ["reload provider plugins from the host CLI when supported"],
    local: ["/plugins --json", "/commands --json", "/capabilities --json"],
    next: ["/plugins --json", "/commands --json"]
  },
  {
    name: "/reload-skills",
    summary: "skill reload posture",
    category: "integration",
    argumentMode: { kind: "none" },
    purpose: "Show skill reload posture without scanning or mutating skill directories from chat.",
    external: ["reload provider skills from the host CLI when supported"],
    local: ["/skills --json", "/commands --json", "/capabilities --json"],
    next: ["/skills --json", "/commands --json"]
  },
  {
    name: "/upgrade",
    summary: "account upgrade posture",
    category: "account",
    argumentMode: { kind: "none" },
    purpose: "Make plan upgrades an explicit external account action.",
    external: ["open provider account upgrade settings manually"],
    local: ["/usage --json", "/models --json", "/login --json"],
    next: ["/usage --json", "/models --json"]
  },
  {
    name: "/privacy-settings",
    summary: "privacy settings posture",
    category: "account",
    argumentMode: { kind: "none" },
    purpose: "Point to privacy/account controls without reading account state or secrets.",
    external: ["open provider privacy settings manually"],
    local: ["/permissions --json", "/config --json", "/doctor --json"],
    next: ["/permissions --json", "/config --json"]
  },
  {
    name: "/claude-api",
    summary: "provider API reference posture",
    category: "integration",
    argumentMode: { kind: "none" },
    purpose: "Map provider API-reference helper commands to local model, MCP, resource, and prompt inspection without fetching external docs from chat.",
    external: ["open the provider API reference manually", "install or enable provider-specific API helper skills outside this chat"],
    local: ["/models --json", "/mcp --json", "/resources --json", "/prompts --json", "/skills --json"],
    next: ["/models --json", "/resources --json", "/prompts --json"]
  },
  {
    name: "/experimental",
    summary: "experimental feature posture - /experimental [feature]",
    category: "terminal",
    argumentMode: { kind: "freeform" },
    purpose: "Expose experimental-feature intent as inspectable local posture instead of mutating hidden flags.",
    external: ["enable experimental host features from trusted config or the provider UI"],
    local: ["/config --json", "/settings --json", "/components --json", "/framework --json"],
    next: ["/config --json", "/settings --json", "/components --json"]
  },
  {
    name: "/enable",
    summary: "feature-flag enable posture - /enable <feature>",
    category: "terminal",
    argumentMode: { kind: "required-freeform" },
    purpose: "Record feature-enable intent as inspectable config posture instead of mutating hidden feature flags mid-session.",
    external: ["enable host feature flags through trusted config or process startup"],
    local: ["/config --json", "/settings --json", "/components --json", "/framework --json"],
    next: ["/config --json", "/settings --json", "/components --json"]
  },
  {
    name: "/disable",
    summary: "feature-flag disable posture - /disable <feature>",
    category: "terminal",
    argumentMode: { kind: "required-freeform" },
    purpose: "Record feature-disable intent as inspectable config posture instead of mutating hidden feature flags mid-session.",
    external: ["disable host feature flags through trusted config or process startup"],
    local: ["/config --json", "/settings --json", "/components --json", "/framework --json"],
    next: ["/config --json", "/settings --json", "/components --json"]
  },
  {
    name: "/profile",
    summary: "configuration profile posture - /profile <name>",
    category: "terminal",
    argumentMode: { kind: "required-freeform" },
    purpose: "Map profile switching intent to explicit config inspection and handoff instead of silently changing this running chat.",
    external: ["start a new host CLI session with the requested profile"],
    local: ["/config --json", "/settings --json", "/handoff --json"],
    next: ["/config --json", "/settings --json", "/handoff --json"]
  },
  {
    name: "/voice",
    summary: "voice input setup - /voice [hold|tap|off]",
    category: "terminal",
    argumentMode: { kind: "optional-enum", values: ["hold", "tap", "off"] },
    purpose: "Record voice-mode intent and point terminal users to OS dictation; the web composer records when a speech provider is configured.",
    external: ["use system dictation in the terminal, or open omega web with OMEGA_SPEECH_BASE_URL for its microphone button"],
    local: ["/terminal-setup --json", "/keymap --json", "/statusline --json"],
    next: ["/terminal-setup --json", "/keymap --json", "/statusline --json"]
  },
  {
    name: "/keybindings",
    summary: "keyboard shortcut setup posture",
    category: "terminal",
    argumentMode: { kind: "none" },
    purpose: "Show terminal keybinding setup routes without editing local keybinding files.",
    external: ["open the host editor keybindings file manually"],
    local: ["/terminal-setup --json", "/keymap --json", "/vim --json"],
    next: ["/terminal-setup --json", "/keymap --json", "/vim --json"]
  },
  {
    name: "/mention",
    summary: "native file mention command - /mention <path>",
    category: "terminal",
    argumentMode: { kind: "required-freeform" },
    inventoryOnly: true,
    purpose: "Track explicit mention-command parity while Omega handles /mention as a native read-only context pin.",
    external: ["use your host's mention picker, if it has one"],
    local: ["/mention <path>", "@<path>", "/add <path>", "/read-only <path>", "/context --json"],
    next: ["/mention <path>", "/context --json", "/add <path>", "/read-only <path>"]
  },
  {
    name: "/image",
    summary: "image attachment posture - /image <path>",
    category: "terminal",
    argumentMode: { kind: "required-freeform" },
    purpose: "Guide users to inline @<path> mentions or Ctrl+V clipboard image paste instead of a retired /image command.",
    external: ["paste images from the clipboard with Ctrl+V or mention @<path> in chat"],
    local: ["@<path>", "/context --json", "/handoff --json"],
    next: ["@<path>", "/context --json", "/handoff --json"]
  },
  {
    name: "/chrome",
    summary: "browser integration posture",
    category: "integration",
    argumentMode: { kind: "none" },
    purpose: "Show browser-integration setup boundaries without launching or configuring Chrome from chat.",
    external: ["configure browser integration from the host app or extension settings"],
    local: ["/apps --json", "/plugins --json", "/doctor --json"],
    next: ["/apps --json", "/plugins --json", "/doctor --json"]
  },
  {
    name: "/plugin",
    summary: "singular plugin-management posture - /plugin [subcommand]",
    category: "integration",
    argumentMode: { kind: "freeform" },
    purpose: "Map singular plugin management vocabulary to Omega's plugin posture surface.",
    external: ["install, enable, or disable provider plugins from the host CLI/UI"],
    local: ["/plugins --json", "/reload-plugins --json", "/commands --json"],
    next: ["/plugins --json", "/reload-plugins --json"]
  },
  {
    name: "/tui",
    summary: "terminal renderer posture - /tui [default|fullscreen]",
    category: "terminal",
    argumentMode: { kind: "optional-enum", values: ["default", "fullscreen"] },
    purpose: "Expose terminal-renderer intent without relaunching this chat or changing terminal mode.",
    external: ["choose fullscreen/alternate-screen rendering in the host terminal when supported"],
    local: ["/terminal-setup --json", "/theme auto|plain|color", "/statusline on|off"],
    next: ["/terminal-setup --json", "/theme auto", "/statusline --json"]
  },
  {
    name: "/fewer-permission-prompts",
    summary: "permission-prompt tuning posture",
    category: "terminal",
    argumentMode: { kind: "none" },
    purpose: "Map permission-prompt reduction requests to Omega's explicit approval and sandbox controls without weakening active safety rules.",
    external: ["adjust host permission-prompt settings only from trusted config when supported"],
    local: ["/permissions --json", "/approve <command-prefix>", "/sandbox-add-read-dir <path>", "/config --json"],
    next: ["/permissions --json", "/approve <command-prefix>", "/config --json"]
  },
  {
    name: "/yolo",
    summary: "dangerous bypass posture",
    category: "terminal",
    argumentMode: { kind: "none" },
    purpose: "Expose the dangerous bypass request as a safety receipt instead of weakening Omega's active approval and sandbox rules.",
    external: ["only use dangerous bypass flags in an externally hardened throwaway environment"],
    local: ["/permissions --json", "/approve <command-prefix>", "/sandbox-add-read-dir <path>", "/config --json"],
    next: ["/permissions --json", "/approve <command-prefix>", "/config --json"]
  },
  {
    name: "/color",
    summary: "prompt color posture - /color [color|default]",
    category: "terminal",
    argumentMode: { kind: "optional-enum", values: ["default", "red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"] },
    purpose: "Map prompt-color intent to Omega's terminal theme controls.",
    external: ["set the prompt color in your terminal's settings, if it has one"],
    local: ["/theme auto|plain|color", "/terminal-setup --json"],
    next: ["/theme color", "/terminal-setup --json"]
  },
  {
    name: "/focus",
    summary: "focus-view posture",
    category: "terminal",
    argumentMode: { kind: "none" },
    purpose: "Show compact/focused-view alternatives without changing renderer mode from chat.",
    external: ["use your terminal's fullscreen or focus view, if it has one"],
    local: ["/statusline on", "/compact --dry-run --json", "/context --json"],
    next: ["/statusline on", "/context --json"]
  },
  {
    name: "/scroll-speed",
    summary: "fullscreen scroll-speed posture",
    category: "terminal",
    argumentMode: { kind: "none" },
    purpose: "Keep mouse-wheel tuning in the host terminal rather than mutating UI settings from chat.",
    external: ["adjust fullscreen scroll speed from the host renderer settings"],
    local: ["/terminal-setup --json", "/keybindings --json"],
    next: ["/terminal-setup --json"]
  },
  {
    name: "/heapdump",
    summary: "runtime heap diagnostic posture",
    category: "terminal",
    argumentMode: { kind: "none" },
    purpose: "Point heap/memory diagnostics to local health and usage receipts without dumping process memory or secrets.",
    external: ["capture host runtime heap dumps outside chat only when explicitly debugging the CLI process"],
    local: ["/doctor --json", "/debug --json", "/usage --json", "/health --json"],
    next: ["/doctor --json", "/debug --json", "/usage --json"]
  },
  {
    name: "/advisor",
    summary: "advisor model posture - /advisor [model|off]",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Map second-model advisor intent to Omega's model/team inspection surfaces.",
    external: ["enable a hosted advisor/second-model tool when configured"],
    local: ["/models --json", "/agents --json", "/effort high", "/plan <goal>"],
    next: ["/models --json", "/agents --json", "/effort high"]
  },
  {
    name: "/powerup",
    summary: "first-run powerup onboarding receipt",
    category: "terminal",
    argumentMode: { kind: "none" },
    purpose: "Map hosted powerup/onboarding helpers to Omega's local first-run release path.",
    external: ["use your provider's account onboarding outside this terminal, if it offers one"],
    local: [
      "/quickstart --json",
      "/instructions --json",
      "/onboarding --json",
      "/setup questions --json",
      CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
      CHAT_SETUP_APPLY_COMMAND,
      CHAT_SETUP_CHECK_COMMAND,
      CHAT_SETUP_VERIFY_COMMAND,
      "/terminal-setup --json",
      "/readiness --json"
    ],
    next: [
      "/quickstart --json",
      "/instructions --json",
      "/onboarding --json",
      "/setup next --json",
      "/setup verify --json",
      "/terminal-setup --json",
      "/readiness --json"
    ]
  },
  {
    name: "/insights",
    summary: "session insights posture",
    category: "cloud-workflow",
    argumentMode: { kind: "none" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Map hosted insight dashboards to deterministic local continuation, memory, and health receipts.",
    external: ["open your provider's insights dashboard, if it offers one"],
    local: ["/handoff --json", "/memory --json", "/health --json", "/sessions --json"],
    next: ["/handoff --json", "/memory --json", "/health --json"]
  },
  {
    name: "/radio",
    summary: "broadcast/status-radio posture",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Represent broadcast or status-radio prompts as explicit local handoff or feedback artifacts.",
    external: ["post broadcast/status updates from the hosted app or team channel manually"],
    local: ["/handoff --json", "/feedback <note>", "/copy-context --json"],
    next: ["/handoff --json", "/feedback <note>", "/copy-context --json"]
  },
  {
    name: "/loop",
    aliases: ["/proactive"],
    summary: "loop/routine posture - /loop [interval] [prompt]",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Map repeated autonomous prompts to explicit Omega goals, schedules, and background lanes.",
    external: ["configure hosted loops/routines outside this chat"],
    local: ["/goal <condition>", "/schedule [description] --json", "/background researcher <task>", "/tasks --json"],
    next: ["/goal <condition>", "/schedule [description] --json", "/tasks --json"]
  },
  {
    name: "/batch",
    summary: "large-change batch workflow posture - /batch <instruction>",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Map large-change batch orchestration to Omega's local team lanes and release gates.",
    external: ["use hosted batch/cloud workflow orchestration when configured"],
    local: ["/agents --json", "/society --json", "/background coder <task>", "/tasks --json", "/cancel-task <id>", "/merge-task <id>"],
    next: ["/agents --json", "/society --json", "/background coder <task>"]
  },
  {
    name: "/cloud",
    summary: "cloud task posture - /cloud <task>",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Map cloud-task launch intent to local background lanes and release proof without starting hosted work from chat.",
    external: ["launch hosted cloud tasks from the provider CLI or web dashboard when configured"],
    local: ["/background coder <task>", "/background researcher <task>", "/tasks --json", "/release run --json"],
    next: ["/agents --json", "/background coder <task>", "/tasks --json"]
  },
  {
    name: "/run-skill-generator",
    summary: "skill generator posture - /run-skill-generator <goal>",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Map hosted skill-generation workflows to local skill inventory, planning, and review without writing new skills from this receipt.",
    external: ["run hosted skill generation or author a skill outside chat, then inspect it here"],
    local: ["/skills --json", "/plan <skill goal>", "/review", "/commands --category capabilities --json"],
    next: ["/skills --json", "/plan <skill goal>", "/review"]
  },
  {
    // The hosted routine is `/routines`; `/schedule` is the chat's own local scheduler.
    name: "/routines",
    summary: "hosted routine posture - /routines [description]",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Represent hosted routines as explicit external work; the local /schedule command runs here.",
    external: ["configure hosted routines outside this chat"],
    local: ["/schedule every <interval> <prompt>", "/schedule list", "/tasks --json"],
    next: ["/schedule every <interval> <prompt>", "/tasks --json"]
  },
  {
    name: "/ultraplan",
    summary: "cloud planning posture - /ultraplan <prompt>",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Route cloud planning intent to Omega's local plan and architect workflows.",
    external: ["draft in hosted planning UI when configured"],
    local: ["/plan <goal>", "/architect <problem>", "/workflow context-diff --json"],
    next: ["/plan <goal>", "/architect <problem>"]
  },
  {
    name: "/autofix-pr",
    summary: "cloud PR autofix posture - /autofix-pr [prompt]",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Map hosted PR autofix intent to local PR inspection and review workflows.",
    external: ["start hosted PR autofix from provider UI when configured"],
    local: ["/pr-comments --json", "/code-review", "/review", "/test", "/lint"],
    next: ["/pr-comments --json", "/code-review", "/test"]
  },
  {
    name: "/ultrareview",
    summary: "cloud code-review posture - /ultrareview [PR]",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    requiresHostedBackend: true,
    purpose: "Map hosted deep review intent to local review commands and explicit cloud-review setup.",
    external: ["run a hosted review from your provider's UI, if it offers one"],
    local: ["/code-review", "/review", "/security-review", "/pr-comments --json", "/usage-credits --json"],
    next: ["/code-review", "/pr-comments --json", "/usage-credits --json"]
  },
  {
    name: "/verify",
    summary: "native verification plan - /verify <target>",
    category: "cloud-workflow",
    argumentMode: { kind: "freeform" },
    inventoryOnly: true,
    purpose: "Route verification requests to Omega's explicit setup, test, lint, and release proof receipts.",
    external: ["run hosted verification workflow when configured"],
    local: ["/verify <target> --json", "/setup verify --json", "/test", "/lint", "/release --json", "/release run --json"],
    next: ["/verify <target> --json", "/setup verify --json", "/release --json"]
  },
  {
    name: "/passes",
    summary: "account pass/credit posture",
    category: "account",
    argumentMode: { kind: "none" },
    purpose: "Make pass, credit, or subscription actions explicit account work outside chat.",
    external: ["manage account passes, credits, or subscription entitlements in the provider UI"],
    local: ["/usage --json", "/models --json", "/login --json"],
    next: ["/usage --json", "/models --json"]
  },
  {
    name: "/stickers",
    summary: "account extras posture",
    category: "account",
    argumentMode: { kind: "none" },
    purpose: "Treat provider extras and promotional account features as external account actions.",
    external: ["manage provider extras or promotional features outside terminal chat"],
    local: ["/usage --json", "/login --json", "/settings --json"],
    next: ["/usage --json", "/settings --json"]
  },
  {
    name: "/team-onboarding",
    summary: "team onboarding guide receipt",
    category: "cloud-workflow",
    argumentMode: { kind: "none" },
    purpose: "Point teammates at Omega's deterministic setup and release handoff artifacts.",
    external: ["share your provider's team onboarding, if it offers one"],
    local: ["/setup questions --json", "/setup next --json", "/components --json", "/handoff --json"],
    next: ["/setup questions --json", "/components --json", "/handoff --json"]
  }
];

const DEFAULT_CLOUD_WORKFLOW_HANDOFF_COMMANDS = [
  "/handoff --json",
  "/copy-context --json",
  "/sessions --json"
] as const;

const EXTERNAL_PLATFORM_WORKFLOW_PLAN_SPECS: Readonly<Record<string, ExternalPlatformWorkflowPlanSpec>> = {
  "/advisor": {
    localCommands: ["/models --json", "/agents --json", "/effort high", "/plan <goal>"],
    verifyCommands: ["/models --json", "/agents --json", "/status --json"],
    recoverCommands: ["/effort medium", "/models --json", "/handoff --json"]
  },
  "/insights": {
    localCommands: ["/handoff --json", "/memory --json", "/health --json", "/sessions --json"],
    verifyCommands: ["/health --json", "/sessions --json", "/status --json"],
    recoverCommands: ["/handoff --json", "/sessions --json"]
  },
  "/radio": {
    localCommands: ["/handoff --json", "/feedback <note>", "/copy-context --json"],
    verifyCommands: ["/handoff --json", "/copy-context --json"],
    recoverCommands: ["/handoff --json", "/feedback <note>"]
  },
  "/loop": {
    localCommands: ["/goal <condition>", "/schedule <description> --json", "/background researcher <task>", "/tasks --json"],
    verifyCommands: ["/tasks --json", "/schedule --json", "/status --json"],
    recoverCommands: ["/tasks --json", "/cancel-task <id>", "/goal clear"],
    next: ["/goal <condition>", "/schedule <description> --json", "/tasks --json"]
  },
  "/batch": {
    localCommands: ["/agents --json", "/society --json", "/background coder <task>", "/tasks --json", "/merge-task <id>"],
    verifyCommands: ["/tasks --json", "/diff --json", "/test", "/lint"],
    recoverCommands: ["/tasks --json", "/cancel-task <id>", "/handoff --json"],
    next: ["/agents --json", "/background coder <task>", "/tasks --json"]
  },
  "/cloud": {
    localCommands: ["/agents --json", "/background coder <task>", "/tasks --json", "/release run --json"],
    verifyCommands: ["/tasks --json", "/release run --json", "/status --json"],
    recoverCommands: ["/tasks --json", "/cancel-task <id>", "/handoff --json"],
    next: ["/agents --json", "/background coder <task>", "/tasks --json"]
  },
  "/run-skill-generator": {
    localCommands: ["/skills --json", "/plan <skill goal>", "/review <skill goal>", "/commands --category capabilities --json"],
    verifyCommands: ["/skills --json", "/commands --category capabilities --json", "/review <skill goal>"],
    recoverCommands: ["/skills --json", "/handoff --json"],
    next: ["/skills --json", "/plan <skill goal>", "/review <skill goal>"]
  },
  "/schedule": {
    localCommands: ["/goal <condition>", "/schedule <description> --json", "/tasks --json"],
    verifyCommands: ["/tasks --json", "/schedule --json", "/status --json"],
    recoverCommands: ["/tasks --json", "/cancel-task <id>", "/goal clear"],
    next: ["/goal <condition>", "/schedule <description> --json", "/tasks --json"]
  },
  "/ultraplan": {
    localCommands: ["/plan <goal>", "/architect <problem>", "/workflow context-diff --json"],
    verifyCommands: ["/workflow context-diff --json", "/diff --json", "/handoff --json"],
    recoverCommands: ["/rewind 1", "/handoff --json"],
    next: ["/plan <goal>", "/architect <problem>"]
  },
  "/autofix-pr": {
    localCommands: ["/pr-comments --json", "/code-review <prompt>", "/review <prompt>", "/test", "/lint"],
    verifyCommands: ["/pr-comments --json", "/test", "/lint", "/diff --json"],
    recoverCommands: ["/diff --json", "/rewind 1", "/handoff --json"],
    next: ["/pr-comments --json", "/code-review <prompt>", "/test"]
  },
  "/ultrareview": {
    localCommands: ["/pr-comments <PR> --json", "/code-review <PR>", "/review <PR>", "/security-review <PR>", "/usage-credits --json"],
    verifyCommands: ["/pr-comments <PR> --json", "/diff --json", "/status --json"],
    recoverCommands: ["/usage-credits --json", "/handoff --json"],
    next: ["/code-review <PR>", "/pr-comments <PR> --json", "/usage-credits --json"]
  },
  "/team-onboarding": {
    localCommands: ["/setup questions --json", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "/components --json", "/handoff --json"],
    verifyCommands: [CHAT_SETUP_VERIFY_COMMAND, "/components --json", "/handoff --json"],
    recoverCommands: ["/setup questions --json", "/handoff --json"],
    next: ["/setup questions --json", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "/components --json", "/handoff --json"]
  }
};

const CLAUDE_CODE_COMMAND_PARITY_ROWS: readonly ExternalPlatformParityRowSpec[] = [
  { externalCommand: "/add-dir", omegaCommand: "/sandbox-add-read-dir <path>", coverage: "native-alias", note: "extra working-directory intent is a native alias for explicit session read-root control" },
  { externalCommand: "/agent", omegaCommand: "/agent [main|researcher|coder]", coverage: "native", note: "singular agent lane selector is native and no-turn" },
  { externalCommand: "/advisor", omegaCommand: "/models --json | /agents --json | /plan <goal>", coverage: "posture", note: "not available in this release: no hosted advisor backend; the local model, agent, effort and plan commands run here" },
  { externalCommand: "/agents", omegaCommand: "/agents --json", coverage: "native", note: "agent roster and lane posture are native chat receipts" },
  { externalCommand: "/apps", omegaCommand: "/apps --json", coverage: "native", note: "app integration posture is native capability inspection" },
  { externalCommand: "/approve", omegaCommand: "/approve <command-prefix>", coverage: "native", note: "session approval prefixes are explicit local safety controls" },
  { externalCommand: "/archive", omegaCommand: "/archive [--json]", coverage: "native", note: "session archive is a native lifecycle control" },
  { externalCommand: "/autofix-pr", omegaCommand: "/pr-comments --json | /code-review [scope] | /test | /lint", coverage: "posture", note: "hosted PR autofix requires backend support and stays hidden from end-user slash UX" },
  { externalCommand: "/background", omegaCommand: "/background [researcher|coder] <task>", coverage: "workflow-equivalent", note: "Omega launches bounded local background lanes instead of detaching the whole session" },
  { externalCommand: "/batch", omegaCommand: "/agents --json | /background coder <task> | /tasks --json", coverage: "posture", note: "not available in this release: no hosted batch orchestration; /background and /tasks run here" },
  { externalCommand: "/branch", omegaCommand: "/fork [session-id]", coverage: "native", note: "branching the conversation is /fork; Omega's /branch <name> makes a governed git branch and points to /fork" },
  { externalCommand: "/btw", omegaCommand: "/btw <question>", coverage: "native", note: "side question answered from the current context; the exchange is not added to the conversation" },
  { externalCommand: "/cd", omegaCommand: "/cd <path>", coverage: "native", note: "moves the chat to another folder after a directory-trust check and keeps its history (the chat restarts there)" },
  { externalCommand: "/chrome", omegaCommand: "/chrome", coverage: "posture", note: "browser integration setup is inspected without launching Chrome" },
  { externalCommand: "/claude-api", omegaCommand: "/claude-api", coverage: "posture", note: "provider API helper intent maps to local model, MCP, resource, prompt, and skill inspection" },
  { externalCommand: "/clear", omegaCommand: "/clear [chat|context|screen]", coverage: "native", note: "fresh chat/context clearing is native; /cls keeps the screen-only terminal clear" },
  { externalCommand: "/code-review", omegaCommand: "/code-review [scope]", coverage: "native", note: "code-review prompt workflow is native and governed" },
  { externalCommand: "/color", omegaCommand: "/theme color", coverage: "posture", note: "prompt-color intent maps to terminal theme controls" },
  { externalCommand: "/compact", omegaCommand: "/compact [instructions]", coverage: "native", note: "context compaction is a native chat workflow" },
  { externalCommand: "/config", omegaCommand: "/config [key=value ...] [--help] [--json]", coverage: "native", note: "configuration posture plus session-local direct setting is native and no-turn" },
  { externalCommand: "/context", omegaCommand: "/context [all] --json", coverage: "native", note: "context usage, expanded all-mode, and repair links are native typed receipts" },
  { externalCommand: "/copy", omegaCommand: "/copy [N] --json", coverage: "native", note: "latest and Nth-latest response copy, single code-block copy (/copy code [n]), and the fallback posture are native" },
  { externalCommand: "/cost", omegaCommand: "/cost --json", coverage: "native", note: "cost is a native compact usage receipt" },
  { externalCommand: "/debug", omegaCommand: "/debug --json", coverage: "native", note: "debug/runtime posture is native and no-turn" },
  { externalCommand: "/deep-research", omegaCommand: "/deep-research <question>", coverage: "workflow-equivalent", note: "local researcher lane writes a cited Markdown brief to research/<slug>.md and returns a read-back receipt" },
  { externalCommand: "/delete", omegaCommand: "/delete confirm [--json]", coverage: "native", note: "session deletion is native and requires explicit confirmation" },
  { externalCommand: "/desktop", omegaCommand: "/export [file]", coverage: "posture", note: "retired: there is no desktop app; typed, it answers one line pointing at /export" },
  { externalCommand: "/diff", omegaCommand: "/diff --json", coverage: "native", note: "recent edit/diff inspection is native" },
  { externalCommand: "/doctor", omegaCommand: "/doctor --json", coverage: "native", note: "health diagnostics are native no-turn receipts" },
  { externalCommand: "/effort", omegaCommand: "/effort [low|medium|high|xhigh|max]", coverage: "native", note: "reasoning effort is native operator state, lists only the levels the current model takes, is remembered per model, and maps to provider request parameters" },
  { externalCommand: "/exit", omegaCommand: "/exit", coverage: "native", note: "session exit is native" },
  { externalCommand: "/export", omegaCommand: "/export [workspace-relative-file]", coverage: "native", note: "transcript export is native and governed" },
  { externalCommand: "/fast", omegaCommand: "/fast [on|off|status]", coverage: "native", note: "turns the route's fast tier (Anthropic fast mode, OpenAI priority processing) on or off where it has one, else low-effort steering; status inspection is native operator state" },
  { externalCommand: "/feedback", omegaCommand: "/feedback <note>", coverage: "native", note: "feedback/bug receipts are local and no-turn" },
  { externalCommand: "/fewer-permission-prompts", omegaCommand: "/fewer-permission-prompts", coverage: "posture", note: "permission tuning maps to explicit approvals and sandbox controls" },
  { externalCommand: "/focus", omegaCommand: "/focus", coverage: "posture", note: "focus-view intent maps to statusline, compact dry-run, and context receipts" },
  { externalCommand: "/fork", omegaCommand: "/fork [session-id]", coverage: "native", note: "transcript fork is native; subagent handoff uses background lanes" },
  { externalCommand: "/goal", omegaCommand: "/goal <goal|clear>", coverage: "native", note: "goal state is native operator context" },
  { externalCommand: "/heapdump", omegaCommand: "/heapdump", coverage: "posture", note: "heap diagnostics map to health/debug/usage receipts without dumping process memory" },
  { externalCommand: "/help", omegaCommand: "/help", coverage: "native", note: "help and command search are native" },
  { externalCommand: "/hooks", omegaCommand: "/hooks --json", coverage: "native", note: "hook posture is part of capability inspection" },
  { externalCommand: "/ide", omegaCommand: "/ide --json", coverage: "native", note: "IDE/editor bridge posture is native" },
  { externalCommand: "/import", omegaCommand: "/import <path|status|claude|codex|agents>", coverage: "native", note: "/import claude, /import codex, and /import agents are local receipt-only setup scans; /import <path> remains a local prompt import and no hosted backend import is started" },
  { externalCommand: "/init", omegaCommand: "/init", coverage: "native", note: "project initialization is native" },
  { externalCommand: "/insights", omegaCommand: "/handoff --json | /memory --json | /health --json", coverage: "posture", note: "not available in this release: no hosted insights dashboard; /handoff, /memory and /health run here" },
  { externalCommand: "/install-github-app", omegaCommand: "/install-github-app", coverage: "posture", note: "GitHub app setup stays external; local PR inspection remains available" },
  { externalCommand: "/install-slack-app", omegaCommand: "/channels --json | /handoff --json", coverage: "posture", note: "not available in this release: no Slack app install from chat, and /messaging-setup is not available either; /channels and /handoff run here" },
  { externalCommand: "/keybindings", omegaCommand: "/keybindings --json", coverage: "posture", note: "keybinding setup maps to terminal setup and keymap receipts" },
  { externalCommand: "/keymap", omegaCommand: "/keymap default|vim", coverage: "native", note: "the full-screen terminal's /keymap vim|default turns vim keys on or off; line mode has no vim editing, shows the preference and refuses to set it" },
  { externalCommand: "/login", omegaCommand: "/login --json", coverage: "native", note: "credential login guidance is native and does not read secrets" },
  { externalCommand: "/logout", omegaCommand: "/logout --json", coverage: "native", note: "credential logout boundary is native guidance" },
  { externalCommand: "/loop", omegaCommand: "/goal <condition> | /background researcher <task> | /tasks --json", coverage: "posture", note: "hosted loop/routine automation requires backend support and is hidden from end-user slash UX" },
  { externalCommand: "/mcp", omegaCommand: "/mcp [reconnect <server>|enable|disable [server|all]] [--json]", coverage: "native", note: "MCP inventory and safe management guidance are native; chat does not start servers, mutate config, or probe by default" },
  { externalCommand: "/memories", omegaCommand: "/memory --json", coverage: "native-alias", note: "plural memories command maps to native memory transparency receipts" },
  { externalCommand: "/memory", omegaCommand: "/memory --json", coverage: "native", note: "memory search/audit/conflict inspection is native" },
  { externalCommand: "/mobile", omegaCommand: "/copy-context", coverage: "posture", note: "retired: there is no mobile app; typed, it answers one line pointing at /copy-context" },
  { externalCommand: "/model", omegaCommand: "/model [name]", coverage: "native", note: "model inspection/switch posture is native" },
  { externalCommand: "/passes", omegaCommand: "/passes", coverage: "posture", note: "account pass/credit actions stay external" },
  { externalCommand: "/permissions", omegaCommand: "/permissions --json", coverage: "native", note: "permission queue/grant posture is native" },
  { externalCommand: "/plan", omegaCommand: "/plan <goal>", coverage: "native", note: "plan mode prompt workflow is native and governed" },
  { externalCommand: "/plugin", omegaCommand: "/plugin [subcommand]", coverage: "posture", note: "singular plugin vocabulary maps to plugin posture and reload receipts" },
  { externalCommand: "/plugins", omegaCommand: "/plugins --json", coverage: "native", note: "plugin inventory posture is native capability inspection" },
  { externalCommand: "/powerup", omegaCommand: "/quickstart", coverage: "posture", note: "retired: typed, it answers one line pointing at /quickstart" },
  { externalCommand: "/pr-comments", omegaCommand: "/pr-comments --json", coverage: "native", note: "PR comment inspection is native even when older vendor commands are removed" },
  { externalCommand: "/privacy-settings", omegaCommand: "/privacy-settings", coverage: "posture", note: "privacy/account controls stay external; local permissions/config are inspectable" },
  { externalCommand: "/radio", omegaCommand: "/handoff --json | /feedback <note> | /copy-context --json", coverage: "posture", note: "not available in this release: no hosted broadcast or status radio; /handoff, /feedback and /copy-context run here" },
  { externalCommand: "/recap", omegaCommand: "/recap --json", coverage: "native", note: "deterministic local session recap is native" },
  { externalCommand: "/release-notes", omegaCommand: "/release-notes --json", coverage: "native", note: "local release notes receipt is native" },
  { externalCommand: "/reload-plugins", omegaCommand: "/reload-plugins [--force]", coverage: "posture", note: "plugin reload intent is inspected without mutating active tools" },
  { externalCommand: "/reload-skills", omegaCommand: "/reload-skills", coverage: "posture", note: "skill reload intent is inspected without rescanning directories from chat" },
  { externalCommand: "/remote-control", omegaCommand: "/handoff", coverage: "posture", note: "retired: there is no remote control; typed, it answers one line pointing at /handoff" },
  { externalCommand: "/remote-env", omegaCommand: "/models --json | /setup verify --json | /doctor --json", coverage: "posture", note: "cloud-agent environment setup requires hosted backend support and remains explicit external configuration" },
  { externalCommand: "/rename", omegaCommand: "/title <title|clear>", coverage: "native-alias", note: "session rename maps to the native title command" },
  { externalCommand: "/resume", omegaCommand: "/resume <session-id>", coverage: "native", note: "session resume is native" },
  { externalCommand: "/review", omegaCommand: "/review [scope]", coverage: "native", note: "review prompt workflow is native and governed" },
  { externalCommand: "/rewind", omegaCommand: "/rewind [turns]", coverage: "native", note: "conversation rewind is native; edit rollback remains /undo" },
  { externalCommand: "/run", omegaCommand: "/run <command>", coverage: "native", note: "governed shell command execution is native; app verification maps to /verify" },
  { externalCommand: "/run-skill-generator", omegaCommand: "/skills --json | /plan <skill goal> | /review", coverage: "posture", note: "hosted skill generation requires backend support and is not exposed as an end-user slash command" },
  { externalCommand: "/sandbox", omegaCommand: "/sandbox --json", coverage: "native", note: "sandbox status is native and does not weaken policy" },
  { externalCommand: "/sandbox-add-read-dir", omegaCommand: "/sandbox-add-read-dir <path>", coverage: "native", note: "explicit read-root additions are native safety controls" },
  { externalCommand: "/schedule", omegaCommand: "/schedule in 5m <prompt> | every 1h <prompt> | at <iso> <prompt> | list | cancel <id>", coverage: "native", note: "the local scheduler: writes the task to the project's .omega/scheduled-tasks.json; hosted routines (/routines) are not available in this release" },
  { externalCommand: "/scroll-speed", omegaCommand: "/scroll-speed", coverage: "posture", note: "fullscreen scroll tuning stays in the host terminal" },
  { externalCommand: "/security-review", omegaCommand: "/security-review [scope]", coverage: "native", note: "security review prompt workflow is native and governed" },
  { externalCommand: "/setup-bedrock", omegaCommand: "/setup-bedrock", coverage: "posture", note: "chat routes Bedrock through --backend bedrock --model <id> and the SDK; the receipt names supported static AWS auth without reading cloud credentials" },
  { externalCommand: "/setup-vertex", omegaCommand: "/setup-vertex", coverage: "posture", note: "Vertex setup maps to provider/config verification without reading cloud credentials" },
  { externalCommand: "/simplify", omegaCommand: "/simplify [target]", coverage: "native", note: "simplification cleanup is a native governed prompt workflow" },
  { externalCommand: "/skills", omegaCommand: "/skills --json", coverage: "native", note: "skill inventory posture is native" },
  { externalCommand: "/stats", omegaCommand: "/usage --json", coverage: "native-alias", note: "stats maps to native usage accounting" },
  { externalCommand: "/status", omegaCommand: "/status --json", coverage: "native", note: "session status is native" },
  { externalCommand: "/statusline", omegaCommand: "/statusline [on|off]", coverage: "native", note: "statusline preference is native operator state" },
  { externalCommand: "/stickers", omegaCommand: "/stickers", coverage: "posture", note: "account extras stay external" },
  { externalCommand: "/stop", omegaCommand: "/stop", coverage: "native", note: "stop exits cleanly when idle and interrupts active turns" },
  { externalCommand: "/tasks", omegaCommand: "/tasks --json", coverage: "native", note: "background task inventory is native" },
  { externalCommand: "/team-onboarding", omegaCommand: "/handoff", coverage: "posture", note: "retired: typed, it answers one line pointing at /handoff" },
  { externalCommand: "/teleport", omegaCommand: "/resume", coverage: "posture", note: "retired: there are no hosted sessions to pull in; typed, it answers one line pointing at /resume" },
  { externalCommand: "/terminal-setup", omegaCommand: "/terminal-setup --json", coverage: "native", note: "terminal setup posture is native" },
  { externalCommand: "/theme", omegaCommand: "/theme auto|plain|color", coverage: "native", note: "terminal theme mode is native operator state" },
  { externalCommand: "/tui", omegaCommand: "/tui [default|fullscreen]", coverage: "posture", note: "renderer relaunch intent is posture-only inside the running chat" },
  { externalCommand: "/ultraplan", omegaCommand: "/plan <goal> | /architect <problem>", coverage: "posture", note: "hosted cloud planning requires backend support and is hidden from end-user slash UX; Omega does not surface /ultraplan as a default action" },
  { externalCommand: "/ultrareview", omegaCommand: "/code-review [scope] | /pr-comments --json | /security-review [scope]", coverage: "posture", note: "hosted ultra review requires backend support and is hidden from end-user slash UX" },
  { externalCommand: "/upgrade", omegaCommand: "/upgrade", coverage: "posture", note: "plan upgrades stay external account work" },
  { externalCommand: "/usage", omegaCommand: "/usage --json", coverage: "native", note: "usage accounting is native" },
  { externalCommand: "/usage-credits", omegaCommand: "/usage-credits", coverage: "posture", note: "usage-credit changes stay external account work" },
  { externalCommand: "/verify", omegaCommand: "/verify <target>", coverage: "native", note: "verification intent has a native command-only plan receipt for setup, tests, lint, release proof, and handoff" },
  { externalCommand: "/vim", omegaCommand: "/vim [on|off]", coverage: "native", note: "the full-screen terminal's /vim on|off turns vim keys on or off; line mode has no vim editing, shows the preference and refuses to set it" },
  { externalCommand: "/voice", omegaCommand: "/voice [hold|tap|off]", coverage: "posture", note: "terminal uses system dictation; omega web records and transcribes with OMEGA_SPEECH_BASE_URL" },
  { externalCommand: "/web-setup", omegaCommand: "/web-setup", coverage: "posture", note: "hosted web setup maps to login, app, plugin, and doctor receipts" },
  { externalCommand: "/workflows", omegaCommand: "/workflows --json", coverage: "native", note: "local workflow inventory is native" }
];

export function externalPlatformCommandReferences(): readonly ExternalPlatformCommandReference[] {
  return EXTERNAL_PLATFORM_COMMANDS.map((spec) => ({
    name: spec.name,
    aliases: spec.aliases ?? [],
    summary: spec.summary,
    category: spec.category,
    usage: externalPlatformUsage(spec),
    acceptsArgs: true,
    inventoryOnly: spec.inventoryOnly === true
  }));
}

export function createExternalPlatformSlashCommands<Ctx>(
  input: ExternalPlatformSlashCommandInput
): readonly ChatSlashCommand<Ctx>[] {
  const inventoryCommand: ChatSlashCommand<Ctx> = {
    name: "/platforms",
    aliases: ["/compat", "/parity"],
    summary: "external platform compatibility inventory",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const workflow = externalPlatformWorkflowCockpit(input);
      const parsed = parseExternalPlatformInventoryArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatExternalPlatformInventoryArgumentError(line, parsed, workflow));
        return;
      }
      if (parsed.parityOnly === true) {
        writeOut(input.io, formatExternalPlatformParityCoverage(buildExternalPlatformParityCoverage({
          ...(parsed.query !== undefined ? { query: parsed.query } : {}),
          ...(parsed.parityCoverage !== undefined ? { coverage: parsed.parityCoverage } : {}),
          ...(parsed.includeCompatibility === true ? { includeCompatibility: true } : {})
        }, workflow), parsed.json));
        return;
      }
      writeOut(input.io, formatExternalPlatformInventoryReceipt(buildExternalPlatformInventoryReceipt(parsed, workflow), parsed.json));
    }
  };

  const deepResearchCommand: ChatSlashCommand<Ctx> = {
    name: DEEP_RESEARCH_COMMAND.name,
    summary: DEEP_RESEARCH_COMMAND.summary,
    acceptsArgs: true,
    source: "builtin",
    resultChannel: { surface: "the background task list", inspect: "/tasks" },
    run: async (line) => {
      const parsed = parseExternalPlatformArgs(line, input.json, DEEP_RESEARCH_COMMAND);
      if (!parsed.ok) {
        writeOut(input.io, formatExternalPlatformArgumentError(line, parsed, DEEP_RESEARCH_COMMAND, externalPlatformWorkflowCockpit(input)));
        return;
      }
      if (input.startDeepResearchTask === undefined) {
        writeOut(input.io, parsed.json
          ? `${JSON.stringify({ deepResearch: { ok: false, reason: "background_runtime_not_ready" } })}\n`
          : "\n  Deep research is unavailable until the background runtime is ready.\n");
        return;
      }
      await input.startDeepResearchTask(parsed.args.join(" "), parsed.json);
    }
  };

  return [inventoryCommand, deepResearchCommand, ...EXTERNAL_PLATFORM_COMMANDS
    .filter((spec) => spec.inventoryOnly !== true)
    .map((spec): ChatSlashCommand<Ctx> => {
      const aliases = externalPlatformDispatchAliases(spec);
      return {
        name: spec.name,
        ...(aliases.length > 0 ? { aliases } : {}),
        summary: `does not change session state; ${spec.summary}`,
        acceptsArgs: true,
        source: "builtin",
        ...(isHiddenExternalPlatformSlashCommand(spec) ? { hidden: true } : {}),
        run: async (line) => {
          // TUI-B09 (X19; lead ruling 147): a retired command answers with one line naming the real way, whatever
          // its arguments; `--json` keeps the full receipt below for scripts.
          const json = input.json || /(?:^|\s)--json(?:\s|$)/u.test(line);
          const retiredLine = json ? undefined : formatRetiredChatCommandLine(
            spec.name,
            slashToken(line) || spec.name,
            input.getLocale?.()
          );
          if (retiredLine !== undefined) {
            writeOut(input.io, retiredLine);
            return;
          }
          const workflow = externalPlatformWorkflowCockpit(input);
          const parsed = parseExternalPlatformArgs(line, input.json, spec);
          if (!parsed.ok) {
            writeOut(input.io, formatExternalPlatformArgumentError(line, parsed, spec, workflow));
            return;
          }
          const teamOnboarding = spec.name === "/team-onboarding"
            ? await buildTeamOnboardingInventory(input.workspaceRoot, input.io)
            : undefined;
          writeOut(input.io, formatExternalPlatformReceipt(buildExternalPlatformReceipt(input, spec, parsed, workflow, teamOnboarding), parsed.json));
        }
      };
    })];
}

function externalPlatformWorkflowCockpit(input: Pick<ExternalPlatformSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function externalPlatformDispatchAliases(spec: ExternalPlatformCommandSpec): readonly string[] {
  return [...(spec.aliases ?? []), ...(spec.legacyAliases ?? [])];
}

type ParsedExternalPlatformInventoryArgs =
  | {
      readonly ok: true;
      readonly token: string;
      readonly json: boolean;
      readonly query?: string;
      readonly category?: ExternalPlatformCategory;
      readonly capabilityStatus?: ExternalPlatformCapabilityStatus;
      readonly includeCompatibility?: true;
      readonly parityOnly?: true;
      readonly parityCoverage?: ExternalPlatformParityCoverageKind;
    }
  | {
      readonly ok: false;
      readonly token: string;
      readonly json: boolean;
      readonly reason: "missing-filter-value" | "invalid-category" | "invalid-status" | "invalid-coverage" | "unknown-flag";
      readonly flag?: string;
      readonly value?: string;
    };

function buildExternalPlatformInventoryReceipt(
  parsed: ParsedExternalPlatformInventoryArgs & { readonly ok: true },
  workflow?: ChatWorkflowCockpitSummary
): ExternalPlatformInventoryReceipt {
  const commands = EXTERNAL_PLATFORM_COMMANDS.map((spec) => buildExternalPlatformInventoryCommand(spec));
  const includeCompatibility = parsed.includeCompatibility === true || parsed.query !== undefined;
  const visibleCommands = includeCompatibility
    ? commands
    : commands.filter((command) => !isHiddenHostedCompatibilityCommand(command));
  const filtered = visibleCommands.filter((command) => matchesExternalPlatformInventoryFilters(command, parsed));
  const parityCoverage = buildExternalPlatformParityCoverage({
    ...(parsed.query !== undefined ? { query: parsed.query } : {}),
    ...(parsed.includeCompatibility === true ? { includeCompatibility: true } : {})
  });
  const hiddenCompatibilityCommands = commands.filter(isHiddenHostedCompatibilityCommand).length;
  return {
    protocol: EXTERNAL_PLATFORM_INVENTORY_PROTOCOL,
    mode: "local-terminal-receipt-only",
    generatedAt: new Date().toISOString(),
    status: filtered.length === visibleCommands.length ? "complete" : "filtered",
    summary: {
      commands: visibleCommands.length,
      visible: filtered.length,
      aliases: visibleCommands.reduce((sum, command) => sum + command.aliases.length, 0),
      compatibilityOnlyHidden: includeCompatibility ? 0 : hiddenCompatibilityCommands,
      categories: EXTERNAL_PLATFORM_CATEGORIES.map((category) => ({
        id: category,
        count: visibleCommands.filter((command) => command.category === category).length
      })),
      capabilities: EXTERNAL_PLATFORM_CAPABILITY_STATUSES.map((status) => ({
        id: status,
        count: visibleCommands.filter((command) => command.capability.status === status).length
      }))
    },
    filters: {
      ...(parsed.query !== undefined ? { query: parsed.query } : {}),
      ...(parsed.category !== undefined ? { category: parsed.category } : {}),
      ...(parsed.capabilityStatus !== undefined ? { capabilityStatus: parsed.capabilityStatus } : {}),
      ...(parsed.includeCompatibility === true ? { includeCompatibility: true } : {})
    },
    commands: filtered,
    parityCoverage,
    ...(workflow !== undefined ? { workflow } : {}),
    safety: {
      noSideEffects: true,
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noBrowserLaunch: true,
      noSecretReads: true,
      noWrites: true,
      noServerStart: true,
      readsSecrets: false,
      writes: false,
      startsServer: false
    },
    next: [
      "/platforms --json",
      "/platforms --include-compat --json",
      "/platforms --category integration --json",
      "/platforms --status external-action-required --json",
      "/commands --category capabilities --json"
    ]
  };
}

function buildExternalPlatformParityCoverage(
  filters: ExternalPlatformParityCoverageFilters = {},
  workflow?: ChatWorkflowCockpitSummary
): ExternalPlatformParityCoverage {
  const allRows = CLAUDE_CODE_COMMAND_PARITY_ROWS.map((row): ExternalPlatformParityRow => ({
    ...row,
    backend: externalPlatformBackendBoundary(externalPlatformSpecForParityRow(row)),
    behaviour: externalPlatformParityBehaviour(row)
  }));
  const includeCompatibility = filters.includeCompatibility === true || filters.query !== undefined;
  const hiddenRows = allRows.filter(isHiddenExternalPlatformParityRow);
  const visibleRows = includeCompatibility
    ? allRows
    : allRows.filter((row) => !isHiddenExternalPlatformParityRow(row));
  const rows = visibleRows.filter((row) => matchesExternalPlatformParityFilters(row, filters));
  const counts: Record<ExternalPlatformParityCoverageKind, number> = {
    native: 0,
    "native-alias": 0,
    posture: 0,
    "workflow-equivalent": 0
  };
  const visibleCounts: Record<ExternalPlatformParityCoverageKind, number> = {
    native: 0,
    "native-alias": 0,
    posture: 0,
    "workflow-equivalent": 0
  };
  for (const row of allRows) {
    counts[row.coverage] += 1;
  }
  for (const row of rows) {
    visibleCounts[row.coverage] += 1;
  }
  // A row counts as covered only when its command runs here. A guidance card or a command that is not
  // available in this release is never covered, whatever the row's label says.
  const behaviourCounts: Record<ExternalPlatformParityBehaviour, number> = { runs: 0, "guidance-only": 0, "not-available": 0 };
  for (const row of allRows) {
    behaviourCounts[row.behaviour] += 1;
  }
  const covered = allRows.filter((row) =>
    (row.coverage === "native" || row.coverage === "native-alias") && row.behaviour === "runs" && row.omegaCommand.length > 0
  ).length;
  const equivalents = allRows.filter((row) => row.coverage === "workflow-equivalent" && row.behaviour === "runs").map(parityEquivalent), workflowEquivalent = equivalents.length;
  const missing = allRows.length - covered - workflowEquivalent;
  return {
    protocol: EXTERNAL_PLATFORM_PARITY_PROTOCOL,
    mode: "local-terminal-receipt-only",
    source: {
      id: "claude-code-commands",
      label: "Claude Code Commands",
      url: "https://code.claude.com/docs/en/commands",
      retrievedAt: "2026-06-21"
    },
    sources: EXTERNAL_PLATFORM_PARITY_SOURCES,
    terminalUxParity: EXTERNAL_PLATFORM_TERMINAL_UX_PARITY,
    nativeCommandProof: buildExternalPlatformNativeCommandProof(allRows),
    nativeAliasProof: buildExternalPlatformNativeAliasProof(allRows),
    status: rows.length !== visibleRows.length ? "filtered" : missing > 0 ? "partial" : "complete",
    total: allRows.length,
    visible: rows.length,
    covered,
    missing,
    workflowEquivalent, equivalents,
    coverageRule: "covered counts native and native-alias rows whose command runs in this chat; a workflow-equivalent row is counted apart, as an equivalent, never as covered; guidance-only and not-available rows are missing",
    behaviourCounts,
    compatibilityOnlyHidden: includeCompatibility ? 0 : hiddenRows.length,
    counts,
    visibleCounts,
    filters,
    rows,
    ...(workflow !== undefined ? { workflow } : {}),
    safety: {
      noRuntimeFetch: true,
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noWrites: true
    }
  };
}

function buildExternalPlatformNativeCommandProof(
  rows: readonly ExternalPlatformParityRow[]
): ExternalPlatformNativeCommandProof {
  const paletteTokens = new Set(CHAT_COMMAND_PALETTE.map(([name]) => name));
  const nativeRows = rows.filter(
    (row) => row.coverage === "native" && !row.backend.requiresHostedBackend && !row.backend.hiddenFromDefaultOutput
  );
  const proofRows = nativeRows.map((row) => ({
    externalCommand: row.externalCommand,
    omegaCommand: row.omegaCommand,
    commandToken: row.externalCommand,
    status: paletteTokens.has(row.externalCommand) ? "registered" as const : "missing" as const
  }));
  const missingCommands = proofRows
    .filter((row) => row.status === "missing")
    .map((row) => row.externalCommand);

  return {
    protocol: EXTERNAL_PLATFORM_NATIVE_COMMAND_PROOF_PROTOCOL,
    status: missingCommands.length === 0 ? "covered" : "needs-action",
    expected: proofRows.length,
    registered: proofRows.length - missingCommands.length,
    missing: missingCommands.length,
    missingCommands,
    rows: proofRows,
    source: "CHAT_COMMAND_PALETTE",
    safety: {
      commandOnly: true,
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noWrites: true
    }
  };
}

function buildExternalPlatformNativeAliasProof(
  rows: readonly ExternalPlatformParityRow[]
): ExternalPlatformNativeAliasProof {
  const localAliasRows = rows.filter(
    (row) => row.coverage === "native-alias" && !row.backend.requiresHostedBackend && !row.backend.hiddenFromDefaultOutput
  );
  const excludedCompatibilityAliases = rows
    .filter((row) => row.coverage === "native-alias" && (row.backend.requiresHostedBackend || row.backend.hiddenFromDefaultOutput))
    .map((row) => row.externalCommand);
  const proofRows = localAliasRows.map((row) => ({
    externalCommand: row.externalCommand,
    omegaCommand: row.omegaCommand,
    proofCommand: nativeAliasProofCommand(row.externalCommand),
    status: "registered-local-alias" as const,
    evidence: "Covered by the registered slash alias and command-only chat acceptance tests."
  }));
  return {
    protocol: EXTERNAL_PLATFORM_NATIVE_ALIAS_PROOF_PROTOCOL,
    status: "covered",
    count: proofRows.length,
    rows: proofRows,
    excludedCompatibilityAliases,
    safety: {
      commandOnly: true,
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noWrites: true,
      hostedBackendHidden: true
    }
  };
}

function nativeAliasProofCommand(externalCommand: string): string {
  if (externalCommand === "/add-dir") {
    return "/add-dir <path> --json";
  }
  if (externalCommand === "/memories" || externalCommand === "/stats") {
    return `${externalCommand} --json`;
  }
  if (externalCommand === "/rename") {
    return "/rename <title> --json";
  }
  return `${externalCommand} --json`;
}

function matchesExternalPlatformParityFilters(
  row: ExternalPlatformParityRow,
  filters: ExternalPlatformParityCoverageFilters
): boolean {
  if (filters.coverage !== undefined && row.coverage !== filters.coverage) {
    return false;
  }
  if (filters.query === undefined) {
    return true;
  }
  const haystack = [
    row.externalCommand,
    row.omegaCommand,
    row.coverage,
    row.note
  ].join(" ").toLowerCase();
  return filters.query.toLowerCase().split(/\s+/).every((token) => haystack.includes(token));
}

function isHiddenExternalPlatformParityRow(row: ExternalPlatformParityRow): boolean {
  return row.backend.hiddenFromDefaultOutput;
}

function externalPlatformSpecForParityRow(row: ExternalPlatformParityRowSpec): ExternalPlatformCommandSpec | undefined {
  const token = row.externalCommand.trim().split(/\s+/, 1)[0]?.toLowerCase();
  if (token === undefined || token.length === 0) {
    return undefined;
  }
  return EXTERNAL_PLATFORM_COMMANDS.find((spec) =>
    [spec.name, ...(spec.aliases ?? []), ...(spec.legacyAliases ?? [])]
      .some((candidate) => candidate.toLowerCase() === token)
  );
}

/** What typing a parity row's command does here, from the registered cards and the palette. */
function externalPlatformParityBehaviour(row: ExternalPlatformParityRowSpec): ExternalPlatformParityBehaviour {
  const spec = externalPlatformSpecForParityRow(row);
  if (spec !== undefined && spec.inventoryOnly !== true) {
    return "guidance-only";
  }
  const token = row.externalCommand.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return chatCommandPaletteTokens().has(token) ? "runs" : "not-available";
}

function buildExternalPlatformInventoryCommand(spec: ExternalPlatformCommandSpec): ExternalPlatformInventoryCommand {
  const capability = buildExternalPlatformCapability(spec);
  const localAction = buildExternalPlatformLocalAction(spec, []);
  const workflowPlan = buildExternalPlatformWorkflowPlan(spec, { ok: true, token: spec.name, json: false, args: [] });
  return {
    command: spec.name,
    aliases: spec.aliases ?? [],
    summary: spec.summary,
    category: spec.category,
    inventoryOnly: spec.inventoryOnly === true,
    requiresHostedBackend: spec.requiresHostedBackend === true,
    hiddenByDefault: isHiddenExternalPlatformSpec(spec),
    backend: externalPlatformBackendBoundary(spec),
    usage: externalPlatformUsage(spec),
    argumentMode: externalPlatformArgumentModeLabel(spec.argumentMode),
    capability: {
      status: capability.status,
      connectionState: capability.connectionState,
      reason: capability.reason,
      localAlternatives: capability.localAlternatives,
      externalActions: capability.externalActions,
      inspect: capability.inspect,
      operatorAction: capability.operatorAction
    },
    localAction,
    ...(workflowPlan !== undefined ? { workflowPlan } : {})
  };
}

function isHiddenHostedCompatibilityCommand(command: ExternalPlatformInventoryCommand): boolean {
  return command.inventoryOnly && command.hiddenByDefault;
}

function isHiddenExternalPlatformSpec(spec: ExternalPlatformCommandSpec): boolean {
  return spec.inventoryOnly === true && (spec.requiresHostedBackend === true || spec.hiddenByDefault === true);
}

function isHiddenExternalPlatformSlashCommand(spec: ExternalPlatformCommandSpec): boolean {
  // TUI-B09: a retired command stays routable but leaves the registry palette and Tab completion.
  return HIDDEN_EXTERNAL_PLATFORM_SLASH_COMMANDS.has(spec.name) || CHAT_RETIRED_COMMANDS[spec.name] !== undefined;
}

function externalPlatformBackendBoundary(spec: ExternalPlatformCommandSpec | undefined): ExternalPlatformBackendBoundary {
  const requiresHostedBackend = spec?.requiresHostedBackend === true;
  return {
    requiresHostedBackend,
    status: requiresHostedBackend ? "not-available" : "not-required",
    defaultAction: requiresHostedBackend ? "none" : "local-terminal-receipt",
    hiddenFromDefaultOutput: spec !== undefined && isHiddenExternalPlatformSpec(spec)
  };
}

function matchesExternalPlatformInventoryFilters(
  command: ExternalPlatformInventoryCommand,
  filters: ParsedExternalPlatformInventoryArgs & { readonly ok: true }
): boolean {
  if (filters.category !== undefined && command.category !== filters.category) {
    return false;
  }
  if (filters.capabilityStatus !== undefined && command.capability.status !== filters.capabilityStatus) {
    return false;
  }
  if (filters.query === undefined) {
    return true;
  }
  const haystack = [
    command.command,
    ...command.aliases,
    command.summary,
    command.category,
    command.capability.status,
    command.capability.reason,
    ...command.capability.localAlternatives,
    ...command.capability.externalActions
  ].join(" ").toLowerCase();
  return filters.query.toLowerCase().split(/\s+/).every((token) => haystack.includes(token));
}

function parseExternalPlatformInventoryArgs(
  line: string,
  globalJson: boolean
): ParsedExternalPlatformInventoryArgs {
  const token = slashToken(line) || "/platforms";
  const rawArgs = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(rawArgs, globalJson);
  const query: string[] = [];
  let category: ExternalPlatformCategory | undefined;
  let capabilityStatus: ExternalPlatformCapabilityStatus | undefined;
  let includeCompatibility = false;
  let parityOnly = false;
  let parityCoverage: ExternalPlatformParityCoverageKind | undefined;

  for (let index = 0; index < control.bodyArgs.length; index += 1) {
    const arg = control.bodyArgs[index]!;
    if (arg === "--include-compat" || arg === "--include-compatibility" || arg === "--compat") {
      includeCompatibility = true;
      continue;
    }
    if (arg === "--parity") {
      parityOnly = true;
      continue;
    }
    if (arg === "--coverage") {
      const value = control.bodyArgs[index + 1];
      if (value === undefined) {
        return { ok: false, token, json: control.json, reason: "missing-filter-value", flag: arg };
      }
      const parsed = parseExternalPlatformParityCoverage(value);
      if (parsed === undefined) {
        return { ok: false, token, json: control.json, reason: "invalid-coverage", flag: arg, value };
      }
      parityOnly = true;
      parityCoverage = parsed;
      index += 1;
      continue;
    }
    if (arg.startsWith("--coverage=")) {
      const value = arg.slice("--coverage=".length);
      const parsed = parseExternalPlatformParityCoverage(value);
      if (parsed === undefined) {
        return { ok: false, token, json: control.json, reason: "invalid-coverage", flag: "--coverage", value };
      }
      parityOnly = true;
      parityCoverage = parsed;
      continue;
    }
    if (arg === "--category") {
      const value = control.bodyArgs[index + 1];
      if (value === undefined) {
        return { ok: false, token, json: control.json, reason: "missing-filter-value", flag: arg };
      }
      const parsed = parseExternalPlatformCategory(value);
      if (parsed === undefined) {
        return { ok: false, token, json: control.json, reason: "invalid-category", flag: arg, value };
      }
      category = parsed;
      index += 1;
      continue;
    }
    if (arg.startsWith("--category=")) {
      const value = arg.slice("--category=".length);
      const parsed = parseExternalPlatformCategory(value);
      if (parsed === undefined) {
        return { ok: false, token, json: control.json, reason: "invalid-category", flag: "--category", value };
      }
      category = parsed;
      continue;
    }
    if (arg === "--status") {
      const value = control.bodyArgs[index + 1];
      if (value === undefined) {
        return { ok: false, token, json: control.json, reason: "missing-filter-value", flag: arg };
      }
      const parsed = parseExternalPlatformCapabilityStatus(value);
      if (parsed === undefined) {
        return { ok: false, token, json: control.json, reason: "invalid-status", flag: arg, value };
      }
      capabilityStatus = parsed;
      index += 1;
      continue;
    }
    if (arg.startsWith("--status=")) {
      const value = arg.slice("--status=".length);
      const parsed = parseExternalPlatformCapabilityStatus(value);
      if (parsed === undefined) {
        return { ok: false, token, json: control.json, reason: "invalid-status", flag: "--status", value };
      }
      capabilityStatus = parsed;
      continue;
    }
    if (arg.startsWith("--")) {
      return { ok: false, token, json: control.json, reason: "unknown-flag", flag: arg };
    }
    query.push(arg);
  }

  return {
    ok: true,
    token,
    json: control.json,
    ...(query.length > 0 ? { query: query.join(" ") } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(capabilityStatus !== undefined ? { capabilityStatus } : {}),
    ...(includeCompatibility ? { includeCompatibility: true } : {}),
    ...(parityOnly ? { parityOnly: true } : {}),
    ...(parityCoverage !== undefined ? { parityCoverage } : {})
  };
}

function parseExternalPlatformCategory(value: string): ExternalPlatformCategory | undefined {
  return (EXTERNAL_PLATFORM_CATEGORIES as readonly string[]).includes(value)
    ? value as ExternalPlatformCategory
    : undefined;
}

function parseExternalPlatformCapabilityStatus(value: string): ExternalPlatformCapabilityStatus | undefined {
  return (EXTERNAL_PLATFORM_CAPABILITY_STATUSES as readonly string[]).includes(value)
    ? value as ExternalPlatformCapabilityStatus
    : undefined;
}

function parseExternalPlatformParityCoverage(value: string): ExternalPlatformParityCoverageKind | undefined {
  return (["native", "native-alias", "posture", "workflow-equivalent"] as readonly string[]).includes(value)
    ? value as ExternalPlatformParityCoverageKind
    : undefined;
}

async function buildTeamOnboardingInventory(
  workspaceRoot: string,
  io: ChatCommandIo
): Promise<TeamOnboardingInventory> {
  const env = io.env ?? process.env;
  const skillFiles = await discoverSkillFiles({
    workspaceRoot,
    env,
    projectAllowed: directoryTrustAllowsRelaxations({ workspaceRoot, env })
  });
  const workflows = loadSavedWorkflows(
    workspaceRoot,
    (token) => CHAT_COMMAND_PALETTE.some(([name]) => name.toLowerCase() === token.toLowerCase()),
    { env }
  ).accepted;
  const catalog = listConnectors("user", { env, cwd: workspaceRoot });
  const skills = skillFiles.entries.map((skill): TeamOnboardingItem => ({
    name: skill.name,
    description: skill.description,
    scope: skill.scope,
    source: skill.source,
    connectors: referencedConnectorIds(skill.instructions, catalog)
  }));
  const savedWorkflows = workflows.map((workflow): TeamOnboardingItem => ({
    name: workflow.name,
    command: workflow.command,
    description: workflow.workflow.description ?? workflow.workflow.name,
    scope: workflow.scope,
    source: workflow.path,
    connectors: referencedConnectorIds(workflow.workflow, catalog)
  }));
  const referencedBy = new Map<string, string[]>();
  for (const item of [...skills, ...savedWorkflows]) {
    for (const id of item.connectors) {
      const users = referencedBy.get(id) ?? [];
      users.push(item.command ?? item.name);
      referencedBy.set(id, users);
    }
  }
  const connectors = catalog
    .filter((connector) => referencedBy.has(connector.id))
    .map((connector): TeamOnboardingConnector => ({
      id: connector.id,
      label: connector.label,
      connected: connector.connected,
      referencedBy: referencedBy.get(connector.id) ?? [],
      ...(!connector.connected ? { connectCommand: "/connect --json" as const } : {})
    }));
  const firstWorkflow = savedWorkflows[0];
  const firstSkill = skills[0];
  const tryFirst = firstWorkflow?.command !== undefined
    ? `Run ${firstWorkflow.command} with a small real task.`
    : firstSkill !== undefined
      ? `Ask Omega to use the ${firstSkill.name} skill for its first task.`
      : "Run /connect --json to choose the first connector for this team.";
  return {
    protocol: TEAM_ONBOARDING_INVENTORY_PROTOCOL,
    skills,
    workflows: savedWorkflows,
    connectors,
    tryFirst
  };
}

function referencedConnectorIds(value: unknown, catalog: readonly ConnectorStatus[]): readonly string[] {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  } catch {
    return [];
  }
  return catalog
    .filter((connector) => [connector.id, connector.label].some((term) => connectorReferenceMatches(text, term)))
    .map((connector) => connector.id);
}

function connectorReferenceMatches(text: string, term: string): boolean {
  const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return escaped.length > 0 && new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "iu").test(text);
}

function buildExternalPlatformReceipt(
  input: ExternalPlatformSlashCommandInput,
  spec: ExternalPlatformCommandSpec,
  parsed: ParsedExternalPlatformArgs & { readonly ok: true },
  workflow?: ChatWorkflowCockpitSummary,
  teamOnboarding?: TeamOnboardingInventory
): ExternalPlatformReceipt {
  const integrationSetup = buildExternalPlatformIntegrationSetup(spec, parsed);
  const continuationSetup = buildExternalPlatformContinuationSetup(input, spec, parsed);
  const onboardingFlow = buildExternalPlatformOnboardingFlow(spec);
  const workflowPlan = buildExternalPlatformWorkflowPlan(spec, parsed);
  return {
    protocol: EXTERNAL_PLATFORM_PROTOCOL,
    mode: "local-terminal-receipt-only",
    generatedAt: new Date().toISOString(),
    command: spec.name,
    invokedAs: parsed.token,
    aliases: spec.aliases ?? [],
    category: spec.category,
    status: "guidance-only",
    purpose: spec.purpose,
    requestedArgs: parsed.args,
    session: {
      id: input.sessionId,
      project: input.projectId,
      workspace: input.workspaceRoot
    },
    runtime: {
      model: input.getModel(),
      provider: input.getProviderId()
    },
    boundary: {
      modelTurn: false,
      runsShell: false,
      network: false,
      browserLaunch: false,
      readsSecrets: false,
      writes: false,
      startsServer: false
    },
    capability: buildExternalPlatformCapability(spec),
    localAction: buildExternalPlatformLocalAction(spec, parsed.args),
    ...(workflow !== undefined ? { workflow } : {}),
    ...(workflowPlan !== undefined ? { workflowPlan } : {}),
    ...(integrationSetup !== undefined ? { integrationSetup } : {}),
    ...(continuationSetup !== undefined ? { continuationSetup } : {}),
    ...(onboardingFlow !== undefined ? { onboardingFlow } : {}),
    ...(teamOnboarding !== undefined ? { teamOnboarding } : {}),
    commands: {
      local: spec.local,
      external: spec.external
    },
    next: spec.next
  };
}

function buildExternalPlatformWorkflowPlan(
  spec: ExternalPlatformCommandSpec,
  parsed: ParsedExternalPlatformArgs & { readonly ok: true }
): ExternalPlatformWorkflowPlan | undefined {
  if (spec.category !== "cloud-workflow" || spec.requiresHostedBackend === true) {
    return undefined;
  }
  const fallbackPlanSpec: ExternalPlatformWorkflowPlanSpec = {
    localCommands: spec.local,
    verifyCommands: spec.next,
    recoverCommands: ["/handoff --json"]
  };
  const planSpec = EXTERNAL_PLATFORM_WORKFLOW_PLAN_SPECS[spec.name] ?? fallbackPlanSpec;
  const localCommands = materializeExternalPlatformWorkflowCommands(planSpec.localCommands, parsed.args);
  const handoffCommands = materializeExternalPlatformWorkflowCommands(
    planSpec.handoffCommands ?? DEFAULT_CLOUD_WORKFLOW_HANDOFF_COMMANDS,
    parsed.args
  );
  const verifyCommands = materializeExternalPlatformWorkflowCommands(planSpec.verifyCommands, parsed.args);
  const recoverCommands = materializeExternalPlatformWorkflowCommands(planSpec.recoverCommands, parsed.args);
  const next = materializeExternalPlatformWorkflowCommands(planSpec.next ?? spec.next, parsed.args);
  return {
    protocol: EXTERNAL_PLATFORM_WORKFLOW_PLAN_PROTOCOL,
    status: "workflow-equivalent",
    sourceCommand: spec.name,
    invokedAs: parsed.token,
    category: "cloud-workflow",
    requestedArgs: parsed.args,
    requestedPrompt: parsed.args.join(" "),
    argumentPolicy: externalPlatformWorkflowPlanArgumentPolicy(planSpec, parsed.args),
    localCommands,
    handoffCommands,
    verifyCommands,
    recoverCommands,
    next,
    safety: {
      receiptOnly: true,
      executesCommands: false,
      modelTurn: false,
      runsShell: false,
      network: false,
      browserLaunch: false,
      readsSecrets: false,
      writes: false,
      startsServer: false,
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noBrowserLaunch: true,
      noSecretReads: true,
      noWrites: true,
      noServerStart: true
    }
  };
}

function materializeExternalPlatformWorkflowCommands(
  commands: readonly string[],
  requestedArgs: readonly string[]
): readonly string[] {
  return commands.map((command) => {
    if (requestedArgs.length === 0 || !externalPlatformWorkflowCommandCanUseRequestedArgs(command)) {
      return command;
    }
    return fillExternalPlatformWorkflowCommandTemplate(command, requestedArgs);
  });
}

function externalPlatformWorkflowPlanArgumentPolicy(
  planSpec: ExternalPlatformWorkflowPlanSpec,
  requestedArgs: readonly string[]
): ExternalPlatformWorkflowPlanArgumentPolicy {
  if (requestedArgs.length === 0) {
    return "none";
  }
  const planCommands = [
    ...planSpec.localCommands,
    ...(planSpec.handoffCommands ?? DEFAULT_CLOUD_WORKFLOW_HANDOFF_COMMANDS),
    ...planSpec.verifyCommands,
    ...planSpec.recoverCommands,
    ...(planSpec.next ?? [])
  ];
  return planCommands.some((command) => externalPlatformWorkflowCommandCanUseRequestedArgs(command))
    ? "filled-template"
    : "inspect-requested-args";
}

function fillExternalPlatformWorkflowCommandTemplate(template: string, requestedArgs: readonly string[]): string {
  const value = requestedArgs.join(" ");
  return template
    .replace(/<([^>]+)>/g, (match, placeholder: string) =>
      externalPlatformWorkflowPlaceholderAcceptsRequestedArgs(placeholder) ? value : match
    )
    .replace(/\[([^\]]+)\]/g, (match, placeholder: string) =>
      externalPlatformWorkflowPlaceholderAcceptsRequestedArgs(placeholder) ? value : match
    );
}

function externalPlatformWorkflowCommandCanUseRequestedArgs(command: string): boolean {
  return Array.from(command.matchAll(/<([^>]+)>|\[([^\]]+)\]/g)).some((match) =>
    externalPlatformWorkflowPlaceholderAcceptsRequestedArgs(match[1] ?? match[2] ?? "")
  );
}

function externalPlatformWorkflowPlaceholderAcceptsRequestedArgs(placeholder: string): boolean {
  return [
    "argument",
    "args",
    "condition",
    "description",
    "goal",
    "note",
    "pr",
    "problem",
    "prompt",
    "question",
    "scope",
    "skill goal",
    "target",
    "task"
  ].includes(placeholder.trim().toLowerCase());
}

function buildExternalPlatformOnboardingFlow(
  spec: ExternalPlatformCommandSpec
): ExternalPlatformOnboardingFlow | undefined {
  if (spec.name === "/powerup") {
    return {
      protocol: ONBOARDING_FLOW_PROTOCOL,
      kind: "first-run",
      status: "receipt-only",
      command: "/powerup",
      hostedFlowStarted: false,
      browserOpened: false,
      workspaceMutation: false,
      tokenRead: false,
      modelTurn: false,
      steps: [
        { id: "quickstart", label: "Open the terminal quickstart", command: "/quickstart --json", required: true },
        { id: "instructions", label: "Load project instructions", command: "/instructions --json", required: true },
        { id: "onboarding", label: "Open the first-run setup path", command: "/onboarding --json", required: true },
        { id: "questions", label: "Review setup questions", command: "/setup questions --json", required: true },
        { id: "bootstrap", label: "Create no-secret answer template", command: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, required: true },
        { id: "plan", label: "Preview answer-file setup", command: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, required: true },
        { id: "apply", label: "Apply reviewed setup", command: CHAT_SETUP_APPLY_COMMAND, required: true },
        { id: "check", label: "Check setup posture", command: CHAT_SETUP_CHECK_COMMAND, required: true },
        { id: "terminal", label: "Confirm terminal UX controls", command: "/terminal-setup --json", required: true },
        { id: "verify", label: "Verify readiness", command: CHAT_SETUP_VERIFY_COMMAND, required: true },
        { id: "readiness", label: "Inspect release readiness", command: "/readiness --json", required: true }
      ],
      verification: [CHAT_SETUP_CHECK_COMMAND, CHAT_SETUP_VERIFY_COMMAND, "/setup smoke --json", "/readiness --json", "/workflow m1 --json"],
      externalSteps: ["use your provider's powerup or account onboarding outside chat, if it offers one"],
      next: [
        "/quickstart --json",
        "/instructions --json",
        "/onboarding --json",
        "/setup next --json",
        "/setup questions --json",
        CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
        CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
        CHAT_SETUP_APPLY_COMMAND,
        CHAT_SETUP_CHECK_COMMAND,
        CHAT_SETUP_VERIFY_COMMAND,
        "/terminal-setup --json",
        "/readiness --json"
      ]
    };
  }
  if (spec.name === "/team-onboarding") {
    return {
      protocol: ONBOARDING_FLOW_PROTOCOL,
      kind: "team",
      status: "receipt-only",
      command: "/team-onboarding",
      hostedFlowStarted: false,
      browserOpened: false,
      workspaceMutation: false,
      tokenRead: false,
      modelTurn: false,
      steps: [
        { id: "questions", label: "Share setup questionnaire", command: "/setup questions --json", required: true },
        { id: "bootstrap", label: "Create no-secret answer template", command: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, required: true },
        { id: "components", label: "Show wired chat components", command: "/components --json", required: true },
        { id: "handoff", label: "Create engineer handoff", command: "/handoff --json", required: true },
        { id: "sessions", label: "List resumable sessions", command: "/sessions --json", required: false }
      ],
      verification: ["/setup verify --json", "/components --json", "/handoff --json"],
      externalSteps: ["use your provider's team onboarding outside chat, if it offers one"],
      next: ["/setup questions --json", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "/components --json", "/handoff --json"]
    };
  }
  return undefined;
}

function buildExternalPlatformContinuationSetup(
  input: ExternalPlatformSlashCommandInput,
  spec: ExternalPlatformCommandSpec,
  parsed: ParsedExternalPlatformArgs & { readonly ok: true }
): ExternalPlatformContinuationSetup | undefined {
  const base = externalPlatformContinuationBase(input, spec);
  if (spec.name === "/desktop") {
    return {
      protocol: SESSION_CONTINUATION_PROTOCOL,
      kind: "desktop",
      status: "receipt-only",
      command: "/desktop",
      ...base,
      transferStarted: false,
      browserOpened: false,
      qrPrinted: false,
      socketOpened: false,
      workspaceMutation: false,
      tokenRead: false,
      modelTurn: false,
      localPreparation: ["/export --json", "/handoff --json", "/sessions --json"],
      externalSteps: ["open the desktop app outside this terminal", "import or paste the exported handoff when the host app supports it"],
      verification: ["/status --json", "/sessions --json", "/handoff --json"],
      next: ["/export --json", "/handoff --json", "/sessions --json"]
    };
  }
  if (spec.name === "/teleport") {
    return {
      protocol: SESSION_CONTINUATION_PROTOCOL,
      kind: "teleport",
      status: "receipt-only",
      command: "/teleport",
      ...base,
      transferStarted: false,
      browserOpened: false,
      qrPrinted: false,
      socketOpened: false,
      workspaceMutation: false,
      tokenRead: false,
      modelTurn: false,
      localPreparation: ["/sessions --json", "/handoff --json", "/copy-context --json"],
      externalSteps: ["open your provider's teleport or import flow outside chat, if it offers one", "choose or paste the handoff package in the target session"],
      verification: ["/sessions --json", "/status --json"],
      next: ["/sessions --json", "/handoff --json", "/copy-context --json"]
    };
  }
  if (spec.name === "/remote-control") {
    return {
      protocol: SESSION_CONTINUATION_PROTOCOL,
      kind: "remote-control",
      status: "receipt-only",
      command: "/remote-control",
      ...base,
      transferStarted: false,
      browserOpened: false,
      qrPrinted: false,
      socketOpened: false,
      workspaceMutation: false,
      tokenRead: false,
      modelTurn: false,
      localPreparation: ["/realtime --json", `/realtime attach ${slashCommandArg(input.sessionId)} --server <server> --json`, "/tasks --json", "/handoff --json"],
      externalSteps: ["use your provider's remote-control feature outside chat, if it offers one", "attach using the host-provided URL or app flow"],
      verification: ["/realtime --json", "/tasks --json", "/sessions --json"],
      next: ["/realtime --json", `/realtime attach ${slashCommandArg(input.sessionId)} --server <server> --json`, "/tasks --json", "/handoff --json"]
    };
  }
  if (spec.name === "/mobile") {
    return {
      protocol: SESSION_CONTINUATION_PROTOCOL,
      kind: "mobile",
      status: "receipt-only",
      command: "/mobile",
      ...base,
      transferStarted: false,
      browserOpened: false,
      qrPrinted: false,
      socketOpened: false,
      workspaceMutation: false,
      tokenRead: false,
      modelTurn: false,
      localPreparation: ["/copy-context --json", "/export --json", "/handoff --json"],
      externalSteps: ["open the mobile app outside this terminal", "scan or paste the handoff outside chat when the host app supports it"],
      verification: ["/sessions --json", "/handoff --json"],
      next: ["/copy-context --json", "/export --json", "/handoff --json"]
    };
  }
  if (spec.name === "/remote") {
    const remoteEndpoint = parsed.args.join(" ").trim();
    const remoteAttachCommand = `/realtime attach ${slashCommandArg(input.sessionId)} --server ${remoteEndpoint.length > 0 ? slashCommandArg(remoteEndpoint) : "<server>"} --json`;
    return {
      protocol: SESSION_CONTINUATION_PROTOCOL,
      kind: "remote",
      status: "receipt-only",
      command: "/remote",
      ...base,
      ...(remoteEndpoint.length > 0 ? { remoteEndpoint } : {}),
      remoteAttachCommand,
      transferStarted: false,
      browserOpened: false,
      qrPrinted: false,
      socketOpened: false,
      workspaceMutation: false,
      tokenRead: false,
      modelTurn: false,
      localPreparation: ["/realtime --json", remoteAttachCommand, "/remote-control --json", "/handoff --json", "/sessions --json"],
      externalSteps: ["start or choose the remote app-server outside this receipt", "run the explicit realtime attach command when you are ready"],
      verification: ["/realtime --json", "/sessions --json"],
      next: [remoteAttachCommand, "/realtime --json", "/remote-control --json", "/handoff --json"]
    };
  }
  if (spec.name === "/unarchive") {
    const targetSessionId = parsed.args.join(" ").trim();
    const targetResumeCommand = `/resume ${targetSessionId.length > 0 ? slashCommandArg(targetSessionId) : "<session>"} --json`;
    return {
      protocol: SESSION_CONTINUATION_PROTOCOL,
      kind: "unarchive",
      status: "receipt-only",
      command: "/unarchive",
      ...base,
      ...(targetSessionId.length > 0 ? { targetSessionId } : {}),
      targetResumeCommand,
      transferStarted: false,
      browserOpened: false,
      qrPrinted: false,
      socketOpened: false,
      workspaceMutation: false,
      tokenRead: false,
      modelTurn: false,
      localPreparation: ["/sessions --json", targetResumeCommand, "/fork --json"],
      externalSteps: ["restore archived sessions outside chat only if the host has a separate archive store"],
      verification: ["/sessions --json", "/status --json"],
      next: ["/sessions --json", targetResumeCommand]
    };
  }
  return undefined;
}

function externalPlatformContinuationBase(
  input: ExternalPlatformSlashCommandInput,
  spec: ExternalPlatformCommandSpec
) {
  return {
    aliases: spec.aliases ?? [],
    currentSessionId: input.sessionId,
    currentProjectId: input.projectId,
    workspaceRoot: input.workspaceRoot,
    resumableSessionsCommand: "/sessions --json" as const,
    currentResumeCommand: `/resume ${slashCommandArg(input.sessionId)} --json`,
    handoffCommand: "/handoff --json" as const,
    exportCommand: "/export --json" as const,
    copyContextCommand: "/copy-context --json" as const
  };
}

function slashCommandArg(value: string): string {
  return /^[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]+$/.test(value) ? value : JSON.stringify(value);
}

function buildExternalPlatformIntegrationSetup(
  spec: ExternalPlatformCommandSpec,
  parsed: ParsedExternalPlatformArgs & { readonly ok: true }
): ExternalPlatformIntegrationSetup | undefined {
  if (spec.name !== "/messaging-setup") {
    return undefined;
  }
  return {
    protocol: MESSAGING_APP_SETUP_PROTOCOL,
    providerKind: "messaging-app",
    connectionState: "disconnected",
    status: "external-action-required",
    command: "/messaging-setup",
    invokedAs: parsed.token,
    setupStarted: false,
    oauthStarted: false,
    browserOpened: false,
    workspaceMutation: false,
    tokenRead: false,
    modelTurn: false,
    localPreparation: [
      "/copy-context --json",
      "/handoff --json",
      "/channels --json"
    ],
    externalSteps: [
      "open the chosen messaging app OAuth/install flow outside this terminal",
      "approve the workspace and channel scopes in the messaging provider",
      "return to chat and verify channels/notifications"
    ],
    verification: [
      "/channels --json",
      "/notifications --json",
      "/apps --json"
    ],
    next: [
      "/copy-context --json",
      "/handoff --json",
      "/channels --json",
      "/notifications --json"
    ]
  };
}

function buildExternalPlatformLocalAction(
  spec: ExternalPlatformCommandSpec,
  requestedArgs: readonly string[]
): ExternalPlatformLocalAction {
  const template = chooseExternalPlatformLocalActionTemplate(spec.local, requestedArgs);
  const fillable = externalPlatformLocalActionTemplateHasPlaceholder(template);
  const command = fillable && requestedArgs.length > 0
    ? fillExternalPlatformLocalActionTemplate(template, requestedArgs)
    : template;
  return {
    status: "available",
    kind: externalPlatformLocalActionKind(command),
    command,
    template,
    usesRequestedArgs: fillable && requestedArgs.length > 0,
    argumentPolicy: fillable && requestedArgs.length > 0
      ? "filled-template"
      : requestedArgs.length > 0 ? "inspect-requested-args" : "none",
    executesInReceipt: false,
    modelTurn: false
  };
}

function chooseExternalPlatformLocalActionTemplate(
  local: readonly string[],
  requestedArgs: readonly string[]
): string {
  if (requestedArgs.length > 0) {
    const fillable = local.find((candidate) => externalPlatformLocalActionTemplateHasPlaceholder(candidate));
    if (fillable !== undefined) {
      return fillable;
    }
  }
  return local[0] ?? "/platforms --json";
}

function externalPlatformLocalActionTemplateHasPlaceholder(template: string): boolean {
  return /<[^>]+>|\[[^\]]+\]/.test(template);
}

function fillExternalPlatformLocalActionTemplate(template: string, requestedArgs: readonly string[]): string {
  const value = requestedArgs.join(" ");
  return template
    .replace(/<[^>]+>/g, value)
    .replace(/\[[^\]]+\]/g, value);
}

function externalPlatformLocalActionKind(command: string): ExternalPlatformLocalActionKind {
  if (command.startsWith("/")) {
    return "slash-command";
  }
  if (command.startsWith("@")) {
    return "composer-input";
  }
  return "host-command";
}

function buildExternalPlatformCapability(spec: ExternalPlatformCommandSpec): ExternalPlatformCapability {
  const status = externalPlatformCapabilityStatus(spec);
  const reason = externalPlatformCapabilityReason(spec);
  return {
    status,
    connectionState: externalPlatformConnectionState(spec),
    reason,
    localAvailable: spec.local.length > 0,
    externalActionRequired: status === "external-action-required",
    futureIntegration: status === "workflow-equivalent-available",
    localAlternatives: spec.local,
    externalActions: spec.external,
    inspect: spec.next,
    operatorAction: externalPlatformOperatorAction(spec),
    safety: {
      noSideEffects: true,
      noModelTurn: true,
      noShell: true,
      noNetwork: true,
      noBrowserLaunch: true,
      noSecretReads: true,
      noWrites: true,
      noServerStart: true
    }
  };
}

function externalPlatformConnectionState(spec: ExternalPlatformCommandSpec): ExternalPlatformConnectionState {
  if (spec.requiresHostedBackend === true) {
    return "disconnected";
  }
  const category = spec.category;
  if (category === "account" || category === "integration") {
    return "disconnected";
  }
  if (category === "cloud-workflow") {
    return "next-action";
  }
  return "connected";
}

function externalPlatformCapabilityStatus(spec: ExternalPlatformCommandSpec): ExternalPlatformCapabilityStatus {
  if (spec.requiresHostedBackend === true) {
    return "external-action-required";
  }
  const category = spec.category;
  if (category === "cloud-workflow") {
    return "workflow-equivalent-available";
  }
  if (category === "account" || category === "integration") {
    return "external-action-required";
  }
  return "local-alternative-available";
}

function externalPlatformCapabilityReason(spec: ExternalPlatformCommandSpec): string {
  if (spec.requiresHostedBackend === true) {
    return "Hosted/cloud backend support is not available in this chat build; this command is compatibility inventory only and is not registered as end-user slash UX.";
  }
  const category = spec.category;
  if (category === "cloud-workflow") {
    return "Omega exposes local planning/background/task equivalents; hosted automation is not started by this chat receipt.";
  }
  if (category === "account") {
    return "Billing, account, and privacy changes must be completed outside terminal chat; local commands inspect posture only.";
  }
  if (category === "integration") {
    return "OAuth, browser, plugin, or provider setup must happen outside terminal chat; local commands inspect posture only.";
  }
  if (category === "continue-session") {
    return "This terminal can export, resume, or package local continuation artifacts without opening hosted app surfaces.";
  }
  return "This command is represented as local Omega terminal alternatives without mutating the running chat session.";
}

function externalPlatformOperatorAction(spec: ExternalPlatformCommandSpec): string {
  if (spec.requiresHostedBackend === true) {
    return "Use the external provider workflow only when configured; Omega will not start this hosted workflow from chat.";
  }
  const category = spec.category;
  if (category === "cloud-workflow") {
    return "Choose a listed local workflow command, or configure the hosted workflow outside chat.";
  }
  if (category === "account" || category === "integration") {
    return "Run a listed inspection command, then perform any account or integration change outside chat.";
  }
  return "Run a listed local command when you want to continue with Omega terminal behavior.";
}

type ParsedExternalPlatformArgs =
  | { readonly ok: true; readonly token: string; readonly json: boolean; readonly args: readonly string[] }
  | { readonly ok: false; readonly token: string; readonly json: boolean; readonly args: string; readonly reason: "unexpected-arguments" | "invalid-value" | "missing-arguments" };

function parseExternalPlatformArgs(
  line: string,
  globalJson: boolean,
  spec: ExternalPlatformCommandSpec
): ParsedExternalPlatformArgs {
  const token = slashToken(line) || spec.name;
  const rawArgs = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(rawArgs, globalJson);
  if (spec.argumentMode.kind === "none" && control.bodyArgs.length > 0) {
    return { ok: false, token, json: control.json, args: rawArgs.join(" "), reason: "unexpected-arguments" };
  }
  if (spec.argumentMode.kind === "optional-enum") {
    if (control.bodyArgs.length > 1) {
      return { ok: false, token, json: control.json, args: rawArgs.join(" "), reason: "unexpected-arguments" };
    }
    const value = control.bodyArgs[0];
    if (value !== undefined && !spec.argumentMode.values.includes(value)) {
      return { ok: false, token, json: control.json, args: rawArgs.join(" "), reason: "invalid-value" };
    }
  }
  if (spec.argumentMode.kind === "required-freeform" && control.bodyArgs.length === 0
    && formatRetiredChatCommandLine(spec.name, token) === undefined) {
    return { ok: false, token, json: control.json, args: rawArgs.join(" "), reason: "missing-arguments" };
  }
  return { ok: true, token, json: control.json, args: control.bodyArgs };
}

function parseJsonControlArgs(
  args: readonly string[],
  globalJson: boolean
): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = globalJson;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}

function formatExternalPlatformInventoryReceipt(receipt: ExternalPlatformInventoryReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ externalPlatformInventory: receipt })}\n`;
  }
  const filters = [
    receipt.filters.query !== undefined ? `query=${receipt.filters.query}` : undefined,
    receipt.filters.category !== undefined ? `category=${receipt.filters.category}` : undefined,
    receipt.filters.capabilityStatus !== undefined ? `status=${receipt.filters.capabilityStatus}` : undefined,
    receipt.filters.includeCompatibility === true ? "compatibility=included" : undefined
  ].filter((value): value is string => value !== undefined);
  const rows = receipt.commands.map((command) => {
    const workflow = command.workflowPlan === undefined
      ? ""
      : ` | workflow ${formatExternalPlatformWorkflowCommands(command.workflowPlan.localCommands)}`;
    const marker = command.backend.requiresHostedBackend
      ? "not-available/backend-unavailable/not-registered"
      : command.inventoryOnly
        ? "native-inventory-only"
      : "registered-receipt";
    return `    ${command.command.padEnd(18)} ${command.category.padEnd(16)} ${command.capability.status} ${marker} -> ${command.capability.inspect.join(" | ")} | action ${command.localAction.command}${workflow}`;
  });
  return [
    "",
    `  platform compatibility inventory (${receipt.status}):`,
    `    mode        : ${receipt.mode}`,
    ...(receipt.workflow !== undefined ? [`    workflow    : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    commands    : ${receipt.summary.visible}/${receipt.summary.commands} visible · aliases=${receipt.summary.aliases} · compatibility hidden=${receipt.summary.compatibilityOnlyHidden}`,
    `    parity      : ${receipt.parityCoverage.source.label} ${receipt.parityCoverage.covered}/${receipt.parityCoverage.total} covered · ${formatParityEquivalents(receipt.parityCoverage)} · missing=${receipt.parityCoverage.missing} (${receipt.parityCoverage.behaviourCounts["guidance-only"]} guidance-only, ${receipt.parityCoverage.behaviourCounts["not-available"]} not available in this release)`,
    `    sources     : ${receipt.parityCoverage.sources.map((source) => source.label).join(", ")}`,
    `    ux parity   : ${receipt.parityCoverage.terminalUxParity.status} · ${receipt.parityCoverage.terminalUxParity.rows.map((row) => row.id).join(", ")}`,
    `    filters     : ${filters.length > 0 ? filters.join(" · ") : "none"}`,
    "    backend     : hosted/cloud features are not available in this release and are hidden unless explicitly requested",
    "    boundary    : no model turn | no shell | no network | no browser launch | no secret reads | no writes",
    "    commands:",
    ...(rows.length > 0 ? rows : ["    none"]),
    `    next        : ${receipt.next.join(" | ")}`,
    ""
  ].join("\n");
}

function formatExternalPlatformParityCoverage(receipt: ExternalPlatformParityCoverage, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ externalPlatformParity: receipt })}\n`;
  }
  const filters = [
    receipt.filters.query !== undefined ? `query=${receipt.filters.query}` : undefined,
    receipt.filters.coverage !== undefined ? `coverage=${receipt.filters.coverage}` : undefined,
    receipt.filters.includeCompatibility === true ? "compatibility=included" : undefined
  ].filter((value): value is string => value !== undefined);
  const rows = receipt.rows.map((row) => {
    const backend = row.backend.requiresHostedBackend
      ? " · not-available/backend-unavailable"
      : "";
    const behaviour = row.behaviour === "runs" ? "" : ` · ${row.behaviour === "guidance-only" ? "guidance-only" : "not available in this release"}`;
    return `    ${row.externalCommand.padEnd(18)} ${row.coverage.padEnd(19)} -> ${row.omegaCommand} · ${row.note}${behaviour}${backend}`;
  });
  const terminalUxRows = receipt.terminalUxParity.rows.map((row) =>
    `    ${row.id.padEnd(25)} ${row.status} -> ${row.omegaCommands.join(" | ")}`
  );
  return [
    "",
    `  platform command parity (${receipt.status}):`,
    `    mode        : ${receipt.mode}`,
    ...(receipt.workflow !== undefined ? [`    workflow    : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    source      : ${receipt.source.label} (${receipt.source.retrievedAt})`,
    `    sources     : ${receipt.sources.map((source) => source.label).join(", ")}`,
    `    coverage    : ${receipt.covered}/${receipt.total} covered · ${formatParityEquivalents(receipt)} · missing=${receipt.missing} (${receipt.behaviourCounts["guidance-only"]} guidance-only, ${receipt.behaviourCounts["not-available"]} not available in this release) · visible=${receipt.visible} · compatibility hidden=${receipt.compatibilityOnlyHidden}`,
    `    rule        : ${receipt.coverageRule}`,
    `    ux parity   : ${receipt.terminalUxParity.status} · next ${receipt.terminalUxParity.next.join(" | ")}`,
    `    filters     : ${filters.length > 0 ? filters.join(" · ") : "none"}`,
    "    backend     : hosted/cloud features are not available in this release and are hidden unless explicitly requested",
    "    boundary    : no runtime fetch | no model turn | no shell | no network | no writes",
    "    terminal UX:",
    ...terminalUxRows,
    "    commands:",
    ...(rows.length > 0 ? rows : ["    none"]),
    ""
  ].join("\n");
}

function formatExternalPlatformReceipt(receipt: ExternalPlatformReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ externalPlatform: receipt })}\n`;
  }
  return [
    "",
    `  ${receipt.command} (${receipt.status}):`,
    `    mode        : ${receipt.mode}`,
    `    invoked     : ${receipt.invokedAs}${receipt.requestedArgs.length > 0 ? ` ${receipt.requestedArgs.join(" ")}` : ""}`,
    ...(receipt.workflow !== undefined ? [`    workflow    : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    purpose     : ${receipt.purpose}`,
    `    capability  : ${receipt.capability.status} - ${receipt.capability.reason}`,
    `    action      : ${formatExternalPlatformLocalAction(receipt.localAction)}`,
    ...(receipt.workflowPlan !== undefined
      ? [
          `    workflow   : ${formatExternalPlatformWorkflowCommands(receipt.workflowPlan.localCommands)}`,
          `    handoff    : ${formatExternalPlatformWorkflowCommands(receipt.workflowPlan.handoffCommands)}`,
          `    verify     : ${formatExternalPlatformWorkflowCommands(receipt.workflowPlan.verifyCommands)}`,
          `    recover    : ${formatExternalPlatformWorkflowCommands(receipt.workflowPlan.recoverCommands)}`
        ]
      : []),
    ...(receipt.integrationSetup !== undefined
      ? [`    setup       : ${receipt.integrationSetup.providerKind} ${receipt.integrationSetup.connectionState}/${receipt.integrationSetup.status}; verify ${receipt.integrationSetup.verification.join(" | ")}`]
      : []),
    ...(receipt.continuationSetup !== undefined
      ? [`    continue    : ${receipt.continuationSetup.kind}; prepare ${receipt.continuationSetup.localPreparation.join(" | ")}`]
      : []),
    ...(receipt.onboardingFlow !== undefined
      ? [`    onboarding  : ${receipt.onboardingFlow.kind}; next ${receipt.onboardingFlow.next.join(" | ")}`]
      : []),
    ...(receipt.teamOnboarding !== undefined ? formatTeamOnboardingInventory(receipt.teamOnboarding) : []),
    `    session     : ${receipt.session.id} | project=${receipt.session.project}`,
    "    boundary    : no model turn | no shell | no network | no browser launch | no secret reads | no writes",
    `    local       : ${receipt.commands.local.join(" | ")}`,
    `    external    : ${receipt.commands.external.join(" | ")}`,
    `    next        : ${receipt.next.join(" | ")}`,
    ""
  ].join("\n");
}

function formatTeamOnboardingInventory(inventory: TeamOnboardingInventory): readonly string[] {
  const skillRows = inventory.skills.map((skill) =>
    `    skill       : ${skill.name} — ${skill.description} (${skill.scope})${skill.connectors.length > 0 ? ` · ${skill.connectors.join(", ")}` : ""}`
  );
  const workflowRows = inventory.workflows.map((workflow) =>
    `    workflow    : ${workflow.command ?? `/${workflow.name}`} — ${workflow.description} (${workflow.scope})${workflow.connectors.length > 0 ? ` · ${workflow.connectors.join(", ")}` : ""}`
  );
  const connectorRows = inventory.connectors.map((connector) =>
    `    connector   : ${connector.label} (${connector.id}) — ${connector.connected ? "connected" : `missing; ${connector.connectCommand}`}; referenced by ${connector.referencedBy.join(", ")}`
  );
  return [
    `    team setup  : ${inventory.skills.length} skill${inventory.skills.length === 1 ? "" : "s"} · ${inventory.workflows.length} workflow${inventory.workflows.length === 1 ? "" : "s"}`,
    ...(skillRows.length > 0 ? skillRows : ["    skill       : none found"]),
    ...(workflowRows.length > 0 ? workflowRows : ["    workflow    : none found"]),
    ...(connectorRows.length > 0 ? connectorRows : ["    connector   : none referenced"]),
    `    try first  : ${inventory.tryFirst}`
  ];
}

function formatExternalPlatformLocalAction(action: ExternalPlatformLocalAction): string {
  return `${action.command} (${action.kind}, ${externalPlatformLocalActionArgumentLabel(action)}, not executed)`;
}

function formatExternalPlatformWorkflowCommands(commands: readonly string[]): string {
  return commands.join(" -> ");
}

function externalPlatformLocalActionArgumentLabel(action: ExternalPlatformLocalAction): string {
  if (action.argumentPolicy === "filled-template") {
    return "args filled";
  }
  if (action.argumentPolicy === "inspect-requested-args") {
    return "inspect requested args";
  }
  return "no args";
}

function externalPlatformUsage(spec: ExternalPlatformCommandSpec): string {
  if (spec.aliases !== undefined && spec.aliases.length > 0) {
    return [externalPlatformPrimaryUsage(spec), ...spec.aliases.map((alias) => `${alias}${externalPlatformArgumentUsage(spec.argumentMode)} [--json]`)].join(" | ");
  }
  return externalPlatformPrimaryUsage(spec);
}

function externalPlatformPrimaryUsage(spec: ExternalPlatformCommandSpec): string {
  return `${spec.name}${externalPlatformArgumentUsage(spec.argumentMode)} [--json]`;
}

function externalPlatformArgumentUsage(argumentMode: ExternalPlatformArgumentMode): string {
  if (argumentMode.kind === "optional-enum") {
    return ` [${argumentMode.values.join("|")}]`;
  }
  if (argumentMode.kind === "required-freeform") {
    return " <argument>";
  }
  if (argumentMode.kind === "freeform") {
    return " [args...]";
  }
  return "";
}

function externalPlatformArgumentModeLabel(argumentMode: ExternalPlatformArgumentMode): string {
  if (argumentMode.kind === "optional-enum") {
    return `optional-enum:${argumentMode.values.join("|")}`;
  }
  return argumentMode.kind;
}

function formatExternalPlatformArgumentError(
  line: string,
  parsed: ParsedExternalPlatformArgs & { readonly ok: false },
  spec: ExternalPlatformCommandSpec,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const detail = parsed.reason === "missing-arguments"
    ? "missing required argument"
    : parsed.reason === "invalid-value"
    ? `expected ${spec.argumentMode.kind === "optional-enum" ? spec.argumentMode.values.join("|") : "a supported value"}`
    : "expected no extra arguments";
  const valid = spec.argumentMode.kind === "optional-enum"
    ? ["--json", ...spec.argumentMode.values]
    : spec.argumentMode.kind === "required-freeform"
      ? ["<argument>", "--json"]
    : ["--json"];
  const examples = [
    spec.argumentMode.kind === "required-freeform" ? `${parsed.token} <argument> --json` : `${parsed.token} --json`,
    ...(spec.argumentMode.kind === "optional-enum" ? [`${parsed.token} ${spec.argumentMode.values[0]} --json`] : [])
  ];
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: parsed.token,
    reason: parsed.reason === "missing-arguments" ? "missing-arguments" : "invalid-arguments",
    ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
    detail,
    valid,
    examples,
    next: {
      help: `/help ${spec.name.slice(1)}`,
      commandsJson: `/commands ${spec.name.slice(1)} --json`
    },
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${parsed.token} ${detail}.`,
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    `  Try: ${examples.join(" | ")}`,
    `  Search: /help ${spec.name.slice(1)}`,
    ""
  ].join("\n");
}

function formatExternalPlatformInventoryArgumentError(
  line: string,
  parsed: ParsedExternalPlatformInventoryArgs & { readonly ok: false },
  workflow?: ChatWorkflowCockpitSummary
): string {
  const detail = parsed.reason === "missing-filter-value"
    ? `missing value for ${parsed.flag ?? "filter"}`
    : parsed.reason === "invalid-category"
      ? `expected category ${EXTERNAL_PLATFORM_CATEGORIES.join("|")}`
      : parsed.reason === "invalid-status"
        ? `expected status ${EXTERNAL_PLATFORM_CAPABILITY_STATUSES.join("|")}`
        : parsed.reason === "invalid-coverage"
          ? "expected coverage native|native-alias|posture|workflow-equivalent"
        : `unknown flag ${parsed.flag ?? ""}`.trim();
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: parsed.token,
    reason: parsed.reason === "missing-filter-value" ? "missing-arguments" : "invalid-arguments",
    ...(parsed.flag !== undefined ? { flag: parsed.flag } : {}),
    ...(parsed.value !== undefined ? { value: parsed.value } : {}),
    detail,
    valid: [
      "--json",
      "--category",
      ...EXTERNAL_PLATFORM_CATEGORIES,
      "--status",
      ...EXTERNAL_PLATFORM_CAPABILITY_STATUSES,
      "--include-compat",
      "--include-compatibility",
      "--compat",
      "--parity",
      "--coverage",
      "native",
      "native-alias",
      "posture",
      "workflow-equivalent"
    ],
    examples: [
      `${parsed.token} --json`,
      `${parsed.token} --include-compat --json`,
      `${parsed.token} --parity --json`,
      `${parsed.token} --coverage posture --json`,
      `${parsed.token} --category integration --json`,
      `${parsed.token} --status external-action-required --json`
    ],
    next: {
      help: "/help platforms",
      commandsJson: "/commands platforms --json"
    },
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (parsed.json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${parsed.token} ${detail}.`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    `  Try: ${error.examples.join(" | ")}`,
    "  Search: /help platforms",
    ""
  ].join("\n");
}

/** What serves a workflow-equivalent row: the Omega command its row maps to. */
export interface ExternalPlatformParityEquivalent {
  readonly externalCommand: string;
  readonly servedBy: string;
}

function parityEquivalent(row: ExternalPlatformParityRow): ExternalPlatformParityEquivalent {
  return { externalCommand: row.externalCommand, servedBy: row.omegaCommand };
}

/** `1 equivalent (/background, served by /background [researcher|coder] <task>)`: counted apart from `covered`. */
function formatParityEquivalents(receipt: Pick<ExternalPlatformParityCoverage, "workflowEquivalent" | "equivalents">): string {
  const served = receipt.equivalents.map((row) => `${row.externalCommand}, served by ${row.servedBy}`).join("; ");
  return `${receipt.workflowEquivalent} equivalent${served.length > 0 ? ` (${served})` : ""}`;
}
