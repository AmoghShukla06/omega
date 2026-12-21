// Cloud-only direct bridge proof: real uvicorn and installed output, never a mocked launcher.
import { copyFileSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

type Options = {
  root: string; app: string; environment: Readonly<Record<string, string | undefined>>;
  dataDir: string; timeoutMs?: number; streamResponses?: boolean; maxResponseBytes?: number;
};
type Application = { fetch(request: Request): Promise<Response>; close(): Promise<void>; lastLine(): string };
type State = {
  exists: boolean; pid: number; released?: boolean; generated?: number; sent?: number;
  disconnected?: boolean; closed?: boolean; generator_closed?: boolean; eof?: boolean; failed?: boolean;
};
const MODULE = new URL("../dist/asgi.js", import.meta.url);
const FIXTURE = fileURLToPath(new URL("../fixtures/asgi/app.py", import.meta.url));
const applications: Application[] = [];
const roots: string[] = [];
const WAIT = 5_000;

async function within<T>(promise: Promise<T>, label: string, ms = WAIT): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`fixture deadline: ${label}`)), ms);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
afterEach(async () => {
  try {
    for (const application of applications.splice(0)) await within(application.close(), "child shutdown", 10_000);
  } finally {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

async function project() {
  expect(existsSync(fileURLToPath(MODULE)), "rebuild installed bridge output before running this proof").toBe(true);
  const module = await import(/* @vite-ignore */ MODULE.href) as { startAsgiApplication(options: Options): Promise<Application> };
  const venv = process.env.ASGI_TEST_VENV;
  expect(Boolean(venv), "NOT_RUN: ASGI_TEST_VENV must name the real prepared uvicorn/Starlette venv; never skip").toBe(true);
  if (!venv) throw new Error("NOT_RUN: missing ASGI_TEST_VENV");
  expect(existsSync(path.join(venv, "bin/python")), "prepared Python interpreter exists").toBe(true);
  const root = mkdtempSync(path.join(tmpdir(), "omega-asgi-stream-"));
  roots.push(root);
  copyFileSync(FIXTURE, path.join(root, "app.py"));
  symlinkSync(venv, path.join(root, ".venv"), "dir");
  return async (extra: Partial<Options> = { streamResponses: true }, inherited: Partial<Options> = {}) => {
    const options = Object.assign(Object.create(inherited) as object, {
      root, app: "app:app", environment: { PATH: process.env.PATH },
      dataDir: path.join(root, ".omega/bridge"), timeoutMs: 5_000
    }, extra) as Options;
    const application = await within(module.startAsgiApplication(options), "app startup", 8_000);
    applications.push(application);
    return application;
  };
}
function request(route: string, init?: RequestInit): Request {
  return new Request(`http://not-a-network-peer.invalid${route}`, init);
}
function fetchResponse(application: Application, route: string, init?: RequestInit) {
  return within(application.fetch(request(route, init)), `response ${route}`);
}
async function state(application: Application, id: string, release = false): Promise<State> {
  const response = await fetchResponse(application, `/stream-state?id=${id}${release ? "&release=1" : ""}`);
  expect(response.status).toBe(200);
  return await within(response.json(), "fixture state body") as State;
}
async function waitState(application: Application, id: string, predicate: (value: State) => boolean): Promise<State> {
  const end = Date.now() + WAIT;
  do {
    const value = await state(application, id);
    if (predicate(value)) return value;
    await pause(25);
  } while (Date.now() < end);
  throw new Error(`fixture deadline: state ${id}`);
}
async function bytesThrough(reader: ReadableStreamDefaultReader<Uint8Array>, size: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  while (length < size) {
    const part = await within(reader.read(), "body progress");
    expect(part.done, "gated producer must not report EOF").toBe(false);
    const chunk = Buffer.from(part.value!);
    chunks.push(chunk);
    length += chunk.length;
  }
  return Buffer.concat(chunks);
}
async function rest(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for (;;) {
    const part = await within(reader.read(), "body EOF");
    if (part.done) return Buffer.concat(chunks);
    chunks.push(Buffer.from(part.value));
  }
}
async function healthy(application: Application, pid: number) {
  const response = await fetchResponse(application, "/state");
  expect(await within(response.json(), "healthy sibling")).toEqual({ started: true });
  expect((await state(application, "pid-check")).pid).toBe(pid);
}

describe("opt-in ASGI streaming on real uvicorn", () => {
  it("A1 resolves headers and a complete SSE event while EOF is externally gated", async () => {
    const application = await (await project())();
    const response = await fetchResponse(application, "/sse?id=early");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-stream-id")).toBe("early");
    const reader = response.body!.getReader();
    expect(await bytesThrough(reader, 13)).toEqual(Buffer.from("data: first\n\n"));
    expect(await state(application, "early")).toMatchObject({ released: false, eof: false });
    await state(application, "early", true);
    expect(await rest(reader)).toEqual(Buffer.from("data: last\n\n"));
  }, 45_000);

  it("A2 forwards non-SSE binary early and preserves split UTF-8, arbitrary bytes and raw gzip", async () => {
    const application = await (await project())();
    const response = await fetchResponse(application, "/chunks?id=binary");
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    const reader = response.body!.getReader();
    const first = await bytesThrough(reader, 2);
    expect(first).toEqual(Buffer.from([0, 0xe2]));
    expect((await state(application, "binary")).released).toBe(false);
    await state(application, "binary", true);
    expect(Buffer.concat([first, await rest(reader)])).toEqual(Buffer.from([0, 0xe2, 0x82, 0xac, 255, 128, 0]));
    const gzip = await fetchResponse(application, "/gzip");
    expect(gzip.headers.get("content-encoding")).toBe("gzip");
    const bytes = Buffer.from(await within(gzip.arrayBuffer(), "compressed body"));
    expect(bytes).toEqual(Buffer.from(gzip.headers.get("x-compressed-hex")!, "hex"));
    expect(gunzipSync(bytes)).toEqual(Buffer.concat([Buffer.from("opaque gzip bytes"), Buffer.from([0, 255])]));
    expect(gzip.headers.get("content-length")).toBe(String(bytes.length));
  }, 45_000);

  it("A3 precise wrapper: zero eager pulls, no data listener and one next per requested chunk", async () => {
    const application = await (await project())();
    const original = IncomingMessage.prototype[Symbol.asyncIterator];
    let calls = 0;
    let incoming: IncomingMessage | undefined;
    // Observe the real iterator; the socket, bytes and launcher remain real.
    vi.spyOn(IncomingMessage.prototype, Symbol.asyncIterator).mockImplementation(function (this: IncomingMessage) {
      const iterator = original.call(this);
      if (this.headers["x-stream-id"] !== "pull") return iterator;
      incoming = this;
      const next = iterator.next.bind(iterator);
      iterator.next = () => { calls++; return next(); };
      return iterator;
    });
    const response = await fetchResponse(application, "/chunks?id=pull");
    await waitState(application, "pull", (value) => value.sent === 2);
    expect(calls, "highWaterMark zero does not pull before a reader asks").toBe(0);
    const reader = response.body!.getReader();
    expect(calls).toBe(0);
    expect(await bytesThrough(reader, 2)).toEqual(Buffer.from([0, 0xe2]));
    expect(incoming).toBeDefined();
    expect(incoming!.listenerCount("data")).toBe(0);
    expect(calls).toBe(1);
    await state(application, "pull");
    expect(calls, "do not prefetch after fulfilling a read").toBe(1);
    await within(reader.cancel(), "cancel precise wrapper");
    await waitState(application, "pull", (value) => value.disconnected === true && value.generator_closed === true);
  }, 45_000);

  it("A3 backpressures an unread fast producer within transport slack, then cancellation stops it", async () => {
    const application = await (await project())({ streamResponses: true, maxResponseBytes: 512 * 1024 * 1024 });
    const response = await fetchResponse(application, "/fast-stream?id=fast");
    let previous = -1;
    let stableSince = Date.now();
    const settled = await waitState(application, "fast", (value) => {
      expect(value.generated!).toBeLessThan(128 * 1024 * 1024);
      if (value.generated !== previous) { previous = value.generated!; stableSince = Date.now(); }
      return previous > 0 && Date.now() - stableSince >= 400;
    });
    expect(settled.disconnected).toBe(false);
    expect(settled.eof).toBe(false);
    await within(response.body!.cancel(), "cancel unread fast body");
    const stopped = await waitState(application, "fast", (value) => value.disconnected === true && value.generator_closed === true);
    await pause(100);
    expect((await state(application, "fast")).generated).toBe(stopped.generated);
    await healthy(application, settled.pid);
  }, 45_000);

  it("A4 rejects an already-aborted signal without reaching Python", async () => {
    const application = await (await project())();
    const controller = new AbortController();
    controller.abort(new Error("already stopped"));
    await expect(fetchResponse(application, "/delayed-start?id=pre-abort", { signal: controller.signal })).rejects.toThrow("already stopped");
    expect((await state(application, "pre-abort")).exists).toBe(false);
  }, 45_000);

  it("A4 rechecks abort after buffered request-body collection", async () => {
    const application = await (await project())();
    const controller = new AbortController();
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(value) { bodyController = value; } });
    const init: RequestInit & { duplex: "half" } = { method: "POST", body, duplex: "half", signal: controller.signal };
    const pending = fetchResponse(application, "/delayed-start?id=body-abort", init);
    const rejected = expect(pending).rejects.toThrow("stopped during upload");
    controller.abort(new Error("stopped during upload"));
    bodyController.close();
    await rejected;
    expect((await state(application, "body-abort")).exists).toBe(false);
  }, 45_000);

  it("A4 abort before headers disconnects only that request; a same-PID stream survives", async () => {
    const application = await (await project())();
    const sibling = await fetchResponse(application, "/sse?id=sibling");
    const siblingReader = sibling.body!.getReader();
    expect(await bytesThrough(siblingReader, 13)).toEqual(Buffer.from("data: first\n\n"));
    const controller = new AbortController();
    const pending = fetchResponse(application, "/delayed-start?id=waiting", { signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow("stop before headers");
    const started = await waitState(application, "waiting", (value) => value.exists);
    controller.abort(new Error("stop before headers"));
    await rejected;
    await waitState(application, "waiting", (value) => value.disconnected === true);
    await healthy(application, started.pid);
    expect((await state(application, "sibling")).disconnected).toBe(false);
    await state(application, "sibling", true);
    expect(await rest(siblingReader)).toEqual(Buffer.from("data: last\n\n"));
  }, 25_000);

  it("A4 body cancellation after headers and input abort during a pending read both disconnect", async () => {
    const application = await (await project())();
    const unused = await fetchResponse(application, "/sse?id=unused");
    const initial = await state(application, "unused");
    await within(unused.body!.cancel(), "cancel after headers without reading");
    await waitState(application, "unused", (value) => value.disconnected === true && value.generator_closed === true);
    const controller = new AbortController();
    const response = await fetchResponse(application, "/sse?id=mid", { signal: controller.signal });
    const reader = response.body!.getReader();
    expect(await bytesThrough(reader, 13)).toEqual(Buffer.from("data: first\n\n"));
    const failedRead = expect(within(reader.read(), "abort pending read")).rejects.toThrow("stop midstream");
    controller.abort(new Error("stop midstream"));
    await failedRead;
    await waitState(application, "mid", (value) => value.disconnected === true && value.generator_closed === true);
    await healthy(application, initial.pid);
  }, 25_000);

  it("A5 accepts N-1 and N total bytes independently and requires genuine EOF at exactly N", async () => {
    const application = await (await project())({ streamResponses: true, maxResponseBytes: 1024 });
    for (const size of [1023, 1024, 1024]) {
      const response = await fetchResponse(application, `/exact?id=exact-${size}&size=${size}`);
      expect(Buffer.from(await within(response.arrayBuffer(), "exact bytes"))).toEqual(Buffer.alloc(size, 128));
    }
    const response = await fetchResponse(application, "/exact?id=exact-gate&size=1024&gate=1");
    const reader = response.body!.getReader();
    expect(await bytesThrough(reader, 1024)).toEqual(Buffer.alloc(1024, 128));
    let ended = false;
    const pending = within(reader.read(), "exact-limit EOF").then((value) => { ended = true; return value; });
    expect(await state(application, "exact-gate")).toMatchObject({ released: false, eof: false });
    expect(ended, "reaching the byte limit is not EOF").toBe(false);
    await state(application, "exact-gate", true);
    expect((await pending).done).toBe(true);
  }, 25_000);

  it("A5 errors the resolved body on total overflow, oversized chunks and endless overflow", async () => {
    const application = await (await project())({ streamResponses: true, maxResponseBytes: 1024 });
    for (const [id, query] of [["small", "&size=1025&chunk=7"], ["large", "&size=1025&chunk=1025"], ["endless", ""]]) {
      const response = await fetchResponse(application, `/overflow?id=${id}${query}`);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const consume = async () => {
        let delivered = 0;
        for (;;) {
          const part = await reader.read();
          if (part.done) throw new Error("overflow incorrectly reached clean EOF");
          delivered += part.value.byteLength;
          expect(delivered, "reject the offending chunk before enqueueing it").toBeLessThanOrEqual(1024);
        }
      };
      await expect(within(consume(), "overflow body")).rejects.toMatchObject({
        message: "ASGI response exceeds byte limit", code: "ASGI_RESPONSE_BYTE_LIMIT"
      });
      const stopped = await waitState(application, id!, (value) => value.disconnected === true && value.generator_closed === true);
      expect(stopped.eof).toBe(false);
      await healthy(application, stopped.pid);
    }
  }, 45_000);

  it("A6 exposes the first event then fails body consumption after upstream raises", async () => {
    const application = await (await project())();
    const response = await fetchResponse(application, "/broken-stream?id=broken");
    const reader = response.body!.getReader();
    expect(await bytesThrough(reader, 13)).toEqual(Buffer.from("data: first\n\n"));
    await state(application, "broken", true);
    const stopped = await waitState(application, "broken", (value) => value.failed === true && value.closed === true);
    await expect(within(reader.read(), "broken stream must not end cleanly")).rejects.toThrow();
    await healthy(application, stopped.pid);
  }, 45_000);

  it("returns null bodies for opted-in HEAD/204/205/304 without draining an endless body", async () => {
    const application = await (await project())();
    const head = await fetchResponse(application, "/sse?id=head", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    await waitState(application, "head", (value) => value.disconnected === true);
    for (const status of [204, 205, 304]) {
      const response = await fetchResponse(application, `/empty/${status}`);
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    }
  }, 45_000);

  it.each(["omitted", "false", "inherited"])("control: %s streamResponses still waits for EOF and rejects overflow before Response", async (mode) => {
    const extra: Partial<Options> = { maxResponseBytes: 65536 };
    if (mode === "false") extra.streamResponses = false;
    const application = await (await project())(extra, mode === "inherited" ? { streamResponses: true } : {});
    let resolved = false;
    const pending = fetchResponse(application, `/sse?id=buffered-${mode}`).then((response) => { resolved = true; return response; });
    await waitState(application, `buffered-${mode}`, (value) => value.sent === 13);
    expect(resolved, "default path cannot resolve before EOF").toBe(false);
    await state(application, `buffered-${mode}`, true);
    const response = await pending;
    expect(await within(response.text(), "buffered SSE")).toBe("data: first\n\ndata: last\n\n");
    await expect(fetchResponse(application, `/overflow?id=buffered-limit-${mode}`)).rejects.toThrow(/^ASGI response exceeds byte limit$/);
    await waitState(application, `buffered-limit-${mode}`, (value) => value.disconnected === true);
  }, 25_000);

  it("ignores an inherited maxResponseBytes in streaming mode", async () => {
    const application = await (await project())({ streamResponses: true }, { maxResponseBytes: 1 });
    const response = await fetchResponse(application, "/exact?id=inherited-cap&size=1024");
    expect(Buffer.from(await within(response.arrayBuffer(), "inherited cap"))).toEqual(Buffer.alloc(1024, 128));
  }, 45_000);
});
