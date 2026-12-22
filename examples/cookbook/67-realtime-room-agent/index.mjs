/**
 * Cookbook 67: an agent in a realtime room, and a release gate on the room provider.
 *
 * A support agent joins a LiveKit-style room. Callers send it text over the room's data channel, and
 * it answers on the same channel after looking the order up with a tool. A caller can also speak: a
 * final audio frame on their microphone track commits a turn, and the runtime's speech provider turns
 * the audio into text before the model sees it. Then the room provider goes through its conformance
 * kit, and `omega release create` refuses a release whose realtime provider is not ready.
 *
 * Keyless by default: a fake room object stands in for the room SDK, a fake speech-to-text turns bytes into words, and
 * a scripted model plays the LLM. With OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex
 * AI) the data-channel turn (step 3) runs on that model: three model calls at most. Everything else stays scripted.
 *
 *     node examples/cookbook/67-realtime-room-agent/index.mjs
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createEnvironmentOmegaSecretProvider,
  createRealtimeRoomDataChannelAdapter,
  decodeRealtimeDataChannelOutgoingMessage,
  tool
} from "@future-agi/omega-core";
import { createOmegaRoomRealtimeProvider } from "@future-agi/omega-realtime-room-provider";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted, scriptedModel } from "@future-agi/omega-core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const TOPIC = "omega.realtime";

// 1. A stand-in for a room SDK object (LiveKit's Room has this shape). Omega uses only on(), off()
//    and localParticipant.publishData(bytes, options). `send` plays a participant writing to the data
//    channel; `published` keeps every message the agent wrote back, decoded.
export class FakeRoom {
  published = [];
  wire = [];
  listeners = new Map();
  localParticipant = {
    publishData: async (bytes, options) => {
      this.wire.push({ json: JSON.parse(decoder.decode(bytes)), options });
      this.published.push(decodeRealtimeDataChannelOutgoingMessage(bytes));
    }
  };
  on(event, listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(listener);
    return this;
  }
  off(event, listener) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
  async send(command, { from = "caller", topic = TOPIC } = {}) {
    const bytes = encoder.encode(JSON.stringify(command));
    for (const listener of this.listeners.get("dataReceived") ?? []) await listener(bytes, { identity: from }, undefined, topic);
  }
}

/** A caller's microphone track. `speak(words)` emits one final audio frame whose bytes are the words. */
export class FakeMicTrack {
  kind = "audio";
  mimeType = "audio/pcm";
  listeners = new Map();
  sequence = 0;
  constructor(id, participantIdentity) {
    this.id = id;
    this.participantIdentity = participantIdentity;
  }
  on(event, listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(listener);
    return this;
  }
  off(event, listener) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
  async speak(words) {
    this.sequence += 1;
    const frame = { data: encoder.encode(words), sequence: this.sequence, timestampMs: this.sequence * 20, durationMs: 20, final: true };
    for (const listener of this.listeners.get("frame") ?? []) await listener(frame);
  }
}

/** Speech-to-text stand-in: the "audio" is the UTF-8 bytes of the words. */
export const fakeSpeechToText = {
  id: "fake-stt",
  supports: ["audio", "text"],
  transcribe: async ({ audio }) => ({ text: decoder.decode(audio) }),
  synthesize: async ({ text }) => ({ audio: encoder.encode(text), format: "pcm", contentType: "audio/pcm" })
};

// 2. The agent and its runtime. The runtime holds the model, the order_status tool and a speech
//    provider, so an audio turn reaches the model as text. `lookups` records every tool call.
const ORDERS = { 88: { status: "packed", shipsOn: "tomorrow" }, 91: { status: "delivered" } };

