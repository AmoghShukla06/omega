/**
 * SOC-N2-b (lead ruling 317, M2): what the share-tools sandbox reports, builds and refuses, layer by layer.
 * Outcome-only: the confinement report per layer, the command line and seatbelt profile it builds (the protected
 * paths and the network rule), the one-time network warning, the fail-closed refusal, the command shape, a read of
 * the sandbox's own folder and the signal. The adversarial rows (planted credential files, a recording listener)
 * live in a separate reviewer-authored file. No model call is made.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createSandboxCapabilityRunner,
  MACOS_SEATBELT_EXECUTABLE,
  type SandboxCommandResult,
  type SandboxRunCommand,
  type SocietyCapabilityCode
} from "@omega/core";
import { CHAT_HOME_SECRET_DIRS } from "../chat/sandbox-policy.js";
import {
  SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS,
  SOCIETY_SHARE_TOOLS_SEATBELT_NETWORK_RULE,
  societyShareToolsSandbox
} from "./share-tools-sandbox.js";

const CONSTANT = "function run(){ return 'ran'; }";
const OWN_FILE = "function run(input){ return process.getBuiltinModule('node:fs').readFileSync(input.file, 'utf8'); }";
const SPIN = "function run(){ for (;;) {} }";
const ENV_KEYS = "function run(){ return Object.keys(process.env).sort(); }";
/**
 * The only environment names the code may see: what `inheritEnv: false` keeps of this process's (PATH, HOME, the
 * temp variables, and on Windows SystemRoot and WINDIR), the runner's input, the variable macOS sets in every
 * process it starts, and the reap token core's local sandbox gives every command it starts.
 */
const CODE_ENV_NAMES = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR", "OMEGA_FORGE_INPUT", "__CF_USER_TEXT_ENCODING", "_OMEGA_SBX_REAP_ID"];
const capability = (code: string): SocietyCapabilityCode => ({ toolName: "probe", description: "probe", inputSchema: { type: "object" }, code, tests: [] });

/**
 * A `spawn` seam: records every built command and answers it without starting a process. The sandbox's question to
 * its `node` (a `-e` script) gets `probe`, as a node of that version would answer; any other command gets `"ran"`.
 */
function recording(spawned: SandboxRunCommand[], probe: SandboxCommandResult): (command: SandboxRunCommand) => Promise<SandboxCommandResult> {
  return async (command) => {
    spawned.push(command);
    return command.args?.includes("-e") === true ? probe : { exitCode: 0, stdout: '"ran"', stderr: "", timedOut: false };
  };
}
const answers = (version: string, refusesNetwork: boolean): SandboxCommandResult =>
  ({ exitCode: 0, stdout: JSON.stringify([version, refusesNetwork]), stderr: "", timedOut: false });

/** The entries of one seatbelt block: the lines after `head` up to its closing `)`. */
function block(profile: string, head: string): string[] {
  const lines = profile.split("\n");
  const start = lines.indexOf(head);
  return start < 0 ? [] : lines.slice(start + 1, lines.indexOf(")", start)).map((line) => line.trim());
}

