---
"@omega/cli": patch
---

Fixed: the standalone installer now detects musl and Linux hosts below the glibc 2.28 floor before downloading, and points those hosts to a compatible container or unofficial Node.js build instead of reporting only a generic Node version failure.
