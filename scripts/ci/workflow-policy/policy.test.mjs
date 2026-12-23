// The workflow policy against the repository's own workflows and against one seed per rule.
// Run: npm ci --ignore-scripts --prefix scripts/ci && node --test scripts/ci/workflow-policy/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkWorkflows, loadPolicy, REPO_ROOT, RULE_IDS, validatePolicy } from "./check.mjs";
import { listWorkflowFiles } from "./load.mjs";

const SEED_DIR = join(REPO_ROOT, "scripts/ci/security/selftest/fixtures");
const EXPECTED = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ci/security/selftest/expected.json"), "utf8"));
const loaded = loadPolicy();
const CHECK = join(REPO_ROOT, "scripts/ci/workflow-policy/check.mjs");

const rulesOf = (findings) => [...new Set(findings.map((item) => item.rule))].sort();

test("every workflow the repository runs passes every rule", () => {
  const files = listWorkflowFiles(join(REPO_ROOT, loaded.policy.workflowsDir));
  assert.ok(files.length >= 8, `found ${files.length} workflows`);
  assert.deepEqual(checkWorkflows(files, loaded), []);
});

test("each seed trips exactly the rule it was written for, and the controls trip none", () => {
  const seeds = Object.entries(EXPECTED.workflows);
  assert.ok(seeds.length >= 20);
  for (const [seed, verdict] of seeds) {
    const findings = checkWorkflows([join(SEED_DIR, seed)], loaded);
    assert.deepEqual(rulesOf(findings), verdict.policy, `${seed}: ${JSON.stringify(findings)}`);
  }
});

test("every rule has a seed of its own, so no rule is untested", () => {
  const seeded = new Set(Object.values(EXPECTED.workflows).flatMap((verdict) => verdict.policy));
  assert.deepEqual([...seeded].sort(), [...RULE_IDS].sort());
  const singles = Object.values(EXPECTED.workflows).filter((verdict) => verdict.policy.length === 1).map((verdict) => verdict.policy[0]);
  assert.deepEqual([...new Set(singles)].sort(), [...RULE_IDS].sort(), "each rule is the only finding on at least one seed");
});

test("the mutable-ref and injectable-expression seeds are refused independently of each other", () => {
  const mutable = checkWorkflows([join(SEED_DIR, "workflows/mutable-action-ref.yml")], loaded);
  const injectable = checkWorkflows([join(SEED_DIR, "workflows/injectable-expression.yml")], loaded);
  assert.deepEqual(rulesOf(mutable), ["action-not-pinned"]);
  assert.deepEqual(rulesOf(injectable), ["untrusted-expression-in-run"]);
});

test("a finding names the file and the line of the offending key", () => {
  const [finding] = checkWorkflows([join(SEED_DIR, "workflows/mutable-action-ref.yml")], loaded);
  const lines = readFileSync(join(SEED_DIR, "workflows/mutable-action-ref.yml"), "utf8").split("\n");
  assert.equal(finding.file, "mutable-action-ref.yml");
  assert.match(lines[finding.line - 1], /uses: omega-security-seed\/never-published-action@v1/);
});

