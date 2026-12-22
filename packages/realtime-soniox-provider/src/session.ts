// A server-side Soniox Omnio interaction over the Interactions WebSocket API
// (https://docs.soniox.com/api-reference/interactions/websocket-api). The backend holds the connection: it sends
// `create`, streams audio and typed input, answers function tool calls, and reads Omnio's outputs.
import type { JsonObject, JsonValue } from "@omega/core";

/** The Interactions WebSocket endpoint for server-side connections. */
export const SONIOX_OMNIO_WEBSOCKET_URL =
  "wss://interactions-rt.soniox.com/v1/interactions-websocket";
/** The interaction model sent in `create` when the fields name none. */
export const SONIOX_OMNIO_DEFAULT_MODEL = "omnio-v1";

/**
 * The socket a session drives. Node 22's global `WebSocket` has this shape; tests pass a stand-in. Text frames are
 * JSON messages and binary frames are the user's audio.
 */
export interface OmegaSonioxOmnioSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: never) => void,
  ): void;
}

/** Opens the socket for a URL, sending the API key as `Authorization: Bearer <key>`. */
export type OmegaSonioxOmnioSocketFactory = (url: string, apiKey: string) => OmegaSonioxOmnioSocket;

/**
 * The fields of Soniox's `create` message, sent as written, without `type` and with `tools` holding only webhook
 * and MCP entries: `voice`, `instructions` and `model` are required by Soniox, and `model` defaults to `omnio-v1`.
 * Other fields keep Soniox's own names, for example `typing_enabled` or `system_events_enabled`.
 */
export interface OmegaSonioxOmnioCreateFields extends JsonObject {
  readonly voice: string;
  readonly instructions: string;
}

/** What a function tool's `run` receives besides the parsed arguments. */
export interface OmegaSonioxOmnioToolContext {
  readonly callId: string;
  /** Aborted when Soniox cancels the call (`tool_cancel`) or the interaction ends. */
  readonly signal: AbortSignal;
  readonly session: OmegaSonioxOmnioSession;
}

/**
 * A function tool: declared in `create`, run in this process when Omnio sends `tool_call`. The returned text is
 * sent as `result`; a thrown error's message is sent as `error`.
 */
export interface OmegaSonioxOmnioFunctionTool {
  readonly name: string;
  readonly description: string;
  /** The JSON Schema of the arguments. */
  readonly parameters: JsonObject;
  /** Soniox's `timeout_seconds`: how long Omnio waits for the result. Soniox's default is 60. */
  readonly timeoutSeconds?: number;
  run(args: JsonObject, context: OmegaSonioxOmnioToolContext): Promise<string> | string;
}

/**
 * - `client`: the application plays Omnio's audio and reports each output's position with `reportPosition`.
 * - `assume-heard`: nobody plays the audio (a text console, a test). The session reports each output as heard in
 *   full when its audio ends, or up to the cut when it is cancelled. Needs a raw output format (`pcm_s16le`,
 *   `pcm_f32le`, `mulaw` or `alaw`) to count seconds.
 */
export type OmegaSonioxOmnioPlayback = "client" | "assume-heard";

/** What `connectOmegaSonioxOmnioSession` takes. */
export interface OmegaSonioxOmnioSessionOptions {
  readonly apiKey: string;
  readonly create: OmegaSonioxOmnioCreateFields;
  readonly tools?: readonly OmegaSonioxOmnioFunctionTool[];
  readonly playback?: OmegaSonioxOmnioPlayback;
  /** Called with every JSON message from Soniox, including types this package does not know. */
  readonly onMessage?: (message: OmegaSonioxOmnioServerMessage) => void;
  readonly url?: string;
  readonly connectSocket?: OmegaSonioxOmnioSocketFactory;
}

/** Soniox's `interaction_ready`: the interaction id and the audio formats to use. */
export interface OmegaSonioxOmnioInteractionReady {
  readonly type: "interaction_ready";
  readonly interaction_id: string;
  readonly input_format: string;
  readonly input_sample_rate: number | null;
  readonly input_num_channels: number | null;
  readonly output_format: string;
  readonly output_sample_rate: number;
}

