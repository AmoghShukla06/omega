import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  OMEGA_TERMINAL_BENCH_AGENT_IMPORT_PATH,
  OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_FEEDBACK_PROTOCOL,
  assertTerminalBenchOfficialRunExecutionReceiptMatches,
  createTerminalBenchOfficialGateResult,
  createTerminalBenchOfficialGateResultForPolicyPreset,
  createTerminalBenchOfficialFailureFeedback,
  createTerminalBenchOfficialRunExecutionReceipt,
  createTerminalBenchHarborRepairProof,
  createTerminalBenchOfficialRunManifest,
  createTerminalBenchOfficialRunManifestForPolicyPreset,
  createTerminalBenchOmegaOfficialRunManifest,
  evaluateTerminalBenchBridgeVerification,
  importTerminalBenchOfficialRunEvidence,
  parseTerminalBenchOfficialRunExecutionReceiptArtifact,
  summarizeTerminalBenchOfficialFailureFeedback,
  terminalBenchOfficialFailureFeedbackToJson,
  terminalBenchOfficialRunExecutionReceiptToJson,
  terminalBenchHarborRepairProofToJson,
  terminalBenchTerminalExecCommandsFromToolResults,
  terminalBenchAttemptFeedbackBridgeHint,
  terminalBenchAttemptStrategyIdsEnv,
  terminalBenchAttemptStrategyIdsFromFeedback,
  validateTerminalBenchOfficialHarborJob,
  type TerminalBenchAttemptStrategyFeedback,
  type TerminalBenchHarborRepairProof,
  type TerminalBenchBridgeTerminalExecCommand,
  type TerminalBenchBridgeVerificationSummary,
  type TerminalBenchOfficialGateResult,
  type TerminalBenchOfficialRunExecutionReceipt,
  type TerminalBenchOfficialFailureFeedback,
  type TerminalBenchOfficialLauncher,
  type TerminalBenchOfficialRunEvidence,
  type TerminalBenchOfficialRunKind,
  type TerminalBenchOfficialRunManifest,
  type TerminalBenchOfficialRunOptions,
  type TerminalBenchOfficialRunner
} from "@omega/bench";
import type { EvalSuiteResult, JsonObject } from "@omega/core";
import { withTerminalBenchRepairRunStore } from "./bench-run-stores.js";
import { envKeys, loadEnvFile } from "./cli-env.js";
import { OmegaConnectStore } from "./connect/store.js";
import { requestsHelp } from "./cli-command-help.js";

export async function benchOfficialPlanCommand(args: string[]): Promise<number> {
  assertHarborPlanPrerequisites(args);
  const manifest = await officialManifestFromArgs(args);
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, manifest);
  }

  printOfficialManifest(manifest, {
    ...(out !== undefined ? { out } : {}),
    json: hasFlag(args, "--json")
  });
  return 0;
}

export async function benchOfficialRunCommand(args: string[]): Promise<number> {
  const manifest = await officialManifestFromArgs(args);
  const receiptOut = valueAfter(args, "--receipt-out");
  if (hasFlag(args, "--dry-run")) {
    const out = valueAfter(args, "--out");
    if (out !== undefined) {
      await writeJsonFile(out, manifest);
    }
    printOfficialManifest(manifest, {
      ...(out !== undefined ? { out } : {}),
      json: hasFlag(args, "--json")
    });
    return 0;
  }

  const importRequested = hasFlag(args, "--import");
  const explicitRunDir = valueAfter(args, "--run-dir");
  const expectedRunDir = explicitRunDir ?? officialRunDirFromManifest(manifest);
  const executionManifest = officialRunExecutionManifest(manifest, explicitRunDir);
  assertFreshOfficialHarborJob(executionManifest, expectedRunDir);
  const envFilePath = benchRunnerEnvFilePath(args);
  const startedAt = new Date().toISOString();
  let loadedEnvKeys: readonly string[] = [];
  let credentialEnvKeys: readonly string[] = [];
  let credentialSource: string | undefined;
  let sensitiveValues: readonly string[] = [];
  let exitCode: number;
  try {
    const fileEnv = await loadEnvFile(envFilePath);
    const manifestRunnerEnv = runnerEnvRecord(executionManifest.runnerEnv);
    const credential = await omegaCodexOauthEnvironment(args, executionManifest);
    const executionEnv = runnerExecutionEnv(fileEnv, manifestRunnerEnv, credential?.env);
    loadedEnvKeys = envKeys(fileEnv);
    credentialEnvKeys = credential?.keys ?? [];
    credentialSource = credential?.source;
    sensitiveValues = uniqueDefinedStrings([
      ...Object.values(fileEnv),
      ...Object.values(manifestRunnerEnv ?? {}),
      ...Object.values(credential?.env ?? {})
    ]);
    exitCode = await spawnOfficialRunner(executionManifest.executable, executionManifest.args, executionEnv, {
      inheritOutput: !hasFlag(args, "--json")
    });
    if (exitCode === 0 && executionManifest.runner === "harbor" && expectedRunDir !== undefined) {
      await waitForOfficialHarborJobCompletion(expectedRunDir);
    }
  } catch (error) {
    const endedAt = new Date().toISOString();
    const runnerSetupError = maskCaughtErrorText(error, redactSensitiveText(error instanceof Error ? error.message : String(error), sensitiveValues));
    const receipt = createOfficialRunReceipt({
      manifest: executionManifest,
      startedAt,
      endedAt,
      exitCode: 1,
      expectedRunDir,
      importRequested,
      importAttempted: false,
      receiptOut,
      envFilePath,
      loadedEnvKeys,
      credentialEnvKeys,
      credentialSource,
      runnerSetupError
    });
    await maybeWriteOfficialRunReceipt(receiptOut, receipt);
    if (hasFlag(args, "--json")) {
      writeJson({
        ...(receiptOut !== undefined ? { receiptOut: maskEchoedField(receiptOut) } : {}),
        runnerSetupError,
        receipt: terminalBenchOfficialRunExecutionReceiptToJson(receipt)
      });
    } else {
      process.stderr.write(`Official runner setup failed: ${runnerSetupError}\n`);
      if (receiptOut !== undefined) {
        printOfficialRunReceipt(receipt, receiptOut);
      }
    }
    return 1;
  }
  const endedAt = new Date().toISOString();
  if (exitCode !== 0) {
    let importedFailure: OfficialRunImportArtifacts | undefined;
    let importError: string | undefined;
    if (importRequested) {
      if (expectedRunDir === undefined) {
        importError = "--import for failed official-run requires --run-dir or a manifest with runId.";
      } else {
        try {
          importedFailure = await importOfficialRunArtifacts({
            args,
            manifest: executionManifest,
            runDir: expectedRunDir,
            metadata: {
              source: "omega-cli",
              command: "bench official-run",
              importedInRun: true,
              runnerExitCode: exitCode,
              runnerStatus: "failed"
            }
          });
        } catch (error) {
          importError = maskCaughtErrorText(error, redactSensitiveText(error instanceof Error ? error.message : String(error), sensitiveValues));
        }
      }
    }
    const receipt = createOfficialRunReceipt({
      manifest: executionManifest,
      startedAt,
      endedAt,
      exitCode,
      expectedRunDir,
      importRequested,
      evidence: importedFailure?.evidence,
      evidencePath: importedFailure?.out,
      receiptOut,
      envFilePath,
      loadedEnvKeys,
      credentialEnvKeys,
      credentialSource,
      importError
    });
    await maybeWriteOfficialRunReceipt(receiptOut, receipt);
    if (hasFlag(args, "--json")) {
      writeJson({
        ...(importedFailure?.out !== undefined ? { out: importedFailure.out } : {}),
        ...(importedFailure?.feedbackOut !== undefined ? { feedbackOut: importedFailure.feedbackOut } : {}),
        ...(receiptOut !== undefined ? { receiptOut } : {}),
        ...(importError !== undefined ? { importError } : {}),
        ...(importedFailure !== undefined
          ? {
            evidence: importedFailure.evidence,
            officialFailureFeedback: terminalBenchOfficialFailureFeedbackToJson(importedFailure.officialFailureFeedback),
            officialFailureFeedbackSummary: summarizeTerminalBenchOfficialFailureFeedback(importedFailure.officialFailureFeedback)
          }
          : {}),
        receipt: terminalBenchOfficialRunExecutionReceiptToJson(receipt)
      });
    } else {
      if (importedFailure !== undefined) {
        printOfficialEvidence(importedFailure.evidence, importedFailure.out);
        if (importedFailure.feedbackOut !== undefined) {
          process.stdout.write(`Official failure feedback: ${importedFailure.feedbackOut}\n`);
        }
      }
      if (receiptOut !== undefined) {
        printOfficialRunReceipt(receipt, receiptOut);
      }
    }
    return exitCode;
  }

  if (!importRequested) {
    const receipt = createOfficialRunReceipt({
      manifest: executionManifest,
      startedAt,
      endedAt,
      exitCode,
      expectedRunDir,
      importRequested,
      receiptOut,
      envFilePath,
      loadedEnvKeys,
      credentialEnvKeys,
      credentialSource
    });
    await maybeWriteOfficialRunReceipt(receiptOut, receipt);
    if (hasFlag(args, "--json")) {
      writeJson({
        ...(receiptOut !== undefined ? { receiptOut } : {}),
        receipt: terminalBenchOfficialRunExecutionReceiptToJson(receipt)
      });
    } else if (receiptOut !== undefined) {
      printOfficialRunReceipt(receipt, receiptOut);
    }
    return 0;
  }

  const runDir = expectedRunDir;
  let imported: OfficialRunImportArtifacts | undefined;
  let importError: string | undefined;
  if (runDir === undefined) {
    importError = "--import for official-run requires --run-dir or a manifest with runId.";
  } else {
    try {
      imported = await importOfficialRunArtifacts({
        args,
        manifest: executionManifest,
        runDir,
        metadata: {
          source: "omega-cli",
          command: "bench official-run",
          importedInRun: true
        }
      });
    } catch (error) {
      importError = maskCaughtErrorText(error, redactSensitiveText(error instanceof Error ? error.message : String(error), sensitiveValues));
    }
  }
  const commandExitCode = importError === undefined ? 0 : 1;
  const receipt = createOfficialRunReceipt({
    manifest: executionManifest,
    startedAt,
    endedAt,
    exitCode,
    commandExitCode,
    expectedRunDir: runDir,
    importRequested,
    evidence: imported?.evidence,
    evidencePath: imported?.out,
    receiptOut,
    envFilePath,
    loadedEnvKeys,
    credentialEnvKeys,
    credentialSource,
    importError
  });
  await maybeWriteOfficialRunReceipt(receiptOut, receipt);
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(imported?.out !== undefined ? { out: imported.out } : {}),
      ...(imported?.feedbackOut !== undefined ? { feedbackOut: imported.feedbackOut } : {}),
      ...(receiptOut !== undefined ? { receiptOut } : {}),
      ...(importError !== undefined ? { importError } : {}),
      ...(imported !== undefined
        ? {
          evidence: imported.evidence,
          officialFailureFeedback: terminalBenchOfficialFailureFeedbackToJson(imported.officialFailureFeedback),
          officialFailureFeedbackSummary: summarizeTerminalBenchOfficialFailureFeedback(imported.officialFailureFeedback)
        }
        : {}),
      receipt: terminalBenchOfficialRunExecutionReceiptToJson(receipt)
    });
  } else {
    if (imported !== undefined) {
      printOfficialEvidence(imported.evidence, imported.out);
      if (imported.feedbackOut !== undefined) {
        process.stdout.write(`Official failure feedback: ${imported.feedbackOut}\n`);
      }
    }
    if (importError !== undefined) {
      process.stderr.write(`Official run import failed: ${importError}\n`);
    }
    if (receiptOut !== undefined) {
      printOfficialRunReceipt(receipt, receiptOut);
    }
  }
  return commandExitCode;
}

