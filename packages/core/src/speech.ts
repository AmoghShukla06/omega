import type { ContentPart, Modality, ModelStreamEvent, TraceSink } from "./types.js";
import { createId } from "./id.js";
import {
  createRealtimeLatencyGovernor,
  type LatencyDecision,
  type RealtimeLatencySlo,
  type VoiceStageSample
} from "./realtime-latency-governor.js";
import type { OmegaSpeechSegmentationOptions } from "./speech-text-segmenter.js";
import { COMPRESSED_REQUEST_MAX_BYTES, MP3_LIVE_BLOCK_BYTES, compressedStreamFamily, startsCompressedStream, stripId3v2, type CompressedStreamFamily } from "./speech-audio-parts.js";
import { segmentOmegaUtterances, type OmegaUtteranceSegmentationOptions } from "./speech-utterance-buffer.js";
import { streamVoiceTurnSentences } from "./voice-turn-sentences.js";

/**
 * Speech (STT/TTS) provider for Omega's multimodal runtime. Until now audio "failed closed":
 * the runtime computes unsupported modalities and throws because NO provider declared `audio`.
 * This is the first real audio provider — it declares audio support and wraps an
 * OpenAI-compatible audio API:
 *   - transcribe: POST <baseUrl>/audio/transcriptions (multipart) -> text   (STT)
 *   - synthesize: POST <baseUrl>/audio/speech (json) -> audio bytes          (TTS)
 *
 * It is transport-pure: the wire shaping is deterministic and unit-testable with a mock
 * `fetch` (no network), and a real round-trip (TTS text -> audio -> STT -> text) is proven by
 * `examples/real-speech-smoke.mjs`. This is the seam a future STT->LLM->TTS runtime turn plugs
 * into; the API key is read by callers from the environment and never logged.
 */
export type OmegaSpeechAudioInput = Uint8Array | ArrayBuffer | Blob;

/** One speech-to-text request for `OmegaSpeechProvider.transcribe`. */
export interface OmegaSpeechTranscribeInput {
  /** The recorded audio, as bytes or a `Blob`. */
  readonly audio: OmegaSpeechAudioInput;
  /** The file name sent with the audio; its extension can tell the service the format. The OpenAI-compatible provider uses `audio.wav` when absent. */
  readonly filename?: string;
  /** The audio's media type, used when `audio` is raw bytes. The OpenAI-compatible provider uses `audio/wav` when absent. */
  readonly mimeType?: string;
  /** The transcription model for this request. When absent, the provider's `transcribeModel`. */
  readonly model?: string;
  /** The spoken language, as an ISO-639-1 code such as `"en"`, to improve accuracy. When absent, the service detects it. */
  readonly language?: string;
  /** Text that guides the transcription, such as names or terms the audio contains. */
  readonly prompt?: string;
  /** Aborts the request when it fires. */
  readonly signal?: AbortSignal;
}

export interface OmegaSpeechTranscribeResult {
  readonly text: string;
  readonly raw?: unknown;
}

/** One text-to-speech request for `OmegaSpeechProvider.synthesize`. */
export interface OmegaSpeechSynthesizeInput {
  /** The text to speak. */
  readonly text: string;
  /** The speech model for this request. When absent, the provider's `speechModel`. */
  readonly model?: string;
  /** The voice for this request. When absent, the provider's `voice`. */
  readonly voice?: string;
  /** The audio format, such as `"mp3"`, `"opus"`, `"aac"`, `"flac"`, `"wav"` or `"pcm"`. The OpenAI-compatible provider uses `"mp3"` when absent. */
  readonly format?: string;
  /** The speaking speed, where 1 is normal. When absent, the service's default. */
  readonly speed?: number;
  /** Aborts the request when it fires. */
  readonly signal?: AbortSignal;
}

export interface OmegaSpeechSynthesizeResult {
  readonly audio: Uint8Array;
  readonly format: string;
  readonly contentType: string;
}

export type OmegaSpeechTranscribeStreamEvent =
  | {
      readonly kind: "speech.transcription.delta";
      readonly textDelta: string;
      readonly transcript?: string;
    }
  | {
      readonly kind: "speech.transcription.completed";
      readonly result: OmegaSpeechTranscribeResult;
    };

export interface OmegaSpeechTranscribeStreamInput extends Omit<OmegaSpeechTranscribeInput, "audio"> {
  readonly audio?: OmegaSpeechAudioInput;
  readonly audioStream?: AsyncIterable<OmegaSpeechAudioInput>;
}

export type OmegaStreamingTranscriptionSessionStatus = "idle" | "streaming" | "completed" | "aborted" | "failed";

export interface OmegaStreamingTranscriptionSessionInput {
  readonly speech: OmegaSpeechProvider;
  readonly audio?: OmegaSpeechAudioInput;
  readonly audioStream?: AsyncIterable<OmegaSpeechAudioInput>;
  readonly transcribe?: Omit<OmegaSpeechTranscribeStreamInput, "audio" | "audioStream">;
  readonly signal?: AbortSignal;
}

export interface OmegaStreamingTranscriptionSessionSnapshot {
  readonly speechProviderId: string;
  readonly status: OmegaStreamingTranscriptionSessionStatus;
  readonly transcript: string;
  readonly deltaCount: number;
  readonly eventCount: number;
  readonly completed: boolean;
  readonly error?: string;
}

export type OmegaSpeechSynthesizeStreamEvent =
  | {
      readonly kind: "speech.synthesis.audio_delta";
      readonly audio: Uint8Array;
      readonly format: string;
      readonly contentType: string;
    }
  | {
      readonly kind: "speech.synthesis.completed";
      readonly result: OmegaSpeechSynthesizeResult;
    };

/**
 * A speech-to-text and text-to-speech service. `runOmegaVoiceTurn` calls `transcribe` and
 * `synthesize`; `streamOmegaVoiceTurn` and streaming transcription sessions use the stream methods
 * when the provider has them.
 */
