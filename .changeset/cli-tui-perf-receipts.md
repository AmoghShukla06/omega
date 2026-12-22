---
"@omega/cli": patch
---

Added: with local diagnostics turned on (`/privacy diagnostics on`), each settled turn in the full-screen chat records a timing sample in `.omega/local-diagnostics.json`: total time, time to first streamed text, tool count and tool time, and how full the context window was. The sample holds no prompt, answer, model or provider. `/doctor perf` shows the newest samples and compares this session's median and p95 turn time with earlier sessions; `/doctor perf --json` prints the same report as JSON. The ledger keeps the newest 200 timing samples. With diagnostics off, nothing is recorded. Turning diagnostics on is now signed with this machine's key, so a ledger that arrives with a cloned repository cannot turn recording on; if you had turned it on before this release, run `/privacy diagnostics on` once more.
