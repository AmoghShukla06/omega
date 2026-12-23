import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

const CORE_SRC = fileURLToPath(new URL(".", import.meta.url));
const MASK_HELPER_FILE = "known-value-error-text.ts";
const MASK_HELPER_NAME = "maskedEventErrorText";
const MASK_HELPERS = new Set(["maskedEventErrorText", "maskedErrorText", "maskedToolResult", "maskedToolErrorText"]);
const MASK_PRESERVING_METHODS = new Set(["slice", "trim", "trimStart", "trimEnd", "replace", "toString"]);
const STORE_SINK_METHODS = new Set(["save", "update", "fail", "finish"]);
const FAIL_CALL_METHODS = new Set(["fail", "failRun", "finishRetryAttempt"]);
const RECORD_BUILDER_RE = /^[A-Za-z0-9_]+Record$/;
const FORWARDED_ERROR_NAME_RE = /^(?:error|err|errorText|errorMessage|message|reason)$/;

// Text prefilter so files without error-key tokens or fail-style calls skip TypeScript parsing.
const ERROR_KEY_PREFILTER = /\b(?:error|errorMessage|errorText|providerError|reason|message)\b|[a-zA-Z0-9_]Error\b|\b(?:fail|failRun|finishRetryAttempt)\s*\(/;

// Value-expression matchers used to decide whether a `reason` or `message` property reads an Error.
const ERROR_DOT_MESSAGE_RE = /\b(?:[a-zA-Z0-9_]*[Ee]rror|err|e|cause|failure)\b(?:\s+as\s+[^)]+)?\)?\s*\??\.\s*message\b/;
const STRING_OF_ERROR_RE =
  /\bString\s*\(\s*\(*\s*(?:[a-zA-Z0-9_]*[Ee]rror|err|e|cause|failure)\b|\bString\s*\([^)]*\b(?:[a-zA-Z0-9_]*[Ee]rror|err|e|cause|failure)\b/;
const ERROR_BINDING_NAME_RE = /^(?:error|err|errorText|message)$/;
const DOTTED_EVENT_KIND_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/;

interface MaskedCallSiteSpec { readonly file: string; readonly count: number; readonly summary: string }
interface WriterKey { readonly file: string; readonly owner: string; readonly field: string }
interface MaskedByRef { readonly file: string; readonly owner: string }
interface AllowedUnmaskedEntry extends WriterKey { readonly count: number; readonly reason: string; readonly maskedBy?: MaskedByRef }
interface KnownUnmaskedEntry extends WriterKey { readonly count: number; readonly note: string }
interface ObservedWriter extends WriterKey { readonly line: number; readonly masked: boolean }
interface ExtractedProp { readonly field: string; readonly value: ts.Expression; readonly propNode: ts.Node }
interface CensusDiff { readonly unknown: readonly string[]; readonly gone: readonly string[]; readonly countMismatches: readonly string[] }
type ScannedFunctionNode = ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression;

// The 18 maskedEventErrorText call sites across core production sources (excluding known-value-error-text.ts).
const MASKED_EVENT_ERROR_TEXT_SITES: readonly MaskedCallSiteSpec[] = [
  { file: "app-proof-drift-worker.ts", count: 2, summary: "runAppProofBundleDriftWorkerCycle failed-cycle run record error and summary error" },
  { file: "durable-task.ts", count: 1, summary: "runOmegaDurableTaskEpoch caught step error message saved to the failed step journal record" },
  { file: "evals.ts", count: 1, summary: "finishCase per-turn error text in eval.case.finished turns" },
  { file: "framework.ts", count: 2, summary: "model.stream.retracted metadata.reason and responseFromModelRoute fallbackFailures" },
  { file: "functional-api.ts", count: 1, summary: "task saveFunctionalTaskRecord failed task journal error" },
  { file: "harness-os/managed/agent-loop/nested-finding.ts", count: 2, summary: "nestedFindingFromRun and createNestedFindingObserver failed finding error" },
  { file: "harness-os/managed/agent-loop/nested-runtime.ts", count: 1, summary: "executeAndCommitNestedRun failed child checkpoint error" },
  { file: "harness-os/runtime/society-dispatch.ts", count: 3, summary: "createSocietyDispatch failLeaseForRetry and completeDispatch queue.fail error" },
  { file: "model-route-drift-worker.ts", count: 2, summary: "runModelRoutePolicyDriftWorkerCycle failed-cycle run record error and summary error" },
  { file: "online-eval-worker.ts", count: 2, summary: "runAgentReleaseOnlineEvalWorkerCycle failed-cycle run record error and summary error" },
  { file: "realtime.ts", count: 1, summary: "realtime.response.cancelled and realtime.response.failed event error" },
  { file: "runs.ts", count: 2, summary: "executeClaim durable run failure message passed to finishRetryAttempt and failRun, and the public fail entry's caller text" },
  { file: "runtime-memory-write-screen.ts", count: 1, summary: "putLearnedMemory MEMORY_WRITE_BLOCKED refusal reason on memory.write.rejected" },
  { file: "runtime.ts", count: 3, summary: "model.context_overflow.trimmed providerError, runRuntimeSessionDigests memory.write.failed error, and the failed journal record of a middleware-supplied tool result" },
  { file: "shell-background-jobs.ts", count: 1, summary: "launch rejected background job error" },
  { file: "streaming.ts", count: 1, summary: "modelStreamEventToJson error serializer" },
  { file: "subagents.ts", count: 2, summary: "startReserved failed session error and subagent.session_persist_failed event error" },
  { file: "workflow.ts", count: 3, summary: "state update errorText, executeWorkflow errorText, and runNode errorMessage" }
];

// Reviewed unmasked writers: closed labels, runtime-authored messages, in-memory stream events
// serialized through modelStreamEventToJson, non-event tool/memory state, or values masked by their sole caller.
const ALLOWED_UNMASKED: readonly AllowedUnmaskedEntry[] = [
  { file: "app-proof-drift-worker.ts", owner: "appProofDriftWorkerRunRecord", field: "error", count: 1, reason: "Run-record builder copies input.error; its sole error-bearing caller runAppProofBundleDriftWorkerCycle passes text masked through maskedEventErrorText.", maskedBy: { file: "app-proof-drift-worker.ts", owner: "runAppProofBundleDriftWorkerCycle" } },
  { file: "baseline-bash-tools.ts", owner: "createBaselineBashTools", field: "error", count: 1, reason: "Edit formatter stderr on tool return payload, not an event or durable store sink." },
  { file: "connectors/vercel.ts", owner: "projectDeployment", field: "errorMessage", count: 1, reason: "Projects Vercel deployment API response field onto tool output object." },
  { file: "connectors/wikipedia-arxiv.ts", owner: "parseArxivAtomFeed", field: "error", count: 1, reason: "Assigns structured arXiv error code object with no free-form error text." },
  { file: "deferred-trace-sink.ts", owner: "fail", field: "error", count: 1, reason: "Keeps the inner sink's caught write error on the in-memory pending item; settle rejects that caller's own record promise with it, with no event or store serialization." },
  { file: "deferred-trace-sink.ts", owner: "write", field: "fail#1", count: 2, reason: "Hands the inner sink's caught write error to the private fail method, which keeps it in memory only to reject the waiting record or flush call; nothing is written to an event or store." },
  { file: "durable-task-journal-store.ts", owner: "omegaDurableTaskJournalRecordToJson", field: "error", count: 1, reason: "Serializer copies the error field of a journal record already stored; text enters at the save sites with their own rows." },
  { file: "durable-task.ts", owner: "applyOmegaDurableTaskMemoryWriteStep", field: "error", count: 1, reason: "Holds runtime-authored leaseReview.summary rather than caught error text." },
  { file: "durable-task.ts", owner: "applyOmegaDurableTaskMemoryWriteThroughConsolidation", field: "error", count: 1, reason: "Holds runtime-authored consolidation status message rather than caught error text." },
  { file: "harness-os/process-queue/queue.ts", owner: "createWorkQueue", field: "fail#1", count: 2, reason: "Shared-log wrappers (the one-round-trip path for stores with appendIfCurrent, and the read-first path) delegate their own caller arguments to the wrapped queue; raw text enters at callers with their own rows." },
  { file: "model-route-drift-worker.ts", owner: "modelRoutePolicyDriftAlertDispatchRecord", field: "error", count: 1, reason: "stores status, error class and cause code only; no message or URL" },
  { file: "model-route-drift-worker.ts", owner: "modelRoutePolicyDriftWorkerRunRecord", field: "error", count: 1, reason: "Run-record builder copies input.error; its sole error-bearing caller runModelRoutePolicyDriftWorkerCycle passes text masked through maskedEventErrorText.", maskedBy: { file: "model-route-drift-worker.ts", owner: "runModelRoutePolicyDriftWorkerCycle" } },
  { file: "models.ts", owner: "accept", field: "error", count: 3, reason: "In-memory ModelStreamEvent; stored trace payloads serialize through modelStreamEventToJson." },
  { file: "named-team.ts", owner: "runNamedTeam", field: "error", count: 1, reason: "In-memory settlement box rethrown by settle without event or store serialization." },
  { file: "online-eval-worker.ts", owner: "onlineEvalWorkerRunRecord", field: "error", count: 1, reason: "Run-record builder copies input.error; its sole error-bearing caller runAgentReleaseOnlineEvalWorkerCycle passes text masked through maskedEventErrorText.", maskedBy: { file: "online-eval-worker.ts", owner: "runAgentReleaseOnlineEvalWorkerCycle" } },
  { file: "release-alerts.ts", owner: "a2aTrustRotationAlertDispatchRecord", field: "error", count: 1, reason: "stores status, error class and cause code only; no message or URL" },
  { file: "release-alerts.ts", owner: "alertDispatchRecord", field: "error", count: 1, reason: "stores status, error class and cause code only; no message or URL" },
  { file: "release-alerts.ts", owner: "appProofDriftAlertDispatchRecord", field: "error", count: 1, reason: "stores status, error class and cause code only; no message or URL" },
  { file: "release-alerts.ts", owner: "deploymentDriftAlertDispatchRecord", field: "error", count: 1, reason: "stores status, error class and cause code only; no message or URL" },
  { file: "release-alerts.ts", owner: "dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan", field: "error", count: 1, reason: "Runtime-authored sink-not-found message naming only the sink id." },
  { file: "release-alerts.ts", owner: "dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan", field: "error", count: 1, reason: "Runtime-authored sink-not-found message naming only the sink id." },
  { file: "release-alerts.ts", owner: "dispatchAgentReleaseScorecardAlertDeliveryPlan", field: "error", count: 1, reason: "Runtime-authored sink-not-found message naming only the sink id." },
  { file: "release-alerts.ts", owner: "dispatchAppProofBundleDriftAlertDeliveryPlan", field: "error", count: 1, reason: "Runtime-authored sink-not-found message naming only the sink id." },
  { file: "runs.ts", owner: "failRun", field: "error", count: 2, reason: "Internal dispatch callers pass maskedEventErrorText output or stopMessage; the public fail entry passes its caller text through maskedEventErrorText." },
  { file: "runs.ts", owner: "finishRetryAttempt", field: "error", count: 1, reason: "Sole caller executeClaim passes message masked through maskedEventErrorText.", maskedBy: { file: "runs.ts", owner: "executeClaim" } },
  { file: "runtime.ts", owner: "generateModelResponseOnce", field: "error", count: 1, reason: "In-memory synthetic ModelStreamEvent; stored consumers serialize through modelStreamEventToJson." },
  { file: "runtime.ts", owner: "runInvocation", field: "error", count: 7, reason: "Seven reviewed runtime writers: contract-readiness run.failed, in-memory model.stream.failed, media-denial journal save, two tool.finished sites pre-masked in tools.ts, stage label run.failed, and constant cleanupFailure run.failed." },
  { file: "runtime.ts", owner: "runInvocation", field: "verifierError", count: 1, reason: "Regex-validated error class and code token only, without free-form error text." },
  { file: "speech.ts", owner: "events", field: "errorMessage", count: 1, reason: "Runtime-authored unsupported-streaming message naming only the provider id." },
  { file: "streaming.ts", owner: "streamModelResponse", field: "error", count: 2, reason: "In-memory ModelStreamEvent; stored trace payloads serialize through modelStreamEventToJson while collectModelStream rethrows raw text." },
  { file: "structured-output-tool-strategy.ts", owner: "structuredOutputToolResponse", field: "error", count: 1, reason: "Schema validation repair feedback stored in run-local scope, not an event or durable store sink." },
  { file: "subagents.ts", owner: "finish", field: "error", count: 1, reason: "Session finish helper passthrough; raw caller in startReserved is tracked separately." },
  { file: "subagents.ts", owner: "refusedToolSession", field: "error", count: 1, reason: "Sole caller passes a closed depth or concurrency refusal code constant." },
  { file: "subagents.ts", owner: "subagentSessionRecordFromJson", field: "error", count: 1, reason: "Parser copies the error field of a session record already stored; text enters at the finish call sites with their own rows." },
  { file: "subagents.ts", owner: "sweepStaleSessions", field: "error", count: 1, reason: "Holds runtime sweep status reason rather than caught error text." },
  { file: "verified-task-tree-control.ts", owner: "mapUntilStopped", field: "fail#0", count: 1, reason: "Hands the caught Error to the in-memory task tree control, which aborts its AbortController and rethrows without serialization." },
  { file: "verified-task-tree.ts", owner: "runVerifiedTaskTree", field: "fail#0", count: 1, reason: "Hands the caught Error to the in-memory task tree control, which aborts its AbortController and rethrows without serialization." },
  { file: "workflow-loop-runtime.ts", owner: "workflowStopReason", field: "message", count: 1, reason: "Sole error-bearing path enters through executeWorkflow in workflow.ts, which masks error text with maskedEventErrorText.", maskedBy: { file: "workflow.ts", owner: "executeWorkflow" } },
  { file: "workflow.ts", owner: "runNode", field: "output.error", count: 1, reason: "stepErrorSummary carries only nodeId, kind, attempts, name, and code without error message text." },
  { file: "workflow.ts", owner: "executeWorkflow", field: "fail#0", count: 1, reason: "Propagates the first persistence rejection to the in-memory parent persistence latch without serialization." },
  { file: "workflow.ts", owner: "takeParentCommands", field: "error", count: 2, reason: "Constant string literal declared in takeParentCommands for parent command conflict." }
];

// Baseline ratchet of existing raw error-text writers across packages/core/src, kept separate from ALLOWED_UNMASKED.
const KNOWN_UNMASKED: readonly KnownUnmaskedEntry[] = [
  { file: "evals.ts", owner: "finishCase", field: "error", count: 1, note: "Unbatched: records raw run failure error text on eval.case.finished trace event." },
  { file: "harness-os/managed-sandbox/record-support.ts", owner: "buildRecord", field: "cleanupError", count: 1, note: "Unbatched: copies cleanupError onto the stored sandbox record; lifecycle.ts passes raw providerErrorMessage text through withState." },
  { file: "harness-os/managed-sandbox/record-support.ts", owner: "withState", field: "cleanupError", count: 1, note: "Unbatched: forwards caller cleanupError, which lifecycle.ts fills with raw providerErrorMessage text." },
  { file: "harness-os/sdk/define-agent-process.ts", owner: "finalize", field: "fail#1", count: 1, note: "Unbatched: forwards reason, which callers build from raw errorMessageOf text, to os.processes.fail, which stores it on the process record." },
  { file: "harness-os/managed/agent-loop/executor.ts", owner: "recordModelRetry", field: "reason", count: 1, note: "Unbatched: records raw sliced retry error message in model.retry trace event." },
  { file: "realtime.ts", owner: "error", field: "error", count: 1, note: "Unbatched: stores raw command failure message inside realtime.command.error payload." },
  { file: "realtime.ts", owner: "streamRealtimeMediaFrameSpeechInput", field: "error", count: 1, note: "Unbatched: yields raw caught error message in realtime.media_frame_speech_input.failed event." },
  { file: "remote-a2a-agent.ts", owner: "remoteA2aAgent", field: "error", count: 1, note: "Unbatched: hide strips only request header values, not registered known credential values." },
  { file: "runtime.ts", owner: "initialMessages", field: "recallError", count: 1, note: "Unbatched: records raw memory recall failure text captured in contexts.ts." },
  { file: "runtime.ts", owner: "modelBoundToolResult", field: "error", count: 1, note: "Unbatched: projectToolResultForModel applies regex redactSecretSpans only, not known-value masking." },
  { file: "runtime.ts", owner: "runAutomaticMemoryMaintenance", field: "error", count: 1, note: "Unbatched: records raw caught maintenance error on memory.write.failed trace event." },
  { file: "runtime.ts", owner: "runInvocation", field: "error", count: 1, note: "Unbatched: records raw caught memory persistence error on memory.write.failed trace event." },
  { file: "runtime.ts", owner: "traceMemoryScopeRefusal", field: "error", count: 1, note: "Unbatched: records raw error.message when error.code is MEMORY_SCOPE." },
  { file: "speech.ts", owner: "abort", field: "errorMessage", count: 1, note: "Unbatched: stores raw abort error.message on transcription session snapshot state." },
  { file: "speech.ts", owner: "events", field: "errorMessage", count: 1, note: "Unbatched: stores raw caught transcription stream error message on session snapshot state." },
  { file: "speech.ts", owner: "streamOmegaVoiceTurn", field: "error", count: 1, note: "Unbatched: yields raw caught error message in voice.turn.failed event." },
  { file: "subagents.ts", owner: "startReserved", field: "runnerError", count: 1, note: "Unbatched: traced masks only command, cwd, and args under traceValueFree, not known credential values." },
  { file: "workflow.ts", owner: "executeWorkflow", field: "deliberationRecordError", count: 1, note: "Unbatched: records raw deliberation recorder error message on workflow.failed trace event." }
];

function productionSources(directory: string): Map<string, string> {
  const sources = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (!/^(?:node_modules|dist|__tests__|__fixtures__|fixtures?)$/.test(entry.name)) walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".ts") || /\.(?:test|spec|d|fixture|child)\.ts$/.test(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      sources.set(relative(directory, fullPath).split(sep).join(posix.sep), readFileSync(fullPath, "utf8"));
    }
  };
  walk(directory);
  return sources;
}