export interface OmegaSpeechProvider {
  /** The provider's id. Error messages and voice-turn events name it (`speechProviderId`). */
  readonly id: string;
  /** The modalities the provider handles, such as `["audio", "text"]`. Descriptive: the voice-turn functions do not read it. */
  readonly supports: readonly Modality[];
  /** Turns recorded audio into text in one request. */
  transcribe(input: OmegaSpeechTranscribeInput): Promise<OmegaSpeechTranscribeResult>;
  /** Turns text into audio in one request. */
  synthesize(input: OmegaSpeechSynthesizeInput): Promise<OmegaSpeechSynthesizeResult>;
  /**
   * Optional. Transcribes as audio arrives, yielding text deltas and then one completion event.
   * Without it, `streamOmegaVoiceTurn` falls back to `transcribe` when it has whole `audio`, and
   * fails with `does not support streaming transcription` when it has only an `audioStream`; a
   * streaming transcription session fails the same way. `createOmegaBufferedStreamingSpeechProvider`
   * adds a buffered one to a provider that lacks it.
   */
  transcribeStream?(input: OmegaSpeechTranscribeStreamInput): AsyncIterable<OmegaSpeechTranscribeStreamEvent>;
  /** Optional. Synthesizes in chunks, yielding audio deltas and then one completion event. Without it, `streamOmegaVoiceTurn` calls `synthesize` once per answer, or once per segment in sentence mode. */
  synthesizeStream?(input: OmegaSpeechSynthesizeInput): AsyncIterable<OmegaSpeechSynthesizeStreamEvent>;
}

/** Options for `createOmegaBufferedStreamingSpeechProvider`, which transcribes an audio stream chunk by chunk. */
export interface OmegaBufferedStreamingSpeechProviderOptions {
  /** The wrapped provider's id. Default: the inner provider's id with `-buffered-stream` appended. */
  readonly id?: string;
  /** Joins the chunk transcripts into the running and final transcript. Default: one space. */
  readonly separator?: string;
  /** Leaves out chunks whose transcript is empty after trimming. Default: `true`. */
  readonly skipEmpty?: boolean;
  /**
   * Joins consecutive chunks until they hold at least this many bytes, then transcribes them as one
   * request; what is left when the stream ends is sent as a last, shorter request. Unset (the
   * default), raw PCM, WAV and untyped chunks are one request each; chunks whose `mimeType` is
   * `audio/mpeg`, `audio/webm` or `audio/ogg` are joined into one request per stream (a new request
   * starts at a chunk that opens its own WebM or Ogg stream; MP3 joins throughout). Set
   * `minChunkBytes: 1` to send every chunk alone. Joining is byte concatenation, which is valid for raw
   * PCM and other headerless streams; chunks that each carry a WAV header cannot be joined this way.
   * For 16 kHz 16-bit mono PCM, 32,000 bytes is one second.
   */
  readonly minChunkBytes?: number;
  /**
   * Transcribes the stream once per utterance instead of once per chunk: chunks are buffered until
   * silence after speech (with `pcm`) or the end of the stream, then sent as one request, one WAV
   * file with `pcm`. Use it for a stream of small frames, such as 20 ms PCM from a microphone. It
   * cannot be combined with `minChunkBytes`.
   */
  readonly utterance?: OmegaUtteranceSegmentationOptions;
}

/** Options for `createOmegaOpenAISpeechProvider`, a speech provider for OpenAI-compatible audio endpoints. */
export interface OmegaOpenAISpeechProviderOptions {
  /** The provider id. */
  readonly id?: string;
  /** The API base URL; requests go to `<baseUrl>/audio/transcriptions` and `<baseUrl>/audio/speech`. */
  readonly baseUrl: string;
  /** The API key, sent as `Authorization: Bearer <apiKey>`. */
  readonly apiKey?: string;
  /** The transcription model used when a request names none. */
  readonly transcribeModel?: string;
  /** The speech model used when a request names none. OpenAI's own API stops serving the default on 2027-01-06. */
  readonly speechModel?: string;
  /**
   * The voice used when a request names none.
   *
   * @default "alloy"
   */
  readonly voice?: string;
  /** Extra HTTP headers sent on every request. */
  readonly defaultHeaders?: Record<string, string>;
  /** The `fetch` implementation to call the API with. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
}

const FORMAT_CONTENT_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm"
};

/**
 * Create a speech provider against an OpenAI-compatible audio API. `transcribeModel` defaults
 * to `whisper-1`, `speechModel` to `gpt-4o-mini-tts`, `voice` to `alloy`, synthesis `format` to
 * `mp3`. Pass `fetch` to unit-test the wire shaping without network.
 */
export function createOmegaOpenAISpeechProvider(options: OmegaOpenAISpeechProviderOptions): OmegaSpeechProvider {
  const id = options.id ?? "openai-speech";
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const fetchImpl = sameHostFetch(options.fetch ?? fetch);
  const transcribeModel = options.transcribeModel ?? "whisper-1";
  const speechModel = options.speechModel ?? "gpt-4o-mini-tts";
  const defaultVoice = options.voice ?? "alloy";

  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({
    ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
    ...(options.defaultHeaders ?? {}),
    ...extra
  });

  return {
    id,
    supports: ["audio", "text"],

    async transcribe(input: OmegaSpeechTranscribeInput): Promise<OmegaSpeechTranscribeResult> {
      throwIfAborted(input.signal);
      const mimeType = input.mimeType ?? "audio/wav";
      const filename = input.filename ?? "audio.wav";
      const blob = input.audio instanceof Blob ? input.audio : new Blob([input.audio as BlobPart], { type: mimeType });
      const form = new FormData();
      form.set("file", blob, filename);
      form.set("model", input.model ?? transcribeModel);
      if (input.language !== undefined) form.set("language", input.language);
      if (input.prompt !== undefined) form.set("prompt", input.prompt);

      const response = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: headers(),
        body: form,
        ...(input.signal !== undefined ? { signal: input.signal } : {})
      });
      if (!response.ok) {
        throw new Error(`Speech provider ${id} transcribe failed: ${response.status} ${await safeText(response)}`);
      }
      const raw = (await response.json()) as { text?: unknown };
      return { text: typeof raw.text === "string" ? raw.text : "", raw };
    },

