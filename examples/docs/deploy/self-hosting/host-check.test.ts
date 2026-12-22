// The self-hosting steps, run for real: a spec, a queued run in a SQLite run store, a worker that
// drains it, and what the public CLI refuses to host.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { OpsSession, REPO } from "../memory-operations/ops-session.ts";
import { QUEUE_AND_DRAIN, SPEC, main } from "./host-check.ts";

const PAGE = readFileSync(join(REPO, "docs/public-docs/deploy/self-hosting.md"), "utf8");

test("the page shows the commands this check runs, and cookbook 41's spec is the one it writes", () => {
  for (const command of QUEUE_AND_DRAIN) assert.ok(PAGE.includes(`\n${command}\n`), command);
  const cookbookSpec = JSON.parse(readFileSync(join(REPO, "examples/cookbook/41-nightly-scheduled-agent/omega.agent.json"), "utf8"));
  assert.deepEqual(SPEC, cookbookSpec);
});

test("check that it works: the worker drains the queued run, state stays in .omega/, and serve wants a token", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { runs } = await main();
  assert.equal(log.mock.calls.length, 1);
  const [queued, worker, files, serve] = runs;
  assert.equal(queued!.status, 0);
  assert.match(queued!.stdout, /Durable run: durable_run_[0-9a-f-]{36}\nRun store: \.omega\/runs\.sqlite/);
  assert.equal(worker!.status, 0);
  assert.match(worker!.stdout, /^Worker: host-1\nProvider: echo\n/);
  assert.match(worker!.stdout, /: succeeded\n/);
  assert.equal(files!.stdout.trim(), ".omega/runs.sqlite");
  assert.equal(serve!.status, 1);
  assert.equal(serve!.stderr.trim(), `omega serve needs a bearer token. Give it with --token-file <path> (or --token-file <path> --create-token-file to make one) or the OMEGA_SERVE_TOKEN variable. A token is 32 random bytes in base64url, for example: node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`);
});

test("a worker whose provider id is not the spec's model fails the run with a contract error", (t) => {
  const ops = new OpsSession();
  t.after(() => ops.dispose());
  writeFileSync(join(ops.dir, "omega.agent.json"), JSON.stringify(SPEC));
  ops.sh(QUEUE_AND_DRAIN[0]);
  const worker = ops.sh(
    "OMEGA_MODEL_BASE_URL=http://127.0.0.1:9/v1 OMEGA_MODEL=local omega worker --run-store .omega/runs.sqlite " +
      "--provider chat-completions --max-runs 1"
  );
  assert.equal(worker.status, 2);
  assert.match(worker.stdout, /Agent contract blocked:\n\$\.model: No provider is registered for model 'echo'\./);
  const missing = ops.sh("omega worker --run-store .omega/runs.sqlite --provider chat-completions --max-runs 1");
  assert.equal(missing.status, 1);
  assert.match(`${missing.stdout}${missing.stderr}`, /Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions provider\./);
  assert.ok(existsSync(join(ops.dir, ".omega/runs.sqlite")));
});

test("the commands that need a server refuse or ask for --server in the public CLI", (t) => {
  const ops = new OpsSession();
  t.after(() => ops.dispose());
  const refused = "is not included in the public CLI. It needs a hosted Omega server (--server), which is part of the hosted Future AGI product, not included in the open-source packages.";
  const personalRow = PAGE.split("\n").find((line) => line.startsWith("| `omega personal start`"));
  assert.ok(personalRow, "the page lists omega personal start");
  for (const [, command = ""] of personalRow.split("|")[1]!.matchAll(/`([^`]+)`/g)) {
    const run = ops.sh(command);
    assert.equal(run.status, 1, command);
    assert.ok(run.stderr.includes(refused), command);
  }
  for (const command of ["omega runtime-session list", "omega realtime list", "omega permissions watch"]) {
    const run = ops.sh(command);
    assert.equal(run.status, 1, command);
    assert.match(`${run.stdout}${run.stderr}`, /--server/, command);
  }
  const os = ops.sh("OMEGA_OS_URL=http://127.0.0.1:9 omega os status");
  assert.equal(os.status, 1);
  assert.match(`${os.stdout}${os.stderr}`, /Could not reach the Omega OS daemon at http:\/\/127\.0\.0\.1:9/);
  const worker = ops.sh("omega worker --server http://127.0.0.1:9 --max-runs 1");
  assert.equal(worker.status, 1);
  assert.match(`${worker.stdout}${worker.stderr}`, /Omega server at http:\/\/127\.0\.0\.1:9 is unreachable/);
});

test("a subscription login with no terminal refuses and stores nothing", (t) => {
  const ops = new OpsSession();
  t.after(() => ops.dispose());
  // The ChatGPT login is the one subscription login; `--oauth` for Anthropic is the Console sign-in.
  const run = ops.sh("omega login openai --oauth < /dev/null");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Refusing without acknowledgment\. Re-run interactively, pass `--accept-subscription-terms`, or use `--api-key`\./);
  assert.doesNotMatch(run.stdout, /Refusing without acknowledgment/, "the refusal is on standard error");
  assert.equal(existsSync(join(ops.dir, ".omega", "connect.json")), false);
});
