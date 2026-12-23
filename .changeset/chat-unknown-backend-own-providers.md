---
"@omega/cli": patch
---

Fixed: a one-shot `omega chat` with an unknown `--backend` now knows the providers you added with `omega providers add`. A typo of one is named with the provider as the closest match, your providers come first in the list of backends, and the card says how to add one with `omega providers add` instead of naming `OMEGA_PROVIDERS_FILE`. The refusal of a piped or interactive chat gives the same command.

Changed: with `--json`, the `setupRequired` record of an unknown backend has `"model": null` when no model was named. It repeated the backend's name there before.
