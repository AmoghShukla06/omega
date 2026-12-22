/**
 * Transport-level facts — and ONLY transport-level facts.
 *
 * A transport is a wire format. What it may claim is what the FORMAT can or cannot express, never
 * what a model behind it happens to accept. `gpt-4o` and `gpt-5.5` speak the same Responses wire and
 * disagree about `temperature`; if the transport claimed `temperature: yes` it would silently grant
 * that capability to every uncatalogued model on that wire, which is precisely the optimism the
 * 2026-07-24 outage punished. So:
 *
 *   GRANTED here: only the request MODES the format supports (`streaming` / `nonStreaming`), which
 *                 genuinely are properties of the wire, plus `store` and the output cap on Responses.
 *   FORBIDDEN here: fields the wire does not have at all (chat-completions has no `store`; the
 *                 Anthropic Messages API has no `seed`).
 *   EVERYTHING ELSE: left silent, so it resolves `unknown` until a model descriptor or the catalog
 *                 actually says something — and `unknown` omits.
 *
 * Kimi Code hardcodes `store: false` for every Responses call and a 128k `max_tokens` ceiling for
 * every chat-completions call inside the request builders, where no endpoint can ever opt out. Same
 * conservatism here, but as data with provenance and an escape.
 */
import type { ModelCapability, ModelCapabilityKey } from "./capabilities.js";
import type { TransportDescriptor, TransportKind } from "./descriptors.js";

const yes: ModelCapability = { value: "yes", source: "transport" };

function no(note: string): ModelCapability {
  return { value: "no", source: "transport", note };
}

type Claims = Partial<Readonly<Record<ModelCapabilityKey, ModelCapability>>>;

/** What each wire format can and cannot express. Sparse: silence means "not a transport fact". */
export const TRANSPORT_CAPABILITIES: Readonly<Record<TransportKind, Claims>> = Object.freeze({
  "chat-completions": {
    streaming: yes,
    nonStreaming: yes,
    serverSidePersistence: no("the chat-completions wire has no `store` field")
  },
  responses: {
    streaming: yes,
    nonStreaming: yes,
    // The Responses wire DOES carry `store`; whether a given endpoint accepts it is an endpoint fact.
    serverSidePersistence: yes,
    // It carries `max_output_tokens` too, for every model. The Codex endpoint refuses the field and says so itself.
    honorsMaxOutputTokens: yes
  },
  "anthropic-messages": {
    streaming: yes,
    nonStreaming: yes,
    seed: no("the Anthropic Messages API has no `seed` parameter"),
    serverSidePersistence: no("the Anthropic Messages API has no server-side response store")
  },
  "vertex-gemini-stream": {
    streaming: yes,
    nonStreaming: yes,
    serverSidePersistence: no("Vertex generateContent has no server-side response store")
  },
  echo: {
    streaming: yes,
    nonStreaming: yes,
    toolCalling: no("the echo provider never emits tool calls"),
    reasoning: no("the echo provider does not reason")
  }
});

export const TRANSPORT_DESCRIPTORS: Readonly<Record<TransportKind, TransportDescriptor>> =
  Object.freeze({
    "chat-completions": { kind: "chat-completions", label: "OpenAI-compatible chat completions" },
    responses: { kind: "responses", label: "OpenAI Responses" },
    "anthropic-messages": { kind: "anthropic-messages", label: "Anthropic Messages" },
    "vertex-gemini-stream": { kind: "vertex-gemini-stream", label: "Vertex Gemini streaming" },
    echo: { kind: "echo", label: "Echo (offline)" }
  });
