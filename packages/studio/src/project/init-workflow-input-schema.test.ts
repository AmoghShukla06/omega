import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { studioEntrySchemas } from "../routes/schemas.js";
import { loadStudioProject } from "./entry-loader.js";
import { discoverStudioProject } from "./manifest.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("omega init workflow inputSchema discovery", () => {
  it("exposes the starter workflow request inputSchema through Studio project loading and entry schemas", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-init-wf-schema-"));
    dirs.push(dir);
    const requestSchema = {
      type: "object",
      properties: {
        request: {
          type: "string",
          title: "Request",
          description: "The request or question for the starter workflow.",
        },
      },
      required: ["request"],
    };
    await writeFile(
      path.join(dir, "omega.workflow.json"),
      JSON.stringify({
        id: "starter-workflow",
        name: "Starter Workflow",
        entryNodeIds: ["input"],
        outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input", config: { inputSchema: requestSchema } },
          { id: "final", kind: "output" },
        ],
        edges: [{ id: "e1", source: "input", target: "final" }],
        metadata: { source: "omega-init", inputSchema: requestSchema },
      }),
      "utf8",
    );

    const { project } = await loadStudioProject(discoverStudioProject(dir));
    const entry = project.entries.find((item) => item.id === "workflow");
    expect(entry?.body).toBeDefined();
    expect(entry?.inputSchema).toEqual(requestSchema);
    expect(studioEntrySchemas(entry!, entry!.body!).input).toEqual({
      source: "manifest",
      schema: requestSchema,
    });
  });
});
