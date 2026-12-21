import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  CONTENT_ALLOWLIST,
  INTERNAL_DIRECTORY_PREFIXES,
  INTERNAL_IGNORE_PROBES,
  PLACEHOLDER_USERS,
  PUBLIC_CONTENT_RULES,
  PUBLIC_PROGRAM_FILES,
  ROLE_ADDRESSES,
  checkContentAllowlist,
  checkCuratedEvidenceAdmission,
  checkInternalIgnoreCoverage,
  checkPublicProgramAllowlist,
  checkRepositoryHygiene,
  classifyCookbookImports,
  classifyMaintainedSourceContent,
  classifyPublicContent,
  classifyPublicTreePath,
  classifyTrackedPath,
  regroupCheckIgnore,
  validateExperimentDirectories,
  validateExperimentManifest,
} from "./check-repository-hygiene.mjs";

const checkerPath = fileURLToPath(new URL("./check-repository-hygiene.mjs", import.meta.url));

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "omega-repository-hygiene-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
}

function validManifest(id = "demo") {
  return {
    schemaVersion: 1,
    id,
    title: "Deterministic demo",
    summary: "Exercises the repository hygiene manifest contract.",
    kind: "deterministic-fixture",
    status: "fixture",
    owners: ["core"],
    entrypoints: [`experiments/${id}/README.md`, `experiments/${id}/run.mjs`],
    evidence: [`experiments/${id}/fixtures/evidence.json`],
    outputPolicy: {
      tracked: false,
      root: `.omega/experiments/${id}`,
    },
  };
}

test("classifier rejects generated state and permits only narrow data exceptions", () => {
  const rejected = new Map([
    [".omega/proofs/receipt.json", "omega-state"],
    ["packages/cli/.omega/session.json", "cli-omega-state"],
    ["jobs/fixtures/result.jsonl", "root-run-state"],
    ["src/__pycache__/module.pyc", "python-generated"],
    ["tools/.venv/bin/python", "python-generated"],
    ["coverage/report.json", "python-generated"],
    ["rsi/runtime/omega-brain/testdata/memory.json", "rsi-mutable-state"],
    ["rsi/runtime/omega-org.ledger.jsonl", "rsi-mutable-state"],
    ["rsi/runtime/omega-org.mesh.json", "rsi-mutable-state"],
    ["rsi/runtime/governance-feedback.md", "rsi-mutable-state"],
    ["experiments/demo/results/fixtures/result.jsonl", "experiment-output"],
    ["apps/console/playwright-report/index.html", "console-playwright-output"],
    ["packages/core/state.sqlite3", "generated-data"],
    ["docs/testing/evidence/unreviewed.jsonl", "generated-data"],
  ]);

  for (const [path, category] of rejected) {
    assert.equal(classifyTrackedPath(path)?.category, category, path);
  }

  const allowed = [
    "rsi/runtime/omega-org/task-runtime.mjs",
    "packages/core/testdata/state.sqlite3",
    "scripts/fixtures/bytecode/sample.pyc",
    "experiments/demo/manifest.json",
    "packages/core/src/model.json",
  ];
  for (const path of allowed) assert.equal(classifyTrackedPath(path), null, path);
});

test("the curated jsonl allowlist admits named files ONLY, not their directory", () => {
  // The recordings were once admitted by a `!.../cognee-recorded/*.jsonl` negation in `.gitignore`,
  // which would have let every future file into that directory unreviewed. The allowlist is by exact
  // path for exactly that reason, so a NEW recording has to be argued for rather than appear.
  const rejected = [
    "docs/programs/memory-eval/probes/cognee-recorded/locomo-conv0-1.CHUNKS.jsonl",
    "docs/programs/memory-eval/probes/cognee-recorded/locomo-conv9-9.CHUNKS.jsonl",
    // The recording this replaced. A superseded name must go back to being rejected, or the
    // allowlist accumulates every file it has ever admitted and stops being a review gate.
    "docs/programs/memory-eval/probes/cognee-recorded/locomo-conv0-8.CHUNKS.jsonl",
    "docs/programs/memory-eval/probes/cognee-recorded/anything-else.jsonl",
    "docs/testing/evidence/some-other-run.jsonl",
  ];
  for (const path of rejected) {
    assert.equal(classifyTrackedPath(path)?.category, "generated-data", path);
  }
});

const sampleEvidence = new Set(["fixtures/sample.jsonl", "fixtures/second.jsonl"]);

function admissionCategories(t, gitignoreLines) {
  const root = temporaryDirectory(t);
  execFileSync("git", ["-C", root, "init", "--quiet"]);
  writeFileSync(join(root, ".gitignore"), `${gitignoreLines.join("\n")}\n`);
  const counted = {};
  for (const item of checkCuratedEvidenceAdmission(root, { curatedPaths: sampleEvidence })) {
    counted[item.category] = (counted[item.category] ?? 0) + 1;
  }
  return counted;
}

test("curated evidence admission: the shape of the pre-2026-08-03 .gitignore is a failure", (t) => {
  // The real defect was `.gitignore` negating `locomo-conv0-8.*` while the allowlist named
  // `locomo-conv0-9.*`. It is reproduced by SHAPE rather than by those literal names, because WHICH
  // recording a tree publishes is per-tree data — the vendored clone is one recording behind — and a
  // test that hardcodes core's answer would fail there for a reason that is not a defect.
  const superseded = [...sampleEvidence].map((path) => path.replace(/\.jsonl$/, ".superseded.jsonl"));
  const counted = admissionCategories(t, ["*.jsonl", ...superseded.map((path) => `!${path}`)]);
  // Every curated file un-re-addable, and every negation naming a path the allowlist never admitted.
  assert.equal(counted["curated-evidence-unre-addable"], sampleEvidence.size);
  assert.equal(counted["orphan-jsonl-negation"], superseded.length);
});

test("curated evidence admission: passes only when every curated path is negated by name", (t) => {
  const negated = [...sampleEvidence].map((path) => `!${path}`);
  assert.deepEqual(admissionCategories(t, ["*.jsonl", ...negated]), {});

  // Drop one negation and exactly one file becomes un-re-addable — the check counts, it does not
  // merely notice.
  const counted = admissionCategories(t, ["*.jsonl", ...negated.slice(1)]);
  assert.equal(counted["curated-evidence-unre-addable"], 1);
});

test("curated evidence admission: a blanket directory negation is an unreviewed hole", (t) => {
  const counted = admissionCategories(t, [
    "*.jsonl",
    "!fixtures/*.jsonl",
  ]);
  assert.equal(counted["orphan-jsonl-negation"], 1);
  // Every curated recording now lives inside that directory, so the glob happens to re-admit all of
  // them. It is still a failure: the negation admits every FUTURE file there unreviewed.
  assert.equal(counted["curated-evidence-unre-addable"], undefined);
});

