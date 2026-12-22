#!/usr/bin/env node
// The workspace package tests, split into the shards of ci.yml's workspace-tests job, and the quarantined test files.
//   node scripts/workspace-tests.mjs --shard <name>                              runs each package of one shard the way the root `pnpm test` does
//   node scripts/workspace-tests.mjs --quarantined [--shard <name>] [--fail-on-pass]
//     runs only the quarantined entries (all shards or one shard); with --fail-on-pass, exits 1 if any non-flaky
//     quarantined entry (or test-level entry's listed tests) now passes cleanly
//   node scripts/workspace-tests.mjs --list                                      prints each shard and its packages
// Each package runs whether or not an earlier one failed; the summary lists every result and the exit code is 1 if any failed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  QUARANTINE_ENV,
  QUARANTINE_EXCLUDE_ENV,
  isEntryActive,
  readQuarantine,
  testDir,
} from "./lib/test-quarantine.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Entries whose tests terminate their own process group on Linux and must run in an isolated session.
const ISOLATED_QUARANTINED_FILES = new Map([
  [
    "cli",
    [
      "src/chat/tui/components/ApiKeyOverlay.test.tsx",
      "src/chat/tui/live-controller.test.ts",
      "src/hub/hub-check.test.ts",
    ],
  ],
]);

// Each shard is one CI job: a full install and build, then its packages' tests one after the other. The large suites
// get a shard each; the small ones share.
export const SHARDS = {
  core: ["core"],
  cli: ["cli"],
  memory: ["memory"],
  "agent-harness": ["agent-harness"],
  browser: ["browser-tools-provider", "computer-use-provider"],
  studio: [
    "studio",
    "studio-ui",
    "studio-protocol",
    "studio-adapter-bridge",
    "studio-adapter-omega-agents",
  ],
  servers: [
    "agent-server",
    "bench",
    "bridge-runtime-node",
    "hub",
    "managed-client",
    "sandbox-hosted-provider",
    "sdk",
  ],
  providers: [
    "code-worker-adapter",
    "gateway",
    "langchain-adapter",
    "model-chat-provider",
    "model-provider-adapter",
    "model-response-provider",
    "realtime-adapter",
    "realtime-room-provider",
    "realtime-soniox-provider",
    "realtime-telephony-provider",
    "realtime-web-provider",
    "robotics-adapter",
    "robotics-ros2-provider",
    "workflow-graph-provider",
    "workflow-local-provider",
    "workflow-runtime-adapter",
  ],
};

/** The extra arguments the root `pnpm test` passes to a package's test script: every package but the CLI and the Hub skips live tests. */
export function testArgs(name) {
  return name === "cli" || name === "hub" ? [] : ["--exclude", "**/*.live.test.ts"];
}

/** The directory names under packages/ whose package.json has a test script. */
export function testedPackages(root = ROOT) {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")),
    )
    .filter(
      (entry) =>
        JSON.parse(readFileSync(join(root, "packages", entry.name, "package.json"), "utf8")).scripts
          ?.test !== undefined,
    )
    .map((entry) => entry.name)
    .sort();
}

/** Active quarantine entries for `packageName` on `platform` and `env`. */
export function activeEntriesForPackage(
  packageName,
  entries = readQuarantine(),
  platform = process.platform,
  env = process.env,
) {
  const key = `packages/${packageName}`;
  return entries.filter((entry) => entry.package === key && isEntryActive(entry, platform, env));
}

/** Splits active quarantine entries into those enforced by --fail-on-pass and intermittent flaky entries exempted from it. */
export function partitionEnforcedEntries(entries) {
  const enforced = [];
  const flaky = [];
  for (const entry of entries) {
    if (entry.flaky === true) flaky.push(entry);
    else enforced.push(entry);
  }
  return { enforced, flaky };
}

/**
 * Inspects a Vitest JSON report against active quarantine entries and returns descriptions of any non-flaky quarantined
 * whole-file entry that passed in full or any test-level entry whose quarantined tests passed (or are missing).
 */
