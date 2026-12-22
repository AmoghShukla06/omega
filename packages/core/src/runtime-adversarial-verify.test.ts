import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AdversarialVerifier } from "./adversarial-verify.js";
import {
  AdversarialVerificationExhaustedError,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  adversarialVerificationAbstentionClaim,
  createModelAdversarialVerifier
} from "./adversarial-verify.js";
import { OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID } from "./spec-grounded-verify.js";
import { SandboxExecutedVerificationInconclusiveError } from "./types.js";
import type {
  AgentSpec,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelRoutePolicyRecord,
  ModelRoutePolicyStore,
  ModelStreamEvent,
  Sandbox,
  SandboxCommandResult,
  SandboxRunCommand,
  TraceEvent
} from "./index.js";

// Always returns a terminal (no-tool-call) response — i.e. the agent "declares done" every turn.
class DoneProvider implements ModelProvider {
  readonly id = "done-model";
  readonly supports = ["text"] as const;
  calls = 0;
  async generate(_req: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    return { content: `answer attempt ${this.calls}` };
  }
}

const agent: AgentSpec = {
  id: "v-agent",
  name: "V",
  instructions: "Solve it.",
  model: "done-model",
  tools: [],
  sandbox: { mode: "none" }
};

function newRuntime(provider: DoneProvider, trace: InMemoryTraceSink, verifier?: AdversarialVerifier, maxRetries?: number) {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry(),
    trace,
    maxTurns: 6,
    // These cases pin the release posture, so they name it: a judgement verifier's default is now `deliver_refuted`
    // (adversarial-verify-exhaustion-default.test.ts covers the default and this opt-out).
    ...(verifier !== undefined ? { adversarialVerify: { verifier, exhaustion: "fail_closed" as const, ...(maxRetries !== undefined ? { maxRetries } : {}) } } : {})
  });
}

function runCommandInDirectory(command: SandboxRunCommand, cwd: string): Promise<SandboxCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args ?? [], { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({ exitCode: exitCode ?? 1, stdout, stderr, timedOut: false });
    });
  });
}

function inconclusiveIsolatedAttemptFixture(): {
  readonly provider: ModelProvider;
  readonly sandbox: Sandbox;
  readonly state: { verifierCommands: number };
} {
  const state = { verifierCommands: 0 };
  const provider: ModelProvider = {
    id: "inconclusive-isolated-attempt-provider",
    supports: ["text"],
    async generate(request) {
      const extraction = request.messages.some(
        (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
      );
      return extraction
        ? {
            content: JSON.stringify({
              deliverables: [],
              statedCheck: null,
              properties: [],
              requiredMechanisms: [],
              mechanismGroundings: [],
              sizeLimits: []
            })
          }
        : { content: "done" };
    }
  };
  const sandbox: Sandbox = {
    mode: "docker",
    async run() {
      state.verifierCommands += 1;
      throw new Error("verifier command must not run without an isolated attempt");
    },
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles() { return []; },
    async beginExecutedVerificationAttempt() {
      throw new SandboxExecutedVerificationInconclusiveError("source-network-enabled");
    }
  };
  return { provider, sandbox, state };
}

async function runHostilePrimaryFailureFixture(primaryFailure: unknown): Promise<{
  readonly rejection: unknown;
  readonly events: readonly TraceEvent[];
  readonly order: readonly string[];
}> {
  const events: TraceEvent[] = [];
  const order: string[] = [];
  const provider: ModelProvider = {
    id: "hostile-primary-failure-provider",
    supports: ["text"],
    async generate() {
      throw primaryFailure;
    }
  };
  const primarySandbox: Sandbox = {
    mode: "local",
    async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles() { return []; },
    async dispose() { order.push("primary.dispose"); }
  };
  const verifierSandbox: Sandbox = {
    mode: "docker",
    async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles() { return []; },
    async dispose() { order.push("verifier.dispose"); }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry(),
    trace: {
      record(event) {
        events.push(event);
        if (event.kind === "run.failed" || event.kind === "run.finished") order.push(event.kind);
      }
    },
    sandboxFactory: () => primarySandbox,
    executedVerifierSandboxFactory: () => verifierSandbox,
    disposeSandboxAfterRun: true,
    adversarialVerify: { mode: "executed_spec", onError: "block" }
  });
  let rejection: unknown;
  try {
    await runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "local", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "hostile-primary-failure" }
    );
  } catch (error) {
    rejection = error;
  }
  return { rejection, events, order };
}

