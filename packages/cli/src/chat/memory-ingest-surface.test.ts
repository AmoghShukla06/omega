import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryIngestSlashCommand } from "./memory-ingest-surface.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("/ingest chat memory command", () => {
  it("writes to the chat store and makes the document recallable in the chat workspace", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-chat-ingest-"));
    tempDirs.push(workspaceRoot);
    const documentPath = path.join(workspaceRoot, "architecture.txt");
    writeFileSync(
      documentPath,
      "The chat recall architecture uses a governed workspace memory store.",
    );

    const memory = new InMemoryMemoryStore({ lexical: true, graph: true });
    let output = "";
    const command = createMemoryIngestSlashCommand({
      memory,
      workspaceRoot,
      projectId: "chat-project",
      json: false,
      isIncognito: () => false,
      io: {
        stdout: {
          write: (chunk: string) => {
            output += chunk;
            return true;
          },
        },
      },
    });

    await command.run(`/ingest ${documentPath}`, {} as never);

    expect(output).toContain("Ingested architecture.txt");
    const recalled = await memory.search({
      text: "governed workspace memory",
      scopes: ["workspace"],
      workspaceId: "chat-project",
      limit: 10,
    });
    expect(recalled.map((hit) => hit.record.content)).toContain(
      "The chat recall architecture uses a governed workspace memory store.",
    );
  });

  it("does not accept a second file or silently turn it into a different tenant", async () => {
    const memory = new InMemoryMemoryStore();
    let output = "";
    const command = createMemoryIngestSlashCommand({
      memory,
      workspaceRoot: "/tmp/omega-chat-ingest-test",
      projectId: "chat-project",
      json: false,
      isIncognito: () => false,
      io: {
        stdout: {
          write: (chunk: string) => {
            output += chunk;
            return true;
          },
        },
      },
    });

    await command.run("/ingest first.txt second.txt", {} as never);

    expect(output).toBe("Usage: /ingest <file> [--json]\n");
    expect(await memory.list("workspace", { identity: { workspaceId: "chat-project" } })).toEqual(
      [],
    );
  });

  it("refuses in an incognito chat before reading the file, and writes nothing", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-chat-ingest-"));
    tempDirs.push(workspaceRoot);
    writeFileSync(path.join(workspaceRoot, "note.txt"), "A private note.");
    writeFileSync(path.join(workspaceRoot, "report.pdf"), "%PDF-1.4\n% private\n%%EOF\n");
    writeFileSync(
      path.join(workspaceRoot, "photo.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const before = readdirSync(workspaceRoot, { recursive: true }).sort();
    const memory = new InMemoryMemoryStore();
    let output = "";
    let incognito = false;
    const command = createMemoryIngestSlashCommand({
      memory,
      workspaceRoot,
      projectId: "chat-project",
      json: false,
      // The switch is read at each call: /incognito can turn it on in a running chat.
      isIncognito: () => incognito,
      io: {
        stdout: {
          write: (chunk: string) => {
            output += chunk;
            return true;
          },
        },
      },
    });
    incognito = true;

    // A file that does not exist gets the same answer: the refusal comes before the read.
    for (const name of ["note.txt", "report.pdf", "photo.png", "missing.pdf"]) {
      output = "";
      await command.run(`/ingest ${path.join(workspaceRoot, name)}`, {} as never);
      expect(output, name).toContain("Nothing was ingested: this chat is incognito");
      output = "";
      await command.run(`/ingest ${path.join(workspaceRoot, name)} --json`, {} as never);
      expect(JSON.parse(output), name).toMatchObject({ ok: false, error: { code: "incognito" } });
    }

    expect(readdirSync(workspaceRoot, { recursive: true }).sort()).toEqual(before);
    expect(await memory.list("workspace", { identity: { workspaceId: "chat-project" } })).toEqual(
      [],
    );
  });
});
