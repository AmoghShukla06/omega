// Cloud-only integration: real uvicorn + Starlette; no mocked launcher or HTTP transport.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

type Options = {
  root: string; app: string; rootPath?: string; environment: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number; output?: (text: string) => void; dataDir: string;
};
type Application = { fetch(request: Request): Promise<Response>; close(): Promise<void>; lastLine(): string };
type Start = (options: Options) => Promise<Application>;
type Inspection = {
  headers: Record<string, string>; environment: string[]; root_path: string; path: string;
  server: [string, number]; pid: number; isolated: number; bytecode_disabled: boolean;
};
const MODULE = new URL("../dist/asgi.js", import.meta.url);
const FIXTURE = fileURLToPath(new URL("../fixtures/asgi/app.py", import.meta.url));
const roots: string[] = [];
const applications: Application[] = [];
afterEach(async () => {
  for (const application of applications.splice(0)) await application.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function project(prerequisite = "ASGI_TEST_VENV") {
  // Each RED case fails here explicitly, not as a collection-time missing-import error.
  expect(existsSync(fileURLToPath(MODULE)), "installed ASGI launcher exists (tests-only RED assertion)").toBe(true);
  const module = await import(/* @vite-ignore */ MODULE.href) as { startAsgiApplication: Start };
  expect(typeof module.startAsgiApplication).toBe("function");
  const venv = process.env[prerequisite];
  expect(Boolean(venv), `cloud prerequisite ${prerequisite} must name the prepared venv; absence is NOT_RUN, never a skipped pass`).toBe(true);
  if (!venv) throw new Error(`NOT_RUN: missing ${prerequisite}`);
  expect(existsSync(path.join(venv, "bin/python")), `${prerequisite} contains its Python interpreter`).toBe(true);
  const root = mkdtempSync(path.join(tmpdir(), "omega-asgi-"));
  roots.push(root);
  copyFileSync(FIXTURE, path.join(root, "app.py"));
  symlinkSync(venv, path.join(root, ".venv"), "dir");
  const output: string[] = [];
  const launch = async (extra: Partial<Options> = {}) => {
    const application = await module.startAsgiApplication({
      root, app: "app:app", environment: { PATH: process.env.PATH },
      dataDir: path.join(root, ".omega/bridge"), timeoutMs: 5_000, output: (text) => output.push(text), ...extra
    });
    applications.push(application);
    return application;
  };
  return { root, launch, output, module };
}
function request(route: string, init?: RequestInit): Request {
  // The URL authority is deliberately unrelated: only its pathname and search go to loopback.
  return new Request(`http://not-a-network-peer.invalid${route}`, init);
}
async function inspect(application: Application): Promise<Inspection> {
  const response = await application.fetch(request("/inspect"));
  expect(response.status).toBe(200);
  return await response.json() as Inspection;
}
function raw(port: number, route: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; bytes: Buffer }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: route, headers, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode!, bytes: Buffer.concat(chunks) }));
    });
    req.setTimeout(2_000, () => req.destroy(new Error("fixture HTTP deadline")));
    req.on("error", reject);
    req.end();
  });
}
function expectGone(pid: number): void {
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  let code: string | undefined;
  try { process.kill(pid, 0); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
  expect(code, "launcher waits until the actual Python child is gone").toBe("ESRCH");
}

describe("installed ASGI application on real uvicorn", () => {
  it("preserves GET query, status, custom headers and body bytes", async () => {
    const { launch } = await project();
    const application = await launch();
    const response = await application.fetch(request("/query?q=a%2Fb&repeat=1&repeat=2", {
      headers: { "x-client": "kept", host: "not-forwarded.invalid", connection: "keep-alive", "content-length": "999", "transfer-encoding": "chunked" }
    }));
    expect(response.status).toBe(207);
    expect(response.headers.get("x-fixture")).toBe("query");
    expect(response.headers.get("x-client")).toBe("kept");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.concat([
      Buffer.from([0, 128, 255]), Buffer.from("query:q=a%2Fb&repeat=1&repeat=2")
    ]));
    expect(typeof application.lastLine()).toBe("string");
  }, 45_000);

  it("round trips a binary POST without changing method or bytes", async () => {
    const { launch } = await project();
    const application = await launch();
    const body = new Uint8Array([0, 255, 128, 13, 10, 1, 2, 0]);
    const response = await application.fetch(request("/echo?ignored=yes", {
      method: "POST", body, headers: { "content-type": "application/octet-stream", "content-length": "999" }
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-method")).toBe("POST");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
  }, 45_000);

  it("runs lifespan startup before readiness and uses isolated Python without bytecode", async () => {
    const { root, launch } = await project();
    const application = await launch();
    expect(await (await application.fetch(request("/state"))).json()).toEqual({ started: true });
    const seen = await inspect(application);
    expect(seen.isolated).toBe(1);
    expect(seen.bytecode_disabled).toBe(true);
    expect(existsSync(path.join(root, "__pycache__"))).toBe(false);
    const health = await application.fetch(request("/__omega_asgi/health"));
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");
  }, 45_000);

  it("returns the app's 302 and Location without following it", async () => {
    const { launch } = await project();
    const response = await (await launch()).fetch(request("/redirect"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/query?followed=yes");
    expect(await response.text()).toBe("");
  }, 45_000);

  it("keeps gzip encoding and the exact compressed bytes", async () => {
    const { launch } = await project();
    const response = await (await launch()).fetch(request("/gzip"));
    expect(response.headers.get("content-encoding")).toBe("gzip");
    const body = Buffer.from(await response.arrayBuffer());
    expect(body).toEqual(Buffer.from(response.headers.get("x-compressed-hex")!, "hex"));
    expect(gunzipSync(body)).toEqual(Buffer.concat([Buffer.from("opaque gzip bytes"), Buffer.from([0, 255])]));
    expect(response.headers.get("content-length")).toBe(String(body.length));
  }, 45_000);

  it("strips the capability before the app and refuses direct requests including health", async () => {
    const { launch } = await project();
    const application = await launch();
    const response = await application.fetch(request("/inspect", {
      headers: { "x-omega-asgi-token": "caller-cannot-select-the-capability", host: "not-forwarded.invalid" }
    }));
    expect(response.status).toBe(200);
    const seen = await response.json() as Inspection;
    expect(seen.headers).not.toHaveProperty("x-omega-asgi-token");
    expect(seen.server[0]).toBe("127.0.0.1");
    expect(seen.headers.host).toBe(`127.0.0.1:${seen.server[1]}`);
    for (const route of ["/inspect", "/__omega_asgi/health"]) {
      expect(await raw(seen.server[1], route)).toEqual({ status: 403, bytes: Buffer.alloc(0) });
      expect(await raw(seen.server[1], route, { "x-omega-asgi-token": "wrong" })).toEqual({ status: 403, bytes: Buffer.alloc(0) });
    }
  }, 45_000);

  it("removes platform credentials and all bridge controls before importing the app", async () => {
    const { launch } = await project();
    const application = await launch({ environment: {
      PATH: process.env.PATH, FI_API_KEY: "synthetic-api", FI_SECRET_KEY: "synthetic-secret",
      FI_BASE_URL: "http://127.0.0.1:1", OMEGA_SERVE_TOKEN: "synthetic-platform", OMEGA_BRIDGE_TOKEN: "synthetic-control",
      PYTHONPATH: "/not-passed", UNLISTED: "not-passed"
    } });
    const seen = await inspect(application);
    expect(seen.environment.filter((name) => /^(FI_|OMEGA_|PYTHON)/i.test(name))).toEqual([]);
    expect(seen.environment).not.toContain("UNLISTED");
    expect(seen.environment.some((name) => name.startsWith("OTEL_"))).toBe(false);
  }, 45_000);

  it("exposes root_path and still reaches the private health route", async () => {
    const { launch } = await project();
    const seen = await inspect(await launch({ rootPath: "/mounted" }));
    expect(seen.root_path).toBe("/mounted");
    expect(seen.path).toBe("/mounted/inspect");
  }, 45_000);

  it("ignores inherited timeout and root path options", async () => {
    const { root, module } = await project();
    const options = Object.assign(Object.create({ timeoutMs: 1, rootPath: "/inherited" }) as object, {
      root, app: "app:app", environment: { PATH: process.env.PATH }, dataDir: path.join(root, ".omega/bridge")
    }) as Options;
    const application = await module.startAsgiApplication(options);
    applications.push(application);
    const seen = await inspect(application);
    expect(seen.root_path).toBe("");
    expect(seen.path).toBe("/inspect");
  }, 45_000);

  it("rejects lifespan startup failure and leaves no Python child", async () => {
    const { root, launch, output } = await project();
    await expect(launch({ app: "app:broken" })).rejects.toThrow("ASGI application did not become ready");
    expect(output.join("")).toContain("fixture lifespan startup failed");
    expectGone(Number(readFileSync(path.join(root, "fixture-pid"), "utf8")));
  }, 45_000);

  it("names the missing uvicorn prerequisite rather than silently falling back", async () => {
    const { root, launch } = await project("ASGI_NOUVICORN_VENV");
    await expect(launch()).rejects.toThrow("uvicorn is not installed; add uvicorn to your project's requirements");
    expect(existsSync(path.join(root, "fixture-pid"))).toBe(false);
  }, 45_000);

  it("closes idempotently, completes lifespan shutdown and stops accepting connections", async () => {
    const { root, launch } = await project();
    const application = await launch();
    const seen = await inspect(application);
    await Promise.all([application.close(), application.close()]);
    await application.close();
    expectGone(seen.pid);
    expect(readFileSync(path.join(root, "fixture-stopped"), "utf8")).toBe("stopped");
    await expect(raw(seen.server[1], "/inspect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  }, 45_000);

  it("bounds a stalled lifespan startup and waits for termination", async () => {
    const { root, launch } = await project();
    await expect(launch({ app: "app:slow", timeoutMs: 2_000 })).rejects.toThrow("ASGI application did not become ready");
    expectGone(Number(readFileSync(path.join(root, "fixture-pid"), "utf8")));
  }, 45_000);

  it("rejects malformed app references before importing project code", async () => {
    const { root, launch } = await project();
    for (const app of ["app", "app:app()", "../app:app", "app:app\n"]) {
      await expect(launch({ app })).rejects.toThrow("Invalid ASGI app reference");
    }
    expect(existsSync(path.join(root, "fixture-pid"))).toBe(false);
  }, 45_000);

  it("returns valid bodyless Responses for HEAD, 204, 205 and 304", async () => {
    const { launch } = await project();
    const application = await launch();
    const head = await application.fetch(request("/query", { method: "HEAD" }));
    expect(head.status).toBe(207);
    expect(head.body).toBeNull();
    for (const status of [204, 205, 304]) {
      const response = await application.fetch(request(`/empty/${status}`));
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    }
  }, 45_000);
});

// Additive response-bound proof; the installed launcher remains the system under test.
import { appendFileSync } from "node:fs";

describe("ASGI upstream response byte limit", () => {
  it("rejects before an endless upstream ends, disconnects it and keeps the child usable", async () => {
    const { root, launch } = await project();
    appendFileSync(path.join(root, "app.py"), `
from starlette.responses import StreamingResponse
async def overflowing_chunks():
    try:
        while True:
            yield b"x" * 65536
            await asyncio.sleep(0.01)
    finally:
        Path("overflow-disconnected").write_text("closed")
async def overflow(request):
    return StreamingResponse(overflowing_chunks())
app.routes.append(Route("/overflow", overflow))
`);
    // Structural extension keeps RED compilable against the prior public Options shape.
    const options: Partial<Options> & { maxResponseBytes: number } = { maxResponseBytes: 65536 };
    const application = await launch(options);
    // An exact bound is accepted and the count is per response, not per application.
    for (const size of [65535, 65536, 65536]) {
      const body = new Uint8Array(size).fill(128);
      const response = await application.fetch(request("/echo", { method: "POST", body }));
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    try {
      await expect(Promise.race([
        application.fetch(request("/overflow")),
        new Promise<Response>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("fixture response deadline")), 3_000);
        })
      ])).rejects.toThrow(/^ASGI response exceeds byte limit$/);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally { if (timer !== undefined) clearTimeout(timer); }
    await expect.poll(() => existsSync(path.join(root, "overflow-disconnected")), { timeout: 2_000 }).toBe(true);
    expect(await (await application.fetch(request("/state"))).json()).toEqual({ started: true });
  }, 45_000);

  it("ignores an inherited maxResponseBytes option", async () => {
    const { root, module } = await project();
    const options = Object.assign(Object.create({ maxResponseBytes: 1 }) as object, {
      root, app: "app:app", environment: { PATH: process.env.PATH }, dataDir: path.join(root, ".omega/bridge")
    }) as Options;
    const application = await module.startAsgiApplication(options);
    applications.push(application);
    expect((await inspect(application)).root_path).toBe("");
  }, 45_000);
});

describe("bounded buffered ASGI proxy", () => {
  const raced = (promise: Promise<Response>, ms = 4_000) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([promise, new Promise<Response>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("fixture response deadline")), ms); })])
      .finally(() => { if (timer !== undefined) clearTimeout(timer); });
  };
  const state = async (application: Application, id: string) => (await application.fetch(request(`/stream-state?id=${id}`))).json() as Promise<Record<string, unknown>>;

  it("BSEND-ASGI-DEFAULT-CAP: with no maxResponseBytes the buffered proxy still stops an endless response at the default cap", async () => {
    const { launch } = await project();
    const application = await launch();
    const failure = await raced(application.fetch(request("/overflow?id=cap"))).then(() => undefined, (error: unknown) => error as Error & { code?: unknown });
    expect(failure?.message).toBe("ASGI response exceeds byte limit");
    expect(failure?.code).toBe("ASGI_RESPONSE_BYTE_LIMIT");
    await expect.poll(async () => (await state(application, "cap")).generator_closed, { timeout: 3_000 }).toBe(true);
  }, 45_000);

  it("BSEND-ASGI-ABORT: aborting the incoming Request aborts the upstream request", async () => {
    const { launch } = await project();
    const application = await launch();
    const controller = new AbortController();
    const pending = raced(application.fetch(request("/chunks?id=abort", { signal: controller.signal })));
    await expect.poll(async () => (await state(application, "abort")).sent, { timeout: 3_000 }).toBeGreaterThan(0);
    controller.abort(new Error("caller went away"));
    await expect(pending).rejects.toThrow("caller went away");
    await expect.poll(async () => (await state(application, "abort")).generator_closed, { timeout: 3_000 }).toBe(true);
  }, 45_000);

  it("BSEND-ASGI-IDLE: a response that stops sending fails after the idle limit, naming it, and closes the upstream", async () => {
    const { launch } = await project();
    const options: Partial<Options> & { responseIdleMs: number } = { responseIdleMs: 300 };
    const application = await launch(options);
    const failure = await raced(application.fetch(request("/chunks?id=idle"))).then(() => undefined, (error: unknown) => error as Error & { code?: unknown });
    expect(failure?.message).toMatch(/sent nothing for 0\.3 s/);
    expect(failure?.code).toBe("ASGI_RESPONSE_IDLE_TIMEOUT");
    await expect.poll(async () => (await state(application, "idle")).generator_closed, { timeout: 3_000 }).toBe(true);
  }, 45_000);
});

describe("buffered ASGI proxy timers", () => {
  // Every timer the proxy arms (its idle timer) is tracked by where it was armed: each must be cleared or must fire by
  // the time its fetch settles. Timers armed elsewhere (Node's own, the launcher's) are not counted. The R3 leak left
  // the idle timer armed after a synchronous refusal.
  afterEach(() => { vi.restoreAllMocks(); });

  it("BSEND-ASGI-NO-TIMER-LEFT: success, synchronous refusal, abort, idle and byte cap each settle with no proxy timer left", async () => {
    const { launch } = await project();
    const options: Partial<Options> & { responseIdleMs: number; maxResponseBytes: number } = { responseIdleMs: 300, maxResponseBytes: 65536 };
    const application = await launch(options);
    const live = new Set<unknown>();
    let armed = 0;
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const mine = /[/\\]asgi\.(?:js|ts)/.test(new Error().stack ?? "");
      const id: unknown = realSet(() => { live.delete(id); callback(...args); }, ms);
      if (mine) { live.add(id); armed += 1; }
      return id;
    }) as unknown as typeof setTimeout);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation(((id?: unknown) => { live.delete(id); realClear(id as never); }) as typeof clearTimeout);
    const settled = async (label: string, promise: Promise<Response>) => {
      const outcome = await promise.then((response) => response.status, (error: unknown) => (error as Error & { code?: unknown }).code ?? (error as Error).message);
      expect(live.size, `${label}: no proxy timer left after it settled (${String(outcome)})`).toBe(0);
      return outcome;
    };
    expect(await settled("success", application.fetch(request("/echo", { method: "POST", body: "ok" })))).toBe(200);
    // node:http refuses this header byte synchronously, inside the proxy's own request construction.
    expect(await settled("synchronous refusal", application.fetch(request("/echo", { headers: { "x-fixture": "a\u0001b" } })))).toBe("ERR_INVALID_CHAR");
    const controller = new AbortController();
    const aborted = application.fetch(request("/chunks?id=timers-abort", { signal: controller.signal }));
    controller.abort(new Error("caller went away"));
    expect(await settled("abort", aborted)).toBe("caller went away");
    expect(await settled("idle", application.fetch(request("/chunks?id=timers-idle")))).toBe("ASGI_RESPONSE_IDLE_TIMEOUT");
    expect(await settled("byte cap", application.fetch(request("/overflow?id=timers-cap")))).toBe("ASGI_RESPONSE_BYTE_LIMIT");
    // Not vacuous: the proxy armed its idle timer on every path (five fetches at least).
    expect(armed, "the spy saw the proxy arm its idle timer").toBeGreaterThanOrEqual(5);
  }, 45_000);
});
