// Lead ruling 497 (PROVIDER-UNKNOWN-REFUSE-b-d). At bb094e718b:
// - (1) the sentences on when `omega setup --provider <vendor>` and `omega connect --provider <vendor>` exit 0 or 2 with no
//   terminal said "exits 2 unless the vendor is ready" and "with no terminal for a vendor that needs a key ... exit 2". The
//   code gives exit 0 for ollama and lmstudio (they need no key, so nothing is stored) and for a ready vendor, exit 2 for any
//   other vendor, exit 2 for every vendor with --add or --force, and exit 2 with --json or a headless flag. Each surface now
//   says so, and a row below runs each claim through the CLI.
// - (2)(iii) `omega mcp serve --backend=openai` read only "an unrecognised option (argument 2)", with no pointer.
// - (3) `omega models --provider` with nothing after it listed every provider (exit 0), and `--provider --json` read the flag
//   as an id. Now: exit 2, a named missing-id refusal, nothing listed.
// - (4) `omega web` printed a flag it does not take as typed (`unknown flag <it>.`), a value glued to it included.
// - (5) `omega code-worker --provider <name>` with no subcommand was "Unknown code-worker command: --provider" (exit 1), where
//   the `=` refusal's advice leads.
//
// Follow-up of 2026-10-26 (PROVIDER-UNKNOWN-REFUSE-b-e): ollama and lmstudio with --add or --force and no terminal still exit 2, but
// name how to start the server and chat instead of `omega login`, and with neither flag their exit 0 names the server too; the
// claims below say so (provider-local-server-and-providerless.test.ts has the new rows).
//
// Every command runs in this process through the CLI's own entry (`runMain`), with a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR,
// no vendor key unless a row gives a stand-in one, and standard input that is no terminal. A network guard resolves every name
// to 127.0.0.1 and sends every socket to a recording listener there; each row asserts that nothing tried to reach any host. No
// model is called. Every value below is a constant or built here at run time.
import dns from "node:dns";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { API_KEY_ENV, CONNECT_VENDORS } from "./connect/backend.js";
import type { ConnectVendor } from "./connect/store.js";
import { LOCAL_SERVER_VENDORS } from "./connect/vendor-argument.js";
import { CODE_WORKER_SPEND_READING_SUBCOMMANDS } from "./code-worker-equals-form.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SRC, "..", "..", "..");
const STAND_IN_KEY = ["stand", "in", "key", "exact", "exits"].join("-");
const VENDOR_KEYS = [...new Set([...Object.values(API_KEY_ENV), "OPENAI_API_KEY", "GOOGLE_API_KEY", "OMEGA_MODEL_API_KEY", "OMEGA_MODEL_BASE_URL", "OPENAI_BASE_URL", "OMEGA_PROVIDERS_FILE", "OMEGA_CHAT_LIVE"])];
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
  home = mkdtempSync(path.join(tmpdir(), "omega-provider-exact-exits-"));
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

const connectStore = (): string => path.join(home, ".omega", "connect.json");
const login = (vendor: ConnectVendor): string => `omega login ${vendor} --api-key --key <key>`;
const noTerminal = (vendor: ConnectVendor): string =>
  `omega setup --provider ${vendor} asks for the ${vendor} key in a terminal, and there is none here, so nothing was stored. Store it with: ${login(vendor)}\n`;
/** Where each local model server is started and found, as constants (provider-local-server-and-providerless.test.ts pins them). */
const START: Partial<Record<ConnectVendor, string>> = {
  ollama: "Start the Ollama server (ollama serve), which omega chat looks for at OLLAMA_HOST or else http://localhost:11434/v1, then run: omega chat --backend ollama",
  lmstudio: "Start the LM Studio server, which omega chat looks for at http://localhost:1234/v1, then run: omega chat --backend lmstudio"
};
const localServerNextStep = (vendor: ConnectVendor): string => START[vendor] ?? `(no start line for ${vendor})`;
const keyless = (vendor: ConnectVendor): string =>
  `${vendor} is a local model server and needs no key, so nothing was stored. ${localServerNextStep(vendor)}\n`;
