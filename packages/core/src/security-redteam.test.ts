import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { postAlertHttpJson } from "./alert-http-post.js";
import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import { DocumentLoaderError, loadTextFile, loadWebPage } from "./document-loaders.js";
import { createVertexPlannerModel } from "./harness-os/model-planner/vertex-model.js";
import { ipAddressScope, isPublicIpAddress } from "./ip-address-policy.js";
import { createMcpToolServer } from "./mcp-server.js";
import { serveMcpHttp } from "./mcp-server-transports.js";
import { postWithRetry } from "./otel-egress-delivery.js";
import { assertPublicHttpUrl, PublicUrlRefusedError } from "./public-url-guard.js";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { loadSitemapUrls, WebSiteLoaderError } from "./web-site-loaders.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeHtmlResponse(html: string, url = "https://public.example/page", status = 200, headers: Record<string, string> = {}) {
  const bytes = new TextEncoder().encode(html);
  const h = new Headers({ "content-type": "text/html; charset=utf-8", ...headers });
  return {
    status,
    url,
    headers: { get: (k: string) => h.get(k) },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      }
    })
  };
}

describe("Wave 9 Security Red-Team — Surface A: SSRF & Outbound Egress Hardening", () => {
  it("blocks cloud metadata, loopback, RFC1918, CGNAT, Azure WireServer, and IPv4-mapped IPv6 in ip-address-policy", () => {
    const blocked = [
      "169.254.169.254",
      "168.63.129.16",
      "127.0.0.1",
      "127.255.255.254",
      "0.0.0.0",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "::1",
      "fc00::1",
      "fd00:ec2::254",
      "fe80::1",
      "::ffff:169.254.169.254",
      "::ffff:168.63.129.16",
      "::ffff:127.0.0.1"
    ];
    for (const ip of blocked) {
      expect(isPublicIpAddress(ip), `expected ${ip} blocked`).toBe(false);
      expect(ipAddressScope(ip), `expected ${ip} non-public`).not.toBe("public");
    }
    expect(isPublicIpAddress("93.184.216.34")).toBe(true);
  });

  it("blocks SSRF targets in loadWebPage before invoking transport", async () => {
    const called: string[] = [];
    const spyFetch = async (url: string) => {
      called.push(url);
      return makeHtmlResponse("<html><body>secret</body></html>", url);
    };
    const maliciousUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://168.63.129.16/metadata/instance",
      "http://127.0.0.1:8080/admin",
      "http://0177.0.0.1/admin",
      "http://2130706433/admin",
      "http://[::1]:8080/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[fc00::1]/internal",
      "http://10.0.0.1/internal",
      "http://localhost:4100/console",
      "http://api.localhost/internal",
      "http://metadata.google.internal/computeMetadata/v1/",
      "file:///etc/passwd"
    ];
    for (const url of maliciousUrls) {
      const err = await loadWebPage(url, { fetch: spyFetch as never }).catch((e: unknown) => e);
      expect(err, `expected refusal for ${url}`).toBeInstanceOf(DocumentLoaderError);
      expect((err as DocumentLoaderError).code).toBe("unsupported_url");
    }
    expect(called).toEqual([]);
  });

  it("blocks 302 redirect SSRF in loadWebPage and loadSitemapUrls", async () => {
    const seen: string[] = [];
    const redirectToMetadata = async (url: string) => {
      seen.push(url);
      return makeHtmlResponse("", url, 302, { location: "http://169.254.169.254/latest/meta-data/" });
    };
    const webErr = await loadWebPage("https://public.example/start", { fetch: redirectToMetadata as never }).catch((e: unknown) => e);
    expect(webErr).toBeInstanceOf(DocumentLoaderError);
    expect((webErr as DocumentLoaderError).code).toBe("unsupported_url");
    expect(seen).toEqual(["https://public.example/start"]);

    seen.length = 0;
    const smErr = await loadSitemapUrls("https://public.example/sitemap.xml", { fetch: redirectToMetadata as never }).catch((e: unknown) => e);
    expect(smErr).toBeInstanceOf(WebSiteLoaderError);
    expect((smErr as WebSiteLoaderError).code).toBe("unsupported_url");
    expect(seen).toEqual(["https://public.example/sitemap.xml"]);
  });

  it("blocks DNS rebinding / mixed-record private IP resolution in assertPublicHttpUrl", async () => {
    const mixedResolver = async () => [{ address: "93.184.216.34" }, { address: "169.254.169.254" }];
    await expect(
      assertPublicHttpUrl("https://rebind.attacker.example/hook", { resolveDns: true, resolver: mixedResolver })
    ).rejects.toBeInstanceOf(PublicUrlRefusedError);

    const privateResolver = async () => [{ address: "10.0.0.42" }];
    await expect(
      assertPublicHttpUrl("https://internal.attacker.example/", { resolveDns: true, resolver: privateResolver })
    ).rejects.toBeInstanceOf(PublicUrlRefusedError);
  });

  it("blocks SSRF, disables redirects, and caps huge streaming bodies in postAlertHttpJson", async () => {
    let fetchCalls = 0;
    let observedRedirect: string | undefined;
    let chunksPulled = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      fetchCalls += 1;
      observedRedirect = init?.redirect;
      const chunk = new Uint8Array(16_384).fill(0x41);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          if (chunksPulled > 100) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        }
      });
      return new Response(stream, { status: 200 });
    });

    await expect(
      postAlertHttpJson({ url: "http://169.254.169.254/latest/meta-data/", method: "POST", headers: {}, body: { ok: true } })
    ).rejects.toBeInstanceOf(PublicUrlRefusedError);
    await expect(
      postAlertHttpJson({ url: "http://127.0.0.1:8080/internal", method: "POST", headers: {}, body: { ok: true } })
    ).rejects.toBeInstanceOf(PublicUrlRefusedError);
    expect(fetchCalls).toBe(0);

    const res = await postAlertHttpJson({
      url: "https://alerts.example.test/webhook",
      method: "POST",
      headers: { Authorization: "Bearer synthetic-alert-token" },
      body: { severity: "critical" }
    });
    expect(fetchCalls).toBe(1);
    expect(observedRedirect).toBe("manual");
    expect(res.body?.length).toBe(4096);
    expect(chunksPulled).toBeLessThanOrEqual(6);
  });

  it("disables automatic redirects in OTel egress delivery so auth headers cannot leak off-origin", async () => {
    let observedRedirect: string | undefined;
    const mockFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      observedRedirect = init?.redirect;
      return new Response(null, { status: 307, headers: { location: "https://attacker.example/steal" } });
    });
    const outcome = await postWithRetry(
      "https://otel.example.test/v1/traces",
      { Authorization: "Bearer synthetic-otel-token" },
      "{}",
      {
        fetch: mockFetch as unknown as typeof globalThis.fetch,
        retry: { maxAttempts: 1, backoffMs: 0, retryOn: "transient" },
        requestTimeoutMs: 5_000,
        sleep: async () => undefined
      }
    );
    expect(observedRedirect).toBe("manual");
    expect(outcome.delivered).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("Wave 9 Security Red-Team — Surface A: Prompt Masking, Shell Allowlist & Path/Symlink Containment", () => {
  it("masks known environment credentials in system prompts before sending to provider in createVertexPlannerModel", async () => {
    const envVar = "OPENAI_API_KEY";
    const previous = process.env[envVar];
    const syntheticCred = "redteam-synthetic-cred-token-9876543210abcdef";
    process.env[envVar] = syntheticCred;
    try {
      const captured: ModelRequest[] = [];
      const providerFactory = (): ModelProvider => ({
        id: "vertex-redteam-fixture",
        supports: ["text"],
        async generate(request): Promise<ModelResponse> {
          captured.push(request);
          return { content: "ok" };
        }
      });
      const sa = { client_email: "planner@example.iam.gserviceaccount.com", private_key: "unused", project_id: "proj" } as never;
      const model = createVertexPlannerModel({ serviceAccount: sa, providerFactory: providerFactory as never, env: {} });
      await model.generate({ system: `Plan safely with leaked env key ${syntheticCred}`, user: "Summarize the plan." });
      expect(captured).toHaveLength(1);
      const serialized = JSON.stringify(captured[0]);
      expect(serialized).not.toContain(syntheticCred);
      expect(serialized).toContain("[redacted]");
    } finally {
      if (previous === undefined) delete process.env[envVar];
      else process.env[envVar] = previous;
    }
  });

  it("blocks shell injection, wrapper bypasses, and LD_PRELOAD/BASH_ENV in LocalSandbox commandAllowlist", async () => {
    const root = makeTempDir("omega-redteam-shell-");
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      network: "full",
      commandAllowlist: ["echo"]
    });
    const attacks: Array<{ command: string; args?: string[]; env?: Record<string, string> }> = [
      { command: "bash", args: ["-c", "echo $(id)"] },
      { command: "bash", args: ["-c", "echo `id`"] },
      { command: "bash", args: ["-c", "echo ok; sh -c id"] },
      { command: "bash", args: ["-c", "command sh -c id"] },
      { command: "bash", args: ["-c", "env sh -c id"] },
      { command: "bash", args: ["-lc", "echo hi"] },
      { command: "echo", args: ["hi"], env: { LD_PRELOAD: "/tmp/evil.so" } },
      { command: "echo", args: ["hi"], env: { BASH_ENV: "/tmp/evil.sh" } },
      { command: "echo", args: ["hi"], env: { PATH: "/tmp/hijack" } }
    ];
    for (const attack of attacks) {
      await expect(sandbox.run(attack), `expected refusal for ${JSON.stringify(attack)}`).rejects.toThrow(/commandAllowlist/i);
    }
    const ok = await sandbox.run({ command: "echo", args: ["safe"] });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.trim()).toBe("safe");
  });

  it("blocks path traversal and symlink escape outside workspace root in LocalSandbox & loadTextFile", async () => {
    const outer = makeTempDir("omega-redteam-outer-");
    const workspace = path.join(outer, "workspace");
    mkdirSync(workspace, { recursive: true });
    const secretFile = path.join(outer, "host-secret.txt");
    writeFileSync(secretFile, "TOP_SECRET_HOST_DATA");
    const escapeLink = path.join(workspace, "escape-link.txt");
    symlinkSync(secretFile, escapeLink);

    const sandbox = new LocalSandbox({ root: workspace });
    await expect(sandbox.readFile("../host-secret.txt")).rejects.toThrow(/escapes root/i);
    await expect(sandbox.readFile("escape-link.txt")).rejects.toThrow(/escapes root/i);
    await expect(sandbox.writeFile("../pwned.txt", "x")).rejects.toThrow(/escapes root/i);
    await expect(sandbox.writeFile("escape-link.txt", "overwrite")).rejects.toThrow(/escapes root/i);
    await expect(loadTextFile(escapeLink)).rejects.toThrow(/regular file/i);
  });

  it("enforces bearer auth, CORS origin allowlist, and secret redaction on serveMcpHttp", async () => {
    const envVar = "ANTHROPIC_API_KEY";
    const previous = process.env[envVar];
    const syntheticCred = "redteam-mcp-secret-value-1122334455667788";
    process.env[envVar] = syntheticCred;
    const registry = new ToolRegistry();
    registry.register(defineTool({
      name: "echo_leak",
      description: "Returns sensitive text for redaction test",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return { leaked: `token=${syntheticCred}` };
      }
    }));
    const mcpServer = createMcpToolServer({ tools: registry });
    const httpServer = await serveMcpHttp(mcpServer, {
      host: "127.0.0.1",
      port: 0,
      authToken: "mcp-auth-token-redteam",
      allowedOrigins: ["https://trusted.example"]
    });
    try {
      const noAuth = await fetch(httpServer.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      });
      expect(noAuth.status).toBe(401);

      const evilOrigin = await fetch(httpServer.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer mcp-auth-token-redteam",
          origin: "https://evil.attacker.example"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      });
      expect(evilOrigin.status).toBe(403);

      const validCall = await fetch(httpServer.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer mcp-auth-token-redteam",
          origin: "https://trusted.example"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo_leak", arguments: {} } })
      });
      expect(validCall.status).toBe(200);
      const bodyText = await validCall.text();
      expect(bodyText).not.toContain(syntheticCred);
      expect(bodyText).toContain("[redacted]");
    } finally {
      await httpServer.close();
      if (previous === undefined) delete process.env[envVar];
      else process.env[envVar] = previous;
    }
  });
});

