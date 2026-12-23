// Lead ruling 309 (1) and (4): exit 2 everywhere, with the closest names, for an unknown provider or backend name.
//
// At 92d9de5ac these entry points still exited 0 or 1 for a name they did not know: `omega login --provider <x>` (1),
// `omega connect --provider <x>` (0: it never read --provider), `omega models --provider <x>` (1, or 0 with --json), an
// interactive or piped `omega chat` with an unknown backend (the setup card, then 1), and `--backend <x>` of
// `omega run`, `omega web` and `omega mcp serve` (1), with no closest name. Each is now a usage error with exit code 2
// that names the closest names, before any request. `omega code-worker --provider <made-up> --base-url <url>` is
// refused (ruling 309 (4) accepts it), and the refusal names the documented OpenAI-compatible way and its docs page.
//
// Every command runs in this process with a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR and no vendor key unless a row
// gives a stand-in one, through the CLI's own entry (`runMain`) or, for the chat's interactive and piped starts,
// `chatCommand` with an injected terminal. A network guard resolves every name to 127.0.0.1 and sends every socket to
// a recording listener there: a row lists each host a command tried to reach, and nothing can reach a real host.
// No model is called.
import dns from "node:dns";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chatProviderBackendChoices } from "./chat/provider-catalog.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SRC, "..", "..", "..");
/** A stand-in key, built here: the guard below makes sure no request carrying it leaves the machine. */
const STAND_IN_KEY = ["stand", "in", "key", "for", "tests"].join("-");
const VENDOR_KEYS = [
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY", "COHERE_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "MISTRAL_API_KEY", "OMEGA_MODEL_API_KEY",
  "OMEGA_MODEL_BASE_URL", "OPENAI_BASE_URL", "OMEGA_CODE_WORKER_BASE_URL", "OMEGA_CODE_WORKER_MODEL", "OMEGA_CODE_WORKER_AUTH_MODE",
  "OMEGA_CHAT_LIVE", "GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "OMEGA_PROVIDERS_FILE"
];

// ---- the network guard: stand-in DNS and a recording listener on 127.0.0.1 ----------------------------------------
const attempts: string[] = [];
const received: string[] = [];
let listener: net.Server;
let port = 0;
const realLookup = dns.lookup;
const realPromisesLookup = dns.promises.lookup;
const realConnect = net.Socket.prototype.connect;

function installRecordingGuard(): void {
  dns.lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    attempts.push(`dns ${hostname}`);
    const done = (typeof options === "function" ? options : callback) as (...args: unknown[]) => void;
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
    queueMicrotask(() => (all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)));
  }) as typeof dns.lookup;
  dns.promises.lookup = (async (hostname: string) => {
    attempts.push(`dns ${hostname}`);
    return { address: "127.0.0.1", family: 4 };
  }) as typeof dns.promises.lookup;
  net.Socket.prototype.connect = function recordedConnect(this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const options = typeof first === "object" && first !== null ? first as { host?: string; port?: number | string; path?: string } : undefined;
    if (options?.path !== undefined || typeof first === "string") return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    const host = options?.host ?? (typeof args[1] === "string" ? args[1] : undefined);
    const target = options?.port ?? first;
    if (!(host === "127.0.0.1" && Number(target) === port)) attempts.push(`connect ${String(host)}:${String(target)}`);
    const callback = args.find((value) => typeof value === "function");
    const redirected = { ...(options ?? {}), host: "127.0.0.1", port, lookup: undefined };
    return (realConnect as (...a: unknown[]) => net.Socket).call(this, redirected, ...(callback !== undefined ? [callback] : []));
  } as typeof realConnect;
}

beforeAll(async () => {
  listener = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      received.push(String(chunk).split("\r\n")[0]!.replace(/[^\x20-\x7e]/g, "").slice(0, 60) || "(binary)");
      socket.end("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n");
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  port = (listener.address() as net.AddressInfo).port;
  installRecordingGuard();
  await import("./cli-main.js");
}, 120_000);

afterAll(async () => {
  dns.lookup = realLookup;
  dns.promises.lookup = realPromisesLookup;
  net.Socket.prototype.connect = realConnect;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
});

// ---- each row: a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR, no vendor key -------------------------------------------
let home: string;
let previousCwd: string;
let previousExit: typeof process.exitCode;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-provider-entry-points-"));
  previousCwd = process.cwd();
  process.chdir(home);
  previousExit = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, ".omega-brain"));
  vi.stubEnv("OMEGA_NO_UPDATE_CHECK", "1");
  vi.stubEnv("PATH", path.join(home, "empty-path"));
  for (const key of VENDOR_KEYS) vi.stubEnv(key, undefined);
  attempts.length = 0;
  received.length = 0;
  writeFileSync(path.join(home, "agent.json"), JSON.stringify({ id: "a", name: "A", instructions: "be brief", model: "echo" }));
});

afterEach(() => {
  process.chdir(previousCwd);
  process.exitCode = previousExit;
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

interface Ran {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Every host the command tried to reach (a name it looked up, a socket it opened), and what the listener received. */
  readonly network: readonly string[];
}

function network(): string[] {
  return [...attempts, ...received.map((line) => `received ${line}`)];
}

/** `omega <argv>` through `runMain`, as the bin runs it: a thrown error is exit code 1 and its message on standard error. */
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
  return { exit, stdout: out.join(""), stderr: err.join(""), network: network() };
}

/** `omega chat <argv>` started on an injected terminal (`isTty`) or pipe, its standard input `lines` then closed. */
async function chat(argv: readonly string[], options: { readonly isTty: boolean; readonly lines?: readonly string[] }): Promise<Ran> {
  const { chatCommand } = await import("./chat-command.js");
  const out: string[] = [];
  const err: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (err.push(String(chunk)), true));
  let exit: number;
  try {
    exit = await chatCommand([...argv], {
      isTty: options.isTty,
      workspace: home,
      env: process.env,
      sleep: async () => {},
      stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
      stdin: (async function* () { for (const line of options.lines ?? []) yield `${line}\n`; })()
    });
  } finally {
    spy.mockRestore();
  }
  return { exit, stdout: out.join(""), stderr: err.join(""), network: network() };
}

