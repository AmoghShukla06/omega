import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import type { JsonObject } from "./types.js";
import { createHttpWebFetchPort, createWebFetchManyTool } from "./web-research.js";

/**
 * The native page reader keeps an idle connection open briefly and reuses it for a later request from the
 * same port to the same validated address, port and (for HTTPS) TLS name. These tests count the server's
 * connections to prove the reuse, the partitions of the pool, the single reconnect after a stale socket,
 * and that cancelled or aborted responses never leave a socket that a later request could read stale
 * bytes from.
 */

interface SeenRequest {
  readonly path: string;
  readonly host: string | undefined;
  readonly connection: number;
}

interface Site {
  readonly port: number;
  readonly requests: SeenRequest[];
  connections(): number;
}

type Handler = (request: IncomingMessage, response: ServerResponse, index: number) => void;

const servers: Array<Server | HttpsServer> = [];

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(request: IncomingMessage, response: ServerResponse): void {
  const pathname = escapeHtml(request.url ?? "/");
  response.writeHead(200, { "content-type": "text/html" });
  response.end(
    `<html><title>page ${pathname}</title><body><p>body of ${pathname}</p></body></html>`,
  );
}

/** A loopback HTTP server that numbers its connections and records which connection carried each request. */
async function site(
  handler: Handler = page,
  listen: { readonly host?: string; readonly port?: number } = {},
): Promise<Site> {
  const ids = new WeakMap<Socket, number>();
  let connections = 0;
  const requests: SeenRequest[] = [];
  const server = createServer({ keepAliveTimeout: 60_000 }, (request, response) => {
    const index = requests.length;
    requests.push({
      path: request.url ?? "/",
      host: request.headers.host,
      connection: ids.get(request.socket) ?? -1,
    });
    handler(request, response, index);
  });
  server.on("connection", (socket: Socket) => {
    ids.set(socket, connections);
    connections += 1;
  });
  const host = listen.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: listen.port ?? 0, ipv6Only: host.includes(":") }, () => resolve());
  });
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, requests, connections: () => connections };
}

const loopback = async () => [{ address: "127.0.0.1", family: 4 as const }];

