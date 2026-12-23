---
"@omega/core": patch
---

Fixed: DeepSeek's thinking models (`deepseek-flash`, `deepseek-v4-pro`) can answer more than one message when the agent has tools. DeepSeek refuses a request with tools when an earlier answer comes back without its `reasoning_content` field, so the second message failed with a 400. On DeepSeek's own API the field is now always sent, empty where Omega kept no reasoning.

Upgrade: nothing to change. Requests to other servers, without tools, or for `deepseek-chat` and `deepseek-reasoner` are the same as before.
