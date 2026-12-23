/**
 * Browser take-over: its per-launch network and its CDP credential.
 * The image side is pinned by its interface
 * (accept executable, exec user, 65-byte stdin framing, exit 0/1, /run/omega-cdp tmpfs).
 *
 * The browser take-over container joins a dedicated per-launch network and gets a private write-once tmpfs for its CDP
 * credential. The provider generates a per-start randomBytes(32) token, delivers it ONLY on `docker exec -i -u root`
 * stdin to the image's accept executable, publishes the handle only after accept exits 0, and carries the token as a
 * NON-enumerable `cdpHeaders` capability. Any accept failure removes the exact container and its network and refuses
 * the start with a value-free error. Workspace execution refuses every network outside the declared none|bridge|host
 * union, so no sandbox can be attached to a take-over network.
 *
 * The fake runtime never records credential bytes: exec stdin is reduced to its length, framing booleans and a sha256
 * digest, and every 64-hex run in argv or in environment values is recorded only as its sha256 digest.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserSessionHandle } from "./provider.js";

/** Every randomBytes(32) value the code under test generates, kept in this process's memory only. */
const generated = vi.hoisted(() => ({ values: [] as string[] }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const randomBytes = ((size: number, ...rest: unknown[]) => {
    const value = (actual.randomBytes as (...args: unknown[]) => unknown)(size, ...rest);
    if (size === 32 && rest.length === 0 && Buffer.isBuffer(value)) generated.values.push(value.toString("hex"));
    return value;
  }) as typeof actual.randomBytes;
  return { ...actual, randomBytes };
});

const { createContainerSandboxProvider } = await import("./provider.js");
const { buildBrowserContainerRunArgs } = await import("./service-args.js");

// The pinned image interface (CU-IMAGE-INTERFACE-r1) and contract C2 text, as literals: the tests encode the contract.
const ACCEPT_PATH = "/usr/local/lib/omega-browser-takeover/accept-cdp-token";
const TOKEN_HEADER = "x-omega-cdp-token";
const TOKEN_TMPFS = "/run/omega-cdp:rw,noexec,nosuid,nodev,size=64k,mode=0700,uid=0,gid=0";
const IMAGE = "fake-browser:test";
const CONTAINER_ID = "c".repeat(64);
/** A reserved take-over network name as the fake records it (its 64-hex suffix replaced by that run's sha256). */
const RECORDED_TAKEOVER_NETWORK = /^omega-bt-net-#[a-f0-9]{64}$/u;
const RESERVED_NETWORK = `omega-bt-net-${"a".repeat(64)}`;

const h = (value: string): string => createHash("sha256").update(value).digest("hex");

type FakeMode = "accept" | "refuse-echo" | "early-close" | "hang" | "no-exec" | "run-fails";

interface RecordedStdin {
  readonly bytes?: number;
  readonly eof?: boolean;
  readonly framed?: boolean;
  readonly digest?: string;
  readonly hex?: readonly string[];
  readonly closedEarly?: boolean;
}

interface RecordedCall {
  readonly argv: readonly string[];
  readonly argvHex: readonly string[];
  readonly envHex: readonly string[];
  readonly stdin?: RecordedStdin;
}

interface FakeRuntime {
  readonly runtime: string;
  readonly statePath: string;
  readonly callsPath: string;
}

