---
"@omega/studio-adapter-bridge": minor
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: `omega serve` now locates the packaged `python-bridge/omega_bridge/_asgi_launch.py` ASGI launcher when starting custom `http.app` routes from `langgraph.json` in bundled CLI installs, instead of failing with a missing-launcher startup error. `@omega/studio-adapter-bridge` now exports `resolveAsgiLauncher` and `ASGI_LAUNCHER_MISSING_MESSAGE`, and `@omega/agent-server` surfaces that diagnostic when the launcher is missing from an install while keeping arbitrary application errors redacted.
