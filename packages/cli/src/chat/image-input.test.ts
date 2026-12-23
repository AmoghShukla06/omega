import { execFileSync } from "node:child_process";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VIEW_IMAGE_MAX_BYTES } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildMultimodalInput,
  CHAT_IMAGE_INPUT_MAX_COUNT,
  CHAT_IMAGE_INPUT_MAX_RAW_BYTES,
  detectAttachmentRefs,
  detectImageRefs,
  detectLocalImageAttachmentRefs,
  hasImageRefs,
  loadAttachmentPart,
  loadImagePart,
  type ImagePart
} from "./image-input.js";

// A real 1x1 transparent PNG (decoded from the canonical base64 below) so loadImagePart reads true bytes.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const STATIC_GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const GIF_HEADER_AND_TABLE = [
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
  0x00, 0x00, 0x00, 0xff, 0xff, 0xff
];
const GIF_FRAME = [
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0x02, 0x01, 0x4c, 0x00
];

let tmpDir: string;
let pngPath: string;

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "omega-image-input-"));
  pngPath = join(tmpDir, "shot.png");
  await writeFile(pngPath, Buffer.from(PNG_B64, "base64"));
});

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe("detectImageRefs", () => {
  it("reads no attachment from pasted text, and gives it back unchanged", () => {
    const pasted = "GET https://h.test/a.png  200\n    open /var/log/shot.png :  failed\nlast line";
    expect(detectImageRefs(`why? ${pasted}`, [pasted])).toEqual({ refs: [], cleanedText: `why? ${pasted}` });
    const typed = detectImageRefs(`look at @mine.png ${pasted}`, [pasted]);
    expect(typed.refs).toEqual([{ kind: "file", value: "mine.png" }]);
    expect(typed.cleanedText).toBe(`look at ${pasted}`);
  });

  it("finds an @-mention, a rooted bare path, and an http url, stripping them from cleanedText", () => {
    const text = "look at @assets/logo.png and ./shots/diagram.jpeg plus https://cdn.example.com/pic.webp please";
    const { refs, cleanedText } = detectImageRefs(text);

    const fileMentions = refs.filter((r) => r.kind === "file").map((r) => r.value);
    const urls = refs.filter((r) => r.kind === "url").map((r) => r.value);

    expect(fileMentions).toContain("assets/logo.png");
    expect(fileMentions).toContain("./shots/diagram.jpeg");
    expect(urls).toContain("https://cdn.example.com/pic.webp");

    // The raw refs must be gone from the prompt text.
    expect(cleanedText).not.toContain("assets/logo.png");
    expect(cleanedText).not.toContain("diagram.jpeg");
    expect(cleanedText).not.toContain("cdn.example.com");
    // The surrounding prose survives.
    expect(cleanedText).toContain("look at");
    expect(cleanedText).toContain("please");
  });

  it("leaves non-image text untouched (no refs, identical cleanedText)", () => {
    const text = "what is the capital of France? see notes.txt and config.yaml.";
    const { refs, cleanedText } = detectImageRefs(text);
    expect(refs).toEqual([]);
    expect(cleanedText).toBe(text);
  });

  it("does not swallow trailing prose punctuation into the ref", () => {
    const { refs, cleanedText } = detectImageRefs("check ./img.png.");
    expect(refs).toHaveLength(1);
    expect(refs[0]?.value).toBe("./img.png");
    expect(cleanedText).toBe("check.");
  });

  it("leaves image file names mentioned in prose in the prompt (f0014)", () => {
    // Pre-fix, every bare *.png/*.jpg token was lifted out as an attachment: the model received
    // "optimize and", and the TUI printed a generic connection error per (missing) file.
    const text = "optimize public/logo.png and public/hero.jpg";
    expect(detectImageRefs(text)).toEqual({ refs: [], cleanedText: text });
    expect(detectImageRefs("rename logo.png to brand.png, then check img.png.")).toEqual({
      refs: [],
      cleanedText: "rename logo.png to brand.png, then check img.png."
    });
    // Explicit attachment syntax and rooted paths (drag-and-drop, paste) still attach.
    expect(detectImageRefs("see @shot.png and /tmp/drop.png and ~/Desktop/s.webp").refs.map((ref) => ref.value)).toEqual([
      "shot.png",
      "/tmp/drop.png",
      "~/Desktop/s.webp"
    ]);
  });

  it("strips a query string before checking the extension and does not double-count a url as a file", () => {
    const { refs } = detectImageRefs("see https://h.test/a.png?size=large now");
    expect(refs).toHaveLength(1);
    expect(refs[0]).toEqual({ kind: "url", value: "https://h.test/a.png?size=large" });
  });

  it("parses a JSON-quoted image mention without splitting spaces or escaped characters", () => {
    const path = '/tmp/My Images/say "hello" \\ 例.png';
    const mention = `@${JSON.stringify(path)}`;
    const { refs, cleanedText } = detectImageRefs(`look ${mention} please`);

    expect(refs).toEqual([{ kind: "file", value: path }]);
    expect(cleanedText).toBe("look please");
  });

  it("does not reinterpret a consumed quoted path tail as a second image", () => {
    const { refs, cleanedText } = detectImageRefs('look @"/tmp/My Image.png" now');

    expect(refs).toEqual([{ kind: "file", value: "/tmp/My Image.png" }]);
    expect(cleanedText).toBe("look now");
  });

  it("unquotes and unescapes paths pasted by terminal drag-and-drop", () => {
    const { refs, cleanedText } = detectImageRefs(
      `compare "/tmp/My Screenshot.png" '/tmp/Designer Mockup.webp' /tmp/Second\\ Screenshot.jpg`
    );

    expect(refs).toEqual([
      { kind: "file", value: "/tmp/My Screenshot.png" },
      { kind: "file", value: "/tmp/Designer Mockup.webp" },
      { kind: "file", value: "/tmp/Second Screenshot.jpg" }
    ]);
    expect(cleanedText).toBe("compare");
  });

  it("preserves Windows separators while unquoting a dropped path", () => {
    const { refs, cleanedText } = detectImageRefs('inspect "C:\\\\Screenshots\\\\My Shot.png" now');

    expect(refs).toEqual([{ kind: "file", value: "C:\\\\Screenshots\\\\My Shot.png" }]);
    expect(cleanedText).toBe("inspect now");
  });

  it("keeps finding a rooted path after an apostrophe in ordinary prose", () => {
    expect(detectImageRefs("here's /tmp/shot.png")).toEqual({
      refs: [{ kind: "file", value: "/tmp/shot.png" }],
      cleanedText: "here's"
    });
    expect(detectImageRefs("what's wrong in ./err.png?")).toEqual({
      refs: [{ kind: "file", value: "./err.png" }],
      cleanedText: "what's wrong in?"
    });
  });

  it("never takes a quoted sentence as a path, but still finds the rooted path inside it", () => {
    const { refs, cleanedText } = detectImageRefs('I said "look at /tmp/a.png" please');

    expect(refs).toEqual([{ kind: "file", value: "/tmp/a.png" }]);
    expect(cleanedText).toBe('I said "look at " please');
  });
});

