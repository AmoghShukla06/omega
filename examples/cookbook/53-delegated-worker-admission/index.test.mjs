// Keyless test for cookbook 53. Run: node --test examples/cookbook/53-delegated-worker-admission/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { parseOmegaCodeWorkerAdapterKitResult } from "@future-agi/omega-code-worker-adapter";
import {
  CHECK,
  STORES,
  TASK,
  TRIAL_TASK,
  WORKER,
  admitWorker,
  createProject,
  deliver,
  git,
  omega,
  review,
  runJob,
  writeManifest
} from "./index.mjs";
import { readStoreFileSync } from "../../../scripts/lib/store-text.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1. (This recipe calls no model.)
delete process.env.OMEGA_LIVE_VERTEX;

const GATE_IDS = [
  "manifest",
  "lane_policy",
  "redaction",
  "delegated_work_execution",
  "worker_pool_receipt",
  "worker_pool_eval",
  "no_forbidden_substrings"
];
const recordRef = (record) => `omega://delegated-work-artifact-records/${record.id}`;
// The run stores are encrypted at rest; the CLI children made their key under their own HOME (index.mjs childEnv).
const readText = (project, path) => readStoreFileSync(join(project.dir, path), { HOME: join(project.dir, ".home") });
const readStore = (project, path) => JSON.parse(readText(project, path));

// One project is admitted once; the work-loop test then uses the same project and kit.
let project;
let admission;
before(() => {
  project = createProject();
  writeManifest(project);
  admission = admitWorker(project);
});

test("admission runs the worker once through a mailbox and passes all seven gates", () => {
  const { exitCode, kit, result } = admission;
  assert.equal(exitCode, 0);
  assert.equal(kit.status, "passed");
  assert.equal(kit.ready, true);
  assert.deepEqual(kit.gates.map((gate) => [gate.id, gate.status]), GATE_IDS.map((id) => [id, "passed"]));

  // The manifest the kit admitted is the one the recipe wrote, with the code-worker defaults filled in.
  assert.equal(kit.manifest.command, "/bin/sh");
  assert.deepEqual(kit.manifest.args, [WORKER]);
  assert.equal(kit.manifest.runtimeKind, "code_worker");
  assert.equal(kit.manifest.taskDelivery, "stdin");
  assert.deepEqual(kit.manifest.roles, ["implementer"]);
  assert.deepEqual(kit.manifest.capabilityRefs, ["code_edit", "shell"]);
  assert.deepEqual(kit.lanePolicy.requiredEvidence, [
    "omega-delegated-work-session/v0",
    "omega-delegated-worker-supervisor-pool/v0",
    "omega-delegated-worker-supervisor-pool-eval/v0"
  ]);

  // --out wrote the same kit to disk, and it parses as an omega-code-worker-adapter-kit/v0 result.
  const onDisk = parseOmegaCodeWorkerAdapterKitResult(JSON.parse(readText(project, "kit.json")));
  assert.equal(onDisk.kitId, kit.kitId);
  assert.equal(onDisk.fingerprint, kit.fingerprint);

  // The evidence behind the gates: one succeeded worker session, a ready pool receipt, a passed eval.
  const [workerRecord] = result.workerRecords;
  assert.deepEqual(result.workerRecords.map((record) => [record.kind, record.status]), [["delegated_work_session", "succeeded"]]);
  assert.equal(result.poolRecord.status, "ready");
  assert.equal(result.poolEvalRecord.status, "passed");
  assert.deepEqual(kit.evidence.delegatedWorkRecordIds, [workerRecord.id]);
  assert.equal(kit.evidence.workerPoolRecordId, result.poolRecord.id);
  assert.equal(kit.evidence.workerPoolEvalRecordId, result.poolEvalRecord.id);

  // The trial task went through the mailbox, and the delivery was acknowledged with the worker's record.
  const { deliveries } = readStore(project, STORES.mailboxes);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].status, "acknowledged");
  assert.equal(deliveries[0].acknowledgement.status, "handled");
  assert.ok(deliveries[0].acknowledgement.evidenceRefs.includes(recordRef(workerRecord)));

  // The worker read the task on stdin, wrapped in the mailbox objective, and changed no file.
  const [trial] = readStore(project, STORES.subagentSessions).sessions;
  assert.match(trial.result.stdout, /^worker got: Mailbox objective: Admit code worker adapter worker-adapter-/);
  assert.ok(trial.result.stdout.includes(TRIAL_TASK));
  assert.match(trial.result.stdout, /^worker: no file changes for this task$/m);
  assert.equal(git(project, ["status", "--porcelain"]), "");

  // The raw output stays in the subagent session store; the delegated-work store keeps refs and sizes.
  assert.ok(readText(project, STORES.subagentSessions).includes("worker got:"));
  assert.ok(!readText(project, STORES.delegatedWork).includes("worker got:"));
});