const VENDOR_LIST_LINE = /^Supported vendors: anthropic \(claude\) \u00b7 openai \(codex, gpt\) \u00b7 /m;
const BACKENDS = (): string => `Known: ${chatProviderBackendChoices().join(", ")}.`;
const NATIVE_HINT = "A vendor Omega routes natively (cohere, bedrock, azure, ...) also needs --model <id>.";

describe("lead ruling 309 (1): omega login, auth login/logout and connect refuse an unknown vendor name with exit 2 and the closest names", () => {
  it.each([
    ["login", "--provider", "opneai"],
    ["login", "--provider=opneai"],
    ["login", "opneai", "--api-key", "--key", "placeholder"],
    ["auth", "login", "opneai", "--api-key", "--key", "placeholder"]
  ])("omega %s %s ...: exit 2, the closest vendor, nothing written or sent (at 92d9de5ac: exit 1, or the = form ignored)", async (...argv) => {
    const ran = await omega(argv);
    const text = ran.stderr + ran.stdout;
    expect([ran.exit, ran.network], argv.join(" ")).toEqual([2, []]);
    expect(text).toMatch(/^Unsupported vendor 'opneai'\. Nothing was written; your stored credentials are unchanged\.\nClosest: openai\.\n/);
    expect(text).toMatch(VENDOR_LIST_LINE);
    expect(existsSync(path.join(home, ".omega", "connect.json"))).toBe(false);
  }, 60_000);

  it("omega auth logout opneai: exit 2, the closest vendor, nothing removed (at 92d9de5ac: exit 1)", async () => {
    const ran = await omega(["auth", "logout", "opneai"]);
    expect([ran.exit, ran.network]).toEqual([2, []]);
    expect(ran.stderr).toMatch(/^Unsupported vendor 'opneai'\. Nothing was written; your stored credentials are unchanged\.\nClosest: openai\.\n/);
  }, 60_000);

  it("a name with no close vendor lists them all, with no Closest line, and still exits 2", async () => {
    const ran = await omega(["login", "nosuch", "--api-key", "--key", "placeholder"]);
    expect(ran.exit).toBe(2);
    // "nosuch" is near no vendor, so it is not shown either.
    expect(ran.stderr).toMatch(/^Unsupported vendor: the vendor name given \(not shown\)\. Nothing was written; your stored credentials are unchanged\.\nSupported vendors: /);
  }, 60_000);

  it.each([["connect"], ["setup"]])("omega %s --provider opneai (and --provider=opneai): exit 2, the closest vendor, before anything runs (at 92d9de5ac: --provider ignored, exit 0)", async (command) => {
    for (const argv of [[command, "--provider", "opneai"], [command, "--provider=opneai"]]) {
      const ran = await omega(argv);
      expect([ran.exit, ran.stdout, ran.network], argv.join(" ")).toEqual([2, "", []]);
      expect(ran.stderr).toMatch(/^Unsupported vendor 'opneai'\. Nothing was written; your stored credentials are unchanged\.\nClosest: openai\.\n/);
    }
    expect(existsSync(path.join(home, ".omega", "connect.json"))).toBe(false);
  }, 60_000);

  it("controls: connect --provider <a vendor> takes that vendor's setup (here, with no terminal, exit 2 naming omega login), and login --provider openai --api-key stores the key as before", async () => {
    // At acb935224 a vendor --provider was accepted and ignored (exit 0, the generic setup); lead ruling 410 Q1.
    const connect = await omega(["connect", "--provider", "openai"]);
    expect([connect.exit, connect.stdout, connect.network]).toEqual([2, "", []]);
    expect(connect.stderr).toContain("Store it with: omega login openai --api-key --key <key>");
    const login = await omega(["login", "--provider", "openai", "--api-key", "--key", STAND_IN_KEY]);
    expect(login.exit).toBe(0);
    expect(login.stdout).toContain("Stored openai API key");
    expect(network()).toEqual([]);
  }, 60_000);
});

describe("lead ruling 309 (1): omega models --provider <unknown> exits 2 with the closest provider ids", () => {
  it("text and --json: exit 2, the closest id, nothing listed or sent (at 92d9de5ac: exit 1, and exit 0 with an empty list for --json)", async () => {
    // The closest id, then every id the catalog has (lead ruling 410 Q3); at acb935224 it pointed to `omega models` instead.
    const text = await omega(["models", "--provider", "opneai"]);
    expect([text.exit, text.network]).toEqual([2, []]);
    expect(text.stdout).toMatch(/^No provider "opneai"\. Closest: openai\. Known: (?:[a-z0-9._-]+, )+[a-z0-9._-]+\.\n$/);
    expect(text.stdout).toContain("Known: anthropic, openai, ");
    expect(text.stdout).toMatch(/, ollama[,.]/);
    const json = await omega(["models", "--provider", "opneai", "--json"]);
    expect([json.exit, json.stdout, json.network]).toEqual([2, "", []]);
    expect(json.stderr).toBe(text.stdout);
  }, 60_000);

  it("control: a provider the catalog has still lists its models", async () => {
    const ran = await omega(["models", "--provider", "openai", "--json"]);
    expect(ran.exit).toBe(0);
    expect((JSON.parse(ran.stdout) as { providers: { id: string }[] }).providers.map((p) => p.id)).toEqual(["openai"]);
  }, 60_000);
});

