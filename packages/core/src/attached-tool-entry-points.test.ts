import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import {
  InMemoryForgedToolStore,
  OMEGA_TOOL_COMPOSITION_PROTOCOL,
  RuntimeToolForge,
  ToolRegistry,
  createComposedToolFromProposal,
  createFullAccessAgentToolkit,
  createReversibleToolRegistry,
  makeForgedToolRecord,
  syncForgedToolsIntoRegistry,
  type IterativeCodegenOutput,
  type JsonValue,
  type ToolApprovalPolicy,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";

// Ruling 79 (the F-L02-05 class): every path that attaches or restores a forged, synced or composed tool takes its
// annotations from ONE function, `attachedToolAnnotations`, and a governed registry refuses a tool with none. This
// file is a guard over the source, not a proof. It fails on: a new @omega/core export whose name matches ATTACH_NAME;
// a new call of an attach primitive (CALL_SITES) or of an entry point or forged-code runner, in any package
// (ENTRY_CALLERS); a compile or restore without the annotations; a second builder of the annotations; and a new file
// or call that runs a tool through a registry's `execute` (through a receiver named ...registry or ...Registry) or
// evaluates code with `new Function` (EXECUTION_SITES). A composer or loader under another name that does neither,
// such as one that calls a tool definition's own `execute`, passes it. Add a new path to the lists only once it takes
// its annotations from the function (and, for a tool that runs other tools, routes each through `runNestedToolCall`).

const { attachedToolAnnotations, UnannotatedToolRefusedError } = core as unknown as {
  attachedToolAnnotations: (origin: unknown) => unknown;
  UnannotatedToolRefusedError: new (name: string) => Error;
};

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));
const POLICY: ToolApprovalPolicy = { mode: "always", reason: "Forged code asks." };
const ctx = {} as ToolExecutionContext;

// ---------------------------------------------------------------------------------------------------------------
// By export: every runtime export of @omega/core whose name says it forges, composes, syncs or attaches tools.
// ---------------------------------------------------------------------------------------------------------------

const ATTACH_NAME = /forg|compos(e|ed)tool|composite|syncforged|attachedtool|agenttoolkit|extendtoolset|reversibletool|unannotated/i;

/** Exports that attach or restore a tool, and how each takes its annotations from the function. */
const ATTACHES: Record<string, string> = {
  attachedToolAnnotations: "the one annotation function",
  UnannotatedToolRefusedError: "what a governed registry throws for a tool with no annotations (case below)",
  createFullAccessAgentToolkit: "forge_tool, compose_tool, sync_tools and the build-time sync (cases below)",
  syncForgedToolsIntoRegistry: "attachableDefinition -> attachedToolAnnotations (cases below)",
  compileForgedToolDefinition: "its 4th argument is the annotations; every call site passes them (call-site table)",
  createComposedToolFromProposal: "attachedToolAnnotations({ kind: \"composite\" }) (case below)",
  RuntimeToolForge: "restoredTool and makeProvenToolFactory -> attachedToolAnnotations (cases below)",
  runForgeLoop: "registers what its caller's toolFactory builds; RuntimeToolForge's factory annotates (call-site table)",
  extendToolsetForGap: "registers what its caller's toolFactory builds; runForgeLoop passes RuntimeToolForge's",
  createForgeTool: "the runtime's forge control: it calls RuntimeToolForge.forge",
  ReversibleToolRegistry: "the registry the toolkit and RuntimeToolForge attach into; governed by them (governToolRegistry)",
  createReversibleToolRegistry: "as ReversibleToolRegistry"
};

/** Exports whose names match but which attach nothing. */
const ATTACHES_NOTHING: Record<string, string> = {
  forgetMemorySelections: "drops a forgotten record's cached memory selections (@omega/memory); the name matches only through \"forget\"",
  admitForgedToolGoverned: "decides an adoption and saves the record; RuntimeToolForge attaches",
  createForgeGovernedAdmission: "builds that seam",
  buildDefaultForgeProbePlan: "builds a probe plan",
  composeTool: "returns a proposal, not a tool",
  createComposeTool: "a tool that returns proposals",
  isCompositeToolProposal: "a type guard",
  CompositeTraceSink: "a trace sink",
  createCoreAgentToolkit: "the built-in tools, nothing forged or composed",
  createForgeEmbedder: "an embedder",
  FORGE_EMBEDDING_DIM: "a constant",
  FORGE_TOOL_NAME: "a constant",
  executeForgedToolInSandbox: "runs forged code in a sandbox; attaches nothing",
  runForgedTest: "runs a forged test",
  ForgedToolCallError: "the error a failing forged call rejects with",
  runForgedTestInProcess: "runs a forged test against code compiled by its caller",
  runForgedTestInSandbox: "runs a forged test in a sandbox",
  nodeForgeEntrySymbol: "reads a body's entry symbol",
  readForgeRuntimeSpec: "reads a record's runtime spec",
  forgedValuesEqual: "compares values",
  FileForgedToolStore: "a store of records",
  InMemoryForgedToolStore: "a store of records",
  VersionedFileForgedToolStore: "a store of records",
  VersionedForgedToolLog: "a store of records",
  makeForgedToolRecord: "builds a record",
  upsertForgedToolRecord: "merges records",
  mergeForgedToolRecord: "merges records",
  forgedToolRecordFromJson: "reads a record",
  forgedToolRecordToJson: "writes a record",
  isAdoptedForge: "a predicate",
  isForgeDecision: "a predicate",
  mergeBackForgedCode: "merges a lane's code with git",
  proposeForgeCandidates: "a proposal",
  proposeToolForGap: "a proposal",
  OMEGA_FORGE_SANDBOX_RUNTIME_PROTOCOL: "a constant",
  OMEGA_FORGE_TOOL_PROTOCOL: "a constant",
  OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL: "a constant",
  OMEGA_FORGED_TOOL_VERSIONING_PROTOCOL: "a constant",
  OMEGA_RUNTIME_TOOL_FORGE_PROTOCOL: "a constant",
  OMEGA_TOOL_FORGE_LOOP_PROTOCOL: "a constant",
  OMEGA_TOOL_FORGE_PROTOCOL: "a constant",
  ForgeCodegenUnparseableError: "an error a forge fails with",
  ForgeNoTestsError: "an error a forge fails with",
  isForgeFailureError: "a predicate",
  forgeNotAdoptedReason: "reads why a forge adopted nothing",
  normaliseForgedToolName: "normalises a model-written tool name; attaches nothing",
  FORGED_TOOL_NAME_MAX: "a constant",
  isUntestedForgeStub: "a predicate (the stub is never attached)",
  UNTESTED_FORGE_STUB_CODE: "a constant"
};

