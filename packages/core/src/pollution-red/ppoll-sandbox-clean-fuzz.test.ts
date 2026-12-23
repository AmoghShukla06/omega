/**
 * PPOLL-SANDBOX, clean prototype: the sandboxes behave exactly as before for every shape a caller can pass. Seeded
 * (mulberry32) requests and options drive LocalSandbox, DockerSandbox (up to its `docker create`, built directly and by
 * `createSandbox`), the `remote` sandbox, the managed runtime and verifier sandboxes, LocalSandboxProvider,
 * ContainerSandboxProvider and the machine provider. Each optional field is absent, own, own but `undefined`, held by a class's
 * prototype (a getter), or held by an `Object.create` base, which the own-field reads still honour. Every outcome
 * (refusals and their messages, what the probe saw, the `docker create` words, what a provider was handed, the callbacks
 * that ran) is normalised to what does not depend on the host (host variables, the temp folder a host gives a private
 * temp directory, paths) and hashed into one SHA-256 per family. The digests were
 * printed by this file at 706c56c75 (P-POLL B2's repair head), before the fix, and are pinned here: a change of behaviour
 * on a clean Object.prototype changes a digest.
 */
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODE_RUNNING_ENVIRONMENT } from "../sandbox-allowlist-guard.js";
import {
  INHERITED_CWD,
  MACHINE_REF,
  PROBE_NAME,
  REMOTE_PROVIDER,
  RUNNERS,
  createSandboxFixture,
  freshRoot,
  recorder,
  runDockerSandbox,
  type AdapterName,
  type DockerCreateCall,
  type SandboxFixture,
  type ScenarioSetup
} from "./ppoll-sandbox.fixture.js";

/** The digests printed at 706c56c75 (before the fix). */
const DIGESTS: Record<string, string> = {
  // Recorded at R1-CORE-SANDBOX-RECONCILE for LOCAL_SANDBOX_POLICY_CHOICES (below): the same 40 lines at e967f4607f and here.
  // Re-recorded for fisbx-allowlist2 (fi-security B4): the probe is run by absolute path under a `commandAllowlist` rule for its base
  // name, which no longer matches a path-qualified program outside the fixed PATH. Exactly 13 of the 40 lines changed, each from
  // "ran / another gate's refusal" to "Sandbox command is not in commandAllowlist: <root>/ppoll-probe.sh"; none for another reason.
  LocalSandbox: "79d2d827a75b9185c0cc229fedb117a8b72a984b0883f0eaf0041b35c5ef0574",
  // Re-recorded when host values left the `docker create` arguments. Exactly 5 of the 40 lines changed, each only in how a host
  // value travels: `--env FUZZ_HOST_VARIABLE=fuzz-host-value` is now a bare `--env FUZZ_HOST_VARIABLE`, and the names that steer
  // the Docker CLI go in an `--env-file`. The test after this family holds what a digest cannot say about those values.
  DockerSandbox: "0864c898eed5814594a90e8b6dc395dcdfcc26769088c9207b585a7aea70d39f",
  ManagedRuntimeSandbox: "ec505d54aefb43a8ac436a23f331fde2f6cb4c81d895135f14de6ce2bd19fb9e",
  ManagedVerifierSandbox: "43d80fbc8d5a39259c4e7fa8a1be825a5b28dab1540eb0968e2d7743f21e4d22",
  LocalSandboxProvider: "5cb8b3ea7dcbbddec0ab537e74ecd5f459f221833b86661eaaac41224ca208c3",
  ContainerSandboxProvider: "ee6f38052d3ed3978dabcddf9898143feaba15e0fb471c52f8396ceb5c94e5cb",
  MachineExecSandboxProvider: "325785c22881c4cfd10e0a9754439a33dfc16e399a0fc5a37417f40373fa3414",
  RemoteSandbox: "59d6d46c70981781f589c277f7093ca67da18fccc454826f20e9b067e5015255",
  // Re-recorded when `createSandbox` began to count policy fields a class or a base object holds. Exactly 9 of the 40 lines
  // changed: 4 now refuse by an inherited `commandDenylist`, 4 pass an inherited `env`, 1 uses an inherited `network`.
  createSandbox: "2563c9789fd3d7757b46f7f84188105d3f806f4ff8e91e76d3593d7fc042bfa7"
};
const CASES_PER_FAMILY = 40;