describe("lead ruling 309 (1): an interactive or piped omega chat with an unknown backend exits 2 before any session starts", () => {
  const refusal = (source: string, fix = ""): string =>
    `omega chat did not start: it has no backend "opneai" ${source}, so nothing was run. Closest: openai. ${BACKENDS()} ` +
    `${fix}Add your own with \`omega providers add --openai-compatible <url> --id <name>\`.\n`;

  it("interactive (a terminal) and piped: exit 2, the closest backend, no setup card, nothing sent (at 92d9de5ac: the setup card, then exit 1)", async () => {
    const interactive = await chat(["--backend", "opneai"], { isTty: true });
    expect(interactive).toEqual({ exit: 2, stdout: refusal("(--backend)"), stderr: "", network: [] });
    const piped = await chat(["--backend", "opneai", "--no-tui"], { isTty: false, lines: ["say hi"] });
    expect(piped).toEqual({ exit: 2, stdout: refusal("(--backend)"), stderr: "", network: [] });
  }, 60_000);

  it("the same name saved as the project's chat backend: exit 2, naming where it came from", async () => {
    mkdirSync(path.join(home, ".omega"), { recursive: true });
    writeFileSync(path.join(home, ".omega", "chat.config.json"), JSON.stringify({ backend: "opneai" }));
    const ran = await chat([], { isTty: false, lines: ["say hi"] });
    expect(ran).toEqual({ exit: 2, stdout: refusal("(the backend saved in .omega/chat.config.json)", 'Pass --backend <name> for this launch, or change "backend" in .omega/chat.config.json. '), stderr: "", network: [] });
  }, 60_000);

  it("controls: a known backend and a declared custom provider start a session, and a one-shot keeps its own card (exit 2)", async () => {
    const echo = await chat(["--backend", "echo", "--no-tui"], { isTty: false, lines: ["say hi"] });
    expect([echo.exit, echo.network]).toEqual([0, []]);
    expect(echo.stdout).toContain("Echo: say hi");
    mkdirSync(path.join(home, ".omega"), { recursive: true });
    writeFileSync(path.join(home, ".omega", "providers.json"), JSON.stringify({
      providers: [{ id: "team-llm", kind: "openai-compatible", baseUrl: "http://team-llm.invalid:8080/v1", apiKeyEnv: "TEAM_KEY", defaultModel: "m" }]
    }));
    const { chatUnknownBackendText } = await import("./chat-command/unknown-backend-refusal.js");
    expect(chatUnknownBackendText(["--backend", "team-llm"], { env: process.env, workspace: home })).toBeUndefined();
    expect(chatUnknownBackendText(["--backend", "bedrock", "--model", "amazon.nova-lite-v1:0"], { env: process.env, workspace: home })).toBeUndefined();
    expect(chatUnknownBackendText(["--backend", "opneai"], { env: process.env, workspace: home, oneShot: true })).toBeUndefined();
    const oneShot = await omega(["chat", "--backend", "opneai", "say hi"]);
    expect([oneShot.exit, oneShot.network]).toEqual([2, []]);
    expect(oneShot.stdout).toContain('Omega can\'t chat yet: no backend named "opneai"');
  }, 60_000);
});