test("curated evidence admission: an unanswerable question is a failure, not a pass", (t) => {
  const root = temporaryDirectory(t);
  writeFileSync(join(root, ".gitignore"), "*.jsonl\n");
  const violations = checkCuratedEvidenceAdmission(root, { checkIgnore: () => null });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].category, "curated-evidence-unanswerable");
});

test("check-ignore output: a NEGATIVE pattern match means NOT ignored", () => {
  // The first version of this read any `-v` match as "ignored" and reported all three curated files
  // as broken immediately after the fix that repaired them. `git check-ignore -v` reports the last
  // pattern that MATCHED, and a negation matching is the definition of not being ignored.
  // Built by join rather than written inline: `"\0109"` is an OCTAL escape, not NUL followed by
  // `109`, and ES modules are strict mode, so the literal form does not even parse.
  const NUL = String.fromCharCode(0);
  const record = (...fields) => fields.map((field) => field + NUL).join("");

  const positive = regroupCheckIgnore(record(".gitignore", "109", "*.jsonl", "some/file.jsonl"));
  assert.equal(positive.get("some/file.jsonl"), ".gitignore:109:*.jsonl");

  const negative = regroupCheckIgnore(record(".gitignore", "131", "!some/file.jsonl", "some/file.jsonl"));
  assert.equal(negative.get("some/file.jsonl"), undefined);
  assert.equal(negative.size, 0);

  assert.equal(regroupCheckIgnore("").size, 0);
});

test("classifier rejects generated history scratch but permits top-level audit Markdown", () => {
  const rejected = [
    "docs/programs/omega-self-improvement/history/scratch/temp.py",
    "docs/programs/omega-self-improvement/history/scratch/components/filter.py",
    "docs/programs/omega-self-improvement/history/scratch/components/README.md",
  ];

  for (const path of rejected) {
    assert.equal(classifyTrackedPath(path)?.category, "omega-history-scratch", path);
  }

  const auditRecord =
    "docs/programs/omega-self-improvement/history/scratch/GIT_MATRIX_AUDIT_2026-06-28.md";
  assert.equal(classifyTrackedPath(auditRecord), null, auditRecord);
});

test("classifier rejects every generated example run", () => {
  const rejected = [
    "examples/self-improvement-benchmark/runs/run_1/gen_1/execution.log",
    "examples/self-improvement-benchmark/runs/run_1/gen_1/output.json",
    "examples/self-improvement-benchmark/runs/run_1/gen_1/results.json",
    "examples/self-improvement-benchmark/runs/run_1/gen_1/target_agent.py",
    "examples/self-improvement-benchmark/runs/run_1/gen_2/execution.log",
    "examples/self-improvement-benchmark/runs/run_1/gen_2/improvement_note.md",
    "examples/self-improvement-benchmark/runs/run_1/gen_2/output.json",
    "examples/self-improvement-benchmark/runs/run_1/gen_2/results.json",
    "examples/self-improvement-benchmark/runs/run_1/gen_2/target_agent.py",
    "examples/self-improvement-benchmark/runs/run_1/gen_1/new_agent.py",
    "examples/self-improvement-benchmark/runs/run_2/gen_1/target_agent.py",
    "examples/other-benchmark/runs/run_1/target_agent.py",
  ];
  for (const path of rejected) {
    assert.equal(classifyTrackedPath(path)?.category, "example-run-output", path);
  }
});

test("classifier rejects unwired executable drafts under examples", () => {
  const rejected = [
    "examples/tb-reality-verifier.draft.mjs",
    "examples/benchmark/candidate.draft.py",
    "examples/benchmark/nested/repair.draft.ts",
  ];

  for (const path of rejected) {
    assert.equal(classifyTrackedPath(path)?.category, "example-draft-code", path);
  }

  assert.equal(classifyTrackedPath("examples/benchmark/draft-notes.md"), null);
});

test("source classifier rejects personal paths and literal private config reads", () => {
  const source = [
    'import { readFile } from "node:fs/promises";',
    'const local = "/Users/alice/work/omega";',
    'const env = readFileSync("../private/.env", "utf8");',
    'const credentials = await readFile("service-account.json", "utf8");',
  ].join("\n");
  const violations = classifyMaintainedSourceContent("rsi/runtime/provider.mjs", source);

  assert.deepEqual(
    violations.map((item) => item.category),
    ["personal-absolute-path", "private-config-read", "private-config-read"],
  );
  assert.match(violations[0].path, /provider\.mjs:2$/);
});

test("source classifier allows explicit fixtures and runtime-configured paths", () => {
  const forbiddenFixture = 'readFileSync("credentials.json", "utf8");\nconst root = "/Users/fixture/work";';
  assert.deepEqual(
    classifyMaintainedSourceContent("rsi/runtime/fixtures/private-config.mjs", forbiddenFixture),
    [],
  );
  assert.deepEqual(
    classifyMaintainedSourceContent("rsi/runtime/provider.test.mjs", forbiddenFixture),
    [],
  );
  assert.deepEqual(
    classifyMaintainedSourceContent(
      "rsi/runtime/provider.mjs",
      "const credentials = readFileSync(credentialsFile, 'utf8');",
    ),
    [],
  );
});

/**
 * A NUL byte in maintained source, which happened on 2026-08-03 and which NOTHING here could see.
 * `node --check` parses it, git stores it, the clone audit's parse check passed — the only symptom
 * was `file` calling a 580-line ES module "data" and `grep` silently declining to match inside it.
 * A search for a function that was present returned nothing.
 */
test("maintained source may not contain a NUL byte, which every parser accepts", () => {
  const NUL = String.fromCharCode(0);
  const [violation] = classifyMaintainedSourceContent(
    "rsi/runtime/provider.mjs",
    `const key = \`\${root}${NUL}\${relative}\`;\n`,
  );
  assert.equal(violation?.category, "source-nul-byte");
  assert.match(violation.reason, /line 1/);

  // The escape that means the same thing is not a violation, or the fix would be one too.
  assert.deepEqual(
    classifyMaintainedSourceContent("rsi/runtime/provider.mjs", 'const key = `${root}\\u0000${relative}`;\n'),
    [],
  );
  // Reported by line, so the fix does not need a hunt through a file the tools call binary.
  const [later] = classifyMaintainedSourceContent("rsi/runtime/provider.mjs", `a\nb\nc${NUL}\n`);
  assert.match(later.reason, /line 3/);
});

test("manifest validator accepts the complete contract and existing repository paths", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  mkdirSync(join(repositoryRoot, "experiments/demo/fixtures"), { recursive: true });
  writeFileSync(join(repositoryRoot, "experiments/demo/README.md"), "# Demo\n");
  writeFileSync(join(repositoryRoot, "experiments/demo/run.mjs"), "export {};\n");
  writeFileSync(join(repositoryRoot, "experiments/demo/fixtures/evidence.json"), "{}\n");

  assert.deepEqual(
    validateExperimentManifest(validManifest(), { experimentId: "demo", repositoryRoot }),
    [],
  );
});

