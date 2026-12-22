// Follow-up of lead ruling 497 (PROVIDER-UNKNOWN-REFUSE-b-e, approved 2026-10-26). At 44601f5ac8:
// - A. `omega setup --provider ollama` or `lmstudio` (and `omega connect`, `onboard`, `onboarding`) with `--add` or `--force` and no
//   terminal exited 2 naming `omega login <vendor> --api-key --key <key>`, though a local model server needs no key. It still exits 2,
//   now naming where to start that server and the chat command; with neither flag it exits 0, nothing stored, with the same pointer.
// - B. `omega code-worker eval` (`evaluate`, `score`) runs no model and never reads `--provider`: it ignored the flag, or read the
//   name after it as the record id. Now `--provider` in any form is refused with exit 2 before anything runs, naming eval, never
//   the name given. Which subcommands read `--provider` is derived here from `codeWorkerCommand`'s dispatch and the readers each
//   handler reaches; status, brief, answer-supervisor-ask and proof copy it into the commands they print, so they keep it.
//
// Every command runs in this process with a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR and no vendor key unless a row gives a
// stand-in one, through the CLI's own entry (`runMain`, standard input no terminal), or for a terminal, `setupCommand` with a
// recorded prompt, or `codeWorkerCommand` with its own IO. A network guard resolves every name to 127.0.0.1 and sends every
// socket to a recording listener there; each row asserts that nothing tried to reach any host. No model is called. Every
// expected text is a constant, and every value a refusal must not show is built here at run time.
import dns from "node:dns";
import ts from "typescript";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { FileAgentMailboxStore } from "@omega/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { API_KEY_ENV, CONNECT_VENDORS } from "./connect/backend.js";
import type { ConnectVendor } from "./connect/store.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { codeWorkerCommand } from "./code-worker-command.js";
import { codeWorkerSubcommandArgumentProblem } from "./code-worker-equals-form.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const STAND_IN_KEY = ["stand", "in", "key", "local", "server"].join("-");
const VENDOR_KEYS = [...new Set([...Object.values(API_KEY_ENV), "OPENAI_API_KEY", "GOOGLE_API_KEY", "OMEGA_MODEL_API_KEY", "OMEGA_MODEL_BASE_URL", "OPENAI_BASE_URL", "OMEGA_PROVIDERS_FILE", "OMEGA_CHAT_LIVE", "OLLAMA_HOST"])];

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
  await import("./cli-main.js");
}, 120_000);

afterAll(async () => {
  dns.lookup = realLookup;
  dns.promises.lookup = realPromisesLookup;
  net.Socket.prototype.connect = realConnect;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
});

let home: string;
let work: string;
let previousCwd: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-local-server-providerless-"));
  work = path.join(home, "work");
  mkdirSync(work);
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
async function setupInTerminal(argv: readonly string[], answers: readonly string[]): Promise<Ran & { readonly questions: readonly string[]; readonly probes: readonly string[] }> {
  const { setupCommand } = await import("./setup-command.js");
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const probes: string[] = [];
  const queue = [...answers];
  const exit = await setupCommand([...argv], {
    stdout: { write: (chunk: string) => (out.push(chunk), true) },
    stderr: { write: (chunk: string) => (err.push(chunk), true) },
    env: process.env,
    workspaceRoot: home,
    fetch: async (url) => { probes.push(String(url)); throw new Error("stand-in: local server unavailable"); },
    prompt: async (question: string) => (questions.push(question), queue.shift() ?? "")
  });
  return { exit, stdout: out.join(""), stderr: err.join(""), network: [...attempts], questions, probes };
}

const connectStore = (): string => path.join(home, ".omega", "connect.json");
/** Every file under `dir` with its bytes, so a row can show that nothing was written. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (at: string): void => {
    if (!existsSync(at)) return;
    for (const name of readdirSync(at)) {
      const full = path.join(at, name);
      if (statSync(full).isDirectory()) walk(full);
      else files[path.relative(dir, full)] = readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return files;
}
/** No 6-character piece of `value` appears in `text`. */
function showsNoPieceOf(text: string, value: string): boolean {
  for (let index = 0; index + 6 <= value.length; index += 1) if (text.includes(value.slice(index, index + 6))) return false;
  return true;
}

// ---- A. a local model server: setup and connect name the server to start, never a key login ------------------------------

