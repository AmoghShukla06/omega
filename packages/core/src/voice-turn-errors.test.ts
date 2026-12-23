import { describe, expect, it } from "vitest";
import {
  createOmegaOpenAISpeechProvider, runOmegaVoiceTurn, streamOmegaVoiceTurn,
  type OmegaSpeechProvider, type OmegaVoiceTurnStreamEvent
} from "./index.js";

/** A stand-in speech provider that logs the order of its calls. */
function speech(log: string[], overrides: Partial<OmegaSpeechProvider> = {}): OmegaSpeechProvider {
  return {
    id: "stand-in",
    supports: ["audio", "text"],
    async transcribe() { log.push("stt"); return { text: "hello" }; },
    async synthesize({ text }) { log.push("tts"); return { audio: new TextEncoder().encode(text), format: "mp3", contentType: "audio/mpeg" }; },
    ...overrides
  };
}
const collect = async (iter: AsyncIterable<OmegaVoiceTurnStreamEvent>) => {
  const events: OmegaVoiceTurnStreamEvent[] = [];
  let error: unknown;
  try { for await (const e of iter) events.push(e); } catch (e) { error = e; }
  return { events, error };
};

describe("runOmegaVoiceTurn failure paths", () => {
  it("runs the three stages strictly in order and passes the transcript, not the audio, to the agent", async () => {
    const log: string[] = [];
    const result = await runOmegaVoiceTurn({ speech: speech(log), audio: new Uint8Array([1]), async run(t) { log.push(`run:${t}`); return `echo ${t}`; } });
    expect(log).toEqual(["stt", "run:hello", "tts"]);
    expect(new TextDecoder().decode(result.responseAudio)).toBe("echo hello");
  });

  it("an already-aborted signal calls nothing; a non-Error reason becomes 'Voice turn aborted.'", async () => {
    const log: string[] = [];
    const controller = new AbortController();
    controller.abort("because");
    await expect(runOmegaVoiceTurn({ speech: speech(log), audio: new Uint8Array(), signal: controller.signal, async run() { log.push("run"); return "x"; } })).rejects.toThrow("Voice turn aborted.");
    expect(log).toEqual([]);
  });

  it("an abort during transcription stops before the agent and the synthesis run", async () => {
    const log: string[] = [];
    const controller = new AbortController();
    const s = speech(log, { async transcribe() { log.push("stt"); controller.abort(new Error("hang up")); return { text: "x" }; } });
    await expect(runOmegaVoiceTurn({ speech: s, audio: new Uint8Array(), signal: controller.signal, async run() { log.push("run"); return "x"; } })).rejects.toThrow("hang up");
    expect(log).toEqual(["stt"]);
  });

  it("a transcription failure never reaches the agent; an agent failure never reaches the synthesis", async () => {
    const log: string[] = [];
    const sttDown = speech(log, { async transcribe() { throw new Error("stt down"); } });
    await expect(runOmegaVoiceTurn({ speech: sttDown, audio: new Uint8Array(), async run() { log.push("run"); return "x"; } })).rejects.toThrow("stt down");
    await expect(runOmegaVoiceTurn({ speech: speech(log), audio: new Uint8Array(), async run() { throw new Error("agent down"); } })).rejects.toThrow("agent down");
    expect(log).toEqual(["stt"]);
  });

  it("a synthesis failure rejects and no result is returned", async () => {
    const s = speech([], { async synthesize() { throw new Error("tts quota"); } });
    await expect(runOmegaVoiceTurn({ speech: s, audio: new Uint8Array(), async run() { return "x"; } })).rejects.toThrow("tts quota");
  });
});

