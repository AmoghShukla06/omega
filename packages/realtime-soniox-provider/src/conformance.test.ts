// The realtime provider conformance kit over the Omnio provider. Omnio runs the conversation itself, so there is no
// transport binding to an Omega session: the kit runs without one, and each capability and protocol the descriptor
// declares gets a probe that drives a session against a scripted stand-in for Omnio. Message shapes come from Soniox's
// WebSocket API reference (https://docs.soniox.com/api-reference/interactions/websocket-api). No network.
import { createEnvironmentOmegaSecretProvider } from "@omega/core";
import type { OmegaRealtimeConformanceProbe } from "@omega/realtime-adapter";
import { runOmegaRealtimeProviderConformanceKit } from "@omega/realtime-adapter";
import { describe, expect, it } from "vitest";

import { createOmegaSonioxOmnioProvider } from "./index.js";
import type {
  OmegaSonioxOmnioServerMessage,
  OmegaSonioxOmnioSession,
  OmegaSonioxOmnioSocket,
} from "./index.js";

const KEY = "test-key-not-real";
const READY = {
  type: "interaction_ready",
  interaction_id: "3f9d1c2e-7b0a-4f7e-9a51-2c64d0b8e1aa",
  input_format: "pcm_s16le",
  input_sample_rate: 16000,
  input_num_channels: 1,
  output_sample_rate: 24000,
  output_format: "pcm_s16le",
};

interface Script {
  readonly sent: Array<string | Uint8Array>;
  readonly authorization: string[];
}

/** A stand-in Omnio: ready on create; a spoken answer (0.5 s of audio) on typed text; a tool call on demand. */
function scriptedOmnio(script: Script) {
  return (_url: string, apiKey: string): OmegaSonioxOmnioSocket => {
    script.authorization.push(apiKey);
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const emit = (type: string, event: unknown) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    };
    const reply = (message: object) => emit("message", { data: JSON.stringify(message) });
    queueMicrotask(() => emit("open", {}));
    return {
      addEventListener: (type, listener) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener as (event: unknown) => void]);
      },
      close: () => emit("close", { code: 1000, reason: "" }),
      send: (data) => {
        script.sent.push(data);
        if (typeof data !== "string") return;
        const message = JSON.parse(data) as Record<string, unknown>;
        if (message.type === "create") queueMicrotask(() => reply(READY));
        if (message.type === "user_text" && message.text === "call the tool") {
          reply({
            type: "tool_call",
            call_id: "call_echo_1",
            name: "echo",
            arguments: '{"word":"ready"}',
          });
        } else if (message.type === "user_text") {
          reply({ type: "user_input", text: message.text, typed: true });
          reply({ type: "agent_output_start", output_index: 0 });
          reply({ type: "agent_output_text", output_index: 0, text: "Thursday at ten " });
          reply({
            type: "agent_output_audio",
            output_index: 0,
            audio: Buffer.alloc(24000).toString("base64"),
            timestamps: null,
          });
          reply({ type: "agent_output_text_end", output_index: 0, text: "Thursday at ten works." });
          reply({ type: "agent_output_end", output_index: 0 });
        }
        if (message.type === "stop_agent_output") {
          reply({ type: "agent_output_start", output_index: 1 });
          reply({
            type: "agent_output_audio",
            output_index: 1,
            audio: Buffer.alloc(12000).toString("base64"),
            timestamps: null,
          });
          reply({ type: "agent_output_cancel", output_index: 1, cause: "app" });
          reply({ type: "agent_output_heard", output_index: 1, text: "Thurs" });
        }
        if (message.type === "stop") {
          reply({ type: "interaction_ended", reason: "client_stop", message: null });
          emit("close", { code: 1000, reason: "" });
        }
        if (message.type === "event")
          reply({ type: "event_recorded", source: message.source, content: message.content });
      },
    };
  };
}

const jsonSent = (script: Script) =>
  script.sent
    .filter((d): d is string => typeof d === "string")
    .map((d) => JSON.parse(d) as Record<string, unknown>);

