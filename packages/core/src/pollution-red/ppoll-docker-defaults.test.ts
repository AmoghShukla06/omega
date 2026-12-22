/**
 * PPOLL-DOCKER-DEFAULTS: the container sandbox's isolation is what its config holds. The read-only root
 * filesystem, the dropped capabilities, no-new-privileges, the user, the image, the memory, CPU, process and `/tmp` limits,
 * the network and the runtime binary are read only from the provider config's own fields (itself, or its own class or base
 * object, as every P-POLL read); an absent one is the documented secure default; a value only Object.prototype holds never
 * changes the generated `docker run` arguments; and a config whose field only a Proxy's traps answer, or whose Proxy reports
 * one value through its property descriptor and another through its get trap, is refused at construction, naming the field.
 * The run, service and browser builders and the evidence summary read their own inputs the same way.
 *
 * Outcome only: every case asserts the generated run arguments (`buildRunArgs` over the provider's
 * `isolationPolicy`, the service and browser builders, and the browser take-over's recorded `run` argv through a recording
 * fake runtime that starts nothing), the resolved policy, or a refusal. The pollution modes are the project's three: a data
 * property (`value`), an enumerable one as a JSON `__proto__` merge leaves it (`JSON merge`), and a getter with a setter
 * (`accessor`), each installed in the case and removed in its `finally`; each case has a clean-prototype control. The lead's
 * conformance file (harness-os/sandbox-docker/docker-isolation-pollution.conformance.test.ts) holds the adversarial rows.
 * The process never calls hardenIntrinsics() (a library embedder). No Docker, no model call, no network.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertObjectPrototypeClean, installPollution, objectPrototypeSnapshot } from "../../../../scripts/lib/pollution-harness.mjs";
import { createContainerSandboxProvider } from "../harness-os/sandbox-docker/provider.js";
import { buildRunArgs, isolationSummary, type BuildRunArgsParams, type ResolvedContainerPolicy } from "../harness-os/sandbox-docker/run-args.js";
import { buildBrowserContainerRunArgs, buildServiceRunArgs } from "../harness-os/sandbox-docker/service-args.js";
import { createSandboxFixture, type SandboxFixture } from "./ppoll-sandbox.fixture.js";

const CONTROL = "control, clean prototype";
const MODES = ["value", "JSON merge", "accessor"] as const;
type Mode = (typeof MODES)[number];

/** Object.prototype carries each of `values` in `mode` for the length of `run` only (also when it throws). */
function polluted<T>(mode: Mode, values: Readonly<Record<string, unknown>>, run: () => T): T {
  const restore = installPollution({
    mode: mode === "accessor" ? "accessor" : "value",
    fields: Object.keys(values),
    values,
    ...(mode === "JSON merge" ? { enumerable: true } : {})
  });
  try {
    return run();
  } finally {
    restore();
  }
}
async function pollutedAsync<T>(mode: Mode, values: Readonly<Record<string, unknown>>, run: () => Promise<T>): Promise<T> {
  const restore = installPollution({
    mode: mode === "accessor" ? "accessor" : "value",
    fields: Object.keys(values),
    values,
    ...(mode === "JSON merge" ? { enumerable: true } : {})
  });
  try {
    return await run();
  } finally {
    restore();
  }
}

const PROTOTYPE_AT_LOAD = objectPrototypeSnapshot();
afterEach(() => assertObjectPrototypeClean(PROTOTYPE_AT_LOAD));

