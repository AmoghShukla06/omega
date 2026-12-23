import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCommand } from "./mcp-command.js";

/**
 * `omega mcp` makes the (already-working) MCP stdio client discoverable + managed instead of
 * hand-edited JSON — the parity gap vs `claude mcp …`. These cover add/list/get/remove + the arg
 * parsing that must NOT leak flag values (--env/--scope) into the server's command args, and that the
 * written file is the exact `mcpServers` shape `loadChatConfig`/`pickChatConfig` consume.
 */
describe("omega mcp command", () => {
  let dir: string;
  const out: string[] = [];
  const io = () => ({ cwd: dir, stdout: (t: string) => out.push(t) });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-"));
    out.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const cfg = () => path.join(dir, ".omega", "chat.config.json");

  it("lists nothing helpfully when empty, then adds a server discoverable by chat config", async () => {
    expect(await mcpCommand(["list", "--scope", "project"], io())).toBe(0);
    expect(out.join("")).toContain("No MCP servers configured");

    out.length = 0;
    const code = await mcpCommand(
      ["add", "filesystem", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp", "--scope", "project"],
      io()
    );
    expect(code).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers).toEqual([
      { name: "filesystem", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
    ]);
  });

  it("does NOT leak --env / --scope values into the command args, and captures env + trusted", async () => {
    await mcpCommand(
      ["add", "fs2", "npx", "-y", "pkg", "/data", "--env", "FOO=bar", "--env", "BAZ=qux", "--trusted", "--scope", "project"],
      io()
    );
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({
      name: "fs2",
      command: "npx",
      args: ["-y", "pkg", "/data"], // NOT "FOO=bar" / "project"
      env: { FOO: "bar", BAZ: "qux" },
      trusted: true
    });
  });

  it.each([
    ["add files true --scope project", '{\n  // ours\n  "backend": "openai"\n}\n'],
    ["add-json files {\"command\":\"true\"} --scope project", '{ "backend": "openai", }\n'],
  ])("%s leaves a config file it cannot read as it was, and says so", async (command, text) => {
    await mkdir(path.dirname(cfg()), { recursive: true });
    await writeFile(cfg(), text);
    expect(await mcpCommand(command.split(" "), io())).toBe(1);
    expect(await readFile(cfg(), "utf8")).toBe(text);
    expect(await readdir(path.dirname(cfg()))).toEqual(["chat.config.json"]);
    expect(out.join("")).toMatch(/^omega mcp: refusing to overwrite .*not valid JSON/);
  });

  it("adds to a blank config file", async () => {
    await mkdir(path.dirname(cfg()), { recursive: true });
    await writeFile(cfg(), "\n");
    expect(await mcpCommand(["add", "files", "true", "--scope", "project"], io())).toBe(0);
    expect(JSON.parse(await readFile(cfg(), "utf8"))).toEqual({ mcpServers: [{ name: "files", command: "true" }] });
  });

  it("persists --cwd for a local server and rejects it for a remote server", async () => {
    expect(await mcpCommand(["add", "repo", "node", "server.js", "--cwd", "/workspace/repo", "--scope", "project"], io())).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "repo", command: "node", args: ["server.js"], cwd: "/workspace/repo" });

    out.length = 0;
    expect(await mcpCommand(["add", "remote", "--url", "https://mcp.example", "--cwd", "/workspace", "--scope", "project"], io())).toBe(2);
    expect(out.join("")).toContain("--cwd applies to local stdio servers");
  });

  it("get + remove operate on the named server; remove reports unknown", async () => {
    await mcpCommand(["add", "a", "cmd-a", "--scope", "project"], io());
    await mcpCommand(["add", "b", "cmd-b", "--scope", "project"], io());

    out.length = 0;
    expect(await mcpCommand(["get", "b", "--scope", "project"], io())).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ name: "b", command: "cmd-b" });

    expect(await mcpCommand(["remove", "a", "--scope", "project"], io())).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers.map((s: { name: string }) => s.name)).toEqual(["b"]);

    out.length = 0;
    expect(await mcpCommand(["remove", "nope", "--scope", "project"], io())).toBe(1);
    expect(out.join("")).toContain("No MCP server 'nope'");
  });

  it("adds a REMOTE (http) server via --url with auth-token-env + headers (not a command)", async () => {
    const code = await mcpCommand(
      ["add", "web", "--url", "https://mcp.example/mcp", "--auth-token-env", "WEB_MCP_TOKEN", "--header", "X-Tenant=acme", "--trusted", "--scope", "project"],
      io()
    );
    expect(code).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({
      name: "web",
      url: "https://mcp.example/mcp",
      authTokenEnv: "WEB_MCP_TOKEN",
      headers: { "X-Tenant": "acme" },
      trusted: true
    });
    expect(written.mcpServers[0].command).toBeUndefined(); // remote => no command
  });

  it("re-adding a server on the same origin merges partial edits without dropping auth or tool selection", async () => {
    await mcpCommand(
      [
        "add", "web", "--url", "https://mcp.example/mcp", "--auth-token-env", "WEB_MCP_TOKEN",
        "--header", "X-Old=keep", "--oauth-authorize", "https://auth.example/authorize",
        "--oauth-token", "https://auth.example/token", "--oauth-client-id", "client-1",
        "--oauth-scope", "read", "--trusted", "--scope", "project"
      ],
      io()
    );
    const { writeFile } = await import("node:fs/promises");
    const initial = JSON.parse(await readFile(cfg(), "utf8")) as {
      mcpServers: Array<Record<string, unknown>>;
    };
    const initialServer = initial.mcpServers.at(0);
    if (initialServer === undefined) throw new Error("expected the first MCP server");
    Object.assign(initialServer, {
      enabled: false,
      enabledTools: ["read"],
      disabledTools: ["write"]
    });
    await writeFile(cfg(), JSON.stringify(initial), "utf8");

    await mcpCommand(
      ["add", "web", "--url", "https://mcp.example/v2", "--header", "X-New=added", "--scope", "project"],
      io()
    );

    const updated = JSON.parse(await readFile(cfg(), "utf8")) as { mcpServers: Array<Record<string, unknown>> };
    expect(updated.mcpServers).toEqual([{
      name: "web",
      url: "https://mcp.example/v2",
      authTokenEnv: "WEB_MCP_TOKEN",
      headers: { "X-Old": "keep", "X-New": "added" },
      oauth: {
        authorizeUrl: "https://auth.example/authorize",
        tokenUrl: "https://auth.example/token",
        clientId: "client-1",
        scopes: ["read"]
      },
      enabled: false,
      enabledTools: ["read"],
      disabledTools: ["write"]
    }]);
    expect(out.join("")).toContain("gated");
  });

  it("re-adding a name for a different URL origin carries no credentials or trust there", async () => {
    await mcpCommand(
      [
        "add", "web", "--url", "https://a.example/mcp", "--auth-token-env", "WEB_MCP_TOKEN",
        "--header", "Authorization=Bearer X", "--oauth-client-id", "client-1", "--trusted", "--scope", "project"
      ],
      io()
    );
    out.length = 0;
    expect(await mcpCommand(["add", "web", "--url", "https://b.example/mcp", "--scope", "project"], io())).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers).toEqual([{ name: "web", url: "https://b.example/mcp" }]);
    expect(out.join("")).toContain("gated");
  });

  it("re-adding a name for a different command drops the old trust and env", async () => {
    await mcpCommand(["add", "local", "--env", "API_KEY=secret", "--trusted", "--scope", "project", "node", "server.js"], io());
    await mcpCommand(["add", "local", "--scope", "project", "node", "other.js"], io());
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers).toEqual([{ name: "local", command: "node", args: ["other.js"] }]);
  });

  it("add-json accepts stdio and remote manifest shapes", async () => {
    const code = await mcpCommand(
      ["add-json", "local", '{"command":"node","args":["server.js"],"trusted":true}', "--scope", "project"],
      io()
    );
    expect(code).toBe(0);
    expect(await mcpCommand(
      ["add-json", "remote", '{"url":"https://mcp.example/mcp","transport":"sse","headers":{"X-Tenant":"acme"},"oauth":{"clientId":"client"}}', "--scope", "project"],
      io()
    )).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers).toEqual([
      { name: "local", command: "node", args: ["server.js"], trusted: true },
      { name: "remote", url: "https://mcp.example/mcp", transport: "sse", headers: { "X-Tenant": "acme" }, oauth: { clientId: "client" } }
    ]);
  });

  it("add-json imports a single common mcpServers map without an explicit name", async () => {
    expect(await mcpCommand(
      ["add-json", '{"mcpServers":{"remote":{"url":"https://mcp.example/mcp","headers":{"X-Org":"omega"}}}}', "--scope", "project"],
      io()
    )).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "remote", url: "https://mcp.example/mcp", headers: { "X-Org": "omega" } });
  });

  it("preserves existing settings when re-adding a server", async () => {
    await mcpCommand(["add-json", "remote", '{"url":"https://mcp.example/mcp","enabled":false,"enabledTools":["search"],"headers":{"X-Org":"omega"}}', "--scope", "project"], io());
    await mcpCommand(["add", "remote", "--url", "https://mcp.example/mcp", "--scope", "project"], io());
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toMatchObject({ name: "remote", url: "https://mcp.example/mcp", enabled: false, enabledTools: ["search"], headers: { "X-Org": "omega" } });
  });

  it("edits one field without dropping credentials or tool filters", async () => {
    await mcpCommand(["add-json", "remote", '{"url":"https://old.example/mcp","enabled":false,"disabledTools":["write"],"headers":{"Authorization":"Bearer token"}}', "--scope", "project"], io());
    expect(await mcpCommand(["edit", "remote", "--set", "url=https://old.example/v2", "--scope", "project"], io())).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "remote", url: "https://old.example/v2", enabled: false, disabledTools: ["write"], headers: { Authorization: "Bearer token" } });
  });

  it("an edit to a new URL origin drops trust and credentials unless the same edit sets them", async () => {
    await mcpCommand(["add-json", "remote", '{"url":"https://old.example/mcp","trusted":true,"authTokenEnv":"TOKEN","headers":{"Authorization":"Bearer token"}}', "--scope", "project"], io());
    expect(await mcpCommand(["edit", "remote", "--set", "url=https://new.example/mcp", "--set", "headers.X-Org=acme", "--scope", "project"], io())).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "remote", url: "https://new.example/mcp", headers: { "X-Org": "acme" } });
  });

  it("an edit to new stdio args drops trust and env, as a new command would, unless the same edit sets them", async () => {
    await mcpCommand(["add-json", "fs", '{"command":"npx","args":["-y","pkg-a"],"trusted":true,"env":{"API_KEY":"secret"}}', "--scope", "project"], io());
    expect(await mcpCommand(["edit", "fs", "--set", 'args=["-y","pkg-b"]', "--scope", "project"], io())).toBe(0);
    let written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "fs", command: "npx", args: ["-y", "pkg-b"] });

    await mcpCommand(["add-json", "fs", '{"command":"npx","args":["-y","pkg-a"],"trusted":true,"env":{"API_KEY":"secret","KEEP":"1"}}', "--scope", "project"], io());
    expect(await mcpCommand(["edit", "fs", "--set", 'args=["-y","pkg-b"]', "--set", "trusted=true", "--set", "env.OTHER=v", "--scope", "project"], io())).toBe(0);
    written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "fs", command: "npx", args: ["-y", "pkg-b"], trusted: true, env: { OTHER: "v" } });

    // The same command line keeps both: an unrelated edit is not a new server.
    await mcpCommand(["add-json", "fs", '{"command":"npx","args":["-y","pkg-a"],"trusted":true,"env":{"API_KEY":"secret"}}', "--scope", "project"], io());
    expect(await mcpCommand(["edit", "fs", "--set", 'args=["-y","pkg-a"]', "--set", 'disabledTools=["write"]', "--scope", "project"], io())).toBe(0);
    written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "fs", command: "npx", args: ["-y", "pkg-a"], trusted: true, env: { API_KEY: "secret" }, disabledTools: ["write"] });
  });

  it("an edit that moves a stdio server to a URL leaves its env and trust behind", async () => {
    await mcpCommand(["add-json", "svc", '{"command":"node","args":["s.js"],"trusted":true,"env":{"API_KEY":"secret"}}', "--scope", "project"], io());
    expect(await mcpCommand(["edit", "svc", "--set", "url=https://mcp.example/mcp", "--scope", "project"], io())).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "svc", url: "https://mcp.example/mcp" });
  });

  it("edits one nested header or env value in place", async () => {
    await mcpCommand(["add-json", "remote", '{"url":"https://mcp.example/mcp","headers":{"X-Org":"omega"}}', "--scope", "project"], io());
    await mcpCommand(["add-json", "local", '{"command":"node","env":{"K":"v","KEEP":"1"}}', "--scope", "project"], io());
    expect(await mcpCommand(["edit", "remote", "--set", "headers.X-New=1", "--scope", "project"], io())).toBe(0);
    expect(await mcpCommand(["edit", "local", "--set", "env.K=", "--scope", "project"], io())).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0].headers).toEqual({ "X-Org": "omega", "X-New": "1" });
    expect(written.mcpServers[1].env).toEqual({ KEEP: "1" });
  });

  it("refuses an edit that would leave a server with neither a command nor a URL", async () => {
    await mcpCommand(["add-json", "remote", '{"url":"https://mcp.example/mcp"}', "--scope", "project"], io());
    expect(await mcpCommand(["edit", "remote", "--set", "url=", "--scope", "project"], io())).toBe(2);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "remote", url: "https://mcp.example/mcp" });
  });

  it("lists and updates one server's per-tool selection without changing its transport config", async () => {
    await mcpCommand(["add", "demo", "demo-mcp", "--scope", "project"], io());
    out.length = 0;
    const code = await mcpCommand(["tools", "demo", "--disable", "read", "--scope", "project", "--json"], {
      ...io(),
      mcpClientFactory: () => ({
        listTools: async () => [
          { name: "read", description: "read data", inputSchema: { type: "object" as const } },
          { name: "write", description: "write data", inputSchema: { type: "object" as const } }
        ],
        callTool: async () => ({ content: [] })
      })
    });
    expect(code).toBe(0);
    const receipt = JSON.parse(out.join(""));
    expect(receipt).toMatchObject({ protocol: "omega-mcp-tools/v1", status: "updated", server: "demo", selection: { disabledTools: ["read"] } });
    expect(receipt.tools).toEqual([
      { name: "read", grade: "read-only", enabled: false },
      { name: "write", grade: "mutating", enabled: true }
    ]);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({ name: "demo", command: "demo-mcp", disabledTools: ["read"] });
  });

  it("lead ruling 183 (Q14): where trust is granted, one sentence says what it changes for the read-only tools", async () => {
    const sentence = "Tools it marks read-only and not destructive run without an approval card in the default, auto-edit and full-access modes, and /mode plan refuses them.";
    const said = async (args: string[]): Promise<string> => {
      out.length = 0;
      expect(await mcpCommand(args, io())).toBe(0);
      return out.join("");
    };
    const local = await said(["add", "tracker", "node", "tracker.js", "--trusted", "--scope", "project"]);
    expect(local).toContain(`Added MCP server 'tracker' (project scope, trusted). ${sentence}\nnote: project-scope servers never auto-load`);
    const remote = await said(["add", "web", "--url", "https://mcp.example/mcp", "--trusted", "--scope", "project"]);
    expect(remote).toContain(`Added remote MCP server 'web' → https://mcp.example/mcp (http, project scope, trusted). ${sentence}\n`);
    const json = await said(["add-json", "blob", '{"command":"node","args":["s.js"],"trusted":true}', "--scope", "project"]);
    expect(json).toContain(`Added MCP server 'blob' from JSON (project scope). ${sentence}\n`);
    // A gated server's line says nothing about it.
    expect(await said(["add", "plain", "node", "plain.js", "--scope", "project"])).not.toContain("approval card");
    expect(await said(["add-json", "plain2", '{"command":"node"}', "--scope", "project"])).not.toContain("approval card");
  });

  it("fails CLOSED on an unknown --flag instead of registering its value as an arg (QA #6)", async () => {
    const { access } = await import("node:fs/promises");
    const code = await mcpCommand(
      ["add", "demo", "echo", "hello", "--workspace", "/tmp/x", "--scope", "project"],
      io()
    );
    expect(code).toBe(2);
    const text = out.join("");
    expect(text).toContain("--workspace"); // names the offending flag
    expect(text).toContain("Supported flags:");
    expect(text).toContain("--env");
    expect(text).not.toContain("Added"); // no success receipt
    await expect(access(cfg())).rejects.toThrow(); // nothing was written
  });

  it("treats everything after a literal -- as positional passthrough (even --flags)", async () => {
    const code = await mcpCommand(
      ["add", "svc", "node", "server.js", "--scope", "project", "--", "--port", "8080", "--scope", "prod"],
      io()
    );
    expect(code).toBe(0);
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0]).toEqual({
      name: "svc",
      command: "node",
      // flags after `--` reach the server verbatim; the pre-`--` --scope still picked the project file
      args: ["server.js", "--port", "8080", "--scope", "prod"]
    });
  });

  it("add-json rejects unknown flags outside the JSON blob", async () => {
    const { access } = await import("node:fs/promises");
    const code = await mcpCommand(
      ["add-json", "svc", '{"command":"node"}', "--frobnicate", "--scope", "project"],
      io()
    );
    expect(code).toBe(2);
    expect(out.join("")).toContain("--frobnicate");
    expect(out.join("")).toContain("Supported flags:");
    await expect(access(cfg())).rejects.toThrow();
  });

  it("preserves an existing nested `chat` config shape when writing", async () => {
    // pre-seed a config that nests under `chat` (the shape pickChatConfig prefers)
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(path.join(dir, ".omega"), { recursive: true });
    await writeFile(cfg(), JSON.stringify({ chat: { model: "claude-sonnet-4-6" } }), "utf8");
    await mcpCommand(["add", "x", "cmd-x", "--scope", "project"], io());
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.chat.model).toBe("claude-sonnet-4-6"); // preserved
    expect(written.chat.mcpServers[0].name).toBe("x"); // written where pickChatConfig reads it
  });

  it("`get` never prints env or header VALUES, in text or --json; names stay visible (MZ-05)", async () => {
    await mcpCommand(["add", "gh", "node", "echo-mcp.mjs", "--env", "GITHUB_TOKEN=ghp_FAKESECRET123", "--scope", "project"], io());
    await mcpCommand(["add", "remote", "--url", "https://x.invalid/mcp", "--header", "Authorization=Bearer SECRETHDR", "--scope", "project"], io());

    for (const argv of [["get", "gh"], ["get", "gh", "--json"], ["get", "remote"], ["get", "remote", "--json"]]) {
      out.length = 0;
      expect(await mcpCommand([...argv, "--scope", "project"], io()), argv.join(" ")).toBe(0);
      const text = out.join("");
      expect(text, argv.join(" ")).not.toContain("ghp_FAKESECRET123");
      expect(text, argv.join(" ")).not.toContain("SECRETHDR");
    }

    out.length = 0;
    await mcpCommand(["get", "gh", "--scope", "project"], io());
    expect(JSON.parse(out.join(""))).toMatchObject({ name: "gh", command: "node", env: { GITHUB_TOKEN: "[redacted]" } });

    out.length = 0;
    await mcpCommand(["get", "remote", "--json", "--scope", "project"], io());
    const receipt = JSON.parse(out.join(""));
    expect(receipt.server).toMatchObject({ name: "remote", url: "https://x.invalid/mcp", headers: { Authorization: "[redacted]" } });
    expect(receipt.safety).toEqual({ secretValuesPrinted: false });

    // Display-only: the stored config still carries the real values the chat bridge needs.
    const written = JSON.parse(await readFile(cfg(), "utf8"));
    expect(written.mcpServers[0].env.GITHUB_TOKEN).toBe("ghp_FAKESECRET123");
    expect(written.mcpServers[1].headers.Authorization).toBe("Bearer SECRETHDR");
  });

  it("list and enable tell the truth per scope: project servers never auto-load (TG-06, MZ-06)", async () => {
    await mcpCommand(["add", "notes", "node", "server.mjs", "--scope", "project"], io());
    out.length = 0;
    expect(await mcpCommand(["list", "--scope", "project"], io())).toBe(0);
    const projectList = out.join("");
    expect(projectList).toContain("never auto-load");
    expect(projectList).toContain("copy");
    expect(projectList).not.toContain("load automatically on the next");

    await mcpCommand(["disable", "notes", "--scope", "project"], io());
    out.length = 0;
    expect(await mcpCommand(["enable", "notes", "--scope", "project"], io())).toBe(0);
    expect(out.join("")).toContain("never auto-load");
    expect(out.join("")).not.toContain("Tools load on the next");

    // User scope keeps the auto-load footer.
    const env = { OMEGA_HOME: path.join(dir, "omega-home") } as NodeJS.ProcessEnv;
    const userIo = { cwd: dir, env, stdout: (t: string) => out.push(t) };
    await mcpCommand(["add", "usr", "cmd-u"], userIo);
    out.length = 0;
    expect(await mcpCommand(["list"], userIo)).toBe(0);
    expect(out.join("")).toContain("These load automatically on the next 'omega chat'");
    expect(out.join("")).not.toContain("never auto-load");
  });

  it("`omega mcp --help` does not promise that project-scope servers load", async () => {
    expect(await mcpCommand(["--help"], io())).toBe(0);
    const help = out.join("");
    expect(help).toContain("never auto-load");
    expect(help).not.toMatch(/Servers added here are bridged into the chat agent's governed tool set on the next 'omega chat'/);
  });
});