test("manifest validator reports field, output policy, and repository path failures", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  const manifest = {
    ...validManifest("wrong-id"),
    schemaVersion: "1",
    title: " ",
    summary: "",
    kind: "benchmark",
    status: "done",
    owners: "core",
    entrypoints: ["../outside.mjs", "missing.mjs"],
    evidence: [42],
    outputPolicy: { tracked: true, root: ".omega/experiments/wrong-id" },
  };

  const errors = validateExperimentManifest(manifest, { experimentId: "demo", repositoryRoot });
  assert.match(errors.join("\n"), /schemaVersion must be exactly 1/);
  assert.match(errors.join("\n"), /id must be exactly "demo"/);
  assert.match(errors.join("\n"), /title must be a nonempty string/);
  assert.match(errors.join("\n"), /summary must be a nonempty string/);
  assert.match(errors.join("\n"), /kind must be one of/);
  assert.match(errors.join("\n"), /status must be one of/);
  assert.match(errors.join("\n"), /owners must be an array of strings/);
  assert.match(errors.join("\n"), /evidence must be an array of strings/);
  assert.match(errors.join("\n"), /outputPolicy\.tracked must be exactly false/);
  assert.match(errors.join("\n"), /outputPolicy\.root must be exactly/);
  assert.match(errors.join("\n"), /entrypoints path "\.\.\/outside\.mjs" must stay within the repository/);
  assert.match(errors.join("\n"), /entrypoints path "missing\.mjs" does not exist/);
});

test("experiment directory validation requires tracked README and manifest files", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  mkdirSync(join(repositoryRoot, "experiments/demo"), { recursive: true });
  writeFileSync(join(repositoryRoot, "experiments/demo/README.md"), "# Demo\n");

  assert.deepEqual(
    validateExperimentDirectories(repositoryRoot, [
      "experiments/POLICY.md",
      "experiments/README.md",
      "experiments/TEMPLATE.md",
      "experiments/demo/README.md",
    ]),
    ["experiments/demo/manifest.json: required file is not tracked"],
  );
});

test("checker catches a force-added ignored Python bytecode file", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  mkdirSync(join(repositoryRoot, "src"), { recursive: true });
  writeFileSync(join(repositoryRoot, ".gitignore"), "*.pyc\n");
  writeFileSync(join(repositoryRoot, "src/cache.pyc"), "compiled\n");

  execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
  execFileSync("git", ["add", ".gitignore"], { cwd: repositoryRoot });
  execFileSync("git", ["add", "--force", "src/cache.pyc"], { cwd: repositoryRoot });

  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repositoryRoot });
  assert.match(tracked.toString("utf8"), /src\/cache\.pyc\0/);

  const result = spawnSync(process.execPath, [checkerPath], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /src\/cache\.pyc/);
  assert.match(result.stderr, /python-generated/);
});

test("checker scans tracked maintained source content", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  mkdirSync(join(repositoryRoot, "src"), { recursive: true });
  writeFileSync(join(repositoryRoot, "src/provider.mjs"), 'readFileSync("../.env", "utf8");\n');

  execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
  execFileSync("git", ["add", "src/provider.mjs"], { cwd: repositoryRoot });

  const result = spawnSync(process.execPath, [checkerPath], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /src\/provider\.mjs:1/);
  assert.match(result.stderr, /private-config-read/);
});

test("checker fails closed when git ls-files fails", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  const result = spawnSync(process.execPath, [checkerPath], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /failed closed/);
  assert.match(result.stderr, /git ls-files -z failed/);
});

/**
 * The public tree's path boundary. These rules live in their own classifier so the generated-data
 * expectations above (for example a `.jsonl` under docs/testing) keep meaning what they meant.
 */
test("public tree: internal directories are rejected wherever the file sits inside them", () => {
  assert.deepEqual([...INTERNAL_DIRECTORY_PREFIXES], [
    "archive/",
    "docs/consolidation/",
    "docs/context-reports/",
    "docs/papers/",
    "docs/research/",
    "docs/testing/",
  ]);
  for (const prefix of INTERNAL_DIRECTORY_PREFIXES) {
    for (const path of [`${prefix}README.md`, `${prefix}deep/nested/evidence.json`]) {
      const result = classifyPublicTreePath(path);
      assert.equal(result?.category, "internal-material", path);
      assert.equal(result.path, path);
      assert.ok(result.reason.includes(prefix), result.reason);
    }
  }
  // The old classifier still owns its own categories: a docs/testing recording is ALSO generated data.
  assert.equal(classifyTrackedPath("docs/testing/evidence/unreviewed.jsonl")?.category, "generated-data");
  // A directory that merely shares a name prefix, or the same name deeper in the tree, is not internal.
  assert.equal(classifyPublicTreePath("archived/README.md"), null);
  assert.equal(classifyPublicTreePath("packages/core/docs/testing/README.md"), null);
});

test("public tree: docs/programs is published by exact name only", () => {
  assert.equal(PUBLIC_PROGRAM_FILES.size, 2);
  for (const path of PUBLIC_PROGRAM_FILES) {
    assert.ok(path.startsWith("docs/programs/"), path);
    assert.equal(classifyPublicTreePath(path), null, path);
  }
  for (const path of [
    "docs/programs/memory-representation/README.md",
    "docs/programs/memory-vs-cognee-deep.md",
  ]) {
    assert.ok(PUBLIC_PROGRAM_FILES.has(path), path);
  }
  // A new file beside published evidence is not published by being near it.
  for (const path of [
    "docs/programs/memory-eval/NEW.md",
    "docs/programs/memory-representation/NOTES.md",
    "docs/programs/enterprise-release/LEDGER.csv",
    "docs/programs/README.md",
  ]) {
    assert.equal(classifyPublicTreePath(path)?.category, "internal-material", path);
  }
  // The set is injectable, so the rule is about membership rather than about today's list.
  assert.equal(
    classifyPublicTreePath("docs/programs/memory-eval/NEW.md", {
      publicProgramFiles: new Set(["docs/programs/memory-eval/NEW.md"]),
    }),
    null,
  );
});

test("public tree: only three files live directly under docs/", () => {
  for (const path of ["docs/README.md", "docs/OPEN-CORE-BOUNDARY.md", "docs/REPOSITORY-MIGRATION.md"]) {
    assert.equal(classifyPublicTreePath(path), null, path);
  }
  for (const path of ["docs/NOTES-2026-10-06.md", "docs/GOAL-STATE.md", "docs/readme.md"]) {
    assert.equal(classifyPublicTreePath(path)?.category, "internal-material", path);
  }
  // Subdirectories of docs/ are governed by their own rules, not by this one.
  assert.equal(classifyPublicTreePath("docs/memory/00-quickstart.md"), null);
  assert.equal(classifyPublicTreePath("docs/public-docs/index.md"), null);
});

