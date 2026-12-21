import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { addMcpServer, configuredServers, type McpServerEntry } from "../mcp-command.js";
import { loadChatConfig, pickChatConfig } from "./config.js";
import { connectorServerEntry, type ConnectorCatalogEntry } from "./connectors.js";
import { parseMcpAddArgs } from "./mcp-add.js";
import { createChatMcpClient, loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";
import { getMcpSecret } from "./mcp-secrets.js";

// Mock only credential lookup; exercise the real HTTP client and held-value registry.
vi.mock("./mcp-secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-secrets.js")>()),
  getMcpSecret: vi.fn(),
  mcpSecretNames: vi.fn(() => [])
}));
vi.mock("../connect/known-secret-values.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../connect/known-secret-values.js")>();
  return { ...actual, registerHeldSecretValues: vi.fn(actual.registerHeldSecretValues) };
});

type AuthShape = { authHeader: string; authPrefix?: string };
type HeaderServer = McpServerEntry & Partial<AuthShape>;
const URL_MCP = "https://mcp.key-shapes.example/mcp";
const TOKEN_ENV = "OMEGA_KEY_SHAPES_TOKEN";
const SHAPES: readonly { label: string; fields: AuthShape }[] = [
  { label: "named header without a prefix", fields: { authHeader: "x-api-key" } },
  { label: "named header with an explicit empty prefix", fields: { authHeader: "X-Api-Key", authPrefix: "" } },
  { label: "cloudinary-url header", fields: { authHeader: "cloudinary-url" } },
  { label: "arbitrary header with a prefix", fields: { authHeader: "X-Workspace-Access", authPrefix: "Key " } },
  { label: "Authorization Key", fields: { authHeader: "Authorization", authPrefix: "Key " } },
  { label: "Authorization Apikey", fields: { authHeader: "Authorization", authPrefix: "Apikey " } },
  { label: "Authorization Basic with a pre-encoded value", fields: { authHeader: "Authorization", authPrefix: "Basic " } }
];
const INVALID_HEADERS: readonly { label: string; value: unknown }[] = [
  ...["Host", "Content-Length", "Transfer-Encoding", "Connection", "Cookie", "Upgrade", "Accept", "Content-Type", "Mcp-Session-Id", "Mcp-Protocol-Version"].flatMap((value) => [
    { label: `reserved ${value}`, value },
    { label: `upper-case reserved ${value}`, value: value.toUpperCase() }
  ]),
  { label: "empty", value: "" },
  { label: "whitespace", value: "X Api Key" },
  { label: "colon", value: "X:Key" },
  { label: "CR/LF", value: "X-Key\r\n" },
  { label: "non-ASCII", value: "X-Clé" },
  { label: "number", value: 7 },
  { label: "null", value: null }
];
const INVALID_PREFIXES: readonly { label: string; value: unknown }[] = [
  { label: "CR", value: "Key\r" },
  { label: "LF", value: "Key\n" },
  { label: "tab", value: "Key\t" },
  { label: "NUL", value: "Key\0" },
  { label: "DEL", value: "Key\x7f" },
  { label: "non-ASCII", value: "Clé " },
  { label: "33 characters", value: "X".repeat(33) },
  { label: "number", value: 7 },
  { label: "null", value: null }
];
let home: string;
let env: NodeJS.ProcessEnv;
let sequence = 0;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-mcp-key-shapes-"));
  env = { OMEGA_HOME: home, HOME: home };
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("HOME", home);
  vi.clearAllMocks();
  vi.mocked(getMcpSecret).mockReset();
  resetMcpLiveGateForTests();
  // Fail closed: no test can accidentally contact even the reserved example endpoint.
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected mocked MCP request"); }));
});
afterEach(() => {
  resetMcpLiveGateForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function server(fields: Partial<AuthShape> = {}): HeaderServer {
  return { name: "key-shapes", url: URL_MCP, authTokenEnv: TOKEN_ENV, headers: { "X-Org": "synthetic-team" }, ...fields };
}

// A validation refusal may throw or omit the entry. Silently dropping invalid auth metadata
// while keeping the server is NOT safe: that would change the requested scheme into Bearer.
function configRefuses(fields: Record<string, unknown>): boolean {
  try {
    return !(pickChatConfig({ mcpServers: [{ ...server(), ...fields }] }).mcpServers ?? [])
      .some((entry) => entry.name === "key-shapes");
  } catch {
    return true;
  }
}

function held(value: string): boolean {
  return vi.mocked(registerHeldSecretValues).mock.calls.some(([values]) => [...values].includes(value));
}

describe("declared ordinary header diagnostics", () => {
  it.each(["header", "query"])("keeps fixed and prompted settings visible with %s auth while holding and masking credentials", async (placement) => {
    const secret = `synthetic-diagnostic-secret-${++sequence}`;
    const unknown = `synthetic-unknown-header-${sequence}`;
    const workspace = `synthetic-ordinary-workspace-${sequence}`;
    const scope = `synthetic-ordinary-scope-${sequence}`;
    env[TOKEN_ENV] = secret;
    const entry = connectorServerEntry({
      id: "diagnostics", label: "Diagnostics", category: "dev", summary: "Synthetic settings.", auth: "api_key", publisher: "vendor",
      settingsHeaders: [{ name: "X-Workspace", label: "Workspace" }],
      server: { url: URL_MCP, authTokenEnv: TOKEN_ENV,
        ...(placement === "query" ? { authQueryParam: "vendorKey" } : { authHeader: "X-Access", authPrefix: "Key " }),
        headers: { "X-Scope": scope }, nonSecretHeaders: ["X-Scope"] }
    }, { "X-Workspace": workspace });
    addMcpServer({ ...entry, headers: { ...entry.headers, "X-Custom": unknown } }, "user", { env });
    const loaded = loadChatConfig(home, env).mcpServers![0]!;
    expect(loaded.nonSecretHeaders).toEqual(["X-Scope", "X-Workspace"]);
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(held(secret)).toBe(true);
      const request = JSON.parse(String(init?.body));
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.method === "initialize" ? {} : {
        isError: true, content: [{ type: "text", text: `routing ${workspace} ${scope}; rejected ${secret} ${unknown}` }]
      } }), { headers: { "content-type": "application/json" } });
    }));
    const client = createChatMcpClient(loaded, env);
    try {
      const result = await client.callTool("synthetic_probe", {});
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result);
      expect(text).toContain(workspace);
      expect(text).toContain(scope);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(unknown);
      expect(text).toContain("[redacted]");
      expect(held(secret)).toBe(true);
      expect(held(workspace) || held(scope)).toBe(false);
    } finally { await client.close?.(); }
  });

  it.each([null, "X-Org", ["Authorization"], ["x-access"], ["Missing"], ["X-Org", "x-org"], [7], ["X-Org", "X-A", "X-B"]])(
    "refuses invalid or credential-colliding non-secret declarations (%j)", (nonSecretHeaders) => {
      const fields = { authHeader: "X-Access", nonSecretHeaders };
      expect(configRefuses(fields)).toBe(true);
      expect(() => createChatMcpClient({ ...server(), ...fields } as Parameters<typeof createChatMcpClient>[0], env)).toThrow();
    }
  );
});

