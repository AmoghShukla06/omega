// Keyless test for cookbook 67. Run: node --test examples/cookbook/67-realtime-room-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { createEnvironmentOmegaSecretProvider, createRealtimeRoomDataChannelAdapter } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import {
  FakeRoom,
  ORDER_DESK_TURNS,
  TOPIC,
  createDeskRuntime,
  createModel,
  gateRelease,
  runDataChannelTurn,
  runSpokenTurn
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const ROOM_KEY = "room-key-that-must-not-leak";
const secretsWithKey = () => createEnvironmentOmegaSecretProvider({ env: { SUPPORT_ROOM_API_KEY: ROOM_KEY } });

test("a data-channel question runs one agent turn with a tool, and the answer is published on the same topic", async () => {
  const model = createModel();
  const { room, lookups, answer } = await runDataChannelTurn({ model });

  // The model was shown the caller's text and the tool, then the tool result; the tool ran once with the order number.
  assert.equal(model.calls, 2);
  assert.deepEqual(model.requests[0].messages.findLast((message) => message.role === "user").content, [
    { type: "text", text: "Where is order 88?" }
  ]);
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name), ["order_status"]);
  assert.deepEqual(lookups, [{ orderId: "88", status: "packed", shipsOn: "tomorrow" }]);
  assert.equal(answer, "Order 88 is packed and ships tomorrow.");

  // Every command got its ack or result, in order, and the result answers the commit.
  const replies = room.published.filter((message) => message.kind !== "realtime.event");
  assert.deepEqual(replies.map((message) => [message.kind, message.requestId]), [
    ["realtime.command.ack", "c0"],
    ["realtime.command.ack", "c1"],
    ["realtime.turn.result", "c2"]
  ]);
  const events = room.published.filter((message) => message.kind === "realtime.event").map((message) => message.event.kind);
  assert.deepEqual(events, [
    "realtime.session.started",
    "realtime.input.appended",
    "realtime.turn.committed",
    "realtime.response.started",
    // The scripted model has no stream(), so the runtime reports each of its two calls as synthetic
    // stream events; each is relayed as model_stream, and the answer's text also as a delta.
    "realtime.response.model_stream",
    "realtime.response.model_stream",
    "realtime.response.model_stream",
    "realtime.response.model_stream",
    "realtime.response.delta",
    "realtime.response.model_stream",
    "realtime.response.completed"
  ]);
  // recordingMode "content" puts the caller's text in the appended event.
  const appended = room.published.find((message) => message.event?.kind === "realtime.input.appended");
  assert.deepEqual(appended.event.data.part, { type: "text", text: "Where is order 88?" });
  assert.deepEqual(appended.event.data.metadata.transport.participant, { identity: "caller" });

  // On the wire each message is wrapped, and published reliably on the adapter's topic, to the caller only.
  for (const { json, options } of room.wire) {
    assert.equal(json.type, "omega.realtime.message");
    assert.equal(json.message.sessionId, "call-1");
    assert.deepEqual(options, { reliable: true, topic: TOPIC, destinationIdentities: ["caller"], destination_identities: ["caller"] });
  }
});

test("bad commands come back as typed errors, and other topics are ignored", async () => {
  const room = new FakeRoom();
  const { runtime, agent } = createDeskRuntime({ model: scriptedModel({ id: "scripted-room-desk", turns: ORDER_DESK_TURNS }) });
  createRealtimeRoomDataChannelAdapter({ room, topic: TOPIC, allowedParticipantIdentities: ["caller"], agent, runtime, sessionId: "call-3" }).start();

  await room.send({ id: "x1", kind: "realtime.dance" });
  assert.equal(room.published.at(-1).kind, "realtime.command.error");
  assert.equal(room.published.at(-1).requestId, "x1");
  assert.deepEqual(room.published.at(-1).error, {
    code: "invalid_realtime_data_channel_command",
    message: "Unsupported realtime data-channel command kind: realtime.dance."
  });

  await room.send({ id: "x2", kind: "realtime.turn.commit" });
  assert.equal(room.published.at(-1).error.code, "realtime_command_failed");
  assert.match(room.published.at(-1).error.message, /^Cannot commit an empty realtime turn for session call-3\.$/);

  const count = room.published.length;
  await room.send({ id: "x3", kind: "realtime.input.append", input: "Where is order 88?" }, { topic: "someone.elses.topic" });
  assert.equal(room.published.length, count);
});

test("an append and a commit that arrive together make one turn, on a cold session too", async () => {
  // A room SDK's event emitter does not wait for one listener call to finish before the next. On a cold
  // session the append starts the session, and the commit waits for that start and for the append.
  for (const warm of [false, true]) {
    const room = new FakeRoom();
    const model = scriptedModel({ id: "scripted-room-desk", turns: ORDER_DESK_TURNS });
    const { runtime, agent } = createDeskRuntime({ model });
    createRealtimeRoomDataChannelAdapter({ room, topic: TOPIC, allowedParticipantIdentities: ["caller"], agent, runtime, sessionId: "race" }).start();
    if (warm) await room.send({ id: "s", kind: "realtime.session.start" });
    await Promise.all([
      room.send({ id: "a", kind: "realtime.input.append", input: "Where is order 88?" }),
      room.send({ id: "c", kind: "realtime.turn.commit" })
    ]);
    const commitReply = room.published.find((message) => message.requestId === "c");
    assert.equal(commitReply.kind, "realtime.turn.result", `warm=${warm}`);
    assert.equal(model.calls, 2);
    assert.deepEqual(model.requests[0].messages.findLast((message) => message.role === "user").content, [{ type: "text", text: "Where is order 88?" }]);
    // The session started once, and its events are in call order.
    const events = room.published.filter((message) => message.event !== undefined).map((message) => message.event.kind);
    assert.equal(events.filter((kind) => kind === "realtime.session.started").length, 1);
    assert.deepEqual(events.slice(0, 3), ["realtime.session.started", "realtime.input.appended", "realtime.turn.committed"]);
  }
});