const FUZZ_HOST = ["FUZZ", "HOST", "VARIABLE"].join("_");
let fixture: SandboxFixture;
/**
 * Host variables that run code (`LD_LIBRARY_PATH` on a hosted CI runner) are set aside for this file: a policy with
 * `inheritEnv` and a `commandAllowlist` refuses them by name, so with one set the digests would depend on the host. That
 * rule judges PATH and HOME apart, and Docker is found on PATH, so both stay.
 */
const setAside: Record<string, string> = {};
beforeAll(async () => {
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key === "PATH" || key === "HOME" || !CODE_RUNNING_ENVIRONMENT.test(key)) continue;
    setAside[key] = value;
    delete process.env[key];
  }
  fixture = await createSandboxFixture();
  process.env[FUZZ_HOST] = "fuzz-host-value";
});
afterAll(async () => {
  delete process.env[FUZZ_HOST];
  Object.assign(process.env, setAside);
  await fixture?.cleanup();
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

type Holding = "absent" | "own" | "undefined" | "class" | "base";
const HOLDINGS: readonly Holding[] = ["absent", "absent", "own", "own", "undefined", "class", "base"];

/**
 * An object holding `required` as its own fields and each optional field as `holding` says: own, own but undefined, by
 * a getter on a class-like prototype, or by an `Object.create` base below it. Built fresh for every run.
 */
function shaped(required: Record<string, unknown>, optional: Record<string, { readonly holding: Holding; readonly value: () => unknown }>): () => object {
  return () => {
    const base: Record<string, unknown> = {};
    const classLike = Object.create(base) as Record<string, unknown>;
    let usesChain = false;
    const target: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(optional)) {
      if (field.holding === "own") target[key] = field.value();
      else if (field.holding === "undefined") target[key] = undefined;
      else if (field.holding === "base") {
        base[key] = field.value();
        usesChain = true;
      } else if (field.holding === "class") {
        const value = field.value();
        Object.defineProperty(classLike, key, { get: () => value, enumerable: false, configurable: true });
        usesChain = true;
      }
    }
    const out = usesChain ? (Object.create(classLike) as Record<string, unknown>) : ({} as Record<string, unknown>);
    Object.assign(out, required, target);
    return out;
  };
}

type Choices = Record<string, readonly (() => unknown)[]>;
/** Mostly held, in every way: for a field without which the adapter refuses the request (so most runs go further). */
const MOSTLY_HELD: readonly Holding[] = ["own", "own", "own", "class", "base", "absent", "undefined"];
function draw(rand: () => number, choices: Choices, holdings: Readonly<Record<string, readonly Holding[]>> = {}): Record<string, { holding: Holding; value: () => unknown }> {
  const out: Record<string, { holding: Holding; value: () => unknown }> = {};
  for (const [key, values] of Object.entries(choices)) out[key] = { holding: pick(rand, holdings[key] ?? HOLDINGS), value: pick(rand, values) };
  return out;
}
const describeDraw = (drawn: Record<string, { holding: Holding }>): string =>
  Object.entries(drawn).filter(([, field]) => field.holding !== "absent").map(([key, field]) => `${key}:${field.holding}`).join(",");

const quietSignal = (): AbortSignal => new AbortController().signal;
const COMMAND_CHOICES: Choices = {
  args: [() => ["a"], () => ["b", "c"]],
  cwd: [() => ".", () => INHERITED_CWD],
  env: [() => ({ FUZZ_COMMAND: "1" }), () => ({ FUZZ_COMMAND: "2", FUZZ_OTHER: "x" })],
  stdin: [() => "", () => "fuzz-stdin"],
  timeoutMs: [() => 0, () => 20_000],
  signal: [quietSignal],
  onStdoutChunk: [() => recorder("stdout observer")],
  onStderrChunk: [() => recorder("stderr observer")]
};
const LOCAL_POLICY_CHOICES: Choices = {
  env: [() => ({ FUZZ_POLICY: "p" })],
  inheritEnv: [() => true, () => false],
  secretEnv: [() => [FUZZ_HOST], () => ["FUZZ_UNSET_VARIABLE"]],
  commandAllowlist: [() => [PROBE_NAME], () => ["fuzz-other-program"]],
  commandDenylist: [() => ["fuzz-other-program"], () => [PROBE_NAME]],
  timeoutMs: [() => 0, () => 25_000],
  tempDirectory: [() => "shared", () => "private"],
  commandApproval: [() => ({ deny: ["*ppoll-probe*"] }), () => ({ requireApprovalFor: ["*ppoll-probe*"] }), () => ({})],
  commandApprover: [() => () => true, () => () => false],
  antiLeak: [() => ({ forbiddenCommandTokens: ["fuzz-nothing"] }), () => ({ forbiddenCommandTokens: ["ppoll-probe"] }), () => ({ readOnlyPaths: [INHERITED_CWD] })],
  network: [() => "none"],
  egressAllowlist: [() => ["fuzz.invalid"]],
  provider: [() => "fuzz-provider"]
};
const DOCKER_POLICY_CHOICES: Choices = {
  ...LOCAL_POLICY_CHOICES,
  network: [() => "none", () => "full"],
  memory: [() => "64m", () => "1g"],
  cpus: [() => 0.5, () => 2],
  containerWorkspaceRoot: [() => "/fuzz-workspace", () => "/workspace"]
};
delete (DOCKER_POLICY_CHOICES as Record<string, unknown>)["tempDirectory"];
/**
 * LocalSandbox's own draws (R1-CORE-SANDBOX-RECONCILE, lead ruling 295, L05-F01): a local sandbox now enforces `network`,
 * so `"none"` runs the probe on macOS and is refused where the host cannot hold it, and an `egressAllowlist` with any other
 * `network` throws when the sandbox is built. Its draws therefore give `network` only `"full"` (unrestricted on every
 * host, still drawn absent, own, own `undefined`, by a class and by a base) and leave `egressAllowlist` out. Their reads
 * stay covered by ppoll-sandbox.test.ts, and what they enforce by sandbox-network-local.test.ts. DockerSandbox keeps the
 * table above unchanged.
 */
const LOCAL_SANDBOX_POLICY_CHOICES: Choices = Object.fromEntries(
  Object.entries({ ...LOCAL_POLICY_CHOICES, network: [() => "full"] }).filter(([field]) => field !== "egressAllowlist")
);
const MANAGED_OPTION_CHOICES: Choices = {
  defaultTimeoutMs: [() => 15_000, () => 45_000],
  maxOutputBytes: [() => 4096, () => 65_536],
  envPassthrough: [() => [FUZZ_HOST], () => []],
  signal: [quietSignal],
  onExecOutput: [() => recorder("exec output sink")],
  broker: [() => async () => undefined, () => async () => {
    throw new Error("fuzz broker refused");
  }]
};
const EXEC_INPUT_CHOICES: Choices = {
  args: [() => ["a"], () => ["b", "c"]],
  cwd: [() => ".", () => INHERITED_CWD],
  env: [() => ({ FUZZ_COMMAND: "1" })],
  envPassthrough: [() => [FUZZ_HOST], () => ["FUZZ_UNSET_VARIABLE"]],
  stdin: [() => "", () => "fuzz-stdin"],
  // 8 bytes cut the probe's first line ("argv:..."), so a cut output names no host path.
  maxOutputBytes: [() => 8, () => 1_000_000],
  timeoutMs: [() => 20_000],
  signal: [quietSignal]
};
const CONTAINER_INPUT_CHOICES: Choices = {
  ...EXEC_INPUT_CHOICES,
  network: [() => "none", () => "bridge"],
  extraRunArgs: [() => ["--read-only"]]
};
const CONTAINER_CONFIG_CHOICES: Choices = {
  network: [() => "none", () => "bridge"],
  image: [() => "fuzz-image:1"],
  memory: [() => "128m"],
  cpus: [() => "0.5"],
  pidsLimit: [() => 32, () => 0],
  readOnlyRootfs: [() => false, () => true],
  tmpfsSize: [() => "16m"],
  capDropAll: [() => false, () => true],
  noNewPrivileges: [() => false, () => true],
  user: [() => "1234:1234", () => null],
  defaultTimeoutMs: [() => 20_000],
  maxOutputBytes: [() => 4, () => 1_000_000]
};
const PROVIDER_CONFIG_CHOICES: Choices = {
  defaultTimeoutMs: [() => 20_000],
  maxOutputBytes: [() => 8, () => 1_000_000]
};
const WORKSPACE_SPEC_CHOICES: Choices = {
  label: [() => "fuzz-label"],
  prefix: [() => "fuzz-prefix-", () => "omega-sbx-"],
  files: [() => ({ "fuzz.txt": "fuzz" })],
  ownershipScope: [() => "fuzz-scope"]
};

const MACHINE_OPTION_CHOICES: Choices = {
  defaultTimeoutMs: [() => 20_000],
  maxOutputBytes: [() => 8, () => 1_000_000],
  maxArtifactBytes: [() => 1024]
};
/** The machine handle beyond its own `providerRef`: a `state` makes it a record (a destroyed one is refused). */
const MACHINE_HANDLE_CHOICES: Choices = {
  state: [() => "running", () => "running", () => "running", () => "terminated"],
  machineId: [() => "fuzz-machine"]
};
const REMOTE_POLICY_CHOICES: Choices = {
  provider: [() => REMOTE_PROVIDER, () => REMOTE_PROVIDER, () => REMOTE_PROVIDER, () => "fuzz-unregistered-provider"],
  timeoutMs: [() => 0, () => 25_000],
  commandAllowlist: [() => [PROBE_NAME], () => ["fuzz-other-program"]],
  commandDenylist: [() => ["fuzz-other-program"], () => [PROBE_NAME]],
  env: [() => ({ FUZZ_POLICY: "p" })],
  image: [() => "fuzz-image:1"]
};
/** A `docker` policy as `createSandbox` takes it: `image` and `root` held in every way, or not at all. */
const FACTORY_POLICY_CHOICES: Choices = {
  image: [() => "ppoll-unused:test", () => "fuzz-image:1"],
  root: [freshRoot],
  timeoutMs: [() => 0, () => 25_000],
  network: [() => "none", () => "full"],
  commandDenylist: [() => ["fuzz-other-program"], () => [PROBE_NAME]],
  env: [() => ({ FUZZ_POLICY: "p" })]
};

/** Host-independent text: host variables, paths and the current directory are left out or named. */
function hostFree(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .split("\n")
      .filter((line) => !line.startsWith("env:") || /^env:(?:FUZZ_|PPOLL_)/u.test(line))
      .join("\n")
      .split(process.cwd()).join("<cwd>")
      .replace(/fuzz-prefix-[A-Za-z0-9]{6}/gu, "fuzz-prefix-<minted>");
  }
  if (Array.isArray(value)) {
    // `docker create` words: a host variable's `--env NAME` (inheritEnv) becomes one `--env <host variables>`, and the env
    // file's path, whose folder has a random name, becomes `<env file>`.
    const words: unknown[] = [];
    let hostVariables = false;
    for (let index = 0; index < value.length; index += 1) {
      const word = value[index];
      const next = value[index + 1];
      if (word === "--env" && typeof next === "string" && !/^(?:FUZZ_|PPOLL_|HOME=\/tmp$)/u.test(next)) {
        if (!hostVariables) words.push("--env", "<host variables>");
        hostVariables = true;
        index += 1;
        continue;
      }
      words.push(value[index - 1] === "--env-file" ? envFileName(word) : hostFree(word));
    }
    return words;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hostFree(item)]));
  }
  return value;
}

