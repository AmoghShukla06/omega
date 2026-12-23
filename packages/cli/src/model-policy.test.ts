import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { AnthropicMessagesProvider, EchoModelProvider } from "@omega/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { backendRefusalExitCode, resolveBackendProvider } from "./backend-provider.js";
import { loadChatConfigWithDiagnostics } from "./chat/config.js";
import {
  checkManagedModelPolicy,
  managedRefusalAdvice,
  setManagedSettingsSystemPathForTests,
} from "./chat/managed-settings.js";
import { modelRowsForVendor } from "./chat/tui/model-catalog.js";
import { safeTuiError } from "./chat/tui/error-safety.js";
import { runMain } from "./cli-main.js";
import { runClaudeCodeCodeWorker } from "./code-worker-claude-code-route.js";
import { gaiaModelTiers } from "./gaia-command.js";
import { hubCommand } from "./hub/hub-command.js";
import { captureIo } from "./hub/hub-test-support.js";
import { defaultLearnLoopProviderFactory } from "./learn-loop-evaluation.js";
import { memoryMultimodalCommand } from "./memory-multimodal.js";
import { ModelPolicyRefusedError, modelRefusal, resolvedModelRefusal } from "./model-policy.js";
import { resolveOsServeProvider } from "./os-serve-provider.js";
import { resolveSocietyModel } from "./society-run-command.js";
import { createWebChatServer } from "./web-command.js";

/** A stub of the two wire formats the commands use; it records each model a request names. */
const requested: string[] = [];
const stub = http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += String(chunk);
  });
  request.on("end", () => {
    const { model = "?", stream } = JSON.parse(body || "{}") as {
      model?: string;
      stream?: boolean;
    };
    requested.push(model);
    if (stream === true) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ id: "x", model, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        request.url?.includes("/messages")
          ? {
              id: "x",
              type: "message",
              role: "assistant",
              model,
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 },
            }
          : {
              id: "x",
              object: "chat.completion",
              model,
              choices: [
                { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            },
      ),
    );
  });
});

let root = "";
let env: NodeJS.ProcessEnv = {};
const previousCwd = process.cwd();
const write = (name: string, value: unknown): string => {
  const file = path.join(root, name);
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return file;
};
const DENY = { models: { denylist: ["corp-blocked", "gpt-blocked", "claude-blocked"] } };
const UNREADABLE = "{ not json";
const policy = (value: unknown): void =>
  setManagedSettingsSystemPathForTests(write("managed-settings.json", value));
const denied = (model: string): string =>
  `Model "${model}" is blocked by managed policy (models.denylist).`;
