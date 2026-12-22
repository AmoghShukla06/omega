// Real authenticated HTTP server, only injected fake deploy callbacks; never Docker or CLI execution.
import { request as rawHttpRequest } from "node:http";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  startStudioServer,
  type StudioServerHandle,
  type StudioServerOptions,
} from "../http/server.js";
import type { StudioProject } from "../project/types.js";
import type { StudioDevControl } from "../worker/dev-control.js";
import { createStudioDeploy } from "./deploy.js";
import { STUDIO_ROUTES } from "./index.js";

type Event = { phase: string } | { url: string } | { accessToken: string };
type Deploy = (emit: (event: Event) => void) => Promise<number>;
type Snapshot = {
  attemptId?: string;
  attempt: number;
  version: number;
  state: string;
  logs: string[];
  url: string | null;
};
const TOKEN = "studio_deploy_synthetic_unit_token_00000000";
const PRIVATE = "synthetic-secret /unit-private/key raw-Docker-diagnostic";
const ADDRESS = "http://127.0.0.1:4231";
const workflow: AgentWorkflow = {
  id: "echo",
  name: "Echo",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "final", kind: "output" },
  ],
  edges: [{ id: "input-final", source: "input", target: "final" }],
};
const project: StudioProject = {
  name: "whole-project",
  root: "/unit-fixture/whole-project",
  source: "manifest",
  secretValues: [],
  entries: [
    {
      id: "echo",
      kind: "workflow",
      label: "Echo",
      source: { module: "./entry.js", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow } },
    },
  ],
};
const servers: StudioServerHandle[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function worker() {
  let replace!: (next: StudioProject) => void;
  const noop = () => () => undefined;
  const dev: StudioDevControl = {
    project,
    tracing: () => "off",
    recentEvents: () => [],
    subscribe: noop,
    onProject: (listener) => {
      replace = listener;
      return () => undefined;
    },
    onRunStarted: noop,
    onSecretValues: noop,
    info: () => ({
      pid: 42,
      generation: 1,
      state: "ready",
      startedAt: null,
      typescript: "none",
      inspector: null,
      reload: "off",
      problem: null,
      failure: null,
    }),
  };
  return { dev, reload: () => replace({ ...project, entries: [...project.entries] }) };
}
async function start(deploy?: Deploy, extra: Partial<StudioServerOptions> = {}) {
  const options = {
    ...(extra.dev || extra.fixture ? {} : { project }),
    token: TOKEN,
    store: new InMemoryWorkflowRunStore(),
    ...extra,
    ...(deploy === undefined ? {} : { deploy }),
  };
  const server = await startStudioServer(options);
  servers.push(server);
  return server;
}
function request(
  server: StudioServerHandle,
  method = "GET",
  body?: string,
  headers: Record<string, string> = {},
) {
  // As auth/auth.test.ts does: Node fetch rewrites Host, so use raw HTTP when testing that header.
  if (Object.hasOwn(headers, "host"))
    return new Promise<Response>((resolve, reject) => {
      const req = rawHttpRequest(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/studio/v1/deploy",
          method,
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => resolve(new Response(text, { status: res.statusCode ?? 500 })));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  return fetch(`${server.url}/studio/v1/deploy`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body }),
  });
}
async function snapshot(server: StudioServerHandle): Promise<Snapshot> {
  const response = await request(server);
  expect(response.status).toBe(200);
  return response.json() as Promise<Snapshot>;
}
async function terminal(
  server: StudioServerHandle,
  state: string,
  read = snapshot,
): Promise<Snapshot> {
  let current!: Snapshot;
  await vi.waitFor(async () => {
    current = await read(server);
    expect(current.state).toBe(state);
  });
  return current;
}

