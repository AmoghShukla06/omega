/**
 * Production Gateway / OpenRouter / Gemini Multimodal Adapters.
 *
 * Zero hardcoded credentials; API keys are supplied explicitly by the caller (or opted-in via
 * `createEnvMultimodalAdapters`). Every HTTP adapter accepts an injectable `fetch` implementation
 * so callers and tests can trace, mock, or route calls through an enterprise proxy cleanly.
 */

import type {
  MemoryEmbedding,
  MemoryEmbeddingKind,
  MultimodalEmbedder,
  MultimodalEmbeddingInput
} from "../embedding.js";
import { ownField } from "../internal/own-fields.js";
import { MultimodalMediaError } from "./magic-bytes.js";
import type {
  AudioTranscribeInput,
  AudioTranscribeResult,
  AudioTranscriptSegment,
  MultimodalAudioTranscriber,
  MultimodalVideoAnalyzer,
  MultimodalVisionExtractor,
  PdfOcrExtractInput,
  PdfOcrPageResult,
  VideoAnalyzeInput,
  VideoAnalyzeResult,
  VideoSceneSegment,
  VisionExtractInput,
  VisionExtractResult
} from "./transcoders.js";

/** Default OpenRouter multimodal model. */
export const DEFAULT_OPENROUTER_MULTIMODAL_MODEL = "google/gemini-3-flash-preview";
/** Default native Gemini multimodal model. */
export const DEFAULT_GEMINI_MULTIMODAL_MODEL = "gemini-2.5-flash";
/** Default Gemini embedding model. */
export const DEFAULT_GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";

/** Shared HTTP fetch signature compatible with Node 22+ global `fetch`. */
export type MultimodalFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Combined bundle of vision, audio, and video transcoders backed by a single provider config. */
export interface MultimodalAdapterBundle {
  readonly visionExtractor: MultimodalVisionExtractor;
  readonly audioTranscriber: MultimodalAudioTranscriber;
  readonly videoAnalyzer: MultimodalVideoAnalyzer;
}

/** Configuration for {@link createGeminiMultimodalAdapters}. */
export interface GeminiAdapterOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetch?: MultimodalFetch;
}

/** Configuration for {@link createOpenRouterMultimodalAdapters}. */
export interface OpenRouterAdapterOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly appTitle?: string;
  readonly appUrl?: string;
  /** Optional Whisper-compatible `/audio/transcriptions` endpoint URL + API key for dedicated audio ASR. */
  readonly whisperEndpoint?: string;
  readonly whisperApiKey?: string;
  readonly whisperModel?: string;
  readonly timeoutMs?: number;
  readonly fetch?: MultimodalFetch;
}

/** Configuration for {@link createGeminiMultimodalEmbedder}. */
export interface GeminiMultimodalEmbedderOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly outputDimensionality?: number;
  readonly timeoutMs?: number;
  readonly fetch?: MultimodalFetch;
}

const VISION_JSON_PROMPT = [
  "Analyze this visual document/image thoroughly and return ONLY valid JSON matching this schema:",
  "{",
  '  "extractedText": "verbatim OCR of all readable text, labels, numbers, prices, buttons, headings",',
  '  "tablesMarkdown": ["optional markdown tables if tables/charts with tabular data exist"],',
  '  "entities": ["key named entities, products, prices, dates, metrics, people"],',
  '  "visualDescription": "detailed factual visual description of layout, diagrams, charts, colors, and UI state",',
  '  "layoutCaption": "concise one-line caption",',
  '  "ocrConfidence": 0.95',
  "}"
].join("\n");

const PDF_OCR_JSON_PROMPT = [
  "Perform high-accuracy OCR and figure/table extraction on this PDF document.",
  "Return ONLY valid JSON matching this schema:",
  "{",
  '  "pages": [',
  "    {",
  '      "pageNumber": 1,',
  '      "extractedText": "verbatim text on this page",',
  '      "tablesMarkdown": ["optional markdown tables on this page"],',
  '      "entities": ["named entities on this page"],',
  '      "visualDescription": "description of figures, charts, diagrams, and layout on this page",',
  '      "layoutCaption": "one-line summary of page",',
  '      "ocrConfidence": 0.95',
  "    }",
  "  ]",
  "}"
].join("\n");