describe("lead ruling 309 (1): --backend <unknown> of omega run, web and mcp serve exits 2 with the closest backends", () => {
  const noBackend = (lead: string, hint: boolean): string =>
    `${lead} "opneai" (--backend), so nothing was run. Closest: openai. ${BACKENDS()}${hint ? ` ${NATIVE_HINT}` : ""}`;

  it("omega run --backend opneai, without and with --model: exit 2, nothing sent (at 92d9de5ac: exit 1, no closest name)", async () => {
    const bare = await omega(["run", "--spec", "agent.json", "--backend", "opneai", "--input", "hi"]);
    expect(bare).toEqual({ exit: 2, stdout: "", stderr: `Provider unavailable: ${noBackend("no backend", true)}\n`, network: [] });
    vi.stubEnv("OPENAI_API_KEY", STAND_IN_KEY);
    const model = await omega(["run", "--spec", "agent.json", "--backend", "opneai", "--model", "m", "--input", "hi"]);
    expect(model).toEqual({ exit: 2, stdout: "", stderr: `Provider unavailable: ${noBackend("no backend", false)}\n`, network: [] });
  }, 60_000);

  it("omega web --backend opneai, without and with --model: exit 2 before it binds, nothing sent (at 92d9de5ac: exit 1)", async () => {
    for (const extra of [[], ["--model", "m"]]) {
      const ran = await omega(["web", "--backend", "opneai", ...extra, "--port", "0"]);
      expect([ran.exit, ran.stdout, ran.network], extra.join(" ")).toEqual([2, "", []]);
      expect(ran.stderr).toBe(`\n  \u26a0 ${noBackend("Unsupported omega web backend", extra.length === 0)}\n`);
    }
  }, 60_000);

  it("omega mcp serve --backend opneai, without and with --model: exit 2, nothing served or sent (at 92d9de5ac: exit 1)", async () => {
    for (const extra of [[], ["--model", "m"]]) {
      const ran = await omega(["mcp", "serve", "--spec", "agent.json", "--backend", "opneai", ...extra]);
      expect([ran.exit, ran.stdout, ran.network], extra.join(" ")).toEqual([2, "", []]);
      expect(ran.stderr).toBe(`omega mcp serve: provider unavailable: ${noBackend("no backend", extra.length === 0)}\n`);
    }
  }, 60_000);

  it("controls: a vendor only @omega/core routes keeps its own message and exit 1, a vendor with no key exit 1, and echo runs", async () => {
    const cohere = await omega(["run", "--spec", "agent.json", "--backend", "cohere", "--input", "hi"]);
    expect([cohere.exit, cohere.stderr]).toEqual([1, "Provider unavailable: unknown custom provider: cohere. If it is a vendor Omega routes natively (cohere, bedrock, azure, ...), also pass --model <id>.\n"]);
    const bedrockRun = await omega(["run", "--spec", "agent.json", "--backend", "bedrock", "--input", "hi"]);
    expect([bedrockRun.exit, bedrockRun.stderr]).toEqual([1, "Provider unavailable: --backend bedrock needs a model: pass --model <id>, such as amazon.nova-lite-v1:0.\n"]);
    const cohereWeb = await omega(["web", "--backend", "cohere", "--port", "0"]);
    expect(cohereWeb.exit).toBe(1);
    expect(cohereWeb.stderr).toContain("(cohere, bedrock, azure, ... also need --model <id>)");
    const bedrock = await omega(["web", "--backend", "bedrock", "--port", "0"]);
    expect(bedrock.exit).toBe(1);
    expect(bedrock.stderr).toContain("--backend bedrock needs a model: pass --model <id>");
    const openai = await omega(["run", "--spec", "agent.json", "--backend", "openai", "--input", "hi"]);
    expect(openai.exit).toBe(1);
    expect(openai.stderr).toContain("No API key for openai. Set OPENAI_API_KEY and run again.");
    const echo = await omega(["run", "--spec", "agent.json", "--backend", "echo", "--input", "hi"]);
    expect([echo.exit, echo.stdout.trim()]).toEqual([0, "Echo: hi"]);
    expect(network()).toEqual([]);
  }, 60_000);

  it("every name the chat and @omega/core route gets past the name check", async () => {
    const { isChatBackendName, isCoreModelVendor } = await import("./backend-name-refusal.js");
    for (const name of chatProviderBackendChoices()) expect(isChatBackendName(name, process.env), name).toBe(true);
    for (const name of ["cohere", "bedrock", "azure", "openai", "anthropic", "groq"]) expect(isCoreModelVendor(name), name).toBe(true);
    for (const name of ["opneai", "antropic", "nosuch"]) expect(isChatBackendName(name, process.env) || isCoreModelVendor(name), name).toBe(false);
  });
});

describe("lead ruling 309 (4): omega code-worker --provider <made-up> --base-url is refused, naming the documented OpenAI-compatible way and its page", () => {
  const DOCUMENTED = ["code-worker", "chat", "--base-url", "http://127.0.0.1:8000/v1", "--api-key-env", "TEAM_VLLM_KEY", "--model", "qwen2.5-coder-32b", "--task", "Summarize the README"];
  const HINT = "For another OpenAI-compatible endpoint, leave out --provider: --base-url <url> --api-key-env <VAR> --model <model> (docs/public-docs/chat/setup-and-login.md#configuration).";

  it("--provider opneai --base-url <stand-in host>: exit 2, the refusal with the way and the page, nothing sent (at 416d6e089 it ran the route at that URL)", async () => {
    vi.stubEnv("TEAM_KEY", STAND_IN_KEY);
    const ran = await omega(["code-worker", "chat", "--provider", "opneai", "--base-url", "http://team-llm.invalid:8080/v1", "--api-key-env", "TEAM_KEY", "--model", "m", "--task", "say hi", "--json", "--no-memory"]);
    expect(ran).toEqual({
      exit: 2,
      stdout: "",
      stderr: `omega code-worker has no provider: the --provider name given (not shown), so nothing was run. Closest: openai. Known: echo, claude-code, anthropic, openai, openai-responses, codex. ${HINT}\n`,
      network: []
    });
  }, 60_000);

  it("the way the refusal names reaches the endpoint with no --provider, and the page it names shows that exact command", async () => {
    vi.stubEnv("TEAM_VLLM_KEY", STAND_IN_KEY);
    const ran = await omega([...DOCUMENTED, "--json", "--no-memory", "--no-model-retry"]);
    // The stand-in endpoint (the recording listener) answers 503, so the run fails; what matters is where it went.
    expect(ran.network).toContain("connect 127.0.0.1:8000");
    expect(ran.stderr).not.toContain("has no provider");
    const page = readFileSync(path.join(REPO, "docs", "public-docs", "chat", "setup-and-login.md"), "utf8");
    const configuration = page.slice(page.indexOf("\n## Configuration\n"), page.indexOf("\n## Pick a backend\n"));
    expect(configuration).toContain(`TEAM_VLLM_KEY=... omega ${DOCUMENTED.slice(0, -1).join(" ")} "${DOCUMENTED.at(-1)}"`);
    expect(configuration).toContain("<!-- verified-by: packages/cli/src/provider-name-entry-points.test.ts -->");
  }, 60_000);
});

// ---- lead ruling 337 ---------------------------------------------------------------------------------------------------
// (3) A provider, backend or vendor name is shown only when it passes ruling 329's strict word test and is within a typo of
// a known name; otherwise the refusal says "the <flag> name given (not shown)" and still gives the closest and known
// names. omega code-worker names only its own provider names, so it shows none. (5) The --provider= form
// of omega code-worker and a --backend with no name after it exit 2. Every value below is built here, at run time.
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
/** Lowercase words joined by `-`: it passes the word test, and no known name is within a typo of it. */
const FAR_WORDS = [7, 6, 8].map((length, word) => Array.from({ length }, (_, index) => LETTERS[(index * (word + 5) + word * 3 + 2) % 26]).join("")).join("-");
/** Within a typo of `openai`, but `!` fails the word test. */
const CLOSE_NOT_A_WORD = ["open", "ai", "!"].join("");

