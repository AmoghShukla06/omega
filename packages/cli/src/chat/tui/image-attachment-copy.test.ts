import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildMultimodalInput } from "../image-input.js";
import { formatAttachmentFailure, formatImageAttachmentFailure } from "./image-attachment-copy.js";

const dir = mkdtempSync(path.join(tmpdir(), "omega-image-copy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("formatImageAttachmentFailure (f0014)", () => {
  it("names the missing file instead of blaming the connection", async () => {
    const missing = `./${path.basename(dir)}-missing-shot.png`; // relative, never created
    const built = await buildMultimodalInput(`what is in @${missing}`, [{ kind: "file", value: missing }]);
    expect(built.errors).toHaveLength(1);
    const notice = formatImageAttachmentFailure(built.errors[0]!);
    expect(notice).toContain(`"${missing}" was not found`);
    // A path past the cap keeps its tail — the file name — not its head.
    const deep = `/tmp/${"nested/".repeat(20)}shot.png`;
    const deepNotice = formatImageAttachmentFailure({ ref: deep, message: `could not read image file "${deep}": ENOENT: no such file or directory` });
    expect(deepNotice).toMatch(/"…[^"]*\/nested\/shot\.png" was not found/u);
    expect(notice).toContain("Message held in composer; retry, remove the image, or send without it.");
    expect(notice).not.toMatch(/connection|TUI-FILE-001/iu);
  });

  it("keeps the loader's own reason for other failures", () => {
    const notice = formatImageAttachmentFailure({
      ref: "./huge.png",
      message: 'image exceeds the 5242880-byte attachment cap: "./huge.png". Downscale or crop it before attaching it.'
    });
    expect(notice).toContain('"./huge.png" could not be attached: image exceeds the 5242880-byte attachment cap');
  });

  it("uses generic copy for a non-image attachment failure", () => {
    const notice = formatAttachmentFailure({
      ref: "./recording.mp3",
      message: 'could not read attachment file "./recording.mp3": EACCES: permission denied'
    });
    expect(notice).toContain('"./recording.mp3" could not be read (permission denied)');
    expect(notice).toContain("Message held in composer; retry, remove the attachment, or send without it.");
  });

  it("describes a whole-turn cap without inventing a file name", () => {
    const notice = formatImageAttachmentFailure({
      ref: "<image-input>",
      message: "image input count exceeds the 8-image limit (9 requested); attach fewer images"
    });
    expect(notice).toBe(
      "⚠ images not attached — image input count exceeds the 8-image limit (9 requested); attach fewer images. Message held in composer; retry, remove the image, or send without it."
    );
  });
});
