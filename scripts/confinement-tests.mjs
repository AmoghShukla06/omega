#!/usr/bin/env node
/**
 * Runs the confinement tests of this operating system and proves that they RAN. The tests that start
 * a real sandbox skip themselves on a machine without the mechanism (macOS seatbelt; Linux user,
 * mount and network namespaces, Landlock, bubblewrap), so a green vitest run alone says nothing.
 * This picks the test files, runs them, reads vitest's JSON reports and fails when
 *
 *   - a test failed, or vitest did;
 *   - a selected file is missing from the report, or none of its tests passed;
 *   - a test did not run and EXPECTED_SKIPS does not name it;
 *   - an entry of EXPECTED_SKIPS matches no skipped test any more.
 *
 * A test that test/quarantine.json switches off is printed as NOT RUN.
 *
 *   node scripts/confinement-tests.mjs                            run this machine's files
 *   node scripts/confinement-tests.mjs --list [--platform linux]  print the files only
 *
 * Exit codes: 0 every test ran and passed; 1 a problem above; 2 bad arguments.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryActive, readQuarantine } from "./lib/test-quarantine.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["packages/core", "packages/cli"];

/** Test files another job or a keyed run owns. */
const ELSEWHERE = /\.(live|docker|postgres|integration)\.test\.ts$/;

/**
 * Which files hold the live tests of a platform. A file is picked by the switch its own tests use, so
 * a new file needs no edit here; `names` adds the files whose tests take the same path with no switch.
 * `atLeast` stops a renamed switch from emptying the selection unnoticed.
 */