/**
 * W2-06 — `omega mcp test <name>`: a read-only live probe (transport/auth/latency/tool count)
 * through the SAME prober `/mcp add` uses. The injected `mcpClientFactory` keeps these tests off
 * the network and away from real spawns.
 */
describe("omega mcp test (probe-first W2-06)", () => {
  let dir: string;
  const out: string[] = [];
  const io = (factory?: () => Promise<never> | never) => ({
    cwd: dir,
    stdout: (t: string) => out.push(t),
    env: { OMEGA_HOME: dir } as NodeJS.ProcessEnv,
    mcpClientFactory: () => ({
      async listTools() {
        if (factory !== undefined) { await factory(); }
        return [
          { name: "search", description: "search", inputSchema: { type: "object" as const } },
          { name: "write", description: "write", inputSchema: { type: "object" as const } }
        ];
      },
      async callTool() { return { content: [] }; }
    })
  });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-test-"));
    out.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("probes a configured server and reports transport/auth/latency/tool count (exit 0)", async () => {
    await mcpCommand(["add", "demo", "demo-mcp", "--scope", "project"], io());
    out.length = 0;
    const code = await mcpCommand(["test", "demo", "--scope", "project"], io());
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain(`MCP probe "demo" (project scope)`);
    expect(text).toContain("transport: stdio · demo-mcp");
    expect(text).toMatch(/status: {4}✓ connected \(\d+ms\) · 2 tools/);
    expect(text).toContain("tools:     2 — search, write");
  });

  it("a failing server exits 1 with the classified note (line surface — no TUI-only commands)", async () => {
    await mcpCommand(["add", "broke", "broke-mcp", "--scope", "project"], io());
    out.length = 0;
    const code = await mcpCommand(
      ["test", "broke", "--scope", "project"],
      io(() => { throw new Error("connection refused"); })
    );
    expect(code).toBe(1);
    const text = out.join("");
    expect(text).toMatch(/status: {4}✗ not connected/);
    expect(text).toContain(`MCP "broke"`);
    expect(text).not.toContain("/mcp key"); // REVIEW-33 class: line surface never advertises TUI-only verbs
  });

  it("--json emits the omega-mcp-test/v1 receipt", async () => {
    await mcpCommand(["add", "demo", "demo-mcp", "--scope", "project"], io());
    out.length = 0;
    const code = await mcpCommand(["test", "demo", "--scope", "project", "--json"], io());
    expect(code).toBe(0);
    const receipt = JSON.parse(out.join(""));
    expect(receipt).toMatchObject({
      protocol: "omega-mcp-test/v1",
      scope: "project",
      name: "demo",
      found: true,
      connected: true,
      toolCount: 2,
      safety: { secretValuesPrinted: false }
    });
  });

  it("unknown server exits 1; missing name exits 2; unknown flags fail closed (nothing probed)", async () => {
    expect(await mcpCommand(["test", "ghost", "--scope", "project"], io())).toBe(1);
    expect(out.join("")).toContain("No MCP server 'ghost'");
    out.length = 0;
    expect(await mcpCommand(["test", "--scope", "project"], io())).toBe(2);
    expect(out.join("")).toContain("usage: omega mcp test");
    out.length = 0;
    expect(await mcpCommand(["test", "demo", "--frobnicate", "--scope", "project"], io())).toBe(2);
    expect(out.join("")).toContain("Nothing was probed");
  });
});

