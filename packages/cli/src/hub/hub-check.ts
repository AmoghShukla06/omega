/**
 * `omega hub check`: what CI runs on every entry. R1-R13 (the static rules of @omega/hub), then R14
 * (the keyless test passes under the runner preload within 180 s; ci-release-gate alone 240 s, see
 * TEST_TIMEOUT_EXCEPTIONS_MS) and R15 (the recording matches a
 * fresh keyless run), and the pull request rules P1-P5 when `--base` names the base.
 *
 * `--record` rewrites `demo.cast` from a fresh keyless run. `--live <model> --stamp` runs one entry's
 * live path once and writes `models.live[i].checked` = today.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  LIMITS,
  castOutput, changedIds, checkCast, checkPullRequest, compareOutputs, filesRootOf, finding, manifestAt, parseCast,
  readManifest, readProseRules, redactText, scrubText, todayUtc, validateAll, writeCast, entryIds,
  type HubFinding, type HubManifest
} from "@omega/hub";
import { keyStatus } from "./hub-run.js";
import { keylessEnv, runnerArgv, scrubOptions, spawnCapture, testArgv, withPreload, type HubCheckout } from "./hub-runner.js";

/** One limit for a keyless run or test: the format's own (LIMITS.testTimeoutMs in @omega/hub). */
export const TEST_TIMEOUT_MS = LIMITS.testTimeoutMs!;

/**
 * The ONE exception to TEST_TIMEOUT_MS, by entry id: ci-release-gate measured 183.5 s,
 * so 240 s is that plus about 30% headroom. Remove the row (back to 180 s) once the CLI startup fix lands on the
 * release candidate. A Map, so an id reads only its own row.
 */
export const TEST_TIMEOUT_EXCEPTIONS_MS: ReadonlyMap<string, number> = new Map([
  // CLI cold start ~2.7 s × ~60 spawns; no regression; #12848 ce672218; startup fix tracked as P1
  ["ci-release-gate", 240_000]
]);

/** The limit for one entry's keyless run and test: its exception, else TEST_TIMEOUT_MS. */
export const testTimeoutMsFor = (id: string): number => TEST_TIMEOUT_EXCEPTIONS_MS.get(id) ?? TEST_TIMEOUT_MS;

export interface HubCheckOptions {
  readonly ids: readonly string[];
  readonly all: boolean;
  readonly record: boolean;
  readonly jobs: number;
  readonly base?: string;
  readonly prAuthor?: string;
  readonly prLabels: readonly string[];
  readonly live?: string;
  readonly stamp: boolean;
  readonly json: boolean;
  readonly today?: string;
}

interface EntryReport {
  readonly id: string;
  findings: HubFinding[];
  recorded?: string;
  skipped?: { test: string; reason: string }[];
}

const keyNamesOf = (manifest: HubManifest) => (manifest.keys ?? []).map((key) => key.name);

/** The last lines of output; for TAP, the `error:` block of the first `not ok` (the assertion), when there is one. */
const tail = (text: string, lines = 15) => {
  const all = text.trimEnd().split("\n");
  const bad = all.findIndex((line) => /^\s*not ok /.test(line));
  const err = bad < 0 ? -1 : all.findIndex((line, index) => index > bad && /^\s*error: /.test(line));
  if (err >= 0) return all.slice(bad, Math.min(all.length, err + lines)).slice(0, lines + 5).join("\n");
  return all.slice(-lines).join("\n");
};

