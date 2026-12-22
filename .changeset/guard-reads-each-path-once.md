---
"@omega/core": patch
---

Fixed: a sandbox with `antiLeak.forbiddenPaths` no longer holds a command for seconds while it checks a line with many directory changes, many file names, or a long inline script or path. Each path, link and directory is now read once for the command instead of again for every word and directory, and nothing is read below a directory that does not exist. Which commands run, are asked about or are refused does not change.
