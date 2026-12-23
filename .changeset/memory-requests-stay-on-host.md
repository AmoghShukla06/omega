---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: a request with a key of a memory backend, a multimodal adapter or a visual reranker follows a redirect only to the same address (scheme, host and port), or from http to https on the same host name, and at most 20 in a row. Any other redirect stops with an error that names the two hosts, before anything is sent there. A request sent through a `fetch` of your own counts as one with a key, since that `fetch` may add it. After a redirect to another host, `httpCrawlFetch` sends only the `Accept`, `Accept-Language`, `Range` and `User-Agent` headers of its `headers` option.