describe("Studio local project deploy HTTP contract", () => {
  it("registers both authenticated api operations in the existing dev contract", () => {
    const routes = STUDIO_ROUTES.filter((route) => route.path === "/studio/v1/deploy");
    expect(routes.map((route) => [route.method, route.group, route.operationId])).toEqual([
      ["GET", "api", "getDeploy"],
      ["POST", "api", "startDeploy"],
    ]);
    expect(
      STUDIO_OPERATIONS.filter((operation) => operation.path === "/studio/v1/deploy")
        .map((operation) => operation.operationId)
        .sort(),
    ).toEqual(["getDeploy", "startDeploy"]);
    const document = studioOpenApiDocument();
    expect(JSON.stringify(document)).toContain("StudioDeploySnapshot");
  });

  it("GET is side-effect free and POST alone starts a whole-project deployment", async () => {
    const done = deferred<number>();
    const deploy = vi.fn((_emit: (event: Event) => void) => done.promise);
    const server = await start(deploy);
    expect(await snapshot(server)).toMatchObject({
      attempt: 0,
      state: "idle",
      logs: [],
      url: null,
    });
    expect(deploy).not.toHaveBeenCalled();
    const accepted = await request(server, "POST", "{}");
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ attempt: 1, state: "running", url: null });
    expect(accepted.headers.get("studio-receipt-id")).toBeTruthy();
    expect(deploy).toHaveBeenCalledOnce();
    expect(deploy.mock.calls[0]).toHaveLength(1); // only emit: no HTTP path, command or arguments
    done.resolve(0);
    expect(await terminal(server, "succeeded")).toMatchObject({ url: null });
  });

  it("auth, Host and Origin refuse before the fake adapter can run", async () => {
    const deploy = vi.fn(async () => 0);
    const server = await start(deploy);
    for (const method of ["GET", "POST"]) {
      const body = method === "POST" ? "{}" : undefined;
      expect((await request(server, method, body, { authorization: "" })).status).toBe(401);
      expect((await request(server, method, body, { host: "foreign.invalid" })).status).toBe(403);
      expect(
        (await request(server, method, body, { origin: "https://foreign.invalid" })).status,
      ).toBe(403);
    }
    expect(deploy).not.toHaveBeenCalled();
  });

  // walk-lead's Agents QC, step 13: "serve's Deploy dialog says 'A running deployment cannot deploy itself', while the real
  // list of local deployments is under Deployments…". That sentence belongs to a deployment's own server (its identity names
  // the deployment); omega serve started for a project names the command that deploys it and where its deployments are listed.
  it("under serve for a project (no deployment named), a start says how to deploy it; a deployment's own server keeps the self-deploy sentence", async () => {
    const project = await start(async () => 0, { identity: { mode: "serve", deployment: null } });
    const deployment = await start(async () => 0, {
      identity: { mode: "serve", deployment: { name: "walk", revision: 3 } },
    });
    const message = async (server: StudioServerHandle) => {
      const answer = await request(server, "POST", "{}");
      expect(answer.status).toBe(409);
      const body = (await answer.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("deploy_unavailable");
      return body.error.message;
    };
    const forProject = await message(project);
    expect(forProject).not.toContain("A running deployment cannot deploy itself");
    expect(forProject).toContain("omega deploy --local-docker");
    expect(forProject).toContain("Deployments…");
    expect(await message(deployment)).toBe(
      "A running deployment cannot deploy itself: it has no Docker or control-plane credentials. Run omega deploy from your project.",
    );
  });

  it("under serve, even with an injected adapter: the status reads idle, a start and a token read are 409 deploy_unavailable with a setup sentence; no adapter in dev is unavailable (403)", async () => {
    const deploy = vi.fn(async () => 0);
    const served = await start(deploy, { identity: { mode: "serve" } });
    const status = await request(served);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ state: "idle", attempt: 0, url: null });
    for (const answer of [
      await request(served, "POST", "{}"),
      await request(served, "POST", "not json"),
      await tokenRead(served, "1"),
    ]) {
      expect(answer.status).toBe(409);
      const body = (await answer.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("deploy_unavailable");
      expect(body.error.message).toMatch(/omega deploy/);
    }
    expect(deploy).not.toHaveBeenCalled();
    const none = await start();
    expect((await request(none)).status).toBe(403);
    expect((await request(none, "POST", "{}")).status).toBe(403);
  });

  it("accepts only a bounded empty object and never browser-supplied target, path or argv", async () => {
    const deploy = vi.fn(async () => 0);
    const server = await start(deploy);
    for (const body of [
      "",
      "null",
      "[]",
      "false",
      "1",
      '""',
      "{",
      '{"target":"local-docker"}',
      '{"project":"/other"}',
      '{"args":["--control-plane","https://foreign.invalid"]}',
      '{"token":"synthetic"}',
    ]) {
      expect((await request(server, "POST", body)).status, body).toBe(400);
    }
    expect((await request(server, "POST", " ".repeat(1025) + "{}")).status).toBe(413);
    expect(deploy).not.toHaveBeenCalled();
  });

  it("two simultaneous starts invoke once and worker reload retains the busy slot", async () => {
    const done = deferred<number>();
    const deploy = vi.fn((_emit: (event: Event) => void) => done.promise);
    const fake = worker();
    const server = await start(deploy, { dev: fake.dev });
    const responses = await Promise.all([
      request(server, "POST", "{}"),
      request(server, "POST", "{}"),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
    expect(deploy).toHaveBeenCalledOnce();
    const before = await snapshot(server);
    fake.reload();
    expect(await snapshot(server)).toEqual(before);
    expect((await request(server, "POST", "{}")).status).toBe(409);
    done.resolve(0);
    await terminal(server, "succeeded");
  });

  it("keyed replay keeps the accepted snapshot and receipt without starting again", async () => {
    const deploy = vi.fn(async (emit: (event: Event) => void) => {
      emit({ url: ADDRESS });
      return 0;
    });
    const server = await start(deploy);
    const headers = { "idempotency-key": "deploy-unit-once" };
    const first = await request(server, "POST", "{}", headers);
    expect(first.status).toBe(202);
    const accepted = await first.json();
    await terminal(server, "succeeded");
    const replay = await request(server, "POST", "{}", headers);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(accepted);
    expect(replay.headers.get("studio-receipt-id")).toBe(first.headers.get("studio-receipt-id"));
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(deploy).toHaveBeenCalledOnce();
  });

  it("caps curated logs and publishes only a structured safe URL after exit zero", async () => {
    const done = deferred<number>();
    let emit!: (event: Event) => void;
    const server = await start((callback) => {
      emit = callback;
      return done.promise;
    });
    expect((await request(server, "POST", "{}")).status).toBe(202);
    for (let index = 0; index < 450; index++) emit({ phase: index % 2 ? "building" : "health" });
    emit({ phase: PRIVATE });
    emit({ url: ADDRESS });
    const running = await snapshot(server);
    expect(running.url).toBeNull();
    expect(running.logs).toHaveLength(200);
    expect(running.logs.every((line) => line.length <= 80)).toBe(true);
    expect(running.logs).toEqual(expect.arrayContaining(["Building image", "Checking health"]));
    expect(JSON.stringify(running)).not.toContain(PRIVATE);
    done.resolve(0);
    expect(await terminal(server, "succeeded")).toMatchObject({ url: ADDRESS });
  });

  it.each([
    "javascript:alert(1)",
    "data:text/plain,synthetic",
    "/relative",
    "http://foreign.invalid/",
    "http://localhost/",
    "http://127.0.0.1:4231/private-path",
    "http://synthetic@127.0.0.1:4231/",
    "http://127.0.0.1:4231/?token=synthetic",
    "http://127.0.0.1:4231/#synthetic",
    "http://127.0.0.1:4231/?",
    "http://127.0.0.1:4231/#",
    "http://127.1:4231/",
    "http://127.0.0.1:4231/\n",
    "http://127.0.0.1:99999/",
  ])("finishes without an openable address for unsafe result %s", async (url) => {
    const server = await start(async (emit) => {
      emit({ url });
      return 0;
    });
    expect((await request(server, "POST", "{}")).status).toBe(202);
    expect(await terminal(server, "succeeded")).toMatchObject({ url: null });
  });

  it.each(["throw", "reject", "nonzero"])(
    "handles %s with fixed output, no stale URL, and only explicit retry",
    async (failure) => {
      const deploy = vi.fn<Deploy>().mockImplementationOnce(async (emit) => {
        emit({ url: ADDRESS });
        return 0;
      });
      if (failure === "throw")
        deploy.mockImplementationOnce(() => {
          throw new Error(PRIVATE);
        });
      else
        deploy.mockImplementationOnce(async (emit) => {
          emit({ url: ADDRESS });
          if (failure === "reject") throw new Error(PRIVATE);
          return 1;
        });
      deploy.mockImplementationOnce(async () => 0);
      const server = await start(deploy);
      expect((await request(server, "POST", "{}")).status).toBe(202);
      expect((await terminal(server, "succeeded")).url).toBe(ADDRESS);
      expect((await request(server, "POST", "{}")).status).toBe(202);
      const failed = await terminal(server, "failed");
      expect(failed).toMatchObject({ attempt: 2, url: null });
      expect(JSON.stringify(failed)).not.toContain(PRIVATE);
      await snapshot(server);
      expect(deploy).toHaveBeenCalledTimes(2);
      expect((await request(server, "POST", "{}")).status).toBe(202);
      expect(await terminal(server, "succeeded")).toMatchObject({ attempt: 3, url: null });
    },
  );
});