describe("detectAttachmentRefs", () => {
  it("reads no attachment from pasted text, and still finds the ones that were typed", () => {
    const pasted = "wrote /tmp/out/report.pdf\n    and /tmp/out/voice.mp3 :  ok";
    expect(detectAttachmentRefs(`why? ${pasted}`, [pasted])).toEqual({ refs: [], cleanedText: `why? ${pasted}` });
    const typed = detectAttachmentRefs(`compare @brief.pdf ${pasted}`, [pasted]);
    expect(typed.refs).toEqual([{ kind: "file", value: "brief.pdf", modality: "file" }]);
    expect(typed.cleanedText).toBe(`compare ${pasted}`);
  });

  it("detects audio, video, and files alongside images", () => {
    const result = detectAttachmentRefs("review @recording.mp3, @clip.mp4 and @brief.pdf");
    expect(result.refs).toEqual([
      { kind: "file", value: "recording.mp3", modality: "audio" },
      { kind: "file", value: "clip.mp4", modality: "video" },
      { kind: "file", value: "brief.pdf", modality: "file" },
    ]);
    expect(result.cleanedText).toBe("review and");
  });

  it("leaves non-image links in the prompt for web_fetch and video_transcript", () => {
    for (const text of [
      "read https://example.com/docs/index.html",
      "summarize https://github.com/org/repo/blob/main/README.md please",
      "transcribe https://example.com/ep1.mp3",
    ]) {
      expect(detectAttachmentRefs(text)).toEqual({ refs: [], cleanedText: text });
    }
    expect(detectAttachmentRefs("see https://cdn.example.com/chart.png").refs).toEqual([
      { kind: "url", value: "https://cdn.example.com/chart.png" },
    ]);
  });

  it("keeps text and config file mentions for the file-mention reader", () => {
    for (const text of ["check @package.json", "read @notes.md and @schema.xml", "open @data.xlsx or @bundle.zip"]) {
      expect(detectAttachmentRefs(text)).toEqual({ refs: [], cleanedText: text });
    }
  });

  it("does not attach ordinary unrooted filenames in prose", () => {
    const text = "please summarize report.pdf and meeting.mp4";
    expect(detectAttachmentRefs(text)).toEqual({ refs: [], cleanedText: text });
  });
});

