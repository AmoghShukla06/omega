import * as fsPromises from "node:fs/promises";
import * as profileTokens from "./profile-token-file.js";
import * as runStores from "./run-stores.js";
import * as profiles from "./chat/profiles.js";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore, summarizeDurableRun } from "@omega/core";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField, regExpTest } from "./own-fields.js";

// The ESM built-in's native export cannot be spied on; retain its real implementation behind a Vitest module.
vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs/promises")>() }));

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-runs-token-0123456789", otherToken = "other-runs-token-01234567890";
// Wire fixtures follow Studio run routes; the CLI uses direct HTTP without a protocol dependency.
const row = { id: "run-1", workflowId: "workflow", status: "succeeded", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", lastCheckpointId: null, threadId: null, entryId: null };
const run = { ...row, traceId: "trace", startedAt: row.createdAt, endedAt: row.updatedAt, output: { answer: "ok" }, supersteps: 1, steps: [], checkpoints: [], lastCheckpointId: "checkpoint" };
const page = { runs: [row], total: 1, nextOffset: null };
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const root = fileURLToPath(new URL("../../../.omega/runs-server/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: { method: string | undefined; url: string; authorization: string | undefined }[] = [];
  let body: unknown, raw: string | undefined, status = 200, location = "", stalled = false;
  const server = createServer((req, res) => {
    const url = Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "";
    const method = Object.hasOwn(req, "method") ? ownField(req, "method") : undefined;
    seen.push({ method, url, authorization: Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined });
    if (stalled) return;
    res.writeHead(status, { "content-type": "application/json", ...(location ? { location } : {}) });
    res.end(raw ?? JSON.stringify(body ?? (new URL(url, "http://localhost").pathname.endsWith("/runs") ? page : run)));
  });
  servers.push(server);
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(); });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Separate sinks: a failure must leave stdout empty and put its diagnostic on stderr.
  const invoke = async (...args: string[]) => {
    let text = "", err = "";
    const io = { stdout: (chunk: string) => { text += chunk; }, stderr: (chunk: string) => { err += chunk; } };
    const code = await runsCommand(args, io); return { code, text, err };
  };
  const remote = (...args: string[]) => invoke(...args, "--server", url, "--token-file", tokenFile);
  /** As remote, on a terminal 4000 columns wide: a list row's cells are not cut. */
  const wide = async (...args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand([...args, "--server", url, "--token-file", tokenFile], { stdout: (chunk: string) => { text += chunk; }, stderr: (chunk: string) => { err += chunk; }, columns: 4000 });
    return { code, text, err };
  };
  const profile = async () => {
    createProfile({ name: "active" }); createProfile({ name: "other" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    const connection = (path = file) => setProfileConnection(process.env, "active", { studioServer: url, tokenFile: path }, captureProfileRequester());
    connection(); return { file, connection };
  };
  return { dir, tokenFile, seen, url, invoke, remote, wide, profile,
    stall: () => { stalled = true; },
    reply: (value: unknown, code = 200) => { body = value; status = code; },
    raw: (value: string) => { raw = value; }, redirect: () => { status = 302; location = `${url}/redirected`; } };
}

describe("runs remote", () => {
  it.each(["flag", "env", "profile"])("lists and gets via %s connection", async (source) => {
    const f = await fixture();
    if (source === "env") { vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile); }
    if (source === "profile") await f.profile();
    const invoke = source === "flag" ? f.remote : f.invoke;
    const list = await invoke("list", "--json"), one = await invoke("get", row.id, "--json");
    expect(list.code).toBe(0); expect(JSON.parse(list.text)).toMatchObject({ store: f.url, runs: [{ id: row.id, status: row.status }] });
    expect(one.code).toBe(0); expect(JSON.parse(one.text)).toMatchObject({ store: f.url, run: { id: row.id, traceId: run.traceId } });
    // A get also asks for the run's totals (runs-actions.test.ts covers showing and omitting them).
    expect(f.seen.length).toBe(3);
    for (const [i, path] of ["/studio/v1/runs?limit=1000", `/studio/v1/runs/${row.id}`, `/studio/v1/runs/${row.id}/totals`].entries()) {
      const request = f.seen[i]!;
      expect(request.method).toBe("GET"); expect(request.url === path).toBe(true);
      expect(request.authorization === `Bearer ${token}`).toBe(true);
    }
  });
  it("flags override environment and unknown profile does not break explicit connection", async () => {
    const f = await fixture(); vi.stubEnv("OMEGA_PROFILE", "unknown"); vi.stubEnv("OMEGA_RUNS_SERVER", "invalid"); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", "absent");
    expect((await f.remote("list")).code).toBe(0); expect(f.seen).toHaveLength(1);
  });
  it.each(["symlink", "permissions", "other", "default", "oversize", "directory", "missing"])("refuses unsafe profile token %s before request", async (kind) => {
    const f = await fixture(), p = await f.profile(); let file = p.file;
    if (kind === "symlink") { file = join(f.dir, "link"); await symlink(p.file, file); }
    if (kind === "permissions") await chmod(file, 0o644);
    if (kind === "other" || kind === "default") { file = join(profileHome(process.env, kind), "token"); await writeFile(file, token, { mode: 0o600 }); }
    if (kind === "oversize") await writeFile(file, "x".repeat(4097));
    if (kind === "directory") file = profileHome();
    if (kind === "missing") file = join(f.dir, "missing");
    p.connection(file); const result = await f.invoke("list"); expect(result.code).toBe(2); expect(result.text).toBe(""); expect(result.err).toContain("Profile token"); expect(result.err).not.toContain(file); expect(f.seen.length).toBe(0);
  });
  it.each(["flag", "env", "profile"])("refuses run-store with %s server", async (source) => {
    const f = await fixture(); if (source === "profile") await f.profile();
    if (source === "env") { vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile); }
    expect((await (source === "flag" ? f.remote : f.invoke)("list", "--run-store", join(f.dir, "local"))).code).toBe(2); expect(f.seen.length).toBe(0);
  });
  it.each([["list", "--reason", "x"], ["get", "id", "--limit", "1"], ["list", "--since", "2026-01-01"], ["list", "--offset", "1"], ["list", "--limit", "0"], ["list", "--status", "bogus"], ["list", "--json", "--json"]])("fails closed for remote usage %j", async (...args) => {
    const f = await fixture(); expect((await f.remote(...args)).code).toBe(2); expect(f.seen.length).toBe(0);
  });
  it.each([
    ["non-loopback HTTP", "http://example.invalid"], ["userinfo", "https://fixture-user-r2:fixture-pass-r2@example.invalid"],
    ["scheme", "ftp://localhost"], ["query", "https://example.invalid?"], ["fragment", "https://example.invalid#"], ["syntax", "invalid"]
  ])("refuses invalid URL (%s) before fetch", async (_kind, url) => {
    const f = await fixture(), spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
    const result = await f.invoke("list", "--server", url, "--token-file", f.tokenFile);
    expect(spy.mock.calls.length).toBe(0); expect(result.code).toBe(2); expect(result.text).toBe("");
    expect([result.text, result.err].some((out) => out.includes("fixture-user-r2") || out.includes("fixture-pass-r2") || out.includes(token))).toBe(false);
  });
  it("encodes get ids and supports a studio/v1 base prefix", async () => {
    const f = await fixture(), id = "id/with ?#%"; f.reply({ ...run, id });
    expect((await f.invoke("get", id, "--server", `${f.url}/prefix/studio/v1/`, "--token-file", f.tokenFile)).code).toBe(0);
    expect(f.seen[0]?.url).toBe(`/prefix/studio/v1/runs/${encodeURIComponent(id)}`);
  });
  it.each([false, true])("accepts long run strings below the aggregate byte cap (json=%s)", async (json) => {
    const f = await fixture(), content = "x".repeat(70000);
    f.reply({ ...run, output: { content }, steps: [{ content }] });
    const result = await f.remote("get", row.id, ...(json ? ["--json"] : []));
    expect(result.code).toBe(0);
    if (json) expect(JSON.parse(result.text).run.output.content).toBe(content);
  });
  it.each([302, 500])("refuses HTTP %i and cancels its response body", async (status) => {
    const f = await fixture(); let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.from(JSON.stringify(page))); },
      pull(controller) { controller.close(); }, // A mistaken read would get a valid page, not a shape error.
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream, {
      status, headers: status === 302 ? { location: `${f.url}/redirected` } : {}
    }));
    const result = await f.remote("list");
    expect(fetchMock.mock.calls.length).toBe(1);
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init && Object.hasOwn(init, "redirect") && ownField(init, "redirect") === "manual").toBe(true);
    expect(result.code).toBe(1); expect(cancelled).toBe(true); expect(result.text).toBe("");
    expect(result.err.trimEnd() === (status === 302 ? "error: Run redirects are refused." : "error: Run request failed.")).toBe(true);
  });
  it.each([1048576, 1048577])("enforces the aggregate UTF-8 byte cap for a valid %i-byte page", async (bytes) => {
    const f = await fixture(), json = JSON.stringify({ ...page, runs: [{ ...row, workflowId: "café" }] });
    const data = Buffer.from(json + " ".repeat(bytes - Buffer.byteLength(json)));
    expect(data.byteLength).toBe(bytes);
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(data.subarray(0, 524288)); controller.enqueue(data.subarray(524288)); controller.close();
    } });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream));
    const result = await f.remote("list");
    if (bytes === 1048576) { expect(result.code).toBe(0); expect(result.text.includes("café")).toBe(true); }
    else { expect(result.code).toBe(1); expect(result.text).toBe(""); expect(result.err.includes("exceeds 1 MiB")).toBe(true); }
  });
  it("propagates the configured timeout into a pending body read after headers and a partial body", async () => {
    const f = await fixture(), deadline = new AbortController(), bytes = Buffer.from(JSON.stringify(page));
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    let pulls = 0, aborted = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const signal = init && Object.hasOwn(init, "signal") ? ownField(init, "signal") : undefined;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () => { aborted = true; controller.error(new Error("Fixture body aborted")); }, { once: true });
        },
        pull(controller) {
          if (++pulls === 1) { controller.enqueue(bytes.subarray(0, 1)); return; }
          // No prefetch: this second pull is a pending read, not the initial fetch.
          deadline.abort();
          if (!aborted) { controller.enqueue(bytes.subarray(1)); controller.close(); }
        }
      }, { highWaterMark: 0 }), { headers: { "content-type": "application/json" } });
    });
    const result = await f.remote("list");
    expect(timeout).toHaveBeenCalledWith(30000); expect(pulls).toBe(2); expect(aborted).toBe(true);
    expect(result.code).toBe(1); expect(result.text).toBe(""); expect(result.err.includes(token)).toBe(false);
  });
  it("bounds human rows and JSON depth while allowing valid Studio waiting runs", async () => {
    const f = await fixture(); f.reply({ runs: Array.from({ length: 51 }, (_, index) => ({ ...row, id: `run-${index}`, status: "waiting" })), total: 51, nextOffset: null });
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts). The table's header is one more line.
    const result = await f.remote("list"); expect(result.code).toBe(0); expect(result.text).toContain("1 more rows; use --json."); expect(result.text.split("\n")).toHaveLength(53);
    let nested: unknown = "leaf"; for (let i = 0; i < 70; i++) nested = { nested };
    f.reply({ ...run, metadata: nested }); expect((await f.remote("get", row.id, "--json")).code).toBe(1);
  });
  it("does not accept inherited untrusted run fields", async () => {
    const f = await fixture(), previous = Object.getOwnPropertyDescriptor(Object.prototype, "workflowId");
    f.reply({ ...page, runs: [{ ...row, workflowId: undefined }] });
    try {
      Object.defineProperty(Object.prototype, "workflowId", { value: "forged", configurable: true, writable: true });
      expect((await f.remote("list")).code).toBe(1);
    } finally { if (previous) Object.defineProperty(Object.prototype, "workflowId", previous); else Reflect.deleteProperty(Object.prototype, "workflowId"); }
  });
  it("exports Studio runs as streamed JSONL or CSV", async () => {
    const f = await fixture();
    const result = await f.remote("export", "--format", "csv");
    expect(result.code).toBe(0);
    expect(result.text).toContain("source,id,status");
    expect(result.text).toContain(",run-1,succeeded,");
    expect(f.seen[0]?.url).toBe("/studio/v1/runs?limit=1000&offset=0");
  });

  it("keeps local fallback for an unknown profile and token-only environment", async () => {
    const f = await fixture(); vi.stubEnv("OMEGA_PROFILE", "unknown"); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", join(f.dir, "absent"));
    const file = join(f.dir, "empty.json");
    expect(await f.invoke("list", "--run-store", file, "--json")).toEqual({ code: 0, text: `${JSON.stringify({ store: file, runs: [] })}\n`, err: "" }); expect(f.seen.length).toBe(0);
  });
  it("preserves exact local list, get, export and mutations with no server", async () => {
    const f = await fixture(), file = join(f.dir, "local.json"), store = new FileDurableRunStore(file);
    const record = await store.create({ agent: { id: "agent", name: "Agent", instructions: "test", model: "echo" }, input: { input: "test" }, status: "queued" });
    expect(await f.invoke("list", "--run-store", file, "--json")).toEqual({ code: 0, text: `${JSON.stringify({ store: file, runs: [summarizeDurableRun(record)] })}\n`, err: "" });
    expect(await f.invoke("get", record.id, "--run-store", file, "--json")).toEqual({ code: 0, text: `${JSON.stringify({ store: file, run: summarizeDurableRun(record) })}\n`, err: "" });
    expect(await f.invoke("export", "--run-store", file)).toEqual({ code: 0, text: `${JSON.stringify(record)}\n`, err: "" });
    expect((await f.invoke("pause", record.id, "--run-store", file)).code).toBe(0); expect((await store.get(record.id))?.status).toBe("paused"); expect(f.seen.length).toBe(0);
  });
  it("rejects invalid JSON", async () => {
    const f = await fixture(); f.raw("{"); expect((await f.remote("list")).code).toBe(1);
  });
  // The fetch doubles never forward requests. In particular, a failed pairing test cannot
  // deliver even a synthetic credential to an unselected destination or dump it in a diff.
  const flagOrigin = "http://127.0.0.2:43101", envOrigin = "http://127.0.0.3:43102";
  const envToken = "fixture-env-only-012345678901";
  function refuseFetch() {
    return vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fixture request"));
  }
  function setEnvPair(url: string, file: string) {
    vi.stubEnv("OMEGA_RUNS_SERVER", url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", file);
  }
  it.each(["flag", "env", "profile"] as const)("chooses the complete %s pair over lower-ranked pairs", async (source) => {
    const f = await fixture(); await f.profile();
    const envFile = join(f.dir, "env-token");
    await writeFile(envFile, envToken, { mode: 0o600 }); await writeFile(f.tokenFile, otherToken);
    if (source !== "profile") setEnvPair(envOrigin, envFile);
    const selected = source === "flag" ? [flagOrigin, otherToken] as const : source === "env" ? [envOrigin, envToken] as const : [f.url, token] as const;
    const correct: boolean[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      correct.push(new URL(req.url).origin === selected[0] && req.headers.get("authorization") === `Bearer ${selected[1]}`);
      return Response.json(page);
    });
    const profileRead = vi.spyOn(profileTokens, "readProfileTokenFile");
    const result = await f.invoke("list", ...(source === "flag" ? ["--server", flagOrigin, "--token-file", f.tokenFile] : []));
    expect(result.code).toBe(0); expect(correct).toEqual([true]);
    expect(profileRead.mock.calls.length).toBe(source === "profile" ? 1 : 0);
  });
  const crossPairs = [
    ["flag", "env", false], ["env", "flag", false],
    ["flag", "profile", false], ["env", "profile", false],
    ["profile", "flag", false], ["profile", "env", false],
    ["flag", "profile", true], ["env", "profile", true],
  ] as const;
  it.each(crossPairs)("refuses server=%s token=%s (equal origins=%s) before reading credentials", async (server, credential, equal) => {
    const f = await fixture(), p = await f.profile(), envFile = join(f.dir, "env-token");
    await writeFile(envFile, envToken, { mode: 0o600 }); await writeFile(f.tokenFile, otherToken);
    const flags: string[] = [];
    if (server === "flag") flags.push("--server", equal ? f.url : flagOrigin);
    if (credential === "flag") flags.push("--token-file", f.tokenFile);
    if (server === "env" || (server === "flag" && credential === "env")) vi.stubEnv("OMEGA_RUNS_SERVER", equal ? f.url : envOrigin);
    if (credential === "env" || (server === "env" && credential === "flag")) vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", envFile);
    const directRead = vi.spyOn(fsPromises, "readFile"), profileRead = vi.spyOn(profileTokens, "readProfileTokenFile"), request = refuseFetch();
    const result = await f.invoke("list", ...flags);
    expect(request.mock.calls.length).toBe(0); expect(profileRead.mock.calls.length).toBe(0);
    expect(directRead.mock.calls.some(([path]) => [p.file, f.tokenFile, envFile].includes(String(path)))).toBe(false);
    expect(result.code).toBe(2); expect(result.text).toBe("");
    const labels = { flag: /--(?:server|token-file)|flags?/i, env: /OMEGA_RUNS_|environment|\benv\b/i, profile: /profile/i };
    expect(regExpTest(labels[server], result.err) && regExpTest(labels[credential], result.err)).toBe(true);
    expect([flagOrigin, envOrigin, f.url, f.dir, token, otherToken, envToken].some((value) => result.err.includes(value))).toBe(false);
  });
  it.each(["flag", "profile"])("refuses malformed bearer in readable private %s file", async (source) => {
    const f = await fixture(), file = source === "flag" ? f.tokenFile : (await f.profile()).file;
    const pieces = ["malformed-fixture-left", "malformed-fixture-right"];
    await writeFile(file, pieces.join(" ")); await chmod(file, 0o600);
    const request = refuseFetch(), result = await (source === "flag" ? f.remote : f.invoke)("list");
    expect(request.mock.calls.length).toBe(0); expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(regExpTest(/bearer/i, result.err)).toBe(true);
    expect([...pieces, file].some((value) => result.err.includes(value))).toBe(false);
  });
  it.each(["--server", "--token-file"])("identifies a genuinely trailing %s before ambient fallback", async (flag) => {
    const f = await fixture(); setEnvPair(f.url, f.tokenFile); const request = refuseFetch();
    const result = await f.invoke("list", flag);
    expect(request.mock.calls.length).toBe(0); expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(result.err.includes(flag) && regExpTest(/missing|value|required/i, result.err)).toBe(true);
  });
  it.each(["--server", "--token-file"])("refuses repeated %s independently", async (flag) => {
    const f = await fixture(), request = refuseFetch();
    const result = await f.invoke("list", "--server", f.url, "--token-file", f.tokenFile, flag, flag === "--server" ? f.url : f.tokenFile);
    expect(request.mock.calls.length).toBe(0); expect(result.code).toBe(2); expect(result.text).toBe("");
    expect(regExpTest(/repeat|duplicate|only once/i, result.err)).toBe(true);
  });
  // A search with --server is a server search (runs-search-remote.test.ts); the other local actions refuse remote flags.
  const localActions = ["search", "pause", "resume", "cancel"] as const;
  it.each(localActions.filter((action) => action !== "search"))("refuses each explicit remote flag on local-only %s before store or network I/O", async (action) => {
    const f = await fixture(), request = refuseFetch(), open = vi.spyOn(runStores, "withDurableRunStore").mockRejectedValue(new Error("unexpected store access"));
    for (const flags of [["--server", flagOrigin], ["--token-file", f.tokenFile]]) {
      const result = await f.invoke(action, ...(action === "export" ? [] : ["fixture-id"]), ...flags);
      // A lone connection flag on cancel, pause or resume is an incomplete remote pair (runs-actions.test.ts); it is refused the same way.
      expect(result.code).toBe(2); expect(result.text).toBe(""); expect(regExpTest(action === "export" ? /local.only|only list and get/i : /complete pair/i, result.err)).toBe(true);
      expect(request.mock.calls.length).toBe(0); expect(open.mock.calls.length).toBe(0);
    }
  });
  // Under the environment pair, cancel without --run-store is the remote cancel (runs-actions.test.ts RA-07).
  it.each(localActions.flatMap((action) => (["env", "profile"] as const).flatMap((source) => [false, true].map((explicitStore) => ({ action, source, explicitStore }))))
    .filter(({ action, source, explicitStore }) => !(action === "cancel" && source === "env" && !explicitStore)))
  ("runs local $action under $source with explicit store=$explicitStore", async ({ action, source, explicitStore }) => {
    const f = await fixture(), file = join(f.dir, "local.json"), store = new FileDurableRunStore(file);
    if (source === "env") setEnvPair(envOrigin, f.tokenFile); else await f.profile();
    const record = await store.create({ agent: { id: "agent", name: "Agent", instructions: "test", model: "echo" }, input: { input: "fixtureword" }, status: action === "resume" ? "paused" : "queued" });
    // Map the selected path to a disposable store, without touching the developer's default store.
    const open = vi.spyOn(runStores, "withDurableRunStore").mockImplementation(async (_path, body) => body(store));
    const request = refuseFetch();
    const positional = action === "export" ? [] : [action === "search" ? "fixtureword" : record.id];
    const result = await f.invoke(action, ...positional, ...(explicitStore ? ["--run-store", file] : []), ...(action === "export" ? [] : ["--json"]));
    expect(request.mock.calls.length).toBe(0); expect(result.code).toBe(0);
    expect(open.mock.calls.map(([path]) => path)).toEqual([explicitStore ? file : ".omega/runs.json"]);
    if (action === "export") expect(result.text === `${JSON.stringify(record)}\n`).toBe(true);
    else if (action === "search") expect(result.text.includes(record.id)).toBe(true);
    else expect((await store.get(record.id))?.status).toBe({ pause: "paused", resume: "queued", cancel: "cancelled" }[action]);
  });

  // Controlled replies only. Assert on predicates, not response text, keys, or fetch arguments:
  // the test runner must not echo a reflected bearer when a protection is removed.
  function displayReply(body: unknown, status = 200) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(body, { status }));
  }
  function parsedDisplay(text: string): unknown {
    try { return JSON.parse(text) as unknown; } catch { throw new Error("Expected one valid JSON reply."); }
  }
  function displayField(value: unknown, key: string): unknown {
    return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
  }
  function spellingFixture() {
    const stem = token.slice(0, 20), raw = `${stem}/+==`;
    return { raw, forms: [raw, encodeURIComponent(raw), `${stem}%2f%2b%3d%3d`, `${stem}%2f%2B%3D%3d`] };
  }
  function expectSafeDiagnostic(text: string) {
    expect(text.startsWith("error: ") && text.endsWith("\n")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(328); // prefix + at most 320 displayed characters + newline
    expect(regExpTest(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u, text.slice(0, -1))).toBe(false);
  }

  it("redacts each file-bearer spelling in nested JSON keys and values without changing neighbors", async () => {
    const f = await fixture(), { raw, forms } = spellingFixture(); await writeFile(f.tokenFile, raw);
    const nested = forms.map((form) => ({ [`key:${form}`]: [`left/${form}/right`, 17] }));
    displayReply({ ...run, output: { nested } });
    const result = await f.remote("get", row.id, "--json"); expect(result.code).toBe(0);
    expect(forms.some((form) => result.text.includes(form))).toBe(false);
    const values = displayField(displayField(displayField(parsedDisplay(result.text), "run"), "output"), "nested");
    expect(Array.isArray(values) && values.length === forms.length && values.every((entry) => {
      const pair = displayField(entry, "key:[redacted]");
      return Array.isArray(pair) && pair.length === 2 && pair[0] === "left/[redacted]/right" && pair[1] === 17;
    })).toBe(true);
  });
  it("redacts raw, upper, lower and mixed percent spellings in human output", async () => {
    const f = await fixture(), { raw, forms } = spellingFixture(); await writeFile(f.tokenFile, raw);
    displayReply({ ...page, runs: [{ ...row, workflowId: forms.map((form) => `left/${form}/right`).join(" ") }] });
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts). A terminal wide enough for the whole agent cell.
    const result = await f.wide("list"); expect(result.code).toBe(0);
    expect(forms.some((form) => result.text.includes(form))).toBe(false);
    expect(result.text.includes(forms.map(() => "left/[redacted]/right").join(" "))).toBe(true);
  });
  it("refuses colliding redacted JSON keys or preserves all distinct members", async () => {
    const f = await fixture(), { raw, forms } = spellingFixture(); await writeFile(f.tokenFile, raw);
    const output = { [raw]: 11, [forms[3]!]: 22, "[redacted]": 33 };
    displayReply({ ...run, output });
    const result = await f.remote("get", row.id, "--json");
    expect(forms.some((form) => result.text.includes(form))).toBe(false);
    if (result.code === 1) { expect(result.text).toBe(""); expectSafeDiagnostic(result.err); return; }
    expect(result.code).toBe(0);
    const fields = displayField(displayField(parsedDisplay(result.text), "run"), "output");
    expect(fields !== null && typeof fields === "object" && !Array.isArray(fields) && Object.keys(fields).length === 3
      && displayField(fields, "[redacted]") === 33 && Object.values(fields).includes(11) && Object.values(fields).includes(22)).toBe(true);
  });
  it("preserves unrelated numbers while masking a numeric bearer even after JSON changes its spelling", async () => {
    const f = await fixture(), numeric = `1${"0".repeat(21)}`; await writeFile(f.tokenFile, numeric);
    displayReply({ ...run, output: { answer: 42, numeric: Number(numeric) }, metadata: { count: 3 } });
    const result = await f.remote("get", row.id, "--json"); expect(result.code).toBe(0);
    const detail = displayField(parsedDisplay(result.text), "run"), output = displayField(detail, "output");
    expect(displayField(output, "numeric") === "[redacted]" && displayField(output, "answer") === 42
      && displayField(displayField(detail, "metadata"), "count") === 3).toBe(true);
  });
  it("masks a registered passphrase before normalizing controls on an uncut row", async () => {
    const f = await fixture(), pieces = ["fixture-left-part", "fixture-right-part"];
    const phrase = pieces.join("\u001b"); vi.stubEnv("FIXTURE_PASSPHRASE", phrase);
    displayReply({ ...page, runs: [{ ...row, workflowId: `before:${phrase}:after` }] });
    const result = await f.remote("list"); expect(result.code).toBe(0);
    expect(pieces.some((piece) => result.text.includes(piece))).toBe(false);
    expect(result.text.includes("before:[redacted]:after")).toBe(true);
  });
  it("masks a straddling bearer before the table cutoff, with no visible prefix or raw controls", async () => {
    const f = await fixture();
    // The id is the first column: the unmasked cut at 320 would retain 12 bearer characters.
    displayReply({ ...page, runs: [{ ...row, id: `a\u001b\u202e${"x".repeat(305)}${token}${"x".repeat(1000)}` }] });
    const result = await f.remote("list"); expect(result.code).toBe(0);
    expect(result.text.includes(token.slice(0, 9))).toBe(false);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts). The row shows the masked id's short form.
    expect(result.text.split("\n")[1]!.startsWith("a  xxxxx  ")).toBe(true);
    expect(result.text.endsWith("\n") && result.text.length <= 321).toBe(true);
    // The header and the row are two lines: each line holds no raw control.
    expect(result.text.slice(0, -1).split("\n").some((line) => regExpTest(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u, line))).toBe(false);
  });
  it("escapes every C0, DEL, C1, bidi control and line separator in JSON keys and values without losing data", async () => {
    const f = await fixture();
    const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
    const controls = String.fromCharCode(...range(0, 31), ...range(127, 159), 0x061c, 0x200e, 0x200f,
      0x2028, 0x2029, ...range(0x202a, 0x202e), ...range(0x2066, 0x2069));
    const key = `key${controls}`, value = `value${controls}`; displayReply({ ...run, output: { [key]: value } });
    const result = await f.remote("get", row.id, "--json"); expect(result.code).toBe(0);
    expect(result.text.endsWith("\n")).toBe(true);
    expect(regExpTest(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u, result.text.slice(0, -1))).toBe(false);
    expect(displayField(displayField(displayField(parsedDisplay(result.text), "run"), "output"), key) === value).toBe(true);
  });
  it("keeps a reflected server error bounded, value-free and on one terminal line", async () => {
    const f = await fixture(), { raw, forms } = spellingFixture(); await writeFile(f.tokenFile, raw);
    const reflected = `${forms.join(" ")}\r\n\u001b\u0085\u200f\u2029\u2067${"z".repeat(2000)}`;
    displayReply({ error: { code: raw, message: reflected } }, 500);
    const result = await f.remote("list"); expect(result.code).toBe(1); expect(result.text).toBe("");
    expect(forms.some((form) => result.err.includes(form))).toBe(false);
    expectSafeDiagnostic(result.err);
  });

  it("requests a bounded default page and identifies a partial list in machine output", async () => {
    const f = await fixture(), rows = Array.from({ length: 1000 }, (_, index) => ({ ...row, id: `run-${index}` }));
    const request = displayReply({ runs: rows, total: 1001, nextOffset: 1000 });
    const result = await f.remote("list", "--json"); expect(result.code).toBe(0);
    expect(request.mock.calls.length).toBe(1);
    expect(new URL(String(request.mock.calls[0]?.[0])).searchParams.get("limit") === "1000").toBe(true);
    const resultPage = parsedDisplay(result.text), shown = displayField(resultPage, "runs");
    expect(Array.isArray(shown) && shown.length === rows.length && shown.every((entry, index) => displayField(entry, "id") === rows[index]?.id)).toBe(true);
    expect(displayField(resultPage, "total") === 1001 && displayField(resultPage, "nextOffset") === 1000).toBe(true);
  });
  it("passes status and limit to Studio but emits only the requested first row", async () => {
    const f = await fixture(), timeout = vi.spyOn(AbortSignal, "timeout");
    const request = displayReply({ runs: [row, { ...row, id: "second-row" }], total: 2, nextOffset: null });
    const result = await f.remote("list", "--status", "succeeded", "--limit", "1", "--json"); expect(result.code).toBe(0);
    expect(request.mock.calls.length).toBe(1);
    const params = new URL(String(request.mock.calls[0]?.[0])).searchParams;
    expect(params.get("status") === "succeeded" && params.get("limit") === "1").toBe(true);
    expect(timeout).toHaveBeenCalledWith(30_000);
    const shown = displayField(parsedDisplay(result.text), "runs");
    expect(Array.isArray(shown) && shown.length === 1 && displayField(shown[0], "id") === row.id).toBe(true);
  });
  it.each(["above maximum", "fractional"])("rejects a %s limit before fetch", async (kind) => {
    const f = await fixture(), request = displayReply(page);
    const result = await f.remote("list", "--limit", kind === "fractional" ? "1.5" : "1001");
    expect(result.code).toBe(2); expect(result.text).toBe(""); expect(result.err.includes("--limit")).toBe(true); expect(request.mock.calls.length).toBe(0);
  });
  it.each(["row field", "row status", "total", "nextOffset", "row count"])("independently validates page %s", async (kind) => {
    const f = await fixture();
    const body = kind === "row field" ? { ...page, runs: [{ ...row, workflowId: null }] }
      : kind === "row status" ? { ...page, runs: [{ ...row, status: "unknown" }] }
      : kind === "total" ? { ...page, total: -1 }
      : kind === "nextOffset" ? { ...page, nextOffset: 0.5 }
      : { ...page, total: 1001, runs: Array.from({ length: 1001 }, (_, i) => ({ ...row, id: `run-${i}` })) };
    displayReply(body);
    const result = await f.remote("list", "--json"); expect(result.code).toBe(1);
    expect(result.text).toBe(""); expect(result.err.includes("Invalid run response.")).toBe(true);
  });
  it.each(["id mismatch", "missing output", "non-array steps"])("independently validates detail: %s", async (kind) => {
    const f = await fixture();
    const body = { ...run }; // JSON.stringify omits undefined; the other required fields stay intact.
    displayReply(kind === "id mismatch" ? { ...body, id: "different" } : kind === "missing output" ? { ...body, output: undefined } : { ...body, steps: {} });
    const result = await f.remote("get", row.id, "--json"); expect(result.code).toBe(1);
    expect(result.text).toBe(""); expect(result.err.includes("Invalid run response.")).toBe(true);
  });

  // r3 review: output, URL, stream, pagination, tier-order and help repairs.
  it.each(["\u0001", "\u0085"])("withholds JSON whose serialization would spell the bearer through an escape (%j)", async (control) => {
    const f = await fixture(), escaped = `u${control.charCodeAt(0).toString(16).padStart(4, "0")}`, tail = "fixture-escape-bearer-0123";
    await writeFile(f.tokenFile, `${escaped}${tail}`);
    displayReply({ ...run, output: { answer: `${control}${tail}` } });
    const result = await f.remote("get", row.id, "--json");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    expect(result.err.includes(tail)).toBe(false); expectSafeDiagnostic(result.err);
  });
  it.each([false, true])("redacts every mixed literal/percent spelling of ~ + / = (json=%s)", async (json) => {
    const f = await fixture(), stem = token.slice(0, 20), raw = `${stem}~+/=`;
    await writeFile(f.tokenFile, raw);
    const forms = [raw, `${stem}%7E%2B%2F%3D`, `${stem}%7e%2b%2f%3d`, `${stem}%7e+%2F=`, `${stem}~%2b/%3D`];
    displayReply({ ...page, runs: [{ ...row, workflowId: forms.map((form) => `<${form}>`).join(" ") }] });
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts). A terminal wide enough for the whole agent cell.
    const result = await f.wide("list", ...(json ? ["--json"] : []));
    expect(result.code).toBe(0); expect(result.err).toBe("");
    expect(result.text.includes(stem)).toBe(false);
    expect(result.text.includes(forms.map(() => "<[redacted]>").join(" "))).toBe(true);
  });
  it("refuses JSON output over 1 MiB after escaping, writing nothing to stdout", async () => {
    const f = await fixture(); displayReply({ ...run, output: { answer: "\u0085".repeat(300000) } });
    const result = await f.remote("get", row.id, "--json");
    expect(result.code).toBe(1); expect(result.text).toBe(""); expect(result.err.includes("1 MiB")).toBe(true);
  });
  it.each([
    ["backslash userinfo", "http://127.0.0.1\\@evil.invalid"], ["space in host", "https://a b.com"],
    ["empty userinfo", "http://@127.0.0.1"], ["shortened IPv4", "http://127.1"], ["hex IPv4", "http://0x7f.0.0.1"],
    ["missing authority slash", "http:/127.0.0.1"], ["extra authority slash", "http:///127.0.0.1"],
    ["empty port", "http://127.0.0.1:"], ["default port", "https://example.invalid:443"],
    ["percent host", "https://exa%6Dple.invalid"], ["tab", "https://example.invalid\t/"]
  ])("refuses a server URL the parser would repair (%s) before reading the token or fetching", async (_kind, url) => {
    const f = await fixture(), request = refuseFetch(), directRead = vi.spyOn(fsPromises, "readFile");
    const result = await f.invoke("list", "--json", "--server", url, "--token-file", f.tokenFile);
    expect(request.mock.calls.length).toBe(0); expect(directRead.mock.calls.length).toBe(0);
    expect(result.code).toBe(2); expect(result.text).toBe(""); expect(regExpTest(/server/i, result.err)).toBe(true);
  });
  it("accepts a loopback authority that differs only in case", async () => {
    const f = await fixture(), request = displayReply(page);
    const result = await f.invoke("list", "--server", f.url.replace("http://", "HTTP://"), "--token-file", f.tokenFile);
    expect(result.code).toBe(0); expect(request.mock.calls.length).toBe(1);
    const upper = await f.invoke("list", "--server", "http://LOCALHOST:9", "--token-file", f.tokenFile);
    expect(upper.code).toBe(0); expect(request.mock.calls.length).toBe(2);
  });
  it.each([
    ["usage", ["list", "--json", "--limit", "0"], 2], ["transport", ["list", "--json"], 1],
    ["invalid response", ["get", "run-1", "--json"], 1], ["human usage", ["list", "--status", "bogus"], 2]
  ] as const)("writes %s failures to stderr with empty stdout through public dispatch", async (kind, args, code) => {
    const f = await fixture();
    if (kind === "transport") displayReply({ error: "down" }, 503); else displayReply({ ...run, id: "other" });
    const result = await f.remote(...args);
    expect(result.code).toBe(code); expect(result.text).toBe("");
    expect(result.err.startsWith("error: ") && result.err.endsWith("\n")).toBe(true);
  });
  it.each([
    ["total below rows", { runs: [row, { ...row, id: "run-2" }], total: 1, nextOffset: null }],
    ["non-advancing cursor", { runs: [row], total: 2, nextOffset: 0 }],
    ["cursor past the omitted row", { runs: [row], total: 3, nextOffset: 2 }],
    ["cursor beyond total", { runs: [row], total: 2, nextOffset: 5 }],
    ["null despite remaining rows", { runs: [row], total: 2, nextOffset: null }],
    ["cursor on a complete page", { runs: [row], total: 1, nextOffset: 1 }],
    ["empty page with a total", { runs: [], total: 3, nextOffset: 0 }]
  ])("rejects inconsistent pagination: %s", async (_kind, body) => {
    const f = await fixture(); displayReply(body);
    for (const json of [true, false]) {
      const result = await f.remote("list", ...(json ? ["--json"] : []));
      expect(result.code).toBe(1); expect(result.text).toBe(""); expect(result.err.includes("Invalid run response.")).toBe(true);
    }
  });
  it("accepts a consistent partial page and shows the continuation from the first omitted row", async () => {
    const f = await fixture(); displayReply({ runs: [row, { ...row, id: "run-2" }], total: 5, nextOffset: 2 });
    const json = await f.remote("list", "--json", "--limit", "1");
    expect(json.code).toBe(0);
    const parsed = parsedDisplay(json.text);
    expect(displayField(parsed, "total") === 5 && displayField(parsed, "nextOffset") === 1).toBe(true);
    displayReply({ runs: [row, { ...row, id: "run-2" }], total: 2, nextOffset: null });
    const human = await f.remote("list", "--limit", "1");
    expect(human.code).toBe(0); expect(human.text.includes("More runs are available")).toBe(true);
  });
  it.each([
    ["server flag only", ["--server", "http://127.0.0.2:43101"], {}],
    ["token-file flag only", ["--token-file", "TOKEN"], {}],
    ["environment server only", [], { OMEGA_RUNS_SERVER: "http://127.0.0.3:43102" }],
    ["server flag with environment token", ["--server", "http://127.0.0.2:43101"], { OMEGA_RUNS_TOKEN_FILE: "TOKEN" }]
  ] as const)("refuses a partial tier (%s) before reading the profile registry", async (_kind, flags, environment) => {
    const f = await fixture(); await f.profile();
    for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value === "TOKEN" ? f.tokenFile : value);
    const registry = [vi.spyOn(profiles, "loadProfileRegistry"), vi.spyOn(profiles, "profileConnection"), vi.spyOn(profiles, "captureProfileRequester")];
    const request = refuseFetch(), directRead = vi.spyOn(fsPromises, "readFile");
    const result = await f.invoke("list", "--json", ...flags.map((value) => value === "TOKEN" ? f.tokenFile : value));
    expect(registry.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
    expect(request.mock.calls.length).toBe(0); expect(directRead.mock.calls.length).toBe(0);
    expect(result.code).toBe(2); expect(result.text).toBe(""); expect(result.err.startsWith("error: ")).toBe(true);
  });
  it("shows remote synopses with the credential flags grouped and connection prose in notes", async () => {
    const remoteLines = RUNS_COMMAND_USAGE.filter((line) => line.includes("--server") && !regExpTest(/^omega runs (memory|feedback|evaluate|evaluations|to-dataset|state|checkpoints|fork|cost|stats) /, line));
    expect(remoteLines).toEqual([
      "omega runs search <query> (--server <url> --token-file <path> | --remote) [--limit <n>] [--max-scan <n>] [--concurrency <n>] [--json | --csv | --ids] [--explain] [--timeout <s>]",
      "omega runs list [--server <url> --token-file <path> [--project-auth-file <path>]] [--limit <n>] [--status <s>] [--json]",
      "omega runs list --filter '<expr>' [--status <s>] [--limit <n>] [--max-scan <n>] [--concurrency <n>] [--timeout <s>] [--json | --ids] [--server <url> --token-file <path> [--project-auth-file <path>]]",
      "omega runs get <runId> [--server <url> --token-file <path> [--project-auth-file <path>]] [--json]",
      "omega runs create --entry <id> [--input <json> | --input-file <path>] [--after-seconds <int>] [--thread <id>] [--idempotency-key <key>] [--wait [--timeout <s>]] [--json] [--server <url> --token-file <path> [--project-auth-file <path>]]",
      "omega runs join <runId> [--timeout <s>] [--json] [--server <url> --token-file <path> [--project-auth-file <path>]]",
      "omega runs stream <runId> [--max-events <n>] [--json] [--server <url> --token-file <path> [--project-auth-file <path>]]",
      "omega runs cancel <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]",
      "omega runs pause <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]",
      "omega runs resume <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]",
      "omega runs steer <runId> \"<message>\" --server <url> --token-file <path> [--project-auth-file <path>] [--json]",
      "omega runs rerun <runId> [--idempotency-key <key>] [--json] [--server <url> --token-file <path> [--project-auth-file <path>]]",
      "omega runs watch [--status <s>…] [--agent <entry id>] [--interval <s>] [--until <s> | --once] [--json] [--fail-on <failed|cancelled|stalled>…] [--stall-after <s>] [--timeout <s>] [--server <url> --token-file <path>]",
      "omega runs diff <runA> <runB> [--json] [--max-steps <n>] [--show-io] [--timeout <s>] [--server <url> --token-file <path>]",
      "omega runs compare <runId> --model <id> [--model <id>…] [--repeat <n>] [--max-steps <n>] [--json] [--show-io] [--timeout <s>] [--idempotency-key-prefix <k>] [--server <url> --token-file <path>]"
    ]);
    let help = ""; expect(await runsCommand(["help"], { stdout: (chunk) => { help += chunk; } })).toBe(0);
    for (const line of remoteLines) expect(help.includes(`${line}\n`)).toBe(true);
    expect(help.includes("OMEGA_RUNS_SERVER") && help.includes("OMEGA_RUNS_TOKEN_FILE") && regExpTest(/matched/i, help)).toBe(true);
  });

});

