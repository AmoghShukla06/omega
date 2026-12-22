import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServeAuthHandlers, ServePrincipal } from "../auth/actions.js";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import * as a2aModule from "./a2a.js";
import { listPersistedPushScopeFiles, parsePersistedPrincipal } from "./a2a-push.js";
import { PUSH_SIGNATURE_HEADER, pushJwks, verifyPushRequest } from "./a2a-push-signing.js";

const delivery = vi.hoisted(() => ({
  posts: [] as Array<{ url: string; body: unknown; wireBody: string; headers: Headers }>,
  addresses: [{ address: "8.8.8.8", family: 4 }],
  status: 204,
}));

vi.mock("./a2a-push-delivery.js", async (original) => {
  const actual = await original<typeof import("./a2a-push-delivery.js")>();
  const post: import("./a2a-push-delivery.js").PushPost = (url, init) =>
    new Promise((resolve, reject) => {
      init.lookup(url.hostname, {}, (error) => {
        if (error) {
          reject(error);
          return;
        }
        delivery.posts.push({
          url: url.href,
          body: JSON.parse(init.body),
          wireBody: init.body,
          headers: new Headers(init.headers),
        });
        resolve({ status: delivery.status });
      });
    });
  return {
    ...actual,
    createPushDispatcher: (deps: Parameters<typeof actual.createPushDispatcher>[0]) =>
      actual.createPushDispatcher({
        ...deps,
        post,
        lookup: (_host, _options, callback) => callback(null, delivery.addresses),
      }),
  };
});

const TOKEN = Buffer.alloc(32, 61).toString("base64url");
const TOKEN_DIGEST = `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`;
const PRIVATE = Buffer.alloc(32, 62).toString("base64url");
const PUSH_SECRET = "restore-fixture-secret";
const PUSH_CONFIG = {
  id: "hook-1",
  url: "https://receiver.example.test/push",
  token: PUSH_SECRET,
  authentication: { scheme: "Bearer", credentials: PUSH_SECRET },
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  delivery.posts.length = 0;
  delivery.status = 204;
  delete process.env.OMEGA_A2A_PUSH_RETAIN_TERMINAL;
  vi.restoreAllMocks();
});

