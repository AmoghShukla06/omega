#!/usr/bin/env node
// Check the release commit's required CI (v1.0.1 was published from 690e66b2 while Omega OSS
// CI, Version policy and Repository hygiene were failing on it).
//
//   GH_TOKEN=<the job token> node scripts/ci/publish/verify-green-checks.mjs --sha <commit> --version <x.y.z> [--wait-minutes N]
//
// Reads GET /repos/{repo}/actions/runs?head_sha=<commit> with the job's token (actions: read) and
// takes, for every workflow in REQUIRED_WORKFLOWS, its newest run on that commit (this repository's
// own runs only; a pull request's run does not count). Green means each completed with conclusion
// `success` (a re-run that went green counts; a cancelled, skipped or failed one does not, and neither
// does a required workflow with no run on the commit).
//
// Only a release that opens a new major line (N.0.0, or a pre-release of it: requiresGreenCi) is
// refused unless the commit is green. While a required run is missing, queued or in progress,
// `--wait-minutes` keeps polling; with no wait, or once the wait is over, it refuses. Any HTTP failure,
// missing token or unexpected shape refuses such a release too.
// Every other release (a 1.x minor or patch, including each release on merge to main) is report-only:
// one read, no wait, each problem printed as a warning, and exit 0 whatever the read finds or fails
// on, so the hands-free release on merge keeps publishing while main's CI is red or still running.
// Exit 0 green or report-only; 1 refused; 2 usage.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFlags } from "./lib.mjs";

/** The workflows (by `name:`) that must be green on a release commit. Each runs on every push to main. */
export const REQUIRED_WORKFLOWS = Object.freeze([
  "Omega OSS CI",
  "Version policy",
  "Repository hygiene",
]);
const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target"]);
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const REQUEST_TIMEOUT_MS = 30_000;
const NOT_FINISHED = "required CI had not finished; re-run this job once it is green";

/**
 * Whether a release of `version` must come from a commit whose required CI is green: only the first
 * release of a major line (N.0.0 with N >= 1, or a pre-release of it). Every other release is
 * report-only, so a 1.x minor or patch keeps publishing on merge to main. Omega stays on 1.x
 * (MAX_MAJOR in guard.mjs refuses a 2.0.0 first), so this gate applies once MAX_MAJOR is raised.
 */
export function requiresGreenCi(version) {
  const match = VERSION.exec(String(version ?? ""));
  return Boolean(match) && Number(match[1]) >= 1 && match[2] === "0" && match[3] === "0";
}

/**
 * Judge the commit's workflow runs. Pure. Returns `{ state, problems }`: `green` when every required
 * workflow's newest run succeeded, `red` when one concluded otherwise, else `pending` (a run missing or
 * not finished yet).
 */
export function judgeRuns(runs, required = REQUIRED_WORKFLOWS, repository = undefined) {
  if (!Array.isArray(runs))
    return { state: "red", problems: ["GitHub returned no workflow run list for the commit"] };
  const problems = [];
  let red = false;
  // Only this repository's own runs count: a pull request (from a fork, say) can run a workflow of the
  // same name on the same commit with its own definition, so its result proves nothing about main.
  const own = runs.filter(
    (run) =>
      !PULL_REQUEST_EVENTS.has(run?.event) &&
      (repository === undefined || run?.head_repository?.full_name === repository),
  );
  for (const name of required) {
    const newest = own
      .filter((run) => run?.name === name)
      .sort(
        (a, b) =>
          String(b.created_at).localeCompare(String(a.created_at)) || (b.id ?? 0) - (a.id ?? 0),
      )[0];
    if (!newest) {
      // Not red yet: a run is queued a few seconds after the push that the release started with.
      problems.push(`${name} has no run on this commit`);
    } else if (newest.status !== "completed") {
      problems.push(`${name} run ${newest.id} is ${newest.status ?? "not completed"}`);
    } else if (newest.conclusion !== "success") {
      red = true;
      problems.push(
        `${name} run ${newest.id} concluded ${newest.conclusion ?? "without a conclusion"} (${newest.html_url ?? "no url"})`,
      );
    }
  }
  return { state: problems.length === 0 ? "green" : red ? "red" : "pending", problems };
}

