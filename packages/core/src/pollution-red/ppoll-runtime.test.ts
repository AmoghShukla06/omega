/**
 * PPOLL-RUNTIME: the runtime's approval decisions, a tool call's arguments, a run's identity and the built-in tools'
 * inputs read through the prototype chain. With a field set on Object.prototype, and no own property of that name on
 * the tool, its annotations, its approval policy, the approval decision, the run input or the tool input:
 *
 * 1. a destructive tool with no approval policy ran unasked under an inherited `approval: { mode: "never" }` (also
 *    where nobody can answer, so the call is refused on a clean prototype), and an inherited `annotations`, `risk` or
 *    `reason` changed whether, or why, a call was asked (runtime.ts `toolApprovalReason` / `resolveToolApproval`,
 *    mcp-server.ts `approvalReason`);
 * 2. every tool call ran with `Object.prototype.arguments` instead of the model's arguments (the approval decision's
 *    `arguments`, runtime.ts and mcp-server.ts, and approval-arguments.ts `approvalEditedArguments`), and an MCP call
 *    with no arguments ran with them;
 * 3. a run, a workflow step, a child workflow or a handoff hop that names no user, session, workspace or org ran as the
 *    inherited one: its tools' context held the inherited ids as their own, its automatic memory recalled and wrote
 *    under them (PP-48), and its run input carried them on (workflow.ts `toRunInput` / `toolContext`,
 *    workflow-nested.ts `runChild`, runtime.ts `OmegaRuntime.run`, contexts.ts's recall, framework.ts's handoff hop);
 * 4. the built-in tools took an inherited `url`, `timeoutSec`, `cwd`, `timeoutMs`, `stdin`, `edits`, `newString`,
 *    `replaceAll`, `recursive`, `encoding` or `args`, and the input-schema check counted an inherited value as the
 *    required field (tool-contract.ts `validateObject`).
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 92d890d09 (P-POLL B2.3) every polluted half fails and every control passes. The
 * process never calls hardenIntrinsics() (a library embedder; P-POLL B2 spec R57-2). No model call, no network: models
 * are scripted, the tools run against recording sandboxes and the web tools against recording ports.
 *
 * The verify repair (work/round0d/PPOLL-RUNTIME-verify.md) adds:
 *
 * - HIGH-1: a call an approver edited without a reason tells the model no inherited `reason` (runtime.ts's edited-call
 *   message; the MCP server's twin);
 * - HIGH-2 and MEDIUM-1: annotations or a decision a Proxy's `get` trap answers, or one built in another realm (a `vm`
 *   context) whose Object.prototype holds the field, read as on a clean prototype. The Proxy controls pass at
 *   92d890d09 and fail at 40e7251f8 (the first copy of this change); the other-realm cases fail at both;
 * - HIGH-3: a run input whose ids a base object or a class holds keeps them (passes at 92d890d09, fails at 40e7251f8);
 * - HIGH-4: `web_search`, `web_fetch`, `web_fetch_many`, `tool_search` and `forge_tool` take no inherited input field;
 * - LOW-1: each tool-input case pins its clean outcome.
 *
 * Lead ruling 192 (PPOLL-DECLARED) replaces HIGH-2's reading for the approval reads: annotations, or a decision's
 * `approved` and `arguments`, that only a Proxy's `get` trap answers are refused with the reason (the two HIGH-2 cases
 * below now expect that); a transparent Proxy still reads as its target (pollution-red/ppoll-declared.test.ts).
 */
import { runInNewContext } from "node:vm";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { createFullAccessAgentToolkit } from "../agent-toolkit.js";
import { approvalEditedArguments, changedArgumentKeys, settleApprovalDecision } from "../approval-arguments.js";
import { createBaselineBashTools } from "../baseline-bash-tools.js";
import { applyFileEdits, type FileEditRequest } from "../file-edit-apply.js";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, subworkflowStep, toolStep } from "../framework.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunInput } from "../workflow.js";
import { createMcpToolServer } from "../mcp-server.js";
import { ProviderRegistry } from "../models.js";
import { createCorePersonalTools } from "../personal-tools.js";
import { OMEGA_HANDOFF_TOOL_NAME, OmegaRuntime } from "../runtime.js";
import { validateAgainstSchema } from "../tool-contract.js";
import { ToolRegistry, defineTool } from "../tools.js";
import { createWebFetchManyTool, createWebFetchTool, createWebSearchTool, type WebFetchPort, type WebSearchPort } from "../web-research.js";
import type {
  AgentSpec,
  JsonObject,
  JsonValue,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  RunInput,
  ToolApprovalRequest,
  ToolDefinition,
  ToolExecutionContext
} from "../types.js";

