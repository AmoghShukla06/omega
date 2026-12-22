---
"@omega/cli": patch
---

Fixed: when `omega update` cannot reach the release server or download a release, it now says why: a refused connection, a failed DNS lookup, a timeout, a redirect loop or an untrusted certificate, with the error code. For a certificate it names `NODE_EXTRA_CA_CERTS`. When a redirect led to another server, it names that server as the one that failed, and says that a redirect led there. When a proxy on another port refused the connection, it adds the proxy's address. Before, it said only `fetch failed`.
