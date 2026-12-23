import { spawn } from "node:child_process";
import { captureGitWorkingTreePatchInputs, resolveCodeWorkerPatchCaptureBase, runGitCapture } from "./code-worker-patch-capture-persistence.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileSubagentSessionStore,
  InMemoryTraceSink,
  SubagentSupervisor,
  compareOmegaWorkerPatchCaptures,
  createDelegatedWorkSessionFromSubagentSession,
  createOmegaWorkerPatchCaptureFromGit,
  createShellSubagentProfile,
  evaluateOmegaWorkerPatchPolicy,
  inferRuntime,
  isOmegaWorkerPatchCapture,
  omegaDelegatedWorkArtifactRecordToJson,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type SubagentRuntimeKind,
  type SubagentSessionRecord,
  teeWithDefaultTraceEgress
} from "@omega/core";
import {
  getRemoteDelegatedWorkArtifactRecord,
  saveRemoteDelegatedWorkArtifactRecord,
  type OmegaCliServerAuth
} from "./omega-server-client.js";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { readStdinBounded } from "./stdin-input.js";
import { redactingSubagentSessionStore, subagentRedactionSecrets, subagentSandboxFromArgs } from "./subagent-env-policy.js";

export interface DelegatedWorkRunCommandDeps {
  readonly printDelegatedWorkRecord: (input: {
    readonly storePath: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
}


const PATCH_COMPARE_VALUE_FLAGS = [
  "--store",
  "--delegated-work-store",
  "--base-patch-record-id",
  "--base-record-id",
  "--base",
  "--candidate-patch-record-id",
  "--candidate-record-id",
  "--candidate",
  "--comparison-id",
  "--created-at",
  "--record-id",
  "--id",
  "--source",
  "--tag",
  "--evidence-ref",
  "--summary"
] as const;

const PATCH_POLICY_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--store",
  "--delegated-work-store",
  "--patch-record-id",
  "--patch",
  "--capture",
  "--eval-id",
  "--policy-eval-id",
  "--evaluated-at",
  "--record-id",
  "--id",
  "--source",
  "--tag",
  "--evidence-ref",
  "--summary",
  "--max-files",
  "--max-files-changed",
  "--max-insertions",
  "--max-deletions",
  "--max-binary-files",
  "--max-omitted-files",
  "--max-risk-level",
  "--protected-path",
  "--warning-path"
] as const;

export async function delegatedWorkPatchCaptureCommand(args: string[]): Promise<number> {
  const cwd = path.resolve(valueAfter(args, "--workspace") ?? valueAfter(args, "--cwd") ?? process.cwd());
  const providedBase = valueAfter(args, "--patch-base") ?? valueAfter(args, "--base-ref");
  const maxDiffBytes = optionalInt(args, "--max-diff-bytes");
  const maxFiles = optionalInt(args, "--max-files");
  const maxUntracked = optionalInt(args, "--max-untracked-files") ?? 500;
  const inputs = await captureGitWorkingTreePatchInputs(cwd, providedBase, maxUntracked);
  const capture = createOmegaWorkerPatchCaptureFromGit(cleanCliJson({
    method: "git-working-tree",
    workspaceRef: valueAfter(args, "--workspace-ref"),
    baseRef: inputs.baseRef,
    headRef: inputs.headRef,
    sessionId: valueAfter(args, "--session-id"),
    planId: valueAfter(args, "--plan-id"),
    workItemId: valueAfter(args, "--work-item-id"),
    worktreeLeaseId: valueAfter(args, "--worktree-lease-id"),
    statusPorcelain: inputs.statusPorcelain,
    numstat: inputs.numstat,
    diffText: hasFlag(args, "--no-diff") ? undefined : inputs.diffText,
    ...(maxDiffBytes !== undefined ? { maxDiffBytes } : {}),
    ...(maxFiles !== undefined ? { maxFiles } : {}),
    ...(hasFlag(args, "--no-redact-patch") ? { redactSecrets: false } : {}),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    summary: valueAfter(args, "--summary"),
    ...(inputs.omittedUntracked !== undefined ? { metadata: { omittedUntracked: [...inputs.omittedUntracked] } } : {})
  }) as unknown as Parameters<typeof createOmegaWorkerPatchCaptureFromGit>[0]);
  const patchOut = valueAfter(args, "--patch-out");
  if (patchOut !== undefined) {
    await mkdir(path.dirname(patchOut), { recursive: true });
    await writeFile(patchOut, `${JSON.stringify(capture, null, 2)}\n`, "utf8");
  }
  const storePath = delegatedWorkStorePath(args);
  let record: OmegaDelegatedWorkArtifactRecord | undefined;
  if (!hasFlag(args, "--no-store")) {
    const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
    record = await withDelegatedWorkArtifactStore(storePath, (store) => store.save({
      ...(recordId !== undefined ? { id: recordId } : {}),
      artifact: capture,
      source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-patch-capture",
      tags: uniqueCliStrings(["worker-patch-capture", ...valuesAfter(args, "--tag")])
    }));
  }
  if (hasFlag(args, "--json")) {
    writeJson(cleanCliJson({
      ...(record !== undefined ? { storePath } : {}),
      capture,
      ...(record !== undefined ? { record: omegaDelegatedWorkArtifactRecordToJson(record) } : {}),
      ...(patchOut !== undefined ? { patchOut } : {})
    }));
  } else {
    process.stdout.write(
      `Patch capture: ${capture.captureId}\n${capture.summary}\n` +
        (record !== undefined ? `Record: ${record.id}\nStore: ${storePath}\n` : "")
    );
  }
  return 0;
}

export async function delegatedWorkPatchCompareCommand(args: string[]): Promise<number> {
  const storePath = delegatedWorkStorePath(args);
  const positional = positionalArgs(args, PATCH_COMPARE_VALUE_FLAGS);
  const baseRecordId = valueAfter(args, "--base-patch-record-id") ??
    valueAfter(args, "--base-record-id") ??
    valueAfter(args, "--base") ??
    positional[0];
  const candidateRecordId = valueAfter(args, "--candidate-patch-record-id") ??
    valueAfter(args, "--candidate-record-id") ??
    valueAfter(args, "--candidate") ??
    positional[1];
  if (baseRecordId === undefined || candidateRecordId === undefined) {
    throw new Error("Usage: omega delegated-work patch-compare <basePatchRecordId> <candidatePatchRecordId> [--store .omega/delegated-work.json] [--check] [--json]");
  }

  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const baseRecord = await store.get(baseRecordId);
    if (baseRecord === undefined) {
      throw new Error(`Base worker patch record not found: ${baseRecordId}`);
    }
    if (!isOmegaWorkerPatchCapture(baseRecord.artifact)) {
      throw new Error(`Delegated-work record ${baseRecordId} is ${baseRecord.kind}; expected worker_patch_capture.`);
    }
    const candidateRecord = await store.get(candidateRecordId);
    if (candidateRecord === undefined) {
      throw new Error(`Candidate worker patch record not found: ${candidateRecordId}`);
    }
    if (!isOmegaWorkerPatchCapture(candidateRecord.artifact)) {
      throw new Error(`Delegated-work record ${candidateRecordId} is ${candidateRecord.kind}; expected worker_patch_capture.`);
    }

    const comparison = compareOmegaWorkerPatchCaptures(baseRecord.artifact, candidateRecord.artifact, cleanCliJson({
      comparisonId: valueAfter(args, "--comparison-id"),
      createdAt: valueAfter(args, "--created-at"),
      evidenceRefs: [
        `omega://delegated-work-artifact-records/${baseRecord.id}`,
        `omega://delegated-work-artifact-records/${candidateRecord.id}`,
        ...valuesAfter(args, "--evidence-ref")
      ],
      summary: valueAfter(args, "--summary"),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-patch-compare",
        basePatchRecordId: baseRecord.id,
        candidatePatchRecordId: candidateRecord.id,
        basePatchCaptureId: baseRecord.artifact.captureId,
        candidatePatchCaptureId: candidateRecord.artifact.captureId
      }
    }) as Parameters<typeof compareOmegaWorkerPatchCaptures>[2]);