    async synthesize(input: OmegaSpeechSynthesizeInput): Promise<OmegaSpeechSynthesizeResult> {
      throwIfAborted(input.signal);
      const format = input.format ?? "mp3";
      const body: Record<string, unknown> = {
        model: input.model ?? speechModel,
        input: input.text,
        voice: input.voice ?? defaultVoice,
        response_format: format
      };
      if (input.speed !== undefined) body.speed = input.speed;

      const response = await fetchImpl(`${baseUrl}/audio/speech`, {
        method: "POST",
        headers: headers({ "content-type": "application/json" }),
        body: JSON.stringify(body),
        ...(input.signal !== undefined ? { signal: input.signal } : {})
      });
      if (!response.ok) {
        throw new Error(`Speech provider ${id} synthesize failed: ${response.status} ${await safeText(response)}${openAiSpeechShutdownNote(baseUrl, input.model ?? speechModel, response.status)}`);
      }
      const buffer = await response.arrayBuffer();
      const contentType = response.headers.get("content-type") ?? FORMAT_CONTENT_TYPES[format] ?? "application/octet-stream";
      return { audio: new Uint8Array(buffer), format, contentType };
    },

    async *synthesizeStream(input: OmegaSpeechSynthesizeInput): AsyncIterable<OmegaSpeechSynthesizeStreamEvent> {
      throwIfAborted(input.signal);
      const format = input.format ?? "mp3";
      const body: Record<string, unknown> = {
        model: input.model ?? speechModel,
        input: input.text,
        voice: input.voice ?? defaultVoice,
        response_format: format
      };
      if (input.speed !== undefined) body.speed = input.speed;

      const response = await fetchImpl(`${baseUrl}/audio/speech`, {
        method: "POST",
        headers: headers({ "content-type": "application/json" }),
        body: JSON.stringify(body),
        ...(input.signal !== undefined ? { signal: input.signal } : {})
      });
      if (!response.ok) {
        throw new Error(`Speech provider ${id} synthesize failed: ${response.status} ${await safeText(response)}${openAiSpeechShutdownNote(baseUrl, input.model ?? speechModel, response.status)}`);
      }
      const contentType = response.headers.get("content-type") ?? FORMAT_CONTENT_TYPES[format] ?? "application/octet-stream";
      const chunks: Uint8Array[] = [];
      if (response.body === null) {
        const audio = new Uint8Array(await response.arrayBuffer());
        chunks.push(audio);
        if (audio.byteLength > 0) {
          yield { kind: "speech.synthesis.audio_delta", audio, format, contentType };
        }
      } else {
        for await (const audio of readReadableStreamChunks(response.body, input.signal)) {
          chunks.push(audio);
          yield { kind: "speech.synthesis.audio_delta", audio, format, contentType };
        }
      }
      yield {
        kind: "speech.synthesis.completed",
        result: {
          audio: concatUint8Arrays(chunks),
          format,
          contentType
        }
      };
    }
  };
}

export function createOmegaBufferedStreamingSpeechProvider(
  provider: OmegaSpeechProvider,
  options: OmegaBufferedStreamingSpeechProviderOptions = {}
): OmegaSpeechProvider {
  const separator = options.separator ?? " ";
  const skipEmpty = options.skipEmpty ?? true;
  const minChunkBytes = options.minChunkBytes;
  if (minChunkBytes !== undefined && (!Number.isSafeInteger(minChunkBytes) || minChunkBytes < 1)) {
    throw new RangeError(`createOmegaBufferedStreamingSpeechProvider: minChunkBytes must be a positive integer (got ${minChunkBytes}).`);
  }
  if (minChunkBytes !== undefined && options.utterance !== undefined) {
    throw new RangeError("createOmegaBufferedStreamingSpeechProvider: pass minChunkBytes or utterance, not both.");
  }
  const utterance = options.utterance;
  return {
    id: options.id ?? `${provider.id}-buffered-stream`,
    supports: provider.supports,
    transcribe: provider.transcribe.bind(provider),
    synthesize: provider.synthesize.bind(provider),
    ...(provider.synthesizeStream !== undefined ? { synthesizeStream: provider.synthesizeStream.bind(provider) } : {}),
    async *transcribeStream(input: OmegaSpeechTranscribeStreamInput): AsyncIterable<OmegaSpeechTranscribeStreamEvent> {
      if (input.audioStream === undefined && input.audio !== undefined && provider.transcribeStream !== undefined) {
        yield* provider.transcribeStream(input);
        return;
      }
      const transcriptParts: string[] = [];
      const family = compressedStreamFamily(input.mimeType);
      const requests = utterance !== undefined
        ? utteranceTranscribeInputs(input, utterance)
        : minChunkBytes === undefined && family !== undefined
          ? compressedStreamTranscribeInputs(input, family)
          : chunkTranscribeInputs(input, minChunkBytes);
      for await (const request of requests) {
        throwIfAborted(input.signal);
        const result = await provider.transcribe(request);
        throwIfAborted(input.signal);
        const textDelta = result.text.trim();
        if (skipEmpty && textDelta.length === 0) {
          continue;
        }
        transcriptParts.push(textDelta);
        yield {
          kind: "speech.transcription.delta",
          textDelta,
          transcript: transcriptParts.join(separator)
        };
      }
      yield {
        kind: "speech.transcription.completed",
        result: {
          text: transcriptParts.join(separator)
        }
      };
    }
  };
}

export class OmegaStreamingTranscriptionSession {
  readonly speech: OmegaSpeechProvider;

  private readonly input: OmegaStreamingTranscriptionSessionInput;
  private readonly abortController = new AbortController();
  private cleanupExternalAbort: (() => void) | undefined;
  private consumed = false;
  private statusValue: OmegaStreamingTranscriptionSessionStatus = "idle";
  private transcriptValue = "";
  private deltaCountValue = 0;
  private eventCountValue = 0;
  private resultValue: OmegaSpeechTranscribeResult | undefined;
  private errorMessage: string | undefined;

  constructor(input: OmegaStreamingTranscriptionSessionInput) {
    this.input = input;
    this.speech = input.speech;
    if (input.signal !== undefined) {
      if (input.signal.aborted) {
        this.abort(speechAbortError(input.signal.reason, "Streaming transcription session aborted."));
      } else {
        const onAbort = (): void => {
          this.abort(speechAbortError(input.signal?.reason, "Streaming transcription session aborted."));
        };
        input.signal.addEventListener("abort", onAbort, { once: true });
        this.cleanupExternalAbort = () => {
          input.signal?.removeEventListener("abort", onAbort);
        };
      }
    }
  }

  get status(): OmegaStreamingTranscriptionSessionStatus {
    return this.statusValue;
  }

  get transcript(): string {
    return this.transcriptValue;
  }

  get deltaCount(): number {
    return this.deltaCountValue;
  }

