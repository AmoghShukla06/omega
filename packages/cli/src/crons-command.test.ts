import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

// Loaded per test, so a missing command fails each test by its own name.
async function cronsCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./crons-command.js");
  return module.cronsCommand(args, io);
}

const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "crons-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
const cron = (id: string, entry: string, threadId: string | null | undefined, extra: Record<string, unknown> = {}) => ({
  id, schedule: "0 9 * * *", timezone: "UTC", entry, ...(threadId === undefined ? {} : { threadId }), paused: false,
  nextRunAt: "2026-11-19T09:00:00.000Z", lastRunAt: null, lastRunId: null, lastSkippedAt: null,
  createdAt: "2026-11-17T00:00:00.000Z", updatedAt: "2026-11-17T00:00:00.000Z", createdBy: "sha256:0123456789ab", ...extra
});
const CRONS = [
  cron("cron-1", "support", "thread-a"),
  cron("cron-2", "support", null),
  cron("cron-3", "billing", "thread-a"),
  cron("cron-4", "support", undefined), // no own threadId: never matches --no-thread
  cron("cron-5", "billing", null, { paused: true, nextRunAt: null })
];
interface Reply { status?: number; body?: unknown; raw?: string; location?: string }

async function fixture(reply: Reply = {}) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_CRONS_SERVER", undefined); vi.stubEnv("OMEGA_CRONS_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await writeFile(flagFile, flagToken, { mode: 0o644 });
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
    const authorization = Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined;
    seen.push({ method, url, authorization });
    const location = Object.hasOwn(reply, "location") ? reply.location : undefined;
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(location ? { location } : {}) });
    res.end(reply.raw ?? JSON.stringify(Object.hasOwn(reply, "body") ? reply.body : { crons: CRONS, limit: 100 }));
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requester = captureProfileRequester();
  const profile = (connection: { studioServer?: string; tokenFile?: string } = { studioServer: url, tokenFile }) =>
    setProfileConnection(process.env, "active", connection, requester);
  profile();
  const fetcher = vi.spyOn(globalThis, "fetch");
  const run = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await cronsCommand(args, { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } });
    if (code !== 0) expect(stdout, "a failure leaves stdout empty").toBe("");
    return { code, stdout, stderr };
  };
  const ids = (stdout: string) => (JSON.parse(stdout) as { crons: { id: string }[] }).crons.map((item) => item.id);
  return { dir, url, tokenFile, envFile, flagFile, seen, run, profile, fetcher, ids };
}

describe("omega crons: the connection is a matched pair, flags then environment then the active profile", () => {
  type Half = "none" | "pair" | "server" | "file";
  const halves: Half[] = ["none", "pair", "server", "file"];
  const cases = halves.flatMap((flags) => halves.map((environment) => [flags, environment] as const));
  it.each(cases)("flags %s, environment %s", async (flags, environment) => {
    const f = await fixture();
    const args = ["count"];
    if (flags === "pair" || flags === "server") args.push("--server", f.url);
    if (flags === "pair" || flags === "file") args.push("--token-file", f.flagFile);
    if (environment === "pair" || environment === "server") vi.stubEnv("OMEGA_CRONS_SERVER", f.url);
    if (environment === "pair" || environment === "file") vi.stubEnv("OMEGA_CRONS_TOKEN_FILE", f.envFile);
    const result = await f.run(...args);
    // The highest tier with any value is the one used, and it must be complete.
    const tier = flags !== "none" ? flags : environment !== "none" ? environment : "profile";
    if (tier === "server" || tier === "file") {
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/matched pairs/);
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
      return;
    }
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("5\n");
    const token = flags === "pair" ? flagToken : environment === "pair" ? envToken : profileToken;
    expect(f.seen.map((request) => request.authorization)).toEqual([`Bearer ${token}`]);
  });

  it("refuses a profile with only one half, and no connection at all, before any request", async () => {
    const f = await fixture();
    f.profile({ studioServer: f.url });
    expect((await f.run("list")).code).toBe(2);
    f.profile({ tokenFile: f.tokenFile });
    expect((await f.run("list")).code).toBe(2);
    f.profile({});
    const none = await f.run("list");
    expect(none.code).toBe(2); expect(none.stderr).toMatch(/OMEGA_CRONS_SERVER and OMEGA_CRONS_TOKEN_FILE/);
    expect(f.seen).toEqual([]);
  });

  it("refuses a server URL the parser would repair, plain HTTP off loopback, and a short token, before any request", async () => {
    const f = await fixture();
    for (const server of ["http://127.0.0.1\\@evil.invalid", "http://127.1", "http:///127.0.0.1", "http://example.invalid", "https://a b.com"]) {
      const result = await f.run("list", "--server", server, "--token-file", f.flagFile);
      expect(result.code, server).toBe(2); expect(result.stderr, server).toMatch(/server/i);
    }
    const short = join(f.dir, "short"); await writeFile(short, "too-short");
    expect((await f.run("list", "--server", f.url, "--token-file", short)).code).toBe(2);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("reads GET /studio/v1/crons under a server path, with the bearer, refusing redirects", async () => {
    const f = await fixture();
    expect((await f.run("count", "--server", `${f.url}/studio/v1/`, "--token-file", f.flagFile)).code).toBe(0);
    expect(f.seen).toEqual([{ method: "GET", url: "/studio/v1/crons", authorization: `Bearer ${flagToken}` }]);
    const redirect = await fixture({ status: 302, location: "http://127.0.0.1:9/elsewhere" });
    const result = await redirect.run("list");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/redirects are refused/);
    expect(redirect.seen.length).toBe(1);
  });
});

