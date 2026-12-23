---
"@omega/computer-use-provider": patch
"@omega/cli": patch
---

Fixed: a model request with a key of the native computer-use provider follows a redirect only to the same address (scheme, host and port), or from http to https on the same host name, and at most 20 in a row. Any other redirect stops with an error that names the two hosts, before anything is sent there. A request sent through a `fetch` of your own counts as one with a key, since that `fetch` may add it.
