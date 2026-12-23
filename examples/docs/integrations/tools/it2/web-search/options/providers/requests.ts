// What each of the thirteen providers sends, and what it makes of the answer. Every provider in
// SEARCH_PROVIDERS is built from placeholder credentials with a fetch that records the request and
// answers from a recorded response in that provider's own format, so nothing leaves the process.
import { SEARCH_PROVIDERS } from "@omega/core";
import { PLACEHOLDER_KEYS, recordingSearchFetch, type SearchRequest } from "../../search-backends.ts";

function redact(url: string): string {
  const parsed = new URL(url);
  if (parsed.searchParams.has("key")) parsed.searchParams.set("key", "<key>");
  if (parsed.searchParams.has("api_key")) parsed.searchParams.set("api_key", "<key>");
  return decodeURIComponent(parsed.href);
}

function body(request: SearchRequest): string | undefined {
  if (request.body === undefined) return undefined;
  const shown = { ...(request.body as Record<string, unknown>) };
  if ("api_key" in shown) shown.api_key = "<key>";
  return JSON.stringify(shown);
}

export async function main() {
  const lines: string[] = [];
  for (const provider of SEARCH_PROVIDERS) {
    const requests: SearchRequest[] = [];
    const fetchImpl = recordingSearchFetch(requests); // (1)
    const port = provider.createPort({ env: PLACEHOLDER_KEYS, fetchImpl })!; // (2)
    const results = await port.search("node test runner", { count: 3, freshness: "pw" }); // (3)

    lines.push(`${provider.id} (${port.id})`);
    for (const request of requests) {
      const key = Object.keys(request.headers).find((name) => request.headers[name] === "<key>");
      lines.push(`  ${request.method} ${redact(request.url)}${key ? `  [${key}]` : ""}`);
      const sent = body(request);
      if (sent !== undefined) lines.push(`    body ${sent}`);
    }
    const first = results[0];
    const age = first?.age ? ` (age ${first.age})` : "";
    lines.push(`  ${results.length} results; first: ${first?.title}${age}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
