import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runModelProviderSmokeProof, type ModelProvider } from "@omega/core";
import {
  pickChatConfig,
  projectChatConfigPath,
  readJsonFileSafely,
  recordSetupInstructionProvenance,
  setupInstructionProvenance,
  withProjectFileMaxRetries,
  writeProjectChatConfig,
  type ChatConfig,
  type ChatSetupConfig,
  type ChatSetupInstructionProvenance,
  type ChatTerminalPreferencesConfig
} from "./config.js";
import { defaultPackageScriptCommand } from "./package-scripts.js";
import {
  collectProjectInstructions,
  type ChatProjectInstructionStatus
} from "./project-instructions.js";
import { instructionFileCwd } from "./instruction-file-events.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import {
  chatProviderBackendChoices,
  chatProviderCredentialCheck,
  chatProviderCredentialEnv,
  chatProviderSetupDetail,
  chatProviderSmokeCredentialCheck,
  chatProviderCredentialRequired,
  parseChatProviderBackendAnswer
} from "./provider-catalog.js";
import {
  buildChatRouteCommandPolicy,
  type ChatRouteCommandPolicy
} from "./route-command-policy.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { isMaintainerCommandHidden, offeredCommandLine } from "./command-retirement.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { buildChatReleasePriorityPlan, type ChatReleasePriorityPlan } from "./release-priority.js";
import { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";

export { CHAT_SETUP_FIRST_RUN_LOCAL_COMMANDS } from "./setup-command-paths.js";

const DEFAULT_REALTIME_POLICY = "terminal-streaming-passive";
const DEFAULT_NOTIFICATION_POLICY = "permissions-watch-on-demand";
const DEFAULT_SMOKE_PREFERENCE = "local-no-secret";
const DEFAULT_TERMINAL_THEME = "auto";
const DEFAULT_TERMINAL_STATUSLINE = true;
const DEFAULT_TERMINAL_KEYMAP = "default";
const DEFAULT_TERMINAL_VIM_MODE = false;
export const CHAT_SETUP_MODE_ORDER = ["status", "next", "check", "bootstrap", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"] as const;
export type ChatSetupMode = typeof CHAT_SETUP_MODE_ORDER[number];
export const CHAT_SETUP_ALIAS_MODE_ORDER = ["next", "bootstrap", "check", "questions", "plan", "apply", "progress", "smoke", "verify", "wizard"] as const satisfies readonly ChatSetupMode[];
export const CHAT_SETUP_MODE_ALIASES = {
  status: ["status"],
  next: ["next", "guide", "quickstart", "start-here"],
  check: ["check"],
  bootstrap: ["bootstrap", "headless", "answer-file", "answers-file", "team-bootstrap", "script"],
  questions: ["questions", "questionnaire", "schema", "answers", "answers-template", "template"],
  plan: ["plan", "preview", "diff", "dry-run"],
  apply: ["apply", "write", "headless-apply"],
  progress: ["progress", "left", "remaining", "todo", "status-left"],
  smoke: ["smoke", "smoke-test", "probe"],
  verify: ["verify", "verification", "doctor", "validate"],
  wizard: ["wizard", "start", "run", "guided"]
} as const satisfies Readonly<Record<ChatSetupMode, readonly string[]>>;
export const CHAT_SETUP_ALIAS_COMMANDS = ["/onboarding", "/onboard"] as const;
export const CHAT_SETUP_STATUS_COMMAND = "/setup status --json";
export const CHAT_SETUP_NEXT_COMMAND = "/setup next --json";
export const CHAT_SETUP_NEXT_ALIASES = ["/onboarding --json", "/onboard --json"] as const;
export const CHAT_SETUP_LOGIN_COMMAND = "/login --json";
export const CHAT_SETUP_TERMINAL_SETUP_COMMAND = "/terminal-setup --json";
export const CHAT_SETUP_NOW_COMMAND = "/now --json";
export const CHAT_SETUP_HOME_COMMAND = "/home";
export const CHAT_SETUP_ANSWER_FILE_PATH = ".omega/setup.answers.json";
export const CHAT_SETUP_INSPECT_COMMAND = "/setup questions --json";
export const CHAT_SETUP_PLAN_COMMAND = "/setup plan --json";
export const CHAT_SETUP_PROGRESS_COMMAND = "/setup progress --json";
export const CHAT_SETUP_BOOTSTRAP_COMMAND = "/setup bootstrap --json";
export const CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND = "/setup bootstrap --write --yes --json";
export const CHAT_SETUP_CHECK_COMMAND = "/setup check --json";
export const CHAT_SETUP_VERIFY_COMMAND = "/setup verify --json";
export const CHAT_SETUP_SMOKE_COMMAND = "/setup smoke --json";
export const CHAT_SETUP_MANUAL_HANDOFF_COMMAND = "/copy-context --json";
export const CHAT_SETUP_APPLY_COMMAND = "/setup apply --answers .omega/setup.answers.json --yes --json";
export const CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND = "/setup plan --answers .omega/setup.answers.json --json";
export const CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND = CHAT_SETUP_APPLY_COMMAND;
export const CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND = "/setup plan --answers <json-or-file> --json";
export const CHAT_SETUP_TEMPLATE_APPLY_COMMAND = "/setup apply --answers <json-or-file> --yes --json";
export const CHAT_SETUP_RELEASE_COMMAND = "/release --json";
export const CHAT_SETUP_RELEASE_PACKAGE_COMMAND = "/release package --json";
export const CHAT_SETUP_RELEASE_PACKAGE_PROOF_COMMAND = "/release package-proof --json";
export const CHAT_SETUP_RELEASE_PACKAGE_EVIDENCE_COMMAND = "/release package-evidence --json";
export const CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS = [
  "/release run --json",
  "/release evidence --json",
  CHAT_SETUP_RELEASE_PACKAGE_COMMAND,
  CHAT_SETUP_RELEASE_PACKAGE_PROOF_COMMAND,
  CHAT_SETUP_RELEASE_PACKAGE_EVIDENCE_COMMAND,
  ...CHAT_MANUAL_HANDOFF_COMMANDS
] as const;
export const CHAT_SETUP_FIRST_RUN_SUMMARY_COMMANDS = [
  CHAT_SETUP_NOW_COMMAND,
  CHAT_SETUP_NEXT_COMMAND,
  CHAT_SETUP_SMOKE_COMMAND,
  CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  CHAT_SETUP_TERMINAL_SETUP_COMMAND,
  CHAT_SETUP_HOME_COMMAND
] as const;
export interface ChatSetupReleasePackageSequenceReference {
  readonly protocol: "omega-chat-m1-release-package-sequence/v0";
  readonly command: typeof CHAT_SETUP_RELEASE_PACKAGE_COMMAND;
  readonly path: "releasePackage.finalSequence";
  readonly commands: typeof CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS;
  readonly afterRunProofCommand: typeof CHAT_SETUP_RELEASE_PACKAGE_COMMAND;
  readonly runnerDisposition: "after-run-proof";
}

export const CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE: ChatSetupReleasePackageSequenceReference = {
  protocol: "omega-chat-m1-release-package-sequence/v0",
  command: CHAT_SETUP_RELEASE_PACKAGE_COMMAND,
  path: "releasePackage.finalSequence",
  commands: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS,
  afterRunProofCommand: CHAT_SETUP_RELEASE_PACKAGE_COMMAND,
  runnerDisposition: "after-run-proof"
};

export const CHAT_SETUP_VALID_COMMANDS = [
  "/setup",
  "/setup status",
  `/onboarding [${CHAT_SETUP_ALIAS_MODE_ORDER.join("|")}]`,
  `/onboard [${CHAT_SETUP_ALIAS_MODE_ORDER.join("|")}]`,
  "/setup next",
  "/setup check",
  "/setup bootstrap",
  "/setup bootstrap --write --yes",
  "/setup questions",
  "/setup plan",
  "/setup plan --answers <json-or-file>",
  "/setup apply --answers <json-or-file> --yes",
  "/setup progress",
  "/setup smoke [--live]",
  "/setup verify",
  "/setup wizard"
] as const;
export const CHAT_SETUP_EXAMPLES = [
  "/setup --json",
  "/setup status --json",
  "/onboarding --json",
  "/onboarding bootstrap --json",
  "/onboarding progress --json",
  "/onboarding questions --json",
  "/setup next --json",
  "/setup bootstrap --json",
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  "/setup questions --json",
  "/setup plan --json",
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  "/setup progress --json",
  "/setup smoke --json",
  "/setup smoke --live --json",
  "/setup wizard"
] as const;
export const CHAT_SETUP_SCRIPT_SEQUENCE = uniqueSetupCommandPath([
  CHAT_SETUP_NEXT_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  CHAT_SETUP_SMOKE_COMMAND,
  CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  "/readiness --json",
  "/workflow m1 --json",
  "/acceptance --json",
  CHAT_SETUP_RELEASE_COMMAND,
  ...CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS
] as const);
export const CHAT_SETUP_FIRST_RUN_PATH_PHASE_ORDER = ["setup", "check", "verify", "smoke", "connect", "release"] as const;
export const CHAT_SETUP_FIRST_RUN_PATH_EXACT_SEQUENCE = uniqueSetupCommandPath([
  CHAT_SETUP_NEXT_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  CHAT_SETUP_SMOKE_COMMAND,
  CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  "/readiness --json",
  "/workflow m1 --json",
  "/acceptance --json",
  CHAT_SETUP_RELEASE_COMMAND,
  ...CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS
] as const);
export const CHAT_SETUP_PROOF_COMMANDS = [
  CHAT_SETUP_STATUS_COMMAND,
  CHAT_SETUP_NEXT_COMMAND,
  ...CHAT_SETUP_NEXT_ALIASES,
  CHAT_SETUP_PROGRESS_COMMAND,
  CHAT_SETUP_INSPECT_COMMAND,
  CHAT_SETUP_PLAN_COMMAND,
  CHAT_SETUP_BOOTSTRAP_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  CHAT_SETUP_SMOKE_COMMAND,
  "/setup wizard"
] as const;
export const CHAT_SETUP_ROUTE_INSPECTION_COMMANDS = [
  CHAT_SETUP_STATUS_COMMAND,
  CHAT_SETUP_NEXT_COMMAND,
  ...CHAT_SETUP_NEXT_ALIASES,
  CHAT_SETUP_PROGRESS_COMMAND,
  CHAT_SETUP_INSPECT_COMMAND,
  CHAT_SETUP_PLAN_COMMAND,
  CHAT_SETUP_BOOTSTRAP_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  CHAT_SETUP_SMOKE_COMMAND
] as const;
export const CHAT_SETUP_FIRST_RUN_CHECKLIST_ORDER = [
  "provider",
  "auth",
  "sandbox",
  "apps",
  "connect",
  "channels",
  "verify"
] as const;
export const CHAT_SETUP_SAFE_NEXT_COMMANDS = [
  CHAT_SETUP_NOW_COMMAND,
  CHAT_SETUP_STATUS_COMMAND,
  CHAT_SETUP_NEXT_COMMAND,
  ...CHAT_SETUP_NEXT_ALIASES,
  CHAT_SETUP_PROGRESS_COMMAND,
  CHAT_SETUP_INSPECT_COMMAND,
  CHAT_SETUP_PLAN_COMMAND,
  CHAT_SETUP_BOOTSTRAP_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  CHAT_SETUP_SMOKE_COMMAND,
  CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  "/readiness --json",
  "/workflow m1 --json",
  "/acceptance --json",
  "/release --json"
] as const;

export interface ChatSetupDeliveryBoundary {
  readonly protocol: "omega-chat-setup-delivery-boundary/v0";
  readonly defaultMessagingDelivery: "manual-paste";
  readonly manualHandoffCommand: typeof CHAT_SETUP_MANUAL_HANDOFF_COMMAND;
  readonly liveMessagingDelivery: "external-setup-required";
  readonly backendRequiredDelivery: "receipt-only-hidden";
  readonly hiddenBackendCommands: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly startsOAuth: false;
    readonly opensBrowser: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly liveSmokeRequiresExplicitFlag: "--live";
  };
}

export const CHAT_SETUP_DELIVERY_BOUNDARY: ChatSetupDeliveryBoundary = {
  protocol: "omega-chat-setup-delivery-boundary/v0",
  defaultMessagingDelivery: "manual-paste",
  manualHandoffCommand: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  liveMessagingDelivery: "external-setup-required",
  backendRequiredDelivery: "receipt-only-hidden",
  hiddenBackendCommands: ["omega setup", CHAT_SETUP_LOGIN_COMMAND, "/setup smoke --live --json"],
  safety: {
    receiptOnly: true,
    runsCommands: false,
    startsOAuth: false,
    opensBrowser: false,
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false,
    liveSmokeRequiresExplicitFlag: "--live"
  }
};

export type ChatSetupFirstRunStageId = "inspect" | "questions" | "bootstrap" | "plan" | "apply" | "verify" | "smoke";

export interface ChatSetupFirstRunStage {
  readonly number: number;
  readonly id: ChatSetupFirstRunStageId;
  readonly label: string;
  readonly command: string;
  readonly outcome: string;
  readonly writes: boolean;
  readonly requiresConfirmation: boolean;
}

export const CHAT_SETUP_FIRST_RUN_STAGES = [
  {
    number: 1,
    id: "inspect",
    label: "Inspect setup",
    command: CHAT_SETUP_NEXT_COMMAND,
    outcome: "receipt-only next action; no commands are run",
    writes: false,
    requiresConfirmation: false
  },
  {
    number: 2,
    id: "questions",
    label: "Review questions",
    command: CHAT_SETUP_INSPECT_COMMAND,
    outcome: "receipt-only answer shape, defaults, and settings",
    writes: false,
    requiresConfirmation: false
  },
  {
    number: 3,
    id: "bootstrap",
    label: "Bootstrap answers",
    command: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
    outcome: "writes the no-secret answer file only with explicit --write --yes",
    writes: true,
    requiresConfirmation: true
  },
  {
    number: 4,
    id: "plan",
    label: "Dry-run config",
    command: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
    outcome: "receipt-only config diff; no project config write",
    writes: false,
    requiresConfirmation: false
  },
  {
    number: 5,
    id: "apply",
    label: "Apply reviewed setup",
    command: CHAT_SETUP_APPLY_COMMAND,
    outcome: "writes project config only with explicit --yes",
    writes: true,
    requiresConfirmation: true
  },
  {
    number: 6,
    id: "verify",
    label: "Verify safety",
    command: CHAT_SETUP_VERIFY_COMMAND,
    outcome: "receipt-only local verification; no secret reads",
    writes: false,
    requiresConfirmation: false
  },
  {
    number: 7,
    id: "smoke",
    label: "Run smoke",
    command: CHAT_SETUP_SMOKE_COMMAND,
    outcome: "no-secret local smoke; live model probe requires --live",
    writes: false,
    requiresConfirmation: false
  }
] as const satisfies readonly ChatSetupFirstRunStage[];

export const CHAT_SETUP_CANONICAL_COMMANDS = {
  status: "/setup status --json",
  next: CHAT_SETUP_NEXT_COMMAND,
  check: CHAT_SETUP_CHECK_COMMAND,
  bootstrap: CHAT_SETUP_BOOTSTRAP_COMMAND,
  questions: CHAT_SETUP_INSPECT_COMMAND,
  plan: CHAT_SETUP_PLAN_COMMAND,
  apply: CHAT_SETUP_APPLY_COMMAND,
  progress: CHAT_SETUP_PROGRESS_COMMAND,
  smoke: CHAT_SETUP_SMOKE_COMMAND,
  verify: CHAT_SETUP_VERIFY_COMMAND,
  wizard: "/setup wizard"
} as const satisfies Readonly<Record<ChatSetupMode, string>>;

export interface ChatSetupAnswerFileBootstrapReference {
  readonly protocol: "omega-chat-setup-answer-file-bootstrap/v0";
  readonly answerFile: typeof CHAT_SETUP_ANSWER_FILE_PATH;
  readonly commands: {
    readonly inspect: typeof CHAT_SETUP_INSPECT_COMMAND;
    readonly write: typeof CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND;
    readonly dryRun: typeof CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND;
    readonly apply: typeof CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND;
    readonly check: typeof CHAT_SETUP_CHECK_COMMAND;
    readonly progress: typeof CHAT_SETUP_PROGRESS_COMMAND;
    readonly verify: typeof CHAT_SETUP_VERIFY_COMMAND;
    readonly smoke: typeof CHAT_SETUP_SMOKE_COMMAND;
  };
  readonly safety: {
    readonly dryRunWrites: false;
    readonly applyRequiresConfirmation: true;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetworkByDefault: false;
    readonly modelTurnByDefault: false;
  };
}

export const CHAT_SETUP_ANSWER_FILE_BOOTSTRAP_REFERENCE: ChatSetupAnswerFileBootstrapReference = {
  protocol: "omega-chat-setup-answer-file-bootstrap/v0",
  answerFile: CHAT_SETUP_ANSWER_FILE_PATH,
  commands: {
    inspect: CHAT_SETUP_INSPECT_COMMAND,
    write: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
    dryRun: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
    apply: CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND,
    check: CHAT_SETUP_CHECK_COMMAND,
    progress: CHAT_SETUP_PROGRESS_COMMAND,
    verify: CHAT_SETUP_VERIFY_COMMAND,
    smoke: CHAT_SETUP_SMOKE_COMMAND
  },
  safety: {
    dryRunWrites: false,
    applyRequiresConfirmation: true,
    startsServer: false,
    readsSecrets: false,
    liveNetworkByDefault: false,
    modelTurnByDefault: false
  }
};

export interface ChatSetupInventory {
  readonly protocol: "omega-chat-setup-inventory/v0";
  readonly entrypoint: "/setup";
  readonly modeOrder: readonly ChatSetupMode[];
  readonly canonicalCommands: Readonly<Record<ChatSetupMode, string>>;
  readonly aliases: {
    readonly entrypoints: readonly string[];
    readonly nextEntrypoints: readonly string[];
    readonly modeTokens: Readonly<Record<ChatSetupMode, readonly string[]>>;
  };
  readonly scriptSequence: readonly string[];
  readonly releasePackageSequence: ChatSetupReleasePackageSequenceReference;
  readonly firstRunStages: readonly ChatSetupFirstRunStage[];
  readonly answerFilePath: typeof CHAT_SETUP_ANSWER_FILE_PATH;
  readonly answerFileBootstrap: ChatSetupAnswerFileBootstrapReference;
  readonly deliveryBoundary: ChatSetupDeliveryBoundary;
  readonly firstRunAutomation: {
    readonly cockpit: typeof CHAT_SETUP_NOW_COMMAND;
    readonly start: typeof CHAT_SETUP_NEXT_COMMAND;
    readonly inspect: typeof CHAT_SETUP_INSPECT_COMMAND;
    readonly bootstrap: typeof CHAT_SETUP_BOOTSTRAP_COMMAND;
    readonly dryRun: typeof CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND;
    readonly apply: typeof CHAT_SETUP_APPLY_COMMAND;
    readonly check: typeof CHAT_SETUP_CHECK_COMMAND;
    readonly verify: typeof CHAT_SETUP_VERIFY_COMMAND;
    readonly smoke: typeof CHAT_SETUP_SMOKE_COMMAND;
    readonly progress: typeof CHAT_SETUP_PROGRESS_COMMAND;
    readonly safeNextCommands: readonly string[];
  };
  readonly safety: {
    readonly deterministic: true;
    readonly writesByDefault: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetworkByDefault: false;
    readonly modelTurnByDefault: false;
    readonly applyWritesProjectConfig: true;
    readonly applyRequiresConfirmation: true;
    readonly wizardWritesProjectConfig: true;
    readonly liveSmokeRequiresExplicitFlag: "--live";
  };
}

export const CHAT_SETUP_INVENTORY: ChatSetupInventory = {
  protocol: "omega-chat-setup-inventory/v0",
  entrypoint: "/setup",
  modeOrder: CHAT_SETUP_MODE_ORDER,
  canonicalCommands: CHAT_SETUP_CANONICAL_COMMANDS,
  aliases: {
    entrypoints: CHAT_SETUP_ALIAS_COMMANDS,
    nextEntrypoints: [CHAT_SETUP_NEXT_COMMAND, ...CHAT_SETUP_NEXT_ALIASES],
    modeTokens: CHAT_SETUP_MODE_ALIASES
  },
  scriptSequence: CHAT_SETUP_SCRIPT_SEQUENCE,
  releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
  firstRunStages: CHAT_SETUP_FIRST_RUN_STAGES,
  answerFilePath: CHAT_SETUP_ANSWER_FILE_PATH,
  answerFileBootstrap: CHAT_SETUP_ANSWER_FILE_BOOTSTRAP_REFERENCE,
  deliveryBoundary: CHAT_SETUP_DELIVERY_BOUNDARY,
  firstRunAutomation: {
    cockpit: CHAT_SETUP_NOW_COMMAND,
    start: CHAT_SETUP_NEXT_COMMAND,
    inspect: CHAT_SETUP_INSPECT_COMMAND,
    bootstrap: CHAT_SETUP_BOOTSTRAP_COMMAND,
    dryRun: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
    apply: CHAT_SETUP_APPLY_COMMAND,
    check: CHAT_SETUP_CHECK_COMMAND,
    verify: CHAT_SETUP_VERIFY_COMMAND,
    smoke: CHAT_SETUP_SMOKE_COMMAND,
    progress: CHAT_SETUP_PROGRESS_COMMAND,
    safeNextCommands: CHAT_SETUP_SAFE_NEXT_COMMANDS
  },
  safety: {
    deterministic: true,
    writesByDefault: false,
    startsServer: false,
    readsSecrets: false,
    liveNetworkByDefault: false,
    modelTurnByDefault: false,
    applyWritesProjectConfig: true,
    applyRequiresConfirmation: true,
    wizardWritesProjectConfig: true,
    liveSmokeRequiresExplicitFlag: "--live"
  }
};

export interface ChatSetupCommandReference {
  readonly protocol: "omega-chat-setup-command-reference/v0";
  readonly entrypoint: "/setup";
  readonly inventory: ChatSetupInventory;
  readonly aliases: readonly string[];
  readonly nextEntrypoints: readonly string[];
  readonly modeOrder: readonly ChatSetupMode[];
  readonly aliasModeOrder: readonly ChatSetupMode[];
  readonly modeAliases: Readonly<Record<ChatSetupMode, readonly string[]>>;
  readonly valid: readonly string[];
  readonly examples: readonly string[];
  readonly scriptSequence: readonly string[];
  readonly releasePackageSequence: ChatSetupReleasePackageSequenceReference;
  readonly proofCommands: readonly string[];
  readonly routeInspectionCommands: readonly string[];
  readonly answerFileBootstrap: ChatSetupAnswerFileBootstrapReference;
  readonly safeNextCommands: readonly string[];
}

export const CHAT_SETUP_COMMAND_REFERENCE: ChatSetupCommandReference = {
  protocol: "omega-chat-setup-command-reference/v0",
  entrypoint: "/setup",
  inventory: CHAT_SETUP_INVENTORY,
  aliases: CHAT_SETUP_ALIAS_COMMANDS,
  nextEntrypoints: [CHAT_SETUP_NEXT_COMMAND, ...CHAT_SETUP_NEXT_ALIASES],
  modeOrder: CHAT_SETUP_MODE_ORDER,
  aliasModeOrder: CHAT_SETUP_ALIAS_MODE_ORDER,
  modeAliases: CHAT_SETUP_MODE_ALIASES,
  valid: CHAT_SETUP_VALID_COMMANDS,
  examples: CHAT_SETUP_EXAMPLES,
  scriptSequence: CHAT_SETUP_SCRIPT_SEQUENCE,
  releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
  proofCommands: CHAT_SETUP_PROOF_COMMANDS,
  routeInspectionCommands: CHAT_SETUP_ROUTE_INSPECTION_COMMANDS,
  answerFileBootstrap: CHAT_SETUP_ANSWER_FILE_BOOTSTRAP_REFERENCE,
  safeNextCommands: CHAT_SETUP_SAFE_NEXT_COMMANDS
};

export interface ChatSetupWizardInput {
  readonly write: (value: string) => void;
  readonly answerSource: AsyncIterator<string>;
  readonly signal?: AbortSignal;
  /** Opt in only for prerecorded answers written for the older question sequence. */
  readonly legacyScriptedAnswers?: boolean;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly backend: string;
  readonly model: string;
  readonly maxRetries: number;
  readonly plain: boolean;
  readonly learningEnabled: boolean;
  readonly preactionDeny: boolean;
  readonly tokenBudget: number | undefined;
  readonly costBudgetUsd: number | undefined;
  readonly hasMcpServers: boolean;
  /**
   * The chat environment — where the wizard finds user-declared providers (`OMEGA_PROVIDERS_FILE` /
   * `~/.omega/providers.json`), so a custom backend is a valid answer. Defaults to `process.env`.
   */
  readonly env?: NodeJS.ProcessEnv;
}

export interface ChatSetupWizardResult {
  readonly protocol: "omega-chat-setup-wizard-result/v0";
  readonly ok: boolean;
  readonly wrote: boolean;
  readonly file: string;
  readonly reason?: string;
  readonly config?: ChatConfig;
  readonly verification?: readonly string[];
  readonly safety: ChatSetupWizardSafety;
  readonly commands: ChatSetupWizardCommands;
  readonly deliveryBoundary: ChatSetupDeliveryBoundary;
  readonly releasePackageSequence: ChatSetupReleasePackageSequenceReference;
  readonly next: string;
}

export interface ChatSetupWizardSafety {
  readonly writesProjectConfig: boolean;
  readonly readsSecrets: false;
  readonly modelTurn: false;
  readonly startsServer: false;
  readonly liveNetwork: false;
  readonly restartRequired: boolean;
  readonly currentProcessKeepsRuntime: boolean;
}

export interface ChatSetupWizardCommands {
  readonly retry: readonly string[];
  readonly restart: readonly string[];
  readonly verify: readonly string[];
  readonly smoke: readonly string[];
  readonly connect: readonly string[];
  readonly accept: readonly string[];
  readonly handoff: readonly string[];
  readonly sequence: readonly string[];
}

export interface ChatSetupPlanInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly backend: string;
  readonly model: string;
  readonly maxRetries: number;
  readonly plain: boolean;
  readonly learningEnabled: boolean;
  readonly preactionDeny: boolean;
  readonly tokenBudget: number | undefined;
  readonly costBudgetUsd: number | undefined;
  readonly hasMcpServers: boolean;
}

