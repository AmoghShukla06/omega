---
"@omega/core": patch
---

Fixed: `antiLeak.protectIgnoredPaths` now also holds for the commands of a `DockerSandbox`. The paths Git ignored when the sandbox was built, and that exist when a command starts, are mounted read-only for it, and so is each ignored path the command names. A command that names an ignored path that does not exist yet is refused, as in a `LocalSandbox`. When the sandbox cannot cover every ignored path, for example because Git cannot list them or there are more than 2,000 separate ones, nothing is run and the error says why.

Fixed: a `LocalSandbox` with `protectIgnoredPaths` waits up to 10 seconds for Git to list the ignored paths when it is built, instead of 2, and warns once when Git could not list them. Git's system settings, such as `safe.directory`, now count.

Fixed: a `readOnlyPaths` entry with a comma or a double quote in its name, or in the name of the root, no longer stops the commands of a `DockerSandbox`.
