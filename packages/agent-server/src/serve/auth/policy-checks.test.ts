import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "../agent-server.js";
import { decideServeRequest, type ServeAuthHandlers, type ServeAuthRequest } from "./actions.js";
import {
  SERVE_UNMATCHED_AUTH_DENY_REASON,
  serveHasWildcardHandler,
  serveUnmatchedAuthWarning,
  validateServeAuthHandlerKeys,
  withDenyUnmatchedServeAuth,
} from "./policy-checks.js";

const FIXTURE = fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url));
const TEST_TOKEN = "synthetic-policy-wiring-token-00000000000000";
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

function sampleRequest(
  resource: ServeAuthRequest["resource"],
  action: ServeAuthRequest["action"],
): ServeAuthRequest {
  return {
    operationId: "listThreads",
    resource,
    action,
    method: "GET",
    pathname: `/studio/v1/${resource}`,
    principal: { kind: "user", id: "alice" },
  };
}

describe("serve custom auth policy checks", () => {
  it("accepts valid resource, resource:action, wildcard, deployment, share, null, and getRunAnalytics keys", () => {
    expect(() =>
      validateServeAuthHandlerKeys({
        "*": () => ({ allow: true }),
        threads: () => ({ allow: true }),
        "runs:create": () => ({ allow: true }),
        "runs:share": () => ({ allow: false }),
        deployment: () => ({ allow: true }),
        "deployment:read": () => ({ allow: true }),
        "deployment:update": () => ({ allow: true }),
        "deployment:delete": () => ({ allow: true }),
        "prices:write": () => ({ allow: true }),
        "annotationQueues:write": () => ({ allow: true }),
        getRunAnalytics: () => ({ allow: true }),
        "projects:read": null as unknown as undefined,
      }),
    ).not.toThrow();
    expect(() => validateServeAuthHandlerKeys(undefined)).not.toThrow();

    const moduleShaped: ServeAuthHandlers = {
      threads: () => ({ allow: true }),
      runs: () => ({ allow: false, status: 403 }),
    };
    Object.defineProperty(moduleShaped, Symbol.toStringTag, {
      value: "Module",
      enumerable: false,
    });
    expect(() => validateServeAuthHandlerKeys(moduleShaped)).not.toThrow();
  });

  it("accepts ES module, CommonJS module, and compiled __esModule exports while refusing near-miss route names", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-auth-mod-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const importRealModule = async (filePath: string): Promise<ServeAuthHandlers> => {
      const fileUrl = pathToFileURL(filePath).href;
      const reexportUrl = `data:text/javascript,export * from ${JSON.stringify(fileUrl)}; export { default } from ${JSON.stringify(fileUrl)};`;
      return (await import(reexportUrl)) as ServeAuthHandlers;
    };

    const esmFile = path.join(dir, "auth.mjs");
    await writeFile(
      esmFile,
      [
        "export const authenticate = () => ({ kind: 'user', id: 'alice' });",
        "export const isAdmin = () => true;",
        "export const helper = () => true;",
        "export const VERSION = '1.0.0';",
        "export const verifyToken = () => true;",
        "export const threads = () => ({ allow: true });",
        "export const runs = () => ({ allow: false, status: 403 });",
        "export default { threads, runs };",
      ].join("\n"),
      "utf8",
    );
    const esmNamespace = await importRealModule(esmFile);
    expect(() => validateServeAuthHandlerKeys(esmNamespace)).not.toThrow();

    const cjsFile = path.join(dir, "auth.cjs");
    await writeFile(
      cjsFile,
      [
        "exports.isAdmin = () => true;",
        "exports.threads = () => ({ allow: true });",
        "exports.runs = () => ({ allow: false, status: 403 });",
      ].join("\n"),
      "utf8",
    );
    const cjsNamespace = await importRealModule(cjsFile);
    expect(() => validateServeAuthHandlerKeys(cjsNamespace)).not.toThrow();

    const compiledCjs: Record<string, unknown> = {
      isAdmin: () => true,
      authenticate: () => ({ kind: "user", id: "alice" }),
      helper: () => true,
      VERSION: "1.0.0",
      verifyToken: () => true,
      threads: () => ({ allow: true }),
      runs: () => ({ allow: false, status: 403 }),
      default: { threads: () => ({ allow: true }) },
    };
    Object.defineProperty(compiledCjs, "__esModule", { value: true, enumerable: false });
    expect(() => validateServeAuthHandlerKeys(compiledCjs as ServeAuthHandlers)).not.toThrow();

    for (const [idx, badExport] of [
      "export const run = () => ({ allow: false });",
      "export const Runs = () => ({ allow: false });",
      "export const thread = () => ({ allow: false });",
      "export const assistant = () => ({ allow: false });",
      "export const runs = false;",
    ].entries()) {
      const badEsm = path.join(dir, `bad-${idx}.mjs`);
      await writeFile(badEsm, `${badExport}\nexport default {};\n`, "utf8");
      const badNamespace = await importRealModule(badEsm);
      expect(() => validateServeAuthHandlerKeys(badNamespace)).toThrow(
        /Invalid serve auth handler/,
      );
    }

    for (const badKey of ["run", "Runs", "thread", "assistant", "run:read"]) {
      const badCompiled: Record<string, unknown> = {
        __esModule: true,
        [badKey]: () => ({ allow: false }),
      };
      expect(() =>
        validateServeAuthHandlerKeys(badCompiled as unknown as ServeAuthHandlers),
      ).toThrow(/Invalid serve auth handler key/);
    }

    const interopCjsCopy: Record<string, unknown> = {
      isAdmin: () => true,
      VERSION: "1.0.0",
      threads: () => ({ allow: true }),
      runs: () => ({ allow: false, status: 403 }),
      default: { threads: () => ({ allow: true }), runs: () => ({ allow: false, status: 403 }) },
    };
    expect(() => validateServeAuthHandlerKeys(interopCjsCopy as ServeAuthHandlers)).not.toThrow();

    expect(() =>
      validateServeAuthHandlerKeys({
        run: () => ({ allow: false }),
        default: { run: () => ({ allow: false }) },
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "run"/);

    expect(() =>
      validateServeAuthHandlerKeys({
        default: () => ({ allow: true }),
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "default"/);

    expect(() =>
      validateServeAuthHandlerKeys({
        default: null,
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "default"/);
  });

  it("refuses unknown handler keys, enumerable symbol keys, and non-function handler values", () => {
    expect(() =>
      validateServeAuthHandlerKeys({
        "thread:read": () => ({ allow: true }),
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "thread:read"/);
    expect(() =>
      validateServeAuthHandlerKeys({
        unknownResource: () => ({ allow: true }),
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "unknownResource"/);
    expect(() =>
      validateServeAuthHandlerKeys({
        "runs:bogus": null,
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "runs:bogus"/);
    const withEnumerableSymbol: Record<PropertyKey, unknown> = {
      threads: () => ({ allow: true }),
    };
    withEnumerableSymbol[Symbol("custom")] = () => ({ allow: true });
    expect(() =>
      validateServeAuthHandlerKeys(withEnumerableSymbol as unknown as ServeAuthHandlers),
    ).toThrow(/symbol keys are not supported/);
    expect(() =>
      validateServeAuthHandlerKeys({ threads: "not-a-function" } as unknown as ServeAuthHandlers),
    ).toThrow(/expected a function/);
  });

  it("warns when custom auth handlers omit a wildcard fallback and stays silent when * is present or no handlers exist", () => {
    expect(serveUnmatchedAuthWarning(undefined)).toBeUndefined();
    expect(serveUnmatchedAuthWarning({})).toBeUndefined();
    expect(serveUnmatchedAuthWarning({ "*": () => ({ allow: false }) })).toBeUndefined();

    const partial: ServeAuthHandlers = { threads: () => ({ allow: true }) };
    expect(serveHasWildcardHandler(partial)).toBe(false);
    const warning = serveUnmatchedAuthWarning(partial);
    expect(warning).toContain('without a "*" fallback handler');
    expect(warning).toContain('unmatchedAuthPolicy: "deny"');
  });

  it("fails closed on unmatched routes when wrapped with withDenyUnmatchedServeAuth while preserving matched handlers", async () => {
    const allowThreads = vi.fn(() => ({ allow: true as const }));
    const strict = withDenyUnmatchedServeAuth({ threads: allowThreads });

    expect(serveHasWildcardHandler(strict)).toBe(true);
    expect(serveUnmatchedAuthWarning(strict)).toBeUndefined();

    const matched = await decideServeRequest(strict, sampleRequest("threads", "read"));
    expect(matched).toEqual({ allow: true });
    expect(allowThreads).toHaveBeenCalledTimes(1);

    const unmatched = await decideServeRequest(strict, sampleRequest("runs", "create"));
    expect(unmatched).toEqual({
      allow: false,
      status: 403,
      reason: SERVE_UNMATCHED_AUTH_DENY_REASON,
    });
  });

  it("fails closed on every route when withDenyUnmatchedServeAuth wraps an empty table", async () => {
    const strict = withDenyUnmatchedServeAuth({});
    expect(serveHasWildcardHandler(strict)).toBe(true);
    expect(await decideServeRequest(strict, sampleRequest("runs", "read"))).toEqual({
      allow: false,
      status: 403,
      reason: SERVE_UNMATCHED_AUTH_DENY_REASON,
    });
    expect(await decideServeRequest(strict, sampleRequest("projects", "read"))).toEqual({
      allow: false,
      status: 403,
      reason: SERVE_UNMATCHED_AUTH_DENY_REASON,
    });
  });

  it("preserves an explicit wildcard handler when withDenyUnmatchedServeAuth is called", async () => {
    const customWildcard: ServeAuthHandlers = {
      "*": () => ({ allow: false, status: 403, reason: "Custom fallback." }),
    };
    const wrapped = withDenyUnmatchedServeAuth(customWildcard);
    expect(wrapped).toBe(customWildcard);
    expect(await decideServeRequest(wrapped, sampleRequest("runs", "read"))).toEqual({
      allow: false,
      status: 403,
      reason: "Custom fallback.",
    });
  });

  it("wires startAgentServer for unknown-key refusal, no-table deny (401/403), and missing-wildcard startup warning", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-policy-wire-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    await expect(
      startAgentServer({
        projectPath: FIXTURE,
        token: TEST_TOKEN,
        port: 0,
        storePath: path.join(dir, "bad.sqlite"),
        env: {},
        auth: {
          "thread:read": () => ({ allow: true }),
        } as unknown as ServeAuthHandlers,
      }),
    ).rejects.toThrow(/Invalid serve auth handler key "thread:read"/);

    const denyHandle = await startAgentServer({
      projectPath: FIXTURE,
      token: TEST_TOKEN,
      port: 0,
      storePath: path.join(dir, "deny.sqlite"),
      env: {},
      authenticate: ({ headers }) =>
        headers.authorization === "Bearer caller-token" ? { kind: "user", id: "alice" } : null,
      unmatchedAuthPolicy: "deny",
    });
    cleanups.push(() => denyHandle.close());

    const health = await fetch(`${denyHandle.url}/health`);
    expect(health.status).toBe(200);

    const unauthenticated = await fetch(`${denyHandle.url}/studio/v1/runs`);
    expect(unauthenticated.status).toBe(401);

    const runs = await fetch(`${denyHandle.url}/studio/v1/runs`, {
      headers: { authorization: "Bearer caller-token" },
    });
    expect(runs.status).toBe(403);

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const warnHandle = await startAgentServer({
      projectPath: FIXTURE,
      token: TEST_TOKEN,
      port: 0,
      storePath: path.join(dir, "warn.sqlite"),
      env: {},
      authenticate: () => ({ kind: "user", id: "alice" }),
      auth: { threads: () => ({ allow: true }) },
    });
    cleanups.push(() => warnHandle.close());

    const stderrText = stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(stderrText).toContain('without a "*" fallback handler');
  });
});
