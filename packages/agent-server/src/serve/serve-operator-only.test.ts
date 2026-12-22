// Under omega serve the deployment's operator (the serve bearer with no project authentication, or the platform's
// service identity) can edit a node's source, set and forget session model keys, try a model call again, start and read
// a deploy and use samples. An app end user (a `user` principal from the project's authenticate hook), a channel and a
// dispatch subject cannot, whatever the project's handlers say: the front refuses with 403 before any handler runs.
// Three layers: a unit test of decideServeRequest, the front server in front of a recording Studio, and the real agent
// server (front, Studio, worker) on the serve fixture.
import { createServer, type IncomingHttpHeaders } from "node:http";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { studioOpenApiDocument } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { decideServeRequest, SERVE_ACTION_TABLE, serveActionOf, type ServeAuthHandler, type ServeAuthRequest, type ServePrincipal } from "./auth/actions.js";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import { SERVE_MOUNTS } from "./mounts/index.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { mintServeToken, serveTokenDigest } from "./token.js";

// Hermetic: no test here opens a connection to a non-loopback host. A real vendor host (a model key check goes to the
// provider's own URL) is refused and recorded; Studio reports a refused check as "unreachable", so the test would pass
// by accident, and the afterEach below fails it instead.
const loopbackHost = (host: unknown) => host === undefined || host === "" || host === "localhost" || host === "::1" || /^127\./.test(String(host)) || /^::ffff:127\./.test(String(host));
const nonLoopback: string[] = [];
function refuseNonLoopback(args: unknown[]): void {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === "object" && first !== null ? ((first as { host?: string; path?: string }).path !== undefined ? undefined : (first as { host?: string }).host) : typeof args[1] === "string" ? args[1] : undefined;
  if (loopbackHost(host)) return;
  nonLoopback.push(String(host));
  throw new Error(`hermetic test: refused a connect to ${String(host)}`);
}
beforeAll(() => {
  const socketConnect = net.Socket.prototype.connect;
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket, ...args: unknown[]) { refuseNonLoopback(args); return (socketConnect as (...a: unknown[]) => net.Socket).apply(this, args); });
  const tlsConnect = tls.connect;
  vi.spyOn(tls, "connect").mockImplementation(((...args: unknown[]) => { refuseNonLoopback(args); return (tlsConnect as (...a: unknown[]) => tls.TLSSocket)(...args); }) as typeof tls.connect);
});
afterEach(() => { expect(nonLoopback.splice(0), "connects to a non-loopback host").toEqual([]); });

const REASON = "Only the deployment's operator can do this; app users cannot.";
const OPERATOR_SENTENCE = "Under omega serve only the deployment's operator can call this; app users get 403.";

interface Group { readonly name: string; readonly operations: ReadonlyArray<{ readonly id: string; readonly method: string; readonly path: string; readonly body?: unknown }> }
const GROUPS: readonly Group[] = [
  { name: "node source", operations: [
    { id: "getNodeSource", method: "GET", path: "/studio/v1/entries/greet/nodes/greeter/source" },
    { id: "saveNodeSource", method: "PUT", path: "/studio/v1/entries/greet/nodes/greeter/source", body: { content: "x", baseHash: "y" } },
    { id: "undoNodeSource", method: "POST", path: "/studio/v1/entries/greet/nodes/greeter/source/undo", body: { hash: "y" } }] },
  { name: "team", operations: [
    { id: "addTeamMember", method: "POST", path: "/studio/v1/entries/greet/team", body: { agentId: "reviewer" } }] },
  { name: "model keys", operations: [
    { id: "setModelKey", method: "POST", path: "/studio/v1/model-keys", body: { provider: "openai", key: "not-a-key" } },
    { id: "forgetModelKey", method: "DELETE", path: "/studio/v1/model-keys/openai" }] },
  { name: "Try this call", operations: [
    { id: "getRunCallTry", method: "GET", path: "/studio/v1/runs/no-such-run/calls/no-such-call/try" },
    { id: "tryRunCall", method: "POST", path: "/studio/v1/runs/no-such-run/calls/no-such-call/try", body: {} }] },
  { name: "deploy", operations: [
    { id: "getDeploy", method: "GET", path: "/studio/v1/deploy" },
    { id: "startDeploy", method: "POST", path: "/studio/v1/deploy", body: {} },
    { id: "getDeployToken", method: "GET", path: "/studio/v1/deploy/token?attempt=1&attemptId=x" }] },
  { name: "samples", operations: [
    { id: "getSamples", method: "GET", path: "/studio/v1/samples" },
    { id: "createSample", method: "POST", path: "/studio/v1/samples", body: { sample: "support-desk" } }] }
];
const ALL = GROUPS.flatMap((group) => group.operations);
// Stopping, resuming and erasing the deployment are operator-only too; serve-deployment-control.test.ts exercises them (the real server here would stop itself).
const DEPLOYMENT_CONTROL = ["stopDeployment", "resumeDeployment", "eraseDeploymentData"];
// The project memory store (--memory-store) is the operator's too; cli serve-command.memory-store.test.ts exercises it over a real server.
const PROJECT_MEMORY = ["listProjectMemoryRecords", "listProjectMemoryBlocks", "eraseProjectMemory"];

