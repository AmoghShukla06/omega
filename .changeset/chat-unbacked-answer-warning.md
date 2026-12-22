---
"@omega/cli": patch
---

Fixed: `omega chat` now says so under the answer when it claims passing tests or checks that did not run after the last code change, or when the last check showed no result: "Couldn't verify this answer: …". When a command it does not know ran after the change, the line names that command instead of saying that nothing ran. Before, only `/verify status` and `/verbose` showed this warning. Warnings about the size of a change or a touched lockfile stay there.
