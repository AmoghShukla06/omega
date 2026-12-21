// `omega deploy cron` against a loopback stand-in for a deployment's API (no control plane, Docker or model): every
// refusal is printed before any request; each verb sends its request with the deployment's own token (from --token-file
// with --url, or from where omega deploy saved it with --control-plane, which finds the deployment's URL); the list
// marks the crons this token made; omega dev, which serves the same cron routes, is called as omega serve is, with no
// request before the verb's own; no token is ever printed.
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeploymentControlPlane, DeploymentSummary } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCommand, deployHelp } from "./deploy-command.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { cronUsage, deployCronCommand, parseDeployCronArgs } from "./deploy-cron.js";

describe("deploy cron parser own URL data", () => {
  it("retains an own undefined URL slot for control-plane targets", () => {
    const parsed = parseDeployCronArgs(["list", "--control-plane", "https://cp.example/omega", "--token-file", "token", "--name", "sample"], "/project", {});
    expect(Object.hasOwn(parsed, "url")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(parsed, "url")).toEqual({ value: undefined, writable: true, enumerable: true, configurable: true });
    expect(parsed.controlPlane).toBe("https://cp.example/omega");
  });

  it("retains an own explicit URL slot for direct targets", () => {
    const parsed = parseDeployCronArgs(["list", "--url", "https://served.example", "--token-file", "token"], "/project", {});
    expect(Object.hasOwn(parsed, "url")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(parsed, "url")).toEqual({ value: "https://served.example", writable: true, enumerable: true, configurable: true });
  });
});

const SERVER_TOKEN = "test-deployment-token";
const MANAGEMENT_TOKEN = "test-management-token";
const BASE = "https://cp.example/omega";
const ID = "dep-0123456789abcdef";
const mark = (token: string) => `sha256:${createHash("sha256").update(token, "utf8").digest("hex").slice(0, 12)}`;
const FOUND_URL_REFUSAL = "The control plane gave sample a URL this command does not send its access token to; it takes https (plain http only on this machine), without credentials, query or fragment.";

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv } };
}

async function scratch(): Promise<{ dir: string; serverToken: string; managementToken: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-cron-"));
  directories.push(dir);
  const serverToken = path.join(dir, "server-token");
  const managementToken = path.join(dir, "management-token");
  await writeFile(serverToken, `${SERVER_TOKEN}\n`, { mode: 0o600 });
  await writeFile(managementToken, `${MANAGEMENT_TOKEN}\n`, { mode: 0o600 });
  return { dir, serverToken, managementToken };
}

interface Seen { readonly method: string; readonly url: string; readonly authorization: string | undefined; readonly body: unknown }

const view = (id: string, extra: Record<string, unknown> = {}) => ({
  id, schedule: "*/5 * * * *", timezone: "Europe/Berlin", entry: "greet", threadId: null, paused: false, nextRunAt: "2026-11-12T10:05:00.000Z",
  lastRunAt: null, lastRunId: null, lastSkippedAt: null, createdAt: "2026-11-12T10:00:30.000Z", createdBy: mark(SERVER_TOKEN), ...extra
});

