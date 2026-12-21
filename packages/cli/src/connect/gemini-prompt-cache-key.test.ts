import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { markTestFetch } from "@omega/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";

describe("omega chat --backend google prompt_cache_key omission", () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeIsolatedDirs() {
    const home = mkdtempSync(nodePath.join(tmpdir(), "omega-gemini-cache-home-"));
    const workspace = mkdtempSync(nodePath.join(tmpdir(), "omega-gemini-cache-ws-"));
    dirs.push(home, workspace);
    const env = {
      HOME: home,
      USERPROFILE: home,
      OMEGA_HOME: nodePath.join(home, ".omega"),
    } as NodeJS.ProcessEnv;
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "fixture-gemini-cache",
      env,
    });
    return { workspace, env };
  }

  it("reproduces the issue #272 Google Gemini CLI call without sending prompt_cache_key", async () => {
    const { workspace, env } = makeIsolatedDirs();
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const strictGeminiFetch: typeof fetch = markTestFetch(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ url: String(url), body });
      if ("prompt_cache_key" in body) {
        return Response.json(
          {
            error: {
              code: 400,
              message:
                'Invalid JSON payload received. Unknown name "prompt_cache_key": Cannot find field.',
              status: "INVALID_ARGUMENT",
            },
          },
          { status: 400 },
        );
      }
      if (body.stream === true) {
        return new Response(
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: { content: "Gemini connection successful." },
                finish_reason: "stop",
              },
            ],
          })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return Response.json({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Gemini connection successful." },
            finish_reason: "stop",
          },
        ],
      });
    });
    vi.stubGlobal("fetch", strictGeminiFetch);

    let stdoutText = "";
    const code = await chatCommand(
      ["--backend", "google", "--model", "gemini-3.5-flash-lite", "--no-tui", "--json"],
      {
        workspace,
        env: { ...env, GEMINI_API_KEY: "AIza_test_key" },
        isTty: false,
        stdin: (async function* () {
          yield "Reply with exactly: Gemini connection successful.";
        })(),
        stdout: {
          write: (chunk: string) => {
            stdoutText += chunk;
            return true;
          },
        },
      },
    );

    expect(code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
    expect("prompt_cache_key" in seen[0]!.body).toBe(false);
    const records = stdoutText
      .trim()
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const turnRecord = records.find(
      (record) => typeof record.turn === "number" && typeof record.content === "string",
    );
    expect(turnRecord?.content).toBe("Gemini connection successful.");
  });

  it("preserves sticky prompt_cache_key for OpenRouter and OpenAI backends", async () => {
    for (const [backend, model, keyEnv, expectedUrl] of [
      [
        "openrouter",
        "openai/gpt-4o-mini",
        { OPENROUTER_API_KEY: "sk-or-test" },
        "https://openrouter.ai/api/v1/chat/completions",
      ],
      ["openai", "gpt-5.1", { OPENAI_API_KEY: "sk-test" }, "https://api.openai.com/v1/responses"],
    ] as const) {
      const { workspace, env } = makeIsolatedDirs();
      const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchImpl: typeof fetch = markTestFetch(async (url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        seen.push({ url: String(url), body });
        if (String(url).includes("/responses")) {
          if (body.stream === true) {
            return new Response(
              `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\ndata: ${JSON.stringify(
                {
                  type: "response.completed",
                  response: {
                    id: "resp_1",
                    status: "completed",
                    output: [],
                    usage: { input_tokens: 1, output_tokens: 1 },
                  },
                },
              )}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          return Response.json({
            id: "resp_1",
            output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          });
        }
        if (body.stream === true) {
          return new Response(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return Response.json({
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
        });
      });
      vi.stubGlobal("fetch", fetchImpl);

      const code = await chatCommand(
        ["--backend", backend, "--model", model, "--no-tui", "--json"],
        {
          workspace,
          env: { ...env, ...keyEnv },
          isTty: false,
          stdin: (async function* () {
            yield "Say ok.";
          })(),
          stdout: { write: () => true },
        },
      );

      expect(code).toBe(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe(expectedUrl);
      expect(typeof seen[0]!.body.prompt_cache_key).toBe("string");
      expect(String(seen[0]!.body.prompt_cache_key)).toMatch(/^omega-sess-/);
    }
  });
});