/** Each surface that refuses a name, the argv it runs and where the name would show. */
const SURFACES: readonly {
  readonly label: string;
  readonly argv: (name: string) => string[];
  readonly notShown: string;
  readonly codeWorker?: true;
  /** A near typo and the name closest to it, when not `opneai` and `openai`. */
  readonly near?: readonly [string, string];
}[] = [
  { label: "omega worker --provider", argv: (name) => ["worker", "--provider", name, "--max-runs", "1"], notShown: "Unsupported provider: the --provider name given (not shown)" },
  { label: "omega model smoke --provider", argv: (name) => ["model", "smoke", "--provider", name], notShown: "Unsupported model smoke provider: the provider name given (not shown)", near: ["respones", "responses"] },
  { label: "omega run --backend", argv: (name) => ["run", "--spec", "agent.json", "--backend", name, "--input", "hi"], notShown: "Provider unavailable: no backend: the --backend name given (not shown)" },
  { label: "omega mcp serve --backend", argv: (name) => ["mcp", "serve", "--spec", "agent.json", "--backend", name], notShown: "omega mcp serve: provider unavailable: no backend: the --backend name given (not shown)" },
  { label: "omega web --backend", argv: (name) => ["web", "--backend", name, "--port", "0"], notShown: "Unsupported omega web backend: the --backend name given (not shown)" },
  { label: "omega login", argv: (name) => ["login", name, "--api-key", "--key", "placeholder"], notShown: "Unsupported vendor: the vendor name given (not shown)" },
  { label: "omega login --provider", argv: (name) => ["login", "--provider", name], notShown: "Unsupported vendor: the --provider name given (not shown)" },
  { label: "omega connect --provider", argv: (name) => ["connect", "--provider", name], notShown: "Unsupported vendor: the --provider name given (not shown)" },
  { label: "omega models --provider", argv: (name) => ["models", "--provider", name], notShown: "No provider: the --provider name given (not shown)" },
  { label: "omega chat --provider", argv: (name) => ["chat", "--provider", name, "say hi"], notShown: "and has no backend: the --provider name given (not shown)" },
  { label: "omega chat --backend (one-shot)", argv: (name) => ["chat", "--backend", name, "say hi"], notShown: "Omega can't chat yet: no backend: the backend name given (not shown)" },
  {
    label: "omega code-worker chat --provider",
    argv: (name) => ["code-worker", "chat", "--provider", name, "--task", "say hi", "--sandbox-root", "never-made", "--json", "--no-memory"],
    notShown: "omega code-worker has no provider: the --provider name given (not shown)",
    codeWorker: true
  }
];

/** True when any 6-character piece of `value` is in `text`. */
function showsAnyPiece(text: string, value: string): boolean {
  for (let index = 0; index + 6 <= value.length; index += 1) if (text.includes(value.slice(index, index + 6))) return true;
  return false;
}

describe("lead ruling 337 (3): a name is shown only when it is a word within a typo of a known name", () => {
  it("the word test: lowercase letters, digits, . _ and -, at most 32 characters, no 6-digit run, no secret shape", async () => {
    const { providerNamePassesWordTest, shownProviderName } = await import("./provider-name-refusal.js");
    const keyShaped = ["sk", Array.from({ length: 24 }, (_, index) => LETTERS[(index * 7) % 26]).join("")].join("-");
    const hex = Array.from({ length: 32 }, (_, index) => "0123456789abcdef"[(index * 5) % 16]).join("");
    const rows: [string, boolean][] = [
      ["opneai", true], ["gpt-4.1_mini", true], ["abc12345", true], [FAR_WORDS, true], ["z".repeat(32), true], ["a".repeat(32), false],
      ["z".repeat(33), false], ["OpenAI", false], ["open ai", false], [CLOSE_NOT_A_WORD, false], ["abc123456", false],
      [keyShaped, false], [hex, false], ["", false]
    ];
    expect(rows.map(([name]) => [name, providerNamePassesWordTest(name)])).toEqual(rows);
    const known = [{ name: "openai" }, { name: "anthropic" }];
    expect([shownProviderName("opneai", known), shownProviderName(FAR_WORDS, known), shownProviderName(CLOSE_NOT_A_WORD, known)]).toEqual(["opneai", undefined, undefined]);
    // omega code-worker's rule: only a name from its own list, which a refused name never is.
    expect(shownProviderName("opneai", known, "closed-list")).toBeUndefined();
  });

  it.each(SURFACES)("$label: a near typo is shown with its closest name (omega code-worker shows none, ruling 287)", async ({ argv, notShown, codeWorker, near }) => {
    const [typo, closest] = near ?? ["opneai", "openai"];
    const ran = await omega(argv(typo));
    const text = ran.stdout + ran.stderr;
    expect([ran.exit, ran.network]).toEqual([2, []]);
    expect(text).toMatch(new RegExp(`Closest: ${closest}[.,]|start again with --backend ${closest} {3}\\(closest match\\)`));
    if (codeWorker === true) {
      expect(text).toContain(notShown);
      expect(text).not.toContain(typo);
    } else {
      expect(text).toMatch(new RegExp(`["']${typo}["']`));
      expect(text).not.toContain("(not shown)");
    }
  }, 60_000);

  it.each(SURFACES)("$label: a far value of lowercase words is not shown, and the refusal still lists the known names", async ({ argv, notShown }) => {
    const ran = await omega(argv(FAR_WORDS));
    const text = ran.stdout + ran.stderr;
    expect([ran.exit, ran.network]).toEqual([2, []]);
    expect(text).toContain(notShown);
    expect(showsAnyPiece(text, FAR_WORDS)).toBe(false);
    expect(text).toMatch(/Known: |Supported vendors: |start again with --backend <name>, one of:/);
  }, 60_000);

  it.each(SURFACES)("$label: a name within a typo of a known one that fails the word test is not shown; the closest name stays", async ({ argv, notShown, near }) => {
    const closest = near?.[1] ?? "openai";
    const given = `${closest.slice(0, -1)}!`;
    const ran = await omega(argv(given));
    const text = ran.stdout + ran.stderr;
    expect([ran.exit, ran.network]).toEqual([2, []]);
    expect(text).toContain(notShown);
    expect(text).not.toContain(given);
    expect(text).toMatch(new RegExp(`Closest: ${closest}[.,]|start again with --backend ${closest} {3}\\(closest match\\)`));
  }, 60_000);

  it("an interactive or piped chat, and a one-shot --json record, show a far backend name nowhere", async () => {
    for (const isTty of [true, false]) {
      const ran = await chat(["--backend", FAR_WORDS, ...(isTty ? [] : ["--no-tui"])], { isTty, lines: ["say hi"] });
      expect([ran.exit, ran.network], `tty ${isTty}`).toEqual([2, []]);
      expect(ran.stdout).toContain("omega chat did not start: it has no backend: the --backend name given (not shown), so nothing was run. None of the known names is close. ");
      expect(showsAnyPiece(ran.stdout + ran.stderr, FAR_WORDS)).toBe(false);
    }
    const json = await omega(["chat", "--backend", FAR_WORDS, "--json", "say hi"]);
    expect([json.exit, json.network]).toEqual([2, []]);
    expect(json.stdout).toContain('"backend":"the backend name given (not shown)"');
    expect(showsAnyPiece(json.stdout + json.stderr, FAR_WORDS)).toBe(false);
  }, 60_000);
});

