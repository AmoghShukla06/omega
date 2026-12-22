import { createHash } from "node:crypto";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { pickChatConfig, projectChatConfigPath, readJsonFileSafely } from "./config.js";
import {
  M1_ACCEPTANCE_PLACEHOLDERS,
  type ChatM1AcceptancePlaceholder
} from "./m1-acceptance-placeholders.js";
import {
  CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS,
  CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
  CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
  buildChatM1RouteBridgeCoverage,
  M1_ACCEPTANCE_READINESS_VERIFICATION,
  type ChatM1RouteBridgeCoverage,
  type ChatM1AcceptanceStepVerification
} from "./m1-acceptance-verification.js";
import {
  CHAT_M1_COMPONENT_RELEASE_LABEL,
  CHAT_M1_COMPONENT_RELEASE_PHASE,
  CHAT_M1_COMPONENT_RELEASE_VERSION,
  CHAT_M1_COMPONENT_RELEASE_VERSION_ID,
  buildChatM1ComponentRelease,
  buildChatM1ComponentReleaseManifest,
  isChatM1ComponentReleaseLocalSlashToken,
  type ChatM1ComponentRelease,
  type ChatM1ComponentCommandRegistrationProof,
  type ChatM1ComponentCommandRegistrationProofSummary,
  type ChatM1ComponentCommandRegistrationProofSource,
  type ChatM1ComponentFocusedTestProof,
  type ChatM1ComponentFocusedTestProofSummary,
  type ChatM1ComponentLocalWiringAreaId,
  type ChatM1ComponentLocalWiringAudit,
  type ChatM1ComponentReleaseManifest
} from "./component-release.js";
import { displayChatCommandForHuman } from "./command-center.js";
import { commandPaletteRecords } from "./command-palette.js";
import {
  buildOmegaChatDeploymentReadiness,
  formatOmegaChatDeploymentReadiness,
  formatOmegaChatDeploymentReadinessLine,
  type OmegaChatDeploymentReadinessReceipt
} from "./deployment-readiness.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  buildChatRouteCommandPolicy,
  formatChatRouteCommandPolicy,
  type ChatRouteCommandPolicy
} from "./route-command-policy.js";
import { buildSlashCommandExecutionCoverage } from "./slash-command-execution-coverage.js";
import {
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_COMMAND_REFERENCE,
  CHAT_SETUP_STATUS_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  type ChatSetupCommandReference
} from "./setup-wizard.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export interface ReadinessSlashCommandInput<Ctx = unknown> {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly buildReadiness: () => ChatM1Readiness | Promise<ChatM1Readiness>;
  readonly captureCommandOutput?: <T>(run: () => T | Promise<T>) => Promise<{ readonly result: T; readonly output: string }>;
  readonly persistReleaseRun?: (input: ChatM1ReleaseRunPersistenceInput) => Promise<ChatM1ReleaseRunPersistence>;
  readonly inspectReleaseRun?: () => ChatM1ReleaseRunArtifactInspectionReceipt | Promise<ChatM1ReleaseRunArtifactInspectionReceipt>;
  readonly persistReleasePackageProof?: (input: ChatM1ReleasePackageProofPersistenceInput) => Promise<ChatM1ReleasePackageProofPersistence>;
  readonly inspectReleasePackageProof?: () => ChatM1ReleasePackageProofArtifactInspectionReceipt | Promise<ChatM1ReleasePackageProofArtifactInspectionReceipt>;
  readonly runReleaseCommand?: (
    command: string,
    ctx: Ctx
  ) => Promise<ChatM1ReleaseRunCommandDispatch>;
}

export type ChatM1ReadinessCheckStatus = "ready" | "needs-action" | "available";

export interface ChatM1ReadinessCheck {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly status: ChatM1ReadinessCheckStatus;
  readonly command: string;
  readonly evidence: string;
  readonly next: readonly string[];
}

export type ChatM1AcceptanceRunStepPreflightStatus = "ready" | "needs-action" | "available";

export interface ChatM1AcceptanceRunStep {
  readonly id: string;
  readonly label: string;
  readonly required: true;
  readonly status: "not-run";
  readonly preflightStatus: ChatM1AcceptanceRunStepPreflightStatus;
  readonly checkRefs: readonly string[];
  readonly commands: readonly string[];
  readonly commandPolicy: ChatRouteCommandPolicy;
  readonly verification: ChatM1AcceptanceStepVerification;
  readonly proves: string;
  readonly next: readonly string[];
}

export type ChatM1AcceptanceRunPreflightStatus = "ready" | "needs-action";

export interface ChatM1AcceptanceRunPreflight {
  readonly status: ChatM1AcceptanceRunPreflightStatus;
  readonly ready: number;
  readonly needsAction: number;
  readonly available: number;
  readonly total: number;
  readonly next: readonly string[];
}

export interface ChatM1AcceptanceRunCommandQueue {
  readonly mode: "blockers" | "runbook";
  readonly commands: readonly string[];
  readonly note: string;
  readonly placeholderResolution?: ChatM1AcceptanceRunCommandQueuePlaceholderResolution;
}

export interface ChatM1AcceptanceRunCommandQueuePlaceholderResolution {
  readonly runnable: true;
  readonly deduped: true;
  readonly placeholders: readonly ChatM1AcceptanceRunCommandQueuePlaceholder[];
  readonly omittedCommands: readonly string[];
}

export interface ChatM1AcceptanceRunCommandQueuePlaceholder {
  readonly token: string;
  readonly action: "resolved" | "omitted";
  readonly value?: string;
  readonly sourceCommands: readonly string[];
  readonly reason: string;
}

export type ChatM1AcceptanceRunPlaceholder = ChatM1AcceptancePlaceholder;

export interface ChatM1AcceptanceRun {
  readonly protocol: "omega-chat-m1-acceptance-run/v0";
  readonly receiptOnly: true;
  readonly modelTurn: false;
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly preflight: ChatM1AcceptanceRunPreflight;
  readonly commandQueue: ChatM1AcceptanceRunCommandQueue;
  readonly placeholders: readonly ChatM1AcceptanceRunPlaceholder[];
  readonly completionCommand: "/handoff --json";
  readonly steps: readonly ChatM1AcceptanceRunStep[];
}

export interface ChatM1ReadinessCompletion {
  readonly protocol: "omega-chat-m1-completion/v0";
  readonly requiredChecks: {
    readonly ready: number;
    readonly total: number;
    readonly remaining: number;
    readonly percent: number;
  };
  readonly acceptance: {
    readonly ready: number;
    readonly available: number;
    readonly readyOrAvailable: number;
    readonly needsAction: number;
    readonly total: number;
    readonly remaining: number;
    readonly percent: number;
  };
  readonly blockers: {
    readonly checks: readonly string[];
    readonly acceptanceSteps: readonly string[];
  };
  readonly next: readonly string[];
  readonly summary: string;
}

