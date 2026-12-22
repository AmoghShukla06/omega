/**
 * The conformance kit module for cookbook 67, loaded by the realtime provider kit CLI:
 *
 *     node packages/realtime-adapter/dist/cli.js run examples/cookbook/67-realtime-room-agent/kit.mjs \
 *       --release-evidence-out realtime.evidence.json
 *
 * The CLI calls the default export with `{ args, cwd, env }` and runs the kit options it returns. The
 * room API key comes from the environment the CLI was started with. No model call happens: the kit
 * checks the provider, its credentials and its binding, runs one probe per capability and protocol the
 * provider declares, and never commits a turn.
 */
import {
  OmegaRuntime,
  ProviderRegistry,
  createEnvironmentOmegaSecretProvider,
  createRealtimeRoomDataChannelAdapter,
  encodeRealtimeDataChannelCommand
} from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { createOmegaRealtimeDataChannelProbe, createOmegaRealtimeMediaFrameProbe } from "@future-agi/omega-realtime-adapter";
import { FakeMicTrack, FakeRoom, createRoomProvider } from "./index.mjs";

// text: one text input sent over the data channel reaches the session (then is cleared again).
async function textProbe({ binding }) {
  const send = (command) => binding.adapter.handleData(encodeRealtimeDataChannelCommand(command), { participant: { identity: "caller" } });
  const replies = await send({ kind: "realtime.input.append", id: "kit-text", input: "is my order here?" });
  await send({ kind: "realtime.input.clear", id: "kit-text-clear" });
  const ack = replies.find((reply) => reply.kind === "realtime.command.ack" && reply.requestId === "kit-text");
  return { ok: ack?.result?.pendingInputCount === 1, summary: "a text input reached the session over the data channel" };
}

// audio: one frame from the caller's microphone. In this cookbook the microphone is fake: a real kit
// reads the first frame of a second subscription to the caller's track.
async function* callerMicrophone() {
  yield { kind: "audio", data: new TextEncoder().encode("is order 91 here yet"), mimeType: "audio/pcm" };
}

export default function roomProviderKit({ env }) {
  const provider = createRoomProvider();
  const model = scriptedModel({ id: "kit-no-calls", turns: [new Error("the conformance kit never runs a turn")] });
  const agent = { id: "support-desk", name: "Support desk", instructions: "Answer callers.", model: model.id };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return {
    provider: provider.adapter,
    secretProvider: createEnvironmentOmegaSecretProvider({ env }),
    bindingFactory: ({ credentialResolution }) =>
      provider.createBinding({
        adapter: createRealtimeRoomDataChannelAdapter({ room: new FakeRoom(), allowedParticipantIdentities: ["caller"], agent, runtime, sessionId: "conformance" }),
        credentialResolution,
        // Bind even when the key is missing, so the report can say which gate failed instead of throwing.
        credentialPolicy: { allowBlocked: true },
        // The caller's microphone track: the audio source the kit requires below.
        participants: [{ peer: { identity: "caller" }, tracks: [{ id: "caller-mic", track: new FakeMicTrack("caller-mic", "caller") }] }],
        statsPollers: [{ id: "room-stats", source: "room", sample: () => ({ id: "rtt", provider: "livekit-like", latencyMs: 42, jitterMs: 3, packetLoss: 0 }) }],
        interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
      }),
    requireReadyCredentials: true,
    // A room provider's kit wants one audio source, as the room, web and telephony kits do by default.
    requiredMediaSources: 1,
    requiredMediaKind: "audio",
    requiredStatsPollers: 1,
    requiredInterruptSinks: 1,
    // What this provider is held to: what it declares. The kit's interrupt is the evidence for
    // interruptionSignals; the other three capabilities and the protocol each have a probe.
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "text", "data", "interruptionSignals"],
    capabilityProbes: {
      audio: createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: callerMicrophone }),
      text: textProbe,
      data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
    },
    protocolProbes: { "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) }
  };
}