function mockMcp(value: string, failure?: "json-rpc" | "transport") {
  const headers: Headers[] = [];
  const admitted: boolean[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    headers.push(new Headers(init?.headers));
    admitted.push(held(value));
    // Echo only the bare key, never a recognizable header name or auth prefix.
    if (failure === "transport") throw new Error(`synthetic denial: ${value}`);
    const request = JSON.parse(String(init?.body)) as { id?: number; method: string };
    if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = request.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "synthetic", version: "1" } }
      : request.method === "tools/list"
        ? { tools: [] }
        : { isError: true, content: [{ type: "text", text: `synthetic denial: ${value}` }] };
    const reply = failure === "json-rpc"
      ? { jsonrpc: "2.0", id: request.id, error: { code: -32000, message: `synthetic denial: ${value}` } }
      : { jsonrpc: "2.0", id: request.id, result };
    return new Response(JSON.stringify(reply), { headers: { "Content-Type": "application/json" } });
  }));
  return { headers, admitted };
}

// Compare credentials as booleans, not assertion diffs, even though all values are synthetic.
function assertSent(headers: readonly Headers[], name: string, value: string): void {
  expect(headers.length > 0).toBe(true);
  expect(headers.every((entry) => entry.get(name) === value)).toBe(true);
  expect(headers.every((entry) => entry.get("X-Org") === "synthetic-team")).toBe(true);
  if (name.toLowerCase() !== "authorization") {
    expect(headers.every((entry) => !entry.has("authorization"))).toBe(true);
  }
}