let scratch: string;
let home: string;
let root: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "soc-n2b-")));
  home = path.join(scratch, "home");
  root = path.join(scratch, "root");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("the share-tools sandbox (SOC-N2-b)", () => {
  it("protects chat's documented home credential list plus .netrc, .docker and the other stores", () => {
    for (const entry of [...CHAT_HOME_SECRET_DIRS, ".aws", ".ssh", ".config/gcloud", ".netrc", ".docker"]) {
      expect(SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS).toContain(entry);
    }
  });

  it.runIf(process.platform === "darwin")("on macOS the kernel layer names every protected path and turns the network off", async () => {
    const found = await societyShareToolsSandbox({ root, home, nodePermission: false }).confinement();
    expect(found).toMatchObject({ kernel: "macos-seatbelt", reads: "all-but-protected", network: "off" });
    expect(found.protectedHomePaths).toEqual(SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS.map((entry) => path.join(home, entry)));
    expect(found.nodePermission).toBeUndefined();
  }, 60_000);

  it("builds the macOS command: seatbelt denying every protected path and the network, then node reading only its folder", async () => {
    const spawned: SandboxRunCommand[] = [];
    const sandbox = societyShareToolsSandbox({ root, home, platform: "darwin", hasExecutable: () => true, spawn: recording(spawned, answers("26.4.0", true)) });
    expect(await sandbox.confinement()).toMatchObject({ kernel: "macos-seatbelt", reads: "sandbox-dir", network: "off" });
    await sandbox.run({ command: "node", args: ["tool.mjs"] });

    expect(spawned).toHaveLength(2);
    for (const built of spawned) {
      expect(built.command).toBe(MACOS_SEATBELT_EXECUTABLE);
      expect(built.args?.[0]).toBe("-p");
      const profile = String(built.args?.[1]);
      const secretDeny = block(profile, "(deny file-read-data file-write*");
      for (const entry of SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS) {
        expect(secretDeny).toContain(`(subpath "${path.join(home, entry)}")`);
      }
      // Seatbelt is last-match-wins: the network rule is the profile's last line, so no earlier allow can undo it.
      expect(profile.trimEnd().split("\n").at(-1)).toBe(SOCIETY_SHARE_TOOLS_SEATBELT_NETWORK_RULE);
      expect(SOCIETY_SHARE_TOOLS_SEATBELT_NETWORK_RULE).toBe("(deny network*)");
      expect(built.args?.slice(2, 5)).toEqual(["node", "--permission", `--allow-fs-read=${root}`]);
      expect(built.args).not.toContain("--allow-net");
    }
    expect(spawned[1]?.args?.slice(5)).toEqual(["tool.mjs"]);
  });

  it("Node's permission model alone (no kernel, as on Linux) confines reads to the sandbox folder", async () => {
    const warnings: string[] = [];
    const sandbox = societyShareToolsSandbox({ root, home, platform: "linux", warn: (message) => warnings.push(message) });
    const found = await sandbox.confinement();
    expect(found).toMatchObject({ kernel: "none", reads: "sandbox-dir", protectedHomePaths: [] });
    expect(found.kernelReason).toContain('platform "linux"');
    expect(found.nodePermission?.version).toBe(process.versions.node);
    // This host's node: Node 25 and later know --allow-net, so the permission model refuses the network.
    const refuses = process.allowedNodeEnvironmentFlags.has("--allow-net");
    expect(found.network).toBe(refuses ? "off" : "on");
    expect(found.summary).toContain(refuses ? "has no network" : "HAS network");
    expect(found.summary).toContain("Node's permission model; no kernel confinement on this platform");
    // Control: a file in its own folder is read; a host that leaves the network on says so once.
    await sandbox.writeFile("fixture.txt", "inside the sandbox");
    const runner = createSandboxCapabilityRunner(sandbox);
    expect(await runner.run(capability(OWN_FILE), { file: "fixture.txt" })).toBe("inside the sandbox");
    expect(await runner.run(capability(CONSTANT), {})).toBe("ran");
    expect(warnings).toEqual(refuses ? [] : [found.summary]);
  }, 60_000);

  it("Node layer: network off on a node that knows --allow-net; on an older one, network on and one warning", async () => {
    const newer: SandboxRunCommand[] = [];
    const quiet: string[] = [];
    const node26 = societyShareToolsSandbox({ root, home, platform: "linux", warn: (message) => quiet.push(message), spawn: recording(newer, answers("26.4.0", true)) });
    expect(await node26.confinement()).toMatchObject({ kernel: "none", reads: "sandbox-dir", network: "off", nodePermission: { version: "26.4.0", refusesNetwork: true } });
    await node26.run({ command: "node", args: ["a.mjs"] });
    expect(newer.at(-1)).toMatchObject({ command: "node", args: ["--permission", `--allow-fs-read=${root}`, "a.mjs"] });
    expect(quiet).toEqual([]);

    const older: SandboxRunCommand[] = [];
    const warnings: string[] = [];
    const node24 = societyShareToolsSandbox({ root, home, platform: "linux", warn: (message) => warnings.push(message), spawn: recording(older, answers("24.11.0", false)) });
    const found = await node24.confinement();
    expect(found).toMatchObject({ kernel: "none", reads: "sandbox-dir", network: "on", nodePermission: { version: "24.11.0", refusesNetwork: false } });
    await node24.run({ command: "node", args: ["a.mjs"] });
    await node24.run({ command: "node", args: ["b.mjs"] });
    expect(warnings).toEqual([found.summary]);
    expect(warnings[0]).toContain("HAS network");
    expect(older.at(-1)).toMatchObject({ command: "node", args: ["--permission", `--allow-fs-read=${root}`, "b.mjs"] });

    // On macOS the kernel's network rule alone turns the network off, whatever the node: no warning.
    const kernelOnly: string[] = [];
    const seatbelt24 = societyShareToolsSandbox({ root, home, platform: "darwin", hasExecutable: () => true, warn: (message) => kernelOnly.push(message), spawn: recording([], answers("24.11.0", false)) });
    expect(await seatbelt24.confinement()).toMatchObject({ kernel: "macos-seatbelt", reads: "sandbox-dir", network: "off", nodePermission: { version: "24.11.0", refusesNetwork: false } });
    await seatbelt24.run({ command: "node", args: ["a.mjs"] });
    expect(kernelOnly).toEqual([]);
  });

  it("on Linux no kernel layer is claimed, even where core's Landlock is available: it confines writes only and is not applied", async () => {
    const spawned: SandboxRunCommand[] = [];
    const node24 = societyShareToolsSandbox({ root, home, platform: "linux", hasExecutable: () => true, warn: () => {}, spawn: recording(spawned, answers("24.11.0", false)) });
    const found = await node24.confinement();
    expect(found).toMatchObject({ kernel: "none", reads: "sandbox-dir", network: "on", protectedHomePaths: [] });
    expect(found.kernelReason).toContain("macOS (seatbelt) only");
    await node24.run({ command: "node", args: ["a.mjs"] });
    expect(spawned.at(-1)).toMatchObject({ command: "node", args: ["--permission", `--allow-fs-read=${root}`, "a.mjs"] });

    const bare = societyShareToolsSandbox({ root, home, platform: "linux", hasExecutable: () => true, nodePermission: false });
    expect(await bare.confinement()).toMatchObject({ kernel: "none", reads: "unconfined" });
    await expect(bare.run({ command: "node", args: ["a.mjs"] })).rejects.toThrow(/Refused to run a team member's tool code/);
  });

  it("on macOS a quote or backslash in home disables seatbelt and older Node reports HAS network", async () => {
    for (const suffix of ['"quoted', "\\backslash"]) {
      const spawned: SandboxRunCommand[] = [];
      const sandbox = societyShareToolsSandbox({ root, home: `${home}${suffix}`, platform: "darwin",
        hasExecutable: () => true, spawn: recording(spawned, answers("24.11.0", false)) });
      const found = await sandbox.confinement();
      expect(found).toMatchObject({ kernel: "none", reads: "sandbox-dir", network: "on", protectedHomePaths: [],
        nodePermission: { version: "24.11.0", refusesNetwork: false } });
      expect(found.kernelReason).toContain("cannot be safely expressed");
      expect(found.summary).toContain("HAS network");
      expect(found.summary).not.toContain("has no network");
      expect(spawned[0]).toMatchObject({ command: "node", args: ["--permission", `--allow-fs-read=${root}`, "-e", expect.any(String)] });
    }
  });

  it("fails closed: where nothing confines reads, the code does not run", async () => {
    const sandbox = societyShareToolsSandbox({ root, home, platform: "linux", nodePermission: false });
    expect(await sandbox.confinement()).toMatchObject({ kernel: "none", reads: "unconfined" });
    await expect(createSandboxCapabilityRunner(sandbox).run(capability(CONSTANT), {})).rejects.toThrow(/Refused to run a team member's tool code/);

    // A node without the permission model (older than 22.13: --permission is an unknown flag): only the question ran.
    const spawned: SandboxRunCommand[] = [];
    const old = societyShareToolsSandbox({ root, home, platform: "linux", spawn: recording(spawned, { exitCode: 9, stdout: "", stderr: "bad option: --permission", timedOut: false }) });
    await expect(old.run({ command: "node", args: ["tool.mjs"] })).rejects.toThrow(/Refused to run a team member's tool code/);
    expect(spawned.length).toBeGreaterThan(0);
    expect(spawned.filter((command) => command.args?.includes("tool.mjs") === true)).toEqual([]);
  }, 60_000);

  it("runs only node <script in its folder>", async () => {
    const sandbox = societyShareToolsSandbox({ root, home });
    for (const command of [
      { command: "bash", args: ["-c", "true"] },
      { command: "node", args: ["-e", "1"] },
      { command: "node", args: ["../outside.mjs"] },
      { command: "node", args: [path.join(root, "x.mjs")] },
      { command: "node", args: ["a.mjs", "b.mjs"] },
    ]) {
      await expect(sandbox.run(command)).rejects.toThrow(/runs only node <script in its folder>/);
    }
  });

  it("on this host, with every layer it has, the code reads a file in its own folder", async () => {
    const sandbox = societyShareToolsSandbox({ root, home });
    const found = await sandbox.confinement();
    expect(found.kernel).toBe(process.platform === "darwin" ? "macos-seatbelt" : "none");
    expect(found.reads).toBe("sandbox-dir");
    await sandbox.writeFile("fixture.txt", "inside the sandbox");
    expect(await createSandboxCapabilityRunner(sandbox).run(capability(OWN_FILE), { file: "fixture.txt" })).toBe("inside the sandbox");
  }, 60_000);

  it("the code gets only PATH, HOME and the temp variables of this process's environment", async () => {
    const sandbox = societyShareToolsSandbox({ root, home });
    const names = await createSandboxCapabilityRunner(sandbox).run(capability(ENV_KEYS), {}) as string[];
    expect(names).toEqual(expect.arrayContaining(["PATH", "OMEGA_FORGE_INPUT"]));
    expect(names.filter((name) => !CODE_ENV_NAMES.includes(name))).toEqual([]);
  }, 60_000);

  it("a run's signal stops the subprocess", async () => {
    const sandbox = societyShareToolsSandbox({ root, home });
    await sandbox.confinement();
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(new Error("stop")), 300);
    await expect(createSandboxCapabilityRunner(sandbox, { timeoutMs: 20_000 }).run(capability(SPIN), {}, { signal: controller.signal })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 30_000);
});
