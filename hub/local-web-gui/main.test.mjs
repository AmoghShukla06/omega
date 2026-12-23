// The keyless test omega hub check runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { scriptedModel } from "@omega/core/testing";
import { tempDir } from "./lib.mjs";
import { OMEGA_BIN, browserCachePath, call, chat, createModel, runWebGuiTour, startModelEndpoint, startOmegaWeb, webEnv } from "./main.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_MODEL=1.
delete process.env.OMEGA_LIVE_MODEL;

test("the isolated HOME keeps only the original browser cache, not ambient credentials", () => {
  assert.equal(browserCachePath({ PLAYWRIGHT_BROWSERS_PATH: "/installed/browsers" }, "linux", "/fixture-home"), "/installed/browsers");
  assert.equal(browserCachePath({ PLAYWRIGHT_BROWSERS_PATH: "0" }, "linux", "/fixture-home"), "0");
  assert.equal(browserCachePath({ PLAYWRIGHT_BROWSERS_PATH: "relative", INIT_CWD: "/source" }, "linux", "/fixture-home"), "/source/relative");
  assert.equal(browserCachePath({ XDG_CACHE_HOME: "/cache" }, "linux", "/fixture-home"), "/cache/ms-playwright");
  assert.equal(browserCachePath({}, "linux", "/fixture-home"), "/fixture-home/.cache/ms-playwright");
  assert.equal(browserCachePath({}, "darwin", "/fixture-home"), "/fixture-home/Library/Caches/ms-playwright");
  const env = webEnv();
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, browserCachePath());
  assert.notEqual(env.HOME, process.env.HOME);
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "OMEGA_NO_UPDATE_CHECK", "OMEGA_OFFLINE", "PATH", "PLAYWRIGHT_BROWSERS_PATH"]);
});

let r;
let model;
before(async () => {
  model = createModel();
  r = await runWebGuiTour({ model });
});

test("a JSON turn and a streamed turn in one session each make one model call, and the second sees the first", () => {
  assert.deepEqual(r.page, { status: 200, contentType: "text/html; charset=utf-8", hasChatForm: true });

  assert.equal(r.turn1.reply, 'Noted: "Hi! What can you help me with?". Ask me anything about this workspace.');
  assert.match(r.turn1.runId, /^run_/);
  assert.deepEqual(r.turn1.usage, { inputTokens: 1200, outputTokens: 14, totalTokens: 1214 });

  assert.equal(r.turn2.status, 200);
  assert.equal(r.turn2.contentType, "text/event-stream");
  const deltas = r.turn2.frames.filter((frame) => frame.delta !== undefined).map((frame) => frame.delta).join("");
  const done = r.turn2.frames.at(-1);
  assert.equal(done.done, true);
  assert.equal(done.reply, 'This session has 2 messages from you. The first was "Hi! What can you help me with?".');
  assert.equal(deltas, done.reply);

  // What omega web sent the endpoint: two streaming Chat Completions requests, the built-in agent's
  // instructions first, and on turn 2 the carried history.
  assert.equal(r.modelRequests.length, 2);
  assert.equal(model.calls, 2);
  for (const body of r.modelRequests) {
    assert.equal(body.stream, true);
    assert.equal(body.model, "scripted-web-model");
    assert.equal(body.messages[0].role, "system");
    assert.match(body.messages[0].content, /^You are Omega, a helpful general-purpose assistant\./);
  }
  const conversation = r.modelRequests[1].messages.filter((message) => message.role === "user" || message.role === "assistant");
  assert.deepEqual(conversation.map((message) => [message.role, message.content]), [
    ["user", "Hi! What can you help me with?"],
    ["assistant", r.turn1.reply],
    ["user", "What was my first message?"]
  ]);
});

