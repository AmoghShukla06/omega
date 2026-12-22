// The Omnio session against a stand-in socket. Every server message below is copied from the examples in Soniox's
// WebSocket API reference (https://docs.soniox.com/api-reference/interactions/websocket-api) and guides; no network.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it } from "vitest";

import { connectOmegaSonioxOmnioSession, connectSonioxOmnioWebSocket } from "./session.js";
import type {
  OmegaSonioxOmnioServerMessage,
  OmegaSonioxOmnioSessionOptions,
  OmegaSonioxOmnioSocket,
} from "./session.js";

const READY = {
  type: "interaction_ready",
  interaction_id: "3f9d1c2e-7b0a-4f7e-9a51-2c64d0b8e1aa",
  input_format: "pcm_s16le",
  input_sample_rate: 16000,
  input_num_channels: 1,
  output_sample_rate: 24000,
  output_format: "pcm_s16le",
};

type Listener = (event: never) => void;

class StandInSocket implements OmegaSonioxOmnioSocket {
  readonly sent: Array<string | Uint8Array> = [];
  readonly listeners = new Map<string, Listener[]>();
  closedByClient: number | undefined;
  constructor(
    readonly url: string,
    readonly apiKey: string,
  ) {}
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.closedByClient = code;
    this.emit("close", { code: code ?? 1000, reason: "" });
  }
  addEventListener(type: "open" | "message" | "close" | "error", listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? [])
      (listener as (event: unknown) => void)(event);
  }
  server(message: object): void {
    this.emit("message", { data: JSON.stringify(message) });
  }
  json(): Array<Record<string, unknown>> {
    return this.sent
      .filter((d): d is string => typeof d === "string")
      .map((d) => JSON.parse(d) as Record<string, unknown>);
  }
}

