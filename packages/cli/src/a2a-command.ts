import { createPublicKey, randomUUID, type KeyObject } from "node:crypto";
import { A2A_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  A2AHttpClient,
  FileA2AAgentCardTrustProviderRotationAlertDispatchStore,
  InMemoryTraceSink,
  a2aAgentCardUrl,
  createA2AAgentCardAuthProfile,
  createA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  createA2AAgentCardTrustProviderRotationHistory,
  createA2AAgentCardTrustProviderRotationSnapshot,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  evaluateA2AAuthPolicy,
  formatA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  formatA2AAgentCardTrustProviderRotationAlertDispatchResult,
  summarizeA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  summarizeA2AAgentCardTrustProviderRotationAlertDispatchResult,
  FileA2ADeliveryLedger,
  verifyA2APushNotificationWithLedger,
  type A2AAgentCardDiscoveryResult,
  type A2AAgentCardFetchResult,
  type A2AAgentCardSignaturePolicyInput,
  type A2AAgentCardSignatureVerificationReport,
  type A2AAgentCardTrustProvider,
  type A2AAgentCardTrustProviderRotationAlertDeliveryCadence,
  type A2AAgentCardTrustProviderRotationAlertSeverity,
  type A2AAgentCardTrustProviderRotationAlertSink,
  type A2AAgentCardTrustProviderRotationHistory,
  type A2AAgentCardTrustProviderRotationPolicy,
  type A2AAgentCardTrustProviderRotationSnapshot,
  type A2AAgentCardTrustedKey,
  type A2AAuthPolicyInput,
  type A2AAuthPolicyReport,
  type A2AClientExchangeResult,
  type A2AClientRequestOptions,
  type A2AExtendedAgentCardMode,
  type A2APushNotificationConfigQueryInput,
  type A2APushNotificationReceiverConfig,
  type A2APushNotificationVerificationReport,
  type A2ASendMessageInput,
  redactSecretsForRendering,
  type ContentPart,
  type JsonObject,
  type JsonValue,
  teeWithDefaultTraceEgress
} from "@omega/core";

/**
 * Every flag whose value this file reads, so that positional parsing (an input text, a <taskId>) skips that value
 * wherever the flag is placed. The CLI test checks the list against every flag the parser reads a value of.
 */
const A2A_VALUE_FLAGS = [
  "--card",
  "--agent-card",
  "--card-file",
  "--agent-card-file",
  "--endpoint",
  "--url",
  "--input",
  "--context-id",
  "--task-id",
  "--id",
  "--rpc-id",
  "--trace-id",
  "--run-id",
  "--trace-out",
  "--header",
  "--request-header",
  "--card-header",
  "--metadata-json",
  "--message-file",
  "--history-length",
  "--config-id",
  "--push-config-id",
  "--config-json",
  "--push-config-json",
  "--payload",
  "--payload-file",
  "--callback-url",
  "--webhook-url",
  "--token",
  "--delivery-id",
  "--auth-scheme",
  "--auth-credentials",
  "--binding",
  "--mode",
  "--tenant",
  "--path",
  "--params-json",
  "--auth-policy",
  "--operation",
  "--signature-policy",
  "--signature-key",
  "--signature-secret",
  "--signature-alg",
  "--signature-key-alg",
  "--allowed-signature-alg",
  "--allowed-signature-jku-origin",
  "--out",
  "--base-url",
  "--signature-rotation-history",
  "--generated-at",
  "--max-deliveries",
  "--signature-rotation-alert-release-id",
  "--release-id",
  "--signature-rotation-alert-agent-id",
  "--agent-id",
  "--signature-rotation-alert-environment",
  "--environment",
  "--dispatched-at",
  "--signature-rotation-alert-plan",
  "--seen-delivery-id",
  "--delivery-ledger",
  "--signature-trust-kid",
  "--signature-trust-alg",
  "--signature-jwks-url",
  "--signature-trust-provider",
  "--signature-jwks-file",
  "--signature-min-active-keys",
  "--signature-min-trust-providers",
  "--signature-renewal-window-ms",
  "--signature-rotation-alert-outbox",
  "--signature-rotation-alert-webhook",
  "--signature-rotation-alert-sink",
  "--signature-rotation-alert-code",
  "--signature-rotation-alert-min-severity",
  "--min-severity",
  "--signature-rotation-alert-cadence",
  "--cadence",
  "--signature-rotation-alert-dispatch-store",
  "--alert-dispatch-store",
  "--a2a-push-receiver-file",
  "--a2a-push-receiver-json",
  "--a2a-push-task-id",
  "--a2a-push-task",
  "--a2a-push-token",
  "--a2a-push-token-env",
  "--a2a-push-auth-scheme",
  "--a2a-push-auth-credentials",
  "--a2a-push-auth-credentials-env",
  "--a2a-push-config-id",
  "--a2a-push-context-id"
] as const;

export async function a2aCommand(args: string[]): Promise<number> {
  const refused = a2aValuesGivenTwice(args);
  if (refused !== undefined) return refused;
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printA2aHelp();
    return 0;
  }
  if (command === "card-url") {
    const baseUrl = commandArgs[0] ?? valueAfter(commandArgs, "--base-url");
    if (baseUrl === undefined) throw new Error("Usage: omega a2a card-url <https://agent.example>");
    process.stdout.write(`${a2aAgentCardUrl(baseUrl)}\n`);
    return 0;
  }
  if (command === "send") {
    return a2aSend(commandArgs);
  }
  if (command === "extended-card" || command === "authenticated-card") {
    return a2aExtendedCard(commandArgs);
  }
  if (command === "auth-profile" || command === "security") {
    return a2aAuthProfile(commandArgs);
  }
  if (command === "verify-card" || command === "signature") {
    return a2aVerifyCard(commandArgs);
  }
  if (command === "task" || command === "tasks") {
    return a2aTask(commandArgs);
  }
  if (command === "push" || command === "push-notifications") {
    return a2aPush(commandArgs);
  }
  throw new Error(`Unknown a2a command: ${command}`);
}