test("the model is offered exactly the tools /api/tools lists, and the posture names the sandbox limits", () => {
  const offered = r.modelRequests[0].tools;
  const offeredNames = offered.map((tool) => tool.function.name).sort();
  assert.deepEqual(offeredNames, r.tools.map((tool) => tool.name).sort());
  // The README's "Tools act on the workspace" list: the model can also delete and move files and run a terminal.
  for (const name of ["file_read", "file_write", "edit_file", "file_move", "file_delete", "shell", "terminal_exec", "grep", "find_files", "web_fetch", "web_search"]) {
    assert.ok(offeredNames.includes(name), `${name} is not offered`);
  }
  // The browser tools are offered only where a Playwright browser is installed (PLAYWRIGHT_BROWSERS_PATH or the usual cache).
  const browserInstalled = (() => { try { return readdirSync(browserCachePath()).some((entry) => entry.startsWith("chromium")); } catch { return false; } })();
  assert.equal(offeredNames.some((name) => name.startsWith("browser_")), browserInstalled, browserInstalled ? "a Playwright browser is installed, but no browser tools are offered" : "no Playwright browser is installed, yet browser tools are offered");
  assert.deepEqual(r.posture.sandbox.deniedCommands, ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"]);
  assert.deepEqual(r.posture.sandbox.forbiddenPaths, [".git", ".env", ".ssh", "secrets", ".omega"]);
  assert.equal(r.posture.approval.policy, "fail-closed");
  assert.equal(r.posture.model, "gateway");
});

test("/api/traces lists both runs, newest first, with the tokens the model reported", () => {
  assert.deepEqual(r.traces.map((trace) => [trace.input, trace.sessionId, trace.totalTokens]), [
    ["What was my first message?", "demo", 1278],
    ["Hi! What can you help me with?", "demo", 1214]
  ]);
  assert.equal(r.traces[1].runId, r.turn1.runId);
});

test("another site's POST and a DNS-rebinding page get 403 before any turn runs (F-007)", () => {
  assert.equal(r.crossSite.status, 403);
  assert.equal(r.crossSite.json.error, "forbidden");
  assert.match(r.crossSite.json.reason, /cross-origin request from "https:\/\/evil\.example" refused/);
  assert.equal(r.rebindTraces.status, 403);
  assert.match(r.rebindTraces.json.reason, /^Host "evil\.example:\d+" is not this local server/);
  assert.equal(r.rebindPage.status, 403);
  assert.equal(r.localhostHost.status, 200);
  assert.equal(r.modelCallsDuringRefusals, 0);
  assert.equal(r.tracesAfterRefusals, 2);
  assert.deepEqual([r.notFound.status, r.notFound.json], [404, { error: "not found" }]);
});

test("the API refuses a caller with no session (401), a wrong token is 401, and the printed token signs in once (a second use is 403), via a cookie-free fragment session", () => {
  assert.equal(r.noSession.status, 401);
  assert.equal(r.noSession.json.error, "unauthorized");
  assert.equal(r.wrongToken.status, 401);
  assert.deepEqual([r.signIn.status, r.signIn.location, r.signIn.setCookie, r.signIn.hasSessionToken], [303, "/#s=<redacted>", undefined, true]);
  assert.equal(r.reusedToken.status, 403, "an already used one-time address gets the fixed 403, not 401");
  assert.equal(r.reusedToken.json.error, "forbidden");
  for (const reply of [r.noSession, r.wrongToken, r.reusedToken]) assert.doesNotMatch(reply.text, /token=|omega_web_session/);
});

test("SIGINT stops it with exit 0", () => {
  assert.deepEqual(r.exit, { code: 0, signal: null });
});

test("with no --backend it serves the offline echo model, and writes nothing to HOME or the workspace", async () => {
  const env = webEnv();
  const web = await startOmegaWeb({ env });
  try {
    const reply = await chat(web, "hello there");
    assert.equal(reply.status, 200);
    assert.equal(reply.json.reply, "Echo: hello there");
    assert.equal((await call(web, { path: "/api/posture" })).json.posture.model, "echo");
  } finally {
    assert.equal((await web.stop()).code, 0);
  }
  assert.deepEqual(readdirSync(web.workspace), []);
  assert.deepEqual(readdirSync(env.HOME), []);
});

test("a task whose tools only read gets one model call", async () => {
  const readerModel = scriptedModel({
    id: "scripted-reader-demo",
    turns: [{ content: "The README says: build with pnpm, then run the cookbook." }]
  });
  const readerEndpoint = await startModelEndpoint(readerModel, 1);
  const reader = await startOmegaWeb({
    args: ["--backend", "gateway"],
    env: webEnv({ OMEGA_MODEL_BASE_URL: readerEndpoint.baseUrl, OMEGA_MODEL: readerModel.id })
  });
  try {
    const reply = await chat(reader, "Summarize the README");
    assert.equal(reply.status, 200);
    assert.equal(reply.json.reply, "The README says: build with pnpm, then run the cookbook.");
    assert.equal(readerEndpoint.requests.length, 1, "an answer that changed nothing has no effect for a verifier to check");
  } finally {
    await reader.stop();
    await readerEndpoint.close();
  }
});

async function startWriter(workspace, env) {
  const notes = "Build with pnpm.\n";
  const writerModel = scriptedModel({
    id: "scripted-skeptic-demo",
    turns: [
      { toolCalls: [{ id: "call_1", name: "file_write", arguments: { path: "NOTES.md", content: notes } }] },
      ({ messages }) => {
        const result = messages.find((message) => message.role === "tool" && message.toolCallId === "call_1");
        const receipt = JSON.parse(result?.content ?? "{}");
        return receipt.path === "NOTES.md" && receipt.bytes === Buffer.byteLength(notes)
          ? "Wrote the build steps to NOTES.md." : `Write not confirmed: ${result?.content ?? "no tool result"}`;
      },
      { content: "VERDICT: CORRECT" }
    ]
  });
  const writerEndpoint = await startModelEndpoint(writerModel, 3);
  const writer = await startOmegaWeb({
    workspace, args: ["--backend", "gateway"],
    env: { ...env, OMEGA_MODEL_BASE_URL: writerEndpoint.baseUrl, OMEGA_MODEL: writerModel.id }
  });
  return { writer, writerEndpoint };
}

test("a task that writes gets the adversarial verifier", async (t) => {
  const workspace = tempDir("omega-web-writer-ws-");
  const env = webEnv({ OMEGA_HOME: tempDir("omega-web-writer-state-") });
  const skipReason = await seedWriterTrust(workspace, env, process.env.OMEGA_BIN);
  if (skipReason) return t.skip(skipReason);

  const { writer, writerEndpoint } = await startWriter(workspace, env);
  try {
    const reply = await chat(writer, "Write the build steps to NOTES.md");
    assert.equal(reply.status, 200);
    assert.equal(reply.json.reply, "Wrote the build steps to NOTES.md.");
    assert.equal(readFileSync(join(writer.workspace, "NOTES.md"), "utf8"), "Build with pnpm.\n");
    assert.equal(writerEndpoint.requests.length, 3);
    const verifier = writerEndpoint.requests[2].body;
    assert.equal(verifier.tools, undefined);
    assert.match(verifier.messages[0].content, /independent skeptic verifier/);
    assert.match(verifier.messages[1].content, /Write the build steps to NOTES\.md/);
  } finally {
    await writer.stop();
    await writerEndpoint.close();
  }
});

test("an undecided workspace refuses the write and the reply does not claim success", async () => {
  const workspace = tempDir("omega-web-writer-ws-");
  const env = webEnv({ OMEGA_HOME: tempDir("omega-web-writer-state-") });
  const { writer, writerEndpoint } = await startWriter(workspace, env);
  try {
    const reply = await chat(writer, "Write the build steps to NOTES.md");
    assert.equal(reply.status, 200);
    const result = writerEndpoint.requests[1].body.messages.find((message) => message.role === "tool" && message.tool_call_id === "call_1");
    const refusal = JSON.parse(result.content);
    assert.equal(refusal.approval, "rejected");
    assert.match(refusal.reason, /REDUCED \(directory trust\)/);
    assert.equal(reply.json.reply, `Write not confirmed: ${result.content}`);
    assert.equal(existsSync(join(workspace, "NOTES.md")), false);
  } finally {
    await writer.stop();
    await writerEndpoint.close();
  }
});

test("--backend vertex without a service-account key exits 1 before it binds; an unknown backend is refused with exit 2", () => {
  const run = spawnSync(process.execPath, [OMEGA_BIN, "web", "--backend", "vertex", "--port", "0"], { env: webEnv(), encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 1);
  // A refusal goes to standard error and standard output stays empty.
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /No Vertex service-account credential found\. Set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS/);
  assert.match(run.stderr, /omega web --backend vertex/);
  assert.doesNotMatch(run.stderr, /Unsupported omega web backend|running at/);
  const unknown = spawnSync(process.execPath, [OMEGA_BIN, "web", "--backend", "nosuch", "--port", "0"], { env: webEnv(), encoding: "utf8", timeout: 60_000 });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unsupported omega web backend: the --backend name given \(not shown\), so nothing was run\. None of the known names is close\. Known: echo, gateway, vertex, /);
});

