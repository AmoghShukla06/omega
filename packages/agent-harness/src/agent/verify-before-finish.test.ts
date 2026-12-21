// Deterministic scripted-provider evidence: real harness composition and file/command tools,
// plus direct runtime fixtures for physical execution ordering and host callback contracts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type JsonObject, type Message, type ModelProvider, type ModelRequest, type ModelResponse,
  type ModelStreamEvent, type OmegaRuntimeRunOptions, type ToolDefinition
} from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import {
  LONG_HORIZON_V2_PROFILE_ID, ablate, alphaParityProfile, fullProfile, leanProfile,
  longHorizonProfile, longHorizonV2Profile, pythonSessionProfile, pythonSessionReplaceProfile,
  resolveProfile, societyProfile, type HarnessProfile
} from "./profiles.js";
import { hashOmegaAgentCompositionJson } from "./parity.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";

const roots: string[] = [];
function workspace(): string {
  const parent = resolve(process.cwd(), ".omega/verify-before-finish");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "fixture-"));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

class ScriptedProvider implements ModelProvider {
  readonly id = "verify-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly ModelResponse[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    return this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
  }
}
const done: ModelResponse = { content: "Finished." };
function call(name: string, args: JsonObject = {}, id = name): ModelResponse {
  return { content: "", toolCalls: [{ id, name, arguments: args }] };
}
const write = () => call("file_write", { path: "answer.txt", content: "42\n" });
const check = () => call("shell", { command: "test -s answer.txt" });
function continuations(messages: readonly Message[]): Message[] {
  return messages.filter((m) => m.role === "user" && m.metadata?.runtimeContinuation === "verify_before_finish");
}
// Keep these fixtures typecheckable on RED, before the additive public option exists.
type PolicyProfile = HarnessProfile & { readonly verifyBeforeFinish?: { readonly maxContinuations: number } };
function policy(maxContinuations: number): OmegaRuntimeRunOptions {
  return { verifyBeforeFinish: { maxContinuations } } as OmegaRuntimeRunOptions;
}
async function harness(script: readonly ModelResponse[], profile: HarnessProfile = longHorizonV2Profile(), maxTurns = 12) {
  const provider = new ScriptedProvider(script), trace = new InMemoryTraceSink(), root = workspace();
  // Isolate the deterministic gate from optional organs that make their own model calls.
  // These cases are about the `verifyBeforeFinish` reminder; the strict gate, on by default, would replace it for the run.
  const configured = { ...profile, organs: leanProfile().organs, webSearch: false, verifyGate: "off" as const };
  const result = await createHarnessAgent({ profile: configured, provider, traceSinks: [trace], sandboxKind: "local" }).runTask({
    taskId: "verify-before-finish", goal: "Write answer.txt and check the change.", workdir: root, maxTurns,
    allowedTools: ["file_write", "file_read", "shell", "terminal_exec"]
  });
  const events = trace.events.filter((e) => e.kind === "model.verify_before_finish.continued");
  return { provider, result, events, root, prompts: continuations(provider.requests.at(-1)!.messages) };
}
function fixtureTool(name: string, execute: ToolDefinition["execute"], readOnly = false): ToolDefinition {
  return { name, description: "Deterministic tool fixture", inputSchema: { type: "object" }, annotations: { readOnly }, execute };
}
async function direct(script: readonly ModelResponse[], tools: ToolDefinition[], options: OmegaRuntimeRunOptions = policy(2), provider = new ScriptedProvider(script)) {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  const trace = new InMemoryTraceSink();
  const output = await new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: registry, trace, maxTurns: 12, toolConcurrency: 4
  }).run({ id: "verify-agent", name: "Verify agent", instructions: "Do the task.", model: provider.id,
    tools: tools.map((tool) => tool.name), sandbox: { mode: "local", root: workspace() } }, { input: "Complete the task." }, options);
  return { output, provider, events: trace.events.filter((e) => e.kind === "model.verify_before_finish.continued") };
}
const mutation = () => fixtureTool("file_write", () => ({ written: true }));
const command = () => fixtureTool("shell", () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }));