/** A container runtime CLI that records each call and answers as Docker would; it starts nothing. */
function fakeTakeoverRuntime(directory: string, mode: FakeMode): FakeRuntime {
  const runtime = path.join(directory, "fake-takeover-runtime.mjs");
  const statePath = path.join(directory, "fake-takeover-state.json");
  const callsPath = path.join(directory, "fake-takeover-calls.jsonl");
  writeFileSync(statePath, JSON.stringify({ container: null, networks: [] }), "utf8");
  writeFileSync(callsPath, "", "utf8");
  writeFileSync(runtime, [
    "#!/usr/bin/env node",
    'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
    'import { createHash } from "node:crypto";',
    `const statePath = ${JSON.stringify(statePath)}, callsPath = ${JSON.stringify(callsPath)}, mode = ${JSON.stringify(mode)};`,
    "const args = process.argv.slice(2);",
    'const digest = (value) => createHash("sha256").update(value).digest("hex");',
    "const hexRuns = (value) => String(value).match(/[a-f0-9]{64}/g) ?? [];",
    "const redact = (value) => String(value).replace(/[a-f0-9]{64}/g, (run) => `#${digest(run)}`);",
    "const record = (extra) => appendFileSync(callsPath, `${JSON.stringify({ argv: args.map(redact), argvHex: args.flatMap(hexRuns).map(digest), envHex: Object.values(process.env).flatMap(hexRuns).map(digest), ...extra })}\\n`);",
    'const state = JSON.parse(readFileSync(statePath, "utf8"));',
    "const save = () => writeFileSync(statePath, JSON.stringify(state));",
    "const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };",
    'const labels = () => { const result = {}; for (let i = 0; i < args.length; i += 1) { if (args[i] !== "--label") continue; const [key, ...rest] = args[i + 1].split("="); result[key] = rest.join("="); } return result; };',
    "const inspect = (container) => ({",
    '  Id: container.id, Name: `/${container.name}`, Image: `sha256:${"e".repeat(64)}`,',
    '  Created: "2026-01-01T00:00:00.000Z",',
    '  State: { Running: true, StartedAt: "2026-01-01T00:00:01.000Z", FinishedAt: "0001-01-01T00:00:00Z" },',
    '  HostConfig: { NetworkMode: container.network, Memory: 2147483648, MemorySwap: 2147483648, NanoCpus: 0, PidsLimit: 1024, ReadonlyRootfs: false, CapDrop: null, SecurityOpt: ["no-new-privileges"], Tmpfs: null },',
    '  Config: { Labels: container.labels, User: "" }, Mounts: []',
    "});",
    "const findNetwork = (target) => state.networks.find((network) => network.name === target || network.id === target);",
    'if (args[0] === "exec") {',
    '  if (mode === "no-exec") { record({}); process.stderr.write("unknown command: exec\\n"); process.exit(125); }',
    '  if (mode === "early-close") { record({ stdin: { closedEarly: true } }); process.stdin.destroy(); process.exit(1); }',
    "  const chunks = []; let eof = false; let done = false;",
    "  const finish = () => {",
    "    if (done) return; done = true;",
    '    const bytes = Buffer.concat(chunks); const text = bytes.toString("latin1");',
    "    const framed = /^[a-f0-9]{64}\\n$/.test(text);",
    "    record({ stdin: { bytes: bytes.length, eof, framed, digest: digest(framed ? text.slice(0, 64) : text), hex: hexRuns(text).map(digest) } });",
    '    if (mode === "accept") process.exit(0);',
    '    if (mode === "refuse-echo") { process.stdout.write(`received ${text}`); process.stderr.write(`refused credential ${text}`); process.exit(1); }',
    "    setTimeout(() => process.exit(0), 120000);",
    "  };",
    '  process.stdin.on("data", (chunk) => chunks.push(chunk));',
    '  process.stdin.on("end", () => { eof = true; finish(); });',
    "  setTimeout(finish, 4000);",
    "} else {",
    "  record({});",
    '  if (args[0] === "inspect") {',
    "    const target = args[args.length - 1];",
    "    if (state.container && (state.container.id === target || state.container.name === target)) { process.stdout.write(JSON.stringify([inspect(state.container)])); process.exit(0); }",
    '    process.stderr.write("Error: No such container\\n"); process.exit(1);',
    "  }",
    '  if (args[0] === "network") {',
    '    if (args[1] === "create") {',
    "      const name = args[args.length - 1];",
    '      if (findNetwork(name)) { process.stderr.write("Error response from daemon: network with that name already exists\\n"); process.exit(1); }',
    "      const id = digest(`network:${name}`);",
    '      state.networks.push({ id, name, labels: labels(), driver: option("--driver") ?? "", internal: args.includes("--internal") });',
    "      save(); process.stdout.write(`${id}\\n`); process.exit(0);",
    "    }",
    '    if (args[1] === "inspect") {',
    "      const network = findNetwork(args[args.length - 1]);",
    '      if (!network) { process.stderr.write("Error response from daemon: network not found\\n"); process.exit(1); }',
    "      process.stdout.write(`${JSON.stringify({ Name: network.name, Id: network.id, Driver: network.driver, Internal: network.internal, Labels: network.labels, Containers: {} })}\\n`); process.exit(0);",
    "    }",
    '    if (args[1] === "rm") {',
    "      const network = findNetwork(args[args.length - 1]);",
    '      if (!network) { process.stderr.write("Error response from daemon: network not found\\n"); process.exit(1); }',
    '      if (state.container && state.container.network === network.name) { process.stderr.write("Error response from daemon: error while removing network: network has active endpoints\\n"); process.exit(1); }',
    "      state.networks = state.networks.filter((candidate) => candidate !== network); save(); process.stdout.write(`${network.name}\\n`); process.exit(0);",
    "    }",
    "    process.exit(42);",
    "  }",
    '  if (args[0] === "run") {',
    '    const name = option("--name"), network = option("--network") ?? "bridge";',
    '    if (mode === "run-fails") { process.stderr.write("Error response from daemon: run refused\\n"); process.exit(125); }',
    '    if (state.container && state.container.name === name) { process.stderr.write("Conflict: container name is already in use\\n"); process.exit(125); }',
    '    if (!["none", "bridge", "host"].includes(network) && !findNetwork(network)) { process.stderr.write("Error response from daemon: network not found\\n"); process.exit(125); }',
    "    const id = " + JSON.stringify(CONTAINER_ID) + "; state.container = { id, name, labels: labels(), network }; save();",
    '    const cidfile = option("--cidfile"); if (cidfile) writeFileSync(cidfile, `${id}\\n`, { mode: 0o600 });',
    "    process.stdout.write(`${id}\\n`); process.exit(0);",
    "  }",
    '  if (args[0] === "ps") {',
    '    const filters = []; for (let i = 0; i < args.length; i += 1) if (args[i] === "--filter" && args[i + 1]?.startsWith("label=")) filters.push(args[i + 1].slice(6));',
    '    const matches = state.container && filters.every((filter) => { const [key, ...rest] = filter.split("="); return state.container.labels[key] === rest.join("="); });',
    "    if (matches) process.stdout.write(`${state.container.id}\\n`); process.exit(0);",
    "  }",
    '  if (args[0] === "port") {',
    "    if (!state.container || args[1] !== state.container.id) process.exit(1);",
    "    process.stdout.write(`127.0.0.1:${Number(args[2]) + 10000}\\n`); process.exit(0);",
    "  }",
    '  if (args[0] === "rm" && args[1] === "-f") {',
    "    if (state.container && (args[2] === state.container.id || args[2] === state.container.name)) { state.container = null; save(); process.exit(0); }",
    '    process.stderr.write("Error: No such container\\n"); process.exit(1);',
    "  }",
    "  process.exit(42);",
    "}"
  ].join("\n"), "utf8");
  chmodSync(runtime, 0o755);
  return { runtime, statePath, callsPath };
}

