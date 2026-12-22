// The MCP page's smallest example and its trust section: `omega mcp add` writes a gated entry, the chat
// bridges every tool as `tracker_<tool>`, and only a trusted server's read-only claims are believed.
// Also the page's per-tool selection claim and what `/mcp add`, `/mcp disable` and `/mcp reconnect` do in
// line mode.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { CLI, ChatSession, at, keylessEnv, makeWorkspace, omega, pipeChat } from "./chat-driver.ts";
import { addTracker, describe, main, SESSION, type ToolRow } from "./mcp.ts";

test("the session file, typed into the chat: one receipt per command, and the tools bridge gated", async () => {
  const ws = makeWorkspace();
  assert.equal(addTracker(ws).status, 0);
  const session = ChatSession.start(ws);
  try {
    const [mcp, tools] = [await session.command("/mcp"), await session.command("/tools")];
    assert.deepEqual([...(at(mcp, "mcp.bridgedTools") as string[])].sort(), [
      "tracker_close_issue",
      "tracker_comment_on_issue",
      "tracker_get_issue",
      "tracker_list_issues",
      "tracker_mcp_prompts",
      "tracker_mcp_resources"
    ]);
    assert.equal(at(mcp, "mcp.servers.0.trusted"), false);
    assert.equal(at(mcp, "mcp.servers.0.gates.toolCalls"), "human-review");
    assert.equal(tools["protocol"], "omega-chat-tools/v0");
    assert.deepEqual(readFileSync(SESSION, "utf8").trim().split("\n"), ["/mcp", "/tools"]);
  } finally {
    await session.close();
    ws.cleanup();
  }
});

test("with a stdio MCP server connected, line mode ends at /exit and closes the server", async () => {
  const ws = makeWorkspace();
  addTracker(ws);
  const child = spawn(process.execPath, [CLI, "chat", "--backend", "echo", "--json"], {
    cwd: ws.project,
    env: keylessEnv(ws),
    stdio: ["pipe", "ignore", "ignore"]
  });
  try {
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.stdin.end("/mcp\n/exit\n");
    const code = await Promise.race([exited, new Promise<"running">((resolve) => setTimeout(() => resolve("running"), 15_000))]);
    assert.equal(code, 0, "the session exits 0 after /exit, with no Ctrl-C");
  } finally {
    child.kill("SIGKILL");
    ws.cleanup();
  }
});

test("smallest example: a server you have not trusted has every tool graded high risk, none read-only", async () => {
  const run = await main();
  const rows = (run.receipts[1]!.record["tools"] as ToolRow[]).filter((tool) => tool.source === "mcp");
  assert.ok(rows.every((tool) => tool.risk === "high" && tool.readOnly === false));
  assert.deepEqual(describe(run), [
    "$ omega mcp add tracker node tracker-server.ts --env TRACKER_FILE=tracker.json",
    "Added MCP server 'tracker' (user scope, gated). Run 'omega chat' to use its tools.",
    "$ omega mcp test tracker",
    "connected true, 4 tools: close_issue, comment_on_issue, get_issue, list_issues",
    "/mcp    tracker over stdio, trusted false, 4 tools bridged",
    "/tools  tracker_list_issues       risk high  read-only false",
    "        tracker_get_issue         risk high  read-only false",
    "        tracker_comment_on_issue  risk high  read-only false",
    "        tracker_close_issue       risk high  read-only false",
    "        tracker_mcp_resources     risk high  read-only false",
    "        tracker_mcp_prompts       risk high  read-only false"
  ]);
});

test("--trusted: the server's read-only claims are believed; tools that change something stay high risk", async () => {
  const run = await main({ trusted: true });
  // Where trust is granted, the CLI says what it changes for the read-only tools.
  assert.equal(
    describe(run, { trusted: true })[1],
    "Added MCP server 'tracker' (user scope, trusted). Tools it marks read-only and not destructive run without an approval card in the default, auto-edit and full-access modes, and /mode plan refuses them. Run 'omega chat' to use its tools."
  );
  assert.deepEqual(describe(run, { trusted: true }).slice(4), [
    "/mcp    tracker over stdio, trusted true, 4 tools bridged",
    "/tools  tracker_list_issues       risk low   read-only true",
    "        tracker_get_issue         risk low   read-only true",
    "        tracker_comment_on_issue  risk high  read-only false",
    "        tracker_close_issue       risk high  read-only false",
    "        tracker_mcp_resources     risk low   read-only true",
    "        tracker_mcp_prompts       risk low   read-only true"
  ]);
});