async function createFakeStudio() {
  const state = {
    run: {
      id: "r1",
      entryId: "greet",
      threadId: "t1",
      status: "running",
      output: "Hello, Ada" as unknown,
      updatedAt: "2026-12-19T10:00:00Z",
    },
  };
  const seen: Array<{ method: string; path: string }> = [];
  const notices = new Set<ServerResponse>();
  let seq = 0;

  const emitChange = (event = "studio.changes", runs: unknown[] = [{ ...state.run }]) => {
    const body = {
      kind: event,
      epoch: "fixture",
      seq: ++seq,
      runs,
      threads: [],
      interrupts: [],
      removedRunIds: [],
      removedThreadIds: [],
      removedInterruptIds: [],
    };
    for (const res of notices) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`);
    }
  };

  const server = createServer((req, res) => {
    void (async () => {
      for await (const _chunk of req) {
        // drain
      }
      const path = req.url ?? "/";
      const method = req.method ?? "GET";
      seen.push({ method, path });
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (path === "/studio/v1/changes/stream") {
        notices.add(res);
        res.on("close", () => notices.delete(res));
        res.writeHead(200, { "content-type": "text/event-stream" });
        emitChange("studio.snapshot", [{ ...state.run }]);
        return;
      }
      if (path === "/studio/v1/entries/greet") {
        return reply(200, { id: "greet", label: "Greet", status: "ready", runnable: true });
      }
      if (path === "/studio/v1/threads" && method === "POST") {
        return reply(201, { id: "t1", entryId: "greet" });
      }
      if (path === "/studio/v1/threads/t1/runs" && method === "POST") {
        return reply(202, state.run);
      }
      if (path === "/studio/v1/runs/r1") {
        return reply(200, state.run);
      }
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return {
    state,
    seen,
    emitChange,
    upstream: { host: "127.0.0.1", port: (server.address() as AddressInfo).port, token: PRIVATE },
  };
}

async function bootFront(options: {
  upstream: { host: string; port: number; token: string };
  storeDir: string;
  auth?: ServeAuthHandlers;
  authenticate?: FrontServerOptions["authenticate"];
}) {
  const front = await startFrontServer({
    host: "127.0.0.1",
    port: 0,
    tokenDigest: TOKEN_DIGEST,
    upstream: options.upstream,
    studioPage: false,
    env: { OMEGA_A2A_PUSH_STORE_DIR: options.storeDir },
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    ...(options.authenticate !== undefined ? { authenticate: options.authenticate } : {}),
    draining: () => false,
    origins: { decide: () => ({ kind: "same" }) } as FrontServerOptions["origins"],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
  });
  cleanups.push(() => front.close(100));
  return front;
}

async function sendAsyncWithPush(port: number, extraHeaders: Record<string, string> = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/a2a/greet`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      "a2a-version": "1.0",
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "SendMessage",
      params: {
        message: { role: "ROLE_USER", messageId: "m1", parts: [{ text: "Ada" }] },
        configuration: { returnImmediately: true, taskPushNotificationConfig: PUSH_CONFIG },
      },
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { task?: { id: string } }; error?: unknown };
  expect(body.error).toBeUndefined();
  expect(body.result?.task?.id).toBe("r1");
}

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "omega-a2a-restore-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("A2A fail-closed persisted push watcher restore", () => {
  it("restores watchers at startup and delivers the final push after restart with zero follow-up requests", async () => {
    const storeDir = makeTempDir();
    const studio = await createFakeStudio();

    const front1 = await bootFront({ upstream: studio.upstream, storeDir });
    await sendAsyncWithPush(front1.port);
    expect(a2aModule.a2aPushScopeStats(front1.server)).toEqual({ scopes: 1, watchers: 1 });
    await front1.close(100);
    expect(delivery.posts).toHaveLength(0);

    // Restart front with the same durable push store dir and send NO client requests.
    const front2 = await bootFront({ upstream: studio.upstream, storeDir });
    expect(a2aModule.a2aPushScopeStats(front2.server)).toEqual({ scopes: 1, watchers: 1 });

    // Task transitions to terminal after restart -> restored watcher delivers signed webhook.
    studio.state.run.status = "succeeded";
    studio.state.run.updatedAt = "2026-12-19T10:00:05Z";
    studio.emitChange();

    await vi.waitFor(() => {
      const completed = delivery.posts.find(
        (p) =>
          (p.body as { statusUpdate?: { status?: { state?: string } } })?.statusUpdate?.status
            ?.state === "TASK_STATE_COMPLETED",
      );
      expect(completed).toBeDefined();
    });
    const completed = delivery.posts.find(
      (p) =>
        (p.body as { statusUpdate?: { status?: { state?: string } } })?.statusUpdate?.status
          ?.state === "TASK_STATE_COMPLETED",
    )!;
    expect(completed.headers.get("authorization")).toBe(`Bearer ${PUSH_SECRET}`);
    expect(completed.headers.get("x-a2a-notification-token")).toBe(PUSH_SECRET);
    const sig = completed.headers.get(PUSH_SIGNATURE_HEADER);
    expect(sig).toBeTruthy();
    expect(verifyPushRequest(sig!, completed.wireBody, pushJwks(), Date.now())).toEqual({
      ok: true,
    });
    await vi.waitFor(() => expect(a2aModule.a2aPushScopeStats(front2.server).watchers).toBe(0));
  });

  it("delivers completion push at startup when task finished during server downtime", async () => {
    const storeDir = makeTempDir();
    const studio = await createFakeStudio();

    const front1 = await bootFront({ upstream: studio.upstream, storeDir });
    await sendAsyncWithPush(front1.port);
    await front1.close(100);

    // Run finishes while no front server is running.
    studio.state.run.status = "succeeded";
    studio.state.run.updatedAt = "2026-12-19T10:00:08Z";

    // Server 2 starts with zero client requests -> reconcile delivers final webhook immediately.
    const front2 = await bootFront({ upstream: studio.upstream, storeDir });
    await vi.waitFor(() => {
      expect(
        delivery.posts.some(
          (p) =>
            (p.body as { statusUpdate?: { status?: { state?: string } } })?.statusUpdate?.status
              ?.state === "TASK_STATE_COMPLETED",
        ),
      ).toBe(true);
    });
    await vi.waitFor(() => expect(a2aModule.a2aPushScopeStats(front2.server).watchers).toBe(0));
  });

  it("re-runs authorization for the persisted user principal and fails closed when revoked after restart", async () => {
    const storeDir = makeTempDir();
    const studio = await createFakeStudio();
    const authenticate: FrontServerOptions["authenticate"] = () => ({
      kind: "user",
      id: "alice",
      attributes: { org: "acme" },
    });

    const front1 = await bootFront({
      upstream: studio.upstream,
      storeDir,
      authenticate,
      auth: { "*": () => ({ allow: true }) },
    });
    await sendAsyncWithPush(front1.port);
    await front1.close(100);

    const seenPrincipals: ServePrincipal[] = [];
    const front2 = await bootFront({
      upstream: studio.upstream,
      storeDir,
      authenticate,
      auth: {
        "*": (req) => {
          seenPrincipals.push(req.principal);
          return { allow: false, status: 403, reason: "revoked" };
        },
      },
    });

    await vi.waitFor(() => expect(a2aModule.a2aPushScopeStats(front2.server).watchers).toBe(0));
    studio.state.run.status = "succeeded";
    studio.state.run.updatedAt = "2026-12-19T10:00:12Z";
    studio.emitChange();
    await new Promise((r) => setTimeout(r, 80));

    expect(seenPrincipals.length).toBeGreaterThan(0);
    expect(seenPrincipals.every((p) => p.kind === "user" && p.id === "alice")).toBe(true);
    expect(delivery.posts).toHaveLength(0);
  });

  it("fails closed when the persisted principal becomes a filtered/scoped caller after restart", async () => {
    const storeDir = makeTempDir();
    const studio = await createFakeStudio();
    const authenticate: FrontServerOptions["authenticate"] = () => ({ kind: "user", id: "bob" });

    const front1 = await bootFront({
      upstream: studio.upstream,
      storeDir,
      authenticate,
      auth: { "*": () => ({ allow: true }) },
    });
    await sendAsyncWithPush(front1.port);
    await front1.close(100);

    const front2 = await bootFront({
      upstream: studio.upstream,
      storeDir,
      authenticate,
      auth: {
        "runs:search": () => ({ allow: true, filter: { owner: "bob" } }),
        "*": () => ({ allow: true }),
      },
    });

    await vi.waitFor(() => expect(a2aModule.a2aPushScopeStats(front2.server).watchers).toBe(0));
    studio.state.run.status = "succeeded";
    studio.state.run.updatedAt = "2026-12-19T10:00:15Z";
    studio.emitChange();
    await new Promise((r) => setTimeout(r, 80));

    expect(delivery.posts).toHaveLength(0);
  });

  it("refuses to restore token-mode scopes when project authentication is enabled after restart", async () => {
    const storeDir = makeTempDir();
    const studio = await createFakeStudio();

    const front1 = await bootFront({ upstream: studio.upstream, storeDir });
    await sendAsyncWithPush(front1.port);
    await front1.close(100);

    // Use a fresh upstream for front2 so no in-flight shutdown traffic from front1 can alias onto front2's assertions.
    const studio2 = await createFakeStudio();
    studio2.state.run.status = "succeeded";
    studio2.state.run.updatedAt = "2026-12-19T10:00:18Z";

    // Restart with project authentication enabled: old `{ kind: "token" }` scope must not be restored.
    const front2 = await bootFront({
      upstream: studio2.upstream,
      storeDir,
      authenticate: () => ({ kind: "user", id: "carol" }),
    });

    expect(a2aModule.a2aPushScopeStats(front2.server)).toEqual({ scopes: 0, watchers: 0 });
    studio2.emitChange();
    await new Promise((r) => setTimeout(r, 80));

    expect(studio2.seen).toHaveLength(0);
    expect(delivery.posts).toHaveLength(0);
  });

  it("fails closed on missing scope metadata, tampered principal/scopeKey, symlinks, and missing authorizeFor", async () => {
    const storeDir = makeTempDir();
    const studio = await createFakeStudio();

    const front1 = await bootFront({ upstream: studio.upstream, storeDir });
    await sendAsyncWithPush(front1.port);
    await front1.close(100);

    const files = readdirSync(storeDir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const originalPath = join(storeDir, files[0]!);
    const parsed = JSON.parse(readFileSync(originalPath, "utf8")) as Record<string, unknown>;

    // 1. Tamper principal without matching scopeKey -> refused.
    const tamperedDir = makeTempDir();
    const tampered = structuredClone(parsed) as { scope: { principal: unknown } };
    tampered.scope.principal = { kind: "service" };
    writeFileSync(join(tamperedDir, files[0]!), JSON.stringify(tampered));
    const frontTampered = await bootFront({ upstream: studio.upstream, storeDir: tamperedDir });
    expect(a2aModule.a2aPushScopeStats(frontTampered.server)).toEqual({ scopes: 0, watchers: 0 });

    // 2. Legacy file with no `scope` field -> refused at startup.
    const legacyDir = makeTempDir();
    const legacy = structuredClone(parsed);
    delete legacy.scope;
    writeFileSync(join(legacyDir, files[0]!), JSON.stringify(legacy));
    expect(listPersistedPushScopeFiles(legacyDir)).toEqual([]);

    // 3. Symlink to a valid scope file -> skipped fail-closed.
    const symDir = makeTempDir();
    symlinkSync(originalPath, join(symDir, files[0]!));
    expect(listPersistedPushScopeFiles(symDir)).toEqual([]);

    // 4. Calling restorePersistedA2aPushScopes without authorizeFor -> fails closed (returns 0).
    const lifetime = {};
    const restored = a2aModule.restorePersistedA2aPushScopes({
      lifetime,
      upstream: studio.upstream,
      storeDir,
      authorizeFor:
        undefined as unknown as a2aModule.RestorePersistedA2aPushScopesOptions["authorizeFor"],
    });
    expect(restored).toBe(0);
    expect(a2aModule.a2aPushScopeStats(lifetime)).toEqual({ scopes: 0, watchers: 0 });

    // 5. Invalid principal shapes rejected by parsePersistedPrincipal.
    expect(parsePersistedPrincipal(null)).toBeUndefined();
    expect(parsePersistedPrincipal({ kind: "token", extra: true })).toBeUndefined();
    expect(parsePersistedPrincipal({ kind: "user", id: "service:spoof" })).toBeUndefined();
    expect(parsePersistedPrincipal({ kind: "user", id: "dispatch:spoof" })).toBeUndefined();
    expect(parsePersistedPrincipal({ kind: "admin", id: "root" })).toBeUndefined();
  });

  it("does not re-deliver already-completed tasks on restart and reuses restored scope for later requests", async () => {
    process.env.OMEGA_A2A_PUSH_RETAIN_TERMINAL = "1";
    const storeDir = makeTempDir();
    const studio = await createFakeStudio();

    // Part A: task completes and delivers before restart -> NOT re-delivered on restart.
    const front1 = await bootFront({ upstream: studio.upstream, storeDir });
    await sendAsyncWithPush(front1.port);
    studio.state.run.status = "succeeded";
    studio.state.run.updatedAt = "2026-12-19T10:00:20Z";
    studio.emitChange();
    await vi.waitFor(() => expect(delivery.posts.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(a2aModule.a2aPushScopeStats(front1.server).watchers).toBe(0));
    // Allow terminal marker flush on close.
    await front1.close(100);
    delivery.posts.length = 0;

    const front2 = await bootFront({ upstream: studio.upstream, storeDir });
    expect(a2aModule.a2aPushScopeStats(front2.server)).toEqual({ scopes: 0, watchers: 0 });
    await new Promise((r) => setTimeout(r, 80));
    expect(delivery.posts).toHaveLength(0);
    await front2.close(100);

    // Part B: live request arriving after startup restore reuses the exact restored scope.
    const storeDirB = makeTempDir();
    studio.state.run.status = "running";
    studio.state.run.updatedAt = "2026-12-19T10:00:30Z";
    const front3 = await bootFront({ upstream: studio.upstream, storeDir: storeDirB });
    await sendAsyncWithPush(front3.port);
    await front3.close(100);

    const front4 = await bootFront({ upstream: studio.upstream, storeDir: storeDirB });
    expect(a2aModule.a2aPushScopeStats(front4.server)).toEqual({ scopes: 1, watchers: 1 });

    const getCfg = await fetch(`http://127.0.0.1:${front4.port}/a2a/greet`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        "a2a-version": "1.0",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "GetTaskPushNotificationConfig",
        params: { taskId: "r1", id: "hook-1" },
      }),
    });
    expect(getCfg.status).toBe(200);
    expect(a2aModule.a2aPushScopeStats(front4.server)).toEqual({ scopes: 1, watchers: 1 });

    studio.state.run.status = "succeeded";
    studio.state.run.updatedAt = "2026-12-19T10:00:35Z";
    studio.emitChange();
    await vi.waitFor(() => {
      const completed = delivery.posts.filter(
        (p) =>
          (p.body as { statusUpdate?: { status?: { state?: string } } })?.statusUpdate?.status
            ?.state === "TASK_STATE_COMPLETED",
      );
      expect(completed).toHaveLength(1);
    });
  });

  it("does not emit an unhandled rejection when the store directory is read-only at task completion", async () => {
    const storeDir = makeTempDir();
    const studio = await createFakeStudio();
    const front = await bootFront({ upstream: studio.upstream, storeDir });
    await sendAsyncWithPush(front.port);

    const files = readdirSync(storeDir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const scopeFile = join(storeDir, files[0]!);
    expect(JSON.parse(readFileSync(scopeFile, "utf8")).tasks?.r1?.terminal).not.toBe(true);

    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      if (isRoot) {
        rmSync(storeDir, { recursive: true, force: true });
        writeFileSync(storeDir, "read-only-sentinel");
      } else {
        chmodSync(storeDir, 0o500);
      }

      studio.state.run.status = "succeeded";
      studio.state.run.updatedAt = "2026-12-19T10:00:45Z";
      studio.emitChange();

      await vi.waitFor(() => {
        const completed = delivery.posts.filter(
          (post) =>
            (post.body as { statusUpdate?: { status?: { state?: string } } })?.statusUpdate?.status
              ?.state === "TASK_STATE_COMPLETED",
        );
        expect(completed).toHaveLength(1);
      });
      await vi.waitFor(() => expect(a2aModule.a2aPushScopeStats(front.server).watchers).toBe(0));
      await new Promise((r) => setTimeout(r, 80));

      expect(unhandled).toEqual([]);
      if (!isRoot) {
        expect(JSON.parse(readFileSync(scopeFile, "utf8")).tasks?.r1?.terminal).not.toBe(true);
      }

      const check = await fetch(`http://127.0.0.1:${front.port}/a2a/greet`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          "a2a-version": "1.0",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "GetTaskPushNotificationConfig",
          params: { taskId: "r1", id: "hook-1" },
        }),
      });
      expect(check.status).toBe(200);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (!isRoot) {
        chmodSync(storeDir, 0o700);
      }
    }
  });
});
