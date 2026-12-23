import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// phase 1 census: every place Core source invokes a model provider's `generate` or `stream` itself (or hands
// its own request to a Core forwarder that does, see FORWARDERS), and whether that request is masked for known
// credential values. No product code is read at run time; this
// test parses packages/core/src. A site is keyed by file and callee text, with a count, so an edit that only moves
// lines does not fail it; the RESULT table of carries the file:line of each site at the time of review.
const CORE_SRC = fileURLToPath(new URL(".", import.meta.url));

type SiteClass =
  /** The request passes through a credential mask before the call (`maskedBy` names it; the file holds it). */
  | "masked"
  /** A decorator or wrapper forwards its caller's request; masking is the caller's or the inner transport's. */
  | "pass-through"
  /** Reviewed: the helper builds and sends its own request without a credential mask. Phase 2 of. */
  | "reviewed-unmasked"
  /** The receiver is not a model provider (another object whose method is named `generate` or `stream`). */
  | "not-a-provider";

interface CensusEntry {
  /** `file|callee`: the file relative to packages/core/src and the invoked callee's source text. */
  readonly site: string;
  readonly count: number;
  readonly class: SiteClass;
  readonly reason: string;
  /** For `masked`: the masking function the file calls before this site. */
  readonly maskedBy?: string;
}

interface FoundSite {
  readonly file: string;
  readonly line: number;
  /** The named functions, methods and properties holding the call, outermost first (see `enclosingName`). */
  readonly enclosing: string;
  readonly callee: string;
  readonly form: "member-call" | "indirect-call" | "bound-capture" | "captured-call" | "forwarder-call";
}

const METHOD = /^(?:generate|stream)$/;
/**
 * Core helpers that make the provider call for their caller with the caller's request: a call to one of them is a
 * provider call site of its caller. `streamModelResponse` masks on entry; the generate branch of `generateViaStream`
 * and `generateModelWithFailureProvenance` send the request as received.
 */
const FORWARDERS = new Set(["generateViaStream", "streamModelResponse", "generateModelWithFailureProvenance"]);
const METHOD_NAME_HINT = /generate|stream/i;

/** Shipped and test-kit source; test, spec and fixture files are excluded, as in the repo's other Core censuses. */
function productionSources(directory: string): Map<string, string> {
  const sources = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (/^(?:__fixtures__|fixtures?|node_modules)$/.test(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) && !/\.(?:test|spec|fixture)\./.test(entry.name)) {
        sources.set(relative(directory, path).split(sep).join("/"), readFileSync(path, "utf8"));
      }
    }
  };
  walk(directory);
  return sources;
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

/** `x.generate`, `x?.stream`, `x["generate"]` (after unwrapping): the provider method read by name. */
function methodMember(node: ts.Expression): boolean {
  const inner = unwrap(node);
  if (ts.isPropertyAccessExpression(inner)) return METHOD.test(inner.name.text);
  if (ts.isElementAccessExpression(inner)) {
    const argument = inner.argumentExpression;
    return ts.isStringLiteralLike(argument) && METHOD.test(argument.text);
  }
  return false;
}

/** `ownField(x, "generate")` or `Reflect.get(x, "stream")`: a by-name lookup of the provider method. */
function methodLookup(node: ts.Expression): boolean {
  const inner = unwrap(node);
  if (!ts.isCallExpression(inner) || inner.arguments.length < 2) return false;
  const name = inner.arguments[1]!;
  const callee = unwrap(inner.expression).getText().replace(/\s+/g, "");
  return (callee === "ownField" || callee === "Reflect.get") && ts.isStringLiteralLike(name) && METHOD.test(name.text);
}

/** `x.generate.bind(x)` or `x.stream?.bind(x)`. */
function boundMethod(node: ts.Expression): boolean {
  const inner = unwrap(node);
  return ts.isCallExpression(inner) && ts.isPropertyAccessExpression(unwrap(inner.expression))
    && (unwrap(inner.expression) as ts.PropertyAccessExpression).name.text === "bind"
    && (methodMember((unwrap(inner.expression) as ts.PropertyAccessExpression).expression)
      || methodLookup((unwrap(inner.expression) as ts.PropertyAccessExpression).expression));
}

/** Names this file binds to a captured provider method: `const stream = provider.stream.bind(provider)` and the like. */
function capturedNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      let init = unwrap(node.initializer);
      // `cond ? x.stream.bind(x) : undefined` and `x.stream?.bind(x) ?? fallback` capture the method too.
      if (ts.isConditionalExpression(init)) init = unwrap(init.whenTrue);
      if (ts.isBinaryExpression(init)) init = unwrap(init.left);
      if (methodMember(init) || methodLookup(init) || boundMethod(init)) names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

const calleeText = (node: ts.Node): string => node.getText().replace(/\s+/g, " ");

function declaredName(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node) || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name !== undefined) return node.name.getText();
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node))
    && (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isPropertyDeclaration(node.parent))) return node.parent.name.getText();
  return undefined;
}

/** The named holders of `node`, outermost first, joined by `>` (`Class.method>inner`); `<module>` at the top level. */
function enclosingName(node: ts.Node): string {
  const names: string[] = [];
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    const name = declaredName(at);
    if (name === undefined) continue;
    if ((ts.isClassDeclaration(at) || ts.isClassExpression(at)) && names.length > 0) names[0] = `${name}.${names[0]}`;
    else names.unshift(name);
  }
  return names.length === 0 ? "<module>" : names.join(">");
}