describe("omega crons: an unreadable flag or environment token file is a usage error", () => {
  const kinds = ["missing", "directory", "not a directory"] as const;
  const cases = (["flag", "environment"] as const).flatMap((source) => kinds.map((kind) => [source, kind] as const));
  it.each(cases)("%s token file that is %s exits 2 naming its source, never the path, with no request", async (source, kind) => {
    const f = await fixture();
    const file = kind === "missing" ? join(f.dir, "absent-token") : kind === "directory" ? f.dir : join(f.flagFile, "child");
    const args = ["list"];
    if (source === "flag") args.push("--server", f.url, "--token-file", file);
    else { vi.stubEnv("OMEGA_CRONS_SERVER", f.url); vi.stubEnv("OMEGA_CRONS_TOKEN_FILE", file); }
    const result = await f.run(...args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`error: invalid_request: Cannot read the token file named by ${source === "flag" ? "--token-file" : "OMEGA_CRONS_TOKEN_FILE"}.\n`);
    expect(result.stderr.includes(f.dir)).toBe(false);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
});

describe("omega crons list", () => {
  it("prints a table of id, entry, thread, schedule and next run", async () => {
    const f = await fixture();
    const result = await f.run("list");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe([
      "ID  ENTRY  THREAD  SCHEDULE  NEXT RUN",
      "cron-1  support  thread-a  0 9 * * * (UTC)  2026-11-19T09:00:00.000Z",
      "cron-2  support  -  0 9 * * * (UTC)  2026-11-19T09:00:00.000Z",
      "cron-3  billing  thread-a  0 9 * * * (UTC)  2026-11-19T09:00:00.000Z",
      "cron-4  support  -  0 9 * * * (UTC)  2026-11-19T09:00:00.000Z",
      "cron-5  billing  -  0 9 * * * (UTC)  paused",
      ""
    ].join("\n"));
  });

  it("prints the crons as one JSON line with --json", async () => {
    const f = await fixture();
    const result = await f.run("list", "--json");
    expect(result.code).toBe(0);
    expect(result.stdout.endsWith("\n") && result.stdout.split("\n").length).toBe(2);
    const answer = JSON.parse(result.stdout) as { crons: Record<string, unknown>[] };
    expect(answer.crons.map((item) => item.id)).toEqual(["cron-1", "cron-2", "cron-3", "cron-4", "cron-5"]);
    expect(answer.crons[0]).toMatchObject({ entry: "support", threadId: "thread-a", schedule: "0 9 * * *", nextRunAt: "2026-11-19T09:00:00.000Z" });
  });

  it("says when there are none", async () => {
    const f = await fixture({ body: { crons: [], limit: 100 } });
    expect((await f.run("list")).stdout).toBe("(no crons)\n");
    expect(JSON.parse((await f.run("list", "--json")).stdout)).toEqual({ crons: [] });
  });

  it("refuses arguments and options it does not take", async () => {
    const f = await fixture();
    for (const args of [["list", "extra"], ["list", "--limit", "5"], ["list", "--json", "--json"], ["list", "--bogus"], ["delete", "cron-1"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(2); expect(result.stderr).toMatch(/^error: invalid_request: /);
    }
    expect(f.seen).toEqual([]);
  });
});

describe("omega crons search and count: exact own-field matches from one list read", () => {
  it("matches --entry and --thread exactly", async () => {
    const f = await fixture();
    expect(f.ids((await f.run("search", "--entry", "support", "--json")).stdout)).toEqual(["cron-1", "cron-2", "cron-4"]);
    expect(f.ids((await f.run("search", "--thread", "thread-a", "--json")).stdout)).toEqual(["cron-1", "cron-3"]);
    expect(f.ids((await f.run("search", "--entry", "billing", "--thread", "thread-a", "--json")).stdout)).toEqual(["cron-3"]);
    expect(f.ids((await f.run("search", "--entry", "sup", "--json")).stdout)).toEqual([]);
    expect(f.seen.every((request) => request.url === "/studio/v1/crons")).toBe(true);
    expect(f.seen.length).toBe(4);
  });

  it("--no-thread matches only an own null threadId", async () => {
    const f = await fixture();
    expect(f.ids((await f.run("search", "--no-thread", "--json")).stdout)).toEqual(["cron-2", "cron-5"]);
    expect((await f.run("count", "--no-thread")).stdout).toBe("2\n");
    expect((await f.run("count", "--entry", "support", "--no-thread")).stdout).toBe("1\n");
  });

  it("counts as a number, or {\"count\": n} with --json", async () => {
    const f = await fixture();
    expect((await f.run("count")).stdout).toBe("5\n");
    expect((await f.run("count", "--entry", "billing", "--json")).stdout).toBe("{\"count\":2}\n");
    expect((await f.run("count", "--thread", "nobody", "--json")).stdout).toBe("{\"count\":0}\n");
  });

  it("pages in server order: limit 1 to 1000 (default 10), offset 0 or more (default 0)", async () => {
    const many = Array.from({ length: 25 }, (_, index) => cron(`cron-${String(index).padStart(2, "0")}`, "support", null));
    const f = await fixture({ body: { crons: many, limit: 100 } });
    expect(f.ids((await f.run("search", "--json")).stdout)).toEqual(many.slice(0, 10).map((item) => item.id));
    expect(f.ids((await f.run("search", "--limit", "3", "--offset", "4", "--json")).stdout)).toEqual(["cron-04", "cron-05", "cron-06"]);
    expect(f.ids((await f.run("search", "--limit", "1000", "--json")).stdout)).toHaveLength(25);
    expect(f.ids((await f.run("search", "--offset", "24", "--json")).stdout)).toEqual(["cron-24"]);
    expect(f.ids((await f.run("search", "--offset", "25", "--json")).stdout)).toEqual([]);
    expect(f.ids((await f.run("search", "--limit", "1", "--offset", "0", "--json")).stdout)).toEqual(["cron-00"]);
  });

  it("refuses invalid filters and paging before any request", async () => {
    const f = await fixture();
    const invalid = [
      ["search", "--limit", "0"], ["search", "--limit", "1001"], ["search", "--limit", "-1"], ["search", "--limit", "1.5"],
      ["search", "--limit", "ten"], ["search", "--limit", ""], ["search", "--offset", "-1"], ["search", "--offset", "1e3"],
      ["search", "--offset", "9007199254740993"], ["search", "--entry", ""], ["search", "--thread", ""],
      ["search", "--thread", "a", "--no-thread"], ["count", "--no-thread", "--thread", "a"], ["count", "--limit", "5"],
      ["count", "--offset", "1"], ["search", "--entry"], ["search", "--thread", "--json"], ["search", "--no-thread", "x"],
      ["search", "--entry", "a", "--entry", "b"]
    ];
    for (const args of invalid) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(2); expect(result.stderr, args.join(" ")).toMatch(/^error: invalid_request: /);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it("prints search results as the same table as list", async () => {
    const f = await fixture();
    expect((await f.run("search", "--entry", "billing")).stdout).toBe([
      "ID  ENTRY  THREAD  SCHEDULE  NEXT RUN",
      "cron-3  billing  thread-a  0 9 * * * (UTC)  2026-11-19T09:00:00.000Z",
      "cron-5  billing  -  0 9 * * * (UTC)  paused",
      ""
    ].join("\n"));
  });
});

describe("omega crons: responses are checked and output is masked", () => {
  it.each([
    ["no list", { limit: 100 }], ["a list that is not an array", { crons: { id: "cron-1" } }], ["a null body", null],
    ["a cron with no id", { crons: [{ ...CRONS[0], id: "" }] }], ["a cron with a numeric entry", { crons: [{ ...CRONS[0], entry: 7 }] }],
    ["a cron with a numeric threadId", { crons: [{ ...CRONS[0], threadId: 7 }] }], ["a cron that is a string", { crons: ["cron-1"] }],
    ["a cron with no schedule", { crons: [{ ...CRONS[0], schedule: undefined }] }],
    ["a cron with an object nextRunAt", { crons: [{ ...CRONS[0], nextRunAt: {} }] }]
  ])("exits 1 with an invalid response line for %s", async (_kind, body) => {
    const f = await fixture({ body });
    for (const args of [["list"], ["search", "--json"], ["count"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr).toMatch(/^error: invalid_response: GET \/studio\/v1\/crons answered without a list of crons/);
    }
  });

  it("exits 1 on an HTTP error, invalid JSON, or a body over 1 MiB", async () => {
    for (const reply of [{ status: 500 }, { raw: "{" }, { raw: JSON.stringify({ crons: [], pad: "x".repeat(1048577) }) }]) {
      const f = await fixture(reply);
      const result = await f.run("list", "--json");
      expect(result.code, JSON.stringify(reply).slice(0, 40)).toBe(1); expect(result.stderr).toMatch(/^error: request_failed: /);
    }
  });

  it("masks the bearer in the final output, human and JSON", async () => {
    const f = await fixture({ body: { crons: [cron("cron-1", "support", profileToken, { schedule: `0 * * * * ${profileToken}` })] } });
    for (const args of [["list"], ["list", "--json"], ["search", "--json"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.stdout.includes(profileToken)).toBe(false);
      expect(result.stdout).toMatch(/\[redacted\]/);
    }
    const encoded = await fixture({ body: { crons: [cron("cron-1", "support", encodeURIComponent(profileToken).replace("-", "%2D"))] } });
    const result = await encoded.run("list", "--json");
    expect(result.stdout.includes("fixture")).toBe(false);
  });

  it("writes --json failures to stderr as a diagnostic, with empty stdout", async () => {
    const f = await fixture({ body: { crons: "nope" } });
    const result = await f.run("list", "--json");
    expect(result.code).toBe(1); expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^error: invalid_response: /);
    const usage = await f.run("search", "--limit", "0", "--json");
    expect(usage.code).toBe(2); expect(usage.stdout).toBe(""); expect(usage.stderr).toMatch(/limit/);
  });

  it("prints its usage for --help, help and no action, without a request", async () => {
    const f = await fixture();
    for (const args of [["--help"], ["help"], [], ["search", "--help"]]) {
      const result = await f.run(...args);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/omega crons list/); expect(result.stdout).toMatch(/omega crons search/); expect(result.stdout).toMatch(/omega crons count/);
      // the read-only family names the command that pauses, resumes and deletes a cron on the same server.
      expect(result.stdout).toContain("omega deploy cron pause|resume <cron-id> --url <served url> --token-file <path> [--json]");
      expect(result.stdout).toContain("omega deploy cron delete <cron-id> --url <served url> --token-file <path> --yes [--json]");
    }
    expect(f.seen).toEqual([]);
  });
});
