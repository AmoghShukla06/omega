import { describe, expect, it } from "vitest";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import { loadEntryUi, loadUiBundle } from "./load.js";

// An id of "", "." or ".." cannot be sent as one URL path segment (the URL parser drops it), so it is refused before any request.
const BAD = ["", ".", ".."];

describe("ids in generated UI request paths", () => {
  const sent: string[] = [];
  const api = new StudioClient({
    baseUrl: "http://studio.example.test",
    token: "test-token",
    fetch: async (input: unknown) => {
      sent.push(new URL(String(input)).pathname);
      return Response.json({});
    },
  });
  const connection = {
    fetchText: async (path: string) => {
      sent.push(new URL(path, "http://studio.example.test").pathname);
      return "text";
    },
  };

  it("loadEntryUi", async () => {
    sent.length = 0;
    await loadEntryUi(api, "greet");
    expect(sent).toEqual(["/studio/v1/entries/greet/ui"]);
    for (const bad of BAD)
      await expect(loadEntryUi(api, bad), JSON.stringify(bad)).rejects.toThrow(StudioClientError);
    expect(sent).toHaveLength(1);
  });

  it("loadUiBundle", async () => {
    sent.length = 0;
    expect(await loadUiBundle(connection, "greet", "card.js")).toBe("text");
    expect(sent).toEqual(["/studio/v1/entries/greet/ui/card.js"]);
    for (const bad of BAD) {
      await expect(loadUiBundle(connection, bad, "card.js"), JSON.stringify(bad)).rejects.toThrow(
        StudioClientError,
      );
      await expect(loadUiBundle(connection, "greet", bad), JSON.stringify(bad)).rejects.toThrow(
        StudioClientError,
      );
    }
    expect(sent).toHaveLength(1);
  });
});
