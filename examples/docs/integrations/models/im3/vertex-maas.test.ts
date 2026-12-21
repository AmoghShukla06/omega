// integrations/models/vertex-maas: the minimal example exchanges the service-account key for a Google token once,
// posts Chat Completions bodies to Vertex AI's openapi endpoint with a bearer token, and sends GLM's reasoning back
// on the assistant message of the next request; the output block shows what was sent. The tests also pin the
// region rule, the refusals before any request, and that an unmarked fetch wrapper is not used for model calls.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHarnessAgent, createOmegaAgent, resolveModelProvider } from "@omega/agent-harness";
import { runAgent } from "@omega/core";
import { main } from "./vertex-maas.ts";
import { ANSWER, MAAS_TURNS, REASONING, main as output, runScripted, standInEnv } from "./vertex-maas-output.ts";
import { jsonBody, jsonResponse, withScriptedFetch } from "./scripted-fetch.ts";

const GLOBAL_URL = "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions";
const NO_KEY = { OMEGA_VERTEX_CREDS: "", OMEGA_VERTEX_SA: "", GOOGLE_APPLICATION_CREDENTIALS: "" };

test("the output block prints the token exchange, the openapi URL and the replayed reasoning", async () => {
  assert.deepEqual(await output(), [
    "request 1: POST https://oauth2.googleapis.com/token",
    "  body: grant_type urn:ietf:params:oauth:grant-type:jwt-bearer, assertion signed with the key file",
    `request 2: POST ${GLOBAL_URL}`,
    "  headers: authorization Bearer <access token>",
    "  body: model \"zai-org/glm-5-maas\", stream true, tools [get_weather]",
    `request 3: POST ${GLOBAL_URL}`,
    `  body: assistant reasoning_content ${JSON.stringify(REASONING)}`,
    "  body: tool {\"city\":\"Lisbon\",\"forecast\":\"sunny, 24 degrees\"}",
    `answer: ${ANSWER}`
  ]);
});

test("one token serves both calls, usage adds up, and the reasoning goes back only on the assistant message", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await runScripted();
  assert.equal(result.content, ANSWER);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["get_weather", true]]);
  assert.equal(requests.filter((request) => request.url.includes("oauth2.googleapis.com")).length, 1);
  assert.equal(requests[2]!.headers.authorization, "Bearer ya29.google-access-token");
  assert.equal(result.usage?.inputTokens, 212 + 268);
  assert.equal(result.usage?.outputTokens, 41 + 14);
  const messages = jsonBody(requests[2]!).messages as Record<string, unknown>[];
  assert.deepEqual(messages.filter((message) => "reasoning_content" in message).map((message) => message.role), ["assistant"]);
});

test("a region goes in the spec: the provider id keeps it, and the host and path follow it", async (t) => {
  t.mock.method(console, "log", () => {});
  // The token exchange, then the answer turn: this agent has no tools.
  const { result, requests } = await withScriptedFetch([MAAS_TURNS[0]!, MAAS_TURNS[2]!], standInEnv(), async () => {
    const glm = resolveModelProvider("vertex-maas:zai-org/glm-5-maas@us-central1");
    assert.equal(glm.id, "vertex-maas:zai-org/glm-5-maas@us-central1");
    return runAgent({ name: "Weather helper", instructions: "Answer.", model: glm.id }, "Weather in Lisbon?", { providers: [glm] });
  }, { markAsTest: true });
  assert.equal(result.content, ANSWER);
  assert.equal(
    requests[1]!.url,
    "https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/endpoints/openapi/chat/completions"
  );
});

test("a region in GOOGLE_CLOUD_LOCATION must also be in the spec; the refusal names the spec to write", async () => {
  await assert.rejects(withScriptedFetch([], standInEnv({ GOOGLE_CLOUD_LOCATION: "us-central1" }), main, { markAsTest: true }), {
    name: "ProviderResolutionError",
    message:
      "Model spec \"vertex-maas:zai-org/glm-5-maas\" would use GOOGLE_CLOUD_LOCATION=us-central1, whose provider id is " +
      "\"vertex-maas:zai-org/glm-5-maas@us-central1\", not the spec; write \"vertex-maas:zai-org/glm-5-maas@us-central1\" or unset GOOGLE_CLOUD_LOCATION."
  });
});

test("no key file, or no project, stops the run before any request", async () => {
  await assert.rejects(withScriptedFetch([], NO_KEY, main, { markAsTest: true }), {
    name: "ProviderResolutionError",
    message: /^No Vertex service-account file configured \(set one of OMEGA_VERTEX_CREDS \/ OMEGA_VERTEX_SA \/ GOOGLE_APPLICATION_CREDENTIALS\)/
  });
  await assert.rejects(withScriptedFetch([], standInEnv({ OMEGA_VERTEX_PROJECT: "", GOOGLE_CLOUD_PROJECT: "" }), main, { markAsTest: true }), {
    name: "ProviderResolutionError",
    message: "No Vertex project resolvable (set OMEGA_VERTEX_PROJECT / GOOGLE_CLOUD_PROJECT, or use an SA file carrying project_id)."
  });
});

test("the harness agent and Omega Agents take the same spec as their model, with no call made", async () => {
  const env = standInEnv();
  assert.equal(createHarnessAgent({ model: "vertex-maas:zai-org/glm-5-maas", env, sandboxKind: "local" }).modelId, "vertex-maas:zai-org/glm-5-maas");
  const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "omega-vertex-maas-agents-")));
  const handle = await createOmegaAgent({ model: "vertex-maas:zai-org/glm-5-maas", env, workspaceRoot });
  try {
    assert.equal(handle.modelId, "vertex-maas:zai-org/glm-5-maas");
  } finally {
    await handle.close();
  }
});

test("a spec with no publisher is refused before any request", () => {
  assert.throws(() => resolveModelProvider("vertex-maas:glm-5-maas", { env: standInEnv() }), {
    name: "ProviderResolutionError",
    message: "Model spec \"vertex-maas:glm-5-maas\" needs a <publisher>/<model> id, e.g. vertex-maas:zai-org/glm-5-maas."
  });
});

test("Vertex AI's refusal reaches the run as the provider's error: Google's status and body, no added hint", async (t) => {
  t.mock.method(console, "log", () => {});
  const refusals = {
    404: { error: { code: 404, message: "Publisher Model `zai-org/glm-5-maas` was not found or your project does not have access to it.", status: "NOT_FOUND" } },
    403: { error: { code: 403, message: "Permission 'aiplatform.endpoints.predict' denied on resource.", status: "PERMISSION_DENIED" } }
  };
  for (const [status, body] of Object.entries(refusals)) {
    const failure = await withScriptedFetch([MAAS_TURNS[0]!, () => jsonResponse(body, Number(status))], standInEnv(), main, { markAsTest: true }).then(
      () => undefined,
      (error: unknown) => error
    );
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, `Model provider vertex-maas:zai-org/glm-5-maas failed: ${status} ${JSON.stringify(body)}`);
  }
});

test("an unmarked fetch wrapper (a tracing library's) gets the token exchange but never the model call", async () => {
  // The model call keeps Omega's own transport, which the snippet runner's network guard refuses here, offline.
  const failure = await withScriptedFetch(MAAS_TURNS.slice(0, 1), standInEnv(), main, { markAsTest: false }).then(
    () => undefined,
    (error: unknown) => error
  );
  assert.ok(failure instanceof Error);
  assert.doesNotMatch(failure.message, /No scripted answer/);
});
