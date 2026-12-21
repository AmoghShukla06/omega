// Solutions to the challenges of "Work with the terminal agent", each run in a new greet project with
// the scripted model playing the LLM and the checkout's built `omega chat` doing the rest.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { chatShellHost } from "../../../../../scripts/lib/chat-shell-host.mjs";
import { CLI, cleanEnv, createProject, runChat, tempDir, type ChatRecord } from "../chat.ts";
import { startScriptedModel, type ScriptedModel } from "../scripted-model.ts";
import { readLines } from "../session.ts";

const PLAN_MODE = fileURLToPath(new URL("./1-plan-mode.txt", import.meta.url));
const DELEGATE = fileURLToPath(new URL("./2-delegate.txt", import.meta.url));
const SCRIPT_IT = fileURLToPath(new URL("./3-script-it.sh", import.meta.url));

async function setup(t: TestContext): Promise<{ project: string; home: string; model: ScriptedModel }> {
  const home = tempDir("omega-terminal-agent-home-");
  const parent = tempDir("omega-terminal-agent-");
  const model = await startScriptedModel();
  t.after(async () => {
    await model.close();
    for (const dir of [parent, home]) rmSync(dir, { recursive: true, force: true });
  });
  const project = createProject(parent, home);
  const trust = spawnSync(process.execPath, [CLI, "chat", "--backend", "echo", "--json", "--trust-directory", "trusted"], {
    cwd: project, env: cleanEnv(home), input: "", encoding: "utf8"
  });
  assert.equal(trust.status, 0, trust.stderr);
  return { project, home, model };
}

// Run a script without blocking this process: the scripted model answers from this process, so a
// spawnSync here would leave the chat waiting on a model that can never reply.
function runScript(script: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", [script], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const turnOf = (records: readonly ChatRecord[]) =>
  records.find((record) => typeof record.turn === "number") as { toolResults: { name: string; ok: boolean; error?: string }[] };

test("challenge 1: plan mode lets the agent read, and refuses the test run and the edit", async (t) => {
  const { project, home, model } = await setup(t);
  const session = await runChat(readLines(PLAN_MODE), { cwd: project, home, args: ["--backend", "gateway"], env: { OMEGA_MODEL_BASE_URL: model.baseUrl } });
  const results = turnOf(session.lines[1]!.records).toolResults;
  assert.deepEqual(results.map((r) => [r.name, r.ok]), [["file_read", true], ["shell", false], ["edit_file", false]]);
  for (const refused of results.slice(1)) assert.match(refused.error ?? "", /^plan mode \(read-only\): proposing changes only/);
  assert.equal(readFileSync(join(project, "src", "greet.mjs"), "utf8"), 'export const greet = (name) => "Hello " + name;\n');
});

test("challenge 2: /delegate runs a read-only researcher in the foreground and returns its answer", async (t) => {
  const { project, home, model } = await setup(t);
  const session = await runChat(readLines(DELEGATE), { cwd: project, home, args: ["--backend", "gateway"], env: { OMEGA_MODEL_BASE_URL: model.baseUrl } });
  const delegate = session.lines[0]!.records[0]!.delegate as { ok: boolean; target: { id: string; scope: string }; result: string; mainModelTurn: boolean };
  assert.equal(delegate.ok, true);
  assert.deepEqual(delegate.target.id, "researcher");
  assert.equal(delegate.target.scope, "read-only");
  assert.equal(delegate.result, "src/greet.mjs exports one function, greet(name).");
  assert.equal(delegate.mainModelTurn, false, "your chat's own model is not called");
  for (const request of model.requests) assert.ok(!request.tools.includes("edit_file"));
});

test("challenge 3: a script pipes the lines into omega chat --json, and the test decides", async (t) => {
  const { project, home, model } = await setup(t);
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "omega"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  chmodSync(join(bin, "omega"), 0o755);
  const env = cleanEnv(home, { OMEGA_MODEL_BASE_URL: model.baseUrl, PATH: `${bin}:${process.env.PATH ?? ""}` });
  const run = await runScript(SCRIPT_IT, project, env);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'PASS greet("Ada") = Hello, Ada!');
  const records = readFileSync(join(project, "session.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as ChatRecord);
  // where chat's shell gets no Linux mount namespace, no command runs unasked, so with nobody at the terminal
  // the model's own test run is declined; the script's own `node test.mjs` still decides.
  const shellRan = !(await chatShellHost()).unconfined;
  assert.deepEqual(turnOf(records).toolResults.map((r) => [r.name, r.ok]), [["file_read", true], ["edit_file", true], ["shell", shellRan]]);
});