function standIn(options: Partial<OmegaSonioxOmnioSessionOptions> = {}) {
  let socket!: StandInSocket;
  const pending = connectOmegaSonioxOmnioSession({
    apiKey: "test-key-not-real",
    create: { voice: "Emma", instructions: "Help the user steer their agents." },
    connectSocket: (url, apiKey) => (socket = new StandInSocket(url, apiKey)),
    ...options,
  });
  return { pending, socket: () => socket };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("connectOmegaSonioxOmnioSession", () => {
  it("sends create with the default model and function tools, then resolves on interaction_ready", async () => {
    const { pending, socket } = standIn({
      create: {
        voice: "Emma",
        instructions: "Be brief.",
        typing_enabled: true,
        tools: [
          {
            type: "webhook",
            name: "find_slots",
            description: "d",
            parameters: {},
            url: "https://booking.example.com/x",
          },
        ],
      },
      tools: [
        {
          name: "open_page",
          description: "Open a page.",
          parameters: { type: "object", properties: {} },
          timeoutSeconds: 10,
          run: () => "ok",
        },
      ],
    });
    expect(socket().url).toBe("wss://interactions-rt.soniox.com/v1/interactions-websocket");
    expect(socket().apiKey).toBe("test-key-not-real");
    socket().emit("open", {});
    expect(socket().json()).toEqual([
      {
        model: "omnio-v1",
        voice: "Emma",
        instructions: "Be brief.",
        typing_enabled: true,
        type: "create",
        tools: [
          {
            type: "webhook",
            name: "find_slots",
            description: "d",
            parameters: {},
            url: "https://booking.example.com/x",
          },
          {
            type: "function",
            name: "open_page",
            description: "Open a page.",
            parameters: { type: "object", properties: {} },
            timeout_seconds: 10,
          },
        ],
      },
    ]);
    socket().server(READY);
    const session = await pending;
    expect(session.interactionId).toBe(READY.interaction_id);
    expect(session.ready.output_sample_rate).toBe(24000);
  });

  it("rejects with Soniox's error and never echoes the key", async () => {
    const { pending, socket } = standIn();
    socket().emit("open", {});
    socket().server({
      type: "error",
      error_code: 401,
      error_type: "unauthenticated",
      error_message: "Invalid API key.",
      more_info: "https://soniox.com/docs/api-reference/errors#unauthenticated",
      request_id: "3f9d1c2e-7b0a-4f7e-9a51-2c64d0b8e1aa",
    });
    socket().emit("close", { code: 1000, reason: "" });
    const error = (await pending.then(
      () => new Error("connected"),
      (e: unknown) => e as Error,
    )) as Error;
    expect(error.message).toBe(
      "Soniox Omnio refused the interaction: unauthenticated (401): Invalid API key.",
    );
    expect(error.message).not.toContain("test-key-not-real");
  });

  it("rejects when the socket closes before interaction_ready", async () => {
    const { pending, socket } = standIn();
    socket().emit("close", { code: 1006, reason: "" });
    await expect(pending).rejects.toThrow(
      "closed the connection before the interaction was ready (code 1006)",
    );
  });

  it("refuses an empty key without opening a socket", async () => {
    let opened = false;
    await expect(
      connectOmegaSonioxOmnioSession({
        apiKey: "",
        create: { voice: "Emma", instructions: "x" },
        connectSocket: () => {
          opened = true;
          return new StandInSocket("", "");
        },
      }),
    ).rejects.toThrow("the API key is empty");
    expect(opened).toBe(false);
  });

  it("parses tool_call arguments, runs the tool, and answers tool_result with the same call_id", async () => {
    const seen: unknown[] = [];
    const { pending, socket } = standIn({
      tools: [
        {
          name: "open_page",
          description: "d",
          parameters: {},
          run: (args) => {
            seen.push(args);
            return `Opened the ${String(args.page)} page.`;
          },
        },
      ],
    });
    socket().server(READY);
    await pending;
    socket().server({
      type: "tool_call",
      call_id: "call_open_page_1",
      name: "open_page",
      arguments: '{"page":"bookings"}',
    });
    await flush();
    expect(seen).toEqual([{ page: "bookings" }]);
    expect(socket().json().at(-1)).toEqual({
      type: "tool_result",
      call_id: "call_open_page_1",
      result: "Opened the bookings page.",
    });
  });

  it("answers an error for a throwing tool, an unknown tool, and arguments that are not an object", async () => {
    const { pending, socket } = standIn({
      tools: [
        {
          name: "open_page",
          description: "d",
          parameters: {},
          run: () => {
            throw new Error("The user is not signed in.");
          },
        },
      ],
    });
    socket().server(READY);
    await pending;
    socket().server({ type: "tool_call", call_id: "c1", name: "open_page", arguments: "{}" });
    socket().server({ type: "tool_call", call_id: "c2", name: "show_options", arguments: "{}" });
    socket().server({ type: "tool_call", call_id: "c3", name: "open_page", arguments: "[1]" });
    await flush();
    const results = socket()
      .json()
      .filter((m) => m.type === "tool_result");
    expect(results).toEqual([
      { type: "tool_result", call_id: "c1", error: "The user is not signed in." },
      {
        type: "tool_result",
        call_id: "c2",
        error: 'No function tool named "show_options" runs in this session.',
      },
      { type: "tool_result", call_id: "c3", error: "The tool arguments are not a JSON object." },
    ]);
  });

  it("aborts a cancelled call and drops its late result", async () => {
    let release!: () => void;
    let signal: AbortSignal | undefined;
    const { pending, socket } = standIn({
      tools: [
        {
          name: "find_slots",
          description: "d",
          parameters: {},
          run: async (_args, context) => {
            signal = context.signal;
            await new Promise<void>((r) => {
              release = r;
            });
            return "late";
          },
        },
      ],
    });
    socket().server(READY);
    await pending;
    socket().server({
      type: "tool_call",
      call_id: "call_find_slots_1",
      name: "find_slots",
      arguments: "{}",
    });
    await flush();
    socket().server({ type: "tool_cancel", call_id: "call_find_slots_1" });
    expect(signal?.aborted).toBe(true);
    release();
    await flush();
    expect(
      socket()
        .json()
        .some((m) => m.type === "tool_result"),
    ).toBe(false);
  });

  it("passes every message to listeners, unknown types too, and sends the client messages in Soniox's shapes", async () => {
    const heard: OmegaSonioxOmnioServerMessage[] = [];
    const { pending, socket } = standIn({ onMessage: (m) => heard.push(m) });
    socket().server(READY);
    const session = await pending;
    socket().server({
      type: "user_input",
      text: "Can I move my cleaning to Thursday?",
      typed: false,
    });
    socket().server({ type: "a_type_added_later", value: 1 });
    socket().emit("message", { data: "not json" });
    socket().emit("message", { data: new Uint8Array([1, 2]) });
    expect(heard.map((m) => m.type)).toEqual([
      "interaction_ready",
      "user_input",
      "a_type_added_later",
    ]);

    session.sendText("dana.ross@example.com");
    session.sendEvent({
      source: "system",
      content: "The user is being transferred to billing in 10 seconds.",
      allowInterruptingUser: true,
    });
    session.sendEvent({ source: "user", content: "User selected Thursday at 3:30 PM (slot_42)." });
    session.setState("clinic", "Riverside (riverside)");
    session.setState("clinic", null);
    session.reportPosition(4, 1.75, false);
    session.stopAgentOutput();
    session.sendAudio(new Uint8Array([0, 0, 1, 0]));
    session.sendAudio(new Uint8Array());
    expect(socket().json()).toEqual([
      { type: "user_text", text: "dana.ross@example.com" },
      {
        type: "event",
        source: "system",
        content: "The user is being transferred to billing in 10 seconds.",
        allow_interrupting_user: true,
      },
      { type: "event", source: "user", content: "User selected Thursday at 3:30 PM (slot_42)." },
      { type: "state", name: "clinic", content: "Riverside (riverside)" },
      { type: "state", name: "clinic", content: null },
      { type: "position", output_index: 4, played_s: 1.75, done: false },
      { type: "stop_agent_output" },
    ]);
    expect(socket().sent.filter((d) => typeof d !== "string")).toEqual([
      new Uint8Array([0, 0, 1, 0]),
    ]);
  });

  it("stop sends stop and resolves with Soniox's end reason after the close", async () => {
    const { pending, socket } = standIn();
    socket().server(READY);
    const session = await pending;
    const stopped = session.stop();
    expect(socket().json().at(-1)).toEqual({ type: "stop" });
    socket().server({ type: "interaction_ended", reason: "client_stop", message: null });
    socket().emit("close", { code: 1000, reason: "" });
    await expect(stopped).resolves.toEqual({ reason: "client_stop", message: null });
    session.sendText("after the end");
    expect(socket().json().at(-1)).toEqual({ type: "stop" });
  });

  it("ends with connection_closed and the last error when the socket drops", async () => {
    let signal: AbortSignal | undefined;
    const { pending, socket } = standIn({
      tools: [
        {
          name: "slow",
          description: "d",
          parameters: {},
          run: (_a, c) => {
            signal = c.signal;
            return new Promise<string>(() => undefined);
          },
        },
      ],
    });
    socket().server(READY);
    const session = await pending;
    socket().server({ type: "tool_call", call_id: "c1", name: "slow", arguments: "" });
    socket().server({
      type: "error",
      error_code: 400,
      error_type: "invalid_request",
      error_message: "Audio message too large.",
    });
    socket().emit("close", { code: 1011, reason: "" });
    await expect(session.ended).resolves.toEqual({
      reason: "connection_closed",
      message: null,
      error: {
        type: "error",
        error_code: 400,
        error_type: "invalid_request",
        error_message: "Audio message too large.",
      },
    });
    expect(signal?.aborted).toBe(true);
  });

  describe("playback assume-heard", () => {
    // 24 kHz pcm_s16le: 48,000 bytes are one second.
    const audio = (bytes: number) => Buffer.alloc(bytes).toString("base64");

    it("reports an output heard in full when it ends, and up to the cut when it is cancelled", async () => {
      const { pending, socket } = standIn({ playback: "assume-heard" });
      socket().server(READY);
      await pending;
      socket().server({ type: "agent_output_start", output_index: 4 });
      socket().server({ type: "agent_output_text", output_index: 4, text: "Thursday at ten " });
      socket().server({
        type: "agent_output_audio",
        output_index: 4,
        audio: audio(48000),
        timestamps: null,
      });
      socket().server({
        type: "agent_output_audio",
        output_index: 4,
        audio: audio(24000),
        timestamps: null,
      });
      socket().server({
        type: "agent_output_text_end",
        output_index: 4,
        text: "Thursday at ten works. Shall I book it?",
      });
      socket().server({ type: "agent_output_end", output_index: 4 });
      socket().server({ type: "agent_output_cancel", output_index: 4, cause: "user" }); // after done: no second report
      socket().server({
        type: "agent_output_heard",
        output_index: 4,
        text: "Thursday at ten works. Shall I book it?",
      });
      socket().server({ type: "agent_output_start", output_index: 5 });
      socket().server({
        type: "agent_output_audio",
        output_index: 5,
        audio: audio(12000),
        timestamps: null,
      });
      socket().server({ type: "agent_output_cancel", output_index: 5, cause: "user" });
      socket().server({ type: "agent_output_end", output_index: 5 });
      expect(
        socket()
          .json()
          .filter((m) => m.type === "position"),
      ).toEqual([
        { type: "position", output_index: 4, played_s: 1.5, done: true },
        { type: "position", output_index: 5, played_s: 0.25, done: true },
      ]);
    });

    it("sends no position by default", async () => {
      const { pending, socket } = standIn();
      socket().server(READY);
      await pending;
      socket().server({ type: "agent_output_start", output_index: 0 });
      socket().server({ type: "agent_output_end", output_index: 0 });
      expect(
        socket()
          .json()
          .some((m) => m.type === "position"),
      ).toBe(false);
    });

    it("refuses an encoded output format, which it cannot count in seconds", async () => {
      const { pending, socket } = standIn({ playback: "assume-heard" });
      socket().server({ ...READY, output_format: "mp3" });
      await expect(pending).rejects.toThrow("needs a raw output format, not mp3");
      expect(socket().closedByClient).toBe(1000);
    });
  });
});

describe("connectSonioxOmnioWebSocket", () => {
  it("sends the key in the Authorization header of the upgrade, not in the URL or the protocols", async () => {
    const seen: Array<{
      url: string | undefined;
      authorization: string | undefined;
      protocol: string | undefined;
    }> = [];
    const server = createServer();
    server.on("upgrade", (request, socket) => {
      seen.push({
        url: request.url,
        authorization: request.headers.authorization,
        protocol: request.headers["sec-websocket-protocol"],
      });
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const socket = connectSonioxOmnioWebSocket(
        `ws://127.0.0.1:${port}/v1/interactions-websocket`,
        "test-key-not-real",
      );
      // The stand-in server drops the upgrade, so the socket reports an error (and a close) instead of opening.
      await new Promise<void>((resolve) => {
        socket.addEventListener("error", (() => resolve()) as (event: never) => void);
        socket.addEventListener("close", (() => resolve()) as (event: never) => void);
      });
      expect(seen).toEqual([
        {
          url: "/v1/interactions-websocket",
          authorization: "Bearer test-key-not-real",
          protocol: undefined,
        },
      ]);
    } finally {
      server.close();
    }
  });
});
