import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { main, postEvent, postFromArgs, startSlackStandIn, waitFor } from "./serve-slack-loopback.ts";
import { slackLoopbackFetch } from "./serve-slack-loopback.transport.ts";

test("the serve preload rewrites the two Slack endpoints and rejects other non-loopback fetches", async () => {
  const requests: Request[] = [];
  const redirect = slackLoopbackFetch("http://127.0.0.1:1", async input => {
    assert.ok(input instanceof Request);
    requests.push(input);
    return new Response();
  });
  await redirect("https://slack.com/api/chat.postMessage");
  await redirect(new Request("https://files.slack.com/upload/report", { method: "POST", body: "report" }));
  await assert.rejects(redirect("https://example.invalid/api/chat.postMessage"), /blocked a non-loopback fetch/);
  await assert.rejects(redirect("https://files.slack.com/upload/other"), /blocked a non-loopback fetch/);
  assert.throws(() => slackLoopbackFetch("http://example.invalid", fetch), /127\.0\.0\.1/);
  assert.deepEqual(requests.map(req => [req.url, req.redirect]), [
    ["http://127.0.0.1:1/api/chat.postMessage", "error"],
    ["http://127.0.0.1:1/upload/report", "error"]
  ]);
  assert.equal(requests[1]?.method, "POST");
  assert.equal(await requests[1]?.text(), "report");
});

test("served Slack composes one in-thread reply, uploads a file, cancels a run, reports a failure, holds queued work across a stop and runs a Slack retry once", { timeout: 60_000 }, async t => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  const expected = [
    'POST /channels/slack/desk [<@ULOOPBOT> Is the report ready?] -> 200 {"ok":true}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001",' +
      '"text":"Planner: The report is ready. Reviewer: I verified the report."}',
    'Studio threads: 1',
    'POST /channels/slack/desk [<@ULOOPBOT> Send report.txt] -> 200 {"ok":true}',
    'Slack files.getUploadURLExternal {"filename":"report.txt","length":17}',
    'Slack upload 17 bytes',
    'Slack files.completeUploadExternal {"files":[{"id":"FLOOPREPORT","title":"report.txt"}],' +
      '"channel_id":"CLOOPBACK","thread_ts":"1700000000.001","initial_comment":"Here is report.txt."}',
    'POST /channels/slack/desk [<@ULOOPBOT> Hold this run] -> 200 {"ok":true}',
    'POST /deployment/stop -> 200 {"stopped":{"at":"<timestamp>","by":"token","cancelInFlight":true}}',
    'Studio held run: running -> cancelled',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001",' +
      '"text":"Stopped by operator key; the running reply was cancelled."}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001",' +
      '"text":"This request was stopped before it finished. Send your message again the same way to run it."}',
    'POST /channels/slack/desk [<@ULOOPBOT> New post while stopped] -> 200 {"ok":true}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001",' +
      '"text":"This agent is stopped by operator key. It will answer after it is resumed."}',
    'POST /deployment/resume -> 200 {"stopped":null}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Resumed by operator key."}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"The desk is open."}',
    'POST /channels/slack/desk [<@ULOOPBOT> Break the report] -> 200 {"ok":true}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"I could not finish this request because one of my ' +
      'tools failed. Send your message again the same way to retry.\\n\\nStudio shows the failed step and its error in run <run id>."}',
    'Studio run status: failed',
    'POST /channels/slack/desk [<@ULOOPBOT> Break the report] -> 200 {"ok":true}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Planner: The report is ready after the retry."}',
    'Studio retried run: succeeded',
    'POST /channels/slack/desk [<@ULOOPBOT> Send all the parts] -> 200 {"ok":true}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Not attached: f10\u200b.txt (text file). ' +
      'This app sends at most 10 files in one reply. Ask me for the rest in another message."}',
    'Slack uploads: 10 files (f0.txt to f9.txt), not f10.txt',
    'Studio run status: succeeded',
    'POST /channels/slack/desk [<@ULOOPBOT> Hold the first request] -> 200 {"ok":true}',
    'POST /channels/slack/desk [<@ULOOPBOT> Queue the second request] -> 200 {"ok":true}',
    'POST /channels/slack/desk [<@ULOOPBOT> Queue the second request] -> 200 {"ok":true} (duplicate delivery)',
    'POST /deployment/stop -> 200 {"stopped":{"at":"<timestamp>","by":"token","cancelInFlight":false}}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Stopped by operator key."}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Planner: The first held request finished."}',
    'POST /deployment/resume -> 200 {"stopped":null}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Resumed by operator key."}',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Planner: The queued request ran once after the resume."}',
    'Studio held run: ran after resume (channelHeldByStop recorded)',
    'Studio held run delivery: {"duplicatesDropped":1}',
    'POST /channels/slack/desk [<@ULOOPBOT> Redeliver this request] -> 200 {"ok":true} (Slack retry 1)',
    'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Planner: The redelivered request ran once."}',
    'Studio retried delivery: {"slackRetry":1}'
  ];
  assert.deepEqual(log.mock.calls.map(call => call.arguments), expected.map(line => [line]));
  // Every Slack call in order: the printed summary line stands for the ten uploads of f0.txt to f9.txt (three calls each).
  const parts = Array.from({ length: 10 }, (_, i) => `f${i}.txt`);
  const fileCalls = parts.flatMap(name => [
    `Slack files.getUploadURLExternal {"filename":"${name}","length":7}`,
    "Slack upload 7 bytes",
    `Slack files.completeUploadExternal {"files":[{"id":"FLOOPREPORT","title":"${name}"}],"channel_id":"CLOOPBACK","thread_ts":"1700000000.001"}`
  ]);
  assert.deepEqual(result.calls, expected.filter(line => line.startsWith("Slack "))
    .flatMap(line => line.startsWith("Slack uploads: ") ? fileCalls : [line]));
  const bytes = Buffer.from("team room report\n");
  assert.deepEqual(result.uploads, [bytes, ...parts.map((_, i) => Buffer.from(`part ${i}\n`))]);
  assert.deepEqual(result.fileOutput, [
    { type: "text", text: "Here is report.txt." },
    { type: "file", filename: "report.txt", mimeType: "text/plain", data: bytes.toString("base64") }
  ]);
});