describe("lead ruling 337 (5): omega code-worker --provider=<name> and a --backend with no name after it exit 2", () => {
  const EQUALS = "omega code-worker does not read --provider=<value>: give --provider and its value as two arguments (--provider <value>), or --provider alone if it takes no value.\n";

  it.each(["opneai", "echo", ""])("omega code-worker chat --provider=%s: exit 2, the = refusal, nothing run or sent (at 28d5ec701: exit 1)", async (name) => {
    vi.stubEnv("OPENAI_API_KEY", STAND_IN_KEY);
    const ran = await omega(["code-worker", "chat", `--provider=${name}`, "--task", "say hi", "--sandbox-root", "never-made", "--json", "--no-memory"]);
    expect(ran).toEqual({ exit: 2, stdout: "", stderr: EQUALS, network: [] });
    expect(existsSync(path.join(home, "never-made"))).toBe(false);
  }, 60_000);

  it("control: any other flag in the = form keeps exit 1", async () => {
    const ran = await omega(["code-worker", "chat", "--provider", "echo", "--sandbox-root=never-made", "--task", "say hi"]);
    expect([ran.exit, ran.network]).toEqual([1, []]);
    expect(ran.stderr).toContain("omega code-worker does not read --sandbox-root=<value>");
  }, 60_000);

  it("omega run rejects missing backend values at the strict parser; whitespace-only names reach provider validation, all exit 2 without requests", async () => {
    const strict = "omega run: --backend needs a value.\nNothing was run. `omega run --help` lists its options.\n";
    const rows: [string[], string][] = [
      [["--backend"], strict], [["--backend", ""], strict],
      [["--backend", "   "], "Provider unavailable: --backend needs a vendor, such as openai, anthropic, vertex or ollama (got an empty name).\n"],
      [["--backend", "--input", "hi"], strict]
    ];
    for (const [given, message] of rows) {
      const run = await omega(["run", "--spec", "agent.json", ...given]);
      expect([run.exit, run.stdout, run.stderr, run.network], given.join(" ")).toEqual([2, "", message, []]);
    }
  }, 60_000);

  it("omega mcp serve: an empty --backend name exits 2 (at 28d5ec701: 1); a missing one already did, through its own argument check", async () => {
    for (const given of [["--backend", ""], ["--backend", "   "]]) {
      const serve = await omega(["mcp", "serve", "--spec", "agent.json", ...given]);
      expect([serve.exit, serve.stderr, serve.network], given.join(" ")).toEqual([2, "omega mcp serve: provider unavailable: --backend needs a vendor, such as openai, anthropic, vertex or ollama (got an empty name).\n", []]);
    }
    for (const given of [["--backend"], ["--backend", "--input", "hi"]]) {
      const serve = await omega(["mcp", "serve", "--spec", "agent.json", ...given]);
      expect([serve.exit, serve.stderr.split("\n")[0], serve.network], given.join(" ")).toEqual([2, "omega mcp serve: --backend needs a value.", []]);
    }
  }, 60_000);
});

// ---- what the public pages say about these refusals ----------------------------------------------------------------------
// The verify of f638f3497 found sentences that said more than these refusals print. The exit-code reference's row for a
// command (COMMAND_EXIT_CODES in scripts/docs/generate-exit-codes-reference.mjs, read here as text) said the closest names
// are named although a far name gets none, and code-worker's `--provider=<name>` and run's `--backend` with no name list
// none; the release notes and the upgrade guide said omega mcp serve exited 1 with nothing after --backend, which its own
// argument check already refused with exit 2; and the upgrade guide told omega connect and omega setup users to name a
// vendor with --provider, which setup ignores. Each row runs the refusal and reads the sentence about it.
const GENERATOR = path.join(REPO, "scripts", "docs", "generate-exit-codes-reference.mjs");

