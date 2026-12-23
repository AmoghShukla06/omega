---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: an Azure OpenAI request follows a redirect only to the same address (scheme, host and port), or from http to https on the same host name, and at most five in a row. Any other redirect stops with an error that names the two hosts, before anything is sent there. A gateway that answers with a redirect to another path, or from http to https, keeps working, for streamed and whole answers.

Upgrade: nothing to do, unless your Azure OpenAI endpoint redirects to another host or port, or from https to http. Then set the new address, in `AZURE_OPENAI_ENDPOINT` or the provider's `endpoint`.