export const SELECTION = {
  darwin: {
    switches:
      /(?:runIf|skipIf)\([^\n]*"darwin"|= process\.platform === "darwin"(?:;| && existsSync\((?:MACOS_SEATBELT_EXECUTABLE|"\/usr\/bin\/sandbox-exec")\))/,
    names: /confinement|kernel-rules|temp-directory|shell-line-guard|execution-verifier/,
    not: /linux|orchestration/,
    atLeast: 45,
  },
  linux: {
    switches:
      /process\.platform [!=]== "linux"|probeLinux\w+\(|probeSandbox\w+Namespace\(|hasRealOrchestrationLauncher\(/,
    names: /sandbox-linux|orchestration-script-(?:confinement|launcher)/,
    only: /sandbox|confinement|orchestration-script|execution-verifier|temp-directory/,
    not: /sandbox-docker|docker-daemon|docker-defaults|managed-sandbox|sandbox-conformance|adapter-container/,
    atLeast: 25,
  },
};

/**
 * Tests that cannot run on the platform's CI runner, by file and by the title of the test or of a
 * describe block around it: the whole title, its part before a colon, or the full `describe > test`
 * path where one title is used twice. Everything else must run.
 */
export const EXPECTED_SKIPS = {
  darwin: [
    {
      file: "packages/core/src/harness-os/sandbox/task-scope-primitive-dispatch.test.ts",
      title: "primitive task controls machine > F6-IDENTITY-001",
      reason: "only the local variant reads the macOS machine id",
    },
    {
      file: "packages/core/src/sandbox-read-only-paths.test.ts",
      title: "LocalSandbox readOnlyPaths under the Linux mount namespace (on by default)",
      reason: "Linux; confinement-linux runs it",
    },
    {
      file: "packages/core/src/sandbox-read-only-paths.test.ts",
      title: "LocalSandbox readOnlyPaths under Landlock when the mount namespace is unavailable",
      reason: "Linux; confinement-linux runs it",
    },
    {
      file: "packages/core/src/sandbox-read-only-paths.test.ts",
      title:
        "a fork chain that outruns the supervisor makes the run a violation, or it ends with the command",
      reason: "Linux; confinement-linux runs it",
    },
    {
      file: "packages/cli/src/delegated-work-review-merge-git-allowlist.test.ts",
      title:
        "delegated-work review and merge run git on an allowlist: refused where no kernel confinement holds",
      reason: "needs a system without seatbelt; the Linux test jobs run it",
    },
    {
      file: "packages/cli/src/delegated-work-review-merge-git-confinement.test.ts",
      title:
        "delegated-work review and merge git where no kernel confinement holds (Linux, the rig)",
      reason: "needs a system without seatbelt; the Linux test jobs run it",
    },
    {
      file: "packages/cli/src/delegated-work-review-merge-git-confinement.test.ts",
      title: "DW-GIT-CONFINED-PREFERENCES-WRITE",
      reason:
        "not run here: acts on the host itself; only the disposable VM harness may run it (OMEGA_DARWIN_HOST_PROBES)",
    },
    {
      file: "packages/cli/src/delegated-work-review-merge-git-confinement.test.ts",
      title: "DW-GIT-CONFINED-SYSV-IPC",
      reason:
        "not run here: acts on the host itself; only the disposable VM harness may run it (OMEGA_DARWIN_HOST_PROBES)",
    },
    {
      file: "packages/cli/src/delegated-work-review-merge-git-patch-symlink.test.ts",
      title:
        "delegated-work review and merge git: r7 escapes: refused where no kernel confinement holds",
      reason: "needs a system without seatbelt; the Linux test jobs run it",
    },
    {
      file: "packages/cli/src/delegated-work-review-merge-git-symlink-submodule.test.ts",
      title:
        "delegated-work review and merge git: r6 escapes: refused where no kernel confinement holds",
      reason: "needs a system without seatbelt; the Linux test jobs run it",
    },
    {
      file: "packages/cli/src/delegated-work-review-merge-run.test.ts",
      title:
        "delegated-work review and merge commands run by default: refused where no kernel confinement holds",
      reason: "needs a system without seatbelt; the Linux test jobs run it",
    },
    {
      file: "packages/cli/src/society/execution-verifier-confine.test.ts",
      title: "Linux or Windows with Node older than 25",
      reason: "not macOS; the Linux test jobs run it",
    },
    {
      file: "packages/cli/src/society/execution-verifier-escape.conformance.test.ts",
      title:
        "control: on macOS with Node 25 or later the runner confines, so these rows are not vacuous here",
      reason: "needs Node 25; CI runs Node 22",
    },
    {
      file: "packages/cli/src/society/execution-verifier.test.ts",
      title: "createExecutionVerifier python on Linux (REAL Landlock execution)",
      reason: "Linux; confinement-linux runs it",
    },
  ],
  linux: [
    {
      file: "packages/core/src/harness-os/sandbox/task-scope-primitive-dispatch.test.ts",
      title: "F6-IDENTITY-001",
      reason: "reads the macOS machine id; confinement-macos runs it",
    },
    {
      file: "packages/core/src/sandbox-linux-mount-sockgrp.test.ts",
      title: "live L4",
      reason: "needs a machine without newuidmap; the runner has it, and L3 needs it",
    },
    {
      file: "packages/core/src/sandbox-linux-mount-sockwd.test.ts",
      title: "live W2",
      reason: "needs a machine without newuidmap; the runner has it",
    },
    {
      file: "packages/core/src/sandbox-read-only-paths.test.ts",
      title: "LocalSandbox readOnlyPaths under macOS confinement",
      reason: "the macOS sandbox; confinement-macos runs it",
    },
    {
      file: "packages/core/src/sandbox-temp-directory.test.ts",
      title: "is writable by a command under macOS shell confinement",
      reason: "the macOS sandbox; confinement-macos runs it",
    },
    {
      file: "packages/core/src/sandbox-temp-isolation-confined.test.ts",
      title: "LocalSandbox confined writes and the shared temp tree (macOS seatbelt)",
      reason: "the macOS sandbox; confinement-macos runs it",
    },
    {
      file: "packages/cli/src/chat/orchestration-script-launcher.test.ts",
      title: "fails its real probe where AppArmor restricts unprivileged user namespaces (this VM)",
      reason: "needs the restriction that this job lifts",
    },
    {
      file: "packages/cli/src/chat/orchestration-script-launcher.test.ts",
      title: "ITEM 6",
      reason: "needs the restriction that this job lifts",
    },
    {
      file: "packages/cli/src/society/execution-verifier.test.ts",
      title: "createExecutionVerifier python and node (REAL confined execution)",
      reason: "the macOS sandbox; confinement-macos runs it",
    },
  ],
};

/** Whether an expected skip's `title` names the test with these describe and test titles. */
export function titled(title, titles) {
  return (
    titles.join(" > ") === title ||
    titles.some((own) => own === title || own.startsWith(`${title}:`))
  );
}

/** Whether the test file `file` (repository path) with source `text` belongs to `platform`'s run. */
export function isSelected(platform, file, text) {
  const { switches, names, only, not } = SELECTION[platform];
  if (ELSEWHERE.test(file) || not.test(file) || (only !== undefined && !only.test(file)))
    return false;
  return names.test(path.basename(file)) || switches.test(text);
}

/** The repository paths of the test files `platform` runs, sorted. */
export function selectFiles(platform, root = ROOT) {
  return PACKAGES.flatMap((dir) =>
    readdirSync(path.join(root, dir, "src"), { recursive: true })
      .map((name) => `${dir}/src/${String(name).split(path.sep).join("/")}`)
      .filter((file) => /\.test\.tsx?$/.test(file)),
  )
    .filter((file) => isSelected(platform, file, readFileSync(path.join(root, file), "utf8")))
    .sort();
}

/**
 * @param {{ files: string[], tests: Array<{ file: string, titles: string[], status: string }>,
 *   expectedSkips: ReadonlyArray<{ file: string, title: string }>,
 *   quarantine: ReadonlyArray<{ package: string, file: string, tests?: string[] }> }} run
 *   `titles` holds the describe titles and then the test's own; `quarantine` the entries active here.
 * @returns {{ problems: string[], quarantined: string[] }}
 */
export function judge({ files, tests, expectedSkips, quarantine }) {
  const problems = [];
  const quarantined = [];
  const used = new Set();
  for (const file of files) {
    const entries = quarantine.filter((entry) => `${entry.package}/${entry.file}` === file);
    if (entries.some((entry) => entry.tests === undefined)) {
      quarantined.push(file);
      continue;
    }
    const own = tests.filter((test) => test.file === file);
    if (!own.some((test) => test.status === "passed"))
      problems.push(`${file}: none of its tests passed`);
    for (const { titles, status } of own) {
      if (status === "passed") continue;
      const label = `${file} > ${titles.join(" > ")}`;
      const expected = expectedSkips.find(
        (skip) => skip.file === file && titled(skip.title, titles),
      );
      if (status === "failed") problems.push(`${label}: failed`);
      else if (entries.some((entry) => entry.tests.includes(titles.join(" "))))
        quarantined.push(label);
      else if (expected === undefined) problems.push(`${label}: did not run (${status})`);
      else used.add(expected);
    }
  }
  for (const skip of expectedSkips) {
    if (!used.has(skip)) {
      problems.push(
        `${skip.file} > ${skip.title}: listed in EXPECTED_SKIPS, but no such test was skipped; remove the entry`,
      );
    }
  }
  return { problems, quarantined };
}

/** The tests in a vitest JSON report, as `judge` takes them. */
export function testsOf(report, root = ROOT) {
  return (report.testResults ?? []).flatMap((result) =>
    (result.assertionResults ?? []).map((test) => ({
      file: path.relative(root, result.name).split(path.sep).join("/"),
      titles: [...(test.ancestorTitles ?? []), test.title],
      status: test.status,
    })),
  );
}

function run(platform, files) {
  const problems = [];
  const tests = [];
  const scratch = mkdtempSync(path.join(tmpdir(), "confinement-tests-"));
  for (const dir of PACKAGES) {
    const own = files
      .filter((file) => file.startsWith(`${dir}/`))
      .map((file) => file.slice(dir.length + 1));
    const reportPath = path.join(scratch, `${path.basename(dir)}.json`);
    const args = [
      "exec",
      "vitest",
      "run",
      // One file at a time: these tests share the machine. One puts an unreadable directory in /tmp to check that
      // the sandbox then refuses to start, which it also does for any other file's command at that moment.
      "--no-file-parallelism",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reportPath}`,
      ...own,
    ];
    const { status, signal } = spawnSync("pnpm", args, {
      cwd: path.join(ROOT, dir),
      stdio: "inherit",
    });
    if (status !== 0) problems.push(`${dir}: vitest ended with ${signal ?? `exit code ${status}`}`);
    try {
      tests.push(...testsOf(JSON.parse(readFileSync(reportPath, "utf8"))));
    } catch (error) {
      problems.push(
        `${dir}: no readable vitest report (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  rmSync(scratch, { recursive: true, force: true });
  const verdict = judge({
    files,
    tests,
    expectedSkips: EXPECTED_SKIPS[platform],
    quarantine: readQuarantine().filter((entry) => isEntryActive(entry, platform)),
  });
  problems.push(...verdict.problems);
  const count = (status) => tests.filter((test) => test.status === status).length;
  console.log(
    `\nconfinement-tests: ${files.length} files, ${count("passed")} tests passed, ${count("failed")} failed, ${tests.length - count("passed") - count("failed")} did not run.`,
  );
  for (const label of verdict.quarantined) console.log(`NOT RUN (test/quarantine.json) ${label}`);
  for (const problem of problems) console.error(`FAIL ${problem}`);
  return problems.length === 0 ? 0 : 1;
}

function main(argv) {
  const list = argv.includes("--list");
  const rest = argv.filter((arg) => arg !== "--list");
  const platform = rest.length === 0 ? process.platform : rest[1];
  if (
    (rest.length !== 0 && (rest.length !== 2 || rest[0] !== "--platform" || !list)) ||
    !Object.hasOwn(SELECTION, platform)
  ) {
    console.error(
      "usage: node scripts/confinement-tests.mjs [--list [--platform darwin|linux]] (macOS and Linux only)",
    );
    return 2;
  }
  const files = selectFiles(platform);
  if (list) {
    console.log(files.join("\n"));
    return 0;
  }
  if (files.length < SELECTION[platform].atLeast) {
    console.error(
      `FAIL only ${files.length} files were selected, expected at least ${SELECTION[platform].atLeast}: did a switch change its spelling?`,
    );
    return 1;
  }
  return run(platform, files);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
