// The release check on the commit's required CI: a new major needs it green, every other
// release only reports it. Run: node --test scripts/ci/publish/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_MAJOR } from "./guard.mjs";
import { REPO_ROOT } from "./lib.mjs";
import {
  gateRelease,
  judgeRuns,
  REQUIRED_WORKFLOWS,
  requiresGreenCi,
  verifyGreenChecks,
} from "./verify-green-checks.mjs";

const SHA = "690e66b2005bf23fa5cd532d5eeee2d3f3cb4cd6";
const ENV = { GH_TOKEN: "t", GITHUB_REPOSITORY: "future-agi/omega" };
const run = (
  name,
  status,
  conclusion,
  created_at = "2026-12-11T03:32:32Z",
  id = 1,
  extra = {},
) => ({
  id,
  name,
  status,
  conclusion,
  created_at,
  event: "push",
  head_repository: { full_name: "future-agi/omega" },
  html_url: `https://github.com/x/runs/${id}`,
  ...extra,
});
const green = () =>
  REQUIRED_WORKFLOWS.map((name, index) => run(name, "completed", "success", undefined, index + 1));
const fetchRuns = (...pages) => {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const next = pages.length > 1 ? pages.shift() : pages[0];
    if (typeof next === "number") return { ok: false, status: next, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ workflow_runs: next }) };
  };
  return { impl, calls };
};

test("v1.0.1's commit (three required workflows failed) is red; all required green passes", () => {
  const v101 = [
    run("Omega OSS CI", "completed", "failure", undefined, 48706558125),
    run("Version policy", "completed", "failure", undefined, 48706558101),
    run("Repository hygiene", "completed", "failure", undefined, 48706558093),
    run("gitleaks", "completed", "success", undefined, 48706558188),
  ];
  const red = judgeRuns(v101);
  assert.equal(red.state, "red");
  assert.equal(red.problems.length, 3);
  assert.match(red.problems[0], /Omega OSS CI run 48706558125 concluded failure/);
  assert.deepEqual(judgeRuns(green()), { state: "green", problems: [] });
});

test("cancelled, skipped or missing required runs are not green; unfinished or missing ones are pending", () => {
  const runs = green();
  runs[0] = run("Omega OSS CI", "completed", "cancelled");
  assert.equal(judgeRuns(runs).state, "red");
  runs[0] = run("Omega OSS CI", "completed", "skipped");
  assert.equal(judgeRuns(runs).state, "red");
  runs[0] = run("Omega OSS CI", "in_progress", null);
  assert.equal(judgeRuns(runs).state, "pending");
  assert.equal(judgeRuns(green().slice(1)).state, "pending");
  assert.match(judgeRuns(green().slice(1)).problems[0], /Omega OSS CI has no run on this commit/);
  assert.equal(judgeRuns(undefined).state, "red");
});

test("the newest run of a workflow decides: a later green run beats an earlier red one, and vice versa", () => {
  const later = [
    ...green(),
    run("Omega OSS CI", "completed", "failure", "2026-12-11T01:00:00Z", 9),
  ];
  assert.equal(judgeRuns(later).state, "green");
  const laterRed = [
    ...green(),
    run("Omega OSS CI", "completed", "failure", "2026-12-12T01:00:00Z", 9),
  ];
  assert.equal(judgeRuns(laterRed).state, "red");
});

test("verifyGreenChecks reads the commit's runs with the job token and refuses on red", async () => {
  const { impl, calls } = fetchRuns(green());
  assert.deepEqual(await verifyGreenChecks({ sha: SHA, env: ENV, fetchImpl: impl }), {
    ok: true,
    problems: [],
  });
  assert.equal(
    calls[0],
    `https://api.github.com/repos/future-agi/omega/actions/runs?head_sha=${SHA}&per_page=100&page=1`,
  );
  const red = green();
  red[1] = run("Version policy", "completed", "failure");
  const refused = await verifyGreenChecks({ sha: SHA, env: ENV, fetchImpl: fetchRuns(red).impl });
  assert.equal(refused.ok, false);
  assert.match(refused.problems.join("\n"), /Version policy run 1 concluded failure/);
});

