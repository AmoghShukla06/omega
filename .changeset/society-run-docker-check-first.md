---
"@omega/cli": patch
---

Fixed: `omega society run --route tree --sandbox docker` now checks that Docker is running before any model call. When it is not, the run is refused with exit code 2, says whether the `docker` command is missing or the daemon does not answer, and suggests `--sandbox auto` or `--sandbox local`; with `--json` the same message is on stdout as `{ "deliverable": false, "error": "<message>" }`. Before, a stopped Docker was found only after the model calls, and a missing one ended the run with one bare line on stderr.
