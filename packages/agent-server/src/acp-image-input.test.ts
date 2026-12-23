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
  respond: (messages: readonly WireMessage[]) => Response | Promise<Response>,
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
    cancel: () => {
      const params = { sessionId: created.result.sessionId };
      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params })}\n`);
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
    ["a content that must be text", 400, "messages[1].content must be a string"],
    ["a kind of content it does not know", 422, "unknown variant `image_url`, expected `text`"],
    ["an image that is too large", 413, "The image is too large"],
    ["an unsupported media type", 415, "Unsupported"],
    ["no endpoint that reads images", 404, "No endpoints found that support image input"],
  ])(
    "removes the image from the session at once after %s, without sending the request again",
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
    ["a bad request", 400, "invalid request"],
    ["a request that is too large", 413, "Request Entity Too Large"],
    ["an unprocessable request", 422, "Unprocessable Entity"],
  ])(
    "keeps the image after %s, and removes it when the next request is refused too",
    async (_label, status, message) => {
      const session = await openSession(
        { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
        (messages) => (wire(messages).includes("image_url") ? refusal(status, message) : answer()),
      );
      const first = await session.prompt(text("what is this?"), image("AAAA"));
      expect(first.reply.error?.message).toContain(message);
      expect(first.reply.error?.message).not.toContain("removed from this session");

      const second = await session.prompt(text("and now?"));
      expect(second.reply.error?.message).toContain("1 image was removed from this session");
      expect(session.sent).toHaveLength(2);
      expect(wire(session.sent[1])).toContain("AAAA");

      const third = await session.prompt(text("and now?"));
      expect(third.reply.result?.stopReason).toBe("end_turn");
      expect(wire(session.sent[2])).not.toContain("AAAA");
      session.close();
    },
  );

  it("counts a refusal after a working prompt as a first one again", async () => {
    let failing = true;
    const session = await openSession(
      { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
      () => (failing ? refusal(400, "invalid request") : answer()),
    );
    await session.prompt(text("first"), image("AAAA"));
    failing = false;
    await session.prompt(text("second"));
    failing = true;
    const later = await session.prompt(text("third"));
    expect(later.reply.error?.message).not.toContain("removed from this session");
    failing = false;
    await session.prompt(text("fourth"));
    expect(wire(session.sent.at(-1))).toContain("AAAA");
    session.close();
  });

  it("counts the refusal of a new image as a first one when the earlier images are gone", async () => {
    const session = await openSession(
      { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
      (messages) =>
        wire(messages).includes("image_url") ? refusal(400, "invalid request") : answer(),
    );
    await session.prompt(text("first"), image("AAAA"));
    const removed = await session.prompt(text("second"));
    expect(removed.reply.error?.message).toContain("1 image was removed from this session");
    await session.prompt(text("third"));
    const later = await session.prompt(text("fourth"), image("BBBB"));
    expect(later.reply.error?.message).not.toContain("removed from this session");
    session.close();
  });

  it("neither removes an image nor counts a refusal for a cancelled prompt", async () => {
    let refuse: ((response: Response) => void) | undefined;
    const waiting: Array<() => void> = [];
    const session = await openSession(
      { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
      () =>
        new Promise<Response>((resolve) => {
          refuse = resolve;
          waiting.shift()?.();
        }),
    );
    const sent = () => new Promise<void>((resolve) => waiting.push(resolve));

    let request = sent();
    const cancelled = session.prompt(text("what is this?"), image("AAAA"));
    await request;
    session.cancel();
    refuse?.(refusal(400, "the image could not be read"));
    await cancelled;

    request = sent();
    const refusedOnce = session.prompt(text("again"));
    await request;
    refuse?.(refusal(400, "invalid request"));
    expect((await refusedOnce).reply.error?.message).not.toContain("removed from this session");

    request = sent();
    const working = session.prompt(text("once more"));
    await request;
    refuse?.(answer());
    expect((await working).reply.result?.stopReason).toBe("end_turn");
    expect(wire(session.sent.at(-1))).toContain("AAAA");
    session.close();
  });

  it.each([
    ["a stream that was cut", undefined, "stream ended before a finish_reason"],
    ["a model that is not available", 404, "google/gemini-2.5-flash-image is not available"],
    ["a bad request", 400, "google/gemini-2.5-flash-image refused the request"],
  ])(
    "does not take a model name with `image` in it for an image error: %s",
    async (_label, status, message) => {
      let failing = true;
      const session = await openSession(
        { OPENROUTER_API_KEY: "test-key", OMEGA_MODEL: "openrouter:google/gemini-2.5-flash-image" },
        () => {
          if (!failing) return answer();
          if (status !== undefined) return refusal(status, message);
          const chunk = {
            id: "r",
            choices: [{ index: 0, delta: { role: "assistant", content: "o" } }],
          };
          return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      );
      const failed = await session.prompt(text("what is this?"), image("AAAA"));
      expect(failed.reply.error?.message).toContain("gemini-2.5-flash-image");
      expect(failed.reply.error?.message).not.toContain("removed from this session");
      failing = false;
      await session.prompt(text("again"));
      expect(wire(session.sent.at(-1))).toContain("AAAA");
      session.close();
    },
  );

  it.each([
    ["a context that is too long", "maximum context length is 131072 tokens (9 of image input)"],
    ["a wrong key", "API key not valid. Please pass a valid API key."],
  ])("keeps the image after a 400 for %s", async (_label, message) => {
    const session = await openSession(
      { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
      () => refusal(400, message),
    );
    const failed = await session.prompt(text("what is this?"), image("AAAA"));
    expect(failed.reply.error?.message).not.toContain("removed from this session");
    session.close();
  });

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

  it("removes the images the model had read when text prompts keep being refused", async () => {
    let refusing = false;
    const session = await openSession(
      { GROQ_API_KEY: "test-key", OMEGA_MODEL: "groq:some/new-model" },
      (messages) =>
        refusing && wire(messages).includes("image_url")
          ? refusal(400, "the request is too long")
          : answer(),
    );
    await session.prompt(text("first"), image("AAAA"));
    await session.prompt(text("second"), image("BBBB"));
    refusing = true;
    const once = await session.prompt(text("third"));
    expect(once.reply.error?.message).not.toContain("removed from this session");
    const twice = await session.prompt(text("fourth"));
    expect(twice.reply.error?.message).toContain("the request is too long");
    expect(twice.reply.error?.message).toContain("2 images were removed from this session");
    expect(session.sent).toHaveLength(4);
    const next = await session.prompt(text("fifth"));
    expect(next.reply.result?.stopReason).toBe("end_turn");
    expect(wire(session.sent[4])).not.toMatch(/AAAA|BBBB/);
    session.close();
  });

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
