---
"@omega/core": patch
---

Fixed: an `anthropic:` model on a local endpoint (`ANTHROPIC_BASE_URL`), a Cohere provider with a local `baseUrl` and a Bedrock provider with a local `endpoint` wait up to 300 seconds for the first streamed byte and between bytes, as every other local model does. They stopped at 60 seconds for the first byte and 180 seconds of silence. A hosted endpoint, and a limit you set yourself, work as before.