async function runChild(command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], timeout: 20_000
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.once("close", code => { resolve({ code, stdout, stderr }); });
  });
}

test("post mode reuses postEvent to sign Slack loopback events, supports --n and --retry, and rejects bad inputs without printing the secret", async () => {
  const secret = `loopback-signing-${randomBytes(12).toString("hex")}`;
  const captured: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; raw: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    captured.push({ method: req.method, url: req.url, headers: req.headers, raw: Buffer.concat(chunks).toString("utf8") });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const first = await postFromArgs(["--serve", origin, "--text", "Is the report ready?"], { SLACK_SIGNING_SECRET: secret });
    assert.equal(first.status, 200);
    assert.equal(first.line, 'POST /channels/slack/desk [<@ULOOPBOT> Is the report ready?] -> 200 {"ok":true}');
    const firstReq = captured[0];
    assert.ok(firstReq);
    assert.equal(firstReq.method, "POST");
    assert.equal(firstReq.url, "/channels/slack/desk");
    const firstTs = firstReq.headers["x-slack-request-timestamp"];
    assert.ok(typeof firstTs === "string" && /^\d+$/.test(firstTs));
    const expectedSig = `v0=${createHmac("sha256", secret).update(`v0:${firstTs}:${firstReq.raw}`).digest("hex")}`;
    assert.equal(firstReq.headers["x-slack-signature"], expectedSig);
    const firstBody = JSON.parse(firstReq.raw) as {
      team_id: string; api_app_id: string; event_id: string;
      event: { channel: string; user: string; text: string; ts: string; thread_ts?: string };
    };
    assert.equal(firstBody.team_id, "TLOOPBACK");
    assert.equal(firstBody.api_app_id, "ALOOPBACK");
    assert.equal(firstBody.event_id, "EvLoopback1");
    assert.equal(firstBody.event.channel, "CLOOPBACK");
    assert.equal(firstBody.event.user, "ULOOPADA");
    assert.equal(firstBody.event.text, "<@ULOOPBOT> Is the report ready?");
    assert.equal(firstBody.event.ts, "1700000000.001");
    assert.equal(firstBody.event.thread_ts, undefined);

    const direct = await postEvent({ base: origin, signingSecret: secret, n: 2, text: "Send report.txt" });
    assert.equal(direct.status, 200);
    assert.equal(direct.line, 'POST /channels/slack/desk [<@ULOOPBOT> Send report.txt] -> 200 {"ok":true}');
    const secondReq = captured[1];
    assert.ok(secondReq);
    const secondBody = JSON.parse(secondReq.raw) as { event_id: string; event: { ts: string; thread_ts?: string } };
    assert.equal(secondBody.event_id, "EvLoopback2");
    assert.equal(secondBody.event.ts, "1700000000.002");
    assert.equal(secondBody.event.thread_ts, "1700000000.001");

    const retry = await postFromArgs(
      ["--serve", `${origin}/`, "--n", "11", "--retry", "1", "--text", "Redeliver this request"],
      { SLACK_SIGNING_SECRET: secret }
    );
    assert.equal(retry.status, 200);
    assert.equal(retry.line, 'POST /channels/slack/desk [<@ULOOPBOT> Redeliver this request] -> 200 {"ok":true} (Slack retry 1)');
    const retryReq = captured[2];
    assert.ok(retryReq);
    assert.equal(retryReq.headers["x-slack-retry-num"], "1");
    assert.equal(retryReq.headers["x-slack-retry-reason"], "http_timeout");
    const retryBody = JSON.parse(retryReq.raw) as { event_id: string; event: { ts: string; thread_ts?: string } };
    assert.equal(retryBody.event_id, "EvLoopback11");
    assert.equal(retryBody.event.ts, "1700000000.0011");
    assert.equal(retryBody.event.thread_ts, "1700000000.001");

    const checks: [string[], NodeJS.ProcessEnv, RegExp][] = [
      [["--serve", origin, "--text", "hi"], {}, /SLACK_SIGNING_SECRET/],
      [["--text", "hi"], { SLACK_SIGNING_SECRET: secret }, /--serve/],
      [["--serve", origin], { SLACK_SIGNING_SECRET: secret }, /--text/],
      [["--serve", "https://example.invalid", "--text", "hi"], { SLACK_SIGNING_SECRET: secret }, /loopback/],
      [["--serve", origin, "--n", "0", "--text", "hi"], { SLACK_SIGNING_SECRET: secret }, /--n/],
      [["--serve", origin, "--retry", "0", "--text", "hi"], { SLACK_SIGNING_SECRET: secret }, /--retry/],
      [["--serve", origin, "--unknown", "--text", "hi"], { SLACK_SIGNING_SECRET: secret }, /Unknown/]
    ];
    for (const [argv, env, pattern] of checks) {
      await assert.rejects(
        postFromArgs(argv, env),
        error => error instanceof Error && pattern.test(error.message) && !error.message.includes(secret)
      );
    }
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
});

