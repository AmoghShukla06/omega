import path from "node:path";
import { FileSystemMediaVault, type MemoryStore } from "@omega/core";
import { memoryMultimodalCommand } from "../memory-multimodal.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export interface MemoryIngestSlashCommandInput {
  readonly memory: MemoryStore;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly json: boolean;
  readonly io: ChatCommandIo;
  /** Read before each ingest: an incognito chat refuses it, because an ingest saves a copy of the file. */
  readonly isIncognito: () => boolean;
}

/** Ingest a document into the exact governed store that the current chat recalls. */
export function createMemoryIngestSlashCommand<Ctx>(
  input: MemoryIngestSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/ingest",
    summary: "ingest a document into this chat's memory — /ingest <file>",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const tokens = line.trim().split(/\s+/u).slice(1).filter(Boolean);
      const asJson = input.json || tokens.includes("--json");
      const fileArgs = tokens.filter((token) => token !== "--json");
      if (fileArgs.length !== 1 || fileArgs[0]!.startsWith("--")) {
        writeOut(
          input.io,
          asJson
            ? `${JSON.stringify({ ok: false, error: { code: "usage", message: "Usage: /ingest <file> [--json]" } })}\n`
            : "Usage: /ingest <file> [--json]\n",
        );
        return;
      }

      if (input.isIncognito()) {
        const message =
          "Nothing was ingested: this chat is incognito, and /ingest saves the document to memory. Start a chat without --incognito to ingest it.";
        writeOut(
          input.io,
          asJson
            ? `${JSON.stringify({ ok: false, error: { code: "incognito", message } })}\n`
            : `${message}\n`,
        );
        return;
      }

      await memoryMultimodalCommand(
        ["ingest", fileArgs[0]!, ...(asJson ? ["--json"] : [])],
        { stdout: input.io.stdout ?? process.stdout },
        {
          store: input.memory,
          vault: new FileSystemMediaVault(path.join(input.workspaceRoot, ".omega", "media-vault")),
          tenant: { scope: "workspace", workspaceId: input.projectId },
          ...(input.io.env !== undefined ? { env: input.io.env } : {}),
        },
      );
    },
  };
}