const parseSource = (file: string, source: string): ts.SourceFile =>
  ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

const lineOf = (sf: ts.SourceFile, node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

const keyString = (entry: WriterKey): string => `${entry.file} | ${entry.owner} | ${entry.field}`;

const propertyNameText = (name: ts.PropertyName): string | undefined =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) ? name.text : undefined;

const isFunctionNode = (node: ts.Node): node is ScannedFunctionNode =>
  ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node);

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isNonNullExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function isConstantLiteral(expr: ts.Expression): boolean {
  const u = unwrapExpr(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) || ts.isNumericLiteral(u)) return true;
  return ts.isPrefixUnaryExpression(u) && (u.operator === ts.SyntaxKind.PlusToken || u.operator === ts.SyntaxKind.MinusToken) && ts.isNumericLiteral(u.operand);
}

function ownerName(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node) && node.name !== undefined) return node.name.text;
  if (ts.isMethodDeclaration(node) && (ts.isClassDeclaration(node.parent) || ts.isClassExpression(node.parent))) {
    return propertyNameText(node.name);
  }
  return undefined;
}

function enclosingOwner(node: ts.Node): string {
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    const name = ownerName(cur);
    if (name !== undefined) return name;
  }
  return "<module>";
}

function extractDottedKindLabel(expr: ts.Expression): string | undefined {
  const u = unwrapExpr(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return DOTTED_EVENT_KIND_RE.test(u.text) ? u.text : undefined;
  if (ts.isConditionalExpression(u)) {
    const left = extractDottedKindLabel(u.whenTrue);
    const right = extractDottedKindLabel(u.whenFalse);
    if (left !== undefined && right !== undefined) return `${left}|${right}`;
  }
  return undefined;
}

function objectKindLiteral(obj: ts.ObjectLiteralExpression): string | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && propertyNameText(prop.name) === "kind") return extractDottedKindLabel(prop.initializer);
  }
  return undefined;
}

