import { existsSync, statSync } from "node:fs";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileAgentReleaseRegistry,
  FileWorkflowRunStore,
  agentBuilderFirstRunEvidencePacketToJson,
  agentBuilderFirstRunReceiptRefs,
  checkFrameworkBundleFiles,
  createAgentBuilderFirstRunReceiptEvidence,
  emptyAgentBuilderFirstRunEvidencePacket,
  parseAgentSpec,
  parseAgentBuilderFirstRunEvidencePacket,
  parseAgentWorkflow,
  parseEvalSuite,
  parseFrameworkBundleManifest,
  parseSimulationScenario,
  validateAgentSpec,
  validateAgentWorkflow,
  type AgentBuilderFirstRunEvidencePacket,
  type AgentBuilderFirstRunLifecycleStage,
  type AgentBuilderFirstRunPostureItem,
  type AgentBuilderFirstRunProof,
  type AgentBuilderFirstRunReceiptEvidence,
  type AgentBuilderFirstRunReceiptSet,
  type AgentSpec,
  type AgentWorkflow,
  type EvalSuite,
  type FrameworkBundleCheckFile,
  type FrameworkBundleCheckResult,
  type JsonObject,
  type SandboxNetworkNoneHostInput,
  type SimulationScenario
} from "@omega/core";
import { checkFirstRunCredential, firstRunChecksSummary, type FirstRunCheckStatus, type FirstRunChecksSummary } from "./first-run-checks.js";
import { checkFirstRunPrerequisites, formatFirstRunPrerequisites } from "./first-run-prerequisites.js";
import { chooseInitSandboxForHost } from "./init-sandbox-host.js";

export interface FirstRunCommandIo {
  readonly stdout?: {
    write(chunk: string): void;
  };
  readonly stderr?: {
    write(chunk: string): void;
  };
  /**
   * Test seam: the host's network-"none" probes (the confinement probe's and Docker's), as `omega init` takes
   * them (`InitCommandIo.sandboxNetworkHost`). Unset, `omega first-run status` asks this host, as `omega init` does.
   */
  readonly sandboxNetworkHost?: SandboxNetworkNoneHostInput;
}

export type FirstRunArtifactState = "present" | "missing" | "invalid";
export type FirstRunItemState = "ready" | "blocked" | "complete";
export type FirstRunStatusState = "ready" | "in_progress" | "blocked" | "complete";

export interface FirstRunArtifactStatus {
  readonly id: "first-run" | "evidence" | "agent" | "workflow" | "eval" | "simulation" | "framework";
  readonly path: string;
  readonly state: FirstRunArtifactState;
  readonly summary: string;
}

export type FirstRunReceiptEvidence = AgentBuilderFirstRunReceiptEvidence;
export type FirstRunReceiptSet = AgentBuilderFirstRunReceiptSet;
export type FirstRunEvidencePacket = AgentBuilderFirstRunEvidencePacket;

/**
 * How an item's evaluation now differs from the verdict `omega init` recorded for it. A recorded `blocked` that is
 * no longer blocked, a recorded `ready` that is now `blocked`, and any item that is now `complete` (a credential
 * added, a trace recorded, the proof gates run, a release made) differ. A recorded `needs_review` that is `ready`
 * or `blocked` does not: the review is still open, and `missing` says what it needs.
 */
export interface FirstRunItemChange {
  /** What `omega init` recorded: the item's `status` in `.omega/first-run.json`. */
  readonly recorded: AgentBuilderFirstRunPostureItem["status"];
  /** What this evaluation found: the item's `state`. */
  readonly now: FirstRunItemState;
  /** Why: the host's answer for the sandbox, otherwise the checks that passed or what is missing. */
  readonly reason: string;
}

export interface FirstRunItemStatus {
  readonly id: string;
  readonly kind: AgentBuilderFirstRunPostureItem["kind"];
  readonly label: string;
  /** The verdict `omega init` recorded for this item: its `status` in `.omega/first-run.json`. */
  readonly postureStatus: AgentBuilderFirstRunPostureItem["status"];
  /**
   * This item's state (`ready`: nothing blocks it; `complete`; `blocked`). A recorded `blocked` is `blocked` and a
   * recorded `ready` is `ready`; a recorded `needs_review` is `ready`, or `blocked` while `missing` lists what its
   * review still needs. Where this evaluation finds otherwise, `change` says what `omega init` recorded and why.
   */
  readonly state: FirstRunItemState;
  /**
   * This evaluation's verdict in `omega init`'s terms, the one the summary counts: `ready` where its check passed (`complete`, or `ready` where `omega init` did not leave it to review), `needs_review` where that review is still open (`ready`, not yet `complete`; the text prints it `to review`), `blocked` where it is `blocked`.
   */
  readonly checkStatus: FirstRunCheckStatus;
  /** What `omega init` recorded about the item: for a refused sandbox, the refusal and its short reason. */
  readonly detail: string;
  readonly evidence?: string;
  /** The next step: what `omega init` recorded (for a refused sandbox, `Fix: ...`), or this host's fix where it now refuses. */
  readonly next: string;
  readonly command?: string;
  readonly checks: readonly string[];
  readonly missing: readonly string[];
  readonly receiptRefs?: readonly string[];
  /** Present where this evaluation differs from the verdict `omega init` recorded ({@link FirstRunItemChange}). */
  readonly change?: FirstRunItemChange;
  /** Present on a blocked credential item when saved names were ignored on read: how many (never which), and what to do. */
  readonly notice?: string;
}

/** The verdicts `.omega/first-run.json` holds, counted and worded as `omega init`'s `First-run checks:` line ({@link FirstRunChecksSummary}): `readyItems` it recorded `ready`, `reviewItems` `needs_review`, `blockedItems` `blocked`. */
export type FirstRunRecordedSummary = FirstRunChecksSummary;

export interface FirstRunLifecycleStageStatus {
  readonly id: AgentBuilderFirstRunLifecycleStage["id"];
  readonly label: string;
  readonly owner: string;
  readonly objective: string;
  readonly entry: string;
  readonly evidence: string;
  readonly exit: string;
  readonly postureStatus: AgentBuilderFirstRunLifecycleStage["status"];
  readonly state: FirstRunItemState;
  readonly next: string;
  readonly command?: string;
  readonly itemIds: readonly string[];
  /** Linked items whose check passed ({@link FirstRunItemStatus.checkStatus} `ready`), the rule of the status summary. */
  readonly readyItems: number;
  readonly completedItems: number;
  readonly blockedItems: number;
  readonly missing: readonly string[];
  readonly receiptRefs?: readonly string[];
}

export interface FirstRunStatusResult {
  readonly action: "first-run.status";
  readonly targetDir: string;
  readonly firstRunPath: string;
  readonly evidencePath: string;
  readonly state: FirstRunStatusState;
  /** The setup progress `omega init` recorded (`.omega/first-run.json`'s `score`). */
  readonly score: number;
  /** Items whose check passed ({@link FirstRunItemStatus.checkStatus} `ready`), the rule of `omega init`'s `First-run checks:` line; an item still to review, or blocked, is not counted. */
  readonly readyItems: number;
  /** Items still to review (`checkStatus` `needs_review`). */
  readonly reviewItems: number;
  readonly completedItems: number;
  readonly blockedItems: number;
  readonly totalItems: number;
  /** The first line's count and names, worded as `omega init`'s `First-run checks:` line: `<ready> of <total> ready; to review: <labels>; blocked: <labels>`. */
  readonly summary: string;
  /** What `omega init` recorded, as its `First-run checks:` line printed it. */
  readonly recorded: FirstRunRecordedSummary;
  /** Items whose evaluation differs from what `omega init` recorded; each carries `change`. */
  readonly changedItems: number;
  readonly nextItemId?: string;
  readonly nextCommand?: string;
  readonly artifacts: readonly FirstRunArtifactStatus[];
  readonly items: readonly FirstRunItemStatus[];
  readonly lifecycle: readonly FirstRunLifecycleStageStatus[];
  readonly receipts: FirstRunReceiptSet;
  readonly frameworkCheck?: FrameworkBundleCheckResult;
}