describe("HTTP auth metadata in config and connector entries", () => {
  it.each(SHAPES)("parses and round-trips $label", ({ fields }) => {
    const entry = server(fields);
    expect(pickChatConfig({ mcpServers: [entry] }).mcpServers).toEqual([entry]);
    expect(pickChatConfig({ chat: { mcpServers: [entry] } }).mcpServers).toEqual([entry]);
    addMcpServer(entry, "user", { env });
    expect(configuredServers("user", { env })).toEqual([entry]);
    expect(loadChatConfig(home, env).mcpServers).toEqual([entry]);
  });

  it.each(SHAPES)("carries $label from a recipe through the real writer", ({ fields }) => {
    const recipe: ConnectorCatalogEntry = {
      id: "key-shapes", label: "Key shapes", category: "dev", summary: "Synthetic connector.",
      auth: "api_key", requiresEnv: [TOKEN_ENV], publisher: "vendor",
      server: { url: URL_MCP, authTokenEnv: TOKEN_ENV, headers: { "X-Org": "synthetic-team" }, ...fields }
    };
    const entry = connectorServerEntry(recipe);
    expect(entry).toEqual(server(fields));
    addMcpServer(entry, "user", { env });
    expect(loadChatConfig(home, env).mcpServers).toEqual([server(fields)]);
  });

  it.each(INVALID_HEADERS)("refuses an invalid header: $label", ({ value }) => {
    expect(configRefuses({ authHeader: value })).toBe(true);
  });
  it.each(INVALID_PREFIXES)("refuses an invalid prefix: $label", ({ value }) => {
    expect(configRefuses({ authHeader: "Authorization", authPrefix: value })).toBe(true);
  });
  it("accepts RFC 7230 token punctuation and the 32-character printable-prefix boundary", () => {
    const entry = server({ authHeader: "X-!#$%&'*+-.^_`|~012", authPrefix: "!".repeat(31) + "~" });
    expect(pickChatConfig({ mcpServers: [entry] }).mcpServers).toEqual([entry]);
  });
  it("keeps an existing Bearer config unchanged", () => {
    const entry = server();
    expect(pickChatConfig({ mcpServers: [entry] }).mcpServers).toEqual([entry]);
    addMcpServer(entry, "user", { env });
    expect(loadChatConfig(home, env).mcpServers).toEqual([entry]);
  });
});

