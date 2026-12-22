/**
 * PPOLL-SANDBOX-b: the hosted sandboxes read a command request, their options and their services' answers as the caller
 * (or the service) set them (lead ruling 209; PPOLL-SANDBOX's open question 1).
 *
 * The same property, and the same shape, as @omega/core's pollution-red/ppoll-sandbox.test.ts, for every hosted adapter
 * (`HostedAgentSandbox` built by `createHostedSandbox`, `HostedSandboxProvider`, the Daytona backend, the E2B backend, and
 * the `remote` sandbox each service registers) and for every optional field of each object the adapter is handed
 * (enumerated from the TypeScript declarations by ppoll-sandbox-hosted.fixture.ts, not by hand): a field the caller did
 * not set is read as absent (its documented default) and never inherited from the prototype chain.
 *
 * Each (adapter, field) case runs its scenario on a clean Object.prototype first (the control), then with
 * Object.prototype carrying a value for that one field, as a JSON `__proto__` merge leaves it (an enumerable data
 * property; the harness's traced form records each read). It expects the clean outcome again, and no read of the field
 * through the prototype chain anywhere in this package's or @omega/core's sources. At 954f8c58e (PPOLL-SANDBOX's final) a
 * case is red when the adapter, or code it hands the request to, reads that field through the chain. The process never
 * calls hardenIntrinsics() (a library embedder). No model call and no network: commands run with the local `sh` in a
 * throwaway HOME, and both services are in-process stand-ins handed in as `fetch` (the global `fetch` routes to the same
 * stand-in, so a default URL never leaves the process).
 */
import { appendFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installPollution, type PollutionRead } from "../../../../scripts/lib/pollution-harness.mjs";
import {
  ADAPTER_GROUPS,
  CALLS,
  DAYTONA_KEY,
  E2B_KEY,
  RUNNERS,
  builderRun,
  createHostedFixture,
  installGlobalFetch,
  optionalFieldsOf,
  recorder,
  type AdapterName,
  type HostedFixture,
  type ScenarioSetup
} from "./ppoll-sandbox-hosted.fixture.js";

const CONTROL = "control, clean prototype";
const CASE_TIMEOUT_MS = 60_000;
/** A host variable only an inherited `envPassthrough` would pass on (the probe prints PPOLL_ variables). */
const HOST_ONLY = ["PPOLL", "HOSTED", "HOST", "ONLY"].join("_");
const HOST_ONLY_VALUE = ["host", "only", "value"].join("-");
/** An inherited credential: built from constants, and it must never reach a message. */
const INHERITED_KEY = ["ppoll", "inherited", "credential"].join("-");
const INHERITED_HOST = "ppoll-inherited.invalid";

let fixture: HostedFixture;
let restoreFetch: () => void;
beforeAll(async () => {
  fixture = await createHostedFixture();
  restoreFetch = installGlobalFetch();
  process.env[HOST_ONLY] = HOST_ONLY_VALUE;
});
afterAll(async () => {
  delete process.env[HOST_ONLY];
  restoreFetch?.();
  await fixture?.cleanup();
});

interface FieldCase {
  /** What Object.prototype carries for the field (built per case, so recorders and signals are fresh). */
  readonly poison: () => unknown;
  /** The caller's own objects for this case; the adapter's defaults otherwise. */
  readonly setup?: ScenarioSetup | (() => ScenarioSetup);
}

/** A signal that never fires: harmless to Node's own option reads, visible where an adapter passes it on. */
const quietSignal = (): AbortSignal => new AbortController().signal;
const inheritedFetch = () => recorder("inherited fetch");

function commandCases(): Record<string, FieldCase> {
  return {
    args: { poison: () => ["INHERITED-ARG"] },
    cwd: { poison: () => "/" },
    env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
    maxOutputBytes: { poison: () => 8 },
    onStderrChunk: { poison: () => recorder("inherited onStderrChunk") },
    onStdoutChunk: { poison: () => recorder("inherited onStdoutChunk") },
    // A valid code page: reading it would decode the output differently instead of being refused.
    outputEncoding: { poison: () => "cp437" },
    signal: { poison: quietSignal },
    stdin: { poison: () => "INHERITED-STDIN" },
    timeoutMs: { poison: () => 1 }
  };
}