export interface FirstRunEvidenceUpdateResult {
  readonly action: "first-run.evidence";
  readonly targetDir: string;
  readonly evidencePath: string;
  readonly evidence: FirstRunEvidencePacket;
  readonly attached: {
    readonly availableSecrets: readonly string[];
    readonly receiptRefs: readonly string[];
  };
}

interface JsonProbe<T> {
  readonly id: FirstRunArtifactStatus["id"];
  readonly path: string;
  readonly state: FirstRunArtifactState;
  readonly summary: string;
  readonly value?: T;
}

interface FirstRunProofOutcome {
  readonly passed: boolean;
  readonly status: string;
}

interface FirstRunStatusContext {
  readonly targetDir: string;
  readonly firstRunPath: string;
  readonly firstRun: AgentBuilderFirstRunProof;
  readonly evidencePath: string;
  readonly evidence: JsonProbe<FirstRunEvidencePacket>;
  readonly agent: JsonProbe<AgentSpec>;
  readonly workflow: JsonProbe<AgentWorkflow>;
  readonly evalSuite: JsonProbe<EvalSuite>;
  readonly simulation: JsonProbe<SimulationScenario>;
  readonly evalResult: FirstRunProofOutcome | undefined;
  readonly simulationResult: FirstRunProofOutcome | undefined;
  readonly framework: JsonProbe<unknown>;
  readonly frameworkCheck?: FrameworkBundleCheckResult;
  /** The host seam for the sandbox item's network-"none" check; unset asks this host. */
  readonly sandboxNetworkHost?: SandboxNetworkNoneHostInput;
}

interface FirstRunEvidenceUpdate {
  readonly availableSecrets: readonly string[];
  readonly workflowRunRefs: readonly string[];
  readonly evalResultRefs: readonly string[];
  readonly simulationResultRefs: readonly string[];
  readonly releaseRefs: readonly string[];
  readonly receiptRefs: readonly string[];
}

export async function firstRunCommand(args: readonly string[], io: FirstRunCommandIo = {}): Promise<number> {
  const command = args[0];
  if (!command || command === "help" || command === "--help") {
    printFirstRunHelp(io);
    return 0;
  }

  if (command === "preflight" || command === "prerequisites") {
    return firstRunPreflight(args.slice(1), io);
  }

  if (command === "status" || command === "check") {
    return firstRunStatus(args.slice(1), io);
  }

  if (command === "evidence" || command === "attach") {
    return firstRunEvidence(args.slice(1), io);
  }

  if (command.startsWith("--")) {
    return firstRunStatus(args, io);
  }

  throw new Error(`Unknown first-run command: ${maskEchoedSpan(command)}`); // boundary-strength first
}

function firstRunPreflight(args: readonly string[], io: FirstRunCommandIo): number {
  const pythonCommand = valueAfter(args, "--python-command");
  const result = checkFirstRunPrerequisites({
    source: hasFlag(args, "--source"),
    python: hasFlag(args, "--python") || hasFlag(args, "--python-client"),
    ...(pythonCommand === undefined ? {} : { pythonCommand }),
    ...(io.sandboxNetworkHost === undefined ? {} : { sandboxNetworkHost: io.sandboxNetworkHost })
  });
  if (hasFlag(args, "--json")) {
    writeOut(io, `${JSON.stringify(result, null, 2)}\n`);
  } else {
    writeOut(io, formatFirstRunPrerequisites(result));
  }
  return result.ok ? 0 : 1;
}

async function firstRunStatus(args: readonly string[], io: FirstRunCommandIo): Promise<number> {
  refuseSecretArguments(args);
  const explicitDir = valueAfter(args, "--dir");
  const explicitFirstRunPath = valueAfter(args, "--file") ?? valueAfter(args, "--first-run");
  const firstRunPath = path.resolve(explicitFirstRunPath ?? path.join(path.resolve(explicitDir ?? "."), ".omega/first-run.json"));
  const targetDir = path.resolve(explicitDir ?? inferTargetDir(firstRunPath));
  refuseSecretPaths([firstRunPath, targetDir]);
  const evidencePath = resolveTargetPath(targetDir, valueAfter(args, "--evidence") ?? ".omega/first-run-evidence.json");
  if (!artifactExists(firstRunPath)) {
    return printFirstRunMissing(firstRunPath, hasFlag(args, "--json"), io);
  }
  const frameworkPath = valueAfter(args, "--framework") === undefined
    ? await findFrameworkManifestPath(targetDir)
    : resolveTargetPath(targetDir, valueAfter(args, "--framework")!);
  const context = await loadFirstRunStatusContext({
    targetDir,
    firstRunPath,
    evidencePath,
    specPath: resolveTargetPath(targetDir, valueAfter(args, "--spec") ?? "omega.agent.json"),
    workflowPath: resolveTargetPath(targetDir, valueAfter(args, "--workflow") ?? "omega.workflow.json"),
    evalPath: resolveTargetPath(targetDir, valueAfter(args, "--eval") ?? "omega.eval.json"),
    simulationPath: resolveTargetPath(targetDir, valueAfter(args, "--simulation") ?? "omega.simulation.json"),
    ...(frameworkPath === undefined ? {} : { frameworkPath })
  });
  const result = createFirstRunStatusResult({
    ...context,
    ...(io.sandboxNetworkHost === undefined ? {} : { sandboxNetworkHost: io.sandboxNetworkHost })
  });
  printFirstRunStatus(result, hasFlag(args, "--json"), io);
  if (hasFlag(args, "--require-complete")) {
    return result.state === "complete" ? 0 : 1;
  }
  return result.blockedItems === 0 ? 0 : 1;
}

async function firstRunEvidence(args: readonly string[], io: FirstRunCommandIo): Promise<number> {
  // The --secret and ref refusals first (they say what each flag takes), then any other argument shaped like a secret,
  // then the resolved paths: nothing is read or written, and nothing is printed back, before all three pass.
  const update = firstRunEvidenceUpdateFromArgs(args);
  refuseSecretArguments(args);
  const explicitDir = valueAfter(args, "--dir");
  const targetDir = path.resolve(explicitDir ?? ".");
  const evidencePath = resolveTargetPath(targetDir, valueAfter(args, "--evidence") ?? ".omega/first-run-evidence.json");
  refuseSecretPaths([targetDir, evidencePath]);
  const existing = await loadFirstRunEvidencePacket(evidencePath);
  const next = await resolveFirstRunEvidencePacket(applyFirstRunEvidenceUpdate(existing, update), targetDir);
  await mkdir(path.dirname(evidencePath), { recursive: true });
  await writeFile(evidencePath, `${JSON.stringify(agentBuilderFirstRunEvidencePacketToJson(next), null, 2)}\n`, "utf8");
  const result: FirstRunEvidenceUpdateResult = {
    action: "first-run.evidence",
    targetDir,
    evidencePath,
    evidence: next,
    attached: {
      availableSecrets: update.availableSecrets,
      receiptRefs: update.receiptRefs
    }
  };
  printFirstRunEvidenceUpdate(result, hasFlag(args, "--json"), io);
  return 0;
}