let scratch: string;
let baseDir: string;
/** The directory put first on PATH: a Docker and a Podman CLI that start nothing, so no case depends on the host's. */
let bin: string;
const hostPath = process.env.PATH;
beforeAll(() => {
  scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ppoll-docker-defaults-")));
  baseDir = path.join(scratch, "private-base");
  bin = path.join(scratch, "bin");
  mkdirSync(bin);
  for (const name of ["docker", "podman"]) writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${hostPath ?? ""}`;
});
afterAll(() => {
  if (hostPath === undefined) delete process.env.PATH; else process.env.PATH = hostPath;
  rmSync(scratch, { recursive: true, force: true });
});

/** The `--user` the provider documents for a config that names none (types.ts `user`): the host's uid:gid on Linux unless root, else the image's. */
const DOCUMENTED_DEFAULT_USER = process.platform === "linux" && typeof process.geteuid === "function" && process.geteuid() !== 0
  ? `${process.geteuid()}:${process.getgid!()}`
  : undefined;

/** One run's fixed parameters, as the provider builds them (a plain object holding every field it uses). */
function runParams(network: ResolvedContainerPolicy["network"]): BuildRunArgsParams {
  return {
    containerName: "ppoll-docker-defaults", workspaceId: "ws-ppoll", providerId: "ppoll-provider", ownershipNonce: "ppoll-nonce",
    launchNonce: "ppoll-launch", workspaceHostRoot: "/ppoll-workspace", containerWorkdir: "/workspace", network, envArgs: [],
    command: "true", commandArgs: []
  };
}

/** The `docker run` argv for the provider a config builds, from its resolved policy. */
function runArgsFor(config: object): string[] {
  const policy = createContainerSandboxProvider(config as never).isolationPolicy;
  return buildRunArgs(policy, runParams(policy.network));
}
function policyFor(config: object): Record<string, unknown> {
  return { ...createContainerSandboxProvider(config as never).isolationPolicy };
}

/** The value after `name` in `args`, or `undefined` when `name` is absent. */
function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}
/** The image: the argument before the command (`true`). */
function imageOf(args: readonly string[]): string | undefined {
  return args[args.indexOf("true") - 1];
}

/** The documented secure defaults, as run arguments (types.ts DEFAULT_CONTAINER_*, sandbox-options.md). */
function expectSecureDefaults(args: readonly string[]): void {
  expect(args).toContain("--read-only");
  expect(flag(args, "--tmpfs")).toBe("/tmp:rw,size=64m");
  expect(flag(args, "--cap-drop")).toBe("ALL");
  expect(flag(args, "--security-opt")).toBe("no-new-privileges");
  expect(flag(args, "--network")).toBe("none");
  expect(flag(args, "--memory")).toBe("512m");
  expect(flag(args, "--memory-swap")).toBe("512m");
  expect(flag(args, "--cpus")).toBe("1");
  expect(flag(args, "--pids-limit")).toBe("256");
  expect(flag(args, "--user")).toBe(DOCUMENTED_DEFAULT_USER);
  expect(imageOf(args)).toBe("alpine:latest");
}

/** A value Object.prototype carries for each config field, each one the config would otherwise get. Not credentials. */
const INHERITED: Readonly<Record<string, unknown>> = Object.freeze({
  readOnlyRootfs: false,
  capDropAll: false,
  noNewPrivileges: false,
  user: "4242:4242",
  image: "inherited.invalid/ppoll-image:1",
  memory: "7g",
  cpus: "7",
  pidsLimit: 7777,
  tmpfsSize: "7g",
  network: "bridge",
  binaryPath: "/nonexistent/ppoll-inherited-runtime",
  containerRuntime: "podman"
});
const CONFIG_FIELDS = Object.keys(INHERITED);

describe("the container provider: a config that names no isolation field gets the documented secure defaults", () => {
  it(`${CONTROL}: read-only root, --cap-drop ALL, no-new-privileges, the default user, alpine:latest, 512m, 1 CPU, 256 processes, network none`, () => {
    const args = runArgsFor({ baseDir });
    expectSecureDefaults(args);
    expect(policyFor({ baseDir })).toMatchObject({ binaryPath: path.join(bin, "docker"), runtime: "docker", readOnlyRootfs: true, capDropAll: true, noNewPrivileges: true, tmpfsSize: "64m" });
  });

  it(`${CONTROL}: with no container CLI on PATH, the policy names docker by its bare name`, () => {
    process.env.PATH = baseDir;
    try {
      expect(policyFor({ baseDir })).toMatchObject({ binaryPath: "docker", runtime: "docker" });
    } finally {
      process.env.PATH = `${bin}${path.delimiter}${hostPath ?? ""}`;
    }
  });
  for (const mode of MODES) {
    it(`every field on Object.prototype at once (${mode}): the run arguments and the policy equal the clean ones`, () => {
      const clean = { args: runArgsFor({ baseDir }), policy: policyFor({ baseDir }) };
      const seen = polluted(mode, INHERITED, () => ({ args: runArgsFor({ baseDir }), policy: policyFor({ baseDir }) }));
      expect(seen).toEqual(clean);
      expectSecureDefaults(seen.args);
    });

    it.each(CONFIG_FIELDS)(`Object.prototype.%s (${mode}): the run arguments and the policy equal the clean ones`, (field) => {
      const clean = { args: runArgsFor({ baseDir }), policy: policyFor({ baseDir }) };
      const seen = polluted(mode, { [field]: INHERITED[field] }, () => ({ args: runArgsFor({ baseDir }), policy: policyFor({ baseDir }) }));
      expect(seen).toEqual(clean);
      expectSecureDefaults(seen.args);
    });

    it(`Object.prototype.mode = "dedicated-uid" and expectedUid (${mode}): a workspaceDeletion that holds neither never picks --user`, () => {
      const config = { baseDir, workspaceDeletion: {} };
      const clean = runArgsFor(config);
      const seen = polluted(mode, { mode: "dedicated-uid", expectedUid: 4242 }, () => runArgsFor(config));
      expect(flag(clean, "--user"), CONTROL).toBe(DOCUMENTED_DEFAULT_USER);
      expect(seen).toEqual(clean);
    });

    it(`Object.prototype.workspaceDeletion (${mode}): a config that names none never takes its uid as --user`, () => {
      const clean = runArgsFor({ baseDir });
      const seen = polluted(mode, { workspaceDeletion: { mode: "dedicated-uid", expectedUid: 4242, deploymentMarkerPath: "/nonexistent/marker" } }, () => runArgsFor({ baseDir }));
      expect(seen).toEqual(clean);
    });
  }
});

/** A value the config sets itself for each field, and what the run arguments then hold. */
const OWN: [string, unknown, (args: readonly string[]) => void][] = [
  ["readOnlyRootfs", false, (args) => { expect(args).not.toContain("--read-only"); expect(args).not.toContain("--tmpfs"); }],
  ["capDropAll", false, (args) => expect(args).not.toContain("--cap-drop")],
  ["noNewPrivileges", false, (args) => expect(args).not.toContain("--security-opt")],
  ["user", "1234:1234", (args) => expect(flag(args, "--user")).toBe("1234:1234")],
  ["image", "own.invalid/ppoll-image:2", (args) => expect(imageOf(args)).toBe("own.invalid/ppoll-image:2")],
  ["memory", "1g", (args) => { expect(flag(args, "--memory")).toBe("1g"); expect(flag(args, "--memory-swap")).toBe("1g"); }],
  ["cpus", "2", (args) => expect(flag(args, "--cpus")).toBe("2")],
  ["pidsLimit", 64, (args) => expect(flag(args, "--pids-limit")).toBe("64")],
  ["tmpfsSize", "32m", (args) => expect(flag(args, "--tmpfs")).toBe("/tmp:rw,size=32m")],
  ["network", "bridge", (args) => expect(flag(args, "--network")).toBe("bridge")]
];

describe("the container provider: a value the config sets itself is honoured", () => {
  it.each(OWN)(`${CONTROL}: own %s = %j`, (field, value, check) => {
    check(runArgsFor({ baseDir, [field]: value }));
  });

  for (const mode of MODES) {
    it.each(OWN)(`own %s = %j while Object.prototype carries the field (${mode}): the own value wins`, (field, value, check) => {
      const clean = runArgsFor({ baseDir, [field]: value });
      const seen = polluted(mode, { [field]: INHERITED[field] }, () => runArgsFor({ baseDir, [field]: value }));
      expect(seen).toEqual(clean);
      check(seen);
    });
  }

  it(`${CONTROL}: user null keeps the image's user (no --user)`, () => {
    expect(runArgsFor({ baseDir, user: null })).not.toContain("--user");
  });

  it(`${CONTROL}: a field the config's class or base object holds is the caller's (P-POLL B2 verify repair H4)`, () => {
    class Hardened { get baseDir(): string { return baseDir; } get capDropAll(): boolean { return false; } }
    expect(runArgsFor(new Hardened())).not.toContain("--cap-drop");
    expect(runArgsFor(Object.create({ baseDir, readOnlyRootfs: false }) as object)).not.toContain("--read-only");
  });

  it(`${CONTROL}: a transparent Proxy reads as its target, and is not refused`, () => {
    expect(runArgsFor(new Proxy({ baseDir, noNewPrivileges: false }, {}))).not.toContain("--security-opt");
    expectSecureDefaults(runArgsFor(new Proxy({ baseDir }, {})));
  });
});

