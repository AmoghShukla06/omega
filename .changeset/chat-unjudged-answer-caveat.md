---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `omega chat` now says "Not verified: the independent check could not run" whenever the reviewing model was asked about the final change and gave no judgement, for example after a lost connection, also when the re-check that follows fails too. An objection from the independent check stays on the answer when the re-check after it changed nothing.

Fixed: in `@omega/core`, an `abstained` verification receipt carries `retries` whenever the verifier's own model call failed, also when its error policy accepted the answer. Before, only an answer delivered after the repair budget ran out had it.

Upgrade: nothing to change. `retries` was already an optional field of the receipt.
