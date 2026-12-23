import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkDockerComposeVersions,
  checkReadmeVersions,
  checkRepoDockerComposeVersions,
  resolveDockerComposeVersion,
} from "./check-docker-compose-versions.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCRIPT = join(REPO_ROOT, "scripts", "check-docker-compose-versions.mjs");
const REPO_VERSION = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;

test("repository docker-compose.yml, docker-compose.build.yml, .env.example, and release Dockerfiles match policy", () => {
  const errors = checkRepoDockerComposeVersions(REPO_ROOT, { env: {} });
  assert.deepEqual(errors, [], errors.join("\n"));
});

test("resolveDockerComposeVersion resolves git tags and explicit expected versions strictly without package.json fallback", () => {
  const fromBranch = resolveDockerComposeVersion({
    root: REPO_ROOT,
    env: { GITHUB_REF: "refs/heads/main" },
  });
  assert.deepEqual(fromBranch, {
    version: REPO_VERSION,
    source: "package.json",
  });

  const fromTagRef = resolveDockerComposeVersion({
    root: REPO_ROOT,
    env: { GITHUB_REF: "refs/tags/v1.4.2" },
  });
  assert.deepEqual(fromTagRef, {
    version: "1.4.2",
    source: "tag",
  });

  const fromRefType = resolveDockerComposeVersion({
    root: REPO_ROOT,
    env: { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.4.2" },
  });
  assert.deepEqual(fromRefType, {
    version: "1.4.2",
    source: "tag",
  });

  const fromExplicitTag = resolveDockerComposeVersion({
    root: REPO_ROOT,
    env: { GITHUB_REF: "refs/heads/main" },
    tag: "v1.5.0-rc.1",
  });
  assert.deepEqual(fromExplicitTag, {
    version: "1.5.0-rc.1",
    source: "tag",
  });

  const fromExpectedVersion = resolveDockerComposeVersion({
    root: REPO_ROOT,
    env: { GITHUB_REF: "refs/heads/main" },
    expectedVersion: "v1.6.0",
  });
  assert.deepEqual(fromExpectedVersion, {
    version: "1.6.0",
    source: "cli",
  });

  assert.throws(
    () => resolveDockerComposeVersion({ root: REPO_ROOT, tag: "not-semver" }),
    /Invalid tag/,
  );
  assert.throws(
    () => resolveDockerComposeVersion({ root: REPO_ROOT, expectedVersion: "not-semver" }),
    /Invalid version/,
  );
});

test("resolveDockerComposeVersion detects detached v* git tag checkouts when GITHUB_REF is unset", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-compose-tag-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.1" }) + "\n");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["add", "package.json"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  execFileSync("git", ["tag", "v1.4.2"], { cwd: dir });

  assert.equal(resolveDockerComposeVersion({ root: dir, env: {} }).source, "package.json");

  execFileSync("git", ["checkout", "-q", "--detach", "v1.4.2"], { cwd: dir });
  assert.deepEqual(resolveDockerComposeVersion({ root: dir, env: {} }), {
    version: "1.4.2",
    source: "tag",
  });
});

