// OmegaHttpSecretProviderOptions: what the provider sends to `endpoint` (method, headers, body), how
// it maps the service's answers to statuses, and what the `fetch` option changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createHttpOmegaSecretProvider,
  resolveOmegaSecretReference,
  type OmegaSecretReference
} from "@omega/core";
import { resolveOmegaRealtimeAdapterCredentials } from "@omega/realtime-adapter";
import { resolveOmegaWorkflowRuntimeAdapterCredentials } from "@omega/workflow-runtime-adapter";
import { main as output } from "./http-output.ts";
import { main } from "./http.ts";
import { startSecretService } from "./secret-service.ts";

test("each answer of the service becomes a status; the request is a JSON POST with the headers", async (t) => {
  t.mock.method(console, "log", () => {});
  const service = await startSecretService();
  t.after(() => service.stop());
  const token = process.env.SECRETS_SERVICE_TOKEN;
  process.env.SECRETS_SERVICE_TOKEN = "tok-for-the-service";
  t.after(() => {
    if (token === undefined) delete process.env.SECRETS_SERVICE_TOKEN;
    else process.env.SECRETS_SERVICE_TOKEN = token;
  });

  assert.deepEqual(await main(service.url), [
    "ORDERS_TOKEN: resolved, version 7, a value",
    "BILLING_TOKEN: missing, no value",
    "ADMIN_TOKEN: denied, no value",
    "LEDGER_TOKEN: failed, no value",
    "PAUSED_TOKEN: denied, no value",
    "SLOW_TOKEN: failed, no value"
  ]);
  const first = service.received[0]!;
  assert.equal(first.method, "POST");
  assert.equal(first.path, "/v1/secrets/resolve", "the endpoint is used as given");
  assert.equal(first.headers["content-type"], "application/json");
  assert.equal(first.headers.authorization, "Bearer tok-for-the-service");
  assert.deepEqual(first.body, { name: "ORDERS_TOKEN", namespace: "orders", metadata: { job: "nightly" } });
  assert.equal(service.received.length, 6, "one request per reference");
});

test("the output script prints what the service received, with the token masked", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, received } = await output();
  assert.equal(lines.length, 6);
  assert.equal(received[0]!.headers.authorization, "Bearer stand-in-token");
});

type Init = RequestInit & { headers: Record<string, string> };