test("verifyGreenChecks waits while required CI runs, then passes when it goes green", async () => {
  const pending = green();
  pending[0] = run("Omega OSS CI", "in_progress", null);
  let clock = 0;
  const logs = [];
  const result = await verifyGreenChecks({
    sha: SHA,
    env: ENV,
    waitMinutes: 10,
    pollMs: 60_000,
    fetchImpl: fetchRuns(pending, pending, green()).impl,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(result, { ok: true, problems: [] });
  assert.equal(logs.length, 2);
});

test("verifyGreenChecks refuses pending CI when there is no wait or the wait runs out", async () => {
  const pending = green();
  pending[2] = run("Repository hygiene", "queued", null);
  const noWait = await verifyGreenChecks({
    sha: SHA,
    env: ENV,
    fetchImpl: fetchRuns(pending).impl,
  });
  assert.equal(noWait.ok, false);
  assert.match(
    noWait.problems.join("\n"),
    /Repository hygiene run 1 is queued[\s\S]*had not finished/,
  );
  let clock = 0;
  const ranOut = await verifyGreenChecks({
    sha: SHA,
    env: ENV,
    waitMinutes: 3,
    pollMs: 60_000,
    fetchImpl: fetchRuns(pending).impl,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  assert.equal(ranOut.ok, false);
  assert.equal(clock, 180_000);
});

test("verifyGreenChecks refuses on a missing token, a short sha, an HTTP error or a bad shape", async () => {
  assert.match(
    (await verifyGreenChecks({ sha: SHA, env: {}, fetchImpl: fetchRuns(green()).impl }))
      .problems[0],
    /GH_TOKEN, GITHUB_REPOSITORY is not set/,
  );
  assert.match(
    (await verifyGreenChecks({ sha: "690e66b2", env: ENV, fetchImpl: fetchRuns(green()).impl }))
      .problems[0],
    /not a full 40-character commit id/,
  );
  assert.match(
    (await verifyGreenChecks({ sha: SHA, env: ENV, fetchImpl: fetchRuns(403).impl })).problems[0],
    /answered 403/,
  );
  const shape = async () => ({ ok: true, status: 200, json: async () => ({}) });
  assert.match(
    (await verifyGreenChecks({ sha: SHA, env: ENV, fetchImpl: shape })).problems[0],
    /no workflow_runs/,
  );
});

test("every required workflow exists by name and runs on every push to main", () => {
  const dir = join(REPO_ROOT, ".github", "workflows");
  const byName = new Map(
    readdirSync(dir)
      .filter((file) => file.endsWith(".yml"))
      .map((file) => {
        const text = readFileSync(join(dir, file), "utf8");
        return [/^name:\s*(.+)$/m.exec(text)?.[1].trim(), text];
      }),
  );
  for (const name of REQUIRED_WORKFLOWS) {
    const text = byName.get(name);
    assert.ok(text, `no workflow is named ${name}`);
    const push = /^  push:\n((?: {4}.*\n|\s*\n)*)/m.exec(text)?.[1];
    assert.ok(push !== undefined, `${name} must run on push`);
    assert.match(push, /\bmain\b/, `${name} must run on push to main`);
    assert.doesNotMatch(push, /paths(?:-ignore)?:/, `${name} must not skip a push by path`);
  }
});

test("every release path runs the check with the release version: publish.yml's guard, the Docker push and the npm dry run", () => {
  const read = (file) => readFileSync(join(REPO_ROOT, ".github", "workflows", file), "utf8");
  const gate =
    /node scripts\/ci\/publish\/verify-green-checks\.mjs --sha "\$SOURCE_SHA" --version "\$(?:VERSION|\{REF_NAME#v\})"/;
  const publish = read("publish.yml");
  const guardJob = publish.slice(
    publish.indexOf("\n  guard:"),
    publish.indexOf("\n  reserve-tag:"),
  );
  assert.match(guardJob, gate, "publish.yml's guard job must run verify-green-checks");
  assert.match(guardJob, /actions: read/);
  // The check runs only when guard plans a release (a skipped push has no version), with guard's version,
  // and without a wait: guard's timeout is minutes and main's CI takes hours.
  const stepAt = guardJob.indexOf("- name: Check the release commit's required CI");
  assert.ok(stepAt > 0, "publish.yml's guard job has no required-CI step");
  const step = guardJob.slice(
    stepAt,
    guardJob.indexOf("\n", guardJob.indexOf("verify-green-checks.mjs", stepAt)),
  );
  assert.match(step, /if: steps\.guard\.outputs\.should_release == 'true'/);
  assert.match(step, /VERSION: \$\{\{ steps\.guard\.outputs\.version \}\}/);
  assert.doesNotMatch(step, /--wait-minutes/);
  assert.ok(
    guardJob.indexOf("verify-green-checks.mjs") > guardJob.indexOf("guard.mjs"),
    "the check runs after guard.mjs resolves the version",
  );
  for (const job of [
    "publish-npm",
    "publish-pypi-client",
    "publish-ghcr",
    "publish-github-release",
    "publish-vscode",
  ]) {
    const at = publish.indexOf(`\n  ${job}:`);
    assert.ok(at > 0, `publish.yml has no ${job} job`);
    const needs = /\n    needs: (.+)/.exec(publish.slice(at, at + 400))?.[1] ?? "";
    assert.match(needs, /\bguard\b/, `${job} must need guard, so the green-CI gate runs before it`);
  }
  const docker = read("docker-publish.yml");
  const push = docker.slice(docker.indexOf("\n  docker-publish:"));
  assert.ok(
    push.indexOf("verify-green-checks.mjs") > push.indexOf("verify-approval.mjs"),
    "the Docker push must run the gate after the approval",
  );
  assert.ok(
    push.indexOf("verify-green-checks.mjs") < push.indexOf("docker login"),
    "the Docker push must run the gate before logging in to push",
  );
  assert.match(push, gate);
  const npm = read("release-npm.yml");
  assert.match(npm, gate);
  assert.ok(
    npm.indexOf("verify-green-checks.mjs") >
      npm.indexOf('echo "version=$VERSION" >> "$GITHUB_OUTPUT"'),
    "the npm dry run checks CI after resolving the version",
  );
  assert.match(
    npm,
    /VERSION: \$\{\{ steps\.version\.outputs\.version \}\}\n\s+run: node scripts\/ci\/publish\/verify-green-checks\.mjs/,
  );
});

test("docs/maintainers states the rule and names every required workflow", () => {
  const doc = readFileSync(join(REPO_ROOT, "docs", "maintainers", "CI-SECURITY.md"), "utf8");
  const heading = "### Green CI before a new major";
  assert.ok(doc.includes(heading), "CI-SECURITY.md must state the green-CI release rule");
  const rule = doc.slice(
    doc.indexOf(heading),
    doc.indexOf("\n### ", doc.indexOf(heading) + heading.length),
  );
  for (const name of REQUIRED_WORKFLOWS)
    assert.ok(rule.includes(`**${name}**`), `the rule must name ${name}`);
  assert.match(rule, /verify-green-checks\.mjs/);
  assert.match(rule, /report-only/);
  assert.match(rule, /MAX_MAJOR/);
});

test("only the first release of a major line needs green CI; every 1.x minor and patch is report-only", () => {
  for (const version of ["1.0.0", "2.0.0", "2.0.0-rc.1", "3.0.0", "10.0.0-beta.2"])
    assert.equal(requiresGreenCi(version), true, version);
  for (const version of [
    "1.0.1",
    "1.0.2",
    "1.1.0",
    "1.2.3",
    "1.9.0-rc.1",
    "2.0.1",
    "2.1.0",
    "0.0.0",
    "0.1.0",
  ])
    assert.equal(requiresGreenCi(version), false, version);
  for (const version of ["", undefined, "v2.0.0", "2.0", "next"])
    assert.equal(requiresGreenCi(version), false, String(version));
  // Omega stays on 1.x: guard.mjs refuses any major above MAX_MAJOR before this check runs, and the
  // check never makes a 1.x minor or patch wait or refuse.
  assert.equal(MAX_MAJOR, 1);
  assert.equal(requiresGreenCi(`${MAX_MAJOR}.0.1`), false);
  assert.equal(requiresGreenCi(`${MAX_MAJOR}.1.0`), false);
});

test("a 1.x minor or patch passes whatever the commit's CI shows: red, pending, missing, an HTTP error or no token", async () => {
  const red = green();
  red[0] = run("Omega OSS CI", "completed", "failure", undefined, 48706558125);
  const pending = green();
  pending[0] = run("Omega OSS CI", "in_progress", null, undefined, 7);
  const cancelled = green();
  cancelled[0] = run("Omega OSS CI", "completed", "cancelled", undefined, 8);
  const throwing = async () => {
    throw new Error("socket hang up");
  };
  let slept = 0;
  const sleep = async () => {
    slept += 1;
  };
  for (const version of ["1.0.2", "1.1.0", "1.0.2-rc.1"]) {
    const cases = [
      [
        { fetchImpl: fetchRuns(red).impl, env: ENV },
        /Omega OSS CI run 48706558125 concluded failure/,
      ],
      [
        { fetchImpl: fetchRuns(pending).impl, env: ENV, waitMinutes: 120 },
        /Omega OSS CI run 7 is in_progress/,
      ],
      [{ fetchImpl: fetchRuns(cancelled).impl, env: ENV }, /concluded cancelled/],
      [{ fetchImpl: fetchRuns([]).impl, env: ENV }, /has no run on this commit/],
      [{ fetchImpl: fetchRuns(502).impl, env: ENV }, /answered 502/],
      [{ fetchImpl: throwing, env: ENV }, /socket hang up/],
      [{ fetchImpl: fetchRuns(green()).impl, env: {} }, /GH_TOKEN, GITHUB_REPOSITORY is not set/],
    ];
    for (const [options, problem] of cases) {
      const result = await gateRelease({ sha: SHA, version, sleep, ...options });
      assert.equal(result.enforced, false, version);
      assert.equal(result.ok, true, `${version} must pass: ${result.problems.join("; ")}`);
      assert.equal(result.green, false);
      assert.match(result.problems.join("\n"), problem);
      assert.doesNotMatch(result.problems.join("\n"), /re-run this job/);
    }
    assert.deepEqual(
      await gateRelease({ sha: SHA, version, env: ENV, fetchImpl: fetchRuns(green()).impl }),
      { enforced: false, ok: true, green: true, problems: [] },
    );
  }
  assert.equal(slept, 0, "a report-only check never waits, even with --wait-minutes");
});

test("a new major refuses unless its commit's CI is green, and waits only when asked", async () => {
  const red = green();
  red[1] = run("Version policy", "completed", "failure", undefined, 48706558101);
  const pending = green();
  pending[0] = run("Omega OSS CI", "in_progress", null, undefined, 7);
  for (const version of ["2.0.0", "2.0.0-rc.1"]) {
    const refusedRed = await gateRelease({
      sha: SHA,
      version,
      env: ENV,
      fetchImpl: fetchRuns(red).impl,
    });
    assert.deepEqual([refusedRed.enforced, refusedRed.ok], [true, false]);
    assert.match(
      refusedRed.problems.join("\n"),
      /Version policy run 48706558101 concluded failure/,
    );
    const refusedPending = await gateRelease({
      sha: SHA,
      version,
      env: ENV,
      fetchImpl: fetchRuns(pending).impl,
    });
    assert.equal(refusedPending.ok, false);
    assert.match(refusedPending.problems.join("\n"), /had not finished/);
    const refusedError = await gateRelease({
      sha: SHA,
      version,
      env: ENV,
      fetchImpl: fetchRuns(403).impl,
    });
    assert.equal(refusedError.ok, false);
    assert.deepEqual(
      await gateRelease({ sha: SHA, version, env: ENV, fetchImpl: fetchRuns(green()).impl }),
      { enforced: true, ok: true, green: true, problems: [] },
    );
    let clock = 0;
    const waited = await gateRelease({
      sha: SHA,
      version,
      env: ENV,
      waitMinutes: 10,
      pollMs: 60_000,
      fetchImpl: fetchRuns(pending, pending, green()).impl,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    assert.equal(waited.ok, true);
    assert.equal(clock, 120_000);
  }
});

test("the CLI: a red commit passes a 1.x patch with warnings and exits 0; a new major exits 1; bad input exits 2", () => {
  const script = join(REPO_ROOT, "scripts", "ci", "publish", "verify-green-checks.mjs");
  // No token: the read fails. A patch reports it and passes; a new major refuses on it.
  const env = { ...process.env, GH_TOKEN: "", GITHUB_REPOSITORY: "" };
  const patch = spawnSync(process.execPath, [script, "--sha", SHA, "--version", "1.0.2"], {
    env,
    encoding: "utf8",
  });
  assert.equal(patch.status, 0, patch.stderr);
  assert.match(
    patch.stdout,
    /^::warning title=Release commit CI is not green::v1\.0\.2 is not a new major, so this is reported, not refused: GH_TOKEN, GITHUB_REPOSITORY is not set/m,
  );
  assert.match(patch.stdout, /v1\.0\.2 may publish/);
  const major = spawnSync(
    process.execPath,
    [script, "--sha", SHA, "--version", "2.0.0", "--wait-minutes", "0"],
    { env, encoding: "utf8" },
  );
  assert.equal(major.status, 1);
  assert.match(
    major.stderr,
    /refused: v2\.0\.0 opens a new major, which publishes only from a commit whose required CI is green: GH_TOKEN, GITHUB_REPOSITORY is not set/,
  );
  for (const args of [
    ["--sha", SHA],
    ["--sha", SHA, "--version", ""],
    ["--sha", SHA, "--version", "v1.0.2"],
    ["--sha", SHA, "--version", "1.0.2", "--wait-minutes", "x"],
  ]) {
    assert.equal(
      spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" }).status,
      2,
      args.join(" "),
    );
  }
});

test("a pull request's run, or another repository's, never turns a red commit green", async () => {
  const runs = green();
  runs[0] = run("Omega OSS CI", "completed", "failure", "2026-12-11T03:32:32Z", 1);
  runs.push(
    run("Omega OSS CI", "completed", "success", "2026-12-11T05:00:00Z", 2, {
      event: "pull_request",
    }),
  );
  runs.push(
    run("Omega OSS CI", "completed", "success", "2026-12-11T06:00:00Z", 3, {
      head_repository: { full_name: "someone/omega" },
    }),
  );
  assert.equal(judgeRuns(runs, REQUIRED_WORKFLOWS, "future-agi/omega").state, "red");
  const refused = await verifyGreenChecks({ sha: SHA, env: ENV, fetchImpl: fetchRuns(runs).impl });
  assert.equal(refused.ok, false);
  assert.match(refused.problems[0], /Omega OSS CI run 1 concluded failure/);
});
