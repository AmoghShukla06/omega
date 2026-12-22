---
"@omega/core": patch
---

Fixed: `antiLeak.protectIgnoredPaths` now also holds for the commands of a `DockerSandbox`. Before each command the sandbox asks Git which paths it ignores and mounts them read-only, and it refuses a command that names an ignored path that does not exist yet. When Git cannot list the ignored paths, or there are more than 2,000 separate ones, nothing is run and the error says why.
