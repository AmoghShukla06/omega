import type {
  OmegaSpeechAudioInput,
  OmegaSpeechProvider,
  OmegaSpeechSynthesizeInput,
  OmegaSpeechSynthesizeResult,
  OmegaSpeechSynthesizeStreamEvent,
  OmegaSpeechTranscribeInput,
  OmegaSpeechTranscribeResult
} from "./speech.js";
import { redactSecretsInText } from "./secret-redaction.js";
import { createServiceAccountTokenSource, type ServiceAccount } from "./vertex-auth.js";

/** Options for `createOmegaGoogleSpeechProvider`, a speech provider for Google Cloud Text-to-Speech and Speech-to-Text. */
export interface OmegaGoogleSpeechProviderOptions {
  /**
   * The provider id.
   *
   * @default "google-speech"
   */
  readonly id?: string;
  /** The service-account key the access token is minted from. Pass this or `tokenSource`. */
  readonly serviceAccount?: ServiceAccount;
  /** Returns an access token for each request. Pass this or `serviceAccount`; it wins when both are given. */
  readonly tokenSource?: () => Promise<string>;
  /** The Google Cloud project that is billed, sent as the `x-goog-user-project` header. */
  readonly project: string;
  /**
   * The Cloud Text-to-Speech voice used when a request names none. Its locale prefix sets the language code.
   *
   * @default "en-US-Chirp3-HD-Charon"
   */
  readonly voice?: string;
  /**
   * The language code for speech-to-text when a request names none.
   *
   * @default "en-US"
   */
  readonly languageCode?: string;
  /** The speech-to-text model, sent as `config.model`, used when a request names none. When absent, Google's default. */
  readonly transcribeModel?: string;
  /**
   * The sample rate, in hertz, of raw PCM audio whose media type carries no `rate` parameter.
   *
   * @default 16000
   */
  readonly pcmSampleRateHertz?: number;
  /**
   * The sample rate, in hertz, sent for Ogg Opus and WebM Opus audio.
   *
   * @default 48000
   */
  readonly opusSampleRateHertz?: number;
  /** The `fetch` implementation to call the APIs with. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
}

const TTS_URL = "https://texttospeech.googleapis.com/v1/text:synthesize";
const STT_URL = "https://speech.googleapis.com/v1/speech:recognize";
const DEFAULT_VOICE = "en-US-Chirp3-HD-Charon";
/** Google Text-to-Speech `speakingRate` bounds. */
const MIN_SPEAKING_RATE = 0.25;
const MAX_SPEAKING_RATE = 2;

const SYNTHESIS_FORMATS: Record<string, { encoding: string; format: string; contentType: string }> = {
  mp3: { encoding: "MP3", format: "mp3", contentType: "audio/mpeg" },
  wav: { encoding: "LINEAR16", format: "wav", contentType: "audio/wav" },
  opus: { encoding: "OGG_OPUS", format: "opus", contentType: "audio/ogg" },
  ogg: { encoding: "OGG_OPUS", format: "ogg", contentType: "audio/ogg" },
  pcm: { encoding: "PCM", format: "pcm", contentType: "audio/pcm" }
};

const EXTENSION_TYPES: Record<string, string> = {
  wav: "audio/wav",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  webm: "audio/webm",
  pcm: "audio/pcm",
  mp3: "audio/mpeg"
};

/** The locale prefix of a Cloud TTS voice name, such as `fr-FR` of `fr-FR-Chirp3-HD-Puck`; `en-US` when it has none. */
function localeOf(voice: string): string {
  const [language, region] = voice.split("-");
  const languageOk = language !== undefined && language.length >= 2 && language.length <= 3 && language === language.toLowerCase();
  const regionOk = region !== undefined && region.length === 2 && region === region.toUpperCase();
  return languageOk && regionOk ? `${language}-${region}` : "en-US";
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Speech request aborted.");
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "<unreadable>";
  }
}

const ERROR_BODY_LIMIT = 500;

/** Reads an error body, screens it for the access token and secret shapes, then cuts it to 500 characters. */
async function screenedErrorBody(response: Response, accessToken: string): Promise<string> {
  const text = await safeText(response);
  const screened = accessToken.length < 8 ? "[body withheld]" : redactSecretsInText(text, { values: [accessToken] });
  return screened.length > ERROR_BODY_LIMIT ? `${screened.slice(0, ERROR_BODY_LIMIT)} [truncated]` : screened;
}