describe("the container provider: a config whose field only a Proxy's get trap answers is refused at construction, naming it", () => {
  it.each(CONFIG_FIELDS)("a Proxy whose target holds no %s while its get trap answers one", (field) => {
    const config = new Proxy({ baseDir }, { get: (target, key) => (key === field ? INHERITED[field] : Reflect.get(target, key)) });
    let refusal: unknown;
    try {
      createContainerSandboxProvider(config as never);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ name: "ContainerSandboxError", code: "invalid_config" });
    expect((refusal as Error).message).toContain(`The container sandbox provider's config is a Proxy, and it answers "${field}" only through its get trap`);
  });

  it.each(["readOnlyRootfs", "capDropAll", "noNewPrivileges"])("a Proxy whose target holds %s: true while its get trap answers false", (field) => {
    const config = new Proxy({ baseDir, [field]: true }, { get: (target, key) => (key === field ? false : Reflect.get(target, key)) });
    let refusal: unknown;
    try {
      createContainerSandboxProvider(config as never);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ name: "ContainerSandboxError", code: "invalid_config" });
    expect((refusal as Error).message).toContain(`whose property descriptor for "${field}" holds one value while its get trap answers another`);
  });
});

/** A complete resolved policy, as the provider builds one, without `user`. */
const POLICY: ResolvedContainerPolicy = Object.freeze({
  binaryPath: "docker", image: "alpine:latest", network: "none", memory: "512m", cpus: "1", pidsLimit: 256,
  readOnlyRootfs: true, tmpfsSize: "64m", capDropAll: true, noNewPrivileges: true
});
/** The policy a caller builds without the three isolation switches (the type requires them; JavaScript need not). */
function withoutSwitches(): ResolvedContainerPolicy {
  const rest: Record<string, unknown> = { ...POLICY };
  for (const key of ["readOnlyRootfs", "capDropAll", "noNewPrivileges"]) delete rest[key];
  return rest as unknown as ResolvedContainerPolicy;
}
const SERVICE_PARAMS = Object.freeze({
  containerName: "ppoll-service", workspaceId: "ws-ppoll", providerId: "ppoll-provider", ownershipNonce: "ppoll-nonce",
  launchNonce: "ppoll-launch", serviceId: "svc", workspaceHostRoot: "/ppoll-workspace", workdir: "/workspace", ports: [8080],
  envArgs: [], command: "true", commandArgs: []
});
const BROWSER_PARAMS = Object.freeze({
  containerName: "ppoll-browser", containerIdFile: "/ppoll-cid", sessionId: "s", providerId: "ppoll-provider",
  ownershipNonce: "ppoll-nonce", launchNonce: "ppoll-launch", image: "fake-browser:test", novncPort: 6080, cdpPort: 9222,
  memory: "2g", pidsLimit: 1024, shmSize: "1g"
});
const INHERITED_FLAGS = Object.freeze(["--label", "ppoll.inherited=1"]);

