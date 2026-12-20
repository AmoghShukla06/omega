# Windows and WSL
<!-- page: type=troubleshooting status=ready applies-to=cli,sdk -->

## Running Omega from Windows against a WSL repository

Omega can run from Windows with a project stored in WSL. Point `--workspace` at the repository's UNC path, for example `omega chat --workspace '\\wsl.localhost\Ubuntu-22.04\home\me\project'` in PowerShell.

Omega detects the distribution in that path. Git and shell commands are routed through `wsl.exe -d <distribution>`, and the working directory is converted to its Linux form before the command starts. Windows drive paths used as command arguments are converted to `/mnt/<drive>/...`.

The older `\\wsl$\<distribution>\...` spelling works as well. Keep the distribution name in the workspace path; Omega uses it to select the WSL distribution.

## Running Omega inside WSL

For the fewest boundary crossings, install and run Omega inside the WSL distribution: open the WSL terminal, change to the repository with its Linux path (for example `~/project`), and run `omega chat` there.

Do not pass a Windows path as the WSL process's working directory. Convert it first with `wslpath -u`, or start from the repository directory inside WSL.

## If Git still reports a path error

1. Confirm the distribution name in the UNC path is installed: `wsl.exe --list --verbose`.
2. Confirm the repository is readable from WSL: `wsl.exe -d Ubuntu-22.04 --cd /home/me/project --exec git status`.
3. Prefer running Omega inside WSL for repositories that use Linux-only hooks or toolchains.

WSL routing applies to commands started by Omega. It does not change the host's Windows path APIs or make Windows-only executables available inside the distribution.