async function a2aSend(args: string[]): Promise<number> {
  const connection = await a2aConnectionFromArgs(args, "omega a2a send --card <agent-card-url> --input \"...\" [--stream] [--json]");
  const input = await a2aInputFromArgs(args);
  const metadata = jsonObjectArg(args, "--metadata-json");
  const message = await a2aMessageFromArgs(args);
  const contextId = valueAfter(args, "--context-id");
  const taskId = valueAfter(args, "--task-id");
  const request: A2ASendMessageInput = {
    ...(message !== undefined ? { message } : { content: input }),
    ...(contextId !== undefined ? { contextId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
  const result = hasFlag(args, "--stream")
    ? await connection.client.streamMessage(request, connection.options)
    : await connection.client.sendMessage(request, connection.options);
  await outputA2aExchange(args, hasFlag(args, "--stream") ? "stream" : "send", result, connection.trace);
  return 0;
}

async function a2aExtendedCard(args: string[]): Promise<number> {
  const connection = await a2aConnectionFromArgs(
    args,
    "omega a2a extended-card --card <agent-card-url> [--binding json-rpc|legacy-json-rpc|http|legacy-http] [--json]",
    { checksReturnedCard: true }
  );
  const params = jsonObjectArg(args, "--params-json");
  const result = await connection.client.fetchExtendedAgentCard({
    mode: a2aExtendedCardModeFromArgs(args),
    ...(valueAfter(args, "--tenant") !== undefined ? { tenant: valueAfter(args, "--tenant")! } : {}),
    ...(valueAfter(args, "--path") !== undefined ? { path: valueAfter(args, "--path")! } : {}),
    ...(params !== undefined ? { params } : {}),
    replaceCachedCard: !hasFlag(args, "--no-replace-cache")
  }, connection.options);
  await outputA2aCardFetch(args, result);
  return 0;
}

async function a2aAuthProfile(args: string[]): Promise<number> {
  const connection = await a2aConnectionFromArgs(
    args,
    "omega a2a auth-profile --card <agent-card-url> [--header Authorization=\"Bearer ...\"] [--json]"
  );
  const { card, endpoint } = await connection.client.fetchAgentCard(connection.options);
  const headers = a2aMergedCredentialHeaders(args);
  const policy = a2aAuthPolicyFromArgs(args, "inspect");
  const report = evaluateA2AAuthPolicy(card, {
    ...(headers !== undefined ? { headers } : {}),
    operation: valueAfter(args, "--operation") ?? "message/send",
    ...(policy !== undefined ? { policy } : {}),
    requireAuthentication: hasFlag(args, "--require-auth")
  });
  if (hasFlag(args, "--json")) {
    writeJson({
      mode: "auth-profile",
      endpoint,
      profile: createA2AAgentCardAuthProfile(card),
      report
    });
    return report.ok ? 0 : 1;
  }
  printA2aAuthProfileReport(report);
  return report.ok ? 0 : 1;
}

async function a2aVerifyCard(args: string[]): Promise<number> {
  const connection = await a2aConnectionFromArgs(
    args,
    "omega a2a verify-card --card <agent-card-url> --signature-key <kid=public.pem> [--json]"
  );
  const signaturePolicy = await a2aSignaturePolicyFromArgs(args, "inspect", true);
  const result = await connection.client.fetchAgentCard({
    ...connection.options,
    ...(signaturePolicy !== undefined ? { signaturePolicy } : {})
  });
  const report = result.signature;
  const rotationHistoryPath = valueAfter(args, "--signature-rotation-history");
  const rotationAlertRequested = a2aSignatureRotationAlertPlanRequested(args);
  const rotationHistory = report !== undefined && (rotationHistoryPath !== undefined || rotationAlertRequested)
    ? await a2aSignatureRotationHistoryFromReport(rotationHistoryPath, result, report)
    : undefined;
  const rotationAlertPlan = rotationHistory !== undefined && a2aSignatureRotationAlertPlanRequested(args)
    ? createA2AAgentCardTrustProviderRotationAlertDeliveryPlan(rotationHistory, {
      generatedAt: valueAfter(args, "--generated-at"),
      cadence: a2aSignatureRotationAlertCadenceFromArgs(args),
      minSeverity: a2aSignatureRotationAlertSeverityFromArgs(args),
      maxDeliveries: optionalInt(args, "--max-deliveries"),
      releaseId: valueAfter(args, "--signature-rotation-alert-release-id") ?? valueAfter(args, "--release-id"),
      agentId: valueAfter(args, "--signature-rotation-alert-agent-id") ?? valueAfter(args, "--agent-id"),
      environment: valueAfter(args, "--signature-rotation-alert-environment") ?? valueAfter(args, "--environment"),
      sinks: a2aSignatureRotationAlertSinksFromArgs(args)
    })
    : undefined;
  const rotationAlertDispatch = rotationAlertPlan !== undefined && (
    hasFlag(args, "--signature-rotation-alert-dispatch") ||
    hasFlag(args, "--signature-rotation-alert-send")
  )
    ? await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(rotationAlertPlan, {
      dispatchedAt: valueAfter(args, "--dispatched-at") ?? valueAfter(args, "--generated-at"),
      dryRun: !hasFlag(args, "--signature-rotation-alert-execute") && !hasFlag(args, "--execute"),
      maxDeliveries: optionalInt(args, "--max-deliveries"),
      store: new FileA2AAgentCardTrustProviderRotationAlertDispatchStore(a2aSignatureRotationAlertDispatchStorePathFromArgs(args))
    })
    : undefined;
  const rotationAlertPlanOut = valueAfter(args, "--signature-rotation-alert-plan");
  if (rotationAlertPlan !== undefined && rotationAlertPlanOut !== undefined) {
    await writeJsonFile(rotationAlertPlanOut, rotationAlertPlan);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      mode: "verify-card",
      endpoint: result.endpoint,
      card: result.card,
      signature: report,
      ...(rotationHistory !== undefined ? { rotationHistory } : {}),
      ...(rotationAlertPlan !== undefined ? {
        rotationAlertPlan,
        rotationAlertSummary: summarizeA2AAgentCardTrustProviderRotationAlertDeliveryPlan(rotationAlertPlan)
      } : {}),
      ...(rotationAlertDispatch !== undefined ? {
        rotationAlertDispatch,
        rotationAlertDispatchSummary: summarizeA2AAgentCardTrustProviderRotationAlertDispatchResult(rotationAlertDispatch)
      } : {})
    });
    return report?.ok === true && !a2aSignatureRotationAlertDispatchFailed(rotationAlertDispatch) ? 0 : 1;
  }
  if (report === undefined) {
    process.stdout.write("A2A Agent Card signature: not checked\n");
    return 1;
  }
  printA2aSignatureReport(report);
  if (rotationHistory !== undefined) {
    printA2aSignatureRotationHistory(rotationHistory, rotationHistoryPath);
  }
  if (rotationAlertPlan !== undefined) {
    process.stdout.write(formatA2AAgentCardTrustProviderRotationAlertDeliveryPlan(rotationAlertPlan) + "\n");
    if (rotationAlertPlanOut !== undefined) {
      process.stdout.write(`Alert plan out: ${rotationAlertPlanOut}\n`);
    }
  }
  if (rotationAlertDispatch !== undefined) {
    process.stdout.write(formatA2AAgentCardTrustProviderRotationAlertDispatchResult(rotationAlertDispatch) + "\n");
    process.stdout.write(`Alert dispatch store: ${a2aSignatureRotationAlertDispatchStorePathFromArgs(args)}\n`);
  }
  return report.ok && !a2aSignatureRotationAlertDispatchFailed(rotationAlertDispatch) ? 0 : 1;
}

async function a2aTask(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printA2aTaskHelp();
    return 0;
  }
  const taskId = a2aTaskIdFromArgs(commandArgs);
  const connection = await a2aConnectionFromArgs(commandArgs, `omega a2a task ${command} <taskId> --card <agent-card-url> [--json]`);
  const metadata = jsonObjectArg(commandArgs, "--metadata-json");
  const historyLength = optionalInt(commandArgs, "--history-length");
  const input = {
    taskId,
    ...(historyLength !== undefined ? { historyLength } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
  if (command === "get") {
    const result = await connection.client.getTask(input, connection.options);
    await outputA2aExchange(commandArgs, "task.get", result, connection.trace);
    return 0;
  }
  if (command === "cancel") {
    const result = await connection.client.cancelTask(input, connection.options);
    await outputA2aExchange(commandArgs, "task.cancel", result, connection.trace);
    return 0;
  }
  if (command === "resubscribe") {
    const result = await connection.client.resubscribeTask(input, connection.options);
    await outputA2aExchange(commandArgs, "task.resubscribe", result, connection.trace);
    return 0;
  }
  throw new Error(`Unknown a2a task command: ${command}`);
}

async function a2aPush(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printA2aPushHelp();
    return 0;
  }
  if (command === "verify-payload" || command === "receive" || command === "verify") {
    return a2aPushVerifyPayload(commandArgs);
  }
  const taskId = a2aTaskIdFromArgs(commandArgs);
  const connection = await a2aConnectionFromArgs(commandArgs, `omega a2a push ${command} <taskId> --card <agent-card-url> [--json]`);
  const metadata = jsonObjectArg(commandArgs, "--metadata-json");
  const pushNotificationConfigId = a2aAliasedFlag(commandArgs, "--config-id", "--push-config-id", `push ${command}`)?.value;
  const query: A2APushNotificationConfigQueryInput = {
    taskId,
    ...(pushNotificationConfigId !== undefined ? { pushNotificationConfigId } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
  if (command === "set") {
    const result = await connection.client.setPushNotificationConfig({
      taskId,
      pushNotificationConfig: a2aPushConfigFromArgs(commandArgs)
    }, connection.options);
    await outputA2aExchange(commandArgs, "push.set", result, connection.trace);
    return 0;
  }
  if (command === "get") {
    const result = await connection.client.getPushNotificationConfig(query, connection.options);
    await outputA2aExchange(commandArgs, "push.get", result, connection.trace);
    return 0;
  }
  if (command === "list") {
    const result = await connection.client.listPushNotificationConfigs(query, connection.options);
    await outputA2aExchange(commandArgs, "push.list", result, connection.trace);
    return 0;
  }
  if (command === "delete") {
    if (pushNotificationConfigId === undefined) {
      throw new Error("Usage: omega a2a push delete <taskId> --config-id <id> --card <agent-card-url>");
    }
    const result = await connection.client.deletePushNotificationConfig(query, connection.options);
    await outputA2aExchange(commandArgs, "push.delete", result, connection.trace);
    return 0;
  }
  throw new Error(`Unknown a2a push command: ${command}`);
}

async function a2aPushVerifyPayload(args: string[]): Promise<number> {
  // Credentials without a scheme would check nothing: refuse them before anything is read or checked.
  if (valueAfter(args, "--auth-credentials") !== undefined && valueAfter(args, "--auth-scheme") === undefined) {
    throw new Error("A2A push --auth-credentials requires --auth-scheme.");
  }
  const payload = await a2aPushPayloadFromArgs(args);
  const report = await verifyA2APushNotificationWithLedger({
    payload,
    headers: {
      ...(headersFromArgs(args) ?? {}),
      ...(valueAfter(args, "--delivery-id") !== undefined ? { "x-a2a-delivery-id": valueAfter(args, "--delivery-id")! } : {})
    },
    configs: [a2aPushReceiverConfigFromArgs(args)],
    ...(valuesAfter(args, "--seen-delivery-id").length > 0 ? { seenDeliveryIds: valuesAfter(args, "--seen-delivery-id") } : {}),
    requireAuthentication: a2aPushVerifyRequiresAuthentication(args),
    ...(valueAfter(args, "--trace-id") !== undefined ? { traceId: valueAfter(args, "--trace-id")! } : {}),
    metadata: { source: "omega-cli" },
    deliveryLedger: new FileA2ADeliveryLedger(valueAfter(args, "--delivery-ledger") ?? ".omega/a2a-delivery-ledger.json")
  });
  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut !== undefined && report.interactionTrace !== undefined) {
    await writeRedactedJsonFile(traceOut, report.interactionTrace);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      mode: "push.verify-payload",
      report,
      ...(traceOut !== undefined ? { traceOut } : {})
    });
  } else {
    printA2aPushVerificationReport(report, traceOut);
  }
  return report.ok ? 0 : report.acknowledged ? 0 : 1;
}

async function a2aConnectionFromArgs(
  args: string[],
  usage: string,
  connection: { readonly checksReturnedCard?: boolean } = {}
): Promise<{ readonly client: A2AHttpClient; readonly trace: InMemoryTraceSink; readonly options: A2AClientRequestOptions }> {
  const cardFile = valueAfter(args, "--card-file") ?? valueAfter(args, "--agent-card-file");
  const card = cardFile !== undefined ? await readA2aCardFile(cardFile) : undefined;
  const agentCardUrl = valueAfter(args, "--card") ?? valueAfter(args, "--agent-card");
  const endpointUrl = valueAfter(args, "--endpoint") ?? valueAfter(args, "--url");
  if (card === undefined && agentCardUrl === undefined && endpointUrl === undefined) {
    throw new Error(`Usage: ${usage}`);
  }
  const signaturePolicy = await a2aSignaturePolicyFromArgs(args);
  // A signature flag checks the Agent Card, and --endpoint alone names none: a usage error that names the flags and asks for
  // the card. extended-card is not refused: it checks the extended card the agent returns, and given a key or key set the
  // client first checks the card at the endpoint's well-known URL.
  const signatureMode = typeof signaturePolicy === "string" ? signaturePolicy : signaturePolicy?.mode;
  if (signaturePolicy !== undefined && signatureMode !== "off" && card === undefined && agentCardUrl === undefined && connection.checksReturnedCard !== true) {
    const flags = [...new Set(args.filter((arg) => arg.startsWith("--") && arg.includes("signature")))];
    const them = flags.length === 1 ? "it" : "them";
    throw new Error(`${flags.join(", ")} ${flags.length === 1 ? "checks" : "check"} the Agent Card's signature, and --endpoint without --card or --card-file names no card to check. Give --card <agent-card-url> (omega a2a card-url <endpoint> prints the endpoint's well-known one) or --card-file <file>, or drop ${them}.`);
  }
  const trace = new InMemoryTraceSink();
  // --header and --request-header are for the agent's endpoint: the card fetch gets them only when
  // --endpoint is on the card's origin. --card-header goes with the card fetch only.
  const clientHeaders = headersFromArgs(args);
  const requestHeaders = headersFromArgs(args, "--request-header");
  const cardHeaders = headersFromArgs(args, "--card-header");
  const rpcId = valueAfter(args, "--rpc-id");
  const traceId = valueAfter(args, "--trace-id");
  const authPolicy = a2aAuthPolicyFromArgs(args);
  return {
    // The caller reads `.events` off this one for its own report, so it stays the concrete
    // in-memory sink. The egress rides on the CLIENT's sink below, which is the one the A2A
    // transport actually records through.
    trace,
    client: new A2AHttpClient({
      ...(agentCardUrl !== undefined ? { agentCardUrl } : {}),
      ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      ...(card !== undefined ? { agentCard: card } : {}),
      ...(clientHeaders !== undefined ? { headers: clientHeaders } : {}),
      ...(cardHeaders !== undefined ? { agentCardHeaders: cardHeaders } : {}),
      trace: teeWithDefaultTraceEgress(trace),
      metadata: { source: "omega-cli" }
    }),
    options: {
      ...(rpcId !== undefined ? { rpcId } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
      runId: valueAfter(args, "--run-id") ?? "omega_cli_a2a",
      ...(requestHeaders !== undefined ? { headers: requestHeaders } : {}),
      ...(authPolicy !== undefined ? { authPolicy } : {}),
      ...(signaturePolicy !== undefined ? { signaturePolicy } : {})
    }
  };
}

async function outputA2aExchange(
  args: string[],
  mode: string,
  result: A2AClientExchangeResult,
  trace: InMemoryTraceSink
): Promise<void> {
  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut !== undefined) {
    await writeRedactedJsonFile(traceOut, trace.events);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      mode,
      endpoint: result.endpoint,
      request: result.request,
      responses: result.responses,
      interactionTrace: result.interactionTrace,
      traceEvents: trace.events.length,
      ...(result.authPolicy !== undefined ? { authPolicy: result.authPolicy } : {}),
      ...(result.agentCardSignature !== undefined ? { agentCardSignature: result.agentCardSignature } : {}),
      ...(traceOut !== undefined ? { traceOut } : {})
    });
    return;
  }
  printA2aSendResult(result.interactionTrace, trace.events.length, traceOut, result.agentCardSignature);
}