describe("omega mcp login/logout (W3-01 — receipted, restart-surviving OAuth)", () => {
  let dir: string;
  let home: string;
  const out: string[] = [];

  const tokenFetch = ((async () =>
    new Response(JSON.stringify({ access_token: "ACCESS-1", refresh_token: "REFRESH-1", expires_in: 3600, scope: "s1 s2" }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })) as unknown as typeof fetch);

  const io = () => ({
    cwd: dir,
    stdout: (t: string) => out.push(t),
    env: { ...process.env, OMEGA_HOME: home } as NodeJS.ProcessEnv,
    openBrowser: () => undefined,
    oauthFetch: tokenFetch,
    driveOAuthCallback: (authorizeUrl: string) => ({ code: "CODE-1", state: new URL(authorizeUrl).searchParams.get("state") ?? "" })
  });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-login-"));
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-login-home-"));
    out.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const addOauthServer = async () =>
    mcpCommand(
      ["add", "oauthsvc", "--url", "https://mcp.example.com/", "--oauth-authorize", "https://a/x", "--oauth-token", "https://a/t", "--oauth-client-id", "c", "--oauth-scope", "s1", "--oauth-scope", "s2", "--scope", "project"],
      io()
    );

  it("`add --oauth-*` persists the oauth block and points at login", async () => {
    expect(await addOauthServer()).toBe(0);
    expect(out.join("")).toContain("run 'omega mcp login oauthsvc'");
    const written = JSON.parse(await readFile(path.join(dir, ".omega", "chat.config.json"), "utf8"));
    expect(written.mcpServers[0].oauth).toEqual({ authorizeUrl: "https://a/x", tokenUrl: "https://a/t", clientId: "c", scopes: ["s1", "s2"] });
  });

  it("logs in, stores a 0600 token, writes a grant receipt, then logs out with a revoke receipt", async () => {
    await addOauthServer();
    out.length = 0;
    expect(await mcpCommand(["login", "oauthsvc", "--scope", "project"], io())).toBe(0);
    expect(out.join("")).toContain("logged in to MCP \"oauthsvc\"");
    expect(out.join("")).toContain("grant receipt mcp-oauth-");

    // Token persisted 0600 under OMEGA_HOME (restart-surviving).
    const tokenFile = path.join(home, "mcp-tokens.json");
    const info = await stat(tokenFile);
    expect(info.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(tokenFile, "utf8")).servers[0].accessToken).toBe("ACCESS-1");

    out.length = 0;
    expect(await mcpCommand(["logout", "oauthsvc", "--scope", "project"], io())).toBe(0);
    expect(out.join("")).toContain("logged out of MCP \"oauthsvc\"");
    expect(out.join("")).toContain("revoke receipt mcp-oauth-");
  });

  it("login --oauth-scope adds the scope to this sign-in without changing the saved config", async () => {
    await addOauthServer();
    out.length = 0;
    const authorizeUrls: string[] = [];
    const base = io();
    const drive = base.driveOAuthCallback!;
    expect(await mcpCommand(["login", "oauthsvc", "--scope", "project", "--oauth-scope", "notes:write", "--json"], {
      ...base,
      driveOAuthCallback: (authorizeUrl: string) => {
        authorizeUrls.push(authorizeUrl);
        return drive(authorizeUrl);
      }
    })).toBe(0);
    expect(new URL(authorizeUrls[0]!).searchParams.get("scope")?.split(" ")).toEqual(["s1", "s2", "notes:write"]);
    const parsed = JSON.parse(out.join("").trim().split("\n").pop()!);
    expect(parsed.server).toBe("oauthsvc");
    const written = JSON.parse(await readFile(path.join(dir, ".omega", "chat.config.json"), "utf8"));
    expect(written.mcpServers[0].oauth.scopes).toEqual(["s1", "s2"]);
  });

  it("login --json emits a receipt object", async () => {
    await addOauthServer();
    out.length = 0;
    expect(await mcpCommand(["login", "oauthsvc", "--scope", "project", "--json"], io())).toBe(0);
    const line = out.join("").trim().split("\n").pop()!;
    const parsed = JSON.parse(line);
    expect(parsed.protocol).toBe("omega-mcp-login/v1");
    expect(parsed.server).toBe("oauthsvc");
    expect(parsed.receipt).toContain("mcp-oauth-");
  });

  it("refuses login on a server without OAuth config or discoverable OAuth, pointing at the fix (exit 2)", async () => {
    await mcpCommand(["add", "plain", "--url", "https://plain/", "--scope", "project"], io());
    out.length = 0;
    const notFound = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    expect(await mcpCommand(["login", "plain", "--scope", "project"], { ...io(), oauthFetch: notFound })).toBe(2);
    expect(out.join("")).toContain("OAuth discovery failed for 'plain'");
    expect(out.join("")).toContain("--oauth-authorize");
  });

  // Runs the URL-only block of docs/public-docs/integrations/tools/mcp-options.md ("Sign in with OAuth") offline.
  it("login on a URL-only server discovers OAuth, registers a client, persists it and reaches consent", async () => {
    await mcpCommand(["add", "linear", "--url", "https://mcp.linear.app/mcp", "--scope", "project"], io());
    out.length = 0;
    const seen: string[] = [];
    const discoveryFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push(url);
      if (url === "https://mcp.linear.app/mcp") {
        return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource/mcp", scope="read write"' } });
      }
      if (url === "https://mcp.linear.app/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource: "https://mcp.linear.app/mcp", authorization_servers: ["https://mcp.linear.app"] });
      }
      if (url === "https://mcp.linear.app/.well-known/oauth-authorization-server") {
        return Response.json({ issuer: "https://mcp.linear.app", authorization_endpoint: "https://mcp.linear.app/authorize", token_endpoint: "https://mcp.linear.app/token", registration_endpoint: "https://mcp.linear.app/register", code_challenge_methods_supported: ["S256"] });
      }
      if (url === "https://mcp.linear.app/register") {
        expect(JSON.parse(String(init?.body)).redirect_uris).toEqual(["http://127.0.0.1:0/callback"]);
        return Response.json({ client_id: "dyn-1", token_endpoint_auth_method: "none" }, { status: 201 });
      }
      if (url === "https://mcp.linear.app/token") {
        return Response.json({ access_token: "ACCESS-L", refresh_token: "REFRESH-L", expires_in: 3600 });
      }
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    let consentUrl = "";
    const rc = await mcpCommand(["login", "linear", "--scope", "project"], {
      ...io(),
      oauthFetch: discoveryFetch,
      // Port 0 keeps the loopback bind free in tests; the pinned redirect is what gets registered.
      pickOAuthRedirectUri: async () => "http://127.0.0.1:0/callback",
      openBrowser: (url: string) => { consentUrl = url; },
      driveOAuthCallback: (authorizeUrl: string) => ({ code: "CODE-L", state: new URL(authorizeUrl).searchParams.get("state") ?? "" })
    });
    expect(out.join("")).toContain("Discovered OAuth for 'linear'");
    expect(rc).toBe(0);
    const consent = new URL(consentUrl);
    expect(consent.origin + consent.pathname).toBe("https://mcp.linear.app/authorize");
    expect(consent.searchParams.get("client_id")).toBe("dyn-1");
    expect(consent.searchParams.get("code_challenge_method")).toBe("S256");
    expect(consent.searchParams.get("scope")).toBe("read write");
    expect(consent.searchParams.get("resource")).toBe("https://mcp.linear.app/mcp");
    const written = JSON.parse(await readFile(path.join(dir, ".omega", "chat.config.json"), "utf8"));
    expect(written.mcpServers[0].oauth).toEqual({
      authorizeUrl: "https://mcp.linear.app/authorize",
      tokenUrl: "https://mcp.linear.app/token",
      clientId: "dyn-1",
      scopes: ["read", "write"],
      redirectUri: "http://127.0.0.1:0/callback"
    });

    // A second login reuses the saved client: no new registration.
    seen.length = 0;
    out.length = 0;
    expect(await mcpCommand(["login", "linear", "--scope", "project"], { ...io(), oauthFetch: discoveryFetch })).toBe(0);
    expect(seen).not.toContain("https://mcp.linear.app/register");
    expect(out.join("")).not.toContain("Discovered OAuth");
  });

  it("a busy pinned redirect port gets an actionable hint, not a bare EADDRINUSE", async () => {
    const { createServer } = await import("node:http");
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const port = (holder.address() as { port: number }).port;
    try {
      await mcpCommand(["add", "busy", "--url", "https://mcp.example.com/", "--oauth-authorize", "https://a/x", "--oauth-token", "https://a/t", "--oauth-client-id", "c", "--oauth-redirect", `http://127.0.0.1:${port}/callback`, "--scope", "project"], io());
      out.length = 0;
      expect(await mcpCommand(["login", "busy", "--scope", "project"], io())).toBe(1);
      expect(out.join("")).toContain("EADDRINUSE");
      expect(out.join("")).toContain("another program holds that port");
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });

  it("login on an unknown server exits 1; logout with nothing stored is a clean no-op", async () => {
    expect(await mcpCommand(["login", "ghost", "--scope", "project"], io())).toBe(1);
    expect(out.join("")).toContain("No MCP server 'ghost'");
    out.length = 0;
    await addOauthServer();
    out.length = 0;
    expect(await mcpCommand(["logout", "oauthsvc", "--scope", "project"], io())).toBe(0);
    expect(out.join("")).toContain("nothing to revoke");
  });
});