/** Keep one excerpt per failed TAP result, or the ordinary tail if the runner never emitted one. */
function testFailureSummary(text: string): string {
  const lines = text.split(/\r?\n/);
  const failures: string[] = [];
  const context: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i]!;
    const result = /^([ \t]*)(not ok|ok) \d+\b/.exec(header);
    if (!result) {
      // Loader errors precede the file result. Prefer the error and its following lines to startup noise.
      if (/^(?:#\s*)?\w*Error\b/.test(header)) context.length = 0;
      if (context.length < 12 && header && !/^\s*(?:TAP version |# Subtest: |1\.\.\d+)/.test(header)) context.push(header);
      continue;
    }
    const indent = `${result[1]}  `;
    const end = tapDiagnosticEnd(lines, i, indent);
    const block = lines.slice(i, end + 1);
    i = end;
    if (result[2] === "not ok") {
      if (context.length && block.some((line) => line.startsWith(`${indent}exitCode:`) || line.startsWith(`${indent}signal:`))) {
        failures.push(cutForDisplay(context.join("\n"), 4000, "…"));
      }
      failures.push(block.some((line) => line.startsWith(`${indent}error:`)) ? tail(block.join("\n")) : header);
    }
    context.length = 0;
  }
  return failures.length ? failures.join("\n") : tail(text);
}

/** The output of a keyless run, scrubbed and redacted the way a recording is. */
async function keylessOutput(manifest: HubManifest, entryDir: string, filesRoot: string, checkout: HubCheckout, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const filesEnv: Record<string, string> = filesRoot !== entryDir ? { OMEGA_HUB_FILES: filesRoot } : {};
  const run = await spawnCapture(runnerArgv(manifest.run.keyless, checkout, "keyless"), {
    cwd: entryDir,
    env: keylessEnv(env, { ...filesEnv, NODE_NO_WARNINGS: "1" }, checkout, keyNamesOf(manifest)),
    timeoutMs
  });
  const scrub = scrubOptions([entryDir, filesRoot], env);
  const clean = (text: string) => redactText(scrubText(text, scrub), manifest.demo.redact ?? []);
  return { run, chunks: run.chunks.map((chunk) => ({ at: chunk.at, text: clean(chunk.text) })), output: clean(run.output), clean };
}

async function checkEntryRuns(id: string, manifest: HubManifest, entryDir: string, filesRoot: string, checkout: HubCheckout, options: HubCheckOptions, env: NodeJS.ProcessEnv, report: EntryReport) {
  const where = `${path.basename(path.dirname(entryDir))}/${id}`;
  const castPath = path.join(entryDir, manifest.demo.cast);
  const limitMs = testTimeoutMsFor(id);
  if (options.record) {
    const fresh = await keylessOutput(manifest, entryDir, filesRoot, checkout, env, limitMs);
    if (fresh.run.code !== 0 || fresh.run.timedOut) {
      report.findings.push(finding("R15", `${where}/${manifest.demo.cast}`, `the keyless run ${fresh.run.timedOut ? "timed out" : `exited with code ${fresh.run.code}`}; nothing was recorded:\n${tail(fresh.output)}`, `make \`${manifest.run.keyless.join(" ")}\` exit 0 with no key`));
    } else {
      const text = writeCast({ id, chunks: fresh.chunks });
      const problems = checkCast(text, `${where}/${manifest.demo.cast}`);
      if (problems.length > 0) report.findings.push(...problems);
      else {
        writeFileSync(castPath, text);
        report.recorded = `${where}/${manifest.demo.cast}`;
      }
    }
  }
  const testFile = path.join(entryDir, manifest.test);
  if (existsSync(testFile)) {
    const filesEnv: Record<string, string> = filesRoot !== entryDir ? { OMEGA_HUB_FILES: filesRoot } : {};
    const run = await spawnCapture(testArgv(manifest.test, checkout), { cwd: entryDir, env: keylessEnv(env, filesEnv, checkout, keyNamesOf(manifest)), timeoutMs: limitMs });
    if (run.code !== 0 || run.timedOut) {
      report.findings.push(finding("R14", `${where}/${manifest.test}`, `the keyless test ${run.timedOut ? `took longer than ${limitMs / 1000} s` : "failed"}:\n${testFailureSummary(run.output)}`, `run it: omega hub check ${id} (it adds the runner preload that plain node --test lacks)`));
    } else {
      const skipped = skippedTests(run.output);
      if (skipped.length) report.skipped = skipped;
    }
  }
  if (!options.record && existsSync(castPath)) {
    let recorded: string;
    try {
      recorded = castOutput(parseCast(readFileSync(castPath, "utf8")));
    } catch {
      return; // R9 already reports a recording that does not parse.
    }
    const fresh = await keylessOutput(manifest, entryDir, filesRoot, checkout, env, limitMs);
    if (fresh.run.code !== 0 || fresh.run.timedOut) {
      report.findings.push(finding("R15", `${where}/${manifest.demo.cast}`, `the keyless run ${fresh.run.timedOut ? "timed out" : `exited with code ${fresh.run.code}`}:\n${tail(fresh.output)}`, `make \`${manifest.run.keyless.join(" ")}\` exit 0 with no key`));
      return;
    }
    const diff = compareOutputs(redactText(recorded, manifest.demo.redact ?? []), fresh.output);
    if (diff) {
      report.findings.push(finding("R15", `${where}/${manifest.demo.cast}`, `the recording is stale at line ${diff.line}: recorded "${diff.expected}", the run printed "${diff.actual}"`, `omega hub check ${id} --record (print deterministic output, or add a demo.redact pattern)`));
    }
  }
}

async function pool<T>(items: readonly T[], jobs: number, work: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(jobs, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await work(item);
    }
  });
  await Promise.all(workers);
}