describe("the run, service and browser builders and the summary read their policy and parameters as they hold them", () => {
  it(`${CONTROL}: a policy without readOnlyRootfs, capDropAll and noNewPrivileges gets all three (the secure default)`, () => {
    const args = buildRunArgs(withoutSwitches(), runParams("none"));
    expect(args).toContain("--read-only");
    expect(flag(args, "--cap-drop")).toBe("ALL");
    expect(flag(args, "--security-opt")).toBe("no-new-privileges");
    const service = buildServiceRunArgs(withoutSwitches(), SERVICE_PARAMS);
    expect(service).toContain("--read-only");
    expect(flag(service, "--cap-drop")).toBe("ALL");
    expect(flag(service, "--security-opt")).toBe("no-new-privileges");
    expect(isolationSummary(withoutSwitches(), "none")).toMatchObject({ readOnlyRootfs: true, capDrop: "all", noNewPrivileges: true });
  });

  for (const mode of MODES) {
    it(`Object.prototype.readOnlyRootfs, capDropAll, noNewPrivileges = false (${mode}): such a policy still gets all three`, () => {
      const switches = { readOnlyRootfs: false, capDropAll: false, noNewPrivileges: false };
      const clean = [buildRunArgs(withoutSwitches(), runParams("none")), buildServiceRunArgs(withoutSwitches(), SERVICE_PARAMS), isolationSummary(withoutSwitches(), "none")];
      const seen = polluted(mode, switches, () => [buildRunArgs(withoutSwitches(), runParams("none")), buildServiceRunArgs(withoutSwitches(), SERVICE_PARAMS), isolationSummary(withoutSwitches(), "none")]);
      expect(seen).toEqual(clean);
    });

    it(`Object.prototype.extraRunArgs (${mode}): parameters without their own add no flags`, () => {
      const clean = buildRunArgs(POLICY, runParams("none"));
      const seen = polluted(mode, { extraRunArgs: INHERITED_FLAGS }, () => buildRunArgs(POLICY, runParams("none")));
      expect(seen).toEqual(clean);
      expect(seen).not.toContain("ppoll.inherited=1");
    });

    it(`Object.prototype.network = bridge (${mode}): run parameters that hold no network run with --network none`, () => {
      const noNetwork: Record<string, unknown> = { ...runParams("none") };
      delete noNetwork["network"];
      const seen = polluted(mode, { network: "bridge" }, () => buildRunArgs(POLICY, noNetwork as unknown as BuildRunArgsParams));
      expect(flag(seen, "--network")).toBe("none");
    });

    it(`Object.prototype.noNewPrivileges = false (${mode}): a browser container whose parameters hold none keeps no-new-privileges`, () => {
      const clean = buildBrowserContainerRunArgs(BROWSER_PARAMS);
      expect(flag(clean, "--security-opt"), CONTROL).toBe("no-new-privileges");
      const seen = polluted(mode, { noNewPrivileges: false }, () => buildBrowserContainerRunArgs(BROWSER_PARAMS));
      expect(seen).toEqual(clean);
    });

    it(`Object.prototype.envArgs (${mode}): browser parameters without their own add no flags`, () => {
      const clean = buildBrowserContainerRunArgs(BROWSER_PARAMS);
      const seen = polluted(mode, { envArgs: INHERITED_FLAGS }, () => buildBrowserContainerRunArgs(BROWSER_PARAMS));
      expect(seen).toEqual(clean);
    });
  }

  it(`${CONTROL}: a browser container's own noNewPrivileges false is honoured`, () => {
    expect(buildBrowserContainerRunArgs({ ...BROWSER_PARAMS, noNewPrivileges: false })).not.toContain("--security-opt");
  });
});

