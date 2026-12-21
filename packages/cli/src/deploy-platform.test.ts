import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";
import {
  API_KEY, capture, fakePlatform, ID, SECRET_KEY, VIEW, workdir, type Fake, type Seen, type Workdir
} from "./deploy-platform-fixture.js";

// Loopback fakes only: a fake Future AGI session exchange and a fake omega-deploy/1 platform, on one 127.0.0.1 server.
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

async function setup(options: Parameters<typeof fakePlatform>[0] = {}): Promise<{ fake: Fake; work: Workdir; env: NodeJS.ProcessEnv }> {
  const fake = await fakePlatform(options), work = await workdir();
  cleanups.push(fake.close, work.cleanup);
  // There is no default host: every platform test names both the platform and the key exchange (the same loopback fake).
  return { fake, work, env: { OMEGA_PLATFORM_URL: fake.origin, OMEGA_PLATFORM_FA_URL: fake.origin } };
}
async function project(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-platform-project-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, "project");
  await cp(FIXTURE, target, { recursive: true });
  return target;
}
const bearer = (value: string | string[] | undefined) => String(value ?? "");
const SECRETS = (fake: Fake) => [API_KEY, SECRET_KEY, ...fake.issued];

const viaKeys = (fake: Fake) => fake.platform.filter((seen) => seen.headers["x-api-key"] !== undefined || seen.headers["x-secret-key"] !== undefined);
const viaBearer = (fake: Fake) => fake.platform.filter((seen) => seen.headers.authorization !== undefined);
const ROUTE = "/omega/api/workspace/deployments";
const REJECTED_LINE = "Future AGI refused the deploy request's credentials (HTTP 401).";
const GATEWAY_FORBIDDEN_LINE = "Future AGI refused the deploy request (HTTP 403). Check OMEGA_PLATFORM_FA_URL and the key pair in --token-file.";
const UNSAFE_TOKEN_LINE = "The Future AGI platform returned an unsafe deployment access token; nothing was saved.";
const ORIGIN_LINE = (origin: string) => `The deploy origin must be the Future AGI sign-in origin (OMEGA_PLATFORM_FA_URL); ${origin} is not.`;
const ADMIN_LINE = "Creating a hosted deployment needs a workspace admin's key.";
const SCOPE_LINE = "The organization or workspace you named does not match this key's sign-in.";
const json = (res: ServerResponse, status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
const expectKeyPairOnly = (seen: Seen) => {
  expect(seen.headers["x-api-key"], seen.url).toBe(API_KEY);
  expect(seen.headers["x-secret-key"], seen.url).toBe(SECRET_KEY);
  expect(seen.headers.authorization, seen.url).toBeUndefined();
};
const expectBearerOnly = (seen: Seen) => {
  expect(seen.headers["x-api-key"], seen.url).toBeUndefined();
  expect(seen.headers["x-secret-key"], seen.url).toBeUndefined();
  expect(bearer(seen.headers.authorization), seen.url).toMatch(/^Bearer omega_delegate_/u);
};

describe("omega deploy --platform: the key pair on the Future AGI origin's deploy routes", () => {
  // OMEGA_PLATFORM_FA_URL is the one required host: the deploy base is that origin plus /omega/api.
  it("create calls POST, then GET, <FA origin>/omega/api/workspace/deployments[/{id}] with the key pair, no Authorization and no exchange", async () => {
    const { fake, work } = await setup();
    const run = capture({ OMEGA_PLATFORM_FA_URL: fake.origin });
    const code = await deployCommand(["--platform", "--project", await project(), "--token-file", work.keyFile], run.io);
    expect(run.err).toEqual([FA_LINE(fake.origin)]);
    expect(code).toBe(0);
    expect(run.out.join("\n")).toContain("Deployed serve-fixture revision 2");
    expect(fake.platform.length).toBeGreaterThanOrEqual(2);
    expect([fake.platform[0]!.method, fake.platform[0]!.url]).toEqual(["POST", ROUTE]);
    for (const seen of fake.platform.slice(1)) expect([seen.method, seen.url]).toEqual(["GET", `${ROUTE}/${ID}`]);
    for (const seen of fake.platform) expectKeyPairOnly(seen);
    expect(fake.exchanges).toEqual([]);
    expect(fake.other).toEqual([]);
    for (const secret of SECRETS(fake)) expect(run.text()).not.toContain(secret);
  });

  it("list calls GET <FA origin>/omega/api/workspace/deployments with the key pair and no Authorization", async () => {
    const { fake, work } = await setup();
    const run = capture({ OMEGA_PLATFORM_FA_URL: fake.origin });
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(0);
    expect(run.out.join("\n")).toContain("serve-fixture");
    expect(fake.platform.map((seen) => [seen.method, seen.url])).toEqual([["GET", ROUTE]]);
    expectKeyPairOnly(fake.platform[0]!);
    expect(fake.exchanges).toEqual([]);
  });

  it("status calls GET on the list and the deployment (and its health) with the key pair and no Authorization", async () => {
    const { fake, work } = await setup();
    const run = capture({ OMEGA_PLATFORM_FA_URL: fake.origin });
    expect(await deployCommand(["status", "--platform", "--name", "serve-fixture", "--token-file", work.keyFile], run.io)).toBe(0);
    expect(run.out.join("\n")).toContain("serve-fixture: revision 2 live");
    expect(fake.platform.map((seen) => seen.url)).toEqual([ROUTE, `${ROUTE}/${ID}`, `${ROUTE}/${ID}/health`]);
    for (const seen of fake.platform) expectKeyPairOnly(seen);
    expect(fake.exchanges).toEqual([]);
  });

  it("sends --org and --workspace with the key pair only when given", async () => {
    const { fake, work, env } = await setup();
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile, "--org", "org-fixture-1", "--workspace", "ws-fixture-2"], capture(env).io)).toBe(0);
    expect(fake.platform[0]!.headers["x-organization-id"]).toBe("org-fixture-1");
    expect(fake.platform[0]!.headers["x-workspace-id"]).toBe("ws-fixture-2");
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], capture(env).io)).toBe(0);
    expect(fake.platform[1]!.headers["x-organization-id"]).toBeUndefined();
    expect(fake.platform[1]!.headers["x-workspace-id"]).toBeUndefined();
  });

  it("the key pair guard admits only the FA origin's deploy routes and the exchange POST", async () => {
    const platform = await import("./deploy-platform.js");
    const allowed = (platform as unknown as Record<string, unknown>).platformKeyPairAllowed as (url: string, method: string, origin: string) => boolean;
    const o = "https://fa.fixture.example";
    for (const [url, method] of [
      [`${o}${ROUTE}`, "GET"], [`${o}${ROUTE}`, "POST"], [`${o}${ROUTE}/dep-1`, "GET"], [`${o}${ROUTE}/dep-1/health`, "GET"],
      [`${o}${ROUTE}?cursor=x`, "GET"], [`${o}/accounts/omega/session-exchange/`, "POST"]
    ] as const) expect(allowed(url, method, o), `${method} ${url}`).toBe(true);
    for (const [url, method] of [
      [`${o}/omega/api/workspace/other`, "GET"], [`${o}/omega/api/workspace/deploymentsX`, "GET"], [`${o}${ROUTE}X/1`, "GET"],
      [`${o}${ROUTE}/../other`, "GET"], [`${o}/omega/v1/workspace/deployments`, "GET"], [`${o}/workspace/deployments`, "GET"],
      [`https://other.fixture.example${ROUTE}`, "GET"], [`${o}:8443${ROUTE}`, "GET"], [`http://fa.fixture.example${ROUTE}`, "GET"],
      [`${o}/accounts/omega/session-exchange/`, "GET"], [`${o}/accounts/omega/session-exchange/x`, "POST"], ["not a url", "GET"]
    ] as const) expect(allowed(url, method, o), `${method} ${url}`).toBe(false);
  });

  it("the key pair guard reads the parsed segments of the final request URL: a path that collapses onto a guarded route, or holds an empty or dot segment, never carries the key pair", async () => {
    const platform = await import("./deploy-platform.js");
    const allowed = (platform as unknown as Record<string, unknown>).platformKeyPairAllowed as (url: string, method: string, origin: string) => boolean;
    const o = "https://fa.fixture.example";
    for (const relative of ["../../omega/api/workspace/deployments", "./../../omega/api/workspace/deployments/dep-1"]) {
      // A custom base such as /x/y/.. is refused when it is read; joined here directly, its request URL, which the URL
      // parser collapses onto the guarded route, still carries no key pair.
      expect(new URL(`${o}/x/y/${relative}`).pathname.startsWith(ROUTE), relative).toBe(true);
      expect(allowed(`${o}/x/y/${relative}`, "GET", o), relative).toBe(false);
    }
    for (const url of [
      `${o}/custom/../omega/api/workspace/deployments`, `${o}/x/..${ROUTE}`, `${o}${ROUTE}/../../other`, `${o}/omega/api/workspace/./deployments`,
      `${o}/omega/api//workspace/deployments`, `${o}${ROUTE}//dep-1`, `${o}${ROUTE}/`, `${o}//omega/api/workspace/deployments`,
      `${o}${ROUTE}/%2e%2e/x`, `${o}/accounts/omega/../omega/session-exchange/`
    ]) expect(allowed(url, url.includes("session-exchange") ? "POST" : "GET", o), url).toBe(false);
    expect(allowed(`${o}${ROUTE}/dep-1`, "GET", o)).toBe(true);
    expect(allowed(`${o}/accounts/omega/session-exchange/`, "POST", o)).toBe(true);
  });

  it("the key pair guard refuses an encoded slash, backslash or dot in any path segment, in either case, or encoded again", async () => {
    const platform = await import("./deploy-platform.js");
    const allowed = (platform as unknown as Record<string, unknown>).platformKeyPairAllowed as (url: string, method: string, origin: string) => boolean;
    const o = "https://fa.fixture.example";
    for (const url of [
      `${o}${ROUTE}/a%2Fb`, `${o}${ROUTE}/a%2fb`, `${o}${ROUTE}/a%5Cb`, `${o}${ROUTE}/a%5cb`, `${o}${ROUTE}/a%2Eb`, `${o}${ROUTE}/a%2eb`,
      `${o}${ROUTE}/dep-1%2F..%2Fother`, `${o}${ROUTE}/dep-1/health%2e`, `${o}/omega/api/workspace%2Fdeployments`,
      `${o}${ROUTE}/a%252Fb`, `${o}${ROUTE}/a%255cb`, `${o}${ROUTE}/a%25252eb`
    ]) expect(allowed(url, "GET", o), url).toBe(false);
    expect(allowed(`${o}${ROUTE}/dep-1`, "GET", o)).toBe(true);
  });

  it("exposes the platform constants: default FA host, the gateway mount /omega/api", async () => {
    const platform = await import("./deploy-platform.js");
    expect(platform.PLATFORM_DEPLOY_BASE_DEFAULT).toBeUndefined();
    expect(platform.PLATFORM_FA_BASE_DEFAULT).toBe("https://app.futureagi.com");
    expect(platform.PLATFORM_DEPLOY_PATH).toBe("/omega/api");
    expect(platform.PLATFORM_EXCHANGE_FIELD).toBe("accessToken");
    expect(platform.PLATFORM_ASSERTION_MAX_LENGTH).toBe(8192);
    const fromFa = platform.resolvePlatformDeploy({ OMEGA_PLATFORM_FA_URL: "http://127.0.0.1:8" }, {});
    expect(fromFa.controlPlane.href).toBe("http://127.0.0.1:8/omega/api");
    const resolved = platform.resolvePlatformDeploy({ OMEGA_PLATFORM_URL: "http://127.0.0.1:8/custom", OMEGA_PLATFORM_FA_URL: "http://127.0.0.1:8" }, {});
    expect(resolved.contract).toBe("omega-deploy/1");
    expect(resolved.controlPlane.href).toBe("http://127.0.0.1:8/custom");
    expect(JSON.stringify(resolved)).not.toContain("omega_delegate_");
    expect(() => platform.resolvePlatformDeploy({ OMEGA_PLATFORM_URL: "http://127.0.0.1:9", OMEGA_PLATFORM_FA_URL: "http://127.0.0.1:8" }, {})).toThrow(ORIGIN_LINE("http://127.0.0.1:9"));
  });
});