/** A fetch that records each call and answers with `status` and `body`. */
function answering(status: number, body = "") {
  const calls: { url: string; init: Init }[] = [];
  const fetch = (async (url: string, init: Init) => {
    calls.push({ url, init });
    return new Response(body, { status });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

async function statusFor(status: number, body = "", reference: OmegaSecretReference = { name: "T" }) {
  const { fetch } = answering(status, body);
  const provider = createHttpOmegaSecretProvider({ id: "svc", endpoint: "https://secrets.test/r", fetch });
  return resolveOmegaSecretReference(provider, reference);
}

test("the body carries name, namespace, version, path and metadata, and never providerId", async () => {
  const { calls, fetch } = answering(200, JSON.stringify({ value: "v" }));
  const provider = createHttpOmegaSecretProvider({ id: "svc", endpoint: "https://secrets.test/r", fetch });
  await resolveOmegaSecretReference(provider, {
    name: "T",
    providerId: "svc",
    namespace: "ns",
    version: "3",
    path: "a/b",
    metadata: { k: 1 }
  });
  assert.equal(calls[0]!.url, "https://secrets.test/r");
  assert.equal(calls[0]!.init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    name: "T",
    namespace: "ns",
    version: "3",
    path: "a/b",
    metadata: { k: 1 }
  });
  await resolveOmegaSecretReference(provider, { name: "U" });
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { name: "U" }, "absent fields are left out");
});

test("headers are added after content-type, so a content-type of yours replaces it", async () => {
  const { calls, fetch } = answering(200, JSON.stringify({ value: "v" }));
  const provider = createHttpOmegaSecretProvider({
    id: "svc",
    endpoint: "https://secrets.test/r",
    headers: { "content-type": "application/json; charset=utf-8", "x-team": "orders" },
    fetch
  });
  await resolveOmegaSecretReference(provider, { name: "T" });
  assert.deepEqual(calls[0]!.init.headers, {
    "content-type": "application/json; charset=utf-8",
    "x-team": "orders"
  });
});

test("header names are not merged by case: a Content-Type of yours is sent next to the default", async (t) => {
  const service = await startSecretService();
  t.after(() => service.stop());
  const provider = createHttpOmegaSecretProvider({
    id: "svc",
    endpoint: service.url,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
  await resolveOmegaSecretReference(provider, { name: "ORDERS_TOKEN" });
  assert.equal(service.received[0]!.headers["content-type"], "application/json, application/json; charset=utf-8");
});

test("the headers object is read at each request, so a change to it reaches the next one", async () => {
  const { calls, fetch } = answering(200, JSON.stringify({ value: "v" }));
  const headers: Record<string, string> = { authorization: "Bearer one" };
  const provider = createHttpOmegaSecretProvider({ id: "svc", endpoint: "https://secrets.test/r", headers, fetch });
  await resolveOmegaSecretReference(provider, { name: "T" });
  headers.authorization = "Bearer two";
  await resolveOmegaSecretReference(provider, { name: "T" });
  assert.equal(calls[0]!.init.headers.authorization, "Bearer one");
  assert.equal(calls[1]!.init.headers.authorization, "Bearer two");
});

test("an endpoint that is not a URL is accepted when the provider is made, and each secret is failed", async () => {
  const provider = createHttpOmegaSecretProvider({ id: "svc", endpoint: "secrets-service/resolve" });
  const { evidence } = await resolveOmegaSecretReference(provider, { name: "T" });
  assert.equal(evidence.status, "failed");
});

test("the endpoint must be https, or http on this machine; any other secret is failed and nothing is sent", async () => {
  for (const endpoint of ["http://secrets.test/r", "http://10.0.0.5:8200/r", "ftp://secrets.test/r"]) {
    const { calls, fetch } = answering(200, JSON.stringify({ value: "v" }));
    const provider = createHttpOmegaSecretProvider({ id: "svc", endpoint, headers: { authorization: "Bearer t" }, fetch });
    const { value, evidence } = await resolveOmegaSecretReference(provider, { name: "T" });
    assert.equal(evidence.status, "failed", endpoint);
    assert.match(evidence.summary, /must be https, or http on a loopback address/);
    assert.equal(value, undefined);
    assert.equal(calls.length, 0, `${endpoint}: no request, so the headers go nowhere`);
  }
  for (const endpoint of ["https://secrets.test/r", "http://127.0.0.1:8200/r", "http://localhost:8200/r", "http://[::1]:8200/r"]) {
    const { calls, fetch } = answering(200, JSON.stringify({ value: "v" }));
    const provider = createHttpOmegaSecretProvider({ id: "svc", endpoint, fetch });
    assert.equal((await resolveOmegaSecretReference(provider, { name: "T" })).evidence.status, "resolved", endpoint);
    assert.equal(calls.length, 1);
  }
});

test("a redirect is not followed: the secret is failed, and only the endpoint receives the headers", async () => {
  const { calls, fetch } = answering(307);
  const provider = createHttpOmegaSecretProvider({ id: "svc", endpoint: "https://secrets.test/r", fetch });
  const { evidence } = await resolveOmegaSecretReference(provider, { name: "T" });
  assert.equal(evidence.status, "failed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.init.redirect, "manual");
});

test("HTTP 401 and 403 are denied, 404 is missing, any other error is failed", async () => {
  assert.equal((await statusFor(401)).evidence.status, "denied");
  assert.equal((await statusFor(403)).evidence.status, "denied");
  assert.equal((await statusFor(404)).evidence.status, "missing");
  assert.equal((await statusFor(500)).evidence.status, "failed");
  assert.equal((await statusFor(429)).evidence.status, "failed");
  assert.match((await statusFor(503)).evidence.summary, /returned HTTP 503 for T/);
});

test("a 200 with no value takes the body's status, missing when it gives none", async () => {
  assert.equal((await statusFor(200, "")).evidence.status, "missing", "an empty body");
  assert.equal((await statusFor(200, JSON.stringify({ value: "" }))).evidence.status, "missing");
  const denied = await statusFor(200, JSON.stringify({ status: "denied", summary: "Rotation in progress." }));
  assert.equal(denied.evidence.status, "denied");
  assert.equal(denied.evidence.summary, "Rotation in progress.");
  assert.equal((await statusFor(200, JSON.stringify({ status: "gone" }))).evidence.status, "missing");
});

test("a value comes back with the body's version, expiresAt and metadata", async () => {
  const body = { value: "v", version: "9", expiresAt: "2026-09-26T10:00:00.000Z", metadata: { lease: "l-1" } };
  const { value, evidence } = await statusFor(200, JSON.stringify(body));
  assert.equal(value, "v");
  assert.equal(evidence.status, "resolved");
  assert.equal(evidence.version, "9");
  assert.equal(evidence.expiresAt, "2026-09-26T10:00:00.000Z");
  assert.deepEqual(evidence.metadata, { lease: "l-1" });
  assert.equal(evidence.providerKind, "http");
});

test("a body that is not JSON, and a fetch that is not a function, give failed", async () => {
  const garbled = await statusFor(200, "<html>");
  assert.equal(garbled.evidence.status, "failed");
  assert.match(garbled.evidence.summary, /failed while resolving T/);
  const provider = createHttpOmegaSecretProvider({
    id: "svc",
    endpoint: "https://secrets.test/r",
    fetch: 42 as unknown as typeof fetch
  });
  const noFetch = await resolveOmegaSecretReference(provider, { name: "T" });
  assert.equal(noFetch.evidence.status, "failed");
  assert.match(noFetch.evidence.summary, /fetch is unavailable/);
});

test("the fetch option wraps every request: here a timeout turns a hung service into failed", async (t) => {
  t.mock.method(console, "log", () => {});
  const service = await startSecretService();
  t.after(() => service.stop());
  const provider = createHttpOmegaSecretProvider({
    id: "svc",
    endpoint: service.url,
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(100) })
  });
  const slow = await resolveOmegaSecretReference(provider, { name: "SLOW_TOKEN" });
  assert.equal(slow.evidence.status, "failed");
  assert.match(slow.evidence.summary, /abort|timeout/i);
  const plain = createHttpOmegaSecretProvider({ id: "svc", endpoint: service.url });
  const waited = await resolveOmegaSecretReference(plain, { name: "SLOW_TOKEN" });
  assert.equal(waited.value, "tok-slow", "with no fetch option the provider waits for the answer");
});

test("fixed: a service that answers status resolved with no value: missing, and adapters are blocked", async () => {
  const { fetch } = answering(200, JSON.stringify({ status: "resolved" }));
  const provider = createHttpOmegaSecretProvider({ id: "svc", endpoint: "https://secrets.test/r", fetch });
  const resolution = await resolveOmegaSecretReference(provider, { name: "ENGINE_TOKEN" });
  assert.equal(resolution.evidence.status, "missing");
  assert.equal("value" in resolution, false);

  const reference = { name: "ENGINE_TOKEN" };
  const workflow = await resolveOmegaWorkflowRuntimeAdapterCredentials(
    { id: "engine", credentials: [{ id: "token", reference }] },
    provider
  );
  assert.equal(workflow.status, "blocked");
  assert.deepEqual(workflow.values, {});
  const realtime = await resolveOmegaRealtimeAdapterCredentials(
    { id: "room", credentials: [{ id: "key", use: "api_key", reference }] },
    provider
  );
  assert.equal(realtime.status, "blocked");
  assert.deepEqual(realtime.values, {});
  assert.equal(realtime.records[0]!.present, false);
});