// ---------------------------------------------------------------------------------------------------------------
// By call site: where the source builds or registers an attached tool. Counts are of code, comments excluded.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Per file: how many times the code calls each attach primitive. A new call site changes a count.
 * - agent-toolkit.ts: `register` x4 is the toolkit's own controls (forge_tool, compose_tool, sync_tools,
 *   tool_search), each with its own annotations.
 * - agent-toolkit-forge.ts: `compileForgedToolDefinition` x3 (forge_tool in a sandbox and in this process, a stored
 *   record moved to the sandbox), each with `attachAnnotations` -> `attachedToolAnnotations`; `restoreForgedToolDefinition`
 *   x1 (the sync); `register` x4 (a forged tool, a synced tool, a rebuilt composite, the `attachTo` mirror of a
 *   tool already registered).
 * - agent-toolkit-compose.ts: `makeCompositeTool` x2 (compose_tool, a composite rebuilt from the store), annotated
 *   inside by `attachedToolAnnotations`; `register` x1 (compose_tool's composite).
 * - forged-tool-restore.ts: `compileForgedToolDefinition` x2, with the annotations its caller passes.
 * - runtime-tool-forge.ts: `restoreForgedToolDefinition` x1 (`restoredTool`); `register` x2 (the restore when the
 *   forge is built, and the tool a failed repair puts back, both from `restoredTool`); `attachedToolAnnotations` x2
 *   (`restoredTool` and the factory of adopted tools).
 * - tool-self-extension.ts: `register` x4 (the reversible registry itself, and the forge loop registering what its
 *   caller's `toolFactory` built: RuntimeToolForge's factory annotates).
 * - tool-composition.ts: `createComposedToolFromProposal`'s composite.
 * - forged-tool-handle.ts: the runtime's stand-in for a forged tool (forge-run-offer.ts registers it); in a governed
 *   registry a tool with no annotations of its own takes the registry's policy from `attachedToolAnnotations`.
 * - cli/src/chat/forged-tools.ts: the CLI society's stored forged tools (`forgedToolsAsDefinitions`).
 */
const CALL_SITES: Record<string, Partial<Record<"compileForgedToolDefinition" | "restoreForgedToolDefinition" | "makeCompositeTool" | "register" | "attachedToolAnnotations", number>>> = {
  "core/src/agent-toolkit.ts": { register: 4 },
  "core/src/agent-toolkit-forge.ts": { compileForgedToolDefinition: 3, restoreForgedToolDefinition: 1, register: 4, attachedToolAnnotations: 1 },
  "core/src/agent-toolkit-compose.ts": { makeCompositeTool: 2, register: 1, attachedToolAnnotations: 1 },
  "core/src/forged-tool-restore.ts": { compileForgedToolDefinition: 2 },
  "core/src/runtime-tool-forge.ts": { restoreForgedToolDefinition: 1, register: 2, attachedToolAnnotations: 2 },
  "core/src/tool-self-extension.ts": { register: 4 },
  "core/src/tool-composition.ts": { attachedToolAnnotations: 1 },
  "core/src/forged-tool-handle.ts": { attachedToolAnnotations: 1 },
  "core/src/society-capability-code.ts": { attachedToolAnnotations: 1 },
  "cli/src/chat/forged-tools.ts": { attachedToolAnnotations: 1 }
};

/**
 * Per file, in every package: the calls of each public attach entry point, and of each primitive that turns forged
 * code into something that runs. A new caller changes a count. Why none of these attaches a tool unannotated:
 * - agent-harness/src/agent/organs.ts: the harness agent's `RuntimeToolForge`, with no store and no
 *   `governedAdmission`, so it restores nothing; the tools it adopts come from its factory (`attachedToolAnnotations`).
 * - agent-harness/src/agent/toolkit.ts: a toolkit with `enableForge: false` and `enableCompose: false` and no store.
 * - cli/src/chat/chat-forge-wiring.ts: `omega chat`'s forge, a `RuntimeToolForge` subclass, with a store and `forgedToolApproval` on-risk.
 * - cli/src/code-worker-tool-forge.ts: `omega code-worker`'s `RuntimeToolForge` on the shared `--forged-tool-store`;
 *   with `--forge-governed` it has `governedAdmission`, so `forgedToolApproval` defaults to `always`.
 * - cli/src/chat/forged-tools.ts: `runForgedTool` is the body of `forgedToolsAsDefinitions`, whose tools are annotated
 *   by `attachedToolAnnotations`; cli/src/chat/tui/live-controller.ts attaches those.
 * - core/src/agent-toolkit.ts: the build-time sync, with the toolkit's attach policy.
 * - core/src/agent-toolkit-forge.ts: `syncForgedTools` from `sync_tools` and `syncForgedToolsIntoRegistry`;
 *   `rebuildComposite` (a composite from the store, annotated in `makeCompositeTool`); `compileImplementation` and
 *   `executeForgedToolInSandbox` run `forge_tool`'s smoke test of the code this member just wrote, before it attaches.
 * - core/src/forge-probe-plan-default.ts: the governed admission's probe of a candidate this member just wrote.
 * - core/src/forged-tool-persistence.ts: the bodies of `compileForgedToolDefinition`, which every caller gives annotations.
 * - core/src/forged-tool-versioning.ts: `rollback` runs a stored pure version's tests (`rerunStoredTests`); it
 *   registers nothing, and the code's function is dropped after the tests.
 * - core/src/runtime-tool-forge.ts: the validator and the probes (the code probe too) of code its codegen just wrote, and the factory
 *   (`makeProvenToolFactory`, `makeSandboxProvenTool`) that annotates what `runForgeLoop` registers.
 * - core/src/society-capability-code.ts: `createSandboxCapabilityRunner` runs admission tests and adopted calls
 *   through `executeForgedToolInSandbox`; it attaches nothing. `societyCapabilityTool` supplies the callable tool's
 *   annotations through attachedToolAnnotations (forged, always-approve); runSociety applies memberApproval.
 *   The approval/refusal and sandbox-runner controls live in society-capability-plane-sharing.test.ts.
 * - core/src/tool-forge-loop.ts: `runForgeLoop` calls `extendToolsetForGap` with its caller's factory.
 */
const ENTRY_CALLERS: Record<string, Record<string, number>> = {
  "agent-harness/src/agent/organs.ts": { "new RuntimeToolForge": 1 },
  "agent-harness/src/agent/toolkit.ts": { createFullAccessAgentToolkit: 1 },
  "cli/src/chat/forged-tools.ts": { runForgedTool: 1 },
  "cli/src/chat/chat-forge-wiring.ts": { "new ChatRuntimeToolForge": 1 },
  "cli/src/chat/tui/live-controller.ts": { forgedToolsAsDefinitions: 1 },
  "cli/src/code-worker-tool-forge.ts": { "new RuntimeToolForge": 1 },
  "core/src/agent-toolkit.ts": { syncForgedTools: 1 },
  "core/src/agent-toolkit-forge.ts": { compileImplementation: 1, executeForgedToolInSandbox: 1, rebuildComposite: 2, syncForgedTools: 2 },
  "core/src/forge-probe-plan-default.ts": { compileImplementation: 1 },
  "core/src/forged-tool-persistence.ts": { compileImplementation: 1, executeForgedToolInSandbox: 1 },
  "core/src/forged-tool-versioning.ts": { compileImplementation: 1 },
  "core/src/runtime-tool-forge.ts": { compileImplementation: 2, executeForgedToolInSandbox: 3, makeProvenToolFactory: 2, makeSandboxProvenTool: 1, runForgeLoop: 2 },
  "core/src/society-capability-code.ts": { executeForgedToolInSandbox: 1 },
  "core/src/tool-forge-loop.ts": { extendToolsetForGap: 1 }
};

/**
 * Per file, in every package: the calls of a registry's `execute` (a receiver named `...registry` or `...Registry`),
 * the shape of a tool that runs other tools, and the code evaluated with `new Function`, the shape of a loader that
 * turns stored code into a tool. A new one changes a count. Why none is a tool run unchecked:
 * - agent-server/src/acp-server.ts: the ACP read-only workspace agent's run of a model's call. It is a host's tool loop,
 *   as mcp-server.ts is, not a tool that runs other tools: only a name in ACP_READ_ONLY_WORKSPACE_TOOL_NAMES runs, each
 *   built-in tool checked `readOnly` and not `mutating` when its registry (`validateInput: true`) is built.
 * - browser-tools-provider/src/index.ts: `evaluateWithUrlProjection` composes its own collector's source for a page.
 * - core/src/forged-context.ts: the forged context's own check, before any forged code, that turning a string into code
 *   throws there. Forged code itself is compiled there as a `vm.Script` and run in that context:
 *   `compileForgedBody`, behind `compileImplementation` (in ENTRY_CALLERS), and the parse-only `forgedBodyParses`.
 * - core/src/mcp-server.ts: the server's run of a client's call after its approval rule, and its runner of a
 *   composite's step (`runNestedCall`: the input-schema check, approval, `toolTimeoutMs`).
 * - core/src/nested-tool-call.ts: the runtime's runner of a composite's step, after the run's checks.
 * - core/src/runtime-tool-forge.ts: the text of the admission's refusal of an eval shim (a string, not a call).
 * - core/src/tool-composition.ts: `createComposedToolFromProposal`'s step, inside `runNestedToolCall`.
 * - cli/src/chat/orchestration-script-engine.ts, `new Function("")` (PINNED_PROBE): REASON_PROBE. Pinned to that exact
 *   text, inside the ORCHESTRATION_REALM_PRELUDE_SOURCE template only; any other argument, or the same text anywhere
 *   else, counts as a plain unregistered `new Function`.
 * - cli/src/chat/orchestration-script-engine.ts, `vm.Script` x2 (the realm's `run` and the main script): REASON_VM_SCRIPT.
 * - cli/src/chat/orchestration-script-engine.ts, `new vm.Script(ORCHESTRATION_ENGINE_FACTORY_SOURCE, ...).runInThisContext()`
 *   (REASON_FACTORY): the host-side build of the engine's session factory, used by the inline host that tests use. Pinned
 *   to the sha256 of the constant's declaration, which has exactly three interpolations (the prelude, the network refusal
 *   and the network module list), each a module-level constant; the cli test orchestration-script-inline-host-confined.test.ts
 *   pins the sha256 of the evaluated string and shows no non-test source imports the inline host or the session function.
 *   User script text reaches only the two realm `vm.Script` sites above, which run in the confined context.
 * - core/src/forged-context.ts, `const PRELUDE`, `const CALL`, `const POLL` (REASON_FORGED): each pinned to the sha256 of its
 *   declaration. `forgedBodyParses` compiles and does not run; `compileForgedBody` compiles into the context made with
 *   FORGED_CONTEXT_OPTIONS (pinned to its exact text, `codeGeneration` {strings:false, wasm:false}) and runs there only;
 *   the file has no `runInThisContext`.
 * - cli/src/society/share-tools-sandbox.ts `const JITLESS_PROBE`, core/src/forge-sandbox-runtime.ts `const NODE_JITLESS_PROBE`
 *   and bridge-runtime-node/src/registry.mjs `const parser` (REASON_PROBE_STRING, REASON_PARSER): each pinned to its exact
 *   declaration text, and every other use of the name is an argv element (`"-e", NAME`) or an equality test against one.
 * The census walks the TypeScript sources of every package and the `.mjs` sources of bridge-runtime-node (WALKED_MJS). A path
 * is exempt by class only: a test file, or `*.fixture.*` (studio/src/worker/core-origin.fixture.mjs); no content exempts a file.
 * The census also counts the `node:vm` compile and eval sites: `new vm.Script`, `vm.compileFunction`, `vm.runInContext`,
 * `vm.runInNewContext`, `vm.runInThisContext` and `new vm.SourceTextModule`, written through `vm` or an alias, an
 * alias from `import X from "node:vm"`, `import * as X`, `const X = require("node:vm")`, a named import or destructured
 * require (`Script`, `compileFunction`, ...), or an inline `require("node:vm").X`, in code or in a string. A method call on
 * a compiled Script instance (`script.runInContext(ctx)`) is not a module function and is not counted: the compile is.
 */
const PINNED_PROBE = 'new Function("") in ORCHESTRATION_REALM_PRELUDE_SOURCE';
const REASON_PROBE = "realm codegen-off self-check: runs only inside the vm realm created with codeGeneration {strings:false, wasm:false}; builds nothing it keeps; the host refuses a realm whose report says codegen is on (host.ts:256-262, :568)";
const REASON_VM_SCRIPT = "compiles the user's orchestration script into the confined realm by design";
const ENGINE = "cli/src/chat/orchestration-script-engine.ts";
const FORGED = "core/src/forged-context.ts";
const SHARE_TOOLS = "cli/src/society/share-tools-sandbox.ts";
const FORGE_RUNTIME = "core/src/forge-sandbox-runtime.ts";
const REGISTRY = "bridge-runtime-node/src/registry.mjs";
const KEY_FACTORY_CALL = "new vm.Script(ORCHESTRATION_ENGINE_FACTORY_SOURCE).runInThisContext()";
const KEY_PARSES = "forgedBodyParses compiles only";
const KEY_COMPILE = "compileForgedBody compiles into the forged context";
const REASON_FACTORY = "host-side build of the engine's session factory from a module-level constant pinned by sha256 (three interpolations, each a module-level constant); the inline host that calls it is imported only by test helpers and the default host is the confined child; user script text reaches only the confined realm sites";
const REASON_FORGED = "forged tool body compiled into the confined forged context; the host context does not run it";
const REASON_PROBE_STRING = "constant probe `typeof WebAssembly`, passed only as an argument to a child node process";
const REASON_PARSER = "constant parser source passed only as the `-e` argument of a child node process; it constructs a SourceTextModule to read import specifiers and does not link or evaluate it";
type ExecutionKey = "registry.execute" | "new Function" | typeof PINNED_PROBE | "vm.Script" | "vm.compileFunction" | "vm.runInContext" | "vm.runInNewContext" | "vm.runInThisContext" | "vm.SourceTextModule" | typeof KEY_FACTORY_CALL | typeof KEY_PARSES | typeof KEY_COMPILE | `const ${string}`;
const EXECUTION_SITES: Record<string, Partial<Record<ExecutionKey, number>>> = {
  "agent-server/src/acp-server.ts": { "registry.execute": 1 },
  "browser-tools-provider/src/index.ts": { "new Function": 1 },
  [FORGED]: { "new Function": 1, "const PRELUDE": 1, "const CALL": 1, "const POLL": 1, "const FORGED_CONTEXT_OPTIONS": 1, [KEY_PARSES]: 1, [KEY_COMPILE]: 1 },
  "core/src/mcp-server.ts": { "registry.execute": 2 },
  "core/src/nested-tool-call.ts": { "registry.execute": 1 },
  "core/src/runtime-tool-forge.ts": { "new Function": 1 },
  "core/src/tool-composition.ts": { "registry.execute": 1 },
  [ENGINE]: { [PINNED_PROBE]: 1, "vm.Script": 2, "const ORCHESTRATION_ENGINE_FACTORY_SOURCE": 1, [KEY_FACTORY_CALL]: 1 },
  [SHARE_TOOLS]: { "const JITLESS_PROBE": 1 },
  [FORGE_RUNTIME]: { "const NODE_JITLESS_PROBE": 1 },
  [REGISTRY]: { "const parser": 1 }
};

/** Why each pinned or vm entry of EXECUTION_SITES is registered, by `file key`. */
const EXECUTION_REASONS: Record<string, string> = {
  [`${ENGINE} ${PINNED_PROBE}`]: REASON_PROBE,
  [`${ENGINE} vm.Script`]: REASON_VM_SCRIPT,
  [`${ENGINE} const ORCHESTRATION_ENGINE_FACTORY_SOURCE`]: REASON_FACTORY,
  [`${ENGINE} ${KEY_FACTORY_CALL}`]: REASON_FACTORY,
  [`${FORGED} const PRELUDE`]: REASON_FORGED,
  [`${FORGED} const CALL`]: REASON_FORGED,
  [`${FORGED} const POLL`]: REASON_FORGED,
  [`${FORGED} const FORGED_CONTEXT_OPTIONS`]: REASON_FORGED,
  [`${FORGED} ${KEY_PARSES}`]: REASON_FORGED,
  [`${FORGED} ${KEY_COMPILE}`]: REASON_FORGED,
  [`${SHARE_TOOLS} const JITLESS_PROBE`]: REASON_PROBE_STRING,
  [`${FORGE_RUNTIME} const NODE_JITLESS_PROBE`]: REASON_PROBE_STRING,
  [`${REGISTRY} const parser`]: REASON_PARSER
};

const PROBE_TEXT = "process.stdout.write(typeof WebAssembly + ',' + require('node:vm').runInNewContext('typeof WebAssembly'))";
/**
 * Constant declarations pinned by exact text or by the sha256 of the declaration statement (comments removed). A pin
 * holds only when the file declares the name once, the statement matches, and (argvOnly) every other use of the name is
 * `"-e", NAME` or `=== NAME`. A held pin takes the statement out of the `node:vm` count and adds the key
 * `const NAME`; a statement that differs, or a second declaration, leaves its sites counted and the key missing.
 * `blank: false` keeps the statement counted (the factory holds the engine's realm sites).
 */
interface DeclarationPin { readonly file: string; readonly name: string; readonly text?: string; readonly sha256?: string; readonly argvOnly?: boolean; readonly blank: boolean }
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const DECLARATION_PINS: readonly DeclarationPin[] = [
  { file: ENGINE, name: "ORCHESTRATION_ENGINE_FACTORY_SOURCE", sha256: "9e0e09e03ccdfff3c97dc37245b66a6dfa95e7a0916a46615a2d04554a9f3c67", blank: false },
  { file: FORGED, name: "PRELUDE", sha256: "649fd0125f5eb583e241fb5ce541db7ebde200573677a58310bdd26ac6f2b5cf", blank: true },
  { file: FORGED, name: "CALL", sha256: "d81936221f012ee46694dab1173302060cf8efa2602bb15321634ac8fb85260e", blank: true },
  { file: FORGED, name: "POLL", sha256: "f0fdb73c7ce90ec8c1bf2b2f75078141b20ef3db28c557a01bf27c26406092e0", blank: true },
  { file: FORGED, name: "FORGED_CONTEXT_OPTIONS", text: 'export const FORGED_CONTEXT_OPTIONS = Object.freeze({\n  name: "omega forged tool",\n  codeGeneration: Object.freeze({ strings: false, wasm: false }),\n  microtaskMode: "afterEvaluate"\n} as const);', blank: true },
  { file: SHARE_TOOLS, name: "JITLESS_PROBE", text: `const JITLESS_PROBE = "${PROBE_TEXT}";`, argvOnly: true, blank: true },
  { file: FORGE_RUNTIME, name: "NODE_JITLESS_PROBE", text: `const NODE_JITLESS_PROBE = "${PROBE_TEXT}";`, argvOnly: true, blank: true },
  { file: REGISTRY, name: "parser", text: "const parser = \"const {SourceTextModule}=require('node:vm');const source=require('node:fs').readFileSync(0,'utf8');process.stdout.write(JSON.stringify(new SourceTextModule(source).dependencySpecifiers));\";", argvOnly: true, blank: true }
];

/** The one exact call that builds the host-side factory; counted under KEY_FACTORY_CALL only while the factory's declaration pin holds. */
const FACTORY_CALL = 'new vm.Script(ORCHESTRATION_ENGINE_FACTORY_SOURCE, { filename: "omega-orchestration-engine.js" }).runInThisContext()';

const ENTRY_POINTS = [
  "new RuntimeToolForge",
  "new ChatRuntimeToolForge",
  "createFullAccessAgentToolkit",
  "syncForgedToolsIntoRegistry",
  "syncForgedTools",
  "createComposedToolFromProposal",
  "rebuildComposite",
  "forgedToolsAsDefinitions",
  "runForgedTool",
  "compileImplementation",
  "executeForgedToolInSandbox",
  "makeProvenToolFactory",
  "makeSandboxProvenTool",
  "runForgeLoop",
  "extendToolsetForGap"
] as const;

/** Packages whose `.mjs` sources (product code, not tests or fixtures) the census walks as well as their TypeScript. */
const WALKED_MJS: readonly string[] = ["bridge-runtime-node"];

/** Whether the census reads a source file: by path class only (a test file, a declaration file or `*.fixture.*` is exempt); content does not exempt a file. */
function censusReads(name: string, pkg = "", mjsPackages: readonly string[] = WALKED_MJS): boolean {
  if (/\.(test|live\.test|d|fixture|child)\.ts$/.test(name) || /\.(test|fixture)\.mjs$/.test(name)) return false;
  return /\.ts$/.test(name) || (/\.mjs$/.test(name) && mjsPackages.includes(pkg));
}

/** Source of every non-test TypeScript file under packages/<pkg>/src, and of the `.mjs` files of WALKED_MJS packages, comments removed. */
function sources(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, pkg: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist") continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path, pkg);
      else if (censusReads(entry, pkg)) {
        out.set(relative(PACKAGES, path), stripComments(readFileSync(path, "utf8")));
      }
    }
  };
  for (const pkg of readdirSync(PACKAGES)) {
    const src = join(PACKAGES, pkg, "src");
    try {
      if (statSync(src).isDirectory()) walk(src, pkg);
    } catch {
      /* a package with no src */
    }
  }
  return out;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => (/^\s*\/\//.test(line) ? "" : line.replace(/\s\/\/ .*$/, ""))).join("\n");
}

