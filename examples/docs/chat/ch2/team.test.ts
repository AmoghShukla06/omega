// "A team works a task inside chat": the scripted model plays every member, and the test checks what
// the real chat did with them: the plan and its waves, a read-only researcher lane, a coder lane in its
// own git worktree, a reviewer lane that reads the coder's receipt, the merge through the approval
// gate, and a tree that completes without claiming verification. The second test runs the same
// session without `/mode auto-edit`: every file write is refused, and nothing lands.
import assert from "node:assert/strict";
import { test } from "node:test";
import { at, type ChatRecord } from "./chat-driver.ts";
import { CONTRIBUTING, PLAN, describe, liveChatArgs, main, sessionLines } from "./team.ts";

interface Task {
  id: string;
  agent: string;
  status: string;
  result?: string;
  executionReceipt?: { tools?: { name: string; ok: boolean; reason?: string }[] };
  artifact?: { scope?: string; worktree?: { branch?: string; path?: string } };
  origin?: { node?: { id?: string } };
}

const record = (run: Awaited<ReturnType<typeof main>>, line: string): ChatRecord => {
  const entry =
    run.transcript.find((candidate) => candidate.line === line) ??
    run.transcript.find((candidate) => candidate.line.startsWith(`${line} `));
  assert.ok(entry, `the session sent ${line}`);
  return entry.records[entry.records.length - 1]!;
};

test("a team plans, splits and merges the task; the tree completes without claiming verification", async () => {
  const run = await main();

  // Every model call the chat made, in order: the planner, three lanes, then the merge turn.
  assert.deepEqual(run.rules, [
    "planner",
    "researcher reads package.json",
    "researcher reports",
    "coder writes in its worktree",
    "coder reports",
    "reviewer reads package.json",
    "reviewer inspects the coder lane",
    "reviewer reports",
    "main agent applies the merge",
    "main agent reports the merge"
  ]);

  const tree = at(record(run, "/task-tree run"), "taskTree.result") as Record<string, unknown>;
  assert.deepEqual(at(tree, "dispatch.waves"), [["survey"], ["draft"], ["check"]]);
  assert.deepEqual((at(tree, "dispatch.nodes") as { id: string }[]).map((node) => node.id), PLAN.nodes.map((node) => node.id));
  assert.equal(tree["stopReason"], "drive_merge_pending");
  assert.equal(tree["verified"], false);
  const states = (at(tree, "drive.finalStatus.nodes") as { id: string; state: string }[]).map((node) => [node.id, node.state]);
  assert.deepEqual(states, [["survey", "done"], ["draft", "merge_pending"], ["check", "done"]]);

  const tasks = at(record(run, "/tasks"), "tasks") as Task[];
  // `/tasks` puts the lane that waits for a merge first.
  const [draft, survey, check] = tasks;
  assert.deepEqual(tasks.map((task) => [task.id, task.agent, task.origin?.node?.id]), [
    ["bg-2", "coder", "draft"],
    ["bg-1", "researcher", "survey"],
    ["bg-3", "researcher", "check"]
  ]);
  assert.equal(survey!.artifact?.scope, "read-only");
  assert.deepEqual(survey!.executionReceipt?.tools, [{ name: "file_read", ok: true }]);
  assert.match(draft!.artifact?.worktree?.branch ?? "", /^omega\/chat\/chat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/bg-2-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "the coder works on its own branch");
  assert.deepEqual(draft!.executionReceipt?.tools, [{ name: "file_write", ok: true }]);
  assert.deepEqual(check!.executionReceipt?.tools?.map((tool) => tool.name), ["file_read", "inspect_background_tasks"]);
  assert.match(check!.result ?? "", /matches package\.json\. It is not merged yet/);

  const merge = record(run, "/merge-task");
  assert.deepEqual((merge["toolResults"] as { name: string; ok: boolean }[]).map((result) => [result.name, result.ok]), [["file_write", true]]);
  assert.equal(run.contributing, CONTRIBUTING, "the merge put the file in the project");

  const status = at(record(run, "/task-tree"), "taskTree") as { complete: boolean; verified: boolean };
  assert.equal(status.complete, true);
  assert.equal(status.verified, false, "the chat's task tree never claims verification");
  const diff = record(run, "/diff")["diff"] as { path: string; isNew: boolean }[];
  assert.deepEqual(diff.map((entry) => [entry.path, entry.isNew]), [["CONTRIBUTING.md", true]]);

  assert.deepEqual(describe(run), [
    "/mode auto-edit: auto-edit — file edits auto-approved; delete & shell still ask",
    "/task-tree run: 3 nodes, waves survey -> draft -> check",
    "  survey researcher researcher lane done          bg-1",
    "  draft  coder      coder lane      merge_pending bg-2",
    "  check  reviewer   researcher lane done          bg-3",
    "  stopped: drive_merge_pending; verified: false",
    "/tasks: bg-2 coder done (worktree omega/chat/<session>/bg-2-<uuid>): file_write ok",
    "/tasks: bg-1 researcher done (read-only): file_read ok",
    "/tasks: bg-3 researcher done (read-only): file_read ok, inspect_background_tasks ok",
    "  said: bg-2 names `npm test`, which matches package.json. It is not merged yet: run /merge-task bg-2.",
    "/merge-task bg-2: main agent ran file_write ok",
    "  said: Applied CONTRIBUTING.md from bg-2. It tells contributors to run `npm test`.",
    "/task-tree drive: survey done, draft done, check done; complete: true",
    "/task-tree: 3 of 3 nodes done; complete: true; verified: false",
    "/diff: CONTRIBUTING.md (new, 4 lines added)"
  ]);
});

test("without /mode auto-edit a headless session refuses every file write, in the lane and in the merge", async () => {
  const run = await main({ lines: sessionLines().filter((line) => !line.startsWith("/mode")) });
  const draft = (at(record(run, "/tasks"), "tasks") as Task[]).find((task) => task.id === "bg-2")!;
  assert.deepEqual(draft.executionReceipt?.tools, [{ name: "file_write", ok: false, reason: "approval" }]);
  assert.match(draft.result ?? "", /refused/);
  const merge = record(run, "/merge-task");
  assert.deepEqual((merge["toolResults"] as { name: string; ok: boolean }[]).map((result) => [result.name, result.ok]), [["file_write", false]]);
  assert.equal(run.contributing, undefined, "nothing reached the project");
});

test("OMEGA_LIVE_MODEL=<vendor:model> becomes the chat's --model flag", () => {
  assert.deepEqual(liveChatArgs("anthropic:claude-sonnet-4-6"), ["--model", "anthropic/claude-sonnet-4-6"]);
  assert.deepEqual(liveChatArgs("openrouter:qwen/qwen3-coder"), ["--model", "openrouter/qwen/qwen3-coder"]);
  assert.deepEqual(liveChatArgs("vertex:gemini-3.5-flash"), ["--backend", "vertex", "--model", "gemini-3.5-flash"]);
  assert.throws(() => liveChatArgs("gpt-4o-mini"), /<vendor:model>/);
});