const AUDIO_JSON_PROMPT = [
  "Transcribe this audio recording with accurate timestamps (in milliseconds) and speaker diarization.",
  "Return ONLY valid JSON matching this schema:",
  "{",
  '  "language": "en",',
  '  "durationMs": 60000,',
  '  "summary": "brief summary of the recording",',
  '  "segments": [',
  '    { "startMs": 0, "endMs": 12000, "speaker": "Speaker 1", "text": "verbatim spoken text", "confidence": 0.95 }',
  "  ]",
  "}"
].join("\n");

const VIDEO_JSON_PROMPT = [
  "Analyze this video into chronological scenes combining spoken transcript and visual changes.",
  "Return ONLY valid JSON matching this schema:",
  "{",
  '  "durationMs": 60000,',
  '  "summary": "overall video summary",',
  '  "scenes": [',
  '    { "startMs": 0, "endMs": 15000, "speaker": "Speaker 1", "transcript": "spoken dialogue", "visualSummary": "on-screen visual content, text, slides, actions", "entities": ["key entities"] }',
  "  ]",
  "}"
].join("\n");

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function parseJsonResponse(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?\s*(?!\s)([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Fall through to raw text wrapper below.
      }
    }
  }
  return { extractedText: trimmed, visualDescription: trimmed };
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim());
  return out.length > 0 ? out : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeVisionPayload(obj: Record<string, unknown>): VisionExtractResult {
  const extractedText = asString(obj.extractedText);
  const visualDescription = asString(obj.visualDescription, extractedText);
  const tablesMarkdown = asStringArray(obj.tablesMarkdown);
  const entities = asStringArray(obj.entities);
  const layoutCaption = asString(obj.layoutCaption);
  const ocrConfidence = asFiniteNumber(obj.ocrConfidence);
  return {
    extractedText,
    visualDescription,
    ...(tablesMarkdown !== undefined ? { tablesMarkdown } : {}),
    ...(entities !== undefined ? { entities } : {}),
    ...(layoutCaption.length > 0 ? { layoutCaption } : {}),
    ...(ocrConfidence !== undefined ? { ocrConfidence: Math.max(0, Math.min(1, ocrConfidence)) } : {})
  };
}

function normalizeAudioPayload(obj: Record<string, unknown>): AudioTranscribeResult {
  const rawSegments = Array.isArray(obj.segments) ? obj.segments : [];
  const segments: AudioTranscriptSegment[] = [];
  for (const item of rawSegments) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const text = asString(rec.text);
    if (text.length === 0) continue;
    const startMs = Math.max(0, Math.floor(asFiniteNumber(rec.startMs) ?? 0));
    const endMs = Math.max(startMs, Math.floor(asFiniteNumber(rec.endMs) ?? startMs + 5_000));
    const speaker = asString(rec.speaker);
    const confidence = asFiniteNumber(rec.confidence);
    segments.push({
      startMs,
      endMs,
      text,
      ...(speaker.length > 0 ? { speaker } : {}),
      ...(confidence !== undefined ? { confidence: Math.max(0, Math.min(1, confidence)) } : {})
    });
  }
  if (segments.length === 0) {
    const fallbackText = asString(obj.text) || asString(obj.extractedText);
    if (fallbackText.length > 0) {
      segments.push({ startMs: 0, endMs: Math.max(1_000, Math.floor(asFiniteNumber(obj.durationMs) ?? 10_000)), text: fallbackText });
    }
  }
  const language = asString(obj.language);
  const summary = asString(obj.summary);
  const durationMs = asFiniteNumber(obj.durationMs);
  return {
    ...(language.length > 0 ? { language } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(summary.length > 0 ? { summary } : {}),
    segments
  };
}

