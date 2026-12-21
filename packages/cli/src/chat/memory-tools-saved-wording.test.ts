import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import { createChatMemoryTools } from "./memory-tools.js";

// (walk-lead QC l4kl3, frozen step 7): with `omega chat --user lee --project acme` the remember result told the
// model the fact went to "project memory", and the model said "saved to this project's memory", which contradicts the
// per-user isolation in force. With a chat user id the result names whose memory it went to: "your memory in project
// <project>". Without one the project wording stays as it is. Evidence class: deterministic fixtures through the public
// tool and slash surfaces on FileMemoryStore / InMemoryMemoryStore. Synthetic data only.

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function storeFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-saved-"));
  dirs.push(dir);
  return path.join(dir, "chat-memory.json");
}

function rememberTool(deps: Parameters<typeof createChatMemoryTools>[0]) {
  return createChatMemoryTools(deps).find((tool) => tool.name === "remember")!;
}
const TOOL_CONTEXT = {} as Parameters<ReturnType<typeof rememberTool>["execute"]>[1];

describe("frozen 7: the remember result names whose memory the fact went to", () => {
  it("with a chat user id (disk store) the note says `to your memory in project acme (user lee)`, not project memory", async () => {
    const memory = new FileMemoryStore(await storeFile());
    const tool = rememberTool({
      memory,
      workspaceId: "acme",
      agentId: "omega-chat",
      userId: "lee",
    });
    const out = (await tool.execute({ fact: "Lee's manager is Ravi" }, TOOL_CONTEXT)) as {
      ok: boolean;
      note: string;
    };
    expect(out.ok).toBe(true);
    expect(out.note).toBe(
      "stored to your memory in project acme (user lee) and read back from disk; view with /memory",
    );
    expect(out.note).not.toMatch(/project memory/u);
    const [record] = await memory.list("user");
    expect({
      scope: record?.scope,
      ownerId: record?.ownerId,
      workspaceId: record?.workspaceId,
    }).toEqual({ scope: "user", ownerId: "lee", workspaceId: "acme" });
  });

  it("with a chat user id (a store that reads back from its cache) the note names the user's memory and the weaker check", async () => {
    const tool = rememberTool({
      memory: new InMemoryMemoryStore(),
      workspaceId: "acme",
      agentId: "omega-chat",
      userId: "lee",
    });
    const out = (await tool.execute({ fact: "Lee prefers short replies" }, TOOL_CONTEXT)) as {
      ok: boolean;
      note: string;
    };
    expect(out.ok).toBe(true);
    expect(out.note).toBe(
      "stored to your memory in project acme (user lee); this store cannot verify durability past its own cache; view with /memory",
    );
  });

  it("without a chat user id (or with an empty one) the note keeps the project wording", async () => {
    const memory = new FileMemoryStore(await storeFile());
    for (const deps of [
      { memory, workspaceId: "acme", agentId: "omega-chat" },
      { memory, workspaceId: "acme", agentId: "omega-chat", userId: "" },
    ]) {
      const out = (await rememberTool(deps).execute(
        { fact: `The project codename is ZZ1160${"userId" in deps ? " (empty id)" : ""}` },
        TOOL_CONTEXT,
      )) as { note: string }; // one fact per call, as an identical re-save writes nothing (memory-tools-remember-dedupe.test.ts)
      expect(out.note).toBe("stored and read back from disk — project memory; view with /memory");
    }
  });

  it("/remember with a chat user id says `Scoped to your memory in project <project> (user <id>)`; without one, this project", async () => {
    const run = async (userId: string | undefined): Promise<string> => {
      const chunks: string[] = [];
      const registry = new ChatSlashRegistry<void>().register(
        createMemoryTransparencySlashCommand<void>({
          memory: new InMemoryMemoryStore(),
          projectId: "acme",
          sessionId: "session-1",
          agentId: "omega-chat",
          json: false,
          io: {
            stdout: {
              write: (chunk: string) => {
                chunks.push(chunk);
                return true;
              },
            },
            env: {},
          },
          ...(userId !== undefined ? { userId } : {}),
        }),
      );
      expect(await registry.dispatch("/remember Lee's manager is Ravi", undefined)).toBe(true);
      return chunks.join("");
    };
    const lee = await run("lee");
    expect(lee).toContain(
      "  Scoped to your memory in project acme (user lee). Use /memory to see everything, /forget to erase (with proof).\n",
    );
    expect(lee).not.toContain("Scoped to this project");
    expect(await run(undefined)).toContain(
      "  Scoped to this project. Use /memory to see everything, /forget to erase (with proof).\n",
    );
  });
});