test("tag build strictly requires Compose, .env.example, Dockerfiles, and README to match the tag version with no package.json fallback", () => {
  const composeAt = (ver) =>
    [
      "services:",
      "  omega-server:",
      `    image: ghcr.io/future-agi/omega-server:\${OMEGA_VERSION:-${ver}}`,
      "  omega-studio:",
      `    image: ghcr.io/future-agi/omega-studio:\${OMEGA_VERSION:-${ver}}`,
      "  omega-cli:",
      `    image: ghcr.io/future-agi/omega-cli:\${OMEGA_VERSION:-${ver}}`,
      "  omega-sandbox:",
      `    image: \${OMEGA_SANDBOX_IMAGE:-ghcr.io/future-agi/omega-sandbox:\${OMEGA_VERSION:-${ver}}}`,
      "  omega-computer-use:",
      `    image: ghcr.io/future-agi/omega-computer:\${OMEGA_VERSION:-${ver}}`,
    ].join("\n");

  // Matching tag version passes cleanly.
  const ok = checkDockerComposeVersions({
    version: "1.4.2",
    source: "tag",
    composeText: composeAt("1.4.2"),
    envExampleText: "# OMEGA_VERSION=1.4.2\nOMEGA_SANDBOX_IMAGE=\n",
    dockerfiles: { Dockerfile: "ARG OMEGA_VERSION=1.4.2\n" },
    readmeText: "docker pull ghcr.io/future-agi/omega-server:1.4.2\nGA `v1.4.2`\n",
  });
  assert.deepEqual(ok, [], ok.join("\n"));

  // Stale defaults (e.g. still at an older package.json version 1.0.1) MUST fail on a v1.4.2 tag build.
  const mismatchErrors = checkDockerComposeVersions({
    version: "1.4.2",
    source: "tag",
    composeText: composeAt("1.0.1"),
    envExampleText: "# OMEGA_VERSION=1.0.1\nOMEGA_SANDBOX_IMAGE=\n",
    dockerfiles: { Dockerfile: "ARG OMEGA_VERSION=1.0.1\n" },
    readmeText: "docker pull ghcr.io/future-agi/omega-server:1.0.1\nGA `v1.0.1`\n",
  });
  assert.equal(mismatchErrors.length, 9, mismatchErrors.join("\n"));
  assert.match(mismatchErrors[0], /must default to \$\{OMEGA_VERSION:-1\.4\.2\} \(matching tag 1\.4\.2\)/);
  assert.match(mismatchErrors[5], /\.env\.example has.*1\.0\.1.*expected.*1\.4\.2/);
  assert.match(mismatchErrors[6], /Dockerfile declares ARG OMEGA_VERSION=1\.0\.1, expected 1\.4\.2/);
  assert.match(mismatchErrors[7], /README\.md:1 pins omega-server:1\.0\.1, expected omega-server:1\.4\.2 \(tag\)/);
  assert.match(mismatchErrors[8], /README\.md:2 says GA `v1\.0\.1`, expected `v1\.4\.2` \(tag\)/);

  // Unparameterized Compose tags also fail even when version matches.
  const unparameterized = composeAt("1.4.2").replace(
    "omega-server:${OMEGA_VERSION:-1.4.2}",
    "omega-server:1.4.2",
  );
  const unparamErrors = checkDockerComposeVersions({
    version: "1.4.2",
    source: "tag",
    composeText: unparameterized,
    envExampleText: "# OMEGA_VERSION=1.4.2\nOMEGA_SANDBOX_IMAGE=\n",
    dockerfiles: { Dockerfile: "ARG OMEGA_VERSION=1.4.2\n" },
  });
  assert.equal(unparamErrors.length, 1, unparamErrors.join("\n"));
  assert.match(
    unparamErrors[0],
    /omega-server:1\.4\.2.*must default to \$\{OMEGA_VERSION:-1\.4\.2\}/,
  );
});

test("CLI --print-version, --expected-version, and GITHUB_REF tag builds enforce strict tag matching", () => {
  const tagOut = execFileSync(process.execPath, [SCRIPT, "--print-version"], {
    cwd: REPO_ROOT,
    env: { ...process.env, GITHUB_REF: "refs/tags/v9.9.9" },
    encoding: "utf8",
  }).trim();
  assert.equal(tagOut, "9.9.9");

  const branchOut = execFileSync(process.execPath, [SCRIPT, "--print-version"], {
    cwd: REPO_ROOT,
    env: { ...process.env, GITHUB_REF: "refs/heads/main" },
    encoding: "utf8",
  }).trim();
  assert.equal(branchOut, REPO_VERSION);

  // Matching tag ref succeeds.
  const matchingTagOut = execFileSync(process.execPath, [SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, GITHUB_REF: `refs/tags/v${REPO_VERSION}` },
    encoding: "utf8",
  });
  assert.match(matchingTagOut, new RegExp(`tag ${REPO_VERSION.replaceAll(".", "\\.")}`));

  // Matching --expected-version succeeds.
  const matchingCliOut = execFileSync(
    process.execPath,
    [SCRIPT, "--expected-version", REPO_VERSION],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, GITHUB_REF: "refs/heads/main" },
      encoding: "utf8",
    },
  );
  assert.match(matchingCliOut, new RegExp(`expected version ${REPO_VERSION.replaceAll(".", "\\.")}`));

  // Mismatched tag ref MUST fail (no package.json fallback!).
  const mismatchedTag = spawnSync(process.execPath, [SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, GITHUB_REF: "refs/tags/v9.9.9" },
    encoding: "utf8",
  });
  assert.equal(mismatchedTag.status, 1, mismatchedTag.stdout + mismatchedTag.stderr);
  assert.match(mismatchedTag.stderr, /must default to \$\{OMEGA_VERSION:-9\.9\.9\} \(matching tag 9\.9\.9\)/);
  assert.match(mismatchedTag.stderr, /\.env\.example has.*expected.*9\.9\.9/);
  assert.match(mismatchedTag.stderr, /Dockerfile declares ARG OMEGA_VERSION=.*, expected 9\.9\.9/);

  // Mismatched --expected-version MUST fail (no package.json fallback!).
  const mismatchedCli = spawnSync(process.execPath, [SCRIPT, "--expected-version", "9.9.9"], {
    cwd: REPO_ROOT,
    env: { ...process.env, GITHUB_REF: "refs/heads/main" },
    encoding: "utf8",
  });
  assert.equal(mismatchedCli.status, 1, mismatchedCli.stdout + mismatchedCli.stderr);
  assert.match(
    mismatchedCli.stderr,
    /must default to \$\{OMEGA_VERSION:-9\.9\.9\} \(matching expected version 9\.9\.9\)/,
  );
});

