---
"@omega/cli": patch
---

Harden CLI login, setup, logout, and MCP token-store entry points: reject unknown login/logout flags before touching credentials, support positional vendor names in `omega setup`/`omega connect`, route `omega logout <vendor>` and `--all` through vendor credential removal, support `--key-stdin` with hidden TTY prompts, avoid echoing key-like input at interactive choice prompts, add a custom OpenAI-compatible option to guided login, avoid claiming "Backend ready" for unverified custom base URLs, and repair owner-owned `OMEGA_HOME` permissions before reading an absent MCP token store.