async function outputA2aCardFetch(args: string[], result: A2AAgentCardFetchResult): Promise<void> {
  const outputPath = valueAfter(args, "--out");
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, result.card);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      mode: "extended-card",
      binding: result.mode,
      url: result.url,
      card: result.card,
      endpoint: result.endpoint,
      ...(result.request !== undefined ? { request: result.request } : {}),
      ...(result.response !== undefined ? { response: result.response } : {}),
      replacedCachedCard: result.replacedCachedCard,
      ...(result.authPolicy !== undefined ? { authPolicy: result.authPolicy } : {}),
      ...(result.signature !== undefined ? { signature: result.signature } : {}),
      ...(result.agentCardSignature !== undefined ? { agentCardSignature: result.agentCardSignature } : {}),
      ...(outputPath !== undefined ? { out: outputPath } : {})
    });
    return;
  }
  printA2aCardFetchResult(result, outputPath);
}

async function a2aInputFromArgs(args: string[]): Promise<string> {
  if (hasFlag(args, "--stdin")) {
    return readStdin();
  }
  const input = valueAfter(args, "--input") ?? firstPositionalArg(args, A2A_VALUE_FLAGS);
  if (input !== undefined) {
    return input;
  }
  if (valueAfter(args, "--message-file") !== undefined) {
    return "";
  }
  throw new Error("A2A send requires --input, --stdin, a positional input, or --message-file.");
}

function a2aTaskIdFromArgs(args: string[]): string {
  const taskId = valueAfter(args, "--task-id") ?? valueAfter(args, "--id") ?? firstPositionalArg(args, A2A_VALUE_FLAGS);
  if (taskId === undefined) {
    throw new Error("A2A task operation requires <taskId> or --task-id <id>.");
  }
  return taskId;
}

function a2aExtendedCardModeFromArgs(args: string[]): A2AExtendedAgentCardMode {
  if (hasFlag(args, "--http")) {
    return "http";
  }
  if (hasFlag(args, "--legacy-http")) {
    return "legacy-http";
  }
  if (hasFlag(args, "--legacy")) {
    return "legacy-json-rpc";
  }
  const mode = valueAfter(args, "--binding") ?? valueAfter(args, "--mode") ?? "json-rpc";
  if (mode === "json-rpc" || mode === "legacy-json-rpc" || mode === "http" || mode === "legacy-http") {
    return mode;
  }
  throw new Error(`Unknown A2A extended-card binding: ${mode}`);
}

function a2aAuthPolicyFromArgs(args: string[], defaultMode?: "off" | "inspect" | "enforce"): A2AAuthPolicyInput | undefined {
  const rawMode = valueAfter(args, "--auth-policy");
  const mode = rawMode
    ?? (hasFlag(args, "--enforce-auth") ? "enforce" : undefined)
    ?? (hasFlag(args, "--inspect-auth") ? "inspect" : undefined)
    ?? (hasFlag(args, "--require-auth") ? "enforce" : undefined)
    ?? defaultMode;
  if (mode === undefined) {
    return undefined;
  }
  if (mode !== "off" && mode !== "inspect" && mode !== "enforce") {
    throw new Error(`Unknown A2A auth policy: ${mode}`);
  }
  return {
    mode,
    requireAuthentication: hasFlag(args, "--require-auth")
  };
}

async function a2aSignaturePolicyFromArgs(
  args: string[],
  defaultMode?: "off" | "inspect" | "enforce",
  defaultRequireSignature = false
): Promise<A2AAgentCardSignaturePolicyInput | undefined> {
  assertA2aSignatureFlagsTakeEffect(args);
  const rawMode = valueAfter(args, "--signature-policy");
  const keyStore = await a2aSignatureKeyStoreFromArgs(args);
  const trustProviders = await a2aSignatureTrustProvidersFromArgs(args);
  const trustProviderRotationPolicy = a2aSignatureTrustProviderRotationPolicyFromArgs(args);
  const allowedAlgorithms = valuesAfter(args, "--allowed-signature-alg");
  // With --allow-signature-jku, a signature's jku is fetched only on these origins or a --signature-jwks-url origin.
  const allowedJkuOrigins = valuesAfter(args, "--allowed-signature-jku-origin");
  const allowJku = hasFlag(args, "--allow-signature-jku");
  // A key or key set you give says the card must verify: a command that calls the agent defaults to enforce, so a card
  // that fails is refused before anything is sent. verify-card passes its own default (inspect: report, exit 1).
  const trustGiven = keyStore.length > 0 || trustProviders.length > 0 || (allowJku && allowedJkuOrigins.length > 0);
  const mode = rawMode
    ?? (hasFlag(args, "--verify-signature") ? "enforce" : undefined)
    ?? (hasFlag(args, "--inspect-signature") ? "inspect" : undefined)
    ?? (hasFlag(args, "--require-signature") ? "enforce" : undefined)
    ?? defaultMode
    ?? (trustGiven ? "enforce" : undefined);
  if (mode === undefined && keyStore.length === 0 && trustProviders.length === 0 && trustProviderRotationPolicy === undefined && allowedAlgorithms.length === 0 && !allowJku && allowedJkuOrigins.length === 0 && !defaultRequireSignature) {
    return undefined;
  }
  const resolvedMode = mode ?? "inspect";
  if (resolvedMode !== "off" && resolvedMode !== "inspect" && resolvedMode !== "enforce") {
    throw new Error(`Unknown A2A signature policy: ${resolvedMode}`);
  }
  return {
    mode: resolvedMode,
    requireSignature: defaultRequireSignature || hasFlag(args, "--require-signature") || resolvedMode === "enforce",
    ...(keyStore.length > 0 ? { keyStore } : {}),
    ...(trustProviders.length > 0 ? { trustProviders } : {}),
    ...(trustProviderRotationPolicy !== undefined ? { trustProviderRotationPolicy } : {}),
    ...(allowJku ? { allowSignatureJku: true } : {}),
    ...(allowedJkuOrigins.length > 0 ? { allowedSignatureJkuOrigins: allowedJkuOrigins } : {}),
    ...(allowedAlgorithms.length > 0 ? { allowedAlgorithms } : {})
  };
}

/**
 * A signature flag that would do nothing where it is given is a usage error that names it; each used to be accepted and
 * ignored. --signature-trust-kid and --signature-trust-alg narrow only the --signature-jwks-url, --signature-trust-provider
 * and --signature-jwks-file key sets (never a key set fetched for a jku). --allowed-signature-jku-origin lists where
 * --allow-signature-jku may fetch, and --allow-signature-jku fetches only on such an origin or a key-set URL's origin.
 */
function assertA2aSignatureFlagsTakeEffect(args: string[]): void {
  const given = (flag: string) => valuesAfter(args, flag).length > 0;
  const narrowing = ["--signature-trust-kid", "--signature-trust-alg"].filter((flag) => hasFlag(args, flag));
  if (narrowing.length > 0 && !["--signature-jwks-url", "--signature-trust-provider", "--signature-jwks-file"].some(given)) {
    const one = narrowing.length === 1;
    throw new Error(`${narrowing.join(" and ")} ${one ? "narrows" : "narrow"} only the key sets of --signature-jwks-url, --signature-trust-provider and --signature-jwks-file, and none is given, so ${one ? "it" : "they"} would narrow nothing (a key set fetched for a signature's jku is never narrowed). Give one of those key sets, or drop ${one ? "it" : "them"}.`);
  }
  const allowJku = hasFlag(args, "--allow-signature-jku");
  if (hasFlag(args, "--allowed-signature-jku-origin") && !allowJku) {
    throw new Error("--allowed-signature-jku-origin lists the origins --allow-signature-jku may fetch a signature's jku from, and --allow-signature-jku is not given, so it would allow nothing. Add --allow-signature-jku, or drop it.");
  }
  if (allowJku && !["--allowed-signature-jku-origin", "--signature-jwks-url", "--signature-trust-provider"].some(given)) {
    throw new Error("--allow-signature-jku fetches a signature's jku only on an --allowed-signature-jku-origin or the origin of a --signature-jwks-url (or --signature-trust-provider), and none is given, so it would fetch nothing. Add --allowed-signature-jku-origin <origin>, or drop it.");
  }
}

