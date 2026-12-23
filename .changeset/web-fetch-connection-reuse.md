---
"@omega/core": patch
---

Changed: `web_fetch` and `web_fetch_many` through `createHttpWebFetchPort()` now keep an idle connection open for up to 5 seconds and reuse it for the next request from the same page reader to the same checked address and port, and for HTTPS the same TLS name. Requests now send `Connection: keep-alive` instead of `Connection: close`. Each page reader has its own connections, so two readers never share one, and TLS session resumption stays off. If a site closed an idle connection before answering, the request is sent once more on a new connection; a failure after the response has started is not resent. Every hop is still resolved and checked before it is requested. No API change.