describe("omega deploy --platform: the exchange fallback on a 401", () => {
  it("create falls back per request: one exchange, then one Bearer request without key headers, each assertion used once", async () => {
    const { fake, work, env } = await setup({ keyPair: "reject" });
    const run = capture(env);
    expect(await deployCommand(["--platform", "--project", await project(), "--token-file", work.keyFile], run.io)).toBe(0);
    expect(run.out.join("\n")).toContain("Deployed serve-fixture revision 2");
    const keyed = viaKeys(fake), bearers = viaBearer(fake);
    expect(bearers.length).toBeGreaterThanOrEqual(2);
    expect(keyed.length).toBe(bearers.length);
    expect(fake.platform.length).toBe(keyed.length + bearers.length);
    expect(fake.exchanges.length).toBe(bearers.length);
    keyed.forEach(expectKeyPairOnly);
    bearers.forEach(expectBearerOnly);
    bearers.forEach((seen, index) => expect(bearer(seen.headers.authorization)).toBe(`Bearer ${fake.issued[index]}`));
    expect(bearers[0]!.method).toBe("POST");
    for (const seen of fake.exchanges) {
      expect(seen.method).toBe("POST");
      expect(seen.headers["x-api-key"]).toBe(API_KEY);
      expect(seen.headers["x-secret-key"]).toBe(SECRET_KEY);
      expect(seen.headers.authorization).toBeUndefined();
      // Exactly the one audience; never a "count" (FA refuses a count with an API key).
      expect(JSON.parse(seen.body)).toEqual({ audience: "omega-squad" });
    }
    for (const secret of SECRETS(fake)) expect(run.text()).not.toContain(secret);
  });

  it("list and status fall back to exactly one exchange and one Bearer request each", async () => {
    const { fake, work, env } = await setup({ keyPair: "reject" });
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], capture(env).io)).toBe(0);
    expect(fake.platform.map((seen) => [seen.url, seen.headers.authorization === undefined ? "keys" : "bearer"])).toEqual([[ROUTE, "keys"], [ROUTE, "bearer"]]);
    expect(fake.exchanges.length).toBe(1);
    const status = capture(env);
    expect(await deployCommand(["status", "--platform", "--name", "serve-fixture", "--token-file", work.keyFile], status.io)).toBe(0);
    expect(status.out.join("\n")).toContain("serve-fixture: revision 2 live");
    expect(fake.exchanges.length).toBe(4);
    const used = viaBearer(fake).map((seen) => bearer(seen.headers.authorization));
    expect(new Set(used).size).toBe(4);
    used.forEach((value, index) => expect(value).toBe(`Bearer ${fake.issued[index]}`));
  });

  it("a second 401 prints one line and makes no third request", async () => {
    const { fake, work, env } = await setup({ keyPair: "reject", platform: (_req, res) => { json(res, 401, { detail: "BODY-MARKER" }); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([FA_LINE(fake.origin), REJECTED_LINE]);
    expect(run.out).toEqual([]);
    expect(run.text()).not.toContain("BODY-MARKER");
    expect(fake.platform.length).toBe(2);
    expect(fake.exchanges.length).toBe(1);
  });

  it("an expired assertion in the fallback is retried once, after a fresh exchange", async () => {
    let bearers = 0;
    const { fake, work, env } = await setup({
      keyPair: "reject",
      platform: (_req, res) => { bearers += 1; if (bearers > 1) return false; json(res, 401, { code: "omega_assertion_rejected", reason: "expired_assertion" }); return true; }
    });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(0);
    expect(run.out.join("\n")).toContain("serve-fixture");
    expect(fake.exchanges.length).toBe(2);
    expect(viaBearer(fake).map((seen) => bearer(seen.headers.authorization))).toEqual([`Bearer ${fake.issued[0]}`, `Bearer ${fake.issued[1]}`]);
    expect(viaKeys(fake).length).toBe(1);
  });

  it("an assertion that is rejected again after its one retry prints one line and makes no further request", async () => {
    const { fake, work, env } = await setup({ keyPair: "reject", platform: (_req, res) => { json(res, 401, { code: "omega_assertion_rejected", reason: "expired_assertion" }); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([FA_LINE(fake.origin), REJECTED_LINE]);
    expect(viaBearer(fake).length).toBe(2);
    expect(fake.platform.length).toBe(3);
    expect(fake.exchanges.length).toBe(2);
  });
});

describe("omega deploy --platform: logs, revisions, rollback and teardown", () => {
  const AT = "2026-11-19T10:00:00Z";
  const revision = (number: number, status: string) => ({
    revision: number, status, message: null, changeMessage: null, createdAt: AT, bundle: null, build: null, env: {}, secretRefs: [], studio: true, image: null, checks: null
  });
  const OPERATION = { seq: 2, action: "deploy", revision: 2, by: "account-1", startedAt: AT, status: "live", message: null, endedAt: AT };
  const DETAIL = {
    schemaVersion: "omega-workspace-deployments/v1", ...VIEW, kind: "project", revisionCount: 2, createdAt: AT, updatedAt: AT, observe: null, deletion: null,
    operation: OPERATION, revisions: [revision(2, "live"), revision(1, "superseded")], history: [], health: { status: "ok", httpStatus: 200, revision: 2, checkedAt: AT }
  };
  const ROLLED_BACK = { ...DETAIL, revision: 1, liveRevision: 1, operation: { ...OPERATION, seq: 3, action: "rollback", revision: 1 }, revisions: [revision(2, "superseded"), revision(1, "live")] };
  const LOG_FRAMES = `event: log\ndata: ${JSON.stringify({ at: AT, line: "fixture runtime line", source: "runtime", revision: 2 })}\n\nevent: end\ndata: {"reason":"complete"}\n\n`;
  const routes = (req: IncomingMessage, res: ServerResponse): boolean => {
    const route = String(req.url ?? "").split("?")[0]!.replace(/^.*\/workspace\/deployments/u, "");
    if (req.method === "GET" && route === `/${ID}`) { json(res, 200, DETAIL); return true; }
    if (req.method === "GET" && route === `/${ID}/logs`) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(LOG_FRAMES); return true; }
    if (req.method === "POST" && route === `/${ID}/revisions/1/rollback`) { json(res, 200, ROLLED_BACK); return true; }
    if (req.method === "DELETE" && route === `/${ID}`) {
      json(res, 202, { deployment: { id: ID, name: VIEW.name }, operation: { id: "del-0123456789abcdef", kind: "delete", status: "deleting", idempotencyKey: String(req.headers["idempotency-key"] ?? ""), actor: "account-1", acceptedAt: AT } });
      return true;
    }
    return false;
  };
  const sent = (fake: Fake) => fake.platform.map((seen) => [seen.method, seen.url.split("?")[0]]);

  it.each([
    ["logs", ["logs"], [["GET", ROUTE], ["GET", `${ROUTE}/${ID}/logs`]], "fixture runtime line"],
    ["revisions", ["revisions"], [["GET", ROUTE], ["GET", `${ROUTE}/${ID}`]], "serve-fixture: 2 revisions"],
    ["rollback", ["rollback", "1", "--yes"], [["GET", ROUTE], ["GET", `${ROUTE}/${ID}`], ["POST", `${ROUTE}/${ID}/revisions/1/rollback`]], "Rolled back serve-fixture: revision 1 is live (revision 2 was)."],
    ["teardown", ["teardown", "--yes"], [["GET", ROUTE], ["DELETE", `${ROUTE}/${ID}`]], "Teardown accepted for serve-fixture"]
  ] as const)("%s --platform calls the deploy routes with the key pair only, exits 0 and prints no secret", async (_verb, args, requests, line) => {
    const { fake, work, env } = await setup({ platform: routes });
    const run = capture(env);
    expect(await deployCommand([...args, "--platform", "--name", "serve-fixture", "--token-file", work.keyFile], run.io), run.text()).toBe(0);
    expect(run.out.join("\n")).toContain(line);
    expect(sent(fake)).toEqual(requests);
    for (const seen of fake.platform) expectKeyPairOnly(seen);
    expect(fake.exchanges).toEqual([]);
    expect(fake.other).toEqual([]);
    for (const secret of SECRETS(fake)) expect(run.text()).not.toContain(secret);
  });

  it("teardown --platform falls back to one exchange and one Bearer request per call when the gateway refuses the key pair", async () => {
    const { fake, work, env } = await setup({ platform: routes, keyPair: "reject" });
    const run = capture(env);
    expect(await deployCommand(["teardown", "--platform", "--name", "serve-fixture", "--yes", "--token-file", work.keyFile], run.io), run.text()).toBe(0);
    expect(viaBearer(fake).map((seen) => [seen.method, seen.url])).toEqual([["GET", ROUTE], ["DELETE", `${ROUTE}/${ID}`]]);
    for (const seen of viaBearer(fake)) expectBearerOnly(seen);
    expect(fake.exchanges).toHaveLength(2);
    for (const secret of SECRETS(fake)) expect(run.text()).not.toContain(secret);
  });

  it("a 403 on rollback prints the gateway line, not the create-admin line, exits 1 and echoes no body", async () => {
    const { work, env } = await setup({ platform: (req, res) => {
      if (req.method === "POST") { json(res, 403, { detail: "BODY-MARKER", code: "permission_denied" }); return true; }
      return routes(req, res);
    } });
    const run = capture(env);
    expect(await deployCommand(["rollback", "1", "--yes", "--platform", "--name", "serve-fixture", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain(GATEWAY_FORBIDDEN_LINE);
    expect(run.err.join("\n")).not.toContain(ADMIN_LINE);
    expect(run.text()).not.toContain("BODY-MARKER");
  });

  it("rotate-token --platform is still refused before any request: a platform deploy keeps no access token to replace", async () => {
    const { fake, work, env } = await setup({ platform: routes });
    const run = capture(env);
    expect(await deployCommand(["rotate-token", "--platform", "--name", "serve-fixture", "--yes", "--token-file", work.keyFile], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("omega deploy rotate-token does not use the Future AGI platform yet");
    expect(requestsAt(fake)).toEqual([]);
  });
});

describe("omega deploy --platform: gateway refusals", () => {
  it("a 403 on create prints the workspace admin line, exits 1 and echoes no body", async () => {
    const { work, env } = await setup({ platform: (req, res) => { if (req.method !== "POST") return false; json(res, 403, { detail: "BODY-MARKER", code: "permission_denied" }); return true; } });
    const run = capture(env);
    expect(await deployCommand(["--platform", "--project", await project(), "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([FA_LINE(String(env.OMEGA_PLATFORM_FA_URL)), ADMIN_LINE]);
    expect(run.text()).not.toContain("BODY-MARKER");
  });

  it("a 403 omega_scope_mismatch prints the organization or workspace line, exits 1 and echoes no body", async () => {
    const { fake, work, env } = await setup({ platform: (_req, res) => { json(res, 403, { detail: "BODY-MARKER", code: "omega_scope_mismatch" }); return true; } });
    for (const args of [["list"], ["list", "--org", "org-fixture-1"], ["--project", await project()]]) {
      const run = capture(env);
      expect(await deployCommand([...args, "--platform", "--token-file", work.keyFile], run.io), args.join(" ")).toBe(1);
      expect(run.err, args.join(" ")).toEqual([FA_LINE(fake.origin), SCOPE_LINE]);
      expect(run.text()).not.toContain("BODY-MARKER");
    }
  });

  it.each([
    ["GET 403", 403, {}, GATEWAY_FORBIDDEN_LINE],
    ["429 with Retry-After", 429, { "retry-after": "17" }, "Future AGI is rate-limiting deploy requests; retry after 17 s."],
    ["429 without Retry-After", 429, {}, "Future AGI is rate-limiting deploy requests; retry later."],
    ["503", 503, {}, "The Future AGI deploy gateway is unavailable right now; try again later."]
  ] as const)("a gateway %s on list and status prints one fixed line with the platform advice, exits 1 and echoes no body", async (_name, status, headers, line) => {
    const { fake, work, env } = await setup({ platform: (_req, res) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify({ detail: "BODY-MARKER" })); return true; } });
    for (const args of [["list"], ["status", "--name", "serve-fixture"]]) {
      const run = capture(env);
      expect(await deployCommand([...args, "--platform", "--token-file", work.keyFile], run.io), args.join(" ")).toBe(1);
      expect(run.err, args.join(" ")).toEqual([FA_LINE(fake.origin), line]);
      expect(run.out, args.join(" ")).toEqual([]);
      expect(run.text(), args.join(" ")).not.toContain("BODY-MARKER");
      expect(run.text(), args.join(" ")).not.toContain("OMEGA_CONTROL_PLANE_TOKEN");
    }
    expect(fake.exchanges).toEqual([]);
  });

  it("a key-pair request answered with a cross-origin 307 makes no request to the second server", async () => {
    const second = await fakePlatform();
    cleanups.push(second.close);
    const { fake, work, env } = await setup({ platform: (_req, res) => { res.writeHead(307, { location: `${second.origin}${ROUTE}` }); res.end(); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([FA_LINE(fake.origin), "Future AGI platform redirected the request; redirects are refused"]);
    expect(viaKeys(fake).length).toBe(1);
    expect(requestsAt(second)).toEqual([]);
  });
});

describe("omega deploy --platform: platform not serving Deployments", () => {
  it("a 404 on the deployments path prints the prerequisite line and exits 1", async () => {
    const { fake, work, env } = await setup({ platform: (_req, res) => { res.writeHead(404).end("nothing here"); return true; } });
    const host = new URL(fake.origin).host;
    for (const args of [["list"], ["status", "--name", "serve-fixture"], ["--project", await project()]]) {
      const run = capture(env);
      expect(await deployCommand([...args, "--platform", "--token-file", work.keyFile], run.io), args.join(" ")).toBe(1);
      expect(run.err, args.join(" ")).toEqual([FA_LINE(fake.origin), `the Future AGI platform at ${host} does not serve Deployments yet (OMEGA_PLATFORM_URL selects another). Self-hosted: set OMEGA_PLATFORM_FA_URL to the origin you open the Future AGI app on (it serves /omega/api), such as http://localhost:3080, not the API origin`]);
      expect(run.out.join("\n")).not.toContain("Deployed ");
    }
  });

  it("a 405 prints the same prerequisite line", async () => {
    const { fake, work, env } = await setup({ platform: (_req, res) => { res.writeHead(405).end(); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([FA_LINE(fake.origin), `the Future AGI platform at ${new URL(fake.origin).host} does not serve Deployments yet (OMEGA_PLATFORM_URL selects another). Self-hosted: set OMEGA_PLATFORM_FA_URL to the origin you open the Future AGI app on (it serves /omega/api), such as http://localhost:3080, not the API origin`]);
  });

  it("an unreachable platform prints the same one line and exits 1", async () => {
    const live = await fakePlatform(), dead = await fakePlatform(), work = await workdir();
    const deadOrigin = dead.origin;
    await dead.close();
    cleanups.push(live.close, work.cleanup);
    // The deploy base is the sign-in origin, so an unreachable sign-in origin is an unreachable platform.
    const run = capture({ OMEGA_PLATFORM_FA_URL: deadOrigin });
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([`Future AGI key exchange: ${deadOrigin}`, `the Future AGI platform at ${new URL(deadOrigin).host} does not serve Deployments yet (OMEGA_PLATFORM_URL selects another). Self-hosted: set OMEGA_PLATFORM_FA_URL to the origin you open the Future AGI app on (it serves /omega/api), such as http://localhost:3080, not the API origin`]);
    expect(requestsAt(live)).toEqual([]);
  });
});

describe("omega deploy --platform: the session exchange is bounded and strict", () => {
  const MARK = "BODY-MARKER-must-not-echo";
  it("a refused exchange exits 1 with one plain line and no body echo, and no platform request", async () => {
    const { fake, work, env } = await setup({ keyPair: "reject", exchange: (_n, _req, res) => { res.writeHead(403, { "content-type": "application/json" }); res.end(JSON.stringify({ detail: MARK })); return true; } });
    for (const json of [false, true]) {
      const run = capture(env);
      expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile, ...(json ? ["--json"] : [])], run.io)).toBe(1);
      expect(run.err).toEqual([FA_LINE(fake.origin), "Future AGI session exchange refused (HTTP 403)"]);
      expect(run.out).toEqual([]);
      expect(run.text()).not.toContain(MARK);
    }
    expect(viaBearer(fake)).toEqual([]);
  });

  it("an exchange redirect is refused and not followed", async () => {
    const { fake, work, env } = await setup({ keyPair: "reject", exchange: (_n, _req, res) => { res.writeHead(302, { location: "/workspace/deployments" }); res.end(); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err.length).toBe(2);
    expect(run.err[0]).toBe(FA_LINE(fake.origin));
    expect(run.err[1]).toMatch(/^Future AGI session exchange /u);
    expect(run.out).toEqual([]);
    expect(viaBearer(fake)).toEqual([]);
    expect(fake.exchanges.length).toBe(1);
  });

  it("an oversized exchange answer is refused", async () => {
    const huge = JSON.stringify({ accessToken: `omega_delegate_${"a".repeat(40_000)}`, tokenType: "Bearer", expiresIn: 60 });
    const { fake, work, env } = await setup({ keyPair: "reject", exchange: (_n, _req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(huge); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err.length).toBe(2);
    expect(run.err[1]).toMatch(/^Future AGI session exchange /u);
    expect(run.text()).not.toContain("aaaaaaaaaaaaaaaa");
    expect(viaBearer(fake)).toEqual([]);
  });

  it.each([
    ["an extra field", { accessToken: "omega_delegate_abc.def", tokenType: "Bearer", expiresIn: 60, extra: "x" }],
    ["the old assertion field", { assertion: "omega_delegate_abc.def" }],
    ["a wrong prefix", { accessToken: "bearer_abc.def", tokenType: "Bearer", expiresIn: 60 }],
    ["a non-string token", { accessToken: 7, tokenType: "Bearer", expiresIn: 60 }],
    ["an array", ["omega_delegate_abc"]],
    ["an overlong token", { accessToken: `omega_delegate_${"b".repeat(8_200)}`, tokenType: "Bearer", expiresIn: 60 }],
    ["a token with whitespace", { accessToken: "omega_delegate_abc def", tokenType: "Bearer", expiresIn: 60 }],
    ["a token type other than Bearer", { accessToken: "omega_delegate_abc.def", tokenType: "Basic", expiresIn: 60 }],
    ["a zero expiresIn", { accessToken: "omega_delegate_abc.def", tokenType: "Bearer", expiresIn: 0 }],
    ["a string expiresIn", { accessToken: "omega_delegate_abc.def", tokenType: "Bearer", expiresIn: "60" }],
    ["no token field", { tokenType: "Bearer", expiresIn: 60 }]
  ])("a wrong-shape exchange answer (%s) is refused", async (_name, answer) => {
    const { fake, work, env } = await setup({ keyPair: "reject", exchange: (_n, _req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer)); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err.length).toBe(2);
    expect(run.err[1]).toMatch(/^Future AGI session exchange /u);
    expect(run.text()).not.toContain("omega_delegate_");
    expect(viaBearer(fake)).toEqual([]);
  });

  it.each([
    ["accessToken alone", (token: string) => ({ accessToken: token })],
    ["accessToken, tokenType Bearer and expiresIn", (token: string) => ({ accessToken: token, tokenType: "Bearer", expiresIn: 300 })],
    ["a token of 8192 characters", (_token: string) => ({ accessToken: `omega_delegate_${"c".repeat(8192 - 15)}`, tokenType: "Bearer", expiresIn: 1.5 })]
  ])("the exchange's answer shape is accepted (%s) and its accessToken is the request's bearer", async (_name, shape) => {
    let sent = "";
    const { fake, work, env } = await setup({
      keyPair: "reject",
      exchange: (n, _req, res) => {
        const answer = shape(`omega_delegate_shape${n}.${"y".repeat(24)}`);
        sent = answer.accessToken;
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer)); return true;
      }
    });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(0);
    expect(viaBearer(fake).length).toBe(1);
    expect(bearer(viaBearer(fake)[0]!.headers.authorization)).toBe(`Bearer ${sent}`);
    expect(run.text()).not.toContain(sent);
  });

  it.each([
    ["403 omega_viewer_not_admitted", 403, {}, { detail: "BODY-MARKER", code: "omega_viewer_not_admitted" }, "Your Future AGI role cannot deploy (viewer). Ask a workspace admin."],
    ["403 omega_key_not_admitted", 403, {}, { detail: "BODY-MARKER", code: "omega_key_not_admitted" }, "This Future AGI key is not admitted for Omega deploys."],
    ["503", 503, {}, { detail: "BODY-MARKER" }, "Future AGI deploy delegation is unavailable right now; try again later."],
    ["429 with Retry-After", 429, { "retry-after": "17" }, { detail: "BODY-MARKER" }, "Future AGI is rate-limiting key exchanges; retry after 17 s."],
    ["429 with a non-integer Retry-After", 429, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }, { detail: "BODY-MARKER" }, "Future AGI is rate-limiting key exchanges; retry later."],
    ["429 without Retry-After", 429, {}, { detail: "BODY-MARKER" }, "Future AGI is rate-limiting key exchanges; retry later."]
  ] as const)("an exchange refusal (%s) prints its one fixed line, exits 1, and is not retried", async (_name, status, headers, body, line) => {
    const { fake, work, env } = await setup({ keyPair: "reject", exchange: (_n, _req, res) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([FA_LINE(fake.origin), line]);
    expect(run.out).toEqual([]);
    expect(run.text()).not.toContain("BODY-MARKER");
    expect(fake.exchanges.length).toBe(1);
    expect(viaBearer(fake)).toEqual([]);
  });

  it("a platform redirect is refused and the assertion is not replayed", async () => {
    let hits = 0;
    const { fake, work, env } = await setup({ keyPair: "reject", platform: (_req, res) => { hits += 1; res.writeHead(307, { location: "/workspace/deployments" }); res.end(); return true; } });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(hits).toBe(1);
    expect(fake.exchanges.length).toBe(1);
    expect(run.out).toEqual([]);
  });
});

describe("omega deploy --platform: nothing secret is printed", () => {
  it("never prints the keys or an assertion, in text, --json or errors, even when the platform echoes the bearer", async () => {
    const { fake, work, env } = await setup({ keyPair: "reject", viewMessage: (authorization) => `echo ${authorization} ${API_KEY} ${SECRET_KEY}` });
    for (const args of [["list"], ["list", "--json"], ["status", "--name", "serve-fixture"], ["status", "--name", "serve-fixture", "--json"]]) {
      const run = capture(env);
      expect(await deployCommand([...args, "--platform", "--token-file", work.keyFile], run.io), args.join(" ")).toBe(0);
      expect(run.out.join("\n")).toContain("serve-fixture");
      expect(fake.issued.length).toBeGreaterThan(0);
      for (const secret of SECRETS(fake)) expect(run.text(), args.join(" ")).not.toContain(secret);
    }
    const created = capture(env);
    expect(await deployCommand(["--platform", "--json", "--project", await project(), "--token-file", work.keyFile], created.io)).toBe(0);
    for (const secret of SECRETS(fake)) expect(created.text()).not.toContain(secret);
    const failing = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", path.join(work.dir, "missing")], failing.io)).not.toBe(0);
    expect(failing.err.length).toBeGreaterThan(0);
    for (const secret of SECRETS(fake)) expect(failing.text()).not.toContain(secret);
  });

  it("never writes an assertion or key to disk", async () => {
    const { fake, work, env } = await setup({ keyPair: "reject" });
    const home = await mkdtemp(path.join(tmpdir(), "omega-platform-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    expect(await deployCommand(["status", "--platform", "--name", "serve-fixture", "--token-file", work.keyFile], capture({ ...env, OMEGA_HOME: home }).io)).toBe(0);
    expect(fake.issued.length).toBe(3);
    const { readdir } = await import("node:fs/promises");
    const files = (await readdir(home, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    for (const entry of files) {
      const text = await readFile(path.join(entry.parentPath, entry.name), "utf8");
      for (const secret of SECRETS(fake)) expect(text).not.toContain(secret);
    }
  });

  it("a platform create saves no deployment access token: nothing under OMEGA_HOME or the project's token store", async () => {
    const created = "dep-access-fixture-QQQQ7777";
    for (const keyPair of ["serve", "reject"] as const) {
      const { fake, work, env } = await setup({ keyPair, createToken: created });
      const home = await mkdtemp(path.join(tmpdir(), "omega-platform-home-"));
      cleanups.push(() => rm(home, { recursive: true, force: true }));
      const root = await project();
      const run = capture({ ...env, OMEGA_HOME: home });
      expect(await deployCommand(["--platform", "--project", root, "--token-file", work.keyFile], run.io), keyPair).toBe(0);
      expect(run.out.join("\n"), keyPair).toContain("Deployed serve-fixture revision 2");
      expect(run.text(), keyPair).not.toContain(created);
      expect(run.text(), keyPair).not.toContain("Token file");
      expect(existsSync(path.join(root, ".omega", "deploy")), keyPair).toBe(false);
      const { readdir } = await import("node:fs/promises");
      for (const dir of [home, root]) {
        for (const entry of (await readdir(dir, { recursive: true, withFileTypes: true })).filter((item) => item.isFile())) {
          const text = await readFile(path.join(entry.parentPath, entry.name), "utf8");
          for (const secret of [created, ...SECRETS(fake)]) expect(text, path.join(entry.parentPath, entry.name)).not.toContain(secret);
        }
      }
    }
  });

  it("a platform create answer whose access token holds a registered secret fails with one line and saves nothing", async () => {
    const { fake, work, env } = await setup({ createToken: `dep-${SECRET_KEY}` });
    const root = await project();
    const run = capture(env);
    expect(await deployCommand(["--platform", "--project", root, "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([FA_LINE(fake.origin), UNSAFE_TOKEN_LINE]);
    expect(run.text()).not.toContain(SECRET_KEY);
    expect(existsSync(path.join(root, ".omega", "deploy"))).toBe(false);
  });

  it("a platform create that fails after the platform named the deployment opens no token store either", async () => {
    const { work, env } = await setup({
      createToken: "dep-access-fixture-RRRR8888",
      platform: (req, res) => {
        if (req.method !== "GET" || !(req.url ?? "").endsWith(`/${ID}`)) return false;
        json(res, 200, { ...VIEW, status: "failed", message: null });
        return true;
      }
    });
    const root = await project();
    const run = capture(env);
    expect(await deployCommand(["--platform", "--project", root, "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.text()).not.toContain("dep-access-fixture-RRRR8888");
    expect(existsSync(path.join(root, ".omega", "deploy"))).toBe(false);
  });
});

describe("omega deploy --platform: flags", () => {
  it("--platform with --control-plane or --local-docker exits 2", async () => {
    const { work, env } = await setup();
    const cases = [
      ["--platform", "--control-plane", "https://cp.example", "--token-file", work.keyFile],
      ["--control-plane", "https://cp.example", "--platform", "--token-file", work.keyFile],
      ["--platform", "--local-docker"],
      ["list", "--platform", "--control-plane", "https://cp.example", "--token-file", work.keyFile],
      ["list", "--platform", "--local-docker"],
      ["status", "--platform", "--local-docker", "--name", "x"],
      ["status", "--local-docker", "--platform", "--name", "x"],
      ["status", "--control-plane", "https://cp.example", "--local-docker", "--platform", "--name", "x"]
    ];
    for (const args of cases) {
      const run = capture(env);
      expect(await deployCommand(args, run.io), args.join(" ")).toBe(2);
      expect(run.out).toEqual([]);
      expect(run.err.length).toBeGreaterThan(0);
    }
  });

  it("--platform without a key pair file, or on a verb the platform does not carry, exits 2", async () => {
    const { work, env } = await setup();
    for (const args of [["list", "--platform"], ["rotate-token", "--platform", "--name", "x", "--yes", "--token-file", work.keyFile], ["restart", "--platform", "--name", "x", "--token-file", work.keyFile]]) {
      const run = capture(env);
      expect(await deployCommand(args, run.io), args.join(" ")).toBe(2);
      expect(run.out).toEqual([]);
    }
  });

  it("a key file that is not two lines exits without sending anything", async () => {
    const { fake, work, env } = await setup();
    await writeFile(work.keyFile, "only-one-line\n", { mode: 0o600 });
    const run = capture(env);
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("two lines");
    expect(fake.exchanges).toEqual([]);
    expect(run.text()).not.toContain("only-one-line");
  });

  it("a futureagi.com --control-plane on the sign-in origin runs the same platform flow: the key pair to its /omega/api route", async () => {
    const work = await workdir();
    cleanups.push(work.cleanup);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 403 }));
    for (const url of ["https://api.futureagi.com", "https://app.futureagi.com/omega/api"]) {
      fetchSpy.mockClear();
      const origin = new URL(url).origin;
      const run = capture({ OMEGA_PLATFORM_FA_URL: origin });
      expect(await deployCommand(["list", "--control-plane", url, "--token-file", work.keyFile], run.io), url).toBe(1);
      expect(run.err, url).toEqual([FA_LINE(origin), GATEWAY_FORBIDDEN_LINE]);
      expect(run.text(), url).not.toContain("does not take omega deploy --control-plane");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [target, init] = fetchSpy.mock.calls[0]!;
      expect(String(target)).toBe(`${origin}${ROUTE}`);
      expect(new Headers(init?.headers).get("x-api-key")).toBe(API_KEY);
      expect(init?.redirect).toBe("error");
    }
  });

  it("a futureagi.com --control-plane on another origin than OMEGA_PLATFORM_FA_URL is refused before any request, exit 1", async () => {
    const work = await workdir();
    cleanups.push(work.cleanup);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new TypeError("no request may be made"); });
    for (const [url, fa] of [
      ["https://api.futureagi.com", "https://sign-in.fixture.example"],
      ["https://evil.futureagi.com", "https://app.futureagi.example"],
      ["https://evil.futureagi.com/omega/api", "https://app.futureagi.example"]
    ] as const) {
      for (const verb of [["list"], ["status", "--name", "x"], ["--project", await project()]]) {
        const run = capture({ OMEGA_PLATFORM_FA_URL: fa });
        expect(await deployCommand([...verb, "--control-plane", url, "--token-file", work.keyFile], run.io), `${url} ${verb[0]}`).toBe(1);
        expect(run.err, `${url} ${verb[0]}`).toEqual([ORIGIN_LINE(new URL(url).origin)]);
        expect(run.out, `${url} ${verb[0]}`).toEqual([]);
      }
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a futureagi.com --control-plane goes through the --platform prescan: --region and --local-docker exit 2 before anything else", async () => {
    const work = await workdir();
    cleanups.push(work.cleanup);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const extra of [["--region", "eu"], ["--local-docker"], ["--region=eu"]]) {
      const run = capture({ OMEGA_PLATFORM_FA_URL: "https://app.futureagi.com" });
      const args = ["list", "--control-plane", "https://app.futureagi.com", "--token-file", work.keyFile, ...extra];
      expect(await deployCommand(args, run.io), args.join(" ")).toBe(2);
      expect(run.err.join("\n"), args.join(" ")).toContain(`app.futureagi.com is the Future AGI platform; it cannot be combined with ${extra[0]!.split("=")[0]}`);
      expect(run.out).toEqual([]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a futureagi.com --control-plane without OMEGA_PLATFORM_FA_URL uses the default https://app.futureagi.com origin and refuses another origin before any request", async () => {
    const work = await workdir();
    cleanups.push(work.cleanup);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 403 }));
    const onDefault = capture();
    expect(await deployCommand(["list", "--control-plane", "https://app.futureagi.com/omega/api", "--token-file", work.keyFile], onDefault.io)).toBe(1);
    expect(onDefault.err).toEqual([FA_LINE("https://app.futureagi.com"), GATEWAY_FORBIDDEN_LINE]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockClear();
    const other = capture();
    expect(await deployCommand(["list", "--control-plane", "https://api.futureagi.com", "--token-file", work.keyFile], other.io)).toBe(1);
    expect(other.err).toEqual([ORIGIN_LINE("https://api.futureagi.com")]);
    expect(other.out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a futureagi.com --control-plane without a key file asks for the key pair file with exit 2", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const run = capture({ OMEGA_PLATFORM_FA_URL: "https://app.futureagi.com" });
    expect(await deployCommand(["list", "--control-plane", "https://app.futureagi.com"], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("--token-file");
    expect(run.err.join("\n")).not.toContain("will be available in the Future AGI SDK");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a futureagi.com --control-plane on https://app.futureagi.com without OMEGA_PLATFORM_FA_URL checks --token-file, and another origin refuses before --token-file", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const onDefault = capture();
    expect(await deployCommand(["list", "--control-plane", "https://app.futureagi.com"], onDefault.io)).toBe(2);
    expect(onDefault.err.join("\n")).toContain("--token-file");

    const other = capture();
    expect(await deployCommand(["--control-plane", "https://api.futureagi.com", "--project", await project()], other.io)).toBe(1);
    expect(other.err).toEqual([ORIGIN_LINE("https://api.futureagi.com")]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the help documents --platform and no longer says Hosted Deployments is not available", () => {
    const help = deployHelp();
    expect(help).toContain("--platform");
    expect(help).toContain("OMEGA_PLATFORM_URL");
    expect(help).not.toContain("Hosted Deployments is not available");
    expect(help).not.toContain("will be available in the Future AGI SDK");
    expect(help).not.toContain("A futureagi.com host is refused");
  });

  it("stop and start on a futureagi.com --control-plane get the platform refusal, like --platform: exit 2, no request", async () => {
    const work = await workdir();
    cleanups.push(work.cleanup);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 403 }));
    for (const verb of ["stop", "start"]) {
      for (const target of [["--control-plane", "https://app.futureagi.com"], ["--platform"]]) {
        const args = [verb, ...target, "--token-file", work.keyFile, "--name", "x"];
        const run = capture();
        expect(await deployCommand(args, run.io), args.join(" ")).toBe(2);
        expect(run.out, args.join(" ")).toEqual([]);
        expect(run.err.join("\n"), args.join(" ")).toMatch(/Future AGI platform/u);
        expect(run.err.join("\n"), args.join(" ")).toContain(`omega deploy ${verb} does not use`);
      }
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the help option registry has one deploy row each for --org and --workspace, and the --platform row gives both meanings", async () => {
    const { OPTION_SOURCES } = await import("./help-option-sources-data.js");
    const rows = (option: string) => OPTION_SOURCES.filter((row) => row.options.includes(option) && (row.families ?? []).includes("deploy"));
    for (const option of ["--org", "--workspace"]) {
      expect(rows(option), option).toHaveLength(1);
      expect(rows(option)[0]!.authored, option).toContain("--platform");
    }
    expect(rows("--platform")).toHaveLength(1);
    expect(rows("--platform")[0]!.authored).toContain("Docker build platform list");
    expect(rows("--platform")[0]!.authored).toContain("Future AGI platform");
  });
});

const FA_LINE = (origin: string) => `Future AGI key exchange: ${origin}`;
const requestsAt = (fake: Fake): Seen[] => [...fake.exchanges, ...fake.platform, ...fake.other];
const carriesKeys = (seen: Seen) => {
  const text = `${JSON.stringify(seen.headers)}\n${seen.body}`;
  return text.includes(API_KEY) || text.includes(SECRET_KEY);
};

describe("omega deploy --platform: the override origins", () => {
  // Every refusal: exit 2, one line naming the variable, the value never echoed, and no request of any kind.
  async function expectRefused(name: "OMEGA_PLATFORM_FA_URL" | "OMEGA_PLATFORM_URL", value: string, hidden: string, fake: Fake, keyFile: string) {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new TypeError("no request may be made"); });
    const env = name === "OMEGA_PLATFORM_URL" ? { OMEGA_PLATFORM_URL: value, OMEGA_PLATFORM_FA_URL: fake.origin } : { OMEGA_PLATFORM_URL: fake.origin, OMEGA_PLATFORM_FA_URL: value };
    const run = capture(env);
    const code = await deployCommand(["list", "--platform", "--token-file", keyFile], run.io);
    const calls = fetchSpy.mock.calls.length;
    fetchSpy.mockRestore();
    expect(code, value).toBe(2);
    expect(run.out, value).toEqual([]);
    expect(run.err.length, value).toBe(1);
    expect(run.err[0]!.startsWith(`${name} `), value).toBe(true);
    expect(run.text(), value).not.toContain(value);
    expect(run.text(), value).not.toContain(hidden);
    expect(calls, value).toBe(0);
    expect(requestsAt(fake), value).toEqual([]);
  }

  it("an http OMEGA_PLATFORM_FA_URL to a host that is not loopback is refused before any request", async () => {
    const { fake, work } = await setup();
    for (const [value, hidden] of [
      ["http://fa-marker.example", "fa-marker"],
      ["http://127.0.0.1.marker.example", "marker"],
      ["http://localhost.marker.example:8080", "marker"],
      ["http://10.9.8.7", "10.9.8.7"],
      ["ftp://127.0.0.1", "ftp:"]
    ] as const) await expectRefused("OMEGA_PLATFORM_FA_URL", value, hidden, fake, work.keyFile);
  });

  it("an OMEGA_PLATFORM_FA_URL with userinfo, a backslash, a path, a query or a fragment is refused before any request", async () => {
    const { fake, work } = await setup();
    const port = new URL(fake.origin).port;
    for (const value of [
      `http://user:pw-marker@127.0.0.1:${port}`,
      `http://pw-marker@127.0.0.1:${port}`,
      `http://@127.0.0.1:${port}`,
      `http://127.0.0.1:${port}\\marker`,
      `http://127.0.0.1:${port}\\@marker.example`,
      `${fake.origin}/accounts-marker/`,
      `${fake.origin}/?marker=1`,
      `${fake.origin}/#marker`,
      `${fake.origin}?`
    ]) await expectRefused("OMEGA_PLATFORM_FA_URL", value, value.includes("marker") ? "marker" : value, fake, work.keyFile);
  });

  it("OMEGA_PLATFORM_URL, which receives each assertion as a bearer, follows the same origin rules", async () => {
    const { fake, work } = await setup();
    const port = new URL(fake.origin).port;
    for (const value of [
      "http://cp-marker.example",
      `http://u:pw-marker@127.0.0.1:${port}`,
      `${fake.origin}\\marker`,
      `${fake.origin}/marker-path?q=1`
    ]) await expectRefused("OMEGA_PLATFORM_URL", value, "marker", fake, work.keyFile);
  });

  it("OMEGA_PLATFORM_URL may change the path on the sign-in origin; off /omega/api the key pair stays home and the exchange is used", async () => {
    const { fake, work } = await setup();
    const run = capture({ OMEGA_PLATFORM_URL: `${fake.origin}/custom-base`, OMEGA_PLATFORM_FA_URL: fake.origin });
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(0);
    expect(fake.platform.map((seen) => seen.url)).toEqual(["/custom-base/workspace/deployments"]);
    expectBearerOnly(fake.platform[0]!);
    expect(carriesKeys(fake.platform[0]!)).toBe(false);
    expect(fake.exchanges.length).toBe(1);
  });

  it("OMEGA_PLATFORM_URL with a dot segment, an encoded dot, slash or backslash (any case, or encoded again), an empty segment, a non-ASCII or control character, or trailing whitespace is refused with exit 2 and no request", async () => {
    const { fake, work } = await setup();
    const o = fake.origin;
    for (const value of [
      `${o}/marker/./b`, `${o}/marker/../b`, `${o}/marker/..`, `${o}/marker/.`, `${o}/./marker`,
      `${o}/marker/%2e%2e/b`, `${o}/marker/%2E/b`, `${o}/marker%2Fb`, `${o}/marker%2fb`, `${o}/marker%5Cb`, `${o}/marker%5cb`,
      `${o}/marker%252fb`, `${o}/marker%252Eb`, `${o}/marker%25255cb`,
      `${o}//marker`, `${o}/marker//b`, `${o}/marker/b//`,
      `${o}/marker/café`, `${o}/marker/ b`, `${o}/marker\u0007b`, `${o}/marker\u007fb`,
      `${o}/marker `, `${o}/marker\t`, `${o}/marker\n`
    ]) await expectRefused("OMEGA_PLATFORM_URL", value, "marker", fake, work.keyFile);
  });

  it("OMEGA_PLATFORM_URL normalizes one trailing slash, so the path the guard sees is the path that is sent", async () => {
    const { fake, work } = await setup();
    const run = capture({ OMEGA_PLATFORM_URL: `${fake.origin}/custom-base/`, OMEGA_PLATFORM_FA_URL: fake.origin });
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(0);
    expect(fake.platform.map((seen) => seen.url)).toEqual(["/custom-base/workspace/deployments"]);
  });

  it("a custom path takes the exchange and Bearer fallback, and the key pair reaches no request but the exchange", async () => {
    const { fake, work } = await setup();
    const run = capture({ OMEGA_PLATFORM_URL: `${fake.origin}/tenant/omega/api-v2`, OMEGA_PLATFORM_FA_URL: fake.origin });
    expect(await deployCommand(["status", "--platform", "--name", "serve-fixture", "--token-file", work.keyFile], run.io)).toBe(0);
    expect(fake.platform.length).toBe(3);
    for (const seen of [...fake.platform, ...fake.other]) { expect(carriesKeys(seen), seen.url).toBe(false); expectBearerOnly(seen); }
    expect(fake.exchanges.length).toBe(3);
    for (const seen of fake.exchanges) expect(carriesKeys(seen), seen.url).toBe(true);
  });

  it("a different origin with an identical path is refused before any request", async () => {
    const fa = await fakePlatform(), other = await fakePlatform(), work = await workdir();
    cleanups.push(fa.close, other.close, work.cleanup);
    const run = capture({ OMEGA_PLATFORM_URL: `${other.origin}/omega/api`, OMEGA_PLATFORM_FA_URL: fa.origin });
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], run.io)).toBe(1);
    expect(run.err).toEqual([ORIGIN_LINE(other.origin)]);
    expect(requestsAt(fa)).toEqual([]);
    expect(requestsAt(other)).toEqual([]);
  });

  it("origin equality is on parsed origins: a default port or host case is the same origin; another port, host or scheme is refused with a line that holds only scheme://host[:port]", async () => {
    const platform = await import("./deploy-platform.js");
    const fa = "https://fa.fixture.example";
    for (const same of [`${fa}:443/custom`, "https://FA.Fixture.Example/custom", `${fa}/omega/api`]) {
      expect(platform.resolvePlatformDeploy({ OMEGA_PLATFORM_URL: same, OMEGA_PLATFORM_FA_URL: fa }, {}).controlPlane.origin, same).toBe(fa);
    }
    expect(platform.resolvePlatformDeploy({ OMEGA_PLATFORM_URL: `${fa}/custom`, OMEGA_PLATFORM_FA_URL: `${fa}:443` }, {}).controlPlane.origin).toBe(fa);
    for (const [value, origin, faValue] of [
      [`${fa}:8443/custom`, `${fa}:8443`, fa],
      ["https://other.fixture.example/custom/deep", "https://other.fixture.example", fa],
      ["https://127.0.0.1:8/custom", "https://127.0.0.1:8", "http://127.0.0.1:8"],
      ["http://127.0.0.1:8/custom", "http://127.0.0.1:8", "https://127.0.0.1:8"]
    ] as const) {
      let message = "";
      try { platform.resolvePlatformDeploy({ OMEGA_PLATFORM_URL: value, OMEGA_PLATFORM_FA_URL: faValue }, {}); } catch (error) { message = (error as Error).message; }
      expect(message, value).toBe(ORIGIN_LINE(origin));
      expect(message, value).not.toContain("custom");
    }
  });

  it("prints the key exchange origin once, before the first exchange, across every request of a command", async () => {
    // Key-pair requests, each refused and repeated through the exchange: the origin line still prints once.
    const { fake, work } = await setup({ keyPair: "reject" });
    const run = capture({ OMEGA_PLATFORM_URL: `${fake.origin}/`, OMEGA_PLATFORM_FA_URL: `${fake.origin}/` });
    expect(await deployCommand(["status", "--platform", "--name", "serve-fixture", "--token-file", work.keyFile], run.io)).toBe(0);
    expect(viaKeys(fake).length).toBe(3);
    expect(fake.exchanges.length).toBe(3);
    expect(run.err).toEqual([FA_LINE(fake.origin)]);
    // There is no default exchange origin to compare with, so the line prints for every origin, a futureagi.com one too.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 403 }));
    const named = capture({ OMEGA_PLATFORM_FA_URL: "https://app.futureagi.com/" });
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], named.io)).toBe(1);
    expect(named.err).toEqual([FA_LINE("https://app.futureagi.com"), GATEWAY_FORBIDDEN_LINE]);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe(`https://app.futureagi.com${ROUTE}`);
  });

  it("refuses a deploy origin other than the sign-in origin before any request: no assertion or key pair leaves for it", async () => {
    const fa = await fakePlatform(), platform = await fakePlatform(), work = await workdir();
    cleanups.push(fa.close, platform.close, work.cleanup);
    const env = { OMEGA_PLATFORM_URL: platform.origin, OMEGA_PLATFORM_FA_URL: fa.origin };
    for (const args of [["list"], ["status", "--name", "serve-fixture"], ["--project", await project()]]) {
      const run = capture(env);
      expect(await deployCommand([...args, "--platform", "--token-file", work.keyFile], run.io), args.join(" ")).toBe(1);
      expect(run.err, args.join(" ")).toEqual([ORIGIN_LINE(platform.origin)]);
      expect(run.out, args.join(" ")).toEqual([]);
    }
    expect(requestsAt(platform)).toEqual([]);
    expect(requestsAt(fa)).toEqual([]);
  });

  it("the help says where the key pair goes when OMEGA_PLATFORM_FA_URL is set", () => {
    expect(deployHelp()).toContain("When OMEGA_PLATFORM_FA_URL is set, your Future AGI key pair is sent to that origin (its deploy routes and its sign-in exchange).");
    expect(deployHelp()).toContain("With OMEGA_PLATFORM_FA_URL unset, your Future AGI key pair is sent to https://app.futureagi.com.");
  });
});

describe("omega deploy --platform: the key pair file", () => {
  it("refuses a missing file, a symlink, a directory and a file over 64 KiB with exit 2 like a malformed one, each with its own line and nothing sent", async () => {
    const { fake, work, env } = await setup();
    const link = path.join(work.dir, "linked-keys"), folder = path.join(work.dir, "a-folder"), big = path.join(work.dir, "big-keys");
    await symlink(work.keyFile, link);
    await mkdir(folder);
    await writeFile(big, `${API_KEY}\n${SECRET_KEY}\n${"#".repeat(64 * 1024)}\n`, { mode: 0o600 });
    const reasons: string[] = [];
    for (const [file, reason] of [
      [path.join(work.dir, "absent"), "file not found"],
      [link, "not a regular file"],
      [folder, "not a regular file"],
      [big, "larger than 64 KiB"]
    ] as const) {
      const run = capture(env);
      expect(await deployCommand(["list", "--platform", "--token-file", file], run.io), file).toBe(2);
      expect(run.out, file).toEqual([]);
      expect(run.err.length, file).toBe(1);
      expect(run.err[0], file).toContain("--token-file");
      expect(run.err[0], file).toContain(reason);
      for (const secret of [API_KEY, SECRET_KEY]) expect(run.text(), file).not.toContain(secret);
      reasons.push(reason);
    }
    expect(requestsAt(fake)).toEqual([]);
    expect(new Set(reasons).size).toBe(3);
  });

  it("names the saved target when the key pair comes from it, not from --token-file", async () => {
    const { fake, work, env } = await setup();
    const home = await mkdtemp(path.join(tmpdir(), "omega-platform-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const { deployTargetCommand } = await import("./deploy-targets.js");
    const admin = capture({ OMEGA_HOME: home });
    expect(deployTargetCommand(["add", "fa", "--control-plane", fake.origin, "--token-file", work.keyFile], admin.io)).toBe(0);
    const viaTarget = capture({ ...env, OMEGA_HOME: home });
    expect(await deployCommand(["list", "--platform", "--target", "fa"], viaTarget.io)).toBe(0);
    expect(viaTarget.err).toEqual(["Using the Future AGI key pair from saved target fa.", FA_LINE(fake.origin)]);
    expectKeyPairOnly(fake.platform[0]!);
    const viaFlag = capture({ ...env, OMEGA_HOME: home });
    expect(await deployCommand(["list", "--platform", "--token-file", work.keyFile], viaFlag.io)).toBe(0);
    expect(viaFlag.err).toEqual([FA_LINE(fake.origin)]);
  });
});

describe("omega deploy --platform: a failure line belongs to its own command", () => {
  it("a platform failure a caller swallowed is not printed by a later command", async () => {
    const { fake, work, env } = await setup({ platform: (_req, res) => { res.writeHead(404).end(); return true; } });
    const { platformSession } = await import("./deploy-platform.js");
    const io = { env, printError: (_line: string) => undefined };
    const parsed = { action: "list", target: "control-plane", platform: true, controlPlane: `${fake.origin}/omega/v1`, tokenFile: work.keyFile };
    const session = platformSession(parsed as never, io);
    await expect(session!.fetch(`${fake.origin}/omega/v1/workspace/deployments`, { method: "GET" })).rejects.toThrow(/does not serve Deployments yet/u);
    const run = capture(env);
    expect(await deployCommand(["list", "--control-plane", "http://127.0.0.1:9", "--token-file", path.join(work.dir, "absent")], run.io)).toBe(1);
    expect(run.err.join("\n")).not.toContain("does not serve Deployments yet");
    expect(run.err.join("\n")).toContain("file not found");
  });
});

describe("omega deploy --platform: default hosted origin", () => {
  it("with OMEGA_PLATFORM_FA_URL unset, resolvePlatformDeploy defaults to https://app.futureagi.com and sends --platform requests there", async () => {
    const work = await workdir();
    cleanups.push(work.cleanup);
    const platform = await import("./deploy-platform.js");
    const resolved = platform.resolvePlatformDeploy({}, {});
    expect(resolved.controlPlane.href).toBe("https://app.futureagi.com/omega/api");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 403 }));
    for (const args of [["list"], ["status", "--name", "serve-fixture"], ["--project", await project()]]) {
      fetchSpy.mockClear();
      const run = capture({});
      expect(await deployCommand([...args, "--platform", "--token-file", work.keyFile], run.io), args.join(" ")).toBe(1);
      expect(run.err, args.join(" ")).toEqual([FA_LINE("https://app.futureagi.com"), args[0] === "--project" ? ADMIN_LINE : GATEWAY_FORBIDDEN_LINE]);
      expect(String(fetchSpy.mock.calls[0]![0])).toMatch(/^https:\/\/app\.futureagi\.com\/omega\/api\/workspace\/deployments/);
    }
  });

  it("with only OMEGA_PLATFORM_URL set on another origin (OMEGA_PLATFORM_FA_URL unset), create, list and status refuse before any request", async () => {
    const { fake, work } = await setup();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new TypeError("no request may be made"); });
    for (const args of [["list"], ["status", "--name", "serve-fixture"], ["--project", await project()]]) {
      const run = capture({ OMEGA_PLATFORM_URL: fake.origin });
      expect(await deployCommand([...args, "--platform", "--token-file", work.keyFile], run.io), args.join(" ")).toBe(1);
      expect(run.err, args.join(" ")).toEqual([ORIGIN_LINE(fake.origin)]);
      expect(run.out, args.join(" ")).toEqual([]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(requestsAt(fake)).toEqual([]);
  });

  it("the help states the default hosted origin and OMEGA_PLATFORM_FA_URL override", () => {
    expect(deployHelp()).toContain("https://app.futureagi.com");
    expect(deployHelp()).toContain("set OMEGA_PLATFORM_FA_URL to your Future AGI origin (deploys then use <origin>/omega/api)");
  });
});