/** `<env file>` for the path DockerSandbox mints (24 random hex digits); any other path stays as it is and changes the digest. */
function envFileName(word: unknown): unknown {
  return typeof word === "string" && /[\\/]omega-docker-env-[0-9a-f]{24}[\\/]env$/u.test(word) ? "<env file>" : hostFree(word);
}

function digestOf(lines: readonly string[]): string {
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}
function check(family: string, lines: readonly string[]): void {
  const digest = digestOf(lines);
  const dump = process.env["PPSB_FUZZ_DUMP"];
  if (dump !== undefined) writeFileSync(path.join(dump, `${family}.jsonl`), `${lines.join("\n")}\n`);
  if (DIGESTS[family] === "RECORD") console.log(`DIGEST ${family} ${digest} (${lines.length} lines)`);
  else expect(digest, `${family} (${lines.length} lines)`).toBe(DIGESTS[family]);
}

function dockerOnPath(): boolean {
  return (process.env["PATH"] ?? "").split(path.delimiter).some((entry) => {
    try {
      accessSync(path.join(entry, "docker"), fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

async function family(adapter: AdapterName, seed: number, setupFor: (rand: () => number) => { readonly label: string; readonly setup: ScenarioSetup }): Promise<void> {
  const rand = mulberry32(seed);
  const lines: string[] = [];
  for (let index = 0; index < CASES_PER_FAMILY; index += 1) {
    const { label, setup } = setupFor(rand);
    const outcome = await RUNNERS[adapter](fixture, setup);
    lines.push(JSON.stringify({ index, label, outcome: hostFree(outcome) }));
  }
  check(adapter, lines);
}

/** One DockerSandbox case: the digest and the host-value test below draw the same 40. */
function dockerCase(rand: () => number): { readonly label: string; readonly setup: ScenarioSetup } {
  const command = draw(rand, COMMAND_CHOICES);
  const policy = draw(rand, DOCKER_POLICY_CHOICES);
  return {
    label: `command[${describeDraw(command)}] policy[${describeDraw(policy)}]`,
    setup: { command: shaped({ command: PROBE_NAME }, command), policy: shaped({ mode: "docker", image: "ppoll-unused:test", root: "<fresh>" }, policy) }
  };
}
const DOCKER_SEED = 0xd0c;

describe("PPOLL-SANDBOX clean-prototype digests (recorded at 706c56c75)", () => {
  it("LocalSandbox", async () => {
    await family("LocalSandbox", 0x5a1, (rand) => {
      const command = draw(rand, COMMAND_CHOICES);
      const policy = draw(rand, LOCAL_SANDBOX_POLICY_CHOICES);
      return {
        label: `command[${describeDraw(command)}] policy[${describeDraw(policy)}]`,
        setup: { command: shaped({ command: fixture.probe }, command), policy: shaped({ mode: "local", root: fixture.root }, policy) }
      };
    });
  }, 120_000);

  it.skipIf(!dockerOnPath())("DockerSandbox", async () => {
    await family("DockerSandbox", DOCKER_SEED, dockerCase);
  }, 300_000);

  it.skipIf(!dockerOnPath())("DockerSandbox: a host value is never in the docker arguments, only its name, and the env file is private and removed", async () => {
    // One value the Docker CLI's environment carries (FUZZ_HOST) and one that steers the CLI, so it goes in the env file.
    const steering = "DOCKER_FUZZ_HOST_VARIABLE";
    const steeringValue = "fuzz-docker-host-value";
    const hostValue = process.env[FUZZ_HOST]!;
    // The only values the arguments may hold are those the sandbox, the policy or the call gave.
    const given = new Set(["HOME=/tmp", "FUZZ_POLICY=p", "FUZZ_COMMAND=1", "FUZZ_COMMAND=2", "FUZZ_OTHER=x"]);
    process.env[steering] = steeringValue;
    const calls: { readonly label: string; readonly call: DockerCreateCall }[] = [];
    try {
      const rand = mulberry32(DOCKER_SEED);
      for (let index = 0; index < CASES_PER_FAMILY; index += 1) {
        const { label, setup } = dockerCase(rand);
        await runDockerSandbox(fixture, setup, false, (call) => calls.push({ label: `case ${index}: ${label}`, call }));
      }
    } finally {
      delete process.env[steering];
    }
    let named = 0;
    let files = 0;
    for (const { label, call } of calls) {
      expect(call.args.filter((arg) => arg.includes(hostValue) || arg.includes(steeringValue)), label).toEqual([]);
      const entries = call.args.flatMap((arg, index) => (call.args[index - 1] === "--env" ? [arg] : []));
      expect(entries.filter((entry) => entry.includes("=") && !given.has(entry)), label).toEqual([]);
      if (entries.includes(FUZZ_HOST)) {
        named += 1;
        expect(call.env[FUZZ_HOST], label).toBe(hostValue);
      }
      if (call.envFile === undefined) continue;
      files += 1;
      expect(call.envFile.text.split("\n"), label).toContain(`${steering}=${steeringValue}`);
      expect({ file: call.envFile.mode, folder: call.envFile.directoryMode }, label).toEqual({ file: 0o600, folder: 0o700 });
      expect(existsSync(path.dirname(call.envFile.path)), label).toBe(false);
    }
    // The draw reaches both ways a host value travels, so none of the checks above is empty.
    expect(named).toBeGreaterThan(0);
    expect(files).toBeGreaterThan(0);
  }, 300_000);

  it("ManagedRuntimeSandbox", async () => {
    await family("ManagedRuntimeSandbox", 0x3a9, (rand) => {
      const command = draw(rand, COMMAND_CHOICES);
      const options = draw(rand, MANAGED_OPTION_CHOICES);
      return {
        label: `command[${describeDraw(command)}] options[${describeDraw(options)}]`,
        setup: { command: shaped({ command: fixture.probe }, command), options: shaped({}, options) }
      };
    });
  });

  it("ManagedVerifierSandbox", async () => {
    await family("ManagedVerifierSandbox", 0x7e4, (rand) => {
      const command = draw(rand, COMMAND_CHOICES);
      const options = draw(rand, MANAGED_OPTION_CHOICES);
      const attempt = draw(rand, { signal: [quietSignal] });
      return {
        label: `command[${describeDraw(command)}] options[${describeDraw(options)}] attempt[${describeDraw(attempt)}]`,
        setup: { command: shaped({ command: "./ppoll-probe.sh" }, command), options: shaped({}, options), attemptOptions: shaped({}, attempt) }
      };
    });
  });

  it("LocalSandboxProvider", async () => {
    await family("LocalSandboxProvider", 0x9b2, (rand) => {
      const input = draw(rand, EXEC_INPUT_CHOICES);
      const config = draw(rand, PROVIDER_CONFIG_CHOICES);
      const spec = draw(rand, WORKSPACE_SPEC_CHOICES);
      return {
        label: `input[${describeDraw(input)}] config[${describeDraw(config)}] spec[${describeDraw(spec)}]`,
        setup: { input: shaped({}, input), config: shaped({ baseDir: fixture.providerBase }, config), spec: shaped({}, spec) }
      };
    });
  }, 120_000);

  it("ContainerSandboxProvider", async () => {
    await family("ContainerSandboxProvider", 0xc0c, (rand) => {
      const input = draw(rand, CONTAINER_INPUT_CHOICES);
      const config = draw(rand, CONTAINER_CONFIG_CHOICES);
      const spec = draw(rand, WORKSPACE_SPEC_CHOICES);
      return {
        label: `input[${describeDraw(input)}] config[${describeDraw(config)}] spec[${describeDraw(spec)}]`,
        setup: {
          input: shaped({}, input),
          config: shaped({ baseDir: fixture.containerBase, binaryPath: fixture.runtime }, config),
          spec: shaped({}, spec)
        }
      };
    });
  }, 120_000);

  it("MachineExecSandboxProvider", async () => {
    await family("MachineExecSandboxProvider", 0x3ac, (rand) => {
      const input = draw(rand, EXEC_INPUT_CHOICES);
      const options = draw(rand, MACHINE_OPTION_CHOICES);
      const spec = draw(rand, WORKSPACE_SPEC_CHOICES);
      const machine = draw(rand, MACHINE_HANDLE_CHOICES);
      return {
        label: `input[${describeDraw(input)}] options[${describeDraw(options)}] spec[${describeDraw(spec)}] machine[${describeDraw(machine)}]`,
        setup: {
          input: shaped({}, input),
          options: shaped({ dockerBinary: fixture.machineRuntime }, options),
          spec: shaped({}, spec),
          machine: shaped({ providerRef: MACHINE_REF }, machine)
        } as ScenarioSetup
      };
    });
  }, 120_000);

  it("RemoteSandbox", async () => {
    await family("RemoteSandbox", 0x5e7, (rand) => {
      const command = draw(rand, COMMAND_CHOICES);
      const policy = draw(rand, REMOTE_POLICY_CHOICES, { provider: MOSTLY_HELD });
      return {
        label: `command[${describeDraw(command)}] policy[${describeDraw(policy)}]`,
        setup: { command: shaped({ command: PROBE_NAME }, command), policy: shaped({ mode: "remote" }, policy) }
      };
    });
  });

  it.skipIf(!dockerOnPath())("createSandbox", async () => {
    await family("createSandbox", 0xfac, (rand) => {
      const policy = draw(rand, FACTORY_POLICY_CHOICES, { image: MOSTLY_HELD, root: MOSTLY_HELD });
      return {
        label: `policy[${describeDraw(policy)}]`,
        setup: { command: { command: PROBE_NAME }, policy: shaped({ mode: "docker" }, policy) }
      };
    });
  }, 300_000);
});