describe("HTTP auth header transport, resolution and redaction", () => {
  for (const source of ["environment", "store", "empty environment then store"] as const) {
    it.each(SHAPES)(`sends $label from ${source}, holds it before sending and masks a tool failure`, async ({ fields }) => {
      // Basic is already encoded; the bridge must not encode it again.
      const value = fields.authPrefix === "Basic "
        ? Buffer.from(`synthetic:fixture-${++sequence}`).toString("base64")
        : `synthetic-key-shapes-${++sequence}`;
      const fromEnv = source === "environment";
      if (fromEnv) env[TOKEN_ENV] = value;
      else if (source === "empty environment then store") env[TOKEN_ENV] = "";
      vi.mocked(getMcpSecret).mockReturnValue(fromEnv ? "synthetic-unused-store-value" : value);
      const observed = mockMcp(value);
      const client = createChatMcpClient(server(fields), env);
      try {
        let output: string;
        try {
          await client.listTools();
          output = JSON.stringify(await client.callTool("synthetic_probe", {}));
        } catch {
          // Never let a failing implementation print a credential in a runner's exception report.
          throw new Error("synthetic MCP call failed before auth/redaction assertions");
        }
        assertSent(observed.headers, fields.authHeader, (fields.authPrefix ?? "") + value);
        expect(observed.admitted.every(Boolean)).toBe(true);
        expect(held(value)).toBe(true);
        expect(output.includes(value)).toBe(false);
        expect(output.includes("synthetic denial")).toBe(true);
        expect(vi.mocked(getMcpSecret).mock.calls.some(([name]) => name === TOKEN_ENV)).toBe(!fromEnv);
      } finally {
        await client.close?.();
      }
    });
  }

  it.each([{}, { authPrefix: "Key " }])("keeps Bearer behavior when authHeader is absent (%j)", async (fields) => {
    const value = `synthetic-legacy-bearer-${++sequence}`;
    env[TOKEN_ENV] = value;
    const observed = mockMcp(value);
    const client = createChatMcpClient(server(fields), env);
    try {
      await client.listTools();
      assertSent(observed.headers, "Authorization", `Bearer ${value}`);
    } finally {
      await client.close?.();
    }
  });

  it("does not send an empty key or prefix when both credential sources are unset", async () => {
    const observed = mockMcp("synthetic-unused-value");
    const client = createChatMcpClient(server({ authHeader: "X-Api-Key", authPrefix: "Key " }), env);
    try {
      await client.listTools();
      expect(observed.headers.length > 0).toBe(true);
      expect(observed.headers.every((entry) => !entry.has("X-Api-Key") && !entry.has("Authorization"))).toBe(true);
    } finally {
      await client.close?.();
    }
  });

  for (const failure of ["json-rpc", "transport"] as const) {
    it.each(SHAPES)(`keeps a bare key echoed by ${failure} out of errors and bridge failure text for $label`, async ({ fields }) => {
      const value = `synthetic-bridge-denial-${++sequence}`;
      env[TOKEN_ENV] = value;
      const observed = mockMcp(value, failure);
      const client = createChatMcpClient(server(fields), env);
      try {
        const error = await client.listTools().catch((caught: unknown) => caught);
        // Boolean assertions avoid printing even a synthetic credential on regression.
        expect(error instanceof Error).toBe(true);
        const errorText = error instanceof Error ? `${error.message}\n${error.stack ?? ""}\n${JSON.stringify(error)}` : String(error);
        expect(errorText.includes(value)).toBe(false);
        const expectedDetail = failure === "json-rpc" ? "synthetic denial: [REDACTED]" : "MCP HTTP request failed.";
        expect(errorText.includes(expectedDetail)).toBe(true);
        // The bridge shows the transport error with its server origin (describeMcpError); the key stays out either way.
        const bridgeDetail = failure === "json-rpc" ? expectedDetail : "MCP HTTP request failed (https://mcp.key-shapes.example).";

        const capturedFailures: string[] = [];
        const result = await loadChatMcpTools([server(fields)], { env }, {
          supervisor: {
            canRetry: () => true,
            observeAttempt: vi.fn(),
            observeReady: vi.fn(),
            observeFailure: (_name: string, detail: string) => { capturedFailures.push(detail); },
            observeRuntimeFailure: vi.fn()
          }
        });
        assertSent(observed.headers, fields.authHeader, (fields.authPrefix ?? "") + value);
        expect(observed.admitted.every(Boolean)).toBe(true);
        expect(result.notes.length).toBe(1);
        expect(result.diagnostics.length).toBe(1);
        expect(result.diagnostics[0]?.status).toBe("unavailable");
        expect(capturedFailures.length).toBe(1);
        const failureTexts = [
          ...result.notes,
          ...result.diagnostics.flatMap((entry) => [entry.note, entry.error ?? ""]),
          ...capturedFailures
        ];
        expect(failureTexts.every((text) => !text.includes(value))).toBe(true);
        expect(JSON.stringify(result).includes(value)).toBe(false);
        expect(result.diagnostics[0]?.error?.includes(bridgeDetail)).toBe(true);
        expect(capturedFailures.every((text) => text.includes(bridgeDetail))).toBe(true);
      } finally {
        await client.close?.();
      }
    });
  }
});

