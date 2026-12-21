import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { durableRunStoreFromPath } from "./run-stores.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { installNetworkGuard, markTestFetch } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

installNetworkGuard();

describe("omega worker with --provider openrouter and --provider-id", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;
  let prevExit: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-openrouter-"));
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

  it("drains a run queued with --backend openrouter --model openai/gpt-4o-mini using worker --provider openrouter --model openai/gpt-4o-mini", async () => {
    const calls = stubOpenRouterFetch("openrouter backend ok");
    await writeFile(
      "agent.json",
      JSON.stringify({
        id: "openrouter-agent",
        name: "OpenRouter Agent",
        instructions: "Answer.",
        model: "openai/gpt-4o-mini",
      }),
    );
    const queued = await runCli([
      "run",
      "--spec",
      "agent.json",
      "--input",
      "hi",
      "--durable",
      "--queued",
      "--backend",
      "openrouter",
      "--model",
      "openai/gpt-4o-mini",
      "--run-store",
      "runs.json",
    ]);
    expect(queued.code, `stdout=${queued.stdout}\nstderr=${queued.stderr}`).toBe(0);

    const drained = await runCli([
      "worker",
      "--run-store",
      "runs.json",
      "--provider",
      "openrouter",
      "--model",
      "openai/gpt-4o-mini",
      "--max-runs",
      "1",
    ]);
    expect(drained.code, `stdout=${drained.stdout}\nstderr=${drained.stderr}`).toBe(0);
    expect(drained.stdout).toContain("Provider: openrouter:openai/gpt-4o-mini");
    expect(drained.stdout).toContain("succeeded");
    const stored = await (await durableRunStoreFromPath("runs.json")).list();
    expect(stored[0]!.status).toBe("succeeded");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(calls[0]!.body.model).toBe("openai/gpt-4o-mini");
    expect(calls[0]!.auth).toBe("Bearer sk-or-test-key");
  });

  it("reports --provider-id and --backend when a queued model mismatches the worker model, then succeeds with --provider-id", async () => {
    await writeFile(
      "agent.json",
      JSON.stringify({
        id: "openrouter-agent",
        name: "OpenRouter Agent",
        instructions: "Answer.",
        model: "openai/gpt-4o-mini",
      }),
    );
    const queued1 = await runCli([
      "run",
      "--spec",
      "agent.json",
      "--input",
      "hi",
      "--durable",
      "--queued",
      "--run-store",
      "runs.json",
    ]);
    expect(queued1.code).toBe(0);

    const missed = await runCli([
      "worker",
      "--run-store",
      "runs.json",
      "--provider",
      "openrouter",
      "--model",
      "anthropic/claude-3.5-sonnet",
      "--max-runs",
      "1",
    ]);
    expect(missed.code).toBe(2);
    expect(missed.stdout).toContain("--provider-id openai/gpt-4o-mini");
    expect(missed.stdout).toContain("--backend");
    expect(missed.stdout).not.toContain("createOmega");
    expect(missed.stdout).not.toContain("registry.register");

    const storedAfterMiss = await (await durableRunStoreFromPath("runs.json")).list();
    expect(storedAfterMiss[0]!.status).toBe("failed");
    expect(storedAfterMiss[0]!.error).toContain("--provider-id openai/gpt-4o-mini");
    expect(storedAfterMiss[0]!.error).toContain("--backend");
    expect(storedAfterMiss[0]!.error).not.toContain("createOmega");
    expect(storedAfterMiss[0]!.error).not.toContain("registry.register");

    const calls = stubOpenRouterFetch("openrouter ok");
    const queued2 = await runCli([
      "run",
      "--spec",
      "agent.json",
      "--input",
      "hi",
      "--durable",
      "--queued",
      "--run-store",
      "runs2.json",
    ]);
    expect(queued2.code).toBe(0);

    const served = await runCli([
      "worker",
      "--run-store",
      "runs2.json",
      "--provider",
      "openrouter",
      "--model",
      "openai/gpt-4o-mini",
      "--provider-id",
      "openai/gpt-4o-mini",
      "--max-runs",
      "1",
    ]);
    expect(served.code, `stdout=${served.stdout}\nstderr=${served.stderr}`).toBe(0);
    expect(served.stdout).toContain("Provider: openai/gpt-4o-mini");
    expect(served.stdout).toContain("succeeded");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(calls[0]!.body.model).toBe("openai/gpt-4o-mini");
    expect(calls[0]!.auth).toBe("Bearer sk-or-test-key");
  });

  it("serves an openrouter:<model> queued spec without needing --provider-id", async () => {
    const calls = stubOpenRouterFetch("prefixed openrouter ok");
    await writeFile(
      "prefixed.json",
      JSON.stringify({
        id: "openrouter-prefixed",
        name: "OpenRouter Prefixed",
        instructions: "Answer.",
        model: "openrouter:openai/gpt-4o-mini",
      }),
    );
    const queued = await runCli([
      "run",
      "--spec",
      "prefixed.json",
      "--input",
      "hi",
      "--durable",
      "--queued",
      "--run-store",
      "runs.json",
    ]);
    expect(queued.code).toBe(0);

    const served = await runCli([
      "worker",
      "--run-store",
      "runs.json",
      "--provider",
      "openrouter",
      "--model",
      "openai/gpt-4o-mini",
      "--max-runs",
      "1",
    ]);
    expect(served.code, `stdout=${served.stdout}\nstderr=${served.stderr}`).toBe(0);
    expect(served.stdout).toContain("Provider: openrouter:openai/gpt-4o-mini");
    expect(served.stdout).toContain("succeeded");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.model).toBe("openai/gpt-4o-mini");
  });
});
