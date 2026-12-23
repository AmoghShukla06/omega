---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `omega` asks fewer needless questions and says more in the ones it asks. Printing the home directory (`echo "HOME=$HOME"`) and adding a directory to the end of `PATH` with `export` (`export PATH=$PATH:./node_modules/.bin`) run without a question. When `git clone --upload-pack=…` or a similar option starts a program, the question names that program.