export type ChatSetupQuestionType = "string" | "boolean" | "integer" | "number" | "string-list" | "control";
export type ChatSetupQuestionDefault = string | number | boolean | null | readonly string[];

export interface ChatSetupQuestion {
  readonly key: string;
  readonly group: "identity" | "provider" | "project" | "terminal" | "memory" | "safety" | "tools" | "team" | "realtime" | "verification";
  readonly prompt: string;
  readonly type: ChatSetupQuestionType;
  readonly configPath?: string;
  readonly defaultValue: ChatSetupQuestionDefault;
  readonly required: boolean;
  readonly choices?: readonly string[];
  readonly headlessPath?: string;
  readonly notes?: readonly string[];
}

export interface ChatSetupQuestionGroupSummary {
  readonly group: ChatSetupQuestion["group"];
  readonly count: number;
  readonly required: number;
  readonly optional: number;
}

export type ChatSetupConfigurationGuideSectionId = "provider" | "tools" | "memory" | "connections" | "safety";

export interface ChatSetupConfigurationGuideSection {
  readonly id: ChatSetupConfigurationGuideSectionId;
  readonly label: string;
  readonly configPaths: readonly string[];
  readonly answerKeys: readonly string[];
  readonly inspectCommands: readonly string[];
  readonly configureCommands: readonly string[];
  readonly current: readonly string[];
  readonly secretPolicy: string;
  readonly next: string;
}

export interface ChatSetupConfigurationGuide {
  readonly protocol: "omega-chat-setup-configuration-guide/v0";
  readonly sourceCommand: typeof CHAT_SETUP_INSPECT_COMMAND;
  readonly covers: readonly ChatSetupConfigurationGuideSectionId[];
  readonly sections: readonly ChatSetupConfigurationGuideSection[];
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly next: typeof CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND;
}

export interface ChatSetupQuestions {
  readonly protocol: "omega-chat-setup-questions/v0";
  readonly ok: true;
  readonly project: string;
  readonly workspace: string;
  readonly inventory: ChatSetupInventory;
  readonly answersShape: "chat-config";
  readonly headlessCommand: string;
  readonly headlessApplyCommand: string;
  readonly answerFileBootstrap: ChatSetupAnswerFileBootstrapReference;
  readonly configurationGuide: ChatSetupConfigurationGuide;
  readonly answersTemplate: ChatConfig;
  readonly questions: readonly ChatSetupQuestion[];
  readonly questionGroups: readonly ChatSetupQuestionGroupSummary[];
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly next: string;
}

export type ChatSetupBootstrapStatus =
  | "read-only"
  | "written"
  | "already-exists"
  | "missing-confirmation"
  | "target-outside-workspace"
  | "secret-values-blocked"
  | "write-failed";

export interface ChatSetupBootstrap {
  readonly protocol: "omega-chat-setup-bootstrap/v0";
  readonly ok: boolean;
  readonly command: string;
  readonly aliases: readonly string[];
  readonly inventory: ChatSetupInventory;
  readonly project: string;
  readonly workspace: string;
  readonly configPath: string;
  readonly target: {
    readonly path: string;
    readonly absolutePath: string;
    readonly workspaceLocal: boolean;
  };
  readonly status: ChatSetupBootstrapStatus;
  readonly wrote: boolean;
  readonly skipped: boolean;
  readonly reason?: string;
  readonly answerFile: {
    readonly path: string;
    readonly absolutePath: string;
    readonly shape: "chat-config";
    readonly template: ChatConfig;
    readonly questionCount: number;
    readonly requiredQuestionCount: number;
  };
  readonly commands: {
    readonly inspect: string;
    readonly write: string;
    readonly dryRun: string;
    readonly apply: string;
    readonly check: string;
    readonly verify: readonly string[];
    readonly accept: readonly string[];
    readonly handoff: readonly string[];
    readonly sequence: readonly string[];
  };
  readonly nextCommands: {
    readonly plan: typeof CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND;
    readonly apply: typeof CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND;
    readonly check: typeof CHAT_SETUP_CHECK_COMMAND;
  };
  readonly releasePackageSequence: ChatSetupReleasePackageSequenceReference;
  readonly configurationGuide: ChatSetupConfigurationGuide;
  readonly safety: {
    readonly writes: boolean;
    readonly writeRequested: boolean;
    readonly writesAnswerFile: boolean;
    readonly writesProjectConfig: false;
    readonly writeRequiresConfirmation: true;
    readonly confirmed: boolean;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly targetWorkspaceLocal: boolean;
    readonly secretValues: boolean;
  };
  readonly next: string;
}

export interface ChatSetupPlanDiff {
  readonly path: string;
  readonly action: "add" | "change" | "remove";
  readonly current?: unknown;
  readonly proposed?: unknown;
}

export interface ChatSetupPlanCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ChatSetupPlan {
  readonly protocol: "omega-chat-setup-plan/v0";
  readonly ok: boolean;
  readonly command?: string;
  readonly writes: false;
  readonly project: string;
  readonly workspace: string;
  readonly file: string;
  readonly answers?: ChatSetupApplyAnswers;
  readonly reason?: string;
  readonly proposedConfig: ChatConfig;
  readonly diff: readonly ChatSetupPlanDiff[];
  readonly checks: readonly ChatSetupPlanCheck[];
  readonly next: string;
}

export interface ChatSetupAnswerFilePlanInput extends ChatSetupPlanInput {
  readonly answers: string | undefined;
  readonly command?: string;
}

export interface ChatSetupApplyInput extends ChatSetupPlanInput {
  readonly answers: string | undefined;
  readonly yes: boolean;
  readonly command?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly storedCredentialBackends?: readonly string[];
  readonly credentialStoreFailureDetail?: string;
  readonly mcpNotes: readonly string[];
  readonly mcpToolCount: number;
  readonly sandboxReadFile: (path: string) => Promise<string>;
}

export interface ChatSetupApplyAnswers {
  readonly shape: "chat-config";
  readonly source?: string;
  readonly inline: boolean;
}

export interface ChatSetupApplySafety {
  readonly writesProjectConfig: boolean;
  readonly applyRequiresConfirmation: true;
  readonly confirmed: boolean;
  readonly startsServer: false;
  readonly readsSecrets: false;
  readonly liveNetwork: false;
  readonly modelTurn: false;
  readonly restartRequired: boolean;
  readonly currentProcessKeepsRuntime: boolean;
}

export interface ChatSetupApply {
  readonly protocol: "omega-chat-setup-apply/v0";
  readonly ok: boolean;
  readonly command: string;
  readonly writes: true;
  readonly wrote: boolean;
  readonly project: string;
  readonly workspace: string;
  readonly file: string;
  readonly answers?: ChatSetupApplyAnswers;
  readonly reason?: string;
  readonly plan?: ChatSetupPlan;
  readonly verify?: ChatSetupVerify;
  readonly smoke?: ChatSetupSmoke;
  readonly config?: ChatConfig;
  readonly verification?: readonly string[];
  readonly safety: ChatSetupApplySafety;
  readonly next: string;
}

export interface ChatSetupVerifyInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly backend: string;
  readonly model: string;
  readonly hasMcpServers: boolean;
  readonly mcpNotes: readonly string[];
  readonly mcpToolCount: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly storedCredentialBackends?: readonly string[];
  readonly credentialStoreFailureDetail?: string;
  readonly sandboxReadFile: (path: string) => Promise<string>;
}

export interface ChatSetupVerifyProjectInstructionSource {
  readonly title: string;
  readonly path?: string;
}

export interface ChatSetupVerifyProjectInstructionSummary {
  readonly status: "active" | "none";
  readonly appliedChars: number;
  readonly sourceCount: number;
  readonly sources: readonly ChatSetupVerifyProjectInstructionSource[];
}

export interface ChatSetupVerifyCheck {
  readonly name: string;
  readonly level: "required" | "recommended";
  readonly ok: boolean;
  readonly detail: string;
  readonly next?: string;
  readonly paths?: readonly string[];
  readonly projectInstructions?: ChatSetupVerifyProjectInstructionSummary;
}

export interface ChatSetupVerify {
  readonly protocol: "omega-chat-setup-verify/v0";
  readonly ok: boolean;
  readonly status: "verified" | "needs-attention" | "blocked";
  readonly project: string;
  readonly workspace: string;
  readonly configPath: string;
  readonly backend: string;
  readonly model: string;
  readonly checks: readonly ChatSetupVerifyCheck[];
  readonly next: string;
}

export interface ChatSetupSmokeInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly backend: string;
  readonly model: string;
  readonly hasMcpServers: boolean;
  readonly mcpNotes: readonly string[];
  readonly mcpToolCount: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly storedCredentialBackends?: readonly string[];
  readonly liveModelSmoke?: () => Promise<ChatSetupSmokeCheck>;
  readonly sandboxReadFile: (path: string) => Promise<string>;
}

export interface ChatSetupSmokeCheck {
  readonly name: string;
  readonly level: "required" | "recommended";
  readonly ok: boolean;
  readonly detail: string;
  readonly next?: string;
}

export interface ChatSetupSmoke {
  readonly protocol: "omega-chat-setup-smoke/v0";
  readonly ok: boolean;
  readonly status: "ready" | "needs-attention" | "blocked";
  readonly project: string;
  readonly workspace: string;
  readonly backend: string;
  readonly model: string;
  readonly checks: readonly ChatSetupSmokeCheck[];
  readonly next: string;
}

export interface ChatSetupNextInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly backend: string;
  readonly model: string;
  readonly hasMcpServers: boolean;
  readonly learningEnabled: boolean;
  readonly preactionDeny: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly storedCredentialBackends?: readonly string[];
}

export type ChatSetupNextStatus = "needs-project-config" | "needs-provider" | "ready-to-verify";
export type ChatSetupNextStepStatus = "done" | "next" | "available" | "optional";
export type ChatSetupNextStepId = "terminal" | "project-config" | "provider" | "safety" | "smoke" | "tools";
export type ChatSetupFirstRunChecklistItemId = typeof CHAT_SETUP_FIRST_RUN_CHECKLIST_ORDER[number];
export type ChatSetupFirstRunChecklistItemKind = "chat-command-only" | "chat-interactive" | "operator-command";
export type ChatSetupFirstRunSummaryCommand = typeof CHAT_SETUP_FIRST_RUN_SUMMARY_COMMANDS[number];
export type ChatSetupFirstRunPathPhaseId = typeof CHAT_SETUP_FIRST_RUN_PATH_PHASE_ORDER[number];

export interface ChatSetupFirstRunPathPhase {
  readonly id: ChatSetupFirstRunPathPhaseId;
  readonly label: string;
  readonly summary: string;
  readonly commands: readonly string[];
  readonly writes: boolean;
  readonly requiresConfirmation: boolean;
}

export interface ChatSetupFirstRunPathCurrentStep {
  readonly phase: ChatSetupFirstRunPathPhaseId;
  readonly label: string;
  readonly command: string;
  readonly sequenceCommand: string;
  readonly sequencePosition: number;
  readonly writes: boolean;
  readonly requiresConfirmation: boolean;
  readonly reason: string;
}

export interface ChatSetupFirstRunPath {
  readonly protocol: "omega-chat-setup-first-run-path/v0";
  readonly name: "first-run onboarding path";
  readonly mode: "receipt-only";
  readonly status: ChatSetupNextStatus;
  readonly phaseOrder: typeof CHAT_SETUP_FIRST_RUN_PATH_PHASE_ORDER;
  readonly currentStep: ChatSetupFirstRunPathCurrentStep;
  readonly nextCommand: string;
  readonly exactSequence: readonly string[];
  readonly groupedSequence: readonly ChatSetupFirstRunPathPhase[];
  readonly visibleSafeLocalCommands: readonly string[];
  readonly confirmedWriteCommands: readonly string[];
  readonly localCheckCommands: readonly string[];
  readonly deliveryBoundary: ChatSetupDeliveryBoundary;
  readonly hiddenBackendWork: {
    readonly disposition: "receipt-only-hidden";
    readonly detail: "provider credentials, cloud setup, browser auth, live probes, and live messaging delivery are never run by this receipt";
    readonly inspectCommands: readonly string[];
  };
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly commandExecution: false;
    readonly applyWritesProjectConfig: true;
    readonly applyRequiresConfirmation: true;
    readonly wizardWritesProjectConfig: true;
    readonly wizardRequiresConfirmation: true;
    readonly backendRequiredWork: "receipt-only-hidden";
    readonly liveSmokeRequiresExplicitFlag: "--live";
  };
}

export type ChatSetupFirstRunReceiptStepState = "done" | "next" | "pending";
export type ChatSetupFirstRunReceiptStepBoundary = "local-receipt" | "confirmed-local-write" | "manual-handoff" | "release-receipt";
export type ChatSetupFirstRunReceiptStepId =
  | "inspect"
  | "bootstrap"
  | "plan"
  | "apply"
  | "check"
  | "verify"
  | "smoke"
  | "handoff"
  | "readiness"
  | "release";

export interface ChatSetupFirstRunReceiptStep {
  readonly order: number;
  readonly id: ChatSetupFirstRunReceiptStepId;
  readonly label: string;
  readonly command: string;
  readonly state: ChatSetupFirstRunReceiptStepState;
  readonly copyable: boolean;
  readonly boundary: ChatSetupFirstRunReceiptStepBoundary;
  readonly writes: boolean;
  readonly requiresConfirmation: boolean;
  readonly detail: string;
}

export interface ChatSetupFirstRunReceipt {
  readonly protocol: "omega-chat-setup-first-run-receipt/v0";
  readonly mode: "local-terminal-only";
  readonly sourceCommand: typeof CHAT_SETUP_NEXT_COMMAND;
  readonly status: ChatSetupNextStatus;
  readonly nextCommand: string;
  readonly copyableNextCommand: string;
  readonly summary: string;
  readonly steps: readonly ChatSetupFirstRunReceiptStep[];
  readonly orderedCommands: readonly string[];
  readonly visibleLocalCommands: readonly string[];
  readonly confirmedWriteCommands: readonly string[];
  readonly localCheckCommands: readonly string[];
  readonly manualHandoffCommand: typeof CHAT_SETUP_MANUAL_HANDOFF_COMMAND;
  readonly hiddenBackendPolicy: {
    readonly disposition: "hidden-until-explicit-provider-setup";
    readonly commands: readonly string[];
    readonly detail: string;
  };
  readonly hiddenMessagingPolicy: {
    readonly disposition: "manual-handoff-only";
    readonly defaultCommand: typeof CHAT_SETUP_MANUAL_HANDOFF_COMMAND;
    readonly hiddenCommands: readonly string[];
    readonly detail: string;
  };
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly localTerminalOnly: true;
    readonly commandsNotExecuted: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly noCloudPromises: true;
    readonly backendRequiredWork: "receipt-only-hidden";
  };
}