export async function benchOfficialResumeCommand(args: string[]): Promise<number> {
  if (valueAfter(args, "--manifest") === undefined) {
    throw new Error("Usage: omega bench official-resume <jobPath> --manifest manifest.json --receipt-out receipt.json [--previous-receipt receipt.json]");
  }
  const jobPath = valueAfter(args, "--job-path")
    ?? valueAfter(args, "--run-dir")
    ?? firstPositionalArg(args, [
      "--manifest",
      "--job-path",
      "--run-dir",
      "--receipt",
      "--previous-receipt",
      "--receipt-out",
      "--evidence-out",
      "--out",
      "--feedback-out",
      "--failure-feedback-out",
      "--runner-env-file",
      "--env-file"
    ]);
  if (jobPath === undefined) {
    throw new Error("Usage: omega bench official-resume <jobPath> --manifest manifest.json --receipt-out receipt.json [--previous-receipt receipt.json]");
  }

  const explicitPreviousReceiptPath = valueAfter(args, "--previous-receipt") ?? valueAfter(args, "--receipt");
  const requestedReceiptOut = valueAfter(args, "--receipt-out");
  const receiptOut = requestedReceiptOut ?? explicitPreviousReceiptPath;
  if (receiptOut === undefined) {
    throw new Error("official-resume requires --receipt-out or --previous-receipt so the refreshed receipt is persisted.");
  }

  const manifest = await officialManifestFromArgs(args);
  const job = await validateTerminalBenchOfficialHarborJob({ manifest, jobPath });
  if (await officialHarborJobState(job.jobPath) === "running") {
    throw new Error(`Official Harbor job is already running: ${job.jobPath}. Wait for the existing official-run invocation instead of resuming it.`);
  }
  const previousReceiptPath = explicitPreviousReceiptPath
    ?? (existsSync(receiptOut) ? receiptOut : undefined);
  const previousReceipt = previousReceiptPath !== undefined
    ? parseTerminalBenchOfficialRunExecutionReceiptArtifact(
      await readJsonFile(previousReceiptPath),
      previousReceiptPath
    )
    : undefined;
  if (previousReceipt !== undefined) {
    assertTerminalBenchOfficialRunExecutionReceiptMatches(previousReceipt, {
      manifest,
      expectedRunDir: job.jobPath
    });
  }

  const invocation = officialHarborResumeInvocation(manifest, job.jobPath);
  const envFilePath = benchRunnerEnvFilePath(args);
  const startedAt = new Date().toISOString();
  let loadedEnvKeys: readonly string[] = [];
  let credentialEnvKeys: readonly string[] = [];
  let credentialSource: string | undefined;
  let sensitiveValues: readonly string[] = [];
  let runnerExitCode: number;
  try {
    const fileEnv = await loadEnvFile(envFilePath);
    const manifestRunnerEnv = runnerEnvRecord(manifest.runnerEnv);
    const credential = await omegaCodexOauthEnvironment(args, manifest);
    loadedEnvKeys = envKeys(fileEnv);
    credentialEnvKeys = credential?.keys ?? [];
    credentialSource = credential?.source;
    sensitiveValues = uniqueDefinedStrings([
      ...Object.values(fileEnv),
      ...Object.values(manifestRunnerEnv ?? {}),
      ...Object.values(credential?.env ?? {})
    ]);
    if (!hasFlag(args, "--json")) {
      process.stdout.write(`Resuming official Harbor job: ${job.jobPath}\n`);
    }
    runnerExitCode = await spawnOfficialRunner(
      invocation.executable,
      invocation.args,
      runnerExecutionEnv(fileEnv, manifestRunnerEnv, credential?.env),
      { inheritOutput: false }
    );
    if (runnerExitCode === 0) {
      await waitForOfficialHarborJobCompletion(job.jobPath);
    }
  } catch (error) {
    const endedAt = new Date().toISOString();
    const runnerSetupError = maskCaughtErrorText(error, redactSensitiveText(error instanceof Error ? error.message : String(error), sensitiveValues));
    const receipt = createOfficialRunReceipt({
      manifest,
      command: invocation.command,
      operation: "bench official-resume",
      startedAt,
      endedAt,
      exitCode: 1,
      expectedRunDir: job.jobPath,
      importRequested: true,
      importAttempted: false,
      receiptOut,
      envFilePath,
      loadedEnvKeys,
      credentialEnvKeys,
      credentialSource,
      runnerSetupError,
      ...(previousReceipt !== undefined ? { previousReceipt } : {}),
      ...(previousReceiptPath !== undefined ? { previousReceiptPath } : {})
    });
    await maybeWriteOfficialRunReceipt(receiptOut, receipt);
    if (hasFlag(args, "--json")) {
      writeJson({
        receiptOut: maskEchoedField(receiptOut),
        runnerSetupError,
        receipt: terminalBenchOfficialRunExecutionReceiptToJson(receipt)
      });
    } else {
      process.stderr.write(`Official Harbor resume setup failed: ${runnerSetupError}\n`);
      printOfficialRunReceipt(receipt, receiptOut);
    }
    return 1;
  }

  let imported: OfficialRunImportArtifacts | undefined;
  let importError: string | undefined;
  try {
    imported = await importOfficialRunArtifacts({
      args,
      manifest,
      runDir: job.jobPath,
      metadata: {
        source: "omega-cli",
        command: "bench official-resume",
        importedInRun: true,
        resumed: true,
        runnerExitCode,
        runnerStatus: runnerExitCode === 0 ? "succeeded" : "failed",
        ...(previousReceipt !== undefined ? { resumedFromReceiptId: previousReceipt.id } : {})
      }
    });
  } catch (error) {
    importError = maskCaughtErrorText(error, redactSensitiveText(error instanceof Error ? error.message : String(error), sensitiveValues));
  }

  const endedAt = new Date().toISOString();
  const commandExitCode = runnerExitCode === 0 && imported === undefined ? 1 : runnerExitCode;
  const receipt = createOfficialRunReceipt({
    manifest,
    command: invocation.command,
    operation: "bench official-resume",
    startedAt,
    endedAt,
    exitCode: runnerExitCode,
    commandExitCode,
    runnerExitCode,
    expectedRunDir: job.jobPath,
    importRequested: true,
    evidence: imported?.evidence,
    evidencePath: imported?.out,
    receiptOut,
    envFilePath,
    loadedEnvKeys,
    credentialEnvKeys,
    credentialSource,
    importError,
    ...(previousReceipt !== undefined ? { previousReceipt } : {}),
    ...(previousReceiptPath !== undefined ? { previousReceiptPath } : {})
  });
  await maybeWriteOfficialRunReceipt(receiptOut, receipt);

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(imported?.out !== undefined ? { out: imported.out } : {}),
      ...(imported?.feedbackOut !== undefined ? { feedbackOut: imported.feedbackOut } : {}),
      receiptOut,
      ...(importError !== undefined ? { importError } : {}),
      ...(imported !== undefined
        ? {
          evidence: imported.evidence,
          officialFailureFeedback: terminalBenchOfficialFailureFeedbackToJson(imported.officialFailureFeedback),
          officialFailureFeedbackSummary: summarizeTerminalBenchOfficialFailureFeedback(imported.officialFailureFeedback)
        }
        : {}),
      receipt: terminalBenchOfficialRunExecutionReceiptToJson(receipt)
    });
  } else {
    if (imported !== undefined) {
      printOfficialEvidence(imported.evidence, imported.out);
      if (imported.feedbackOut !== undefined) {
        process.stdout.write(`Official failure feedback: ${imported.feedbackOut}\n`);
      }
    }
    if (importError !== undefined) {
      process.stderr.write(`Official Harbor resume import failed: ${importError}\n`);
    }
    printOfficialRunReceipt(receipt, receiptOut);
  }
  return commandExitCode;
}

export async function benchOfficialImportCommand(args: string[]): Promise<number> {
  const runDir = valueAfter(args, "--run-dir") ?? firstPositionalArg(args, ["--run-dir", "--manifest", "--out", "--feedback-out", "--failure-feedback-out"]);
  if (!runDir) {
    throw new Error("Usage: omega bench official-import <runDir> [--manifest manifest.json] [--out evidence.json] [--json]");
  }
  const manifest = valueAfter(args, "--manifest") !== undefined ? await officialManifestFromArgs(args) : undefined;
  const evidence = await importTerminalBenchOfficialRunEvidence({
    runDir,
    ...(manifest !== undefined ? { manifest } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, evidence);
  }
  const feedbackOut = valueAfter(args, "--feedback-out") ?? valueAfter(args, "--failure-feedback-out");
  const officialFailureFeedback = createTerminalBenchOfficialFailureFeedback({
    evidence,
    ...(out !== undefined ? { evidencePath: out } : {}),
    ...(feedbackOut !== undefined ? { feedbackOut } : {}),
    metadata: {
      source: "omega-cli",
      command: "bench official-import"
    }
  });
  if (feedbackOut !== undefined) {
    await writeJsonFile(feedbackOut, terminalBenchOfficialFailureFeedbackToJson(officialFailureFeedback));
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      ...(feedbackOut !== undefined ? { feedbackOut } : {}),
      evidence,
      officialFailureFeedback: terminalBenchOfficialFailureFeedbackToJson(officialFailureFeedback),
      officialFailureFeedbackSummary: summarizeTerminalBenchOfficialFailureFeedback(officialFailureFeedback)
    });
    return 0;
  }

  printOfficialEvidence(evidence, out);
  if (feedbackOut !== undefined) {
    process.stdout.write(`Official failure feedback: ${feedbackOut}\n`);
  }
  return 0;
}

export async function benchOfficialGateCommand(args: string[]): Promise<number> {
  const evidencePath = valueAfter(args, "--evidence") ?? firstPositionalArg(args, [
    "--evidence",
    "--out",
    "--id",
    "--name",
    "--preset",
    "--min-accuracy",
    "--min-resolved-trials",
    "--max-unresolved-trials",
    "--allowed-run-kind",
    "--max-failure-mode",
    "--max-integrity-violations",
    "--require-bridge-verification",
    "--no-require-bridge-verification",
    "--require-bridge-executed-command",
    "--no-require-bridge-executed-command",
    "--require-proof-grade-verification",
    "--require-executed-verification-command",
    "--require-verification-command-proof",
    "--metadata"
  ]);
  if (!evidencePath) {
    throw new Error("Usage: omega bench official-gate <evidence.json> [--min-accuracy 0.9] [--require-bridge-verification] [--require-bridge-executed-command] [--out eval-result.json] [--json]");
  }
  const evidence = parseOfficialEvidence(JSON.parse(await readFile(evidencePath, "utf8")) as unknown, evidencePath);
  const gateOptions = {
    ...(valueAfter(args, "--id") !== undefined ? { id: valueAfter(args, "--id")! } : {}),
    ...(valueAfter(args, "--name") !== undefined ? { name: valueAfter(args, "--name")! } : {}),
    ...(optionalNumber(args, "--min-accuracy") !== undefined ? { minAccuracy: optionalNumber(args, "--min-accuracy")! } : {}),
    ...optionalPositiveInt(args, "--min-resolved-trials", "minResolvedTrials"),
    ...optionalNonNegativeInt(args, "--max-unresolved-trials", "maxUnresolvedTrials"),
    ...optionalBooleanFlag(args, "--require-leaderboard-compatible", "--no-require-leaderboard-compatible", "requireLeaderboardCompatible"),
    ...optionalBooleanFlag(args, "--require-dataset-pinned", "--no-require-dataset-pinned", "requireDatasetPinned"),
    ...optionalBooleanFlag(args, "--require-bridge-verification", "--no-require-bridge-verification", "requireBridgeVerification"),
    ...optionalBooleanFlag(args, "--require-bridge-executed-command", "--no-require-bridge-executed-command", "requireBridgeExecutedCommand"),
    ...(hasFlag(args, "--require-proof-grade-verification") || hasFlag(args, "--require-verification-proof") ? { requireBridgeVerification: true } : {}),
    ...(hasFlag(args, "--require-executed-verification-command") || hasFlag(args, "--require-verification-command-proof") ? { requireBridgeExecutedCommand: true } : {}),
    allowedRunKinds: valuesAfter(args, "--allowed-run-kind").map(officialRunKindFromArg),
    maxFailureModeCounts: maxFailureModeCountsFromArgs(args),
    ...optionalNonNegativeInt(args, "--max-integrity-violations", "maxIntegrityViolations"),
    ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {})
  };
  const preset = valueAfter(args, "--preset");
  const gateResult = preset !== undefined
    ? createTerminalBenchOfficialGateResultForPolicyPreset(evidence, preset, gateOptions)
    : createTerminalBenchOfficialGateResult(evidence, gateOptions);
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, withOmegaEvidenceIntegrity(gateResult.evalResult));
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      gate: gateResult
    });
    // The verdict is the exit code in BOTH output modes: `gate --json && publish` must not publish a failed gate.
    return gateResult.passed ? 0 : 1;
  }

  process.stdout.write(
    [
      `Terminal-Bench official gate: ${gateResult.passed ? "passed" : "failed"}`,
      `Eval result: ${gateResult.evalResult.id}`,
      `Evidence: ${gateResult.evidenceId}`,
      `Score: ${(gateResult.evalResult.score * 100).toFixed(2)}%`,
      `Threshold: ${(gateResult.thresholds.minAccuracy * 100).toFixed(2)}%`,
      `Integrity violations: ${gateResult.evalResult.metadata?.integrityViolations ?? 0} (allowed ${gateResult.thresholds.maxIntegrityViolations})`,
      `Bridge verification: ${bridgeVerificationSummaryLine(gateResult.evalResult.metadata)}${gateResult.thresholds.requireBridgeVerification ? " (required)" : ""}`,
      `Bridge retry policy: ${bridgeRetryPolicySummaryLine(gateResult.evalResult.metadata)}`,
      `Executed verification commands: ${bridgeExecutedCommandSummaryLine(gateResult.evalResult.metadata)}${gateResult.thresholds.requireBridgeExecutedCommand ? " (required)" : ""}`,
      out !== undefined ? `Eval result written: ${out}` : undefined,
      "",
      "Reasons:",
      ...(gateResult.reasons.length ? gateResult.reasons.map((reason) => `- ${reason}`) : ["- none"])
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n"
  );
  return gateResult.passed ? 0 : 1;
}

