// Each provider's request shape (method, endpoint, where the key goes, body) and how its answer is
// mapped to results, pinned line by line: the page prints the same lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SEARCH_PROVIDERS } from "@omega/core";
import { main } from "./requests.ts";

test("the thirteen providers, in resolution order, and the request each one sends", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(
    SEARCH_PROVIDERS.map((p) => p.id),
    ["parallel", "brave", "firecrawl", "exa", "you", "google", "tavily", "searxng", "perplexity", "serper", "serpapi", "context", "duckduckgo"]
  );
  const lines = await main();
  const text = lines.join("\n");

  assert.match(text, /GET https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?q=node\+test\+runner&count=3&freshness=pw {2}\[x-subscription-token\]/);
  assert.match(text, /POST https:\/\/api\.parallel\.ai\/v1\/search {2}\[x-api-key\]/);
  assert.match(text, /body {"api_key":"<key>","query":"node test runner","max_results":3}/, "Tavily sends its key in the body");
  assert.match(text, /customsearch\/v1\?key=<key>&cx=placeholder-engine-id/, "Google sends its key in the URL");
  assert.match(text, /body {"model":"sonar","messages":/, "Perplexity asks the sonar model by default");
  assert.match(text, /POST https:\/\/google\.serper\.dev\/search {2}\[x-api-key\]/, "Serper sends its key in a header");
  assert.match(text, /body {"q":"node test runner","num":3,"tbs":"qdr:w"}/, "Serper sends freshness as tbs");
  assert.match(text, /GET https:\/\/serpapi\.com\/search\.json\?engine=google&q=node\+test\+runner&num=3&api_key=<key>&tbs=qdr:w/, "SerpApi sends its key in the URL");
  assert.match(text, /POST https:\/\/api\.context\.dev\/v1\/search {2}\[authorization\]/, "Context.dev sends its key as a bearer token");
  assert.match(text, /body {"query":"node test runner","index":{"id":"web"},"limit":3}/, "Context.dev searches the web index");
  assert.equal((text.match(/freshness=pw/g) ?? []).length, 1, "only Brave forwards freshness under that name; Serper and SerpApi send tbs");
  assert.equal((text.match(/ 2 results; first: Test runner \| Node\.js Documentation/g) ?? []).length, 13);
  assert.equal((text.match(/\(age /g) ?? []).length, 3, "Brave, Parallel and Exa report an age");
  assert.equal(lines.length, 48);
});