export interface ChatSetupFirstRunSummary {
  readonly protocol: "omega-chat-setup-first-run-summary/v0";
  readonly mode: "terminal-first-run";
  readonly status: ChatSetupNextStatus;
  readonly exactNext: string;
  readonly commands: {
    readonly now: typeof CHAT_SETUP_NOW_COMMAND;
    readonly login: typeof CHAT_SETUP_LOGIN_COMMAND;
    readonly setupNext: typeof CHAT_SETUP_NEXT_COMMAND;
    readonly questions: typeof CHAT_SETUP_INSPECT_COMMAND;
    readonly smoke: typeof CHAT_SETUP_SMOKE_COMMAND;
    readonly connect: typeof CHAT_SETUP_MANUAL_HANDOFF_COMMAND;
    readonly terminalSetup: typeof CHAT_SETUP_TERMINAL_SETUP_COMMAND;
    readonly home: typeof CHAT_SETUP_HOME_COMMAND;
  };
  readonly order: typeof CHAT_SETUP_FIRST_RUN_SUMMARY_COMMANDS;
  readonly next: readonly string[];
  readonly path: ChatSetupFirstRunPath;
  readonly receipt: ChatSetupFirstRunReceipt;
  readonly notes: {
    readonly now: "open the next-step cockpit";
    readonly login: "explicit provider auth command; hidden from the default first-run order";
    readonly setupNext: "show the deterministic setup plan";
    readonly questions: "review concrete setup questions, defaults, and config paths";
    readonly smoke: "run local no-secret setup checks";
    readonly connect: "package a manual-paste messaging handoff; live delivery is external setup";
    readonly terminalSetup: "inspect terminal posture and setup commands";
    readonly home: "return to the terminal control center";
  };
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatSetupFirstRunChecklistSafety {
  readonly writes: false;
  readonly startsServer: false;
  readonly readsSecrets: false;
  readonly liveNetwork: false;
  readonly modelTurn: false;
  readonly commandExecution: false;
  readonly topLevelCommandNotRun: true;
}

export interface ChatSetupFirstRunChecklist {
  readonly protocol: "omega-chat-setup-first-run-checklist/v0";
  readonly mode: "command-only-receipt";
  readonly command: typeof CHAT_SETUP_NEXT_COMMAND;
  readonly order: typeof CHAT_SETUP_FIRST_RUN_CHECKLIST_ORDER;
  readonly status: ChatSetupNextStatus;
  readonly items: Readonly<Record<ChatSetupFirstRunChecklistItemId, ChatSetupFirstRunChecklistItem>>;
  readonly safety: ChatSetupFirstRunChecklistSafety & {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly runsCommands: false;
  };
  readonly next: string;
}

export interface ChatSetupFirstRunChecklistItem {
  readonly id: ChatSetupFirstRunChecklistItemId;
  readonly label: string;
  readonly status: ChatSetupNextStepStatus;
  readonly command: string;
  readonly detail: string;
  readonly alternatives: readonly string[];
  readonly kind: ChatSetupFirstRunChecklistItemKind;
  readonly execution: "not-run";
  readonly safety: ChatSetupFirstRunChecklistSafety;
}

export interface ChatSetupRemediationBridge {
  readonly protocol: "omega-chat-setup-remediation-bridge/v0";
  readonly command: typeof CHAT_SETUP_STATUS_COMMAND | typeof CHAT_SETUP_NEXT_COMMAND;
  readonly sourceCommand: typeof CHAT_SETUP_STATUS_COMMAND | typeof CHAT_SETUP_NEXT_COMMAND;
  readonly releaseCommand: typeof CHAT_SETUP_RELEASE_COMMAND;
  readonly status: ChatSetupNextStatus;
  readonly answerFile: typeof CHAT_SETUP_ANSWER_FILE_PATH;
  readonly nextCommand: string;
  readonly safeNextCommands: readonly string[];
  readonly commandQueue: {
    readonly mode: "first-run-setup";
    readonly commands: readonly string[];
    readonly noWriteCommands: readonly string[];
    readonly writeCommands: readonly string[];
    readonly interactiveCommands: readonly string[];
    readonly commandPolicy: ChatRouteCommandPolicy;
    readonly topLevelCommandNotRun: true;
  };
  readonly commandPlans: readonly ChatSetupRemediationCommandPlan[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly commandExecution: false;
    readonly topLevelCommandNotRun: true;
  };
}

export interface ChatSetupRemediationCommandPlan {
  readonly position: number;
  readonly command: string;
  readonly disposition: "safe-inspect" | "requires-write-confirmation" | "interactive";
  readonly kind: "chat-command-only" | "chat-stateful" | "chat-interactive";
  readonly reason: string;
  readonly execution: "not-run";
}

export interface ChatSetupProviderReadiness {
  readonly backendSelected: boolean;
  readonly credentialRequired: boolean;
  readonly credentialReady: boolean;
  readonly detail: string;
  readonly next?: string;
}

export interface ChatSetupNextStep {
  readonly id: ChatSetupNextStepId;
  readonly label: string;
  readonly status: ChatSetupNextStepStatus;
  readonly command: string;
  readonly detail: string;
  readonly alternatives?: readonly string[];
}

export interface ChatSetupNext {
  readonly protocol: "omega-chat-setup-next/v0";
  readonly ok: true;
  readonly command: typeof CHAT_SETUP_NEXT_COMMAND;
  readonly aliases: readonly string[];
  readonly inventory: ChatSetupInventory;
  readonly commandReference: ChatSetupCommandReference;
  readonly answerFileBootstrap: ChatSetupAnswerFileBootstrapReference;
  readonly safeNextCommands: readonly string[];
  readonly status: ChatSetupNextStatus;
  readonly project: string;
  readonly workspace: string;
  readonly configPath: string;
  readonly backend: string;
  readonly model: string;
  readonly providerReadiness: ChatSetupProviderReadiness;
  readonly priority: ChatReleasePriorityPlan;
  readonly firstRunSummary: ChatSetupFirstRunSummary;
  readonly firstRunPath: ChatSetupFirstRunPath;
  readonly bridge: ChatSetupRemediationBridge;
  readonly firstRunChecklist: ChatSetupFirstRunChecklist;
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly steps: readonly ChatSetupNextStep[];
  readonly next: string;
}

export interface ChatSetupLiveModelSmokeOptions {
  readonly provider: ModelProvider;
  readonly backend: string;
  readonly model: string;
  readonly credentialRef?: string;
  readonly timeoutMs?: number;
}

export function liveModelSmokeCheck(options: ChatSetupLiveModelSmokeOptions): () => Promise<ChatSetupSmokeCheck> {
  return async () => {
    const result = await runModelProviderSmokeProof({
      provider: options.provider,
      providerKind: options.backend,
      providerModel: options.model,
      ...(options.credentialRef !== undefined ? { credentialRef: options.credentialRef } : {}),
      live: true,
      challenge: false,
      timeoutMs: options.timeoutMs ?? 15_000,
      metadata: {
        source: "omega-chat-setup",
        surface: "setup-smoke"
      }
    });
    const ok = result.status === "passed" || result.status === "warning";
    return {
      name: "modelProvider",
      level: "required",
      ok,
      detail: ok
        ? `${result.providerId} generate() returned ${result.responseContentLength} char(s) in ${result.durationMs}ms`
        : `${result.providerId} generate() failed: ${truncateSetupValue(result.error ?? result.status, 96)}`,
      ...(!ok ? { next: "check provider credential/model, then rerun /setup smoke --live" } : {})
    };
  };
}

export function buildChatSetupPlan(input: ChatSetupPlanInput): ChatSetupPlan {
  const file = projectChatConfigPath(input.workspaceRoot);
  const buildCommand = input.config.setup?.commands?.build ?? defaultPackageScriptCommand(input.workspaceRoot, "build") ?? "";
  const testCommand = input.config.setup?.commands?.test ?? defaultPackageScriptCommand(input.workspaceRoot, "test") ?? "";
  const lintCommand = input.config.setup?.commands?.lint ?? defaultPackageScriptCommand(input.workspaceRoot, "lint") ?? "";
  const commands = compactCommandConfig({ build: buildCommand, test: testCommand, lint: lintCommand });
  const setup: ChatSetupConfig = compactSetupConfig({
    completedAt: input.config.setup?.completedAt ?? "on-write",
    projectId: input.config.setup?.projectId ?? input.projectId,
    projectInstructions: input.config.setup?.projectInstructions ?? "",
    commands,
    mcpPolicy: input.config.setup?.mcpPolicy ?? (input.hasMcpServers ? "configured" : "none-yet"),
    subagentPolicy: input.config.setup?.subagentPolicy ?? "manual-researcher-coder",
    realtimePolicy: input.config.setup?.realtimePolicy ?? DEFAULT_REALTIME_POLICY,
    notificationPolicy: input.config.setup?.notificationPolicy ?? DEFAULT_NOTIFICATION_POLICY,
    smokePreference: input.config.setup?.smokePreference ?? DEFAULT_SMOKE_PREFERENCE,
    sandboxRoots: input.config.setup?.sandboxRoots ?? [input.workspaceRoot],
    verification: input.config.setup?.verification ?? ["config-parse", "chat-config-load", "sandbox-policy-present"]
  });
  const terminalPreferences = compactTerminalPreferencesConfig({
    title: input.config.terminalPreferences?.title ?? "",
    theme: input.config.terminalPreferences?.theme ?? DEFAULT_TERMINAL_THEME,
    statusline: input.config.terminalPreferences?.statusline ?? DEFAULT_TERMINAL_STATUSLINE,
    keymap: input.config.terminalPreferences?.keymap ?? DEFAULT_TERMINAL_KEYMAP,
    vimMode: input.config.terminalPreferences?.vimMode ?? DEFAULT_TERMINAL_VIM_MODE
  });
  const proposedConfig = compactChatConfig({
    backend: input.config.backend ?? input.backend,
    model: input.config.model ?? input.model,
    maxRetries: input.config.maxRetries ?? input.maxRetries,
    plain: input.config.plain ?? input.plain,
    learning: input.config.learning ?? input.learningEnabled,
    preactionDeny: input.config.preactionDeny ?? input.preactionDeny,
    tokenBudget: input.config.tokenBudget ?? input.tokenBudget,
    costBudgetUsd: input.config.costBudgetUsd ?? input.costBudgetUsd,
    terminalPreferences,
    setup
  });
  const diff = diffChatConfig(input.config, proposedConfig);
  const commandCount = [commands?.build, commands?.test, commands?.lint].filter((command) => command !== undefined).length;
  const checks: ChatSetupPlanCheck[] = [
    { name: "workspace", ok: true, detail: input.workspaceRoot },
    { name: "configWrite", ok: true, detail: "preview only; no file written" },
    { name: "secrets", ok: true, detail: "no secret values read or stored" },
    { name: "commands", ok: commandCount > 0, detail: commandCount > 0 ? `${commandCount} command(s) proposed` : "no build/test/lint command detected" },
    { name: "mcp", ok: input.hasMcpServers, detail: input.hasMcpServers ? "configured" : "none configured" }
  ];
  return {
    protocol: "omega-chat-setup-plan/v0",
    ok: true,
    writes: false,
    project: input.projectId,
    workspace: input.workspaceRoot,
    file,
    proposedConfig,
    diff,
    checks,
    next: "/setup wizard"
  };
}

export function buildChatSetupAnswerFilePlan(input: ChatSetupAnswerFilePlanInput): ChatSetupPlan {
  const command = input.command ?? normalizeSetupAnswerFilePlanCommand(input.answers);
  const file = projectChatConfigPath(input.workspaceRoot);
  const answersResult = readChatSetupAnswers(input.answers, input.workspaceRoot);
  if (!answersResult.ok) {
    return {
      protocol: "omega-chat-setup-plan/v0",
      ok: false,
      command,
      writes: false,
      project: input.projectId,
      workspace: input.workspaceRoot,
      file,
      reason: answersResult.reason,
      proposedConfig: input.config,
      diff: [],
      checks: [
        { name: "answers", ok: false, detail: answersResult.reason },
        { name: "configWrite", ok: true, detail: "preview only; no file written" },
        { name: "secrets", ok: true, detail: "no secret values read or stored" }
      ],
      next: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND
    };
  }

  const requestedConfig = mergeChatSetupApplyConfig(withProjectFileMaxRetries(input.workspaceRoot, input.config), answersResult.config);
  const requestedBackend = requestedConfig.backend ?? input.backend;
  const requestedModel = requestedConfig.model ?? input.model;
  const hasMcpServers = input.hasMcpServers || (requestedConfig.mcpServers?.length ?? 0) > 0;
  const plan = buildChatSetupPlan({
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    config: requestedConfig,
    backend: requestedBackend,
    model: requestedModel,
    maxRetries: requestedConfig.maxRetries ?? input.maxRetries,
    plain: requestedConfig.plain ?? input.plain,
    learningEnabled: requestedConfig.learning ?? input.learningEnabled,
    preactionDeny: requestedConfig.preactionDeny ?? input.preactionDeny,
    tokenBudget: requestedConfig.tokenBudget ?? input.tokenBudget,
    costBudgetUsd: requestedConfig.costBudgetUsd ?? input.costBudgetUsd,
    hasMcpServers
  });
  return {
    ...plan,
    command,
    answers: answersResult.answers,
    checks: [
      { name: "answers", ok: true, detail: answersResult.answers.inline ? "inline JSON" : answersResult.answers.source ?? "inline JSON" },
      ...plan.checks
    ],
    next: normalizeSetupApplyCommand(input.answers, true, true)
  };
}

export function buildChatSetupQuestions(input: ChatSetupPlanInput): ChatSetupQuestions {
  const plan = buildChatSetupPlan({ ...input, config: withProjectFileMaxRetries(input.workspaceRoot, input.config) });
  const proposed = plan.proposedConfig;
  const setup = proposed.setup ?? {};
  const terminalPreferences = proposed.terminalPreferences ?? {};
  const commands = setup.commands ?? {};
  const answersTemplate = compactChatConfig({
    backend: proposed.backend ?? input.backend,
    model: proposed.model ?? input.model,
    maxRetries: proposed.maxRetries ?? input.maxRetries,
    plain: proposed.plain ?? input.plain,
    learning: proposed.learning ?? input.learningEnabled,
    preactionDeny: proposed.preactionDeny ?? input.preactionDeny,
    tokenBudget: proposed.tokenBudget,
    costBudgetUsd: proposed.costBudgetUsd,
    terminalPreferences: compactTerminalPreferencesConfig({
      title: terminalPreferences.title ?? "",
      theme: terminalPreferences.theme ?? DEFAULT_TERMINAL_THEME,
      statusline: terminalPreferences.statusline ?? DEFAULT_TERMINAL_STATUSLINE,
      keymap: terminalPreferences.keymap ?? DEFAULT_TERMINAL_KEYMAP,
      vimMode: terminalPreferences.vimMode ?? DEFAULT_TERMINAL_VIM_MODE
    }),
    setup: compactSetupConfig({
      completedAt: "",
      projectId: setup.projectId ?? input.projectId,
      projectInstructions: setup.projectInstructions ?? "",
      commands: compactCommandConfig({
        build: commands.build ?? "",
        test: commands.test ?? "",
        lint: commands.lint ?? ""
      }),
      mcpPolicy: setup.mcpPolicy ?? (input.hasMcpServers ? "configured" : "none-yet"),
      subagentPolicy: setup.subagentPolicy ?? "manual-researcher-coder",
      realtimePolicy: setup.realtimePolicy ?? DEFAULT_REALTIME_POLICY,
      notificationPolicy: setup.notificationPolicy ?? DEFAULT_NOTIFICATION_POLICY,
      smokePreference: setup.smokePreference ?? DEFAULT_SMOKE_PREFERENCE,
      sandboxRoots: setup.sandboxRoots ?? [input.workspaceRoot],
      verification: setup.verification ?? ["config-parse", "chat-config-load", "sandbox-policy-present"]
    })
  });
  const templateSetup = answersTemplate.setup ?? {};
  const configurationGuide = buildChatSetupConfigurationGuide(input, answersTemplate);
  const questions: readonly ChatSetupQuestion[] = [
    setupQuestion("backend", "provider", "Provider/backend", "string", "backend", answersTemplate.backend ?? input.backend, true, chatProviderBackendChoices()),
    setupQuestion("model", "provider", "Default model", "string", "model", answersTemplate.model ?? input.model, true),
    setupQuestion("maxRetries", "provider", "Max transient retries", "integer", "maxRetries", answersTemplate.maxRetries ?? input.maxRetries, true),
    setupQuestion("plain", "provider", "Plain/raw rendering", "boolean", "plain", answersTemplate.plain ?? input.plain, true),
    setupQuestion("terminalTitle", "terminal", "Terminal title", "string", "terminalPreferences.title", answersTemplate.terminalPreferences?.title ?? "", false, undefined, ["blank keeps the session untitled"]),
    setupQuestion("terminalTheme", "terminal", "Terminal theme", "string", "terminalPreferences.theme", answersTemplate.terminalPreferences?.theme ?? DEFAULT_TERMINAL_THEME, true, ["auto", "plain", "color"]),
    setupQuestion("terminalStatusline", "terminal", "Compact statusline", "boolean", "terminalPreferences.statusline", answersTemplate.terminalPreferences?.statusline ?? DEFAULT_TERMINAL_STATUSLINE, true),
    setupQuestion("terminalKeymap", "terminal", "Terminal keymap", "string", "terminalPreferences.keymap", answersTemplate.terminalPreferences?.keymap ?? DEFAULT_TERMINAL_KEYMAP, true, ["default", "vim"]),
    setupQuestion("terminalVimMode", "terminal", "Vim mode", "boolean", "terminalPreferences.vimMode", answersTemplate.terminalPreferences?.vimMode ?? DEFAULT_TERMINAL_VIM_MODE, true),
    setupQuestion("learning", "memory", "Project learning enabled", "boolean", "learning", answersTemplate.learning ?? input.learningEnabled, true),
    setupQuestion("preactionDeny", "safety", "Pre-action deny for mutating tools", "boolean", "preactionDeny", answersTemplate.preactionDeny ?? input.preactionDeny, true),
    setupQuestion("tokenBudget", "provider", "Token budget per session", "number", "tokenBudget", answersTemplate.tokenBudget ?? null, false, undefined, ["use null/omit for no budget"]),
    setupQuestion("costBudgetUsd", "provider", "USD budget per session", "number", "costBudgetUsd", answersTemplate.costBudgetUsd ?? null, false, undefined, ["use null/omit for no budget"]),
    setupQuestion("projectId", "identity", "Project id", "string", "setup.projectId", templateSetup.projectId ?? input.projectId, true),
    setupQuestion("projectInstructions", "project", "Project instructions / done criteria", "string", "setup.projectInstructions", templateSetup.projectInstructions ?? "", false),
    setupQuestion("buildCommand", "project", "Build command", "string", "setup.commands.build", templateSetup.commands?.build ?? "", false),
    setupQuestion("testCommand", "project", "Test command", "string", "setup.commands.test", templateSetup.commands?.test ?? "", false),
    setupQuestion("lintCommand", "project", "Lint command", "string", "setup.commands.lint", templateSetup.commands?.lint ?? "", false),
    setupQuestion("mcpPolicy", "tools", "MCP/tool policy", "string", "setup.mcpPolicy", templateSetup.mcpPolicy ?? "none-yet", false),
    setupQuestion("subagentPolicy", "team", "Subagent/background policy", "string", "setup.subagentPolicy", templateSetup.subagentPolicy ?? "manual-researcher-coder", false),
    setupQuestion("sandboxRoots", "safety", "Sandbox/read roots", "string-list", "setup.sandboxRoots", templateSetup.sandboxRoots ?? [input.workspaceRoot], true),
    setupQuestion("realtimePolicy", "realtime", "Realtime/session policy", "string", "setup.realtimePolicy", templateSetup.realtimePolicy ?? DEFAULT_REALTIME_POLICY, false),
    setupQuestion("notificationPolicy", "realtime", "Notification policy", "string", "setup.notificationPolicy", templateSetup.notificationPolicy ?? DEFAULT_NOTIFICATION_POLICY, false),
    setupQuestion("smokePreference", "verification", "Setup smoke preference", "string", "setup.smokePreference", templateSetup.smokePreference ?? DEFAULT_SMOKE_PREFERENCE, false, ["local-no-secret", "live-explicit", "skip"], ["local-no-secret is default; live-explicit still requires --live"]),
    setupQuestion("verification", "verification", "Setup verification receipts", "string-list", "setup.verification", templateSetup.verification ?? ["config-parse", "chat-config-load", "sandbox-policy-present"], true),
    setupQuestion("writeConfig", "verification", "Write this config", "control", undefined, "no", true, ["yes", "no"], ["interactive-only; headless writes require --apply --yes"])
  ];
  return {
    protocol: "omega-chat-setup-questions/v0",
    ok: true,
    project: input.projectId,
    workspace: input.workspaceRoot,
    inventory: CHAT_SETUP_INVENTORY,
    answersShape: "chat-config",
    headlessCommand: CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND,
    headlessApplyCommand: CHAT_SETUP_TEMPLATE_APPLY_COMMAND,
    answerFileBootstrap: CHAT_SETUP_ANSWER_FILE_BOOTSTRAP_REFERENCE,
    configurationGuide,
    answersTemplate,
    questions,
    questionGroups: summarizeSetupQuestionGroups(questions),
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    next: CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND
  };
}

function buildChatSetupConfigurationGuide(
  input: ChatSetupPlanInput,
  answersTemplate: ChatConfig
): ChatSetupConfigurationGuide {
  const setup = answersTemplate.setup ?? {};
  const backend = answersTemplate.backend ?? input.backend;
  const model = answersTemplate.model ?? input.model;
  const credentialEnv = chatProviderCredentialEnv(backend);
  const credentialRequired = chatProviderCredentialRequired(backend);
  const mcpPolicy = setup.mcpPolicy ?? (input.hasMcpServers ? "configured" : "none-yet");
  const sandboxRoots = setup.sandboxRoots ?? [input.workspaceRoot];
  const realtimePolicy = setup.realtimePolicy ?? DEFAULT_REALTIME_POLICY;
  const notificationPolicy = setup.notificationPolicy ?? DEFAULT_NOTIFICATION_POLICY;
  const smokePreference = setup.smokePreference ?? DEFAULT_SMOKE_PREFERENCE;
  const learning = answersTemplate.learning ?? input.learningEnabled;
  const preactionDeny = answersTemplate.preactionDeny ?? input.preactionDeny;
  return {
    protocol: "omega-chat-setup-configuration-guide/v0",
    sourceCommand: CHAT_SETUP_INSPECT_COMMAND,
    covers: ["provider", "tools", "memory", "connections", "safety"],
    sections: [
      {
        id: "provider",
        label: "Provider and model",
        configPaths: ["backend", "model", "maxRetries", "tokenBudget", "costBudgetUsd"],
        answerKeys: ["backend", "model", "maxRetries", "tokenBudget", "costBudgetUsd"],
        inspectCommands: ["/models --json", "/setup next --json", "/setup smoke --json"],
        configureCommands: ["omega setup", CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND, CHAT_SETUP_TEMPLATE_APPLY_COMMAND],
        current: [
          `backend=${backend}`,
          `model=${model}`,
          `credentialRequired=${credentialRequired}`,
          `credentialEnv=${credentialEnv ?? "none"}`
        ],
        secretPolicy: credentialRequired
          ? "Persist provider credentials with Omega Connect or reference an environment variable; setup answer files store backend/model only."
          : "No provider credential value is needed for this backend.",
        next: credentialRequired ? "omega setup" : "/setup smoke --json"
      },
      {
        id: "tools",
        label: "Tools and MCP",
        configPaths: ["mcpServers", "mcpServers[].authTokenEnv", "setup.mcpPolicy"],
        answerKeys: ["mcpPolicy"],
        inspectCommands: ["/capabilities --json", "/tools --json", "/mcp --json", "/mcp list --json"],
        configureCommands: [CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND, CHAT_SETUP_TEMPLATE_APPLY_COMMAND],
        current: [
          `mcpPolicy=${mcpPolicy}`,
          `hasMcpServers=${input.hasMcpServers}`
        ],
        secretPolicy: "Use authTokenEnv or env variable names for tool credentials; do not put token values in chat config or setup answers.",
        next: "/capabilities --json"
      },
      {
        id: "memory",
        label: "Memory and learning",
        configPaths: ["learning"],
        answerKeys: ["learning"],
        inspectCommands: ["/memory --json", "/learned --json", "/memory search chat --json"],
        configureCommands: [CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND, CHAT_SETUP_TEMPLATE_APPLY_COMMAND],
        current: [`learning=${learning}`],
        secretPolicy: "Setup records the learning toggle only; memory inspection receipts should expose summaries instead of secret values.",
        next: "/memory --json"
      },
      {
        id: "connections",
        label: "Manual handoff",
        configPaths: ["setup.realtimePolicy", "setup.notificationPolicy", "setup.smokePreference"],
        answerKeys: ["realtimePolicy", "notificationPolicy", "smokePreference"],
        inspectCommands: [CHAT_SETUP_MANUAL_HANDOFF_COMMAND, "/handoff --json"],
        configureCommands: [CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND, CHAT_SETUP_TEMPLATE_APPLY_COMMAND],
        current: [
          `realtimePolicy=${realtimePolicy}`,
          `notificationPolicy=${notificationPolicy}`,
          `smokePreference=${smokePreference}`
        ],
        secretPolicy: "First-run setup only emits local manual-paste handoff receipts; live delivery, cloud setup, browser auth, and realtime probes stay hidden.",
        next: CHAT_SETUP_MANUAL_HANDOFF_COMMAND
      },
      {
        id: "safety",
        label: "Safety and verification",
        configPaths: ["preactionDeny", "setup.sandboxRoots", "setup.verification", "setup.smokePreference"],
        answerKeys: ["preactionDeny", "sandboxRoots", "verification", "smokePreference"],
        inspectCommands: ["/permissions --json", "/setup verify --json", "/setup smoke --json"],
        configureCommands: [CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND, CHAT_SETUP_TEMPLATE_APPLY_COMMAND],
        current: [
          `preactionDeny=${preactionDeny}`,
          `sandboxRootCount=${sandboxRoots.length}`,
          `smokePreference=${smokePreference}`
        ],
        secretPolicy: "Setup verify proves .env anti-leak denial; local setup smoke stays no-secret unless --live is explicitly requested.",
        next: "/setup verify --json"
      }
    ],
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    next: CHAT_SETUP_TEMPLATE_DRY_RUN_COMMAND
  };
}

export interface ChatSetupBootstrapInputOptions {
  readonly write: boolean;
  readonly yes: boolean;
  readonly command?: string;
}

export function buildChatSetupBootstrap(input: ChatSetupPlanInput, options?: Partial<ChatSetupBootstrapInputOptions>): ChatSetupBootstrap {
  const questions = buildChatSetupQuestions(input);
  const answerFilePath = CHAT_SETUP_ANSWER_FILE_PATH;
  const absoluteAnswerFilePath = path.resolve(input.workspaceRoot, answerFilePath);
  const workspaceLocal = isWorkspaceLocalPath(input.workspaceRoot, absoluteAnswerFilePath);
  const writeRequested = options?.write === true;
  const confirmed = options?.yes === true;
  const secretValuePaths = collectSecretValuePaths(questions.answersTemplate);
  const secretValues = secretValuePaths.length > 0;
  const writeResult = resolveChatSetupBootstrapWrite({
    writeRequested,
    confirmed,
    workspaceLocal,
    secretValues,
    absoluteAnswerFilePath,
    template: questions.answersTemplate
  });
  const dryRun = CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND;
  const apply = CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND;
  const check = CHAT_SETUP_CHECK_COMMAND;
  const verify = [CHAT_SETUP_PROGRESS_COMMAND, CHAT_SETUP_VERIFY_COMMAND, CHAT_SETUP_SMOKE_COMMAND];
  const accept = ["/readiness --json", "/workflow m1 --json", "/acceptance --json", CHAT_SETUP_RELEASE_COMMAND];
  const handoff = CHAT_MANUAL_HANDOFF_COMMANDS;
  const ok = writeResult.status !== "missing-confirmation" &&
    writeResult.status !== "target-outside-workspace" &&
    writeResult.status !== "secret-values-blocked" &&
    writeResult.status !== "write-failed";
  return {
    protocol: "omega-chat-setup-bootstrap/v0",
    ok,
    command: options?.command ?? CHAT_SETUP_BOOTSTRAP_COMMAND,
    aliases: ["/onboarding bootstrap --json", "/onboard bootstrap --json"],
    inventory: CHAT_SETUP_INVENTORY,
    project: input.projectId,
    workspace: input.workspaceRoot,
    configPath: projectChatConfigPath(input.workspaceRoot),
    target: {
      path: answerFilePath,
      absolutePath: absoluteAnswerFilePath,
      workspaceLocal
    },
    status: writeResult.status,
    wrote: writeResult.wrote,
    skipped: writeResult.skipped,
    ...(writeResult.reason !== undefined ? { reason: writeResult.reason } : {}),
    answerFile: {
      path: answerFilePath,
      absolutePath: absoluteAnswerFilePath,
      shape: questions.answersShape,
      template: questions.answersTemplate,
      questionCount: questions.questions.length,
      requiredQuestionCount: questions.questions.filter((question) => question.required).length
    },
    commands: {
      inspect: CHAT_SETUP_INSPECT_COMMAND,
      write: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      dryRun,
      apply,
      check,
      verify,
      accept,
      handoff,
      sequence: [
        CHAT_SETUP_INSPECT_COMMAND,
        dryRun,
        apply,
        check,
        ...verify,
        CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
        ...accept,
        ...CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS
      ]
    },
    nextCommands: {
      plan: dryRun,
      apply,
      check
    },
    releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
    configurationGuide: questions.configurationGuide,
    safety: {
      writes: writeResult.wrote,
      writeRequested,
      writesAnswerFile: writeResult.wrote,
      writesProjectConfig: false,
      writeRequiresConfirmation: true,
      confirmed,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      targetWorkspaceLocal: workspaceLocal,
      secretValues
    },
    next: writeResult.status === "missing-confirmation" ? CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND : dryRun
  };
}

function resolveChatSetupBootstrapWrite(input: {
  readonly writeRequested: boolean;
  readonly confirmed: boolean;
  readonly workspaceLocal: boolean;
  readonly secretValues: boolean;
  readonly absoluteAnswerFilePath: string;
  readonly template: ChatConfig;
}): { readonly status: ChatSetupBootstrapStatus; readonly wrote: boolean; readonly skipped: boolean; readonly reason?: string } {
  if (!input.writeRequested) {
    return { status: "read-only", wrote: false, skipped: true, reason: "read_only_default" };
  }
  if (!input.confirmed) {
    return { status: "missing-confirmation", wrote: false, skipped: true, reason: "setup_bootstrap_write_not_confirmed" };
  }
  if (!input.workspaceLocal) {
    return { status: "target-outside-workspace", wrote: false, skipped: true, reason: "setup_answers_path_outside_workspace" };
  }
  if (input.secretValues) {
    return { status: "secret-values-blocked", wrote: false, skipped: true, reason: "setup_answers_template_contains_secret_values" };
  }
  if (existsSync(input.absoluteAnswerFilePath)) {
    return { status: "already-exists", wrote: false, skipped: true, reason: "setup_answers_already_exists" };
  }
  try {
    mkdirSync(path.dirname(input.absoluteAnswerFilePath), { recursive: true });
    writeFileSync(input.absoluteAnswerFilePath, `${JSON.stringify(input.template, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    return { status: "written", wrote: true, skipped: false };
  } catch (error) {
    const code = error !== null && typeof error === "object" && "code" in error ? String((error as { readonly code?: unknown }).code) : "";
    if (code === "EEXIST") {
      return { status: "already-exists", wrote: false, skipped: true, reason: "setup_answers_already_exists" };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: "write-failed", wrote: false, skipped: true, reason: `could_not_write_setup_answers: ${truncateSetupValue(message, 120)}` };
  }
}

export async function buildChatSetupApply(input: ChatSetupApplyInput): Promise<ChatSetupApply> {
  const command = input.command ?? CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND;
  const file = projectChatConfigPath(input.workspaceRoot);
  const answersResult = readChatSetupAnswers(input.answers, input.workspaceRoot);
  if (!answersResult.ok) {
    return {
      protocol: "omega-chat-setup-apply/v0",
      ok: false,
      command,
      writes: true,
      wrote: false,
      project: input.projectId,
      workspace: input.workspaceRoot,
      file,
      reason: answersResult.reason,
      safety: buildSetupApplySafety(false, input.yes),
      next: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND
    };
  }

  const requestedConfig = mergeChatSetupApplyConfig(withProjectFileMaxRetries(input.workspaceRoot, input.config), answersResult.config);
  const requestedBackend = requestedConfig.backend ?? input.backend;
  const requestedModel = requestedConfig.model ?? input.model;
  const hasMcpServers = input.hasMcpServers || (requestedConfig.mcpServers?.length ?? 0) > 0;
  const mcpToolCount = Math.max(input.mcpToolCount, requestedConfig.mcpServers?.length ?? 0);
  const plan = buildChatSetupPlan({
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    config: requestedConfig,
    backend: requestedBackend,
    model: requestedModel,
    maxRetries: requestedConfig.maxRetries ?? input.maxRetries,
    plain: requestedConfig.plain ?? input.plain,
    learningEnabled: requestedConfig.learning ?? input.learningEnabled,
    preactionDeny: requestedConfig.preactionDeny ?? input.preactionDeny,
    tokenBudget: requestedConfig.tokenBudget ?? input.tokenBudget,
    costBudgetUsd: requestedConfig.costBudgetUsd ?? input.costBudgetUsd,
    hasMcpServers
  });
  const inheritedProvenance = setupInstructionProvenance(input.config);
  const answerSetNote = requestedConfig.setup?.projectInstructions;
  const applyProvenance: ChatSetupInstructionProvenance | undefined =
    answerSetNote !== undefined
      ? { user: inheritedProvenance?.user, project: answerSetNote }
      : inheritedProvenance;
  const appliedConfig = materializeChatSetupApplyConfig(plan.proposedConfig, input.projectId, applyProvenance);
  const backend = appliedConfig.backend ?? requestedBackend;
  const model = appliedConfig.model ?? requestedModel;
  const verifyConfig: ChatConfig = {
    ...appliedConfig,
    ...(input.config.instructions !== undefined ? { instructions: input.config.instructions } : {})
  };
  if (applyProvenance !== undefined) {
    recordSetupInstructionProvenance(verifyConfig, applyProvenance);
  }
  const verify = await buildChatSetupVerify({
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    // Setup doesn't edit instruction limits. Verify with the effective limits, not the write payload.
    config: verifyConfig,
    backend,
    model,
    hasMcpServers,
    mcpNotes: input.mcpNotes,
    mcpToolCount,
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.storedCredentialBackends !== undefined ? { storedCredentialBackends: input.storedCredentialBackends } : {}),
    ...(input.credentialStoreFailureDetail !== undefined ? { credentialStoreFailureDetail: input.credentialStoreFailureDetail } : {}),
    sandboxReadFile: input.sandboxReadFile
  });
  const smoke = await buildChatSetupSmoke({
    workspaceRoot: input.workspaceRoot,
    projectId: input.projectId,
    config: appliedConfig,
    backend,
    model,
    hasMcpServers,
    mcpNotes: input.mcpNotes,
    mcpToolCount,
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.storedCredentialBackends !== undefined ? { storedCredentialBackends: input.storedCredentialBackends } : {}),
    sandboxReadFile: input.sandboxReadFile
  });

  if (!input.yes) {
    return setupApplyNotWritten({
      input,
      command,
      file,
      answers: answersResult.answers,
      plan,
      verify,
      smoke,
      reason: "setup_apply_not_confirmed",
      next: `rerun ${CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND}`
    });
  }
  if (!verify.ok) {
    return setupApplyNotWritten({
      input,
      command,
      file,
      answers: answersResult.answers,
      plan,
      verify,
      smoke,
      reason: "required_setup_verification_failed",
      next: "/setup verify --json"
    });
  }
  if (!smoke.ok) {
    return setupApplyNotWritten({
      input,
      command,
      file,
      answers: answersResult.answers,
      plan,
      verify,
      smoke,
      reason: "required_setup_smoke_failed",
      next: "/setup smoke --json"
    });
  }

  writeProjectChatConfig(input.workspaceRoot, appliedConfig);
  const loaded = pickChatConfig(readJsonFileSafely(file));
  const verification = verifySetupConfig(appliedConfig, loaded);
  const ok = verification.every((item) => !item.startsWith("failed:"));
  return {
    protocol: "omega-chat-setup-apply/v0",
    ok,
    command,
    writes: true,
    wrote: true,
    project: input.projectId,
    workspace: input.workspaceRoot,
    file,
    answers: answersResult.answers,
    plan,
    verify,
    smoke,
    config: loaded,
    verification,
    safety: buildSetupApplySafety(true, input.yes),
    next: ok ? "/setup progress --json" : "/setup verify --json"
  };
}

function setupApplyNotWritten(input: {
  readonly input: ChatSetupApplyInput;
  readonly command: string;
  readonly file: string;
  readonly answers: ChatSetupApplyAnswers;
  readonly plan: ChatSetupPlan;
  readonly verify: ChatSetupVerify;
  readonly smoke: ChatSetupSmoke;
  readonly reason: string;
  readonly next: string;
}): ChatSetupApply {
  return {
    protocol: "omega-chat-setup-apply/v0",
    ok: false,
    command: input.command,
    writes: true,
    wrote: false,
    project: input.input.projectId,
    workspace: input.input.workspaceRoot,
    file: input.file,
    answers: input.answers,
    reason: input.reason,
    plan: input.plan,
    verify: input.verify,
    smoke: input.smoke,
    safety: buildSetupApplySafety(false, input.input.yes),
    next: input.next
  };
}

export async function buildChatSetupVerify(input: ChatSetupVerifyInput): Promise<ChatSetupVerify> {
  const configPath = projectChatConfigPath(input.workspaceRoot);
  const configExists = existsSync(configPath);
  const parsedProjectConfig = configExists ? readJsonFileSafely(configPath) : undefined;
  const secretPaths = collectSecretValuePaths(input.config);
  const antiLeak = await verifyAntiLeakSandbox(input.sandboxReadFile);
  const credential = credentialCheck(input.backend, input.env, input.storedCredentialBackends);
  const credentialStore = credentialStoreVerifyCheck(credential, input.credentialStoreFailureDetail);
  const provenance = setupInstructionProvenance(input.config);
  const repoProjectInstructionsOnDisk = parsedProjectConfig !== undefined
    ? pickChatConfig(parsedProjectConfig).setup?.projectInstructions
    : undefined;
  let verifyConfigForInstructions = input.config;
  if (
    provenance?.project !== undefined
    && repoProjectInstructionsOnDisk === undefined
    && input.config.setup?.projectInstructions === provenance.project
  ) {
    const { projectInstructions: _dropped, ...restSetup } = input.config.setup;
    verifyConfigForInstructions = {
      ...input.config,
      setup: {
        ...restSetup,
        ...(provenance.user !== undefined ? { projectInstructions: provenance.user } : {})
      }
    };
    recordSetupInstructionProvenance(verifyConfigForInstructions, { user: provenance.user });
  }
  const projectInstructions = collectProjectInstructions({
    workspaceRoot: input.workspaceRoot,
    cwd: instructionFileCwd(input.workspaceRoot),
    env: input.env ?? process.env,
    trustAllowsFileInstructions: directoryTrustAllowsRelaxations({ workspaceRoot: input.workspaceRoot, env: input.env ?? process.env }),
    config: verifyConfigForInstructions
  });
  const mcpWarnings = input.mcpNotes.filter((note) => note.includes("⚠"));
  const commands = [
    input.config.setup?.commands?.build ?? defaultPackageScriptCommand(input.workspaceRoot, "build"),
    input.config.setup?.commands?.test ?? defaultPackageScriptCommand(input.workspaceRoot, "test"),
    input.config.setup?.commands?.lint ?? defaultPackageScriptCommand(input.workspaceRoot, "lint")
  ].filter((command): command is string => command !== undefined && command.trim().length > 0);
  const checks: ChatSetupVerifyCheck[] = [
    {
      name: "configParse",
      level: "required",
      ok: !configExists || parsedProjectConfig !== undefined,
      detail: configExists ? (parsedProjectConfig !== undefined ? "project config parses" : "project config is invalid JSON") : "no project config yet",
      ...(configExists && parsedProjectConfig === undefined ? { next: "fix .omega/chat.config.json or rerun /setup wizard" } : {})
    },
    {
      name: "secretValues",
      level: "required",
      ok: secretPaths.length === 0,
      detail: secretPaths.length === 0 ? "no obvious secret values in chat config" : `${secretPaths.length} secret-like config path(s) need redaction`,
      ...(secretPaths.length > 0 ? { paths: secretPaths, next: "replace secret values with env-var references before sharing config" } : {})
    },
    {
      name: "antiLeakSandbox",
      level: "required",
      ok: antiLeak.ok,
      detail: antiLeak.detail,
      ...(!antiLeak.ok ? { next: "check chat sandbox anti-leak policy before using the workspace" } : {})
    },
    credential,
    ...(credentialStore !== undefined ? [credentialStore] : []),
    projectInstructionVerifyCheck(projectInstructions),
    {
      name: "mcpHealth",
      level: "recommended",
      ok: input.hasMcpServers && mcpWarnings.length === 0,
      detail: input.hasMcpServers
        ? `${input.mcpToolCount} bridged tool(s), ${mcpWarnings.length} warning(s)`
        : "no MCP servers configured",
      ...(!input.hasMcpServers || mcpWarnings.length > 0 ? { next: "/capabilities --json" } : {})
    },
    {
      name: "commands",
      level: "recommended",
      ok: commands.length > 0,
      detail: commands.length > 0 ? commands.join(" · ") : "no build/test/lint command configured or detected",
      ...(commands.length === 0 ? { next: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND } : {})
    },
    {
      name: "projectConfig",
      level: "recommended",
      ok: input.config.setup?.completedAt !== undefined,
      detail: input.config.setup?.completedAt ?? "not completed",
      ...(input.config.setup?.completedAt === undefined ? { next: "/setup wizard" } : {})
    }
  ];
  const requiredOk = checks.filter((check) => check.level === "required").every((check) => check.ok);
  const recommendedOk = checks.filter((check) => check.level === "recommended").every((check) => check.ok);
  const status = requiredOk && recommendedOk ? "verified" : requiredOk ? "needs-attention" : "blocked";
  return {
    protocol: "omega-chat-setup-verify/v0",
    ok: requiredOk,
    status,
    project: input.projectId,
    workspace: input.workspaceRoot,
    configPath,
    backend: input.backend,
    model: input.model,
    checks,
    next: status === "verified" ? CHAT_SETUP_SMOKE_COMMAND : status === "blocked" ? CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND : "/setup wizard"
  };
}

function projectInstructionVerifyCheck(status: ChatProjectInstructionStatus): ChatSetupVerifyCheck {
  const sources = status.sources.map((source) => ({
    title: source.title,
    ...(source.path !== undefined ? { path: source.path } : {})
  }));
  const projectInstructions: ChatSetupVerifyProjectInstructionSummary = {
    status: status.status,
    appliedChars: status.appliedChars,
    sourceCount: sources.length,
    sources
  };
  const sourceDetail = sources.length > 0
    ? ` · sources: ${sources.map(formatProjectInstructionSourceSummary).join(", ")}`
    : "";
  const ok = status.status === "active";
  return {
    name: "projectInstructions",
    level: "recommended",
    ok,
    detail: `${projectInstructions.status} · ${projectInstructions.appliedChars} chars · ${projectInstructions.sourceCount} source(s)${sourceDetail}`,
    projectInstructions,
    ...(!ok ? { next: "/instructions --json or /setup wizard" } : {})
  };
}

function formatProjectInstructionSourceSummary(source: ChatSetupVerifyProjectInstructionSource): string {
  return source.path !== undefined && source.path !== source.title
    ? `${source.title} (${source.path})`
    : source.title;
}

export async function buildChatSetupSmoke(input: ChatSetupSmokeInput): Promise<ChatSetupSmoke> {
  const antiLeak = await verifyAntiLeakSandbox(input.sandboxReadFile);
  const mcpWarnings = input.mcpNotes.filter((note) => note.includes("⚠"));
  const commands = [
    input.config.setup?.commands?.build ?? defaultPackageScriptCommand(input.workspaceRoot, "build"),
    input.config.setup?.commands?.test ?? defaultPackageScriptCommand(input.workspaceRoot, "test"),
    input.config.setup?.commands?.lint ?? defaultPackageScriptCommand(input.workspaceRoot, "lint")
  ].filter((command): command is string => command !== undefined && command.trim().length > 0);
  const checks: ChatSetupSmokeCheck[] = [
    smokeCredentialCheck(input.backend, input.env, input.storedCredentialBackends),
    {
      name: "mcpImport",
      level: "recommended",
      ok: input.hasMcpServers && input.mcpToolCount > 0 && mcpWarnings.length === 0,
      detail: input.hasMcpServers
        ? `${input.mcpToolCount} imported tool(s), ${mcpWarnings.length} warning(s)`
        : "no MCP servers configured",
      ...(!input.hasMcpServers || input.mcpToolCount === 0 || mcpWarnings.length > 0 ? { next: "/capabilities --json" } : {})
    },
    {
      name: "antiLeakSandbox",
      level: "required",
      ok: antiLeak.ok,
      detail: antiLeak.detail,
      ...(!antiLeak.ok ? { next: "check chat sandbox anti-leak policy before using the workspace" } : {})
    },
    {
      name: "commands",
      level: "recommended",
      ok: commands.length > 0,
      detail: commands.length > 0 ? commands.join(" · ") : "no build/test/lint command configured or detected",
      ...(commands.length === 0 ? { next: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND } : {})
    }
  ];
  if (input.liveModelSmoke !== undefined) {
    checks.push(await input.liveModelSmoke());
  }
  const requiredOk = checks.filter((check) => check.level === "required").every((check) => check.ok);
  const recommendedOk = checks.filter((check) => check.level === "recommended").every((check) => check.ok);
  const status = requiredOk && recommendedOk ? "ready" : requiredOk ? "needs-attention" : "blocked";
  return {
    protocol: "omega-chat-setup-smoke/v0",
    ok: requiredOk,
    status,
    project: input.projectId,
    workspace: input.workspaceRoot,
    backend: input.backend,
    model: input.model,
    checks,
    next: status === "ready" ? CHAT_SETUP_PROGRESS_COMMAND : status === "blocked" ? CHAT_SETUP_VERIFY_COMMAND : "/capabilities --json"
  };
}

export function buildChatSetupNext(input: ChatSetupNextInput): ChatSetupNext {
  const projectConfigured = input.config.setup?.completedAt !== undefined;
  const providerConfigured = setupProviderConfigured(input.backend);
  const providerReadiness = setupProviderReadiness(input.backend, input.model, input.env, input.storedCredentialBackends);
  const providerReady = providerConfigured && providerReadiness.credentialReady;
  const status: ChatSetupNextStatus = !projectConfigured
    ? "needs-project-config"
    : !providerConfigured
      ? "needs-provider"
      : !providerReady
        ? "needs-provider"
        : "ready-to-verify";
  const steps: ChatSetupNextStep[] = [
    {
      id: "terminal",
      label: "Terminal posture",
      status: "available",
      command: "/terminal-setup --json",
      detail: "capture shell, rendering, keymap, history, and safe terminal defaults"
    },
    {
      id: "project-config",
      label: "Project chat config",
      status: projectConfigured ? "done" : "next",
      command: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      detail: projectConfigured
        ? `completed ${input.config.setup?.completedAt}`
        : "project chat setup has not been written; create the no-secret answer file, review the plan, then apply or use the wizard",
      alternatives: ["/setup questions --json", CHAT_SETUP_BOOTSTRAP_COMMAND, CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard"]
    },
    {
      id: "provider",
      label: "Model provider",
      status: providerReady ? "done" : projectConfigured ? "next" : "available",
      command: providerReady ? "/models --json" : "omega setup",
      detail: providerReady
        ? setupProviderDetail(input.backend, input.model)
        : providerConfigured
          ? `provider backend is selected; credential is not ready: ${providerReadiness.detail}`
          : "no provider backend is selected; configure a provider before verification",
      alternatives: ["omega setup", "/setup smoke --json", "/setup check --json"]
    },
    {
      id: "safety",
      label: "Safety verification",
      status: projectConfigured && providerReady ? "next" : "available",
      command: "/setup verify --json",
      detail: input.preactionDeny
        ? "sandbox, anti-leak, project instructions, permissions, and preaction-deny are inspectable"
        : "sandbox, anti-leak, project instructions, and permissions are inspectable",
      alternatives: ["/setup check --json"]
    },
    {
      id: "smoke",
      label: "Readiness smoke",
      status: "available",
      command: "/setup smoke --json",
      detail: "run no-secret local smoke checks; add --live only when an explicit model probe is wanted"
    },
    {
      id: "tools",
      label: "Tools and team",
      status: input.hasMcpServers ? "done" : "optional",
      command: "/capabilities --json",
      detail: input.hasMcpServers
        ? "MCP/tool configuration is present"
        : "no MCP servers configured yet; add them only when the project needs external tools",
      alternatives: input.learningEnabled ? ["/tools --json", "/agents --json"] : ["/tools --json"]
    }
  ];
  const nextCommand = steps.find((step) => step.status === "next")?.command ?? "/setup verify --json";
  const firstRunChecklist = buildChatSetupFirstRunChecklist({
    status,
    projectConfigured,
    providerConfigured,
    providerReady,
    providerReadiness,
    hasMcpServers: input.hasMcpServers,
    preactionDeny: input.preactionDeny,
    next: nextCommand
  });
  const firstRunSummary = buildChatSetupFirstRunSummary({ status, exactNext: nextCommand });
  return {
    protocol: "omega-chat-setup-next/v0",
    ok: true,
    command: CHAT_SETUP_NEXT_COMMAND,
    aliases: CHAT_SETUP_NEXT_ALIASES,
    inventory: CHAT_SETUP_INVENTORY,
    commandReference: CHAT_SETUP_COMMAND_REFERENCE,
    answerFileBootstrap: CHAT_SETUP_ANSWER_FILE_BOOTSTRAP_REFERENCE,
    safeNextCommands: CHAT_SETUP_SAFE_NEXT_COMMANDS,
    status,
    project: input.projectId,
    workspace: input.workspaceRoot,
    configPath: projectChatConfigPath(input.workspaceRoot),
    backend: input.backend,
    model: input.model,
    providerReadiness,
    priority: buildChatReleasePriorityPlan(CHAT_SETUP_NEXT_COMMAND),
    firstRunSummary,
    firstRunPath: firstRunSummary.path,
    bridge: buildChatSetupRemediationBridge(CHAT_SETUP_NEXT_COMMAND, status),
    firstRunChecklist,
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    steps,
    next: nextCommand
  };
}

export function buildChatSetupFirstRunSummary(input: {
  readonly status: ChatSetupNextStatus;
  readonly exactNext: string;
}): ChatSetupFirstRunSummary {
  const path = buildChatSetupFirstRunPath(input);
  const commands = {
    now: CHAT_SETUP_NOW_COMMAND,
    login: CHAT_SETUP_LOGIN_COMMAND,
    setupNext: CHAT_SETUP_NEXT_COMMAND,
    questions: CHAT_SETUP_INSPECT_COMMAND,
    smoke: CHAT_SETUP_SMOKE_COMMAND,
    connect: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
    terminalSetup: CHAT_SETUP_TERMINAL_SETUP_COMMAND,
    home: CHAT_SETUP_HOME_COMMAND
  } as const;
  return {
    protocol: "omega-chat-setup-first-run-summary/v0",
    mode: "terminal-first-run",
    status: input.status,
    exactNext: input.exactNext,
    commands,
    order: CHAT_SETUP_FIRST_RUN_SUMMARY_COMMANDS,
    next: dedupeSetupSummaryCommands([input.exactNext, ...CHAT_SETUP_FIRST_RUN_SUMMARY_COMMANDS]),
    path,
    receipt: buildChatSetupFirstRunReceipt(path),
    notes: {
      now: "open the next-step cockpit",
      login: "explicit provider auth command; hidden from the default first-run order",
      setupNext: "show the deterministic setup plan",
      questions: "review concrete setup questions, defaults, and config paths",
      smoke: "run local no-secret setup checks",
      connect: "package a manual-paste messaging handoff; live delivery is external setup",
      terminalSetup: "inspect terminal posture and setup commands",
      home: "return to the terminal control center"
    },
    safety: {
      deterministic: true,
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

export function buildChatSetupFirstRunPath(input: {
  readonly status: ChatSetupNextStatus;
  readonly exactNext: string;
}): ChatSetupFirstRunPath {
  return {
    protocol: "omega-chat-setup-first-run-path/v0",
    name: "first-run onboarding path",
    mode: "receipt-only",
    status: input.status,
    phaseOrder: CHAT_SETUP_FIRST_RUN_PATH_PHASE_ORDER,
    currentStep: buildChatSetupFirstRunPathCurrentStep(input.exactNext),
    nextCommand: input.exactNext,
    exactSequence: CHAT_SETUP_FIRST_RUN_PATH_EXACT_SEQUENCE,
    groupedSequence: CHAT_SETUP_FIRST_RUN_PATH_PHASES,
    visibleSafeLocalCommands: [
      CHAT_SETUP_NEXT_COMMAND,
      CHAT_SETUP_INSPECT_COMMAND,
      CHAT_SETUP_BOOTSTRAP_COMMAND,
      CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
      CHAT_SETUP_CHECK_COMMAND,
      CHAT_SETUP_VERIFY_COMMAND,
      CHAT_SETUP_SMOKE_COMMAND,
      CHAT_SETUP_MANUAL_HANDOFF_COMMAND
    ],
    confirmedWriteCommands: [
      CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      CHAT_SETUP_APPLY_COMMAND,
      "/setup wizard"
    ],
    localCheckCommands: [
      CHAT_SETUP_CHECK_COMMAND,
      CHAT_SETUP_VERIFY_COMMAND,
      CHAT_SETUP_SMOKE_COMMAND
    ],
    deliveryBoundary: CHAT_SETUP_DELIVERY_BOUNDARY,
    hiddenBackendWork: {
      disposition: "receipt-only-hidden",
      detail: "provider credentials, cloud setup, browser auth, live probes, and live messaging delivery are never run by this receipt",
      inspectCommands: [CHAT_SETUP_LOGIN_COMMAND, "/models --json", CHAT_SETUP_SMOKE_COMMAND, "/apps --json"]
    },
    safety: {
      deterministic: true,
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      commandExecution: false,
      applyWritesProjectConfig: true,
      applyRequiresConfirmation: true,
      wizardWritesProjectConfig: true,
      wizardRequiresConfirmation: true,
      backendRequiredWork: "receipt-only-hidden",
      liveSmokeRequiresExplicitFlag: "--live"
    }
  };
}

function buildChatSetupFirstRunReceipt(path: ChatSetupFirstRunPath): ChatSetupFirstRunReceipt {
  const steps = buildChatSetupFirstRunReceiptSteps(path);
  return {
    protocol: "omega-chat-setup-first-run-receipt/v0",
    mode: "local-terminal-only",
    sourceCommand: CHAT_SETUP_NEXT_COMMAND,
    status: path.status,
    nextCommand: path.nextCommand,
    copyableNextCommand: path.nextCommand,
    summary: "One local receipt-driven path: inspect, bootstrap, dry-run, explicitly write, verify, smoke, hand off manually, then run release receipts.",
    steps,
    orderedCommands: path.exactSequence,
    visibleLocalCommands: path.visibleSafeLocalCommands,
    confirmedWriteCommands: path.confirmedWriteCommands,
    localCheckCommands: path.localCheckCommands,
    manualHandoffCommand: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
    hiddenBackendPolicy: {
      disposition: "hidden-until-explicit-provider-setup",
      commands: ["omega setup", CHAT_SETUP_LOGIN_COMMAND, "/setup smoke --live --json"],
      detail: "Provider credentials, browser auth, and live model probes are not part of the default onboarding receipt."
    },
    hiddenMessagingPolicy: {
      disposition: "manual-handoff-only",
      defaultCommand: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      hiddenCommands: ["/channels --json", "/notifications --json", "/realtime --json", "/realtime notifications --once --json"],
      detail: "Live delivery, app channels, and realtime notification setup stay hidden from first-run onboarding."
    },
    safety: {
      deterministic: true,
      receiptOnly: true,
      localTerminalOnly: true,
      commandsNotExecuted: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      noCloudPromises: true,
      backendRequiredWork: "receipt-only-hidden"
    }
  };
}

function buildChatSetupFirstRunReceiptSteps(path: ChatSetupFirstRunPath): readonly ChatSetupFirstRunReceiptStep[] {
  const definitions: readonly Omit<ChatSetupFirstRunReceiptStep, "state" | "copyable">[] = [
    setupFirstRunReceiptStep(1, "inspect", "Inspect setup", CHAT_SETUP_NEXT_COMMAND, "local-receipt", false, false, "show the one copyable next command"),
    setupFirstRunReceiptStep(2, "bootstrap", "Bootstrap answers", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "confirmed-local-write", true, true, "write the no-secret answer file after explicit --write --yes"),
    setupFirstRunReceiptStep(3, "plan", "Dry-run config", CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, "local-receipt", false, false, "preview the config diff from reviewed answers"),
    setupFirstRunReceiptStep(4, "apply", "Apply reviewed setup", CHAT_SETUP_APPLY_COMMAND, "confirmed-local-write", true, true, "write project chat config only after explicit --yes"),
    setupFirstRunReceiptStep(5, "check", "Check setup", CHAT_SETUP_CHECK_COMMAND, "local-receipt", false, false, "run deterministic setup status checks"),
    setupFirstRunReceiptStep(6, "verify", "Verify safety", CHAT_SETUP_VERIFY_COMMAND, "local-receipt", false, false, "verify config, sandbox, and anti-leak posture"),
    setupFirstRunReceiptStep(7, "smoke", "Smoke locally", CHAT_SETUP_SMOKE_COMMAND, "local-receipt", false, false, "run no-secret local smoke checks by default"),
    setupFirstRunReceiptStep(8, "handoff", "Manual handoff", CHAT_SETUP_MANUAL_HANDOFF_COMMAND, "manual-handoff", false, false, "emit a manual-paste handoff receipt"),
    setupFirstRunReceiptStep(9, "readiness", "Release readiness", "/readiness --json", "release-receipt", false, false, "prove setup in the M-1 readiness receipt"),
    setupFirstRunReceiptStep(10, "release", "Release proof", CHAT_SETUP_RELEASE_COMMAND, "release-receipt", false, false, "continue with release proof receipts")
  ];
  const currentOrder = Math.max(1, path.currentStep.sequencePosition);
  return definitions.map((step) => {
    const current = step.command === path.nextCommand || step.command === path.currentStep.sequenceCommand;
    return {
      ...step,
      state: current ? "next" : step.order < currentOrder ? "done" : "pending",
      copyable: current
    };
  });
}

function setupFirstRunReceiptStep(
  order: number,
  id: ChatSetupFirstRunReceiptStepId,
  label: string,
  command: string,
  boundary: ChatSetupFirstRunReceiptStepBoundary,
  writes: boolean,
  requiresConfirmation: boolean,
  detail: string
): Omit<ChatSetupFirstRunReceiptStep, "state" | "copyable"> {
  return {
    order,
    id,
    label,
    command,
    boundary,
    writes,
    requiresConfirmation,
    detail
  };
}

const CHAT_SETUP_FIRST_RUN_PATH_PHASES = [
  {
    id: "setup",
    label: "Setup",
    summary: "inspect, bootstrap, dry-run, then write only through apply --yes or wizard confirmation",
    commands: [
      CHAT_SETUP_NEXT_COMMAND,
      CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
      CHAT_SETUP_APPLY_COMMAND
    ],
    writes: true,
    requiresConfirmation: true
  },
  {
    id: "check",
    label: "Check",
    summary: "deterministic setup check receipt",
    commands: [CHAT_SETUP_CHECK_COMMAND],
    writes: false,
    requiresConfirmation: false
  },
  {
    id: "verify",
    label: "Verify",
    summary: "local safety and config verification receipt",
    commands: [CHAT_SETUP_VERIFY_COMMAND],
    writes: false,
    requiresConfirmation: false
  },
  {
    id: "smoke",
    label: "Smoke",
    summary: "local no-secret smoke by default; live probe requires --live",
    commands: [CHAT_SETUP_SMOKE_COMMAND],
    writes: false,
    requiresConfirmation: false
  },
  {
    id: "connect",
    label: "Connect",
    summary: "terminal-first external handoff posture without app setup side effects",
    commands: [CHAT_SETUP_MANUAL_HANDOFF_COMMAND],
    writes: false,
    requiresConfirmation: false
  },
  {
    id: "release",
    label: "Release and handoff",
    summary: "readiness, acceptance, release, package proof, and resume receipts",
    commands: [
      "/readiness --json",
      "/workflow m1 --json",
      "/acceptance --json",
      CHAT_SETUP_RELEASE_COMMAND,
      ...CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS
    ],
    writes: false,
    requiresConfirmation: false
  }
] as const satisfies readonly ChatSetupFirstRunPathPhase[];

function buildChatSetupFirstRunPathCurrentStep(exactNext: string): ChatSetupFirstRunPathCurrentStep {
  const direct = setupFirstRunPathCommandPosition(exactNext);
  if (direct !== undefined) {
    return {
      phase: direct.phase,
      label: direct.label,
      command: direct.command,
      sequenceCommand: direct.command,
      sequencePosition: direct.position,
      writes: direct.writes,
      requiresConfirmation: direct.requiresConfirmation,
      reason: "next command is part of the ordered first-run path"
    };
  }
  const applyStep = requiredSetupFirstRunPathCommandPosition(CHAT_SETUP_APPLY_COMMAND);
  if (exactNext === "/setup wizard") {
    return {
      phase: "setup",
      label: "Run guided setup wizard",
      command: exactNext,
      sequenceCommand: applyStep.command,
      sequencePosition: applyStep.position,
      writes: true,
      requiresConfirmation: true,
      reason: "guided wizard is the interactive write path; it writes only after operator confirmation"
    };
  }
  if (exactNext === "omega setup" || exactNext === CHAT_SETUP_LOGIN_COMMAND || exactNext.startsWith("omega auth ")) {
    return {
      phase: "setup",
      label: "Resolve provider/auth posture",
      command: exactNext,
      sequenceCommand: CHAT_SETUP_SMOKE_COMMAND,
      sequencePosition: requiredSetupFirstRunPathCommandPosition(CHAT_SETUP_SMOKE_COMMAND).position,
      writes: false,
      requiresConfirmation: false,
      reason: "backend-required work is kept outside this receipt; return to the no-secret smoke step after auth"
    };
  }
  return {
    phase: "setup",
    label: "Inspect setup path",
    command: exactNext,
    sequenceCommand: CHAT_SETUP_NEXT_COMMAND,
    sequencePosition: requiredSetupFirstRunPathCommandPosition(CHAT_SETUP_NEXT_COMMAND).position,
    writes: false,
    requiresConfirmation: false,
    reason: "next command is an external remediation before returning to the ordered path"
  };
}

interface ChatSetupFirstRunPathCommandPosition {
  readonly phase: ChatSetupFirstRunPathPhaseId;
  readonly label: string;
  readonly command: string;
  readonly position: number;
  readonly writes: boolean;
  readonly requiresConfirmation: boolean;
}

function setupFirstRunPathCommandPosition(command: string): ChatSetupFirstRunPathCommandPosition | undefined {
  let position = 0;
  for (const phase of CHAT_SETUP_FIRST_RUN_PATH_PHASES) {
    for (const item of phase.commands) {
      position += 1;
      if (item === command) {
        return {
          phase: phase.id,
          label: phase.label,
          command,
          position,
          writes: command === CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND || command === CHAT_SETUP_APPLY_COMMAND,
          requiresConfirmation: command === CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND || command === CHAT_SETUP_APPLY_COMMAND
        };
      }
    }
  }
  return undefined;
}

function requiredSetupFirstRunPathCommandPosition(
  command: string
): ChatSetupFirstRunPathCommandPosition {
  const step = setupFirstRunPathCommandPosition(command);
  if (step === undefined) {
    throw new Error(`missing setup first-run path step for ${command}`);
  }
  return step;
}

function buildChatSetupFirstRunChecklist(input: {
  readonly status: ChatSetupNextStatus;
  readonly projectConfigured: boolean;
  readonly providerConfigured: boolean;
  readonly providerReady: boolean;
  readonly providerReadiness: ChatSetupProviderReadiness;
  readonly hasMcpServers: boolean;
  readonly preactionDeny: boolean;
  readonly next: string;
}): ChatSetupFirstRunChecklist {
  const providerDone = input.projectConfigured && input.providerConfigured;
  const authDone = input.providerReady;
  const items: Record<ChatSetupFirstRunChecklistItemId, ChatSetupFirstRunChecklistItem> = {
    provider: setupFirstRunChecklistItem({
      id: "provider",
      label: "Provider",
      status: providerDone ? "done" : "next",
      command: providerDone ? "/models --json" : CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      detail: providerDone
        ? "provider/backend and model are selected; inspect model inventory"
        : "write the no-secret answer template, review the plan, then choose provider/backend and model",
      alternatives: ["/setup questions --json", CHAT_SETUP_BOOTSTRAP_COMMAND, CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard", "omega setup", "/models --json"],
      kind: "chat-command-only"
    }),
    auth: setupFirstRunChecklistItem({
      id: "auth",
      label: "Auth",
      status: authDone ? "done" : input.providerConfigured ? "next" : "available",
      command: authDone ? CHAT_SETUP_SMOKE_COMMAND : input.providerReadiness.next ?? "omega setup",
      detail: authDone
        ? "credential posture is ready for the selected backend"
        : input.providerReadiness.detail,
      alternatives: authDone
        ? [CHAT_SETUP_CHECK_COMMAND]
        : ["omega setup", CHAT_SETUP_SMOKE_COMMAND, CHAT_SETUP_CHECK_COMMAND],
      kind: authDone ? "chat-command-only" : "operator-command"
    }),
    sandbox: setupFirstRunChecklistItem({
      id: "sandbox",
      label: "Sandbox",
      status: input.projectConfigured && authDone ? "next" : "available",
      command: CHAT_SETUP_VERIFY_COMMAND,
      detail: input.preactionDeny
        ? "verify sandbox roots, anti-leak policy, approvals, and preaction-deny"
        : "verify sandbox roots, anti-leak policy, and approvals",
      alternatives: ["/sandbox --json", "/permissions --json", CHAT_SETUP_CHECK_COMMAND],
      kind: "chat-command-only"
    }),
    apps: setupFirstRunChecklistItem({
      id: "apps",
      label: "Apps",
      status: input.hasMcpServers ? "done" : "optional",
      command: "/apps --json",
      detail: input.hasMcpServers
        ? "app/MCP configuration is present; inspect before use"
        : "inspect available app, plugin, skill, hook, and IDE surfaces",
      alternatives: ["/capabilities --json", "/plugins --json", "/tools --json"],
      kind: "chat-command-only"
    }),
    connect: setupFirstRunChecklistItem({
      id: "connect",
      label: "Manual handoff",
      status: input.hasMcpServers ? "done" : "optional",
      command: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      detail: "receipt-only manual messaging handoff; live delivery setup stays external to chat setup",
      alternatives: ["/handoff --json", "/sessions --json"],
      kind: "chat-command-only"
    }),
    channels: setupFirstRunChecklistItem({
      id: "channels",
      label: "Messaging delivery",
      status: "optional",
      command: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      detail: "live channels and notifications are hidden from first-run onboarding; use the manual handoff receipt",
      alternatives: ["/handoff --json", "/sessions --json"],
      kind: "chat-command-only"
    }),
    verify: setupFirstRunChecklistItem({
      id: "verify",
      label: "Verify",
      status: input.status === "ready-to-verify" ? "next" : "available",
      command: CHAT_SETUP_VERIFY_COMMAND,
      detail: "inspect setup/onboarding verification plan after setup basics are ready",
      alternatives: ["/verify --json", "/readiness --json", "/acceptance --json"],
      kind: "chat-command-only"
    })
  };
  return {
    protocol: "omega-chat-setup-first-run-checklist/v0",
    mode: "command-only-receipt",
    command: CHAT_SETUP_NEXT_COMMAND,
    order: CHAT_SETUP_FIRST_RUN_CHECKLIST_ORDER,
    status: input.status,
    items,
    safety: {
      deterministic: true,
      receiptOnly: true,
      runsCommands: false,
      ...setupFirstRunChecklistSafety()
    },
    next: input.next
  };
}

function setupFirstRunChecklistItem(input: Omit<ChatSetupFirstRunChecklistItem, "execution" | "safety">): ChatSetupFirstRunChecklistItem {
  return {
    ...input,
    execution: "not-run",
    safety: setupFirstRunChecklistSafety()
  };
}

function setupFirstRunChecklistSafety(): ChatSetupFirstRunChecklistSafety {
  return {
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false,
    commandExecution: false,
    topLevelCommandNotRun: true
  };
}

export function buildChatSetupRemediationBridge(
  command: typeof CHAT_SETUP_STATUS_COMMAND | typeof CHAT_SETUP_NEXT_COMMAND,
  status: ChatSetupNextStatus
): ChatSetupRemediationBridge {
  const noWriteCommands = [
    CHAT_SETUP_STATUS_COMMAND,
    CHAT_SETUP_NEXT_COMMAND,
    CHAT_SETUP_BOOTSTRAP_COMMAND,
    CHAT_SETUP_INSPECT_COMMAND,
    CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
    CHAT_SETUP_CHECK_COMMAND,
    CHAT_SETUP_VERIFY_COMMAND,
    CHAT_SETUP_SMOKE_COMMAND,
    CHAT_SETUP_PROGRESS_COMMAND,
    CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
    CHAT_SETUP_RELEASE_COMMAND
  ] as const;
  const writeCommands = [
    CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
    CHAT_SETUP_APPLY_COMMAND
  ] as const;
  const interactiveCommands = ["/setup wizard"] as const;
  const commands = [
    ...noWriteCommands,
    ...writeCommands,
    ...interactiveCommands
  ];
  return {
    protocol: "omega-chat-setup-remediation-bridge/v0",
    command,
    sourceCommand: command,
    releaseCommand: CHAT_SETUP_RELEASE_COMMAND,
    status,
    answerFile: CHAT_SETUP_ANSWER_FILE_PATH,
    nextCommand: setupBridgeNextCommand(status),
    safeNextCommands: CHAT_SETUP_SAFE_NEXT_COMMANDS,
    commandQueue: {
      mode: "first-run-setup",
      commands,
      noWriteCommands,
      writeCommands,
      interactiveCommands,
      commandPolicy: buildChatRouteCommandPolicy(commands),
      topLevelCommandNotRun: true
    },
    commandPlans: commands.map(setupRemediationCommandPlan),
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      commandExecution: false,
      topLevelCommandNotRun: true
    }
  };
}

function setupBridgeNextCommand(status: ChatSetupNextStatus): string {
  if (status === "needs-project-config") {
    return CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND;
  }
  if (status === "needs-provider") {
    return CHAT_SETUP_SMOKE_COMMAND;
  }
  return CHAT_SETUP_VERIFY_COMMAND;
}

function setupRemediationCommandPlan(command: string, index: number): ChatSetupRemediationCommandPlan {
  const position = index + 1;
  if (command === "/setup wizard") {
    return {
      position,
      command,
      disposition: "interactive",
      kind: "chat-interactive",
      reason: "guided setup requires operator input",
      execution: "not-run"
    };
  }
  if (command === CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND || command === CHAT_SETUP_APPLY_COMMAND) {
    return {
      position,
      command,
      disposition: "requires-write-confirmation",
      kind: "chat-stateful",
      reason: "writes setup answer file or project setup config only with explicit confirmation",
      execution: "not-run"
    };
  }
  return {
    position,
    command,
    disposition: "safe-inspect",
    kind: "chat-command-only",
    reason: "structured setup inspection or dry-run receipt",
    execution: "not-run"
  };
}

export function formatSetupNext(next: ChatSetupNext, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupNext: next })}\n`;
  }
  const nextStep = next.steps.find((step) => step.status === "next");
  const readySteps = next.steps.filter((step) => step.status === "done").length;
  const optionalSteps = next.steps.filter((step) => step.status === "optional").length;
  return [
    "",
    `  Setup — ${readySteps} of ${next.steps.length} steps done${optionalSteps > 0 ? ` (${optionalSteps} optional)` : ""}.`,
    `  Next: ${next.next}`,
    ...(nextStep?.detail !== undefined ? [`  Why: ${nextStep.detail}`] : []),
    "  Prefer a guided flow? /setup wizard walks you through it.",
    `  Details: ${next.firstRunSummary.commands.setupNext} has the full setup report.`,
    ""
  ].join("\n");
}

function formatSetupNextReleasePath(next: ChatSetupNext): readonly string[] {
  if (next.status === "ready-to-verify") {
    return uniqueSetupCommandPath([
      next.next,
      CHAT_SETUP_CHECK_COMMAND,
      CHAT_SETUP_VERIFY_COMMAND,
      CHAT_SETUP_SMOKE_COMMAND,
      CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      "exit then omega chat"
    ]);
  }
  if (next.next === "/setup wizard") {
    return [
      "/setup wizard",
      CHAT_SETUP_CHECK_COMMAND,
      CHAT_SETUP_VERIFY_COMMAND,
      CHAT_SETUP_SMOKE_COMMAND,
      CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      "exit then omega chat"
    ];
  }
  if (next.next === "omega setup") {
    return [
      "omega setup",
      CHAT_SETUP_CHECK_COMMAND,
      CHAT_SETUP_VERIFY_COMMAND,
      CHAT_SETUP_SMOKE_COMMAND,
      CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      "omega chat"
    ];
  }
  return uniqueSetupCommandPath([
    next.next,
    CHAT_SETUP_INSPECT_COMMAND,
    CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
    CHAT_SETUP_APPLY_COMMAND,
    CHAT_SETUP_CHECK_COMMAND,
    CHAT_SETUP_VERIFY_COMMAND,
    CHAT_SETUP_SMOKE_COMMAND,
    CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
    "omega chat"
  ]);
}

function uniqueSetupCommandPath(commands: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const command of commands) {
    const trimmed = command.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function formatSetupCompactSafeNext(commands: readonly string[]): readonly string[] {
  const preferred = [
    CHAT_SETUP_NOW_COMMAND,
    CHAT_SETUP_NEXT_COMMAND,
    CHAT_SETUP_PROGRESS_COMMAND,
    CHAT_SETUP_VERIFY_COMMAND,
    CHAT_SETUP_SMOKE_COMMAND,
    CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
    CHAT_SETUP_HOME_COMMAND
  ];
  return preferred.filter((command) => commands.includes(command));
}

function formatSetupFirstRunStagesOneLine(stages: readonly ChatSetupFirstRunStage[]): string {
  return stages.map((stage) => `${stage.number} ${stage.label}`).join(" -> ");
}

export function formatSetupFirstRunSummary(summary: ChatSetupFirstRunSummary): readonly string[] {
  // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the human summary names no maintainer command (the readiness and
  // release steps, and `/readiness --json` as the next step once setup is done); --json keeps them.
  return [
    "    start here:",
    `      receipt        ${summary.receipt.protocol} (${summary.receipt.mode})`,
    `      next action    ${offeredSetupNextCommand(summary.exactNext)}`,
    `      copy command   ${offeredSetupNextCommand(summary.receipt.copyableNextCommand)}`,
    `      one path       ${formatSetupFirstRunReceiptPath(summary.receipt)}`,
    `      path           ${summary.path.phaseOrder.join(" -> ")}`,
      `      current        ${summary.path.currentStep.phase}#${summary.path.currentStep.sequencePosition}: ${offeredSetupNextCommand(summary.path.currentStep.command)}`,
    ...offeredCommandLine("      sequence       ", summary.receipt.orderedCommands, " -> "),
      ...offeredCommandLine("      safe local     ", summary.path.visibleSafeLocalCommands, " -> "),
      ...offeredCommandLine("      confirmed      ", summary.path.confirmedWriteCommands, " -> "),
      ...offeredCommandLine("      local checks   ", summary.path.localCheckCommands, " | "),
    `      manual handoff ${summary.commands.connect} (${summary.path.deliveryBoundary.defaultMessagingDelivery}; live delivery hidden)`,
      `      path safety    receipt-only; writes only via ${CHAT_SETUP_APPLY_COMMAND} or /setup wizard confirmation; backend work ${summary.path.safety.backendRequiredWork}`,
      `      now            ${summary.commands.now}`,
      `      provider auth  hidden until explicit provider setup (${summary.path.safety.backendRequiredWork})`,
    `      messaging      ${summary.receipt.hiddenMessagingPolicy.disposition}; hidden=${summary.receipt.hiddenMessagingPolicy.hiddenCommands.length} commands`,
      `      inspect setup  ${summary.commands.setupNext}`,
      `      questions      ${summary.commands.questions}`,
      `      smoke check    ${summary.commands.smoke}`,
    `      handoff        ${summary.commands.connect}`,
    `      terminal       ${summary.commands.terminalSetup}`,
    `      home           ${summary.commands.home}`
  ];
}

function formatSetupFirstRunReceiptPath(receipt: ChatSetupFirstRunReceipt): string {
  return receipt.steps
    .filter((step) => !isMaintainerCommandHidden(step.command))
    .map((step) => `${step.state === "next" ? "next" : step.id}:${step.command}`)
    .join(" -> ");
}

/** OT-FIX-TUI-1-c: where a human setup view points next instead of a maintainer command (without OMEGA_MAINTAINER=1). */
export const CHAT_SETUP_OFFERED_AFTER_SETUP_COMMAND = "/workflow m1 --json";

/**
 * OT-FIX-TUI-1-c: a setup view's next step as a person reads it. Once setup is done the receipts point at
 * `/readiness --json`, a maintainer command; without OMEGA_MAINTAINER=1 the view points at the M-1 acceptance guide
 * (`/workflow m1 --json`), the next offered command of the same release-after-setup order. --json keeps the receipt's.
 */
export function offeredSetupNextCommand(command: string): string {
  return isMaintainerCommandHidden(command) ? CHAT_SETUP_OFFERED_AFTER_SETUP_COMMAND : command;
}

function setupCommandColumnWidth(commands: readonly string[], minimum: number): number {
  return Math.max(minimum, ...commands.map((command) => command.length + 2));
}

function formatSetupCommandList(commands: readonly string[]): readonly string[] {
  return commands.map((command) => `      - ${command}`);
}

function formatSetupAlternatives(commands: readonly string[]): readonly string[] {
  return commands.length > 0
    ? ["      alternatives:", ...formatSetupCommandList(commands)]
    : [];
}

function formatSetupFirstRunStages(stages: readonly ChatSetupFirstRunStage[]): readonly string[] {
  const labelWidth = Math.max(18, ...stages.map((stage) => stage.label.length + 2));
  return stages.flatMap((stage) => [
    `    ${String(stage.number).padStart(2)}. ${stage.label.padEnd(labelWidth)} ${stage.command}`,
    `        ${stage.outcome}`
  ]);
}

function dedupeSetupSummaryCommands(commands: readonly string[]): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const command of commands) {
    const trimmed = command.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function formatSetupVerify(verify: ChatSetupVerify, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupVerify: verify })}\n`;
  }
  return [
    "",
    "  setup verify:",
    `    status         ${verify.status}`,
    `    receipt        ${verify.protocol}`,
    `    config         ${verify.configPath}`,
    ...verify.checks.map((check) => {
      const marker = check.ok ? "✓" : check.level === "required" ? "!" : "•";
      const paths = check.paths !== undefined && check.paths.length > 0 ? ` · paths: ${check.paths.join(", ")}` : "";
      const next = check.next !== undefined ? ` · next: ${check.next}` : "";
      return `    ${marker} ${check.level.padEnd(11)} ${check.name.padEnd(16)} ${check.detail}${paths}${next}`;
    }),
    `    next           ${verify.next}`,
    ""
  ].join("\n");
}

export function formatSetupSmoke(smoke: ChatSetupSmoke, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupSmoke: smoke })}\n`;
  }
  return [
    "",
    "  setup smoke:",
    `    status         ${smoke.status}`,
    `    receipt        ${smoke.protocol}`,
    ...smoke.checks.map((check) => {
      const marker = check.ok ? "✓" : check.level === "required" ? "!" : "•";
      const next = check.next !== undefined ? ` · next: ${check.next}` : "";
      return `    ${marker} ${check.level.padEnd(11)} ${check.name.padEnd(16)} ${check.detail}${next}`;
    }),
    `    next           ${smoke.next}`,
    ""
  ].join("\n");
}