test("the work loop: run, check, review, merge, rest, and the release gate reaches consolidated", () => {
  const loop = deliver(project, admission.kit);

  // The worker got the task on stdin and edited the repository.
  assert.equal(loop.job.exitCode, 0);
  assert.equal(loop.job.session.status, "succeeded");
  assert.equal(readFileSync(join(project.repo, "greet.sh"), "utf8"), 'echo "Hello, $1"\n');
  const job = readStore(project, STORES.subagentSessions).sessions.at(-1);
  assert.equal(job.result.stdout, `worker got: ${TASK}\nworker: replaced Helo with Hello in greet.sh\n`);

  // --capture-patch recorded exactly that change against the seed commit, and linked it to the session.
  const patchRef = recordRef(loop.job.patch);
  const capture = loop.job.patch.artifact;
  assert.deepEqual(capture.files, [{ path: "greet.sh", changeKind: "modified", insertions: 1, deletions: 1, binary: false }]);
  assert.equal(capture.baseRef, project.seed);
  assert.match(capture.diff, /^-echo "Helo, \$1"$/m);
  assert.match(capture.diff, /^\+echo "Hello, \$1"$/m);
  assert.deepEqual(loop.job.session.artifact.patchRefs, [patchRef]);

  // The lead ran the check itself, and the review recorded it. The review carries the patch ref.
  assert.deepEqual(loop.check, { command: CHECK.command, output: "Hello, World", status: "passed" });
  assert.equal(loop.reviewed.exitCode, 0);
  assert.equal(loop.reviewed.record.status, "approved");
  assert.deepEqual(loop.reviewed.record.artifact.commands, [{ cmd: CHECK.command, status: "passed", artifactRefs: [] }]);
  assert.deepEqual(loop.reviewed.record.artifact.patchRefs, [patchRef]);

  // The merge accepted the patch and named the commit to roll back to.
  assert.equal(loop.merged.exitCode, 0);
  assert.equal(loop.merged.record.status, "merged");
  assert.deepEqual(loop.merged.record.artifact.acceptedPatchRefs, [patchRef]);
  assert.deepEqual(loop.merged.record.artifact.rejectedPatchRefs, []);
  assert.deepEqual(loop.merged.record.artifact.rollbackRefs, [`git:${project.seed}`]);

  // Before the rest cycle the gate stops at "merged" and --check exits 1.
  assert.equal(loop.gateBeforeRest.exitCode, 1);
  assert.equal(loop.gateBeforeRest.gate.stage, "merged");
  assert.deepEqual(loop.gateBeforeRest.gate.requiredStages, ["reviewed", "merged", "consolidated"]);

  // The rest cycle archived the worker's transcript ref and bound the lesson, so it is ready.
  assert.equal(loop.rested.exitCode, 0);
  assert.equal(loop.rested.record.status, "ready");
  assert.deepEqual(loop.rested.record.artifact.archivedTranscriptRefs, [`omega://subagent-sessions/${job.id}/replay`]);
  assert.deepEqual(loop.rested.record.artifact.learningArtifactRefs, ["lesson:greet-sh-needs-a-test"]);

  // With all three records the gate is consolidated, and --check exits 0.
  assert.equal(loop.gate.exitCode, 0);
  assert.equal(loop.gate.gate.stage, "consolidated");
  assert.deepEqual(loop.gate.gate.history.map((entry) => [entry.kind, entry.to]), [
    ["enqueue_review", "review_pending"],
    ["record_review", "reviewed"],
    ["enqueue_merge", "merge_pending"],
    ["record_merge", "merged"],
    ["record_consolidation", "consolidated"]
  ]);

  // Every step left a record in the local delegated-work store, in order.
  const listed = omega(project, ["delegated-work", "list", "--json"]);
  assert.equal(listed.status, 0);
  assert.deepEqual(listed.json.records.map((record) => `${record.kind}:${record.status}`), [
    "delegated_work_session:succeeded",
    "worker_supervisor_pool_receipt:ready",
    "worker_supervisor_pool_eval:passed",
    "delegated_work_session:succeeded",
    "worker_patch_capture:captured",
    "code_review_receipt:approved",
    "merge_reconciliation_receipt:merged",
    "code_worker_patch_release_gate:merged",
    "rest_cycle_consolidation:ready",
    "code_worker_patch_release_gate:consolidated"
  ]);

  // With --no-run-commands, review records a command without running it. Given no --review-command-status,
  // the command is recorded as not_run, not passed (fix W-011). The review is still approved: only a failed command blocks.
  const unstated = omega(project, ["delegated-work", "review", loop.job.session.id, "--review-command", CHECK.command, "--no-run-commands", "--json"]);
  assert.equal(unstated.status, 0);
  assert.equal(unstated.json.record.status, "approved");
  assert.deepEqual(unstated.json.record.artifact.commands, [{ cmd: CHECK.command, status: "not_run", artifactRefs: [] }]);
});

