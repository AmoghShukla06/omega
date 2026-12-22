#!/usr/bin/env node
/**
 * Verifies that every published GHCR image tag in docker-compose.yml,
 * .env.example, and the release Dockerfiles stays aligned with the expected
 * release version (strictly the git tag / --expected-version on tag builds,
 * otherwise root package.json), that published GHCR services in
 * docker-compose.yml parameterize OMEGA_VERSION without inline build: blocks,
 * and that docker-compose.build.yml overrides them with :dev tags rather than
 * release tags.
 * README.md is checked too: its pinned `ghcr.io/future-agi/omega-*:<version>`
 * pulls and its "GA `v<version>`" lines must name the expected version, so a
 * release bump cannot be tagged with a README that still names an old one.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const ENV_TEMPLATE_FILE = ".env.example";
const BUILD_COMPOSE_FILE = "docker-compose.build.yml";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const PUBLISHED_COMPOSE_SERVICES = [
  "omega-server",
  "omega-studio",
  "omega-cli",
  "omega-sandbox",
  "omega-computer-use",
];

const README_FILE = "README.md";

const RELEASE_DOCKERFILES = [
  "Dockerfile",
  "docker/agent-server.Dockerfile",
  "docker/studio.Dockerfile",
  "docker/computer-use/Dockerfile",
  "docker/sandbox.Dockerfile",
];

function stripTagPrefix(raw) {
  return String(raw)
    .trim()
    .replace(/^refs\/tags\//u, "")
    .replace(/^v/u, "");
}

function detectDetachedGitTag(root) {
  try {
    execFileSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: root, stdio: "ignore" });
    return null;
  } catch {
    // Detached HEAD: check for exact semver v* tag pointing at HEAD.
  }
  try {
    const out = execFileSync(
      "git",
      ["tag", "--points-at", "HEAD", "--list", "v*", "--sort=-v:refname"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    for (const line of out.split(/\r?\n/u)) {
      const candidate = line.trim();
      if (!candidate) continue;
      const version = stripTagPrefix(candidate);
      if (SEMVER_RE.test(version)) return version;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Resolves the single expected release version.
 * On tag builds (explicit --expected-version/--version/--tag,
 * GITHUB_REF=refs/tags/v*, GITHUB_REF_TYPE=tag, or detached git checkout of a
 * v* tag), resolves strictly to that tag/CLI version with no package.json
 * fallback. Otherwise resolves to root package.json version.
 * @param {{
 *   root?: string,
 *   env?: NodeJS.ProcessEnv,
 *   tag?: string,
 *   version?: string,
 *   expectedVersion?: string
 * }} [options]
 * @returns {{ version: string, source: "cli" | "tag" | "package.json" }}
 */
export function resolveDockerComposeVersion({
  root = ROOT,
  env = process.env,
  tag,
  version,
  expectedVersion,
} = {}) {
  const explicitVersion = expectedVersion ?? version;
  if (explicitVersion !== undefined) {
    const normalized = stripTagPrefix(explicitVersion);
    if (!SEMVER_RE.test(normalized)) {
      throw new Error(`Invalid version "${explicitVersion}"`);
    }
    return { version: normalized, source: "cli" };
  }

  if (tag !== undefined) {
    const normalized = stripTagPrefix(tag);
    if (!SEMVER_RE.test(normalized)) {
      throw new Error(`Invalid tag "${tag}"`);
    }
    return { version: normalized, source: "tag" };
  }

  const githubRef = String(env.GITHUB_REF ?? "").trim();
  if (githubRef.startsWith("refs/tags/")) {
    const refTag = githubRef.slice("refs/tags/".length);
    if (refTag.startsWith("v")) {
      const normalized = stripTagPrefix(refTag);
      if (!SEMVER_RE.test(normalized)) {
        throw new Error(`Invalid tag "${refTag}"`);
      }
      return {
        version: normalized,
        source: "tag",
      };
    }
  } else if (!githubRef && env.GITHUB_REF_TYPE === "tag" && env.GITHUB_REF_NAME) {
    const refName = String(env.GITHUB_REF_NAME).trim();
    if (refName.startsWith("v")) {
      const normalized = stripTagPrefix(refName);
      if (!SEMVER_RE.test(normalized)) {
        throw new Error(`Invalid tag "${refName}"`);
      }
      return {
        version: normalized,
        source: "tag",
      };
    }
  } else if (!githubRef) {
    const gitTagVersion = detectDetachedGitTag(root);
    if (gitTagVersion) {
      return {
        version: gitTagVersion,
        source: "tag",
      };
    }
  }

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const pkgVersion = String(pkg.version ?? "");
  return {
    version: pkgVersion,
    source: "package.json",
  };
}