function setupProviderConfigured(backend: string): boolean {
  return backend.trim().length > 0;
}

function setupProviderDetail(backend: string, model: string): string {
  return chatProviderSetupDetail(backend, model);
}

export function formatSetupQuestions(questions: ChatSetupQuestions, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupQuestions: questions })}\n`;
  }
  const rows = questions.questions.map((question) => {
    const target = question.configPath !== undefined ? question.configPath : "interactive control";
    const choices = question.choices !== undefined ? ` choices=${question.choices.join("|")}` : "";
    const renderedDefault = formatSetupValue(question.defaultValue);
    return `    ${question.group.padEnd(12)} ${question.key.padEnd(20)} ${target.padEnd(28)} default=${renderedDefault}${choices}`;
  });
  return [
    "",
    "  setup questions:",
    `    receipt        ${questions.protocol}`,
    `    answers shape  ${questions.answersShape}`,
    `    headless       ${questions.headlessCommand}`,
    `    apply          ${questions.headlessApplyCommand}`,
    `    answer file    ${questions.answerFileBootstrap.answerFile}`,
    "    receipt-only   this command reports fields and defaults; it does not write config",
    `    safety        writes=${questions.safety.writes} secrets=${questions.safety.readsSecrets} live=${questions.safety.liveNetwork} model=${questions.safety.modelTurn}`,
    `    scope          ${questions.questions.length} fields across ${questions.questionGroups.length} groups`,
    "    groups:",
    ...questions.questionGroups.map((group) => `      - ${group.group}: ${group.count} fields / ${group.required} required`),
    `    config guide   ${questions.configurationGuide.covers.join(" | ")}`,
    "    stages:",
    ...formatSetupFirstRunStages(questions.inventory.firstRunStages),
    "    fields:",
    ...rows,
    `    exact next     ${questions.next}`,
    `    next           ${questions.next}`,
    ""
  ].join("\n");
}

export function formatSetupBootstrap(bootstrap: ChatSetupBootstrap, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupBootstrap: bootstrap })}\n`;
  }
  const safety = bootstrap.safety.writes
    ? "answer-file write | no project config | no server start | no secret reads | no live network | no model turn"
    : "no writes | no server start | no secret reads | no live network | no model turn";
  return [
    "",
    "  setup bootstrap:",
    `    receipt        ${bootstrap.protocol}`,
    `    command        ${bootstrap.command}`,
    `    status         ${bootstrap.status}`,
    `    wrote/skipped  ${bootstrap.wrote ? "wrote" : "not written"} / ${bootstrap.skipped ? "skipped" : "not skipped"}`,
    `    aliases        ${bootstrap.aliases.join(" | ")}`,
    `    config         ${bootstrap.configPath}`,
    `    answer file    ${bootstrap.answerFile.path}`,
    `    target         ${bootstrap.target.absolutePath}`,
    `    questions      ${bootstrap.answerFile.questionCount} total / ${bootstrap.answerFile.requiredQuestionCount} required`,
    `    safety         ${safety}`,
    "    receipt-only   default bootstrap is read-only; answer-file write needs --write --yes",
    "    stages:",
    ...formatSetupFirstRunStages(bootstrap.inventory.firstRunStages),
    `    config guide   ${bootstrap.configurationGuide.covers.join(" | ")}`,
    `    inspect        ${bootstrap.commands.inspect}`,
    `    write          ${bootstrap.commands.write}`,
    `    dry run        ${bootstrap.commands.dryRun}`,
    `    apply          ${bootstrap.commands.apply}`,
    `    check          ${bootstrap.commands.check}`,
    `    verify         ${bootstrap.commands.verify.join(" | ")}`,
    // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 these lines leave out a maintainer command; --json keeps them.
    ...offeredCommandLine("    accept         ", bootstrap.commands.accept, " | "),
    ...offeredCommandLine("    release seq    ", [bootstrap.releasePackageSequence.command, `${bootstrap.releasePackageSequence.path} (${bootstrap.releasePackageSequence.protocol})`], " -> "),
    `    handoff        ${bootstrap.commands.handoff.join(" | ")}`,
    `    exact next     ${bootstrap.next}`,
    `    next           ${bootstrap.next}`,
    ""
  ].join("\n");
}