test("docker-publish.yml resolves VERSION via check-docker-compose-versions.mjs without overriding OMEGA_VERSION", () => {
  const workflow = readFileSync(
    join(REPO_ROOT, ".github", "workflows", "docker-publish.yml"),
    "utf8",
  );
  assert.match(
    workflow,
    /VERSION=\$\(node scripts\/check-docker-compose-versions\.mjs --print-version\)/,
  );
  assert.doesNotMatch(workflow, /VERSION=\$\(node -p 'require\("\.\/package\.json"\)\.version'\)/);
  assert.doesNotMatch(workflow, /OMEGA_VERSION="\$VERSION"[^\n]*docker compose[^\n]*config --images/);
  assert.match(
    workflow,
    /env -u OMEGA_VERSION -u OMEGA_SANDBOX_IMAGE docker compose --profile cli --profile sandbox --profile computer-use config --images "\$service"/,
  );
  assert.match(
    workflow,
    /env -u OMEGA_VERSION -u OMEGA_SANDBOX_IMAGE docker compose --env-file \.env\.example --profile cli --profile sandbox --profile computer-use config --images "\$service"/,
  );
  assert.match(
    workflow,
    /docker compose -f docker-compose\.yml -f docker-compose\.build\.yml --env-file \.env\.example --profile cli --profile sandbox --profile computer-use config --images "\$service"/,
  );
});

test("Docker CI smoke-starts the multinode image and docs describe that coverage", () => {
  const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "docker-publish.yml"), "utf8");
  const docs = readFileSync(join(REPO_ROOT, "docs", "public-docs", "deploy", "docker.md"), "utf8");

  assert.match(
    workflow,
    /- name: Build and smoke-start the multinode image[\s\S]*?node examples\/multinode\/deploy\/prove-three-replicas\.mjs/,
  );
  assert.match(
    docs,
    /Docker CI builds and smoke-starts the six-image Compose stack and the multinode reference image\./,
  );
  assert.doesNotMatch(docs, /it does not build the multinode or compose images/);
});

