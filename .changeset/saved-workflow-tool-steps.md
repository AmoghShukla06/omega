---
"@omega/cli": patch
"@omega/core": patch
---

Added: saved workflows launched from chat can include tool steps. Each step uses the runtime's normal approval gate and sandbox, and its result is available to later workflow steps; unattended runs still refuse tools that require approval.