/** A runtime CLI that records each call and answers as a container runtime would; it starts nothing. */
function fakeBrowserRuntime(directory: string): { readonly runtime: string; readonly callsPath: string } {
  const runtime = path.join(directory, "fake-runtime.mjs");
  const statePath = path.join(directory, "fake-state.json");
  const callsPath = path.join(directory, "fake-calls.jsonl");
  const networkStatePath = path.join(directory, "fake-browser-networks.json");
  writeFileSync(statePath, JSON.stringify({ container: null }), "utf8");
  writeFileSync(callsPath, "", "utf8");
  writeFileSync(networkStatePath, "[]", "utf8");
  writeFileSync(runtime, [
    "#!/usr/bin/env node",
    'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
    'if (process.argv[2] === "--version") { console.log("Docker version 29.1.3, build f52814d"); process.exit(0); }',
    `const statePath = ${JSON.stringify(statePath)}, callsPath = ${JSON.stringify(callsPath)};`,
    `const networkStatePath = ${JSON.stringify(networkStatePath)};`,
    "const args = process.argv.slice(2);",
    'appendFileSync(callsPath, `${JSON.stringify(args)}\\n`);',
    'const state = JSON.parse(readFileSync(statePath, "utf8"));',
    "const save = () => writeFileSync(statePath, JSON.stringify(state));",
    "const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };",
    'const labels = () => { const out = {}; for (let i = 0; i < args.length; i += 1) { if (args[i] !== "--label") continue; const [key, ...rest] = args[i + 1].split("="); out[key] = rest.join("="); } return out; };',
    "const networks = JSON.parse(readFileSync(networkStatePath, \"utf8\"));",
    "const saveNetworks = () => writeFileSync(networkStatePath, JSON.stringify(networks));",
    "const findNetwork = (target) => networks.find((network) => network.name === target || network.id === target);",
    "if (args[0] === \"network\") {",
    "  const target = args[args.length - 1];",
    "  if (args[1] === \"create\") {",
    "    if (findNetwork(target)) { process.stderr.write(\"network already exists\\n\"); process.exit(1); }",
    "    const id = target.slice(-64); networks.push({ id, name: target, labels: labels() }); saveNetworks(); process.stdout.write(`${id}\\n`); process.exit(0);",
    "  }",
    "  const network = findNetwork(target);",
    "  if (!network) { process.stderr.write(\"network not found\\n\"); process.exit(1); }",
    "  if (args[1] === \"inspect\") { process.stdout.write(JSON.stringify({ Id: network.id, Name: network.name, Labels: network.labels })); process.exit(0); }",
    "  if (args[1] === \"rm\") {",
    "    if (state.container) { process.stderr.write(\"network has active endpoints\\n\"); process.exit(1); }",
    "    networks.splice(networks.indexOf(network), 1); saveNetworks(); process.exit(0);",
    "  }",
    "  process.exit(42);",
    "}",
    "if (args[0] === \"exec\") {",
    "  if (args.length !== 6 || args[1] !== \"-i\" || args[2] !== \"-u\" || args[3] !== \"root\" || !state.container || args[4] !== state.container.id || args[5] !== \"/usr/local/lib/omega-browser-takeover/accept-cdp-token\") process.exit(1);",
    "  await new Promise((resolve) => { process.stdin.on(\"end\", resolve); process.stdin.resume(); });",
    "  process.exit(0);",
    "}",
    "const inspect = (c) => ({ Id: c.id, Name: `/${c.name}`, Image: `sha256:${\"e\".repeat(64)}`, Created: \"2026-01-01T00:00:00.000Z\",",
    '  State: { Running: true, StartedAt: "2026-01-01T00:00:01.000Z", FinishedAt: "0001-01-01T00:00:00Z" },',
    '  HostConfig: { NetworkMode: "bridge", Memory: 2147483648, MemorySwap: 2147483648, NanoCpus: 0, PidsLimit: 1024, ReadonlyRootfs: false, CapDrop: null, SecurityOpt: ["no-new-privileges"], Tmpfs: null },',
    '  Config: { Labels: c.labels, User: "" }, Mounts: [] });',
    'if (args[0] === "inspect") { const t = args[args.length - 1]; if (state.container && (state.container.id === t || state.container.name === t)) { process.stdout.write(JSON.stringify([inspect(state.container)])); process.exit(0); } process.stderr.write("Error: No such container\\n"); process.exit(1); }',
    'if (args[0] === "run") { const id = "c".repeat(64); state.container = { id, name: option("--name"), labels: labels() }; save(); const cid = option("--cidfile"); if (cid) writeFileSync(cid, `${id}\\n`, { mode: 0o600 }); process.stdout.write(`${id}\\n`); process.exit(0); }',
    'if (args[0] === "ps") { if (state.container) process.stdout.write(`${state.container.id}\\n`); process.exit(0); }',
    'if (args[0] === "port") { if (!state.container || args[1] !== state.container.id) process.exit(1); process.stdout.write(`127.0.0.1:${Number(args[2]) + 10000}\\n`); process.exit(0); }',
    'if (args[0] === "rm" && args[1] === "-f") { if (state.container) { state.container = null; save(); process.exit(0); } process.exit(1); }',
    "process.exit(42);"
  ].join("\n"), "utf8");
  chmodSync(runtime, 0o755);
  return { runtime, callsPath };
}

