import {
  assertPublicHttpUrl,
  loadAudioTranscript,
  loadYouTubeTranscript,
  parseYouTubeVideoId,
  PUBLIC_URL_MAX_REDIRECTS,
  redirectTargetOf,
  TranscriptLoaderError,
  withBuiltInToolIdentity,
  type JsonObject,
  type JsonValue,
  type OmegaSpeechProvider,
  type ToolDefinition,
  type ToolExecutionContext,
  type WebPageFetch,
  type WebPageResponse,
} from "@omega/core";

const MAX_AUDIO_BYTES = 26_214_400;
const VIDEO_TRANSCRIPT_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    url: {
      type: "string",
      description: "A YouTube URL or a public audio URL (http or https).",
    },
    languages: {
      type: "array",
      items: { type: "string" },
      description: "Preferred YouTube caption language codes, best first (default: en).",
    },
    timestamps: {
      type: "boolean",
      description: "Include [M:SS] timestamps in transcript lines (default: true).",
    },
  },
  required: ["url"],
  additionalProperties: false,
};

export interface VideoTranscriptToolOptions {
  /** Transport for YouTube caption requests and public audio downloads. Defaults to global fetch. */
  readonly fetch?: typeof fetch;
  /** Configured speech-to-text provider for audio URLs. YouTube captions do not need one. */
  readonly speech?: OmegaSpeechProvider;
}