  get eventCount(): number {
    return this.eventCountValue;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  abort(reason: string | Error = "Streaming transcription session aborted."): void {
    if (this.statusValue === "completed" || this.statusValue === "failed" || this.statusValue === "aborted") {
      return;
    }
    const error = typeof reason === "string" ? new Error(reason) : reason;
    this.statusValue = "aborted";
    this.errorMessage = error.message;
    this.cleanupExternalAbort?.();
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(error);
    }
  }

  snapshot(): OmegaStreamingTranscriptionSessionSnapshot {
    return {
      speechProviderId: this.speech.id,
      status: this.statusValue,
      transcript: this.transcriptValue,
      deltaCount: this.deltaCountValue,
      eventCount: this.eventCountValue,
      completed: this.resultValue !== undefined,
      ...(this.errorMessage !== undefined ? { error: this.errorMessage } : {})
    };
  }

  async result(): Promise<OmegaSpeechTranscribeResult> {
    if (this.resultValue !== undefined) {
      return this.resultValue;
    }
    for await (const event of this.events()) {
      if (event.kind === "speech.transcription.completed") {
        return event.result;
      }
    }
    throw new Error(`Speech provider ${this.speech.id} transcription stream ended without a completion event.`);
  }

  async *events(): AsyncIterable<OmegaSpeechTranscribeStreamEvent> {
    if (this.consumed) {
      throw new Error(`Streaming transcription session for ${this.speech.id} can only be consumed once.`);
    }
    this.consumed = true;
    if (this.speech.transcribeStream === undefined) {
      this.statusValue = "failed";
      this.errorMessage = `Speech provider ${this.speech.id} does not support streaming transcription.`;
      this.cleanupExternalAbort?.();
      throw new Error(this.errorMessage);
    }

    this.statusValue = "streaming";
    try {
      throwIfAborted(this.abortController.signal);
      for await (const event of this.speech.transcribeStream(this.transcribeStreamInput())) {
        throwIfAborted(this.abortController.signal);
        this.eventCountValue += 1;
        if (event.kind === "speech.transcription.delta") {
          this.deltaCountValue += 1;
          this.transcriptValue = event.transcript ?? `${this.transcriptValue}${event.textDelta}`;
          yield event;
          continue;
        }

        this.resultValue = event.result;
        this.transcriptValue = event.result.text;
        this.statusValue = "completed";
        this.cleanupExternalAbort?.();
        yield event;
        return;
      }
      throw new Error(`Speech provider ${this.speech.id} transcription stream ended without a completion event.`);
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.errorMessage = normalized.message;
      this.statusValue = this.abortController.signal.aborted ? "aborted" : "failed";
      this.cleanupExternalAbort?.();
      throw normalized;
    } finally {
      if (this.statusValue === "streaming") {
        this.abort("Streaming transcription session closed before completion.");
      }
    }
  }

  private transcribeStreamInput(): OmegaSpeechTranscribeStreamInput {
    return {
      ...(this.input.audio !== undefined ? { audio: this.input.audio } : {}),
      ...(this.input.audioStream !== undefined ? { audioStream: this.input.audioStream } : {}),
      ...(this.input.transcribe ?? {}),
      signal: this.abortController.signal
    };
  }
}

export function createOmegaStreamingTranscriptionSession(
  input: OmegaStreamingTranscriptionSessionInput
): OmegaStreamingTranscriptionSession {
  return new OmegaStreamingTranscriptionSession(input);
}

/** Input to `runOmegaVoiceTurn`: one spoken turn, transcribed, answered and spoken back. */
export interface OmegaVoiceTurnInput {
  /** The speech provider that transcribes `audio` and synthesizes the answer. */
  readonly speech: OmegaSpeechProvider;
  /** Drives the agent/LLM on the transcribed text and returns the response text. */
  readonly run: (transcript: string, options: OmegaVoiceTurnRunOptions) => Promise<string>;
  /** The caller's recorded audio for this turn. */
  readonly audio: OmegaSpeechAudioInput;
  /** Transcription settings (model, language, prompt, file name, media type) passed to `speech.transcribe` with the audio. */
  readonly transcribe?: Omit<OmegaSpeechTranscribeInput, "audio">;
  /** Synthesis settings (model, voice, format, speed) passed to `speech.synthesize` with the response text. */
  readonly synthesize?: Omit<OmegaSpeechSynthesizeInput, "text">;
  /**
   * Aborts the turn. It is passed to the transcription, the `run` callback and the synthesis, and
   * checked between the stages; an aborted turn rejects with the signal's reason when that is an
   * `Error`, otherwise with `Error("Voice turn aborted.")`.
   */
  readonly signal?: AbortSignal;
  /**
   * Optional mouth-to-ear SLO.  When set the turn records per-stage elapsed time
   * (stt/llm/tts) and consults the latency governor after completion.  The
   * resulting `LatencyDecision` is surfaced on `OmegaVoiceTurnResult.latencyDecision`
   * and, if a `traceSink` is also provided, emitted as a `voice.latency.governed`
   * trace event.
   *
   * Default-OFF: when absent every existing code path is byte-identical.
   *
   * Read by {@link runOmegaVoiceTurn} and {@link streamOmegaVoiceTurn}; the streamed turn times each
   * stage from its start to its completion event.
   */
  readonly latencySlo?: RealtimeLatencySlo;
  /**
   * Monotonic clock used for per-stage timing.  Defaults to `Date.now`.
   * Inject a deterministic clock in tests.  Only consulted when `latencySlo` is set: it is read at
   * the start and the end of each stage (stt, llm, tts), six reads per turn.
   */
  readonly clock?: () => number;
  /**
   * Optional trace sink.  When provided together with `latencySlo`, a
   * `voice.latency.governed` event is recorded after the governor evaluates the turn.
   */
  readonly traceSink?: TraceSink;
  /**
   * The trace id the `voice.latency.governed` event is recorded under. Pass the agent run's trace id
   * so the event joins that run's trace. Default: a fresh id per turn that starts with `voice-turn`;
   * the `run` callback receives it as `options.traceId`, so the run can join it through `traceParent: { traceId, spanId, sampled }`.
   */
  readonly traceId?: string;
  /**
   * The run id the `voice.latency.governed` event is recorded under. Default: a fresh id per turn
   * that starts with `voice-turn`; the `run` callback receives it as `options.runId`.
   */
  readonly runId?: string;
}

