import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteStatusError, request, runsRemoteCommand } from "./runs-remote.js";
import { resolveProjectAuth, withProjectAuth } from "./runs-project-auth.js";

const RUNS_URL = new URL("http://127.0.0.1:43199/studio/v1/runs");
const TOKEN = "fixture-stopped-token-0123456789";
const CREATE_BODY = JSON.stringify({ entry: "greet", input: { name: "Ada" } });

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(): Promise<string> {
  const root = fileURLToPath(new URL("../../../.omega/runs-remote-stopped/fixtures/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-"));
  dirs.push(dir);
  return dir;
}

async function catchRemoteStatus(work: () => Promise<unknown>): Promise<RemoteStatusError> {
  try {
    await work();
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteStatusError);
    return error as RemoteStatusError;
  }
  throw new Error("Expected request to throw RemoteStatusError.");
}

describe("runs-remote 503 deployment_stopped handling", () => {
  it("names a stopped deployment on a 503 with code deployment_stopped and keeps status/code fields", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { error: { code: "deployment_stopped", message: "This deployment is stopped and accepts no new runs." } },
        { status: 503 }
      )
    );

    const err = await catchRemoteStatus(() => request(RUNS_URL, TOKEN, { body: CREATE_BODY, errorCode: true }));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(err.status).toBe(503);
    expect(err.code).toBe("deployment_stopped");
    expect(err.message).toContain("stopped");
    expect(err.message).toContain("deployment_stopped");
    expect(err.message).toContain("omega deploy start");
    // The advice works as printed: a local deployment needs --local-docker and its name; any other is resumed in Studio or over HTTP.
    expect(err.message).toBe("Run create failed: this deployment is stopped and starts no new runs (deployment_stopped). Start it again, then retry: " +
      "for a local deployment, omega deploy start --local-docker --name <name>; for any other, resume it in Studio or with POST /deployment/resume.");
  });

  it("also reads a 503 deployment_stopped body when errorCode is omitted", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { error: { code: "deployment_stopped", message: "Deployment is stopped." } },
        { status: 503 }
      )
    );

    const err = await catchRemoteStatus(() => request(RUNS_URL, TOKEN, { body: "{}" }));

    expect(err.status).toBe(503);
    expect(err.code).toBe("deployment_stopped");
    expect(err.message).toContain("stopped");
    expect(err.message).toContain("deployment_stopped");
  });

  it("keeps the plain HTTP 503 message when a 503 answer has no body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));

    const err = await catchRemoteStatus(() => request(RUNS_URL, TOKEN, { body: CREATE_BODY, errorCode: true }));

    expect(err.status).toBe(503);
    expect(err.code).toBeUndefined();
    expect(err.message).toBe("Run create failed: the server answered HTTP 503.");
  });

  it("keeps the plain HTTP 503 message for other 503 error codes", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { error: { code: "server_draining", message: "Server is draining." } },
        { status: 503 }
      )
    );

    const err = await catchRemoteStatus(() => request(RUNS_URL, TOKEN, { body: CREATE_BODY, errorCode: true }));

    expect(err.status).toBe(503);
    // Only a stopped deployment's code reaches the error from a 503; any other 503 keeps the fields it had before (none).
    expect(err.code).toBeUndefined();
    expect(err.message).toBe("Run create failed: the server answered HTTP 503.");
  });

  it("names why the server's worker does not run on a 503, without the bearer", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { error: { code: "worker_unavailable", message: `The server's worker is not running: it kept exiting (${TOKEN}).` } },
        { status: 503 }
      )
    );

    const err = await catchRemoteStatus(() => request(RUNS_URL, TOKEN, { body: CREATE_BODY }));

    expect(err.status).toBe(503);
    expect(err.code).toBe("worker_unavailable");
    expect(err.message).toBe("Run create failed: the server answered HTTP 503 (worker_unavailable): The server's worker is not running: it kept exiting ([redacted]).");
  });

  it("leaves a 500 with a JSON body unchanged and cancels its response stream unread", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(JSON.stringify({ error: { code: "deployment_stopped", message: "boom" } })));
      },
      pull(controller) { controller.close(); },
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 500, headers: { "content-type": "application/json" } })
    );

    const err = await catchRemoteStatus(() => request(RUNS_URL, TOKEN, { body: CREATE_BODY, errorCode: true }));

    expect(err.status).toBe(500);
    expect(err.code).toBeUndefined();
    expect(err.message).toBe("Run create failed: the server answered HTTP 500.");
    expect(cancelled).toBe(true);
  });

  it("bounds 503 error body reads to ERROR_BODY_CAP and falls back to the HTTP 503 message", async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(40_000).fill(0x78);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls >= 10) { controller.close(); return; }
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 503, headers: { "content-type": "application/json" } })
    );

    const err = await catchRemoteStatus(() => request(RUNS_URL, TOKEN, { body: CREATE_BODY, errorCode: true }));

    expect(err.status).toBe(503);
    expect(err.code).toBeUndefined();
    expect(err.message).toBe("Run create failed: the server answered HTTP 503.");
    expect(pulls).toBe(2);
    expect(cancelled).toBe(true);
  });

  it("masks the project credential in a 503 error body", async () => {
    const dir = await makeTempDir();
    const credential = "synthetic-project-cred-stopped-01";
    const credFile = join(dir, "project-auth");
    await writeFile(credFile, credential, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { error: { code: "deployment_stopped", message: `Stopped while serving ${credential}` } },
        { status: 503 }
      )
    );

    const err = await withProjectAuth(credFile, async () => {
      resolveProjectAuth("flags");
      return await catchRemoteStatus(() => request(RUNS_URL, TOKEN, { body: CREATE_BODY, errorCode: true }));
    });

    expect(err.status).toBe(503);
    expect(err.code).toBe("deployment_stopped");
    expect(err.serverMessage).toBe("Stopped while serving [redacted]");
    expect(err.serverMessage?.includes(credential)).toBe(false);
    expect(err.message.includes(credential)).toBe(false);
  });

  it("prints the stopped-deployment explanation on stderr for omega runs create without echoing the bearer", async () => {
    const dir = await makeTempDir();
    vi.stubEnv("OMEGA_HOME", join(dir, "home"));
    vi.stubEnv("OMEGA_PROFILE", undefined);
    vi.stubEnv("OMEGA_RUNS_SERVER", undefined);
    vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
    const tokenFile = join(dir, "token");
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(
        { error: { code: "deployment_stopped", message: `Deployment stopped (${TOKEN})` } },
        { status: 503 }
      )
    );

    let out = "";
    let err = "";
    const code = await runsRemoteCommand(
      ["create", "--entry", "greet", "--input", '{"name":"Ada"}', "--server", "http://127.0.0.1:43199", "--token-file", tokenFile],
      (text) => { out += text; },
      (text) => { err += text; }
    );

    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("stopped");
    expect(err).toContain("deployment_stopped");
    expect(err).toContain("omega deploy start");
    expect(err.includes(TOKEN)).toBe(false);
  });
});