function execInputCases(): Record<string, FieldCase> {
  return {
    args: { poison: () => ["INHERITED-ARG"] },
    cwd: { poison: () => "/" },
    env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
    envPassthrough: { poison: () => [HOST_ONLY] },
    maxOutputBytes: { poison: () => 8 },
    signal: { poison: quietSignal },
    stdin: { poison: () => "INHERITED-STDIN" },
    timeoutMs: { poison: () => 1 }
  };
}

/** The answer a provider's exec gives HostedAgentSandbox when a case stands in for it (no optional field set). */
const PROVIDER_ANSWER = {
  exitCode: 0, stdout: "out", stderr: "err", durationMs: 1, timedOut: false, truncated: false,
  evidence: { command: ["probe"], cwd: "/", exitCode: 0, durationMs: 1, metadata: {} }
};

/** `SandboxPolicy` as a `remote` sandbox hands it to the registered hosted provider. */
function remotePolicyCases(service: "e2b" | "daytona"): Record<string, FieldCase> {
  const remote = { mode: "remote", provider: service };
  return {
    commandAllowlist: { poison: () => ["ppoll-nothing-allowed"] },
    commandDenylist: { poison: () => ["ppoll-hosted-probe"] },
    containerWorkspaceRoot: { poison: () => "/ppoll-inherited-workspace" },
    dockerNetwork: { poison: () => "ppoll-inherited-network" },
    dockerSocket: { poison: () => "host" },
    // The caller asks for egress and names no allow-list: refused, never served by an inherited one.
    egressAllowlist: { poison: () => [INHERITED_HOST], setup: { policy: { ...remote, network: "egress" } } },
    env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
    image: { poison: () => "ppoll-inherited-image" },
    inheritEnv: { poison: () => true },
    maxOutputBytes: { poison: () => 8 },
    network: { poison: () => "none" },
    outputEncoding: { poison: () => "cp437" },
    provider: { poison: () => (service === "e2b" ? "daytona" : "e2b") },
    root: { poison: () => "/ppoll-inherited-root" },
    secretEnv: { poison: () => [HOST_ONLY] },
    timeoutMs: { poison: () => 1 },
    trustedCommandLines: { poison: () => ["ppoll-hosted-probe"] }
  };
}