describe("verify before finish: opt-in long-horizon-v2 policy", () => {
  it("a: bounces a premature answer once, then accepts a successful check", async () => {
    const f = await harness([write(), done, check(), { content: "Checked." }]);
    expect(f.result.status).toBe("completed");
    expect(f.result.output).toBe("Checked.");
    expect(f.provider.requests).toHaveLength(4);
    expect(f.events.map((e) => e.data)).toEqual([{ turn: 1, count: 1 }]);
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]?.content).toMatch(/run a command.*checks.*change/i);
    expect(f.provider.requests[2]?.messages.at(-2)).toMatchObject({ role: "assistant", content: "Finished." });
    expect(readFileSync(join(f.root, "answer.txt"), "utf8")).toBe("42\n");
  });
  it("b: allows at most two continuations when the model never checks", async () => {
    const f = await harness([write(), done]);
    expect(f.result.status).toBe("completed");
    expect(f.provider.requests).toHaveLength(4);
    expect(f.events.map((e) => e.data)).toEqual([{ turn: 1, count: 1 }, { turn: 2, count: 2 }]);
    expect(f.prompts).toHaveLength(2);
  });
  it("c: accepts a successful shell as the last mutation", async () => {
    const f = await harness([write(), check(), done]);
    expect(f.result.status).toBe("completed");
    expect(f.events).toHaveLength(0);
    expect(f.provider.requests).toHaveLength(3);
  });
  it("d: never bounces pure Q&A", async () => {
    const f = await harness([done]);
    expect(f.result.status).toBe("completed");
    expect(f.provider.requests).toHaveLength(1);
    expect(f.events).toHaveLength(0);
  });
  it.each([fullProfile(), leanProfile(), longHorizonProfile()])("e: leaves $id unchanged", async (profile) => {
    const f = await harness([write(), done, check(), { content: "Checked." }], profile);
    expect(f.result.output).toBe("Finished.");
    expect(f.provider.requests).toHaveLength(2);
    expect(f.prompts).toHaveLength(0);
    expect(f.events).toHaveLength(0);
  });
  it("f: never argues with a provider decline after mutation", async () => {
    const f = await harness([write(), { content: "Cannot help.", decline: { kind: "classifier_refusal", providerReason: "refusal" } }]);
    expect(f.provider.requests).toHaveLength(2);
    expect(f.events).toHaveLength(0);
  });
  it.each([1, 2])("g: respects a turn cap of %i, including a forced tool-free final turn", async (maxTurns) => {
    const f = await harness([write(), done], longHorizonV2Profile(), maxTurns);
    expect(f.provider.requests).toHaveLength(2);
    expect(f.prompts).toHaveLength(0);
    expect(f.events).toHaveLength(0);
  });
  it("a mutation after a successful command needs another check", async () => {
    const f = await harness([call("shell", { command: "true" }), write(), done]);
    expect(f.events).toHaveLength(2);
  });
  it("a nonzero command is a possible mutation, not verification", async () => {
    const f = await harness([call("shell", { command: "exit 1" }), done]);
    expect(f.events).toHaveLength(2);
  });
  it("terminal_exec exit zero verifies an earlier write", async () => {
    const f = await harness([write(), call("terminal_exec", { command: "test", args: ["-s", "answer.txt"] }), done]);
    expect(f.result.status).toBe("completed");
    expect(f.provider.requests).toHaveLength(3);
    expect(f.events).toHaveLength(0);
  });
  it("a read after a successful command does not invalidate verification", async () => {
    const f = await harness([write(), check(), call("file_read", { path: "answer.txt" }), done]);
    expect(f.provider.requests).toHaveLength(4);
    expect(f.events).toHaveLength(0);
  });
  it.each([0, 1, 3])("honors a custom continuation bound of %i", async (maxContinuations) => {
    const override = longHorizonV2Profile({ verifyBeforeFinish: { maxContinuations } });
    const f = await harness([write(), done], override);
    expect(f.provider.requests).toHaveLength(2 + maxContinuations);
    expect(f.events).toHaveLength(maxContinuations);
  });
  it("only long-horizon-v2 declares the policy", () => {
    expect(longHorizonV2Profile()).toStrictEqual({
      ...longHorizonProfile(), id: LONG_HORIZON_V2_PROFILE_ID, verifyBeforeFinish: { maxContinuations: 2 }
    });
    for (const profile of [longHorizonProfile(), pythonSessionProfile(), pythonSessionReplaceProfile(),
      fullProfile(), leanProfile(), societyProfile(), alphaParityProfile()]) {
      expect(profile).not.toHaveProperty("verifyBeforeFinish");
    }
  });
  it("keeps long-horizon-v1 on its legacy composition identity", () => {
    const profile = longHorizonProfile();
    // Frozen pre-policy field list: an absent option must not become an identity member.
    const legacy = JSON.parse(JSON.stringify({
      id: profile.id, maxTurns: profile.maxTurns, toolConcurrency: profile.toolConcurrency,
      completionInstructionsHash: hashOmegaAgentCompositionJson(profile.completionInstructions ?? null),
      verificationMode: profile.verificationMode ?? null, webSearch: profile.webSearch,
      ...(profile.toolOutputChars !== undefined ? { toolOutputChars: profile.toolOutputChars } : {}),
      organs: profile.organs, governance: profile.governance,
      memoryMode: profile.memory.persistDir === undefined ? "fresh-per-task" : "durable-cross-task",
      society: profile.society,
      executedVerification: { isolationUnavailable: "not-applicable", verifierImplementationId: "not-applicable" }
    }));
    expect(createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint)
      .toBe(hashOmegaAgentCompositionJson(legacy));
  });
  it("gives long-horizon-v2 a distinct fingerprint from v1", () => {
    const v1 = longHorizonProfile();
    const fingerprint = createHarnessRuntimeComposition({ profile: v1 }).provenance.profileFingerprint;
    for (const profile of [longHorizonV2Profile(), longHorizonV2Profile({ id: v1.id })]) {
      expect(createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint).not.toBe(fingerprint);
    }
  });
  it("resolves long-horizon-v2 and its composed organ ablations", () => {
    expect(LONG_HORIZON_V2_PROFILE_ID).toBe("long-horizon-v2");
    expect(resolveProfile("long-horizon-v2")).toStrictEqual(longHorizonV2Profile());
    expect(resolveProfile("long-horizon-v2~no-foraging~no-contextManager"))
      .toStrictEqual(ablate(ablate(longHorizonV2Profile(), "foraging"), "contextManager"));
  });
  it("includes long-horizon-v2 in unknown-profile guidance", () => {
    expect(() => resolveProfile("unknown-profile")).toThrow(/long-horizon-v1 \| long-horizon-v2/);
  });
  it("re-exports the v2 id and factory through the agent and package barrels", async () => {
    for (const entry of [await import("./index.js"), await import("../index.js")]) {
      expect(entry).toHaveProperty("LONG_HORIZON_V2_PROFILE_ID", LONG_HORIZON_V2_PROFILE_ID);
      expect(entry).toHaveProperty("longHorizonV2Profile", longHorizonV2Profile);
    }
  }, 60_000);
  it("includes an enabled policy in composition identity", () => {
    const base = longHorizonV2Profile();
    const overridden: PolicyProfile = { ...base, verifyBeforeFinish: { maxContinuations: 3 } };
    expect(createHarnessRuntimeComposition({ profile: base }).provenance.profileFingerprint)
      .not.toBe(createHarnessRuntimeComposition({ profile: overridden }).provenance.profileFingerprint);
  });
});