/**
 * Input for {@link streamOmegaVoiceTurn}. It inherits `latencySlo`, `clock`, `traceSink`, `traceId`
 * and `runId` from {@link OmegaVoiceTurnInput}, and applies them as {@link runOmegaVoiceTurn} does:
 * each stage is timed from its `*.started` to its `*.completed` event, and the
 * `voice.turn.completed` result carries `latencyDecision` when `latencySlo` is set.
 */
export interface OmegaVoiceTurnStreamInput extends Omit<OmegaVoiceTurnInput, "audio" | "transcribe"> {
  readonly audio?: OmegaSpeechAudioInput;
  readonly audioStream?: AsyncIterable<OmegaSpeechAudioInput>;
  readonly transcribe?: Omit<OmegaSpeechTranscribeStreamInput, "audio" | "audioStream">;
  /**
   * When the answer is spoken. `response` waits for the whole answer and synthesizes it in one
   * request, as `runOmegaVoiceTurn` does. `sentence` cuts the model's streamed text into sentences
   * and synthesizes each one as soon as it is written, so the caller hears the first sentence while
   * the model is still writing; `clause` also cuts at commas, semicolons and colons. Pass
   * {@link OmegaSpeechSegmentationOptions} to tune the cut or supply your own.
   *
   * In `sentence` and `clause` mode each segment is its own synthesis request, so each segment's
   * audio is its own file: `pcm` and `mp3` deltas can be played back to back, but every `wav` or
   * `flac` delta carries its own header. Play those per `voice.synthesis.segment.completed`, or play
   * the joined file in `voice.synthesis.completed`.
   *
   * @default "response"
   */
  readonly synthesisSegmentation?: "sentence" | "clause" | "response" | OmegaSpeechSegmentationOptions;
  /**
   * How many segments may synthesize at once: the one whose audio is going out and the ones after
   * it. Audio still goes out in order. Read only when `synthesisSegmentation` is not `response`.
   *
   * @default 2
   */
  readonly synthesisConcurrency?: number;
}

export interface OmegaVoiceTurnRunOptions {
  readonly signal?: AbortSignal;
  /** The turn's trace id: the caller's `traceId`, or the turn's own fresh id. Join the run with `traceParent: { traceId, spanId, sampled }`. */
  readonly traceId?: string;
  /** The turn's run id (a label for the event; the runtime picks its own run id): the caller's `runId`, or a fresh id. */
  readonly runId?: string;
  readonly onModelStreamEvent?: (event: ModelStreamEvent) => Promise<void> | void;
}

export interface OmegaVoiceTurnResult {
  readonly transcript: string;
  readonly responseText: string;
  readonly responseAudio: Uint8Array;
  readonly audioFormat: string;
  readonly audioContentType: string;
  /**
   * Present only when `OmegaVoiceTurnInput.latencySlo` was set, on a {@link runOmegaVoiceTurn} or a
   * {@link streamOmegaVoiceTurn} call.
   * Contains the governor's verdict (PASS / DEGRADE / BREACH) plus the offending
   * stage and recommended model when the budget was exceeded.
   */
  readonly latencyDecision?: LatencyDecision;
}

export type OmegaVoiceTurnStreamEvent =
  | {
      readonly kind: "voice.turn.started";
      readonly speechProviderId: string;
    }
  | {
      readonly kind: "voice.transcription.started";
      readonly speechProviderId: string;
    }
  | {
      readonly kind: "voice.transcription.completed";
      readonly transcript: string;
    }
  | {
      readonly kind: "voice.transcription.delta";
      readonly textDelta: string;
      readonly transcript?: string;
    }
  | {
      readonly kind: "voice.response.started";
      readonly transcript: string;
    }
  | {
      readonly kind: "voice.response.model_event";
      readonly modelStreamEvent: ModelStreamEvent;
    }
  | {
      readonly kind: "voice.response.delta";
      readonly content: string | ContentPart[];
      readonly textDelta: string;
    }
  | {
      readonly kind: "voice.response.completed";
      readonly responseText: string;
    }
  | {
      readonly kind: "voice.synthesis.started";
      /**
       * The answer so far. In `response` mode that is the whole answer; in `sentence` or `clause`
       * mode synthesis starts while the model writes, so it is the text written up to the first segment.
       */
      readonly responseText: string;
    }
  | {
      readonly kind: "voice.synthesis.segment.started";
      /** The segment's position in the answer, from 0. */
      readonly segmentIndex: number;
      /** The text this segment speaks. */
      readonly text: string;
    }
  | {
      /**
       * A piece of the answer's audio. In `response` mode it comes only from a provider with
       * `synthesizeStream`. In `sentence` or `clause` mode a provider without it sends each segment's
       * whole file as one delta, so a `wav` or `flac` delta is a complete file with its own header.
       */
      readonly kind: "voice.synthesis.audio_delta";
      readonly audio: Uint8Array;
      readonly format: string;
      readonly contentType: string;
    }
  | {
      readonly kind: "voice.synthesis.segment.completed";
      readonly segmentIndex: number;
      readonly text: string;
      /** The segment's whole audio: one file for formats with a header, such as `wav`. */
      readonly audio: Uint8Array;
      readonly format: string;
      readonly contentType: string;
    }
  | {
      readonly kind: "voice.synthesis.completed";
      readonly audio: Uint8Array;
      readonly format: string;
      readonly contentType: string;
    }
  | {
      readonly kind: "voice.turn.completed";
      readonly result: OmegaVoiceTurnResult;
    }
  | {
      readonly kind: "voice.turn.failed";
      readonly error: string;
    };

/**
 * Evaluate a turn's stage samples against `input.latencySlo` and, when a `traceSink` is set, record a
 * `voice.latency.governed` event under `ids` (see {@link resolveVoiceTurnIds}). Shared
 * by {@link runOmegaVoiceTurn} and {@link streamOmegaVoiceTurn}, so both govern a turn the same way.
 */
function resolveVoiceTurnIds(input: Pick<OmegaVoiceTurnInput, "traceId" | "runId">): { readonly traceId: string; readonly runId: string } {
  return { traceId: input.traceId ?? createId("voice-turn"), runId: input.runId ?? createId("voice-turn") };
}

