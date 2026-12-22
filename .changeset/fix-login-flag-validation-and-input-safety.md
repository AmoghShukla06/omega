---
"@omega/cli": patch
---

Fixed: Harden CLI login, setup, logout, and MCP token-store entry points: reject unknown login/logout flags before touching credentials, support positional vendor names in `omega setup`/`omega connect`, route `omega logout <vendor>` and `--all` through vendor credential removal while preserving `omega logout gateway` and `omega logout --yes`, support `--key-stdin` with hidden TTY prompts, avoid echoing key-like input at interactive choice and custom provider-id prompts, add a custom OpenAI-compatible option to guided login, avoid claiming "Backend ready" for unverified custom base URLs, and repair owner-owned `OMEGA_HOME` permissions only when the MCP token store file is absent.
