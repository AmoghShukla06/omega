import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createArtifactsSlashCommand } from "./artifact-surface.js";
import { createChatUploadAttachmentStore } from "./browser-upload-attachments.js";

function capture(): {
  readonly stdout: { write(value: string): boolean };
  readonly text: () => string;
} {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      },
    },
    text: () => buffer.join(""),
  };
}

describe("artifacts slash surface", () => {
  it("lists, queues, opens and deletes a durable upload", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-artifacts-"));
    try {
      const store = createChatUploadAttachmentStore({ persistenceRoot: root });
      store.add({ name: "notes.txt", mimeType: "text/plain", bytes: new Uint8Array([111, 107]) });
      const output = capture();
      const command = createArtifactsSlashCommand<void>({
        io: { stdout: output.stdout },
        json: false,
        store,
      });

      void command.run("/artifacts list", undefined);
      expect(output.text()).toContain("notes.txt");
      void command.run("/artifacts attach notes.txt", undefined);
      expect(store.takeQueuedAttachments?.()).toHaveLength(1);
      void command.run("/artifacts open notes.txt", undefined);
      expect(output.text()).toContain("Opened notes.txt");
      void command.run("/artifacts delete notes.txt", undefined);
      expect(store.listSaved?.()).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
