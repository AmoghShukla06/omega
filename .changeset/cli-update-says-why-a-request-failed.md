---
"@omega/cli": patch
---

Fixed: when `omega update` cannot reach the release server or download a release, it now says why: a refused connection, a failed DNS lookup, a timeout, a redirect loop or an untrusted certificate, with the error code. For a certificate it names `NODE_EXTRA_CA_CERTS`. When a redirect or a proxy led to another address, it names the one that failed. Before, it said only `fetch failed`.