const LOCAL = ["ollama", "lmstudio"] as const satisfies readonly ConnectVendor[];
/** Where each local model server is started and where `omega chat --backend <it>` looks for it (connect/backend.ts). */
const START: Record<(typeof LOCAL)[number], string> = {
  ollama: "Start the Ollama server (ollama serve), which omega chat looks for at OLLAMA_HOST or else http://localhost:11434/v1, then run: omega chat --backend ollama",
  lmstudio: "Start the LM Studio server, which omega chat looks for at http://localhost:1234/v1, then run: omega chat --backend lmstudio"
};
const keyless = (vendor: (typeof LOCAL)[number]): string => `${vendor} is a local model server and needs no key, so nothing was stored. ${START[vendor]}\n`;
const asked = (vendor: (typeof LOCAL)[number], flags: string): string =>
  `omega setup --provider ${vendor} ${flags} asks in a terminal for an optional key, and there is none here, so nothing was stored. ` +
  `${vendor} is a local model server and needs no key. ${START[vendor]}\n`;
const noTerminal = (vendor: ConnectVendor): string =>
  `omega setup --provider ${vendor} asks for the ${vendor} key in a terminal, and there is none here, so nothing was stored. ` +
  `Store it with: omega login ${vendor} --api-key --key <key>\n`;
const FLAG_SETS = [["--add"], ["--force"], ["--add", "--force"], ["--force", "--add"]];

/** The top-level words `runMain` sends to `setupCommand`, read from its dispatch. */
function setupCommandWords(): string[] {
  const source = readFileSync(path.join(SRC, "cli-main.ts"), "utf8");
  const call = source.indexOf("await setupCommand(args.slice(1)");
  const line = source.slice(source.lastIndexOf("if (", call), call);
  return [...line.matchAll(/command === "([a-z-]+)"/g)].map((match) => match[1]!);
}

