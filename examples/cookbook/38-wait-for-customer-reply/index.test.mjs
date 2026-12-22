// Keyless test for cookbook 38. Run: node --test examples/cookbook/38-wait-for-customer-reply/index.test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FileWorkflowRunStore, summarizeWorkflowRunLineage, workflowRunCheckpoint } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import {
  ASK_INSTRUCTIONS,
  CUSTOMER_REPLY,
  RESOLVE_INSTRUCTIONS,
  TICKET,
  createModel,
  deliverCustomerReply,
  startConversation,
  storePath
} from "./index.mjs";
import { readStoreJsonSync } from "../../../scripts/lib/store-text.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;
// The run stores are encrypted at rest. One random key for this file, inherited by the processes it starts
// (some with their own HOME), so they all open the same stores and nothing is written to the real Omega home.
process.env.OMEGA_STORE_KEY ??= randomBytes(32).toString("base64");

const RECIPE = fileURLToPath(new URL("./index.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
const QUESTION = "Could you send me your order number so I can trace the parcel?";
const REPLY = { text: CUSTOMER_REPLY, receivedAt: "2026-09-24T10:00:00.000Z" };
const RESOLUTION = "Thanks, I have opened a trace with the carrier for order 7731. You will get an update within one business day.";

const storedRecords = (dir) => readStoreJsonSync(storePath(dir));

test("process 1: the run parks at the wait node, and the store holds it as waiting", async () => {
  const dir = tempDir("omega-cookbook-38-");
  const model = createModel();
  const { record, question } = await startConversation({ dir, model });

  assert.equal(record.status, "waiting");
  assert.equal(question, QUESTION);
  assert.equal(model.calls, 1);
  assert.deepEqual(model.requests[0].messages.map((message) => [message.role, message.content]), [
    ["system", ASK_INSTRUCTIONS],
    ["user", TICKET.text]
  ]);

  // The waiting output names the node, its resume key and reason, and carries the question.
  assert.deepEqual(record.run.output, {
    waiting: { kind: "wait", nodeId: "reply", reason: "Waiting for the customer to answer.", resumeKey: "customer-reply", input: QUESTION }
  });
  assert.deepEqual(record.run.steps.map((step) => [step.nodeId, step.status]), [
    ["input", "succeeded"],
    ["ask", "succeeded"],
    ["reply", "waiting"]
  ]);
  const checkpoint = record.run.checkpoints.at(-1);
  assert.equal(checkpoint.phase, "waiting");
  assert.deepEqual(checkpoint.nextNodeIds, ["reply"]);

  // It is on disk: a different store instance (another process) reads the same record.
  const [stored] = storedRecords(dir);
  assert.equal(stored.id, record.id);
  assert.equal(stored.status, "waiting");
  assert.equal((await new FileWorkflowRunStore(storePath(dir)).get(record.id)).status, "waiting");
});

test("process 2: the reply resumes the same record, and the resolver sees the ticket, the question and the reply", async () => {
  const dir = tempDir("omega-cookbook-38-");
  const askModel = createModel();
  const { record: started } = await startConversation({ dir, model: askModel });

  const resolveModel = createModel();
  const saved = await deliverCustomerReply({ dir, runId: started.id, reply: REPLY, model: resolveModel });

  assert.equal(saved.id, started.id);
  assert.equal(saved.status, "succeeded");
  assert.deepEqual(saved.run.output, { ticket: "T-3001", question: QUESTION, reply: CUSTOMER_REPLY, resolution: RESOLUTION });

  // The asker ran once, in process 1. The resolver ran once, here, on the templated input.
  assert.equal(askModel.calls, 1);
  assert.equal(resolveModel.calls, 1);
  assert.deepEqual(resolveModel.requests[0].messages.map((message) => [message.role, message.content]), [
    ["system", RESOLVE_INSTRUCTIONS],
    ["user", `Ticket: ${TICKET.text}\nWe asked: ${QUESTION}\nCustomer replied: ${CUSTOMER_REPLY}`]
  ]);

  // The wait node ran twice: waiting in superstep 2, then resumed with the reply in superstep 3.
  assert.deepEqual(saved.run.steps.map((step) => [step.nodeId, step.superstep, step.status]), [
    ["input", 0, "succeeded"],
    ["ask", 1, "succeeded"],
    ["reply", 2, "waiting"],
    ["reply", 3, "succeeded"],
    ["resolve", 4, "succeeded"],
    ["final", 5, "succeeded"]
  ]);
  // The checkpoint history is kept whole: process 1's checkpoints through the wait, then the resumed
  // run's. Without previousCheckpoints the record would start at the waiting checkpoint.
  assert.deepEqual(saved.run.checkpoints.map((checkpoint) => [checkpoint.phase, checkpoint.superstep]), [
    ["after_superstep", 0],
    ["after_superstep", 1],
    ["waiting", 2],
    ["after_superstep", 3],
    ["after_superstep", 4],
    ["after_superstep", 5],
    ["finished", 5]
  ]);
  const resumedWait = saved.run.steps.find((step) => step.nodeId === "reply" && step.status === "succeeded");
  assert.deepEqual(resumedWait.output, { kind: "wait", nodeId: "reply", resumeKey: "customer-reply", resumed: true, value: REPLY, input: QUESTION });

  // One record in the store, continued in place, with a lineage entry for this resume.
  assert.deepEqual(storedRecords(dir).map((item) => [item.id, item.status]), [[started.id, "succeeded"]]);
  const lineage = summarizeWorkflowRunLineage(saved);
  assert.equal(lineage.continuationCount, 1);
  assert.equal(lineage.latestContinuation.source, "customer-reply");
  assert.equal(lineage.latestContinuation.status, "succeeded");
});

test("a second delivery of the reply is refused before any model call", async () => {
  const dir = tempDir("omega-cookbook-38-");
  const { record } = await startConversation({ dir });
  await deliverCustomerReply({ dir, runId: record.id, reply: REPLY });

  const duplicateModel = createModel();
  await assert.rejects(
    deliverCustomerReply({ dir, runId: record.id, reply: REPLY, model: duplicateModel }),
    /is succeeded, not waiting for a reply/
  );
  assert.equal(duplicateModel.calls, 0);
  assert.equal(summarizeWorkflowRunLineage(storedRecords(dir)[0]).continuationCount, 1);

  // Without the recipe's status check, "latest" on the finished run is refused as well (fix W-020).
  assert.throws(() => workflowRunCheckpoint(storedRecords(dir)[0], "latest"), {
    message: `Workflow run ${record.id} already succeeded; there is nothing to resume.`
  });
});

function omega(dir, args) {
  const env = { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.OMEGA_LIVE_VERTEX;
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8" });
}

test("the CLI lists the waiting run and answers it with resume --value-json; approve finds nothing, resume with no value waits again", async () => {
  const dir = tempDir("omega-cookbook-38-");
  const { record } = await startConversation({ dir });

  const list = omega(dir, ["workflow", "list", "--status", "waiting", "--run-store", storePath(dir), "--json"]);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).runs.map((run) => run.id), [record.id]);

  // A wait node is not an approval: the approval queue is empty and approve cannot target it.
  const approvals = omega(dir, ["workflow", "approvals", "--json"]);
  assert.deepEqual(JSON.parse(approvals.stdout).approvals, []);
  const approve = omega(dir, ["workflow", "approve", record.id, "--approval", "customer-reply"]);
  assert.equal(approve.status, 1);
  assert.match(approve.stdout, /^Workflow approval not found: .* approval=customer-reply$/m);

  // `resume` with no value gives the wait node nothing to return, so it parks again. Run it on a copy of the store.
  const copy = join(dir, "copy");
  mkdirSync(join(copy, ".omega"), { recursive: true });
  copyFileSync(storePath(dir), storePath(copy));
  const resume = omega(copy, ["workflow", "resume", record.id, "--json"]);
  assert.equal(resume.status, 0, resume.stderr);
  const resumed = JSON.parse(resume.stdout);
  assert.equal(resumed.run.status, "waiting");
  assert.deepEqual(resumed.run.output.waiting.resumeKey, "customer-reply");

  // `workflow list --status waiting` must not print a bare `Answer it: omega workflow resume ...` without `--spec`
  // when a remaining node needs an unloaded agent (`resolver`), and its printed hint must use `--value-json`
  // carrying `{"text":"<answer>"}` so filling in the printed hint preserves `output.reply`.
  const listText = omega(dir, ["workflow", "list", "--status", "waiting"]);
  assert.equal(listText.status, 0, listText.stderr);
  assert.doesNotMatch(listText.stdout, /Answer it: omega workflow resume /);
  const hintMatch = listText.stdout.match(/omega workflow resume\s+([^\n]+)/);
  assert.ok(hintMatch, `expected printed resume hint in:\n${listText.stdout}`);
  assert.match(hintMatch[1], /--value-json\s+'\{"text":"<answer>"\}'/);
  assert.match(hintMatch[1], /--spec\s+resolver\.agent\.json/);

  // Attempting to resume with a reply but without `--spec` is refused BEFORE claiming or mutating the run,
  // so the run stays `waiting` and the customer reply can still be delivered afterwards.
  const answered = join(dir, "answered");
  mkdirSync(join(answered, ".omega"), { recursive: true });
  copyFileSync(storePath(dir), storePath(answered));
  const missingSpec = omega(answered, ["workflow", "resume", record.id, "--resume-key", "customer-reply", "--value", CUSTOMER_REPLY]);
  assert.notEqual(missingSpec.status, 0);
  assert.match(missingSpec.stdout + missingSpec.stderr, /Agent resolver is not loaded.*--spec/s);
  assert.equal(storedRecords(answered)[0].status, "waiting");

  // Execute the EXACT printed hint (filled in with the customer reply and shipped resolver.agent.json) on a copy
  // and verify `output.reply === CUSTOMER_REPLY` (never null).
  const shippedResolverSpec = fileURLToPath(new URL("./resolver.agent.json", import.meta.url));
  const fromHint = join(dir, "from-hint");
  mkdirSync(join(fromHint, ".omega"), { recursive: true });
  copyFileSync(storePath(dir), storePath(fromHint));
  const hintValueJson = JSON.stringify({ text: CUSTOMER_REPLY });
  const filledHintArgs = [
    "workflow", "resume", record.id,
    "--resume-key", "customer-reply",
    "--value-json", hintMatch[1].includes('{"text":"<answer>"}') ? '{"text":"<answer>"}'.replace("<answer>", CUSTOMER_REPLY) : hintValueJson,
    "--spec", shippedResolverSpec,
    "--json"
  ];
  const hintRun = omega(fromHint, filledHintArgs);
  assert.equal(hintRun.status, 0, hintRun.stderr);
  const hintFinished = JSON.parse(hintRun.stdout).run;
  assert.equal(hintFinished.status, "succeeded");
  assert.equal(hintFinished.output.reply, CUSTOMER_REPLY);

  // `resume --value-json` answers the wait node under its resume key using the shipped `resolver.agent.json` spec.
  const answer = omega(answered, ["workflow", "resume", record.id, "--resume-key", "customer-reply", "--value-json", JSON.stringify({ text: CUSTOMER_REPLY }), "--spec", shippedResolverSpec, "--json"]);
  assert.equal(answer.status, 0, answer.stderr);
  const finished = JSON.parse(answer.stdout).run;
  assert.equal(finished.status, "succeeded");
  assert.equal(finished.output.reply, CUSTOMER_REPLY);
  assert.match(finished.output.resolution, /^Echo: Ticket: [^\n]+\nWe asked: [^\n]+\nCustomer replied: Sure, it is order 7731, shipped to Lisbon\.$/);
  assert.equal(storedRecords(answered)[0].status, "succeeded");
  // A second answer is refused: the run is no longer waiting.
  const again = omega(answered, ["workflow", "resume", record.id, "--value", CUSTOMER_REPLY]);
  assert.equal(again.status, 1);
  assert.match(again.stdout + again.stderr, /already succeeded; there is nothing to resume\./);

  // The original store was not touched by any of this.
  assert.equal(storedRecords(dir)[0].status, "waiting");
});

test("start and reply work as two separate commands against one directory", () => {
  const dir = tempDir("omega-cookbook-38-");
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const start = spawnSync(process.execPath, [RECIPE, "start", dir], { env, encoding: "utf8" });
  assert.equal(start.status, 0, start.stderr);
  assert.match(start.stdout, /^status: waiting$/m);
  assert.match(start.stdout, /^ask the customer: Could you send me your order number so I can trace the parcel\?$/m);
  const runId = /^run: (\S+)$/m.exec(start.stdout)[1];

  const reply = spawnSync(process.execPath, [RECIPE, "reply", dir, runId, CUSTOMER_REPLY], { env, encoding: "utf8" });
  assert.equal(reply.status, 0, reply.stderr);
  assert.match(reply.stdout, /^status: succeeded$/m);
  assert.equal(/^resolution: (.*)$/m.exec(reply.stdout)[1], RESOLUTION);
  assert.equal(storedRecords(dir)[0].status, "succeeded");

  const again = spawnSync(process.execPath, [RECIPE, "reply", dir, runId, CUSTOMER_REPLY], { env, encoding: "utf8" });
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /is succeeded, not waiting for a reply/);
});

test("node examples/cookbook/38-wait-for-customer-reply/index.mjs runs both steps, the reply in a child process", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [RECIPE], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^\[process 1\] run workflow_run_\S+ is waiting$/m);
  assert.match(run.stdout, /^\[process 2\] status: succeeded$/m);
  assert.match(run.stdout, /^\[process 2\] resolution: Thanks, I have opened a trace with the carrier for order 7731\./m);
  assert.match(run.stdout, /^\[store\] workflow_run_\S+ is succeeded after 1 continuation\(s\)$/m);
});
