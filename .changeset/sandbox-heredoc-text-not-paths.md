---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: chat's sandbox no longer refuses a shell command that writes a file with `cat` or `tee` and a here-document just because the file's text mentions a protected path, such as a test that names a `.omega` fixture folder. The text a here-document copies into a file is content, not a path the command opens. A command that reads a protected path is still refused, and so is a here-document fed to a shell, an interpreter or a pipe.