test("a sloppy fix fails the lead's check: the review asks for changes, the merge is blocked, the gate rejects the patch", () => {
  const sloppy = createProject();
  const loop = deliver(sloppy, admission.kit, { env: ["WORKER_FIX=Hallo"] });

  // The worker exits 0 and its patch is captured: a clean exit says nothing about the fix.
  assert.equal(loop.job.exitCode, 0);
  assert.equal(loop.job.session.status, "succeeded");
  assert.equal(loop.job.patch.artifact.files[0].path, "greet.sh");
  assert.deepEqual(loop.check, { command: CHECK.command, output: "Hallo, World", status: "failed" });

  assert.equal(loop.reviewed.exitCode, 1);
  assert.equal(loop.reviewed.record.status, "changes_requested");
  assert.equal(loop.reviewed.record.artifact.risk, "critical");
  assert.deepEqual(loop.reviewed.record.artifact.requiredChanges, [`${CHECK.command} printed "Hallo, World", expected "Hello, World"`]);

  const patchRef = recordRef(loop.job.patch);
  assert.equal(loop.merged.exitCode, 1);
  assert.equal(loop.merged.record.status, "blocked");
  assert.deepEqual(loop.merged.record.artifact.acceptedPatchRefs, []);
  assert.deepEqual(loop.merged.record.artifact.rejectedPatchRefs, [patchRef]);

  assert.equal(loop.gate.exitCode, 1);
  assert.equal(loop.gate.gate.stage, "rejected");
  assert.equal(loop.gateBeforeRest, undefined);
  assert.equal(loop.rested, undefined);
});

test("a worker that exits non-zero fails admission on the pool receipt and pool eval gates", () => {
  const crashing = createProject();
  writeManifest(crashing);
  // WORKER_EXIT reaches worker.sh because admitWorker passes it with --pass-env.
  const failed = admitWorker(crashing, { env: { WORKER_EXIT: "3" } });

  assert.equal(failed.exitCode, 1);
  assert.equal(failed.kit.status, "failed");
  assert.equal(failed.kit.ready, false);
  assert.deepEqual(
    failed.kit.gates.filter((gate) => gate.status !== "passed").map((gate) => [gate.id, gate.status, gate.summary]),
    [
      ["worker_pool_receipt", "failed", "Worker supervisor pool status is degraded."],
      ["worker_pool_eval", "failed", "Worker supervisor pool eval status is failed."]
    ]
  );
  // delegated_work_execution only asks that a session record exists, so it passes for a failed run.
  const [failedSession] = failed.result.workerRecords;
  assert.equal(failedSession.status, "failed");
  assert.equal(failed.kit.gates.find((gate) => gate.id === "delegated_work_execution").status, "passed");

  // The lead will not hand this worker any work.
  assert.throws(() => runJob(crashing, failed.kit), /is not admitted \(kit status failed\)/);

  // The CLI's review reads the session's status: with no findings, a failed session still gets
  // changes_requested, and --check exits 1 (fix W-010). A merge against that review is blocked.
  const unguarded = omega(crashing, ["delegated-work", "review", failedSession.id, "--check", "--json"]);
  assert.equal(unguarded.status, 1);
  assert.equal(unguarded.json.record.status, "changes_requested");
  assert.equal(unguarded.json.record.artifact.requiredChanges.length, 1);
  assert.match(unguarded.json.record.artifact.requiredChanges[0], /^worker session \S+ ended failed$/);
  const blocked = omega(crashing, [
    "delegated-work", "merge", failedSession.id,
    "--review-record-id", unguarded.json.record.id,
    "--integrator-id", "agent:lead",
    "--check",
    "--json"
  ]);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.json.record.status, "blocked");
  // The recipe's review() adds its own finding for the failed session, next to the CLI's line.
  const guarded = review(crashing, failedSession, { command: CHECK.command, output: CHECK.expected, status: "passed" });
  assert.equal(guarded.exitCode, 1);
  assert.equal(guarded.record.status, "changes_requested");
  assert.equal(guarded.record.artifact.requiredChanges[0], "the worker session ended failed");
  assert.match(guarded.record.artifact.requiredChanges[1], /^worker session \S+ ended failed$/);
  assert.equal(guarded.record.artifact.requiredChanges.length, 2);
});