export interface ChatM1ReleaseRemediationBridge {
  readonly protocol: "omega-chat-m1-release-remediation-bridge/v0";
  readonly command: "/progress --json" | "/blockers --json";
  readonly sourceCommand: "/readiness --json";
  readonly releaseCommand: "/release --json";
  readonly status: "blocked" | "ready";
  readonly mode: ChatM1AcceptanceRunCommandQueue["mode"];
  readonly blockers: ChatM1ReadinessCompletion["blockers"];
  readonly blockedChecks: readonly {
    readonly id: string;
    readonly label: string;
    readonly status: ChatM1ReadinessCheckStatus;
    readonly command: string;
    readonly next: readonly string[];
    readonly evidence: string;
  }[];
  readonly blockedAcceptanceSteps: readonly {
    readonly id: string;
    readonly label: string;
    readonly preflightStatus: ChatM1AcceptanceRunStepPreflightStatus;
    readonly checkRefs: readonly string[];
    readonly next: readonly string[];
    readonly commands: readonly string[];
    readonly commandPolicy: ChatRouteCommandPolicy;
  }[];
  readonly commandQueue: {
    readonly mode: ChatM1AcceptanceRunCommandQueue["mode"];
    readonly commands: readonly string[];
    readonly nextCommand: string | null;
    readonly commandPolicy: ChatRouteCommandPolicy;
    readonly topLevelCommandNotRun: true;
  };
  readonly commandPlans: readonly ChatM1ReleaseRunCommandPlan[];
  readonly unblockPlan: ChatM1ReleaseUnblockPlan;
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

export interface ChatM1ReleaseUnblockPlan {
  readonly protocol: "omega-chat-m1-release-unblock-plan/v0";
  readonly source: "readiness.acceptanceRun.commandQueue + blocked checks";
  readonly status: "blocked" | "ready";
  readonly nextCommand: string | null;
  readonly sequence: readonly string[];
  readonly groups: readonly ChatM1ReleaseUnblockPlanGroup[];
  readonly verifyCommands: readonly ["/readiness --json", "/blockers --json", "/release --json"];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1ReleaseUnblockPlanGroup {
  readonly id: string;
  readonly kind: "required-check" | "acceptance-step" | "command-queue";
  readonly label: string;
  readonly status: "blocked" | "ready";
  readonly sourceIds: readonly string[];
  readonly commands: readonly string[];
  readonly nextCommand: string | null;
  readonly reason: string;
}

export interface ChatM1ProgressReceipt extends ChatM1ReadinessCompletion {
  readonly command: "/progress --json";
  readonly aliases: readonly ["/left --json", "/remaining --json", "/todo --json", "/m1-progress --json"];
  readonly sourceCommand: "/readiness --json";
  readonly commandQueue: ChatM1AcceptanceRunCommandQueue;
  readonly bridge: ChatM1ReleaseRemediationBridge;
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1BlockersReceipt {
  readonly protocol: "omega-chat-m1-blockers/v0";
  readonly command: "/blockers --json";
  readonly aliases: readonly ["/blocked --json", "/m1-blockers --json", "/next --json"];
  readonly sourceCommand: "/readiness --json";
  readonly status: "blocked" | "ready";
  readonly summary: string;
  readonly requiredChecks: ChatM1ReadinessCompletion["requiredChecks"];
  readonly acceptance: ChatM1ReadinessCompletion["acceptance"];
  readonly checks: readonly ChatM1ReadinessCheck[];
  readonly acceptanceSteps: readonly ChatM1AcceptanceRunStep[];
  readonly commandQueue: ChatM1AcceptanceRunCommandQueue;
  readonly bridge: ChatM1ReleaseRemediationBridge;
  readonly next: readonly string[];
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export type ChatTodosStatus = "ready" | "needs-action";
export type ChatTodoItemKind = "required-check" | "acceptance-step" | "background-task";
export type ChatTodoItemStatus = "open" | "blocked";

export interface ChatTodoItem {
  readonly id: string;
  readonly kind: ChatTodoItemKind;
  readonly status: ChatTodoItemStatus;
  readonly title: string;
  readonly command: string;
  readonly next: readonly string[];
  readonly sourceCommand: "/readiness --json" | "/tasks --json";
  readonly evidence: string;
  readonly blockedBy?: readonly string[];
  readonly checkRefs?: readonly string[];
}

export interface ChatTodosReceipt {
  readonly protocol: "omega-chat-todos/v0";
  readonly command: "/todos --json";
  readonly aliases: readonly [];
  readonly sourceCommands: readonly ["/readiness --json", "/progress --json", "/blockers --json", "/tasks --json"];
  readonly status: ChatTodosStatus;
  readonly summary: string;
  readonly counts: {
    readonly open: number;
    readonly requiredChecks: number;
    readonly acceptanceSteps: number;
    readonly backgroundTasks: number;
    readonly total: number;
  };
  readonly requiredChecks: ChatM1ReadinessCompletion["requiredChecks"];
  readonly acceptance: ChatM1ReadinessCompletion["acceptance"];
  readonly blockers: ChatM1ReadinessCompletion["blockers"];
  readonly backgroundTasks: ChatM1Readiness["components"]["team"]["backgroundTasks"];
  readonly items: readonly ChatTodoItem[];
  readonly commandQueue: ChatM1AcceptanceRunCommandQueue;
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1ReleaseVerification {
  readonly protocol: "omega-chat-m1-release-verification/v0";
  readonly source: "readiness.acceptanceRun.steps[].verification";
  readonly verificationCatalog: "chat/m1-acceptance-verification.ts";
  readonly setupCommandReference: ChatSetupCommandReference;
  readonly acceptanceStepCount: number;
  readonly evidenceCommands: readonly string[];
  readonly expectedEvidence: readonly string[];
  readonly passCriteria: readonly string[];
  readonly commandQueue: {
    readonly command: "/readiness --json";
    readonly path: "readiness.acceptanceRun.commandQueue";
    readonly mode: ChatM1AcceptanceRunCommandQueue["mode"];
    readonly commands: readonly string[];
  };
  readonly placeholderResolution?: ChatM1AcceptanceRunCommandQueuePlaceholderResolution;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1SlashCommandCoverage {
  readonly protocol: "omega-chat-m1-slash-command-coverage/v0";
  readonly source: "readiness.routeCoverage.releaseManifest";
  readonly releaseRequirement: "REL2 every slash command tested";
  readonly status: "ready" | "needs-action";
  readonly modelBackedReceiptValidation: {
    readonly protocol: "omega-chat-slash-command-execution-coverage/v0";
    readonly releaseGate: "REL2-slash-command-execution";
    readonly sourceCommand: "/commands --all --json";
    readonly status: "ready" | "needs-action";
    readonly commands: number;
    readonly scenarios: number;
    readonly protocols: readonly string[];
    readonly requiredProtocols: readonly string[];
    readonly missingProtocols: readonly string[];
  };
  readonly commandRegistration: Pick<
    ChatM1ComponentCommandRegistrationProofSummary,
    | "protocol"
    | "status"
    | "source"
    | "totalComponents"
    | "readyComponents"
    | "needsActionComponents"
    | "expected"
    | "registered"
    | "missing"
    | "missingCommands"
  >;
  readonly focusedTests: Pick<
    ChatM1ComponentFocusedTestProofSummary,
    | "protocol"
    | "status"
    | "totalComponents"
    | "readyComponents"
    | "needsActionComponents"
    | "testFiles"
  >;
  readonly coverage: {
    readonly registrationReady: boolean;
    readonly testsReady: boolean;
    readonly receiptValidationReady: boolean;
    readonly releaseReady: boolean;
  };
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1ReleaseAcceptanceExecution {
  readonly protocol: "omega-chat-m1-release-acceptance-execution/v0";
  readonly source: "readiness.acceptanceRun.steps";
  readonly status: "not-run";
  readonly proofMode: "receipt-only-preflight";
  readonly preflightStatus: ChatM1AcceptanceRunPreflightStatus;
  readonly preflightReadyOrAvailable: number;
  readonly executedSteps: 0;
  readonly notRunSteps: number;
  readonly totalSteps: number;
  readonly commandQueue: {
    readonly command: "/readiness --json";
    readonly path: "readiness.acceptanceRun.commandQueue";
    readonly mode: ChatM1AcceptanceRunCommandQueue["mode"];
    readonly commands: readonly string[];
    readonly placeholderResolution?: ChatM1AcceptanceRunCommandQueuePlaceholderResolution;
  };
  readonly next: readonly string[];
  readonly summary: string;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export type ChatM1ReleaseRunCommandKind =
  | "chat-command-only"
  | "chat-interactive"
  | "chat-stateful"
  | "chat-command-runner"
  | "background-task"
  | "shell-command"
  | "external-command"
  | "clipboard-side-effect"
  | "after-run-proof";

export interface ChatM1ReleaseRunCommandPlan {
  readonly position: number;
  readonly command: string;
  readonly disposition: "eligible" | "skipped";
  readonly kind: ChatM1ReleaseRunCommandKind;
  readonly reason: string;
  readonly execution: "not-run" | "executed" | "blocked";
}

export interface ChatM1ReleaseRunCommandDispatch {
  readonly handled: boolean;
  readonly output: string;
  readonly modelTurnRequested: boolean;
}

export interface ChatM1ReleaseRunChildRecord {
  readonly key: string;
  readonly protocol?: string;
  readonly nestedProtocols?: readonly string[];
  readonly status?: string;
  readonly ok?: boolean;
}

export interface ChatM1ReleaseRunChildReceipt {
  readonly position: number;
  readonly command: string;
  readonly handled: boolean;
  readonly outputKind: "json-lines" | "text" | "empty";
  readonly outputSha256: string;
  readonly outputLineCount: number;
  readonly recordCount: number;
  readonly records: readonly ChatM1ReleaseRunChildRecord[];
  readonly modelTurnRequested: boolean;
}

export interface ChatM1ReleaseRunSkippedKindCount {
  readonly kind: ChatM1ReleaseRunCommandKind;
  readonly count: number;
}

export interface ChatM1ReleaseRunEvidence {
  readonly protocol: "omega-chat-m1-release-run-evidence/v0";
  readonly source: "releaseRun.childReceipts + releaseRun.skippedCommands";
  readonly childReceiptCount: number;
  readonly childRecordCount: number;
  readonly handledCommandCount: number;
  readonly modelTurnRequestedCount: number;
  readonly outputDigest: string;
  readonly outputContentIncluded: false;
  readonly compactedRecords: true;
  readonly protocols: readonly string[];
  readonly nestedProtocols: readonly string[];
  readonly recordKeys: readonly string[];
  readonly skippedByKind: readonly ChatM1ReleaseRunSkippedKindCount[];
  readonly manualCommandCount: number;
  readonly summary: string;
}

export interface ChatM1ReleaseRunPersistenceInput {
  readonly readiness: ChatM1Readiness;
  readonly receipt: ChatM1ReleaseRunReceipt;
}

export interface ChatM1ReleaseRunPersistenceArtifactRef {
  readonly protocol: "omega-chat-m1-release-run-artifact-ref/v0";
  readonly kind: "workspace-json-file";
  readonly path: string;
  readonly absolutePath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly receiptSha256: string;
}

export type ChatM1ReleaseRunPersistence =
  | {
      readonly protocol: "omega-chat-m1-release-run-persistence/v0";
      readonly status: "persisted";
      readonly attemptedWrite: true;
      readonly writes: true;
      readonly deterministic: true;
      readonly jsonFriendly: true;
      readonly contentIncluded: false;
      readonly artifact: ChatM1ReleaseRunPersistenceArtifactRef;
    }
  | {
      readonly protocol: "omega-chat-m1-release-run-persistence/v0";
      readonly status: "failed";
      readonly attemptedWrite: true;
      readonly writes: false;
      readonly deterministic: true;
      readonly jsonFriendly: true;
      readonly contentIncluded: false;
      readonly path: string;
      readonly absolutePath: string;
      readonly error: string;
    };

export interface ChatM1ReleaseRunArtifactInspectionReceipt {
  readonly protocol: "omega-chat-m1-release-run-artifact-inspection/v0";
  readonly command: "/release evidence --json";
  readonly aliases: readonly ["/release artifact --json", "/release proof --json", "/release last-run --json"];
  readonly sourceCommand: "/release run --json";
  readonly status: "found" | "missing" | "invalid";
  readonly artifact: {
    readonly protocol?: "omega-chat-m1-release-run-artifact-ref/v0";
    readonly kind: "workspace-json-file";
    readonly path: string;
    readonly absolutePath: string;
    readonly sha256?: string;
    readonly bytes?: number;
    readonly receiptSha256?: string;
  };
  readonly releaseRun?: {
    readonly protocol: "omega-chat-m1-release-run/v0";
    readonly command: "/release run --json";
    readonly status: ChatM1ReleaseRunReceipt["status"];
    readonly proofMode: ChatM1ReleaseRunReceipt["proofMode"];
    readonly executionStatus: ChatM1ReleaseRunReceipt["executionStatus"];
    readonly preflightStatus: ChatM1ReleaseRunReceipt["preflightStatus"];
    readonly commandQueue: {
      readonly mode: ChatM1AcceptanceRunCommandQueue["mode"];
      readonly commands: readonly string[];
    };
    readonly counts: ChatM1ReleaseRunReceipt["counts"];
    readonly evidence: Pick<
      ChatM1ReleaseRunEvidence,
      | "protocol"
      | "childReceiptCount"
      | "childRecordCount"
      | "handledCommandCount"
      | "modelTurnRequestedCount"
      | "outputDigest"
      | "outputContentIncluded"
      | "protocols"
      | "nestedProtocols"
      | "recordKeys"
      | "skippedByKind"
      | "manualCommandCount"
      | "summary"
    >;
    readonly next: readonly string[];
    readonly summary: string;
  };
  readonly error?: string;
  readonly contentIncluded: false;
  readonly next: readonly string[];
  readonly safety: {
    readonly readOnly: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly outputContentIncluded: false;
  };
}

export interface ChatM1ReleaseRunReceipt {
  readonly protocol: "omega-chat-m1-release-run/v0";
  readonly command: "/release run --json";
  readonly aliases: readonly ["/ship run --json", "/m1-release run --json", "/release-status run --json"];
  readonly sourceCommand: "/readiness --json";
  readonly releaseCommand: "/release --json";
  readonly status: "blocked" | "planned" | "partial" | "executed";
  readonly proofMode: "safe-default-dry-run" | "command-only-dispatch";
  readonly executionStatus: "not-run" | "partial" | "executed";
  readonly preflightStatus: ChatM1AcceptanceRunPreflightStatus;
  readonly commandQueue: {
    readonly command: "/readiness --json";
    readonly path: "readiness.acceptanceRun.commandQueue";
    readonly mode: ChatM1AcceptanceRunCommandQueue["mode"];
    readonly commands: readonly string[];
    readonly placeholderResolution?: ChatM1AcceptanceRunCommandQueuePlaceholderResolution;
  };
  readonly counts: {
    readonly totalCommands: number;
    readonly eligibleCommands: number;
    readonly skippedCommands: number;
    readonly executedCommands: number;
  };
  readonly eligibleCommands: readonly ChatM1ReleaseRunCommandPlan[];
  readonly skippedCommands: readonly ChatM1ReleaseRunCommandPlan[];
  readonly childReceipts: readonly ChatM1ReleaseRunChildReceipt[];
  readonly evidence: ChatM1ReleaseRunEvidence;
  readonly persistence?: ChatM1ReleaseRunPersistence;
  readonly next: readonly string[];
  readonly summary: string;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: boolean;
    readonly dispatchesSlashCommands: boolean;
    readonly writes: boolean;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

const M1_RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS = [
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  "/readiness --json",
  "/components --json",
  "/framework --json",
  "/progress --json",
  "/blockers --json",
  "/workflow m1 --json",
  "/copy-context --json",
  "/handoff --json",
  "/sessions --json"
] as const;

const M1_RELEASE_HANDOFF_PACKAGE_COMMANDS = CHAT_MANUAL_HANDOFF_COMMANDS;
const M1_RELEASE_PACKAGE_SEQUENCE_PROTOCOL = "omega-chat-m1-release-package-sequence/v0";
const M1_RELEASE_PACKAGE_PROOF_SEQUENCE_COMMANDS = [
  "/release run --json",
  "/release evidence --json",
  "/release package --json"
] as const;
const M1_RELEASE_PACKAGE_PROOF_COMMAND = "/release package-proof --json" as const;
const M1_RELEASE_PACKAGE_PROOF_ALIASES = [
  "/release handoff-proof --json",
  "/release package-run --json"
] as const;
const M1_RELEASE_PACKAGE_EVIDENCE_COMMAND = "/release package-evidence --json" as const;
const M1_RELEASE_PACKAGE_EVIDENCE_ALIASES = [
  "/release handoff-evidence --json",
  "/release package-artifact --json"
] as const;
const M1_RELEASE_PACKAGE_PROOF_COMMANDS = [
  "/release package --json",
  ...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS
] as const;
const M1_RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS = [
  ...M1_RELEASE_PACKAGE_PROOF_SEQUENCE_COMMANDS,
  M1_RELEASE_PACKAGE_PROOF_COMMAND,
  M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
  ...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS
] as const;
const M1_RELEASE_CHECKLIST_COMMAND = "/release checklist --json" as const;
const M1_RELEASE_CHECKLIST_ALIASES = [
  "/ship checklist --json",
  "/m1-release checklist --json",
  "/release-status checklist --json"
] as const;
const M1_RELEASE_FEATURE_MATRIX_COMMAND = "/release matrix --json" as const;
const M1_RELEASE_FEATURE_MATRIX_ALIASES = [
  "/release proof-matrix --json",
  "/release features --json",
  "/release feature-matrix --json"
] as const;
const M1_RELEASE_DEPLOYMENT_COMMAND = "/release deployment --json" as const;
const M1_RELEASE_DEPLOYMENT_ALIASES = [
  "/release deploy --json",
  "/release deployment-readiness --json",
  "/release phase16 --json"
] as const;
const M1_RELEASE_CHECKLIST_SOURCE_COMMANDS = [
  "/release --json",
  M1_RELEASE_CHECKLIST_COMMAND,
  M1_RELEASE_FEATURE_MATRIX_COMMAND,
  M1_RELEASE_DEPLOYMENT_COMMAND,
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  M1_RELEASE_PACKAGE_PROOF_COMMAND,
  M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
  "/release notes --json",
  "/copy-context --json",
  "/handoff --json",
  "/sessions --json"
] as const;

const M1_SLASH_MODEL_BACKED_RECEIPT_PROTOCOLS = [
  "omega-chat-background-lane/v0",
  "omega-chat-delegate/v0",
  "omega-chat-task-tree-operator-drive/v0",
  "omega-chat-task-tree-operator-run/v0"
] as const;

const M1_RELEASE_CANDIDATE_EXPECTED_PROTOCOLS = [
  "omega-chat-m1-readiness/v0",
  "omega-chat-m1-release/v0",
  "omega-chat-handoff/v0",
  "omega-chat-external-platform-inventory/v0",
  "omega-chat-external-platform-command-parity/v0"
] as const;

const M1_RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS = [
  "omega-chat-live-terminal-ux/v0",
  "omega-chat-active-turn-queue/v0",
  "omega-chat-now-terminal-receipt/v0",
  "omega-chat-external-platform-terminal-ux-parity/v0",
  "omega-chat-external-platform-native-command-proof/v0",
  "omega-chat-external-platform-native-alias-proof/v0"
] as const;

const M1_RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS = [
  "readiness",
  "release",
  "handoff",
  "externalPlatformInventory",
  "externalPlatformParity"
] as const;

export interface ChatM1ReleaseCandidateChecks {
  readonly releasePreflightReady: boolean;
  readonly artifactFound: boolean;
  readonly allEligibleCommandReceiptsExecuted: boolean;
  readonly noModelTurnRequested: boolean;
  readonly outputContentOmitted: boolean;
  readonly expectedProtocolsPresent: boolean;
  readonly expectedNestedProtocolsPresent: boolean;
  readonly expectedRecordKeysPresent: boolean;
  readonly skippedCommandsClassified: boolean;
  readonly allSkippedCommandsClassified: boolean;
}

export interface ChatM1ReleaseHandoffPackage {
  readonly protocol: "omega-chat-m1-release-handoff-package/v0";
  readonly command: "/release --json";
  readonly status: "ready" | "blocked";
  readonly source: "release.handoffPackage + release.verification + readiness.acceptanceRun.commandQueue + handoff receipts";
  readonly sourceCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS;
  readonly proofCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS;
  readonly packageCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_COMMANDS;
  readonly gates: {
    readonly readiness: "ready" | "blocked";
    readonly components: "ready" | "blocked";
    readonly acceptance: "ready" | "blocked";
  };
  readonly commandQueue: {
    readonly command: "/readiness --json";
    readonly path: "readiness.acceptanceRun.commandQueue";
    readonly mode: ChatM1AcceptanceRunCommandQueue["mode"];
    readonly commands: readonly string[];
  };
  readonly next: readonly string[];
  readonly summary: string;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1ReleasePackageReceipt {
  readonly protocol: "omega-chat-m1-release-package/v0";
  readonly command: "/release package --json";
  readonly aliases: readonly ["/ship package --json", "/m1-release package --json", "/release-status package --json"];
  readonly sourceCommands: readonly [
    "/release --json",
    "/release run --json",
    "/release evidence --json",
    "/release package --json",
    typeof M1_RELEASE_PACKAGE_PROOF_COMMAND,
    typeof M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
    "/copy-context --json",
    "/handoff --json",
    "/sessions --json"
  ];
  readonly releaseLabel: typeof CHAT_M1_COMPONENT_RELEASE_LABEL;
  readonly releaseVersionId: typeof CHAT_M1_COMPONENT_RELEASE_VERSION_ID;
  readonly status: "ready" | "needs-run" | "blocked";
  readonly release: {
    readonly command: "/release --json";
    readonly status: ChatM1ReleaseReceipt["status"];
    readonly gates: ChatM1ReleaseReceipt["gates"];
    readonly requiredChecks: ChatM1ReadinessCompletion["requiredChecks"];
    readonly acceptance: ChatM1ReadinessCompletion["acceptance"];
    readonly bridgeCoverage: ChatM1RouteBridgeCoverage;
  };
  readonly releaseRunArtifact: {
    readonly command: "/release evidence --json";
    readonly status: ChatM1ReleaseRunArtifactInspectionReceipt["status"];
    readonly path: string;
    readonly receiptSha256?: string;
    readonly releaseRunStatus?: ChatM1ReleaseRunReceipt["status"];
    readonly executionStatus?: ChatM1ReleaseRunReceipt["executionStatus"];
    readonly preflightStatus?: ChatM1AcceptanceRunPreflightStatus;
    readonly childReceiptCount?: number;
    readonly handledCommandCount?: number;
    readonly manualCommandCount?: number;
    readonly outputDigest?: string;
    readonly protocols?: readonly string[];
    readonly nestedProtocols?: readonly string[];
    readonly error?: string;
  };
  readonly manualWork: ChatM1ReleaseManualWork;
  readonly handoffPackage: ChatM1ReleaseHandoffPackage;
  readonly packageCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_COMMANDS;
  readonly proofCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS;
  readonly finalSequence: {
    readonly protocol: typeof M1_RELEASE_PACKAGE_SEQUENCE_PROTOCOL;
    readonly mode: "release-proof-to-handoff";
    readonly status: "ready" | "needs-run" | "blocked";
    readonly commands: typeof M1_RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS;
    readonly proofCommands: typeof M1_RELEASE_PACKAGE_PROOF_SEQUENCE_COMMANDS;
    readonly packageCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_COMMANDS;
    readonly afterRunProofCommand: "/release package --json";
    readonly runnerDisposition: "after-run-proof";
    readonly guidance: string;
    readonly safety: {
      readonly runsCommands: false;
      readonly writes: false;
      readonly startsServer: false;
      readonly readsSecrets: false;
      readonly liveNetwork: false;
      readonly modelTurn: false;
    };
  };
  readonly next: readonly string[];
  readonly summary: string;
  readonly safety: {
    readonly readOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly outputContentIncluded: false;
  };
}

export interface ChatM1ReleaseManualWork {
  readonly protocol: "omega-chat-m1-release-manual-work/v0";
  readonly source: "releaseRun.commandQueue + releaseRun.evidence.skippedByKind";
  readonly command: "/release package --json";
  readonly count: number;
  readonly skippedByKind: readonly ChatM1ReleaseRunSkippedKindCount[];
  readonly commands: readonly Pick<ChatM1ReleaseRunCommandPlan, "position" | "command" | "kind" | "reason">[];
  readonly summary: string;
  readonly safety: {
    readonly executedInReceipt: false;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1ReleasePackageProofManualWork {
  readonly protocol: "omega-chat-m1-release-manual-work-ref/v0";
  readonly source: "releasePackage.manualWork";
  readonly command: typeof M1_RELEASE_PACKAGE_PROOF_COMMAND;
  readonly sourceCommand: "/release package --json";
  readonly evidenceCommand: "/release evidence --json";
  readonly releaseRunArtifact: {
    readonly command: "/release evidence --json";
    readonly status: ChatM1ReleaseRunArtifactInspectionReceipt["status"];
    readonly path: string;
    readonly receiptSha256?: string;
    readonly outputDigest?: string;
  };
  readonly count: number;
  readonly skippedByKind: readonly ChatM1ReleaseRunSkippedKindCount[];
  readonly commandCount: number;
  readonly summary: string;
  readonly safety: {
    readonly executedInReceipt: false;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly outputContentIncluded: false;
  };
}

export type ChatM1ReleasePackageProofChildRecord = ChatM1ReleaseRunChildRecord;
export type ChatM1ReleasePackageProofChildReceipt = ChatM1ReleaseRunChildReceipt;

export interface ChatM1ReleasePackageProofEvidence {
  readonly protocol: "omega-chat-m1-release-package-proof-evidence/v0";
  readonly source: "releasePackageProof.childReceipts";
  readonly childReceiptCount: number;
  readonly childRecordCount: number;
  readonly handledCommandCount: number;
  readonly modelTurnRequestedCount: number;
  readonly outputDigest: string;
  readonly outputContentIncluded: false;
  readonly compactedRecords: true;
  readonly protocols: readonly string[];
  readonly nestedProtocols: readonly string[];
  readonly recordKeys: readonly string[];
  readonly summary: string;
}

export interface ChatM1ReleasePackageProofPersistenceInput {
  readonly receipt: ChatM1ReleasePackageProofReceipt;
}

export type ChatM1ReleasePackageProofPersistence =
  | {
      readonly protocol: "omega-chat-m1-release-package-proof-persistence/v0";
      readonly status: "persisted";
      readonly attemptedWrite: true;
      readonly writes: true;
      readonly deterministic: true;
      readonly jsonFriendly: true;
      readonly contentIncluded: false;
      readonly artifact: {
        readonly protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0";
        readonly kind: "workspace-json-file";
        readonly path: string;
        readonly absolutePath: string;
        readonly sha256: string;
        readonly bytes: number;
        readonly receiptSha256: string;
      };
    }
  | {
      readonly protocol: "omega-chat-m1-release-package-proof-persistence/v0";
      readonly status: "failed";
      readonly attemptedWrite: true;
      readonly writes: false;
      readonly deterministic: true;
      readonly jsonFriendly: true;
      readonly contentIncluded: false;
      readonly path: string;
      readonly absolutePath: string;
      readonly error: string;
    };

export interface ChatM1ReleasePackageProofReceipt {
  readonly protocol: "omega-chat-m1-release-package-proof/v0";
  readonly command: typeof M1_RELEASE_PACKAGE_PROOF_COMMAND;
  readonly aliases: typeof M1_RELEASE_PACKAGE_PROOF_ALIASES;
  readonly sourceCommand: "/release package --json";
  readonly releaseCommand: "/release --json";
  readonly packageEvidenceCommand: typeof M1_RELEASE_PACKAGE_EVIDENCE_COMMAND;
  readonly status: "blocked" | "planned" | "partial" | "executed";
  readonly proofMode: "handoff-package-dispatch" | "package-not-ready" | "safe-default-dry-run";
  readonly releasePackageStatus: ChatM1ReleasePackageReceipt["status"];
  readonly releaseRunArtifactStatus: ChatM1ReleaseRunArtifactInspectionReceipt["status"];
  readonly commandQueue: {
    readonly mode: "handoff-package";
    readonly commands: typeof M1_RELEASE_PACKAGE_PROOF_COMMANDS;
  };
  readonly counts: {
    readonly totalCommands: number;
    readonly executedCommands: number;
    readonly blockedCommands: number;
  };
  readonly childReceipts: readonly ChatM1ReleasePackageProofChildReceipt[];
  readonly evidence: ChatM1ReleasePackageProofEvidence;
  readonly manualWork: ChatM1ReleasePackageProofManualWork;
  readonly persistence?: ChatM1ReleasePackageProofPersistence;
  readonly next: readonly string[];
  readonly summary: string;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: boolean;
    readonly dispatchesSlashCommands: boolean;
    readonly writes: boolean;
    readonly clipboardSideEffect: boolean;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly outputContentIncluded: false;
  };
}

export interface ChatM1ReleasePackageProofArtifactInspectionReceipt {
  readonly protocol: "omega-chat-m1-release-package-proof-artifact-inspection/v0";
  readonly command: typeof M1_RELEASE_PACKAGE_EVIDENCE_COMMAND;
  readonly aliases: typeof M1_RELEASE_PACKAGE_EVIDENCE_ALIASES;
  readonly sourceCommand: typeof M1_RELEASE_PACKAGE_PROOF_COMMAND;
  readonly status: "found" | "missing" | "invalid";
  readonly artifact: {
    readonly protocol?: "omega-chat-m1-release-package-proof-artifact-ref/v0";
    readonly kind: "workspace-json-file";
    readonly path: string;
    readonly absolutePath: string;
    readonly sha256?: string;
    readonly bytes?: number;
    readonly receiptSha256?: string;
  };
  readonly packageProof?: {
    readonly protocol: "omega-chat-m1-release-package-proof/v0";
    readonly command: typeof M1_RELEASE_PACKAGE_PROOF_COMMAND;
    readonly status: ChatM1ReleasePackageProofReceipt["status"];
    readonly proofMode: ChatM1ReleasePackageProofReceipt["proofMode"];
    readonly releasePackageStatus: ChatM1ReleasePackageProofReceipt["releasePackageStatus"];
    readonly releaseRunArtifactStatus: ChatM1ReleasePackageProofReceipt["releaseRunArtifactStatus"];
    readonly commandQueue: ChatM1ReleasePackageProofReceipt["commandQueue"];
    readonly counts: ChatM1ReleasePackageProofReceipt["counts"];
    readonly evidence: ChatM1ReleasePackageProofReceipt["evidence"];
    readonly manualWork?: ChatM1ReleasePackageProofManualWork;
    readonly next: readonly string[];
    readonly summary: string;
  };
  readonly error?: string;
  readonly contentIncluded: false;
  readonly next: readonly string[];
  readonly safety: {
    readonly readOnly: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly outputContentIncluded: false;
  };
}

export interface ChatM1ReleaseNotesReceipt {
  readonly protocol: "omega-chat-m1-release-notes/v0";
  readonly command: "/release notes --json";
  readonly aliases: readonly ["/ship notes --json", "/m1-release notes --json", "/release-status notes --json", "/release-notes --json"];
  readonly sourceCommands: readonly [
    "/release --json",
    "/release evidence --json",
    "/release package --json",
    "/release package-proof --json",
    "/release package-evidence --json",
    "/components --json",
    "/handoff --json"
  ];
  readonly releaseLabel: typeof CHAT_M1_COMPONENT_RELEASE_LABEL;
  readonly releaseVersionId: typeof CHAT_M1_COMPONENT_RELEASE_VERSION_ID;
  readonly phase: typeof CHAT_M1_COMPONENT_RELEASE_PHASE;
  readonly version: typeof CHAT_M1_COMPONENT_RELEASE_VERSION;
  readonly status: ChatM1ReleasePackageReceipt["status"];
  readonly release: {
    readonly status: ChatM1ReleaseReceipt["status"];
    readonly versionIdentity: ChatM1ComponentReleaseManifest["versionIdentity"];
    readonly gates: ChatM1ReleaseReceipt["gates"];
  };
  readonly components: {
    readonly protocol: ChatM1ComponentReleaseManifest["protocol"];
    readonly coverage: ChatM1ComponentReleaseManifest["coverage"];
    readonly componentVersionIds: readonly string[];
  };
  readonly bridgeCoverage: ChatM1RouteBridgeCoverage;
  readonly proof: {
    readonly command: "/release evidence --json";
    readonly artifactStatus: ChatM1ReleaseRunArtifactInspectionReceipt["status"];
    readonly artifactPath: string;
    readonly artifactSha256?: string;
    readonly receiptSha256?: string;
    readonly eligibleCommands?: number;
    readonly executedCommands?: number;
    readonly skippedCommands?: number;
    readonly handledCommandCount?: number;
    readonly manualCommandCount?: number;
    readonly skippedByKind?: readonly ChatM1ReleaseRunSkippedKindCount[];
    readonly modelTurnRequestedCount?: number;
    readonly outputDigest?: string;
    readonly outputContentIncluded?: false;
  };
  readonly package: {
    readonly command: "/release package --json";
    readonly status: ChatM1ReleasePackageReceipt["status"];
    readonly finalSequence: ChatM1ReleasePackageReceipt["finalSequence"];
    readonly packageCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_COMMANDS;
  };
  readonly packageProof: {
    readonly command: typeof M1_RELEASE_PACKAGE_EVIDENCE_COMMAND;
    readonly sourceCommand: typeof M1_RELEASE_PACKAGE_PROOF_COMMAND;
    readonly artifactStatus: ChatM1ReleasePackageProofArtifactInspectionReceipt["status"];
    readonly artifactPath: string;
    readonly artifactSha256?: string;
    readonly receiptSha256?: string;
    readonly proofStatus?: ChatM1ReleasePackageProofReceipt["status"];
    readonly proofMode?: ChatM1ReleasePackageProofReceipt["proofMode"];
    readonly totalCommands?: number;
    readonly executedCommands?: number;
    readonly blockedCommands?: number;
    readonly handledCommandCount?: number;
    readonly manualWorkCount?: number;
    readonly outputDigest?: string;
    readonly outputContentIncluded?: false;
  };
  readonly highlights: readonly string[];
  readonly next: readonly string[];
  readonly safety: {
    readonly readOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly outputContentIncluded: false;
  };
}

export interface ChatM1ReleaseChecklistStep {
  readonly id: "preflight" | "release-run" | "release-evidence" | "package" | "package-proof" | "package-evidence" | "handoff-package";
  readonly label: string;
  readonly command: string;
  readonly status: "done" | "next" | "pending" | "blocked";
  readonly required: true;
  readonly evidence: string;
  readonly next: readonly string[];
}

export type ChatM1ReleasePmChecklistStepId =
  | "onboarding"
  | "live-terminal-ux"
  | "commands-actions"
  | "component-wiring"
  | "safety-recovery";

export interface ChatM1ReleasePmChecklistStep {
  readonly order: 1 | 2 | 3 | 4 | 5;
  readonly id: ChatM1ReleasePmChecklistStepId;
  readonly label: string;
  readonly command: string;
  readonly status: "done" | "next" | "pending" | "blocked";
  readonly required: true;
  readonly proves: string;
  readonly evidence: string;
  readonly localModules: readonly string[];
  readonly next: readonly string[];
}

export interface ChatM1ReleasePmChecklist {
  readonly protocol: "omega-chat-m1-release-pm-checklist/v0";
  readonly order: readonly ChatM1ReleasePmChecklistStepId[];
  readonly status: "ready" | "blocked";
  readonly steps: readonly ChatM1ReleasePmChecklistStep[];
  readonly backendBoundaries: ChatM1ComponentLocalWiringAudit["backendBoundaries"];
  readonly next: readonly string[];
  readonly safety: {
    readonly readOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export type ChatM1ReleaseFeatureProofMatrixRowStatus = "ready" | "available" | "needs-action";

export interface ChatM1ReleaseFeatureProofMatrixRow {
  readonly id: string;
  readonly label: string;
  readonly status: ChatM1ReleaseFeatureProofMatrixRowStatus;
  readonly componentVersionId: string;
  readonly userValue: {
    readonly helpsChatUserBy: string;
    readonly nextCommand: string;
    readonly releaseRelevance: string;
  };
  readonly commandCoverage: {
    readonly status: ChatM1ComponentCommandRegistrationProof["status"];
    readonly expected: number;
    readonly registered: number;
    readonly missing: number;
    readonly missingCommands: readonly string[];
  };
  readonly focusedTests: {
    readonly status: ChatM1ComponentFocusedTestProof["status"];
    readonly testFiles: readonly string[];
    readonly assertions: readonly string[];
  };
  readonly inspectionCommands: readonly string[];
  readonly workflowCommands: readonly string[];
  readonly localModules: readonly string[];
  readonly next: readonly string[];
}

export interface ChatM1ReleaseFeatureProofMatrixReceipt {
  readonly protocol: "omega-chat-m1-feature-proof-matrix/v0";
  readonly command: typeof M1_RELEASE_FEATURE_MATRIX_COMMAND;
  readonly aliases: typeof M1_RELEASE_FEATURE_MATRIX_ALIASES;
  readonly sourceCommands: readonly [
    "/readiness --json",
    "/components --json",
    "/release --json",
    typeof M1_RELEASE_FEATURE_MATRIX_COMMAND
  ];
  readonly releaseLabel: typeof CHAT_M1_COMPONENT_RELEASE_LABEL;
  readonly releaseVersionId: typeof CHAT_M1_COMPONENT_RELEASE_VERSION_ID;
  readonly status: "ready" | "needs-action";
  readonly summary: string;
  readonly totals: {
    readonly components: number;
    readonly ready: number;
    readonly available: number;
    readonly needsAction: number;
    readonly slashExpected: number;
    readonly slashRegistered: number;
    readonly slashMissing: number;
    readonly focusedTestFiles: number;
  };
  readonly slashCommandCoverage: ChatM1SlashCommandCoverage;
  readonly rows: readonly ChatM1ReleaseFeatureProofMatrixRow[];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1ReleaseChecklistReceipt {
  readonly protocol: "omega-chat-m1-release-checklist/v0";
  readonly command: typeof M1_RELEASE_CHECKLIST_COMMAND;
  readonly aliases: typeof M1_RELEASE_CHECKLIST_ALIASES;
  readonly sourceCommands: typeof M1_RELEASE_CHECKLIST_SOURCE_COMMANDS;
  readonly releaseLabel: typeof CHAT_M1_COMPONENT_RELEASE_LABEL;
  readonly releaseVersionId: typeof CHAT_M1_COMPONENT_RELEASE_VERSION_ID;
  readonly status: "ready" | "blocked" | "needs-run" | "needs-package-proof";
  readonly release: {
    readonly command: "/release --json";
    readonly status: ChatM1ReleaseReceipt["status"];
    readonly gates: ChatM1ReleaseReceipt["gates"];
    readonly candidateStatus: ChatM1ReleaseCandidateReceipt["status"];
    readonly proofGateStatus: ChatM1ReleaseCandidateReceipt["proofGate"]["status"];
    readonly bridgeCoverage: ChatM1RouteBridgeCoverage;
  };
  readonly releaseRun: {
    readonly command: "/release run --json";
    readonly evidenceCommand: "/release evidence --json";
    readonly artifactStatus: ChatM1ReleaseRunArtifactInspectionReceipt["status"];
    readonly proofGateReady: boolean;
    readonly eligibleCommands?: number;
    readonly executedCommands?: number;
    readonly skippedCommands?: number;
    readonly handledCommandCount?: number;
    readonly outputDigest?: string;
    readonly outputContentIncluded?: false;
    readonly artifactPath: string;
    readonly artifactSha256?: string;
    readonly receiptSha256?: string;
  };
  readonly package: {
    readonly command: "/release package --json";
    readonly status: ChatM1ReleasePackageReceipt["status"];
    readonly finalSequence: ChatM1ReleasePackageReceipt["finalSequence"];
    readonly manualWork: ChatM1ReleaseManualWork;
  };
  readonly packageProof: {
    readonly command: typeof M1_RELEASE_PACKAGE_PROOF_COMMAND;
    readonly evidenceCommand: typeof M1_RELEASE_PACKAGE_EVIDENCE_COMMAND;
    readonly artifactStatus: ChatM1ReleasePackageProofArtifactInspectionReceipt["status"];
    readonly proofStatus?: ChatM1ReleasePackageProofReceipt["status"];
    readonly executedCommands?: number;
    readonly totalCommands?: number;
    readonly blockedCommands?: number;
    readonly outputDigest?: string;
    readonly outputContentIncluded?: false;
    readonly artifactPath: string;
    readonly artifactSha256?: string;
    readonly receiptSha256?: string;
  };
  readonly deploymentReadiness: OmegaChatDeploymentReadinessReceipt;
  readonly pmChecklist: ChatM1ReleasePmChecklist;
  readonly steps: readonly ChatM1ReleaseChecklistStep[];
  readonly next: readonly string[];
  readonly summary: string;
  readonly safety: {
    readonly readOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly outputContentIncluded: false;
  };
}

export interface ChatM1ReleaseCandidateReceipt {
  readonly protocol: "omega-chat-m1-release-candidate/v0";
  readonly source: "release gates + persisted release-run artifact inspection";
  readonly status: "ready" | "needs-run" | "blocked";
  readonly releaseCommand: "/release --json";
  readonly runCommand: "/release run --json";
  readonly evidenceCommand: "/release evidence --json";
  readonly packageCommand: "/release package --json";
  readonly releasePreflight: ChatM1ReleaseReceipt["status"];
  readonly artifactStatus: ChatM1ReleaseRunArtifactInspectionReceipt["status"];
  readonly expectedProtocols: readonly string[];
  readonly observedProtocols: readonly string[];
  readonly missingProtocols: readonly string[];
  readonly expectedNestedProtocols: readonly string[];
  readonly observedNestedProtocols: readonly string[];
  readonly missingNestedProtocols: readonly string[];
  readonly expectedRecordKeys: readonly string[];
  readonly observedRecordKeys: readonly string[];
  readonly missingRecordKeys: readonly string[];
  readonly checks: ChatM1ReleaseCandidateChecks;
  readonly proofGate: {
    readonly protocol: "omega-chat-m1-release-candidate-proof-gate/v0";
    readonly source: "release.releaseCandidate + persisted release-run artifact inspection";
    readonly status: "ready" | "missing" | "stale" | "invalid" | "blocked";
    readonly preflightStatus: ChatM1ReleaseReceipt["status"];
    readonly artifactStatus: ChatM1ReleaseRunArtifactInspectionReceipt["status"];
    readonly runCommand: "/release run --json";
    readonly evidenceCommand: "/release evidence --json";
    readonly packageCommand: "/release package --json";
    readonly handoffCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_COMMANDS;
    readonly requiredProtocols: readonly string[];
    readonly observedProtocols: readonly string[];
    readonly missingProtocols: readonly string[];
    readonly requiredNestedProtocols: readonly string[];
    readonly observedNestedProtocols: readonly string[];
    readonly missingNestedProtocols: readonly string[];
    readonly requiredRecordKeys: readonly string[];
    readonly observedRecordKeys: readonly string[];
    readonly missingRecordKeys: readonly string[];
    readonly checks: ChatM1ReleaseCandidateChecks;
    readonly next: readonly string[];
    readonly summary: string;
  };
  readonly artifact: {
    readonly path: string;
    readonly receiptSha256?: string;
    readonly releaseRunStatus?: ChatM1ReleaseRunReceipt["status"];
    readonly executionStatus?: ChatM1ReleaseRunReceipt["executionStatus"];
    readonly preflightStatus?: ChatM1AcceptanceRunPreflightStatus;
    readonly childReceiptCount?: number;
    readonly handledCommandCount?: number;
    readonly eligibleCommands?: number;
    readonly executedCommands?: number;
    readonly skippedCommands?: number;
    readonly manualCommandCount?: number;
    readonly modelTurnRequestedCount?: number;
    readonly outputContentIncluded?: false;
    readonly outputDigest?: string;
    readonly error?: string;
  };
  readonly next: readonly string[];
  readonly summary: string;
  readonly safety: {
    readonly readOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly outputContentIncluded: false;
  };
}

export interface ChatM1ReleaseReceipt {
  readonly protocol: "omega-chat-m1-release/v0";
  readonly command: "/release --json";
  readonly aliases: readonly ["/ship --json", "/m1-release --json", "/release-status --json"];
  readonly releaseLabel: typeof CHAT_M1_COMPONENT_RELEASE_LABEL;
  readonly releaseVersionId: typeof CHAT_M1_COMPONENT_RELEASE_VERSION_ID;
  readonly phase: typeof CHAT_M1_COMPONENT_RELEASE_PHASE;
  readonly version: typeof CHAT_M1_COMPONENT_RELEASE_VERSION;
  readonly versionIdentity: ChatM1ComponentReleaseManifest["versionIdentity"];
  readonly status: "ready" | "blocked";
  readonly sourceCommands: readonly [
    "/readiness --json",
    "/components --json",
    "/framework --json",
    "/progress --json",
    "/blockers --json"
  ];
  readonly readiness: {
    readonly ok: boolean;
    readonly requiredReady: number;
    readonly requiredTotal: number;
    readonly next: readonly string[];
  };
  readonly gates: {
    readonly readiness: {
      readonly status: "ready" | "blocked";
      readonly ok: boolean;
      readonly requiredReady: number;
      readonly requiredTotal: number;
      readonly command: "/readiness --json";
    };
    readonly components: {
      readonly status: "ready" | "blocked";
      readonly manifestStatus: ChatM1ComponentReleaseManifest["status"];
      readonly bridgeCoverageStatus: ChatM1RouteBridgeCoverage["status"];
      readonly ready: number;
      readonly available: number;
      readonly needsAction: number;
      readonly bridgeExpected: number;
      readonly bridgePresent: number;
      readonly bridgeMissing: number;
      readonly command: "/components --json";
    };
    readonly acceptance: {
      readonly status: "ready" | "blocked";
      readonly preflightStatus: ChatM1AcceptanceRunPreflightStatus;
      readonly readyOrAvailable: number;
      readonly total: number;
      readonly remaining: number;
      readonly commandQueueMode: ChatM1AcceptanceRunCommandQueue["mode"];
      readonly command: "/progress --json";
    };
  };
  readonly components: ChatM1ComponentReleaseManifest;
  readonly bridgeCoverage: ChatM1RouteBridgeCoverage;
  readonly requiredChecks: ChatM1ReadinessCompletion["requiredChecks"];
  readonly acceptance: ChatM1ReadinessCompletion["acceptance"];
  readonly blockers: ChatM1ReadinessCompletion["blockers"];
  readonly commandQueue: ChatM1AcceptanceRunCommandQueue;
  readonly slashCommandCoverage: ChatM1SlashCommandCoverage;
  readonly featureProofMatrix: ChatM1ReleaseFeatureProofMatrixReceipt;
  readonly deploymentReadiness: OmegaChatDeploymentReadinessReceipt;
  readonly releaseCandidate: ChatM1ReleaseCandidateReceipt;
  readonly verification: ChatM1ReleaseVerification;
  readonly acceptanceExecution: ChatM1ReleaseAcceptanceExecution;
  readonly handoffPackage: ChatM1ReleaseHandoffPackage;
  readonly safety: {
    readonly auditOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly next: readonly string[];
  readonly summary: string;
}

export type ChatM1ReadinessRouteCoverageGroupStatus = "ready" | "available" | "needs-action";
export type ChatM1ReadinessRouteCoverageWiringStatus = "wired" | "partial" | "missing";
export type ChatM1ReadinessRouteCoverageSessionStatus = "ready" | "needs-action";

export interface ChatM1ReadinessRouteCoverageOperatorSummary {
  readonly protocol: "omega-chat-m1-route-operator-summary/v0";
  readonly status: "ready" | "needs-action";
  readonly headline: string;
  readonly nextCommand: string;
  readonly displayNextCommand: string;
  readonly primaryPath: readonly string[];
  readonly displayPrimaryPath: readonly string[];
  readonly componentAuditCommands: readonly string[];
  readonly displayComponentAuditCommands: readonly string[];
  readonly groups: {
    readonly ready: readonly string[];
    readonly available: readonly string[];
    readonly needsAction: readonly string[];
  };
  readonly localWiring: {
    readonly status: ChatM1ComponentLocalWiringAudit["status"];
    readonly wired: number;
    readonly total: number;
    readonly nextCommands: readonly string[];
    readonly displayNextCommands: readonly string[];
  };
  readonly backendBoundary: {
    readonly status: "hidden-or-manual";
    readonly detail: string;
    readonly defaultSafeSurface: "/components --json";
  };
  readonly userValue: {
    readonly covered: number;
    readonly total: number;
    readonly summary: string;
  };
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1ReadinessRouteCoverageGroup {
  readonly id: string;
  readonly label: string;
  readonly status: ChatM1ReadinessRouteCoverageGroupStatus;
  readonly release: ChatM1ComponentRelease;
  readonly wired: boolean;
  readonly commandRegistrationProof: ChatM1ComponentCommandRegistrationProof;
  readonly focusedTestProof: ChatM1ComponentFocusedTestProof;
  readonly checkRefs: readonly string[];
  readonly inspectionCommands: readonly string[];
  readonly workflowCommands: readonly string[];
  readonly workflowCommandPolicy: ChatRouteCommandPolicy;
  readonly setupCommandReference?: ChatSetupCommandReference;
  readonly evidence: readonly string[];
}

export interface ChatM1ReadinessRouteCoverage {
  readonly protocol: "omega-chat-m1-route-coverage/v0";
  readonly status: "wired" | "needs-action";
  readonly wiringStatus: ChatM1ReadinessRouteCoverageWiringStatus;
  readonly sessionStatus: ChatM1ReadinessRouteCoverageSessionStatus;
  readonly coverage: {
    readonly wired: number;
    readonly total: number;
    readonly ready: number;
    readonly available: number;
    readonly needsAction: number;
  };
  readonly wiring: {
    readonly wired: number;
    readonly missing: number;
    readonly total: number;
    readonly allWired: boolean;
  };
  readonly sessionReadiness: {
    readonly ready: number;
    readonly available: number;
    readonly needsAction: number;
    readonly blockers: readonly string[];
  };
  readonly releaseManifest: ChatM1ComponentReleaseManifest;
  readonly bridgeCoverage: ChatM1RouteBridgeCoverage;
  readonly operatorSummary: ChatM1ReadinessRouteCoverageOperatorSummary;
  readonly workflow: ChatWorkflowCockpitSummary;
  readonly groups: readonly ChatM1ReadinessRouteCoverageGroup[];
  readonly safety: {
    readonly auditOnly: true;
    readonly deterministic: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly next: readonly string[];
  readonly summary: string;
}

export interface ChatM1Readiness {
  readonly protocol: "omega-chat-m1-readiness/v0";
  readonly milestone: "M-1 usable terminal chat layer";
  readonly ok: boolean;
  readonly modelTurn: false;
  readonly project: string;
  readonly workspace: string;
  readonly session: string;
  readonly model: {
    readonly name: string;
    readonly provider: string;
  };
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly requiredReady: number;
  readonly requiredTotal: number;
  readonly components: {
    readonly setup: {
      readonly configured: boolean;
      readonly completedAt?: string;
      readonly mcpPolicy?: string;
      readonly subagentPolicy?: string;
      readonly realtimePolicy?: string;
      readonly notificationPolicy?: string;
      readonly smokePreference?: string;
      readonly sandboxRootCount: number;
      readonly verification: readonly string[];
    };
    readonly memory: {
      readonly learningEnabled: boolean;
      readonly transparencyCommands: readonly string[];
    };
    readonly tools: {
      readonly total: number;
      readonly mcp: number;
      readonly configuredMcpServers: number;
      readonly inspectCommands: readonly string[];
    };
    readonly realtime: {
      readonly policy?: string;
      readonly notificationPolicy?: string;
      readonly smokePreference?: string;
      readonly command: string;
      readonly liveProbeRequiresExplicitFlag: true;
      readonly startsServer: false;
    };
    readonly team: {
      readonly subagentPolicy?: string;
      readonly backgroundTasks: {
        readonly running: number;
        readonly done: number;
        readonly failed: number;
        readonly stale: number;
        readonly cancelled: number;
      };
      readonly commands: readonly string[];
    };
    readonly safety: {
      readonly preactionDeny: boolean;
      readonly writes: false;
      readonly startsServer: false;
      readonly readsSecrets: false;
      readonly liveNetwork: false;
      readonly modelTurn: false;
    };
  };
  readonly checks: readonly ChatM1ReadinessCheck[];
  readonly acceptanceRun: ChatM1AcceptanceRun;
  readonly completion: ChatM1ReadinessCompletion;
  readonly routeCoverage: ChatM1ReadinessRouteCoverage;
  readonly slashCommandCoverage: ChatM1SlashCommandCoverage;
  readonly next: readonly string[];
}

export interface ChatM1ReadinessBuildInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly model: string;
  readonly providerId: string;
  readonly setupConfigured: boolean;
  readonly toolCount: number;
  readonly mcpToolCount: number;
  readonly mcpConfigured: number;
  readonly pinnedContextCount: number;
  readonly historyMessages: number;
  readonly userTurns: number;
  readonly backgroundTasks: {
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly stale: number;
    readonly cancelled?: number;
  };
  readonly healthStatus: "ok" | "needs-attention" | "blocked";
  readonly learningEnabled: boolean;
  readonly preactionDeny: boolean;
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
  readonly setupPolicy?: {
    readonly completedAt?: string;
    readonly mcpPolicy?: string;
    readonly subagentPolicy?: string;
    readonly realtimePolicy?: string;
    readonly notificationPolicy?: string;
    readonly smokePreference?: string;
    readonly sandboxRoots?: readonly string[];
    readonly verification?: readonly string[];
  };
  readonly resolveSlashCommand?: (command: string) => string | undefined;
}

export function createReadinessSlashCommand<Ctx>(
  input: ReadinessSlashCommandInput<Ctx>
): ChatSlashCommand<Ctx> {
  return {
    name: "/readiness",
    aliases: ["/m1", "/daily-driver"],
    summary: "show the M-1 terminal readiness checklist - /readiness [--json]",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseReadinessArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatReadinessError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      writeOut(input.io, formatM1Readiness(await input.buildReadiness(), parsed.json));
    }
  };
}

export function createComponentRoutesSlashCommand<Ctx>(
  input: ReadinessSlashCommandInput<Ctx>
): ChatSlashCommand<Ctx> {
  return {
    name: "/components",
    aliases: ["/routes", "/wiring"],
    summary: "component route coverage for setup, memory, tools, realtime, team, safety, and handoff",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseComponentRoutesArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatComponentRoutesError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const readiness = await input.buildReadiness();
      writeOut(input.io, parsed.json || parsed.verbose
        ? formatM1RouteCoverage(readiness.routeCoverage, parsed.json)
        : formatM1RouteCoverageSummary(readiness.routeCoverage));
    }
  };
}

export function createM1ReleaseSlashCommand<Ctx>(
  input: ReadinessSlashCommandInput<Ctx>
): ChatSlashCommand<Ctx> {
  return {
    name: "/release",
    aliases: ["/ship", "/m1-release", "/release-status"],
    summary: "first releasable chat-layer phase status plus release-proof, feature matrix, deployment readiness, checklist, release-run, persisted evidence, package verdict, package proof, package evidence, and notes receipts - /release [--json] | /release matrix --json | /release deployment --json | /release checklist --json | /release run --json | /release evidence --json | /release package --json | /release package-proof --json | /release package-evidence --json | /release notes --json",
    acceptsArgs: true,
    source: "builtin",
    run: async (line, ctx) => {
      const parsed = parseM1ReleaseArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatM1ReleaseError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      if (parsed.action === "evidence") {
        writeOut(input.io, formatM1ReleaseRunArtifactInspection(
          input.inspectReleaseRun !== undefined
            ? await input.inspectReleaseRun()
            : unavailableM1ReleaseRunArtifactInspection(),
          parsed.json
        ));
        return;
      }
      if (parsed.action === "package-evidence") {
        writeOut(input.io, formatM1ReleasePackageProofArtifactInspection(
          input.inspectReleasePackageProof !== undefined
            ? await input.inspectReleasePackageProof()
            : unavailableM1ReleasePackageProofArtifactInspection(),
          parsed.json
        ));
        return;
      }
      const readiness = await input.buildReadiness();
      if (parsed.action === "run") {
        writeOut(input.io, formatM1ReleaseRun(await buildM1ReleaseRunReceipt(readiness, {
          ctx,
          runCommand: input.runReleaseCommand,
          persistReleaseRun: input.persistReleaseRun
        }), parsed.json));
        return;
      }
      if (parsed.action === "matrix") {
        writeOut(input.io, formatM1ReleaseFeatureProofMatrix(buildM1ReleaseFeatureProofMatrix(readiness), parsed.json));
        return;
      }
      if (parsed.action === "deployment") {
        writeOut(input.io, formatOmegaChatDeploymentReadiness(buildM1ReleaseReceipt(readiness).deploymentReadiness, parsed.json));
        return;
      }
      const artifact = input.inspectReleaseRun !== undefined
        ? await input.inspectReleaseRun()
        : undefined;
      if (parsed.action === "package-proof") {
        writeOut(input.io, formatM1ReleasePackageProof(await buildM1ReleasePackageProofReceipt(
          readiness,
          artifact ?? unavailableM1ReleaseRunArtifactInspection(),
          {
            ctx,
            runCommand: input.runReleaseCommand,
            persistReleasePackageProof: input.persistReleasePackageProof
          }
        ), parsed.json));
        return;
      }
      if (parsed.action === "package") {
        writeOut(input.io, formatM1ReleasePackage(buildM1ReleasePackageReceipt(
          readiness,
          artifact ?? unavailableM1ReleaseRunArtifactInspection()
        ), parsed.json));
        return;
      }
      if (parsed.action === "checklist") {
        const packageProofArtifact = input.inspectReleasePackageProof !== undefined
          ? await input.inspectReleasePackageProof()
          : unavailableM1ReleasePackageProofArtifactInspection();
        writeOut(input.io, formatM1ReleaseChecklist(buildM1ReleaseChecklistReceipt(
          readiness,
          artifact ?? unavailableM1ReleaseRunArtifactInspection(),
          packageProofArtifact
        ), parsed.json));
        return;
      }
      if (parsed.action === "notes") {
        const packageProofArtifact = input.inspectReleasePackageProof !== undefined
          ? await input.inspectReleasePackageProof()
          : unavailableM1ReleasePackageProofArtifactInspection();
        writeOut(input.io, formatM1ReleaseNotes(buildM1ReleaseNotesReceipt(
          readiness,
          artifact ?? unavailableM1ReleaseRunArtifactInspection(),
          packageProofArtifact
        ), parsed.json));
        return;
      }
      writeOut(input.io, formatM1Release(readiness, parsed.json, artifact));
    }
  };
}

export function createM1ReleaseNotesSlashCommand<Ctx>(
  input: ReadinessSlashCommandInput<Ctx>
): ChatSlashCommand<Ctx> {
  return {
    name: "/release-notes",
    aliases: [],
    summary: "show M-1 release notes from local release/package evidence - /release-notes [--json]",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseM1ReleaseNotesArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatM1ReleaseNotesError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const readiness = await input.buildReadiness();
      const artifact = input.inspectReleaseRun !== undefined
        ? await input.inspectReleaseRun()
        : unavailableM1ReleaseRunArtifactInspection();
      const packageProofArtifact = input.inspectReleasePackageProof !== undefined
        ? await input.inspectReleasePackageProof()
        : unavailableM1ReleasePackageProofArtifactInspection();
      writeOut(input.io, formatM1ReleaseNotes(buildM1ReleaseNotesReceipt(
        readiness,
        artifact,
        packageProofArtifact
      ), parsed.json));
    }
  };
}

export function createM1ProgressSlashCommand<Ctx>(
  input: ReadinessSlashCommandInput<Ctx>
): ChatSlashCommand<Ctx> {
  return {
    name: "/progress",
    aliases: ["/left", "/remaining", "/todo", "/m1-progress"],
    summary: "show how much M-1 terminal chat work is left - /progress [--json]",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseM1ProgressArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatM1ProgressError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const readiness = await input.buildReadiness();
      writeOut(input.io, formatM1Progress(readiness, parsed.json));
    }
  };
}

export function createTodosSlashCommand<Ctx>(
  input: ReadinessSlashCommandInput<Ctx>
): ChatSlashCommand<Ctx> {
  return {
    name: "/todos",
    aliases: [],
    summary: "show deterministic local M-1 todos from readiness and task evidence - /todos [--json]",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseTodosArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatTodosError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const readiness = await input.buildReadiness();
      writeOut(input.io, formatTodos(readiness, parsed.json));
    }
  };
}

export function createM1BlockersSlashCommand<Ctx>(
  input: ReadinessSlashCommandInput<Ctx>
): ChatSlashCommand<Ctx> {
  return {
    name: "/blockers",
    aliases: ["/blocked", "/m1-blockers", "/next"],
    summary: "show blocking M-1 checks and exact remediation commands - /blockers [--json]",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseM1BlockersArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatM1BlockersError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const readiness = await input.buildReadiness();
      writeOut(input.io, formatM1Blockers(readiness, parsed.json));
    }
  };
}

interface ChatM1SetupCompletion {
  readonly completedAt?: string;
}

function resolveSetupCompletion(
  workspaceRoot: string,
  setupPolicy: NonNullable<ChatM1ReadinessBuildInput["setupPolicy"]>
): ChatM1SetupCompletion {
  const provided = normalizeSetupCompletedAt(setupPolicy.completedAt);
  if (provided !== undefined) {
    return { completedAt: provided };
  }
  const project = pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot)));
  const projectCompletedAt = normalizeSetupCompletedAt(project.setup?.completedAt);
  return projectCompletedAt !== undefined ? { completedAt: projectCompletedAt } : {};
}

function normalizeSetupCompletedAt(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

export function buildM1Readiness(input: ChatM1ReadinessBuildInput): ChatM1Readiness {
  const setupPolicy = input.setupPolicy ?? {};
	  const backgroundTasks = {
	    ...input.backgroundTasks,
	    cancelled: input.backgroundTasks.cancelled ?? 0
	  };
	  const unhealthyBackgroundTasks = backgroundTasks.failed + backgroundTasks.stale;
	  const backgroundTasksNeedAction = unhealthyBackgroundTasks > 0;
	  const healthNeedsAction = input.healthStatus !== "ok" || backgroundTasksNeedAction;
	  const setupCompletion = resolveSetupCompletion(input.workspaceRoot, setupPolicy);
  const setupComplete = setupCompletion.completedAt !== undefined;
  const handoffEvidence = handoffEvidenceSummary(input);
  const handoffReady = handoffEvidence.ready;
  const setupComponent = {
    configured: setupComplete,
    ...(setupCompletion.completedAt !== undefined ? { completedAt: setupCompletion.completedAt } : {}),
    ...(setupPolicy.mcpPolicy !== undefined ? { mcpPolicy: setupPolicy.mcpPolicy } : {}),
    ...(setupPolicy.subagentPolicy !== undefined ? { subagentPolicy: setupPolicy.subagentPolicy } : {}),
    ...(setupPolicy.realtimePolicy !== undefined ? { realtimePolicy: setupPolicy.realtimePolicy } : {}),
    ...(setupPolicy.notificationPolicy !== undefined ? { notificationPolicy: setupPolicy.notificationPolicy } : {}),
    ...(setupPolicy.smokePreference !== undefined ? { smokePreference: setupPolicy.smokePreference } : {}),
    sandboxRootCount: setupPolicy.sandboxRoots?.length ?? 0,
    verification: setupPolicy.verification ?? []
  };
  const components: ChatM1Readiness["components"] = {
    setup: setupComponent,
    memory: {
      learningEnabled: input.learningEnabled,
      transparencyCommands: ["/memory --json", "/learned --json", "/audit <id> --json", "/rollback <id> --json"]
    },
    tools: {
      total: input.toolCount,
      mcp: input.mcpToolCount,
      configuredMcpServers: input.mcpConfigured,
      inspectCommands: ["/capabilities --json", "/tools --json", ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS]
    },
    realtime: {
      ...(setupPolicy.realtimePolicy !== undefined ? { policy: setupPolicy.realtimePolicy } : {}),
      ...(setupPolicy.notificationPolicy !== undefined ? { notificationPolicy: setupPolicy.notificationPolicy } : {}),
      ...(setupPolicy.smokePreference !== undefined ? { smokePreference: setupPolicy.smokePreference } : {}),
      command: "/realtime --json",
      liveProbeRequiresExplicitFlag: true,
      startsServer: false
    },
    team: {
      ...(setupPolicy.subagentPolicy !== undefined ? { subagentPolicy: setupPolicy.subagentPolicy } : {}),
      backgroundTasks,
      commands: ["/agents --json", "/society --json", "/background researcher <task>", "/tasks --json", "/cancel-task <id> --json"]
    },
    safety: {
      preactionDeny: input.preactionDeny,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
  const checks: ChatM1ReadinessCheck[] = [
    {
      id: "setup",
      label: "Setup is configured and verifiable",
      required: true,
      status: setupComplete ? "ready" : "needs-action",
      command: "/setup next --json",
      evidence: setupComplete
        ? `project setup completed at ${setupCompletion.completedAt}`
        : input.setupConfigured
          ? "project setup config is incomplete; missing setup.completedAt"
          : "project chat config is not configured yet",
      next: setupComplete
        ? [CHAT_SETUP_CHECK_COMMAND, CHAT_SETUP_VERIFY_COMMAND, "/setup smoke --json"]
        : ["/setup next --json", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "/setup questions --json", CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard"]
    },
    {
      id: "command-orientation",
      label: "Commands are discoverable before use",
      required: true,
      status: "ready",
      command: "/help --cheatsheet",
      evidence: "command palette, quickstart, aliases, usage, and turn-effect metadata are registered",
      next: ["/help --cheatsheet", "/commands --json", "/help --effect model-turn"]
    },
    {
      id: "model-provider",
      label: "Model and provider choice is discoverable without secrets",
      required: true,
      status: "ready",
      command: "/models --json",
      evidence: `current=${input.model}; provider=${input.providerId}; backend catalog is command-only and no-secret`,
      next: ["/models --json", "/model --json", "/login --json"]
    },
    {
      id: "context",
      label: "Context and repo map are inspectable",
      required: true,
      status: input.pinnedContextCount > 0 ? "ready" : "needs-action",
      command: "/context --json",
      evidence: input.pinnedContextCount > 0
        ? `${input.pinnedContextCount} pinned context item(s)`
        : "no pinned context yet",
      next: input.pinnedContextCount > 0
        ? ["/context --json", "/map --json"]
        : ["/context next --json", "/map --json", "/add <path>", "/read-only <path>", "/workflow context-diff --json"]
    },
    {
      id: "workflow",
      label: "First coding task has a deterministic recipe",
      required: true,
      status: "ready",
      command: "/workflow context-diff --json",
      evidence: "context-to-diff guide is command-only and registered",
      next: ["/workflow context-diff --json", "/code <task>", "/test [command]", "/diff --json"]
    },
    {
      id: "tools-capabilities",
      label: "Tools, MCP, apps, plugins, skills, hooks, and IDE are inspectable",
      required: true,
      status: input.toolCount > 0 ? "ready" : "needs-action",
      command: "/capabilities --json",
      evidence: `${input.toolCount} tool(s), ${input.mcpToolCount} MCP tool(s), ${input.mcpConfigured} configured MCP server(s)`,
      next: ["/capabilities --json", "/tools --json", ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS]
    },
    {
      id: "memory-learning",
      label: "Memory and learning are inspectable",
      required: true,
      status: "ready",
      command: "/memory --json",
      evidence: `learning=${input.learningEnabled ? "on" : "off"}; transparency commands are registered`,
      next: ["/memory --json", "/learned --json", "/audit <id> --json"]
    },
    {
      id: "realtime",
      label: "Realtime and notifications are inspectable",
      required: true,
      status: "ready",
      command: "/realtime --json",
      evidence: [
        `policy=${setupPolicy.realtimePolicy ?? "not configured"}`,
        `notifications=${setupPolicy.notificationPolicy ?? "not configured"}`,
        `smoke=${setupPolicy.smokePreference ?? "not configured"}`
      ].join(", "),
      next: ["/realtime --json", "/framework --json", "/realtime notifications --once --json"]
    },
	    {
	      id: "health",
	      label: "Health, permissions, and reliability are visible",
	      required: true,
	      status: healthNeedsAction ? "needs-action" : "ready",
	      command: "/health --json",
	      evidence: [
	        `health=${input.healthStatus}`,
	        `learning=${input.learningEnabled ? "on" : "off"}`,
	        `preaction-deny=${input.preactionDeny ? "on" : "off"}`,
	        ...(backgroundTasksNeedAction ? [`background failed=${backgroundTasks.failed} stale=${backgroundTasks.stale}`] : [])
	      ].join(", "),
	      next: healthNeedsAction
	        ? dedupe([
	            ...(backgroundTasksNeedAction ? ["/tasks --json"] : []),
	            "/doctor --json",
	            "/sandbox --json",
	            "/permissions --json",
	            ...(input.healthStatus === "blocked" ? ["/debug --json"] : [])
	          ])
	        : ["/health --json", "/doctor --json", "/sandbox --json", "/permissions --json"]
	    },
	    {
	      id: "team",
	      label: "Safe team lanes are available",
	      required: false,
	      status: backgroundTasksNeedAction ? "needs-action" : "available",
	      command: "/agents --json",
	      evidence: `${input.backgroundTasks.running} running, ${input.backgroundTasks.done} done, ${input.backgroundTasks.failed} failed, ${input.backgroundTasks.stale} stale, ${backgroundTasks.cancelled} cancelled background task(s)`,
	      next: backgroundTasksNeedAction
	        ? ["/tasks --json", "/task <id> --json", "/cancel-task <id>", "/resume-task <id>"]
	        : ["/agents --json", "/background researcher <task>", "/tasks --json", "/cancel-task <id>", "/merge-task <id>"]
	    },
    {
      id: "handoff",
      label: "Session can be handed to another engineer",
      required: true,
      status: handoffReady ? "ready" : "needs-action",
      command: "/handoff --json",
      evidence: handoffReady
        ? handoffEvidence.evidence
        : "no completed work in this transcript yet",
      next: handoffReady
        ? ["/handoff next --json", "/copy-context --json", "/handoff --json", "/sessions --json"]
        : ["/handoff next --json", "/workflow context-diff --json", "/code <task>", "/handoff --json"]
    }
  ];
  const routeCoverage = buildM1RouteCoverage(input, setupPolicy, setupCompletion, checks);
  const slashCommandCoverage = buildM1SlashCommandCoverage(routeCoverage.releaseManifest);
  const acceptanceStep = (
    input: Omit<ChatM1AcceptanceRunStep, "preflightStatus" | "commandPolicy" | "next">
  ): ChatM1AcceptanceRunStep => {
    const referencedChecks = input.checkRefs
      .map((id) => checks.find((check) => check.id === id))
      .filter((check): check is ChatM1ReadinessCheck => check !== undefined);
    const needsActionChecks = referencedChecks.filter((check) => check.status === "needs-action");
    const preflightStatus: ChatM1AcceptanceRunStepPreflightStatus = needsActionChecks.length > 0
      ? "needs-action"
      : referencedChecks.length > 0 && referencedChecks.every((check) => check.status === "available")
        ? "available"
        : "ready";
    return {
      ...input,
      preflightStatus,
      commandPolicy: buildChatRouteCommandPolicy(input.commands),
      next: preflightStatus === "needs-action"
        ? dedupe(needsActionChecks.flatMap((check) => check.next.slice(0, 2)))
        : input.commands
    };
  };
  const acceptanceRunSteps: readonly ChatM1AcceptanceRunStep[] = [
    acceptanceStep({
      id: "setup-dry-run-apply",
      label: "Preview setup with an answer file, then apply with explicit confirmation",
      required: true,
      status: "not-run",
      checkRefs: ["setup"],
      commands: [
        CHAT_SETUP_STATUS_COMMAND,
        CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
        "/setup plan --answers <answers.json> --json",
        "/setup apply --answers <answers.json> --yes --json",
        CHAT_SETUP_CHECK_COMMAND,
        CHAT_SETUP_VERIFY_COMMAND,
        "/setup smoke --json"
      ],
      verification: M1_ACCEPTANCE_READINESS_VERIFICATION["setup-dry-run-apply"],
      proves: "setup has a reviewed non-secret dry-run/apply path"
    }),
    acceptanceStep({
      id: "start-orient",
      label: "Start chat and inspect command/readiness orientation",
      required: true,
      status: "not-run",
      checkRefs: ["command-orientation", "model-provider"],
      commands: [
        "omega chat",
        "/help --cheatsheet",
        "/models --json",
        "/readiness --json",
        "/now --json",
        "/activity --json",
        "/queue --json",
        "/actions --json",
        "/terminal-setup --json"
      ],
      verification: M1_ACCEPTANCE_READINESS_VERIFICATION["start-orient"],
      proves: "a fresh operator can find the safe terminal workflow"
    }),
    acceptanceStep({
      id: "inspect-organs",
      label: "Inspect setup, model, safety, capabilities, memory, realtime, health, context, and workflow receipts",
      required: true,
      status: "not-run",
      checkRefs: ["setup", "model-provider", "tools-capabilities", "memory-learning", "realtime", "health", "context", "workflow"],
      commands: [
        CHAT_SETUP_STATUS_COMMAND,
        "/setup next --json",
        "/setup bootstrap --json",
        CHAT_SETUP_CHECK_COMMAND,
        CHAT_SETUP_VERIFY_COMMAND,
        "/models --json",
        "/sandbox --json",
        "/permissions --json",
        "/permissions queue --json",
        "/permissions grants --json",
        "/capabilities --json",
        "/tools --json",
        ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
        "/memory --json",
        "/memory search chat --json",
        "/memory conflicts --json",
        "/memory conflict policy --json",
        "/realtime --json",
        "/realtime list --json",
        "/health --json",
        "/context --json",
        "/context next --json",
        "/pr-comments --json",
        "/workflow context-diff --json"
      ],
      verification: M1_ACCEPTANCE_READINESS_VERIFICATION["inspect-organs"],
      proves: "major framework organs are visible from chat without scattered docs"
    }),
    acceptanceStep({
      id: "first-coding-task",
      label: "Add context, inspect the repo map, and run a governed test",
      required: true,
      status: "not-run",
      checkRefs: ["context", "workflow"],
      commands: ["/context next --json", "/add <file>", "/read-only <dir>", "/map --json", "/test [command]"],
      verification: M1_ACCEPTANCE_READINESS_VERIFICATION["first-coding-task"],
      proves: "a normal coding task can stay inside chat"
    }),
    acceptanceStep({
      id: "safe-team-lane",
      label: "Delegate bounded side work and merge only through the governed main lane",
      required: true,
      status: "not-run",
      checkRefs: ["team"],
      commands: [
        "/agents --json",
        "/society --json",
        ...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
        "/background researcher <task>",
        "/tasks --json",
        "/task <id> --json",
        "/cancel-task <id> --json",
        "/merge-task <id>"
      ],
      verification: M1_ACCEPTANCE_READINESS_VERIFICATION["safe-team-lane"],
      proves: "team lanes are inspectable artifacts, not hidden autonomy"
    }),
    acceptanceStep({
      id: "handoff",
      label: "Produce a durable engineer handoff",
      required: true,
      status: "not-run",
      checkRefs: ["handoff"],
      commands: ["/handoff next --json", "/recap --json", "/summary --json", "/copy-context --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/handoff --json", "/sessions --json"],
      verification: M1_ACCEPTANCE_READINESS_VERIFICATION.handoff,
      proves: "another engineer can continue from durable receipts"
    })
  ];
  const acceptanceNeedsAction = acceptanceRunSteps.filter((step) => step.preflightStatus === "needs-action");
  const setupNeedsAction = checks.some((check) => check.id === "setup" && check.status === "needs-action");
  const acceptanceRunPreflightNext = acceptanceNeedsAction.length > 0
    ? dedupe([
        ...(setupNeedsAction ? [CHAT_SETUP_STATUS_COMMAND] : []),
        ...acceptanceNeedsAction.flatMap((step) => step.next)
      ]).slice(0, 6)
    : acceptanceRunSteps[0]?.commands ?? ["/handoff --json"];
  const acceptanceRunPreflight: ChatM1AcceptanceRunPreflight = {
    status: acceptanceNeedsAction.length > 0 ? "needs-action" : "ready",
    ready: acceptanceRunSteps.filter((step) => step.preflightStatus === "ready").length,
    needsAction: acceptanceNeedsAction.length,
    available: acceptanceRunSteps.filter((step) => step.preflightStatus === "available").length,
    total: acceptanceRunSteps.length,
    next: acceptanceRunPreflightNext
  };
  const acceptanceRunCommandQueue = buildAcceptanceRunCommandQueue(
    acceptanceNeedsAction,
    acceptanceRunPreflight,
    acceptanceRunSteps
  );
  const acceptanceRun: ChatM1AcceptanceRun = {
    protocol: "omega-chat-m1-acceptance-run/v0",
    receiptOnly: true,
    modelTurn: false,
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    preflight: acceptanceRunPreflight,
    commandQueue: acceptanceRunCommandQueue,
    placeholders: M1_ACCEPTANCE_PLACEHOLDERS,
    completionCommand: "/handoff --json",
    steps: acceptanceRunSteps
  };
  const required = checks.filter((check) => check.required);
  const requiredReady = required.filter((check) => check.status === "ready").length;
  const next = checks
    .filter((check) => check.required && check.status !== "ready")
    .flatMap((check) => check.next.slice(0, 2));
  const readinessNext = next.length > 0 ? dedupe(next) : ["/handoff --json"];
  const requiredRemaining = required.length - requiredReady;
  const acceptanceReadyOrAvailable = acceptanceRunPreflight.ready + acceptanceRunPreflight.available;
  const completion: ChatM1ReadinessCompletion = {
    protocol: "omega-chat-m1-completion/v0",
    requiredChecks: {
      ready: requiredReady,
      total: required.length,
      remaining: requiredRemaining,
      percent: percent(requiredReady, required.length)
    },
    acceptance: {
      ready: acceptanceRunPreflight.ready,
      available: acceptanceRunPreflight.available,
      readyOrAvailable: acceptanceReadyOrAvailable,
      needsAction: acceptanceRunPreflight.needsAction,
      total: acceptanceRunPreflight.total,
      remaining: acceptanceRunPreflight.total - acceptanceReadyOrAvailable,
      percent: percent(acceptanceReadyOrAvailable, acceptanceRunPreflight.total)
    },
    blockers: {
      checks: required.filter((check) => check.status !== "ready").map((check) => check.id),
      acceptanceSteps: acceptanceNeedsAction.map((step) => step.id)
    },
    next: readinessNext.slice(0, 6),
    summary: requiredRemaining === 0
      ? "M-1 required checks are ready; run the acceptance command queue to prove the milestone."
      : `${requiredRemaining} required check${requiredRemaining === 1 ? "" : "s"} left before M-1 acceptance.`
  };
  return {
    protocol: "omega-chat-m1-readiness/v0",
    milestone: "M-1 usable terminal chat layer",
    ok: requiredReady === required.length,
    modelTurn: false,
    project: input.projectId,
    workspace: input.workspaceRoot,
    session: input.sessionId,
    model: {
      name: input.model,
      provider: input.providerId
    },
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    requiredReady,
    requiredTotal: required.length,
    components,
    checks,
    acceptanceRun,
    completion,
    routeCoverage,
    slashCommandCoverage,
    next: readinessNext
  };
}

function handoffEvidenceSummary(input: ChatM1ReadinessBuildInput): { readonly ready: boolean; readonly evidence: string } {
  const parts = [
    `${input.userTurns} user turn(s)`,
    `${input.historyMessages} message(s)`,
    `${input.pinnedContextCount} pinned context item(s)`,
    `${input.backgroundTasks.done} completed background task(s)`
  ];
  return {
    ready: input.userTurns > 0 || input.historyMessages > 0 || input.pinnedContextCount > 0 || input.backgroundTasks.done > 0,
    evidence: parts.join(", ")
  };
}

export function formatM1Readiness(readiness: ChatM1Readiness, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ readiness })}\n`;
  }
  return [
    "",
    "  readiness: M-1 usable terminal chat layer",
    `    status         ${readiness.ok ? "ready" : "needs action"} (${readiness.requiredReady}/${readiness.requiredTotal} required)`,
    `    completion     ${readiness.completion.requiredChecks.percent}% checks · ${readiness.completion.requiredChecks.remaining} left · acceptance ${readiness.completion.acceptance.readyOrAvailable}/${readiness.completion.acceptance.total} ready/available · blockers ${readiness.completion.blockers.checks.length > 0 ? readiness.completion.blockers.checks.join(", ") : "none"}`,
    `    session        ${readiness.session}`,
    `    model/provider ${readiness.model.name} / ${readiness.model.provider}`,
    "    safety         no writes | no server start | no secret reads | no live network | no model turn",
    `    components     setup ${readiness.components.setup.configured ? "configured" : "not configured"} · memory learning ${readiness.components.memory.learningEnabled ? "on" : "off"} · tools ${readiness.components.tools.total}/${readiness.components.tools.mcp} mcp · realtime ${readiness.components.realtime.policy ?? "not configured"} · team ${readiness.components.team.backgroundTasks.running} running/${readiness.components.team.backgroundTasks.done} done`,
    `    routes         ${readiness.routeCoverage.coverage.wired}/${readiness.routeCoverage.coverage.total} wired · ${readiness.routeCoverage.coverage.ready} ready · ${readiness.routeCoverage.coverage.available} available · ${readiness.routeCoverage.coverage.needsAction} needs action · /framework --json`,
    `    slash cmds     ${readiness.slashCommandCoverage.status} · registered ${readiness.slashCommandCoverage.commandRegistration.registered}/${readiness.slashCommandCoverage.commandRegistration.expected} · focused tests ${readiness.slashCommandCoverage.focusedTests.readyComponents}/${readiness.slashCommandCoverage.focusedTests.totalComponents} components · receipts ${readiness.slashCommandCoverage.modelBackedReceiptValidation.status} ${readiness.slashCommandCoverage.modelBackedReceiptValidation.commands}/${readiness.slashCommandCoverage.modelBackedReceiptValidation.scenarios} · next ${readiness.slashCommandCoverage.next.join(" -> ")}`,
    "    checks:",
    ...readiness.checks.map((check) => {
      const marker = check.status === "ready" ? "ok" : check.status === "available" ? "available" : "next";
      return `      ${marker.padEnd(9)} ${check.id.padEnd(19)} ${check.command} - ${check.evidence}`;
    }),
    "    acceptance:",
    (() => {
      const preflight = readiness.acceptanceRun.preflight;
      const marker = preflight.status === "ready" ? "ready" : "next";
      return `      ${marker.padEnd(9)} ${"summary".padEnd(22)} ${preflight.ready}/${preflight.total} ready · ${preflight.available} available · ${preflight.needsAction} needs action · ${preflight.next.join(" -> ")}`;
    })(),
    `      ${"queue".padEnd(9)} ${readiness.acceptanceRun.commandQueue.mode.padEnd(22)} ${readiness.acceptanceRun.commandQueue.commands.join(" -> ")}`,
    `      ${"fill".padEnd(9)} ${"placeholders".padEnd(22)} ${readiness.acceptanceRun.placeholders.map((placeholder) => placeholder.token).join(" | ")}`,
    ...readiness.acceptanceRun.steps.map((step) => {
      const marker = step.preflightStatus === "ready" ? "ready" : step.preflightStatus === "available" ? "available" : "next";
      return [
        `      ${marker.padEnd(9)} ${step.id.padEnd(22)} ${step.next.join(" -> ")}`,
        `      ${"verify".padEnd(9)} ${" ".repeat(22)} ${step.verification.evidenceCommands.join(" -> ")}`
      ].join("\n");
    }),
    `    next           ${readiness.next.join(" -> ")}`,
    ""
  ].join("\n");
}

/**
 * The default human `/components` answer: a few lines a person can read. The full maintainer receipt
 * (every route, boundary, area, and group — about 240 lines) printed into the transcript on every
 * bare `/components`; it now sits behind `--verbose`, and `--json` still carries all of it.
 */
export function formatM1RouteCoverageSummary(routeCoverage: ChatM1ReadinessRouteCoverage): string {
  const labelsWith = (status: string): readonly string[] =>
    routeCoverage.groups.filter((group) => group.status === status).map((group) => group.label);
  const ready = labelsWith("ready");
  const available = labelsWith("available");
  const needsAction = routeCoverage.groups
    .filter((group) => group.status !== "ready" && group.status !== "available")
    .map((group) => group.label);
  return [
    "",
    `  component routes: ${routeCoverage.wiring.wired}/${routeCoverage.wiring.total} wired · ${routeCoverage.coverage.ready} ready · ${routeCoverage.coverage.available} available · ${routeCoverage.coverage.needsAction} need action`,
    `    summary    ${routeCoverage.operatorSummary.headline}`,
    ...(ready.length > 0 ? [`    ready      ${ready.join(", ")}`] : []),
    ...(available.length > 0 ? [`    available  ${available.join(", ")}`] : []),
    ...(needsAction.length > 0 ? [`    needs work ${needsAction.join(", ")}`] : []),
    `    next       ${routeCoverage.operatorSummary.displayNextCommand}`,
    "    safety     audit only — runs nothing, writes nothing, no network, no model turn",
    "    detail     /components --verbose shows every route · /components --json is the machine receipt",
    ""
  ].join("\n");
}

export function formatM1RouteCoverage(routeCoverage: ChatM1ReadinessRouteCoverage, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ componentRoutes: routeCoverage })}\n`;
  }
  const userWiring = routeCoverage.releaseManifest.userWiringAudit;
  const userWiringRows = userWiring.visibleRoutes.map((route) => [
    `      ${route.mode.padEnd(15)} ${route.id.padEnd(26)} ${route.provesWith} · ${route.userOutcome}`,
    `      ${"proof".padEnd(15)} ${" ".repeat(26)} ${route.commands.slice(0, 4).join(" -> ")}`
  ].join("\n"));
  const userWiringBoundaryRows = userWiring.backendBoundaries.map((boundary) => [
    `      ${boundary.mode.padEnd(15)} ${boundary.id.padEnd(26)} ${boundary.defaultSurface}; ${boundary.reason}`,
    `      ${"fallback".padEnd(15)} ${" ".repeat(26)} ${boundary.localFallback.join(" -> ")}`
  ].join("\n"));
  const localAreaRows = routeCoverage.releaseManifest.localWiringAudit.areas.map((area) => [
    `      ${area.status.padEnd(9)} ${area.id.padEnd(26)} ${area.commands.slice(0, 4).join(" -> ")}`,
    `      ${"helps".padEnd(9)} ${" ".repeat(26)} ${area.evidence}`
  ].join("\n"));
  const backendBoundaryRows = routeCoverage.releaseManifest.localWiringAudit.backendBoundaries.map((boundary) => [
    `      ${boundary.status.padEnd(12)} ${boundary.id.padEnd(28)} ${boundary.defaultSurface}; ${boundary.reason}`,
    `      ${"fallback".padEnd(12)} ${" ".repeat(28)} ${boundary.localFallback.join(" -> ")}`
  ].join("\n"));
  const rows = routeCoverage.groups.map((group) => {
    const marker = group.status === "ready" ? "ready" : group.status === "available" ? "available" : "next";
    const inspect = group.inspectionCommands.slice(0, 4).join(" -> ");
    const workflow = group.workflowCommands.slice(0, 3).join(" -> ");
    const audit = group.release.userValueAudit;
    return [
      `      ${marker.padEnd(9)} ${group.id.padEnd(22)} ${inspect}`,
      `      ${"work".padEnd(9)} ${" ".repeat(22)} ${workflow}`,
      `      ${"policy".padEnd(9)} ${" ".repeat(22)} ${formatChatRouteCommandPolicy(group.workflowCommandPolicy)}`,
      `      ${"helps".padEnd(9)} ${" ".repeat(22)} ${audit.helpsChatUserBy}`,
      `      ${"next".padEnd(9)} ${" ".repeat(22)} ${audit.nextCommand} · release: ${audit.releaseRelevance}`,
      `      ${"safe".padEnd(9)} ${" ".repeat(22)} no shell · no network · no writes · no server start · no model turn`
    ].join("\n");
  });
  return [
    "",
    "  component routes:",
    `    receipt        ${routeCoverage.protocol}`,
    `    status         ${routeCoverage.status}`,
    `    wiring         ${routeCoverage.wiringStatus} (${routeCoverage.wiring.wired}/${routeCoverage.wiring.total} wired, ${routeCoverage.wiring.missing} missing)`,
    `    session        ${routeCoverage.sessionStatus} (${routeCoverage.sessionReadiness.ready} ready, ${routeCoverage.sessionReadiness.available} available, ${routeCoverage.sessionReadiness.needsAction} needs action)`,
    `    coverage       ${routeCoverage.coverage.wired}/${routeCoverage.coverage.total} wired · ${routeCoverage.coverage.ready} ready · ${routeCoverage.coverage.available} available · ${routeCoverage.coverage.needsAction} needs action`,
    "    safety         audit only · no command execution · no writes · no server start · no secret reads · no live network · no model turn",
    "    operator:",
    `      summary       ${routeCoverage.operatorSummary.headline}`,
    `      next          ${routeCoverage.operatorSummary.displayNextCommand}`,
    `      path          ${routeCoverage.operatorSummary.displayPrimaryPath.join(" -> ")}`,
    `      local         ${routeCoverage.operatorSummary.localWiring.status} · ${routeCoverage.operatorSummary.localWiring.wired}/${routeCoverage.operatorSummary.localWiring.total} areas · ${routeCoverage.operatorSummary.localWiring.displayNextCommands.join(" | ")}`,
    `      audit         ${routeCoverage.operatorSummary.displayComponentAuditCommands.join(" -> ")}`,
    `      backend       ${routeCoverage.operatorSummary.backendBoundary.detail}`,
    `    workflow       ${formatWorkflowCockpitSummary(routeCoverage.workflow)}`,
    `    user value     ${routeCoverage.releaseManifest.userValueAudit.covered}/${routeCoverage.releaseManifest.userValueAudit.total} covered · checks ${routeCoverage.releaseManifest.userValueAudit.requiredChecks.join(", ")}`,
    `    end-to-end    ${routeCoverage.releaseManifest.endToEndWiringAudit.covered}/${routeCoverage.releaseManifest.endToEndWiringAudit.total} covered · checks ${routeCoverage.releaseManifest.endToEndWiringAudit.requiredChecks.join(", ")}`,
    `    local wiring  ${routeCoverage.releaseManifest.localWiringAudit.status} · ${routeCoverage.releaseManifest.localWiringAudit.wired}/${routeCoverage.releaseManifest.localWiringAudit.requiredAreas} local areas · backend boundaries hidden/manual/not-available`,
    `    user wiring   ${userWiring.status} · ${userWiring.counts.localDefault} local default · ${userWiring.counts.manualReceipt} manual receipts · ${userWiring.counts.guardedAction} guarded actions · ${userWiring.counts.hiddenBackend} hidden backend`,
    `    release order ${userWiring.releaseOrder.join(" -> ")}`,
    "    user wiring:",
    ...userWiringRows,
    "    hidden/backend:",
    ...userWiringBoundaryRows,
    "    local areas:",
    ...localAreaRows,
    "    backend boundaries:",
    ...backendBoundaryRows,
    "    groups:",
    ...rows,
    `    next           ${routeCoverage.next.map(displayChatCommandForHuman).join(" -> ")}`,
    ""
  ].join("\n");
}

export function formatM1Release(
  readiness: ChatM1Readiness,
  json: boolean,
  artifact?: ChatM1ReleaseRunArtifactInspectionReceipt
): string {
  const receipt = buildM1ReleaseReceipt(readiness, artifact);
  if (json) {
    return `${JSON.stringify({ release: receipt })}\n`;
  }
  const checkBlockers = receipt.blockers.checks.length > 0 ? receipt.blockers.checks.join(", ") : "none";
  const acceptanceBlockers = receipt.blockers.acceptanceSteps.length > 0 ? receipt.blockers.acceptanceSteps.join(", ") : "none";
  return [
    "",
    "  M-1 release:",
    `    receipt        ${receipt.protocol}`,
    `    release        ${receipt.releaseLabel} · ${receipt.phase} v${receipt.version} · ${receipt.status}`,
    `    version scope  ${receipt.versionIdentity.scope} · packages synced=${receipt.versionIdentity.packageVersionsSynced} · marker=${receipt.versionIdentity.packageVersionMarker}`,
    `    components     ${receipt.components.coverage.versioned}/${receipt.components.coverage.total} versioned · ${receipt.components.coverage.ready} ready · ${receipt.components.coverage.available} available · ${receipt.components.coverage.needsAction} needs action`,
    `    bridge         ${receipt.bridgeCoverage.status} · ${receipt.bridgeCoverage.present}/${receipt.bridgeCoverage.expected} present · ${receipt.bridgeCoverage.missing} missing`,
    `    slash cmds     ${receipt.slashCommandCoverage.status} · registered ${receipt.slashCommandCoverage.commandRegistration.registered}/${receipt.slashCommandCoverage.commandRegistration.expected} · focused tests ${receipt.slashCommandCoverage.focusedTests.readyComponents}/${receipt.slashCommandCoverage.focusedTests.totalComponents} components · receipts ${receipt.slashCommandCoverage.modelBackedReceiptValidation.status} ${receipt.slashCommandCoverage.modelBackedReceiptValidation.commands}/${receipt.slashCommandCoverage.modelBackedReceiptValidation.scenarios}`,
    `    matrix         ${receipt.featureProofMatrix.status} · ${receipt.featureProofMatrix.totals.ready}/${receipt.featureProofMatrix.totals.components} ready · ${receipt.featureProofMatrix.totals.available} available · ${receipt.featureProofMatrix.totals.needsAction} needs action · /release matrix --json`,
    `    deployment     ${formatOmegaChatDeploymentReadinessLine(receipt.deploymentReadiness)}`,
    `    checks         ${receipt.requiredChecks.ready}/${receipt.requiredChecks.total} ready (${receipt.requiredChecks.percent}%) · ${receipt.requiredChecks.remaining} left`,
    `    acceptance     ${receipt.acceptance.readyOrAvailable}/${receipt.acceptance.total} ready/available (${receipt.acceptance.percent}%) · ${receipt.acceptance.remaining} left`,
    `    acceptance run ${receipt.acceptanceExecution.status} · ${receipt.acceptanceExecution.proofMode} · preflight=${receipt.acceptanceExecution.preflightStatus}`,
    `    gates          readiness=${receipt.gates.readiness.status} · components=${receipt.gates.components.status} · acceptance=${receipt.gates.acceptance.status}`,
    `    candidate      ${receipt.releaseCandidate.status} · proof=${receipt.releaseCandidate.proofGate.status} · artifact=${receipt.releaseCandidate.artifactStatus} · missing=${formatReleaseCandidateMissingEvidence(receipt.releaseCandidate)}`,
    `    blockers       checks=${checkBlockers} · acceptance=${acceptanceBlockers}`,
    `    queue          ${receipt.commandQueue.mode} · ${receipt.commandQueue.commands.join(" -> ")}`,
    `    verification   ${receipt.verification.evidenceCommands.length} evidence command(s) · ${receipt.verification.passCriteria.length} pass criteria · ${receipt.verification.verificationCatalog}`,
    `    package        release.handoffPackage ${receipt.handoffPackage.status} · ${receipt.handoffPackage.packageCommands.join(" -> ")}`,
    `    source         ${receipt.sourceCommands.join(" -> ")}`,
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        audit only · no command execution · no writes · no server start · no secret reads · no live network · no model turn",
    ""
  ].join("\n");
}

export function formatM1ReleaseFeatureProofMatrix(
  receipt: ChatM1ReleaseFeatureProofMatrixReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ releaseFeatureMatrix: receipt })}\n`;
  }
  return [
    "",
    "  M-1 feature proof matrix:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status} · ${receipt.summary}`,
    `    components     ${receipt.totals.ready}/${receipt.totals.components} ready · ${receipt.totals.available} available · ${receipt.totals.needsAction} needs action`,
    `    slash cmds     registered ${receipt.totals.slashRegistered}/${receipt.totals.slashExpected} · missing ${receipt.totals.slashMissing}`,
    `    tests          ${receipt.totals.focusedTestFiles} focused test file(s) across ${receipt.slashCommandCoverage.focusedTests.totalComponents} component(s)`,
    "    rows:",
    ...receipt.rows.map((row) => [
      `      ${row.status.padEnd(12)} ${row.id.padEnd(24)} ${row.commandCoverage.registered}/${row.commandCoverage.expected} slash · tests ${row.focusedTests.testFiles.length} · next ${row.next[0] ?? "/components --json"}`,
      `      ${"helps".padEnd(12)} ${" ".repeat(24)} ${row.userValue.helpsChatUserBy}`
    ].join("\n")),
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        receipt only · no command execution · no writes · no server start · no secret reads · no live network · no model turn",
    ""
  ].join("\n");
}

function formatReleaseCandidateMissingEvidence(candidate: ChatM1ReleaseCandidateReceipt): string {
  const missing = [
    ...candidate.missingProtocols,
    ...candidate.missingNestedProtocols.map((protocol) => `nested:${protocol}`),
    ...candidate.missingRecordKeys.map((key) => `key:${key}`)
  ];
  return missing.length > 0 ? missing.join(",") : "none";
}

export function formatM1ReleaseRun(receipt: ChatM1ReleaseRunReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ releaseRun: receipt })}\n`;
  }
  const skipped = receipt.skippedCommands.length > 0
    ? receipt.skippedCommands.map((plan) => `${plan.command} (${plan.reason})`).join(" -> ")
    : "none";
  const safety = receipt.safety.runsCommands
    ? `captured command-only dispatch · no shell · ${receipt.safety.writes ? "workspace artifact write" : "no writes"} · no server start · no secret reads · no live network · no model turn`
    : `dry run only · no command execution · ${receipt.safety.writes ? "workspace artifact write" : "no writes"} · no server start · no secret reads · no live network · no model turn`;
  const persistence = receipt.persistence?.status === "persisted"
    ? `    artifact       ${receipt.persistence.artifact.path} · ${receipt.persistence.artifact.sha256}`
    : receipt.persistence?.status === "failed"
      ? `    artifact       failed · ${receipt.persistence.path} · ${receipt.persistence.error}`
      : undefined;
  return [
    "",
    "  M-1 release run:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status} · ${receipt.proofMode} · ${receipt.executionStatus}`,
    `    preflight      ${receipt.preflightStatus} · queue=${receipt.commandQueue.mode}`,
    `    eligible       ${receipt.counts.eligibleCommands}/${receipt.counts.totalCommands} command(s)`,
    `    skipped        ${receipt.counts.skippedCommands}/${receipt.counts.totalCommands} command(s) · ${skipped}`,
    `    executed       ${receipt.counts.executedCommands}`,
    ...(persistence !== undefined ? [persistence] : []),
    `    next           ${receipt.next.join(" -> ")}`,
    `    safety        ${safety}`,
    ""
  ].join("\n");
}

