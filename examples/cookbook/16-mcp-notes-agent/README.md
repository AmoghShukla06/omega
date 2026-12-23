# 16 · MCP notes agent: a local MCP server's tools, behind approvals
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/16-mcp-notes-agent/index.test.mjs applies-to=sdk,cli -->

Demonstrates: [MCP](../../../docs/public-docs/integrations/tools/mcp.md) · [Connect an MCP server](../../../docs/public-docs/how-to/tools/connect-an-mcp-server.md) · [Approvals](../../../docs/public-docs/components/approvals-and-hitl.md) · [`omega mcp`](../../../docs/public-docs/integrations/tools/mcp.md#the-omega-mcp-command)

An agent uses the tools of a real MCP server, [`notes-server.mjs`](notes-server.mjs): a small dependency-free server on stdio with three tools (`add_note`, `list_notes`, `server_env`), a resource and a prompt. The server is untrusted by default, so every call goes to your approver first, the read-only `list_notes` included.

The recipe runs in three parts:

1. It talks to the server directly with `McpStdioClient`.
2. It mounts the server through the allowlist-checked `connectAndRegisterMcpServer` and runs an agent that saves a note and lists your notes.
3. It registers the same server with the CLI (`omega mcp add`, `get` and `test`) under a throwaway `HOME`.

## When to use

- **The tools you need already run as an MCP server.** See [1. Talk to the server directly](#1-talk-to-the-server-directly).
- **Only some of a server's tools may reach the agent.** See [2. Mount it through the allowlist](#2-mount-it-through-the-allowlist).
- **You do not trust the server, so every call needs approval.** See [3. The agent and its approver](#3-the-agent-and-its-approver).

## When not to use

- **The service is a REST API with an OpenAPI document.** Import it: [15 · REST API agent from OpenAPI](../15-rest-api-agent-openapi/README.md).
- **The tool is a few lines of your own code.** Write it as a tool: [02 · Tool-calling agent](../02-tool-calling-agent/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/16-mcp-notes-agent/index.test.mjs -->
```bash
node examples/cookbook/16-mcp-notes-agent/index.mjs
```

<!-- output-of: node examples/cookbook/16-mcp-notes-agent/index.mjs -->
```text
server tools: add_note, list_notes, server_env
resource notes://all: []
prompt summarize_notes: Summarize these 0 note(s) in a terse style.
approvals asked: notes_add_note, notes_list_notes
tool notes_add_note ok=true -> {"content":[{"type":"text","text":"saved note 1"}],"isError":false}
tool notes_list_notes ok=true -> {"content":[{"type":"text","text":"[\"Ship the MCP cookbook on Friday\"]"}],"structuredContent":{"notes":["Ship the MCP cookbook on Friday"]},"isError":false}
answer: Saved. You have 1 note(s): Ship the MCP cookbook on Friday.
omega mcp add -> exit 0: Added MCP server 'notes' (user scope, gated). Run 'omega chat' to use its tools.
omega mcp get --json -> env {"NOTES_FILE":"[redacted]"}
omega mcp test --json -> connected=true tools=add_note,list_notes,server_env
```

To run the CLI part yourself, keep it away from your real `~/.omega` the same way, with a temporary `HOME`:

<!-- verified-by: examples/cookbook/16-mcp-notes-agent/index.test.mjs -->
```bash
TMP_HOME="$(mktemp -d)"
HOME="$TMP_HOME" OMEGA_NO_UPDATE_CHECK=1 node packages/cli/dist/index.js mcp add notes node "$PWD/examples/cookbook/16-mcp-notes-agent/notes-server.mjs" --env NOTES_FILE="$TMP_HOME/notes.json"
HOME="$TMP_HOME" OMEGA_NO_UPDATE_CHECK=1 node packages/cli/dist/index.js mcp get notes --json
HOME="$TMP_HOME" OMEGA_NO_UPDATE_CHECK=1 node packages/cli/dist/index.js mcp test notes --json
```
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/16-mcp-notes-agent/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/16-mcp-notes-agent/index.mjs
```

The live run gives the model one turn to call the notes tools (`maxTurns: 1`) and stops at three model calls. The MCP server is still the local one, and the approver sees every call the model makes.
<!-- /tabs -->

<details><summary>Source</summary>

Three calls cover a tool turn, the answer turn with tools off, and the one extra no-tool turn the runtime allows when a model still asks for a tool on the answer turn (`packages/core/src/runtime.ts:6168-6232`).

</details>

## How it works

<details><summary>Imports</summary>

<!-- include: examples/cookbook/16-mcp-notes-agent/index.mjs#L17-L22 -->
```js
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryTraceSink, McpStdioClient, ToolRegistry, connectAndRegisterMcpServer, createOmega } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted } from "@omega/core/testing";
```

</details>

### 1. Talk to the server directly

<!-- include: examples/cookbook/16-mcp-notes-agent/index.mjs#L27-L51 -->
```js
// 1. A client for the server. The child process gets a minimal environment (PATH, HOME, TMPDIR,
//    LANG and a few Windows keys) plus what you pass in `env`. Nothing else from this process leaks.
export function openNotesClient({ notesFile }) {
  return new McpStdioClient({
    command: process.execPath,
    args: [SERVER],
    env: { NOTES_FILE: notesFile },
    requestTimeoutMs: 10_000
  });
}

export async function inspectNotesServer(client) {
  const tools = await client.listTools();
  const resources = await client.listResources();
  const allNotes = await client.readResource("notes://all");
  const prompts = await client.listPrompts();
  const prompt = await client.getPrompt("summarize_notes", { style: "terse" });
  return {
    tools: tools.map((item) => item.name),
    resources: resources.map((item) => item.uri),
    notesResource: allNotes.contents[0].text,
    prompts: prompts.map((item) => item.name),
    promptText: prompt.messages[0].content.text
  };
}
```

`McpStdioClient` spawns the server on the first request, runs the `initialize` handshake, then speaks newline-delimited JSON-RPC. It covers tools, resources, resource templates and prompts.

The child's environment is a fixed list of host keys (`PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`, `LANG` and four Windows keys) plus your `env`. An API key in your shell reaches the server only when you pass it; the test sets a secret in the parent process and checks that the server's `server_env` tool never sees it.

A request with no answer fails after `requestTimeoutMs` (30 seconds by default), and a server that exits rejects every pending request.

<details><summary>Source</summary>

The client: `packages/core/src/mcp.ts:1391`, with its default timeout at `packages/core/src/mcp.ts:1423`. The environment keys: `packages/core/src/mcp.ts:1051`. A server exit rejects pending requests: `packages/core/src/mcp.ts:1743`.

</details>

### 2. Mount it through the allowlist

<!-- include: examples/cookbook/16-mcp-notes-agent/index.mjs#L53-L76 -->
```js
// 2. Mount the server. Only an id in the curated catalog or in `allowlist` may connect; anything else
//    throws McpServerNotAllowedError before a process is spawned. `trusted` decides whether the
//    server's readOnlyHint/destructiveHint annotations are believed. Untrusted (the default), every
//    imported tool is risk "high" with approval "on-risk".
export function notesServerDescriptor({ trusted = false } = {}) {
  return {
    id: "notes",
    name: "Cookbook notes",
    description: "Local notes server over stdio",
    transport: "stdio",
    command: process.execPath,
    args: [SERVER],
    trusted
  };
}

export async function mountNotesServer({ notesFile, trusted = false, registry = new ToolRegistry() }) {
  return connectAndRegisterMcpServer("notes", registry, {
    allowlist: [notesServerDescriptor({ trusted })],
    namespace: "notes_",
    env: { NOTES_FILE: notesFile },
    requestTimeoutMs: 10_000
  });
}
```

`connectAndRegisterMcpServer` resolves the id against your `allowlist` first and the built-in [server catalog](../../../docs/public-docs/integrations/tools/mcp.md#the-server-catalog) second. An id in neither throws `McpServerNotAllowedError` before any client is built. It then imports the server's tools and registers them under the namespace, so `add_note` becomes `notes_add_note`. The default namespace is `<id>.`, as in `notes.add_note`; this recipe picks `notes_`, the same `<server>_` prefix `omega chat` uses.

Trust decides whether the server's own tool hints are believed:

| Server | Tool the server marks | Omega's risk | Approval |
| --- | --- | --- | --- |
| untrusted (default) | anything | `high` | `on-risk`: every call asks |
| `trusted: true` | `readOnlyHint` and not `destructiveHint` | `low` | `never` |
| `trusted: true` | anything else | `high` | `on-risk`: every call asks |

Trust never removes the gate from a tool that can write. It only lets you stop approving the server's read-only tools.

<details><summary>Source</summary>

The allowlist and catalog check: `packages/core/src/mcp-registry.ts:244`, `packages/core/src/mcp-registry.ts:250`. The import: `importMcpTools`, `packages/core/src/mcp.ts:3257`. The trust table: `mcpToolAnnotations`, `packages/core/src/mcp.ts:4160`. Chat's prefix: `packages/cli/src/chat/mcp-bridge.ts:583-587`.

</details>

### 3. The agent and its approver

<!-- include: examples/cookbook/16-mcp-notes-agent/index.mjs#L99-L141 -->
```js
// 4. The agent. The approver sees every call to a gated tool before it reaches the server; this one
//    records the request and approves it. Leave approveTool out and every gated call is denied.
export function recordingApprover(log) {
  return (request) => {
    log.push({ toolName: request.toolName, arguments: request.arguments, risk: request.risk });
    return { approved: true, reviewerId: "cookbook-operator" };
  };
}

export async function runNotesAgent({
  model = createModel(),
  notesFile = join(tempDir("omega-cookbook-16-"), "notes.json"),
  trusted = false,
  approveTool,
  question = `Save the note "${NOTE}", then tell me every note I have.`,
  maxTurns
} = {}) {
  const mounted = await mountNotesServer({ notesFile, trusted });
  const trace = new InMemoryTraceSink();
  try {
    const app = createOmega({
      providers: [model],
      tools: mounted.tools,
      trace,
      ...(approveTool !== undefined ? { approveTool } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      agents: [
        {
          id: "notes-agent",
          name: "Notes agent",
          instructions: "You manage the user's notes with the notes_* tools. Call every tool you need in one turn, then answer in one sentence.",
          model: model.id,
          tools: [...mounted.toolNames]
        }
      ],
      defaultAgent: "notes-agent"
    });
    const output = await app.run(question);
    return { output, mounted, notesFile, events: trace.events };
  } finally {
    await mounted.client.close();
  }
}
```

Each imported tool is an ordinary Omega tool whose `execute` forwards the arguments to the server's `tools/call`. The runtime asks your `approveTool` handler first whenever the tool's annotations require it. Without a handler the call is denied with `Tool approval is required, but no approval handler is configured.`, and the server never sees it. The trace records a `tool.approval.requested` and a `tool.approval.resolved` event for each decision.

When the server answers `isError: true`, the tool throws the server's text, so the call comes back `ok: false` and the model reads `{ "ok": false, "error": "note text is empty" }`. The MCP client is a child process: close it when you are done (`mounted.client.close()`), or your script keeps running.

<details><summary>Source</summary>

The approval rule for annotated tools: `packages/core/src/runtime.ts:11765-11798`; the denial with no handler: `packages/core/src/runtime.ts:11004-11020`. An `isError` result throws: `packages/core/src/mcp.ts:4822-4860`.

</details>

### 4. The same server in the CLI

<!-- include: examples/cookbook/16-mcp-notes-agent/index.mjs#L143-L158 -->
```js
// 5. The same server through the CLI, with a throwaway HOME so your real ~/.omega is never touched.
//    `add` writes $HOME/.omega/config.json (user scope); `get` masks env values; `test` connects,
//    lists the tools and stops the server.
export function registerWithCli({ notesFile, home = tempDir("omega-cookbook-16-home-") }) {
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.OMEGA_HOME;
  delete env.OMEGA_PROFILE;
  const omega = (...args) => {
    const run = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  const add = omega("mcp", "add", "notes", process.execPath, SERVER, "--env", `NOTES_FILE=${notesFile}`);
  const get = omega("mcp", "get", "notes", "--json");
  const probe = omega("mcp", "test", "notes", "--json");
  return { home, add, get, probe };
}
```

`omega mcp` manages the servers that `omega chat` bridges in:

| Command | What it does |
| --- | --- |
| `omega mcp add <name> <command> [args…] [--env KEY=VALUE] [--trusted]` | Writes the entry to `~/.omega/config.json` (or `$OMEGA_HOME/config.json`) with file mode `0600` |
| `omega mcp get <name> [--json]` | Prints the entry with every env and header value shown as `[redacted]`; the file keeps the real value, because chat needs it |
| `omega mcp test <name> [--json]` | Connects, lists the tools, stops the server, and exits 0 when it connected, 1 otherwise |

`--trusted` on `add` sets the same trust as step 2, with the same limit.

<details><summary>Source</summary>

The command family: `packages/cli/src/mcp-command.ts:26`. The config file: `scopeFile`, `packages/cli/src/mcp-command.ts:740`, written with mode `0600` at `packages/cli/src/mcp-command.ts:867`. The masking: `packages/cli/src/mcp-command.ts:804`. The exit code of `test`: `packages/cli/src/mcp-command.ts:570`.

</details>

## What the test proves

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- `McpStdioClient` lists the three tools, the `notes://all` resource and the `summarize_notes` prompt with its argument filled in, and the server process never receives a secret set in the parent process;
- mounted untrusted, all three tools are `risk: "high"` with `approval: "on-risk"`, the approver receives both calls with the model's arguments, and the note lands in the server's file;
- with no approver, both calls fail and the server never writes its file;
- mounted `trusted: true`, `list_notes` and `server_env` run unapproved while `add_note` stays gated;
- an `isError: true` answer becomes `ok: false` with the server's message;
- an id outside the catalog and the allowlist throws `McpServerNotAllowedError` without touching the client;
- `omega mcp add` writes the entry, `get --json` masks `NOTES_FILE`, and `test --json` reports `connected: true` with the three tool names.

## Limits

> [!WARNING]
> **Limits.**
> - Trust is per server and covers read-only tools only: `trusted: true` never ungates a tool the server does not mark `readOnlyHint`, or also marks `destructiveHint`.
> - A decision approves, approves with edited arguments, or denies, and cannot answer in the tool's place ([known issue](../../../docs/public-docs/help/known-issues.md#an-approval-cannot-answer-in-the-tools-place)). A handler that throws rejects the whole run.
> - The stdio client does not pass your shell's environment on. A server that needs a key gets it from `env` in code or `--env KEY=VALUE` on the CLI, and the CLI stores that value in its config file. An empty value, `--env KEY=`, is a placeholder that `omega chat` fills from your shell instead.
> - `omega mcp` configures `omega chat` (and `omega run` and `omega worker` for a spec that names their tools), not agents you build in code, and a project-scope server never loads by itself ([known issue](../../../docs/public-docs/help/known-issues.md#omega-mcp-servers-reach-omega-run-only-with---mcp)).
> - This recipe exercises stdio only. `McpHttpClient` (Streamable HTTP) and `omega mcp login` (OAuth) are covered on the [MCP](../../../docs/public-docs/integrations/tools/mcp-options.md#http-and-oauth) page.
> - The server is a program on your machine. Approvals and trust govern which calls reach it, not what the server itself does.

<details><summary>Source</summary>

Chat passes `--trusted` on as `trustedServer`: `packages/cli/src/chat/mcp-bridge.ts:586`. Chat fills an empty env value from the shell: `packages/cli/src/chat/mcp-bridge.ts:1095`, `packages/cli/src/chat/mcp-bridge.ts:1173-1206`. Project-scope servers are dropped: `packages/cli/src/chat/config.ts:863-881`.

</details>

## Try this

- In the `isMain` block, pass `trusted: true` to `runNotesAgent`. The run prints `approvals asked: notes_add_note`: `list_notes` is marked read-only by the server and now runs without asking.
- Remove `approveTool: recordingApprover(approvals)` from the same call. Both calls fail with `Tool approval is required, but no approval handler is configured.`, and the server writes nothing.
- Change the id in `mountNotesServer` to `"my-notes"`. `connectAndRegisterMcpServer` throws `McpServerNotAllowedError` before any process starts, and its message lists the ids that are allowed.

## Next

- [Connect an MCP server](../../../docs/public-docs/how-to/tools/connect-an-mcp-server.md) is the task-sized version of this recipe.
- [MCP](../../../docs/public-docs/integrations/tools/mcp.md) documents every client and import option, several servers in one agent, resources and prompts, and the catalog.
- [75 · Read Omega's docs with an agent](../75-read-omega-docs-with-an-agent/README.md) mounts a docs server the same way and lets only its read-only tools through.
- [15 · REST API agent from OpenAPI](../15-rest-api-agent-openapi/README.md) is the other way to import someone else's tools.