async function a2aSignatureKeyStoreFromArgs(args: string[]): Promise<A2AAgentCardTrustedKey[]> {
  // --signature-key-alg kid=ALG pins one of these keys; --signature-alg pins each one without a pin of its own. Neither pins a key-set key.
  const pins = a2aSignatureKeyPinsFromArgs(args);
  const pin = (kid: string): { alg?: string } => {
    const alg = pins.get(kid) ?? valueAfter(args, "--signature-alg");
    return alg !== undefined ? { alg } : {};
  };
  // --signature-alg on a key it can never pin is a usage error that names the key: a secret verifies HS256 only, and a public key never does.
  const sharedAlg = valueAfter(args, "--signature-alg");
  const keys: A2AAgentCardTrustedKey[] = [];
  for (const spec of valuesAfter(args, "--signature-key")) {
    const { kid, value } = splitKeySpec(spec, "--signature-key");
    if (sharedAlg === "HS256" && !pins.has(kid)) {
      throw new Error(`--signature-alg HS256 pins --signature-key ${kid}, a public key, which never verifies HS256. Give that key its own --signature-key-alg ${kid}=<RS256|PS256|ES256>, or drop --signature-alg.`);
    }
    const key = await readFile(value, "utf8");
    const family = sharedAlg !== undefined && !pins.has(kid) ? a2aPublicKeyFamily(key) : undefined;
    if (family !== undefined && !family.algorithms.includes(sharedAlg!)) {
      throw new Error(`--signature-alg ${sharedAlg} pins --signature-key ${kid}, ${family.name}, which verifies ${family.algorithms.join(" and ")} only. Give that key its own --signature-key-alg ${kid}=<${family.algorithms.join("|")}>, or drop --signature-alg.`);
    }
    keys.push({ kid, key, kind: "public_key", ...pin(kid) });
  }
  for (const spec of valuesAfter(args, "--signature-secret")) {
    const { kid, value } = splitKeySpec(spec, "--signature-secret");
    if (sharedAlg !== undefined && sharedAlg !== "HS256" && !pins.has(kid)) {
      throw new Error(`--signature-alg ${sharedAlg} pins --signature-secret ${kid}, a shared secret, which verifies HS256 only. Give that secret its own --signature-key-alg ${kid}=HS256, or drop --signature-alg.`);
    }
    // A secret is its UTF-8 bytes, as in trustedKeys.
    keys.push({ kid, key: value, kind: "secret", ...pin(kid) });
  }
  const unknown = [...pins.keys()].filter((kid) => !keys.some((key) => key.kid === kid));
  if (unknown.length > 0) {
    throw new Error(`--signature-key-alg names ${unknown.join(", ")}, which no --signature-key or --signature-secret configures.`);
  }
  return keys;
}

/**
 * The algorithms a --signature-key verifies, by its type: RS256 and PS256 for an RSA key, PS256 for RSA-PSS, ES256 for
 * P-256 (the families of packages/core/src/a2a-signature-keys.ts). Any other key, or text that is no readable public key,
 * gives none here: the client refuses it as a key that verifies nothing, naming it.
 */
function a2aPublicKeyFamily(material: string): { readonly name: string; readonly algorithms: readonly string[] } | undefined {
  let key: KeyObject;
  try {
    key = createPublicKey(material);
  } catch {
    return undefined;
  }
  if (key.asymmetricKeyType === "rsa") return { name: "an RSA public key", algorithms: ["RS256", "PS256"] };
  if (key.asymmetricKeyType === "rsa-pss") return { name: "an RSA-PSS public key", algorithms: ["PS256"] };
  if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") return { name: "a P-256 public key", algorithms: ["ES256"] };
  return undefined;
}

function a2aSignatureKeyPinsFromArgs(args: string[]): Map<string, string> {
  const pins = new Map<string, string>();
  for (const spec of valuesAfter(args, "--signature-key-alg")) {
    const { kid, value } = splitKeySpec(spec, "--signature-key-alg");
    if (pins.has(kid) && pins.get(kid) !== value) {
      throw new Error(`--signature-key-alg pins ${kid} to both ${pins.get(kid)} and ${value}.`);
    }
    pins.set(kid, value);
  }
  return pins;
}

async function a2aSignatureTrustProvidersFromArgs(args: string[]): Promise<A2AAgentCardTrustProvider[]> {
  const providers: A2AAgentCardTrustProvider[] = [];
  const allowedKids = valuesAfter(args, "--signature-trust-kid");
  const allowedAlgorithms = valuesAfter(args, "--signature-trust-alg");
  for (const spec of valuesAfter(args, "--signature-jwks-url")) {
    const parsed = splitOptionalKeySpec(spec, "--signature-jwks-url");
    providers.push({
      id: parsed.id ?? parsed.value,
      url: parsed.value,
      ...(allowedKids.length > 0 ? { allowedKids } : {}),
      ...(allowedAlgorithms.length > 0 ? { allowedAlgorithms } : {})
    });
  }
  for (const spec of valuesAfter(args, "--signature-trust-provider")) {
    const parsed = splitOptionalKeySpec(spec, "--signature-trust-provider");
    providers.push({
      id: parsed.id ?? parsed.value,
      url: parsed.value,
      ...(allowedKids.length > 0 ? { allowedKids } : {}),
      ...(allowedAlgorithms.length > 0 ? { allowedAlgorithms } : {})
    });
  }
  for (const spec of valuesAfter(args, "--signature-jwks-file")) {
    const parsed = splitOptionalKeySpec(spec, "--signature-jwks-file");
    providers.push({
      id: parsed.id ?? parsed.value,
      jwks: await readJsonFile(parsed.value) as JsonObject,
      ...(allowedKids.length > 0 ? { allowedKids } : {}),
      ...(allowedAlgorithms.length > 0 ? { allowedAlgorithms } : {})
    });
  }
  return providers;
}

async function a2aSignatureRotationHistoryFromReport(
  outputPath: string | undefined,
  result: A2AAgentCardDiscoveryResult,
  report: A2AAgentCardSignatureVerificationReport
): Promise<A2AAgentCardTrustProviderRotationHistory> {
  let previousSnapshots: A2AAgentCardTrustProviderRotationSnapshot[] = [];
  if (outputPath !== undefined) {
    try {
      previousSnapshots = a2aSignatureRotationSnapshotsFromValue(await readJsonFile(outputPath));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
  }
  const snapshot = createA2AAgentCardTrustProviderRotationSnapshot({
    report,
    peerId: result.endpoint.agentId ?? result.endpoint.id,
    metadata: {
      endpointId: result.endpoint.id,
      ...(result.endpoint.name !== undefined ? { endpointName: result.endpoint.name } : {})
    }
  });
  const history = createA2AAgentCardTrustProviderRotationHistory([
    ...previousSnapshots,
    snapshot
  ]);
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, history);
  }
  return history;
}

function a2aSignatureRotationSnapshotsFromValue(value: unknown): A2AAgentCardTrustProviderRotationSnapshot[] {
  const rawSnapshots = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.snapshots)
      ? value.snapshots
      : [];
  return rawSnapshots
    .map(a2aSignatureRotationSnapshotFromValue)
    .filter((snapshot): snapshot is A2AAgentCardTrustProviderRotationSnapshot => snapshot !== undefined);
}

function a2aSignatureRotationSnapshotFromValue(value: unknown): A2AAgentCardTrustProviderRotationSnapshot | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = stringField(value, "id");
  const observedAt = stringField(value, "observedAt");
  const ok = booleanField(value, "ok");
  const providerCount = numberField(value, "providerCount");
  const keyCount = numberField(value, "keyCount");
  const activeKeyCount = numberField(value, "activeKeyCount");
  const expiringKeyCount = numberField(value, "expiringKeyCount");
  if (id === undefined || observedAt === undefined || ok === undefined || providerCount === undefined || keyCount === undefined || activeKeyCount === undefined || expiringKeyCount === undefined) {
    return undefined;
  }
  return {
    id,
    observedAt,
    ok,
    ...(stringField(value, "peerId") !== undefined ? { peerId: stringField(value, "peerId")! } : {}),
    ...(stringField(value, "cardUrl") !== undefined ? { cardUrl: stringField(value, "cardUrl")! } : {}),
    ...(stringField(value, "verifiedKid") !== undefined ? { verifiedKid: stringField(value, "verifiedKid")! } : {}),
    ...(stringField(value, "verifiedAlg") !== undefined ? { verifiedAlg: stringField(value, "verifiedAlg")! } : {}),
    providerCount,
    keyCount,
    activeKeyCount,
    expiringKeyCount,
    issueCodes: stringArrayField(value, "issueCodes"),
    ...(isRecord(value.metadata) ? { metadata: value.metadata } : {})
  };
}

function a2aSignatureTrustProviderRotationPolicyFromArgs(args: string[]): A2AAgentCardTrustProviderRotationPolicy | undefined {
  const minActiveKeys = optionalInt(args, "--signature-min-active-keys");
  const minProviderCount = optionalInt(args, "--signature-min-trust-providers");
  const renewalWindowMs = optionalInt(args, "--signature-renewal-window-ms");
  const requireAlgorithmPins = hasFlag(args, "--signature-require-alg-pins");
  if (minActiveKeys === undefined && minProviderCount === undefined && renewalWindowMs === undefined && !requireAlgorithmPins) {
    return undefined;
  }
  return {
    ...(minActiveKeys !== undefined ? { minActiveKeys } : {}),
    ...(minProviderCount !== undefined ? { minProviderCount } : {}),
    ...(renewalWindowMs !== undefined ? { renewalWindowMs } : {}),
    ...(requireAlgorithmPins ? { requireAlgorithmPins } : {})
  };
}

function a2aSignatureRotationAlertPlanRequested(args: string[]): boolean {
  return valueAfter(args, "--signature-rotation-alert-plan") !== undefined ||
    valueAfter(args, "--signature-rotation-alert-outbox") !== undefined ||
    valueAfter(args, "--signature-rotation-alert-webhook") !== undefined ||
    valuesAfter(args, "--signature-rotation-alert-sink").length > 0 ||
    hasFlag(args, "--signature-rotation-alert-dispatch") ||
    hasFlag(args, "--signature-rotation-alert-send");
}

