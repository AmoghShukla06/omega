import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMcpServerConfig } from "./config.js";
import { clearMcpScopeChallenge, createChatMcpClient, loadChatMcpTools, mcpSignInScopes, resetMcpLiveGateForTests } from "./mcp-bridge.js";
import { classifyMcpReauth, loginMcpServer, logoutMcpServer, McpOAuthError, resolveMcpOAuthProvider, type McpServerOAuthConfig } from "./mcp-oauth.js";
import { getMcpToken, loadMcpOAuthReceipts } from "./mcp-token-store.js";

/**
 * gateway-connectors-2197 — an OAuth-bound HTTP MCP server whose access token expired connects by
 * refreshing it with the stored refresh token, instead of telling the user to run `omega mcp login`
 * again. The real login, token store and bridge run; only the network is replaced by a fake MCP
 * endpoint and a fake token endpoint. All credentials are synthetic.
 */

type OAuthServer = ChatMcpServerConfig & { readonly oauth: McpServerOAuthConfig };
const MCP_URL = "http://127.0.0.1:43111/mcp";
const TOKEN_URL = "http://127.0.0.1:43113/token";
const needle = (kind: string, id: string): string => ["fixture", kind, id, "synthetic"].join("-");

function oauthServer(): OAuthServer {
  return {
    name: "notes",
    url: MCP_URL,
    oauth: { authorizeUrl: "http://127.0.0.1:43113/authorize", tokenUrl: TOKEN_URL, clientId: "fixture-client", scopes: [] }
  };
}

async function login(server: OAuthServer, env: NodeJS.ProcessEnv, options: { expiresInSeconds: number; refresh: boolean; at?: number }): Promise<void> {
  const resolved = resolveMcpOAuthProvider(server);
  if (!resolved.ok) throw new Error("SETUP: OAuth metadata unavailable");
  await loginMcpServer({
    server: server.name,
    provider: resolved.provider,
    env,
    paste: true,
    readPaste: async () => "fixture-code",
    log: () => undefined,
    fetch: async () => new Response(JSON.stringify({
      access_token: needle("access", "login"),
      ...(options.refresh ? { refresh_token: needle("refresh", "login") } : {}),
      expires_in: options.expiresInSeconds
    }), { status: 200, headers: { "content-type": "application/json" } }),
    now: () => options.at ?? Date.now()
  });
}

interface Network {
  readonly mcp: { method: string; authorization: string | null }[];
  readonly token: URLSearchParams[];
  /** Bearer values the MCP endpoint accepts. */
  readonly accepted: Set<string>;
}

