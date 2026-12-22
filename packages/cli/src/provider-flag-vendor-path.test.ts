// Lead ruling 410: an exposed provider flag is never accepted and ignored, and no refusal repeats a flag it does not take.
//
// At acb935224:
// - Q1: `omega setup --provider <a vendor>` and `omega connect --provider <a vendor>` read the flag only to refuse a name that
//   is no vendor, so a vendor was ignored: the generic setup ran and exited 0. Now the flag sets up that vendor: one already
//   set up is reported ready, in a terminal setup asks for its key straight away (a local model server needs none), and where
//   that cannot run (no terminal, `--json`, a headless flag) the flag is refused with exit 2, naming the command that does it.
// - Q2: `omega mcp serve` refused a flag it does not take as `unknown flag <the flag as typed>.`, a value glued to it included.
//   Now it names the flag only by its position, `serve` being argument 1.
// - Q3: `omega models --provider <a far name>` pointed to `omega models` and listed no id. Now it lists every provider id the
//   catalog has, after the closest ones when one is close.
// - Q4: `omega code-worker --provider=<name>` with no subcommand was `Unknown code-worker command: --provider` (exit 1). Now it
//   is the refusal it gets after a subcommand, with exit 2.
//
// Every command runs in this process with a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR and no vendor key unless a row gives a
// stand-in one, through the CLI's own entry (`runMain`), or, for a setup in a terminal, `setupCommand` with an injected prompt.
// A network guard resolves every name to 127.0.0.1 and sends every socket to a recording listener there; each row asserts
// that nothing tried to reach any host. No model is called. Every value below is built here, at run time.
import dns from "node:dns";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { API_KEY_ENV, CONNECT_VENDORS, vendorForBackend } from "./connect/backend.js";
import { OmegaConnectStore, type ConnectVendor } from "./connect/store.js";
import { LOCAL_SERVER_VENDORS } from "./connect/vendor-argument.js";
import { vendorApiKeyCheckEndpoint } from "./providers/live-key-check.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SRC, "..", "..", "..");
const STAND_IN_KEY = ["stand", "in", "key", "for", "setup"].join("-");
const VENDOR_KEYS = [...new Set([...Object.values(API_KEY_ENV), "OPENAI_API_KEY", "GOOGLE_API_KEY", "OMEGA_MODEL_API_KEY", "OMEGA_MODEL_BASE_URL", "OPENAI_BASE_URL", "OMEGA_PROVIDERS_FILE", "OMEGA_CHAT_LIVE", "OLLAMA_HOST", "OLLAMA_MODEL", "LMSTUDIO_MODEL"])];
const KEYED = CONNECT_VENDORS.filter((vendor) => !LOCAL_SERVER_VENDORS.includes(vendor));

// ---- the network guard: stand-in DNS and a recording listener on 127.0.0.1 ----------------------------------------
const attempts: string[] = [];
let listener: net.Server;
let port = 0;
const realLookup = dns.lookup;
const realPromisesLookup = dns.promises.lookup;
const realConnect = net.Socket.prototype.connect;

beforeAll(async () => {
  listener = net.createServer((socket) => {
    attempts.push("received a connection");
    socket.end("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n");
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  port = (listener.address() as net.AddressInfo).port;
  dns.lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    attempts.push(`dns ${hostname}`);
    const done = (typeof options === "function" ? options : callback) as (...args: unknown[]) => void;
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
    queueMicrotask(() => (all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)));
  }) as typeof dns.lookup;
  dns.promises.lookup = (async (hostname: string) => (attempts.push(`dns ${hostname}`), { address: "127.0.0.1", family: 4 })) as typeof dns.promises.lookup;
  net.Socket.prototype.connect = function recordedConnect(this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const options = typeof first === "object" && first !== null ? first as { host?: string; port?: number | string; path?: string } : undefined;
    if (options?.path !== undefined || typeof first === "string") return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    attempts.push(`connect ${String(options?.host ?? args[1])}:${String(options?.port ?? first)}`);
    const callback = args.find((value) => typeof value === "function");
    return (realConnect as (...a: unknown[]) => net.Socket).call(this, { ...(options ?? {}), host: "127.0.0.1", port, lookup: undefined }, ...(callback !== undefined ? [callback] : []));
  } as typeof realConnect;
  // As the bin does (index.ts imports it first): a command module loaded on dispatch may load node:sqlite inside a run.
  await import("./quiet-sqlite-warning.js");
  await import("./cli-main.js");
}, 120_000);

