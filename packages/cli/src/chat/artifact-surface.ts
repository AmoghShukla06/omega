import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import type { ChatUploadAttachmentStore } from "./browser-upload-attachments.js";

export interface ArtifactsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly store?: ChatUploadAttachmentStore;
}

function artifactName(line: string): string {
  return line.trim().split(/\s+/u).slice(2).join(" ").trim();
}

/** The local, project-scoped upload library exposed by `/artifacts`. */
export function createArtifactsSlashCommand<Ctx>(
  input: ArtifactsSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/artifacts",
    aliases: ["/artifact"],
    summary:
      "list, open, attach or delete saved uploads — /artifacts [list|open|attach|delete] <name>",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const store = input.store;
      const args = line.trim().split(/\s+/u).slice(1);
      const action = (args[0] ?? "list").toLowerCase();
      const items = store?.listSaved?.() ?? [];
      if (action === "list") {
        if (input.json) {
          writeOut(input.io, `${JSON.stringify({ artifacts: { ok: true, items } })}\n`);
          return;
        }
        if (items.length === 0) {
          writeOut(
            input.io,
            "\n  No saved artifacts. Upload a file in a chat turn to save it here.\n",
          );
          return;
        }
        const rows = items
          .map((item) => `    ${item.name} · ${item.mimeType} · ${formatSize(item.size)}`)
          .join("\n");
        writeOut(
          input.io,
          `\n  Saved artifacts (${items.length}):\n${rows}\n  Use /artifacts attach <name> to make one available to the next turn.\n`,
        );
        return;
      }
      const name = artifactName(line);
      if (name.length === 0) {
        writeOut(
          input.io,
          input.json
            ? `${JSON.stringify({ artifacts: { ok: false, reason: "missing_name" } })}\n`
            : "\n  Usage: /artifacts [list|open|attach|delete] <name>\n",
        );
        return;
      }
      if (action === "attach") {
        const ok = store?.queueSaved?.(name) === true;
        writeOut(
          input.io,
          input.json
            ? `${JSON.stringify({ artifacts: { ok, action, name, ...(ok ? {} : { reason: "not_found" }) } })}\n`
            : ok
              ? `\n  Queued ${name} for the next turn.\n`
              : `\n  No saved artifact named ${name}.\n`,
        );
        return;
      }
      if (action === "open") {
        const opened = store?.openSaved?.(name);
        writeOut(
          input.io,
          input.json
            ? `${JSON.stringify({ artifacts: { ok: opened !== undefined, action, name, ...(opened !== undefined ? { path: opened } : { reason: "not_found" }) } })}\n`
            : opened !== undefined
              ? `\n  Opened ${name} at ${opened}\n`
              : `\n  No saved artifact named ${name}.\n`,
        );
        return;
      }
      if (action === "delete") {
        const ok = store?.deleteSaved?.(name) === true;
        writeOut(
          input.io,
          input.json
            ? `${JSON.stringify({ artifacts: { ok, action, name, ...(ok ? {} : { reason: "not_found" }) } })}\n`
            : ok
              ? `\n  Deleted ${name}.\n`
              : `\n  No saved artifact named ${name}.\n`,
        );
        return;
      }
      writeOut(
        input.io,
        input.json
          ? `${JSON.stringify({ artifacts: { ok: false, reason: "unknown_action", action } })}\n`
          : "\n  Usage: /artifacts [list|open|attach|delete] <name>\n",
      );
    },
  };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
