---
"@omega/core": patch
---

Fixed: with `antiLeak.forbiddenPaths`, checking a command that names a file many folders deep reads far fewer of those folders. Which commands run, are asked about or are refused does not change.