async function loadFirstRunStatusContext(input: {
  readonly targetDir: string;
  readonly firstRunPath: string;
  readonly evidencePath: string;
  readonly specPath: string;
  readonly workflowPath: string;
  readonly evalPath: string;
  readonly simulationPath: string;
  readonly frameworkPath?: string;
}): Promise<FirstRunStatusContext> {
  const firstRun = parseFirstRunProof(await readJsonFileMaskingErrors(input.firstRunPath));
  const [evidence, agent, workflow, evalSuite, simulation, evalResult, simulationResult] = await Promise.all([
    readParsedJsonArtifact("evidence", input.evidencePath, (value) => withoutSecretShapes(parseAgentBuilderFirstRunEvidencePacket(value))),
    readParsedJsonArtifact("agent", input.specPath, parseAgentArtifact),
    readParsedJsonArtifact("workflow", input.workflowPath, parseWorkflowArtifact),
    readParsedJsonArtifact("eval", input.evalPath, parseEvalSuite),
    readParsedJsonArtifact("simulation", input.simulationPath, parseSimulationScenario),
    readFirstRunProofOutcome(path.join(input.targetDir, ".omega/eval-result.json")),
    readFirstRunProofOutcome(path.join(input.targetDir, ".omega/simulation-result.json"))
  ]);
  const framework = input.frameworkPath === undefined
    ? missingJsonArtifact("framework", path.join(input.targetDir, ".omega/framework/*/omega.framework.json"), "No framework manifest found.")
    : await readParsedJsonArtifact("framework", input.frameworkPath, parseFrameworkBundleManifest);
  const frameworkCheck = framework.value === undefined || input.frameworkPath === undefined
    ? undefined
    : await checkFrameworkManifest(input.frameworkPath, framework.value);
  return {
    targetDir: input.targetDir,
    firstRunPath: input.firstRunPath,
    firstRun,
    evidencePath: input.evidencePath,
    evidence,
    agent,
    workflow,
    evalSuite,
    simulation,
    evalResult,
    simulationResult,
    framework,
    ...(frameworkCheck === undefined ? {} : { frameworkCheck })
  };
}

function createFirstRunStatusResult(context: FirstRunStatusContext): FirstRunStatusResult {
  // Each item reports what omega init recorded; a fresh evaluation shows only where it differs, and why.
  const items = context.firstRun.items.map((item) => reconcileWithRecorded(item, evaluateFirstRunItem(item, context)));
  const lifecycle = evaluateFirstRunLifecycle(context.firstRun.lifecycle ?? [], items);
  const receipts = context.evidence.value?.receipts ?? emptyAgentBuilderFirstRunEvidencePacket().receipts;
  const checks = firstRunChecksSummary(items.map((item) => ({ status: item.checkStatus, label: item.label })));
  const blockedItems = checks.blockedItems;
  const completedItems = items.filter((item) => item.state === "complete").length;
  const executionCompletedItems = items.filter((item) => item.state === "complete" && item.id !== "model-credential").length;
  const nextItem = items.find((item) => item.state === "blocked") ?? items.find((item) => item.state === "ready");
  const state: FirstRunStatusState = blockedItems > 0
    ? "blocked"
    : completedItems === items.length
      ? "complete"
      : executionCompletedItems > 0
        ? "in_progress"
        : "ready";
  return {
    action: "first-run.status",
    targetDir: context.targetDir,
    firstRunPath: context.firstRunPath,
    evidencePath: context.evidencePath,
    state,
    score: context.firstRun.score,
    readyItems: checks.readyItems,
    reviewItems: checks.reviewItems,
    completedItems,
    blockedItems,
    totalItems: checks.totalItems,
    summary: checks.summary,
    recorded: firstRunChecksSummary(context.firstRun.items),
    changedItems: items.filter((item) => item.change !== undefined).length,
    ...(nextItem === undefined ? {} : {
      nextItemId: nextItem.id,
      ...(nextItem.command === undefined ? {} : { nextCommand: nextItem.command })
    }),
    artifacts: [
      { id: "first-run", path: context.firstRunPath, state: "present", summary: `${context.firstRun.items.length} posture item(s).` },
      artifactStatus(context.evidence),
      artifactStatus(context.agent),
      artifactStatus(context.workflow),
      artifactStatus(context.evalSuite),
      artifactStatus(context.simulation),
      artifactStatus(context.framework)
    ],
    items,
    lifecycle,
    receipts,
    ...(context.frameworkCheck === undefined ? {} : { frameworkCheck: context.frameworkCheck })
  };
}

async function loadFirstRunEvidencePacket(evidencePath: string): Promise<FirstRunEvidencePacket> {
  try {
    return withoutSecretShapes(parseAgentBuilderFirstRunEvidencePacket(await readJsonFile(evidencePath)));
  } catch (error) {
    if (isMissingFileError(error)) {
      return emptyAgentBuilderFirstRunEvidencePacket();
    }
    // A file that does not parse is quoted in the parser's message; mask it as the status summary is.
    throw new Error(maskSecretShapes(errorMessage(error)));
  }
}

function firstRunEvidenceUpdateFromArgs(args: readonly string[]): FirstRunEvidenceUpdate {
  refuseSecretFlagEqualsForm(args);
  const availableSecrets = uniqueStrings([
    ...valuesAfter(args, "--secret"),
    ...valuesAfter(args, "--available-secret")
  ].map((item) => item.trim()).filter(Boolean));
  const invalidSecrets = availableSecrets.filter((ref) => !isFirstRunSecretName(ref));
  if (invalidSecrets.length > 0) {
    // Never print the argument back: someone who passed the key itself would see it in the terminal or a CI log.
    throw new Error(
      `First-run evidence: ${String(invalidSecrets.length)} --secret/--available-secret ` +
        `${invalidSecrets.length === 1 ? "argument fails" : "arguments fail"} the variable-name checks (not shown), so nothing is recorded. ` +
        `Put the key in an upper-case variable such as OMEGA_MODEL_API_KEY and pass its name, not the key. ` +
        `Names must start with an upper-case letter, use only upper-case letters, digits and underscores, and contain at most 128 characters. ` +
        `Avoid known key shapes and underscore-separated runs of 16 or more characters mixing letters and digits.`
    );
  }
  const workflowRunRefs = uniqueStrings([...valuesAfter(args, "--workflow-run"), ...valuesAfter(args, "--trace")]);
  const evalResultRefs = uniqueStrings([...valuesAfter(args, "--eval-result"), ...valuesAfter(args, "--eval")]);
  const simulationResultRefs = uniqueStrings([...valuesAfter(args, "--simulation-result"), ...valuesAfter(args, "--simulation")]);
  const releaseRefs = uniqueStrings([...valuesAfter(args, "--release"), ...valuesAfter(args, "--release-record")]);
  const receiptRefs = uniqueStrings([...workflowRunRefs, ...evalResultRefs, ...simulationResultRefs, ...releaseRefs]);
  const secretShapedRefs = receiptRefs.filter(looksLikeSecretArgument);
  if (secretShapedRefs.length > 0) {
    throw new Error(
      `First-run evidence refs are file paths or run, trace or release ids, not secret values: ${String(secretShapedRefs.length)} ` +
        `${secretShapedRefs.length === 1 ? "ref looks" : "refs look"} like a secret (not shown), so nothing was recorded.`
    );
  }
  if (availableSecrets.length === 0 && receiptRefs.length === 0) {
    throw new Error("Provide at least one evidence ref: --secret, --workflow-run, --eval-result, --simulation-result, or --release.");
  }
  return {
    availableSecrets,
    workflowRunRefs,
    evalResultRefs,
    simulationResultRefs,
    releaseRefs,
    receiptRefs
  };
}

function applyFirstRunEvidenceUpdate(packet: FirstRunEvidencePacket, update: FirstRunEvidenceUpdate): FirstRunEvidencePacket {
  return {
    availableSecrets: uniqueStrings([...packet.availableSecrets, ...update.availableSecrets]),
    receipts: {
      workflowRun: appendFirstRunReceiptRefs(packet.receipts.workflowRun, update.workflowRunRefs),
      evalResult: appendFirstRunReceiptRefs(packet.receipts.evalResult, update.evalResultRefs),
      simulationResult: appendFirstRunReceiptRefs(packet.receipts.simulationResult, update.simulationResultRefs),
      release: appendFirstRunReceiptRefs(packet.receipts.release, update.releaseRefs)
    }
  };
}

function appendFirstRunReceiptRefs(receipt: FirstRunReceiptEvidence, refs: readonly string[]): FirstRunReceiptEvidence {
  const evidenceRefs = uniqueStrings([...receipt.evidenceRefs, ...refs.map((ref) => ref.trim()).filter(Boolean)]);
  if (evidenceRefs.length === 0) {
    return receipt;
  }
  return { ...receipt, evidenceRefs };
}

type FirstRunReceiptKind = keyof FirstRunReceiptSet;

