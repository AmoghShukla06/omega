// Subgraph state at any depth through both clients against a real `omega serve` on 127.0.0.1. The project is one keyless
// three-level workflow: `outer` runs `inner` as its step `mid`, and `inner` runs `leaf` as its step `leaf`; `leaf` has an input
// step and then waits. A run waits inside the grandchild. The test reads its history at the namespace `mid:leaf`, writes state
// at one of its finished-step checkpoints, continues the new paused run and reads the grandchild's state again. No API key, no
// model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/nested-subgraph-state.test.mjs
// With OMEGA_NESTED_EXAMPLE_STORE=memory the server keeps its store in memory, and the worker sends the nested history through the parent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "../dist/index.js";
import { serveUrl } from "./serve-url.mjs";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const NAMESPACE = "mid:leaf";
const MANIFEST = {
  name: "nested-subgraph-state",
  entries: [
    {
      id: "three-levels",
      kind: "workflow",
      module: "./three-levels.ts",
      export: "workflow",
      label: "Three levels",
    },
  ],
  auth: { path: "./auth.mjs:auth" },
};
const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = { authenticate, auth: { "*": () => ({ allow: true }) } };
`;
const ENTRY_MODULE = `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, subworkflowStep, waitStep } from "@omega/core";

const leaf = defineWorkflow({
  id: "leaf", name: "Leaf",
  steps: [inputStep("input"), waitStep("ask", { resumeKey: "answer", reason: "Waiting for an answer" }), outputStep("done")]
});
const inner = defineWorkflow({
  id: "inner", name: "Inner",
  steps: [inputStep("input"), subworkflowStep("leaf", leaf), outputStep("done")]
});
export const workflow = defineWorkflow({
  id: "three-levels", name: "Three levels",
  steps: [inputStep("input"), subworkflowStep("mid", inner), outputStep("final")]
});
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;
const TIMEOUT_MS = 30_000;

let root = "";
let project = "";
let url = "";
let serve;
let serveLog = "";

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-nested-state-"));
  // Inside the checkout so the entry resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "nested-state-project-"));
  writeFileSync(join(project, "three-levels.ts"), ENTRY_MODULE);
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify(MANIFEST, null, 2));
  writeFileSync(join(project, "auth.mjs"), AUTH_MODULE);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS }),
  };
  serve = spawn(
    process.execPath,
    [
      CLI,
      "serve",
      "--project",
      project,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--store",
      process.env.OMEGA_NESTED_EXAMPLE_STORE === "memory" ? ":memory:" : join(root, "runs.sqlite"),
    ],
    { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  serve.stdout.setEncoding("utf8").on("data", (chunk) => {
    serveLog += chunk;
  });
  serve.stderr.setEncoding("utf8").on("data", (chunk) => {
    serveLog += chunk;
  });
  const deadline = Date.now() + 60_000;
  while (serve.exitCode === null && serve.signalCode === null && Date.now() < deadline) {
    if (url === "") {
      url = serveUrl(serveLog);
      if (url === "") {
        await sleep(100);
        continue;
      }
    }
    const left = Math.max(1, Math.min(2_000, deadline - Date.now()));
    if (
      (await fetch(`${url}/health`, { signal: AbortSignal.timeout(left) }).catch(() => undefined))
        ?.status === 200
    )
      return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health:\n${serveLog}`);
});

after(async () => {
  try {
    if (serve !== undefined && serve.exitCode === null && serve.signalCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => serve.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(kill);
    }
  } finally {
    if (root !== "") rmSync(root, { recursive: true, force: true });
    if (project !== "") rmSync(project, { recursive: true, force: true });
  }
});

/** Runs a Python program with the checkout's client; it prints one JSON line. Bounded by a timeout. */
async function python(program) {
  const child = spawn("python3", ["-I", "-c", program], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      OMEGA_PY_CLIENT: PYTHON_CLIENT,
      OMEGA_URL: url,
      OMEGA_TOKEN: TOKEN,
      OMEGA_NS: NAMESPACE,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const kill = setTimeout(() => child.kill("SIGKILL"), 60_000);
  const [code] = await once(child, "exit");
  clearTimeout(kill);
  assert.equal(
    code,
    0,
    `exit ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}\nserver:\n${serveLog}`,
  );
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

const afterInput = (items) =>
  items.find(
    (item) =>
      item.checkpoint.phase === "after_superstep" &&
      item.checkpoint.completedNodeIds.includes("input"),
  );

test("the JavaScript client reads and writes state in a grandchild subgraph and continues from it", {
  timeout: 120_000,
}, async () => {
  const client = connect(url, { token: TOKEN });
  const signal = () => AbortSignal.timeout(TIMEOUT_MS);
  const thread = await client.threads.create({ entryId: "three-levels", name: "js nested state" });
  const first = await client.runs.wait(
    { input: { topic: "js" } },
    { threadId: thread.id, signal: signal() },
  );
  assert.equal(first.status, "waiting", serveLog);
  const page = await client.threads.getHistory(thread.id, {
    checkpoint: { checkpoint_ns: NAMESPACE },
    limit: 200,
    signal: signal(),
  });
  const at = afterInput(page.items);
  assert.ok(
    at,
    `the grandchild's checkpoint after its input step: ${JSON.stringify(page.items.map((item) => item.checkpoint.phase))}\n${serveLog}`,
  );
  assert.equal(at.checkpointNs, NAMESPACE);
  const written = await client.threads.updateState(
    thread.id,
    { note: "edited" },
    { checkpointId: at.checkpoint.id, checkpointNs: NAMESPACE, signal: signal() },
  );
  assert.equal(written.run.status, "paused", serveLog);
  assert.notEqual(written.run.id, first.id);
  const continued = await client.runs.continue(written.run.id, {}, { signal: signal() });
  assert.equal(
    continued.status,
    "waiting",
    "the continued run reaches the grandchild's wait again",
  );
  const state = await client.threads.getState(thread.id, {
    checkpoint: { checkpoint_ns: NAMESPACE },
    signal: signal(),
  });
  assert.deepEqual(state.state.values.nodes.input, { topic: "js", note: "edited" }, serveLog);
});

