---
"@omega/core": minor
"@omega/cli": minor
---

Added: plugin manifests can declare an `engines.pluginApi` compatibility range. Omega now gates startup on that range and `omega plugins check` scans every installed plugin after an upgrade, reporting host, API, configuration and integrity blockers. Manifests from the original `omega-plugin/v1` format remain compatible when the new range is omitted.