    let record: OmegaDelegatedWorkArtifactRecord | undefined;
    if (!hasFlag(args, "--no-store")) {
      const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
      record = await store.save({
        ...(recordId !== undefined ? { id: recordId } : {}),
        artifact: comparison,
        source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-patch-compare",
        tags: uniqueCliStrings(["worker-patch-comparison", "rollback", ...valuesAfter(args, "--tag")])
      });
    }
    if (hasFlag(args, "--json")) {
      writeJson(cleanCliJson({
        storePath,
        comparison,
        baseRecord: omegaDelegatedWorkArtifactRecordToJson(baseRecord),
        candidateRecord: omegaDelegatedWorkArtifactRecordToJson(candidateRecord),
        ...(record !== undefined ? { record: omegaDelegatedWorkArtifactRecordToJson(record) } : {})
      }));
    } else {
      process.stdout.write([
        `Patch comparison: ${comparison.comparisonId}`,
        comparison.summary,
        `Status: ${comparison.status}`,
        record !== undefined ? `Record: ${record.id}` : undefined,
        `Store: ${storePath}`
      ].filter((line): line is string => line !== undefined).join("\n") + "\n");
    }
    // --check is an EQUALITY gate, so it fails closed twice over: on divergence,
    // and on a common file whose stored diff body could not be compared. An
    // unverified body is not evidence that two patches match. (OMEGA-QA-056)
    const checkFailed = comparison.status === "diverged" || comparison.metrics.contentUnverifiedFiles > 0;
    return hasFlag(args, "--check") && checkFailed ? 1 : 0;
  });
}