test("live serve flags, post mode CLI and the held-request release command work end to end", { timeout: 60_000 }, async () => {
  const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));
  const root = here("../../../../");
  const scratch = here("../../../../.omega/");
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "serve-slack-loopback-live-"));
  const storePath = join(dir, "serve.sqlite");
  const tokenFile = join(dir, "token");
  const modelStarted = join(dir, "model-started");
  const heldStarted = join(dir, "held-started");
  const heldRelease = join(dir, "held-release");
  const botToken = `xoxb-fixture-${randomBytes(24).toString("hex")}`;
  const signingSecret = randomBytes(24).toString("hex");
  const storeKey = randomBytes(32).toString("base64");
  const slack = await startSlackStandIn(botToken);
  try {
    const preload = new URL("./serve-slack-loopback.transport.ts", import.meta.url);
    const cli = here("../../../../packages/cli/dist/index.js");
    const child = spawn(process.execPath, [
      cli, "serve", "--studio",
      "--project", "examples/docs/integrations/channels/serve-slack-loopback.project/",
      "--host", "127.0.0.1", "--port", "0",
      "--store", storePath,
      "--token-file", tokenFile, "--create-token-file",
      "--grace-ms", "0",
      "--channels-config", "examples/docs/integrations/channels/serve-slack-loopback.channels.json"
    ], {
      cwd: root,
      env: {
        HOME: dir, PATH: process.env.PATH ?? "", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1",
        NODE_OPTIONS: `--import=${preload.href}`, OMEGA_DOCS_SLACK_LOOPBACK_ORIGIN: slack.origin,
        OMEGA_STORE_KEY: storeKey, SLACK_BOT_TOKEN: botToken, SLACK_SIGNING_SECRET: signingSecret,
        SERVE_SLACK_LOOPBACK_MODEL_STARTED: modelStarted,
        SERVE_SLACK_LOOPBACK_HELD_STARTED: heldStarted,
        SERVE_SLACK_LOOPBACK_HELD_RELEASE: heldRelease
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "", closed = false;
    let token: string | undefined;
    const done = new Promise<number | null>(resolve => {
      child.on("error", error => { stderr += error.message; });
      child.once("close", code => { closed = true; resolve(code); });
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const diagnostics = () => [token, botToken, signingSecret, storeKey]
      .filter((secret): secret is string => secret !== undefined && secret !== "")
      .reduce((text, secret) => text.replaceAll(secret, "<redacted>"), `${stdout}\n${stderr}`);
    try {
      const base = await waitFor("omega serve to print its loopback URL and sign-in command", () => {
        if (closed) throw new Error("omega serve exited before startup");
        const url = /URL {5}(http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)?.[1];
        if (url === undefined || !stdout.includes("Sign in echo ")) return undefined;
        return url;
      });
      await waitFor("worker NODE_OPTIONS omitted flags line", () =>
        stderr.includes("omega serve: worker NODE_OPTIONS omitted flags: --import") ? true : undefined);
      token = (await readFile(tokenFile, "utf8")).trim();
      assert.ok(token.length >= 16, "expected --create-token-file to write a bearer token");
      const operator = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const api = async <T>(path: string, body?: unknown): Promise<T> => {
        const res = await fetch(`${base}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: operator,
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        assert.equal(res.status, 200, `${body === undefined ? "GET" : "POST"} ${path}`);
        return await res.json() as T;
      };

      const postCli = (args: readonly string[], secret = signingSecret) => runChild(process.execPath, [
        "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
        "examples/docs/integrations/channels/serve-slack-loopback.ts", "post", ...args
      ], {
        cwd: root,
        env: { HOME: dir, PATH: process.env.PATH ?? "", NO_COLOR: "1", NODE_NO_WARNINGS: "1", SLACK_SIGNING_SECRET: secret }
      });

      const first = await postCli(["--serve", base, "--text", "Is the report ready?"]);
      assert.equal(first.code, 0, first.stderr || first.stdout);
      assert.equal(first.stdout, 'POST /channels/slack/desk [<@ULOOPBOT> Is the report ready?] -> 200 {"ok":true}\n');
      assert.ok(!first.stdout.includes(signingSecret) && !first.stderr.includes(signingSecret), "signing secret is not printed");

      await waitFor("first Slack reply", () => { slack.check(); return slack.calls.length >= 1 ? true : undefined; });
      assert.equal(
        slack.calls[0],
        'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Planner: The report is ready. Reviewer: I verified the report."}'
      );
      const runs = await waitFor("first Studio run", async () => {
        const list = (await api<{ runs: { id: string; status: string }[] }>("/studio/v1/runs")).runs;
        return list.length === 1 && list[0]?.status === "succeeded" ? list : undefined;
      });
      assert.equal(runs.length, 1);
      const threads = (await api<{ threads: { id: string }[] }>("/studio/v1/threads")).threads;
      assert.equal(threads.length, 1);

      const wrongSecret = `wrong-secret-${randomBytes(12).toString("hex")}`;
      const bad = await postCli(["--serve", base, "--n", "99", "--text", "Forged"], wrongSecret);
      assert.equal(bad.code, 1);
      assert.match(bad.stdout, /^POST \/channels\/slack\/desk \[<@ULOOPBOT> Forged\] -> 401 /);
      assert.ok(!bad.stdout.includes(wrongSecret) && !bad.stderr.includes(wrongSecret), "wrong secret is not printed");

      const postEnv = { SLACK_SIGNING_SECRET: signingSecret };
      const step = async (args: readonly string[], expectedStatus = 200) => {
        const res = await postFromArgs(["--serve", base, ...args], postEnv);
        assert.equal(res.status, expectedStatus, res.line);
        return res;
      };
      await step(["--n", "2", "--text", "Send report.txt"]);
      await waitFor("file upload calls", () => { slack.check(); return slack.calls.length >= 4 ? true : undefined; });

      await step(["--n", "3", "--text", "Hold this run"]);
      await waitFor("call 3 model-started marker", () => access(modelStarted).then(() => true, () => undefined));
      await api("/deployment/stop", { cancelInFlight: true });
      await waitFor("cancelled Slack replies", () => { slack.check(); return slack.calls.length >= 6 ? true : undefined; });
      await step(["--n", "4", "--text", "New post while stopped"], 200);
      await waitFor("held-while-stopped Slack reply", () => { slack.check(); return slack.calls.length >= 7 ? true : undefined; });
      await api("/deployment/resume", {});
      await waitFor("resumed + held call 4 replies", () => { slack.check(); return slack.calls.length >= 9 ? true : undefined; });

      await step(["--n", "6", "--text", "Break the report"]);
      await waitFor("call 5 failure reply", () => { slack.check(); return slack.calls.length >= 10 ? true : undefined; });
      await step(["--n", "7", "--text", "Break the report"]);
      await waitFor("call 6 retry reply", () => { slack.check(); return slack.calls.length >= 11 ? true : undefined; });
      await step(["--n", "8", "--text", "Send all the parts"]);
      await waitFor("call 7 uploads", () => { slack.check(); return slack.calls.length >= 42 ? true : undefined; });

      await step(["--n", "9", "--text", "Hold the first request"]);
      await waitFor("call 8 held-started marker", () => access(heldStarted).then(() => true, () => undefined));
      await step(["--n", "10", "--text", "Queue the second request"]);
      await step(["--n", "10", "--text", "Queue the second request"]);
      await api("/deployment/stop", { cancelInFlight: false });
      await waitFor("stopped notice", () => { slack.check(); return slack.calls.length >= 43 ? true : undefined; });

      const released = await runChild("sh", [
        "-c", 'printf \'release\\n\' > "${SERVE_SLACK_LOOPBACK_HELD_RELEASE:-.omega/serve-slack-loopback/held-release}"'
      ], {
        cwd: root,
        env: { PATH: process.env.PATH ?? "", SERVE_SLACK_LOOPBACK_HELD_RELEASE: heldRelease }
      });
      assert.equal(released.code, 0, released.stderr);
      await waitFor("call 8 released reply", () => { slack.check(); return slack.calls.length >= 44 ? true : undefined; });
      assert.equal(
        slack.calls[43],
        'Slack chat.postMessage {"channel":"CLOOPBACK","thread_ts":"1700000000.001","text":"Planner: The first held request finished."}'
      );
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : "live serve loopback test failed"}\n${diagnostics()}`);
    } finally {
      child.kill("SIGTERM");
      const code = await Promise.race([done, delay(5_000, undefined, { ref: false })]);
      if (code === undefined) { child.kill("SIGKILL"); await done; }
    }
    assert.equal(await done, 0, diagnostics());
    slack.check();
  } finally {
    await slack.close();
    await rm(dir, { recursive: true, force: true });
  }
});