/** Every workflow run on `sha` (all pages); throws on any HTTP failure. `fetchImpl` is injectable for tests. */
export async function listRuns({ sha, env, fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const api = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const runs = [];
  for (let page = 1; page <= 10; page += 1) {
    const path = `/repos/${env.GITHUB_REPOSITORY}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100&page=${page}`;
    const response = await fetchImpl(`${api}${path}`, {
      headers: {
        authorization: `Bearer ${env.GH_TOKEN}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body?.workflow_runs))
      throw new Error(`GET ${path} returned no workflow_runs`);
    runs.push(...body.workflow_runs);
    if (body.workflow_runs.length < 100) break;
  }
  return runs;
}

/** Poll until the required workflows are green, red, or the wait is over. */
export async function verifyGreenChecks({
  sha,
  env,
  waitMinutes = 0,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  pollMs = 60_000,
  now = () => Date.now(),
  log = () => {},
}) {
  const missing = [
    ["GH_TOKEN", env.GH_TOKEN],
    ["GITHUB_REPOSITORY", env.GITHUB_REPOSITORY],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0)
    return {
      ok: false,
      problems: [`${missing.join(", ")} is not set, so the commit's CI cannot be read from GitHub`],
    };
  if (!/^[0-9a-f]{40}$/i.test(String(sha ?? "")))
    return { ok: false, problems: [`--sha ${sha} is not a full 40-character commit id`] };
  const deadline = now() + Math.max(0, waitMinutes) * 60_000;
  for (;;) {
    let verdict;
    try {
      verdict = judgeRuns(
        await listRuns({ sha, env, fetchImpl }),
        REQUIRED_WORKFLOWS,
        env.GITHUB_REPOSITORY,
      );
    } catch (error) {
      return {
        ok: false,
        problems: [`could not read the commit's CI from GitHub: ${error.message}`],
      };
    }
    if (verdict.state === "green") return { ok: true, problems: [] };
    if (verdict.state === "red" || now() + pollMs > deadline) {
      const tail = verdict.state === "pending" ? [NOT_FINISHED] : [];
      return { ok: false, problems: [...verdict.problems, ...tail] };
    }
    log(`waiting for required CI on ${sha}: ${verdict.problems.join("; ")}`);
    await sleep(pollMs);
  }
}

/**
 * The release gate for `version` at `sha`. A new major (requiresGreenCi) is refused unless its required
 * CI is green, waiting up to `waitMinutes`. Any other version is read once with no wait and always
 * passes: `ok` is true and `problems` holds what is not green, for the run's warnings. Never throws.
 * Returns `{ enforced, ok, green, problems }`.
 */
export async function gateRelease({ version, waitMinutes = 0, ...options }) {
  const enforced = requiresGreenCi(version);
  let result;
  try {
    result = await verifyGreenChecks({ ...options, waitMinutes: enforced ? waitMinutes : 0 });
  } catch (error) {
    result = {
      ok: false,
      problems: [`could not read the commit's CI from GitHub: ${error?.message ?? error}`],
    };
  }
  if (enforced) return { enforced, ok: result.ok, green: result.ok, problems: result.problems };
  return {
    enforced,
    ok: true,
    green: result.ok,
    problems: result.problems.filter((problem) => problem !== NOT_FINISHED),
  };
}

async function main() {
  let flags;
  try {
    flags = parseFlags(process.argv.slice(2), ["sha", "version"], ["wait-minutes"]);
  } catch (error) {
    console.error(`verify-green-checks: ${error.message}`);
    process.exit(2);
  }
  if (!VERSION.test(flags.version)) {
    console.error(
      `verify-green-checks: --version ${JSON.stringify(flags.version)} is not x.y.z or x.y.z-<pre>`,
    );
    process.exit(2);
  }
  const waitMinutes = flags["wait-minutes"] === undefined ? 0 : Number(flags["wait-minutes"]);
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0) {
    console.error(
      `verify-green-checks: --wait-minutes ${flags["wait-minutes"]} is not a number of minutes`,
    );
    process.exit(2);
  }
  const result = await gateRelease({
    sha: flags.sha,
    version: flags.version,
    env: process.env,
    waitMinutes,
    log: (line) => console.log(`verify-green-checks: ${line}`),
  });
  if (result.green) {
    console.log(`verify-green-checks: ${REQUIRED_WORKFLOWS.join(", ")} are green on ${flags.sha}`);
    return;
  }
  if (!result.enforced) {
    // Report-only: a 1.x minor or patch publishes whatever the commit's CI shows; the warnings record it.
    const escape = (text) =>
      String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    for (const problem of result.problems)
      console.log(
        `::warning title=Release commit CI is not green::${escape(`v${flags.version} is not a new major, so this is reported, not refused: ${problem}`)}`,
      );
    console.log(
      `verify-green-checks: v${flags.version} may publish (only a new major N.0.0 needs green CI on its commit)`,
    );
    return;
  }
  for (const problem of result.problems)
    console.error(
      `verify-green-checks: refused: v${flags.version} opens a new major, which publishes only from a commit whose required CI is green: ${problem}`,
    );
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