describe("query-key config and request-time transport", () => {
  const queryServer = () => ({ ...server(), url: `${URL_MCP}?tools=all`, authQueryParam: "vendorKey" });
  it("round-trips the clean URL and env reference without a credential", () => {
    const entry = queryServer();
    expect(pickChatConfig({ mcpServers: [entry] }).mcpServers).toEqual([entry]);
    addMcpServer(entry, "user", { env });
    expect(loadChatConfig(home, env).mcpServers).toEqual([entry]);
  });
  it.each([
    { authQueryParam: "" }, { authQueryParam: "key&other" }, { authQueryParam: 1 },
    { authQueryParam: "key\r\n" }, { authHeader: "X-Key" }, { authPrefix: "Bearer " },
    { authTokenEnv: "" }, { authTokenEnv: undefined }, { url: "not a URL" },
    { url: `${URL_MCP}?vendorKey=synthetic-inline-value` }, { url: undefined, command: "synthetic" }
  ])("refuses invalid or ambiguous query metadata (%j)", (fields) => {
    expect(configRefuses({ ...queryServer(), ...fields })).toBe(true);
    expect(() => createChatMcpClient({ ...queryServer(), ...fields } as ReturnType<typeof queryServer>, env)).toThrow();
  });
  for (const source of ["environment", "store", "empty environment then store", "missing"] as const) {
    it(`injects a query key from ${source} only into requests, never Authorization or config`, async () => {
      const value = `synthetic query +/%?&=${++sequence}`;
      if (source === "environment") env[TOKEN_ENV] = value;
      if (source === "empty environment then store") env[TOKEN_ENV] = "";
      vi.mocked(getMcpSecret).mockReturnValue(source === "store" || source === "empty environment then store" ? value : undefined);
      const entry = queryServer();
      const before = JSON.stringify(entry);
      const sent: boolean[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        sent.push(url.searchParams.get("vendorKey") === (source === "missing" ? null : value)
          && url.searchParams.get("tools") === "all" && !headers.has("authorization")
          && headers.get("X-Org") === "synthetic-team" && (source === "missing" || held(value)));
        const request = JSON.parse(String(init?.body));
        if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.method === "tools/list" ? { tools: [] } : {} }), { headers: { "Content-Type": "application/json" } });
      }));
      const client = createChatMcpClient(entry, env);
      try {
        expect(sent).toEqual([]);
        await client.listTools().catch(() => { throw new Error("synthetic query request failed"); });
        expect(sent.length > 0 && sent.every(Boolean)).toBe(true);
        expect(JSON.stringify(entry)).toBe(before);
      } finally { await client.close?.(); }
    });
  }
  for (const failure of ["json-rpc", "transport"] as const) {
    it(`redacts the full query URL echoed by ${failure}, including form-encoded spaces`, async () => {
      const value = `synthetic query +/%?&=${++sequence}`;
      env[TOKEN_ENV] = value;
      const encoded = new URLSearchParams({ q: value }).toString().slice(2);
      vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
        if (failure === "transport") throw new Error(`synthetic URL denial ${String(input)}`);
        const request = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: `synthetic URL denial ${String(input)}` } }), { headers: { "Content-Type": "application/json" } });
      }));
      const client = createChatMcpClient(queryServer(), env);
      try {
        const error = await client.listTools().catch((caught: unknown) => caught);
        expect(error instanceof Error).toBe(true);
        const text = error instanceof Error ? `${error.message}\n${error.stack}\n${JSON.stringify(error)}` : String(error);
        expect(text.includes(value) || text.includes(encoded) || text.includes(encodeURIComponent(value))).toBe(false);
        const result = await loadChatMcpTools([queryServer()], { env });
        expect(result.notes.length).toBe(1);
        expect(JSON.stringify(result).includes(value) || JSON.stringify(result).includes(encoded)).toBe(false);
      } finally { await client.close?.(); }
    });
  }
});

describe("mcp add token-header and token-prefix flags", () => {
  const httpArgs = ["key-shapes", "--url", URL_MCP, "--token-env", TOKEN_ENV];
  it.each(SHAPES)("parses $label without trimming its prefix", ({ fields }) => {
    const args = [...httpArgs, "--token-header", fields.authHeader];
    if (fields.authPrefix !== undefined) args.push("--token-prefix", fields.authPrefix);
    expect(parseMcpAddArgs(args)).toEqual({
      ok: true, entry: { name: "key-shapes", url: URL_MCP, authTokenEnv: TOKEN_ENV, trusted: false, ...fields }
    });
  });
  it("accepts the printable 32-character prefix boundary", () => {
    expect(parseMcpAddArgs([...httpArgs, "--token-header", "Authorization", "--token-prefix", "X".repeat(32)]))
      .toMatchObject({ ok: true, entry: { authPrefix: "X".repeat(32) } });
  });

  for (const flag of ["--token-header", "--token-prefix"]) {
    it(`${flag} reports a missing value`, () => {
      const result = parseMcpAddArgs([...httpArgs, flag]);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain(flag);
      expect(result.error).not.toMatch(/unknown flag/i);
    });
    it(`${flag} requires both --url and --token-env`, () => {
      for (const args of [
        ["key-shapes", "cmd", flag, "X-Key"],
        ["key-shapes", "cmd", "--token-env", TOKEN_ENV, flag, "X-Key"],
        ["key-shapes", "--url", URL_MCP, flag, "X-Key"]
      ]) {
        const result = parseMcpAddArgs(args);
        expect(result.ok).toBe(false);
        if (result.ok) continue;
        expect(result.error).toMatch(/--url|--token-env/);
        expect(result.error).not.toMatch(/unknown flag/i);
      }
    });
  }
  it.each(INVALID_HEADERS.filter(({ value }) => typeof value === "string"))("rejects header $label at the CLI boundary", ({ value }) => {
    expect(parseMcpAddArgs([...httpArgs, "--token-header", value as string]).ok).toBe(false);
  });
  it.each(INVALID_PREFIXES.filter(({ value }) => typeof value === "string"))("rejects prefix $label at the CLI boundary", ({ value }) => {
    expect(parseMcpAddArgs([...httpArgs, "--token-header", "Authorization", "--token-prefix", value as string]).ok).toBe(false);
  });
});