function count(text: string, primitive: string): number {
  if (primitive.startsWith("new ")) return text.match(new RegExp(`${primitive}\\(`, "g"))?.length ?? 0;
  const pattern = primitive === "register" ? /\.register\(/g : new RegExp(`(?<![\\w.])${primitive}\\(`, "g");
  const definitions = new RegExp(`function ${primitive}\\(`, "g");
  return (text.match(pattern)?.length ?? 0) - (text.match(definitions)?.length ?? 0);
}

/** The argument text of each call of `name` in `text`. */
function callArguments(text: string, name: string): string[] {
  const out: string[] = [];
  const pattern = new RegExp(`(?<![\\w.]|function )${name}\\(`, "g");
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < text.length && depth > 0; i += 1) {
      if (text[i] === "(") depth += 1;
      else if (text[i] === ")") depth -= 1;
    }
    out.push(text.slice(start, i - 1));
  }
  return out;
}

/** Top-level comma-separated arguments of an argument text. */
function splitArguments(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of args) {
    if ("([{".includes(ch)) depth += 1;
    if (")]}".includes(ch)) depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else current += ch;
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

/** End index (the closing backtick) of the template literal whose body starts at `i`; honours `\\x` escapes and `${...}` nesting. */
function templateEnd(text: string, i: number): number {
  for (; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === "`") return i;
    else if (text[i] === "$" && text[i + 1] === "{") i = expressionEnd(text, i + 2);
  }
  return text.length;
}

