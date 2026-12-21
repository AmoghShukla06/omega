import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MCP_SERVER_LOG_MAX_BYTES,
  appendMcpServerLog,
  formatMcpServerLog,
  mcpServerLogPath,
  readMcpServerLog,
  recordMcpServerFailure,
} from "./mcp-log-store.js";

describe("MCP server log store", () => {
  it("keeps a bounded, redacted per-server tail", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-mcp-logs-"));
    const env = { OMEGA_HOME: home, MCP_LOG_TOKEN: "super-secret-token-value" };
    try {
      appendMcpServerLog("docs/search", "token=super-secret-token-value\n", env, [
        env.MCP_LOG_TOKEN,
      ]);
      appendMcpServerLog("docs/search", "x".repeat(MCP_SERVER_LOG_MAX_BYTES + 100), env);

      const log = readMcpServerLog("docs/search", env);
      expect(Buffer.byteLength(log)).toBeLessThanOrEqual(MCP_SERVER_LOG_MAX_BYTES);
      expect(log).not.toContain(env.MCP_LOG_TOKEN);
      expect(log).toContain("x");
      expect(mcpServerLogPath("docs/search", env)).toContain("mcp-logs");
      expect(readFileSync(mcpServerLogPath("docs/search", env), "utf8")).toBe(log);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("records bridge failures and gives empty logs a useful receipt", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-mcp-logs-"));
    const env = { OMEGA_HOME: home };
    try {
      expect(formatMcpServerLog("missing", env)).toContain("none yet");
      recordMcpServerFailure("missing", "spawn failed: ENOENT", env);
      expect(formatMcpServerLog("missing", env)).toContain("spawn failed: ENOENT");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
