// Each fix on the Societies and subagents page, run with no API key: the failure is gone, and the fix
// does what the page says.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDelegateSocietyTool, createProviderFromModel, defineHarness } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../../../_shared/models.ts";
import { workerErrors } from "./find-worker-errors.ts";
import { main as delegate } from "./fix-delegate.ts";
import { main as roster } from "./fix-roster.ts";
import { main as subagent } from "./fix-subagent.ts";
import { main as termination } from "./fix-termination.ts";
import { main as worker } from "./fix-worker.ts";
import { refusedSociety } from "./what-you-see.ts";

function dir(t: { after: (fn: () => void) => void }): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "omega-hl2-societies-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const MEMBER_REPLIES = [
  replyExchange(MODELS.openai, { id: "01", text: "SQLite allows one writer at a time; WAL lets readers continue." }),
  replyExchange(MODELS.openai, { id: "02", text: "Both facts are supported by the SQLite documentation." })
];

test("fix-roster: starting the assignment first lets complete() record it", async (t) => {
  const root = dir(t);
  const harness = await defineHarness({ name: "release-desk", rootDir: join(root, "state"), sandboxOptions: { baseDir: root }, sandbox: "local" }).start();
  t.after(() => harness.stop());
  const ledger = roster(harness);
  assert.ok(ledger.includes("complete"), ledger.join(", "));
});

test("fix-worker: with a worker the members run and the artifacts are their answers", async () => {
  const { result, requests } = await withReplay({ exchanges: MEMBER_REPLIES }, worker);
  assert.equal(requests.length, 2);
  assert.equal(result.status, "completed");
  assert.doesNotMatch(result.artifact, /^artifact:/m);
  assert.match(result.artifact, /one writer at a time/);
});

test("find-worker-errors: names the subtask, the member and the key error", async () => {
  const { result, requests } = await refusedSociety();
  assert.equal(result.status, "failed");
  assert.equal(requests.length, 1, "the review depends on the research, so only the research called the model");
  const errors = workerErrors(result);
  assert.equal(errors.length, 1);
  assert.ok(errors[0]!.startsWith('worker-error:research:ana:No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.'), errors[0]);
});

test("fix-termination: generous limits let both members finish, and nothing terminated the run", async () => {
  const { result } = await withReplay({ exchanges: MEMBER_REPLIES }, termination);
  assert.equal(result.status, "completed");
  assert.equal(result.terminatedBy, undefined);
});

test("fix-delegate: in-range values build the tool; each bound refuses the value just past it", () => {
  assert.equal(delegate(), "delegate_to_society");
  const workerProvider = createProviderFromModel("openai:gpt-4o-mini");
  assert.equal(createDelegateSocietyTool({ workerProvider, defaultDepth: 3, maxConcurrentSubtasks: 32 }).name, "delegate_to_society");
  assert.throws(() => createDelegateSocietyTool({ workerProvider, defaultDepth: 4 }), {
    name: "TypeError",
    message: "defaultDepth must be an integer from 0 to 3"
  });
  assert.throws(() => createDelegateSocietyTool({ workerProvider, maxConcurrentSubtasks: 0 }), {
    name: "TypeError",
    message: "maxConcurrentSubtasks must be a whole number of at least 1"
  }); assert.equal(createDelegateSocietyTool({ workerProvider, maxConcurrentSubtasks: 33 }).name, "delegate_to_society"); // no upper bound
});

test("fix-subagent: a program found by its full path succeeds and its output is returned", async (t) => {
  assert.equal(await subagent(dir(t)), "Review: add retry to upload()");
});

test("fix-subagent: a worker that fails throws its status, exit code and stderr instead of returning output", async (t) => {
  const missing = join(dir(t), "missing");
  await assert.rejects(subagent(missing), (error: Error) => {
    assert.equal(error.message, `reviewer failed (exit 1): No such file or directory: ${missing}`);
    return true;
  });
});
