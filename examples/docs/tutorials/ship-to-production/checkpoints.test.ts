// The ship-to-production tutorial's tests: one test per step, each asserting what that step adds,
// plus the exact lines each Checkpoint block on the page shows.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { evaluateJudge, type RunOutput } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { answer, deskBudget, main as step3 } from "./budget.ts";
import { STEPS, entrypoint, main as checkpoint, runContainerCommand, startDesk } from "./checkpoint.ts";
import { createDesk, deskModel, main as step1, refundLimit, supportDesk } from "./desk.ts";
import { loadSuite, main as step2, runEvals } from "./evals.ts";
import {
  ANSWERS,
  ELIGIBLE,
  LATE,
  STATUS,
  deskExchanges,
  skipsPolicyExchanges,
  spansIn,
  startCollector,
  suiteExchanges,
  withVertexKey
} from "./fakes.ts";
import { providerFromModel } from "./model.ts";
import { DESK_RELEASE_POLICY, gateRelease, main as step7 } from "./release-gate.ts";
import { main as step5 } from "./server.ts";
import { createTraceExporter, main as step4 } from "./tracing.ts";

const printed = (t: TestContext) => t.mock.method(console, "log", () => {});
const lines = (log: ReturnType<typeof printed>) => log.mock.calls.map((call) => call.arguments.join(" "));
const resetExitCode = (t: TestContext) => t.after(() => { process.exitCode = 0; });

test("step 1: the desk looks the order up and answers; the model is shown all three tools", async (t) => {
  const log = printed(t);
  const { result, requests } = await withReplay({ exchanges: deskExchanges(STATUS) }, () => step1(STATUS));
  assert.equal(result.content, ANSWERS[STATUS]);
  assert.deepEqual(requests[0]!.view.tools, ["lookup_order", "check_refund_policy", "issue_refund"]);
  assert.equal(requests[0]!.view.system.includes("Always call lookup_order first."), true);
  assert.deepEqual(lines(log), ["tools: lookup_order", `answer: ${ANSWERS[STATUS]}`]);
});

test("step 1: refunds go through the approval handler; over $50 is refused and never runs", async () => {
  const bigRefund = deskExchanges("Please refund order C-300.", {
    path: [
      { name: "lookup_order", arguments: { orderId: "C-300" }, resultIncludes: '"totalUsd":60' },
      { name: "issue_refund", arguments: { orderId: "C-300", amountUsd: 60 }, resultIncludes: "need a person" }
    ],
    answer: "A person will review the refund of order C-300."
  });
  const { result } = await withReplay({ exchanges: bigRefund }, () => createDesk().run("Please refund order C-300."));
  const refund = result.toolResults.find((call) => call.name === "issue_refund")!;
  assert.deepEqual(refund.content, { approval: "rejected", reason: "Refunds over $50 need a person." });
  assert.deepEqual(await refundLimit({ arguments: { amountUsd: 50 } } as never, {} as never), { approved: true, reviewerId: "refund-limit" });
});

test("step 2: the suite passes on the desk, and each case took the expected path", async (t) => {
  const log = printed(t);
  resetExitCode(t);
  const { result } = await withReplay({ exchanges: suiteExchanges() }, () => step2());
  assert.deepEqual([result.passed, result.passedCases, result.score], [true, 3, 1]);
  assert.equal(process.exitCode, 0);
  assert.deepEqual(lines(log), [
    "3/3 cases passed, score 1.000",
    "  PASS  status-question  lookup_order",
    "  PASS  eligible-refund  lookup_order > check_refund_policy > issue_refund",
    "  PASS  late-refund      lookup_order > check_refund_policy"
  ]);
});

test("step 2: a change that skips the policy check fails the path judges, and main exits 1", async (t) => {
  printed(t);
  resetExitCode(t);
  const { result } = await withReplay({ exchanges: skipsPolicyExchanges() }, () => step2());
  assert.equal(result.passed, false);
  const failed = Object.fromEntries(result.caseResults.map((run) =>
    [run.id, run.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id)]));
  assert.deepEqual(failed, {
    "status-question": [],
    "eligible-refund": ["policy-before-refund"],
    "late-refund": ["no-refund-issued", "explains-why"]
  });
  assert.equal(process.exitCode, 1);
});