describe("detectAttachmentRefs with pasted paths", () => {
  it("attaches a dropped file of any supported type whose path is quoted or escaped", () => {
    expect(detectAttachmentRefs("read '/tmp/my notes/spec v2.pdf' please").refs).toEqual([{ kind: "file", value: "/tmp/my notes/spec v2.pdf", modality: "file" }]);
    expect(detectAttachmentRefs("play /tmp/voice\\ memo.mp3").refs).toEqual([{ kind: "file", value: "/tmp/voice memo.mp3", modality: "audio" }]);
    expect(detectAttachmentRefs("'/tmp/a.png is about /tmp/readme.txt'").refs).toEqual([{ kind: "file", value: "/tmp/a.png" }]);
  });
});

describe("hasImageRefs", () => {
  it("is true when an image ref is present and false otherwise", () => {
    expect(hasImageRefs("here is @pic.png")).toBe(true);
    expect(hasImageRefs("the logo.png in public/ is too big")).toBe(false);
    expect(hasImageRefs("just plain text, no images")).toBe(false);
    expect(hasImageRefs("a non-image file report.pdf")).toBe(false);
  });
});

describe("detectLocalImageAttachmentRefs", () => {
  it("accepts @ attachment syntax but ignores bare filenames and remote URLs", () => {
    expect(detectLocalImageAttachmentRefs(
      'compare logo.png with @./shots/new.webp and @"/tmp/My Image.png" plus https://cdn.test/a.png'
    ).map((ref) => ref.value).sort()).toEqual(["./shots/new.webp", "/tmp/My Image.png"]);
  });

  it("keeps ambiguous filenames as prose but detects rooted local image paths", () => {
    expect(detectLocalImageAttachmentRefs(
      "logo.png /tmp/private.png ./screenshots/failure.webp ../up.jpg ~/home.gif C:\\shots\\win.png \\\\server\\share\\unc.jpeg"
    ).map((ref) => ref.value)).toEqual([
      "/tmp/private.png",
      "./screenshots/failure.webp",
      "../up.jpg",
      "~/home.gif",
      "C:\\shots\\win.png",
      "\\\\server\\share\\unc.jpeg"
    ]);
  });
});

