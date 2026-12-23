/**
 * A chat on an Anthropic model through OpenRouter: the request carries the default cache markers, and the tokens it
 * writes to the cache are charged at the write rate, on one account and after a move to the next one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaProviderStore } from "../providers/provider-store.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function* typed(...lines: readonly string[]): AsyncGenerator<string> {
  yield* lines;
}

const usage = {
  prompt_tokens: 1_000,
  completion_tokens: 10,
  total_tokens: 1_010,
  prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 800 },
};
// Per million: 200 tokens at $3, 800 written at $3.75, 10 answered at $15.
const CALL_USD = (200 * 3 + 800 * 3.75 + 10 * 15) / 1_000_000;

async function chat(keys: readonly string[], args: readonly string[]) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-openrouter-cache-"));
  dirs.push(home);
  const env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" };
  const store = new OmegaProviderStore({ dir: home, env });
  for (const key of keys) {
    await store.addAccount({
      providerId: "openrouter",
      label: key,
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(key, "test") },
    });
  }
  const bodies: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "POST" || !String(input).endsWith("/chat/completions"))
      return json(404, {});
    if (new Headers(init.headers).get("authorization") === "Bearer key-spent")
      return json(402, { error: { code: 402, message: "Insufficient credits" } });
    bodies.push(String(init.body));
    const base = { id: "gen-1", created: 1, model: "anthropic/claude-sonnet-4.5" };
    if ((JSON.parse(String(init.body)) as { stream?: boolean }).stream !== true)
      return json(200, {
        ...base,
        choices: [
          { index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" },
        ],
        usage,
      });
    const chunk = { ...base, object: "chat.completion.chunk" };
    const events = [
      { ...chunk, choices: [{ index: 0, delta: { content: "pong" } }] },
      { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { ...chunk, choices: [], usage },
    ];
    return new Response(
      `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  let out = "";
  const sink = { isTTY: false, write: (chunk: string) => ((out += chunk), true) };
  const code = await chatCommand(
    // prettier-ignore
    [
      "--backend",
      "openrouter",
      "--model",
      "anthropic/claude-sonnet-4.5",
      "--no-learning",
      "--workspace",
      home,
      ...args,
    ],
    { stdin: typed("ping\n", "/cost --json\n"), stdout: sink, stderr: sink, env } as never,
  );
  return { code, out, bodies };
}

describe("a chat on an Anthropic model through OpenRouter", () => {
  it.each([
    { name: "one account", keys: ["key-funded"], args: [] },
    { name: "one account and a spend cap", keys: ["key-funded"], args: ["--max-budget-usd", "1"] },
    { name: "the second account", keys: ["key-spent", "key-funded"], args: [] },
    {
      name: "the second account and a spend cap",
      keys: ["key-spent", "key-funded"],
      args: ["--max-budget-usd", "1"],
    },
  ])(
    "marks the request and charges the cache write at its rate: $name",
    async ({ keys, args }) => {
      const run = await chat(keys, args);
      expect(run.out).toContain("pong");
      expect(run.code).toBe(0);
      expect(run.bodies.length).toBeGreaterThan(0);
      for (const body of run.bodies) expect(body).toContain('"cache_control":{"type":"ephemeral"}');
      const costLine = run.out.split("\n").find((line) => line.startsWith('{"cost":'));
      const { cost } = JSON.parse(costLine!) as {
        cost: { requests: { costUsd: number; cacheWriteInputTokens: number }[] };
      };
      expect(cost.requests).toHaveLength(run.bodies.length);
      for (const request of cost.requests) {
        expect(request.cacheWriteInputTokens).toBe(800);
        expect(request.costUsd).toBeCloseTo(CALL_USD, 9);
      }
    },
    30_000,
  );
});
