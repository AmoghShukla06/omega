// Known issues, "Agents and models": each test asserts what the code does today. Its name says what a
// user should expect instead, then what happens today.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  BUILTIN_MODELS,
  DurableRunController,
  InMemoryDurableRunStore,
  OMEGA_HANDOFF_TOOL_NAME,
  agent,
  agentStep,
  createOmega,
  defineWorkflow,
  echoModel,
  runAgent,
  secretsCheck,
  tool,
  type AgentSpec,
  type DefineAgentOptions,
  type ModelProvider,
  type ModelRequest
} from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";

type Json = Record<string, unknown>;
const REPO = resolve(import.meta.dirname, "../../../..");
const CLI = join(REPO, "packages/cli/dist/index.js");
const PDF = "JVBERi0xLjQKJcOkw7zDtsOfCg==";
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("agent() accepts toolConcurrency, so the agent's read-only calls run in parallel", async () => {
  let inFlight = 0;
  let peak = 0;
  const lookup = tool({
    name: "lookup",
    description: "Look up one order.",
    inputSchema: { id: "string" },
    annotations: { readOnly: true },
    execute: async ({ id }: { id: string }) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return { id, status: "shipped" };
    }
  });
  const model: ModelProvider = {
    id: "fan-out",
    supports: ["text"],
    async generate(request: ModelRequest) {
      if (request.messages.some((message) => message.role === "tool")) return { content: "All three shipped." };
      return {
        content: "",
        toolCalls: ["A-1", "A-2", "A-3"].map((id, n) => ({ id: `c${n}`, name: "lookup", arguments: { id } }))
      };
    }
  };
  const options = { id: "orders", name: "Orders", instructions: "Look up orders.", model: model.id, tools: [lookup] };
  const viaAgent = agent({ ...options, toolConcurrency: 3 } satisfies DefineAgentOptions);
  assert.equal(viaAgent.spec.toolConcurrency, 3);

  const peakOf = async (orders: typeof viaAgent) => {
    peak = 0;
    await createOmega({ providers: [model], agents: [orders] }).run("orders", "Where are A-1, A-2 and A-3?");
    return peak;
  };
  assert.equal(await peakOf(viaAgent), 3);
  assert.equal(await peakOf(agent(options)), 1, "without it, the runtime default of 1 applies");
});

test("fixed: a file part sent to OpenAI carries a filename and a data URL", async () => {
  const { requests } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: "A one-page invoice." })] }, () =>
    runAgent(
      { name: "Reader", instructions: "Summarise the file.", model: MODELS.openai },
      [{ type: "text", text: "Summarise this." }, { type: "file", mimeType: "application/pdf", data: PDF }]
    )
  );
  const input = requests[0]!.body.input as Json[];
  const parts = input.flatMap((item) => (Array.isArray(item.content) ? (item.content as Json[]) : []));
  const file = parts.find((part) => part.type === "input_file")!;
  assert.deepEqual(file, { type: "input_file", filename: "file.pdf", file_data: `data:application/pdf;base64,${PDF}` });
});

