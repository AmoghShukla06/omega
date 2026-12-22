// End to end, through the real built CLI (node dist/index.js): the Docker ownership proof (localDeploymentOwnedHere) covers only the LIVE
// revision, and its inputs (the project's real path, the deployment's labels) are predictable from the repository. So a cloned repository
// can carry a record whose non-live revision names a secret of the user's shell ("PLANTED_CLOUD_KEY"), the victim's genuine deploy keeps
// that entry, and the live revision then makes the Docker proof hold. A rollback, env change or scale must still not read such a name
// from the environment, print it (as `--secret NAME`, in an `export NAME=...` line, in refusal prose) or hand it to Docker: a revision's
// recorded names are acted on only when its `secretsMac` (an HMAC under a per-user key kept outside every project) verifies.
//
// Evidence class: a REAL CLI process against a FAKE docker, faked at the process boundary only (OMEGA_DOCKER_BIN points at a node
// script that logs each invocation and answers from a script). No real Docker, no network. The fake host holds the live revision's
// container and image with this project's owner label, and answers `image inspect` for a rollback target with every label a genuine
// image carries (bundle, revision, name, prefix, owner): the owner hash is predictable, so only the MAC can tell a planted entry apart.
//
// "Genuine" entries are signed the way a genuine deploy signs them: through @omega/agent-server's withSecretsMac, with the key the child
// CLI gets as OMEGA_LOCAL_DEPLOY_KEY (or, in the key-file cases, as <OMEGA_HOME>/local-deploy.key). A build without withSecretsMac writes
// unsigned entries, and so does this helper against it (that is exactly what such a build's genuine deploy writes).
//
// What the fake docker's log can and cannot show about environments: the CLI spawns docker with its own environment, so a variable the
// test exports to the child is inherited by every docker process. The log cannot tell inherited from added; the refusal cases instead
// assert that docker was only ever asked read-only questions (nothing that could carry a value into a container) and that no other
// variable carries the sentinel. Sentinels are obvious test values, asserted never to reach any output or any file.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SENTINEL = "sentinel-ld6-0001", GENUINE_SENTINEL = "sentinel-ld6-genuine-0002";
const NAME = "macproof", PREFIX = "omega-deploy", PLANTED = "PLANTED_CLOUD_KEY", GENUINE = "GENUINE_A";
const image = (n: number) => `${PREFIX}-${NAME}:r${n}`, container = (n: number) => `${PREFIX}-${NAME}-r${n}`;
const BUNDLE = "a".repeat(64);
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision", bundle: "org.omega.deploy.bundle-sha256" } as const;

interface Invocation { readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly envFiles: Readonly<Record<string, string | null>> }
interface Entry {
  readonly revision: number; readonly image: string; readonly container: string; readonly createdAt: string; readonly status: "live" | "replaced";
  readonly bundleSha256: string; readonly contentSha256: string; readonly environment: { readonly env: Record<string, string>; readonly secrets: readonly string[] };
  readonly secretsMac?: string;
}

const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-ld6-${label}-`))); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A fresh 32-byte key, as OMEGA_LOCAL_DEPLOY_KEY and the key file take it (base64). Never printed. */
const newKey = (): string => randomBytes(32).toString("base64");

/** One revision entry as a deploy records it: names only, never a value. */
function entry(n: number, status: Entry["status"], secrets: readonly string[], imageRef = image(n)): Entry {
  return { revision: n, image: imageRef, container: container(n), createdAt: `2026-01-0${n}T00:00:00.000Z`, status, bundleSha256: BUNDLE,
    contentSha256: "b".repeat(64), environment: { env: { A: "0" }, secrets: [...secrets].sort() } };
}

/**
 * The entry a genuine deploy on this machine writes: signed with `key` through @omega/agent-server's withSecretsMac when the build has
 * it, else unchanged (a build without it writes no MAC). The key goes in only through the env object, as the child CLI gets it.
 */
async function genuine(item: Entry, project: string, key: string): Promise<Entry> {
  const server = await import("@omega/agent-server") as Record<string, unknown>;
  const sign = server.withSecretsMac as undefined | ((entry: Entry, projectRoot: string, name: string, warn: undefined, env: Record<string, string>) => Entry);
  return typeof sign === "function" ? sign(item, project, NAME, undefined, { OMEGA_LOCAL_DEPLOY_KEY: key }) : item;
}

/** An entry edited after it was signed: one more recorded secret name, the MAC left as it was. */
const edited = (item: Entry, extra: string): Entry => ({ ...item, environment: { ...item.environment, secrets: [...item.environment.secrets, extra].sort() } });

function writeRecord(project: string, current: number, revisions: readonly Entry[]): void {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18772,
    volume: `${PREFIX}-${NAME}-data`, studio: false, current, revisions }, null, 2)}\n`);
}