function normalizeVideoPayload(obj: Record<string, unknown>): VideoAnalyzeResult {
  const rawScenes = Array.isArray(obj.scenes) ? obj.scenes : [];
  const scenes: VideoSceneSegment[] = [];
  for (const item of rawScenes) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const visualSummary = asString(rec.visualSummary);
    const transcript = asString(rec.transcript);
    if (visualSummary.length === 0 && transcript.length === 0) continue;
    const startMs = Math.max(0, Math.floor(asFiniteNumber(rec.startMs) ?? 0));
    const endMs = Math.max(startMs, Math.floor(asFiniteNumber(rec.endMs) ?? startMs + 10_000));
    const speaker = asString(rec.speaker);
    const entities = asStringArray(rec.entities);
    scenes.push({
      startMs,
      endMs,
      visualSummary: visualSummary.length > 0 ? visualSummary : transcript,
      ...(transcript.length > 0 ? { transcript } : {}),
      ...(speaker.length > 0 ? { speaker } : {}),
      ...(entities !== undefined ? { entities } : {})
    });
  }
  const summary = asString(obj.summary);
  const durationMs = asFiniteNumber(obj.durationMs);
  return {
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(summary.length > 0 ? { summary } : {}),
    scenes
  };
}

async function fetchWithTimeout(
  fetchImpl: MultimodalFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Create native Google Gemini Generative Language multimodal adapters for
 * Vision/OCR (images + scanned PDFs), Audio (diarized), and Video (scene + audio).
 */
export function createGeminiMultimodalAdapters(options: GeminiAdapterOptions): MultimodalAdapterBundle {
  if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
    throw new MultimodalMediaError("MM_TRANSCODER_FAILED", "Gemini multimodal adapter requires a non-empty apiKey.");
  }
  const model = options.model ?? DEFAULT_GEMINI_MULTIMODAL_MODEL;
  const baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 90_000;
  const fetchImpl: MultimodalFetch = sameHostFetch<MultimodalFetch>(options.fetch ?? sendsAsIs<MultimodalFetch>((input, init) => globalThis.fetch(input, init), globalThis.fetch));

  async function callGemini(prompt: string, bytes: Uint8Array, mediaType: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const body = {
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            { inline_data: { mime_type: mediaType, data: toBase64(bytes) } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json"
      }
    };
    const response = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": options.apiKey.trim()
        },
        body: JSON.stringify(body)
      },
      timeoutMs,
      signal
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new MultimodalMediaError(
        "MM_TRANSCODER_FAILED",
        `Gemini multimodal request failed with HTTP ${response.status}: ${detail}`,
        { httpStatus: 502, details: { status: response.status, model } }
      );
    }
    const payload = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawText = payload.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("\n") ?? "";
    if (rawText.trim().length === 0) {
      throw new MultimodalMediaError("MM_TRANSCODER_FAILED", `Gemini multimodal response for model "${model}" returned empty text.`);
    }
    return parseJsonResponse(rawText);
  }

  const visionExtractor: MultimodalVisionExtractor = {
    id: `gemini-vision:${model}`,
    async extractImage(input: VisionExtractInput): Promise<VisionExtractResult> {
      const prompt = input.promptHint ? `${VISION_JSON_PROMPT}\nAdditional hint: ${input.promptHint}` : VISION_JSON_PROMPT;
      const parsed = await callGemini(prompt, input.bytes, input.mediaType, input.signal);
      return normalizeVisionPayload(parsed);
    },
    async extractPdfPages(input: PdfOcrExtractInput): Promise<readonly PdfOcrPageResult[]> {
      const pageHint =
        input.missingPages !== undefined && input.missingPages.length > 0
          ? `\nFocus specifically on 1-based page numbers: ${input.missingPages.join(", ")}.`
          : "";
      const parsed = await callGemini(`${PDF_OCR_JSON_PROMPT}${pageHint}`, input.bytes, "application/pdf", input.signal);
      const rawPages = Array.isArray(parsed.pages) ? parsed.pages : [];
      if (rawPages.length === 0) {
        const single = normalizeVisionPayload(parsed);
        return [{ ...single, pageNumber: input.missingPages?.[0] ?? 1 }];
      }
      return rawPages
        .filter((p): p is Record<string, unknown> => p !== null && typeof p === "object" && !Array.isArray(p))
        .map((p, idx) => ({
          ...normalizeVisionPayload(p),
          pageNumber: Math.max(1, Math.floor(asFiniteNumber(p.pageNumber) ?? idx + 1))
        }));
    }
  };

  const audioTranscriber: MultimodalAudioTranscriber = {
    id: `gemini-audio:${model}`,
    async transcribeAudio(input: AudioTranscribeInput): Promise<AudioTranscribeResult> {
      const prompt = input.languageHint ? `${AUDIO_JSON_PROMPT}\nExpected language: ${input.languageHint}` : AUDIO_JSON_PROMPT;
      const parsed = await callGemini(prompt, input.bytes, input.mediaType, input.signal);
      return normalizeAudioPayload(parsed);
    }
  };

  const videoAnalyzer: MultimodalVideoAnalyzer = {
    id: `gemini-video:${model}`,
    async analyzeVideo(input: VideoAnalyzeInput): Promise<VideoAnalyzeResult> {
      const parsed = await callGemini(VIDEO_JSON_PROMPT, input.bytes, input.mediaType, input.signal);
      return normalizeVideoPayload(parsed);
    }
  };

  return { visionExtractor, audioTranscriber, videoAnalyzer };
}