describe("decideServeRequest: the operator-only operations", () => {
  const requestOf = (id: string, principal: ServePrincipal): ServeAuthRequest => ({ ...serveActionOf(id)!, operationId: id, method: "GET", pathname: "/studio/v1/x", principal });
  it("covers the thirteen operations the owner turned on", () => { expect(ALL.map((operation) => operation.id)).toHaveLength(13); });

  it.each(ALL.map((operation) => operation.id))("%s: a user, channel or dispatch principal gets 403 before any handler; token and service go on to the handlers", async (id) => {
    const handler = vi.fn<ServeAuthHandler>(() => ({ allow: true }));
    for (const principal of [{ kind: "user", id: "alice" }, { kind: "channel", id: "channel:x" }, { kind: "dispatch", id: "d" }] as const) {
      expect(await decideServeRequest({ "*": handler }, requestOf(id, principal)), `${id} ${principal.kind}`).toEqual({ allow: false, status: 403, reason: REASON });
    }
    expect(handler).not.toHaveBeenCalled();
    for (const principal of [{ kind: "token" }, { kind: "service" }] as const) {
      expect(await decideServeRequest({ "*": handler }, requestOf(id, principal)), `${id} ${principal.kind}`).toEqual({ allow: true });
    }
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("a handler that denies still denies the operator (the handlers decide after the operator check)", async () => {
    const deny: ServeAuthHandler = () => ({ allow: false, status: 403, reason: "no" });
    expect(await decideServeRequest({ "*": deny }, requestOf("saveNodeSource", { kind: "token" }))).toEqual({ allow: false, status: 403, reason: "no" });
  });
});

describe("the serve OpenAPI document and the action table agree on operator-only operations", () => {
  it("every operatorOnly row is marked x-omega-serve-operator-only with the one sentence, none is marked refused, and no other operation is marked", () => {
    const paths = studioOpenApiDocument({ mode: "serve" }).paths as Record<string, Record<string, Record<string, unknown>>>;
    const operations = Object.values(paths).flatMap((methods) => Object.values(methods));
    const marked = operations.filter((operation) => operation["x-omega-serve-operator-only"] === true).map((operation) => String(operation.operationId)).sort();
    const rows = Object.entries(SERVE_ACTION_TABLE).filter(([, row]) => (row as { operatorOnly?: boolean }).operatorOnly === true).map(([id]) => id).sort();
    expect(rows).toEqual([...ALL.map((operation) => operation.id), ...DEPLOYMENT_CONTROL, ...PROJECT_MEMORY, "getChatSessionTranscript"].sort());
    expect(marked).toEqual(rows);
    for (const operation of operations.filter((item) => rows.includes(String(item.operationId)))) {
      expect(operation["x-omega-serve-refused"], String(operation.operationId)).toBeUndefined();
      expect(String(operation.summary), String(operation.operationId)).toContain(OPERATOR_SENTENCE);
    }
  });
});

// ---- the front server in front of a recording Studio ------------------------------------------------------------------

const TOKEN = "synthetic-operator-only-serve-token-0000000000000";
const PRIVATE = "synthetic-operator-only-private-token-000000000";
const PLATFORM = "synthetic-operator-only-platform-credential-00";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function front(withProjectAuth: boolean) {
  const reached: string[] = [];
  const upstream = createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const asked: string[] = [];
  const options = {
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN), upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    origins: new ServeOriginPolicy([]), studioPage: false, health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), draining: () => false, env: {},
    // An allow-all handler: only the operator check can keep an app user out.
    auth: { "*": (request: ServeAuthRequest) => { asked.push(request.operationId); return { allow: true as const }; } },
    mounts: [...SERVE_MOUNTS],
    ...(withProjectAuth ? {
      platformCredentialDigest: serveTokenDigest(PLATFORM),
      authenticate: ({ headers }: { headers: IncomingHttpHeaders }) => headers["x-omega-project-authorization"] === "Bearer alice" ? { kind: "user" as const, id: "alice" } : null
    } : {})
  } as unknown as FrontServerOptions;
  const server = await startFrontServer(options);
  cleanups.push(() => server.close(100));
  const call = async (operation: (typeof ALL)[number], headers: Record<string, string>) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${operation.path}`, {
      method: operation.method, headers: { ...headers, ...(operation.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(operation.body === undefined ? {} : { body: JSON.stringify(operation.body) })
    });
    return { status: response.status, body: await response.json().catch(() => undefined) as any };
  };
  return { reached, asked, call };
}

describe("the front server: operator-only operations", () => {
  it.each(ALL.map((operation) => [operation.id, operation] as const))("%s: the serve bearer without project authentication is the operator and reaches Studio", async (_id, operation) => {
    const server = await front(false);
    const answer = await server.call(operation, { authorization: `Bearer ${TOKEN}` });
    expect(answer.status).toBe(200);
    expect(server.reached).toHaveLength(1);
    expect(server.asked).toEqual([operation.id]);
  });

  it.each(ALL.map((operation) => [operation.id, operation] as const))("%s: the platform's service identity reaches Studio; a project user is refused 403 with the fixed reason, though a handler allows everything", async (_id, operation) => {
    const server = await front(true);
    const service = await server.call(operation, { authorization: `Bearer ${TOKEN}`, "x-omega-platform-authorization": `Bearer ${PLATFORM}` });
    expect(service.status).toBe(200);
    expect(server.reached).toHaveLength(1);
    const user = await server.call(operation, { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer alice" });
    expect(user.status).toBe(403);
    expect(user.body.error.message).toBe(REASON);
    // Nothing reached Studio, and the allow-all handler was never asked for the user's request.
    expect(server.reached).toHaveLength(1);
    expect(server.asked).toEqual([operation.id]);
  });
});

// ---- the real agent server ---------------------------------------------------------------------------------------------

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const REAL_TOKEN = mintServeToken();
let dir: string;
let operator: AgentServerHandle;
let guarded: AgentServerHandle;
const fixtureTree = () => readdirSync(FIXTURE, { recursive: true }).map(String).sort().join("\n");
const hashOf = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-serve-operator-only-"));
  operator = await startAgentServer({ projectPath: FIXTURE, port: 0, token: REAL_TOKEN, storePath: path.join(dir, "token.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" } });
  guarded = await startAgentServer({
    projectPath: FIXTURE, port: 0, token: REAL_TOKEN, storePath: path.join(dir, "auth.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" },
    platformCredentialDigest: serveTokenDigest(PLATFORM),
    authenticate: ({ headers }) => headers["x-omega-project-authorization"] === "Bearer alice" ? { kind: "user", id: "alice" } : null,
    auth: { "*": () => ({ allow: true }) }
  });
}, 120_000);
afterAll(async () => { await operator?.close(); await guarded?.close(); await rm(dir, { recursive: true, force: true }); });

async function call(handle: AgentServerHandle, operation: (typeof ALL)[number], headers: Record<string, string>) {
  const response = await fetch(handle.url + operation.path, {
    method: operation.method, headers: { ...headers, ...(operation.body === undefined ? {} : { "content-type": "application/json" }) },
    ...(operation.body === undefined ? {} : { body: JSON.stringify(operation.body) })
  });
  const text = await response.text();
  let body: any; try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}
const operatorHeaders = { authorization: `Bearer ${REAL_TOKEN}` };
const serviceHeaders = { authorization: `Bearer ${REAL_TOKEN}`, "x-omega-platform-authorization": `Bearer ${PLATFORM}` };
const userHeaders = { authorization: `Bearer ${REAL_TOKEN}`, "x-omega-project-authorization": "Bearer alice" };
const byId = (id: string) => ALL.find((operation) => operation.id === id)!;

describe("the real omega serve: what the operator reaches", () => {
  it("node source: the operator's read and stale save reach Studio's handler (the file is read; a stale hash writes nothing)", async () => {
    const before = hashOf(path.join(FIXTURE, "entries", "greet.ts"));
    const read = await call(operator, byId("getNodeSource"), operatorHeaders);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ entryId: "greet", nodeId: "greeter", file: "entries/greet.ts" });
    const wrong = `${String(read.body.hash).slice(0, -1)}${String(read.body.hash).endsWith("0") ? "1" : "0"}`;
    const stale = await call(operator, { ...byId("saveNodeSource"), body: { baseHash: wrong, content: String(read.body.content) + "\n// edited\n" } }, operatorHeaders);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("source_changed");
    expect(hashOf(path.join(FIXTURE, "entries", "greet.ts"))).toBe(before);
  }, 30_000);

  it("team: the operator's add reaches Studio's handler (an agent the entry does not carry: 404 agent_not_found); an app user gets 403", async () => {
    const answer = await call(operator, byId("addTeamMember"), operatorHeaders);
    expect(answer.status, JSON.stringify(answer.body)).toBe(404);
    expect(answer.body.error.code).toBe("agent_not_found");
    expect(answer.body.error.message).toBe('Greet carries no agent "reviewer". Run omega team list --entry greet to see its agents.');
    const refused = await call(guarded, byId("addTeamMember"), userHeaders);
    expect(refused.status).toBe(403);
  }, 30_000);

  it("model keys: the operator's request reaches Studio's handler, not the front's refusal", async () => {
    const give = await call(operator, { ...byId("setModelKey"), body: { provider: "no-such-provider", key: "x" } }, operatorHeaders);
    expect(give.status).toBe(404);
    expect(give.body.error.code).toBe("not_found");
    const forget = await call(operator, { ...byId("forgetModelKey"), path: "/studio/v1/model-keys/no-such-provider" }, operatorHeaders);
    expect(forget.status).toBe(404);
  }, 30_000);

  it("Try this call: the operator's request reaches Studio's handler (no such run: 404)", async () => {
    for (const id of ["getRunCallTry", "tryRunCall"]) {
      const answer = await call(operator, byId(id), operatorHeaders);
      expect(answer.status, id).toBe(404);
      expect(answer.body.error.code, id).not.toBe("forbidden");
    }
  }, 30_000);

  it("deploy: the status reads idle; starting a deploy and reading its token answer 409 deploy_unavailable with a setup sentence, never 500 or a silent success", async () => {
    const status = await call(operator, byId("getDeploy"), operatorHeaders);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ state: "idle", attempt: 0 });
    for (const id of ["startDeploy", "getDeployToken"]) {
      const answer = await call(operator, byId(id), operatorHeaders);
      expect(answer.status, id).toBe(409);
      expect(answer.body.error.code, id).toBe("deploy_unavailable");
      expect(String(answer.body.error.message), id).toMatch(/omega deploy/);
    }
  }, 30_000);

  it("samples: the operator lists them, and a create in a project that has agents is Studio's own refusal, writing nothing", async () => {
    const tree = fixtureTree();
    expect((await call(operator, byId("getSamples"), operatorHeaders)).status).toBe(200);
    const created = await call(operator, byId("createSample"), operatorHeaders);
    expect(created.status).not.toBe(403);
    expect(created.status).not.toBe(201);
    expect(fixtureTree()).toBe(tree);
  }, 30_000);

  it("/info advertises the features the operator can use", async () => {
    const info = await (await fetch(`${operator.url}/studio/v1/info`, { headers: operatorHeaders })).json() as { capabilities: string[] };
    for (const feature of ["source-edit", "model-keys", "samples"]) expect(info.capabilities, feature).toContain(feature);
  }, 30_000);
});

describe("the real omega serve with project authentication: the service identity is the operator, an app user is not", () => {
  it.each(ALL.map((operation) => [operation.id, operation] as const))("%s: service is not refused; a user gets 403 with the fixed reason even with an allow-all handler", async (id, operation) => {
    // setModelKey carries a real provider id in GROUPS; the service call would make Studio check the key at that provider's host.
    // An unknown provider is still Studio's own answer (404, not the front's 403) and stays on loopback.
    const probe = id === "setModelKey" ? { ...operation, body: { provider: "no-such-provider", key: "x" } } : operation;
    const service = await call(guarded, probe, serviceHeaders);
    expect(service.status, id).not.toBe(403);
    expect(service.status, id).not.toBe(401);
    const user = await call(guarded, operation, userHeaders);
    expect(user.status, id).toBe(403);
    expect(user.body.error).toEqual({ code: "forbidden", message: REASON });
  }, 30_000);

  it("a refused user changes nothing: no source file or sample written, no key held, no deploy started", async () => {
    const file = path.join(FIXTURE, "entries", "greet.ts");
    const before = { hash: hashOf(file), tree: fixtureTree() };
    for (const operation of ALL) await call(guarded, operation, userHeaders);
    expect({ hash: hashOf(file), tree: fixtureTree() }).toEqual(before);
    const keys = await call(guarded, { id: "getModelKeys", method: "GET", path: "/studio/v1/model-keys" }, serviceHeaders);
    for (const provider of keys.body.providers as Array<{ source: string | null }>) expect(provider.source).not.toBe("session");
    const deploy = await call(guarded, byId("getDeploy"), serviceHeaders);
    expect(deploy.body).toMatchObject({ state: "idle", attempt: 0 });
  }, 30_000);
});
