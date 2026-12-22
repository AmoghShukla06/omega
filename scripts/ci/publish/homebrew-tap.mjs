// Opens (or brings up to date) the pull request or bump branch that moves future-agi/homebrew-tap's Formula/omega.rb to a release.
//
//   GH_TOKEN=<a token for the tap> node scripts/ci/publish/homebrew-tap.mjs --version <x.y.z> --formula <path to omega.rb>
//   HOMEBREW_TAP_DEPLOY_KEY=<ssh key> node scripts/ci/publish/homebrew-tap.mjs --mode deploy-key --version <x.y.z> --formula <path to omega.rb>
//
// publish.yml's publish-homebrew-tap job runs it after publish-github-release, with the release's own omega.rb asset,
// already checked against the release's SHA256SUMS.txt. The formula is copied byte for byte; nothing here writes one.
// The tap's main branch takes changes only through a pull request (its ruleset), so app mode opens a pull request on
// bump-omega-<version> and deploy-key mode pushes the formula commit to bump-omega-<version> over SSH with a pinned
// GitHub host key, ready for PR creation/merge. A rerun finds that branch and changes nothing it does not need to.
// It never moves the tap backwards: a tap formula at this version or a newer one is left as it is, and a
// prerelease is never offered to Homebrew users.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseFlags } from "./lib.mjs";

export const TAP_REPOSITORY = "future-agi/homebrew-tap";
export const TAP_SSH_REMOTE = `git@github.com:${TAP_REPOSITORY}.git`;
export const FORMULA_PATH = "Formula/omega.rb";
export const GITHUB_SSH_KNOWN_HOSTS =
  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const API = "https://api.github.com";

/** The release version a formula installs, read from its tarball URL; null when it names none. Pure. */
export function formulaVersion(source) {
  return /\/releases\/download\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\//m.exec(source)?.[1] ?? null;
}

/** -1, 0 or 1 for two x.y.z versions (no prerelease). Pure. */
export function compareReleaseVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/** Why the tap is left as it is, or null when it should get `version`. Pure. */
export function skipReason({ version, current, sameContent }) {
  if (!/^\d+\.\d+\.\d+$/.test(version))
    return `${version} is a prerelease; the tap carries only releases`;
  if (current !== null && /^\d+\.\d+\.\d+$/.test(current)) {
    const order = compareReleaseVersions(current, version);
    if (order > 0)
      return `the tap already installs ${current}, newer than ${version}; not moving it back`;
    if (order === 0 && sameContent) return `the tap already installs ${version}`;
  }
  return null;
}

