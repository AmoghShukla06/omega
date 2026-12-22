// The terminal-agent tutorial, step by step, with no key and no network past 127.0.0.1. The scripted
// model plays the LLM. Everything else is the checkout's built `omega chat`, running for real: its
// tools, the approval gate, the sandbox, project memory, background lanes, git worktrees, the task
// tree and the session store. Each test checks what its step adds, and pins what its Checkpoint prints.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chatShellHost, mountNamespaceSkip } from "../../../../scripts/lib/chat-shell-host.mjs";
import { main as echoTurn, runChat, createProject, tempDir } from "./chat.ts";
import { main as checkpoint } from "./checkpoint.ts";
import { CHECKS, NO_REPLY, PLAN, replyFor, main as serveScriptedModel, type ChatMessage } from "./scripted-model.ts";
import { STEPS, cleanUp, describeStep, liveBackend, runSession, main as sessionMain, stepLines, type SessionRun } from "./session.ts";

let run: SessionRun;
before(async () => {
  run = await runSession(STEPS.length, "");
});
after(() => cleanUp(run));

const lanesAsked = (key: string) => run.requests.filter((request) => request.matched === key);
const WRITE_TOOLS = ["file_write", "edit_file", "file_delete", "shell", "terminal_exec"];

test("project.sh writes a committed project whose test fails", () => {
  assert.equal(run.testBefore, 'FAIL greet("Ada") = Hello Ada');
  const log = spawnSync("git", ["log", "--format=%s"], { cwd: run.project, encoding: "utf8" }).stdout.trim();
  assert.equal(log, "greet: a failing test", "the session commits nothing: every change stays for you to review");
});

test("step 1: the echo backend answers offline and keeps the chat's state in the project", () => {
  assert.deepEqual(describeStep(1, run), [
    "$ node test.mjs",
    '  FAIL greet("Ada") = Hello Ada',
    "> hello",
    "  Echo: hello",
    "$ ls -A .omega",
    "  .gitignore chat-memory.json chat-memory.json.key chat-memory.json.tombstones.json chat-sessions.v2 workspace-id" // a sealed store keeps no read log
  ]);
});

test("step 2: --backend gateway sends the turn to OMEGA_MODEL_BASE_URL with the chat's tools", () => {
  assert.deepEqual(describeStep(2, run), [
    "> What is in this project?",
    "  file_list .: 5 entries",
    "  A greet() function in src/greet.mjs, its test in test.mjs, and a README.md."
  ]);
  const first = run.requests[0]!;
  assert.equal(first.model, "omega-default", "OMEGA_MODEL is unset, so the gateway sends its default name");
  for (const name of ["file_list", "file_read", "edit_file", "shell", "remember", "recall"]) assert.ok(first.tools.includes(name), name);
  assert.equal(first.messages.filter((m) => m.role === "user").pop()?.text, "What is in this project?");
});

// where chat's shell gets no Linux mount namespace, `node test.mjs` asks first like every command, so step 3's
// Checkpoint (its docs-outputs block is marked requires=mount-namespace) holds only where the namespace does.
const host = await chatShellHost();

test("step 3: the edit waits for approval, and auto-edit lets the same fix land", { skip: mountNamespaceSkip(host) }, () => {
  assert.deepEqual(describeStep(3, run), [
    "> test.mjs fails. Fix src/greet.mjs and run the test.",
    "  file_read src/greet.mjs: read 1 line",
    '  shell node test.mjs: exit 1, FAIL greet("Ada") = Hello Ada',
    "  edit_file src/greet.mjs: declined, no_interactive_channel: no interactive channel was available to approve the edit to src/greet.mjs",
    "  greet() drops the comma and the exclamation mark. The fix is one line, and it needs your approval.",
    "> /mode auto-edit",
    "  mode: auto-edit (file edits auto-approved; delete & shell still ask)",
    "> Apply the fix.",
    "  edit_file src/greet.mjs: ok",
    '  shell node test.mjs: exit 0, PASS greet("Ada") = Hello, Ada!',
    '  Fixed: greet("Ada") now returns "Hello, Ada!" and node test.mjs passes.'
  ]);
  // The model read the refusal as the tool's result, and was told not to reach the file another way.
  const afterDecline = lanesAsked("test.mjs fails. Fix src/greet.mjs and run the test.")[3]!;
  const refusal = afterDecline.messages.find((m) => m.role === "tool" && m.text.includes('"approval":"rejected"'));
  assert.ok(refusal !== undefined);
  assert.ok(afterDecline.messages.some((m) => m.role === "system" && m.text.includes("approval boundary")));
  assert.equal(readFileSync(join(run.project, "src", "greet.mjs"), "utf8"), "export const greet = (name) => `Hello, ${name}!`;\n");
});

