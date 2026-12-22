// An entry's team under omega serve, where the entry's code runs in the worker (MAQ4): the parent lists the agents the
// worker described, POST /studio/v1/entries/{entryId}/team stores the membership, and the next run registers the added agent on the
// entry's own app in the worker, so the concierge's ask reaches it as an asked run of the same project. The membership survives a
// restart. Deterministic: scripted function model, installed-project layout (own Core copy), ephemeral port, temp dir.
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { getRunTraceTree, StudioClient } from "@omega/studio-protocol";
import { startAgentServer } from "./agent-server.js";

const entry = `
import { agent, createOmega } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const model = functionModel({ id: "team-worker-fixture", respond: async ({ agent, messages }) => {
  if (agent.id === "reviewer") return "Worker reviewer reply.";
  if (agent.id === "helper") return "ok";
  const results = messages.filter(message => message.role === "tool");
  if (results.length > 0) return "Concierge heard: " + String(results[0].content);
  return { content: "", toolCalls: [{ id: "ask-1", name: "ask_agent", arguments: { agent: "reviewer", request: "Please verify the report." } }] };
} });
export const concierge = agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id, memory: false });
const helper = agent({ id: "helper", name: "Helper", instructions: "Help too.", model: model.id, memory: false });
const reviewer = agent({ id: "reviewer", name: "Reviewer", instructions: "Review.", model: model.id, memory: false, askPolicy: { from: "none" } });
export const app = createOmega({ providers: [model], agents: [concierge, helper, reviewer], autoTracing: false });
`;

it("lists the worker's agents, adds one to the team, runs the ask in the same project and keeps the team across a restart", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-team-worker-"));
  let server: Awaited<ReturnType<typeof startAgentServer>> | undefined;
  try {
    const source = fileURLToPath(new URL("../../../core/", import.meta.url));
    const core = path.join(root, "node_modules", "@omega", "core");
    await mkdir(core, { recursive: true });
    await cp(path.join(source, "package.json"), path.join(core, "package.json"));
    await cp(path.join(source, "dist"), path.join(core, "dist"), { recursive: true });
    await symlink(path.join(source, "node_modules"), path.join(core, "node_modules"), "dir");
    await writeFile(path.join(root, "entry.mjs"), entry);
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "desk", kind: "agent", label: "Desk", module: "./entry.mjs", export: "concierge" }] }));
    const token = "team-worker-fixture";
    const boot = async () => {
      server = await startAgentServer({ projectPath: root, storePath: path.join(root, "runs.sqlite"), port: 0, token, studio: false,
        env: { HOME: root, PATH: path.dirname(process.execPath), OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" } });
      return new StudioClient({ baseUrl: `http://127.0.0.1:${server.port}`, token });
    };
    let client = await boot();
    const agents = async () => (await client.entries()).entries[0]?.agents;
    expect(await agents()).toEqual([{ id: "helper", name: "Helper", team: true }, { id: "reviewer", name: "Reviewer", team: false }]);

    const thread = await client.createThread({ entryId: "desk" });
    const before = await client.sendChatMessage(thread.id, { message: "Ask the Reviewer to check the report." });
    expect(String(before.output)).toContain("ask_refused_by_target");

    expect(await client.addTeamMember("desk", "reviewer")).toEqual({
      entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: true, receipt: "Added Reviewer to the Desk team. Desk's agents can ask Reviewer."
    });
    expect(await agents()).toEqual([{ id: "helper", name: "Helper", team: true }, { id: "reviewer", name: "Reviewer", team: true }]);
    await expect(client.addTeamMember("desk", "ghost")).rejects.toMatchObject({ status: 404, code: "agent_not_found" });

    const after = await client.sendChatMessage(thread.id, { message: "Ask the Reviewer to check the report." });
    expect(String(after.output)).toContain("Worker reviewer reply.");
    const tree = await getRunTraceTree(client, after.id);
    expect(tree.askedRuns?.[0]).toMatchObject({ askCallId: "ask-1", agentId: "reviewer", toRunId: expect.stringMatching(/^run_/) });
    await expect(client.getRun(tree.askedRuns![0]!.toRunId!)).resolves.toMatchObject({ status: "succeeded", askedBy: { runId: after.id, agentId: "concierge" } });

    await server!.close();
    client = await boot();
    expect(await agents()).toEqual([{ id: "helper", name: "Helper", team: true }, { id: "reviewer", name: "Reviewer", team: true }]);
    expect(await client.addTeamMember("desk", "reviewer")).toMatchObject({ added: false, receipt: "Reviewer is already on the Desk team." });
    const again = await client.sendChatMessage(thread.id, { message: "Ask the Reviewer to check the report." });
    expect(String(again.output)).toContain("Worker reviewer reply.");
  } finally {
    if (server !== undefined) await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