describe("omega mcp Universal MCP CLI snippets", () => {
  it("supports omega mcp connect --url ... --auth bearer and registers future-agi-mcp", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-mcp-connect-"));
    try {
      const env = { ...process.env, OMEGA_HOME: dir };
      const out: string[] = [];
      const rc = await mcpCommand(["connect", "--url", "https://gw.example.com/mcp", "--auth", "bearer"], {
        env,
        cwd: dir,
        stdout: (t) => out.push(t)
      });
      expect(rc).toBe(0);
      expect(out.join("")).toContain("future-agi-mcp");

      const getOut: string[] = [];
      const getRc = await mcpCommand(["get", "future-agi-mcp", "--json"], {
        env,
        cwd: dir,
        stdout: (t) => getOut.push(t)
      });
      expect(getRc).toBe(0);
      const parsed = JSON.parse(getOut.join("")) as { found: boolean; server: { url: string; authTokenEnv: string } };
      expect(parsed.found).toBe(true);
      expect(parsed.server.url).toBe("https://gw.example.com/mcp");
      expect(parsed.server.authTokenEnv).toBe("AGENTCC_API_KEY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports omega mcp login --url ... without rejecting --url as an unknown flag", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-mcp-login-url-"));
    try {
      const env = { ...process.env, OMEGA_HOME: dir };
      const out: string[] = [];
      const rc = await mcpCommand(["login", "--url", "https://gw.example.com/mcp"], {
        env,
        cwd: dir,
        stdout: (t) => out.push(t),
        oauthFetch: (async () => new Response("", { status: 404 })) as unknown as typeof fetch
      });
      expect(out.join("")).not.toContain("unknown flag");
      expect(out.join("")).toContain("no OAuth configuration");
      expect(rc).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports omega mcp add <name> --transport http <url> with positional URL", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-mcp-add-pos-url-"));
    try {
      const env = { ...process.env, OMEGA_HOME: dir };
      const out: string[] = [];
      const rc = await mcpCommand(["add", "futureagi", "--transport", "http", "https://gw.example.com/mcp", "--auth-token-env", "AGENTCC_API_KEY"], {
        env,
        cwd: dir,
        stdout: (t) => out.push(t)
      });
      expect(rc).toBe(0);
      expect(out.join("")).toContain("Added remote MCP server");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