/** A local model server with --add or --force (`asked`) and no terminal: exit 2, its server named, never `omega login`. */
const localAsked = (vendor: ConnectVendor, asked: string): string =>
  `omega setup --provider ${vendor} ${asked} asks in a terminal for an optional key, and there is none here, so nothing was stored. ` +
  `${vendor} is a local model server and needs no key. ${localServerNextStep(vendor)}\n`;
/** No 6-character piece of `value` appears in `text`. */
function showsNoPieceOf(text: string, value: string): boolean {
  for (let index = 0; index + 6 <= value.length; index += 1) if (text.includes(value.slice(index, index + 6))) return false;
  return true;
}

// ---- (1) every sentence on the no-terminal exits, and a row for each claim it makes -----------------------------------

/** The claims every surface makes; each names the row below that runs it. */
type Claim = "local-exit-0" | "ready-exit-0" | "keyed-exit-2" | "add-force-exit-2" | "local-add-force-exit-2" | "headless-exit-2";

async function surfaces(): Promise<{ readonly surface: string; readonly text: string; readonly says: Record<Claim, readonly string[]> }[]> {
  const read = (file: string): string => readFileSync(path.join(REPO, file), "utf8");
  const line = (file: string, start: string): string => read(file).split("\n").find((item) => item.startsWith(start)) ?? `(no line in ${file} starts with ${start})`;
  const { COMMAND_EXIT_CODES, SECTIONS } = await import(path.join(REPO, "scripts", "docs", "generate-exit-codes-reference.mjs")) as {
    COMMAND_EXIT_CODES: Record<string, Record<number, string>>;
    SECTIONS: { cases: { args: string[]; note: string }[] }[];
  };
  const setupCase = SECTIONS.flatMap((section) => section.cases).find((item) => item.args.join(" ") === "setup --provider openai");
  const help = (await omega(["setup", "--help"])).stdout.replace(/\n/g, " ");
  const hasChangeset = existsSync(path.join(REPO, ".changeset/unknown-provider-refused.md"));
  return [
    ...(hasChangeset ? [
    {
      surface: "the changeset's Upgrade line",
      text: line(".changeset/unknown-provider-refused.md", "Upgrade:"),
      says: {
        "local-exit-0": ["exits 0 for a ready vendor and for `ollama` and `lmstudio` (nothing is stored)"],
        "ready-exit-0": ["exits 0 for a ready vendor"],
        "keyed-exit-2": ["exits 2 for any other vendor", "`omega login <vendor> --api-key --key <key>`"],
        "add-force-exit-2": ["and for every vendor with `--add` or `--force`"],
        "local-add-force-exit-2": ["and for `ollama` and `lmstudio` start the server and leave out `--add` and `--force`"],
        "headless-exit-2": []
      }
    },
    {
      surface: "the changeset's body",
      text: read(".changeset/unknown-provider-refused.md").split("\n\n").find((paragraph) => paragraph.startsWith("Breaking:")) ?? "",
      says: {
        "local-exit-0": ["With no terminal, a ready vendor exits 0, and so do `ollama` and `lmstudio`, which need no key, with nothing stored"],
        "ready-exit-0": ["With no terminal, a ready vendor exits 0"],
        "keyed-exit-2": ["any other vendor exits 2 naming `omega login <vendor> --api-key --key <key>`"],
        "add-force-exit-2": ["and so does every vendor that needs a key with `--add` or `--force`"],
        "local-add-force-exit-2": ["while `ollama` and `lmstudio` with either exit 2 naming how to start their server"],
        "headless-exit-2": ["With `--json` or a headless flag, `--provider` is refused with exit 2"]
      }
    },
    ] : []),
    {
      surface: "the CHANGELOG bullets (Breaking, and Fixed for a local server with --add or --force)",
      text: `${line("CHANGELOG.md", "- **`omega setup --provider <vendor>` and `omega connect --provider <vendor>` set up that vendor**")} ` +
        line("CHANGELOG.md", "- `omega setup --provider ollama` or `lmstudio`, and `omega connect`, with `--add` or `--force`"),
      says: {
        "local-exit-0": ["With no terminal, a ready vendor exits 0, and so do `ollama` and `lmstudio`, which need no key, with nothing stored."],
        "ready-exit-0": ["With no terminal, a ready vendor exits 0"],
        "keyed-exit-2": ["Any other vendor exits 2 naming `omega login <vendor> --api-key --key <key>`"],
        "add-force-exit-2": ["and so does every vendor that needs a key with `--add` or `--force`."],
        "local-add-force-exit-2": ["with `--add` or `--force` and no terminal still exit 2, now saying how to start that local server"],
        "headless-exit-2": ["`--json`, a headless flag or no name after `--provider` exits 2."]
      }
    },
    {
      surface: "help/upgrading.md",
      text: line("docs/public-docs/help/upgrading.md", "| `omega connect --provider <name>` and `omega setup --provider <name>` |"),
      says: {
        "local-exit-0": ["With no terminal: exit 0 for a ready vendor, and for `ollama` and `lmstudio`, which need no key, with nothing stored"],
        "ready-exit-0": ["With no terminal: exit 0 for a ready vendor"],
        "keyed-exit-2": ["exit 2 naming `omega login <vendor> --api-key --key <key>` for any other vendor"],
        "add-force-exit-2": ["and for every vendor that needs a key with `--add` or `--force`"],
        "local-add-force-exit-2": ["exit 2 naming how to start the server for `ollama` and `lmstudio` with either"],
        "headless-exit-2": ["`--json` or a headless flag: exit 2"]
      }
    },
    {
      surface: "chat/setup-and-login.md",
      text: line("docs/public-docs/chat/setup-and-login.md", "With no terminal, a ready vendor exits 0"),
      says: {
        "local-exit-0": ["and so do `ollama` and `lmstudio`, with nothing stored."],
        "ready-exit-0": ["With no terminal, a ready vendor exits 0"],
        "keyed-exit-2": ["Any other vendor exits 2, naming `omega login <vendor> --api-key --key <key>`"],
        "add-force-exit-2": ["and so does every vendor that needs a key with `--add` or `--force`."],
        "local-add-force-exit-2": ["With either flag, `ollama` and `lmstudio` exit 2 and say how to start their server."],
        "headless-exit-2": ["Checked first, `--json` or a headless flag such as `--answers` exits 2"]
      }
    },
    {
      surface: "the CLI reference description (setup.json)",
      text: (JSON.parse(read("scripts/docs/cli-reference-docs/setup.json")) as { flags: Record<string, string> }).flags["--provider"] ?? "",
      says: {
        "local-exit-0": ["With no terminal, a ready vendor, `ollama` and `lmstudio` exit 0"],
        "ready-exit-0": ["With no terminal, a ready vendor"],
        "keyed-exit-2": ["any other vendor exits 2 naming `omega login <vendor> --api-key --key <key>`"],
        "add-force-exit-2": ["and so does every vendor that needs a key with `--add` or `--force`"],
        "local-add-force-exit-2": ["with either, `ollama` and `lmstudio` exit 2 naming how to start their server."],
        "headless-exit-2": ["Checked first, `--json` or a headless flag such as `--answers` exits 2"]
      }
    },
    {
      surface: "omega setup --help",
      text: help,
      says: {
        "local-exit-0": ["With no terminal, ollama and lmstudio exit 0 with nothing stored"],
        "ready-exit-0": ["a ready vendor exits 0"],
        "keyed-exit-2": ["any other vendor exits 2 naming omega login <vendor> --api-key --key <key>"],
        "add-force-exit-2": ["as every vendor that needs a key does with --add or --force"],
        "local-add-force-exit-2": ["with either, ollama and lmstudio exit 2 naming how to start their server."],
        "headless-exit-2": ["Before all of this, --json and the headless flags refuse --provider with exit 2"]
      }
    },
    {
      surface: "the exit-code reference's setup sentence and case note",
      text: `${COMMAND_EXIT_CODES.setup?.[2] ?? ""} ${setupCase?.note ?? ""}`,
      says: {
        "local-exit-0": ["With no terminal and neither flag, a ready vendor, `ollama` and `lmstudio` exit 0.", "`ollama` and `lmstudio`, which need no key, exit 0 with nothing stored"],
        "ready-exit-0": ["a vendor whose key is stored or set is reported ready and exits 0"],
        "keyed-exit-2": ["which is a vendor that needs a key and has none stored or set", "(the message names `omega login <vendor> --api-key --key <key>`)"],
        "add-force-exit-2": ["or any vendor that needs a key with `--add` or `--force`", "with `--add` or `--force`, every vendor that needs a key exits 2 this way"],
        "local-add-force-exit-2": ["`ollama` and `lmstudio` with `--add` or `--force` and no terminal (the message says how to start the server"],
        "headless-exit-2": ["checked first, with `--json` or a headless flag (the message names the answers' `backend`)"]
      }
    }
  ];
}

