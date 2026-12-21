---
"@omega/core": patch
---

Fixed: `antiLeak.readOnlyPaths` now hold under Linux Landlock confinement when no mount namespace is available (Ubuntu's default AppArmor rule refuses one). Landlock leaves the whole workspace writable, so a command's write to a read-only path used to stay; the path is now copied before each command and put back after it, as with confinement off. Without ripgrep, `find_files` now leaves out every file under a directory that `ignoreGlobs` names, and `grep` refuses to search instead of running POSIX grep, which cannot apply `ignoreFiles` or `ignoreGlobs`.
