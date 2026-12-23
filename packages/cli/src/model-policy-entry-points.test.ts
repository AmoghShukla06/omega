import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Every place in the CLI that turns a model choice into something that can call a model, read from the source.
 *
 * A place is a top-level function that uses a BUILDER: a provider factory from another Omega package, or a CLI
 * resolver that hands back an unchecked provider (`passes`, below). Each one is listed here as `checked`, `passes` or
 * exempt with a reason, and with how many times it uses a builder. A new place, or one more use in a listed place,
 * fails until somebody decides which it is: ask `model-policy.ts`, or say why nothing is sent.
 */
const SRC = path.dirname(fileURLToPath(import.meta.url));

/** The functions that apply the managed model policy, and the local ones that call them. */
const GATES =
  /\b(?:requirePermittedModel|modelRefusal|resolvedModelRefusal|permittedBackend|managedModelRefusal|checkCurrentModelPolicy|permittedWebModel|permittedClaudeCodeModel|permittedFetch)\(/u;

/** Names from `@omega/*` that look like provider factories (`create…FromProvider` takes one instead). */
const FACTORY =
  /^(?!\w+FromProvider$)(?:create\w*(?:Provider|ProviderFromModel|MultimodalAdapters)|[A-Z]\w*Provider|gatewayModel|runClaudeCodeWorker|runOmegaAgentsCli)$/u;

/** The CLI's own factory: its provider starts the Claude Code binary. */
const LOCAL_FACTORIES = ["createClaudeCodeChatProvider"];

/** Factories that call no chosen model: what each one is instead. */
const NOT_A_MODEL_CHOICE: Readonly<Record<string, string>> = {
  EchoModelProvider: "offline, sends nothing",
  createRetryingModelProvider: "wraps a provider",
  createSpendBudgetedModelProvider: "wraps a provider",
  createClthFusionProvider: "combines providers",
  createModelBidderProvider: "takes a provider",
  createCapabilityScorerProvider: "scores without a model",
  createOmegaBufferedStreamingSpeechProvider: "speech",
  createOmegaOpenAISpeechProvider: "speech",
  createEnvironmentOmegaSecretProvider: "secrets",
  createHttpOmegaSecretProvider: "secrets",
};

type Place = readonly [uses: number, verdict: "checked" | "passes" | `exempt: ${string}`];
const PLACES: Readonly<Record<string, Place>> = {
  // Commands.
  "backend-provider.ts > resolveBackendProvider": [1, "checked"], // run, contract, society, mcp serve, web --backend <vendor>
  "backend-provider.ts > resolveUncapped": [2, "passes"],
  "run-spec-file.ts > coreRouteProvider": [1, "passes"],
  "cli-main.ts > tryCreateProviderFromSpecModel": [1, "checked"], // run and contract without --backend
  "cli-main.ts > createUncappedProvider": [2, "checked"], // --provider: eval, worker, optimize, simulate and the rest
  "cli-main.ts > main": [1, "checked"], // agents
  "auth-command.ts > authStatus": [
    1,
    "exempt: reads which key is in use and sends no model request",
  ],
  "cli-model-providers.ts > vendorProvider": [2, "checked"],
  "cli-model-providers.ts > vertexProvider": [1, "checked"],
  "code-worker-provider-setup.ts > codeWorkerProviderFromArgs": [4, "checked"],
  "code-worker-claude-code-route.ts > runClaudeCodeCodeWorker": [1, "checked"],
  "gaia-command.ts > gaiaModelTiers": [1, "checked"],
  "gaia-command.ts > gaiaTiers": [2, "passes"],
  "model-resolver.ts > resolveModelTiers": [2, "passes"],
  "learn-loop-evaluation.ts > defaultLearnLoopProviderFactory": [1, "checked"], // the grader too
  "memory-multimodal.ts > resolveAdaptersFromEnv": [2, "checked"],
  "model-command.ts > modelSmokeProviderFromArgs": [2, "checked"], // model smoke, conformance and kit
  "os-serve-provider.ts > resolveOsServeProvider": [1, "checked"],
  "runs-search.ts > aiSearch": [1, "checked"],
  "setup-command.ts > standaloneLiveModelSmokeCheck": [1, "checked"],
  "society-run-command.ts > resolveSocietyModel": [1, "checked"], // every member, judge and summary runs on it
  "web-command.ts > resolveWebProvider": [2, "checked"],
  "web-agent-spec.ts > resolveWebVertexProvider": [1, "passes"],
  // Chat: the launch and each switch are checked, by the functions that call these resolvers.
  "chat-command.ts > runChatCommand": [2, "checked"],
  "chat-command/startup.ts > resolveChatCommandStartup": [2, "passes"],
  "chat/startup-runtime.ts > resolveChatStartupRuntime": [1, "passes"],
  "chat/tui/live-controller.ts > createLiveTuiController": [4, "checked"],
  "chat/tui/provider-rebind.ts > resolveTuiProviderRebind": [5, "passes"],
  "chat/tui/provider-rebind.ts > resolveTuiClaudeCodeProviderRebind": [1, "passes"],
  "chat/tui/provider-rebind.ts > resolveTuiConnectProviderRebind": [1, "passes"],
  "chat/tui/provider-rebind.ts > resolveTuiVertexProviderRebind": [1, "passes"],
  "chat/slash-command-composition.ts > createChatSlashComposition": [
    1,
    "exempt: /model asks the policy (chat/model-surface.ts) before it calls this switch",
  ],
  // What those resolvers are made of.
  "chat/backend-resolution.ts > resolveChatBackend": [12, "passes"],
  "chat/backend-resolution.ts > resolveCanonicalModelSelection": [2, "passes"],
  "chat/backend-resolution.ts > tryCreateOneKeyGatewayProvider": [1, "passes"],
  "chat/claude-code-backend.ts > resolveClaudeCodeChatBackend": [1, "passes"],
  "chat/custom-providers/resolve.ts > resolveCustomProviderBackend": [3, "passes"],
  "chat/gateway-billed-cost.ts > createGatewayChatProvider": [3, "passes"],
  "chat/vertex-backend.ts > resolveVertexChatBackend": [2, "passes"],
  "connect/backend.ts > buildProvider": [8, "passes"],
  "connect/backend.ts > resolveConnectBackend": [3, "passes"],
  "connect/configured-endpoint.ts > azureApiKeyProvider": [1, "passes"],
  "providers/resolve-selection.ts > buildTransport": [3, "passes"],
  "providers/resolve-selection.ts > resolveModelSelection": [2, "passes"],
  // Built to read a name or a route, never called.
  "auth-command.ts > storeApiKey": [1, "exempt: names the model a new key will use; sends nothing"],
  "backend-name-refusal.ts > isCoreModelVendor": [
    1,
    "exempt: asks whether core knows a vendor name; sends nothing",
  ],
  "contract-provider-defaults.ts > keylessBackendProvider": [
    1,
    "exempt: stands in for a missing key in a contract check; sends nothing",
  ],
  "contract-provider-defaults.ts > providerForModel": [
    1,
    "exempt: reads the provider's declaration for a contract check; sends nothing",
  ],
  "contract-registries.ts > releaseContractProviders": [
    1,
    "exempt: reads the provider's declaration for a release contract; sends nothing",
  ],
  "providers/providers-command.ts > check": [
    1,
    "exempt: checks a key by listing models; no model is called",
  ],
};

function sources(): readonly string[] {
  return readdirSync(SRC, { recursive: true })
    .map((file) => String(file).split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/u.test(file) && !/\.(?:test|test-helper|d)\.tsx?$/u.test(file));
}

interface SourceFacts {
  readonly file: string;
  readonly source: ts.SourceFile;
  /** Local name → the name its module exports, for imports from `@omega/*`. */
  readonly imported: ReadonlyMap<string, string>;
}

function readSource(file: string): SourceFacts {
  const source = ts.createSourceFile(
    file,
    readFileSync(path.join(SRC, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const imported = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.startsWith("@omega/")
    ) {
      const bindings = node.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const item of bindings.elements)
          imported.set(item.name.text, (item.propertyName ?? item.name).text);
      }
    }
    // const { a, b: c } = await import("@omega/…")
    if (ts.isObjectBindingPattern(node) && /import\("@omega\//u.test(node.parent.getText(source))) {
      for (const item of node.elements)
        imported.set(item.name.getText(source), (item.propertyName ?? item.name).getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { file, source, imported };
}

/** The top-level declaration `node` sits in: its name and its text. */
function placeOf(
  node: ts.Node,
  source: ts.SourceFile,
): { readonly name: string; readonly text: string } {
  let top: ts.Node = node;
  while (top.parent !== undefined && !ts.isSourceFile(top.parent)) top = top.parent;
  const named = ts.isVariableStatement(top)
    ? top.declarationList.declarations[0]?.name
    : (top as { readonly name?: ts.Node }).name;
  return { name: named?.getText(source) ?? "(module)", text: top.getText(source) };
}

/** An identifier used as a value: not a declaration, an import, an export, a key or a type. */
function isUse(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isBindingElement(parent) ||
    ts.isTypeQueryNode(parent) ||
    ts.isTypeReferenceNode(parent)
  )
    return false;
  if (ts.isExpressionWithTypeArguments(parent) || ts.isPropertySignature(parent)) return false;
  return !(
    (ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isPropertyAssignment(parent)) &&
    parent.name === node
  );
}

const FILES = sources().map(readSource);

/** Every use of a builder, by place. `resolvers` are the CLI's own functions that return an unchecked provider. */
function builderUses(
  resolvers: ReadonlySet<string>,
): Map<string, { uses: number; readonly text: string }> {
  const found = new Map<string, { uses: number; readonly text: string }>();
  for (const { file, source, imported } of FILES) {
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && isUse(node)) {
        const original = imported.get(node.text) ?? node.text;
        const factory =
          FACTORY.test(original) &&
          !Object.hasOwn(NOT_A_MODEL_CHOICE, original) &&
          (imported.has(node.text) ||
            (ts.isPropertyAccessExpression(node.parent) &&
              node.parent.name === node &&
              /^(?:createProviderFromModel|gatewayModel)$/u.test(original)));
        if (factory || resolvers.has(node.text)) {
          const place = placeOf(node, source);
          const key = `${file} > ${place.name}`;
          const entry = found.get(key) ?? { uses: 0, text: place.text };
          entry.uses += 1;
          found.set(key, entry);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

const passing = Object.entries(PLACES)
  .filter(([, [, verdict]]) => verdict === "passes")
  .map(([key]) => key.split(" > ")[1]!);
const FOUND = builderUses(new Set([...passing, ...LOCAL_FACTORIES]));

describe("every place that turns a model choice into a provider", () => {
  it("is listed, with the number of times it builds one", () => {
    const found = Object.fromEntries([...FOUND].map(([key, { uses }]) => [key, uses]).sort());
    const listed = Object.fromEntries(
      Object.entries(PLACES)
        .map(([key, [uses]]) => [key, uses])
        .sort(),
    );
    expect(found).toEqual(listed);
  });

  it.each(
    Object.entries(PLACES)
      .filter(([, [, verdict]]) => verdict === "checked")
      .map(([key]) => key),
  )("%s asks the managed model policy", (key) => {
    expect(FOUND.get(key)?.text).toMatch(GATES);
  });

  it("lists as `passes` only a function whose callers are scanned in turn", () => {
    // A resolver nobody calls would leave its own provider unaccounted for.
    for (const name of passing) {
      const callers = [...FOUND].filter(
        ([key, { text }]) =>
          !key.endsWith(` > ${name}`) && new RegExp(`\\b${name}\\b`, "u").test(text),
      );
      expect(callers.length, name).toBeGreaterThan(0);
    }
  });

  it("starts no agent run whose provider core would build from the model id by itself", () => {
    // `runAgent` without `providers` builds one from `vendor:model`, out of this scan's sight.
    const bare: string[] = [];
    for (const { file, source, imported } of FILES) {
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          imported.get(node.expression.text) === "runAgent" &&
          !/\bproviders\b/u.test(node.getText(source))
        ) {
          bare.push(`${file} > ${placeOf(node, source).name}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(bare).toEqual([]);
  });

  it("covers the two hub commands that hand a model to a child process", () => {
    // They pass OMEGA_LIVE_MODEL to an entry's own code, so no factory shows here.
    const naming = FILES.filter(({ source }) => /\bOMEGA_LIVE_MODEL: /u.test(source.text));
    expect(naming.map(({ file }) => file).sort()).toEqual(["hub/hub-check.ts", "hub/hub-run.ts"]);
    for (const { file, source } of naming)
      expect(source.text, file).toMatch(/modelRefusal\(io\.env, model\)/u);
  });
});