test("a final audio frame on the caller's track commits a turn, and the model sees the transcript, not audio", async () => {
  const { credentials, binding, room, model, lookups, answer } = await runSpokenTurn({ secrets: secretsWithKey() });

  assert.equal(credentials.status, "ready");
  assert.deepEqual(credentials.values, { apiKey: ROOM_KEY });
  assert.equal(binding.mediaSources.length, 1);

  assert.equal(model.calls, 2);
  assert.deepEqual(model.requests[0].messages.findLast((message) => message.role === "user").content, [
    { type: "text", text: "is order 91 here yet" }
  ]);
  assert.deepEqual(lookups, [{ orderId: "91", status: "delivered" }]);
  assert.equal(answer, "Order 91 is delivered.");

  // The session recorded an audio part (recordingMode defaults to "metadata": a summary, not the bytes).
  const appended = room.published.find((message) => message.event?.kind === "realtime.input.appended");
  assert.equal(appended.event.data.part.type, "audio");
  assert.equal(appended.event.data.part.mimeType, "audio/pcm");
  assert.equal(appended.event.data.part.data, undefined);
});

test("without the room API key the provider refuses to bind", async () => {
  await assert.rejects(
    runSpokenTurn({ secrets: createEnvironmentOmegaSecretProvider({ env: {} }) }),
    /Realtime room provider support-room cannot bind because credential readiness is blocked\./
  );
});

let ready;
let blocked;
before(() => {
  ready = gateRelease({ roomApiKey: ROOM_KEY });
  blocked = gateRelease({});
});

test("with the key, the kit passes, the release is ready and promotion succeeds", () => {
  assert.equal(ready.kit.exit, 0, ready.kit.stderr);
  assert.match(ready.kit.stdout, /^Realtime provider kit: passed$/m);
  assert.equal(ready.evidence.kind, "realtime_provider_conformance");
  assert.equal(ready.evidence.status, "passed");
  assert.equal(ready.evidence.passed, true);
  const report = JSON.parse(readFileSync(join(ready.dir, "realtime.report.json"), "utf8"));
  assert.deepEqual(report.gates.filter((gate) => gate.status !== "passed"), []);
  assert.ok(report.gates.some((gate) => gate.id === "credential_readiness"));
  assert.ok(report.gates.some((gate) => gate.id === "no_secret_values"));
  // Every capability and protocol the provider declares was exercised by a probe, not just declared.
  assert.deepEqual(report.gates.filter((gate) => gate.id.includes("_probe:")).map((gate) => gate.id), [
    "capability_probe:audio", "capability_probe:text", "capability_probe:data", "capability_probe:interruptionSignals", "protocol_probe:data-channel"
  ]);

  assert.equal(ready.create.exit, 0, ready.create.stderr);
  assert.equal(ready.release.status, "ready");
  assert.equal(ready.gate.status, "passed");
  assert.equal(ready.gate.required, true);
  assert.equal(ready.promote.exit, 0, ready.promote.stderr);
  assert.match(ready.promote.stdout, /^Omega release: promoted$/m);
});

test("the room key never reaches any file the kit or the release wrote", () => {
  for (const file of readdirSync(ready.dir)) {
    if (!file.endsWith(".json")) continue;
    assert.equal(readFileSync(join(ready.dir, file), "utf8").includes(ROOM_KEY), false, `${file} contains the room key`);
  }
});

test("without the key, the kit fails on credentials, the release is blocked, and promote exits 1", () => {
  assert.equal(blocked.kit.exit, 1);
  assert.match(blocked.kit.stdout, /^Realtime provider kit: failed$/m);
  assert.equal(blocked.evidence.status, "failed");
  const report = JSON.parse(readFileSync(join(blocked.dir, "realtime.report.json"), "utf8"));
  assert.deepEqual(report.gates.filter((gate) => gate.status === "failed").map((gate) => gate.id), ["credential_readiness"]);

  // `release create` records the release as blocked and exits 1; promotion refuses it too.
  assert.equal(blocked.create.exit, 1, blocked.create.stderr);
  assert.equal(blocked.release.status, "blocked");
  assert.equal(blocked.gate.status, "failed");
  assert.equal(blocked.promote.exit, 1);
  assert.match(blocked.promote.stdout, /^Promotion refused: rel_\w+ -> production$/m);
  assert.match(blocked.promote.stdout, /release\.not_ready/);
});

test("node examples/cookbook/67-realtime-room-agent/index.mjs prints both turns and both release gates", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^data channel: caller asked "Where is order 88\?"; agent answered "Order 88 is packed and ships tomorrow\."$/m);
  assert.match(run.stdout, /^audio track: caller said "is order 91 here yet"; agent answered "Order 91 is delivered\." \(credentials ready\)$/m);
  assert.match(run.stdout, /^release gate with the room key: kit exit 0 \(passed\); release ready \(realtime_provider passed\); promote exit 0$/m);
  assert.match(run.stdout, /^release gate without the room key: kit exit 1 \(failed\); release blocked \(realtime_provider failed\); promote exit 1$/m);
});