describe("runs remote: get shows the answer", () => {
  const answerLine = (text: string) => text.split("\n").filter((line) => line.startsWith("answer: "));
  it("shows a succeeded run's string output on one answer line", async () => {
    const f = await fixture(); f.reply({ ...run, output: "forty two" });
    const result = await f.remote("get", row.id);
    expect(result.code, result.err).toBe(0);
    expect(answerLine(result.text)).toEqual(["answer: forty two"]);
  });
  it("shows a succeeded run's structured output as one line of JSON", async () => {
    const f = await fixture(); f.reply({ ...run, output: { answer: "ok" } });
    const result = await f.remote("get", row.id);
    expect(answerLine(result.text)).toEqual(['answer: {"answer":"ok"}']);
  });
  it("cuts a long answer to one line of at most 200 characters", async () => {
    const f = await fixture(); f.reply({ ...run, output: `first line\n${"x".repeat(500)}` });
    const result = await f.remote("get", row.id);
    const lines = answerLine(result.text);
    expect(lines.length).toBe(1);
    expect(lines[0]!.length).toBeLessThanOrEqual(200);
    expect(lines[0]!.startsWith("answer: first line x")).toBe(true);
    expect(lines[0]!.endsWith("…")).toBe(true);
  });
  it("marks no cut on an answer that fits", async () => {
    const f = await fixture(); f.reply({ ...run, output: "y".repeat(190) });
    const lines = answerLine((await f.remote("get", row.id)).text);
    expect(lines).toEqual([`answer: ${"y".repeat(190)}`]);
  });
  it("masks a key that straddles the cut", async () => {
    // The token crosses the raw 200-character cut; the text after it keeps the line over 200 once the token is masked
    // (a mask is shorter than the token), so the line is still cut, after masking.
    const f = await fixture(); f.reply({ ...run, output: `${"z".repeat(170)}${token}${"w".repeat(100)}` });
    const result = await f.remote("get", row.id);
    expect(result.text.includes(token)).toBe(false);
    expect(result.text.includes(token.slice(0, 12))).toBe(false);
    const lines = answerLine(result.text);
    expect(lines[0]!.length).toBeLessThanOrEqual(200);
    expect(lines[0]!.endsWith("…")).toBe(true);
  });
  it("masks the bearer token in the answer", async () => {
    const f = await fixture(); f.reply({ ...run, output: `the key is ${token}` });
    const result = await f.remote("get", row.id);
    expect(result.text.includes(token)).toBe(false);
    expect(answerLine(result.text)).toEqual(["answer: the key is [redacted]"]);
  });
  it.each(["failed", "running", "queued", "cancelled"])("shows no answer line for a %s run", async (status) => {
    const f = await fixture(); f.reply({ ...run, status, output: "partial" });
    const result = await f.remote("get", row.id);
    expect(answerLine(result.text)).toEqual([]);
  });
  it("shows no answer line for a succeeded run with no output", async () => {
    const f = await fixture(); f.reply({ ...run, output: null });
    const result = await f.remote("get", row.id);
    expect(answerLine(result.text)).toEqual([]);
  });
  it("leaves --json unchanged", async () => {
    const f = await fixture(); f.reply({ ...run, output: "forty two" });
    const result = await f.remote("get", row.id, "--json");
    expect(result.text.includes("answer: ")).toBe(false);
    expect(JSON.parse(result.text).answer).toBeUndefined();
  });
});

