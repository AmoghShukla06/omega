import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import type { ChatMcpServerConfig } from "./config.js";
import { loadChatMcpTools, resetMcpLiveGateForTests, resolveMcpHttpAuthToken } from "./mcp-bridge.js";
import {
  classifyMcpReauth,
  loginMcpServer,
  McpOAuthError,
  refreshMcpServerToken,
  resolveMcpOAuthProvider,
  type McpServerOAuthConfig
} from "./mcp-oauth.js";
import { getMcpBearerToken, getMcpToken, setMcpToken } from "./mcp-token-store.js";

// Exercise the real login/store/bridge. Only network I/O is replaced; the transport stub
// observes header presence, never retains or reports header values, and never calls fetch.
// OAuth metadata already exists on McpOAuthServerEntry, although ChatMcpServerConfig
// does not yet declare it. This intersection passes that same runtime entry to both APIs.
type OAuthServer = ChatMcpServerConfig & { readonly oauth: McpServerOAuthConfig };
const accessNeedle = (id: string): string => ["fixture", "access", id, "only"].join("-");
const refreshNeedle = (id: string): string => ["fixture", "refresh", id, "only"].join("-");
const instant = 1_800_000_000_000;

function configuredServer(): OAuthServer {
  return {
    name: "café",
    url: "http://127.0.0.1:43101/mcp/a",
    oauth: {
      authorizeUrl: "http://127.0.0.1:43103/authorize",
      tokenUrl: "http://127.0.0.1:43103/token",
      clientId: "fixture-client",
      scopes: []
    }
  };
}

function responseFor(id: string): Response {
  return new Response(JSON.stringify({
    access_token: accessNeedle(id),
    refresh_token: refreshNeedle(id),
    expires_in: 3600
  }), { status: 200, headers: { "content-type": "application/json" } });
}

async function login(server: OAuthServer, env: NodeJS.ProcessEnv, id: string): Promise<void> {
  const resolved = resolveMcpOAuthProvider(server);
  expect(resolved.ok, "SETUP: OAuth metadata resolves").toBe(true);
  if (!resolved.ok) throw new Error("SETUP: OAuth metadata unavailable");
  await loginMcpServer({
    server: server.name,
    provider: resolved.provider,
    env,
    paste: true,
    readPaste: async () => ["fixture", "code"].join("-"),
    log: () => undefined,
    fetch: async () => responseFor(id),
    // Two logins deliberately share a timestamp: wall-clock equality is not generation identity.
    now: () => instant
  });
  expect(getMcpToken(server.name, env)?.accessToken.reveal() === accessNeedle(id),
    "SETUP: login persisted the synthetic identity").toBe(true);
}

