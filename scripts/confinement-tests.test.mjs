import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXPECTED_SKIPS,
  STATES,
  isSelected,
  judge,
  judgeState,
  SELECTION,
  selectFiles,
  testsOf,
  titled,
} from "./confinement-tests.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");
const WORKFLOW = read(".github/workflows/confinement.yml");
const FILE = "packages/core/src/sandbox-a.test.ts";
const row = (title, status, file = FILE) => ({ file, titles: ["live", title], status });
const verdict = (over) =>
  judge({
    files: [FILE],
    tests: [row("runs", "passed")],
    expectedSkips: [],
    quarantine: [],
    ...over,
  });

/** A `paths` pattern as GitHub matches it: `*` stops at `/`, `**` does not. */
const matcher = (pattern) =>
  new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*|\*/g, (star) => (star === "**" ? ".*" : "[^/]*"))}$`,
  );
const PATHS = [...WORKFLOW.slice(0, WORKFLOW.indexOf("  push:")).matchAll(/^ {6}- "(.+)"$/gm)].map(
  (match) => match[1],
);

test("a run whose tests all passed has no problem", () => {
  assert.deepEqual(verdict({}), { problems: [], quarantined: [] });
});

test("a skipped, pending or todo test is a problem unless EXPECTED_SKIPS names it", () => {
  for (const status of ["skipped", "pending", "todo", "disabled"]) {
    const tests = [row("runs", "passed"), row("starts a sandbox", status)];
    assert.deepEqual(verdict({ tests }).problems, [
      `${FILE} > live > starts a sandbox: did not run (${status})`,
    ]);
    for (const title of ["live", "starts a sandbox"]) {
      assert.deepEqual(verdict({ tests, expectedSkips: [{ file: FILE, title }] }).problems, []);
    }
    assert.equal(
      verdict({ tests, expectedSkips: [{ file: "packages/core/src/b.test.ts", title: "live" }] })
        .problems.length,
      2,
    );
  }
});

test("an expected skip is named by a title, the part before its colon, or the full path, and by nothing shorter", () => {
  const titles = ["controls machine", "F6: reads the id"];
  for (const title of [
    "controls machine",
    "F6",
    "F6: reads the id",
    "controls machine > F6: reads the id",
  ])
    assert.ok(titled(title, titles), title);
  for (const title of ["controls", "F", "reads the id", "controls local > F6: reads the id"])
    assert.ok(!titled(title, titles), title);
});

test("a failed test is a problem even when EXPECTED_SKIPS or the quarantine names it", () => {
  const tests = [row("runs", "passed"), row("breaks", "failed"), row("skips", "skipped")];
  const quarantine = [
    { package: "packages/core", file: "src/sandbox-a.test.ts", tests: ["live breaks"] },
  ];
  assert.deepEqual(
    verdict({ tests, expectedSkips: [{ file: FILE, title: "live" }], quarantine }).problems,
    [`${FILE} > live > breaks: failed`],
  );
});

test("a file that is missing, or in which nothing passed, is a problem", () => {
  const problem = `${FILE}: none of its tests passed`;
  assert.deepEqual(verdict({ tests: [] }).problems, [problem]);
  assert.deepEqual(
    verdict({ tests: [row("a", "skipped")], expectedSkips: [{ file: FILE, title: "a" }] }).problems,
    [problem],
  );
});

test("an expected skip that no longer skips is a problem", () => {
  assert.match(
    verdict({ expectedSkips: [{ file: FILE, title: "runs" }] }).problems.join(),
    /no such test was skipped/,
  );
});

test("quarantined tests and files are reported as not run", () => {
  const tests = [row("runs", "passed"), row("flaky", "skipped"), row("other", "skipped")];
  const entry = { package: "packages/core", file: "src/sandbox-a.test.ts" };
  assert.deepEqual(verdict({ tests, quarantine: [{ ...entry, tests: ["live flaky"] }] }), {
    problems: [`${FILE} > live > other: did not run (skipped)`],
    quarantined: [`${FILE} > live > flaky`],
  });
  assert.deepEqual(verdict({ tests: [], quarantine: [entry] }), {
    problems: [],
    quarantined: [FILE],
  });
});

test("vitest's report is read by repository path, with every describe title", () => {
  const report = {
    testResults: [
      {
        name: path.join(ROOT, FILE),
        assertionResults: [{ ancestorTitles: ["a", "b"], title: "c", status: "passed" }],
      },
    ],
  };
  assert.deepEqual(testsOf(report), [{ file: FILE, titles: ["a", "b", "c"], status: "passed" }]);
});

test("a new test file is picked by its switch, without an edit to the script", () => {
  const seatbelt =
    'const SEATBELT = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);';
  assert.ok(isSelected("darwin", "packages/cli/src/new.test.ts", seatbelt));
  assert.ok(!isSelected("darwin", "packages/cli/src/new.test.ts", "it('x')"));
  assert.ok(
    isSelected(
      "linux",
      "packages/core/src/sandbox-new.test.ts",
      "const live = probeLinuxMountConfinement().ok;",
    ),
  );
  assert.ok(
    !isSelected(
      "linux",
      "packages/core/src/sandbox-new.docker.test.ts",
      "probeLinuxMountConfinement()",
    ),
  );
});

test("the selection finds the live files, and every expected skip belongs to one and says why", () => {
  const known = {
    darwin: [
      "core/src/sandbox-seatbelt-profile",
      "core/src/sandbox-confined-delete",
      "core/src/terminal-exec-command",
      "cli/src/surface-shell-confinement",
      "cli/src/delegated-work-review-merge-git-confinement",
      "cli/src/society/share-tools-sandbox",
    ],
    linux: [
      "core/src/sandbox-linux-mount-confinement",
      "core/src/sandbox-linux-landlock",
      "core/src/sandbox-network-linux-egress",
      "cli/src/chat/orchestration-script-confinement",
      "cli/src/chat/orchestration-script-launcher",
    ],
  };
  for (const platform of Object.keys(SELECTION)) {
    const files = selectFiles(platform);
    assert.ok(files.length >= SELECTION[platform].atLeast, `${platform}: ${files.length} files`);
    for (const name of known[platform])
      assert.ok(files.includes(`packages/${name}.test.ts`), `${platform}: ${name}`);
    for (const skip of EXPECTED_SKIPS[platform]) {
      assert.ok(files.includes(skip.file), skip.file);
      assert.ok(skip.reason.length > 10, `${skip.file} > ${skip.title} has a reason`);
    }
  }
});

test("the workflow runs for a change to any selected file and on every push to develop, and nothing in it can hide a red", () => {
  assert.ok(PATHS.length > 10);
  const matchers = PATHS.map(matcher);
  for (const file of new Set([...selectFiles("darwin"), ...selectFiles("linux")])) {
    assert.ok(
      matchers.some((pattern) => pattern.test(file)),
      `no path filter matches ${file}`,
    );
  }
  assert.doesNotMatch(PATHS.join(""), /[{}]/, "GitHub has no brace patterns");
  assert.match(WORKFLOW, /^ {2}push:\n {4}branches: \[develop\]$/m);
  assert.equal(WORKFLOW.match(/^ {8}run: node scripts\/confinement-tests\.mjs$/gm)?.length, 2);
  // The one condition allowed runs a step even after a red one; it can skip nothing that ran before it.
  assert.doesNotMatch(
    WORKFLOW,
    /continue-on-error|\|\| true|^ +if:(?! \$\{\{ !cancelled\(\) \}\}$)/m,
  );
});

test("the workflow pulls the image that the Docker launcher uses", () => {
  const image = /ORCHESTRATION_DOCKER_IMAGE = "([^"]+)"/.exec(
    read("packages/cli/src/chat/orchestration-script-launcher-docker.ts"),
  )[1];
  assert.ok(WORKFLOW.includes(`docker pull ${image}\n`));
});

test("the tests of a state must run and pass", () => {
  const file = "packages/core/src/a.test.ts";
  const wanted = [{ file, title: "live L4" }];
  const at = (status, titles = ["live", "live L4: a caller"]) => ({ file, titles, status });
  assert.deepEqual(
    judgeState(wanted, [at("passed"), at("skipped", ["live", "live L3: other"])]),
    [],
  );
  assert.equal(judgeState(wanted, [at("skipped")]).length, 1);
  assert.equal(judgeState(wanted, [at("failed")]).length, 1);
  assert.equal(judgeState(wanted, []).length, 1);
  assert.equal(
    judgeState(wanted, [{ ...at("passed"), file: "packages/core/src/b.test.ts" }]).length,
    1,
  );
});

test("the Linux job runs every state, and the skips that name a state are its tests", () => {
  const steps = [...WORKFLOW.matchAll(/node scripts\/confinement-tests\.mjs --state (\S+)$/gm)];
  assert.deepEqual(steps.map((match) => match[1]).sort(), Object.keys(STATES).sort());
  const key = ({ file, title }) => `${file} > ${title}`;
  for (const [name, wanted] of Object.entries(STATES)) {
    const skips = EXPECTED_SKIPS.linux.filter((skip) => skip.reason.startsWith(`--state ${name} `));
    assert.deepEqual(skips.map(key).sort(), wanted.map(key).sort(), name);
  }
});
