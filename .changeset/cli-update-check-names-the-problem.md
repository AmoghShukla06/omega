---
"@omega/cli": patch
---

Fixed: `omega update --check` now says "couldn't reach the release server" only when no answer came, and says it once. An HTTP error, a file that is not a release manifest, and a manifest that `OMEGA_RELEASE_PUBLIC_KEY` did not sign each get their own message. Before, all of them read like a network problem, a failed signature check included.
