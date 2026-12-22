import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

// Loaded per test, so a missing command fails each test by its own name.
async function storeCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./store-command.js");
  return module.storeCommand(args, io);
}

const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "store-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
// Wire fixtures follow packages/agent-server/src/serve/memory-store.ts: a listing is an array of namespaces, an item has
// its namespace, key, value, expiresAt and the server's created_at / updated_at.
const NAMESPACES = [["users"], ["users", "u1"], ["users", "u 2"], ["team.a", "it's"]];
const ITEM = { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark", size: 3 }, expiresAt: null,
  created_at: "2026-11-17T00:00:00.000Z", updated_at: "2026-11-18T00:00:00.000Z" };
interface Reply { status?: number; body?: unknown; raw?: string; location?: string }
interface Seen { method: string; url: string; authorization: string | undefined; prefer: string | undefined; body: string }

async function fixture(reply: Reply = {}) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_STORE_SERVER", undefined); vi.stubEnv("OMEGA_STORE_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await writeFile(flagFile, flagToken, { mode: 0o644 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
      const header = (name: string) => Object.hasOwn(req.headers, name) ? ownField(req.headers, name) as string : undefined;
      seen.push({ method, url, authorization: header("authorization"), prefer: header("prefer"), body: Buffer.concat(chunks).toString("utf8") });
      const location = Object.hasOwn(reply, "location") ? reply.location : undefined;
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(location ? { location } : {}) });
      const fallback = new URL(url, "http://localhost").pathname.endsWith("/namespaces") ? NAMESPACES : ITEM;
      res.end(reply.raw ?? JSON.stringify(Object.hasOwn(reply, "body") ? reply.body : fallback));
    });
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requester = captureProfileRequester();
  const profile = (connection: { studioServer?: string; tokenFile?: string } = { studioServer: url, tokenFile }) =>
    setProfileConnection(process.env, "active", connection, requester);
  profile();
  const fetcher = vi.spyOn(globalThis, "fetch");
  const run = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await storeCommand(args, { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } });
    if (code !== 0) expect(stdout, "a failure leaves stdout empty").toBe("");
    return { code, stdout, stderr };
  };
  return { dir, url, tokenFile, envFile, flagFile, seen, run, profile, fetcher };
}