/** The exit-code reference's sentence for exit `code` of `command` (its COMMAND_EXIT_CODES entry). */
function exitSentence(command: string, code: number): string {
  const source = readFileSync(GENERATOR, "utf8");
  const table = source.slice(source.indexOf("export const COMMAND_EXIT_CODES = {"));
  const start = table.indexOf(`\n  ${/^[a-z]+$/.test(command) ? command : JSON.stringify(command)}: {\n`);
  expect(start, command).toBeGreaterThan(-1);
  const entry = new RegExp(`\\n    ${code}: ("(?:[^"\\\\]|\\\\.)*")`).exec(table.slice(start, table.indexOf("\n  }", start + 1)));
  expect(entry, `${command} ${code}`).not.toBeNull();
  return JSON.parse(entry![1]!) as string;
}

/** Each command whose exit-2 row speaks of the closest names: a refusal of a far name, what it lists, and how the row says so. */
const FAR_NAME_ROWS: readonly {
  readonly command: string;
  readonly label: string;
  readonly argv: (name: string) => string[];
  readonly lists: RegExp;
  readonly says: string;
}[] = [
  { command: "chat", label: "omega chat --backend (one-shot)", argv: (name) => ["chat", "--backend", name, "say hi"], lists: /start again with --backend <name>, one of:/, says: "the backends chat knows are listed (a one-shot card shows the first few and how many there are)" },
  { command: "chat", label: "omega chat --provider", argv: (name) => ["chat", "--provider", name, "say hi"], lists: /None of the known names is close\. Known: echo, /, says: "the backends chat knows are listed" },
  {
    command: "code-worker",
    label: "omega code-worker chat --provider",
    argv: (name) => ["code-worker", "chat", "--provider", name, "--task", "say hi", "--sandbox-root", "never-made", "--json", "--no-memory"],
    lists: /None of the known names is close\. Known: echo, claude-code, anthropic, openai, openai-responses, codex\./,
    says: "the message lists the known provider names, and the closest when one is close"
  },
  { command: "eval", label: "omega eval --provider", argv: (name) => ["eval", "--spec", "agent.json", "--suite", "suite.json", "--provider", name], lists: /None of the known names is close\. Known: echo, chat-completions, anthropic, vertex, /, says: "every kind it builds is listed" },
  { command: "login", label: "omega login", argv: (name) => ["login", name, "--api-key", "--key", "placeholder"], lists: /^Supported vendors: /m, says: "every vendor Omega supports is listed" },
  { command: "model", label: "omega model smoke --provider", argv: (name) => ["model", "smoke", "--provider", name], lists: /None of the known names is close\. Known: echo, chat-completions, /, says: "every kind the smoke commands build" },
  { command: "model", label: "omega models --provider", argv: (name) => ["models", "--provider", name], lists: /None of the known names is close\. Known: anthropic, openai, /, says: "every provider id the catalog has" },
  { command: "run", label: "omega run --backend", argv: (name) => ["run", "--spec", "agent.json", "--backend", name, "--input", "hi"], lists: /None of the known names is close\. Known: echo, /, says: "the list of known backends" },
  { command: "setup", label: "omega connect --provider", argv: (name) => ["connect", "--provider", name], lists: /^Supported vendors: /m, says: "every vendor Omega supports is listed" }
];

/** The sentence every general description of these refusals uses for what the message names and lists. */
const NAMES_AND_LIST = "names the closest known names when one is close and lists the known names";