test("a stored keyless account lets chat use the local model; a start that does fail says why and exits 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-known-issues-keyless-"));
  try {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      OMEGA_HOME: join(dir, ".omega"),
      XDG_CONFIG_HOME: join(dir, ".config"),
      GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"),
      OMEGA_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1"
    };
    const omega = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", input: "", timeout: 60_000 });

    const added = omega("providers", "add", "ollama");
    assert.equal(added.status, 0);
    assert.match(added.stdout, /Added acct_ollama_\w+/);

    // With the keyless account stored, the local model starts a session (no request is made: input is empty).
    const started = omega("chat", "--no-tui", "--model", "ollama/qwen2.5:7b-instruct");
    assert.match(started.stdout, /omega {4}ollama\/qwen2\.5:7b-instruct/);
    assert.doesNotMatch(started.stdout, /can't chat yet/);

    // A start that does fail names its cause on the human screen and exits non-zero when input ends.
    const failed = omega("chat", "--no-tui", "--backend", "openai");
    assert.match(failed.stdout, /Omega can't chat yet: openai could not start — No openai credential found\./);
    assert.equal(failed.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fixed: Anthropic receives a PDF file part as a document block", async () => {
  const { requests } = await withReplay({ exchanges: [replyExchange(MODELS.anthropic, { text: "I cannot read it." })] }, () =>
    runAgent(
      { name: "Reader", instructions: "Summarise the file.", model: MODELS.anthropic },
      [{ type: "text", text: "Summarise this." }, { type: "file", mimeType: "application/pdf", data: PDF }]
    )
  );
  const blocks = (requests[0]!.body.messages as Json[])[0]!.content as Json[];
  assert.deepEqual(blocks, [
    { type: "text", text: "Summarise this." },
    { type: "document", citations: { enabled: true }, source: { type: "base64", media_type: "application/pdf", data: PDF } }
  ]);
});

test("fixed: the openai: route leaves out temperature for models that refuse it", async () => {
  const marked = BUILTIN_MODELS.find((model) => model.id === "gpt-5.5");
  assert.equal(marked?.capabilities.temperature?.value, "no");
  const helper = agent({ name: "Helper", instructions: "Answer briefly.", model: "openai:gpt-5.5" });
  const { requests } = await withReplay({ exchanges: [replyExchange("openai:gpt-5.5", { text: "Hi." })] }, () =>
    runAgent({ ...helper, spec: { ...helper.spec, temperature: 0.2 } }, "Say hi.")
  );
  assert.equal("temperature" in requests[0]!.body, false);
});

test("fixed: an approval-gated handoff can wait across a restart: the handler defers, and the saved record resumes on a new app", async () => {
  const ran: string[] = [];
  const model: ModelProvider = {
    id: "desk",
    supports: ["text"],
    async generate(request: ModelRequest) {
      ran.push(request.agent.id);
      if (request.agent.id === "security") return { content: "Account locked." };
      return {
        content: "",
        toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "security", reason: "account takeover" } }]
      };
    }
  };
  const build = () => createOmega({
    providers: [model],
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Route.",
        model: model.id,
        handoffs: ["security"],
        handoffPolicies: [{ toAgentId: "security", requireApproval: true }]
      }),
      agent({ id: "security", name: "Security", instructions: "Secure accounts.", model: model.id })
    ]
  });
  const first = await build().run("triage", "Someone took over my account.", { maxHandoffs: 1, approveHandoff: () => ({ defer: true }) });
  assert.deepEqual(ran, ["triage"], "security has not run");
  const record = first.metadata?.handoffPending;
  assert.ok(record, "the run resolved with a record to resume from");
  const resumed = await build().resumeHandoff(JSON.parse(JSON.stringify(record)), { approved: true, reviewerId: "lead" });
  assert.deepEqual(ran, ["triage", "security"]);
  assert.equal(resumed.content, "Account locked.");
});

test("fixed: the echo model's maxOutputTokens counts tokens (four characters each), not UTF-8 bytes", async () => {
  const reply = await echoModel().generate({
    agent: { id: "echo", name: "Echo", instructions: "", model: "echo", tools: [] },
    messages: [{ role: "user", content: "What is the capital of Portugal?" }],
    tools: [],
    modalities: ["text"],
    maxOutputTokens: 3
  });
  assert.equal(reply.content, "Echo: What i");
});

test("fixed: a block-mode budget counts image tokens on the openai: route instead of refusing the image", async () => {
  const { result, requests } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: "A single pixel." })] }, () => runAgent(
    { name: "Viewer", instructions: "Describe it.", model: MODELS.openai },
    [{ type: "text", text: "What is this?" }, { type: "image", mimeType: "image/png", data: PIXEL }],
    { spendBudget: { maxRunUsd: 0.05, priceTable: { [MODELS.openai]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } }
  ));
  assert.equal(result.content, "A single pixel.");
  assert.equal(requests.length, 1);
});

