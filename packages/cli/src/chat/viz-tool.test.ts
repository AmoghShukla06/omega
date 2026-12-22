import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, Sandbox } from "@omega/core";
import { createChatVisualizationTool } from "./viz-tool.js";

const MODEL_RESPONSE = JSON.stringify({
  title: "Quarterly revenue",
  charts: [
    {
      type: "bar",
      title: "Revenue",
      series: [
        {
          name: "Revenue",
          points: [
            { x: "Q1", y: 10 },
            { x: "Q2", y: 20 },
          ],
        },
      ],
    },
  ],
});

function provider(): ModelProvider {
  return {
    id: "test-viz-model",
    supports: ["text"],
    generate: async () => ({ content: MODEL_RESPONSE }),
  };
}

describe("createChatVisualizationTool", () => {
  it("generates and saves a self-contained HTML dashboard in the workspace", async () => {
    const writes = new Map<string, string>();
    const sandbox = {
      writeFile: vi.fn(async (filePath: string, content: string) => {
        writes.set(filePath, content);
      }),
    } as unknown as Sandbox;

    const result = (await createChatVisualizationTool(provider()).execute(
      { prompt: "Show quarterly revenue", filename: "revenue" },
      { sandbox } as never,
    )) as Record<string, unknown>;

    expect(result).toMatchObject({
      ok: true,
      kind: "viz",
      format: "html",
      path: "visualizations/revenue.html",
      title: "Quarterly revenue",
    });
    expect(writes.get("visualizations/revenue.html")).toContain("<svg");
    expect(writes.get("visualizations/revenue.html")).toContain("Quarterly revenue");
    expect(sandbox.writeFile).toHaveBeenCalledOnce();
  });

  it("supports a vector SVG export without requiring a rasterizer", async () => {
    const writes = new Map<string, string>();
    const sandbox = {
      writeFile: async (filePath: string, content: string) => {
        writes.set(filePath, content);
      },
    } as unknown as Sandbox;

    const result = (await createChatVisualizationTool(provider()).execute(
      { prompt: "Show quarterly revenue", format: "svg" },
      { sandbox } as never,
    )) as Record<string, unknown>;

    expect(result).toMatchObject({
      ok: true,
      format: "svg",
      path: "visualizations/quarterly-revenue.svg",
    });
    expect(writes.get("visualizations/quarterly-revenue.svg")).toMatch(/^<svg[\s\S]*<\/svg>$/);
  });

  it("rejects directory traversal in the optional filename", async () => {
    await expect(
      createChatVisualizationTool(provider()).execute(
        { prompt: "Show quarterly revenue", filename: "../revenue" },
        { sandbox: {} as Sandbox } as never,
      ),
    ).rejects.toThrow(/filename, not a path/);
  });
});