async function audioBytes(audio: OmegaSpeechAudioInput): Promise<Uint8Array> {
  if (audio instanceof Blob) return new Uint8Array(await audio.arrayBuffer());
  return audio instanceof Uint8Array ? audio : new Uint8Array(audio);
}

function mediaTypeOf(input: OmegaSpeechTranscribeInput): string {
  if (input.mimeType !== undefined && input.mimeType !== "") return input.mimeType;
  if (input.audio instanceof Blob && input.audio.type !== "") return input.audio.type;
  const name = input.filename ?? "";
  const dot = name.lastIndexOf(".");
  const byExtension = dot === -1 ? undefined : EXTENSION_TYPES[name.slice(dot + 1).toLowerCase()];
  return byExtension ?? "audio/wav";
}

/**
 * Tested against fixture responses only; no live Google call has been made.
 *
 * Create a speech provider on Google Cloud: `synthesize` calls Cloud Text-to-Speech v1 and `transcribe` calls
 * Cloud Speech-to-Text v1 `speech:recognize`, both signed in with a service-account access token (scope
 * `cloud-platform`, minted once and cached) and billed to `project`. Nothing reads an environment variable.
 *
 * Synthesis formats are `mp3` (the default), `wav` (LINEAR16 with a WAV header), `opus` and `ogg` (Ogg Opus) and
 * `pcm` (headerless); any other format throws a `RangeError` before a token is minted. `model` is ignored,
 * because Cloud Text-to-Speech v1 selects the model through the voice name.
 *
 * Transcription is synchronous: one request per utterance, at most 60 seconds and 10 MB. WAV and FLAC are read
 * from their header; raw PCM (`audio/pcm;rate=N`), Ogg Opus and WebM Opus are sent with an explicit encoding.
 * MP3 needs the `v1p1beta1` API and is refused. The provider has no `transcribeStream`; wrap it with
 * `createOmegaBufferedStreamingSpeechProvider` to transcribe an audio stream chunk by chunk.
 */