/** Write `checked` for one live model, keeping the manifest's own layout when the model sits on one line. */
export function stampManifest(text: string, model: string, date: string): string {
  const escaped = model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const line = new RegExp(`(\\{[^{}\\n]*"model":\\s*"${escaped}"[^{}\\n]*?)(,\\s*"checked":\\s*"[^"]*")?(\\s*\\})`);
  if (line.test(text)) return text.replace(line, (_match, head: string, _old: string | undefined, close: string) => `${head}, "checked": "${date}"${close}`);
  const manifest = JSON.parse(text);
  for (const item of manifest.models?.live ?? []) if (item.model === model) item.checked = date;
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export async function checkCommand(checkout: HubCheckout, options: HubCheckOptions, io: { out: (text: string) => void; env: NodeJS.ProcessEnv }): Promise<number> {
  const { out } = io;
  const root = path.dirname(checkout.hubDir);
  const hubName = path.basename(checkout.hubDir);
  const today = options.today ?? todayUtc();
  const ids = options.all || options.ids.length === 0 ? entryIds(root, hubName) : [...options.ids];
  if (ids.length === 0) {
    out(options.json ? `${JSON.stringify({ schema: "omega-hub-check/v1", ok: true, entries: [], pr: [] })}\n` : `No entries in ${checkout.hubDir}.\n`);
    return 0;
  }
  const words = readProseRules(checkout.repoRoot);
  const reports = new Map<string, EntryReport>(ids.map((id) => [id, { id, findings: [] }]));

  if (options.live !== undefined) return stampCommand(ids, checkout, options, io, today);

  // Record first, so the static rules see the new recording.
  const runnable = ids.filter((id) => readManifest(path.join(checkout.hubDir, id)).manifest !== null);
  const staticBefore = options.record ? null : validateAll(root, { ids, hubDir: hubName, today, words });
  await pool(runnable, options.jobs, async (id) => {
    const entryDir = path.join(checkout.hubDir, id);
    const manifest = readManifest(entryDir).manifest as HubManifest;
    if (!Array.isArray(manifest.run?.keyless) || typeof manifest.test !== "string" || typeof manifest.demo?.cast !== "string") return;
    await checkEntryRuns(id, manifest, entryDir, filesRootOf(root, entryDir, manifest), checkout, options, io.env, reports.get(id) as EntryReport);
  });
  const statics = staticBefore ?? validateAll(root, { ids, hubDir: hubName, today, words });
  for (const entry of statics.entries) (reports.get(entry.id) as EntryReport).findings.unshift(...entry.findings);

  let pr: HubFinding[] = [];
  if (options.base) {
    try {
      const changed = changedIds(root, options.base, hubName);
      pr = checkPullRequest(
        { changed, author: options.prAuthor ?? "", labels: options.prLabels },
        (id) => readManifest(path.join(checkout.hubDir, id)).manifest,
        (id) => manifestAt(root, options.base as string, id, hubName),
        hubName
      );
    } catch (error) {
      out(`The pull request rules could not read git against ${options.base}: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
      return 2;
    }
  }
  const all = [...reports.values()];
  const ok = all.every((report) => report.findings.length === 0) && pr.length === 0;
  if (options.json) {
    out(`${JSON.stringify({ schema: "omega-hub-check/v1", ok, entries: all.map((report) => ({ id: report.id, ok: report.findings.length === 0, ...(report.recorded ? { recorded: report.recorded } : {}), findings: report.findings, skipped: report.skipped })), pr })}\n`);
    return ok ? 0 : 1;
  }
  let skippedEntries = 0;
  let skippedCount = 0;
  for (const report of all) {
    if (report.recorded) out(`Recorded ${report.recorded}\n`);
    const count = report.skipped?.length ?? 0;
    if (report.findings.length) out(`FAIL ${report.id}\n`);
    else if (count) out(`SKIPPED ${report.id} (R1-R15; ${count} test${count === 1 ? "" : "s"} skipped)\n`);
    else out(`PASS ${report.id} (R1-R15)\n`);
    for (const item of report.findings) out(`  FAIL ${item.rule} ${item.code}  ${item.file}: ${item.message}\n${item.fix ? `       fix: ${item.fix}\n` : ""}`);
    if (report.skipped) {
      skippedEntries++;
      skippedCount += count;
      for (const skip of report.skipped) out(`  SKIP ${skip.test}: ${skip.reason}\n`);
    }
  }
  if (options.base) {
    out(pr.length === 0 ? "PASS pull request rules (P1-P5)\n" : "FAIL pull request rules\n");
    for (const item of pr) out(`  FAIL ${item.rule} ${item.code}  ${item.file}: ${item.message}\n       fix: ${item.fix}\n`);
  }
  if (ok && skippedEntries) out(`Checked ${all.length} entr${all.length === 1 ? "y" : "ies"}.\n`);
  else out(`${ok ? "All" : "Not all"} ${all.length} entr${all.length === 1 ? "y passes" : "ies pass"}.\n`);
  if (skippedEntries) out(`Not all tests ran: ${skippedCount} skipped in ${skippedEntries} entr${skippedEntries === 1 ? "y" : "ies"}.\n`);
  return ok ? 0 : 1;
}

async function stampCommand(ids: readonly string[], checkout: HubCheckout, options: HubCheckOptions, io: { out: (text: string) => void; env: NodeJS.ProcessEnv }, today: string): Promise<number> {
  const { out } = io;
  if (ids.length !== 1 || !options.stamp) {
    out("--live runs one entry's live path: omega hub check <id> --live <vendor:model> --stamp\n");
    return 2;
  }
  const id = ids[0] as string;
  const entryDir = path.join(checkout.hubDir, id);
  const manifest = readManifest(entryDir).manifest;
  if (!manifest) {
    out(`No hub entry "${id}".\n`);
    return 3;
  }
  const model = options.live as string;
  if (!(manifest.models.live ?? []).some((item) => item.model === model)) {
    out(`${id} does not list ${model} in models.live; a stamp records a model the entry is written for.\n`);
    return 2;
  }
  const refusal = modelRefusal(io.env, model);
  if (refusal !== undefined) {
    out(`${refusal}\n`);
    return 2;
  }
  const statuses = keyStatus(manifest, model, io.env);
  for (const status of statuses) out(`  ${status.name}  ${status.set ? "set" : "missing"}\n`);
  if (statuses.some((status) => !status.set)) return 2;
  const maxCalls = manifest.models.maxCalls ?? 2;
  out(`Live run on ${model}, at most ${maxCalls} model calls, billed to your account.\n`);
  const filesRoot = filesRootOf(path.dirname(checkout.hubDir), entryDir, manifest);
  const run = await spawnCapture(runnerArgv(manifest.run.live ?? manifest.run.keyless, checkout, "live"), {
    cwd: entryDir,
    env: withPreload({ ...io.env, ...(filesRoot !== entryDir ? { OMEGA_HUB_FILES: filesRoot } : {}), OMEGA_LIVE_MODEL: model, OMEGA_HUB_MAX_CALLS: String(maxCalls) }, checkout.livePreload),
    timeoutMs: TEST_TIMEOUT_MS * 2
  });
  out(run.output);
  if (run.code !== 0) {
    out(`Not stamped: the live run ${run.timedOut ? "timed out" : `exited with code ${run.code}`}.\n`);
    return 1;
  }
  const manifestPath = path.join(entryDir, "omega.hub.json");
  writeFileSync(manifestPath, stampManifest(readFileSync(manifestPath, "utf8"), model, today));
  out(`Stamped ${model} as checked live on ${today} in ${path.basename(checkout.hubDir)}/${id}/omega.hub.json.\n`);
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";
import { modelRefusal } from "../model-policy.js";
// appended so no cited line above moves
import { cutForDisplay } from "../display-cut.js";

/** YAML literal values can contain result headers or even a more deeply indented `...`. */
function tapDiagnosticEnd(lines: string[], i: number, indent: string): number {
  if (lines[i + 1] === `${indent}---`) {
    do { i++; } while (i + 1 < lines.length && lines[i] !== `${indent}...`);
  }
  return i;
}

const unescapeTap = (text: string) => text.replace(/\\([#\\])/g, "$1");

function skippedTests(text: string) {
  const skipped = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const result = /^([ \t]*)(?:not ok|ok) \d+\b(.*)$/s.exec(lines[i]!);
    if (!result) continue;
    // Match the literal " # " separator before unescaping so "\# SKIP" stays in the description.
    const directive = /^ - (.*?) # (SKIP|TODO)(?: (.*))?$/s.exec(result[2]!);
    // Mask registered values on the raw text first: stripping an escape sequence first could eat a character of one.
    if (directive?.[2] === "SKIP") skipped.push({
      test: sanitizedTerminalText(displayText(unescapeTap(directive[1]!))),
      reason: sanitizedTerminalText(displayText(unescapeTap(directive[3] ?? "")))
    });
    i = tapDiagnosticEnd(lines, i, `${result[1]}  `);
  }
  return skipped;
}

// appended so no cited line above moves
import { sanitizedTerminalText } from "../environment-variable-name.js";
import { displayText } from "../display-cut.js";