/** One stubbed global fetch for both the MCP endpoint and the OAuth token endpoint. */
function stubNetwork(tokenReply: () => Response): Network {
  const network: Network = { mcp: [], token: [], accepted: new Set() };
  vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === TOKEN_URL) {
      network.token.push(new URLSearchParams(String(init?.body)));
      return tokenReply();
    }
    expect(url, "SETUP: only the fixture endpoints are reached").toBe(MCP_URL);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
    const authorization = headers.get("authorization");
    network.mcp.push({ method: body.method, authorization });
    const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (bearer === undefined || !network.accepted.has(bearer)) return new Response("unauthorized", { status: 401 });
    if (body.id === undefined) return new Response(null, { status: 202 });
    const result = body.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : body.method === "tools/list"
        ? { tools: [{ name: "find", description: "fixture", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: "found" }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  return network;
}

const refreshed = (id: string): Response => new Response(JSON.stringify({
  access_token: needle("access", id), refresh_token: needle("refresh", id), expires_in: 3600
}), { status: 200, headers: { "content-type": "application/json" } });

const rejected = (): Response => new Response(JSON.stringify({
  error: "invalid_grant", error_description: `refresh token ${needle("refresh", "login")} is revoked`
}), { status: 400, headers: { "content-type": "application/json" } });

function expectNoCredential(value: unknown): void {
  const text = JSON.stringify(value) + String(value instanceof Error ? `${value.message}\n${value.stack ?? ""}` : "");
  for (const secret of [needle("access", "login"), needle("refresh", "login"), needle("access", "r1"), needle("refresh", "r1")]) {
    expect(text).not.toContain(secret);
  }
}

describe("MCP OAuth refresh through the bridge", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-refresh-"));
    env = { HOME: home, USERPROFILE: home, OMEGA_HOME: home };
    resetMcpLiveGateForTests();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    resetMcpLiveGateForTests();
    clearMcpScopeChallenge("notes");
    await rm(home, { recursive: true, force: true });
  });

  it("an expired bearer plus a stored refresh token connects without re-login", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true, at: Date.now() - 2 * 3600_000 });
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "r1"));

    const result = await loadChatMcpTools([server], { env });

    expect(result.diagnostics[0]?.status).toBe("imported");
    expect(result.tools.filter((tool) => !/mcp_(resources|prompts)$/u.test(tool.name))).toHaveLength(1);
    expect(network.token).toHaveLength(1);
    expect(network.token[0]?.get("grant_type")).toBe("refresh_token");
    expect(network.token[0]?.get("refresh_token")).toBe(needle("refresh", "login"));
    // The expired bearer never left the process; every MCP request carried the refreshed one.
    expect(network.mcp.length).toBeGreaterThan(0);
    expect(network.mcp.every((entry) => entry.authorization === `Bearer ${needle("access", "r1")}`)).toBe(true);
    // The rotated record is persisted (atomically, by refreshMcpServerToken) with a refresh receipt.
    expect(getMcpToken(server.name, env)?.accessToken.reveal()).toBe(needle("access", "r1"));
    expect(getMcpToken(server.name, env)?.refreshToken?.reveal()).toBe(needle("refresh", "r1"));
    expect(loadMcpOAuthReceipts(env).map((receipt) => receipt.event)).toContain("refresh");
    expectNoCredential(result.notes);
    expectNoCredential(result.diagnostics);
  });

  it("a bearer valid for at least 60 more seconds is used as stored, without a refresh", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true });
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "login"));

    const result = await loadChatMcpTools([server], { env });

    expect(result.diagnostics[0]?.status).toBe("imported");
    expect(network.token).toHaveLength(0);
  });

  it("a bearer expiring within 60 seconds is refreshed before the first request", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 30, refresh: true });
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "r1"));

    const result = await loadChatMcpTools([server], { env });

    expect(result.diagnostics[0]?.status).toBe("imported");
    expect(network.token).toHaveLength(1);
    expect(network.mcp.every((entry) => entry.authorization === `Bearer ${needle("access", "r1")}`)).toBe(true);
  });

  it("a mid-session 401 refreshes once and the tool call succeeds", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true });
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "login"));
    const client = createChatMcpClient(server, env);
    await client.listTools();
    expect(network.token).toHaveLength(0);
    // The server revokes the access token early (it still looked valid locally).
    network.accepted.clear();
    network.accepted.add(needle("access", "r1"));

    const call = await client.callTool("find", {});

    expect(call.isError).not.toBe(true);
    expect(network.token).toHaveLength(1);
    expect(network.mcp.filter((entry) => entry.method === "tools/call").map((entry) => entry.authorization)).toEqual(
      [`Bearer ${needle("access", "login")}`, `Bearer ${needle("access", "r1")}`]
    );
    expectNoCredential(call);
  });

  it("a repeating 403 insufficient_scope asks for re-auth each time and never starts a sign-in itself", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true });
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "login"));
    // The sign-in was granted without the scope a tool needs: the server answers every tool call with 403.
    const granted = globalThis.fetch;
    let denied = 0;
    vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as { method?: string } : {};
      if (body.method !== "tools/call") return await granted(input, init);
      denied += 1;
      return new Response("forbidden", {
        status: 403,
        headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="notes:write"' }
      });
    }) as typeof fetch);
    const loaded = await loadChatMcpTools([server], { env });
    const find = loaded.tools[0]!;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await find.execute({}, {} as never);
      // Headless callers get the scope and the exact sign-in that grants it.
      expect(result).toMatchObject({
        status: "needs_reauth",
        server: "notes",
        action: "omega mcp login notes --oauth-scope notes:write",
        message: expect.stringContaining("notes:write")
      });
      expectNoCredential(result);
    }
    expect(denied).toBeGreaterThanOrEqual(2);
    expect(network.token).toHaveLength(0);
    // The re-auth the person starts asks for the scope the server challenged with.
    expect(mcpSignInScopes(server.name, env, [])).toContain("notes:write");
  });

  it("prints only plain scope tokens from a challenge into the sign-in command", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true });
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "login"));
    const granted = globalThis.fetch;
    vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as { method?: string } : {};
      if (body.method !== "tools/call") return await granted(input, init);
      return new Response("forbidden", {
        status: 403,
        headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="--paste notes:write $(id) -x"' }
      });
    }) as typeof fetch);
    const loaded = await loadChatMcpTools([server], { env });
    const result = await loaded.tools[0]!.execute({}, {} as never);
    expect(result).toMatchObject({ status: "needs_reauth", action: "omega mcp login notes --oauth-scope notes:write" });
  });

  it("after a scope challenge, a later tool error that mentions 403 surfaces as that tool error", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true });
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "login"));
    const granted = globalThis.fetch;
    const replies: ((id: number) => Response)[] = [
      () => new Response("forbidden", {
        status: 403,
        headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="notes:write"' }
      }),
      (id) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "upstream returned 403 for issue #403" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      }),
      () => new Response("forbidden by the upstream permission check", { status: 403 })
    ];
    vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as { id?: number; method?: string } : {};
      if (body.method !== "tools/call") return await granted(input, init);
      return replies.shift()!(body.id ?? 0);
    }) as typeof fetch);
    const loaded = await loadChatMcpTools([server], { env });
    const find = loaded.tools[0]!;

    expect(await find.execute({}, {} as never)).toMatchObject({ status: "needs_reauth", server: "notes" });
    const upstream = await Promise.resolve(find.execute({}, {} as never)).then((value) => value, (error: unknown) => error);
    expect(upstream).toBeInstanceOf(Error);
    expect((upstream as Error).message).toContain("upstream returned 403 for issue #403");
    const plain = await Promise.resolve(find.execute({}, {} as never)).then((value) => value, (error: unknown) => error);
    expect(plain).toBeInstanceOf(Error);
    expect((plain as Error).message).toContain("403");
    expect(replies).toHaveLength(0);
  });

  it("a failed refresh (invalid_grant) gives the existing re-login signal", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true, at: Date.now() - 2 * 3600_000 });
    const network = stubNetwork(rejected);

    const error = await createChatMcpClient(server, env).listTools().then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(McpOAuthError);
    expect((error as McpOAuthError).message).toBe("Unauthorized");
    expect((error as McpOAuthError).status).toBe(401);
    expect(network.token).toHaveLength(1);
    expect(network.mcp).toHaveLength(0);
    expectNoCredential(error);

    const result = await loadChatMcpTools([server], { env });
    expect(result.diagnostics[0]?.status).toBe("unavailable");
    expect(classifyMcpReauth(result.diagnostics[0]?.error ?? "")).toBe(true);
    expectNoCredential(result.notes);
    expectNoCredential(result.diagnostics);
    // The user sees exactly today's re-login copy: the same note as a server with no usable stored login.
    logoutMcpServer(server.name, env);
    const control = await loadChatMcpTools([server], { env });
    expect(control.diagnostics[0]?.status).toBe("unavailable");
    expect(result.notes).toEqual(control.notes);
    expect(result.diagnostics[0]?.failure).toBe(control.diagnostics[0]?.failure);
  });

  it("an expired bearer without a refresh token gives the re-login signal, without a token request", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: false, at: Date.now() - 2 * 3600_000 });
    const network = stubNetwork(() => refreshed("r1"));

    const error = await createChatMcpClient(server, env).listTools().then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(McpOAuthError);
    expect((error as McpOAuthError).status).toBe(401);
    expect(network.token).toHaveLength(0);
    expect(network.mcp).toHaveLength(0);
  });

  it("a network failure during refresh gives the re-login signal", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true, at: Date.now() - 2 * 3600_000 });
    stubNetwork(() => { throw new TypeError("fetch failed"); });

    const error = await createChatMcpClient(server, env).listTools().then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(McpOAuthError);
    expect((error as McpOAuthError).message).toBe("Unauthorized");
  });

  it("a mid-session 401 whose refresh fails surfaces the 401 (needs re-auth), not a credential", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true });
    const network = stubNetwork(rejected);
    network.accepted.add(needle("access", "login"));
    const client = createChatMcpClient(server, env);
    await client.listTools();
    network.accepted.clear();

    const outcome = await client.callTool("find", {}).then((value) => value, (caught: unknown) => caught);

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/401/u);
    expect(network.token).toHaveLength(1);
    expect(network.mcp.filter((entry) => entry.method === "tools/call")).toHaveLength(1);
    expectNoCredential(outcome);
  });

  it("a non-OAuth bearer server is unchanged: static token, no refresh, no retry", async () => {
    const server: ChatMcpServerConfig = { name: "plain", url: MCP_URL, authTokenEnv: "PLAIN_MCP_TOKEN" };
    const plainEnv = { ...env, PLAIN_MCP_TOKEN: needle("access", "plain") };
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "plain"));
    const client = createChatMcpClient(server, plainEnv);
    await client.listTools();
    expect(network.mcp.every((entry) => entry.authorization === `Bearer ${needle("access", "plain")}`)).toBe(true);
    network.accepted.clear();
    const before = network.mcp.length;

    await expect(client.callTool("find", {})).rejects.toThrow(/401/u);

    expect(network.mcp.length - before).toBe(1);
    expect(network.token).toHaveLength(0);
  });

  it("a non-OAuth custom auth header server is unchanged", async () => {
    const server: ChatMcpServerConfig = { name: "hdr", url: MCP_URL, authTokenEnv: "HDR_MCP_TOKEN", authHeader: "authorization", authPrefix: "Bearer " };
    const network = stubNetwork(() => refreshed("r1"));
    network.accepted.add(needle("access", "hdr"));
    const client = createChatMcpClient(server, { ...env, HDR_MCP_TOKEN: needle("access", "hdr") });
    await client.listTools();
    network.accepted.clear();
    await expect(client.readResource!("file:///x")).rejects.toThrow(/401/u);
    expect(network.token).toHaveLength(0);
  });

  it("two clients refreshing at once with a rotating refresh token both connect", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true, at: Date.now() - 2 * 3600_000 });
    // The endpoint rotates: each refresh token works once, and both grants are held until both arrived.
    let rotation = 0;
    let live = needle("refresh", "login");
    const arrived: (() => void)[] = [];
    const network: Network = { mcp: [], token: [], accepted: new Set() };
    vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === TOKEN_URL) {
        const params = new URLSearchParams(String(init?.body));
        network.token.push(params);
        await new Promise<void>((resolve) => { arrived.push(resolve); if (arrived.length === 2) for (const go of arrived) go(); });
        if (params.get("refresh_token") !== live) return rejected();
        rotation += 1;
        live = needle("refresh", `r${rotation}`);
        network.accepted.add(needle("access", `r${rotation}`));
        return refreshed(`r${rotation}`);
      }
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      const authorization = new Headers(init?.headers).get("authorization");
      network.mcp.push({ method: body.method, authorization });
      if (!network.accepted.has(authorization?.slice(7) ?? "")) return new Response("unauthorized", { status: 401 });
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { tools: [{ name: "find", description: "fixture", inputSchema: { type: "object", properties: {} } }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch);

    const outcomes = await Promise.all([createChatMcpClient(server, env), createChatMcpClient(server, env)]
      .map((client) => client.listTools().then((tools) => tools.length, (caught: unknown) => String((caught as Error).message))));

    expect(outcomes).toEqual([1, 1]);
    expect(network.token).toHaveLength(2);
    expect(getMcpToken(server.name, env)?.accessToken.reveal()).toBe(needle("access", "r1"));
  });

  it("a hanging token endpoint does not outlive the tool call's abort signal", async () => {
    const server = oauthServer();
    await login(server, env, { expiresInSeconds: 3600, refresh: true });
    const network: Network = { mcp: [], token: [], accepted: new Set([needle("access", "login")]) };
    let tokenSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === TOKEN_URL) {
        tokenSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      const authorization = new Headers(init?.headers).get("authorization");
      network.mcp.push({ method: body.method, authorization });
      if (!network.accepted.has(authorization?.slice(7) ?? "")) return new Response("unauthorized", { status: 401 });
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { tools: [{ name: "find", description: "fixture", inputSchema: { type: "object", properties: {} } }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch);
    const client = createChatMcpClient(server, env);
    await client.listTools();
    network.accepted.clear();
    const controller = new AbortController();
    const call = client.callTool("find", {}, { signal: controller.signal }).then(() => "resolved", (caught: unknown) => (caught as Error).message);
    setTimeout(() => controller.abort(), 30);

    const outcome = await Promise.race([call, new Promise((resolve) => setTimeout(() => resolve("HUNG"), 2000))]);

    expect(outcome).toMatch(/cancelled/u);
    expect(tokenSignal?.aborted).toBe(true);
  });
});