export function findUnexpectedPasses(entries, report, root = ROOT) {
  const byFile = new Map();
  for (const result of report?.testResults ?? []) {
    byFile.set(resolve(result.name), result);
  }
  const unexpected = [];
  for (const entry of entries) {
    if (entry.flaky === true) continue;
    const abs = resolve(root, entry.package, entry.file);
    const result = byFile.get(abs);
    if (!result) {
      unexpected.push(`${entry.package}/${entry.file}: missing from Vitest JSON report`);
      continue;
    }
    const assertions = result.assertionResults ?? [];
    if (Array.isArray(entry.tests) && entry.tests.length > 0) {
      const byName = new Map(assertions.map((item) => [item.fullName, item]));
      for (const testName of entry.tests) {
        const item = byName.get(testName);
        if (!item) {
          unexpected.push(
            `${entry.package}/${entry.file} > ${testName}: test name missing from report`,
          );
        } else if (item.status === "passed") {
          unexpected.push(`${entry.package}/${entry.file} > ${testName}`);
        }
      }
    } else if (result.status === "passed") {
      unexpected.push(`${entry.package}/${entry.file} (${assertions.length} passing tests)`);
    }
  }
  return unexpected;
}

function runIsolatedFile(name, file, env, jsonOut, timeoutMs = 300_000) {
  const args = [
    "--filter",
    `./packages/${name}`,
    "exec",
    "vitest",
    "run",
    file,
    ...(jsonOut ? ["--reporter=json", `--outputFile=${jsonOut}`] : []),
  ];
  return new Promise((resolvePromise) => {
    const child = spawn("pnpm", args, {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...env, [QUARANTINE_ENV]: "only", [QUARANTINE_EXCLUDE_ENV]: "" },
      detached: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    }, timeoutMs);
    const cleanupGroup = () => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    };
    child.once("error", () => {
      clearTimeout(timer);
      cleanupGroup();
      resolvePromise({ status: 1, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      cleanupGroup();
      resolvePromise({ status: timedOut ? 124 : (code ?? 1), timedOut });
    });
  });
}

async function run(names, env) {
  const results = [];
  for (const name of names) {
    const started = performance.now();
    const isolated =
      env[QUARANTINE_ENV] === "only" ? (ISOLATED_QUARANTINED_FILES.get(name) ?? []) : [];
    const pkgEnv =
      isolated.length > 0 ? { ...env, [QUARANTINE_EXCLUDE_ENV]: isolated.join(",") } : env;
    console.log(`\n=== ${name}: pnpm --filter ./packages/${name} test ${testArgs(name).join(" ")}`);
    const child = spawnSync("pnpm", ["--filter", `./packages/${name}`, "test", ...testArgs(name)], {
      cwd: ROOT,
      stdio: "inherit",
      env: pkgEnv,
    });
    let status = child.status ?? 1;
    for (const file of isolated) {
      console.log(`\n=== ${name} (isolated): vitest run ${file}`);
      const iso = await runIsolatedFile(name, file, env, undefined);
      if ((iso.status ?? 1) !== 0) status = iso.status ?? 1;
    }
    results.push({
      name,
      status,
      seconds: (performance.now() - started) / 1000,
    });
  }
  console.log("\nWorkspace tests:");
  for (const { name, status, seconds } of results)
    console.log(`  ${status === 0 ? "pass" : "FAIL"}  ${name} (${seconds.toFixed(1)} s)`);
  const failed = results.filter((result) => result.status !== 0).length;
  console.log(`${results.length - failed} of ${results.length} packages passed.`);
  return failed === 0 ? 0 : 1;
}

