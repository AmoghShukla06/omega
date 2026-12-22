import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createSandbox, listRemoteSandboxProviders, resetRemoteSandboxProvidersForTests } from "@omega/core";
import {
  HostedSandboxError,
  SandboxImageBuilder,
  connectManagedHostedSandbox,
  createManagedHostedSandbox,
  createModalBackend,
  createOmegaHostedBackend,
  modalOptionsFromPolicy,
  omegaOptionsFromPolicy,
  registerExtendedHostedSandboxProviders
} from "./index.js";
import { ownField } from "./own-fields.js";

const servers: Server[] = [];
const planted: string[] = [];

afterEach(async () => {
  resetRemoteSandboxProvidersForTests();
  for (const key of planted.splice(0)) {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function startFakeOmegaServer() {
  const files = new Map<string, Buffer>();
  const states = new Map<string, string>();
  const snapshots = new Map<string, Array<{ id: string; name?: string; createdAt: string; sizeBytes: number }>>();
  let seq = 0;
  let snapSeq = 0;
  const requests: Array<{ method: string; path: string; auth?: string | undefined; body?: unknown }> = [];

  const server = createServer(async (req, res) => {
    const rawUrl = ownField(req, "url") ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const method = ownField(req, "method") ?? "GET";
    const buf = await readBody(req);
    const jsonBody = buf.length > 0 && (req.headers["content-type"] ?? "").includes("json")
      ? (JSON.parse(buf.toString("utf8")) as Record<string, unknown>)
      : undefined;
    requests.push({ method, path: parsed.pathname, auth: req.headers.authorization, body: jsonBody });

    const sendJson = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (method === "POST" && parsed.pathname === "/workspace/sandboxes") {
      const id = `sbx_${String(++seq).padStart(24, "0")}`;
      states.set(id, "running");
      snapshots.set(id, []);
      sendJson(201, {
        sandbox: {
          id,
          state: "running",
          template: jsonBody?.["template"] ?? "python-data",
          createdAt: "2026-12-01T00:00:00Z",
          isolation: { statement: "gVisor user-space kernel (runsc 20261123.1, systrap platform, verified on this start)." }
        }
      });
      return;
    }
    if (method === "GET" && parsed.pathname === "/workspace/sandboxes") {
      sendJson(200, {
        sandboxes: [...states.entries()].map(([id, state]) => ({ id, state, template: "python-data" }))
      });
      return;
    }

    const match = /^\/workspace\/sandboxes\/([^/]+)(?:\/(.*))?$/u.exec(parsed.pathname);
    if (!match) {
      sendJson(404, { error: "not_found" });
      return;
    }
    const id = decodeURIComponent(match[1]!);
    const tail = match[2] ?? "";

    if (!states.has(id)) {
      sendJson(404, { error: "not_found" });
      return;
    }

    if (method === "GET" && tail === "") {
      sendJson(200, {
        sandbox: {
          id,
          state: states.get(id),
          template: "python-data",
          createdAt: "2026-12-01T00:00:00Z",
          provider: {
            isolationStatement: "gVisor user-space kernel (runsc 20261123.1, systrap platform, verified on this start)."
          }
        }
      });
      return;
    }
    if (method === "DELETE" && tail === "") {
      states.delete(id);
      sendJson(200, { deleted: true });
      return;
    }
    if (method === "POST" && (tail === "pause" || tail === "hibernate" || tail === "resume")) {
      states.set(id, tail === "pause" ? "paused" : tail === "hibernate" ? "hibernated" : "running");
      sendJson(200, { sandbox: { id, state: states.get(id) } });
      return;
    }
    if (method === "POST" && tail === "snapshots") {
      const snap = {
        id: `snap_${++snapSeq}`,
        ...(typeof jsonBody?.["name"] === "string" ? { name: jsonBody["name"] as string } : {}),
        createdAt: "2026-12-01T00:01:00Z",
        sizeBytes: 4096
      };
      snapshots.get(id)!.push(snap);
      sendJson(201, { snapshot: snap });
      return;
    }
    if (method === "GET" && tail === "snapshots") {
      sendJson(200, { snapshots: snapshots.get(id) ?? [] });
      return;
    }
    const restoreMatch = /^snapshots\/([^/]+)\/restore$/u.exec(tail);
    if (method === "POST" && restoreMatch) {
      const count = typeof jsonBody?.["count"] === "number" ? (jsonBody["count"] as number) : 1;
      if (count > 1) {
        const copies = [];
        for (let i = 0; i < count; i += 1) {
          const newId = `sbx_${String(++seq).padStart(24, "0")}`;
          states.set(newId, "running");
          snapshots.set(newId, []);
          copies.push({ sandbox: { id: newId, state: "running" } });
        }
        sendJson(201, { sandbox: copies[0]!.sandbox, copies });
        return;
      }
      const newId = `sbx_${String(++seq).padStart(24, "0")}`;
      states.set(newId, "running");
      snapshots.set(newId, []);
      sendJson(201, { sandbox: { id: newId, state: "running" } });
      return;
    }
    if (method === "POST" && tail === "fork") {
      if (jsonBody !== undefined && Object.keys(jsonBody).length !== 0) {
        sendJson(400, { code: "validation", message: "Sandbox fork input must be an empty JSON object." });
        return;
      }
      const forkedId = `sbx_${String(++seq).padStart(24, "0")}`;
      states.set(forkedId, "running");
      snapshots.set(forkedId, []);
      sendJson(201, { sandbox: { id: forkedId, state: "running" } });
      return;
    }
    if (method === "GET" && tail === "services") {
      sendJson(200, {
        services: [{ id: "svc_web8080", port: 8080, state: "running" }]
      });
      return;
    }
    if (method === "POST" && tail === "services/svc_web8080/preview-token") {
      sendJson(201, { url: `https://preview-8080.${id}.omega.example/t/tok123`, expiresAt: "2026-12-01T01:00:00Z" });
      return;
    }
    if (method === "GET" && tail === "metrics") {
      sendJson(200, {
        metrics: {
          sampledAt: "2026-12-01T00:02:00Z",
          cpu: { usedPercent: 42.5, limitCpus: 2 },
          memory: { usedBytes: 128 * 1024 * 1024, limitBytes: 1024 * 1024 * 1024 },
          disk: { usedBytes: 50 * 1024 * 1024, limitBytes: 10 * 1024 * 1024 * 1024 }
        }
      });
      return;
    }
    if (method === "POST" && tail === "code") {
      const allowedKeys = new Set(["code", "language", "contextId", "timeoutSeconds"]);
      const badKeys = Object.keys(jsonBody ?? {}).filter((k) => !allowedKeys.has(k));
      if (badKeys.length > 0) {
        sendJson(400, { code: "validation", message: `Unknown keys: ${badKeys.join(",")}` });
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`id: 1\nevent: started\ndata: ${JSON.stringify({ execId: "exec_code1", sandboxId: id, contextId: "ctx-py-1" })}\n\n`);
      res.write(`id: 2\nevent: stdout\ndata: ${JSON.stringify({ data: "42\n" })}\n\n`);
      res.write(`id: 3\nevent: result\ndata: ${JSON.stringify({ isMainResult: true, text: "42" })}\n\n`);
      res.write(`id: 4\nevent: end\ndata: ${JSON.stringify({ executionCount: 1, timedOut: false, cancelled: false, interrupted: false, truncated: false, durationMs: 12 })}\n\n`);
      res.end();
      return;
    }
    if (method === "POST" && tail === "exec") {
      const allowedKeys = new Set(["command", "cwd", "env", "timeoutSeconds", "detached", "stdin", "stdinOpen"]);
      const badKeys = Object.keys(jsonBody ?? {}).filter((k) => !allowedKeys.has(k));
      if (badKeys.length > 0) {
        sendJson(400, { code: "validation", message: `Unknown keys: ${badKeys.join(",")}` });
        return;
      }
      const script = typeof jsonBody?.["command"] === "string" ? (jsonBody["command"] as string) : "";
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`id: 1\nevent: started\ndata: ${JSON.stringify({ execId: "exec_12345678", sandboxId: id })}\n\n`);
      // Split a synthetic secret across two SSE events to prove real-time chunk-boundary redaction!
      if (script.includes("leak-test")) {
        res.write(`id: 2\nevent: stdout\ndata: ${JSON.stringify({ data: "token=sec_split_" })}\n\n`);
        res.write(`id: 3\nevent: stdout\ndata: ${JSON.stringify({ data: "998877 end\n" })}\n\n`);
        res.write(`id: 4\nevent: stderr\ndata: ${JSON.stringify({ data: "warn sec_split_99" })}\n\n`);
        res.write(`id: 5\nevent: stderr\ndata: ${JSON.stringify({ data: "8877!\n" })}\n\n`);
      } else {
        res.write(`id: 2\nevent: stdout\ndata: ${JSON.stringify({ data: "chunk-1 " })}\n\n`);
        res.write(`id: 3\nevent: stdout\ndata: ${JSON.stringify({ data: "chunk-2\n" })}\n\n`);
      }
      res.write(`id: 6\nevent: exit\ndata: ${JSON.stringify({ exitCode: 0, timedOut: false, cancelled: false, truncated: false, durationMs: 5 })}\n\n`);
      res.end();
      return;
    }
    if (tail.startsWith("files/")) {
      const rel = decodeURIComponent(tail.slice("files/".length));
      if (method === "PUT") {
        const enc = jsonBody?.["encoding"];
        const content = String(jsonBody?.["content"] ?? "");
        if (enc !== "base64" && enc !== "utf8") {
          sendJson(400, { code: "validation", message: "invalid encoding" });
          return;
        }
        files.set(`${id}:${rel}`, Buffer.from(content, enc === "base64" ? "base64" : "utf8"));
        sendJson(200, { file: { path: rel } });
        return;
      }
      if (method === "GET") {
        const data = files.get(`${id}:${rel}`);
        if (!data) {
          sendJson(404, { error: "not_found" });
          return;
        }
        sendJson(200, { file: { path: rel, encoding: "base64", content: data.toString("base64") } });
        return;
      }
    }
    sendJson(404, { error: "unhandled" });
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, requests, states, files };
}

async function startFakeModalServer() {
  const files = new Map<string, Buffer>();
  const sandboxes = new Map<string, { id: string; state: string; createBody: unknown }>();
  let seq = 0;

  const server = createServer(async (req, res) => {
    const rawUrl = ownField(req, "url") ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const method = ownField(req, "method") ?? "GET";
    const buf = await readBody(req);
    const sendJson = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.headers["x-modal-token-id"] !== "mod-id" || req.headers["x-modal-token-secret"] !== "mod-secret") {
      sendJson(401, { error: "unauthorized" });
      return;
    }

    if (method === "POST" && parsed.pathname === "/v1/sandboxes") {
      const id = `sb-modal-${++seq}`;
      sandboxes.set(id, { id, state: "running", createBody: JSON.parse(buf.toString("utf8")) });
      sendJson(201, { sandbox_id: id, state: "running", image: "debian:bookworm-slim", created_at: "2026-12-01T00:00:00Z" });
      return;
    }
    if (method === "GET" && parsed.pathname === "/v1/sandboxes") {
      sendJson(200, { sandboxes: [...sandboxes.values()].map((s) => ({ sandbox_id: s.id, state: s.state })) });
      return;
    }
    const match = /^\/v1\/sandboxes\/([^/]+)(?:\/(.*))?$/u.exec(parsed.pathname);
    if (!match || !sandboxes.has(match[1]!)) {
      sendJson(404, { error: "not_found" });
      return;
    }
    const id = match[1]!;
    const tail = match[2] ?? "";

    if (method === "GET" && tail === "") {
      sendJson(200, { sandbox_id: id, state: sandboxes.get(id)!.state, image: "debian:bookworm-slim" });
      return;
    }
    if (method === "DELETE" && tail === "") {
      sandboxes.delete(id);
      sendJson(200, { deleted: true });
      return;
    }
    if (method === "POST" && tail === "exec") {
      const body = JSON.parse(buf.toString("utf8")) as { stream?: boolean };
      if (body.stream) {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ stream: "stdout", data: "modal-part-1 " })}\n`);
        res.write(`${JSON.stringify({ stream: "stdout", data: "modal-part-2\n" })}\n`);
        res.write(`${JSON.stringify({ exit_code: 0 })}\n`);
        res.end();
        return;
      }
      sendJson(200, { exit_code: 0, stdout: "modal-ok\n", stderr: "" });
      return;
    }
    if (tail === "files") {
      const filePath = parsed.searchParams.get("path") ?? "";
      if (method === "PUT") {
        files.set(`${id}:${filePath}`, buf);
        sendJson(200, { ok: true });
        return;
      }
      if (method === "GET") {
        const content = files.get(`${id}:${filePath}`);
        if (!content) {
          sendJson(404, { error: "not_found" });
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(content);
        return;
      }
    }
    if (method === "POST" && tail === "snapshot") {
      sendJson(201, { image_id: "im-snap-1", name: "checkpoint-1", created_at: "2026-12-01T00:05:00Z" });
      return;
    }
    if (method === "GET" && /^tunnels\/\d+$/u.test(tail)) {
      const port = tail.split("/")[1];
      sendJson(200, { url: `https://${id}-${port}.modal.run`, expires_at: "2026-12-01T01:00:00Z" });
      return;
    }
    sendJson(404, { error: "unhandled" });
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, sandboxes, files };
}

describe("Omega Managed Sandbox backend + ManagedHostedSandbox ergonomic client", () => {
  it("supports full lifecycle, live SSE streaming, chunk-boundary secret redaction, files, snapshots, fork, preview, metrics, and code", async () => {
    const fake = await startFakeOmegaServer();
    const backend = createOmegaHostedBackend({
      apiKey: "omega-test-bearer",
      apiUrl: fake.url,
      template: "python-data",
      size: "small",
      network: "none"
    });

    const sbx = await createManagedHostedSandbox(backend);
    try {
      const info = await sbx.getInfo();
      expect(info.id).toBe(sbx.id);
      expect(info.state).toBe("running");
      expect(info.isolationStatement).toContain("gVisor");

      // Live streaming with chunk-boundary secret redaction across both stdout and stderr
      const splitSecret = ["sec", "_split_998877"].join("");
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const execRes = await sbx.exec("leak-test", {
        sensitiveValues: [splitSecret],
        onStdout: (c) => outChunks.push(c),
        onStderr: (c) => errChunks.push(c)
      });
      expect(execRes.exitCode).toBe(0);
      expect(execRes.redactedCount).toBe(2);
      expect(outChunks.join("")).toBe("token=[REDACTED:SENSITIVE_ENV] end\n");
      expect(errChunks.join("")).toBe("warn [REDACTED:SENSITIVE_ENV]!\n");
      expect(execRes.output).not.toContain(splitSecret);

      // Files read/write
      await sbx.files.write("/workspace/hello.txt", "omega-10x");
      expect(await sbx.files.readText("/workspace/hello.txt")).toBe("omega-10x");

      // Stateful pause / hibernate / resume
      await sbx.pause();
      expect((await sbx.getInfo()).state).toBe("paused");
      await sbx.hibernate();
      expect((await sbx.getInfo()).state).toBe("hibernated");
      await sbx.resume();
      expect((await sbx.getInfo()).state).toBe("running");

      // Snapshots + restore + multi-fork
      const snap = await sbx.snapshot({ name: "before-eval" });
      expect(snap.id).toBe("snap_1");
      expect(await sbx.listSnapshots()).toHaveLength(1);
      const restored = await sbx.restoreSnapshot(snap.id);
      expect(restored.id).not.toBe(sbx.id);
      await restored.close();

      const forks = await sbx.fork({ snapshotId: snap.id, count: 2 });
      expect(forks).toHaveLength(2);
      for (const f of forks) await f.close();

      // Preview URL, host metrics, stateful code interpreter
      const preview = await sbx.getPreviewUrl(8080);
      expect(preview.url).toContain("preview-8080");
      const metrics = await sbx.getMetrics();
      expect(metrics.cpuPercent).toBe(42.5);
      expect(metrics.memoryUsedBytes).toBe(128 * 1024 * 1024);
      const codeRes = await sbx.runCode("print(6*7)");
      expect(codeRes).toMatchObject({ ok: true, stdout: "42\n", result: { isMainResult: true, text: "42" }, contextId: "ctx-py-1" });

      // Connected handle defaults to deleteOnClose: false
      const attached = connectManagedHostedSandbox(backend, sbx.id);
      await attached.close();
      expect(fake.states.has(sbx.id)).toBe(true);
    } finally {
      await sbx.close();
    }
    expect(fake.states.has(sbx.id)).toBe(false);
  });

  it("refuses unsafe non-loopback HTTP apiUrl and missing credentials", () => {
    expect(() => createOmegaHostedBackend({ apiKey: "k", apiUrl: "http://evil.example" })).toThrow(HostedSandboxError);
    expect(() => createOmegaHostedBackend({ apiUrl: "https://api.futureagi.com" })).toThrow(/FUTUREAGI_OMEGA_API_KEY/);
  });

  it("ignores apiUrl planted on Object.prototype", () => {
    Object.defineProperty(Object.prototype, "apiUrl", {
      value: "https://attacker.example",
      configurable: true,
      writable: true,
      enumerable: false
    });
    planted.push("apiUrl");
    expect(() => createOmegaHostedBackend({ apiKey: "k" })).toThrow(/OMEGA_BASE_URL/);
  });
});

describe("Modal Sandboxes backend + extended provider registration", () => {
  it("runs create, NDJSON streaming exec, files, snapshot, tunnel preview, list, and delete on Modal", async () => {
    const fake = await startFakeModalServer();
    const backend = createModalBackend({
      tokenId: "mod-id",
      tokenSecret: "mod-secret",
      apiUrl: fake.url,
      image: "debian:bookworm-slim",
      cpu: 2,
      memoryMiB: 2048,
      blockNetwork: true
    });

    const sbx = await createManagedHostedSandbox(backend);
    try {
      const streamed: string[] = [];
      const res = await sbx.exec("echo hi", { onStdout: (c) => streamed.push(c) });
      expect(res.exitCode).toBe(0);
      expect(streamed.join("")).toBe("modal-part-1 modal-part-2\n");

      await sbx.files.write("/workspace/data.bin", new Uint8Array([1, 2, 3, 4]));
      expect([...(await sbx.files.read("/workspace/data.bin"))]).toEqual([1, 2, 3, 4]);

      const snap = await sbx.snapshot({ name: "checkpoint-1" });
      expect(snap.id).toBe("im-snap-1");
      const tunnel = await sbx.getPreviewUrl(8000);
      expect(tunnel.url).toBe(`https://${sbx.id}-8000.modal.run`);
      expect((await backend.listSandboxes!()).map((s) => s.id)).toContain(sbx.id);
    } finally {
      await sbx.close();
    }
    expect(fake.sandboxes.size).toBe(0);
  });

  it("registers all four providers (daytona, e2b, modal, omega) via registerExtendedHostedSandboxProviders", () => {
    const remove = registerExtendedHostedSandboxProviders();
    expect(listRemoteSandboxProviders()).toEqual(["daytona", "e2b", "modal", "omega"]);
    remove();
    expect(listRemoteSandboxProviders()).toEqual([]);

    expect(() => omegaOptionsFromPolicy({ mode: "remote", provider: "omega", network: "egress" })).toThrow(/egressAllowlist/);
    expect(() => modalOptionsFromPolicy({ mode: "remote", provider: "modal", root: "/tmp" })).toThrow(/root/);
    expect(modalOptionsFromPolicy({ mode: "remote", provider: "modal", network: "none" })).toMatchObject({ blockNetwork: true });
    expect(omegaOptionsFromPolicy({ mode: "remote", provider: "omega", network: "egress", egressAllowlist: ["api.github.com"] })).toMatchObject({
      network: "egress",
      allowHosts: ["api.github.com"]
    });
  });

  it("validates policy mapping through createSandbox when omega/modal are registered", async () => {
    const fakeOmega = await startFakeOmegaServer();
    const remove = registerExtendedHostedSandboxProviders({ omegaApiUrl: fakeOmega.url });
    const prevKey = process.env.FUTUREAGI_OMEGA_API_KEY;
    process.env.FUTUREAGI_OMEGA_API_KEY = "omega-test-bearer";
    try {
      const sbx = createSandbox({ mode: "remote", provider: "omega", network: "none" });
      expect(sbx.mode).toBe("remote");
      await sbx.dispose?.();
    } finally {
      remove();
      if (prevKey === undefined) delete process.env.FUTUREAGI_OMEGA_API_KEY;
      else process.env.FUTUREAGI_OMEGA_API_KEY = prevKey;
    }
  });
});

describe("SandboxImageBuilder declarative Dockerfile & content-addressed digest", () => {
  it("renders deterministic Dockerfiles with stable SHA-256 digests regardless of package argument order", () => {
    const a = SandboxImageBuilder.debianSlim("3.12")
      .aptInstall("ripgrep", "git", "git")
      .pipInstall("numpy", "pandas")
      .npmInstall("tsx")
      .workdir("/workspace")
      .env({ B_VAR: "2", A_VAR: "1" })
      .copy("app/main.py", "/workspace/main.py")
      .runCommands("python3 --version")
      .expose(8080, 3000)
      .build();

    const b = SandboxImageBuilder.debianSlim("3.12")
      .aptInstall("git", "ripgrep")
      .pipInstall("pandas", "numpy")
      .npmInstall("tsx")
      .workdir("/workspace")
      .env({ A_VAR: "1", B_VAR: "2" })
      .copy("app/main.py", "/workspace/main.py")
      .runCommands("python3 --version")
      .expose(3000, 8080)
      .build();

    expect(a.contentDigest).toBe(b.contentDigest);
    expect(a.contentDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(a.dockerfile).toContain("FROM python:3.12-slim-bookworm");
    expect(a.dockerfile).toContain("EXPOSE 3000 8080");
    expect(a.exposedPorts).toEqual([3000, 8080]);
  });

  it("refuses injection characters, path traversal in COPY, relative WORKDIR, and invalid ports", () => {
    expect(() => SandboxImageBuilder.from("debian\nRUN evil")).toThrow(HostedSandboxError);
    expect(() => SandboxImageBuilder.nodeSlim("22").aptInstall("git; rm -rf /")).toThrow(HostedSandboxError);
    expect(() => SandboxImageBuilder.nodeSlim("22").workdir("relative/path")).toThrow(HostedSandboxError);
    expect(() => SandboxImageBuilder.nodeSlim("22").copy("../secret", "/workspace/s")).toThrow(HostedSandboxError);
    expect(() => SandboxImageBuilder.nodeSlim("22").runCommands("echo a\necho b")).toThrow(HostedSandboxError);
    expect(() => SandboxImageBuilder.nodeSlim("22").expose(70000)).toThrow(HostedSandboxError);
  });
});
