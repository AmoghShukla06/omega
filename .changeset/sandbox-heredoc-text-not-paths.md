---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: chat's sandbox no longer refuses a shell command that writes a file with `cat` or `tee` and a here-document just because the file's text mentions a protected path, such as a test that names a `.omega` fixture folder. The text a here-document copies into a file is content, not a path the command opens. This covers only a shell line that is one bare `cat` or `tee` command with plain text in its here-documents and a plain name as each delimiter (`EOF`, `'EOF'`, `"EOF"` or `\EOF`), in a line for bash, sh or dash. A line for another shell, such as zsh or csh, is still scanned whole. A command that reads a protected path is still refused, and so is a here-document fed to a shell, an interpreter, a pipe or a substitution, and one on a line that runs another command.
