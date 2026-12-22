import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildChatAttachmentInput, CHAT_ATTACHMENT_MAX_COUNT } from "./attachment-input.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function fixture(files: Record<string, string | Buffer>): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omega-chat-attachments-"));
  temporaryDirectories.push(directory);
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(path.join(directory, name), contents);
  }
  return directory;
}

describe("buildChatAttachmentInput", () => {
  it("keeps repeated attachments in order and converts text documents to text parts", async () => {
    const workspaceRoot = await fixture({
      "first.csv": "name,value\nalpha,1\n",
      "second.md": "# Notes\n",
    });

    const result = await buildChatAttachmentInput(
      [
        { kind: "file", path: "first.csv" },
        { kind: "file", path: "second.md" },
      ],
      { workspaceRoot },
    );

    expect(result.parts.map((part) => part.type)).toEqual(["text", "text"]);
    expect(result.parts.map((part) => (part.type === "text" ? part.text : ""))).toEqual([
      '<file name="first.csv" mimeType="text/csv">\nname,value\nalpha,1\n\n</file>',
      '<file name="second.md" mimeType="text/markdown">\n# Notes\n\n</file>',
    ]);
  });

  it("loads --image input as a real image content part", async () => {
    const workspaceRoot = await fixture({
      "pixel.png": Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    });

    const result = await buildChatAttachmentInput([{ kind: "image", path: "pixel.png" }], {
      workspaceRoot,
    });

    expect(result.parts).toHaveLength(1);
    expect(result.parts[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      imageDetail: "original",
    });
    expect((result.parts[0] as { data?: string }).data).toBeDefined();
  });

  it("names the file and byte limit instead of silently dropping an attachment", async () => {
    const workspaceRoot = await fixture({ "too-many.txt": "not used" });
    const refs = Array.from({ length: CHAT_ATTACHMENT_MAX_COUNT + 1 }, (_, index) => ({
      kind: "file" as const,
      path: `missing-${index}.txt`,
    }));

    await expect(buildChatAttachmentInput(refs, { workspaceRoot })).rejects.toThrow(
      `the limit is ${CHAT_ATTACHMENT_MAX_COUNT} files per turn`,
    );
  });
});