function extractObjectLiterals(expr: ts.Expression, depth = 0): ts.ObjectLiteralExpression[] {
  if (depth > 4) return [];
  const u = unwrapExpr(expr);
  if (ts.isObjectLiteralExpression(u)) return [u];
  if (ts.isConditionalExpression(u)) {
    return [...extractObjectLiterals(u.whenTrue, depth + 1), ...extractObjectLiterals(u.whenFalse, depth + 1)];
  }
  if (
    ts.isBinaryExpression(u) &&
    (u.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      u.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    return [...extractObjectLiterals(u.left, depth + 1), ...extractObjectLiterals(u.right, depth + 1)];
  }
  // Unwrap helper calls whose first argument is an object literal (such as cleanObject or claimFenced).
  if (ts.isCallExpression(u) && ts.isIdentifier(unwrapExpr(u.expression))) {
    const firstArg = u.arguments[0];
    if (firstArg !== undefined && !ts.isSpreadElement(firstArg)) return extractObjectLiterals(firstArg, depth + 1);
  }
  return [];
}

function collectReturnedObjectLiterals(fn: ScannedFunctionNode): ts.ObjectLiteralExpression[] {
  const body = fn.body;
  if (body === undefined) return [];
  if (!ts.isBlock(body)) return extractObjectLiterals(body);
  const results: ts.ObjectLiteralExpression[] = [];
  const walk = (node: ts.Node): void => {
    if (node !== body && isFunctionNode(node)) return;
    if (ts.isReturnStatement(node) && node.expression !== undefined) results.push(...extractObjectLiterals(node.expression));
    ts.forEachChild(node, walk);
  };
  walk(body);
  return results;
}

function typeNameEndsWith(typeNode: ts.TypeNode | undefined, suffix: string): boolean {
  if (typeNode === undefined) return false;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text;
    if (name.endsWith(suffix)) return true;
    if (name === "Promise") return typeNameEndsWith(typeNode.typeArguments?.[0], suffix);
  }
  return ts.isUnionTypeNode(typeNode) && typeNode.types.some((member) => typeNameEndsWith(member, suffix));
}

/** True for a `FooRecord` type (or a Promise or union holding one), excluding the `Record<K, V>` utility type. */
function namesDomainRecordType(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return false;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text;
    if (name === "Promise") return namesDomainRecordType(typeNode.typeArguments?.[0]);
    return name !== "Record" && name.endsWith("Record");
  }
  return ts.isUnionTypeNode(typeNode) && typeNode.types.some((member) => namesDomainRecordType(member));
}

function isErrorLikeTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return false;
  if (typeNode.kind === ts.SyntaxKind.UnknownKeyword) return true;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    return typeNode.typeName.text === "Error" || typeNode.typeName.text.endsWith("Error");
  }
  return ts.isUnionTypeNode(typeNode) && typeNode.types.some((member) => isErrorLikeTypeNode(member));
}