/** How the interaction ended: Soniox's `interaction_ended`, or `connection_closed` when the socket closed without one. */
export interface OmegaSonioxOmnioEnded {
  readonly reason: string;
  readonly message: string | null;
  /** The last `error` message Soniox sent, if any. */
  readonly error?: OmegaSonioxOmnioError;
}

/** Soniox's `error` message. */
export interface OmegaSonioxOmnioError {
  readonly type: "error";
  readonly error_code: number;
  readonly error_type: string;
  readonly error_message: string;
}

/** A JSON message from Soniox. `type` names it; the other fields are Soniox's, unchanged. */
export interface OmegaSonioxOmnioServerMessage extends JsonObject {
  readonly type: string;
}

/** An event for Omnio: something the user did (`user`) or something that happened elsewhere (`system`). */
export interface OmegaSonioxOmnioEvent {
  readonly source: "user" | "system";
  readonly content: string;
  readonly allowInterruptingUser?: boolean;
}

/** A live interaction. Each method sends one Soniox message; nothing is sent after the socket closes. */
export interface OmegaSonioxOmnioSession {
  readonly interactionId: string;
  readonly ready: OmegaSonioxOmnioInteractionReady;
  /** Resolves once, when the interaction has ended and the socket has closed. Never rejects. */
  readonly ended: Promise<OmegaSonioxOmnioEnded>;
  /** Sends one binary chunk of the user's audio, in the input format of `ready`. */
  sendAudio(chunk: Uint8Array): void;
  /** Sends typed input (`user_text`). Needs `typing_enabled: true`. */
  sendText(text: string): void;
  /** Sends an `event`. Needs `user_events_enabled` or `system_events_enabled` for its source. */
  sendEvent(event: OmegaSonioxOmnioEvent): void;
  /** Sets one named part of the application state; `null` clears it. */
  setState(name: string, content: string | null): void;
  /** Reports how many seconds of an output the user has heard. With `assume-heard` the session does this itself. */
  reportPosition(outputIndex: number, playedSeconds: number, done: boolean): void;
  /** Stops Omnio's current output (`stop_agent_output`); the interaction continues. */
  stopAgentOutput(): void;
  /** Adds a listener for every JSON message from Soniox; returns a function that removes it. */
  onMessage(listener: (message: OmegaSonioxOmnioServerMessage) => void): () => void;
  /** Sends `stop` and resolves with how the interaction ended. */
  stop(): Promise<OmegaSonioxOmnioEnded>;
}

const RAW_OUTPUT_BYTES_PER_SAMPLE: Readonly<Record<string, number>> = {
  pcm_s16le: 2,
  pcm_f32le: 4,
  mulaw: 1,
  alaw: 1,
};

/** The default socket factory: Node's global `WebSocket` with the key in the `Authorization` header. */
export const connectSonioxOmnioWebSocket: OmegaSonioxOmnioSocketFactory = (url, apiKey) => {
  // Node's WebSocket (undici) takes `headers` in its init object; the DOM type only knows `protocols`.
  const init = { headers: { Authorization: `Bearer ${apiKey}` } } as unknown as string[];
  const socket = new WebSocket(url, init);
  socket.binaryType = "arraybuffer";
  return socket as unknown as OmegaSonioxOmnioSocket;
};

/**
 * Connects, sends `create`, and resolves with the session once Soniox answers `interaction_ready`. Rejects when
 * Soniox answers `error` (for example `unauthenticated` or a failed validation) or closes the socket first.
 */
