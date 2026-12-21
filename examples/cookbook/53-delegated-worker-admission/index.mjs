/**
 * Cookbook 53: admit a third-party coding CLI as a delegated worker, then take its work through
 * review, merge and rest before a release gate lets the patch through.
 *
 * Phase 1 is admission. A manifest says what the worker is: its command, how it gets its task, its
 * role and capabilities. `omega delegated-work code-worker-admit` runs it once on a trial task
 * through a mailbox, writes a worker-pool receipt and an eval of that receipt, and scores the
 * evidence with seven gates. The kit result is `ready` only when all seven pass.
 *
 * Phase 2 is the work loop. The lead runs the admitted worker on a real task in a git repository
 * (`delegated-work run --capture-patch`), checks the result itself, and records a review, a merge
 * reconciliation and a rest-cycle consolidation. `delegated-work patch-release-gate --check` exits 0
 * only once the patch has all three.
 *
 * The worker is a /bin/sh script (worker.sh), so no model, no key and no network are involved, and
 * there is no live mode (OMEGA_LIVE_MODEL is ignored). Swap worker.sh for a real coding CLI to admit that instead.
 *
 *     node examples/cookbook/53-delegated-worker-admission/index.mjs
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOmegaCodeWorkerAdapterManifest } from "@future-agi/omega-code-worker-adapter";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
export const WORKER = fileURLToPath(new URL("./worker.sh", import.meta.url));
// The CLI's default store paths, relative to the directory it runs in (the project directory).
export const STORES = {
  delegatedWork: ".omega/delegated-work.json",
  subagentSessions: ".omega/subagent-sessions.json",
  adapters: ".omega/delegated-worker-adapters.json",
  mailboxes: ".omega/agent-mailboxes.json"
};
export const TRIAL_TASK = "Admission trial: say hello and change nothing.";
export const TASK = "Fix the typo in greet.sh: it prints Helo instead of Hello.";
export const CHECK = { command: "sh greet.sh World", expected: "Hello, World" };

// Every child process gets a private HOME and no update check, and none of your OMEGA_*, OTEL_* or
// GIT_* variables: trace export stays off, and git cannot be pointed at another repository.
function childEnv(project, extra = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMEGA_|OTEL_|GIT_)/.test(key)));
  return { ...inherited, HOME: join(project.dir, ".home"), OMEGA_NO_UPDATE_CHECK: "1", GIT_CONFIG_NOSYSTEM: "1", ...extra };
}

/** Run `omega <args>` in the project directory. Returns the exit code, the output and the parsed --json output. */
export function omega(project, args, { env } = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: project.dir,
    env: childEnv(project, env),
    encoding: "utf8",
    timeout: 60_000
  });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json };
}

function omegaJson(project, args, options) {
  const run = omega(project, args, options);
  if (run.json === undefined) {
    throw new Error(`omega ${args.slice(0, 2).join(" ")} exited ${run.status} without JSON: ${run.stderr.trim()}`);
  }
  return { exitCode: run.status, json: run.json };
}