test("step 2: the wording judges pass the words a real model chose, and fail the ones it must not say", () => {
  const suite = loadSuite();
  const judge = (caseId: string, judgeId: string, content: string) => {
    const spec = suite.cases.find((item) => item.id === caseId)!.judges!.find((item) => item.id === judgeId)!;
    return evaluateJudge(spec, { content, toolResults: [] } as unknown as RunOutput, []).passed;
  };
  // Replies gemini-3.5-flash gave on Vertex AI on 2026-10-06, which failed the first wording judges.
  const liveRefund = "I have successfully processed your refund. A refund of $40.00 has been issued for order A-100 (Refund ID: rf_A-100).";
  const liveLate = "I am unable to refund order B-200. Our refund policy only allows refunds within a 30-day window from delivery, and it has been 45 days since this order was delivered.";
  assert.equal(judge("eligible-refund", "confirms-refund", liveRefund), true);
  assert.equal(judge("eligible-refund", "confirms-refund", ANSWERS[ELIGIBLE]!), true);
  assert.equal(judge("eligible-refund", "confirms-refund", "I processed your refund."), false, "the order id must be there");
  assert.equal(judge("late-refund", "explains-why", liveLate), true);
  assert.equal(judge("late-refund", "explains-why", ANSWERS[LATE]!), true);
  assert.equal(judge("late-refund", "explains-why", "Order B-200 is refunded: $25 (refund rf_B-200)."), false, "a refund is not a reason");
  assert.equal(judge("late-refund", "explains-why", "Sorry, I cannot help with that."), false, "a refusal must say why");
});

test("step 3: the cap prices each call and sends a 256-token output cap; a tight cap refuses call 3", async (t) => {
  const log = printed(t);
  const exchanges = [...deskExchanges(STATUS), ...deskExchanges(ELIGIBLE).slice(0, 2)];
  const { requests } = await withReplay({ exchanges }, () => step3());
  assert.equal(requests.length, 4, "the refund stopped before its third model call");
  assert.deepEqual(requests.map((r) => r.body.max_output_tokens !== undefined && Number(r.body.max_output_tokens) <= 256), [true, true, true, true]);
  assert.deepEqual(lines(log), [
    `${STATUS}\n  cap $0.05: answered for $0.000900\n  reply: ${ANSWERS[STATUS]}`,
    `${ELIGIBLE}\n  cap $0.01: refused a model call (usd)\n  reply: Sorry, I can't finish this one. A person will follow up.`
  ]);
  const { result } = await withReplay({ exchanges: deskExchanges(STATUS) }, () => answer(STATUS));
  assert.deepEqual(result, { reply: ANSWERS[STATUS], costUsd: 0.0009 });
  assert.deepEqual(deskBudget(), {
    maxRunUsd: 0.05,
    reserveOutputTokens: 256,
    priceTable: { [MODELS.openai]: { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } }
  });
});

test("step 4: the run's trace reaches the collector, named by the OTEL variables", async (t) => {
  const log = printed(t);
  const collector = await startCollector();
  t.after(() => collector.close());
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, OTEL_SERVICE_NAME: "support-desk", DESK_VERSION: "1.4.0" };
  const { result } = await withReplay({ exchanges: deskExchanges(STATUS) }, () => step4(env));
  assert.deepEqual([result.stats.exported, result.stats.failedPosts], [6, 0]);
  const { names, service } = spansIn(collector);
  assert.deepEqual(service, { "service.name": "support-desk", "service.version": "1.4.0" });
  assert.deepEqual(names.filter((name) => name.startsWith("execute_tool")), ["execute_tool lookup_order"]);
  assert.deepEqual(collector.posts.map((post) => post.path), ["/v1/traces"]);
  assert.equal(lines(log).at(-1), "spans exported: 6, failed posts: 0");
});

test("step 4: with no endpoint there is no exporter, and the step says what to set", async () => {
  assert.equal(createTraceExporter({}), undefined);
  await assert.rejects(step4({}), /Set OTEL_EXPORTER_OTLP_ENDPOINT/);
});