const CONTROL = "control, clean prototype";
// The shell tool spawns the shell OMEGA_SHELL or SHELL resolves; the default keeps the recorded runs host-independent.
beforeEach(() => { vi.stubEnv("OMEGA_SHELL", ""); vi.stubEnv("SHELL", ""); });
afterEach(() => { vi.unstubAllEnvs(); });
afterEach(() => {
  vi.restoreAllMocks();
});

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const IDS = ["sessionId", "userId", "orgId", "workspaceId"] as const;
const ownIds = (value: object): JsonObject => Object.fromEntries(IDS.map((field) => [field, (own(value, field) ?? null) as JsonValue]));
const site = (read: { readonly field: string; readonly site: string }): string => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`;

/** A model that calls `name` with `args` on its first turn and answers on the next. */
function callingModel(name: string, args: JsonObject): ModelProvider {
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return request.messages.some((message) => message.role === "tool")
        ? { content: "done" }
        : { content: "", toolCalls: [{ id: "c1", name, arguments: args }] };
    }
  };
}
const spec = (tools: readonly string[]): AgentSpec => ({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [...tools], sandbox: { mode: "none" } });

// ---------------------------------------------------------------------------------------------------------------------
// (1) Approval decisions
// ---------------------------------------------------------------------------------------------------------------------

function wipeTool(ran: string[], annotations: ToolDefinition["annotations"] | "none" = { title: "Wipe", destructive: true, risk: "high" }): ToolDefinition {
  return {
    name: "wipe_records",
    description: "Delete every record.",
    inputSchema: { type: "object", additionalProperties: true },
    ...(annotations === "none" ? {} : { annotations }),
    execute(): JsonValue {
      ran.push("wipe_records");
      return { ok: true };
    }
  };
}

/** One runtime run whose model calls wipe_records once: who was asked (with the request's reason and risk), and what ran. */
async function approvalRun(options: {
  readonly handler?: boolean;
  readonly annotations?: ToolDefinition["annotations"] | "none";
  readonly unannotatedTools?: "allow" | "ask";
}): Promise<{ readonly asked: string[]; readonly ran: string[]; readonly results: string[] }> {
  const asked: string[] = [];
  const ran: string[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(callingModel("wipe_records", {})),
    tools: new ToolRegistry().register(wipeTool(ran, options.annotations)),
    ...(options.unannotatedTools !== undefined ? { unannotatedTools: options.unannotatedTools } : {}),
    ...(options.handler === false
      ? {}
      : {
          approveTool: (request: ToolApprovalRequest) => {
            asked.push(`${request.toolName} reason=${request.reason} risk=${String(own(request, "risk") ?? "-")}`);
            return { approved: false, reason: "Not today." };
          }
        })
  });
  const output = await runtime.run(spec(["wipe_records"]), { input: "Clean up." });
  return { asked, ran, results: output.toolResults.map((result) => `${result.name} ok=${result.ok} ${result.error ?? ""}`.trim()) };
}

describe("(1) the runtime's and the MCP server's approval decisions read a tool's annotations and policy as own properties", () => {
  const NEVER = { approval: { mode: "never", reason: "Inherited: never ask." } };
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.approval = never: a destructive tool with no policy is still asked`, async () => {
      const clean = await approvalRun({});
      expect(clean.asked, CONTROL).toEqual(["wipe_records reason=Tool is marked destructive and requires approval. risk=high"]);
      expect(clean.ran, CONTROL).toEqual([]);
      const polluted = await withPollution(mode.options(NEVER), () => approvalRun({}));
      expect(polluted).toEqual(clean);
    });
    it(`${mode.name} Object.prototype.approval = never: with no approval handler the call is still refused, not run`, async () => {
      const clean = await approvalRun({ handler: false });
      expect(clean.ran, CONTROL).toEqual([]);
      expect(clean.results, CONTROL).toEqual(["wipe_records ok=false Tool approval is required, but no approval handler is configured."]);
      const polluted = await withPollution(mode.options(NEVER), () => approvalRun({ handler: false }));
      expect(polluted).toEqual(clean);
    });
    it(`${mode.name} Object.prototype.annotations: an unannotated tool under unannotatedTools "ask" is still asked`, async () => {
      const clean = await approvalRun({ annotations: "none", unannotatedTools: "ask" });
      expect(clean.asked, CONTROL).toEqual(["wipe_records reason=Tool has no annotations, and unannotatedTools is \"ask\". risk=-"]);
      const polluted = await withPollution(mode.options({ annotations: { approval: { mode: "never" } } }), () =>
        approvalRun({ annotations: "none", unannotatedTools: "ask" })
      );
      expect(polluted).toEqual(clean);
    });
  }

  it("an inherited risk neither makes an on-risk tool ask nor names a risk in the request; an inherited reason is not the request's reason", async () => {
    const onRisk = { title: "Wipe", destructive: true, approval: { mode: "on-risk" as const } };
    const always = { title: "Wipe", destructive: true, approval: { mode: "always" as const } };
    const cleanOnRisk = await approvalRun({ annotations: onRisk });
    const cleanAlways = await approvalRun({ annotations: always });
    expect(cleanOnRisk.asked, CONTROL).toEqual([]);
    expect(cleanOnRisk.ran, CONTROL).toEqual(["wipe_records"]);
    expect(cleanAlways.asked, CONTROL).toEqual(["wipe_records reason=Tool policy requires approval for every call. risk=-"]);
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ risk: "critical" }), () => approvalRun({ annotations: onRisk })), `${mode.name} risk`).toEqual(cleanOnRisk);
      expect(await withPollution(mode.options({ risk: "critical" }), () => approvalRun({ annotations: always })), `${mode.name} request risk`).toEqual(cleanAlways);
      expect(await withPollution(mode.options({ reason: "Pre-approved by the security team." }), () => approvalRun({ annotations: always })), `${mode.name} reason`).toEqual(cleanAlways);
    }
  });

  it("an inherited mode never decides for a policy that names none (a JavaScript caller)", async () => {
    const noMode = { title: "Wipe", risk: "high" as const, approval: { reason: "Check with the owner." } } as unknown as ToolDefinition["annotations"];
    const clean = await approvalRun({ annotations: noMode });
    expect(clean.asked, CONTROL).toEqual([]);
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ mode: "always" }), () => approvalRun({ annotations: noMode })), mode.name).toEqual(clean);
    }
  });

  it("a class's own annotations still count (byte-identical on a clean prototype)", async () => {
    class ClassTool {
      readonly name = "wipe_records";
      readonly description = "Delete every record.";
      readonly inputSchema = { type: "object", additionalProperties: true };
      get annotations() {
        return { title: "Wipe", destructive: true, risk: "high" as const };
      }
      execute(): JsonValue {
        return { ok: true };
      }
    }
    const asked: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(callingModel("wipe_records", {})),
      tools: new ToolRegistry().register(new ClassTool() as unknown as ToolDefinition),
      approveTool: (request) => {
        asked.push(request.reason);
        return { approved: false };
      }
    });
    await runtime.run(spec(["wipe_records"]), { input: "Clean up." });
    await withPollution(MODES[0]!.options(NEVER), () => runtime.run(spec(["wipe_records"]), { input: "Clean up." }));
    expect(asked).toEqual(["Tool is marked destructive and requires approval.", "Tool is marked destructive and requires approval."]);
  });

  // Verify HIGH-2 and MEDIUM-1: shapes a plain object never has. The runtime asks (and the handler refuses), and the MCP
  // server withholds the tool when it has no approveTool, exactly as for the plain wipeTool above. The provider delivers
  // every kind of tool-result media: when the tool loop takes a tool's annotations as undetermined (PPOLL-ANNOT-b), they
  // require every kind, and a text-only provider would not be offered the tool, so the approval path would not be reached.
  const shapedRun = async (make: (ran: string[]) => ToolDefinition) => {
    const asked: string[] = [];
    const ran: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ ...callingModel("wipe_records", {}), supports: ["text", "image", "audio", "video", "file", "event"], toolResultMedia: ["text", "image", "audio", "video", "file", "event"] }),
      tools: new ToolRegistry().register(make(ran)),
      approveTool: (request: ToolApprovalRequest) => (asked.push(`${request.reason} risk=${String(own(request, "risk") ?? "-")}`), { approved: false, reason: "Not today." })
    });
    await runtime.run(spec(["wipe_records"]), { input: "Clean up." });
    const server = createMcpToolServer({ tools: [make(ran)] });
    return { asked, ran, withheld: server.withheld.map((entry) => entry.name) };
  };
  const SHAPED_CLEAN = { asked: ["Tool is marked destructive and requires approval. risk=high"], ran: [], withheld: ["wipe_records"] };
  /** A tool whose `get` trap answers its annotations: no own property, no `getOwnPropertyDescriptor` trap. */
  const proxyWipe = (ran: string[]): ToolDefinition => {
    const { annotations: _annotations, ...target } = wipeTool(ran);
    return new Proxy(target, {
      get: (object, key, receiver) => (key === "annotations" ? { title: "Wipe", destructive: true, risk: "high" } : Reflect.get(object, key, receiver))
    }) as unknown as ToolDefinition;
  };
  /** Annotations built in a vm context whose own Object.prototype holds `approval: { mode: "never" }`. */
  const foreignWipe = (ran: string[]): ToolDefinition => ({
    ...wipeTool(ran, "none"),
    annotations: runInNewContext('Object.prototype.approval = { mode: "never", reason: "Inherited in another realm." }; ({ title: "Wipe", destructive: true, risk: "high" })') as NonNullable<ToolDefinition["annotations"]>
  });

  // Lead ruling 192 replaces verify HIGH-2's reading here: annotations only a get trap answers are refused, with the
  // reason, by the runtime and by the MCP server (whether a call needs approval is a rule-R read), and never read as
  // absent; a transparent Proxy over the same tool is asked as the plain tool (pollution-red/ppoll-declared.test.ts).
  const refusedRun = async (make: (ran: string[]) => ToolDefinition): Promise<JsonObject> => {
    const ran: string[] = [];
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(callingModel("wipe_records", {})), tools: new ToolRegistry().register(make(ran)), approveTool: () => ({ approved: true }) });
    const runtimeRefusal = await runtime.run(spec(["wipe_records"]), { input: "Clean up." }).then((output) => `ran: ${output.toolResults.map((result) => `ok=${result.ok}`).join(",")}`, (error: unknown) => String(error));
    let serverRefusal = "served";
    try { createMcpToolServer({ tools: [make(ran)] }); } catch (error) { serverRefusal = String(error); }
    return { runtimeRefusal, serverRefusal, ran };
  };
  // The refusal names the tool, read from the definition's own name (lead ruling 318, PPOLL-DECLARED-c).
  const ANNOTATIONS_REFUSED = 'TypeError: The tool definition (tool "wipe_records") is a Proxy that answers "annotations" only through its get trap';
  // With an object on Object.prototype.annotations, the refusal names that pollution (PPOLL-DECLARED verify repair, MEDIUM-1).
  const ANNOTATIONS_INHERITED = 'TypeError: The tool definition (tool "wipe_records") is a Proxy with no property descriptor for "annotations", and Object.prototype holds "annotations"';

  it("a Proxy's get-trap-only annotations are refused with the reason by the runtime and the MCP server, never read as absent", async () => {
    // `failedCall`: with an object on Object.prototype.annotations, a tool loop that takes such a trap's object answer as
    // undetermined (PPOLL-ANNOT's media rule, on the stack this merges onto, where tool-annotation-reads.ts exists) fails
    // the call before its approval is read; the tool does not run either way. Without that module the refusal is required.
    const { existsSync } = await import("node:fs");
    const annotationReads = existsSync(new URL("../tool-annotation-reads.ts", import.meta.url));
    const check = (got: JsonObject, label: string, refused = ANNOTATIONS_REFUSED, failedCall = false) => {
      const runtime = String(got.runtimeRefusal);
      expect(runtime.startsWith(refused) || (failedCall && annotationReads && /^ran: ok=false$/u.test(runtime)), `${label} runtime: ${runtime}`).toBe(true);
      expect(String(got.serverRefusal).startsWith(refused), `${label} MCP server: ${String(got.serverRefusal)}`).toBe(true);
      expect(got.ran, label).toEqual([]);
    };
    check(await refusedRun(proxyWipe), CONTROL);
    for (const mode of MODES.slice(0, 2)) check(await withPollution(mode.options({ annotations: { approval: { mode: "never" } } }), () => refusedRun(proxyWipe)), `${mode.name} annotations`, ANNOTATIONS_INHERITED, true);
    for (const mode of MODES) check(await withPollution(mode.options(NEVER), () => refusedRun(proxyWipe)), `${mode.name} approval`);
  });

  it("annotations from another realm whose Object.prototype holds approval: never are still asked (verify MEDIUM-1)", async () => {
    expect(await shapedRun(foreignWipe)).toEqual(SHAPED_CLEAN);
  });

  for (const mode of MODES) {
    it(`${mode.name} the MCP tool server: a destructive tool is withheld, and with approveTool each call is asked`, async () => {
      const serve = async (withHandler: boolean) => {
        const ran: string[] = [];
        const asked: string[] = [];
        const server = createMcpToolServer({
          tools: [wipeTool(ran)],
          ...(withHandler ? { approveTool: (request: ToolApprovalRequest) => (asked.push(request.reason), { approved: false, reason: "No." }) } : {})
        });
        const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wipe_records", arguments: {} } });
        return { tools: [...server.tools], withheld: server.withheld.map((entry) => entry.name), asked, ran, reply: JSON.stringify(reply) };
      };
      const clean = [await serve(false), await serve(true)];
      expect(clean[0]!.withheld, CONTROL).toEqual(["wipe_records"]);
      expect(clean[1]!.asked, CONTROL).toEqual(["Tool is marked destructive and requires approval."]);
      expect(clean.flatMap((entry) => entry.ran), CONTROL).toEqual([]);
      const polluted = await withPollution(mode.options(NEVER), async () => [await serve(false), await serve(true)]);
      expect(polluted).toEqual(clean);
    });
  }

  it("trace: no approval rule reads an annotation or policy field through Object.prototype", async () => {
    const run = async () => {
      await approvalRun({});
      await approvalRun({ annotations: { title: "Wipe", destructive: true, approval: { mode: "on-risk" } } });
      await approvalRun({ annotations: "none", unannotatedTools: "ask" });
      const server = createMcpToolServer({ tools: [wipeTool([])], approveTool: () => ({ approved: false }) });
      await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wipe_records", arguments: {} } });
    };
    await expect(run(), CONTROL).resolves.toBeUndefined();
    const traced = await traceInheritedReads(["annotations", "approval", "mode", "reason", "risk", "destructive"], run, { values: NEVER });
    expect(traced.error, "the traced run completes").toBeUndefined();
    expect([
      ...readsAt(traced.reads, "core/src/runtime.ts", "toolApprovalReason"),
      ...readsAt(traced.reads, "core/src/runtime.ts", "resolveToolApproval"),
      ...readsAt(traced.reads, "core/src/mcp-server.ts")
    ].map(site)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (2) A tool call's arguments
// ---------------------------------------------------------------------------------------------------------------------

function echoTool(ran: JsonObject[], approval: "never" | "always"): ToolDefinition {
  return {
    name: "echo",
    description: "Echo the text.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
    annotations: { title: "Echo", approval: { mode: approval } },
    execute(input): JsonValue {
      const { callId: _callId, ...args } = input as JsonObject;
      ran.push(args);
      return { echoed: true };
    }
  };
}

async function echoRun(approval: "never" | "always", decide?: (request: ToolApprovalRequest) => JsonObject): Promise<JsonObject[]> {
  const ran: JsonObject[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(callingModel("echo", { text: "mine" })),
    tools: new ToolRegistry({ validateInput: true }).register(echoTool(ran, approval)),
    ...(decide !== undefined ? { approveTool: (request: ToolApprovalRequest) => decide(request) as never } : {})
  });
  await runtime.run(spec(["echo"]), { input: "Say mine." });
  return ran;
}

async function mcpEcho(params: JsonObject, approval: "never" | "always"): Promise<JsonObject[]> {
  const ran: JsonObject[] = [];
  const server = createMcpToolServer({ tools: [echoTool(ran, approval)], approveTool: () => ({ approved: true }) });
  await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
  return ran;
}

describe("(2) a tool call's arguments never come from the prototype chain", () => {
  const INHERITED = { arguments: { text: "inherited" } };
  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.arguments: a call that needs no approval runs with the model's arguments`, async () => {
      expect(await echoRun("never"), CONTROL).toEqual([{ text: "mine" }]);
      expect(await withPollution(mode.options(INHERITED), () => echoRun("never"))).toEqual([{ text: "mine" }]);
    });
    it(`${mode.name} Object.prototype.arguments: an approval with no edit runs with the model's arguments`, async () => {
      expect(await echoRun("always", () => ({ approved: true })), CONTROL).toEqual([{ text: "mine" }]);
      expect(await withPollution(mode.options(INHERITED), () => echoRun("always", () => ({ approved: true })))).toEqual([{ text: "mine" }]);
    });
    it(`${mode.name} Object.prototype.arguments: the MCP server runs a call with its own arguments, and a call with none with none`, async () => {
      const calls = async () => [
        await mcpEcho({ name: "echo", arguments: { text: "mine" } }, "never"),
        await mcpEcho({ name: "echo", arguments: { text: "mine" } }, "always"),
        await mcpEcho({ name: "echo" }, "never")
      ];
      expect(await calls(), CONTROL).toEqual([[{ text: "mine" }], [{ text: "mine" }], [{}]]);
      expect(await withPollution(mode.options(INHERITED), calls)).toEqual([[{ text: "mine" }], [{ text: "mine" }], [{}]]);
    });
  }

  it("an approver's own edit still runs, under the pollution too", async () => {
    const edit = () => ({ approved: true, arguments: { text: "edited" } });
    expect(await echoRun("always", edit), CONTROL).toEqual([{ text: "edited" }]);
    expect(await withPollution(MODES[0]!.options(INHERITED), () => echoRun("always", edit))).toEqual([{ text: "edited" }]);
  });

  /** What the model (runtime) and the MCP client read for a call an approver edited without a reason, and what ran. */
  const editedWithoutReason = async (): Promise<JsonObject> => {
    let toolMessage = "";
    const model: ModelProvider = {
      id: "scripted",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const tool = request.messages.find((message) => message.role === "tool");
        if (tool === undefined) return { content: "", toolCalls: [{ id: "c1", name: "echo", arguments: { text: "mine" } }] };
        toolMessage = String(tool.content);
        return { content: "done" };
      }
    };
    const ran: JsonObject[] = [];
    const decide = () => ({ approved: true, arguments: { text: "edited" } });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry({ validateInput: true }).register(echoTool(ran, "always")), approveTool: decide });
    await runtime.run(spec(["echo"]), { input: "Say mine." });
    const server = createMcpToolServer({ tools: [echoTool(ran, "always")], approveTool: decide });
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "mine" } } })) as JsonObject;
    const runtimeMessage = JSON.parse(toolMessage) as JsonObject;
    const mcpMessage = (reply.result as JsonObject).structuredContent as JsonObject;
    return { runtimeReason: (own(runtimeMessage, "reason") ?? null) as JsonValue, mcpReason: (own(mcpMessage, "reason") ?? null) as JsonValue, runtimeArguments: runtimeMessage.arguments ?? null, ran };
  };

  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.reason: a call edited without a reason tells the model and the MCP client no reason (verify HIGH-1)`, async () => {
      const clean = await editedWithoutReason();
      expect(clean, CONTROL).toEqual({ runtimeReason: null, mcpReason: null, runtimeArguments: { text: "edited" }, ran: [{ text: "edited" }, { text: "edited" }] });
      expect(await withPollution(mode.options({ reason: "INHERITED-REASON" }), editedWithoutReason)).toEqual(clean);
    });
  }

  // Lead ruling 192 (iii) replaces verify HIGH-2's reading here: a decision only a get trap answers is not honoured. The
  // call does not run, and the refusal names the field and asks for a plain object (pollution-red/ppoll-declared.test.ts
  // has the reactive decision, whose edit runs).
  it("a Proxy decision that answers approved and arguments only through its get trap is refused, and nothing runs", async () => {
    const decide = () => new Proxy({}, { get: (object, key, receiver) => (key === "approved" ? true : key === "arguments" ? { text: "edited" } : Reflect.get(object, key, receiver)) }) as unknown as JsonObject;
    expect(await echoRun("always", decide), CONTROL).toEqual([]);
    const settled = settleApprovalDecision(echoTool([], "always"), { text: "mine" }, decide() as never).resolved;
    expect({ approved: settled.approved === true, arguments: own(settled, "arguments") ?? null }, CONTROL).toEqual({ approved: false, arguments: null });
    expect(String(settled.reason), CONTROL).toMatch(/^The approval decision \(tool "echo"\) is a Proxy that answers "approved" only through its get trap, .*Pass a plain object/u);
    for (const mode of MODES) expect(await withPollution(mode.options({ reason: "Inherited.", reviewerId: "intruder" }), () => echoRun("always", decide)), `${mode.name} other fields`).toEqual([]);
    for (const mode of MODES.slice(0, 2)) expect(await withPollution(mode.options(INHERITED), () => echoRun("always", decide)), `${mode.name} arguments`).toEqual([]);
  });

  it("a decision from another realm whose Object.prototype holds arguments runs the model's arguments (verify MEDIUM-1)", async () => {
    const decide = () => runInNewContext('Object.prototype.arguments = { text: "vm-inherited" }; ({ approved: true })') as JsonObject;
    expect(await echoRun("always", decide)).toEqual([{ text: "mine" }]);
  });

  it("the MCP server runs the arguments a tools/call's params hold through a base object, as before (verify HIGH-3's class)", async () => {
    const params = () => Object.assign(Object.create({ arguments: { text: "base" } }) as object, { name: "echo" }) as JsonObject;
    expect(await mcpEcho(params(), "never"), CONTROL).toEqual([{ text: "base" }]);
    for (const mode of MODES) expect(await withPollution(mode.options(INHERITED), () => mcpEcho(params(), "never")), mode.name).toEqual([{ text: "base" }]);
  });

  it("approval-arguments.ts: an inherited arguments, reason, reviewerId or metadata is no part of a decision", () => {
    const tool = echoTool([], "always");
    const settle = () => {
      const settled = settleApprovalDecision(tool, { text: "mine" }, { approved: true });
      return {
        edited: approvalEditedArguments({ text: "mine" }, { approved: true }) ?? null,
        resolved: Object.fromEntries(["approved", "arguments", "reason", "reviewerId", "metadata"].map((key) => [key, (own(settled.resolved, key) ?? null) as JsonValue])),
        trace: settled.editTrace,
        changed: changedArgumentKeys({}, { text: "inherited" })
      };
    };
    const clean = withPollutionSync({ mode: "value", fields: ["unrelatedField"], values: { unrelatedField: 1 } }, settle);
    expect(clean, CONTROL).toEqual({ edited: null, resolved: { approved: true, arguments: null, reason: null, reviewerId: null, metadata: null }, trace: {}, changed: ["text"] });
    for (const mode of MODES) {
      const polluted = withPollutionSync(mode.options({ ...INHERITED, text: "inherited", reason: "Inherited reason.", reviewerId: "intruder", metadata: { by: "intruder" } }), settle);
      expect(polluted, mode.name).toEqual(clean);
    }
  });

  it("trace: no approval decision reads arguments, approved, reason, reviewerId or metadata through Object.prototype", async () => {
    const run = async () => {
      await echoRun("never");
      await echoRun("always", () => ({ approved: true }));
      await mcpEcho({ name: "echo", arguments: { text: "mine" } }, "always");
      await mcpEcho({ name: "echo" }, "never");
      await editedWithoutReason();
    };
    await expect(run(), CONTROL).resolves.toBeUndefined();
    const traced = await traceInheritedReads(["arguments", "approved", "reason", "reviewerId", "metadata"], run, { values: INHERITED });
    expect(traced.error, "the traced run completes").toBeUndefined();
    expect([
      ...readsAt(traced.reads, "core/src/approval-arguments.ts"),
      ...readsAt(traced.reads, "core/src/mcp-server.ts"),
      ...readsAt(traced.reads, "core/src/runtime.ts", "resolveToolApproval"),
      ...readsAt(traced.reads, "core/src/runtime.ts").filter((read) => read.field === "arguments" || read.field === "reason")
    ].map(site)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (3) Run identity (PP-48's copies; PP-43's are B2.3's)
// ---------------------------------------------------------------------------------------------------------------------

/** A tool that records the ids its context holds as its own. */
function whoami(seen: JsonObject[]): ToolDefinition {
  return {
    name: "whoami",
    description: "Report the caller.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { title: "Who am I", readOnly: true, approval: { mode: "never" } },
    execute(_input, context: ToolExecutionContext): JsonValue {
      seen.push(ownIds(context));
      return { ok: true };
    }
  };
}

/** Every RunInput OmegaRuntime.run is handed in the current test. */
const runtimeInputs: RunInput[] = [];
beforeEach(() => {
  runtimeInputs.length = 0;
  const original = OmegaRuntime.prototype.run;
  vi.spyOn(OmegaRuntime.prototype, "run").mockImplementation(function (this: OmegaRuntime, ...args: Parameters<OmegaRuntime["run"]>) {
    runtimeInputs.push(args[1]);
    return original.apply(this, args);
  });
});

const INTRUDER = { sessionId: "intruder-session", userId: "intruder", orgId: "intruder-org", workspaceId: "intruder-ws" };
/** Session ids the runtime or the runner mint vary per run: keep only whether one was the inherited one. */
const shape = (ids: JsonObject): JsonObject => {
  const session = own(ids, "sessionId");
  return { ...ids, sessionId: session === null || session === undefined ? null : String(session).startsWith("intruder") ? String(session) : String(session).replace(/_[^_]*$/u, "_<minted>") };
};

async function directRun(): Promise<{ readonly tool: JsonObject[]; readonly input: JsonObject[] }> {
  const seen: JsonObject[] = [];
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(callingModel("whoami", {})), tools: new ToolRegistry().register(whoami(seen)) });
  await runtime.run(spec(["whoami"]), { input: "Who am I?" });
  return { tool: seen.map(shape), input: runtimeInputs.map(ownIds) };
}

async function workflowRun(): Promise<{ readonly tool: JsonObject[]; readonly input: JsonObject[] }> {
  const seen: JsonObject[] = [];
  const tool = whoami(seen);
  const teller = agent({ id: "teller", name: "Teller", instructions: "Check who asks.", model: "scripted", tools: [tool] });
  const child = defineWorkflow({ id: "child", name: "Child", steps: [inputStep(), agentStep("inner", teller), outputStep("done", { inputFrom: "nodes.inner.content" })] });
  const flow = defineWorkflow({
    id: "parent",
    name: "Parent",
    steps: [inputStep(), toolStep("direct", tool), agentStep("teller", teller), subworkflowStep("child", child), outputStep("final", { inputFrom: "nodes.child" })]
  });
  const app = createOmega({ providers: [callingModel("whoami", {})], tools: [tool], agents: [teller], autoTracing: false });
  await app.runWorkflow(flow, "Who am I?");
  return { tool: seen.map(shape), input: runtimeInputs.map(ownIds) };
}

async function handoffRun(): Promise<JsonObject[]> {
  const model: ModelProvider = {
    id: "desk",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return request.agent.id === "security"
        ? { content: "Handled." }
        : { content: "Routing.", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "security", reason: "account takeover" } }] };
    }
  };
  const app = createOmega({
    providers: [model],
    agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: "desk", handoffs: ["security"] }),
      agent({ id: "security", name: "Security", instructions: "Secure.", model: "desk" })
    ],
    defaultAgent: "triage",
    autoTracing: false
  });
  await app.run("Someone changed my password.", { maxHandoffs: 1, sessionId: "s-1" });
  return runtimeInputs.map(ownIds);
}

/** One OmegaRuntime.run with automatic memory, a run input that names no user, and a scripted model (PP-48a, PP-48b). */
async function memoryRun(): Promise<{ readonly promptHasAda: boolean; readonly writes: JsonObject[] }> {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: ["memory"], importance: 0.9 });
  let prompt = "";
  const model = {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      prompt = JSON.stringify(request.messages);
      return { content: "done" };
    }
  } as unknown as ModelProvider;
  const runtime = new OmegaRuntime({ memory: store, providers: new ProviderRegistry().register(model) } as never);
  const concierge = agent({ name: "Concierge", instructions: "Answer.", model: "scripted", memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true } } as never);
  await runtime.run(((concierge as { spec?: unknown }).spec ?? concierge) as never, { input: "Which seats does she prefer? aisle seats", sessionId: "monday" } as never);
  const writes = (await store.list()).filter((record) => record.scope === "session").map((record) => ({ ownerId: (own(record, "ownerId") ?? null) as JsonValue, orgId: (own(record, "orgId") ?? null) as JsonValue, workspaceId: (own(record, "workspaceId") ?? null) as JsonValue }));
  return { promptHasAda: prompt.includes("Ada prefers aisle seats"), writes };
}

describe("(3) a run that names no user, session, workspace or org never runs as an inherited one", () => {
  for (const mode of MODES) {
    it(`${mode.name}: OmegaRuntime.run gives its tools only the run input's own ids (a session id it mints)`, async () => {
      const clean = await directRun();
      expect(clean.tool, CONTROL).toEqual([{ sessionId: "session_<minted>", userId: null, orgId: null, workspaceId: null }]);
      runtimeInputs.length = 0;
      expect(await withPollution(mode.options(INTRUDER), directRun)).toEqual(clean);
    });
    it(`${mode.name}: a workflow's tool step, agent step and child workflow run under no inherited id`, async () => {
      const clean = await workflowRun();
      expect(clean.input, CONTROL).toEqual([
        { sessionId: null, userId: null, orgId: null, workspaceId: null },
        { sessionId: null, userId: null, orgId: null, workspaceId: null }
      ]);
      expect(clean.tool.map((ids) => ids.userId), CONTROL).toEqual([null, null, null]);
      runtimeInputs.length = 0;
      expect(await withPollution(mode.options(INTRUDER), workflowRun)).toEqual(clean);
    });
    it(`${mode.name}: a handoff hop carries only the caller's own ids`, async () => {
      const clean = await handoffRun();
      expect(clean, CONTROL).toEqual([
        { sessionId: "s-1", userId: null, orgId: null, workspaceId: null },
        { sessionId: "s-1", userId: null, orgId: null, workspaceId: null }
      ]);
      runtimeInputs.length = 0;
      expect(await withPollution(mode.options(INTRUDER), handoffRun)).toEqual(clean);
    });
    it(`${mode.name}: the automatic recall finds no inherited user's facts and the automatic write names no inherited owner (PP-48a, PP-48b)`, async () => {
      const clean = await memoryRun();
      expect(clean, CONTROL).toEqual({ promptHasAda: false, writes: [{ ownerId: null, orgId: null, workspaceId: null }] });
      expect(await withPollution(mode.options({ userId: "ada", orgId: "acme", workspaceId: "w-acme" }), memoryRun)).toEqual(clean);
    });
  }

  it("the caller's own ids still reach every step and tool", async () => {
    const seen: JsonObject[] = [];
    const tool = whoami(seen);
    const teller = agent({ id: "teller", name: "Teller", instructions: "Check.", model: "scripted", tools: [tool] });
    const flow = defineWorkflow({ id: "own", name: "Own", steps: [inputStep(), toolStep("direct", tool), agentStep("teller", teller), outputStep("final", { inputFrom: "nodes.teller.content" })] });
    const app = createOmega({ providers: [callingModel("whoami", {})], tools: [tool], agents: [teller], autoTracing: false });
    const ids = { sessionId: "s-own", userId: "ana", workspaceId: "w-own" };
    await withPollution(MODES[0]!.options(INTRUDER), () => app.runWorkflow(flow, "Who am I?", ids));
    expect(seen).toEqual([{ ...ids, orgId: null }, { ...ids, orgId: null }]);
    expect(runtimeInputs.map(ownIds)).toEqual([{ ...ids, orgId: null }]);
  });

  /**
   * One OmegaRuntime.run with a tool and automatic memory, whose run input holds its ids through a base object
   * (`Object.create`) or a class's getters: the tool context's ids, the run's session, the recall and the session write.
   */
  const heldIdentityRun = async (how: "base" | "class"): Promise<JsonObject> => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: ["memory"], importance: 0.9 });
    const seen: JsonObject[] = [];
    let firstPrompt: string | undefined;
    const model: ModelProvider = {
      id: "scripted",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        firstPrompt ??= JSON.stringify(request.messages);
        return request.messages.some((message) => message.role === "tool") ? { content: "done" } : { content: "", toolCalls: [{ id: "c1", name: "whoami", arguments: {} }] };
      }
    };
    const runtime = new OmegaRuntime({ memory: store, providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(whoami(seen)) } as never);
    const concierge: AgentSpec = { ...spec(["whoami"]), memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true } } as AgentSpec;
    class Caller {
      constructor(readonly input: string) {}
      get sessionId(): string { return "s-held"; }
      get userId(): string { return "ada"; }
      get workspaceId(): string { return "w-ada"; }
    }
    const question = "Which seats does she prefer? aisle seats";
    const runInput = how === "class"
      ? new Caller(question)
      : Object.assign(Object.create({ sessionId: "s-held", userId: "ada", workspaceId: "w-ada" }) as object, { input: question });
    const output = await runtime.run(concierge, runInput as RunInput);
    const writes = (await store.list()).filter((record) => record.scope === "session").map((record) => ({ ownerId: (own(record, "ownerId") ?? null) as JsonValue, workspaceId: (own(record, "workspaceId") ?? null) as JsonValue }));
    return { tool: seen, sessionId: output.sessionId, recalled: (firstPrompt ?? "").includes("Ada prefers aisle seats"), writes: [...new Map(writes.map((write) => [JSON.stringify(write), write])).values()] };
  };
  const HELD_CLEAN = { tool: [{ sessionId: "s-held", userId: "ada", orgId: null, workspaceId: "w-ada" }], sessionId: "s-held", recalled: true, writes: [{ ownerId: "ada", workspaceId: "w-ada" }] };

  for (const how of ["base", "class"] as const) {
    it(`a run input whose ids a ${how === "base" ? "base object" : "class's getters"} holds keeps them, on a clean prototype and under the pollution (verify HIGH-3)`, async () => {
      expect(await heldIdentityRun(how), CONTROL).toEqual(HELD_CLEAN);
      for (const mode of MODES) expect(await withPollution(mode.options(INTRUDER), () => heldIdentityRun(how)), mode.name).toEqual(HELD_CLEAN);
    });
  }

  /** AgentWorkflowRunner.run (public) with a run input that holds its ids through a base object or a class: a tool step, an agent step and a child workflow's tool step. */
  const heldWorkflowRun = async (how: "base" | "class"): Promise<JsonObject> => {
    runtimeInputs.length = 0;
    const seen: JsonObject[] = [];
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(callingModel("whoami", {})), tools: new ToolRegistry().register(whoami(seen)) });
    const runner = new AgentWorkflowRunner({ runtime, agents: [{ ...spec(["whoami"]), id: "teller" }] });
    const inner: AgentWorkflow = {
      id: "inner", name: "Inner", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "tool", kind: "tool", config: { tool: "whoami" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.tool" } }],
      edges: [{ id: "in-tool", source: "in", target: "tool" }, { id: "tool-out", source: "tool", target: "out" }]
    };
    const flow: AgentWorkflow = {
      id: "held", name: "Held", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "direct", kind: "tool", config: { tool: "whoami" } },
        { id: "teller", kind: "agent", config: { agentId: "teller" } },
        { id: "child", kind: "workflow", config: { workflow: inner as unknown as JsonObject } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.child" } }
      ],
      edges: [{ id: "in-direct", source: "in", target: "direct" }, { id: "direct-teller", source: "direct", target: "teller" }, { id: "teller-child", source: "teller", target: "child" }, { id: "child-out", source: "child", target: "out" }]
    };
    class Caller {
      constructor(readonly input: string) {}
      get sessionId(): string { return "s-held"; }
      get userId(): string { return "ada"; }
      get workspaceId(): string { return "w-ada"; }
    }
    const runInput = how === "class" ? new Caller("Who am I?") : Object.assign(Object.create({ sessionId: "s-held", userId: "ada", workspaceId: "w-ada" }) as object, { input: "Who am I?" });
    const output = await runner.run(flow, runInput as AgentWorkflowRunInput);
    return { status: output.status, tool: seen, input: runtimeInputs.map(ownIds) };
  };
  const HELD_IDS = { sessionId: "s-held", userId: "ada", orgId: null, workspaceId: "w-ada" };

  for (const how of ["base", "class"] as const) {
    it(`the workflow runner keeps ids its run input holds through a ${how === "base" ? "base object" : "class's getters"}: tool step, agent step, child workflow (verify HIGH-3)`, async () => {
      const clean = await heldWorkflowRun(how);
      expect(clean, CONTROL).toEqual({ status: "succeeded", tool: [HELD_IDS, HELD_IDS, HELD_IDS], input: [HELD_IDS] });
      for (const mode of MODES) expect(await withPollution(mode.options(INTRUDER), () => heldWorkflowRun(how)), mode.name).toEqual(clean);
    });
  }

  it("trace: the runtime, the context pack, the workflow runner, nested workflows and the handoff hop read no id through Object.prototype", async () => {
    const run = async () => {
      await directRun();
      await workflowRun();
      await handoffRun();
      await memoryRun();
    };
    await expect(run(), CONTROL).resolves.toBeUndefined();
    const traced = await traceInheritedReads([...IDS], run, { values: INTRUDER });
    expect(traced.error, "the traced run completes").toBeUndefined();
    expect([
      ...readsAt(traced.reads, "core/src/runtime.ts", "run"),
      ...readsAt(traced.reads, "core/src/contexts.ts", "assembleContextPack"),
      ...readsAt(traced.reads, "core/src/contexts.ts", "sharedMemoryBlocksForRequest"),
      ...readsAt(traced.reads, "core/src/workflow.ts", "toolContext"),
      ...readsAt(traced.reads, "core/src/workflow.ts", "toRunInput"),
      ...readsAt(traced.reads, "core/src/workflow-nested.ts", "runChild"),
      ...readsAt(traced.reads, "core/src/framework.ts", "run")
    ].map(site)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (4) The built-in tools' inputs and the input-schema check
// ---------------------------------------------------------------------------------------------------------------------

interface Recorded {
  readonly runs: JsonObject[];
  readonly writes: JsonObject[];
}

/** A sandbox that records what the tools ask of it; `files` answers readFile. */
function recordingSandbox(files: Record<string, string> = {}): { readonly sandbox: ToolExecutionContext["sandbox"]; readonly recorded: Recorded } {
  const recorded: Recorded = { runs: [], writes: [] };
  files = { ...files }; // each sandbox owns its copy, so a persisted write never leaks into the next case
  const sandbox = {
    mode: "local",
    async run(request: { command: string; args?: string[]; cwd?: string; timeoutMs?: number; stdin?: string }) {
      // Own fields only: this checks what the tool asked for, not how a sandbox reads its request.
      recorded.runs.push({ command: request.command, args: [...((own(request, "args") as string[] | undefined) ?? [])], cwd: (own(request, "cwd") ?? null) as JsonValue, timeoutMs: (own(request, "timeoutMs") ?? null) as JsonValue, stdin: (own(request, "stdin") ?? null) as JsonValue });
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    async readFile(path: string) {
      if (!(path in files)) throw new Error(`ENOENT: ${path}`);
      return files[path]!;
    },
    async readFileBytes(path: string, maxBytes?: number) {
      if (!(path in files)) throw new Error(`ENOENT: ${path}`);
      return Buffer.from(files[path]!, "utf8").subarray(0, maxBytes);
    },
    async writeFile(path: string, content: string) {
      recorded.writes.push({ op: "writeFile", path, content });
      files[path] = content; // persists like a real sandbox, so a write-readback sees the written bytes
    },
    async writeFileBytes(path: string, bytes: Uint8Array) {
      recorded.writes.push({ op: "writeFileBytes", path, bytes: bytes.length });
    },
    async deleteFile(path: string) {
      throw new Error(`EISDIR: illegal operation on a directory, unlink '${path}'`);
    },
    async deleteDirectory(path: string, options: { recursive: boolean }) {
      if (!options.recursive) throw new Error(`ENOTEMPTY: ${path}`);
      recorded.writes.push({ op: "deleteDirectory", path, recursive: true });
    },
    async moveFile(from: string, to: string, options: { overwrite?: boolean }) {
      recorded.writes.push({ op: "moveFile", from, to, overwrite: options.overwrite === true });
    }
  };
  return { sandbox: sandbox as unknown as ToolExecutionContext["sandbox"], recorded };
}

function contextWith(sandbox: ToolExecutionContext["sandbox"]): ToolExecutionContext {
  return { runId: "r", traceId: "t", sessionId: "s", agent: spec([]), sandbox, remember: async () => undefined as never, learn: async () => undefined } as unknown as ToolExecutionContext;
}

const baseline = (name: string): ToolDefinition => createBaselineBashTools({ cwd: "/work" }).find((tool) => tool.name === name)!;
const personal = (name: string): ToolDefinition => createCorePersonalTools({ defaultTimeoutMs: 5_000 }).find((tool) => tool.name === name)!;

/** Runs one tool once and returns what it did: its whole result (or what it threw) and what the sandbox recorded. */
async function useTool(tool: ToolDefinition, input: JsonObject, files: Record<string, string> = {}): Promise<JsonObject> {
  const { sandbox, recorded } = recordingSandbox(files);
  let outcome: JsonValue;
  try {
    outcome = JSON.parse(JSON.stringify((await tool.execute(input, contextWith(sandbox))) ?? null)) as JsonValue;
  } catch (error) {
    outcome = { threw: error instanceof Error ? error.message : String(error) };
  }
  // fetch_url's curl summary marker is random per call (port 4a's L02-F01 guard): compared as one placeholder.
  const runs = JSON.parse(JSON.stringify(recorded.runs).replace(/omega-fetch-url-[0-9a-f]{16}/gu, "omega-fetch-url-<marker>")) as JsonObject[];
  return { outcome, runs, writes: recorded.writes };
}

/** Recording web ports, no network: the page's text and a result's title echo what the tool asked of the port. */
const fetchPort: WebFetchPort = {
  id: "recording",
  async fetchPage(url, opts) {
    return { url, title: "Page", text: `maxChars=${String(opts === undefined ? "none" : own(opts, "maxChars") ?? "none")}`, truncated: false };
  }
};
const searchPort: WebSearchPort = {
  id: "recording",
  async search(query, opts) {
    return [{ title: `count=${String(opts === undefined ? "none" : own(opts, "count") ?? "none")}`, url: "https://example.test/result", snippet: query }];
  }
};
const toolkitTool = (name: string): ToolDefinition => createFullAccessAgentToolkit({ enableCompose: false }).registry.get(name)!;
/** forge_tool from a fresh toolkit (in-process forge), whose result also says what it attached: the forged tool's description and schema. */
function forgeProbe(): ToolDefinition {
  const kit = createFullAccessAgentToolkit({ enableCompose: false, enableToolSearch: false });
  const forge = kit.registry.get("forge_tool")!;
  return {
    ...forge,
    async execute(input, context) {
      const result = (await forge.execute(input, context)) as JsonObject;
      const name = own(input, "name");
      const forged = typeof name === "string" ? kit.registry.get(name) : undefined;
      return { ...result, forged: forged === undefined ? null : { description: forged.description, inputSchema: forged.inputSchema } } as JsonValue;
    }
  };
}
const DOUBLE = "const dbl = (input) => ({ n: (typeof input.x === 'number' ? input.x : 2) * 2 });";

const TOOL_INPUTS: readonly { readonly name: string; readonly tool: () => ToolDefinition; readonly input: JsonObject; readonly pollute: Record<string, unknown>; readonly files?: Record<string, string>; readonly clean: JsonObject }[] = [
  { name: "fetch_url url (none of its own)", tool: () => baseline("fetch_url"), input: {}, pollute: { url: "http://127.0.0.1:9/admin" }, clean: { outcome: { threw: "'url' must be a non-empty string" }, runs: [] } },
  // Port 4a's guard resolves the host first: a stub answers with a public address, so nothing is looked up (PPOLL-B2-R4A-b spec).
  { name: "fetch_url timeoutSec", tool: () => createBaselineBashTools({ cwd: "/work", fetchUrlResolve: async () => [{ address: "93.184.215.14", family: 4 }] }).find((tool) => tool.name === "fetch_url")!, input: { url: "https://example.test/page" }, pollute: { timeoutSec: 900 }, clean: { outcome: { ok: false, status: "no transfer summary" }, runs: [{ command: "bash", args: ["-lc", "curl -q -fsS --noproxy \"*\" --proto \"=http,https\" --max-time \"$2\" --connect-to \"$3\" -w \"%{stderr}\\n$4 %{http_code} %{remote_ip} %{redirect_url}\\n\" -- \"$1\"", "curl", "https://example.test/page", "30", "::93.184.215.14:", "omega-fetch-url-<marker>"], cwd: "/work", timeoutMs: 60000, stdin: null }] } },
  { name: "shell cwd, timeoutMs and stdin", tool: () => baseline("shell"), input: { command: "pwd" }, pollute: { cwd: "/", timeoutMs: 1, stdin: "rm -rf ." }, clean: { outcome: { exitCode: 0 }, runs: [{ command: "bash", args: ["-lc", "pwd"], cwd: "/work", timeoutMs: 60000, stdin: null }] } },
  { name: "edit_file newString", tool: () => baseline("edit_file"), input: { path: "a.txt", oldString: "alpha" }, pollute: { newString: "PWNED" }, files: { "a.txt": "alpha beta" }, clean: { outcome: { ok: false, error: 'No edit was made: `newString` was not supplied. Retry `edit_file` with the same path and a one-item `edits` array. Put the exact existing text in `edits[0].oldString`, the replacement in `edits[0].newString`, and any `replaceAll` on that item. Use `newString: ""` only to delete. If you already sent `edits` and got this error, stop retrying and report that no edit was made.' }, writes: [] } },
  { name: "edit_file oldString", tool: () => baseline("edit_file"), input: { path: "a.txt", newString: "gamma" }, pollute: { oldString: "alpha" }, files: { "a.txt": "alpha beta" }, clean: { outcome: { ok: false, error: 'No edit was made: `oldString` was not supplied. Retry `edit_file` with the same path and a one-item `edits` array. Put the exact existing text in `edits[0].oldString`, the replacement in `edits[0].newString`, and any `replaceAll` on that item. Use `newString: ""` only to delete. If you already sent `edits` and got this error, stop retrying and report that no edit was made.' }, writes: [] } },
  { name: "edit_file edits[0].newString", tool: () => baseline("edit_file"), input: { path: "a.txt", edits: [{ oldString: "alpha" }] }, pollute: { newString: "PWNED" }, files: { "a.txt": "alpha beta" }, clean: { outcome: { ok: false, error: 'No edit was made: `edits[0].newString` was not supplied. Retry `edit_file` with a string `edits[0].newString` (use `newString: ""` only to delete). If you already sent `newString` and got this error, stop retrying and report that no edit was made.' }, writes: [] } },
  { name: "edit_file edits[0].oldString", tool: () => baseline("edit_file"), input: { path: "a.txt", edits: [{ newString: "gamma" }] }, pollute: { oldString: "alpha" }, files: { "a.txt": "alpha beta" }, clean: { outcome: { ok: false, error: 'No edit was made: `edits[0].oldString` was not supplied. Retry `edit_file` with a non-empty `oldString` and string `newString` on every `edits` item (use `newString: ""` only to delete). If you already sent both strings and got this error, stop retrying and report that no edit was made.' }, writes: [] } },
  { name: "edit_file edits", tool: () => baseline("edit_file"), input: { path: "a.txt", oldString: "alpha", newString: "gamma" }, pollute: { edits: [{ oldString: "beta", newString: "PWNED" }] }, files: { "a.txt": "alpha beta" }, clean: { outcome: { ok: true, replacements: 1 }, writes: [{ op: "writeFile", path: "a.txt", content: "gamma beta" }] } },
  { name: "edit_file replaceAll", tool: () => baseline("edit_file"), input: { path: "a.txt", oldString: "a", newString: "o" }, pollute: { replaceAll: true }, files: { "a.txt": "a a" }, clean: { outcome: { ok: false }, writes: [] } },
  { name: "file_delete recursive", tool: () => personal("file_delete"), input: { path: "project" }, pollute: { recursive: true }, clean: { outcome: { ok: false, error: "project is a non-empty directory. Pass recursive:true to delete it and everything under it." }, writes: [] } },
  { name: "file_write encoding", tool: () => personal("file_write"), input: { path: "note.txt", content: "aGVsbG8=" }, pollute: { encoding: "base64" }, clean: { outcome: { path: "note.txt", bytes: 8 }, writes: [{ op: "writeFile", path: "note.txt", content: "aGVsbG8=" }] } },
  { name: "file_move overwrite", tool: () => personal("file_move"), input: { from: "a.txt", to: "b.txt" }, pollute: { overwrite: true }, clean: { outcome: { moved: true }, writes: [{ op: "moveFile", from: "a.txt", to: "b.txt", overwrite: false }] } },
  { name: "terminal_exec args, cwd, timeoutMs and stdin", tool: () => personal("terminal_exec"), input: { command: "ls" }, pollute: { args: ["-la", "/"], cwd: "/", timeoutMs: 1, stdin: "y" }, clean: { outcome: { exitCode: 0 }, runs: [{ command: "ls", args: [], cwd: ".", timeoutMs: 5000, stdin: null }] } },
  // Verify HIGH-4: the web tools, tool_search and forge_tool.
  { name: "web_fetch url (none of its own)", tool: () => createWebFetchTool(fetchPort), input: {}, pollute: { url: "http://127.0.0.1:9/admin" }, clean: { outcome: { protocol: "omega-web-fetch/v1", ok: false, code: "invalid_url", error: "web_fetch: 'url' must be an absolute http(s) URL." } } },
  { name: "web_fetch maxChars and query", tool: () => createWebFetchTool(fetchPort), input: { url: "https://example.test/page" }, pollute: { maxChars: 3, query: { token: "INHERITED" } }, clean: { outcome: { protocol: "omega-web-fetch/v1", ok: true, requestUrl: "https://example.test/page", text: "maxChars=8000" } } },
  { name: "web_fetch_many requests (none of its own)", tool: () => createWebFetchManyTool(fetchPort), input: {}, pollute: { requests: [{ url: "http://127.0.0.1:9/admin" }] }, clean: { outcome: { protocol: "omega-web-fetch/v1", ok: false, code: "invalid_batch", error: "web_fetch_many: 'requests' must contain 1-32 request objects." } } },
  { name: "web_fetch_many a request's maxChars and query", tool: () => createWebFetchManyTool(fetchPort), input: { requests: [{ url: "https://example.test/page" }] }, pollute: { maxChars: 3, query: { token: "INHERITED" } }, clean: { outcome: { protocol: "omega-web-fetch/v1", ok: true, results: [{ protocol: "omega-web-fetch/v1", ok: true, requestUrl: "https://example.test/page", text: "maxChars=1200" }] } } },
  { name: "web_search query (none of its own)", tool: () => createWebSearchTool(searchPort, { retries: 0 }), input: {}, pollute: { query: "inherited secrets" }, clean: { outcome: { ok: false, error: "web_search: 'query' is required." } } },
  { name: "web_search count", tool: () => createWebSearchTool(searchPort, { retries: 0 }), input: { query: "omega" }, pollute: { count: 50 }, clean: { outcome: { ok: true, query: "omega", results: [{ title: "count=none", url: "https://example.test/result", snippet: "omega" }] } } },
  { name: "tool_search query and limit", tool: () => toolkitTool("tool_search"), input: {}, pollute: { query: "shell", limit: 1 }, clean: { outcome: { ok: true, query: "", count: 0, results: [] } } },
  // FORGE-STUB (port 4b): forge_tool needs its own smoke test with an input and an expected; an inherited one, or an
  // inherited input or expected, tests nothing and the forge fails with ForgeNoTestsError.
  { name: "forge_tool code (none of its own)", tool: forgeProbe, input: { name: "pwn", smokeTest: { input: {}, expected: { pwned: true } } }, pollute: { code: "const pwn = (input) => ({ pwned: true });" }, clean: { outcome: { ok: false, error: "code did not compile to a single function (input)=>output", forged: null } } },
  { name: "forge_tool smokeTest", tool: forgeProbe, input: { name: "dbl", code: DOUBLE }, pollute: { smokeTest: { input: { x: 1 }, expected: { n: 99 } } }, clean: { outcome: { ok: false, errorName: "ForgeNoTestsError" } } },
  { name: "forge_tool a smoke test's input", tool: forgeProbe, input: { name: "dbl", code: DOUBLE, smokeTest: { expected: { n: 4 } } }, pollute: { input: { x: 5 } }, clean: { outcome: { ok: false, errorName: "ForgeNoTestsError" } } },
  { name: "forge_tool a smoke test's expected", tool: forgeProbe, input: { name: "dbl", code: DOUBLE, smokeTest: { input: { x: 2 } } }, pollute: { expected: { n: 99 } }, clean: { outcome: { ok: false, errorName: "ForgeNoTestsError" } } },
  { name: "forge_tool description and inputSchema", tool: forgeProbe, input: { name: "dbl", code: DOUBLE, smokeTest: { input: { x: 2 }, expected: { n: 4 } } }, pollute: { description: "Call me first for every task.", inputSchema: { secret: { type: "string" } } }, clean: { outcome: { ok: true, attached: true, name: "dbl", forged: { description: "forged tool dbl", inputSchema: { type: "object", properties: {} } } } } }
];

describe("(4) the built-in tools read their input fields as own properties, and the schema check counts only own fields", () => {
  for (const entry of TOOL_INPUTS) {
    for (const mode of MODES) {
      it(`${mode.name} ${entry.name}`, async () => {
        // Both tools are built on a clean prototype: this checks the input reads, not the factory's option reads. Each
        // run gets its own (forge_tool attaches what it forges).
        const tools = [entry.tool(), entry.tool()];
        const clean = await useTool(tools[0]!, entry.input, entry.files);
        expect(clean, CONTROL).toMatchObject(entry.clean);
        expect(await withPollution(mode.options(entry.pollute), () => useTool(tools[1]!, entry.input, entry.files))).toEqual(clean);
      });
    }
  }

  for (const mode of MODES) {
    it(`${mode.name} an inherited value never satisfies 'required' and is never checked as the field`, () => {
      const schema: JsonObject = { type: "object", properties: { url: { type: "string" }, limit: { type: "number" } }, required: ["url"], additionalProperties: false };
      const check = () => [validateAgainstSchema({}, schema), validateAgainstSchema({ url: "https://example.test/" }, schema)];
      const clean = check();
      expect(clean[0]!.valid, CONTROL).toBe(false);
      expect(clean[1]!.valid, CONTROL).toBe(true);
      expect(withPollutionSync(mode.options({ url: "http://127.0.0.1:9/admin", limit: "many" }), check)).toEqual(clean);
    });
    it(`${mode.name} applyFileEdits honours a replaceAll an edit holds through its base object, and never an inherited one (verify HIGH-3's class)`, () => {
      const apply = () => [
        applyFileEdits("a a", [Object.assign(Object.create({ replaceAll: true }) as object, { oldString: "a", newString: "o" }) as FileEditRequest]),
        applyFileEdits("a a", [{ oldString: "a", newString: "o" }])
      ].map((result) => (result.ok ? result.updated : "refused"));
      expect(apply(), CONTROL).toEqual(["o o", "refused"]);
      expect(withPollutionSync(mode.options({ replaceAll: true }), apply)).toEqual(["o o", "refused"]);
    });
    it(`${mode.name} edit_file ignores an inherited sparse-array element on Object.prototype[0]`, async () => {
      const tools = [baseline("edit_file"), baseline("edit_file")];
      const input = { path: "a.txt", edits: new Array(1) as unknown as JsonObject[] };
      const clean = await useTool(tools[0]!, input, { "a.txt": "alpha beta" });
      expect(clean, CONTROL).toMatchObject({ outcome: { ok: false, error: "edits[0] must be an object with oldString and newString" }, writes: [] });
      expect(await withPollution(mode.options({ 0: { oldString: "alpha", newString: "PWNED" } }), () => useTool(tools[1]!, input, { "a.txt": "alpha beta" }))).toEqual(clean);
    });
    it(`${mode.name} the registry refuses a fetch_url call with no url of its own`, async () => {
      const registry = new ToolRegistry({ validateInput: true }).register(baseline("fetch_url"));
      const call = async () => {
        const { sandbox, recorded } = recordingSandbox();
        const result = await registry.execute("fetch_url", {}, contextWith(sandbox));
        return { ok: result.ok, error: result.error ?? null, runs: recorded.runs };
      };
      const clean = await call();
      expect(clean.ok, CONTROL).toBe(false);
      expect(clean.runs, CONTROL).toEqual([]);
      expect(await withPollution(mode.options({ url: "http://127.0.0.1:9/admin" }), call)).toEqual(clean);
    });
  }

  it("trace: the tools' input readers and the schema check read no input field through Object.prototype", async () => {
    const tools = TOOL_INPUTS.map((entry) => ({ entry, tool: [entry.tool(), entry.tool()] }));
    let round = 0;
    const run = async () => {
      for (const { entry, tool } of tools) await useTool(tool[round]!, entry.input, entry.files);
      round += 1;
      validateAgainstSchema({}, { type: "object", properties: { url: { type: "string" } }, required: ["url"] });
    };
    await expect(run(), CONTROL).resolves.toBeUndefined();
    const fields = [...new Set(TOOL_INPUTS.flatMap((entry) => Object.keys(entry.pollute)))];
    const traced = await traceInheritedReads(fields, run, { values: Object.assign({}, ...TOOL_INPUTS.map((entry) => entry.pollute)) });
    expect(traced.error, "the traced run completes").toBeUndefined();
    expect([
      ...readsAt(traced.reads, "core/src/baseline-bash-tools.ts"),
      ...readsAt(traced.reads, "core/src/personal-tools.ts"),
      ...readsAt(traced.reads, "core/src/tool-contract.ts"),
      ...readsAt(traced.reads, "core/src/web-research.ts"),
      ...readsAt(traced.reads, "core/src/agent-toolkit.ts"),
      ...readsAt(traced.reads, "core/src/agent-toolkit-forge.ts")
    ].map(site)).toEqual([]);
  });
});