/**
 * A fake docker: a node script that logs argv, environment and any --env-file content. It holds the live revision's container and image
 * labelled as this project's own (the owner label is the sha256 of the project's real path), and every image in `targets` with the full
 * labels a genuine image of that revision carries. Each inspection answers in the shape its --format asks for; anything unknown is
 * "No such ..."; `start` fails; every other command succeeds with no output.
 */
function fakeDocker(project: string, live: number, targets: ReadonlyArray<{ readonly ref: string; readonly revision: number }>): { readonly binary: string; readonly log: string } {
  const dir = fresh("docker"), log = path.join(dir, "docker.log"), binary = path.join(dir, "docker");
  const owner = createHash("sha256").update(realpathSync(project)).digest("hex");
  const labels = (revision: number) => ({ [LABEL.managed]: "local-docker", [LABEL.prefix]: PREFIX, [LABEL.name]: NAME, [LABEL.owner]: owner,
    [LABEL.revision]: String(revision), [LABEL.bundle]: BUNDLE });
  const imageId = (revision: number) => `sha256:${createHash("sha256").update(`image-${revision}`).digest("hex")}`;
  const images: Record<string, { id: string; labels: Record<string, string> }> = { [image(live)]: { id: imageId(live), labels: labels(live) } };
  for (const target of targets) images[target.ref] = { id: imageId(target.revision), labels: labels(target.revision) };
  const containers: Record<string, { id: string; image: string; labels: Record<string, string> }> = {
    [container(live)]: { id: createHash("sha256").update(`container-${live}`).digest("hex"), image: imageId(live), labels: labels(live) } };
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const config = ${JSON.stringify({ log, images, containers })};
const argv = process.argv.slice(2), envFiles = {};
argv.forEach((word, index) => {
  const file = word === "--env-file" ? argv[index + 1] : word.startsWith("--env-file=") ? word.slice(11) : undefined;
  if (file !== undefined) { try { envFiles[file] = fs.readFileSync(file, "utf8"); } catch { envFiles[file] = null; } }
});
fs.appendFileSync(config.log, JSON.stringify({ argv, env: process.env, envFiles }) + "\\n");
const [kind, verb] = argv;
if ((kind === "container" || kind === "image") && verb === "inspect") {
  const reference = argv[argv.length - 1], at = argv.indexOf("--format"), format = at >= 0 ? argv[at + 1] : "";
  const found = (kind === "image" ? config.images : config.containers)[reference];
  if (found === undefined) { process.stderr.write("Error: No such " + kind + ": " + reference + "\\n"); process.exit(1); }
  if (format === "{{json .Config.Labels}}") process.stdout.write(JSON.stringify(found.labels) + "\\n");
  else if (format === "{{.Id}}") process.stdout.write(found.id + "\\n");
  else process.stdout.write(JSON.stringify(found) + "\\n");
  process.exit(0);
}
// Restarting the replaced revision after a failed rollback fails at once, so a rollback that got that far ends without a health wait.
// A rollback re-tags the target's image as a new revision and reads that image's SBOM (a run --rm ... cat): an empty one is enough.
if (kind === "run" && argv.includes("--rm") && argv.includes("cat")) { process.stdout.write(JSON.stringify({ format: "omega-sbom/1", node: "22.0.0", runtime: [], project: [] }) + "\\n"); process.exit(0); }
if (kind === "start") { process.stderr.write("Error: fake docker starts nothing\\n"); process.exit(1); }
process.exit(0);
`, { mode: 0o755 });
  return { binary, log };
}

function readLog(log: string): Invocation[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Invocation) : [];
}

/** Every regular file under `root`, with its bytes. */
function snapshot(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (directory: string): void => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) walk(file);
      else if (item.isFile()) files.set(file, readFileSync(file));
    }
  };
  if (existsSync(root)) walk(root);
  return files;
}

/** The files under `root` that contain `needle` and are new or changed since `before` (so the record the test planted does not count). */
function writtenContaining(root: string, before: Map<string, Buffer>, needle: string): string[] {
  return [...snapshot(root)].filter(([file, bytes]) => bytes.includes(needle) && !(before.get(file)?.equals(bytes) ?? false)).map(([file]) => file);
}

interface Result { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly text: string }
interface Child { readonly project: string; readonly home: string; readonly temp: string; readonly docker: string; readonly env: Readonly<Record<string, string>> }

function runCli(args: readonly string[], child: Child): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: child.home, TMPDIR: child.temp, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_DOCKER_BIN: child.docker, ...child.env };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME], { cwd: child.project, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, text: `${stdout}\n${stderr}` }));
  });
}

const READ_ONLY = (argv: readonly string[]): boolean =>
  (["container", "image", "volume", "network"].includes(argv[0]!) && ["inspect", "ls"].includes(argv[1]!)) || ["inspect", "ps", "images", "version", "info"].includes(argv[0]!);

/**
 * Runs `args` and asserts the refusal: non-zero; docker asked read-only questions only (no run/create/start/stop/rm, no --env-file, no -e);
 * neither `secretValue` nor the NAME `name` in any docker argument or env file, in stdout or stderr, or in any file the CLI wrote under the
 * project, the home or the temporary directory; and no variable other than the inherited one carries the value.
 */
async function expectWithheld(args: readonly string[], child: Child, name: string, secretValue: string): Promise<void> {
  const before = { project: snapshot(child.project), home: snapshot(child.home), temp: snapshot(child.temp) };
  const result = await runCli(args, child);
  const log = path.join(path.dirname(child.docker), "docker.log");
  expect(result.code, result.text).not.toBe(0);
  expect(result.text.split("\n").filter((line) => /Using .* from your environment/.test(line)), result.text).toEqual([]);
  expect(result.text, "the value reaches no output").not.toContain(secretValue);
  expect(result.text, "the unproven name is not printed (no --secret NAME, no export line, not in the refusal prose)").not.toContain(name);
  for (const call of readLog(log)) {
    expect(call.argv, call.argv.join(" ")).toSatisfy(READ_ONLY);
    expect(call.argv.join("\n")).not.toContain(secretValue);
    expect(call.argv.join("\n")).not.toContain(name);
    expect(call.envFiles).toEqual({});
    for (const [key, value] of Object.entries(call.env)) {
      if (key === name) continue; // inherited from the user's shell (see the file comment)
      expect(value, key).not.toContain(secretValue);
      expect(value, key).not.toContain(name);
    }
  }
  for (const [where, root] of [["project", child.project], ["home", child.home], ["temp", child.temp]] as const) {
    expect(writtenContaining(root, before[where], secretValue), `files the CLI wrote under the ${where} holding the value`).toEqual([]);
    expect(writtenContaining(root, before[where], name), `files the CLI wrote under the ${where} naming ${name}`).toEqual([]);
  }
}

/**
 * The proven name is read from the environment. Its value is absent from argv, env files, output and files other than the private store. With
 * `handedToDocker` (a rollback, which reaches `docker run` against this fake), also that docker run got it by passthrough. env set and
 * scale stop earlier against this fake (the relabelled image's SBOM), after the read.
 */
async function expectRead(args: readonly string[], child: Child, name: string, secretValue: string, handedToDocker: boolean): Promise<Result> {
  const result = await runCli(args, child);
  expect(result.stdout.split("\n"), result.text).toContain(`Using ${name} from your environment.`);
  expect(result.text).not.toContain(secretValue);
  for (const call of readLog(path.join(path.dirname(child.docker), "docker.log"))) {
    expect(call.argv.join("\n")).not.toContain(secretValue);
    expect(JSON.stringify(call.envFiles)).not.toContain(secretValue);
    // A value goes only by passthrough: when docker is told about the name it is the bare name (`-e NAME`), never `NAME=value`.
    for (const [index, word] of call.argv.entries()) if (word.includes(name) && !word.startsWith("OMEGA_BRIDGE_DEPLOY_DECLARED_ENV=") && ["-e", "--env"].includes(call.argv[index - 1]!)) expect(word).toBe(name);
  }
  const omegaHome = child.env.OMEGA_HOME ?? path.join(child.home, ".omega");
  const scope = { projectRoot: child.project, prefix: PREFIX, name: NAME, env: { OMEGA_HOME: omegaHome } };
  const store = (await import("@omega/agent-server")).localDeploySecretsPath(scope);
  const permitted = result.code === 0 ? store : undefined;
  for (const root of new Set([child.project, child.home, child.temp, omegaHome])) {
    expect(writtenContaining(root, new Map(), secretValue).filter((file) => file !== permitted)).toEqual([]);
  }
  if (permitted !== undefined) {
    expect(readFileSync(permitted).includes(secretValue)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(permitted).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(permitted)).mode & 0o777).toBe(0o700);
    }
  }
  if (handedToDocker) {
    // Docker got the value the way a deploy hands it over: `--env NAME` in argv, the value only in that docker process's environment.
    const handed = readLog(path.join(path.dirname(child.docker), "docker.log"))
      .filter((call) => call.argv[0] === "run" && call.argv.some((word, index) => word === name && ["-e", "--env"].includes(call.argv[index - 1]!)));
    expect(handed.length, "docker run was told --env NAME").toBeGreaterThan(0);
    for (const call of handed) expect(call.env[name] === secretValue, "the value is in docker run's environment").toBe(true);
  }
  return result;
}

// --timeout 2: the fake docker never serves /health, so a rollback that gets as far as starting r1 gives up after 2 seconds, not 60.
const ROLLBACK = ["rollback", "1", "--timeout", "2", "--yes"] as const, ENV_SET = ["env", "set", "FOO=1", "--yes"] as const, SCALE = ["scale", "--memory", "512m", "--yes"] as const;

const suite = existsSync(CLI) ? describe : describe.skip;
const title = existsSync(CLI) ? "a revision's recorded secret names are acted on only when its secrets MAC proves this machine wrote them, through the real CLI"
  : `a revision's secrets MAC, through the real CLI: SKIPPED, ${CLI} is missing (build it: pnpm --filter @omega/cli build)`;

suite(title, () => {
  let project: string, home: string, temp: string, key: string;
  beforeEach(() => { project = fresh("project"); home = fresh("home"); temp = fresh("tmp"); key = newKey(); });
  const child = (docker: string, extra: Record<string, string>): Child =>
    ({ project, home, temp, docker, env: { OMEGA_HOME: path.join(home, ".omega"), OMEGA_LOCAL_DEPLOY_KEY: key, ...extra } });

  // Each refusal case runs with the planted name exported in the shell (it must not be read) and unset (it must not be printed).
  const SHELLS: ReadonlyArray<readonly [string, Record<string, string>]> = [["exported", { [PLANTED]: SENTINEL }], ["unset", {}]];

  describe.each(SHELLS)("(i) MIXED: a planted non-live r1 kept by a genuine first deploy, whose signed live r2 makes the Docker proof hold (PLANTED_CLOUD_KEY %s)", (_shell, shellEnv) => {
    it.each([
      ["an image name outside this deployment's pattern", "attacker/thing:latest"],
      ["this deployment's own image name, which Docker reports with every label including the owner", image(1)]
    ])("rollback 1 (%s) neither reads nor prints the planted name", async (_label, plantedImage) => {
      const planted = entry(1, "replaced", [PLANTED], plantedImage);
      writeRecord(project, 2, [planted, await genuine(entry(2, "live", [GENUINE]), project, key)]);
      const docker = fakeDocker(project, 2, [{ ref: plantedImage, revision: 1 }]);
      await expectWithheld(ROLLBACK, child(docker.binary, shellEnv), PLANTED, SENTINEL);
    }, 120_000);

    it("rollback 1 with a live r2 that records no secrets neither reads nor prints the planted name", async () => {
      writeRecord(project, 2, [entry(1, "replaced", [PLANTED], "attacker/thing:latest"), await genuine(entry(2, "live", []), project, key)]);
      const docker = fakeDocker(project, 2, [{ ref: "attacker/thing:latest", revision: 1 }]);
      await expectWithheld(ROLLBACK, child(docker.binary, shellEnv), PLANTED, SENTINEL);
    }, 120_000);
  });

  describe.each(SHELLS)("(ii) EDITED: a genuine signed record whose entry gained a name after it was signed (PLANTED_CLOUD_KEY %s)", (_shell, shellEnv) => {
    it.each([["env set FOO=1", ENV_SET], ["scale --memory 512m", SCALE]])("%s on an edited live r2 neither reads nor prints the added name", async (_label, args) => {
      const r1 = await genuine(entry(1, "replaced", [GENUINE]), project, key), r2 = await genuine(entry(2, "live", [GENUINE]), project, key);
      writeRecord(project, 2, [r1, edited(r2, PLANTED)]);
      const docker = fakeDocker(project, 2, [{ ref: image(1), revision: 1 }]);
      await expectWithheld(args, child(docker.binary, shellEnv), PLANTED, SENTINEL);
    }, 120_000);

    it("rollback 1 to an edited r1 neither reads nor prints the added name", async () => {
      const r1 = await genuine(entry(1, "replaced", [GENUINE]), project, key), r2 = await genuine(entry(2, "live", [GENUINE]), project, key);
      writeRecord(project, 2, [edited(r1, PLANTED), r2]);
      const docker = fakeDocker(project, 2, [{ ref: image(1), revision: 1 }]);
      await expectWithheld(ROLLBACK, child(docker.binary, shellEnv), PLANTED, SENTINEL);
    }, 120_000);
  });

  describe("(iii) GENUINE: a signed record's names are still read from the environment", () => {
    it.each([["rollback 1", ROLLBACK, true], ["env set FOO=1", ENV_SET, false], ["scale --memory 512m", SCALE, false]] as const)("%s reads GENUINE_A, and its value stays out of argv, env files and output", async (_label, args, handed) => {
      writeRecord(project, 2, [await genuine(entry(1, "replaced", [GENUINE]), project, key), await genuine(entry(2, "live", [GENUINE]), project, key)]);
      const docker = fakeDocker(project, 2, [{ ref: image(1), revision: 1 }]);
      await expectRead(args, child(docker.binary, { [GENUINE]: GENUINE_SENTINEL }), GENUINE, GENUINE_SENTINEL, handed);
    }, 120_000);
  });

  describe("(iv) KEY FILE: the per-user key from <OMEGA_HOME>/local-deploy.key", () => {
    // The child gets no OMEGA_LOCAL_DEPLOY_KEY: the key is the file's. The entries are signed with the same key bytes.
    const keyFileChild = (docker: string, omegaHome: string): Child => ({ project, home, temp, docker, env: { OMEGA_HOME: omegaHome, [GENUINE]: GENUINE_SENTINEL } });
    const signedRecord = async (): Promise<void> => {
      writeRecord(project, 2, [await genuine(entry(1, "replaced", [GENUINE]), project, key), await genuine(entry(2, "live", [GENUINE]), project, key)]);
    };
    const omegaHome = (): string => { const dir = path.join(fresh("omega-home"), "home"); mkdirSync(dir, { mode: 0o700 }); chmodSync(dir, 0o700); return dir; };

    it("(a) a key file that is a symlink to a 0600 file elsewhere is refused: the names are unproven", async () => {
      await signedRecord();
      const elsewhere = path.join(fresh("elsewhere"), "real.key"), dir = omegaHome();
      writeFileSync(elsewhere, `${key}\n`, { mode: 0o600 }); chmodSync(elsewhere, 0o600);
      symlinkSync(elsewhere, path.join(dir, "local-deploy.key"));
      const docker = fakeDocker(project, 2, [{ ref: image(1), revision: 1 }]);
      await expectWithheld(ROLLBACK, keyFileChild(docker.binary, dir), GENUINE, GENUINE_SENTINEL);
    }, 120_000);

    it("(b) a group-readable key file (0640) is refused: the names are unproven", async () => {
      await signedRecord();
      const dir = omegaHome(), file = path.join(dir, "local-deploy.key");
      writeFileSync(file, `${key}\n`, { mode: 0o640 }); chmodSync(file, 0o640);
      const docker = fakeDocker(project, 2, [{ ref: image(1), revision: 1 }]);
      await expectWithheld(ROLLBACK, keyFileChild(docker.binary, dir), GENUINE, GENUINE_SENTINEL);
    }, 120_000);

    it("(c) control: the same key at 0600 in a 0700 directory proves the names, and GENUINE_A is read", async () => {
      await signedRecord();
      const dir = omegaHome(), file = path.join(dir, "local-deploy.key");
      writeFileSync(file, `${key}\n`, { mode: 0o600 }); chmodSync(file, 0o600);
      const docker = fakeDocker(project, 2, [{ ref: image(1), revision: 1 }]);
      await expectRead(ROLLBACK, keyFileChild(docker.binary, dir), GENUINE, GENUINE_SENTINEL, true);
    }, 120_000);
  });
});
