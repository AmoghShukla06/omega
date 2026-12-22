---
"@omega/cli": patch
---

Fixed: a closed stderr no longer crashes the CLI. When the process reading Omega's stderr closed its pipe, the next diagnostic write failed with `write EPIPE`, nothing handled it, and the CLI died with an uncaught exception and exit code 1, even when the command had succeeded or failed with another code. The command now finishes and exits with its own code. The same rules now also apply from the start of the commands that run without loading the full CLI (`login`, `auth`, `whoami`, `credits`, `chat` and others). A closed stdout still ends the command quietly, as before, and any other stream error is still raised.