/**
 * Every ref is re-resolved on each `evidence` call. Workflow and development-release receipts
 * record existence milestones. Eval and simulation receipts instead require a successful result
 * verdict: finding a file is not proof that it passed. One successful ref can satisfy a receipt;
 * other failed or unverified refs remain in its summary.
 */
async function resolveFirstRunEvidencePacket(packet: FirstRunEvidencePacket, targetDir: string): Promise<FirstRunEvidencePacket> {
  return {
    availableSecrets: packet.availableSecrets,
    receipts: {
      workflowRun: await resolveFirstRunReceipt("workflowRun", packet.receipts.workflowRun, targetDir),
      evalResult: await resolveFirstRunReceipt("evalResult", packet.receipts.evalResult, targetDir),
      simulationResult: await resolveFirstRunReceipt("simulationResult", packet.receipts.simulationResult, targetDir),
      release: await resolveFirstRunReceipt("release", packet.receipts.release, targetDir)
    }
  };
}

async function resolveFirstRunReceipt(
  kind: FirstRunReceiptKind,
  receipt: FirstRunReceiptEvidence,
  targetDir: string
): Promise<FirstRunReceiptEvidence> {
  if (receipt.evidenceRefs.length === 0) {
    return receipt;
  }
  const verified: string[] = [];
  const unverified: string[] = [];
  const invalid: string[] = [];
  const failed: { readonly ref: string; readonly status: string }[] = [];
  for (const ref of receipt.evidenceRefs) {
    if (!await firstRunRefExists(kind, ref, targetDir)) {
      unverified.push(ref);
    } else if (kind === "evalResult" || kind === "simulationResult") {
      const outcome = await readFirstRunProofOutcome(resolveTargetPath(targetDir, ref));
      if (outcome === undefined) {
        invalid.push(ref);
      } else if (outcome.passed) {
        verified.push(ref);
      } else {
        failed.push({ ref, status: outcome.status });
      }
    } else {
      verified.push(ref);
    }
  }
  const primaryRef = verified[0] ?? failed[0]?.ref ?? receipt.evidenceRefs[0]!;
  const summary = [
    ...(unverified.length > 0 ? [`not found locally: ${unverified.join(", ")} (${firstRunRefLookupDescription(kind)})`] : []),
    ...(invalid.length > 0 ? [`no readable result verdict: ${invalid.join(", ")}`] : []),
    ...(failed.length > 0 ? [`results not passed: ${failed.map((result) => `${result.ref} (${result.status})`).join(", ")}`] : [])
  ].join("; ");
  return {
    passed: verified.length > 0,
    status: verified.length > 0 ? "complete" : failed[0]?.status ?? "unverified",
    ref: primaryRef,
    evidenceRef: primaryRef,
    evidenceRefs: receipt.evidenceRefs,
    ...(summary ? { summary } : {})
  };
}

/**
 * Where a ref is looked up. Every kind accepts a path to an existing file (relative to --dir); a
 * workflow run also resolves by run id or trace id in .omega/workflow-runs.json, and a release by
 * its id in .omega/releases.json. `omega eval` and `omega simulate` keep no result store, so their
 * results are attached as files (for example `omega eval ... --json > .omega/results/eval.json`).
 */
async function firstRunRefExists(kind: FirstRunReceiptKind, ref: string, targetDir: string): Promise<boolean> {
  // A file, not merely a path: `.` or `.omega` exist but are not a result.
  if (statSync(resolveTargetPath(targetDir, ref), { throwIfNoEntry: false })?.isFile() === true) {
    return true;
  }
  try {
    if (kind === "workflowRun") {
      const records = await new FileWorkflowRunStore(path.join(targetDir, ".omega/workflow-runs.json")).list();
      return records.some((record) => record.id === ref || record.traceId === ref);
    }
    if (kind === "release") {
      return (await new FileAgentReleaseRegistry(path.join(targetDir, ".omega/releases.json")).getRelease(ref)) !== undefined;
    }
  } catch {
    // An unreadable store cannot vouch for the ref; it stays unverified.
    return false;
  }
  return false;
}

/** Read only a result verdict, never treating arbitrary JSON or file existence as a pass. */
async function readFirstRunProofOutcome(filePath: string): Promise<FirstRunProofOutcome | undefined> {
  try {
    if (statSync(filePath, { throwIfNoEntry: false })?.isFile() !== true) {
      return undefined;
    }
    const parsed = await readJsonFile(filePath);
    if (!isJsonObject(parsed)) {
      return undefined;
    }
    // Own fields only: a verdict or status that only Object.prototype holds is not this file's.
    const value = ownCopy(parsed);
    const result = isJsonObject(value.result) ? ownCopy(value.result) : undefined;
    // Match inline first-run evidence: an explicit verdict takes precedence over status text.
    const passed = typeof value.passed === "boolean"
      ? value.passed
      : result !== undefined && typeof result.passed === "boolean"
        ? result.passed
        : undefined;
    if (passed !== undefined) {
      return { passed, status: passed ? "complete" : "failed" };
    }
    if (typeof value.status === "string" && value.status.trim()) {
      const receipt = createAgentBuilderFirstRunReceiptEvidence({ status: value.status });
      return {
        passed: receipt.passed,
        status: receipt.passed ? "complete" : maskSecretShapes(value.status.trim())
      };
    }
  } catch {
    // Missing, unreadable or malformed results cannot vouch for a proof. Do not echo file contents.
  }
  return undefined;
}

function firstRunRefLookupDescription(kind: FirstRunReceiptKind): string {
  if (kind === "workflowRun") {
    return "looked for a file or a run/trace id in .omega/workflow-runs.json";
  }
  if (kind === "release") {
    return "looked for a file or a release id in .omega/releases.json";
  }
  return "looked for a result file";
}

function evaluateFirstRunLifecycle(
  lifecycle: readonly AgentBuilderFirstRunLifecycleStage[],
  items: readonly FirstRunItemStatus[]
): readonly FirstRunLifecycleStageStatus[] {
  const itemById = new Map(items.map((item) => [item.id, item]));
  return lifecycle.map((stage) => {
    const linkedItems = stage.itemIds.map((id) => itemById.get(id)).filter((item): item is FirstRunItemStatus => item !== undefined);
    const missingLinkedItems = stage.itemIds.filter((id) => !itemById.has(id)).map((id) => `${id} first-run item`);
    const blockedItems = linkedItems.filter((item) => item.state === "blocked");
    const completedItems = linkedItems.filter((item) => item.state === "complete");
    const passedItems = linkedItems.filter((item) => item.checkStatus === "ready");
    const receiptRefs = uniqueStrings(linkedItems.flatMap((item) => item.receiptRefs ?? []));
    const state: FirstRunItemState = blockedItems.length > 0 || missingLinkedItems.length > 0 || stage.status === "blocked"
      ? "blocked"
      : linkedItems.length > 0 && completedItems.length === linkedItems.length
        ? "complete"
        : "ready";
    return {
      id: stage.id,
      label: stage.label,
      owner: stage.owner,
      objective: stage.objective,
      entry: stage.entry,
      evidence: stage.evidence,
      exit: stage.exit,
      postureStatus: stage.status,
      state,
      next: stage.next,
      ...(stage.command === undefined ? {} : { command: stage.command }),
      itemIds: stage.itemIds,
      readyItems: passedItems.length,
      completedItems: completedItems.length,
      blockedItems: blockedItems.length,
      missing: [
        ...missingLinkedItems,
        ...blockedItems.flatMap((item) => item.missing)
      ],
      ...(receiptRefs.length > 0 ? { receiptRefs } : {})
    };
  });
}

function evaluateFirstRunItem(item: AgentBuilderFirstRunPostureItem, context: FirstRunStatusContext): EvaluatedFirstRunItem {
  if (item.kind === "credential") {
    return evaluateCredentialItem(item, context);
  }
  if (item.kind === "sandbox") {
    return evaluateSandboxItem(item, context.agent, context.sandboxNetworkHost);
  }
  if (item.kind === "trace") {
    return evaluateTraceItem(item, context);
  }
  if (item.kind === "eval") {
    return evaluateProofGateItem(item, context);
  }
  return evaluateReleaseItem(item, context);
}

