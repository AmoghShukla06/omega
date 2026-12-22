# Read web pages with web_fetch
<!-- page: type=reference status=ready -->

This page holds `web_fetch`, `web_fetch_many` and custom tool pointers for [Tool sources](index.md).

## Read web pages

`web_fetch` reads one web page or text-based PDF and returns its text. `web_fetch_many` reads a list of 1 to 32 known URLs in one call, 8 at a time, and returns one result per URL. Build them with `createWebFetchTool` and `createWebFetchManyTool` from `@omega/core`, around a page reader such as `createHttpWebFetchPort()`, which refuses addresses that are not public and checks every redirect. Each tool also saves the complete response as a file in the run's sandbox, so neither is marked read-only. The page reader keeps an idle connection open for up to 5 seconds and reuses it only for its own next request to the same checked address and port, and for HTTPS the same TLS name. If the site closed that idle connection before answering, the reader sends the request once more on a new connection. Apart from trying the next checked address when a connection fails, this is the only resend.

[Build a research assistant](../../tutorials/research-assistant.md) gives an agent `web_search` and `web_fetch`, and [Verify before you answer](../../how-to/agents/verify-before-you-answer.md) counts each page `web_fetch` opens as a source.

<details><summary>Source</summary>

`createWebFetchTool` (`packages/core/src/web-research.ts:1385-1433`); `createWebFetchManyTool`, its limit and its concurrency (`packages/core/src/web-research.ts:1435-1522`, `packages/core/src/web-research.ts:57-59`); the page reader's address check (`packages/core/src/web-research.ts:472-478`).

</details>

## Write your own

A tool you write yourself is covered on [Tools](../../components/tools.md). Whatever the source, check each tool's annotations before you rely on the approval gate: [Approvals and human in the loop](../../components/approvals-and-hitl.md) explains which calls ask.