export function formatM1ReleaseRunArtifactInspection(
  receipt: ChatM1ReleaseRunArtifactInspectionReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ releaseRunArtifact: receipt })}\n`;
  }
  const artifactDigest = receipt.artifact.sha256 !== undefined
    ? ` · ${receipt.artifact.sha256}`
    : "";
  const artifactSize = receipt.artifact.bytes !== undefined
    ? ` · ${receipt.artifact.bytes} bytes`
    : "";
  if (receipt.status !== "found" || receipt.releaseRun === undefined) {
    return [
      "",
      "  M-1 release evidence:",
      `    receipt        ${receipt.protocol}`,
      `    status         ${receipt.status}`,
      `    artifact       ${receipt.artifact.path}${artifactDigest}${artifactSize}`,
      ...(receipt.error !== undefined ? [`    error          ${receipt.error}`] : []),
      `    next           ${receipt.next.join(" -> ")}`,
      "    safety        read only · no writes · no server start · no secret reads · no live network · no model turn · output content omitted",
      ""
    ].join("\n");
  }
  const protocols = receipt.releaseRun.evidence.protocols.length > 0
    ? receipt.releaseRun.evidence.protocols.join(", ")
    : "none";
  const recordKeys = receipt.releaseRun.evidence.recordKeys.length > 0
    ? receipt.releaseRun.evidence.recordKeys.join(", ")
    : "none";
  return [
    "",
    "  M-1 release evidence:",
    `    receipt        ${receipt.protocol}`,
    `    status         found · ${receipt.releaseRun.status} · ${receipt.releaseRun.proofMode} · ${receipt.releaseRun.executionStatus}`,
    `    preflight      ${receipt.releaseRun.preflightStatus} · queue=${receipt.releaseRun.commandQueue.mode}`,
    `    artifact       ${receipt.artifact.path}${artifactDigest}${artifactSize}`,
    `    receipt sha    ${receipt.artifact.receiptSha256 ?? "unknown"}`,
    `    counts         ${receipt.releaseRun.counts.executedCommands}/${receipt.releaseRun.counts.eligibleCommands} executed · ${receipt.releaseRun.counts.skippedCommands} skipped · ${receipt.releaseRun.counts.totalCommands} total`,
    `    evidence       ${receipt.releaseRun.evidence.childReceiptCount} receipt(s) · ${receipt.releaseRun.evidence.childRecordCount} record(s) · ${receipt.releaseRun.evidence.handledCommandCount} handled · output=${receipt.releaseRun.evidence.outputDigest}`,
    `    protocols      ${protocols}`,
    `    record keys    ${recordKeys}`,
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        read only · no writes · no server start · no secret reads · no live network · no model turn · output content omitted",
    ""
  ].join("\n");
}

export function formatM1ReleasePackage(receipt: ChatM1ReleasePackageReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ releasePackage: receipt })}\n`;
  }
  const artifactEvidence = receipt.releaseRunArtifact.childReceiptCount !== undefined
    ? `${receipt.releaseRunArtifact.childReceiptCount} receipt(s) · ${receipt.releaseRunArtifact.handledCommandCount ?? 0} handled · ${receipt.releaseRunArtifact.manualCommandCount ?? 0} manual/skipped`
    : "not captured";
  const artifactDigest = receipt.releaseRunArtifact.outputDigest !== undefined
    ? ` · output=${receipt.releaseRunArtifact.outputDigest}`
    : "";
  const artifactError = receipt.releaseRunArtifact.error !== undefined
    ? [`    error          ${receipt.releaseRunArtifact.error}`]
    : [];
  const manualKinds = receipt.manualWork.skippedByKind.length > 0
    ? receipt.manualWork.skippedByKind.map((entry) => `${entry.kind}:${entry.count}`).join(", ")
    : "none";
  return [
    "",
    "  M-1 release package:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status} · release=${receipt.release.status} · artifact=${receipt.releaseRunArtifact.status}`,
    `    release        ${receipt.releaseLabel} · ${receipt.releaseVersionId}`,
    `    gates          readiness=${receipt.release.gates.readiness.status} · components=${receipt.release.gates.components.status} · acceptance=${receipt.release.gates.acceptance.status}`,
    `    bridge         ${receipt.release.bridgeCoverage.status} · ${receipt.release.bridgeCoverage.present}/${receipt.release.bridgeCoverage.expected} present · ${receipt.release.bridgeCoverage.missing} missing`,
    `    artifact       ${receipt.releaseRunArtifact.path}`,
    `    evidence       ${artifactEvidence}${artifactDigest}`,
    `    manual         ${receipt.manualWork.count} classified · ${manualKinds}`,
    ...artifactError,
    `    sequence       ${receipt.finalSequence.commands.join(" -> ")}`,
    `    package        ${receipt.packageCommands.join(" -> ")}`,
    `    proof          ${receipt.proofCommands.join(" -> ")}`,
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        read only · no command execution · no writes · no server start · no secret reads · no live network · no model turn · output content omitted",
    ""
  ].join("\n");
}