/** The credential item, through the one check `omega init` records it by (`checkFirstRunCredential`, lead ruling 531.4b). */
function evaluateCredentialItem(item: AgentBuilderFirstRunPostureItem, context: FirstRunStatusContext): FirstRunItemStatus {
  const check = checkFirstRunCredential(item, {
    model: context.agent.value?.model, sandboxSecrets: context.agent.value?.sandbox?.secretEnv ?? [],
    availableSecrets: context.evidence.value?.availableSecrets ?? []
  });
  return statusFromItem(item, check.passed ? "complete" : "blocked", check.checks, check.missing, check.passed ? {} : ignoredSecretNamesNotice(context.evidence.value));
}

/**
 * The sandbox item, from the spec and, for a local sandbox with network "none", from the host check `omega init`
 * makes (`chooseInitSandboxForHost`: `describeSandboxNetworkNoneHost` with init's fix wording, and
 * `sandboxPolicyForNetworkNoneHost`), through the same host seam. A host that cannot hold "none" for it refuses
 * every shell command of that sandbox, so it is blocked there, with the host's fix as `next`.
 */
/** The page that says what a host that refuses a local sandbox's network "none" needs; a blocked sandbox's `next` names it. */
export const FIRST_RUN_SANDBOX_HOST_DOCS = "https://docs.futureagi.com/docs/omega/get-started/project-structure-reference#the-launch-checklist";

function evaluateSandboxItem(
  item: AgentBuilderFirstRunPostureItem,
  agent: JsonProbe<AgentSpec>,
  host: SandboxNetworkNoneHostInput | undefined
): EvaluatedFirstRunItem {
  if (agent.value === undefined) {
    return statusFromItem(item, "blocked", [], [`agent spec ${agent.state}`]);
  }
  const sandbox = agent.value.sandbox;
  if (sandbox === undefined || sandbox.mode === "none") {
    return statusFromItem(item, "blocked", [], ["concrete sandbox policy"]);
  }
  if (sandbox.mode === "docker" && !sandbox.image) {
    return statusFromItem(item, "blocked", [], ["docker sandbox image"]);
  }
  const checks = [
    `${sandbox.mode} sandbox policy`,
    `network=${sandbox.network ?? "none"}`,
    `timeout=${sandbox.timeoutMs ?? 60000}ms`
  ];
  // Only `.host` is read: the host's answer and its fix are the same whatever explicitLocal says.
  const report = chooseInitSandboxForHost(sandbox, { explicitLocal: false, ...(host === undefined ? {} : { host }) }).host;
  if (report === undefined) {
    return statusFromItem(item, "ready", checks, []);
  }
  if (report.enforceable) {
    return statusFromItem(item, "ready", [...checks, report.summary], [], { changeReason: report.summary });
  }
  return statusFromItem(item, "blocked", checks, [`network "none" enforcement on this host (${report.shortReason ?? "no mechanism"})`], {
    next: `Fix: ${report.fix ?? 'use a docker sandbox with network: "none"'}. See ${FIRST_RUN_SANDBOX_HOST_DOCS}.`,
    changeReason: report.summary
  });
}

function evaluateTraceItem(item: AgentBuilderFirstRunPostureItem, context: FirstRunStatusContext): FirstRunItemStatus {
  if (context.workflow.value === undefined) {
    return statusFromItem(item, "blocked", [], [`workflow ${context.workflow.state}`]);
  }
  const receipt = context.evidence.value?.receipts.workflowRun;
  const receiptRefs = receipt?.evidenceRefs ?? [];
  if (receipt?.passed === true) {
    return statusFromItem(item, "complete", receiptRefs.length > 0 ? [`workflow receipt ${receiptRefs.join(", ")}`] : ["workflow receipt attached"], [], { receiptRefs, evidence: receiptRefs.join(", ") || item.evidence });
  }
  if (artifactExists(path.join(context.targetDir, ".omega/workflow-runs.json"))) {
    return statusFromItem(item, "complete", ["workflow run store exists"], []);
  }
  return statusFromItem(item, "ready", [`${context.workflow.value.nodes.length} workflow nodes are valid`], []);
}

function evaluateProofGateItem(item: AgentBuilderFirstRunPostureItem, context: FirstRunStatusContext): FirstRunItemStatus {
  const missing: string[] = [];
  const checks: string[] = [];
  if (context.evalSuite.value === undefined) {
    missing.push(`eval suite ${context.evalSuite.state}`);
  } else {
    checks.push(`${context.evalSuite.value.cases.length} eval case(s)`);
  }
  if (context.simulation.value === undefined) {
    missing.push(`simulation ${context.simulation.state}`);
  } else {
    checks.push(`${context.simulation.value.turns.length} simulation turn(s)`);
  }
  if (missing.length > 0) {
    return statusFromItem(item, "blocked", checks, missing);
  }
  const evalReceipt = context.evidence.value?.receipts.evalResult;
  const simulationReceipt = context.evidence.value?.receipts.simulationResult;
  const receiptRefs = agentBuilderFirstRunReceiptRefs(evalReceipt, simulationReceipt);
  if (evalReceipt?.passed === true && simulationReceipt?.passed === true) {
    return statusFromItem(item, "complete", [...checks, receiptRefs.length > 0 ? `proof receipts ${receiptRefs.join(", ")}` : "eval and simulation receipts attached"], [], { receiptRefs, evidence: receiptRefs.join(", ") || item.evidence });
  }
  if (context.evalResult?.passed === true && context.simulationResult?.passed === true) {
    return statusFromItem(item, "complete", [...checks, "eval and simulation result receipts passed"], []);
  }
  if (context.evalResult?.passed === false) {
    checks.push(`eval result ${context.evalResult.status}`);
  }
  if (context.simulationResult?.passed === false) {
    checks.push(`simulation result ${context.simulationResult.status}`);
  }
  return statusFromItem(item, "ready", checks, []);
}

function evaluateReleaseItem(item: AgentBuilderFirstRunPostureItem, context: FirstRunStatusContext): FirstRunItemStatus {
  const missing: string[] = [];
  const checks: string[] = [];
  if (context.framework.value === undefined) {
    missing.push(`framework manifest ${context.framework.state}`);
  } else if (context.frameworkCheck?.passed !== true) {
    missing.push(`framework check passed`);
  } else {
    checks.push(`framework bundle passed with ${context.frameworkCheck.files} file(s)`);
  }
  if (missing.length > 0) {
    return statusFromItem(item, "blocked", checks, missing);
  }
  const releaseReceipt = context.evidence.value?.receipts.release;
  const receiptRefs = releaseReceipt?.evidenceRefs ?? [];
  if (releaseReceipt?.passed === true) {
    return statusFromItem(item, "complete", [...checks, receiptRefs.length > 0 ? `release receipt ${receiptRefs.join(", ")}` : "release receipt attached"], [], { receiptRefs, evidence: receiptRefs.join(", ") || item.evidence });
  }
  if (artifactExists(path.join(context.targetDir, ".omega/releases.json"))) {
    return statusFromItem(item, "complete", [...checks, "release store exists"], []);
  }
  return statusFromItem(item, "ready", checks, []);
}

/** A fresh evaluation's result, with the reason a change to it gives, where it has one of its own. */
type EvaluatedFirstRunItem = FirstRunItemStatus & { readonly changeReason?: string };