/** The wordings of bb094e718b that the code does not bear out. */
const INEXACT = [
  "exits 2 unless the vendor is ready",
  "with no terminal for a vendor that needs a key",
  "With no terminal (for a vendor that needs a key)",
  "a terminal is asked for its key",
  "Without a terminal to ask for a key, or with --json",
  "With no terminal for a vendor that needs a key, or with `--json`",
  // and of 44601f5ac8: with --add or --force, ollama and lmstudio named omega login too; now they name their server
  "and so does every vendor with `--add` or `--force`",
  "as every vendor does with --add or",
  "or any vendor with `--add` or `--force`;",
  "with `--add` or `--force`, every vendor exits 2 this way",
  "for any other vendor, and for every vendor with `--add` or `--force`"
];

describe("lead ruling 497 (1): each sentence on when setup and connect --provider exit 0 or 2 with no terminal says what the code does", () => {
  it("every surface makes each claim in its own words, and none keeps a wording of bb094e718b that the code does not bear out", async () => {
    for (const { surface, text, says } of await surfaces()) {
      for (const [claim, phrases] of Object.entries(says)) {
        for (const phrase of phrases) expect(text, `${surface}: ${claim}`).toContain(phrase);
      }
      for (const phrase of INEXACT) expect(text, surface).not.toContain(phrase);
    }
  }, 60_000);

  it.each(LOCAL_SERVER_VENDORS)("local-exit-0: setup and connect --provider %s with no terminal exit 0 with nothing stored, as they need no key, naming the server (setup-provider-flag.ts:80-85)", async (vendor) => {
    for (const argv of [["setup", "--provider", vendor], ["connect", "--provider", vendor], ["setup", `--provider=${vendor}`]]) {
      expect(await omega(argv), argv.join(" ")).toEqual({ exit: 0, stdout: keyless(vendor), stderr: "", network: [] });
    }
    expect(existsSync(connectStore())).toBe(false);
  }, 60_000);

  it("ready-exit-0: a vendor whose key is stored, or set in its variable, is reported ready with exit 0 and nothing asked", async () => {
    expect((await omega(["login", "openai", "--api-key", "--key", STAND_IN_KEY])).exit).toBe(0);
    const stored = await omega(["connect", "--provider", "openai"]);
    expect([stored.exit, stored.stderr, stored.network]).toEqual([0, "", []]);
    expect(stored.stdout).toMatch(/^\u2713 Credentials ready for: openai \(apiKey, stored\)\.\n/);
    vi.stubEnv(API_KEY_ENV.mistral, STAND_IN_KEY);
    const set = await omega(["setup", "--provider", "mistral"]);
    expect([set.exit, set.stderr, set.network]).toEqual([0, "", []]);
    expect(set.stdout).toContain(`\u2713 Credentials ready for: mistral (apiKey via ${API_KEY_ENV.mistral}).\n`);
    expect(stored.stdout + set.stdout).not.toContain(STAND_IN_KEY);
  }, 60_000);

  it.each(KEYED)("keyed-exit-2: setup --provider %s with no key stored or set and no terminal exits 2 naming its omega login, nothing stored", async (vendor) => {
    expect(await omega(["setup", "--provider", vendor])).toEqual({ exit: 2, stdout: "", stderr: noTerminal(vendor), network: [] });
    expect(existsSync(connectStore())).toBe(false);
  }, 60_000);

  it.each(CONNECT_VENDORS)("add-force-exit-2: setup --provider %s with --add or --force and no terminal exits 2 naming its omega login, ready or not (probe L5); local-add-force-exit-2: ollama and lmstudio name their server", async (vendor) => {
    for (const extra of ["--add", "--force"]) {
      const ran = await omega(["setup", "--provider", vendor, extra]);
      const refusal = LOCAL_SERVER_VENDORS.includes(vendor) ? localAsked(vendor, extra) : noTerminal(vendor);
      expect([ran.exit, ran.stdout, ran.stderr, ran.network], `${vendor} ${extra}`).toEqual([2, "", refusal, []]);
    }
    if (LOCAL_SERVER_VENDORS.includes(vendor)) return;
    expect((await omega(["login", vendor, "--api-key", "--key", STAND_IN_KEY])).exit).toBe(0);
    for (const extra of ["--add", "--force"]) {
      // Ready: it says so first, as setup does, then cannot ask for the new key.
      const ran = await omega(["connect", "--provider", vendor, extra]);
      expect([ran.exit, ran.stderr, ran.network], `${vendor} ${extra} (ready)`).toEqual([2, noTerminal(vendor), []]);
      expect(ran.stdout, `${vendor} ${extra} (ready)`).toMatch(new RegExp(`^\\u2713 Credentials ready for: ${vendor} \\(apiKey, stored\\)\\.\\n`));
    }
  }, 60_000);

  it.each(["openai", "ollama"] as const)("headless-exit-2: --json and each headless flag refuse --provider %s with exit 2, nothing run or written", async (vendor) => {
    const headless = [["--json"], ["--answers", "{}"], ["--dry-run"], ["--check"], ["--smoke"], ["--live"], ["--model-smoke"], ["--apply"], ["--write"]];
    for (const extra of headless) {
      const ran = await omega(["setup", "--provider", vendor, ...extra]);
      expect([ran.exit, ran.stdout, ran.network], extra.join(" ")).toEqual([2, "", []]);
      expect(ran.stderr, extra.join(" ")).toContain(`Name the backend in the answers instead: omega setup --answers '{"backend":"${vendor}"}' --dry-run --check`);
    }
    expect(existsSync(connectStore())).toBe(false);
    expect(existsSync(path.join(home, ".omega", "chat.config.json"))).toBe(false);
  }, 60_000);
});