/** A deployment's API: /studio/v1/info and the cron routes, answering only its own token. */
async function deployment(name: "omega serve" | "omega dev" = "omega serve", answer?: (seen: Seen) => { status: number; body: unknown } | undefined) {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const request: Seen = { method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body: text === "" ? undefined : JSON.parse(text) };
      seen.push(request);
      const reply = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      const custom = answer?.(request);
      if (custom !== undefined) { reply(custom.status, custom.body); return; }
      if (request.authorization !== `Bearer ${SERVER_TOKEN}`) { reply(401, { error: { code: "unauthorized", message: "no" } }); return; }
      const one = /^\/studio\/v1\/crons\/([^/]+)$/.exec(request.url);
      if (request.url === "/studio/v1/info") reply(200, { server: { name, version: "1.0.0" } });
      else if (request.method === "POST" && request.url === "/studio/v1/crons") reply(201, view("cron_new"));
      else if (request.method === "POST" && request.url === "/studio/v1/threads/thread_1/crons") reply(201, view("cron_thread", { threadId: "thread_1" }));
      else if (request.method === "GET" && request.url === "/studio/v1/crons") {
        reply(200, { crons: [view("cron_a"), view("cron_b", { schedule: "@daily", timezone: "UTC", paused: true, nextRunAt: null, threadId: "thread_1",
          lastSkippedAt: "2026-11-12T09:00:00.000Z", createdBy: "sha256:000000000000" })], limit: 50 });
      } else if (request.method === "PATCH" && one !== null) reply(200, view(one[1]!, { paused: (request.body as { paused: boolean }).paused }));
      else if (request.method === "DELETE" && one !== null) reply(200, { id: one[1], deleted: true });
      else reply(404, { error: { code: "not_found", message: "route not found" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** A server that names itself omega serve and answers every other request with a 307 to `to`. */
async function redirecting(to: string) {
  const seen: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push(`${req.method ?? ""} ${req.url ?? ""}`);
    req.resume();
    if (req.url === "/studio/v1/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ server: { name: "omega serve", version: "1.0.0" } }));
      return;
    }
    res.writeHead(307, { location: `${to}${req.url ?? ""}` });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function client(url: string | null): DeploymentControlPlane {
  const unexpected = (method: string) => () => { throw new Error(`unexpected ${method} call`); };
  const summary: DeploymentSummary = {
    id: ID, name: "sample", revision: 3, status: "live", url, studioUrl: null, message: null, liveRevision: 3, revisionCount: 3, createdAt: null, updatedAt: null
  };
  return {
    create: unexpected("create"), list: unexpected("list"), find: async () => summary, get: unexpected("get"), health: unexpected("health"),
    logs: unexpected("logs"), revisions: unexpected("revisions"), rollback: unexpected("rollback"), rotateToken: unexpected("rotateToken"), delete: unexpected("delete")
  };
}

describe("omega deploy cron: refusals before any request", () => {
  const SCHEDULES: ReadonlyArray<[string, string]> = [
    ["0 * * * * *", "schedule has six fields; a cron takes five (minute, hour, day of month, month and day of week) and no seconds field."],
    ["*/10 * * * * *", "schedule fires more than once a minute; the shortest interval a cron takes is one minute (* * * * *)."],
    ["@yearly", "schedule names an alias a cron does not take; use @hourly, @daily, @weekly or @monthly, or five fields."],
    ["61 * * * *", "schedule's minute field takes 0 to 59: a number, a range a-b, *, a step /n, or a list of these separated by commas."]
  ];

  it.each(SCHEDULES)("refuses the schedule %s with the server's own sentence", async (schedule, sentence) => {
    const s = await scratch();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const run = capture();
    expect(await deployCommand(["cron", "create", "--url", "http://127.0.0.1:9", "--token-file", s.serverToken, "--schedule", schedule, "--input", "{}"], run.io)).toBe(1);
    expect(run.err.join("\n")).toBe(sentence);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses every other mistake with one sentence, and sends nothing", async () => {
    const s = await scratch();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const url = ["--url", "http://127.0.0.1:9", "--token-file", s.serverToken];
    const cases: ReadonlyArray<[readonly string[], string]> = [
      [["create", "--schedule", "* * * * *", "--input", "{}"], "omega deploy cron needs a deployment: --control-plane <url> --name <name>, or --url <served url> --token-file <path>."],
      [["list", ...url, "--control-plane", BASE], "Choose one: --control-plane <url> --name <name>, or --url <served url> --token-file <path>."],
      [["list", "--url", "http://user:secret@127.0.0.1:9", "--token-file", s.serverToken], "--url must be the http or https address of the server, without a user name or password."],
      [["list", "--url", "ftp://127.0.0.1:9", "--token-file", s.serverToken], "--url must be the http or https address of the server, without a user name or password."],
      [["list", "--url", "http://127.0.0.1:9"], "--url needs --token-file <path>: the file that holds that server's token."],
      [["list", "--control-plane", BASE, "--token-file", s.managementToken], "omega deploy cron needs --name <name> with --control-plane: lowercase letters, digits and dashes, starting with a letter, at most 40 characters."],
      [["create", ...url, "--input", "{}"], "omega deploy cron create needs --schedule \"<cron>\": five fields, or @hourly, @daily, @weekly or @monthly."],
      [["create", ...url, "--schedule", "* * * * *", "--timezone", "Mars/Olympus_Mons", "--input", "{}"], "timezone must be an IANA time zone name, such as Europe/Berlin."],
      [["create", ...url, "--schedule", "* * * * *"], "omega deploy cron create needs --input <json> or --input-file <file>: the input each run starts with."],
      [["create", ...url, "--schedule", "* * * * *", "--input", "{}", "--input-file", "x.json"], "Choose one: --input or --input-file."],
      [["create", ...url, "--schedule", "* * * * *", "--input", "{not json"], "--input must be JSON, such as '{\"name\": \"Ada\"}'."],
      [["list", ...url, "--schedule", "* * * * *"], "--schedule is for omega deploy cron create."],
      [["pause", ...url], "omega deploy cron pause needs the cron's id, as omega deploy cron list prints it. omega deploy cron pause|resume <cron-id> (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--json]"],
      [["delete", "cron_a", ...url], "omega deploy cron delete removes the cron, and it starts no more runs; add --yes to confirm."]
    ];
    for (const [args, sentence] of cases) {
      const run = capture();
      expect(await deployCommand(["cron", ...args], run.io), args.join(" ")).toBe(1);
      expect(run.err.join("\n"), args.join(" ")).toBe(sentence);
      expect(run.out).toEqual([]);
    }
    const verb = capture();
    expect(await deployCommand(["cron", "start", ...url], verb.io)).toBe(1);
    expect(verb.err.join("\n")).toContain("omega deploy cron takes create, list, pause, resume or delete.");
    const platform = capture();
    expect(await deployCommand(["cron", "list", "--control-plane", "https://app.futureagi.com", "--token-file", s.managementToken, "--name", "sample"], platform.io)).toBe(1);
    expect(platform.err.join("\n")).toContain("is the Future AGI platform");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect([...verb.err, ...platform.err].join("\n")).not.toContain("secret");
  });

  it("is on the deploy help page with its verbs, and named in the usage line", () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy cron create --control-plane <url> --token-file <path> --name <name> --schedule \"<cron>\"");
    expect(help).toContain("omega deploy cron list --control-plane <url> --token-file <path> --name <name> [--project <dir>] [--json]");
    expect(help).toContain("omega deploy cron pause|resume <cron-id>");
    expect(help).toContain("omega deploy cron delete <cron-id> --control-plane <url> --token-file <path> --name <name> --yes");
    const subcommands = /^omega deploy \[([^\]]*)\]/.exec(help.split("\n")[0]!)?.[1]?.split("|") ?? [];
    expect(subcommands).toContain("cron");
  });

  it("the help names omega dev as a server --url reaches, and no longer says omega dev runs no crons", () => {
    const help = deployHelp();
    expect(help).not.toContain("omega dev runs no crons");
    expect(help).toContain("in place of --control-plane, --token-file and --name (omega serve, or omega dev).");
  });

  it("shows the --url form of list, pause, resume and delete, so a cron made in Studio can be stopped", () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy cron list --url <served url> --token-file <path> [--json]");
    expect(help).toContain("omega deploy cron pause|resume <cron-id> --url <served url> --token-file <path> [--json]");
    expect(help).toContain("omega deploy cron delete <cron-id> --url <served url> --token-file <path> --yes [--json]");
    for (const verb of ["create", "list", "pause", "resume", "delete", "update", "run"] as const) {
      expect(cronUsage(verb)).toContain("--url <served url> --token-file <path>");
    }
  });
});

describe("omega deploy cron --url (a server you run)", () => {
  it("create sends the schedule and the run's input with the server's token, and prints the cron", async () => {
    const s = await scratch();
    const api = await deployment();
    const run = capture();
    expect(await deployCommand(["cron", "create", "--url", api.url, "--token-file", s.serverToken, "--schedule", "*/5 * * * *", "--timezone", "Europe/Berlin",
      "--entry", "greet", "--input", "{\"name\": \"Ada\"}"], run.io)).toBe(0);
    const post = api.seen.find((item) => item.method === "POST")!;
    expect(post).toEqual({
      method: "POST", url: "/studio/v1/crons", authorization: `Bearer ${SERVER_TOKEN}`,
      body: { schedule: "*/5 * * * *", input: { name: "Ada" }, timezone: "Europe/Berlin", entry: "greet" }
    });
    expect(run.out).toEqual([
      `Created cron cron_new on ${api.url}.`,
      "  Schedule        */5 * * * * (Europe/Berlin)",
      "  Next run        2026-11-12T10:05:00.000Z",
      "  Runs            a new stateless run of entry greet",
      `  Made by         ${mark(SERVER_TOKEN)} (this token)`
    ]);
    expect([...run.out, ...run.err].join("\n")).not.toContain(SERVER_TOKEN);
  });

  it("create on a thread, with the input from a file", async () => {
    const s = await scratch();
    const api = await deployment();
    const inputFile = path.join(s.dir, "input.json");
    await writeFile(inputFile, "{\"name\": \"Grace\"}");
    const run = capture();
    expect(await deployCommand(["cron", "create", "--url", api.url, "--token-file", s.serverToken, "--schedule", "@daily", "--thread", "thread_1", "--input-file", inputFile], run.io)).toBe(0);
    expect(api.seen.find((item) => item.method === "POST")).toMatchObject({ url: "/studio/v1/threads/thread_1/crons", body: { schedule: "@daily", input: { name: "Grace" } } });
    expect(run.out).toContain("  Runs            on thread thread_1 of entry greet");
  });

  it("list prints each cron, marks the ones this token made, and prints the list as JSON with --json", async () => {
    const s = await scratch();
    const api = await deployment();
    const run = capture();
    expect(await deployCommand(["cron", "list", "--url", api.url, "--token-file", s.serverToken], run.io)).toBe(0);
    expect(run.out[0]).toBe(`2 crons on ${api.url} (at most 50):`);
    expect(run.out[1]).toBe(`  cron_a  */5 * * * * (Europe/Berlin)  next 2026-11-12T10:05:00.000Z  last run none  last skipped none  stateless  made 2026-11-12T10:00:30.000Z by ${mark(SERVER_TOKEN)} (this token)`);
    expect(run.out[2]).toBe("  cron_b  @daily (UTC)  paused  last run none  last skipped 2026-11-12T09:00:00.000Z  thread thread_1  made 2026-11-12T10:00:30.000Z by sha256:000000000000");
    const json = capture();
    expect(await deployCommand(["cron", "list", "--url", api.url, "--token-file", s.serverToken, "--json"], json.io)).toBe(0);
    expect((JSON.parse(json.out.join("\n")) as { crons: Array<{ id: string }>; limit: number })).toMatchObject({ crons: [{ id: "cron_a" }, { id: "cron_b" }], limit: 50 });
  });

  it("pause, resume and delete send their requests", async () => {
    const s = await scratch();
    const api = await deployment();
    const url = ["--url", api.url, "--token-file", s.serverToken];
    const paused = capture();
    expect(await deployCommand(["cron", "pause", "cron_a", ...url], paused.io)).toBe(0);
    expect(paused.out).toEqual([`Paused cron cron_a on ${api.url}; it fires nothing until it is resumed.`]);
    const resumed = capture();
    expect(await deployCommand(["cron", "resume", "cron_a", ...url], resumed.io)).toBe(0);
    expect(resumed.out).toEqual([`Resumed cron cron_a on ${api.url}; next run 2026-11-12T10:05:00.000Z.`]);
    const deleted = capture();
    expect(await deployCommand(["cron", "delete", "cron_a", ...url, "--yes"], deleted.io)).toBe(0);
    expect(deleted.out).toEqual([`Deleted cron cron_a from ${api.url}.`]);
    expect(api.seen.filter((item) => item.url !== "/studio/v1/info").map((item) => [item.method, item.url, item.body])).toEqual([
      ["PATCH", "/studio/v1/crons/cron_a", { paused: true }],
      ["PATCH", "/studio/v1/crons/cron_a", { paused: false }],
      ["DELETE", "/studio/v1/crons/cron_a", undefined]
    ]);
  });

  it("says what the server answered: a refused token, a server without crons, a refusal's own sentence", async () => {
    const s = await scratch();
    const wrong = path.join(s.dir, "wrong-token");
    await writeFile(wrong, "not-the-token\n");
    const api = await deployment("omega serve", (seen) => {
      if (seen.method === "PATCH") return { status: 404, body: { error: { code: "not_found", message: "No cron has the id \"cron_x\" on this deployment." } } };
      return undefined;
    });
    const refused = capture();
    expect(await deployCommand(["cron", "list", "--url", api.url, "--token-file", wrong], refused.io)).toBe(1);
    expect(refused.err.join("\n")).toContain("did not accept its access token (401)");
    expect(refused.err.join("\n")).not.toContain("not-the-token");
    const missing = capture();
    expect(await deployCommand(["cron", "pause", "cron_x", "--url", api.url, "--token-file", s.serverToken], missing.io)).toBe(1);
    expect(missing.err.join("\n")).toBe(`${api.url}: No cron has the id "cron_x" on this deployment.`);
    const old = await deployment("omega serve", (seen) => seen.url === "/studio/v1/crons" ? { status: 404, body: { error: { code: "not_found", message: "route not found" } } } : undefined);
    const noRoutes = capture();
    expect(await deployCommand(["cron", "list", "--url", old.url, "--token-file", s.serverToken], noRoutes.io)).toBe(1);
    expect(noRoutes.err.join("\n")).toBe(`${old.url} has no cron routes: it runs an omega without crons. Deploy it again with this omega.`);
  });

  it("follows no redirect: a request answered with one is refused, and nothing reaches where it points", async () => {
    const s = await scratch();
    const elsewhere = await deployment();
    const api = await redirecting(elsewhere.url);
    const url = ["--url", api.url, "--token-file", s.serverToken];
    const listed = capture();
    expect(await deployCommand(["cron", "list", ...url], listed.io)).toBe(1);
    expect(listed.err.join("\n")).toContain("redirect");
    const created = capture();
    expect(await deployCommand(["cron", "create", ...url, "--schedule", "@daily", "--input", "{\"name\": \"Ada\"}"], created.io)).toBe(1);
    expect(created.err.join("\n")).toContain("redirect");
    expect(api.seen.filter((line) => line !== "GET /studio/v1/info")).toEqual(["GET /studio/v1/crons", "POST /studio/v1/crons"]);
    expect(elsewhere.seen).toEqual([]);
    expect([...listed.out, ...listed.err, ...created.out, ...created.err].join("\n")).not.toContain(SERVER_TOKEN);
  });

  it("prints a server's own refusal without terminal controls, with the token redacted, and at most 500 characters of it", async () => {
    const s = await scratch();
    const raw = `\u001b[2J\u009b${"a".repeat(490)}${SERVER_TOKEN}${"b".repeat(100)}`;
    const api = await deployment("omega serve", (seen) => seen.method === "PATCH" ? { status: 400, body: { error: { code: "invalid_cron", message: raw } } } : undefined);
    const run = capture();
    expect(await deployCommand(["cron", "pause", "cron_a", "--url", api.url, "--token-file", s.serverToken], run.io)).toBe(1);
    // r5: normalisedForDisplay deletes each escape sequence whole (ESC [2J, and C1 CSI with its final byte, the first "a").
    expect(run.err.join("\n")).toBe(`${api.url}: ${"a".repeat(489)}[redacted]b…`);
    expect(run.err.join("\n")).not.toContain("test-dep");
  });

  it("--json keeps the answer's data and writes DEL and C1 controls as escapes", async () => {
    const s = await scratch();
    const id = "cron_\u0085x";
    const schedule = "*/5 * * * *\u007f";
    const api = await deployment("omega serve", (seen) => seen.url === "/studio/v1/crons" ? { status: 200, body: { crons: [view(id, { schedule })], limit: 50 } } : undefined);
    const run = capture();
    expect(await deployCommand(["cron", "list", "--url", api.url, "--token-file", s.serverToken, "--json"], run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).not.toMatch(/[\u007f-\u009f]/);
    expect(text).toContain("cron_\\u0085x");
    expect(text).toContain("\\u007f");
    expect((JSON.parse(text) as { crons: Array<{ id: string; schedule: string }> }).crons[0]).toMatchObject({ id, schedule });
  });

  it("reads at most 1 MiB of an answer", async () => {
    const s = await scratch();
    const api = await deployment("omega serve", (seen) => seen.url === "/studio/v1/crons"
      ? { status: 200, body: { crons: [], limit: 50, padding: "x".repeat(1_100_000) } } : undefined);
    const run = capture();
    expect(await deployCommand(["cron", "list", "--url", api.url, "--token-file", s.serverToken], run.io)).toBe(1);
    expect(run.err.join("\n")).toBe(`${api.url} answered with more than 1 MiB, which this command does not read.`);
    expect(run.out).toEqual([]);
  });

  it("omega dev serves the cron routes: create, list, pause, resume and delete send their requests and print the answers", async () => {
    const s = await scratch();
    const api = await deployment("omega dev");
    const url = ["--url", api.url, "--token-file", s.serverToken];
    const created = capture();
    expect(await deployCommand(["cron", "create", ...url, "--schedule", "*/5 * * * *", "--timezone", "Europe/Berlin", "--entry", "greet",
      "--input", "{\"name\": \"Ada\"}"], created.io)).toBe(0);
    expect(created.out[0]).toBe(`Created cron cron_new on ${api.url}.`);
    const listed = capture();
    expect(await deployCommand(["cron", "list", ...url], listed.io)).toBe(0);
    expect(listed.out[0]).toBe(`2 crons on ${api.url} (at most 50):`);
    const json = capture();
    expect(await deployCommand(["cron", "list", ...url, "--json"], json.io)).toBe(0);
    const list = JSON.parse(json.out.join("\n")) as Record<string, unknown>;
    expect(list).toMatchObject({ crons: [{ id: "cron_a" }, { id: "cron_b" }], limit: 50 });
    expect(Object.hasOwn(list, "dev")).toBe(false);
    const paused = capture();
    expect(await deployCommand(["cron", "pause", "cron_a", ...url], paused.io)).toBe(0);
    expect(paused.out).toEqual([`Paused cron cron_a on ${api.url}; it fires nothing until it is resumed.`]);
    const resumed = capture();
    expect(await deployCommand(["cron", "resume", "cron_a", ...url], resumed.io)).toBe(0);
    expect(resumed.out).toEqual([`Resumed cron cron_a on ${api.url}; next run 2026-11-12T10:05:00.000Z.`]);
    const deleted = capture();
    expect(await deployCommand(["cron", "delete", "cron_a", ...url, "--yes"], deleted.io)).toBe(0);
    expect(deleted.out).toEqual([`Deleted cron cron_a from ${api.url}.`]);
    expect(api.seen.map((item) => [item.method, item.url, item.body])).toEqual([
      ["POST", "/studio/v1/crons", { schedule: "*/5 * * * *", input: { name: "Ada" }, timezone: "Europe/Berlin", entry: "greet" }],
      ["GET", "/studio/v1/crons", undefined],
      ["GET", "/studio/v1/crons", undefined],
      ["PATCH", "/studio/v1/crons/cron_a", { paused: true }],
      ["PATCH", "/studio/v1/crons/cron_a", { paused: false }],
      ["DELETE", "/studio/v1/crons/cron_a", undefined]
    ]);
    expect(api.seen.every((item) => item.authorization === `Bearer ${SERVER_TOKEN}`)).toBe(true);
    const printed = [created, listed, json, paused, resumed, deleted].flatMap((run) => [...run.out, ...run.err]).join("\n");
    expect(printed).not.toContain(SERVER_TOKEN);
    expect(printed).not.toContain("omega dev runs no crons");
    expect(printed).not.toContain("has no cron routes");
  });

  it("sends each verb's own request first: no /studio/v1/info request before it", async () => {
    const s = await scratch();
    const api = await deployment();
    const url = ["--url", api.url, "--token-file", s.serverToken];
    expect(await deployCommand(["cron", "list", ...url], capture().io)).toBe(0);
    expect(await deployCommand(["cron", "pause", "cron_a", ...url], capture().io)).toBe(0);
    expect(api.seen.map((item) => `${item.method} ${item.url}`)).toEqual(["GET /studio/v1/crons", "PATCH /studio/v1/crons/cron_a"]);
  });
});

describe("omega deploy cron --control-plane", () => {
  it("finds the deployment's URL with the control plane's token and calls it with the deployment's own saved token", async () => {
    const s = await scratch();
    const api = await deployment();
    controlPlaneTokenStore(s.dir, BASE, "sample").save(SERVER_TOKEN, ID);
    const run = capture();
    const args = ["list", "--control-plane", BASE, "--token-file", s.managementToken, "--name", "sample", "--project", s.dir];
    expect(await deployCronCommand(args, run.io, createDeployOutputRedactor(), () => client(api.url))).toBe(0);
    expect(run.out[0]).toBe("2 crons on sample (at most 50):");
    expect(api.seen.map((item) => [item.url, item.authorization])).toEqual([["/studio/v1/crons", `Bearer ${SERVER_TOKEN}`]]);
    expect([...run.out, ...run.err].join("\n")).not.toContain(SERVER_TOKEN);
    expect([...run.out, ...run.err].join("\n")).not.toContain(MANAGEMENT_TOKEN);
  });

  it("refuses when the project holds no saved token for the deployment, or the deployment has no URL", async () => {
    const s = await scratch();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const args = ["list", "--control-plane", BASE, "--token-file", s.managementToken, "--name", "sample", "--project", s.dir];
    await expect(deployCronCommand(args, capture().io, createDeployOutputRedactor(), () => client("https://served.example")))
      .rejects.toThrow(`No saved access token for sample in ${s.dir}. Run this in the project that deployed it (--project <dir>), or pass --url <served url> --token-file <its token file>.`);
    await expect(deployCronCommand(args, capture().io, createDeployOutputRedactor(), () => client(null))).rejects.toThrow("sample has no URL yet");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends the deployment's token only to an https URL, or plain http on this machine", async () => {
    const s = await scratch();
    controlPlaneTokenStore(s.dir, BASE, "sample").save(SERVER_TOKEN, ID);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const args = ["list", "--control-plane", BASE, "--token-file", s.managementToken, "--name", "sample", "--project", s.dir];
    for (const url of ["http://served.example", "http://192.0.2.7:8080", "https://user:secret@served.example"]) {
      await expect(deployCronCommand(args, capture().io, createDeployOutputRedactor(), () => client(url)), url)
        .rejects.toThrow(FOUND_URL_REFUSAL);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    const api = await deployment();
    const run = capture();
    expect(await deployCronCommand(args, run.io, createDeployOutputRedactor(), () => client(api.url))).toBe(0);
    expect(run.out[0]).toBe("2 crons on sample (at most 50):");
  });
});
