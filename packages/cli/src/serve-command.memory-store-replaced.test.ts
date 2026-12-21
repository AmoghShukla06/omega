// (Console memory step 10): a fact omega chat corrected is marked on GET /studio/v1/memory/records of
// `omega serve --memory-store <path>`. The chat's remember tool writes Lisbon, recall answers its id, and remember with
// `replaces` writes Porto; the records answer keeps both, the older with `supersededBy` and the newer with `supersedes`.
// Deterministic fixture: the real chat tools on a sealed FileMemoryStore, real HTTP. Synthetic data only.
import { cpSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileMemoryStore, type JsonObject } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChatMemoryTools } from "./chat/memory-tools.js";
import { serveCommand } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

interface Served { readonly base: string; readonly token: string; readonly lines: string[]; close(): Promise<void> }

/** One `omega serve` on a copy of the serve fixture, under the package's ignored .omega/. */
async function serve(name: string, extra: (project: string) => readonly string[], setup?: (project: string) => void | Promise<void>): Promise<Served> {
  const port = await freePort();
  const project = fileURLToPath(new URL(`../.omega/serve-memory-replaced-${name}-${port}`, import.meta.url));
  cpSync(FIXTURE, project, { recursive: true });
  await setup?.(project);
  const tokenFile = path.join(project, ".omega", "serve", "token");
  const lines: string[] = [];
  const stop = new AbortController();
  const running = serveCommand(["--project", project, "--port", String(port), "--store", path.join(project, ".omega", "runs.sqlite"),
    "--token-file", tokenFile, "--create-token-file", "--grace-ms", "0", ...extra(project)],
  { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
  const base = `http://127.0.0.1:${port}`;
  let health: Response | undefined;
  for (let attempt = 0; attempt < 300 && health?.status !== 200; attempt += 1) {
    health = await fetch(`${base}/health`).catch(() => undefined);
    if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (health?.status !== 200) throw new Error(`omega serve did not start:\n${lines.join("\n")}`);
  return {
    base, token: readFileSync(tokenFile, "utf8").trim(), lines,
    close: async () => { stop.abort(); await running; rmSync(project, { recursive: true, force: true }); }
  };
}

interface WireRecord { readonly id: string; readonly content: string; readonly supersededBy?: string; readonly supersedes?: string }

describe("omega serve --memory-store marks a fact omega chat corrected", () => {
  let served: Served;
  let ids: { lisbon: string; porto: string; tea: string };
  beforeAll(async () => {
    served = await serve("on", (project) => ["--memory-store", path.join(project, ".omega", "chat-memory.json")], async (project) => {
      const memory = new FileMemoryStore(path.join(project, ".omega", "chat-memory.json"), { graph: true });
      const tools = (userId: string) => createChatMemoryTools({ memory, workspaceId: "ws-demo", agentId: "omega-chat", userId, sessionId: `sess-${userId}` });
      const call = (userId: string, name: string, input: JsonObject) => tools(userId).find((tool) => tool.name === name)!.execute(input, {} as unknown as Parameters<ReturnType<typeof createChatMemoryTools>[number]["execute"]>[1]);
      await call("dana", "remember", { fact: "Dana lives in Lisbon." });
      await call("dana", "remember", { fact: "Dana likes tea." });
      await call("erin", "remember", { fact: "Erin lives in Lisbon." });
      // The id the model reads from recall (a store's own id; the list below reads the same one).
      const found = (await call("dana", "recall", { query: "Where does Dana live? Lisbon" })) as { ids?: string[]; memories: string[] };
      const listed = async (content: string) => (await memory.list()).find((record) => record.content === content)!.id;
      const lisbon = found.ids?.[found.memories.indexOf("Dana lives in Lisbon.")] ?? await listed("Dana lives in Lisbon.");
      await call("dana", "remember", { fact: "Dana moved to Porto.", replaces: [lisbon] });
      ids = { lisbon, porto: await listed("Dana moved to Porto."), tea: await listed("Dana likes tea.") };
    });
  }, 120_000);
  afterAll(async () => { await served?.close(); }, 60_000);
  const records = async (query = "") => {
    const response = await fetch(`${served.base}/studio/v1/memory/records${query}`, { headers: { authorization: `Bearer ${served.token}` } });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json() as { records: WireRecord[] }).records;
  };

  it("RED-1160-REPLACED: the older fact answers supersededBy, the newer supersedes, both stay in the default read", async () => {
    for (const query of ["", "?ownerId=dana"]) {
      const answer = await records(query);
      const byId = new Map(answer.map((record) => [record.id, record] as const));
      expect(byId.get(ids.lisbon), query).toMatchObject({ content: "Dana lives in Lisbon.", supersededBy: ids.porto });
      expect(byId.get(ids.porto), query).toMatchObject({ content: "Dana moved to Porto.", supersedes: ids.lisbon });
      expect(byId.get(ids.tea), query).not.toHaveProperty("supersededBy");
      expect(byId.get(ids.tea), query).not.toHaveProperty("supersedes");
    }
  });

  it("RED-1160-REPLACED-TENANT: another owner's records name none of dana's ids", async () => {
    const erin = await records("?ownerId=erin");
    expect(erin.map((record) => record.content)).toEqual(["Erin lives in Lisbon."]);
    expect(erin[0]).not.toHaveProperty("supersededBy");
    for (const id of Object.values(ids)) expect(JSON.stringify(erin)).not.toContain(id);
  });
});
