---
"@omega/cli": patch
---

Fixed: when Node.js is missing or too old, the standalone installer now explains musl and below-glibc-2.28 Linux hosts and points them to a distribution Node.js, a compatible container or an unofficial Node.js build. A host that already has a working Node.js 22.18+ installs as before.
