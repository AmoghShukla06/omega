---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: `grep` and `find_files` now follow the same `antiLeak.forbiddenPaths` rule as `file_read`, with ripgrep and with the `grep`/`find` fallback. Protected paths are left out of the search whatever `includeHidden`, `includeIgnored` or the glob say, every result is checked again by its resolved path, and a search path that is itself protected is refused. The result lists what was left out, by name only, in `protectedPathsSkipped`. A folder added with `/sandbox-add-read-dir` stays searchable.

Added: an optional `searchProtection(path)` method on `Sandbox`, implemented by `LocalSandbox` and `DockerSandbox`, that tells a search tool which paths to leave out and whether a path it found may be read.

Upgrade: nothing to change for `@omega/core` users with a `LocalSandbox` or `DockerSandbox`. A custom sandbox that protects paths should implement `searchProtection`; without it, `grep` and `find_files` filter nothing in that sandbox, as before.