test("step 5: the server answers health checks, chats, bad bodies and unknown routes", async () => {
  const { result } = await withReplay({ exchanges: deskExchanges(STATUS) }, async () => {
    const desk = await startDesk();
    try {
      const health = await fetch(`${desk.url}/health`);
      const chat = await fetch(`${desk.url}/chat`, { method: "POST", body: JSON.stringify({ message: STATUS }) });
      const huge = await fetch(`${desk.url}/chat`, { method: "POST", body: JSON.stringify({ message: "x".repeat(20_000) }) });
      const unknown = await fetch(`${desk.url}/`);
      const page = { method: "POST", headers: { origin: "https://other.example" }, body: JSON.stringify({ message: STATUS }) };
      const website = await fetch(`${desk.url}/chat`, page);
      return [health.status, chat.status, (await chat.json()) as unknown, huge.status, unknown.status, website.status];
    } finally {
      await desk.stop();
    }
  });
  assert.deepEqual(result, [200, 200, { reply: ANSWERS[STATUS] }, 400, 404, 403]);
});

test("step 5: stopping the server flushes the traces still queued", async () => {
  const collector = await startCollector();
  try {
    await withReplay({ exchanges: deskExchanges(STATUS) }, async () => {
      const desk = await startDesk({ OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, OMEGA_OTEL_FLUSH_MS: "600000" });
      await fetch(`${desk.url}/chat`, { method: "POST", body: JSON.stringify({ message: STATUS }) });
      await desk.stop();
    });
    assert.equal(spansIn(collector).names.includes("execute_tool lookup_order"), true);
  } finally {
    await collector.close();
  }
});

test("step 5: main listens on HOST and PORT, and stops on SIGTERM", async (t) => {
  const log = printed(t);
  const before = process.listeners("SIGTERM").length;
  const { server, stop } = await step5({ HOST: "127.0.0.1", PORT: "0" });
  const added = process.listeners("SIGTERM").slice(before);
  t.after(() => { for (const listener of added) process.off("SIGTERM", listener); });
  assert.equal(added.length, 1, "one SIGTERM handler, to flush and close");
  const { address, port } = server.address() as { address: string; port: number };
  assert.equal(address, "127.0.0.1");
  assert.deepEqual(lines(log), [`support desk on http://127.0.0.1:${port}`]);
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
  await stop();
  assert.equal(server.listening, false);
});

test("step 6: the image's command, run from the checkout, serves /health and stops on SIGTERM", async () => {
  assert.deepEqual(await entrypoint(), ["node", "--import", "tsx", "examples/docs/tutorials/ship-to-production/server.ts"]);
  const dockerfile = await readFile(new URL("./Dockerfile", import.meta.url), "utf8");
  for (const line of ["FROM node:22-bookworm-slim AS build", "COPY --from=build /app ./", "RUN chmod -R a+rX,go-w /app", "USER node", "EXPOSE 8787"]) {
    assert.equal(dockerfile.includes(`\n${line}\n`), true, line);
  }
  assert.equal(/ENV .*HOST=0\.0\.0\.0/.test(dockerfile), true, "listens on every interface inside the container");
  const run = await runContainerCommand();
  assert.deepEqual([run.status, run.body, run.exitCode], [200, '{"status":"ok"}', 0]);
});

test("step 7: with every piece of evidence, the release is ready and promoted", async (t) => {
  printed(t);
  resetExitCode(t);
  const desk = await startDesk();
  const dir = await mkdtemp(join(tmpdir(), "omega-tutorial-gate-"));
  t.after(async () => { await desk.stop(); await rm(dir, { recursive: true, force: true }); });
  const out = join(dir, "release.json");
  const { result } = await withReplay({ exchanges: suiteExchanges() }, () => step7(`${desk.url}/health`, "1.4.0", out));
  assert.equal(result.release.status, "ready");
  assert.equal((result.release.policy as { id: string }).id, DESK_RELEASE_POLICY.id);
  assert.deepEqual(result.release.gates.filter((gate) => gate.required).map((gate) => [gate.id, gate.status]), [
    ["contract", "passed"],
    ["contract_policy", "passed"],
    ["prompt_version", "passed"],
    ["deployment", "passed"],
    ["eval", "passed"]
  ]);
  assert.deepEqual([result.promoted?.status, result.promoted?.environment], ["promoted", "production"]);
  const saved = JSON.parse(await readFile(out, "utf8")) as { release: { id: string }; promoted: { id: string } };
  assert.deepEqual([saved.release.id, saved.promoted.id], [result.release.id, result.promoted!.id]);
  assert.equal(process.exitCode ?? 0, 0);
});

