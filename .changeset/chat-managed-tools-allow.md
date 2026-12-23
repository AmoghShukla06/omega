---
"@omega/cli": patch
---

Fixed: `omega chat` now honors `tools.allow` in managed settings. A matching rule was read but had no effect, so an administrator's pre-approved command still opened the approval card, and a session with nobody to answer refused it. In a trusted directory, a rule now skips the card for a command of moderate risk (such as `npm install`) when every command in the line is covered, and for a read-only tool defined in code whose only reason to ask is its declared high risk. Everything else asks as before: plan mode, high and critical risk, inline code, a word that leads outside the workspace or names a protected path such as `.env` or `.git`, a `cd` with no folder name, arguments the line does not show (`xargs`, a `curl` config file), and any line with a command under `tools.ask` or `tools.deny`, including one that another program starts. No rule applies once a run has read a tool result flagged for prompt injection. A permission profile's own `tools.allow` still never skips a card, and a managed settings overlay cannot add an allow rule to a system file.

Upgrade: `tools.allow` rules that had no effect in chat now take effect. Review them before you upgrade, above all a rule that names a whole command tool.