test("a secret in the manifest's arguments is refused before anything is saved or run", () => {
  const leaky = createProject();
  const secret = "sk-cookbook-not-a-real-key";
  writeManifest(leaky, { args: [WORKER, "--api-key", secret], file: "leaky.manifest.json" });
  // Called directly rather than through admitWorker(): the refusal prints no JSON and no kit.
  const refused = omega(leaky, [
    "delegated-work", "code-worker-admit", "leaky.manifest.json",
    "--task", TRIAL_TASK,
    "--cwd", leaky.repo,
    "--redaction-secret", secret,
    "--out", "kit.json",
    "--json"
  ]);

  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /Adapter manifest contains a redaction secret; nothing was saved \(1 --redaction-secret\/--forbidden-substring value appears in the adapter manifest; remove it from the manifest\)\./);
  assert.ok(!refused.stderr.includes(secret), "the message never repeats the secret");
  // The manifest is checked before the adapter is saved, before any mailbox session, and before the
  // worker runs (fix W-019): no store file and no kit file exists.
  for (const path of [...Object.values(STORES), "kit.json"]) {
    assert.equal(existsSync(join(leaky.dir, path)), false, `${path} was written`);
  }
});

test("node examples/cookbook/53-delegated-worker-admission/index.mjs admits the worker and consolidates the patch", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  // The program hands WORKER_EXIT on when the shell sets it (see the next test); WORKER_FIX is dropped as a precaution.
  delete env.WORKER_EXIT;
  delete env.WORKER_FIX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^admission: passed \(exit 0\)$/m);
  for (const id of GATE_IDS) assert.match(run.stdout, new RegExp(`^  ${id}: passed$`, "m"));
  assert.match(run.stdout, /^run: succeeded, patch greet\.sh \+1 -1$/m);
  assert.match(run.stdout, /^check: sh greet\.sh World -> Hello, World \(passed\)$/m);
  assert.match(run.stdout, /^release gate before rest: merged \(exit 1\)$/m);
  assert.match(run.stdout, /^release gate: consolidated \(exit 0\)$/m);
});

test("README 'Try this': WORKER_EXIT=3 set in the shell fails admission on exactly the pool gates, and runJob refuses the worker", () => {
  const env = { ...process.env, WORKER_EXIT: "3" };
  delete env.OMEGA_LIVE_VERTEX;
  delete env.WORKER_FIX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.notEqual(run.status, 0, run.stdout);
  assert.match(run.stdout, /^admission: failed \(exit 1\)$/m);
  const gates = Object.fromEntries([...run.stdout.matchAll(/^  (\w+): (\w+)$/gm)].map((match) => [match[1], match[2]]));
  assert.deepEqual(gates, Object.fromEntries(GATE_IDS.map((id) => [id, id === "worker_pool_receipt" || id === "worker_pool_eval" ? "failed" : "passed"])));
  assert.match(run.stderr, /Worker \S+ is not admitted \(kit status failed\)\./);
  // runJob throws before any real work starts: no run, check, review or merge line.
  assert.doesNotMatch(run.stdout, /^(run|check|review|merge): /m);
});