async function runFailOnPass(names, entries, env) {
  const dir = mkdtempSync(join(tmpdir(), "omega-quarantine-audit-"));
  const unexpectedAll = [];
  const missingReports = [];
  let skippedFlaky = 0;
  try {
    for (const name of names) {
      const pkgEntries = activeEntriesForPackage(name, entries, process.platform, env);
      if (pkgEntries.length === 0) continue;
      const { enforced: enforcedEntries, flaky: flakyEntries } =
        partitionEnforcedEntries(pkgEntries);
      skippedFlaky += flakyEntries.length;
      if (enforcedEntries.length === 0) {
        console.log(
          `\n=== ${name} (quarantine audit): skipped ${flakyEntries.length} flaky quarantined ${flakyEntries.length === 1 ? "entry" : "entries"}`,
        );
        continue;
      }
      const flakyFiles = flakyEntries.map((entry) => entry.file);
      const isolatedSet = new Set(
        (ISOLATED_QUARANTINED_FILES.get(name) ?? []).filter((file) =>
          enforcedEntries.some((entry) => entry.file === file),
        ),
      );
      const batchEntries = enforcedEntries.filter((entry) => !isolatedSet.has(entry.file));
      if (batchEntries.length > 0) {
        const jsonOut = join(dir, `${name}.json`);
        const batchEnv = {
          ...env,
          [QUARANTINE_ENV]: "only",
          [QUARANTINE_EXCLUDE_ENV]: [...isolatedSet, ...flakyFiles].join(","),
        };
        const pkgTestDir = testDir(join(ROOT, "packages", name));
        const dirArgs = pkgTestDir === "." ? [] : ["--dir", pkgTestDir];
        console.log(
          `\n=== ${name} (quarantine audit, ${batchEntries.length} entries): vitest run ${[...dirArgs, ...testArgs(name)].join(" ")}`,
        );
        spawnSync(
          "pnpm",
          [
            "--filter",
            `./packages/${name}`,
            "exec",
            "vitest",
            "run",
            ...dirArgs,
            ...testArgs(name),
            "--reporter=json",
            `--outputFile=${jsonOut}`,
          ],
          { cwd: ROOT, stdio: "inherit", env: batchEnv },
        );
        if (!existsSync(jsonOut)) {
          missingReports.push(`${name}: missing JSON report at ${jsonOut}`);
        } else {
          const report = JSON.parse(readFileSync(jsonOut, "utf8"));
          unexpectedAll.push(...findUnexpectedPasses(batchEntries, report, ROOT));
        }
      }
      for (const file of isolatedSet) {
        const isoEntries = enforcedEntries.filter((entry) => entry.file === file);
        const isoOut = join(dir, `${name}-iso-${file.replaceAll("/", "_")}.json`);
        console.log(`\n=== ${name} (isolated quarantine audit): vitest run ${file}`);
        const child = await runIsolatedFile(name, file, env, isoOut);
        if (existsSync(isoOut)) {
          const report = JSON.parse(readFileSync(isoOut, "utf8"));
          unexpectedAll.push(...findUnexpectedPasses(isoEntries, report, ROOT));
        } else if (child.status === 0) {
          unexpectedAll.push(`packages/${name}/${file}: exited 0 with no JSON report`);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (missingReports.length > 0) {
    console.error("\nQuarantine enforcement failed (missing test reports):");
    for (const item of missingReports) console.error(`  - ${item}`);
    return 1;
  }
  if (unexpectedAll.length > 0) {
    console.error(
      "\nQuarantine enforcement failed — quarantined entries now pass and must be removed from test/quarantine.json:",
    );
    for (const item of unexpectedAll) console.error(`  - ${item}`);
    return 1;
  }
  const flakyNote =
    skippedFlaky > 0
      ? ` (${skippedFlaky} flaky ${skippedFlaky === 1 ? "entry" : "entries"} exempted from --fail-on-pass)`
      : "";
  console.log(
    `\nQuarantine enforcement passed: every active quarantined entry/test still fails on this platform${flakyNote}.`,
  );
  return 0;
}

export function parseArgs(argv) {
  let mode = null;
  let shard = null;
  let failOnPass = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--list") mode = "list";
    else if (arg === "--quarantined") mode = "quarantined";
    else if (arg === "--fail-on-pass") failOnPass = true;
    else if (arg === "--shard") {
      shard = argv[++i] ?? null;
      if (mode === null) mode = "shard";
    } else {
      return { mode: "invalid", shard: null, failOnPass: false };
    }
  }
  return { mode, shard, failOnPass };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { mode, shard, failOnPass } = parseArgs(process.argv.slice(2));
  if (mode === "list") {
    for (const [name, names] of Object.entries(SHARDS)) console.log(`${name}: ${names.join(" ")}`);
  } else if (mode === "shard" && Object.hasOwn(SHARDS, shard ?? "")) {
    process.exitCode = await run(SHARDS[shard], process.env);
  } else if (mode === "quarantined" && (shard === null || Object.hasOwn(SHARDS, shard))) {
    const entries = readQuarantine();
    const shardNames = shard === null ? null : new Set(SHARDS[shard]);
    const names = [
      ...new Set(
        entries
          .filter((entry) => isEntryActive(entry, process.platform, process.env))
          .map((entry) => entry.package.replace(/^packages\//, "")),
      ),
    ]
      .filter((name) => shardNames === null || shardNames.has(name))
      .sort();
    if (names.length === 0) {
      console.log(
        shard === null
          ? "No active quarantined entries on this platform."
          : `No active quarantined entries in shard "${shard}" on this platform.`,
      );
      process.exitCode = 0;
    } else if (failOnPass) {
      process.exitCode = await runFailOnPass(names, entries, process.env);
    } else {
      process.exitCode = await run(names, { ...process.env, [QUARANTINE_ENV]: "only" });
    }
  } else {
    console.error(
      `usage: workspace-tests.mjs --shard <${Object.keys(SHARDS).join("|")}> | --quarantined [--shard <name>] [--fail-on-pass] | --list`,
    );
    process.exitCode = 2;
  }
}