describe("streamOmegaVoiceTurn failure paths", () => {
  it("emits exactly one terminal event, voice.turn.failed, then rethrows, and nothing follows it", async () => {
    const { events, error } = await collect(streamOmegaVoiceTurn({ speech: speech([]), audio: new Uint8Array(), async run() { throw new Error("agent down"); } }));
    expect(String(error)).toContain("agent down");
    expect(events.at(-1)).toEqual({ kind: "voice.turn.failed", error: "agent down" });
    expect(events.filter((e) => e.kind === "voice.turn.failed")).toHaveLength(1);
    expect(events.some((e) => e.kind === "voice.synthesis.started" || e.kind === "voice.turn.completed")).toBe(false);
  });

  it("a completed turn has no failed event and its stages arrive in order", async () => {
    const { events, error } = await collect(streamOmegaVoiceTurn({ speech: speech([]), audio: new Uint8Array(), async run() { return "ok"; } }));
    expect(error).toBeUndefined();
    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe("voice.turn.started");
    expect(kinds.at(-1)).toBe("voice.turn.completed");
    const order = ["voice.transcription.started", "voice.transcription.completed", "voice.response.started", "voice.response.completed", "voice.synthesis.started", "voice.synthesis.completed"];
    expect(order.map((k) => kinds.indexOf(k as never)).every((i) => i >= 0), "every stage is present").toBe(true);
    expect(order.map((k) => kinds.indexOf(k as never))).toEqual([...order.map((k) => kinds.indexOf(k as never))].sort((a, b) => a - b));
    expect(kinds).not.toContain("voice.turn.failed");
  });

  it("a provider without transcribeStream cannot take an audioStream and says so", async () => {
    const { events, error } = await collect(streamOmegaVoiceTurn({ speech: speech([]), audioStream: (async function* () { yield new Uint8Array([1]); })(), async run() { return "x"; } }));
    expect(String(error)).toContain("does not support streaming transcription");
    expect(events.at(-1)?.kind).toBe("voice.turn.failed");
  });

  it("a transcription stream that ends without a completion event, or a synthesis stream that does, fails the turn", async () => {
    const noDone = speech([], { async *transcribeStream() { yield { kind: "speech.transcription.delta" as const, textDelta: "he" }; } });
    expect(String((await collect(streamOmegaVoiceTurn({ speech: noDone, audio: new Uint8Array(), async run() { return "x"; } }))).error)).toContain("ended without a completion event");
    const noAudioDone = speech([], { async *synthesizeStream() { yield { kind: "speech.synthesis.audio_delta" as const, audio: new Uint8Array([1]), format: "mp3", contentType: "audio/mpeg" }; } });
    expect(String((await collect(streamOmegaVoiceTurn({ speech: noAudioDone, audio: new Uint8Array(), async run() { return "x"; } }))).error)).toContain("ended without a completion event");
  });

  it("an abort between transcription deltas stops the turn before the agent runs", async () => {
    const controller = new AbortController();
    let ran = false;
    const s = speech([], {
      async *transcribeStream() {
        yield { kind: "speech.transcription.delta" as const, textDelta: "a" };
        controller.abort(new Error("caller left"));
        yield { kind: "speech.transcription.delta" as const, textDelta: "b" };
      }
    });
    const { events, error } = await collect(streamOmegaVoiceTurn({ speech: s, audio: new Uint8Array(), signal: controller.signal, async run() { ran = true; return "x"; } }));
    expect(String(error)).toContain("caller left");
    expect(ran).toBe(false);
    expect(events.at(-1)).toEqual({ kind: "voice.turn.failed", error: "caller left" });
  });

  it("an abort between synthesis deltas stops the stream: no audio is forwarded after the hang-up", async () => {
    const controller = new AbortController();
    const delta = (n: number) => ({ kind: "speech.synthesis.audio_delta" as const, audio: new Uint8Array([n]), format: "mp3", contentType: "audio/mpeg" });
    const s = speech([], {
      async *synthesizeStream() { yield delta(1); controller.abort(new Error("caller hung up")); yield delta(2); yield delta(3); }
    });
    const { events, error } = await collect(streamOmegaVoiceTurn({ speech: s, audio: new Uint8Array(), signal: controller.signal, async run() { return "x"; } }));
    expect(String(error)).toContain("caller hung up");
    const audio = events.filter((e) => e.kind === "voice.synthesis.audio_delta");
    expect(audio).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: "voice.turn.failed", error: "caller hung up" });
  });

  it("model partials are forwarded before the failure when the agent dies mid-answer", async () => {
    const { events } = await collect(streamOmegaVoiceTurn({
      speech: speech([]), audio: new Uint8Array(),
      async run(_t, options) { await options.onModelStreamEvent?.({ kind: "model.stream.delta", content: "par" } as never); throw new Error("mid-answer"); }
    }));
    const kinds = events.map((e) => e.kind);
    expect(kinds.at(-1)).toBe("voice.turn.failed");
    const delta = events.find((e) => e.kind === "voice.response.delta");
    expect(delta).toMatchObject({ textDelta: "par" });
    expect(kinds.indexOf("voice.response.delta")).toBeLessThan(kinds.indexOf("voice.turn.failed"));
  });
});