function statusFromItem(
  item: AgentBuilderFirstRunPostureItem,
  state: FirstRunItemState,
  checks: readonly string[],
  missing: readonly string[],
  options: {
    readonly receiptRefs?: readonly string[];
    readonly evidence?: string;
    /** Where this evaluation knows a better next step than the recorded one (a host that now refuses the sandbox). */
    readonly next?: string;
    /** Why, where the evaluation differs from what omega init recorded (the host's answer for the sandbox). */
    readonly changeReason?: string;
    /** {@link FirstRunItemStatus.notice}. */
    readonly notice?: string;
  } = {}
): EvaluatedFirstRunItem {
  const receiptRefs = options.receiptRefs ?? [];
  const evidence = options.evidence ?? item.evidence;
  return {
    id: item.id,
    kind: item.kind,
    label: item.label,
    postureStatus: item.status,
    state,
    checkStatus: checkStatusOf(item.status, state),
    detail: item.detail,
    ...(evidence === undefined ? {} : { evidence }),
    next: options.next ?? item.next,
    ...(item.command === undefined ? {} : { command: item.command }),
    checks,
    missing,
    ...(receiptRefs.length > 0 ? { receiptRefs } : {}),
    ...(options.changeReason === undefined ? {} : { changeReason: options.changeReason }),
    ...(options.notice === undefined ? {} : { notice: options.notice })
  };
}

/**
 * An item's verdict in `omega init`'s terms: its check passed where it is `complete`, or `ready`
 * where `omega init` did not leave it to review; a review `omega init` left open stays open until the item is
 * `complete`; a `blocked` item is blocked.
 */
function checkStatusOf(recorded: AgentBuilderFirstRunPostureItem["status"], state: FirstRunItemState): FirstRunCheckStatus {
  if (state === "blocked") {
    return "blocked";
  }
  if (state === "complete") {
    return "ready";
  }
  return recorded === "needs_review" ? "needs_review" : "ready";
}

/**
 * The item as `omega init` recorded it, with this evaluation shown only where it differs ({@link FirstRunItemChange}).
 * A recorded `blocked` stays blocked, with init's detail and the host's fix, until an evaluation finds it is not; a recorded
 * `ready` or `needs_review` keeps this evaluation's progress, and a step to `complete` (or from `ready` to `blocked`)
 * says what was recorded and why it changed.
 */
function reconcileWithRecorded(item: AgentBuilderFirstRunPostureItem, evaluated: EvaluatedFirstRunItem): FirstRunItemStatus {
  const { changeReason, ...fresh } = evaluated;
  const recorded = item.status;
  if (recorded === "blocked" && fresh.state === "blocked") {
    // init's verdict, with its detail (for a refused sandbox: the refusal and why) and the host's fix, worded as init's.
    return fresh;
  }
  const changed = recorded === "blocked"
    || fresh.state === "complete"
    || (recorded === "ready" && fresh.state === "blocked");
  if (!changed) {
    return fresh;
  }
  const reason = changeReason
    ?? (fresh.state === "blocked"
      ? `missing ${fresh.missing.join(", ")}`
      : fresh.checks.join("; ") || "no check recorded");
  return { ...fresh, change: { recorded, now: fresh.state, reason } };
}

async function readParsedJsonArtifact<T>(
  id: FirstRunArtifactStatus["id"],
  filePath: string,
  parser: (value: unknown) => T
): Promise<JsonProbe<T>> {
  try {
    const value = parser(await readJsonFile(filePath));
    return {
      id,
      path: filePath,
      state: "present",
      summary: `${id} artifact is valid.`,
      value
    };
  } catch (error) {
    if (isMissingFileError(error)) {
      return missingJsonArtifact(id, filePath, `${id} artifact is missing.`);
    }
    return {
      id,
      path: filePath,
      state: "invalid",
      summary: maskSecretShapes(errorMessage(error))
    };
  }
}

function missingJsonArtifact<T>(id: FirstRunArtifactStatus["id"], filePath: string, summary: string): JsonProbe<T> {
  return {
    id,
    path: filePath,
    state: "missing",
    summary
  };
}

function parseAgentArtifact(value: unknown): AgentSpec {
  const validation = validateAgentSpec(value);
  if (!validation.ok) {
    throw new Error(validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
  }
  return parseAgentSpec(value);
}

function parseWorkflowArtifact(value: unknown): AgentWorkflow {
  const workflow = parseAgentWorkflow(value);
  const issues = validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error");
  if (issues.length > 0) {
    throw new Error(issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
  }
  return workflow;
}

async function checkFrameworkManifest(manifestPath: string, manifest: unknown): Promise<FrameworkBundleCheckResult> {
  const parsed = parseFrameworkBundleManifest(manifest);
  const files = await loadFrameworkBundleFiles(manifestPath, parsed.files.map((file) => file.path));
  return checkFrameworkBundleFiles({ manifest: parsed, files });
}

async function loadFrameworkBundleFiles(manifestPath: string, manifestFilePaths: readonly string[]): Promise<FrameworkBundleCheckFile[]> {
  const files: FrameworkBundleCheckFile[] = [];
  const commonRoot = commonManifestRoot(manifestFilePaths);
  for (const filePath of manifestFilePaths) {
    const diskPath = await resolveFrameworkBundleDiskPath(manifestPath, filePath, commonRoot);
    if (diskPath === undefined) {
      continue;
    }
    files.push({
      path: filePath,
      content: await readJsonFile(diskPath) as FrameworkBundleCheckFile["content"]
    });
  }
  return files;
}

async function resolveFrameworkBundleDiskPath(manifestPath: string, manifestFilePath: string, commonRoot: string): Promise<string | undefined> {
  const manifestDir = path.dirname(path.resolve(manifestPath));
  const candidates = uniqueStrings([
    path.isAbsolute(manifestFilePath) ? manifestFilePath : "",
    path.resolve(manifestFilePath),
    path.resolve(manifestDir, manifestFilePath),
    path.resolve(manifestDir, commonRoot ? path.posix.relative(commonRoot, normalizeManifestPath(manifestFilePath)) : manifestFilePath)
  ]);
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next location. Bundle paths may be relative to cwd or to the manifest root.
    }
  }
  return undefined;
}