// ---- (2)(iii) omega mcp serve: the = form of a flag it declares ------------------------------------------------------

describe("lead ruling 497 (2)(iii): omega mcp serve --<declared>=<value> names it by position and points to the two-argument form", () => {
  const usage = "usage: omega mcp serve --spec <file>";
  const value = ["zqx", "kwv", "jqp", "zyt", "hgw"].join(""); // no word of the usage text in it

  it.each([
    [["--backend"], 2, "; give --backend and its value as two arguments."],
    [["--spec", "agent.json", "--backend"], 4, "; give --backend and its value as two arguments."],
    [["--spec", "agent.json", "--http", "--port"], 5, "; give --port and its value as two arguments."],
    [["--spec", "agent.json", "--tool-name"], 4, "; give --tool-name and its value as two arguments."],
    [["--spec", "agent.json", "--http"], 4, "; give --http alone, as it takes no value."]
  ])("omega mcp serve %j=<value>: exit 2, argument %i, the pointer, the value shown nowhere", async (given, position, pointer) => {
    const argv = [...given.slice(0, -1), `${given.at(-1)!}=${value}`];
    const ran = await omega(["mcp", "serve", ...argv]);
    expect([ran.exit, ran.stdout, ran.network]).toEqual([2, "", []]);
    expect(ran.stderr.split("\n")[0]).toBe(`omega mcp serve: an unrecognised option (argument ${position})${pointer}`);
    expect(ran.stderr).toContain(`\n${usage}`);
    expect(showsNoPieceOf(ran.stderr, value)).toBe(true);
  }, 60_000);

  it("controls: an undeclared flag in either form, and a glued value, get no pointer; the two-argument form is read", async () => {
    for (const token of ["--bogus", `--bogus=${value}`, `--backend${value}`]) {
      const ran = await omega(["mcp", "serve", "--spec", "agent.json", token]);
      expect([ran.exit, ran.stderr.split("\n")[0]], token).toEqual([2, "omega mcp serve: an unrecognised option (argument 4)."]);
      expect(showsNoPieceOf(ran.stderr, value), token).toBe(true);
    }
    const two = await omega(["mcp", "serve", "--spec", "agent.json", "--backend", ["zq", "far", "vendor"].join("")]);
    expect([two.exit, two.network]).toEqual([2, []]);
    expect(two.stderr).toContain("provider unavailable: no backend");
  }, 60_000);
});

