import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { McpStdioClient } from "./index.js";
import { MCP_MAX_LIST_PAGES } from "./mcp.js";

/** The stdio MCP client against tiny stand-in servers: failure to start, silence, crash, errors, paging, stderr. */

const PRELUDE = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const init = (id) => send({ id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } });
`;

async function server(body: string): Promise<{ command: string; args: string[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-deep-"));
  const file = path.join(dir, "s.cjs");
  await writeFile(file, `${PRELUDE}\nrl.on("line", (line) => { const m = JSON.parse(line); ${body} });`, "utf8");
  return { command: process.execPath, args: [file] };
}
const HANDSHAKE = `if (m.method === "initialize") return init(m.id); if (m.id === undefined) return;`;

describe("McpStdioClient through a Windows .cmd shim", () => {
  // npx/npm are .cmd shims (under C:\Program Files\nodejs on a stock install) that only cmd.exe runs.
  // This shim lives in a directory with a space and re-passes its arguments with %*, as npm's shims do.
  it.runIf(process.platform === "win32")(
    "starts a shim whose path has a space and passes every argument through verbatim",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega mcp shim "));
      await writeFile(
        path.join(dir, "server.cjs"),
        `${PRELUDE}\nrl.on("line", (line) => { const m = JSON.parse(line); ${HANDSHAKE} if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: JSON.stringify(process.argv.slice(2)) }] } }); });`,
        "utf8",
      );
      const shim = path.join(dir, "run server.cmd");
      await writeFile(shim, `@"${process.execPath}" "%~dp0server.cjs" %*\r\n`, "utf8");
      const args = ["a b", "x&y|z", "%PATH%", 'say "hi"', "C:\\dir\\", "^!(1)", ""];
      const client = new McpStdioClient({ command: shim, args, requestTimeoutMs: 10_000 });
      try {
        const result = await client.callTool("argv", {});
        expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(args);
      } finally {
        await client.close();
      }
    },
    20_000,
  );
});

describe("McpStdioClient failure modes", () => {
  it("rejects when the command does not exist, rather than hanging", async () => {
    const client = new McpStdioClient({ command: "/nonexistent/omega-mcp-server", requestTimeoutMs: 1_000 });
    await expect(client.listTools()).rejects.toThrow();
    await client.close();
  });

  it("times out a request the server never answers, within requestTimeoutMs", async () => {
    const client = new McpStdioClient({ ...(await server(`${HANDSHAKE} /* silent */`)), requestTimeoutMs: 300 });
    const started = Date.now();
    try {
      await expect(client.listTools()).rejects.toThrow(/time|timed/i);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      await client.close();
    }
  });

  it("rejects a pending call when the server exits mid-call, with a message naming the exit", async () => {
    const client = new McpStdioClient({ ...(await server(`${HANDSHAKE} if (m.method === "tools/call") process.exit(3);`)), requestTimeoutMs: 5_000 });
    try {
      await expect(client.callTool("x", {})).rejects.toThrow(/exit|closed|3/i);
    } finally {
      await client.close();
    }
  });

  it("surfaces a JSON-RPC error with its message, and still works for the next call", async () => {
    const client = new McpStdioClient({
      ...(await server(`${HANDSHAKE} if (m.method === "tools/call") return m.params.name === "bad" ? send({ id: m.id, error: { code: -32602, message: "no such tool" } }) : send({ id: m.id, result: { content: [{ type: "text", text: "fine" }] } });`)),
      requestTimeoutMs: 2_000
    });
    try {
      await expect(client.callTool("bad", {})).rejects.toThrow(/no such tool/);
      expect(await client.callTool("good", {})).toEqual({ content: [{ type: "text", text: "fine" }] });
    } finally {
      await client.close();
    }
  });

  it("follows tools/list pagination across pages in order", async () => {
    const client = new McpStdioClient({
      ...(await server(`${HANDSHAKE} if (m.method === "tools/list") { const c = m.params && m.params.cursor; const t = (n) => ({ name: n, inputSchema: { type: "object" } });
        return send({ id: m.id, result: c === "p3" ? { tools: [t("e")] } : c === "p2" ? { tools: [t("c"), t("d")], nextCursor: "p3" } : { tools: [t("a"), t("b")], nextCursor: "p2" } }); }`)),
      requestTimeoutMs: 2_000
    });
    try {
      expect((await client.listTools()).map((tool) => tool.name)).toEqual(["a", "b", "c", "d", "e"]);
    } finally {
      await client.close();
    }
  });

  it("fails the pending request clearly on a stdout line that is not JSON, and forwards stderr", async () => {
    const chunks: string[] = [];
    const client = new McpStdioClient({
      ...(await server(`process.stderr.write("warming up\\n"); ${HANDSHAKE} if (m.method === "tools/list") { process.stdout.write("not json at all\\n"); }`)),
      requestTimeoutMs: 2_000,
      stderr: (chunk) => chunks.push(chunk)
    });
    try {
      await expect(client.listTools()).rejects.toThrow(/Invalid MCP JSON-RPC message/);
      expect(chunks.join("")).toContain("warming up");
    } finally {
      await client.close();
    }
  });

  it("gives the child only the granted environment, not the parent's secrets", async () => {
    process.env.OMEGA_DEEP_SECRET = "parent-secret-value";
    try {
      const client = new McpStdioClient({
        ...(await server(`${HANDSHAKE} if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: JSON.stringify([process.env.OMEGA_DEEP_SECRET || null, process.env.GRANTED || null]) }] } });`)),
        env: { GRANTED: "yes" },
        requestTimeoutMs: 2_000
      });
      try {
        const result = await client.callTool("env", {});
        expect(JSON.stringify(result)).toContain("yes");
        expect(JSON.stringify(result)).not.toContain("parent-secret-value");
      } finally {
        await client.close();
      }
    } finally {
      delete process.env.OMEGA_DEEP_SECRET;
    }
  });

  it("starts the server in its configured working directory", async () => {
    const target = await server(`${HANDSHAKE} if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: process.cwd() }] } });`);
    const client = new McpStdioClient({ ...target, cwd: path.dirname(target.args[0]!), requestTimeoutMs: 2_000 });
    try {
      const result = await client.callTool("cwd", {});
      // Compare real paths: on macOS the temp directory is under /var, a symlink to /private/var, and the server's
      // process.cwd() reports the resolved path.
      expect(await realpath((result.content as Array<{ text: string }>)[0]!.text)).toBe(await realpath(path.dirname(target.args[0]!)));
    } finally {
      await client.close();
    }
  });

  it("passes proxy and Windows profile variables to the child, and no NVM_* variable it was not granted", async () => {
    const passed = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "USERPROFILE", "APPDATA", "LOCALAPPDATA"] as const;
    const withheld = ["NVM_DIR", "NVM_BIN", "NVM_HOME", "NVM_SYMLINK", "NVM_OMEGA_TEST_HOME"] as const;
    const keys = [...passed, ...withheld, "NVM_GRANTED"] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const values = Object.fromEntries(keys.map((key) => [key, key.endsWith("_PROXY") && key !== "NO_PROXY" ? `http://${key.toLowerCase()}.test:3128` : `omega-${key.toLowerCase()}`]));
    try {
      for (const key of keys) process.env[key] = values[key];
      const client = new McpStdioClient({
        ...(await server(`${HANDSHAKE} if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: JSON.stringify(${JSON.stringify(keys)}.map((key) => process.env[key] || null)) }] } });`)),
        // A server granted one NVM variable in its own env gets that one.
        env: { NVM_GRANTED: "granted" },
        requestTimeoutMs: 2_000
      });
      try {
        const result = await client.callTool("env", {});
        expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toEqual([...passed.map((key) => values[key]), ...withheld.map(() => null), "granted"]);
      } finally {
        await client.close();
      }
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  it("answers many concurrent calls with the right result each, and close() twice is safe", async () => {
    const client = new McpStdioClient({
      ...(await server(`${HANDSHAKE} if (m.method === "tools/call") setTimeout(() => send({ id: m.id, result: { content: [{ type: "text", text: m.params.arguments.n + "" }] } }), (20 - m.params.arguments.n) * 3);`)),
      requestTimeoutMs: 5_000
    });
    try {
      const results = await Promise.all(Array.from({ length: 20 }, (_, n) => client.callTool("n", { n })));
      expect(results.map((result) => (result.content as Array<{ text: string }>)[0]!.text)).toEqual(Array.from({ length: 20 }, (_, n) => String(n)));
    } finally {
      await client.close();
      await client.close();
    }
  });

  it("restarts the server on the next call after close, and after the server died", async () => {
    const client = new McpStdioClient({ ...(await server(`${HANDSHAKE} if (m.method === "tools/list") send({ id: m.id, result: { tools: [] } }); if (m.method === "tools/call") process.exit(1);`)), requestTimeoutMs: 2_000 });
    try {
      expect(await client.listTools()).toEqual([]);
      await client.close();
      expect(await client.listTools()).toEqual([]);
      await expect(client.callTool("die", {})).rejects.toThrow();
      expect(await client.listTools()).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

describe("McpStdioClient list loops are bounded", () => {
  const LISTS: Array<[string, string, (c: McpStdioClient) => Promise<unknown>]> = [
    ["tools/list", "tools", (c) => c.listTools()],
    ["resources/list", "resources", (c) => c.listResources()],
    ["resources/templates/list", "resourceTemplates", (c) => c.listResourceTemplates()],
    ["prompts/list", "prompts", (c) => c.listPrompts()]
  ];
  for (const [method, key, call] of LISTS) {
    it(`${method}: a server that repeats a cursor is refused after the repeat, not followed forever`, async () => {
      const client = new McpStdioClient({
        ...(await server(`${HANDSHAKE} if (m.method === "${method}") send({ id: m.id, result: { ${key}: [], nextCursor: "same" } });`)),
        requestTimeoutMs: 2_000
      });
      try {
        await expect(call(client)).rejects.toThrow(new RegExp(`repeated cursor for ${method}`));
      } finally {
        await client.close();
      }
    });

    it(`${method}: a server that never ends (always a new cursor) is cut off at the page cap`, async () => {
      const client = new McpStdioClient({
        ...(await server(`${HANDSHAKE} globalThis.n = (globalThis.n || 0) + 1; if (m.method === "${method}") send({ id: m.id, result: { ${key}: [], nextCursor: "c" + globalThis.n } });`)),
        requestTimeoutMs: 5_000
      });
      try {
        await expect(call(client)).rejects.toThrow(new RegExp(`more than ${MCP_MAX_LIST_PAGES} pages for ${method}`));
      } finally {
        await client.close();
      }
    }, 30_000);
  }
});


describe("McpStdioClient proxy variables that carry credentials", () => {
  const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];
  // Built from parts: no URL with a user and password is written out in the source.
  const userinfo = ["omega-proxy-user", "omega-proxy-word"].join(":");
  const plain = "http://proxy.test:3128";

  /** What the server sees of `keys`, with only `set` among the proxy and profile variables in this process. */
  async function seen(set: Record<string, string>, keys: readonly string[], env?: Record<string, string>): Promise<Array<string | null>> {
    const touched = [...new Set([...PROXY_KEYS, ...keys])];
    const previous = Object.fromEntries(touched.map((key) => [key, process.env[key]]));
    try {
      for (const key of touched) delete process.env[key];
      for (const [key, value] of Object.entries(set)) process.env[key] = value;
      const client = new McpStdioClient({
        ...(await server(`${HANDSHAKE} if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: JSON.stringify(${JSON.stringify(keys)}.map((key) => process.env[key] || null)) }] } });`)),
        ...(env === undefined ? {} : { env }),
        requestTimeoutMs: 2_000
      });
      try {
        const result = await client.callTool("env", {});
        return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Array<string | null>;
      } finally {
        await client.close();
      }
    } finally {
      for (const key of touched) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  }

  // Each case sets names that differ in more than case, so it means the same on Windows, where names ignore case.
  it("withholds a proxy URL with a user and password, passes a plain one, NO_PROXY and the profile directories", async () => {
    const set = { HTTP_PROXY: plain, https_proxy: `http://${userinfo}@proxy.test:3128`, ALL_PROXY: `${userinfo}@proxy.test:1080`, NO_PROXY: "localhost,.internal.test", APPDATA: "omega-appdata" };
    expect(await seen(set, Object.keys(set))).toEqual([plain, null, null, "localhost,.internal.test", "omega-appdata"]);
  });

  it("withholds a proxy URL with a user name only, or a socks one with credentials, and passes the other case's plain one", async () => {
    const set = { http_proxy: "http://omega-proxy-user@proxy.test:3128", HTTPS_PROXY: plain, all_proxy: `socks5://${userinfo}@proxy.test:1080`, no_proxy: "127.0.0.1", LOCALAPPDATA: "omega-localappdata" };
    expect(await seen(set, Object.keys(set))).toEqual([null, plain, null, "127.0.0.1", "omega-localappdata"]);
  });

  it("passes a proxy with credentials that the server is granted in its env", async () => {
    const granted = `http://${userinfo}@proxy.test:3128`;
    expect(await seen({ HTTPS_PROXY: granted }, ["HTTPS_PROXY"], { HTTPS_PROXY: granted })).toEqual([granted]);
  });

  it("reports omitted proxy variables once without revealing their values", async () => {
    const granted = `http://${userinfo}@proxy.test:3128`;
    const previous = { HTTPS_PROXY: process.env.HTTPS_PROXY, all_proxy: process.env.all_proxy };
    let stderr = "";
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    try {
      process.env.HTTPS_PROXY = granted;
      process.env.all_proxy = granted;
      const client = new McpStdioClient({ ...(await server(`${HANDSHAKE} if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: "ok" }] } });`)), requestTimeoutMs: 2_000 });
      try {
        await client.callTool("env", {});
      } finally {
        await client.close();
      }
      expect(stderr).toBe(
        "MCP stdio server did not receive HTTPS_PROXY, all_proxy because the proxy URL contains credentials. " +
        "To pass them intentionally, add HTTPS_PROXY, all_proxy to that server's env option.\n"
      );
      expect(stderr).not.toContain(granted);

      const warning = stderr.trimEnd();
      const warnings: string[] = [];
      stderr = "";
      const listening = new McpStdioClient({ ...(await server(`${HANDSHAKE} if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: "ok" }] } });`)), requestTimeoutMs: 2_000, onWarning: (message) => warnings.push(message) });
      try {
        await listening.callTool("env", {});
      } finally {
        await listening.close();
      }
      expect(warnings).toEqual([warning]);
      expect(stderr).toBe("");
    } finally {
      write.mockRestore();
      if (previous.HTTPS_PROXY === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previous.HTTPS_PROXY;
      if (previous.all_proxy === undefined) delete process.env.all_proxy;
      else process.env.all_proxy = previous.all_proxy;
    }
  });
});
