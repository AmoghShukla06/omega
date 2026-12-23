// Keyless test for cookbook 72. Run: node --test examples/cookbook/72-local-web-gui/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { before, test } from "node:test";
import { scriptedModel } from "@omega/core/testing";
import { tempDir } from "../_shared/fixtures.mjs";
import { OMEGA_BIN, call, chat, createModel, runWebGuiTour, startModelEndpoint, startOmegaWeb, webEnv } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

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
  // The browser tools need a Chromium on the machine; without one /api/tools drops them and says so in `notes`.
  const browserMissing = r.toolNotes.some((note) => note.startsWith("browser: unavailable"));
  assert.equal(offeredNames.some((name) => name.startsWith("browser_")), !browserMissing, "browser tools are offered exactly when the machine has a browser");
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

test("a task whose tools only read gets one model call; a task that writes gets the adversarial verifier", async () => {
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

  const writerWorkspace = tempDir("omega-cookbook-72-ws-");
  const writerEnv = webEnv();
  // An undecided directory runs reduced in omega web (non-interactive writes are refused); trust the scratch workspace first.
  const trusted = spawnSync(process.execPath, [OMEGA_BIN, "chat", "--backend", "echo", "--json", "--trust-directory", "trusted"], {
    cwd: writerWorkspace,
    env: writerEnv,
    input: "",
    encoding: "utf8",
    timeout: 60_000
  });
  assert.equal(trusted.status, 0, trusted.stderr);
  const { writer, writerEndpoint } = await startWriter(writerWorkspace, writerEnv);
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
          ? "Wrote the build steps to NOTES.md."
          : `Write not confirmed: ${result?.content ?? "no tool result"}`;
      },
      { content: "VERDICT: CORRECT" }
    ]
  });
  const writerEndpoint = await startModelEndpoint(writerModel, 3);
  const writer = await startOmegaWeb({
    workspace,
    args: ["--backend", "gateway"],
    env: { ...env, OMEGA_MODEL_BASE_URL: writerEndpoint.baseUrl, OMEGA_MODEL: writerModel.id }
  });
  return { writer, writerEndpoint };
}

test("an undecided workspace refuses the write and the reply does not claim success", async () => {
  const workspace = tempDir("omega-cookbook-72-undecided-ws-");
  const env = webEnv();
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

  const server = await startOmegaWeb();
  const exited = new Promise((resolveExit) => server.child.once("exit", (code, signal) => resolveExit({ code, signal })));
  server.child.kill("SIGTERM");
  assert.deepEqual(await exited, { code: 0, signal: null });
});

// 192.0.2.1 is a documentation address (RFC 5737): the boot warning prints, then the bind fails, so nothing is exposed.
// A host that can bind it would run the server instead, so the test is skipped there, with its reason.
const BOUND = await new Promise((resolveProbe) => {
  const probe = createServer();
  probe.once("error", (error) => resolveProbe(error.code === "EADDRNOTAVAIL" ? "refused" : `cannot be probed (${error.code})`));
  probe.listen(0, "192.0.2.1", () => probe.close(() => resolveProbe("bindable")));
});
test("omega web --allow-remote on an address this host cannot bind prints the one boot warning, then exits 1 without listening", { skip: BOUND === "refused" ? false : BOUND === "bindable" ? "192.0.2.1 is bindable on this host (the test needs it to refuse the bind)" : `192.0.2.1 ${BOUND} on this host` }, () => {
  const exposed = runWeb(["--host", "192.0.2.1", "--allow-remote", "--port", "0"]);
  assert.match(ownStderr(exposed), /^warning: --allow-remote exposes the unauthenticated web GUI \(authenticates no one\) over plain HTTP, with no TLS here: put an authenticating, TLS-terminating proxy in front of it on any network you do not fully control\.\n/);
  assert.doesNotMatch(ownStderr(exposed).split("\n")[0], /192\.0\.2\.1/, "the warning names no address");
  assert.equal(ownStderr(exposed).split("\n").filter((line) => line.startsWith("warning:")).length, 1);
  assert.equal(exposed.status, 1);
  assert.doesNotMatch(exposed.stdout, /running at/);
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

test("node examples/cookbook/72-local-web-gui/index.mjs prints the tour", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^turn 1, POST \/api\/chat: "Noted: "Hi! What can you help me with\?"\. Ask me anything about this workspace\." \(1214 tokens\)$/m);
  assert.match(run.stdout, /^turn 2, POST \/api\/chat\/stream: 1 delta frame\(s\), then done: "This session has 2 messages from you\./m);
  assert.match(run.stdout, /^cross-site POST: 403 forbidden; DNS-rebinding GET \/api\/traces: 403, GET \/: 403; Host localhost: 200$/m);
  assert.match(run.stdout, /^model calls during the refused requests: 0; runs recorded: 2$/m);
  assert.match(run.stdout, /^stopped with SIGINT: exit 0$/m);

  // The browser_* tools depend on the machine, so they are counted apart and the notes line says why they are missing.
  const offered = /^model calls: 2, stream=true,true; tools offered: (\d+) \+ (\d+) browser_\*$/m.exec(run.stdout);
  assert.ok(offered, run.stdout);
  assert.match(run.stdout, new RegExp(`^/api/tools: ${offered[1]} \\+ ${offered[2]} browser_\\* tools; `, "m"));
  const notes = /^\/api\/tools notes: (.*)$/m.exec(run.stdout)?.[1];
  assert.ok(notes !== undefined, run.stdout);
  assert.equal(notes.split("; ").some((note) => note.startsWith("browser: unavailable")), offered[2] === "0", `notes "${notes}" with ${offered[2]} browser tools`);

  // the README's output block, through its own masking filter, is what this machine printed, with or without a browser.
  const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8").split("\n");
  const marker = readme.findIndex((line) => line.startsWith("<!-- output-of: node examples/cookbook/72-local-web-gui/index.mjs"));
  assert.notEqual(marker, -1, "README has the output-of block");
  const filter = /^<!-- output-of: node examples\/cookbook\/72-local-web-gui\/index\.mjs \| (.*) -->$/.exec(readme[marker])[1];
  const closing = readme.indexOf("```", marker + 2);
  const shown = readme.slice(marker + 2, closing);
  const masked = spawnSync("sh", ["-c", filter], { input: run.stdout, encoding: "utf8" });
  assert.equal(masked.status, 0, masked.stderr);
  assert.deepEqual(masked.stdout.replace(/\n$/, "").split("\n"), shown);
  const core = /tools offered: (\d+) \+ B browser_\*$/m.exec(shown.join("\n"))?.[1];
  assert.equal(core, offered[1]);
  assert.ok(readme.join("\n").includes(`The model is offered ${core} tools, plus the \`browser_*\` tools`), "the prose gives the block's count");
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