// ---- (3) omega models --provider with no id after it --------------------------------------------------------------

describe("lead ruling 497 (a): omega models --provider with no id after it exits 2 with a named refusal and lists nothing", () => {
  const MISSING = /^omega models: --provider needs a provider id after it, such as openai, so nothing was listed\. Known: (.+)\.\n$/;

  it("nothing after it, a flag next, --provider= or a blank id: exit 2, the known ids `omega models --json` lists, nothing listed (at bb094e718b: every provider, exit 0)", async () => {
    const listed = (JSON.parse((await omega(["models", "--json"])).stdout) as { providers: { id: string }[] }).providers.map((provider) => provider.id);
    for (const argv of [["models", "--provider"], ["models", "list", "--provider"], ["models", "--provider="], ["models", "--provider", ""], ["models", "--provider", " "], ["models", "--provider", "--grep", "gpt"]]) {
      const ran = await omega(argv);
      expect([ran.exit, ran.stderr, ran.network], argv.join(" ")).toEqual([2, "", []]);
      const known = MISSING.exec(ran.stdout);
      expect(known, `${argv.join(" ")}: ${ran.stdout}`).not.toBeNull();
      expect(known![1]!.split(", ").sort()).toEqual([...listed].sort());
    }
    for (const argv of [["models", "--provider", "--json"], ["models", "--json", "--provider"]]) {
      const ran = await omega(argv);
      expect([ran.exit, ran.stdout, ran.network], argv.join(" ")).toEqual([2, "", []]);
      expect(ran.stderr, argv.join(" ")).toMatch(MISSING);
    }
  }, 60_000);

  it("controls: --provider openai and --provider=openai list openai; a far name keeps Q3's refusal and list", async () => {
    for (const argv of [["models", "--provider", "openai", "--json"], ["models", "--provider=openai", "--json"]]) {
      const ran = await omega(argv);
      expect([ran.exit, ran.stderr, ran.network], argv.join(" ")).toEqual([0, "", []]);
      expect((JSON.parse(ran.stdout) as { providers: { id: string }[] }).providers.map((provider) => provider.id)).toEqual(["openai"]);
    }
    const far = ["qvxlmor", "tzwpka", "jbyhudse"].join("-");
    const ran = await omega(["models", "--provider", far]);
    expect([ran.exit, ran.network]).toEqual([2, []]);
    expect(ran.stdout).toMatch(/^No provider: the --provider name given \(not shown\)\. None of the known names is close\. Known: anthropic, openai, /);
  }, 60_000);
});