describe("createOmegaOpenAISpeechProvider on bad responses", () => {
  const providerFor = (respond: () => Response | Promise<Response>) =>
    createOmegaOpenAISpeechProvider({ baseUrl: "https://x.test/v1", apiKey: "sk-secret-123", fetch: (async () => respond()) as unknown as typeof fetch });

  it("rejects a network failure, an error status and a non-JSON transcription body, never echoing the key", async () => {
    const attempts = [
      providerFor(() => { throw new Error("ECONNRESET"); }),
      providerFor(() => new Response("nope", { status: 500 })),
      providerFor(() => new Response("<html>", { status: 200 }))
    ];
    for (const p of attempts) {
      const error = await p.transcribe({ audio: new Uint8Array([1]) }).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain("sk-secret-123");
    }
  });

  it("a transcription body without text does not produce a turn that speaks 'undefined'", async () => {
    const p = providerFor(() => new Response(JSON.stringify({}), { status: 200 }));
    const out = await p.transcribe({ audio: new Uint8Array([1]) }).then((r) => r.text, () => "rejected");
    expect(out === "" || out === "rejected").toBe(true);
  });

  it("an error status on synthesis rejects", async () => {
    const p = providerFor(() => new Response("bad voice", { status: 400 }));
    await expect(p.synthesize({ text: "hi" })).rejects.toThrow();
  });
});

describe("createOmegaOpenAISpeechProvider when OpenAI refuses a speech model it is shutting down", () => {
  const refuse = (options: { baseUrl?: string; speechModel?: string; status?: number } = {}) =>
    createOmegaOpenAISpeechProvider({
      baseUrl: options.baseUrl ?? "https://api.openai.com/v1",
      ...(options.speechModel !== undefined ? { speechModel: options.speechModel } : {}),
      fetch: (async () => new Response("the reply body", { status: options.status ?? 404 })) as unknown as typeof fetch
    });
  const failure = (provider: ReturnType<typeof refuse>, model?: string) =>
    provider.synthesize({ text: "hi", ...(model !== undefined ? { model } : {}) }).then(() => "spoke", (error: unknown) => String(error));

  it.each([undefined, "gpt-4o-mini-tts-2025-12-15", "tts-1", "tts-1-hd"])("names the date and what to use instead (%s)", async (speechModel) => {
    const message = await failure(refuse(speechModel !== undefined ? { speechModel } : {}));
    expect(message).toContain("Speech provider openai-speech synthesize failed: 404 the reply body");
    expect(message).toContain(`stops serving ${speechModel ?? "gpt-4o-mini-tts"} on 2027-01-06`);
    expect(message).toContain("createOmegaGoogleSpeechProvider");
  });

  it.each([400, 410])("says it for a %s too, because OpenAI does not say which status a retired model gets", async (status) => {
    expect(await failure(refuse({ status }))).toContain(`synthesize failed: ${status} the reply body (OpenAI's own API stops serving`);
  });

  it("says it for a model named by the request, for a regional host, and in a streamed synthesis", async () => {
    expect(await failure(refuse({ speechModel: "my-own-model" }), "tts-1")).toContain("2027-01-06");
    expect(await failure(refuse({ baseUrl: "https://eu.api.openai.com/v1/" }))).toContain("2027-01-06");
    const stream = refuse().synthesizeStream!({ text: "hi" })[Symbol.asyncIterator]();
    await expect(stream.next()).rejects.toThrow(/synthesize failed: 404 the reply body.*2027-01-06/);
  });

  it.each([
    ["another server", { baseUrl: "https://speech.example.com/v1" }],
    ["a host that only looks like OpenAI's", { baseUrl: "https://api.openai.com.example.com/v1" }],
    ["another model", { speechModel: "my-own-model" }],
    ["a refused key", { status: 401 }],
    ["a key without access", { status: 403 }],
    ["a rate limit", { status: 429 }],
    ["a server error", { status: 500 }]
  ])("leaves the error as it was for %s", async (_name, options) => {
    const status = "status" in options ? options.status : 404;
    expect(await failure(refuse(options))).toBe(`Error: Speech provider openai-speech synthesize failed: ${status} the reply body`);
  });
});
