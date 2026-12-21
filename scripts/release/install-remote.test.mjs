// scripts/install-remote.sh (the curl | sh installer) and the copy the release stamps: no host is ever
// assumed. The in-tree copy refuses to run without a release server; the stamped copy defaults to
// release/distribution.json releaseServer.baseUrl; only https (or loopback http) is accepted. It lays the
// install out as install.sh does (both receipts, so `omega update --yes` and install.sh's uninstall know
// it), records the server it came from, and replaces only an install and a command link that are omega's.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT, loadDistribution, validateDistribution } from "./coordinates.mjs";
import { STAMP_LINE, stampInstaller, writeReleaseInstaller } from "./installer-stamp.mjs";
import { run, runChecked } from "./lib/npm.mjs";

const INSTALLER = path.join(REPO_ROOT, "scripts", "install-remote.sh");

async function withTemp(body) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-install-remote-"));
  try {
    return await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const isolated = (dir, extra = {}) => ({ PATH: process.env.PATH, HOME: path.join(dir, "home"), OMEGA_BIN_DIR: path.join(dir, "bin"), OMEGA_INSTALL_DIR: path.join(dir, "share", "omega"), ...extra });

async function fakeLinuxLibc(dir, lddVersion) {
  const bin = path.join(dir, "fake-linux-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "uname"), "#!/bin/sh\ncase \"$1\" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n", { mode: 0o755 });
  await writeFile(path.join(bin, "ldd"), `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(lddVersion)}\n`, { mode: 0o755 });
  return bin;
}

/** A loopback release server offering a tiny bundle at `version`; `url` overrides the manifest's tarball URL. */
async function releaseServer(dir, version, { url } = {}) {
  const pkg = path.join(dir, "bundle", "package");
  await mkdir(pkg, { recursive: true });
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "@omega/cli", version }));
  await writeFile(path.join(pkg, "omega-launch.cjs"), `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(`${version}\n`)});\n`, { mode: 0o755 });
  const tarball = path.join(dir, "bundle", "b.tgz");
  await runChecked("tar", ["-czf", tarball, "-C", path.join(dir, "bundle"), "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const bytes = await readFile(tarball);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const base = `http://127.0.0.1:${server.address().port}`;
    if (request.url === "/stable/latest.json") {
      response.end(JSON.stringify({ version, url: url ?? `${base}/stable/b.tgz`, sha256: createHash("sha256").update(bytes).digest("hex") }));
    } else if (request.url === "/stable/b.tgz") {
      response.end(bytes);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("the in-tree installer has no default host and stops before any download without one", async () => {
  const text = await readFile(INSTALLER, "utf8");
  assert.equal(text.split("\n").filter((line) => line === STAMP_LINE).length, 1);
  assert.doesNotMatch(text, /futureagi\.dev(?!, is on a zone with no NS record)/, "no other mention of the unowned zone");
  await withTemp(async (dir) => {
    const result = await run("sh", [INSTALLER], { cwd: dir, env: isolated(dir) });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /no release server is configured: this copy of the installer was not stamped by a release build\. Pass --base-url https:\/\/<release server> or set OMEGA_RELEASE_BASE_URL \(nothing was downloaded\)\./);
    assert.doesNotMatch(result.stdout, /manifest:/, "no manifest was requested");
  });
});

test("plain http is refused unless the server is on this machine; so is a manifest that points a download at plain http", async () => {
  await withTemp(async (dir) => {
    const http = await run("sh", [INSTALLER], { cwd: dir, env: isolated(dir, { OMEGA_RELEASE_BASE_URL: "http://releases.example.com" }) });
    assert.equal(http.code, 1);
    assert.match(http.stderr, /base URL must be https \(plain http only on 127\.0\.0\.1 or localhost; no user:password@\)/);
    const server = await releaseServer(dir, "0.0.7", { url: "http://cdn.example.com/b.tgz" });
    try {
      const result = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /manifest 'url' is not https \(plain http only on 127\.0\.0\.1 or localhost; no user:password@\): http:\/\/cdn\.example\.com\/b\.tgz/);
      assert.deepEqual(server.requests, ["/stable/latest.json"], "the tarball was never fetched");
    } finally {
      await server.close();
    }
  });
});

// URLs a glob on "http://127.0.0.1:*" accepted, or that hide another host behind characters a shell
// pattern does not parse: each names a host that is not this machine, or is not a URL at all.
const SHELLS = ["sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])];
const NOT_LOOPBACK = [
  "http://127.0.0.1:x@evil.example",
  "http://127.0.0.1:x@evil.example/stable",
  "http://localhost:80@evil.example/",
  "http://127.0.0.1@evil.example",
  "http://localhost@evil.example",
  "https://user:secret@releases.example.com",
  "http://127.0.0.1.evil.example",
  "http://localhost.evil.example:8080",
  "http://evil.example#@127.0.0.1",
  "http://evil.example?@127.0.0.1",
  "http://evil.example/@127.0.0.1",
  "http://127.0.0.1:80:90",
  "http://127.0.0.1:abc",
  "http://127.0.0.1 /x",
  "http://127.0.0.1\\@evil.example",
  "http://127.0.0.1\n@evil.example",
  "HTTP://127.0.0.1",
  "ftp://127.0.0.1",
  "https://%65vil.example",
  "https://",
  "https://:443",
  "https://-evil.example",
  "http://[::1]:8080"
];

test("the base URL is parsed, not globbed: userinfo, a look-alike host or a stray character is refused before any request", async () => {
  await withTemp(async (dir) => {
    // Every POSIX shell the installer meets: the host's sh, and dash (Debian's and Ubuntu's sh) where it is installed.
    for (const shell of SHELLS) for (const url of NOT_LOOPBACK) {
      for (const env of [{ OMEGA_RELEASE_BASE_URL: url }, {}]) {
        const args = env.OMEGA_RELEASE_BASE_URL === undefined ? [INSTALLER, "--base-url", url] : [INSTALLER];
        const result = await run(shell, args, { cwd: dir, env: isolated(dir, env) });
        assert.equal(result.code, 1, `${shell}: ${JSON.stringify(url)} was accepted`);
        assert.match(result.stderr, /base URL must be https \(plain http only on 127\.0\.0\.1 or localhost; no user:password@\)/, JSON.stringify(url));
        assert.doesNotMatch(result.stdout, /manifest:/, `${JSON.stringify(url)}: a manifest was requested`);
      }
    }
    // What the parser accepts goes on to the request (here to a closed loopback port, so nothing leaves the machine).
    for (const shell of SHELLS) for (const url of ["https://127.0.0.1:9", "http://127.0.0.1:9", "http://localhost:9/mirror", "https://localhost:9?x=1"]) {
      const result = await run(shell, [INSTALLER, "--base-url", url], { cwd: dir, env: isolated(dir) });
      assert.equal(result.code, 1);
      assert.match(result.stdout, /manifest: /, `${url} was refused: ${result.stderr}`);
      assert.match(result.stderr, /could not download manifest/, url);
    }
    const version = await run("sh", [INSTALLER, "--base-url", "http://127.0.0.1:9", "--version", "../../evil"], { cwd: dir, env: isolated(dir) });
    assert.equal(version.code, 1);
    assert.match(version.stderr, /invalid version: \.\.\/\.\.\/evil/);
    assert.doesNotMatch(version.stdout, /manifest:/);
  });
});

test("the manifest's tarball url is parsed the same way: a loopback look-alike is never downloaded", async () => {
  await withTemp(async (dir) => {
    for (const url of ["http://127.0.0.1:x@evil.example/b.tgz", "http://localhost:1@evil.example/b.tgz", "https://u:p@cdn.example.com/b.tgz", "http://127.0.0.1.evil.example/b.tgz"]) {
      const server = await releaseServer(dir, "0.0.7", { url });
      try {
        const result = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
        assert.equal(result.code, 1, `${url} was accepted`);
        assert.match(result.stderr, /manifest 'url' is not https \(plain http only on 127\.0\.0\.1 or localhost; no user:password@\)/, url);
        assert.deepEqual(server.requests, ["/stable/latest.json"], `${url}: the tarball was fetched`);
      } finally {
        await server.close();
      }
    }
  });
});

test("the stamped copy uses the stamped server with no flag or variable, and a flag still wins", async () => {
  await withTemp(async (dir) => {
    const server = await releaseServer(dir, "0.0.7");
    try {
      const stamped = path.join(dir, "install.sh");
      await writeFile(stamped, stampInstaller(await readFile(INSTALLER, "utf8"), server.url), { mode: 0o755 });
      const result = await run("sh", [stamped], { cwd: dir, env: isolated(dir) });
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes(`release source: ${server.url} (channel stable)`), result.stdout);
      assert.deepEqual(server.requests, ["/stable/latest.json", "/stable/b.tgz"]);
      assert.equal(await readlink(path.join(dir, "bin", "omega")), path.join(await realpath(dir), "share", "omega", "node_modules", ".bin", "omega"));
      const flagged = await run("sh", [stamped, "--base-url", "http://127.0.0.1:9"], { cwd: dir, env: isolated(dir) });
      assert.equal(flagged.code, 1);
      assert.match(flagged.stdout, /release source: http:\/\/127\.0\.0\.1:9 /);
    } finally {
      await server.close();
    }
  });
});

test("stamping writes exactly one line and refuses what a shell line cannot hold", async () => {
  const source = await readFile(INSTALLER, "utf8");
  const stamped = stampInstaller(source, "https://releases.futureagi.com");
  assert.equal(stamped.split("\n").length, source.split("\n").length);
  assert.match(stamped, /^DEFAULT_BASE_URL="https:\/\/releases\.futureagi\.com" # stamped by scripts\/release\/build-release\.mjs/m);
  assert.throws(() => stampInstaller(stamped, "https://releases.futureagi.com"), /exactly once \(found 0\)/);
  for (const bad of ['https://x.futureagi.com/$(id)', 'https://x.futureagi.com/"; rm -rf ~; "', "https://x.futureagi.com/`id`", "ftp://x.futureagi.com"]) {
    assert.throws(() => stampInstaller(source, bad), /a shell line can hold/, bad);
  }
});

test("the release build writes the stamped installer from the config, or an unstamped one that refuses", async () => {
  await withTemp(async (dir) => {
    const dist = validateDistribution({ ...JSON.parse(JSON.stringify(loadDistribution())), releaseServer: { baseUrl: "https://releases.futureagi.com" } });
    const written = await writeReleaseInstaller(dist, { repoRoot: REPO_ROOT, outDir: dir });
    assert.deepEqual({ file: written.file, baseUrl: written.baseUrl, stamped: written.stamped }, { file: "release-server/install.sh", baseUrl: "https://releases.futureagi.com", stamped: true });
    const text = await readFile(path.join(dir, written.file), "utf8");
    assert.equal(createHash("sha256").update(text).digest("hex"), written.sha256);
    assert.match(text, /^DEFAULT_BASE_URL="https:\/\/releases\.futureagi\.com" /m);
    assert.equal((await stat(path.join(dir, written.file))).mode & 0o111, 0o111);
    // The shipped config names no release server, so a release build writes the unstamped copy.
    const unset = loadDistribution();
    const plain = await writeReleaseInstaller(unset, { repoRoot: REPO_ROOT, outDir: path.join(dir, "unset") });
    assert.equal(plain.stamped, false);
    assert.ok((await readFile(path.join(dir, "unset", plain.file), "utf8")).includes(STAMP_LINE));
  });
});

test("the install has install.sh's layout, both receipts and the recorded server, and a re-install replaces it", async () => {
  await withTemp(async (dir) => {
    const server = await releaseServer(dir, "0.0.7");
    try {
      const real = await realpath(dir);
      const result = await run("sh", [INSTALLER, "--base-url", server.url, "--channel", "stable"], { cwd: dir, env: isolated(dir) });
      assert.equal(result.code, 0, result.stderr);
      const install = path.join(real, "share", "omega");
      const target = path.join(install, "node_modules", ".bin", "omega");
      const command = path.join(real, "bin", "omega");
      const targetStat = await stat(target);
      assert.equal(targetStat.isFile(), true, "staged .bin/omega should be a POSIX launcher script");
      assert.equal(targetStat.mode & 0o111, 0o111, "staged .bin/omega should be executable");
      const targetBody = await readFile(target, "utf8");
      assert.ok(targetBody.startsWith("#!/bin/sh\n"), targetBody);
      assert.ok(targetBody.includes('exec node -- "${_omega_dir}/../@omega/cli/omega-launch.cjs" "$@"'), targetBody);
      const owner = await readFile(path.join(install, ".omega-install-owner"), "utf8");
      const [version, id, ...rest] = owner.trimEnd().split("\n");
      assert.equal(version, "omega-cli-install-owner-v1");
      assert.match(id, /^id=remote\.\d+\.\d+$/);
      assert.deepEqual(rest, [`install=${install}`, `command=${command}`, `target=${target}`]);
      assert.equal(await readFile(path.join(real, "bin", ".omega-install-link-owner"), "utf8"), owner.replace("omega-cli-install-owner-v1", "omega-cli-link-owner-v1"));
      assert.equal(await readFile(path.join(install, ".omega-release-source"), "utf8"), `omega-release-source-v1\nbase=${server.url}\nchannel=stable\n`);
      const ran = await run(command, ["--version"], { cwd: dir, env: isolated(dir) });
      assert.equal(ran.stdout, "0.0.7\n");
      const envFileRan = await run(command, ["deploy", "--env-file", "/nonexistent.omega-remote-test.env"], { cwd: dir, env: isolated(dir) });
      assert.equal(envFileRan.code, 0, `expected node -- to pass --env-file to launcher, got stderr=${envFileRan.stderr}`);
      assert.equal(envFileRan.stdout, "0.0.7\n");
      assert.ok(result.stdout.includes(`omega update     # check ${server.url} for a newer build; omega update --yes installs it`), result.stdout);
      const again = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
      assert.equal(again.code, 0, again.stderr);
      assert.notEqual(await readFile(path.join(install, ".omega-install-owner"), "utf8"), "", "the receipt is rewritten");
    } finally {
      await server.close();
    }
  });
});

test("a re-install drops the copy an earlier `omega update --yes` kept, so a rollback can never bring back an older release", async () => {
  await withTemp(async (dir) => {
    const server = await releaseServer(dir, "0.0.7");
    try {
      const real = await realpath(dir);
      const first = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
      assert.equal(first.code, 0, first.stderr);
      // What `omega update --yes` leaves beside the install it swapped (packages/cli/src/update/bundle-rollback.ts).
      const kept = path.join(real, "share", "omega", "node_modules", "@omega", ".cli.previous");
      await mkdir(kept, { recursive: true });
      await writeFile(path.join(kept, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.6" }));
      await writeFile(path.join(kept, "omega-launch.cjs"), "process.stdout.write('0.0.6\\n');\n", { mode: 0o755 });
      const again = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
      assert.equal(again.code, 0, again.stderr);
      assert.equal(existsSync(kept), false, "the whole install directory, kept copy included, is replaced");
      const ran = await run(path.join(real, "bin", "omega"), ["--version"], { cwd: dir, env: isolated(dir) });
      assert.equal(ran.stdout, "0.0.7\n");
    } finally {
      await server.close();
    }
  });
});

test("an install directory or a command link that is not omega's is refused before anything changes", async () => {
  await withTemp(async (dir) => {
    const server = await releaseServer(dir, "0.0.7");
    try {
      const foreign = path.join(dir, "share", "omega");
      await mkdir(foreign, { recursive: true });
      await writeFile(path.join(foreign, "notes.txt"), "mine");
      const refusedDir = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
      assert.equal(refusedDir.code, 1);
      assert.match(refusedDir.stderr, /refusing to replace .*share\/omega: it is not an omega install \(no install receipt; nothing was changed\)/);
      assert.equal(await readFile(path.join(foreign, "notes.txt"), "utf8"), "mine");
      await rm(foreign, { recursive: true });

      await mkdir(path.join(dir, "bin"), { recursive: true });
      await symlink("/usr/bin/true", path.join(dir, "bin", "omega"));
      const refusedLink = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
      assert.equal(refusedLink.code, 1);
      assert.match(refusedLink.stderr, /refusing to replace .*bin\/omega: it points at \/usr\/bin\/true, not at omega's install/);
      assert.equal(await readlink(path.join(dir, "bin", "omega")), "/usr/bin/true");
      await rm(path.join(dir, "bin", "omega"));
      await writeFile(path.join(dir, "bin", "omega"), "#!/bin/sh\n");
      const refusedFile = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
      assert.equal(refusedFile.code, 1);
      assert.match(refusedFile.stderr, /it is not a link omega made/);
      await assert.rejects(stat(path.join(dir, "share", "omega")), "no install was made");
    } finally {
      await server.close();
    }
  });
});

test("the layout an earlier installer wrote (the bundle extracted into the install directory) is replaced", async () => {
  await withTemp(async (dir) => {
    const server = await releaseServer(dir, "0.0.7");
    try {
      const legacy = path.join(dir, "share", "omega");
      await mkdir(legacy, { recursive: true });
      await writeFile(path.join(legacy, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.6" }, null, 2));
      await writeFile(path.join(legacy, "omega-launch.cjs"), "", { mode: 0o755 });
      await mkdir(path.join(dir, "bin"), { recursive: true });
      await symlink(path.join(await realpath(dir), "share", "omega", "omega-launch.cjs"), path.join(dir, "bin", "omega"));
      const result = await run("sh", [INSTALLER, "--base-url", server.url], { cwd: dir, env: isolated(dir) });
      assert.equal(result.code, 0, result.stderr);
      assert.equal((await run(path.join(dir, "bin", "omega"), ["--version"], { cwd: dir, env: isolated(dir) })).stdout, "0.0.7\n");
      await assert.rejects(stat(path.join(legacy, "omega-launch.cjs")));
    } finally {
      await server.close();
    }
  });
});

test("an install directory and a bin directory that nest are refused before any download", async () => {
  await withTemp(async (dir) => {
    for (const [bin, install, message] of [
      [path.join(dir, "share", "omega", "bin"), path.join(dir, "share", "omega"), /bin dir must not be inside the install dir/],
      [path.join(dir, "bin"), path.join(dir, "bin", "omega-install"), /install dir must not be inside the bin dir/]
    ]) {
      const result = await run("sh", [INSTALLER, "--base-url", "http://127.0.0.1:9"], { cwd: dir, env: isolated(dir, { OMEGA_BIN_DIR: bin, OMEGA_INSTALL_DIR: install }) });
      assert.equal(result.code, 1);
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stdout, /manifest:/, "no manifest was requested");
    }
  });
});

/** A loopback GitHub Releases server serving SHA256SUMS.txt + omega-cli-<version>.tar.gz. */
async function githubReleaseServer(dir, version, { repo = "future-agi/omega", pkgName = "@omega/cli", badSha = false, dropEntry = false } = {}) {
  const pkg = path.join(dir, `gh-bundle-${version}`, "package");
  await mkdir(pkg, { recursive: true });
  // Shaped like a real release asset: npm links its bin when install.sh --tarball installs it.
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: pkgName, version, bin: { omega: "omega-launch.cjs" } }));
  await writeFile(path.join(pkg, "omega-launch.cjs"), `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(`${version}\n`)});\n`, { mode: 0o755 });
  const asset = `omega-cli-${version}.tar.gz`;
  const tarball = path.join(dir, `gh-bundle-${version}`, asset);
  await runChecked("tar", ["-czf", tarball, "-C", path.join(dir, `gh-bundle-${version}`), "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const bytes = await readFile(tarball);
  const sha = badSha ? "0".repeat(64) : createHash("sha256").update(bytes).digest("hex");
  const checksums = dropEntry
    ? `${"1".repeat(64)}  omega-vscode-${version}.tar.gz\n`
    : `${"1".repeat(64)}  omega-vscode-${version}.tar.gz\n${sha}  ${asset}\n`;
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const latestPrefix = `/${repo}/releases/latest/download`;
    const pinnedPrefix = `/${repo}/releases/download/v${version}`;
    if (request.url === `${latestPrefix}/SHA256SUMS.txt` || request.url === `${pinnedPrefix}/SHA256SUMS.txt`) {
      response.end(checksums);
    } else if (request.url === `${latestPrefix}/${asset}` || request.url === `${pinnedPrefix}/${asset}`) {
      response.end(bytes);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("--github downloads SHA256SUMS.txt + omega-cli-<ver>.tar.gz, verifies sha256, installs receipts, and records github source", async () => {
  await withTemp(async (dir) => {
    const server = await githubReleaseServer(dir, "1.0.0");
    try {
      const real = await realpath(dir);
      const result = await run("sh", [INSTALLER, "--github"], {
        cwd: dir,
        env: isolated(dir, { OMEGA_GITHUB_BASE_URL: server.url })
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(server.requests, [
        "/future-agi/omega/releases/latest/download/SHA256SUMS.txt",
        "/future-agi/omega/releases/latest/download/omega-cli-1.0.0.tar.gz"
      ]);
      const install = path.join(real, "share", "omega");
      const command = path.join(real, "bin", "omega");
      assert.equal((await run(command, ["--version"], { cwd: dir, env: isolated(dir) })).stdout, "1.0.0\n");
      assert.equal(
        await readFile(path.join(install, ".omega-release-source"), "utf8"),
        `omega-release-source-v1\nbase=${server.url}/future-agi/omega/releases\nchannel=github\n`
      );
      assert.match(await readFile(path.join(install, ".omega-install-owner"), "utf8"), /^omega-cli-install-owner-v1\n/);
    } finally {
      await server.close();
    }
  });
});

test("--source github --version and OMEGA_INSTALL_SOURCE=github resolve pinned releases and accept @future-agi/omega bundles", async () => {
  await withTemp(async (dir) => {
    const server = await githubReleaseServer(dir, "1.0.0", { pkgName: "@future-agi/omega" });
    try {
      const pinned = await run("sh", [INSTALLER, "--source", "github", "--version", "1.0.0"], {
        cwd: dir,
        env: isolated(dir, { OMEGA_GITHUB_BASE_URL: server.url })
      });
      assert.equal(pinned.code, 0, pinned.stderr);
      assert.deepEqual(server.requests, [
        "/future-agi/omega/releases/download/v1.0.0/SHA256SUMS.txt",
        "/future-agi/omega/releases/download/v1.0.0/omega-cli-1.0.0.tar.gz"
      ]);
      assert.equal((await run(path.join(dir, "bin", "omega"), ["--version"], { cwd: dir, env: isolated(dir) })).stdout, "1.0.0\n");

      const byEnv = await run("sh", [INSTALLER], {
        cwd: dir,
        env: isolated(dir, { OMEGA_INSTALL_SOURCE: "github", OMEGA_GITHUB_BASE_URL: server.url })
      });
      assert.equal(byEnv.code, 0, byEnv.stderr);
      assert.equal(server.requests[2], "/future-agi/omega/releases/latest/download/SHA256SUMS.txt");
    } finally {
      await server.close();
    }
  });
});

test("install.sh --tarball installs a GitHub release asset (@future-agi/omega), and install.sh uninstall removes it and a --github copy", async () => {
  await withTemp(async (dir) => {
    const server = await githubReleaseServer(dir, "1.0.1", { pkgName: "@future-agi/omega" });
    try {
      const installSh = path.join(REPO_ROOT, "install.sh");
      const real = await realpath(dir);
      const install = path.join(real, "share", "omega");
      const env = isolated(dir);
      const sha256 = createHash("sha256").update(await readFile(path.join(dir, "gh-bundle-1.0.1", "omega-cli-1.0.1.tar.gz"))).digest("hex");
      const assetUrl = `${server.url}/future-agi/omega/releases/download/v1.0.1/omega-cli-1.0.1.tar.gz`;
      const tarballInstall = async (label) => {
        const result = await run("bash", [installSh, "--tarball", assetUrl, "--sha256", sha256], { cwd: dir, env });
        assert.equal(result.code, 0, `${label}: ${result.stdout}\n${result.stderr}`);
        assert.equal((await run(path.join(real, "bin", "omega"), ["--version"], { cwd: dir, env })).stdout, "1.0.1\n", label);
        const pkg = JSON.parse(await readFile(path.join(install, "node_modules", "@omega", "cli", "package.json"), "utf8"));
        assert.equal(pkg.name, "@future-agi/omega", `${label}: the asset sits where install.sh and omega update expect it`);
      };
      const githubInstall = async () => {
        const result = await run("sh", [INSTALLER, "--github"], { cwd: dir, env: isolated(dir, { OMEGA_GITHUB_BASE_URL: server.url }) });
        assert.equal(result.code, 0, result.stderr);
      };
      const uninstall = async (label) => {
        const result = await run("bash", [installSh, "uninstall"], { cwd: dir, env });
        assert.equal(result.code, 0, `${label}: ${result.stdout}\n${result.stderr}`);
        assert.deepEqual(readdirSync(path.join(real, "bin")), [], `${label}: the command and its receipt are gone`);
        assert.equal(existsSync(install), false, `${label}: the install directory is gone`);
      };

      await tarballInstall("--tarball");
      await tarballInstall("--tarball over its own install");
      await uninstall("--tarball install");

      await githubInstall();
      await tarballInstall("--tarball over a --github copy");
      await uninstall("--tarball over a --github copy");

      await githubInstall();
      await uninstall("--github copy");
    } finally {
      await server.close();
    }
  });
});

test("--github refuses sha256 mismatch, missing SHA256SUMS entry, bad repo names, and non-loopback plain http", async () => {
  await withTemp(async (dir) => {
    const badSha = await githubReleaseServer(dir, "1.0.1", { badSha: true });
    try {
      const res = await run("sh", [INSTALLER, "--github"], {
        cwd: dir,
        env: isolated(dir, { OMEGA_GITHUB_BASE_URL: badSha.url })
      });
      assert.equal(res.code, 1);
      assert.match(res.stderr, /sha256 mismatch — refusing to install/);
      await assert.rejects(stat(path.join(dir, "share", "omega")), "nothing installed on sha mismatch");
    } finally {
      await badSha.close();
    }

    const missing = await githubReleaseServer(dir, "1.0.2", { dropEntry: true });
    try {
      const res = await run("sh", [INSTALLER, "--github"], {
        cwd: dir,
        env: isolated(dir, { OMEGA_GITHUB_BASE_URL: missing.url })
      });
      assert.equal(res.code, 1);
      assert.match(res.stderr, /has no matching omega-cli release asset/);
    } finally {
      await missing.close();
    }

    for (const badRepo of ["../evil", "future-agi/omega/extra", "future-agi", "bad repo/omega"]) {
      const res = await run("sh", [INSTALLER, "--github", "--github-repo", badRepo], {
        cwd: dir,
        env: isolated(dir)
      });
      assert.equal(res.code, 1, `bad repo ${badRepo} was accepted`);
      assert.match(res.stderr, /invalid GitHub repository/);
    }

    const plainHttp = await run("sh", [INSTALLER, "--github"], {
      cwd: dir,
      env: isolated(dir, { OMEGA_GITHUB_BASE_URL: "http://github.example.com" })
    });
    assert.equal(plainHttp.code, 1);
    assert.match(plainHttp.stderr, /GitHub base URL must be https/);
  });
});

test("install.sh --tarball accepts @future-agi/omega release assets and both install-remote.sh --uninstall and install.sh uninstall remove one-liner installs", async () => {
  await withTemp(async (dir) => {
    const installSh = path.join(REPO_ROOT, "install.sh");
    // Build a release-shaped @future-agi/omega tarball (matching GitHub Release assets)
    const pkgDir = path.join(dir, "published-tar", "package");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@future-agi/omega", version: "1.0.1", bin: { omega: "omega-launch.cjs" } })
    );
    await writeFile(
      path.join(pkgDir, "omega-launch.cjs"),
      "#!/usr/bin/env node\nprocess.stdout.write('1.0.1\\n');\n",
      { mode: 0o755 }
    );
    const tgz = path.join(dir, "published-tar", "omega-cli-1.0.1.tar.gz");
    await runChecked("tar", ["-czf", tgz, "-C", path.join(dir, "published-tar"), "package"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" }
    });
    const sha256 = createHash("sha256").update(await readFile(tgz)).digest("hex");

    // 1. ./install.sh --tarball <@future-agi/omega tarball> --sha256 <hex>
    const env1 = isolated(dir);
    const installed = await run("bash", [installSh, "--tarball", tgz, "--sha256", sha256], { cwd: REPO_ROOT, env: env1 });
    assert.equal(installed.code, 0, `${installed.stdout}\n${installed.stderr}`);
    const ver = await run(path.join(dir, "bin", "omega"), ["--version"], { env: env1 });
    assert.equal(ver.code, 0, ver.stderr);
    assert.equal(ver.stdout.trim(), "1.0.1");

    // Uninstall via ./install.sh uninstall
    const uninstalled1 = await run("bash", [installSh, "uninstall"], { cwd: REPO_ROOT, env: env1 });
    assert.equal(uninstalled1.code, 0, `${uninstalled1.stdout}\n${uninstalled1.stderr}`);
    assert.equal(existsSync(path.join(dir, "bin", "omega")), false);
    assert.equal(existsSync(path.join(dir, "share", "omega")), false);

    // 2. install-remote.sh --github (serving @future-agi/omega) -> install-remote.sh --uninstall
    const gh = await githubReleaseServer(dir, "1.0.1");
    try {
      const env2 = isolated(dir, { OMEGA_GITHUB_BASE_URL: gh.url });
      const rem = await run("sh", [INSTALLER, "--github"], { cwd: dir, env: env2 });
      assert.equal(rem.code, 0, `${rem.stdout}\n${rem.stderr}`);
      assert.equal(existsSync(path.join(dir, "bin", "omega")), true);

      // Uninstall via install-remote.sh --uninstall
      const remUn = await run("sh", [INSTALLER, "--uninstall"], { cwd: dir, env: env2 });
      assert.equal(remUn.code, 0, `${remUn.stdout}\n${remUn.stderr}`);
      assert.equal(existsSync(path.join(dir, "bin", "omega")), false);
      assert.equal(existsSync(path.join(dir, "share", "omega")), false);

      // Re-install via install-remote.sh --github -> uninstall via install.sh uninstall
      const rem2 = await run("sh", [INSTALLER, "--github"], { cwd: dir, env: env2 });
      assert.equal(rem2.code, 0, `${rem2.stdout}\n${rem2.stderr}`);
      const shUn = await run("bash", [installSh, "uninstall"], { cwd: REPO_ROOT, env: env2 });
      assert.equal(shUn.code, 0, `${shUn.stdout}\n${shUn.stderr}`);
      assert.equal(existsSync(path.join(dir, "bin", "omega")), false);
      assert.equal(existsSync(path.join(dir, "share", "omega")), false);
    } finally {
      await gh.close();
    }
  });
});

test("install-remote.sh --uninstall --purge refuses an unsafe OMEGA_HOME before removing anything, and purges a real one", async () => {
  await withTemp(async (dir) => {
    const home = path.join(dir, "home");
    await mkdir(path.join(home, "keep"), { recursive: true });
    await writeFile(path.join(home, "keep", "file.txt"), "keep\n");
    const shareDir = path.join(dir, "share", "omega");
    await mkdir(shareDir, { recursive: true });
    await writeFile(path.join(shareDir, "omega-launch.cjs"), "#!/usr/bin/env node\n");
    await writeFile(path.join(shareDir, "package.json"), JSON.stringify({ name: "@future-agi/omega", version: "1.0.1" }));
    const outside = path.join(dir, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "file.txt"), "outside\n");
    await symlink(outside, path.join(dir, "omega-home-link"));

    const unsafe = [
      [home, /refusing to purge the home directory/],
      [`${home}/`, /refusing to purge the home directory/],
      [`${home}/keep/..`, /must not end in \. or \.\./],
      ["relative/.omega", /OMEGA_HOME must be an absolute path/],
      ["/", /refusing to purge the filesystem root/],
      [dir, /it contains the home directory/],
      [path.join(dir, "omega-home-link"), /it is not a directory/]
    ];
    for (const [omegaHome, message] of unsafe) {
      const res = await run("sh", [INSTALLER, "--uninstall", "--purge"], { cwd: dir, env: isolated(dir, { OMEGA_HOME: omegaHome }) });
      assert.equal(res.code, 1, `OMEGA_HOME=${omegaHome}: ${res.stdout}\n${res.stderr}`);
      assert.match(res.stderr, message, `OMEGA_HOME=${omegaHome}`);
      assert.equal(existsSync(path.join(home, "keep", "file.txt")), true, `OMEGA_HOME=${omegaHome} removed the home directory`);
      assert.equal(existsSync(path.join(outside, "file.txt")), true, `OMEGA_HOME=${omegaHome} followed the symlink`);
      assert.equal(existsSync(shareDir), true, `OMEGA_HOME=${omegaHome} removed the install before refusing`);
    }

    const omegaHome = path.join(home, ".omega");
    await mkdir(omegaHome, { recursive: true });
    await writeFile(path.join(omegaHome, "connect.json"), "{}\n");
    const purged = await run("sh", [INSTALLER, "--uninstall", "--purge"], { cwd: dir, env: isolated(dir) });
    assert.equal(purged.code, 0, `${purged.stdout}\n${purged.stderr}`);
    assert.equal(existsSync(omegaHome), false);
    assert.equal(existsSync(shareDir), false);
    assert.equal(existsSync(path.join(home, "keep", "file.txt")), true);
  });
});

for (const [label, lddVersion, hint] of [
  ["musl", "musl libc (x86_64)", /uses musl.*glibc 2\.28\+.*container image.*unofficial Node\.js musl build/i],
  ["old glibc", "ldd (GNU libc) 2.17", /has glibc 2\.17.*builds require glibc 2\.28\+.*container image.*unofficial Node\.js older-glibc build/i]
]) {
  test(`installs on a ${label} Linux host when a working Node is already on PATH`, async () => {
    await withTemp(async (dir) => {
      const server = await releaseServer(dir, "1.0.2");
      try {
        const fakeBin = await fakeLinuxLibc(dir, lddVersion);
        const res = await run("/bin/sh", [INSTALLER, "--base-url", server.url], {
          cwd: dir,
          env: isolated(dir, { PATH: `${fakeBin}:${process.env.PATH}` })
        });
        assert.equal(res.code, 0, `expected install on ${label} with node on PATH, got stdout=${res.stdout} stderr=${res.stderr}`);
        assert.equal(existsSync(path.join(dir, "bin", "omega")), true, "omega must be linked when Node works");
      } finally {
        await server.close();
      }
    });
  });

  test(`explains the ${label} libc when Node is too old there`, async () => {
    await withTemp(async (dir) => {
      const server = await releaseServer(dir, "1.0.2");
      try {
        const fakeBin = await fakeLinuxLibc(dir, lddVersion);
        await writeFile(
          path.join(fakeBin, "node"),
          [
            "#!/bin/sh",
            'if [ "$1" = "-v" ] || [ "$1" = "--version" ]; then echo v18.19.0; exit 0; fi',
            'case "$2" in *"[0]"*) echo 18 ;; *"[1]"*) echo 19 ;; *) echo 18.19.0 ;; esac',
            ""
          ].join("\n"),
          { mode: 0o755 }
        );
        const res = await run("/bin/sh", [INSTALLER, "--base-url", server.url], {
          cwd: dir,
          env: isolated(dir, { PATH: `${fakeBin}:${process.env.PATH}` })
        });
        assert.notEqual(res.code, 0, `expected non-zero exit on ${label} with old node, got stdout=${res.stdout} stderr=${res.stderr}`);
        assert.match(res.stderr, hint);
        assert.equal(existsSync(path.join(dir, "bin", "omega")), false, "omega must not be linked when Node is too old");
      } finally {
        await server.close();
      }
    });
  });
}

test("exits non-zero without Node.js on PATH and never prints installed or Next", async () => {
  await withTemp(async (dir) => {
    const server = await releaseServer(dir, "1.0.2");
    try {
      const noNodeBin = path.join(dir, "no-node-bin");
      await mkdir(noNodeBin, { recursive: true });
      for (const binDir of ["/usr/bin", "/bin"]) {
        if (!existsSync(binDir)) continue;
        for (const name of readdirSync(binDir)) {
          if (name === "node" || name === "nodejs") continue;
          const dest = path.join(noNodeBin, name);
          if (!existsSync(dest)) {
            await symlink(path.join(binDir, name), dest).catch(() => {});
          }
        }
      }
      const res = await run("/bin/sh", [INSTALLER, "--base-url", server.url], {
        cwd: dir,
        env: isolated(dir, { PATH: noNodeBin })
      });
      assert.notEqual(res.code, 0, `expected non-zero exit without node, got stdout=${res.stdout} stderr=${res.stderr}`);
      assert.match(res.stderr, /Node\.js.*22\.18\+/);
      assert.doesNotMatch(res.stdout, /installed omega/);
      assert.doesNotMatch(res.stdout, /Next:/);
    } finally {
      await server.close();
    }
  });
});

for (const oldNode of ["18.19.0", "22.17.0"]) {
  test(`exits non-zero with Node ${oldNode} on PATH and never links or prints installed`, async () => {
    await withTemp(async (dir) => {
      const server = await releaseServer(dir, "1.0.2");
      try {
        const fakeBin = path.join(dir, "old-node-bin");
        await mkdir(fakeBin, { recursive: true });
        const [major, minor] = oldNode.split(".");
        await writeFile(
          path.join(fakeBin, "node"),
          [
            "#!/bin/sh",
            `if [ "$1" = "-v" ] || [ "$1" = "--version" ]; then echo v${oldNode}; exit 0; fi`,
            `case "$2" in *"[0]"*) echo ${major} ;; *"[1]"*) echo ${minor} ;; *) echo ${oldNode} ;; esac`,
            ""
          ].join("\n"),
          { mode: 0o755 }
        );
        const res = await run("/bin/sh", [INSTALLER, "--base-url", server.url], {
          cwd: dir,
          env: isolated(dir, { PATH: `${fakeBin}:${process.env.PATH}` })
        });
        assert.notEqual(res.code, 0, `expected non-zero exit with node ${oldNode}, got stdout=${res.stdout} stderr=${res.stderr}`);
        assert.match(res.stderr, new RegExp(`Node\\.js 22\\.18\\+ is required.*found v${oldNode.replaceAll(".", "\\.")}`));
        assert.doesNotMatch(res.stdout, /installed omega/);
        assert.doesNotMatch(res.stdout, /Next:/);
        assert.equal(existsSync(path.join(dir, "bin", "omega")), false, "omega must not be linked when Node is too old");
      } finally {
        await server.close();
      }
    });
  });
}