function own(input: JsonObject, key: string): unknown {
  return Object.hasOwn(input, key) ? input[key] : undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function audioFilename(url: string): string {
  try {
    const segment = new URL(url).pathname.split("/").filter(Boolean).at(-1);
    if (segment !== undefined && segment.length > 0) {
      const decoded = decodeURIComponent(segment).replace(/[\\/\0]/gu, "_");
      if (decoded.length > 0 && decoded.length <= 255) return decoded;
    }
  } catch {
    // The URL was validated before this helper is called.
  }
  return "audio.wav";
}

function audioMimeType(url: string, contentType: string | null): string {
  const declared = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (declared !== undefined && /^audio\//u.test(declared)) return declared;
  try {
    const extension = new URL(url).pathname.split(".").at(-1)?.toLowerCase();
    if (extension === "mp3" || extension === "mpga" || extension === "mpeg") return "audio/mpeg";
    if (extension === "m4a" || extension === "mp4") return "audio/mp4";
    if (extension === "ogg" || extension === "oga") return "audio/ogg";
    if (extension === "webm") return "audio/webm";
    if (extension === "flac") return "audio/flac";
  } catch {
    // Fall back to the loader's audio/wav default.
  }
  return "audio/wav";
}

/**
 * Download a model-chosen audio URL. Every hop (the URL and each redirect, followed by hand) must be a public
 * address; with the default transport the host's DNS answers are checked too, so a redirect or a name that
 * points at loopback, a private network or cloud metadata is refused before any request reaches it.
 */
async function readAudioResponse(
  fetchImpl: WebPageFetch,
  url: string,
  signal: AbortSignal | undefined,
  resolveDns: boolean,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  let currentUrl = url;
  let response: WebPageResponse;
  for (let hop = 0; ; hop += 1) {
    const checked = await assertPublicHttpUrl(currentUrl, { resolveDns });
    response = await fetchImpl(currentUrl, {
      signal: signal ?? AbortSignal.timeout(15_000),
      redirect: "manual" as "follow",
      headers: { accept: "audio/*,video/*,application/octet-stream;q=0.8" },
    });
    const nextUrl = redirectTargetOf(response.status, response.headers, checked);
    if (nextUrl === undefined) break;
    await response.body?.cancel().catch(() => undefined);
    if (hop >= PUBLIC_URL_MAX_REDIRECTS)
      throw new Error("audio download redirected too many times");
    currentUrl = nextUrl;
  }
  if (response.status < 200 || response.status > 299)
    throw new Error(`audio download returned HTTP ${response.status}`);
  const contentLength = response.headers.get("content-length");
  if (
    contentLength !== null &&
    /^\d+$/u.test(contentLength) &&
    Number(contentLength) > MAX_AUDIO_BYTES
  ) {
    throw new Error(`audio download exceeds the ${MAX_AUDIO_BYTES}-byte limit`);
  }
  if (response.body === null) throw new Error("audio download returned no bounded response body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted === true) throw new Error("audio download was aborted");
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array) || value.byteLength > MAX_AUDIO_BYTES - total) {
        throw new Error(`audio download exceeds the ${MAX_AUDIO_BYTES}-byte limit`);
      }
      if (value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, mimeType: audioMimeType(url, response.headers.get("content-type")) };
}

function transcriptDocumentsJson(
  documents: readonly {
    readonly pageContent: string;
    readonly metadata: Record<string, unknown>;
  }[],
): JsonValue {
  return JSON.parse(JSON.stringify(documents)) as JsonValue;
}

function errorResult(error: unknown): JsonObject {
  if (error instanceof TranscriptLoaderError) {
    return {
      ok: false,
      error:
        error.code === "no_transcript"
          ? "video_transcript: no captions or transcript text are available for this media."
          : `video_transcript: ${error.code.replaceAll("_", " ")} while loading the media transcript.`,
      code: error.code,
    };
  }
  return {
    ok: false,
    error: `video_transcript failed: ${error instanceof Error ? error.message : String(error)}`,
  };
}

/** Register the deferred transcript capability backed by core's bounded transcript loaders. */
export function createVideoTranscriptTool(
  options: VideoTranscriptToolOptions = {},
): ToolDefinition {
  const fetchImpl = (options.fetch ?? globalThis.fetch) as unknown as WebPageFetch;
  return {
    name: "video_transcript",
    description:
      "Retrieve a timestamped transcript from a YouTube video or public audio URL. Use this before summarizing spoken media. " +
      "YouTube captions are loaded directly; audio URLs are downloaded within a bounded limit and sent to the configured speech provider. " +
      "If captions are unavailable, report that clearly instead of guessing from the page.",
    inputSchema: VIDEO_TRANSCRIPT_INPUT_SCHEMA,
    annotations: withBuiltInToolIdentity("video_transcript", {
      readOnly: true,
      idempotent: true,
      openWorld: true,
      risk: "low",
      title: "Video transcript",
      permissions: [
        {
          id: "video_transcript.network",
          label: "Reach the network",
          surface: "network",
          grants: ["network"],
          scope: "network",
          reason:
            "Fetch caption or audio data and, for audio, call the configured speech provider.",
          risk: "low",
          duration: "per-call",
        },
      ],
    }),
    async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      const rawUrl = own(input, "url");
      if (typeof rawUrl !== "string" || !isHttpUrl(rawUrl)) {
        return { ok: false, error: "video_transcript: 'url' must be an absolute http(s) URL." };
      }
      const timestamps = own(input, "timestamps");
      if (timestamps !== undefined && typeof timestamps !== "boolean") {
        return { ok: false, error: "video_transcript: 'timestamps' must be a boolean." };
      }
      const languages = own(input, "languages");
      if (
        languages !== undefined &&
        (!Array.isArray(languages) || languages.some((language) => typeof language !== "string"))
      ) {
        return {
          ok: false,
          error: "video_transcript: 'languages' must be an array of language codes.",
        };
      }
      try {
        try {
          parseYouTubeVideoId(rawUrl);
          const documents = await loadYouTubeTranscript(rawUrl, {
            ...(options.fetch !== undefined
              ? { fetch: options.fetch as unknown as WebPageFetch }
              : {}),
            ...(languages !== undefined ? { languages: languages as string[] } : {}),
            ...(timestamps !== undefined ? { timestamps } : {}),
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          });
          return {
            ok: true,
            media: "youtube",
            documentCount: documents.length,
            documents: transcriptDocumentsJson(documents),
          };
        } catch (error) {
          if (error instanceof TranscriptLoaderError && error.code !== "invalid_input") throw error;
        }

        if (options.speech === undefined) {
          return {
            ok: false,
            error:
              "video_transcript: audio URLs require a configured speech provider (set OMEGA_SPEECH_BASE_URL).",
          };
        }
        const audio = await readAudioResponse(
          fetchImpl,
          rawUrl,
          context.signal,
          options.fetch === undefined,
        );
        const documents = await loadAudioTranscript(audio.bytes, {
          speech: options.speech,
          filename: audioFilename(rawUrl),
          mimeType: audio.mimeType,
          source: rawUrl,
          ...(timestamps !== undefined ? { timestamps } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        });
        return {
          ok: true,
          media: "audio",
          documentCount: documents.length,
          documents: transcriptDocumentsJson(documents),
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
