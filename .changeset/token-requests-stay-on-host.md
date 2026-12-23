---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: the token requests of the watsonx and SAP AI Core providers follow a redirect only to the same address, or from http to https on the same host name. Any other redirect stops with an error that names the two hosts, before anything is sent there.