export function connectOmegaSonioxOmnioSession(
  options: OmegaSonioxOmnioSessionOptions,
): Promise<OmegaSonioxOmnioSession> {
  if (options.apiKey === "")
    return Promise.reject(new Error("Soniox Omnio: the API key is empty."));
  const tools = new Map<string, OmegaSonioxOmnioFunctionTool>();
  for (const tool of options.tools ?? []) {
    if (tools.has(tool.name))
      return Promise.reject(
        new Error(`Soniox Omnio: two function tools are named ${JSON.stringify(tool.name)}.`),
      );
    tools.set(tool.name, tool);
  }
  const playback = options.playback ?? "client";
  const socket = (options.connectSocket ?? connectSonioxOmnioWebSocket)(
    (Object.hasOwn(options, "url") ? options.url : undefined) ?? SONIOX_OMNIO_WEBSOCKET_URL,
    options.apiKey,
  );
  const listeners = new Set<(message: OmegaSonioxOmnioServerMessage) => void>();
  if (options.onMessage !== undefined) listeners.add(options.onMessage);
  const calls = new Map<string, AbortController>();
  const outputs = new Map<number, { bytes: number; done: boolean }>();
  let ready: OmegaSonioxOmnioInteractionReady | undefined;
  let session: OmegaSonioxOmnioSession | undefined;
  let endedMessage: { reason: string; message: string | null } | undefined;
  let lastError: OmegaSonioxOmnioError | undefined;
  let closed = false;
  let resolveEnded!: (ended: OmegaSonioxOmnioEnded) => void;
  const ended = new Promise<OmegaSonioxOmnioEnded>((resolve) => {
    resolveEnded = resolve;
  });

  const sendJson = (message: JsonObject): void => {
    if (!closed) socket.send(JSON.stringify(message));
  };
  const secondsOf = (bytes: number): number => {
    const width = RAW_OUTPUT_BYTES_PER_SAMPLE[ready?.output_format ?? ""] ?? 1;
    return bytes / width / (ready?.output_sample_rate ?? 1);
  };
  const reportHeard = (index: number): void => {
    const output = outputs.get(index);
    if (output === undefined || output.done) return;
    output.done = true;
    sendJson({
      type: "position",
      output_index: index,
      played_s: secondsOf(output.bytes),
      done: true,
    });
  };

  const runTool = async (callId: string, name: string, rawArguments: unknown): Promise<void> => {
    const tool = tools.get(name);
    const controller = new AbortController();
    calls.set(callId, controller);
    let answer: { result: string } | { error: string };
    try {
      if (tool === undefined)
        throw new Error(`No function tool named ${JSON.stringify(name)} runs in this session.`);
      const args =
        typeof rawArguments === "string" && rawArguments !== ""
          ? (JSON.parse(rawArguments) as unknown)
          : {};
      if (typeof args !== "object" || args === null || Array.isArray(args))
        throw new Error("The tool arguments are not a JSON object.");
      answer = {
        result: await tool.run(args as JsonObject, {
          callId,
          signal: controller.signal,
          session: session!,
        }),
      };
    } catch (error) {
      answer = { error: error instanceof Error ? error.message : String(error) };
    }
    // A cancelled call's late answer is dropped: Soniox has already ended the call as failed.
    if (calls.get(callId) !== controller || controller.signal.aborted) return;
    calls.delete(callId);
    sendJson({ type: "tool_result", call_id: callId, ...answer });
  };

  const handle = (message: OmegaSonioxOmnioServerMessage): void => {
    switch (message.type) {
      case "tool_call":
        void runTool(
          String(message.call_id),
          String(message.name),
          Object.hasOwn(message, "arguments") ? message.arguments : undefined,
        );
        break;
      case "tool_cancel": {
        const callId = String(message.call_id);
        calls.get(callId)?.abort(new Error("Soniox cancelled the tool call."));
        calls.delete(callId);
        break;
      }
      case "agent_output_start":
        outputs.set(Number(message.output_index), { bytes: 0, done: false });
        break;
      case "agent_output_audio": {
        const output = outputs.get(Number(message.output_index));
        if (output !== undefined && typeof message.audio === "string")
          output.bytes += Buffer.from(message.audio, "base64").byteLength;
        break;
      }
      case "agent_output_end":
      case "agent_output_cancel":
        if (playback === "assume-heard") reportHeard(Number(message.output_index));
        break;
      case "agent_output_heard":
        outputs.delete(Number(message.output_index));
        break;
      case "interaction_ended":
        endedMessage = {
          reason: String(message.reason),
          message: typeof message.message === "string" ? message.message : null,
        };
        break;
      case "error":
        lastError = message as unknown as OmegaSonioxOmnioError;
        break;
    }
    for (const listener of [...listeners]) listener(message);
  };

  return new Promise<OmegaSonioxOmnioSession>((resolveConnect, rejectConnect) => {
    socket.addEventListener("open", (() => {
      const toolDefinitions: JsonValue[] = [
        ...((options.create.tools as JsonValue[] | undefined) ?? []),
      ];
      for (const tool of tools.values()) {
        toolDefinitions.push({
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          ...(tool.timeoutSeconds !== undefined ? { timeout_seconds: tool.timeoutSeconds } : {}),
        });
      }
      sendJson({
        model: SONIOX_OMNIO_DEFAULT_MODEL,
        ...options.create,
        type: "create",
        tools: toolDefinitions,
      });
    }) as (event: never) => void);

    socket.addEventListener("message", ((event: { data: unknown }) => {
      if (typeof event.data !== "string") return; // Soniox sends audio as base64 inside JSON; ignore anything binary.
      let message: OmegaSonioxOmnioServerMessage;
      try {
        const parsed = JSON.parse(event.data) as unknown;
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          typeof (parsed as { type?: unknown }).type !== "string"
        )
          return;
        message = parsed as OmegaSonioxOmnioServerMessage;
      } catch {
        return;
      }
      if (ready === undefined) {
        if (message.type === "interaction_ready") {
          ready = message as unknown as OmegaSonioxOmnioInteractionReady;
          if (
            playback === "assume-heard" &&
            RAW_OUTPUT_BYTES_PER_SAMPLE[ready.output_format] === undefined
          ) {
            rejectConnect(
              new Error(
                `Soniox Omnio: playback "assume-heard" needs a raw output format, not ${ready.output_format}.`,
              ),
            );
            closed = true;
            socket.close(1000);
            return;
          }
          session = createSession(ready);
          resolveConnect(session);
        } else if (message.type === "error") {
          const error = message as unknown as OmegaSonioxOmnioError;
          lastError = error;
          rejectConnect(
            new Error(
              `Soniox Omnio refused the interaction: ${error.error_type} (${error.error_code}): ${error.error_message}`,
            ),
          );
        }
      }
      handle(message);
    }) as (event: never) => void);

    socket.addEventListener("close", ((event: { code?: number; reason?: string }) => {
      closed = true;
      for (const controller of calls.values())
        controller.abort(new Error("The interaction ended."));
      calls.clear();
      const final: OmegaSonioxOmnioEnded = {
        reason: endedMessage?.reason ?? "connection_closed",
        message:
          endedMessage?.message ??
          (event.reason !== undefined && event.reason !== "" ? event.reason : null),
        ...(lastError !== undefined ? { error: lastError } : {}),
      };
      resolveEnded(final);
      if (ready === undefined)
        rejectConnect(
          new Error(
            `Soniox Omnio closed the connection before the interaction was ready (code ${event.code ?? "unknown"}).`,
          ),
        );
    }) as (event: never) => void);

    // A failed connection is followed by `close`, which settles everything above.
    socket.addEventListener("error", (() => undefined) as (event: never) => void);
  });

  function createSession(readyMessage: OmegaSonioxOmnioInteractionReady): OmegaSonioxOmnioSession {
    return {
      interactionId: readyMessage.interaction_id,
      ready: readyMessage,
      ended,
      sendAudio(chunk) {
        if (!closed && chunk.byteLength > 0) socket.send(chunk);
      },
      sendText(text) {
        sendJson({ type: "user_text", text });
      },
      sendEvent(event) {
        sendJson({
          type: "event",
          source: event.source,
          content: event.content,
          ...(event.allowInterruptingUser === true ? { allow_interrupting_user: true } : {}),
        });
      },
      setState(name, content) {
        sendJson({ type: "state", name, content });
      },
      reportPosition(outputIndex, playedSeconds, done) {
        sendJson({ type: "position", output_index: outputIndex, played_s: playedSeconds, done });
      },
      stopAgentOutput() {
        sendJson({ type: "stop_agent_output" });
      },
      onMessage(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      stop() {
        sendJson({ type: "stop" });
        return ended;
      },
    };
  }
}