export async function benchBridgeVerifyCommand(args: string[]): Promise<number> {
  if (requestsHelp(args)) {
    process.stdout.write("Usage: omega bench bridge-verify [artifact.json] [--content-file response.txt] [--bridge-result result.json] [--code-worker-run run.json] [--tool-results results.json] [--out receipt.json] [--check] [--json]\n\nProvide saved content through an artifact or one of the input options. Verify the evidence without running the benchmark.\n");
    return 0;
  }
  const input = await bridgeVerificationInputFromArgs(args);
  const verification = evaluateTerminalBenchBridgeVerification(input.content, input.terminalExecCommands);
  const receipt: BridgeVerificationReceipt = {
    protocol: "omega-terminal-bench-bridge-verification-check/v0",
    status: verification.passed ? "passed" : "failed",
    passed: verification.passed,
    verification,
    input: {
      contentSource: input.contentSource,
      terminalExecCommandSources: [...input.terminalExecCommandSources],
      terminalExecCommands: input.terminalExecCommands.length
    }
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, receipt);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      receipt
    });
  } else {
    printBridgeVerificationReceipt(receipt, out);
  }
  return verification.passed || !hasFlag(args, "--check") ? 0 : 1;
}

interface BridgeVerificationCommandInput {
  readonly content: string;
  readonly contentSource: string;
  readonly terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[];
  readonly terminalExecCommandSources: readonly string[];
}

interface OfficialRunImportArtifacts {
  readonly evidence: TerminalBenchOfficialRunEvidence;
  readonly officialFailureFeedback: TerminalBenchOfficialFailureFeedback;
  readonly out?: string;
  readonly feedbackOut?: string;
}

async function importOfficialRunArtifacts(input: {
  readonly args: readonly string[];
  readonly manifest: TerminalBenchOfficialRunManifest;
  readonly runDir: string;
  readonly metadata: JsonObject;
}): Promise<OfficialRunImportArtifacts> {
  const evidence = await importTerminalBenchOfficialRunEvidence({ runDir: input.runDir, manifest: input.manifest });
  const out = valueAfter(input.args, "--evidence-out") ?? valueAfter(input.args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, evidence);
  }
  const feedbackOut = valueAfter(input.args, "--feedback-out") ?? valueAfter(input.args, "--failure-feedback-out");
  const officialFailureFeedback = createTerminalBenchOfficialFailureFeedback({
    evidence,
    ...(out !== undefined ? { evidencePath: out } : {}),
    ...(feedbackOut !== undefined ? { feedbackOut } : {}),
    metadata: input.metadata
  });
  if (feedbackOut !== undefined) {
    await writeJsonFile(feedbackOut, terminalBenchOfficialFailureFeedbackToJson(officialFailureFeedback));
  }
  return {
    evidence,
    officialFailureFeedback,
    ...(out !== undefined ? { out } : {}),
    ...(feedbackOut !== undefined ? { feedbackOut } : {})
  };
}

interface BridgeVerificationReceipt {
  readonly protocol: "omega-terminal-bench-bridge-verification-check/v0";
  readonly status: "passed" | "failed";
  readonly passed: boolean;
  readonly verification: TerminalBenchBridgeVerificationSummary;
  readonly input: JsonObject;
}

async function bridgeVerificationInputFromArgs(args: readonly string[]): Promise<BridgeVerificationCommandInput> {
  const contentFile = valueAfter(args, "--content-file") ?? valueAfter(args, "--content");
  const bridgeResultPath = valueAfter(args, "--bridge-result") ?? valueAfter(args, "--result");
  const codeWorkerRunPath = valueAfter(args, "--code-worker-run") ?? valueAfter(args, "--run");
  const artifactPath = valueAfter(args, "--artifact") ?? firstPositionalArg(args, [
    "--artifact",
    "--content-file",
    "--content",
    "--bridge-result",
    "--result",
    "--code-worker-run",
    "--run",
    "--tool-results",
    "--out"
  ]);

  let content: string | undefined;
  let contentSource: string | undefined;
  const terminalExecCommands: TerminalBenchBridgeTerminalExecCommand[] = [];
  const terminalExecCommandSources: string[] = [];

  if (contentFile !== undefined) {
    content = await readFile(contentFile, "utf8");
    contentSource = contentFile;
  }

  if (bridgeResultPath !== undefined) {
    const bridgeResult = await readJsonFile(bridgeResultPath);
    if (!isJsonObject(bridgeResult)) {
      throw new Error(`Bridge result must be a JSON object: ${bridgeResultPath}`);
    }
    if (content === undefined) {
      content = bridgeVerificationContentFromJsonObject(bridgeResult, bridgeResultPath);
      contentSource = bridgeResultPath;
    }
    addTerminalExecCommandsFromJsonObject(bridgeResult, bridgeResultPath, terminalExecCommands, terminalExecCommandSources);
  }

  if (artifactPath !== undefined && artifactPath !== bridgeResultPath && artifactPath !== codeWorkerRunPath) {
    const artifact = await readJsonFile(artifactPath);
    if (!isJsonObject(artifact)) {
      throw new Error(`Bridge verification artifact must be a JSON object: ${artifactPath}`);
    }
    if (content === undefined) {
      content = bridgeVerificationContentFromJsonObject(artifact, artifactPath);
      contentSource = artifactPath;
    }
    addTerminalExecCommandsFromJsonObject(artifact, artifactPath, terminalExecCommands, terminalExecCommandSources);
  }

  if (codeWorkerRunPath !== undefined) {
    const codeWorkerRun = await readJsonFile(codeWorkerRunPath);
    if (!isJsonObject(codeWorkerRun)) {
      throw new Error(`Code-worker run must be a JSON object: ${codeWorkerRunPath}`);
    }
    if (content === undefined) {
      content = bridgeVerificationContentFromJsonObject(codeWorkerRun, codeWorkerRunPath);
      contentSource = codeWorkerRunPath;
    }
    addTerminalExecCommandsFromJsonObject(codeWorkerRun, codeWorkerRunPath, terminalExecCommands, terminalExecCommandSources);
  }

  for (const toolResultsPath of valuesAfter(args, "--tool-results")) {
    const raw = await readJsonFile(toolResultsPath);
    const commands = terminalBenchTerminalExecCommandsFromToolResults(toolResultsArrayFromJson(raw, toolResultsPath));
    if (commands.length > 0) {
      terminalExecCommands.push(...commands);
      terminalExecCommandSources.push(toolResultsPath);
    }
  }

  if (content === undefined || contentSource === undefined) {
    throw new Error("Usage: omega bench bridge-verify <code-worker-run.json> [--bridge-result result.json] [--code-worker-run run.json] [--check] [--json]");
  }

  return {
    content,
    contentSource,
    terminalExecCommands,
    terminalExecCommandSources: uniqueStrings(terminalExecCommandSources)
  };
}

function bridgeVerificationContentFromJsonObject(value: JsonObject, source: string): string {
  if (typeof value.content === "string") {
    return value.content;
  }
  if (value.content !== undefined) {
    return JSON.stringify(value.content);
  }
  throw new Error(`${source} must contain a content field or use --content-file.`);
}

function addTerminalExecCommandsFromJsonObject(
  value: JsonObject,
  source: string,
  terminalExecCommands: TerminalBenchBridgeTerminalExecCommand[],
  terminalExecCommandSources: string[]
): void {
  const commands = terminalBenchTerminalExecCommandsFromToolResults(toolResultsArrayFromJson(value, source));
  if (commands.length === 0) {
    return;
  }
  terminalExecCommands.push(...commands);
  terminalExecCommandSources.push(source);
}

function toolResultsArrayFromJson(value: unknown, source: string): readonly unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (isJsonObject(value) && Array.isArray(value.toolResults)) {
    return value.toolResults;
  }
  if (isJsonObject(value) && Array.isArray(value.tool_results)) {
    return value.tool_results;
  }
  if (isJsonObject(value) && Array.isArray(value.terminalExecCommands)) {
    return value.terminalExecCommands;
  }
  if (isJsonObject(value) && Array.isArray(value.terminal_exec_commands)) {
    return value.terminal_exec_commands;
  }
  if (source.endsWith(".json")) {
    return [];
  }
  throw new Error(`Tool results must be an array or object with toolResults: ${source}`);
}

