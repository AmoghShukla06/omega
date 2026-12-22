---
"@omega/cli": patch
---

Fixed: a failed `omega chat` turn no longer puts the provider's error text into the conversation. Later requests, including requests to another provider after `/model`, say only that the turn failed; the error stays in the saved record. A resumed chat and `/history` show the failure as the live chat did instead of as an answer with the raw error body, also for sessions saved by earlier versions. `/debug` lists the failures of a resumed session, and a command whose model call fails, such as `/compact`, shows the same classified message as a failed turn.
