/**
 * A rate limit (429) on an OpenAI-compatible endpoint (`OPENAI_BASE_URL`: a proxy, LiteLLM, vLLM, a company gateway) is
 * sent again by every `--backend` command and by `omega society run`, the way the chat sends it again, instead of failing
 * the agent or the society member on the first 429. Each case runs the real resolver against a local stand-in that
 * answers 429 and then 200, and counts the requests it got.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRetryingModelProvider,
  isRetryingModelProvider,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { resolveBackendProvider, wrapCliModelRetry } from "./backend-provider.js";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { resolveSocietyModel } from "./society-run-command.js";

/** An OpenAI key variable for the stand-in only, built so no secret-shaped literal is in the file. */
const FAKE_OPENAI_KEY = ["sk", "rate", "limit", "test"].join("-");

/** The one-key gateway variable, for the stand-in only. */
const FAKE_ONE_KEY = ["sk", "agentcc", "rate", "limit", "fixture", "12345678"].join("-");

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-backend-429-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

/** A stand-in that answers the first `limited` model requests 429 with `Retry-After: retryAfter`, then a chat completion. */
async function rateLimitedStandIn(
  limited: number,
  retryAfter: string,
): Promise<{ readonly baseUrl: string; readonly hits: () => number; readonly at: number[] }> {
  let hits = 0;
  const at: number[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits += 1;
      at.push(Date.now());
      if (hits <= limited) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": retryAfter });
        res.end(
          JSON.stringify({
            error: { message: "Rate limit reached, retry later", type: "rate_limit_error" },
          }),
        );
        return;
      }
      if (req.url?.endsWith("/responses") === true) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-standin",
          object: "chat.completion",
          model: "standin",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok after 429" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, hits: () => hits, at };
}

/** A stand-in that ends every model request the same way, and counts them. It lists the models the one-key route asks for. */
async function failingStandIn(
  answer: (res: ServerResponse) => void,
): Promise<{ readonly baseUrl: string; readonly hits: () => number }> {
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET") {
        const ids = ["openai/gpt-4o-mini", "anthropic/claude-sonnet-4-6"];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ object: "list", data: ids.map((id) => ({ id, object: "model" })) }),
        );
        return;
      }
      hits += 1;
      answer(res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, hits: () => hits };
}

/** An HTTP error answer. `dispatched` is the gateway's word on whether the vendor got the request. */
function refuse(status: number, dispatched?: string): (res: ServerResponse) => void {
  return (res) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "retry-after": "0",
      ...(dispatched !== undefined ? { "x-agentcc-dispatched": dispatched } : {}),
    });
    res.end(JSON.stringify({ error: { message: "Try again later", code: "rate_limit_exceeded" } }));
  };
}

/** A stream answered with its headers, then cut before any output. */
function cutStream(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.flushHeaders();
  setTimeout(() => res.destroy(), 20);
}

