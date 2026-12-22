---
"@omega/cli": patch
---

Fixed: `omega chat --backend bedrock --model <id>` now starts a chat on Amazon Bedrock. Before, chat refused it as an unknown provider, although `omega run` already accepted it. Requests are signed with static AWS keys (from the environment or a profile) or sent with `AWS_BEARER_TOKEN_BEDROCK`. Without `--model`, chat says to pass one and shows the command to start again with, `omega chat --backend bedrock --model <id>`. A custom provider you named `bedrock` is still used first. `/setup-bedrock` now describes this instead of saying there is no Bedrock backend.