function identifierFromErrorSource(usageNode: ts.Node, varName: string, sf: ts.SourceFile, depth: number): boolean {
  const usagePos = usageNode.getStart(sf);
  for (let cur: ts.Node | undefined = usageNode.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isCatchClause(cur)) {
      const catchName = cur.variableDeclaration?.name;
      if (catchName !== undefined && ts.isIdentifier(catchName) && catchName.text === varName) return true;
    }
    if (ts.isBlock(cur) || ts.isCaseClause(cur) || ts.isSourceFile(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.getStart(sf) >= usagePos) break;
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || decl.name.text !== varName) continue;
          return decl.initializer !== undefined && depth < 2 ? readsErrorExpression(decl.initializer, sf, depth + 1) : false;
        }
      }
    }
    if (isFunctionNode(cur)) {
      const matched = cur.parameters.find((param) => ts.isIdentifier(param.name) && param.name.text === varName);
      if (matched !== undefined) return isErrorLikeTypeNode(matched.type);
    }
  }
  return false;
}

/**
 * Returns true when an expression bound to `reason` or `message` reads from an Error:
 * its text accesses `.message` on an error-like identifier, coerces one via `String(...)`,
 * or names an error-like binding declared by a catch clause or an unknown/Error parameter.
 */
function readsErrorExpression(expr: ts.Expression, sf: ts.SourceFile, depth = 0): boolean {
  const text = expr.getText(sf);
  if (ERROR_DOT_MESSAGE_RE.test(text) || STRING_OF_ERROR_RE.test(text)) return true;
  const u = unwrapExpr(expr);
  if (ts.isCallExpression(u) && depth < 2) {
    const callee = unwrapExpr(u.expression);
    const arg0 = u.arguments[0];
    if (ts.isIdentifier(callee) && MASK_HELPERS.has(callee.text) && arg0 !== undefined && !ts.isSpreadElement(arg0)) {
      return readsErrorExpression(arg0, sf, depth + 1);
    }
  }
  return ts.isIdentifier(u) && ERROR_BINDING_NAME_RE.test(u.text) && identifierFromErrorSource(u, u.text, sf, depth);
}

function isParameterBinding(usageNode: ts.Node, varName: string, sf: ts.SourceFile): boolean {
  const usagePos = usageNode.getStart(sf);
  for (let cur: ts.Node | undefined = usageNode.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isCatchClause(cur)) {
      const catchName = cur.variableDeclaration?.name;
      if (catchName !== undefined && ts.isIdentifier(catchName) && catchName.text === varName) return false;
    }
    if (ts.isBlock(cur) || ts.isCaseClause(cur) || ts.isSourceFile(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.getStart(sf) >= usagePos) break;
        if (!ts.isVariableStatement(stmt)) continue;
        if (stmt.declarationList.declarations.some((decl) => ts.isIdentifier(decl.name) && decl.name.text === varName)) return false;
      }
    }
    if (isFunctionNode(cur) && cur.parameters.some((param) => ts.isIdentifier(param.name) && param.name.text === varName)) return true;
  }
  return false;
}

/**
 * Returns true when a positional call argument carries error text: it reads an Error, or it forwards a
 * caller-supplied parameter named `error`, `err`, `errorText`, `errorMessage`, `message`, or `reason`,
 * or such a field of a parameter (`outcome.error`). Destructured parameters and locals built by
 * non-masking helper calls are outside this shape.
 */
function forwardsErrorText(arg: ts.Expression, sf: ts.SourceFile): boolean {
  const u = unwrapExpr(arg);
  if (isConstantLiteral(u) || ts.isObjectLiteralExpression(u) || ts.isArrowFunction(u) || ts.isFunctionExpression(u)) return false;
  if (readsErrorExpression(arg, sf)) return true;
  if (ts.isIdentifier(u)) return FORWARDED_ERROR_NAME_RE.test(u.text) && isParameterBinding(u, u.text, sf);
  if (ts.isPropertyAccessExpression(u) && FORWARDED_ERROR_NAME_RE.test(u.name.text)) {
    let root: ts.Expression = u.expression;
    while (ts.isPropertyAccessExpression(root)) root = root.expression;
    return ts.isIdentifier(root) && isParameterBinding(root, root.text, sf);
  }
  return false;
}

function matchesErrorKey(key: string, value: ts.Expression, sf: ts.SourceFile): boolean {
  if (key === "error" || key === "errorMessage" || key === "errorText" || key === "providerError" || (key.length > 5 && key.endsWith("Error"))) {
    return true;
  }
  return (key === "reason" || key === "message") && readsErrorExpression(value, sf);
}

function collectObjectProperties(
  obj: ts.ObjectLiteralExpression,
  predicate: (key: string, value: ts.Expression) => boolean,
  includeData: boolean
): ExtractedProp[] {
  const out: ExtractedProp[] = [];
  const visitObj = (target: ts.ObjectLiteralExpression): void => {
    for (const prop of target.properties) {
      if (ts.isSpreadAssignment(prop)) {
        for (const spreadObj of extractObjectLiterals(prop.expression)) visitObj(spreadObj);
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        if (predicate(prop.name.text, prop.name)) out.push({ field: prop.name.text, value: prop.name, propNode: prop });
      } else if (ts.isPropertyAssignment(prop)) {
        const key = propertyNameText(prop.name);
        if (key === undefined) continue;
        if (predicate(key, prop.initializer)) out.push({ field: key, value: prop.initializer, propNode: prop });
        else if (key === "data" && includeData) {
          for (const dataObj of extractObjectLiterals(prop.initializer)) visitObj(dataObj);
        }
      }
    }
  };
  visitObj(obj);
  return out;
}

/** Finds `key: <expr>.map(callback)` properties of an object literal, through spreads and nested `data` objects. */
function collectMapHolders(obj: ts.ObjectLiteralExpression): { readonly key: string; readonly mapper: ScannedFunctionNode }[] {
  const out: { readonly key: string; readonly mapper: ScannedFunctionNode }[] = [];
  const visitObj = (target: ts.ObjectLiteralExpression): void => {
    for (const prop of target.properties) {
      if (ts.isSpreadAssignment(prop)) {
        for (const spreadObj of extractObjectLiterals(prop.expression)) visitObj(spreadObj);
        continue;
      }
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = propertyNameText(prop.name);
      if (key === undefined) continue;
      const init = unwrapExpr(prop.initializer);
      if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(unwrapExpr(init.expression))) {
        const access = unwrapExpr(init.expression) as ts.PropertyAccessExpression;
        const mapperArg = init.arguments[0];
        const mapper = mapperArg === undefined || ts.isSpreadElement(mapperArg) ? undefined : unwrapExpr(mapperArg);
        if (access.name.text === "map" && mapper !== undefined && (ts.isArrowFunction(mapper) || ts.isFunctionExpression(mapper))) {
          out.push({ key, mapper });
          continue;
        }
      }
      if (key === "data") for (const dataObj of extractObjectLiterals(prop.initializer)) visitObj(dataObj);
    }
  };
  visitObj(obj);
  return out;
}

function isMaskHelperCall(node: ts.CallExpression): boolean {
  const callee = unwrapExpr(node.expression);
  if (ts.isIdentifier(callee)) return MASK_HELPERS.has(callee.text);
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "map") {
    const mapper = node.arguments[0];
    if (mapper !== undefined && !ts.isSpreadElement(mapper)) {
      const expr = unwrapExpr(mapper);
      return ts.isIdentifier(expr) && MASK_HELPERS.has(expr.text);
    }
  }
  return false;
}