// ---- (4) omega web names a flag it does not take only by its position -----------------------------------------------

describe("lead ruling 497 (b): omega web names a flag it does not take only by its position, exit 2 as before", () => {
  const glued = ["glued", "value", "built", "here"].join("-");
  const HELP_LINE = "Run omega web --help for the flags it takes.\n";

  it.each([
    [["--prot", "0"], 1],
    [["--port", "abc", "--bogus"], 3],
    [["--allow-remote", "-x"], 2],
    [["--tools", "none", `--api-key${glued}`], 3]
  ])("omega web %j: exit 2, `an unrecognised option (argument %i)`, none of the flag shown (at bb094e718b: `unknown flag <it>.`)", async (given, position) => {
    const ran = await omega(["web", ...given]);
    expect(ran).toEqual({ exit: 2, stdout: "", stderr: `omega web: an unrecognised option (argument ${position}).\n${HELP_LINE}`, network: [] });
  }, 60_000);

  it("a value glued to a flag with no separator, or given after = to a flag it does not take, is shown nowhere", async () => {
    for (const token of [["--api", "key"].join("-") + glued, `--token=${glued}`]) {
      const ran = await omega(["web", token]);
      expect([ran.exit, ran.stdout, ran.stderr, ran.network]).toEqual([2, "", `omega web: an unrecognised option (argument 1).\n${HELP_LINE}`, []]);
      expect(showsNoPieceOf(ran.stderr, glued)).toBe(true);
    }
  }, 60_000);

  it("the = form of a flag it takes names that flag's two-argument form, never the value; --backend= keeps its own exit 1", async () => {
    const port = await omega(["web", `--port=${glued}`]);
    expect(port).toEqual({ exit: 2, stdout: "", stderr: `omega web: an unrecognised option (argument 1); give --port and its value as two arguments.\n${HELP_LINE}`, network: [] });
    const remote = await omega(["web", "--port", "abc", "--allow-remote=yes"]);
    expect([remote.exit, remote.stderr.split("\n")[0]]).toEqual([2, "omega web: an unrecognised option (argument 3); give --allow-remote alone, as it takes no value."]);
    const backend = await omega(["web", `--backend=${glued}`]);
    expect([backend.exit, backend.stdout, backend.network]).toEqual([1, "", []]);
    expect(backend.stderr).toContain("Use --backend VALUE; the --backend=VALUE form is not supported.");
    expect(showsNoPieceOf(port.stderr + backend.stderr, glued)).toBe(true);
  }, 60_000);

  it("controls: every flag omega web declares is still read, so the next refusal is the bad --port (exit 1), never an unrecognised option", async () => {
    const dir = path.join(home, "work");
    mkdirSync(dir);
    const rows: string[][] = [
      ["--backend", "echo"], ["--backend", "echo", "--model", "m"], ["--max-output-tokens", "100"], ["--spec", "agent.json"], ["--tools", "none"],
      ["--host", "127.0.0.1"], ["--host", "127.0.0.1", "--allow-remote"], ["--workspace", dir], ["--mind-dir", path.join(home, "mind")], []
    ];
    for (const given of rows) {
      const ran = await omega(["web", ...given, "--port", "abc"]);
      expect([ran.exit, ran.stdout, ran.network], given.join(" ")).toEqual([1, "", []]);
      expect(ran.stderr, given.join(" ")).toContain("--port must be a number from 0 to 65535.");
      expect(ran.stderr, given.join(" ")).not.toContain("unrecognised");
    }
    const stray = await omega(["web", "stray"]);
    expect([stray.exit, stray.stderr]).toEqual([2, `omega web: unexpected argument stray.\n${HELP_LINE}`]);
  }, 60_000);
});