function recordedCalls(callsPath: string): readonly RecordedCall[] {
  return readFileSync(callsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as RecordedCall);
}

function fakeState(statePath: string): { readonly container: unknown; readonly networks: readonly unknown[] } {
  return JSON.parse(readFileSync(statePath, "utf8")) as { container: unknown; networks: unknown[] };
}

function flagValues(argv: readonly string[], flag: string): string[] {
  return argv.flatMap((value, index) => (index > 0 && argv[index - 1] === flag ? [value] : []));
}

function isCall(call: RecordedCall, verb: string, sub?: string): boolean {
  return call.argv[0] === verb && (sub === undefined || call.argv[1] === sub);
}

/** Digests of the generated 32-byte values that are NOT the run's ownership or launch label nonces. */
function credentialDigests(log: readonly RecordedCall[]): readonly string[] {
  const run = log.find((call) => isCall(call, "run"));
  const nonces = new Set((run === undefined ? [] : flagValues(run.argv, "--label"))
    .filter((label) => label.startsWith("omega.sandbox.ownership=") || label.startsWith("omega.sandbox.launch="))
    .map((label) => label.slice(label.indexOf("=#") + 2)));
  return generated.values.map(h).filter((digest) => !nonces.has(digest));
}

/** Everything an error carries as text: message, stack, JSON form, own fields, causes and aggregated errors. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || value === undefined || seen.has(value)) return;
    if (typeof value !== "object" && typeof value !== "function") { parts.push(String(value)); return; }
    seen.add(value);
    try { parts.push(JSON.stringify(value) ?? ""); } catch { /* a cycle is still visited field by field */ }
    if (value instanceof Error) parts.push(String(value), value.stack ?? "");
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor !== undefined && "value" in descriptor) visit(descriptor.value, depth + 1);
    }
  };
  visit(error, 0);
  return parts.join("\n");
}

