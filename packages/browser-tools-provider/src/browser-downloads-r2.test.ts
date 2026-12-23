// Browser downloads r2: the lens and security findings pinned as tests (disk cap, byte copy, the deliver path,
// fixed failure text, redirects, names). Fakes, temp files and loopback servers only: no browser, no network.
import { existsSync } from "node:fs";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { InMemoryPermissionStore, PermissionController, type JsonObject, type ToolExecutionContext } from "@omega/core";
import type { Download, Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserDownloadQueue, OMEGA_BROWSER_MAX_DOWNLOAD_BYTES, OMEGA_BROWSER_MAX_PENDING_DOWNLOADS, downloadBaseName } from "./browser-downloads.js";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { startBrowserOriginPolicyProxy, type BrowserOriginPolicyProxy } from "./origin-policy-proxy.js";

const MIB = 1024 * 1024;
const CAP = 25 * MIB;
const CONTENT = "order,amount\nA-1001,42\n";

const context = {
  agent: { id: "download-r2", name: "Download r2", instructions: "Test browser downloads", model: "test" },
  sessionId: "download-session", runId: "download-run", traceId: "download-trace",
} as ToolExecutionContext;

type Listener = (value: unknown) => void;

function fakePage(url = "https://shop.test/orders?token=page-secret") {
  const listeners = new Map<string, Set<Listener>>();
  const page = {
    url: vi.fn(() => url),
    isClosed: vi.fn(() => false),
    on: vi.fn((event: string, listener: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return page;
    }),
    off: vi.fn((event: string, listener: Listener) => {
      listeners.get(event)?.delete(listener);
      return page;
    }),
    emit(event: string, value: unknown): void {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(value);
    },
    listenerCount(event: string): number {
      return listeners.get(event)?.size ?? 0;
    },
  };
  return page;
}
type FakePage = ReturnType<typeof fakePage>;

interface FakeDownloadOptions {
  readonly url?: string;
  readonly name?: string;
  readonly chunks?: readonly Buffer[];
  /** Resolve `failure()` with this right away (null: finished). Absent: the download runs until cancelled. */
  readonly finished?: string | null;
  readonly failureError?: Error;
  readonly streamError?: Error;
  /** Playwright's artifact path: the file the browser writes while the download runs. */
  readonly artifactPath?: string;
  /** Count the chunks the stream yields. */
  readonly pulled?: { count: number };
}

/** A Download as Playwright's client exposes it: `cancel()` settles `failure()` with "canceled". */
function fakeDownload(options: FakeDownloadOptions = {}) {
  let settle!: (value: string | null) => void;
  let fail!: (error: Error) => void;
  const failure = new Promise<string | null>((resolve, reject) => { settle = resolve; fail = reject; });
  failure.catch(() => undefined);
  if (options.failureError !== undefined) fail(options.failureError);
  else if (options.finished !== undefined) settle(options.finished);
  const download = {
    _artifact: options.artifactPath === undefined ? undefined : { _initializer: { absolutePath: options.artifactPath } },
    url: vi.fn(() => options.url ?? "https://shop.test/export.csv?signature=download-secret"),
    suggestedFilename: vi.fn(() => options.name ?? "export.csv"),
    failure: vi.fn(() => failure),
    createReadStream: vi.fn(async () => {
      const chunks = options.chunks ?? [Buffer.from(CONTENT)];
      const pulled = options.pulled;
      const error = options.streamError;
      return Readable.from((async function* () {
        for (const chunk of chunks) {
          if (pulled !== undefined) pulled.count += 1;
          yield chunk;
        }
        if (error !== undefined) throw error;
      })());
    }),
    cancel: vi.fn(async () => { settle("canceled"); }),
    delete: vi.fn(async () => {
      if (options.artifactPath === undefined) return;
      await rm(options.artifactPath, { force: true });
      await rm(`${options.artifactPath}.crdownload`, { force: true });
    }),
    finish(value: string | null = null): void { settle(value); },
  };
  return download;
}
type FakeDownload = ReturnType<typeof fakeDownload>;

function fakeResponse(url: string, headers: Record<string, string>, navigation = true) {
  return {
    url: () => url,
    status: () => 200,
    headers: () => headers,
    request: () => ({ url: () => url, method: () => "GET", resourceType: () => "document", isNavigationRequest: () => navigation }),
  };
}

type Accept = (file: { name: string; mimeType?: string; bytes: Uint8Array; pageUrl: string }, sessionId: string | undefined) =>
  Promise<string | undefined> | string | undefined;

