import { describe, expect, it, vi } from "vitest";
import { createVideoTranscriptTool } from "./video-transcript-tool.js";

function response(body: string, contentType = "text/html"): Response {
  return new Response(body, { status: 200, headers: { "content-type": contentType } });
}

function youtubeWatchPage(): string {
  return [
    '<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"dQw4w9WgXcQ","title":"Fixture video","author":"Fixture author","lengthSeconds":"8"},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en","languageCode":"en","name":{"simpleText":"English"}}]}}};</script>',
    "<title>Fixture video</title>",
  ].join("");
}

describe("video_transcript", () => {
  it("loads YouTube captions through the existing loader and keeps timestamps", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.includes("watch?v=")) return response(youtubeWatchPage());
      return new Response(
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: "Hello " }, { utf8: "world" }] },
            { tStartMs: 2500, dDurationMs: 500, segs: [{ utf8: "Again" }] },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const tool = createVideoTranscriptTool({ fetch: fetch as unknown as typeof globalThis.fetch });
    const result = (await tool.execute(
      { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
      {} as never,
    )) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, media: "youtube", documentCount: 1 });
    expect((result.documents as Array<{ pageContent: string }>)[0]?.pageContent).toContain(
      "[0:00] Hello world",
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns a clear no-captions result", async () => {
    const fetch = async () =>
      response(
        '<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"dQw4w9WgXcQ"},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[]}}};</script>',
      );
    const tool = createVideoTranscriptTool({ fetch: fetch as unknown as typeof globalThis.fetch });
    const result = (await tool.execute(
      { url: "https://youtu.be/dQw4w9WgXcQ" },
      {} as never,
    )) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: false, code: "no_transcript" });
    expect(result.error).toContain("no captions");
  });

  it("transcribes public audio URLs with the configured speech provider", async () => {
    const fetch = vi.fn(async () => response("audio bytes", "audio/wav"));
    const speech = {
      id: "fixture-speech",
      supports: ["audio", "text"] as const,
      transcribe: vi.fn(async () => ({ text: "spoken words" })),
      synthesize: vi.fn(async () => ({
        audio: new Uint8Array(),
        format: "wav",
        contentType: "audio/wav",
      })),
    };
    const tool = createVideoTranscriptTool({
      fetch: fetch as unknown as typeof globalThis.fetch,
      speech,
    });
    const result = (await tool.execute(
      { url: "https://media.example.test/interview.wav" },
      {} as never,
    )) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, media: "audio", documentCount: 1 });
    expect((result.documents as Array<{ pageContent: string }>)[0]?.pageContent).toBe(
      "spoken words",
    );
    expect(speech.transcribe).toHaveBeenCalledOnce();
  });
});
