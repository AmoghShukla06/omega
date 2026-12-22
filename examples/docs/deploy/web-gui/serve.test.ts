// Runs each command of "Chat in the local web GUI" with the built CLI, in a temporary directory with
// a clean environment. The model is a scripted OpenAI-compatible endpoint on 127.0.0.1: no key, no
// network.
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { answer, main } from "./check.ts";
import { startModelEndpoint } from "./model-endpoint.ts";
import { call, cleanEnv, runOmega, startOmegaWeb, tempDir, type OmegaWeb } from "./omega-web.ts";

async function project(): Promise<string> {
  const root = await tempDir("omega-web-test-");
  await mkdir(join(root, "scratch"));
  return root;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

const chat = (web: OmegaWeb, body: unknown) =>
  call(web, { method: "POST", path: "/api/chat", headers: { "content-type": "application/json" }, body });

test("step 1: omega web --workspace scratch serves the page and answers with the echo model", async () => {
  const root = await project();
  const web = await startOmegaWeb(["--workspace", "scratch"], cleanEnv(root), root);
  try {
    assert.match(web.output(), /^Omega Chat web GUI running at http:\/\/127\.0\.0\.1:\d+ {2}\(Ctrl-C to stop\)$/m);
    assert.match(web.output(), /The launch token is left out because this output is not a terminal; it was written to /);
    assert.notEqual(web.port, 0, "port 0, the default, lets the OS pick a free port");
    assert.equal((await call(web)).status, 200);
    const turn = await chat(web, { message: "Can I return a gift?", sessionId: "demo" });
    assert.equal(turn.status, 200);
    assert.equal((JSON.parse(turn.text) as { reply: string }).reply, "Echo: Can I return a gift?");
    const posture = JSON.parse((await call(web, { path: "/api/posture" })).text) as { posture: { model: string } };
    assert.equal(posture.posture.model, "echo");
    // The built-in agent's toolkit: file, shell and search tools, and browser tools when this machine
    // has a Playwright Chromium (or a supported system Chrome, Chromium or Edge); without one the notes say so.
    // cleanEnv sets OMEGA_OFFLINE=1, so the web tools are left out.
    const tools = JSON.parse((await call(web, { path: "/api/tools" })).text) as { tools: { name: string }[]; notes: string[] };
    const names = tools.tools.map((tool) => tool.name);
    for (const name of ["file_read", "file_write", "edit_file", "shell", "grep"]) {
      assert.ok(names.includes(name), name);
    }
    for (const name of ["web_search", "fetch_url"]) assert.ok(!names.includes(name), `${name} is not offered offline`);
    const browserUnavailable = tools.notes.some((note) => note.startsWith("browser: unavailable"));
    if (browserUnavailable) assert.ok(!names.some((name) => name.startsWith("browser_")), "no browser tool while the notes say unavailable");
    else assert.ok(names.includes("browser_open"), "browser_open");
  } finally {
    await web.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("step 2: --backend gateway sends turns to OMEGA_MODEL_BASE_URL with OMEGA_MODEL and the key", async () => {
  const root = await project();
  const endpoint = await startModelEndpoint(answer);
  const port = await freePort();
  const env = cleanEnv(root, {
    OMEGA_MODEL_BASE_URL: endpoint.baseUrl,
    OMEGA_MODEL: "my-model",
    OMEGA_MODEL_API_KEY: "local-endpoint-key"
  });
  const web = await startOmegaWeb(["--backend", "gateway", "--port", String(port), "--workspace", "scratch"], env, root);
  try {
    assert.equal(web.port, port);
    const turn = await chat(web, { message: "Can I return a gift?", sessionId: "demo" });
    assert.equal((JSON.parse(turn.text) as { reply: string }).reply, 'Noted: "Can I return a gift?".');
    assert.equal(endpoint.requests.length, 1);
    assert.equal(endpoint.requests[0]?.model, "my-model");
    assert.equal(endpoint.requests[0]?.authorization, "Bearer local-endpoint-key");
  } finally {
    await web.stop();
    await endpoint.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("step 3: /api/chat keeps one history per sessionId, and refuses an empty message", async () => {
  const root = await project();
  const endpoint = await startModelEndpoint(answer);
  const env = cleanEnv(root, { OMEGA_MODEL_BASE_URL: endpoint.baseUrl, OMEGA_MODEL: "my-model" });
  const web = await startOmegaWeb(["--backend", "gateway", "--workspace", "scratch"], env, root);
  try {
    const first = JSON.parse((await chat(web, { message: "Can I return a gift?", sessionId: "demo" })).text) as Record<string, unknown>;
    assert.equal(first.reply, 'Noted: "Can I return a gift?".');
    assert.match(String(first.runId), /^run_/);
    await chat(web, { message: "Hello", sessionId: "other" });
    const third = JSON.parse((await chat(web, { message: "And the receipt?", sessionId: "demo" })).text) as { reply: string };
    assert.equal(third.reply, 'You have asked 2 questions. The first was "Can I return a gift?".', "session demo carries its own history only");

    const empty = await chat(web, { message: "  ", sessionId: "demo" });
    assert.deepEqual([empty.status, empty.text], [400, JSON.stringify({ error: "empty message" })]);
    const traces = JSON.parse((await call(web, { path: "/api/traces" })).text) as { traces: { input: string }[] };
    assert.deepEqual(traces.traces.map((trace) => trace.input), ["And the receipt?", "Hello", "Can I return a gift?"], "newest first");
    assert.equal(endpoint.requests.length, 3, "the empty message never reached the model");
  } finally {
    await web.stop();
    await endpoint.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the streamed route sends delta frames, then a done frame with the whole reply", async () => {
  const root = await project();
  const endpoint = await startModelEndpoint(answer);
  const env = cleanEnv(root, { OMEGA_MODEL_BASE_URL: endpoint.baseUrl, OMEGA_MODEL: "my-model" });
  const web = await startOmegaWeb(["--backend", "gateway", "--workspace", "scratch"], env, root);
  try {
    const stream = await call(web, {
      method: "POST",
      path: "/api/chat/stream",
      headers: { "content-type": "application/json" },
      body: { message: "Can I return a gift?", sessionId: "demo" }
    });
    assert.equal(stream.contentType, "text/event-stream");
    const frames = stream.text
      .split("\n\n")
      .filter((block) => block.startsWith("data: "))
      .map((block) => JSON.parse(block.slice("data: ".length)) as Record<string, unknown>);
    const deltas = frames.filter((frame) => "delta" in frame).map((frame) => frame.delta).join("");
    assert.equal(deltas, 'Noted: "Can I return a gift?".');
    const done = frames.at(-1);
    assert.equal(done?.done, true);
    assert.equal(done?.reply, 'Noted: "Can I return a gift?".');
    assert.match(String(done?.runId), /^run_/);
  } finally {
    await web.stop();
    await endpoint.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("security: another website and a DNS-rebinding Host get 403 before any model call", async () => {
  const root = await project();
  const endpoint = await startModelEndpoint(answer);
  const env = cleanEnv(root, { OMEGA_MODEL_BASE_URL: endpoint.baseUrl, OMEGA_MODEL: "my-model" });
  const web = await startOmegaWeb(["--backend", "gateway", "--workspace", "scratch"], env, root);
  try {
    const crossSite = await call(web, {
      method: "POST",
      path: "/api/chat",
      headers: { "content-type": "text/plain", origin: "https://other.example" },
      body: { message: "hi" }
    });
    assert.equal(crossSite.status, 403);
    const rebinding = await call(web, { path: "/", headers: { host: `other.example:${web.port}` } });
    assert.equal(rebinding.status, 403);
    assert.match(rebinding.text, /is not this local server/);
    const samePage = await call(web, { path: "/api/traces", headers: { origin: web.url } });
    assert.equal(samePage.status, 200, "the server's own page may call it");
    assert.equal(endpoint.requests.length, 0);
  } finally {
    await web.stop();
    await endpoint.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("step 4: Ctrl-C (SIGINT) and SIGTERM both close the server and exit 0", async () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const root = await project();
    const web = await startOmegaWeb(["--workspace", "scratch"], cleanEnv(root), root);
    const code = await web.stop(signal);
    // On failure, say what ended the process: a null code means a signal it did not handle.
    assert.equal(code, 0, `${signal}: exit code ${code}, killed by ${web.child.signalCode ?? "no signal"}\n${web.output()}`);
    await rm(root, { recursive: true, force: true });
  }
});

test("refusals: no endpoint for gateway, a bad port, vertex with no key file, all exit 1 before binding", async () => {
  const root = await project();
  try {
    const noEndpoint = await runOmega(["web", "--backend", "gateway", "--workspace", "scratch"], cleanEnv(root), root);
    assert.equal(noEndpoint.code, 1);
    assert.match(noEndpoint.output, /The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL/);
    assert.doesNotMatch(noEndpoint.output, /running at/);

    const badPort = await runOmega(["web", "--port", "abc"], cleanEnv(root), root);
    assert.equal(badPort.code, 1);
    assert.match(badPort.output, /--port must be a number from 0 to 65535\./);

    const vertex = await runOmega(["web", "--backend", "vertex"], cleanEnv(root), root);
    assert.equal(vertex.code, 1);
    assert.match(vertex.output, /No Vertex service-account credential found/);
    assert.doesNotMatch(vertex.output, /running at/);

    const unknown = await runOmega(["web", "--backend", "nosuch"], cleanEnv(root), root);
    assert.equal(unknown.code, 2);
    assert.match(unknown.output, /Unsupported omega web backend: the --backend name given \(not shown\), so nothing was run\./);

    const exposed = await runOmega(["web", "--host", "0.0.0.0"], cleanEnv(root), root);
    assert.equal(exposed.code, 1);
    assert.match(exposed.output, /is not a loopback address[\s\S]*--allow-remote/);
    assert.doesNotMatch(exposed.output, /running at/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("check: main() prints the page's output lines", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.equal(lines.at(-1), "SIGTERM -> exit code 0");
});

test("POST /api/eval runs each case through the agent and scores a substring; bad input is refused", async () => {
  const root = await project();
  const web = await startOmegaWeb(["--workspace", "scratch"], cleanEnv(root), root);
  const evaluate = (body: unknown) =>
    call(web, { method: "POST", path: "/api/eval", headers: { "content-type": "application/json" }, body });
  try {
    const ok = await evaluate({ cases: [{ input: "hello world", expectContains: "HELLO" }, { input: "xyz", expectContains: "absent" }, { input: "just run it" }] });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.text), {
      eval: {
        results: [
          { input: "hello world", expectContains: "HELLO", output: "Echo: hello world", passed: true },
          { input: "xyz", expectContains: "absent", output: "Echo: xyz", passed: false },
          { input: "just run it", expectContains: "", output: "Echo: just run it", passed: true }
        ],
        passed: 2,
        total: 3
      }
    });
    const skipped = await evaluate({ cases: [{ expectContains: "x" }, 7, null] });
    assert.deepEqual([skipped.status, skipped.text], [200, '{"eval":{"results":[],"passed":0,"total":0}}']);
    const bad = await evaluate("{not json");
    assert.deepEqual([bad.status, bad.text], [400, '{"error":"invalid JSON body"}']);
    const get = await call(web, { path: "/api/eval" });
    assert.deepEqual([get.status, get.text], [404, '{"error":"not found"}']);
    const anonymous = await call(web, { method: "POST", path: "/api/eval", headers: { "x-omega-web-session": "" }, body: { cases: [] } });
    assert.deepEqual([anonymous.status, anonymous.text], [401, '{"error":"unauthorized","reason":"open the address omega web printed when it started"}']);
  } finally {
    await web.stop();
    await rm(root, { recursive: true, force: true });
  }
});