describe("A: setup and connect --provider ollama|lmstudio name the local server to start and the chat command, never a key login", () => {
  it("the local servers and the setup words are the ones the code has", () => {
    expect(CONNECT_VENDORS.filter((vendor) => vendor === "ollama" || vendor === "lmstudio")).toEqual([...LOCAL]);
    expect(setupCommandWords()).toEqual(["setup", "connect", "onboarding", "onboard"]);
  });

  it.each(LOCAL)("%s with --add, --force or both and no terminal: exit 2, the server and chat command named, no login, nothing stored, every setup word and both --provider forms", async (vendor) => {
    for (const word of setupCommandWords()) {
      for (const flags of FLAG_SETS) {
        for (const named of [["--provider", vendor], [`--provider=${vendor}`]]) {
          const ran = await omega([word, ...named, ...flags]);
          // The message lists the flags given in one order, --add first.
          const shown = ["--add", "--force"].filter((flag) => flags.includes(flag)).join(" ");
          expect(ran, `${word} ${named.join(" ")} ${flags.join(" ")}`).toEqual({ exit: 2, stdout: "", stderr: asked(vendor, shown), network: [] });
          expect(ran.stderr).not.toContain("omega login");
        }
      }
    }
    expect(existsSync(connectStore())).toBe(false);
  }, 120_000);

  it("an alias names its server by the vendor's id (lm-studio, lms)", async () => {
    for (const alias of ["lm-studio", "lms"]) {
      expect(await omega(["setup", "--provider", alias, "--add"])).toEqual({ exit: 2, stdout: "", stderr: asked("lmstudio", "--add"), network: [] });
      expect(await omega(["connect", `--provider=${alias}`])).toEqual({ exit: 0, stdout: keyless("lmstudio"), stderr: "", network: [] });
    }
  }, 60_000);

  it.each(LOCAL)("%s with neither flag and no terminal: exit 0, nothing stored, the same server pointer", async (vendor) => {
    for (const word of setupCommandWords()) {
      expect(await omega([word, "--provider", vendor]), word).toEqual({ exit: 0, stdout: keyless(vendor), stderr: "", network: [] });
    }
    expect(existsSync(connectStore())).toBe(false);
  }, 60_000);

  it.each(LOCAL)("%s ready (a stand-in key set, or stored): neither flag exits 0 as before; --add or --force says it is ready, then exits 2 naming the server, never a login", async (vendor) => {
    vi.stubEnv(API_KEY_ENV[vendor], STAND_IN_KEY);
    const ready = await omega(["setup", "--provider", vendor]);
    expect([ready.exit, ready.stderr, ready.network]).toEqual([0, "", []]);
    expect(ready.stdout).toContain(`\u2713 Credentials ready for: ${vendor} (apiKey via ${API_KEY_ENV[vendor]}).\n`);
    for (const flags of [["--add"], ["--force"]]) {
      const ran = await omega(["connect", "--provider", vendor, ...flags]);
      expect([ran.exit, ran.stderr, ran.network], flags.join(" ")).toEqual([2, asked(vendor, flags.join(" ")), []]);
      expect(ran.stdout).toMatch(new RegExp(`^\\u2713 Credentials ready for: ${vendor} \\(apiKey via ${API_KEY_ENV[vendor]}\\)\\.\\n`));
    }
    vi.stubEnv(API_KEY_ENV[vendor], undefined);
    expect((await omega(["login", vendor, "--api-key", "--key", STAND_IN_KEY])).exit).toBe(0);
    const stored = readFileSync(connectStore(), "utf8");
    const force = await omega(["setup", "--provider", vendor, "--force"]);
    expect([force.exit, force.stderr, force.network]).toEqual([2, asked(vendor, "--force"), []]);
    expect(force.stdout).toMatch(new RegExp(`^\\u2713 Credentials ready for: ${vendor} \\(apiKey, stored\\)\\.\\n`));
    expect(readFileSync(connectStore(), "utf8")).toBe(stored);
    expect(ready.stdout + force.stdout + force.stderr).not.toContain(STAND_IN_KEY);
  }, 60_000);

  it("precedence: --help first, then an unknown or missing name, then --json or a headless flag, then the local-server refusal", async () => {
    const help = await omega(["setup", "--provider", "ollama", "--add", "--help"]);
    expect([help.exit, help.stderr, help.network]).toEqual([0, "", []]);
    expect(help.stdout).toContain("omega setup [--provider <vendor>] [--add] [--force]\n");
    const far = ["qvxlmor", "tzwpka"].join("-");
    const unknown = await omega(["setup", "--provider", far, "--add"]);
    expect([unknown.exit, unknown.stdout, unknown.network]).toEqual([2, "", []]);
    expect(unknown.stderr).toMatch(/^Unsupported vendor: the --provider name given \(not shown\)\./);
    const missing = await omega(["setup", "--provider", "--add"]);
    expect([missing.exit, missing.stderr]).toEqual([2, "omega setup: --provider needs a vendor name after it, such as openai, so nothing was run. Leave it out to choose one, or run: omega setup --provider <vendor>\n"]);
    for (const headless of [["--json"], ["--dry-run"], ["--answers", "{}"]]) {
      const ran = await omega(["setup", "--provider", "lmstudio", "--force", ...headless]);
      expect([ran.exit, ran.stdout, ran.network], headless.join(" ")).toEqual([2, "", []]);
      expect(ran.stderr).toBe("omega setup --provider lmstudio: --json and the headless flags (--answers, --dry-run, --check, --smoke, --live, " +
        "--model-smoke, --apply, --write) do not read --provider, so nothing was run. Name the backend in the answers instead: " +
        "omega setup --answers '{\"backend\":\"lmstudio\"}' --dry-run --check\n");
    }
    expect(existsSync(connectStore())).toBe(false);
  }, 60_000);

  it("controls: a vendor that needs a key keeps naming its omega login, with or without --add or --force, ready or not", async () => {
    for (const vendor of ["openai", "mistral"] as const) {
      expect(await omega(["setup", "--provider", vendor])).toEqual({ exit: 2, stdout: "", stderr: noTerminal(vendor), network: [] });
      for (const flags of FLAG_SETS) {
        expect(await omega(["connect", "--provider", vendor, ...flags]), `${vendor} ${flags.join(" ")}`).toEqual({ exit: 2, stdout: "", stderr: noTerminal(vendor), network: [] });
      }
    }
    expect((await omega(["login", "openai", "--api-key", "--key", STAND_IN_KEY])).exit).toBe(0);
    const ready = await omega(["setup", "--provider", "openai", "--add"]);
    expect([ready.exit, ready.stderr]).toEqual([2, noTerminal("openai")]);
    expect(ready.stdout).toMatch(/^\u2713 Credentials ready for: openai \(apiKey, stored\)\.\n/);
  }, 60_000);

  it.each(LOCAL)("in a terminal, %s asks only for an optional key; Enter probes an unavailable server, stores nothing, exits 1 and names the server, never a login", async (vendor) => {
    const question = `${vendor} is a local model server and needs no key. Paste one only if your server asks for it, else press Enter: `;
    for (const ready of [false, true]) {
      vi.stubEnv(API_KEY_ENV[vendor], ready ? STAND_IN_KEY : undefined);
      for (const flags of [[], ["--add"], ["--force"], ["--add", "--force"]]) {
        const ran = await setupInTerminal(["--provider", vendor, ...flags], [""]);
        const label = `${ready ? "ready" : "not ready"} ${flags.join(" ")}`;
        if (!ready || flags.length > 0) {
          expect([ran.exit, ran.stderr, ran.network, ran.questions], label).toEqual([1, "", [], [question]]);
          expect(ran.probes, label).toEqual([vendor === "ollama" ? "http://localhost:11434/api/tags" : "http://localhost:1234/v1/models"]);
          expect(ran.stdout, label).toContain(`Nothing stored. ${START[vendor]}\n`);
          expect(existsSync(path.join(home, ".omega", "config.json")), label).toBe(false);
        } else {
          expect([ran.exit, ran.stderr, ran.network, ran.questions, ran.probes], label).toEqual([0, "", [], [], []]);
        }
        expect(ran.stdout, label).not.toContain("omega login");
        expect(ran.stdout, label).not.toContain(STAND_IN_KEY);
      }
    }
    // Picked from the list, with no --provider: the same question and the same pointer.
    vi.stubEnv(API_KEY_ENV[vendor], undefined);
    const picked = await setupInTerminal([], [vendor, ""]);
    expect([picked.exit, picked.questions[1], picked.network]).toEqual([1, question, []]);
    expect(picked.probes).toEqual([vendor === "ollama" ? "http://localhost:11434/api/tags" : "http://localhost:1234/v1/models"]);
    expect(picked.stdout).toContain(`Nothing stored. ${START[vendor]}\n`);
    expect(picked.stdout.slice(picked.stdout.indexOf("Nothing stored."))).not.toContain("omega login");
    expect(existsSync(path.join(home, ".omega", "config.json"))).toBe(false);
    expect(existsSync(connectStore())).toBe(false);
  }, 60_000);

  it("control: in a terminal a vendor that needs a key is still asked for it", async () => {
    const ran = await setupInTerminal(["--provider", "openai", "--add"], [""]);
    expect([ran.exit, ran.questions]).toEqual([1, ["Paste your openai API key (input hidden): "]]);
    expect(ran.stdout).toContain("No key entered; nothing stored.\n");
  }, 60_000);
});