const runWeb = (args, extraEnv = {}) =>
  spawnSync(process.execPath, [OMEGA_BIN, "web", ...args], { env: webEnv(extraEnv), encoding: "utf8", timeout: 60_000 });
/** Standard error without Node's own runtime warnings (node:sqlite prints an ExperimentalWarning). */
const ownStderr = (run) => run.stderr.replace(/^\(node:\d+\) \w*Warning: .*\n(\(Use `node --trace-warnings \.\.\.`.*\n)?/gm, "");

test("the gateway backend without OMEGA_MODEL_BASE_URL exits 1 before it binds, and --backend echo wins over OMEGA_CHAT_LIVE (W-014)", async () => {
  const missing =
    "\n  ⚠ The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, OMEGA_MODEL_API_KEY), or choose another backend with --backend.\n";
  const gateway = runWeb(["--backend", "gateway", "--port", "0"]);
  assert.deepEqual([gateway.status, gateway.stdout, ownStderr(gateway)], [1, "", missing]);
  // OMEGA_CHAT_LIVE with no --backend asks for the gateway, so it is refused the same way.
  const live = runWeb(["--port", "0"], { OMEGA_CHAT_LIVE: "1" });
  assert.deepEqual([live.status, live.stdout, ownStderr(live)], [1, "", missing]);

  // An explicit --backend always wins over OMEGA_CHAT_LIVE.
  const echo = await startOmegaWeb({ args: ["--backend", "echo"], env: webEnv({ OMEGA_CHAT_LIVE: "1" }) });
  try {
    assert.equal((await call(echo, { path: "/api/posture" })).json.posture.model, "echo");
  } finally {
    assert.equal((await echo.stop()).code, 0);
  }
});

test("a bad --port exits 1, a non-loopback --host needs --allow-remote and warns, and SIGTERM stops the server with exit 0 (W-046)", async () => {
  for (const port of ["abc", "70000", "-1"]) {
    const bad = runWeb(["--port", port]);
    assert.deepEqual([bad.status, bad.stdout, ownStderr(bad)], [1, "", "\n  --port must be a number from 0 to 65535.\n"], `--port ${port}`);
  }
  const refused = runWeb(["--host", "0.0.0.0", "--port", "0"]);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /--host 0\.0\.0\.0 is not a loopback address: .* pass --allow-remote/);
  assert.doesNotMatch(refused.stderr, /running at/);
  // 192.0.2.1 is a documentation address (RFC 5737): the warning prints, then the bind fails, so nothing is exposed.
  const exposed = runWeb(["--host", "192.0.2.1", "--allow-remote", "--port", "0"]);
  assert.match(ownStderr(exposed), /^warning: --allow-remote exposes the unauthenticated web GUI \(authenticates no one\) over plain HTTP, with no TLS here: put an authenticating, TLS-terminating proxy in front of it on any network you do not fully control\.\n/);
  assert.equal(ownStderr(exposed).split("\n").filter((line) => line.startsWith("warning:")).length, 1);
  assert.equal(exposed.status, 1);

  const server = await startOmegaWeb();
  const exited = new Promise((resolveExit) => server.child.once("exit", (code, signal) => resolveExit({ code, signal })));
  server.child.kill("SIGTERM");
  assert.deepEqual(await exited, { code: 0, signal: null });
});

