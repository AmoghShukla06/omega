// The tap bump: what it opens/pushes, what a rerun changes, and what it refuses, against a fake GitHub API and mocked git.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  bumpTap,
  bumpTapWithDeployKey,
  FORMULA_PATH,
  formulaVersion,
  GITHUB_SSH_KNOWN_HOSTS,
  skipReason,
  TAP_SSH_REMOTE,
} from "./homebrew-tap.mjs";
import { REPO_ROOT } from "./lib.mjs";

const formula = (version, node = "node") =>
  `class Omega < Formula\n  url "https://github.com/future-agi/omega/releases/download/v${version}/omega-cli-${version}.tar.gz"\n  depends_on "${node}"\nend\n`;

const TEST_DEPLOY_KEY = "test-deploy-key-material-not-a-secret";

/** A fake of the GitHub REST calls bumpTap makes, holding main's formula, branches and pull requests. */
function fakeGitHub(mainFormula) {
  const files = new Map([["main", { text: mainFormula, sha: "f0" }]]);
  const branches = new Set(["main"]);
  const pulls = [];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const { pathname, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push(`${method} ${pathname}`);
    const reply = (status, json) =>
      new Response(json === undefined ? "" : JSON.stringify(json), { status });
    if (
      pathname === "/repos/future-agi/homebrew-tap/contents/Formula/omega.rb" &&
      method === "GET"
    ) {
      const file = files.get(searchParams.get("ref"));
      return file
        ? reply(200, { sha: file.sha, content: Buffer.from(file.text).toString("base64") })
        : reply(404, {});
    }
    if (
      pathname === "/repos/future-agi/homebrew-tap/contents/Formula/omega.rb" &&
      method === "PUT"
    ) {
      files.set(body.branch, {
        text: Buffer.from(body.content, "base64").toString("utf8"),
        sha: `f${files.size}`,
      });
      return reply(200, {});
    }
    if (pathname === "/repos/future-agi/homebrew-tap/git/ref/heads/main")
      return reply(200, { object: { sha: "m1" } });
    if (pathname === "/repos/future-agi/homebrew-tap/git/refs" && method === "POST") {
      const name = body.ref.replace("refs/heads/", "");
      if (branches.has(name)) return reply(422, {});
      branches.add(name);
      files.set(name, files.get("main"));
      return reply(201, {});
    }
    if (pathname === "/repos/future-agi/homebrew-tap/pulls" && method === "GET") {
      return reply(
        200,
        pulls.filter((pr) => `future-agi:${pr.head}` === searchParams.get("head")),
      );
    }
    if (pathname === "/repos/future-agi/homebrew-tap/pulls" && method === "POST") {
      const pr = {
        head: body.head,
        title: body.title,
        html_url: `https://github.com/future-agi/homebrew-tap/pull/${pulls.length + 1}`,
      };
      pulls.push(pr);
      return reply(201, pr);
    }
    return reply(500, { message: `unexpected ${method} ${pathname}` });
  };
  return { fetchImpl, files, pulls, calls };
}

