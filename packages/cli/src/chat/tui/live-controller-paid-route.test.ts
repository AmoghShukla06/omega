/**
 * A subscription at its limit: the card says the chat stays on the paid route, it does, and the command the card names
 * puts it back. Real sign-in store, provider classes and model switch; only the vendors' answers are scripted.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
import { resolveTypedModelTarget } from "./model-query.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiModelOption,
  TuiStatus,
} from "./types.js";

const PLAN_MODEL = "gpt-5.4";
let home: string | undefined;
let controller: ChatTuiController | undefined;
afterEach(async () => {
  if (controller !== undefined)
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  controller = undefined;
  vi.unstubAllGlobals();
  if (home !== undefined)
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  home = undefined;
});

const sse = (events: readonly unknown[]): Response =>
  new Response(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
    {
      headers: { "content-type": "text/event-stream" },
    },
  );

async function planChat() {
  home = await mkdtemp(path.join(tmpdir(), "omega-paid-route-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: home,
    CODEX_HOME: path.join(home, "codex-empty"),
    OMEGA_TELEMETRY: "0",
    OPENROUTER_API_KEY: "fixture-paid-key",
  };
  const store = new OmegaConnectStore({ dir: home, env });
  await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "openai");
  await store.setCredential({
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret("fixture-plan-token", "openai-oauth"),
    source: "login",
    meta: { chatgptAccountId: "acct_fixture" },
  });
  let planSpent = true;
  /** The hosts of the person's own messages, in order (a side call has no tools or no such text). */
  const asked: string[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (init?.method !== "POST") return new Response("{}", { status: 404 });
    const mine = /message (?:one|two|three)/u.test(String(init.body));
    if (url.hostname === "chatgpt.com") {
      if (mine) asked.push("plan");
      if (planSpent)
        return new Response(
          JSON.stringify({
            error: { type: "usage_limit_reached", message: "The usage limit has been reached" },
          }),
          {
            status: 429,
            headers: { "content-type": "application/json" },
          },
        );
      const output = [
        {
          type: "message",
          id: "m1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "plan answer", annotations: [] }],
        },
      ];
      const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
      return sse([
        {
          type: "response.output_text.delta",
          item_id: "m1",
          output_index: 0,
          content_index: 0,
          delta: "plan answer",
        },
        {
          type: "response.completed",
          response: { id: "r1", object: "response", status: "completed", output, usage },
        },
      ]);
    }
    if (url.hostname !== "openrouter.ai") return new Response("{}", { status: 404 });
    if (mine) asked.push("paid");
    return sse([
      {
        id: "c1",
        choices: [
          { index: 0, delta: { role: "assistant", content: "paid answer" }, finish_reason: null },
        ],
      },
      {
        id: "c1",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      },
    ]);
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);

  const cards: TuiApprovalRequest[] = [];
  const messages: string[] = [];
  const statuses: TuiStatus[] = [];
  let options: readonly TuiModelOption[] = [];
  const live = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace: home, env, fetch: fetchStub },
    args: ["--backend", "openai", "--model", PLAN_MODEL, "--no-society-auto", "--max-retries", "2"],
    workspaceRoot: home,
  });
  controller = live;
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message.text),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status as TuiStatus),
    onApproval: (request) => {
      cards.push(request);
      live.resolveApproval(request.id, "once");
    },
    onModelOptions: (next) => {
      options = next;
    },
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  const send = async (text: string): Promise<readonly string[]> => {
    const [from, since] = [statuses.length, asked.length];
    live.submit(text);
    await vi.waitFor(
      () => expect(statuses.slice(from).some((status) => status.settledTurn === true)).toBe(true),
      {
        timeout: 30_000,
      },
    );
    return asked.slice(since);
  };
  return {
    live,
    cards,
    messages,
    send,
    options: () => options,
    renewPlan: () => {
      planSpent = false;
    },
  };
}

describe("a chat that moves from a subscription at its limit to a paid route", () => {
  it("says it stays there, stays there, and goes back with the command it names", async () => {
    const chat = await planChat();
    expect((await chat.send("message one")).at(-1)).toBe("paid");
    expect(chat.cards).toHaveLength(1);
    const card = chat.cards[0]!;
    expect(card.kind).toBe("paid-route");
    expect(card.detail).toContain("this message and every later one in this chat go to OpenRouter");
    const command = /until you type (\/model \S+ \S+) to go back to the subscription/u.exec(
      card.detail ?? "",
    )?.[1];
    expect(command).toBe(`/model openai ${PLAN_MODEL}`);
    const receipt = chat.messages.find((text) => text.startsWith("⇄ failover"));
    expect(receipt).toContain(`every later message also goes to OpenRouter`);
    expect(receipt).toContain(command!);

    // The card's promise: with the plan usable again, the next message still goes to the paid route, and asks nothing.
    chat.renewPlan();
    expect(await chat.send("message two")).toEqual(["paid"]);
    expect(chat.cards).toHaveLength(1);

    // The command as the composer reads it, and the switch it makes.
    const target = resolveTypedModelTarget(
      command!.slice("/model ".length),
      chat.options(),
      undefined,
      "openrouter",
    );
    expect(target).toEqual({ kind: "switch", vendor: "openai", modelId: PLAN_MODEL });
    if (target.kind !== "switch") return;
    expect(await chat.live.switchModel!(target.vendor, target.modelId)).toMatchObject({ ok: true });
    expect(await chat.send("message three")).toEqual(["plan"]);
    expect(chat.cards).toHaveLength(1);
  }, 90_000);
});