afterAll(async () => {
  dns.lookup = realLookup;
  dns.promises.lookup = realPromisesLookup;
  net.Socket.prototype.connect = realConnect;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
});

let home: string;
let previousCwd: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-provider-flag-path-"));
  previousCwd = process.cwd();
  process.chdir(home);
  process.exitCode = undefined;
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, ".omega-brain"));
  vi.stubEnv("OMEGA_NO_UPDATE_CHECK", "1");
  vi.stubEnv("PATH", path.join(home, "empty-path"));
  for (const key of VENDOR_KEYS) vi.stubEnv(key, undefined);
  attempts.length = 0;
  writeFileSync(path.join(home, "agent.json"), JSON.stringify({ id: "a", name: "A", instructions: "be brief", model: "echo" }));
});

afterEach(() => {
  process.chdir(previousCwd);
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

interface Ran { readonly exit: number; readonly stdout: string; readonly stderr: string; readonly network: readonly string[] }

/** `omega <argv>` through `runMain`, as the bin runs it (standard input is no terminal here). */
async function omega(argv: readonly string[]): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => (out.push(String(chunk)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (err.push(String(chunk)), true)),
    vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => void out.push(`${values.join(" ")}\n`)),
    vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => void err.push(`${values.join(" ")}\n`))
  ];
  let exit: number;
  try {
    const { runMain } = await import("./cli-main.js");
    try {
      await runMain([...argv]);
      exit = Number(process.exitCode ?? 0);
    } catch (error) {
      err.push(`${(error as Error).message}\n`);
      exit = 1;
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
    process.exitCode = undefined;
  }
  const stderr = err.join("").replace(/^\[omega\] Upgraded local user data to v[^\n]*\n/gm, "");
  return { exit, stdout: out.join(""), stderr, network: [...attempts] };
}

/** `omega setup <argv>` in a terminal: each question it asks is recorded and answered from `answers`. */
/** Every vendor's API-key check URL: setup verifies a stored key with one request there, answered 200 by the stand-in. */
const KEY_CHECK_URLS = new Set(CONNECT_VENDORS.map((vendor) => vendorApiKeyCheckEndpoint(vendor)?.url).filter((url): url is string => url !== undefined));

async function setupInTerminal(argv: readonly string[], answers: readonly string[], models?: readonly string[]): Promise<Ran & { readonly questions: readonly string[]; readonly probes: readonly string[]; readonly keyChecks: readonly string[] }> {
  const { setupCommand } = await import("./setup-command.js");
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const probes: string[] = [];
  const keyChecks: string[] = [];
  const queue = [...answers];
  const exit = await setupCommand([...argv], {
    stdout: { write: (chunk: string) => (out.push(chunk), true) },
    stderr: { write: (chunk: string) => (err.push(chunk), true) },
    env: process.env,
    workspaceRoot: home,
    fetch: async (url) => {
      const endpoint = String(url);
      if (KEY_CHECK_URLS.has(endpoint)) {
        keyChecks.push(endpoint);
        return new Response("{}", { status: 200 });
      }
      probes.push(endpoint);
      if (models === undefined) throw new Error("stand-in: local server unavailable");
      if (endpoint === "http://localhost:11434/api/tags") return new Response(JSON.stringify({ models: models.map((name) => ({ name })) }));
      if (endpoint === "http://localhost:1234/v1/models") return new Response(JSON.stringify({ data: models.map((id) => ({ id })) }));
      throw new Error(`stand-in refuses unexpected endpoint: ${endpoint}`);
    },
    prompt: async (question: string) => (questions.push(question), queue.shift() ?? "")
  });
  return { exit, stdout: out.join(""), stderr: err.join(""), network: [...attempts], questions, probes, keyChecks };
}

async function storedVendors(): Promise<string[]> {
  const config = await new OmegaConnectStore({ env: process.env }).load();
  return Object.keys(config.credentials).sort();
}

const noTerminal = (vendor: ConnectVendor): string =>
  `omega setup --provider ${vendor} asks for the ${vendor} key in a terminal, and there is none here, so nothing was stored. ` +
  `Store it with: omega login ${vendor} --api-key --key <key>\n`;
