// The front server's mounts and the auth action table at work on the real agent server: a handler the table
// asks can refuse an admitted request (403 or 404) without Studio ever seeing it, a mount added above the Studio
// mount answers its own path, and the Studio mount stays last.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "../agent-server.js";
import { mintServeToken } from "../token.js";
import { SERVE_MOUNTS, serveMountFor } from "./index.js";
import { isOpenStudioRequest } from "./studio.js";

const FIXTURE = fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url));
let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-mounts-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("front-server mounts", () => {
  it("the index tries health first and ends with the Studio mount, which answers every other request", () => {
    expect(SERVE_MOUNTS.map((mount) => mount.name)).toEqual(["health", "mcp", "a2a", "metrics", "shared-run", "swarm", "langgraph", "studio"]);
    expect(serveMountFor({ method: "GET", pathname: "/health", studioPage: false }).name).toBe("health");
    expect(serveMountFor({ method: "POST", pathname: "/health", studioPage: false }).name).toBe("studio");
    expect(serveMountFor({ method: "GET", pathname: "/anything", studioPage: false }).name).toBe("studio");
    expect(() => serveMountFor({ method: "GET", pathname: "/x", studioPage: false }, [])).toThrow("must be last");
  });

  it("opens the document and /docs without a token always, the page and assets only with --studio", () => {
    const open = (pathname: string, studioPage: boolean, method = "GET") => isOpenStudioRequest({ method, pathname, studioPage });
    expect([open("/docs", false), open("/studio/v1/openapi.json", false), open("/", false), open("/assets/app.js", false)]).toEqual([true, true, false, false]);
    expect([open("/", true), open("/assets/app.js", true), open("/studio/v1/info", true)]).toEqual([true, true, false]);
    expect(open("/docs", false, "POST")).toBe(false);
  });

  it("an auth handler refuses an admitted request before Studio sees it; a mount above Studio answers its own path", async () => {
    const token = mintServeToken();
    const asked: string[] = [];
    let handle: AgentServerHandle | undefined;
    try {
      handle = await startAgentServer({
        projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "auth.sqlite"),
        auth: {
          "threads:delete": (request) => { asked.push(request.operationId); return { allow: false, status: 404, reason: "No thread has this id for you." }; },
          "runs:create": (request) => { asked.push(request.operationId); return { allow: false, status: 403, reason: "Runs are read-only here." }; }
        }
      });
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const thread = await (await fetch(`${handle.url}/studio/v1/threads`, { method: "POST", headers: auth, body: JSON.stringify({ entryId: "greet" }) })).json() as { id: string };
      const hidden = await fetch(`${handle.url}/studio/v1/threads/${thread.id}`, { method: "DELETE", headers: auth });
      expect(hidden.status).toBe(404);
      expect((await hidden.json()).error).toEqual({ code: "not_found", message: "No thread has this id for you." });
      // Refused before Studio: the thread is still there.
      expect((await fetch(`${handle.url}/studio/v1/threads/${thread.id}`, { headers: auth })).status).toBe(200);
      const forbidden = await fetch(`${handle.url}/studio/v1/runs`, { method: "POST", headers: auth, body: JSON.stringify({ entry: "greet", input: "x" }) });
      expect(forbidden.status).toBe(403);
      expect((await forbidden.json()).error.code).toBe("forbidden");
      expect((await (await fetch(`${handle.url}/studio/v1/runs`, { headers: auth })).json() as { runs: unknown[] }).runs).toEqual([]);
      expect(asked).toEqual(["deleteThread", "createRun"]);
      // Without the token nothing reaches a handler: 401 first.
      expect((await fetch(`${handle.url}/studio/v1/threads/${thread.id}`, { method: "DELETE" })).status).toBe(401);
      expect(asked).toHaveLength(2);
    } finally {
      await handle?.close();
    }
  });
});
