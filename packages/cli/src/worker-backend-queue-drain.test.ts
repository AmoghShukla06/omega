import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { durableRunStoreFromPath } from "./run-stores.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { installNetworkGuard, markTestFetch } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

installNetworkGuard();

describe("omega worker drains a run queued with --backend", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;
  let prevExit: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-backend-queue-"));
    prevCwd = process.cwd();
    process.chdir(tmp);
    prevExit = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test-key");
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    process.exitCode = prevExit;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    const out = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        stdout += chunk.toString();
        return true;
      });
    const err = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        stderr += chunk.toString();
        return true;
      });
    const { main } = await import("./index.js");
    try {
      await main(args);
    } catch (error) {
      stderr += String(error);
      process.exitCode = 1;
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    const code = process.exitCode === undefined ? 0 : Number(process.exitCode);
    process.exitCode = undefined;
    return { code, stdout, stderr };
  }

  function stubOpenRouterFetch(replyText: string) {
    const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    const impl = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const auth = new Headers(init?.headers).get("authorization");
      calls.push({ url, body, auth });
      if (body.stream === true) {
        const sse = [
          `data: ${JSON.stringify({ id: "chatcmpl-openrouter-test", choices: [{ index: 0, delta: { role: "assistant", content: replyText } }] })}\n\n`,
          `data: ${JSON.stringify({ id: "chatcmpl-openrouter-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-openrouter-test",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: replyText }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch);
    vi.spyOn(globalThis, "fetch").mockImplementation(impl);
    return calls;
  }

  const queue = (spec: string, store: string, extra: string[] = []) =>
    runCli([
      "run",
      "--spec",
      spec,
      "--input",
      "hi",
      "--durable",
      "--queued",
      "--run-store",
      store,
      ...extra,
    ]);
  const drain = (store: string, extra: string[] = []) =>
    runCli([
      "worker",
      "--run-store",
      store,
      "--provider",
      "openrouter",
      "--model",
      "openai/gpt-4o-mini",
      ...extra,
      "--max-runs",
      "1",
    ]);

  it("serves a run queued with --backend openrouter --model <id> from --provider openrouter --model <id>, with no --provider-id", async () => {
    await writeFile(
      "agent.json",
      JSON.stringify({ id: "greeter", name: "Greeter", instructions: "Answer.", model: "echo" }),
    );
    const queued = await queue("agent.json", "runs.json", [
      "--backend",
      "openrouter",
      "--model",
      "openai/gpt-4o-mini",
    ]);
    expect(queued.code, `stdout=${queued.stdout}\nstderr=${queued.stderr}`).toBe(0);
    expect((await (await durableRunStoreFromPath("runs.json")).list())[0]!.agent.model).toBe(
      "openai/gpt-4o-mini",
    );

    const calls = stubOpenRouterFetch("drained ok");
    const served = await drain("runs.json");
    expect(served.code, `stdout=${served.stdout}\nstderr=${served.stderr}`).toBe(0);
    expect(served.stdout).toContain("succeeded");
    expect(served.stdout).not.toContain("No provider is registered");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(calls[0]!.body.model).toBe("openai/gpt-4o-mini");
    const stored = await (await durableRunStoreFromPath("runs.json")).list();
    expect(stored[0]!.status).toBe("succeeded");
  });

  it("names --provider-id and --backend, not the SDK calls, when the worker's model does not match the run's", async () => {
    await writeFile(
      "other.json",
      JSON.stringify({
        id: "other",
        name: "Other",
        instructions: "Answer.",
        model: "openai/gpt-4o",
      }),
    );
    expect((await queue("other.json", "runs.json")).code).toBe(0);
    const calls = stubOpenRouterFetch("never sent");
    const missed = await drain("runs.json");
    expect(missed.code).toBe(2);
    expect(missed.stdout).toContain(
      "No provider is registered for model 'openai/gpt-4o'. Pass --provider-id openai/gpt-4o on omega worker, or queue the run with --backend <vendor> --model openai/gpt-4o.",
    );
    expect(missed.stdout).toContain(
      "Hint: no provider serves model 'openai/gpt-4o'. Start omega worker with --provider <kind> --model openai/gpt-4o, or add --provider-id openai/gpt-4o to serve it with this worker's provider.",
    );
    expect(missed.stdout).not.toContain("createOmega");
    expect(missed.stdout).not.toContain("registry.register");
    expect(calls).toHaveLength(0);
    const stored = await (await durableRunStoreFromPath("runs.json")).list();
    expect(stored[0]!.status).toBe("failed");
    // The stored record keeps the core's message; SDK readers of the store still get the SDK advice.
    expect(stored[0]!.error).toContain("No provider is registered for model 'openai/gpt-4o'");

    expect((await queue("other.json", "runs-json.json")).code).toBe(0);
    const asJson = await drain("runs-json.json", ["--json"]);
    expect(asJson.code).toBe(2);
    expect(asJson.stdout).toContain("--provider-id openai/gpt-4o on omega worker");
    expect(asJson.stdout).toContain("--backend <vendor>");
    expect(asJson.stdout).not.toContain("createOmega");
    expect(asJson.stdout).not.toContain("registry.register");
  });

  it("with an explicit --provider-id serves that id only, so the --model alias never masks it", async () => {
    await writeFile(
      "agent.json",
      JSON.stringify({
        id: "greeter",
        name: "Greeter",
        instructions: "Answer.",
        model: "openai/gpt-4o-mini",
      }),
    );
    expect((await queue("agent.json", "runs.json")).code).toBe(0);
    const calls = stubOpenRouterFetch("never sent");
    const missed = await drain("runs.json", ["--provider-id", "my-router"]);
    expect(missed.code).toBe(2);
    expect(missed.stdout).toContain(
      "Hint: no provider serves model 'openai/gpt-4o-mini'. Start omega worker with --provider <kind> --model openai/gpt-4o-mini",
    );
    expect(calls).toHaveLength(0);

    expect((await queue("agent.json", "runs2.json")).code).toBe(0);
    const served = await drain("runs2.json", ["--provider-id", "openai/gpt-4o-mini"]);
    expect(served.code, `stdout=${served.stdout}\nstderr=${served.stderr}`).toBe(0);
    expect(served.stdout).toContain("succeeded");
  });

  it("serves the run under OMEGA_MODEL when the worker takes its model from the environment", async () => {
    await writeFile(
      "agent.json",
      JSON.stringify({ id: "greeter", name: "Greeter", instructions: "Answer.", model: "echo" }),
    );
    expect(
      (
        await queue("agent.json", "runs.json", [
          "--backend",
          "openrouter",
          "--model",
          "openai/gpt-4o-mini",
        ])
      ).code,
    ).toBe(0);
    vi.stubEnv("OMEGA_MODEL", "openai/gpt-4o-mini");
    const calls = stubOpenRouterFetch("env ok");
    const served = await runCli([
      "worker",
      "--run-store",
      "runs.json",
      "--provider",
      "openrouter",
      "--max-runs",
      "1",
    ]);
    expect(served.code, `stdout=${served.stdout}\nstderr=${served.stderr}`).toBe(0);
    expect(served.stdout).toContain("succeeded");
    expect(calls[0]!.body.model).toBe("openai/gpt-4o-mini");
  });

  it("an echo worker gets no alias: a run for a real model still fails instead of being answered by echo", async () => {
    await writeFile(
      "agent.json",
      JSON.stringify({
        id: "greeter",
        name: "Greeter",
        instructions: "Answer.",
        model: "openai/gpt-4o-mini",
      }),
    );
    expect((await queue("agent.json", "runs.json")).code).toBe(0);
    const missed = await runCli([
      "worker",
      "--run-store",
      "runs.json",
      "--model",
      "openai/gpt-4o-mini",
      "--max-runs",
      "1",
    ]);
    expect(missed.code).toBe(2);
    expect(missed.stdout).toContain("No provider is registered for model 'openai/gpt-4o-mini'.");
  });
});