test("rejects stale image tags, inline build blocks in base compose, and non-:dev build overrides", () => {
  const baseCompose = [
    "services:",
    "  omega-server:",
    "    build:",
    "      context: .",
    "    image: ghcr.io/future-agi/omega-server:${OMEGA_VERSION:-1.0.1}",
    "  omega-studio:",
    "    image: ghcr.io/future-agi/omega-studio:${OMEGA_VERSION:-1.0.1}",
    "  omega-cli:",
    "    image: ghcr.io/future-agi/omega-cli:${OMEGA_VERSION:-1.0.0}",
    "  omega-sandbox:",
    "    image: ${OMEGA_SANDBOX_IMAGE:-ghcr.io/future-agi/omega-sandbox:1.0.0}",
    "  omega-computer-use:",
    "    image: ghcr.io/future-agi/omega-computer:${OMEGA_VERSION:-1.0.1}",
  ].join("\n");

  const buildCompose = [
    "services:",
    "  omega-server:",
    "    build: .",
    "    image: ghcr.io/future-agi/omega-server:1.0.1",
    "  omega-studio:",
    "    build: .",
    "    image: omega-studio:dev",
    "  omega-cli:",
    "    build: .",
    "    image: omega-cli:dev",
    "  omega-sandbox:",
    "    build: .",
    "    image: omega-sandbox:dev",
    "  omega-computer-use:",
    "    build: .",
    "    image: omega-computer:dev",
  ].join("\n");

  const errors = checkDockerComposeVersions({
    version: "1.0.1",
    composeText: baseCompose,
    buildComposeText: buildCompose,
    envExampleText: "OMEGA_VERSION=latest\nOMEGA_SANDBOX_IMAGE=ghcr.io/future-agi/omega-sandbox:1.0.0\n",
    dockerfiles: {
      Dockerfile: "ARG OMEGA_VERSION=1.0.1\n",
      "docker/agent-server.Dockerfile": "ARG OMEGA_VERSION=1.0.0\n",
    },
  });

  assert.equal(errors.length, 8, errors.join("\n"));
  assert.match(errors[0], /omega-cli/);
  assert.match(errors[1], /omega-sandbox/);
  assert.match(errors[2], /must not declare build:/);
  assert.match(errors[3], /:dev/);
  assert.match(errors[4], /\.env\.example has "OMEGA_VERSION=latest"/);
  assert.match(errors[5], /\.env\.example has "OMEGA_SANDBOX_IMAGE=ghcr\.io\/future-agi\/omega-sandbox:1\.0\.0"/);
  assert.match(errors[6], /\.env\.example:2 pins omega-sandbox:1\.0\.0/);
  assert.match(errors[7], /agent-server\.Dockerfile/);
});

test("rejects a :dev build override tagged for the GHCR registry", () => {
  const buildCompose = [
    "services:",
    "  omega-server:",
    "    build: .",
    "    image: ghcr.io/future-agi/omega-server:dev",
    "  omega-studio:",
    "    build: .",
    "    image: GHCR.IO:443/future-agi/omega-studio:dev",
    "  omega-cli:",
    "    build: .",
    "    image: omega-cli:dev",
    "  omega-sandbox:",
    "    build: .",
    "    image: localhost:5000/omega-sandbox:dev",
    "  omega-computer-use:",
    "    build: .",
    "    image: omega-computer:dev",
  ].join("\n");

  const errors = checkDockerComposeVersions({
    version: "1.0.1",
    composeText: "",
    buildComposeText: buildCompose,
    envExampleText: "",
    dockerfiles: {},
  }).filter((e) => e.startsWith("docker-compose.build.yml"));

  assert.equal(errors.length, 2, errors.join("\n"));
  assert.match(errors[0], /"omega-server" must tag local builds as :dev/);
  assert.match(errors[1], /"omega-studio" must tag local builds as :dev/);
});

test("rejects a README that still pins or announces the previous release", () => {
  const readme = [
    "docker pull ghcr.io/future-agi/omega-server:1.0.0   # ghcr.io/future-agi/omega-*",
    "> **Live GA `v1.0.0` channels:** images on `ghcr.io/future-agi/omega-*`",
    "uses the prebuilt GA `v1.0.1` images",
    "image: ghcr.io/future-agi/omega-studio:${OMEGA_VERSION:-1.0.1}",
    "tau2-bench v1.0.0 is a benchmark version, not ours",
  ].join("\n");

  const errors = checkReadmeVersions("1.0.1", readme);
  assert.equal(errors.length, 2, errors.join("\n"));
  assert.match(errors[0], /README\.md:1 pins omega-server:1\.0\.0, expected omega-server:1\.0\.1/);
  assert.match(errors[1], /README\.md:2 says GA `v1\.0\.0`, expected `v1\.0\.1`/);

  assert.deepEqual(checkReadmeVersions("1.0.1", readme.replaceAll("1.0.0", "1.0.1")), []);
});

test("the README check is part of the repository version check", () => {
  const errors = checkDockerComposeVersions({
    version: "1.0.2",
    composeText: "",
    envExampleText: "",
    dockerfiles: {},
    readmeText: "docker pull ghcr.io/future-agi/omega-server:1.0.1\n",
  });
  assert.ok(
    errors.some((e) => /README\.md:1 pins omega-server:1\.0\.1/.test(e)),
    errors.join("\n"),
  );
});

