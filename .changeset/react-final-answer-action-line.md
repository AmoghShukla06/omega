---
"@omega/core": patch
---

Fixed: `withTextToolCalling` keeps a final answer whose text has an `action:` line, such as a YAML workflow. Only an `Action:` line with an `Action Input:` after it counts as a tool call next to a `Final Answer:`, and the answer now runs to the end of the reply.