test("public tree: harness run evidence is rejected anywhere in the tree", () => {
  for (const path of [
    "bench/harnesses/x/pty-harness/evidence/ab12",
    "pty-harness/evidence/ab12",
    "a/b.sqlite.evidence/c",
    "packages/bench/state/tui-corpus.sqlite.evidence",
  ]) {
    assert.equal(classifyPublicTreePath(path)?.category, "run-evidence", path);
  }
  for (const path of [
    "bench/harnesses/x/pty-harness/evidence.mjs",
    "bench/harnesses/x/pty-harness/README.md",
    "packages/core/src/evidence/index.ts",
    "a/b.sqlite.evidence.md",
  ]) {
    assert.equal(classifyPublicTreePath(path), null, path);
  }
});

test("public tree: an allowlist entry that is no longer tracked is stale", () => {
  const allowlist = new Set(["docs/programs/a.md", "docs/programs/b/README.md"]);
  assert.deepEqual(checkPublicProgramAllowlist(["docs/programs/a.md", "docs/programs/b/README.md"], allowlist), []);
  const stale = checkPublicProgramAllowlist(["docs/programs/a.md", "README.md"], allowlist);
  assert.deepEqual(stale.map(({ path, category }) => [path, category]), [
    ["docs/programs/b/README.md", "internal-allowlist-stale"],
  ]);
  // The default list is checked against the tree it is given; an empty tree makes every entry stale.
  assert.equal(checkPublicProgramAllowlist([]).length, PUBLIC_PROGRAM_FILES.size);
});

test("checker reports internal material through the CLI and through the result", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  mkdirSync(join(repositoryRoot, "docs/testing"), { recursive: true });
  writeFileSync(join(repositoryRoot, "docs/testing/x.md"), "# Receipt\n");
  writeFileSync(join(repositoryRoot, "README.md"), "# Public\n");
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
  execFileSync("git", ["add", "--force", "docs/testing/x.md", "README.md"], { cwd: repositoryRoot });

  const result = checkRepositoryHygiene(repositoryRoot, { publicProgramFiles: new Set() });
  assert.equal(result.ok, false);
  assert.deepEqual(result.treeViolations.map(({ path, category }) => [path, category]), [
    ["docs/testing/x.md", "internal-material"],
  ]);

  const cli = spawnSync(process.execPath, [checkerPath], { cwd: repositoryRoot, encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /docs\/testing\/x\.md: .*\[internal-material\]/);
});

/**
 * The public tree's boundary, by CONTENT. Every canary below is assembled by concatenation, the way
 * the checker assembles its own patterns, so neither file is a violation of the rules it tests.
 */
const USERS = "Users";
/** rule id -> [category, canaries]. Every rule in PUBLIC_CONTENT_RULES must have an entry. */
const CONTENT_CANARIES = {
  "home-directory": ["personal-path", [
    "/" + USERS + "/jdoe/work/omega",
    "C:/" + USERS + "/jdoe/work",
    "{\"cwd\":\"\\/" + USERS + "\\/jdoe\\/work\"}",
  ]],
  "windows-home-directory": ["personal-path", [
    "C:\\" + USERS + "\\jdoe\\work",
    "C:\\\\" + USERS + "\\\\jdoe\\\\work",
    "C:/" + USERS + "/jdoe/work",
    "c:\\" + USERS.toLowerCase() + "\\jdoe\\work",
    "D:\\" + USERS.toUpperCase() + "\\jdoe",
  ]],
  "linux-home-directory": ["personal-path", [
    "/" + "home/jdoe/work",
    "file://" + "/" + "home/jdoe/notes.md",
    "{\"cwd\":\"\\/" + "home\\/jdoe\\/work\"}",
  ]],
  "encoded-home-directory": ["personal-path", [
    "/x/-" + USERS + "-jdoe-Documents-work/memory",
    "\"-" + USERS + "-jdoe-work\"",
  ]],
  "url-encoded-home-directory": ["personal-path", [
    "?path=%2F" + USERS + "%2Fjdoe%2Fwork",
    "?path=%2f" + "home%2fjdoe%2fwork",
  ]],
  "tilde-user-home": ["personal-path", [
    "cd ~" + "jdoe/work",
    "PATH=~" + "jdoe/bin",
  ]],
  "agent-temp-directory": ["agent-session-path", [
    "/private/tmp/" + "claude-501/x",
    "/tmp/" + "claude-0/x",
  ]],
  "agent-scratchpad": ["agent-session-path", [
    "0f8fad5b-d9cb-469f-a165-70867728950e/" + "scratchpad/notes.md",
  ]],
  "agent-session-log": ["agent-session-path", [
    "$HOME/.claude/" + "projects/-x-y/0f8fad5b-d9cb-469f-a165-70867728950e.jsonl",
    "$HOME/.codex/" + "sessions/2026/10/06/x.jsonl",
    "rollout" + "-2026-10-06T12-00-00-0f8fad5b.jsonl",
    "claude --resume " + "0f8fad5b-d9cb-469f-a165-70867728950e",
    "codex resume " + "0f8fad5b-d9cb-469f-a165-70867728950e",
  ]],
  "owner-key-directory": ["owner-credential-path", [
    "~/Documents/" + "keys/service.json",
    "$HOME/.config/keys/" + "ssh/id",
  ]],
  "vertex-key-file": ["owner-credential-path", [
    "--creds ./vertex" + "-creds.json",
  ]],
  "workspace-link": ["internal-identifier", [
    "https://acme.slack" + ".com/archives/C0123/p1",
    "https://linear" + ".app/acme/issue/TH-1/x",
    "https://www.notion" + ".so/acme/Page-0123",
    "https://docs.google" + ".com/document/d/x",
    "https://drive.google" + ".com/file/d/x",
  ]],
  "company-cloud-project": ["internal-identifier", [
    "--project future" + "agiprimary",
    "projects/future-" + "agi-prod/locations",
  ]],
  "program-ruling-id": ["internal-identifier", [
    "registry (OWNER-" + "RULINGS 30)",
    "see program/OWNER-" + "RULINGS-20261019.md",
    "Owner " + "ruling 6, 2026-10-19",
    "is Future AGI's: owner " + "ruling 7",
    "withheld names (owner " + "ruling: names only)",
    "held packages (owner " + "rulings 1650(3))",
    "timeout exception (RL " + "ruling, fix set 7)",
    "per RL's G9 " + "ruling it refuses",
    "stripped tracker ref (OME" + "-1234)",
    "short tracker ref (OME" + "-57)",
    "unhyphenated tracker ref (OME" + "905)",
    "lowercase tracker ref (ome" + "1160)",
    "underscored tracker ref (OME" + "_1286)",
    "unhyphenated rl tracker ref (RL" + "1906)",
    "lowercase rl tracker ref (rl" + "2203)",
    "denied (IR-" + "CN" + "24pre-5)",
    "(CN24" + "-pre, RV-" + "CN" + "24pre-1)",
    "leaves it out (CN24" + "pre)",
    "it(\"lists nothing (OM6" + "-2)\")",
    "(OSS integration " + "round 2)",
  ]],
  "cloud-account-id": ["internal-identifier", [
    "arn:" + "aws:iam::" + "482915736048:role/x",
    "482915736048" + ".dkr.ecr.us-east-1.amazonaws.com/omega",
  ]],
  "public-ipv4": ["internal-identifier", [
    "ssh ubuntu@" + "34.100.36.8",
    "http://34.100" + ".36.8:8000/health",
    "connect 34.100" + ".36.8:5432",
    "curl 34.100.36" + ".8/metrics",
  ]],
  "personal-email-domain": ["personal-email", [
    "jdoe@" + "gmail.com",
    "J.Doe+tag@" + "Proton.me",
  ]],
  "company-email": ["personal-email", [
    "jdoe@" + "futureagi.com",
    "jdoe@" + "future-agi.ai",
  ]],
};
const CONTENT_FILE_KINDS = [
  "notes.md",
  "config/settings.json",
  "packages/demo/src/thing.test.ts",
  "packages/demo/fixtures/sample.txt",
];

