/**
 * A chat whose vendor has two stored accounts, the first out of credit: the message is answered by the second, and the
 * call is counted and capped at the model's own price. Real provider classes; only the vendor's answer is scripted.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { CHAT_HARD_BUDGET_EXIT_CODE } from "./hard-budget.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sse = (events: readonly unknown[]): Response =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

interface Vendor {
  readonly vendor: string;
  readonly model: string;
  readonly keyOf: (headers: Headers) => string | undefined;
  readonly refusal: () => Response;
  readonly answer: (stream: boolean) => Response;
}
const VENDORS: readonly Vendor[] = [
  {
    vendor: "openai",
    model: "gpt-4o",
    keyOf: (headers) => headers.get("authorization")?.replace("Bearer ", ""),
    refusal: () =>
      json(429, {
        error: { message: "You exceeded your current quota.", code: "insufficient_quota" },
      }),
    answer: (stream) => {
      const response = {
        id: "resp_1",
        object: "response",
        created_at: 1,
        model: "gpt-4o",
        status: "completed",
        output: [
          {
            type: "message",
            id: "msg_1",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "pong", annotations: [] }],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      };
      const at = { item_id: "msg_1", output_index: 0, content_index: 0 };
      return stream
        ? sse([
            { type: "response.output_text.delta", ...at, delta: "pong" },
            { type: "response.completed", response },
          ])
        : json(200, response);
    },
  },
  {
    vendor: "anthropic",
    model: "claude-sonnet-4-5",
    keyOf: (headers) => headers.get("x-api-key") ?? undefined,
    refusal: () =>
      json(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Your credit balance is too low to access the Anthropic API.",
        },
      }),
    answer: (stream) => {
      const usage = { input_tokens: 100, output_tokens: 10 };
      const message = { id: "msg_1", type: "message", role: "assistant", model: "m" };
      return stream
        ? sse([
            { type: "message_start", message: { ...message, content: [], usage } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "pong" },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 10 },
            },
            { type: "message_stop" },
          ])
        : json(200, {
            ...message,
            content: [{ type: "text", text: "pong" }],
            stop_reason: "end_turn",
            usage,
          });
    },
  },
];

async function chat(vendor: Vendor, args: readonly string[], keys = ["key-spent", "key-funded"]) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-two-accounts-"));
  dirs.push(home);
  const env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" };
  const store = new OmegaProviderStore({ dir: home, env });
  for (const key of keys) {
    await store.addAccount({
      providerId: vendor.vendor,
      label: key,
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(key, "test") },
    });
  }
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = vendor.keyOf(new Headers(init?.headers));
    if (init?.method !== "POST" || key === undefined) return json(404, {});
    sent.push(key);
    if (key === "key-spent") return vendor.refusal();
    return vendor.answer((JSON.parse(String(init.body)) as { stream?: boolean }).stream === true);
  });
  let out = "";
  const sink = { isTTY: false, write: (chunk: string) => ((out += chunk), true) };
  const code = await chatCommand(
    // prettier-ignore
    [
      "-p",
      "ping",
      "--backend",
      vendor.vendor,
      "--model",
      vendor.model,
      "--lean",
      "--no-learning",
      "--workspace",
      home,
      ...args,
    ],
    { stdin: (async function* () {})(), stdout: sink, stderr: sink, env } as never,
  );
  return { code, out, sent, accounts: (await store.list()).accounts };
}

describe("a chat with two stored accounts for one vendor", () => {
  const cases = VENDORS.flatMap((vendor) =>
    [[], ["--max-budget-usd", "1"]].map((args) => ({
      vendor,
      args,
      name: [vendor.vendor, ...args].join(" "),
    })),
  );
  it.each(cases)(
    "answers from the second account when the first is out of credit: $name",
    async ({ vendor, args }) => {
      const run = await chat(vendor, args);
      expect(run.out).toContain("pong");
      expect(run.code).toBe(0);
      expect(run.sent.slice(0, 2)).toEqual(["key-spent", "key-funded"]);
      expect(run.sent.filter((key) => key === "key-spent")).toHaveLength(1);
      expect(run.out).not.toMatch(/price (?:is )?unknown|no (?:known )?price/iu);
      const cooling = run.accounts.filter((account) => account.quotaExhaustedUntil !== undefined);
      expect(cooling.map((account) => account.label)).toEqual(["key-spent"]);
    },
    30_000,
  );

  it("stops at --max-budget-usd on the second account's own price", async () => {
    const [openai] = VENDORS;
    const run = await chat(openai!, ["--max-budget-usd", "0.0000001"]);
    expect(run.code).toBe(CHAT_HARD_BUDGET_EXIT_CODE);
    expect(run.sent.filter((key) => key === "key-funded").length).toBeLessThanOrEqual(1);
  }, 30_000);
});