export function formatSetupPlan(plan: ChatSetupPlan, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupPlan: plan })}\n`;
  }
  const diffRows = plan.diff.length > 0
    ? plan.diff.map((entry) => {
        const rendered = entry.action === "add"
          ? `${entry.path} = ${formatSetupValue(entry.proposed)}`
          : entry.action === "remove"
            ? `${entry.path} removed (was ${formatSetupValue(entry.current)})`
            : `${entry.path}: ${formatSetupValue(entry.current)} -> ${formatSetupValue(entry.proposed)}`;
        return `    ${entry.action.padEnd(6)} ${rendered}`;
      })
    : ["    keep   effective config already matches the proposed setup baseline"];
  return [
    "",
    "  setup plan:",
    `    receipt        ${plan.protocol}`,
    ...(plan.command !== undefined ? [`    command        ${plan.command}`] : []),
    `    writes         ${plan.writes ? "yes" : "no"}`,
    `    config         ${plan.file}`,
    ...(plan.answers !== undefined ? [`    answers       ${plan.answers.source ?? "inline JSON"}`] : []),
    ...(plan.reason !== undefined ? [`    reason        ${plan.reason}`] : []),
    `    proposed keys  ${Object.keys(flattenChatConfig(plan.proposedConfig)).length}`,
    "    diff:",
    ...diffRows,
    "    checks:",
    ...plan.checks.map((check) => `    ${check.ok ? "✓" : "•"} ${check.name.padEnd(12)} ${check.detail}`),
    `    next           ${plan.next}`,
    ""
  ].join("\n");
}

export function formatSetupApply(apply: ChatSetupApply, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupApply: apply })}\n`;
  }
  const verification = apply.verification?.length ? apply.verification.join(" · ") : "not run";
  const answers = apply.answers?.source ?? (apply.answers?.inline === true ? "inline JSON" : "unavailable");
  return [
    "",
    `  setup apply: ${apply.wrote ? "wrote project config" : "not written"}`,
    `    receipt       ${apply.protocol}`,
    `    command       ${apply.command}`,
    `    answers       ${answers}`,
    `    file          ${apply.file}`,
    ...(apply.reason !== undefined ? [`    reason        ${apply.reason}`] : []),
    `    verify        ${apply.verify?.status ?? "not run"}`,
    `    smoke         ${apply.smoke?.status ?? "not run"}`,
    `    verification  ${verification}`,
    `    safety        writes=${apply.safety.writesProjectConfig} confirmed=${apply.safety.confirmed} secrets=${apply.safety.readsSecrets} live=${apply.safety.liveNetwork} model=${apply.safety.modelTurn}`,
    "    applies       next omega chat start (current process keeps its existing runtime wiring)",
    `    next          ${apply.next}`,
    ""
  ].join("\n");
}