test("web --help lists every flag and says when OMEGA_CHAT_LIVE applies (W-058)", () => {
  const help = runWeb(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^omega web \[--backend echo\|gateway\|vertex\|<vendor> \[--model <id>\]\] \[--spec <file>\] \[--tools all\|core\|none\|<names>\] \[--port <n>\] \[--host <h> \[--allow-remote\]\]\n {4}\[--tls-cert <file> --tls-key <file>\] \[--workspace <dir>\] \[--confine-shell auto\|required\|off\] \[--mind-dir <dir>\] \[--max-output-tokens <n>\]\n {4}\[--token-file <file>\]$/m);
  // Every help line fits 160 characters: the bin folds a longer usage line onto an indented continuation.
  assert.ok(help.stdout.split("\n").every((line) => line.length <= 160), "no help line is longer than 160 characters");
  assert.match(help.stdout, /^OMEGA_CHAT_LIVE selects the gateway backend only when --backend is not given\.$/m);
  assert.match(help.stdout, /OMEGA_MODEL_BASE_URL \(required; refused\n\s+with exit 1 when unset\)/);
  assert.match(help.stdout, /stops on Ctrl-C \(SIGINT\) or SIGTERM/);
});

test("node main.mjs prints the tour", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_MODEL;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./main.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^turn 1, POST \/api\/chat: "Noted: "Hi! What can you help me with\?"\. Ask me anything about this workspace\." \(1214 tokens\)$/m);
  assert.match(run.stdout, /^turn 2, POST \/api\/chat\/stream: 1 delta frame\(s\), then done: "This session has 2 messages from you\./m);
  assert.match(run.stdout, /^cross-site POST: 403 forbidden; DNS-rebinding GET \/api\/traces: 403, GET \/: 403; Host localhost: 200$/m);
  assert.match(run.stdout, /^model calls during the refused requests: 0; runs recorded: 2$/m);
  assert.match(run.stdout, /^stopped with SIGINT: exit 0$/m);
});

