---
"@omega/cli": patch
---

Fixed: `omega chat --model azure/<deployment>` with an API key now sends the request to your `AZURE_OPENAI_ENDPOINT` (or `AZURE_OPENAI_RESOURCE`), exactly as `--backend azure --model <deployment>` does, and `--model snowflake-cortex/<model>` sends it to the account in `SNOWFLAKE_ACCOUNT`. Both used the address template from the provider catalog. When the setting is missing, the CLI sends nothing and names the variable to set. With an Azure API key, neither form follows a redirect to another address. `omega login` and `omega setup` no longer try to check an Azure or Snowflake key at that template address.
