// A local stand-in for Soniox Omnio's Interactions WebSocket API, built only from Soniox's documentation. Tests run
// the real provider against it over a real WebSocket on 127.0.0.1, with no key and no network.
//
// Sources (every frame below cites the page and section it follows):
//   API  = https://docs.soniox.com/api-reference/interactions/websocket-api
//   CONN = https://docs.soniox.com/omnio/connecting
//   TOOL = https://docs.soniox.com/omnio/tools
//   EVT  = https://docs.soniox.com/omnio/events
//   PLAY = https://docs.soniox.com/omnio/playback-and-interruptions
//
// Where the docs are silent, a comment says so and the stub takes the narrowest reading. It sends no field the docs
// do not show. The WebSocket framing is RFC 6455 with no extensions: the client's frames are masked, the stub's are
// not, and every frame is final.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";

/** The endpoint path. API "WebSocket endpoint": `wss://interactions-rt.soniox.com/v1/interactions-websocket`. */
export const OMNIO_STUB_PATH = "/v1/interactions-websocket";

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

type Json = Record<string, unknown>;

const field = (message: Json, name: string): unknown =>
  Object.hasOwn(message, name) ? message[name] : undefined;

/** One message the client sent: a JSON text message, or a binary audio chunk. API "Messages you send". */
export type OmnioStubClientMessage =
  | { readonly kind: "json"; readonly message: Json }
  | { readonly kind: "audio"; readonly bytes: number };

/** How the stub admits a connection that carries the right key. */
export type OmnioStubAdmission = "ready" | "organization_balance_exhausted";

export interface OmnioContractStubOptions {
  /** The project API key the stub accepts in `Authorization: Bearer <key>`. */
  readonly apiKey: string;
  readonly admission?: OmnioStubAdmission;
}

/** One accepted connection. */
export interface OmnioStubConnection {
  readonly authorization: string | undefined;
  readonly path: string;
  /** The `create` message, once it arrived. */
  readonly create: Json | undefined;
  readonly interactionId: string;
  /** Every message the client sent, in order. */
  readonly received: readonly OmnioStubClientMessage[];
  /** Every JSON message the stub sent, in order. */
  readonly sent: readonly Json[];
  /** Resolves with the first client JSON message, already received or still to come, that matches. */
  nextJson(test: (message: Json) => boolean, ms?: number): Promise<Json>;
  /** Omnio speaks one output: start, text, audio, text end, end. Returns its `output_index`. */
  speak(text: string, audioBytes: number): number;
  /** Omnio calls a function tool: `tool_start`, then `tool_call`. */
  callTool(callId: string, name: string, args: Json): void;
  /** The socket closed. */
  readonly closed: Promise<void>;
}

export interface OmnioContractStub {
  /** `ws://127.0.0.1:<port>/v1/interactions-websocket`. */
  readonly url: string;
  /** Resolves with the next connection that completes the handshake. */
  nextConnection(): Promise<OmnioStubConnection>;
  close(): Promise<void>;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let head: Buffer;
  if (length < 126) head = Buffer.from([0x80 | opcode, length]);
  else if (length < 0x10000) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

/** Reads the client's frames. The client (Node's WebSocket) sends each message in one final frame. */
function createFrameReader(onFrame: (opcode: number, payload: Buffer) => void) {
  let buffer = Buffer.alloc(0);
  return (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer.readUInt8(0) & 0x0f;
      const masked = (buffer.readUInt8(1) & 0x80) !== 0;
      let length = buffer.readUInt8(1) & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (!masked) throw new Error("RFC 6455: a client frame must be masked");
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.alloc(length);
      for (let index = 0; index < length; index += 1)
        payload[index] = buffer.readUInt8(offset + 4 + index) ^ mask.readUInt8(index & 3);
      buffer = buffer.subarray(offset + 4 + length);
      onFrame(opcode, payload);
    }
  };
}