// ---- (5) omega code-worker --provider <name> with no subcommand -----------------------------------------------------

describe("lead ruling 497 (c): omega code-worker --provider <name> with no subcommand exits 2 naming the subcommands", () => {
  const REFUSAL = "omega code-worker takes --provider after a subcommand, so nothing was run. Give one of chat, continue, repl, mailbox-run or daemon first, as in: omega code-worker chat --provider <name> --task <task>\n";

  it.each([[["--provider", "echo"]], [["--provider", "opneai"]], [["--provider"]], [["--provider", "echo", "chat", "--task", "say hi"]]])("omega code-worker %j: exit 2, the subcommands named, nothing run or sent (at bb094e718b: exit 1, Unknown code-worker command: --provider)", async (argv) => {
    vi.stubEnv("OPENAI_API_KEY", STAND_IN_KEY);
    expect(await omega(["code-worker", ...argv])).toEqual({ exit: 2, stdout: "", stderr: REFUSAL, network: [] });
  }, 60_000);

  it("the name is never shown, a secret-shaped one included", async () => {
    const shapedLikeOne = ["sk", "proj", ["zq7Xw2", "Lm9Pq4", "Rt8Vb3", "Nc6Yd1"].join("")].join("-");
    const ran = await omega(["code-worker", "--provider", shapedLikeOne]);
    expect([ran.exit, ran.stderr]).toEqual([2, REFUSAL]);
    expect(showsNoPieceOf(ran.stdout + ran.stderr, shapedLikeOne)).toBe(true);
  }, 60_000);

  it("following the = refusal's advice with no subcommand lands on this refusal, with exit 2", async () => {
    const equals = await omega(["code-worker", "--provider=echo"]);
    expect(equals.exit).toBe(2);
    expect(equals.stderr).toContain("give --provider and its value as two arguments (--provider <value>)");
    const advised = /\((--provider) <value>\)/.exec(equals.stderr)![1]!;
    expect(await omega(["code-worker", advised, "echo"])).toEqual({ exit: 2, stdout: "", stderr: REFUSAL, network: [] });
  }, 60_000);

  it("every subcommand it names builds the provider --provider names", async () => {
    const named = /Give one of (.+) first,/.exec((await omega(["code-worker", "--provider", "echo"])).stderr)?.[1]?.replace(" or ", ", ").split(", ") ?? [];
    expect(named).toEqual(["chat", "continue", "repl", "mailbox-run", "daemon"]);
    for (const subcommand of named) expect(CODE_WORKER_SPEND_READING_SUBCOMMANDS.has(subcommand), subcommand).toBe(true);
  }, 60_000);

  it("control: <subcommand> --provider <name> in an undecided work folder runs reduced, says so once on stderr and dials nothing", async () => {
    const work = path.join(home, "work");
    mkdirSync(work);
    const echo = await omega(["code-worker", "chat", "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory"]);
    expect([echo.exit, echo.network]).toEqual([0, []]);
    expect(echo.stderr.split("\n").filter((line) => line.length > 0)).toEqual([
      expect.stringContaining("omega code-worker: this directory is running REDUCED (directory trust)")
    ]);
    expect(echo.stderr).toContain(`run \`omega permissions trust-directory trusted\` in ${work}`);
    expect(JSON.parse(echo.stdout)).toMatchObject({ status: "succeeded", providerId: "echo", sandboxRoot: work });
  }, 60_000);

  it("controls: <subcommand> --provider <name> behaves as before; any other flag in the subcommand's place keeps its exit 1", async () => {
    const work = path.join(home, "work");
    mkdirSync(work);
    // The operator trusted this work folder: an undecided one runs reduced and says so on stderr.
    recordDirectoryTrustDecision({ workspaceRoot: work, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
    const echo = await omega(["code-worker", "chat", "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory"]);
    expect([echo.exit, echo.stderr, echo.network]).toEqual([0, "", []]);
    const typo = await omega(["code-worker", "chat", "--provider", "opneai", "--task", "say hi", "--sandbox-root", "never-made"]);
    expect([typo.exit, typo.network]).toEqual([2, []]);
    expect(typo.stderr).toContain("omega code-worker has no provider: the --provider name given (not shown), so nothing was run. Closest: openai.");
    for (const argv of [["--task", "say hi"], ["--sandbox-root=never-made"]]) {
      const ran = await omega(["code-worker", ...argv]);
      expect([ran.exit, ran.network], argv.join(" ")).toEqual([1, []]);
      expect(ran.stderr, argv.join(" ")).toContain("Unknown code-worker command: ");
    }
  }, 60_000);
});

// ---- the exit-code reference ----------------------------------------------------------------------------------------

describe("the exit-code reference runs the new cases, and its sentences for models, web, code-worker, mcp and setup say what they print", () => {
  it("each new case's exit code and text hold through the CLI", async () => {
    const { COMMAND_EXIT_CODES, SECTIONS } = await import(path.join(REPO, "scripts", "docs", "generate-exit-codes-reference.mjs")) as {
      COMMAND_EXIT_CODES: Record<string, Record<number, string>>;
      SECTIONS: { cases: { args: string[]; expect: number; says: string | RegExp }[] }[];
    };
    const cases = SECTIONS.flatMap((section) => section.cases);
    for (const args of [["code-worker", "--provider", "echo"], ["models", "--provider"], ["web", "--prot", "0"], ["code-worker", "eval", "--provider", "echo"], ["setup", "--provider", "ollama", "--add"]]) {
      const entry = cases.find((item) => item.args.join(" ") === args.join(" "));
      expect(entry, args.join(" ")).toBeDefined();
      const ran = await omega(args);
      expect([ran.exit, ran.network], args.join(" ")).toEqual([entry!.expect, []]);
      expect(ran.stdout + ran.stderr, args.join(" ")).toContain(entry!.says as string);
    }
    expect(COMMAND_EXIT_CODES["code-worker"]![2]).toContain("or `--provider <name>` in a subcommand's place (the message lists the subcommands that read it)");
    expect(COMMAND_EXIT_CODES["code-worker"]![2]).toContain("or any `--provider` given to `eval`, which runs no model (in any form and with any name, the message names the subcommands that run one)");
    expect(COMMAND_EXIT_CODES.model![2]).toContain("a `--provider` the model catalog does not have or no id after it (`omega models`)");
    expect(COMMAND_EXIT_CODES.web![2]).toContain("A flag it does not take, which the message names only by its position (the first argument after `web` is argument 1)");
    expect(COMMAND_EXIT_CODES.mcp![2]).toContain("for the `=` form of a flag it takes, the message also names that flag's two-argument form");
  }, 60_000);
});