function governVoiceTurnLatency(
  input: Pick<OmegaVoiceTurnInput, "latencySlo" | "traceSink">,
  ids: { readonly traceId: string; readonly runId: string },
  samples: readonly VoiceStageSample[]
): LatencyDecision | undefined {
  if (input.latencySlo === undefined) {
    return undefined;
  }
  const latencyDecision = createRealtimeLatencyGovernor(input.latencySlo).evaluate([...samples]);
  if (input.traceSink !== undefined) {
    const traceData: Record<string, unknown> = {
      kind: latencyDecision.kind,
      totalMs: latencyDecision.totalMs,
      protocol: latencyDecision.protocol
    };
    if (latencyDecision.offendingStage !== undefined) {
      traceData.offendingStage = latencyDecision.offendingStage;
    }
    if (latencyDecision.offendingStageMs !== undefined) {
      traceData.offendingStageMs = latencyDecision.offendingStageMs;
    }
    if (latencyDecision.recommendedModel !== undefined) {
      traceData.recommendedModel = latencyDecision.recommendedModel;
    }
    input.traceSink.record({
      id: createId("voice.latency.governed"),
      traceId: ids.traceId,
      runId: ids.runId,
      kind: "voice.latency.governed",
      timestamp: new Date().toISOString(),
      data: traceData as import("./types.js").JsonObject
    });
  }
  return latencyDecision;
}

/**
 * Run a full agent voice turn: STT the input audio → drive the agent/LLM on the transcript →
 * TTS the response. Decoupled from any specific runtime via the `run` callback (e.g.
 * `(t) => omega.run(t).then(r => String(r.content))`), so the same loop works for the core
 * runtime, a delegated worker, or a realtime session. This is the STT→LLM→TTS seam the
 * multimodal runtime is built on; proven end-to-end by `examples/real-voice-turn.mjs`.
 */
export async function runOmegaVoiceTurn(input: OmegaVoiceTurnInput): Promise<OmegaVoiceTurnResult> {
  const ids = resolveVoiceTurnIds(input);
  const signalOption = input.signal !== undefined ? { signal: input.signal } : {};
  // Latency governor wiring — only active when latencySlo is provided (default-OFF).
  const governed = input.latencySlo !== undefined;
  const now = governed ? (input.clock ?? Date.now) : undefined;
  const samples: VoiceStageSample[] = [];

  throwIfAborted(input.signal);
  const sttStart = now?.();
  const stt = await input.speech.transcribe({ audio: input.audio, ...(input.transcribe ?? {}), ...signalOption });
  if (governed && sttStart !== undefined && now !== undefined) {
    samples.push({ stage: "stt", elapsedMs: now() - sttStart });
  }

  throwIfAborted(input.signal);
  const llmStart = now?.();
  const responseText = await input.run(stt.text, { ...signalOption, ...ids });
  if (governed && llmStart !== undefined && now !== undefined) {
    samples.push({ stage: "llm", elapsedMs: now() - llmStart });
  }

  throwIfAborted(input.signal);
  const ttsStart = now?.();
  const tts = await input.speech.synthesize({ text: responseText, ...(input.synthesize ?? {}), ...signalOption });
  if (governed && ttsStart !== undefined && now !== undefined) {
    samples.push({ stage: "tts", elapsedMs: now() - ttsStart });
  }

  // Evaluate the governor and optionally record a trace event.
  const latencyDecision = governed ? governVoiceTurnLatency(input, ids, samples) : undefined;

  const result: OmegaVoiceTurnResult = {
    transcript: stt.text,
    responseText,
    responseAudio: tts.audio,
    audioFormat: tts.format,
    audioContentType: tts.contentType
  };
  if (latencyDecision !== undefined) {
    return { ...result, latencyDecision };
  }
  return result;
}

/**
 * Stream a full voice turn as durable stage events. STT and TTS use the provider's
 * `transcribeStream` / `synthesizeStream` when it has them (yielding transcription and audio deltas)
 * and fall back to request/response `transcribe` / `synthesize` otherwise, while model/runtime
 * partials are forwarded live through `onModelStreamEvent` when the `run` callback supports
 * OmegaRuntime streaming.
 *
 * With `latencySlo` set the turn is governed as {@link runOmegaVoiceTurn} governs it: `clock` times
 * each stage from its `*.started` to its `*.completed` event, the completed result carries
 * `latencyDecision`, and `traceSink` gets a `voice.latency.governed` event.
 */
