---
"@omega/cli": patch
---

Fixed: `omega permissions trust-directory` and `omega chat --trust-directory trusted` work at your terminal when `HTTPS_PROXY` or `HTTP_PROXY` is set. Omega restarts itself once to use the proxy, and these commands took that restart for an Omega tool call. A command that an Omega tool call runs is still refused.