function github(token, fetchImpl) {
  return async (method, path, body) => {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
}

async function fileAt(api, ref) {
  const res = await api(
    "GET",
    `/repos/${TAP_REPOSITORY}/contents/${FORMULA_PATH}?ref=${encodeURIComponent(ref)}`,
  );
  if (res.status === 404) return null;
  if (res.status !== 200)
    throw new Error(`reading ${FORMULA_PATH} at ${ref} answered ${res.status}`);
  return { sha: res.json.sha, text: Buffer.from(res.json.content, "base64").toString("utf8") };
}

/** Bring the tap's pull request for `version` up to date with `formula`. Returns what it did, as one line. */
export async function bumpTap({ version, formula, token, fetchImpl = fetch }) {
  const api = github(token, fetchImpl);
  const onMain = await fileAt(api, "main");
  const reason = skipReason({
    version,
    current: onMain === null ? null : formulaVersion(onMain.text),
    sameContent: onMain?.text === formula,
  });
  if (reason !== null) return `left ${TAP_REPOSITORY} as it is: ${reason}`;

  const branch = `bump-omega-${version}`;
  const main = await api("GET", `/repos/${TAP_REPOSITORY}/git/ref/heads/main`);
  if (main.status !== 200) throw new Error(`reading the tap's main branch answered ${main.status}`);
  const created = await api("POST", `/repos/${TAP_REPOSITORY}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha: main.json.object.sha,
  });
  if (created.status !== 201 && created.status !== 422)
    throw new Error(`creating ${branch} answered ${created.status}`);

  const onBranch = await fileAt(api, branch);
  if (onBranch?.text !== formula) {
    const put = await api("PUT", `/repos/${TAP_REPOSITORY}/contents/${FORMULA_PATH}`, {
      message: `omega ${version}`,
      content: Buffer.from(formula, "utf8").toString("base64"),
      branch,
      ...(onBranch === null ? {} : { sha: onBranch.sha }),
    });
    if (put.status !== 200 && put.status !== 201)
      throw new Error(`writing ${FORMULA_PATH} on ${branch} answered ${put.status}`);
  }

  const owner = TAP_REPOSITORY.split("/")[0];
  const open = await api(
    "GET",
    `/repos/${TAP_REPOSITORY}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
  );
  if (open.status !== 200)
    throw new Error(`listing the tap's pull requests answered ${open.status}`);
  if (open.json.length > 0) return `${open.json[0].html_url} is up to date with omega ${version}`;
  const pr = await api("POST", `/repos/${TAP_REPOSITORY}/pulls`, {
    title: `omega ${version}`,
    head: branch,
    base: "main",
    body: `Moves the formula to omega ${version}: the \`omega.rb\` asset of https://github.com/future-agi/omega/releases/tag/v${version}, byte for byte, checked against that release's SHA256SUMS.txt. Opened by publish.yml's publish-homebrew-tap job.`,
  });
  if (pr.status !== 201) throw new Error(`opening the pull request answered ${pr.status}`);
  return `opened ${pr.json.html_url}`;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function readOptionalFile(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return null;
    throw error;
  }
}

function defaultRunGit(args, { cwd, env }) {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Push `formula` to branch `bump-omega-<version>` on future-agi/homebrew-tap over SSH using a write deploy key.
 * Uses a pinned GitHub ed25519 host key, StrictHostKeyChecking=yes, chmod 600 temp key in RUNNER_TEMP, and always cleans up.
 */
export function bumpTapWithDeployKey({
  version,
  formula,
  deployKey,
  runnerTemp = process.env.RUNNER_TEMP,
  runGit = defaultRunGit,
  env = process.env,
}) {
  const prereleaseReason = skipReason({ version, current: null, sameContent: false });
  if (prereleaseReason !== null) return `left ${TAP_REPOSITORY} as it is: ${prereleaseReason}`;

  const normalizedKey = typeof deployKey === "string" ? deployKey.trim() : "";
  if (!normalizedKey) {
    throw new Error(
      `HOMEBREW_TAP_DEPLOY_KEY must hold an SSH private key that can write to ${TAP_REPOSITORY}`,
    );
  }

  const tempRoot = runnerTemp || tmpdir();
  mkdirSync(tempRoot, { recursive: true });
  const workDir = mkdtempSync(join(tempRoot, "omega-homebrew-tap-"));
  chmodSync(workDir, 0o700);

  try {
    const keyPath = join(workDir, "deploy_key");
    const knownHostsPath = join(workDir, "known_hosts");
    writeFileSync(keyPath, `${normalizedKey}\n`, { mode: 0o600 });
    chmodSync(keyPath, 0o600);
    writeFileSync(knownHostsPath, `${GITHUB_SSH_KNOWN_HOSTS}\n`, { mode: 0o600 });
    chmodSync(knownHostsPath, 0o600);

    const gitSshCommand = [
      "ssh",
      "-i",
      shellQuote(keyPath),
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${shellQuote(knownHostsPath)}`,
      "-o",
      "BatchMode=yes",
    ].join(" ");

    const gitEnv = {
      ...env,
      GIT_SSH_COMMAND: gitSshCommand,
      GIT_TERMINAL_PROMPT: "0",
    };

    const repoDir = join(workDir, "repo");
    runGit(["clone", "--depth=1", "--branch", "main", "--single-branch", TAP_SSH_REMOTE, repoDir], {
      cwd: workDir,
      env: gitEnv,
    });

    const formulaDest = join(repoDir, FORMULA_PATH);
    const onMain = readOptionalFile(formulaDest);
    const reason = skipReason({
      version,
      current: onMain === null ? null : formulaVersion(onMain),
      sameContent: onMain === formula,
    });
    if (reason !== null) return `left ${TAP_REPOSITORY} as it is: ${reason}`;

    const branch = `bump-omega-${version}`;
    const remoteHeads = String(
      runGit(["ls-remote", "--heads", "origin", `refs/heads/${branch}`], {
        cwd: repoDir,
        env: gitEnv,
      }) ?? "",
    ).trim();

    if (remoteHeads.length > 0) {
      runGit(
        ["fetch", "--depth=1", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`],
        { cwd: repoDir, env: gitEnv },
      );
      runGit(["checkout", "-B", branch, `origin/${branch}`], { cwd: repoDir, env: gitEnv });
      const onBranch = readOptionalFile(formulaDest);
      if (onBranch === formula) {
        return `branch ${branch} on ${TAP_REPOSITORY} is already up to date with omega ${version} (open/merge PR: https://github.com/${TAP_REPOSITORY}/compare/main...${branch}?expand=1)`;
      }
    } else {
      runGit(["checkout", "-b", branch], { cwd: repoDir, env: gitEnv });
    }

    mkdirSync(dirname(formulaDest), { recursive: true });
    writeFileSync(formulaDest, formula, "utf8");
    runGit(["config", "user.name", "omega-release-bot"], { cwd: repoDir, env: gitEnv });
    runGit(["config", "user.email", "noreply@futureagi.com"], { cwd: repoDir, env: gitEnv });
    runGit(["add", FORMULA_PATH], { cwd: repoDir, env: gitEnv });
    runGit(["commit", "-m", `omega ${version}`], { cwd: repoDir, env: gitEnv });
    runGit(["push", "origin", `HEAD:refs/heads/${branch}`], { cwd: repoDir, env: gitEnv });
    return `pushed branch ${branch} to ${TAP_REPOSITORY} for omega ${version} (open PR: https://github.com/${TAP_REPOSITORY}/compare/main...${branch}?expand=1)`;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const flags = parseFlags(process.argv.slice(2), ["version", "formula"], ["mode"]);
  const mode = flags.mode ?? "app";
  const formula = readFileSync(flags.formula, "utf8");
  if (formulaVersion(formula) !== flags.version)
    throw new Error(`${flags.formula} does not install omega ${flags.version}`);

  if (mode === "app") {
    const token = process.env.GH_TOKEN;
    if (!token) throw new Error("GH_TOKEN must hold a token that can write to the tap");
    console.log(await bumpTap({ version: flags.version, formula, token }));
    return;
  }

  if (mode === "deploy-key") {
    console.log(
      bumpTapWithDeployKey({
        version: flags.version,
        formula,
        deployKey: process.env.HOMEBREW_TAP_DEPLOY_KEY,
        runnerTemp: process.env.RUNNER_TEMP,
      }),
    );
    return;
  }

  throw new Error(`unknown --mode ${mode}; expected "app" or "deploy-key"`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
