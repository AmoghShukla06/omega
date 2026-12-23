import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import {
  AdversarialVerificationExhaustedError,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  adversarialVerificationAbstentionClaim,
  adversarialVerificationRefutedClaim,
  createModelAdversarialVerifier,
  type AdversarialVerifier,
  type AdversarialVerifyInput
} from "./adversarial-verify.js";
import { ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER } from "./adversarial-verify-judgement.js";
import { WorkspaceTransactionManager } from "./workspace-transactions.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./index.js";

// The interactive verifier posture: an exhausted refutation DELIVERS the answer with a `refuted`
// receipt instead of failing a turn whose work already happened, and a run can carry the facts a
// verifier needs to skip read-only work, or skip verification outright when nobody is watching.

class DoneProvider implements ModelProvider {
  readonly id = "done-model";
  readonly supports = ["text"] as const;
  calls = 0;
  readonly requests: ModelRequest[] = [];
  async generate(req: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    this.requests.push(req);
    return { content: `answer attempt ${this.calls}` };
  }
}

/** Answers from a script, then repeats the last: a short answer often comes back unchanged from a repair. */
class ScriptedAnswerProvider implements ModelProvider {
  readonly id = "done-model";
  readonly supports = ["text"] as const;
  calls = 0;
  constructor(private readonly answers: readonly string[]) {}
  async generate(): Promise<ModelResponse> {
    const content = this.answers[Math.min(this.calls, this.answers.length - 1)]!;
    this.calls += 1;
    return { content };
  }
}

const agent: AgentSpec = {
  id: "interactive-agent",
  name: "Interactive",
  instructions: "Solve it.",
  model: "done-model",
  tools: [],
  sandbox: { mode: "none" }
};

function alwaysRefute(reason: string, calls: { n: number }): AdversarialVerifier {
  return {
    async verify() {
      calls.n += 1;
      return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: reason };
    }
  };
}

/** Core's model skeptic, failing closed on errors; its model calls follow `replies`, then repeat the last. */
function scriptedSkeptic(replies: readonly (string | Error)[], calls: { n: number }): AdversarialVerifier {
  return createModelAdversarialVerifier({
    generate: async () => {
      const reply = replies[Math.min(calls.n, replies.length - 1)]!;
      calls.n += 1;
      if (reply instanceof Error) throw reply;
      return reply;
    },
    onError: "block"
  });
}