function a2aSignatureRotationAlertSinksFromArgs(args: string[]): A2AAgentCardTrustProviderRotationAlertSink[] | undefined {
  const alertCodes = a2aSignatureRotationAlertCodesFromArgs(args);
  const sinks: A2AAgentCardTrustProviderRotationAlertSink[] = [];
  for (const spec of valuesAfter(args, "--signature-rotation-alert-sink")) {
    sinks.push(a2aSignatureRotationAlertSinkFromSpec(spec, alertCodes));
  }
  const outbox = valueAfter(args, "--signature-rotation-alert-outbox");
  if (outbox !== undefined) {
    sinks.push({
      id: "a2a-trust-outbox",
      kind: "file",
      target: outbox,
      ...(alertCodes !== undefined ? { alertCodes } : {}),
      minSeverity: a2aSignatureRotationAlertSeverityFromArgs(args)
    });
  }
  const webhook = valueAfter(args, "--signature-rotation-alert-webhook");
  if (webhook !== undefined) {
    sinks.push({
      id: "a2a-trust-webhook",
      kind: "webhook",
      target: webhook,
      ...(alertCodes !== undefined ? { alertCodes } : {}),
      minSeverity: a2aSignatureRotationAlertSeverityFromArgs(args)
    });
  }
  return sinks.length > 0 ? sinks : undefined;
}

function a2aSignatureRotationAlertSinkFromSpec(
  spec: string,
  alertCodes: A2AAgentCardTrustProviderRotationAlertSink["alertCodes"]
): A2AAgentCardTrustProviderRotationAlertSink {
  const parsed = splitOptionalKeySpec(spec, "--signature-rotation-alert-sink");
  const separator = parsed.value.indexOf(":");
  const kind = (separator >= 0 ? parsed.value.slice(0, separator) : parsed.value) as A2AAgentCardTrustProviderRotationAlertSink["kind"];
  const target = separator >= 0 ? parsed.value.slice(separator + 1) : undefined;
  if (!["console", "webhook", "team_chat", "email", "file", "ticket", "custom"].includes(kind)) {
    throw new Error(`Invalid --signature-rotation-alert-sink kind: ${kind}`);
  }
  return {
    id: parsed.id ?? `${kind}-${Math.max(1, target?.length ?? 1)}`,
    kind,
    ...(target !== undefined && target.length > 0 ? { target } : {}),
    ...(alertCodes !== undefined ? { alertCodes } : {}),
    minSeverity: a2aSignatureRotationAlertSeverityFromArgs([spec])
  };
}

function a2aSignatureRotationAlertCodesFromArgs(
  args: string[]
): A2AAgentCardTrustProviderRotationAlertSink["alertCodes"] | undefined {
  const codes = valuesAfter(args, "--signature-rotation-alert-code");
  if (codes.length === 0) {
    return undefined;
  }
  const allowed = new Set([
    "rotation_not_ready",
    "rotation_regressed",
    "persistent_rotation_failure",
    "keys_expiring",
    "active_key_count_dropped",
    "provider_count_dropped",
    "verification_key_changed"
  ]);
  for (const code of codes) {
    if (!allowed.has(code)) {
      throw new Error(`Invalid --signature-rotation-alert-code value: ${code}`);
    }
  }
  return codes as A2AAgentCardTrustProviderRotationAlertSink["alertCodes"];
}

function a2aSignatureRotationAlertSeverityFromArgs(args: string[]): A2AAgentCardTrustProviderRotationAlertSeverity | undefined {
  const value = valueAfter(args, "--signature-rotation-alert-min-severity") ?? valueAfter(args, "--min-severity");
  if (value === undefined) {
    return undefined;
  }
  if (value !== "info" && value !== "warning" && value !== "critical") {
    throw new Error(`Invalid A2A trust rotation alert severity: ${value}`);
  }
  return value;
}

function a2aSignatureRotationAlertCadenceFromArgs(args: string[]): A2AAgentCardTrustProviderRotationAlertDeliveryCadence | undefined {
  const value = valueAfter(args, "--signature-rotation-alert-cadence") ?? valueAfter(args, "--cadence");
  if (value === undefined) {
    return undefined;
  }
  if (value !== "manual" && value !== "on_change" && value !== "hourly" && value !== "daily" && value !== "weekly") {
    throw new Error(`Invalid A2A trust rotation alert cadence: ${value}`);
  }
  return value;
}

function a2aSignatureRotationAlertDispatchStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--signature-rotation-alert-dispatch-store") ??
    valueAfter(args, "--alert-dispatch-store") ??
    ".omega/a2a-trust-rotation-alert-dispatches.json";
}

function a2aSignatureRotationAlertDispatchFailed(
  dispatch: Awaited<ReturnType<typeof dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan>> | undefined
): boolean {
  return dispatch?.records.some((record) => record.status === "failed") === true;
}

function splitKeySpec(spec: string, flag: string): { readonly kid: string; readonly value: string } {
  const separator = spec.indexOf("=");
  if (separator <= 0 || separator === spec.length - 1) {
    throw new Error(`Invalid ${flag} value: ${spec}. Expected kid=value.`);
  }
  return {
    kid: spec.slice(0, separator),
    value: spec.slice(separator + 1)
  };
}

function splitOptionalKeySpec(spec: string, flag: string): { readonly id?: string; readonly value: string } {
  const separator = spec.indexOf("=");
  if (separator < 0) {
    return { value: spec };
  }
  if (separator === 0 || separator === spec.length - 1) {
    throw new Error(`Invalid ${flag} value: ${spec}. Expected value or id=value.`);
  }
  return {
    id: spec.slice(0, separator),
    value: spec.slice(separator + 1)
  };
}

function a2aMergedCredentialHeaders(args: string[]): Record<string, string> | undefined {
  const headers = {
    ...(headersFromArgs(args) ?? {}),
    ...(headersFromArgs(args, "--request-header") ?? {})
  };
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/** The flags `push set` builds a config from; `--config-json` replaces all of them. */
const A2A_PUSH_CONFIG_FLAGS = ["--callback-url", "--webhook-url", "--config-id", "--push-config-id", "--token", "--auth-scheme", "--auth-credentials"] as const;

function a2aPushConfigFromArgs(args: string[]): JsonObject {
  const schemes = valuesAfter(args, "--auth-scheme");
  const credentials = valueAfter(args, "--auth-credentials");
  if (credentials !== undefined && schemes.length === 0) {
    throw new Error("A2A push --auth-credentials requires at least one --auth-scheme.");
  }
  // Each alias pair names one field, so giving both would drop one of them: a usage error.
  const jsonFlag = a2aAliasedFlag(args, "--config-json", "--push-config-json", "push set")?.flag;
  const urlValue = a2aAliasedFlag(args, "--callback-url", "--webhook-url", "push set")?.value;
  const id = a2aAliasedFlag(args, "--config-id", "--push-config-id", "push set")?.value;
  const configJson = jsonFlag !== undefined ? jsonObjectArg(args, jsonFlag) : undefined;
  if (jsonFlag !== undefined && configJson !== undefined) {
    // The JSON is the whole config: a config flag beside it would be dropped, so it is a usage error that names the flag.
    const beside = A2A_PUSH_CONFIG_FLAGS.filter((flag) => valueAfter(args, flag) !== undefined);
    if (beside.length > 0) {
      throw new Error(`A2A push set ${jsonFlag} is the whole push config, so ${beside.join(", ")} cannot be given beside it; put ${beside.length === 1 ? "that field" : "those fields"} in the JSON instead.`);
    }
    return configJson;
  }
  const url = urlValue;
  if (url === undefined) {
    throw new Error("Usage: omega a2a push set <taskId> --callback-url <https://client.example/a2a-push> --card <agent-card-url>");
  }
  const token = valueAfter(args, "--token");
  return {
    ...(id !== undefined ? { id } : {}),
    url,
    ...(token !== undefined ? { token } : {}),
    ...(schemes.length > 0 ? {
      authentication: {
        schemes,
        ...(credentials !== undefined ? { credentials } : {})
      }
    } : {})
  };
}

/** Which of a flag and its alias is given, with its value; both together is a usage error (A2aUsageError), since one would be dropped. */
function a2aAliasedFlag(args: string[], flag: string, alias: string, command: string): { readonly flag: string; readonly value: string } | undefined {
  const value = valueAfter(args, flag);
  const aliased = valueAfter(args, alias);
  if (value !== undefined && aliased !== undefined) {
    throw new A2aUsageError(`A2A ${command} takes ${flag} or its alias ${alias}, not both: one of them would be dropped.`);
  }
  return value !== undefined ? { flag, value } : aliased !== undefined ? { flag: alias, value: aliased } : undefined;
}

async function a2aPushPayloadFromArgs(args: string[]): Promise<JsonObject> {
  const inline = jsonObjectArg(args, "--payload");
  if (inline !== undefined) {
    return inline;
  }
  const payloadFile = valueAfter(args, "--payload-file");
  if (payloadFile === "-") {
    const parsed = JSON.parse(await readStdin()) as unknown;
    if (!isJsonObject(parsed)) {
      throw new Error("A2A push payload stdin must contain a JSON object.");
    }
    return parsed;
  }
  if (payloadFile !== undefined) {
    const parsed = await readJsonFile(payloadFile);
    if (!isJsonObject(parsed)) {
      throw new Error(`A2A push payload file must contain a JSON object: ${payloadFile}`);
    }
    return parsed;
  }
  throw new Error("Usage: omega a2a push verify-payload --payload-file payload.json --task-id <id> [--token <token>] [--auth-scheme Bearer --auth-credentials <value>]");
}

function a2aPushReceiverConfigFromArgs(args: string[]): A2APushNotificationReceiverConfig {
  const taskId = a2aTaskIdFromArgs(args);
  const id = valueAfter(args, "--config-id") ?? valueAfter(args, "--push-config-id");
  const token = valueAfter(args, "--token");
  const authScheme = valueAfter(args, "--auth-scheme");
  const authCredentials = valueAfter(args, "--auth-credentials");
  return {
    ...(id !== undefined ? { id } : {}),
    taskId,
    ...(valueAfter(args, "--context-id") !== undefined ? { contextId: valueAfter(args, "--context-id")! } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(authScheme !== undefined ? {
      authentication: {
        scheme: authScheme,
        ...(authCredentials !== undefined ? { credentials: authCredentials } : {})
      }
    } : {}),
    metadata: { source: "omega-cli" }
  };
}

export async function a2aPushReceiversFromArgs(args: string[]): Promise<A2APushNotificationReceiverConfig[]> {
  const receivers: A2APushNotificationReceiverConfig[] = [];
  for (const filePath of valuesAfter(args, "--a2a-push-receiver-file")) {
    receivers.push(...a2aPushReceiverConfigsFromValue(await readJsonFile(filePath), `--a2a-push-receiver-file ${filePath}`));
  }
  for (const raw of valuesAfter(args, "--a2a-push-receiver-json")) {
    receivers.push(...a2aPushReceiverConfigsFromValue(JSON.parse(raw) as unknown, "--a2a-push-receiver-json"));
  }
  const shorthand = a2aPushReceiverConfigFromServeArgs(args);
  if (shorthand !== undefined) {
    receivers.push(shorthand);
  }
  return receivers;
}

function a2aPushReceiverConfigsFromValue(value: unknown, source: string): A2APushNotificationReceiverConfig[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => a2aPushReceiverConfigFromValue(item, `${source}[${index}]`));
  }
  return [a2aPushReceiverConfigFromValue(value, source)];
}

