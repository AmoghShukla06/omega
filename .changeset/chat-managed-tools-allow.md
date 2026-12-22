---
"@omega/cli": patch
---

Fixed: `omega chat` now honors `tools.allow` in managed settings. A matching rule was read but had no effect, so an administrator's pre-approved command still opened the approval card, and a session with nobody to answer refused it. In a trusted directory, a rule now skips the card for a command of moderate risk (such as `npm install`) when every command in the line is covered, and for a read-only tool defined in code or imported from OpenAPI whose only reason to ask is its declared high risk. Everything else asks as before: high and critical risk, file writes, paths outside the workspace, inline code, and any line with a command under `tools.ask` or `tools.deny`. A permission profile's own `tools.allow` still never skips a card.