function printBridgeVerificationReceipt(receipt: BridgeVerificationReceipt, out: string | undefined): void {
  process.stdout.write([
    `Terminal-Bench bridge verification: ${receipt.passed ? "passed" : "failed"}`,
    `Status: ${receipt.verification.status}`,
    `Verification command: ${receipt.verification.verificationCommand ?? "missing"}`,
    `Executed command proof: ${receipt.verification.executedCommand !== undefined ? "matched" : "missing"}`,
    `Terminal exec commands: ${String(receipt.input.terminalExecCommands ?? 0)}`,
    out !== undefined ? `Receipt written: ${out}` : undefined,
    ...(receipt.verification.missingFields.length > 0
      ? ["Missing fields:", ...receipt.verification.missingFields.map((field) => `- ${field}`)]
      : ["Missing fields: none"])
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

export async function benchHarborRepairProofCommand(args: string[]): Promise<number> {
  const evidencePath = valueAfter(args, "--evidence") ?? firstPositionalArg(args, [
    "--evidence",
    "--out",
    "--trial-id",
    "--trial-name",
    "--task-id",
    "--task-dir",
    "--repair-store",
    "--repair-run-id",
    "--max-integrity-violations",
    "--metadata"
  ]);
  if (!evidencePath) {
    throw new Error("Usage: omega bench harbor-repair-proof <evidence.json> [--task-id task] [--repair-store repairs.json --repair-run-id id] [--out proof.json] [--json]");
  }
  const evidence = parseOfficialEvidence(JSON.parse(await readFile(evidencePath, "utf8")) as unknown, evidencePath);
  const repairStorePath = valueAfter(args, "--repair-store");
  const repairRunId = valueAfter(args, "--repair-run-id") ?? valueAfter(args, "--run-id");
  if (repairRunId !== undefined && repairStorePath === undefined) {
    throw new Error("--repair-run-id requires --repair-store for harbor-repair-proof.");
  }
  const repairRecord = repairStorePath !== undefined && repairRunId !== undefined
    ? await withTerminalBenchRepairRunStore(repairStorePath, (store) => store.get(repairRunId))
    : undefined;
  if (repairRunId !== undefined && repairRecord === undefined) {
    throw new Error(`Repair run not found: ${repairRunId}`);
  }

  const out = valueAfter(args, "--out");
  const proof = createTerminalBenchHarborRepairProof({
    evidence,
    evidencePath,
    ...(valueAfter(args, "--trial-id") !== undefined ? { trialId: valueAfter(args, "--trial-id")! } : {}),
    ...(valueAfter(args, "--trial-name") !== undefined ? { trialName: valueAfter(args, "--trial-name")! } : {}),
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--task-dir") !== undefined ? { taskDir: valueAfter(args, "--task-dir")! } : {}),
    ...(repairStorePath !== undefined ? { repairStorePath } : {}),
    ...(repairRecord !== undefined ? { repairRecord } : {}),
    ...(out !== undefined ? { proofOut: out } : {}),
    requireUnresolvedSourceTrial: !hasFlag(args, "--allow-resolved-trial"),
    requirePristineRepairGrade: !hasFlag(args, "--no-require-pristine-repair-grade"),
    requireSafeRepairRuntime: !hasFlag(args, "--no-require-safe-repair-runtime") && !hasFlag(args, "--allow-unsafe-repair-runtime"),
    ...optionalNonNegativeInt(args, "--max-integrity-violations", "maxIntegrityViolations"),
    metadata: {
      source: "omega-cli",
      command: "bench harbor-repair-proof",
      ...(metadataFromCliArgs(args) ?? {})
    }
  });
  if (out !== undefined) {
    await writeJsonFile(out, terminalBenchHarborRepairProofToJson(proof));
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      proof: terminalBenchHarborRepairProofToJson(proof)
    });
    return proof.status === "passed" || !hasFlag(args, "--check") ? 0 : 1;
  }

  printHarborRepairProof(proof, out);
  return proof.status === "passed" || !hasFlag(args, "--check") ? 0 : 1;
}

export async function officialManifestFromArgs(args: string[]): Promise<TerminalBenchOfficialRunManifest> {
  const manifestPath = valueAfter(args, "--manifest");
  if (manifestPath !== undefined) {
    return parseOfficialManifest(JSON.parse(await readFile(manifestPath, "utf8")) as unknown, manifestPath);
  }

  const runner = officialRunnerFromArg(valueAfter(args, "--runner"));
  const launcher = officialLauncherFromArgs(args);
  const tbExecutable = valueAfter(args, "--tb") ?? valueAfter(args, "--tb-executable");
  const harborExecutable = valueAfter(args, "--harbor") ?? valueAfter(args, "--harbor-executable");
  const harborPackage = valueAfter(args, "--harbor-package");
  const preset = valueAfter(args, "--preset");
  const agent = valueAfter(args, "--agent");
  const agentImportPath = valueAfter(args, "--agent-import-path");
  const omegaAgent = hasFlag(args, "--omega-agent") || hasFlag(args, "--omega-tb-agent");
  const omegaAgentDir = valueAfter(args, "--omega-agent-dir") ?? valueAfter(args, "--omega-agent-pythonpath");
  const explicitOmegaAttemptStrategyIds = [
    ...valuesAfter(args, "--omega-attempt-strategy"),
    ...valuesAfter(args, "--omega-attempt-strategies")
  ];
  const omegaBaseUrl = valueAfter(args, "--omega-base-url") ?? valueAfter(args, "--omega-tb-base-url");
  const omegaApiKeyEnv = valueAfter(args, "--omega-api-key-env") ?? valueAfter(args, "--omega-tb-api-key-env");
  const omegaCodeWorkerOut = valueAfter(args, "--omega-code-worker-out") ?? valueAfter(args, "--omega-tb-code-worker-out");
  const omegaCodeWorkerTraceOut =
    valueAfter(args, "--omega-code-worker-trace-out") ?? valueAfter(args, "--omega-tb-code-worker-trace-out");
  const omegaCodeWorkerAttemptTimeoutMs =
    valueAfter(args, "--omega-code-worker-attempt-timeout-ms") ?? valueAfter(args, "--omega-tb-code-worker-attempt-timeout-ms");
  const omegaCodeWorkerProcessRetryCount =
    valueAfter(args, "--omega-code-worker-process-retry-count") ?? valueAfter(args, "--omega-tb-code-worker-process-retry-count");
  const omegaDelegatedWorkStore =
    valueAfter(args, "--omega-delegated-work-store") ?? valueAfter(args, "--omega-tb-delegated-work-store");
  const omegaMailboxStore = valueAfter(args, "--omega-mailbox-store") ?? valueAfter(args, "--omega-tb-mailbox-store");
  const omegaMaxTurns = valueAfter(args, "--omega-max-turns") ?? valueAfter(args, "--omega-tb-max-turns");
  const omegaBridgeTimeoutSec =
    valueAfter(args, "--omega-bridge-timeout-sec") ?? valueAfter(args, "--omega-tb-bridge-timeout-sec");
  const omegaVerificationRetryCount =
    valueAfter(args, "--omega-verification-retry-count") ?? valueAfter(args, "--omega-tb-verification-retry-count");
  const omegaVerificationRetryMaxTurns =
    valueAfter(args, "--omega-verification-retry-max-turns") ?? valueAfter(args, "--omega-tb-verification-retry-max-turns");
  const model = valueAfter(args, "--model");
  const dataset = valueAfter(args, "--dataset");
  const datasetName = valueAfter(args, "--dataset-name");
  const datasetVersion = valueAfter(args, "--dataset-version");
  const datasetPath = valueAfter(args, "--dataset-path");
  const datasetConfig = valueAfter(args, "--dataset-config");
  const registryUrl = valueAfter(args, "--registry-url");
  const localRegistryPath = valueAfter(args, "--local-registry-path") ?? valueAfter(args, "--registry-path");
  const outputPath = valueAfter(args, "--output-path") ?? valueAfter(args, "--jobs-dir");
  const runId = valueAfter(args, "--run-id");
  const jobName = valueAfter(args, "--job-name");
  const manifestOptions: TerminalBenchOfficialRunOptions = {
    ...(runner !== undefined ? { runner } : {}),
    ...(launcher !== undefined ? { launcher } : {}),
    ...(tbExecutable !== undefined ? { tbExecutable } : {}),
    ...(harborExecutable !== undefined ? { harborExecutable } : {}),
    ...(harborPackage !== undefined ? { harborPackage } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(agentImportPath !== undefined ? { agentImportPath } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(dataset !== undefined ? { dataset } : {}),
    ...(datasetName !== undefined ? { datasetName } : {}),
    ...(datasetVersion !== undefined ? { datasetVersion } : {}),
    ...(datasetPath !== undefined ? { datasetPath } : {}),
    ...(datasetConfig !== undefined ? { datasetConfig } : {}),
    ...(registryUrl !== undefined ? { registryUrl } : {}),
    ...(localRegistryPath !== undefined ? { localRegistryPath } : {}),
    ...(outputPath !== undefined ? { outputPath } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(jobName !== undefined ? { jobName } : {}),
    uploadResults: hasFlag(args, "--upload-results") || hasFlag(args, "--upload"),
    uploadPublic: hasFlag(args, "--upload-public") || hasFlag(args, "--public"),
    taskIds: [...valuesAfter(args, "--task-id"), ...valuesAfter(args, "--include-task-name")],
    excludeTaskIds: [...valuesAfter(args, "--exclude-task-id"), ...valuesAfter(args, "--exclude-task-name")],
    noRebuild: hasFlag(args, "--no-rebuild"),
    livestream: hasFlag(args, "--livestream"),
    agentKwargs: [...valuesAfter(args, "--agent-kwarg"), ...valuesAfter(args, "--ak")],
    agentEnv: [...valuesAfter(args, "--agent-env"), ...valuesAfter(args, "--ae")],
    verifierEnv: [...valuesAfter(args, "--verifier-env"), ...valuesAfter(args, "--ve")],
    runnerEnv: valuesAfter(args, "--runner-env"),
    mcpConfigs: valuesAfter(args, "--mcp-config"),
    skills: valuesAfter(args, "--skill"),
    shareOrgs: valuesAfter(args, "--share-org"),
    shareUsers: valuesAfter(args, "--share-user"),
    extraArgs: valuesAfter(args, "--extra-arg"),
    ...optionalPositiveInt(args, "--n-tasks", "nTasks"),
    ...optionalPositiveInt(args, "--n-concurrent", "nConcurrent"),
    ...optionalPositiveInt(args, "--n-attempts", "nAttempts"),
    ...optionalPositiveNumber(args, "--global-timeout-multiplier", "globalTimeoutMultiplier"),
    ...optionalPositiveNumber(args, "--global-agent-timeout-sec", "globalAgentTimeoutSec"),
    ...optionalPositiveNumber(args, "--global-test-timeout-sec", "globalTestTimeoutSec")
  };
  const omegaAttemptFeedback = omegaAgent ? await omegaAttemptFeedbackFromArgs(args) : undefined;
  const omegaAttemptStrategyIds = omegaAgent
    ? explicitOmegaAttemptStrategyIds.length > 0
      ? explicitOmegaAttemptStrategyIds
      : omegaAttemptFeedback !== undefined
        ? [...terminalBenchAttemptStrategyIdsFromFeedback(omegaAttemptFeedback)]
        : []
    : [];
  const omegaAttemptFeedbackHint = omegaAttemptFeedback !== undefined
    ? terminalBenchAttemptFeedbackBridgeHint(omegaAttemptFeedback)
    : undefined;
  if (omegaAgent) {
    if (agent !== undefined || agentImportPath !== undefined) {
      throw new Error("--omega-agent cannot be combined with --agent or --agent-import-path.");
    }
    const omegaAgentPythonPath = resolveOmegaAgentPythonPath(omegaAgentDir);
    const omegaAgentKwargs = omegaAgentBridgeKwargs(manifestOptions.agentKwargs, manifestOptions.agentEnv, {
      strategyIds: omegaAttemptStrategyIds,
      ...(omegaAttemptFeedbackHint !== undefined ? { attemptFeedbackHint: omegaAttemptFeedbackHint } : {}),
      ...(omegaBaseUrl !== undefined ? { baseUrl: omegaBaseUrl } : {}),
      ...(omegaApiKeyEnv !== undefined ? { apiKeyEnv: omegaApiKeyEnv } : {}),
      ...(omegaCodeWorkerOut !== undefined ? { codeWorkerOut: omegaCodeWorkerOut } : {}),
      ...(omegaCodeWorkerTraceOut !== undefined ? { codeWorkerTraceOut: omegaCodeWorkerTraceOut } : {}),
      ...(omegaCodeWorkerAttemptTimeoutMs !== undefined ? { codeWorkerAttemptTimeoutMs: omegaCodeWorkerAttemptTimeoutMs } : {}),
      ...(omegaCodeWorkerProcessRetryCount !== undefined ? { codeWorkerProcessRetryCount: omegaCodeWorkerProcessRetryCount } : {}),
      ...(omegaDelegatedWorkStore !== undefined ? { delegatedWorkStore: omegaDelegatedWorkStore } : {}),
      ...(omegaMailboxStore !== undefined ? { mailboxStore: omegaMailboxStore } : {}),
      ...(omegaMaxTurns !== undefined ? { maxTurns: omegaMaxTurns } : {}),
      ...(omegaBridgeTimeoutSec !== undefined ? { bridgeTimeoutSec: omegaBridgeTimeoutSec } : {}),
      ...(omegaVerificationRetryCount !== undefined ? { verificationRetryCount: omegaVerificationRetryCount } : {}),
      ...(omegaVerificationRetryMaxTurns !== undefined ? { verificationRetryMaxTurns: omegaVerificationRetryMaxTurns } : {})
    });
    return preset !== undefined
      ? createTerminalBenchOfficialRunManifestForPolicyPreset(preset, {
        ...manifestOptions,
        agentImportPath: OMEGA_TERMINAL_BENCH_AGENT_IMPORT_PATH,
        agentKwargs: omegaAgentKwargs,
        runnerEnv: [...(manifestOptions.runnerEnv ?? []), `PYTHONPATH=${omegaAgentPythonPath}`]
      })
      : createTerminalBenchOmegaOfficialRunManifest({
        ...manifestOptions,
        agentKwargs: omegaAgentKwargs,
        ...(omegaAttemptStrategyIds.length > 0 ? { attemptStrategyIds: omegaAttemptStrategyIds } : {}),
        ...(omegaAttemptFeedbackHint !== undefined ? { omegaAttemptFeedbackHint } : {}),
        ...(omegaBaseUrl !== undefined ? { omegaBaseUrl } : {}),
        ...(omegaApiKeyEnv !== undefined ? { omegaApiKeyEnv } : {}),
        ...(omegaCodeWorkerOut !== undefined ? { omegaCodeWorkerOut } : {}),
        ...(omegaCodeWorkerTraceOut !== undefined ? { omegaCodeWorkerTraceOut } : {}),
        ...(omegaCodeWorkerAttemptTimeoutMs !== undefined ? { omegaCodeWorkerAttemptTimeoutMs } : {}),
        ...(omegaCodeWorkerProcessRetryCount !== undefined ? { omegaCodeWorkerProcessRetryCount } : {}),
        ...(omegaDelegatedWorkStore !== undefined ? { omegaDelegatedWorkStore } : {}),
        ...(omegaMailboxStore !== undefined ? { omegaMailboxStore } : {}),
        omegaAgentPythonPath
      });
  }
  return preset !== undefined
    ? createTerminalBenchOfficialRunManifestForPolicyPreset(preset, manifestOptions)
    : createTerminalBenchOfficialRunManifest(manifestOptions);
}

export function terminalBenchOfficialRunOptionsFromArgs(args: string[]): TerminalBenchOfficialRunOptions {
  const runner = officialRunnerFromArg(valueAfter(args, "--runner"));
  const launcher = officialLauncherFromArgs(args);
  const omegaAgent = hasFlag(args, "--omega-agent") || hasFlag(args, "--omega-tb-agent");
  const omegaAgentDir = valueAfter(args, "--omega-agent-dir") ?? valueAfter(args, "--omega-agent-pythonpath");
  const explicitOmegaAttemptStrategyIds = [
    ...valuesAfter(args, "--omega-attempt-strategy"),
    ...valuesAfter(args, "--omega-attempt-strategies")
  ];
  const omegaBaseUrl = valueAfter(args, "--omega-base-url") ?? valueAfter(args, "--omega-tb-base-url");
  const omegaApiKeyEnv = valueAfter(args, "--omega-api-key-env") ?? valueAfter(args, "--omega-tb-api-key-env");
  const omegaCodeWorkerOut = valueAfter(args, "--omega-code-worker-out") ?? valueAfter(args, "--omega-tb-code-worker-out");
  const omegaCodeWorkerTraceOut =
    valueAfter(args, "--omega-code-worker-trace-out") ?? valueAfter(args, "--omega-tb-code-worker-trace-out");
  const omegaCodeWorkerAttemptTimeoutMs =
    valueAfter(args, "--omega-code-worker-attempt-timeout-ms") ?? valueAfter(args, "--omega-tb-code-worker-attempt-timeout-ms");
  const omegaCodeWorkerProcessRetryCount =
    valueAfter(args, "--omega-code-worker-process-retry-count") ?? valueAfter(args, "--omega-tb-code-worker-process-retry-count");
  const omegaDelegatedWorkStore =
    valueAfter(args, "--omega-delegated-work-store") ?? valueAfter(args, "--omega-tb-delegated-work-store");
  const omegaMailboxStore = valueAfter(args, "--omega-mailbox-store") ?? valueAfter(args, "--omega-tb-mailbox-store");
  const omegaMaxTurns = valueAfter(args, "--omega-max-turns") ?? valueAfter(args, "--omega-tb-max-turns");
  const omegaBridgeTimeoutSec =
    valueAfter(args, "--omega-bridge-timeout-sec") ?? valueAfter(args, "--omega-tb-bridge-timeout-sec");
  const omegaVerificationRetryCount =
    valueAfter(args, "--omega-verification-retry-count") ?? valueAfter(args, "--omega-tb-verification-retry-count");
  const omegaVerificationRetryMaxTurns =
    valueAfter(args, "--omega-verification-retry-max-turns") ?? valueAfter(args, "--omega-tb-verification-retry-max-turns");
  const options: TerminalBenchOfficialRunOptions = {
    ...(runner !== undefined ? { runner } : {}),
    ...(launcher !== undefined ? { launcher } : {}),
    ...(valueAfter(args, "--tb") !== undefined ? { tbExecutable: valueAfter(args, "--tb")! } : {}),
    ...(valueAfter(args, "--tb-executable") !== undefined ? { tbExecutable: valueAfter(args, "--tb-executable")! } : {}),
    ...(valueAfter(args, "--harbor") !== undefined ? { harborExecutable: valueAfter(args, "--harbor")! } : {}),
    ...(valueAfter(args, "--harbor-executable") !== undefined ? { harborExecutable: valueAfter(args, "--harbor-executable")! } : {}),
    ...(valueAfter(args, "--harbor-package") !== undefined ? { harborPackage: valueAfter(args, "--harbor-package")! } : {}),
    ...(valueAfter(args, "--dataset") !== undefined ? { dataset: valueAfter(args, "--dataset")! } : {}),
    ...(valueAfter(args, "--dataset-name") !== undefined ? { datasetName: valueAfter(args, "--dataset-name")! } : {}),
    ...(valueAfter(args, "--dataset-version") !== undefined ? { datasetVersion: valueAfter(args, "--dataset-version")! } : {}),
    ...(valueAfter(args, "--dataset-path") !== undefined ? { datasetPath: valueAfter(args, "--dataset-path")! } : {}),
    ...(valueAfter(args, "--dataset-config") !== undefined ? { datasetConfig: valueAfter(args, "--dataset-config")! } : {}),
    ...(valueAfter(args, "--registry-url") !== undefined ? { registryUrl: valueAfter(args, "--registry-url")! } : {}),
    ...(valueAfter(args, "--local-registry-path") !== undefined ? { localRegistryPath: valueAfter(args, "--local-registry-path")! } : {}),
    ...(valueAfter(args, "--registry-path") !== undefined ? { localRegistryPath: valueAfter(args, "--registry-path")! } : {}),
    ...(valueAfter(args, "--output-path") !== undefined ? { outputPath: valueAfter(args, "--output-path")! } : {}),
    ...(valueAfter(args, "--jobs-dir") !== undefined ? { outputPath: valueAfter(args, "--jobs-dir")! } : {}),
    ...(valueAfter(args, "--run-id") !== undefined ? { runId: valueAfter(args, "--run-id")! } : {}),
    ...(valueAfter(args, "--job-name") !== undefined ? { jobName: valueAfter(args, "--job-name")! } : {}),
    uploadResults: hasFlag(args, "--upload-results") || hasFlag(args, "--upload"),
    uploadPublic: hasFlag(args, "--upload-public") || hasFlag(args, "--public"),
    taskIds: [...valuesAfter(args, "--task-id"), ...valuesAfter(args, "--include-task-name")],
    excludeTaskIds: [...valuesAfter(args, "--exclude-task-id"), ...valuesAfter(args, "--exclude-task-name")],
    noRebuild: hasFlag(args, "--no-rebuild"),
    livestream: hasFlag(args, "--livestream"),
    agentKwargs: [...valuesAfter(args, "--agent-kwarg"), ...valuesAfter(args, "--ak")],
    agentEnv: [...valuesAfter(args, "--agent-env"), ...valuesAfter(args, "--ae")],
    verifierEnv: [...valuesAfter(args, "--verifier-env"), ...valuesAfter(args, "--ve")],
    runnerEnv: valuesAfter(args, "--runner-env"),
    mcpConfigs: valuesAfter(args, "--mcp-config"),
    skills: valuesAfter(args, "--skill"),
    shareOrgs: valuesAfter(args, "--share-org"),
    shareUsers: valuesAfter(args, "--share-user"),
    extraArgs: valuesAfter(args, "--extra-arg"),
    ...optionalPositiveInt(args, "--n-tasks", "nTasks"),
    ...optionalPositiveInt(args, "--n-concurrent", "nConcurrent"),
    ...optionalPositiveInt(args, "--n-attempts", "nAttempts"),
    ...optionalPositiveNumber(args, "--global-timeout-multiplier", "globalTimeoutMultiplier"),
    ...optionalPositiveNumber(args, "--global-agent-timeout-sec", "globalAgentTimeoutSec"),
    ...optionalPositiveNumber(args, "--global-test-timeout-sec", "globalTestTimeoutSec")
  };
  if (!omegaAgent) {
    return options;
  }
  if (options.agent !== undefined || options.agentImportPath !== undefined) {
    throw new Error("--omega-agent cannot be combined with --agent or --agent-import-path.");
  }
  const omegaAgentPythonPath = resolveOmegaAgentPythonPath(omegaAgentDir);
  return {
    ...options,
    agentImportPath: OMEGA_TERMINAL_BENCH_AGENT_IMPORT_PATH,
    agentKwargs: omegaAgentBridgeKwargs(options.agentKwargs, options.agentEnv, {
      strategyIds: explicitOmegaAttemptStrategyIds,
      ...(omegaBaseUrl !== undefined ? { baseUrl: omegaBaseUrl } : {}),
      ...(omegaApiKeyEnv !== undefined ? { apiKeyEnv: omegaApiKeyEnv } : {}),
      ...(omegaCodeWorkerOut !== undefined ? { codeWorkerOut: omegaCodeWorkerOut } : {}),
      ...(omegaCodeWorkerTraceOut !== undefined ? { codeWorkerTraceOut: omegaCodeWorkerTraceOut } : {}),
      ...(omegaCodeWorkerAttemptTimeoutMs !== undefined ? { codeWorkerAttemptTimeoutMs: omegaCodeWorkerAttemptTimeoutMs } : {}),
      ...(omegaCodeWorkerProcessRetryCount !== undefined ? { codeWorkerProcessRetryCount: omegaCodeWorkerProcessRetryCount } : {}),
      ...(omegaDelegatedWorkStore !== undefined ? { delegatedWorkStore: omegaDelegatedWorkStore } : {}),
      ...(omegaMailboxStore !== undefined ? { mailboxStore: omegaMailboxStore } : {}),
      ...(omegaMaxTurns !== undefined ? { maxTurns: omegaMaxTurns } : {}),
      ...(omegaBridgeTimeoutSec !== undefined ? { bridgeTimeoutSec: omegaBridgeTimeoutSec } : {}),
      ...(omegaVerificationRetryCount !== undefined ? { verificationRetryCount: omegaVerificationRetryCount } : {}),
      ...(omegaVerificationRetryMaxTurns !== undefined ? { verificationRetryMaxTurns: omegaVerificationRetryMaxTurns } : {})
    }),
    runnerEnv: [...(options.runnerEnv ?? []), `PYTHONPATH=${omegaAgentPythonPath}`]
  };
}

const omegaTerminalBenchAgentRelativeDir = path.join("examples", "terminal-bench");
const omegaTerminalBenchAgentFileName = "omega_tb_agent.py";

const HARBOR_CHECKOUT_STEPS =
  "clone the Omega repository and run `pnpm install --frozen-lockfile && pnpm build`";

function assertHarborPlanPrerequisites(args: readonly string[]): void {
  const runner = (valueAfter(args, "--runner") ?? "harbor").trim().toLowerCase();
  if (runner !== "harbor") return;
  const agent = valueAfter(args, "--agent")?.trim();
  const agentImportPath = valueAfter(args, "--agent-import-path")?.trim();
  if (agent === "omega-terminal-agent" && agentImportPath === undefined) {
    throw new Error(
      'Harbor does not ship a built-in agent named "omega-terminal-agent". ' +
        "Use --agent-import-path omega_agent:OmegaAgent (from a source checkout; see integrations/harbor/README.md), " +
        "--omega-agent (from a source checkout), or a built-in Harbor agent such as --agent terminus-2 or --agent oracle."
    );
  }
  const omegaAgent = hasFlag(args, "--omega-agent") || hasFlag(args, "--omega-tb-agent");
  if (omegaAgent) {
    const explicitDir = valueAfter(args, "--omega-agent-dir") ?? valueAfter(args, "--omega-agent-pythonpath");
    const resolvedDir = explicitDir !== undefined ? path.resolve(explicitDir) : findOmegaAgentPythonPath();
    if (resolvedDir === undefined || !existsSync(path.join(resolvedDir, omegaTerminalBenchAgentFileName))) {
      throw new Error(
        `Omega Harbor adapter module not found (${omegaTerminalBenchAgentFileName}). ` +
          `Running --omega-agent requires a source checkout build: ${HARBOR_CHECKOUT_STEPS} ` +
          "(or pass --omega-agent-dir <dir> and --omega-harbor-verifier-module <path>). " +
          "See integrations/harbor/README.md for the standalone omega_agent:OmegaAgent Harbor adapter."
      );
    }
  }
}

function resolveOmegaAgentPythonPath(explicitDir: string | undefined): string {
  if (explicitDir !== undefined) {
    return path.resolve(explicitDir);
  }
  return findOmegaAgentPythonPath() ?? path.resolve(omegaTerminalBenchAgentRelativeDir);
}

function findOmegaAgentPythonPath(): string | undefined {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const starts = uniqueDefinedStrings([
    process.env.INIT_CWD,
    process.cwd(),
    moduleDir
  ]);
  for (const start of starts) {
    const found = findOmegaAgentPythonPathFrom(start);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function findOmegaAgentPythonPathFrom(start: string): string | undefined {
  let cursor = path.resolve(start);
  for (;;) {
    const candidate = path.join(cursor, omegaTerminalBenchAgentRelativeDir);
    if (existsSync(path.join(candidate, omegaTerminalBenchAgentFileName))) {
      return candidate;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return undefined;
    }
    cursor = parent;
  }
}

function uniqueDefinedStrings(values: readonly (string | undefined)[]): string[] {
  return Array.from(new Set(values.filter((value): value is string => value !== undefined && value.trim().length > 0)));
}

export function parseOfficialManifest(raw: unknown, label: string): TerminalBenchOfficialRunManifest {
  if (!isJsonObject(raw)) {
    throw new Error(`Official manifest must be an object: ${label}`);
  }
  if ((raw.runner !== "tb" && raw.runner !== "harbor") || !Array.isArray(raw.command) || !isJsonObject(raw.integrity)) {
    throw new Error(`Official manifest is missing runner, command, or integrity: ${label}`);
  }
  return raw as unknown as TerminalBenchOfficialRunManifest;
}

export function parseOfficialEvidence(raw: unknown, label: string): TerminalBenchOfficialRunEvidence {
  const evidence = isJsonObject(raw) && isJsonObject(raw.evidence) ? raw.evidence : raw;
  if (!isJsonObject(evidence) || typeof evidence.id !== "string" || !isJsonObject(evidence.summary) || !isJsonObject(evidence.integrity)) {
    throw new Error(`Official evidence file must contain evidence with id, summary, and integrity: ${label}`);
  }
  return evidence as unknown as TerminalBenchOfficialRunEvidence;
}

export function parseOfficialGateOrEvalResult(
  raw: unknown,
  label: string
): { readonly kind: "gate"; readonly gate: TerminalBenchOfficialGateResult } | { readonly kind: "eval"; readonly evalResult: EvalSuiteResult } {
  const gate = isJsonObject(raw) && isJsonObject(raw.gate) ? raw.gate : raw;
  if (isJsonObject(gate) && isJsonObject(gate.evalResult) && typeof gate.passed === "boolean" && Array.isArray(gate.reasons)) {
    return { kind: "gate", gate: gate as unknown as TerminalBenchOfficialGateResult };
  }
  const evalResult = isJsonObject(raw) && isJsonObject(raw.evalResult) ? raw.evalResult : raw;
  if (isJsonObject(evalResult) && typeof evalResult.id === "string" && typeof evalResult.passed === "boolean") {
    return { kind: "eval", evalResult: evalResult as unknown as EvalSuiteResult };
  }
  throw new Error(`Benchmark gate file must contain a gate or EvalSuiteResult: ${label}`);
}

export function officialRunKindFromArg(value: string): TerminalBenchOfficialRunKind {
  if (value === "leaderboard" || value === "public-subset" || value === "local-dataset" || value === "custom") {
    return value;
  }
  throw new Error(`Unsupported official run kind: ${value}`);
}

export function runnerEnvRecord(entries: readonly string[] | undefined): Record<string, string> | undefined {
  if (entries === undefined || entries.length === 0) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new Error("Runner env entry must be KEY=VALUE.");
    }
    env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return env;
}

function officialRunnerFromArg(value: string | undefined): TerminalBenchOfficialRunner | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "tb" || value === "harbor") {
    return value;
  }
  throw new Error(`Unsupported official runner: ${value}`);
}

function officialLauncherFromArgs(args: string[]): TerminalBenchOfficialLauncher | undefined {
  if (hasFlag(args, "--uvx")) {
    return "uvx";
  }
  const value = valueAfter(args, "--runner-launcher") ?? valueAfter(args, "--launcher");
  if (value === undefined) {
    return undefined;
  }
  if (value === "direct" || value === "uvx") {
    return value;
  }
  throw new Error(`Unsupported official runner launcher: ${value}`);
}

async function omegaAttemptFeedbackFromArgs(args: string[]): Promise<TerminalBenchAttemptStrategyFeedback | undefined> {
  const feedbackPath = valueAfter(args, "--omega-attempt-feedback") ?? valueAfter(args, "--attempt-feedback");
  if (feedbackPath === undefined) {
    return undefined;
  }
  return parseTerminalBenchAttemptStrategyFeedback(await readJsonFile(feedbackPath), feedbackPath);
}

function parseTerminalBenchAttemptStrategyFeedback(raw: unknown, label: string): TerminalBenchAttemptStrategyFeedback {
  const candidate = isJsonObject(raw) && isJsonObject(raw.feedback) ? raw.feedback : raw;
  if (!isJsonObject(candidate)) {
    throw new Error(`Terminal-Bench attempt feedback must be an object: ${label}`);
  }
  if (candidate.protocol !== OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_FEEDBACK_PROTOCOL) {
    throw new Error(`Terminal-Bench attempt feedback has unsupported protocol in ${label}.`);
  }
  if (!Array.isArray(candidate.recommendedStrategyIds)) {
    throw new Error(`Terminal-Bench attempt feedback is missing recommendedStrategyIds: ${label}`);
  }
  return candidate as unknown as TerminalBenchAttemptStrategyFeedback;
}

function printOfficialManifest(manifest: TerminalBenchOfficialRunManifest, options: { readonly out?: string; readonly json: boolean }): void {
  if (options.json) {
    writeJson({
      ...(options.out !== undefined ? { out: options.out } : {}),
      manifest
    });
    return;
  }

  process.stdout.write(
    [
      `Official Terminal-Bench manifest: ${manifest.id}`,
      `Runner: ${manifest.runner}`,
      `Command: ${manifest.displayCommand}`,
      `Run kind: ${manifest.integrity.runKind}`,
      `Leaderboard compatible: ${manifest.integrity.leaderboardCompatible ? "yes" : "no"}`,
      `Dataset: ${manifest.dataset ?? manifest.datasetPath ?? "tasks/"}`,
      `Agent: ${manifest.agent ?? manifest.agentImportPath ?? "oracle"}`,
      manifest.model !== undefined ? `Model: ${manifest.model}` : undefined,
      manifest.agentKwargs?.length ? `Agent kwargs: ${manifest.agentKwargs.map(agentKwargKey).join(", ")}` : undefined,
      manifest.agentEnv?.length ? `Agent env: ${manifest.agentEnv.map(runnerEnvKey).join(", ")}` : undefined,
      manifest.runnerEnv?.length ? `Runner env: ${manifest.runnerEnv.map(runnerEnvKey).join(", ")}` : undefined,
      manifest.taskIds.length ? `Task filters: ${manifest.taskIds.join(", ")}` : undefined,
      manifest.excludeTaskIds.length ? `Excluded tasks: ${manifest.excludeTaskIds.join(", ")}` : undefined,
      manifest.nConcurrent !== undefined ? `Concurrency: ${manifest.nConcurrent}` : undefined,
      options.out !== undefined ? `Manifest written: ${options.out}` : undefined,
      "",
      "Integrity:",
      `  Official harness: ${manifest.integrity.officialCommand}`,
      `  Requires: Docker and uv`,
      `  Dataset pinned: ${manifest.integrity.datasetPinned ? "yes" : "no"}`,
      `  Task filtering: ${manifest.integrity.taskFiltering ? "yes" : "no"}`,
      ...manifest.integrity.antiLeakNotes.map((note) => `  - ${note}`)
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n"
  );
}

function officialRunDirFromManifest(manifest: TerminalBenchOfficialRunManifest): string | undefined {
  const runName = manifest.runner === "harbor" ? manifest.jobName ?? manifest.runId : manifest.runId;
  if (runName === undefined) {
    return undefined;
  }
  return path.resolve(manifest.outputPath ?? (manifest.runner === "harbor" ? "jobs" : "runs"), runName);
}

function assertFreshOfficialHarborJob(
  manifest: TerminalBenchOfficialRunManifest,
  expectedRunDir: string | undefined
): void {
  if (manifest.runner === "harbor" && expectedRunDir !== undefined && existsSync(expectedRunDir)) {
    throw new Error(`Official Harbor job directory already exists: ${expectedRunDir}. Use official-resume or official-import; do not start a second run for the same job.`);
  }
}

type OfficialHarborJobState = "pending" | "running" | "completed";

async function waitForOfficialHarborJobCompletion(jobPath: string): Promise<void> {
  while (await officialHarborJobState(jobPath) !== "completed") {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
}

async function officialHarborJobState(jobPath: string): Promise<OfficialHarborJobState> {
  try {
    const raw = JSON.parse(await readFile(path.join(jobPath, "result.json"), "utf8")) as unknown;
    if (!isJsonObject(raw)) {
      return "pending";
    }
    return typeof raw.finished_at === "string" && raw.finished_at.trim().length > 0
      ? "completed"
      : "running";
  } catch {
    return "pending";
  }
}

function officialHarborResumeInvocation(
  manifest: TerminalBenchOfficialRunManifest,
  jobPath: string
): { readonly executable: string; readonly args: readonly string[]; readonly command: readonly string[] } {
  if (manifest.runner !== "harbor") {
    throw new Error("Official resume requires a Harbor manifest.");
  }
  const args: string[] = [];
  if (manifest.launcher === "uvx") {
    args.push(manifest.harborPackage ?? "harbor");
  }
  args.push("job", "resume", "--job-path", jobPath);
  const upload = manifest.uploadResults === true
    || manifest.uploadPublic === true
    || (manifest.shareOrgs?.length ?? 0) > 0
    || (manifest.shareUsers?.length ?? 0) > 0;
  if (upload) {
    args.push("--upload");
  }
  if (manifest.uploadPublic === true) {
    args.push("--public");
  }
  for (const organization of manifest.shareOrgs ?? []) {
    args.push("--share-org", organization);
  }
  for (const user of manifest.shareUsers ?? []) {
    args.push("--share-user", user);
  }
  return {
    executable: manifest.executable,
    args,
    command: [manifest.executable, ...args]
  };
}

function officialRunExecutionManifest(
  manifest: TerminalBenchOfficialRunManifest,
  explicitRunDir: string | undefined
): TerminalBenchOfficialRunManifest {
  if (explicitRunDir === undefined || explicitRunDir.trim().length === 0) {
    return manifest;
  }
  const outputPath = path.dirname(explicitRunDir);
  const runName = path.basename(explicitRunDir);
  const args = manifest.runner === "harbor"
    ? replaceOrAppendOption(replaceOrAppendOption(manifest.args, "--jobs-dir", outputPath), "--job-name", runName)
    : replaceOrAppendOption(replaceOrAppendOption(manifest.args, "--output-path", outputPath), "--run-id", runName);
  const command = [manifest.executable, ...args];
  return {
    ...manifest,
    args,
    command,
    displayCommand: command.map(shellQuote).join(" "),
    outputPath,
    ...(manifest.runner === "harbor" ? { jobName: runName } : { runId: runName })
  };
}

function replaceOrAppendOption(args: readonly string[], flag: string, value: string): string[] {
  const next = [...args];
  const index = next.indexOf(flag);
  if (index >= 0) {
    next[index + 1] = value;
    return next;
  }
  return [...next, flag, value];
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function printOfficialEvidence(evidence: Awaited<ReturnType<typeof importTerminalBenchOfficialRunEvidence>>, out: string | undefined): void {
  const summaryWithFutureIntent = evidence.summary as typeof evidence.summary & {
    readonly bridgeVerificationFutureIntentFinalAnswers?: number;
  };
  process.stdout.write(
    [
      `Official Terminal-Bench evidence: ${evidence.id}`,
      `Run: ${evidence.metadata.runId}`,
      `Dataset: ${evidence.metadata.datasetName ?? evidence.metadata.datasetPath ?? "local"}`,
      evidence.metadata.datasetVersion !== undefined ? `Dataset version: ${evidence.metadata.datasetVersion}` : undefined,
      evidence.metadata.agentName !== undefined ? `Agent: ${evidence.metadata.agentName}` : undefined,
      evidence.metadata.modelName !== undefined ? `Model: ${evidence.metadata.modelName}` : undefined,
      `Trials: ${evidence.summary.totalTrials}`,
      `Resolved: ${evidence.summary.resolvedTrials}`,
      `Unresolved: ${evidence.summary.unresolvedTrials}`,
      `Accuracy: ${(evidence.summary.accuracy * 100).toFixed(2)}%`,
      evidence.summary.totalInputTokens > 0 || evidence.summary.totalOutputTokens > 0
        ? `Tokens: input=${evidence.summary.totalInputTokens} output=${evidence.summary.totalOutputTokens}`
        : undefined,
      out !== undefined ? `Evidence written: ${out}` : undefined,
      "",
      "Integrity:",
      `  Instructions redacted: ${evidence.integrity.instructionsRedacted ? "yes" : "no"}`,
      `  Benchmark private: ${evidence.integrity.benchmarkPrivate ? "yes" : "no"}`,
      `  Bridge integrity violations: ${evidence.summary.integrityViolations ?? evidence.integrity.bridgeIntegrityViolations ?? 0}`,
      `  Bridge verification: passed=${evidence.summary.bridgeVerificationPassed ?? 0} failed=${evidence.summary.bridgeVerificationFailed ?? 0} missing=${evidence.summary.bridgeVerificationMissing ?? 0}`,
      `  Bridge retry policy: trials=${evidence.summary.bridgeVerificationRetryPolicyTrials ?? 0} plans=${evidence.summary.bridgeVerificationRetryPolicyPlanCount ?? 0} retries_used=${evidence.summary.bridgeVerificationRetryPolicyRetriesUsed ?? 0} exhausted=${evidence.summary.bridgeVerificationRetryPolicyExhausted ?? 0} integrity_blocked=${evidence.summary.bridgeVerificationRetryPolicyIntegrityBlocked ?? 0} zero_budget=${evidence.summary.bridgeVerificationRetryPolicyZeroBudgetBlocked ?? 0}`,
      `  Future-intent final answers: ${summaryWithFutureIntent.bridgeVerificationFutureIntentFinalAnswers ?? 0}`,
      `  Generated-artifact stubs: trials=${evidence.summary.bridgeVerificationGeneratedArtifactStubTrials ?? 0} signals=${evidence.summary.bridgeVerificationGeneratedArtifactStubs ?? 0}`,
      evidence.integrity.runKind !== undefined ? `  Run kind: ${evidence.integrity.runKind}` : undefined,
      evidence.integrity.leaderboardCompatible !== undefined
        ? `  Leaderboard compatible: ${evidence.integrity.leaderboardCompatible ? "yes" : "no"}`
        : undefined
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n"
  );
}

function printHarborRepairProof(proof: TerminalBenchHarborRepairProof, out: string | undefined): void {
  process.stdout.write(
    [
      `Terminal-Bench Harbor repair proof: ${proof.status}`,
      `Proof: ${proof.id}`,
      `Evidence: ${proof.evidenceId}`,
      `Run: ${proof.runId}`,
      `Trial: ${proof.trial.taskId} / ${proof.trial.trialName}`,
      `Failure mode: ${proof.trial.failureMode}`,
      proof.repair !== undefined ? `Repair: ${proof.repair.runId} ${proof.repair.status}` : "Repair: not provided",
      proof.repair?.sandboxMode !== undefined
        ? `Repair runtime: ${proof.repair.sandboxMode}${proof.repair.safeIntegrity === true ? " safe-integrity" : ""}`
        : undefined,
      `Integrity: source=${proof.integrity.sourceTrialIntegrityViolations} repair=${proof.integrity.repairIntegrityViolations} allowed=${proof.gates.maxIntegrityViolations}`,
      out !== undefined ? `Proof written: ${out}` : undefined,
      "",
      "Reasons:",
      ...(proof.gates.reasons.length > 0 ? proof.gates.reasons.map((reason) => `- ${reason}`) : ["- none"]),
      "",
      "Next:",
      `- ${proof.commands.repair.join(" ")}`,
      `- ${proof.commands.proof.join(" ")}`
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n"
  );
}

function createOfficialRunReceipt(input: {
  readonly manifest: TerminalBenchOfficialRunManifest;
  readonly command?: readonly string[] | undefined;
  readonly operation?: "bench official-run" | "bench official-resume" | undefined;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly exitCode: number;
  readonly commandExitCode?: number | undefined;
  readonly runnerExitCode?: number | undefined;
  readonly expectedRunDir?: string | undefined;
  readonly importRequested: boolean;
  readonly evidence?: TerminalBenchOfficialRunEvidence | undefined;
  readonly evidencePath?: string | undefined;
  readonly receiptOut?: string | undefined;
  readonly envFilePath?: string | undefined;
  readonly loadedEnvKeys?: readonly string[] | undefined;
  readonly credentialEnvKeys?: readonly string[] | undefined;
  readonly credentialSource?: string | undefined;
  readonly importError?: string | undefined;
  readonly importAttempted?: boolean | undefined;
  readonly runnerSetupError?: string | undefined;
  readonly previousReceipt?: TerminalBenchOfficialRunExecutionReceipt | undefined;
  readonly previousReceiptPath?: string | undefined;
}): TerminalBenchOfficialRunExecutionReceipt {
  return createTerminalBenchOfficialRunExecutionReceipt({
    manifest: input.manifest,
    ...(input.command !== undefined ? { command: input.command } : {}),
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    exitCode: input.exitCode,
    ...(input.expectedRunDir !== undefined ? { expectedRunDir: input.expectedRunDir } : {}),
    importAttempted: input.importAttempted ?? input.importRequested,
    ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
    ...(input.evidencePath !== undefined ? { evidencePath: input.evidencePath } : {}),
    ...(input.previousReceipt !== undefined ? { previousReceipt: input.previousReceipt } : {}),
    metadata: {
      source: "omega-cli",
      command: input.operation ?? "bench official-run",
      importRequested: input.importRequested,
      receiptRequested: input.receiptOut !== undefined,
      runner: input.manifest.runner,
      runKind: input.manifest.integrity.runKind,
      envFileLoaded: input.envFilePath !== undefined,
      ...(input.envFilePath !== undefined ? { envFilePath: maskEchoedValue(input.envFilePath) } : {}),
      ...(input.loadedEnvKeys !== undefined && input.loadedEnvKeys.length > 0 ? { envFileKeys: [...input.loadedEnvKeys] } : {}),
      ...(input.credentialEnvKeys !== undefined && input.credentialEnvKeys.length > 0
        ? { credentialEnvKeys: [...input.credentialEnvKeys] }
        : {}),
      ...(input.credentialSource !== undefined ? { credentialSource: input.credentialSource } : {}),
      ...(input.importError !== undefined ? { importError: input.importError } : {}),
      ...(input.runnerSetupError !== undefined ? { runnerSetupError: input.runnerSetupError } : {}),
      ...(input.runnerExitCode !== undefined ? { runnerExitCode: input.runnerExitCode } : {}),
      ...(input.commandExitCode !== undefined && input.commandExitCode !== input.exitCode
        ? { commandExitCode: input.commandExitCode }
        : {}),
      ...(input.previousReceipt !== undefined ? { resumedFromReceiptId: input.previousReceipt.id } : {}),
      ...(input.previousReceiptPath !== undefined ? { previousReceiptPath: input.previousReceiptPath } : {}),
      ...(input.exitCode !== 0 && input.evidence !== undefined ? { salvagedImportAfterRunnerFailure: true } : {})
    }
  });
}

async function maybeWriteOfficialRunReceipt(
  out: string | undefined,
  receipt: TerminalBenchOfficialRunExecutionReceipt
): Promise<void> {
  if (out !== undefined) {
    await writeJsonFile(out, terminalBenchOfficialRunExecutionReceiptToJson(receipt));
  }
}

function printOfficialRunReceipt(receipt: TerminalBenchOfficialRunExecutionReceipt, out: string): void {
  process.stdout.write(
    [
      `Official Terminal-Bench run receipt: ${receipt.id}`,
      `Execution status: ${receipt.status}`,
      `Official grading: ${officialReceiptGradingStatus(receipt)}`,
      `Runner exit code: ${receipt.exitCode}`,
      `Receipt written: ${out}`
    ].join("\n") + "\n"
  );
}

function officialReceiptGradingStatus(receipt: TerminalBenchOfficialRunExecutionReceipt): string {
  const grading = receipt.metadata?.grading;
  if (grading !== null && typeof grading === "object" && !Array.isArray(grading)) {
    const status = (grading as JsonObject).status;
    if (typeof status === "string") {
      return status;
    }
  }
  return "not_imported";
}

function maxFailureModeCountsFromArgs(args: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of valuesAfter(args, "--max-failure-mode")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new Error(`Invalid --max-failure-mode value: ${entry}. Expected mode=count.`);
    }
    const count = Number.parseInt(entry.slice(separator + 1), 10);
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`Invalid --max-failure-mode count: ${entry}.`);
    }
    counts[entry.slice(0, separator)] = count;
  }
  return counts;
}

function metadataFromCliArgs(args: string[]): JsonObject | undefined {
  const raw = valueAfter(args, "--metadata");
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("--metadata must be a JSON object.");
  }
  return parsed;
}

function omegaAttemptStrategyAgentKwarg(existing: readonly string[] | undefined, strategyIds: readonly string[]): string[] {
  const entries = [...(existing ?? [])];
  if (entries.some((entry) => entry.startsWith("omega_attempt_strategies="))) {
    return entries;
  }
  const value = strategyIds.length > 0
    ? terminalBenchAttemptStrategyIdsEnv(strategyIds)
    : terminalBenchAttemptStrategyIdsEnv();
  return [...entries, `omega_attempt_strategies=${value}`];
}

function omegaAgentBridgeKwargs(
  existingKwargs: readonly string[] | undefined,
  existingEnv: readonly string[] | undefined,
  options: {
    readonly strategyIds: readonly string[];
    readonly attemptFeedbackHint?: string;
    readonly baseUrl?: string;
    readonly apiKeyEnv?: string;
    readonly codeWorkerOut?: string;
    readonly codeWorkerTraceOut?: string;
    readonly codeWorkerAttemptTimeoutMs?: string;
    readonly codeWorkerProcessRetryCount?: string;
    readonly delegatedWorkStore?: string;
    readonly mailboxStore?: string;
    readonly maxTurns?: string;
    readonly bridgeTimeoutSec?: string;
    readonly verificationRetryCount?: string;
    readonly verificationRetryMaxTurns?: string;
  }
): string[] {
  let entries = omegaAgentKwargFromEnv(existingKwargs, existingEnv, "omega_attempt_strategies", "OMEGA_TB_ATTEMPT_STRATEGIES");
  entries = omegaAttemptStrategyAgentKwarg(entries, options.strategyIds);
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_attempt_feedback_hint", "OMEGA_TB_ATTEMPT_FEEDBACK_HINT");
  if (options.attemptFeedbackHint !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_attempt_feedback_hint", options.attemptFeedbackHint);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_base_url", "OMEGA_TB_BASE_URL");
  if (options.baseUrl !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_base_url", options.baseUrl);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_api_key_env", "OMEGA_TB_API_KEY_ENV");
  if (options.apiKeyEnv !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_api_key_env", options.apiKeyEnv);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_code_worker_out", "OMEGA_TB_CODE_WORKER_OUT");
  if (options.codeWorkerOut !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_code_worker_out", options.codeWorkerOut);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_code_worker_trace_out", "OMEGA_TB_CODE_WORKER_TRACE_OUT");
  if (options.codeWorkerTraceOut !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_code_worker_trace_out", options.codeWorkerTraceOut);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_code_worker_attempt_timeout_ms", "OMEGA_TB_CODE_WORKER_ATTEMPT_TIMEOUT_MS");
  if (options.codeWorkerAttemptTimeoutMs !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_code_worker_attempt_timeout_ms", options.codeWorkerAttemptTimeoutMs);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_code_worker_process_retry_count", "OMEGA_TB_CODE_WORKER_PROCESS_RETRY_COUNT");
  if (options.codeWorkerProcessRetryCount !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_code_worker_process_retry_count", options.codeWorkerProcessRetryCount);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_timeout_recovery_max_turns", "OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS");
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_timeout_recovery_attempt_timeout_ms", "OMEGA_TB_TIMEOUT_RECOVERY_ATTEMPT_TIMEOUT_MS");
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_verification_retry_attempt_timeout_ms", "OMEGA_TB_VERIFICATION_RETRY_ATTEMPT_TIMEOUT_MS");
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_delegated_work_store", "OMEGA_TB_DELEGATED_WORK_STORE");
  if (options.delegatedWorkStore !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_delegated_work_store", options.delegatedWorkStore);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_mailbox_store", "OMEGA_TB_MAILBOX_STORE");
  if (options.mailboxStore !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_mailbox_store", options.mailboxStore);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_max_turns", "OMEGA_TB_MAX_TURNS");
  if (options.maxTurns !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_max_turns", options.maxTurns);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_bridge_timeout_sec", "OMEGA_TB_BRIDGE_TIMEOUT_SEC");
  if (options.bridgeTimeoutSec !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_bridge_timeout_sec", options.bridgeTimeoutSec);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_verification_retry_count", "OMEGA_TB_VERIFICATION_RETRY_COUNT");
  if (options.verificationRetryCount !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_verification_retry_count", options.verificationRetryCount);
  }
  entries = omegaAgentKwargFromEnv(entries, existingEnv, "omega_verification_retry_max_turns", "OMEGA_TB_VERIFICATION_RETRY_MAX_TURNS");
  if (options.verificationRetryMaxTurns !== undefined) {
    entries = appendAgentKwargIfMissing(entries, "omega_verification_retry_max_turns", options.verificationRetryMaxTurns);
  }
  return entries;
}

function omegaAgentKwargFromEnv(
  existingKwargs: readonly string[] | undefined,
  existingEnv: readonly string[] | undefined,
  key: string,
  envKey: string
): string[] {
  const entries = [...(existingKwargs ?? [])];
  if (entries.some((entry) => entry.startsWith(`${key}=`))) {
    return entries;
  }
  const value = agentEnvValue(existingEnv, envKey);
  return value === undefined ? entries : appendAgentKwargIfMissing(entries, key, value);
}

function appendAgentKwargIfMissing(entries: readonly string[], key: string, value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${key} value cannot be empty.`);
  }
  const prefix = `${key}=`;
  return entries.some((entry) => entry.startsWith(prefix)) ? [...entries] : [...entries, `${key}=${trimmed}`];
}

function agentEnvValue(entries: readonly string[] | undefined, key: string): string | undefined {
  const prefix = `${key}=`;
  const entry = entries?.find((candidate) => candidate.startsWith(prefix));
  if (entry === undefined) {
    return undefined;
  }
  const value = entry.slice(prefix.length).trim();
  if (value.length === 0) {
    throw new Error(`${key} value cannot be empty.`);
  }
  return value;
}

function agentKwargKey(entry: string): string {
  const separator = entry.indexOf("=");
  return separator <= 0 ? entry : entry.slice(0, separator);
}

function runnerEnvKey(entry: string): string {
  const separator = entry.indexOf("=");
  return separator <= 0 ? entry : entry.slice(0, separator);
}

function runnerExecutionEnv(
  fileEnv: Readonly<Record<string, string>>,
  runnerEnv: Record<string, string> | undefined,
  credentialEnv?: Readonly<Record<string, string>>
): Record<string, string> | undefined {
  const merged = {
    ...fileEnv,
    ...(runnerEnv ?? {}),
    ...(credentialEnv ?? {})
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

interface OmegaOfficialCredentialEnvironment {
  readonly env: Readonly<Record<string, string>>;
  readonly keys: readonly string[];
  readonly source: string;
}

async function omegaCodexOauthEnvironment(
  args: readonly string[],
  manifest: TerminalBenchOfficialRunManifest
): Promise<OmegaOfficialCredentialEnvironment | undefined> {
  if (!hasFlag(args, "--omega-codex-oauth")) {
    return undefined;
  }
  if (manifest.agentImportPath !== OMEGA_TERMINAL_BENCH_AGENT_IMPORT_PATH) {
    throw new Error("--omega-codex-oauth requires the custom Omega Terminal-Bench agent.");
  }

  const config = await new OmegaConnectStore().load();
  if (!config.tosAcknowledged) {
    throw new Error("--omega-codex-oauth requires the Omega subscription/OAuth acknowledgement.");
  }
  const credential = config.credentials.openai;
  if (credential === undefined || credential.authMode !== "oauth") {
    throw new Error("--omega-codex-oauth requires an imported OpenAI Codex OAuth credential in Omega Connect.");
  }
  const accountId = credential.meta?.chatgptAccountId?.trim();
  if (!accountId) {
    throw new Error("--omega-codex-oauth requires an account-bound OpenAI Codex OAuth credential.");
  }

  const env: Record<string, string> = {
    OMEGA_TB_AUTH_MODE: "oauth",
    OMEGA_TB_OAUTH_TOKEN: credential.secret.reveal(),
    OMEGA_TB_OAUTH_ACCOUNT_ID: accountId,
    ...(credential.refreshToken !== undefined
      ? { OMEGA_TB_OAUTH_REFRESH: credential.refreshToken.reveal() }
      : {})
  };
  return {
    env,
    keys: Object.keys(env).sort(),
    source: `omega-connect:openai:oauth${credential.source !== undefined ? `:${credential.source}` : ""}`
  };
}

function spawnOfficialRunner(
  command: string,
  args: readonly string[],
  env: Record<string, string> | undefined,
  options: { readonly inheritOutput: boolean }
): Promise<number> {
  if (options.inheritOutput) return spawnWithMaskedOutput(command, args, env); return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(env !== undefined ? { env: { ...process.env, ...env } } : {})
    });
    if (!options.inheritOutput) {
      child.stdout?.resume();
      child.stderr?.resume();
    }
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * A flag that is PRESENT must parse. These feed concurrency limits and the official gate's
 * thresholds; silently dropping a malformed value ("--max-unresolved-trials abc") would run with the
 * default and report a gate the operator never asked for.
 */
function requiredIntegerValue(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  if (!/^[+-]?\d+$/u.test(value.trim())) {
    throw new Error(`${flag} must be an integer, got "${value}".`);
  }
  return Number.parseInt(value, 10);
}

function optionalPositiveInt<T extends string>(args: readonly string[], flag: string, key: T): Record<T, number> | Record<string, never> {
  const parsed = requiredIntegerValue(args, flag);
  if (parsed === undefined) {
    return {};
  }
  if (parsed < 1) {
    throw new Error(`${flag} must be a positive integer, got ${parsed}.`);
  }
  return { [key]: parsed } as Record<T, number>;
}

function optionalNonNegativeInt<T extends string>(args: readonly string[], flag: string, key: T): Record<T, number> | Record<string, never> {
  const parsed = requiredIntegerValue(args, flag);
  if (parsed === undefined) {
    return {};
  }
  if (parsed < 0) {
    throw new Error(`${flag} must be a non-negative integer, got ${parsed}.`);
  }
  return { [key]: parsed } as Record<T, number>;
}

function optionalNumber(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected number for ${flag}: ${value}`);
  }
  return parsed;
}

function optionalBooleanFlag<T extends string>(
  args: readonly string[],
  positiveFlag: string,
  negativeFlag: string,
  key: T
): Record<T, boolean> | Record<string, never> {
  const positive = hasFlag(args, positiveFlag);
  const negative = hasFlag(args, negativeFlag);
  if (positive && negative) {
    throw new Error(`Use either ${positiveFlag} or ${negativeFlag}, not both.`);
  }
  if (positive) {
    return { [key]: true } as Record<T, boolean>;
  }
  if (negative) {
    return { [key]: false } as Record<T, boolean>;
  }
  return {};
}

function optionalPositiveNumber<T extends string>(args: readonly string[], flag: string, key: T): Record<T, number> | Record<string, never> {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return {};
  }
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive number, got "${value}".`);
  }
  return { [key]: parsed } as Record<T, number>;
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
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

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function benchRunnerEnvFilePath(args: readonly string[]): string | undefined {
  return valueAfter(args, "--runner-env-file") ?? valueAfter(args, "--env-file");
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

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function redactSensitiveText(value: string, sensitiveValues: readonly string[]): string {
  return sensitiveValues
    .filter((item) => item.length > 0)
    .sort((left, right) => right.length - left.length)
    .reduce((text, item) => text.replaceAll(item, "<redacted>"), value);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const outputDir = path.dirname(outputPath);
  const tempPath = path.join(outputDir, `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(outputDir, { recursive: true });
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function bridgeVerificationSummaryLine(metadata: unknown): string {
  const bridgeVerification = isJsonObject(metadata) && isJsonObject(metadata.bridgeVerification)
    ? metadata.bridgeVerification
    : undefined;
  return `passed=${numberJsonField(bridgeVerification, "passed")} failed=${numberJsonField(bridgeVerification, "failed")} missing=${numberJsonField(bridgeVerification, "missing")}`;
}

function bridgeRetryPolicySummaryLine(metadata: unknown): string {
  const bridgeVerification = isJsonObject(metadata) && isJsonObject(metadata.bridgeVerification)
    ? metadata.bridgeVerification
    : undefined;
  return [
    `trials=${numberJsonField(bridgeVerification, "retryPolicyTrials")}`,
    `plans=${numberJsonField(bridgeVerification, "retryPolicyPlanCount")}`,
    `retries_used=${numberJsonField(bridgeVerification, "retryPolicyRetriesUsed")}`,
    `exhausted=${numberJsonField(bridgeVerification, "retryPolicyExhausted")}`,
    `integrity_blocked=${numberJsonField(bridgeVerification, "retryPolicyIntegrityBlocked")}`,
    `zero_budget=${numberJsonField(bridgeVerification, "retryPolicyZeroBudgetBlocked")}`
  ].join(" ");
}

function bridgeExecutedCommandSummaryLine(metadata: unknown): string {
  const bridgeVerification = isJsonObject(metadata) && isJsonObject(metadata.bridgeVerification)
    ? metadata.bridgeVerification
    : undefined;
  return `matched=${numberJsonField(bridgeVerification, "executedCommandMatched")} missing=${numberJsonField(bridgeVerification, "executedCommandMissing")} failed=${numberJsonField(bridgeVerification, "executedCommandFailed")}`;
}

function numberJsonField(value: JsonObject | undefined, key: string): number {
  const item = value?.[key];
  return typeof item === "number" && Number.isFinite(item) ? item : 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedValue } from "./environment-variable-name.js";

// The official runner's output, shown when not --json, is piped through the
// CLI's masking with the values injected into its environment masked too (masked-child-output.ts); stdin stays
// inherited. Imported last (imports are hoisted) so the line numbers above are unchanged.
import { spawnWithMaskedOutput } from "./masked-child-output.js";

// Known issue #80: a gate's --out eval result is release evidence (omega release create --eval-result), so it
// records a sha256 digest of its content. Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withOmegaEvidenceIntegrity } from "@omega/core";
