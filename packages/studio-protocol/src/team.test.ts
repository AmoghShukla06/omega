import { describe, expect, it, vi } from "vitest";
import { StudioClient } from "./client/client.js";
import { STUDIO_TEAM_METADATA_KEY, parseStudioTeamAddRequest, studioTeamAgentNotFoundMessage, studioTeamReceipt } from "./index.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";

const schemas = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } } as unknown as Parameters<typeof validateStudioJsonSchema>[2];
const check = (name: string, body: unknown) => validateStudioJsonSchema(STUDIO_COMPONENT_SCHEMAS[name] as unknown as Parameters<typeof validateStudioJsonSchema>[0], body, schemas);

describe("add an agent to an entry's team (MAQ4)", () => {
  it("words the receipts once, for the CLI, the server and the page", () => {
    expect(STUDIO_TEAM_METADATA_KEY).toBe("studioTeam");
    expect(studioTeamReceipt("Reviewer", "Desk", true)).toBe("Added Reviewer to the Desk team. Desk's agents can ask Reviewer.");
    expect(studioTeamReceipt("Reviewer", "Desk", false)).toBe("Reviewer is already on the Desk team.");
    expect(studioTeamAgentNotFoundMessage("Desk", "reviewer", "desk"))
      .toBe('Desk carries no agent "reviewer". Run omega team list --entry desk to see its agents.');
  });

  it("takes exactly { agentId }", () => {
    expect(parseStudioTeamAddRequest({ agentId: "reviewer" })).toEqual({ agentId: "reviewer" });
    expect(() => parseStudioTeamAddRequest({ agentId: "" })).toThrow("agentId");
    expect(() => parseStudioTeamAddRequest({ agentId: "a", extra: 1 })).toThrow('unknown field "extra"');
    expect(() => parseStudioTeamAddRequest(null)).toThrow();
    // Only the body's own agentId counts: an inherited one is not read.
    expect(() => parseStudioTeamAddRequest(Object.create({ agentId: "reviewer" }))).toThrow("agentId");
  });

  it("is the addTeamMember operation, and entries may list agents", () => {
    const op = (studioOpenApiDocument().paths as Record<string, Record<string, { operationId: string }>>)["/studio/v1/entries/{entryId}/team"]?.post;
    expect(op?.operationId).toBe("addTeamMember");
    expect(check("StudioTeamAddResult", { entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: true, receipt: "r" })).toEqual([]);
    expect(check("StudioTeamAddResult", { entryId: "desk", added: true, receipt: "r" })).not.toEqual([]);
    expect(check("StudioTeamAddRequest", { agentId: "reviewer" })).toEqual([]);
    const props = (STUDIO_COMPONENT_SCHEMAS.StudioEntry as { properties: Record<string, unknown> }).properties;
    expect(props.agents).toBeDefined();
  });

  it("posts the agent id to the entry's team route", async () => {
    const result = { entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: true, receipt: "Added Reviewer to the Desk team. Desk's agents can ask Reviewer." };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new StudioClient({ baseUrl: "http://127.0.0.1:1", fetch: fetchMock as unknown as typeof fetch });
    await expect(client.addTeamMember("desk", "reviewer")).resolves.toEqual(result);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe("http://127.0.0.1:1/studio/v1/entries/desk/team");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ agentId: "reviewer" });
  });
});