const unreadable = (model: string): string =>
  `Model "${model}" is blocked because managed settings failed closed.`;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    stub.listen(0, "127.0.0.1", resolve);
  });
});
afterAll(async () => {
  await new Promise((resolve) => {
    stub.close(resolve);
  });
});
beforeEach(() => {
  requested.length = 0;
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-model-policy-")));
  mkdirSync(path.join(root, "home"), { mode: 0o700 });
  const origin = `http://127.0.0.1:${String((stub.address() as AddressInfo).port)}`;
  const providers = write("providers.json", {
    providers: [
      {
        id: "corp",
        label: "Corp",
        kind: "openai-compatible",
        baseUrl: `${origin}/v1`,
        apiKeyEnv: "CORP_KEY",
        defaultModel: "corp-open",
        models: ["corp-open", "corp-blocked"],
      },
    ],
  });
  env = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    OMEGA_HOME: path.join(root, "home"),
    OMEGA_PROVIDERS_FILE: providers,
    CORP_KEY: "stub",
    OPENAI_API_KEY: "stub",
    OPENAI_BASE_URL: `${origin}/v1`,
    ANTHROPIC_API_KEY: "stub",
    ANTHROPIC_BASE_URL: origin,
    OMEGA_MODEL_BASE_URL: `${origin}/v1`,
    OMEGA_MODEL_API_KEY: "stub",
    OMEGA_MODEL_RETRY: "off",
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  const spec = { id: "a", name: "a", instructions: "be short" };
  write("omega.agent.json", { ...spec, model: "echo" });
  write("openai.json", { ...spec, model: "openai:gpt-blocked" });
  write("stubbed.json", { ...spec, model: "stubbed" });
  write("suite.json", {
    id: "s",
    name: "s",
    judges: [],
    cases: [
      { id: "c", input: "hi", judges: [{ kind: "output.contains", params: { text: "ok" } }] },
    ],
  });
  write("tasks.json", [{ id: "t", question: "q", gold: "a", level: 1 }]);
  process.chdir(root);
});
afterEach(() => {
  process.chdir(previousCwd);
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** Runs a command as the `omega` binary does and returns what it printed, its exit code and the models it called. */
async function omega(args: string[]): Promise<{ readonly printed: string; readonly exit: number }> {
  for (const name of Object.keys(process.env))
    if (/_API_KEY$|_BASE_URL$|^OMEGA_|CREDENTIALS$|CREDS$/u.test(name) && env[name] === undefined)
      vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  let printed = "";
  const take = ((chunk: unknown) => {
    printed += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  vi.spyOn(process.stdout, "write").mockImplementation(take);
  vi.spyOn(process.stderr, "write").mockImplementation(take);
  process.exitCode = undefined;
  await runMain(args);
  return { printed, exit: Number(process.exitCode ?? 0) };
}

const COMMANDS: readonly (readonly [name: string, model: string, args: readonly string[]])[] = [
  [
    "run --backend",
    "corp-blocked",
    [
      "run",
      "--spec",
      "omega.agent.json",
      "--input",
      "hi",
      "--backend",
      "corp",
      "--model",
      "corp-blocked",
    ],
  ],
  [
    "run on the spec's own model",
    "openai:gpt-blocked",
    ["run", "--spec", "openai.json", "--input", "hi"],
  ],
  [
    "contract --backend",
    "corp-blocked",
    ["contract", "--spec", "omega.agent.json", "--backend", "corp", "--model", "corp-blocked"],
  ],
  [
    "society run",
    "corp-blocked",
    [
      "society",
      "run",
      "--goal",
      "say hi",
      "--model",
      "corp:corp-blocked",
      "--max-agents",
      "2",
      "--max-seconds",
      "20",
    ],
  ],
  [
    "mcp serve",
    "corp-blocked",
    ["mcp", "serve", "--spec", "omega.agent.json", "--backend", "corp", "--model", "corp-blocked"],
  ],
  [
    "web --backend <vendor>",
    "corp-blocked",
    ["web", "--backend", "corp", "--model", "corp-blocked", "--port", "0"],
  ],
  [
    "web --backend gateway",
    "corp-blocked",
    ["web", "--backend", "gateway", "--model", "corp-blocked", "--port", "0"],
  ],
  [
    "eval --provider chat-completions",
    "corp-blocked",
    [
      "eval",
      "--spec",
      "stubbed.json",
      "--suite",
      "suite.json",
      "--provider",
      "chat-completions",
      "--provider-id",
      "stubbed",
      "--model",
      "corp-blocked",
    ],
  ],
  [
    "eval --provider anthropic",
    "claude-blocked",
    [
      "eval",
      "--spec",
      "stubbed.json",
      "--suite",
      "suite.json",
      "--provider",
      "anthropic",
      "--provider-id",
      "stubbed",
      "--model",
      "claude-blocked",
    ],
  ],
  [
    "eval --provider openai",
    "gpt-blocked",
    [
      "eval",
      "--spec",
      "stubbed.json",
      "--suite",
      "suite.json",
      "--provider",
      "openai",
      "--provider-id",
      "stubbed",
      "--model",
      "gpt-blocked",
    ],
  ],
  [
    "worker",
    "corp-blocked",
    ["worker", "--provider", "chat-completions", "--model", "corp-blocked"],
  ],
  [
    "model smoke",
    "corp-blocked",
    ["model", "smoke", "chat-completions", "--model", "corp-blocked"],
  ],
  [
    "model conformance",
    "corp-blocked",
    ["model", "conformance", "responses", "--model", "corp-blocked"],
  ],
  [
    "code-worker chat",
    "gpt-blocked",
    ["code-worker", "chat", "--task", "say hi", "--model", "gpt-blocked", "--max-turns", "1"],
  ],
  [
    "code-worker chat --provider anthropic",
    "claude-blocked",
    [
      "code-worker",
      "chat",
      "--task",
      "say hi",
      "--provider",
      "anthropic",
      "--model",
      "claude-blocked",
      "--max-turns",
      "1",
    ],
  ],
  [
    "gaia run",
    "openai:gpt-blocked",
    ["gaia", "run", "--tasks", "tasks.json", "--model", "openai:gpt-blocked"],
  ],
  [
    "agents run",
    "openai:gpt-blocked",
    ["agents", "run", "say hi", "--model", "openai:gpt-blocked", "--workspace", "."],
  ],
];

describe("a very long model name", () => {
  const spaces = (length: number): string => "\t ".repeat(length / 2);

  it("costs the policy check time in step with its length, not with the square of it", () => {
    const best = (length: number): number =>
      Math.min(
        ...[1, 2, 3].map(() => {
          const start = performance.now();
          const settings = { models: { allowlist: ["gemini:*", spaces(length)] } };
          expect(checkManagedModelPolicy(settings, `${spaces(length)}x`, "openai").allowed).toBe(
            false,
          );
          return performance.now() - start;
        }),
      );
    best(1_000); // warm up
    // Eight times the length: about eight times the work, with room for a busy machine.
    expect(best(32_000)).toBeLessThan(24 * Math.max(best(4_000), 1));
  }, 60_000);

  it("still finds the provider name after a few spaces", () => {
    const settings = { models: { allowlist: ["gemini:*"] } };
    expect(checkManagedModelPolicy(settings, "  google/gemini-3-pro", "google").allowed).toBe(true);
    expect(checkManagedModelPolicy(settings, "  google/gemini-3-pro", "openai").allowed).toBe(
      false,
    );
  });

  const projectFile = (): string => path.join(root, ".omega", "chat.config.json");
  const project = (model: string): void => {
    mkdirSync(path.join(root, ".omega"), { recursive: true });
    writeFileSync(projectFile(), JSON.stringify({ backend: "openai", model }));
  };

  it("is not used from a project's or your own settings file, and the warning gives its length", () => {
    const load = () => loadChatConfigWithDiagnostics(root, env, { migrate: false });
    write("home/config.json", { backend: "openai", model: "mine" });
    project(`${spaces(200_000)}x`);
    expect(load().config.model).toBe("mine");
    expect(load().diagnostics).toEqual([
      {
        code: "invalid-shape",
        source: "project",
        file: projectFile(),
        path: "model",
        message:
          "Project chat config model not used: it has 200001 characters, and a model id has at most 2048.",
      },
    ]);

    rmSync(projectFile());
    write("home/config.json", { backend: "openai", model: "m".repeat(2_049) });
    expect(load().config.model).toBeUndefined();
    expect(load().diagnostics.map((entry) => [entry.source, entry.path])).toEqual([
      ["user", "model"],
    ]);
    write("home/config.json", { backend: "openai", model: "m".repeat(2_048) });
    expect(load().config.model).toHaveLength(2_048);
    expect(load().diagnostics).toEqual([]);
  });

  it("does not hold up a chat in a folder without a trust decision, and the policy still refuses", async () => {
    policy({ models: { allowlist: ["gemini:*"] } });
    project(`${spaces(400_000)}x`);
    const { printed, exit } = await omega(["chat", "--no-tui", "hi"]);
    expect(printed).toContain("Project chat config model not used");
    expect(printed).toContain("is not permitted by managed policy");
    expect(exit).toBe(2);
    expect(requested).toEqual([]);
  }, 60_000);
});

describe("a command given a model the managed policy refuses", () => {
  it.each(COMMANDS)(
    "%s says so, exits 2 and sends nothing",
    async (_name, model, args) => {
      policy(DENY);
      const blocked = await omega([...args]);
      expect(blocked.printed).toContain(denied(model));
      policy(UNREADABLE);
      const closed = await omega([...args]);
      expect(closed.printed).toContain(unreadable(model));
      expect([blocked.exit, closed.exit]).toEqual([2, 2]);
      expect(requested).toEqual([]);
    },
    60_000,
  );

  it("runs a permitted model as before", async () => {
    policy(DENY);
    const { exit } = await omega([
      "run",
      "--spec",
      "omega.agent.json",
      "--input",
      "hi",
      "--backend",
      "corp",
    ]);
    expect({ exit, requested }).toEqual({ exit: 0, requested: ["corp-open"] });
  }, 60_000);

  it("runs the echo model under any policy: it sends nothing", async () => {
    policy(UNREADABLE);
    expect((await omega(["run", "--spec", "omega.agent.json", "--input", "hi"])).exit).toBe(0);
    expect(
      (
        await omega([
          "run",
          "--spec",
          "omega.agent.json",
          "--input",
          "hi",
          "--backend",
          "echo",
          "--model",
          "gpt-blocked",
        ])
      ).exit,
    ).toBe(0);
  }, 60_000);
});

describe("a model nobody typed", () => {
  it("is refused when it comes from the saved chat config (society run, runs search --ai)", async () => {
    policy(DENY);
    writeFileSync(
      path.join(root, "home", "config.json"),
      JSON.stringify({ backend: "corp", model: "corp-blocked" }),
    );
    expect(await resolveSocietyModel(undefined, env, root)).toEqual({
      ok: false,
      message: denied("corp-blocked"),
    });
    mkdirSync(path.join(root, ".omega"));
    write(".omega/runs.json", { schemaVersion: 1, runs: [] });
    const search = await omega([
      "runs",
      "search",
      "--ai",
      "which runs failed",
      "--run-store",
      ".omega/runs.json",
    ]);
    expect(search.printed).toContain(denied("corp-blocked"));
    expect({ exit: search.exit, requested }).toEqual({ exit: 2, requested: [] });
  }, 60_000);

  it("is refused when it is a default or a fallback", async () => {
    policy({ models: { denylist: ["gpt-*", "gemini-*", "google/gemini-*"] } });
    // The gateway's OMEGA_MODEL, GAIA's second tier, the media model behind a key, the daemon's Vertex default.
    await expect(
      createWebChatServer({
        backend: "gateway",
        env: { ...env, OMEGA_MODEL: "gpt-blocked" },
        port: 0,
      }),
    ).rejects.toThrow(denied("gpt-blocked"));
    expect(() =>
      gaiaModelTiers({ env: { ANTHROPIC_API_KEY: "stub", OPENAI_API_KEY: "stub" } }),
    ).toThrow(/^Model "openai:gpt-[^"]+" is blocked by managed policy/u);
    const sent = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("sent"));
    const image = path.join(root, "a.png");
    writeFileSync(
      image,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    for (const key of ["GEMINI_API_KEY", "OPENROUTER_API_KEY"]) {
      const place = [
        "--scope",
        "workspace",
        "--workspace",
        "w",
        "--store",
        path.join(root, `${key}.json`),
        "--vault",
        path.join(root, key),
      ];
      const media = { env: { [key]: "stub" } },
        out = { stdout: { write: () => true } as unknown as NodeJS.WriteStream };
      await expect(
        memoryMultimodalCommand(["ingest", image, ...place], out, media),
        key,
      ).rejects.toThrow(/gemini-[^"]+" is blocked by managed policy/u);
      expect(
        await memoryMultimodalCommand(["ingest", write("a.txt", "text"), ...place], out, media),
        "a text file calls no model",
      ).toBe(0);
    }
    expect(sent).not.toHaveBeenCalled();
    expect(await resolveOsServeProvider({ backend: "vertex", env })).toEqual({
      ok: false,
      reason: denied("gemini-3.5-flash"),
    });
    expect(await resolveOsServeProvider({ backend: "openai", model: "gpt-blocked", env })).toEqual({
      ok: false,
      reason: denied("gpt-blocked"),
    });
  });

  it("is refused when Claude Code would choose it: under a policy the model is named, so that it can be checked", async () => {
    const claude = write(
      "claude",
      `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(path.join(root, "started"))}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }));\n`,
    );
    chmodSync(claude, 0o755);
    const run = (args: string[]): Promise<number> =>
      runClaudeCodeCodeWorker(
        ["--provider", "claude-code", "--claude-bin", claude, ...args],
        "hi",
        { env, cwd: root },
      );
    policy({ models: { denylist: ["anthropic/claude-opus-*"] } });
    await expect(run([])).rejects.toThrow(
      /^Model "claude-opus-[^"]+" is blocked by managed policy/u,
    );
    await expect(run(["--model", "opus"])).rejects.toThrow(ModelPolicyRefusedError); // Claude Code's own short name for it
    policy({ models: { denylist: ["claude-code:*"] } });
    await expect(run(["--model", "claude-haiku-4-5"])).rejects.toThrow(denied("claude-haiku-4-5"));
  });

  it("is refused for the learning loop's grader as for its candidate", () => {
    policy(DENY);
    expect(() => defaultLearnLoopProviderFactory("openai:gpt-blocked", env)).toThrow(
      denied("openai:gpt-blocked"),
    );
  });
});

it("omega hub run --live and hub check --stamp start no entry on a refused model", async () => {
  policy({ models: { denylist: ["openai:*"] } });
  const calls: unknown[] = [];
  const spawn = async (...call: unknown[]): Promise<number> => {
    calls.push(call);
    return 0;
  };
  for (const args of [
    ["run", "cafe-chat-page", "--live", "openai:gpt-4o-mini"],
    ["check", "cafe-chat-page", "--live", "openai:gpt-4o-mini", "--stamp"],
  ]) {
    const { io, text } = captureIo({ spawn, env: { OPENAI_API_KEY: "" } });
    process.chdir(previousCwd);
    expect(await hubCommand(args, io), args[0]).toBe(2);
    expect(text(), args[0]).toBe(`${denied("openai:gpt-4o-mini")}\n`);
  }
  expect(calls).toEqual([]);
});

describe("the shared check", () => {
  const refuses = (
    models: { readonly allowlist?: string[]; readonly denylist?: string[] },
    model: string,
    provider?: string,
  ): boolean => {
    policy({ models });
    return modelRefusal({}, model, provider) !== undefined;
  };

  it("knows a provider by each of its names, in a rule and in the choice", () => {
    for (const rule of ["gemini:*", "gemini/*", "google:*", "google/gemini-3*"]) {
      for (const provider of ["google", "gemini", "Gemini"])
        expect(
          refuses({ denylist: [rule] }, "gemini-3.5-flash", provider),
          `${rule} on ${provider}`,
        ).toBe(true);
      expect(refuses({ denylist: [rule] }, "gemini:gemini-3.5-flash"), rule).toBe(true);
      expect(refuses({ allowlist: [rule] }, "gemini-3.5-flash", "google"), rule).toBe(false);
    }
    expect(refuses({ denylist: ["fireworks:*"] }, "fireworks-ai:accounts/x/models/y")).toBe(true);
    expect(refuses({ denylist: ["togetherai/meta-llama/*"] }, "meta-llama/x", "together")).toBe(
      true,
    );
    expect(refuses({ allowlist: ["claude:*"] }, "claude-opus-5-5", "anthropic")).toBe(false);
  });

  it("does not take a model's own vendor prefix for the provider it runs on", () => {
    expect(refuses({ denylist: ["openai:*"] }, "gpt-5", "openrouter")).toBe(false);
    expect(refuses({ allowlist: ["gpt*"] }, "claude-opus-5-5", "openai")).toBe(true); // `gpt` is also a name of openai
    expect(refuses({ denylist: ["openai/gpt-5"] }, "openai/gpt-5", "openrouter")).toBe(true); // the rule is that model's id there
  });

  it("asks about the model a resolver chose, on the backend that was named or implied", () => {
    policy({ models: { denylist: ["corp:real"] } });
    const provider = { id: "x" };
    expect(
      resolvedModelRefusal({}, { provider, model: "real" }, { backend: "corp", model: "short" }),
    ).toBe(denied("real"));
    expect(resolvedModelRefusal({}, { provider, model: "real", impliedBackend: "corp" })).toBe(
      denied("real"),
    );
    expect(
      resolvedModelRefusal(
        {},
        { provider: { id: "x", requestModel: "real" } },
        { backend: "corp" },
      ),
    ).toBe(denied("real"));
    expect(
      resolvedModelRefusal(
        {},
        { provider: new EchoModelProvider() },
        { backend: "corp", model: "real" },
      ),
    ).toBeUndefined();
    // A custom provider's model may be called echo: it is a real one.
    policy({ models: { denylist: ["corp:echo"] } });
    expect(
      resolvedModelRefusal({}, { provider: { id: "echo" }, model: "echo" }, { backend: "corp" }),
    ).toBe(denied("echo"));
  });

  it("marks the refusal as a usage error, exit code 2", async () => {
    policy(DENY);
    expect(
      await resolveBackendProvider(["--backend", "corp", "--model", "corp-blocked"], env),
    ).toEqual({ ok: false, message: denied("corp-blocked"), exitCode: 2 });
    expect(backendRefusalExitCode(new ModelPolicyRefusedError("x"))).toBe(2);
  });

  it("gives the /model picker the same words as the commands", () => {
    policy(UNREADABLE);
    expect(
      modelRowsForVendor("anthropic", "claude-opus-5-5").find((row) => row.id === "claude-opus-5-5")
        ?.managedPolicyReason,
    ).toBe(unreadable("claude-opus-5-5"));
    expect(checkManagedModelPolicy(DENY, "gpt-blocked", "openai")).toEqual({
      allowed: false,
      reason: denied("gpt-blocked"),
    });
  });
});

describe("a refused full-screen /model", () => {
  const CONNECTION = "Check the connection and configuration, then retry.";
  it("says who can change it, not to check the connection", () => {
    for (const cause of [
      denied("m"),
      new Error(`Model "m" is not permitted by managed policy (allowed models: a, b).`),
      `Blocked by managed settings: ${denied("m")}`,
    ]) {
      expect(safeTuiError("TUI_MODEL_SWITCH_FAILED", "Model switch", cause)).toMatch(
        /\nChoose a permitted model with \/model, or ask your administrator\.$/u,
      );
    }
    expect(safeTuiError("X", "Model switch", unreadable("m"))).toMatch(
      /\nAsk your administrator to repair the managed settings file, then retry\.$/u,
    );
  });
  it("keeps the advice for every other failure", () => {
    expect(managedRefusalAdvice("connect ECONNREFUSED")).toBeUndefined();
    expect(safeTuiError("X", "Model switch", "connect ECONNREFUSED")).toContain(CONNECTION);
    expect(safeTuiError("X", "Model switch")).toContain(CONNECTION);
  });
});

it("builds what it built before when no policy is set", async () => {
  setManagedSettingsSystemPathForTests(path.join(root, "absent.json"));
  expect(
    await resolveBackendProvider(["--backend", "corp", "--model", "corp-blocked"], env),
  ).toMatchObject({ ok: true, model: "corp-blocked" });
  expect(
    gaiaModelTiers({ model: "anthropic:claude-blocked", env }).map((tier) => tier.provider),
  ).toEqual([expect.any(AnthropicMessagesProvider)]);
});
