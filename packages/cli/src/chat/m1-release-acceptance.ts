import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { trimEdgeHyphens } from "../identifiers.js";
import type {
  ChatM1ReleasePackageProofArtifactInspectionReceipt,
  ChatM1ReleasePackageProofPersistence,
  ChatM1ReleasePackageProofReceipt,
  ChatM1ReleaseRunArtifactInspectionReceipt,
  ChatM1ReleaseRunPersistence,
  ChatM1ReleaseRunReceipt
} from "./readiness-surface.js";

type JsonRecord = Record<string, unknown>;

interface ChatM1ReleaseRunArtifactInspectionPath {
  readonly path: string;
  readonly absolutePath: string;
}

type ChatM1ReleaseRunArtifactInspectionReleaseRun =
  NonNullable<ChatM1ReleaseRunArtifactInspectionReceipt["releaseRun"]>;
type ChatM1ReleasePackageProofArtifactInspectionPackageProof =
  NonNullable<ChatM1ReleasePackageProofArtifactInspectionReceipt["packageProof"]>;

export type ChatM1ReleaseRunArtifactInspection = ChatM1ReleaseRunArtifactInspectionReceipt &
  ChatM1ReleaseRunArtifactInspectionPath & {
    readonly bytes?: number;
    readonly sha256?: string;
    readonly receiptSha256?: string;
  };
export type ChatM1ReleasePackageProofArtifactInspection = ChatM1ReleasePackageProofArtifactInspectionReceipt &
  ChatM1ReleaseRunArtifactInspectionPath & {
    readonly bytes?: number;
    readonly sha256?: string;
    readonly receiptSha256?: string;
  };

const CHAT_M1_RELEASE_RUN_ARTIFACT_PROTOCOL = "omega-chat-m1-release-run-artifact/v0";
const CHAT_M1_RELEASE_RUN_ARTIFACT_INSPECTION_PROTOCOL = "omega-chat-m1-release-run-artifact-inspection/v0";
const CHAT_M1_RELEASE_RUN_PROTOCOL = "omega-chat-m1-release-run/v0";
const CHAT_M1_RELEASE_RUN_EVIDENCE_COMMAND = "/release evidence --json";
const CHAT_M1_RELEASE_RUN_EVIDENCE_ALIASES: ChatM1ReleaseRunArtifactInspectionReceipt["aliases"] = [
  "/release artifact --json",
  "/release proof --json",
  "/release last-run --json"
];
const CHAT_M1_RELEASE_RUN_ARTIFACT_INSPECTION_SAFETY: ChatM1ReleaseRunArtifactInspectionReceipt["safety"] = {
  readOnly: true,
  writes: false,
  startsServer: false,
  readsSecrets: false,
  liveNetwork: false,
  modelTurn: false,
  outputContentIncluded: false
};
const CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_PROTOCOL = "omega-chat-m1-release-package-proof-artifact/v0";
const CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_INSPECTION_PROTOCOL = "omega-chat-m1-release-package-proof-artifact-inspection/v0";
const CHAT_M1_RELEASE_PACKAGE_PROOF_PROTOCOL = "omega-chat-m1-release-package-proof/v0";
const CHAT_M1_RELEASE_PACKAGE_PROOF_MANUAL_WORK_REF_PROTOCOL = "omega-chat-m1-release-manual-work-ref/v0";
const CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND = "/release package-proof --json";
const CHAT_M1_RELEASE_PACKAGE_EVIDENCE_COMMAND = "/release package-evidence --json";
const CHAT_M1_RELEASE_PACKAGE_EVIDENCE_ALIASES: ChatM1ReleasePackageProofArtifactInspectionReceipt["aliases"] = [
  "/release handoff-evidence --json",
  "/release package-artifact --json"
];
const CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_INSPECTION_SAFETY: ChatM1ReleasePackageProofArtifactInspectionReceipt["safety"] = {
  readOnly: true,
  writes: false,
  startsServer: false,
  readsSecrets: false,
  liveNetwork: false,
  modelTurn: false,
  outputContentIncluded: false
};

export interface ChatM1ReleaseRunArtifact {
  readonly protocol: "omega-chat-m1-release-run-artifact/v0";
  readonly command: "/release run --json";
  readonly project: string;
  readonly session: string;
  readonly receiptSha256: string;
  readonly receipt: ChatM1ReleaseRunReceipt;
}

