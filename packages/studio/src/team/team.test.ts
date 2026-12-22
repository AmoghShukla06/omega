// An entry's team (MAQ4): an agent whose code says `askPolicy: { from: "none" }` waits for a person to put it on the
// team. POST /studio/v1/entries/{entryId}/team stores the membership; every later run of the entry registers the agent on
// the entry's own app (policy workspace), so the concierge is offered `ask_agent` and its ask reaches the added agent in the
// same app. Deterministic: one scripted function model answers every agent by id; in-process Studio server; temp dir.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, ASK_AGENT_TOOL_NAME, createOmega, InMemoryTraceSink, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const toolTexts = (request: ModelRequest) => request.messages.filter((message) => message.role === "tool").map((message) => String(message.content));

async function start(options: { readonly shared?: boolean } = {}) {
  const offered: string[][] = [];
  const asked: string[] = [];
  const model = functionModel({
    id: "team-scripted",
    respond: (request) => {
      if (request.agent.id === "reviewer") { asked.push(request.agent.id); return "I verified the report."; }
      if (request.agent.id === "helper") return "ok";
      offered.push((request.tools ?? []).map((tool) => tool.name));
      const results = toolTexts(request);
      if (results.length > 0) return `Concierge heard: ${results[0]}`;
      if ((request.tools ?? []).some((tool) => tool.name === ASK_AGENT_TOOL_NAME)) {
        return { content: "", toolCalls: [{ id: "ask-1", name: ASK_AGENT_TOOL_NAME, arguments: { agent: "reviewer", request: "Please verify the report." } }] };
      }
      return "No ask tool offered.";
    }
  });
  const concierge = agent({ id: "concierge", name: "Concierge", model: model.id, instructions: "Help.", memory: false });
  const helper = agent({ id: "helper", model: model.id, instructions: "Help too.", memory: false });
  const reviewer = agent({ id: "reviewer", name: "Reviewer", model: model.id, instructions: "Review.", memory: false, askPolicy: { from: "none" } });
  const second = agent({ id: "second", name: "Second", model: model.id, instructions: "Help as well.", memory: false });
  const app = createOmega({ providers: [model], agents: [concierge, helper, reviewer, ...(options.shared ? [second] : [])], trace: new InMemoryTraceSink() });
  const dir = await mkdtemp(path.join(tmpdir(), "studio-team-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const project: StudioProject = {
    name: "team", root: dir, source: "manifest", secretValues: [],
    entries: [{ id: "desk", kind: "agent", label: "Desk", source: { module: "./desk.ts", export: "concierge" },
      body: loadChatAgentEntry(concierge, { module: { app }, where: "./desk.ts#concierge" }) },
    ...(options.shared ? [{ id: "other", kind: "agent" as const, label: "Other", source: { module: "./desk.ts", export: "second" },
      body: loadChatAgentEntry(second, { module: { app }, where: "./desk.ts#second" }) }] : [])]
  };
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: server.token }), offered, asked, store };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("an entry's team", () => {
  it("lists the agents the entry carries: its own agent is left out, a waiting one is not on the team", async () => {
    const { api } = await start();
    const { entries } = await api.entries();
    expect(entries[0]?.agents).toEqual([{ id: "helper", name: "helper", team: true }, { id: "reviewer", name: "Reviewer", team: false }]);
  });

  it("adds an agent once, says so the second time, and refuses an agent or an entry that is not there", async () => {
    const { api } = await start();
    expect(await api.addTeamMember("desk", "reviewer")).toEqual({
      entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: true, receipt: "Added Reviewer to the Desk team. Desk's agents can ask Reviewer."
    });
    expect(await api.addTeamMember("desk", "reviewer")).toEqual({
      entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: false, receipt: "Reviewer is already on the Desk team."
    });
    expect((await api.entries()).entries[0]?.agents).toEqual([{ id: "helper", name: "helper", team: true }, { id: "reviewer", name: "Reviewer", team: true }]);
    const unknownAgent = await refusal(api.addTeamMember("desk", "ghost"));
    expect([unknownAgent.status, unknownAgent.code]).toEqual([404, "agent_not_found"]);
    expect(unknownAgent.message).toBe('Desk carries no agent "ghost". Run omega team list --entry desk to see its agents.');
    const unknownEntry = await refusal(api.addTeamMember("nobody", "reviewer"));
    expect([unknownEntry.status, unknownEntry.code]).toEqual([404, "entry_not_found"]);
    // The entry's own agent is not a member to add.
    expect((await refusal(api.addTeamMember("desk", "concierge"))).code).toBe("agent_not_found");
  });

  it("stores nothing for an agent whose code lets the entry's agents ask it: it is on the team already", async () => {
    const { api, store } = await start();
    expect(await api.addTeamMember("desk", "helper")).toEqual({
      entryId: "desk", agent: { id: "helper", name: "helper" }, added: false, receipt: "helper is already on the Desk team."
    });
    expect(store.team.members("desk")).toEqual([]);
  });

  it("stores the add for a second entry on the same app after the first entry's run put the agent on its team", async () => {
    const { api, store } = await start({ shared: true });
    await api.addTeamMember("desk", "reviewer");
    await api.run({ entry: "desk", input: "Ask the Reviewer to check the report." });
    // The membership is per entry: the other entry's add is stored, whatever the shared app holds after the desk's run.
    expect((await api.addTeamMember("other", "reviewer")).added).toBe(true);
    expect(store.team.members("other")).toEqual(["reviewer"]);
  });

  it("keeps studioTeam for the server: a run request that sets it is refused", async () => {
    const { api } = await start();
    const error = await refusal(api.run({ entry: "desk", input: "hi", metadata: { studioTeam: ["reviewer"] } }));
    expect([error.status, error.code]).toEqual([400, "invalid_run"]);
    expect(error.details).toMatchObject({ field: "metadata.studioTeam", reserved: true });
  });

  it("refuses the concierge's ask before the add, and after it the ask reaches the added agent in the same app", async () => {
    const { api, offered, asked } = await start();
    // The reviewer's code policy is none: the concierge may ask (helper takes asks), the ask is refused, and the reviewer never runs.
    const before = await api.run({ entry: "desk", input: "Ask the Reviewer to check the report." });
    expect(String(before.output)).toContain("ask_refused_by_target");
    expect(asked).toEqual([]);
    await api.addTeamMember("desk", "reviewer");
    const after = await api.run({ entry: "desk", input: "Ask the Reviewer to check the report." });
    expect(offered.at(-1) ?? []).toContain(ASK_AGENT_TOOL_NAME);
    expect(String(after.output)).toContain("I verified the report.");
    expect(asked).toEqual(["reviewer"]);
  });
});