/** A mocked git runner that simulates clone/ls-remote/fetch/checkout/commit/push and records SSH security settings. */
function fakeGit({ mainFormula = null, remoteBranches = new Map(), failOn = null } = {}) {
  const calls = [];
  const pushed = new Map();
  let observedSsh = null;
  let currentRepoDir = null;

  const runGit = (args, { cwd, env }) => {
    calls.push({
      args,
      cwd,
      sshCommand: env.GIT_SSH_COMMAND,
      terminalPrompt: env.GIT_TERMINAL_PROMPT,
    });
    if (failOn && args[0] === failOn) {
      throw new Error(`simulated git ${failOn} failure`);
    }

    if (args[0] === "clone") {
      const targetDir = args[args.length - 1];
      currentRepoDir = targetDir;
      const workDir = dirname(targetDir);
      const keyPath = join(workDir, "deploy_key");
      const knownHostsPath = join(workDir, "known_hosts");
      observedSsh = {
        workDir,
        workDirMode: statSync(workDir).mode & 0o777,
        keyPath,
        keyMode: statSync(keyPath).mode & 0o777,
        keyText: readFileSync(keyPath, "utf8"),
        knownHostsPath,
        knownHostsMode: statSync(knownHostsPath).mode & 0o777,
        knownHostsText: readFileSync(knownHostsPath, "utf8"),
        sshCommand: env.GIT_SSH_COMMAND,
      };
      mkdirSync(join(targetDir, "Formula"), { recursive: true });
      if (mainFormula !== null) {
        writeFileSync(join(targetDir, FORMULA_PATH), mainFormula, "utf8");
      }
      return "";
    }

    if (args[0] === "ls-remote") {
      const ref = args[3];
      const branch = ref.replace(/^refs\/heads\//, "");
      return remoteBranches.has(branch) ? `deadbeef\t${ref}\n` : "";
    }

    if (args[0] === "fetch") return "";

    if (args[0] === "checkout" && args[1] === "-B") {
      const branch = args[2];
      const text = remoteBranches.get(branch);
      if (text !== undefined && currentRepoDir) {
        writeFileSync(join(currentRepoDir, FORMULA_PATH), text, "utf8");
      }
      return "";
    }

    if (args[0] === "checkout" && args[1] === "-b") return "";
    if (args[0] === "config" || args[0] === "add" || args[0] === "commit") return "";

    if (args[0] === "push") {
      const refspec = args[2];
      const branch = refspec.replace(/^HEAD:refs\/heads\//, "");
      const content = readFileSync(join(currentRepoDir, FORMULA_PATH), "utf8");
      pushed.set(branch, content);
      remoteBranches.set(branch, content);
      return "";
    }

    throw new Error(`unexpected git invocation: ${args.join(" ")}`);
  };

  return { runGit, calls, pushed, getObservedSsh: () => observedSsh };
}

test("opens one pull request carrying the release's formula byte for byte, and a rerun changes nothing", async () => {
  const gh = fakeGitHub(formula("1.4.0", "node@22"));
  const next = formula("1.5.0");
  assert.equal(
    await bumpTap({ version: "1.5.0", formula: next, token: "t", fetchImpl: gh.fetchImpl }),
    "opened https://github.com/future-agi/homebrew-tap/pull/1",
  );
  assert.equal(gh.files.get("bump-omega-1.5.0").text, next);
  assert.equal(
    gh.files.get("main").text,
    formula("1.4.0", "node@22"),
    "main changes only through the pull request",
  );
  assert.deepEqual(
    gh.pulls.map((pr) => pr.title),
    ["omega 1.5.0"],
  );
  const puts = gh.calls.filter((call) => call.startsWith("PUT")).length;
  assert.equal(
    await bumpTap({ version: "1.5.0", formula: next, token: "t", fetchImpl: gh.fetchImpl }),
    "https://github.com/future-agi/homebrew-tap/pull/1 is up to date with omega 1.5.0",
  );
  assert.equal(
    gh.calls.filter((call) => call.startsWith("PUT")).length,
    puts,
    "a rerun writes nothing",
  );
  assert.equal(gh.pulls.length, 1);
});

test("never moves the tap backwards, never offers a prerelease, and leaves an identical formula alone", async () => {
  const gh = fakeGitHub(formula("1.5.0"));
  assert.match(
    await bumpTap({
      version: "1.4.0",
      formula: formula("1.4.0"),
      token: "t",
      fetchImpl: gh.fetchImpl,
    }),
    /newer than 1\.4\.0; not moving it back/,
  );
  assert.match(
    await bumpTap({
      version: "1.5.0",
      formula: formula("1.5.0"),
      token: "t",
      fetchImpl: gh.fetchImpl,
    }),
    /already installs 1\.5\.0/,
  );
  assert.match(
    await bumpTap({
      version: "1.6.0-rc.1",
      formula: formula("1.6.0-rc.1"),
      token: "t",
      fetchImpl: gh.fetchImpl,
    }),
    /prerelease/,
  );
  assert.deepEqual(
    gh.calls.filter((call) => !call.startsWith("GET")),
    [],
  );
  // Same version, different bytes (the dependency line changed): that is a fix the tap should get.
  assert.equal(skipReason({ version: "1.5.0", current: "1.5.0", sameContent: false }), null);
});

test("deploy-key mode clones over SSH with pinned host key, chmod 600 key, pushes bump branch, and cleans up temp key", (t) => {
  const runnerTemp = mkdtempSync(join(tmpdir(), "omega-tap-runner-"));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));

  const next = formula("1.5.0");
  const git = fakeGit({ mainFormula: formula("1.4.0", "node@22") });
  const msg = bumpTapWithDeployKey({
    version: "1.5.0",
    formula: next,
    deployKey: TEST_DEPLOY_KEY,
    runnerTemp,
    runGit: git.runGit,
  });

  assert.match(
    msg,
    /^pushed branch bump-omega-1\.5\.0 to future-agi\/homebrew-tap for omega 1\.5\.0 \(open PR: https:\/\/github\.com\/future-agi\/homebrew-tap\/compare\/main\.\.\.bump-omega-1\.5\.0\?expand=1\)$/,
  );
  assert.equal(git.pushed.get("bump-omega-1.5.0"), next);

  const ssh = git.getObservedSsh();
  assert.ok(ssh, "clone must run with SSH key and known_hosts prepared");
  assert.equal(ssh.workDirMode, 0o700);
  assert.equal(ssh.keyMode, 0o600);
  assert.equal(ssh.keyText, `${TEST_DEPLOY_KEY}\n`);
  assert.equal(ssh.knownHostsMode, 0o600);
  assert.equal(ssh.knownHostsText, `${GITHUB_SSH_KNOWN_HOSTS}\n`);
  assert.match(ssh.sshCommand, /StrictHostKeyChecking=yes/);
  assert.match(ssh.sshCommand, /IdentitiesOnly=yes/);
  assert.match(ssh.sshCommand, /BatchMode=yes/);
  assert.ok(ssh.sshCommand.includes(ssh.knownHostsPath));
  assert.ok(ssh.sshCommand.includes(ssh.keyPath));

  assert.deepEqual(git.calls[0].args.slice(0, 6), [
    "clone",
    "--depth=1",
    "--branch",
    "main",
    "--single-branch",
    TAP_SSH_REMOTE,
  ]);
  assert.equal(git.calls[0].terminalPrompt, "0");
  assert.deepEqual(git.calls.at(-1).args, ["push", "origin", "HEAD:refs/heads/bump-omega-1.5.0"]);

  assert.equal(existsSync(ssh.workDir), false, "temp workDir holding SSH key must be removed");
  assert.deepEqual(readdirSync(runnerTemp), [], "runnerTemp must have no leftover key directories");
});

