import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sourcesOf } from "./help-option-sources.js";
import { traceCommand, traceExportText } from "./trace-command.js";
import { traceEventsFromStudioSpans } from "./trace-remote.js";

// Loopback fixtures for `omega trace ship`: a fake Studio server (GET /studio/v1/runs, newest first, and
// GET /studio/v1/runs/{id}/trace) and a fake OTLP collector. The clock is faked (Date only) and retry waits go
// to a recorded sleep, so no test waits on a real timer. Every credential below is a visibly fake literal.
const NOW = "2026-03-10T12:00:00.000Z";
const BEARER = "fixture-ship-bearer-0123456789";
const COLLECTOR_KEY = "SYNTHETICcollectorKey0000TEST";
const MIB = 1024 * 1024;
const dirs: string[] = [], servers: Server[] = [];

interface Run { id: string; createdAt: string; status: string; names: string[]; traceId?: string }
const spansOf = (run: Run) => run.names.map((name, index) => ({ id: `${run.id}-span-${index}`, kind: index === 0 ? "run" : "step", name, nodeId: null,
  parentId: index === 0 ? null : `${run.id}-span-0`, startedAt: run.createdAt, endedAt: run.createdAt, status: "succeeded", detail: null }));
/** Studio serves "" as the trace id of a run that has not started. */
const traceIdOf = (run: Run) => run.traceId ?? (run.status === "queued" ? "" : `trace-${run.id}`);
const make = (n: number, createdAt: string, status = "succeeded", names = ["root", "child"]): Run => ({ id: `run-ship-${n}`, createdAt, status, names });
const IN_WINDOW: Run[] = [
  make(1, "2026-03-10T11:50:00.000Z"), make(2, "2026-03-10T11:40:00.000Z", "failed"), make(3, "2026-03-10T11:30:00.000Z"),
  make(4, "2026-03-10T11:20:00.000Z"), make(5, "2026-03-10T11:10:00.000Z")
];
const OLD = make(6, "2026-03-10T08:00:00.000Z");

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(typeof body === "string" ? body : JSON.stringify(body));
}
interface Studio { url: string; seen: string[]; close(): Promise<void> }
async function listen(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
interface StudioHooks {
  /** Called after a run list page at this offset is served. */
  afterList?: (offset: number) => void;
  /** An HTTP status to answer a run's trace read with instead of its spans. */
  traceStatus?: (id: string) => number | undefined;
}
async function studio(runs: Run[], hooks: StudioHooks = {}): Promise<Studio> {
  const seen: string[] = [];
  const { server, url } = await listen((req, res) => {
    const target = new URL(req.url ?? "/", "http://fixture.invalid");
    seen.push(`${target.pathname}${target.search}`);
    if (target.pathname === "/studio/v1/runs") {
      const limit = Number(target.searchParams.get("limit") ?? 1000), offset = Number(target.searchParams.get("offset") ?? 0);
      const status = target.searchParams.get("status");
      const matching = runs.filter((r) => status === null || r.status === status);
      const page = matching.slice(offset, offset + limit), next = offset + page.length;
      reply(res, 200, { runs: page.map((r) => ({ id: r.id, workflowId: "workflow-main", traceId: traceIdOf(r), status: r.status, createdAt: r.createdAt,
        updatedAt: r.createdAt, entryId: null })), total: matching.length, nextOffset: next < matching.length ? next : null });
      hooks.afterList?.(offset);
      return;
    }
    const hit = /^\/studio\/v1\/runs\/([^/]+)\/trace$/.exec(target.pathname);
    const run = hit === null ? undefined : runs.find((r) => r.id === hit[1]);
    if (run === undefined) return reply(res, 404, { error: { code: "not_found" } });
    const refused = hooks.traceStatus?.(run.id);
    if (refused !== undefined) return reply(res, refused, { error: { code: "fixture_refusal" } });
    const spans = traceIdOf(run) === "" ? [] : spansOf(run);
    reply(res, 200, { runId: run.id, traceId: traceIdOf(run), events: spans.length, spans });
  });
  return { url, seen, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}
interface Hit { path: string; headers: IncomingMessage["headers"]; body: string; method: string }
type Behaviour = (index: number, hit: Hit) => { status: number; body?: unknown; headers?: Record<string, string> };
async function collector(behaviour: Behaviour = () => ({ status: 200, body: {} })) {
  const hits: Hit[] = [];
  const { url } = await listen((req, res, body) => {
    const hit = { path: req.url ?? "", headers: { ...req.headers }, body, method: req.method ?? "" };
    hits.push(hit);
    const answer = behaviour(hits.length - 1, hit);
    reply(res, answer.status, answer.body ?? {}, answer.headers);
  });
  return { url, hits };
}

interface Setup { studioUrl: string; tokenFile: string; headerFile: string; dir: string }
async function setup(studioUrl: string): Promise<Setup> {
  const root = fileURLToPath(new URL("../../../.omega/trace-ship/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  vi.stubEnv("OMEGA_TRACES_SERVER", undefined); vi.stubEnv("OMEGA_TRACES_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, BEARER, { mode: 0o600 });
  const headerFile = join(dir, "headers"); await writeFile(headerFile, `x-honeycomb-team: ${COLLECTOR_KEY}\n`, { mode: 0o600 }); await chmod(headerFile, 0o600);
  return { studioUrl, tokenFile, headerFile, dir };
}
interface Outcome { code: number; out: string; err: string; sleeps: number[] }
async function ship(s: Setup, endpoint: string, ...args: string[]): Promise<Outcome> {
  const out: string[] = [], err: string[] = [], sleeps: number[] = [];
  const io = Object.assign({ stdout: { write: (c: string) => out.push(c) }, stderr: { write: (c: string) => err.push(c) } }, { sleep: (ms: number) => { sleeps.push(ms); return Promise.resolve(); } });
  const code = await traceCommand(["ship", "--otlp-endpoint", endpoint, "--server", s.studioUrl, "--token-file", s.tokenFile, ...args], io);
  return { code, out: out.join(""), err: err.join(""), sleeps };
}
const lines = (text: string) => text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
/** What `traceExportText(…, "otlp")` gives for a run, as a request's resourceSpans. */
function expected(run: Run): unknown[] {
  const events = traceEventsFromStudioSpans(run.id, `trace-${run.id}`, spansOf(run));
  return (JSON.parse(traceExportText(events, "otlp")) as { resourceSpans: unknown[] }).resourceSpans;
}
const bodyOf = (hit: Hit) => JSON.parse(hit.body) as { resourceSpans: unknown[] };

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("omega trace ship", () => {
  it("ships a window of 5 runs in batch 2 as 3 requests holding exactly those runs' converted spans, in whatever order they arrive", async () => {
    const s = await setup((await studio([...IN_WINDOW, OLD])).url), c = await collector();
    const r = await ship(s, c.url, "--batch", "2");
    expect(r.err).toBe(""); expect(r.code).toBe(0);
    // Two batches are sent at once (--concurrency 2), so requests arrive in either order: compare them as a set of batches.
    const batches = [IN_WINDOW.slice(0, 2), IN_WINDOW.slice(2, 4), IN_WINDOW.slice(4)].map((runs) => JSON.stringify(runs.flatMap(expected)));
    expect(c.hits.map((h) => JSON.stringify(bodyOf(h).resourceSpans)).sort()).toEqual([...batches].sort());
    expect(c.hits.every((h) => h.method === "POST" && h.headers["content-type"] === "application/json")).toBe(true);
    // One text line per batch, in batch order, then the summary.
    expect(r.out.split("\n").filter((line) => line.startsWith("batch "))).toEqual([
      "batch 1: 2 runs, 4 spans, HTTP 200", "batch 2: 2 runs, 4 spans, HTTP 200", "batch 3: 1 run, 2 spans, HTTP 200"]);
    expect(r.out.split("\n")).toContain(`Shipped 5 of 5 runs (10 of 10 spans) to ${c.url}.`);
  });

  it("defaults the path to /v1/traces and keeps a path the endpoint names", async () => {
    const s = await setup((await studio(IN_WINDOW)).url), c = await collector();
    await ship(s, c.url);
    await ship(s, `${c.url}/custom/ingest`);
    expect(c.hits.map((h) => h.path)).toEqual(["/v1/traces", "/custom/ingest"]);
  });

  it("sends the header-file values and never prints or stores them", async () => {
    const s = await setup((await studio(IN_WINDOW)).url), c = await collector();
    const r = await ship(s, c.url, "--header-file", s.headerFile);
    expect(r.code).toBe(0);
    expect(c.hits[0]!.headers["x-honeycomb-team"]).toBe(COLLECTOR_KEY);
    expect(r.out + r.err).not.toContain(COLLECTOR_KEY);
    const bad = await ship(s, c.url, "--header-file", s.headerFile, "--batch", "99");
    expect(bad.out + bad.err).not.toContain(COLLECTOR_KEY);
    for (const name of await readdir(s.dir)) {
      if (name === "headers") continue;
      expect(await readFile(join(s.dir, name), "utf8").catch(() => "")).not.toContain(COLLECTOR_KEY);
    }
  });

  it("never prints a header value, long or short, that the collector echoes in an error answer or in partialSuccess.errorMessage", async () => {
    const s = await setup((await studio(IN_WINDOW)).url);
    await writeFile(s.headerFile, `x-honeycomb-team: ${COLLECTOR_KEY}\nx-scope: k7Qz9a\n`, { mode: 0o600 });
    const echo = (hit: Hit) => `key ${String(hit.headers["x-honeycomb-team"])} scope ${String(hit.headers["x-scope"])} lacks write access`;
    const refusing = await collector((_i, hit) => ({ status: 400, body: { message: echo(hit) } }));
    const partial = await collector((_i, hit) => ({ status: 200, body: { partialSuccess: { rejectedSpans: 1, errorMessage: echo(hit) } } }));
    for (const [c, mode] of [[refusing, "--json"], [partial, "--json"], [partial, "--batch"]] as const) {
      const r = await ship(s, c.url, "--header-file", s.headerFile, ...(mode === "--batch" ? ["--batch", "5"] : [mode]));
      expect(r.code, mode).toBe(1);
      expect(r.out + r.err, mode).not.toContain(COLLECTOR_KEY);
      expect(r.out + r.err, mode).not.toContain("k7Qz9a");
    }
    expect(partial.hits[0]!.headers["x-scope"]).toBe("k7Qz9a");
  });

  it("withholds the collector's message when a header value is shorter than 8 characters, and prints it otherwise", async () => {
    const c = await collector(() => ({ status: 200, body: { partialSuccess: { rejectedSpans: 2, errorMessage: "spans too old" } } }));
    const s = await setup((await studio(IN_WINDOW)).url);
    const long = await ship(s, c.url, "--header-file", s.headerFile, "--batch", "5", "--json");
    expect(lines(long.out)[0]).toMatchObject({ rejectedSpans: 2, note: "spans too old" });
    await writeFile(s.headerFile, `x-honeycomb-team: ${COLLECTOR_KEY}\nx-scope: k7Qz9a\n`, { mode: 0o600 });
    const short = await ship(s, c.url, "--header-file", s.headerFile, "--batch", "5", "--json");
    expect(short.code).toBe(1);
    expect(lines(short.out)[0]).toMatchObject({ rejectedSpans: 2, note: "(collector message withheld)" });
    const text = await ship(s, c.url, "--header-file", s.headerFile, "--batch", "5");
    expect(text.out).toContain("2 spans rejected ((collector message withheld))");
    expect(text.out).not.toContain("spans too old");
  });

  it("refuses a 0644 header file with exit 2 before any request", async () => {
    const st = await studio(IN_WINDOW), c = await collector(), s = await setup(st.url);
    await chmod(s.headerFile, 0o644);
    const r = await ship(s, c.url, "--header-file", s.headerFile);
    expect(r.code).toBe(2); expect(r.err).toContain(`chmod 600 ${s.headerFile}`);
    expect(c.hits).toHaveLength(0); expect(st.seen).toHaveLength(0);
  });

  it("accepts a header file with Windows mode metadata", async () => {
    const st = await studio(IN_WINDOW), c = await collector(), s = await setup(st.url);
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    await chmod(s.headerFile, 0o644);
    try {
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
      const r = await ship(s, c.url, "--header-file", s.headerFile);
      expect(r.code).toBe(0);
      expect(c.hits).toHaveLength(1);
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
  });

  it("refuses Host, Content-Length, Content-Type, connection-specific and Content-Encoding headers, invalid names, and text fetch cannot send, with exit 2 before any request", async () => {
    const st = await studio(IN_WINDOW), c = await collector(), s = await setup(st.url);
    const refused = ["Host: collector.example", "content-length: 5", "Content-Type: text/plain", "bad name: value", "Connection: close", "Keep-Alive: timeout=5",
      "Proxy-Connection: close", "Transfer-Encoding: chunked", "Upgrade: h2c", "TE: trailers", "Trailer: x-check", "Expect: 100-continue",
      "Content-Encoding: gzip", "x-note: snow☃flake", "x-note: tab\u0009inside", "x-note: del\u007finside"];
    for (const line of refused) {
      await writeFile(s.headerFile, `${line}\n`, { mode: 0o600 });
      const r = await ship(s, c.url, "--header-file", s.headerFile);
      expect(r.code, line).toBe(2); expect(r.err, line).not.toContain("value"); expect(r.err, line).not.toContain("flake");
    }
    expect(c.hits).toHaveLength(0); expect(st.seen).toHaveLength(0);
    // Latin-1 text (obs-text) is sendable: it is accepted.
    await writeFile(s.headerFile, "x-note: café\n", { mode: 0o600 });
    expect((await ship(s, c.url, "--header-file", s.headerFile, "--dry-run")).code).toBe(0);
  });

  it("gives exit 2 for a non-https endpoint that is not loopback", async () => {
    const st = await studio(IN_WINDOW), s = await setup(st.url);
    for (const endpoint of ["http://collector.example.com", "http://10.0.0.5:4318", "ftp://127.0.0.1", "https://user:pw@collector.example.com", "not a url"]) {
      const r = await ship(s, endpoint);
      expect(r.code, endpoint).toBe(2);
    }
    expect(st.seen).toHaveLength(0);
  });

  it("does not follow a redirect and names the status", async () => {
    const target = await collector();
    const c = await collector(() => ({ status: 302, headers: { location: `${target.url}/v1/traces` } }));
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, c.url);
    expect(r.code).toBe(1); expect(r.out + r.err).toMatch(/302/);
    expect(target.hits).toHaveLength(0);
  });

  it("retries a 429 after the Retry-After seconds and then succeeds", async () => {
    const c = await collector((i) => i === 0 ? { status: 429, headers: { "retry-after": "2" } } : { status: 200 });
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, c.url, "--batch", "5");
    expect(r.code).toBe(0); expect(c.hits).toHaveLength(2); expect(r.sleeps).toEqual([2000]);
  });

  it("retries only 429, 502, 503, 504 and network errors: backs off 1, 2 s, honours and caps Retry-After, fails after 3 tries with exit 1, and never retries a 500 or 501", async () => {
    const s = await setup((await studio(IN_WINDOW)).url);
    for (const status of [502, 503, 504]) {
      const c = await collector(() => ({ status }));
      const r = await ship(s, c.url, "--batch", "5");
      expect(r.code, String(status)).toBe(1); expect(c.hits, String(status)).toHaveLength(3); expect(r.sleeps, String(status)).toEqual([1000, 2000]);
    }
    for (const status of [500, 501]) {
      const c = await collector(() => ({ status }));
      const r = await ship(s, c.url, "--batch", "5");
      expect(r.code, String(status)).toBe(1); expect(c.hits, String(status)).toHaveLength(1); expect(r.sleeps, String(status)).toEqual([]);
      expect(r.out, String(status)).toContain(`HTTP ${status}`);
    }
    const capped = await collector((i) => i === 0 ? { status: 503, headers: { "retry-after": "9999" } } : { status: 200 });
    const again = await ship(s, capped.url, "--batch", "5");
    expect(again.code).toBe(0); expect(again.sleeps).toEqual([30000]);
    const dated = await collector((i) => i === 0 ? { status: 429, headers: { "retry-after": new Date(Date.parse(NOW) + 5000).toUTCString() } } : { status: 200 });
    const later = await ship(s, dated.url, "--batch", "5");
    expect(later.code).toBe(0); expect(later.sleeps).toEqual([5000]);
    // A network error (the connection is dropped before any answer) is retried, then fails the batch.
    const { url: dropping } = await listen((req) => { req.socket.destroy(); });
    const dropped = await ship(s, dropping, "--batch", "5");
    expect(dropped.code).toBe(1); expect(dropped.sleeps).toEqual([1000, 2000]);
    expect(dropped.out).toContain(`batch 1: 5 runs, 10 spans: failed after 3 tries: ${dropping}/v1/traces closed the connection before answering\n`);
  });

  it("does not retry a 400", async () => {
    const c = await collector(() => ({ status: 400 }));
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, c.url, "--batch", "5");
    expect(r.code).toBe(1); expect(c.hits).toHaveLength(1); expect(r.sleeps).toEqual([]); expect(r.out + r.err).toMatch(/400/);
  });

  it("reports partialSuccess.rejectedSpans and exits 1", async () => {
    const c = await collector(() => ({ status: 200, body: { partialSuccess: { rejectedSpans: "3", errorMessage: "too old" } } }));
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, c.url, "--batch", "5", "--json");
    expect(r.code).toBe(1);
    const rows = lines(r.out), summary = rows[rows.length - 1]!;
    expect(JSON.stringify(summary)).toMatch(/"rejected":3/);
    // The per-batch row: its counts, HTTP status, tries, rejected spans and the collector's note.
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ batch: 1, runs: 5, spans: 10, bytes: Buffer.byteLength(c.hits[0]!.body), httpStatus: 200, attempts: 1, rejectedSpans: 3, note: "too old" });
    expect(summary.summary).toMatchObject({ scanned: 5, shipped: 5, spansSent: 10, rejected: 3, failedBatches: 0, skipped: [], truncated: false, dryRun: false });
  });

  it("treats an empty 2xx answer, or one without partialSuccess, as full success", async () => {
    const s = await setup((await studio(IN_WINDOW)).url);
    for (const body of ["", { other: true }, { partialSuccess: null }, { partialSuccess: { rejectedSpans: 0 } }]) {
      const c = await collector(() => ({ status: 200, body }));
      const r = await ship(s, c.url, "--batch", "5", "--json");
      expect(r.code, JSON.stringify(body)).toBe(0);
      expect(lines(r.out).at(-1)!.summary, JSON.stringify(body)).toMatchObject({ shipped: 5, rejected: 0, failedBatches: 0 });
    }
  });

  it("reads the run list across pages, stops at the first run older than the window, and counts --max-runs across pages", async () => {
    const at = (i: number) => new Date(Date.parse(NOW) - (i + 1) * 1000).toISOString();
    const recent = Array.from({ length: 1001 }, (_, i) => make(2000 + i, at(i), "succeeded", ["root"]));
    const older = Array.from({ length: 1001 }, (_, i) => make(4000 + i, new Date(Date.parse(NOW) - 2 * 3600_000 - i * 1000).toISOString(), "succeeded", ["root"]));
    const st = await studio([...recent, ...older]), s = await setup(st.url);
    const r = await ship(s, "http://127.0.0.1:9", "--dry-run", "--json", "--max-runs", "2000", "--concurrency", "4");
    expect(r.code).toBe(0);
    expect(lines(r.out).at(-1)!.summary).toMatchObject({ scanned: 1001, planned: 1001, truncated: false });
    // Two pages (offset 0 and 1000); the third is never asked for: the second page reaches runs older than the window.
    expect(st.seen.filter((p) => p.startsWith("/studio/v1/runs?"))).toEqual(["/studio/v1/runs?limit=1000&offset=0", "/studio/v1/runs?limit=1000&offset=1000"]);
    const cut = await ship(s, "http://127.0.0.1:9", "--dry-run", "--json", "--max-runs", "1000", "--concurrency", "4");
    expect(lines(cut.out).at(-1)!.summary).toMatchObject({ scanned: 1000, truncated: true });
    expect(cut.err).toContain("--max-runs 1000");
  }, 60_000);

  it("skips and names a run whose trace answers 404 or 500, ships the rest, and exits 1", async () => {
    const st = await studio(IN_WINDOW, { traceStatus: (id) => id === "run-ship-2" ? 404 : id === "run-ship-4" ? 500 : undefined });
    const c = await collector(), s = await setup(st.url);
    const r = await ship(s, c.url, "--batch", "50");
    expect(r.code).toBe(1);
    expect(r.out).toContain("skipped run-ship-2: its trace could not be read");
    expect(r.out).toContain("skipped run-ship-4: its trace could not be read");
    expect(c.hits.flatMap((h) => bodyOf(h).resourceSpans)).toEqual([IN_WINDOW[0]!, IN_WINDOW[2]!, IN_WINDOW[4]!].flatMap(expected));
  });

  it("accepts http to localhost or [::1] and any https endpoint, and refuses one with a query or fragment, with exit 2", async () => {
    const st = await studio(IN_WINDOW), s = await setup(st.url);
    for (const endpoint of ["http://localhost:4318", "http://[::1]:4318", "https://collector.example.com", "https://collector.example.com/otlp/v1/traces"]) {
      expect((await ship(s, endpoint, "--dry-run")).code, endpoint).toBe(0);
    }
    const before = st.seen.length;
    for (const endpoint of ["https://collector.example.com/v1/traces?key=1", "https://collector.example.com/v1/traces#frag", "http://127.0.0.1:4318/?a"]) {
      expect((await ship(s, endpoint)).code, endpoint).toBe(2);
    }
    expect(st.seen).toHaveLength(before);
  });

  it("maps --status waiting_for_input to Studio's waiting", async () => {
    const st = await studio([make(1, "2026-03-10T11:50:00.000Z", "waiting")]), c = await collector(), s = await setup(st.url);
    const r = await ship(s, c.url, "--status", "waiting_for_input");
    expect(r.code).toBe(0);
    expect(st.seen.filter((p) => p.startsWith("/studio/v1/runs?"))).toEqual(["/studio/v1/runs?status=waiting&limit=1000&offset=0"]);
    expect(c.hits.flatMap((h) => bodyOf(h).resourceSpans)).toEqual(expected(make(1, "2026-03-10T11:50:00.000Z", "waiting")));
  });

  it("splits a batch above 4 MiB into exactly 2 requests of 2 and 1 runs, and skips and names a single run above 4 MiB for its size", async () => {
    // Each span carries its name twice (the span name and the name attribute): a 0.9 MiB name is a run of about 1.8 MiB.
    const big = (n: number, size: number) => make(n, `2026-03-10T11:${String(50 - n).padStart(2, "0")}:00.000Z`, "succeeded", ["x".repeat(size)]);
    const runs = [big(1, Math.floor(0.9 * MIB)), big(2, Math.floor(0.9 * MIB)), big(3, Math.floor(0.9 * MIB)), big(4, Math.floor(2.1 * MIB))];
    const c = await collector(), s = await setup((await studio(runs)).url);
    const r = await ship(s, c.url, "--batch", "50", "--concurrency", "1", "--json");
    expect(c.hits.map((h) => bodyOf(h).resourceSpans.length)).toEqual([2, 1]);
    expect(c.hits.every((h) => Buffer.byteLength(h.body) < 4 * MIB)).toBe(true);
    const summary = lines(r.out).at(-1)!.summary as { skipped: Array<{ run: string; reason: string }> };
    expect(summary.skipped).toHaveLength(1);
    expect(summary.skipped[0]!.run).toBe("run-ship-4");
    expect(summary.skipped[0]!.reason).toMatch(/^its trace is \d+ bytes, above the 4 MiB request limit$/);
    expect(r.code).toBe(1);
  });

  it("names the truncation and exits 1 when --max-runs cuts the window, but not with --dry-run", async () => {
    const s = await setup((await studio(IN_WINDOW)).url), c = await collector();
    const r = await ship(s, c.url, "--max-runs", "3");
    expect(r.code).toBe(1); expect(r.out + r.err).toMatch(/--max-runs 3/);
    expect(c.hits.flatMap((h) => bodyOf(h).resourceSpans)).toEqual(IN_WINDOW.slice(0, 3).flatMap(expected));
    const dry = await ship(s, c.url, "--max-runs", "3", "--dry-run");
    expect(dry.code).toBe(0);
  });

  it("sends nothing with --dry-run and prints the plan", async () => {
    const s = await setup((await studio(IN_WINDOW)).url), c = await collector();
    const r = await ship(s, c.url, "--dry-run", "--batch", "2");
    expect(r.code).toBe(0); expect(c.hits).toHaveLength(0);
    // Each batch's size is its request body's, shown in bytes under 1 KiB, else KiB (or MiB) to one decimal.
    const bytesOf = (runs: Run[]) => Buffer.byteLength(JSON.stringify({ resourceSpans: runs.flatMap(expected) }), "utf8");
    const shown = (n: number) => n < 1024 ? `${n} bytes` : n < MIB ? `${(n / 1024).toFixed(1)} KiB` : `${(n / MIB).toFixed(1)} MiB`;
    const parts = [IN_WINDOW.slice(0, 2), IN_WINDOW.slice(2, 4), IN_WINDOW.slice(4)];
    const total = parts.reduce((sum, runs) => sum + bytesOf(runs), 0);
    expect(r.out).toBe([
      `batch 1: 2 runs, 4 spans, ${shown(bytesOf(parts[0]!))}`,
      `batch 2: 2 runs, 4 spans, ${shown(bytesOf(parts[1]!))}`,
      `batch 3: 1 run, 2 spans, ${shown(bytesOf(parts[2]!))}`,
      `Dry run (nothing sent): would ship 5 runs (10 spans, ${shown(total)}) in 3 batches to ${c.url}; 0 runs skipped.`,
      ""].join("\n"));
    expect(r.err).toBe("");
    const one = await ship(s, c.url, "--dry-run", "--batch", "5");
    expect(one.out.split("\n")).toContain(`Dry run (nothing sent): would ship 5 runs (10 spans, ${shown(bytesOf(IN_WINDOW))}) in 1 batch to ${c.url}; 0 runs skipped.`);
  });

  it("says a window with no finished runs is empty, names the server and the window, says the collector was not contacted, and points to a wider --since, dry run or not, with exit 0", async () => {
    const ancient = make(9, "2026-01-01T00:00:00.000Z");
    const st = await studio([ancient]), s = await setup(st.url), c = await collector();
    const empty = [
      `No finished runs on ${st.url} between 2026-03-10 11:00Z and 12:00Z (last 1h); nothing was sent and the collector was not contacted.`,
      "Widen the window with --since 24h; --dry-run shows the batches before sending.",
      ""].join("\n");
    for (const args of [["--dry-run"], [], ["--since", "1h"]]) {
      const r = await ship(s, c.url, ...args);
      expect(r.code, args.join(" ")).toBe(0); expect(r.out, args.join(" ")).toBe(empty); expect(r.err, args.join(" ")).toBe("");
    }
    expect(c.hits).toHaveLength(0);
    // With no collector listening at all, the empty window still exits 0: a request to it would have failed the batch (exit 1).
    const { server, url: nobody } = await listen(() => undefined);
    await new Promise<void>((done) => { server.close(() => done()); });
    const absent = await ship(s, nobody);
    expect(absent.code).toBe(0); expect(absent.err).toBe(""); expect(absent.sleeps).toEqual([]);
    expect(absent.out).toBe(empty);
    // A window of a day or more crosses midnight and is not widened to 24h; an absolute window has no "last" label.
    const day = await ship(s, c.url, "--since", "24h", "--dry-run");
    expect(day.code).toBe(0);
    expect(day.out).toBe([
      `No finished runs on ${st.url} between 2026-03-09 12:00Z and 2026-03-10 12:00Z (last 24h); nothing was sent and the collector was not contacted.`,
      "Widen the window with an earlier --since; --dry-run shows the batches before sending.",
      ""].join("\n"));
    const fixed = await ship(s, c.url, "--since", "2026-03-10T09:00:00Z", "--until", "2026-03-10T10:00:00Z");
    expect(fixed.code).toBe(0);
    expect(fixed.out).toBe([
      `No finished runs on ${st.url} between 2026-03-10 09:00Z and 10:00Z; nothing was sent and the collector was not contacted.`,
      "Widen the window with --since 24h; --dry-run shows the batches before sending.",
      ""].join("\n"));
    // An explicit --status names the statuses it asked for instead of "finished".
    const named = await ship(s, c.url, "--status", "failed", "--status", "running");
    expect(named.code).toBe(0);
    expect(named.out.split("\n")[0]).toBe(
      `No runs with status failed or running on ${st.url} between 2026-03-10 11:00Z and 12:00Z (last 1h); nothing was sent and the collector was not contacted.`);
    expect(c.hits).toHaveLength(0);
    // --json is unchanged: the summary line alone, nothing on stderr.
    const json = await ship(s, c.url, "--json");
    expect(json.code).toBe(0); expect(json.err).toBe("");
    expect(lines(json.out)).toEqual([{ summary: { scanned: 0, shipped: 0, spansSent: 0, rejected: 0, failedBatches: 0, skipped: [], unfinished: [], truncated: false,
      dryRun: false, window: { since: "2026-03-10T11:00:00.000Z", until: "2026-03-10T12:00:00.000Z" } } }]);
    expect(c.hits).toHaveLength(0);
  });

  it("names the unfinished runs above the empty-window lines when the window holds only unfinished runs, and contacts no collector", async () => {
    const st = await studio([make(1, "2026-03-10T11:50:00.000Z", "running")]), s = await setup(st.url), c = await collector();
    const r = await ship(s, c.url);
    expect(r.code).toBe(0); expect(r.err).toBe(""); expect(c.hits).toHaveLength(0);
    expect(r.out).toBe([
      "1 run in the window has not finished; not shipped. Ship them in a later window once they end.",
      `No finished runs on ${st.url} between 2026-03-10 11:00Z and 12:00Z (last 1h); nothing was sent and the collector was not contacted.`,
      "Widen the window with --since 24h; --dry-run shows the batches before sending.",
      ""].join("\n"));
  });

  it("filters --status on the server and cuts --since and --until on the client", async () => {
    const st = await studio([...IN_WINDOW, OLD]), s = await setup(st.url), c = await collector();
    await ship(s, c.url, "--status", "failed");
    expect(st.seen.some((p) => p.includes("status=failed"))).toBe(true);
    expect(c.hits.flatMap((h) => bodyOf(h).resourceSpans)).toEqual(expected(IN_WINDOW[1]!));
    const wide = await collector();
    const some = await ship(s, wide.url, "--since", "2026-03-10T11:15:00Z", "--until", "2026-03-10T11:45:00Z", "--batch", "50");
    expect(some.code).toBe(0);
    expect(wide.hits.at(-1) === undefined ? [] : bodyOf(wide.hits.at(-1)!).resourceSpans).toEqual(IN_WINDOW.slice(1, 4).flatMap((r) => expected(r)));
  });

  it("gives exit 3 when the Studio server is unreadable", async () => {
    const st = await studio(IN_WINDOW), c = await collector(), s = await setup(st.url);
    await st.close();
    const r = await ship(s, c.url);
    expect(r.code).toBe(3); expect(c.hits).toHaveLength(0);
  });

  it("never prints or ships the bearer, even one a server echoes in a span", async () => {
    const leaky = make(1, "2026-03-10T11:50:00.000Z", "succeeded", ["root", `echo ${BEARER}`]);
    const c = await collector(), s = await setup((await studio([leaky])).url);
    const r = await ship(s, c.url, "--json");
    expect(r.out + r.err).not.toContain(BEARER);
    expect(c.hits.map((h) => h.body).join("")).not.toContain(BEARER);
    expect(c.hits.every((h) => h.headers.authorization === undefined)).toBe(true);
  });

  it("ships with a short header value and still prints its report", async () => {
    const c = await collector(), s = await setup((await studio(IN_WINDOW)).url);
    await writeFile(s.headerFile, "x-dataset: runs\n", { mode: 0o600 });
    const r = await ship(s, c.url, "--batch", "5", "--header-file", s.headerFile);
    expect(r.code).toBe(0); expect(c.hits[0]!.headers["x-dataset"]).toBe("runs"); expect(r.out).toMatch(/^Shipped 5 of 5 runs \(10 of 10 spans\) to /m);
  });

  it("does not print the secret part of an Authorization header a collector echoes", async () => {
    const c = await collector(() => ({ status: 200, body: { partialSuccess: { rejectedSpans: 1, errorMessage: "bad key SYNTHETICbareKey0000TEST" } } }));
    const s = await setup((await studio(IN_WINDOW)).url);
    await writeFile(s.headerFile, "Authorization: Bearer SYNTHETICbareKey0000TEST\n", { mode: 0o600 });
    const r = await ship(s, c.url, "--batch", "5", "--header-file", s.headerFile);
    expect(r.code).toBe(1); expect(r.out + r.err).not.toContain("SYNTHETICbareKey0000TEST");
  });

  it("counts a rejectedSpans the collector sends that is not a whole number as a rejection", async () => {
    const c = await collector(() => ({ status: 200, body: { partialSuccess: { rejectedSpans: "many" } } }));
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, c.url, "--batch", "5");
    expect(r.code).toBe(1);
  });

  it("gives exit 3 when the Studio server refuses the token while the traces are read", async () => {
    const st = await listen((req, res) => {
      const target = new URL(req.url ?? "/", "http://fixture.invalid");
      if (target.pathname === "/studio/v1/runs") {
        return reply(res, 200, { runs: IN_WINDOW.map((r) => ({ id: r.id, workflowId: "w", traceId: `trace-${r.id}`, status: r.status, createdAt: r.createdAt, updatedAt: r.createdAt })), total: 5, nextOffset: null });
      }
      reply(res, 401, { error: { code: "unauthorized" } });
    });
    const c = await collector(), s = await setup(st.url);
    const r = await ship(s, c.url);
    expect(r.code).toBe(3); expect(c.hits).toHaveLength(0);
  });

  it("gives a usage error, exit 2, before any request", async () => {
    const st = await studio(IN_WINDOW), c = await collector(), s = await setup(st.url);
    const bad: string[][] = [["--batch", "0"], ["--batch", "51"], ["--concurrency", "5"], ["--concurrency", "0"], ["--max-runs", "20001"], ["--max-runs", "x"],
      ["--since", "yesterday"], ["--since", "1h", "--until", "2h"], ["--status", "bogus"], ["--timeout", "0"], ["--bogus"], ["extra"], ["--batch"]];
    for (const args of bad) { const r = await ship(s, c.url, ...args); expect(r.code, args.join(" ")).toBe(2); }
    const none = await traceCommand(["ship", "--server", s.studioUrl, "--token-file", s.tokenFile], { stdout: { write: () => 0 }, stderr: { write: () => 0 } });
    expect(none).toBe(2);
    expect(c.hits).toHaveLength(0); expect(st.seen).toHaveLength(0);
  });

  it("does not ship a running, paused, waiting or interrupted run's partial trace by default, and names the unfinished runs", async () => {
    const runs = [make(1, "2026-03-10T11:50:00.000Z"), make(2, "2026-03-10T11:45:00.000Z", "running"), make(3, "2026-03-10T11:40:00.000Z", "paused"),
      make(4, "2026-03-10T11:35:00.000Z", "waiting"), make(5, "2026-03-10T11:30:00.000Z", "interrupted"), make(6, "2026-03-10T11:25:00.000Z", "cancelled"),
      make(7, "2026-03-10T11:20:00.000Z", "failed")];
    const st = await studio(runs), c = await collector(), s = await setup(st.url);
    const r = await ship(s, c.url, "--batch", "50");
    expect(r.code).toBe(0);
    expect(c.hits.flatMap((h) => bodyOf(h).resourceSpans)).toEqual([runs[0]!, runs[5]!, runs[6]!].flatMap(expected));
    expect(r.out).toContain("4 runs in the window have not finished; not shipped. Ship them in a later window once they end");
    expect(st.seen.filter((p) => p.endsWith("/trace")).sort()).toEqual(["run-ship-1", "run-ship-6", "run-ship-7"].map((id) => `/studio/v1/runs/${id}/trace`));
    const json = await ship(s, (await collector()).url, "--batch", "50", "--json");
    expect(json.code).toBe(0);
    expect(lines(json.out).at(-1)!.summary).toMatchObject({ unfinished: ["run-ship-2", "run-ship-3", "run-ship-4", "run-ship-5"], skipped: [] });
    expect(json.err).toContain("4 runs in the window have not finished; not shipped.");
  });

  it("exits 0 when the only unshipped run in the window is queued, and ships what an explicit --status names", async () => {
    const runs = [make(1, "2026-03-10T11:50:00.000Z"), make(2, "2026-03-10T11:40:00.000Z", "queued"), make(3, "2026-03-10T11:30:00.000Z", "running")];
    const s = await setup((await studio(runs)).url), c = await collector();
    const r = await ship(s, c.url, "--json");
    expect(r.code).toBe(0);
    expect(c.hits.flatMap((h) => bodyOf(h).resourceSpans)).toEqual(expected(runs[0]!));
    expect(lines(r.out).at(-1)!.summary).toMatchObject({ shipped: 1, unfinished: ["run-ship-2", "run-ship-3"], skipped: [] });
    const running = await collector();
    const named = await ship(s, running.url, "--status", "running");
    expect(named.code).toBe(0);
    expect(running.hits.flatMap((h) => bodyOf(h).resourceSpans)).toEqual(expected(runs[2]!));
    const queued = await ship(s, (await collector()).url, "--status", "queued");
    expect(queued.code).toBe(1);
    expect(queued.out).toContain("skipped run-ship-2: it has no trace id (not started)");
  });

  it("fails the batch, unverified, when the collector's acknowledgement exceeds the read cap", async () => {
    const c = await collector(() => ({ status: 200, body: { partialSuccess: { rejectedSpans: 900, errorMessage: "x".repeat(100_000) } } }));
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, c.url, "--batch", "5", "--json");
    expect(r.code).toBe(1); expect(c.hits).toHaveLength(1);
    const rows = lines(r.out);
    expect(rows[0]).toMatchObject({ batch: 1, runs: 5, httpStatus: 200, attempts: 1 });
    expect(String(rows[0]!.error)).toMatch(/over 64 KiB/); expect(String(rows[0]!.error)).toMatch(/unverified/);
    expect(rows.at(-1)!.summary).toMatchObject({ shipped: 0, failedBatches: 1 });
  });

  it("fails the batch, unverified, when the collector's acknowledgement cannot be read to its end", async () => {
    const { url } = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "4096" }); res.write("{\"partialSuccess\":");
      setTimeout(() => res.destroy(), 20);
    });
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, url, "--batch", "5", "--json");
    expect(r.code).toBe(1); expect(r.sleeps).toEqual([]);
    const rows = lines(r.out);
    expect(String(rows[0]!.error)).toMatch(/unverified/);
    expect(rows.at(-1)!.summary).toMatchObject({ shipped: 0, failedBatches: 1 });
  });

  it("never exits 3 after the collector accepted the batches: a report line that would carry a header value is withheld, with exit 1", async () => {
    const c = await collector(), s = await setup((await studio(IN_WINDOW)).url);
    // "of 5 runs" is in the summary line ("Shipped 5 of 5 runs …") and not in the batch row.
    await writeFile(s.headerFile, "x-dataset: of 5 runs\n", { mode: 0o600 });
    const r = await ship(s, c.url, "--batch", "5", "--header-file", s.headerFile);
    expect(c.hits).toHaveLength(1);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^batch 1: 5 runs, 10 spans, HTTP 200$/m);
    expect(r.out).toMatch(/^report withheld$/m);
    expect(r.out + r.err).not.toContain("of 5 runs");
  });

  it("refuses a FIFO --header-file without blocking, with exit 2 before any request", async () => {
    const st = await studio(IN_WINDOW), c = await collector(), s = await setup(st.url);
    const { execFileSync } = await import("node:child_process");
    const { constants } = await import("node:fs");
    const { open } = await import("node:fs/promises");
    const fifo = join(s.dir, "fifo-headers");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    const running = ship(s, c.url, "--header-file", fifo);
    const outcome = await Promise.race([running, new Promise<"blocked">((done) => { setTimeout(() => done("blocked"), 3000); })]);
    try {
      expect(outcome).not.toBe("blocked");
      if (outcome !== "blocked") { expect(outcome.code).toBe(2); expect(outcome.err).toContain("regular file"); }
    } finally {
      // Release an open blocked on the FIFO, so nothing outlives the test.
      if (outcome === "blocked") {
        const writer = await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK).catch(() => undefined);
        await running; await writer?.close();
      }
    }
    expect(c.hits).toHaveLength(0); expect(st.seen).toHaveLength(0);
  }, 20_000);

  it("refuses OMEGA_TRACES_SERVER without OMEGA_RUNS_SERVER instead of using the profile, with exit 2 before any request", async () => {
    const profileStudio = await studio(IN_WINDOW), tracesStudio = await studio(IN_WINDOW), c = await collector();
    const s = await setup(tracesStudio.url);
    vi.stubEnv("HOME", s.dir); vi.stubEnv("USERPROFILE", s.dir);
    const { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } = await import("./chat/profiles.js");
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const profileToken = join(profileHome(), "token"); await writeFile(profileToken, BEARER, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: profileStudio.url, tokenFile: profileToken }, captureProfileRequester());
    vi.stubEnv("OMEGA_TRACES_SERVER", tracesStudio.url); vi.stubEnv("OMEGA_TRACES_TOKEN_FILE", s.tokenFile);
    const err: string[] = [];
    const io = { stdout: { write: (text: string) => text.length }, stderr: { write: (text: string) => err.push(text) } };
    expect(await traceCommand(["ship", "--otlp-endpoint", c.url], io)).toBe(2);
    expect(err.join("")).toContain("OMEGA_RUNS_SERVER"); expect(err.join("")).toContain("OMEGA_RUNS_TOKEN_FILE");
    // Only the token file of the trace pair: refused the same way.
    vi.stubEnv("OMEGA_TRACES_SERVER", undefined);
    expect(await traceCommand(["ship", "--otlp-endpoint", c.url], io)).toBe(2);
    expect(profileStudio.seen).toHaveLength(0); expect(tracesStudio.seen).toHaveLength(0); expect(c.hits).toHaveLength(0);
    // With OMEGA_RUNS_SERVER and its token file, ship reads that server.
    vi.stubEnv("OMEGA_RUNS_SERVER", tracesStudio.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", s.tokenFile);
    expect(await traceCommand(["ship", "--otlp-endpoint", c.url], io)).toBe(0);
    expect(tracesStudio.seen.length).toBeGreaterThan(0); expect(profileStudio.seen).toHaveLength(0);
  });

  it("re-reads the page boundary when the filtered total shrinks during the scan", async () => {
    const runs = Array.from({ length: 1002 }, (_, i) => make(1000 + i, new Date(Date.parse(NOW) - (i + 1) * 1000).toISOString(), "running", ["root"]));
    // Once the first page is served, a run on it finishes and leaves the --status running set: every later row moves up one.
    const st = await studio(runs, { afterList: (offset) => { if (offset === 0) runs[5]!.status = "succeeded"; } });
    const s = await setup(st.url);
    const r = await ship(s, "http://127.0.0.1:9", "--status", "running", "--dry-run", "--json", "--max-runs", "2000", "--concurrency", "4");
    expect(r.code).toBe(0);
    expect(lines(r.out).at(-1)!.summary).toMatchObject({ scanned: 1002, planned: 1002, truncated: false });
  }, 60_000);

  it("names the span-count limit when a run has more than 10000 spans", async () => {
    const huge = make(1, "2026-03-10T11:50:00.000Z", "succeeded", Array.from({ length: 10001 }, (_, i) => `n${i}`));
    const small = make(2, "2026-03-10T11:40:00.000Z");
    const c = await collector(), s = await setup((await studio([huge, small])).url);
    const r = await ship(s, c.url);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^skipped run-ship-1: .*over 10000 spans/m);
    expect(c.hits.flatMap((h) => bodyOf(h).resourceSpans)).toEqual(expected(small));
  });

  it("exits 1 with --dry-run when a run would be skipped, as the real ship does", async () => {
    const st = await studio(IN_WINDOW, { traceStatus: (id) => id === "run-ship-3" ? 500 : undefined }), c = await collector(), s = await setup(st.url);
    const dry = await ship(s, c.url, "--dry-run");
    expect(dry.code).toBe(1); expect(c.hits).toHaveLength(0);
    expect(dry.out).toContain("skipped run-ship-3: its trace could not be read");
    expect(dry.out).toMatch(new RegExp(`^Dry run \\(nothing sent\\): would ship 4 runs \\(8 spans, [0-9.]+ (?:bytes|KiB)\\) in 1 batch to ${c.url}; 1 run skipped\\.$`, "m"));
    expect((await ship(s, c.url)).code).toBe(1);
  });

  it("gives distinct span ids to two runs that share a trace id, each linked to its own parent", async () => {
    const shared = [{ id: "run-share-1", createdAt: "2026-03-10T11:50:00.000Z" }, { id: "run-share-2", createdAt: "2026-03-10T11:40:00.000Z" }];
    const span = (id: string, kind: string, name: string, parentId: string | null, at: string) =>
      ({ id, kind, name, nodeId: kind === "step" ? "plan" : null, parentId, startedAt: at, endedAt: at, status: "succeeded", detail: null });
    const { url } = await listen((req, res) => {
      const target = new URL(req.url ?? "/", "http://fixture.invalid");
      if (target.pathname === "/studio/v1/runs") {
        return reply(res, 200, { runs: shared.map((r) => ({ id: r.id, workflowId: "workflow-main", traceId: "trace-shared", status: "succeeded", createdAt: r.createdAt,
          updatedAt: r.createdAt, entryId: null })), total: 2, nextOffset: null });
      }
      const run = shared.find((r) => target.pathname === `/studio/v1/runs/${r.id}/trace`);
      if (run === undefined) return reply(res, 404, { error: { code: "not_found" } });
      reply(res, 200, { runId: run.id, traceId: "trace-shared", events: 2,
        spans: [span("step:plan:1", "step", "plan", null, run.createdAt), span("call-1", "model", "model-fixture", "step:plan:1", run.createdAt)] });
    });
    const c = await collector(), s = await setup(url);
    const r = await ship(s, c.url, "--batch", "50");
    expect(r.code).toBe(0);
    type Shipped = { scopeSpans: Array<{ spans: Array<{ traceId: string; spanId: string; parentSpanId?: string }> }> };
    const resources = c.hits.flatMap((h) => bodyOf(h).resourceSpans) as Shipped[];
    expect(resources).toHaveLength(2);
    const first = resources[0]!.scopeSpans[0]!.spans, second = resources[1]!.scopeSpans[0]!.spans;
    expect(new Set([...first, ...second].map((item) => item.spanId)).size).toBe(4);
    expect(first[0]!.traceId).toBe(second[0]!.traceId);
    expect(first[1]!.parentSpanId).toBe(first[0]!.spanId);
    expect(second[1]!.parentSpanId).toBe(second[0]!.spanId);
  });

  it("names the endpoint and 'connection refused' in the batch row when no collector listens, and ends with one stderr error line giving the next step", async () => {
    const { server, url } = await listen(() => undefined);
    await new Promise<void>((done) => { server.close(() => done()); });
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, url, "--batch", "5");
    expect(r.code).toBe(1); expect(r.sleeps).toEqual([1000, 2000]);
    expect(r.out).toBe([
      `batch 1: 5 runs, 10 spans: failed after 3 tries: could not connect to ${url}/v1/traces (connection refused)`,
      `Shipped 0 of 5 runs (0 of 10 spans) to ${url}; 1 of 1 batch failed.`,
      ""].join("\n"));
    expect(r.err).toBe(`error: nothing was shipped: 1 of 1 batch failed. Is an OTLP/HTTP collector listening at ${url}? Run with --dry-run to check the selection without sending.\n`);
    // --json keeps its rows on stdout; the error line goes to stderr.
    const json = await ship(s, url, "--batch", "5", "--json");
    expect(json.code).toBe(1);
    expect(lines(json.out)[0]).toMatchObject({ batch: 1, httpStatus: null, attempts: 3, error: `could not connect to ${url}/v1/traces (connection refused)` });
    expect(json.err).toBe(`error: nothing was shipped: 1 of 1 batch failed. Is an OTLP/HTTP collector listening at ${url}? Run with --dry-run to check the selection without sending.\n`);
  });

  it("names a timeout, its seconds and the endpoint when the collector never answers, and suggests raising --timeout", async () => {
    const { url } = await listen(() => undefined);
    const s = await setup((await studio(IN_WINDOW)).url);
    const r = await ship(s, url, "--batch", "5", "--timeout", "1");
    expect(r.code).toBe(1); expect(r.sleeps).toEqual([1000, 2000]);
    expect(r.out).toContain(`batch 1: 5 runs, 10 spans: failed after 3 tries: timed out after 1 s waiting for ${url}/v1/traces\n`);
    expect(r.err).toBe(`error: nothing was shipped: 1 of 1 batch failed. The collector at ${url} did not answer within 1 s; check that it is up, or raise --timeout.\n`);
  }, 30_000);

  it("names a host that cannot be found, a TLS failure and an unnamed network error from the fetch error's cause, with the endpoint", async () => {
    const s = await setup((await studio(IN_WINDOW)).url);
    const endpoint = "https://collector.example.invalid";
    const real = globalThis.fetch;
    let cause: unknown;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      input instanceof Request && input.url.startsWith(`${endpoint}/`) ? Promise.reject(new TypeError("fetch failed", { cause })) : real(input, init));
    const coded = (code: string) => Object.assign(new Error(`synthetic ${code}`), { code });
    const cases: Array<[unknown, string, string]> = [
      [coded("ENOTFOUND"), `could not connect to ${endpoint}/v1/traces (host not found)`,
        `Is an OTLP/HTTP collector listening at ${endpoint}? Run with --dry-run to check the selection without sending.`],
      // Several addresses tried at once: the code is on the first of the aggregate's errors.
      [new AggregateError([coded("ECONNREFUSED"), coded("ECONNREFUSED")], "synthetic aggregate"), `could not connect to ${endpoint}/v1/traces (connection refused)`,
        `Is an OTLP/HTTP collector listening at ${endpoint}? Run with --dry-run to check the selection without sending.`],
      [coded("CERT_HAS_EXPIRED"), `could not connect to ${endpoint}/v1/traces (TLS handshake failed: CERT_HAS_EXPIRED)`,
        `Check that ${endpoint} serves a TLS certificate this machine trusts.`],
      [coded("ERR_TLS_CERT_ALTNAME_INVALID"), `could not connect to ${endpoint}/v1/traces (TLS handshake failed: ERR_TLS_CERT_ALTNAME_INVALID)`,
        `Check that ${endpoint} serves a TLS certificate this machine trusts.`],
      [new Error("synthetic, no code"), `could not reach ${endpoint}/v1/traces (network error)`,
        `Is an OTLP/HTTP collector listening at ${endpoint}? Run with --dry-run to check the selection without sending.`]
    ];
    for (const [next, row, hint] of cases) {
      cause = next;
      const r = await ship(s, endpoint, "--batch", "5");
      expect(r.code, row).toBe(1);
      expect(r.out, row).toContain(`batch 1: 5 runs, 10 spans: failed after 3 tries: ${row}\n`);
      expect(r.err, row).toBe(`error: nothing was shipped: 1 of 1 batch failed. ${hint}\n`);
    }
  });

  it("names the endpoint and the HTTP status of a refused batch once, and gives the next step for a wrong path, refused credentials, a redirect and a collector error", async () => {
    const s = await setup((await studio(IN_WINDOW)).url);
    const notFound = await collector(() => ({ status: 404 }));
    const lost = await ship(s, notFound.url, "--batch", "5");
    expect(lost.code).toBe(1);
    expect(lost.out).toContain(`batch 1: 5 runs, 10 spans: failed after 1 try: the collector at ${notFound.url}/v1/traces answered HTTP 404\n`);
    expect(lost.err).toBe(`error: nothing was shipped: 1 of 1 batch failed. Check the --otlp-endpoint path: spans were sent to ${notFound.url}/v1/traces.\n`);
    const refused = await collector(() => ({ status: 401 }));
    expect((await ship(s, refused.url, "--batch", "5")).err).toBe("error: nothing was shipped: 1 of 1 batch failed. Check the collector credentials in --header-file.\n");
    const moved = await collector(() => ({ status: 307, headers: { location: "https://elsewhere.example/v1/traces" } }));
    const redirected = await ship(s, moved.url, "--batch", "5");
    expect(redirected.out).toContain(`batch 1: 5 runs, 10 spans: failed after 1 try: the collector at ${moved.url}/v1/traces answered HTTP 307; redirects are refused\n`);
    expect(redirected.err).toBe("error: nothing was shipped: 1 of 1 batch failed. Point --otlp-endpoint at the URL the collector redirects to; redirects are not followed.\n");
    // The first batch is taken, the second fails after 3 tries: the summary and the error line count both.
    const busy = await collector((i) => i === 0 ? { status: 200 } : { status: 503 });
    const half = await ship(s, busy.url, "--batch", "3", "--concurrency", "1");
    expect(half.code).toBe(1);
    expect(half.out).toBe([
      "batch 1: 3 runs, 6 spans, HTTP 200",
      `batch 2: 2 runs, 4 spans: failed after 3 tries: the collector at ${busy.url}/v1/traces answered HTTP 503`,
      `Shipped 3 of 5 runs (6 of 10 spans) to ${busy.url}; 1 of 2 batches failed.`,
      ""].join("\n"));
    expect(half.err).toBe("error: 1 of 2 batches failed; 3 of 5 runs shipped. Re-run the same window to retry; the collector's logs give the reason.\n");
  });

  it("counts rejected spans and skipped runs in the summary, in the singular for one", async () => {
    const c = await collector(() => ({ status: 200, body: { partialSuccess: { rejectedSpans: 1 } } }));
    const st = await studio(IN_WINDOW, { traceStatus: (id) => id === "run-ship-3" ? 500 : undefined }), s = await setup(st.url);
    const r = await ship(s, c.url, "--batch", "5");
    expect(r.code).toBe(1);
    expect(r.out).toContain("batch 1: 4 runs, 8 spans, HTTP 200, 1 span rejected\n");
    expect(r.out.split("\n")).toContain(`Shipped 4 of 5 runs (8 of 8 spans) to ${c.url}; 1 span rejected; 1 run skipped.`);
    expect(r.err).toBe("");
  });

  it("prints a missing --otlp-endpoint as one error line whose example endpoint is the help page's, then the usage on its own line, with exit 2", async () => {
    const st = await studio(IN_WINDOW), s = await setup(st.url);
    const out: string[] = [], err: string[] = [];
    const code = await traceCommand(["ship", "--server", s.studioUrl, "--token-file", s.tokenFile], { stdout: { write: (t: string) => out.push(t) }, stderr: { write: (t: string) => err.push(t) } });
    expect(code).toBe(2); expect(out.join("")).toBe(""); expect(st.seen).toHaveLength(0);
    expect(err.join("")).toBe([
      "error: --otlp-endpoint is required: the OTLP/HTTP collector to send traces to, for example https://otel.example.com",
      "usage: omega trace ship --otlp-endpoint <url> [--since <dur|iso>] [--dry-run] [--server <url> --token-file <path>] ...",
      "Run 'omega trace ship --help' for every option.",
      ""].join("\n"));
    const help: string[] = [];
    expect(await traceCommand(["ship", "--help"], { stdout: { write: (t: string) => help.push(t) }, stderr: { write: () => 0 } })).toBe(0);
    expect(help.join("")).toContain("  omega trace ship --otlp-endpoint https://otel.example.com --header-file ~/.otel-headers --since 24h\n");
  });

  it("prints its own --help page: a one-line description, the usage, every option with its default, examples and exit codes, reading nothing", async () => {
    const page = [
      "omega trace ship — send Studio runs as OpenTelemetry traces to an OTLP/HTTP collector",
      "",
      "  omega trace ship --otlp-endpoint <url> [--header-file <path>] [--since <dur|iso>] [--until <dur|iso>] [--status <s>…]",
      "      [--max-runs <n>] [--batch <n>] [--concurrency <n>] [--dry-run] [--json] [--timeout <s>] [--server <url> --token-file <path>]",
      "",
      "  --otlp-endpoint  collector URL; spans go to <url>/v1/traces when it has no path. https://, or http:// on loopback only",
      "  --header-file    file of \"Name: value\" lines sent with each request (for example an API key header); chmod 600",
      "  --since          default 1h; a duration such as 30m, 1h or 7d, or an ISO instant",
      "  --until          default now; the same forms as --since",
      "  --status         repeatable; default: finished runs only (succeeded, failed, cancelled)",
      "  --max-runs       default 1000 (1 to 20000)",
      "  --batch          runs per request; default 10 (1 to 50), each request under 4 MiB",
      "  --concurrency    runs read and batches sent at once; default 2 (1 to 4)",
      "  --timeout        seconds to wait on each request; default 30 (1 to 3600)",
      "  --dry-run        read and convert every run, print the plan, send nothing",
      "  --json           one JSON line per batch, then a summary line",
      "  --server         with --token-file: the Studio server; default OMEGA_RUNS_SERVER with OMEGA_RUNS_TOKEN_FILE, then the active profile",
      "",
      "Examples",
      "  omega trace ship --otlp-endpoint http://127.0.0.1:4318 --since 1h --dry-run",
      "  omega trace ship --otlp-endpoint https://otel.example.com --header-file ~/.otel-headers --since 24h",
      "",
      "Exit codes: 0 every selected run shipped; 1 a batch failed, spans were rejected, a run was skipped or --max-runs cut the window;",
      "2 usage; 3 the Studio server could not be read.",
      "",
      "Every public command: omega help --all",
      ""].join("\n");
    vi.stubEnv("OMEGA_RUNS_SERVER", "http://127.0.0.1:9"); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", "/nonexistent/omega-trace-ship-token");
    const fetched = vi.spyOn(globalThis, "fetch");
    for (const args of [["ship", "--help"], ["ship", "-h"], ["ship", "--otlp-endpoint", "http://127.0.0.1:4318", "--help"]]) {
      const out: string[] = [], err: string[] = [];
      const code = await traceCommand(args, { stdout: { write: (t: string) => out.push(t) }, stderr: { write: (t: string) => err.push(t) } });
      expect(code, args.join(" ")).toBe(0);
      expect(out.join(""), args.join(" ")).toBe(page);
      expect(err.join(""), args.join(" ")).toBe("");
    }
    expect(fetched).not.toHaveBeenCalled();
  });

  it("is left to its own help page by the dispatcher when --help or -h comes right after the path; a flag before --help still gets the reference line", async () => {
    const { resolveSubcommandHelp } = await import("./cli-subcommand-help.js");
    const reference = "  omega trace ship --otlp-endpoint <url> [--dry-run]";
    for (const args of [["trace", "ship", "--help"], ["trace", "ship", "-h"], ["traces", "ship", "--help"]]) {
      expect(resolveSubcommandHelp(args, reference), args.join(" ")).toBeUndefined();
    }
    expect(resolveSubcommandHelp(["trace", "ship", "--otlp-endpoint", "http://127.0.0.1:4318", "--help"], reference)).toEqual({ invoked: ["trace", "ship"], documented: ["trace", "ship"] });
  });

  it("is registered in the trace usage, help-option sources, and completions", async () => {
    const out: string[] = [];
    await traceCommand(["help"], { stdout: { write: (c: string) => out.push(c) } });
    expect(out.join("")).toContain("omega trace ship --otlp-endpoint <url>");
    for (const option of ["--otlp-endpoint", "--header-file", "--batch", "--dry-run", "--max-runs", "--concurrency", "--since", "--until", "--status", "--json", "--timeout"]) {
      const rows = sourcesOf("trace", option);
      expect(rows, option).toHaveLength(1);
      expect(rows[0]!.authored ?? "", option).toMatch(/ship/);
    }
    // The --server row says which connection ship reads, and that it refuses the trace pair alone.
    const server = sourcesOf("trace", "--server");
    expect(server).toHaveLength(1);
    expect(server[0]!.authored ?? "").toMatch(/ship reads the runs connection/);
    expect(server[0]!.authored ?? "").toMatch(/OMEGA_RUNS_SERVER/);
    const { COMPLETION_SPEC } = await import("./completions-templates.js");
    const trace = COMPLETION_SPEC.commands.find((command) => command.name === "trace");
    expect(trace?.subcommands?.filter((sub) => sub.name === "ship")).toEqual([{ name: "ship", summary: "send Studio runs' traces to an OTLP/HTTP collector" }]);
  });
});