test("disabledTools in the server's entry keeps a tool out of the session; enabledTools keeps only those", async () => {
  for (const [key, list, expected] of [
    ["disabledTools", ["close_issue", "comment_on_issue"], ["tracker_get_issue", "tracker_list_issues", "tracker_mcp_prompts", "tracker_mcp_resources"]],
    ["enabledTools", ["list_issues"], ["tracker_list_issues"]]
  ] as const) {
    const ws = makeWorkspace();
    try {
      addTracker(ws);
      const file = join(ws.home, ".omega", "config.json");
      const config = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown>[] };
      config.mcpServers[0]![key] = list;
      writeFileSync(file, JSON.stringify(config));
      const chat = ChatSession.start(ws);
      try {
        const mcp = await chat.command("/mcp");
        assert.deepEqual([...(at(mcp, "mcp.bridgedTools") as string[])].sort(), expected, key);
      } finally {
        await chat.close();
      }
    } finally {
      ws.cleanup();
    }
  }
});

test("a server that cannot start is reported, and the other servers still load", async () => {
  const ws = makeWorkspace();
  try {
    omega(ws, ["mcp", "add", "broken", "node", join(ws.project, "missing-server.ts")]);
    addTracker(ws);
    const chat = ChatSession.start(ws);
    try {
      const mcp = await chat.command("/mcp");
      const servers = at(mcp, "mcp.servers") as { name: string; status: string }[];
      assert.deepEqual(servers.map((server) => [server.name, server.status]), [["broken", "unavailable"], ["tracker", "configured"]]);
      const notes = chat.notices.flatMap((notice) => (notice["notes"] ?? []) as string[]).join("\n");
      assert.match(notes, /MCP "broken" failed to connect/);
    } finally {
      await chat.close();
    }
  } finally {
    ws.cleanup();
  }
});

test("line mode: /mcp add writes an untrusted entry whose tools load at the next start", () => {
  const ws = makeWorkspace();
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "/mcp add tracker node tracker-server.ts\n/mcp\n");
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.records[0], { protocol: "omega-chat-mcp-add/v1", status: "added", server: "tracker", scope: "user", trusted: false, toolsLoad: "next-start" });
    assert.deepEqual(at(run.records[1], "mcp.servers"), [], "this session keeps the servers it started with");
  } finally {
    ws.cleanup();
  }
});

test("line mode: /mcp disable writes your config for the next start; /mcp reconnect prints what to run", () => {
  const ws = makeWorkspace();
  try {
    // An HTTP entry that nothing answers: it fails to connect, so no server process is left running.
    assert.equal(omega(ws, ["mcp", "add", "remote", "--url", "http://127.0.0.1:9/mcp"]).status, 0);
    const run = pipeChat(ws, ["--backend", "echo"], "/mcp disable remote\n/mcp reconnect remote\n");
    assert.equal(run.status, 0, run.stderr);
    const [disable, reconnect] = run.records;
    assert.equal(at(disable, "mcpControl.status"), "disabled");
    assert.equal(at(disable, "mcpControl.appliedLive"), false);
    assert.equal(at(disable, "mcpControl.takesEffect"), "next-start");
    const config = JSON.parse(readFileSync(join(ws.home, ".omega", "config.json"), "utf8")) as {
      mcpServers: { name: string; enabled?: boolean }[];
    };
    assert.deepEqual(config.mcpServers.map((server) => [server.name, server.enabled]), [["remote", false]]);
    assert.equal(at(reconnect, "mcpControl.chatExecutes"), "none");
    assert.match(String(at(reconnect, "mcpControl.topLevelCommand")), /omega mcp get remote/);
  } finally {
    ws.cleanup();
  }
});