test("public content: every rule has canaries", () => {
  assert.deepEqual(Object.keys(CONTENT_CANARIES).sort(), PUBLIC_CONTENT_RULES.map(({ id }) => id).sort());
  for (const rule of PUBLIC_CONTENT_RULES) {
    assert.equal(CONTENT_CANARIES[rule.id][0], rule.category, rule.id);
  }
});

test("public content: every rule fires in docs, data, tests and fixtures alike", () => {
  for (const [id, [category, canaries]] of Object.entries(CONTENT_CANARIES)) {
    const rule = PUBLIC_CONTENT_RULES.find((candidate) => candidate.id === id);
    for (const canary of canaries) {
      for (const path of CONTENT_FILE_KINDS) {
        const text = `first line\n  ${canary}\nlast line\n`;
        const label = `[${id}] in ${path}: ${JSON.stringify(canary)}`;
        // Alone, the canary's own rule fires: another rule in the same category cannot mask it.
        const alone = classifyPublicContent(path, text, { rules: [rule] });
        assert.deepEqual(alone.map((item) => [item.path, item.category]), [[`${path}:2`, category]], label);
        assert.ok(alone[0].reason.includes(`[${id}]`), `${label}: ${alone[0].reason}`);
        // With every rule, the line is reported once, in that category.
        const violations = classifyPublicContent(path, text);
        assert.deepEqual(violations.map((item) => [item.path, item.category]), [[`${path}:2`, category]], label);
        // The message names the pattern, not the matched text, so a CI log does not repeat the value.
        assert.match(violations[0].reason, /^matches /);
        for (const value of ["jdoe", "34.100", "482915736048", "acme"]) {
          assert.ok(!violations[0].reason.includes(value), violations[0].reason);
        }
      }
    }
  }
});

test("public content: range-boundary probe addresses are accepted, their neighbours are not", () => {
  for (const address of ["172.32.0.1", "192.0.3.1", "192.0.78.1", "168.63.129.16"]) {
    assert.deepEqual(classifyPublicContent("notes.md", `http://${address}/`), [], address);
  }
  for (const address of ["172.32.0.2", "192.0.78.2", "168.63.129.17"]) {
    assert.ok(classifyPublicContent("notes.md", `http://${address}/`).length > 0, address);
  }
});

test("public content: a placeholder user followed by an interpolation is accepted, another name is not", () => {
  for (const text of [
    "/" + USERS + "/alice/x",
    "/" + "home/alice/x",
    "/" + "home/nobody/x",
    "`/" + USERS + "/alice${character}one/.ssh`",
    "`/" + "home/nobody${suffix}/x`",
  ]) {
    assert.deepEqual(classifyPublicContent("notes.md", text), [], text);
  }
  for (const text of ["/" + USERS + "/zq7user/x", "/" + USERS + "/zq7user${suffix}/x", "/" + "home/zq7user/x"]) {
    assert.ok(classifyPublicContent("notes.md", text).length > 0, text);
  }
});

test("public content: placeholders, variables and role addresses are not findings", () => {
  for (const name of PLACEHOLDER_USERS) {
    const forms = ["/" + USERS + `/${name}/x`, "C:\\" + USERS + `\\${name}\\x`, "/" + `home/${name}/x`];
    if (/^[A-Za-z0-9]+$/.test(name)) forms.push("/-" + USERS + `-${name}-work/`);
    for (const form of forms) assert.deepEqual(classifyPublicContent("notes.md", form), [], form);
  }
  for (const text of [
    "/" + "home/node/app",
    "$HOME/x and ${HOME}/x",
    "/" + USERS + "/<you>/x",
    "/" + USERS + "/${USER}/x",
    "/" + USERS + "/$USER/x",
    "/" + USERS + "/{user}/x",
    "/" + USERS + "/.config/x",
    "/" + USERS + "/alice.",
    "/var/lib/home/jdoe",
    "/opt/cache/claude-501",
    "/tmp/claude/x",
    "<session-uuid>/scratchpad",
    "a note about @gmail.com addresses",
    "keys/sshd_config",
    "noreply@example.com",
    // Not another user's home: an approximation, a bare tilde, a strikethrough.
    "a constant ~len/4 tokens",
    "~/work and ~" + "/.config",
    "~~struck/out~~",
    // Not a home directory: a path below /home, and a host named home.
    "/srv/data/" + "home/jdoe",
    "https://" + "home/jdoe",
    // Not a workspace page: a bare domain.
    "https://notion" + ".so/",
    // Placeholder account ids.
    "arn:" + "aws:iam::123456789012:role/x",
    "123456789012" + ".dkr.ecr.us-east-1.amazonaws.com/x",
    // Dotted quads that are not hosts, and hosts in private, documentation or conventional ranges.
    "oid(\"2.5.29" + ".19\")",
    "browserVersion: \"149.0" + ".0.0\"",
    "{ address: \"93.184" + ".216.34\" }",
    "http://192.168" + ".1.10:8080/",
    "http://10.0" + ".0.1/",
    "ssh admin@" + "203.0.113.7",
    "ECONNREFUSED 1.2" + ".3.4:443",
    "dns 8.8.8" + ".8:53",
    "version 1.2.3" + ".4.5/x",
  ]) {
    assert.deepEqual(classifyPublicContent("notes.md", text), [], text);
  }
  for (const role of ROLE_ADDRESSES) {
    assert.deepEqual(classifyPublicContent("SECURITY.md", `${role}@` + "futureagi.com"), [], role);
  }
  assert.equal(classifyPublicContent("CODE_OF_CONDUCT.md", "conduct@" + "futureagi.com").length, 0);
  assert.equal(classifyPublicContent("scripts/release/x.mjs", "Future AGI <oss@" + "futureagi.com>").length, 0);
  assert.equal(classifyPublicContent("scripts/release/x.mjs", "ossa@" + "futureagi.com")[0]?.category, "personal-email");
  assert.equal(classifyPublicContent("CODE_OF_CONDUCT.md", "jdoe@" + "futureagi.com")[0]?.category, "personal-email");
});