// A run Studio cancelled itself reports why in its policy view: packages/studio-protocol/src/stream-modes.ts.
describe("runs remote: cancellation reasons", () => {
  const queued = "Cancelled because the server restarted before this run started.";
  const cancelled = (policy: Record<string, unknown>) => ({ ...run, status: "cancelled",
    policy: { multitaskStrategy: null, onDisconnect: "continue", afterSeconds: null, durability: "sync", startAfter: null, rerunOf: null, ...policy } });
  it("get shows a cancelled run's reason and message on one extra line", async () => {
    const f = await fixture(); f.reply(cancelled({ cancellationReason: "studio_restart_queued", cancellationMessage: queued }));
    const result = await f.remote("get", row.id);
    expect(result.code, result.err).toBe(0);
    const lines = result.text.split("\n");
    expect(lines.length).toBe(3);
    expect(lines[0]!.startsWith(`${row.id}  cancelled`)).toBe(true);
    expect(lines[1]).toBe(`cancelled: studio_restart_queued — ${queued}`);
  });
  it("get shows a reason with no message, for a multitask interrupt", async () => {
    const f = await fixture(); f.reply(cancelled({ cancellationReason: "interrupted" }));
    const result = await f.remote("get", row.id);
    expect(result.code, result.err).toBe(0);
    expect(result.text.split("\n")[1]).toBe("cancelled: interrupted");
  });
  it("get --json passes the reason and message through", async () => {
    const f = await fixture(); f.reply(cancelled({ cancellationReason: "studio_restart_before_start", cancellationMessage: "Cancelled because Studio restarted before the delayed start" }));
    const result = await f.remote("get", row.id, "--json");
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.text).run).toMatchObject({ status: "cancelled", cancellationReason: "studio_restart_before_start",
      cancellationMessage: "Cancelled because Studio restarted before the delayed start" });
  });
  it("drops an unknown reason from human output but keeps it, masked, in JSON", async () => {
    const f = await fixture(); f.reply(cancelled({ cancellationReason: "operator_said_so", cancellationMessage: `see ${token}` }));
    const human = await f.remote("get", row.id);
    expect(human.code, human.err).toBe(0);
    expect(human.text.includes("cancelled:")).toBe(false); expect(human.text.split("\n").length).toBe(2);
    const json = await f.remote("get", row.id, "--json");
    expect(json.code, json.err).toBe(0);
    expect(JSON.parse(json.text).run).toMatchObject({ cancellationReason: "operator_said_so", cancellationMessage: "see [redacted]" });
  });
  it("masks the bearer in a shown cancellation message", async () => {
    const f = await fixture(); f.reply(cancelled({ cancellationReason: "studio_restart_queued", cancellationMessage: `held by ${token}` }));
    const result = await f.remote("get", row.id);
    expect(result.code, result.err).toBe(0);
    expect(result.text.includes(token)).toBe(false);
    expect(result.text.split("\n")[1]).toBe("cancelled: studio_restart_queued — held by [redacted]");
  });
  it("shows no cancellation line or fields for a run cancelled by a user", async () => {
    const f = await fixture(); f.reply(cancelled({}));
    const human = await f.remote("get", row.id), json = await f.remote("get", row.id, "--json");
    expect(human.text.includes("cancelled:")).toBe(false);
    expect(Object.hasOwn(JSON.parse(json.text).run, "cancellationReason")).toBe(false);
  });
  it("list shows the reason under each cancelled row and passes it through in JSON", async () => {
    const f = await fixture();
    const policy = { multitaskStrategy: null, onDisconnect: "continue", afterSeconds: 5, durability: "sync", startAfter: null, rerunOf: null };
    f.reply({ runs: [
      { ...row, id: "run-a", status: "cancelled", policy: { ...policy, cancellationReason: "studio_restart_before_start", cancellationMessage: "Cancelled because Studio restarted before the delayed start" } },
      { ...row, id: "run-b" },
      { ...row, id: "run-c", status: "cancelled", policy: { ...policy, cancellationReason: "interrupted" } }
    ], total: 3, nextOffset: null });
    const human = await f.remote("list");
    expect(human.code, human.err).toBe(0);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts). The table's header comes first.
    const lines = human.text.split("\n").slice(1);
    expect(lines.length).toBe(6);
    expect(lines[0]!.startsWith("run-a  cancelled")).toBe(true);
    expect(lines[1]).toBe("cancelled: studio_restart_before_start — Cancelled because Studio restarted before the delayed start");
    expect(lines[2]!.startsWith("run-b  succeeded")).toBe(true);
    expect(lines[3]!.startsWith("run-c  cancelled")).toBe(true);
    expect(lines[4]).toBe("cancelled: interrupted");
    const json = await f.remote("list", "--json");
    const runs = JSON.parse(json.text).runs as Record<string, unknown>[];
    expect(runs.map((item) => item.cancellationReason)).toEqual(["studio_restart_before_start", undefined, "interrupted"]);
    expect(runs[0]!.cancellationMessage).toBe("Cancelled because Studio restarted before the delayed start");
  });
});