async function probe(server: OAuthServer, env: NodeJS.ProcessEnv) {
  let sawAuthorization = false;
  let reachedTarget = false;
  const network: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    expect(url === server.url, "SETUP: transport reached the configured fixture").toBe(true);
    reachedTarget = true;
    const present = new Headers(init?.headers).has("authorization");
    sawAuthorization ||= present;
    if (!present) return new Response(null, { status: 401 });
    const body = JSON.parse(String(init?.body)) as { id?: number; method?: string };
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = body.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : { tools: [{ name: "probe", description: "fixture", inputSchema: { type: "object", properties: {} } }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  vi.stubGlobal("fetch", network);
  try {
    const result = await loadChatMcpTools([server], { env });
    const diagnostic = result.diagnostics[0];
    return {
      sawAuthorization,
      reachedTarget,
      imported: diagnostic?.status === "imported" && result.tools.filter((tool) => !/mcp_(resources|prompts)$/u.test(tool.name)).length === 1,
      authorizationRequired: diagnostic?.status === "unavailable" &&
        (diagnostic.failure === "needs-oauth" || classifyMcpReauth(diagnostic.error ?? ""))
    };
  } finally {
    vi.unstubAllGlobals();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("MCP-BEARER-BINDING", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-binding-"));
    // No ambient home, profile, secret environment or live credential can enter the fixture.
    env = { HOME: home, USERPROFILE: home, OMEGA_HOME: home };
    resetMcpLiveGateForTests();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    resetMcpLiveGateForTests();
    await rm(home, { recursive: true, force: true });
  });

  it("B1-ORIGIN", async () => {
    const original = configuredServer();
    await login(original, env, "b1-origin");
    const observed = await probe({ ...original, url: "http://127.0.0.1:43102/mcp/a" }, env);
    expect.soft(!observed.sawAuthorization, "B1-ORIGIN: changed origin receives no authorization").toBe(true);
    expect.soft(observed.authorizationRequired, "B1-ORIGIN: caller receives authorization-required path").toBe(true);
  });

  it("B1-PATH", async () => {
    const original = configuredServer();
    await login(original, env, "b1-path");
    const observed = await probe({ ...original, url: "http://127.0.0.1:43101/mcp/b" }, env);
    expect.soft(!observed.sawAuthorization, "B1-PATH: changed resource path receives no authorization").toBe(true);
    expect.soft(observed.authorizationRequired, "B1-PATH: caller receives authorization-required path").toBe(true);
  });

  it("B2", async () => {
    const original = configuredServer();
    await login(original, env, "b2");
    // NFD is already refused at the baseline; case and surrounding-space aliases are not.
    // Keep all three controls in this case so future normalization cannot reopen the Unicode edge.
    for (const name of [original.name.toUpperCase(), ` ${original.name} `, original.name.normalize("NFD")]) {
      expect.soft(getMcpBearerToken(name, env) === undefined,
        "B2: name alias never returns the stored bearer").toBe(true);
      let refused = false;
      try {
        refused = resolveMcpHttpAuthToken({ ...original, name }, env, () => undefined) === undefined;
      } catch (error) {
        refused = classifyMcpReauth(error);
      }
      expect.soft(refused, "B2: resolver refuses a name alias").toBe(true);
      const observed = await probe({ ...original, name }, env);
      expect.soft(!observed.sawAuthorization, "B2: name alias receives no authorization").toBe(true);
      expect.soft(observed.authorizationRequired, "B2: name alias requires authorization").toBe(true);
    }
  });

  it("B3-ISSUER", async () => {
    const original = configuredServer();
    await login(original, env, "b3-issuer");
    // There is no explicit issuer field in the baseline API: switch the configured
    // authorization-server endpoint pair, keeping resource, name and client unchanged.
    const current: OAuthServer = { ...original, oauth: {
      ...original.oauth,
      authorizeUrl: "http://127.0.0.1:43104/authorize",
      tokenUrl: "http://127.0.0.1:43104/token"
    } };
    const observed = await probe(current, env);
    expect.soft(!observed.sawAuthorization, "B3-ISSUER: changed issuer receives no authorization").toBe(true);
    expect.soft(observed.authorizationRequired, "B3-ISSUER: caller receives authorization-required path").toBe(true);
  });

  it("B3-CLIENT", async () => {
    const original = configuredServer();
    await login(original, env, "b3-client");
    const current: OAuthServer = { ...original, oauth: { ...original.oauth, clientId: "fixture-other-client" } };
    const observed = await probe(current, env);
    expect.soft(!observed.sawAuthorization, "B3-CLIENT: changed client receives no authorization").toBe(true);
    expect.soft(observed.authorizationRequired, "B3-CLIENT: caller receives authorization-required path").toBe(true);
  });

  it("B4", async () => {
    const server = configuredServer();
    // Deliberately the pre-binding record shape, saved through the real durable store.
    setMcpToken({
      server: server.name,
      accessToken: new RedactedSecret(accessNeedle("b4"), "fixture"),
      tokenUrl: server.oauth.tokenUrl!,
      clientId: server.oauth.clientId!,
      updatedAt: new Date(instant).toISOString(),
      source: "login"
    }, env);
    const observed = await probe(server, env);
    expect.soft(!observed.sawAuthorization, "B4: legacy record receives no authorization").toBe(true);
    expect.soft(observed.authorizationRequired, "B4: legacy record requires a new login").toBe(true);
  });

  it("B5", async () => {
    const server = configuredServer();
    await login(server, env, "b5");
    const observed = await probe(server, env);
    expect(observed.reachedTarget && observed.sawAuthorization,
      "B5: matching binding sends authorization to the configured resource").toBe(true);
    expect(observed.imported && !observed.authorizationRequired,
      "B5: matching binding imports the fixture tool").toBe(true);
  });

  it("B6", async () => {
    const server = configuredServer();
    await login(server, env, "b6-generation-n");
    const started = deferred<void>();
    const release = deferred<Response>();
    const refresh = refreshMcpServerToken({
      server: server.name, env, now: () => instant,
      fetch: async () => { started.resolve(); return release.promise; }
    }).then(
      (result) => result.record.accessToken.reveal() === accessNeedle("b6-generation-next"),
      (error: unknown) => error instanceof McpOAuthError
    );
    await started.promise;
    try {
      await login(server, env, "b6-generation-next");
    } finally {
      release.resolve(responseFor("b6-late-refresh"));
    }
    const discarded = await refresh;
    expect.soft(getMcpToken(server.name, env)?.accessToken.reveal() === accessNeedle("b6-generation-next"),
      "B6: newer login generation survives late refresh").toBe(true);
    expect.soft(discarded, "B6: caller never receives the superseded refresh result").toBe(true);
  });

  it("B7", async () => {
    const server = configuredServer();
    await login(server, env, "b7-before");
    const result = await refreshMcpServerToken({
      server: server.name, env, now: () => instant,
      fetch: async () => responseFor("b7-after")
    });
    expect(getMcpToken(server.name, env)?.accessToken.reveal() === accessNeedle("b7-after"),
      "B7: uncontended refresh persists the replacement identity").toBe(true);
    expect(result.record.accessToken.reveal() === accessNeedle("b7-after") && result.record.source === "refresh",
      "B7: uncontended refresh returns the replacement identity").toBe(true);
    expect(getMcpToken(server.name, env)?.refreshToken?.reveal() === refreshNeedle("b7-after"),
      "B7: uncontended refresh keeps the rotated refresh identity").toBe(true);
  });
});