function reader(options: { readonly timeoutMs?: number; readonly lookup?: typeof loopback } = {}) {
  return createHttpWebFetchPort({
    allowPrivateNetworkForTesting: true,
    dnsLookupImpl: options.lookup ?? loopback,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("web_fetch connection reuse", () => {
  it("reuses one connection for sequential fetches to one host, and every page is the right one", async () => {
    const origin = await site();
    const port = reader();
    for (const n of [1, 2, 3]) {
      const fetched = await port.fetchPage(`http://docs.test:${origin.port}/${n}`);
      expect(fetched.title).toBe(`page /${n}`);
      expect(fetched.text).toContain(`body of /${n}`);
    }
    expect(origin.connections()).toBe(1);
    expect(origin.requests.map((request) => request.connection)).toEqual([0, 0, 0]);
  });

  it("keeps a pool per port: two ports never share a connection, and each reuses its own", async () => {
    const origin = await site();
    const first = reader();
    const second = reader();
    await first.fetchPage(`http://docs.test:${origin.port}/a1`);
    await second.fetchPage(`http://docs.test:${origin.port}/b1`);
    await first.fetchPage(`http://docs.test:${origin.port}/a2`);
    await second.fetchPage(`http://docs.test:${origin.port}/b2`);
    expect(origin.connections()).toBe(2);
    expect(origin.requests.map((request) => request.connection)).toEqual([0, 1, 0, 1]);
  });

  it("web_fetch_many with more same-host URLs than its concurrency opens at most that many connections", async () => {
    const origin = await site();
    const tool = createWebFetchManyTool(reader());
    const requests = Array.from({ length: 16 }, (_, n) => ({
      url: `http://docs.test:${origin.port}/${n}`,
    }));
    const first = (await tool.execute({ requests }, {} as never)) as JsonObject;
    expect(first).toMatchObject({ ok: true, succeeded: 16 });
    const second = (await tool.execute({ requests }, {} as never)) as JsonObject;
    expect(second).toMatchObject({ ok: true, succeeded: 16 });
    expect(origin.requests).toHaveLength(32);
    // A fresh socket per request would have opened 32.
    expect(origin.connections()).toBeLessThanOrEqual(8);
  });

  it("never shares a connection across ports of the same address", async () => {
    const one = await site();
    const two = await site();
    const port = reader();
    for (const n of [1, 2]) {
      expect((await port.fetchPage(`http://docs.test:${one.port}/${n}`)).title).toBe(`page /${n}`);
      expect((await port.fetchPage(`http://docs.test:${two.port}/${n}`)).title).toBe(`page /${n}`);
    }
    expect([one.connections(), two.connections()]).toEqual([1, 1]);
    expect([one.requests.length, two.requests.length]).toEqual([2, 2]);
  });

  it("never reuses a connection across DNS answers for the same name and port", async (context) => {
    const v4 = await site();
    let v6: Site;
    try {
      v6 = await site(page, { host: "::1", port: v4.port });
    } catch {
      context.skip();
      return;
    }
    let turn = 0;
    const rotating = async () =>
      turn++ % 2 === 0
        ? [{ address: "127.0.0.1", family: 4 as const }]
        : [{ address: "::1", family: 6 as const }];
    const port = reader({ lookup: rotating as unknown as typeof loopback });
    for (const n of [1, 2, 3, 4]) {
      expect((await port.fetchPage(`http://docs.test:${v4.port}/${n}`)).title).toBe(`page /${n}`);
    }
    expect(v4.requests.map((request) => request.path)).toEqual(["/1", "/3"]);
    expect(v6.requests.map((request) => request.path)).toEqual(["/2", "/4"]);
    expect([v4.connections(), v6.connections()]).toEqual([1, 1]);
  });
});

describe("web_fetch on a stale pooled connection", () => {
  it("reconnects once on a fresh socket when the server closed the idle connection without answering", async () => {
    const origin = await site((request, response, index) => {
      if (index === 1) {
        request.socket.destroy();
        return;
      }
      page(request, response);
    });
    const port = reader();
    expect((await port.fetchPage(`http://docs.test:${origin.port}/1`)).title).toBe("page /1");
    expect((await port.fetchPage(`http://docs.test:${origin.port}/2`)).title).toBe("page /2");
    expect(origin.requests.map((request) => [request.path, request.connection])).toEqual([
      ["/1", 0],
      ["/2", 0],
      ["/2", 1],
    ]);
    expect(origin.connections()).toBe(2);
  });

  it("reconnects at most once: a reset on the fresh socket is an error, not a loop", async () => {
    const origin = await site((request, response, index) => {
      if (index >= 1) {
        request.socket.destroy();
        return;
      }
      page(request, response);
    });
    const port = reader();
    await port.fetchPage(`http://docs.test:${origin.port}/1`);
    await expect(port.fetchPage(`http://docs.test:${origin.port}/2`)).rejects.toThrow();
    await sleep(200);
    expect(origin.requests.map((request) => request.path)).toEqual(["/1", "/2", "/2"]);
    expect(origin.connections()).toBe(2);
  });

  it("does not resend a request whose response had started when a reused socket was reset", async () => {
    const origin = await site((request, response, index) => {
      if (index === 1) {
        response.writeHead(200, { "content-type": "text/html", "content-length": "100000" });
        response.write(`<html><title>partial</title><body>${"x".repeat(1000)}`);
        setTimeout(() => request.socket.resetAndDestroy(), 30);
        return;
      }
      page(request, response);
    });
    const port = reader();
    await port.fetchPage(`http://docs.test:${origin.port}/1`);
    await expect(port.fetchPage(`http://docs.test:${origin.port}/2`)).rejects.toThrow();
    await sleep(200);
    expect(origin.requests.map((request) => request.path)).toEqual(["/1", "/2"]);
  });
});

describe("web_fetch after a cancelled, aborted or slow response", () => {
  it("reads the right page after an error status whose body was cancelled", async () => {
    const origin = await site((request, response) => {
      if (request.url === "/missing") {
        response.writeHead(404, { "content-type": "text/html" });
        response.end(`<html><title>not here</title><body>${"missing ".repeat(2000)}</body></html>`);
        return;
      }
      page(request, response);
    });
    const port = reader();
    await expect(port.fetchPage(`http://docs.test:${origin.port}/missing`)).rejects.toThrow(
      /HTTP 404/,
    );
    const fetched = await port.fetchPage(`http://docs.test:${origin.port}/after`);
    expect(fetched.title).toBe("page /after");
    expect(fetched.text).toContain("body of /after");
  });

  it("never reuses the socket of a body refused for its size", async () => {
    const origin = await site((request, response) => {
      if (request.url === "/huge") {
        response.writeHead(200, {
          "content-type": "text/html",
          "content-length": String(9 * 1024 * 1024),
        });
        response.write("<html><title>huge</title>");
        return;
      }
      page(request, response);
    });
    const port = reader();
    await expect(port.fetchPage(`http://docs.test:${origin.port}/huge`)).rejects.toThrow(
      /safe body limit/,
    );
    const fetched = await port.fetchPage(`http://docs.test:${origin.port}/after`);
    expect(fetched.title).toBe("page /after");
    expect(origin.requests.map((request) => [request.path, request.connection])).toEqual([
      ["/huge", 0],
      ["/after", 1],
    ]);
  });

  it("reads the right page after a fetch aborted mid-body by its deadline", async () => {
    const origin = await site((request, response) => {
      if (request.url === "/stall") {
        response.writeHead(200, { "content-type": "text/html", "content-length": "5000" });
        response.write("<html><title>stalled</title><body>");
        return;
      }
      page(request, response);
    });
    const port = reader({ timeoutMs: 400 });
    await port.fetchPage(`http://docs.test:${origin.port}/warm`);
    await expect(port.fetchPage(`http://docs.test:${origin.port}/stall`)).rejects.toThrow();
    const fetched = await port.fetchPage(`http://docs.test:${origin.port}/after`);
    expect(fetched.title).toBe("page /after");
    expect(fetched.text).toContain("body of /after");
  });

  it("an earlier fetch's deadline firing never breaks a later fetch on the same reused socket", async () => {
    const origin = await site((request, response) => {
      if (request.url === "/late") {
        setTimeout(() => page(request, response), 400);
        return;
      }
      page(request, response);
    });
    const port = reader({ timeoutMs: 600 });
    await port.fetchPage(`http://docs.test:${origin.port}/first`);
    await sleep(350);
    // The first fetch's deadline fires about 600 ms in, while this one is waiting on the same socket.
    const fetched = await port.fetchPage(`http://docs.test:${origin.port}/late`);
    expect(fetched.title).toBe("page /late");
    expect(origin.connections()).toBe(1);
  });

  it("does not cut off a response that stays silent past the pool's 5 s idle timeout", async () => {
    const origin = await site((request, response) => {
      if (request.url === "/slow") {
        setTimeout(() => page(request, response), 5_500);
        return;
      }
      page(request, response);
    });
    const port = reader();
    await port.fetchPage(`http://docs.test:${origin.port}/first`);
    const fetched = await port.fetchPage(`http://docs.test:${origin.port}/slow`);
    expect(fetched.title).toBe("page /slow");
    expect(origin.connections()).toBe(1);
  }, 15_000);
});

describe("web_fetch connection reuse over HTTPS", () => {
  const webResearchModule = fileURLToPath(new URL("./web-research.ts", import.meta.url));

  it("never shares a connection across TLS names on one address and port, and the process exits with idle sockets open", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "web-fetch-keepalive-tls-"));
    try {
      const configPath = path.join(directory, "test-only-certificate.cnf");
      const keyPath = path.join(directory, "test-only-private-key.pem");
      const certificatePath = path.join(directory, "test-only-certificate.pem");
      writeFileSync(
        configPath,
        [
          "[req]",
          "distinguished_name = subject",
          "x509_extensions = extensions",
          "prompt = no",
          "[subject]",
          "CN = a.test",
          "[extensions]",
          "subjectAltName = DNS:a.test,DNS:b.test",
          "basicConstraints = critical,CA:TRUE",
          "keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign",
          "extendedKeyUsage = serverAuth",
          "",
        ].join("\n"),
      );
      // Generated only when the test runs; no checked-in key.
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-sha256",
          "-days",
          "1",
          "-config",
          configPath,
          "-keyout",
          keyPath,
          "-out",
          certificatePath,
        ],
        { stdio: "ignore", timeout: 10_000 },
      );

      const ids = new WeakMap<Socket, number>();
      const servernames: Array<string | false> = [];
      const requests: SeenRequest[] = [];
      const server = createHttpsServer(
        {
          key: readFileSync(keyPath),
          cert: readFileSync(certificatePath),
          keepAliveTimeout: 60_000,
        },
        (request, response) => {
          requests.push({
            path: request.url ?? "/",
            host: request.headers.host,
            connection: ids.get(request.socket) ?? -1,
          });
          page(request, response);
        },
      );
      server.on("secureConnection", (socket) => {
        ids.set(socket, servernames.length);
        servernames.push(socket.servername);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      servers.push(server);
      const port = (server.address() as AddressInfo).port;

      // NODE_EXTRA_CA_CERTS is read only at process start, so the client runs in its own process.
      const script = `
        const { createHttpWebFetchPort } = await import(${JSON.stringify(webResearchModule)});
        const reader = createHttpWebFetchPort({
          allowPrivateNetworkForTesting: true,
          dnsLookupImpl: async () => [{ address: "127.0.0.1", family: 4 }]
        });
        const titles = [];
        for (const host of ["a.test", "b.test", "a.test"]) {
          titles.push((await reader.fetchPage("https://" + host + ":" + process.argv[1] + "/" + host)).title);
        }
        process.stdout.write(JSON.stringify({ titles, doneAt: Date.now() }));`;
      const child = await new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
        exitAt: number;
      }>((resolve, reject) => {
        const proc = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", script, String(port)],
          {
            cwd: path.dirname(webResearchModule),
            env: { ...process.env, NODE_EXTRA_CA_CERTS: certificatePath },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        proc.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        proc.on("error", reject);
        proc.on("close", (code) => resolve({ code, stdout, stderr, exitAt: Date.now() }));
      });
      expect(child.code, child.stderr).toBe(0);
      const result = JSON.parse(child.stdout) as { titles: string[]; doneAt: number };
      expect(result.titles).toEqual(["page /a.test", "page /b.test", "page /a.test"]);
      // One TLS connection per name; the third request rides the first name's connection.
      expect(servernames).toEqual(["a.test", "b.test"]);
      expect(requests.map((request) => [request.host, request.connection])).toEqual([
        [`a.test:${port}`, 0],
        [`b.test:${port}`, 1],
        [`a.test:${port}`, 0],
      ]);
      // Idle pooled sockets are unref'd: the process exits at once, not after the 5 s idle timeout.
      expect(child.exitAt - result.doneAt).toBeLessThan(2_500);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