/** Run git in the project's repository, with a fixed identity and no signing. */
export function git(project, args) {
  const run = spawnSync(
    "git",
    ["-c", "user.name=Cookbook", "-c", "user.email=cookbook@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd: project.repo, env: childEnv(project), encoding: "utf8" }
  );
  if (run.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${run.error?.message ?? run.stderr.trim()}`);
  }
  return run.stdout.trim();
}

// 1. The project: a git repository with one bug for the worker to fix, beside a directory for
//    Omega's stores. The CLI runs in the project directory; the worker runs in repo/.
export function createProject(dir = tempDir("omega-cookbook-53-")) {
  const project = { dir, repo: join(dir, "repo") };
  mkdirSync(join(dir, ".home"), { recursive: true });
  mkdirSync(project.repo, { recursive: true });
  writeFileSync(join(project.repo, "greet.sh"), 'echo "Helo, $1"\n');
  git(project, ["init", "-q"]);
  git(project, ["add", "greet.sh"]);
  git(project, ["commit", "-q", "-m", "Add greet.sh"]);
  return { ...project, seed: git(project, ["rev-parse", "HEAD"]) };
}

// 2. The manifest: what the worker is and how Omega talks to it. The code-worker defaults fill in
//    the rest: runtimeKind code_worker, single_command mode, the task on stdin, role implementer, and
//    an evidence contract that requires review, merge and rest.
export function writeManifest(project, { args = [WORKER], file = "worker.manifest.json" } = {}) {
  const manifest = createOmegaCodeWorkerAdapterManifest({
    name: "greet.sh fixer",
    command: "/bin/sh",
    args,
    capabilityRefs: ["code_edit", "shell"]
  });
  writeFileSync(join(project.dir, file), `${JSON.stringify(manifest, null, 2)}\n`);
  return { file, manifest };
}

// 3. Admission. One command saves the adapter, opens a mailbox session, delivers the trial task,
//    runs the worker under the subagent supervisor, writes a worker-pool receipt and its eval, and
//    scores the evidence with seven gates. It exits 0 only when every gate passes.
export function admitWorker(project, { manifestFile = "worker.manifest.json", redactionSecrets = [], env } = {}) {
  const { exitCode, json } = omegaJson(project, [
    "delegated-work", "code-worker-admit", manifestFile,
    "--task", TRIAL_TASK,
    "--cwd", project.repo,
    ...redactionSecrets.flatMap((secret) => ["--redaction-secret", secret]),
    // The worker starts from a minimal environment: hand it the variables set here by name.
    ...Object.keys(env ?? {}).flatMap((name) => ["--pass-env", name]),
    "--out", "kit.json",
    "--json"
  ], { env });
  return { exitCode, kit: json.kit, result: json };
}

// 4. The work run. Admission is evidence, not a lock: `delegated-work run` will run any command. So
//    the lead refuses a worker whose kit is not ready, then runs exactly the admitted command in the
//    repository. --capture-patch saves the git diff the worker left as its own record and links it
//    from the session record.
export function runJob(project, kit, { env = [] } = {}) {
  if (kit?.ready !== true) {
    throw new Error(`Worker ${kit?.adapterId ?? "(unknown)"} is not admitted (kit status ${kit?.status}).`);
  }
  const { exitCode, json } = omegaJson(project, [
    "delegated-work", "run",
    "--command", kit.manifest.command,
    ...kit.manifest.args.flatMap((arg) => ["--arg", arg]),
    "--task", TASK,
    "--cwd", project.repo,
    "--capture-patch",
    "--plan-id", "greet-fixes",
    "--work-item-id", "fix-greeting-typo",
    ...env.flatMap((entry) => ["--env", entry]),
    "--json"
  ]);
  return { exitCode, session: json.record, patch: json.patchCapture };
}

// 5. The lead's own check. `delegated-work review` and `merge` record the commands you name with the
//    status you give them; they never run them. So the lead runs the check and records the result.
export function checkGreeting(project) {
  const run = spawnSync("/bin/sh", ["greet.sh", "World"], { cwd: project.repo, encoding: "utf8" });
  const output = (run.stdout ?? "").trim();
  return { command: CHECK.command, output, status: run.status === 0 && output === CHECK.expected ? "passed" : "failed" };
}

// 6. Review. A worker session that did not succeed, or a failed check, becomes a blocking finding,
//    which makes the receipt changes_requested (and --check exit 1). The CLI also refuses a session
//    that ended failed on its own; the finding says so in the recipe's words and covers the check.
export function review(project, session, check) {
  const findings = [
    ...(session.status !== "succeeded" ? [`blocking: the worker session ended ${session.status}`] : []),
    ...(check.status === "failed" ? [`blocking: ${check.command} printed "${check.output}", expected "${CHECK.expected}"`] : [])
  ];
  const { exitCode, json } = omegaJson(project, [
    "delegated-work", "review", session.id,
    "--reviewer-id", "agent:reviewer",
    "--review-command", check.command,
    "--review-command-status", check.status,
    ...findings.flatMap((finding) => ["--finding", finding]),
    "--check",
    "--json"
  ]);
  return { exitCode, record: json.record };
}

// 7. Merge reconciliation: the integrator's decision, checked against the review. A blocking review
//    makes it blocked and moves the session's patch to rejectedPatchRefs. It applies and reverts
//    nothing; the worker already edited the working tree, and the rollback ref names the commit to
//    return to.
export function merge(project, session, reviewRecord, check) {
  const { exitCode, json } = omegaJson(project, [
    "delegated-work", "merge", session.id,
    "--review-record-id", reviewRecord.id,
    "--integrator-id", "agent:lead",
    "--merge-command", check.command,
    "--merge-command-status", check.status,
    "--rollback-ref", `git:${project.seed}`,
    "--check",
    "--json"
  ]);
  return { exitCode, record: json.record };
}

// 8. Rest cycle: archive the worker's transcript ref and bind what the loop taught. It is ready only
//    with a session (for the transcript ref) and at least one learning, memory, discovery or
//    context-pack ref; otherwise it is needs_review.
export function rest(project, session, reviewRecord, mergeRecord) {
  const { exitCode, json } = omegaJson(project, [
    "delegated-work", "rest", mergeRecord.id,
    "--session-record-id", session.id,
    "--review-record-id", reviewRecord.id,
    "--learning-artifact-ref", "lesson:greet-sh-needs-a-test",
    "--check",
    "--json"
  ]);
  return { exitCode, record: json.record };
}

// 9. The patch release gate replays the patch's review, merge and rest records into one stage and
//    saves the result. With --check it exits 0 only at "consolidated".
export function releaseGate(project, patch, { reviewRecord, mergeRecord, restRecord } = {}) {
  const { exitCode, json } = omegaJson(project, [
    "delegated-work", "patch-release-gate", patch.id,
    ...(reviewRecord ? ["--review-record-id", reviewRecord.id] : []),
    ...(mergeRecord ? ["--merge-record-id", mergeRecord.id] : []),
    ...(restRecord ? ["--rest-record-id", restRecord.id] : []),
    "--check",
    "--json"
  ]);
  return { exitCode, gate: json.record.artifact };
}

// 10. The whole loop for one task. A merge that is not "merged" ends it, and the gate records the
//     rejection. Otherwise the gate is asked once before the rest cycle and once after.
export function deliver(project, kit, { env } = {}) {
  const job = runJob(project, kit, { env });
  const check = checkGreeting(project);
  const reviewed = review(project, job.session, check);
  const merged = merge(project, job.session, reviewed.record, check);
  const records = { reviewRecord: reviewed.record, mergeRecord: merged.record };
  if (merged.record.status !== "merged") {
    return { job, check, reviewed, merged, gate: releaseGate(project, job.patch, records) };
  }
  const gateBeforeRest = releaseGate(project, job.patch, records);
  const rested = rest(project, job.session, reviewed.record, merged.record);
  const gate = releaseGate(project, job.patch, { ...records, restRecord: rested.record });
  return { job, check, reviewed, merged, gateBeforeRest, rested, gate };
}

if (isMain(import.meta.url)) {
  const project = createProject();
  writeManifest(project);
  // The worker starts from a minimal environment: hand it WORKER_EXIT by name when your shell sets it.
  const env = process.env.WORKER_EXIT === undefined ? undefined : { WORKER_EXIT: process.env.WORKER_EXIT };
  const admission = admitWorker(project, { env });
  console.log(`admission: ${admission.kit.status} (exit ${admission.exitCode})`);
  for (const gate of admission.kit.gates) console.log(`  ${gate.id}: ${gate.status}`);
  const loop = deliver(project, admission.kit);
  const files = loop.job.patch.artifact.files.map((file) => `${file.path} +${file.insertions} -${file.deletions}`).join(", ");
  console.log(`run: ${loop.job.session.status}, patch ${files}`);
  console.log(`check: ${loop.check.command} -> ${loop.check.output} (${loop.check.status})`);
  console.log(`review: ${loop.reviewed.record.status}`);
  console.log(`merge: ${loop.merged.record.status}`);
  console.log(`release gate before rest: ${loop.gateBeforeRest.gate.stage} (exit ${loop.gateBeforeRest.exitCode})`);
  console.log(`rest: ${loop.rested.record.status}`);
  console.log(`release gate: ${loop.gate.gate.stage} (exit ${loop.gate.exitCode})`);
  process.exitCode = loop.gate.exitCode;
}