export async function* streamOmegaVoiceTurn(input: OmegaVoiceTurnStreamInput): AsyncIterable<OmegaVoiceTurnStreamEvent> {
  const ids = resolveVoiceTurnIds(input);
  const signalOption = input.signal !== undefined ? { signal: input.signal } : {};
  // Latency governor wiring — only active when latencySlo is provided (default-OFF).
  const now = input.latencySlo !== undefined ? (input.clock ?? Date.now) : undefined;
  const samples: VoiceStageSample[] = [];
  const segmentation = voiceTurnSegmentation(input.synthesisSegmentation);
  const concurrency = input.synthesisConcurrency ?? 2;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`streamOmegaVoiceTurn: synthesisConcurrency must be a positive integer (got ${concurrency}).`);
  }
  yield { kind: "voice.turn.started", speechProviderId: input.speech.id };
  try {
    throwIfAborted(input.signal);
    yield { kind: "voice.transcription.started", speechProviderId: input.speech.id };
    const sttStart = now?.();
    let stt: OmegaSpeechTranscribeResult | undefined;
    const transcribeInput = { ...(input.audio !== undefined ? { audio: input.audio } : {}), ...(input.audioStream !== undefined ? { audioStream: input.audioStream } : {}), ...(input.transcribe ?? {}), ...signalOption };
    if (input.speech.transcribeStream !== undefined) {
      for await (const event of input.speech.transcribeStream(transcribeInput)) {
        throwIfAborted(input.signal);
        if (event.kind === "speech.transcription.delta") {
          yield {
            kind: "voice.transcription.delta",
            textDelta: event.textDelta,
            ...(event.transcript !== undefined ? { transcript: event.transcript } : {})
          };
          continue;
        }
        stt = event.result;
      }
      if (stt === undefined) {
        throw new Error(`Speech provider ${input.speech.id} transcription stream ended without a completion event.`);
      }
    } else {
      if (transcribeInput.audio === undefined) {
        throw new Error(`Speech provider ${input.speech.id} does not support streaming transcription.`);
      }
      stt = await input.speech.transcribe(speechTranscribeInputForAudio(transcribeInput, transcribeInput.audio));
    }
    throwIfAborted(input.signal);
    if (now !== undefined && sttStart !== undefined) {
      samples.push({ stage: "stt", elapsedMs: now() - sttStart });
    }
    yield { kind: "voice.transcription.completed", transcript: stt.text };

    yield { kind: "voice.response.started", transcript: stt.text };
    const llmStart = now?.();
    if (segmentation !== "response") {
      const spoken = yield* streamVoiceTurnSentences({
        speech: input.speech,
        transcript: stt.text,
        run: input.run,
        ids,
        ...(input.synthesize !== undefined ? { synthesize: input.synthesize } : {}),
        ...signalOption,
        segmentation,
        concurrency,
        ...(now !== undefined ? { now } : {}),
        samples,
        ...(llmStart !== undefined ? { llmStart } : {}),
        modelEvents: voiceModelStreamEvents,
        textOf: (event) => (event.kind === "model.stream.delta" && event.content !== undefined ? modelStreamContentText(event.content) : undefined)
      });
      throwIfAborted(input.signal);
      yield { kind: "voice.synthesis.completed", audio: spoken.tts.audio, format: spoken.tts.format, contentType: spoken.tts.contentType };
      const latencyDecision = now !== undefined ? governVoiceTurnLatency(input, ids, samples) : undefined;
      yield {
        kind: "voice.turn.completed",
        result: {
          transcript: stt.text,
          responseText: spoken.responseText,
          responseAudio: spoken.tts.audio,
          audioFormat: spoken.tts.format,
          audioContentType: spoken.tts.contentType,
          ...(latencyDecision !== undefined ? { latencyDecision } : {})
        }
      };
      return;
    }
    const modelEvents = new VoiceModelStreamEventQueue();
    const runResult = input.run(stt.text, {
      ...signalOption,
      ...ids,
      onModelStreamEvent: (event) => {
        modelEvents.push(event);
      }
    }).then(
      (responseText) => ({ ok: true as const, responseText }),
      (error) => ({ ok: false as const, error })
    ).finally(() => {
      modelEvents.close();
    });

    for (;;) {
      const event = await modelEvents.next();
      if (event === undefined) {
        break;
      }
      yield* voiceModelStreamEvents(event);
    }
    const completed = await runResult;
    for (const event of modelEvents.drain()) {
      yield* voiceModelStreamEvents(event);
    }
    if (!completed.ok) {
      throw completed.error;
    }
    const responseText = completed.responseText;

    throwIfAborted(input.signal);
    if (now !== undefined && llmStart !== undefined) {
      samples.push({ stage: "llm", elapsedMs: now() - llmStart });
    }
    yield { kind: "voice.response.completed", responseText };
    yield { kind: "voice.synthesis.started", responseText };
    const ttsStart = now?.();
    let tts: OmegaSpeechSynthesizeResult | undefined;
    const synthesizeInput = { text: responseText, ...(input.synthesize ?? {}), ...signalOption };
    if (input.speech.synthesizeStream !== undefined) {
      for await (const event of input.speech.synthesizeStream(synthesizeInput)) {
        throwIfAborted(input.signal);
        if (event.kind === "speech.synthesis.audio_delta") {
          yield {
            kind: "voice.synthesis.audio_delta",
            audio: event.audio,
            format: event.format,
            contentType: event.contentType
          };
          continue;
        }
        tts = event.result;
      }
      if (tts === undefined) {
        throw new Error(`Speech provider ${input.speech.id} synthesis stream ended without a completion event.`);
      }
    } else {
      tts = await input.speech.synthesize(synthesizeInput);
    }
    throwIfAborted(input.signal);
    if (now !== undefined && ttsStart !== undefined) {
      samples.push({ stage: "tts", elapsedMs: now() - ttsStart });
    }
    yield {
      kind: "voice.synthesis.completed",
      audio: tts.audio,
      format: tts.format,
      contentType: tts.contentType
    };
    const latencyDecision = now !== undefined ? governVoiceTurnLatency(input, ids, samples) : undefined;
    const result: OmegaVoiceTurnResult = {
      transcript: stt.text,
      responseText,
      responseAudio: tts.audio,
      audioFormat: tts.format,
      audioContentType: tts.contentType,
      ...(latencyDecision !== undefined ? { latencyDecision } : {})
    };
    yield { kind: "voice.turn.completed", result };
  } catch (error) {
    yield {
      kind: "voice.turn.failed",
      error: error instanceof Error ? error.message : String(error)
    };
    throw error;
  }
}

function voiceTurnSegmentation(
  value: OmegaVoiceTurnStreamInput["synthesisSegmentation"]
): "response" | OmegaSpeechSegmentationOptions {
  if (value === undefined || value === "response") return "response";
  if (value === "sentence") return { boundary: "sentence" };
  if (value === "clause") return { boundary: "clause" };
  return value;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Voice turn aborted.");
  }
}

function speechAbortError(reason: unknown, fallback: string): Error {
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(typeof reason === "string" && reason.length > 0 ? reason : fallback);
}

function* voiceModelStreamEvents(event: ModelStreamEvent): Iterable<OmegaVoiceTurnStreamEvent> {
  yield {
    kind: "voice.response.model_event",
    modelStreamEvent: event
  };
  if (event.kind === "model.stream.delta" && event.content !== undefined) {
    yield {
      kind: "voice.response.delta",
      content: event.content,
      textDelta: modelStreamContentText(event.content)
    };
  }
}

function modelStreamContentText(content: string | ContentPart[]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .filter((part): part is Extract<ContentPart, { readonly type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("");
}

class VoiceModelStreamEventQueue {
  private readonly queued: ModelStreamEvent[] = [];
  private readonly waiters: Array<(event: ModelStreamEvent | undefined) => void> = [];
  private closed = false;

  push(event: ModelStreamEvent): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(event);
      return;
    }
    this.queued.push(event);
  }

  next(): Promise<ModelStreamEvent | undefined> {
    const event = this.queued.shift();
    if (event !== undefined) {
      return Promise.resolve(event);
    }
    if (this.closed) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  drain(): ModelStreamEvent[] {
    return this.queued.splice(0);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter(undefined);
    }
  }
}