function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.length >= 2)
  ) {
    const quote = trimmed[0];
    const endIdx = trimmed.indexOf(quote, 1);
    if (endIdx !== -1) {
      return trimmed.slice(1, endIdx);
    }
  }
  return trimmed.replace(/\s+#.*$/u, "").trim();
}

function parseComposeServices(composeText) {
  const services = new Map();
  let inServices = false;
  let current = null;
  const lines = composeText.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (/^\s*(?:#.*)?$/u.test(rawLine)) continue;
    if (!rawLine.startsWith(" ")) {
      inServices = /^services:\s*(?:#.*)?$/u.test(rawLine);
      current = null;
      continue;
    }
    if (!inServices) continue;
    const svcMatch = rawLine.match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/u);
    if (svcMatch) {
      const name = svcMatch[1];
      const existing = services.get(name);
      if (existing) {
        existing.lines.push(i + 1);
        current = existing;
      } else {
        current = { name, lines: [i + 1], hasBuild: false, images: [] };
        services.set(name, current);
      }
      continue;
    }
    if (!current) continue;
    if (/^    build:/u.test(rawLine)) {
      current.hasBuild = true;
    } else {
      const imgMatch = rawLine.match(/^    image:\s*(.+?)\s*$/u);
      if (imgMatch) {
        current.images.push({ line: i + 1, value: parseYamlScalar(imgMatch[1]) });
      }
    }
  }
  return services;
}

/**
 * Registry host of a Docker image reference, lower-cased and without a port, or
 * "" when the reference names no registry (Docker Hub default). As in Docker's
 * reference grammar, the first path component is a registry only when it
 * contains "." or ":" or is "localhost".
 * @param {string} image
 * @returns {string}
 */
function imageRegistryHost(image) {
  const slash = image.indexOf("/");
  if (slash === -1) return "";
  const first = image.slice(0, slash);
  if (first !== "localhost" && !/[.:]/u.test(first)) return "";
  return first.replace(/:\d+$/u, "").toLowerCase();
}

function sourceDisplayLabel(source, version) {
  if (source === "tag") return `tag ${version}`;
  if (source === "cli") return `expected version ${version}`;
  return `package.json ${version}`;
}

/**
 * @param {{
 *   version: string,
 *   source?: "cli" | "tag" | "package.json",
 *   composeText: string,
 *   envExampleText: string,
 *   dockerfiles: Record<string, string>,
 *   readmeText?: string,
 *   buildComposeText?: string
 * }} input
 * @returns {string[]}
 */
export function checkDockerComposeVersions({
  version,
  source = "package.json",
  composeText,
  envExampleText,
  dockerfiles,
  readmeText,
  buildComposeText,
}) {
  const errors = [];
  if (!SEMVER_RE.test(version)) {
    errors.push(`Invalid expected version: ${version}`);
    return errors;
  }

  const expectedSourceLabel = sourceDisplayLabel(source, version);

  const ghcrImages = [];
  const composeLines = composeText.split(/\r?\n/u);
  for (let i = 0; i < composeLines.length; i += 1) {
    const match = composeLines[i].match(/^\s*image:\s*(.+?)\s*$/u);
    if (!match) continue;
    const raw = parseYamlScalar(match[1]);
    if (!raw.includes("ghcr.io/future-agi/omega-")) continue;
    ghcrImages.push({ line: i + 1, value: raw });

    if (!raw.includes(`\${OMEGA_VERSION:-${version}}`)) {
      errors.push(
        `docker-compose.yml:${i + 1} image "${raw}" must default to \${OMEGA_VERSION:-${version}} (matching ${expectedSourceLabel})`,
      );
    }
  }

  if (ghcrImages.length < 5) {
    errors.push(
      `Expected at least 5 ghcr.io/future-agi/omega-* image entries in docker-compose.yml, found ${ghcrImages.length}`,
    );
  }

  const baseServices = parseComposeServices(composeText);
  for (const serviceName of PUBLISHED_COMPOSE_SERVICES) {
    const svc = baseServices.get(serviceName);
    if (!svc) continue;
    if (svc.lines.length > 1) {
      errors.push(
        `docker-compose.yml declares service "${serviceName}" ${svc.lines.length} times (lines ${svc.lines.join(", ")})`,
      );
    }
    if (svc.images.length > 1) {
      errors.push(
        `docker-compose.yml service "${serviceName}" declares image: ${svc.images.length} times (lines ${svc.images.map((img) => img.line).join(", ")})`,
      );
    }
    for (const img of svc.images) {
      if (!img.value.includes("ghcr.io/future-agi/omega-")) {
        errors.push(
          `docker-compose.yml:${img.line} service "${serviceName}" image "${img.value}" must use ghcr.io/future-agi/omega-* with \${OMEGA_VERSION:-${version}} (matching ${expectedSourceLabel})`,
        );
      }
    }
    if (svc.hasBuild) {
      errors.push(
        `docker-compose.yml service "${serviceName}" must not declare build: (move local builds to docker-compose.build.yml with :dev tags so \`docker compose up --build\` does not overwrite GHCR release tags)`,
      );
    }
  }

  if (buildComposeText !== undefined) {
    const buildServices = parseComposeServices(buildComposeText);
    for (const serviceName of PUBLISHED_COMPOSE_SERVICES) {
      const svc = buildServices.get(serviceName);
      if (svc && svc.lines.length > 1) {
        errors.push(
          `docker-compose.build.yml declares service "${serviceName}" ${svc.lines.length} times (lines ${svc.lines.join(", ")})`,
        );
      }
      if (svc && svc.images.length > 1) {
        errors.push(
          `docker-compose.build.yml service "${serviceName}" declares image: ${svc.images.length} times (lines ${svc.images.map((img) => img.line).join(", ")})`,
        );
      }
      if (!svc || !svc.hasBuild) {
        errors.push(
          `docker-compose.build.yml service "${serviceName}" must declare a build: section`,
        );
      }
      if (!svc || svc.images.length === 0) {
        errors.push(
          `docker-compose.build.yml service "${serviceName}" must tag local builds as :dev (got "missing")`,
        );
      } else {
        for (const img of svc.images) {
          if (!img.value.endsWith(":dev") || imageRegistryHost(img.value) === "ghcr.io") {
            errors.push(
              `docker-compose.build.yml service "${serviceName}" must tag local builds as :dev (got "${img.value}")`,
            );
          }
        }
      }
    }
  }

  const envLines = envExampleText.split(/\r?\n/u);
  const expectedEnvVersion = `# OMEGA_VERSION=${version}`;
  const envVersionMatches = [];
  const envSandboxMatches = [];
  for (let i = 0; i < envLines.length; i += 1) {
    const line = envLines[i];
    if (/^\s*(?:#+[ \t]*)?(?:export[ \t]+)?OMEGA_VERSION[ \t]*[=:]/u.test(line)) {
      envVersionMatches.push({
        line: i + 1,
        text: line.trim(),
        active: !/^\s*#/u.test(line),
      });
    }
    if (/^\s*(?:#+[ \t]*)?(?:export[ \t]+)?OMEGA_SANDBOX_IMAGE[ \t]*[=:]/u.test(line)) {
      envSandboxMatches.push({
        line: i + 1,
        text: line.trim(),
        active: !/^\s*#/u.test(line),
      });
    }
  }

  if (envVersionMatches.length === 0) {
    errors.push(`.env.example is missing ${expectedEnvVersion}`);
  } else if (envVersionMatches.length === 1) {
    if (envVersionMatches[0].text !== expectedEnvVersion) {
      errors.push(
        `.env.example has "${envVersionMatches[0].text}", expected "${expectedEnvVersion}"`,
      );
    }
  } else {
    errors.push(
      `.env.example defines OMEGA_VERSION ${envVersionMatches.length} times (lines ${envVersionMatches.map((m) => m.line).join(", ")}); expected a single commented "${expectedEnvVersion}"`,
    );
    for (const match of envVersionMatches) {
      if (match.active) {
        errors.push(
          `.env.example:${match.line} sets active "${match.text}", expected only commented "${expectedEnvVersion}"`,
        );
      } else if (match.text !== expectedEnvVersion) {
        errors.push(
          `.env.example:${match.line} has "${match.text}", expected "${expectedEnvVersion}"`,
        );
      }
    }
  }

  if (envSandboxMatches.length === 0) {
    errors.push(
      `.env.example is missing OMEGA_SANDBOX_IMAGE= (leave empty so omega-sandbox follows \${OMEGA_VERSION:-${version}})`,
    );
  } else if (envSandboxMatches.length === 1) {
    if (envSandboxMatches[0].text !== "OMEGA_SANDBOX_IMAGE=") {
      errors.push(
        `.env.example has "${envSandboxMatches[0].text}", expected "OMEGA_SANDBOX_IMAGE=" (leave empty so overriding OMEGA_VERSION aligns omega-sandbox with every other profile)`,
      );
    }
  } else {
    errors.push(
      `.env.example defines OMEGA_SANDBOX_IMAGE ${envSandboxMatches.length} times (lines ${envSandboxMatches.map((m) => m.line).join(", ")}); expected a single empty "OMEGA_SANDBOX_IMAGE="`,
    );
    for (const match of envSandboxMatches) {
      if (match.text !== "OMEGA_SANDBOX_IMAGE=") {
        errors.push(
          `.env.example:${match.line} has "${match.text}", expected only empty "OMEGA_SANDBOX_IMAGE="`,
        );
      }
    }
  }

  for (let i = 0; i < envLines.length; i += 1) {
    for (const match of envLines[i].matchAll(/\$\{OMEGA_VERSION:-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\}/gu)) {
      if (match[1] !== version) {
        errors.push(
          `.env.example:${i + 1} references ${match[0]}, expected \${OMEGA_VERSION:-${version}} (matching ${expectedSourceLabel})`,
        );
      }
    }
    for (const match of envLines[i].matchAll(
      /ghcr\.io\/future-agi\/(omega-[a-z0-9-]+):(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gu,
    )) {
      if (match[2] !== version) {
        errors.push(
          `.env.example:${i + 1} pins ${match[1]}:${match[2]}, expected ${match[1]}:${version} (matching ${expectedSourceLabel})`,
        );
      }
    }
  }

  for (const [relPath, content] of Object.entries(dockerfiles)) {
    const matches = [...content.matchAll(/^\s*ARG\s+OMEGA_VERSION=(.+)$/gmu)];
    if (matches.length === 0) {
      errors.push(`${relPath} is missing ARG OMEGA_VERSION=${version}`);
    } else {
      for (const match of matches) {
        if (match[1].trim() !== version) {
          errors.push(
            `${relPath} declares ARG OMEGA_VERSION=${match[1].trim()}, expected ${version}`,
          );
        }
      }
    }
  }

  if (readmeText !== undefined) {
    errors.push(...checkReadmeVersions(version, readmeText, { source }));
  }

  return errors;
}

/**
 * Every pinned GHCR image tag and every "GA `v<version>`" claim in the README
 * must strictly match the expected release version.
 * @param {string} version
 * @param {string} readmeText
 * @param {{ source?: "cli" | "tag" | "package.json" }} [options]
 * @returns {string[]}
 */
export function checkReadmeVersions(version, readmeText, { source = "package.json" } = {}) {
  const expectedLabel = source === "tag" ? "tag" : source === "cli" ? "expected version" : "package.json";
  const errors = [];
  const lines = readmeText.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    for (const match of lines[i].matchAll(
      /ghcr\.io\/future-agi\/(omega-[a-z0-9-]+):(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gu,
    )) {
      if (match[2] !== version) {
        errors.push(
          `${README_FILE}:${i + 1} pins ${match[1]}:${match[2]}, expected ${match[1]}:${version} (${expectedLabel})`,
        );
      }
    }
    for (const match of lines[i].matchAll(/\bGA `v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)`/gu)) {
      if (match[1] !== version) {
        errors.push(
          `${README_FILE}:${i + 1} says GA \`v${match[1]}\`, expected \`v${version}\` (${expectedLabel})`,
        );
      }
    }
    for (const match of lines[i].matchAll(/\bOMEGA_VERSION=([^\s"'`]+)\s+docker\s+compose\b/gu)) {
      if (match[1] !== version) {
        errors.push(
          `${README_FILE}:${i + 1} overrides OMEGA_VERSION=${match[1]} on a single docker compose command; drop the override or match ${version} (package.json) so all compose profiles resolve one version`
        );
      }
    }
  }
  return errors;
}

export function checkRepoDockerComposeVersions(root = ROOT, options = {}) {
  const { version, source } = resolveDockerComposeVersion({ root, ...options });
  const composeText = readFileSync(join(root, "docker-compose.yml"), "utf8");
  const buildPath = join(root, BUILD_COMPOSE_FILE);
  const buildComposeText = existsSync(buildPath) ? readFileSync(buildPath, "utf8") : "";
  const envExampleText = readFileSync(join(root, ENV_TEMPLATE_FILE), "utf8");
  const dockerfiles = Object.fromEntries(
    RELEASE_DOCKERFILES.map((rel) => [rel, readFileSync(join(root, rel), "utf8")]),
  );
  const readmeText = readFileSync(join(root, README_FILE), "utf8");
  return checkDockerComposeVersions({
    version,
    source,
    composeText,
    envExampleText,
    dockerfiles,
    readmeText,
    buildComposeText,
  });
}

function parseCliArgs(argv) {
  const parsed = { printVersion: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--print-version") {
      parsed.printVersion = true;
    } else if (arg === "--tag" || arg === "--version" || arg === "--expected-version") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      i += 1;
      if (arg === "--tag") parsed.tag = value;
      else if (arg === "--expected-version") parsed.expectedVersion = value;
      else parsed.version = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return parsed;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let cli;
  try {
    cli = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  let resolved;
  try {
    resolved = resolveDockerComposeVersion({
      root: ROOT,
      tag: cli.tag,
      version: cli.version,
      expectedVersion: cli.expectedVersion,
    });
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (cli.printVersion) {
    process.stdout.write(`${resolved.version}\n`);
    process.exit(0);
  }

  const errors = checkRepoDockerComposeVersions(ROOT, {
    tag: cli.tag,
    version: cli.version,
    expectedVersion: cli.expectedVersion,
  });
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`ERROR: ${err}`);
    }
    process.exit(1);
  }
  const summary =
    resolved.source === "package.json"
      ? `package.json (${resolved.version})`
      : resolved.source === "tag"
        ? `tag ${resolved.version}`
        : `expected version ${resolved.version}`;
  console.log(`docker-compose, Dockerfile and README image versions match ${summary}`);
}