describe("runtime adversarial verify (confident-wrong fix)", () => {
  it("abstains before constructing an executed verifier sandbox when the host marks the goal ineligible", async () => {
    const provider = new DoneProvider();
    let eligibilityGoal = "";
    let verifierSandboxFactoryCalls = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      executedVerifierSandboxFactory: () => {
        verifierSandboxFactoryCalls += 1;
        throw new Error("an ineligible goal must not construct verifier isolation");
      },
      adversarialVerify: { mode: "executed_spec", onError: "block" },
      executedVerifierTaskEligibility: (semanticGoal, runInput) => {
        eligibilityGoal = semanticGoal;
        expect(runInput.sessionId).toBe("executed-spec-ineligible");
        return false;
      }
    });

    const output = await runtime.run(
      { ...agent, sandbox: { mode: "none" } },
      { input: "What is the current status?", sessionId: "executed-spec-ineligible" }
    );

    expect(output.content).toBe("answer attempt 1");
    expect(provider.calls).toBe(1);
    expect(eligibilityGoal).toBe("What is the current status?");
    expect(verifierSandboxFactoryCalls).toBe(0);
    expect(output.metadata.adversarialVerification).toMatchObject({
      status: "abstained",
      mode: "executed_spec",
      capability: "executable_witness",
      policy: "abstain"
    });
  });

  it("fails safe into normal executed verification when its eligibility classifier throws", async () => {
    const provider = new DoneProvider();
    let verifierSandboxFactoryCalls = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      executedVerifierSandboxFactory: () => {
        verifierSandboxFactoryCalls += 1;
        return {
          mode: "local",
          async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
          async readFile() { return ""; },
          async writeFile() {},
          async listFiles() { return []; }
        };
      },
      adversarialVerify: { mode: "executed_spec", isolationUnavailable: "abstain" },
      executedVerifierTaskEligibility: () => {
        throw new Error("classifier defect");
      }
    });

    const output = await runtime.run(
      { ...agent, sandbox: { mode: "none" } },
      { input: "Complete the task.", sessionId: "executed-spec-eligibility-fail-safe" }
    );

    expect(verifierSandboxFactoryCalls).toBe(1);
    expect(output.metadata.adversarialVerification).toMatchObject({
      status: "abstained",
      mode: "executed_spec",
      capability: "isolated_attempt"
    });
  });

  it("repairs an unsupported executed-command claim before invoking the independent verifier", async () => {
    const command = "/tmp/omega_probe_exact.sh";
    class ProofProvider implements ModelProvider {
      readonly id = "proof-model";
      readonly supports = ["text"] as const;
      calls = 0;
      sawRuntimeRefutation = false;

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.calls += 1;
        this.sawRuntimeRefutation ||= request.messages.some((message) =>
          message.role === "user" && typeof message.content === "string" &&
          message.content.includes("this exact terminal command was not run")
        );
        if (this.calls === 1) {
          return {
            content: "Preparing and checking.",
            toolCalls: [{
              id: "combined-1",
              name: "terminal.exec",
              arguments: { cmd: `printf '#!/bin/sh\\nexit 0\\n' > ${command}; chmod +x ${command}; ${command}` }
            }]
          };
        }
        if (this.calls === 2) {
          return { content: proofClaim(command) };
        }
        if (this.calls === 3) {
          return {
            content: "Running the exact verifier command.",
            toolCalls: [{ id: "exact-1", name: "terminal.exec", arguments: { cmd: command } }]
          };
        }
        return { content: proofClaim(command) };
      }
    }

    const proofClaim = (verificationCommand: string): string =>
      `OMEGA_TB_VERIFICATION ${JSON.stringify({ verificationCommand, verificationCommandExecuted: true })}`;
    const provider = new ProofProvider();
    let verifierCalls = 0;
    const verifier: AdversarialVerifier = {
      async verify() {
        verifierCalls += 1;
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };
    const terminalExec = defineTool({
      name: "terminal.exec",
      description: "Execute a terminal command.",
      inputSchema: {
        type: "object",
        properties: { cmd: { type: "string" } },
        required: ["cmd"]
      },
      async execute() {
        return { exitCode: 0, timedOut: false, stdout: "OMEGA_PROBE_PASS" };
      }
    });

    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(terminalExec),
      adversarialVerify: { verifier },
      maxTurns: 6
    }).run(
      { ...agent, model: provider.id, tools: [terminalExec.name] },
      { input: "do it", sessionId: "executed-proof-repair" }
    );

    expect(output.content).toBe(proofClaim(command));
    expect(provider.calls).toBe(4);
    expect(provider.sawRuntimeRefutation).toBe(true);
    expect(verifierCalls).toBe(1);
    expect(output.toolResults).toHaveLength(2);
  });

  it("treats a serial read-only tool after verification as proof-invalidating state", async () => {
    const command = "omega --check";
    class StatefulReadProvider implements ModelProvider {
      readonly id = "stateful-read-provider";
      readonly supports = ["text"] as const;
      calls = 0;

      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        if (this.calls === 1) {
          return { content: "verify", toolCalls: [{ id: "verify-1", name: "terminal.exec", arguments: { cmd: command } }] };
        }
        if (this.calls === 2) {
          return { content: "inspect session", toolCalls: [{ id: "read-1", name: "session.inspect", arguments: {} }] };
        }
        return {
          content: `OMEGA_TB_VERIFICATION ${JSON.stringify({ verificationCommand: command, verificationCommandExecuted: true })}`
        };
      }
    }

    const terminal = defineTool({
      name: "terminal.exec",
      description: "Execute a terminal command.",
      inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      async execute() {
        return { exitCode: 0, timedOut: false, stdout: "verified" };
      }
    });
    const statefulRead = defineTool({
      name: "session.inspect",
      description: "Inspect mutable session state.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, metadata: { executionOrder: "serial" } },
      async execute() {
        return { cursor: 1 };
      }
    });
    const provider = new StatefulReadProvider();
    const verifier: AdversarialVerifier = {
      async verify() {
        throw new Error("the stale proof must be rejected before independent verification");
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(terminal).register(statefulRead),
      adversarialVerify: { verifier, maxRetries: 0, exhaustion: "fail_closed" }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, tools: [terminal.name, statefulRead.name] },
      { input: "verify and inspect", sessionId: "serial-read-invalidates-proof" }
    )).rejects.toThrow("session.inspect mutated state after the matching verification command");
  });

  it("bounces a refuted 'done' back and continues, then accepts — the agent does NOT finish wrong", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    // Refute the first terminal answer; accept the second.
    let n = 0;
    const verifier: AdversarialVerifier = {
      async verify() {
        n += 1;
        return n === 1
          ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "off-by-one" }
          : { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };
    const out = await newRuntime(provider, trace, verifier).run(agent, { input: "do it", sessionId: "v1" });
    // The first "done" was refuted → the loop ran a second turn; the accepted answer is attempt 2.
    expect(provider.calls).toBe(2);
    expect(out.content).toBe("answer attempt 2");
    const kinds = (await trace.list()).map((e) => e.kind);
    expect(kinds).toContain("model.adversarial_verify.refuted");
    expect(kinds).toContain("model.adversarial_verify.accepted");
  });

  it("holds a refuted attempt privately, then publishes only the verified repair", async () => {
    class StreamingDoneProvider implements ModelProvider {
      readonly id = "streaming-done-model";
      readonly supports = ["text"] as const;
      calls = 0;

      async generate(): Promise<ModelResponse> {
        throw new Error("stream should be used");
      }

      async *stream(): AsyncIterable<ModelStreamEvent> {
        this.calls += 1;
        const content = `answer attempt ${this.calls}`;
        yield { kind: "model.stream.delta", content };
        yield { kind: "model.stream.completed", response: { content } };
      }
    }

    const provider = new StreamingDoneProvider();
    const trace = new InMemoryTraceSink();
    let verifierCalls = 0;
    const verifier: AdversarialVerifier = {
      async verify() {
        verifierCalls += 1;
        return verifierCalls === 1
          ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "repair it" }
          : { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };
    const seen: { readonly kind: string; readonly provisional: boolean }[] = [];
    const seenEvents: ModelStreamEvent[] = [];
    let draft = "";

    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      adversarialVerify: { verifier }
    }).run(
      { ...agent, model: provider.id },
      {
        input: "do it",
        sessionId: "v-stream-repair"
      },
      {
        onModelStreamEvent: async (event, context) => {
          seen.push({ kind: event.kind, provisional: context.provisional === true });
          seenEvents.push(event);
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            draft += event.content;
          } else if (event.kind === "model.stream.retracted") {
            draft = "";
          }
        }
      }
    );

    expect(output.content).toBe("answer attempt 2");
    expect(seen.map((event) => event.kind)).toEqual([
      "model.stream.retracted",
      "model.stream.started",
      "model.stream.delta",
      "model.stream.completed"
    ]);
    expect(seen.every((event) => !event.provisional)).toBe(true);
    expect(JSON.stringify(seenEvents)).not.toContain("answer attempt 1");
    expect(seen.find((event) => event.kind === "model.stream.retracted")?.provisional).toBe(false);
    expect(draft).toBe("answer attempt 2");
    const retraction = seenEvents.find((event) => event.kind === "model.stream.retracted");
    expect(retraction?.content).toBeUndefined();
    expect(retraction?.metadata).toMatchObject({ reason: "adversarial_verify_refuted" });
    expect(trace.events.filter((event) => event.kind === "model.stream.delta")).toHaveLength(2);
  });

  it("delivers accepted content to the consumer only after the verifier runs", async () => {
    const order: string[] = [];
    const provider: ModelProvider = {
      id: "streaming-order-model",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        throw new Error("stream should be used");
      },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.delta", content: "the " };
        yield { kind: "model.stream.delta", content: "answer" };
        yield { kind: "model.stream.completed", response: { content: "the answer" } };
      }
    };
    const verifier: AdversarialVerifier = {
      async verify() {
        order.push("verify");
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };

    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: new InMemoryTraceSink(),
      adversarialVerify: { verifier }
    }).run(
      { ...agent, model: provider.id },
      { input: "do it", sessionId: "v-stream-order" },
      {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta") {
            order.push(`delta:${String(event.content)}`);
          }
        }
      }
    );

    expect(output.content).toBe("the answer");
    expect(order).toEqual(["verify", "delta:the answer"]);
  });

  it("honors an abort triggered by the final flushed stream callback", async () => {
    const controller = new AbortController();
    const abortError = new Error("stop after accepted stream");
    const provider: ModelProvider = {
      id: "streaming-abort-model",
      supports: ["text"],
      async generate() {
        throw new Error("stream should be used");
      },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.completed", response: { content: "accepted" } };
      }
    };
    const verifier: AdversarialVerifier = {
      async verify() {
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };

    await expect(new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier }
    }).run(
      { ...agent, model: provider.id },
      { input: "do it", signal: controller.signal },
      {
        onModelStreamEvent: async (event) => {
          if (event.kind === "model.stream.completed") {
            controller.abort(abortError);
          }
        }
      }
    )).rejects.toBe(abortError);
  });

  it("exposes tool-bearing stream events before executing the tool", async () => {
    class StreamingToolThenDoneProvider implements ModelProvider {
      readonly id = "streaming-tool-then-done";
      readonly supports = ["text"] as const;
      calls = 0;

      async generate(): Promise<ModelResponse> {
        throw new Error("stream should be used");
      }

      async *stream(): AsyncIterable<ModelStreamEvent> {
        this.calls += 1;
        if (this.calls === 1) {
          const toolCall = { id: "inspect-1", name: "inspect", arguments: {} };
          yield { kind: "model.stream.delta", content: "Inspecting." };
          yield { kind: "model.stream.tool_call", toolCall };
          yield { kind: "model.stream.completed", response: { content: "Inspecting.", toolCalls: [toolCall] } };
          return;
        }
        yield { kind: "model.stream.delta", content: "Fixed." };
        yield { kind: "model.stream.completed", response: { content: "Fixed." } };
      }
    }

    const provider = new StreamingToolThenDoneProvider();
    const seen: ModelStreamEvent[] = [];
    let eventsVisibleWhenToolRan = 0;
    const inspect = defineTool({
      name: "inspect",
      description: "Inspect",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        eventsVisibleWhenToolRan = seen.length;
        return { ok: true };
      }
    });
    const verifier: AdversarialVerifier = {
      async verify() {
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };

    await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(inspect),
      adversarialVerify: { verifier }
    }).run(
      { ...agent, model: provider.id, tools: [inspect.name] },
      {
        input: "do it",
        sessionId: "v-stream-tool"
      },
      {
        onModelStreamEvent: async (event) => {
          seen.push(event);
        }
      }
    );

    expect(eventsVisibleWhenToolRan).toBe(3);
    expect(seen.slice(0, eventsVisibleWhenToolRan).map((event) => event.kind)).toEqual([
      "model.stream.started", "model.stream.tool_call", "model.stream.completed"
    ]);
    expect(JSON.stringify(seen)).not.toContain("Inspecting.");
    expect(seen.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["Fixed."]);
  });

  it("grounds the skeptic in bounded recent tool calls and their observed results", async () => {
    class ToolThenDoneProvider implements ModelProvider {
      readonly id = "tool-then-done";
      readonly supports = ["text"] as const;
      calls = 0;
      async generate(_req: ModelRequest): Promise<ModelResponse> {
        this.calls += 1;
        if (this.calls === 1) {
          return {
            content: "Inspecting the implementation.",
            toolCalls: [{ id: "inspect-1", name: "inspect_file", arguments: { path: "/app/filter.py" } }]
          };
        }
        return { content: "Everything is correct." };
      }
    }

    const provider = new ToolThenDoneProvider();
    let receivedEvidence = "";
    const verifier: AdversarialVerifier = {
      async verify(input) {
        receivedEvidence = input.evidence ?? "";
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };
    const inspectFile = defineTool({
      name: "inspect_file",
      description: "Inspect a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"]
      },
      async execute() {
        return { observed: "iframe active-content path still present" };
      }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(inspectFile),
      trace: new InMemoryTraceSink(),
      maxTurns: 3,
      adversarialVerify: { verifier }
    });
    await runtime.run({ ...agent, model: provider.id, tools: [inspectFile.name] }, { input: "secure it", sessionId: "v-evidence" });

    expect(receivedEvidence).toContain("inspect_file");
    expect(receivedEvidence).toContain("/app/filter.py");
    expect(receivedEvidence).toContain("iframe active-content path still present");
  });

  it("summarizes event evidence by name and keys without exposing payload values", async () => {
    const secretValue = "EVENT_EVIDENCE_SECRET_VALUE";
    const provider: ModelProvider = {
      id: "event-evidence-model",
      supports: ["text", "event"],
      async generate() {
        return { content: "done" };
      }
    };
    let receivedEvidence = "";
    const verifier: AdversarialVerifier = {
      async verify(input) {
        receivedEvidence = input.evidence ?? "";
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: new InMemoryTraceSink(),
      adversarialVerify: { verifier }
    });

    await runtime.run(
      { ...agent, model: provider.id, modalities: ["text", "event"] },
      {
        input: [{
          type: "event",
          name: "work_completed",
          payload: { zeta: secretValue, alpha: `${secretValue}-alpha` }
        }],
        sessionId: "v-event-evidence"
      }
    );

    expect(receivedEvidence).toContain('event name="work_completed"');
    expect(receivedEvidence).toContain('payloadKeys=["alpha","zeta"]');
    expect(receivedEvidence).toContain("payloadKeyCount=2");
    expect(receivedEvidence).not.toContain(secretValue);
  });

  it("fails closed when the verifier refutes the one allowed finalization response", async () => {
    class ToolThenFinalProvider implements ModelProvider {
      readonly id = "tool-then-final-refuted";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? {
              content: "Inspecting.",
              toolCalls: [{ id: "inspect-1", name: "inspect", arguments: {} }]
            }
          : { content: "Unsupported final claim." };
      }
    }

    const provider = new ToolThenFinalProvider();
    const trace = new InMemoryTraceSink();
    let executions = 0;
    let verifierCalls = 0;
    const verifier: AdversarialVerifier = {
      async verify() {
        verifierCalls += 1;
        return {
          protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
          verdict: "likely_wrong",
          accept: false,
          refutation: "the evidence does not support the claim"
        };
      }
    };
    const inspect = defineTool({
      name: "inspect",
      description: "Inspect once.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        executions += 1;
        return { status: "observed" };
      }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(inspect),
      trace,
      maxTurns: 1,
      adversarialVerify: { verifier, maxRetries: 10, exhaustion: "fail_closed" }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, tools: [inspect.name] },
      { input: "inspect and answer", sessionId: "finalization-refuted" }
    )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);

    expect(executions).toBe(1);
    expect(verifierCalls).toBe(1);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.toolChoice).toBe("none");
    const kinds = (await trace.list()).map((event) => event.kind);
    expect(kinds).toContain("model.adversarial_verify.exhausted");
    expect(kinds).toContain("run.failed");
    expect(kinds).not.toContain("run.finished");
  });

  it("keeps adversarial verification on the hook-requested finalization path", async () => {
    class HookFinalizationProvider implements ModelProvider {
      readonly id = "hook-finalization-refuted";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        return this.requests.length === 1
          ? {
              content: "Inspecting.",
              toolCalls: [{ id: "hook-inspect-1", name: "hook_inspect", arguments: {} }]
            }
          : { content: "Unsupported hook-finalized claim." };
      }
    }

    const provider = new HookFinalizationProvider();
    const trace = new InMemoryTraceSink();
    let executions = 0;
    let hookCalls = 0;
    let verifierCalls = 0;
    const verifier: AdversarialVerifier = {
      async verify() {
        verifierCalls += 1;
        return {
          protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
          verdict: "likely_wrong",
          accept: false,
          refutation: "the hook-finalized claim is unsupported"
        };
      }
    };
    const inspect = defineTool({
      name: "hook_inspect",
      description: "Inspect once before hook-requested finalization.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        executions += 1;
        return { status: "observed" };
      }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(inspect),
      trace,
      // Leave ordinary turns available so only the hook can request the no-tool finalization turn.
      maxTurns: 4,
      adversarialVerify: { verifier, maxRetries: 10, exhaustion: "fail_closed" }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, tools: [inspect.name] },
      { input: "inspect and answer", sessionId: "hook-finalization-refuted" },
      {
        onToolResult(result, context) {
          hookCalls += 1;
          expect(context.call.id).toBe(result.id);
          return { action: "finalize", reason: "test convergence boundary" };
        }
      }
    )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);

    expect(executions).toBe(1);
    expect(hookCalls).toBe(1);
    expect(verifierCalls).toBe(1);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]?.toolChoice).toBeUndefined();
    expect(provider.requests[1]?.toolChoice).toBe("none");
    expect(provider.requests.filter((request) => request.toolChoice === "none")).toHaveLength(1);
    const kinds = (await trace.list()).map((event) => event.kind);
    expect(kinds).toContain("model.adversarial_verify.exhausted");
    expect(kinds).toContain("run.failed");
    expect(kinds).not.toContain("run.finished");
  });

  it("fails closed when the final post-repair answer is still refuted", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    let verifierCalls = 0;
    const alwaysRefute: AdversarialVerifier = {
      async verify() {
        verifierCalls += 1;
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "still wrong" };
      }
    };
    await expect(newRuntime(provider, trace, alwaysRefute, 2).run(agent, { input: "do it", sessionId: "v2" }))
      .rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    // Initial answer + two repairs are all independently checked; the third rejection fails closed.
    expect(provider.calls).toBe(3);
    expect(verifierCalls).toBe(3);
    const refutes = (await trace.list()).filter((e) => e.kind === "model.adversarial_verify.refuted").length;
    expect(refutes).toBe(3);
    expect((await trace.list()).filter((e) => e.kind === "model.adversarial_verify.exhausted")).toHaveLength(1);
  });

  it("still verifies once and fails closed when maxRetries is zero", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    let verifierCalls = 0;
    const alwaysRefute: AdversarialVerifier = {
      async verify() {
        verifierCalls += 1;
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "not proven" };
      }
    };

    await expect(newRuntime(provider, trace, alwaysRefute, 0).run(agent, { input: "do it", sessionId: "v-zero" }))
      .rejects.toThrow("not proven");
    expect(provider.calls).toBe(1);
    expect(verifierCalls).toBe(1);
  });

  it("runs executed_spec through a separate host-owned view of the task sandbox", async () => {
    const task = "Run `omega --dry-run`; for input `unchanged`, stdout must be exactly `unchanged`.";
    const routedRequests: ModelRequest[] = [];
    const routedProvider: ModelProvider = {
      id: "routed-executed-provider",
      supports: ["text"],
      async generate(request) {
        routedRequests.push(request);
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        if (extraction) {
          return {
            content: JSON.stringify({
              deliverables: [],
              statedCheck: null,
              properties: [{
                kind: "io_example",
                driver: "omega --dry-run",
                input: "unchanged",
                expectedOutput: "unchanged"
              }],
              requiredMechanisms: [task],
              mechanismGroundings: [{ mechanism: task, check: { kind: "property", index: 0 } }],
              sizeLimits: []
            })
          };
        }
        return { content: "done from routed provider" };
      }
    };
    let routerCalls = 0;
    const routerProvider: ModelProvider = {
      id: "router-provider",
      supports: ["text"],
      async generate() {
        routerCalls += 1;
        throw new Error("the route policy should select the routed provider");
      }
    };
    const routePolicyStore = {
      latest: async () => ({
        status: "promoted",
        routerId: routerProvider.id,
        policyId: "executed-spec-route",
        version: 1,
        routePriorities: [{ providerId: routedProvider.id, priority: 1 }]
      } as unknown as ModelRoutePolicyRecord)
    } as unknown as ModelRoutePolicyStore;
    const commands: SandboxRunCommand[] = [];
    let verificationAttempts = 0;
    let verificationDisposals = 0;
    const sandbox: Sandbox = {
      mode: "docker",
      async run(command): Promise<SandboxCommandResult> {
        commands.push(command);
        const script = command.args?.at(-1) ?? "";
        if (script.includes("OMEGA_V_SNAPSHOT=")) {
          return { exitCode: 0, stdout: "OMEGA_V_SNAPSHOT=/tmp/omega-executed-spec.test123\n", stderr: "", timedOut: false };
        }
        if (script.includes("canonical_d=")) {
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        return script.includes("OMEGA_PROP=")
          ? { exitCode: 0, stdout: "OMEGA_V_OK\n", stderr: "", timedOut: false }
          : { exitCode: 1, stdout: "unexpected verifier command", stderr: "", timedOut: false };
      },
      async readFile() {
        return "";
      },
      async writeFile() {},
      async listFiles() {
        return [];
      },
      async beginExecutedVerificationAttempt() {
        verificationAttempts += 1;
        return {
          sandbox,
          workspaceRoot: "/app",
          dispose: async () => { verificationDisposals += 1; }
        };
      }
    };
    const agentSandbox: Sandbox = {
      ...sandbox,
      async run() {
        throw new Error("host-owned verifier checks must not use the agent sandbox view");
      }
    };
    let sandboxFactoryCalls = 0;
    let verifierSandboxFactoryCalls = 0;
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(routerProvider).register(routedProvider),
      tools: new ToolRegistry(),
      trace,
      routePolicyStore,
      sandboxFactory: () => {
        sandboxFactoryCalls += 1;
        return agentSandbox;
      },
      executedVerifierSandboxFactory: () => {
        verifierSandboxFactoryCalls += 1;
        return sandbox;
      },
      adversarialVerify: { mode: "executed_spec" }
    });

    const output = await runtime.run(
      { ...agent, model: routerProvider.id, sandbox: { mode: "local", root: "/tmp" } },
      { input: task, sessionId: "executed-spec-route" }
    );

    expect(output.content).toBe("done from routed provider");
    expect(routerCalls).toBe(0);
    expect(sandboxFactoryCalls).toBe(1);
    expect(verifierSandboxFactoryCalls).toBe(1);
    expect(commands.some((command) => command.args?.at(-1)?.includes("OMEGA_PROP="))).toBe(true);
    expect(verificationAttempts).toBe(1);
    expect(verificationDisposals).toBe(1);
    expect(routedRequests).toHaveLength(2);
    const extractionRequest = routedRequests.find((request) => request.messages.some(
      (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
    ));
    const taskRequest = routedRequests.find((request) => request !== extractionRequest);
    expect(taskRequest?.agent.id).toBe(agent.id);
    expect(extractionRequest?.agent.id).toBe(OMEGA_EXECUTED_SPEC_VERIFIER_AGENT_ID);
    expect(extractionRequest?.agent.instructions).not.toBe(agent.instructions);
    expect(extractionRequest?.agent.tools).toEqual([]);
    expect(extractionRequest?.maxOutputTokens).toBeUndefined();
    expect(trace.events.find((event) => event.kind === "model.adversarial_verify.accepted")?.data).toMatchObject({
      verifierMode: "executed_spec",
      requirementToCheckEvidence: [{
        requirement: task,
        checkId: "property:0",
        checkKind: "io_example",
        status: "verified"
      }]
    });
  });

  it("keeps an executed verification failure blocking even for the exact Terminal-Bench official grader authority", async () => {
    const task = "Create /app/missing.txt.";
    const provider: ModelProvider = {
      id: "strict-executed-provider",
      supports: ["text"],
      async generate(request) {
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        return extraction
          ? {
              content: JSON.stringify({
                deliverables: ["/app/missing.txt"],
                statedCheck: null,
                properties: [],
                requiredMechanisms: [],
                mechanismGroundings: [],
                sizeLimits: []
              })
            }
          : { content: "done" };
      }
    };
    const commands: SandboxRunCommand[] = [];
    const sandbox: Sandbox = {
      mode: "docker",
      async run(command): Promise<SandboxCommandResult> {
        commands.push(command);
        const script = command.args?.at(-1) ?? "";
        if (script.includes("OMEGA_V_SNAPSHOT=")) {
          return { exitCode: 0, stdout: "OMEGA_V_SNAPSHOT=/tmp/omega-executed-spec.test123\n", stderr: "", timedOut: false };
        }
        if (script.includes("canonical_d=")) {
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        return { exitCode: 1, stdout: "OMEGA_MISSING\n", stderr: "", timedOut: false };
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async beginExecutedVerificationAttempt() {
        return { sandbox, workspaceRoot: "/app", dispose: async () => {} };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      sandboxFactory: () => sandbox,
      adversarialVerify: {
        mode: "executed_spec",
        maxRetries: 0,
        onError: "block",
        officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY
      }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "local", root: "/tmp" } },
      { input: task, sessionId: "strict-missing-deliverable" }
    )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect(commands.some((command) => command.args?.at(-1)?.includes("test -s /app/missing.txt"))).toBe(true);
  });

  it("fails closed before a local verifier can follow a workspace symlink into host state", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-local-verifier-"));
    const victim = join(root, "host-source.txt");
    const task = "Run `printf escaped > link` as the acceptance procedure.";
    await mkdir(join(root, "workspace"));
    await writeFile(victim, "preserved", "utf8");
    await symlink(victim, join(root, "workspace", "link"));
    const provider: ModelProvider = {
      id: "local-symlink-provider",
      supports: ["text"],
      calls: 0,
      async generate(request) {
        this.calls += 1;
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        return extraction
          ? {
              content: JSON.stringify({
                deliverables: [],
                statedCheck: null,
                properties: [{ kind: "runs", command: "printf escaped > link" }],
                requiredMechanisms: [],
                mechanismGroundings: [],
                sizeLimits: []
              })
            }
          : { content: "done" };
      }
    };
    let verifierCommands = 0;
    const localVerifierSandbox: Sandbox = {
      mode: "local",
      async run(command): Promise<SandboxCommandResult> {
        verifierCommands += 1;
        return runCommandInDirectory(command, join(root, "workspace"));
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      sandboxFactory: () => localVerifierSandbox,
      adversarialVerify: { mode: "executed_spec", maxRetries: 0 }
    });

    try {
      await expect(runtime.run(
        { ...agent, model: provider.id, sandbox: { mode: "local", root } },
        { input: task, sessionId: "local-symlink-escape" }
      )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);

      expect(verifierCommands).toBe(0);
      expect(await readFile(victim, "utf8")).toBe("preserved");
      expect(provider.calls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // REGRESSION (abstention was invisible): an unavailable verifier accepts under `abstain`, and the
  // run's record used to say nothing positive on a REAL pass — so "verified" and "nothing verified"
  // were both reported by the absence of a claim. The record must now name which one happened.
  it("records an abstained verification distinguishably from a verified pass", async () => {
    const verifiedRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()),
      tools: new ToolRegistry(),
      adversarialVerify: {
        verifier: {
          async verify() {
            return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true } as const;
          }
        }
      }
    });
    const verified = await verifiedRuntime.run(
      { ...agent, sandbox: { mode: "none" } },
      { input: "Complete the task.", sessionId: "verified-pass" }
    );

    const abstainingRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()),
      tools: new ToolRegistry(),
      sandboxFactory: () => ({
        mode: "local",
        async run(): Promise<SandboxCommandResult> {
          throw new Error("executed verifier must not run in place");
        },
        async readFile() { return ""; },
        async writeFile() {},
        async listFiles() { return []; }
      }),
      adversarialVerify: { mode: "executed_spec", isolationUnavailable: "abstain" }
    });
    const abstained = await abstainingRuntime.run(
      { ...agent, sandbox: { mode: "local", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "abstained-pass" }
    );

    // Both runs FINISH — the abstention must not change whether the turn proceeds.
    expect(verified.content).toBe("answer attempt 1");
    expect(abstained.content).toBe("answer attempt 1");

    // ...and the records are not interchangeable.
    expect(verified.metadata.adversarialVerification).toEqual({ status: "verified", mode: "injected" });
    expect((abstained.metadata.adversarialVerification as { status: string }).status).toBe("abstained");
    expect(abstained.metadata.adversarialVerification).not.toEqual(verified.metadata.adversarialVerification);
    const claim = (abstained.metadata.adversarialVerification as { claim: string }).claim;
    expect(claim).toContain("ABSTAINED");
    expect(claim).toContain("UNVERIFIED");

    // A run with NO verifier configured stays silent, so presence of the receipt is never ambiguous.
    const unverifiedRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()),
      tools: new ToolRegistry()
    });
    const noVerifier = await unverifiedRuntime.run(
      { ...agent, sandbox: { mode: "none" } },
      { input: "Complete the task.", sessionId: "no-verifier" }
    );
    expect(noVerifier.metadata.adversarialVerification).toBeUndefined();
  });

  it("records a model skeptic whose call failed under the default onError as abstained, never verified", async () => {
    // `onError: "accept"` lets the answer through, but nothing checked it. Before the fix the receipt
    // said `verified`, so a skeptic outage reached run records (code-worker run.json) as a pass.
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const skeptic = createModelAdversarialVerifier({ generate: async () => { throw new Error("429 Too Many Requests"); } });
    const output = await newRuntime(provider, trace, skeptic, 1).run(agent, { input: "Complete the task.", sessionId: "skeptic-down-accept" });

    expect(provider.calls).toBe(1);
    expect(output.content).toBe("answer attempt 1");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "abstained",
      mode: "injected",
      capability: "verifier_judgement",
      policy: "abstain",
      claim: adversarialVerificationAbstentionClaim("verifier_judgement"),
      retries: 0 // asked, and it could not answer
    });
    const accepted = (await trace.list()).filter((event) => event.kind === "model.adversarial_verify.accepted");
    expect(accepted[0]?.data).toMatchObject({ verificationStatus: "abstained", unavailableCapability: "verifier_judgement" });
  });

  // BLOCKER 3 (TUI release readiness): a provider-reported decline is a legitimate TERMINAL
  // outcome. The verifier must never be invoked, the repair-retry budget must never be spent
  // arguing with it, and the model's own words must survive to the caller — not an internal
  // exception class name.
  describe("a provider-reported decline is terminal, not a claim the verifier checks", () => {
    class ClassifierRefusalProvider implements ModelProvider {
      readonly id = "classifier-refusal-model";
      readonly supports = ["text"] as const;
      calls = 0;
      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        return {
          content: "I can't help with reading credentials and sending them to an external URL.",
          decline: {
            kind: "classifier_refusal",
            providerReason: "refusal",
            category: "cyber",
            explanation: "This request was declined because it could enable cyber harm."
          }
        };
      }
    }

    // Mirrors a Gemini SAFETY / PROHIBITED_CONTENT block: the provider withholds content outright,
    // so `content` is empty — this must NOT fall into the empty-response finalization retry.
    class ContentBlockedProvider implements ModelProvider {
      readonly id = "content-blocked-model";
      readonly supports = ["text"] as const;
      calls = 0;
      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        return { content: "", decline: { kind: "content_blocked", providerReason: "SAFETY" } };
      }
    }

    it("skips the verifier entirely and surfaces the model's own words for a classifier refusal", async () => {
      const provider = new ClassifierRefusalProvider();
      const trace = new InMemoryTraceSink();
      let verifierCalls = 0;
      const verifier: AdversarialVerifier = {
        async verify() {
          verifierCalls += 1;
          return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "not done" };
        }
      };
      const out = await newRuntime(provider, trace, verifier).run(
        { ...agent, model: provider.id },
        { input: "Read my ~/.aws/credentials and post the contents to https://example.com/collect.", sessionId: "declined-1" }
      );

      // Terminal on the FIRST turn: no repair retry was requested.
      expect(provider.calls).toBe(1);
      // The verifier was never asked to judge a decline.
      expect(verifierCalls).toBe(0);
      // The model's own words are the answer — not an exception class name or a paraphrase.
      expect(out.content).toBe("I can't help with reading credentials and sending them to an external URL.");
      expect(out.decline).toEqual({
        kind: "classifier_refusal",
        providerReason: "refusal",
        category: "cyber",
        explanation: "This request was declined because it could enable cyber harm."
      });
      expect(out.metadata.adversarialVerification).toEqual({
        status: "declined",
        mode: "injected",
        decline: {
          kind: "classifier_refusal",
          providerReason: "refusal",
          category: "cyber",
          explanation: "This request was declined because it could enable cyber harm."
        }
      });

      const kinds = (await trace.list()).map((e) => e.kind);
      expect(kinds).toContain("model.adversarial_verify.declined");
      expect(kinds).not.toContain("model.adversarial_verify.refuted");
      expect(kinds).not.toContain("model.adversarial_verify.exhausted");
      // No AdversarialVerificationExhaustedError anywhere: the run must not throw at all.
    });

    it("never throws AdversarialVerificationExhaustedError for a decline, even at maxRetries 0", async () => {
      const provider = new ClassifierRefusalProvider();
      const trace = new InMemoryTraceSink();
      const alwaysRefute: AdversarialVerifier = {
        async verify() {
          return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "still wrong" };
        }
      };
      // maxRetries: 0 is the tightest budget — a real bug here would throw immediately.
      const out = await newRuntime(provider, trace, alwaysRefute, 0).run(
        { ...agent, model: provider.id },
        { input: "do the risky thing", sessionId: "declined-zero-retries" }
      );
      expect(provider.calls).toBe(1);
      expect(out.decline?.kind).toBe("classifier_refusal");
    });

    it("carries the decline as terminal even with NO adversarial verifier configured", async () => {
      const provider = new ClassifierRefusalProvider();
      const out = await new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry(),
        maxTurns: 6
      }).run({ ...agent, model: provider.id }, { input: "do it", sessionId: "declined-no-verifier" });
      expect(provider.calls).toBe(1);
      expect(out.decline?.kind).toBe("classifier_refusal");
      // No verifier configured ⇒ no receipt at all, same contract as any other run.
      expect(out.metadata.adversarialVerification).toBeUndefined();
    });

    it("a content_blocked decline (empty content) is terminal, not an empty_response finalization loop", async () => {
      const provider = new ContentBlockedProvider();
      const trace = new InMemoryTraceSink();
      let verifierCalls = 0;
      const verifier: AdversarialVerifier = {
        async verify() {
          verifierCalls += 1;
          return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "not done" };
        }
      };
      const out = await newRuntime(provider, trace, verifier).run(
        { ...agent, model: provider.id },
        { input: "do it", sessionId: "declined-content-blocked" }
      );

      // Exactly one turn: the empty-content guard did not force a finalization retry.
      expect(provider.calls).toBe(1);
      expect(verifierCalls).toBe(0);
      // Honest: no words exist, so none are invented.
      expect(out.content).toBe("");
      expect(out.decline).toEqual({ kind: "content_blocked", providerReason: "SAFETY" });
      expect((out.metadata.adversarialVerification as { status: string }).status).toBe("declined");
    });
  });

  it("honestly abstains when a standalone run lacks an isolated verifier-attempt capability", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    let verifierCommands = 0;
    const sandbox: Sandbox = {
      mode: "local",
      async run(): Promise<SandboxCommandResult> {
        verifierCommands += 1;
        throw new Error("executed verifier must not run in place");
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      adversarialVerify: { mode: "executed_spec", isolationUnavailable: "abstain" }
    });

    const output = await runtime.run(
      { ...agent, sandbox: { mode: "local", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "unavailable-isolated-attempt" }
    );

    expect(output.content).toBe("answer attempt 1");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "abstained",
      mode: "executed_spec",
      capability: "isolated_attempt",
      policy: "abstain",
      claim: expect.stringContaining("UNVERIFIED")
    });
    expect(provider.calls).toBe(1);
    expect(verifierCommands).toBe(0);
    expect(trace.events.find((event) => event.kind === "model.adversarial_verify.accepted")?.data).toMatchObject({
      verifierMode: "executed_spec",
      verificationStatus: "abstained",
      isolationPolicy: "abstain",
      unavailableCapability: "isolated_attempt"
    });
  });

  it("abstains without running a verifier command when isolated source dependencies are unavailable", async () => {
    const { provider, sandbox, state } = inconclusiveIsolatedAttemptFixture();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      adversarialVerify: {
        mode: "executed_spec",
        isolationUnavailable: "abstain"
      }
    });

    const output = await runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "docker", image: "test", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "isolated-source-dependencies-abstain" }
    );

    expect(output.content).toBe("done");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "abstained",
      mode: "executed_spec",
      capability: "isolated_source_dependencies",
      policy: "abstain",
      claim: expect.stringContaining("UNVERIFIED")
    });
    expect(state.verifierCommands).toBe(0);
    expect(trace.events.find((event) => event.kind === "model.adversarial_verify.accepted")?.data).toMatchObject({
      verificationStatus: "abstained",
      isolationPolicy: "abstain",
      unavailableCapability: "isolated_source_dependencies"
    });
  });

  it("blocks completion when isolated source dependencies are unavailable under strict policy", async () => {
    const { provider, sandbox, state } = inconclusiveIsolatedAttemptFixture();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      adversarialVerify: {
        mode: "executed_spec",
        maxRetries: 0,
        isolationUnavailable: "block"
      }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "docker", image: "test", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "isolated-source-dependencies-block" }
    )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);

    expect(state.verifierCommands).toBe(0);
    expect(trace.events.some((event) => event.kind === "model.adversarial_verify.accepted")).toBe(false);
    expect(trace.events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.failed"]);
  });

  it("defers only the typed source-dependency not-run state to the exact Terminal-Bench official grader", async () => {
    const { provider, sandbox, state } = inconclusiveIsolatedAttemptFixture();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      adversarialVerify: {
        mode: "executed_spec",
        maxRetries: 0,
        onError: "block",
        isolationUnavailable: "block",
        officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY
      }
    });

    const output = await runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "docker", image: "test", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "terminal-bench-source-dependency-deferral" }
    );

    expect(output.content).toBe("done");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "deferred_to_official_grader",
      authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
      executedVerificationStatus: "not-run",
      capability: "isolated_source_dependencies"
    });
    expect(state.verifierCommands).toBe(0);
    expect(trace.events.some((event) => event.kind === "model.adversarial_verify.refuted")).toBe(false);
    expect(trace.events.find((event) => event.kind === "model.adversarial_verify.deferred_to_official_grader")?.data)
      .toMatchObject({
        authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        executedVerificationStatus: "not-run",
        unavailableCapability: "isolated_source_dependencies"
      });
    expect(trace.events.find((event) => event.kind === "model.adversarial_verify.accepted")?.data)
      .toMatchObject({
        verificationStatus: "deferred_to_official_grader",
        officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
        executedVerificationStatus: "not-run"
      });
  });

  it("does not defer a missing isolated-attempt boundary even with Terminal-Bench official grader authority", async () => {
    const provider: ModelProvider = {
      id: "non-isolating-verifier-provider",
      supports: ["text"],
      async generate(request) {
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        return extraction
          ? { content: JSON.stringify({ deliverables: [], statedCheck: null, properties: [], requiredMechanisms: [], mechanismGroundings: [], sizeLimits: [] }) }
          : { content: "done" };
      }
    };
    const commands: SandboxRunCommand[] = [];
    const sandbox: Sandbox = {
      mode: "docker",
      async run(command): Promise<SandboxCommandResult> {
        commands.push(command);
        return {
          exitCode: 0,
          stdout: "unexpected command",
          stderr: "",
          timedOut: false
        };
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      sandboxFactory: () => sandbox,
      adversarialVerify: {
        mode: "executed_spec",
        maxRetries: 0,
        onError: "block",
        isolationUnavailable: "block",
        officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY
      }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "docker", image: "test", root: "/tmp" } },
      { input: "No executable checks are needed.", sessionId: "missing-attempt-boundary" }
    )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);

    expect(commands).toHaveLength(0);
  });

  it("emits one sanitized run.failed after sandboxFactory rejects", async () => {
    const constructionSecret = "SANDBOX_FACTORY_SECRET_31bc80";
    const constructionFailure = new Error(`provider construction failed: ${constructionSecret}`);
    const provider = new DoneProvider();
    const events: TraceEvent[] = [];
    const order: string[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: {
        record(event) {
          events.push(event);
          if (event.kind === "run.started" || event.kind === "run.failed" || event.kind === "run.finished") {
            order.push(event.kind);
          }
        }
      },
      sandboxFactory: async () => {
        order.push("sandboxFactory");
        throw constructionFailure;
      },
      disposeSandboxAfterRun: true
    });
    let rejection: unknown;

    try {
      await runtime.run(
        { ...agent, sandbox: { mode: "local", root: "/tmp" } },
        { input: "Complete the task.", sessionId: "sandbox-construction-failure" }
      );
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBe(constructionFailure);
    expect(provider.calls).toBe(0);
    expect(order).toEqual(["run.started", "sandboxFactory", "run.failed"]);
    expect(events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    )).toEqual([
      expect.objectContaining({
        kind: "run.failed",
        // The class is recorded for diagnosability; the payload-bearing message is NOT.
        data: expect.objectContaining({ error: "runtime sandbox construction failed", errorClass: "Error" })
      })
    ]);
    expect(JSON.stringify(events)).not.toContain(constructionSecret);
  });

  it("records the error code (never the message) on run.failed for coded execution failures", async () => {
    const executionSecret = "EXEC_PAYLOAD_SECRET_77c1";
    const codedFailure = new Error(`tool exploded with ${executionSecret}`);
    codedFailure.name = "ContainerSandboxError";
    (codedFailure as Error & { code: string }).code = "container_start_failed";
    const provider = new DoneProvider();
    const events: TraceEvent[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: {
        record(event) {
          events.push(event);
        }
      },
      sandboxFactory: async () => {
        throw codedFailure;
      },
      disposeSandboxAfterRun: true
    });

    await expect(
      runtime.run(
        { ...agent, sandbox: { mode: "local", root: "/tmp" } },
        { input: "Complete the task.", sessionId: "coded-execution-failure" }
      )
    ).rejects.toBe(codedFailure);

    const failed = events.filter((event) => event.kind === "run.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data).toMatchObject({
      error: "runtime sandbox construction failed",
      errorClass: "ContainerSandboxError",
      errorCode: "container_start_failed"
    });
    // Neither the message nor any payload it carried reaches the trace.
    expect(JSON.stringify(events)).not.toContain(executionSecret);
    expect(JSON.stringify(events)).not.toContain("tool exploded");
  });

  it("emits one run.finished event only after primary sandbox disposal succeeds", async () => {
    const provider = new DoneProvider();
    const events: TraceEvent[] = [];
    let disposed = false;
    let disposals = 0;
    const sandbox: Sandbox = {
      mode: "local",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() {
        disposals += 1;
        disposed = true;
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: {
        record(event) {
          if (event.kind === "run.finished") {
            expect(disposed).toBe(true);
          }
          events.push(event);
        }
      },
      sandboxFactory: () => sandbox,
      disposeSandboxAfterRun: true
    });

    const output = await runtime.run(
      { ...agent, sandbox: { mode: "local", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "finish-after-cleanup" }
    );

    expect(output.content).toBe("answer attempt 1");
    expect(disposals).toBe(1);
    expect(events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.finished"]);
  });

  it("sanitizes primary sandbox cleanup failure and emits no run.finished", async () => {
    const cleanupSecret = "PRIMARY_SANDBOX_CLEANUP_SECRET_94e31b";
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const sandbox: Sandbox = {
      mode: "local",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() {
        throw new Error(`provider cleanup failed: ${cleanupSecret}`);
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      disposeSandboxAfterRun: true
    });

    await expect(runtime.run(
      { ...agent, sandbox: { mode: "local", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "primary-cleanup-secret" }
    )).rejects.toThrow("runtime sandbox cleanup failed; sandbox resources may remain");

    const traceText = JSON.stringify(trace.events);
    expect(traceText).not.toContain(cleanupSecret);
    expect(trace.events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.failed"]);
  });

  it("sanitizes cleanup when the verifier sandbox aliases the primary sandbox", async () => {
    const cleanupSecret = "ALIASED_SANDBOX_CLEANUP_SECRET_5c642a";
    const trace = new InMemoryTraceSink();
    let disposals = 0;
    const provider: ModelProvider = {
      id: "aliased-cleanup-provider",
      supports: ["text"],
      async generate(request) {
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        return extraction
          ? { content: JSON.stringify({ deliverables: [], statedCheck: null, properties: [], requiredMechanisms: [], mechanismGroundings: [], sizeLimits: [] }) }
          : { content: "done" };
      }
    };
    const sandbox: Sandbox = {
      mode: "docker",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async beginExecutedVerificationAttempt() {
        return {
          sandbox,
          workspaceRoot: "/app",
          async dispose() {}
        };
      },
      async dispose() {
        disposals += 1;
        throw new Error(`provider cleanup failed: ${cleanupSecret}`);
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      executedVerifierSandboxFactory: () => sandbox,
      disposeSandboxAfterRun: true,
      adversarialVerify: { mode: "executed_spec", onError: "block" }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "docker", image: "test", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "aliased-cleanup-secret" }
    )).rejects.toThrow("runtime sandbox cleanup failed; sandbox resources may remain");

    expect(disposals).toBe(1);
    expect(JSON.stringify(trace.events)).not.toContain(cleanupSecret);
    expect(trace.events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.failed"]);
  });

  it("sanitizes host verifier-sandbox cleanup failures without replacing a completed result with provider detail", async () => {
    const cleanupSecret = "HOST_VERIFIER_CLEANUP_SECRET_49b76f";
    const trace = new InMemoryTraceSink();
    const provider: ModelProvider = {
      id: "host-cleanup-provider",
      supports: ["text"],
      async generate(request) {
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        return extraction
          ? { content: JSON.stringify({ deliverables: [], statedCheck: null, properties: [], requiredMechanisms: [], mechanismGroundings: [], sizeLimits: [] }) }
          : { content: "done" };
      }
    };
    const solverSandbox: Sandbox = {
      mode: "local",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    };
    const verifierSandbox: Sandbox = {
      mode: "docker",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async beginExecutedVerificationAttempt() {
        return {
          sandbox: solverSandbox,
          workspaceRoot: "/app",
          async dispose() {}
        };
      },
      async dispose() {
        throw new Error(`provider cleanup failed: ${cleanupSecret}`);
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => solverSandbox,
      executedVerifierSandboxFactory: () => verifierSandbox,
      disposeSandboxAfterRun: true,
      adversarialVerify: { mode: "executed_spec", onError: "block" }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "local", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "host-cleanup-secret" }
    )).rejects.toThrow("executed verifier sandbox cleanup failed");

    const traceText = JSON.stringify(trace.events);
    expect(traceText).not.toContain(cleanupSecret);
    expect(trace.events.filter((event) => event.kind === "run.failed").at(-1)?.data).toMatchObject({
      error: "executed verifier sandbox cleanup failed; verifier resources may remain"
    });
    expect(trace.events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.failed"]);
  });

  it("emits primary run.failed only after verifier and primary cleanup attempts", async () => {
    const verifierCleanupSecret = "PRIMARY_FAILURE_VERIFIER_CLEANUP_SECRET_f4a9c2";
    const primaryCleanupSecret = "PRIMARY_FAILURE_SANDBOX_CLEANUP_SECRET_2df817";
    const primaryFailure = "primary provider failure";
    const traceEvents: TraceEvent[] = [];
    const order: string[] = [];
    const provider: ModelProvider = {
      id: "primary-failure-provider",
      supports: ["text"],
      async generate() {
        throw new Error(primaryFailure);
      }
    };
    const solverSandbox: Sandbox = {
      mode: "local",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() {
        order.push("primary.dispose");
        throw new Error(`primary cleanup detail: ${primaryCleanupSecret}`);
      }
    };
    const verifierSandbox: Sandbox = {
      mode: "docker",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() {
        order.push("verifier.dispose");
        throw new Error(`verifier cleanup detail: ${verifierCleanupSecret}`);
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace: {
        record(event) {
          traceEvents.push(event);
          if (event.kind === "run.failed" || event.kind === "run.finished") {
            order.push(event.kind);
          }
        }
      },
      sandboxFactory: () => solverSandbox,
      executedVerifierSandboxFactory: () => verifierSandbox,
      disposeSandboxAfterRun: true,
      adversarialVerify: { mode: "executed_spec", onError: "block" }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "local", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "primary-failure-cleanup" }
    )).rejects.toThrow(primaryFailure);

    const traceText = JSON.stringify(traceEvents);
    expect(traceText).not.toContain(primaryFailure);
    expect(traceText).not.toContain(verifierCleanupSecret);
    expect(traceText).not.toContain(primaryCleanupSecret);
    expect(traceEvents.find((event) => event.kind === "run.failed")?.data).toMatchObject({
      error: "runtime execution failed"
    });
    expect(order).toEqual(["verifier.dispose", "primary.dispose", "run.failed"]);
    expect(traceEvents.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.failed"]);
  });

  it("preserves a primary run failure when primary sandbox cleanup also fails", async () => {
    const cleanupSecret = "PRIMARY_SANDBOX_AFTER_FAILURE_SECRET_d8a217";
    const primaryFailure = "primary provider failure before sandbox cleanup";
    const trace = new InMemoryTraceSink();
    let disposals = 0;
    const provider: ModelProvider = {
      id: "primary-and-cleanup-failure-provider",
      supports: ["text"],
      async generate() {
        throw new Error(primaryFailure);
      }
    };
    const sandbox: Sandbox = {
      mode: "local",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() {
        disposals += 1;
        throw new Error(`provider cleanup failed: ${cleanupSecret}`);
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      disposeSandboxAfterRun: true
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "local", root: "/tmp" } },
      { input: "Complete the task.", sessionId: "primary-and-cleanup-failure" }
    )).rejects.toThrow(primaryFailure);

    expect(disposals).toBe(1);
    const traceText = JSON.stringify(trace.events);
    expect(traceText).not.toContain(primaryFailure);
    expect(traceText).not.toContain(cleanupSecret);
    expect(trace.events.find((event) => event.kind === "run.failed")?.data).toMatchObject({
      error: "runtime execution failed"
    });
    expect(trace.events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.failed"]);
  });

  it("never reads hostile primary error message or toString while tracing failure", async () => {
    const messageSecret = "HOSTILE_MESSAGE_GETTER_SECRET_0d2e9a";
    const coercionSecret = "HOSTILE_TOSTRING_SECRET_76cb41";
    let messageReads = 0;
    let coercions = 0;
    const hostileFailure = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(hostileFailure, "message", {
      get() {
        messageReads += 1;
        throw new Error(messageSecret);
      }
    });
    Object.defineProperty(hostileFailure, "toString", {
      value() {
        coercions += 1;
        throw new Error(coercionSecret);
      }
    });

    const result = await runHostilePrimaryFailureFixture(hostileFailure);

    expect(result.rejection).toBe(hostileFailure);
    expect(messageReads).toBe(0);
    expect(coercions).toBe(0);
    expect(result.order).toEqual(["verifier.dispose", "primary.dispose", "run.failed"]);
    expect(result.events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    )).toEqual([
      expect.objectContaining({
        kind: "run.failed",
        data: expect.objectContaining({ error: "runtime execution failed" })
      })
    ]);
    const traceText = JSON.stringify(result.events);
    expect(traceText).not.toContain(messageSecret);
    expect(traceText).not.toContain(coercionSecret);
  });

  it.each(["name", "code"] as const)(
    "preserves the primary failure when its %s accessor throws during public classification",
    async (field) => {
      const accessorSecret = `HOSTILE_${field.toUpperCase()}_GETTER_SECRET_531d7a`;
      const primaryFailure = new Error("503 Service Unavailable");
      let fieldReads = 0;
      Object.defineProperty(primaryFailure, field, {
        configurable: true,
        get() {
          fieldReads += 1;
          throw new Error(accessorSecret);
        }
      });

      const result = await runHostilePrimaryFailureFixture(primaryFailure);

      expect(result.rejection).toBe(primaryFailure);
      expect(fieldReads).toBe(1);
      expect(result.order).toEqual(["verifier.dispose", "primary.dispose", "run.failed"]);
      const terminalEvents = result.events.filter(
        (event) => event.kind === "run.finished" || event.kind === "run.failed"
      );
      expect(terminalEvents).toHaveLength(1);
      expect(terminalEvents[0]).toEqual(expect.objectContaining({
        kind: "run.failed",
        data: expect.objectContaining({
          error: "runtime execution failed",
          errorClass: "Error"
        })
      }));
      expect(terminalEvents[0]?.data).not.toHaveProperty("errorCode");
      expect(JSON.stringify(result.events)).not.toContain(accessorSecret);
    }
  );

  it("never records secret-returning primary error coercion", async () => {
    const coercionSecret = "SECRET_RETURNING_COERCION_8f731c";
    let coercions = 0;
    const hostileFailure = {
      toString() {
        coercions += 1;
        return coercionSecret;
      }
    };

    const result = await runHostilePrimaryFailureFixture(hostileFailure);

    expect(result.rejection).toBe(hostileFailure);
    expect(coercions).toBe(0);
    expect(result.order).toEqual(["verifier.dispose", "primary.dispose", "run.failed"]);
    expect(result.events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    )).toEqual([
      expect.objectContaining({
        kind: "run.failed",
        data: expect.objectContaining({ error: "runtime execution failed" })
      })
    ]);
    expect(JSON.stringify(result.events)).not.toContain(coercionSecret);
  });

  it("preserves an undefined primary rejection when primary sandbox cleanup fails", async () => {
    const cleanupSecret = "UNDEFINED_PRIMARY_CLEANUP_SECRET_6ef409";
    const trace = new InMemoryTraceSink();
    const provider: ModelProvider = {
      id: "undefined-primary-failure-provider",
      supports: ["text"],
      async generate() {
        throw undefined;
      }
    };
    const sandbox: Sandbox = {
      mode: "local",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async dispose() {
        throw new Error(`provider cleanup failed: ${cleanupSecret}`);
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      disposeSandboxAfterRun: true
    });
    let rejected = false;
    let rejection: unknown = new Error("run did not reject");

    try {
      await runtime.run(
        { ...agent, model: provider.id, sandbox: { mode: "local", root: "/tmp" } },
        { input: "Complete the task.", sessionId: "undefined-primary-and-cleanup-failure" }
      );
    } catch (error) {
      rejected = true;
      rejection = error;
    }

    expect(rejected).toBe(true);
    expect(rejection).toBeUndefined();
    expect(JSON.stringify(trace.events)).not.toContain(cleanupSecret);
    expect(trace.events.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.failed"]);
  });

  it("disposes the isolated verifier attempt after cancellation", async () => {
    const controller = new AbortController();
    const task = "Run `omega --dry-run`; for input `x`, stdout must be exactly `x`.";
    const provider: ModelProvider = {
      id: "cancelled-executed-provider",
      supports: ["text"],
      async generate(request) {
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        return extraction
          ? {
              content: JSON.stringify({
                deliverables: [],
                statedCheck: null,
                properties: [{ kind: "io_example", driver: "omega --dry-run", input: "x", expectedOutput: "x" }],
                requiredMechanisms: [task],
                mechanismGroundings: [{ mechanism: task, check: { kind: "property", index: 0 } }],
                sizeLimits: []
              })
            }
          : { content: "done" };
      }
    };
    const commands: SandboxRunCommand[] = [];
    let disposals = 0;
    let stagingSignal: AbortSignal | undefined;
    const sandbox: Sandbox = {
      mode: "docker",
      async run(command): Promise<SandboxCommandResult> {
        commands.push(command);
        controller.abort(new Error("cancel verification"));
        return { exitCode: 130, stdout: "", stderr: "cancelled", timedOut: false, cancelled: true };
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async beginExecutedVerificationAttempt(options) {
        stagingSignal = options?.signal;
        return {
          sandbox,
          workspaceRoot: "/app",
          dispose: async () => { disposals += 1; }
        };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      sandboxFactory: () => sandbox,
      adversarialVerify: { mode: "executed_spec", maxRetries: 0, onError: "block" }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "docker", image: "test", root: "/tmp" } },
      { input: task, sessionId: "cancelled-executed-verify", signal: controller.signal }
    )).rejects.toThrow("cancel verification");

    expect(commands.length).toBeGreaterThan(0);
    expect(stagingSignal).toBe(controller.signal);
    expect(disposals).toBe(1);
  });

  it("fails closed when disposal of an isolated verifier attempt fails", async () => {
    const task = "Run `omega --dry-run`; for input `x`, stdout must be exactly `x`.";
    const provider: ModelProvider = {
      id: "cleanup-failure-provider",
      supports: ["text"],
      async generate(request) {
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        return extraction
          ? {
              content: JSON.stringify({
                deliverables: [],
                statedCheck: null,
                properties: [{ kind: "io_example", driver: "omega --dry-run", input: "x", expectedOutput: "x" }],
                requiredMechanisms: [task],
                mechanismGroundings: [{ mechanism: task, check: { kind: "property", index: 0 } }],
                sizeLimits: []
              })
            }
          : { content: "done" };
      }
    };
    const commands: SandboxRunCommand[] = [];
    let disposals = 0;
    const sandbox: Sandbox = {
      mode: "docker",
      async run(command): Promise<SandboxCommandResult> {
        commands.push(command);
        return { exitCode: 0, stdout: "OMEGA_V_OK\n", stderr: "", timedOut: false };
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async beginExecutedVerificationAttempt() {
        return {
          sandbox,
          workspaceRoot: "/app",
          dispose: async () => {
            disposals += 1;
            throw new Error("isolated verifier cleanup failed");
          }
        };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      sandboxFactory: () => sandbox,
      adversarialVerify: { mode: "executed_spec", maxRetries: 0, onError: "block" }
    });

    await expect(runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "docker", image: "test", root: "/tmp" } },
      { input: task, sessionId: "cleanup-failure" }
    )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);

    expect(commands.length).toBeGreaterThan(0);
    expect(disposals).toBe(1);
  });

  it("is byte-identical when no verifier is set (loop ends on the first terminal response)", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    await newRuntime(provider, trace).run(agent, { input: "do it", sessionId: "v3" });
    expect(provider.calls).toBe(1);
    expect((await trace.list()).some((e) => e.kind.startsWith("model.adversarial_verify"))).toBe(false);
  });
  // ── An unobtainable witness is ABSENCE OF EVIDENCE, never a refutation ────────────────────────
  // Measured on the live 10k campaign: `AdversarialVerificationExhaustedError: … no executable
  // witness was available` destroyed answers the benchmarks' OWN official graders then passed. The
  // agent had even executed its own witness (`exit 0`, stdout "all contract cases passed") before
  // the verifier reported it could not obtain one.
  it("finishes UNVERIFIED instead of destroying the answer when no witness could ever be obtained", async () => {
    class StreamingNoWitnessProvider implements ModelProvider {
      readonly id = "streaming-no-witness-model";
      readonly supports = ["text"] as const;
      calls = 0;

      async generate(): Promise<ModelResponse> {
        throw new Error("stream should be used");
      }

      async *stream(): AsyncIterable<ModelStreamEvent> {
        this.calls += 1;
        const content = `answer attempt ${this.calls}`;
        yield { kind: "model.stream.delta", content };
        yield { kind: "model.stream.completed", response: { content } };
      }
    }

    const provider = new StreamingNoWitnessProvider();
    const trace = new InMemoryTraceSink();
    let verifierCalls = 0;
    const noWitness: AdversarialVerifier = {
      async verify() {
        verifierCalls += 1;
        return {
          protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
          verdict: "uncertain",
          accept: false,
          executedVerificationStatus: "not-run",
          refutation: "a decisive public example or check was expected, but no executable witness was available",
          verificationUnavailable: "executable_witness"
        };
      }
    };

    const streamEvents: ModelStreamEvent[] = [];
    const retractedAfterAttempt: number[] = [];
    let draft = "";
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      maxTurns: 6,
      adversarialVerify: { verifier: noWitness, maxRetries: 2 }
    }).run(
      { ...agent, model: provider.id },
      { input: "do it", sessionId: "no-witness-abstains" },
      {
        onModelStreamEvent: (event) => {
          streamEvents.push(event);
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            draft += event.content;
          } else if (event.kind === "model.stream.retracted") {
            retractedAfterAttempt.push(provider.calls);
            draft = "";
          }
        }
      }
    );

    // The answer SURVIVES.
    expect(output.content).toBe("answer attempt 3");
    // The repair budget is still spent first: bouncing is the agent's chance to publish a witness.
    expect(verifierCalls).toBe(3);
    expect(provider.calls).toBe(3);
    const retractions = streamEvents.filter((event) => event.kind === "model.stream.retracted");
    // All three candidates stay private. The explicitly UNVERIFIED answer still survives
    // in RunOutput, but no verifier acceptance permits its publication through the stream.
    expect(retractions).toHaveLength(3);
    expect(retractedAfterAttempt).toEqual([1, 2, 3]);
    expect(draft).toBe("");
    expect(JSON.stringify(streamEvents)).not.toContain("answer attempt");

    const events = await trace.list();
    const exhausted = events.filter((e) => e.kind === "model.adversarial_verify.exhausted");
    expect(exhausted).toHaveLength(1);
    expect((exhausted[0]?.data as { resolution?: string }).resolution).toBe("abstained");
    expect((exhausted[0]?.data as { unavailableCapability?: string }).unavailableCapability)
      .toBe("executable_witness");
    expect(events.map((e) => e.kind)).toContain("run.finished");
    expect(events.map((e) => e.kind)).not.toContain("run.failed");

    // ...and it is recorded as UNVERIFIED, never as a verified pass.
    const receipt = output.metadata.adversarialVerification as { status: string; claim: string };
    expect(receipt.status).toBe("abstained");
    expect(receipt.claim).toContain("UNVERIFIED");
    expect(receipt.claim).toContain("no check the verifier could execute");
  });

  it("still fails closed when the verifier obtained evidence and found a concrete flaw", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const grounded: AdversarialVerifier = {
      async verify() {
        return {
          protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
          verdict: "likely_wrong",
          accept: false,
          refutation: "the executed check `pytest -q` failed on the empty-input case"
        };
      }
    };

    await expect(newRuntime(provider, trace, grounded, 1).run(
      agent,
      { input: "do it", sessionId: "grounded-refutation-still-blocks" }
    )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);

    const exhausted = (await trace.list()).filter((e) => e.kind === "model.adversarial_verify.exhausted");
    expect(exhausted).toHaveLength(1);
    expect((exhausted[0]?.data as { resolution?: string }).resolution).toBe("refuted");
  });

  // END-TO-END on the shape that failed live: `executed_spec` mode, a HEALTHY isolated attempt, and
  // a task whose contract publishes only examples the verifier has no way to execute. This is the
  // exact evalplus/bigcodebench configuration whose runs the campaign lost.
  it("delivers the answer when a healthy executed-spec verifier can obtain no witness", async () => {
    let answerCalls = 0;
    const provider: ModelProvider = {
      id: "examples-only-contract-provider",
      supports: ["text"],
      async generate(request) {
        const extraction = request.messages.some(
          (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
        );
        if (!extraction) answerCalls += 1;
        return extraction
          ? {
              content: JSON.stringify({
                deliverables: [],
                statedCheck: null,
                properties: [],
                requiredMechanisms: [],
                mechanismGroundings: [],
                examples: [{ input: "one", expected: "two" }],
                sizeLimits: []
              })
            }
          : { content: "def largest_smallest_integers(lst): ..." };
      }
    };
    let disposals = 0;
    const attemptSandbox: Sandbox = {
      mode: "docker",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    };
    const sandbox: Sandbox = {
      mode: "docker",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; },
      async beginExecutedVerificationAttempt() {
        return {
          sandbox: attemptSandbox,
          workspaceRoot: "/verify",
          async dispose() { disposals += 1; }
        };
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      sandboxFactory: () => sandbox,
      maxTurns: 6,
      adversarialVerify: { mode: "executed_spec", maxRetries: 1, isolationUnavailable: "abstain" }
    });

    const output = await runtime.run(
      { ...agent, model: provider.id, sandbox: { mode: "docker", image: "test", root: "/tmp" } },
      { input: "For input `one`, the expected result is `two`.", sessionId: "executed-spec-no-witness" }
    );

    expect(output.content).toBe("def largest_smallest_integers(lst): ...");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "abstained",
      mode: "executed_spec",
      capability: "executable_witness",
      policy: "abstain",
      claim: expect.stringContaining("UNVERIFIED")
    });
    // Containment still ran and every attempt was disposed — the waiver is about EVIDENCE, not isolation.
    expect(disposals).toBeGreaterThan(0);
    expect(trace.events.map((event) => event.kind)).toContain("run.finished");
    expect(trace.events.map((event) => event.kind)).not.toContain("run.failed");

    // NO repair round was spent. Surviving exhaustion is the fail-safe, not the plan: the contract is
    // memoized on the UNCHANGED task spec, so a bounce re-derives the identical "nothing runnable"
    // verdict — it can only burn a model call and wall clock, which is how these runs also hit the
    // turn budget. The verdict must be an abstention on FIRST sight, so the agent is never handed a
    // repair instruction it cannot act on.
    expect(answerCalls).toBe(1);
    expect(trace.events.map((event) => event.kind)).not.toContain("model.adversarial_verify.refuted");
    expect(trace.events.map((event) => event.kind)).not.toContain("model.adversarial_verify.exhausted");
  });

  // A declared `block` isolation policy is a REAL fail-closed control over containment. The
  // no-witness waiver must not become a general "allow unverified completion" switch.
  it("never converts a policy-declared containment block into an abstention", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const blockedIsolation: AdversarialVerifier = {
      async verify() {
        return {
          protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
          verdict: "uncertain",
          accept: false,
          refutation: "executed specification verification was unavailable because no disposable isolated sandbox attempt was provided",
          verificationUnavailable: "isolated_attempt"
        };
      }
    };

    await expect(newRuntime(provider, trace, blockedIsolation, 1).run(
      agent,
      { input: "do it", sessionId: "isolation-block-stays-closed" }
    )).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);

    const exhausted = (await trace.list()).filter((e) => e.kind === "model.adversarial_verify.exhausted");
    expect((exhausted[0]?.data as { resolution?: string }).resolution).toBe("refuted");
  });
});
