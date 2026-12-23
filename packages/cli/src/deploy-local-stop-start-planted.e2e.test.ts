// End to end, through the real built CLI (node dist/index.js): a managed local deployment's record lives in the project
// (.omega/deploy/local/<name>/deployment.json), so a cloned repository can carry one this machine never wrote, whose
// managed.containerId names ANY container on this Docker host (a database the user runs by hand, another deployment's boot).
// `omega deploy stop --local-docker` and `omega deploy start --local-docker` exec the fenced control client into that id, so before
// any `docker exec` (or `docker stop`, `docker start`) the id must be proven this deployment's live boot: a full 64-hex id, an inspected
// .Id equal to it, and the labels managed=local-docker, this prefix and name, this project's owner (sha256 of its real path) and the
// live revision. Otherwise: exit 2, a fixed sentence (no recorded id), and nothing is exec'd, stopped or started.
//
// Evidence class: a REAL CLI process against a FAKE docker, faked at the process boundary only (OMEGA_DOCKER_BIN points at a node
// script that logs each invocation and answers from a script). No real Docker, no network. The CONTROL case plants the same record
// shape naming a container that carries every label a genuine boot does, and shows this fake is enough for the CLI to reach the
// fenced `docker exec` and complete: the refusal in the RED cases is therefore the identity proof's, nothing else's.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const NAME = "plantedstop", PREFIX = "omega-deploy";
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision" } as const;
const CREDENTIAL = `revision-control-${"c".repeat(43)}`;
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

interface Invocation { readonly argv: readonly string[] }
type Labels = Record<string, string>;
interface HostContainer { readonly id: string; readonly labels: Labels }

