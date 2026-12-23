---
"@omega/cli": patch
---

Fixed: `omega society run --route tree --sandbox auto` now runs an answer's code in Docker when Docker is running, also with `OMEGA_SOCIETY_VERIFY_UNCONFINED=1` set. Before, that variable made it skip a working Docker without saying so and run the code on this machine; pass `--sandbox local` to keep that. The help, the hint, chat's startup notice and the docs now say that the variable runs `python` answers on macOS and on Linux 5.13 or later, which they do, not on macOS only.