export async function startOmnioContractStub(
  options: OmnioContractStubOptions,
): Promise<OmnioContractStub> {
  const server = createServer((_request, response) => {
    response.writeHead(426).end();
  });
  const sockets = new Set<Socket>();
  const waiting: ((connection: OmnioStubConnection) => void)[] = [];
  const pending: OmnioStubConnection[] = [];

  server.on("upgrade", (request: IncomingMessage, socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const path = new URL(request.url ?? "/", "http://stub").pathname;
    // API "WebSocket endpoint" names one path. The docs are silent on other paths; the narrowest reading is that
    // nothing answers there, so the stub refuses the upgrade.
    if (path !== OMNIO_STUB_PATH) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const key = request.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(`${String(key)}${WEBSOCKET_GUID}`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const connection = accept_(socket, request.headers.authorization, path);
    const next = waiting.shift();
    if (next !== undefined) next(connection);
    else pending.push(connection);
  });

  const accept_ = (
    socket: Socket,
    authorization: string | undefined,
    path: string,
  ): OmnioStubConnection => {
    const received: OmnioStubClientMessage[] = [];
    const sent: Json[] = [];
    const watchers = new Set<{ test: (m: Json) => boolean; resolve: (m: Json) => void }>();
    const interactionId = randomUUID();
    let create: Json | undefined;
    let open = true;
    let nextOutput = 0;
    // Output index -> its text and audio length, until the output's last message (`agent_output_heard`).
    const outputs = new Map<
      number,
      { text: string; seconds: number; played: number; done: boolean }
    >();
    let speaking: number | undefined;
    const openCalls = new Set<string>();
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    socket.on("close", () => {
      open = false;
      clearTimeout(createTimer);
      resolveClosed();
    });
    socket.on("error", () => undefined);

    const send = (message: Json): void => {
      if (!open) return;
      sent.push(message);
      socket.write(encodeFrame(OPCODE_TEXT, Buffer.from(JSON.stringify(message))));
    };
    // API "error": "the server closes the connection with the close code 1000".
    const closeNormally = (): void => {
      if (!open) return;
      const code = Buffer.alloc(2);
      code.writeUInt16BE(1000);
      socket.write(encodeFrame(OPCODE_CLOSE, code));
      open = false;
      socket.end();
    };
    // API "error", example frame and fields: type, error_code, error_type, error_message, more_info, request_id.
    // The `more_info` link follows the example's pattern (…/api-reference/errors#<anchor>).
    const fatal = (code: number, type: string, message: string, anchor: string): void => {
      send({
        type: "error",
        error_code: code,
        error_type: type,
        error_message: message,
        more_info: `https://soniox.com/docs/api-reference/errors#${anchor}`,
        request_id: randomUUID(),
      });
      closeNormally();
    };

    // API "Authentication": a wrong or missing key still completes the handshake, then one `error`
    // (`unauthenticated`, 401; API "Error types") and close code 1000. Error text from API "error" example.
    if (authorization !== `Bearer ${options.apiKey}`) {
      queueMicrotask(() => fatal(401, "unauthenticated", "Invalid API key.", "unauthenticated"));
    }
    // API "create": "Clients must send `create` or `resume` within 10 seconds of connecting"; otherwise
    // `request_timeout` (408; API "Error types"). The docs give no error_message for it; the stub's is its own.
    const createTimer = setTimeout(
      () =>
        fatal(408, "request_timeout", "No create message within 10 seconds.", "request-timeout"),
      10_000,
    );
    createTimer.unref();

    const heardText = (output: { text: string; seconds: number; played: number }): string => {
      // API "agent_output_heard": the part of the transcript the server "believes (based on the position reports
      // of the client) the user has actually heard". The docs do not say how text maps to seconds; the stub cuts
      // the text in proportion to the reported seconds.
      if (output.seconds <= 0) return "";
      const share = Math.min(1, output.played / output.seconds);
      return output.text.slice(0, Math.round(output.text.length * share)).trimEnd();
    };

    const onJson = (message: Json): void => {
      const type = field(message, "type");
      if (create === undefined) {
        if (type !== "create") {
          // API "create" is the first message on a project-key connection. The docs are silent on another type
          // first; the narrowest reading is an invalid request.
          fatal(400, "invalid_request", "The first message must be create.", "invalid-request");
          return;
        }
        clearTimeout(createTimer);
        // API "create" schema: `required: [instructions, voice, model, type]`. A missing field is
        // `invalid_request` (400; API "Error types"), then close.
        for (const name of ["instructions", "voice", "model"]) {
          if (typeof field(message, name) !== "string" || field(message, name) === "") {
            fatal(400, "invalid_request", `create: ${name}: Field required`, "invalid-request");
            return;
          }
        }
        create = message;
        if (options.admission === "organization_balance_exhausted") {
          // API "Error types": `organization_balance_exhausted`, code 402. API "error": an error "while the
          // server processes create" is sent, then the connection closes. The message text is the one Soniox
          // returned to a real connection from this package on 15 Dec 2026.
          fatal(
            402,
            "organization_balance_exhausted",
            "Organization balance exhausted. Please either add funds manually or enable autopay.",
            "organization-balance-exhausted",
          );
          return;
        }
        // API "interaction_ready" example and fields. The formats are the API's defaults for a fresh interaction
        // (pcm_s16le in at 16 kHz; the example's 24 kHz out).
        send({
          type: "interaction_ready",
          interaction_id: interactionId,
          input_format: "pcm_s16le",
          input_sample_rate: 16000,
          input_num_channels: 1,
          output_sample_rate: 24000,
          output_format: "pcm_s16le",
        });
        return;
      }
      switch (type) {
        case "user_text": {
          // API "user_text": accepted only with `typing_enabled`; otherwise `user_text_rejected` with reason
          // `typing_disabled` (API "user_text_rejected"). Accepted text comes back as `user_input` with
          // `typed: true` (API "user_input").
          if (field(create, "typing_enabled") !== true) {
            send({
              type: "user_text_rejected",
              reason: "typing_disabled",
              message: "typing_enabled is not set for this interaction.",
            });
            return;
          }
          send({ type: "user_input", text: String(field(message, "text")), typed: true });
          return;
        }
        case "event": {
          // API "event": accepted only when `user_events_enabled` / `system_events_enabled` is true for its
          // source; otherwise `event_rejected` with reason `events_disabled` (API "event_rejected"). Each accepted
          // event is echoed as `event_recorded` with the same `source` and `content` (API "event_recorded").
          const source = field(message, "source");
          const flag = source === "system" ? "system_events_enabled" : "user_events_enabled";
          if (field(create, flag) !== true) {
            send({
              type: "event_rejected",
              reason: "events_disabled",
              message: `${flag} is not true for this interaction.`,
            });
            return;
          }
          send({ type: "event_recorded", source, content: field(message, "content") });
          return;
        }
        case "tool_result": {
          // API "tool_result" (sent): answers an open `tool_call` with the same `call_id` and exactly one of
          // `result` or `error`. A result for a call that is no longer waiting is ignored. A malformed one is
          // answered with `message_rejected` (`invalid_message`) and the call stays open (API "message_rejected").
          const callId = String(field(message, "call_id"));
          if (!openCalls.has(callId)) return;
          const hasResult = typeof field(message, "result") === "string";
          const hasError = typeof field(message, "error") === "string";
          if (hasResult === hasError) {
            send({
              type: "message_rejected",
              reason: "invalid_message",
              message: "Invalid tool_result message: set exactly one of result or error",
              message_type: "tool_result",
            });
            return;
          }
          openCalls.delete(callId);
          // API "tool_result" (received): status ok/error/cancelled and `output`, "the text Omnio read as the
          // outcome of the call: the result of the tool, or a description of the error".
          send({
            type: "tool_result",
            call_id: callId,
            status: hasResult ? "ok" : "error",
            output: String(hasResult ? field(message, "result") : field(message, "error")),
          });
          return;
        }
        case "position": {
          // API "position": output_index, played_s, done. `done: true` once per output.
          const output = outputs.get(Number(field(message, "output_index")));
          if (output === undefined) return;
          output.played = Number(field(message, "played_s"));
          if (field(message, "done") === true) output.done = true;
          return;
        }
        case "stop_agent_output": {
          // API "stop_agent_output": for each output stopped, `agent_output_cancel` with cause `app`, then
          // `agent_output_heard`. Ignored when Omnio is not speaking. PLAY "Cancellation causes": `app`.
          if (speaking === undefined) return;
          const index = speaking;
          speaking = undefined;
          send({ type: "agent_output_cancel", output_index: index, cause: "app" });
          // The docs do not say how long the server waits for the client's `position` with `done: true` before
          // `agent_output_heard`. The stub waits for it, which is the order PLAY describes.
          void connection
            .nextJson(
              (m) =>
                field(m, "type") === "position" &&
                field(m, "output_index") === index &&
                field(m, "done") === true,
            )
            .then(() => {
              const output = outputs.get(index);
              send({
                type: "agent_output_heard",
                output_index: index,
                text: output === undefined ? "" : heardText(output),
              });
              outputs.delete(index);
            })
            .catch(() => undefined);
          return;
        }
        case "stop": {
          // API "stop": the server sends `interaction_ended` with reason `client_stop`, then closes.
          // API "interaction_ended" example: `{ type, reason: "client_stop", message: null }`.
          send({ type: "interaction_ended", reason: "client_stop", message: null });
          closeNormally();
          return;
        }
        default:
          // API "Rejected messages" / "message_rejected": a type the server does not accept is `unknown_type`.
          send({
            type: "message_rejected",
            reason: "unknown_type",
            message: `Unknown message type ${JSON.stringify(type)}`,
            message_type: String(type),
          });
      }
    };

    const read = createFrameReader((opcode, payload) => {
      if (opcode === OPCODE_TEXT) {
        let message: unknown;
        try {
          message = JSON.parse(payload.toString("utf8"));
        } catch {
          // API "message_rejected": `invalid_json`.
          send({ type: "message_rejected", reason: "invalid_json", message: "Invalid JSON" });
          return;
        }
        if (typeof message !== "object" || message === null || Array.isArray(message)) {
          send({ type: "message_rejected", reason: "invalid_message", message: "Not an object" });
          return;
        }
        received.push({ kind: "json", message: message as Json });
        for (const watcher of [...watchers]) {
          if (watcher.test(message as Json)) {
            watchers.delete(watcher);
            watcher.resolve(message as Json);
          }
        }
        onJson(message as Json);
      } else if (opcode === OPCODE_BINARY) {
        // API "Audio": binary messages are always the user's audio.
        received.push({ kind: "audio", bytes: payload.length });
      } else if (opcode === OPCODE_CLOSE) {
        // API "stop": "If the client closes the connection without sending `stop`, the server also ends the
        // interaction." RFC 6455: answer the close.
        if (open) {
          socket.write(encodeFrame(OPCODE_CLOSE, payload.subarray(0, 2)));
          open = false;
        }
        socket.end();
      } else if (opcode === OPCODE_PING) {
        socket.write(encodeFrame(OPCODE_PONG, payload));
      }
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        read(chunk);
      } catch {
        socket.destroy();
      }
    });

    const connection: OmnioStubConnection = {
      authorization,
      path,
      get create() {
        return create;
      },
      interactionId,
      received,
      sent,
      nextJson(test, ms = 5_000) {
        for (const item of received)
          if (item.kind === "json" && test(item.message)) return Promise.resolve(item.message);
        return new Promise<Json>((resolve, reject) => {
          const timer = setTimeout(() => {
            watchers.delete(watcher);
            reject(new Error(`stub: no matching client message in ${ms} ms`));
          }, ms);
          const watcher = {
            test,
            resolve: (m: Json) => {
              clearTimeout(timer);
              resolve(m);
            },
          };
          watchers.add(watcher);
        });
      },
      speak(text, audioBytes) {
        // API "agent_output_start": "For each output, the server sends `agent_output_start`, then
        // `agent_output_text` and `agent_output_audio` chunks, then `agent_output_text_end` and
        // `agent_output_end`." Audio is base64 in the output format (API "agent_output_audio"); the example
        // carries `timestamps: null`.
        const index = nextOutput++;
        outputs.set(index, {
          text,
          seconds: audioBytes / 2 / 24000,
          played: 0,
          done: false,
        });
        speaking = index;
        send({ type: "agent_output_start", output_index: index });
        send({ type: "agent_output_text", output_index: index, text });
        send({
          type: "agent_output_audio",
          output_index: index,
          audio: Buffer.alloc(audioBytes).toString("base64"),
          timestamps: null,
        });
        send({ type: "agent_output_text_end", output_index: index, text });
        send({ type: "agent_output_end", output_index: index });
        return index;
      },
      callTool(callId, name, args) {
        // API "tool_start" then "tool_call" (function tools only): call_id, name, and `arguments` as a JSON
        // string (TOOL "Function tools": "Parse `arguments`, which is a JSON string").
        openCalls.add(callId);
        const argumentsText = JSON.stringify(args);
        send({ type: "tool_start", call_id: callId, name, arguments: argumentsText });
        send({ type: "tool_call", call_id: callId, name, arguments: argumentsText });
      },
      closed,
    };
    return connection;
  };

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}${OMNIO_STUB_PATH}`,
    nextConnection() {
      const ready = pending.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      return new Promise((resolve) => waiting.push(resolve));
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
