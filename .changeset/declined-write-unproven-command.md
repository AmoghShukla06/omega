---
"@omega/core": patch
"@omega/cli": patch
---
Fixed: after you decline a file edit, a command such as `npm test` that Omega refuses for the rest of the turn now says why: Omega can't prove the command leaves the declined file alone. The reason and the tool card used to say that the command itself was a write to that file. What is refused has not changed.

Upgrade: nothing to change. Only the text of the refusal reason differs, and it still starts with `DECLINED_WRITE_REFUSAL_PREFIX`.
