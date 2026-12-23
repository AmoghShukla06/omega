---
"@omega/cli": patch
---

Fixed: `omega society run --json` now prints one JSON object on stdout, `{ "deliverable": false, "error": "<message>" }`, when a run is refused before it starts: a missing goal, a bad value, no model to run on, or a budget the model cannot measure. Before, stdout was empty and only stderr had the message. The message on stderr and exit code 2 are unchanged.