/**
 * Create OpenRouter / OpenAI-compatible Gateway multimodal adapters
 * (default `google/gemini-3-flash-preview`, plus optional Whisper `/audio/transcriptions`).
 */
export function createOpenRouterMultimodalAdapters(options: OpenRouterAdapterOptions): MultimodalAdapterBundle {
  if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
    throw new MultimodalMediaError("MM_TRANSCODER_FAILED", "OpenRouter multimodal adapter requires a non-empty apiKey.");
  }
  const model = options.model ?? DEFAULT_OPENROUTER_MULTIMODAL_MODEL;
  const baseUrl = (options.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 90_000;
  const fetchImpl: MultimodalFetch = sameHostFetch<MultimodalFetch>(options.fetch ?? sendsAsIs<MultimodalFetch>((input, init) => globalThis.fetch(input, init), globalThis.fetch));

  async function callOpenRouter(contentParts: readonly Record<string, unknown>[], signal?: AbortSignal): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${options.apiKey}`
    };
    if (options.appTitle !== undefined) headers["x-title"] = options.appTitle;
    if (options.appUrl !== undefined) headers["http-referer"] = options.appUrl;

    const response = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/chat/completions`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: contentParts }]
        })
      },
      timeoutMs,
      signal
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 400);
      throw new MultimodalMediaError(
        "MM_TRANSCODER_FAILED",
        `OpenRouter multimodal request failed with HTTP ${response.status}: ${detail}`,
        { httpStatus: 502, details: { status: response.status, model } }
      );
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    };
    const msgContent = payload.choices?.[0]?.message?.content;
    const rawText =
      typeof msgContent === "string"
        ? msgContent
        : Array.isArray(msgContent)
          ? msgContent.map((p) => p.text ?? "").join("\n")
          : "";
    if (rawText.trim().length === 0) {
      throw new MultimodalMediaError("MM_TRANSCODER_FAILED", `OpenRouter model "${model}" returned empty multimodal content.`);
    }
    return parseJsonResponse(rawText);
  }

  const visionExtractor: MultimodalVisionExtractor = {
    id: `openrouter-vision:${model}`,
    async extractImage(input: VisionExtractInput): Promise<VisionExtractResult> {
      const dataUrl = `data:${input.mediaType};base64,${toBase64(input.bytes)}`;
      const prompt = input.promptHint ? `${VISION_JSON_PROMPT}\nAdditional hint: ${input.promptHint}` : VISION_JSON_PROMPT;
      const parsed = await callOpenRouter(
        [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: dataUrl } }
        ],
        input.signal
      );
      return normalizeVisionPayload(parsed);
    },
    async extractPdfPages(input: PdfOcrExtractInput): Promise<readonly PdfOcrPageResult[]> {
      const dataUrl = `data:application/pdf;base64,${toBase64(input.bytes)}`;
      const pageHint =
        input.missingPages !== undefined && input.missingPages.length > 0
          ? `\nFocus specifically on 1-based page numbers: ${input.missingPages.join(", ")}.`
          : "";
      const parsed = await callOpenRouter(
        [
          { type: "text", text: `${PDF_OCR_JSON_PROMPT}${pageHint}` },
          { type: "file", file: { filename: input.filename ?? "document.pdf", file_data: dataUrl } }
        ],
        input.signal
      );
      const rawPages = Array.isArray(parsed.pages) ? parsed.pages : [];
      if (rawPages.length === 0) {
        return [{ ...normalizeVisionPayload(parsed), pageNumber: input.missingPages?.[0] ?? 1 }];
      }
      return rawPages
        .filter((p): p is Record<string, unknown> => p !== null && typeof p === "object" && !Array.isArray(p))
        .map((p, idx) => ({
          ...normalizeVisionPayload(p),
          pageNumber: Math.max(1, Math.floor(asFiniteNumber(p.pageNumber) ?? idx + 1))
        }));
    }
  };

  const audioTranscriber: MultimodalAudioTranscriber = {
    id: options.whisperEndpoint !== undefined ? `whisper-audio:${options.whisperModel ?? "whisper-1"}` : `openrouter-audio:${model}`,
    async transcribeAudio(input: AudioTranscribeInput): Promise<AudioTranscribeResult> {
      if (options.whisperEndpoint !== undefined) {
        const form = new FormData();
        const blobBytes = new Uint8Array(input.bytes);
        form.append("file", new Blob([blobBytes], { type: input.mediaType }), input.filename ?? "audio.wav");
        form.append("model", options.whisperModel ?? "whisper-1");
        form.append("response_format", "verbose_json");
        if (input.languageHint !== undefined) form.append("language", input.languageHint);

        const response = await fetchWithTimeout(
          fetchImpl,
          options.whisperEndpoint,
          {
            method: "POST",
            headers: { authorization: `Bearer ${options.whisperApiKey ?? options.apiKey}` },
            body: form
          },
          timeoutMs,
          input.signal
        );
        if (!response.ok) {
          const detail = (await response.text().catch(() => "")).slice(0, 400);
          throw new MultimodalMediaError("MM_TRANSCODER_FAILED", `Whisper audio request failed (${response.status}): ${detail}`);
        }
        const json = (await response.json()) as {
          language?: string;
          duration?: number;
          text?: string;
          segments?: Array<{ start?: number; end?: number; text?: string }>;
        };
        const segments: AudioTranscriptSegment[] = (json.segments ?? [])
          .filter((s) => typeof s.text === "string" && s.text.trim().length > 0)
          .map((s) => ({
            startMs: Math.max(0, Math.round((s.start ?? 0) * 1000)),
            endMs: Math.max(0, Math.round((s.end ?? (s.start ?? 0) + 5) * 1000)),
            text: s.text!.trim()
          }));
        const durationVal = ownField(json, "duration");
        const durationSec = typeof durationVal === "number" && Number.isFinite(durationVal) ? durationVal : undefined;
        if (segments.length === 0 && typeof json.text === "string" && json.text.trim().length > 0) {
          segments.push({ startMs: 0, endMs: Math.round((durationSec ?? 10) * 1000), text: json.text.trim() });
        }
        return {
          ...(json.language !== undefined ? { language: json.language } : {}),
          ...(durationSec !== undefined ? { durationMs: Math.round(durationSec * 1000) } : {}),
          segments
        };
      }

      const format = input.mediaType.includes("wav") ? "wav" : "mp3";
      const prompt = input.languageHint ? `${AUDIO_JSON_PROMPT}\nExpected language: ${input.languageHint}` : AUDIO_JSON_PROMPT;
      const parsed = await callOpenRouter(
        [
          { type: "text", text: prompt },
          { type: "input_audio", input_audio: { data: toBase64(input.bytes), format } }
        ],
        input.signal
      );
      return normalizeAudioPayload(parsed);
    }
  };

  const videoAnalyzer: MultimodalVideoAnalyzer = {
    id: `openrouter-video:${model}`,
    async analyzeVideo(input: VideoAnalyzeInput): Promise<VideoAnalyzeResult> {
      const dataUrl = `data:${input.mediaType};base64,${toBase64(input.bytes)}`;
      const parsed = await callOpenRouter(
        [
          { type: "text", text: VIDEO_JSON_PROMPT },
          { type: "video_url", video_url: { url: dataUrl } }
        ],
        input.signal
      );
      return normalizeVideoPayload(parsed);
    }
  };

  return { visionExtractor, audioTranscriber, videoAnalyzer };
}

