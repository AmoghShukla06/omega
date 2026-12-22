import { describe, expect, it } from "vitest";
import {
  classifyMcpFailure,
  mcpFailureCatalogHintFor,
  mcpPlaceholderEnvKeys
} from "./mcp-failure-hints.js";

const stdio = (name: string, extra: Partial<Parameters<typeof classifyMcpFailure>[0]> = {}) => ({
  name,
  command: `${name}-mcp`,
  placeholderEnvKeys: [],
  ...extra
});

describe("classifyMcpFailure — the note IS the fix", () => {
  it("needs-key: an unsatisfied placeholder env var names the var and the /mcp key path", () => {
    const hint = classifyMcpFailure(
      stdio("notion", { placeholderEnvKeys: ["NOTION_TOKEN"] }),
      "server exited before responding",
      {}
    );
    expect(hint.kind).toBe("needs-key");
    expect(hint.headline).toBe(
      '  ⚠ MCP "notion" needs its key — set NOTION_TOKEN · fastest: /mcp key NOTION_TOKEN (input masked; saved locally for MCP authentication)'
    );
    expect(hint.details).toContain("MCP server 'notion' unavailable: server exited before responding");
    expect(hint.note).toBe(`${hint.headline}\n${hint.details}`);
  });

  it("needs-key: multiple missing vars are all named; /mcp key uses the first", () => {
    const hint = classifyMcpFailure(
      stdio("telegram", { placeholderEnvKeys: ["TG_APP_ID", "TG_APP_HASH"] }),
      "auth failed",
      {}
    );
    expect(hint.kind).toBe("needs-key");
    expect(hint.headline).toContain("set TG_APP_ID, TG_APP_HASH");
    expect(hint.headline).toContain("/mcp key TG_APP_ID");
  });

  it("a placeholder satisfied by the environment is NOT needs-key (falls through to the error shape)", () => {
    const hint = classifyMcpFailure(
      stdio("notion", { placeholderEnvKeys: ["NOTION_TOKEN"] }),
      "request timed out after 30000ms",
      { NOTION_TOKEN: "secret-value" }
    );
    expect(hint.kind).toBe("timeout");
    expect(hint.note).not.toContain("secret-value"); // never a secret VALUE in the note
  });

  it("a secret stored in-chat (mcp-secrets) also satisfies the requirement", () => {
    const hint = classifyMcpFailure(
      stdio("notion", { placeholderEnvKeys: ["NOTION_TOKEN"] }),
      "connection refused",
      {},
      undefined,
      new Set(["NOTION_TOKEN"])
    );
    expect(hint.kind).not.toBe("needs-key");
  });

  it("needs-oauth: a catalog oauth server points at its login flow + reconnect", () => {
    const hint = classifyMcpFailure(stdio("gmail"), "401 Unauthorized", {}, { auth: "oauth" });
    expect(hint.kind).toBe("needs-oauth");
    expect(hint.headline).toContain("OAuth login");
    expect(hint.headline).toContain("/mcp reconnect gmail");
  });

  it("local-setup: the catalog setup note IS the fix", () => {
    const hint = classifyMcpFailure(
      stdio("whatsapp"),
      "process exited with code 1",
      {},
      { auth: "local-setup", setupNote: "clone github.com/lharries/whatsapp-mcp, then point this at whatsapp-mcp-server" }
    );
    expect(hint.kind).toBe("local-setup");
    expect(hint.headline).toContain("clone github.com/lharries/whatsapp-mcp");
    expect(hint.headline).toContain("/mcp reconnect whatsapp");
  });

  it("spawn-missing: ENOENT names the missing command and the retry path", () => {
    const hint = classifyMcpFailure(
      { name: "fs", command: "mcp-server-filesystem", placeholderEnvKeys: [] },
      "spawn mcp-server-filesystem ENOENT",
      {}
    );
    expect(hint.kind).toBe("spawn-missing");
    expect(hint.headline).toBe(
      '  ⚠ MCP "fs" — command "mcp-server-filesystem" not found on PATH · install it, then /mcp reconnect fs (no restart needed)'
    );
  });

  it("spawn-missing beats needs-key: the binary must exist before any key matters", () => {
    const hint = classifyMcpFailure(
      { name: "gh", command: "gh-mcp", placeholderEnvKeys: ["GITHUB_TOKEN"] },
      "spawn gh-mcp ENOENT",
      {}
    );
    expect(hint.kind).toBe("spawn-missing");
  });

  it("spawn-missing with a catalog setup note shows the install note inline", () => {
    const hint = classifyMcpFailure(
      { name: "whatsapp", command: "uv", placeholderEnvKeys: [] },
      "spawn uv ENOENT",
      {},
      { auth: "local-setup", setupNote: "clone github.com/lharries/whatsapp-mcp" }
    );
    expect(hint.kind).toBe("spawn-missing");
    expect(hint.headline).toContain("setup: clone github.com/lharries/whatsapp-mcp");
  });

  it("rejected credential: keys look set but the server said 401 — names the var to update", () => {
    const hint = classifyMcpFailure(
      stdio("notion", { placeholderEnvKeys: ["NOTION_TOKEN"] }),
      "MCP HTTP 401: Unauthorized",
      { NOTION_TOKEN: "tok-value" }
    );
    expect(hint.kind).toBe("needs-key");
    expect(hint.headline).toContain("rejected its credential");
    expect(hint.headline).toContain("/mcp key NOTION_TOKEN");
    expect(hint.note).not.toContain("tok-value");
  });

  it("rejected credential without a known var falls back to reconnect guidance", () => {
    const hint = classifyMcpFailure(stdio("mystery"), "403 Forbidden", {});
    expect(hint.kind).toBe("needs-key");
    expect(hint.headline).toContain("/mcp reconnect mystery");
  });

  it("timeout: names the wait and the retry", () => {
    const hint = classifyMcpFailure(stdio("api"), "connect ETIMEDOUT 10.0.0.1:443", {});
    expect(hint.kind).toBe("timeout");
    expect(hint.headline).toContain("timed out before answering");
    expect(hint.headline).toContain("/mcp reconnect api");
  });

  it("not-mcp: an http endpoint answering with HTML/404 points at the endpoint path", () => {
    const hint = classifyMcpFailure(
      { name: "web", url: "https://example.com/api", placeholderEnvKeys: [] },
      "MCP HTTP 404: <!DOCTYPE html>",
      {}
    );
    expect(hint.kind).toBe("not-mcp");
    expect(hint.headline).toContain("https://example.com/api");
    expect(hint.headline).toContain("not with MCP");
  });

  it("not-mcp is http-only: a stdio parse error stays a plain fallback", () => {
    const hint = classifyMcpFailure(stdio("local"), "Unexpected token < in JSON at position 0", {});
    expect(hint.kind).toBe("unavailable");
  });

  it("fallback: unclassified errors keep the reconnect fix and the legacy details marker", () => {
    const hint = classifyMcpFailure(stdio("broken"), "connection refused", {});
    expect(hint.kind).toBe("unavailable");
    expect(hint.headline).toBe('  ⚠ MCP "broken" failed to connect · /mcp reconnect broken retries without a restart');
    expect(hint.details).toBe("    details: MCP server 'broken' unavailable: connection refused");
  });

  it("credential-store: an unreadable token file names the path and repair action", () => {
    const raw = 'MCP credential store is unreadable at "/tmp/omega/mcp-tokens.json"; fix its permissions or remove the file, then sign in again.';
    const hint = classifyMcpFailure(stdio("notion"), raw, {});
    expect(hint.kind).toBe("credential-store");
    expect(hint.headline).toContain("/tmp/omega/mcp-tokens.json");
    expect(hint.headline).toContain("fix its permissions or remove the file");
    expect(hint.headline).toContain("/mcp reconnect notion");
    expect(hint.details).toContain("MCP server 'notion' unavailable:");
  });

  it("details tail stays capped at 120 chars of raw error", () => {
    const raw = "x".repeat(500);
    const hint = classifyMcpFailure(stdio("big"), raw, {});
    expect(hint.details).toContain("x".repeat(120));
    expect(hint.details).not.toContain("x".repeat(121));
  });
});