function a2aPushReceiverConfigFromValue(value: unknown, source: string): A2APushNotificationReceiverConfig {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be an A2A push receiver object or array of receiver objects.`);
  }
  const taskId = stringJsonField(value.taskId ?? value.task_id);
  if (taskId === undefined) {
    throw new Error(`${source}.taskId is required.`);
  }
  const token = stringJsonField(value.token);
  const authentication = a2aPushReceiverAuthenticationFromValue(value.authentication ?? value.auth, source);
  if (token !== undefined && authentication !== undefined) {
    throw new Error(`${source} must not define both token and authentication.`);
  }
  const metadata = isJsonObject(value.metadata) ? value.metadata : undefined;
  return {
    ...(stringJsonField(value.id) !== undefined ? { id: stringJsonField(value.id)! } : {}),
    taskId,
    ...(stringJsonField(value.contextId ?? value.context_id) !== undefined ? { contextId: stringJsonField(value.contextId ?? value.context_id)! } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(authentication !== undefined ? { authentication } : {}),
    metadata: {
      ...(metadata ?? {}),
      source: metadata?.source ?? "omega-cli"
    }
  };
}

function a2aPushReceiverConfigFromServeArgs(args: string[]): A2APushNotificationReceiverConfig | undefined {
  const taskId = a2aAliasedFlag(args, "--a2a-push-task-id", "--a2a-push-task", "serve push receiver")?.value;
  const shorthandFlags = [
    "--a2a-push-config-id",
    "--a2a-push-context-id",
    "--a2a-push-token",
    "--a2a-push-token-env",
    "--a2a-push-auth-scheme",
    "--a2a-push-auth-credentials",
    "--a2a-push-auth-credentials-env"
  ];
  if (taskId === undefined) {
    const used = shorthandFlags.find((flag) => valueAfter(args, flag) !== undefined);
    if (used !== undefined) {
      throw new Error(`${used} requires --a2a-push-task-id.`);
    }
    return undefined;
  }
  const token = secretValueFromArgs(args, "--a2a-push-token", "--a2a-push-token-env");
  const authScheme = valueAfter(args, "--a2a-push-auth-scheme");
  const authCredentials = secretValueFromArgs(args, "--a2a-push-auth-credentials", "--a2a-push-auth-credentials-env");
  if (authCredentials !== undefined && authScheme === undefined) {
    throw new Error("--a2a-push-auth-credentials requires --a2a-push-auth-scheme.");
  }
  if (token !== undefined && authScheme !== undefined) {
    throw new Error("omega serve A2A push receiver must use either --a2a-push-token or --a2a-push-auth-scheme, not both.");
  }
  return {
    ...(valueAfter(args, "--a2a-push-config-id") !== undefined ? { id: valueAfter(args, "--a2a-push-config-id")! } : {}),
    taskId,
    ...(valueAfter(args, "--a2a-push-context-id") !== undefined ? { contextId: valueAfter(args, "--a2a-push-context-id")! } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(authScheme !== undefined ? {
      authentication: {
        scheme: authScheme,
        ...(authCredentials !== undefined ? { credentials: authCredentials } : {})
      }
    } : {}),
    metadata: { source: "omega-cli" }
  };
}

function a2aPushReceiverAuthenticationFromValue(
  value: unknown,
  source: string
): A2APushNotificationReceiverConfig["authentication"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isJsonObject(value)) {
    throw new Error(`${source}.authentication must be an object.`);
  }
  const scheme = stringJsonField(value.scheme) ?? stringArray(value.schemes)[0];
  if (scheme === undefined) {
    throw new Error(`${source}.authentication.scheme is required.`);
  }
  return {
    scheme,
    ...(stringJsonField(value.credentials) !== undefined ? { credentials: stringJsonField(value.credentials)! } : {})
  };
}

export function a2aPushRequireAuthenticationFromArgs(args: string[]): boolean | undefined {
  if (hasFlag(args, "--a2a-push-require-auth") && hasFlag(args, "--a2a-push-allow-unauthenticated")) {
    throw new Error("Use either --a2a-push-require-auth or --a2a-push-allow-unauthenticated, not both.");
  }
  if (hasFlag(args, "--a2a-push-require-auth")) {
    return true;
  }
  if (hasFlag(args, "--a2a-push-allow-unauthenticated")) {
    return false;
  }
  return undefined;
}

/** `push verify-payload` refuses a delivery with nothing to check it against unless --allow-unauthenticated; --require-auth is the default. */
function a2aPushVerifyRequiresAuthentication(args: string[]): boolean {
  if (hasFlag(args, "--require-auth") && hasFlag(args, "--allow-unauthenticated")) {
    throw new Error("Use either --require-auth or --allow-unauthenticated, not both.");
  }
  return !hasFlag(args, "--allow-unauthenticated");
}

function secretValueFromArgs(args: string[], flag: string, envFlag: string): string | undefined {
  const direct = valueAfter(args, flag);
  if (direct !== undefined) {
    return direct;
  }
  const envName = valueAfter(args, envFlag);
  if (envName === undefined) {
    return undefined;
  }
  const value = process.env[envName]?.trim();
  if (!value) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by ${envFlag}.`);
  }
  return value;
}

function stringJsonField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function a2aMessageFromArgs(args: string[]): Promise<JsonObject | undefined> {
  const messageFile = valueAfter(args, "--message-file");
  if (messageFile === undefined) {
    return undefined;
  }
  const parsed = await readJsonFile(messageFile);
  if (!isJsonObject(parsed)) {
    throw new Error(`A2A message file must contain a JSON object: ${messageFile}`);
  }
  return parsed;
}

async function readA2aCardFile(filePath: string): Promise<JsonObject> {
  const parsed = await readJsonFile(filePath);
  if (!isJsonObject(parsed)) {
    throw new Error(`A2A card file must contain a JSON object: ${filePath}`);
  }
  return parsed;
}

