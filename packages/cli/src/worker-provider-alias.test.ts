// `omega worker --provider <kind> --model <id>` serves queued runs whose spec names that model, the way `--provider-id <id>`
// does, and a run that still finds no provider prints a hint naming the flags that give it one. The in-process cases drive
// the real command against a local OpenAI-compatible stub, with a deadline, so a hang is a red test.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider } from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKER_EXIT_OK, WORKER_EXIT_RUN_FAILED } from "./worker-exit-code.js";
import { withRemoteWorkerRunAdvice, withWorkerRunAdvice, workerMissingProviderHints, workerProviders, workerRunErrorText } from "./worker-provider-alias.js";

describe("workerProviders", () => {
  const echo = new EchoModelProvider();
  const ids = (args: string[]) => workerProviders(args, echo).map((provider) => provider.id);

  it("adds the --model value as a second id for a provider kind that uses --model", () => {
    expect(ids(["--provider", "chat-completions", "--model", "local-model"])).toEqual([
      echo.id,
      "local-model",
    ]);
  });

  it("adds nothing under --provider-id, for echo, without --model, or when --model is already the id", () => {
    expect(
      ids(["--provider", "chat-completions", "--provider-id", "gw", "--model", "local-model"]),
    ).toEqual([echo.id]);
    expect(ids(["--model", "local-model"])).toEqual([echo.id]);
    expect(ids(["--provider", "echo", "--model", "local-model"])).toEqual([echo.id]);
    expect(ids(["--provider", "chat-completions"])).toEqual([echo.id]);
    expect(ids(["--provider", "chat-completions", "--model", echo.id])).toEqual([echo.id]);
    expect(ids(["--provider", "chat-completions", "--model", "--json"])).toEqual([echo.id]);
  });

  it("falls back to OMEGA_MODEL when --model is absent and includes adapter requestModel without falling back on malformed --model", () => {
    const adapter = { ...echo, id: "openai:gpt-4o", requestModel: "gpt-4o", generate: echo.generate.bind(echo) };
    expect(
      workerProviders(["--provider", "openrouter"], echo, { OMEGA_MODEL: "openai/gpt-4o-mini" }).map(
        (provider) => provider.id,
      ),
    ).toEqual([echo.id, "openai/gpt-4o-mini"]);
    expect(
      workerProviders(["--provider", "openai", "--model", "gpt4o"], adapter, {}).map(
        (provider) => provider.id,
      ),
    ).toEqual(["openai:gpt-4o", "gpt4o", "gpt-4o"]);
    expect(
      workerProviders(["--provider", "chat-completions", "--model", "--json"], echo, {
        OMEGA_MODEL: "local-model",
      }).map((provider) => provider.id),
    ).toEqual([echo.id]);
  });
});

describe("workerRunErrorText and worker advice wrappers", () => {
  const sdkError = (model: string) =>
    `Agent contract blocked:\n$.model: No provider is registered for model '${model}'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.`;

  it("rewrites SDK missing-provider advice to CLI flags and leaves already-CLI or other errors unchanged", () => {
    const rewritten = workerRunErrorText(sdkError("openai/gpt-4o"));
    expect(rewritten).toBe(
      "Agent contract blocked:\n$.model: No provider is registered for model 'openai/gpt-4o'. Start omega worker with --provider <kind> --model openai/gpt-4o (or add --provider-id openai/gpt-4o when its --model already is that model), or queue the run with --backend <vendor> --model <a model this worker serves>.",
    );
    expect(rewritten).not.toMatch(/createOmega|registry\.register/u);
    const coreCliError =
      "Agent contract blocked:\n$.model: No provider is registered for model 'openai/gpt-4o'. Pass --provider-id openai/gpt-4o on omega worker, or queue the run with --backend <vendor> --model openai/gpt-4o.";
    expect(workerRunErrorText(coreCliError)).toBe(coreCliError);
    expect(workerRunErrorText("Model request failed: 500")).toBe("Model request failed: 500");
  });

  it("rewrites run errors inside both local and remote worker result objects", () => {
    const local = withWorkerRunAdvice({
      workerId: "w-1",
      dispatched: 1,
      stoppedReason: "max-runs",
      runs: [{ id: "r-1", status: "failed", error: sdkError("openai/gpt-4o") }],
    } as never);
    expect(local.runs[0]?.error).toContain("Start omega worker with --provider <kind> --model openai/gpt-4o");
    expect(local.runs[0]?.error).not.toContain("createOmega");

    const remote = withRemoteWorkerRunAdvice({
      serverUrl: "http://127.0.0.1:8787",
      providerId: "omega-gateway",
      workerId: "w-remote",
      dispatched: 1,
      stoppedReason: "max-runs",
      runs: [{ id: "r-2", status: "failed", error: sdkError("openai/gpt-4o") }],
    });
    expect(remote.runs[0]?.error).toContain("Start omega worker with --provider <kind> --model openai/gpt-4o");
    expect(remote.runs[0]?.error).not.toContain("registry.register");
  });
});

