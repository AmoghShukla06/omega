// A deployed Slack entry, exercised with scripted agents and a 127.0.0.1 Slack stand-in.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const eventPath = "/channels/slack/desk";
const threadTs = "1700000000.001", mention = "<@ULOOPBOT>"; // a channel deployment answers mentions by default
const timeout = 15_000;

export async function waitFor<T>(label: string, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

export async function startSlackStandIn(botToken: string) {
  const calls: string[] = [], uploads: Buffer[] = [];
  let failure: string | undefined;
  const server = createServer(async (req, res) => {
    const reply = (value: object, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      assert.ok(req.method === "POST", "expected a Slack POST");
      if (req.url === "/upload/report") {
        assert.ok(req.headers.authorization === undefined, "upload must not carry the bot bearer");
        assert.ok(req.headers["content-type"] === "application/octet-stream", "expected raw upload bytes");
        uploads.push(raw);
        calls.push(`Slack upload ${raw.byteLength} bytes`);
        return reply({ ok: true });
      }
      if (req.url === "/api/auth.test") {
        // Slack answers HTTP 200 with ok:false for another bearer; the ids match serve-slack-loopback.channels.json. Not in `calls`.
        if (req.headers.authorization !== `Bearer ${botToken}`) return reply({ ok: false, error: "invalid_auth" });
        return reply({
          ok: true, url: "https://loopback.slack.com/", team: "Loopback", user: "omega", team_id: "TLOOPBACK", user_id: "ULOOPBOT",
          bot_id: "BLOOPBOT", app_id: "ALOOPBACK", is_enterprise_install: false
        });
      }
      assert.ok(req.headers.authorization === `Bearer ${botToken}`, "Slack Web API bot bearer mismatch");
      if (req.url === "/api/files.getUploadURLExternal") {
        assert.ok(req.headers["content-type"] === "application/x-www-form-urlencoded", "expected upload ticket form");
        const form = new URLSearchParams(raw.toString());
        calls.push(`Slack files.getUploadURLExternal ${JSON.stringify({
          filename: form.get("filename"), length: Number(form.get("length"))
        })}`);
        return reply({ ok: true, upload_url: "https://files.slack.com/upload/report", file_id: "FLOOPREPORT" });
      }
      const body = JSON.parse(raw.toString());
      if (req.url === "/api/chat.startStream") {
        // Streaming previews are opportunistic; throttle above the preview budget so slow runners keep deterministic chat.postMessage calls.
        res.writeHead(429, { "content-type": "application/json", "retry-after": "31" })
          .end(JSON.stringify({ ok: false, error: "ratelimited" }));
        return;
      }
      if (req.url === "/api/chat.postMessage") {
        const { channel, thread_ts, text } = body;
        calls.push(`Slack chat.postMessage ${JSON.stringify({ channel, thread_ts, text })}`);
        return reply({ ok: true, channel, ts: `1700000001.00${calls.length}` });
      }
      if (req.url === "/api/files.completeUploadExternal") {
        const { files, channel_id, thread_ts, initial_comment } = body;
        calls.push(`Slack files.completeUploadExternal ${JSON.stringify({ files, channel_id, thread_ts, initial_comment })}`);
        return reply({ ok: true });
      }
      failure = "unexpected Slack API method";
      reply({ ok: false, error: "unknown_method" }, 404);
    } catch (error) {
      failure = error instanceof assert.AssertionError ? error.message : "invalid Slack API request";
      reply({ ok: false, error: "fixture_request_mismatch" }, 400);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    uploads,
    calls,
    check: () => { if (failure !== undefined) throw new Error(`Slack stand-in: ${failure}`); },
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); })
  };
}

