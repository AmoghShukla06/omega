import { describe, expect, it } from "vitest";
import { parseMcpAddArgs } from "./mcp-add.js";

describe("parseMcpAddArgs", () => {
  it("parses a stdio server (name + command + args)", () => {
    const r = parseMcpAddArgs(["playwright", "npx", "-y", "@playwright/mcp@latest"]);
    expect(r).toEqual({
      ok: true,
      entry: { name: "playwright", command: "npx", trusted: false, args: ["-y", "@playwright/mcp@latest"] }
    });
  });

  it("collects repeated --env into an env map and keeps it off the args", () => {
    const r = parseMcpAddArgs(["gh", "npx", "server", "--env", "TOKEN=abc", "--env", "ORG=omega"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.entry).toMatchObject({ name: "gh", command: "npx", args: ["server"], env: { TOKEN: "abc", ORG: "omega" }, trusted: false });
  });

  it("keeps a local server's working directory in the entry", () => {
    const r = parseMcpAddArgs(["gh", "npx", "server", "--cwd", "/workspace/project"]);
    expect(r).toEqual({
      ok: true,
      entry: { name: "gh", command: "npx", args: ["server"], cwd: "/workspace/project", trusted: false }
    });
    expect(parseMcpAddArgs(["remote", "--url", "https://mcp.example", "--cwd", "/workspace"])).toMatchObject({ ok: false });
  });

  it("parses an http server via --url with headers + token-env", () => {
    const r = parseMcpAddArgs(["remote", "--url", "https://mcp.example.com/sse", "--header", "X-Org=omega", "--token-env", "REMOTE_TOKEN"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.entry).toEqual({
      name: "remote",
      url: "https://mcp.example.com/sse",
      trusted: false,
      authTokenEnv: "REMOTE_TOKEN",
      headers: { "X-Org": "omega" }
    });
  });

  it("ALWAYS sets trusted:false (an in-chat server is gated by default)", () => {
    const stdio = parseMcpAddArgs(["a", "cmd"]);
    const http = parseMcpAddArgs(["b", "--url", "http://x"]);
    expect(stdio.ok && stdio.entry.trusted).toBe(false);
    expect(http.ok && http.entry.trusted).toBe(false);
  });

  it("preserves '=' inside an env value (only splits on the first '=')", () => {
    const r = parseMcpAddArgs(["s", "cmd", "--env", "DSN=postgres://u:p@h/db?x=1"]);
    expect(r.ok && r.entry.env).toEqual({ DSN: "postgres://u:p@h/db?x=1" });
  });

  it("rejects a missing name", () => {
    expect(parseMcpAddArgs([])).toMatchObject({ ok: false });
    expect(parseMcpAddArgs(["--env", "A=1"])).toMatchObject({ ok: false });
  });

  it("rejects a stdio server with no command", () => {
    expect(parseMcpAddArgs(["lonely"])).toMatchObject({ ok: false });
  });

  it("rejects --url combined with a command (ambiguous transport)", () => {
    expect(parseMcpAddArgs(["x", "cmd", "--url", "http://y"])).toMatchObject({ ok: false });
  });

  it("rejects --header / --token-env on a stdio server", () => {
    expect(parseMcpAddArgs(["x", "cmd", "--header", "A=b"])).toMatchObject({ ok: false });
    expect(parseMcpAddArgs(["x", "cmd", "--token-env", "T"])).toMatchObject({ ok: false });
  });

  it("rejects malformed --env (no '=')", () => {
    expect(parseMcpAddArgs(["x", "cmd", "--env", "JUSTKEY"])).toMatchObject({ ok: false });
  });

  it("rejects an unknown flag", () => {
    expect(parseMcpAddArgs(["x", "cmd", "--wat"])).toMatchObject({ ok: false });
  });

  it("passes everything after a literal -- through as positional server args (QA #6)", () => {
    expect(parseMcpAddArgs(["x", "node", "server.js", "--env", "A=b", "--", "--port", "8080"])).toEqual({
      ok: true,
      entry: {
        name: "x",
        command: "node",
        trusted: false,
        args: ["server.js", "--port", "8080"],
        env: { A: "b" }
      }
    });
  });
});