describe("classifyMcpFailure — line surface never advertises TUI-only commands (REVIEW-20/33)", () => {
  it("needs-key on the line surface gets the export/env fix, not the /mcp key dead end", () => {
    // REVIEW-33 scenario: `omega chat --classic` prints the needs-key note; typing `/mcp key …`
    // there yields the invalid-args receipt, so the hint must name the shell path instead.
    const hint = classifyMcpFailure(
      stdio("notion", { placeholderEnvKeys: ["NOTION_TOKEN"] }),
      "server exited before responding",
      {},
      undefined,
      undefined,
      "line"
    );
    expect(hint.kind).toBe("needs-key");
    expect(hint.headline).toBe(
      '  ⚠ MCP "notion" needs its key — set NOTION_TOKEN · fastest: export NOTION_TOKEN=… in the shell that runs omega chat, then restart chat'
    );
    expect(hint.note).not.toContain("/mcp key");
    expect(hint.note).not.toContain("/mcp reconnect");
  });

  it("a rejected credential on the line surface points at the shell update, not /mcp key", () => {
    const hint = classifyMcpFailure(
      stdio("notion", { placeholderEnvKeys: ["NOTION_TOKEN"] }),
      "MCP HTTP 401: Unauthorized",
      { NOTION_TOKEN: "tok-value" },
      undefined,
      undefined,
      "line"
    );
    expect(hint.kind).toBe("needs-key");
    expect(hint.headline).toContain("export NOTION_TOKEN=… in your shell, then restart chat");
    expect(hint.note).not.toContain("/mcp key");
    expect(hint.note).not.toContain("tok-value");
  });

  it("every reconnect-style retry becomes a chat restart on the line surface (no circular hint)", () => {
    const cases = [
      classifyMcpFailure(stdio("fs"), "spawn fs-mcp ENOENT", {}, undefined, undefined, "line"),
      classifyMcpFailure(stdio("gmail"), "401 Unauthorized", {}, { auth: "oauth" }, undefined, "line"),
      classifyMcpFailure(stdio("whatsapp"), "exit 1", {}, { auth: "local-setup", setupNote: "clone the repo" }, undefined, "line"),
      classifyMcpFailure(stdio("api"), "connect ETIMEDOUT 10.0.0.1:443", {}, undefined, undefined, "line"),
      classifyMcpFailure({ name: "web", url: "https://example.com/api", placeholderEnvKeys: [] }, "MCP HTTP 404: <!DOCTYPE html>", {}, undefined, undefined, "line"),
      classifyMcpFailure(stdio("broken"), "connection refused", {}, undefined, undefined, "line")
    ];
    for (const hint of cases) {
      expect(hint.note).not.toContain("/mcp reconnect");
      expect(hint.headline).toContain("restart chat");
    }
  });

  it("the default surface stays interactive — existing TUI hints are unchanged", () => {
    const hint = classifyMcpFailure(stdio("broken"), "connection refused", {});
    expect(hint.headline).toContain("/mcp reconnect broken retries without a restart");
  });
});

describe("mcpPlaceholderEnvKeys", () => {
  it("returns only empty-string placeholder names (config-satisfied values are not credentials)", () => {
    expect(mcpPlaceholderEnvKeys({ NOTION_TOKEN: "", MODE: "fast" })).toEqual(["NOTION_TOKEN"]);
  });

  it("handles an absent env map", () => {
    expect(mcpPlaceholderEnvKeys(undefined)).toEqual([]);
  });
});

describe("mcpFailureCatalogHintFor", () => {
  it("maps a curated connector to auth + setup note (sms is local-setup)", () => {
    const hint = mcpFailureCatalogHintFor("sms");
    expect(hint?.auth).toBe("local-setup");
    expect(hint?.setupNote).toContain("<account_sid>/<api_key>:<api_secret>");
  });

  it("a withdrawn recipe's server is not a catalog connector any more", () => {
    expect(mcpFailureCatalogHintFor("whatsapp")).toBeUndefined();
  });

  it("returns undefined for a server the catalog does not know", () => {
    expect(mcpFailureCatalogHintFor("my-bespoke-server-xyz")).toBeUndefined();
  });
});