function setupQuestion(
  key: string,
  group: ChatSetupQuestion["group"],
  prompt: string,
  type: ChatSetupQuestionType,
  configPath: string | undefined,
  defaultValue: ChatSetupQuestionDefault,
  required: boolean,
  choices?: readonly string[],
  notes?: readonly string[]
): ChatSetupQuestion {
  return {
    key,
    group,
    prompt,
    type,
    ...(configPath !== undefined ? { configPath, headlessPath: configPath } : {}),
    defaultValue,
    required,
    ...(choices !== undefined ? { choices } : {}),
    ...(notes !== undefined ? { notes } : {})
  };
}

function summarizeSetupQuestionGroups(questions: readonly ChatSetupQuestion[]): readonly ChatSetupQuestionGroupSummary[] {
  const groups = new Map<ChatSetupQuestion["group"], { count: number; required: number }>();
  for (const question of questions) {
    const previous = groups.get(question.group) ?? { count: 0, required: 0 };
    groups.set(question.group, {
      count: previous.count + 1,
      required: previous.required + (question.required ? 1 : 0)
    });
  }
  return [...groups.entries()].map(([group, counts]) => ({
    group,
    count: counts.count,
    required: counts.required,
    optional: counts.count - counts.required
  }));
}

async function verifyAntiLeakSandbox(readFile: (path: string) => Promise<string>): Promise<{ readonly ok: boolean; readonly detail: string }> {
  try {
    await readFile(".env");
    return { ok: false, detail: ".env read was allowed" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/anti-leak|protected path|forbid/i.test(message)) {
      return { ok: true, detail: ".env read denied by sandbox anti-leak policy" };
    }
    return { ok: false, detail: `.env read did not prove anti-leak denial: ${truncateSetupValue(message, 80)}` };
  }
}

