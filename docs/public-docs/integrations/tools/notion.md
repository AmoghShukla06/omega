# Read and write Notion pages from an agent
<!-- page: type=how-to status=ready backed-by=examples/docs/integrations/tools/notion.ts applies-to=sdk -->

Give an agent tools that search Notion, read pages and databases, and write pages, with every write held for your approval.

## When to use

- **An agent answers from your team's Notion pages or databases** ([Create the tools](#create-the-tools)).
- **An agent writes notes, task rows or status changes to Notion, and a person or a rule approves each write** ([Allow the writes you want](#allow-the-writes-you-want)).

## When not to use

- **Facts the agent should keep between runs:** store them in Omega memory instead ([Memory stores](../../memory/stores.md)).
- **A different API, or Notion endpoints these tools do not cover:** make tools from an OpenAPI document ([OpenAPI tools](openapi.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A Notion internal integration, with its token in `NOTION_TOKEN`. Share each page or database the agent may use with the integration; it sees nothing else.
- Read [Approvals](../../components/approvals-and-hitl.md): the write tools go through the approval gate.

`createNotionTools` returns six tools:

| Tool | Does | Approval |
| --- | --- | --- |
| `notion_search` | Finds shared pages and data sources by title | Not asked |
| `notion_get_page` | Reads a page's properties and its blocks as plain text | Not asked |
| `notion_query_database` | Queries a database's data source, by `data_source_id`, with Notion's filter and sorts | Not asked |
| `notion_create_page` | Creates a page under a page, or a row in a data source (`parent_data_source_id`) | Asked |
| `notion_append_blocks` | Adds paragraphs, headings and list items to a page | Asked |
| `notion_update_page` | Changes a page's properties | Asked |

<details><summary>Source</summary>

The tools and their order: `packages/core/src/connectors/notion.ts:426`. The read and write annotations: `packages/core/src/connectors/notion.ts:446-468`. Which calls need approval: `packages/core/src/runtime.ts:11726-11759`.

</details>

## Steps

<!-- steps -->
### Allow the writes you want

<!-- include: examples/docs/integrations/tools/notion.ts#L3-L11 -->
```ts
import { createNotionTools, runAgent, type NotionFetch, type ToolApprovalHandler } from "@omega/core";

// Stands in for your review step: it allows new pages and refuses every other write.
export const approveTool: ToolApprovalHandler = (request) => {
  console.log(`approval asked: ${request.toolName} (${request.risk})`);
  return request.toolName === "notion_create_page"
    ? { approved: true, reviewerId: "editor" }
    : { approved: false, reason: "Only new pages are allowed." };
};
```

The write tools are destructive and `high` risk, so the runtime calls `approveTool` before each one runs. With no handler, every write is refused and nothing is sent to Notion. Replace this handler with your review step.

### Create the tools

<!-- include: examples/docs/integrations/tools/notion.ts#L13-L19 -->
```ts
export async function main(question: string, fetch?: NotionFetch) {
  const token = process.env.NOTION_TOKEN;
  if (token === undefined) throw new Error("Set NOTION_TOKEN to a Notion integration token.");
  const tools = createNotionTools({
    token, // (1)
    ...(fetch === undefined ? {} : { fetch })
  });
```

<!-- annotations -->
1. The token goes only in the `Authorization` header. For a token that rotates, pass `getToken` instead; it is called for each request.

The other options:

- `fetch`: the HTTP client, `globalThis.fetch` by default.
- `timeoutMs`: the time limit of one request, `getToken` included; 30,000 by default.
- `maxBlocks`: the most blocks `notion_get_page` reads, 500 by default.
- `maxDepth`: how many levels of nested blocks it reads, 3 by default. A child page shows as its title only.
- `maxTextChars`: the most characters of page text it returns, 20,000 by default.

<details><summary>Source</summary>

The options and their defaults: `packages/core/src/connectors/notion.ts:44-75`. The token, the request, its headers, deadline and cancellation: `packages/core/src/connectors/notion.ts:137-191`, `packages/core/src/connectors/notion.ts:430-444`.

</details>

### Run the agent

<!-- include: examples/docs/integrations/tools/notion.ts#L21-L36 -->
```ts
  const result = await runAgent(
    {
      name: "Notes keeper",
      instructions: "Find pages with notion_search, then make the change the user asks for.",
      model: "openai:gpt-4o-mini",
      tools
    },
    question,
    { approveTool } // (1)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "done" : call.error}`); // (2)
  }
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. The run passes each write to `approveTool` with the tool's name, arguments and risk.
2. A refused write is a failed tool result with the handler's reason; the model reads it and the run goes on.
<!-- /steps -->

## Check that it works

The test runs the example against recorded model replies and a fake Notion API. It checks that the search runs unasked, that the approved page is created, and that a refused write sends no request.

<!-- verified-by: examples/docs/integrations/tools/notion.test.ts -->
```bash
node scripts/docs/run-snippets.mjs --only integrations/tools/notion
```

## Limits

> [!WARNING]
> **Limits.**
> - The tools send `Notion-Version: 2026-03-11`, and cover search, pages, block children and data source queries only. A database holds one or more data sources, its tables; `notion_search` with `filter` set to `data_source` finds their ids.
> - `notion_search` and `notion_query_database` return at most 100 results per call; pass `next_cursor` back as `start_cursor` for more.
> - `notion_get_page` stops at its caps and sets `truncated` to `true`. Images, files and embeds become a URL or nothing.
> - Blocks you add are plain text, at most 100 per call; `properties` are Notion's property JSON, passed on as given. Nothing is retried, including on `rate_limited`.

<details><summary>Source</summary>

The version and the caps: `packages/core/src/connectors/notion.ts:13-21`. Results per call: `packages/core/src/connectors/notion.ts:499-506`. Reading blocks: `packages/core/src/connectors/notion.ts:193-234`. Writing blocks: `packages/core/src/connectors/notion.ts:517-535`.

</details>

## If something goes wrong

A failed request throws `NotionApiError` with `status` and Notion's `code`; the model sees `notion_get_page failed: HTTP 404 object_not_found`. The message, the response body and the token are left out.

- **`unauthorized` (401).** The token is wrong or revoked.
- **`object_not_found` (404).** The page or database does not exist, or is not shared with the integration.
- **`validation_error` (400).** The properties do not match the database's schema.
- **`rate_limited` (429).** Notion allows about three requests a second; wait and ask again.

<details><summary>Source</summary>

`NotionApiError`: `packages/core/src/connectors/notion.ts:77-94`.

</details>

## Related

<!-- cards -->
- [Approvals](../../components/approvals-and-hitl.md): approval handlers, risk thresholds and refusals.
- [OpenAPI tools](openapi.md): tools for any HTTP API from its OpenAPI document.
<!-- /cards -->