/** A fresh home and workspace with no saved config, pointed at the stand-in. */
async function standInEnv(
  baseUrl: string,
): Promise<{ readonly env: NodeJS.ProcessEnv; readonly workspace: string }> {
  const base = await mkdtemp(path.join(root, "home-"));
  const omegaHome = path.join(base, ".omega");
  const workspace = path.join(base, "work");
  await mkdir(omegaHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  return {
    env: {
      HOME: base,
      OMEGA_HOME: omegaHome,
      OMEGA_BRAIN_DIR: path.join(base, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1",
      OPENAI_API_KEY: FAKE_OPENAI_KEY,
      OPENAI_BASE_URL: baseUrl,
    },
    workspace,
  };
}

/** The project's saved chat config, as omega setup writes it. */
async function saveChatConfig(workspace: string, config: Record<string, unknown>): Promise<void> {
  await mkdir(path.join(workspace, ".omega"), { recursive: true });
  await writeFile(
    path.join(workspace, ".omega", "chat.config.json"),
    JSON.stringify(config),
    "utf8",
  );
}

const request = {
  agent: {
    id: "a",
    name: "a",
    instructions: "Answer briefly.",
    model: "standin",
    tools: [],
    modalities: ["text"],
  },
  messages: [{ role: "user", content: "Say hi" }],
  tools: [],
  modalities: ["text"],
} as unknown as ModelRequest;

function ask(provider: ModelProvider): Promise<{ readonly content?: unknown }> {
  return provider.generate(request);
}

/** The error a streamed call ends with, or undefined when it completes. */
async function streamError(provider: ModelProvider): Promise<unknown> {
  try {
    for await (const _event of provider.stream!(request)) {
      // Only the outcome counts.
    }
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("a 429 on an OpenAI-compatible --backend is sent again", { timeout: 60_000 }, () => {
  it("omega run --backend openai (resolveBackendProvider): 429, 429, then 200 succeeds on the third request", async () => {
    const standIn = await rateLimitedStandIn(2, "0");
    const { env } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(
      ["--backend", "openai", "--model", "standin"],
      env,
    );
    if (!resolved.ok) throw new Error(resolved.message);
    expect(isRetryingModelProvider(resolved.provider)).toBe(true);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("ok after 429");
    expect(standIn.hits()).toBe(3);
  });

  it("waits at least what Retry-After asks before sending again", async () => {
    const standIn = await rateLimitedStandIn(1, "1");
    const { env } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(
      ["--backend", "openai", "--model", "standin"],
      env,
    );
    if (!resolved.ok) throw new Error(resolved.message);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("ok after 429");
    expect(standIn.hits()).toBe(2);
    expect(standIn.at[1]! - standIn.at[0]!).toBeGreaterThanOrEqual(950);
  });

  it("omega society run --model openai:standin: a member's 429 then 200 succeeds", async () => {
    const standIn = await rateLimitedStandIn(1, "0");
    const { env, workspace } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveSocietyModel("openai:standin", env, workspace);
    if (!resolved.ok) throw new Error(resolved.message);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("ok after 429");
    expect(standIn.hits()).toBe(2);
  });

  it("omega society run with the saved backend and model (no --model): a 429 then 200 succeeds", async () => {
    const standIn = await rateLimitedStandIn(1, "0");
    const { env, workspace } = await standInEnv(standIn.baseUrl);
    await saveChatConfig(workspace, { backend: "openai", model: "standin" });
    const resolved = await resolveSocietyModel(undefined, env, workspace);
    if (!resolved.ok) throw new Error(resolved.message);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("ok after 429");
    expect(standIn.hits()).toBe(2);
  });

  it("OMEGA_MODEL_RETRY=off keeps the first 429 final: one request", async () => {
    const standIn = await rateLimitedStandIn(1, "0");
    const { env } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(["--backend", "openai", "--model", "standin"], {
      ...env,
      OMEGA_MODEL_RETRY: "off",
    });
    if (!resolved.ok) throw new Error(resolved.message);
    await expect(ask(resolved.provider)).rejects.toThrow(/429/);
    expect(standIn.hits()).toBe(1);
  });

  it("--max-retries 0, or a saved maxRetries of 0, keeps the first 429 final: one request each", async () => {
    const flag = await rateLimitedStandIn(1, "0");
    const flagEnv = (await standInEnv(flag.baseUrl)).env;
    const resolved = await resolveBackendProvider(
      ["--backend", "openai", "--model", "standin", "--max-retries", "0"],
      flagEnv,
    );
    if (!resolved.ok) throw new Error(resolved.message);
    await expect(ask(resolved.provider)).rejects.toThrow(/429/);
    expect(flag.hits()).toBe(1);

    const saved = await rateLimitedStandIn(1, "0");
    const { env, workspace } = await standInEnv(saved.baseUrl);
    await saveChatConfig(workspace, { backend: "openai", model: "standin", maxRetries: 0 });
    const society = await resolveSocietyModel(undefined, env, workspace);
    if (!society.ok) throw new Error(society.message);
    await expect(ask(society.provider)).rejects.toThrow(/429/);
    expect(saved.hits()).toBe(1);
  });

  it("--max-retries 2, or a saved maxRetries of 2, replaces the default count: three requests each, then the 429", async () => {
    const flag = await rateLimitedStandIn(4, "0");
    const resolved = await resolveBackendProvider(
      ["--backend", "openai", "--model", "standin", "--max-retries", "2"],
      (await standInEnv(flag.baseUrl)).env,
    );
    if (!resolved.ok) throw new Error(resolved.message);
    await expect(ask(resolved.provider)).rejects.toThrow(/429/);
    expect(flag.hits()).toBe(3);

    const saved = await rateLimitedStandIn(4, "0");
    const { env, workspace } = await standInEnv(saved.baseUrl);
    await saveChatConfig(workspace, { backend: "openai", model: "standin", maxRetries: 2 });
    const society = await resolveSocietyModel(undefined, env, workspace);
    if (!society.ok) throw new Error(society.message);
    await expect(ask(society.provider)).rejects.toThrow(/429/);
    expect(saved.hits()).toBe(3);
  });

  it("omega society run --model openai:standin applies a saved maxRetries of 0 too: one request", async () => {
    const standIn = await rateLimitedStandIn(1, "0");
    const { env, workspace } = await standInEnv(standIn.baseUrl);
    await saveChatConfig(workspace, { maxRetries: 0 });
    const resolved = await resolveSocietyModel("openai:standin", env, workspace);
    if (!resolved.ok) throw new Error(resolved.message);
    await expect(ask(resolved.provider)).rejects.toThrow(/429/);
    expect(standIn.hits()).toBe(1);
  });

  it("--max-retries 0 reaches the retry of a vendor only core routes, and of the gateway", async () => {
    const { env } = await standInEnv("http://127.0.0.1:9/v1");
    const routes = [
      {
        args: ["--backend", "cohere", "--model", "command-a"],
        env: { ...env, COHERE_API_KEY: FAKE_OPENAI_KEY },
      },
      {
        args: ["--backend", "gateway", "--model", "standin"],
        env: {
          ...env,
          OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
          OMEGA_MODEL_API_KEY: FAKE_OPENAI_KEY,
        },
      },
    ];
    for (const route of routes) {
      for (const [retries, retrying] of [
        [[], true],
        [["--max-retries", "2"], true],
        [["--max-retries", "0"], false],
      ] as const) {
        const resolved = await resolveBackendProvider([...route.args, ...retries], route.env);
        if (!resolved.ok) throw new Error(resolved.message);
        expect(
          isRetryingModelProvider(resolved.provider),
          [...route.args, ...retries].join(" "),
        ).toBe(retrying);
      }
    }
  });

  it("refuses a --max-retries that is no count, instead of running with the default", async () => {
    const standIn = await rateLimitedStandIn(0, "0");
    const { env } = await standInEnv(standIn.baseUrl);
    for (const bad of [["off"], ["-1"], []]) {
      expect(
        await resolveBackendProvider(
          ["--backend", "openai", "--model", "standin", "--max-retries", ...bad],
          env,
        ),
      ).toMatchObject({ ok: false, exitCode: 2 });
    }
    expect(standIn.hits()).toBe(0);
  });

  it("omega run takes --max-retries with --backend, and refuses it alone", async () => {
    const standIn = await rateLimitedStandIn(1, "0");
    const { env, workspace } = await standInEnv(standIn.baseUrl);
    const spec = path.join(workspace, "omega.agent.json");
    await writeFile(
      spec,
      JSON.stringify({ id: "a", name: "A", instructions: "Answer briefly.", model: "echo" }),
      "utf8",
    );
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    let stderr = "";
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const err = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    process.chdir(workspace);
    try {
      const { main } = await import("./index.js");
      const run = (args: string[]) =>
        main(["run", "--spec", spec, "--input", "hi", ...args]).catch((error: unknown) => {
          stderr += String(error);
          process.exitCode = 1;
        });
      process.exitCode = undefined;
      await run(["--max-retries", "0"]);
      expect(process.exitCode).toBe(2);
      expect(stderr).toContain("--max-retries needs --backend");
      expect(standIn.hits()).toBe(0);
      process.exitCode = undefined;
      stderr = "";
      await run(["--backend", "openai", "--model", "standin", "--max-retries", "0"]);
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain("429");
      expect(standIn.hits()).toBe(1);
    } finally {
      process.chdir(cwd);
      process.exitCode = exitCode;
      out.mockRestore();
      err.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("keeps --max-output-tokens over the retry layer: the resent request is still capped", async () => {
    const bodies: Array<{ max_tokens?: number; max_completion_tokens?: number }> = [];
    let hits = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        hits += 1;
        bodies.push(JSON.parse(body) as { max_tokens?: number; max_completion_tokens?: number });
        if (hits === 1) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
          res.end(JSON.stringify({ error: { message: "Rate limit reached, retry later" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c",
            object: "chat.completion",
            model: "standin",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "capped ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const { env } = await standInEnv(`http://127.0.0.1:${port}/v1`);
    const resolved = await resolveBackendProvider(
      ["--backend", "openai", "--model", "standin", "--max-output-tokens", "64"],
      env,
    );
    if (!resolved.ok) throw new Error(resolved.message);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("capped ok");
    expect(hits).toBe(2);
    expect(bodies.map((body) => body.max_completion_tokens ?? body.max_tokens)).toEqual([64, 64]);
  });

  it("never stacks a second retry layer, and leaves the echo model as it is", async () => {
    const standIn = await rateLimitedStandIn(0, "0");
    const { env } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(
      ["--backend", "openai", "--model", "standin"],
      env,
    );
    if (!resolved.ok) throw new Error(resolved.message);
    expect(wrapCliModelRetry(resolved.provider, env)).toBe(resolved.provider);
    const core = await resolveBackendProvider(["--backend", "cohere", "--model", "command-a"], {
      ...env,
      COHERE_API_KEY: FAKE_OPENAI_KEY,
    });
    if (!core.ok) throw new Error(core.message);
    expect(isRetryingModelProvider(core.provider)).toBe(true);
    expect(wrapCliModelRetry(core.provider, env)).toBe(core.provider);
    // The output cap hides the retry mark, so it goes over the layer: --max-retries N sends 1 + N requests, capped or not.
    for (const [retries, cap] of [
      ["0", []],
      ["1", []],
      ["1", ["--max-output-tokens", "64"]],
    ] as const) {
      const limited = await rateLimitedStandIn(100, "0");
      const gateway = await resolveBackendProvider(
        ["--backend", "gateway", "--model", "standin", "--max-retries", retries, ...cap],
        { ...env, OMEGA_MODEL_BASE_URL: limited.baseUrl, OMEGA_MODEL_API_KEY: FAKE_OPENAI_KEY },
      );
      if (!gateway.ok) throw new Error(gateway.message);
      await expect(ask(gateway.provider)).rejects.toThrow(/429/);
      expect(limited.hits()).toBe(1 + Number(retries));
    }
    const echo: ModelProvider = {
      id: "echo",
      supports: ["text"],
      generate: async () => ({ content: "echo" }),
    };
    expect(wrapCliModelRetry(echo, env)).toBe(echo);
  });
});

describe("a vendor the one-key gateway serves (only AGENTCC_API_KEY set)", {
  timeout: 60_000,
}, () => {
  /** No backoff wait: the counts are what matters here. */
  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function oneKeyEnv(
    baseUrl: string,
  ): Promise<{ readonly env: NodeJS.ProcessEnv; readonly workspace: string }> {
    const { env, workspace } = await standInEnv(baseUrl);
    const { OPENAI_API_KEY: _key, OPENAI_BASE_URL: _url, ...rest } = env;
    return {
      env: { ...rest, AGENTCC_API_KEY: FAKE_ONE_KEY, AGENTCC_BASE_URL: baseUrl },
      workspace,
    };
  }

  it.each([
    { retries: [], hits: 4 },
    { retries: ["--max-retries", "0"], hits: 1 },
    { retries: ["--max-retries", "1"], hits: 2 },
    { retries: ["--max-retries", "2"], hits: 3 },
    { retries: ["--max-retries", "5"], hits: 6 },
  ])("omega run --backend openai $retries sends $hits requests", async ({ retries, hits }) => {
    const standIn = await failingStandIn(refuse(429, "false"));
    const { env } = await oneKeyEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(
      ["--backend", "openai", "--model", "gpt-4o-mini", ...retries],
      env,
    );
    if (!resolved.ok) throw new Error(resolved.message);
    await expect(ask(resolved.provider)).rejects.toThrow(/429|rate/i);
    expect(standIn.hits()).toBe(hits);
  });

  it("every way to name the model follows the count, in omega chat too", async () => {
    for (const route of [
      ["--backend", "anthropic", "--model", "claude-sonnet-4-6"],
      ["--model", "openai/gpt-4o-mini"],
      ["--model", "futureagi:openai/gpt-4o-mini"],
    ]) {
      for (const [retries, hits] of [
        [[], 4],
        [["--max-retries", "0"], 1],
        [["--max-retries", "1"], 2],
      ] as const) {
        const standIn = await failingStandIn(refuse(429, "false"));
        const { env } = await oneKeyEnv(standIn.baseUrl);
        const args = [...route, ...retries];
        const resolved = await resolveChatBackend({ env }, args);
        if (!resolved.ok) throw new Error(resolved.message);
        await expect(ask(resolved.provider), args.join(" ")).rejects.toThrow(/429|rate/i);
        expect(standIn.hits(), args.join(" ")).toBe(hits);
      }
    }
  });

  it("omega society run applies the saved maxRetries, with and without --model", async () => {
    for (const spec of ["openai:gpt-4o-mini", undefined]) {
      for (const maxRetries of [0, 1]) {
        const standIn = await failingStandIn(refuse(429, "false"));
        const { env, workspace } = await oneKeyEnv(standIn.baseUrl);
        await saveChatConfig(workspace, { backend: "openai", model: "gpt-4o-mini", maxRetries });
        const resolved = await resolveSocietyModel(spec, env, workspace);
        if (!resolved.ok) throw new Error(resolved.message);
        await expect(ask(resolved.provider)).rejects.toThrow(/429|rate/i);
        expect(standIn.hits()).toBe(1 + maxRetries);
      }
    }
  });

  it("OMEGA_MODEL_RETRY=off wins over --max-retries", async () => {
    const standIn = await failingStandIn(refuse(429, "false"));
    const { env } = await oneKeyEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(
      ["--backend", "openai", "--model", "gpt-4o-mini", "--max-retries", "2"],
      { ...env, OMEGA_MODEL_RETRY: "off" },
    );
    if (!resolved.ok) throw new Error(resolved.message);
    await expect(ask(resolved.provider)).rejects.toThrow(/429|rate/i);
    expect(standIn.hits()).toBe(1);
  });

  it("a refusal the gateway does not mark as never dispatched stays final, whatever the count", async () => {
    for (const dispatched of ["true", undefined]) {
      const standIn = await failingStandIn(refuse(429, dispatched));
      const { env } = await oneKeyEnv(standIn.baseUrl);
      const resolved = await resolveBackendProvider(
        ["--backend", "openai", "--model", "gpt-4o-mini", "--max-retries", "5"],
        env,
      );
      if (!resolved.ok) throw new Error(resolved.message);
      await expect(ask(resolved.provider)).rejects.toThrow(/429|rate/i);
      expect(standIn.hits()).toBe(1);
    }
  });
});

describe("--backend gateway sends again only what was refused", { timeout: 60_000 }, () => {
  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The provider as `omega run` uses it, and under the retry layer the chat adds. */
  async function gatewayProviders(
    baseUrl: string,
    retries: readonly string[],
  ): Promise<Record<"run" | "chat", ModelProvider>> {
    const { env } = await standInEnv(baseUrl);
    const gatewayEnv = {
      ...env,
      OMEGA_MODEL_BASE_URL: baseUrl,
      OMEGA_MODEL_API_KEY: FAKE_OPENAI_KEY,
    };
    const args = ["--backend", "gateway", "--model", "standin", ...retries];
    const run = await resolveBackendProvider(args, gatewayEnv);
    const chat = await resolveChatBackend({ env: gatewayEnv }, args);
    if (!run.ok) throw new Error(run.message);
    if (!chat.ok) throw new Error(chat.message);
    return {
      run: run.provider,
      chat: createRetryingModelProvider(chat.provider, {
        resendStreamCutBeforeOutput: true,
        resendGatewayErrorStatus: true,
        connectionBackoff: {},
      }),
    };
  }

  // A 500 or a cut stream can follow billed work, so neither is sent again.
  it.each([
    { name: "429", answer: refuse(429), byDefault: 7, atTwo: 3 },
    { name: "503", answer: refuse(503), byDefault: 7, atTwo: 3 },
    { name: "500", answer: refuse(500), byDefault: 1, atTwo: 1 },
    { name: "a stream cut before output", answer: cutStream, byDefault: 1, atTwo: 1 },
  ])(
    "$name: $byDefault by default, $atTwo at --max-retries 2",
    async ({ answer, byDefault, atTwo }) => {
      for (const [retries, hits] of [
        [[], byDefault],
        [["--max-retries", "2"], atTwo],
      ] as const) {
        for (const command of ["run", "chat"] as const) {
          const standIn = await failingStandIn(answer);
          const provider = (await gatewayProviders(standIn.baseUrl, retries))[command];
          expect(await streamError(provider)).toBeDefined();
          expect(standIn.hits(), [command, ...retries].join(" ")).toBe(hits);
        }
      }
    },
  );
});