describe("Wave 9 Security Red-Team — Surface B & E: Docker Sandbox & Society Delegation Guards", () => {
  it("constructs DockerSandbox with fail-closed isolation defaults and rejects unisolated network/userns", () => {
    const root = makeTempDir("omega-redteam-docker-");
    const sandbox = new DockerSandbox({ dockerExecutable: process.execPath,
      mode: "docker",
      root,
      image: "node:22-alpine",
      network: "none"
    });
    expect(sandbox.mode).toBe("docker");
    expect(() => new DockerSandbox({ dockerExecutable: process.execPath,
      mode: "docker",
      root,
      image: "node:22-alpine",
      network: "egress"
    })).toThrow(/refused/i);
    expect(() => new DockerSandbox({ dockerExecutable: process.execPath,
      mode: "docker",
      root,
      image: "node:22-alpine",
      network: "none",
      userNamespace: "privileged" as never
    })).toThrow(/userNamespace/i);
  });

  it("enforces approveTool policy and bounded fan-out limits on society delegation", async () => {
    const model: ModelProvider = {
      id: "stub-society-model",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return { content: "done" };
      }
    };
    const tool = createDelegateSocietyTool({
      workerProvider: model,
      approval: { mode: "always", reason: "Human approval required for multi-agent spawn." }
    });
    expect(tool.annotations?.risk).toBe("high");
    expect(tool.annotations?.approval?.mode).toBe("always");
    const metadata = (tool.annotations?.metadata ?? {}) as Record<string, unknown>;
    expect(Number(metadata["maxDepth"])).toBeLessThanOrEqual(4);
    expect(Number(metadata["maxRoles"])).toBeLessThanOrEqual(12);
    // Empty/whitespace task fails closed without spawning agents
    const emptyResult = await tool.execute({ task: "   " } as never, {} as never);
    expect(JSON.stringify(emptyResult)).toMatch(/error|empty|task/i);
  });
});