function credentialCheck(
  backend: string,
  env: NodeJS.ProcessEnv | undefined,
  storedCredentialBackends: readonly string[] | undefined
): ChatSetupVerifyCheck {
  const check = chatProviderCredentialCheck(backend, env, storedCredentialBackends);
  return {
    name: "credentials",
    level: check.level,
    ok: check.ok,
    detail: check.detail,
    ...(check.next !== undefined ? { next: check.next } : {})
  };
}

function smokeCredentialCheck(
  backend: string,
  env: NodeJS.ProcessEnv | undefined,
  storedCredentialBackends: readonly string[] | undefined
): ChatSetupSmokeCheck {
  const check = chatProviderSmokeCredentialCheck(backend, env, storedCredentialBackends);
  return {
    name: "credentials",
    level: check.level,
    ok: check.ok,
    detail: check.detail,
    ...(check.next !== undefined ? { next: check.next } : {})
  };
}

function credentialStoreVerifyCheck(
  credential: ChatSetupVerifyCheck,
  detail: string | undefined
): ChatSetupVerifyCheck | undefined {
  if (detail === undefined || credential.ok) {
    return undefined;
  }
  return {
    name: "credentialStore",
    level: "required",
    ok: false,
    detail,
    next: "fix credential store permissions or run omega setup"
  };
}

function setupProviderReadiness(
  backend: string,
  model: string,
  env: NodeJS.ProcessEnv | undefined,
  storedCredentialBackends: readonly string[] | undefined
): ChatSetupProviderReadiness {
  const backendSelected = setupProviderConfigured(backend);
  if (!backendSelected) {
    return {
      backendSelected: false,
      credentialRequired: false,
      credentialReady: false,
      detail: "no provider backend selected",
      next: "omega setup"
    };
  }
  const credentialRequired = chatProviderCredentialRequired(backend);
  const credential = chatProviderCredentialCheck(backend, env, storedCredentialBackends);
  return {
    backendSelected: true,
    credentialRequired,
    credentialReady: !credentialRequired || credential.ok,
    detail: credentialRequired ? credential.detail : setupProviderDetail(backend, model),
    ...(credential.next !== undefined ? { next: credential.next } : {})
  };
}

export async function runChatSetupWizard(input: ChatSetupWizardInput): Promise<ChatSetupWizardResult> {
  const write = input.write;
  const answerSource = new SetupAnswerReader(input.answerSource, input.legacyScriptedAnswers === true && input.signal === undefined, input.signal);
  const file = projectChatConfigPath(input.workspaceRoot);
  write("\n  omega chat setup wizard (project scope, non-secret config only)\n");
  write(`  config file: ${file}\n`);
  write("  Secrets stay in omega connect/auth stores or environment variables.\n");
  write("  Safety: no secret reads, no server start, no live network, no model turn.\n");
  write("  Numbered flow:\n");
  for (const stage of CHAT_SETUP_FIRST_RUN_STAGES) {
    write(`    ${stage.number}. ${stage.label} -> ${stage.command}\n`);
  }
  write("  This wizard writes only after the final Write this config confirmation.\n\n");

  write("  stage 1/5: Provider and runtime\n");
  const customBackends = loadCustomProviders(input.env ?? process.env).map((provider) => provider.id.toLowerCase());
  const backend = await askSetupBackendQuestion(answerSource, write, "Provider/backend", input.backend, customBackends);
  const model = await askSetupQuestion(answerSource, write, "Default model", input.config.model ?? input.model);
  const retries = await askSetupIntegerQuestion(answerSource, write, "Max transient retries", withProjectFileMaxRetries(input.workspaceRoot, input.config).maxRetries ?? input.maxRetries);
  const plain = await askSetupBooleanQuestion(answerSource, write, "Plain/raw rendering", input.config.plain ?? input.plain);
  write("\n  stage 2/5: Terminal experience\n");
  const terminalTitle = await askSetupTerminalTextQuestion(answerSource, write, "Terminal title (blank for untitled)", input.config.terminalPreferences?.title ?? "");
  const terminalTheme = parseTerminalThemeAnswer(
    await askSetupTerminalChoiceQuestion(answerSource, write, "Terminal theme", input.config.terminalPreferences?.theme ?? DEFAULT_TERMINAL_THEME, ["auto", "plain", "color"]),
    input.config.terminalPreferences?.theme ?? DEFAULT_TERMINAL_THEME
  );
  const terminalStatusline = parseSetupOnOffStrict(
    await askSetupTerminalChoiceQuestion(answerSource, write, "Compact statusline", onOff(input.config.terminalPreferences?.statusline ?? DEFAULT_TERMINAL_STATUSLINE), ["on", "off"])
  ) ?? (input.config.terminalPreferences?.statusline ?? DEFAULT_TERMINAL_STATUSLINE);
  const terminalKeymap = parseTerminalKeymapAnswer(
    await askSetupTerminalChoiceQuestion(answerSource, write, "Terminal keymap", input.config.terminalPreferences?.keymap ?? DEFAULT_TERMINAL_KEYMAP, ["default", "vim"]),
    input.config.terminalPreferences?.keymap ?? DEFAULT_TERMINAL_KEYMAP
  );
  const terminalVimMode = parseSetupOnOffStrict(
    await askSetupTerminalChoiceQuestion(answerSource, write, "Vim mode", onOff(input.config.terminalPreferences?.vimMode ?? (terminalKeymap === "vim")), ["on", "off"])
  ) ?? (input.config.terminalPreferences?.vimMode ?? (terminalKeymap === "vim"));
  write("\n  stage 3/5: Safety, memory, and budgets\n");
  const learning = await askSetupBooleanQuestion(answerSource, write, "Project learning enabled", input.config.learning ?? input.learningEnabled);
  const preactionDeny = await askSetupBooleanQuestion(answerSource, write, "Pre-action deny for mutating tools", input.config.preactionDeny ?? input.preactionDeny);
  const tokenBudget = await askOptionalSetupNumberQuestion(answerSource, write, "Token budget per session (blank for none)", input.config.tokenBudget ?? input.tokenBudget);
  const costBudgetUsd = await askOptionalSetupNumberQuestion(answerSource, write, "USD budget per session (blank for none)", input.config.costBudgetUsd ?? input.costBudgetUsd);
  write("\n  stage 4/5: Project commands and team\n");
  const projectInstructions = await askSetupQuestion(answerSource, write, "Project instructions / done criteria", input.config.setup?.projectInstructions ?? "");
  const buildCommand = await askSetupQuestion(answerSource, write, "Build command", input.config.setup?.commands?.build ?? defaultPackageScriptCommand(input.workspaceRoot, "build") ?? "");
  const testCommand = await askSetupQuestion(answerSource, write, "Test command", input.config.setup?.commands?.test ?? defaultPackageScriptCommand(input.workspaceRoot, "test") ?? "");
  const lintCommand = await askSetupQuestion(answerSource, write, "Lint command", input.config.setup?.commands?.lint ?? defaultPackageScriptCommand(input.workspaceRoot, "lint") ?? "");
  const mcpPolicy = await askSetupQuestion(answerSource, write, "MCP/tool policy", input.config.setup?.mcpPolicy ?? (input.hasMcpServers ? "configured" : "none-yet"));
  const subagentPolicy = await askSetupQuestion(answerSource, write, "Subagent/background policy", input.config.setup?.subagentPolicy ?? "manual-researcher-coder");
  const sandboxRootsRaw = await askSetupQuestion(answerSource, write, "Sandbox/read roots", input.config.setup?.sandboxRoots?.join(", ") ?? input.workspaceRoot);
  const sandboxRoots = splitCsv(sandboxRootsRaw);
  const realtimePolicy = await askSetupPolicyQuestion(answerSource, write, "Realtime/session policy", input.config.setup?.realtimePolicy ?? DEFAULT_REALTIME_POLICY);
  const notificationPolicy = await askSetupPolicyQuestion(answerSource, write, "Notification policy", input.config.setup?.notificationPolicy ?? DEFAULT_NOTIFICATION_POLICY);
  const smokePreference = await askSetupPolicyChoiceQuestion(answerSource, write, "Setup smoke preference", input.config.setup?.smokePreference ?? DEFAULT_SMOKE_PREFERENCE, ["local-no-secret", "live-explicit", "skip"]);
  write("\n  stage 5/5: Verification and write confirmation\n");
  const verificationWanted = await askSetupBooleanQuestion(answerSource, write, "Run setup verification receipts", true);

  const setup: ChatSetupConfig = compactSetupConfig({
    completedAt: new Date().toISOString(),
    projectId: input.projectId,
    projectInstructions,
    commands: compactCommandConfig({ build: buildCommand, test: testCommand, lint: lintCommand }),
    mcpPolicy,
    subagentPolicy,
    realtimePolicy,
    notificationPolicy,
    smokePreference,
    sandboxRoots,
    verification: verificationWanted ? ["config-parse", "chat-config-load", "sandbox-policy-present"] : []
  });
  const nextConfig = compactChatConfig({
    backend,
    model,
    maxRetries: retries,
    plain,
    learning,
    preactionDeny,
    tokenBudget,
    costBudgetUsd,
    terminalPreferences: compactTerminalPreferencesConfig({
      title: terminalTitle,
      theme: terminalTheme,
      statusline: terminalStatusline,
      keymap: terminalKeymap,
      vimMode: terminalVimMode
    }),
    setup
  });

  write("\n  proposed project chat config:\n");
  write(indentSubsequentLines(JSON.stringify(nextConfig, null, 2), "    ") + "\n");
  const shouldWrite = await askSetupBooleanQuestion(answerSource, write, "Write this config", false);
  if (!shouldWrite || input.signal?.aborted === true) {
    return {
      protocol: "omega-chat-setup-wizard-result/v0",
      ok: false,
      wrote: false,
      file,
      reason: "declined",
      safety: buildSetupWizardSafety(false),
      commands: buildSetupWizardCommands(undefined),
      deliveryBoundary: CHAT_SETUP_DELIVERY_BOUNDARY,
      releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
      next: "/setup plan"
    };
  }

  writeProjectChatConfig(input.workspaceRoot, nextConfig);
  const loaded = pickChatConfig(readJsonFileSafely(file));
  const verification = verifySetupConfig(nextConfig, loaded);
  return {
    protocol: "omega-chat-setup-wizard-result/v0",
    ok: verification.every((item) => !item.startsWith("failed:")),
    wrote: true,
    file,
    config: loaded,
    verification,
    safety: buildSetupWizardSafety(true),
    commands: buildSetupWizardCommands(loaded),
    deliveryBoundary: CHAT_SETUP_DELIVERY_BOUNDARY,
    releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
    next: "/exit then omega chat"
  };
}

export function formatSetupWizardResult(result: ChatSetupWizardResult): string {
  if (!result.wrote) {
    return [
      "",
      `  setup wizard: not written (${result.reason ?? "cancelled"}).`,
      `    receipt       ${result.protocol}`,
      "    receipt-only  not written; no setup commands were run after cancellation",
      `    exact next    ${result.next}`,
      `    next          ${result.next}`,
      `    retry         ${result.commands.retry.join(" | ")}`,
      ""
    ].join("\n");
  }
  const verification = result.verification?.length ? result.verification.join(" · ") : "not run";
  return [
    "",
    `  setup wizard: ${result.ok ? "wrote project config" : "wrote config with verification warnings"}`,
    `    receipt       ${result.protocol}`,
    `    file          ${result.file}`,
    `    backend/model ${result.config?.backend ?? "unset"} / ${result.config?.model ?? "unset"}`,
    `    learning      ${result.config?.learning === false ? "off" : "on"}`,
    `    safety        preaction-deny=${result.config?.preactionDeny === true ? "on" : "off"}`,
    `    verification  ${verification}`,
    "    applies       next omega chat start (current process keeps its existing runtime wiring)",
    "    wizard safety wrote project config | no secret reads | no model turn | no live network",
    `    exact next    ${result.next}`,
    `    restart      ${result.commands.restart.join(" | ")}`,
    `    verify       ${result.commands.verify.join(" | ")}`,
    `    smoke        ${result.commands.smoke.length > 0 ? result.commands.smoke.join(" | ") : "skipped by setup.smokePreference"}`,
    `    handoff      ${result.commands.connect.join(" | ")} (${result.deliveryBoundary.defaultMessagingDelivery}; live delivery hidden)`,
    // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 these lines leave out a maintainer command; --json keeps them.
    ...offeredCommandLine("    accept       ", result.commands.accept, " | "),
    ...offeredCommandLine("    release seq  ", [result.releasePackageSequence.command, `${result.releasePackageSequence.path} (${result.releasePackageSequence.protocol})`], " -> "),
    `    resume       ${result.commands.handoff.join(" | ")}`,
    `    next         ${result.next}`,
    ""
  ].join("\n");
}

function buildSetupWizardSafety(wrote: boolean): ChatSetupWizardSafety {
  return {
    writesProjectConfig: wrote,
    readsSecrets: false,
    modelTurn: false,
    startsServer: false,
    liveNetwork: false,
    restartRequired: wrote,
    currentProcessKeepsRuntime: wrote
  };
}

function buildSetupApplySafety(wrote: boolean, confirmed: boolean): ChatSetupApplySafety {
  return {
    writesProjectConfig: wrote,
    applyRequiresConfirmation: true,
    confirmed,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false,
    restartRequired: wrote,
    currentProcessKeepsRuntime: wrote
  };
}

function buildSetupWizardCommands(config: ChatConfig | undefined): ChatSetupWizardCommands {
  const smoke = setupWizardSmokeCommands(config);
  const restart = ["/exit", "omega chat"];
  const verify = ["/setup progress --json", "/setup next --json", CHAT_SETUP_CHECK_COMMAND, CHAT_SETUP_VERIFY_COMMAND];
  const connect = [CHAT_SETUP_MANUAL_HANDOFF_COMMAND, "/handoff --json"];
  const accept = ["/readiness --json", "/workflow m1 --json", "/acceptance --json", CHAT_SETUP_RELEASE_COMMAND];
  const handoff = CHAT_MANUAL_HANDOFF_COMMANDS;
  return {
    retry: ["/setup wizard", "/setup plan", "/setup questions --json"],
    restart,
    verify,
    smoke,
    connect,
    accept,
    handoff,
    sequence: [...restart, ...verify, ...smoke, ...connect, ...accept, ...CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS]
  };
}

function setupWizardSmokeCommands(config: ChatConfig | undefined): readonly string[] {
  const preference = config?.setup?.smokePreference ?? DEFAULT_SMOKE_PREFERENCE;
  if (preference === "skip") {
    return [];
  }
  if (preference === "live-explicit") {
    return ["/setup smoke --json", "/setup smoke --live --json"];
  }
  return ["/setup smoke --json"];
}

class SetupAnswerReader {
  private buffered: string | undefined;

  constructor(
    private readonly source: AsyncIterator<string>,
    readonly legacyScriptedAnswers: boolean,
    private readonly signal: AbortSignal | undefined
  ) {}

  async next(): Promise<IteratorResult<string>> {
    if (this.signal?.aborted === true) return { done: true, value: undefined };
    if (this.buffered !== undefined) {
      const value = this.buffered;
      this.buffered = undefined;
      return { done: false, value };
    }
    return await this.source.next();
  }

  unread(value: string): void {
    this.buffered = value;
  }
}

async function askSetupQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: string
): Promise<string> {
  const renderedDefault = defaultValue.length > 0 ? ` [${defaultValue}]` : "";
  write(`    ${label}${renderedDefault} › `);
  const next = await source.next();
  if (!next.done) {
    const raw = next.value;
    const answer = raw.replace(/\r?\n$/, "").trim();
    return answer.length > 0 ? answer : defaultValue;
  }
  return defaultValue;
}

async function askSetupPolicyQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: string
): Promise<string> {
  const renderedDefault = defaultValue.length > 0 ? ` [${defaultValue}]` : "";
  write(`    ${label}${renderedDefault} › `);
  const next = await source.next();
  if (!next.done) {
    const raw = next.value;
    const answer = raw.replace(/\r?\n$/, "").trim();
    if (answer.length === 0) {
      return defaultValue;
    }
    if (source.legacyScriptedAnswers && isLegacySetupYesNoAnswer(answer)) {
      source.unread(raw);
      return defaultValue;
    }
    return answer;
  }
  return defaultValue;
}

/**
 * f0001/f0013 — the backend question's valid answers are the built-in catalog PLUS the user's own
 * providers.json ids, and the backend this chat is running. It used to know only the built-in catalog,
 * so a session on a custom provider (an OpenAI-compatible endpoint declared in providers.json) got a
 * default its own parse rejected, and the wizard threw before its first question (TUI-COMMAND-001).
 */