export function createDeskRuntime({ model, lookups = [] }) {
  const tools = new ToolRegistry();
  tools.register(tool({
    name: "order_status",
    description: "Shipping status of one order, by order number.",
    inputSchema: { orderId: { type: "string" } },
    execute: ({ orderId }) => {
      const result = { orderId, ...(ORDERS[orderId] ?? { status: "not found" }) };
      lookups.push(result);
      return result;
    }
  }));
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools, speechProvider: fakeSpeechToText, maxTurns: 1 });
  const agent = {
    id: "support-desk",
    name: "Support desk",
    instructions: "You answer callers in a support room. Look orders up with order_status, then answer in one short sentence.",
    model: model.id,
    tools: ["order_status"]
  };
  return { runtime, agent, lookups };
}

// Scripted turns: look up the order number the caller said, then answer from the tool result.
const lastUserText = (request) => {
  const content = request.messages.findLast((message) => message.role === "user").content;
  return typeof content === "string" ? content : content.map((part) => part.text ?? "").join(" ");
};
export const ORDER_DESK_TURNS = [
  (request) => {
    const orderId = lastUserText(request).match(/\d+/)?.[0] ?? "unknown";
    return { content: "", toolCalls: [{ id: `call_${orderId}`, name: "order_status", arguments: { orderId } }] };
  },
  (request) => {
    const order = lastToolOutputs(request)[0].output;
    return `Order ${order.orderId} is ${order.status}${order.shipsOn ? ` and ships ${order.shipsOn}` : ""}.`;
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-room-desk", turns: ORDER_DESK_TURNS }, maxCalls: 3 });
}

// 3. The room agent. The adapter listens for "dataReceived" on the room, runs each command through a
//    realtime session, and publishes acks, session events and the turn result back on the same topic.
//    The client starts the session before its first append (see the README for why).
export async function runDataChannelTurn({ model = createModel(), room = new FakeRoom(), question = "Where is order 88?" } = {}) {
  const { runtime, agent, lookups } = createDeskRuntime({ model });
  const adapter = createRealtimeRoomDataChannelAdapter({ room, topic: TOPIC, allowedParticipantIdentities: ["caller"], agent, runtime, sessionId: "call-1", recordingMode: "content" });
  adapter.start();
  await room.send({ id: "c0", kind: "realtime.session.start" });
  await room.send({ id: "c1", kind: "realtime.input.append", input: question });
  await room.send({ id: "c2", kind: "realtime.turn.commit" });
  const result = room.published.find((message) => message.kind === "realtime.turn.result");
  return { room, adapter, model, lookups, answer: result?.result.output.content };
}

// 4. The room provider: describes the room vendor, resolves its API key from a secret provider, and
//    binds the adapter to participants' media tracks. A final audio frame on the caller's track
//    commits a turn. Binding refuses to start when the key is missing. It declares what this room
//    does and nothing more, a server-side agent that hears the caller's audio and answers in text on
//    the data channel: every capability left true is one the conformance kit must see work (kit.mjs
//    passes a probe for each), and the rest are declared false.
export function createRoomProvider() {
  return createOmegaRoomRealtimeProvider({
    id: "support-room",
    provider: "livekit-like",
    runtimes: ["server"],
    protocols: ["data-channel"],
    capabilities: {
      audio: true, text: true, data: true, interruptionSignals: true,
      video: false, duplex: false, browserClient: false, serverWorkers: false, telephony: false,
      recording: false, ingress: false, egress: false, handoff: false
    },
    credentials: [{ id: "apiKey", use: "api_key", reference: { name: "SUPPORT_ROOM_API_KEY" } }]
  });
}

export async function runSpokenTurn({ secrets, model = scriptedModel({ id: "scripted-room-desk", turns: ORDER_DESK_TURNS }) }) {
  const provider = createRoomProvider();
  const credentials = await provider.resolveCredentials(secrets);
  const room = new FakeRoom();
  const mic = new FakeMicTrack("caller-mic", "caller");
  const { runtime, agent, lookups } = createDeskRuntime({ model });
  const adapter = createRealtimeRoomDataChannelAdapter({ room, topic: TOPIC, allowedParticipantIdentities: ["caller"], agent, runtime, sessionId: "call-2" });
  const binding = provider.createBinding({
    adapter,
    credentialResolution: credentials,
    room: { id: "support-room-1", region: "iad" },
    participants: [{ peer: { identity: "caller" }, tracks: [{ id: "caller-mic", track: mic, commitOnFinalFrame: true }] }]
  });
  await mic.speak("is order 91 here yet");
  const result = room.published.find((message) => message.kind === "realtime.turn.result");
  return { credentials, binding, room, model, lookups, answer: result?.result.output.content };
}

// 5. Certify the provider and gate the release on it. The kit CLI runs kit.mjs (the same provider,
//    bound to a fake room) and writes release evidence; `omega release create` checks it with
//    --require-realtime-provider-ready, and `omega release promote` refuses a blocked release.
const KIT_BIN = join(REPO, "packages/realtime-adapter/dist/cli.js");
const OMEGA_BIN = join(REPO, "packages/cli/dist/index.js");

export function cliEnv(extra = {}) {
  const env = { ...process.env, HOME: tempDir("omega-cookbook-67-home-"), OMEGA_NO_UPDATE_CHECK: "1", ...extra };
  for (const name of ["OMEGA_LIVE_VERTEX", "GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "SUPPORT_ROOM_API_KEY"]) {
    if (!(name in extra)) delete env[name];
  }
  for (const name of Object.keys(env)) if (name.startsWith("OTEL_EXPORTER_OTLP")) delete env[name];
  return env;
}

function run(bin, args, { cwd, env }) {
  const child = spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  return { exit: child.status, stdout: child.stdout, stderr: child.stderr };
}

export function gateRelease({ roomApiKey, dir = tempDir("omega-cookbook-67-release-") } = {}) {
  copyFileSync(join(HERE, "omega.agent.json"), join(dir, "omega.agent.json"));
  const env = cliEnv(roomApiKey !== undefined ? { SUPPORT_ROOM_API_KEY: roomApiKey } : {});
  const kit = run(KIT_BIN, ["run", join(HERE, "kit.mjs"), "--release-evidence-out", "realtime.evidence.json", "--report-out", "realtime.report.json"], { cwd: dir, env });
  const create = run(OMEGA_BIN, [
    "release", "create", "--spec", "omega.agent.json", "--store", "releases.json",
    "--realtime-provider-conformance", "realtime.evidence.json", "--require-realtime-provider-ready", "--json"
  ], { cwd: dir, env });
  const release = create.stdout.length > 0 ? JSON.parse(create.stdout).release : undefined; // exit 1 when blocked
  const promote = release
    ? run(OMEGA_BIN, ["release", "promote", release.id, "--store", "releases.json", "--environment", "production"], { cwd: dir, env })
    : undefined;
  return {
    dir,
    kit,
    evidence: JSON.parse(readFileSync(join(dir, "realtime.evidence.json"), "utf8")),
    create,
    release,
    gate: release?.gates.find((gate) => gate.id === "realtime_provider"),
    promote
  };
}

if (isMain(import.meta.url)) {
  const text = await runDataChannelTurn();
  console.log(`data channel: caller asked "Where is order 88?"; agent answered "${text.answer}"`);
  console.log(`  tool order_status -> ${JSON.stringify(text.lookups)}; published: ${[...new Set(text.room.published.map((m) => m.kind))].join(", ")}`);

  const spoken = await runSpokenTurn({ secrets: createEnvironmentOmegaSecretProvider({ env: { SUPPORT_ROOM_API_KEY: "demo-room-key" } }) });
  console.log(`audio track: caller said "is order 91 here yet"; agent answered "${spoken.answer}" (credentials ${spoken.credentials.status})`);
  if (isLive()) console.log("  (this spoken turn and the release gate below stay scripted in a live run)");

  for (const [label, roomApiKey] of [["with the room key", "demo-room-key"], ["without the room key", undefined]]) {
    const gate = gateRelease({ roomApiKey });
    console.log(`release gate ${label}: kit exit ${gate.kit.exit} (${gate.evidence.status}); release ${gate.release.status}` +
      ` (realtime_provider ${gate.gate.status}); promote exit ${gate.promote.exit}`);
  }
}
