import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installNetworkGuard } from "@omega/core/testing";
import { authCommand, loginCommand } from "./auth-command.js";
import { resolveBackendProvider } from "./backend-provider.js";
import { createProvider } from "./cli-main.js";
import { parseMaxOutputTokens, withMaxOutputTokens } from "./cli-model-providers.js";
import { OmegaConnectStore } from "./connect/store.js";
import { runDoctorCommand } from "./doctor/doctor-command.js";
import { mcpServeCommand } from "./mcp-serve-command.js";
import { createWebChatServer, webCommand } from "./web-command.js";

/**
 * The deploy surfaces' `--backend` and argument contract with no key and no network: the one backend
 * resolver `omega run`, `omega web`, `omega mcp serve` and `omega worker` share, and where each command
 * puts a refusal. A vendor the connect store does not know (cohere, bedrock, azure, together, fireworks)
 * must reach every one of them, not only `omega run`.
 */
installNetworkGuard();

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-deploy-surfaces-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ OMEGA_HOME: path.join(home, ".omega-home"), HOME: home, PATH: process.env.PATH ?? "", ...extra });

/** Run `webCommand` to its first return with stdout and stderr captured; the cases here never start a server. */
async function webRefusal(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const write = (sink: string[]) => ((chunk: string | Uint8Array) => (sink.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")), true)) as typeof process.stdout.write;
  const original = { out: process.stdout.write, err: process.stderr.write };
  process.stdout.write = write(out);
  process.stderr.write = write(err);
  try {
    return { code: await webCommand(args), stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = original.out;
    process.stderr.write = original.err;
  }
}

describe("resolveBackendProvider, the one --backend resolution", () => {
  it("routes a vendor only @omega/core knows, with its key and --model, to that vendor's provider", async () => {
    const cohere = await resolveBackendProvider(["--backend", "cohere", "--model", "command-a"], env({ COHERE_API_KEY: "k" }));
    expect(cohere.ok && cohere.provider.id).toBe("cohere:command-a");
    const bedrock = await resolveBackendProvider(["--backend", "bedrock", "--model", "amazon.nova-lite-v1:0"], env({ AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "k" }));
    expect(bedrock.ok && bedrock.provider.id).toBe("bedrock:amazon.nova-lite-v1:0");
  });

  it("names the missing key and the missing --model; it never builds an unauthenticated provider", async () => {
    const noKey = await resolveBackendProvider(["--backend", "cohere", "--model", "command-a"], env());
    expect(noKey).toMatchObject({ ok: false });
    expect(!noKey.ok && noKey.message).toContain("COHERE_API_KEY");
    const noModel = await resolveBackendProvider(["--backend", "cohere"], env({ COHERE_API_KEY: "k" }));
    expect(!noModel.ok && noModel.message).toContain("--model");
  });

  it("keeps the connect store's own refusal for a vendor it knows, and refuses a name nobody knows", async () => {
    for (const vendor of ["anthropic", "openai", "groq", "together", "fireworks"]) {
      const result = await resolveBackendProvider(["--backend", vendor, "--model", "m"], env());
      expect(result.ok, vendor).toBe(false);
      expect(!result.ok && result.message, vendor).not.toMatch(/unknown custom provider/i);
    }
    const unknown = await resolveBackendProvider(["--backend", "nonsense", "--model", "m"], env());
    // A name near no backend is not shown; the refusal is a usage error (exit 2, ruling 309).
    expect(!unknown.ok && [unknown.exitCode, unknown.message.startsWith("no backend: the --backend name given (not shown), so nothing was run. None of the known names is close. Known: ")]).toEqual([2, true]);
    expect(!unknown.ok && unknown.message).not.toContain("nonsense");
  });

  it("refuses --backend with no vendor after it instead of falling back to the echo model", async () => {
    for (const args of [["--backend", ""], ["--backend", "   "], ["--backend", "--model", "m"], ["--model", "m", "--backend"]]) {
      const result = await resolveBackendProvider(args, env({ OPENAI_API_KEY: "k" }));
      expect(result.ok, JSON.stringify(args)).toBe(false);
      expect(!result.ok && result.message, JSON.stringify(args)).toMatch(/--backend needs a vendor/);
    }
  });
});

describe("one --backend/--model pair, one verdict on every surface", () => {
  const spec = async () => {
    const file = path.join(home, "agent.json");
    await writeFile(file, JSON.stringify({ id: "helper", name: "Helper", instructions: "Answer.", model: "echo" }));
    return file;
  };
  async function verdicts(backend: string, model: string, extra: Record<string, string>) {
    const e = env(extra);
    const web = await createWebChatServer({ backend, model, env: e }).then(async (h) => (await h.close(), "ok"), () => "refused");
    const input = new PassThrough();
    input.end();
    const mcp = (await mcpServeCommand(["--spec", await spec(), "--backend", backend, "--model", model], { stdin: input, stdoutStream: new PassThrough(), stderr: () => undefined, env: e })) === 0 ? "ok" : "refused";
    const resolver = (await resolveBackendProvider(["--backend", backend, "--model", model], e)).ok ? "ok" : "refused";
    return { web, mcp, resolver };
  }

  it.each([
    ["openai", "gpt-4o-mini", { OPENAI_API_KEY: "k" }, "ok"],
    ["openai", "gpt-4.1-mini", { OPENAI_API_KEY: "k" }, "ok"],
    ["google", "gemini-2.5-flash", { GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k" }, "ok"],
    ["openai", "gpt-4o-mini", {}, "refused"],
    ["cohere", "command-a", { COHERE_API_KEY: "k" }, "ok"],
    ["cohere", "command-a", {}, "refused"],
    ["nonsense", "m", {}, "refused"],
    ["", "m", { OPENAI_API_KEY: "k" }, "refused"],
    ["  ", "m", { OPENAI_API_KEY: "k" }, "refused"]
  ] as const)("%j --model %s with %j", async (backend, model, extra, verdict) => {
    expect(await verdicts(backend, model, { ...extra })).toEqual({ web: verdict, mcp: verdict, resolver: verdict });
  });

  it("omega web serves the model it was asked for, on a connect-store vendor and on cohere", async () => {
    const overview = async (backend: string, model: string, extra: Record<string, string>) => {
      const handle = await createWebChatServer({ backend, model, env: env(extra) });
      try {
        return ((await (await fetch(`${handle.url}/api/overview`, { headers: { cookie: handle.cookie } })).json()) as { overview: { model: string } }).overview.model;
      } finally {
        await handle.close();
      }
    };
    expect(await overview("openai", "gpt-x-custom", { OPENAI_API_KEY: "k" })).toContain("gpt-x-custom");
    expect(await overview("openai", "gpt-other", { OPENAI_API_KEY: "k" })).toContain("gpt-other");
    expect(await overview("cohere", "command-r7b", { COHERE_API_KEY: "k" })).toContain("command-r7b");
  });
});

describe("omega web", () => {
  it("serves a vendor only @omega/core routes (--backend cohere --model) instead of calling it unsupported", async () => {
    const handle = await createWebChatServer({ backend: "cohere", model: "command-a", env: env({ COHERE_API_KEY: "k" }) });
    try {
      expect((await fetch(`${handle.url}/`)).status).toBe(200);
    } finally {
      await handle.close();
    }
    await expect(createWebChatServer({ backend: "cohere", model: "command-a", env: env() })).rejects.toThrow("COHERE_API_KEY");
    await expect(createWebChatServer({ backend: "cohere", env: env({ COHERE_API_KEY: "k" }) })).rejects.toThrow("--model");
    await expect(createWebChatServer({ backend: "nonsense", model: "m", env: env() })).rejects.toThrow("Unsupported omega web backend");
    await expect(createWebChatServer({ backend: "bedrock", env: env() })).rejects.toThrow("--backend bedrock needs a model: pass --model <id>");
    const bedrock = await createWebChatServer({ backend: "bedrock", model: "amazon.nova-lite-v1:0", env: env({ AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "k" }) });
    try {
      expect((await fetch(`${bedrock.url}/`)).status).toBe(200);
    } finally {
      await bedrock.close();
    }
  });

  it("names a model with --model, and refuses --model with no --backend", async () => {
    const run = await webRefusal(["--model", "gpt-5.4-nano"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("--model needs --backend");
    const missing = await webRefusal(["--backend", "openai", "--model"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("--model requires a model id");
  });

  it("takes --tools as a flag with a value: the next refusal is the bad port, not an unknown flag", async () => {
    const run = await webRefusal(["--tools", "none", "--port", "abc"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("--port must be a number");
    expect(run.stderr).not.toContain("unknown flag");
  });

  it("refuses an unknown flag or a stray word with exit 2 on standard error, serving nothing", async () => {
    for (const bad of [["--prot", "0"], ["--no-such-flag"], ["stray"]]) {
      const run = await webRefusal(bad);
      expect(run.code, bad.join(" ")).toBe(2);
      // A flag by its position only, never its text; a stray word as typed.
      expect(run.stderr).toMatch(/^omega web: (an unrecognised option \(argument 1\)\.|unexpected argument stray\.)\n/);
      expect(run.stderr).not.toMatch(/prot|no-such-flag|unknown flag/);
      expect(run.stdout).toBe("");
    }
  });

  it("prints every refusal on standard error and leaves standard output empty", async () => {
    for (const bad of [["--backend=echo"], ["--backend"], ["--port", "abc"], ["--host", "0.0.0.0"], ["--backend", "gateway"], ["--spec", "/no/such/spec.json"], ["--spec"], ["--tools"]]) {
      const run = await webRefusal(bad);
      expect(run.code, bad.join(" ")).toBe(1);
      expect(run.stdout, bad.join(" ")).toBe("");
      expect(run.stderr.trim().length, bad.join(" ")).toBeGreaterThan(0);
    }
  });
});

describe("auth refusals go to standard error, never standard output", () => {
  async function refusal(args: string[], extra: Partial<Parameters<typeof authCommand>[1]> = {}, command = authCommand) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await command(args, {
      stdout: { write: (v: string) => (stdout.push(v), true) },
      stderr: { write: (v: string) => (stderr.push(v), true) },
      env: env(),
      store: new OmegaConnectStore({ dir: path.join(home, "store") }),
      isTty: false,
      ...extra
    } as never);
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }
  const expectErrOnly = (run: { code: number; stdout: string; stderr: string }, message: RegExp, code = 1) => {
    expect(run.code).toBe(code);
    expect(run.stderr).toMatch(message);
    expect(run.stdout).not.toMatch(message);
  };

  /** Seams that let a sign-in start without a browser or the network; every request is answered 403. */
  const deniedSignIn = {
    fetch: (async () => new Response("denied", { status: 403 })) as unknown as typeof fetch,
    openBrowser: () => undefined,
    autoCallback: (url: string) => ({ code: "c", state: new URL(url).searchParams.get("state") ?? "" })
  };

  it.each(["--openai", "--anthropic"])("the subscription-terms refusal without an acknowledgment (%s)", async (vendor) => {
    expectErrOnly(await refusal(["login", vendor, "--oauth"], deniedSignIn), /Refusing without acknowledgment/);
  });

  it("the Anthropic Console sign-in without a terminal", async () => {
    expectErrOnly(await refusal(["claude"], {}, loginCommand), /Signing in to the Anthropic Console needs a terminal/);
  });

  it("a reuse that finds no credential", async () => {
    await new OmegaConnectStore({ dir: path.join(home, "store") }).acknowledgeTos("2026-06-10T00:00:00Z");
    expectErrOnly(await refusal(["login", "--openai", "--reuse"], { readCodex: async () => ({ ok: false, origin: "fixture", reason: "no file" }) }), /Could not reuse openai credentials: no file/);
  });

  it("the Claude subscription route without Claude Code installed", async () => {
    expectErrOnly(
      await refusal(["login", "--reuse"], { locateClaudeCode: () => ({ ok: false, reason: "Claude Code (`claude`) was not found (fixture)." }) }),
      /Claude Code \(`claude`\) was not found/
    );
  });

  it("a failed OAuth login", async () => {
    await new OmegaConnectStore({ dir: path.join(home, "store") }).acknowledgeTos("2026-06-10T00:00:00Z");
    expectErrOnly(await refusal(["login", "--openai", "--oauth"], deniedSignIn), /OAuth login failed/);
  });

  it("logout of a vendor nobody knows (exit 2, a usage error: lead ruling 309)", async () => {
    const run = await refusal(["logout", "no-such-vendor"]);
    expectErrOnly(run, /^Unsupported vendor: the vendor name given \(not shown\)\. Nothing was written/, 2);
    expect(run.stdout + run.stderr).not.toContain("no-such-vendor"); // near no vendor, so not shown
  });
});

describe("--max-output-tokens", () => {
  /** The maxOutputTokens each call reaches the vendor with, for a capped provider asked to answer `ask`. */
  async function seen(cap: string | undefined, ask: number | undefined, stream = false): Promise<(number | undefined)[]> {
    const calls: (number | undefined)[] = [];
    const inner = {
      id: "stub:m",
      supports: {},
      toolResultMedia: {},
      generate: async (request: { maxOutputTokens?: number }) => (calls.push(request.maxOutputTokens), { content: "ok" }),
      stream: async function* (request: { maxOutputTokens?: number }) { calls.push(request.maxOutputTokens); yield { type: "model.stream.delta", delta: "ok" }; }
    };
    const parsed = parseMaxOutputTokens(cap);
    const provider = parsed.ok && parsed.tokens !== undefined ? withMaxOutputTokens(inner as never, parsed.tokens) : (inner as never);
    const request = { messages: [], ...(ask !== undefined ? { maxOutputTokens: ask } : {}) } as never;
    if (stream) { for await (const _ of (provider as { stream: (r: never) => AsyncIterable<unknown> }).stream(request)) void _; } else await (provider as { generate: (r: never) => Promise<unknown> }).generate(request);
    return calls;
  }

  it("holds a call's output allowance at the cap, whether it asked for more, nothing, or less", async () => {
    expect(await seen("256", 1024)).toEqual([256]);
    expect(await seen("256", undefined)).toEqual([256]);
    expect(await seen("256", 100)).toEqual([100]);
    expect(await seen("256", 8192, true)).toEqual([256]);
    expect(await seen(undefined, 1024)).toEqual([1024]);
  });

  it.each(["0", "-5", "1.5", "abc", "", "1e3", "99999999999"])("refuses %j on every surface that takes it", async (bad) => {
    expect(parseMaxOutputTokens(bad)).toMatchObject({ ok: false });
    expect(await resolveBackendProvider(["--backend", "cohere", "--model", "m", "--max-output-tokens", bad], env({ COHERE_API_KEY: "k" }))).toMatchObject({ ok: false });
    expect(() => createProvider(["--provider", "cohere", "--model", "m", "--max-output-tokens", bad], { COHERE_API_KEY: "k" })).toThrow(/max-output-tokens/);
    expect((await webRefusal(["--backend", "cohere", "--model", "m", "--max-output-tokens", bad])).stderr).toMatch(/needs a whole number/);
  });

  it("is a flag omega web and omega mcp serve accept, and the resolver and the worker apply it", async () => {
    const resolved = await resolveBackendProvider(["--backend", "cohere", "--model", "m", "--max-output-tokens", "256"], env({ COHERE_API_KEY: "k" }));
    expect(resolved.ok && resolved.provider.id).toBe("cohere:m");
    expect(createProvider(["--provider", "cohere", "--model", "m", "--max-output-tokens", "256"], { COHERE_API_KEY: "k" }).id).toBe("cohere:m");
    const sent: (number | undefined)[] = [];
    const stub = { id: "stub:m", supports: ["text"], toolResultMedia: [], generate: async (request: { maxOutputTokens?: number }) => (sent.push(request.maxOutputTokens), { content: "hello" }) };
    const handle = await createWebChatServer({ provider: stub as never, maxOutputTokens: 200, env: env() });
    try {
      await fetch(`${handle.url}/api/chat`, { method: "POST", headers: { "content-type": "application/json", cookie: handle.cookie }, body: JSON.stringify({ message: "hi", sessionId: "s" }) });
    } finally {
      await handle.close();
    }
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((tokens) => tokens !== undefined && tokens <= 200)).toBe(true);
    const spec = path.join(home, "agent.json");
    await writeFile(spec, JSON.stringify({ id: "helper", name: "Helper", instructions: "Answer.", model: "echo" }));
    const input = new PassThrough();
    input.end();
    const stderr: string[] = [];
    const code = await mcpServeCommand(["--spec", spec, "--backend", "cohere", "--model", "m", "--max-output-tokens", "256"], { stdin: input, stdoutStream: new PassThrough(), stderr: (t) => stderr.push(t), env: env({ COHERE_API_KEY: "k" }) });
    expect(code, stderr.join("")).toBe(0);
  });
});

describe("omega login and omega doctor", () => {
  it("login prints a refusal on standard error, nothing on standard output, and stores nothing", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = { stdout: { write: (v: string) => (stdout.push(v), true) }, stderr: { write: (v: string) => (stderr.push(v), true) }, env: env(), isTty: false };
    expect(await loginCommand(["no-such-vendor", "--api-key", "--key", "k"], io)).toBe(2); // an unknown vendor is a usage error
    expect(await authCommand(["frobnicate"], io)).toBe(1);
    expect(await authCommand(["login", "--anthropic", "--api-key"], { ...io, prompt: async () => "" })).toBe(1);
    expect(stdout.join("")).toBe("");
    expect(stderr.join("")).toMatch(/^Unsupported vendor: the vendor name given \(not shown\)\./);
    expect(stderr.join("")).not.toContain("no-such-vendor"); // near no vendor, so not shown
    expect(stderr.join("")).toMatch(/Unknown auth subcommand: frobnicate/);
    expect(stderr.join("")).toMatch(/No key entered|No API key/);
  });

  it("login without a stderr still writes the refusal where it always did (the TUI passes only stdout)", async () => {
    const stdout: string[] = [];
    expect(await loginCommand(["no-such-vendor"], { stdout: { write: (v: string | Uint8Array) => (stdout.push(String(v)), true) }, env: env(), isTty: false })).toBe(2);
    expect(stdout.join("")).toMatch(/^Unsupported vendor: the vendor name given \(not shown\)\./);
    expect(stdout.join("")).not.toContain("no-such-vendor");
  });

  it("doctor refuses an unknown flag or a stray word with exit 2 on standard error, and still takes --json and --fix", async () => {
    for (const bad of [["--jsno"], ["--verbose"], ["fix"]]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runDoctorCommand(bad, { env: env(), workspace: home, stdout: { write: (v: string | Uint8Array) => (stdout.push(String(v)), true) }, stderr: { write: (v: string | Uint8Array) => (stderr.push(String(v)), true) } });
      expect(code, bad.join(" ")).toBe(2);
      expect(stdout.join("")).toBe("");
      expect(stderr.join("")).toMatch(/^omega doctor: (unknown flag|unexpected argument) .*\nusage: omega doctor \[--fix\] \[--online\] \[--json\]\n       omega doctor sandbox \[--json\]\n       omega doctor --server <url> \[--token-file <path>\] \[--timeout <seconds>\] \[--json\]\n$/);
    }
    const out: string[] = [];
    await runDoctorCommand(["--json"], { env: env(), workspace: home, stdout: { write: (v: string | Uint8Array) => (out.push(String(v)), true) } });
    expect(JSON.parse(out.join("")).protocol).toBe("omega-doctor-report/v1");
    const help: string[] = [];
    expect(await runDoctorCommand(["--help"], { env: env(), workspace: home, stdout: { write: (v: string | Uint8Array) => (help.push(String(v)), true) } })).toBe(0);
    expect(help.join("")).toBe("usage: omega doctor [--fix] [--online] [--json]\n       omega doctor sandbox [--json]\n       omega doctor --server <url> [--token-file <path>] [--timeout <seconds>] [--json]\n");
  });
});

describe("omega mcp serve --backend", () => {
  async function serve(args: string[], extra: Record<string, string> = {}) {
    const spec = path.join(home, "agent.json");
    await writeFile(spec, JSON.stringify({ id: "helper", name: "Helper", instructions: "Answer.", model: "echo" }));
    const stderr: string[] = [];
    const input = new PassThrough();
    input.end();
    const code = await mcpServeCommand(["--spec", spec, ...args], { stdin: input, stdoutStream: new PassThrough(), stderr: (t) => stderr.push(t), env: env(extra) });
    return { code, stderr: stderr.join("") };
  }

  it("starts on a vendor only @omega/core routes and says which model it serves", async () => {
    const run = await serve(["--backend", "cohere", "--model", "command-a"], { COHERE_API_KEY: "k" });
    expect(run.code).toBe(0);
    expect(run.stderr).toContain("model: cohere:command-a");
  });

  it("refuses with exit 1 and the reason when the key or the model is missing", async () => {
    expect(await serve(["--backend", "cohere", "--model", "command-a"])).toMatchObject({ code: 1 });
    expect((await serve(["--backend", "cohere", "--model", "command-a"])).stderr).toMatch(/provider unavailable: .*COHERE_API_KEY/);
    expect((await serve(["--backend", "cohere"], { COHERE_API_KEY: "k" })).stderr).toContain("--model");
  });
});

describe("omega worker --provider", () => {
  it.each([
    ["cohere", "COHERE_API_KEY", "cohere:m"],
    ["together", "TOGETHER_API_KEY", "togetherai:m"],
    ["togetherai", "TOGETHER_API_KEY", "togetherai:m"],
    ["fireworks", "FIREWORKS_API_KEY", "fireworks-ai:m"],
    ["fireworks-ai", "FIREWORKS_API_KEY", "fireworks-ai:m"]
  ])("--provider %s builds that vendor's provider from its key and --model", (kind, key, id) => {
    expect(createProvider(["--provider", kind, "--model", "m"], { [key]: "k" }).id).toBe(id);
    expect(() => createProvider(["--provider", kind, "--model", "m"], {})).toThrow();
    expect(() => createProvider(["--provider", kind], { [key]: "k" })).toThrow(/--model|OMEGA_MODEL/);
  });

  it("--provider azure refuses a missing AZURE_OPENAI_API_KEY at start, like the other key vendors", () => {
    const base = { AZURE_OPENAI_ENDPOINT: "https://example.openai.azure.com" };
    expect(() => createProvider(["--provider", "azure", "--model", "m"], base)).toThrow(/AZURE_OPENAI_API_KEY/);
    expect(createProvider(["--provider", "azure", "--model", "m"], { ...base, AZURE_OPENAI_API_KEY: "k" }).id).toBe("azure:m");
  });

  it("--provider bedrock builds from --model (credentials and region are read at the first request), and --provider-id renames a vendor provider to match the spec's model", () => {
    expect(createProvider(["--provider", "bedrock", "--model", "m"], {}).id).toBe("bedrock:m");
    expect(() => createProvider(["--provider", "bedrock"], {})).toThrow(/--model|OMEGA_MODEL/);
    const renamed = createProvider(["--provider", "cohere", "--model", "m", "--provider-id", "support-model"], { COHERE_API_KEY: "k" });
    expect(renamed.id).toBe("support-model");
    expect(renamed.provider.id).toBe("support-model");
  });

  it("still refuses a provider kind nobody knows", () => {
    expect(() => createProvider(["--provider", "nonsense"], {})).toThrow("Unsupported provider: the --provider name given (not shown), so nothing was run.");
  });
});

describe("--backend ollama, the server's address", () => {
  /** The URL the Ollama provider calls for one turn, with OLLAMA_HOST as given (or unset). */
  async function calledUrl(host: string | undefined): Promise<string> {
    const urls: string[] = [];
    const fetchStub = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ id: "x", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const { resolveConnectBackend } = await import("./connect/backend.js");
    const resolution = await resolveConnectBackend({ vendor: "ollama", model: "qwen2.5:3b", env: env(host === undefined ? {} : { OLLAMA_HOST: host }), fetch: fetchStub });
    if (!resolution.ok) throw new Error(resolution.reason);
    await resolution.provider.generate({ messages: [{ role: "user", content: "hi" }] } as never);
    return urls[0]!;
  }

  it("is localhost:11434 until OLLAMA_HOST says otherwise", async () => {
    expect(await calledUrl(undefined)).toBe("http://localhost:11434/v1/chat/completions");
  });

  it.each([
    ["host.docker.internal:11434", "http://host.docker.internal:11434/v1/chat/completions"],
    ["http://192.168.1.5:11434", "http://192.168.1.5:11434/v1/chat/completions"],
    ["https://ollama.internal.example/", "https://ollama.internal.example/v1/chat/completions"],
    ["http://gpu-box:8080/v1", "http://gpu-box:8080/v1/chat/completions"],
    ["  gpu-box  ", "http://gpu-box/v1/chat/completions"]
  ])("OLLAMA_HOST=%j is called at %s", async (host, url) => {
    expect(await calledUrl(host)).toBe(url);
  });

  it("an empty OLLAMA_HOST is the default", async () => {
    expect(await calledUrl("  ")).toBe("http://localhost:11434/v1/chat/completions");
  });
});
