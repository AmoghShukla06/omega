import { describe, expect, it } from "vitest";
import { ChannelSpeechRefusal, transcribeAudioParts } from "./channel-speech.js";

describe("transcribeAudioParts", () => {
  it("turns inline voice audio into text without dropping other parts", async () => {
    const calls: unknown[] = [];
    const audio = Buffer.from("voice bytes").toString("base64");
    const result = await transcribeAudioParts(
      [
        { type: "text", text: "Please handle this." },
        { type: "audio", data: audio, mimeType: "audio/ogg", filename: "voice.ogg" },
        {
          type: "file",
          data: Buffer.from("notes").toString("base64"),
          mimeType: "text/plain",
          filename: "notes.txt",
        },
      ],
      {
        async transcribe(input) {
          calls.push(input);
          return { text: "Call the customer back." };
        },
      },
    );

    expect(result).toEqual([
      { type: "text", text: "Please handle this." },
      { type: "text", text: "Call the customer back." },
      {
        type: "file",
        data: Buffer.from("notes").toString("base64"),
        mimeType: "text/plain",
        filename: "notes.txt",
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ mimeType: "audio/ogg", filename: "voice.ogg" });
    expect(Buffer.from((calls[0] as { audio: Uint8Array }).audio).toString()).toBe("voice bytes");
  });

  it("leaves audio untouched when no speech provider is configured", async () => {
    const parts = [
      {
        type: "audio" as const,
        data: Buffer.from("voice").toString("base64"),
        mimeType: "audio/ogg",
      },
    ];
    await expect(transcribeAudioParts(parts, undefined)).resolves.toEqual(parts);
  });

  it("refuses the message when transcription fails", async () => {
    await expect(
      transcribeAudioParts([{ type: "audio", data: "dmFpbA==", mimeType: "audio/ogg" }], {
        async transcribe() {
          throw new Error("provider failed");
        },
      }),
    ).rejects.toBeInstanceOf(ChannelSpeechRefusal);
  });

  it("does not turn an aborted provider request into a media refusal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      transcribeAudioParts(
        [{ type: "audio", data: "dmFpbA==", mimeType: "audio/ogg" }],
        {
          async transcribe() {
            throw new Error("provider stopped");
          },
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