test("public content: findings are reported by line, once per rule family per line", () => {
  const text = [
    "clean",
    "/" + USERS + "/jdoe/a and /" + USERS + "/jdoe/b",
    "clean",
    "/private/tmp/" + "claude-501/-" + USERS + "-jdoe-work/x",
  ].join("\r\n");
  assert.deepEqual(classifyPublicContent("notes.md", text).map(({ path, category }) => [path, category]), [
    ["notes.md:2", "personal-path"],
    ["notes.md:4", "personal-path"],
    ["notes.md:4", "agent-session-path"],
  ]);
});

test("public content: binary files (any NUL byte) are skipped", () => {
  const NUL = String.fromCharCode(0);
  assert.deepEqual(classifyPublicContent("assets/x.png", `PNG${NUL}` + "/" + USERS + "/jdoe/x"), []);
});

test("public content: an allowlist entry exempts one rule in one exact file", () => {
  const riskPath = "packages/core/src/harness-os/model-planner/risk.ts";
  const denyList = 'const SECRET_FILES = ["vertex' + '-creds", ".netrc"];';
  const used = new Set();
  assert.deepEqual(classifyPublicContent(riskPath, denyList, { allowedHits: used }), []);
  assert.equal(used.size, 1);
  // The same token anywhere else is a finding, and the exemption does not cover the file's other rules.
  assert.equal(classifyPublicContent("packages/core/src/harness-os/model-planner/risk2.ts", denyList)[0]?.category,
    "owner-credential-path");
  assert.equal(classifyPublicContent(riskPath, "~/Documents/" + "keys/x")[0]?.category, "owner-credential-path");

  const webArena = "packages/cli/src/chat/tui/browser-grounding.test.ts";
  assert.deepEqual(classifyPublicContent(webArena, "customer: jdoe@" + "hotmail.com"), []);
  assert.equal(classifyPublicContent(webArena, "jdoe@" + "futureagi.com")[0]?.category, "personal-email");

  assert.deepEqual(
    CONTENT_ALLOWLIST.map(({ path, rule }) => [path, rule]),
    [
      [riskPath, "vertex-key-file"],
      ["bench/harnesses/tui-real-simulation/pty-harness/exact-final-answer.test.mjs", "personal-email-domain"],
      [webArena, "personal-email-domain"],
      ["packages/core/src/one-key-gateway.test.ts", "tilde-user-home"],
      ["packages/cli/src/connect/models-dev-snapshot.ts", "tilde-user-home"],
      ["packages/cli/src/chat/local-diagnostics.test.ts", "linux-home-directory"],
      ["scripts/docs/generators.test.mjs", "linux-home-directory"],
      ["scripts/release/licenses/color-convert-3f0e0d4e.LICENSE.txt", "personal-email-domain"],
    ],
  );
});

test("public content: a stale allowlist entry is a failure", () => {
  const allowlist = [
    { path: "a.ts", rule: "vertex-key-file", reason: "fixture" },
    { path: "b.ts", rule: "personal-email-domain", reason: "fixture" },
  ];
  const used = new Set();
  classifyPublicContent("a.ts", "vertex" + "-creds", { allowlist, allowedHits: used });
  classifyPublicContent("b.ts", "nothing to see", { allowlist, allowedHits: used });
  const stale = checkContentAllowlist(["a.ts", "b.ts"], used, allowlist);
  assert.deepEqual(stale.map(({ path, category }) => [path, category]), [["b.ts", "content-allowlist-stale"]]);
  // An untracked file is stale too, whatever it was recorded as using.
  const untracked = checkContentAllowlist(["b.ts"], used, allowlist);
  assert.deepEqual(untracked.map(({ path }) => path), ["a.ts", "b.ts"]);
});

test("public content: the checker and this test do not match their own rules", () => {
  for (const file of ["./check-repository-hygiene.mjs", "./check-repository-hygiene.test.mjs"]) {
    const path = fileURLToPath(new URL(file, import.meta.url));
    assert.deepEqual(classifyPublicContent(file.slice(2), readFileSync(path, "utf8")), [], file);
  }
});

test("checker reports a personal path in a tracked Markdown file by file:line and pattern", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  writeFileSync(join(repositoryRoot, "notes.md"), "/" + USERS + "/jdoe/x\n");
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
  execFileSync("git", ["add", "notes.md"], { cwd: repositoryRoot });

  const result = checkRepositoryHygiene(repositoryRoot, { publicProgramFiles: new Set(), contentAllowlist: [] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.contentViolations.map(({ path, category }) => [path, category]), [
    ["notes.md:1", "personal-path"],
  ]);

  const cli = spawnSync(process.execPath, [checkerPath], { cwd: repositoryRoot, encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /- notes\.md:1: matches .*\[personal-path\]/);
});

test("checker flags a README code block that imports @omega/* and accepts @future-agi/omega-*", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  const fence = (specifier) => `# Public\n\n\`\`\`ts\nimport { agent } from "${specifier}";\n\`\`\`\n`;
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
  const check = (specifier) => {
    writeFileSync(join(repositoryRoot, "README.md"), fence(specifier));
    execFileSync("git", ["add", "README.md"], { cwd: repositoryRoot });
    const result = checkRepositoryHygiene(repositoryRoot, { publicProgramFiles: new Set(), contentAllowlist: [] });
    return result.contentViolations
      .filter(({ category }) => category === "readme-published-scope")
      .map(({ path, category }) => [path, category]);
  };

  assert.deepEqual(check("@omega/core"), [["README.md", "readme-published-scope"]]);
  assert.deepEqual(check("@future-agi/omega-core"), []);
});

test("checker reports one finding, not two, when the source rule and the content rule agree", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  mkdirSync(join(repositoryRoot, "src"));
  writeFileSync(join(repositoryRoot, "src/provider.mjs"), "const root = \"/" + USERS + "/jdoe/work\";\n");
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
  execFileSync("git", ["add", "src/provider.mjs"], { cwd: repositoryRoot });
  const result = checkRepositoryHygiene(repositoryRoot, { publicProgramFiles: new Set(), contentAllowlist: [] });
  assert.deepEqual(result.contentViolations.map(({ path, category }) => [path, category]), [
    ["src/provider.mjs:1", "personal-path"],
  ]);
  assert.deepEqual(result.sourceViolations, []);
});

/**
 * `.gitignore` carries the same boundary as the tree rules, so `git add` refuses internal material
 * before the checker has to. The ignore rules are asked with `--no-index`, which answers for the
 * rules alone: a tracked path is exempt from them and would make every probe look covered.
 */
const PUBLIC_BOUNDARY_IGNORE_RULES = [
  "/archive/",
  "/docs/consolidation/",
  "/docs/context-reports/",
  "/docs/papers/",
  "/docs/research/",
  "/docs/testing/",
  "/docs/programs/*",
  "!/docs/programs/memory-representation/",
  "!/docs/programs/memory-vs-cognee-deep.md",
  "",
  "*.sqlite.evidence/",
  "**/pty-harness/evidence/",
  "**/" + "scratch" + "pad/",
];