function jsonObjectArg(args: string[], flag: string): JsonObject | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function headersFromArgs(args: string[], flag = "--header"): Record<string, string> | undefined {
  const entries = valuesAfter(args, flag);
  if (!entries.length) {
    return undefined;
  }
  const headers: Record<string, string> = {};
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    const colon = entry.indexOf(":");
    const separator = equals >= 0 ? equals : colon;
    if (separator <= 0) {
      throw new Error(`Invalid ${flag} value: ${entry}. Expected Header=value or Header:value.`);
    }
    headers[entry.slice(0, separator).trim()] = entry.slice(separator + 1).trim();
  }
  return headers;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: string[], valueFlags: readonly string[] = []): string[] {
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

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Every A2A rendering passes through here. Push callback tokens and auth
// credentials are sent to the remote agent intact but must never reach a
// terminal, a captured automation log or a saved trace: they render as a
// sha256 fingerprint, which still lets an operator confirm a rotation.
function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(redactSecretsForRendering(maskKnownSecretValuesInJson(value, "keep"), A2A_RENDER_REDACTION), null, 2)}\n`); // keys: the --json boundary fails closed (N3)
}

const A2A_RENDER_REDACTION = { mode: "fingerprint" } as const;

/** Trace files are captured output; they are redacted like anything printed. */
async function writeRedactedJsonFile(outputPath: string, value: unknown): Promise<void> {
  await writeJsonText(outputPath, maskJsonDocumentText(`${JSON.stringify(redactSecretsForRendering(maskKnownSecretValuesInJson(value, "refuse"), A2A_RENDER_REDACTION), null, 2)}\n`)); // the exact bytes written, masked last (review R32S8-*-A2A-TRACE-*): refused before any directory or file write
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: Record<string, JsonValue>, key: string): string | undefined {
  const item = value[key];
  return typeof item === "string" && item.trim() !== "" ? item : undefined;
}

function booleanField(value: Record<string, JsonValue>, key: string): boolean | undefined {
  const item = value[key];
  return typeof item === "boolean" ? item : undefined;
}

function numberField(value: Record<string, JsonValue>, key: string): number | undefined {
  const item = value[key];
  return typeof item === "number" && Number.isFinite(item) ? item : undefined;
}

function stringArrayField(value: Record<string, JsonValue>, key: string): string[] {
  const item = value[key];
  return Array.isArray(item) ? item.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "") : [];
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

interface A2aSendTraceView {
  readonly id: string;
  readonly taskId?: string;
  readonly events: ReadonlyArray<{
    readonly task?: { readonly to: { readonly id: string } };
    readonly message?: { readonly from: { readonly id: string }; readonly content: string | JsonValue | ReadonlyArray<ContentPart> };
  }>;
}

function printA2aSendResult(
  trace: A2aSendTraceView,
  traceEvents: number,
  traceOut: string | undefined,
  signature: A2AAgentCardSignatureVerificationReport | undefined
): void {
  // The peer's latest message: one sent by the agent the task was delegated to, including a reply
  // carried in artifacts. The caller's own message is never printed as the response.
  const peerId = trace.events.find((event) => event.task !== undefined)?.task?.to.id;
  const response = peerId === undefined
    ? undefined
    : [...trace.events].reverse().find((event) => event.message !== undefined && event.message.from.id === peerId)?.message;
  process.stdout.write([
    `A2A interaction: ${trace.id}`,
    // Under --signature-policy inspect a card that fails its check is still sent to: say so, as --json's agentCardSignature does.
    signature !== undefined && !signature.ok ? `Signature: failed (${a2aSignatureFailureReason(signature)})` : undefined,
    trace.taskId !== undefined ? `Task: ${trace.taskId}` : undefined,
    response !== undefined ? `Response: ${renderA2aContent(response.content)}` : undefined,
    `Trace events: ${traceEvents}`,
    traceOut !== undefined ? `Trace out: ${traceOut}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function printA2aCardFetchResult(result: A2AAgentCardFetchResult, outputPath: string | undefined): void {
  process.stdout.write([
    `A2A extended card: ${result.endpoint.name ?? result.endpoint.id}`,
    `Binding: ${result.mode}`,
    `URL: ${result.url}`,
    result.endpoint.agentId !== undefined ? `Agent: ${result.endpoint.agentId}` : undefined,
    result.endpoint.capabilities !== undefined ? `Capabilities: ${result.endpoint.capabilities.join(", ")}` : undefined,
    result.authPolicy !== undefined ? `Auth policy: ${result.authPolicy.ok ? "ok" : "failed"} (${result.authPolicy.mode})` : undefined,
    result.signature !== undefined ? `Signature: ${result.signature.ok ? "ok" : "failed"} (${result.signature.verifiedSignatureCount}/${result.signature.signatureCount})` : undefined,
    result.agentCardSignature !== undefined && !result.agentCardSignature.ok
      ? `Agent Card signature: failed (${a2aSignatureFailureReason(result.agentCardSignature)})`
      : undefined,
    `Replaced cached card: ${result.replacedCachedCard ? "yes" : "no"}`,
    outputPath !== undefined ? `Out: ${outputPath}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

/** Why a card check failed: each issue's message, as the client's own refusal lists them. */
function a2aSignatureFailureReason(report: A2AAgentCardSignatureVerificationReport): string {
  const messages = [
    ...report.issues.map((issue) => issue.message),
    ...(report.trustProvider?.issues ?? []).map((issue) => issue.message),
    ...(report.trustProviderRotation?.issues ?? []).map((issue) => issue.message)
  ].filter((message) => message.trim() !== "");
  return messages.length > 0 ? messages.join("; ") : "A2A Agent Card signature or trust-provider policy failed.";
}

function printA2aAuthProfileReport(report: A2AAuthPolicyReport): void {
  process.stdout.write([
    `A2A auth profile: ${report.ok ? "ok" : "failed"}`,
    `Operation: ${report.operation}`,
    `Policy: ${report.mode}`,
    `Required: ${report.required ? "yes" : "no"}`,
    `Authenticated: ${report.authenticated ? "yes" : "no"}`,
    `Schemes: ${report.profile.schemes.map((scheme) => `${scheme.id}:${scheme.type}${scheme.scheme !== undefined ? `/${scheme.scheme}` : ""}`).join(", ") || "none"}`,
    `Requirements: ${report.profile.requirements.length}`,
    report.satisfiedSchemeIds.length > 0 ? `Satisfied: ${report.satisfiedSchemeIds.join(", ")}` : undefined,
    report.missingSchemeIds.length > 0 ? `Missing: ${report.missingSchemeIds.join(", ")}` : undefined,
    ...report.issues.map((issue) => `Issue: ${issue.code}${issue.schemeId !== undefined ? ` ${issue.schemeId}` : ""} - ${issue.message}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function printA2aSignatureReport(report: A2AAgentCardSignatureVerificationReport): void {
  process.stdout.write([
    `A2A Agent Card signature: ${report.ok ? "ok" : "failed"}`,
    `Policy: ${report.mode}`,
    `Required: ${report.required ? "yes" : "no"}`,
    `Signatures: ${report.signatureCount}`,
    `Verified: ${report.verifiedSignatureCount}`,
    report.verifiedKid !== undefined ? `Verified key: ${report.verifiedKid}` : undefined,
    report.verifiedAlg !== undefined ? `Verified algorithm: ${report.verifiedAlg}` : undefined,
    report.trustProvider !== undefined ? `Trust providers: ${report.trustProvider.resolvedKeyCount}/${report.trustProvider.providerCount} keys` : undefined,
    report.trustProviderRotation !== undefined ? `Trust rotation: ${report.trustProviderRotation.ok ? "ok" : "failed"} (${report.trustProviderRotation.activeKeyCount}/${report.trustProviderRotation.keyCount} active keys)` : undefined,
    ...report.statuses.map((status) => `Signature[${status.index}]: ${status.ok ? "ok" : "failed"}${status.kid !== undefined ? ` kid=${status.kid}` : ""}${status.alg !== undefined ? ` alg=${status.alg}` : ""}`),
    ...report.issues.map((issue) => `Issue: ${issue.code}${issue.kid !== undefined ? ` ${issue.kid}` : ""}${issue.alg !== undefined ? ` ${issue.alg}` : ""} - ${issue.message}`),
    ...(report.trustProvider?.issues ?? []).map((issue) => `Trust issue: ${issue.code}${issue.providerId !== undefined ? ` ${issue.providerId}` : ""}${issue.kid !== undefined ? ` ${issue.kid}` : ""}${issue.alg !== undefined ? ` ${issue.alg}` : ""} - ${issue.message}`),
    ...(report.trustProviderRotation?.issues ?? []).map((issue) => `Rotation issue: ${issue.code}${issue.trustProviderId !== undefined ? ` ${issue.trustProviderId}` : ""}${issue.kid !== undefined ? ` ${issue.kid}` : ""}${issue.alg !== undefined ? ` ${issue.alg}` : ""} - ${issue.message}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function printA2aSignatureRotationHistory(history: A2AAgentCardTrustProviderRotationHistory, outputPath: string | undefined): void {
  process.stdout.write([
    `Trust rotation history: ${history.status}`,
    `History snapshots: ${history.snapshots.length}`,
    `Consecutive failures: ${history.consecutiveFailureCount}`,
    outputPath !== undefined ? `History out: ${outputPath}` : undefined,
    ...history.alerts.map((alert) => `History alert: ${alert.severity} ${alert.code} - ${alert.message}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function printA2aPushVerificationReport(report: A2APushNotificationVerificationReport, traceOut: string | undefined): void {
  process.stdout.write([
    `A2A push payload: ${report.ok ? "accepted" : report.acknowledged ? "duplicate acknowledged" : "rejected"}`,
    report.taskId !== undefined ? `Task: ${report.taskId}` : undefined,
    report.contextId !== undefined ? `Context: ${report.contextId}` : undefined,
    report.payloadKind !== undefined ? `Payload: ${report.payloadKind}` : undefined,
    report.matchedConfigId !== undefined ? `Config: ${report.matchedConfigId}` : undefined,
    report.deliveryId !== undefined ? `Delivery: ${report.deliveryId}` : undefined,
    `Recommended status: ${report.recommendedStatus}`,
    report.interactionTrace !== undefined ? `Trace: ${report.interactionTrace.id}` : undefined,
    traceOut !== undefined ? `Trace out: ${traceOut}` : undefined,
    ...report.issues.map((issue) => `Issue: ${issue.code}${issue.taskId !== undefined ? ` ${issue.taskId}` : ""} - ${issue.message}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function renderA2aContent(content: string | JsonValue | ReadonlyArray<ContentPart>): string {
  if (typeof content === "string") return content;
  // A reply made only of text parts reads as its text; anything else stays JSON.
  if (Array.isArray(content) && content.length > 0 && content.every((part) => isTextPart(part))) {
    return content.map((part) => (part as { readonly text: string }).text).join("\n");
  }
  return JSON.stringify(content);
}

function isTextPart(part: unknown): boolean {
  return part !== null && typeof part === "object" && (part as { readonly type?: unknown }).type === "text" &&
    typeof (part as { readonly text?: unknown }).text === "string";
}

function printA2aHelp(): void {
  process.stdout.write(`omega a2a

Commands:
${renderFamilyHelp(A2A_COMMANDS)}

A2A commands use JSON-RPC message/send, message/stream, tasks/get, tasks/cancel, tasks/resubscribe, push notification config RPCs, push webhook payload verification, authenticated extended Agent Card retrieval, Agent Card signature verification, and optional Agent Card auth-policy enforcement, then normalize remote responses into Omega Agent Interaction Protocol trace events where applicable.
--header Name=value goes with every call to the agent's endpoint, and with the Agent Card fetch only when --endpoint is on the card's origin. For a card that needs its own credential, pass --card-header Name=value: it goes with the card fetch only. Both repeat.
Use --auth-policy inspect to include an auth report, --auth-policy enforce or --enforce-auth to fail before dispatch when declared Agent Card security is not satisfied, and --require-auth for operations that must be authenticated.
Give --signature-key kid=public.pem, --signature-secret kid=value, --signature-jwks-url id=https://trust.example/jwks.json, or --signature-jwks-file id=trust.jwks.json to verify signed Agent Cards before remote dispatch. With any of them, or with --allow-signature-jku and an --allowed-signature-jku-origin, the commands that call the agent (send, task, push set, get, list and delete, extended-card) and auth-profile, which only fetches the card, default to --signature-policy enforce, as the library does: a card that does not verify is refused before anything is sent. --signature-policy inspect reports the check and sends anyway: for a card that fails it, send, task and push print a Signature: failed (<reason>) line (with --json, agentCardSignature), extended-card an Agent Card signature: failed (<reason>) line, and Node.js prints the client's warning on stderr; verify-card reports the check and exits 1 when it fails. A signature flag needs a card to check: with --endpoint and no --card or --card-file it is a usage error, except under --signature-policy off, which checks nothing, and in extended-card, which checks the extended card the agent returns and, given a key or key set, first the card at the endpoint's /.well-known/agent-card.json. Add --signature-min-active-keys, --signature-min-trust-providers, --signature-renewal-window-ms, and --signature-require-alg-pins to enforce trust-provider rotation readiness; add --signature-rotation-history to persist readiness snapshots, and --signature-rotation-alert-plan/--signature-rotation-alert-dispatch to create release-bound alert delivery evidence.
A --signature-key is a PEM public key and verifies its family only: RS256 and PS256 for an RSA key, PS256 for an RSA-PSS key, ES256 for a P-256 key; an HS256 shared secret goes in --signature-secret and must be at least 32 bytes (RFC 7518 section 3.2); a secret is its UTF-8 bytes, and a key set's oct key is the bytes its k decodes to. Pin one --signature-key or --signature-secret key to one algorithm with --signature-key-alg kid=RS256 (repeat it for more keys); --signature-alg RS256 pins every such key without a pin of its own. A key from a key set (--signature-jwks-url, --signature-jwks-file) is pinned by neither: it verifies its own alg (nothing when that alg is outside its family), or its family without one; --signature-trust-alg RS256 (repeat it for more) refuses a key from those key sets whose alg it does not name, and keeps a key with no alg; --signature-trust-kid fx-2027 (repeat it for more) refuses a key from those key sets whose kid it does not name (trust_provider_key_not_allowed); without it, a key set loads the key of any kid a signature names, and a key set fetched only because a signature's jku names it is not narrowed by it; --allowed-signature-alg RS256 limits every signature. A pin outside the key's family, such as ES256 on an RSA key, or a shorter secret is refused before any request, and so is any other key that can verify nothing, such as PEM or JWK text given as a --signature-secret or a --signature-key file that holds an Ed25519 or P-384 key. --signature-alg on a key it can never pin is a usage error that names the key: a value other than HS256 beside a --signature-secret, HS256 beside a --signature-key, or an algorithm outside an RSA, RSA-PSS or P-256 --signature-key's family, such as ES256 beside an RSA key; give that key its own --signature-key-alg. --signature-trust-provider id=https://... is the same as --signature-jwks-url. Add --allow-signature-jku to also fetch the key set a signature's jku names, only on a --signature-jwks-url (or --signature-trust-provider) origin or one you list with --allowed-signature-jku-origin https://keys.example.com (repeat it for more). A flag that would do nothing is a usage error that names it: --signature-trust-kid or --signature-trust-alg without a --signature-jwks-url, --signature-trust-provider or --signature-jwks-file key set, --allowed-signature-jku-origin without --allow-signature-jku, and --allow-signature-jku with neither an --allowed-signature-jku-origin nor a --signature-jwks-url.
Some flags have an alias, a second spelling of the same flag: --card and --agent-card, --card-file and --agent-card-file, --endpoint and --url, --task-id and --id (task and push), --binding and --mode (extended-card), --config-id and --push-config-id, --config-json and --push-config-json, --callback-url and --webhook-url (push), and in verify-card --signature-rotation-alert-release-id and --release-id, --signature-rotation-alert-agent-id and --agent-id, --signature-rotation-alert-environment and --environment, --signature-rotation-alert-min-severity and --min-severity, --signature-rotation-alert-cadence and --cadence, and --signature-rotation-alert-dispatch-store and --alert-dispatch-store. A flag given with its alias, or --card (or --agent-card) beside --card-file (or --agent-card-file), would drop one of the two values, so it is a usage error that names both: the command exits 2 before any request. --signature-trust-provider and --signature-jwks-url repeat and add up, and --signature-rotation-alert-send (--signature-rotation-alert-dispatch) and --execute (--signature-rotation-alert-execute) take no value, so giving both of those is the same as giving one.
`);
}

function printA2aTaskHelp(): void {
  process.stdout.write(`omega a2a task

Commands:
  omega a2a task get <taskId> --card <agent-card-url> [--history-length 5] [--json]
  omega a2a task cancel <taskId> --card <agent-card-url> [--json]
  omega a2a task resubscribe <taskId> --card <agent-card-url> [--json]

Task commands share A2A connection flags: --card, --card-file, --endpoint, --header, --request-header, --card-header, --rpc-id, --trace-id, --run-id, and --trace-out.
`);
}

function printA2aPushHelp(): void {
  process.stdout.write(`omega a2a push

Commands:
  omega a2a push set <taskId> --callback-url <https://client.example/a2a-push> --card <agent-card-url> [--config-id primary] [--token opaque] [--auth-scheme Bearer --auth-credentials "..."] [--json]
  omega a2a push set <taskId> --config-json '{"url":"https://client.example/a2a-push"}' --card <agent-card-url> [--json]
  omega a2a push verify-payload --payload-file payload.json --task-id <taskId> [--header Authorization="Bearer ..."] [--delivery-ledger .omega/a2a-delivery-ledger.json] [--allow-unauthenticated] [--json]
  omega a2a push get <taskId> --config-id primary --card <agent-card-url> [--json]
  omega a2a push list <taskId> --card <agent-card-url> [--json]
  omega a2a push delete <taskId> --config-id primary --card <agent-card-url> [--json]

Push commands configure and verify asynchronous task updates for long-running A2A work while preserving Omega trace evidence.
verify-payload atomically records each valid delivery before acknowledging it (default ledger: .omega/a2a-delivery-ledger.json; override with --delivery-ledger); a repeated task/delivery id is acknowledged without being acted on. It refuses a delivery that neither --token nor --auth-scheme with --auth-credentials authenticates (exit 1, Recommended status: 401); --auth-credentials without --auth-scheme is a usage error. --allow-unauthenticated lifts only the refusal of a delivery with nothing to check it against (you give neither --token nor --auth-scheme with --auth-credentials), reported as not authenticated; every other check still applies, so wrong credentials, and a missing or wrong token where the config checks one, are refused either way. With --auth-credentials the credentials are checked and a --token is not.
push set --config-json is the whole push config: --callback-url (or --webhook-url), --config-id, --token, --auth-scheme and --auth-credentials beside it are usage errors that name the flag. A flag given with its alias (--config-json and --push-config-json, --callback-url and --webhook-url, --config-id and --push-config-id, --task-id and --id) is a usage error too, exit 2 before any request, since one would be dropped.
`);
}

/**
 * A usage error of `omega a2a`: a flag given with its alias, or a card URL beside a card file, which would drop one of the two
 * values. The check a2aCommand runs first (a2aValuesGivenTwice) prints it on stderr and exits 2, before any
 * request.
 */
class A2aUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "A2aUsageError";
  }
}

/** The `omega a2a` commands that read the connection flags (a2aConnectionFromArgs). */
const A2A_CONNECTION_COMMANDS = [
  "send", "extended-card", "auth-profile", "verify-card", "task get", "task cancel", "task resubscribe",
  "push set", "push get", "push list", "push delete"
] as const;

/**
 * Every value flag of `omega a2a` that has an alias, a second spelling read as the same value, with the commands that read
 * it. The CLI test checks this list against every `valueAfter(flag) ?? valueAfter(alias)` and `a2aAliasedFlag` pair in this
 * file. `--signature-trust-provider` and `--signature-jwks-url` are not here: both repeat and add up, so nothing is dropped.
 */
const A2A_FLAG_ALIASES: ReadonlyArray<readonly [flag: string, alias: string, commands: readonly string[]]> = [
  ["--card", "--agent-card", A2A_CONNECTION_COMMANDS],
  ["--card-file", "--agent-card-file", A2A_CONNECTION_COMMANDS],
  ["--endpoint", "--url", A2A_CONNECTION_COMMANDS],
  ["--task-id", "--id", ["task get", "task cancel", "task resubscribe", "push set", "push get", "push list", "push delete", "push verify-payload"]],
  ["--binding", "--mode", ["extended-card"]],
  ["--config-id", "--push-config-id", ["push set", "push get", "push list", "push delete", "push verify-payload"]],
  ["--config-json", "--push-config-json", ["push set"]],
  ["--callback-url", "--webhook-url", ["push set"]],
  ["--signature-rotation-alert-release-id", "--release-id", ["verify-card"]],
  ["--signature-rotation-alert-agent-id", "--agent-id", ["verify-card"]],
  ["--signature-rotation-alert-environment", "--environment", ["verify-card"]],
  ["--signature-rotation-alert-min-severity", "--min-severity", ["verify-card"]],
  ["--signature-rotation-alert-cadence", "--cadence", ["verify-card"]],
  ["--signature-rotation-alert-dispatch-store", "--alert-dispatch-store", ["verify-card"]]
];

/** The command a flag check names, in the family's own spelling: `send`, `task get`, `push verify-payload` and so on. */
function a2aCommandName(args: string[]): string | undefined {
  const [command, subcommand = ""] = args;
  if (command === "send") return "send";
  if (command === "extended-card" || command === "authenticated-card") return "extended-card";
  if (command === "auth-profile" || command === "security") return "auth-profile";
  if (command === "verify-card" || command === "signature") return "verify-card";
  if (command === "task" || command === "tasks") return ["get", "cancel", "resubscribe"].includes(subcommand) ? `task ${subcommand}` : undefined;
  if (command !== "push" && command !== "push-notifications") return undefined;
  if (["verify-payload", "receive", "verify"].includes(subcommand)) return "push verify-payload";
  return ["set", "get", "list", "delete"].includes(subcommand) ? `push ${subcommand}` : undefined;
}

/**
 * Before anything is read or sent: no flag the command reads is given with its alias, and no card URL (--card, --agent-card)
 * beside a card file (--card-file, --agent-card-file). Either would drop one of the two values: a usage error (exit 2) that
 * names both flags. A command this does not name (help, card-url, an unknown one) is left to its own checks.
 */
function assertA2aValuesGivenOnce(args: string[]): void {
  const command = a2aCommandName(args);
  if (command === undefined) return;
  for (const [flag, alias, commands] of A2A_FLAG_ALIASES) {
    if (commands.includes(command)) a2aAliasedFlag(args, flag, alias, command);
  }
  if (!(A2A_CONNECTION_COMMANDS as readonly string[]).includes(command)) return;
  const cardUrl = a2aAliasedFlag(args, "--card", "--agent-card", command);
  const cardFile = a2aAliasedFlag(args, "--card-file", "--agent-card-file", command);
  if (cardUrl !== undefined && cardFile !== undefined) {
    throw new A2aUsageError(`A2A ${command} takes ${cardUrl.flag} or ${cardFile.flag}, not both: the card in the file would be used, and the one at the URL never fetched.`);
  }
}

/**
 * The flag checks `a2aCommand` runs first: a value the command line gives twice (A2aUsageError) prints its message on stderr
 * and gives 2, before anything is read or sent; undefined when there is none. Any other error is thrown, as before (the CLI
 * prints it and exits 1).
 */
function a2aValuesGivenTwice(args: string[]): number | undefined {
  try {
    assertA2aValuesGivenOnce(args);
    return undefined;
  } catch (error) {
    if (!(error instanceof A2aUsageError)) throw error;
    process.stderr.write(`${maskCaughtErrorText(error, error.message)}\n`);
    return 2;
  }
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage, maskCaughtErrorText, maskJsonDocumentText, maskKnownSecretValuesInJson } from "./environment-variable-name.js";

/** {@link writeJsonFile} for a document already serialized (and masked): the same temporary-file-then-rename write. */
async function writeJsonText(outputPath: string, content: string): Promise<void> {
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
