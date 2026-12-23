import { MODEL_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { requestsHelp } from "./cli-command-help.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { modelSmokeExitVerdict } from "./model-smoke-exit-code.js";
import { importUserModule } from "@omega/studio";
import {
  ChatCompletionsCompatibleProvider, EchoModelProvider,
  FileOmegaProofReceiptStore,
  FileModelRoutePolicyStore,
  StructuredResponsesProvider,
  applyModelRoutePolicyRollback,
  compareModelRoutePolicyProductionEvidence,
  createOmegaLiveProofSuite,
  createModelRouteOptimizationRecommendation,
  evaluateModelRoutePolicyRollbackRehearsal,
  runModelRoutePolicyDriftWorkerCycle,
  runModelProviderConformanceKit,
  runModelProviderSmokeProof,
  omegaLiveProofSuiteToJson,
  summarizeModelRoutePolicyDriftWorkerRun,
  summarizeOmegaLiveProofSuite,
  modelRoutePolicyRecordToJson,
  modelRoutePolicyRecordToRouterPatch,
  planModelRoutePolicyApplication,
  summarizeModelRoutePolicyRecord,
  type JsonObject,
  type ModelProvider,
  type ModelProviderConformanceKitResult,
  type ModelRequest,
  type ModelRoutePolicyPromotionStatus,
  type ModelRoutePolicyRecord,
  type ModelRoutePolicyRollbackRehearsal,
  type ModelRoutePolicyStatus,
  type ModelRoutePolicyDriftWorkerRunStatus,
  type ModelRouteOptimizationOptions,
  type ModelRouteOptimizationRecommendation,
  type OmegaProofReceiptRecord,
  type OmegaLiveProofSuiteCheckInput,
  type TraceEvent
} from "@omega/core";
import {
  runModelProviderKitExport,
  type OmegaModelProviderKitExport
} from "@omega/model-provider-adapter/cli";
import { loadEnvFile } from "./cli-env.js";
import { withModelRoutePolicyDriftWorkerRunStore } from "./worker-run-stores.js";
import { MODEL_SMOKE_PROVIDER_KINDS, modelSmokeUnknownProviderError } from "./provider-name-refusal.js";

export interface ModelCommandIo {
  readonly stdout?: {
    write(chunk: string): void;
  };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
}

interface ModelProviderSmokeSetup {
  readonly provider: ModelProvider;
  readonly providerKind: string;
  readonly providerModel?: string;
  readonly credentialRef?: string;
  readonly live: boolean;
}

interface ModelProviderSmokeSuiteCheckConfig {
  readonly id?: string;
  readonly kind?: string;
  readonly label?: string;
  readonly provider?: string;
  readonly providerKind?: string;
  readonly providerId?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly apiKeyEnv?: string;
  readonly envFile?: string;
  readonly prompt?: string;
  readonly expectedText?: string;
  readonly timeoutMs?: number;
  readonly challenge?: boolean;
  readonly required?: boolean;
  readonly requireCredential?: boolean;
}

interface ModelProviderSmokeSuiteConfig {
  readonly id?: string;
  readonly checks: readonly ModelProviderSmokeSuiteCheckConfig[];
}

const MODEL_ROUTE_OPTIMIZE_VALUE_FLAGS = [
  "--trace-file",
  "--trace-id",
  "--router-id",
  "--min-calls",
  "--max-fallback-rate",
  "--learned-policy-id",
  "--out"
] as const;

const MODEL_PROVIDER_SMOKE_VALUE_FLAGS = [
  "--provider",
  "--provider-id",
  "--base-url",
  "--model",
  "--api-key-env",
  "--env-file",
  "--prompt",
  "--expected-text",
  "--timeout-ms",
  "--out"
] as const;

const MODEL_PROVIDER_SMOKE_SUITE_VALUE_FLAGS = [
  "--config",
  "--suite",
  "--suite-id",
  "--check-id",
  "--provider",
  "--provider-id",
  "--base-url",
  "--model",
  "--api-key-env",
  "--env-file",
  "--prompt",
  "--expected-text",
  "--timeout-ms",
  "--out",
  "--suite-out",
  "--proof-store",
  "--proof-source",
  "--proof-tag"
] as const;

const MODEL_PROVIDER_CONFORMANCE_VALUE_FLAGS = [
  "--provider",
  "--provider-id",
  "--base-url",
  "--model",
  "--api-key-env",
  "--env-file",
  "--prompt",
  "--expected-text",
  "--timeout-ms",
  "--required-modality",
  "--require-modality",
  "--modality",
  "--package-id",
  "--adapter-family",
  "--forbidden-substring",
  "--out",
  "--report-out",
  "--release-evidence-out",
  "--proof-out",
  "--proof-store",
  "--proof-source",
  "--proof-tag"
] as const;

const MODEL_PROVIDER_KIT_VALUE_FLAGS = [
  "--module",
  "--kit-module",
  "--env-file",
  "--export",
  "--provider-id",
  "--id",
  "--base-url",
  "--model",
  "--api-key-env",
  "--generated-at",
  "--timeout-ms",
  "--required-modality",
  "--require-modality",
  "--modality",
  "--forbidden-substring",
  "--out",
  "--result-out",
  "--report-out",
  "--release-evidence-out",
  "--proof-out",
  "--proof-receipt-out",
  "--summary-out",
  "--proof-store",
  "--proof-receipt-store",
  "--proof-source",
  "--proof-tag"
] as const;

const MODEL_ROUTE_POLICY_VALUE_FLAGS = [
  "--recommendation",
  "--trace-file",
  "--store",
  "--policy-store",
  "--policy-id",
  "--policy-record-id",
  "--status",
  "--router-id",
  "--release-id",
  "--owner",
  "--owner-id",
  "--reviewer",
  "--reviewer-id",
  "--review-notes",
  "--tag",
  "--min-confidence",
  "--limit",
  "--rollback-policy-id",
  "--rehearsal",
  "--rehearsal-file",
  "--approval-id",
  "--approved-by",
  "--reason",
  "--min-observed-calls",
  "--max-fallback-rate",
  "--fallback-regression-tolerance",
  "--min-expected-provider-selection-rate",
  "--expected-policy-id",
  "--worker-run-store",
  "--schedule-id",
  "--interval-ms",
  "--alert-sink-file",
  "--max-policies",
  "--out"
] as const;

export async function modelCommand(args: readonly string[], io: ModelCommandIo = {}): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printModelHelp(io);
    return 0;
  }

  // `omega model <subcommand> --help` must show help, never execute: `smoke --help` used to make a
  // live provider call.
  if (requestsHelp(commandArgs)) {
    printModelHelp(io);
    return 0;
  }

  if (command === "route-optimize" || command === "optimize-route" || command === "routing-policy") {
    await modelRouteOptimize(commandArgs, io);
    return 0;
  }

  if (command === "smoke" || command === "provider-smoke" || command === "live-smoke") {
    return await modelProviderSmoke(commandArgs, io);
  }

  if (command === "smoke-suite" || command === "provider-smoke-suite" || command === "live-smoke-suite") {
    await modelProviderSmokeSuite(commandArgs, io);
    return 0;
  }

  if (command === "conformance" || command === "provider-conformance" || command === "conformance-kit" || command === "provider-kit") {
    await modelProviderConformance(commandArgs, io);
    return 0;
  }

  if (command === "kit" || command === "package-kit" || command === "provider-package-kit") {
    await modelProviderPackageKit(commandArgs, io);
    return 0;
  }

  if (command === "route-policy" || command === "route-policies") {
    await modelRoutePolicy(commandArgs, io);
    return 0;
  }

  throw new Error(`Unknown model command: ${command}`);
}

async function modelRouteOptimize(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const traceFile = valueAfter(args, "--trace-file") ?? firstPositionalArg(args, MODEL_ROUTE_OPTIMIZE_VALUE_FLAGS);
  if (!traceFile) {
    throw new Error("Usage: omega model route-optimize --trace-file .omega/traces.json [--router-id model-router] [--json]");
  }

  const traceIds = valuesAfter(args, "--trace-id");
  const events = (await readTraceEvents(traceFile))
    .filter((event) => traceIds.length === 0 || traceIds.includes(event.traceId));
  const routerId = valueAfter(args, "--router-id");
  const minCalls = numberAfter(args, "--min-calls");
  const maxFallbackRate = numberAfter(args, "--max-fallback-rate");
  const learnedPolicyId = valueAfter(args, "--learned-policy-id");
  const options = {
    ...(routerId !== undefined ? { routerId } : {}),
    ...(minCalls !== undefined ? { minCalls } : {}),
    ...(maxFallbackRate !== undefined ? { maxFallbackRate } : {}),
    ...(learnedPolicyId !== undefined ? { learnedPolicyId } : {})
  } satisfies ModelRouteOptimizationOptions;
  const recommendation = createModelRouteOptimizationRecommendation(events, options);
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, recommendation);
  }

  output(io, args, {
    traceFile,
    traceIds,
    recommendation,
    ...(out !== undefined ? { out } : {})
  }, formatModelRouteOptimizationRecommendation(recommendation, out));
}

