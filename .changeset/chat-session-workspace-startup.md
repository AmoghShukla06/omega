---
"@omega/cli": patch
---

Changed: `omega chat` now checks its session and workspace flags before it starts. A `--workspace` that names a missing folder, or a path that is not a folder, is refused; chat used to create the folder and write `.omega/` into it. A `--learning` value other than `on`/`off` (or `true`/`false`, `1`/`0`, `yes`/`no`) is refused; it used to count as on. The exit line now names the session, `session saved — resume: omega chat --session <id>`, followed by the launch's store location, project and `--user` flags, instead of `omega chat --continue (or --session <id>)`. A session that ends before its first turn writes no session record. Line mode prints a stderr notice when `--fullscreen` is given and ignored. Chat prints a notice at startup when the session store cannot be written, so the session will not be saved.