/**
 * Create a production Gemini Multimodal Embedder implementing {@link MultimodalEmbedder}.
 * Maps text and inline binary media (images, PDFs, audio, keyframes) into one shared vector space.
 */
export function createGeminiMultimodalEmbedder(options: GeminiMultimodalEmbedderOptions): MultimodalEmbedder {
  if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
    throw new MultimodalMediaError("MM_TRANSCODER_FAILED", "Gemini multimodal embedder requires a non-empty apiKey.");
  }
  const model = options.model ?? DEFAULT_GEMINI_EMBEDDING_MODEL;
  const baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 60_000;
  const fetchImpl: MultimodalFetch = sameHostFetch<MultimodalFetch>(options.fetch ?? sendsAsIs<MultimodalFetch>((input, init) => globalThis.fetch(input, init), globalThis.fetch));

  function taskTypeOf(kind: MemoryEmbeddingKind | undefined): string | undefined {
    if (kind === "document") return "RETRIEVAL_DOCUMENT";
    if (kind === "query") return "RETRIEVAL_QUERY";
    return undefined;
  }

  async function embedSingle(input: MultimodalEmbeddingInput): Promise<number[]> {
    const parts: Record<string, unknown>[] = [];
    if (input.text !== undefined && input.text.trim().length > 0) {
      parts.push({ text: input.text });
    }
    if (input.bytes !== undefined && input.bytes.byteLength > 0) {
      parts.push({
        inline_data: {
          mime_type: input.mediaType ?? "application/octet-stream",
          data: toBase64(input.bytes)
        }
      });
    }
    if (parts.length === 0) {
      return [];
    }

    const url = `${baseUrl}/models/${encodeURIComponent(model)}:embedContent`;
    const taskType = taskTypeOf(input.kind);
    const body: Record<string, unknown> = {
      model: `models/${model}`,
      content: { parts },
      ...(taskType !== undefined ? { taskType } : {}),
      ...(options.outputDimensionality !== undefined ? { outputDimensionality: options.outputDimensionality } : {})
    };

    const response = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": options.apiKey.trim()
        },
        body: JSON.stringify(body)
      },
      timeoutMs
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new MultimodalMediaError(
        "MM_TRANSCODER_FAILED",
        `Gemini embedding request failed with HTTP ${response.status}: ${detail}`,
        { httpStatus: 502, details: { status: response.status, model } }
      );
    }
    const payload = (await response.json()) as { embedding?: { values?: number[] } };
    const values = payload.embedding?.values;
    if (!Array.isArray(values) || values.length === 0) {
      throw new MultimodalMediaError("MM_TRANSCODER_FAILED", `Gemini embedding response for "${model}" contained no vector.`);
    }
    return values.map((v) => (Number.isFinite(v) ? v : 0));
  }

  return {
    id: `gemini-mm:${model}${options.outputDimensionality !== undefined ? `:d${options.outputDimensionality}` : ""}`,
    async embed(text: string, kind?: MemoryEmbeddingKind): Promise<number[]> {
      return embedSingle({ text, ...(kind !== undefined ? { kind } : {}) });
    },
    async embedMany(texts: readonly string[], kind?: MemoryEmbeddingKind): Promise<readonly MemoryEmbedding[]> {
      const out: MemoryEmbedding[] = [];
      for (const text of texts) {
        out.push({ vector: await embedSingle({ text, ...(kind !== undefined ? { kind } : {}) }) });
      }
      return out;
    },
    async embedMultimodal(input: MultimodalEmbeddingInput): Promise<number[]> {
      return embedSingle(input);
    },
    async embedMultimodalMany(inputs: readonly MultimodalEmbeddingInput[]): Promise<readonly MemoryEmbedding[]> {
      const out: MemoryEmbedding[] = [];
      for (const input of inputs) {
        out.push({ vector: await embedSingle(input) });
      }
      return out;
    }
  };
}
import { sameHostFetch, sendsAsIs } from "../same-host-fetch.js";
