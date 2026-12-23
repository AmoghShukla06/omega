import { readFile } from "node:fs/promises";
import {
  createBrowserWebRtcRealtimeTransportDescriptor,
  createRealtimeRoomTransportDescriptor,
  parseAgentSpec,
  type JsonObject,
  type JsonValue
} from "@omega/core";
import {
  getServerJson as getOmegaServerJson,
  parseSseJsonObject,
  postServerJson as postOmegaServerJson,
  type OmegaCliServerAuth
} from "./omega-server-client.js";
import { fetchOmegaServerOrExplain } from "./omega-server-unreachable.js";
import { SseDecoder, type SseEvent } from "./permission-watch.js";

export interface RealtimeCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly fetch?: typeof fetch;
}

type ServerAuth = OmegaCliServerAuth;

export async function realtimeCommand(
  args: readonly string[],
  io: RealtimeCommandIo = { stdout: process.stdout }
): Promise<number> {
  const command = args[0];
  if (!command || command === "help" || command === "--help") {
    printRealtimeHelp(io);
    return 0;
  }

  const rest = args.slice(1);
  if (command === "list" || command === "sessions") {
    return writeRealtimeResponse(await getServerJson(rest, "/realtime/sessions", io), rest, io);
  }
  if (command === "start") {
    return writeRealtimeResponse(await postServerJson(rest, "/realtime/sessions", await realtimeSessionStartBody(rest), io), rest, io);
  }

  const sessionId = rest[0];
  if (!sessionId) {
    throw new Error(`Usage: omega realtime ${command} <sessionId> --server <url>`);
  }
  const sessionArgs = rest.slice(1);
  const encodedSessionId = pathSegment(sessionId);

  if (command === "get") {
    return writeRealtimeResponse(await getServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}`, io), sessionArgs, io);
  }
  if (command === "events") {
    return writeRealtimeResponse(await getServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/events`, io), sessionArgs, io);
  }
  if (command === "replay") {
    return writeRealtimeResponse(await getServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/replay`, io), sessionArgs, io);
  }
  if (command === "input") {
    return writeRealtimeResponse(
      await postServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/input`, await realtimeInputBody(sessionArgs), io),
      sessionArgs,
      io
    );
  }
  if (command === "turn" || command === "commit") {
    return writeRealtimeResponse(
      await postServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/turn`, realtimeMetadataBody(sessionArgs), io),
      sessionArgs,
      io
    );
  }
  if (command === "signal") {
    return writeRealtimeResponse(
      await postServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/signal`, realtimeSignalBody(sessionArgs), io),
      sessionArgs,
      io
    );
  }
  if (command === "media-frame-speech-input" || command === "frame-speech") {
    const body = await realtimeMediaFrameSpeechInputBody(sessionArgs);
    if (hasFlag(sessionArgs, "--stream")) {
      return streamRealtimeMediaFrameSpeechInputResponse(
        sessionArgs,
        `/realtime/sessions/${encodedSessionId}/media-frame-speech-input`,
        body,
        io
      );
    }
    return writeRealtimeResponse(
      await postServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/media-frame-speech-input`, body, io),
      sessionArgs,
      io
    );
  }
  if (command === "stats" || command === "transport-stats") {
    return writeRealtimeResponse(
      await postServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/transport-stats`, await realtimeTransportStatsBody(sessionArgs), io),
      sessionArgs,
      io
    );
  }
  if (command === "interrupt") {
    return writeRealtimeResponse(
      await postServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/interrupt`, realtimeInterruptBody(sessionArgs), io),
      sessionArgs,
      io
    );
  }
  if (command === "close") {
    return writeRealtimeResponse(
      await postServerJson(sessionArgs, `/realtime/sessions/${encodedSessionId}/close`, realtimeCloseBody(sessionArgs), io),
      sessionArgs,
      io
    );
  }

  throw new Error(`Unknown realtime command: ${command}`);
}

async function realtimeSessionStartBody(args: readonly string[]): Promise<JsonObject> {
  const agentPath = valueAfter(args, "--agent") ?? valueAfter(args, "--spec");
  const metadata = jsonObjectArg(args, "--metadata-json") ?? await jsonObjectFileArg(args, "--metadata-file");
  const dispatch = jsonObjectArg(args, "--dispatch-json") ?? await jsonObjectFileArg(args, "--dispatch-file");
  const job = jsonObjectArg(args, "--job-json") ?? await jsonObjectFileArg(args, "--job-file");
  const transportStats = await transportStatsFromArgs(args, false);
  return cleanJsonObject({
    ...(agentPath !== undefined ? { agent: parseAgentSpec(JSON.parse(await readFile(agentPath, "utf8")) as unknown) } : {}),
    agentId: valueAfter(args, "--agent-id"),
    sessionId: valueAfter(args, "--session-id"),
    userId: valueAfter(args, "--user-id"),
    workspaceId: valueAfter(args, "--workspace-id"),
    recordingMode: valueAfter(args, "--recording-mode"),
    transport: await realtimeTransportFromArgs(args),
    turnHandling: jsonObjectArg(args, "--turn-handling-json") ?? await jsonObjectFileArg(args, "--turn-handling-file"),
    metadata,
    dispatch,
    job,
    ...(transportStats.length ? { transportStats } : {})
  });
}

async function realtimeInputBody(args: readonly string[]): Promise<JsonObject> {
  const metadata = jsonObjectArg(args, "--metadata-json") ?? await jsonObjectFileArg(args, "--metadata-file");
  const inputJson = valueAfter(args, "--input-json");
  const inputFile = valueAfter(args, "--input-file");
  const input = inputJson !== undefined
    ? JSON.parse(inputJson) as JsonValue
    : inputFile !== undefined
      ? JSON.parse(await readFile(inputFile, "utf8")) as JsonValue
      : valueAfter(args, "--text") ?? valueAfter(args, "--input");
  if (input === undefined) {
    throw new Error("Realtime input requires --text, --input, --input-json, or --input-file.");
  }
  return cleanJsonObject({
    input,
    source: valueAfter(args, "--source"),
    metadata
  });
}

function realtimeMetadataBody(args: readonly string[]): JsonObject {
  return cleanJsonObject({
    metadata: jsonObjectArg(args, "--metadata-json")
  });
}

function realtimeSignalBody(args: readonly string[]): JsonObject {
  const signal = jsonObjectArg(args, "--signal-json") ?? cleanJsonObject({
    kind: valueAfter(args, "--kind") ?? valueAfter(args, "--signal-kind"),
    timestampMs: numberArg(args, "--timestamp-ms"),
    source: valueAfter(args, "--source"),
    probability: numberArg(args, "--probability"),
    audioLevel: numberArg(args, "--audio-level"),
    text: valueAfter(args, "--text"),
    final: flagValue(args, "--final"),
    durationMs: numberArg(args, "--duration-ms"),
    metadata: jsonObjectArg(args, "--metadata-json")
  });
  return { signal };
}

async function realtimeMediaFrameSpeechInputBody(args: readonly string[]): Promise<JsonObject> {
  const frames = jsonValueArg(args, "--frames-json") ?? await jsonValueFileArg(args, "--frames-file");
  if (frames === undefined) {
    throw new Error("Realtime media-frame speech input requires --frames-json or --frames-file.");
  }
  return cleanJsonObject({
    frames,
    appendFrames: flagValue(args, "--append-frames"),
    decodeStringData: valueAfter(args, "--decode-string-data") ?? (hasFlag(args, "--base64") ? "base64" : undefined),
    activitySource: valueAfter(args, "--activity-source"),
    transcriptionSource: valueAfter(args, "--transcription-source"),
    timestampMs: numberArg(args, "--timestamp-ms"),
    timestampStepMs: numberArg(args, "--timestamp-step-ms"),
    maxBufferedFramesPerBranch: numberArg(args, "--max-buffered-frames-per-branch"),
    metadata: jsonObjectArg(args, "--metadata-json") ?? await jsonObjectFileArg(args, "--metadata-file"),
    transcribe: jsonObjectArg(args, "--transcribe-json") ?? await jsonObjectFileArg(args, "--transcribe-file")
  });
}

async function streamRealtimeMediaFrameSpeechInputResponse(
  args: readonly string[],
  pathname: string,
  body: JsonObject,
  io: RealtimeCommandIo
): Promise<number> {
  const auth = serverAuthFromArgs(args); // Resolve once so headers and masking use the same credential.
  const response = await fetchOmegaServerOrExplain(fetchForIo(io), serverUrlFromArgs(args), pathname, {
    method: "POST",
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
      ...auth.headers
    },
    body: JSON.stringify(maskServerPostBody(pathname, { ...body, stream: true }, serverAuthSecretValues(auth.headers)))
  });
  if (!response.ok || response.body === null) {
    throw new Error(`Omega realtime media-frame speech input stream failed with ${response.status}: ${await response.text()}`);
  }

  const decoder = new SseDecoder();
  const reader = response.body.getReader();
  const textDecoder = new TextDecoder();
  let sawResult = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      const decoded = chunk.done ? textDecoder.decode() : textDecoder.decode(chunk.value, { stream: true });
      const events = decoded ? decoder.push(decoded) : [];
      for (const event of events) {
        const data = parseSseJsonObject(event);
        if (data === undefined) {
          continue;
        }
        if (event.event === "realtime.media_frame_speech_input.error") {
          throw new Error(typeof data.message === "string" ? data.message : "Realtime media-frame speech input stream failed.");
        }
        if (event.event === "realtime.media_frame_speech_input.result") {
          sawResult = true;
        }
        writeRealtimeStreamEvent(event, data, args, io);
      }
      if (chunk.done) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!sawResult) {
    throw new Error("Realtime media-frame speech input stream ended without a result event.");
  }
  return 0;
}

async function realtimeTransportStatsBody(args: readonly string[]): Promise<JsonObject> {
  const stats = await transportStatsFromArgs(args, true);
  return cleanJsonObject({
    transportStats: stats,
    source: valueAfter(args, "--source"),
    metadata: jsonObjectArg(args, "--metadata-json") ?? await jsonObjectFileArg(args, "--metadata-file")
  });
}

function realtimeInterruptBody(args: readonly string[]): JsonObject {
  return cleanJsonObject({
    source: valueAfter(args, "--source"),
    reason: valueAfter(args, "--reason"),
    probability: numberArg(args, "--probability"),
    atOffsetMs: numberArg(args, "--at-offset-ms"),
    metadata: jsonObjectArg(args, "--metadata-json")
  });
}

function realtimeCloseBody(args: readonly string[]): JsonObject {
  return cleanJsonObject({
    reason: valueAfter(args, "--reason"),
    metadata: jsonObjectArg(args, "--metadata-json")
  });
}

async function realtimeTransportFromArgs(args: readonly string[]): Promise<JsonObject | undefined> {
  const transportJson = jsonObjectArg(args, "--transport-json");
  if (transportJson !== undefined) {
    return transportJson;
  }
  const transportFile = await jsonObjectFileArg(args, "--transport-file");
  if (transportFile !== undefined) {
    return transportFile;
  }
  const transport = valueAfter(args, "--transport");
  if (transport === "realtime-room" || transport === "room") {
    return createRealtimeRoomTransportDescriptor() as unknown as JsonObject;
  }
  if (transport === "browser-webrtc" || transport === "webrtc") {
    return createBrowserWebRtcRealtimeTransportDescriptor() as unknown as JsonObject;
  }
  return undefined;
}

async function transportStatsFromArgs(args: readonly string[], required: boolean): Promise<JsonObject[]> {
  const statsJson = valueAfter(args, "--stats-json") ?? valueAfter(args, "--transport-stats-json");
  const statsFile = valueAfter(args, "--stats-file") ?? valueAfter(args, "--transport-stats-file");
  if (statsJson !== undefined || statsFile !== undefined) {
    const parsed = statsJson !== undefined
      ? JSON.parse(statsJson) as unknown
      : JSON.parse(await readFile(statsFile!, "utf8")) as unknown;
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return values.map((item) => {
      if (!isJsonObject(item)) {
        throw new Error("Realtime transport stats must be JSON objects.");
      }
      return item;
    });
  }
  const stat = cleanJsonObject({
    id: valueAfter(args, "--stats-id") ?? valueAfter(args, "--id"),
    provider: valueAfter(args, "--provider"),
    participantId: valueAfter(args, "--participant-id"),
    participantIdentity: valueAfter(args, "--participant-identity"),
    trackId: valueAfter(args, "--track-id"),
    timestamp: valueAfter(args, "--timestamp"),
    timestampMs: numberArg(args, "--timestamp-ms"),
    latencyMs: numberArg(args, "--latency-ms"),
    jitterMs: numberArg(args, "--jitter-ms"),
    packetLoss: numberArg(args, "--packet-loss"),
    bitrateKbps: numberArg(args, "--bitrate-kbps"),
    audioLevel: numberArg(args, "--audio-level"),
    framesPerSecond: numberArg(args, "--fps") ?? numberArg(args, "--frames-per-second"),
    metadata: jsonObjectArg(args, "--stats-metadata-json")
  });
  if (Object.keys(stat).length > 0) {
    return [stat];
  }
  if (required) {
    throw new Error("Realtime stats requires --stats-json, --stats-file, or at least one stats field such as --latency-ms.");
  }
  return [];
}

async function getServerJson(args: readonly string[], pathname: string, io: RealtimeCommandIo): Promise<JsonObject> {
  return getOmegaServerJson(serverUrlFromArgs(args), pathname, serverAuthFromArgs(args), fetchForIo(io));
}

async function postServerJson(
  args: readonly string[],
  pathname: string,
  body: JsonObject,
  io: RealtimeCommandIo
): Promise<JsonObject> {
  return postOmegaServerJson(serverUrlFromArgs(args), pathname, body, serverAuthFromArgs(args), fetchForIo(io));
}

function writeRealtimeResponse(value: JsonObject, args: readonly string[], io: RealtimeCommandIo): number {
  if (hasFlag(args, "--json")) {
    writeOut(io, `${JSON.stringify(value, null, 2)}\n`);
    return 0;
  }
  const session = isJsonObject(value.realtimeSession) ? value.realtimeSession : undefined;
  const diagnostics = isJsonObject(value.diagnostics) ? value.diagnostics : undefined;
  const lines = [
    session !== undefined ? `Realtime session: ${String(session.sessionId)} (${String(session.status)})` : undefined,
    diagnostics !== undefined ? `Events: ${String(diagnostics.eventCount ?? 0)}, turns: ${String(diagnostics.turnCount ?? 0)}, signals: ${String(diagnostics.signalCount ?? 0)}` : undefined,
    diagnostics !== undefined ? `Transport stats: ${String(diagnostics.transportStatsSampleCount ?? 0)}` : undefined,
    value.event !== undefined && isJsonObject(value.event) ? `Event: ${String(value.event.kind)} ${String(value.event.id)}` : undefined,
    value.result !== undefined && isJsonObject(value.result) ? `Turn: ${String(value.result.turnId)} (${String(value.result.interrupted ? "interrupted" : "completed")})` : undefined,
    Array.isArray(value.realtimeSessions) ? `Realtime sessions: ${value.realtimeSessions.length}` : undefined
  ].filter((line): line is string => line !== undefined);
  writeOut(io, `${lines.length ? lines.join("\n") : JSON.stringify(value, null, 2)}\n`);
  return 0;
}

function writeRealtimeStreamEvent(event: SseEvent, data: JsonObject, args: readonly string[], io: RealtimeCommandIo): void {
  if (hasFlag(args, "--json")) {
    writeOut(io, `${JSON.stringify({
      ...(event.id !== undefined ? { id: event.id } : {}),
      event: event.event,
      data
    })}\n`);
    return;
  }
  writeOut(io, `${formatRealtimeStreamEvent(event.event, data)}\n`);
}

function formatRealtimeStreamEvent(event: string, data: JsonObject): string {
  if (event === "realtime.media_frame_speech_input.transcription_observation") {
    const transcript = typeof data.transcript === "string" ? data.transcript : "";
    const deltaCount = typeof data.deltaCount === "number" ? data.deltaCount : 0;
    return `transcription delta=${deltaCount}${transcript ? ` transcript="${transcript}"` : ""}`;
  }
  if (event === "realtime.media_frame_speech_input.activity_observation") {
    const observation = isJsonObject(data.observation) ? data.observation : undefined;
    const signal = observation !== undefined && isJsonObject(observation.signal) ? observation.signal : undefined;
    return `activity ${String(signal?.kind ?? "signal")}${signal?.timestampMs !== undefined ? ` t=${String(signal.timestampMs)}ms` : ""}`;
  }
  if (event === "realtime.media_frame_speech_input.completed") {
    const result = isJsonObject(data.result) ? data.result : undefined;
    return `completed${typeof result?.transcript === "string" ? ` transcript="${result.transcript}"` : ""}`;
  }
  if (event === "realtime.media_frame_speech_input.result") {
    const result = isJsonObject(data.result) ? data.result : undefined;
    return `result${typeof result?.transcript === "string" ? ` transcript="${result.transcript}"` : ""}`;
  }
  if (event === "realtime.media_frame_speech_input.started") {
    return `started provider=${String(data.speechProviderId ?? "")}`;
  }
  return event;
}

function serverUrlFromArgs(args: readonly string[]): string {
  const value = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (value === undefined) {
    throw new Error("Pass --server with the URL of a server that serves the realtime API (/realtime/sessions); no server in this open-source CLI serves it.");
  }
  return value.replace(/\/+$/, "");
}

function serverAuthFromArgs(args: readonly string[]): ServerAuth {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = process.env[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by --server-api-key-env.`);
  }
  return { enabled: true, headers: { authorization: `Bearer ${apiKey}` } };
}