type Run = { id: string; status: string; output?: unknown; metadata?: Record<string, unknown> };
// The Slack reply names the failed run; it prints as <run id> so the output is stable.
const maskRunId = (line: string) => line.replace(/ in run [^\s"\\]+\./, " in run <run id>.");
type Stop = { stopped: null | { at: string; by: string; cancelInFlight: boolean } };

export async function main() {
  const scratch = here("../../../../.omega/");
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "serve-slack-loopback-"));
  const marker = join(dir, "model-started");
  const heldStarted = join(dir, "held-started"), heldRelease = join(dir, "held-release");
  const token = randomBytes(32).toString("base64url");
  const botToken = `xoxb-fixture-${randomBytes(24).toString("hex")}`;
  const signingSecret = randomBytes(24).toString("hex");
  const storeKey = randomBytes(32).toString("base64");
  const lines: string[] = [];
  try {
    const slack = await startSlackStandIn(botToken);
    try {
      const preload = new URL("./serve-slack-loopback.transport.ts", import.meta.url);
      const cli = here("../../../../packages/cli/dist/index.js");
      const child = spawn(process.execPath, [cli, "serve",
        "--project", here("./serve-slack-loopback.project/"), "--host", "127.0.0.1", "--port", "0",
        "--store", join(dir, "serve.sqlite"), "--grace-ms", "0",
        "--channels-config", here("./serve-slack-loopback.channels.json")
      ], {
        cwd: dir,
        env: {
          HOME: dir, PATH: process.env.PATH ?? "", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1",
          NODE_OPTIONS: `--import=${preload.href}`, OMEGA_DOCS_SLACK_LOOPBACK_ORIGIN: slack.origin,
          OMEGA_SERVE_TOKEN: token, OMEGA_STORE_KEY: storeKey, SLACK_BOT_TOKEN: botToken,
          SLACK_SIGNING_SECRET: signingSecret, SERVE_SLACK_LOOPBACK_MODEL_STARTED: marker,
          SERVE_SLACK_LOOPBACK_HELD_STARTED: heldStarted, SERVE_SLACK_LOOPBACK_HELD_RELEASE: heldRelease
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let output = "", closed = false;
      const done = new Promise<number | null>(resolve => {
        child.on("error", error => { output += error.message; });
        child.once("close", code => { closed = true; resolve(code); });
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      }
      const diagnostics = () => [token, botToken, signingSecret, storeKey]
        .reduce((text, secret) => text.replaceAll(secret, "<redacted>"), output);
      let fileRun: Run;
      try {
        const base = await waitFor("omega serve to print its loopback URL", () => {
          if (closed) throw new Error("omega serve exited before startup");
          return /URL {5}(http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
        });
        const operator = { authorization: `Bearer ${token}`, "content-type": "application/json" };
        const fetchLocal = (path: string, init?: RequestInit) => fetch(`${base}${path}`, {
          ...init, redirect: "error", signal: AbortSignal.timeout(timeout)
        });
        const get = async <T>(path: string): Promise<T> => {
          const res = await fetchLocal(path, { headers: operator });
          assert.equal(res.status, 200, `GET ${path}`);
          return await res.json() as T;
        };
        const listRuns = async () => (await get<{ runs: Run[] }>("/studio/v1/runs")).runs;
        const listThreadIds = async () => (await get<{ threads: { id: string }[] }>("/studio/v1/threads"))
          .threads.map(thread => thread.id);
        const getRun = (id: string) => get<Run>(`/studio/v1/runs/${encodeURIComponent(id)}`);
        const sendEvent = async (n: number, text: string, expected: number, extra: Record<string, string> = {}, mark = "") => {
          const { status, line } = await postEvent({ base, signingSecret, n, text, extra, mark });
          assert.equal(status, expected, line);
          lines.push(line);
        };
        const recordCalls = async (start: number, end: number) => {
          await waitFor("Slack API calls", () => {
            slack.check();
            return slack.calls.length >= end ? true : undefined;
          });
          lines.push(...slack.calls.slice(start, end).map(maskRunId));
        };

        const stopDeployment = async (cancelInFlight: boolean) => {
          assert.equal((await get<Stop>("/deployment/stop")).stopped, null);
          const stop = await fetchLocal("/deployment/stop", {
            method: "POST", headers: operator, body: JSON.stringify({ cancelInFlight })
          });
          assert.equal(stop.status, 200, "POST /deployment/stop");
          const { stopped } = await stop.json() as Stop;
          assert.ok(stopped, "expected the deployment to be stopped");
          assert.equal(new Date(stopped.at).toISOString(), stopped.at);
          const stableStop = { stopped: { ...stopped, at: "<timestamp>" } };
          lines.push(`POST /deployment/stop -> ${stop.status} ${JSON.stringify(stableStop)}`);
        };
        const resumeDeployment = async () => {
          const resume = await fetchLocal("/deployment/resume", { method: "POST", headers: operator, body: "{}" });
          const body = await resume.json() as Stop;
          assert.equal(resume.status, 200, `POST /deployment/resume: ${JSON.stringify(body)}`);
          assert.equal(body.stopped, null);
          lines.push(`POST /deployment/resume -> ${resume.status} ${JSON.stringify({ stopped: body.stopped })}`);
        };
        await sendEvent(1, "Is the report ready?", 200);
        await recordCalls(0, 1);
        const reply = await listRuns();
        assert.equal(reply.length, 1);
        assert.equal(reply[0]?.status, "succeeded");
        const threadIds = await listThreadIds();
        assert.equal(threadIds.length, 1, "the composed reply must use one Studio thread");
        lines.push(`Studio threads: ${threadIds.length}`);
        await sendEvent(2, "Send report.txt", 200);
        await recordCalls(1, 4);
        const file = (await listRuns()).find(run => run.id !== reply[0]!.id);
        assert.ok(file, "expected a Studio run for the file reply");
        fileRun = await getRun(file.id);
        assert.equal(fileRun.status, "succeeded");

        await sendEvent(3, "Hold this run", 200);
        await waitFor("the held model call to start", () => access(marker).then(() => true, () => undefined));
        const pending = (await listRuns()).find(run => run.id !== reply[0]!.id && run.id !== file.id);
        assert.ok(pending, "expected a Studio run for the held model call");
        assert.equal(pending.status, "running");
        await stopDeployment(true);
        const cancelled = await waitFor("the held Studio run to be cancelled", async () => {
          const run = await getRun(pending.id);
          return run.status === "cancelled" ? run : undefined;
        });
        lines.push(`Studio held run: ${pending.status} -> ${cancelled.status}`);
        await recordCalls(4, 6);
        await sendEvent(4, "New post while stopped", 200);
        await recordCalls(6, 7);
        assert.equal((await listRuns()).length, 3, "the held post must not start a run while stopped");
        await resumeDeployment();
        await recordCalls(7, 9);
        assert.deepEqual(await listThreadIds(), threadIds, "follow-ups must reuse the Studio thread");

        // A failing step: Slack gets the failure sentence and the run id, Studio shows the failed run, a resend answers.
        const known = new Set((await listRuns()).map(run => run.id));
        const newRuns = async () => (await listRuns()).filter(run => !known.has(run.id));
        await sendEvent(6, "Break the report", 200);
        await recordCalls(9, 10);
        const failed = (await newRuns())[0];
        assert.ok(failed, "expected a Studio run for the failing request");
        assert.equal(slack.calls[9]!.includes(`in run ${failed.id}.`), true, "the Slack reply names the failed run");
        assert.match(slack.calls[9]!, /Send your message again the same way to retry\./);
        const failedView = await waitFor("the failed Studio run", async () => {
          const run = await getRun(failed.id);
          return run.status === "failed" ? run : undefined;
        });
        lines.push(`Studio run status: ${failedView.status}`);
        known.add(failed.id);
        await sendEvent(7, "Break the report", 200);
        await recordCalls(10, 11);
        const retried = await waitFor("the retried Studio run", async () => {
          const run = (await newRuns())[0];
          return run?.status === "succeeded" ? run : undefined;
        });
        lines.push(`Studio retried run: ${retried.status}`);
        known.add(retried.id);

        // A reply with more files than one reply sends: the Slack thread gets a notice and Studio shows the file as not sent.
        await sendEvent(8, "Send all the parts", 200);
        await recordCalls(11, 12);
        // Ten files go out, three Slack calls each; the notice names the eleventh.
        await waitFor("the ten file uploads", () => { slack.check(); return slack.calls.length >= 42 ? true : undefined; });
        const sentNames = slack.calls.slice(12, 42).filter(call => call.startsWith("Slack files.getUploadURLExternal "))
          .map(call => (JSON.parse(call.slice("Slack files.getUploadURLExternal ".length)) as { filename: string }).filename);
        assert.equal(sentNames.length, 10);
        lines.push(`Slack uploads: ${sentNames.length} files (${sentNames[0]} to ${sentNames.at(-1)}), not f10.txt`);
        const parts = await waitFor("the many-files Studio run", async () => {
          const run = (await newRuns())[0];
          return run?.status === "succeeded" ? run : undefined;
        });
        lines.push(`Studio run status: ${parts.status}`);
        known.add(parts.id);

        // Work admitted before a stop: request A runs, request B waits behind it in the same thread. A stop that
        // lets A finish holds B; B runs once after the resume. A duplicate delivery of B is dropped and counted.
        await sendEvent(9, "Hold the first request", 200);
        await waitFor("the first held request to start", () => access(heldStarted).then(() => true, () => undefined));
        await sendEvent(10, "Queue the second request", 200);
        await sendEvent(10, "Queue the second request", 200, {}, " (duplicate delivery)");
        await stopDeployment(false);
        await recordCalls(42, 43);
        await writeFile(heldRelease, "release\n");
        await recordCalls(43, 44);
        const queued = await waitFor("the first request's Studio run", async () => {
          const run = (await newRuns())[0];
          return run?.status === "succeeded" ? run : undefined;
        });
        known.add(queued.id);
        assert.deepEqual(await newRuns(), [], "the held request must not start a run while the deployment is stopped");
        await resumeDeployment();
        await recordCalls(44, 46);
        const held = await waitFor("the held request's Studio run", async () => {
          const run = (await newRuns())[0];
          return run?.status === "succeeded" ? await getRun(run.id) : undefined;
        });
        known.add(held.id);
        assert.equal((await newRuns()).length, 0, "the held request must run once");
        assert.ok(held.metadata?.channelHeldByStop, "expected channelHeldByStop on the held run");
        lines.push("Studio held run: ran after resume (channelHeldByStop recorded)");
        lines.push(`Studio held run delivery: ${JSON.stringify(held.metadata?.channelDelivery)}`);

        // A Slack retry of an event that was not previously admitted runs once and records its retry number.
        await sendEvent(11, "Redeliver this request", 200, { "x-slack-retry-num": "1", "x-slack-retry-reason": "http_timeout" }, " (Slack retry 1)");
        await recordCalls(46, 47);
        const retry = await waitFor("the redelivered request's Studio run", async () => {
          const run = (await newRuns())[0];
          return run?.status === "succeeded" ? await getRun(run.id) : undefined;
        });
        known.add(retry.id);
        assert.equal((await newRuns()).length, 0, "the redelivered request must run once");
        lines.push(`Studio retried delivery: ${JSON.stringify(retry.metadata?.channelDelivery)}`);
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : "serve loopback failed"}\n${diagnostics()}`);
      } finally {
        child.kill("SIGTERM");
        const code = await Promise.race([done, delay(5_000, undefined, { ref: false })]);
        if (code === undefined) { child.kill("SIGKILL"); await done; }
      }
      assert.equal(await done, 0, diagnostics());
      slack.check();
      for (const line of lines) console.log(line);
      return { lines, calls: slack.calls.map(maskRunId), uploads: slack.uploads, fileOutput: fileRun.output };
    } finally {
      await slack.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface PostEventOptions {
  readonly base: string;
  readonly signingSecret: string;
  readonly n: number;
  readonly text: string;
  readonly extra?: Readonly<Record<string, string>>;
  readonly mark?: string;
}

/** Sends one signed `/channels/slack/desk` event for the loopback fixture thread. */
export async function postEvent({ base, signingSecret, n, text, extra = {}, mark = "" }: PostEventOptions) {
  const body = JSON.stringify({
    type: "event_callback", team_id: "TLOOPBACK", api_app_id: "ALOOPBACK", event_id: `EvLoopback${n}`,
    event: {
      type: "message", channel: "CLOOPBACK", channel_type: "channel", user: "ULOOPADA", text: `${mention} ${text}`,
      ts: `1700000000.00${n}`, ...(n === 1 ? {} : { thread_ts: threadTs })
    }
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex");
  const res = await fetch(`${base}${eventPath}`, {
    method: "POST", body, redirect: "error", signal: AbortSignal.timeout(timeout), headers: {
      "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${signature}`, ...extra
    }
  });
  return { status: res.status, line: `POST ${eventPath} [${mention} ${text}] -> ${res.status} ${await res.text()}${mark}` };
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${flag} requires a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${flag} requires a positive integer`);
  return value;
}

function loopbackServeOrigin(raw: string): string {
  let target: URL;
  try { target = new URL(raw); } catch {
    throw new Error("--serve must be a loopback HTTP URL (for example http://127.0.0.1:8080)");
  }
  const loopback = target.hostname === "127.0.0.1" || target.hostname === "localhost" || target.hostname === "[::1]";
  if (target.protocol !== "http:" || !loopback || (target.pathname !== "" && target.pathname !== "/") || target.search !== "" || target.hash !== "") {
    throw new Error("--serve must be a loopback HTTP URL (for example http://127.0.0.1:8080)");
  }
  return target.origin;
}

/** Parses `post` mode arguments and sends one signed `/channels/slack/desk` event using `SLACK_SIGNING_SECRET`. */
export async function postFromArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  let serve: string | undefined;
  let text: string | undefined;
  let n = 1;
  let retry: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    const valueOf = (): string => {
      const value = equals > 0 ? arg.slice(equals + 1) : args[++index];
      if (value === undefined) throw new Error(`${name} requires a value`);
      return value;
    };
    if (name === "--serve") serve = valueOf();
    else if (name === "--text") text = valueOf();
    else if (name === "--n") n = parsePositiveInt(valueOf(), "--n");
    else if (name === "--retry") retry = parsePositiveInt(valueOf(), "--retry");
    else throw new Error(`Unknown post option: ${arg}`);
  }
  if (serve === undefined || serve === "") throw new Error("Missing --serve <url>");
  if (text === undefined || text === "") throw new Error("Missing --text <message>");
  const signingSecret = env.SLACK_SIGNING_SECRET;
  if (signingSecret === undefined || signingSecret === "") {
    throw new Error("Set SLACK_SIGNING_SECRET to the export printed by --stand-in");
  }
  return await postEvent({
    base: loopbackServeOrigin(serve),
    signingSecret,
    n,
    text,
    ...(retry === undefined ? {} : {
      extra: { "x-slack-retry-num": String(retry), "x-slack-retry-reason": "http_timeout" },
      mark: ` (Slack retry ${retry})`
    })
  });
}

/** Runs the stand-in alone and prints the environment `omega channels check --channels-config <this config>` needs. */
async function standAlone() {
  const botToken = `xoxb-fixture-${randomBytes(24).toString("hex")}`;
  const slack = await startSlackStandIn(botToken);
  const preload = new URL("./serve-slack-loopback.transport.ts", import.meta.url);
  console.log([
    `Slack stand-in listening on ${slack.origin} (Ctrl-C to stop). In another terminal, export:`,
    `export NODE_OPTIONS=--import=${preload.href}`,
    `export OMEGA_DOCS_SLACK_LOOPBACK_ORIGIN=${slack.origin}`,
    `export SLACK_BOT_TOKEN=${botToken}`,
    `export SLACK_SIGNING_SECRET=${randomBytes(24).toString("hex")}`,
    `then run: omega channels check --channels-config ${here("./serve-slack-loopback.channels.json")}`
  ].join("\n"));
  await new Promise<void>(resolve => { for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve()); });
  await slack.close();
}

if (process.argv[1] !== undefined && resolvePath(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args[0] === "post") {
    const secret = process.env.SLACK_SIGNING_SECRET;
    try {
      const { status, line } = await postFromArgs(args.slice(1));
      console.log(line);
      if (status < 200 || status >= 300) process.exitCode = 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(secret ? message.replaceAll(secret, "<redacted>") : message);
      process.exitCode = 1;
    }
  } else if (args.includes("--stand-in")) {
    await standAlone();
  } else {
    await main();
  }
}
