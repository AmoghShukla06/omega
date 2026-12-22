---
"@omega/cli": patch
---

Fixed: `omega chat --atif-path` writes ATIF-v1.8 and accurate totals. The file was labelled v1.6 although it already used a v1.7 field. `completion_tokens` now includes reasoning tokens, a token count or price that nobody reported is left out instead of written as 0, the total cost is left out when a call could not be priced, and a tool result with no recorded model response no longer makes Harbor reject the file. The `OmegaHarborAgent` adapter in `integrations/harbor` follows the same rules, reports unknown usage to Harbor as unknown instead of $0, and is now documented in its README.
