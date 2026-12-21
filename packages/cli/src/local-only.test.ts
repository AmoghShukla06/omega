import { describe, expect, it } from "vitest";
import { filterLocalOnlyTools, isLocalOnlyMode } from "./local-only.js";

describe("local-only mode", () => {
  it("recognizes an explicit truthy switch and lets it be unset", () => {
    expect(isLocalOnlyMode({ OMEGA_LOCAL_ONLY: "1" })).toBe(true);
    expect(isLocalOnlyMode({ OMEGA_LOCAL_ONLY: "true" })).toBe(true);
    expect(isLocalOnlyMode({ OMEGA_LOCAL_ONLY: "0" })).toBe(false);
    expect(isLocalOnlyMode({})).toBe(false);
  });

  it("removes every built-in remote tool while preserving local tools", () => {
    const tools = [
      { name: "file_read" },
      { name: "web_search" },
      { name: "web_fetch" },
      { name: "web_fetch_many" },
      { name: "browser_open" },
      { name: "fetch_url" },
      { name: "terminal_exec" },
    ];
    expect(filterLocalOnlyTools(tools, { OMEGA_LOCAL_ONLY: "1" })).toEqual([
      { name: "file_read" },
      { name: "terminal_exec" },
    ]);
    expect(filterLocalOnlyTools(tools, {})).toEqual(tools);
  });
});