/** The browser take-over's recorded `run` argv: its image, memory, process limit and /dev/shm size. */
async function browserRunFor(directory: string, input: Record<string, unknown>): Promise<Record<string, string | undefined>> {
  const fake = fakeBrowserRuntime(directory);
  const provider = createContainerSandboxProvider({ baseDir: path.join(directory, "private-base"), binaryPath: fake.runtime });
  const handle = await provider.startBrowserSession({ sessionId: "ppoll-browser", ...input } as never);
  await provider.stopBrowserSession(handle);
  const run = readFileSync(fake.callsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]).find((call) => call[0] === "run")!;
  return { image: run.at(-1), memory: flag(run, "--memory"), pidsLimit: flag(run, "--pids-limit"), shmSize: flag(run, "--shm-size"), securityOpt: flag(run, "--security-opt") };
}

describe.skipIf(process.platform === "win32")("the browser take-over: its input is read as the caller set it", () => {
  const BROWSER_INHERITED = Object.freeze({ image: "inherited.invalid/ppoll-browser:1", memory: "7g", pidsLimit: 7777, shmSize: "7g" });
  let run = 0;
  const fresh = (): string => {
    run += 1;
    return realpathSync(mkdtempSync(path.join(scratch, `browser-${run}-`)));
  };

  it(`${CONTROL}: an input that names none runs the default take-over image with 2g, 1024 processes and a 1g /dev/shm`, async () => {
    expect(await browserRunFor(fresh(), {})).toEqual({ image: "omega-browser-takeover:dev", memory: "2g", pidsLimit: "1024", shmSize: "1g", securityOpt: "no-new-privileges" });
  });

  for (const mode of MODES) {
    it(`Object.prototype.image, memory, pidsLimit and shmSize (${mode}): the run argv equals the clean one`, async () => {
      const clean = await browserRunFor(fresh(), {});
      const seen = await pollutedAsync(mode, BROWSER_INHERITED, () => browserRunFor(fresh(), {}));
      expect(seen).toEqual(clean);
    }, 60_000);
  }

  it("an input whose image only a Proxy's get trap answers is refused, naming it", async () => {
    const fake = fakeBrowserRuntime(fresh());
    const provider = createContainerSandboxProvider({ baseDir: path.join(scratch, "proxy-base"), binaryPath: fake.runtime });
    const input = new Proxy({ sessionId: "ppoll-proxy" }, { get: (target, key) => (key === "image" ? BROWSER_INHERITED.image : Reflect.get(target, key)) });
    await expect(provider.startBrowserSession(input as never)).rejects.toMatchObject({ code: "invalid_config", message: expect.stringContaining('answers "image" only through its get trap') });
    expect(readFileSync(fake.callsPath, "utf8")).toBe("");
  });
});