export function formatM1ReleasePackageProof(receipt: ChatM1ReleasePackageProofReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ releasePackageProof: receipt })}\n`;
  }
  const manualKinds = receipt.manualWork.skippedByKind.length > 0
    ? receipt.manualWork.skippedByKind.map((entry) => `${entry.kind}:${entry.count}`).join(", ")
    : "none";
  const artifact = receipt.persistence?.status === "persisted"
    ? `    artifact       ${receipt.persistence.artifact.path} · ${receipt.persistence.artifact.sha256}`
    : receipt.persistence?.status === "failed"
      ? `    artifact       failed · ${receipt.persistence.path} · ${receipt.persistence.error}`
      : undefined;
  return [
    "",
    "  M-1 release package proof:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status} · ${receipt.proofMode} · package=${receipt.releasePackageStatus} · artifact=${receipt.releaseRunArtifactStatus}`,
    `    commands       ${receipt.commandQueue.commands.join(" -> ")}`,
    `    executed       ${receipt.counts.executedCommands}/${receipt.counts.totalCommands} · blocked=${receipt.counts.blockedCommands}`,
    `    evidence       ${receipt.evidence.childReceiptCount} receipt(s) · ${receipt.evidence.handledCommandCount} handled · output=${receipt.evidence.outputDigest}`,
    `    manual         ${receipt.manualWork.count} classified · ${manualKinds}`,
    ...(artifact !== undefined ? [artifact] : []),
    `    next           ${receipt.next.join(" -> ")}`,
    `    safety        ${receipt.safety.runsCommands ? "captured package commands" : "no command execution"} · ${receipt.safety.writes ? "workspace artifact write" : "no writes"} · clipboard=${receipt.safety.clipboardSideEffect ? "possible" : "none"} · no server start · no secret reads · no live network · no model turn · output content omitted`,
    ""
  ].join("\n");
}

export function formatM1ReleasePackageProofArtifactInspection(
  receipt: ChatM1ReleasePackageProofArtifactInspectionReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ releasePackageProofArtifact: receipt })}\n`;
  }
  const artifactDigest = receipt.artifact.sha256 !== undefined
    ? ` · ${receipt.artifact.sha256}`
    : "";
  const artifactSize = receipt.artifact.bytes !== undefined
    ? ` · ${receipt.artifact.bytes} bytes`
    : "";
  if (receipt.status !== "found" || receipt.packageProof === undefined) {
    return [
      "",
      "  M-1 release package proof evidence:",
      `    receipt        ${receipt.protocol}`,
      `    status         ${receipt.status}`,
      `    artifact       ${receipt.artifact.path}${artifactDigest}${artifactSize}`,
      ...(receipt.error !== undefined ? [`    error          ${receipt.error}`] : []),
      `    next           ${receipt.next.join(" -> ")}`,
      "    safety        read only · no writes · no server start · no secret reads · no live network · no model turn · output content omitted",
      ""
    ].join("\n");
  }
  const manualKinds = receipt.packageProof.manualWork?.skippedByKind.length
    ? receipt.packageProof.manualWork.skippedByKind.map((entry) => `${entry.kind}:${entry.count}`).join(", ")
    : "none";
  return [
    "",
    "  M-1 release package proof evidence:",
    `    receipt        ${receipt.protocol}`,
    `    status         found · ${receipt.packageProof.status} · ${receipt.packageProof.proofMode}`,
    `    artifact       ${receipt.artifact.path}${artifactDigest}${artifactSize}`,
    `    receipt sha    ${receipt.artifact.receiptSha256 ?? "unknown"}`,
    `    counts         ${receipt.packageProof.counts.executedCommands}/${receipt.packageProof.counts.totalCommands} executed · ${receipt.packageProof.counts.blockedCommands} blocked`,
    `    evidence       ${receipt.packageProof.evidence.childReceiptCount} receipt(s) · ${receipt.packageProof.evidence.handledCommandCount} handled · output=${receipt.packageProof.evidence.outputDigest}`,
    ...(receipt.packageProof.manualWork !== undefined
      ? [`    manual         ${receipt.packageProof.manualWork.count} classified · ${manualKinds} · source=${receipt.packageProof.manualWork.releaseRunArtifact.path}`]
      : []),
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        read only · no writes · no server start · no secret reads · no live network · no model turn · output content omitted",
    ""
  ].join("\n");
}

export function formatM1ReleaseNotes(receipt: ChatM1ReleaseNotesReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ releaseNotes: receipt })}\n`;
  }
  const proof = receipt.proof.executedCommands !== undefined && receipt.proof.eligibleCommands !== undefined
    ? `${receipt.proof.executedCommands}/${receipt.proof.eligibleCommands} eligible · ${receipt.proof.skippedCommands ?? 0} skipped`
    : receipt.proof.artifactStatus;
  const digest = receipt.proof.artifactSha256 !== undefined
    ? ` · artifact=${receipt.proof.artifactSha256}`
    : "";
  const packageProof = receipt.packageProof.executedCommands !== undefined && receipt.packageProof.totalCommands !== undefined
    ? `${receipt.packageProof.executedCommands}/${receipt.packageProof.totalCommands} executed · ${receipt.packageProof.blockedCommands ?? 0} blocked`
    : receipt.packageProof.artifactStatus;
  const packageProofDigest = receipt.packageProof.artifactSha256 !== undefined
    ? ` · artifact=${receipt.packageProof.artifactSha256}`
    : "";
  return [
    "",
    "  M-1 release notes:",
    `    receipt        ${receipt.protocol}`,
    `    release        ${receipt.releaseLabel} · ${receipt.releaseVersionId} · ${receipt.status}`,
    `    components     ${receipt.components.coverage.ready} ready · ${receipt.components.coverage.available} available · ${receipt.components.coverage.needsAction} needs action`,
    `    bridge         ${receipt.bridgeCoverage.status} · ${receipt.bridgeCoverage.present}/${receipt.bridgeCoverage.expected} present · ${receipt.bridgeCoverage.missing} missing`,
    `    proof          ${proof}${digest}`,
    `    package proof  ${packageProof}${packageProofDigest}`,
    `    package        ${receipt.package.finalSequence.commands.join(" -> ")}`,
    ...receipt.highlights.map((highlight) => `    note           ${highlight}`),
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        read only · no command execution · no writes · no server start · no secret reads · no live network · no model turn · output content omitted",
    ""
  ].join("\n");
}

