import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseStudioThreadCreate } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { DeploymentClient } from "./deploy/client.js";
import { parseDeploymentView } from "./deploy/protocol.js";
import { startFrontServer, type FrontServerOptions } from "./serve/front-server.js";
import { ServeOriginPolicy } from "./serve/origin-policy.js";
import { serveTokenDigest } from "./serve/token.js";

// An id of "", "." or ".." cannot be sent as one URL path segment (the URL parser drops it), so no request is made with it.
const BAD = ["", ".", ".."];
const TOKEN = "synthetic-path-segments-token-000000000000000000";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** The front server over a Studio that has nothing and records the path of every request it is sent. */
async function front() {
  const seen: string[] = [];
  const upstream = createServer((req, res) => {
    seen.push(`${req.method} ${(req.url ?? "").split("?")[0]}`);
    req.resume();
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        upstream.close(() => resolve());
        upstream.closeAllConnections();
      }),
  );
  const server = await startFrontServer({
    host: "127.0.0.1",
    port: 0,
    tokenDigest: serveTokenDigest(TOKEN),
    upstream: {
      host: "127.0.0.1",
      port: (upstream.address() as AddressInfo).port,
      token: "synthetic-path-segments-private-0000000000000000",
    },
    origins: new ServeOriginPolicy([]),
    studioPage: false,
    env: {},
    draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
  } as FrontServerOptions);
  cleanups.push(() => server.close(100));
  return async (route: string, body: unknown) => {
    seen.length = 0;
    const response = await fetch(`http://127.0.0.1:${server.port}${route}`, {
      method: "POST",
      headers: { "x-api-key": TOKEN, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    await response.text();
    return { status: response.status, seen: [...seen] };
  };
}

describe("ids a LangGraph request names in its body", () => {
  const SUPERSTEPS = [{ updates: [{ values: { a: 1 }, as_node: "n" }] }];
  /** The route, its body for an id, the request that id makes, and the requests a refused id still makes (none of them name it). */
  const ROWS: ReadonlyArray<readonly [string, (id: string) => unknown, string, readonly string[]]> =
    [
      ["/runs/wait", (id) => ({ assistant_id: id, input: {} }), "GET /studio/v1/entries/id-1", []],
      ["/runs/batch", (id) => [{ assistant_id: id, input: {} }], "GET /studio/v1/entries/id-1", []],
      ["/assistants", (id) => ({ graph_id: id }), "POST /studio/v1/entries/id-1/presets", []],
      [
        "/threads",
        (id) => ({ thread_id: "t", metadata: { graph_id: id }, supersteps: SUPERSTEPS }),
        "GET /studio/v1/entries/id-1",
        ["POST /studio/v1/threads"],
      ],
      ["/runs/cancel", (id) => ({ thread_id: "t", run_ids: [id] }), "GET /studio/v1/runs/id-1", []],
    ];

  it.each(ROWS)("POST %s", async (route, body, request, others) => {
    const call = await front();
    expect((await call(route, body("id-1"))).seen).toContain(request);
    for (const bad of BAD) {
      const { status, seen } = await call(route, body(bad));
      expect(status, JSON.stringify(bad)).toBeGreaterThanOrEqual(400);
      expect(
        seen.filter((path) => !others.includes(path)),
        JSON.stringify(bad),
      ).toEqual([]);
    }
  });
});

describe("deployment ids", () => {
  const view = (id: string) => ({ id, name: "app", revision: 1, status: "live" });

  it('refuses a control plane answer whose id is "." or ".."', () => {
    expect(parseDeploymentView(view("dep-1")).id).toBe("dep-1");
    for (const bad of BAD)
      expect(() => parseDeploymentView(view(bad)), JSON.stringify(bad)).toThrow(
        "The control plane",
      );
  });

  it("the deployment client sends no request for one", async () => {
    const sent: string[] = [];
    const client = new DeploymentClient({
      baseUrl: "https://cp.example.test",
      token: "test-token-for-the-control-plane",
      fetch: async (url: string) => {
        sent.push(url);
        return Response.json({});
      },
    } as never);
    const alert = "alert-01234567-89ab-cdef-0123-456789abcdef";
    for (const bad of BAD) {
      for (const call of [
        () => client.get(bad),
        () => client.health(bad),
        () => client.removeDomain(bad, "a.example.test"),
        () => client.removeDomain("dep-1", bad),
        () => client.deleteAlert(bad, alert),
        () => client.deleteAlert("dep-1", bad),
      ]) {
        await expect((async () => call())(), JSON.stringify(bad)).rejects.toThrow();
      }
    }
    expect(sent).toEqual([]);
  });
});

it('a thread id cannot be "." or "..", so the thread and cron sweeps never put one in a path', () => {
  for (const threadId of BAD)
    expect(() => parseStudioThreadCreate({ threadId }), JSON.stringify(threadId)).toThrow(
      "threadId",
    );
});
