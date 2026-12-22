import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpServer, createOmegaAcpBackend, type AcpPromptBlock } from "./acp-server.js";

const NOTICE =
  "The current model does not support image attachments; continuing without the image data.";
const text = (value: string): AcpPromptBlock => ({ type: "text", text: value });
const image = (data: string): AcpPromptBlock => ({ type: "image", data, mimeType: "image/png" });

interface WireMessage {
  readonly role: string;
  readonly content: unknown;
}
interface Reply {
  readonly result?: { readonly stopReason?: string };
  readonly error?: { readonly message: string };
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "omega-acp-image-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const answer = (): Response =>
  new Response(
    [
      { id: "r", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] },
      { id: "r", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join("") + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
const refusal = (status: number, message: string): Response =>
  new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });

/** One ACP session on a real provider whose HTTP calls `respond` answers. */
async function openSession(
  env: Record<string, string>,
  respond: (messages: readonly WireMessage[]) => Response,
) {
  const sent: Array<readonly WireMessage[]> = [];
  const bodies: string[] = [];
  const fetchStub = (async (_url: unknown, init?: RequestInit) => {
    const body = String(init?.body);
    bodies.push(body);
    // The Responses route calls its messages `input`.
    const parsed = JSON.parse(body) as { messages?: WireMessage[]; input?: WireMessage[] };
    const messages = parsed.messages ?? parsed.input ?? [];
    sent.push(messages);
    return respond(messages);
  }) as typeof fetch;
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = new Map<number, (reply: Reply) => void>();
  let chunks: string[] = [];
  let buffered = "";
  output.on("data", (data: Buffer) => {
    buffered += data.toString("utf8");
    for (let end = buffered.indexOf("\n"); end !== -1; end = buffered.indexOf("\n")) {
      const message = JSON.parse(buffered.slice(0, end)) as Reply & {
        id?: number;
        params?: { update?: { sessionUpdate?: string; content?: { text?: string } } };
      };
      buffered = buffered.slice(end + 1);
      if (message.id !== undefined) replies.get(message.id)?.(message);
      const update = message.params?.update;
      if (update?.sessionUpdate === "agent_message_chunk") chunks.push(update.content?.text ?? "");
    }
  });
  const server = new AcpServer({
    input,
    output,
    framing: "ndjson",
    backend: createOmegaAcpBackend({
      env: { OMEGA_HOME: home, OMEGA_MODEL_RETRY: "off", ...env },
      fetch: fetchStub,
    }),
  });
  server.start();
  let nextId = 0;
  const call = (method: string, params: unknown): Promise<Reply> => {
    nextId += 1;
    const id = nextId;
    const reply = new Promise<Reply>((resolve) => {
      replies.set(id, resolve);
    });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return reply;
  };
  await call("initialize", { protocolVersion: 1 });
  const created = (await call("session/new", { cwd: home, mcpServers: [] })) as {
    result: { sessionId: string };
  };
  return {
    sent,
    bodies,
    async prompt(...blocks: AcpPromptBlock[]) {
      chunks = [];
      const reply = await call("session/prompt", {
        sessionId: created.result.sessionId,
        prompt: blocks,
      });
      return { reply, chunks: [...chunks] };
    },
    close: () => server.close(),
  };
}

const wire = (messages: readonly WireMessage[] | undefined): string => JSON.stringify(messages);
const userContents = (messages: readonly WireMessage[] | undefined): unknown[] =>
  (messages ?? []).filter((message) => message.role === "user").map((message) => message.content);

describe("ACP image input", () => {
  it.each([
    ["groq", { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:openai/gpt-oss-120b" }],
    [
      "openrouter",
      { OPENROUTER_API_KEY: "test-key", OMEGA_MODEL: "openrouter:openai/gpt-oss-20b" },
    ],
  ])(
    "drops an image for a text-only model on %s and keeps the session going",
    async (_vendor, env) => {
      const session = await openSession(env, (messages) =>
        wire(messages).includes("image_url")
          ? refusal(400, "messages[1].content must be a string")
          : answer(),
      );

      const first = await session.prompt(text("what is this?"), image("AAAA"));
      expect(first.reply.result?.stopReason).toBe("end_turn");
      expect(first.chunks).toEqual([NOTICE, "ok"]);

      const second = await session.prompt(text("and now?"));
      expect(second.reply.result?.stopReason).toBe("end_turn");
      // Said once, when it happened, and not again on every later prompt.
      expect(second.chunks).toEqual(["ok"]);
      expect(session.sent).toHaveLength(2);
      expect(wire(session.sent.flat())).not.toContain("AAAA");
      session.close();
    },
  );

  it("does not send an empty message when the prompt was only an image", async () => {
    const session = await openSession(
      { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:openai/gpt-oss-120b" },
      answer,
    );
    const only = await session.prompt(image("AAAA"));
    expect(only.reply.result?.stopReason).toBe("end_turn");
    expect(userContents(session.sent[0])).toEqual(["[image not sent to the model]"]);
    session.close();
  });

  it("still sends an image to a model that is not known to be text-only", async () => {
    const session = await openSession(
      { OPENROUTER_API_KEY: "test-key", OMEGA_MODEL: "openrouter:anthropic/claude-sonnet-4.6" },
      answer,
    );
    await session.prompt(text("what is this?"), image("AAAA"));
    await session.prompt(text("and now?"));
    expect(wire(session.sent[0])).toContain("AAAA");
    expect(wire(session.sent[1])).toContain("AAAA");
    session.close();
  });

  it.each([
    ["a bad request", 400, "messages[1].content must be a string"],
    ["a request that is too large", 413, "Request Entity Too Large"],
    ["an unsupported media type", 415, "Unsupported Media Type"],
    ["an unprocessable request", 422, "Input should be a valid string"],
    ["no endpoint that reads images", 404, "No endpoints found that support image input"],
  ])(
    "removes the image from the session after %s, without sending the request again",
    async (_label, status, message) => {
      const session = await openSession(
        { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
        (messages) => (wire(messages).includes("image_url") ? refusal(status, message) : answer()),
      );

      const refused = await session.prompt(text("what is this?"), image("AAAA"));
      expect(session.sent).toHaveLength(1);
      expect(wire(session.sent[0])).toContain("AAAA");
      expect(refused.reply.error?.message).toContain(message);
      expect(refused.reply.error?.message).toContain("1 image was removed from this session");

      const next = await session.prompt(text("and now?"));
      expect(next.reply.result?.stopReason).toBe("end_turn");
      expect(session.sent).toHaveLength(2);
      expect(userContents(session.sent[1])).toEqual([
        [{ type: "text", text: "what is this?" }],
        "and now?",
      ]);
      session.close();
    },
  );

  it.each([
    ["OpenAI Responses", { OPENAI_API_KEY: "test-key", OMEGA_MODEL: "openai:some-new-model" }],
    [
      "Anthropic Messages",
      { ANTHROPIC_API_KEY: "test-key", OMEGA_MODEL: "anthropic:some-new-model" },
    ],
  ])("removes a refused image on the %s route too", async (_route, env) => {
    const session = await openSession(env, () => refusal(400, "image input is not supported"));
    const refused = await session.prompt(text("what is this?"), image("AAAA"));
    expect(refused.reply.error?.message).toContain("1 image was removed from this session");
    const calls = session.bodies.length;
    expect(session.bodies[0]).toContain("AAAA");
    await session.prompt(text("and now?"));
    expect(session.bodies.length).toBeGreaterThan(calls);
    expect(session.bodies.slice(calls).join("")).not.toContain("AAAA");
    session.close();
  });

  it.each([
    ["speaks of the image", "The image data you provided does not represent a valid image.", true],
    ["does not", "The server had an error while processing your request.", false],
  ])(
    "after an error inside a started stream, removes the image only when the error %s",
    async (_label, message, removes) => {
      const event = { type: "error", code: "invalid_request", message };
      const session = await openSession(
        { OPENAI_API_KEY: "test-key", OMEGA_MODEL: "openai:some-new-model" },
        () =>
          new Response(`event: error\ndata: ${JSON.stringify(event)}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      );
      const refused = await session.prompt(text("what is this?"), image("AAAA"));
      expect(refused.reply.error?.message).toContain(message);
      expect(refused.reply.error?.message?.includes("removed from this session")).toBe(removes);
      session.close();
    },
  );

  it("keeps an image the model already read when a later one is refused", async () => {
    const session = await openSession(
      { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
      (messages) =>
        wire(messages).includes("BBBB") ? refusal(400, "could not decode image") : answer(),
    );
    await session.prompt(text("first"), image("AAAA"));
    const refused = await session.prompt(text("second"), image("BBBB"));
    expect(refused.reply.error?.message).toContain("1 image was removed from this session");
    const next = await session.prompt(text("third"));
    expect(next.reply.result?.stopReason).toBe("end_turn");
    expect(wire(session.sent[2])).toContain("AAAA");
    expect(wire(session.sent[2])).not.toContain("BBBB");
    session.close();
  });

  it.each([
    ["a rate limit", 429, "slow down"],
    ["a server error", 500, "try later"],
    ["a missing model", 404, "The model does not exist"],
    ["a wrong key", 401, "invalid api key"],
  ])(
    "keeps the image after %s, which says nothing about the image",
    async (_label, status, message) => {
      let failing = true;
      const session = await openSession(
        { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
        () => (failing ? refusal(status, message) : answer()),
      );
      const failed = await session.prompt(text("what is this?"), image("AAAA"));
      expect(failed.reply.error?.message).not.toContain("removed from this session");
      failing = false;
      await session.prompt(text("again"));
      expect(wire(session.sent.at(-1))).toContain("AAAA");
      session.close();
    },
  );
});