/**
 * A service start on the container provider with the fixture's fake runtime (it records each call and starts nothing):
 * the recorded `run -d` argv, or null when the provider's own runtime never ran. The provider is built while
 * Object.prototype carries `values`, as a process polluted before it builds its sandbox would build it.
 */
async function serviceRunWhile(fixture: SandboxFixture, mode: Mode | undefined, values: Readonly<Record<string, unknown>>): Promise<string[] | null> {
  writeFileSync(fixture.runtimeLog, "");
  const run = async (): Promise<string[] | null> => {
    const provider = createContainerSandboxProvider({ baseDir: fixture.containerBase, binaryPath: fixture.runtime });
    const workspace = await provider.createWorkspace();
    try {
      await provider.startService(workspace, { id: "web", command: "sh", argv: ["-c", "true"], ports: [{ containerPort: 8080 }] } as never).catch(() => undefined);
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
    const calls = readFileSync(fixture.runtimeLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[] });
    return calls.filter((call) => call.args[0] === "run").at(-1)?.args ?? null;
  };
  return mode === undefined ? run() : pollutedAsync(mode, values, run);
}
/** The isolation flags of a service's run argv, its labels and names left out. */
function serviceIsolation(args: readonly string[] | null): Record<string, string | boolean | undefined> | null {
  if (args === null) return null;
  return {
    readOnly: args.includes("--read-only"), tmpfs: flag(args, "--tmpfs"), capDrop: flag(args, "--cap-drop"), securityOpt: flag(args, "--security-opt"),
    memory: flag(args, "--memory"), cpus: flag(args, "--cpus"), pidsLimit: flag(args, "--pids-limit"), network: flag(args, "--network"), user: flag(args, "--user"),
    image: args[args.indexOf("sh") - 1]
  };
}

