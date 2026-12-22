import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sandboxCommand, SANDBOX_COMMAND_USAGE, type SandboxCommandIo } from "./sandbox-command.js";
import { ownField } from "./own-fields.js";

const servers: Server[] = [];
const owner = { "omega.owner": "omega-sandbox-hosted" };
const e2b = { sandboxID: "box-1", metadata: owner, state: "running", startedAt: "2026-11-16T00:00:00Z" };
const daytona = { id: "box-2", labels: owner, state: "started" };
const env = { E2B_API_KEY: "fixture-e2b-key", DAYTONA_API_KEY: "fixture-daytona-key" };
interface Reply { body?: unknown; status?: number; raw?: string; headers?: Record<string, string>; stall?: boolean }
interface Seen { path: string; method: string; key: string | string[] | undefined; authorization: string | undefined }
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections(); server.close(() => resolve());
  })));
});
async function fixture(reply: (url: URL, count: number) => Reply = (url) => ({ body: url.pathname.startsWith("/e2b") ? [e2b] : [daytona] })) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const path = ownField(req, "url") ?? "/";
    seen.push({ path, method: ownField(req, "method") ?? "", key: ownField(req.headers, "x-api-key"), authorization: ownField(req.headers, "authorization") });
    const response = reply(new URL(path, "http://localhost"), seen.length);
    if (ownField(response, "stall")) return;
    res.writeHead(ownField(response, "status") ?? 200, { "content-type": "application/json", ...ownField(response, "headers") });
    res.end(ownField(response, "raw") ?? JSON.stringify(ownField(response, "body")));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (args: readonly string[], overrides: SandboxCommandIo = {}) => {
    let text = "";
    const code = await sandboxCommand(args, { env, apiUrls: { e2b: `${base}/e2b`, daytona: `${base}/daytona` }, ...overrides, stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  return { run, seen, base };
}

describe("omega sandbox", () => {
  it("shows help without credentials or requests", async () => {
    const f = await fixture();
    for (const args of [[], ["help"], ["--help"], ["-h"]]) {
      const r = await f.run(args, { env: {} }); expect(r.code).toBe(0);
      for (const line of SANDBOX_COMMAND_USAGE) expect(r.text).toContain(line);
    }
    expect(f.seen).toEqual([]);
  });
  it("shows focused subcommand help for <action> --help, help <action>, and flags before <action>", async () => {
    const f = await fixture();
    const execHelp = await f.run(["exec", "--help"], { env: {} });
    expect(execHelp.code).toBe(0);
    expect(execHelp.text).toContain("omega sandbox exec <sandboxId>");
    expect(execHelp.text).toContain("Allowed flags: --provider, --json, --cwd, --timeout");
    expect(execHelp.text).not.toContain("omega sandbox warm-pool");

    const helpFiles = await f.run(["help", "files"], { env: {} });
    expect(helpFiles.code).toBe(0);
    expect(helpFiles.text).toContain("omega sandbox files ls|read|write|upload|download|rm");
    expect(helpFiles.text).toContain("Allowed flags: --provider, --json, --content, --recursive");
    expect(helpFiles.text).not.toContain("omega sandbox warm-pool");

    const prefixed = await f.run(["--provider", "omega", "tunnel", "-h"], { env: {} });
    expect(prefixed.code).toBe(0);
    expect(prefixed.text).toContain("omega sandbox tunnel <sandboxId> --port <1..65535>");
    expect(prefixed.text).toContain("Allowed flags: --provider, --json, --port");
    expect(prefixed.text).not.toContain("omega sandbox auth-proxy");
    expect(f.seen).toEqual([]);
  });
  it("lists both configured providers with correct auth and owner filters", async () => {
    const f = await fixture(), r = await f.run(["list"]);
    expect(r).toEqual({ code: 0, text: "box-1  e2b  running  2026-11-16T00:00:00Z\nbox-2  daytona  started  -\n" });
    expect(f.seen).toHaveLength(2);
    expect(f.seen[0]).toMatchObject({ method: "GET", key: env.E2B_API_KEY, authorization: undefined });
    expect(f.seen[1]).toMatchObject({ method: "GET", key: undefined, authorization: `Bearer ${env.DAYTONA_API_KEY}` });
    const first = new URL(f.seen[0]!.path, f.base), second = new URL(f.seen[1]!.path, f.base);
    expect(first.pathname).toBe("/e2b/v2/sandboxes"); expect(first.searchParams.get("metadata")).toBe("omega.owner=omega-sandbox-hosted");
    expect(first.searchParams.get("state")).toBe("running,paused");
    expect(second.pathname).toBe("/daytona/sandbox"); expect(JSON.parse(second.searchParams.get("labels")!)).toEqual(owner);
  });
  it("filters foreign and missing owners, emits one-line JSON, and selects one keyed provider", async () => {
    const f = await fixture(() => ({ body: [e2b, { ...e2b, metadata: {} }, { ...e2b, metadata: null }, null] }));
    const r = await f.run(["list", "--json"], { env: { E2B_API_KEY: env.E2B_API_KEY } });
    expect(r.code).toBe(0); expect(r.text.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(r.text)).toEqual([{ id: "box-1", provider: "e2b", state: "running", startedAt: e2b.startedAt }]);
    expect(f.seen).toHaveLength(1);
  });
  it("supports explicit provider and empty lists", async () => {
    const f = await fixture(() => ({ body: [] }));
    expect(await f.run(["list", "--provider", "daytona"])).toEqual({ code: 0, text: "(no Omega sandboxes)\n" });
    expect(await f.run(["list", "--provider", "daytona", "--json"])).toEqual({ code: 0, text: "[]\n" });
    expect(f.seen.every((s) => s.path.startsWith("/daytona/"))).toBe(true);
  });
  it.each([
    ["wat"], ["list", "extra"], ["list", "--port", "80"], ["list", "--provider", "bad"],
    ["list", "--provider"], ["list", "--json", "--json"], ["list", "--unknown"],
    ["tunnel"], ["tunnel", "box-1"], ["tunnel", "box-1", "extra", "--port", "80"],
    ["tunnel", "../bad", "--port", "80"], ["tunnel", "box-1\n", "--port", "80"],
    ...["0", "65536", "1.5", "1e2", "-1", "NaN", "80x"].map((p) => ["tunnel", "box-1", "--port", p]),
  ])("rejects invalid arguments without requests: %j", async (...args) => {
    const f = await fixture(); expect((await f.run(args)).code).toBe(2); expect(f.seen).toEqual([]);
  });
  it("requires keys and disambiguates tunnel before requests", async () => {
    const f = await fixture();
    const r = await f.run(["list"], { env: {} }); expect(r.code).toBe(2);
    expect(r.text).toContain("E2B_API_KEY"); expect(r.text).toContain("DAYTONA_API_KEY");
    expect((await f.run(["list", "--provider", "e2b"], { env: { E2B_API_KEY: " " } })).code).toBe(2);
    expect((await f.run(["tunnel", "box-1", "--port", "80"])).code).toBe(2);
    expect(f.seen).toEqual([]);
  });
  it.each(["http://example.com", "https://user:pass@example.com", "https://example.com?q=key", "https://example.com#x", "not a url"])("rejects API URL %s before any provider request", async (url) => {
    const f = await fixture();
    expect((await f.run(["list"], { apiUrls: { e2b: `${f.base}/e2b`, daytona: url } })).code).toBe(2);
    expect(f.seen).toEqual([]);
  });
  it("rejects invalid domain and timeout without requests", async () => {
    const f = await fixture();
    expect((await f.run(["list"], { env: { ...env, E2B_DOMAIN: "evil/path" } })).code).toBe(2);
    expect((await f.run(["list"], { timeoutMs: 0 })).code).toBe(2);
    expect(f.seen).toEqual([]);
  });
  it.each([1, 65535])("checks E2B ownership before constructing port %i URL", async (port) => {
    const f = await fixture(() => ({ body: { ...e2b, domain: "custom.example" } }));
    const r = await f.run(["tunnel", "box-1", "--port", String(port), "--provider", "e2b", "--json"]);
    expect(r.code).toBe(0); expect(JSON.parse(r.text)).toEqual({ id: "box-1", provider: "e2b", port, url: `https://${port}-box-1.custom.example` });
    expect(f.seen.map((s) => s.path)).toEqual(["/e2b/sandboxes/box-1"]);
  });
  it("uses E2B_DOMAIN fallback and the sole provider", async () => {
    const f = await fixture(() => ({ body: e2b }));
    expect(await f.run(["tunnel", "box-1", "--port", "8080"], { env: { E2B_API_KEY: env.E2B_API_KEY, E2B_DOMAIN: "custom.example" } })).toEqual({ code: 0, text: "https://8080-box-1.custom.example\n" });
  });
  it("fetches Daytona preview after owner verification", async () => {
    const f = await fixture((url) => ({ body: url.pathname.endsWith("preview-url") ? { url: "https://preview.example/port" } : daytona }));
    expect(await f.run(["tunnel", "box-2", "--port", "8080", "--provider", "daytona"])).toEqual({ code: 0, text: "https://preview.example/port\n" });
    expect(f.seen.map((s) => s.path)).toEqual(["/daytona/sandbox/box-2", "/daytona/sandbox/box-2/ports/8080/preview-url"]);
  });
  it.each(["e2b", "daytona"])("refuses foreign, absent, and malformed ownership for %s", async (provider) => {
    for (const body of [null, {}, { ...e2b, metadata: {} }, { ...daytona, labels: { "omega.owner": "other" } }]) {
      const f = await fixture(() => ({ body }));
      const r = await f.run(["tunnel", "box-1", "--port", "80", "--provider", provider]);
      expect(r.code).toBe(1); expect(r.text).not.toContain("https://"); expect(f.seen).toHaveLength(1);
    }
  });
  it.each(["https://user:pass@preview.example", "http://preview.example", "https://preview.example?token=secret", "javascript:alert(1)", "https://fixture-daytona-key.example", null])("refuses unsafe preview %j", async (url) => {
    const f = await fixture((path) => ({ body: path.pathname.endsWith("preview-url") ? { url } : daytona }));
    const r = await f.run(["tunnel", "box-2", "--port", "80", "--provider", "daytona"]);
    expect(r.code).toBe(1); expect(r.text).not.toContain("https://"); expect(r.text).not.toContain(env.DAYTONA_API_KEY);
  });
  it("refuses mismatched detail id and unsafe response domain", async () => {
    for (const body of [{ ...e2b, sandboxID: "other" }, { ...e2b, domain: "example/path" }]) {
      const f = await fixture(() => ({ body }));
      expect((await f.run(["tunnel", "box-1", "--port", "80", "--provider", "e2b"])).code).toBe(1);
    }
  });
  it.each([301, 302, 307, 401, 403, 404, 429, 500])("reports HTTP %i without reflecting response secrets or following redirects", async (status) => {
    const f = await fixture(() => ({ status, headers: { location: "/must-not-follow" }, body: { error: env.E2B_API_KEY } }));
    const r = await f.run(["list", "--provider", "e2b"]);
    expect(r.code).toBe(1); expect(r.text).not.toContain(env.E2B_API_KEY); expect(f.seen).toHaveLength(1);
  });
  it.each(["not json", "null", "{}", '{"items":null}', '[{"sandboxID":"box-1","metadata":{"omega.owner":"omega-sandbox-hosted"}}]'])("rejects invalid list response %s", async (raw) => {
    const f = await fixture(() => ({ raw })); expect((await f.run(["list", "--provider", "e2b"])).code).toBe(1);
  });
  it("caps response bytes, times out and contains network errors", async () => {
    const large = await fixture(() => ({ raw: "x".repeat(1048577) }));
    expect((await large.run(["list", "--provider", "e2b"])).code).toBe(1);
    const slow = await fixture(() => ({ stall: true }));
    expect((await slow.run(["list", "--provider", "e2b"], { timeoutMs: 30 })).code).toBe(1);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(env.E2B_API_KEY));
    const r = await large.run(["list"]); expect(r.code).toBe(1); expect(r.text).not.toContain(env.E2B_API_KEY);
  });
  it("sanitizes terminal controls and redacts reflected keys even in JSON", async () => {
    const f = await fixture(() => ({ body: [{ ...e2b, state: `running\n\u001b${env.DAYTONA_API_KEY}`, startedAt: env.E2B_API_KEY }] }));
    for (const args of [["list", "--provider", "e2b"], ["list", "--provider", "e2b", "--json"]]) {
      const r = await f.run(args); expect(r.code).toBe(0);
      expect(r.text).not.toContain(env.E2B_API_KEY); expect(r.text).not.toContain(env.DAYTONA_API_KEY);
      expect(r.text).not.toContain("\u001b"); expect(r.text.trim().split("\n")).toHaveLength(1);
    }
  });
  it("follows E2B continuation tokens and Daytona item pages", async () => {
    const f = await fixture((url) => url.pathname.startsWith("/e2b")
      ? { body: [e2b], headers: url.searchParams.has("nextToken") ? {} : { "x-next-token": "page-two" } }
      : { body: { items: [daytona], totalPages: 2 } });
    const r = await f.run(["list", "--json"]); expect(r.code).toBe(0); expect(JSON.parse(r.text)).toHaveLength(4);
    expect(f.seen).toHaveLength(4);
    expect(new URL(f.seen[1]!.path, f.base).searchParams.get("nextToken")).toBe("page-two");
    expect(new URL(f.seen[3]!.path, f.base).searchParams.get("page")).toBe("2");
  });
  it("uses backend-compatible default API URLs and the default E2B domain", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(ownField(init!, "redirect")).toBe("manual");
      expect(ownField(init!, "signal")).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify(String(input).includes("/sandboxes/box-1") ? e2b : []));
    });
    let text = "";
    expect(await sandboxCommand(["list"], { env, stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(String(spy.mock.calls[0]![0])).toContain("https://api.e2b.app/v2/sandboxes?");
    expect(String(spy.mock.calls[1]![0])).toContain("https://app.daytona.io/api/sandbox?");
    text = "";
    expect(await sandboxCommand(["tunnel", "box-1", "--port", "80", "--provider", "e2b"], { env, stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(text).toBe("https://80-box-1.e2b.app\n");
    expect(await sandboxCommand(["list", "--provider", "daytona"], { env: { ...env, DAYTONA_API_URL: "https://custom.example/api/" }, stdout: () => undefined })).toBe(0);
    expect(String(spy.mock.calls[3]![0])).toContain("https://custom.example/api/sandbox?");
  });
  it.each([-1, 1.5, 101, "2"])("rejects malformed Daytona page count %j", async (totalPages) => {
    const f = await fixture(() => ({ body: { items: [daytona], totalPages } }));
    expect((await f.run(["list", "--provider", "daytona"])).code).toBe(1);
  });
  it("stops E2B pagination at its bound and refuses overlong tokens", async () => {
    const f = await fixture((_url, count) => ({ body: [], headers: { "x-next-token": String(count) } }));
    expect((await f.run(["list", "--provider", "e2b"])).code).toBe(1); expect(f.seen).toHaveLength(100);
    const long = await fixture(() => ({ body: [], headers: { "x-next-token": "x".repeat(4097) } }));
    expect((await long.run(["list", "--provider", "e2b"])).code).toBe(1);
  });
  it("rejects malformed dates and handles Daytona item envelopes without a page count", async () => {
    const bad = await fixture(() => ({ body: [{ ...e2b, startedAt: 1 }] }));
    expect((await bad.run(["list", "--provider", "e2b"])).code).toBe(1);
    const f = await fixture(() => ({ body: { items: [daytona] } }));
    expect((await f.run(["list", "--provider", "daytona", "--json"])).code).toBe(0);
  });
  it("rejects repeated continuation tokens and emits no partial list on provider failure", async () => {
    const loop = await fixture(() => ({ body: [e2b], headers: { "x-next-token": "same" } }));
    expect((await loop.run(["list", "--provider", "e2b"])).code).toBe(1); expect(loop.seen).toHaveLength(2);
    const f = await fixture((url) => ({ status: url.pathname.startsWith("/daytona") ? 500 : 200, body: [e2b] }));
    const r = await f.run(["list"]); expect(r.code).toBe(1); expect(r.text).not.toContain("box-1");
  });

  it("surfaces structured server refusal code/message on 409/503/404 and lists processes via GET /processes", async () => {
    const sbxId = "sbx_000000000000000000000001";
    const omegaEnv = { FUTUREAGI_OMEGA_API_KEY: "fixture-omega-key" };
    const f = await fixture((url) => {
      if (url.pathname === `/omega/workspace/sandboxes/${sbxId}/code`) {
        return {
          status: 409,
          body: {
            schemaVersion: "omega-workspace-sandboxes/v1",
            error: {
              code: "code_interpreter_unavailable",
              message: "Code interpreter is not enabled on this sandbox."
            }
          }
        };
      }
      if (url.pathname === `/omega/workspace/sandboxes/${sbxId}/services`) {
        return {
          status: 503,
          body: {
            schemaVersion: "omega-workspace-sandboxes/v1",
            error: {
              code: "services_unavailable",
              message: "Preview services are not configured on this server."
            }
          }
        };
      }
      if (url.pathname === `/omega/workspace/sandboxes/${sbxId}/exec`) {
        return {
          status: 404,
          body: { error: { code: "not_found", message: `Sandbox ${sbxId} does not exist.` } }
        };
      }
      if (url.pathname === `/omega/workspace/sandboxes/${sbxId}/processes`) {
        return {
          status: 200,
          body: {
            schemaVersion: "omega-workspace-sandboxes/v2",
            sandboxId: sbxId,
            retentionSeconds: 86400,
            processes: [
              { execId: "exec_00000000000000000000000a", state: "running", command: "python3 -m http.server 8000" },
              { execId: "exec_00000000000000000000000b", state: "exited", command: "pytest" }
            ]
          }
        };
      }
      return { status: 404, raw: "" };
    });

    const overrides: SandboxCommandIo = { env: omegaEnv, apiUrls: { omega: `${f.base}/omega` } };

    // 409 structured refusal in text and JSON modes
    const codeText = await f.run(["code", sbxId, "--code", "print(1+1)", "--provider", "omega"], overrides);
    expect(codeText.code).toBe(1);
    expect(codeText.text).toContain("HTTP 409 (code_interpreter_unavailable)");
    expect(codeText.text).toContain("Code interpreter is not enabled on this sandbox.");

    const codeJson = await f.run(["code", sbxId, "--code", "print(1+1)", "--provider", "omega", "--json"], overrides);
    expect(codeJson.code).toBe(1);
    expect(JSON.parse(codeJson.text)).toEqual({
      error: {
        code: "code_interpreter_unavailable",
        status: 409,
        message: "Sandbox service returned HTTP 409 (code_interpreter_unavailable): Code interpreter is not enabled on this sandbox."
      }
    });

    // 503 structured refusal on ports
    const portsErr = await f.run(["ports", sbxId, "--provider", "omega"], overrides);
    expect(portsErr.code).toBe(1);
    expect(portsErr.text).toContain("HTTP 503 (services_unavailable)");
    expect(portsErr.text).toContain("Preview services are not configured on this server.");

    // 404 structured refusal on streamed exec
    const execErr = await f.run(["exec", sbxId, "--provider", "omega", "--", "echo", "hi"], overrides);
    expect(execErr.code).toBe(1);
    expect(execErr.text).toContain("HTTP 404 (not_found)");
    expect(execErr.text).toContain(`Sandbox ${sbxId} does not exist.`);

    // processes list hits GET /processes and maps EE execId/state fields
    const procsText = await f.run(["processes", "list", sbxId, "--provider", "omega"], overrides);
    expect(procsText.code).toBe(0);
    expect(procsText.text).toBe(
      "exec_00000000000000000000000a  running  python3 -m http.server 8000\n" +
      "exec_00000000000000000000000b  exited  pytest\n"
    );

    const procsJson = await f.run(["processes", "list", sbxId, "--provider", "omega", "--json"], overrides);
    expect(procsJson.code).toBe(0);
    expect(JSON.parse(procsJson.text)).toEqual([
      { id: "exec_00000000000000000000000a", status: "running", command: "python3 -m http.server 8000" },
      { id: "exec_00000000000000000000000b", status: "exited", command: "pytest" }
    ]);
    expect(f.seen.filter((s) => s.path.endsWith("/processes") && s.method === "GET")).toHaveLength(2);
  });
});

describe("omega sandbox create --network egress", () => {
  const providers = ["modal", "e2b", "daytona"] as const;
  const created = { sandbox_id: "box-m", sandboxID: "box-1", id: "box-2" };
  const keys = { ...env, MODAL_TOKEN_ID: "fixture-modal-id", MODAL_TOKEN_SECRET: "fixture-modal-secret" };
  it.each(providers)("refuses egress for %s before any request: its create call has no allow-list", async (provider) => {
    const f = await fixture(() => ({ body: created }));
    const r = await f.run(["create", "--provider", provider, "--network", "egress", "--json"], { env: keys, apiUrls: { e2b: `${f.base}/e2b`, daytona: `${f.base}/daytona`, modal: `${f.base}/modal` } });
    expect(r.code).toBe(2);
    expect(r.text).toContain("--network egress is not supported");
    expect(f.seen).toEqual([]);
  });
  it.each(providers)("still creates a %s sandbox with --network none", async (provider) => {
    const f = await fixture(() => ({ body: created }));
    const r = await f.run(["create", "--provider", provider, "--network", "none", "--json"], { env: keys, apiUrls: { e2b: `${f.base}/e2b`, daytona: `${f.base}/daytona`, modal: `${f.base}/modal` } });
    expect(r.code).toBe(0);
    expect(f.seen.map((s) => s.method)).toEqual(["POST"]);
  });
});