const ACCESS = "row51-synthetic-deployment-access";
async function tokenRead(
  server: StudioServerHandle,
  attempt = "1",
  headers: Record<string, string> = {},
  attemptId?: string,
) {
  const identity =
    attemptId ?? ((await (await request(server)).json()) as Snapshot).attemptId ?? "";
  return fetch(
    `${server.url}/studio/v1/deploy/token?attempt=${attempt}&attemptId=${encodeURIComponent(identity)}`,
    { headers: { authorization: `Bearer ${TOKEN}`, ...headers } },
  );
}
describe("attempt-bound deployment token HTTP custody", () => {
  it("reveals only on explicit current-success GET with no cache or receipt and no poll disclosure", async () => {
    const deploy = vi.fn(async (emit: (event: Event) => void) => {
      emit({ accessToken: ACCESS });
      emit({ url: "https://agent.example/proxy/app" });
      return 0;
    });
    const server = await start(deploy);
    expect((await tokenRead(server)).status).toBe(403);
    await request(server, "POST", "{}");
    const current = await terminal(server, "succeeded");
    expect(current.url).toBe("https://agent.example/proxy/app");
    expect(JSON.stringify(current)).not.toContain(ACCESS);
    const reply = await tokenRead(server, "1", { origin: server.url });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ token: ACCESS });
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(reply.headers.get("pragma")).toBe("no-cache");
    for (const header of ["etag", "last-modified", "studio-receipt-id"])
      expect(reply.headers.get(header)).toBeNull();
    await tokenRead(server);
    expect(deploy).toHaveBeenCalledOnce();
  });
  it("rechecks auth and strict same-origin even for normal allowed origins", async () => {
    const server = await start(
      async (emit) => {
        emit({ accessToken: ACCESS });
        return 0;
      },
      { allowOrigins: ["https://allowed.example"] },
    );
    await request(server, "POST", "{}");
    await terminal(server, "succeeded");
    expect((await tokenRead(server, "1", { authorization: "" })).status).toBe(401);
    for (const origin of ["https://allowed.example", "https://foreign.example", "null"]) {
      const reply = await tokenRead(server, "1", { origin });
      expect(reply.status).toBe(403);
      expect(await reply.text()).not.toContain(ACCESS);
    }
  });
  it("refuses stale malformed failed missing and restarted token reads (and serve's is 409)", async () => {
    let calls = 0;
    const server = await start(async (emit) => {
      emit({ accessToken: ACCESS });
      return ++calls === 1 ? 0 : 1;
    });
    await request(server, "POST", "{}");
    await terminal(server, "succeeded");
    for (const attempt of ["0", "2", "", "01", "1&attempt=1", "1.0"])
      expect((await tokenRead(server, attempt)).status).toBe(403);
    await request(server, "POST", "{}");
    await terminal(server, "failed");
    expect((await tokenRead(server, "2")).status).toBe(403);
    expect((await tokenRead(await start(async () => 0))).status).toBe(403);
    // Under serve nothing deploys from inside the deployment: 409 deploy_unavailable, never a token.
    expect(
      (await tokenRead(await start(async () => 0, { identity: { mode: "serve" } }))).status,
    ).toBe(409);
    const absent = await start(async () => 0);
    await request(absent, "POST", "{}");
    await terminal(absent, "succeeded");
    expect((await tokenRead(absent)).status).toBe(403);
  });
  it("refuses a previous server successful identity after replacement succeeds with the same counter and auth key", async () => {
    // Test restart identity, not fetch's global pool racing the old server's socket close.
    // Every request gets a fresh socket and consumes its body; neither POST is retried.
    const freshRequest = (
      server: StudioServerHandle,
      method = "GET",
      route = "/studio/v1/deploy",
    ) =>
      new Promise<Response>((resolve, reject) => {
        const req = rawHttpRequest(
          `${server.url}${route}`,
          {
            method,
            agent: false,
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              text += chunk;
            });
            res.on("error", reject);
            res.on("end", () => resolve(new Response(text, { status: res.statusCode ?? 500 })));
          },
        );
        req.on("error", reject);
        req.end(method === "POST" ? "{}" : undefined);
      });
    const read = async (server: StudioServerHandle): Promise<Snapshot> => {
      const response = await freshRequest(server);
      expect(response.status).toBe(200);
      return response.json() as Promise<Snapshot>;
    };
    const reveal = (server: StudioServerHandle, attemptId?: string) =>
      freshRequest(
        server,
        "GET",
        `/studio/v1/deploy/token?attempt=1&attemptId=${encodeURIComponent(attemptId ?? "")}`,
      );
    const previousDeploy = vi.fn<Deploy>(async (emit) => {
      emit({ accessToken: ACCESS });
      return 0;
    });
    const previous = await start(previousDeploy);
    expect((await freshRequest(previous, "POST")).status).toBe(202);
    const before = await terminal(previous, "succeeded", read);
    const previousToken = await reveal(previous, before.attemptId);
    expect(previousToken.status).toBe(200);
    expect(await previousToken.json()).toEqual({ token: ACCESS });
    const port = previous.port;
    await previous.close();
    servers.splice(servers.indexOf(previous), 1);
    const replacementDeploy = vi.fn<Deploy>(async (emit) => {
      emit({ accessToken: "row51-replacement-access" });
      return 0;
    });
    const replacement = await start(replacementDeploy, { port });
    expect(replacement.port).toBe(port);
    expect(replacement.url).toBe(previous.url);
    expect(replacement.token).toBe(previous.token);
    expect((await freshRequest(replacement, "POST")).status).toBe(202);
    const after = await terminal(replacement, "succeeded", read);
    expect(after.attempt).toBe(before.attempt);
    expect(before.attemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(after.attemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(after.attemptId).not.toBe(before.attemptId);
    const stale = await reveal(replacement, before.attemptId);
    expect(stale.status).toBe(403);
    expect(await stale.text()).not.toContain("row51-replacement-access");
    const current = await reveal(replacement, after.attemptId);
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({ token: "row51-replacement-access" });
    expect(previousDeploy).toHaveBeenCalledOnce();
    expect(replacementDeploy).toHaveBeenCalledOnce();
  });
  it("requires one nonempty opaque identity with no numeric fallback", async () => {
    const server = await start(async (emit) => {
      emit({ accessToken: ACCESS });
      return 0;
    });
    await request(server, "POST", "{}");
    const current = await terminal(server, "succeeded");
    for (const query of [
      "attempt=1",
      "attempt=1&attemptId=",
      "attempt=1&attemptId=1",
      `attempt=1&attemptId=${current.attemptId}&attemptId=${current.attemptId}`,
    ]) {
      const response = await fetch(`${server.url}/studio/v1/deploy/token?${query}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(response.status, query).toBe(403);
      expect(await response.text()).not.toContain(ACCESS);
    }
    expect((await tokenRead(server, "1", {}, current.attemptId)).status).toBe(200);
  });
  it("registers token reads and a safe HTTPS success shape", () => {
    expect(
      STUDIO_OPERATIONS.find((operation) => operation.operationId === "getDeployToken"),
    ).toMatchObject({ method: "get", path: "/studio/v1/deploy/token" });
    expect(STUDIO_ROUTES.find((route) => route.operationId === "getDeployToken")).toMatchObject({
      method: "GET",
      group: "api",
    });
    const served = studioOpenApiDocument({ mode: "serve" }) as {
      paths: Record<
        string,
        Record<string, { summary: string; "x-omega-serve-operator-only"?: boolean }>
      >;
    };
    expect(served.paths["/studio/v1/deploy/token"]!.get).toMatchObject({
      "x-omega-serve-operator-only": true,
    });
    expect(served.paths["/studio/v1/deploy/token"]!.get!.summary).toContain(
      "only the deployment's operator can call this",
    );
  });
});

// Supplemental custody boundaries; fixtures are synthetic and remain on loopback.
it("refuses token reads while a new attempt runs and after its failure", async () => {
  const pending = deferred<number>();
  const deploy = vi
    .fn<Deploy>()
    .mockImplementationOnce(async (emit) => {
      emit({ accessToken: ACCESS });
      return 0;
    })
    .mockImplementationOnce(async (emit) => {
      emit({ accessToken: "row51-new-unfinished-token" });
      return pending.promise;
    });
  const server = await start(deploy);
  await request(server, "POST", "{}");
  await terminal(server, "succeeded");
  expect((await tokenRead(server)).status).toBe(200);
  await request(server, "POST", "{}");
  expect((await tokenRead(server, "1")).status).toBe(403);
  expect((await tokenRead(server, "2")).status).toBe(403);
  pending.resolve(1);
  await terminal(server, "failed");
  expect((await tokenRead(server, "2")).status).toBe(403);
});
it("does not bypass normal response redaction to reveal a known project secret", async () => {
  const server = await start(
    async (emit) => {
      emit({ accessToken: ACCESS });
      return 0;
    },
    { project: { ...project, secretValues: [ACCESS] } },
  );
  await request(server, "POST", "{}");
  await terminal(server, "succeeded");
  const response = await tokenRead(server);
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain(ACCESS);
});
it("checks Host before a token request can reveal anything", async () => {
  const server = await start(async (emit) => {
    emit({ accessToken: ACCESS });
    return 0;
  });
  await request(server, "POST", "{}");
  await terminal(server, "succeeded");
  const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = rawHttpRequest(
      {
        host: "127.0.0.1",
        port: server.port,
        path: "/studio/v1/deploy/token?attempt=1",
        headers: { host: "foreign.invalid", authorization: `Bearer ${TOKEN}` },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode!, text }));
      },
    );
    req.on("error", reject);
    req.end();
  });
  expect(response.status).toBe(403);
  expect(response.text).not.toContain(ACCESS);
});

describe("createStudioDeploy gpu_unsupported refusal", () => {
  it("surfaces gpu_unsupported failureReason with the requested GPU size for the Studio deploy panel", async () => {
    const slot = createStudioDeploy(async (emit) => {
      emit({ phase: "bundling" });
      emit({ refusal: { reason: "gpu_unsupported", size: "gpu-t4" } });
      return 1;
    });
    slot.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const snap = slot.read();
    expect(snap.state).toBe("failed");
    expect(snap.failureReason).toContain("gpu-t4");
    expect(snap.failureReason).toContain("gpu_unsupported");
    expect(snap.failureReason).toContain("never fall back to CPU");
  });
});
