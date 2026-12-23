---
"@omega/cli": patch
---

Fixed: `omega auth status` names the environment variable a key comes from for every provider. It said "not configured", or left the provider out, for a key set for Azure OpenAI, CLOVA, DigitalOcean, GitLab, Poe or Snowflake Cortex, although `omega chat` used that key. `--json` lists these providers too.