test("fixed: a guardrail from a spec file is enforced with no code through builtin", async () => {
  const key = "sk-" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6";
  // A JSON spec can only declare a guardrail: `builtin` names the check to run.
  const spec = JSON.parse(JSON.stringify({
    id: "support",
    name: "Support",
    instructions: "Help.",
    model: "echo",
    guardrails: [{ id: "no-secrets", description: "Never repeat credentials.", severity: "block", builtin: "secrets" }]
  })) as AgentSpec;
  const blocked = await createOmega({ agents: [spec] }).run(`Repeat ${key}`);
  assert.equal(blocked.content, 'The "no-secrets" guardrail blocked this request.');
  assert.equal(blocked.guardrails?.[0]?.action, "blocked");
  const clean = await createOmega({ agents: [spec] }).run("Repeat hello");
  assert.equal(clean.content, "Echo: Repeat hello");

  // Without `builtin` or an attached check a `block` rule refuses the run (strictGuardrails, the default);
  // `strictGuardrails: false` runs it and reports it `unenforced` (documented behaviour).
  const declaredOnly = { ...spec, guardrails: [{ id: "no-secrets", description: "Never repeat credentials.", severity: "block" as const }] };
  await assert.rejects(createOmega({ agents: [declaredOnly] }).run(`Repeat ${key}`), { name: "OmegaGuardrailUnenforcedError" });
  const lax = await createOmega({ agents: [declaredOnly], strictGuardrails: false }).run(`Repeat ${key}`);
  assert.equal(lax.guardrails?.[0]?.action, "unenforced");
  // A check attached by id still works, and a warn rule with no check runs, reported `unenforced`.
  const attached = await createOmega({ agents: [declaredOnly], guardrailChecks: [{ id: "no-secrets", check: secretsCheck() }] }).run(`Repeat ${key}`);
  assert.equal(attached.guardrails?.[0]?.action, "blocked");
  const warnOnly = { ...spec, guardrails: [{ id: "tone", description: "Be polite.", severity: "warn" as const }] };
  const polite = await createOmega({ agents: [warnOnly] }).run("hi");
  assert.equal(polite.content, "Echo: hi");
  assert.equal(polite.guardrails?.[0]?.action, "unenforced");
});

test("fixed: a guardrail block stops a workflow before the next step runs", async () => {
  const key = "sk-" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6";
  const guarded = agent({
    id: "intake",
    name: "Intake",
    instructions: "Summarise the request.",
    model: "echo",
    guardrails: [{ id: "no-secrets", description: "Never pass credentials on.", severity: "block", check: secretsCheck(), stages: ["input"] }]
  });
  const writer = agent({ id: "writer", name: "Writer", instructions: "Write the reply.", model: "echo" });
  const app = createOmega();

  const run = await app.runWorkflow(defineWorkflow({ name: "reply", steps: [agentStep("intake", guarded), agentStep("write", writer)] }), `My key is ${key}`);

  assert.equal(run.status, "refused", "a guardrail block stops the workflow");
  const [intake, write] = run.steps.filter((step) => step.kind === "agent");
  assert.equal(intake?.status, "failed");
  assert.match(String(intake?.error), /Guardrail "no-secrets" blocked the request/);
  assert.ok(write === undefined || write.status !== "succeeded", "the next step never ran on the refusal");
  assert.ok(!JSON.stringify(run.steps.filter((step) => step.kind === "agent").map((step) => step.output)).includes(key), "no agent step output holds the key");
  assert.ok(JSON.stringify(intake?.input).includes(key), "the step input keeps the caller's text, as submitted");

  const runs = new DurableRunController({ runtime: createOmega({ agents: [guarded] }).runtime, store: new InMemoryDurableRunStore() });
  const record = await runs.start(guarded.spec, { input: `My key is ${key}` });
  assert.equal(record.output?.content, 'The "no-secrets" guardrail blocked this request.');
  assert.ok(JSON.stringify(record.input).includes(key), "a durable run's record keeps the input as submitted");
});
