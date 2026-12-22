// The crew and Omnio against stand-ins: the model replies are replayed in OpenAI's wire format, and a stand-in socket
// answers in the message shapes of Soniox's WebSocket API reference. Nothing leaves the machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import type { OmegaSonioxOmnioSocket } from "@omega/realtime-soniox-provider";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./soniox-omnio.ts";

const NOTES = "- Vendor A: $0.10/min.\n- Vendor B: $0.12/min.";
const SENTENCE = "Vendor A costs less per minute than Vendor B.";

/** Plays Omnio: ready on create, a steer_omega_run call on typed text, each event recorded, an end on stop. */
function standInOmnio(log: Array<Record<string, unknown>>) {
  return (_url: string, _apiKey: string): OmegaSonioxOmnioSocket => {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const emit = (type: string, event: unknown) => {
      for (const l of listeners.get(type) ?? []) l(event);
    };
    const reply = (message: object) =>
      queueMicrotask(() => emit("message", { data: JSON.stringify(message) }));
    queueMicrotask(() => emit("open", {}));
    return {
      addEventListener: (type, listener) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener as (event: unknown) => void]);
      },
      close: () => emit("close", { code: 1000, reason: "" }),
      send: (data) => {
        if (typeof data !== "string") return;
        const message = JSON.parse(data) as Record<string, unknown>;
        log.push(message);
        if (message.type === "create") {
          reply({
            type: "interaction_ready",
            interaction_id: "3f9d1c2e-7b0a-4f7e-9a51-2c64d0b8e1aa",
            input_format: "pcm_s16le",
            input_sample_rate: 16000,
            input_num_channels: 1,
            output_sample_rate: 24000,
            output_format: "pcm_s16le",
          });
        } else if (message.type === "user_text") {
          reply({ type: "user_input", text: message.text, typed: true });
          reply({
            type: "tool_call",
            call_id: "call_steer_1",
            name: "steer_omega_run",
            arguments: JSON.stringify({ message: "Compare prices only, not company history." }),
          });
        } else if (message.type === "tool_result") {
          reply({
            type: "tool_result",
            call_id: message.call_id,
            status: "ok",
            output: message.result,
          });
        } else if (message.type === "event") {
          reply({ type: "event_recorded", source: message.source, content: message.content });
        } else if (message.type === "stop") {
          reply({ type: "interaction_ended", reason: "client_stop", message: null });
          queueMicrotask(() => queueMicrotask(() => emit("close", { code: 1000, reason: "" })));
        }
      },
    };
  };
}

test("a typed instruction reaches the running researcher at its next step", async () => {
  const previousKey = process.env.SONIOX_API_KEY;
  process.env.SONIOX_API_KEY = "test-key-not-real";
  const log: Array<Record<string, unknown>> = [];
  const exchanges = [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_01", name: "search_vendors", arguments: {} }],
    }),
    replyExchange(
      MODELS.openai,
      { id: "02", text: NOTES },
      {
        userIncludes: [
          "[steer from user via Soniox Omnio] Compare prices only, not company history.",
        ],
      },
    ),
    replyExchange(MODELS.openai, { id: "03", text: SENTENCE }),
  ];
  try {
    const { result } = await withReplay({ exchanges }, () => main(standInOmnio(log)));
    assert.equal(result.output, SENTENCE);
    assert.equal(result.research, NOTES);
    assert.equal(log.at(-1)?.type, "stop");
    const create = log.find((m) => m.type === "create")!;
    assert.deepEqual(
      (create.tools as Array<{ name: string }>).map((t) => t.name),
      ["list_omega_runs", "steer_omega_run"],
    );
    assert.equal(create.system_events_enabled, true);
    const toolResult = log.find((m) => m.type === "tool_result")!;
    assert.equal(toolResult.call_id, "call_steer_1");
    assert.match(String(toolResult.result), /"status":"queued".*"agent_id":"researcher"/);
    const event = log.find((m) => m.type === "event")!;
    assert.equal(event.source, "system");
    assert.match(
      String(event.content),
      /^Omega steer delivered: run \S+ \(Researcher\) read the message before model step 2, after tool search_vendors\.$/,
    );
    assert.deepEqual(
      result.heard.map((m) => m.type),
      ["tool_result", "event_recorded"],
    );
  } finally {
    if (previousKey === undefined) delete process.env.SONIOX_API_KEY;
    else process.env.SONIOX_API_KEY = previousKey;
  }
});
