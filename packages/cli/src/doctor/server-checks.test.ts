import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { chmod, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "../chat/profiles.js";
import { ownField } from "../own-fields.js";
import { runDoctorCli, runDoctorCommand } from "./doctor-command.js";
import * as serverChecks from "./server-checks.js";

// A fake Studio server with controllable routes. Wire shapes follow packages/studio/src/http/server.ts: an unmatched
// route answers 404 { error: { code: "not_found", message: "route not found" } }; a served route with an unknown
// resource answers 404 with its own message. All values are synthetic.
const TOKEN = "SYNTHETICdoctorToken0000TEST";
const USAGE = "usage: omega doctor [--fix] [--online] [--json]\n       omega doctor sandbox [--json]\n       omega doctor --server <url> [--token-file <path>] [--timeout <seconds>] [--json]\n";
const exec = promisify(execFile);
const dirs: string[] = [];
const fifos: string[] = [];
const servers: Server[] = [];

interface Seen { method: string; path: string; headers: IncomingMessage["headers"]; body: string }
type Route = (res: ServerResponse, seen: Seen) => void;
interface Fake { url: string; seen: Seen[]; port: number; stalled: (count: number) => Promise<void> }

const routeMissing = (res: ServerResponse): void => {
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: "not_found", message: "route not found" } }));
};
const resourceMissing = (res: ServerResponse): void => {
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: "not_found", message: "run not found" } }));
};
// packages/studio/src/routes/entry-lookup.ts: the presets route answers an unknown entry with this 404.
const entryMissing = (res: ServerResponse): void => {
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: "entry_not_found", message: "No entry has the id \"doctor-probe\"" } }));
};
const answer = (code: number) => (res: ServerResponse): void => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code: "synthetic", message: `synthetic ${code}` } }));
};
const ok = (body: unknown, headers: Record<string, string> = {}) => (res: ServerResponse): void => {
  res.writeHead(200, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
/** A route that takes the request and never answers. */
const STALL: Route = () => undefined;
const INFO = { protocol: "studio/1", supported: ["1"], server: { name: "omega studio", version: "0.0.1" } };
const SERVED_PATHS: Record<string, Route> = {
  "/studio/v1/info": ok(INFO),
  "/studio/v1/runs": ok({ runs: [], total: 0, nextOffset: null }),
  "/studio/v1/threads": ok({ threads: [] }),
  "/studio/v1/entries/doctor-probe/presets": entryMissing,
  "/studio/v1/crons": ok({ crons: [] }),
  "/studio/v1/datasets": ok({ datasets: [] }),
  "/studio/v1/experiments": ok({ experiments: [] }),
  "/studio/v1/evaluators": ok({ evaluators: [] }),
  "/studio/v1/prompts": ok({ prompts: [] }),
  "/studio/v1/projects": ok({ projects: [] }),
  "/studio/v1/annotation-queues": ok({ queues: [] }),
  "/studio/v1/runs/doctor-probe/shares": resourceMissing
};

async function startFake(routes: Record<string, Route> = SERVED_PATHS, fallback: Route = routeMissing): Promise<Fake> {
  const seen: Seen[] = [];
  let stalls = 0;
  const waiting: { count: number; done: () => void }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const record = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(record);
      const route = Object.hasOwn(routes, path) ? routes[path]! : fallback;
      route(res, record);
      if (route === STALL) {
        stalls += 1;
        for (const wait of waiting.splice(0)) { if (stalls >= wait.count) wait.done(); else waiting.push(wait); }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const stalled = (count: number): Promise<void> => stalls >= count ? Promise.resolve() : new Promise<void>((done) => { waiting.push({ count, done }); });
  return { url: `http://127.0.0.1:${port}`, seen, port, stalled };
}

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function tokenFile(mode = 0o600, text = `${TOKEN}\n`): Promise<string> {
  const file = join(await newDir("omega-doctor-server-"), "token");
  await writeFile(file, text, { mode });
  await chmod(file, mode);
  return file;
}

interface Run { code: number; out: string; err: string }
type Command = typeof runDoctorCli;

async function invoke(command: Command, args: string[], env: Record<string, string>, home: string): Promise<Run> {
  let out = "", err = "";
  const code = await command(args, {
    env: { OMEGA_HOME: home, PATH: "", ...env } as NodeJS.ProcessEnv,
    workspace: home,
    stdout: { write: (text: string) => { out += text; return true; } } as NodeJS.WriteStream,
    stderr: { write: (text: string) => { err += text; return true; } }
  });
  return { code, out, err };
}
/** `omega doctor` as the CLI dispatches it. */
async function doctor(args: string[], env: Record<string, string> = {}, home?: string): Promise<Run> {
  return invoke(runDoctorCli, args, env, home ?? await newDir("omega-doctor-home-"));
}
/** The local doctor alone, as BASE dispatched it. */
async function local(args: string[], env: Record<string, string>, home: string): Promise<Run> {
  return invoke(runDoctorCommand, args, env, home);
}

interface JsonReport {
  protocol: string;
  server: string;
  ok: boolean;
  problems: number;
  next: string | null;
  checks: { id: string; status: string; detail: string; fix: string | null }[];
  families: { family: string; served: boolean | null; path: string; status: number | null; reason: string }[];
}
const parse = (out: string): JsonReport => JSON.parse(out) as JsonReport;
const check = (report: JsonReport, id: string) => report.checks.find((row) => row.id === id);
const status = (report: JsonReport, id: string): string | undefined => check(report, id)?.status;
const family = (report: JsonReport, name: string) => report.families.find((row) => row.family === name);
const fakeTimers = (): void => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); };

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  // A reader still blocked opening a FIFO is released by a writer; with no reader the open fails, which is fine.
  for (const fifo of fifos.splice(0)) {
    try { await (await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK)).close(); } catch { /* no reader */ }
  }
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("omega doctor --server", () => {
  it("an all-PASS server exits 0 and every family is served", async () => {
    const fake = await startFake();
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    expect(run.err).toBe("");
    const report = parse(run.out);
    expect(run.code).toBe(0);
    for (const id of ["url", "reachable", "token-file", "token", "protocol", "clock-skew"]) expect(status(report, id), id).toBe("pass");
    expect(report.families.map((row) => row.family)).toEqual(["runs", "threads", "assistants", "crons", "datasets", "experiments", "evaluators",
      "prompts", "projects", "annotation queues", "run share"]);
    for (const row of report.families) expect(row.served, row.family).toBe(true);
  });

  it("the --json shape is { protocol, server, ok, problems, next, checks: [{id, status, detail, fix}], families: [{family, served, path, status, reason}] }", async () => {
    const fake = await startFake();
    const report = parse((await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(Object.keys(report)).toEqual(["protocol", "server", "ok", "problems", "next", "checks", "families"]);
    expect(report.protocol).toBe("omega-doctor-server/v1");
    expect(report.server).toBe(fake.url);
    expect(report.ok).toBe(true);
    for (const row of report.checks) expect(Object.keys(row)).toEqual(["id", "status", "detail", "fix"]);
    for (const row of report.families) expect(Object.keys(row).sort()).toEqual(["family", "path", "reason", "served", "status"]);
    expect(report.families[0]).toEqual({ family: "runs", served: true, path: "/studio/v1/runs?limit=1", status: 200, reason: "answered" });
    expect(family(report, "assistants")?.path).toBe("/studio/v1/entries/doctor-probe/presets");
    expect(family(report, "run share")?.path).toBe("/studio/v1/runs/doctor-probe/shares");
  });

  it("the human report prints the family table without probe paths, statuses or the probe id, and never the token", async () => {
    const fake = await startFake();
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile()]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("\n    prompts            ✓ served\n");
    expect(run.out).toContain("annotation queues");
    // The probe paths stay in --json only: no family path, no "→ <status>", no probe id in the human report.
    expect(run.out).not.toContain("/studio/v1/prompts");
    expect(run.out).not.toContain("→");
    expect(run.out).not.toContain("doctor-probe");
    expect(run.out).toMatch(/reachable .*\d+ ms/u);
    expect(run.out).not.toContain(TOKEN);
  });

  it("an unreachable server exits 1 with a failed reachability check and nothing hangs", async () => {
    fakeTimers();
    const fake = await startFake();
    const url = fake.url;
    await new Promise<void>((done) => { servers[0]!.close(() => done()); servers[0]!.closeAllConnections(); });
    const run = await doctor(["--server", url, "--token-file", await tokenFile(), "--json", "--timeout", "2"]);
    expect(run.code).toBe(1);
    expect(check(parse(run.out), "reachable")).toMatchObject({ status: "fail", detail: expect.stringContaining("the connection was refused") });
  }, 5000);

  it("a server that never answers is cut at --timeout", async () => {
    fakeTimers();
    const fake = await startFake({}, STALL);
    const pending = doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json", "--timeout", "1"]);
    await fake.stalled(1);
    await vi.advanceTimersByTimeAsync(1000);
    const run = await pending;
    expect(run.code).toBe(1);
    expect(check(parse(run.out), "reachable")).toMatchObject({ status: "fail", detail: expect.stringContaining("timed out") });
    expect(fake.seen).toHaveLength(1);
  }, 5000);

  it("family probes that never answer end at one --timeout together, at most 4 at a time, and read unknown", async () => {
    fakeTimers();
    const fake = await startFake({ "/studio/v1/info": ok(INFO), "/studio/v1/runs": ok({ runs: [] }) }, STALL);
    const pending = doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json", "--timeout", "1"]);
    await fake.stalled(4);
    await vi.advanceTimersByTimeAsync(1000);
    const run = await pending;
    const report = parse(run.out);
    expect(run.code).toBe(0);
    // info, runs, then the four probes in flight at the deadline (they arrive on separate connections, in any order);
    // the six not yet started are never sent.
    expect(fake.seen.map((request) => new URL(request.path, "http://x").pathname).sort()).toEqual(["/studio/v1/crons", "/studio/v1/datasets",
      "/studio/v1/entries/doctor-probe/presets", "/studio/v1/info", "/studio/v1/runs", "/studio/v1/threads"]);
    expect(family(report, "runs")).toMatchObject({ served: true, status: 200 });
    for (const row of report.families.filter((item) => item.family !== "runs")) expect(row, row.family).toMatchObject({ served: null, status: null });
  }, 5000);

  it("a probe still pending at the deadline, or never started, reads unknown, timed out", async () => {
    fakeTimers();
    const fake = await startFake({ "/studio/v1/info": ok(INFO), "/studio/v1/runs": ok({ runs: [] }) }, STALL);
    const pending = doctor(["--server", fake.url, "--token-file", await tokenFile(), "--timeout", "1"]);
    await fake.stalled(4);
    await vi.advanceTimersByTimeAsync(1000);
    const run = await pending;
    expect(run.out).toContain("\n    threads            ? unknown (timed out)\n");
    expect(run.out).toContain("\n    experiments        ? unknown (timed out)\n");
    expect(run.out).toContain("\n    runs               ✓ served\n");
  }, 5000);

  it("a rejected token (401) exits 1, names the token check, and never prints the token", async () => {
    const denied: Route = (res) => { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "unauthorized", message: `bad token ${TOKEN}` } })); };
    const fake = await startFake({}, denied);
    const file = await tokenFile();
    const json = await doctor(["--server", fake.url, "--token-file", file, "--json"]);
    const human = await doctor(["--server", fake.url, "--token-file", file]);
    expect(json.code).toBe(1);
    expect(human.code).toBe(1);
    expect(status(parse(json.out), "token")).toBe("fail");
    expect(human.out).toMatch(/token .*401/u);
    // The token file is fine and the token is wrong: asking for the same command again would fail again.
    expect(parse(json.out).next).toBe(`omega doctor --server ${fake.url} --token-file <path>`);
    expect(parse(json.out).next).not.toContain(file);
    const lastLine = (text: string): string | undefined => text.split("\n").at(-2);
    expect(lastLine(human.out)).toBe(`  ✗ 1 problem: token. Fix it and re-run: omega doctor --server ${fake.url} --token-file <path>`);
    for (const text of [json.out, json.err, human.out, human.err]) expect(text).not.toContain(TOKEN);
    expect(parse(json.out).families.every((row) => row.served === null)).toBe(true);
  });

  it("a 403 on the runs probe fails the token check", async () => {
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/runs": answer(403) });
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    expect(run.code).toBe(1);
    expect(check(parse(run.out), "token")).toMatchObject({ status: "fail", detail: expect.stringContaining("HTTP 403") });
  });

  it("the token row says not checked when the runs probe has no answer", async () => {
    const reset: Route = (res) => { res.socket?.destroy(); };
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/runs": reset });
    const report = parse((await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(report.checks.filter((row) => row.id === "token")).toHaveLength(1);
    expect(check(report, "token")).toMatchObject({ status: "warn", detail: expect.stringContaining("not checked") });
    expect(family(report, "runs")).toMatchObject({ served: null, status: null });
  });

  it("no token sent is never reported as accepted or rejected", async () => {
    const missing = join(tmpdir(), "omega-doctor-no-such-token-file");
    const served = await startFake();
    const open200 = parse((await doctor(["--server", served.url, "--token-file", missing, "--json"])).out);
    expect(status(open200, "token-file")).toBe("fail");
    expect(check(open200, "token")).toMatchObject({ status: "warn", detail: expect.stringContaining("not checked") });
    expect(check(open200, "token")?.detail).not.toMatch(/accepted|rejected/u);
    for (const request of served.seen) expect(request.headers.authorization).toBeUndefined();

    const denied = await startFake({}, answer(401));
    const refused = parse((await doctor(["--server", denied.url, "--token-file", missing, "--json"])).out);
    expect(refused.checks.filter((row) => row.id === "token")).toHaveLength(1);
    for (const id of ["token", "protocol"]) expect(check(refused, id)?.detail, id).not.toMatch(/accepted|rejected/u);
  });

  it("a token file readable by others (0644) is a WARN and the exit stays 0", async () => {
    const fake = await startFake();
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(0o644), "--json"]);
    expect(run.code).toBe(0);
    expect(status(parse(run.out), "token-file")).toBe("warn");
    expect(status(parse(run.out), "token")).toBe("pass");
  });

  it("a missing token file is a FAIL and exits 1", async () => {
    const fake = await startFake();
    const run = await doctor(["--server", fake.url, "--token-file", join(tmpdir(), "omega-doctor-no-such-token-file"), "--json"]);
    expect(run.code).toBe(1);
    expect(status(parse(run.out), "token-file")).toBe("fail");
  });

  it("a FIFO token file fails the token-file check without hanging", async (context) => {
    const fifo = join(await newDir("omega-doctor-fifo-"), "token.fifo");
    try { await exec("mkfifo", [fifo], { timeout: 5_000 }); } catch (error) {
      if (ownField(error as object, "code") === "ENOENT") { context.skip(); return; }
      throw error;
    }
    fifos.push(fifo);
    const fake = await startFake();
    const run = await doctor(["--server", fake.url, "--token-file", fifo, "--json"]);
    expect(run.code).toBe(1);
    expect(check(parse(run.out), "token-file")).toMatchObject({ status: "fail", detail: expect.stringContaining("not a regular file") });
  }, 5000);

  it("--server takes the token file from OMEGA_RUNS_TOKEN_FILE when --token-file is absent, names the variable, and --token-file wins", async () => {
    const fake = await startFake();
    const env = { OMEGA_RUNS_SERVER: "https://elsewhere.invalid", OMEGA_RUNS_TOKEN_FILE: await tokenFile() };
    const fromEnv = await doctor(["--server", fake.url, "--json"], env);
    expect(fromEnv.err).toBe("");
    expect(fromEnv.code).toBe(0);
    const report = parse(fromEnv.out);
    expect(report.server).toBe(fake.url);
    expect(check(report, "token-file")).toMatchObject({ status: "pass", detail: expect.stringContaining("OMEGA_RUNS_TOKEN_FILE") });
    expect(status(report, "token")).toBe("pass");
    const fromFlag = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"],
      { ...env, OMEGA_RUNS_TOKEN_FILE: join(tmpdir(), "omega-doctor-no-such-token-file") });
    expect(fromFlag.code).toBe(0);
    expect(check(parse(fromFlag.out), "token-file")?.detail).not.toContain("OMEGA_RUNS_TOKEN_FILE");
  });

  it("the token row names OMEGA_RUNS_TOKEN_FILE when the token file came from it: accepted, rejected and not checked", async () => {
    const env = { OMEGA_RUNS_TOKEN_FILE: await tokenFile() };
    const tokenDetail = async (fake: Fake, extra: string[] = []): Promise<string | undefined> =>
      check(parse((await doctor(["--server", fake.url, "--json", ...extra], env)).out), "token")?.detail;
    const served = await startFake();
    expect(await tokenDetail(served)).toMatch(/^the token is accepted: .*OMEGA_RUNS_TOKEN_FILE/u);
    const denied = await startFake({}, answer(401));
    expect(await tokenDetail(denied)).toMatch(/^the server rejected the token .*OMEGA_RUNS_TOKEN_FILE/u);
    const reset: Route = (res) => { res.socket?.destroy(); };
    const silent = await startFake({ ...SERVED_PATHS, "/studio/v1/runs": reset });
    expect(await tokenDetail(silent)).toMatch(/^not checked: .*OMEGA_RUNS_TOKEN_FILE/u);
    // From --token-file, the row names no variable.
    expect(await tokenDetail(served, ["--token-file", await tokenFile()])).not.toContain("OMEGA_RUNS_TOKEN_FILE");
  });

  it("--timeout is valid with --server when the token file comes from OMEGA_RUNS_TOKEN_FILE", async () => {
    const fake = await startFake();
    const run = await doctor(["--server", fake.url, "--timeout", "30", "--json"], { OMEGA_RUNS_TOKEN_FILE: await tokenFile() });
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(status(parse(run.out), "reachable")).toBe("pass");
  });

  it("--server with neither --token-file nor OMEGA_RUNS_TOKEN_FILE is a usage error that names both", async () => {
    const fake = await startFake();
    const run = await doctor(["--server", fake.url], { OMEGA_RUNS_SERVER: fake.url });
    expect(run.code).toBe(2);
    expect(run.err).toContain("--token-file");
    expect(run.err).toContain("OMEGA_RUNS_TOKEN_FILE");
    expect(fake.seen).toEqual([]);
  });

  it("a server without the prompts and projects routes shows them as not served via the no-route 404, and a resource 404 is not missing", async () => {
    const routes = { ...SERVED_PATHS };
    delete routes["/studio/v1/prompts"];
    delete routes["/studio/v1/projects"];
    const fake = await startFake(routes);
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    const report = parse(run.out);
    expect(run.code).toBe(0);
    expect(family(report, "prompts")).toEqual({ family: "prompts", served: false, path: "/studio/v1/prompts?limit=1", status: 404, reason: "route_404" });
    expect(family(report, "projects")).toMatchObject({ served: false, status: 404, reason: "route_404" });
    // The run share probe names an unknown run: the served route answers 404 "run not found", which is a resource 404.
    expect(family(report, "run share")).toMatchObject({ served: true, status: 404, reason: "resource_404" });
    expect(family(report, "runs")?.served).toBe(true);
  });

  it("assistants is served when /entries/{id}/presets answers the Studio entry_not_found 404", async () => {
    const fake = await startFake();
    const report = parse((await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(family(report, "assistants")).toEqual({ family: "assistants", served: true, path: "/studio/v1/entries/doctor-probe/presets", status: 404, reason: "resource_404" });
  });

  it("assistants is not on this server when only /studio/v1/entries answers and /entries/{id}/presets is the no-route 404", async () => {
    const routes: Record<string, Route> = { ...SERVED_PATHS, "/studio/v1/entries": ok({ entries: [] }) };
    delete routes["/studio/v1/entries/doctor-probe/presets"];
    const fake = await startFake(routes);
    const report = parse((await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(family(report, "assistants")).toEqual({ family: "assistants", served: false, path: "/studio/v1/entries/doctor-probe/presets", status: 404, reason: "route_404" });
  });

  it("a 404 that is not a Studio error body is unknown, never served", async () => {
    const html: Route = (res) => { res.writeHead(404, { "content-type": "text/html" }); res.end("<html>not found</html>"); };
    const routes = { ...SERVED_PATHS, "/studio/v1/prompts": html };
    const fake = await startFake(routes);
    const report = parse((await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(family(report, "prompts")).toMatchObject({ served: null, status: 404 });
  });

  it("a server that answers 200 HTML to every path is not a Studio server: exit 1, families unknown", async () => {
    const page: Route = (res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>welcome</html>"); };
    const fake = await startFake({}, page);
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    const report = parse(run.out);
    expect(run.code).toBe(1);
    expect(status(report, "protocol")).toBe("fail");
    expect(report.families.every((row) => row.served === null)).toBe(true);
    expect(fake.seen.length).toBe(1);
  });

  it("sends GET only, with no body and no Idempotency-Key", async () => {
    const fake = await startFake();
    await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    expect(fake.seen.length).toBeGreaterThanOrEqual(12);
    for (const request of fake.seen) {
      expect(request.method).toBe("GET");
      expect(request.body).toBe("");
      expect(request.headers["idempotency-key"]).toBeUndefined();
      expect(request.headers["content-length"]).toBeUndefined();
    }
  });

  it("sends the token as a bearer on every request", async () => {
    const fake = await startFake();
    await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    expect(fake.seen.length).toBe(12);
    for (const request of fake.seen) expect(request.headers.authorization, request.path).toBe(`Bearer ${TOKEN}`);
  });

  it("does not follow a redirect to another origin", async () => {
    const elsewhere = await startFake();
    const redirect: Route = (res) => { res.writeHead(302, { location: `${elsewhere.url}/studio/v1/info` }); res.end(); };
    const fake = await startFake({}, redirect);
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    expect(elsewhere.seen).toEqual([]);
    expect(run.code).toBe(1);
    expect(status(parse(run.out), "reachable")).toBe("fail");
  });

  it("a redirect on a family probe is unknown and not followed", async () => {
    const elsewhere = await startFake();
    const redirect: Route = (res) => { res.writeHead(307, { location: `${elsewhere.url}/studio/v1/datasets` }); res.end(); };
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/datasets": redirect });
    const report = parse((await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(family(report, "datasets")).toMatchObject({ served: null, status: 307 });
    expect(elsewhere.seen).toEqual([]);
  });

  it("warns when the server's Date header is more than 60 s from this clock", async () => {
    const skewed = new Date(Date.now() - 10 * 60_000).toUTCString();
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/info": ok(INFO, { date: skewed }) });
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    expect(run.code).toBe(0);
    expect(status(parse(run.out), "clock-skew")).toBe("warn");
  });

  it("a server clock ahead reads ahead of, and a Date header that is not a date is a WARN", async () => {
    const ahead = new Date(Date.now() + 10 * 60_000).toUTCString();
    const fast = await startFake({ ...SERVED_PATHS, "/studio/v1/info": ok(INFO, { date: ahead }) });
    const fastReport = parse((await doctor(["--server", fast.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(check(fastReport, "clock-skew")).toMatchObject({ status: "warn", detail: expect.stringContaining("ahead of") });
    const garbled = await startFake({ ...SERVED_PATHS, "/studio/v1/info": ok(INFO, { date: "not a date" }) });
    const garbledReport = parse((await doctor(["--server", garbled.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(check(garbledReport, "clock-skew")).toMatchObject({ status: "warn", detail: expect.stringContaining("not a date") });
  });

  it("reports the server's protocol and version, cut and masked", async () => {
    const info = { ...INFO, server: { name: "omega studio", version: `9.9.9 ${TOKEN} ${"x".repeat(500)}` } };
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/info": ok(info) });
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"]);
    const detail = parse(run.out).checks.find((row) => row.id === "protocol")!.detail;
    expect(detail).toContain("studio/1");
    expect(detail).toContain("9.9.9");
    expect(detail.length).toBeLessThan(400);
    expect(run.out).not.toContain(TOKEN);
  });
});

describe("omega doctor --server says why (UX walk 1)", () => {
  const missingToken = async (): Promise<string> => join(await newDir("omega-doctor-missing-"), "missing.token");
  const studio404 = (code: string): Route => (res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code, message: "synthetic missing" } }));
  };
  const lastLine = (text: string): string | undefined => text.split("\n").at(-2);

  it("each family row says why in plain words: served, served (the route answers; the probe entry has no presets), not on this server", async () => {
    const routes = { ...SERVED_PATHS };
    delete routes["/studio/v1/projects"];
    const fake = await startFake(routes);
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile()]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("\n    runs               ✓ served\n");
    expect(run.out).toContain("\n    assistants         ✓ served (the route answers; the probe entry has no presets)\n");
    expect(run.out).toContain("\n    projects           – not on this server\n");
    expect(run.out).toContain("\n    run share          ✓ served (the route answers; the probe run has no shares)\n");
    // No ✓ beside a 404, no internal probe id, no server error code.
    for (const text of ["→", "doctor-probe", "entry_not_found", "not_found", "(no route)"]) expect(run.out, text).not.toContain(text);
  });

  it("a resource 404 never shows the server's error code, whatever it is", async () => {
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/entries/doctor-probe/presets": studio404("Not A Code \u001b[31m") });
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile()]);
    expect(run.out).toContain("\n    assistants         ✓ served (the route answers; the probe entry has no presets)\n");
    expect(run.out).not.toContain("Not A Code");
    const plain = await startFake({ ...SERVED_PATHS, "/studio/v1/projects": studio404("project_lookup") });
    const other = await doctor(["--server", plain.url, "--token-file", await tokenFile()]);
    expect(other.out).toContain("\n    projects           ✓ served (the route answers; the probe found nothing)\n");
    expect(other.out).not.toContain("project_lookup");
  });

  it("an unknown or unusual family row names the status or the failure in its own words, with no probe path", async () => {
    const page404: Route = (res) => { res.writeHead(404, { "content-type": "text/html" }); res.end("<html>not found</html>"); };
    const moved: Route = (res) => { res.writeHead(307, { location: "/studio/v1/elsewhere" }); res.end(); };
    const reset: Route = (res) => { res.socket?.destroy(); };
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/prompts": page404, "/studio/v1/datasets": moved,
      "/studio/v1/crons": answer(500), "/studio/v1/experiments": answer(422), "/studio/v1/evaluators": reset,
      "/studio/v1/projects": answer(418), "/studio/v1/annotation-queues": answer(403) });
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile()]);
    expect(run.out).toContain("\n    crons              ? unknown (server error 500)\n");
    expect(run.out).toContain("\n    datasets           ? unknown (redirect 307, not followed)\n");
    expect(run.out).toContain("\n    experiments        ✓ served (the route answered 422)\n");
    expect(run.out).toContain("\n    prompts            ? unknown (a 404 that is not a Studio error)\n");
    expect(run.out).toContain("\n    projects           ? unknown (unexpected status 418)\n");
    expect(run.out).toContain("\n    annotation queues  ? unknown (the token was not accepted: 403)\n");
    expect(run.out).toMatch(/\n {4}evaluators {9}\? unknown \(.+\)\n/u);
    expect(run.out).not.toContain("→");
  });

  it("--json carries a top-level ok and a reason on every family row", async () => {
    const page404: Route = (res) => { res.writeHead(404, { "content-type": "text/html" }); res.end("<html>not found</html>"); };
    const moved: Route = (res) => { res.writeHead(307, { location: "/studio/v1/elsewhere" }); res.end(); };
    const reset: Route = (res) => { res.socket?.destroy(); };
    const routes: Record<string, Route> = { ...SERVED_PATHS, "/studio/v1/prompts": page404, "/studio/v1/datasets": moved,
      "/studio/v1/crons": answer(500), "/studio/v1/experiments": answer(422), "/studio/v1/evaluators": reset };
    delete routes["/studio/v1/projects"];
    const fake = await startFake(routes);
    const report = parse((await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(report.ok).toBe(true);
    expect(Object.fromEntries(report.families.map((row) => [row.family, row.reason]))).toEqual({
      runs: "answered", threads: "answered", assistants: "resource_404", crons: "server_error", datasets: "redirect",
      experiments: "validation", evaluators: "no_answer", prompts: "not_studio_404", projects: "route_404",
      "annotation queues": "answered", "run share": "resource_404"
    });
    const failed = parse((await doctor(["--server", fake.url, "--token-file", await missingToken(), "--json"])).out);
    expect(failed.ok).toBe(false);
  });

  it("with no accepted token the family table is one line: families not checked: the server needs a valid token", async () => {
    const locked = await startFake({}, answer(401));
    const infoOpen = await startFake({ "/studio/v1/info": ok(INFO) }, answer(401));
    const runs = [
      await doctor(["--server", locked.url, "--token-file", await missingToken()]),
      await doctor(["--server", locked.url, "--token-file", await tokenFile()]),
      await doctor(["--server", infoOpen.url, "--token-file", await tokenFile()])
    ];
    for (const run of runs) {
      expect(run.code).toBe(1);
      expect(run.out).toContain("\n\n  Feature families not checked: the server needs a valid token\n\n");
      expect(run.out).not.toContain("? unknown");
      expect(run.out).not.toContain("/studio/v1/threads");
    }
    // --json keeps every family, each with its reason.
    const json = parse((await doctor(["--server", locked.url, "--token-file", await tokenFile(), "--json"])).out);
    expect(json.families).toHaveLength(11);
    for (const row of json.families) expect(row, row.family).toMatchObject({ served: null, status: 401, reason: "unauthorized" });
  });

  it("an open server with a missing token file still prints the family table, with reasons", async () => {
    const fake = await startFake();
    const missing = await missingToken();
    const run = await doctor(["--server", fake.url, "--token-file", missing]);
    expect(run.code).toBe(1);
    expect(run.out).toContain("\n\n  Feature families\n");
    expect(run.out).not.toContain("families not checked");
    expect(run.out).toContain("\n    assistants         ✓ served (the route answers; the probe entry has no presets)\n");
    // The token file is the problem, so the re-run line does not repeat its bad path.
    expect(lastLine(run.out)).toBe(`  ✗ 1 problem: token-file. Fix it and re-run: omega doctor --server ${fake.url} --token-file <path>`);
  });

  it("a server that cannot be reached collapses the family table to one line", async () => {
    const fake = await startFake();
    await new Promise<void>((done) => { servers[0]!.close(() => done()); servers[0]!.closeAllConnections(); });
    const run = await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--timeout", "2"]);
    expect(run.code).toBe(1);
    expect(run.out).toContain("\n\n  Feature families not checked: fix the problems above first\n\n");
    expect(run.out).not.toContain("? unknown");
    const json = parse((await doctor(["--server", fake.url, "--token-file", await tokenFile(), "--json", "--timeout", "2"])).out);
    for (const row of json.families) expect(row, row.family).toMatchObject({ served: null, status: null, reason: "not_checked" });
  });

  it("the token-file failure names the path and the reason: no such file, permission denied, mode", async () => {
    const fake = await startFake();
    const detail = async (args: string[], env: Record<string, string> = {}): Promise<string | undefined> =>
      check(parse((await doctor(["--server", fake.url, ...args, "--json"], env)).out), "token-file")?.detail;
    const missing = await missingToken();
    expect(await detail(["--token-file", missing])).toBe(`cannot read ${missing}: no such file · fix: ` +
      "pass --token-file with the token file the server wrote (omega serve prints its path at start)");
    expect(await detail([], { OMEGA_RUNS_TOKEN_FILE: missing })).toBe(`cannot read ${missing} (from OMEGA_RUNS_TOKEN_FILE): no such file · fix: ` +
      "pass --token-file with the token file the server wrote (omega serve prints its path at start)");
    const shared = await tokenFile(0o644);
    expect(await detail(["--token-file", shared])).toBe(`the token file ${shared} is readable by others (mode 644) · fix: chmod 600 ${shared}`);
    // root reads a mode-000 file, so the permission case runs only for another user.
    if (process.getuid?.() !== 0) {
      const locked = await tokenFile(0o000);
      expect(await detail(["--token-file", locked])).toBe(`cannot read ${locked}: permission denied · fix: ` +
        "run as the user who owns the file, or pass a token file you can read");
    }
  });

  it("the failure footer counts the problems and its re-run line puts <path> where the token file is the problem", async () => {
    const page: Route = (res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>welcome</html>"); };
    const fake = await startFake({}, page);
    const missing = await missingToken();
    const run = await doctor(["--server", fake.url, "--token-file", missing]);
    expect(run.code).toBe(1);
    expect(lastLine(run.out)).toBe(`  ✗ 2 problems: token-file, protocol. Fix them and re-run: omega doctor --server ${fake.url} --token-file <path>`);
    // From OMEGA_RUNS_TOKEN_FILE, the variable points at the bad file too: the re-run line asks for a path instead.
    const fromEnv = await doctor(["--server", fake.url], { OMEGA_RUNS_TOKEN_FILE: missing });
    expect(lastLine(fromEnv.out)).toBe(`  ✗ 2 problems: token-file, protocol. Fix them and re-run: omega doctor --server ${fake.url} --token-file <path>`);
    // --json keeps the connection as given.
    expect(parse((await doctor(["--server", fake.url, "--token-file", missing, "--json"])).out).next)
      .toBe(`omega doctor --server ${fake.url} --token-file <path>`);
  });

  it("guard: when the token file is not the problem, the re-run line keeps its real path or variable", async () => {
    const page: Route = (res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>welcome</html>"); };
    const fake = await startFake({}, page);
    const file = await tokenFile();
    const run = await doctor(["--server", fake.url, "--token-file", file]);
    expect(run.code).toBe(1);
    expect(lastLine(run.out)).toBe(`  ✗ 1 problem: protocol. Fix it and re-run: omega doctor --server ${fake.url} --token-file ${file}`);
    const fromEnv = await doctor(["--server", fake.url], { OMEGA_RUNS_TOKEN_FILE: file });
    expect(lastLine(fromEnv.out)).toBe(`  ✗ 1 problem: protocol. Fix it and re-run: omega doctor --server ${fake.url} --token-file "$OMEGA_RUNS_TOKEN_FILE"`);
  });

  it("the human token-file row is short: the cause, then the path, with the fix on its own line", async () => {
    const fake = await startFake();
    const missing = await missingToken();
    const human = async (args: string[], env: Record<string, string> = {}): Promise<string> => (await doctor(["--server", fake.url, ...args], env)).out;
    expect(await human(["--token-file", missing])).toContain(`\n  ✗ token-file · no such file: ${missing}\n` +
      "      fix: pass --token-file with the token file the server wrote (omega serve prints its path at start)\n");
    expect(await human([], { OMEGA_RUNS_TOKEN_FILE: missing })).toContain(`\n  ✗ token-file · no such file: ${missing} (from OMEGA_RUNS_TOKEN_FILE)\n` +
      "      fix: pass --token-file with the token file the server wrote (omega serve prints its path at start)\n");
    const file = await tokenFile();
    expect(await human(["--token-file", file])).toContain(`\n  ✓ token-file · private: ${file}\n  ✓ token · `);
    const shared = await tokenFile(0o644);
    expect(await human(["--token-file", shared])).toContain(`\n  ▲ token-file · readable by others (mode 644): ${shared}\n      fix: chmod 600 ${shared}\n`);
    const short = await tokenFile(0o600, "short\n");
    expect(await human(["--token-file", short])).toContain(`\n  ✗ token-file · holds no bearer token of 20 or more characters: ${short}\n` +
      "      fix: write the server's token to the file\n");
    const dir = await newDir("omega-doctor-dir-");
    expect(await human(["--token-file", dir])).toContain(`\n  ✗ token-file · not a regular file: ${dir}\n      fix: pass a token file that is a regular file holding the bearer token\n`);
    if (process.getuid?.() !== 0) {
      const locked = await tokenFile(0o000);
      expect(await human(["--token-file", locked])).toContain(`\n  ✗ token-file · permission denied: ${locked}\n` +
        "      fix: run as the user who owns the file, or pass a token file you can read\n");
    }
    // The walk's 88-character token file path keeps the failing row within 120 characters.
    // A segmented, synthetic path (no long single run a display mask could shorten), printed whole.
    const walkPath = "/home/nobody/Documents/projects/code/core/omega/.omega/uxwalk2-00000/missing-walk2.token";
    expect(walkPath.length).toBe(88);
    const walk = await human(["--token-file", walkPath]);
    expect(walk).toContain(`\n  ✗ token-file · no such file: ${walkPath}\n      fix: `);
    for (const line of walk.split("\n").filter((text) => text.includes("token-file ·") || text.includes("fix: "))) {
      expect(line.length, line).toBeLessThanOrEqual(120);
    }
  });

  it("after all good, one Next: line suggests omega runs list with the same connection", async () => {
    const fake = await startFake();
    const file = await tokenFile();
    const run = await doctor(["--server", fake.url, "--token-file", file]);
    expect(run.code).toBe(0);
    expect(run.out.endsWith(`\n  ✓ all good\n  Next: omega runs list --server ${fake.url} --token-file ${file}\n`)).toBe(true);
    // Warnings are not all good: no "Next: omega runs list" line. A warning whose fix is a runnable command names it instead.
    const warned = await doctor(["--server", fake.url, "--token-file", await tokenFile(0o644)]);
    expect(warned.out).not.toContain("Next: omega runs list");
    expect(warned.out).toMatch(/▲ 1 warning: token-file\. Next: chmod 600 \S+\n$/);
  });

  it("a server clock within the same second reads in sync (0 s)", async () => {
    const date = "Sat, 21 Nov 2026 10:00:00 GMT";
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/info": ok(INFO, { date }) });
    const file = await tokenFile();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(date) + 300);
    try {
      const run = await doctor(["--server", fake.url, "--token-file", file]);
      expect(run.out).toContain("\n  ✓ clock-skew · in sync (0 s)\n");
      const report = parse((await doctor(["--server", fake.url, "--token-file", file, "--json"])).out);
      expect(check(report, "clock-skew")).toEqual({ id: "clock-skew", status: "pass", detail: "in sync (0 s)", fix: null });
    } finally { now.mockRestore(); }
  });

  it("--json carries each check's fix, the problem count and the next command, as the human output prints them", async () => {
    // Every check row: the JSON detail ends with ` · fix: <fix>` when fix is set. The human line is `<glyph> <id> · <detail>`,
    // except the token-file row, which is shorter and prints its fix on its own `fix:` line.
    const fixesMatchDetails = (report: JsonReport, human: string): void => {
      for (const row of report.checks) {
        if (row.fix === null) expect(row.detail, row.id).not.toContain(" · fix: ");
        else expect(row.detail.endsWith(` · fix: ${row.fix}`), row.id).toBe(true);
        if (row.id === "token-file") {
          expect(human, row.id).toContain(" token-file · ");
          if (row.fix !== null) expect(human, row.id).toContain(`\n      fix: ${row.fix}\n`);
          continue;
        }
        // Two separate runs: the reachable latency and the clock skew are live readings, so compare those rows digit-free.
        const live = row.id === "reachable" || row.id === "clock-skew";
        const norm = (text: string): string => (live ? text.replace(/\d+/g, "N") : text);
        expect(norm(human), row.id).toContain(norm(` ${row.id} · ${row.detail}\n`));
      }
    };
    const lastLine = (text: string): string | undefined => text.split("\n").at(-2);

    const date = "Sat, 21 Nov 2026 10:00:00 GMT";
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(date) + 300);
    try {
      // All good: problems 0, every fix null, next is the human Next: command.
      const served = await startFake({ ...SERVED_PATHS, "/studio/v1/info": ok(INFO, { date }) });
      const file = await tokenFile();
      const good = parse((await doctor(["--server", served.url, "--token-file", file, "--json"])).out);
      const goodHuman = (await doctor(["--server", served.url, "--token-file", file])).out;
      expect(good.problems).toBe(0);
      expect(good.next).toBe(`omega runs list --server ${served.url} --token-file ${file}`);
      expect(lastLine(goodHuman)).toBe(`  Next: ${good.next!}`);
      for (const row of good.checks) expect(row.fix, row.id).toBeNull();
      fixesMatchDetails(good, goodHuman);

      // Problems: the count and the checks' fixes the human footer and rows print; next is the re-run command.
      const page: Route = (res) => { res.writeHead(200, { "content-type": "text/html", date }); res.end("<html>welcome</html>"); };
      const notStudio = await startFake({}, page);
      const missing = join(await newDir("omega-doctor-missing-"), "missing.token");
      const bad = parse((await doctor(["--server", notStudio.url, "--token-file", missing, "--json"])).out);
      const badHuman = (await doctor(["--server", notStudio.url, "--token-file", missing])).out;
      expect(bad.ok).toBe(false);
      expect(bad.problems).toBe(2);
      expect(bad.next).toBe(`omega doctor --server ${notStudio.url} --token-file <path>`);
      expect(bad.next).not.toContain(missing);
      // The human re-run line and --json next both put <path> for the bad token file, never the path that failed.
      expect(lastLine(badHuman)).toBe(`  ✗ 2 problems: token-file, protocol. Fix them and re-run: omega doctor --server ${notStudio.url} --token-file <path>`);
      expect(check(bad, "token-file")?.fix).toBe("pass --token-file with the token file the server wrote (omega serve prints its path at start)");
      expect(check(bad, "protocol")?.fix).toBe("check that the URL is a Studio server");
      expect(check(bad, "url")?.fix).toBeNull();
      fixesMatchDetails(bad, badHuman);

      // From OMEGA_RUNS_TOKEN_FILE with a bad file, next asks for a path too: the variable points at the bad file.
      const fromEnv = parse((await doctor(["--server", notStudio.url, "--json"], { OMEGA_RUNS_TOKEN_FILE: missing })).out);
      expect(fromEnv.next).toBe(`omega doctor --server ${notStudio.url} --token-file <path>`);

      // Warnings alone: problems 0, the warning's fix, and next null; the human footer names the warning and its runnable fix.
      const shared = await tokenFile(0o644);
      const warned = parse((await doctor(["--server", served.url, "--token-file", shared, "--json"])).out);
      const warnedHuman = (await doctor(["--server", served.url, "--token-file", shared])).out;
      expect(warned.ok).toBe(true);
      expect(warned.problems).toBe(0);
      expect(warned.next).toBeNull();
      expect(check(warned, "token-file")).toMatchObject({ status: "warn", fix: `chmod 600 ${shared}` });
      expect(lastLine(warnedHuman)).toBe(`  ▲ 1 warning: token-file. Next: chmod 600 ${shared}`);
      fixesMatchDetails(warned, warnedHuman);
    } finally { now.mockRestore(); }
  });

  it("--server with no token file names --token-file first and OMEGA_RUNS_TOKEN_FILE as the environment alternative", async () => {
    const fake = await startFake();
    const run = await doctor(["--server", fake.url]);
    expect(run.code).toBe(2);
    expect(run.err).toBe(`omega doctor: --server needs a token: pass --token-file <path> (omega serve prints the path), or set OMEGA_RUNS_TOKEN_FILE.\n${USAGE}`);
    expect(fake.seen).toEqual([]);
  });
});

describe("omega doctor --server probe and failure classification", () => {
  it("classifyProbe: 2xx, 400 and 422 are served, 403 and 5xx unknown, and a Studio 404 with another message is served", () => {
    const studio404 = (code: string, message: string): string => JSON.stringify({ error: { code, message } });
    expect(serverChecks.classifyProbe(200, "")).toBe(true);
    expect(serverChecks.classifyProbe(400, "")).toBe(true);
    expect(serverChecks.classifyProbe(422, "")).toBe(true);
    expect(serverChecks.classifyProbe(403, "")).toBeNull();
    expect(serverChecks.classifyProbe(500, "")).toBeNull();
    expect(serverChecks.classifyProbe(503, "")).toBeNull();
    expect(serverChecks.classifyProbe(404, studio404("not_found", "route not found"))).toBe(false);
    expect(serverChecks.classifyProbe(404, studio404("not_found", "run not found"))).toBe(true);
    expect(serverChecks.classifyProbe(404, studio404("entry_not_found", "No entry has the id \"doctor-probe\""))).toBe(true);
    expect(serverChecks.classifyProbe(404, "<html>not found</html>")).toBeNull();
  });

  it("TLS verification and handshake codes are named TLS: <code>", () => {
    const failed = (code: string): Error => new TypeError("fetch failed", { cause: Object.assign(new Error("synthetic"), { code }) });
    for (const code of ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
      "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", "EPROTO"]) {
      expect(serverChecks.failureName(failed(code)), code).toBe(`TLS: ${code}`);
    }
    expect(serverChecks.failureName(failed("ECONNREFUSED"))).toBe("the connection was refused");
    expect(serverChecks.failureName(failed("UND_ERR_SOCKET"))).toBe("the connection failed (UND_ERR_SOCKET)");
  });
});

describe("omega doctor --server usage errors exit 2", () => {
  const cases: [string, string[]][] = [
    ["plain http to a non-loopback host", ["--server", "http://example.invalid", "--token-file", "t"]],
    ["credentials in the URL", ["--server", "https://user:pw@example.invalid", "--token-file", "t"]],
    ["not a URL", ["--server", "not a url", "--token-file", "t"]],
    ["--server without --token-file", ["--server", "https://example.invalid"]],
    ["--token-file without --server", ["--token-file", "t"]],
    ["--timeout without --server", ["--timeout", "5"]],
    ["a bad --timeout", ["--server", "https://example.invalid", "--token-file", "t", "--timeout", "0"]],
    ["a non-numeric --timeout", ["--server", "https://example.invalid", "--token-file", "t", "--timeout", "soon"]],
    ["--fix with --server", ["--server", "https://example.invalid", "--token-file", "t", "--fix"]],
    ["--server with no value", ["--server"]],
    ["a repeated --server", ["--server", "https://a.invalid", "--server", "https://b.invalid", "--token-file", "t"]]
  ];
  for (const [name, args] of cases) {
    it(name, async () => {
      const run = await doctor(args);
      expect(run.code).toBe(2);
      expect(run.err).toContain("omega doctor:");
      expect(run.err).toContain("usage: omega doctor");
      // The server options are known to doctor: the refusal names the real problem, not an unknown flag.
      expect(run.err).not.toMatch(/unknown flag|unexpected argument/u);
    });
  }
});

describe("omega doctor without --server", () => {
  const pair = async (fake: Fake): Promise<Record<string, string>> => ({ OMEGA_RUNS_SERVER: fake.url, OMEGA_RUNS_TOKEN_FILE: await tokenFile() });

  it("plain doctor with the runs env pair set is byte-identical to the local doctor and sends nothing", async () => {
    const fake = await startFake();
    const env = await pair(fake), home = await newDir("omega-doctor-home-");
    const before = await local([], env, home);
    const run = await doctor([], env, home);
    expect(run).toEqual(before);
    expect(run.out.startsWith("omega doctor — checking your setup\n")).toBe(true);
    expect(fake.seen).toEqual([]);
  });

  it("doctor --fix with the runs env pair set behaves as at BASE", async () => {
    const fake = await startFake();
    const env = await pair(fake), home = await newDir("omega-doctor-home-");
    const before = await local(["--fix"], env, home);
    const run = await doctor(["--fix"], env, home);
    expect(run).toEqual(before);
    expect(run.code).not.toBe(2);
    expect(fake.seen).toEqual([]);
  });

  it("doctor --json with the runs env pair set prints the omega-doctor-report/v1 document", async () => {
    const fake = await startFake();
    const env = await pair(fake), home = await newDir("omega-doctor-home-");
    const before = await local(["--json"], env, home);
    const run = await doctor(["--json"], env, home);
    expect(run).toEqual(before);
    expect(JSON.parse(run.out)).toHaveProperty("protocol", "omega-doctor-report/v1");
    expect(fake.seen).toEqual([]);
  });

  it("a written profile with studioServer and tokenFile adds no server checks and never supplies --server's token", async () => {
    const fake = await startFake();
    const home = await newDir("omega-doctor-profile-");
    vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("OMEGA_HOME", home); vi.stubEnv("OMEGA_PROFILE", undefined);
    vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token");
    await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: fake.url, tokenFile: file }, captureProfileRequester());
    const env = { HOME: home };
    const before = await local(["--json"], env, home);
    const run = await doctor(["--json"], env, home);
    expect(run).toEqual(before);
    expect(JSON.parse(run.out)).toHaveProperty("protocol", "omega-doctor-report/v1");
    const server = await doctor(["--server", fake.url], env, home);
    expect(server.code).toBe(2);
    expect(server.err).toContain("OMEGA_RUNS_TOKEN_FILE");
    expect(fake.seen).toEqual([]);
  });

  it("the usage line names the server options", async () => {
    const run = await doctor(["--help"]);
    expect(run.code).toBe(0);
    expect(run.out).toBe(USAGE);
  });
});

/**
 * RC walk 3 R9 follow-up: warnings alone end like the local doctor, "▲ N warning(s): <check ids>.", plus " Next: <fix>"
 * only when a warning's fix is a runnable command (it starts with chmod, omega or export). --json is unchanged: next
 * stays null on warnings alone.
 */
describe("omega doctor --server warnings-only footer names the warnings and a runnable fix", () => {
  const lastLine = (text: string): string | undefined => text.split("\n").at(-2);
  const report = (checks: serverChecks.ServerCheck[]): serverChecks.ServerReport => ({
    protocol: serverChecks.SERVER_REPORT_PROTOCOL, server: "http://127.0.0.1:1", ok: true, problems: 0, next: null, checks, families: []
  });
  const warn = (id: string, fix: string | null): serverChecks.ServerCheck => ({ id, status: "warn", detail: "synthetic", fix });
  const footer = (checks: serverChecks.ServerCheck[]): string | undefined => lastLine(serverChecks.formatServerReport(report(checks)));

  it("Next is the first warning fix that starts with an allowed command word, skipping prose fixes", () => {
    expect(footer([warn("clock-skew", "set both clocks from a time source"), warn("token", "omega login")]))
      .toBe("  ▲ 2 warnings: clock-skew, token. Next: omega login");
    expect(footer([warn("token-file", "export OMEGA_RUNS_TOKEN_FILE=/tmp/synthetic.token")]))
      .toBe("  ▲ 1 warning: token-file. Next: export OMEGA_RUNS_TOKEN_FILE=/tmp/synthetic.token");
    expect(footer([{ id: "url", status: "pass", detail: "synthetic", fix: null }, warn("token-file", "chmod 600 /tmp/synthetic.token")]))
      .toBe("  ▲ 1 warning: token-file. Next: chmod 600 /tmp/synthetic.token");
  });

  it("no Next when no warning fix is a runnable command: prose, no fix, or a word that only starts like an allowed one", () => {
    expect(footer([warn("clock-skew", "set both clocks from a time source")])).toBe("  ▲ 1 warning: clock-skew.");
    expect(footer([warn("protocol", null)])).toBe("  ▲ 1 warning: protocol.");
    expect(footer([warn("a", "omegaish thing"), warn("b", "chmodx 600 f")])).toBe("  ▲ 2 warnings: a, b.");
  });

  it("a skewed server clock alone: the footer names clock-skew with no Next, and --json next stays null", async () => {
    const skewed = new Date(Date.now() - 10 * 60_000).toUTCString();
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/info": ok(INFO, { date: skewed }) });
    const token = await tokenFile();
    const human = await doctor(["--server", fake.url, "--token-file", token]);
    expect(human.code).toBe(0);
    expect(lastLine(human.out)).toBe("  ▲ 1 warning: clock-skew.");
    const json = parse((await doctor(["--server", fake.url, "--token-file", token, "--json"])).out);
    expect(json.next).toBeNull();
    expect(check(json, "clock-skew")?.fix).toBe("set both clocks from a time source");
  });

  it("a shared token file and a skewed clock: both named in check order, Next is the chmod fix", async () => {
    const skewed = new Date(Date.now() - 10 * 60_000).toUTCString();
    const fake = await startFake({ ...SERVED_PATHS, "/studio/v1/info": ok(INFO, { date: skewed }) });
    const shared = await tokenFile(0o644);
    const human = await doctor(["--server", fake.url, "--token-file", shared]);
    expect(human.code).toBe(0);
    expect(lastLine(human.out)).toBe(`  ▲ 2 warnings: token-file, clock-skew. Next: chmod 600 ${shared}`);
  });
});