const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-plantedstop-${label}-`))); roots.push(dir); return dir; };
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const RUNTIME = { deploymentId: NAME, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
const RECEIPT = { runtime: RUNTIME, phase: "active", operationId: `bootstrap-${RUNTIME.incarnation}`, committedAdmissionGeneration: 3 };

/** The managed record a cloned repository would carry: revision 1 live, its managed boot `containerId`, plus its control credential. */
function plantRecord(project: string, containerId: string, stopped: boolean): string {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const record = { schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18772, volume: `${PREFIX}-${NAME}-data`, studio: false, current: 1,
    stopped: stopped ? { at: "2026-11-16T00:00:00.000Z", by: "omega deploy", cancelInFlight: false } : null,
    revisions: [{ revision: 1, image: `${PREFIX}-${NAME}:r1`, container: `${PREFIX}-${NAME}-r1`, createdAt: "2026-01-01T00:00:00.000Z", status: "live",
      bundleSha256: "a".repeat(64), contentSha256: "b".repeat(64) }],
    managed: { containerId, controlUrl: "http://127.0.0.1:8793", receipt: RECEIPT } };
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(path.join(directory, "control-r1.credential"), CREDENTIAL, { mode: 0o600 });
  return path.join(directory, "deployment.json");
}

/** A fake docker: logs argv, answers identity inspects from `containers`, and the control client's exec (state, stop, resume) from any. */
function fakeDocker(containers: readonly HostContainer[]): { readonly binary: string; readonly log: string } {
  const dir = fresh("docker"), log = path.join(dir, "docker.log"), binary = path.join(dir, "docker");
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const config = ${JSON.stringify({ log, containers, receipt: RECEIPT })};
const argv = process.argv.slice(2);
fs.appendFileSync(config.log, JSON.stringify({ argv }) + "\\n");
const found = (ref) => config.containers.find((item) => item.id === ref);
if (argv[0] === "container" && argv[1] === "inspect") {
  const item = found(argv[argv.length - 1]);
  if (item === undefined) { process.stderr.write("Error: No such container: " + argv[argv.length - 1] + "\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ id: item.id, labels: item.labels }) + "\\n");
  process.exit(0);
}
if (argv[0] === "exec") {
  // Like a real host, the control endpoint answers in any container this fake knows: only the CLI's own check keeps it out of one.
  const verb = argv[argv.length - 2];
  let input = "";
  try { input = fs.readFileSync(0, "utf8"); } catch {}
  if (verb === "state") process.stdout.write(JSON.stringify({ status: 200, body: config.receipt }));
  else process.stdout.write(JSON.stringify({ status: 200, body: { stopped: verb === "stop" ? { at: "2026-11-16T00:00:00.000Z", by: "omega deploy", cancelInFlight: false } : null } }));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  return { binary, log };
}

function readLog(log: string): Invocation[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Invocation) : [];
}

interface Result { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly text: string }
function runCli(args: readonly string[], cwd: string, home: string, docker: string): Promise<Result> {
  const env = { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_DOCKER_BIN: docker };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, "deploy", ...args, "--local-docker", "--name", NAME], { cwd, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr, text: `${stdout}\n${stderr}` }));
  });
}

// The planted stop is a plain stop by omega deploy itself, so the start needs no --yes for it and the RED refusal proven below is the
// managed-boot proof, which comes before any confirmation. The CONTROL start still passes --yes: after the record's stop the deployer
// reads the runtime's own stop state, which this fake host cannot serve (no token, no runtime), and an unreadable one fails closed.
const VERBS = [["stop", ["stop", "--yes"], false], ["start", ["start"], true]] as const;
const CONTROL_VERBS = [["stop", ["stop", "--yes"], false], ["start", ["start", "--yes"], true]] as const;
const changing = (calls: readonly Invocation[]) => calls.filter(({ argv }) => ["exec", "stop", "start", "kill", "rm", "restart", "pause"].includes(argv[0]!));

/** Above the 60 s the CLI process itself may take (runCli), so a hung CLI fails with its output and not as a test timeout. */
const LIMIT_MS = 70_000;
const suite = existsSync(CLI) ? describe : describe.skip;
const title = existsSync(CLI) ? "a planted managed containerId, through the real CLI (stop and start)"
  : `a planted managed containerId, through the real CLI (stop and start): SKIPPED, ${CLI} is missing (build it: pnpm --filter @omega/cli build)`;

suite(title, () => {
  let project: string, home: string, owner: string;
  beforeEach(() => { project = fresh("project"); home = fresh("home"); owner = createHash("sha256").update(realpathSync(project)).digest("hex"); });
  const genuine = (overrides: Labels = {}): Labels => ({ [LABEL.managed]: "local-docker", [LABEL.prefix]: PREFIX, [LABEL.name]: NAME, [LABEL.owner]: owner,
    [LABEL.revision]: "1", ...overrides });

  const PLANTED: ReadonlyArray<readonly [string, () => HostContainer]> = [
    ["an unrelated, unlabelled container", () => ({ id: hex("postgres-by-hand"), labels: { "com.example.app": "postgres" } })],
    ["another deployment's boot (its name and owner)", () => ({ id: hex("other-deployment"),
      labels: genuine({ [LABEL.name]: "other-app", [LABEL.owner]: hex("/elsewhere/other") }) })],
    ["this name's boot in another project (a copied record: other owner)", () => ({ id: hex("copied"), labels: genuine({ [LABEL.owner]: hex("/elsewhere/project") }) })]];

  describe.each(VERBS)("RED: %s", (_verb, args, stopped) => {
    it.each(PLANTED)("refuses a record naming %s: exit 2, fixed text, nothing exec'd, stopped or started", async (_label, make) => {
      const victim = make();
      const file = plantRecord(project, victim.id, stopped), before = readFileSync(file, "utf8");
      const docker = fakeDocker([victim]);
      const result = await runCli(args, project, home, docker.binary);
      expect(result.code, result.text).toBe(2);
      expect(result.stderr).toMatch(/cannot be verified as this deployment's/);
      expect(result.text).not.toContain(victim.id.slice(0, 12));
      expect(changing(readLog(docker.log))).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe(before);
    }, LIMIT_MS);
  });

  it.each(CONTROL_VERBS)("CONTROL: %s with the record naming a genuinely labelled live boot reaches the fenced exec and exits 0", async (verb, args, stopped) => {
    const boot = { id: hex("genuine-boot"), labels: genuine() };
    plantRecord(project, boot.id, stopped);
    const docker = fakeDocker([boot]);
    const result = await runCli(args, project, home, docker.binary);
    expect(result.code, result.text).toBe(0);
    expect(changing(readLog(docker.log)).map(({ argv }) => [argv[0], argv[4], argv.at(-2)]))
      .toEqual([["exec", boot.id, "state"], ["exec", boot.id, verb === "stop" ? "stop" : "resume"]]);
  }, LIMIT_MS);
});