async function modelProviderSmoke(args: readonly string[], io: ModelCommandIo): Promise<number> {
  refusingSecretApiKeyEnvs("omega model smoke", [valueAfter(args, "--api-key-env")]); const env = await modelSmokeEnvironment(args, io);
  const setup = modelSmokeProviderFromArgs(args, env, io.fetch);
  const timeoutMs = numberAfter(args, "--timeout-ms");
  const envFile = valueAfter(args, "--env-file");
  const customSmokeContract = valueAfter(args, "--prompt") !== undefined || valueAfter(args, "--expected-text") !== undefined;
  const result = await runModelProviderSmokeProof({
    provider: setup.provider,
    providerKind: setup.providerKind,
    ...(setup.providerModel !== undefined ? { providerModel: setup.providerModel } : {}),
    ...(valueAfter(args, "--prompt") !== undefined ? { prompt: valueAfter(args, "--prompt")! } : {}),
    ...(valueAfter(args, "--expected-text") !== undefined ? { expectedText: valueAfter(args, "--expected-text")! } : {}),
    challenge: !customSmokeContract && !hasFlag(args, "--no-challenge"),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(setup.credentialRef !== undefined ? { credentialRef: setup.credentialRef } : {}),
    live: setup.live,
    metadata: {
      source: "omega-cli",
      command: "omega model smoke",
      ...(envFile !== undefined ? { envFile: path.resolve(envFile) } : {})
    }
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, result.receipt);
  }

  output(io, args, withOmegaEvidenceIntegrity({
    provider: {
      id: setup.provider.id,
      kind: setup.providerKind,
      model: setup.providerModel,
      live: setup.live,
      credentialRef: setup.credentialRef,
      supports: [...setup.provider.supports]
    },
    status: result.status,
    protocol: result.protocol,
    durationMs: result.durationMs,
    responseContentLength: result.responseContentLength,
    ...(result.challengeId !== undefined ? { challengeId: result.challengeId } : {}),
    ...(result.challengePassed !== undefined ? { challengePassed: result.challengePassed } : {}),
    ...(result.responsePreview !== undefined ? { responsePreview: result.responsePreview } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    receipt: result.receipt,
    ...(out !== undefined ? { out } : {})
  }), [
    `model provider smoke: ${result.status}`,
    `provider: ${setup.provider.id}`,
    `kind: ${setup.providerKind}`,
    ...(setup.providerModel !== undefined ? [`model: ${setup.providerModel}`] : []),
    `live: ${setup.live ? "yes" : "no"}`,
    ...(result.challengeId !== undefined ? [`challenge: ${result.challengeId} ${result.challengePassed ? "passed" : "failed"}`] : []),
    `duration: ${result.durationMs}ms`,
    `response chars: ${result.responseContentLength}`,
    ...(result.error !== undefined ? [`error: ${result.error}`] : []),
    ...(out !== undefined ? [`written: ${out}`] : [])
  ]);

  if (result.status === "failed" && !hasFlag(args, "--allow-failed-receipt")) {
    throw new Error(`Model provider smoke failed for ${setup.provider.id}: ${result.error ?? "failed proof receipt"}`);
  }

  // The exit code follows the receipt — see model-smoke-exit-code.ts for the contract.
  const verdict = modelSmokeExitVerdict({
    status: result.status,
    providerId: setup.provider.id,
    allowWarning: hasFlag(args, "--allow-warning-receipt"),
    allowFailed: hasFlag(args, "--allow-failed-receipt")
  });
  if (verdict.code !== 0) {
    write(io, `${maskEchoedSpan(verdict.reason)}\n`);
  }
  return verdict.code;
}

async function modelProviderSmokeSuite(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const config = refusingSecretSuiteApiKeyEnvs(args, refusingUnknownSmokeSuiteProviders(args, await modelSmokeSuiteConfigFromArgs(args))); // before any check runs
  const suiteId = config.id ?? "model-provider-live-smoke";
  const baseEnv = await modelSmokeEnvironment(args, io);
  const checks: OmegaLiveProofSuiteCheckInput[] = [];
  for (const [index, check] of config.checks.entries()) {
    const id = check.id ?? `model-smoke-${index + 1}`;
    const providerKind = modelSmokeSuiteProviderKind(args, check);
    if (check.kind !== undefined && check.kind !== "model_provider_smoke") {
      checks.push({
        id,
        kind: "model_provider_smoke",
        label: check.label ?? id,
        required: check.required !== false,
        status: "failed",
        error: `Unsupported live proof suite check kind: ${check.kind}`
      });
      continue;
    }
    const env = await modelSmokeSuiteCheckEnvironment(check, baseEnv);
    const apiKeyEnv = check.apiKeyEnv ?? valueAfter(args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY";
    const requireCredential = check.requireCredential ?? providerKind !== "echo";
    if (requireCredential && env[apiKeyEnv] === undefined) {
      checks.push({
        id,
        kind: "model_provider_smoke",
        label: check.label ?? id,
        required: check.required !== false,
        credentialRefs: [apiKeyEnv],
        status: "skipped",
        skipReason: `Missing credential env ${apiKeyEnv}.`
      });
      continue;
    }
    const checkArgs = modelSmokeSuiteCheckArgs(args, check, providerKind, apiKeyEnv);
    try {
      const setup = modelSmokeProviderFromArgs(checkArgs, env, io.fetch);
      const timeoutMs = check.timeoutMs ?? numberAfter(args, "--timeout-ms");
      const customSmokeContract = check.prompt !== undefined ||
        check.expectedText !== undefined ||
        valueAfter(args, "--prompt") !== undefined ||
        valueAfter(args, "--expected-text") !== undefined;
      const challenge = check.challenge ?? (!customSmokeContract && !hasFlag(args, "--no-challenge"));
      const prompt = check.prompt ?? valueAfter(args, "--prompt");
      const expectedText = check.expectedText ?? valueAfter(args, "--expected-text");
      const result = await runModelProviderSmokeProof({
        provider: setup.provider,
        providerKind: setup.providerKind,
        ...(setup.providerModel !== undefined ? { providerModel: setup.providerModel } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(expectedText !== undefined ? { expectedText } : {}),
        challenge,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(setup.credentialRef !== undefined ? { credentialRef: setup.credentialRef } : {}),
        live: setup.live,
        metadata: {
          source: "omega-cli",
          command: "omega model smoke-suite",
          suiteId,
          checkId: id,
          ...(check.envFile !== undefined ? { envFile: path.resolve(check.envFile) } : {}),
          ...(valueAfter(args, "--env-file") !== undefined ? { rootEnvFile: path.resolve(valueAfter(args, "--env-file")!) } : {})
        }
      });
      checks.push({
        id,
        kind: "model_provider_smoke",
        label: check.label ?? `${setup.provider.id} ${setup.providerModel ?? setup.providerKind}`,
        required: check.required !== false,
        credentialRefs: setup.credentialRef !== undefined ? [setup.credentialRef] : [],
        receipt: result.receipt,
        metadata: {
          providerId: setup.provider.id,
          providerKind: setup.providerKind,
          ...(setup.providerModel !== undefined ? { providerModel: setup.providerModel } : {}),
          live: setup.live
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const configurationMissing = message.startsWith("Missing --base-url") || message.startsWith("Missing --model");
      checks.push({
        id,
        kind: "model_provider_smoke",
        label: check.label ?? id,
        required: check.required !== false,
        credentialRefs: [apiKeyEnv],
        status: configurationMissing ? "skipped" : "failed",
        ...(configurationMissing ? { skipReason: maskCaughtErrorText(error, message) } : { error: message })
      });
    }
  }

  const suite = createOmegaLiveProofSuite({
    id: suiteId,
    checks,
    metadata: {
      source: "omega-cli",
      command: "omega model smoke-suite"
    }
  });
  const out = valueAfter(args, "--out");
  const suiteOut = valueAfter(args, "--suite-out");
  if (out !== undefined) {
    await writeJsonFile(out, suite.receipt);
  }
  if (suiteOut !== undefined) {
    await writeJsonFile(suiteOut, withOmegaEvidenceIntegrity(omegaLiveProofSuiteToJson(suite)));
  }
  const proofReceiptRecords = await saveModelSmokeSuiteProofReceipts(args, suite);
  const summary = summarizeOmegaLiveProofSuite(suite);
  output(io, args, withOmegaEvidenceIntegrity({
    suite: omegaLiveProofSuiteToJson(suite),
    receipt: suite.receipt,
    summary,
    ...(out !== undefined ? { out } : {}),
    ...(suiteOut !== undefined ? { suiteOut } : {}),
    ...(proofReceiptRecords.length > 0 ? {
      proofStore: modelSmokeSuiteProofStorePath(args),
      proofReceiptRecords
    } : {})
  }), [
    `model provider smoke suite: ${suite.status}`,
    `suite: ${suite.id}`,
    `checks: ${String(summary.checks)} passed=${String(summary.passedChecks)} skipped=${String(summary.skippedChecks)} failed=${String(summary.failedChecks)}`,
    ...(out !== undefined ? [`receipt written: ${out}`] : []),
    ...(suiteOut !== undefined ? [`suite written: ${suiteOut}`] : []),
    ...(proofReceiptRecords.length > 0 ? [`proof receipts saved: ${proofReceiptRecords.length} -> ${modelSmokeSuiteProofStorePath(args)}`] : [])
  ]);
  if (suite.status === "failed" && !hasFlag(args, "--allow-failed-receipt")) {
    throw new Error(`Model provider smoke suite failed: ${suite.id}`);
  }
  if (hasFlag(args, "--require-live") && (suite.status !== "passed" || Number(summary.skippedRequiredChecks ?? 0) > 0)) {
    throw new Error(`Model provider smoke suite did not satisfy --require-live: ${suite.id}`);
  }
  // A suite whose passing checks are all offline (the default `echo` check) proves no live provider, so
  // it cannot satisfy --require-live — the same rule `model conformance --require-live` applies.
  if (hasFlag(args, "--require-live") && !suite.checks.some((check) => check.required && check.status === "passed" && check.metadata?.live === true)) {
    throw new Error(
      `Model provider smoke suite did not satisfy --require-live: ${suite.id} (no required check passed against a live provider; the offline echo check does not count).`
    );
  }
}

async function modelProviderConformance(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const env = await modelSmokeEnvironment(args, io);
  const setup = modelConformanceProviderFromArgs(args, env, io.fetch);
  const envFile = valueAfter(args, "--env-file");
  const timeoutMs = numberAfter(args, "--timeout-ms");
  const customSmokeContract = valueAfter(args, "--prompt") !== undefined || valueAfter(args, "--expected-text") !== undefined;
  const requiredModalities = modelConformanceRequiredModalities(args);
  const forbiddenSubstrings = uniqueStrings([
    ...valuesAfter(args, "--forbidden-substring"),
    ...(setup.credentialRef !== undefined && env[setup.credentialRef] !== undefined ? [env[setup.credentialRef]!] : [])
  ]);
  const result = await runModelProviderConformanceKit({
    provider: setup.provider,
    providerKind: setup.providerKind,
    ...(setup.providerModel !== undefined ? { providerModel: setup.providerModel } : {}),
    ...(valueAfter(args, "--prompt") !== undefined ? { prompt: valueAfter(args, "--prompt")! } : {}),
    ...(valueAfter(args, "--expected-text") !== undefined ? { expectedText: valueAfter(args, "--expected-text")! } : {}),
    challenge: !customSmokeContract && !hasFlag(args, "--no-challenge"),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(setup.credentialRef !== undefined ? { credentialRef: setup.credentialRef } : {}),
    live: setup.live,
    requireLive: hasFlag(args, "--require-live"),
    ...(requiredModalities.length > 0 ? { requiredModalities } : {}),
    ...(valueAfter(args, "--package-id") !== undefined ? { packageId: valueAfter(args, "--package-id")! } : {}),
    ...(valueAfter(args, "--adapter-family") !== undefined ? { adapterFamily: valueAfter(args, "--adapter-family")! } : {}),
    forbiddenSubstrings,
    releaseEvidence: {
      metadata: {
        source: "omega-cli",
        command: "omega model conformance"
      }
    },
    proofReceipt: {
      metadata: {
        source: "omega-cli",
        command: "omega model conformance"
      }
    },
    metadata: {
      source: "omega-cli",
      command: "omega model conformance",
      ...(envFile !== undefined ? { envFile: path.resolve(envFile) } : {})
    }
  });

  const out = valueAfter(args, "--out");
  const reportOut = valueAfter(args, "--report-out");
  const releaseEvidenceOut = valueAfter(args, "--release-evidence-out");
  const proofOut = valueAfter(args, "--proof-out");
  if (out !== undefined) {
    await writeJsonFile(out, withOmegaEvidenceIntegrity(result));
  }
  if (reportOut !== undefined) {
    await writeJsonFile(reportOut, result.report);
  }
  if (releaseEvidenceOut !== undefined) {
    await writeJsonFile(releaseEvidenceOut, withOmegaEvidenceIntegrity(result.releaseEvidence));
  }
  if (proofOut !== undefined) {
    await writeJsonFile(proofOut, withOmegaEvidenceIntegrity(result.proofReceipt));
  }
  const proofReceiptRecord = await saveModelProviderConformanceProofReceipt(args, result);
  output(io, args, withOmegaEvidenceIntegrity({
    provider: {
      id: setup.provider.id,
      kind: setup.providerKind,
      model: setup.providerModel,
      live: setup.live,
      credentialRef: setup.credentialRef,
      supports: [...setup.provider.supports]
    },
    protocol: result.protocol,
    status: result.status,
    ready: result.ready,
    summary: result.summary,
    report: result.report,
    releaseEvidence: result.releaseEvidence,
    proofReceipt: result.proofReceipt,
    ...(proofReceiptRecord !== undefined ? {
      proofStore: modelProviderConformanceProofStorePath(args),
      proofReceiptRecord
    } : {}),
    ...(out !== undefined ? { out } : {}),
    ...(reportOut !== undefined ? { reportOut } : {}),
    ...(releaseEvidenceOut !== undefined ? { releaseEvidenceOut } : {}),
    ...(proofOut !== undefined ? { proofOut } : {})
  }), [
    `model provider conformance: ${result.status}`,
    `provider: ${setup.provider.id}`,
    `kind: ${setup.providerKind}`,
    ...(setup.providerModel !== undefined ? [`model: ${setup.providerModel}`] : []),
    `ready: ${result.ready ? "yes" : "no"}`,
    `gates: ${String(result.summary.passedGates ?? 0)}/${String(result.summary.gates ?? 0)} failed=${String(result.summary.failedGates ?? 0)} warning=${String(result.summary.warningGates ?? 0)}`,
    ...(result.report.smoke.challengeId !== undefined ? [`challenge: ${result.report.smoke.challengeId} ${result.report.smoke.challengePassed ? "passed" : "failed"}`] : []),
    `release evidence: ${result.releaseEvidence.kind}`,
    `proof surface: ${result.proofReceipt.surface}`,
    ...(out !== undefined ? [`bundle written: ${out}`] : []),
    ...(reportOut !== undefined ? [`report written: ${reportOut}`] : []),
    ...(releaseEvidenceOut !== undefined ? [`release evidence written: ${releaseEvidenceOut}`] : []),
    ...(proofOut !== undefined ? [`proof written: ${proofOut}`] : []),
    ...(proofReceiptRecord !== undefined ? [`proof receipt saved: ${proofReceiptRecord.id} -> ${modelProviderConformanceProofStorePath(args)}`] : [])
  ]);
  if (result.status === "failed" && !hasFlag(args, "--allow-failed-receipt")) {
    throw new Error(`Model provider conformance failed for ${setup.provider.id}.`);
  }
  if (result.status === "warning" && !hasFlag(args, "--allow-warning-receipt") && !hasFlag(args, "--allow-failed-receipt")) {
    throw new Error(`Model provider conformance ended with a warning for ${setup.provider.id} (not ready). Pass --allow-warning-receipt to exit 0.`);
  }
}

async function modelProviderPackageKit(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const moduleRef = valueAfter(args, "--module") ?? valueAfter(args, "--kit-module") ?? firstPositionalArg(args, MODEL_PROVIDER_KIT_VALUE_FLAGS);
  if (moduleRef === undefined) {
    throw new Error("Usage: omega model kit <path-to-kit-module> [--export default] [--json] [--out kit.json]");
  }

  refusingSecretApiKeyEnvs("omega model kit", [valueAfter(args, "--api-key-env")]); const env = await modelSmokeEnvironment(args, io); // before the kit module gets args
  const exportName = valueAfter(args, "--export") ?? "default";
  const exported = await loadModelProviderKitExport(moduleRef, exportName);
  const result = await runModelProviderKitExport(exported, {
    args,
    cwd: process.cwd(),
    env,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
  });

  const out = valueAfter(args, "--out") ?? valueAfter(args, "--result-out");
  const reportOut = valueAfter(args, "--report-out");
  const releaseEvidenceOut = valueAfter(args, "--release-evidence-out");
  const proofOut = valueAfter(args, "--proof-out") ?? valueAfter(args, "--proof-receipt-out");
  const summaryOut = valueAfter(args, "--summary-out");
  if (out !== undefined) {
    await writeJsonFile(out, withOmegaEvidenceIntegrity(result));
  }
  if (reportOut !== undefined) {
    await writeJsonFile(reportOut, result.report);
  }
  if (releaseEvidenceOut !== undefined) {
    await writeJsonFile(releaseEvidenceOut, withOmegaEvidenceIntegrity(result.releaseEvidence));
  }
  if (proofOut !== undefined) {
    await writeJsonFile(proofOut, withOmegaEvidenceIntegrity(result.proofReceipt));
  }
  if (summaryOut !== undefined) {
    await writeJsonFile(summaryOut, result.summary);
  }
  const proofReceiptRecord = await saveModelProviderConformanceProofReceipt(args, result, "omega model kit");
  output(io, args, withOmegaEvidenceIntegrity({
    module: moduleRef,
    export: exportName,
    protocol: result.protocol,
    providerId: result.providerId,
    status: result.status,
    ready: result.ready,
    summary: result.summary,
    report: result.report,
    releaseEvidence: result.releaseEvidence,
    proofReceipt: result.proofReceipt,
    ...(proofReceiptRecord !== undefined ? {
      proofStore: modelProviderConformanceProofStorePath(args),
      proofReceiptRecord
    } : {}),
    ...(out !== undefined ? { out } : {}),
    ...(reportOut !== undefined ? { reportOut } : {}),
    ...(releaseEvidenceOut !== undefined ? { releaseEvidenceOut } : {}),
    ...(proofOut !== undefined ? { proofOut } : {}),
    ...(summaryOut !== undefined ? { summaryOut } : {})
  }), [
    `model provider package kit: ${result.status}`,
    `module: ${moduleRef}`,
    `provider: ${result.providerId}`,
    `ready: ${result.ready ? "yes" : "no"}`,
    `gates: ${String(result.summary.passedGates ?? 0)}/${String(result.summary.gates ?? 0)} failed=${String(result.summary.failedGates ?? 0)} warning=${String(result.summary.warningGates ?? 0)}`,
    ...(result.report.smoke.challengeId !== undefined ? [`challenge: ${result.report.smoke.challengeId} ${result.report.smoke.challengePassed ? "passed" : "failed"}`] : []),
    `release evidence: ${result.releaseEvidence.kind}`,
    `proof surface: ${result.proofReceipt.surface}`,
    ...(out !== undefined ? [`bundle written: ${out}`] : []),
    ...(reportOut !== undefined ? [`report written: ${reportOut}`] : []),
    ...(releaseEvidenceOut !== undefined ? [`release evidence written: ${releaseEvidenceOut}`] : []),
    ...(proofOut !== undefined ? [`proof written: ${proofOut}`] : []),
    ...(summaryOut !== undefined ? [`summary written: ${summaryOut}`] : []),
    ...(proofReceiptRecord !== undefined ? [`proof receipt saved: ${proofReceiptRecord.id} -> ${modelProviderConformanceProofStorePath(args)}`] : [])
  ]);
  if (result.status === "failed" && !hasFlag(args, "--allow-failed-receipt")) {
    throw new Error(`Model provider package kit failed for ${result.providerId}.`);
  }
  if (result.status === "warning" && !hasFlag(args, "--allow-warning-receipt") && !hasFlag(args, "--allow-failed-receipt")) {
    throw new Error(`Model provider package kit ended with a warning for ${result.providerId} (not ready). Pass --allow-warning-receipt to exit 0.`);
  }
}

/** The kit module the user named: a path or file URL, or a package resolved from the working directory (module-scope.ts). */
async function loadModelProviderKitExport(moduleRef: string, exportName: string): Promise<OmegaModelProviderKitExport> {
  const loaded = await importUserModule(moduleRef, process.cwd());
  const exported = exportName === "default" ? loaded.default : loaded[exportName];
  if (exported === undefined) {
    throw new Error(`Model provider kit module ${moduleRef} does not export ${exportName}.`);
  }
  return exported as OmegaModelProviderKitExport;
}

async function saveModelProviderConformanceProofReceipt(
  args: readonly string[],
  result: ModelProviderConformanceKitResult,
  command = "omega model conformance"
): Promise<OmegaProofReceiptRecord | undefined> {
  const storePath = modelProviderConformanceProofStorePath(args);
  if (storePath === undefined) {
    return undefined;
  }
  const source = valueAfter(args, "--proof-source") ?? "omega-cli";
  const extraTags = valuesAfter(args, "--proof-tag");
  return new FileOmegaProofReceiptStore(storePath).save({
    receipt: result.proofReceipt,
    source,
    tags: uniqueStrings([
      "model-provider-conformance",
      "model_provider_smoke",
      result.providerId,
      ...extraTags
    ]),
    metadata: {
      command,
      conformanceProtocol: result.protocol,
      reportProtocol: result.report.protocol,
      providerId: result.providerId,
      status: result.status,
      ready: result.ready,
      releaseEvidenceId: result.releaseEvidence.id
    }
  });
}

function modelProviderConformanceProofStorePath(args: readonly string[]): string | undefined {
  return valueAfter(args, "--proof-store") ??
    valueAfter(args, "--proof-receipt-store") ??
    (hasFlag(args, "--save-proof") || hasFlag(args, "--save-proof-receipt") ? ".omega/proof-receipts.json" : undefined);
}

function modelConformanceRequiredModalities(args: readonly string[]): ModelProvider["supports"][number][] {
  return uniqueStrings([
    ...valuesAfter(args, "--required-modality"),
    ...valuesAfter(args, "--require-modality"),
    ...valuesAfter(args, "--modality")
  ]) as ModelProvider["supports"][number][];
}

async function saveModelSmokeSuiteProofReceipts(
  args: readonly string[],
  suite: ReturnType<typeof createOmegaLiveProofSuite>
): Promise<OmegaProofReceiptRecord[]> {
  const storePath = modelSmokeSuiteProofStorePath(args);
  if (storePath === undefined) {
    return [];
  }
  const store = new FileOmegaProofReceiptStore(storePath);
  const source = valueAfter(args, "--proof-source") ?? "omega-cli";
  const extraTags = valuesAfter(args, "--proof-tag");
  const records: OmegaProofReceiptRecord[] = [];
  records.push(await store.save({
    receipt: suite.receipt,
    source,
    tags: uniqueStrings([
      "model-smoke-suite",
      "live-proof-suite",
      suite.id,
      ...extraTags
    ]),
    metadata: {
      command: "omega model smoke-suite",
      suiteId: suite.id,
      suiteProtocol: suite.protocol,
      suiteStatus: suite.status,
      recordKind: "aggregate"
    }
  }));
  for (const check of suite.checks) {
    if (check.receipt === undefined) {
      continue;
    }
    records.push(await store.save({
      receipt: check.receipt,
      source,
      tags: uniqueStrings([
        "model-smoke-suite",
        "live-proof-suite-check",
        check.kind,
        suite.id,
        check.id,
        ...extraTags
      ]),
      metadata: {
        command: "omega model smoke-suite",
        suiteId: suite.id,
        suiteProtocol: suite.protocol,
        suiteStatus: suite.status,
        checkId: check.id,
        checkKind: check.kind,
        checkRequired: check.required,
        checkStatus: check.status,
        recordKind: "check"
      }
    }));
  }
  return records;
}

function modelSmokeSuiteProofStorePath(args: readonly string[]): string | undefined {
  return valueAfter(args, "--proof-store") ??
    valueAfter(args, "--proof-receipt-store") ??
    (hasFlag(args, "--save-proof") || hasFlag(args, "--save-proof-receipts") ? ".omega/proof-receipts.json" : undefined);
}

async function modelSmokeEnvironment(
  args: readonly string[],
  io: ModelCommandIo
): Promise<Readonly<Record<string, string | undefined>>> {
  const base = io.env ?? process.env;
  const envFile = valueAfter(args, "--env-file");
  if (envFile === undefined) {
    return base;
  }
  const fileEnv = await loadEnvFile(envFile);
  return {
    ...base,
    ...fileEnv
  };
}

async function modelSmokeSuiteConfigFromArgs(args: readonly string[]): Promise<ModelProviderSmokeSuiteConfig> {
  const configPath = valueAfter(args, "--config") ?? valueAfter(args, "--suite");
  if (configPath !== undefined) {
    const value = JSON.parse(await readFile(configPath, "utf8")) as unknown;
    return modelSmokeSuiteConfigFromJson(value, configPath);
  }
  const provider = valueAfter(args, "--provider") ?? firstPositionalArg(args, MODEL_PROVIDER_SMOKE_SUITE_VALUE_FLAGS) ?? "echo";
  return {
    id: valueAfter(args, "--suite-id") ?? "model-provider-live-smoke",
    checks: [cleanObject({
      id: valueAfter(args, "--check-id") ?? "model-provider-smoke",
      kind: "model_provider_smoke",
      provider,
      providerId: valueAfter(args, "--provider-id"),
      baseUrl: valueAfter(args, "--base-url"),
      model: valueAfter(args, "--model"),
      apiKeyEnv: valueAfter(args, "--api-key-env"),
      envFile: valueAfter(args, "--env-file"),
      prompt: valueAfter(args, "--prompt"),
      expectedText: valueAfter(args, "--expected-text"),
      timeoutMs: numberAfter(args, "--timeout-ms"),
      challenge: hasFlag(args, "--no-challenge") ? false : undefined,
      required: true
    }) as unknown as ModelProviderSmokeSuiteCheckConfig]
  };
}

function modelSmokeSuiteConfigFromJson(value: unknown, source: string): ModelProviderSmokeSuiteConfig {
  if (!isRecord(value) || !Array.isArray(value.checks)) {
    throw new Error(`Invalid model provider smoke suite config: ${source}`);
  }
  return {
    id: stringField(value, "id") ?? "model-provider-live-smoke",
    checks: value.checks.map((item, index) => modelSmokeSuiteCheckFromJson(item, `${source}.checks[${index}]`))
  };
}

function modelSmokeSuiteCheckFromJson(value: unknown, source: string): ModelProviderSmokeSuiteCheckConfig {
  if (!isRecord(value)) {
    throw new Error(`Invalid model provider smoke suite check: ${source}`);
  }
  const timeoutMs = numberField(value, "timeoutMs");
  return cleanObject({
    id: stringField(value, "id"),
    kind: stringField(value, "kind"),
    label: stringField(value, "label"),
    provider: stringField(value, "provider"),
    providerKind: stringField(value, "providerKind"),
    providerId: stringField(value, "providerId"),
    baseUrl: stringField(value, "baseUrl"),
    model: stringField(value, "model"),
    apiKeyEnv: stringField(value, "apiKeyEnv"),
    envFile: stringField(value, "envFile"),
    prompt: stringField(value, "prompt"),
    expectedText: stringField(value, "expectedText"),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    challenge: booleanField(value, "challenge"),
    required: booleanField(value, "required"),
    requireCredential: booleanField(value, "requireCredential")
  }) as unknown as ModelProviderSmokeSuiteCheckConfig;
}

async function modelSmokeSuiteCheckEnvironment(
  check: ModelProviderSmokeSuiteCheckConfig,
  baseEnv: Readonly<Record<string, string | undefined>>
): Promise<Readonly<Record<string, string | undefined>>> {
  if (check.envFile === undefined) {
    return baseEnv;
  }
  return {
    ...baseEnv,
    ...(await loadEnvFile(check.envFile))
  };
}

function modelSmokeSuiteProviderKind(args: readonly string[], check: ModelProviderSmokeSuiteCheckConfig): string {
  return check.provider ?? check.providerKind ?? valueAfter(args, "--provider") ?? firstPositionalArg(args, MODEL_PROVIDER_SMOKE_SUITE_VALUE_FLAGS) ?? "echo";
}

function modelSmokeSuiteCheckArgs(
  args: readonly string[],
  check: ModelProviderSmokeSuiteCheckConfig,
  providerKind: string,
  apiKeyEnv: string
): string[] {
  const output = [providerKind];
  addValueArg(output, "--provider-id", check.providerId ?? valueAfter(args, "--provider-id"));
  addValueArg(output, "--base-url", check.baseUrl ?? valueAfter(args, "--base-url"));
  addValueArg(output, "--model", check.model ?? valueAfter(args, "--model"));
  addValueArg(output, "--api-key-env", apiKeyEnv);
  return output;
}

function addValueArg(args: string[], flag: string, value: string | undefined): void {
  if (value !== undefined && value.trim().length > 0) {
    args.push(flag, value);
  }
}

function modelSmokeProviderFromArgs(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: typeof fetch | undefined,
  valueFlags: readonly string[] = MODEL_PROVIDER_SMOKE_VALUE_FLAGS
): ModelProviderSmokeSetup {
  const providerKind = valueAfter(args, "--provider") ?? firstPositionalArg(args, valueFlags) ?? "echo";
  if (providerKind === "echo") {
    const providerId = valueAfter(args, "--provider-id");
    const echo = new EchoModelProvider();
    const provider = providerId === undefined || providerId === echo.id
      ? echo
      : {
          id: providerId,
          supports: echo.supports,
          generate: (request: ModelRequest) => echo.generate(request)
        };
    return {
      provider,
      providerKind: "echo",
      live: false
    };
  }

  if (providerKind === "chat-completions" || providerKind === "chat-completions-compatible") {
    const providerId = valueAfter(args, "--provider-id") ?? env.OMEGA_MODEL_PROVIDER_ID ?? "gateway";
    const baseUrl = valueAfter(args, "--base-url") ?? env.OMEGA_MODEL_BASE_URL ?? env.MODEL_SERVING_BASE_URL ?? env.MODEL_SERVING_URL;
    const model = valueAfter(args, "--model") ?? env.OMEGA_MODEL ?? env.TURING_SMALL_MODEL ?? env.TURING_MODEL;
    const apiKeyEnv = valueAfter(args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY";
    const apiKey = env[apiKeyEnv];
    if (!baseUrl) {
      throw new Error("Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions-compatible provider smoke.");
    }
    if (!model) {
      throw new Error("Missing --model or OMEGA_MODEL for chat-completions-compatible provider smoke.");
    } requirePermittedModel(env, model, "gateway");
    return {
      provider: new ChatCompletionsCompatibleProvider({
        id: providerId,
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : {}),
        ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
      }),
      providerKind: "chat-completions-compatible",
      providerModel: model,
      ...(apiKey ? { credentialRef: apiKeyEnv } : {}),
      live: true
    };
  }

  if (providerKind === "responses" || providerKind === "responses-compatible" || providerKind === "structured-responses") {
    const providerId = valueAfter(args, "--provider-id") ?? env.OMEGA_MODEL_PROVIDER_ID ?? "gateway-responses";
    const baseUrl = valueAfter(args, "--base-url") ?? env.OMEGA_MODEL_BASE_URL ?? env.MODEL_SERVING_BASE_URL ?? env.MODEL_SERVING_URL;
    const model = valueAfter(args, "--model") ?? env.OMEGA_MODEL ?? env.TURING_SMALL_MODEL ?? env.TURING_MODEL;
    const apiKeyEnv = valueAfter(args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY";
    const apiKey = env[apiKeyEnv];
    if (!baseUrl) {
      throw new Error("Missing --base-url or OMEGA_MODEL_BASE_URL for responses-compatible provider smoke.");
    }
    if (!model) {
      throw new Error("Missing --model or OMEGA_MODEL for responses-compatible provider smoke.");
    } requirePermittedModel(env, model, "gateway");
    return {
      provider: new StructuredResponsesProvider({
        id: providerId,
        baseUrl,
        model,
        store: false,
        ...(apiKey ? { apiKey } : {}),
        ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
      }),
      providerKind: "responses-compatible",
      providerModel: model,
      ...(apiKey ? { credentialRef: apiKeyEnv } : {}),
      live: true
    };
  }

  throw modelSmokeUnknownProviderError(providerKind);
}

function modelConformanceProviderFromArgs(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: typeof fetch | undefined
): ModelProviderSmokeSetup {
  return modelSmokeProviderFromArgs(args, env, fetchImpl, MODEL_PROVIDER_CONFORMANCE_VALUE_FLAGS);
}

async function modelRoutePolicy(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printModelHelp(io);
    return;
  }
  if (command === "apply" || command === "save") {
    await modelRoutePolicyApply(commandArgs, io);
    return;
  }
  if (command === "list") {
    await modelRoutePolicyList(commandArgs, io);
    return;
  }
  if (command === "get") {
    await modelRoutePolicyGet(commandArgs, io);
    return;
  }
  if (command === "accept" || command === "promote" || command === "retire" || command === "review") {
    await modelRoutePolicyReview(command, commandArgs, io);
    return;
  }
  if (command === "rollback-rehearse" || command === "rehearse-rollback") {
    await modelRoutePolicyRollbackRehearse(commandArgs, io);
    return;
  }
  if (command === "rollback") {
    await modelRoutePolicyRollback(commandArgs, io);
    return;
  }
  if (command === "compare-production" || command === "production-compare" || command === "compare") {
    await modelRoutePolicyProductionCompare(commandArgs, io);
    return;
  }
  if (command === "drift-worker" || command === "drift-worker-run") {
    await modelRoutePolicyDriftWorker(commandArgs, io);
    return;
  }
  if (command === "drift-worker-runs") {
    await modelRoutePolicyDriftWorkerRuns(commandArgs, io);
    return;
  }
  throw new Error(`Unknown model route-policy command: ${command}`);
}

async function modelRoutePolicyApply(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const recommendationFile = valueAfter(args, "--recommendation") ?? firstPositionalArg(args, MODEL_ROUTE_POLICY_VALUE_FLAGS);
  if (recommendationFile === undefined) {
    throw new Error("Usage: omega model route-policy apply --recommendation .omega/model-route-policy.json [--status accepted] [--store .omega/model-route-policies.json]");
  }
  const recommendation = modelRouteRecommendationFromJson(JSON.parse(await readFile(recommendationFile, "utf8")) as unknown, recommendationFile);
  const minConfidence = numberAfter(args, "--min-confidence");
  const status = modelRoutePolicyPromotionStatusFromArg(valueAfter(args, "--status")) ?? "accepted";
  const plan = planModelRoutePolicyApplication({
    recommendation,
    ...(valueAfter(args, "--policy-id") !== undefined ? { policyId: valueAfter(args, "--policy-id")! } : {}),
    status,
    ...(minConfidence !== undefined ? { minConfidence } : {}),
    ...(valueAfter(args, "--release-id") !== undefined ? { releaseId: valueAfter(args, "--release-id")! } : {}),
    ...(ownerIdFromArgs(args) !== undefined ? { ownerId: ownerIdFromArgs(args)! } : {}),
    ...(reviewerIdFromArgs(args) !== undefined ? { reviewerId: reviewerIdFromArgs(args)! } : {}),
    ...(valueAfter(args, "--review-notes") !== undefined ? { reviewNotes: valueAfter(args, "--review-notes")! } : {}),
    tags: valuesAfter(args, "--tag"),
    metadata: {
      source: "omega-cli",
      recommendationFile
    }
  });
  if (!plan.ready || plan.createInput === undefined) {
    throw new Error(`Model route policy is not application-ready: ${plan.reasons.join("; ")}`);
  }
  const storePath = modelRoutePolicyStorePath(args);
  const record = await new FileModelRoutePolicyStore(storePath).save(plan.createInput);
  printModelRoutePolicyRecord({
    args,
    storePath,
    record,
    application: plan.summary
  }, io);
}

async function modelRoutePolicyList(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const storePath = modelRoutePolicyStorePath(args);
  const status = modelRoutePolicyStatusFromArg(valueAfter(args, "--status"));
  const limit = numberAfter(args, "--limit");
  const records = await new FileModelRoutePolicyStore(storePath).list({
    ...(valueAfter(args, "--policy-id") !== undefined ? { policyId: valueAfter(args, "--policy-id")! } : {}),
    ...(valueAfter(args, "--router-id") !== undefined ? { routerId: valueAfter(args, "--router-id")! } : {}),
    ...(status !== undefined ? { status } : {}),
    tags: valuesAfter(args, "--tag"),
    ...(limit !== undefined ? { limit } : {})
  });
  if (hasFlag(args, "--json")) {
    write(io, `${JSON.stringify({
      store: storePath,
      count: records.length,
      policies: records.map(modelRoutePolicyRecordToJson),
      summaries: records.map(summarizeModelRoutePolicyRecord)
    }, null, 2)}\n`);
    return;
  }
  write(io, `${[
    `model route policies: ${records.length}`,
    ...records.map((record) => `${record.id} ${record.status} ${record.policyId} v${record.version} router=${record.routerId}`)
  ].join("\n")}\n`);
}

async function modelRoutePolicyGet(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const id = firstPositionalArg(args, MODEL_ROUTE_POLICY_VALUE_FLAGS);
  if (id === undefined) {
    throw new Error("Usage: omega model route-policy get <policyRecordId> [--store .omega/model-route-policies.json]");
  }
  const storePath = modelRoutePolicyStorePath(args);
  const record = await new FileModelRoutePolicyStore(storePath).get(id);
  if (record === undefined) {
    throw new Error(`Model route policy not found: ${id}`);
  }
  printModelRoutePolicyRecord({ args, storePath, record }, io);
}

async function modelRoutePolicyReview(command: string, args: readonly string[], io: ModelCommandIo): Promise<void> {
  const id = firstPositionalArg(args, MODEL_ROUTE_POLICY_VALUE_FLAGS);
  if (id === undefined) {
    throw new Error(`Usage: omega model route-policy ${command} <policyRecordId> [--store .omega/model-route-policies.json]`);
  }
  const status =
    command === "accept" ? "accepted" :
    command === "promote" ? "promoted" :
    command === "retire" ? "retired" :
    modelRoutePolicyStatusFromArg(valueAfter(args, "--status"));
  if (status === undefined) {
    throw new Error("Usage: omega model route-policy review <policyRecordId> --status candidate|accepted|promoted|retired");
  }
  const storePath = modelRoutePolicyStorePath(args);
  const record = await new FileModelRoutePolicyStore(storePath).review(id, {
    status,
    ...(reviewerIdFromArgs(args) !== undefined ? { reviewerId: reviewerIdFromArgs(args)! } : {}),
    ...(valueAfter(args, "--review-notes") !== undefined ? { reviewNotes: valueAfter(args, "--review-notes")! } : {}),
    ...(valueAfter(args, "--release-id") !== undefined ? { releaseId: valueAfter(args, "--release-id")! } : {}),
    metadata: { source: "omega-cli", reviewCommand: command }
  });
  printModelRoutePolicyRecord({ args, storePath, record }, io);
}

async function modelRoutePolicyRollbackRehearse(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const id = firstPositionalArg(args, MODEL_ROUTE_POLICY_VALUE_FLAGS);
  if (id === undefined) {
    throw new Error("Usage: omega model route-policy rollback-rehearse <policyRecordId> [--rollback-policy-id id] [--store .omega/model-route-policies.json]");
  }
  const storePath = modelRoutePolicyStorePath(args);
  const store = new FileModelRoutePolicyStore(storePath);
  const current = await requireModelRoutePolicyRecord(store, id);
  const rollbackId = valueAfter(args, "--rollback-policy-id") ?? current.previousVersionId;
  const rollbackPolicy = rollbackId !== undefined ? await store.get(rollbackId) : undefined;
  const rehearsal = evaluateModelRoutePolicyRollbackRehearsal(current, rollbackPolicy, {
    metadata: {
      source: "omega-cli",
      store: storePath
    }
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, rehearsal);
  }
  output(io, args, {
    store: storePath,
    policy: modelRoutePolicyRecordToJson(current),
    rollbackPolicy: rollbackPolicy !== undefined ? modelRoutePolicyRecordToJson(rollbackPolicy) : undefined,
    rehearsal,
    ...(out !== undefined ? { out } : {})
  }, [
    `model route policy rollback rehearsal: ${rehearsal.status}`,
    `policy: ${current.policyId} v${current.version}`,
    `current: ${current.id}`,
    `rollback: ${rehearsal.rollbackPolicyRecordId ?? "missing"}`,
    `checks: ${rehearsal.checks.filter((check) => check.status === "passed").length}/${rehearsal.checks.length}`,
    ...(out !== undefined ? [`written: ${out}`] : [])
  ]);
}

async function modelRoutePolicyRollback(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const id = firstPositionalArg(args, MODEL_ROUTE_POLICY_VALUE_FLAGS);
  const rehearsalFile = valueAfter(args, "--rehearsal") ?? valueAfter(args, "--rehearsal-file");
  if (id === undefined || rehearsalFile === undefined) {
    throw new Error("Usage: omega model route-policy rollback <policyRecordId> --rehearsal rollback.rehearsal.json [--execute --approved --approval-id id]");
  }
  const storePath = modelRoutePolicyStorePath(args);
  const store = new FileModelRoutePolicyStore(storePath);
  const current = await requireModelRoutePolicyRecord(store, id);
  const rehearsal = modelRoutePolicyRollbackRehearsalFromJson(JSON.parse(await readFile(rehearsalFile, "utf8")) as unknown, rehearsalFile);
  const rollbackId = valueAfter(args, "--rollback-policy-id") ?? rehearsal.rollbackPolicyRecordId ?? current.previousVersionId;
  if (rollbackId === undefined) {
    throw new Error(`Model route policy ${current.id} has no rollback policy reference.`);
  }
  const rollbackPolicy = await requireModelRoutePolicyRecord(store, rollbackId);
  const approvalId = valueAfter(args, "--approval-id");
  const approvedBy = valueAfter(args, "--approved-by") ?? reviewerIdFromArgs(args);
  const reason = valueAfter(args, "--reason") ?? valueAfter(args, "--review-notes");
  const application = applyModelRoutePolicyRollback(current, rollbackPolicy, rehearsal, {
    execute: hasFlag(args, "--execute"),
    approved: hasFlag(args, "--approved"),
    ...(approvalId !== undefined ? { approvalId } : {}),
    ...(approvedBy !== undefined ? { approvedBy } : {}),
    ...(reason !== undefined ? { reason } : {}),
    metadata: {
      source: "omega-cli",
      store: storePath,
      rehearsalFile
    }
  });
  let savedRestored: ModelRoutePolicyRecord | undefined;
  let savedRetired: ModelRoutePolicyRecord | undefined;
  if (application.status === "applied") {
    savedRetired = await store.review(current.id, {
      status: "retired",
      ...(approvedBy !== undefined ? { reviewerId: approvedBy } : {}),
      ...(reason !== undefined ? { reviewNotes: reason } : {}),
      metadata: {
        source: "omega-cli",
        routePolicyRollback: true,
        rollbackApplicationId: application.id,
        rolledBackToPolicyRecordId: rollbackPolicy.id
      }
    });
    savedRestored = await store.review(rollbackPolicy.id, {
      status: "promoted",
      ...(approvedBy !== undefined ? { reviewerId: approvedBy } : {}),
      ...(reason !== undefined ? { reviewNotes: reason } : {}),
      metadata: {
        source: "omega-cli",
        routePolicyRollback: true,
        rollbackApplicationId: application.id,
        rollbackFromPolicyRecordId: current.id
      }
    });
  }
  output(io, args, {
    store: storePath,
    application,
    ...(savedRestored !== undefined ? { restoredPolicy: modelRoutePolicyRecordToJson(savedRestored) } : {}),
    ...(savedRetired !== undefined ? { retiredPolicy: modelRoutePolicyRecordToJson(savedRetired) } : {})
  }, [
    `model route policy rollback: ${application.status}`,
    `current: ${current.id}`,
    `rollback: ${rollbackPolicy.id}`,
    `mode: ${application.mode}`,
    `approved: ${application.approved ? "yes" : "no"}`,
    `store: ${storePath}`
  ]);
}

async function modelRoutePolicyProductionCompare(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const id = firstPositionalArg(args, MODEL_ROUTE_POLICY_VALUE_FLAGS);
  const traceFile = valueAfter(args, "--trace-file");
  if (id === undefined || traceFile === undefined) {
    throw new Error("Usage: omega model route-policy compare-production <policyRecordId> --trace-file .omega/production-traces.json [--store .omega/model-route-policies.json]");
  }
  const storePath = modelRoutePolicyStorePath(args);
  const store = new FileModelRoutePolicyStore(storePath);
  const record = await requireModelRoutePolicyRecord(store, id);
  const events = await readTraceEvents(traceFile);
  const minObservedCalls = numberAfter(args, "--min-observed-calls");
  const maxFallbackRate = numberAfter(args, "--max-fallback-rate");
  const fallbackRegressionTolerance = numberAfter(args, "--fallback-regression-tolerance");
  const minExpectedProviderSelectionRate = numberAfter(args, "--min-expected-provider-selection-rate");
  const expectedPolicyId = valueAfter(args, "--expected-policy-id");
  const comparison = compareModelRoutePolicyProductionEvidence(record, events, {
    ...(minObservedCalls !== undefined ? { minObservedCalls } : {}),
    ...(maxFallbackRate !== undefined ? { maxFallbackRate } : {}),
    ...(fallbackRegressionTolerance !== undefined ? { fallbackRegressionTolerance } : {}),
    ...(minExpectedProviderSelectionRate !== undefined ? { minExpectedProviderSelectionRate } : {}),
    ...(expectedPolicyId !== undefined ? { expectedPolicyId } : {}),
    requirePolicyIdMatch: hasFlag(args, "--require-policy-id-match"),
    metadata: {
      source: "omega-cli",
      store: storePath,
      traceFile
    }
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, comparison);
  }
  output(io, args, {
    store: storePath,
    traceFile,
    policy: modelRoutePolicyRecordToJson(record),
    comparison,
    ...(out !== undefined ? { out } : {})
  }, [
    `model route policy production comparison: ${comparison.status}`,
    `policy: ${record.policyId} v${record.version}`,
    `router: ${record.routerId}`,
    `observed fallback: ${String(comparison.observed.fallbackRate)}`,
    `expected provider rate: ${String(comparison.deltas.expectedProviderSelectionRate)}`,
    `rollback recommended: ${comparison.rollbackRecommended
      ? "yes"
      : comparison.status === "rollback_recommended" && record.previousVersionId === undefined
        // The evidence says roll back, but v1 has nothing to roll back to (core sets rollbackRecommended
        // only when a previous version exists), so a bare "no" contradicted the status line above.
        ? "no previous version (retire or re-plan)"
        : "no"}`,
    ...(out !== undefined ? [`written: ${out}`] : [])
  ]);
}

async function modelRoutePolicyDriftWorker(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const traceFile = valueAfter(args, "--trace-file");
  if (traceFile === undefined) {
    throw new Error("Usage: omega model route-policy drift-worker --trace-file .omega/production-traces.json [--store .omega/model-route-policies.json] [--worker-run-store .omega/model-route-drift-worker-runs.json]");
  }
  const storePath = modelRoutePolicyStorePath(args);
  const workerRunStorePath = modelRoutePolicyDriftWorkerRunStorePath(args);
  const policyStore = new FileModelRoutePolicyStore(storePath);
  const policyRecordId = firstPositionalArg(args, MODEL_ROUTE_POLICY_VALUE_FLAGS) ?? valueAfter(args, "--policy-record-id");
  const policies = policyRecordId !== undefined
    ? [await requireModelRoutePolicyRecord(policyStore, policyRecordId)]
    : await policyStore.list({
      statuses: ["accepted", "promoted"],
      ...(valueAfter(args, "--policy-id") !== undefined ? { policyId: valueAfter(args, "--policy-id")! } : {}),
      ...(valueAfter(args, "--router-id") !== undefined ? { routerId: valueAfter(args, "--router-id")! } : {}),
      ...(numberAfter(args, "--max-policies") !== undefined ? { limit: numberAfter(args, "--max-policies")! } : {})
    });
  const events = await readTraceEvents(traceFile);
  const scheduleId = valueAfter(args, "--schedule-id") ?? "model-route-drift";
  const intervalMs = numberAfter(args, "--interval-ms") ?? 60_000;
  const alertSinkFile = valueAfter(args, "--alert-sink-file");
  const run = await withModelRoutePolicyDriftWorkerRunStore(workerRunStorePath, (workerStore) => runModelRoutePolicyDriftWorkerCycle({
    schedule: {
      id: scheduleId,
      intervalMs,
      ...(policyRecordId !== undefined ? { policyRecordId } : {}),
      ...(valueAfter(args, "--policy-id") !== undefined ? { policyId: valueAfter(args, "--policy-id")! } : {}),
      ...(valueAfter(args, "--router-id") !== undefined ? { routerId: valueAfter(args, "--router-id")! } : {}),
      ...(numberAfter(args, "--min-observed-calls") !== undefined ? { minObservedCalls: numberAfter(args, "--min-observed-calls")! } : {}),
      ...(numberAfter(args, "--max-fallback-rate") !== undefined ? { maxFallbackRate: numberAfter(args, "--max-fallback-rate")! } : {}),
      ...(numberAfter(args, "--fallback-regression-tolerance") !== undefined ? { fallbackRegressionTolerance: numberAfter(args, "--fallback-regression-tolerance")! } : {}),
      ...(numberAfter(args, "--min-expected-provider-selection-rate") !== undefined ? { minExpectedProviderSelectionRate: numberAfter(args, "--min-expected-provider-selection-rate")! } : {}),
      ...(numberAfter(args, "--max-policies") !== undefined ? { maxPolicies: numberAfter(args, "--max-policies")! } : {}),
      requirePolicyIdMatch: hasFlag(args, "--require-policy-id-match"),
      dispatchAlerts: hasFlag(args, "--dispatch-alerts"),
      executeDispatch: hasFlag(args, "--execute-dispatch"),
      sinks: alertSinkFile !== undefined
        ? [{ id: "route-drift-file", kind: "file", target: alertSinkFile }]
        : [{ id: "route-drift-console", kind: "console" }]
    },
    policies,
    events,
    force: hasFlag(args, "--force"),
    runStore: workerStore,
    dispatch: {
      // The default console sink prints each executed delivery as one JSON line: on stdout, or on stderr
      // under --json so the command's own JSON stays parseable.
      consoleWriter: (delivery) => {
        const line = `${JSON.stringify(delivery)}\n`;
        if (hasFlag(args, "--json")) process.stderr.write(line);
        else write(io, line);
      }
    }
  }));
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, run);
  }
  output(io, args, {
    store: storePath,
    workerRunStore: workerRunStorePath,
    traceFile,
    workerRun: run,
    summary: summarizeModelRoutePolicyDriftWorkerRun(run),
    ...(out !== undefined ? { out } : {})
  }, [
    `model route drift worker: ${run.status}`,
    `schedule: ${run.scheduleId}`,
    `comparisons: ${run.comparisons.length}`,
    `rollback recommended: ${run.comparisons.filter((comparison) => comparison.rollbackRecommended).length}`,
    `worker store: ${workerRunStorePath}`,
    ...(out !== undefined ? [`written: ${out}`] : [])
  ]);
}

async function modelRoutePolicyDriftWorkerRuns(args: readonly string[], io: ModelCommandIo): Promise<void> {
  const workerRunStorePath = modelRoutePolicyDriftWorkerRunStorePath(args);
  const status = modelRoutePolicyDriftWorkerStatusFromArg(valueAfter(args, "--status"));
  const runs = await withModelRoutePolicyDriftWorkerRunStore(workerRunStorePath, (store) => store.listRuns({
    ...(valueAfter(args, "--schedule-id") !== undefined ? { scheduleId: valueAfter(args, "--schedule-id")! } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(numberAfter(args, "--limit") !== undefined ? { limit: numberAfter(args, "--limit")! } : {})
  }));
  output(io, args, {
    workerRunStore: workerRunStorePath,
    count: runs.length,
    workerRuns: runs,
    summaries: runs.map(summarizeModelRoutePolicyDriftWorkerRun)
  }, [
    `model route drift worker runs: ${runs.length}`,
    ...runs.map((run) => `${run.id} ${run.status} schedule=${run.scheduleId} comparisons=${run.comparisons.length}`)
  ]);
}

function printModelHelp(io: ModelCommandIo): void {
  write(io, `omega model

Commands:
${renderFamilyHelp(MODEL_COMMANDS)}

Model smoke runs one tiny provider generate() call and writes an omega-evidence-proof/v0 receipt containing the smoke-check evidence. Its credential-reference field names the configured reference. By default it binds the call to a one-time challenge phrase; use --no-challenge only for legacy providers. Use --env-file to load neutral provider settings from a local .env file. Model smoke-suite runs one or more env-gated live checks and writes a live-proof-suite aggregate receipt; missing credentials are skipped unless --require-live is set, and --require-live also fails unless at least one required check passed against a live provider (the offline echo check does not count). Use --proof-store or --save-proof to persist the aggregate suite receipt and nested provider receipts into the proof ledger. Model conformance packages provider admission as report, release evidence, proof receipt, and optional proof-ledger record while preserving model_provider_smoke release compatibility. Model kit runs package-authored provider conformance modules through the same admission path and can save the proof receipt into the shared ledger. Model kit loads <kit-module> as a path to a JavaScript module file (./kit.mjs, an absolute path, or a file: URL); a bare package name is resolved from the omega CLI's own installation, not from your project, so pass the module's file path. Model conformance and model kit exit 1 on a warning verdict (for example, a skipped live gate), which is not ready; add --allow-warning-receipt to exit 0 instead.
Model route optimization reads runtime trace evidence and produces a reviewable routing-policy recommendation. It does not mutate provider order or runtime policy by itself.
Route-policy commands record reviewed recommendations as versioned policy artifacts with rollback references and production comparisons. They do not mutate a live router by themselves. Route-policy commands that read policies use the store named by --store (default .omega/model-route-policies.json): if you applied with --store, pass the same --store to get, promote, retire, rollback-rehearse, rollback, compare-production and drift-worker, or the policy is not found.
`);
}

function formatModelRouteOptimizationRecommendation(
  recommendation: ModelRouteOptimizationRecommendation,
  out: string | undefined
): string[] {
  return [
    `model route recommendation: ${recommendation.action}`,
    `router: ${recommendation.routerId}`,
    `routed calls: ${recommendation.routedCalls}`,
    `fallback rate: ${recommendation.fallbackRate.toFixed(3)}`,
    `policy: ${recommendation.recommendedPolicy.id}`,
    `reason: ${recommendation.reason}`,
    ...recommendation.routePriorities.map((item) => `- ${item.providerId}: priority ${item.priority} (${item.reason})`),
    ...(out !== undefined ? [`written: ${out}`] : [])
  ];
}

function printModelRoutePolicyRecord(input: {
  readonly args: readonly string[];
  readonly storePath: string;
  readonly record: ModelRoutePolicyRecord;
  readonly application?: JsonObject;
}, io: ModelCommandIo): void {
  const summary = summarizeModelRoutePolicyRecord(input.record);
  const routerPatch = modelRoutePolicyRecordToRouterPatch(input.record);
  if (hasFlag(input.args, "--json")) {
    write(io, `${JSON.stringify({
      store: input.storePath,
      ...(input.application !== undefined ? { application: input.application } : {}),
      policy: modelRoutePolicyRecordToJson(input.record),
      summary,
      routerPatch
    }, null, 2)}\n`);
    return;
  }
  write(io, `${[
    `model route policy: ${input.record.status}`,
    `id: ${input.record.id}`,
    `policy: ${input.record.policyId} v${input.record.version}`,
    `router: ${input.record.routerId}`,
    `action: ${input.record.action}`,
    `confidence: ${input.record.confidence.toFixed(3)}`,
    ...(input.record.previousVersionId !== undefined ? [`rollback: ${input.record.previousVersionId}`] : []),
    `store: ${input.storePath}`
  ].join("\n")}\n`);
}

async function readTraceEvents(filePath: string): Promise<TraceEvent[]> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  const events = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.events)
      ? parsed.events
      : [];
  return events.filter(isTraceEvent);
}

function modelRouteRecommendationFromJson(value: unknown, source: string): ModelRouteOptimizationRecommendation {
  const raw = isRecord(value) && isRecord(value.recommendation)
    ? value.recommendation
    : isRecord(value) && isRecord(value.result)
      ? value.result
      : value;
  if (!isRecord(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.action !== "string" ||
    typeof raw.routerId !== "string" ||
    typeof raw.confidence !== "number" ||
    !isRecord(raw.recommendedPolicy) ||
    !Array.isArray(raw.routePriorities) ||
    !Array.isArray(raw.providerStats) ||
    !isRecord(raw.evalGate)) {
    throw new Error(`Invalid model route recommendation: ${source}`);
  }
  return raw as unknown as ModelRouteOptimizationRecommendation;
}

async function requireModelRoutePolicyRecord(
  store: FileModelRoutePolicyStore,
  id: string
): Promise<ModelRoutePolicyRecord> {
  const record = await store.get(id);
  if (record === undefined) {
    throw new Error(`Model route policy not found: ${id}`);
  }
  return record;
}

function modelRoutePolicyRollbackRehearsalFromJson(value: unknown, source: string): ModelRoutePolicyRollbackRehearsal {
  const raw = isRecord(value) && isRecord(value.rehearsal)
    ? value.rehearsal
    : value;
  if (!isRecord(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.currentPolicyRecordId !== "string" ||
    typeof raw.policyId !== "string" ||
    typeof raw.routerId !== "string" ||
    typeof raw.generatedAt !== "string" ||
    typeof raw.status !== "string" ||
    typeof raw.restorable !== "boolean" ||
    !Array.isArray(raw.checks) ||
    typeof raw.fingerprint !== "string" ||
    !isRecord(raw.summary)) {
    throw new Error(`Invalid model route policy rollback rehearsal: ${source}`);
  }
  return raw as unknown as ModelRoutePolicyRollbackRehearsal;
}

function isTraceEvent(value: unknown): value is TraceEvent {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.traceId === "string" &&
    typeof value.runId === "string" &&
    typeof value.kind === "string" &&
    typeof value.timestamp === "string" &&
    isRecord(value.data);
}

function output(io: ModelCommandIo, args: readonly string[], json: unknown, lines: readonly string[]): void {
  if (hasFlag(args, "--json")) {
    write(io, `${JSON.stringify(json, null, 2)}\n`);
    return;
  }
  write(io, `${lines.join("\n")}\n`);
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

function numberAfter(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function ownerIdFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--owner-id") ?? valueAfter(args, "--owner");
}

function reviewerIdFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer");
}

function modelRoutePolicyStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ?? valueAfter(args, "--policy-store") ?? ".omega/model-route-policies.json";
}

function modelRoutePolicyDriftWorkerRunStorePath(args: readonly string[]): string {
  return valueAfter(args, "--worker-run-store") ?? ".omega/model-route-drift-worker-runs.json";
}

function modelRoutePolicyStatusFromArg(value: string | undefined): ModelRoutePolicyStatus | undefined {
  if (value === undefined) return undefined;
  if (value === "candidate" || value === "accepted" || value === "promoted" || value === "superseded" || value === "retired") return value;
  throw new Error(`Unsupported model route policy status: ${value}`);
}

function modelRoutePolicyPromotionStatusFromArg(value: string | undefined): ModelRoutePolicyPromotionStatus | undefined {
  const status = modelRoutePolicyStatusFromArg(value);
  if (status === undefined) return undefined;
  if (status === "accepted" || status === "promoted") return status;
  throw new Error(`Model route policy application status must be accepted or promoted: ${status}`);
}

function modelRoutePolicyDriftWorkerStatusFromArg(value: string | undefined): ModelRoutePolicyDriftWorkerRunStatus | undefined {
  if (value === undefined) return undefined;
  if (
    value === "completed" ||
    value === "attention_required" ||
    value === "dispatch_failed" ||
    value === "failed" ||
    value === "skipped"
  ) {
    return value;
  }
  throw new Error(`Unsupported model route drift worker status: ${value}`);
}

function stringField(value: JsonObject, key: string): string | undefined {
  const item = value[key];
  return typeof item === "string" && item.trim().length > 0 ? item.trim() : undefined;
}

function numberField(value: JsonObject, key: string): number | undefined {
  const item = value[key];
  return typeof item === "number" && Number.isFinite(item) ? item : undefined;
}

function booleanField(value: JsonObject, key: string): boolean | undefined {
  const item = value[key];
  return typeof item === "boolean" ? item : undefined;
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function write(io: ModelCommandIo, chunk: string): void {
  (io.stdout ?? process.stdout).write(chunk);
}

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort();
}

function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * `config`, once every check that builds a provider names a kind `modelSmokeProviderFromArgs` builds.
 *
 * The suite loop skips a check whose key is missing before it builds the provider, and records a build failure as a
 * failed check, so an unknown kind there was a skipped check (exit 0) or a failed one (exit 1). It is checked here,
 * before any check runs: whether it came from `--provider`, the first argument or a suite file's check, an unknown kind
 * is the usage error `omega model smoke` gives (exit code 2), and no check runs and nothing is written.
 */
function refusingUnknownSmokeSuiteProviders(
  args: readonly string[],
  config: ModelProviderSmokeSuiteConfig
): ModelProviderSmokeSuiteConfig {
  const known: readonly string[] = MODEL_SMOKE_PROVIDER_KINDS;
  for (const check of config.checks) {
    if (check.kind !== undefined && check.kind !== "model_provider_smoke") continue; // builds no provider: a failed check
    const providerKind = modelSmokeSuiteProviderKind(args, check);
    if (!known.includes(providerKind)) throw modelSmokeUnknownProviderError(providerKind);
  }
  return config;
}

// Defined (and imported) last so the line numbers above, which the docs cite, are unchanged.

/**
 * Refuses, before anything runs or is written, a `--api-key-env` (or a suite check's `apiKeyEnv`) that is not shaped
 * like a variable name: someone who passed the key itself would otherwise see it in credentialRefs, skipReason, the
 * --out and --suite-out receipts and the saved proof receipts. The value is never shown.
 */
function refusingSecretApiKeyEnvs(command: string, values: readonly (string | undefined)[]): void {
  const refused = values.filter((value): value is string => value !== undefined && !isEnvironmentVariableName(value)).length;
  if (refused === 0) return;
  throw new Error(
    `${command}: --api-key-env takes the name of the variable that holds the key.` +
      `${command === "omega model smoke-suite" ? " Each suite-file apiKeyEnv takes a variable name too." : ""} ` +
      `${String(refused)} ${refused === 1 ? "value fails" : "values fail"} the variable-name checks (not shown), so no checks run and nothing is written.`
  );
}

function refusingSecretSuiteApiKeyEnvs(args: readonly string[], config: ModelProviderSmokeSuiteConfig): ModelProviderSmokeSuiteConfig {
  refusingSecretApiKeyEnvs("omega model smoke-suite", [...new Set([valueAfter(args, "--api-key-env"), ...config.checks.map((check) => check.apiKeyEnv)])]);
  return config;
}

import { isEnvironmentVariableName, maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";

// Known issue #80: the --out, --release-evidence-out and --proof-out files of model conformance and model kit, the
// smoke-suite --suite-out file, and the --json output of smoke, smoke-suite, conformance and kit are release evidence
// (omega release create --model-provider-smoke, --live-proof-suite), so they record a sha256 digest of their content.
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withOmegaEvidenceIntegrity } from "@omega/core";
import { requirePermittedModel } from "./model-policy.js";