async function* readReadableStreamChunks(stream: ReadableStream<Uint8Array>, signal: AbortSignal | undefined): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      throwIfAborted(signal);
      const read = await reader.read();
      throwIfAborted(signal);
      if (read.done) {
        break;
      }
      if (read.value.byteLength > 0) {
        yield read.value;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** One transcription request per chunk, or per joined block of at least `minChunkBytes`. */
async function* chunkTranscribeInputs(input: OmegaSpeechTranscribeStreamInput, minChunkBytes: number | undefined): AsyncIterable<OmegaSpeechTranscribeInput> {
  const chunks = minChunkBytes === undefined
    ? speechTranscribeAudioChunks(input)
    : joinSpeechAudioChunks(speechTranscribeAudioChunks(input), minChunkBytes);
  for await (const audio of chunks) {
    yield speechTranscribeInputForAudio(input, audio);
  }
}

/** One request per compressed stream: MP3 joins throughout; WebM and Ogg split where a chunk opens its own stream. */
async function* compressedStreamTranscribeInputs(input: OmegaSpeechTranscribeStreamInput, family: CompressedStreamFamily): AsyncIterable<OmegaSpeechTranscribeInput> {
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  for await (const chunk of speechTranscribeAudioChunks(input)) {
    const bytes = await speechAudioBytes(chunk);
    // A chunk that opens its own stream, or would take the request past the size cap, starts a new request.
    if (pending.length > 0 && (startsCompressedStream(family, bytes) || pendingBytes + bytes.byteLength > COMPRESSED_REQUEST_MAX_BYTES)) {
      yield speechTranscribeInputForAudio(input, concatUint8Arrays(pending));
      pending = [];
      pendingBytes = 0;
    }
    const piece = pending.length > 0 && family === "mpeg" ? stripId3v2(bytes) : bytes;
    pending.push(piece);
    pendingBytes += piece.byteLength;
    // MP3 frames need no container header, so a live stream sends a block as it fills and its partials are not held to the end.
    if (family === "mpeg" && pendingBytes >= MP3_LIVE_BLOCK_BYTES) {
      yield speechTranscribeInputForAudio(input, concatUint8Arrays(pending));
      pending = [];
      pendingBytes = 0;
    }
  }
  if (pending.length > 0) yield speechTranscribeInputForAudio(input, concatUint8Arrays(pending));
}

/** One transcription request per utterance; with `pcm` each is a WAV file, so its name and type are the WAV file's. */
async function* utteranceTranscribeInputs(
  input: OmegaSpeechTranscribeStreamInput,
  options: OmegaUtteranceSegmentationOptions
): AsyncIterable<OmegaSpeechTranscribeInput> {
  const own = {
    ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
    ...(input.filename !== undefined ? { filename: input.filename } : {})
  };
  for await (const utterance of segmentOmegaUtterances(speechTranscribeAudioChunks(input), options, own)) {
    yield {
      ...speechTranscribeInputForAudio(input, utterance.audio),
      ...(utterance.mimeType !== undefined ? { mimeType: utterance.mimeType } : {}),
      ...(utterance.filename !== undefined ? { filename: utterance.filename } : {})
    };
  }
}

/** Concatenate consecutive chunks into byte blocks of at least `minBytes`; the remainder is yielded last. */
async function* joinSpeechAudioChunks(
  chunks: AsyncIterable<OmegaSpeechAudioInput>,
  minBytes: number
): AsyncIterable<Uint8Array> {
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  for await (const chunk of chunks) {
    const bytes = await speechAudioBytes(chunk);
    pending.push(bytes);
    pendingBytes += bytes.byteLength;
    if (pendingBytes >= minBytes) {
      yield concatUint8Arrays(pending);
      pending = [];
      pendingBytes = 0;
    }
  }
  if (pendingBytes > 0) {
    yield concatUint8Arrays(pending);
  }
}

async function speechAudioBytes(audio: OmegaSpeechAudioInput): Promise<Uint8Array> {
  if (audio instanceof Uint8Array) return audio;
  if (audio instanceof ArrayBuffer) return new Uint8Array(audio);
  return new Uint8Array(await audio.arrayBuffer());
}

async function* speechTranscribeAudioChunks(input: OmegaSpeechTranscribeStreamInput): AsyncIterable<OmegaSpeechAudioInput> {
  if (input.audioStream !== undefined) {
    for await (const audio of input.audioStream) {
      throwIfAborted(input.signal);
      yield audio;
    }
    return;
  }
  if (input.audio !== undefined) {
    yield input.audio;
    return;
  }
  throw new Error("Streaming transcription requires audio or audioStream.");
}

function speechTranscribeInputForAudio(input: OmegaSpeechTranscribeStreamInput, audio: OmegaSpeechAudioInput): OmegaSpeechTranscribeInput {
  return {
    audio,
    ...(input.filename !== undefined ? { filename: input.filename } : {}),
    ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.language !== undefined ? { language: input.language } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {})
  };
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "<unreadable>";
  }
}
import { sameHostFetch } from "./same-host-fetch.js";

/** The speech models OpenAI's own API stops serving on 2027-01-06 (https://developers.openai.com/api/docs/deprecations, read 2026-12-23). */
const OPENAI_SPEECH_MODELS_ENDING = /^(?:tts-1|tts-1-hd|gpt-4o-mini-tts(?:-\d{4}-\d{2}-\d{2})?)$/;

/**
 * What to add to a refused speech request that OpenAI's own API may have refused because the model is gone. The sentence is
 * true before and after that day, so it needs no clock and no match on the reply's text; the status and body stay in the error.
 */
function openAiSpeechShutdownNote(baseUrl: string, model: string, status: number): string {
  if ((status !== 400 && status !== 404 && status !== 410) || !OPENAI_SPEECH_MODELS_ENDING.test(model) || !isOpenAiHost(baseUrl)) return "";
  return ` (OpenAI's own API stops serving ${model} on 2027-01-06, and its replacement works only on the Realtime API, which this provider does not use. ` +
    "To keep speaking, set baseUrl and speechModel to another OpenAI-compatible speech server, or use createOmegaGoogleSpeechProvider.)";
}

/** Whether `baseUrl` is OpenAI's own API, regional hosts such as `eu.api.openai.com` included. */
function isOpenAiHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "api.openai.com" || host.endsWith(".api.openai.com");
  } catch {
    return false;
  }
}