describe("loadImagePart", () => {
  it("yields a data: URL with the right mime for a real local file", async () => {
    const part: ImagePart = await loadImagePart({ kind: "file", value: pngPath });
    expect(part.type).toBe("image");
    expect(part.mimeType).toBe("image/png");
    expect(part.url).toBeUndefined();
    expect(typeof part.data).toBe("string");
    expect(part.imageDetail).toBe("original");
    // The provider reconstructs the data: URL from mimeType+data — verify that round-trips.
    const dataUrl = `data:${part.mimeType};base64,${part.data}`;
    expect(dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(part.data).toBe(PNG_B64);
  });

  it("passes a url straight through without fetching or base64", async () => {
    const part = await loadImagePart({ kind: "url", value: "https://h.test/x.gif" });
    expect(part).toEqual({ type: "image", url: "https://h.test/x.gif", imageDetail: "original" });
    expect(part.data).toBeUndefined();
  });

  it("loads local audio and PDF parts with MIME and filename metadata", async () => {
    const audioPath = join(tmpDir, "recording.mp3");
    const pdfPath = join(tmpDir, "brief.pdf");
    await writeFile(audioPath, Buffer.from("audio bytes"));
    await writeFile(pdfPath, Buffer.from("%PDF-1.7 fixture"));

    await expect(loadAttachmentPart({ kind: "file", value: audioPath })).resolves.toMatchObject({
      type: "audio", mimeType: "audio/mpeg", data: Buffer.from("audio bytes").toString("base64")
    });
    await expect(loadAttachmentPart({ kind: "file", value: pdfPath })).resolves.toMatchObject({
      type: "file", mimeType: "application/pdf", filename: "brief.pdf", data: Buffer.from("%PDF-1.7 fixture").toString("base64")
    });
  });

  it("accepts a valid static GIF through the shared byte validator", async () => {
    const gifPath = join(tmpDir, "still.gif");
    await writeFile(gifPath, Buffer.from(STATIC_GIF_B64, "base64"));

    const part = await loadImagePart({ kind: "file", value: gifPath });

    expect(part).toMatchObject({ type: "image", mimeType: "image/gif", imageDetail: "original" });
    expect(part.data).toBe(STATIC_GIF_B64);
  });

  it("rejects an animated GIF before it can reach a provider", async () => {
    const gifPath = join(tmpDir, "animated.gif");
    await writeFile(gifPath, Buffer.from([...GIF_HEADER_AND_TABLE, ...GIF_FRAME, ...GIF_FRAME, 0x3b]));

    await expect(loadImagePart({ kind: "file", value: gifPath })).rejects.toThrow(/animated or malformed GIF/i);
  });

  it("rejects an extension/signature mismatch", async () => {
    const mismatchedPath = join(tmpDir, "not-really-jpeg.jpg");
    await writeFile(mismatchedPath, Buffer.from(PNG_B64, "base64"));

    await expect(loadImagePart({ kind: "file", value: mismatchedPath })).rejects.toThrow(
      /extension\/signature mismatch/i
    );
  });

  it("rejects an oversized sparse file from metadata before reading its content", async () => {
    const sparsePath = join(tmpDir, "oversized.png");
    await writeFile(sparsePath, new Uint8Array());
    await truncate(sparsePath, VIEW_IMAGE_MAX_BYTES + 1);

    await expect(loadImagePart({ kind: "file", value: sparsePath })).rejects.toThrow(
      new RegExp(`${VIEW_IMAGE_MAX_BYTES}-byte attachment cap`)
    );
  });

  it("throws on a missing file (fail-closed)", async () => {
    await expect(loadImagePart({ kind: "file", value: join(tmpDir, "nope.png") })).rejects.toThrow(
      /could not read image file/
    );
  });

  it("throws on an unknown extension", async () => {
    await expect(loadImagePart({ kind: "file", value: "data.bin" })).rejects.toThrow(
      /unsupported attachment extension/
    );
  });
});

describe("buildMultimodalInput", () => {
  it("returns each loaded local file's base name, MIME type and bytes, for the browser upload store", async () => {
    const refs = [
      { kind: "file", value: pngPath } as const,
      { kind: "file", value: join(tmpDir, "missing.png") } as const,
      { kind: "url", value: "https://h.test/remote.png" } as const
    ];
    const result = await buildMultimodalInput("upload this", refs);
    expect(result.localFiles).toEqual([
      { name: "shot.png", mimeType: "image/png", bytes: Buffer.from(PNG_B64, "base64") }
    ]);
    const none = await buildMultimodalInput("plain message", []);
    expect(none.localFiles).toEqual([]);
  });

  it("rejects excessive local-or-URL image count before retaining any image parts", async () => {
    const refs = Array.from({ length: CHAT_IMAGE_INPUT_MAX_COUNT + 1 }, (_, index) => ({
      kind: "url" as const,
      value: `https://h.test/image-${index}.png`
    }));

    const result = await buildMultimodalInput("inspect these", refs);

    expect(result.loaded).toBe(0);
    expect(result.parts.filter((part) => part.type === "image")).toEqual([]);
    expect(result.errors).toEqual([
      expect.objectContaining({ message: expect.stringContaining(`${CHAT_IMAGE_INPUT_MAX_COUNT}-image limit`) })
    ]);
  });

  it("rejects repeated near-cap local payloads on aggregate size with no partial image retention", async () => {
    const nearCapPath = join(tmpDir, "near-cap.png");
    await writeFile(nearCapPath, Buffer.from(PNG_B64, "base64"));
    await truncate(nearCapPath, VIEW_IMAGE_MAX_BYTES);
    const refs = Array.from({ length: 3 }, () => ({ kind: "file" as const, value: nearCapPath }));
    expect(refs.length * VIEW_IMAGE_MAX_BYTES).toBeGreaterThan(CHAT_IMAGE_INPUT_MAX_RAW_BYTES);

    const result = await buildMultimodalInput("inspect repeated images", refs);

    expect(result.loaded).toBe(0);
    expect(result.parts.filter((part) => part.type === "image")).toEqual([]);
    expect(result.errors).toEqual([
      expect.objectContaining({ message: expect.stringContaining("aggregate raw attachment cap") })
    ]);
  });

  it("with one good + one missing ref returns 1 image part + 1 error and does not throw", async () => {
    const refs = [
      { kind: "file", value: pngPath } as const,
      { kind: "file", value: join(tmpDir, "missing.png") } as const
    ];
    const result = await buildMultimodalInput("describe this @shot.png", refs);

    expect(result.loaded).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.ref).toContain("missing.png");

    const imageParts = result.parts.filter((p) => p.type === "image");
    expect(imageParts).toHaveLength(1);
    expect(imageParts[0]?.mimeType).toBe("image/png");
  });

  it.skipIf(process.platform === "win32")(
    "rejects a FIFO after a valid image without hanging or losing the valid image",
    async () => {
      const fifoPath = join(tmpDir, "blocked.png");
      execFileSync("mkfifo", [fifoPath]);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const timedOut = new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            // If this regresses to a blocking FIFO open, pair it with a writer so the worker can
            // unwind after the assertion fails instead of pinning the test process indefinitely.
            void writeFile(fifoPath, Buffer.from(PNG_B64, "base64")).catch(() => undefined);
            reject(new Error("image input hung while opening a FIFO"));
          }, 1_000);
        });
        const result = await Promise.race([
          buildMultimodalInput("inspect these", [
            { kind: "file", value: pngPath },
            { kind: "file", value: fifoPath }
          ]),
          timedOut
        ]);

        expect(result.loaded).toBe(1);
        expect(result.parts.filter((part) => part.type === "image")).toHaveLength(1);
        expect(result.errors).toEqual([
          expect.objectContaining({ ref: fifoPath, message: expect.stringMatching(/not a regular file/i) })
        ]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    }
  );

  it("honors a turn cancellation before local image admission", async () => {
    const abort = new AbortController();
    const reason = new Error("cancel image turn");
    abort.abort(reason);

    await expect(
      buildMultimodalInput("inspect this", [{ kind: "file", value: pngPath }], { signal: abort.signal })
    ).rejects.toBe(reason);
  });

  it("includes a text part for the cleaned prose alongside the image", async () => {
    const { refs } = detectImageRefs("here is the @shot.png screenshot");
    // Point the detected ref at the real tmp file.
    const realRefs = refs.map((r) => ({ kind: r.kind, value: pngPath }) as const);
    const result = await buildMultimodalInput("here is the @shot.png screenshot", realRefs);

    const textParts = result.parts.filter((p) => p.type === "text");
    expect(textParts).toHaveLength(1);
    expect(textParts[0]?.type === "text" ? textParts[0].text : "").toContain("screenshot");
    expect(result.loaded).toBe(1);
  });

  it("with no refs returns just the text part", async () => {
    const result = await buildMultimodalInput("plain message", []);
    expect(result.loaded).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.parts).toHaveLength(1);
    expect(result.parts[0]?.type).toBe("text");
  });
});