const CASES: { readonly [A in AdapterName]: { readonly [G in keyof (typeof ADAPTER_GROUPS)[A]]: Record<string, FieldCase> } } = {
  HostedAgentSandbox: {
    command: commandCases(),
    options: {
      closeProvider: { poison: () => true },
      files: { poison: () => ({ "INHERITED.txt": "inherited" }) },
      label: { poison: () => "inherited-label" }
    },
    // What the provider's exec answers: a field it leaves out is absent (an inherited `cancelled` replaced stderr).
    result: {
      cancelled: { poison: () => true, setup: { result: PROVIDER_ANSWER } },
      ociLifecycle: { poison: () => ({ ppoll: "inherited" }), setup: { result: PROVIDER_ANSWER } },
      // An AbortSignal, not a signal name: Node's own fs option reads take a polluted `signal` too (it must be one).
      signal: { poison: quietSignal, setup: { result: PROVIDER_ANSWER } }
    }
  },
  HostedSandboxProvider: {
    input: execInputCases(),
    config: {
      // The caller names no base: the workspaces go under $HOME/omega-workspaces, never under an inherited folder.
      baseDir: { poison: () => fixture.other },
      defaultTimeoutMs: { poison: () => 1 },
      maxOutputBytes: { poison: () => 8 }
    },
    spec: {
      baseDir: { poison: () => fixture.other },
      files: { poison: () => ({ "INHERITED.txt": "inherited" }) },
      fileModes: { poison: () => ({ "INHERITED.txt": 0o777 }) },
      label: { poison: () => "inherited-label" },
      ownershipScope: { poison: () => "inherited-scope" },
      prefix: { poison: () => "inherited" }
    },
    collect: {
      label: { poison: () => "inherited-label" },
      maxFiles: { poison: () => 1 },
      rejectSymlinks: { poison: () => true }
    }
  },
  DaytonaBackend: {
    options: {
      // The caller sets no key: the host's DAYTONA_API_KEY is used, never an inherited one.
      apiKey: { poison: () => INHERITED_KEY, setup: { withoutOwn: ["apiKey"], host: { DAYTONA_API_KEY: DAYTONA_KEY } } },
      apiUrl: { poison: () => `https://${INHERITED_HOST}/api`, setup: { host: { DAYTONA_API_URL: null } } },
      dockerfile: { poison: () => "FROM ppoll-inherited" },
      domainAllowList: { poison: () => [INHERITED_HOST] },
      env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
      // The caller hands no fetch: the global one (the stand-in here) is used, never an inherited function.
      fetch: { poison: inheritedFetch, setup: { withoutOwn: ["fetch"] } },
      labels: { poison: () => ({ ppoll: "inherited" }) },
      networkAllowList: { poison: () => "10.0.0.0/8" },
      networkBlockAll: { poison: () => true },
      organizationId: { poison: () => "ppoll-inherited-org" },
      resources: { poison: () => ({ cpu: 7 }) },
      snapshot: { poison: () => "ppoll-inherited-snapshot" },
      // Two polls answer `creating`: an inherited 1 ms start timeout gave up on a sandbox that was starting.
      startTimeoutMs: { poison: () => 1, setup: { service: { creatingPolls: 2 } } },
      target: { poison: () => "ppoll-inherited-region" },
      ttlMinutes: { poison: () => 7 }
    },
    resources: {
      cpu: { poison: () => 7, setup: { options: { resources: {} } } },
      diskGiB: { poison: () => 7, setup: { options: { resources: {} } } },
      memoryGiB: { poison: () => 7, setup: { options: { resources: {} } } }
    },
    runRequest: { signal: { poison: quietSignal } },
    request: {
      body: { poison: () => "ppoll-inherited-body" },
      headers: { poison: () => ({ "X-Ppoll-Inherited": "inherited" }) },
      signal: { poison: quietSignal }
    },
    // What Daytona answers: a field it leaves out is absent.
    sandbox: {
      errorReason: { poison: () => "inherited reason", setup: { service: { createState: "error" } } },
      id: { poison: () => "sbx-inherited", setup: { service: { omit: ["sandbox.id"] } } },
      state: { poison: () => "started", setup: { service: { omit: ["sandbox.state"] }, options: { startTimeoutMs: 50 } } },
      toolboxProxyUrl: { poison: () => `https://${INHERITED_HOST}/toolbox`, setup: { service: { omit: ["sandbox.toolboxProxyUrl"] } } }
    },
    toolboxUrl: {
      url: { poison: () => `https://${INHERITED_HOST}/toolbox`, setup: { service: { omit: ["sandbox.toolboxProxyUrl", "toolboxUrl.url"] } } }
    },
    execute: {
      exitCode: { poison: () => 7, setup: { service: { omit: ["execute.exitCode"] } } },
      result: { poison: () => "ppoll-inherited-output", setup: { service: { omit: ["execute.result"] } } }
    }
  },
  E2BBackend: {
    options: {
      allowInternetAccess: { poison: () => false },
      allowOut: { poison: () => [INHERITED_HOST] },
      apiKey: { poison: () => INHERITED_KEY, setup: { withoutOwn: ["apiKey"], host: { E2B_API_KEY: E2B_KEY } } },
      apiUrl: { poison: () => `https://${INHERITED_HOST}` },
      domain: { poison: () => INHERITED_HOST, setup: { host: { E2B_DOMAIN: null } } },
      env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
      envdUrl: { poison: () => recorder("inherited envdUrl") },
      fetch: { poison: inheritedFetch, setup: { withoutOwn: ["fetch"] } },
      metadata: { poison: () => ({ ppoll: "inherited" }) },
      template: { poison: () => "ppoll-inherited-template" },
      timeoutSec: { poison: () => 7 }
    },
    runRequest: { signal: { poison: quietSignal } },
    // What E2B answers: a field it leaves out is absent (the stand-in leaves `domain` out, as E2B's null does).
    created: {
      domain: { poison: () => INHERITED_HOST },
      envdAccessToken: { poison: () => INHERITED_KEY, setup: { service: { omit: ["created.envdAccessToken"] } } },
      sandboxID: { poison: () => "sbx-inherited", setup: { service: { omit: ["created.sandboxID"] } } }
    },
    // The command stream's messages (proto3 JSON leaves zero and empty fields out).
    message: { event: { poison: () => ({ end: { exitCode: 3 } }), setup: { service: { omit: ["message.event"] } } } },
    event: {
      data: { poison: () => ({ stdout: Buffer.from("INHERITED-OUTPUT").toString("base64") }) },
      end: { poison: () => ({ exitCode: 5 }) }
    },
    data: {
      stderr: { poison: () => Buffer.from("INHERITED-STDERR").toString("base64") },
      // A stderr-only data event holds no stdout of its own.
      stdout: { poison: () => Buffer.from("INHERITED-STDOUT").toString("base64"), setup: { service: { stderrFrame: true } } }
    },
    end: {
      error: { poison: () => "inherited end error" },
      exitCode: { poison: () => 7 }
    },
    endStream: { error: { poison: () => ({ code: "deadline_exceeded", message: "inherited" }) } },
    connectError: {
      code: { poison: () => "deadline_exceeded", setup: { service: { streamError: {} } } },
      message: { poison: () => "inherited stream message", setup: { service: { streamError: {} } } }
    }
  },
  RemoteE2B: {
    registration: {
      daytonaApiUrl: { poison: () => `https://${INHERITED_HOST}/api` },
      e2bApiUrl: { poison: () => `https://${INHERITED_HOST}` },
      e2bEnvdUrl: { poison: () => recorder("inherited e2bEnvdUrl") },
      fetch: { poison: inheritedFetch, setup: { withoutOwn: ["fetch"] } }
    },
    policy: remotePolicyCases("e2b")
  },
  RemoteDaytona: {
    registration: {
      daytonaApiUrl: { poison: () => `https://${INHERITED_HOST}/api` },
      e2bApiUrl: { poison: () => `https://${INHERITED_HOST}` },
      e2bEnvdUrl: { poison: () => recorder("inherited e2bEnvdUrl") },
      fetch: { poison: inheritedFetch, setup: { withoutOwn: ["fetch"] } }
    },
    policy: remotePolicyCases("daytona")
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// Running one case
// ---------------------------------------------------------------------------------------------------------------------

/** `fn (packages/<pkg>/src/<file>:<line>)` for a read in this package's or @omega/core's sources (tests and fixtures left out). */
function sourceSite(read: PollutionRead): string | undefined {
  const match = /^(?:(.*?) \()?(?:file:\/\/)?(.*?):(\d+):\d+\)?$/u.exec(read.site);
  const file = match?.[2] ?? "";
  const at = Math.max(file.indexOf("/packages/sandbox-hosted-provider/src/"), file.indexOf("/packages/core/src/"));
  if (at < 0 || /\.(?:test|fixture)\.ts$/u.test(file)) return undefined;
  return `${match?.[1] ?? "<anonymous>"} (${file.slice(at + 1)}:${match?.[3] ?? "?"})`;
}

const setupOf = (fieldCase: FieldCase): ScenarioSetup => (typeof fieldCase.setup === "function" ? fieldCase.setup() : fieldCase.setup ?? {});

async function runCase(adapter: AdapterName, field: string, fieldCase: FieldCase): Promise<{ clean: unknown; polluted: unknown; reads: string[] }> {
  const clean = await RUNNERS[adapter](fixture, setupOf(fieldCase));
  const reads = new Set<string>();
  const restore = installPollution({
    mode: "value", traced: true, enumerable: true, fields: [field], values: { [field]: fieldCase.poison() },
    onRead: (read) => {
      const site = sourceSite(read);
      if (site !== undefined) reads.add(site);
    }
  });
  let polluted: unknown;
  try {
    polluted = await RUNNERS[adapter](fixture, setupOf(fieldCase));
  } finally {
    restore();
  }
  return { clean, polluted, reads: [...reads].sort() };
}

// ---------------------------------------------------------------------------------------------------------------------
// The fields come from the declarations
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-SANDBOX-b: the fields under test are the declared optional fields", () => {
  it("the request copies (ownRunCommand, ownExecInput) name every declared field", async () => {
    // Imported here, not at the top, so this file also loads (and shows its red cases) on a tree without the helpers.
    const { HOSTED_RUN_COMMAND_FIELDS, HOSTED_EXEC_INPUT_FIELDS } = await import("../own-request.js");
    expect(HOSTED_RUN_COMMAND_FIELDS.filter((field) => field !== "command").sort()).toEqual(optionalFieldsOf("SandboxRunCommand"));
    expect(HOSTED_EXEC_INPUT_FIELDS.filter((field) => field !== "command").sort()).toEqual(optionalFieldsOf("SandboxExecInput"));
  });
  for (const [adapter, groups] of Object.entries(ADAPTER_GROUPS) as [AdapterName, Record<string, string>][]) {
    for (const [group, typeName] of Object.entries(groups)) {
      it(`${adapter} ${group}: one case per optional field of ${typeName}`, () => {
        const declared = optionalFieldsOf(typeName);
        expect(declared.length).toBeGreaterThan(0);
        expect(Object.keys((CASES[adapter] as Record<string, Record<string, FieldCase>>)[group]!).sort()).toEqual(declared);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// One control per adapter
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-SANDBOX-b controls: each adapter runs the probe as asked on a clean prototype", () => {
  it("HostedAgentSandbox runs the probe in its workspace with no arguments, no stdin and no caller variables", async () => {
    const outcome = await RUNNERS.HostedAgentSandbox(fixture, {}) as { outcome: { value: { run: { exitCode: number; stdout: string } } } };
    expect(outcome.outcome.value.run.exitCode, CONTROL).toBe(0);
    expect(outcome.outcome.value.run.stdout, CONTROL).toContain("argv:0:\n");
    expect(outcome.outcome.value.run.stdout, CONTROL).toMatch(/cwd:\/home\/omega-workspaces\/ws-<id>\n/u);
    expect(outcome.outcome.value.run.stdout, CONTROL).toContain("stdin:\n");
    expect(outcome.outcome.value.run.stdout, CONTROL).not.toContain("env:");
  });
  it("HostedSandboxProvider runs the probe, observes both streams and collects both files", async () => {
    const outcome = await RUNNERS.HostedSandboxProvider(fixture, {}) as { outcome: { value: { run: { exitCode: number; stdout: string }; collected: number } }; callbacks: string[] };
    expect(outcome.outcome.value.run.exitCode, CONTROL).toBe(0);
    expect(outcome.outcome.value.collected, CONTROL).toBe(2);
    expect(outcome.callbacks, CONTROL).toEqual(["observer stdout", "observer stderr"]);
  });
  it("the Daytona backend creates one sandbox with the owner label only, and sends the caller's key", async () => {
    const outcome = await RUNNERS.DaytonaBackend(fixture, {}) as { outcome: { value: { run: { exitCode: number } } }; requests: { method: string; host: string; headers: Record<string, unknown>; body: unknown }[] };
    expect(outcome.outcome.value.run.exitCode, CONTROL).toBe(0);
    const create = outcome.requests[0]!;
    expect(create, CONTROL).toMatchObject({ method: "POST", host: "app.daytona.io", headers: { Authorization: "<fixture key>" } });
    expect(create.body, CONTROL).toEqual({ labels: { "omega.owner": "omega-sandbox-hosted" }, ttlMinutes: 60, autoStopInterval: 30, autoDeleteInterval: 0 });
    expect(outcome.requests.every((request) => request.headers["Authorization"] === "<fixture key>"), CONTROL).toBe(true);
  });
  it("the E2B backend creates one sandbox on the default template and reaches its envd with the returned token", async () => {
    const outcome = await RUNNERS.E2BBackend(fixture, {}) as { outcome: { value: { run: { exitCode: number } } }; requests: { host: string; headers: Record<string, unknown>; body: unknown }[] };
    expect(outcome.outcome.value.run.exitCode, CONTROL).toBe(0);
    expect(outcome.requests[0], CONTROL).toMatchObject({ host: "api.e2b.app", headers: { "X-API-Key": "<fixture key>" }, body: { templateID: "base", timeout: 1800 } });
    expect(outcome.requests[1], CONTROL).toMatchObject({ host: "49983-sbxe2b.e2b.app", headers: { "X-Access-Token": "<fixture token>" } });
  });
  it("each registered remote provider runs the probe on its service", async () => {
    for (const adapter of ["RemoteE2B", "RemoteDaytona"] as const) {
      const outcome = await RUNNERS[adapter](fixture, {}) as { outcome: { value: { run: { exitCode: number; stdout: string } } } };
      expect(outcome.outcome.value.run.exitCode, `${CONTROL}: ${adapter}`).toBe(0);
      expect(outcome.outcome.value.run.stdout, `${CONTROL}: ${adapter}`).toContain("argv:0:\n");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// One case per (adapter, field)
// ---------------------------------------------------------------------------------------------------------------------

for (const [adapter, groups] of Object.entries(CASES) as [AdapterName, Record<string, Record<string, FieldCase>>][]) {
  describe(`PPOLL-SANDBOX-b ${adapter}: a field the caller did not set is absent, never Object.prototype's`, () => {
    for (const [group, fields] of Object.entries(groups)) {
      for (const [field, fieldCase] of Object.entries(fields)) {
        it(`${adapter} ${group}.${field}`, async () => {
          const { clean, polluted, reads } = await runCase(adapter, field, fieldCase);
          const dump = process.env["PPSB_DUMP"];
          if (dump !== undefined) {
            appendFileSync(dump, `${JSON.stringify({ case: `${adapter} ${group}.${field}`, reads, same: JSON.stringify(clean) === JSON.stringify(polluted), clean, polluted })}\n`);
          }
          expect({ reads, outcome: polluted }).toEqual({ reads: [], outcome: clean });
          // A credential a case puts on Object.prototype never reaches what an adapter answered or threw.
          expect(JSON.stringify(polluted)).not.toContain(INHERITED_KEY);
        }, CASE_TIMEOUT_MS);
      }
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Host variables: one counts only when the host sets it
// ---------------------------------------------------------------------------------------------------------------------

/**
 * `process.env.NAME` answers a name the host does not set from `Object.prototype`, so each case names a variable the
 * host does not set (it is removed for the case when it is set), lets `Object.prototype` carry it (not enumerable), and
 * expects the clean outcome and no read of it through the chain.
 */
describe("PPOLL-SANDBOX-b host variables: a variable the host does not set is absent, never Object.prototype's", () => {
  const UNSET = ["PPOLL", "UNSET", "HOSTED", "VARIABLE"].join("_");
  const hostCase = async (variable: string, value: string, run: () => Promise<unknown>): Promise<{ clean: unknown; polluted: unknown; reads: string[] }> => {
    const saved = Object.hasOwn(process.env, variable) ? process.env[variable] : undefined;
    delete process.env[variable];
    try {
      const clean = await run();
      const reads = new Set<string>();
      const restore = installPollution({
        mode: "value", traced: true, fields: [variable], values: { [variable]: value },
        onRead: (read) => {
          const site = sourceSite(read);
          if (site !== undefined) reads.add(site);
        }
      });
      let polluted: unknown;
      try {
        polluted = await run();
      } finally {
        restore();
      }
      return { clean, polluted, reads: [...reads].sort() };
    } finally {
      if (saved !== undefined) process.env[variable] = saved;
    }
  };
  const cases: Record<string, { readonly variable: string; readonly value: string; readonly run: () => Promise<unknown> }> = {
    "Daytona DAYTONA_API_KEY": { variable: "DAYTONA_API_KEY", value: INHERITED_KEY, run: () => RUNNERS.DaytonaBackend(fixture, { withoutOwn: ["apiKey"] }) },
    "Daytona DAYTONA_API_URL": { variable: "DAYTONA_API_URL", value: `https://${INHERITED_HOST}/api`, run: () => RUNNERS.DaytonaBackend(fixture, {}) },
    "E2B E2B_API_KEY": { variable: "E2B_API_KEY", value: INHERITED_KEY, run: () => RUNNERS.E2BBackend(fixture, { withoutOwn: ["apiKey"] }) },
    "E2B E2B_DOMAIN": { variable: "E2B_DOMAIN", value: INHERITED_HOST, run: () => RUNNERS.E2BBackend(fixture, {}) },
    "HostedSandboxProvider envPassthrough": {
      variable: UNSET, value: "inherited-host-value",
      run: () => RUNNERS.HostedSandboxProvider(fixture, { input: { command: fixture.probe, envPassthrough: [UNSET] } })
    }
  };
  for (const [name, entry] of Object.entries(cases)) {
    it(name, async () => {
      const { clean, polluted, reads } = await hostCase(entry.variable, entry.value, entry.run);
      expect({ reads, outcome: polluted }).toEqual({ reads: [], outcome: clean });
      expect(JSON.stringify(polluted)).not.toContain(INHERITED_KEY);
    }, CASE_TIMEOUT_MS);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The command's environment has no prototype
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-SANDBOX-b env maps: an enumerable key on Object.prototype never reaches a hosted command's environment", () => {
  const key = ["PPOLL", "PROTO", "ENUMERABLE"].join("_");
  const envCase = async (run: () => Promise<unknown>): Promise<{ clean: unknown; polluted: unknown }> => {
    const clean = await run();
    const restore = installPollution({ mode: "value", enumerable: true, fields: [key], values: { [key]: "from-prototype" } });
    try {
      return { clean, polluted: await run() };
    } finally {
      restore();
    }
  };
  const cases: Record<string, () => Promise<unknown>> = {
    "HostedSandboxProvider env": () => RUNNERS.HostedSandboxProvider(fixture, { input: { command: fixture.probe, env: { PPOLL_OWN: "own" } } }),
    "HostedAgentSandbox env": () => RUNNERS.HostedAgentSandbox(fixture, { command: { command: fixture.probe, env: { PPOLL_OWN: "own" } } }),
    "Daytona env": () => RUNNERS.DaytonaBackend(fixture, { options: { env: { PPOLL_OWN: "own" } } }),
    "E2B env": () => RUNNERS.E2BBackend(fixture, { options: { env: { PPOLL_OWN: "own" } } })
  };
  for (const [name, run] of Object.entries(cases)) {
    it(name, async () => {
      const { clean, polluted } = await envCase(run);
      expect(polluted).toEqual(clean);
      expect(JSON.stringify(polluted)).not.toContain("from-prototype");
    }, CASE_TIMEOUT_MS);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The clean-prototype change, named
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-SANDBOX-b clean prototype: the one change, named", () => {
  it("HostedSandboxProvider passes a variable named __proto__ (a plain object dropped it; the environment now has no prototype)", async () => {
    const env = JSON.parse('{"__proto__":"own-proto-variable","PPOLL_OWN":"own"}') as Record<string, string>;
    const outcome = await RUNNERS.HostedSandboxProvider(fixture, { input: { command: "/usr/bin/env", env } }) as { outcome: { value: { run: { stdout: string } } } };
    expect(outcome.outcome.value.run.stdout).toContain("__proto__=own-proto-variable");
    expect(outcome.outcome.value.run.stdout).toContain("PPOLL_OWN=own");
  });
  it("HostedAgentSandbox calls the caller's own onStdoutChunk with the caller's request as this (control: as before)", async () => {
    const seen: unknown[] = [];
    const command = { command: fixture.probe, onStdoutChunk(this: unknown) { seen.push(this === command); } };
    await RUNNERS.HostedAgentSandbox(fixture, { command: () => command });
    expect(seen).toEqual([true]);
    expect(CALLS).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The builders take the options a class or base object holds (verify HIGH-3), as createHostedSandboxProvider does
// ---------------------------------------------------------------------------------------------------------------------

/**
 * `createDaytonaSandboxProvider`, `createE2BSandboxProvider`, `createDaytonaSandbox` and `createE2BSandbox` hand their
 * provider and sandbox options on. At 4ab4092b9 (and 954f8c58e) they copied them with a spread, which keeps own fields
 * only, so an option a class getter or an `Object.create` base held was silently dropped there, while
 * `createHostedSandboxProvider` and the backend built from the same object read it. Each case runs the builder with the
 * option left out (its default), as the object's own field, on its base object and on its class; the own run differs
 * from the default (the option does something), and the base and class runs equal the own run. On a clean prototype
 * this is the one change of this group: such an option now counts.
 */
describe("PPOLL-SANDBOX-b clean prototype: the Daytona and E2B builders take provider and sandbox options a class or base object holds", () => {
  const values = (): Record<string, unknown> => ({
    baseDir: `${fixture.top}/builder-base`,
    defaultTimeoutMs: 7_000,
    maxOutputBytes: 8,
    files: { "seeded.txt": "seeded" },
    label: "builder-label"
  });
  const shapes = (field: string): Record<"default" | "own" | "base" | "class", () => object> => ({
    default: () => ({}),
    own: () => ({ [field]: values()[field] }),
    base: () => Object.create({ [field]: values()[field] }) as object,
    class: () => {
      const value = values()[field];
      class CallerOptions {}
      Object.defineProperty(CallerOptions.prototype, field, { get: () => value, enumerable: false, configurable: true });
      return new CallerOptions();
    }
  });
  const builds: Record<string, { readonly service: "daytona" | "e2b"; readonly builder: "provider" | "sandbox"; readonly fields: readonly string[] }> = {
    createDaytonaSandboxProvider: { service: "daytona", builder: "provider", fields: ["baseDir", "defaultTimeoutMs", "maxOutputBytes"] },
    createE2BSandboxProvider: { service: "e2b", builder: "provider", fields: ["baseDir", "defaultTimeoutMs", "maxOutputBytes"] },
    createDaytonaSandbox: { service: "daytona", builder: "sandbox", fields: ["baseDir", "defaultTimeoutMs", "maxOutputBytes", "files", "label"] },
    createE2BSandbox: { service: "e2b", builder: "sandbox", fields: ["baseDir", "defaultTimeoutMs", "maxOutputBytes", "files", "label"] }
  };
  for (const [name, { service, builder, fields }] of Object.entries(builds)) {
    for (const field of fields) {
      it(`${name} ${field}: held by a base object or a class, it counts as an own one does`, async () => {
        const shape = shapes(field);
        const outcomes: Record<string, unknown> = {};
        for (const holding of ["default", "own", "base", "class"] as const) outcomes[holding] = await builderRun(fixture, service, builder, shape[holding]);
        expect(outcomes["own"], `${name} ${field}: the option changes what the caller sees`).not.toEqual(outcomes["default"]);
        expect({ base: outcomes["base"], class: outcomes["class"] }).toEqual({ base: outcomes["own"], class: outcomes["own"] });
      }, CASE_TIMEOUT_MS);
    }
  }
});
