---
"@omega/cli": patch
---

Fixed: a headless `omega chat` run with `--dangerously-allow-all-tools` no longer refuses a shell command that runs `rm` (`no_interactive_channel`). With nobody to ask, full access now approves it, so a build or test chain that ends by deleting a scratch file runs. Kernel confinement still keeps the delete inside the workspace and its temp directory. In an interactive session such a command still asks every time, and is still refused where chat cannot ask the person at the terminal: in a background lane of a line-mode session, or with `--json`.