function isDirectMasked(expr: ts.Expression, selfVarName: string | undefined = undefined, selfInitIsConstant = false): boolean {
  const u = unwrapExpr(expr);
  if (ts.isCallExpression(u)) {
    if (isMaskHelperCall(u)) return true;
    const callee = unwrapExpr(u.expression);
    if (ts.isIdentifier(callee) && callee.text === "toolErrorForTrace") {
      const arg0 = u.arguments[0];
      if (arg0 !== undefined && !ts.isSpreadElement(arg0)) return isDirectMasked(arg0, selfVarName, selfInitIsConstant);
    }
    if (ts.isPropertyAccessExpression(callee) && MASK_PRESERVING_METHODS.has(callee.name.text)) {
      return isDirectMasked(callee.expression, selfVarName, selfInitIsConstant);
    }
  }
  if (ts.isTemplateExpression(u)) {
    return u.templateSpans.length > 0 && u.templateSpans.every((span) => isDirectMasked(span.expression, selfVarName, selfInitIsConstant));
  }
  if (
    ts.isBinaryExpression(u) &&
    (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || u.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    const rightU = unwrapExpr(u.right);
    const rightSafe =
      isConstantLiteral(rightU) || (selfVarName !== undefined && selfInitIsConstant && ts.isIdentifier(rightU) && rightU.text === selfVarName);
    return isDirectMasked(u.left, selfVarName, selfInitIsConstant) && (rightSafe || isDirectMasked(u.right, selfVarName, selfInitIsConstant));
  }
  if (ts.isConditionalExpression(u)) {
    const trueMasked = isDirectMasked(u.whenTrue, selfVarName, selfInitIsConstant);
    const falseMasked = isDirectMasked(u.whenFalse, selfVarName, selfInitIsConstant);
    return (trueMasked && (falseMasked || isConstantLiteral(u.whenFalse))) || (falseMasked && isConstantLiteral(u.whenTrue));
  }
  return false;
}

const isDirectMaskedToolResultCall = (expr: ts.Expression): boolean => {
  const u = unwrapExpr(expr);
  return ts.isCallExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "maskedToolResult";
};

function collectAssignmentsInRange(
  container: ts.Node,
  varName: string,
  afterPos: number,
  beforePos: number,
  sf: ts.SourceFile
): ts.Expression[] {
  const rhsList: ts.Expression[] = [];
  const walk = (node: ts.Node): void => {
    const start = node.getStart(sf);
    if (start >= beforePos || node.end <= afterPos || (node !== container && isFunctionNode(node))) return;
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      node.left.text === varName &&
      start > afterPos &&
      start < beforePos
    ) {
      rhsList.push(node.right);
    }
    ts.forEachChild(node, walk);
  };
  walk(container);
  return rhsList;
}

function resolveIdentifierMasked(usageNode: ts.Node, varName: string, sf: ts.SourceFile, requireToolResult: boolean): boolean {
  const usagePos = usageNode.getStart(sf);
  for (let cur: ts.Node | undefined = usageNode.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isCatchClause(cur)) {
      const catchName = cur.variableDeclaration?.name;
      if (catchName !== undefined && ts.isIdentifier(catchName) && catchName.text === varName) return false;
    }
    if (ts.isBlock(cur) || ts.isCaseClause(cur) || ts.isSourceFile(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.getStart(sf) >= usagePos) break;
        if (!ts.isVariableStatement(stmt)) continue;
        const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || decl.name.text !== varName) continue;
          const init = decl.initializer;
          const initIsConstant = init === undefined || isConstantLiteral(init);
          const initMasked = init !== undefined && (requireToolResult ? isDirectMaskedToolResultCall(init) : isDirectMasked(init));
          if (isConst) return initMasked;
          const assignments = collectAssignmentsInRange(cur, varName, decl.end, usagePos, sf);
          if (assignments.length === 0) return initMasked;
          if (!initMasked && !initIsConstant) return false;
          return assignments.every((rhs) =>
            requireToolResult ? isDirectMaskedToolResultCall(rhs) : isDirectMasked(rhs, varName, initIsConstant)
          );
        }
      }
    }
    if (isFunctionNode(cur) && cur.parameters.some((param) => ts.isIdentifier(param.name) && param.name.text === varName)) return false;
  }
  return false;
}

function isMasked(expr: ts.Expression, sf: ts.SourceFile): boolean {
  if (isDirectMasked(expr)) return true;
  const u = unwrapExpr(expr);
  if (ts.isIdentifier(u)) return resolveIdentifierMasked(u, u.text, sf, false);
  if (ts.isPropertyAccessExpression(u) && u.name.text === "error" && ts.isIdentifier(u.expression)) {
    return resolveIdentifierMasked(u.expression, u.expression.text, sf, true);
  }
  return false;
}

function isTypePosition(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (
      ts.isTypeNode(cur) ||
      ts.isImportDeclaration(cur) ||
      ts.isExportDeclaration(cur) ||
      ts.isImportSpecifier(cur) ||
      ts.isExportSpecifier(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isInterfaceDeclaration(cur)
    ) {
      return true;
    }
  }
  return false;
}

function scanMaskedEventErrorTextSites(sources: ReadonlyMap<string, string>): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const [file, source] of sources) {
    if (file === MASK_HELPER_FILE || !source.includes(MASK_HELPER_NAME)) continue;
    const sf = parseSource(file, source);
    const lines: number[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === MASK_HELPER_NAME && !isTypePosition(node)) {
        const parent = node.parent;
        const isPropKey =
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isPropertyAccessExpression(parent) && parent.name === node);
        if (!isPropKey) lines.push(lineOf(sf, node));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (lines.length > 0) found.set(file, lines);
  }
  return found;
}

/**
 * Scans production sources for error-text writers across eight sink shapes:
 *   1. Object literals with a dotted string-literal `kind`, checking own
 *      properties and any nested `data` object literal for an error key.
 *   2. Trace and event calls (`traceEvent`, `withTraceEventDetail`, `*.trace`,
 *      and dotted-kind `*.record` / `*.emit`) with object-literal payloads.
 *   3. Object-literal (and callback-returned object-literal) arguments to
 *      `.save(`, `.update(`, `.fail(`, and `.finish(` calls.
 *   4. `stopReason` object literals (including `*StopReason`-typed literals)
 *      with `message`, and `output` object literals with `error`.
 *   5. Assignments `<expr>.error = ...` and `<expr>.errorMessage = ...`.
 *   6. Positional arguments to a `.fail(`, `.failRun(`, or `.finishRetryAttempt(`
 *      method call that read an Error, or that forward a caller parameter named
 *      like error text (or such a field of a parameter, as in `outcome.error`).
 *   7. Object-literal arguments to a call whose name ends in `Record` (such as `save*Record(`),
 *      and object literals returned by a named function declared to return a
 *      `*Record` type other than the `Record<K, V>` utility, or a `*Finding` type. When such a function carries an error key,
 *      object-literal arguments to calls of it in the same file count too. One
 *      nested object level is checked, giving fields such as `summary.error`.
 *   8. Object literals returned by a `.map(` callback whose result fills a field
 *      of an object that shapes 1 to 3 or 7 scan, giving fields such as `turns[].error`.
 *
 * Shapes 6 to 8 run after shapes 1 to 5 and skip any property those already
 * recorded, so each written property maps to one row.
 *
 * Constant strings and numbers are skipped. Mask status is derived from
 * masking helper calls and local `const`/`let` bindings in the same function.
 */
