---
"@omega/cli": patch
---

Fixed: when the backend saved for `omega chat` no longer exists (its provider was removed, or the project came from another machine), the refusal now names the file that saves it, `.omega/chat.config.json` or `~/.omega/config.json`, and how to start anyway: `--backend <name>` for one launch, or a change in that file. A one-shot launch no longer calls it "the backend name given" when none was given. The exit code is still 2, and a name that is not close to a known one is still not repeated.