function scan(file: string, text: string): FoundSite[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const captured = capturedNames(source);
  const sites: FoundSite[] = [];
  const add = (node: ts.Node, callee: string, form: FoundSite["form"]): void => {
    sites.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, enclosing: enclosingName(node), callee, form });
  };
  const providerFunction = (node: ts.Expression): boolean => {
    const inner = unwrap(node);
    return methodMember(inner) || methodLookup(inner) || boundMethod(inner)
      || (ts.isIdentifier(inner) && (captured.has(inner.text) || METHOD_NAME_HINT.test(inner.text)));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (methodMember(callee)) {
        add(node, calleeText(callee), "member-call");
      } else if (ts.isPropertyAccessExpression(callee) && (callee.name.text === "call" || callee.name.text === "apply") && providerFunction(callee.expression)) {
        add(node, calleeText(callee), "indirect-call");
      } else if (calleeText(callee) === "Reflect.apply" && node.arguments.length > 0 && providerFunction(node.arguments[0]!)) {
        add(node, `Reflect.apply(${calleeText(unwrap(node.arguments[0]!))})`, "indirect-call");
      } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "bind" && (methodMember(callee.expression) || methodLookup(callee.expression))) {
        add(node, calleeText(callee), "bound-capture");
      } else if (ts.isIdentifier(callee) && captured.has(callee.text)) {
        add(node, calleeText(callee), "captured-call");
      } else if (ts.isIdentifier(callee) && FORWARDERS.has(callee.text)) {
        add(node, callee.text, "forwarder-call");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

let scanned: { sites: FoundSite[]; sources: Map<string, string> } | undefined;
/** One parse of Core source, shared by the tests below. */
function census(): { sites: FoundSite[]; sources: Map<string, string> } {
  if (scanned !== undefined) return scanned;
  const sources = productionSources(CORE_SRC);
  const sites: FoundSite[] = [];
  for (const [file, text] of sources) sites.push(...scan(file, text));
  scanned = { sites, sources };
  return scanned;
}

/** True when `text` calls `name`, directly or through an import alias (`import { name as alias }`). */
function callsMask(text: string, name: string): boolean {
  const aliases = [name, ...[...text.matchAll(new RegExp(`\\b${name}\\s+as\\s+([A-Za-z_$][\\w$]*)`, "g"))].map((match) => match[1]!)];
  return aliases.some((alias) => new RegExp(`(?<![\\w$.])${alias.replace(/\$/g, "\\$")}\\s*\\(`).test(text));
}

// The census as reviewed for phase 1: one entry per `file|enclosing|callee` key, with the number of sites.
const CENSUS: readonly CensusEntry[] = [
  { site: "adversarial-verify.ts|createModelAdversarialVerifier>verify|options.generate", count: 1, class: "masked", reason: "The model skeptic's injected generate receives its whole prompt masked as one unit: task, claim and transcript entries of every role.", maskedBy: "maskModelSkepticPromptForProvider" },
  { site: "agent-memory-recall.ts|createAgentMemoryRecall>select>generate>invoke|generateModelWithFailureProvenance", count: 1, class: "masked", reason: "Memory selection hands the request it masked to generateModelWithFailureProvenance.", maskedBy: "maskModelRequestForProvider" },
  { site: "agent-memory-recall.ts|createAgentMemoryRecall>select>generate|policyProvider.generate", count: 1, class: "masked", reason: "Memory selection masks its request and derives each message from the masked origin before the call.", maskedBy: "maskModelRequestForProvider" },
  { site: "answer-correctness-evaluators.ts|ask|session.generate.call", count: 1, class: "reviewed-unmasked", reason: "Answer-correctness judge builds its own request from the question, answer and reference." },
  { site: "azure-openai-provider.ts|AzureOpenAIProvider.generate|this.inner.generate", count: 1, class: "masked", reason: "Azure transport masks the request on entry to generate before delegating to its inner adapter.", maskedBy: "maskModelRequestForProvider" },
  { site: "azure-openai-provider.ts|AzureOpenAIProvider.stream|this.inner.stream", count: 1, class: "masked", reason: "Azure transport masks the request on entry to stream before delegating to its inner adapter.", maskedBy: "maskModelRequestForProvider" },
  { site: "bedrock-provider.ts|BedrockConverseProvider.answerInOnePiece|this.generate", count: 1, class: "masked", reason: "Bedrock answers a one-piece stream through its own generate, which masks the request.", maskedBy: "maskModelRequestForProvider" },
  { site: "brief-synthesizer-port.ts|createBriefSynthesizerFromProvider>synthesize|generateViaStream", count: 1, class: "masked", reason: "Brief synthesizer builds its own request from the task and findings. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "chunker-port.ts|createChunkerFromProvider>recode|generateViaStream", count: 1, class: "masked", reason: "Chunker port builds its own recode request from document text. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "contextual-chunks.ts|contextualizeChunks>run|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Contextual chunking builds its own request from a document and one chunk." },
  { site: "contract-verifier.ts|runExecutableContractVerification|request.provider.generate", count: 1, class: "masked", reason: "Executable contract verifier masks its request with maskModelRequestForProvider before calling provider.generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "openai-responses-adapter.ts|OpenAIResponsesAdaptiveProvider.generate|this.chatProvider.generate", count: 2, class: "pass-through", reason: "Adaptive Responses provider forwards the caller's request to its inner ChatCompletionsCompatibleProvider, which masks on entry." },
  { site: "openai-responses-adapter.ts|OpenAIResponsesAdaptiveProvider.generate|this.responsesProvider.generate", count: 1, class: "pass-through", reason: "Adaptive Responses provider forwards the caller's request to its inner StructuredResponsesProvider, which masks on entry." },
  { site: "openai-responses-adapter.ts|OpenAIResponsesAdaptiveProvider.stream|this.chatProvider.stream", count: 2, class: "pass-through", reason: "Adaptive Responses provider forwards the caller's stream request to its inner ChatCompletionsCompatibleProvider, which masks on entry." },
  { site: "openai-responses-adapter.ts|OpenAIResponsesAdaptiveProvider.stream|this.responsesProvider.stream", count: 1, class: "pass-through", reason: "Adaptive Responses provider forwards the caller's stream request to its inner StructuredResponsesProvider, which masks on entry." },
  { site: "dataset-evaluation.ts|createLlmAsJudge|(generate as (request: ModelRequest) => PromiseLike<ModelResponse>).call", count: 1, class: "reviewed-unmasked", reason: "LLM-as-judge dataset evaluator builds its own judge request from a dataset row and output." },
  { site: "document-parsers.ts|visionOcrParser>parse|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Vision OCR parser builds its own request carrying the document page." },
  { site: "evals.ts|evaluateJudgeAsync|provider.generate", count: 1, class: "reviewed-unmasked", reason: "Eval model judge builds its own judge request from the rubric, input, expected reference and candidate output." },
  { site: "executed-reality-gate.ts|runExecutedRealityGate|generateViaStream", count: 1, class: "masked", reason: "Reality gate builds its own script-authoring request from the claim and task. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "framework.ts|echoModel>generate|provider.generate", count: 1, class: "pass-through", reason: "echoModel forwards the caller's request to the in-process EchoModelProvider; nothing leaves the process." },
  { site: "framework.ts|modelRouter>generate|route.provider.generate", count: 1, class: "masked", reason: "modelRouter masks the request before it selects and calls a route, on generate and on the stream fallback.", maskedBy: "maskModelRequestForProvider" },
  { site: "framework.ts|modelRouter>stream|streamModelResponse", count: 2, class: "masked", reason: "modelRouter streams the routed request through streamModelResponse, which masks on entry.", maskedBy: "streamModelResponse" },
  { site: "framework.ts|modelRouter>stream|route.provider.generate", count: 1, class: "masked", reason: "modelRouter masks the request before it selects and calls a route, on generate and on the stream fallback.", maskedBy: "maskModelRequestForProvider" },
  { site: "graph-question-answering.ts|createGraphQuestionAnswerer>callModel|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Graph question answering builds its own request from the schema, question and rows." },
  { site: "harness-os/deliverables/app/generator.ts|generateAppSpec|gemini.generate", count: 1, class: "reviewed-unmasked", reason: "App deliverable generator builds its own spec request from the brief." },
  { site: "harness-os/deliverables/audio/generator.ts|generatePlan|gemini.generate", count: 1, class: "reviewed-unmasked", reason: "Audio deliverable generator builds its own plan request from the brief." },
  { site: "harness-os/deliverables/design/generator.ts|generateConcept|gemini.generate", count: 1, class: "reviewed-unmasked", reason: "Design deliverable generator builds its own concept request from the brief." },
  { site: "harness-os/deliverables/image/generator.ts|generatePlan|gemini.generate", count: 1, class: "reviewed-unmasked", reason: "Image deliverable generator builds its own plan request from the brief." },
  { site: "harness-os/deliverables/json-reply.ts|askForJsonObject|provider.generate", count: 2, class: "masked", reason: "askForJsonObject masks the request once (count 2); the repair turn derives from the masked request and refreshes its mask.", maskedBy: "maskModelRequestForProvider" },
  { site: "harness-os/deliverables/research/spec.ts|generateResearchSpec|provider.generate", count: 1, class: "reviewed-unmasked", reason: "Research deliverable spec generator builds its own request from the brief." },
  { site: "harness-os/deliverables/site/generator.ts|generateSiteSpec|gemini.generate", count: 1, class: "reviewed-unmasked", reason: "Site deliverable generator builds its own spec request from the brief." },
  { site: "harness-os/deliverables/store.ts|createDeliverableStore>create|generator.generate", count: 1, class: "not-a-provider", reason: "A DeliverableGenerator's generate(input, deps), not a model provider." },
  { site: "harness-os/deliverables/video/generator.ts|generatePreProduction|gemini.generate", count: 1, class: "reviewed-unmasked", reason: "Video deliverable generator builds its own pre-production request from the brief." },
  { site: "harness-os/deliverables/viz/spec.ts|generateVizSpec|provider.generate", count: 1, class: "reviewed-unmasked", reason: "Viz deliverable spec generator builds its own request from the brief." },
  { site: "harness-os/device/failover.ts|projectProviderFailover>generate|provider.generate", count: 1, class: "masked", reason: "Failover masks the request on entry (generate and stream) and refreshes the mask on each retry.", maskedBy: "maskModelRequestForProvider" },
  { site: "harness-os/device/failover.ts|projectProviderFailover|provider.stream", count: 1, class: "masked", reason: "Failover stream masks the request on entry before it calls a backup's stream.", maskedBy: "maskModelRequestForProvider" },
  { site: "harness-os/device/failover.ts|projectProviderFailover|provider.generate", count: 1, class: "masked", reason: "Failover masks the request on entry (generate and stream) and refreshes the mask on each retry.", maskedBy: "maskModelRequestForProvider" },
  { site: "harness-os/managed/agent-loop/executor.ts|createTaskBoundModelProvider>generate|inner.generate", count: 1, class: "masked", reason: "The managed agent-loop wrapper masks the request before the inner generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "harness-os/managed/agent-loop/executor.ts|createTaskBoundModelProvider|inner.stream.bind", count: 1, class: "masked", reason: "Captures the inner stream that the wrapper's stream calls after masking the request.", maskedBy: "maskModelRequestForProvider" },
  { site: "harness-os/managed/agent-loop/executor.ts|createTaskBoundModelProvider|stream", count: 1, class: "masked", reason: "The wrapper's stream masks the request, then calls the captured inner stream.", maskedBy: "maskModelRequestForProvider" },
  { site: "harness-os/managed/agent-loop/executor.ts|createScopedToolModelProvider|currentProvider().generate", count: 1, class: "pass-through", reason: "Scoped tool-provider facade forwards the caller's request to the task-bound root or member provider, which masks before dispatch." },
  { site: "harness-os/managed/agent-loop/executor.ts|createScopedToolModelProvider|provider.stream", count: 1, class: "pass-through", reason: "Scoped tool-provider facade forwards the caller's stream request to the task-bound root or member provider, which masks before dispatch." },
  { site: "harness-os/managed/agent-loop/executor.ts|createScopedToolModelProvider|provider.generate", count: 1, class: "pass-through", reason: "Scoped tool-provider facade falls back to the task-bound root or member provider's generate, which masks before dispatch." },
  { site: "harness-os/model-planner/planner.ts|createModelPlanner>planFromText|model.generate", count: 1, class: "not-a-provider", reason: "A PlannerModel's generate(prompt, options); the Vertex adapter below makes the model request." },
  { site: "harness-os/model-planner/vertex-model.ts|createVertexPlannerModel>generate|provider.generate", count: 1, class: "reviewed-unmasked", reason: "Planner-to-provider adapter builds its own request from the planner prompt." },
  { site: "harness-os/wide-research/wide-research.ts|createModelWideResearchWorker|input.provider.generate", count: 1, class: "reviewed-unmasked", reason: "Wide-research item worker builds its own request per research item." },
  { site: "history-aware-retriever.ts|createHistoryAwareRetriever>rephraseUntraced|generate!.call", count: 1, class: "reviewed-unmasked", reason: "History-aware retriever builds its own query-rewrite request from the chat history." },
  { site: "iterative-codegen-from-provider.ts|createIterativeCodegenFromProvider>generate|generateViaStream", count: 1, class: "masked", reason: "Codegen helper builds its own request from the capability gap and prior failures. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "iterative-codegen-from-provider.ts|createDiagnoseFromProvider|generateViaStream", count: 1, class: "masked", reason: "Diagnose helper builds its own request from a failure report. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "json-query-engine.ts|converse>call|Reflect.apply(common.generate)", count: 1, class: "reviewed-unmasked", reason: "JSON query engine builds its own request from the schema and question." },
  { site: "knowledge-graph-cypher-retrievers.ts|createCypherTemplateRetriever>retrieve|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Text-to-Cypher retriever builds its own request from the schema and question." },
  { site: "knowledge-graph-index.ts|createKnowledgeGraphIndex>ask|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Knowledge-graph triple extractor builds its own request from document text." },
  { site: "llm-document-compressors.ts|compressAll>worker|Reflect.apply(settings.generate)", count: 1, class: "reviewed-unmasked", reason: "LLM document compressor builds its own request from the query and a retrieved document." },
  { site: "mcp.ts|McpStdioClient.answerServerRequest|sampling.provider.generate", count: 1, class: "reviewed-unmasked", reason: "MCP sampling builds a request from server-supplied params, gated by the host's sampling policy." },
  { site: "memory-extraction-provider.ts|memoryExtractionCompletionFromProvider|generateViaStream", count: 1, class: "masked", reason: "Memory extraction builds its own request from conversation text. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "memory-temporal-live-proof.ts|ask|provider.generate", count: 1, class: "reviewed-unmasked", reason: "Live-proof helper sends its own constant probe questions." },
  { site: "metacognition-port.ts|createInternalReviewModelProvider>value|mapped.generate", count: 1, class: "pass-through", reason: "Review-provider decorator forwards the caller's request to its projected composite." },
  { site: "metacognition-port.ts|createInternalReviewModelProvider>value|provider.generate", count: 1, class: "pass-through", reason: "Review-provider decorator forwards the caller's request with an output-token allowance only." },
  { site: "metacognition-port.ts|createInternalReviewModelProvider>value|provider.stream", count: 1, class: "pass-through", reason: "Review-provider decorator forwards the caller's request to stream with an output-token allowance only." },
  { site: "metacognition-port.ts|createInternalReviewModelProvider>value|mapped.stream", count: 1, class: "pass-through", reason: "Review-provider decorator forwards the caller's request to its projected composite's stream." },
  { site: "metacognition-port.ts|completedFromGenerate|provider.generate", count: 1, class: "pass-through", reason: "Review-provider decorator forwards the caller's request with an output-token allowance only." },
  { site: "metacognition-port.ts|createMetacognitionFromProvider>assessConfidence|generateViaStream", count: 1, class: "masked", reason: "Confidence assessment builds its own request from the task and answer. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "metadata-extractors.ts|extractMetadata>run|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "LLM metadata extractor builds its own request from document text." },
  { site: "model-batch.ts|schedule>launch|provider.generate", count: 1, class: "pass-through", reason: "batchGenerate sends each caller-built request with a per-item signal; the content is the caller's." },
  { site: "model-fallbacks.ts|generateAttempt|ownField(provider, \"generate\")!.call", count: 1, class: "masked", reason: "The fallback chain masks the request in its generate before it tries each member.", maskedBy: "maskModelRequestForProvider" },
  { site: "model-fallbacks.ts|generateAttempt|nested.generate", count: 1, class: "masked", reason: "A nested fallback chain receives the request the outer chain masked.", maskedBy: "maskModelRequestForProvider" },
  { site: "model-fallbacks.ts|withModelFallbacks>generate|calls.generate", count: 1, class: "masked", reason: "Entry into the fallback chain, whose generate masks the request first.", maskedBy: "maskModelRequestForProvider" },
  { site: "model-fallbacks.ts|withModelFallbacks>source|stream.call", count: 1, class: "masked", reason: "The fallback chain masks the request in its stream before it tries each member.", maskedBy: "maskModelRequestForProvider" },
  { site: "model-fallbacks.ts|withModelFallbacks>source|nested.stream", count: 1, class: "masked", reason: "A nested fallback chain's stream receives the request the outer chain masked.", maskedBy: "maskModelRequestForProvider" },
  { site: "model-fallbacks.ts|withModelFallbacks|calls.stream", count: 1, class: "masked", reason: "Entry into the fallback chain's stream, which masks the request first.", maskedBy: "maskModelRequestForProvider" },
  { site: "model-rate-limiter.ts|rateLimitedLeaf>generate|provider.generate", count: 1, class: "pass-through", reason: "Rate limiter forwards the caller's request after acquiring a slot." },
  { site: "model-rate-limiter.ts|rateLimitedLeaf|provider.stream?.bind", count: 1, class: "pass-through", reason: "Rate limiter captures the provider's stream to forward the caller's request." },
  { site: "model-rate-limiter.ts|rateLimitedLeaf|stream", count: 1, class: "pass-through", reason: "Rate limiter forwards the caller's request to the captured stream." },
  { site: "model-response-cache.ts|withModelResponseCache>generate|Reflect.apply(generateMethod)", count: 1, class: "pass-through", reason: "Response cache forwards the caller's request on a miss." },
  { site: "model-response-cache.ts|withModelResponseCache>stream|Reflect.apply(stream)", count: 1, class: "pass-through", reason: "Response cache forwards the caller's request to stream on a miss." },
  { site: "model-retry.ts|createRetryingModelProvider>generate|generate.call", count: 1, class: "masked", reason: "Retry wrapper masks the request before the attempt loop and refreshes it on each retry.", maskedBy: "maskModelRequestForProvider" },
  { site: "model-retry.ts|createRetryingModelProvider>retryingStream|innerStream.call", count: 1, class: "masked", reason: "Retry wrapper's stream masks the request before the attempt loop.", maskedBy: "maskModelRequestForProvider" },
  { site: "model-stream-cut-resend.ts|streamInCutResendChain|stream.call", count: 1, class: "pass-through", reason: "Stream-cut chain wrapper forwards the caller's request to the composite provider's own stream." },
  { site: "model-stream-integrity-kit.ts|runCase|provider.stream", count: 1, class: "reviewed-unmasked", reason: "Stream-integrity conformance kit sends its own synthetic probe request to the provider under test." },
  { site: "models.ts|withModelProviderOperationDeadline>generate|provider.generate", count: 1, class: "masked", reason: "Deadline wrapper masks the request and carries the mask before it calls generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "models.ts|modelProviderStreamWithDeadline|provider.stream", count: 1, class: "masked", reason: "Deadline wrapper masks the request before it calls stream.", maskedBy: "maskModelRequestForProvider" },
  { site: "models.ts|StructuredResponsesProvider.generate|this.stream", count: 1, class: "masked", reason: "A stream-only backend's generate masks the request in prepareRequest, then folds its own stream.", maskedBy: "maskModelRequestForProvider" },
  { site: "models.ts|runModelProviderSmokeProof|options.provider.generate", count: 1, class: "reviewed-unmasked", reason: "Provider smoke proof sends a constant built-in challenge prompt." },
  { site: "moderation-middleware.ts|modelModerationClient>moderate|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Model-backed moderation classifier builds its own request from the text under review." },
  { site: "multi-query-retriever.ts|createMultiQueryRetriever>invoke|generate.call", count: 1, class: "reviewed-unmasked", reason: "Multi-query retriever builds its own query-expansion request." },
  { site: "multi-step-query-engine.ts|stepCall|caller.generate.call", count: 1, class: "reviewed-unmasked", reason: "Multi-step query engine builds its own step request." },
  { site: "multi-step-query-engine.ts|createMultiStepQueryEngine>ask>generate|config.generate.call", count: 1, class: "reviewed-unmasked", reason: "Multi-step query engine builds its own synthesis request." },
  { site: "multimodal-retrieval.ts|createMultimodalQueryEngine>query|(generate as ModelProvider[\"generate\"]).call", count: 1, class: "reviewed-unmasked", reason: "Multimodal retrieval builds its own request from the query and retrieved media." },
  { site: "optimization-generate.ts|generateOptimizationCandidates|options.proposer.generate", count: 1, class: "reviewed-unmasked", reason: "Reflective proposer builds its own prompt from failures and feedback." },
  { site: "output-parsers-json.ts|modelCall|generate.call", count: 1, class: "reviewed-unmasked", reason: "Model-backed JSON repair builds its own request from the malformed output." },
  { site: "pairwise-evaluators.ts|ask|session.generate.call", count: 1, class: "reviewed-unmasked", reason: "Pairwise judge builds its own request from two candidate answers." },
  { site: "prebuilt-middleware.ts|summarizeWithModel|generateViaStream", count: 1, class: "masked", reason: "Summarization middleware builds its own request from older conversation turns. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "prebuilt-retry.ts|withModelFallback>generate|provider.generate", count: 1, class: "pass-through", reason: "Prebuilt fallback chain forwards the caller's request to each provider in turn." },
  { site: "pre-write-verify.ts|createModelPreWriteAuthorizer>authorize|options.provider.generate", count: 1, class: "masked", reason: "Pre-write policy authorizer masks its request with maskModelRequestForProvider before calling options.provider.generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "pre-write-verify.ts|createPolicyCompletenessVerifier>verify|options.provider.generate", count: 1, class: "masked", reason: "Policy-aware completeness verifier masks its request with maskModelRequestForProvider before calling options.provider.generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "procedural-instruction-learner.ts|proposeProceduralInstructions|input.provider.generate", count: 1, class: "reviewed-unmasked", reason: "Instruction learner builds its own prompt from trajectory transcripts and feedback." },
  { site: "quality-gated-evaluator.ts|createQualityGatedEvaluator>evaluateDetailed|ports.fuzz.generate", count: 1, class: "not-a-provider", reason: "A FuzzProbePort's generate(seed), not a model provider." },
  { site: "query-engine.ts|createQueryEngine>streamQuery>generate|config.generate.call", count: 1, class: "reviewed-unmasked", reason: "Query engine builds its own answer-synthesis request from retrieved context." },
  { site: "query-engine.ts|createQueryEngine>streamQuery>generate|streamModelResponse", count: 1, class: "masked", reason: "Streaming query engine sends its request through streamModelResponse, which masks protected origins on entry.", maskedBy: "streamModelResponse" },
  { site: "query-fusion-retriever.ts|createQueryFusionRetriever|Reflect.apply(method)", count: 1, class: "reviewed-unmasked", reason: "Query fusion retriever builds its own query-generation request." },
  { site: "query-router.ts|llmSelector>select|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "LLM query router builds its own routing request." },
  { site: "query-transform-retrievers.ts|generator>generate|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Query-transform retriever builds its own rewrite request." },
  { site: "query-transform-retrievers.ts|generator>generate|untraced.generate", count: 1, class: "not-a-provider", reason: "The local query-transform generator (query, want, pick) under a trace wrapper." },
  { site: "rag-evaluators.ts|ask|session.generate.call", count: 1, class: "reviewed-unmasked", reason: "RAG judges build their own request from the question, context and answer." },
  { site: "raptor-tree.ts|buildRaptorTree>run|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "RAPTOR summarizer builds its own request from a cluster of chunks." },
  { site: "react-text-tools.ts|withTextToolCalling>generate|provider.generate", count: 2, class: "reviewed-unmasked", reason: "Text-tool adapter forwards a request with no tools as received (count 2); otherwise it sends a rewrite with its own tool instructions and retry text, unmasked." },
  { site: "relevance-judge-port.ts|createRelevanceJudgeFromProvider>judge|generateViaStream", count: 1, class: "masked", reason: "Relevance judge builds its own request from a query and a document. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "rerankers.ts|createLlmListwiseReranker>compress|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "LLM reranker builds its own request from the query and retrieved documents." },
  { site: "research-grounding.ts|createModelSupportJudge|generateViaStream", count: 1, class: "masked", reason: "Model support judge builds its own request from a claim and its sources. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "response-synthesis.ts|Run.call|this.generate.call", count: 1, class: "reviewed-unmasked", reason: "RAG response synthesizer builds its own request from retrieved context." },
  { site: "runnables.ts|Base.[TRANSFORM]|self.stream", count: 1, class: "not-a-provider", reason: "Runnable combinator stream, not a model provider." },
  { site: "runnables.ts|Branch.stream|(await this.pick(input, normalized)).stream", count: 1, class: "not-a-provider", reason: "Runnable branch stream, not a model provider." },
  { site: "runnables.ts|Retrying.stream|this.inner.stream", count: 1, class: "not-a-provider", reason: "Runnable retry combinator stream, not a model provider." },
  { site: "runnables.ts|Fallbacks.stream|step.stream", count: 1, class: "not-a-provider", reason: "Runnable fallbacks combinator stream, not a model provider." },
  { site: "runnables.ts|ModelStep.invoke|this.provider.generate", count: 1, class: "reviewed-unmasked", reason: "ModelStep builds its own request from the runnable input." },
  { site: "runnables.ts|ModelStep.stream|this.provider.generate", count: 1, class: "reviewed-unmasked", reason: "ModelStep builds its own request from the runnable input." },
  { site: "runnables.ts|ModelStep.stream|this.provider.stream", count: 1, class: "reviewed-unmasked", reason: "ModelStep builds its own request from the runnable input and streams it." },
  { site: "runtime-tool-forge.ts|RuntimeToolForge.repairTool>generate|this.codegen.generate", count: 1, class: "not-a-provider", reason: "An IterativeCodegenPort's generate(gap, skills, failures), not a model provider." },
  { site: "runtime.ts|OmegaRuntime.runInvocation>generate|generateViaStream", count: 1, class: "masked", reason: "Executed-spec verifier's contract extraction (spec-grounded-verify.ts extractContract): constant system text and the task spec, no transcript. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "runtime.ts|OmegaRuntime.generateModelResponseOnce|streamModelResponse", count: 1, class: "masked", reason: "The main model call's stream path, through streamModelResponse, which masks on entry.", maskedBy: "streamModelResponse" },
  { site: "runtime.ts|OmegaRuntime.generateModelResponseOnce|provider.generate", count: 1, class: "masked", reason: "The main model call: the runtime masks the request before dispatch and refreshes it per attempt.", maskedBy: "maskModelRequestForProvider" },
  { site: "sap-ai-core-chat.ts|SapAiCoreChatProvider.generate|this.inner.generate", count: 1, class: "masked", reason: "SAP AI Core transport masks the request on entry to generate before delegating.", maskedBy: "maskModelRequestForProvider" },
  { site: "sap-ai-core-chat.ts|SapAiCoreChatProvider.stream|this.inner.stream", count: 1, class: "masked", reason: "SAP AI Core transport masks the request on entry to stream before delegating.", maskedBy: "maskModelRequestForProvider" },
  { site: "self-correcting-query-engine.ts|createSelfCorrectingQueryEngine>run>rewrite|config.generate.call", count: 1, class: "reviewed-unmasked", reason: "Self-correcting query engine builds its own request." },
  { site: "self-query-retriever.ts|createSelfQueryRetriever>planUntraced|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Self-query retriever builds its own metadata-filter request." },
  { site: "semantic-distiller-port.ts|createSemanticDistillerFromProvider>distill|generateViaStream", count: 1, class: "masked", reason: "Semantic distiller builds its own request from source text. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "semantic-response-cache.ts|withSemanticResponseCache>generate|Reflect.apply(generateMethod)", count: 1, class: "pass-through", reason: "Semantic cache forwards the caller's request on a miss." },
  { site: "semantic-response-cache.ts|withSemanticResponseCache>stream|Reflect.apply(stream)", count: 1, class: "pass-through", reason: "Semantic cache forwards the caller's request to stream on a miss." },
  { site: "simulation.ts|SimulationRunner.runUserScenario|provider.generate", count: 1, class: "reviewed-unmasked", reason: "User simulator builds its own request from the scenario transcript." },
  { site: "society-debate.ts|modelClusters|generateViaStream", count: 1, class: "masked", reason: "Debate judge builds its own clustering request from the members' answers. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "society-default-bidder.ts|createModelBidderProvider>askRole|generateViaStream", count: 1, class: "masked", reason: "Bidder role question builds its own roster prompt. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "society-default-bidder.ts|createModelBidderProvider>generate|scorer.generate", count: 2, class: "masked", reason: "The in-process capability scorer receives the request the bidder provider masks on entry.", maskedBy: "maskModelRequestForProvider" },
  { site: "society-emergence.ts|formSociety>collectBid|createCapabilityScorerProvider().generate", count: 1, class: "reviewed-unmasked", reason: "When the run starts no more work, the bid request goes to the in-process capability scorer, which compares words; nothing leaves the process." },
  { site: "society-emergence.ts|generateWithTimeout|generateViaStream", count: 1, class: "pass-through", reason: "Timeout wrapper forwards its caller's request to generateViaStream." },
  { site: "society-goal-planner.ts|plannerModel>generate|generateViaStream", count: 1, class: "masked", reason: "Planner wrapper keeps the caller's user turns and composes its own system text. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "society-goal-roles.ts|generateBounded|generateViaStream", count: 1, class: "pass-through", reason: "Timeout wrapper forwards its caller's request to generateViaStream." },
  { site: "society-runtime.ts|modelProviderWithMemberSteer>generate|provider.generate", count: 1, class: "pass-through", reason: "Member steer decorator appends the member's queued steers, as user messages, to the request modelProviderWithSignal masked, and forwards it to generate." },
  { site: "society-runtime.ts|modelProviderWithMemberSteer>stream|provider.stream", count: 1, class: "pass-through", reason: "Member steer decorator appends the member's queued steers, as user messages, to the request modelProviderWithSignal masked, and forwards it to stream." },
  { site: "society-runtime.ts|modelProviderWithSignal>generate|provider.generate", count: 1, class: "masked", reason: "Society member dispatch masks the request before its generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "society-runtime.ts|modelProviderWithSignal>stream|provider.stream", count: 2, class: "masked", reason: "Society member dispatch masks the request before its stream.", maskedBy: "maskModelRequestForProvider" },
  { site: "society-runtime.ts|societySpendProvider>generate|provider.generate", count: 1, class: "pass-through", reason: "Spend-tally decorator forwards the caller's request." },
  { site: "society-runtime.ts|societySpendProvider>stream|provider.stream", count: 1, class: "pass-through", reason: "Spend-tally decorator forwards the caller's request to stream." },
  { site: "society-token-budget.ts|budgetLayer>generate|provider.generate", count: 1, class: "pass-through", reason: "Token-budget accounting layer forwards the caller's request." },
  { site: "society-token-budget.ts|budgetLayer>stream|provider.stream", count: 1, class: "pass-through", reason: "Token-budget accounting layer forwards the caller's request to stream." },
  { site: "spec-grounded-verify.ts|extractContract|options.generate", count: 2, class: "reviewed-unmasked", reason: "Executed-spec verifier's contract extraction: a constant system text and the task spec, no transcript or claim." },
  { site: "spec-grounded-verify.ts|createExecutedAdversarialVerifier>verify|options.generate", count: 1, class: "pass-through", reason: "Error-recording wrapper forwards the messages extractContract composed (censused at extractContract)." },
  { site: "spend-budget.ts|generateModelWithFailureProvenance>call|generateViaStream", count: 1, class: "pass-through", reason: "generateModelWithFailureProvenance forwards the caller's request to generateViaStream." },
  { site: "spend-budget.ts|generateModelWithFailureProvenance>call|Reflect.apply(generate)", count: 1, class: "pass-through", reason: "generateModelWithFailureProvenance forwards the caller's request to generateViaStream." },
  { site: "spend-budget.ts|generateModelWithFailureProvenance|Reflect.apply(generate)", count: 1, class: "pass-through", reason: "generateModelWithFailureProvenance hands the caller's request to a spend boundary." },
  { site: "spend-budget.ts|runBudgetedGenerate|provider.generate", count: 1, class: "masked", reason: "Budgeted generate masks the request before it reserves and calls.", maskedBy: "maskModelRequestForProvider" },
  { site: "spend-budget.ts|runSelectorBudgetedGenerate|Reflect.apply(generate)", count: 1, class: "masked", reason: "Selector-budgeted generate masks the request before it reserves and calls.", maskedBy: "maskModelRequestForProvider" },
  { site: "spend-budget.ts|runSelectorBudgetedGenerate>invoke|Reflect.apply(generate)", count: 1, class: "masked", reason: "Selector-budgeted generate masks the request before it reserves and calls.", maskedBy: "maskModelRequestForProvider" },
  { site: "spend-budget.ts|runBudgetedStream|provider.stream", count: 1, class: "masked", reason: "Budgeted stream masks the request before it reserves and calls.", maskedBy: "maskModelRequestForProvider" },
  { site: "spend-budget.ts|createScopedSpendBudgetedModelProvider>generate|resolveProvider().generate", count: 1, class: "pass-through", reason: "Scoped spend wrapper forwards the caller's request to the provider, or to the budgeted wrapper for the active ledger, which masks it." },
  { site: "spend-budget.ts|createScopedSpendBudgetedModelProvider|resolveProvider().stream", count: 1, class: "pass-through", reason: "Scoped spend wrapper forwards the caller's request to the provider's stream, or to the budgeted wrapper for the active ledger, which masks it." },
  { site: "sql-question-answering.ts|createSqlQuestionAnswerer>callModel|Reflect.apply(generate)", count: 1, class: "reviewed-unmasked", reason: "Text-to-SQL builds its own request from the schema and question." },
  { site: "streaming.ts|streamModelResponse|provider.stream", count: 1, class: "masked", reason: "streamModelResponse masks the request before it streams.", maskedBy: "maskModelRequestForProvider" },
  { site: "streaming.ts|streamModelResponse|provider.generate", count: 1, class: "masked", reason: "streamModelResponse falls back to generate with the request it masked.", maskedBy: "maskModelRequestForProvider" },
  { site: "streaming.ts|generateViaStream|provider.generate", count: 1, class: "masked", reason: "generateViaStream masks the request on entry before calling provider.generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "streaming.ts|generateViaStream|streamModelResponse", count: 1, class: "masked", reason: "generateViaStream's stream branch, through streamModelResponse, which masks on entry.", maskedBy: "streamModelResponse" },
  { site: "sub-question-engine.ts|createSubQuestionEngine>ask>generate|config.generate.call", count: 1, class: "reviewed-unmasked", reason: "Sub-question engine builds its own decomposition and answer requests." },
  { site: "sub-question-engine.ts|createSubQuestionEngine>ask|config.generate.call", count: 1, class: "reviewed-unmasked", reason: "Sub-question engine builds its own decomposition and answer requests." },
  { site: "summary-buffer-thread-store.ts|SummaryBufferThreadStore.constructor|generator.generate", count: 1, class: "reviewed-unmasked", reason: "Conversation summarizer builds its own request from older turns." },
  { site: "synthetic-qa-dataset.ts|ask|settings.generate.call", count: 1, class: "reviewed-unmasked", reason: "Synthetic QA generator builds its own request from document text." },
  { site: "tb-task-decomposition.ts|decomposeTbTask|generateViaStream", count: 1, class: "masked", reason: "Terminal-Bench task decomposition builds its own request from the task. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "testing/call-budget.ts|withCallBudget>value|provider.generate", count: 1, class: "pass-through", reason: "Test-kit call-budget wrapper forwards the caller's request." },
  { site: "testing/call-budget.ts|withCallBudget|provider.stream.bind", count: 1, class: "pass-through", reason: "Test-kit call-budget wrapper captures stream to forward the caller's request." },
  { site: "testing/call-budget.ts|withCallBudget>value|inner", count: 1, class: "pass-through", reason: "Test-kit call-budget wrapper forwards the caller's request to the captured stream." },
  { site: "testing/cap-output.ts|capOutputTokens>value|provider.generate", count: 1, class: "masked", reason: "capOutputTokens masks the request and carries the mask before it calls generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "testing/cap-output.ts|capOutputTokens>value|provider.stream", count: 1, class: "masked", reason: "capOutputTokens masks the request and carries the mask before it calls stream.", maskedBy: "maskModelRequestForProvider" },
  { site: "testing/credential-custody-conformance.ts|runCustodyConformance|f.stream", count: 1, class: "not-a-provider", reason: "Conformance fixture driver callback f.stream(dispatch, invocation), not a model provider." },
  { site: "testing/credential-custody-fake.ts|createRuntime>consumer|wrapper.generate", count: 1, class: "not-a-provider", reason: "Custody fake's own object whose generate takes a plain text record, not a model request." },
  { site: "testing/credential-custody-fake.ts|createRuntime>consumer|streamWrapper.stream", count: 1, class: "not-a-provider", reason: "Custody fake's own stream over a plain text record, not a model provider." },
  { site: "testing/live-matrix.ts|withOutputCap>value|provider.generate", count: 1, class: "masked", reason: "Live-matrix capped() masks the request and carries the mask before generate.", maskedBy: "maskModelRequestForProvider" },
  { site: "testing/live-matrix.ts|withOutputCap|provider.stream.bind", count: 1, class: "masked", reason: "Live-matrix captures stream, called with the capped() masked request.", maskedBy: "maskModelRequestForProvider" },
  { site: "testing/live-matrix.ts|withOutputCap>value|stream", count: 1, class: "masked", reason: "Live-matrix streams the capped() masked request.", maskedBy: "maskModelRequestForProvider" },
  { site: "tool-choice-none-recovery.ts|withToolChoiceNoneRecovery>askInWords|inner.generate", count: 1, class: "masked", reason: "Recovery wrapper masks the request before its call and derives each re-ask from the masked request.", maskedBy: "maskModelRequestForProvider" },
  { site: "tool-choice-none-recovery.ts|withToolChoiceNoneRecovery>resend|inner.generate", count: 1, class: "masked", reason: "Recovery wrapper masks the request before its call and derives each re-ask from the masked request.", maskedBy: "maskModelRequestForProvider" },
  { site: "tool-choice-none-recovery.ts|withToolChoiceNoneRecovery>value|inner.generate", count: 1, class: "masked", reason: "Recovery wrapper masks the request before its call and derives each re-ask from the masked request.", maskedBy: "maskModelRequestForProvider" },
  { site: "tool-choice-none-recovery.ts|withToolChoiceNoneRecovery|inner.stream.bind", count: 1, class: "masked", reason: "Recovery wrapper captures the inner stream that its stream calls after masking.", maskedBy: "maskModelRequestForProvider" },
  { site: "tool-choice-none-recovery.ts|withToolChoiceNoneRecovery>value|innerStream", count: 1, class: "masked", reason: "Recovery wrapper's stream masks the request, then calls the captured inner stream.", maskedBy: "maskModelRequestForProvider" },
  { site: "tool-forge-loop.ts|runForgeLoop|codegenPort.generate", count: 1, class: "not-a-provider", reason: "An IterativeCodegenPort's generate(gap, entries, failures), not a model provider." },
  { site: "tool-model-call.ts|askHelperModel|generateViaStream", count: 1, class: "masked", reason: "askHelperModel builds its own system and user request for a tool's helper model. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "understand-first.ts|runUnderstanding|opts.generate", count: 1, class: "reviewed-unmasked", reason: "Understand-first sends its own instruction-understanding prompt through a caller-injected generate." },
  { site: "verified-tree-society-adapter.ts|llmNodeDecomposer|generateViaStream", count: 1, class: "masked", reason: "Tree decomposer builds its own request from a goal node. The generate branch of generateViaStream sends it as built; its stream branch masks protected origins only.", maskedBy: "generateViaStream" },
  { site: "watsonx-chat.ts|WatsonxChatProvider.generate|this.inner.generate", count: 1, class: "masked", reason: "watsonx transport masks the request on entry to generate before delegating.", maskedBy: "maskModelRequestForProvider" },
  { site: "watsonx-chat.ts|WatsonxChatProvider.stream|this.inner.stream", count: 1, class: "masked", reason: "watsonx transport masks the request on entry to stream before delegating.", maskedBy: "maskModelRequestForProvider" },
];

function siteKey(site: FoundSite): string {
  return `${site.file}|${site.enclosing}|${site.callee}`;
}

describe("Core provider request mask census", () => {
  it("C01 every provider generate or stream call site and forwarder call in Core source is in the census, with its exact count", () => {
    const { sites } = census();
    const found = new Map<string, FoundSite[]>();
    for (const site of sites) found.set(siteKey(site), [...(found.get(siteKey(site)) ?? []), site]);
    const listed = new Map(CENSUS.map((entry) => [entry.site, entry]));
    const unlisted = [...found].filter(([key]) => !listed.has(key))
      .map(([key, at]) => `${key} at ${at.map((site) => `${site.file}:${site.line}`).join(", ")}`);
    const miscounted = [...found].filter(([key, at]) => listed.has(key) && listed.get(key)!.count !== at.length)
      .map(([key, at]) => `${key}: census ${listed.get(key)!.count}, source ${at.length} (${at.map((site) => site.line).join(", ")})`);
    const stale = CENSUS.filter((entry) => !found.has(entry.site)).map((entry) => entry.site);
    // A new site needs a review: add it to the census with its class and a one-line reason.
    expect(unlisted, "provider call sites missing from the census").toEqual([]);
    expect(miscounted, "census counts that differ from the source").toEqual([]);
    expect(stale, "census entries with no site in the source").toEqual([]);
  }, 120_000);

  it("C02 each entry is listed once, carries a reason, and a masked entry names a masking call its file makes", () => {
    const { sources } = census();
    expect(new Set(CENSUS.map((entry) => entry.site)).size).toBe(CENSUS.length);
    for (const entry of CENSUS) {
      expect(entry.count, entry.site).toBeGreaterThan(0);
      expect(entry.reason.trim().length, entry.site).toBeGreaterThan(0);
      const file = entry.site.slice(0, entry.site.indexOf("|"));
      if (entry.class === "masked") {
        expect(entry.maskedBy, entry.site).toBeDefined();
        expect(callsMask(sources.get(file) ?? "", entry.maskedBy!), `${entry.site} calls ${entry.maskedBy}`).toBe(true);
      } else {
        expect(entry.maskedBy, entry.site).toBeUndefined();
      }
    }
  }, 120_000);

  it("C03 the scanner sees every call form the census relies on", () => {
    const sample = [
      "const stream = provider.stream.bind(provider);",
      "const looked = ownField(provider, \"generate\");",
      "async function run(provider, generate, request) {",
      "  await provider.generate(request); await provider?.stream(request); await provider.stream!(request);",
      "  await provider[\"generate\"](request); await generate.call(provider, request);",
      "  await Reflect.apply(generate, provider, [request]); await looked.call(provider, request);",
      "  for await (const event of stream(request)) void event;",
      "  await generateViaStream(provider, request);",
      "}"
    ].join("\n");
    const sites = scan("sample.ts", sample).map((site) => `${site.form} ${site.enclosing} ${site.callee}`);
    expect(sites).toEqual([
      "bound-capture <module> provider.stream.bind",
      "member-call run provider.generate",
      "member-call run provider?.stream",
      "member-call run provider.stream",
      "member-call run provider[\"generate\"]",
      "indirect-call run generate.call",
      "indirect-call run Reflect.apply(generate)",
      "indirect-call run looked.call",
      "captured-call run stream",
      "forwarder-call run generateViaStream"
    ]);
  });
});
