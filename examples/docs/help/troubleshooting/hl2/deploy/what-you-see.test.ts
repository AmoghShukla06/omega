// Pins every transcript and message the Deploy troubleshooting page shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mask } from "./shell.ts";
import { main as web } from "./web.ts";
import { CASES, main } from "./what-you-see.ts";

test("omega serve refuses to start without a bearer token, and each worker misconfiguration fails with its message", async () => {
  const serve = await main("serve");
  assert.deepEqual(serve.statuses, [1]);
  assert.ok(serve.transcript.includes("omega serve needs a bearer token. Give it with --token-file <path>"));
  const baseUrl = await main("missing-base-url");
  assert.deepEqual(baseUrl.statuses, [0, 1]);
  assert.ok(baseUrl.transcript.includes("Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions provider."));
  const providerId = await main("provider-id");
  assert.deepEqual(providerId.statuses, [0, 2]);
  assert.ok(providerId.transcript.includes("failed (Agent contract blocked:\n$.model: No provider is registered for model 'digest-model'. Pass --provider-id digest-model on omega worker, or queue the run with --backend <vendor> --model digest-model.)"));
  assert.ok(providerId.transcript.includes("Hint: no provider serves model 'digest-model'. Start omega worker with --provider <kind> --model digest-model, or add --provider-id digest-model to serve it with this worker's provider."));
  assert.ok(!providerId.transcript.includes("createOmega") && !providerId.transcript.includes("registry.register"));
  const fixed = await main("fix-provider-id");
  // Same store: queue, fail, corrected worker is idle, resubmit, corrected worker succeeds.
  assert.deepEqual(fixed.statuses, [0, 2, 0, 0, 0]);
  assert.ok(fixed.transcript.includes("- durable_run_<id>: succeeded"));
  const unreachable = await main("server-unreachable");
  assert.deepEqual(unreachable.statuses, [1]);
  assert.ok(unreachable.transcript.includes("is unreachable: nothing is listening there (connection refused)."));
});

test("deployment check fails on health and on readiness, and --out says why", async () => {
  const health = await main("health");
  assert.deepEqual(health.statuses, [1, 0]);
  assert.ok(health.transcript.includes("Deployment not ready: Deployment target support-api health check failed."));
  assert.match(health.transcript, /\nfetch failed$/);
  const readiness = await main("readiness");
  assert.deepEqual(readiness.statuses, [1, 0]);
  assert.ok(readiness.transcript.includes("Deployment not ready: Deployment adapter kubernetes has 3 readiness findings for support-api."));
  assert.ok(readiness.transcript.includes("missing_credential - Deployment adapter kubernetes is missing credential ref OPENAI_API_KEY."));
});

test("a subscription login with no terminal is refused", async () => {
  const login = await main("login");
  assert.deepEqual(login.statuses, [1]);
  assert.ok(login.transcript.endsWith("Refusing without acknowledgment. Re-run interactively, pass `--accept-subscription-terms`, or use `--api-key`.\n(exit status 1)"));
  assert.equal(Object.keys(CASES).length, 8);
});

test("omega web answers its own page and refuses another origin and another Host with 403", async () => {
  const [own, origin, host] = await web();
  assert.match(own!, /200$/);
  assert.match(origin!, /^other origin: +403 \{"error":"forbidden","reason":"cross-origin request from/);
  assert.match(host!, /^other Host name: 403 \{"error":"forbidden","reason":"Host \\"evil\.example\\" is not this local server/);
});

test("the transcripts mask ports and worker pids", () => {
  assert.equal(mask("at 127.0.0.1:43121 worker omega-worker-77"), "at 127.0.0.1:<port> worker omega-worker-<pid>");
});
