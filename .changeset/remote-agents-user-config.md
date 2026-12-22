---
"@omega/cli": patch
---

Added: a remote A2A agent can join the chat's roster for `/delegate` and `/background` from your own config, `~/.omega/agents/<name>.json`. A repository's `.omega/agents` file that names a host or a key variable is ignored, with one line that names the file and how to add the agent to your config, and a remote agent's key variable cannot be a model provider's or Omega's own credential. `OMEGA_LOCAL_ONLY=1` and `OMEGA_OFFLINE=1` stop every request to a remote agent, and `/privacy` lists each one.