// ---- B. omega code-worker eval reads no --provider, so it refuses one ---------------------------------------------------

const PROVIDERLESS = "omega code-worker eval reads no --provider, so nothing was run: it scores a stored session and runs no model. " +
  "Give --provider to a subcommand that runs one (chat, continue, repl, mailbox-run or daemon), as in: omega code-worker chat --provider <name> --task <task>\n";
const NO_SUBCOMMAND = "omega code-worker takes --provider after a subcommand, so nothing was run. Give one of chat, continue, repl, mailbox-run or daemon first, " +
  "as in: omega code-worker chat --provider <name> --task <task>\n";
const EVAL_ALIASES = ["eval", "evaluate", "score"];

/** Each subcommand and alias `codeWorkerCommand` dispatches, with the handler it calls, read from its source. */
function codeWorkerDispatch(): Map<string, string> {
  const source = readFileSync(path.join(SRC, "code-worker-command.ts"), "utf8");
  const parsed = ts.createSourceFile("code-worker-command.ts", source, ts.ScriptTarget.Latest, true);
  const entry = parsed.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "codeWorkerCommand");
  expect(entry?.body, "the command dispatch must be present").toBeDefined();
  const dispatch = new Map<string, string>();
  for (const branch of entry!.body!.statements) {
    if (!ts.isIfStatement(branch) || !ts.isBlock(branch.thenStatement)) continue;
    // A branch may validate confinement before returning its handler. It still reads the provider.
    const returned = branch.thenStatement.statements.find(ts.isReturnStatement)?.expression;
    if (returned === undefined || !ts.isCallExpression(returned) || !ts.isIdentifier(returned.expression)) continue;
    for (const alias of branch.expression.getText(parsed).matchAll(/command === "([a-z-]+)"/g)) {
      expect(dispatch.has(alias[1]!)).toBe(false);
      dispatch.set(alias[1]!, returned.expression.text);
    }
  }
  return dispatch;
}