function scanErrorWriters(sources: ReadonlyMap<string, string>): ObservedWriter[] {
  const writers: ObservedWriter[] = [];

  for (const [file, source] of sources) {
    if (!ERROR_KEY_PREFILTER.test(source)) continue;
    const sf = parseSource(file, source);
    const seen = new Set<string>();
    const errorKeyMatch = (key: string, value: ts.Expression): boolean => matchesErrorKey(key, value, sf);

    const record = (field: string, value: ts.Expression, propNode: ts.Node): void => {
      if (isConstantLiteral(value)) return;
      const dedupeKey = `${propNode.getStart(sf)}:${field}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      writers.push({ file, owner: enclosingOwner(propNode), field, line: lineOf(sf, propNode), masked: isMasked(value, sf) });
    };

    const sinkObjects: ts.ObjectLiteralExpression[] = [];
    const recordObject = (obj: ts.ObjectLiteralExpression, includeData: boolean): void => {
      sinkObjects.push(obj);
      for (const prop of collectObjectProperties(obj, errorKeyMatch, includeData)) record(prop.field, prop.value, prop.propNode);
    };

    const recordStopReason = (obj: ts.ObjectLiteralExpression, prefix: string): void => {
      for (const prop of collectObjectProperties(obj, (key) => key === "message", false)) {
        record(prefix === "" ? prop.field : `${prefix}.${prop.field}`, prop.value, prop.propNode);
      }
    };

    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node) && objectKindLiteral(node) !== undefined) recordObject(node, true);

      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression);
        if (ts.isIdentifier(callee)) {
          if (callee.text === "traceEvent" && node.arguments.length >= 4) {
            const dataArg = node.arguments[3];
            if (dataArg !== undefined && !ts.isSpreadElement(dataArg)) {
              for (const obj of extractObjectLiterals(dataArg)) recordObject(obj, false);
            }
          } else if (callee.text === "withTraceEventDetail" && node.arguments.length >= 2) {
            const builderArg = node.arguments[1];
            if (builderArg !== undefined && !ts.isSpreadElement(builderArg)) {
              const builder = unwrapExpr(builderArg);
              if (ts.isArrowFunction(builder) || ts.isFunctionExpression(builder)) {
                for (const obj of collectReturnedObjectLiterals(builder)) recordObject(obj, false);
              }
            }
          }
        } else if (ts.isPropertyAccessExpression(callee)) {
          const method = callee.name.text;
          if (method === "trace") {
            for (const arg of node.arguments) {
              if (!ts.isSpreadElement(arg)) for (const obj of extractObjectLiterals(arg)) recordObject(obj, true);
            }
          } else if (method === "record" || method === "emit") {
            for (let i = 0; i + 1 < node.arguments.length; i += 1) {
              const kindArg = node.arguments[i];
              const payloadArg = node.arguments[i + 1];
              if (
                kindArg === undefined || payloadArg === undefined ||
                ts.isSpreadElement(kindArg) || ts.isSpreadElement(payloadArg) ||
                extractDottedKindLabel(kindArg) === undefined
              ) continue;
              for (const obj of extractObjectLiterals(payloadArg)) recordObject(obj, true);
            }
          } else if (STORE_SINK_METHODS.has(method)) {
            for (const arg of node.arguments) {
              if (ts.isSpreadElement(arg)) continue;
              const u = unwrapExpr(arg);
              const objs = ts.isArrowFunction(u) || ts.isFunctionExpression(u)
                ? collectReturnedObjectLiterals(u)
                : extractObjectLiterals(arg);
              for (const obj of objs) recordObject(obj, false);
            }
          }
        }
      }

      if (ts.isPropertyAssignment(node)) {
        const key = propertyNameText(node.name);
        if (key === "stopReason") {
          for (const obj of extractObjectLiterals(node.initializer)) recordStopReason(obj, "stopReason");
        } else if (key === "output") {
          for (const obj of extractObjectLiterals(node.initializer)) {
            for (const prop of collectObjectProperties(obj, (k) => k === "error", false)) record(`output.${prop.field}`, prop.value, prop.propNode);
          }
        }
      }
      if (isFunctionNode(node) && node.body !== undefined && typeNameEndsWith(node.type, "StopReason")) {
        for (const obj of collectReturnedObjectLiterals(node)) recordStopReason(obj, "");
      }
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined && typeNameEndsWith(node.type, "StopReason")) {
        for (const obj of extractObjectLiterals(node.initializer)) recordStopReason(obj, "");
      }
      if ((ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) && typeNameEndsWith(node.type, "StopReason")) {
        for (const obj of extractObjectLiterals(node.expression)) recordStopReason(obj, "");
      }

      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = unwrapExpr(node.left);
        if (ts.isPropertyAccessExpression(left) && (left.name.text === "error" || left.name.text === "errorMessage")) {
          record(left.name.text, node.right, node);
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);

    // Second pass for shapes 6 to 8. A property already recorded by shapes 1 to 5 keeps its first row.
    const recordedPositions = new Set([...seen].map((entry) => entry.slice(0, entry.indexOf(":"))));
    const recordLate = (field: string, value: ts.Expression, propNode: ts.Node): void => {
      const position = String(propNode.getStart(sf));
      const u = unwrapExpr(value);
      if (recordedPositions.has(position) || (ts.isIdentifier(u) && u.text === "undefined") || u.kind === ts.SyntaxKind.NullKeyword) return;
      recordedPositions.add(position);
      record(field, value, propNode);
    };
    const recordMappedFields = (obj: ts.ObjectLiteralExpression): void => {
      for (const { key, mapper } of collectMapHolders(obj)) {
        for (const returned of collectReturnedObjectLiterals(mapper)) recordNested(returned, `${key}[].`, 1);
      }
    };
    const recordNested = (obj: ts.ObjectLiteralExpression, prefix: string, depth: number): void => {
      for (const prop of collectObjectProperties(obj, errorKeyMatch, false)) recordLate(`${prefix}${prop.field}`, prop.value, prop.propNode);
      if (depth >= 1) return;
      recordMappedFields(obj);
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = propertyNameText(prop.name);
        if (key === undefined || matchesErrorKey(key, prop.initializer, sf)) continue;
        for (const inner of extractObjectLiterals(prop.initializer)) recordNested(inner, `${prefix}${key}.`, depth + 1);
      }
    };

    // Shape 8 for objects that shapes 1 to 3 treat as sinks.
    for (const obj of sinkObjects) recordMappedFields(obj);

    // Shape 7 builders: named functions declared to return a `*Record` or `*Finding` value whose returned
    // object literal carries an error key.
    const builders = new Map<string, ts.ObjectLiteralExpression[]>();
    const findBuilders = (node: ts.Node): void => {
      if (
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined &&
        (namesDomainRecordType(node.type) || typeNameEndsWith(node.type, "Finding"))
      ) {
        const name = ownerName(node) ?? (node.name !== undefined ? propertyNameText(node.name) : undefined);
        const returned = collectReturnedObjectLiterals(node);
        if (name !== undefined && returned.some((obj) => collectObjectProperties(obj, errorKeyMatch, false).length > 0)) {
          builders.set(name, [...(builders.get(name) ?? []), ...returned]);
        }
      }
      ts.forEachChild(node, findBuilders);
    };
    findBuilders(sf);
    for (const returned of builders.values()) for (const obj of returned) recordNested(obj, "", 0);

    const lateVisit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression);
        // Shape 6: positional error text handed to a fail-style method.
        if (ts.isPropertyAccessExpression(callee) && FAIL_CALL_METHODS.has(callee.name.text)) {
          node.arguments.forEach((arg, index) => {
            if (!ts.isSpreadElement(arg) && forwardsErrorText(arg, sf)) recordLate(`${callee.name.text}#${index}`, arg, arg);
          });
        }
        // Shape 7: object literal arguments to a record builder.
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
        if (name !== undefined && (RECORD_BUILDER_RE.test(name) || builders.has(name))) {
          for (const arg of node.arguments) {
            if (!ts.isSpreadElement(arg)) for (const obj of extractObjectLiterals(arg)) recordNested(obj, "", 0);
          }
        }
      }
      ts.forEachChild(node, lateVisit);
    };
    lateVisit(sf);
  }

  return writers;
}