async function withSession(
  run: (
    session: OmegaSonioxOmnioSession,
    script: Script,
    heard: OmegaSonioxOmnioServerMessage[],
  ) => Promise<boolean> | boolean,
) {
  const script: Script = { sent: [], authorization: [] };
  const provider = createOmegaSonioxOmnioProvider({ connectSocket: scriptedOmnio(script) });
  const credentialResolution = await provider.resolveCredentials(
    createEnvironmentOmegaSecretProvider({ env: { SONIOX_API_KEY: KEY } }),
  );
  const heard: OmegaSonioxOmnioServerMessage[] = [];
  const session = await provider.connect({
    credentialResolution,
    playback: "assume-heard",
    create: {
      voice: "Emma",
      instructions: "Answer briefly.",
      typing_enabled: true,
      user_events_enabled: true,
    },
    tools: [
      {
        name: "echo",
        description: "Echo a word.",
        parameters: { type: "object", properties: {} },
        run: (args) => String(args.word),
      },
    ],
    onMessage: (message) => heard.push(message),
  });
  const ok = await run(session, script, heard);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { ok };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const probes: Record<string, OmegaRealtimeConformanceProbe> = {
  audio: async () =>
    withSession(async (session, script) => {
      session.sendAudio(new Uint8Array(3200));
      session.sendText("When is my cleaning?");
      await settle();
      const position = jsonSent(script).find((m) => m.type === "position");
      return (
        script.sent.some((d) => typeof d !== "string" && d.byteLength === 3200) &&
        position?.played_s === 0.5
      );
    }),
  text: async () =>
    withSession(async (session, script, heard) => {
      session.sendText("When is my cleaning?");
      await settle();
      return (
        jsonSent(script).some((m) => m.type === "user_text") &&
        heard.some((m) => m.type === "agent_output_text_end" && m.text === "Thursday at ten works.")
      );
    }),
  data: async () =>
    withSession(async (session, script, heard) => {
      session.setState("page", "Bookings");
      session.sendEvent({ source: "user", content: "User selected slot_42." });
      await settle();
      return (
        jsonSent(script).some((m) => m.type === "state" && m.name === "page") &&
        heard.some((m) => m.type === "event_recorded")
      );
    }),
  duplex: async () =>
    withSession(async (session, script, heard) => {
      session.sendAudio(new Uint8Array(640));
      session.sendText("When is my cleaning?");
      session.sendAudio(new Uint8Array(640));
      await settle();
      return (
        script.sent.filter((d) => typeof d !== "string").length === 2 &&
        heard.some((m) => m.type === "agent_output_audio")
      );
    }),
  interruptionSignals: async () =>
    withSession(async (session, script, heard) => {
      session.stopAgentOutput();
      await settle();
      const position = jsonSent(script).find((m) => m.type === "position" && m.output_index === 1);
      return (
        heard.some((m) => m.type === "agent_output_cancel" && m.cause === "app") &&
        position?.played_s === 0.25 &&
        position.done === true
      );
    }),
  serverWorkers: async () =>
    withSession(async (session, script) => {
      session.sendText("call the tool");
      await settle();
      return jsonSent(script).some(
        (m) => m.type === "tool_result" && m.call_id === "call_echo_1" && m.result === "ready",
      );
    }),
};

const websocketProbe: OmegaRealtimeConformanceProbe = async () =>
  withSession(async (session, script) => {
    const create = jsonSent(script)[0];
    const ended = session.stop();
    return (
      create?.type === "create" &&
      create.model === "omnio-v1" &&
      script.authorization[0] === KEY &&
      (await ended).reason === "client_stop"
    );
  });

describe("realtime provider conformance kit", () => {
  it("passes a probe for every declared capability and protocol, with no binding", async () => {
    const provider = createOmegaSonioxOmnioProvider();
    const result = await runOmegaRealtimeProviderConformanceKit({
      provider: provider.adapter,
      secretProvider: createEnvironmentOmegaSecretProvider({ env: { SONIOX_API_KEY: KEY } }),
      requireReadyCredentials: true,
      requiredProtocols: ["websocket"],
      requiredRuntimes: ["server"],
      requiredCapabilities: ["audio", "text", "data", "duplex", "interruptionSignals"],
      requiredMediaSources: 0,
      stats: false,
      interrupt: false,
      capabilityProbes: probes,
      protocolProbes: { websocket: websocketProbe },
      checkedAt: "2026-12-15T00:00:00.000Z",
    });
    // Every probe and descriptor gate passes. The three transport gates are skipped: there is no binding to an
    // Omega session, no transport stats poller and no interrupt sink, so the kit reports "passed with warnings".
    expect(result.report.gates.map((gate) => [gate.id, gate.status])).toEqual([
      ["descriptor_shape", "passed"],
      ["protocol_coverage", "passed"],
      ["runtime_coverage", "passed"],
      ["capability_coverage", "passed"],
      ["credential_readiness", "passed"],
      ["binding_present", "skipped"],
      ["transport_stats", "skipped"],
      ["interrupt_propagation", "skipped"],
      ["capability_probe:audio", "passed"],
      ["capability_probe:text", "passed"],
      ["capability_probe:data", "passed"],
      ["capability_probe:duplex", "passed"],
      ["capability_probe:serverWorkers", "passed"],
      ["capability_probe:interruptionSignals", "passed"],
      ["protocol_probe:websocket", "passed"],
      ["no_secret_values", "passed"],
    ]);
    expect(result.status).toBe("warning");
    // A kit run is "ready" only with every gate passed, so a provider with no transport binding is never ready.
    expect(result.ready).toBe(false);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});