export function formatM1ReleaseChecklist(receipt: ChatM1ReleaseChecklistReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ releaseChecklist: receipt })}\n`;
  }
  const releaseRun = receipt.releaseRun.executedCommands !== undefined && receipt.releaseRun.eligibleCommands !== undefined
    ? `${receipt.releaseRun.executedCommands}/${receipt.releaseRun.eligibleCommands} eligible · ${receipt.releaseRun.skippedCommands ?? 0} skipped`
    : receipt.releaseRun.artifactStatus;
  const packageProof = receipt.packageProof.executedCommands !== undefined && receipt.packageProof.totalCommands !== undefined
    ? `${receipt.packageProof.executedCommands}/${receipt.packageProof.totalCommands} executed · ${receipt.packageProof.blockedCommands ?? 0} blocked`
    : receipt.packageProof.artifactStatus;
  const pmStepRows = receipt.pmChecklist.steps.map((step) =>
    `      ${String(step.order).padEnd(2)} ${step.id.padEnd(18)} ${step.status.padEnd(8)} ${step.command}`
  );
  const stepRows = receipt.steps.map((step) => {
    const next = step.next.length > 0 ? ` · next ${step.next.join(" -> ")}` : "";
    return `      ${step.id.padEnd(18)} ${step.status.padEnd(8)} ${step.command}${next}`;
  });
  return [
    "",
    "  M-1 release checklist:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status}`,
    `    release        ${receipt.releaseLabel} · ${receipt.releaseVersionId} · ${receipt.release.status}`,
    `    gates          readiness=${receipt.release.gates.readiness.status} · components=${receipt.release.gates.components.status} · acceptance=${receipt.release.gates.acceptance.status}`,
    `    bridge         ${receipt.release.bridgeCoverage.status} · ${receipt.release.bridgeCoverage.present}/${receipt.release.bridgeCoverage.expected} present · ${receipt.release.bridgeCoverage.missing} missing`,
    `    candidate      ${receipt.release.candidateStatus} · proof=${receipt.release.proofGateStatus}`,
    `    run            ${releaseRun} · artifact=${receipt.releaseRun.artifactStatus}`,
    `    package        ${receipt.package.status} · manual=${receipt.package.manualWork.count}`,
    `    package proof  ${packageProof} · artifact=${receipt.packageProof.artifactStatus}`,
    `    deployment     ${formatOmegaChatDeploymentReadinessLine(receipt.deploymentReadiness)}`,
    `    PM checklist   ${receipt.pmChecklist.status} · ${receipt.pmChecklist.order.join(" -> ")}`,
    "    PM steps:",
    ...pmStepRows,
    "    steps:",
    ...stepRows,
    `    sequence       ${receipt.package.finalSequence.commands.join(" -> ")}`,
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        read only · no command execution · no writes · no server start · no secret reads · no live network · no model turn · output content omitted",
    ""
  ].join("\n");
}