test("deploy-key mode enforces version ordering, skips prereleases and identical formulas, and handles reruns idempotently", (t) => {
  const runnerTemp = mkdtempSync(join(tmpdir(), "omega-tap-order-"));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));

  // Prerelease skips before even invoking git or touching disk.
  const preGit = fakeGit({ mainFormula: formula("1.5.0") });
  assert.match(
    bumpTapWithDeployKey({
      version: "1.6.0-rc.1",
      formula: formula("1.6.0-rc.1"),
      deployKey: TEST_DEPLOY_KEY,
      runnerTemp,
      runGit: preGit.runGit,
    }),
    /prerelease/,
  );
  assert.equal(preGit.calls.length, 0);

  // Older version than main skips without pushing.
  const oldGit = fakeGit({ mainFormula: formula("1.5.0") });
  assert.match(
    bumpTapWithDeployKey({
      version: "1.4.0",
      formula: formula("1.4.0"),
      deployKey: TEST_DEPLOY_KEY,
      runnerTemp,
      runGit: oldGit.runGit,
    }),
    /newer than 1\.4\.0; not moving it back/,
  );
  assert.equal(oldGit.pushed.size, 0);
  assert.deepEqual(
    oldGit.calls.map((c) => c.args[0]),
    ["clone"],
  );

  // Identical formula on main skips without pushing.
  const sameGit = fakeGit({ mainFormula: formula("1.5.0") });
  assert.match(
    bumpTapWithDeployKey({
      version: "1.5.0",
      formula: formula("1.5.0"),
      deployKey: TEST_DEPLOY_KEY,
      runnerTemp,
      runGit: sameGit.runGit,
    }),
    /already installs 1\.5\.0/,
  );
  assert.equal(sameGit.pushed.size, 0);

  // Same version with changed bytes (formula fix) pushes bump branch.
  const fixFormula = formula("1.5.0", "node@22");
  const fixGit = fakeGit({ mainFormula: formula("1.5.0", "node") });
  assert.match(
    bumpTapWithDeployKey({
      version: "1.5.0",
      formula: fixFormula,
      deployKey: TEST_DEPLOY_KEY,
      runnerTemp,
      runGit: fixGit.runGit,
    }),
    /^pushed branch bump-omega-1\.5\.0/,
  );
  assert.equal(fixGit.pushed.get("bump-omega-1.5.0"), fixFormula);

  // Rerun when bump branch already has identical formula on remote pushes nothing.
  const rerunGit = fakeGit({
    mainFormula: formula("1.4.0"),
    remoteBranches: new Map([["bump-omega-1.5.0", formula("1.5.0")]]),
  });
  assert.match(
    bumpTapWithDeployKey({
      version: "1.5.0",
      formula: formula("1.5.0"),
      deployKey: TEST_DEPLOY_KEY,
      runnerTemp,
      runGit: rerunGit.runGit,
    }),
    /branch bump-omega-1\.5\.0 on future-agi\/homebrew-tap is already up to date/,
  );
  assert.equal(rerunGit.pushed.size, 0);
  assert.ok(!rerunGit.calls.some((c) => c.args[0] === "push"));
});