test("rejects a README that overrides OMEGA_VERSION on a single docker compose command", () => {
  const readme = [
    "cp .env.example .env",
    "OMEGA_VERSION=latest docker compose up -d --wait",
    "OMEGA_VERSION=1.0.0 docker compose --profile cli run --rm omega-cli help"
  ].join("\n");

  const errors = checkReadmeVersions("1.0.1", readme);
  assert.equal(errors.length, 2, errors.join("\n"));
  assert.match(errors[0], /README\.md:2 overrides OMEGA_VERSION=latest/);
  assert.match(errors[1], /README\.md:3 overrides OMEGA_VERSION=1\.0\.0/);

  assert.deepEqual(
    checkReadmeVersions("1.0.1", "cp .env.example .env\ndocker compose up -d --wait\n"),
    []
  );
});

const HAS_DOCKER_COMPOSE =
  spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;

function readComposeConfigJson({ files = ["docker-compose.yml"], envFile, env = {} } = {}) {
  const args = ["compose"];
  for (const file of files) args.push("-f", file);
  if (envFile) args.push("--env-file", envFile);
  args.push("--profile", "cli", "--profile", "sandbox", "--profile", "computer-use", "config", "--format", "json");
  const cleanEnv = { ...process.env };
  delete cleanEnv.OMEGA_VERSION;
  delete cleanEnv.OMEGA_SANDBOX_IMAGE;
  Object.assign(cleanEnv, env);
  const out = execFileSync("docker", args, {
    cwd: REPO_ROOT,
    env: cleanEnv,
    encoding: "utf8",
  });
  return JSON.parse(out);
}

test(
  "docker compose config with default .env.example resolves all published profiles cleanly without stale 1.0.0 CLI image or inline build blocks",
  { skip: !HAS_DOCKER_COMPOSE },
  () => {
    for (const envOverrides of [{}, { OMEGA_VERSION: "" }]) {
      const cfg = readComposeConfigJson({ envFile: ".env.example", env: envOverrides });
      const expectedPublished = {
        "omega-server": `ghcr.io/future-agi/omega-server:${REPO_VERSION}`,
        "omega-studio": `ghcr.io/future-agi/omega-studio:${REPO_VERSION}`,
        "omega-cli": `ghcr.io/future-agi/omega-cli:${REPO_VERSION}`,
        "omega-sandbox": `ghcr.io/future-agi/omega-sandbox:${REPO_VERSION}`,
        "omega-computer-use": `ghcr.io/future-agi/omega-computer:${REPO_VERSION}`,
      };
      for (const [service, expectedImage] of Object.entries(expectedPublished)) {
        const svc = cfg.services[service];
        assert.ok(svc, `missing service ${service}`);
        assert.equal(svc.image, expectedImage, `${service} image mismatch`);
        assert.notEqual(svc.image, `ghcr.io/future-agi/${service}:1.0.0`);
        assert.equal(
          svc.build,
          undefined,
          `base docker-compose.yml service ${service} must not declare build: so docker compose up --build cannot clobber published tags`,
        );
      }
      assert.equal(cfg.services["omega-browser-takeover"].image, "omega-browser-takeover:dev");
    }
  },
);