describe.skipIf(process.platform === "win32")("the container service manager runs the provider's own runtime and policy", () => {
  let fixture: SandboxFixture;
  beforeAll(async () => {
    fixture = await createSandboxFixture();
  });
  afterAll(async () => {
    await fixture?.cleanup();
  });
  const INHERITED_SERVICE = Object.freeze({
    binaryPath: "/nonexistent/ppoll-inherited-runtime",
    policy: Object.freeze({ binaryPath: "/nonexistent/ppoll-inherited-runtime", image: "inherited.invalid/ppoll-image:1", network: "host", memory: "7g", cpus: "7", pidsLimit: 7777, readOnlyRootfs: false, tmpfsSize: "7g", capDropAll: false, noNewPrivileges: false })
  });

  it(`${CONTROL}: the service's run -d argv carries the provider's hardened flags`, async () => {
    expect(serviceIsolation(await serviceRunWhile(fixture, undefined, {}))).toEqual({
      readOnly: true, tmpfs: "/tmp:rw,size=64m", capDrop: "ALL", securityOpt: "no-new-privileges", memory: "512m", cpus: "1", pidsLimit: "256",
      network: "bridge", user: DOCUMENTED_DEFAULT_USER, image: "alpine:latest"
    });
  }, 60_000);

  for (const mode of MODES) {
    it(`Object.prototype.binaryPath and policy while the provider is built (${mode}): the service runs the provider's runtime with its own policy`, async () => {
      const clean = serviceIsolation(await serviceRunWhile(fixture, undefined, {}));
      expect(serviceIsolation(await serviceRunWhile(fixture, mode, INHERITED_SERVICE))).toEqual(clean);
    }, 60_000);
  }
});

describe("the container provider: a workspaceDeletion Proxy that reports two answers for a field that picks --user is refused, naming it", () => {
  /** What `createContainerSandboxProvider(config)` throws, or `undefined` when it builds. */
  function refusalFor(config: object): unknown {
    try {
      createContainerSandboxProvider(config as never);
    } catch (error) {
      return error;
    }
    return undefined;
  }
  const disagrees = (field: string): string =>
    `The container sandbox provider's workspaceDeletion is a Proxy, or has one on its prototype chain, whose property descriptor for "${field}" holds one value while its get trap answers another`;

  it(`${CONTROL}: a transparent dedicated-uid workspaceDeletion Proxy gives its own expectedUid as --user`, () => {
    const deletion = new Proxy({ mode: "dedicated-uid", expectedUid: 1000, deploymentMarkerPath: "/nonexistent/marker" }, {});
    expect(flag(runArgsFor({ baseDir, workspaceDeletion: deletion }), "--user")).toBe("1000");
  });

  it("target mode portable while the get trap answers dedicated-uid and 4242: refused naming mode, so no policy carries --user 4242", () => {
    const deletion = new Proxy({ mode: "portable", expectedUid: 1000 }, {
      get: (target, key) => (key === "mode" ? "dedicated-uid" : key === "expectedUid" ? 4242 : Reflect.get(target, key))
    });
    const refusal = refusalFor({ baseDir, workspaceDeletion: deletion });
    expect(refusal).toMatchObject({ name: "ContainerSandboxError", code: "invalid_config" });
    expect((refusal as Error).message).toContain(disagrees("mode"));
  });

  it("target expectedUid 1000 while the get trap answers 4242: refused naming expectedUid", () => {
    const deletion = new Proxy({ mode: "dedicated-uid", expectedUid: 1000, deploymentMarkerPath: "/nonexistent/marker" }, {
      get: (target, key) => (key === "expectedUid" ? 4242 : Reflect.get(target, key))
    });
    const refusal = refusalFor({ baseDir, workspaceDeletion: deletion });
    expect(refusal).toMatchObject({ name: "ContainerSandboxError", code: "invalid_config" });
    expect((refusal as Error).message).toContain(disagrees("expectedUid"));
  });
});