function diffMaskedCallSites(
  found: ReadonlyMap<string, readonly number[]>,
  expected: readonly MaskedCallSiteSpec[] = MASKED_EVENT_ERROR_TEXT_SITES
): string[] {
  const mismatches: string[] = [];
  const expectedMap = new Map(expected.map((entry) => [entry.file, entry.count]));
  for (const file of [...new Set<string>([...expectedMap.keys(), ...found.keys()])].sort()) {
    const exp = expectedMap.get(file) ?? 0;
    const actualLines = found.get(file) ?? [];
    if (actualLines.length !== exp) {
      mismatches.push(`${file}: expected ${exp}, found ${actualLines.length} (lines: ${actualLines.join(", ") || "none"})`);
    }
  }
  return mismatches;
}

function diffUnmaskedWriters(
  observed: readonly ObservedWriter[],
  allowed: readonly AllowedUnmaskedEntry[] = ALLOWED_UNMASKED,
  known: readonly KnownUnmaskedEntry[] = KNOWN_UNMASKED
): CensusDiff {
  const expected = new Map<string, number>();
  for (const entry of [...allowed, ...known]) {
    const key = keyString(entry);
    expected.set(key, (expected.get(key) ?? 0) + entry.count);
  }

  const grouped = new Map<string, ObservedWriter[]>();
  for (const item of observed) {
    if (item.masked) continue;
    const key = keyString(item);
    const list = grouped.get(key) ?? [];
    list.push(item);
    grouped.set(key, list);
  }

  const unknown: string[] = [];
  const gone: string[] = [];
  const countMismatches: string[] = [];
  for (const [key, items] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const exp = expected.get(key);
    const lines = items.map((item) => item.line).join(", ");
    if (exp === undefined) unknown.push(`${key} (count=${items.length}, lines=${lines})`);
    else if (items.length !== exp) countMismatches.push(`${key}: expected ${exp}, found ${items.length} (lines=${lines})`);
  }
  for (const [key, exp] of [...expected.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!grouped.has(key)) gone.push(`${key} (expected count=${exp})`);
  }
  return { unknown, gone, countMismatches };
}