describe("runtime adversarial verify — interactive delivery", () => {
  it("delivers the final answer with a refuted receipt instead of failing when repairs are exhausted", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const calls = { n: 0 };
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      maxTurns: 6,
      adversarialVerify: { verifier: alwaysRefute("the new branch has no test", calls), maxRetries: 1, exhaustion: "deliver_refuted", continueOnRefutation: false }
    }).run(agent, { input: "fix the off-by-one in src/range.ts", sessionId: "deliver-refuted" });

    // One initial check plus exactly one repair — the retry cap is honoured.
    expect(calls.n).toBe(2);
    expect(provider.calls).toBe(2);
    expect(output.content).toBe("answer attempt 2");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "refuted",
      mode: "injected",
      retries: 1,
      refutation: "the new branch has no test",
      claim: "An independent check could not confirm this: the new branch has no test"
    });
    const events = await trace.list();
    const kinds = events.map((event) => event.kind);
    expect(kinds).toContain("run.finished");
    expect(kinds).not.toContain("run.failed");
    // Never described as accepted or verified.
    expect(kinds).not.toContain("model.adversarial_verify.accepted");
    const exhausted = events.filter((event) => event.kind === "model.adversarial_verify.exhausted");
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]?.data).toMatchObject({ resolution: "refuted", delivery: "delivered_refuted" });
  });

  it("delivers an answer the verifier never judged as abstained, not refuted, and keeps the repair budget", async () => {
    // Every skeptic model call fails (a provider error, a timeout, a refused spend budget). Nothing
    // was examined, so a `refuted` receipt would report an unchecked answer as checked and refuted.
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const calls = { n: 0 };
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      adversarialVerify: {
        verifier: scriptedSkeptic([new Error("429 Too Many Requests")], calls),
        maxRetries: 1,
        exhaustion: "deliver_refuted"
      }
    }).run(agent, { input: "fix the off-by-one in src/range.ts", sessionId: "verifier-unavailable" });

    // The repair budget is unchanged: one check plus one repair.
    expect(calls.n).toBe(2);
    expect(provider.calls).toBe(2);
    expect(output.content).toBe("answer attempt 2");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "abstained",
      mode: "injected",
      capability: "verifier_judgement",
      policy: "abstain",
      claim: adversarialVerificationAbstentionClaim("verifier_judgement"),
      // Marks a skeptic that was asked and could not answer, which a surface caveats; a skeptic that
      // was never consulted (the echo stub) abstains without it.
      retries: 1
    });
    const events = await trace.list();
    expect(events.map((event) => event.kind)).not.toContain("model.adversarial_verify.accepted");
    const exhausted = events.filter((event) => event.kind === "model.adversarial_verify.exhausted");
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]?.data).toMatchObject({ resolution: "abstained", unavailableCapability: "verifier_judgement" });
    expect(exhausted[0]?.data).not.toHaveProperty("delivery");

    // Under `fail_closed` (the opt-out; the default for a verifier of kind "executed") the same unjudged answer still fails the run.
    await expect(new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier: scriptedSkeptic([new Error("429 Too Many Requests")], { n: 0 }), maxRetries: 1, exhaustion: "fail_closed" }
    }).run(agent, { input: "do it", sessionId: "verifier-unavailable-closed" }))
      .rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
  });

  it("marks an answer accepted unjudged as one whose verifier was asked, and not when it was never consulted", async () => {
    const receiptOf = async (verifier: AdversarialVerifier): Promise<unknown> => (await new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier, maxRetries: 1, exhaustion: "deliver_refuted" }
    }).run(agent, { input: "fix the off-by-one in src/range.ts", sessionId: "accepted-unjudged" })).metadata.adversarialVerification;

    const failed = await receiptOf(createModelAdversarialVerifier({ generate: async () => { throw new Error("offline"); }, onError: "accept" }));
    expect(failed).toMatchObject({ status: "abstained", capability: "verifier_judgement", retries: 0 });
    const notAsked = await receiptOf({
      verify: async () => ({ protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "uncertain", accept: true, verificationUnavailable: "verifier_judgement" })
    });
    expect(notAsked).toMatchObject({ status: "abstained", capability: "verifier_judgement" });
    expect(notAsked).not.toHaveProperty("retries");
  });

  it("takes the receipt from the delivered answer's own check, not from an earlier answer's", async () => {
    const deliver = async (replies: readonly (string | Error)[], sessionId: string) =>
      await new OmegaRuntime({
        providers: new ProviderRegistry().register(new DoneProvider()),
        tools: new ToolRegistry(),
        adversarialVerify: { verifier: scriptedSkeptic(replies, { n: 0 }), maxRetries: 1, exhaustion: "deliver_refuted" }
      }).run(agent, { input: "do it", sessionId });

    // A refuted answer repaired into one the skeptic could not check: the delivered answer is unjudged.
    const unjudged = await deliver(["VERDICT: WRONG\nFLAW: the bound is off by one", new Error("timed out")], "refuted-then-unavailable");
    expect(unjudged.metadata.adversarialVerification).toMatchObject({ status: "abstained", capability: "verifier_judgement", retries: 1 });

    // The reverse is a real objection to the delivered answer, so it stays a refutation.
    const refuted = await deliver([new Error("timed out"), "VERDICT: WRONG\nFLAW: the bound is off by one"], "unavailable-then-refuted");
    expect(refuted.metadata.adversarialVerification).toMatchObject({
      status: "refuted",
      retries: 1,
      refutation: "the bound is off by one"
    });
  });

  it("keeps the refutation of an answer a repair resubmitted unchanged when its final check cannot run", async () => {
    // This exact text was judged and refuted; only the re-check failed. An abstention ("it did not
    // run") would be false about the delivered answer and would drop the flaw the skeptic found.
    const provider = new ScriptedAnswerProvider(["Answer: 42"]);
    const trace = new InMemoryTraceSink();
    const flaw = "the question asked for 6 * 8, not 6 * 7";
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      adversarialVerify: {
        verifier: scriptedSkeptic([`VERDICT: WRONG\nFLAW: ${flaw}`, new Error("429 Too Many Requests")], { n: 0 }),
        maxRetries: 1,
        exhaustion: "deliver_refuted"
      }
    }).run(agent, { input: "What is 6 * 8?", sessionId: "resubmitted-unchanged" });

    expect(provider.calls).toBe(2);
    expect(output.content).toBe("Answer: 42");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "refuted",
      mode: "injected",
      retries: 1,
      refutation: flaw,
      claim: `An independent check could not confirm this: ${flaw}`
    });
    const events = await trace.list();
    const exhausted = events.filter((event) => event.kind === "model.adversarial_verify.exhausted");
    expect(exhausted[0]?.data).toMatchObject({
      resolution: "refuted",
      delivery: "delivered_refuted",
      unavailableCapability: "verifier_judgement",
      // The flaw that was delivered, never the failed call's error: a trace reader (and a managed
      // surface, which narrates this event) must not read the delivery as refuted by an outage.
      refutation: flaw
    });
    // The failed call's own reason stays on its attempt.
    const refuted = events.filter((event) => event.kind === "model.adversarial_verify.refuted");
    expect(refuted.map((event) => event.data.refutation)).toEqual([flaw, "adversarial verifier errored (fail-closed)"]);

    // Also when another answer was refuted in between (A, B, then A again): A's own refutation.
    const returned = await new OmegaRuntime({
      providers: new ProviderRegistry().register(new ScriptedAnswerProvider(["Answer: 42", "Answer: 54", "Answer: 42"])),
      tools: new ToolRegistry(),
      adversarialVerify: {
        verifier: scriptedSkeptic([`VERDICT: WRONG\nFLAW: ${flaw}`, "VERDICT: WRONG\nFLAW: 6 * 8 is 48", new Error("timed out")], { n: 0 }),
        maxRetries: 2,
        exhaustion: "deliver_refuted"
      }
    }).run(agent, { input: "What is 6 * 8?", sessionId: "resubmitted-after-another" });
    expect(returned.content).toBe("Answer: 42");
    expect(returned.metadata.adversarialVerification).toMatchObject({ status: "refuted", retries: 2, refutation: flaw });
  });

  it("never delivers an earlier flaw for work a state-changing repair replaced, even under the same summary", async () => {
    // The skeptic refutes the first fix; the repair writes a correct one and ends with the same
    // one-line summary; the re-check's model call fails, although its prompt saw the new write. Equal
    // text is not the same answer here: no check judged the repaired file, so a `refuted` receipt
    // would show the operator a flaw the repair removed.
    const summary = "Done: fixed the off-by-one in src/range.ts.";
    const flaw = "src/range.ts still loops with i <= n, so it includes n";
    const run = async (repair: "write_file" | "read_file") => {
      const files: Record<string, string> = { "src/range.ts": "for (let i = 0; i <= n; i++)" };
      const writeFile = defineTool({
        name: "write_file",
        description: "Write a file.",
        inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
        async execute(args: { path: string; content: string }) {
          files[args.path] = args.content;
          return { ok: true };
        }
      });
      const readFile = defineTool({
        name: "read_file",
        description: "Read a file.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        annotations: { readOnly: true },
        async execute(args: { path: string }) {
          return { text: files[args.path] ?? "" };
        }
      });
      class FixingProvider implements ModelProvider {
        readonly id = "done-model";
        readonly supports = ["text"] as const;
        calls = 0;
        async generate(): Promise<ModelResponse> {
          this.calls += 1;
          if (this.calls === 1) {
            return { content: "", toolCalls: [{ id: "w1", name: "write_file", arguments: { path: "src/range.ts", content: "for (let i = 0; i <= n - 0; i++)" } }] };
          }
          if (this.calls === 3) {
            return repair === "write_file"
              ? { content: "", toolCalls: [{ id: "w2", name: "write_file", arguments: { path: "src/range.ts", content: "for (let i = 0; i < n; i++)" } }] }
              : { content: "", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "src/range.ts" } }] };
          }
          return { content: summary };
        }
      }
      const trace = new InMemoryTraceSink();
      const skepticCalls = { n: 0 };
      const output = await new OmegaRuntime({
        providers: new ProviderRegistry().register(new FixingProvider()),
        tools: new ToolRegistry().register(writeFile).register(readFile),
        trace,
        maxTurns: 10,
        adversarialVerify: {
          verifier: scriptedSkeptic([`VERDICT: WRONG\nFLAW: ${flaw}`, new Error("429 Too Many Requests")], skepticCalls),
          maxRetries: 1,
          exhaustion: "deliver_refuted"
        }
      }).run({ ...agent, tools: [writeFile.name, readFile.name] }, { input: "fix the off-by-one in src/range.ts", sessionId: `stale-${repair}` });
      const exhausted = (await trace.list()).filter((event) => event.kind === "model.adversarial_verify.exhausted");
      return { output, files, skepticCalls: skepticCalls.n, exhausted: exhausted.map((event) => event.data) };
    };

    const rewritten = await run("write_file");
    expect(rewritten.files["src/range.ts"]).toBe("for (let i = 0; i < n; i++)");
    expect(rewritten.skepticCalls).toBe(2);
    expect(rewritten.output.content).toBe(summary);
    expect(rewritten.output.metadata.adversarialVerification).toEqual({
      status: "abstained",
      mode: "injected",
      capability: "verifier_judgement",
      policy: "abstain",
      claim: adversarialVerificationAbstentionClaim("verifier_judgement"),
      retries: 1
    });
    expect(rewritten.exhausted).toHaveLength(1);
    expect(rewritten.exhausted[0]).toMatchObject({ resolution: "abstained", unavailableCapability: "verifier_judgement" });
    expect(rewritten.exhausted[0]).not.toHaveProperty("delivery");

    // A repair that only read (a tool declared read-only) changed nothing, so the flaw still stands.
    const reread = await run("read_file");
    expect(reread.files["src/range.ts"]).toBe("for (let i = 0; i <= n - 0; i++)");
    expect(reread.skepticCalls).toBe(2);
    expect(reread.output.metadata.adversarialVerification).toMatchObject({ status: "refuted", retries: 1, refutation: flaw });
    expect(reread.exhausted[0]).toMatchObject({ resolution: "refuted", delivery: "delivered_refuted", refutation: flaw });
  });

  it("rolls back a failed interactive repair to its pre-repair workspace checkpoint", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-interactive-repair-"));
    const file = path.join(workspace, "src", "range.ts");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "original");
    const transactions = new WorkspaceTransactionManager({ workspaceRoot: workspace });
    const writeFile = defineTool({
      name: "write_file",
      description: "Write a file.",
      inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
      async execute(args: { path: string; content: string }) {
        const target = path.join(workspace, args.path);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, args.content);
        return { ok: true };
      }
    });
    class RepairingProvider implements ModelProvider {
      readonly id = "done-model";
      readonly supports = ["text"] as const;
      calls = 0;
      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        if (this.calls === 1) return { content: "", toolCalls: [{ id: "w1", name: "write_file", arguments: { path: "src/range.ts", content: "first edit" } }] };
        if (this.calls === 3) return { content: "", toolCalls: [{ id: "w2", name: "write_file", arguments: { path: "src/range.ts", content: "failed repair" } }] };
        return { content: "Done, but the verifier will reject this." };
      }
    }
    const trace = new InMemoryTraceSink();
    try {
      const output = await new OmegaRuntime({
        providers: new ProviderRegistry().register(new RepairingProvider()),
        tools: new ToolRegistry().register(writeFile),
        trace,
        maxTurns: 8,
        adversarialVerify: {
          verifier: alwaysRefute("the repair is still incomplete", { n: 0 }),
          maxRetries: 1,
          exhaustion: "deliver_refuted",
          continueOnRefutation: false
        }
      }).run({ ...agent, tools: [writeFile.name] }, { input: "fix the range", sessionId: "interactive-repair-rollback" }, { workspaceTransactions: transactions });

      expect(readFileSync(file, "utf8")).toBe("first edit");
      expect(output.metadata.adversarialVerification).toMatchObject({ status: "refuted", retries: 1 });
      const exhausted = (await trace.list()).filter((event) => event.kind === "model.adversarial_verify.exhausted");
      expect(exhausted[0]?.data).toMatchObject({ resolution: "refuted", delivery: "delivered_refuted", rolledBackCheckpointId: "cp-1" });
    } finally {
      transactions.dispose();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("reads a skeptic reply with no text as no judgement, never as a refutation", async () => {
    // A reasoning model that spent its output on thinking, an empty completion, or a caller's
    // JSON.stringify of missing content: none of them is a verdict, so none may refute the answer.
    for (const reply of ["", "  \n ", "null"]) {
      const provider = new DoneProvider();
      const trace = new InMemoryTraceSink();
      const calls = { n: 0 };
      const output = await new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry(),
        trace,
        adversarialVerify: { verifier: scriptedSkeptic([reply], calls), maxRetries: 1, exhaustion: "deliver_refuted" }
      }).run(agent, { input: "fix the off-by-one in src/range.ts", sessionId: "blank-skeptic-reply" });

      const label = JSON.stringify(reply);
      // `onError: "block"` still costs the repair round, exactly as a call that threw.
      expect(calls.n, label).toBe(2);
      expect(output.content, label).toBe("answer attempt 2");
      expect(output.metadata.adversarialVerification, label).toMatchObject({
        status: "abstained",
        capability: "verifier_judgement",
        retries: 1
      });
      const events = await trace.list();
      const refuted = events.filter((event) => event.kind === "model.adversarial_verify.refuted");
      expect(refuted.map((event) => event.data.unavailableCapability ?? null), label).toEqual(["verifier_judgement", "verifier_judgement"]);
      const repair = provider.requests[1]?.messages.find((message) => message.metadata?.runtimeContinuation === "adversarial_verify");
      expect(repair?.content, label).toContain("The independent verifier could not check your solution, so it found no flaw.");
    }
  });

  it("never delivers a completion-claim refutation that the resubmitted answer no longer earns", async () => {
    // The runtime refutes a claim that an unrun command passed; the agent runs it and resubmits the
    // same text, which now passes that check. When the skeptic's call then fails, nothing judged the
    // answer as it stands: an abstention, not the stale "this exact terminal command was not run".
    const command = "/tmp/omega_probe_exact.sh";
    const claim = `OMEGA_TB_VERIFICATION ${JSON.stringify({ verificationCommand: command, verificationCommandExecuted: true })}`;
    class RunsItOnRepairProvider implements ModelProvider {
      readonly id = "done-model";
      readonly supports = ["text"] as const;
      calls = 0;
      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        return this.calls === 2
          ? { content: "Running it.", toolCalls: [{ id: "exact-1", name: "terminal.exec", arguments: { cmd: command } }] }
          : { content: claim };
      }
    }
    const terminalExec = defineTool({
      name: "terminal.exec",
      description: "Execute a terminal command.",
      inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      async execute() { return { exitCode: 0, timedOut: false, stdout: "OMEGA_PROBE_PASS" }; }
    });
    const calls = { n: 0 };
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(new RunsItOnRepairProvider()),
      tools: new ToolRegistry().register(terminalExec),
      maxTurns: 6,
      adversarialVerify: {
        verifier: scriptedSkeptic([new Error("429 Too Many Requests")], calls),
        maxRetries: 1,
        exhaustion: "deliver_refuted"
      }
    }).run({ ...agent, tools: [terminalExec.name] }, { input: "do it", sessionId: "claim-earned-on-repair" });

    // The claim check refuted the first answer without asking the skeptic; only the resubmission reached it.
    expect(calls.n).toBe(1);
    expect(output.content).toBe(claim);
    expect(output.metadata.adversarialVerification).toMatchObject({ status: "abstained", capability: "verifier_judgement", retries: 1 });
  });

  it("never tells the agent, or the trace, that a verifier which could not look found a flaw", async () => {
    const run = async (verifier: AdversarialVerifier) => {
      const provider = new DoneProvider();
      const trace = new InMemoryTraceSink();
      await new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry(),
        trace,
        adversarialVerify: { verifier, maxRetries: 1, exhaustion: "deliver_refuted", continueOnRefutation: false }
      }).run(agent, { input: "do it", sessionId: "repair-wording" });
      const repair = provider.requests[1]?.messages.find((message) => message.metadata?.runtimeContinuation === "adversarial_verify");
      const refuted = (await trace.list()).filter((event) => event.kind === "model.adversarial_verify.refuted");
      return { repair: repair?.content, unavailable: refuted.map((event) => event.data.unavailableCapability ?? null) };
    };

    // A failed skeptic call still costs its repair round, but the round says what happened: the
    // verifier could not look. "It appears WRONG" can push an agent to change a correct answer.
    const failed = await run(scriptedSkeptic([new Error("429 Too Many Requests")], { n: 0 }));
    expect(failed.repair).toBe(
      "[ADVERSARIAL-VERIFY] Do NOT finish yet. The independent verifier could not check your solution, so it found no flaw. " +
        "Its reason: adversarial verifier errored (fail-closed). Re-check your work, RUN a check that proves it, then finish."
    );
    expect(failed.unavailable).toEqual(["verifier_judgement", "verifier_judgement"]);

    // A flaw the verifier found is still put to the agent as one.
    const found = await run(alwaysRefute("the bound is off by one", { n: 0 }));
    expect(found.repair).toBe(
      "[ADVERSARIAL-VERIFY] Do NOT finish yet. An independent verifier checked your solution and it appears WRONG or INCOMPLETE: " +
        "the bound is off by one. Re-examine, fix the issue, RUN a check that proves it, then finish."
    );
    expect(found.unavailable).toEqual([null, null]);
  });

  it("keeps refuted candidates private while returning the answer with its refuted receipt", async () => {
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
    let draft = "";
    let retractions = 0;
    const events: ModelStreamEvent[] = [];
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier: alwaysRefute("unproven", { n: 0 }), maxRetries: 1, exhaustion: "deliver_refuted", continueOnRefutation: false }
    }).run({ ...agent, model: provider.id }, { input: "do it", sessionId: "deliver-refuted-stream" }, {
      onModelStreamEvent: (event) => {
        events.push(event);
        if (event.kind === "model.stream.delta" && typeof event.content === "string") draft += event.content;
        if (event.kind === "model.stream.retracted") {
          retractions += 1;
          draft = "";
        }
      }
    });

    expect(output.content).toBe("answer attempt 2");
    // Neither a repair draft nor the terminal refutation was accepted for streaming.
    expect(output.metadata.adversarialVerification).toMatchObject({ status: "refuted" });
    expect(retractions).toBe(2);
    expect(draft).toBe("");
    expect(JSON.stringify(events)).not.toContain("answer attempt");
  });

  it("verifies once and delivers immediately when the retry cap is zero", async () => {
    const provider = new DoneProvider();
    const calls = { n: 0 };
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier: alwaysRefute("not proven", calls), maxRetries: 0, exhaustion: "deliver_refuted" }
    }).run(agent, { input: "do it", sessionId: "deliver-refuted-zero" });

    expect(calls.n).toBe(1);
    expect(provider.calls).toBe(1);
    expect(output.content).toBe("answer attempt 1");
    expect(output.metadata.adversarialVerification).toMatchObject({ status: "refuted", retries: 0 });
  });

  it("delivers a `repair: \"none\"` refutation at once, with its caveat, whatever the retry budget", async () => {
    const provider = new DoneProvider();
    const calls = { n: 0 };
    const trace = new InMemoryTraceSink();
    const oneShot: AdversarialVerifier = {
      async verify() {
        calls.n += 1;
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "the assertion was weakened", repair: "none" };
      }
    };
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      adversarialVerify: { verifier: oneShot, maxRetries: 3, exhaustion: "deliver_refuted" }
    }).run(agent, { input: "fix the off-by-one in src/range.ts", sessionId: "repair-none" });

    expect(calls.n).toBe(1);
    expect(provider.calls).toBe(1);
    expect(output.content).toBe("answer attempt 1");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "refuted",
      mode: "injected",
      retries: 0,
      refutation: "the assertion was weakened",
      claim: "An independent check could not confirm this: the assertion was weakened"
    });
    const events = await trace.list();
    expect(events.filter((event) => event.kind === "model.adversarial_verify.exhausted")[0]?.data)
      .toMatchObject({ attempts: 1, delivery: "delivered_refuted" });
  });

  it("never lets `repair: \"none\"` fail a fail-closed run before its repair budget", async () => {
    const provider = new DoneProvider();
    const calls = { n: 0 };
    const oneShot: AdversarialVerifier = {
      async verify() {
        calls.n += 1;
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "wrong", repair: "none" };
      }
    };
    await expect(new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier: oneShot, maxRetries: 1, exhaustion: "fail_closed" }
    }).run(agent, { input: "do it", sessionId: "repair-none-fail-closed" }))
      .rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    // The declared budget still ran: one check plus one repair.
    expect(calls.n).toBe(2);
  });

  it("delivers a refuted answer by default; fail_closed and a verifier of kind executed fail the run", async () => {
    // Audit L06-F05: the default for a judgement verifier is `deliver_refuted`.
    const delivered = await new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier: alwaysRefute("still wrong", { n: 0 }), maxRetries: 1 }
    }).run(agent, { input: "do it", sessionId: "default-deliver-refuted" });
    expect(delivered.metadata.adversarialVerification).toMatchObject({ status: "refuted" });
    await expect(new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier: alwaysRefute("still wrong", { n: 0 }), maxRetries: 1, exhaustion: "fail_closed" }
    }).run(agent, { input: "do it", sessionId: "opt-out-fail-closed" }))
      .rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    await expect(new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()),
      tools: new ToolRegistry(),
      adversarialVerify: { verifier: { kind: "executed", ...alwaysRefute("still wrong", { n: 0 }) }, maxRetries: 1 }
    }).run(agent, { input: "do it", sessionId: "executed-fail-closed" }))
      .rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
  });

  it("hands the verifier the run's dispatched tool calls with their declared side-effect class", async () => {
    class ReadWriteThenDoneProvider implements ModelProvider {
      readonly id = "read-write-model";
      readonly supports = ["text"] as const;
      calls = 0;
      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        if (this.calls === 1) {
          return {
            content: "Reading and writing.",
            toolCalls: [
              { id: "r-1", name: "read_notes", arguments: {} },
              { id: "w-1", name: "write_notes", arguments: {} }
            ]
          };
        }
        return { content: "Updated the notes." };
      }
    }
    const readNotes = defineTool({
      name: "read_notes",
      description: "Read notes",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, risk: "low" },
      async execute() { return { text: "old" }; }
    });
    const writeNotes = defineTool({
      name: "write_notes",
      description: "Write notes",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false, risk: "low" },
      async execute() { return { written: true }; }
    });
    const provider = new ReadWriteThenDoneProvider();
    const seen: AdversarialVerifyInput[] = [];
    await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(readNotes).register(writeNotes),
      maxTurns: 4,
      adversarialVerify: {
        verifier: {
          async verify(input) {
            seen.push(input);
            return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
          }
        }
      }
    }).run(
      { ...agent, model: provider.id, tools: [readNotes.name, writeNotes.name] },
      { input: "update the notes", sessionId: "tool-facts" }
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]?.toolCalls).toEqual([
      { name: "read_notes", readOnly: true, ok: true },
      { name: "write_notes", readOnly: false, ok: true }
    ]);
  });

  it("runs without the configured verifier when the invocation asks to skip it", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const calls = { n: 0 };
    const output = await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      adversarialVerify: { verifier: alwaysRefute("never consulted", calls), maxRetries: 3 }
    }).run(agent, { input: "background lane task", sessionId: "skip-verify" }, { skipAdversarialVerify: true });

    expect(calls.n).toBe(0);
    expect(provider.calls).toBe(1);
    expect(output.content).toBe("answer attempt 1");
    expect(output.metadata.adversarialVerification).toBeUndefined();
    const kinds = (await trace.list()).map((event) => event.kind);
    expect(kinds).toContain("model.adversarial_verify.skipped");
    expect(kinds.filter((kind) => kind.startsWith("model.adversarial_verify") && kind !== "model.adversarial_verify.skipped"))
      .toEqual([]);
  });

  it("bounds the refuted caveat to one line and never shows the prompt's placeholder as a reason", () => {
    const long = adversarialVerificationRefutedClaim({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: "likely_wrong",
      accept: false,
      refutation: `first line\nsecond line ${"x".repeat(400)}`
    });
    expect(long).not.toContain("\n");
    expect(long.startsWith("An independent check could not confirm this: first line second line")).toBe(true);
    expect(long.length).toBeLessThanOrEqual("An independent check could not confirm this: ".length + 200);

    const placeholder = adversarialVerificationRefutedClaim({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: "likely_wrong",
      accept: false,
      refutation: ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER
    });
    expect(placeholder).not.toContain(ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER);
    expect(placeholder).toContain("stated no flaw");
  });
});