describe("workerMissingProviderHints", () => {
  it("names each model a run failed on for want of a provider, once", () => {
    const error =
      "Agent contract blocked: $.model: No provider is registered for model 'gpt-x'. Register a provider matching the agent's model id.";
    expect(
      workerMissingProviderHints([{ error }, { error }, { error: "boom" }, {}], "omega-gateway"),
    ).toEqual([
      "Hint: no provider serves model 'gpt-x'. Start omega worker with --provider <kind> --model gpt-x, or add --provider-id gpt-x to serve it with this worker's provider.",
    ]);
  });

  it("offers no --provider-id to an echo worker, which never reads it", () => {
    expect(
      workerMissingProviderHints(
        [{ error: "No provider is registered for model 'gpt-x'." }],
        "echo",
      ),
    ).toEqual([
      "Hint: no provider serves model 'gpt-x'. Start omega worker with --provider <kind> --model gpt-x.",
    ]);
  });

  it("names --provider-id, not --model, for a vendor:model id", () => {
    const error = "No provider is registered for model 'anthropic:claude-x'.";
    expect(workerMissingProviderHints([{ error }], "echo")).toEqual([
      "Hint: no provider serves model 'anthropic:claude-x'. Start omega worker with --provider <kind> --provider-id anthropic:claude-x.",
    ]);
    expect(workerMissingProviderHints([{ error }], "omega-gateway")).toEqual([
      "Hint: no provider serves model 'anthropic:claude-x'. Start omega worker with --provider <kind> --provider-id anthropic:claude-x, or add --provider-id anthropic:claude-x to serve it with this worker's provider.",
    ]);
  });

  it("quotes a model id a shell would split, and prints nothing for other failures", () => {
    expect(
      workerMissingProviderHints(
        [{ error: "No provider is registered for model 'my model'." }],
        "omega-gateway",
      )[0],
    ).toContain('--provider-id "my model"');
    expect(
      workerMissingProviderHints([{ error: "Unknown model provider: x" }], "omega-gateway"),
    ).toEqual([]);
  });
});

describe("omega worker --provider chat-completions --model <id>", { timeout: 30_000 }, () => {
  let tmp: string;
  let model: {
    readonly baseUrl: string;
    readonly calls: () => number;
    readonly close: () => Promise<void>;
  };
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-alias-"));
    model = await scriptedModel();
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.exitCode = previousExitCode;
    await model.close();
    await rm(tmp, { recursive: true, force: true });
  });

  async function queue(specModel: string): Promise<string> {
    const store = path.join(tmp, "runs.json");
    const spec = path.join(tmp, "omega.agent.json");
    await writeFile(
      spec,
      `${JSON.stringify({ id: "greeter", name: "Greeter", instructions: "Answer.", model: specModel })}\n`,
      "utf8",
    );
    await runCli([
      "run",
      "--spec",
      spec,
      "--input",
      "hi",
      "--durable",
      "--queued",
      "--run-store",
      store,
      "--json",
    ]);
    process.exitCode = undefined;
    return store;
  }

  it("serves a queued run whose spec names the --model value, without --provider-id", async () => {
    const store = await queue("local-model");
    const { code, json } = await runCli([
      "worker",
      "--run-store",
      store,
      "--provider",
      "chat-completions",
      "--base-url",
      model.baseUrl,
      "--model",
      "local-model",
      "--api-key-env",
      "OMEGA_WORKER_ALIAS_TEST_KEY",
      "--poll-ms",
      "50",
      "--json",
    ]);
    expect(json?.worker?.runs, JSON.stringify(json)).toEqual([
      expect.objectContaining({ status: "succeeded" }),
    ]);
    expect(code ?? 0).toBe(WORKER_EXIT_OK);
    expect(model.calls()).toBeGreaterThan(0);
  });

  it("prints a hint when a run's spec names a model the worker does not serve", async () => {
    const store = await queue("other-model");
    const { code, stdout } = await runCli([
      "worker",
      "--run-store",
      store,
      "--provider",
      "chat-completions",
      "--base-url",
      model.baseUrl,
      "--model",
      "local-model",
      "--api-key-env",
      "OMEGA_WORKER_ALIAS_TEST_KEY",
      "--poll-ms",
      "50",
    ]);
    expect(code, stdout).toBe(WORKER_EXIT_RUN_FAILED);
    expect(stdout).toContain(
      "Hint: no provider serves model 'other-model'. Start omega worker with --provider <kind> --model other-model, or add --provider-id other-model to serve it with this worker's provider.",
    );
    expect(model.calls()).toBe(0);
  });

  it("a bare (echo) worker's hint names --provider and --model only", async () => {
    const store = await queue("other-model");
    const { code, stdout } = await runCli(["worker", "--run-store", store, "--poll-ms", "50"]);
    expect(code, stdout).toBe(WORKER_EXIT_RUN_FAILED);
    expect(stdout).toContain(
      "Hint: no provider serves model 'other-model'. Start omega worker with --provider <kind> --model other-model.\n",
    );
    expect(stdout).not.toContain("--provider-id other-model");
  });
});

async function runCli(
  argv: string[],
  deadlineMs = 15_000,
): Promise<{ code: number | undefined; stdout: string; json: any }> {
  let stdout = "";
  const write = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    });
  let timer: NodeJS.Timeout | undefined;
  try {
    const { main } = await import("./index.js");
    await Promise.race([
      main(argv),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`omega ${argv[0]} did not exit within ${deadlineMs}ms`)),
          deadlineMs,
        );
      }),
    ]);
    const code = process.exitCode === undefined ? undefined : Number(process.exitCode);
    let json: any;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
    return { code, stdout, json };
  } finally {
    clearTimeout(timer);
    write.mockRestore();
  }
}

/** An OpenAI-compatible endpoint that answers every request with "hello". */
async function scriptedModel(): Promise<{
  readonly baseUrl: string;
  readonly calls: () => number;
  readonly close: () => Promise<void>;
}> {
  let calls = 0;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST" || request.url?.endsWith("/chat/completions") !== true) {
        response.writeHead(404).end();
        return;
      }
      calls += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
      const usage = { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 };
      if (body.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          [
            `data: ${JSON.stringify({ id: "stub", model: "stub", choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: "stop" }] })}`,
            `data: ${JSON.stringify({ id: "stub", model: "stub", choices: [], usage })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"),
        );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "stub",
          model: "stub",
          choices: [
            { index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" },
          ],
          usage,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls: () => calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