function findOwnerBody(sf: ts.SourceFile, owner: string): ts.Node | undefined {
  let matched: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (matched !== undefined) return;
    if (ownerName(node) === owner && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined) {
      matched = node.body;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return matched;
}

function bodyContainsMaskCall(root: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && isMaskHelperCall(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function verifyMaskedByEntries(
  sources: ReadonlyMap<string, string>,
  entries: readonly AllowedUnmaskedEntry[] = ALLOWED_UNMASKED
): string[] {
  const failures: string[] = [];
  const parsedCache = new Map<string, ts.SourceFile>();
  for (const entry of entries) {
    if (entry.maskedBy === undefined) continue;
    const { file, owner } = entry.maskedBy;
    const source = sources.get(file);
    if (source === undefined) {
      failures.push(`${keyString(entry)}: maskedBy file "${file}" is missing`);
      continue;
    }
    let sf = parsedCache.get(file);
    if (sf === undefined) {
      sf = parseSource(file, source);
      parsedCache.set(file, sf);
    }
    const body = findOwnerBody(sf, owner);
    if (body === undefined) failures.push(`${keyString(entry)}: maskedBy owner "${owner}" not found in ${file}`);
    else if (!bodyContainsMaskCall(body)) failures.push(`${keyString(entry)}: maskedBy owner "${owner}" in ${file} has no masking call`);
  }
  return failures;
}

describe("event error text masking census", () => {
  let coreSources: ReadonlyMap<string, string> = new Map();
  let coreWriters: readonly ObservedWriter[] = [];

  beforeAll(() => {
    coreSources = productionSources(CORE_SRC);
    coreWriters = scanErrorWriters(coreSources);
  }, 120_000); // whole-tree TypeScript scan across packages/core/src; vitest default timeout is 5 s

  it("counts all 31 maskedEventErrorText sites in core production sources", () => {
    expect(MASKED_EVENT_ERROR_TEXT_SITES.reduce((sum, entry) => sum + entry.count, 0)).toBe(31);
    const mismatches = diffMaskedCallSites(scanMaskedEventErrorTextSites(coreSources));
    expect(mismatches, `maskedEventErrorText site drift:\n${mismatches.join("\n")}`).toEqual([]);
  });

  it("accounts for every unmasked error writer in core production sources", () => {
    const allowedKeys = new Set<string>();
    const knownKeys = new Set<string>();
    const duplicates: string[] = [];

    for (const entry of ALLOWED_UNMASKED) {
      expect(entry.count).toBeGreaterThanOrEqual(1);
      expect(entry.reason.trim().length).toBeGreaterThan(0);
      const key = keyString(entry);
      if (allowedKeys.has(key)) duplicates.push(`ALLOWED_UNMASKED: ${key}`);
      allowedKeys.add(key);
    }
    for (const entry of KNOWN_UNMASKED) {
      expect(entry.count).toBeGreaterThanOrEqual(1);
      expect(entry.note.trim().length).toBeGreaterThan(0);
      const key = keyString(entry);
      if (knownKeys.has(key)) duplicates.push(`KNOWN_UNMASKED: ${key}`);
      knownKeys.add(key);
    }
    expect(duplicates, `duplicate table entries:\n${duplicates.join("\n")}`).toEqual([]);

    const diff = diffUnmaskedWriters(coreWriters);
    expect(diff.unknown, `unlisted unmasked writers:\n${diff.unknown.join("\n")}`).toEqual([]);
    expect(diff.gone, `stale exception rows:\n${diff.gone.join("\n")}`).toEqual([]);
    expect(diff.countMismatches, `exception count drift:\n${diff.countMismatches.join("\n")}`).toEqual([]);
  });

  it("verifies every maskedBy caller exists and invokes a masking helper", () => {
    const failures = verifyMaskedByEntries(coreSources);
    expect(failures, `maskedBy verification failed:\n${failures.join("\n")}`).toEqual([]);
  });

  it("classifies masked and unmasked synthetic writers across all eight sink shapes", () => {
    const cases: readonly { readonly name: string; readonly source: string; readonly field: string; readonly masked: boolean }[] = [
      { name: "dotted event unmasked", field: "reason", masked: false, source: `function f(err: Error) { return { kind: "run.failed", data: { reason: err.message } }; }` },
      { name: "dotted event masked", field: "reason", masked: true, source: `function f(err: Error) { return { kind: "run.failed", data: { reason: maskedEventErrorText(err.message) } }; }` },
      { name: "this.trace unmasked", field: "error", masked: false, source: `class C { run(err: Error) { this.trace("step.failed", { data: { error: err.message } }); } }` },
      { name: "traceEvent masked via const", field: "error", masked: true, source: `function f(t: string, r: string, err: Error) { const msg = maskedErrorText(err); return traceEvent(t, r, "run.failed", { error: msg }); }` },
      { name: "store.save unmasked", field: "error", masked: false, source: `async function f(store: { save: (x: unknown) => Promise<void> }, err: Error) { await store.save({ error: err.message }); }` },
      { name: "store.fail masked", field: "error", masked: true, source: `async function f(store: { fail: (x: unknown) => Promise<void> }, err: Error) { await store.fail({ error: maskedToolErrorText(err) }); }` },
      { name: "store.update callback maskedToolResult", field: "error", masked: true, source: `async function f(store: { update: (fn: () => unknown) => Promise<void> }, raw: { error?: string }) { const res = maskedToolResult(raw); await store.update(() => ({ error: res.error })); }` },
      { name: "stopReason unmasked", field: "stopReason.message", masked: false, source: `function f(err: Error) { return { stopReason: { kind: "failed", message: err.message } }; }` },
      { name: "stopReason masked", field: "stopReason.message", masked: true, source: `function f(err: Error) { return { stopReason: { kind: "failed", message: maskedEventErrorText(err.message) } }; }` },
      { name: "output.error unmasked", field: "output.error", masked: false, source: `function f(err: Error) { return { output: { error: err.message } }; }` },
      { name: "output.error masked via let reassignment", field: "output.error", masked: true, source: `function f(err: Error) { let text = ""; text = maskedEventErrorText(err.message); return { output: { error: text } }; }` },
      { name: "property assignment unmasked", field: "errorMessage", masked: false, source: `function f(rec: { errorMessage: string }, err: Error) { rec.errorMessage = err.message; }` },
      { name: "property assignment masked", field: "error", masked: true, source: `function f(rec: { error: string }, err: Error) { rec.error = maskedEventErrorText(err.message); }` },
      { name: "reassigned let loses mask", field: "error", masked: false, source: `function f(t: string, r: string, err: Error) { let msg = maskedEventErrorText(err.message); msg = err.message; return traceEvent(t, r, "run.failed", { error: msg }); }` },
      { name: "failRun forwards caller parameter unmasked", field: "failRun#1", masked: false, source: `class C { fail(id: string, error: string) { return this.failRun(id, error); } }` },
      { name: "queue.fail forwards parameter field unmasked", field: "fail#1", masked: false, source: `function f(queue: { fail: (id: string, e?: string) => void }, leaseId: string, outcome: { error?: string }) { queue.fail(leaseId, outcome.error); }` },
      { name: "queue.fail masked", field: "fail#1", masked: true, source: `function f(queue: { fail: (id: string, e: string) => void }, err: Error) { queue.fail("lease", maskedEventErrorText(err.message)); }` },
      { name: "finishRetryAttempt forwards caught error unmasked", field: "finishRetryAttempt#1", masked: false, source: `class C { async run(id: string) { try { await go(); } catch (err) { return this.finishRetryAttempt(id, String(err)); } } }` },
      { name: "fail forwards nested parameter field unmasked", field: "fail#1", masked: false, source: `function f(os: { processes: { fail: (id: string, r: string) => void } }, id: string, outcome: { detail: { error: string } }) { os.processes.fail(id, outcome.detail.error); }` },
      { name: "fail forwards reason parameter unmasked", field: "fail#1", masked: false, source: `function finalize(os: { processes: { fail: (id: string, r: string) => void } }, id: string, reason: string) { os.processes.fail(id, reason); }` },
      { name: "record builder nested unmasked", field: "summary.error", masked: false, source: `function f(err: Error) { return saveRunRecord({ status: "failed", summary: { error: err.message } }); }` },
      { name: "record builder masked", field: "error", masked: true, source: `function f(err: Error) { return workerRunRecord({ status: "failed", error: maskedErrorText(err) }); }` },
      { name: "Record-typed return unmasked", field: "error", masked: false, source: `function toRecord(input: { error?: string }): RunRecord { return { id: "r", error: input.error }; }` },
      { name: "map callback in sink unmasked", field: "turns[].error", masked: false, source: `function f(t: string, r: string, turns: { error?: string }[]) { return traceEvent(t, r, "eval.case.finished", { turns: turns.map((turn) => ({ error: turn.error })) }); }` },
      { name: "map callback under data in dotted event unmasked", field: "steps[].error", masked: false, source: `function f(steps: { error?: string }[]) { return { kind: "task.finished", data: { ...(steps.length > 0 ? { steps: steps.map((step) => ({ error: step.error })) } : {}) } }; }` },
      { name: "map callback in sink masked", field: "turns[].error", masked: true, source: `function f(t: string, r: string, turns: { error: string }[]) { return traceEvent(t, r, "eval.case.finished", { turns: turns.map((turn) => ({ error: maskedEventErrorText(turn.error) })) }); }` },
      { name: "catch variable shadows outer masked binding", field: "reason", masked: false, source: `function f(t: string, r: string) { const error = maskedEventErrorText("safe"); try { throw new Error("secret"); } catch (error) { return traceEvent(t, r, "run.failed", { reason: error }); } }` }
    ];

    for (const tc of cases) {
      const observed = scanErrorWriters(new Map([["synthetic.ts", tc.source]]));
      expect(observed, `case "${tc.name}" should emit one writer`).toHaveLength(1);
      expect(observed[0]?.field, `case "${tc.name}" field`).toBe(tc.field);
      expect(observed[0]?.masked, `case "${tc.name}" masked`).toBe(tc.masked);
    }

    // Constant literals and non-Error reason values emit zero writers.
    const ignored = scanErrorWriters(new Map([["ignored.ts", `function f(t: string, r: string, label: string) { traceEvent(t, r, "run.failed", { error: "constant", reason: label, providerError: 42 }); }`]]));
    expect(ignored).toEqual([]);

    // Fail calls with ids, options, or constants, record builders holding undefined, and maps outside sinks emit zero writers.
    const ignoredLate = scanErrorWriters(new Map([["ignored-late.ts", [
      `function g(queue: { fail: (id: string, e: string, o: object) => void }, leaseId: string, options: object) { queue.fail(leaseId, "constant", options); }`,
      `function h() { return saveRunRecord({ error: undefined, cleanupError: null }); }`,
      `function u(e: Error): Record<string, unknown> { return { error: e.message }; }`,
      `function k(rows: { error?: string }[]) { const view = { rows: rows.map((row) => ({ error: row.error })) }; return view; }`
    ].join("\n")]]));
    expect(ignoredLate).toEqual([]);

    // A same-file builder declared to return a Finding marks both its own field copy and the object literal its caller passes in.
    const builderPair = scanErrorWriters(new Map([["builder.ts", [
      `function findingFrom(detail: { error?: string }): NestedFinding { return { status: "failed", error: detail.error }; }`,
      `function observe(err: unknown) { return findingFrom({ error: err instanceof Error ? err.message : String(err) }); }`
    ].join("\n")]]));
    expect(builderPair.map((writer) => `${writer.owner} | ${writer.field} | ${String(writer.masked)}`).sort()).toEqual([
      "findingFrom | error | false",
      "observe | error | false"
    ]);

    // maskedBy verifier flags a caller that lacks a masking helper call.
    const badMaskedBy = verifyMaskedByEntries(
      new Map([["caller.ts", `function rawCaller(err: Error) { return err.message; }`]]),
      [{ file: "target.ts", owner: "sink", field: "error", count: 1, reason: "test", maskedBy: { file: "caller.ts", owner: "rawCaller" } }]
    );
    expect(badMaskedBy).toHaveLength(1);
  });

  it("detects a planted unmasked writer in runs.ts against the real tables", () => {
    const runsSource = coreSources.get("runs.ts");
    expect(runsSource, "runs.ts must be present in core sources").toBeDefined();

    const plantedSource = `${runsSource}\nfunction plantedUnmaskedRunFailure(err: Error) { return { kind: "run.failed", error: err.message }; }\n`;
    const observed = scanErrorWriters(new Map([["runs.ts", plantedSource]]));
    const diff = diffUnmaskedWriters(
      observed,
      ALLOWED_UNMASKED.filter((entry) => entry.file === "runs.ts"),
      KNOWN_UNMASKED.filter((entry) => entry.file === "runs.ts")
    );
    expect(diff.gone).toEqual([]);
    expect(diff.countMismatches).toEqual([]);
    expect(diff.unknown).toHaveLength(1);
    expect(diff.unknown[0]).toContain("runs.ts | plantedUnmaskedRunFailure | error");
  });
});