async function seedWriterTrust(workspace, env, binOverride) {
  if (binOverride === undefined) {
    // The checkout's hub check is itself a CLI ancestor, so a nested chat cannot grant trust.
    const { recordDirectoryTrustDecision } = await import(new URL("./chat/directory-trust.js", pathToFileURL(OMEGA_BIN)));
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "writer-fixture", env });
    return;
  }
  const run = spawnSync(process.execPath, [binOverride, "chat", "--no-tui", "--backend", "echo", "--trust-directory", "trusted"], {
    cwd: workspace, env: process.env.OMEGA_TOOL_CALL ? { ...env, OMEGA_TOOL_CALL: "1" } : env,
    input: "/exit\n", encoding: "utf8", timeout: 60_000
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  // Line-mode chat can report a trust refusal and still exit normally on /exit.
  if (/^omega chat: --trust-directory trusted: not recorded\..*, and this launch may run under an Omega tool call \(an Omega process started it \(/m.test(run.stderr)) {
    return "The selected CLI cannot seed a trusted writer under an Omega ancestor such as omega hub check.";
  }
  assert.doesNotMatch(run.stderr, /^omega chat: --trust-directory trusted(?:: not recorded| applies to this session, but it could not be saved)/m);
}

test("the writer fixture asks the selected CLI for trust and reports its failure", async () => {
  const workspace = tempDir("omega-web-trust-ws-");
  const env = webEnv({ OMEGA_HOME: tempDir("omega-web-trust-state-") });
  const bin = join(workspace, "standalone.mjs");
  writeFileSync(bin, [
    'import assert from "node:assert/strict";',
    'import { realpathSync } from "node:fs";',
    `assert.equal(realpathSync(process.cwd()), realpathSync(${JSON.stringify(workspace)}));`,
    `assert.equal(process.env.OMEGA_HOME, ${JSON.stringify(env.OMEGA_HOME)});`,
    'assert.deepEqual(process.argv.slice(-2), ["--trust-directory", "trusted"]);',
    'process.stderr.write("selected CLI refused fixture trust"); process.exitCode = 7;'
  ].join("\n"));
  await assert.rejects(seedWriterTrust(workspace, env, bin), /selected CLI refused fixture trust/);
});

test("the writer fixture skips only an Omega ancestor refusal when the selected CLI exits normally", async () => {
  const workspace = tempDir("omega-web-trust-ws-");
  const env = webEnv({ OMEGA_HOME: tempDir("omega-web-trust-state-") });
  const bin = join(workspace, "standalone.mjs");
  const refusal = `omega chat: --trust-directory trusted: not recorded. ${workspace} has no trust decision (it runs reduced)`;
  const ancestor = `${refusal}, and this launch may run under an Omega tool call (an Omega process started it (pid 123: omega)); a directory's trust is for you to change, not a model`;
  writeFileSync(bin, `console.error(${JSON.stringify(ancestor)});`);
  assert.match(await seedWriterTrust(workspace, env, bin), /under an Omega ancestor/);

  // Regression guards: only the exact ancestor refusal may skip; every other refusal must still fail.
  for (const message of [refusal, `${refusal}, and this launch may run under an Omega tool call`]) {
    writeFileSync(bin, `console.error(${JSON.stringify(message)});`);
    await assert.rejects(seedWriterTrust(workspace, env, bin), /not recorded/);
  }

  writeFileSync(bin, 'console.error("omega chat: --trust-directory trusted applies to this session, but it could not be saved");');
  await assert.rejects(seedWriterTrust(workspace, env, bin), /could not be saved/);
});

// appended so no cited line above moves
import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";