test("the CLI exits 0 on the repository, 1 on a seed and 2 when the policy is unusable", () => {
  const clean = spawnSync(process.execPath, [CHECK], { encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /0 finding\(s\)/);
  const seeded = spawnSync(process.execPath, [CHECK, "--file", join(SEED_DIR, "workflows/injectable-expression.yml")], { encoding: "utf8" });
  assert.equal(seeded.status, 1);
  assert.match(seeded.stdout, /injectable-expression\.yml:\d+: \[untrusted-expression-in-run\]/);
  const dir = mkdtempSync(join(tmpdir(), "workflow-policy-"));
  try {
    const broken = join(dir, "policy.json");
    writeFileSync(broken, JSON.stringify({ ...loaded.policy, publish: { ...loaded.policy.publish, approvers: [] } }));
    const unusable = spawnSync(process.execPath, [CHECK, "--policy", broken], { encoding: "utf8" });
    assert.equal(unusable.status, 2);
    assert.match(unusable.stderr, /approvers/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the policy refuses to load without the fields the rules read", () => {
  assert.throws(() => validatePolicy({}), /schemaVersion/);
  assert.throws(() => validatePolicy({ ...loaded.policy, publish: { ...loaded.policy.publish, environments: {} } }), /environments/);
  assert.doesNotThrow(() => validatePolicy(loaded.policy));
});

test("a write scope the policy does not list for that exact job is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-policy-"));
  try {
    // docs-links.yml may hold issues: write in job `links` only; the same scope in another job is not allowed.
    const file = join(dir, "docs-links.yml");
    writeFileSync(file, readFileSync(join(REPO_ROOT, ".github/workflows/docs-links.yml"), "utf8").replace("\n  links:\n", "\n  renamed:\n"));
    assert.deepEqual(rulesOf(checkWorkflows([file], loaded)), ["write-permission-not-allowed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The rules one workflow text trips, written under `name` (the publish rules read the base name). */
function rulesForText(text, name = "seed.yml") {
  const dir = mkdtempSync(join(tmpdir(), "workflow-policy-"));
  try {
    const file = join(dir, name);
    writeFileSync(file, text);
    return rulesOf(checkWorkflows([file], loaded));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `text` with `from` replaced by `to`, failing the test if `from` is not there exactly once. */
function edit(text, from, to) {
  assert.equal(text.split(from).length, 2, `the fixture holds ${JSON.stringify(from)} exactly once`);
  return text.replace(from, to);
}

test("the approval step protects a publish only in its exact shape (fix round 1: a prefix match let `|| true` through)", () => {
  const compliant = readFileSync(join(SEED_DIR, "workflows/publish-compliant/publish.yml"), "utf8");
  const run = "        run: node scripts/ci/publish/verify-approval.mjs --environment npm-publish\n";
  const step = "      - name: First script\n";
  const job = "    timeout-minutes: 5\n";
  const later = "      - name: Publish (inert)\n";
  const variants = {
    "|| true": edit(compliant, run, run.replace("npm-publish\n", "npm-publish || true\n")),
    "; true": edit(compliant, run, run.replace("npm-publish\n", "npm-publish; true\n")),
    "&& a second command": edit(compliant, run, run.replace("npm-publish\n", "npm-publish && echo ok\n")),
    "a pipe": edit(compliant, run, run.replace("npm-publish\n", "npm-publish | cat\n")),
    "a second line": edit(compliant, run, "        run: |\n          node scripts/ci/publish/verify-approval.mjs --environment npm-publish\n          true\n"),
    "another script whose name starts the same way": edit(compliant, run, run.replace("verify-approval.mjs", "verify-approval.mjs.bak")),
    "another environment's approval": edit(compliant, run, run.replace("npm-publish\n", "pypi-publish\n")),
    "continue-on-error on the step": edit(compliant, run, `        continue-on-error: true\n${run}`),
    "if: on the step": edit(compliant, run, `        if: false\n${run}`),
    "a shell that never runs the script": edit(compliant, run, `        shell: "true {0}"\n${run}`),
    "working-directory on the step": edit(compliant, run, `        working-directory: elsewhere\n${run}`),
    "NODE_OPTIONS on the step": edit(compliant, run, `        env:\n          NODE_OPTIONS: --import ./x.mjs\n${run}`),
    "a token that is not the job's own": edit(compliant, run, `        env:\n          GH_TOKEN: \${{ secrets.ADMIN_TOKEN }}\n${run}`),
    "continue-on-error on the job": edit(compliant, job, `${job}    continue-on-error: true\n`),
    "defaults.run on the job": edit(compliant, job, `${job}    defaults:\n      run:\n        shell: bash\n`),
    "defaults.run on the workflow": edit(compliant, "\npermissions: {}\n", "\npermissions: {}\ndefaults:\n  run:\n    working-directory: elsewhere\n"),
    "NODE_OPTIONS on the workflow": edit(compliant, "\npermissions: {}\n", "\npermissions: {}\nenv:\n  NODE_OPTIONS: --import ./x.mjs\n"),
    "NODE_OPTIONS on the job": edit(compliant, job, `${job}    env:\n      NODE_OPTIONS: --import ./x.mjs\n`),
    "a checkout of another ref before the approval": edit(compliant, "          persist-credentials: false\n", "          persist-credentials: false\n          ref: main\n"),
    "a checkout of another repository before the approval": edit(compliant, "          persist-credentials: false\n", "          persist-credentials: false\n          repository: someone/else\n"),
    "a later step under always()": edit(compliant, later, `${later}        if: \${{ always() }}\n`),
    "a later step under failure()": edit(compliant, later, `${later}        if: failure()\n`),
    "a later step under success() || true": edit(compliant, later, `${later}        if: success() || true\n`),
    "a later step under !cancelled()": edit(compliant, later, `${later}        if: \${{ !cancelled() }}\n`),
    "no approval step at all": edit(compliant, `${step}${run}`, ""),
  };
  assert.deepEqual(rulesForText(compliant, "publish.yml"), []);
  assert.deepEqual(rulesForText(edit(compliant, run, `        env:\n          GH_TOKEN: \${{ github.token }}\n${run}`), "publish.yml"), [], "the job's own token in env: is the one allowed addition");
  assert.deepEqual(rulesForText(edit(compliant, later, `${later}        if: \${{ inputs.registries != 'pypi' }}\n`), "publish.yml"), [], "a later if: without a status function runs only after the approval passed");
  for (const [name, text] of Object.entries(variants)) {
    assert.deepEqual(rulesForText(text, "publish.yml"), ["publish-approval-not-verified"], name);
  }
});

test("secrets and event fields are found in every spelling GitHub accepts (fix round 1: case, split lines, toJSON, gollum)", () => {
  const workflow = (on, env, run = 'echo "$ONE" | wc -c') => `name: x\non:\n  ${on}:\npermissions: {}\njobs:\n  seed:\n    runs-on: ubuntu-24.04\n    permissions: {}\n    timeout-minutes: 5\n    steps:\n      - name: Seed\n        env:\n          ONE: ${env}\n        run: ${run}\n`;
  const secrets = "secrets-in-untrusted-trigger";
  const cases = [
    ["issues", "${{ secrets.OMEGA_SEED_SECRET }}", [secrets]],
    ["issues", "${{ SECRETS.OMEGA_SEED_SECRET }}", [secrets]],
    ["issues", "${{ Secrets['OMEGA_SEED_SECRET'] }}", [secrets]],
    ["issues", "${{\n            secrets.OMEGA_SEED_SECRET }}", [secrets]],
    ["issues", "${{ toJSON(secrets) }}", ["long-lived-publish-token", secrets]], // fix round 2: the whole context can carry a registry token
    ["gollum", "${{ secrets.OMEGA_SEED_SECRET }}", [secrets]],
    ["issue_comment", "${{ format('{0}', SECRETS.OMEGA_SEED_SECRET) }}", [secrets]],
    ["issues", "${{ secrets.GITHUB_TOKEN }}", []],
    ["issues", "${{ SECRETS.github_token }}", []],
    ["push", "${{ SECRETS.OMEGA_SEED_SECRET }}", []],
  ];
  for (const [on, env, expected] of cases) assert.deepEqual(rulesForText(workflow(on, env)), expected, `${on}: ${env}`);
  const injection = "untrusted-expression-in-run";
  assert.deepEqual(rulesForText(workflow("issues", "x", 'echo "${{ GITHUB.EVENT.ISSUE.TITLE }}"')), [injection]);
  assert.deepEqual(rulesForText(workflow("issues", "x", 'echo "${{ github.Event.Issue.Title }}"')), [injection]);
  assert.deepEqual(rulesForText(workflow("issues", "x", 'echo "${{ GITHUB.SHA }} ${{ Runner.Temp }}"')), [], "a safe context is safe in any case");
  const ifSecret = workflow("issues", "x").replace("      - name: Seed\n", "      - name: Seed\n        if: SECRETS.OMEGA_SEED_SECRET != ''\n");
  assert.deepEqual(rulesForText(ifSecret), [secrets], "an if: is an expression without ${{ }}");
  const inherit = "name: x\non:\n  pull_request:\npermissions: {}\njobs:\n  call:\n    permissions: {}\n    uses: $/.github/workflows/repository-hygiene.yml\n    secrets: inherit\n";
  assert.deepEqual(rulesForText(inherit), [secrets]);
  assert.ok(loaded.policy.untrustedTriggers.includes("gollum"), "a wiki edit is an outsider's trigger");
});

test("every gate a pull request runs is a required check, and the owner steps name each one (fix round 1)", async () => {
  const { loadWorkflow, triggersOf, jobsOf } = await import("./load.mjs");
  const doc = readFileSync(join(REPO_ROOT, "docs/maintainers/CI-SECURITY.md"), "utf8");
  const ownerSteps = doc.slice(doc.indexOf("### Owner steps"), doc.indexOf("## Not covered here"));
  const required = Object.fromEntries(Object.entries(loaded.policy.requiredChecks).filter(([file]) => !file.startsWith("$")));
  const unfilteredPullRequest = (value) => {
    const on = value.on;
    const pr = on && typeof on === "object" && !Array.isArray(on) ? on.pull_request : undefined;
    const filtered = pr && typeof pr === "object" && ["paths", "paths-ignore", "branches", "branches-ignore"].some((key) => key in pr);
    return triggersOf(value).includes("pull_request") && !filtered;
  };
  for (const file of listWorkflowFiles(join(REPO_ROOT, loaded.policy.workflowsDir))) {
    const { workflow } = loadWorkflow(file);
    const listed = required[workflow.file] ?? [];
    const jobs = new Map(jobsOf(workflow.value));
    if (unfilteredPullRequest(workflow.value)) {
      for (const [id, job] of jobs) {
        // A job with continue-on-error: true reports without gating merges (version-policy.yml's node-lines), so it need not be
        // required; listing one is still allowed (ci.yml's subagents-windows, until it has passed there).
        if (job.if === undefined && job["continue-on-error"] !== true) assert.ok(listed.includes(id), `${workflow.file} job ${id} runs on every pull request but is not in requiredChecks`);
      }
    }
    for (const id of listed) {
      const job = jobs.get(id);
      assert.ok(job, `requiredChecks names ${workflow.file} job ${id}, which does not exist`);
      // A job that needs others is skipped when one of them fails, unless it has always(): then it can never be skipped.
      const never = job.needs === undefined ? undefined : "${{ always() }}";
      assert.equal(job.if, never, `${workflow.file} job ${id} can be skipped, so it cannot be a required check`);
      assert.ok(unfilteredPullRequest(workflow.value) && triggersOf(workflow.value).includes("merge_group"), `${workflow.file} must run on every pull_request and on merge_group to hold a required check`);
      const name = job.name ?? id;
      assert.ok(ownerSteps.includes(`\`${name}\``), `the owner steps in CI-SECURITY.md do not name the required check \`${name}\``);
    }
  }
  for (const file of Object.keys(required)) assert.ok(listWorkflowFiles(join(REPO_ROOT, loaded.policy.workflowsDir)).some((path) => path.endsWith(`/${file}`)), `requiredChecks names ${file}, which is not a workflow`);
  assert.throws(() => validatePolicy({ ...loaded.policy, requiredChecks: {} }), /requiredChecks/);
});