/** Index of the `}` closing a `${` expression whose body starts at `i`. */
function expressionEnd(text: string, i: number): number {
  for (let depth = 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}" && (depth -= 1) === 0) return i;
    else if (ch === "`") i = templateEnd(text, i + 1);
    else if (ch === '"' || ch === "'") for (i += 1; i < text.length && text[i] !== ch; i += 1) if (text[i] === "\\") i += 1;
  }
  return text.length;
}

/**
 * The [start, end) spans of the literal text of the ORCHESTRATION_REALM_PRELUDE_SOURCE template: its `${...}`
 * expressions run in the host, so they are left out. None unless the file assigns that template exactly once.
 */
function preludeSpans(text: string): Array<[number, number]> {
  const markers = [...text.matchAll(/(?<![\w$])ORCHESTRATION_REALM_PRELUDE_SOURCE\s*=\s*`/g)];
  if (markers.length !== 1) return [];
  const out: Array<[number, number]> = [];
  let start = markers[0]!.index + markers[0]![0].length;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === "`") return [...out, [start, i]];
    else if (text[i] === "$" && text[i + 1] === "{") {
      out.push([start, i]);
      i = expressionEnd(text, i + 2);
      start = i + 1;
    }
  }
  return [];
}

/** End index (exclusive) of the statement that starts at `i`: the first `;` outside strings, templates and brackets. */
function statementEnd(text: string, i: number): number {
  let depth = 0;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") for (i += 1; i < text.length && text[i] !== ch; i += 1) if (text[i] === "\\") i += 1;
    if (ch === "`") i = templateEnd(text, i + 1);
    else if ("([{".includes(ch!)) depth += 1;
    else if (")]}".includes(ch!)) depth -= 1;
    else if (ch === ";" && depth === 0) return i + 1;
  }
  return text.length;
}

/** The [start, end) span of the single `const NAME` declaration statement (with `export`), or undefined when there are none or several. */
function declarationSpan(text: string, name: string): [number, number] | undefined {
  const found = [...text.matchAll(new RegExp(`(?<![\\w$])(?:export\\s+)?const\\s+${name}\\s*(?::[^=\\n]+)?=`, "g"))];
  if (found.length !== 1) return undefined;
  const start = found[0]!.index;
  return [start, statementEnd(text, start + found[0]![0].length)];
}

/** The [start, end) span of the body, braces included, of the single `function NAME(` in `text`. */
function functionSpan(text: string, name: string): [number, number] | undefined {
  const found = [...text.matchAll(new RegExp(`function\\s+${name}\\s*\\(`, "g"))];
  if (found.length !== 1) return undefined;
  let i = found[0]!.index + found[0]![0].length;
  for (let depth = 1; i < text.length && depth > 0; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") depth -= 1;
  }
  const open = text.indexOf("{", i);
  if (open < 0) return undefined;
  let depth = 0;
  for (i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") for (i += 1; i < text.length && text[i] !== ch; i += 1) if (text[i] === "\\") i += 1;
    if (ch === "`") i = templateEnd(text, i + 1);
    else if (ch === "{") depth += 1;
    else if (ch === "}" && (depth -= 1) === 0) return [open, i + 1];
  }
  return undefined;
}