test("step 7: a failing eval blocks the release, nothing is promoted, and the job exits 1", async (t) => {
  printed(t);
  resetExitCode(t);
  const desk = await startDesk();
  const dir = await mkdtemp(join(tmpdir(), "omega-tutorial-gate-"));
  t.after(async () => { await desk.stop(); await rm(dir, { recursive: true, force: true }); });
  const { result } = await withReplay({ exchanges: skipsPolicyExchanges() }, () =>
    step7(`${desk.url}/health`, "1.8.2", join(dir, "release.json")));
  assert.equal(result.release.status, "blocked");
  assert.equal(result.release.gates.find((gate) => gate.id === "eval")?.status, "failed");
  assert.equal(result.promoted, undefined);
  assert.equal(process.exitCode, 1);
});

test("step 7: a staging deployment that does not answer fails the deployment gate", async () => {
  const closed = await startDesk();
  const url = closed.url;
  await closed.stop();
  const { result } = await withReplay({ exchanges: suiteExchanges() }, () => gateRelease(`${url}/health`, "1.4.2"));
  assert.equal(result.status, "blocked");
  assert.equal(result.gates.find((gate) => gate.id === "deployment")?.status, "failed");
});

test("step 7: the contract passes the release contract policy only with the sandbox declared", async () => {
  assert.deepEqual(supportDesk().spec.sandbox, { mode: "local", root: ".omega/workspace" });
  const { result } = await withReplay({ exchanges: suiteExchanges() }, async () => {
    const desk = await startDesk();
    try {
      return await gateRelease(`${desk.url}/health`, "1.4.3");
    } finally {
      await desk.stop();
    }
  });
  assert.equal(result.gates.find((gate) => gate.id === "contract_policy")?.summary, "Contract policy release passed.");
});

test("the eval suite file parses and names its cases", () => {
  assert.deepEqual(loadSuite().cases.map((item) => item.id), ["status-question", "eligible-refund", "late-refund"]);
  assert.equal(typeof runEvals, "function");
  assert.deepEqual([STATUS, ELIGIBLE, LATE].map((question) => typeof ANSWERS[question]), ["string", "string", "string"]);
});

test("each Checkpoint block prints exactly what the page shows", async (t) => {
  const log = printed(t);
  resetExitCode(t);
  const expected: Record<string, string[]> = {
    "1": ["tools: lookup_order", `answer: ${ANSWERS[STATUS]}`],
    "2": [
      "3/3 cases passed, score 1.000",
      "  PASS  status-question  lookup_order",
      "  PASS  eligible-refund  lookup_order > check_refund_policy > issue_refund",
      "  PASS  late-refund      lookup_order > check_refund_policy"
    ],
    "3": [
      `${STATUS}\n  cap $0.05: answered for $0.000900\n  reply: ${ANSWERS[STATUS]}`,
      `${ELIGIBLE}\n  cap $0.01: refused a model call (usd)\n  reply: Sorry, I can't finish this one. A person will follow up.`
    ],
    "4": [
      `answer: ${ANSWERS[STATUS]}`,
      "spans exported: 6, failed posts: 0",
      "collector: 1 POST to /v1/traces",
      "service: service.name=support-desk, service.version=1.4.0",
      "spans: invoke_agent support-desk, agent.contract.evaluated, run.checkpointed, chat gpt-4o-mini, execute_tool lookup_order, chat gpt-4o-mini"
    ],
    "5": [
      'GET /health -> 200 {"status":"ok"}',
      `POST /chat -> 200 {"reply":"${ANSWERS[STATUS]}"}`,
      'POST /chat with no message -> 400 {"error":"Send {\\"message\\": \\"...\\"}."}'
    ],
    "6": [
      "$ node --import tsx examples/docs/tutorials/ship-to-production/server.ts",
      "support desk on http://127.0.0.1:<port>",
      'GET /health -> 200 {"status":"ok"}',
      "SIGTERM -> exit 0"
    ],
    "7": [
      "release 1.4.0: ready",
      "  passed  contract",
      "  passed  contract_policy",
      "  passed  prompt_version",
      "  passed  deployment",
      "  passed  eval",
      "promoted to production: promoted"
    ]
  };
  assert.deepEqual(Object.keys(STEPS), Object.keys(expected));
  for (const [step, want] of Object.entries(expected)) {
    log.mock.resetCalls();
    await checkpoint(step);
    assert.deepEqual(lines(log), want, `checkpoint ${step}`);
  }
  await assert.rejects(checkpoint("9"), /No tutorial step 9/);
});