describe("omega store: the connection is a matched pair, flags then environment then the active profile", () => {
  type Half = "none" | "pair" | "server" | "file";
  const halves: Half[] = ["none", "pair", "server", "file"];
  const cases = halves.flatMap((flags) => halves.map((environment) => [flags, environment] as const));
  it.each(cases)("flags %s, environment %s", async (flags, environment) => {
    const f = await fixture();
    const args = ["namespaces", "--json"];
    if (flags === "pair" || flags === "server") args.push("--server", f.url);
    if (flags === "pair" || flags === "file") args.push("--token-file", f.flagFile);
    if (environment === "pair" || environment === "server") vi.stubEnv("OMEGA_STORE_SERVER", f.url);
    if (environment === "pair" || environment === "file") vi.stubEnv("OMEGA_STORE_TOKEN_FILE", f.envFile);
    const result = await f.run(...args);
    const tier = flags !== "none" ? flags : environment !== "none" ? environment : "profile";
    if (tier === "server" || tier === "file") {
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/matched pairs/);
      expect(result.stderr).toMatch(/OMEGA_STORE_SERVER and OMEGA_STORE_TOKEN_FILE/);
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
      return;
    }
    expect(result.code, result.stderr).toBe(0);
    const token = flags === "pair" ? flagToken : environment === "pair" ? envToken : profileToken;
    expect(f.seen.map((request) => request.authorization)).toEqual([`Bearer ${token}`]);
  });

  it("refuses a server URL the parser would repair, plain HTTP off loopback, and a short token, before any request", async () => {
    const f = await fixture();
    for (const server of ["http://127.0.0.1\\@evil.invalid", "http://127.1", "http:///127.0.0.1", "http://example.invalid", "https://a b.com"]) {
      const result = await f.run("namespaces", "--server", server, "--token-file", f.flagFile);
      expect(result.code, server).toBe(2); expect(result.stderr, server).toMatch(/server/i);
    }
    const short = join(f.dir, "short"); await writeFile(short, "too-short");
    expect((await f.run("get", "k", "--namespace", "[\"a\"]", "--server", f.url, "--token-file", short)).code).toBe(2);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("omega store namespaces", () => {
  it("sends one POST to /studio/v1/store/namespaces under a server path, with exactly the options given", async () => {
    const f = await fixture();
    const result = await f.run("namespaces", "--prefix", "[\"users\"]", "--suffix", "[\"*\"]", "--max-depth", "2", "--limit", "50", "--offset", "3",
      "--server", `${f.url}/studio/v1/`, "--token-file", f.flagFile);
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.length).toBe(1);
    expect(f.seen[0]).toMatchObject({ method: "POST", url: "/studio/v1/store/namespaces", authorization: `Bearer ${flagToken}` });
    expect(f.seen[0]!.prefer).toBeUndefined();
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ prefix: ["users"], suffix: ["*"], max_depth: 2, limit: 50, offset: 3 });
  });

  it("sends an empty body when no option is given", async () => {
    const f = await fixture();
    expect((await f.run("namespaces")).code).toBe(0);
    expect(f.seen.map((request) => [request.method, request.url, request.body])).toEqual([["POST", "/studio/v1/store/namespaces", "{}"]]);
  });

  it("prints one namespace per line as dot-joined segments, shell-escaping a segment where needed", async () => {
    const f = await fixture();
    const result = await f.run("namespaces");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(["users", "users.u1", "users.'u 2'", "'team.a'.'it'\\''s'", ""].join("\n"));
  });

  it("escapes control characters in a segment so two namespaces never print the same line", async () => {
    const f = await fixture({ body: [["a\nb"], ["a b"], ["tab\there", "it's\\"], ["bidi\u202e"]] });
    const result = await f.run("namespaces");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(["$'a\\x0ab'", "'a b'", "$'tab\\x09here'.'it'\\''s\\'", "$'bidi\\u202e'", ""].join("\n"));
  });

  it("prints a long namespace whole, never cut", async () => {
    const long = ["a".repeat(128), "b".repeat(128), "c".repeat(128)];
    const f = await fixture({ body: [long] });
    const result = await f.run("namespaces");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${long.join(".")}\n`);
  });

  it("prints the namespaces as one masked JSON array with --json", async () => {
    const f = await fixture({ body: [["users", profileToken], ["team"]] });
    const result = await f.run("namespaces", "--json");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("[[\"users\",\"[redacted]\"],[\"team\"]]\n");
  });

  it("says when there are none", async () => {
    const f = await fixture({ body: [] });
    expect((await f.run("namespaces")).stdout).toBe("(no namespaces)\n");
    expect((await f.run("namespaces", "--json")).stdout).toBe("[]\n");
  });

  it("does not retry a failed listing", async () => {
    const f = await fixture({ status: 503 });
    const result = await f.run("namespaces");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/^error: request_failed: /);
    expect(f.seen.length).toBe(1);
  });

  it.each([
    ["a prefix that is not JSON", ["--prefix", "users"]],
    ["a prefix that is a string", ["--prefix", "\"users\""]],
    ["a prefix with an empty segment", ["--prefix", "[\"users\", \"\"]"]],
    ["a prefix with a number", ["--prefix", "[\"users\", 1]"]],
    ["a prefix of nine segments", ["--prefix", JSON.stringify(Array.from({ length: 9 }, (_, index) => `s${index}`))]],
    ["a prefix segment over 128 bytes", ["--prefix", JSON.stringify(["é".repeat(65)])]],
    ["a suffix that is an object", ["--suffix", "{\"a\": 1}"]],
    ["a max depth of 0", ["--max-depth", "0"]],
    ["a max depth of 9", ["--max-depth", "9"]],
    ["a limit of 0", ["--limit", "0"]],
    ["a limit of 101", ["--limit", "101"]],
    ["a limit of 1.5", ["--limit", "1.5"]],
    ["a negative offset", ["--offset", "-1"]],
    ["an offset in exponent form", ["--offset", "1e3"]],
    ["an unsafe offset", ["--offset", "9007199254740993"]],
    ["a repeated option", ["--limit", "1", "--limit", "2"]],
    ["an unknown option", ["--namespace", "[\"a\"]"]],
    ["a positional argument", ["users"]]
  ])("refuses %s with exit 2 before any request", async (_kind, args) => {
    const f = await fixture();
    const result = await f.run("namespaces", ...args);
    expect(result.code).toBe(2); expect(result.stderr).toMatch(/^error: invalid_request: /);
    expect(f.fetcher).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
  });

  it.each([
    ["an object", { namespaces: [] }], ["a namespace that is a string", ["users"]], ["an empty segment", [["users", ""]]],
    ["a numeric segment", [["users", 1]]], ["a namespace of nine segments", [Array.from({ length: 9 }, (_, index) => `s${index}`)]],
    ["more namespaces than the limit", Array.from({ length: 3 }, (_, index) => [`n${index}`])]
  ])("exits 1 with an invalid response line for %s", async (_kind, body) => {
    const f = await fixture({ body });
    const result = await f.run("namespaces", "--limit", "2");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/^error: invalid_response: .*invalid response/);
  });
});

describe("omega store get", () => {
  it("sends one GET with the namespace as JSON and the key, and no refresh_ttl", async () => {
    const f = await fixture();
    const result = await f.run("get", "prefs", "--namespace", "[\"users\",\"u1\"]");
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.length).toBe(1);
    const sent = new URL(f.seen[0]!.url, "http://localhost");
    expect([f.seen[0]!.method, sent.pathname]).toEqual(["GET", "/studio/v1/store/items"]);
    expect([...sent.searchParams.entries()]).toEqual([["namespace", "[\"users\",\"u1\"]"], ["key", "prefs"]]);
    expect(f.seen[0]!.authorization).toBe(`Bearer ${profileToken}`);
  });

  it("prints the item's value, then createdAt and updatedAt", async () => {
    const f = await fixture();
    const result = await f.run("get", "prefs", "--namespace", "[\"users\",\"u1\"]");
    expect(result.stdout).toBe([
      "{\"theme\":\"dark\",\"size\":3}",
      "createdAt: 2026-11-17T00:00:00.000Z",
      "updatedAt: 2026-11-18T00:00:00.000Z",
      ""
    ].join("\n"));
  });

  it("prints only the value when the server recorded no times", async () => {
    const f = await fixture({ body: { ...ITEM, created_at: null, updated_at: null } });
    expect((await f.run("get", "prefs", "--namespace", "[\"users\",\"u1\"]")).stdout).toBe("{\"theme\":\"dark\",\"size\":3}\n");
  });

  it("prints the whole masked item as one JSON line with --json", async () => {
    const f = await fixture({ body: { ...ITEM, value: { secret: profileToken } } });
    const result = await f.run("get", "prefs", "--namespace", "[\"users\",\"u1\"]", "--json");
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ...ITEM, value: { secret: "[redacted]" } });
    const human = await f.run("get", "prefs", "--namespace", "[\"users\",\"u1\"]");
    expect(human.stdout.includes(profileToken)).toBe(false); expect(human.stdout).toMatch(/\[redacted\]/);
  });

  it("exits 1 with store item not found on a 404", async () => {
    const f = await fixture({ status: 404, body: { error: { code: "not_found", message: "No live item has this namespace and key." } } });
    const result = await f.run("get", "missing", "--namespace", "[\"users\"]");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/store item not found/);
    expect(f.seen.length).toBe(1);
  });

  it("refuses redirects", async () => {
    const f = await fixture({ status: 302, location: "http://127.0.0.1:9/elsewhere" });
    const result = await f.run("get", "prefs", "--namespace", "[\"users\"]");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/redirects are refused/);
  });

  it("refuses a get request URL that exceeds 8192 bytes once the server base path is included", async () => {
    const f = await fixture();
    const longBase = `/${"p".repeat(5000)}`;
    const ns = Array.from({ length: 8 }, () => "é".repeat(64));
    const result = await f.run("get", "é".repeat(120), "--namespace", JSON.stringify(ns), "--server", `${f.url}${longBase}`, "--token-file", f.tokenFile);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^error: invalid_request: .*8192 bytes/);
    expect(f.seen).toEqual([]);
  });

  it.each([
    ["no --namespace", ["get", "prefs"]],
    ["no key", ["get", "--namespace", "[\"users\"]"]],
    ["two keys", ["get", "a", "b", "--namespace", "[\"users\"]"]],
    ["an empty key", ["get", "", "--namespace", "[\"users\"]"]],
    ["a key over 256 bytes", ["get", "é".repeat(129), "--namespace", "[\"users\"]"]],
    ["a namespace that is not JSON", ["get", "prefs", "--namespace", "users"]],
    ["a namespace that is a string", ["get", "prefs", "--namespace", "\"users\""]],
    ["a namespace with an empty segment", ["get", "prefs", "--namespace", "[\"\"]"]],
    ["a namespace with null", ["get", "prefs", "--namespace", "[null]"]],
    ["a namespace of nine segments", ["get", "prefs", "--namespace", JSON.stringify(Array.from({ length: 9 }, (_, index) => `s${index}`))]],
    ["--refresh-ttl (a read never changes the item)", ["get", "prefs", "--namespace", "[\"users\"]", "--refresh-ttl"]],
    ["a listing option", ["get", "prefs", "--namespace", "[\"users\"]", "--limit", "1"]],
    ["an unknown action", ["remove", "prefs", "--namespace", "[\"users\"]"]],
    ["put without --value", ["put", "prefs", "--namespace", "[\"users\"]"]]
  ])("refuses %s with exit 2 before any request", async (_kind, args) => {
    const f = await fixture();
    const result = await f.run(...args);
    expect(result.code).toBe(2); expect(result.stderr).toMatch(/^error: invalid_request: /);
    expect(f.fetcher).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
  });

  it.each([
    ["an array", [ITEM]], ["a null body", null], ["a value that is not an object", { ...ITEM, value: "dark" }],
    ["another key", { ...ITEM, key: "other" }], ["another namespace", { ...ITEM, namespace: ["users"] }],
    ["a string expiresAt", { ...ITEM, expiresAt: "never" }], ["a numeric created_at", { ...ITEM, created_at: 7 }],
    ["no value", { namespace: ITEM.namespace, key: ITEM.key, expiresAt: null }]
  ])("exits 1 with an invalid response line for %s", async (_kind, body) => {
    const f = await fixture({ body });
    for (const args of [[], ["--json"]]) {
      const result = await f.run("get", "prefs", "--namespace", "[\"users\",\"u1\"]", ...args);
      expect(result.code, args.join(" ")).toBe(1); expect(result.stderr).toMatch(/^error: invalid_response: .*invalid response/);
    }
  });
});

const HIT = { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark", note: "likes quiet mornings" }, expiresAt: null,
  created_at: "2026-11-17T00:00:00.000Z", updated_at: "2026-11-18T00:00:00.000Z", score: 1 };
const SEARCH = { mode: "lexical", items: [HIT, { ...HIT, namespace: ["team.a"], key: "it's", updated_at: null, created_at: null, score: null }] };

describe("omega store search", () => {
  it("sends one POST to /studio/v1/store/items/search with exactly the options given", async () => {
    const f = await fixture({ body: SEARCH });
    const result = await f.run("search", "--namespace-prefix", "[\"users\"]", "--query", "quiet", "--filter", "{\"theme\":\"dark\"}", "--limit", "5", "--offset", "2",
      "--server", `${f.url}/studio/v1/`, "--token-file", f.flagFile);
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.map((request) => [request.method, request.url, request.authorization])).toEqual([["POST", "/studio/v1/store/items/search", `Bearer ${flagToken}`]]);
    expect(f.seen[0]!.prefer).toBeUndefined();
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ namespace_prefix: ["users"], query: "quiet", filter: { theme: "dark" }, limit: 5, offset: 2 });
  });

  it("sends only the namespace prefix when nothing else is given, and never refresh_ttl", async () => {
    const f = await fixture({ body: SEARCH });
    expect((await f.run("search", "--namespace-prefix", "[]")).code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ namespace_prefix: [] });
  });

  it("prints a table of namespace, key, updated time and a one-line value preview", async () => {
    const f = await fixture({ body: SEARCH });
    const result = await f.run("search", "--namespace-prefix", "[\"users\"]");
    expect(result.code, result.stderr).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines[0]).toMatch(/^namespace\s+key\s+updated\s+value$/);
    expect(lines[1]).toMatch(/^users\.u1\s+prefs\s+2026-11-18T00:00:00\.000Z\s+\{"theme":"dark","note":"likes quiet mornings"\}$/);
    expect(lines[2]).toMatch(/^'team\.a'\s+it's\s+-\s+/);
  });

  it("cuts a long value to one line and strips control characters", async () => {
    const value = { text: `first\nsecond\u001b[31m ${"word ".repeat(200)}` };
    const f = await fixture({ body: { mode: "list", items: [{ ...HIT, value }] } });
    const result = await f.run("search", "--namespace-prefix", "[]");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.split("\n").length).toBe(3);
    expect(result.stdout).not.toMatch(/\u001b/);
    expect(result.stdout.length).toBeLessThan(600);
  });

  it("prints the masked response as one JSON line with --json", async () => {
    const f = await fixture({ body: { mode: "list", items: [{ ...HIT, value: { token: profileToken } }] } });
    const result = await f.run("search", "--namespace-prefix", "[]", "--json");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.split("\n").length).toBe(2);
    expect(result.stdout).not.toContain(profileToken);
    expect(JSON.parse(result.stdout).items[0].key).toBe("prefs");
  });

  it("says when nothing matches", async () => {
    const f = await fixture({ body: { mode: "lexical", items: [] } });
    expect((await f.run("search", "--namespace-prefix", "[]", "--query", "zzz")).stdout).toBe("(no items)\n");
  });

  it.each([
    ["no namespace prefix", ["--query", "x"]],
    ["a prefix that is not JSON", ["--namespace-prefix", "users"]],
    ["a prefix with an empty segment", ["--namespace-prefix", "[\"\"]"]],
    ["a prefix of nine segments", ["--namespace-prefix", JSON.stringify(Array.from({ length: 9 }, (_, index) => `s${index}`))]],
    ["a filter that is an array", ["--namespace-prefix", "[]", "--filter", "[1]"]],
    ["a filter that is not JSON", ["--namespace-prefix", "[]", "--filter", "theme=dark"]],
    ["a filter over 4096 bytes", ["--namespace-prefix", "[]", "--filter", JSON.stringify({ a: "x".repeat(4100) })]],
    ["a query over 2048 bytes", ["--namespace-prefix", "[]", "--query", "q".repeat(2049)]],
    ["a limit of 0", ["--namespace-prefix", "[]", "--limit", "0"]],
    ["a limit of 101", ["--namespace-prefix", "[]", "--limit", "101"]],
    ["a negative offset", ["--namespace-prefix", "[]", "--offset", "-1"]],
    ["an unsafe offset", ["--namespace-prefix", "[]", "--offset", "9007199254740993"]],
    ["a repeated option", ["--namespace-prefix", "[]", "--limit", "1", "--limit", "2"]],
    ["a positional argument", ["--namespace-prefix", "[]", "users"]]
  ])("refuses %s with exit 2 before any token read or request", async (_kind, args) => {
    const f = await fixture();
    const result = await f.run("search", ...args, "--token-file", join(f.dir, "missing-token"), "--server", f.url);
    expect(result.code).toBe(2); expect(result.stderr).toMatch(/^error: invalid_request: /);
    expect(result.stderr, "refused by search's own checks, not as an unknown action").not.toMatch(/Unknown store action/);
    expect(f.fetcher).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
  });

  it.each([
    ["an array", []], ["items that are not an array", { mode: "list", items: {} }],
    ["an item without a key", { mode: "list", items: [{ ...HIT, key: undefined }] }],
    ["an item whose value is a string", { mode: "list", items: [{ ...HIT, value: "text" }] }],
    ["an item with a bad namespace", { mode: "list", items: [{ ...HIT, namespace: ["a", ""] }] }],
    ["more items than the limit", { mode: "list", items: [HIT, HIT, HIT] }]
  ])("exits 1 with an invalid response line for %s", async (_kind, body) => {
    const f = await fixture({ body });
    const result = await f.run("search", "--namespace-prefix", "[]", "--limit", "2");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/^error: invalid_response: .*invalid response/);
  });

  it("does not retry a failed search", async () => {
    const f = await fixture({ status: 503 });
    const result = await f.run("search", "--namespace-prefix", "[]");
    expect(result.code).toBe(1); expect(f.seen.length).toBe(1);
  });

  it("is listed in the store help", async () => {
    const f = await fixture();
    const result = await f.run("search", "--help");
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/omega store search --namespace-prefix <json array>/);
    expect(f.seen).toEqual([]);
  });
});

describe("omega store help", () => {
  it("prints its usage for --help, help and no action, without a request", async () => {
    const f = await fixture();
    for (const args of [["--help"], ["help"], [], ["get", "--help"]]) {
      const result = await f.run(...args);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/omega store namespaces/); expect(result.stdout).toMatch(/omega store get <key> --namespace <json array>/);
      expect(result.stdout).toMatch(/OMEGA_STORE_SERVER and OMEGA_STORE_TOKEN_FILE/);
    }
    expect(f.seen).toEqual([]);
  });
});