function fetchForIo(io: RealtimeCommandIo): typeof fetch {
  return io.fetch ?? fetch;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function numberArg(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} must be a finite number.`);
  }
  return parsed;
}

function flagValue(args: readonly string[], flag: string): boolean | undefined {
  return hasFlag(args, flag) ? true : undefined;
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(value) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function jsonValueArg(args: readonly string[], flag: string): JsonValue | undefined {
  const value = valueAfter(args, flag);
  return value !== undefined ? JSON.parse(value) as JsonValue : undefined;
}

async function jsonObjectFileArg(args: readonly string[], flag: string): Promise<JsonObject | undefined> {
  const file = valueAfter(args, flag);
  if (file === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must point to a JSON object.`);
  }
  return parsed;
}

async function jsonValueFileArg(args: readonly string[], flag: string): Promise<JsonValue | undefined> {
  const file = valueAfter(args, flag);
  return file !== undefined ? JSON.parse(await readFile(file, "utf8")) as JsonValue : undefined;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeOut(io: RealtimeCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

/** What these commands need, in neutral words, ahead of the usage lines. */
export const REALTIME_SERVER_STATUS =
  "`omega realtime` is a client of the /realtime/sessions API of an Omega runtime server. No server in this open-source CLI serves that API: " +
  "`omega serve` serves a Studio project, not this API, and the hosted server is part of the hosted Future AGI product, not included in the open-source packages. Pass --server <url> of a running server.";

function printRealtimeHelp(io: RealtimeCommandIo): void {
  writeOut(io, `${REALTIME_SERVER_STATUS}

Usage:
  omega realtime list --server <url> [--json]
  omega realtime get <sessionId> --server <url> [--json]
  omega realtime events <sessionId> --server <url> [--json]
  omega realtime start --server <url> [--agent-id id|--agent omega.agent.json] [--session-id id] [--transport realtime-room|browser-webrtc] [--json]
  omega realtime input <sessionId> --server <url> --text "hello" [--source transport] [--json]
  omega realtime turn <sessionId> --server <url> [--metadata-json '{}'] [--json]
  omega realtime signal <sessionId> --server <url> --kind audio_level --audio-level 0.8 [--json]
  omega realtime media-frame-speech-input <sessionId> --server <url> --frames-file frames.json [--append-frames] [--base64] [--stream] [--json]
  omega realtime stats <sessionId> --server <url> --latency-ms 42 --packet-loss 0.01 [--provider omega-room] [--json]
  omega realtime replay <sessionId> --server <url> [--json]
  omega realtime interrupt <sessionId> --server <url> --reason "operator" [--json]
  omega realtime close <sessionId> --server <url> [--reason done] [--json]
`);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage } from "./environment-variable-name.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskServerPostBody, serverAuthSecretValues } from "./omega-server-client.js";
import { pathSegment } from "./path-segment.js";