function cdpHeadersOf(handle: BrowserSessionHandle): Readonly<Record<string, string>> | undefined {
  return (handle as { readonly cdpHeaders?: Readonly<Record<string, string>> }).cdpHeaders;
}

const scratches: string[] = [];
afterEach(async () => {
  for (const scratch of scratches.splice(0)) await rm(scratch, { recursive: true, force: true });
  generated.values.length = 0;
});

function browserSetup(mode: FakeMode) {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-takeover-net-core-")));
  scratches.push(scratch);
  const fake = fakeTakeoverRuntime(scratch, mode);
  const provider = createContainerSandboxProvider({ baseDir: path.join(scratch, "private-base"), binaryPath: fake.runtime });
  return { fake, provider };
}

async function workspaceSetup(config: Readonly<Record<string, unknown>> = {}) {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-takeover-net-exec-")));
  chmodSync(scratch, 0o700);
  scratches.push(scratch);
  const baseDir = path.join(scratch, "private-base");
  mkdirSync(baseDir, { mode: 0o700 });
  const fake = fakeTakeoverRuntime(scratch, "accept");
  const provider = createContainerSandboxProvider({
    baseDir, binaryPath: fake.runtime, workspaceDeletion: { mode: "portable" }, ...config
  } as never);
  const workspace = await provider.createWorkspace();
  return { fake, provider, workspace };
}

const BUILDER_PARAMS = Object.freeze({
  containerName: "omega-bt-net-builder", containerIdFile: "/private/browser.cid", sessionId: "net-builder",
  providerId: "browser-provider", ownershipNonce: "a".repeat(64), launchNonce: "b".repeat(64),
  image: "omega-browser-takeover:dev", novncPort: 6080, cdpPort: 9222, memory: "2g", pidsLimit: 1024, shmSize: "1g"
});

