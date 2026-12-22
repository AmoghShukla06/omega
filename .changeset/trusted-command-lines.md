---
"@omega/core": minor
---

Added: command allowlists can explicitly trust exact canonical command lines, so approved nested shell commands are usable on unattended surfaces without weakening the existing denylist or visible-program checks. Refusals now name `trustedCommandLines` as the setting for deliberately nested commands.

Upgrade: nothing to change for existing callers. `trustedCommandLines` is a new optional sandbox policy field, so every existing `SandboxPolicy`, agent spec, task and delegated-work session stays valid; set it only to trust a nested command line you run on purpose.

<!-- api-compatible: @omega/core#AgentTask.sandbox - the sandbox policy only gains the optional trustedCommandLines field, so every existing task value still type-checks -->