test("step 4: the remember tool and the chat's learning capture each store a project record", () => {
  assert.deepEqual(describeStep(4, run), [
    "> Remember: run node test.mjs before you call a change done.",
    '  remember "In this project, run node test.mjs before you call a change done.": ok',
    "  Noted. I will run node test.mjs before I call a change done.",
    "> /memory search node test.mjs",
    "  project memory: In this project, run node test.mjs before you call a change done.",
    "  learned convention: Remember: run node test.mjs before you call a change done."
  ]);
});

test("step 5: a background researcher runs read-only and leaves an artifact", () => {
  assert.deepEqual(describeStep(5, run), [
    "> /background researcher list what src/greet.mjs exports",
    "  bg-1: researcher, read-only, running",
    "> /tasks",
    "  bg-1: researcher, done",
    "> /task bg-1",
    "  bg-1: researcher, done, artifact-only",
    "  result: src/greet.mjs exports one function, greet(name)."
  ]);
  for (const request of lanesAsked("list what src/greet.mjs exports")) {
    for (const name of WRITE_TOOLS) assert.ok(!request.tools.includes(name), `a researcher lane is offered no ${name}`);
  }
});

test("step 6: the task tree plans waves, runs researchers in parallel and a coder in a worktree", () => {
  assert.deepEqual(describeStep(6, run), [
    "> /task-tree run add a Usage section for greet() to README.md --route elastic",
    "  plan: 3 nodes in 2 waves, verified: false",
    "    wave 1: read-code (researcher), read-test (researcher)",
    "    wave 2: write-docs (coder)",
    "  started: bg-2 read-code (researcher, read-only)",
    "  started: bg-3 read-test (researcher, read-only)",
    "  waiting: write-docs (waiting on dependencies)",
    "> /tasks",
    "  bg-1: researcher, done",
    "  bg-2: researcher, done, node read-code",
    "  bg-3: researcher, done, node read-test",
    "> /task-tree drive --route elastic",
    "  started: bg-4 write-docs (coder, own git worktree)",
    "> /task bg-4",
    "  bg-4: coder, done, isolated-worktree",
    "  worktree diff: README.md | 4 ++++",
    "  result: Added a Usage section for greet() to README.md.",
    "> /merge-task bg-4",
    "  merge bg-4: main governed turn",
    "  edit_file README.md: ok",
    "  Applied the coder lane's change: README.md now has a Usage section for greet()."
  ]);
  // The planner is asked for JSON with no tools; the plan it returned is the one printed above.
  const [planner] = lanesAsked("Plan this Omega chat task");
  assert.deepEqual(planner!.tools, []);
  assert.equal(PLAN.nodes.length, 3);
  // The researcher lanes cannot write; the coder lane can, inside its own worktree.
  for (const key of ["Node read-code:", "Node read-test:"]) {
    for (const request of lanesAsked(key)) for (const name of WRITE_TOOLS) assert.ok(!request.tools.includes(name), `${key} ${name}`);
  }
  assert.ok(lanesAsked("Node write-docs:")[0]!.tools.includes("edit_file"));
  // The merge turn saw the worktree's diff, and applied it in the project through the approval gate.
  const merge = lanesAsked("Review this background-lane artifact")[0]!;
  const prompt = merge.messages.filter((m) => m.role === "user").pop()!.text;
  assert.match(prompt, /Isolated worktree:[\s\S]*\+## Usage/);
  assert.match(readFileSync(join(run.project, "README.md"), "utf8"), /^# greet\n\n## Usage\n/);
  // The coder lane's worktree stays on disk for merge review; the run cleans it up with the project.
  assert.ok(run.dirs.some((dir) => dir.includes(join("omega-chat-worktrees", ""))), "the worktree is cleaned up");
});

test("step 7: --continue restores the session, and project memory reaches the model", () => {
  assert.deepEqual(describeStep(7, run), [
    "$ omega chat --continue",
    "  resumed: 5 turns restored",
    "> What changed in this session?",
    "  I fixed greet() in src/greet.mjs, and a coder lane added a Usage section to README.md.",
    "> /history",
    "  history: 6 turns, 12 messages",
    "> /route last",
    "  route: auto (auto)",
    "  task-tree: expected no; called no",
    "memory the model was shown: In this project, run node test.mjs before you call a change done.",
    "$ git status --short",
    "  M README.md",
    "  M src/greet.mjs"
  ]);
  // The restored transcript is part of what the model is shown.
  const last = run.requests[run.requests.length - 1]!;
  assert.ok(last.messages.some((m) => m.role === "user" && m.text === "Apply the fix."));
  assert.equal(stepLines(7).length, 3);
});

test("session.ts main() prints every step, then the project it leaves for review", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const whole = await sessionMain("");
  try {
    const printed = log.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(printed[0], "step 1");
    assert.deepEqual(printed.slice(1, 1 + describeStep(1, whole).length), describeStep(1, whole));
    assert.equal(printed.filter((line) => /^step \d$/.test(line)).length, STEPS.length);
    assert.equal(printed[printed.length - 1], `project left for review: ${whole.project}`);
    assert.equal(whole.gitStatus, run.gitStatus, "the same lines leave the same changes");
  } finally {
    cleanUp(whole);
  }
});

test("checkpoint.ts prints one step from a fresh run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await checkpoint(2);
  assert.deepEqual(lines, describeStep(2, run));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("the scripted model answers the runtime's checks, then follows the script turn by turn", () => {
  const msg = (role: string, text: string): ChatMessage => ({ role, text, toolCalls: [] });
  assert.equal(replyFor([msg("user", "Reply with VERDICT: CORRECT | VERDICT: WRONG")]).step.text, "VERDICT: CORRECT");
  assert.equal(replyFor([msg("user", "You are a metacognitive monitor for an AI agent.")]).step.text, CHECKS[1]![1]);
  assert.equal(replyFor([msg("user", "something else")]).step.text, NO_REPLY);
  const first = replyFor([msg("user", "Apply the fix.")]);
  assert.equal(first.step.calls?.[0]?.name, "edit_file");
  const second = replyFor([msg("user", "Apply the fix."), msg("assistant", ""), msg("tool", "{}")]);
  assert.equal(second.step.calls?.[0]?.name, "shell");
});

test("scripted-model.ts, run directly, serves on the port it is given and prints the command", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const model = await serveScriptedModel(0);
  try {
    assert.match(model.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(log.mock.calls[1]!.arguments[0], `  OMEGA_MODEL_BASE_URL=${model.baseUrl} omega chat --backend gateway`);
  } finally {
    await model.close();
  }
});

test("OMEGA_LIVE_MODEL picks the chat backend and model", () => {
  assert.deepEqual(liveBackend("anthropic:claude-sonnet-4-6"), ["--backend", "anthropic", "--model", "claude-sonnet-4-6"]);
  assert.deepEqual(liveBackend("vertex:gemini-3.5-flash"), ["--backend", "vertex", "--model", "gemini-3.5-flash"]);
  assert.deepEqual(liveBackend("openrouter:qwen/qwen3-coder"), ["--backend", "openrouter", "--model", "qwen/qwen3-coder"]);
  assert.deepEqual(liveBackend("openai"), ["--backend", "openai"], "a bare backend keeps its default model");
  assert.equal(liveBackend(""), null);
  assert.equal(liveBackend(undefined), null);
  assert.throws(() => liveBackend("anthropic:"), /not vendor or vendor:model/);
});

test("chat.ts main(): one echo turn through the driver", async () => {
  const session = await echoTurn();
  assert.equal(session.exitCode, 0);
  assert.equal(session.lines[0]!.records[0]!.content, "Echo: hello");
});

test("a chat that refuses to start fails the driver at once, naming why, instead of waiting for the timeout", async () => {
  const home = tempDir("omega-terminal-agent-home-");
  const parent = tempDir("omega-terminal-agent-");
  const started = Date.now();
  try {
    await assert.rejects(
      runChat(["hello"], { cwd: createProject(parent, home), home, args: ["--backend", "openai", "--model", "no-such-model-xyz"], timeoutMs: 600_000 }),
      /refused to start/
    );
    assert.ok(Date.now() - started < 60_000, "it must not wait for the 10 minute deadline");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});