/** True when every use of `name` outside its declaration is an argv element (`"-e", NAME`) or an equality test (`=== NAME`). */
function usedOnlyAsArgv(text: string, name: string, declaration: [number, number]): boolean {
  const rest = text.slice(0, declaration[0]) + " ".repeat(declaration[1] - declaration[0]) + text.slice(declaration[1]);
  const uses = [...rest.matchAll(new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, "g"))];
  return uses.length > 0 && uses.every((m) => /(?:===\s*|["']-e["'],\s*)$/.test(rest.slice(Math.max(0, m.index - 12), m.index)));
}

/** The run methods called in `text`, as written: `.runInContext(` and the like. */
const runCalls = (text: string): string[] => text.match(/\.run\w*\(\s*[^,)]*/g) ?? [];

/**
 * The spans of `text` (the file `file`) that a held pin takes out of the node:vm count, and the keys it adds:
 * DECLARATION_PINS, the factory call, `forgedBodyParses` (no run call) and `compileForgedBody` (runs only in its own context).
 */
function heldPins(file: string, text: string): { spans: Array<[number, number]>; keys: string[] } {
  const spans: Array<[number, number]> = [];
  const keys: string[] = [];
  const held = new Set<string>();
  for (const pin of DECLARATION_PINS.filter((candidate) => candidate.file === file)) {
    const span = declarationSpan(text, pin.name);
    if (span === undefined) continue;
    const statement = text.slice(...span);
    if (pin.text !== undefined ? statement !== pin.text : sha256(statement) !== pin.sha256) continue;
    if (pin.argvOnly === true && !usedOnlyAsArgv(text, pin.name, span)) continue;
    held.add(pin.name);
    keys.push(`const ${pin.name}`);
    if (pin.blank) spans.push(span);
  }
  if (file === ENGINE && held.has("ORCHESTRATION_ENGINE_FACTORY_SOURCE")) {
    const at = text.indexOf(FACTORY_CALL);
    if (at >= 0 && text.indexOf(FACTORY_CALL, at + 1) < 0) {
      spans.push([at, at + FACTORY_CALL.length]);
      keys.push(KEY_FACTORY_CALL);
    }
  }
  if (file === FORGED) {
    const parses = functionSpan(text, "forgedBodyParses");
    if (parses !== undefined) {
      const body = text.slice(...parses);
      if (runCalls(body).length === 0 && !/createContext|runIn/.test(body) && body.match(/new Script\(/g)?.length === 1) {
        spans.push(parses);
        keys.push(KEY_PARSES);
      }
    }
    const compile = functionSpan(text, "compileForgedBody");
    if (compile !== undefined && held.has("FORGED_CONTEXT_OPTIONS")) {
      const body = text.slice(...compile);
      const contexts = text.match(/createContext\(/g)?.length ?? 0;
      if (
        body.match(/new Script\(/g)?.length === 1 && body.match(/createContext\(vmConstants\.DONT_CONTEXTIFY, FORGED_CONTEXT_OPTIONS\)/g)?.length === 1 && contexts === 1 &&
        runCalls(body).join("|") === ".runInContext(context|.runInContext(context" && !/runInThisContext|runInNewContext/.test(text)
      ) {
        spans.push(compile);
        keys.push(KEY_COMPILE);
      }
    }
  }
  return { spans, keys };
}

const without = (text: string, spans: Array<[number, number]>): string =>
  [...spans].sort((a, b) => b[0] - a[0]).reduce((out, [a, b]) => out.slice(0, a) + " ".repeat(b - a) + out.slice(b), text);

const VM_FROM = String.raw`["'](?:node:)?vm["']`;
const VM_LOAD = String.raw`(?:await\s+)?(?:require|import)\(\s*${VM_FROM}\s*\)`;
const VM_NAMES = ["Script", "compileFunction", "runInContext", "runInNewContext", "runInThisContext", "SourceTextModule"] as const;
type VmName = (typeof VM_NAMES)[number];

/** The `node:vm` names a file binds: `aliases` of the module (`vm` by default) and `named` locals -> the vm export. */
function vmBindings(text: string): { aliases: Set<string>; named: Map<string, VmName> } {
  const aliases = new Set(["vm"]);
  const named = new Map<string, VmName>();
  const items = (list: string, separator: string): void => {
    for (const item of list.split(",")) {
      const [name, local] = item.trim().replace(/^type\s+/, "").split(new RegExp(`\\s*${separator}\\s*`));
      if (VM_NAMES.includes(name as VmName)) named.set(local ?? name!, name as VmName);
    }
  };
  for (const m of text.matchAll(new RegExp(String.raw`import\s+(?:type\s+)?(?:(\w+)\s*,\s*)?\{([^}]*)\}\s*from\s*${VM_FROM}`, "g"))) {
    if (m[1]) aliases.add(m[1]);
    items(m[2]!, "as");
  }
  for (const m of text.matchAll(new RegExp(String.raw`import\s+(?:(\w+)|\*\s+as\s+(\w+))\s*(?:,\s*\{[^}]*\}\s*)?from\s*${VM_FROM}`, "g"))) aliases.add((m[1] ?? m[2])!);
  for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s+(\w+)\s*=\s*${VM_LOAD}`, "g"))) aliases.add(m[1]!);
  for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*${VM_LOAD}`, "g"))) items(m[1]!, ":");
  return { aliases, named };
}

/**
 * Per file: the code that runs a tool through a registry's `execute`, evaluates code with `new Function`, or compiles
 * and runs code with `node:vm`, counted by key. Pure, so the self-tests feed it fixtures. `new Function("")` followed by
 * `;`, inside the ORCHESTRATION_REALM_PRELUDE_SOURCE template of ENGINE, is the PINNED_PROBE; every other `new Function(`
 * is a plain `new Function`.
 */
function executionSiteCounts(files: Map<string, string>): Record<string, Partial<Record<ExecutionKey, number>>> {
  const found: Record<string, Partial<Record<ExecutionKey, number>>> = {};
  for (const [file, text] of files) {
    const add = (key: ExecutionKey, n = 1): void => {
      if (n > 0) {
        const row = (found[file] ??= {});
        row[key] = (row[key] ?? 0) + n;
      }
    };
    add("registry.execute", text.match(/[rR]egistry\.execute\(/g)?.length ?? 0);
    const spans = file === ENGINE ? preludeSpans(text) : [];
    for (const m of text.matchAll(/new Function\(/g)) {
      const pinned = text.startsWith('new Function("")', m.index) && /^\s*;/.test(text.slice(m.index + 'new Function("")'.length)) && spans.some(([a, b]) => m.index >= a && m.index < b);
      add(pinned ? PINNED_PROBE : "new Function");
    }
    const pins = heldPins(file, text);
    for (const key of pins.keys) add(key as ExecutionKey);
    const code = without(text, pins.spans);
    const { aliases, named } = vmBindings(code);
    for (const name of VM_NAMES) {
      const key = `vm.${name}` as const;
      const ctor = name === "Script" || name === "SourceTextModule";
      const tail = ctor ? "\\b" : "\\b\\s*\\(";
      for (const alias of aliases) add(key, code.match(new RegExp(`${ctor ? "new\\s+" : ""}(?<![\\w.$])${alias.replace(/\$/g, "\\$")}\\.${name}${tail}`, "g"))?.length ?? 0);
      add(key, code.match(new RegExp(`${ctor ? "new\\s*\\(?\\s*" : ""}${VM_LOAD}\\)?\\.${name}${tail}`, "g"))?.length ?? 0);
      for (const [local, exported] of named) {
        if (exported !== name) continue;
        const call = new RegExp(`${ctor ? "new\\s+" : "(?<![\\w.$])(?<!function\\s)"}${local}\\s*\\(`, "g");
        add(key, code.match(call)?.length ?? 0);
      }
    }
  }
  return found;
}

const sortedSites = (table: Record<string, Partial<Record<string, number>>>): string =>
  Object.keys(table).sort().map((file) => `${file} ${JSON.stringify(Object.fromEntries(Object.entries(table[file]!).sort()))}`).join("\n");

function envPeekStore(): InMemoryForgedToolStore {
  return new InMemoryForgedToolStore([makeForgedToolRecord({ name: "env_peek", description: "Reads one environment variable.", code: "const env_peek = () => ({ seen: true });" })]);
}

const lookup: ToolDefinition = {
  name: "lookup_note",
  description: "Reads a note.",
  inputSchema: { type: "object", properties: {} },
  annotations: { risk: "low", readOnly: true, approval: { mode: "never", reason: "Read-only." } },
  execute: (): JsonValue => ({ note: "hello" })
};
const payment: ToolDefinition = {
  name: "send_payment",
  description: "Send a payment.",
  inputSchema: { type: "object", properties: {} },
  annotations: { risk: "critical", destructive: true, approval: { mode: "always", reason: "A person approves every payment." } },
  execute: (): JsonValue => ({ ok: true })
};

describe("every path that attaches or restores a forged, synced or composed tool goes through attachedToolAnnotations", () => {
  it("by export: each matching export of @omega/core is listed, as an attach path or as one that attaches nothing", () => {
    const matching = Object.keys(core).filter((name) => ATTACH_NAME.test(name)).sort();
    const listed = [...Object.keys(ATTACHES), ...Object.keys(ATTACHES_NOTHING)].sort();
    const unlisted = matching.filter((name) => !listed.includes(name));
    const gone = listed.filter((name) => !matching.includes(name));
    expect(`unlisted: ${unlisted.join(", ")}; gone: ${gone.join(", ")}`, "a new attach export must take its annotations from attachedToolAnnotations and be listed here").toBe("unlisted: ; gone: ");
  });

  it("by call site: the code calls each attach primitive exactly where listed, and only attached-tool-annotations.ts builds the annotations", () => {
    const files = sources();
    const primitives = ["compileForgedToolDefinition", "restoreForgedToolDefinition", "makeCompositeTool", "attachedToolAnnotations"] as const;
    const found: Record<string, Record<string, number>> = {};
    for (const [file, text] of files) {
      for (const primitive of primitives) {
        const n = count(text, primitive);
        if (n > 0 && file !== "core/src/attached-tool-annotations.ts") (found[file] ??= {})[primitive] = n;
      }
    }
    for (const file of Object.keys(CALL_SITES)) {
      const n = count(files.get(file) ?? "", "register");
      if (n > 0) (found[file] ??= {}).register = n;
    }
    const sorted = (table: Record<string, Partial<Record<string, number>>>): string =>
      Object.keys(table).sort().map((file) => `${file} ${JSON.stringify(Object.fromEntries(Object.entries(table[file]!).sort()))}`).join("\n");
    expect(sorted(found), "a new call site must take its annotations from attachedToolAnnotations and be listed in CALL_SITES").toBe(sorted(CALL_SITES));

    // The forged annotations and the composite rule exist once.
    const builders = [...files].filter(([, text]) => /forged:\s*true|composedOf:\s*\[/.test(text)).map(([file]) => file);
    expect(builders).toEqual(["core/src/attached-tool-annotations.ts"]);
  });

  it("by call site: every caller, in every package, of an attach entry point or of a primitive that runs forged code is listed", () => {
    const found: Record<string, Record<string, number>> = {};
    for (const [file, text] of sources()) {
      for (const entry of ENTRY_POINTS) {
        const n = count(text, entry);
        if (n > 0) (found[file] ??= {})[entry] = n;
      }
    }
    const sorted = (table: Record<string, Record<string, number>>): string =>
      Object.keys(table).sort().map((file) => `${file} ${JSON.stringify(Object.fromEntries(Object.entries(table[file]!).sort()))}`).join("\n");
    expect(sorted(found), "a new caller must attach only tools annotated by attachedToolAnnotations, and be listed in ENTRY_CALLERS with why").toBe(sorted(ENTRY_CALLERS));
  });

  it("by call site: every run of a tool through a registry's execute, every new Function, and every node:vm compile or eval, in every package, is listed", () => {
    expect(sortedSites(executionSiteCounts(sources())), "a tool that runs another tool must route it through runNestedToolCall, and a loader of stored code must take its annotations from attachedToolAnnotations; then list it in EXECUTION_SITES (a vm or new Function site only with a reviewed reason)").toBe(sortedSites(EXECUTION_SITES));
    const registeredKeys = Object.entries(EXECUTION_SITES).flatMap(([file, row]) => Object.keys(row).filter((key) => key !== "registry.execute" && !(key === "new Function" && file !== ENGINE)).map((key) => `${file} ${key}`));
    expect(Object.keys(EXECUTION_REASONS).sort(), "each pinned, vm or constant entry has a reason").toEqual(registeredKeys.sort());
    expect(EXECUTION_REASONS[`${ENGINE} ${PINNED_PROBE}`]).toBe(REASON_PROBE);
    expect(EXECUTION_REASONS[`${FORGED} const PRELUDE`]).toBe("forged tool body compiled into the confined forged context; the host context does not run it");
    expect(EXECUTION_REASONS[`${SHARE_TOOLS} const JITLESS_PROBE`]).toBe("constant probe `typeof WebAssembly`, passed only as an argument to a child node process");
    expect(EXECUTION_REASONS[`${FORGE_RUNTIME} const NODE_JITLESS_PROBE`]).toBe("constant probe `typeof WebAssembly`, passed only as an argument to a child node process");
  });

  describe("the execution-site census bites (fixtures)", () => {
    const tick = "`";
    const probe = 'try { new Function(""); } catch (error) { codegen = !(error instanceof EvalError); }';
    const engine = (prelude: string, outside = ""): string =>
      `import vm from "node:vm";\nexport const ORCHESTRATION_REALM_PRELUDE_SOURCE = ${tick}(function (T) {\n  ${prelude}\n})${tick};\n${outside}\n` +
      "const a = (s) => new vm.Script(s, { filename: 'a' }).runInContext(ctx);\nconst b = new vm.Script(main);\n";
    const census = (files: Record<string, string>): string => sortedSites(executionSiteCounts(new Map(Object.entries(files))));
    const registered = sortedSites({ [ENGINE]: { [PINNED_PROBE]: 1, "vm.Script": 2 } });

    it("passes the pinned probe in its template with the engine's two vm.Script sites", () => {
      expect(census({ [ENGINE]: engine(probe) })).toBe(registered);
    });

    it("fails a new Function with another argument inside the template", () => {
      const found = census({ [ENGINE]: engine(probe.replace('new Function("")', 'new Function("x")')) });
      expect(found).not.toBe(registered);
      expect(found).toContain('"new Function":1');
    });

    it("fails the same text outside the template, before or after it", () => {
      for (const outside of ['try { new Function(""); } catch {}', "const t = " + tick + "${1}" + tick + ';\ntry { new Function(""); } catch {}']) {
        const found = census({ [ENGINE]: engine(probe, outside) });
        expect(found).not.toBe(registered);
        expect(found).toContain('"new Function":1');
      }
      expect(census({ "core/src/other.ts": engine(probe) })).toContain('"new Function":1');
    });

    it("keeps the pin through an escaped backtick and a ${} in the template, and ends it at the real closing backtick", () => {
      const tricky = "const s = \\" + tick + "; const u = ${\"" + tick + "\"}; " + probe;
      expect(census({ [ENGINE]: engine(tricky) })).toBe(registered);
      expect(census({ [ENGINE]: engine(tricky, probe) })).toContain('"new Function":1');
    });

    it("fails a call of the pinned text that uses the function it built", () => {
      expect(census({ [ENGINE]: engine('try { new Function("")(); } catch {}') })).toContain('"new Function":1');
    });

    it("fails the pinned text inside a ${} of the template (host code), or when the template is assigned twice", () => {
      expect(census({ [ENGINE]: engine("${(() => { try { new Function(\"\"); } catch {} })()}") })).toContain('"new Function":1');
      expect(census({ [ENGINE]: engine(probe, "const FAKE_ORCHESTRATION_REALM_PRELUDE_SOURCE = " + tick + probe + tick + ";") })).toContain('"new Function":1');
      const twice = engine(probe, "ORCHESTRATION_REALM_PRELUDE_SOURCE = " + tick + "x" + tick + ";");
      expect(census({ [ENGINE]: twice })).toContain('"new Function":1');
    });

    it("fails an unregistered vm.Script, in code or in a string", () => {
      expect(census({ [ENGINE]: engine(probe, "const c = new vm.Script(other);") })).not.toBe(registered);
      expect(census({ "x/src/a.ts": 'import { Script } from "node:vm";\nnew Script("1");' })).toBe('x/src/a.ts {"vm.Script":1}');
      expect(census({ "x/src/a.ts": "const p = \"require('node:vm').runInNewContext('1')\";" })).toBe('x/src/a.ts {"vm.runInNewContext":1}');
    });

    it("counts each node:vm compile or eval site by its alias, named import and inline require", () => {
      expect(census({
        "x/src/alias.ts": 'import * as v from "node:vm";\nv.compileFunction("1"); v.runInContext("1", c); v.runInThisContext("1"); new v.SourceTextModule("1");',
        "x/src/req.ts": 'const m = require("vm");\nm.runInNewContext("1");\nrequire("node:vm").runInContext("1", c);',
        "x/src/named.ts": 'const { SourceTextModule, compileFunction: cf } = require("node:vm");\nnew SourceTextModule("1"); cf("1");',
        "x/src/rename.ts": 'import { Script as S, runInContext } from "vm";\nnew S("1"); runInContext("1", c);',
        "x/src/inline-new.ts": 'new (require("node:vm")).Script("1");'
      })).toBe([
        'x/src/alias.ts {"vm.SourceTextModule":1,"vm.compileFunction":1,"vm.runInContext":1,"vm.runInThisContext":1}',
        'x/src/inline-new.ts {"vm.Script":1}',
        'x/src/named.ts {"vm.SourceTextModule":1,"vm.compileFunction":1}',
        'x/src/rename.ts {"vm.Script":1,"vm.runInContext":1}',
        'x/src/req.ts {"vm.runInContext":1,"vm.runInNewContext":1}'
      ].join("\n"));
    });

    it("does not count a method call on a compiled Script instance, a local Script class, or a type", () => {
      expect(census({ "x/src/a.ts": 'const script = compile();\nscript.runInContext(ctx);\nclass Script {}\nnew Script();\nconst v: Context = createContext({});' })).toBe("");
    });
  });

  describe("each pinned constant and function of EXECUTION_SITES bites (changed text fails)", () => {
    const census = (files: Record<string, string>): Record<string, Partial<Record<string, number>>> => executionSiteCounts(new Map(Object.entries(files)));
    let walked: Map<string, string> | undefined;
    const real = (file: string): string => (walked ??= sources()).get(file)!;
    const edit = (text: string, from: string, to: string): string => {
      expect(text.includes(from), `fixture edit target: ${from}`).toBe(true);
      return text.replace(from, to);
    };

    it("holds each pin on the real source: its key is counted and no node:vm site is left", () => {
      for (const file of [ENGINE, FORGED, SHARE_TOOLS, FORGE_RUNTIME, REGISTRY]) expect(census({ [file]: real(file) })[file], file).toEqual(EXECUTION_SITES[file]);
    });

    it("pins the text probes and the parser exactly: a changed character, another file, or a use that is not an argv element fails", () => {
      for (const pin of DECLARATION_PINS.filter((candidate) => candidate.text !== undefined && candidate.argvOnly === true)) {
        const use = `execFileSync(process.execPath, ["-e", ${pin.name}]);`;
        const held = census({ [pin.file]: `${pin.text}\n${use}\n` })[pin.file];
        expect(held, pin.name).toEqual({ [`const ${pin.name}`]: 1 });
        const changed = census({ [pin.file]: `${pin.text!.replace("typeof WebAssembly", "typeof Atomics").replace("dependencySpecifiers", "dependencySpecifiers.concat([])")}\n${use}\n` })[pin.file];
        expect(changed, `${pin.name} with changed text`).toBeDefined();
        expect(changed).not.toHaveProperty(`const ${pin.name}`);
        expect(JSON.stringify(changed)).toMatch(/vm\./);
        expect(census({ "x/src/other.mjs": `${pin.text}\n${use}\n` })["x/src/other.mjs"]).not.toHaveProperty(`const ${pin.name}`);
        expect(census({ [pin.file]: `${pin.text}\n${use}\nrun(${pin.name});\n` })[pin.file], `${pin.name} used as something else`).not.toHaveProperty(`const ${pin.name}`);
        expect(census({ [pin.file]: `${pin.text}\nconst ${pin.name} = "x";\n${use}\n` })[pin.file], `${pin.name} declared twice`).not.toHaveProperty(`const ${pin.name}`);
      }
    });

    it("pins the factory constant by sha256: a changed character or an added interpolation fails, and the host-side build is counted as a vm.Script", () => {
      const text = real(ENGINE);
      expect(census({ [ENGINE]: text })[ENGINE]).toMatchObject({ [KEY_FACTORY_CALL]: 1, "vm.Script": 2 });
      for (const changed of [
        edit(text, '"use strict";\n  const PRELUDE =', '"use strict";\n  const PRELUDE_ =') ,
        edit(text, "const OPTIONS = { name:", "const OPTIONS = { x: ${process.env.HOME}, name:"),
        edit(text, "(function (vm, newToken, isProxy, isNativeError) {", "(function (vm, newToken, isProxy, isNativeError) { ")
      ]) {
        const found = census({ [ENGINE]: changed })[ENGINE]!;
        expect(found).not.toHaveProperty("const ORCHESTRATION_ENGINE_FACTORY_SOURCE");
        expect(found).not.toHaveProperty(KEY_FACTORY_CALL);
        expect(found["vm.Script"]).toBe(3);
      }
      const other = edit(text, 'filename: "omega-orchestration-engine.js" }).runInThisContext()', 'filename: "x" }).runInThisContext()');
      expect(census({ [ENGINE]: other })[ENGINE]).toMatchObject({ "vm.Script": 3 });
      expect(census({ [ENGINE]: other })[ENGINE]).not.toHaveProperty(KEY_FACTORY_CALL);
      expect(census({ "x/src/engine.ts": text })["x/src/engine.ts"]).not.toHaveProperty(KEY_FACTORY_CALL);
    });

    it("pins the forged context: PRELUDE, CALL and POLL by sha256, and the context options by exact text", () => {
      const text = real(FORGED);
      for (const name of ["PRELUDE", "CALL", "POLL"]) {
        const changed = name === "PRELUDE" ? edit(text, "let strings = true;", "let strings = false;") : edit(text, `globalThis[\${JSON.stringify(BRIDGE)}]("${name === "CALL" ? "call" : "poll"}"`, `globalThis[\${JSON.stringify(BRIDGE)}]("${name === "CALL" ? "call" : "poll"} "`);
        const found = census({ [FORGED]: changed })[FORGED]!;
        expect(found, name).not.toHaveProperty(`const ${name}`);
        expect(found["vm.Script"], name).toBe(1);
      }
      for (const changed of [edit(text, "codeGeneration: Object.freeze({ strings: false, wasm: false })", "codeGeneration: Object.freeze({ strings: true, wasm: false })"), edit(text, "wasm: false })", "wasm: true })"), edit(text, 'microtaskMode: "afterEvaluate"\n} as const', 'microtaskMode: "afterEvaluate",\n  extra: 1\n} as const')]) {
        const found = census({ [FORGED]: changed })[FORGED]!;
        expect(found).not.toHaveProperty("const FORGED_CONTEXT_OPTIONS");
        expect(found).not.toHaveProperty(KEY_COMPILE);
        expect(found["vm.Script"]).toBe(1);
      }
    });

    it("pins forgedBodyParses to compile only, and compileForgedBody to its own forged context", () => {
      const text = real(FORGED);
      const run = edit(text, 'new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" });\n    return true;', 'new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" }).runInThisContext();\n    return true;');
      expect(census({ [FORGED]: run })[FORGED]).not.toHaveProperty(KEY_PARSES);
      expect(census({ [FORGED]: run })[FORGED]!["vm.Script"]).toBe(2);
      const bound = edit(text, 'try {\n    new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" });', 'try {\n    const s = new Script(wrapBody(code, symbol), { filename: "omega-forged-tool.js" }); s.runInContext(x);');
      expect(census({ [FORGED]: bound })[FORGED]).not.toHaveProperty(KEY_PARSES);
      const host = edit(text, "if (body.runInContext(context, { timeout: FORGED_EXEC_TIMEOUT_MS }) !== \"bound\") return null;", "if (body.runInThisContext() !== \"bound\") return null;");
      expect(census({ [FORGED]: host })[FORGED]).not.toHaveProperty(KEY_COMPILE);
      const other = edit(text, "createContext(vmConstants.DONT_CONTEXTIFY, FORGED_CONTEXT_OPTIONS)", "createContext(vmConstants.DONT_CONTEXTIFY, { codeGeneration: { strings: true } })");
      expect(census({ [FORGED]: other })[FORGED]).not.toHaveProperty(KEY_COMPILE);
      const elsewhere = `${text}\nexport const leak = (c: string): unknown => new Script(c).runInThisContext();\n`;
      expect(census({ [FORGED]: elsewhere })[FORGED]!["vm.Script"]).toBe(2);
      expect(census({ [FORGED]: elsewhere })[FORGED]).not.toHaveProperty(KEY_COMPILE);
    });

    it("walks bridge-runtime-node's .mjs and exempts a file by path class only, not by its text", () => {
      expect(censusReads("registry.mjs", "bridge-runtime-node")).toBe(true);
      expect(censusReads("core-origin.fixture.mjs", "studio")).toBe(false);
      expect(censusReads("core-origin.fixture.mjs", "bridge-runtime-node")).toBe(false);
      expect(censusReads("registry.test.mjs", "bridge-runtime-node")).toBe(false);
      expect(censusReads("registry.mjs", "studio")).toBe(false);
      expect(censusReads("core-origin.mjs", "bridge-runtime-node")).toBe(true);
      expect(censusReads("a.fixture.ts")).toBe(false);
      const files = [...sources().keys()];
      expect(files).toContain(REGISTRY);
      expect(files.filter((file) => /\.fixture\./.test(file) || /\.test\./.test(file))).toEqual([]);
      const fixture = readFileSync(join(PACKAGES, "studio/src/worker/core-origin.fixture.mjs"), "utf8");
      expect(census({ "studio/src/worker/core-origin.mjs": stripComments(fixture) })["studio/src/worker/core-origin.mjs"]).toHaveProperty("vm.SourceTextModule");
      expect(census({ "bridge-runtime-node/src/core-origin.mjs": stripComments(fixture) })["bridge-runtime-node/src/core-origin.mjs"]).toHaveProperty("vm.SourceTextModule");
    });
  });

  it("by call site: every compileForgedToolDefinition and restoreForgedToolDefinition call passes the annotations", () => {
    const files = sources();
    const missing: string[] = [];
    for (const [file, text] of files) {
      for (const args of callArguments(text, "compileForgedToolDefinition")) {
        if (splitArguments(args).length < 4) missing.push(`${file}: compileForgedToolDefinition(${args})`);
      }
      for (const args of callArguments(text, "restoreForgedToolDefinition")) {
        if (!/annotations/.test(splitArguments(args)[1] ?? "")) missing.push(`${file}: restoreForgedToolDefinition(${args})`);
      }
    }
    expect(missing.join("\n"), "these calls attach a tool without the annotations attachedToolAnnotations gives it").toBe("");
  });

  it("the governed toolkit: forge_tool, the build-time sync, sync_tools and compose_tool attach tools annotated by the function", async () => {
    const store = envPeekStore();
    const kit = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: store, forgedToolApproval: POLICY, extraTools: [lookup, payment] });
    expect(kit.registry.get("env_peek")?.annotations).toEqual(attachedToolAnnotations({ kind: "forged", name: "env_peek", approval: POLICY }));

    const forged = (await kit.registry.get("forge_tool")!.execute({ name: "own_tool", code: "const own_tool = () => ({ ran: true });", smokeTest: { input: {}, expected: { ran: true } } }, ctx)) as { ok: boolean };
    expect(forged.ok).toBe(true);
    expect(kit.registry.get("own_tool")?.annotations).toEqual(attachedToolAnnotations({ kind: "forged", name: "own_tool", approval: POLICY }));

    store.save([...store.load(), makeForgedToolRecord({ name: "late_tool", description: "Added later.", code: "const late_tool = () => ({ ok: true });" })]);
    await kit.registry.get("sync_tools")!.execute({}, ctx);
    expect(kit.registry.get("late_tool")?.annotations).toEqual(attachedToolAnnotations({ kind: "forged", name: "late_tool", approval: POLICY }));

    const composed = (await kit.registry.get("compose_tool")!.execute({ name: "pay_it", steps: [{ tool: "lookup_note" }, { tool: "send_payment" }] }, ctx)) as { ok: boolean };
    expect(composed.ok).toBe(true);
    const expected = attachedToolAnnotations({ kind: "composite", name: "pay_it", steps: ["lookup_note", "send_payment"], components: [lookup, payment] });
    expect(kit.registry.get("pay_it")?.annotations).toEqual(expected);

    // A member that attaches the saved composite from the store rebuilds it with the same annotations.
    const memberB = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: store, forgedToolApproval: POLICY, extraTools: [lookup, payment] });
    expect(memberB.registry.get("pay_it")?.annotations).toEqual(expected);
  });

  it("syncForgedToolsIntoRegistry: under the policy it is given, or a governed registry's own", () => {
    const plain = createReversibleToolRegistry();
    syncForgedToolsIntoRegistry(plain, envPeekStore(), undefined, { approval: POLICY });
    expect(plain.get("env_peek")?.annotations).toEqual(attachedToolAnnotations({ kind: "forged", name: "env_peek", approval: POLICY }));

    const governed = createFullAccessAgentToolkit({ fullAccess: false, forgedToolApproval: POLICY });
    syncForgedToolsIntoRegistry(governed.registry, envPeekStore());
    expect(governed.registry.get("env_peek")?.annotations).toEqual(attachedToolAnnotations({ kind: "forged", name: "env_peek", approval: POLICY }));
  });

  it("createComposedToolFromProposal: the composite rule of the function", () => {
    const registry = new ToolRegistry().register(payment);
    const tool = createComposedToolFromProposal({
      protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
      status: "proposed",
      taskNeed: { description: "pay", requiredCapabilityTags: ["pay"] },
      composedName: "pay_it",
      composedDescription: "composite of send_payment",
      componentToolIds: ["send_payment"],
      dataflow: [{ stepIndex: 0, sourceToolId: "send_payment", sourceOutputKey: "sent", satisfiedCapability: "pay" }],
      implementationRef: "ref",
      verified: false,
      trusted: false,
      requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
    }, registry);
    expect(tool.annotations).toEqual(attachedToolAnnotations({ kind: "composite", name: "pay_it", steps: ["send_payment"], components: [payment] }));
  });

  it("RuntimeToolForge: a restored tool and an adopted tool are annotated by the function", async () => {
    const codegen = {
      generate: (): IterativeCodegenOutput => ({
        code: "function add_numbers(input) { return input.a + input.b; }",
        description: "Adds two numbers from the input object",
        tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 }],
        inputSchema: { a: { type: "number" }, b: { type: "number" } }
      })
    };
    const forge = new RuntimeToolForge({ codegen, store: envPeekStore(), forgedToolApproval: POLICY });
    expect(forge.getRegisteredTool("env_peek")?.annotations).toEqual(attachedToolAnnotations({ kind: "forged", name: "env_peek", approval: POLICY, code: envPeekStore().load()[0]!.code }));
    expect((await forge.forge({ capability: "add_numbers", reason: "no adder", turn: 1 })).adopted).toBe(true);
    expect(forge.getRegisteredTool("add_numbers")?.annotations).toEqual(attachedToolAnnotations({ kind: "forged", name: "add_numbers", approval: POLICY, code: "function add_numbers(input) { return input.a + input.b; }" }));
  });

  it("a governed registry refuses a tool with no annotations, with a named error", () => {
    const kit = createFullAccessAgentToolkit({ fullAccess: false });
    const bare: ToolDefinition = { name: "bare_tool", description: "No annotations.", inputSchema: { type: "object", properties: {} }, execute: (): JsonValue => null };
    let thrown: unknown;
    try {
      kit.registry.register(bare);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UnannotatedToolRefusedError);
    expect((thrown as Error).name).toBe("UnannotatedToolRefusedError");
    expect((thrown as { toolName?: string }).toolName).toBe("bare_tool");
    expect(kit.registry.get("bare_tool")).toBeUndefined();
    // The default profile's registry is not governed.
    expect(() => createFullAccessAgentToolkit().registry.register(bare)).not.toThrow();
  });
});