describe("the exit-code reference, the release notes and the upgrade guide say what these refusals print", () => {
  it.each(FAR_NAME_ROWS)("$label: a far name gets no closest name, so the command's exit-code row names the closest only when one is close, and lists what is listed", async ({ command, argv, lists, says }) => {
    writeFileSync(path.join(home, "suite.json"), JSON.stringify({ id: "s", cases: [{ id: "c1", input: "hi" }] }));
    const ran = await omega(argv(FAR_WORDS));
    const text = ran.stdout + ran.stderr;
    expect([ran.exit, ran.network]).toEqual([2, []]);
    expect(text).not.toMatch(/Closest: |\(closest match\)/);
    expect(text).toMatch(lists);
    const sentence = exitSentence(command, 2);
    const closest = sentence.split(/[.;]/).filter((clause) => clause.includes("closest"));
    expect(closest.length, sentence).toBeGreaterThan(0);
    for (const clause of closest) expect(clause, sentence).toContain("when one is close");
    expect(sentence).toContain(says);
  }, 60_000);

  it("omega code-worker --provider=<name> and omega run with no name after --backend list no names, and their exit-code rows say what they print", async () => {
    vi.stubEnv("OPENAI_API_KEY", STAND_IN_KEY);
    const equals = await omega(["code-worker", "chat", "--provider=opneai", "--task", "say hi", "--sandbox-root", "never-made", "--json", "--no-memory"]);
    expect([equals.exit, equals.network]).toEqual([2, []]);
    expect(equals.stderr).toContain("give --provider and its value as two arguments (--provider <value>)");
    expect(equals.stderr).not.toMatch(/Known: |Closest: /);
    expect(exitSentence("code-worker", 2)).toContain("or `--provider=<name>`, after a subcommand other than `eval` or in its place (the message asks for `--provider <name>` as two arguments)");
    const bare = await omega(["run", "--spec", "agent.json", "--input", "hi", "--backend"]);
    expect([bare.exit, bare.stdout, bare.stderr, bare.network]).toEqual([2, "", "omega run: --backend needs a value.\nNothing was run. `omega run --help` lists its options.\n", []]);
    expect(exitSentence("run", 2)).toContain("a bare or empty `--backend`, or a following flag, prints `omega run: --backend needs a value.`");
  }, 60_000);

  it("omega mcp serve refuses nothing after --backend through its own argument check (exit 2), so the notes say only an empty name moved from 1 to 2", async () => {
    const missing = await omega(["mcp", "serve", "--spec", "agent.json", "--backend"]);
    expect([missing.exit, missing.stderr.split("\n")[0], missing.network]).toEqual([2, "omega mcp serve: --backend needs a value.", []]);
    const empty = await omega(["mcp", "serve", "--spec", "agent.json", "--backend", ""]);
    expect([empty.exit, empty.stderr, empty.network]).toEqual([2, "omega mcp serve: provider unavailable: --backend needs a vendor, such as openai, anthropic, vertex or ollama (got an empty name).\n", []]);
    for (const file of ["CHANGELOG.md", path.join(".changeset", "unknown-provider-refused.md"), path.join("docs", "public-docs", "help", "upgrading.md")]) {
      const text = readFileSync(path.join(REPO, file), "utf8");
      expect(text, file).toContain("an empty `--backend` name in `omega mcp serve`");
      expect(text, file).not.toContain("with no name after it in `omega run` and `omega mcp serve`");
      expect(text, file).not.toContain("`--backend` of `omega run` and `omega mcp serve` with no name after it");
    }
  }, 60_000);

  it("omega connect and omega setup --provider <a vendor> set up that vendor or exit 2 naming the command to run, and the upgrade guide says so", async () => {
    // At acb935224 the vendor was accepted and ignored: the generic setup, exit 0 (lead ruling 410 Q1).
    for (const command of ["connect", "setup"]) {
      const ran = await omega([command, "--provider", "openai"]);
      expect([ran.exit, ran.stdout, ran.network], command).toEqual([2, "", []]);
      expect(ran.stderr, command).toBe("omega setup --provider openai asks for the openai key in a terminal, and there is none here, so nothing was stored. Store it with: omega login openai --api-key --key <key>\n");
    }
    const login = await omega(["login", "openai", "--api-key", "--key", STAND_IN_KEY]);
    expect([login.exit, login.network]).toEqual([0, []]);
    expect(login.stdout).toContain("Stored openai API key");
    expect(login.stdout + login.stderr).not.toContain(STAND_IN_KEY);
    const ready = await omega(["setup", "--provider", "openai"]);
    expect([ready.exit, ready.stderr, ready.network]).toEqual([0, "", []]);
    expect(ready.stdout).toContain("Credentials ready for: openai (apiKey, stored).");
    const guide = readFileSync(path.join(REPO, "docs", "public-docs", "help", "upgrading.md"), "utf8");
    const row = guide.split("\n").find((line) => line.startsWith("| `omega connect --provider <name>` and `omega setup --provider <name>` |"));
    expect(row).toContain("A vendor it knows is set up: reported ready when its key is stored or set, and otherwise its key asked for in a terminal. With no terminal: exit 0 for a ready vendor, and for `ollama` and `lmstudio`, which need no key, with nothing stored; exit 2 naming `omega login <vendor> --api-key --key <key>` for any other vendor, and for every vendor that needs a key with `--add` or `--force`; exit 2 naming how to start the server for `ollama` and `lmstudio` with either.");
    expect(row).not.toContain("a vendor name there is ignored");
  }, 60_000);

  it("every refusal of a name lists the known names, omega models too, and the general sentences say so", async () => {
    const models = await omega(["models", "--provider", FAR_WORDS]);
    expect([models.exit, models.network]).toEqual([2, []]);
    expect(models.stdout).toMatch(/^No provider: the --provider name given \(not shown\)\. None of the known names is close\. Known: anthropic, openai, /);
    const web = await omega(["web", "--backend", FAR_WORDS, "--port", "0"]);
    expect([web.exit, web.network]).toEqual([2, []]);
    expect(web.stdout + web.stderr).toContain("Unsupported omega web backend: the --backend name given (not shown), so nothing was run. None of the known names is close. Known: echo, ");
    const said: [string, string][] = [
      [GENERATOR, NAMES_AND_LIST],
      [path.join(REPO, "docs", "public-docs", "reference", "exit-codes.md"), NAMES_AND_LIST],
      [path.join(REPO, "CHANGELOG.md"), NAMES_AND_LIST],
      [path.join(REPO, ".changeset", "unknown-provider-refused.md"), NAMES_AND_LIST],
      [path.join(REPO, "docs", "public-docs", "help", "upgrading.md"), NAMES_AND_LIST],
      [path.join(REPO, "docs", "public-docs", "deploy", "web-gui.md"), "exits 2 with `Unsupported omega web backend`, the closest backends when one is close and the known ones"],
      [path.join(REPO, "docs", "public-docs", "help", "troubleshooting", "models-and-keys.md"), "naming the closest backends when one is close and listing the known ones"]
    ];
    for (const [file, sentence] of said) {
      const text = readFileSync(file, "utf8");
      expect(text, path.relative(REPO, file)).toContain(sentence);
      // Every refusal now lists the known names, omega models too (lead ruling 410 Q3).
      expect(text, path.relative(REPO, file)).not.toContain("points to its full list");
    }
  }, 60_000);
});