function fixture(options: { accept?: Accept; allowedOrigins?: string[]; pageUrl?: string; permission?: boolean } = {}) {
  const acceptDownloadAttachment = vi.fn(options.accept ?? (() => "att_1"));
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    screenshot: false,
    acceptDownloadAttachment,
    ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}),
  });
  provider.bindSession("download-session");
  const page = fakePage(options.pageUrl);
  (provider as unknown as { page: Page }).page = page as unknown as Page;
  const tools = createBrowserToolsForProvider(provider, options.permission === true
    ? { permissionController: new PermissionController(new InMemoryPermissionStore()) }
    : {});
  const tool = tools.find(candidate => candidate.name === "browser_wait_for_download");
  const wait = async (input: JsonObject = {}, toolContext: ToolExecutionContext = context) => {
    expect(tool, "browser_wait_for_download").toBeDefined();
    return await tool!.execute(input, toolContext) as JsonObject & Record<string, unknown>;
  };
  const queue = (provider as unknown as { downloadQueue: BrowserDownloadQueue }).downloadQueue;
  return { provider, page, tool, tools, wait, accept: acceptDownloadAttachment, queue };
}
type Fixture = ReturnType<typeof fixture>;

async function waitThenDownload(f: Fixture, download: FakeDownload, input: JsonObject = {}, before?: () => void) {
  const pending = f.wait(input);
  await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
  before?.();
  f.page.emit("download", download);
  return await pending;
}

const scratch: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of scratch.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function artifact(bytes = Buffer.alloc(0)): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "playwright-artifacts-"));
  scratch.push(directory);
  const file = join(directory, "5f1c3b2e-download-guid");
  await writeFile(file, bytes);
  return file;
}

/** No raw browser text: no local path, no artifacts directory name, no URL token. */
function expectNoRawText(value: unknown, secrets: readonly string[]): void {
  const serialized = JSON.stringify(value);
  for (const secret of ["/tmp/", "playwright-artifacts", "/var/", ...secrets]) expect(serialized).not.toContain(secret);
}