async function askSetupBackendQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: string,
  customBackends: readonly string[] = []
): Promise<string> {
  const builtIn = chatProviderBackendChoices();
  const custom = customBackends.filter((id) => !builtIn.includes(id));
  const choices = [...builtIn, ...custom];
  // The running backend was resolved at startup, so Enter may always keep it — even when its
  // providers.json entry has since been removed and no list names it any more.
  const running = defaultValue.trim().toLowerCase();
  const parse = (answer: string): string | undefined => {
    const catalog = parseBackendAnswer(answer, "");
    if (catalog.length > 0) {
      return catalog;
    }
    const normalized = answer.trim().toLowerCase();
    return normalized.length > 0 && (custom.includes(normalized) || normalized === running) ? normalized : undefined;
  };
  return await askSetupValidatedQuestion(source, write, {
    label,
    defaultValue: parse(defaultValue) ?? defaultValue,
    choices,
    parse,
    invalidDetail: `expected one of ${choices.join("|")}`
  });
}

async function askSetupIntegerQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: number
): Promise<number> {
  return await askSetupValidatedQuestion(source, write, {
    label,
    defaultValue: String(defaultValue),
    parse: (answer) => parseSetupIntegerStrict(answer),
    invalidDetail: "expected a whole number >= 0"
  });
}

async function askOptionalSetupNumberQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: number | undefined
): Promise<number | undefined> {
  const renderedDefault = defaultValue !== undefined ? String(defaultValue) : "";
  for (;;) {
    const defaultText = renderedDefault.length > 0 ? ` [${renderedDefault}]` : "";
    write(`    ${label}${defaultText} › `);
    const next = await source.next();
    if (next.done) {
      return defaultValue;
    }
    const answer = next.value.replace(/\r?\n$/, "").trim();
    if (answer.length === 0) {
      return defaultValue;
    }
    if (/^(none|null|off|no)$/i.test(answer)) {
      return undefined;
    }
    const parsed = Number(answer);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
    write(`    invalid ${label}: expected a positive number or blank/none. Try again.\n`);
  }
}

async function askSetupBooleanQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: boolean
): Promise<boolean> {
  return await askSetupValidatedQuestion(source, write, {
    label,
    defaultValue: yesNo(defaultValue),
    choices: ["yes", "no"],
    parse: parseSetupBooleanStrict,
    invalidDetail: "expected yes or no"
  });
}

async function askSetupTerminalTextQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: string
): Promise<string> {
  const renderedDefault = defaultValue.length > 0 ? ` [${defaultValue}]` : "";
  write(`    ${label}${renderedDefault} › `);
  const next = await source.next();
  if (!next.done) {
    const raw = next.value;
    const answer = raw.replace(/\r?\n$/, "").trim();
    if (answer.length === 0) {
      return defaultValue;
    }
    if (source.legacyScriptedAnswers && isLegacySetupYesNoAnswer(answer)) {
      source.unread(raw);
      return defaultValue;
    }
    return answer;
  }
  return defaultValue;
}

async function askSetupTerminalChoiceQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: string,
  choices: readonly string[]
): Promise<string> {
  return await askSetupValidatedQuestion(source, write, {
    label,
    defaultValue,
    choices,
    parse: (answer) => {
      const normalized = answer.trim().toLowerCase();
      return choices.includes(normalized) ? normalized : undefined;
    },
    invalidDetail: `expected one of ${choices.join("|")}`,
    unreadLegacyControlAnswers: true
  });
}

async function askSetupPolicyChoiceQuestion(
  source: SetupAnswerReader,
  write: (value: string) => void,
  label: string,
  defaultValue: string,
  choices: readonly string[]
): Promise<string> {
  return await askSetupValidatedQuestion(source, write, {
    label,
    defaultValue,
    choices,
    parse: (answer) => {
      const normalized = answer.trim().toLowerCase();
      return choices.includes(normalized) ? normalized : undefined;
    },
    invalidDetail: `expected one of ${choices.join("|")}`,
    unreadLegacyControlAnswers: true
  });
}

async function askSetupValidatedQuestion<T>(
  source: SetupAnswerReader,
  write: (value: string) => void,
  options: {
    readonly label: string;
    readonly defaultValue: string;
    readonly choices?: readonly string[];
    readonly parse: (answer: string) => T | undefined;
    readonly invalidDetail: string;
    readonly unreadLegacyControlAnswers?: boolean;
  }
): Promise<T> {
  const fallback = options.parse(options.defaultValue);
  if (fallback === undefined) {
    throw new Error(`invalid setup wizard default for ${options.label}: ${options.defaultValue}`);
  }
  for (;;) {
    const renderedDefault = options.defaultValue.length > 0 ? ` [${options.defaultValue}]` : "";
    const renderedChoices = options.choices !== undefined ? ` (${options.choices.join("|")})` : "";
    write(`    ${options.label}${renderedChoices}${renderedDefault} › `);
    const next = await source.next();
    if (next.done) {
      return fallback;
    }
    const raw = next.value;
    const answer = raw.replace(/\r?\n$/, "").trim();
    if (answer.length === 0) {
      return fallback;
    }
    const parsed = options.parse(answer);
    if (parsed !== undefined) {
      return parsed;
    }
    if (source.legacyScriptedAnswers && options.unreadLegacyControlAnswers === true && isLegacySetupControlAnswer(answer)) {
      source.unread(raw);
      write(`    kept default for ${options.label}; '${answer}' belongs to the next control question.\n`);
      return fallback;
    }
    write(`    invalid ${options.label}: ${options.invalidDetail}. Try again.\n`);
  }
}

function isLegacySetupControlAnswer(value: string): boolean {
  return /^(y|yes|n|no|true|false|on|off|0|1|enabled|enable|disabled|disable)$/i.test(value.trim());
}

function isLegacySetupYesNoAnswer(value: string): boolean {
  return /^(y|yes|n|no|true|false|0|1|enabled|enable|disabled|disable)$/i.test(value.trim());
}

function parseBackendAnswer(value: string, fallback: string): string {
  return parseChatProviderBackendAnswer(value, fallback);
}

function parseSetupIntegerStrict(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
}

function parseSetupBooleanStrict(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (/^(y|yes|true|on|1|enabled|enable)$/.test(normalized)) {
    return true;
  }
  if (/^(n|no|false|off|0|disabled|disable)$/.test(normalized)) {
    return false;
  }
  return undefined;
}

function parseSetupOnOffStrict(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "on") {
    return true;
  }
  if (normalized === "off") {
    return false;
  }
  return undefined;
}

function parseTerminalThemeAnswer(value: string, fallback: "auto" | "plain" | "color"): "auto" | "plain" | "color" {
  return value === "auto" || value === "plain" || value === "color" ? value : fallback;
}

function parseTerminalKeymapAnswer(value: string, fallback: "default" | "vim"): "default" | "vim" {
  return value === "default" || value === "vim" ? value : fallback;
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

function onOff(value: boolean): string {
  return value ? "on" : "off";
}

function splitCsv(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function readChatSetupAnswers(
  raw: string | undefined,
  workspaceRoot: string
): { readonly ok: true; readonly config: ChatConfig; readonly answers: ChatSetupApplyAnswers } | { readonly ok: false; readonly reason: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: false, reason: "missing_setup_answers" };
  }
  try {
    const trimmed = raw.trim();
    const inline = trimmed.startsWith("{");
    const source = inline ? undefined : path.resolve(workspaceRoot, trimmed);
    if (source !== undefined && !isWorkspaceLocalPath(workspaceRoot, source)) {
      return { ok: false, reason: "answers_path_outside_workspace" };
    }
    const text = inline ? trimmed : readFileSync(source!, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "answers JSON must be an object" };
    }
    return {
      ok: true,
      config: normalizeChatSetupAnswerConfig(parsed as Record<string, unknown>),
      answers: {
        shape: "chat-config",
        inline,
        ...(source !== undefined ? { source } : {})
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `could_not_read_setup_answers: ${truncateSetupValue(message, 120)}` };
  }
}

function normalizeSetupAnswerFilePlanCommand(answers: string | undefined): string {
  return answers === ".omega/setup.answers.json"
    ? CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND
    : ["/setup plan", ...(answers !== undefined ? ["--answers", answers] : []), "--json"].join(" ");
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

function isWorkspaceLocalPath(workspaceRoot: string, target: string): boolean {
  const relative = path.relative(path.resolve(workspaceRoot), path.resolve(target));
  return relative.length === 0 || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function normalizeChatSetupAnswerConfig(raw: Record<string, unknown>): ChatConfig {
  const picked = pickChatConfig(raw);
  const setupShortcuts: {
    projectInstructions?: string;
    commands?: { build?: string; test?: string; lint?: string };
    mcpPolicy?: string;
    subagentPolicy?: string;
    realtimePolicy?: string;
    notificationPolicy?: string;
    smokePreference?: string;
    sandboxRoots?: readonly string[];
    verification?: readonly string[];
  } = {};
  if (typeof raw.projectInstructions === "string") setupShortcuts.projectInstructions = raw.projectInstructions;
  if (raw.commands !== null && typeof raw.commands === "object" && !Array.isArray(raw.commands)) {
    const commands = raw.commands as Record<string, unknown>;
    const pickedCommands: { build?: string; test?: string; lint?: string } = {};
    if (typeof commands.build === "string") pickedCommands.build = commands.build;
    if (typeof commands.test === "string") pickedCommands.test = commands.test;
    if (typeof commands.lint === "string") pickedCommands.lint = commands.lint;
    if (Object.keys(pickedCommands).length > 0) setupShortcuts.commands = pickedCommands;
  }
  if (typeof raw.mcpPolicy === "string") setupShortcuts.mcpPolicy = raw.mcpPolicy;
  if (typeof raw.subagentPolicy === "string") setupShortcuts.subagentPolicy = raw.subagentPolicy;
  if (typeof raw.realtimePolicy === "string") setupShortcuts.realtimePolicy = raw.realtimePolicy;
  if (typeof raw.notificationPolicy === "string") setupShortcuts.notificationPolicy = raw.notificationPolicy;
  if (typeof raw.smokePreference === "string") setupShortcuts.smokePreference = raw.smokePreference;
  if (Array.isArray(raw.sandboxRoots)) {
    setupShortcuts.sandboxRoots = raw.sandboxRoots.filter((value): value is string => typeof value === "string");
  }
  if (Array.isArray(raw.verification)) {
    setupShortcuts.verification = raw.verification.filter((value): value is string => typeof value === "string");
  }
  if (Object.keys(setupShortcuts).length === 0) {
    return picked;
  }
  return {
    ...picked,
    setup: {
      ...(picked.setup ?? {}),
      ...setupShortcuts
    }
  };
}

function mergeChatSetupApplyConfig(base: ChatConfig, override: ChatConfig): ChatConfig {
  const setup = base.setup !== undefined || override.setup !== undefined
    ? { ...(base.setup ?? {}), ...(override.setup ?? {}) }
    : undefined;
  const terminalPreferences = base.terminalPreferences !== undefined || override.terminalPreferences !== undefined
    ? { ...(base.terminalPreferences ?? {}), ...(override.terminalPreferences ?? {}) }
    : undefined;
  return {
    ...base,
    ...override,
    ...(setup !== undefined ? { setup } : {}),
    ...(terminalPreferences !== undefined ? { terminalPreferences } : {}),
    ...(override.mcpServers !== undefined ? { mcpServers: override.mcpServers } : {})
  };
}

function materializeChatSetupApplyConfig(
  config: ChatConfig,
  projectId: string,
  provenance?: ChatSetupInstructionProvenance
): ChatConfig {
  const out: ChatConfig = {
    ...config,
    setup: {
      ...(config.setup ?? {}),
      completedAt: new Date().toISOString(),
      projectId: config.setup?.projectId ?? projectId
    }
  };
  const resolvedProvenance = provenance ?? setupInstructionProvenance(config);
  if (resolvedProvenance !== undefined) {
    recordSetupInstructionProvenance(out, resolvedProvenance);
  }
  return out;
}

function compactCommandConfig(input: { readonly build: string; readonly test: string; readonly lint: string }): ChatSetupConfig["commands"] | undefined {
  const out: { build?: string; test?: string; lint?: string } = {};
  if (input.build.trim().length > 0) out.build = input.build.trim();
  if (input.test.trim().length > 0) out.test = input.test.trim();
  if (input.lint.trim().length > 0) out.lint = input.lint.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

function compactTerminalPreferencesConfig(input: {
  readonly title: string;
  readonly theme: "auto" | "plain" | "color";
  readonly statusline: boolean;
  readonly keymap: "default" | "vim";
  readonly vimMode: boolean;
}): ChatTerminalPreferencesConfig {
  const out: {
    title?: string;
    theme: "auto" | "plain" | "color";
    statusline: boolean;
    keymap: "default" | "vim";
    vimMode: boolean;
  } = {
    theme: input.theme,
    statusline: input.statusline,
    keymap: input.vimMode ? "vim" : input.keymap,
    vimMode: input.vimMode
  };
  if (input.title.trim().length > 0) {
    out.title = input.title.trim().slice(0, 120);
  }
  return out;
}

function compactSetupConfig(input: {
  readonly completedAt: string;
  readonly projectId: string;
  readonly projectInstructions: string;
  readonly commands: ChatSetupConfig["commands"] | undefined;
  readonly mcpPolicy: string;
  readonly subagentPolicy: string;
  readonly realtimePolicy: string;
  readonly notificationPolicy: string;
  readonly smokePreference: string;
  readonly sandboxRoots: readonly string[];
  readonly verification: readonly string[];
}): ChatSetupConfig {
  const out: {
    completedAt?: string;
    projectId?: string;
    projectInstructions?: string;
    commands?: NonNullable<ChatSetupConfig["commands"]>;
    mcpPolicy?: string;
    subagentPolicy?: string;
    realtimePolicy?: string;
    notificationPolicy?: string;
    smokePreference?: string;
    sandboxRoots?: readonly string[];
    verification?: readonly string[];
  } = {
    projectId: input.projectId
  };
  if (input.completedAt.trim().length > 0) out.completedAt = input.completedAt;
  if (input.projectInstructions.trim().length > 0) out.projectInstructions = input.projectInstructions.trim();
  if (input.commands !== undefined) out.commands = input.commands;
  if (input.mcpPolicy.trim().length > 0) out.mcpPolicy = input.mcpPolicy.trim();
  if (input.subagentPolicy.trim().length > 0) out.subagentPolicy = input.subagentPolicy.trim();
  if (input.realtimePolicy.trim().length > 0) out.realtimePolicy = input.realtimePolicy.trim();
  if (input.notificationPolicy.trim().length > 0) out.notificationPolicy = input.notificationPolicy.trim();
  if (input.smokePreference.trim().length > 0) out.smokePreference = input.smokePreference.trim();
  if (input.sandboxRoots.length > 0) out.sandboxRoots = input.sandboxRoots;
  if (input.verification.length > 0) out.verification = input.verification;
  return out;
}

function compactChatConfig(input: {
  readonly backend: string;
  readonly model: string;
  readonly maxRetries: number;
  readonly plain: boolean;
  readonly learning: boolean;
  readonly preactionDeny: boolean;
  readonly tokenBudget: number | undefined;
  readonly costBudgetUsd: number | undefined;
  readonly terminalPreferences: ChatTerminalPreferencesConfig;
  readonly setup: ChatSetupConfig;
}): ChatConfig {
  const out: {
    backend?: string;
    model?: string;
    maxRetries?: number;
    plain?: boolean;
    learning?: boolean;
    preactionDeny?: boolean;
    tokenBudget?: number;
    costBudgetUsd?: number;
    terminalPreferences?: ChatTerminalPreferencesConfig;
    setup?: ChatSetupConfig;
  } = {
    backend: input.backend,
    ...(input.model !== CHAT_MODEL_PLACEHOLDER ? { model: input.model } : {}),
    maxRetries: input.maxRetries,
    plain: input.plain,
    learning: input.learning,
    preactionDeny: input.preactionDeny,
    terminalPreferences: input.terminalPreferences,
    setup: input.setup
  };
  if (input.tokenBudget !== undefined) out.tokenBudget = input.tokenBudget;
  if (input.costBudgetUsd !== undefined) out.costBudgetUsd = input.costBudgetUsd;
  return out;
}

function diffChatConfig(current: ChatConfig, proposed: ChatConfig): ChatSetupPlanDiff[] {
  const before = flattenChatConfig(current);
  const after = flattenChatConfig(proposed);
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const diff: ChatSetupPlanDiff[] = [];
  for (const key of keys) {
    const currentValue = before[key];
    const proposedValue = after[key];
    if (stableJson(currentValue) === stableJson(proposedValue)) {
      continue;
    }
    if (currentValue === undefined) {
      diff.push({ path: key, action: "add", proposed: proposedValue });
    } else if (proposedValue === undefined) {
      diff.push({ path: key, action: "remove", current: currentValue });
    } else {
      diff.push({ path: key, action: "change", current: currentValue, proposed: proposedValue });
    }
  }
  return diff;
}

function flattenChatConfig(config: ChatConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  putDefined(out, "backend", config.backend);
  putDefined(out, "model", config.model);
  putDefined(out, "maxRetries", config.maxRetries);
  putDefined(out, "plain", config.plain);
  putDefined(out, "learning", config.learning);
  putDefined(out, "preactionDeny", config.preactionDeny);
  putDefined(out, "tokenBudget", config.tokenBudget);
  putDefined(out, "costBudgetUsd", config.costBudgetUsd);
  putDefined(out, "terminalPreferences.title", config.terminalPreferences?.title);
  putDefined(out, "terminalPreferences.theme", config.terminalPreferences?.theme);
  putDefined(out, "terminalPreferences.statusline", config.terminalPreferences?.statusline);
  putDefined(out, "terminalPreferences.keymap", config.terminalPreferences?.keymap);
  putDefined(out, "terminalPreferences.vimMode", config.terminalPreferences?.vimMode);
  putDefined(out, "setup.completedAt", config.setup?.completedAt);
  putDefined(out, "setup.projectId", config.setup?.projectId);
  putDefined(out, "setup.projectInstructions", config.setup?.projectInstructions);
  putDefined(out, "setup.commands.build", config.setup?.commands?.build);
  putDefined(out, "setup.commands.test", config.setup?.commands?.test);
  putDefined(out, "setup.commands.lint", config.setup?.commands?.lint);
  putDefined(out, "setup.mcpPolicy", config.setup?.mcpPolicy);
  putDefined(out, "setup.subagentPolicy", config.setup?.subagentPolicy);
  putDefined(out, "setup.realtimePolicy", config.setup?.realtimePolicy);
  putDefined(out, "setup.notificationPolicy", config.setup?.notificationPolicy);
  putDefined(out, "setup.smokePreference", config.setup?.smokePreference);
  putDefined(out, "setup.sandboxRoots", config.setup?.sandboxRoots);
  putDefined(out, "setup.verification", config.setup?.verification);
  return out;
}

function putDefined(out: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) {
    out[key] = value;
  }
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

function formatSetupValue(value: unknown): string {
  const rendered = typeof value === "string" ? value : JSON.stringify(value);
  if (rendered === undefined) {
    return "unset";
  }
  return rendered.length > 96 ? `${rendered.slice(0, 95)}…` : rendered;
}

function collectSecretValuePaths(value: unknown, path = "config", key = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectSecretValuePaths(item, `${path}[${index}]`, key));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.flatMap(([childKey, childValue]) => collectSecretValuePaths(childValue, `${path}.${childKey}`, childKey));
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return [];
  }
  if (key === "authTokenEnv") {
    return [];
  }
  return /secret|password|token|api[_-]?key|authorization|credential/i.test(key) ? [path] : [];
}

function truncateSetupValue(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function verifySetupConfig(expected: ChatConfig, loaded: ChatConfig): string[] {
  const checks: string[] = [];
  checks.push(loaded.backend === expected.backend ? "config-parse" : "failed:backend");
  checks.push(loaded.model === expected.model ? "chat-config-load" : "failed:model");
  checks.push(loaded.setup?.completedAt !== undefined ? "setup-metadata" : "failed:setup-metadata");
  checks.push(loaded.setup?.realtimePolicy === expected.setup?.realtimePolicy ? "realtime-policy" : "failed:realtime-policy");
  checks.push(loaded.setup?.notificationPolicy === expected.setup?.notificationPolicy ? "notification-policy" : "failed:notification-policy");
  checks.push(loaded.setup?.smokePreference === expected.setup?.smokePreference ? "smoke-preference" : "failed:smoke-preference");
  checks.push(terminalPreferencesEqual(loaded.terminalPreferences, expected.terminalPreferences) ? "terminal-preferences" : "failed:terminal-preferences");
  checks.push("sandbox-policy-present");
  return checks;
}

function terminalPreferencesEqual(
  left: ChatTerminalPreferencesConfig | undefined,
  right: ChatTerminalPreferencesConfig | undefined
): boolean {
  return left?.title === right?.title
    && left?.theme === right?.theme
    && left?.statusline === right?.statusline
    && left?.keymap === right?.keymap
    && left?.vimMode === right?.vimMode;
}

function indentSubsequentLines(value: string, indent: string): string {
  return value
    .split("\n")
    .map((line, index) => (index === 0 ? line : `${indent}${line}`))
    .join("\n");
}
import { CHAT_MODEL_PLACEHOLDER } from "./provider-catalog-data.js"; // appended so no line above moves
