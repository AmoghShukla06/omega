// The served desk on the loopback with its team: omega serve, a Slack stand-in, the CLI and the Studio routes.
// Keyless: every agent runs on a deterministic model. Used by serve-slack-loopback-team.test.ts.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startSlackStandIn } from "./serve-slack-loopback.ts";

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const cliPath = here("../../../../packages/cli/dist/index.js");
const timeout = 30_000;

/** Poll until `check` gives a value; omega serve can take 20 s or more to start on a busy machine. */
export async function waitFor<T>(label: string, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 90_000;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

export interface AskedRun {
  id: string; status: string; workflowId: string; output?: unknown;
  askedBy?: { runId: string; callId: string; agentId: string; agentName?: string };
  pendingAsks?: { runId: string | null }[];
}

export interface CliResult { code: number; stdout: string; stderr: string }

/** Serve the desk with a Slack stand-in. `stepMs` is the Reviewer's pause between sections (0 for no pause). */
export async function startDesk(options: { stepMs: number }) {
  const scratch = here("../../../../.omega/");
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "serve-slack-loopback-team-"));
  const token = randomBytes(32).toString("base64url");
  const botToken = `xoxb-fixture-${randomBytes(24).toString("hex")}`;
  const signingSecret = randomBytes(24).toString("hex");
  const tokenFile = join(dir, "serve-token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const slack = await startSlackStandIn(botToken);
  const child = spawn(process.execPath, [cliPath, "serve",
    "--project", here("./serve-slack-loopback.project/"), "--host", "127.0.0.1", "--port", "0",
    "--store", join(dir, "serve.sqlite"), "--grace-ms", "0",
    "--channels-config", here("./serve-slack-loopback.channels.json")
  ], {
    cwd: dir,
    env: {
      HOME: dir, PATH: process.env.PATH ?? "", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1",
      NODE_OPTIONS: `--import=${new URL("./serve-slack-loopback.transport.ts", import.meta.url).href}`,
      OMEGA_DOCS_SLACK_LOOPBACK_ORIGIN: slack.origin, OMEGA_SERVE_TOKEN: token,
      OMEGA_STORE_KEY: randomBytes(32).toString("base64"), SLACK_BOT_TOKEN: botToken,
      SLACK_SIGNING_SECRET: signingSecret, SERVE_SLACK_LOOPBACK_MODEL_STARTED: join(dir, "model-started"),
      TEAM_ROOM_REVIEW_STEP_MS: String(options.stepMs)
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
  const diagnostics = () => [token, botToken, signingSecret].reduce((text, s) => text.replaceAll(s, "<redacted>"), output);
  const close = async () => {
    child.kill("SIGTERM");
    await Promise.race([done, delay(5_000, undefined, { ref: false })]);
    if (!closed) { child.kill("SIGKILL"); await done; }
    await slack.close();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const url = await waitFor("omega serve to print its loopback URL", () => {
      if (closed) throw new Error("omega serve exited before startup");
      return /URL {5}(http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
    });
    const operator = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const request = (path: string, init?: RequestInit) =>
      fetch(`${url}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(timeout) });
    const get = async <T>(path: string): Promise<T> => {
      const res = await request(path, { headers: operator });
      assert.equal(res.status, 200, `GET ${path}`);
      return await res.json() as T;
    };
    let posted = 0;
    return {
      url, tokenFile, diagnostics, close, get,
      /** POST the Studio route as the operator and return the status and JSON body. */
      post: async (path: string, body: unknown) => {
        const res = await request(path, { method: "POST", headers: operator, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json() as Record<string, unknown> };
      },
      /** Run the built CLI against this server (flags --server and --token-file are appended). */
      cli: async (...args: string[]): Promise<CliResult> => {
        const env = { HOME: dir, PATH: process.env.PATH ?? "", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1" };
        return await promisify(execFile)(process.execPath, [cliPath, ...args, "--server", url, "--token-file", tokenFile], { env })
          .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
            (error: { code?: number; stdout?: string; stderr?: string }) =>
              ({ code: error.code ?? -1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }));
      },
      /** Post one signed Slack message in a new thread; resolves to the text of the next Slack reply. */
      ask: async (text: string) => {
        const n = ++posted;
        const before = slack.calls.length;
        const body = JSON.stringify({
          type: "event_callback", team_id: "TLOOPBACK", api_app_id: "ALOOPBACK", event_id: `EvTeam${n}`,
          event: { type: "message", channel: "CLOOPBACK", channel_type: "channel", user: "ULOOPADA", text: `<@ULOOPBOT> ${text}`, ts: `1700000100.00${n}` }
        });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex");
        const res = await request("/channels/slack/desk", {
          method: "POST", body, headers: {
            "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${signature}`
          }
        });
        assert.equal(res.status, 200, await res.text());
        return {
          reply: async () => {
            const call = await waitFor("the Slack reply", () => { slack.check(); return slack.calls[before]; });
            assert.ok(call.startsWith("Slack chat.postMessage "), call);
            return (JSON.parse(call.slice("Slack chat.postMessage ".length)) as { text: string }).text;
          }
        };
      }
    };
  } catch (error) {
    const detail = diagnostics();
    await close();
    throw new Error(`${error instanceof Error ? error.message : "serve loopback failed"}\n${detail}`);
  }
}