function ignoreCoverage(t, lines, options) {
  const root = temporaryDirectory(t);
  execFileSync("git", ["-C", root, "init", "--quiet"]);
  writeFileSync(join(root, ".gitignore"), `${lines.join("\n")}\n`);
  return checkInternalIgnoreCoverage(root, options);
}

test("ignore coverage: the public-boundary rules ignore every probe and no published file", (t) => {
  assert.deepEqual(INTERNAL_IGNORE_PROBES, [
    ...INTERNAL_DIRECTORY_PREFIXES.map((prefix) => `${prefix}__probe__.md`),
    "docs/programs/__probe__/README.md",
    "bench/harnesses/x/pty-harness/evidence/__probe__",
    "a/b.sqlite.evidence/__probe__",
  ]);
  assert.deepEqual(ignoreCoverage(t, PUBLIC_BOUNDARY_IGNORE_RULES), []);
});

test("ignore coverage: dropping an internal directory rule is a failure naming its probe", (t) => {
  const violations = ignoreCoverage(t, PUBLIC_BOUNDARY_IGNORE_RULES.filter((line) => line !== "/docs/testing/"));
  assert.deepEqual(violations.map(({ path, category }) => [path, category]), [
    ["docs/testing/__probe__.md", "internal-material-not-ignored"],
  ]);
});

test("ignore coverage: dropping a published-directory negation is a failure for every file in it", (t) => {
  const violations = ignoreCoverage(t,
    PUBLIC_BOUNDARY_IGNORE_RULES.filter((line) => line !== "!/docs/programs/memory-representation/"));
  const memoryRep = [...PUBLIC_PROGRAM_FILES].filter((path) => path.startsWith("docs/programs/memory-representation/"));
  assert.ok(memoryRep.length > 0);
  assert.deepEqual(violations.map(({ category }) => category), memoryRep.map(() => "public-file-ignored"));
  assert.deepEqual(violations.map(({ path }) => path).sort(), memoryRep.sort());
  assert.match(violations[0].reason, /\/docs\/programs\/\*/);
});

test("ignore coverage: an unanswerable question is a failure, not a pass", (t) => {
  const violations = ignoreCoverage(t, PUBLIC_BOUNDARY_IGNORE_RULES, { checkIgnore: () => null });
  assert.deepEqual(violations.map(({ path, category }) => [path, category]), [
    [".gitignore", "internal-ignore-unanswerable"],
  ]);
});

/**
 * End to end through the CLI with every default: a repository that holds exactly the published
 * program files and the allowlisted fixtures, under the public-boundary `.gitignore`, passes; one
 * personal path in a Markdown file fails it.
 */
test("checker passes a clean public tree and fails it on one personal path", (t) => {
  const repositoryRoot = temporaryDirectory(t);
  const write = (path, content) => {
    mkdirSync(join(repositoryRoot, path, ".."), { recursive: true });
    writeFileSync(join(repositoryRoot, path), content);
  };
  write(".gitignore", `${PUBLIC_BOUNDARY_IGNORE_RULES.join("\n")}\n`);
  write("README.md", "# Public\n");
  for (const path of PUBLIC_PROGRAM_FILES) write(path, "# Published evidence\n");
  const allowedContent = {
    "vertex-key-file": 'export const SECRET_FILE_NAMES = ["vertex' + '-creds", ".netrc"];\n',
    "personal-email-domain": 'const customer = "jdoe@' + 'hotmail.com";\n',
    "linux-home-directory": 'const lookalike = "/' + 'home/jdoe/x";\n',
    "tilde-user-home": 'const id = "~' + 'acme/model";\n',
  };
  for (const { path, rule } of CONTENT_ALLOWLIST) write(path, allowedContent[rule]);
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
  execFileSync("git", ["add", "--all"], { cwd: repositoryRoot });

  const run = () => spawnSync(process.execPath, [checkerPath], { cwd: repositoryRoot, encoding: "utf8" });
  const clean = run();
  assert.equal(clean.stderr, "");
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /passed/);

  write("notes.md", "see /" + USERS + "/jdoe/x for details\n");
  execFileSync("git", ["add", "notes.md"], { cwd: repositoryRoot });
  const dirty = run();
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /- notes\.md:1: matches .*\[personal-path\]/);
  assert.equal(dirty.stderr.trim().split("\n").length, 2, dirty.stderr);

  // Injected tracker id, ruling reference, and tracker-named paths (ome/rl) fail the gate and pass once cleaned.
  write(
    "notes.md",
    [
      "tracked regression (" + "OME" + "-1234)",
      "kept per owner " + "ruling: names only",
      "timeout exception (RL " + "ruling, fix set 7)",
      "",
    ].join("\n"),
  );
  const badPath = "packages/demo/src/feature-" + "ome" + "1234.test.ts";
  const badRlPath = "packages/demo/src/" + "rl" + "2203-boot.test.ts";
  write(badPath, "export const ok = true;\n");
  write(badRlPath, "export const boot = true;\n");
  execFileSync("git", ["add", "notes.md", badPath, badRlPath], { cwd: repositoryRoot });
  const trackerDirty = run();
  assert.equal(trackerDirty.status, 1);
  assert.match(trackerDirty.stderr, /- notes\.md:1: matches .*\[program-ruling-id\].*\[internal-identifier\]/);
  assert.match(trackerDirty.stderr, /- notes\.md:2: matches .*\[program-ruling-id\].*\[internal-identifier\]/);
  assert.match(trackerDirty.stderr, /- notes\.md:3: matches .*\[program-ruling-id\].*\[internal-identifier\]/);
  assert.match(trackerDirty.stderr, new RegExp(`- ${badPath}: .*\\[internal-tracker-path\\]`));
  assert.match(trackerDirty.stderr, new RegExp(`- ${badRlPath}: .*\\[internal-tracker-path\\]`));

  write("notes.md", "tracked regression\n");
  execFileSync("git", ["mv", badPath, "packages/demo/src/feature.test.ts"], { cwd: repositoryRoot });
  execFileSync("git", ["mv", badRlPath, "packages/demo/src/boot.test.ts"], { cwd: repositoryRoot });
  execFileSync("git", ["add", "notes.md"], { cwd: repositoryRoot });
  const cleaned = run();
  assert.equal(cleaned.stderr, "");
  assert.equal(cleaned.status, 0);
});

test("public tree: tracked paths must not carry internal tracker ids", () => {
  for (const path of [
    "packages/cli/src/chat/memory-dedupe-" + "ome" + "1134.test.ts",
    "packages/cli/src/dev/" + "rl" + "2203-boot-identity.test.ts",
    "packages/core/test-support/" + "ome" + "82-adversary/cases.mjs",
    "packages/studio-ui/e2e/" + "ome" + "925-cold-load-shell.spec.ts",
  ]) {
    assert.equal(classifyPublicTreePath(path)?.category, "internal-tracker-path", path);
  }
  for (const path of [
    "packages/core/src/omega-runtime.ts",
    "packages/cli/src/url-parser.test.ts",
    "packages/cli/src/curl-runner.test.ts",
  ]) {
    assert.equal(classifyPublicTreePath(path), null, path);
  }
});