function thrownBy(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe.skipIf(process.platform === "win32")("CORE-TAKEOVER-NET-R1 browser take-over network, token tmpfs and stdin-only accept", () => {
  it("TNC-01 T1/C2/E1: the browser builder joins the named take-over network and mounts the private token tmpfs once", () => {
    const takeoverNetwork = `omega-bt-net-${"b".repeat(64)}`;
    const argv = buildBrowserContainerRunArgs({ ...BUILDER_PARAMS, takeoverNetwork } as never);
    expect(flagValues(argv, "--network")).toEqual([takeoverNetwork]);
    expect(flagValues(argv, "--tmpfs")).toEqual([TOKEN_TMPFS]);
    expect(argv[argv.length - 1]).toBe(BUILDER_PARAMS.image);
  });

  it.each([
    "bridge", "host", "none", "default", `container:${CONTAINER_ID}`, "omega-bt-net-short", `omega-bt-net-${"A".repeat(64)}`
  ])("TNC-02 T1: the browser builder refuses a take-over network that is not a reserved name (%s)", (takeoverNetwork) => {
    expect(thrownBy(() => buildBrowserContainerRunArgs({ ...BUILDER_PARAMS, takeoverNetwork } as never)))
      .toMatchObject({ code: "invalid_config" });
  });

  it("TNC-03 T1: start creates a labelled dedicated bridge network first and runs the container only on it", async () => {
    const { fake, provider } = browserSetup("accept");
    const handle = await provider.startBrowserSession({ sessionId: "net-dedicated", image: IMAGE });
    const log = recordedCalls(fake.callsPath);
    const createIndex = log.findIndex((call) => isCall(call, "network", "create"));
    const runIndex = log.findIndex((call) => isCall(call, "run"));
    expect(createIndex, "a dedicated network is created").toBeGreaterThanOrEqual(0);
    expect(createIndex).toBeLessThan(runIndex);
    const create = log[createIndex]!;
    const network = create.argv[create.argv.length - 1]!;
    expect(RECORDED_TAKEOVER_NETWORK.test(network), "the network carries the reserved take-over name").toBe(true);
    expect(flagValues(create.argv, "--driver")).toEqual(["bridge"]);
    expect(create.argv.includes("--internal"), "egress stays available to browse").toBe(false);
    expect(flagValues(create.argv, "--label")).toEqual(expect.arrayContaining([
      "omega.sandbox=1", "omega.sandbox.takeover.network=1", `omega.sandbox.launch=#${h(handle.launchNonce)}`
    ]));
    expect(flagValues(log[runIndex]!.argv, "--network")).toEqual([network]);
    expect(flagValues(log[runIndex]!.argv, "--tmpfs")).toEqual([TOKEN_TMPFS]);
    await provider.stopBrowserSession(handle);
  });

  it("TNC-04 C1/C2/E1/E6: start delivers a fresh randomBytes(32) token only on root exec stdin to the accept executable, before readiness", async () => {
    const { fake, provider } = browserSetup("accept");
    const handle = await provider.startBrowserSession({ sessionId: "token-stdin", image: IMAGE });
    const log = recordedCalls(fake.callsPath);
    const execs = log.filter((call) => isCall(call, "exec"));
    expect(execs.length, "exactly one accept exec").toBe(1);
    expect(execs[0]!.argv).toEqual(["exec", "-i", "-u", "root", `#${h(handle.containerId)}`, ACCEPT_PATH]);
    expect(execs[0]!.stdin).toMatchObject({ bytes: 65, eof: true, framed: true });
    const token = cdpHeadersOf(handle)?.[TOKEN_HEADER] ?? "";
    expect(/^[a-f0-9]{64}$/u.test(token), "the credential is 64 lowercase hex").toBe(true);
    expect(execs[0]!.stdin?.digest === h(token), "stdin carried exactly the published credential").toBe(true);
    expect(generated.values.includes(token), "the credential is a randomBytes(32) output").toBe(true);
    expect(token === handle.ownershipNonce || token === handle.launchNonce, "the credential is not a lifecycle nonce").toBe(false);
    const runIndex = log.findIndex((call) => isCall(call, "run"));
    const execIndex = log.findIndex((call) => isCall(call, "exec"));
    const portIndex = log.findIndex((call) => isCall(call, "port"));
    expect(execIndex).toBeGreaterThan(runIndex);
    expect(execIndex, "accept completes before any readiness/port resolution").toBeLessThan(portIndex);
    for (const call of log) {
      expect(call.argvHex.includes(h(token)), `${call.argv[0]} argv`).toBe(false);
      expect(call.envHex.includes(h(token)), `${call.argv[0]} env`).toBe(false);
      if (!isCall(call, "exec")) expect(call.stdin, `${call.argv[0]} stdin`).toBeUndefined();
    }
    await provider.stopBrowserSession(handle);
  });

  it("TNC-05 C5/E5: the handle carries cdpHeaders non-enumerably; JSON, keys and spreads never expose it", async () => {
    const { provider } = browserSetup("accept");
    const handle = await provider.startBrowserSession({ sessionId: "headers-hidden", image: IMAGE });
    const headers = cdpHeadersOf(handle);
    expect(headers, "the handle carries cdpHeaders").toBeDefined();
    expect(Object.keys(headers ?? {})).toEqual([TOKEN_HEADER]);
    const token = headers?.[TOKEN_HEADER] ?? "";
    expect(token.length).toBe(64);
    expect(Object.getOwnPropertyDescriptor(handle, "cdpHeaders")?.enumerable).toBe(false);
    expect(Object.keys(handle).includes("cdpHeaders")).toBe(false);
    expect(JSON.stringify(handle).includes("cdpHeaders")).toBe(false);
    expect(JSON.stringify(handle).includes(token)).toBe(false);
    expect(JSON.stringify({ ...handle }).includes(token)).toBe(false);
    expect(Object.isFrozen(handle)).toBe(true);
    await provider.stopBrowserSession(handle);
  });

  it("TNC-06 T1: stop removes the exact container, then its dedicated network", async () => {
    const { fake, provider } = browserSetup("accept");
    const handle = await provider.startBrowserSession({ sessionId: "net-stop", image: IMAGE });
    const before = recordedCalls(fake.callsPath).length;
    await provider.stopBrowserSession(handle);
    const after = recordedCalls(fake.callsPath).slice(before);
    const removeContainer = after.findIndex((call) => isCall(call, "rm", "-f") && call.argv[2] === `#${h(handle.containerId)}`);
    const removeNetwork = after.findIndex((call) => isCall(call, "network", "rm"));
    expect(removeContainer).toBeGreaterThanOrEqual(0);
    expect(removeNetwork, "the dedicated network is removed after the container").toBeGreaterThan(removeContainer);
    expect(fakeState(fake.statePath)).toEqual({ container: null, networks: [] });
  });

  it("TNC-07 T1: a failed run removes the dedicated network it created", async () => {
    const { fake, provider } = browserSetup("run-fails");
    await expect(provider.startBrowserSession({ sessionId: "net-run-fails", image: IMAGE }))
      .rejects.toMatchObject({ code: "service_start_failed" });
    const log = recordedCalls(fake.callsPath);
    expect(log.some((call) => isCall(call, "network", "create")), "a dedicated network was created").toBe(true);
    expect(log.some((call) => isCall(call, "exec")), "no credential is delivered without a container").toBe(false);
    expect(fakeState(fake.statePath).networks).toEqual([]);
  });

  it("TNC-08 T4/C1: consecutive starts rotate the credential and the dedicated network", async () => {
    const { fake, provider } = browserSetup("accept");
    const first = await provider.startBrowserSession({ sessionId: "rotate", image: IMAGE });
    const firstToken = cdpHeadersOf(first)?.[TOKEN_HEADER];
    await provider.stopBrowserSession(first);
    const second = await provider.startBrowserSession({ sessionId: "rotate", image: IMAGE });
    const secondToken = cdpHeadersOf(second)?.[TOKEN_HEADER];
    await provider.stopBrowserSession(second);
    expect(firstToken !== undefined && secondToken !== undefined, "both starts carry a credential").toBe(true);
    expect(firstToken === secondToken, "the credential rotates per start").toBe(false);
    const networks = recordedCalls(fake.callsPath)
      .filter((call) => isCall(call, "network", "create"))
      .map((call) => call.argv[call.argv.length - 1]);
    expect(networks.length).toBe(2);
    expect(networks[0] === networks[1], "each start gets its own network").toBe(false);
  });

  it.each(["refuse-echo", "early-close", "hang", "no-exec"] as const)(
    "TNC-09 C2/E1/E5: accept %s refuses the start, removes the exact container and its network, publishes nothing and stays value-free",
    async (mode) => {
      const { fake, provider } = browserSetup(mode);
      const sessionId = `accept-${mode}`;
      const error = await provider.startBrowserSession({ sessionId, image: IMAGE }).then(() => undefined, (cause: unknown) => cause);
      expect(error, "the start is refused").toBeDefined();
      expect((error as { readonly code?: unknown }).code).toBe("service_start_failed");
      const log = recordedCalls(fake.callsPath);
      expect(log.filter((call) => isCall(call, "exec")).length, "accept was attempted once").toBe(1);
      expect(log.filter((call) => isCall(call, "run")).length, "no second launch or alternate delivery channel").toBe(1);
      expect(log.some((call) => isCall(call, "port")), "readiness never started").toBe(false);
      expect(log.some((call) => isCall(call, "rm", "-f") && call.argv[2] === `#${h(CONTAINER_ID)}`), "exact-ID removal").toBe(true);
      expect(fakeState(fake.statePath)).toEqual({ container: null, networks: [] });
      await expect(provider.stopBrowserSession(sessionId)).rejects.toMatchObject({ code: "service_not_found" });
      const text = errorText(error);
      for (const value of generated.values) expect(text.includes(value), "a generated 32-byte value reached the error").toBe(false);
      expect(text.includes("refused credential") || text.includes("received "), "runtime output reached the error").toBe(false);
      for (const digest of credentialDigests(log)) {
        for (const call of log) {
          expect(call.argvHex.includes(digest) || call.envHex.includes(digest), `${call.argv[0]} carried the credential`).toBe(false);
        }
      }
    },
    60_000
  );
});

describe.skipIf(process.platform === "win32")("CORE-TAKEOVER-NET-R1 workspace execution never joins a take-over network", () => {
  it.each([RESERVED_NETWORK, `container:${CONTAINER_ID}`, "takeover-shared"])(
    "TNC-10 T1/mainT1: a per-exec network %s is refused before any runtime launch",
    async (network) => {
      const { fake, provider, workspace } = await workspaceSetup();
      const error = await provider.exec(workspace, { command: "true", network } as never).then(() => undefined, (cause: unknown) => cause);
      expect((error as { readonly code?: unknown } | undefined)?.code).toBe("invalid_config");
      expect(recordedCalls(fake.callsPath).some((call) => isCall(call, "run")), "no container was launched").toBe(false);
    },
    30_000
  );

  it("TNC-11 T1/mainT1: a configured default network outside none|bridge|host is refused before any runtime launch", async () => {
    const { fake, provider, workspace } = await workspaceSetup({ network: RESERVED_NETWORK });
    const error = await provider.exec(workspace, { command: "true" }).then(() => undefined, (cause: unknown) => cause);
    expect((error as { readonly code?: unknown } | undefined)?.code).toBe("invalid_config");
    expect(recordedCalls(fake.callsPath).some((call) => isCall(call, "run")), "no container was launched").toBe(false);
  }, 30_000);

  it("TNC-12 CONTROL: a workspace command on network none still launches its container", async () => {
    const { fake, provider, workspace } = await workspaceSetup();
    await provider.exec(workspace, { command: "true", network: "none" }).catch(() => undefined);
    const run = recordedCalls(fake.callsPath).find((call) => isCall(call, "run"));
    expect(run, "the runtime was invoked").toBeDefined();
    expect(flagValues(run!.argv, "--network")).toEqual(["none"]);
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("browser take-over container isolation", () => {
  it("drops every capability but the SETUID and SETGID the entrypoint's privilege drop needs", () => {
    const argv = buildBrowserContainerRunArgs({ ...BUILDER_PARAMS } as never);
    expect(flagValues(argv, "--cap-drop")).toEqual(["ALL"]);
    expect(flagValues(argv, "--cap-add")).toEqual(["SETUID", "SETGID"]);
    expect(flagValues(argv, "--security-opt")).toEqual(["no-new-privileges"]);
  });

  it.each(["unconfined", "a b", "x,y=z"])("refuses a seccomp or AppArmor profile it cannot pass safely (%s)", (profile) => {
    expect(thrownBy(() => buildBrowserContainerRunArgs({ ...BUILDER_PARAMS, seccompProfile: profile } as never))).toMatchObject({ code: "invalid_config" });
    expect(thrownBy(() => buildBrowserContainerRunArgs({ ...BUILDER_PARAMS, apparmorProfile: profile } as never))).toMatchObject({ code: "invalid_config" });
  });

  it("launches with the provider's seccomp and AppArmor profiles", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-takeover-profiles-")));
    scratches.push(scratch);
    const fake = fakeTakeoverRuntime(scratch, "accept");
    const provider = createContainerSandboxProvider({
      baseDir: path.join(scratch, "private-base"), binaryPath: fake.runtime,
      seccompProfile: "/etc/omega/seccomp-strict.json", apparmorProfile: "omega-sandbox-strict"
    });
    const handle = await provider.startBrowserSession({ sessionId: "profiles", image: IMAGE });
    const run = recordedCalls(fake.callsPath).find((call) => isCall(call, "run"));
    expect(run, "the runtime was invoked").toBeDefined();
    expect(flagValues(run!.argv, "--security-opt")).toEqual(["no-new-privileges", "seccomp=/etc/omega/seccomp-strict.json", "apparmor=omega-sandbox-strict"]);
    expect(flagValues(run!.argv, "--cap-drop")).toEqual(["ALL"]);
    expect(flagValues(run!.argv, "--cap-add")).toEqual(["SETUID", "SETGID"]);
    await provider.stopBrowserSession(handle);
  }, 30_000);
});