export async function delegatedWorkPatchPolicyEvalCommand(args: string[]): Promise<number> {
  const remoteServerUrl = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkPatchPolicyEvalRemote(args, remoteServerUrl);
  }
  const storePath = delegatedWorkStorePath(args);
  const positional = positionalArgs(args, PATCH_POLICY_VALUE_FLAGS);
  const patchRecordId = valueAfter(args, "--patch-record-id") ??
    valueAfter(args, "--patch") ??
    valueAfter(args, "--capture") ??
    positional[0];
  if (patchRecordId === undefined) {
    throw new Error("Usage: omega delegated-work patch-policy-eval <patchRecordId> [--store .omega/delegated-work.json] [--max-files N] [--max-insertions N] [--protected-path pattern] [--check] [--json]");
  }

  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const patchRecord = await store.get(patchRecordId);
    if (patchRecord === undefined) {
      throw new Error(`Worker patch record not found: ${patchRecordId}`);
    }
    if (!isOmegaWorkerPatchCapture(patchRecord.artifact)) {
      throw new Error(`Delegated-work record ${patchRecordId} is ${patchRecord.kind}; expected worker_patch_capture.`);
    }

    const policy = patchPolicyFromArgs(args);
    const evalResult = evaluateOmegaWorkerPatchPolicy(patchRecord.artifact, cleanCliJson({
      evalId: valueAfter(args, "--eval-id") ?? valueAfter(args, "--policy-eval-id"),
      evaluatedAt: valueAfter(args, "--evaluated-at"),
      policy,
      evidenceRefs: [
        `omega://delegated-work-artifact-records/${patchRecord.id}`,
        ...valuesAfter(args, "--evidence-ref")
      ],
      summary: valueAfter(args, "--summary"),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-patch-policy-eval",
        patchRecordId: patchRecord.id,
        patchCaptureId: patchRecord.artifact.captureId,
        ...(patchRecord.planId !== undefined ? { planId: patchRecord.planId } : {}),
        ...(patchRecord.workItemId !== undefined ? { workItemId: patchRecord.workItemId } : {}),
        ...(patchRecord.sessionId !== undefined ? { sessionId: patchRecord.sessionId } : {})
      }
    }) as Parameters<typeof evaluateOmegaWorkerPatchPolicy>[1]);

    let record: OmegaDelegatedWorkArtifactRecord | undefined;
    if (!hasFlag(args, "--no-store")) {
      const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
      record = await store.save({
        ...(recordId !== undefined ? { id: recordId } : {}),
        artifact: evalResult,
        source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-patch-policy-eval",
        tags: uniqueCliStrings(["worker-patch-policy-eval", "patch-risk", ...valuesAfter(args, "--tag")])
      });
    }
    if (hasFlag(args, "--json")) {
      writeJson(cleanCliJson({
        storePath,
        policyEval: evalResult,
        patchRecord: omegaDelegatedWorkArtifactRecordToJson(patchRecord),
        ...(record !== undefined ? { record: omegaDelegatedWorkArtifactRecordToJson(record) } : {})
      }));
    } else {
      process.stdout.write([
        `Patch policy eval: ${evalResult.evalId}`,
        evalResult.summary,
        `Status: ${evalResult.status}`,
        `Risk: ${evalResult.riskLevel}`,
        record !== undefined ? `Record: ${record.id}` : undefined,
        `Store: ${storePath}`
      ].filter((line): line is string => line !== undefined).join("\n") + "\n");
    }
    if (!hasFlag(args, "--check")) {
      return 0;
    }
    return evalResult.status === "blocked" || (hasFlag(args, "--strict") && evalResult.status !== "passed") ? 1 : 0;
  });
}