describe("runs remote: an unreadable flag or environment token file is a usage error", () => {
  const kinds = ["missing", "directory", "not a directory"] as const;
  const cases = (["list", "get"] as const).flatMap((action) => (["flag", "environment"] as const).flatMap((source) => kinds.map((kind) => [action, source, kind] as const)));
  it.each(cases)("%s with a %s token file that is %s exits 2 naming its source, never the path, with no request", async (action, source, kind) => {
    const f = await fixture(), request = vi.spyOn(globalThis, "fetch");
    const file = kind === "missing" ? join(f.dir, "absent-token") : kind === "directory" ? f.dir : join(f.tokenFile, "child");
    const args = action === "list" ? ["list"] : ["get", row.id];
    if (source === "flag") args.push("--server", f.url, "--token-file", file);
    else { vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", file); }
    const result = await f.invoke(...args);
    expect(result.code).toBe(2);
    expect(result.text).toBe("");
    expect(result.err).toBe(`error: Cannot read the token file named by ${source === "flag" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"}.\n`);
    expect(result.err.includes(f.dir)).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
  it("keeps any other token-file read error a request failure, exit 1", async () => {
    const f = await fixture(), request = vi.spyOn(globalThis, "fetch");
    vi.spyOn(fsPromises, "readFile").mockRejectedValueOnce(Object.assign(new Error("i/o error"), { code: "EIO" }));
    const result = await f.remote("list");
    expect(result.code).toBe(1);
    expect(result.text).toBe("");
    expect(result.err).toBe("error: Run request failed, timed out, or returned invalid JSON; check the connection and token file.\n");
    expect(request).not.toHaveBeenCalled();
  });
});

// A run waiting on --after-seconds has no attempt, so Studio's run view carries an empty trace id
// (packages/studio/src/runs/run-index.ts queue; StudioRunView.traceId in studio-v1.openapi.json has no minLength).
describe("runs remote: a delayed run before its first attempt", () => {
  const policy = { multitaskStrategy: null, onDisconnect: "continue", afterSeconds: 3600, durability: "sync", startAfter: "2026-11-28T19:48:25.804Z", rerunOf: null };
  const waiting = { id: row.id, workflowId: "k", traceId: "", status: "queued", createdAt: "2026-11-28T18:48:25.804Z", updatedAt: "2026-11-28T18:48:25.804Z",
    startedAt: "2026-11-28T18:48:25.804Z", endedAt: null, output: null, supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "k", policy };
  const cancelled = { ...waiting, status: "cancelled", updatedAt: "2026-11-28T18:48:32.118Z", endedAt: "2026-11-28T18:48:32.118Z" };
  it("get prints the queued run's line, exit 0", async () => {
    const f = await fixture(); f.reply(waiting);
    const result = await f.remote("get", row.id);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toBe("");
    expect(result.text.split("\n")[0]!.startsWith(`${row.id}  queued`)).toBe(true);
    expect(result.text.includes("answer:")).toBe(false);
  });
  it("get --json passes the empty trace id through", async () => {
    const f = await fixture(); f.reply(waiting);
    const result = await f.remote("get", row.id, "--json");
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.text).run).toMatchObject({ id: row.id, status: "queued", traceId: "", endedAt: null });
  });
  it("cancel prints the cancelled line, exit 0", async () => {
    const f = await fixture(); f.reply(cancelled);
    const result = await f.remote("cancel", row.id);
    expect(result.code, result.err).toBe(0);
    expect(result.text).toBe(`cancelled ${row.id}  cancelled\nStopped by you.\n`);
    expect(f.seen.at(-1)).toMatchObject({ method: "POST", url: `/studio/v1/runs/${row.id}/cancel` });
  });
  it("cancel --json prints the cancelled run, exit 0", async () => {
    const f = await fixture(); f.reply(cancelled);
    const result = await f.remote("cancel", row.id, "--json");
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.text)).toMatchObject({ store: f.url, run: { id: row.id, status: "cancelled", traceId: "" } });
  });
  it("join of the cancelled run prints its status and exits 1", async () => {
    const f = await fixture(); f.reply(cancelled);
    const result = await f.remote("join", row.id, "--timeout", "5");
    expect(result.code).toBe(1);
    expect(result.err.includes("Invalid run response")).toBe(false);
    expect(result.text.split("\n")[0]).toBe(`${row.id}  cancelled`);
  });
});