export interface PersistChatM1ReleaseRunArtifactInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly receipt: ChatM1ReleaseRunReceipt;
}

export interface ChatM1ReleasePackageProofArtifact {
  readonly protocol: "omega-chat-m1-release-package-proof-artifact/v0";
  readonly command: "/release package-proof --json";
  readonly project: string;
  readonly session: string;
  readonly receiptSha256: string;
  readonly receipt: ChatM1ReleasePackageProofReceipt;
}

export interface PersistChatM1ReleasePackageProofArtifactInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly receipt: ChatM1ReleasePackageProofReceipt;
}

export function chatM1ReleaseRunArtifactRelativePath(projectId: string, sessionId: string): string {
  return path.posix.join(
    ".omega",
    "chat-release-runs",
    "m1-r0",
    `${artifactPathSegment(projectId)}--${artifactPathSegment(sessionId)}.json`
  );
}

export function chatM1ReleasePackageProofArtifactRelativePath(projectId: string, sessionId: string): string {
  return path.posix.join(
    ".omega",
    "chat-release-package-proofs",
    "m1-r0",
    `${artifactPathSegment(projectId)}--${artifactPathSegment(sessionId)}.json`
  );
}

export async function persistChatM1ReleaseRunArtifact(
  input: PersistChatM1ReleaseRunArtifactInput
): Promise<ChatM1ReleaseRunPersistence> {
  const artifactPath = chatM1ReleaseRunArtifactPath(input.workspaceRoot, input.projectId, input.sessionId);
  try {
    const receiptJson = stableJsonStringify({ releaseRun: input.receipt });
    const artifact: ChatM1ReleaseRunArtifact = {
      protocol: CHAT_M1_RELEASE_RUN_ARTIFACT_PROTOCOL,
      command: "/release run --json",
      project: input.projectId,
      session: input.sessionId,
      receiptSha256: sha256(receiptJson),
      receipt: input.receipt
    };
    const artifactJson = stableJsonStringify(artifact);
    await mkdir(path.dirname(artifactPath.absolutePath), { recursive: true });
    const tmpPath = `${artifactPath.absolutePath}.${process.pid}.tmp`;
    await writeFile(tmpPath, artifactJson, "utf8");
    await rename(tmpPath, artifactPath.absolutePath);
    return {
      protocol: "omega-chat-m1-release-run-persistence/v0",
      status: "persisted",
      attemptedWrite: true,
      writes: true,
      deterministic: true,
      jsonFriendly: true,
      contentIncluded: false,
      artifact: {
        protocol: "omega-chat-m1-release-run-artifact-ref/v0",
        kind: "workspace-json-file",
        path: artifactPath.path,
        absolutePath: artifactPath.absolutePath,
        sha256: sha256(artifactJson),
        bytes: Buffer.byteLength(artifactJson, "utf8"),
        receiptSha256: artifact.receiptSha256
      }
    };
  } catch (error) {
    return {
      protocol: "omega-chat-m1-release-run-persistence/v0",
      status: "failed",
      attemptedWrite: true,
      writes: false,
      deterministic: true,
      jsonFriendly: true,
      contentIncluded: false,
      path: artifactPath.path,
      absolutePath: artifactPath.absolutePath,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function persistChatM1ReleasePackageProofArtifact(
  input: PersistChatM1ReleasePackageProofArtifactInput
): Promise<ChatM1ReleasePackageProofPersistence> {
  const artifactPath = chatM1ReleasePackageProofArtifactPath(input.workspaceRoot, input.projectId, input.sessionId);
  try {
    const receiptJson = stableJsonStringify({ releasePackageProof: input.receipt });
    const artifact: ChatM1ReleasePackageProofArtifact = {
      protocol: CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_PROTOCOL,
      command: CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND,
      project: input.projectId,
      session: input.sessionId,
      receiptSha256: sha256(receiptJson),
      receipt: input.receipt
    };
    const artifactJson = stableJsonStringify(artifact);
    await mkdir(path.dirname(artifactPath.absolutePath), { recursive: true });
    const tmpPath = `${artifactPath.absolutePath}.${process.pid}.tmp`;
    await writeFile(tmpPath, artifactJson, "utf8");
    await rename(tmpPath, artifactPath.absolutePath);
    return {
      protocol: "omega-chat-m1-release-package-proof-persistence/v0",
      status: "persisted",
      attemptedWrite: true,
      writes: true,
      deterministic: true,
      jsonFriendly: true,
      contentIncluded: false,
      artifact: {
        protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0",
        kind: "workspace-json-file",
        path: artifactPath.path,
        absolutePath: artifactPath.absolutePath,
        sha256: sha256(artifactJson),
        bytes: Buffer.byteLength(artifactJson, "utf8"),
        receiptSha256: artifact.receiptSha256
      }
    };
  } catch (error) {
    return {
      protocol: "omega-chat-m1-release-package-proof-persistence/v0",
      status: "failed",
      attemptedWrite: true,
      writes: false,
      deterministic: true,
      jsonFriendly: true,
      contentIncluded: false,
      path: artifactPath.path,
      absolutePath: artifactPath.absolutePath,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function inspectChatM1ReleaseRunArtifact(input: {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
}): Promise<ChatM1ReleaseRunArtifactInspection> {
  const artifactPath = chatM1ReleaseRunArtifactPath(input.workspaceRoot, input.projectId, input.sessionId);

  try {
    const artifactBytes = await readFile(artifactPath.absolutePath);
    const artifactText = artifactBytes.toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(artifactText) as unknown;
    } catch (error) {
      return invalidChatM1ReleaseRunArtifactInspection(
        artifactPath,
        `Invalid JSON: ${errorMessage(error)}`
      );
    }

    const inspected = inspectChatM1ReleaseRunArtifactValue(parsed);
    if ("error" in inspected) {
      return invalidChatM1ReleaseRunArtifactInspection(artifactPath, inspected.error);
    }

    const receiptSha256 = isJsonRecord(parsed) && typeof parsed.receiptSha256 === "string"
      ? parsed.receiptSha256
      : sha256(stableJsonStringify({ releaseRun: inspected.receipt }));
    return {
      protocol: CHAT_M1_RELEASE_RUN_ARTIFACT_INSPECTION_PROTOCOL,
      command: CHAT_M1_RELEASE_RUN_EVIDENCE_COMMAND,
      aliases: CHAT_M1_RELEASE_RUN_EVIDENCE_ALIASES,
      sourceCommand: "/release run --json",
      status: "found",
      path: artifactPath.path,
      absolutePath: artifactPath.absolutePath,
      bytes: artifactBytes.byteLength,
      sha256: sha256(artifactBytes),
      receiptSha256,
      artifact: {
        protocol: "omega-chat-m1-release-run-artifact-ref/v0",
        kind: "workspace-json-file",
        path: artifactPath.path,
        absolutePath: artifactPath.absolutePath,
        sha256: sha256(artifactBytes),
        bytes: artifactBytes.byteLength,
        receiptSha256
      },
      contentIncluded: false,
      releaseRun: inspected.releaseRun,
      next: inspected.releaseRun.next,
      safety: CHAT_M1_RELEASE_RUN_ARTIFACT_INSPECTION_SAFETY
    };
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return {
        protocol: CHAT_M1_RELEASE_RUN_ARTIFACT_INSPECTION_PROTOCOL,
        command: CHAT_M1_RELEASE_RUN_EVIDENCE_COMMAND,
        aliases: CHAT_M1_RELEASE_RUN_EVIDENCE_ALIASES,
        sourceCommand: "/release run --json",
        status: "missing",
        path: artifactPath.path,
        absolutePath: artifactPath.absolutePath,
        artifact: {
          kind: "workspace-json-file",
          path: artifactPath.path,
          absolutePath: artifactPath.absolutePath
        },
        contentIncluded: false,
        next: ["/release run --json"],
        safety: CHAT_M1_RELEASE_RUN_ARTIFACT_INSPECTION_SAFETY
      };
    }
    return invalidChatM1ReleaseRunArtifactInspection(
      artifactPath,
      `Unable to read artifact: ${errorMessage(error)}`
    );
  }
}

export async function inspectChatM1ReleasePackageProofArtifact(input: {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
}): Promise<ChatM1ReleasePackageProofArtifactInspection> {
  const artifactPath = chatM1ReleasePackageProofArtifactPath(input.workspaceRoot, input.projectId, input.sessionId);

  try {
    const artifactBytes = await readFile(artifactPath.absolutePath);
    const artifactText = artifactBytes.toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(artifactText) as unknown;
    } catch (error) {
      return invalidChatM1ReleasePackageProofArtifactInspection(
        artifactPath,
        `Invalid JSON: ${errorMessage(error)}`
      );
    }

    const inspected = inspectChatM1ReleasePackageProofArtifactValue(parsed);
    if ("error" in inspected) {
      return invalidChatM1ReleasePackageProofArtifactInspection(artifactPath, inspected.error);
    }

    const receiptSha256 = isJsonRecord(parsed) && typeof parsed.receiptSha256 === "string"
      ? parsed.receiptSha256
      : sha256(stableJsonStringify({ releasePackageProof: inspected.receipt }));
    return {
      protocol: CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_INSPECTION_PROTOCOL,
      command: CHAT_M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
      aliases: CHAT_M1_RELEASE_PACKAGE_EVIDENCE_ALIASES,
      sourceCommand: CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND,
      status: "found",
      path: artifactPath.path,
      absolutePath: artifactPath.absolutePath,
      bytes: artifactBytes.byteLength,
      sha256: sha256(artifactBytes),
      receiptSha256,
      artifact: {
        protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0",
        kind: "workspace-json-file",
        path: artifactPath.path,
        absolutePath: artifactPath.absolutePath,
        sha256: sha256(artifactBytes),
        bytes: artifactBytes.byteLength,
        receiptSha256
      },
      packageProof: inspected.packageProof,
      contentIncluded: false,
      next: inspected.packageProof.next,
      safety: CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_INSPECTION_SAFETY
    };
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return {
        protocol: CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_INSPECTION_PROTOCOL,
        command: CHAT_M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
        aliases: CHAT_M1_RELEASE_PACKAGE_EVIDENCE_ALIASES,
        sourceCommand: CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND,
        status: "missing",
        path: artifactPath.path,
        absolutePath: artifactPath.absolutePath,
        artifact: {
          kind: "workspace-json-file",
          path: artifactPath.path,
          absolutePath: artifactPath.absolutePath
        },
        contentIncluded: false,
        next: [CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND],
        safety: CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_INSPECTION_SAFETY
      };
    }
    return invalidChatM1ReleasePackageProofArtifactInspection(
      artifactPath,
      `Unable to read artifact: ${errorMessage(error)}`
    );
  }
}

function artifactPathSegment(value: string): string {
  const segment = trimEdgeHyphens(value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-"))
    .slice(0, 80);
  return segment.length > 0 ? segment : "unknown";
}

function chatM1ReleaseRunArtifactPath(
  workspaceRoot: string,
  projectId: string,
  sessionId: string
): ChatM1ReleaseRunArtifactInspectionPath {
  const relativePath = chatM1ReleaseRunArtifactRelativePath(projectId, sessionId);
  return {
    path: relativePath,
    absolutePath: path.join(workspaceRoot, ...relativePath.split("/"))
  };
}

function chatM1ReleasePackageProofArtifactPath(
  workspaceRoot: string,
  projectId: string,
  sessionId: string
): ChatM1ReleaseRunArtifactInspectionPath {
  const relativePath = chatM1ReleasePackageProofArtifactRelativePath(projectId, sessionId);
  return {
    path: relativePath,
    absolutePath: path.join(workspaceRoot, ...relativePath.split("/"))
  };
}

function invalidChatM1ReleaseRunArtifactInspection(
  artifactPath: ChatM1ReleaseRunArtifactInspectionPath,
  error: string
): ChatM1ReleaseRunArtifactInspection {
  return {
    protocol: CHAT_M1_RELEASE_RUN_ARTIFACT_INSPECTION_PROTOCOL,
    command: CHAT_M1_RELEASE_RUN_EVIDENCE_COMMAND,
    aliases: CHAT_M1_RELEASE_RUN_EVIDENCE_ALIASES,
    sourceCommand: "/release run --json",
    status: "invalid",
    path: artifactPath.path,
    absolutePath: artifactPath.absolutePath,
    artifact: {
      kind: "workspace-json-file",
      path: artifactPath.path,
      absolutePath: artifactPath.absolutePath
    },
    error,
    contentIncluded: false,
    next: ["/release run --json"],
    safety: CHAT_M1_RELEASE_RUN_ARTIFACT_INSPECTION_SAFETY
  };
}

function invalidChatM1ReleasePackageProofArtifactInspection(
  artifactPath: ChatM1ReleaseRunArtifactInspectionPath,
  error: string
): ChatM1ReleasePackageProofArtifactInspection {
  return {
    protocol: CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_INSPECTION_PROTOCOL,
    command: CHAT_M1_RELEASE_PACKAGE_EVIDENCE_COMMAND,
    aliases: CHAT_M1_RELEASE_PACKAGE_EVIDENCE_ALIASES,
    sourceCommand: CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND,
    status: "invalid",
    path: artifactPath.path,
    absolutePath: artifactPath.absolutePath,
    artifact: {
      kind: "workspace-json-file",
      path: artifactPath.path,
      absolutePath: artifactPath.absolutePath
    },
    error,
    contentIncluded: false,
    next: [CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND],
    safety: CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_INSPECTION_SAFETY
  };
}

function inspectChatM1ReleaseRunArtifactValue(value: unknown):
  | {
      readonly receipt: ChatM1ReleaseRunReceipt;
      readonly releaseRun: ChatM1ReleaseRunArtifactInspectionReleaseRun;
    }
  | { readonly error: string } {
  if (!isJsonRecord(value)) {
    return { error: "Invalid artifact protocol: expected JSON object" };
  }
  if (value.protocol !== CHAT_M1_RELEASE_RUN_ARTIFACT_PROTOCOL) {
    return {
      error: `Invalid artifact protocol: expected ${CHAT_M1_RELEASE_RUN_ARTIFACT_PROTOCOL}`
    };
  }
  if (!isJsonRecord(value.receipt)) {
    return { error: "Invalid artifact protocol: receipt must be a JSON object" };
  }
  if (value.receipt.protocol !== CHAT_M1_RELEASE_RUN_PROTOCOL) {
    return {
      error: `Invalid release run protocol: expected ${CHAT_M1_RELEASE_RUN_PROTOCOL}`
    };
  }

  const summary = summarizeChatM1ReleaseRunReceipt(value.receipt);
  if ("error" in summary) {
    return summary;
  }

  return {
    receipt: value.receipt as unknown as ChatM1ReleaseRunReceipt,
    releaseRun: summary.releaseRun
  };
}

function inspectChatM1ReleasePackageProofArtifactValue(value: unknown):
  | {
      readonly receipt: ChatM1ReleasePackageProofReceipt;
      readonly packageProof: ChatM1ReleasePackageProofArtifactInspectionPackageProof;
    }
  | { readonly error: string } {
  if (!isJsonRecord(value)) {
    return { error: "Invalid artifact protocol: expected JSON object" };
  }
  if (value.protocol !== CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_PROTOCOL) {
    return {
      error: `Invalid artifact protocol: expected ${CHAT_M1_RELEASE_PACKAGE_PROOF_ARTIFACT_PROTOCOL}`
    };
  }
  if (!isJsonRecord(value.receipt)) {
    return { error: "Invalid artifact protocol: receipt must be a JSON object" };
  }
  if (value.receipt.protocol !== CHAT_M1_RELEASE_PACKAGE_PROOF_PROTOCOL) {
    return {
      error: `Invalid package proof protocol: expected ${CHAT_M1_RELEASE_PACKAGE_PROOF_PROTOCOL}`
    };
  }

  const summary = summarizeChatM1ReleasePackageProofReceipt(value.receipt);
  if ("error" in summary) {
    return summary;
  }

  return {
    receipt: value.receipt as unknown as ChatM1ReleasePackageProofReceipt,
    packageProof: summary.packageProof
  };
}

function summarizeChatM1ReleaseRunReceipt(receipt: JsonRecord):
  | { readonly releaseRun: ChatM1ReleaseRunArtifactInspectionReleaseRun }
  | { readonly error: string } {
  const status = enumField(receipt, "status", ["blocked", "planned", "partial", "executed"] as const);
  const proofMode = enumField(receipt, "proofMode", ["safe-default-dry-run", "command-only-dispatch"] as const);
  const executionStatus = enumField(receipt, "executionStatus", ["not-run", "partial", "executed"] as const);
  const preflightStatus = enumField(receipt, "preflightStatus", ["ready", "needs-action"] as const);
  const commandQueue = releaseRunCommandQueue(receipt.commandQueue);
  const counts = releaseRunCounts(receipt.counts);
  const evidence = releaseRunEvidenceSummary(receipt.evidence);
  const next = stringArray(receipt.next);
  const summary = typeof receipt.summary === "string" ? receipt.summary : undefined;
  if (status === undefined || proofMode === undefined || executionStatus === undefined || preflightStatus === undefined) {
    return { error: "Invalid release run protocol: missing required status fields" };
  }
  if (commandQueue === undefined) {
    return { error: "Invalid release run protocol: missing required command queue fields" };
  }
  if (counts === undefined) {
    return { error: "Invalid release run protocol: missing required count fields" };
  }
  if (evidence === undefined) {
    return { error: "Invalid release run protocol: missing required evidence fields" };
  }
  if (next === undefined || summary === undefined) {
    return { error: "Invalid release run protocol: missing required summary fields" };
  }

  return {
    releaseRun: {
      protocol: CHAT_M1_RELEASE_RUN_PROTOCOL,
      command: "/release run --json",
      status,
      proofMode,
      executionStatus,
      preflightStatus,
      commandQueue,
      counts,
      evidence,
      next,
      summary
    }
  };
}

function summarizeChatM1ReleasePackageProofReceipt(receipt: JsonRecord):
  | { readonly packageProof: ChatM1ReleasePackageProofArtifactInspectionPackageProof }
  | { readonly error: string } {
  const status = enumField(receipt, "status", ["blocked", "planned", "partial", "executed"] as const);
  const proofMode = enumField(receipt, "proofMode", ["handoff-package-dispatch", "package-not-ready", "safe-default-dry-run"] as const);
  const releasePackageStatus = enumField(receipt, "releasePackageStatus", ["ready", "needs-run", "blocked"] as const);
  const releaseRunArtifactStatus = enumField(receipt, "releaseRunArtifactStatus", ["found", "missing", "invalid"] as const);
  const commandQueue = releasePackageProofCommandQueue(receipt.commandQueue);
  const counts = releasePackageProofCounts(receipt.counts);
  const evidence = releasePackageProofEvidenceSummary(receipt.evidence);
  const manualWork = releasePackageProofManualWorkSummary(receipt.manualWork);
  const next = stringArray(receipt.next);
  const summary = typeof receipt.summary === "string" ? receipt.summary : undefined;
  if (status === undefined || proofMode === undefined || releasePackageStatus === undefined || releaseRunArtifactStatus === undefined) {
    return { error: "Invalid package proof protocol: missing required status fields" };
  }
  if (commandQueue === undefined) {
    return { error: "Invalid package proof protocol: missing required command queue fields" };
  }
  if (counts === undefined) {
    return { error: "Invalid package proof protocol: missing required count fields" };
  }
  if (evidence === undefined) {
    return { error: "Invalid package proof protocol: missing required evidence fields" };
  }
  if (receipt.manualWork !== undefined && manualWork === undefined) {
    return { error: "Invalid package proof protocol: malformed manual work fields" };
  }
  if (next === undefined || summary === undefined) {
    return { error: "Invalid package proof protocol: missing required summary fields" };
  }

  return {
    packageProof: {
      protocol: CHAT_M1_RELEASE_PACKAGE_PROOF_PROTOCOL,
      command: CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND,
      status,
      proofMode,
      releasePackageStatus,
      releaseRunArtifactStatus,
      commandQueue,
      counts,
      evidence,
      ...(manualWork !== undefined ? { manualWork } : {}),
      next,
      summary
    }
  };
}

function releaseRunCommandQueue(value: unknown): ChatM1ReleaseRunArtifactInspectionReleaseRun["commandQueue"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const mode = enumField(value, "mode", ["blockers", "runbook"] as const);
  const commands = stringArray(value.commands);
  if (mode === undefined || commands === undefined) {
    return undefined;
  }
  return { mode, commands };
}

function releasePackageProofCommandQueue(
  value: unknown
): ChatM1ReleasePackageProofArtifactInspectionPackageProof["commandQueue"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const mode = enumField(value, "mode", ["handoff-package"] as const);
  const commands = stringArray(value.commands);
  if (mode === undefined || commands === undefined) {
    return undefined;
  }
  return { mode, commands: commands as ChatM1ReleasePackageProofArtifactInspectionPackageProof["commandQueue"]["commands"] };
}

function releaseRunCounts(value: unknown): ChatM1ReleaseRunReceipt["counts"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const totalCommands = numberField(value, "totalCommands");
  const eligibleCommands = numberField(value, "eligibleCommands");
  const skippedCommands = numberField(value, "skippedCommands");
  const executedCommands = numberField(value, "executedCommands");
  if (
    totalCommands === undefined ||
    eligibleCommands === undefined ||
    skippedCommands === undefined ||
    executedCommands === undefined
  ) {
    return undefined;
  }
  return {
    totalCommands,
    eligibleCommands,
    skippedCommands,
    executedCommands
  };
}

function releasePackageProofCounts(
  value: unknown
): ChatM1ReleasePackageProofArtifactInspectionPackageProof["counts"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const totalCommands = numberField(value, "totalCommands");
  const executedCommands = numberField(value, "executedCommands");
  const blockedCommands = numberField(value, "blockedCommands");
  if (totalCommands === undefined || executedCommands === undefined || blockedCommands === undefined) {
    return undefined;
  }
  return {
    totalCommands,
    executedCommands,
    blockedCommands
  };
}

function releaseRunEvidenceSummary(value: unknown): ChatM1ReleaseRunArtifactInspectionReleaseRun["evidence"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const childReceiptCount = numberField(value, "childReceiptCount");
  const childRecordCount = numberField(value, "childRecordCount");
  const handledCommandCount = numberField(value, "handledCommandCount");
  const modelTurnRequestedCount = numberField(value, "modelTurnRequestedCount");
  const outputDigest = typeof value.outputDigest === "string" ? value.outputDigest : undefined;
  const outputContentIncluded = value.outputContentIncluded === false ? value.outputContentIncluded : undefined;
  const protocols = stringArray(value.protocols);
  const nestedProtocols = stringArray(value.nestedProtocols) ?? [];
  const recordKeys = stringArray(value.recordKeys);
  const skippedByKind = releaseRunSkippedByKind(value.skippedByKind);
  const manualCommandCount = numberField(value, "manualCommandCount");
  const summary = typeof value.summary === "string" ? value.summary : undefined;
  if (
    value.protocol !== "omega-chat-m1-release-run-evidence/v0" ||
    childReceiptCount === undefined ||
    childRecordCount === undefined ||
    handledCommandCount === undefined ||
    modelTurnRequestedCount === undefined ||
    outputDigest === undefined ||
    outputContentIncluded === undefined ||
    protocols === undefined ||
    recordKeys === undefined ||
    skippedByKind === undefined ||
    manualCommandCount === undefined ||
    summary === undefined
  ) {
    return undefined;
  }
  return {
    protocol: "omega-chat-m1-release-run-evidence/v0",
    childReceiptCount,
    childRecordCount,
    handledCommandCount,
    modelTurnRequestedCount,
    outputDigest,
    outputContentIncluded,
    protocols,
    nestedProtocols,
    recordKeys,
    skippedByKind,
    manualCommandCount,
    summary
  };
}

function releasePackageProofEvidenceSummary(
  value: unknown
): ChatM1ReleasePackageProofArtifactInspectionPackageProof["evidence"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const childReceiptCount = numberField(value, "childReceiptCount");
  const childRecordCount = numberField(value, "childRecordCount");
  const handledCommandCount = numberField(value, "handledCommandCount");
  const modelTurnRequestedCount = numberField(value, "modelTurnRequestedCount");
  const outputDigest = typeof value.outputDigest === "string" ? value.outputDigest : undefined;
  const outputContentIncluded = value.outputContentIncluded === false ? value.outputContentIncluded : undefined;
  const compactedRecords = value.compactedRecords === true ? value.compactedRecords : undefined;
  const protocols = stringArray(value.protocols);
  const nestedProtocols = stringArray(value.nestedProtocols) ?? [];
  const recordKeys = stringArray(value.recordKeys);
  const summary = typeof value.summary === "string" ? value.summary : undefined;
  if (
    value.protocol !== "omega-chat-m1-release-package-proof-evidence/v0" ||
    childReceiptCount === undefined ||
    childRecordCount === undefined ||
    handledCommandCount === undefined ||
    modelTurnRequestedCount === undefined ||
    outputDigest === undefined ||
    outputContentIncluded === undefined ||
    compactedRecords === undefined ||
    protocols === undefined ||
    recordKeys === undefined ||
    summary === undefined
  ) {
    return undefined;
  }
  return {
    protocol: "omega-chat-m1-release-package-proof-evidence/v0",
    source: "releasePackageProof.childReceipts",
    childReceiptCount,
    childRecordCount,
    handledCommandCount,
    modelTurnRequestedCount,
    outputDigest,
    outputContentIncluded,
    compactedRecords,
    protocols,
    nestedProtocols,
    recordKeys,
    summary
  };
}

function releasePackageProofManualWorkSummary(
  value: unknown
): ChatM1ReleasePackageProofArtifactInspectionPackageProof["manualWork"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const source = value.source === "releasePackage.manualWork" ? value.source : undefined;
  const command = value.command === CHAT_M1_RELEASE_PACKAGE_PROOF_COMMAND ? value.command : undefined;
  const sourceCommand = value.sourceCommand === "/release package --json" ? value.sourceCommand : undefined;
  const evidenceCommand = value.evidenceCommand === "/release evidence --json" ? value.evidenceCommand : undefined;
  const releaseRunArtifact = releasePackageProofManualWorkArtifact(value.releaseRunArtifact);
  const count = numberField(value, "count");
  const skippedByKind = releaseRunSkippedByKind(value.skippedByKind);
  const commandCount = numberField(value, "commandCount");
  const summary = typeof value.summary === "string" ? value.summary : undefined;
  const safety = releasePackageProofManualWorkSafety(value.safety);
  if (
    value.protocol !== CHAT_M1_RELEASE_PACKAGE_PROOF_MANUAL_WORK_REF_PROTOCOL ||
    source === undefined ||
    command === undefined ||
    sourceCommand === undefined ||
    evidenceCommand === undefined ||
    releaseRunArtifact === undefined ||
    count === undefined ||
    skippedByKind === undefined ||
    commandCount === undefined ||
    summary === undefined ||
    safety === undefined
  ) {
    return undefined;
  }
  return {
    protocol: CHAT_M1_RELEASE_PACKAGE_PROOF_MANUAL_WORK_REF_PROTOCOL,
    source,
    command,
    sourceCommand,
    evidenceCommand,
    releaseRunArtifact,
    count,
    skippedByKind,
    commandCount,
    summary,
    safety
  };
}

function releasePackageProofManualWorkArtifact(
  value: unknown
): NonNullable<ChatM1ReleasePackageProofArtifactInspectionPackageProof["manualWork"]>["releaseRunArtifact"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  const command = value.command === "/release evidence --json" ? value.command : undefined;
  const status = enumField(value, "status", ["found", "missing", "invalid"] as const);
  const artifactPath = typeof value.path === "string" ? value.path : undefined;
  if (command === undefined || status === undefined || artifactPath === undefined) {
    return undefined;
  }
  return {
    command,
    status,
    path: artifactPath,
    ...(typeof value.receiptSha256 === "string" ? { receiptSha256: value.receiptSha256 } : {}),
    ...(typeof value.outputDigest === "string" ? { outputDigest: value.outputDigest } : {})
  };
}

function releasePackageProofManualWorkSafety(
  value: unknown
): NonNullable<ChatM1ReleasePackageProofArtifactInspectionPackageProof["manualWork"]>["safety"] | undefined {
  if (!isJsonRecord(value)) {
    return undefined;
  }
  if (
    value.executedInReceipt !== false ||
    value.runsCommands !== false ||
    value.writes !== false ||
    value.startsServer !== false ||
    value.readsSecrets !== false ||
    value.liveNetwork !== false ||
    value.modelTurn !== false ||
    value.outputContentIncluded !== false
  ) {
    return undefined;
  }
  return {
    executedInReceipt: false,
    runsCommands: false,
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false,
    outputContentIncluded: false
  };
}

function releaseRunSkippedByKind(
  value: unknown
): ChatM1ReleaseRunArtifactInspectionReleaseRun["evidence"]["skippedByKind"] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((entry) => {
    if (!isJsonRecord(entry)) {
      return [];
    }
    const kind = enumField(entry, "kind", [
      "chat-command-only",
      "chat-interactive",
      "chat-stateful",
      "chat-command-runner",
      "background-task",
      "shell-command",
      "external-command",
      "clipboard-side-effect",
      "after-run-proof"
    ] as const);
    const count = numberField(entry, "count");
    return kind !== undefined && count !== undefined ? [{ kind, count }] : [];
  });
}

function enumField<T extends string>(record: JsonRecord, key: string, values: readonly T[]): T | undefined {
  const value = record[key];
  return typeof value === "string" && (values as readonly string[]).includes(value) ? value as T : undefined;
}

function numberField(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArray(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function stableJsonStringify(value: unknown): string {
  return `${JSON.stringify(stableJsonValue(value), null, 2)}\n`;
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const stable: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const next = stableJsonValue(record[key]);
      if (next !== undefined) {
        stable[key] = next;
      }
    }
    return stable;
  }
  return value;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