test(
  "docker compose config with .env.example aligns all five published profiles (including cli and sandbox) when OMEGA_VERSION is overridden in shell or appended to .env",
  { skip: !HAS_DOCKER_COMPOSE },
  (t) => {
    const shellCfg = readComposeConfigJson({
      envFile: ".env.example",
      env: { OMEGA_VERSION: "latest" },
    });
    assert.equal(shellCfg.services["omega-server"].image, "ghcr.io/future-agi/omega-server:latest");
    assert.equal(shellCfg.services["omega-studio"].image, "ghcr.io/future-agi/omega-studio:latest");
    assert.equal(shellCfg.services["omega-cli"].image, "ghcr.io/future-agi/omega-cli:latest");
    assert.equal(shellCfg.services["omega-sandbox"].image, "ghcr.io/future-agi/omega-sandbox:latest");
    assert.equal(shellCfg.services["omega-computer-use"].image, "ghcr.io/future-agi/omega-computer:latest");

    const dir = mkdtempSync(join(tmpdir(), "omega-compose-env-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const customEnv = join(dir, ".env");
    writeFileSync(
      customEnv,
      `${readFileSync(join(REPO_ROOT, ".env.example"), "utf8")}\nOMEGA_VERSION=9.9.9\n`,
    );
    const appendedCfg = readComposeConfigJson({ envFile: customEnv });
    assert.equal(appendedCfg.services["omega-server"].image, "ghcr.io/future-agi/omega-server:9.9.9");
    assert.equal(appendedCfg.services["omega-studio"].image, "ghcr.io/future-agi/omega-studio:9.9.9");
    assert.equal(appendedCfg.services["omega-cli"].image, "ghcr.io/future-agi/omega-cli:9.9.9");
    assert.equal(appendedCfg.services["omega-sandbox"].image, "ghcr.io/future-agi/omega-sandbox:9.9.9");
    assert.equal(appendedCfg.services["omega-computer-use"].image, "ghcr.io/future-agi/omega-computer:9.9.9");

    const sandboxOverrideCfg = readComposeConfigJson({
      envFile: ".env.example",
      env: { OMEGA_VERSION: "latest", OMEGA_SANDBOX_IMAGE: "omega-agent-sandbox:latest" },
    });
    assert.equal(sandboxOverrideCfg.services["omega-sandbox"].image, "omega-agent-sandbox:latest");
    assert.equal(sandboxOverrideCfg.services["omega-cli"].image, "ghcr.io/future-agi/omega-cli:latest");
  },
);

test(
  "docker compose config with docker-compose.build.yml isolates all local builds on :dev tags regardless of OMEGA_VERSION",
  { skip: !HAS_DOCKER_COMPOSE },
  () => {
    const expectedLocalImages = {
      "omega-server": "omega-server:dev",
      "omega-studio": "omega-studio:dev",
      "omega-cli": "omega-cli:dev",
      "omega-sandbox": "omega-sandbox:dev",
      "omega-computer-use": "omega-computer:dev",
      "omega-browser-takeover": "omega-browser-takeover:dev",
    };
    for (const envOverrides of [{}, { OMEGA_VERSION: "" }, { OMEGA_VERSION: "latest" }]) {
      const cfg = readComposeConfigJson({
        files: ["docker-compose.yml", "docker-compose.build.yml"],
        envFile: ".env.example",
        env: envOverrides,
      });
      for (const [service, expectedImage] of Object.entries(expectedLocalImages)) {
        const svc = cfg.services[service];
        assert.ok(svc?.build, `docker-compose.build.yml service ${service} must declare build`);
        assert.equal(svc.image, expectedImage, `${service} local build tag mismatch`);
        assert.ok(!svc.image.startsWith("ghcr.io/"), `${service} local build must never use ghcr.io`);
      }
    }
  },
);

test("rejects duplicate or active OMEGA_VERSION and OMEGA_SANDBOX_IMAGE assignments in .env.example", () => {
  const validCompose = [
    "services:",
    "  omega-server:",
    "    image: ghcr.io/future-agi/omega-server:${OMEGA_VERSION:-1.5.0}",
    "  omega-studio:",
    "    image: ghcr.io/future-agi/omega-studio:${OMEGA_VERSION:-1.5.0}",
    "  omega-cli:",
    "    image: ghcr.io/future-agi/omega-cli:${OMEGA_VERSION:-1.5.0}",
    "  omega-sandbox:",
    "    image: ${OMEGA_SANDBOX_IMAGE:-ghcr.io/future-agi/omega-sandbox:${OMEGA_VERSION:-1.5.0}}",
    "  omega-computer-use:",
    "    image: ghcr.io/future-agi/omega-computer:${OMEGA_VERSION:-1.5.0}",
  ].join("\n");
  const validDockerfiles = { Dockerfile: "ARG OMEGA_VERSION=1.5.0\n" };
  const run = (envExampleText) =>
    checkDockerComposeVersions({
      version: "1.5.0",
      composeText: validCompose,
      envExampleText,
      dockerfiles: validDockerfiles,
    });

  // Valid .env.example passes cleanly.
  assert.deepEqual(run("# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\n"), []);

  // Later active drifted OMEGA_VERSION after commented template line fails.
  const laterDriftedVersion = run(
    "# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\nOMEGA_VERSION=0.9.0\n",
  );
  assert.ok(
    laterDriftedVersion.some((e) => /defines OMEGA_VERSION 2 times \(lines 1, 3\)/.test(e)),
    laterDriftedVersion.join("\n"),
  );
  assert.ok(
    laterDriftedVersion.some((e) => /\.env\.example:3 sets active "OMEGA_VERSION=0\.9\.0"/.test(e)),
    laterDriftedVersion.join("\n"),
  );

  // Later active matching OMEGA_VERSION after commented template line also fails.
  const laterMatchingVersion = run(
    "# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\nOMEGA_VERSION=1.5.0\n",
  );
  assert.ok(
    laterMatchingVersion.some((e) => /\.env\.example:3 sets active "OMEGA_VERSION=1\.5\.0"/.test(e)),
    laterMatchingVersion.join("\n"),
  );

  // Standalone active matching OMEGA_VERSION fails (must stay commented).
  const standaloneActiveVersion = run("OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\n");
  assert.equal(standaloneActiveVersion.length, 1, standaloneActiveVersion.join("\n"));
  assert.match(
    standaloneActiveVersion[0],
    /\.env\.example has "OMEGA_VERSION=1\.5\.0", expected "# OMEGA_VERSION=1\.5\.0"/,
  );

  // Later export and colon dotenv forms of OMEGA_VERSION fail too.
  for (const line of [
    "export OMEGA_VERSION=9.9.9",
    "OMEGA_VERSION: 9.9.9",
    "OMEGA_VERSION = 9.9.9",
  ]) {
    const errs = run(`# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\n${line}\n`);
    assert.ok(
      errs.some((e) => /sets active/.test(e)),
      `expected active rejection for "${line}", got: ${errs.join("; ")}`,
    );
  }

  // Duplicate commented OMEGA_VERSION lines fail.
  const duplicateCommentedVersion = run(
    "# OMEGA_VERSION=1.5.0\n# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\n",
  );
  assert.ok(
    duplicateCommentedVersion.some((e) => /defines OMEGA_VERSION 2 times \(lines 1, 2\)/.test(e)),
    duplicateCommentedVersion.join("\n"),
  );

  // Later active sandbox override after empty OMEGA_SANDBOX_IMAGE= fails.
  for (const override of [
    "OMEGA_SANDBOX_IMAGE=omega-sandbox:dev",
    "export OMEGA_SANDBOX_IMAGE=omega-agent-sandbox:latest",
    "OMEGA_SANDBOX_IMAGE: omega-sandbox:dev",
  ]) {
    const errs = run(`# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\n${override}\n`);
    assert.ok(
      errs.some((e) => /defines OMEGA_SANDBOX_IMAGE 2 times \(lines 2, 3\)/.test(e)),
      `expected duplicate sandbox rejection for "${override}", got: ${errs.join("; ")}`,
    );
    assert.ok(
      errs.some((e) => /\.env\.example:3 has/.test(e)),
      `expected line-3 sandbox rejection for "${override}", got: ${errs.join("; ")}`,
    );
  }

  // Duplicate commented or duplicate empty OMEGA_SANDBOX_IMAGE lines fail.
  const duplicateCommentedSandbox = run(
    "# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\n# OMEGA_SANDBOX_IMAGE=omega-sandbox:dev\n",
  );
  assert.ok(
    duplicateCommentedSandbox.some((e) =>
      /defines OMEGA_SANDBOX_IMAGE 2 times \(lines 2, 3\)/.test(e),
    ),
    duplicateCommentedSandbox.join("\n"),
  );
  const duplicateEmptySandbox = run(
    "# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\nOMEGA_SANDBOX_IMAGE=\n",
  );
  assert.ok(
    duplicateEmptySandbox.some((e) => /defines OMEGA_SANDBOX_IMAGE 2 times \(lines 2, 3\)/.test(e)),
    duplicateEmptySandbox.join("\n"),
  );
});

test("rejects duplicate compose services or images, inline comment spoofing, and drifted later Dockerfile ARG OMEGA_VERSION", () => {
  const validEnv = "# OMEGA_VERSION=1.5.0\nOMEGA_SANDBOX_IMAGE=\n";
  const baseLines = [
    "services:",
    "  omega-server:",
    "    image: ghcr.io/future-agi/omega-server:${OMEGA_VERSION:-1.5.0}",
    "  omega-studio:",
    "    image: ghcr.io/future-agi/omega-studio:${OMEGA_VERSION:-1.5.0}",
    "  omega-cli:",
    "    image: ghcr.io/future-agi/omega-cli:${OMEGA_VERSION:-1.5.0}",
    "  omega-sandbox:",
    "    image: ${OMEGA_SANDBOX_IMAGE:-ghcr.io/future-agi/omega-sandbox:${OMEGA_VERSION:-1.5.0}}",
    "  omega-computer-use:",
    "    image: ghcr.io/future-agi/omega-computer:${OMEGA_VERSION:-1.5.0}",
  ];

  // Duplicate service declaration and duplicate image: override in docker-compose.yml fail.
  const dupComposeErrors = checkDockerComposeVersions({
    version: "1.5.0",
    composeText: [
      ...baseLines,
      "    image: omega-computer:0.9.0",
      "  omega-cli:",
      "    image: ghcr.io/future-agi/omega-cli:${OMEGA_VERSION:-1.5.0}",
    ].join("\n"),
    envExampleText: validEnv,
    dockerfiles: { Dockerfile: "ARG OMEGA_VERSION=1.5.0\n" },
  });
  assert.ok(
    dupComposeErrors.some((e) => /docker-compose\.yml declares service "omega-cli" 2 times/.test(e)),
    dupComposeErrors.join("\n"),
  );
  assert.ok(
    dupComposeErrors.some((e) => /service "omega-computer-use" declares image: 2 times/.test(e)),
    dupComposeErrors.join("\n"),
  );
  assert.ok(
    dupComposeErrors.some((e) => /image "omega-computer:0\.9\.0" must use ghcr\.io/.test(e)),
    dupComposeErrors.join("\n"),
  );

  // Inline comment containing ${OMEGA_VERSION:-1.5.0} cannot spoof a pinned image tag.
  const spoofedCompose = baseLines
    .join("\n")
    .replace(
      "image: ghcr.io/future-agi/omega-server:${OMEGA_VERSION:-1.5.0}",
      "image: ghcr.io/future-agi/omega-server:1.0.0 # ${OMEGA_VERSION:-1.5.0}",
    );
  const spoofErrors = checkDockerComposeVersions({
    version: "1.5.0",
    composeText: spoofedCompose,
    envExampleText: validEnv,
    dockerfiles: { Dockerfile: "ARG OMEGA_VERSION=1.5.0\n" },
  });
  assert.equal(spoofErrors.length, 1, spoofErrors.join("\n"));
  assert.match(spoofErrors[0], /omega-server:1\.0\.0.*must default to/);

  // Duplicate image in docker-compose.build.yml (earlier GHCR tag masked by later :dev) fails.
  const dupBuildErrors = checkDockerComposeVersions({
    version: "1.5.0",
    composeText: baseLines.join("\n"),
    buildComposeText: [
      "services:",
      "  omega-server:",
      "    build: .",
      "    image: ghcr.io/future-agi/omega-server:1.5.0",
      "    image: omega-server:dev",
      "  omega-studio:",
      "    build: .",
      "    image: omega-studio:dev",
      "  omega-cli:",
      "    build: .",
      "    image: omega-cli:dev",
      "  omega-sandbox:",
      "    build: .",
      "    image: omega-sandbox:dev",
      "  omega-computer-use:",
      "    build: .",
      "    image: omega-computer:dev",
    ].join("\n"),
    envExampleText: validEnv,
    dockerfiles: { Dockerfile: "ARG OMEGA_VERSION=1.5.0\n" },
  });
  assert.ok(
    dupBuildErrors.some((e) =>
      /docker-compose\.build\.yml service "omega-server" declares image: 2 times/.test(e),
    ),
    dupBuildErrors.join("\n"),
  );
  assert.ok(
    dupBuildErrors.some((e) =>
      /must tag local builds as :dev \(got "ghcr\.io\/future-agi\/omega-server:1\.5\.0"\)/.test(e),
    ),
    dupBuildErrors.join("\n"),
  );

  // Later drifted ARG OMEGA_VERSION in a multi-stage Dockerfile fails.
  const driftedDockerfileErrors = checkDockerComposeVersions({
    version: "1.5.0",
    composeText: baseLines.join("\n"),
    envExampleText: validEnv,
    dockerfiles: {
      Dockerfile: "ARG OMEGA_VERSION=1.5.0\nFROM node:22\nARG OMEGA_VERSION=0.9.0\n",
    },
  });
  assert.equal(driftedDockerfileErrors.length, 1, driftedDockerfileErrors.join("\n"));
  assert.match(
    driftedDockerfileErrors[0],
    /Dockerfile declares ARG OMEGA_VERSION=0\.9\.0, expected 1\.5\.0/,
  );
});