async function findFrameworkManifestPath(targetDir: string): Promise<string | undefined> {
  const frameworkRoot = path.join(targetDir, ".omega/framework");
  try {
    const entries = await readdir(frameworkRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const candidate = path.join(frameworkRoot, entry.name, "omega.framework.json");
      try {
        await access(candidate);
        return candidate;
      } catch {
        // Keep looking for the generated manifest.
      }
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
  return undefined;
}

function parseFirstRunProof(value: unknown): AgentBuilderFirstRunProof {
  if (!isJsonObject(value) || !Array.isArray(value.items)) {
    throw new Error("Invalid first-run proof: expected object with items array.");
  }
  const items = value.items.map(parseFirstRunItem);
  const lifecycle = Array.isArray(value.lifecycle) ? value.lifecycle.map(parseFirstRunLifecycleStage) : [];
  return {
    score: typeof value.score === "number" ? value.score : 0,
    items,
    ...(lifecycle.length > 0 ? { lifecycle } : {}),
    commands: Array.isArray(value.commands) ? value.commands.filter((item): item is string => typeof item === "string") : []
  };
}

function parseFirstRunItem(value: unknown): AgentBuilderFirstRunPostureItem {
  if (!isJsonObject(value)) {
    throw new Error("Invalid first-run item: expected object.");
  }
  const id = requiredString(value.id, "first-run item id");
  const kind = requiredFirstRunKind(value.kind);
  const status = requiredFirstRunStatus(value.status);
  const label = requiredString(value.label, `${id} label`);
  const detail = requiredString(value.detail, `${id} detail`);
  const evidence = requiredString(value.evidence, `${id} evidence`);
  const next = requiredString(value.next, `${id} next`);
  return {
    id,
    kind,
    status,
    label,
    detail,
    evidence,
    next,
    ...(typeof value.command === "string" ? { command: value.command } : {})
  };
}

function parseFirstRunLifecycleStage(value: unknown): AgentBuilderFirstRunLifecycleStage {
  if (!isJsonObject(value)) {
    throw new Error("Invalid first-run lifecycle stage: expected object.");
  }
  const id = requiredLifecycleStageId(value.id);
  const label = requiredString(value.label, `${id} label`);
  const owner = requiredString(value.owner, `${id} owner`);
  const objective = requiredString(value.objective, `${id} objective`);
  const entry = requiredString(value.entry, `${id} entry`);
  const evidence = requiredString(value.evidence, `${id} evidence`);
  const exit = requiredString(value.exit, `${id} exit`);
  const status = requiredFirstRunStatus(value.status);
  const next = requiredString(value.next, `${id} next`);
  const itemIds = Array.isArray(value.itemIds)
    ? value.itemIds.filter((item): item is string => typeof item === "string")
    : [];
  return {
    id,
    label,
    owner,
    objective,
    entry,
    evidence,
    exit,
    status,
    next,
    itemIds,
    ...(typeof value.command === "string" ? { command: value.command } : {})
  };
}

function artifactStatus(probe: JsonProbe<unknown>): FirstRunArtifactStatus {
  return {
    id: probe.id,
    path: probe.path,
    state: probe.state,
    summary: probe.summary
  };
}

/** Human display only — the JSON payload keeps its exact field text for scripts. */
function describeMissingForHumans(missing: string): string {
  const secretRef = /^([A-Z][A-Z0-9_]*) environment value or availability proof$/.exec(missing);
  if (secretRef !== null) {
    return `${secretRef[1]} (set the env var, or record it with \`omega first-run evidence --secret ${secretRef[1]}\`)`;
  }
  return missing;
}

/**
 * The line under `Next:`. A blocked item whose evaluation supplied a host fix (`Fix: …`) prints that fix, since the
 * command would leave it blocked. Every other item prints its command as before; a blocked item without a command
 * prints its own sentence; nothing when there is neither.
 */
export function firstRunNextLine(next: Pick<FirstRunItemStatus, "state" | "next"> | undefined, command: string | undefined): string | undefined {
  if (next !== undefined && next.state === "blocked" && next.next.startsWith("Fix:")) return next.next;
  if (command !== undefined) return command;
  return next !== undefined && next.state === "blocked" && next.next.length > 0 ? next.next : undefined;
}

function printFirstRunStatus(result: FirstRunStatusResult, json: boolean, io: FirstRunCommandIo): void {
  if (json) {
    writeOut(io, `${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  writeOut(io, `First-run status: ${result.state} (${result.summary})\n`);
  writeOut(io, `Setup progress: ${result.score}%\n`);
  writeOut(io, `Recorded by omega init: ${result.recorded.summary}\n`);
  if (result.nextItemId !== undefined) {
    const next = result.items.find((item) => item.id === result.nextItemId);
    writeOut(io, `Next: ${next?.label ?? result.nextItemId}\n`);
    const line = firstRunNextLine(next, result.nextCommand);
    if (line !== undefined) writeOut(io, `      ${line}\n`);
  }
  for (const item of result.items) {
    writeOut(io, `${item.checkStatus === "needs_review" ? "to review" : item.state} ${item.label}\n`);
    if (item.change !== undefined) {
      writeOut(io, `   omega init recorded ${item.change.recorded}; now ${item.change.now}: ${item.change.reason}\n`);
    } else if (item.state === "blocked" && item.postureStatus === "blocked") {
      writeOut(io, `   omega init recorded blocked: ${item.detail}\n`);
      // Pinned by the ruling tests (lead rulings 238 and 391 Q3, first-run-status-recorded-verdict.test.ts): the item block
      // keeps its own next line even when the Next block printed the same fix.
      writeOut(io, `   next: ${item.next}\n`);
    }
    if (item.receiptRefs !== undefined && item.receiptRefs.length > 0) {
      writeOut(io, `   evidence: ${item.receiptRefs.join(", ")}\n`);
    }
    if (item.missing.length > 0) {
      writeOut(io, `   missing: ${item.missing.map(describeMissingForHumans).join(", ")}\n`);
    }
    if (item.notice !== undefined) {
      writeOut(io, `   ${item.notice}\n`);
    }
  }
}

function printFirstRunEvidenceUpdate(result: FirstRunEvidenceUpdateResult, json: boolean, io: FirstRunCommandIo): void {
  if (json) {
    writeOut(io, `${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  writeOut(io, `First-run evidence updated: ${result.evidencePath}\n`);
  if (result.attached.availableSecrets.length > 0) {
    writeOut(io, `   available secrets: ${result.attached.availableSecrets.join(", ")}\n`);
  }
  if (result.attached.receiptRefs.length > 0) {
    // Display copy only — the JSON payload keeps the `receiptRefs` field name for scripts.
    writeOut(io, `   evidence refs: ${result.attached.receiptRefs.join(", ")}\n`);
  }
  for (const [kind, receipt] of Object.entries(result.evidence.receipts)) {
    if (receipt.evidenceRefs.length > 0 && receipt.passed !== true) {
      writeOut(io, `   ${kind}: unverified - ${receipt.summary ?? "no ref resolved locally"}\n`);
    }
  }
}

function printFirstRunMissing(firstRunPath: string, json: boolean, io: FirstRunCommandIo): number {
  const message = `No .omega/first-run.json at ${firstRunPath}: this directory was not created by omega init.`;
  const next = "Run omega init <dir> to scaffold a project with a first-run checklist, or pass --dir <project> (or --file <first-run.json>) for one that has it.";
  if (json) {
    writeOut(io, `${JSON.stringify({ action: "first-run.status", ok: false, reason: "first_run_missing", firstRunPath: maskEchoedField(firstRunPath), message, next }, null, 2)}\n`);
    return 1;
  }
  (io.stderr ?? process.stderr).write(`${maskEchoedSpan(message)}\n${next}\n`);
  return 1;
}

function printFirstRunHelp(io: FirstRunCommandIo): void {
  writeOut(io, `omega first-run — track an agent project's launch checklist (config, key, test run, eval, release).

Setting up chat? You want: omega setup

Commands:
  omega first-run preflight [--source] [--python] [--python-command python3] [--json]
      Check Node.js, source-install pnpm, optional Python venv/pip, and Linux sandbox prerequisites before first use.
      Use --source for a checkout install and --python when the Python client or bridge is selected; blocked checks
      print an exact fix and return exit code 1. Docker is accepted as the Linux sandbox fallback.
  omega first-run status [--dir .] [--evidence .omega/first-run-evidence.json] [--json] [--require-complete]
      Inspect .omega/first-run.json plus generated evidence, agent, workflow, eval, simulation, credential, sandbox, and release artifacts.
      Each item reports the verdict omega init recorded; where it now differs (a credential added, a run recorded,
      this host's network "none" check for the sandbox), it says what omega init recorded and why it changed.
      The first line counts as omega init's "First-run checks:" line does: an item is ready only when its check
      passed, and the items still to review or blocked are named: "<n> of <total> ready; to review: ...; blocked: ...".
  omega first-run evidence [--dir .] [--secret OMEGA_MODEL_API_KEY] [--workflow-run run_or_trace_id|file] [--eval-result result_file] [--simulation-result result_file] [--release release_id|file] [--json]
      Record credential names and run-result references locally. Do not supply secret values as evidence.
      A ref counts only when it resolves locally: a path to an existing file (relative to --dir), a workflow
      run or trace id in <dir>/.omega/workflow-runs.json, or a release id in <dir>/.omega/releases.json. omega eval and
      omega simulate keep no result store, so save their --json output to a file and pass its path.
      A ref that resolves nowhere is recorded as status "unverified" (passed: false).
  omega first-run check [--dir .] [--json]
      Alias for status with a CI-friendly exit code when the checklist is blocked.
`);
}

function resolveTargetPath(targetDir: string, value: string): string {
  return path.resolve(targetDir, value);
}

function inferTargetDir(firstRunPath: string): string {
  const normalized = normalizePath(firstRunPath);
  if (normalized.endsWith("/.omega/first-run.json")) {
    return path.dirname(path.dirname(path.resolve(firstRunPath)));
  }
  return process.cwd();
}

function commonManifestRoot(paths: readonly string[]): string {
  if (paths.length === 0) {
    return "";
  }
  const parts = paths.map((item) => splitLiteral(normalizeManifestPath(item), "/").slice(0, -1));
  let cursor = 0;
  while (parts.every((item) => item[cursor] !== undefined && item[cursor] === parts[0]?.[cursor])) {
    cursor += 1;
  }
  return parts[0]?.slice(0, cursor).join("/") ?? "";
}

function normalizeManifestPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/");
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ${label}: expected non-empty string.`);
  }
  return value;
}

function requiredFirstRunKind(value: unknown): AgentBuilderFirstRunPostureItem["kind"] {
  if (value === "credential" || value === "sandbox" || value === "trace" || value === "eval" || value === "release") {
    return value;
  }
  throw new Error("Invalid first-run item kind.");
}

function requiredFirstRunStatus(value: unknown): AgentBuilderFirstRunPostureItem["status"] {
  if (value === "ready" || value === "needs_review" || value === "blocked") {
    return value;
  }
  throw new Error("Invalid first-run item status.");
}

function requiredLifecycleStageId(value: unknown): AgentBuilderFirstRunLifecycleStage["id"] {
  if (value === "create" || value === "connect" || value === "prove" || value === "operate" || value === "learn" || value === "ship") {
    return value;
  }
  throw new Error("Invalid first-run lifecycle stage id.");
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== flag) {
      continue;
    }
    const value = args[index + 1];
    if (value !== undefined && !value.startsWith("--")) {
      values.push(value);
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function artifactExists(filePath: string): boolean {
  return existsSync(filePath);
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

function isMissingFileError(error: unknown): boolean {
  return isNodeError(error) && error.code === "ENOENT";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function writeOut(io: FirstRunCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

// Defined (and imported) last so the line numbers above, which the code and docs cite, are unchanged.

/** Refuses, without showing them, arguments with a known secret shape (a key, a token, credentials in a URL). */
function refuseSecretArguments(args: readonly string[]): void {
  refuseSecretFlagEqualsForm(args); // the = form is refused for what it is, here (status) and early in evidence
  const count = args.filter(hasSecretShape).length;
  if (count > 0) {
    throw new Error(
      `omega first-run: ${String(count)} ${count === 1 ? "argument looks" : "arguments look"} like a secret (not shown), so nothing was done.`
    );
  }
}

/** Refuses, without showing it, a resolved path with a known secret shape in it (a directory named after a key). */
function refuseSecretPaths(paths: readonly string[]): void {
  if (paths.some(hasSecretShape)) {
    throw new Error("omega first-run: the project path looks like it contains a secret (not shown), so nothing was done.");
  }
}

/** A `--secret` argument the CLI records: an upper-case variable name (as before) that is not shaped like a secret. */
function isFirstRunSecretName(ref: string): boolean {
  return regExpTest(/^[A-Z][A-Z0-9_]*$/, ref) && isEnvironmentVariableName(ref);
}

/** A ref read from disk: itself, or `[redacted]` when the CLI would refuse it as a ref (judged whole, never in part). */
function shownRef(ref: string): string {
  return looksLikeSecretArgument(ref) ? REDACTED_PLACEHOLDER : ref;
}

/** `{ [key]: clean(value) }` for a string read from disk, or nothing when it is absent. */
function optionalText<K extends string>(key: K, value: string | undefined, clean: (text: string) => string): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: clean(value) } as Partial<Record<K, string>>);
}

/**
 * An evidence packet read from disk, with anything shaped like a secret taken out before it is printed or written back:
 * an entry under availableSecrets that is not a variable name is dropped; a ref the CLI would refuse is replaced whole;
 * and secret shapes in a receipt's status and summary text are masked. A file this command wrote holds none of these;
 * one written by hand, or by an earlier version, may.
 */
function withoutSecretShapes(packet: FirstRunEvidencePacket): FirstRunEvidencePacket {
  const receipt = (value: FirstRunReceiptEvidence): FirstRunReceiptEvidence => ({
    ...value,
    ...optionalText("status", ownField(value, "status"), maskSecretShapes),
    ...optionalText("ref", ownField(value, "ref"), shownRef),
    ...optionalText("evidenceRef", ownField(value, "evidenceRef"), shownRef),
    ...optionalText("summary", ownField(value, "summary"), maskSecretShapes),
    evidenceRefs: (ownField(value, "evidenceRefs") ?? []).map(shownRef)
  });
  const kept: FirstRunEvidencePacket = {
    availableSecrets: packet.availableSecrets.filter(isEnvironmentVariableName),
    receipts: {
      workflowRun: receipt(packet.receipts.workflowRun),
      evalResult: receipt(packet.receipts.evalResult),
      simulationResult: receipt(packet.receipts.simulationResult),
      release: receipt(packet.receipts.release)
    }
  };
  const ignored = packet.availableSecrets.length - kept.availableSecrets.length;
  if (ignored > 0) IGNORED_SECRET_NAMES.set(kept, ignored);
  return kept;
}

/** How many saved availableSecrets entries {@link withoutSecretShapes} dropped from the packet it returned. */
const IGNORED_SECRET_NAMES = new WeakMap<FirstRunEvidencePacket, number>();

/** The credential item's notice when {@link withoutSecretShapes} dropped saved names: a count, never a name or value. */
function ignoredSecretNamesNotice(packet: FirstRunEvidencePacket | undefined): { readonly notice?: string } {
  const ignored = packet === undefined ? 0 : IGNORED_SECRET_NAMES.get(packet) ?? 0;
  return ignored === 0 ? {} : { notice: ignoredSecretNamesText(ignored) };
}

/** Site gate OMSTR F1-B12 (activation-001), exact bytes: the singular and plural notice. */
function ignoredSecretNamesText(droppedCount: number): string {
  return droppedCount === 1
    ? "1 saved entry in the first-run evidence file failed the variable-name checks and was ignored (not shown). The saved file is unchanged. For each name shown as missing, set the variable in the environment, or record it with omega first-run evidence --secret NAME (an upper-case name of letters, digits and underscores). Use the same --dir and --evidence options when set. A successful omega first-run evidence call also drops the ignored entry from the file. If status reports \"no credential refs were recorded\", repair the credential configuration; recording availability alone does not resolve that check."
    : `${droppedCount} saved entries in the first-run evidence file failed the variable-name checks and were ignored (not shown). The saved file is unchanged. For each name shown as missing, set the variable in the environment, or record it with omega first-run evidence --secret NAME (an upper-case name of letters, digits and underscores). Use the same --dir and --evidence options when set. A successful omega first-run evidence call also drops the ignored entries from the file. If status reports "no credential refs were recorded", repair the credential configuration; recording availability alone does not resolve that check.`;
}

/** Refuses `--secret=NAME` and `--available-secret=NAME`, which the parser does not read, without showing what follows `=`. */
function refuseSecretFlagEqualsForm(args: readonly string[]): void {
  if (args.some((arg) => arg.startsWith("--secret=") || arg.startsWith("--available-secret="))) {
    // Site gate CONSOLESH F1-B10-r2 (activation-001, supersedes OMSTR F1-B10), exact bytes: they survive the redactor.
    throw noReadRefusal(new Error("omega first-run: --secret= and --available-secret= (with an equals sign) are not supported. To record a variable name, use omega first-run evidence --secret OMEGA_MODEL_API_KEY or --available-secret OMEGA_MODEL_API_KEY. Nothing was read or written."));
  }
}

/** {@link readJsonFile}, with a parse error's message masked: a parser quotes a short file whole. A missing file is rethrown as it is. */
async function readJsonFileMaskingErrors(filePath: string): Promise<unknown> {
  try {
    return await readJsonFile(filePath);
  } catch (error) {
    if (isMissingFileError(error)) throw error;
    throw new Error(maskSecretShapes(errorMessage(error)));
  }
}

import { REDACTED_PLACEHOLDER } from "@omega/core";
import { hasSecretShape, isEnvironmentVariableName, looksLikeSecretArgument, maskEchoedField, maskEchoedSpan, maskSecretShapes, noReadRefusal } from "./environment-variable-name.js";
import { ownCopy, ownField } from "./own-fields.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest, splitLiteral } from "./own-fields.js";

// `omega doctor` reads `.omega/first-run.json` through the same reader (RC walk R8); exported last so the lines above stay where they are.
export { parseFirstRunProof };
