---
"@omega/cli": patch
---

Fixed: `omega chat` no longer writes desktop-notification and window-title escape codes into redirected output. A `--json` run, or a run whose stdout and stderr go to files or pipes, now keeps those escapes out of both streams, and a failed `--json` turn writes one plain line to stderr saying the turn failed, with the details left in the JSON record.
