import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

describe("taint MCP approval separator and refusal message without approveTool", () => {
  it("joins escalation with '; ' and includes escalation when approveTool is undefined", () => {
    const runtimePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "runtime.ts");
    const src = readFileSync(runtimePath, "utf8");
    expect(src).toContain('`${typeof policy === "string" && policy.trim() ? policy : `Remote MCP server ${ask.server} asks to call ${ask.tool}`}${escalation === undefined ? "" : `; ${escalation}`}`');
    expect(src).toContain('return { approved: false, reason: escalation ? `no approveTool is configured; ${escalation}` : "no approveTool is configured" };');
  });
});