test("the Python client reads and writes state in a grandchild subgraph and continues from it", {
  timeout: 180_000,
}, async () => {
  const out = await python(`
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
ns = os.environ["OMEGA_NS"]
thread = client.threads.create({"entryId": "three-levels", "name": "py nested state"})
first = client.runs.wait({"input": {"topic": "py"}}, thread_id=thread["id"])
# get_history is LangGraph's form: a list of ThreadState items (values, next, checkpoint reference, metadata), newest first.
# The grandchild's checkpoint after its input step is the oldest one whose input node has run and whose next node is the wait.
history = client.threads.get_history(thread["id"], checkpoint={"checkpoint_ns": ns}, limit=200)
at = next((i for i in reversed(history) if i["next"] == ["ask"] and "input" in ((i["values"] or {}).get("nodes") or {})), None)
written = client.threads.update_state(thread["id"], {"note": "edited"}, checkpoint={"checkpoint_id": at["checkpoint"]["checkpoint_id"], "checkpoint_ns": ns})
continued = client.runs.continue_run(written["run"]["id"])
state = client.threads.get_state(thread["id"], checkpoint={"checkpoint_ns": ns})
print(json.dumps({"first": first["status"], "is_list": isinstance(history, list), "ns": at["checkpoint"]["checkpoint_ns"], "ns_item": at.get("checkpointNs"), "at_input": at["values"]["nodes"]["input"], "written": written["run"]["status"],
                  "continued": continued["status"], "input": state["state"]["values"]["nodes"]["input"]}))
`);
  const { ns, ns_item: _nsItem, ...rest } = out;
  assert.deepEqual(
    rest,
    {
      first: "waiting",
      is_list: true,
      at_input: { topic: "py" },
      written: "paused",
      continued: "waiting",
      input: { topic: "py", note: "edited" },
    },
    serveLog,
  );
  assert.equal(ns, NAMESPACE, serveLog);
});