export function createOmegaGoogleSpeechProvider(options: OmegaGoogleSpeechProviderOptions): OmegaSpeechProvider {
  if (options.serviceAccount === undefined && options.tokenSource === undefined) {
    throw new TypeError("createOmegaGoogleSpeechProvider: pass serviceAccount or tokenSource.");
  }
  const id = options.id ?? "google-speech";
  const fetchImpl = sameHostFetch(options.fetch ?? fetch);
  const token = guardVertexTokenSource(
    options.tokenSource ??
    createServiceAccountTokenSource(options.serviceAccount as ServiceAccount, options.fetch !== undefined ? { fetch: options.fetch } : {}), options.tokenSource !== undefined ? "tokenSource" : "serviceAccount", "createOmegaGoogleSpeechProvider");
  const defaultVoice = options.voice ?? DEFAULT_VOICE;
  const pcmRate = options.pcmSampleRateHertz ?? 16000;
  const opusRate = options.opusSampleRateHertz ?? 48000;

  const post = async (url: string, body: unknown, signal: AbortSignal | undefined): Promise<{ response: Response; accessToken: string }> => {
    const accessToken = await token();
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        "x-goog-user-project": options.project
      },
      body: JSON.stringify(body),
      ...(signal !== undefined ? { signal } : {})
    });
    return { response, accessToken };
  };

  const synthesize = async (input: OmegaSpeechSynthesizeInput): Promise<OmegaSpeechSynthesizeResult> => {
    throwIfAborted(input.signal);
    const requested = input.format ?? "mp3";
    const spec = SYNTHESIS_FORMATS[requested];
    if (spec === undefined) {
      throw new RangeError(`Speech provider ${id} cannot synthesize format '${requested}'; supported formats are mp3, wav, opus, ogg and pcm.`);
    }
    if (input.speed !== undefined && !(input.speed >= MIN_SPEAKING_RATE && input.speed <= MAX_SPEAKING_RATE)) {
      throw new RangeError(`Speech provider ${id} cannot synthesize at speed ${String(input.speed)}: Google's speakingRate is ${MIN_SPEAKING_RATE} to ${MAX_SPEAKING_RATE}.`);
    }
    const voice = input.voice ?? defaultVoice;
    const { response, accessToken } = await post(
      TTS_URL,
      {
        input: { text: input.text },
        voice: { languageCode: localeOf(voice), name: voice },
        audioConfig: { audioEncoding: spec.encoding, ...(input.speed !== undefined ? { speakingRate: input.speed } : {}) }
      },
      input.signal
    );
    if (!response.ok) {
      throw new Error(`Speech provider ${id} synthesize failed: ${response.status} ${await screenedErrorBody(response, accessToken)}`);
    }
    const json = (await response.json()) as { audioContent?: unknown };
    if (typeof json.audioContent !== "string") {
      throw new Error(`Speech provider ${id} synthesize failed: the response had no audioContent.`);
    }
    return { audio: new Uint8Array(Buffer.from(json.audioContent, "base64")), format: spec.format, contentType: spec.contentType };
  };

  const transcribe = async (input: OmegaSpeechTranscribeInput): Promise<OmegaSpeechTranscribeResult> => {
    throwIfAborted(input.signal);
    const [type = "", ...params] = mediaTypeOf(input).toLowerCase().split(";").map((part) => part.trim());
    let encoding: { encoding?: string; sampleRateHertz?: number };
    if (type === "audio/wav" || type === "audio/x-wav" || type === "audio/wave" || type === "audio/flac") {
      encoding = {};
    } else if (type === "audio/pcm" || type === "audio/l16" || type === "audio/raw") {
      const rate = params.find((param) => param.startsWith("rate="));
      const parsed = rate === undefined ? Number.NaN : Number(rate.slice("rate=".length));
      encoding = { encoding: "LINEAR16", sampleRateHertz: Number.isFinite(parsed) && parsed > 0 ? parsed : pcmRate };
    } else if (type === "audio/ogg" || type === "audio/opus") {
      encoding = { encoding: "OGG_OPUS", sampleRateHertz: opusRate };
    } else if (type === "audio/webm") {
      encoding = { encoding: "WEBM_OPUS", sampleRateHertz: opusRate };
    } else {
      throw new Error(
        `Speech provider ${id} cannot transcribe '${type}': Google speech v1 does not take it (MP3 needs v1p1beta1). Send WAV, FLAC, raw PCM, Ogg Opus or WebM Opus.`
      );
    }
    const bytes = await audioBytes(input.audio);
    const model = input.model ?? options.transcribeModel;
    const { response, accessToken } = await post(
      STT_URL,
      {
        config: {
          languageCode: input.language ?? options.languageCode ?? "en-US",
          ...encoding,
          ...(model !== undefined ? { model } : {}),
          ...(input.prompt ? { speechContexts: [{ phrases: [input.prompt] }] } : {})
        },
        audio: { content: Buffer.from(bytes).toString("base64") }
      },
      input.signal
    );
    if (!response.ok) {
      throw new Error(`Speech provider ${id} transcribe failed: ${response.status} ${await screenedErrorBody(response, accessToken)}`);
    }
    const raw = (await response.json()) as { results?: readonly { alternatives?: readonly { transcript?: unknown }[] }[] };
    const text = (raw.results ?? [])
      .map((result) => result.alternatives?.[0]?.transcript)
      .map((transcript) => (typeof transcript === "string" ? transcript.trim() : ""))
      .filter((transcript) => transcript !== "")
      .join(" ");
    return { text, raw };
  };

  return {
    id,
    supports: ["audio", "text"],
    transcribe,
    synthesize,
    async *synthesizeStream(input: OmegaSpeechSynthesizeInput): AsyncIterable<OmegaSpeechSynthesizeStreamEvent> {
      const result = await synthesize(input);
      if (result.audio.byteLength > 0) {
        yield { kind: "speech.synthesis.audio_delta", audio: result.audio, format: result.format, contentType: result.contentType };
      }
      yield { kind: "speech.synthesis.completed", result };
    }
  };
}
import { guardVertexTokenSource } from "./vertex-token-guard.js";
import { sameHostFetch } from "./same-host-fetch.js";