test("public content: non-tracker strings near OME and RL stay clean", () => {
  assert.deepEqual(
    classifyPublicContent("packages/core/src/sample.ts", [
      "const home = process.env.OMEGA_HOME;",
      "// Heavier rungs (distillation, RL, full-retrain) proceed to training.",
      "const readRL = () => ({});",
      "// Short or embedded tokens: OME12, RL190, some1234, curl1906.",
    ].join("\n")),
    [],
  );
});

test("public content: hygiene gate fails on injected unhyphenated tracker id fixtures", (t) => {
  const omeFixture = "OME" + "905";
  const rlFixture = "RL" + "1906";

  const omeViolations = classifyPublicContent(
    "packages/demo/src/fixture.test.ts",
    `describe("${omeFixture} bearer gate", () => {});\n`,
  );
  assert.equal(omeViolations.length, 1);
  assert.equal(omeViolations[0].category, "internal-identifier");
  assert.match(omeViolations[0].reason, /\[program-ruling-id\]/);

  const rlViolations = classifyPublicContent(
    "packages/demo/src/fixture.test.ts",
    `// literal split guard (${rlFixture} r2).\n`,
  );
  assert.equal(rlViolations.length, 1);
  assert.equal(rlViolations[0].category, "internal-identifier");
  assert.match(rlViolations[0].reason, /\[program-ruling-id\]/);

  const repositoryRoot = temporaryDirectory(t);
  const write = (file, content) => {
    mkdirSync(join(repositoryRoot, file, ".."), { recursive: true });
    writeFileSync(join(repositoryRoot, file), content);
  };
  execFileSync("git", ["init", "-q"], { cwd: repositoryRoot });
  write(
    ".gitignore",
    [
      ...INTERNAL_DIRECTORY_PREFIXES.map((prefix) => `/${prefix}`),
      "/docs/programs/*/",
      "!/docs/programs/memory-representation/",
      "/docs/programs/memory-representation/*",
      "!/docs/programs/memory-representation/README.md",
      "**/pty-harness/evidence/",
      "*.sqlite.evidence/",
      "",
    ].join("\n"),
  );
  for (const file of PUBLIC_PROGRAM_FILES) write(file, "# published\n");
  write("notes.md", `injected ${omeFixture}\ninjected ${rlFixture}\n`);
  execFileSync("git", ["add", "."], { cwd: repositoryRoot });

  const dirty = spawnSync(process.execPath, [checkerPath], { cwd: repositoryRoot, encoding: "utf8" });
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /- notes\.md:1: matches .*\[program-ruling-id\].*\[internal-identifier\]/);
  assert.match(dirty.stderr, /- notes\.md:2: matches .*\[program-ruling-id\].*\[internal-identifier\]/);
});

test("checker flags relative packages/ module imports in cookbooks while allowing published names and CLI binary paths", (t) => {
  assert.deepEqual(
    classifyCookbookImports(
      "examples/cookbook/62-signed-webhook-agent/index.mjs",
      [
        "// Example comment referencing ../../../packages/gateway/dist/index.js",
        'import { agent } from "@future-agi/omega-core";',
        'import { createGatewayRunner } from "../../../packages/gateway/dist/index.js";',
        'const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));',
        'const HARNESS = join(HERE, "../../../packages/agent-harness/dist/cli.js");',
        'const mod = await import("../../../packages/core/dist/index.js");',
        'const req = require("../../../packages/sdk/dist/index.js");',
      ].join("\n"),
    ).map(({ path, category }) => [path, category]),
    [
      ["examples/cookbook/62-signed-webhook-agent/index.mjs:3", "cookbook-relative-package-import"],
      ["examples/cookbook/62-signed-webhook-agent/index.mjs:6", "cookbook-relative-package-import"],
      ["examples/cookbook/62-signed-webhook-agent/index.mjs:7", "cookbook-relative-package-import"],
    ],
  );

  assert.deepEqual(
    classifyCookbookImports(
      "examples/cookbook/62-signed-webhook-agent/README.md",
      [
        "# Cookbook 62",
        "",
        "```bash",
        "node packages/cli/dist/index.js --help",
        "```",
        "",
        "```js",
        'import { createGatewayRunner } from "@future-agi/omega-gateway";',
        'import { bad } from "../../../packages/gateway/dist/index.js";',
        "```",
      ].join("\n"),
    ).map(({ path, category }) => [path, category]),
    [["examples/cookbook/62-signed-webhook-agent/README.md:9", "cookbook-relative-package-import"]],
  );

  const repositoryRoot = temporaryDirectory(t);
  mkdirSync(join(repositoryRoot, "examples/cookbook/99-demo"), { recursive: true });
  writeFileSync(
    join(repositoryRoot, "examples/cookbook/99-demo/index.mjs"),
    'import { createGatewayRunner } from "../../../packages/gateway/dist/index.js";\n',
  );
  execFileSync("git", ["init", "--quiet"], { cwd: repositoryRoot });
  execFileSync("git", ["add", "examples/cookbook/99-demo/index.mjs"], { cwd: repositoryRoot });
  const dirty = checkRepositoryHygiene(repositoryRoot, { publicProgramFiles: new Set(), contentAllowlist: [] });
  assert.equal(dirty.ok, false);
  assert.deepEqual(
    dirty.contentViolations.map(({ path, category }) => [path, category]),
    [["examples/cookbook/99-demo/index.mjs:1", "cookbook-relative-package-import"]],
  );
});

test("README.md internal #anchor links all resolve to real heading slugs", () => {
  const md = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  const slugs = new Set();
  const counts = new Map();
  for (const line of md.split("\n")) {
    // Explicit HTML anchors (<a id="..."></a>) are valid link targets too.
    for (const a of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) slugs.add(a[1]);
    const m = /^#{1,6}\s+(.+)$/.exec(line);
    if (!m) continue;
    let headingText = "";
    let insideTag = false;
    for (const ch of m[1].trim().toLowerCase()) {
      if (ch === "<") {
        insideTag = true;
        continue;
      }
      if (ch === ">") {
        insideTag = false;
        continue;
      }
      if (!insideTag) headingText += ch;
    }
    const slug = headingText
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .replace(/\s/g, "-");
    const n = counts.get(slug) ?? 0;
    counts.set(slug, n + 1);
    slugs.add(n === 0 ? slug : `${slug}-${n}`);
  }
  const broken = [];
  md.split("\n").forEach((line, idx) => {
    for (const m of line.matchAll(/\]\(#([^)]+)\)/g)) {
      if (!slugs.has(m[1])) broken.push(`README.md:${idx + 1} #${m[1]}`);
    }
  });
  assert.deepEqual(broken, []);
});