async function delegatedWorkPatchPolicyEvalRemote(args: string[], serverUrlInput: string): Promise<number> {
  const serverUrl = normalizeServerUrl(serverUrlInput);
  const auth = delegatedWorkServerAuthFromArgs(args);
  const positional = positionalArgs(args, PATCH_POLICY_VALUE_FLAGS);
  const patchRecordId = valueAfter(args, "--patch-record-id") ??
    valueAfter(args, "--patch") ??
    valueAfter(args, "--capture") ??
    positional[0];
  if (patchRecordId === undefined) {
    throw new Error("Usage: omega delegated-work patch-policy-eval <patchRecordId> --server http://127.0.0.1:8787 [--max-files N] [--max-insertions N] [--protected-path pattern] [--check] [--json]");
  }

  const patchRecord = await getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, patchRecordId);
  if (patchRecord === undefined) {
    throw new Error(`Worker patch record not found: ${patchRecordId}`);
  }
  if (!isOmegaWorkerPatchCapture(patchRecord.artifact)) {
    throw new Error(`Delegated-work record ${patchRecordId} is ${patchRecord.kind}; expected worker_patch_capture.`);
  }

  const evalResult = evaluateOmegaWorkerPatchPolicy(patchRecord.artifact, cleanCliJson({
    evalId: valueAfter(args, "--eval-id") ?? valueAfter(args, "--policy-eval-id"),
    evaluatedAt: valueAfter(args, "--evaluated-at"),
    policy: patchPolicyFromArgs(args),
    evidenceRefs: [
      `omega://delegated-work-artifact-records/${patchRecord.id}`,
      ...valuesAfter(args, "--evidence-ref")
    ],
    summary: valueAfter(args, "--summary"),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-patch-policy-eval",
      patchRecordId: patchRecord.id,
      patchCaptureId: patchRecord.artifact.captureId,
      ...(patchRecord.planId !== undefined ? { planId: patchRecord.planId } : {}),
      ...(patchRecord.workItemId !== undefined ? { workItemId: patchRecord.workItemId } : {}),
      ...(patchRecord.sessionId !== undefined ? { sessionId: patchRecord.sessionId } : {})
    }
  }) as Parameters<typeof evaluateOmegaWorkerPatchPolicy>[1]);
  let record: OmegaDelegatedWorkArtifactRecord | undefined;
  if (!hasFlag(args, "--no-store")) {
    const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
    record = await saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, cleanCliJson({
      ...(recordId !== undefined ? { id: recordId } : {}),
      artifact: evalResult,
      source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-patch-policy-eval",
      tags: uniqueCliStrings(["worker-patch-policy-eval", "patch-risk", ...valuesAfter(args, "--tag")])
    }));
  }
  if (hasFlag(args, "--json")) {
    writeJson(cleanCliJson({
      serverUrl,
      policyEval: evalResult,
      patchRecord: omegaDelegatedWorkArtifactRecordToJson(patchRecord),
      ...(record !== undefined ? { record: omegaDelegatedWorkArtifactRecordToJson(record) } : {})
    }));
  } else {
    process.stdout.write([
      `Patch policy eval: ${evalResult.evalId}`,
      evalResult.summary,
      `Status: ${evalResult.status}`,
      `Risk: ${evalResult.riskLevel}`,
      record !== undefined ? `Record: ${record.id}` : undefined,
      `Server: ${serverUrl}`
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  if (!hasFlag(args, "--check")) {
    return 0;
  }
  return evalResult.status === "blocked" || (hasFlag(args, "--strict") && evalResult.status !== "passed") ? 1 : 0;
}

function patchPolicyFromArgs(args: readonly string[]): JsonObject {
  const maxFilesChanged = optionalInt(args, "--max-files-changed") ?? optionalInt(args, "--max-files");
  const maxRiskLevel = optionalPatchRiskLevel(args, "--max-risk-level");
  return cleanCliJson({
    ...(maxFilesChanged !== undefined ? { maxFilesChanged } : {}),
    ...(optionalInt(args, "--max-insertions") !== undefined ? { maxInsertions: optionalInt(args, "--max-insertions") } : {}),
    ...(optionalInt(args, "--max-deletions") !== undefined ? { maxDeletions: optionalInt(args, "--max-deletions") } : {}),
    ...(optionalInt(args, "--max-binary-files") !== undefined ? { maxBinaryFiles: optionalInt(args, "--max-binary-files") } : {}),
    ...(optionalInt(args, "--max-omitted-files") !== undefined ? { maxOmittedFiles: optionalInt(args, "--max-omitted-files") } : {}),
    ...(hasFlag(args, "--allow-diff-truncated") || hasFlag(args, "--allow-truncated") ? { allowDiffTruncated: true } : {}),
    ...(hasFlag(args, "--allow-diff-omitted") || hasFlag(args, "--allow-omitted-diff") ? { allowDiffOmitted: true } : {}),
    ...(valuesAfter(args, "--protected-path").length > 0 ? { protectedPathPatterns: valuesAfter(args, "--protected-path") } : {}),
    ...(valuesAfter(args, "--warning-path").length > 0 ? { warningPathPatterns: valuesAfter(args, "--warning-path") } : {}),
    ...(maxRiskLevel !== undefined ? { maxRiskLevel } : {})
  });
}

export async function delegatedWorkRunCommand(
  args: string[],
  deps: DelegatedWorkRunCommandDeps
): Promise<number> {
  const childCommand = valueAfter(args, "--command");
  if (!childCommand) {
    throw new Error("Usage: omega delegated-work run --command <cli> --task \"...\" [--arg exec] [--store .omega/delegated-work.json] [--subagent-session-store .omega/subagent-sessions.json]");
  }
  const task = await subagentTaskFromArgs(args);
  const timeoutMs = optionalInt(args, "--timeout-ms");
  const runtime = subagentRuntimeFromArgs(args, childCommand);
  const cwd = path.resolve(valueAfter(args, "--cwd") ?? process.cwd());
  const env = envFromArgs(args);
  const stdin = valueAfter(args, "--stdin");
  const trace = new InMemoryTraceSink();
  const profile = createShellSubagentProfile({
    id: valueAfter(args, "--profile-id") ?? `delegated_${runtime}`,
    name: valueAfter(args, "--profile-name") ?? `${runtime} delegated worker`,
    runtime,
    command: childCommand,
    args: valuesAfter(args, "--arg"),
    cwd: ".",
    ...(env !== undefined ? { env } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  });
  const subagentSessionStorePath = valueAfter(args, "--subagent-session-store") ??
    valueAfter(args, "--session-store") ??
    ".omega/subagent-sessions.json";
  const supervisor = new SubagentSupervisor({
    store: redactingSubagentSessionStore(new FileSubagentSessionStore(subagentSessionStorePath), subagentRedactionSecrets(args, profile.env))
  });
  const sandbox = subagentSandboxFromArgs(args, cwd);
  const capturePatch = hasFlag(args, "--capture-patch");
  let capturePatchBase = valueAfter(args, "--patch-base") ?? valueAfter(args, "--base-ref"); let snapshot: TreeSnapshot | undefined;
  if (capturePatch && capturePatchBase !== undefined) {
    ({ base: capturePatchBase, snapshot } = await prepareSnapshotCapture(cwd, capturePatchBase, (base) => resolveCodeWorkerPatchCaptureBase(cwd, base)));
  }
  if (capturePatch && capturePatchBase === undefined && snapshot === undefined) {
    const head = await runGitCapture(cwd, ["rev-parse", "HEAD"]);
    if (head.exitCode === 0 && head.stdout.trim().length > 0) {
      capturePatchBase = head.stdout.trim();
    }
  }
  let session: SubagentSessionRecord;
  try {
    const started = await supervisor.start({
      task,
      profile,
      sandbox,
      trace: teeWithDefaultTraceEgress(trace),
      parent: {
        traceId: valueAfter(args, "--trace-id") ?? "trace_cli_delegated_work",
        runId: valueAfter(args, "--run-id") ?? "run_cli_delegated_work"
      },
      ...(stdin !== undefined ? { stdin } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      metadata: {
        source: "omega-cli",
        surface: "delegated-work-run",
        workspace: cwd
      }
    });
    session = await supervisor.wait(started.id);
  } finally {
    supervisor.dispose();
  }

  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  const storePath = delegatedWorkStorePath(args);
  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const patchRefs: string[] = [];
    let patchCaptureRecordJson: OmegaDelegatedWorkArtifactRecord | undefined;
    let patchCaptureSummary: string | undefined;
    if (capturePatch) {
      const maxUntracked = optionalInt(args, "--max-untracked-files") ?? 500;
      const patchInputs = await patchInputsAtEnd(cwd, snapshot, () => captureGitWorkingTreePatchInputs(cwd, capturePatchBase, maxUntracked));
      const maxDiffBytes = optionalInt(args, "--max-diff-bytes");
      const maxFiles = optionalInt(args, "--max-files");
      const capture = createOmegaWorkerPatchCaptureFromGit(cleanCliJson({
        method: snapshot !== undefined ? "file-snapshot" : "git-working-tree",
        workspaceRef: valueAfter(args, "--workspace-ref"),
        baseRef: patchInputs.baseRef,
        headRef: patchInputs.headRef,
        sessionId: `delegated-work-${session.id}`,
        planId: valueAfter(args, "--plan-id"),
        workItemId: valueAfter(args, "--work-item-id"),
        worktreeLeaseId: valueAfter(args, "--worktree-lease-id"),
        statusPorcelain: patchInputs.statusPorcelain,
        numstat: patchInputs.numstat,
        diffText: hasFlag(args, "--no-patch-diff") ? undefined : patchInputs.diffText,
        ...(maxDiffBytes !== undefined ? { maxDiffBytes } : {}),
        ...(maxFiles !== undefined ? { maxFiles } : {}),
        ...(hasFlag(args, "--no-redact-patch") ? { redactSecrets: false } : {}),
        ...(patchInputs.omittedUntracked !== undefined ? { metadata: { omittedUntracked: [...patchInputs.omittedUntracked] } } : {})
      }) as unknown as Parameters<typeof createOmegaWorkerPatchCaptureFromGit>[0]);
      const patchRecord = await store.save({
        artifact: capture,
        source: "omega-cli:delegated-work-run-patch",
        tags: uniqueCliStrings(["worker-patch-capture", session.id, ...valuesAfter(args, "--tag")])
      });
      patchRefs.push(`omega://delegated-work-artifact-records/${patchRecord.id}`);
      patchCaptureRecordJson = omegaDelegatedWorkArtifactRecordToJson(patchRecord);
      patchCaptureSummary = capture.summary;
    }

    const artifact = withWorkerRoot(createDelegatedWorkSessionFromSubagentSession(session, {
      ...delegatedWorkFromSubagentOptions(args),
      ...(patchRefs.length > 0 ? { patchRefs } : {})
    }), cwd);
    const recordId = valueAfter(args, "--record-id") ?? valueAfter(args, "--id");
    const createdAt = valueAfter(args, "--created-at");
    const recordMetadata = jsonObjectArg(args, "--record-metadata-json");
    const record = await store.save({
      ...(recordId !== undefined ? { id: recordId } : {}),
      artifact,
      source: valueAfter(args, "--source") ?? "terminal-worker",
      tags: uniqueCliStrings(["terminal-worker", ...valuesAfter(args, "--tag")]),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(recordMetadata !== undefined ? { metadata: recordMetadata } : {})
    });

    if (hasFlag(args, "--json")) {
      writeJson(cleanCliJson({
        storePath,
        subagentSessionStorePath,
        subagentSession: delegatedWorkSubagentSessionSummary(session),
        record: omegaDelegatedWorkArtifactRecordToJson(record),
        ...(patchCaptureRecordJson !== undefined ? { patchCapture: patchCaptureRecordJson } : {}),
        traceEvents: trace.events.length,
        ...(traceOut !== undefined ? { traceOut } : {})
      }));
    } else {
      deps.printDelegatedWorkRecord({ storePath, record, json: false });
      process.stdout.write(`Subagent session: ${session.id}\nSession store: ${subagentSessionStorePath}\nReplay: omega://subagent-sessions/${session.id}/replay\n`);
      if (patchCaptureRecordJson !== undefined) {
        process.stdout.write(`Patch capture: ${String(patchCaptureRecordJson.id)} (${patchCaptureSummary ?? ""})\n`);
      }
    }
    return session.status === "succeeded" ? 0 : 1;
  });
}

async function subagentTaskFromArgs(args: readonly string[]): Promise<string> {
  const task = await rawSubagentTaskFromArgs(args);
  // An empty task would be saved as a session the store then refuses to load, poisoning every later run.
  if (task.trim().length === 0) {
    throw new Error("The task is empty: pass --task \"...\" or a non-empty --task-file.");
  }
  return task;
}

async function rawSubagentTaskFromArgs(args: readonly string[]): Promise<string> {
  const inline = valueAfter(args, "--task");
  if (inline !== undefined) {
    return inline;
  }
  const taskFile = valueAfter(args, "--task-file");
  if (taskFile === "-") {
    return readStdin();
  }
  if (taskFile) {
    return readFile(taskFile, "utf8");
  }
  throw new Error("Usage: omega delegated-work run --command <cli> --task \"...\" [--arg exec]");
}

function subagentRuntimeFromArgs(args: readonly string[], command: string): SubagentRuntimeKind {
  const runtime = valueAfter(args, "--runtime");
  if (!runtime) {
    return inferRuntime(command);
  }
  if (
    runtime === "code-agent" ||
    runtime === "review-agent" ||
    runtime === "local-gateway" ||
    runtime === "local-operator" ||
    runtime === "omega" ||
    runtime === "shell" ||
    runtime === "custom"
  ) {
    return runtime;
  }
  throw new Error(`Unsupported subagent runtime: ${runtime}`);
}

function envFromArgs(args: readonly string[]): Record<string, string> | undefined {
  const entries = valuesAfter(args, "--env");
  if (!entries.length) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new Error(`Invalid --env value: ${entry}. Expected KEY=value.`);
    }
    env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return env;
}

function delegatedWorkFromSubagentOptions(
  args: readonly string[]
): NonNullable<Parameters<typeof createDelegatedWorkSessionFromSubagentSession>[1]> {
  const planId = valueAfter(args, "--plan-id");
  const workItemId = valueAfter(args, "--work-item-id");
  const contextLeaseIds = valuesAfter(args, "--context-lease-id");
  const worktreeLeaseIds = valuesAfter(args, "--worktree-lease-id");
  const artifactRefs = valuesAfter(args, "--artifact-ref");
  const proofReceiptRefs = uniqueCliStrings([
    ...valuesAfter(args, "--proof-ref"),
    ...valuesAfter(args, "--proof-receipt-ref")
  ]);
  const evidenceRefs = valuesAfter(args, "--evidence-ref");
  const metadata = jsonObjectArg(args, "--metadata-json");
  return {
    ...(planId !== undefined ? { planId } : {}),
    ...(workItemId !== undefined ? { workItemId } : {}),
    ...(contextLeaseIds.length > 0 ? { contextLeaseIds } : {}),
    ...(worktreeLeaseIds.length > 0 ? { worktreeLeaseIds } : {}),
    ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
    ...(proofReceiptRefs.length > 0 ? { proofReceiptRefs } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function delegatedWorkSubagentSessionSummary(record: SubagentSessionRecord): JsonObject {
  const result = record.result;
  return {
    id: record.id,
    profileId: record.profileId,
    profileName: record.profileName,
    runtime: record.runtime,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    ...(record.parent !== undefined ? { parent: jsonValue(record.parent) } : {}),
    ...(record.memoryScope !== undefined ? { memoryScope: jsonValue(record.memoryScope) } : {}),
    budget: { maxDurationMs: record.budget.maxDurationMs },
    replayUri: `omega://subagent-sessions/${record.id}/replay`,
    ...(result !== undefined
      ? {
          result: {
            id: result.id,
            status: result.status,
            startedAt: result.startedAt,
            endedAt: result.endedAt,
            durationMs: result.durationMs,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            cancelled: result.cancelled,
            timeoutMs: result.timeoutMs,
            stdoutBytes: result.evidence.stdoutBytes,
            stderrBytes: result.evidence.stderrBytes,
            summary: result.summary
          }
        }
      : {}),
    ...(record.error !== undefined ? { error: record.error } : {})
  };
}

function delegatedWorkStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ??
    valueAfter(args, "--delegated-work-store") ??
    ".omega/delegated-work.json";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function normalizeServerUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function delegatedWorkServerAuthFromArgs(args: readonly string[]): OmegaCliServerAuth {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = process.env[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by --server-api-key-env.`);
  }
  return {
    enabled: true,
    headers: {
      authorization: `Bearer ${apiKey}`
    }
  };
}

function positionalArgs(args: readonly string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function optionalInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalPatchRiskLevel(
  args: readonly string[],
  flag: string
): "low" | "medium" | "high" | "critical" | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  if (value === "low" || value === "medium" || value === "high" || value === "critical") {
    return value;
  }
  throw new Error(`${flag} must be low, medium, high, or critical.`);
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = jsonValue(JSON.parse(value));
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function uniqueCliStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter((value) => value.length > 0)));
}

function cleanCliJson(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(
    Object.entries(value).filter(([, entryValue]) => entryValue !== undefined)
  ) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function jsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

async function readStdin(): Promise<string> {
  return readStdinBounded(process.stdin);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage, maskCaughtErrorText } from "./environment-variable-name.js";

// Imported last (hoisted) so the line numbers above are unchanged.
import { patchInputsAtEnd, prepareSnapshotCapture, type TreeSnapshot } from "./patch-capture-snapshot.js";

// Imported last (hoisted) so the line numbers above are unchanged.
import { createDelegatedWorkSession, type DelegatedWorkSession } from "@omega/core";

/**
 * The session with the worker's directory recorded as its sandbox root (`{ mode: "local", root }`), so `delegated-work
 * review` and `merge` run their commands in that directory, not wherever they are started.
 */
function withWorkerRoot(lowered: DelegatedWorkSession, root: string): DelegatedWorkSession {
  return createDelegatedWorkSession({
    sessionId: lowered.sessionId, createdAt: lowered.createdAt, updatedAt: lowered.updatedAt, status: lowered.status, objective: lowered.objective,
    ...(lowered.planId !== undefined ? { planId: lowered.planId } : {}), ...(lowered.workItemId !== undefined ? { workItemId: lowered.workItemId } : {}),
    worker: lowered.worker, integrator: lowered.integrator, ...(lowered.reviewer !== undefined ? { reviewer: lowered.reviewer } : {}),
    runtime: lowered.runtime, task: lowered.task, contextLeaseIds: lowered.contextLeaseIds, worktreeLeaseIds: lowered.worktreeLeaseIds,
    transcriptRefs: lowered.transcriptRefs, artifactRefs: lowered.artifactRefs, proofReceiptRefs: lowered.proofReceiptRefs, patchRefs: lowered.patchRefs,
    evidenceRefs: lowered.evidenceRefs, ...(lowered.budget !== undefined ? { budget: lowered.budget } : {}),
    ...(lowered.metadata !== undefined ? { metadata: lowered.metadata } : {}),
    sandbox: { mode: "local", root }
  });
}
