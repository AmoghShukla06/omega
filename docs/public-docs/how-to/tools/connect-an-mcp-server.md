# Connect an MCP server
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht1/connect-an-mcp-server.ts applies-to=sdk -->

Mount an MCP server you vouch for, give an agent only the tools it needs from it, and approve every call it makes.

## When to use

- **A tool you need already has an MCP server** ([steps](#steps)).
- **You want only some of a server's tools** ([Give the agent only the tools it needs](#give-the-agent-only-the-tools-it-needs-and-approve-each-call)).
- **Every call from an outside server should be approved** ([steps](#steps)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/tools/ht1/connect-an-mcp-server.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI, the notes server ran as a real stdio subprocess: approval was asked for `notes_add_note` and `notes_list_notes`, the note was written to the file, and the model listed "The release is on Friday".

</details>

## When not to use

- **There is an OpenAPI document and no MCP server** ([Call a REST API](call-a-rest-api.md)).
- **You want to share your own tools with other clients.** Serve them over MCP ([MCP](../../integrations/tools/mcp.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- No API key: the check below replays recorded model turns against a real MCP server, [cookbook 16](../../../../examples/cookbook/16-mcp-notes-agent/README.md)'s notes server, run over stdio.
- The command that starts your server, or its URL.
- Read [MCP](../../integrations/tools/mcp.md) for the clients and every option.

## Steps

<!-- steps -->
### Describe the server you vouch for

An allowlist entry says how to start the server and whether to believe what it says about its own tools:

<!-- include: examples/docs/how-to/tools/ht1/connect-an-mcp-server.ts#L4-L20 -->
```ts
import {
  ToolRegistry,
  connectAndRegisterMcpServer,
  runAgent,
  type McpCatalogServer
} from "@omega/core";

// Step 1: describe the server you vouch for.
export const NOTES_SERVER: McpCatalogServer = {
  id: "notes",
  name: "Notes",
  description: "Saves and lists short notes.",
  transport: "stdio",
  command: "node",
  args: ["examples/cookbook/16-mcp-notes-agent/notes-server.mjs"], // (1)
  trusted: false // (2)
};
```

<!-- annotations -->
1. A path relative to the directory the agent runs in. An HTTP server takes `transport: "http"` and a `url` instead.
2. Untrusted, the default: every tool is imported as `high` risk, so each call goes to your approval handler. `true` believes the server's read-only and destructive hints.

### Mount it

`connectAndRegisterMcpServer` starts only a server that is in the built-in catalog or on your allowlist. Any other id throws `McpServerNotAllowedError` before a process starts:

<!-- include: examples/docs/how-to/tools/ht1/connect-an-mcp-server.ts#L23-L29 -->
```ts
export function mountNotes(notesFile: string) {
  return connectAndRegisterMcpServer("notes", new ToolRegistry(), {
    allowlist: [NOTES_SERVER], // (1)
    namespace: "notes_", // (2)
    env: { NOTES_FILE: notesFile } // (3)
  });
}
```

<!-- annotations -->
1. Your entries. One with the same id as a catalog server replaces it.
2. The prefix of every tool name; without it the prefix is `notes.`.
3. The server receives the explicitly listed variables plus `PATH`, `HOME`, temporary-directory, locale and Windows executable-lookup variables. Other environment variables are not inherited.

### Give the agent only the tools it needs, and approve each call

<!-- include: examples/docs/how-to/tools/ht1/connect-an-mcp-server.ts#L32-L58 -->
```ts
const ALLOWED_TOOLS = ["notes_add_note", "notes_list_notes"];

export async function main(notesFile = ".omega/notes.json") {
  const notes = await mountNotes(notesFile);
  console.log(`mounted ${notes.server.id}: ${notes.toolNames.join(", ")}`);
  try {
    const result = await runAgent(
      {
        name: "Note taker",
        instructions: "Save notes with notes_add_note and read them with notes_list_notes.",
        model: "openai:gpt-4o-mini",
        tools: notes.tools.filter((tool) => ALLOWED_TOOLS.includes(tool.name)) // (1)
      },
      "Remember that the release is on Friday, then list my notes.",
      {
        approveTool: (request) => {
          console.log(`approval asked: ${request.toolName} (risk ${request.risk})`); // (2)
          return { approved: true, reviewerId: "you" };
        }
      }
    );
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await notes.client.close?.(); // (3)
  }
}
```

<!-- annotations -->
1. The server has three tools. The model is offered these two only; `notes_server_env` does not reach it.
2. Every call of an untrusted server asks. Put your real approval step here: see [Require approval](require-approval.md).
3. Stops the server process.
<!-- /steps -->

<details><summary>Source</summary>

The allowlist check, the catalog override and the default namespace (`packages/core/src/mcp-registry.ts:210-228`, `packages/core/src/mcp-registry.ts:244-252`); trust is passed on to the importer (`packages/core/src/mcp-registry.ts:262-268`), which believes a server's hints only when it is trusted (`packages/core/src/mcp.ts:4417-4425`); the server's environment (`packages/core/src/mcp.ts:1031-1056`); `close` stops the process (`packages/core/src/mcp.ts:1587-1595`).

</details>

## Check that it works

The check keeps the notes file in a temporary directory, replays three model turns (save, list, answer), then tries to mount a server that is on no allowlist:

<!-- verified-by: examples/docs/how-to/tools/ht1/connect-an-mcp-server.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/connect-an-mcp-server-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/connect-an-mcp-server-check.ts -->
```text
mounted notes: notes_add_note, notes_list_notes, notes_server_env
approval asked: notes_add_note (risk high)
approval asked: notes_list_notes (risk high)
answer: Saved. Your notes: The release is on Friday.
the notes file holds: [ "The release is on Friday." ]
mount "wiki": McpServerNotAllowedError, nothing started
```

The server wrote the note itself, into the file you granted it. The test also checks that, with the entry marked `trusted: true`, `notes_list_notes` imports as `low` risk and is not asked about. It checks too that the server did not receive a variable set only in the agent's process.

## Variations

<!-- tabs -->
<!-- tab: A catalog server -->
The built-in catalog has entries for common servers such as `filesystem`, `git` and `github`. Pass the id with no `allowlist` entry, and `env` or `authToken` for its credentials. The ids are listed in [The server catalog](../../integrations/tools/mcp.md#the-server-catalog).
<!-- tab: Several servers -->
Mount each server into the same `ToolRegistry` with its own namespace, and pass the union of the tools you allow. See [Several servers in one agent](../../integrations/tools/mcp-options.md#several-servers-in-one-agent).
<!-- /tabs -->

<details><summary>Source</summary>

The catalog entries (`MCP_SERVER_CATALOG`, generated into `packages/core/src/mcp-registry-catalog.generated.ts`); `env` goes to a stdio server and `authToken` to an HTTP one (`packages/core/src/mcp-registry.ts:298-321`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A stdio server runs with your user's permissions. The minimal environment keeps your variables from it, not your files: run a server you do not trust in a container or under a separate account.
> - Servers added with `omega mcp add` are loaded by `omega chat`, by `omega run` and `omega worker` when a spec names their tools, and not by agents you run from code. See [Known issues](../../help/known-issues.md#omega-mcp-servers-reach-omega-run-only-with---mcp).
> - `trusted: true` believes whatever the server claims. A tool the server marks read-only, and not destructive, runs unasked, whatever it does.

## If something goes wrong

- **`MCP server "<id>" is not allowed: it is not in the curated catalog or the caller allowlist.`** Add an entry with that `id` to `allowlist`.
- **`Tool approval is required, but no approval handler is configured.`** The run has no `approveTool`, so every call of an untrusted server is refused.
- **A tool fails because the server lacks a setting.** The server sees only the variables you grant: add the one it needs to `env`.
- [Tools and MCP troubleshooting](../../help/troubleshooting/tools-and-mcp.md) lists the other tool errors.

<details><summary>Source</summary>

The error message (`packages/core/src/mcp-registry.ts:192-208`); with no handler the runtime refuses the call (`packages/core/src/runtime.ts:10965-10981`).

</details>

## Related

<!-- cards -->
- [MCP](../../integrations/tools/mcp-options.md#allowlisted-servers-connectandregistermcpserver): every option of `connectAndRegisterMcpServer`, the clients and trust.
- [Deny tools by default](deny-tools-by-default.md): a second check on which imported tools may run.
- [Cookbook 16 · MCP notes agent](../../../../examples/cookbook/16-mcp-notes-agent/README.md): the same server, its resources and prompts, and `omega mcp`.
<!-- /cards -->