/**
 * How each handler treats `--provider`, from the readers it reaches in code-worker-command.ts: `builds` when it reaches
 * `codeWorkerProviderFromArgs` (or, for the REPL, runs its task turns through `codeWorkerContinue`), `forwards` when it reaches
 * `codeWorkerProviderCommandArgs`, which copies the flag into the commands it prints, and `none` when it reaches neither.
 */
function providerReaders(): Map<string, "builds" | "forwards" | "none"> {
  const source = readFileSync(path.join(SRC, "code-worker-command.ts"), "utf8");
  const dispatchBody = source.slice(source.indexOf("export async function codeWorkerCommand("), source.indexOf("Unknown code-worker command"));
  const starts = [...source.matchAll(/^(?:export )?(?:async )?function (\w+)\(/gm)].map((match) => ({ name: match[1]!, at: match.index! }));
  const bodies = new Map(starts.map((start, index) => [start.name, source.slice(start.at, starts[index + 1]?.at ?? source.length)]));
  const result = new Map<string, "builds" | "forwards" | "none">();
  for (const [alias, handler] of codeWorkerDispatch()) {
    const seen = new Set([handler]);
    const queue = [handler];
    while (queue.length > 0) {
      const text = bodies.get(queue.shift()!) ?? "";
      for (const other of bodies.keys()) if (!seen.has(other) && new RegExp(`\\b${other}\\(`).test(text)) (seen.add(other), queue.push(other));
    }
    const reached = [...seen].map((name) => bodies.get(name) ?? "").join("\n");
    const builds = reached.includes("codeWorkerProviderFromArgs(") || (handler === "runCodeWorkerRepl" && dispatchBody.includes("continueCommand: codeWorkerContinue"));
    result.set(alias, builds ? "builds" : reached.includes("codeWorkerProviderCommandArgs(") ? "forwards" : "none");
  }
  return result;
}

describe("B: omega code-worker eval reads no --provider, so it refuses one in any form with exit 2 and runs nothing", () => {
  it("from the dispatch and each handler's readers: only eval, evaluate and score read no --provider, and only they refuse it", () => {
    const readers = providerReaders();
    expect(readers.size).toBe(33);
    expect([...readers].filter(([, kind]) => kind === "none").map(([alias]) => alias)).toEqual(EVAL_ALIASES);
    expect([...readers].filter(([, kind]) => kind === "forwards").map(([alias]) => alias).sort()).toEqual([
      "answer", "answer-supervisor-ask", "brief", "doctor", "handoff", "history", "proof", "readiness", "reply-supervisor-ask", "sessions", "status", "summary", "supervisor-answer"
    ]);
    for (const [alias, kind] of readers) {
      for (const given of [["--provider", "echo"], ["--provider=echo"], ["--provider"]]) {
        const problem = codeWorkerSubcommandArgumentProblem(alias, given);
        if (kind === "none") expect(problem, `${alias} ${given.join(" ")}`).toEqual({ message: PROVIDERLESS.trimEnd(), exitCode: 2 });
        // Elsewhere a known name is read, and the = form or no name keeps its own refusal (or, where it is copied, none).
        else if (given[0] === "--provider" && given[1] === "echo") expect(problem, `${alias} ${given.join(" ")}`).toBeUndefined();
        else expect(problem?.message ?? "", `${alias} ${given.join(" ")}`).not.toContain("reads no --provider");
      }
      // --provider-id and --speech-provider are other flags: never this refusal.
      expect(codeWorkerSubcommandArgumentProblem(alias, ["--provider-id", "x", "--speech-provider", "x"]), alias).toBeUndefined();
    }
  });

  it.each(EVAL_ALIASES)("omega code-worker %s with --provider in any form and place: exit 2, the refusal, nothing read, written or sent, the name never shown", async (alias) => {
    const secretShaped = ["sk", "proj", ["zq7Xw2", "Lm9Pq4", "Rt8Vb3", "Nc6Yd1"].join("")].join("-");
    const forms = [["--provider", "echo"], ["--provider=echo"], ["--provider"], ["--provider", ""], ["--provider", " "], ["--provider", "--json"], ["--provider", secretShaped], [`--provider=${secretShaped}`]];
    for (const form of forms) {
      for (const argv of [[alias, ...form], [alias, "latest", ...form], [alias, ...form, "latest", "--sandbox-root", work, "--json"], [alias, "--sandbox-root", work, "--minimum-score", "0.5", ...form]]) {
        const ran = await omega(["code-worker", ...argv]);
        expect(ran, argv.join(" ")).toEqual({ exit: 2, stdout: "", stderr: PROVIDERLESS, network: [] });
        expect(showsNoPieceOf(ran.stderr, secretShaped)).toBe(true);
      }
    }
    expect(snapshot(work)).toEqual({});
    expect(existsSync(path.join(home, ".omega", "delegated-work.json"))).toBe(false);
  }, 120_000);

  it("the other spellings of code-worker refuse it the same way", async () => {
    for (const command of ["codeworker", "coder"]) {
      expect(await omega([command, "score", "--provider", "echo"]), command).toEqual({ exit: 2, stdout: "", stderr: PROVIDERLESS, network: [] });
    }
  }, 60_000);

  it("nothing is dispatched: with a stored session, eval with --provider changes no file; without it eval scores and saves (at 44601f5ac8 it scored with --provider too)", async () => {
    const started = await omega(["code-worker", "continue", "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory"]);
    expect([started.exit, started.network], started.stderr).toEqual([0, []]);
    const before = snapshot(work);
    expect(Object.keys(before).length).toBeGreaterThan(0);
    for (const argv of [["latest", "--provider", "echo"], ["latest", "--provider=echo"], ["--provider", "echo", "latest"], ["latest", "--provider"]]) {
      const ran = await omega(["code-worker", "eval", ...argv, "--sandbox-root", work, "--json"]);
      expect(ran, argv.join(" ")).toEqual({ exit: 2, stdout: "", stderr: PROVIDERLESS, network: [] });
      expect(snapshot(work), argv.join(" ")).toEqual(before);
    }
    const scored = await omega(["code-worker", "eval", "latest", "--sandbox-root", work, "--json"]);
    expect([scored.exit, scored.stderr, scored.network]).toEqual([0, "", []]);
    expect(JSON.parse(scored.stdout)).toMatchObject({ protocol: "omega-code-worker-continuity-eval/v0", found: true });
    expect(snapshot(work)).not.toEqual(before);
  }, 120_000);

  it("--help is answered before any check, as before: code-worker eval --provider <name> --help, help and --help print help with exit 0", async () => {
    for (const argv of [["eval", "--provider", "echo", "--help"], ["score", "--help", "--provider=echo"], ["evaluate", "--provider", "-h"]]) {
      const ran = await omega(["code-worker", ...argv]);
      expect([ran.exit, ran.stderr, ran.network], argv.join(" ")).toEqual([0, "", []]);
      expect(ran.stdout, argv.join(" ")).toContain("omega code-worker eval [latest|recordId]");
    }
    for (const argv of [["help", "--provider", "echo"], ["--help", "--provider=echo"]]) {
      const ran = await omega(["code-worker", ...argv]);
      expect([ran.exit, ran.stderr, ran.network], argv.join(" ")).toEqual([0, "", []]);
      // The family help wraps long lines with an indent; read it unwrapped.
      expect(ran.stdout.replace(/\n +/g, " ")).toContain("code-worker eval scores the latest or named local/hosted interactive worker-session and saves " +
        "omega-interactive-worker-session-eval/v0 evidence by default. It runs no model, so --provider, in any form, exits 2 and runs nothing.\n");
    }
  }, 60_000);

  it("--provider before the subcommand keeps the no-subcommand refusal (exit 2), with eval after it too", async () => {
    for (const argv of [["--provider", "echo", "eval"], ["--provider", "echo", "score", "latest"]]) {
      expect(await omega(["code-worker", ...argv]), argv.join(" ")).toEqual({ exit: 2, stdout: "", stderr: NO_SUBCOMMAND, network: [] });
    }
  }, 60_000);

  it("control: chat with --provider echo in an undecided work folder runs reduced and says so once on stderr", async () => {
    const chat = await omega(["code-worker", "chat", "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory"]);
    expect([chat.exit, chat.network]).toEqual([0, []]);
    expect(chat.stderr.split("\n").filter((line) => line.length > 0)).toEqual([
      expect.stringContaining("omega code-worker: this directory is running REDUCED (directory trust)")
    ]);
    expect(chat.stderr).toContain(`run \`omega permissions trust-directory trusted\` in ${work}`);
  }, 120_000);

  it("controls: status, brief and proof, and their aliases, copy --provider into the commands they print, and only that changes; --provider-id is not --provider; chat runs with it", async () => {
    // The operator trusted this work folder: in an undecided one chat runs reduced and says so on stderr.
    recordDirectoryTrustDecision({ workspaceRoot: work, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
    // `code-worker status --provider echo` (row C13 of the 44601f5ac8 verify, read there as accepted and ignored): its Next line carries it.
    const nextLine = (ran: Ran): string => ran.stdout.split("\n").find((line) => line.startsWith("Next: ")) ?? "";
    for (const alias of ["status", "history", "sessions"]) {
      const without = await omega(["code-worker", alias, "--sandbox-root", work]);
      const given = await omega(["code-worker", alias, "--provider", "echo", "--sandbox-root", work]);
      expect([without.exit, without.stderr, without.network, given.exit, given.stderr, given.network], alias).toEqual([0, "", [], 0, "", []]);
      expect(nextLine(without), alias).toMatch(/^Next: omega code-worker continue --task "\.\.\." --sandbox-root /);
      expect(without.stdout, alias).not.toContain("--provider");
      expect(nextLine(given), alias).toBe(`${nextLine(without)} --provider echo`);
      expect(given.stdout.replace(" --provider echo\n", "\n"), alias).toBe(without.stdout);
    }
    for (const alias of ["brief", "handoff", "summary", "proof", "readiness", "doctor"]) {
      const without = await omega(["code-worker", alias, "--sandbox-root", work, "--json"]);
      const given = await omega(["code-worker", alias, "--provider", "echo", "--sandbox-root", work, "--json"]);
      expect([without.exit, without.stderr, without.network, given.exit, given.stderr, given.network], alias).toEqual([0, "", [], 0, "", []]);
      expect(without.stdout, alias).not.toContain("--provider");
      expect(given.stdout, alias).toContain("--provider echo");
    }
    const id = await omega(["code-worker", "eval", "--provider-id", "x", "--sandbox-root", work]);
    expect([id.exit, id.stderr, id.network]).toEqual([1, "", []]);
    expect(id.stdout).toContain("No code-worker interactive session found");
    const chat = await omega(["code-worker", "chat", "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory"]);
    expect([chat.exit, chat.stderr, chat.network]).toEqual([0, "", []]);
  }, 120_000);

  it("controls: repl, mailbox-run and daemon (and an alias of each) run with --provider echo", async () => {
    for (const subcommand of ["repl", "shell"]) {
      const stdin = new PassThrough();
      const out: string[] = [];
      const running = codeWorkerCommand([subcommand, "--sandbox-root", work, "--json", "--provider", "echo", "--no-memory"], {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
        cwd: home
      });
      stdin.end("say hi\n/exit\n");
      expect(await running, subcommand).toBe(0);
      expect(JSON.parse(out.join("")).turns[0]).toMatchObject({ exitCode: 0 });
    }
    for (const subcommand of ["mailbox-run", "worker-loop", "daemon", "worker-daemon"]) {
      const file = path.join(mkdtempSync(path.join(home, "mailbox-")), "agent-mailboxes.json");
      const store = new FileAgentMailboxStore(file);
      const main = { id: "agent:main", kind: "agent", agentId: "main" } as const;
      const worker = { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" } as const;
      await store.saveSession({ id: "s1", objective: "Assign work to the native code worker.", participants: [{ endpoint: main, role: "main", required: true }, { endpoint: worker, role: "worker", required: true }] });
      await store.appendDelivery({ id: "d1", sessionId: "s1", message: { from: main, to: worker, intent: "delegation", content: "say hi", timestamp: "2026-06-03T00:00:00.000Z" } });
      const out: string[] = [];
      const daemon = subcommand.includes("daemon") ? ["--max-deliveries", "1", "--poll-ms", "0", "--max-idle-polls", "1"] : [];
      const exit = await codeWorkerCommand([subcommand, "s1", "--mailbox-store", file, "--sandbox-root", work, "--provider", "echo", "--no-memory", "--json", ...daemon], {
        stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
        cwd: home
      });
      expect([subcommand, exit, (JSON.parse(out.join("")) as { claimedDelivery: { id: string } }).claimedDelivery.id]).toEqual([subcommand, 0, "d1"]);
    }
    expect(attempts).toEqual([]);
  }, 120_000);
});