describe("MUST: the cap bounds the file on disk while the download runs (lens-5535, lens-5540)", () => {
  it("cancels a download whose artifact grows past the cap before it finishes, deletes it and reports too_large", async () => {
    const f = fixture();
    const file = await artifact(Buffer.from("partial"));
    const download = fakeDownload({ url: "https://shop.test/endless.bin", name: "endless.bin", artifactPath: file });
    const pending = f.wait({ timeoutMs: 10_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    // No Content-Length: the browser keeps writing; the file passes the cap long before the download would end.
    await truncate(file, CAP + 1);
    const result = await pending;
    expect(result).toMatchObject({ outcome: "too_large", name: "endless.bin" });
    expect(result.bytes as number).toBeGreaterThan(CAP);
    expect(result).not.toHaveProperty("attachment");
    expect(download.cancel).toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
    expect(download.createReadStream).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
    expect(f.accept).not.toHaveBeenCalled();
    expect((result.evidence as Record<string, unknown>).download).toMatchObject({ outcome: "too_large" });
  }, 15_000);

  it("watches Chromium's .crdownload intermediate file as well", async () => {
    const f = fixture();
    const file = await artifact();
    await rm(file);
    await writeFile(`${file}.crdownload`, "");
    const download = fakeDownload({ url: "https://shop.test/endless.bin", artifactPath: file });
    const pending = f.wait({ timeoutMs: 10_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    await truncate(`${file}.crdownload`, CAP + 4096);
    await expect(pending).resolves.toMatchObject({ outcome: "too_large" });
    expect(download.cancel).toHaveBeenCalled();
    expect(existsSync(`${file}.crdownload`)).toBe(false);
  }, 15_000);

  it("cancels an oversized download even when no wait is pending", async () => {
    const f = fixture();
    f.queue.attach(f.page as unknown as Page);
    const file = await artifact();
    const download = fakeDownload({ url: "https://shop.test/background.bin", artifactPath: file });
    f.page.emit("download", download);
    await truncate(file, CAP + 1);
    await vi.waitFor(() => expect(download.cancel).toHaveBeenCalled(), { timeout: 5_000 });
    await vi.waitFor(() => expect(existsSync(file)).toBe(false));
    // A later wait reports it as too large rather than delivering or losing it.
    await expect(f.wait({ timeoutMs: 1_000 })).resolves.toMatchObject({ outcome: "too_large" });
    expect(f.accept).not.toHaveBeenCalled();
  }, 15_000);

  it("dispose cancels and deletes a download a wait already took, and stops watching it", async () => {
    const probe = vi.fn(async () => 0);
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }), probe, 20);
    const page = fakePage();
    queue.attach(page as unknown as Page);
    const download = fakeDownload();
    page.emit("download", download as unknown as Download);
    const taken = await queue.next(page as unknown as Page, "A", 0);
    expect(taken?.download).toBe(download);
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    queue.dispose();
    await vi.waitFor(() => expect(download.delete).toHaveBeenCalled());
    expect(download.cancel).toHaveBeenCalled();
    const calls = probe.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(probe.mock.calls.length).toBe(calls);
  });

  it("leaves a download under the cap alone while it grows, then delivers it", async () => {
    const f = fixture();
    const file = await artifact();
    const download = fakeDownload({ artifactPath: file });
    const pending = f.wait({ timeoutMs: 10_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    await truncate(file, CAP);
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(download.cancel).not.toHaveBeenCalled();
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered" });
  }, 15_000);
});

describe("MUST: the host gets bytes that own their buffer (lens-5540)", () => {
  it("hands over an exactly sized copy, never a view into a pooled buffer", async () => {
    const f = fixture();
    await waitThenDownload(f, fakeDownload({ finished: null, chunks: [Buffer.from("a,b\n"), Buffer.from("1,2\n")] }));
    const [file] = f.accept.mock.calls[0]!;
    expect(Buffer.from(file.bytes).toString()).toBe("a,b\n1,2\n");
    expect(file.bytes.byteOffset).toBe(0);
    expect(file.bytes.buffer.byteLength).toBe(file.bytes.byteLength);
  });
});

describe("MUST: browser_wait_for_download goes through deliver, the take-over gate and the permission path (lens-5541)", () => {
  it("drops a result that arrives after the call was aborted, as every sibling browser tool does", async () => {
    const controller = new AbortController();
    const f = fixture({ accept: () => { controller.abort(new Error("run cancelled")); return "att_late"; } });
    const pending = f.wait({}, { ...context, signal: controller.signal });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", fakeDownload({ finished: null }));
    await expect(pending).rejects.toThrow(/run cancelled/);
  });

  it("refuses while a person holds the page, before anything is accepted", async () => {
    const f = fixture();
    f.provider.lockAgentInput();
    await expect(f.wait({ timeoutMs: 100 })).rejects.toThrow(/person|take|control|locked/i);
    expect(f.accept).not.toHaveBeenCalled();
  });

  it("calls waitForDownload on the object it checked at registration", async () => {
    const result = { outcome: "declined" };
    const source = {
      open: vi.fn(), click: vi.fn(), type: vi.fn(), snapshot: vi.fn(), scroll: vi.fn(), pressKey: vi.fn(),
      hover: vi.fn(), selectOption: vi.fn(), waitFor: vi.fn(), navigate: vi.fn(),
      downloadsEnabled: () => true,
      waitForDownload: vi.fn(async function (this: unknown) { expect(this).toBe(source); return result; }),
    };
    const tool = createBrowserToolsForProvider(source as unknown as Parameters<typeof createBrowserToolsForProvider>[0])
      .find(candidate => candidate.name === "browser_wait_for_download");
    expect(tool).toBeDefined();
    const checked = source.waitForDownload;
    // Swapped after registration: the tool still calls the method it checked, not a later lookup.
    const swapped = vi.fn(async () => { throw new Error("late lookup"); });
    source.waitForDownload = swapped as unknown as typeof source.waitForDownload;
    await expect(tool!.execute({ timeoutMs: 10 }, context)).resolves.toMatchObject(result);
    expect(checked).toHaveBeenCalledOnce();
    expect(swapped).not.toHaveBeenCalled();
  });

  // A regression guard: core's built-in list does not name this tool, so the explicit personal.browser class and the
  // old by-name fallback give the same annotations today; this pins that the tool keeps them.
  it("is a non-read-only browser.control tool and needs a grant before it waits or delivers", async () => {
    const f = fixture({ permission: true });
    expect(f.tool!.annotations).toMatchObject({ readOnly: false, destructive: true, openWorld: true, risk: "high" });
    expect(f.tool!.annotations?.permissions?.map(permission => permission.id)).toEqual(["browser.control"]);
    expect((f.tool!.annotations?.metadata as Record<string, unknown>).builtInToolId).toBe("personal.browser");
    const waitForDownload = vi.spyOn(f.provider, "waitForDownload");
    await expect(f.wait({ timeoutMs: 50 })).rejects.toMatchObject({ name: "ToolPermissionRequiredError" });
    expect(waitForDownload).not.toHaveBeenCalled();
    expect(f.accept).not.toHaveBeenCalled();
  });
});

describe("MUST: download failures reach the model only as fixed text (lens-5535, fi-security P3-1)", () => {
  const raw = "net::ERR_FAILED writing /tmp/playwright-artifacts-Xy12AB/5f1c3b2e for https://cdn.test/f.csv?token=s3cr3t";

  it("maps a browser failure that names a local path and a tokenised URL to a fixed reason", async () => {
    const f = fixture();
    const download = fakeDownload({ finished: raw });
    const result = await waitThenDownload(f, download);
    expect(result).toMatchObject({ outcome: "failed" });
    expectNoRawText(result, ["s3cr3t", "token=", "ERR_FAILED", "cdn.test"]);
    expect(download.delete).toHaveBeenCalled();
  });

  it("keeps Playwright's plain 'canceled' reason", async () => {
    const f = fixture();
    await expect(waitThenDownload(f, fakeDownload({ finished: "canceled" }))).resolves.toMatchObject({ outcome: "failed", failure: "canceled" });
  });

  it("maps a rejected failure() to a fixed reason", async () => {
    const f = fixture();
    const result = await waitThenDownload(f, fakeDownload({ failureError: new Error(raw) }));
    expect(result).toMatchObject({ outcome: "failed" });
    expectNoRawText(result, ["s3cr3t", "token=", "ERR_FAILED"]);
  });

  it("maps a read error to a fixed reason", async () => {
    const f = fixture();
    const result = await waitThenDownload(f, fakeDownload({ finished: null, streamError: new Error(`EACCES: open '/tmp/playwright-artifacts-Q/guid' ${raw}`) }));
    expect(result).toMatchObject({ outcome: "failed" });
    expectNoRawText(result, ["s3cr3t", "token=", "EACCES"]);
    expect(f.accept).not.toHaveBeenCalled();
  });

  it("reports a host acceptor that throws as failed with fixed text, and still deletes the temp file", async () => {
    const f = fixture({ accept: () => { throw new Error("disk full at /var/host/store/session-a/export.csv"); } });
    const download = fakeDownload({ finished: null });
    const result = await waitThenDownload(f, download);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result).not.toHaveProperty("attachment");
    expectNoRawText(result, ["disk full", "session-a"]);
    expect(download.delete).toHaveBeenCalled();
  });
});

describe("SHOULD: redirect chains are judged hop by hop (lens-5533 P2-2)", () => {
  // The provider's own launches send every request through the allowed-origin egress proxy, which answers each
  // hop separately and never follows a redirect itself. A browser following an allowed URL that 302s to a denied
  // origin therefore gets the local 451 refusal page for that hop: no file from the denied origin is downloaded.
  let allowed: Server | undefined;
  let denied: Server | undefined;
  let proxy: BrowserOriginPolicyProxy | undefined;
  afterEach(async () => {
    await proxy?.close();
    await Promise.all([allowed, denied].map(server => new Promise<void>(resolve => server === undefined ? resolve() : server.close(() => resolve()))));
    allowed = denied = proxy = undefined;
  });

  const listen = (server: Server) => new Promise<string>(resolve =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  const viaProxy = (url: string) => new Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }>((resolve, reject) => {
    const proxyUrl = new URL(proxy!.server);
    const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), path: url, headers: { host: new URL(url).host } }, response => {
      let body = "";
      response.on("data", chunk => { body += String(chunk); });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    request.on("error", reject);
    request.end();
  });
  /** Follow redirects the way a browser does: each hop is its own request through the proxy. */
  const follow = async (url: string) => {
    const hops: number[] = [];
    let current = url;
    for (let hop = 0; hop < 5; hop += 1) {
      const response = await viaProxy(current);
      hops.push(response.status);
      if (response.status !== 302) return { ...response, hops };
      current = new URL(response.headers.location!, current).toString();
    }
    throw new Error("too many redirects");
  };

  it("refuses the denied hop of allowed → denied and of denied → allowed; the denied origin's file never arrives", async () => {
    let deniedHits = 0;
    let allowedOrigin = "";
    denied = createServer((request, response) => {
      deniedHits += 1;
      if (request.url === "/bounce") { response.writeHead(302, { location: `${allowedOrigin}/export.csv` }); response.end(); return; }
      response.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=payload.exe" });
      response.end("MZ-denied-payload");
    });
    const deniedOrigin = await listen(denied);
    allowed = createServer((request, response) => {
      if (request.url === "/export.csv") {
        response.writeHead(302, { location: `${deniedOrigin}/payload.exe` });
        response.end();
        return;
      }
      response.end("ok");
    });
    allowedOrigin = await listen(allowed);
    proxy = await startBrowserOriginPolicyProxy({ allows: url => { try { return new URL(url).origin === allowedOrigin; } catch { return false; } } });

    const forward = await follow(`${allowedOrigin}/export.csv`);
    expect(forward.hops).toEqual([302, 451]);
    expect(forward.body).not.toContain("MZ-denied-payload");
    const reverse = await follow(`${deniedOrigin}/bounce`);
    expect(reverse.hops).toEqual([451]);
    expect(deniedHits).toBe(0);
  });

  it("judges the final URL the browser reports, so a chain that ends off the allowed origins is refused", async () => {
    const f = fixture({ allowedOrigins: ["https://shop.test"] });
    const download = fakeDownload({ url: "https://evil.test/after-redirect.bin" });
    const result = await waitThenDownload(f, download, { timeoutMs: 2_000 });
    expect(result).toMatchObject({ outcome: "origin_denied", origin: "https://evil.test" });
    expect(download.cancel).toHaveBeenCalled();
  });
});

describe("lens-5533..5539: tests that can fail, origins, names and races", () => {
  it("takes a download that started before the wait (click, then browser_wait_for_download)", async () => {
    const f = fixture();
    f.queue.attach(f.page as unknown as Page);
    const download = fakeDownload({ finished: null });
    f.page.emit("download", download);
    await expect(f.wait({ timeoutMs: 1_000 })).resolves.toMatchObject({ outcome: "delivered" });
    expect(f.page.listenerCount("download")).toBe(1);
  });

  it("stops reading at the first chunk past the cap: 64 MiB on offer, far fewer chunks pulled", async () => {
    const f = fixture();
    const pulled = { count: 0 };
    const chunk = Buffer.alloc(MIB, 1);
    const download = fakeDownload({ finished: null, chunks: Array.from({ length: 64 }, () => chunk), pulled });
    const result = await waitThenDownload(f, download);
    expect(result).toMatchObject({ outcome: "too_large" });
    expect(result.bytes).toBe(CAP + MIB);
    // 26 chunks pass the cap; Readable.from may read ahead up to its 16-object high-water mark, never all 64.
    expect(pulled.count).toBeLessThanOrEqual(26 + 16);
    expect(f.accept).not.toHaveBeenCalled();
  });

  it("delivers exactly the cap and refuses one byte more, streamed", async () => {
    const exact = fixture();
    const chunk = Buffer.alloc(MIB, 2);
    await expect(waitThenDownload(exact, fakeDownload({ finished: null, chunks: Array.from({ length: 25 }, () => chunk) })))
      .resolves.toMatchObject({ outcome: "delivered", bytes: CAP });
    const over = fixture();
    await expect(waitThenDownload(over, fakeDownload({ finished: null, chunks: [...Array.from({ length: 25 }, () => chunk), Buffer.from([1])] })))
      .resolves.toMatchObject({ outcome: "too_large", bytes: CAP + 1 });
    expect(over.accept).not.toHaveBeenCalled();
  });

  it("does not refuse a declared Content-Length of exactly the cap at start", async () => {
    const f = fixture();
    const url = "https://shop.test/exact.bin";
    const result = await waitThenDownload(f, fakeDownload({ url, finished: null }), {}, () => {
      f.page.emit("response", fakeResponse(url, { "content-length": String(CAP), "content-disposition": "attachment" }));
    });
    expect(result).toMatchObject({ outcome: "delivered" });
  });

  it("borrows no length from a response that is only inline (filename mentions attachment)", async () => {
    const f = fixture();
    const url = "https://shop.test/attachment.pdf";
    const result = await waitThenDownload(f, fakeDownload({ url, finished: null }), {}, () => {
      f.page.emit("response", fakeResponse(url, { "content-length": String(CAP + 1), "content-disposition": "inline; filename=\"attachment.pdf\"" }, false));
    });
    expect(result).toMatchObject({ outcome: "delivered" });
  });

  it("checks the starting page on its own: the same data: download is delivered from an allowed page and refused from a denied one", async () => {
    const allowedPage = fixture({ allowedOrigins: ["https://shop.test"], pageUrl: "https://shop.test/start" });
    await expect(waitThenDownload(allowedPage, fakeDownload({ url: "data:text/plain,hello", name: "hello.txt", finished: null }), { timeoutMs: 2_000 }))
      .resolves.toMatchObject({ outcome: "delivered", origin: "data:", mimeType: "text/plain" });
    const deniedPage = fixture({ allowedOrigins: ["https://shop.test"], pageUrl: "https://evil.test/inside" });
    const download = fakeDownload({ url: "data:text/plain,hello", name: "hello.txt" });
    await expect(waitThenDownload(deniedPage, download, { timeoutMs: 2_000 })).resolves.toMatchObject({ outcome: "origin_denied" });
    expect(download.cancel).toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
    expect(deniedPage.accept).not.toHaveBeenCalled();
  });

  it("judges a blob: URL by its inner origin", async () => {
    const good = fixture({ allowedOrigins: ["https://shop.test"], pageUrl: "https://shop.test/start" });
    await expect(waitThenDownload(good, fakeDownload({ url: "blob:https://shop.test/3f0c", finished: null }), { timeoutMs: 2_000 }))
      .resolves.toMatchObject({ outcome: "delivered", origin: "https://shop.test" });
    const bad = fixture({ allowedOrigins: ["https://shop.test"], pageUrl: "https://shop.test/start" });
    await expect(waitThenDownload(bad, fakeDownload({ url: "blob:https://evil.test/3f0c" }), { timeoutMs: 2_000 }))
      .resolves.toMatchObject({ outcome: "origin_denied", origin: "https://evil.test" });
  });

  it("gives a data: URL with no type (data:;base64,...) the RFC 2397 default text/plain", async () => {
    const f = fixture();
    await expect(waitThenDownload(f, fakeDownload({ url: "data:;base64,aGk=", finished: null })))
      .resolves.toMatchObject({ outcome: "delivered", mimeType: "text/plain" });
  });

  it("reduces odd names to a safe base name", () => {
    expect(downloadBaseName("../../etc/passwd")).toBe("passwd");
    expect(downloadBaseName("..\\..\\evil.bat")).toBe("evil.bat");
    expect(downloadBaseName("/abs/path/report.pdf")).toBe("report.pdf");
    expect(downloadBaseName("C:\\x\\invoice.pdf")).toBe("invoice.pdf");
    for (const name of ["", ".", "..", "\u0000", "\u202e\u200b", "a/..", "/"]) expect(downloadBaseName(name)).toBe("download");
    expect(downloadBaseName("x".repeat(400) + ".csv")).toHaveLength(255);
    expect(downloadBaseName("x".repeat(400) + ".csv").endsWith(".csv")).toBe(true);
  });

  it("never splits a surrogate pair when it shortens a long name", () => {
    for (const prefix of ["", "a"]) {
      const name = downloadBaseName(prefix + "\u{1F600}".repeat(300) + ".txt");
      expect(name.isWellFormed()).toBe(true);
      expect(name.endsWith(".txt")).toBe(true);
      expect(Array.from(name).length).toBeLessThanOrEqual(255);
    }
  });

  it("a full queue cancels and deletes only the oldest download", async () => {
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }));
    const page = fakePage();
    queue.attach(page as unknown as Page);
    const stale = Array.from({ length: OMEGA_BROWSER_MAX_PENDING_DOWNLOADS }, () => fakeDownload());
    for (const download of stale) page.emit("download", download as unknown as Download);
    page.emit("download", fakeDownload() as unknown as Download);
    await vi.waitFor(() => expect(stale[0]!.delete).toHaveBeenCalled());
    expect(stale[0]!.cancel).toHaveBeenCalled();
    for (const download of stale.slice(1)) {
      expect(download.cancel).not.toHaveBeenCalled();
      expect(download.delete).not.toHaveBeenCalled();
    }
    queue.dispose();
  });

  it("rejects a timeoutMs above the maximum before waiting", async () => {
    const f = fixture();
    await expect(f.provider.waitForDownload({ timeoutMs: 120_001 })).rejects.toThrow(/timeoutMs/);
    await expect(f.provider.waitForDownload({ timeoutMs: -1 })).rejects.toThrow(/timeoutMs/);
    expect(f.accept).not.toHaveBeenCalled();
  });

  it("caps the stated limit in the tool description", () => {
    const f = fixture();
    expect(f.tool!.description).toContain(`${OMEGA_BROWSER_MAX_DOWNLOAD_BYTES / MIB} MiB`);
  });
});