/** Where each local model server is started and found (follow-up of 2026-10-26: it named only the chat command). */
const START: Partial<Record<ConnectVendor, string>> = {
  ollama: "Start the Ollama server (ollama serve), which omega chat looks for at OLLAMA_HOST or else http://localhost:11434/v1, then run: omega chat --backend ollama",
  lmstudio: "Start the LM Studio server, which omega chat looks for at http://localhost:1234/v1, then run: omega chat --backend lmstudio"
};
const keyless = (vendor: ConnectVendor): string =>
  `${vendor} is a local model server and needs no key, so nothing was stored. ${START[vendor]}\n`;

describe("lead ruling 410 Q1: omega setup and omega connect --provider <a vendor> set up that vendor, or exit 2 naming the command that does", () => {
  it.each(CONNECT_VENDORS)("--provider %s in a terminal asks for that vendor's key straight away, never which vendor, and stores it (a local server needs none)", async (vendor) => {
    const local = LOCAL_SERVER_VENDORS.includes(vendor);
    const ran = await setupInTerminal(["--provider", vendor], [local ? "" : STAND_IN_KEY]);
    // Enter probes a local server; an unavailable one must not claim successful setup.
    expect([ran.exit, ran.stderr, ran.network]).toEqual([local ? 1 : 0, "", []]);
    expect(ran.questions).toHaveLength(1);
    expect(ran.questions[0]).toBe(local
      ? `${vendor} is a local model server and needs no key. Paste one only if your server asks for it, else press Enter: `
      : `Paste your ${vendor} API key (input hidden): `);
    expect(ran.stdout).not.toContain("Configure which?");
    expect(ran.stdout).not.toContain("Ways to connect");
    expect(ran.stdout).not.toContain(STAND_IN_KEY);
    if (local) {
      expect(ran.probes).toEqual([vendor === "ollama" ? "http://localhost:11434/api/tags" : "http://localhost:1234/v1/models"]);
      expect(existsSync(path.join(home, ".omega", "config.json"))).toBe(false);
      expect(ran.stdout).toContain(`Nothing stored. ${START[vendor]}\n`);
      expect(ran.stdout).not.toContain("omega login");
      expect(await storedVendors()).toEqual([]);
    } else {
      expect(ran.probes).toEqual([]);
      // The only request is the key check at the vendor's own endpoint, when it has one.
      const check = vendorApiKeyCheckEndpoint(vendor)?.url;
      for (const url of ran.keyChecks) expect(url).toBe(check);
      expect(ran.keyChecks.length).toBeLessThanOrEqual(1);
      if (check !== undefined) {
        expect(ran.stdout).toContain(`\u2713 Stored ${vendor} API key.`);
      } else {
        expect(ran.stdout).toContain(`\u2713 Stored ${vendor} API key (saved unverified`);
      }
      expect(await storedVendors()).toEqual([vendor]);
    }
  }, 60_000);

  it.each(LOCAL_SERVER_VENDORS)("--provider %s with a reachable local model saves the backend/model without storing a key", async (vendor) => {
    const model = "fixture-model";
    const ran = await setupInTerminal(["--provider", vendor], [""], [model]);
    expect([ran.exit, ran.stderr, ran.network]).toEqual([0, "", []]);
    expect(ran.questions).toEqual([`${vendor} is a local model server and needs no key. Paste one only if your server asks for it, else press Enter: `]);
    expect(ran.probes).toEqual([vendor === "ollama" ? "http://localhost:11434/api/tags" : "http://localhost:1234/v1/models"]);
    expect(JSON.parse(readFileSync(path.join(home, ".omega", "config.json"), "utf8"))).toMatchObject({ backend: vendor, model });
    expect(await storedVendors()).toEqual([]);
    expect(ran.stdout).toContain(`Saved: \`omega chat\` now uses ${vendor}/${model}`);
    expect(ran.stdout).not.toContain("omega login");
  });

  it.each(CONNECT_VENDORS)("omega setup --provider %s and omega connect --provider=<it> with no terminal: exit 2 naming omega login, or a local server's chat command (exit 0)", async (vendor) => {
    for (const argv of [["setup", "--provider", vendor], ["connect", `--provider=${vendor}`]]) {
      const ran = await omega(argv);
      const local = LOCAL_SERVER_VENDORS.includes(vendor);
      expect(ran, argv.join(" ")).toEqual(local
        ? { exit: 0, stdout: keyless(vendor), stderr: "", network: [] }
        : { exit: 2, stdout: "", stderr: noTerminal(vendor), network: [] });
    }
    expect(existsSync(path.join(home, ".omega", "connect.json"))).toBe(false);
  }, 60_000);

  it.each(KEYED)("the command the refusal names stores the key (omega login %s --api-key --key <stand-in>), and then --provider reports the vendor ready", async (vendor) => {
    const login = await omega(["login", vendor, "--api-key", "--key", STAND_IN_KEY]);
    expect([login.exit, login.network]).toEqual([0, []]);
    expect(login.stdout).toContain(`Stored ${vendor} API key`);
    expect(login.stdout + login.stderr).not.toContain(STAND_IN_KEY);
    const ready = await omega(["setup", "--provider", vendor]);
    expect([ready.exit, ready.stderr, ready.network]).toEqual([0, "", []]);
    expect(ready.stdout).toContain(`\u2713 Credentials ready for: ${vendor} (apiKey, stored).\n`);
  }, 60_000);

  it("a key in the vendor's variable counts too, and only the vendor named counts: another vendor's key leaves it refused", async () => {
    vi.stubEnv(API_KEY_ENV.groq, STAND_IN_KEY);
    const ready = await omega(["setup", "--provider", "groq"]);
    expect([ready.exit, ready.stderr, ready.network]).toEqual([0, "", []]);
    expect(ready.stdout).toContain(`\u2713 Credentials ready for: groq (apiKey via ${API_KEY_ENV.groq}).\n`);
    expect(ready.stdout).not.toContain(STAND_IN_KEY);
    const other = await omega(["setup", "--provider", "openai"]);
    expect(other).toEqual({ exit: 2, stdout: "", stderr: noTerminal("openai"), network: [] });
  }, 60_000);

  it("--add or --force asks a terminal for the named vendor's key again, and with no terminal exits 2", async () => {
    expect((await omega(["login", "openai", "--api-key", "--key", STAND_IN_KEY])).exit).toBe(0);
    const again = await setupInTerminal(["--provider", "openai", "--force"], [`${STAND_IN_KEY}-2`]);
    expect([again.exit, again.questions, again.network]).toEqual([0, ["Paste your openai API key (input hidden): "], []]);
    for (const extra of ["--force", "--add"]) {
      // It says the vendor is ready, as setup does, then cannot ask for the new key.
      const ran = await omega(["setup", "--provider", "openai", extra]);
      expect([ran.exit, ran.stderr, ran.network], extra).toEqual([2, noTerminal("openai"), []]);
      expect(ran.stdout, extra).toMatch(/^\u2713 Credentials ready for: openai \(apiKey, stored\)\.\n/);
    }
    // A local model server still exits 2, naming its server, never omega login (follow-up of 2026-10-26).
    expect(await omega(["setup", "--provider", "ollama", "--force"])).toEqual({
      exit: 2,
      stdout: "",
      stderr: `omega setup --provider ollama --force asks in a terminal for an optional key, and there is none here, so nothing was stored. ollama is a local model server and needs no key. ${START.ollama}\n`,
      network: []
    });
  }, 60_000);

  it("an alias names its vendor: --provider claude asks for the anthropic key, --provider=gpt refuses as openai", async () => {
    const claude = await setupInTerminal(["--provider", "claude"], [STAND_IN_KEY]);
    expect([claude.exit, claude.questions]).toEqual([0, ["Paste your anthropic API key (input hidden): "]]);
    expect(await omega(["connect", "--provider=gpt"])).toEqual({ exit: 2, stdout: "", stderr: noTerminal("openai"), network: [] });
  }, 60_000);

  it.each(CONNECT_VENDORS)("--json and the headless flags do not read --provider %s: exit 2, naming the answers' backend, which that setup reads", async (vendor) => {
    for (const extra of [["--json"], ["--answers", "{}", "--dry-run", "--check"], ["--dry-run"]]) {
      const ran = await omega(["setup", "--provider", vendor, ...extra]);
      expect([ran.exit, ran.stdout, ran.network], extra.join(" ")).toEqual([2, "", []]);
      expect(ran.stderr, extra.join(" ")).toContain("--json and the headless flags (--answers, --dry-run, --check, --smoke, --live, --model-smoke, --apply, --write) do not read --provider, so nothing was run.");
      expect(ran.stderr, extra.join(" ")).toContain(`Name the backend in the answers instead: omega setup --answers '{"backend":"${vendor}"}' --dry-run --check`);
      expect(ran.stderr.includes(`omega login ${vendor} --api-key --key <key>`), extra.join(" ")).toBe(!LOCAL_SERVER_VENDORS.includes(vendor));
    }
    const named = await omega(["setup", "--answers", JSON.stringify({ backend: vendor }), "--dry-run", "--check", "--json"]);
    expect(named.network).toEqual([]);
    const receipt = JSON.parse(named.stdout) as { setupBootstrap: { reason?: string; plan?: { proposedConfig: { backend?: string } } } };
    expect(receipt.setupBootstrap.reason).not.toBe("unknown_backend");
    expect(vendorForBackend(receipt.setupBootstrap.plan?.proposedConfig.backend)).toBe(vendor);
    expect(existsSync(path.join(home, ".omega", "chat.config.json"))).toBe(false);
  }, 60_000);

  it("a --provider with no name after it is refused with exit 2, nothing read or written (at acb935224: ignored, exit 0)", async () => {
    const missing = "omega setup: --provider needs a vendor name after it, such as openai, so nothing was run. Leave it out to choose one, or run: omega setup --provider <vendor>\n";
    for (const argv of [["setup", "--provider"], ["setup", "--provider", ""], ["setup", "--provider="], ["connect", "--provider", "--add"], ["setup", "--provider", " ", "--json"]]) {
      expect(await omega(argv), argv.join(" ")).toEqual({ exit: 2, stdout: "", stderr: missing, network: [] });
    }
    expect(existsSync(path.join(home, ".omega", "connect.json"))).toBe(false);
  }, 60_000);

  it("controls: setup with no --provider is unchanged, and its help names --provider and what it does", async () => {
    const plain = await omega(["setup"]);
    expect([plain.exit, plain.stderr]).toEqual([0, ""]);
    expect(plain.stdout).toContain("omega setup is interactive");
    const picker = await setupInTerminal([], ["skip"]);
    expect(picker.questions[0]).toMatch(/^Configure which\? \[(?:claude-code\/)?anthropic\//);
    const help = await omega(["setup", "--help"]);
    expect(help.exit).toBe(0);
    expect(help.stdout).toContain("omega setup [--provider <vendor>] [--add] [--force]\n");
    // Lead ruling 497 (1): the exit codes with no terminal, as the code gives them (provider-flag-exact-exits.test.ts runs each).
    expect(help.stdout).toContain("--provider <vendor> sets up that vendor: one whose key is stored or set is reported ready, and in\n");
    expect(help.stdout).toContain("terminal, ollama and lmstudio exit 0 with nothing stored, a ready vendor exits 0, and any other\n");
    expect(help.stdout).toContain("vendor exits 2 naming omega login <vendor> --api-key --key <key>, as every vendor that needs a key\n");
    expect(help.stdout).toContain("does with --add or --force; with either, ollama and lmstudio exit 2 naming how to start their\n");
  }, 60_000);
});

describe("lead ruling 410 Q2: omega mcp serve names a flag it does not take only by its position", () => {
  const usage = "usage: omega mcp serve --spec <file>";
  it.each([
    [["--spec", "agent.json", "--stdio-only"], 4],
    [["--bogus"], 2],
    [["--http", "--port", "0", "-x"], 5],
    [["--spec-file"], 2]
  ])("omega mcp serve %j: exit 2, `an unrecognised option (argument %i)`, none of the flag shown (at acb935224: `unknown flag <it>.`)", async (given, position) => {
    const ran = await omega(["mcp", "serve", ...given]);
    expect([ran.exit, ran.stdout, ran.network]).toEqual([2, "", []]);
    expect(ran.stderr).toMatch(new RegExp(`^omega mcp serve: an unrecognised option \\(argument ${position}\\)\\.\\n${usage}`));
    expect(ran.stderr).not.toContain("unknown flag");
    expect(ran.stderr).not.toContain(given.at(-1)!);
  }, 60_000);

  it("a value glued to a flag with no separator is shown nowhere", async () => {
    const glued = ["glued", "value", "built", "here"].join("-");
    for (const flag of [["--api", "key"].join("-"), ["--tool", "name"].join("-")]) {
      const ran = await omega(["mcp", "serve", "--spec", "agent.json", `${flag}${glued}`]);
      expect([ran.exit, ran.stdout, ran.network], flag).toEqual([2, "", []]);
      expect(ran.stderr.split("\n")[0], flag).toBe("omega mcp serve: an unrecognised option (argument 4).");
      for (let index = 0; index + 6 <= glued.length; index += 1) expect(ran.stderr, flag).not.toContain(glued.slice(index, index + 6));
    }
  }, 60_000);
});

describe("lead ruling 410 Q3: omega models --provider lists the known provider ids, after the closest ones when one is close", () => {
  it("a far name: not shown, no closest line, and every provider id `omega models --json` lists (at acb935224: a pointer to omega models)", async () => {
    const far = ["qvxlmor", "tzwpka", "jbyhudse"].join("-");
    const listed = (JSON.parse((await omega(["models", "--json"])).stdout) as { providers: { id: string }[] }).providers.map((provider) => provider.id);
    for (const json of [false, true]) {
      const ran = await omega(["models", "--provider", far, ...(json ? ["--json"] : [])]);
      expect([ran.exit, ran.network]).toEqual([2, []]);
      const text = json ? ran.stderr : ran.stdout;
      expect(json ? ran.stdout : ran.stderr).toBe("");
      const known = /^No provider: the --provider name given \(not shown\)\. None of the known names is close\. Known: (.+)\.\n$/.exec(text);
      expect(known, text).not.toBeNull();
      expect(known![1]!.split(", ").sort()).toEqual([...listed].sort());
      expect(text).not.toContain(far.slice(0, 6));
    }
  }, 60_000);

  it.each([["opneai", "openai"], ["anthropc", "anthropic"], ["grq", "groq"]])("a near typo %s keeps its closest line, then the known ids", async (typo, closest) => {
    const ran = await omega(["models", "--provider", typo]);
    expect([ran.exit, ran.network]).toEqual([2, []]);
    expect(ran.stdout).toMatch(new RegExp(`^No provider "${typo}"\\. Closest: ${closest}[.,].*Known: anthropic, openai, `));
  }, 60_000);
});

describe("lead ruling 410 Q4: omega code-worker --provider=<name> with no subcommand exits 2 with the refusal it gets after one", () => {
  const EQUALS = "omega code-worker does not read --provider=<value>: give --provider and its value as two arguments (--provider <value>), or --provider alone if it takes no value.\n";

  it.each([["--provider=opneai"], ["--provider=echo"], ["--provider="], ["--provider=echo", "chat", "--task", "say hi"]])("omega code-worker %s ...: exit 2, the = refusal, nothing run or sent (at acb935224: exit 1, Unknown code-worker command)", async (...argv) => {
    expect(await omega(["code-worker", ...argv])).toEqual({ exit: 2, stdout: "", stderr: EQUALS, network: [] });
  }, 60_000);

  it("the same text as after a subcommand; the = form of any other flag in its place keeps its own exit 1", async () => {
    vi.stubEnv("OPENAI_API_KEY", STAND_IN_KEY);
    const after = await omega(["code-worker", "chat", "--provider=opneai", "--task", "say hi", "--sandbox-root", "never-made"]);
    expect([after.exit, after.stderr]).toEqual([2, EQUALS]);
    const other = await omega(["code-worker", "--sandbox-root=never-made"]);
    expect([other.exit, other.network]).toEqual([1, []]);
    expect(other.stderr).toContain("Unknown code-worker command: ");
  }, 60_000);

  it("the exit-code reference runs this case and the setup one, and its sentences say what they print", async () => {
    const { COMMAND_EXIT_CODES, SECTIONS } = await import(path.join(REPO, "scripts", "docs", "generate-exit-codes-reference.mjs")) as {
      COMMAND_EXIT_CODES: Record<string, Record<number, string>>;
      SECTIONS: { cases: { args: string[]; expect: number; says: string | RegExp }[] }[];
    };
    const cases = SECTIONS.flatMap((section) => section.cases);
    for (const args of [["code-worker", "--provider=opneai"], ["setup", "--provider", "openai"]]) {
      const entry = cases.find((item) => item.args.join(" ") === args.join(" "));
      expect(entry, args.join(" ")).toBeDefined();
      const ran = await omega(args);
      expect(ran.exit, args.join(" ")).toBe(entry!.expect);
      expect(ran.stdout + ran.stderr, args.join(" ")).toContain(entry!.says as string);
    }
    expect(COMMAND_EXIT_CODES["code-worker"]![2]).toContain("`--provider=<name>`, after a subcommand other than `eval` or in its place");
    expect(COMMAND_EXIT_CODES.setup![2]).toContain("with no terminal to ask for its key (the message names `omega login <vendor> --api-key --key <key>`)");
    expect(COMMAND_EXIT_CODES.mcp![2]).toContain("a flag it does not take, which the message names only by its position (`serve` is argument 1)");
    expect(COMMAND_EXIT_CODES.model![2]).toContain("every provider id the catalog has");
  }, 60_000);
});