describe("verify before finish: runtime execution and callbacks", () => {
  it("does not bounce a handoff", async () => {
    const f = await direct([call("file_write"), { content: "Handing off.", handoff: { toAgentId: "other", reason: "Specialist needed" } }], [mutation()]);
    expect(f.provider.requests).toHaveLength(2);
    expect(f.events).toHaveLength(0);
    expect(f.output.handoff?.toAgentId).toBe("other");
  });
  it.each(["file_write", "edit_file", "file_delete", "file_move"])("tracks %s as a mutation", async (name) => {
    const f = await direct([call(name), done], [fixtureTool(name, () => ({ ok: true }))]);
    expect(f.events).toHaveLength(2);
  });
  it.each([
    ["exec", { ok: true, stdout: "checked", stderr: "" }, 0],
    ["exec", { ok: false, error: { code: "python_error" } }, 2],
    // A terminal status without a handle started in this epoch cannot verify the write.
    ["wait", { ok: true, state: "exited", exit: 0 }, 2],
    ["poll", { ok: true, state: "exited", exit: 1 }, 2],
    ["poll", { ok: true, state: "running" }, 2],
    ["start", { ok: true, handle: "job-1" }, 2],
    ["reset", { ok: true, generation: "2" }, 2]
  ] as const)("uses the actual Python %s result %j (expected continuations: %i)", async (op, content, count) => {
    const f = await direct([call("file_write"), call("python_session", { op }), done],
      [mutation(), fixtureTool("python_session", () => content)]);
    expect(f.events).toHaveLength(count);
  });
  it("does not treat a timed-out command with exitCode zero as a check", async () => {
    const f = await direct([call("shell"), done], [fixtureTool("shell", () => ({ exitCode: 0, timedOut: true }))]);
    expect(f.events).toHaveLength(2);
  });
  it("records a committed continuation before requesting the next model turn", async () => {
    const commits: { index: number; messages: readonly Message[] }[] = [];
    const provider = new ScriptedProvider([call("file_write"), done, call("shell"), done]);
    const original = provider.generate.bind(provider);
    provider.generate = async (request) => {
      if (provider.requests.length === 2) {
        expect(commits.at(-1)?.index).toBe(1);
        expect(continuations(commits.at(-1)!.messages)).toHaveLength(1);
      }
      return original(request);
    };
    const f = await direct(provider.script, [mutation(), command()], {
      ...policy(2), onTurnCommitted: (turn) => { commits.push(turn); }
    }, provider);
    expect(f.events).toHaveLength(1);
    expect(commits.filter((turn) => turn.index === 1)).toHaveLength(1);
  });
  it("retracts a provisional premature draft, leaving only the checked answer visible", async () => {
    class StreamingProvider extends ScriptedProvider {
      async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const response = await this.generate(request);
        if (response.content) yield { kind: "model.stream.delta", content: response.content };
        yield { kind: "model.stream.completed", response };
      }
    }
    const provider = new StreamingProvider([call("file_write"), done, call("shell"), { content: "Checked." }]);
    let visible = "", retractions = 0;
    const provisional: (boolean | undefined)[] = [];
    await direct(provider.script, [mutation(), command()], { ...policy(2), onModelStreamEvent: (event, context) => {
      if (event.kind === "model.stream.delta") {
        visible += event.content;
        provisional.push(context.provisional);
      }
      if (event.kind === "model.stream.retracted") { retractions++; visible = ""; }
    } }, provider);
    expect(retractions).toBe(1);
    expect(visible).toBe("Checked.");
    expect(provisional).toEqual([true, undefined]);
  });
  it.each([true, false])("uses physical completion order rather than transcript order (write finishes last: %s)", async (writeLast) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const names = writeLast ? ["file_write", "shell"] : ["shell", "file_write"];
    const tools = names.map((name, index) => fixtureTool(name, async () => {
      if (index === 0) await released;
      else setTimeout(release, 20);
      return name === "shell" ? { exitCode: 0 } : { written: true };
    }, true)); // Deliberately read-only fixtures exercise the runtime's concurrent dispatch path.
    const f = await direct([{ content: "", toolCalls: names.map((name) => ({ id: name, name, arguments: {} })) }, done], tools);
    expect(f.output.toolResults.map((r) => r.name)).toEqual(names);
    expect(f.events).toHaveLength(writeLast ? 2 : 0);
  });
  it("a denied mutation that never executes does not arm the gate", async () => {
    const tool = { ...mutation(), annotations: { risk: "high" as const, approval: { mode: "always" as const } } };
    const f = await direct([call("file_write"), done], [tool]);
    expect(f.output.toolResults[0]?.ok).toBe(false);
    expect(f.events).toHaveLength(0);
  });
});