test("deploy-key mode refuses empty key and cleans up temp SSH key even when git fails", (t) => {
  const runnerTemp = mkdtempSync(join(tmpdir(), "omega-tap-fail-"));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));

  assert.throws(
    () =>
      bumpTapWithDeployKey({
        version: "1.5.0",
        formula: formula("1.5.0"),
        deployKey: "   ",
        runnerTemp,
      }),
    /HOMEBREW_TAP_DEPLOY_KEY/,
  );

  const failingGit = fakeGit({ mainFormula: formula("1.4.0"), failOn: "push" });
  assert.throws(
    () =>
      bumpTapWithDeployKey({
        version: "1.5.0",
        formula: formula("1.5.0"),
        deployKey: TEST_DEPLOY_KEY,
        runnerTemp,
        runGit: failingGit.runGit,
      }),
    /simulated git push failure/,
  );
  const ssh = failingGit.getObservedSsh();
  assert.ok(ssh);
  assert.equal(existsSync(ssh.workDir), false, "temp key directory must be removed even on error");
  assert.deepEqual(readdirSync(runnerTemp), []);
});

test("formulaVersion reads the release tag from the tarball URL", () => {
  assert.equal(formulaVersion(formula("1.4.0")), "1.4.0");
  assert.equal(formulaVersion("class Omega < Formula\nend\n"), null);
});

test("publish.yml's tap job copies the release asset after the GitHub Release, behind its own environment and approval, supporting both GitHub App and deploy key", () => {
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8");
  const job = workflow.slice(
    workflow.indexOf("  publish-homebrew-tap:"),
    workflow.indexOf("\n  publish-vscode:"),
  );
  assert.match(job, /needs: \[guard, reserve-tag, publish-github-release\]/);
  assert.match(
    job,
    /vars\.HOMEBREW_TAP_APP_CLIENT_ID != ''/,
    "preserves GitHub App client ID switch",
  );
  assert.match(
    job,
    /vars\.HOMEBREW_TAP_DEPLOY_KEY_ENABLED == 'true'/,
    "supports opt-in deploy-key switch so unprotected homebrew-tap environment is never auto-created",
  );
  assert.match(job, /client-id: \$\{\{ vars\.HOMEBREW_TAP_APP_CLIENT_ID \}\}\n/);
  assert.doesNotMatch(job, /app-id:/, "app-id is deprecated at the pinned create-github-app-token");
  assert.match(job, /environment: homebrew-tap\n/);
  assert.match(job, /permissions:\n      contents: read\n      actions: read #/);
  assert.match(
    job,
    /run: node scripts\/ci\/publish\/verify-approval\.mjs --environment homebrew-tap\n/,
  );
  assert.match(job, /sha256sum -c/);
  assert.match(job, /repositories: homebrew-tap\n/);
  assert.match(job, /node scripts\/ci\/publish\/homebrew-tap\.mjs --version "\$VERSION" --formula/);
  assert.match(
    job,
    /HOMEBREW_TAP_DEPLOY_KEY: \$\{\{ secrets\.HOMEBREW_TAP_DEPLOY_KEY \}\}\n/,
    "passes HOMEBREW_TAP_DEPLOY_KEY via env to deploy-key step",
  );
  assert.match(
    job,
    /node scripts\/ci\/publish\/homebrew-tap\.mjs --mode deploy-key --version "\$VERSION" --formula/,
    "invokes deploy-key branch push mode when GitHub App client ID is unset",
  );
});