function unavailableM1ReleaseRunArtifactInspection(): ChatM1ReleaseRunArtifactInspectionReceipt {
  return {
    protocol: "omega-chat-m1-release-run-artifact-inspection/v0",
    command: "/release evidence --json",
    aliases: ["/release artifact --json", "/release proof --json", "/release last-run --json"],
    sourceCommand: "/release run --json",
    status: "missing",
    artifact: {
      kind: "workspace-json-file",
      path: ".omega/chat-release-runs/m1-r0/<project>--<session>.json",
      absolutePath: ".omega/chat-release-runs/m1-r0/<project>--<session>.json"
    },
    contentIncluded: false,
    next: ["/release run --json"],
    safety: {
      readOnly: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

function unavailableM1ReleasePackageProofArtifactInspection(): ChatM1ReleasePackageProofArtifactInspectionReceipt {
  return {
    protocol: "omega-chat-m1-release-package-proof-artifact-inspection/v0",
    command: M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
    aliases: M1_RELEASE_PACKAGE_EVIDENCE_ALIASES,
    sourceCommand: M1_RELEASE_PACKAGE_PROOF_COMMAND,
    status: "missing",
    artifact: {
      kind: "workspace-json-file",
      path: ".omega/chat-release-package-proofs/m1-r0/<project>--<session>.json",
      absolutePath: ".omega/chat-release-package-proofs/m1-r0/<project>--<session>.json"
    },
    contentIncluded: false,
    next: [M1_RELEASE_PACKAGE_PROOF_COMMAND],
    safety: {
      readOnly: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

export function formatM1Progress(readiness: ChatM1Readiness, json: boolean): string {
  const receipt: ChatM1ProgressReceipt = {
    ...readiness.completion,
    command: "/progress --json",
    aliases: ["/left --json", "/remaining --json", "/todo --json", "/m1-progress --json"],
    sourceCommand: "/readiness --json",
    commandQueue: readiness.acceptanceRun.commandQueue,
    bridge: buildM1ReleaseRemediationBridge("/progress --json", readiness),
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
  if (json) {
    return `${JSON.stringify({ progress: receipt })}\n`;
  }
  const checkBlockers = receipt.blockers.checks.length > 0 ? receipt.blockers.checks.join(", ") : "none";
  const acceptanceBlockers = receipt.blockers.acceptanceSteps.length > 0 ? receipt.blockers.acceptanceSteps.join(", ") : "none";
  const queueCommandCount = receipt.commandQueue.commands.length;
  const queueCommandLabel = queueCommandCount === 1 ? "command" : "commands";
  const queueNext = receipt.commandQueue.commands[0] ?? "none";
  return [
    "",
    "  M-1 progress:",
    `    receipt        ${receipt.protocol}`,
    `    checks         ${receipt.requiredChecks.ready}/${receipt.requiredChecks.total} ready (${receipt.requiredChecks.percent}%) · ${receipt.requiredChecks.remaining} left`,
    `    acceptance     ${receipt.acceptance.readyOrAvailable}/${receipt.acceptance.total} ready/available (${receipt.acceptance.percent}%) · ${receipt.acceptance.remaining} left`,
    `    queue          ${receipt.commandQueue.mode} · ${queueCommandCount} ${queueCommandLabel} · next ${queueNext}`,
    `    bridge         ${receipt.bridge.protocol} · ${receipt.bridge.status} · ${receipt.bridge.commandPlans.length} plans`,
    `    blockers       checks=${checkBlockers} · acceptance=${acceptanceBlockers}`,
    `    next           ${receipt.next.join(" -> ")}`,
    `    source         ${receipt.sourceCommand}`,
    "    safety        writes=false secrets=false live=false model=false",
    ""
  ].join("\n");
}

export function formatTodos(readiness: ChatM1Readiness, json: boolean): string {
  const receipt = buildTodosReceipt(readiness);
  if (json) {
    return `${JSON.stringify({ todos: receipt })}\n`;
  }
  const itemRows = receipt.items.length > 0
    ? receipt.items.flatMap((item) => [
        `      ${item.id.padEnd(24)} ${item.kind.padEnd(16)} ${item.command}`,
        `      ${"status".padEnd(24)} ${item.status.padEnd(16)} ${item.title}`,
        `      ${"next".padEnd(24)} ${" ".repeat(16)} ${item.next.join(" -> ")}`
      ])
    : ["      none                     ready            no open M-1 todos"];
  return [
    "",
    "  M-1 todos:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status}`,
    `    summary        ${receipt.summary}`,
    `    open           ${receipt.counts.open}/${receipt.counts.total} · checks ${receipt.counts.requiredChecks} · acceptance ${receipt.counts.acceptanceSteps} · background ${receipt.counts.backgroundTasks}`,
    `    queue          ${receipt.commandQueue.mode} · ${receipt.commandQueue.commands[0] ?? "none"}`,
    "    items:",
    ...itemRows,
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        receipt=true runs=false writes=false secrets=false live=false model=false",
    ""
  ].join("\n");
}

export function formatM1Blockers(readiness: ChatM1Readiness, json: boolean): string {
  const receipt = buildM1BlockersReceipt(readiness);
  if (json) {
    return `${JSON.stringify({ blockers: receipt })}\n`;
  }
  const checkRows = receipt.checks.length > 0
    ? receipt.checks.flatMap((check) => [
        `      ${check.id.padEnd(18)} ${check.status.padEnd(12)} ${check.command}`,
        `      ${"next".padEnd(18)} ${" ".repeat(12)} ${check.next.join(" -> ")}`,
        `      ${"evidence".padEnd(18)} ${" ".repeat(12)} ${check.evidence}`
      ])
    : ["      none               ready        required checks are clear"];
  const acceptanceRows = receipt.acceptanceSteps.length > 0
    ? receipt.acceptanceSteps.flatMap((step) => [
        `      ${step.id.padEnd(22)} ${step.preflightStatus.padEnd(12)} ${step.next.join(" -> ")}`,
        `      ${"commands".padEnd(22)} ${" ".repeat(12)} ${step.commands.join(" -> ")}`,
        `      ${"policy".padEnd(22)} ${" ".repeat(12)} ${formatChatRouteCommandPolicy(step.commandPolicy)}`,
        `      ${"proves".padEnd(22)} ${" ".repeat(12)} ${step.proves}`
      ])
    : ["      none                   ready        acceptance runbook is unblocked"];
  const unblockRows = receipt.bridge.unblockPlan.groups
    .filter((group) => group.kind !== "command-queue" && group.status === "blocked")
    .flatMap((group) => [
      `      ${group.id.padEnd(22)} ${group.kind.padEnd(15)} ${group.nextCommand ?? "none"}`,
      `      ${"commands".padEnd(22)} ${" ".repeat(15)} ${group.commands.join(" -> ")}`
    ]);
  return [
    "",
    "  M-1 blockers:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status}`,
    `    summary        ${receipt.summary}`,
    `    checks         ${receipt.requiredChecks.remaining}/${receipt.requiredChecks.total} remaining`,
    `    acceptance     ${receipt.acceptance.remaining}/${receipt.acceptance.total} remaining`,
    "    required checks:",
    ...checkRows,
    "    acceptance steps:",
    ...acceptanceRows,
    `    queue          ${receipt.commandQueue.mode} · ${receipt.commandQueue.commands.join(" -> ")}`,
    `    bridge         ${receipt.bridge.protocol} · ${receipt.bridge.status} · ${receipt.bridge.commandPlans.length} plans`,
    "    unblock plan:",
    `      ${"next".padEnd(22)} ${" ".repeat(15)} ${receipt.bridge.unblockPlan.nextCommand ?? "none"}`,
    `      ${"verify".padEnd(22)} ${" ".repeat(15)} ${receipt.bridge.unblockPlan.verifyCommands.join(" -> ")}`,
    ...(unblockRows.length > 0 ? unblockRows : ["      none                   ready           no blocker remediation commands"]),
    `    source         ${receipt.sourceCommand}`,
    "    safety        writes=false secrets=false live=false model=false",
    ""
  ].join("\n");
}

function buildM1ReleaseReceipt(
  readiness: ChatM1Readiness,
  artifact: ChatM1ReleaseRunArtifactInspectionReceipt = unavailableM1ReleaseRunArtifactInspection()
): ChatM1ReleaseReceipt {
  const readinessGateReady = readiness.ok;
  const componentManifestGateReady = readiness.routeCoverage.releaseManifest.status === "ready";
  const bridgeCoverageGateReady = readiness.routeCoverage.bridgeCoverage.status === "complete" && readiness.routeCoverage.bridgeCoverage.missing === 0;
  const componentsGateReady = componentManifestGateReady && bridgeCoverageGateReady;
  const acceptanceGateReady = readiness.completion.acceptance.remaining === 0;
  const releaseReady = readinessGateReady && componentsGateReady && acceptanceGateReady;
  const verification = buildM1ReleaseVerification(readiness);
  const acceptanceExecution = buildM1ReleaseAcceptanceExecution(readiness, releaseReady);
  const releaseCandidate = buildM1ReleaseCandidateReceipt(readiness, releaseReady ? "ready" : "blocked", artifact);
  const featureProofMatrix = buildM1ReleaseFeatureProofMatrix(readiness);
  const deploymentReadiness = buildOmegaChatDeploymentReadiness({
    featureProofMatrix,
    slashCommandCoverage: readiness.slashCommandCoverage
  });
  const next = releaseReady
    ? releaseCandidate.status === "ready"
      ? ["/release package --json", M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND, ...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS]
      : ["/release run --json", "/release evidence --json", "/release package --json", M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND, ...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS]
    : dedupe([
        ...(!componentsGateReady ? ["/components --json", "/framework --json"] : []),
        "/blockers --json",
        "/progress --json",
        ...readiness.completion.next,
        ...readiness.acceptanceRun.commandQueue.commands.slice(0, 4)
      ]).slice(0, 8);
  return {
    protocol: "omega-chat-m1-release/v0",
    command: "/release --json",
    aliases: ["/ship --json", "/m1-release --json", "/release-status --json"],
    releaseLabel: CHAT_M1_COMPONENT_RELEASE_LABEL,
    releaseVersionId: CHAT_M1_COMPONENT_RELEASE_VERSION_ID,
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    versionIdentity: readiness.routeCoverage.releaseManifest.versionIdentity,
    status: releaseReady ? "ready" : "blocked",
    sourceCommands: ["/readiness --json", "/components --json", "/framework --json", "/progress --json", "/blockers --json"],
    readiness: {
      ok: readiness.ok,
      requiredReady: readiness.requiredReady,
      requiredTotal: readiness.requiredTotal,
      next: readiness.next
    },
    gates: {
      readiness: {
        status: readinessGateReady ? "ready" : "blocked",
        ok: readiness.ok,
        requiredReady: readiness.requiredReady,
        requiredTotal: readiness.requiredTotal,
        command: "/readiness --json"
      },
      components: {
        status: componentsGateReady ? "ready" : "blocked",
        manifestStatus: readiness.routeCoverage.releaseManifest.status,
        bridgeCoverageStatus: readiness.routeCoverage.bridgeCoverage.status,
        ready: readiness.routeCoverage.releaseManifest.coverage.ready,
        available: readiness.routeCoverage.releaseManifest.coverage.available,
        needsAction: readiness.routeCoverage.releaseManifest.coverage.needsAction,
        bridgeExpected: readiness.routeCoverage.bridgeCoverage.expected,
        bridgePresent: readiness.routeCoverage.bridgeCoverage.present,
        bridgeMissing: readiness.routeCoverage.bridgeCoverage.missing,
        command: "/components --json"
      },
      acceptance: {
        status: acceptanceGateReady ? "ready" : "blocked",
        preflightStatus: readiness.acceptanceRun.preflight.status,
        readyOrAvailable: readiness.completion.acceptance.readyOrAvailable,
        total: readiness.completion.acceptance.total,
        remaining: readiness.completion.acceptance.remaining,
        commandQueueMode: readiness.acceptanceRun.commandQueue.mode,
        command: "/progress --json"
      }
    },
    components: readiness.routeCoverage.releaseManifest,
    bridgeCoverage: readiness.routeCoverage.bridgeCoverage,
    requiredChecks: readiness.completion.requiredChecks,
    acceptance: readiness.completion.acceptance,
    blockers: readiness.completion.blockers,
    commandQueue: readiness.acceptanceRun.commandQueue,
    slashCommandCoverage: readiness.slashCommandCoverage,
    featureProofMatrix,
    deploymentReadiness,
    releaseCandidate,
    verification,
    acceptanceExecution,
    handoffPackage: buildM1ReleaseHandoffPackage(readiness, {
      readiness: readinessGateReady ? "ready" : "blocked",
      components: componentsGateReady ? "ready" : "blocked",
      acceptance: acceptanceGateReady ? "ready" : "blocked"
    }),
    safety: {
      auditOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    next,
    summary: releaseReady
      ? releaseCandidate.status === "ready"
        ? "M-1.R0 release candidate evidence is ready; package handoff evidence."
        : "M-1.R0 release preflight is ready; acceptance runbook evidence is missing or incomplete. Run the acceptance queue and package handoff evidence."
      : buildM1ReleaseBlockedSummary(readiness, {
          readinessGateReady,
          componentManifestGateReady,
          bridgeCoverageGateReady,
          acceptanceGateReady
        })
  };
}

function buildM1ReleaseBlockedSummary(
  readiness: ChatM1Readiness,
  gates: {
    readonly readinessGateReady: boolean;
    readonly componentManifestGateReady: boolean;
    readonly bridgeCoverageGateReady: boolean;
    readonly acceptanceGateReady: boolean;
  }
): string {
  const reasons = [
    !gates.readinessGateReady
      ? `${readiness.completion.requiredChecks.remaining} required check(s) remain`
      : undefined,
    !gates.componentManifestGateReady
      ? `${readiness.routeCoverage.releaseManifest.coverage.needsAction} component route group(s) need action`
      : undefined,
    !gates.bridgeCoverageGateReady
      ? `${readiness.routeCoverage.bridgeCoverage.missing} bridge command(s) missing from route coverage`
      : undefined,
    !gates.acceptanceGateReady
      ? `${readiness.completion.acceptance.remaining} acceptance step(s) remain`
      : undefined
  ].filter((reason): reason is string => reason !== undefined);
  return `M-1.R0 release blocked: ${reasons.join("; ")} before M-1.R0 release.`;
}

function buildM1ReleaseFeatureProofMatrix(
  readiness: ChatM1Readiness
): ChatM1ReleaseFeatureProofMatrixReceipt {
  const manifest = readiness.routeCoverage.releaseManifest;
  const rows = manifest.components.map<ChatM1ReleaseFeatureProofMatrixRow>((component) => {
    const commandCoverage = component.commandRegistrationProof;
    const focusedTests = component.focusedTestProof;
    const status: ChatM1ReleaseFeatureProofMatrixRowStatus =
      commandCoverage.status === "needs-action" || focusedTests.status === "needs-action"
        ? "needs-action"
        : component.status;
    const missingCommandNext = commandCoverage.missingCommands.slice(0, 3);
    const next = missingCommandNext.length > 0
      ? missingCommandNext
      : status === "needs-action"
        ? dedupe([
            component.userValueAudit.nextCommand,
            ...component.endToEndWiringAudit.inspectCommands.slice(0, 2),
            "/components --json"
          ]).slice(0, 4)
        : dedupe([component.userValueAudit.nextCommand, "/release checklist --json", "/components --json"]).slice(0, 3);
    return {
      id: component.id,
      label: component.label,
      status,
      componentVersionId: component.componentVersionId,
      userValue: {
        helpsChatUserBy: component.userValueAudit.helpsChatUserBy,
        nextCommand: component.userValueAudit.nextCommand,
        releaseRelevance: component.userValueAudit.releaseRelevance
      },
      commandCoverage: {
        status: commandCoverage.status,
        expected: commandCoverage.expected,
        registered: commandCoverage.registered,
        missing: commandCoverage.missing,
        missingCommands: commandCoverage.missingCommands
      },
      focusedTests: {
        status: focusedTests.status,
        testFiles: focusedTests.testFiles,
        assertions: focusedTests.assertions
      },
      inspectionCommands: component.endToEndWiringAudit.inspectCommands,
      workflowCommands: component.endToEndWiringAudit.workflowCommands,
      localModules: component.localModules,
      next
    };
  });
  const ready = rows.filter((row) => row.status === "ready").length;
  const available = rows.filter((row) => row.status === "available").length;
  const needsAction = rows.filter((row) => row.status === "needs-action").length;
  const status = needsAction > 0 ? "needs-action" : "ready";
  const next = status === "ready"
    ? ["/release run --json", "/release checklist --json", "/release notes --json"]
    : dedupe(rows.filter((row) => row.status === "needs-action").flatMap((row) => row.next)).slice(0, 8);
  return {
    protocol: "omega-chat-m1-feature-proof-matrix/v0",
    command: M1_RELEASE_FEATURE_MATRIX_COMMAND,
    aliases: M1_RELEASE_FEATURE_MATRIX_ALIASES,
    sourceCommands: ["/readiness --json", "/components --json", "/release --json", M1_RELEASE_FEATURE_MATRIX_COMMAND],
    releaseLabel: CHAT_M1_COMPONENT_RELEASE_LABEL,
    releaseVersionId: CHAT_M1_COMPONENT_RELEASE_VERSION_ID,
    status,
    summary: status === "ready"
      ? `${rows.length} feature group${rows.length === 1 ? "" : "s"} have release proof rows.`
      : `${needsAction} feature proof row${needsAction === 1 ? "" : "s"} need action before release proof.`,
    totals: {
      components: rows.length,
      ready,
      available,
      needsAction,
      slashExpected: readiness.slashCommandCoverage.commandRegistration.expected,
      slashRegistered: readiness.slashCommandCoverage.commandRegistration.registered,
      slashMissing: readiness.slashCommandCoverage.commandRegistration.missing,
      focusedTestFiles: readiness.slashCommandCoverage.focusedTests.testFiles.length
    },
    slashCommandCoverage: readiness.slashCommandCoverage,
    rows,
    next,
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildM1ReleasePackageReceipt(
  readiness: ChatM1Readiness,
  artifact: ChatM1ReleaseRunArtifactInspectionReceipt
): ChatM1ReleasePackageReceipt {
  const release = buildM1ReleaseReceipt(readiness, artifact);
  const status: ChatM1ReleasePackageReceipt["status"] = release.status === "blocked"
    ? "blocked"
    : release.releaseCandidate.status === "ready"
      ? "ready"
      : "needs-run";
  const releaseRunArtifact: ChatM1ReleasePackageReceipt["releaseRunArtifact"] = {
    command: "/release evidence --json",
    status: artifact.status,
    path: artifact.artifact.path,
    ...(artifact.artifact.receiptSha256 !== undefined ? { receiptSha256: artifact.artifact.receiptSha256 } : {}),
    ...(artifact.releaseRun !== undefined ? {
      releaseRunStatus: artifact.releaseRun.status,
      executionStatus: artifact.releaseRun.executionStatus,
      preflightStatus: artifact.releaseRun.preflightStatus,
      childReceiptCount: artifact.releaseRun.evidence.childReceiptCount,
      handledCommandCount: artifact.releaseRun.evidence.handledCommandCount,
      manualCommandCount: artifact.releaseRun.evidence.manualCommandCount,
      outputDigest: artifact.releaseRun.evidence.outputDigest,
      protocols: artifact.releaseRun.evidence.protocols,
      nestedProtocols: artifact.releaseRun.evidence.nestedProtocols
    } : {}),
    ...(artifact.error !== undefined ? { error: artifact.error } : {})
  };
  const manualWork = buildM1ReleaseManualWork(readiness, artifact);
  const next = status === "ready"
    ? [M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND, ...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS]
    : status === "blocked"
      ? release.next
      : ["/release run --json", "/release evidence --json", "/release package --json", M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND];
  const finalSequence: ChatM1ReleasePackageReceipt["finalSequence"] = {
    protocol: M1_RELEASE_PACKAGE_SEQUENCE_PROTOCOL,
    mode: "release-proof-to-handoff",
    status,
    commands: M1_RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS,
    proofCommands: M1_RELEASE_PACKAGE_PROOF_SEQUENCE_COMMANDS,
    packageCommands: M1_RELEASE_HANDOFF_PACKAGE_COMMANDS,
    afterRunProofCommand: "/release package --json",
    runnerDisposition: "after-run-proof",
    guidance: status === "ready"
      ? "Run /release package-proof --json, inspect /release package-evidence --json, then run the final handoff package commands."
      : status === "blocked"
        ? "Resolve release blockers, then run the full proof-to-handoff sequence."
        : "Run the proof commands until /release package --json reports ready, then run package-proof, package-evidence, and the handoff package commands.",
    safety: {
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
  return {
    protocol: "omega-chat-m1-release-package/v0",
    command: "/release package --json",
    aliases: ["/ship package --json", "/m1-release package --json", "/release-status package --json"],
    sourceCommands: [
      "/release --json",
      "/release run --json",
      "/release evidence --json",
      "/release package --json",
      M1_RELEASE_PACKAGE_PROOF_COMMAND,
      M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
      "/copy-context --json",
      "/handoff --json",
      "/sessions --json"
    ],
    releaseLabel: CHAT_M1_COMPONENT_RELEASE_LABEL,
    releaseVersionId: CHAT_M1_COMPONENT_RELEASE_VERSION_ID,
    status,
    release: {
      command: "/release --json",
      status: release.status,
      gates: release.gates,
      requiredChecks: release.requiredChecks,
      acceptance: release.acceptance,
      bridgeCoverage: release.bridgeCoverage
    },
    releaseRunArtifact,
    manualWork,
    handoffPackage: release.handoffPackage,
    packageCommands: M1_RELEASE_HANDOFF_PACKAGE_COMMANDS,
    proofCommands: M1_RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
    finalSequence,
    next,
    summary: status === "ready"
      ? "M-1.R0 package verdict is ready; run package-proof, inspect package-evidence, then package /copy-context --json, /handoff --json, and /sessions --json for handoff."
      : status === "blocked"
        ? "Release gates are blocked; resolve /blockers --json before packaging handoff evidence."
        : "Release gates are ready but persisted run evidence is missing or empty; run /release run --json then /release evidence --json.",
    safety: {
      readOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

async function buildM1ReleasePackageProofReceipt<Ctx>(
  readiness: ChatM1Readiness,
  artifact: ChatM1ReleaseRunArtifactInspectionReceipt,
  options: {
    readonly ctx: Ctx;
    readonly runCommand?: ReadinessSlashCommandInput<Ctx>["runReleaseCommand"];
    readonly persistReleasePackageProof?: ReadinessSlashCommandInput<Ctx>["persistReleasePackageProof"];
  }
): Promise<ChatM1ReleasePackageProofReceipt> {
  const releasePackage = buildM1ReleasePackageReceipt(readiness, artifact);
  const canRun = releasePackage.status === "ready" && options.runCommand !== undefined;
  const childReceipts = canRun
    ? await runM1ReleasePackageProofCommands(options.ctx, options.runCommand!)
    : [] as readonly ChatM1ReleasePackageProofChildReceipt[];
  const executedCommands = childReceipts.filter((receipt) => receipt.handled && !receipt.modelTurnRequested).length;
  const blockedCommands = childReceipts.filter((receipt) => !receipt.handled || receipt.modelTurnRequested).length;
  const status: ChatM1ReleasePackageProofReceipt["status"] = releasePackage.status !== "ready"
    ? "blocked"
    : options.runCommand === undefined
      ? "planned"
      : executedCommands === M1_RELEASE_PACKAGE_PROOF_COMMANDS.length && blockedCommands === 0
        ? "executed"
        : "partial";
  const proofMode: ChatM1ReleasePackageProofReceipt["proofMode"] = releasePackage.status !== "ready"
    ? "package-not-ready"
    : options.runCommand === undefined
      ? "safe-default-dry-run"
      : "handoff-package-dispatch";
  const next = status === "executed"
    ? [M1_RELEASE_PACKAGE_EVIDENCE_COMMAND, "/release notes --json"]
    : releasePackage.status !== "ready"
      ? releasePackage.next
      : [M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND];
  const receipt: ChatM1ReleasePackageProofReceipt = {
    protocol: "omega-chat-m1-release-package-proof/v0",
    command: M1_RELEASE_PACKAGE_PROOF_COMMAND,
    aliases: M1_RELEASE_PACKAGE_PROOF_ALIASES,
    sourceCommand: "/release package --json",
    releaseCommand: "/release --json",
    packageEvidenceCommand: M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
    status,
    proofMode,
    releasePackageStatus: releasePackage.status,
    releaseRunArtifactStatus: artifact.status,
    commandQueue: {
      mode: "handoff-package",
      commands: M1_RELEASE_PACKAGE_PROOF_COMMANDS
    },
    counts: {
      totalCommands: M1_RELEASE_PACKAGE_PROOF_COMMANDS.length,
      executedCommands,
      blockedCommands
    },
    childReceipts,
    evidence: buildM1ReleasePackageProofEvidence(childReceipts),
    manualWork: buildM1ReleasePackageProofManualWork(releasePackage),
    next,
    summary: status === "executed"
      ? "Captured final package proof commands and persisted compact handoff evidence."
      : releasePackage.status !== "ready"
        ? "Release package is not ready; run the proof sequence before package-proof capture."
        : "Release package is ready, but package-proof dispatch was not available or did not handle every command.",
    safety: {
      receiptOnly: true,
      runsCommands: childReceipts.length > 0,
      dispatchesSlashCommands: childReceipts.length > 0,
      writes: options.persistReleasePackageProof !== undefined,
      clipboardSideEffect: childReceipts.some((receipt) => receipt.command === "/copy-context --json"),
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
  if (options.persistReleasePackageProof === undefined || status !== "executed") {
    return receipt;
  }
  const persistence = await options.persistReleasePackageProof({ receipt });
  return {
    ...receipt,
    persistence,
    safety: {
      ...receipt.safety,
      writes: persistence.writes
    }
  };
}

async function runM1ReleasePackageProofCommands<Ctx>(
  ctx: Ctx,
  runCommand: NonNullable<ReadinessSlashCommandInput<Ctx>["runReleaseCommand"]>
): Promise<readonly ChatM1ReleasePackageProofChildReceipt[]> {
  const childReceipts: ChatM1ReleasePackageProofChildReceipt[] = [];
  for (const [index, command] of M1_RELEASE_PACKAGE_PROOF_COMMANDS.entries()) {
    const dispatch = await runCommand(command, ctx);
    childReceipts.push(buildM1ReleaseRunChildReceipt({
      position: index + 1,
      command,
      disposition: "eligible",
      kind: "chat-command-only",
      reason: "final package proof command captured through the slash registry",
      execution: dispatch.handled && !dispatch.modelTurnRequested ? "executed" : "blocked"
    }, dispatch));
  }
  return childReceipts;
}

function buildM1ReleasePackageProofEvidence(
  childReceipts: readonly ChatM1ReleasePackageProofChildReceipt[]
): ChatM1ReleasePackageProofEvidence {
  const records = childReceipts.flatMap((receipt) => receipt.records);
  const protocols = dedupe(records.flatMap((record) => record.protocol === undefined ? [] : [record.protocol]));
  const nestedProtocols = dedupe(records.flatMap((record) => record.nestedProtocols ?? []));
  const recordKeys = dedupe(records.map((record) => record.key));
  const handledCommandCount = childReceipts.filter((receipt) => receipt.handled).length;
  const modelTurnRequestedCount = childReceipts.filter((receipt) => receipt.modelTurnRequested).length;
  const outputDigest = sha256(childReceipts
    .map((receipt) => `${receipt.position}:${receipt.command}:${receipt.outputSha256}`)
    .join("\n"));
  return {
    protocol: "omega-chat-m1-release-package-proof-evidence/v0",
    source: "releasePackageProof.childReceipts",
    childReceiptCount: childReceipts.length,
    childRecordCount: records.length,
    handledCommandCount,
    modelTurnRequestedCount,
    outputDigest,
    outputContentIncluded: false,
    compactedRecords: true,
    protocols,
    nestedProtocols,
    recordKeys,
    summary: `${handledCommandCount} package proof command(s) captured; ${protocols.length} protocol(s).`
  };
}

function buildM1ReleasePackageProofManualWork(
  releasePackage: ChatM1ReleasePackageReceipt
): ChatM1ReleasePackageProofManualWork {
  return {
    protocol: "omega-chat-m1-release-manual-work-ref/v0",
    source: "releasePackage.manualWork",
    command: M1_RELEASE_PACKAGE_PROOF_COMMAND,
    sourceCommand: "/release package --json",
    evidenceCommand: "/release evidence --json",
    releaseRunArtifact: {
      command: "/release evidence --json",
      status: releasePackage.releaseRunArtifact.status,
      path: releasePackage.releaseRunArtifact.path,
      ...(releasePackage.releaseRunArtifact.receiptSha256 !== undefined
        ? { receiptSha256: releasePackage.releaseRunArtifact.receiptSha256 }
        : {}),
      ...(releasePackage.releaseRunArtifact.outputDigest !== undefined
        ? { outputDigest: releasePackage.releaseRunArtifact.outputDigest }
        : {})
    },
    count: releasePackage.manualWork.count,
    skippedByKind: releasePackage.manualWork.skippedByKind,
    commandCount: releasePackage.manualWork.commands.length,
    summary: releasePackage.manualWork.summary,
    safety: {
      executedInReceipt: false,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

function buildM1ReleaseNotesReceipt(
  readiness: ChatM1Readiness,
  artifact: ChatM1ReleaseRunArtifactInspectionReceipt,
  packageProofArtifact: ChatM1ReleasePackageProofArtifactInspectionReceipt
): ChatM1ReleaseNotesReceipt {
  const release = buildM1ReleaseReceipt(readiness, artifact);
  const releasePackage = buildM1ReleasePackageReceipt(readiness, artifact);
  const releaseRun = artifact.releaseRun;
  const packageProof = packageProofArtifact.packageProof;
  const next = releasePackage.status !== "ready"
    ? ["/release run --json", "/release evidence --json", "/release package --json"]
    : packageProofArtifact.status === "found" && packageProof?.status === "executed"
      ? [...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS]
      : releasePackage.next;
  const highlights = [
    `${CHAT_M1_COMPONENT_RELEASE_LABEL} is the terminal-only M-1 release contract, not full chat v1.`,
    `${release.components.coverage.versioned}/${release.components.coverage.total} component route group(s) have M-1 version IDs.`,
    releaseRun !== undefined
      ? `/release run captured ${releaseRun.counts.executedCommands}/${releaseRun.counts.eligibleCommands} eligible command-only receipt(s) with ${releaseRun.evidence.modelTurnRequestedCount} model turn request(s).`
      : "No persisted release-run artifact is available yet; run /release run --json then /release evidence --json.",
    packageProof !== undefined
      ? `/release package-evidence found package proof ${packageProof.counts.executedCommands}/${packageProof.counts.totalCommands} command(s) executed with ${packageProof.counts.blockedCommands} blocked.`
      : "No persisted package-proof artifact is available yet; run /release package-proof --json then /release package-evidence --json.",
    `Final handoff package commands are ${releasePackage.packageCommands.join(" -> ")}.`
  ];
  return {
    protocol: "omega-chat-m1-release-notes/v0",
    command: "/release notes --json",
    aliases: ["/ship notes --json", "/m1-release notes --json", "/release-status notes --json", "/release-notes --json"],
    sourceCommands: [
      "/release --json",
      "/release evidence --json",
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json",
      "/components --json",
      "/handoff --json"
    ],
    releaseLabel: CHAT_M1_COMPONENT_RELEASE_LABEL,
    releaseVersionId: CHAT_M1_COMPONENT_RELEASE_VERSION_ID,
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    status: releasePackage.status,
    release: {
      status: release.status,
      versionIdentity: release.versionIdentity,
      gates: release.gates
    },
    components: {
      protocol: release.components.protocol,
      coverage: release.components.coverage,
      componentVersionIds: release.components.components.map((component) => component.componentVersionId)
    },
    bridgeCoverage: release.bridgeCoverage,
    proof: {
      command: "/release evidence --json",
      artifactStatus: artifact.status,
      artifactPath: artifact.artifact.path,
      ...(artifact.artifact.sha256 !== undefined ? { artifactSha256: artifact.artifact.sha256 } : {}),
      ...(artifact.artifact.receiptSha256 !== undefined ? { receiptSha256: artifact.artifact.receiptSha256 } : {}),
      ...(releaseRun !== undefined
        ? {
            eligibleCommands: releaseRun.counts.eligibleCommands,
            executedCommands: releaseRun.counts.executedCommands,
            skippedCommands: releaseRun.counts.skippedCommands,
            handledCommandCount: releaseRun.evidence.handledCommandCount,
            manualCommandCount: releaseRun.evidence.manualCommandCount,
            skippedByKind: releaseRun.evidence.skippedByKind,
            modelTurnRequestedCount: releaseRun.evidence.modelTurnRequestedCount,
            outputDigest: releaseRun.evidence.outputDigest,
            outputContentIncluded: releaseRun.evidence.outputContentIncluded
          }
        : {})
    },
    package: {
      command: "/release package --json",
      status: releasePackage.status,
      finalSequence: releasePackage.finalSequence,
      packageCommands: releasePackage.packageCommands
    },
    packageProof: {
      command: M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
      sourceCommand: M1_RELEASE_PACKAGE_PROOF_COMMAND,
      artifactStatus: packageProofArtifact.status,
      artifactPath: packageProofArtifact.artifact.path,
      ...(packageProofArtifact.artifact.sha256 !== undefined ? { artifactSha256: packageProofArtifact.artifact.sha256 } : {}),
      ...(packageProofArtifact.artifact.receiptSha256 !== undefined ? { receiptSha256: packageProofArtifact.artifact.receiptSha256 } : {}),
      ...(packageProof !== undefined
        ? {
            proofStatus: packageProof.status,
            proofMode: packageProof.proofMode,
            totalCommands: packageProof.counts.totalCommands,
            executedCommands: packageProof.counts.executedCommands,
            blockedCommands: packageProof.counts.blockedCommands,
            handledCommandCount: packageProof.evidence.handledCommandCount,
            ...(packageProof.manualWork !== undefined ? { manualWorkCount: packageProof.manualWork.count } : {}),
            outputDigest: packageProof.evidence.outputDigest,
            outputContentIncluded: packageProof.evidence.outputContentIncluded
          }
        : {})
    },
    highlights,
    next,
    safety: {
      readOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

function buildM1ReleaseChecklistReceipt(
  readiness: ChatM1Readiness,
  artifact: ChatM1ReleaseRunArtifactInspectionReceipt,
  packageProofArtifact: ChatM1ReleasePackageProofArtifactInspectionReceipt
): ChatM1ReleaseChecklistReceipt {
  const release = buildM1ReleaseReceipt(readiness, artifact);
  const releasePackage = buildM1ReleasePackageReceipt(readiness, artifact);
  const packageProof = packageProofArtifact.packageProof;
  const releaseRunReady = release.releaseCandidate.proofGate.status === "ready";
  const packageReady = releasePackage.status === "ready";
  const packageProofExecuted = packageProofArtifact.status === "found" &&
    packageProof?.status === "executed" &&
    packageProof.counts.executedCommands === packageProof.counts.totalCommands &&
    packageProof.counts.blockedCommands === 0;
  const status: ChatM1ReleaseChecklistReceipt["status"] = release.status === "blocked"
    ? "blocked"
    : !releaseRunReady || !packageReady
      ? "needs-run"
      : !packageProofExecuted
        ? "needs-package-proof"
        : "ready";
  const next = status === "blocked"
    ? release.next
    : status === "needs-run"
      ? ["/release run --json", "/release evidence --json", M1_RELEASE_CHECKLIST_COMMAND]
      : status === "needs-package-proof"
        ? [M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND, M1_RELEASE_CHECKLIST_COMMAND]
        : [...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS, "/release notes --json"];
  const stepStatus = (step: ChatM1ReleaseChecklistStep["id"]): ChatM1ReleaseChecklistStep["status"] => {
    if (release.status === "blocked") {
      return step === "preflight" ? "blocked" : "pending";
    }
    if (step === "preflight") {
      return "done";
    }
    if (step === "release-run" || step === "release-evidence") {
      return releaseRunReady ? "done" : "next";
    }
    if (step === "package") {
      return !releaseRunReady ? "pending" : packageReady ? "done" : "next";
    }
    if (step === "package-proof" || step === "package-evidence") {
      return !packageReady ? "pending" : packageProofExecuted ? "done" : "next";
    }
    return packageProofExecuted ? "next" : "pending";
  };
  const steps: readonly ChatM1ReleaseChecklistStep[] = [
    {
      id: "preflight",
      label: "Release preflight",
      command: "/release --json",
      status: stepStatus("preflight"),
      required: true,
      evidence: release.summary,
      next: release.status === "blocked" ? release.next : ["/release run --json"]
    },
    {
      id: "release-run",
      label: "Command-only release run",
      command: "/release run --json",
      status: stepStatus("release-run"),
      required: true,
      evidence: release.releaseCandidate.summary,
      next: releaseRunReady ? ["/release evidence --json"] : ["/release run --json", "/release evidence --json"]
    },
    {
      id: "release-evidence",
      label: "Persisted release-run evidence",
      command: "/release evidence --json",
      status: stepStatus("release-evidence"),
      required: true,
      evidence: artifact.status === "found"
        ? `release-run artifact found at ${artifact.artifact.path}`
        : `release-run artifact ${artifact.status}`,
      next: releaseRunReady ? ["/release package --json"] : ["/release run --json", "/release evidence --json"]
    },
    {
      id: "package",
      label: "Read-only package verdict",
      command: "/release package --json",
      status: stepStatus("package"),
      required: true,
      evidence: releasePackage.summary,
      next: packageReady ? [M1_RELEASE_PACKAGE_PROOF_COMMAND] : releasePackage.next
    },
    {
      id: "package-proof",
      label: "Final package proof executor",
      command: M1_RELEASE_PACKAGE_PROOF_COMMAND,
      status: stepStatus("package-proof"),
      required: true,
      evidence: packageProof !== undefined
        ? packageProof.summary
        : `package-proof artifact ${packageProofArtifact.status}`,
      next: packageProofExecuted ? [M1_RELEASE_PACKAGE_EVIDENCE_COMMAND] : [M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND]
    },
    {
      id: "package-evidence",
      label: "Persisted package-proof evidence",
      command: M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
      status: stepStatus("package-evidence"),
      required: true,
      evidence: packageProofArtifact.status === "found"
        ? `package-proof artifact found at ${packageProofArtifact.artifact.path}`
        : `package-proof artifact ${packageProofArtifact.status}`,
      next: packageProofExecuted ? [...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS] : [M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND]
    },
    {
      id: "handoff-package",
      label: "Final handoff package",
      command: M1_RELEASE_HANDOFF_PACKAGE_COMMANDS.join(" -> "),
      status: stepStatus("handoff-package"),
      required: true,
      evidence: `handoff package commands are ${M1_RELEASE_HANDOFF_PACKAGE_COMMANDS.join(" -> ")}`,
      next: [...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS]
    }
  ];
  const pmChecklist = buildM1ReleasePmChecklist(readiness, release);
  return {
    protocol: "omega-chat-m1-release-checklist/v0",
    command: M1_RELEASE_CHECKLIST_COMMAND,
    aliases: M1_RELEASE_CHECKLIST_ALIASES,
    sourceCommands: M1_RELEASE_CHECKLIST_SOURCE_COMMANDS,
    releaseLabel: CHAT_M1_COMPONENT_RELEASE_LABEL,
    releaseVersionId: CHAT_M1_COMPONENT_RELEASE_VERSION_ID,
    status,
    release: {
      command: "/release --json",
      status: release.status,
      gates: release.gates,
      candidateStatus: release.releaseCandidate.status,
      proofGateStatus: release.releaseCandidate.proofGate.status,
      bridgeCoverage: release.bridgeCoverage
    },
    releaseRun: {
      command: "/release run --json",
      evidenceCommand: "/release evidence --json",
      artifactStatus: artifact.status,
      proofGateReady: releaseRunReady,
      artifactPath: artifact.artifact.path,
      ...(artifact.artifact.sha256 !== undefined ? { artifactSha256: artifact.artifact.sha256 } : {}),
      ...(artifact.artifact.receiptSha256 !== undefined ? { receiptSha256: artifact.artifact.receiptSha256 } : {}),
      ...(artifact.releaseRun !== undefined
        ? {
            eligibleCommands: artifact.releaseRun.counts.eligibleCommands,
            executedCommands: artifact.releaseRun.counts.executedCommands,
            skippedCommands: artifact.releaseRun.counts.skippedCommands,
            handledCommandCount: artifact.releaseRun.evidence.handledCommandCount,
            outputDigest: artifact.releaseRun.evidence.outputDigest,
            outputContentIncluded: artifact.releaseRun.evidence.outputContentIncluded
          }
        : {})
    },
    package: {
      command: "/release package --json",
      status: releasePackage.status,
      finalSequence: releasePackage.finalSequence,
      manualWork: releasePackage.manualWork
    },
    packageProof: {
      command: M1_RELEASE_PACKAGE_PROOF_COMMAND,
      evidenceCommand: M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
      artifactStatus: packageProofArtifact.status,
      artifactPath: packageProofArtifact.artifact.path,
      ...(packageProofArtifact.artifact.sha256 !== undefined ? { artifactSha256: packageProofArtifact.artifact.sha256 } : {}),
      ...(packageProofArtifact.artifact.receiptSha256 !== undefined ? { receiptSha256: packageProofArtifact.artifact.receiptSha256 } : {}),
      ...(packageProof !== undefined
        ? {
            proofStatus: packageProof.status,
            executedCommands: packageProof.counts.executedCommands,
            totalCommands: packageProof.counts.totalCommands,
            blockedCommands: packageProof.counts.blockedCommands,
            outputDigest: packageProof.evidence.outputDigest,
            outputContentIncluded: packageProof.evidence.outputContentIncluded
          }
        : {})
    },
    deploymentReadiness: release.deploymentReadiness,
    pmChecklist,
    steps,
    next,
    summary: status === "ready"
      ? "M-1.R0 release proof and package-proof artifacts are ready; run the final handoff package commands."
      : status === "needs-package-proof"
        ? "M-1.R0 release proof is ready; run package-proof and package-evidence before handoff."
        : status === "needs-run"
          ? "M-1.R0 preflight is ready, but release-run/package evidence is missing or incomplete."
          : release.summary,
    safety: {
      readOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

function buildM1ReleasePmChecklist(
  readiness: ChatM1Readiness,
  release: ChatM1ReleaseReceipt
): ChatM1ReleasePmChecklist {
  const wiring = readiness.routeCoverage.releaseManifest.localWiringAudit;
  const setupCheck = readiness.checks.find((check) => check.id === "setup");
  const commandCheck = readiness.checks.find((check) => check.id === "command-orientation");
  const healthCheck = readiness.checks.find((check) => check.id === "health");
  const stepReadiness: readonly boolean[] = [
    setupCheck?.status === "ready",
    localWiringAreasReady(wiring, ["live-terminal-ux", "active-turn-queue-status"]),
    commandCheck?.status === "ready" && localWiringAreasReady(wiring, ["commands-actions"]),
    wiring.status === "ready" && release.bridgeCoverage.status === "complete",
    healthCheck?.status === "ready" && localWiringAreasReady(wiring, ["permissions-safety"])
  ];
  let nextAssigned = false;
  const statusFor = (ready: boolean): ChatM1ReleasePmChecklistStep["status"] => {
    if (ready) {
      return "done";
    }
    if (!nextAssigned) {
      nextAssigned = true;
      return "next";
    }
    return "pending";
  };
  const steps: readonly ChatM1ReleasePmChecklistStep[] = [
    {
      order: 1,
      id: "onboarding",
      label: "Onboarding",
      command: "/setup next --json",
      status: statusFor(stepReadiness[0] ?? false),
      required: true,
      proves: "a new user can reach a known local setup state",
      evidence: setupCheck?.evidence ?? "setup check is missing",
      localModules: localWiringModules(wiring, ["setup-onboarding"]),
      next: setupCheck?.next ?? ["/setup next --json"]
    },
    {
      order: 2,
      id: "live-terminal-ux",
      label: "Live terminal UX",
      command: "/now --json",
      status: statusFor(stepReadiness[1] ?? false),
      required: true,
      proves: "the terminal has local cockpit, queue, status, and active-turn visibility",
      evidence: localWiringEvidence(wiring, ["live-terminal-ux", "active-turn-queue-status"]),
      localModules: localWiringModules(wiring, ["live-terminal-ux", "active-turn-queue-status"]),
      next: ["/now --json", "/status --json", "/queue --json", "/activity --json"]
    },
    {
      order: 3,
      id: "commands-actions",
      label: "Commands and actions",
      command: "/actions --json",
      status: statusFor(stepReadiness[2] ?? false),
      required: true,
      proves: "commands, shortcuts, and action metadata are discoverable before model turns",
      evidence: commandCheck?.evidence ?? localWiringEvidence(wiring, ["commands-actions"]),
      localModules: localWiringModules(wiring, ["commands-actions"]),
      next: ["/commands --json", "/help --cheatsheet", "/actions --json"]
    },
    {
      order: 4,
      id: "component-wiring",
      label: "Component wiring",
      command: "/components --json",
      status: statusFor(stepReadiness[3] ?? false),
      required: true,
      proves: "release-critical chat components point at local modules and registered routes",
      evidence: `${wiring.wired}/${wiring.requiredAreas} local wiring area(s) wired; bridge=${release.bridgeCoverage.status}`,
      localModules: localWiringModules(wiring, wiring.areas.map((area) => area.id)),
      next: ["/components --json", "/framework --json", "/capabilities --json"]
    },
    {
      order: 5,
      id: "safety-recovery",
      label: "Safety and recovery",
      command: "/permissions --json",
      status: statusFor(stepReadiness[4] ?? false),
      required: true,
      proves: "permissions, sandbox, health, and recovery controls are visible before risky actions",
      evidence: healthCheck?.evidence ?? localWiringEvidence(wiring, ["permissions-safety"]),
      localModules: localWiringModules(wiring, ["permissions-safety"]),
      next: ["/permissions --json", "/sandbox --json", "/health --json", "/doctor --json"]
    }
  ];
  const pending = steps.filter((step) => step.status !== "done");
  return {
    protocol: "omega-chat-m1-release-pm-checklist/v0",
    order: ["onboarding", "live-terminal-ux", "commands-actions", "component-wiring", "safety-recovery"],
    status: pending.length === 0 ? "ready" : "blocked",
    steps,
    backendBoundaries: wiring.backendBoundaries,
    next: pending[0]?.next ?? ["/release run --json", "/release package --json", "/handoff --json"],
    safety: {
      readOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function localWiringAreasReady(
  wiring: ChatM1ComponentLocalWiringAudit,
  ids: readonly ChatM1ComponentLocalWiringAreaId[]
): boolean {
  return ids.every((id) => wiring.areas.find((area) => area.id === id)?.status === "wired");
}

function localWiringModules(
  wiring: ChatM1ComponentLocalWiringAudit,
  ids: readonly ChatM1ComponentLocalWiringAreaId[]
): readonly string[] {
  return dedupe(ids.flatMap((id) => wiring.areas.find((area) => area.id === id)?.localModules ?? []));
}

function localWiringEvidence(
  wiring: ChatM1ComponentLocalWiringAudit,
  ids: readonly ChatM1ComponentLocalWiringAreaId[]
): string {
  return ids
    .map((id) => wiring.areas.find((area) => area.id === id)?.evidence)
    .filter((evidence): evidence is string => evidence !== undefined)
    .join("; ");
}

function buildM1ReleaseManualWork(
  readiness: ChatM1Readiness,
  artifact: ChatM1ReleaseRunArtifactInspectionReceipt
): ChatM1ReleaseManualWork {
  const queue = artifact.releaseRun?.commandQueue.commands ?? readiness.acceptanceRun.commandQueue.commands;
  const skippedCommands = queue
    .map((command, index) => buildM1ReleaseRunCommandPlan(command, index))
    .filter((plan) => plan.disposition === "skipped");
  const skippedByKind = artifact.releaseRun?.evidence.skippedByKind ?? countSkippedKinds(skippedCommands);
  const count = artifact.releaseRun?.evidence.manualCommandCount ?? skippedCommands.length;
  const commands = skippedCommands.map(({ position, command, kind, reason }) => ({
    position,
    command,
    kind,
    reason
  }));
  return {
    protocol: "omega-chat-m1-release-manual-work/v0",
    source: "releaseRun.commandQueue + releaseRun.evidence.skippedByKind",
    command: "/release package --json",
    count,
    skippedByKind,
    commands,
    summary: count === 0
      ? "No manual or skipped release-run commands remain classified."
      : `${count} manual/skipped command(s) are classified and intentionally excluded from the automated release runner.`,
    safety: {
      executedInReceipt: false,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildM1ReleaseCandidateReceipt(
  readiness: ChatM1Readiness,
  releasePreflight: ChatM1ReleaseReceipt["status"],
  artifact: ChatM1ReleaseRunArtifactInspectionReceipt
): ChatM1ReleaseCandidateReceipt {
  const observedProtocols = artifact.releaseRun?.evidence.protocols ?? [];
  const missingProtocols = M1_RELEASE_CANDIDATE_EXPECTED_PROTOCOLS.filter((protocol) => !observedProtocols.includes(protocol));
  const observedNestedProtocols = artifact.releaseRun?.evidence.nestedProtocols ?? [];
  const missingNestedProtocols = M1_RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS.filter((protocol) => !observedNestedProtocols.includes(protocol));
  const observedRecordKeys = artifact.releaseRun?.evidence.recordKeys ?? [];
  const missingRecordKeys = M1_RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS.filter((key) => !observedRecordKeys.includes(key));
  const releaseRun = artifact.releaseRun;
  const releasePreflightReady = releasePreflight === "ready";
  const artifactFound = artifact.status === "found" && releaseRun !== undefined;
  const allEligibleCommandReceiptsExecuted = releaseRun !== undefined &&
    releaseRun.counts.eligibleCommands > 0 &&
    releaseRun.counts.executedCommands === releaseRun.counts.eligibleCommands;
  const noModelTurnRequested = releaseRun !== undefined && releaseRun.evidence.modelTurnRequestedCount === 0;
  const outputContentOmitted = releaseRun !== undefined && releaseRun.evidence.outputContentIncluded === false;
  const expectedProtocolsPresent = missingProtocols.length === 0;
  const expectedNestedProtocolsPresent = missingNestedProtocols.length === 0;
  const expectedRecordKeysPresent = missingRecordKeys.length === 0;
  const classifiedSkippedCommandCount = releaseRun?.evidence.skippedByKind.reduce((sum, entry) => sum + entry.count, 0) ?? 0;
  const skippedCommandsClassified = releaseRun !== undefined &&
    releaseRun.evidence.skippedByKind.every((entry) => entry.kind !== "chat-command-only");
  const allSkippedCommandsClassified = releaseRun !== undefined &&
    skippedCommandsClassified &&
    classifiedSkippedCommandCount === releaseRun.counts.skippedCommands;
  const checks: ChatM1ReleaseCandidateReceipt["checks"] = {
    releasePreflightReady,
    artifactFound,
    allEligibleCommandReceiptsExecuted,
    noModelTurnRequested,
    outputContentOmitted,
    expectedProtocolsPresent,
    expectedNestedProtocolsPresent,
    expectedRecordKeysPresent,
    skippedCommandsClassified,
    allSkippedCommandsClassified
  };
  const proofGateStatus: ChatM1ReleaseCandidateReceipt["proofGate"]["status"] = releasePreflightReady
    ? artifact.status === "missing"
      ? "missing"
      : artifact.status === "invalid"
        ? "invalid"
        : Object.values(checks).every(Boolean)
          ? "ready"
          : "stale"
    : "blocked";
  const status: ChatM1ReleaseCandidateReceipt["status"] = proofGateStatus === "ready"
    ? "ready"
    : releasePreflightReady
      ? "needs-run"
      : "blocked";
  const next = proofGateStatus === "ready"
    ? ["/release package --json", M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND, ...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS]
    : proofGateStatus === "blocked"
      ? dedupe(["/blockers --json", "/progress --json", ...readiness.completion.next]).slice(0, 8)
      : ["/release run --json", "/release evidence --json", "/release package --json", M1_RELEASE_PACKAGE_PROOF_COMMAND, M1_RELEASE_PACKAGE_EVIDENCE_COMMAND];
  const proofGateSummary = releaseCandidateProofGateSummary(proofGateStatus);
  return {
    protocol: "omega-chat-m1-release-candidate/v0",
    source: "release gates + persisted release-run artifact inspection",
    status,
    releaseCommand: "/release --json",
    runCommand: "/release run --json",
    evidenceCommand: "/release evidence --json",
    packageCommand: "/release package --json",
    releasePreflight,
    artifactStatus: artifact.status,
    expectedProtocols: M1_RELEASE_CANDIDATE_EXPECTED_PROTOCOLS,
    observedProtocols,
    missingProtocols,
    expectedNestedProtocols: M1_RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS,
    observedNestedProtocols,
    missingNestedProtocols,
    expectedRecordKeys: M1_RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS,
    observedRecordKeys,
    missingRecordKeys,
    checks,
    proofGate: {
      protocol: "omega-chat-m1-release-candidate-proof-gate/v0",
      source: "release.releaseCandidate + persisted release-run artifact inspection",
      status: proofGateStatus,
      preflightStatus: releasePreflight,
      artifactStatus: artifact.status,
      runCommand: "/release run --json",
      evidenceCommand: "/release evidence --json",
      packageCommand: "/release package --json",
      handoffCommands: M1_RELEASE_HANDOFF_PACKAGE_COMMANDS,
      requiredProtocols: M1_RELEASE_CANDIDATE_EXPECTED_PROTOCOLS,
      observedProtocols,
      missingProtocols,
      requiredNestedProtocols: M1_RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS,
      observedNestedProtocols,
      missingNestedProtocols,
      requiredRecordKeys: M1_RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS,
      observedRecordKeys,
      missingRecordKeys,
      checks,
      next,
      summary: proofGateSummary
    },
    artifact: {
      path: artifact.artifact.path,
      ...(artifact.artifact.receiptSha256 !== undefined ? { receiptSha256: artifact.artifact.receiptSha256 } : {}),
      ...(releaseRun !== undefined ? {
        releaseRunStatus: releaseRun.status,
        executionStatus: releaseRun.executionStatus,
        preflightStatus: releaseRun.preflightStatus,
        childReceiptCount: releaseRun.evidence.childReceiptCount,
        handledCommandCount: releaseRun.evidence.handledCommandCount,
        eligibleCommands: releaseRun.counts.eligibleCommands,
        executedCommands: releaseRun.counts.executedCommands,
        skippedCommands: releaseRun.counts.skippedCommands,
        manualCommandCount: releaseRun.evidence.manualCommandCount,
        modelTurnRequestedCount: releaseRun.evidence.modelTurnRequestedCount,
        outputContentIncluded: releaseRun.evidence.outputContentIncluded,
        outputDigest: releaseRun.evidence.outputDigest
      } : {}),
      ...(artifact.error !== undefined ? { error: artifact.error } : {})
    },
    next,
    summary: proofGateStatus === "ready"
      ? "Release candidate evidence is present: preflight is ready, command-only receipts are captured, expected protocols are present, and raw child output is omitted."
      : proofGateStatus === "blocked"
        ? "Release preflight is blocked; resolve blockers before claiming a release candidate."
        : "Release preflight is ready, but persisted release-run evidence is missing, stale, invalid, or missing expected coverage.",
    safety: {
      readOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

function releaseCandidateProofGateSummary(status: ChatM1ReleaseCandidateReceipt["proofGate"]["status"]): string {
  if (status === "ready") {
    return "Persisted release-run evidence satisfies the release-candidate proof gate; package the release and handoff receipts.";
  }
  if (status === "blocked") {
    return "Release preflight is blocked; resolve readiness blockers before rerunning release evidence.";
  }
  if (status === "missing") {
    return "No persisted release-run artifact was found; run /release run --json to create proof evidence.";
  }
  if (status === "invalid") {
    return "Persisted release-run artifact is invalid; rerun /release run --json to replace it.";
  }
  return "Persisted release-run artifact is stale or incomplete; rerun /release run --json to refresh proof evidence.";
}

async function buildM1ReleaseRunReceipt<Ctx>(
  readiness: ChatM1Readiness,
  options: {
    readonly ctx: Ctx;
    readonly runCommand?: ReadinessSlashCommandInput<Ctx>["runReleaseCommand"];
    readonly persistReleaseRun?: ReadinessSlashCommandInput<Ctx>["persistReleaseRun"];
  }
): Promise<ChatM1ReleaseRunReceipt> {
  const commandPlans = readiness.acceptanceRun.commandQueue.commands.map((command, index) => {
    return buildM1ReleaseRunCommandPlan(command, index);
  });
  const runAttempted = options.runCommand !== undefined;
  const execution = runAttempted
    ? await runM1ReleaseEligibleCommands(commandPlans, options.ctx, options.runCommand)
    : { plans: commandPlans, childReceipts: [] as readonly ChatM1ReleaseRunChildReceipt[] };
  const eligibleCommands = execution.plans.filter((plan) => plan.disposition === "eligible");
  const skippedCommands = commandPlans.filter((plan) => plan.disposition === "skipped");
  const executedCommands = eligibleCommands.filter((plan) => plan.execution === "executed").length;
  const blocked = readiness.acceptanceRun.preflight.status === "needs-action";
  const placeholderResolution = readiness.acceptanceRun.commandQueue.placeholderResolution;
  const executionStatus: ChatM1ReleaseRunReceipt["executionStatus"] = executedCommands === 0
    ? "not-run"
    : executedCommands === eligibleCommands.length && skippedCommands.length === 0
      ? "executed"
      : "partial";
  const status: ChatM1ReleaseRunReceipt["status"] = blocked
    ? "blocked"
    : executionStatus === "executed"
      ? "executed"
      : runAttempted
        ? "partial"
        : "planned";
  const next = blocked
    ? dedupe(["/blockers --json", "/progress --json", ...readiness.acceptanceRun.commandQueue.commands]).slice(0, 8)
    : dedupe([
        ...skippedCommands.map((plan) => plan.command),
        "/handoff --json",
        "/release --json"
      ]).slice(0, 8);
  const receipt: ChatM1ReleaseRunReceipt = {
    protocol: "omega-chat-m1-release-run/v0",
    command: "/release run --json",
    aliases: ["/ship run --json", "/m1-release run --json", "/release-status run --json"],
    sourceCommand: "/readiness --json",
    releaseCommand: "/release --json",
    status,
    proofMode: runAttempted ? "command-only-dispatch" : "safe-default-dry-run",
    executionStatus,
    preflightStatus: readiness.acceptanceRun.preflight.status,
    commandQueue: {
      command: "/readiness --json",
      path: "readiness.acceptanceRun.commandQueue",
      mode: readiness.acceptanceRun.commandQueue.mode,
      commands: readiness.acceptanceRun.commandQueue.commands,
      ...(placeholderResolution !== undefined ? { placeholderResolution } : {})
    },
    counts: {
      totalCommands: commandPlans.length,
      eligibleCommands: eligibleCommands.length,
      skippedCommands: skippedCommands.length,
      executedCommands
    },
    eligibleCommands,
    skippedCommands,
    childReceipts: execution.childReceipts,
    evidence: buildM1ReleaseRunEvidence(execution.childReceipts, skippedCommands),
    next,
    summary: runAttempted
      ? `Dispatched ${executedCommands}/${eligibleCommands.length} eligible command-only release receipt command(s); ${skippedCommands.length} command(s) still require manual handling.`
      : blocked
        ? "Acceptance preflight is blocked; /release run --json classified the blocker queue and executed no commands."
        : "Acceptance preflight is ready; /release run --json classified the runbook but no runtime dispatcher was available for this invocation.",
    safety: {
      receiptOnly: true,
      runsCommands: executedCommands > 0,
      dispatchesSlashCommands: executedCommands > 0,
      writes: options.persistReleaseRun !== undefined,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
  if (options.persistReleaseRun === undefined) {
    return receipt;
  }
  const persistence = await options.persistReleaseRun({ readiness, receipt });
  return {
    ...receipt,
    persistence,
    safety: {
      ...receipt.safety,
      writes: persistence.writes
    }
  };
}

async function runM1ReleaseEligibleCommands<Ctx>(
  commandPlans: readonly ChatM1ReleaseRunCommandPlan[],
  ctx: Ctx,
  runCommand: NonNullable<ReadinessSlashCommandInput<Ctx>["runReleaseCommand"]>
): Promise<{
  readonly plans: readonly ChatM1ReleaseRunCommandPlan[];
  readonly childReceipts: readonly ChatM1ReleaseRunChildReceipt[];
}> {
  const plans: ChatM1ReleaseRunCommandPlan[] = [];
  const childReceipts: ChatM1ReleaseRunChildReceipt[] = [];
  for (const plan of commandPlans) {
    if (plan.disposition === "skipped") {
      plans.push(plan);
      continue;
    }
    const dispatch = await runCommand(plan.command, ctx);
    const executed = dispatch.handled && !dispatch.modelTurnRequested;
    plans.push({
      ...plan,
      execution: executed ? "executed" : "blocked",
      reason: executed
        ? "dispatched through the real slash registry with captured output"
        : dispatch.modelTurnRequested
          ? "nested dispatch attempted to start a model turn and was cleared"
          : "nested dispatch was not handled by the slash registry"
    });
    childReceipts.push(buildM1ReleaseRunChildReceipt(plan, dispatch));
  }
  return { plans, childReceipts };
}

function buildM1ReleaseRunChildReceipt(
  plan: ChatM1ReleaseRunCommandPlan,
  dispatch: ChatM1ReleaseRunCommandDispatch
): ChatM1ReleaseRunChildReceipt {
  const lines = dispatch.output.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const records: ChatM1ReleaseRunChildRecord[] = [];
  for (const line of lines) {
    try {
      records.push(summarizeM1ReleaseRunChildRecord(JSON.parse(line) as unknown));
    } catch {
      // Human receipts such as /help --cheatsheet are still command-only but not JSON lines.
    }
  }
  const outputKind: ChatM1ReleaseRunChildReceipt["outputKind"] = lines.length === 0
    ? "empty"
    : records.length === lines.length
      ? "json-lines"
      : "text";
  return {
    position: plan.position,
    command: plan.command,
    handled: dispatch.handled,
    outputKind,
    outputSha256: sha256(dispatch.output),
    outputLineCount: lines.length,
    recordCount: records.length,
    records,
    modelTurnRequested: dispatch.modelTurnRequested
  };
}

function summarizeM1ReleaseRunChildRecord(record: unknown): ChatM1ReleaseRunChildRecord {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    return { key: "unknown" };
  }
  const object = record as Record<string, unknown>;
  // (b): `/context --json` carries `memoryBlocks` (and on a read error `memoryBlocksError`) beside `context`;
  // the record is still the `context` record.
  const keys = Object.keys(object).filter((name) => !(Object.hasOwn(object, "context") && (name === "memoryBlocks" || name === "memoryBlocksError")));
  const key = keys.length === 1 ? keys[0] ?? "unknown" : typeof object.protocol === "string" ? "receipt" : "record";
  const payload = keys.length === 1 ? object[key] : object;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { key };
  }
  const payloadObject = payload as Record<string, unknown>;
  const nestedProtocols = collectNestedProtocols(payloadObject);
  return {
    key,
    ...(typeof payloadObject.protocol === "string" ? { protocol: payloadObject.protocol } : {}),
    ...(nestedProtocols.length > 0 ? { nestedProtocols } : {}),
    ...(typeof payloadObject.status === "string" ? { status: payloadObject.status } : {}),
    ...(typeof payloadObject.ok === "boolean" ? { ok: payloadObject.ok } : {})
  };
}

function collectNestedProtocols(value: unknown, nested = false): readonly string[] {
  if (value === null || typeof value !== "object") {
    return [];
  }
  if (Array.isArray(value)) {
    return dedupe(value.flatMap((item) => collectNestedProtocols(item, nested)));
  }
  const protocols: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "protocol" && nested && typeof child === "string") {
      protocols.push(child);
      continue;
    }
    protocols.push(...collectNestedProtocols(child, true));
  }
  return dedupe(protocols);
}

function buildM1ReleaseRunEvidence(
  childReceipts: readonly ChatM1ReleaseRunChildReceipt[],
  skippedCommands: readonly ChatM1ReleaseRunCommandPlan[]
): ChatM1ReleaseRunEvidence {
  const records = childReceipts.flatMap((receipt) => receipt.records);
  const protocols = dedupe(records.flatMap((record) => record.protocol === undefined ? [] : [record.protocol]));
  const nestedProtocols = dedupe(records.flatMap((record) => record.nestedProtocols ?? []));
  const recordKeys = dedupe(records.map((record) => record.key));
  const modelTurnRequestedCount = childReceipts.filter((receipt) => receipt.modelTurnRequested).length;
  const handledCommandCount = childReceipts.filter((receipt) => receipt.handled).length;
  const skippedByKind = countSkippedKinds(skippedCommands);
  const outputDigest = sha256(childReceipts
    .map((receipt) => `${receipt.position}:${receipt.command}:${receipt.outputSha256}`)
    .join("\n"));
  return {
    protocol: "omega-chat-m1-release-run-evidence/v0",
    source: "releaseRun.childReceipts + releaseRun.skippedCommands",
    childReceiptCount: childReceipts.length,
    childRecordCount: records.length,
    handledCommandCount,
    modelTurnRequestedCount,
    outputDigest,
    outputContentIncluded: false,
    compactedRecords: true,
    protocols,
    nestedProtocols,
    recordKeys,
    skippedByKind,
    manualCommandCount: skippedCommands.length,
    summary: `${handledCommandCount} command-only receipt(s) captured; ${skippedCommands.length} manual/skipped command(s); ${protocols.length} protocol(s).`
  };
}

function countSkippedKinds(skippedCommands: readonly ChatM1ReleaseRunCommandPlan[]): readonly ChatM1ReleaseRunSkippedKindCount[] {
  const counts = new Map<ChatM1ReleaseRunCommandKind, number>();
  for (const command of skippedCommands) {
    counts.set(command.kind, (counts.get(command.kind) ?? 0) + 1);
  }
  return [...counts.entries()].map(([kind, count]) => ({ kind, count }));
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const M1_RELEASE_RUN_COMMAND_ONLY_TOKENS = new Set([
  "/help",
  "/now",
  "/activity",
  "/queue",
  "/actions",
  "/terminal-setup",
  "/models",
  "/setup",
  "/readiness",
  "/components",
  "/routes",
  "/wiring",
  "/framework",
  "/progress",
  "/blockers",
  "/blocked",
  "/m1-blockers",
  "/next",
  "/workflow",
  "/acceptance",
  "/capabilities",
  "/platforms",
  "/tools",
  "/mcp",
  "/resources",
  "/prompts",
  "/apps",
  "/plugins",
  "/skills",
  "/hooks",
  "/ide",
  "/memory",
  "/learned",
  "/sandbox",
  "/permissions",
  "/context",
  "/map",
  "/pr-comments",
  "/pr_comments",
  "/review-comments",
  "/recap",
  "/summary",
  "/handoff",
  "/sessions",
  "/agents",
  "/society",
  "/tasks",
  "/health",
  "/status",
  "/autonomy",
  "/realtime",
  "/release",
  "/ship",
  "/m1-release",
  "/release-status"
]);

function buildM1ReleaseRunCommandPlan(command: string, index: number): ChatM1ReleaseRunCommandPlan {
  const trimmed = command.trim();
  const position = index + 1;
  const skipped = (
    kind: ChatM1ReleaseRunCommandKind,
    reason: string
  ): ChatM1ReleaseRunCommandPlan => ({
    position,
    command: trimmed,
    disposition: "skipped",
    kind,
    reason,
    execution: "not-run"
  });
  const eligible = (reason: string): ChatM1ReleaseRunCommandPlan => ({
    position,
    command: trimmed,
    disposition: "eligible",
    kind: "chat-command-only",
    reason,
    execution: "not-run"
  });

  if (trimmed.length === 0) {
    return skipped("external-command", "empty command is not dispatchable");
  }
  if (trimmed === "omega chat" || trimmed.startsWith("omega chat ")) {
    return skipped("chat-interactive", "starts an interactive chat session");
  }
  if (/^omega\s/.test(trimmed)) {
    return skipped("shell-command", "external omega CLI command may write files or run setup");
  }
  if (!trimmed.startsWith("/")) {
    return skipped("external-command", "non-slash command cannot be dispatched by the chat slash registry");
  }

  const token = slashToken(trimmed);
  if (/^\/(?:release|ship|m1-release|release-status)\s+run(?:\s|$)/.test(trimmed)) {
    return skipped("chat-interactive", "release runner refuses recursive runner invocation");
  }
  if (/^\/(?:release|ship|m1-release|release-status)\s+(?:package|handoff-package|bundle)(?:\s|$)/.test(trimmed)) {
    return skipped("after-run-proof", "release package proof must run after the current release-run artifact is persisted");
  }
  if (/\s--(?:live|probe)(?:\s|$)/.test(trimmed)) {
    return skipped("external-command", "live/probe commands require explicit operator review outside the release runner");
  }
  if (token === "/setup" && /\bwizard\b/.test(trimmed)) {
    return skipped("chat-interactive", "interactive setup wizard requires operator input");
  }
  if (token === "/setup" && /\bapply\b/.test(trimmed)) {
    return skipped("chat-stateful", "writes project setup config");
  }
  if (token === "/add" || token === "/read-only" || token === "/merge-task") {
    return skipped("chat-stateful", "mutates chat context or task merge state");
  }
  if (token === "/test") {
    return skipped("chat-command-runner", "runs a configured shell test command");
  }
  if (token === "/background") {
    return skipped("background-task", "starts asynchronous delegated work");
  }
  if (token === "/copy-context") {
    return skipped("clipboard-side-effect", "writes release context to the clipboard");
  }
  if (!M1_RELEASE_RUN_COMMAND_ONLY_TOKENS.has(token)) {
    return skipped("chat-interactive", "not in the release runner command-only allowlist");
  }
  if (!/\s--json(?:\s|$)/.test(trimmed) && !/\s--cheatsheet(?:\s|$)/.test(trimmed)) {
    return skipped("chat-interactive", "safe-default runner only accepts structured receipt commands");
  }
  return eligible("structured command-only receipt candidate dispatchable through the slash registry");
}

function buildM1ReleaseAcceptanceExecution(
  readiness: ChatM1Readiness,
  releaseReady: boolean
): ChatM1ReleaseAcceptanceExecution {
  const notRunSteps = readiness.acceptanceRun.steps.filter((step) => step.status === "not-run").length;
  const placeholderResolution = readiness.acceptanceRun.commandQueue.placeholderResolution;
  return {
    protocol: "omega-chat-m1-release-acceptance-execution/v0",
    source: "readiness.acceptanceRun.steps",
    status: "not-run",
    proofMode: "receipt-only-preflight",
    preflightStatus: readiness.acceptanceRun.preflight.status,
    preflightReadyOrAvailable: readiness.completion.acceptance.readyOrAvailable,
    executedSteps: 0,
    notRunSteps,
    totalSteps: readiness.acceptanceRun.steps.length,
    commandQueue: {
      command: "/readiness --json",
      path: "readiness.acceptanceRun.commandQueue",
      mode: readiness.acceptanceRun.commandQueue.mode,
      commands: readiness.acceptanceRun.commandQueue.commands,
      ...(placeholderResolution !== undefined ? { placeholderResolution } : {})
    },
    next: releaseReady
      ? ["/release run --json", ...readiness.acceptanceRun.commandQueue.commands]
      : ["/blockers --json", "/progress --json", ...readiness.completion.next],
    summary: releaseReady
      ? "Acceptance preflight is ready, but this receipt has not executed the runbook; run the command queue before claiming executed acceptance."
      : "Acceptance preflight is blocked; resolve blockers before runbook execution.",
    safety: {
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

function buildM1ReleaseHandoffPackage(
  readiness: ChatM1Readiness,
  gates: ChatM1ReleaseHandoffPackage["gates"]
): ChatM1ReleaseHandoffPackage {
  const ready = gates.readiness === "ready" && gates.components === "ready" && gates.acceptance === "ready";
  const next = ready
    ? [...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS]
    : dedupe([
        "/blockers --json",
        "/progress --json",
        ...readiness.completion.next,
        ...readiness.acceptanceRun.commandQueue.commands.slice(0, 4)
      ]).slice(0, 8);
  return {
    protocol: "omega-chat-m1-release-handoff-package/v0",
    command: "/release --json",
    status: ready ? "ready" : "blocked",
    source: "release.handoffPackage + release.verification + readiness.acceptanceRun.commandQueue + handoff receipts",
    sourceCommands: M1_RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
    proofCommands: M1_RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
    packageCommands: M1_RELEASE_HANDOFF_PACKAGE_COMMANDS,
    gates,
    commandQueue: {
      command: "/readiness --json",
      path: "readiness.acceptanceRun.commandQueue",
      mode: readiness.acceptanceRun.commandQueue.mode,
      commands: readiness.acceptanceRun.commandQueue.commands
    },
    next,
    summary: ready
      ? `M-1.R0 release.handoffPackage evidence is ready to package through ${M1_RELEASE_HANDOFF_PACKAGE_COMMANDS.join(" -> ")}.`
      : "Resolve release blockers before packaging handoff evidence.",
    safety: {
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

function buildM1ReleaseVerification(readiness: ChatM1Readiness): ChatM1ReleaseVerification {
  const verifications = readiness.acceptanceRun.steps.map((step) => step.verification);
  const placeholderResolution = readiness.acceptanceRun.commandQueue.placeholderResolution;
  return {
    protocol: "omega-chat-m1-release-verification/v0",
    source: "readiness.acceptanceRun.steps[].verification",
    verificationCatalog: "chat/m1-acceptance-verification.ts",
    setupCommandReference: CHAT_SETUP_COMMAND_REFERENCE,
    acceptanceStepCount: readiness.acceptanceRun.steps.length,
    evidenceCommands: dedupe(verifications.flatMap((verification) => verification.evidenceCommands)),
    expectedEvidence: dedupe(verifications.flatMap((verification) => verification.expectedEvidence)),
    passCriteria: dedupe(verifications.flatMap((verification) => verification.passCriteria)),
    commandQueue: {
      command: "/readiness --json",
      path: "readiness.acceptanceRun.commandQueue",
      mode: readiness.acceptanceRun.commandQueue.mode,
      commands: readiness.acceptanceRun.commandQueue.commands
    },
    ...(placeholderResolution !== undefined ? { placeholderResolution } : {}),
    safety: {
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

function buildTodosReceipt(readiness: ChatM1Readiness): ChatTodosReceipt {
  const checkItems = readiness.checks
    .filter((check) => check.required && check.status === "needs-action")
    .map<ChatTodoItem>((check) => ({
      id: `check:${check.id}`,
      kind: "required-check",
      status: "open",
      title: check.label,
      command: check.command,
      next: check.next,
      sourceCommand: "/readiness --json",
      evidence: check.evidence
    }));
  const acceptanceItems = readiness.acceptanceRun.steps
    .filter((step) => step.preflightStatus === "needs-action")
    .map<ChatTodoItem>((step) => ({
      id: `acceptance:${step.id}`,
      kind: "acceptance-step",
      status: "blocked",
      title: step.label,
      command: step.next[0] ?? step.commands[0] ?? "/blockers --json",
      next: dedupe([...step.next, ...step.commands]).slice(0, 8),
      sourceCommand: "/readiness --json",
      evidence: step.proves,
      blockedBy: step.checkRefs,
      checkRefs: step.checkRefs
    }));
  const backgroundItems = buildBackgroundTodoItems(readiness.components.team.backgroundTasks);
  const items = [...checkItems, ...acceptanceItems, ...backgroundItems];
  const next = items.length === 0
    ? dedupe([...readiness.acceptanceRun.commandQueue.commands, "/release run --json", "/release --json"]).slice(0, 8)
    : dedupe([
        "/blockers --json",
        "/progress --json",
        ...(backgroundItems.length > 0 ? ["/tasks --json"] : []),
        ...items.flatMap((item) => item.next),
        ...readiness.completion.next
      ]).slice(0, 8);
  return {
    protocol: "omega-chat-todos/v0",
    command: "/todos --json",
    aliases: [],
    sourceCommands: ["/readiness --json", "/progress --json", "/blockers --json", "/tasks --json"],
    status: items.length > 0 ? "needs-action" : "ready",
    summary: items.length > 0
      ? formatTodosNeedsActionSummary(checkItems.length, acceptanceItems.length, backgroundItems.length)
      : "No open M-1 todos; run the acceptance command queue or release proof.",
    counts: {
      open: items.length,
      requiredChecks: checkItems.length,
      acceptanceSteps: acceptanceItems.length,
      backgroundTasks: backgroundItems.length,
      total: items.length
    },
    requiredChecks: readiness.completion.requiredChecks,
    acceptance: readiness.completion.acceptance,
    blockers: readiness.completion.blockers,
    backgroundTasks: readiness.components.team.backgroundTasks,
    items,
    commandQueue: readiness.acceptanceRun.commandQueue,
    next,
    safety: {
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

function buildBackgroundTodoItems(
  backgroundTasks: ChatM1Readiness["components"]["team"]["backgroundTasks"]
): readonly ChatTodoItem[] {
  const items: ChatTodoItem[] = [];
  if (backgroundTasks.failed > 0) {
    items.push({
      id: "background:failed",
      kind: "background-task",
      status: "open",
      title: `Review ${formatTodoCount(backgroundTasks.failed, "failed background task")}`,
      command: "/tasks --json",
      next: ["/tasks --json"],
      sourceCommand: "/tasks --json",
      evidence: "readiness.components.team.backgroundTasks.failed"
    });
  }
  if (backgroundTasks.stale > 0) {
    items.push({
      id: "background:stale",
      kind: "background-task",
      status: "open",
      title: `Review ${formatTodoCount(backgroundTasks.stale, "stale background task")}`,
      command: "/tasks --json",
      next: ["/tasks --json"],
      sourceCommand: "/tasks --json",
      evidence: "readiness.components.team.backgroundTasks.stale"
    });
  }
  return items;
}

function formatTodoCount(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function formatTodosNeedsActionSummary(
  requiredChecks: number,
  acceptanceSteps: number,
  backgroundTasks: number
): string {
  const parts = [
    requiredChecks > 0 ? formatTodoCount(requiredChecks, "required check") : null,
    acceptanceSteps > 0 ? formatTodoCount(acceptanceSteps, "acceptance step") : null,
    backgroundTasks > 0 ? formatTodoCount(backgroundTasks, "background task group") : null
  ].filter((part): part is string => part !== null);
  if (parts.length === 1) {
    return `${parts[0]} needs action.`;
  }
  if (parts.length === 2) {
    return `${parts[0]} and ${parts[1]} need action.`;
  }
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]} need action.`;
}

function buildM1BlockersReceipt(readiness: ChatM1Readiness): ChatM1BlockersReceipt {
  const checks = readiness.checks.filter((check) => check.required && check.status === "needs-action");
  const acceptanceSteps = readiness.acceptanceRun.steps.filter((step) => step.preflightStatus === "needs-action");
  return {
    protocol: "omega-chat-m1-blockers/v0",
    command: "/blockers --json",
    aliases: ["/blocked --json", "/m1-blockers --json", "/next --json"],
    sourceCommand: "/readiness --json",
    status: checks.length > 0 || acceptanceSteps.length > 0 ? "blocked" : "ready",
    summary: checks.length > 0 || acceptanceSteps.length > 0
      ? `${checks.length} required check${checks.length === 1 ? "" : "s"} and ${acceptanceSteps.length} acceptance step${acceptanceSteps.length === 1 ? "" : "s"} need action.`
      : "M-1 blockers are clear; run the acceptance command queue.",
    requiredChecks: readiness.completion.requiredChecks,
    acceptance: readiness.completion.acceptance,
    checks,
    acceptanceSteps,
    commandQueue: readiness.acceptanceRun.commandQueue,
    bridge: buildM1ReleaseRemediationBridge("/blockers --json", readiness),
    next: readiness.completion.next,
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildM1ReleaseRemediationBridge(
  command: ChatM1ReleaseRemediationBridge["command"],
  readiness: ChatM1Readiness
): ChatM1ReleaseRemediationBridge {
  const checks = readiness.checks.filter((check) => check.required && check.status === "needs-action");
  const acceptanceSteps = readiness.acceptanceRun.steps.filter((step) => step.preflightStatus === "needs-action");
  const commandQueue = readiness.acceptanceRun.commandQueue;
  return {
    protocol: "omega-chat-m1-release-remediation-bridge/v0",
    command,
    sourceCommand: "/readiness --json",
    releaseCommand: "/release --json",
    status: checks.length > 0 || acceptanceSteps.length > 0 ? "blocked" : "ready",
    mode: commandQueue.mode,
    blockers: readiness.completion.blockers,
    blockedChecks: checks.map((check) => ({
      id: check.id,
      label: check.label,
      status: check.status,
      command: check.command,
      next: check.next,
      evidence: check.evidence
    })),
    blockedAcceptanceSteps: acceptanceSteps.map((step) => ({
      id: step.id,
      label: step.label,
      preflightStatus: step.preflightStatus,
      checkRefs: step.checkRefs,
      next: step.next,
      commands: step.commands,
      commandPolicy: step.commandPolicy
    })),
    commandQueue: {
      mode: commandQueue.mode,
      commands: commandQueue.commands,
      nextCommand: commandQueue.commands[0] ?? null,
      commandPolicy: buildChatRouteCommandPolicy(commandQueue.commands),
      topLevelCommandNotRun: true
    },
    commandPlans: commandQueue.commands.map(buildM1ReleaseRunCommandPlan),
    unblockPlan: buildM1ReleaseUnblockPlan({ checks, acceptanceSteps, commandQueue }),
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

function buildM1ReleaseUnblockPlan(input: {
  readonly checks: readonly ChatM1ReadinessCheck[];
  readonly acceptanceSteps: readonly ChatM1AcceptanceRunStep[];
  readonly commandQueue: ChatM1AcceptanceRunCommandQueue;
}): ChatM1ReleaseUnblockPlan {
  const blocked = input.checks.length > 0 || input.acceptanceSteps.length > 0;
  const requiredCheckGroups: ChatM1ReleaseUnblockPlanGroup[] = input.checks.map((check) => {
    const commands = dedupe(check.next.length > 0 ? check.next : [check.command]);
    return {
      id: check.id,
      kind: "required-check",
      label: check.label,
      status: "blocked",
      sourceIds: [check.id],
      commands,
      nextCommand: commands[0] ?? null,
      reason: check.evidence
    };
  });
  const acceptanceGroups: ChatM1ReleaseUnblockPlanGroup[] = input.acceptanceSteps.map((step) => {
    const commands = dedupe(step.next.length > 0 ? step.next : step.commands);
    return {
      id: step.id,
      kind: "acceptance-step",
      label: step.label,
      status: "blocked",
      sourceIds: step.checkRefs,
      commands,
      nextCommand: commands[0] ?? null,
      reason: step.proves
    };
  });
  const queueGroup: ChatM1ReleaseUnblockPlanGroup = {
    id: "command-queue",
    kind: "command-queue",
    label: input.commandQueue.mode === "blockers" ? "Run blocker command queue" : "Run acceptance command queue",
    status: blocked ? "blocked" : "ready",
    sourceIds: [...input.checks.map((check) => check.id), ...input.acceptanceSteps.map((step) => step.id)],
    commands: input.commandQueue.commands,
    nextCommand: input.commandQueue.commands[0] ?? null,
    reason: input.commandQueue.note
  };
  const sequence = blocked
    ? dedupe([...requiredCheckGroups, ...acceptanceGroups].flatMap((group) => group.commands))
    : input.commandQueue.commands;
  const fallbackSequence = sequence.length > 0 ? sequence : input.commandQueue.commands;
  return {
    protocol: "omega-chat-m1-release-unblock-plan/v0",
    source: "readiness.acceptanceRun.commandQueue + blocked checks",
    status: blocked ? "blocked" : "ready",
    nextCommand: fallbackSequence[0] ?? null,
    sequence: fallbackSequence,
    groups: [...requiredCheckGroups, ...acceptanceGroups, queueGroup],
    verifyCommands: ["/readiness --json", "/blockers --json", "/release --json"],
    safety: {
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

function buildM1RouteCoverage(
  input: ChatM1ReadinessBuildInput,
  setupPolicy: NonNullable<ChatM1ReadinessBuildInput["setupPolicy"]>,
  setupCompletion: ChatM1SetupCompletion,
  checks: readonly ChatM1ReadinessCheck[]
): ChatM1ReadinessRouteCoverage {
  const group = (
    definition: Omit<ChatM1ReadinessRouteCoverageGroup, "status" | "release" | "wired" | "workflowCommandPolicy" | "commandRegistrationProof" | "focusedTestProof">
  ): ChatM1ReadinessRouteCoverageGroup => {
    const referencedChecks = definition.checkRefs
      .map((id) => checks.find((check) => check.id === id))
      .filter((check): check is ChatM1ReadinessCheck => check !== undefined);
    const needsAction = referencedChecks.some((check) => check.status === "needs-action");
    const allAvailable = referencedChecks.length > 0 && referencedChecks.every((check) => check.status === "available");
    const status: ChatM1ReadinessRouteCoverageGroupStatus = needsAction
      ? "needs-action"
      : allAvailable
        ? "available"
        : "ready";
    const routeGroup = {
      ...definition,
      status,
      wired: definition.inspectionCommands.length > 0 || definition.workflowCommands.length > 0,
      workflowCommandPolicy: buildChatRouteCommandPolicy(definition.workflowCommands),
      commandRegistrationProof: buildM1ComponentCommandRegistrationProof(definition, input.resolveSlashCommand),
      focusedTestProof: buildM1ComponentFocusedTestProof(definition.id)
    };
    return {
      ...routeGroup,
      release: buildChatM1ComponentRelease(routeGroup)
    };
  };
  const groups: readonly ChatM1ReadinessRouteCoverageGroup[] = [
    group({
      id: "setup-onboarding",
      label: "Setup and onboarding",
      checkRefs: ["setup", "model-provider"],
      inspectionCommands: [...CHAT_SETUP_COMMAND_REFERENCE.routeInspectionCommands, "/models --json", "/progress --json", "/blockers --json"],
      workflowCommands: [CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, ACCEPTANCE_RUN_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard"],
      setupCommandReference: CHAT_SETUP_COMMAND_REFERENCE,
      evidence: [
        setupCompletion.completedAt !== undefined
          ? `project setup completedAt=${setupCompletion.completedAt}`
          : input.setupConfigured
            ? "project setup config incomplete: missing setup.completedAt"
            : "project setup config missing",
        `setupProof=${CHAT_SETUP_COMMAND_REFERENCE.proofCommands.length}`,
        `verification=${setupPolicy.verification?.length ?? 0}`,
        `sandboxRoots=${setupPolicy.sandboxRoots?.length ?? 0}`
      ]
    }),
    group({
      id: "command-orientation",
      label: "Command orientation",
      checkRefs: ["command-orientation"],
      inspectionCommands: ["/help --cheatsheet", "/commands --json", "/commands --quickstart --json"],
      workflowCommands: ["/help /command", "/commands --effect command-only --json"],
      evidence: ["palette=registered", "aliases=visible", "turnEffects=typed"]
    }),
    group({
      id: "context-workflow",
      label: "Context and coding workflow",
      checkRefs: ["context", "workflow"],
      inspectionCommands: ["/context --json", "/context next --json", "/map --json", "/workflow context-diff --json", "/diff --json", "/copy-context --json", "/handoff --json", "/pr-comments --json"],
      workflowCommands: ["/add <path>", "/read-only <path>", "/code <task>", "/run <command>", "/test [command]", "/undo --json", "/redo --json"],
      evidence: [`pinnedContext=${input.pinnedContextCount}`, `workspace=${input.workspaceRoot}`]
    }),
    group({
      id: "tools-mcp-apps",
      label: "Tools, MCP, apps, plugins, skills, hooks, and IDE",
      checkRefs: ["tools-capabilities"],
      inspectionCommands: ["/capabilities --json", "/tools --json", ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS, "/autonomy --json"],
      workflowCommands: ["/resources read <uri> --live|--probe --json", "/prompts get <name> --live|--probe --json"],
      evidence: [
        `tools=${input.toolCount}`,
        `mcpTools=${input.mcpToolCount}`,
        `mcpConfigured=${input.mcpConfigured}`,
        `defaultInspection=${CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS.join("|")}`,
        "liveProbe=explicit-only"
      ]
    }),
    group({
      id: "memory-learning",
      label: "Memory and learning",
      checkRefs: ["memory-learning"],
      inspectionCommands: ["/memory --json", "/memory search chat --json", "/memory conflicts --json", "/memory conflict policy --json", "/learned --json", "/audit <id> --json", "/why --json"],
      workflowCommands: ["/correct <convention>", "/rollback <id> --json"],
      evidence: [`learning=${input.learningEnabled ? "on" : "off"}`, "transparency=registered", "conflictReview=command-only"]
    }),
    group({
      id: "realtime-notifications",
      label: "Realtime and notifications",
      checkRefs: ["realtime"],
      inspectionCommands: ["/realtime --json", "/realtime list --json", "/framework --json"],
      workflowCommands: ["/realtime --live", "/realtime attach <sessionId> --server <url>", "/realtime notifications --once --json"],
      evidence: [
        `policy=${setupPolicy.realtimePolicy ?? "not configured"}`,
        `notifications=${setupPolicy.notificationPolicy ?? "not configured"}`,
        `smoke=${setupPolicy.smokePreference ?? "not configured"}`
      ]
    }),
    group({
      id: "society-team",
      label: "Society and team lanes",
      checkRefs: ["team"],
      inspectionCommands: ["/agents --json", "/society --json", ...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS, "/tasks --json", "/task <id> --json"],
      workflowCommands: ["/background researcher <task>", "/background coder <task>", "/delegate researcher <task>", "/cancel-task <id>", "/merge-task <id>"],
      evidence: [
        `running=${input.backgroundTasks.running}`,
        `done=${input.backgroundTasks.done}`,
        `stale=${input.backgroundTasks.stale}`
      ]
    }),
    group({
      id: "safety-health",
      label: "Safety, permissions, and health",
      checkRefs: ["health"],
      inspectionCommands: ["/sandbox --json", "/permissions --json", ...CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS.filter((command) => command.startsWith("/permissions ")), CHAT_SETUP_CHECK_COMMAND, CHAT_SETUP_VERIFY_COMMAND, "/health --json", "/doctor --json", "/debug --json"],
      workflowCommands: ["/approve <prefix>", "/approve revoke <prefix>", "/sandbox-add-read-dir <path>"],
      evidence: [`health=${input.healthStatus}`, `preactionDeny=${input.preactionDeny ? "on" : "off"}`]
    }),
    group({
      id: "session-handoff",
      label: "Sessions and handoff",
      checkRefs: ["handoff"],
      inspectionCommands: ["/status --json", "/sessions --json", "/recap --json", "/summary --json", "/handoff next --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/copy-context --json", "/handoff --json"],
      workflowCommands: ["/resume <session-id>", "/fork --json", "/archive --json", "/delete confirm --json"],
      evidence: [`userTurns=${input.userTurns}`, `historyMessages=${input.historyMessages}`]
    })
  ];
  const wired = groups.filter((group) => group.wired).length;
  const ready = groups.filter((group) => group.status === "ready").length;
  const available = groups.filter((group) => group.status === "available").length;
  const needsAction = groups.filter((group) => group.status === "needs-action").length;
  const missing = groups.length - wired;
  const wiringStatus: ChatM1ReadinessRouteCoverageWiringStatus = wired === groups.length
    ? "wired"
    : wired === 0
      ? "missing"
      : "partial";
  const sessionStatus: ChatM1ReadinessRouteCoverageSessionStatus = needsAction > 0 ? "needs-action" : "ready";
  const sessionBlockers = groups
    .filter((group) => group.status === "needs-action")
    .map((group) => group.id);
  const next = needsAction > 0
    ? dedupe(groups.filter((group) => group.status === "needs-action").flatMap((group) => group.inspectionCommands.slice(0, 2))).slice(0, 6)
    : ["/components --json", "/framework --json", "/commands --json", "/capabilities --json", "/health --json"];
  const releaseManifest = buildChatM1ComponentReleaseManifest(groups);
  const bridgeCoverage = buildChatM1RouteBridgeCoverage(groups);
  const operatorSummary = buildM1RouteCoverageOperatorSummary({
    groups,
    releaseManifest,
    bridgeCoverage,
    next
  });
  return {
    protocol: "omega-chat-m1-route-coverage/v0",
    status: needsAction > 0 ? "needs-action" : "wired",
    wiringStatus,
    sessionStatus,
    coverage: {
      wired,
      total: groups.length,
      ready,
      available,
      needsAction
    },
    wiring: {
      wired,
      missing,
      total: groups.length,
      allWired: missing === 0
    },
    sessionReadiness: {
      ready,
      available,
      needsAction,
      blockers: sessionBlockers
    },
    releaseManifest,
    bridgeCoverage,
    operatorSummary,
    workflow: buildWorkflowCockpitSummary(input.lastWorkflowReceipt),
    groups,
    safety: {
      auditOnly: true,
      deterministic: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    next,
    summary: `${wired}/${groups.length} M-1 component route groups are reachable from chat commands.`
  };
}

function buildM1SlashCommandCoverage(
  manifest: ChatM1ComponentReleaseManifest
): ChatM1SlashCommandCoverage {
  const commandRegistration = manifest.commandRegistrationProof;
  const focusedTests = manifest.focusedTestProof;
  const registrationReady = commandRegistration.status === "ready" && commandRegistration.missing === 0;
  const testsReady = focusedTests.status === "ready" && focusedTests.needsActionComponents === 0;
  const executionCoverage = buildSlashCommandExecutionCoverage(commandPaletteRecords([], { includeHidden: true }));
  const receiptValidated = executionCoverage.modelBacked.receiptValidated;
  const missingReceiptProtocols = M1_SLASH_MODEL_BACKED_RECEIPT_PROTOCOLS.filter((protocol) =>
    !receiptValidated.protocols.includes(protocol)
  );
  const receiptValidationReady = missingReceiptProtocols.length === 0;
  const releaseReady = registrationReady && testsReady && receiptValidationReady;
  const next = releaseReady
    ? ["/release run --json", "/release checklist --json", "/components --json"]
    : dedupe([
        ...(registrationReady ? [] : ["/components --json", "/commands --json"]),
        ...(testsReady ? [] : ["/components --json", "/release checklist --json"]),
        ...(receiptValidationReady ? [] : ["/commands --all --json", "/release matrix --json"]),
        "/blockers --json"
      ]);
  return {
    protocol: "omega-chat-m1-slash-command-coverage/v0",
    source: "readiness.routeCoverage.releaseManifest",
    releaseRequirement: "REL2 every slash command tested",
    status: releaseReady ? "ready" : "needs-action",
    modelBackedReceiptValidation: {
      protocol: executionCoverage.protocol,
      releaseGate: executionCoverage.releaseGate,
      sourceCommand: "/commands --all --json",
      status: receiptValidationReady ? "ready" : "needs-action",
      commands: receiptValidated.commands,
      scenarios: receiptValidated.scenarios,
      protocols: receiptValidated.protocols,
      requiredProtocols: M1_SLASH_MODEL_BACKED_RECEIPT_PROTOCOLS,
      missingProtocols: missingReceiptProtocols
    },
    commandRegistration: {
      protocol: commandRegistration.protocol,
      status: commandRegistration.status,
      source: commandRegistration.source,
      totalComponents: commandRegistration.totalComponents,
      readyComponents: commandRegistration.readyComponents,
      needsActionComponents: commandRegistration.needsActionComponents,
      expected: commandRegistration.expected,
      registered: commandRegistration.registered,
      missing: commandRegistration.missing,
      missingCommands: commandRegistration.missingCommands
    },
    focusedTests: {
      protocol: focusedTests.protocol,
      status: focusedTests.status,
      totalComponents: focusedTests.totalComponents,
      readyComponents: focusedTests.readyComponents,
      needsActionComponents: focusedTests.needsActionComponents,
      testFiles: focusedTests.testFiles
    },
    coverage: {
      registrationReady,
      testsReady,
      receiptValidationReady,
      releaseReady
    },
    next,
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildM1RouteCoverageOperatorSummary(input: {
  readonly groups: readonly ChatM1ReadinessRouteCoverageGroup[];
  readonly releaseManifest: ChatM1ComponentReleaseManifest;
  readonly bridgeCoverage: ChatM1RouteBridgeCoverage;
  readonly next: readonly string[];
}): ChatM1ReadinessRouteCoverageOperatorSummary {
  const ready = input.groups.filter((group) => group.status === "ready").map((group) => group.id);
  const available = input.groups.filter((group) => group.status === "available").map((group) => group.id);
  const needsAction = input.groups.filter((group) => group.status === "needs-action").map((group) => group.id);
  const localWiring = input.releaseManifest.localWiringAudit;
  const componentAuditCommands = CHAT_FRAMEWORK_ORGAN_COMMANDS;
  const primaryPath = needsAction.length > 0
    ? dedupe([...input.next, "/components --json", "/framework --json"])
    : [...componentAuditCommands, "/release checklist --json"];
  const nextCommand = primaryPath[0] ?? "/components --json";
  const localWiringNextCommands = dedupe(localWiring.areas.flatMap((area) => area.commands.slice(0, 1))).slice(0, 8);
  return {
    protocol: "omega-chat-m1-route-operator-summary/v0",
    status: needsAction.length > 0 ? "needs-action" : "ready",
    headline: needsAction.length > 0
      ? `${needsAction.length} component group${needsAction.length === 1 ? "" : "s"} need action before release proof`
      : `${ready.length} component groups ready and ${available.length} available for terminal chat`,
    nextCommand,
    displayNextCommand: displayChatCommandForHuman(nextCommand),
    primaryPath,
    displayPrimaryPath: primaryPath.map(displayChatCommandForHuman),
    componentAuditCommands,
    displayComponentAuditCommands: componentAuditCommands.map(displayChatCommandForHuman),
    groups: {
      ready,
      available,
      needsAction
    },
    localWiring: {
      status: localWiring.status,
      wired: localWiring.wired,
      total: localWiring.requiredAreas,
      nextCommands: localWiringNextCommands,
      displayNextCommands: localWiringNextCommands.map(displayChatCommandForHuman)
    },
    backendBoundary: {
      status: "hidden-or-manual",
      detail: input.bridgeCoverage.status === "complete"
        ? "backend-required work stays hidden/manual/not-available; local receipts are the default surface"
        : "bridge coverage needs inspection before backend-required work can stay safely hidden",
      defaultSafeSurface: "/components --json"
    },
    userValue: {
      covered: input.releaseManifest.userValueAudit.covered,
      total: input.releaseManifest.userValueAudit.total,
      summary: `${input.releaseManifest.userValueAudit.covered}/${input.releaseManifest.userValueAudit.total} components document how they help the chat user`
    },
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

const CHAT_M1_COMPONENT_FOCUSED_TEST_CATALOG: Record<string, { readonly testFiles: readonly string[]; readonly assertions: readonly string[] }> = {
  "setup-onboarding": {
    testFiles: [
      "packages/cli/src/auth-command.test.ts",
      "packages/cli/src/chat/setup-wizard.test.ts",
      "packages/cli/src/chat/setup-surface.test.ts",
      "packages/cli/src/chat/setup-progress.test.ts"
    ],
    assertions: ["omega setup project contract", "/setup apply writes reviewed config", "/setup verify and smoke receipts"]
  },
  "command-orientation": {
    testFiles: [
      "packages/cli/src/chat/command-palette.test.ts",
      "packages/cli/src/chat/help-surface.test.ts",
      "packages/cli/src/chat/readiness-surface.test.ts",
      "packages/cli/src/chat/slash-command-composition.test.ts"
    ],
    assertions: ["command palette metadata", "quickstart/help discovery", "component release manifest proof", "slash registry composition"]
  },
  "context-workflow": {
    testFiles: [
      "packages/cli/src/chat/context-surface.test.ts",
      "packages/cli/src/chat/local-workflow-surface.test.ts",
      "packages/cli/src/chat/diff-surface.ts",
      "packages/cli/src/chat/edit-diff.test.ts"
    ],
    assertions: ["context next receipts", "local workflow command policy", "diff/undo/redo review path"]
  },
  "tools-mcp-apps": {
    testFiles: [
      "packages/cli/src/chat/capability-surface.test.ts",
      "packages/cli/src/chat/mcp-bridge.test.ts",
      "packages/cli/src/chat/external-platform-surface.test.ts"
    ],
    assertions: ["capability/tool inventory", "MCP bridge receipts", "backend-only platform boundaries"]
  },
  "memory-learning": {
    testFiles: [
      "packages/cli/src/chat/memory-transparency-surface.test.ts",
      "packages/cli/src/chat/learning-workflow.test.ts",
      "packages/cli/src/chat/why-surface.test.ts"
    ],
    assertions: ["memory transparency", "learning workflow receipts", "why/audit visibility"]
  },
  "realtime-notifications": {
    testFiles: [
      "packages/cli/src/chat/realtime-surface.test.ts",
      "packages/cli/src/chat/notifications-surface.test.ts",
      "packages/cli/src/chat/terminal-setup-surface.test.ts"
    ],
    assertions: ["passive realtime status", "notification receipt safety", "terminal setup activity/actions metadata"]
  },
  "society-team": {
    testFiles: [
      "packages/cli/src/chat/team-surface.test.ts",
      "packages/cli/src/chat/background-lane-surface.test.ts",
      "packages/cli/src/chat/agent-control-surface.test.ts"
    ],
    assertions: ["team/society receipts", "background task lanes", "agent control safety"]
  },
  "safety-health": {
    testFiles: [
      "packages/cli/src/chat/safety-controls-surface.test.ts",
      "packages/cli/src/chat/health-runtime.test.ts",
      "packages/cli/src/chat/setup-surface.test.ts"
    ],
    assertions: ["permissions and sandbox controls", "health runtime summary", "setup verification safety"]
  },
  "session-handoff": {
    testFiles: [
      "packages/cli/src/chat/handoff-surface.test.ts",
      "packages/cli/src/chat/sessions-surface.test.ts",
      "packages/cli/src/chat/status-formatters.test.ts"
    ],
    assertions: ["handoff package receipts", "durable sessions", "status/handoff bridge"]
  }
};

const CHAT_M1_NON_REGISTRY_MODEL_TURN_WORKFLOW_TOKENS = new Set([
  "/correct",
  "/learn"
]);

function buildM1ComponentCommandRegistrationProof(
  group: Omit<ChatM1ReadinessRouteCoverageGroup, "status" | "release" | "wired" | "workflowCommandPolicy" | "commandRegistrationProof" | "focusedTestProof">,
  resolveSlashCommand: ChatM1ReadinessBuildInput["resolveSlashCommand"]
): ChatM1ComponentCommandRegistrationProof {
  const source: ChatM1ComponentCommandRegistrationProofSource = resolveSlashCommand === undefined
    ? "static-release-catalog"
    : "slash-registry-resolution";
  const commands = dedupe([...group.inspectionCommands, ...group.workflowCommands])
    .map((command) => {
      const token = slashToken(command);
      if (!token.startsWith("/")) {
        return { command, token, status: "not-slash-command" as const };
      }
      if (CHAT_M1_NON_REGISTRY_MODEL_TURN_WORKFLOW_TOKENS.has(token)) {
        return { command, token, status: "model-turn-workflow" as const };
      }
      const resolvedName = resolveSlashCommand === undefined
        ? isChatM1ComponentReleaseLocalSlashToken(token) ? token : undefined
        : resolveSlashCommand(command);
      if (resolvedName === undefined) {
        return { command, token, status: "missing" as const };
      }
      return { command, token, resolvedName, status: "registered" as const };
    });
  const expected = commands.filter((command) => command.status !== "not-slash-command" && command.status !== "model-turn-workflow").length;
  const registered = commands.filter((command) => command.status === "registered").length;
  const missingCommands = commands
    .filter((command) => command.status === "missing")
    .map((command) => command.command);
  return {
    protocol: "omega-chat-m1-component-command-registration-proof/v0",
    componentId: group.id,
    status: missingCommands.length === 0 && registered === expected ? "ready" : "needs-action",
    source,
    expected,
    registered,
    missing: expected - registered,
    missingCommands,
    commands,
    safety: {
      auditOnly: true,
      commandOnly: true,
      noShell: true,
      noNetwork: true,
      noWrites: true,
      noServerStart: true,
      noSecretReads: true,
      noModelTurn: true
    }
  };
}

function buildM1ComponentFocusedTestProof(componentId: string): ChatM1ComponentFocusedTestProof {
  const proof = CHAT_M1_COMPONENT_FOCUSED_TEST_CATALOG[componentId];
  return {
    protocol: "omega-chat-m1-component-focused-test-proof/v0",
    componentId,
    status: proof !== undefined && proof.testFiles.length > 0 && proof.assertions.length > 0 ? "ready" : "needs-action",
    source: "focused-test-catalog",
    testFiles: proof?.testFiles ?? [],
    assertions: proof?.assertions ?? [],
    safety: {
      auditOnly: true,
      commandOnly: true,
      noShell: true,
      noNetwork: true,
      noWrites: true,
      noServerStart: true,
      noSecretReads: true,
      noModelTurn: true
    }
  };
}

const ACCEPTANCE_RUN_ANSWER_FILE = ".omega/setup.answers.json";
const ACCEPTANCE_RUN_DRY_RUN_COMMAND = CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND;
const ACCEPTANCE_RUN_CONTEXT_FILE = "packages/cli/src/chat/readiness-surface.ts";
const ACCEPTANCE_RUN_CONTEXT_DIR = "packages/cli/src/chat";
const ACCEPTANCE_RUN_BACKGROUND_TASK = "inspect local acceptance routing";

function buildAcceptanceRunCommandQueue(
  acceptanceNeedsAction: readonly ChatM1AcceptanceRunStep[],
  acceptanceRunPreflight: ChatM1AcceptanceRunPreflight,
  acceptanceRunSteps: readonly ChatM1AcceptanceRunStep[]
): ChatM1AcceptanceRunCommandQueue {
  if (acceptanceNeedsAction.length > 0) {
    return {
      mode: "blockers",
      commands: dedupe(acceptanceRunPreflight.next),
      note: "Resolve these blocker commands before running the full M-1 acceptance runbook."
    };
  }

  const resolved = resolveAcceptanceRunCommandQueue(acceptanceRunSteps);
  return {
    mode: "runbook",
    commands: resolved.commands,
    note: "Run these literal commands in order to perform the M-1 acceptance runbook; this receipt does not run them.",
    placeholderResolution: resolved.placeholderResolution
  };
}

function resolveAcceptanceRunCommandQueue(
  steps: readonly ChatM1AcceptanceRunStep[]
): {
  readonly commands: readonly string[];
  readonly placeholderResolution: ChatM1AcceptanceRunCommandQueuePlaceholderResolution;
} {
  const commands: string[] = [];
  const omittedCommands: string[] = [];
  for (const command of steps.flatMap((step) => step.commands)) {
    const resolved = resolveAcceptanceRunCommand(command);
    if ("omit" in resolved) {
      omittedCommands.push(command);
      continue;
    }
    commands.push(resolved.command);
  }

  return {
    commands: dedupe(commands),
    placeholderResolution: {
      runnable: true,
      deduped: true,
      placeholders: acceptanceRunCommandQueuePlaceholders(),
      omittedCommands: dedupe(omittedCommands)
    }
  };
}

function resolveAcceptanceRunCommand(command: string): { readonly command: string } | { readonly omit: true } {
  if (command.includes("<id>")) {
    return { omit: true };
  }

  const resolved = command
    .replaceAll("<answers.json>", ACCEPTANCE_RUN_ANSWER_FILE)
    .replaceAll("<file>", ACCEPTANCE_RUN_CONTEXT_FILE)
    .replaceAll("<dir>", ACCEPTANCE_RUN_CONTEXT_DIR)
    .replaceAll("<task>", ACCEPTANCE_RUN_BACKGROUND_TASK)
    .replaceAll("[command]", "")
    .replace(/\s+/g, " ")
    .trim();

  if (hasUnresolvedPlaceholder(resolved)) {
    return { omit: true };
  }
  return { command: resolved };
}

function hasUnresolvedPlaceholder(command: string): boolean {
  return /<[^>]+>|\[[^\]]+\]/.test(command);
}

function acceptanceRunCommandQueuePlaceholders(): readonly ChatM1AcceptanceRunCommandQueuePlaceholder[] {
  return [
    {
      token: "<answers.json>",
      action: "resolved",
      value: ACCEPTANCE_RUN_ANSWER_FILE,
      sourceCommands: [CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "/setup bootstrap --json"],
      reason: "/setup bootstrap --write --yes --json creates the default no-secret answer file; /setup bootstrap --json remains the read-only inspect receipt."
    },
    {
      token: "<file>",
      action: "resolved",
      value: ACCEPTANCE_RUN_CONTEXT_FILE,
      sourceCommands: ["/map --json", "/context --json"],
      reason: "The flat queue uses an existing chat-layer file as editable context so /add is literal."
    },
    {
      token: "<dir>",
      action: "resolved",
      value: ACCEPTANCE_RUN_CONTEXT_DIR,
      sourceCommands: ["/map --json", "/context --json"],
      reason: "The flat queue uses the existing chat directory as read-only context so /read-only is literal."
    },
    {
      token: "[command]",
      action: "resolved",
      value: "",
      sourceCommands: ["/commands /test --json", "/setup verify --json"],
      reason: "/test accepts no argument and falls back to the configured package test command."
    },
    {
      token: "<task>",
      action: "resolved",
      value: ACCEPTANCE_RUN_BACKGROUND_TASK,
      sourceCommands: ["/workflow context-diff --json", "/acceptance --json"],
      reason: "The flat queue supplies a bounded local inspection task for the background lane."
    },
    {
      token: "<id>",
      action: "omitted",
      sourceCommands: ["/tasks --json", "/task <id> --json"],
      reason: "Background task ids are emitted at runtime; use the id from /tasks --json with the step-level /task, /cancel-task, and /merge-task commands."
    }
  ];
}

function parseReadinessArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/readiness",
    args: args.join(" ")
  };
}

function parseComponentRoutesArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean; readonly verbose: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const verbose = args.includes("--verbose");
  const extras = args.filter((arg) => arg !== "--json" && arg !== "--verbose");
  if (extras.length === 0) {
    return { ok: true, json, verbose };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/components",
    args: args.join(" ")
  };
}

function parseM1ProgressArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/progress",
    args: args.join(" ")
  };
}

function parseTodosArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/todos",
    args: args.join(" ")
  };
}

function parseM1ReleaseArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean; readonly action: "status" | "matrix" | "deployment" | "checklist" | "run" | "evidence" | "package" | "package-proof" | "package-evidence" | "notes" } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const actionArgs = args.filter((arg) => arg !== "--json");
  if (actionArgs.length === 0) {
    return { ok: true, json, action: "status" };
  }
  if (actionArgs.length === 1 && actionArgs[0] === "run") {
    return { ok: true, json, action: "run" };
  }
  if (
    actionArgs.length === 1 &&
    (actionArgs[0] === "checklist" || actionArgs[0] === "ship-checklist" || actionArgs[0] === "runbook")
  ) {
    return { ok: true, json, action: "checklist" };
  }
  if (
    actionArgs.length === 1 &&
    (actionArgs[0] === "matrix" || actionArgs[0] === "proof-matrix" || actionArgs[0] === "features" || actionArgs[0] === "feature-matrix")
  ) {
    return { ok: true, json, action: "matrix" };
  }
  if (
    actionArgs.length === 1 &&
    (actionArgs[0] === "deployment" || actionArgs[0] === "deploy" || actionArgs[0] === "deployment-readiness" || actionArgs[0] === "phase16")
  ) {
    return { ok: true, json, action: "deployment" };
  }
  if (
    actionArgs.length === 1 &&
    (actionArgs[0] === "evidence" || actionArgs[0] === "artifact" || actionArgs[0] === "proof" || actionArgs[0] === "last-run")
  ) {
    return { ok: true, json, action: "evidence" };
  }
  if (
    actionArgs.length === 1 &&
    (actionArgs[0] === "package" || actionArgs[0] === "handoff-package" || actionArgs[0] === "bundle")
  ) {
    return { ok: true, json, action: "package" };
  }
  if (
    actionArgs.length === 1 &&
    (actionArgs[0] === "package-proof" || actionArgs[0] === "handoff-proof" || actionArgs[0] === "package-run")
  ) {
    return { ok: true, json, action: "package-proof" };
  }
  if (
    actionArgs.length === 1 &&
    (actionArgs[0] === "package-evidence" || actionArgs[0] === "handoff-evidence" || actionArgs[0] === "package-artifact")
  ) {
    return { ok: true, json, action: "package-evidence" };
  }
  if (
    actionArgs.length === 1 &&
    (actionArgs[0] === "notes" || actionArgs[0] === "release-notes" || actionArgs[0] === "manifest")
  ) {
    return { ok: true, json, action: "notes" };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/release",
    args: args.join(" ")
  };
}

function parseM1ReleaseNotesArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/release-notes",
    args: args.join(" ")
  };
}

function parseM1BlockersArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/blockers",
    args: args.join(" ")
  };
}

function formatReadinessError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["--json"],
    examples: ["/readiness --json", "/m1", "/daily-driver --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json.`,
    "  Try: /readiness --json",
    ""
  ].join("\n");
}

function formatM1ReleaseError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["--json", "matrix --json", "proof-matrix --json", "features --json", "deployment --json", "deploy --json", "deployment-readiness --json", "phase16 --json", "checklist --json", "ship-checklist --json", "runbook --json", "run --json", "evidence --json", "artifact --json", "proof --json", "last-run --json", "package --json", "handoff-package --json", "bundle --json", "package-proof --json", "handoff-proof --json", "package-run --json", "package-evidence --json", "handoff-evidence --json", "package-artifact --json", "notes --json", "release-notes --json", "manifest --json"],
    examples: ["/release --json", "/release matrix --json", "/release deployment --json", "/release checklist --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/release notes --json", "/ship", "/m1-release run --json", "/release-status package --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json, matrix --json, deployment --json, checklist --json, run --json, evidence --json, package --json, package-proof --json, package-evidence --json, or notes --json.`,
    "  Try: /release --json, /release matrix --json, /release deployment --json, /release checklist --json, /release run --json, /release package-proof --json, /release package-evidence --json, or /release notes --json",
    ""
  ].join("\n");
}

function formatM1ReleaseNotesError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["--json"],
    examples: ["/release-notes --json", "/release notes --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json.`,
    "  Try: /release-notes --json or /release notes --json",
    ""
  ].join("\n");
}

function formatM1ProgressError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["--json"],
    examples: ["/progress --json", "/left", "/remaining --json", "/todo --json", "/m1-progress --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json.`,
    "  Try: /progress --json",
    ""
  ].join("\n");
}

function formatTodosError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["--json"],
    examples: ["/todos --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json.`,
    "  Try: /todos --json",
    ""
  ].join("\n");
}

function formatM1BlockersError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["--json"],
    examples: ["/blockers --json", "/blocked", "/m1-blockers --json", "/next --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json.`,
    "  Try: /blockers --json",
    ""
  ].join("\n");
}

function formatComponentRoutesError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["--verbose", "--json"],
    examples: ["/components", "/components --verbose", "/components --json", "/routes --json", "/wiring --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --verbose and --json.`,
    "  Try: /components | /components --verbose | /components --json",
    ""
  ].join("\n");
}

function dedupe(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function percent(value: number, total: number): number {
  return total > 0 ? Math.round((value / total) * 100) : 100;
}