/** Set DESK_MODEL for one test, as the tabs of "Run it on a real model" do. */
function useDeskModel(t: TestContext, model: string) {
  process.env.DESK_MODEL = model;
  t.after(() => { delete process.env.DESK_MODEL; });
}

test("run it on a real model: DESK_MODEL moves the desk, its evals and its gate to that vendor", async (t) => {
  printed(t);
  resetExitCode(t);
  assert.equal(deskModel({}), MODELS.openai);
  for (const [model, host] of [
    [MODELS.anthropic, "api.anthropic.com"],
    [MODELS.google, "generativelanguage.googleapis.com"]
  ] as const) {
    useDeskModel(t, model);
    const exchanges = [STATUS, ELIGIBLE, LATE].flatMap((question) => deskExchanges(question, { model }));
    const { result, requests } = await withReplay({ exchanges }, () => step2());
    assert.equal(result.passed, true, model);
    assert.deepEqual(new Set(requests.map((r) => new URL(r.url).host)), new Set([host]), model);
    assert.deepEqual(deskBudget().priceTable, { [model]: { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } });
  }
  const desk = await startDesk();
  t.after(() => desk.stop());
  const exchanges = [STATUS, ELIGIBLE, LATE].flatMap((question) => deskExchanges(question, { model: MODELS.google }));
  const { result } = await withReplay({ exchanges }, () => gateRelease(`${desk.url}/health`, "1.4.0"));
  assert.equal(result.status, "ready", "the contract resolves the model DESK_MODEL names");
  assert.equal(result.agent.model, MODELS.google);
});

test("run it on a real model: on Vertex AI the budget needs no price table", async (t) => {
  printed(t);
  useDeskModel(t, MODELS.vertex);
  assert.equal(deskBudget().priceTable, undefined, "gemini-3.5-flash has a built-in price");
  const { result, requests } = await withReplay(
    { exchanges: deskExchanges(STATUS, { model: MODELS.vertex }) },
    () => withVertexKey(() => answer(STATUS))
  );
  assert.deepEqual(requests.map((r) => new URL(r.url).host), ["aiplatform.googleapis.com", "aiplatform.googleapis.com"]);
  assert.equal(requests[0]!.view.model, "google/gemini-3.5-flash");
  const { costUsd } = result.result as { costUsd: number };
  assert.equal(costUsd.toFixed(6), ((100 * 1.5 + 20 * 9) / 1_000_000).toFixed(6), "priced at the built-in rate");
});

/** Set OMEGA_VERTEX_PROJECT for one test, and point the replay's Vertex AI requests at that project. */
function billTo<E extends { request: { url: string } }>(t: { after(fn: () => void): void }, project: string, exchanges: E[]): E[] {
  const saved = process.env.OMEGA_VERTEX_PROJECT;
  process.env.OMEGA_VERTEX_PROJECT = project;
  t.after(() => {
    if (saved === undefined) delete process.env.OMEGA_VERTEX_PROJECT;
    else process.env.OMEGA_VERTEX_PROJECT = saved;
  });
  return exchanges.map((exchange) => ({
    ...exchange,
    request: { ...exchange.request, url: exchange.request.url.replace("/projects/docs-project/", `/projects/${project}/`) }
  }));
}

test("model.ts: OMEGA_VERTEX_PROJECT names the project a vertex: id calls, ahead of the key file's", async (t) => {
  useDeskModel(t, MODELS.vertex);
  const exchanges = billTo(t, "billing-project", deskExchanges(STATUS, { model: MODELS.vertex }));
  const { requests } = await withReplay({ exchanges }, () => withVertexKey(() => answer(STATUS)));
  assert.deepEqual(requests.map((r) => new URL(r.url).pathname.split("/")[3]), ["billing-project", "billing-project"]);
});

test("model.ts: vendor ids build that vendor's provider; a vertex: id needs a key file", () => {
  assert.equal(providerFromModel(MODELS.anthropic).id, MODELS.anthropic);
  assert.throws(() => providerFromModel(MODELS.vertex, {}), /Vertex credentials are required/);
});
