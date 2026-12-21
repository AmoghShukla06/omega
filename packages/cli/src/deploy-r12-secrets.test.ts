import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearLocalDeploySecrets, localDeploySecretsPath, readLocalDeploySecrets, readLocalRecord, writeLocalDeploySecrets, type DockerRunner, type LocalDockerDeployOptions } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

const seam = vi.hoisted(() => ({ docker: undefined as DockerRunner | undefined, afterWatchDeploy: () => {} }));
vi.mock("./deploy-watch.js", () => ({
  watchLocalDeploy: async (options: import("./deploy-watch.js").WatchLocalDeployOptions) => {
    const first = await options.deploy();
    if (!first.ok) return 1;
    seam.afterWatchDeploy();
    return (await options.deploy()).ok ? 0 : 1;
  }
}));
vi.mock("@omega/agent-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/agent-server")>();
  return {
    ...actual,
    deployLocalDocker: (opts: LocalDockerDeployOptions) => actual.deployLocalDocker({ ...opts, docker: seam.docker! }),
    changeLocalDockerEnv: (opts: Parameters<typeof actual.changeLocalDockerEnv>[0]) => actual.changeLocalDockerEnv({ ...opts, docker: seam.docker! }),
    scaleLocalDocker: (opts: LocalDockerDeployOptions) => actual.scaleLocalDocker({ ...opts, docker: seam.docker! }),
    rollbackLocalDocker: (opts: Parameters<typeof actual.rollbackLocalDocker>[0]) => actual.rollbackLocalDocker({ ...opts, docker: seam.docker! }),
    revisionNamesProvenHere: (opts: Parameters<typeof actual.revisionNamesProvenHere>[0]) => actual.revisionNamesProvenHere({ ...opts, docker: seam.docker! }),
    refuseUnprovenLiveEnvChange: (opts: Parameters<typeof actual.refuseUnprovenLiveEnvChange>[0]) => actual.refuseUnprovenLiveEnvChange({ ...opts, docker: seam.docker! }),
    localDockerStatus: (opts: Parameters<typeof actual.localDockerStatus>[0]) => actual.localDockerStatus({ ...opts, docker: seam.docker! }),
    previewTeardownLocalDocker: (opts: Parameters<typeof actual.previewTeardownLocalDocker>[0]) => actual.previewTeardownLocalDocker({ ...opts, docker: seam.docker! }),
    teardownLocalDocker: (opts: Parameters<typeof actual.teardownLocalDocker>[0]) => actual.teardownLocalDocker({ ...opts, docker: seam.docker! })
  };
});

interface FakeDocker {
  readonly docker: DockerRunner;
  readonly fetch: (url: string) => Response;
  readonly fail: (revision: number, mode: "run") => void;
}
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "demo", PREFIX = "private", API = "omega-test-fixture-api", DB = "omega-test-fixture-database", ROTATED = "omega-test-fixture-rotated";
let base: string, root: string, fake: FakeDocker;
let bootSecrets: Record<string, string | undefined>;
const scope = () => ({ projectRoot: root, prefix: PREFIX, name: NAME });
const recordFile = () => path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
const progress = "Using the kept values of API_KEY, DB_PASSWORD.";

beforeEach(async () => {
  base = mkdtempSync(path.join(tmpdir(), "omega-r12-secrets-"));
  root = path.join(base, "project");
  const home = path.join(base, "home");
  mkdirSync(home);
  cpSync(FIXTURE, root, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  for (const key of ["API_KEY", "DB_PASSWORD", "OMEGA_LOCAL_DEPLOY_KEY"]) vi.stubEnv(key, undefined);
  const { fakeDocker } = await vi.importActual<{ fakeDocker: (options: { name: string; prefix: string; onServe: (args: readonly string[], env: NodeJS.ProcessEnv | undefined) => void }) => FakeDocker }>(
    "../../agent-server/src/deploy/testing/local-docker-fixture.js");
  fake = fakeDocker({ name: NAME, prefix: PREFIX, onServe: (args, env) => {
    bootSecrets = Object.fromEntries(["API_KEY", "DB_PASSWORD"].filter((key) => args.some((word, index) => args[index - 1] === "--env" && word === key)).map((key) => [key, env?.[key]]));
    for (const value of [API, DB, ROTATED]) expect(args.some((word) => word.includes(value))).toBe(false);
  } });
  seam.docker = fake.docker;
  seam.afterWatchDeploy = () => {};
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
}, 30_000);

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });

