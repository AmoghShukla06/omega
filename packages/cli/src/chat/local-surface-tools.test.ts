import { describe, expect, it } from "vitest";
import type { ToolDefinition } from "@omega/core";
import { buildLocalSurfaceTools, LOCAL_SURFACE_WEB_SEARCH_TOOL } from "./local-surface-tools.js";

/** A minimal stand-in for a surface's own base tool — only the name is load-bearing here. */
function toolNamed(name: string): ToolDefinition {
  return {
    name,
    description: `${name} (test double)`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({ ok: true })
  } as unknown as ToolDefinition;
}

const NO_PLATFORM = { tools: [], notes: [] };

describe("buildLocalSurfaceTools — the local-surface toolkit invariant", () => {
  it("gives a keyless surface a web_search, which is the divergence that shipped", async () => {
    // The GUI's whole toolkit was file/terminal tools plus fetch_url: no search of any kind, on a box
    // with no Brave key. This is the regression test for that exact shape.
    const base = ["file_read", "shell", "fetch_url"].map(toolNamed);

    const { tools, notes } = await buildLocalSurfaceTools(base, { env: {}, platform: NO_PLATFORM });

    expect(tools.map((tool) => tool.name)).toContain(LOCAL_SURFACE_WEB_SEARCH_TOOL);
    expect(notes.some((note) => note.startsWith(`${LOCAL_SURFACE_WEB_SEARCH_TOOL}: enabled`))).toBe(true);
  });

  it("does not shadow a configured provider: exactly one web_search when discovery supplied one", async () => {
    // Discovery contributes a Brave-backed web_search whenever the operator has a key. Appending the
    // keyless default unconditionally would leave two tools answering to one name and let dispatch
    // choose by position — silently demoting the provider the operator paid for.
    const platform = { tools: [toolNamed(LOCAL_SURFACE_WEB_SEARCH_TOOL)], notes: ["web_search: enabled (Brave)"] };

    const { tools, notes } = await buildLocalSurfaceTools([toolNamed("file_read")], { env: {}, platform });

    const searchTools = tools.filter((tool) => tool.name === LOCAL_SURFACE_WEB_SEARCH_TOOL);
    expect(searchTools).toHaveLength(1);
    expect(searchTools[0]?.description).toBe(`${LOCAL_SURFACE_WEB_SEARCH_TOOL} (test double)`);
    expect(notes.some((note) => note.includes("keyless default"))).toBe(false);
  });

  it("selects an explicitly configured fetch provider without changing search", async () => {
    const { notes } = await buildLocalSurfaceTools([toolNamed("file_read")], {
      env: { OMEGA_FETCH_PROVIDER: "firecrawl", FIRECRAWL_API_KEY: "fetch-key" },
      platform: NO_PLATFORM,
    });

    expect(notes.find((note) => note.startsWith("web_fetch:"))).toContain("Firecrawl");
  });

  it("does not shadow a base toolkit that already provides search", async () => {
    const base = [toolNamed("file_read"), toolNamed(LOCAL_SURFACE_WEB_SEARCH_TOOL)];

    const { tools } = await buildLocalSurfaceTools(base, { env: {}, platform: NO_PLATFORM });

    expect(tools.filter((tool) => tool.name === LOCAL_SURFACE_WEB_SEARCH_TOOL)).toHaveLength(1);
  });

  it("keeps the surface's own tools first and unperturbed, then discovery", async () => {
    const base = [toolNamed("file_read"), toolNamed("shell")];
    const platform = { tools: [toolNamed("browser_open")], notes: ["browser: enabled"] };

    const { tools } = await buildLocalSurfaceTools(base, { env: {}, platform });

    // `web_fetch` joins the keyless defaults for the same reason `web_search` does, and AFTER it:
    // search finds a page and fetch reads it, and shipping search alone left the agent able to find
    // an answer it could not open. The invariant this test actually guards — the surface's own tools
    // stay FIRST and unperturbed, discovery follows — is unchanged.
    expect(tools.map((tool) => tool.name)).toEqual([
      "file_read",
      "shell",
      "browser_open",
      LOCAL_SURFACE_WEB_SEARCH_TOOL,
      "web_fetch",
      "web_fetch_many"
    ]);
  });

  it("carries the discovery notes through, so an operator still sees why a capability is missing", async () => {
    const platform = { tools: [], notes: ["browser: unavailable (no Chromium)"] };

    const { notes } = await buildLocalSurfaceTools([toolNamed("file_read")], { env: {}, platform });

    expect(notes).toContain("browser: unavailable (no Chromium)");
  });
});