const common = () => ["--local-docker", "--project", root, "--prefix", PREFIX, "--name", NAME];
async function run(args: readonly string[], env: NodeJS.ProcessEnv = {}, scoped = true) {
  const lines: string[] = [];
  const code = await deployCommand([...args, ...(scoped ? common() : [])], { env, print: (line) => lines.push(line), printError: (line) => lines.push(line) });
  const text = lines.join("\n");
  for (const value of [API, DB, ROTATED]) expect(text).not.toContain(value);
  return { code, text, lines };
}

async function firstDeploy() {
  const result = await run(["--secret", "API_KEY", "--secret", "DB_PASSWORD"], { API_KEY: API, DB_PASSWORD: DB });
  expect(result.code, result.text).toBe(0);
  expect(readLocalDeploySecrets(scope())).toEqual({ API_KEY: API, DB_PASSWORD: DB });
  expect(readFileSync(recordFile(), "utf8")).not.toContain(API);
}

describe("kept deployment secret values", { timeout: 30_000 }, () => {
  it("describes kept values in local help within 100 columns", async () => {
    for (const args of [["--local-docker"], ["env"], ["env", "set"], ["env", "unset"], ["scale"], ["rollback"]]) {
      const help = await run([...args, "--help"], {}, false);
      expect(help.code, help.text).toBe(0);
      expect(help.text).toContain("Secret values are kept for the deployment once a change succeeds;");
      expect(help.text).toContain("--secret NAME replaces a kept value.");
      for (const line of help.text.split("\n")) expect(line.length, line).toBeLessThanOrEqual(100);
    }
  });

  it("carries values into deploy, env set, scale, rollback and its pasted undo with an empty shell", async () => {
    await firstDeploy();
    writeFileSync(path.join(root, "changed.txt"), "new bundle");
    for (const args of [[], ["env", "set", "FEATURE=on", "--yes"], ["scale", "--memory", "512m", "--yes"], ["rollback", "1", "--yes"]]) {
      const result = await run(args);
      expect(result.code, result.text).toBe(0);
      expect(result.lines.filter((line) => line === progress)).toHaveLength(1);
      expect(bootSecrets).toEqual({ API_KEY: API, DB_PASSWORD: DB });
      if (args.length === 0) continue;
      const undo = result.lines.find((line) => line.startsWith("To undo: "));
      expect(undo).toBeDefined();
      expect(undo).not.toContain("--secret");
      expect(result.text).not.toContain("from your environment)");
      if (args[0] === "rollback") {
        const reverted = await run(undo!.slice("To undo: omega deploy ".length).split(" "), {}, false);
        expect(reverted.code, reverted.text).toBe(0);
        expect(reverted.lines).toContain(progress);
      }
    }
  });

  it("rotates an explicit value, uses an unset explicit name, and drops a secret on env unset", async () => {
    await firstDeploy();
    const args = ["env", "set", "--secret", "API_KEY"];
    const confirm = await run(args);
    expect(confirm.code).toBe(2);
    expect(confirm.lines.find((line) => line.includes("To confirm:"))?.split("To confirm: ")[1]).not.toContain("--secret");
    const pasted = confirm.lines.find((line) => line.includes("To confirm: omega deploy "))!.split("To confirm: omega deploy ")[1]!;
    const kept = await run(pasted.split(" "), {}, false);
    expect(kept.code, kept.text).toBe(0);
    expect(kept.lines).toContain(progress);
    expect((await run([...args, "--yes"])).lines).toContain(progress);
    const rotation = await run(args, { API_KEY: ROTATED });
    expect(rotation.lines.find((line) => line.includes("To confirm:"))).toContain("--secret API_KEY");
    const rotated = await run([...args, "--yes"], { API_KEY: ROTATED });
    expect(rotated.code, rotated.text).toBe(0);
    expect(rotated.lines).toContain("Using the kept values of DB_PASSWORD.");
    expect(bootSecrets).toEqual({ API_KEY: ROTATED, DB_PASSWORD: DB });
    expect(readLocalDeploySecrets(scope())).toEqual({ API_KEY: ROTATED, DB_PASSWORD: DB });
    const unset = await run(["env", "unset", "--secret", "API_KEY", "--yes"]);
    expect(unset.code, unset.text).toBe(0);
    expect(bootSecrets).toEqual({ DB_PASSWORD: DB });
    expect(readLocalDeploySecrets(scope())).toEqual({ DB_PASSWORD: DB });
    expect((await run(["--secret", "API_KEY"])).text).toContain("API_KEY is not set in this shell");
  });

  it("prints flagless scale, rollback and redeploy confirmations that can be pasted", async () => {
    await firstDeploy();
    for (const args of [["scale", "--memory", "512m", "--secret=API_KEY"], ["rollback", "1", "--secret", "DB_PASSWORD"], ["redeploy", "--revision", "2", "--secret", "API_KEY"]]) {
      const confirm = await run(args);
      expect(confirm.code, confirm.text).toBe(2);
      const pasted = confirm.text.split("To confirm: omega deploy ")[1]!;
      expect(pasted).not.toContain("--secret");
      const done = await run(pasted.split(" "), {}, false);
      expect(done.code, done.text).toBe(0);
      expect(bootSecrets).toEqual({ API_KEY: API, DB_PASSWORD: DB });
    }
  });

  it("uses dotenv and an explicit file ahead of kept and ambient values", async () => {
    await firstDeploy();
    const dotenv = path.join(root, "project-settings.env"), cliFile = path.join(base, "cli.env");
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ env: "project-settings.env" }));
    writeFileSync(dotenv, `API_KEY=${ROTATED}\n`);
    writeFileSync(cliFile, `DB_PASSWORD=${ROTATED}\n`);
    const scaled = await run(["scale", "--memory", "512m", "--env-file", cliFile, "--yes"], { API_KEY: API, DB_PASSWORD: DB });
    expect(scaled.code, scaled.text).toBe(0);
    expect(bootSecrets).toEqual({ API_KEY: ROTATED, DB_PASSWORD: ROTATED });
    expect(readLocalDeploySecrets(scope())).toEqual(bootSecrets);
    rmSync(path.join(root, "langgraph.json"));
    const redeployed = await run(["redeploy", "--revision", "1", "--yes"], { API_KEY: API, DB_PASSWORD: DB });
    expect(redeployed.code, redeployed.text).toBe(0);
    expect(redeployed.lines).toContain(progress);
    expect(bootSecrets).toEqual({ API_KEY: ROTATED, DB_PASSWORD: ROTATED });
  });

  it("saves a successful watch iteration and reuses its values on the next iteration", async () => {
    const graph = path.join(root, "langgraph.json");
    writeFileSync(graph, JSON.stringify({ env: "project-settings.env" }));
    writeFileSync(path.join(root, "project-settings.env"), `API_KEY=${API}\nDB_PASSWORD=${DB}\n`);
    seam.afterWatchDeploy = () => {
      expect(readLocalDeploySecrets(scope())).toEqual({ API_KEY: API, DB_PASSWORD: DB });
      rmSync(graph);
      rmSync(path.join(root, "project-settings.env"));
    };
    const watched = await run(["--watch"]);
    expect(watched.code, watched.text).toBe(0);
    expect(watched.lines.filter((line) => line === progress)).toHaveLength(1);
    expect(bootSecrets).toEqual({ API_KEY: API, DB_PASSWORD: DB });
  });

  it("deletes a kept value when a confirmed deploy replaces its secret with a setting", async () => {
    await firstDeploy();
    const changed = await run(["--env", "API_KEY=public-value", "--yes"]);
    expect(changed.code, changed.text).toBe(0);
    expect(readLocalDeploySecrets(scope())).toEqual({ DB_PASSWORD: DB });
  });

  it("records a fresh revision when an equal value changes from setting to secret", async () => {
    const first = await run(["--env", "FEATURE=standard"]);
    expect(first.code, first.text).toBe(0);
    const changed = await run(["--secret", "FEATURE"], { FEATURE: "standard" });
    expect(changed.code, changed.text).toBe(0);
    const record = readLocalRecord(root, NAME);
    expect(record?.current).toBe(2);
    expect(record?.revisions.find((entry) => entry.revision === record.current)?.environment?.secrets).toEqual(["FEATURE"]);
    expect(readLocalDeploySecrets(scope())).toEqual({ FEATURE: "standard" });
  });

  it("preserves the store on a failed change and withholds it from an unproven revision", async () => {
    await firstDeploy();
    const saved = readFileSync(localDeploySecretsPath(scope()));
    fake.fail(2, "run");
    const failed = await run(["env", "set", "--secret", "API_KEY", "--yes"], { API_KEY: ROTATED });
    expect(failed.code).not.toBe(0);
    expect(failed.text).toContain("scripted docker run failure");
    expect(readFileSync(localDeploySecretsPath(scope()))).toEqual(saved);
    const record = readLocalRecord(root, NAME)!;
    const revisions = record.revisions.map((item) => item.revision === record.current ? { ...item, secretsMac: "f".repeat(64) } : item);
    writeFileSync(recordFile(), JSON.stringify({ ...record, revisions }));
    const denied = await run(["scale", "--memory", "512m", "--yes"]);
    expect(denied.code, denied.text).toBe(2);
    expect(denied.text).not.toContain("Using the kept values");
    const deploy = await run([]);
    expect(deploy.code, deploy.text).toBe(2);
    expect(deploy.text).toContain("their names are withheld");
    expect(readFileSync(localDeploySecretsPath(scope()))).toEqual(saved);
  });

  it("skips kept values in release retries without dropping an explicit rotation", async () => {
    await firstDeploy();
    const docker = seam.docker!;
    seam.docker = (args, options) => args[0] === "run" && args.includes("--entrypoint") && args.includes("sh")
      ? Promise.resolve({ code: 42, stdout: "", stderr: "" }) : docker(args, options);
    for (const [value, rotate] of [[API, false], [ROTATED, true]] as const) {
      const retry = await run(["--secret", "API_KEY", "--release-command", "echo check"], { API_KEY: value });
      expect(retry.code, retry.text).not.toBe(0);
      expect(retry.text).toContain("Release command failed (exit 42");
      const command = retry.lines.find((line) => line.trimStart().startsWith("omega deploy --local-docker"));
      expect(command).toBeDefined();
      expect(command).not.toContain("--secret DB_PASSWORD");
      expect(command?.includes("--secret API_KEY")).toBe(rotate);
      expect(readLocalDeploySecrets(scope())).toEqual({ API_KEY: API, DB_PASSWORD: DB });
    }
  });

  it("reports all, some and no kept values and prints only missing flags in the retry", async () => {
    await firstDeploy();
    const file = localDeploySecretsPath(scope());
    expect((await run(["status"])).text).toContain(`API_KEY, DB_PASSWORD (values kept in ${file}; env unset --secret NAME drops one)`);
    writeLocalDeploySecrets(scope(), { API_KEY: API });
    expect((await run(["status"])).text).toContain("API_KEY, DB_PASSWORD (no kept value for DB_PASSWORD; pass --secret DB_PASSWORD on the next deploy)");
    const refusal = await run(["scale", "--memory", "512m", "--yes"]);
    expect(refusal.code, refusal.text).toBe(2);
    expect(refusal.text).toContain("Received API_KEY; still missing DB_PASSWORD (no kept value).");
    expect(refusal.text).toContain("--secret DB_PASSWORD");
    expect(refusal.text).not.toContain("--secret API_KEY");
    const dropped = await run(["--secret", "API_KEY"]);
    expect(dropped.code, dropped.text).toBe(2);
    expect(dropped.text).toContain("To keep it:");
    expect(dropped.text).toContain("--secret DB_PASSWORD");
    expect(dropped.text).not.toContain("--secret API_KEY");
    clearLocalDeploySecrets(scope());
    expect((await run(["status"])).text).toContain("API_KEY, DB_PASSWORD (no kept values; pass --secret for each on the next deploy)");
  });

  it("previews, keeps and deletes the store during teardown", async () => {
    await firstDeploy();
    const file = localDeploySecretsPath(scope());
    const preview = await run(["teardown"]);
    expect(preview.code, preview.text).toBe(2);
    expect(preview.text).toContain(`  kept values: ${file} (API_KEY, DB_PASSWORD)`);
    expect(preview.text).toContain("To keep the stored runs, the access token, the kept secrets and the images:");
    const kept = await run(["teardown", "--keep-data"]);
    expect(kept.code, kept.text).toBe(0);
    expect(existsSync(file)).toBe(true);
    const removed = await run(["teardown", "--yes"]);
    expect(removed.code, removed.text).toBe(0);
    expect(removed.text).toContain(`  kept values: ${file} removed`);
    expect(existsSync(file)).toBe(false);
  });
});
