# CLI usage in scripts, CI, chat and web
<!-- page: type=reference status=ready -->

This page holds scripting, CI, interactive chat and web server details for [The omega CLI](cli.md).

## An `omega` command for scripts and CI

The shell function from [Installation](installation.md#check-your-setup) exists only in the shell you defined it in. A script run with `bash script.sh`, a cron job or a CI step starts a new shell that cannot see it: it fails with `omega: command not found`, or finds another `omega` on the `PATH`, such as an older install.

Give them a real command. `install.sh` installs a copy that keeps the build of the day you ran it. To run your checkout's current build, write a two-line script into `~/.local/bin` from the repository root. It removes an `omega` link that `install.sh` made there first, so the installed copy is left as it is:

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
mkdir -p "$HOME/.local/bin"
rm -f "$HOME/.local/bin/omega"
printf '#!/bin/sh\nexec node "%s/packages/cli/dist/index.js" "$@"\n' "$PWD" > "$HOME/.local/bin/omega"
chmod +x "$HOME/.local/bin/omega"
command -v omega
```

`~/.local/bin` must be on your `PATH`, and in a new shell the last command must print the file you wrote. If it prints another path, an older `omega` comes first: remove it, or put `~/.local/bin` before it. In CI, add the directory to the job's `PATH`.

## Talk to an agent: `chat` and `web`

`omega chat` opens a chat in the terminal, and `omega web` serves the same chat as a local web page. Both run governed tools under a sandbox rooted at the directory you start them in.

| Flag | Meaning |
| --- | --- |
| `--backend <backend>` | The model: `echo` (offline, no key), a vendor such as `anthropic` or `openai` (needs a stored credential from `omega login`, or the vendor's API-key environment variable such as `OPENAI_API_KEY`), `gateway`, or `vertex` |
| `--model <model>` | A model name for that backend |
| `--session <id>`, `--continue` | Resume a saved session and its memory |
| `--workspace <dir>` | The sandbox root for file, shell and search tools, by default the current directory |
| `--json` | One JSON record per turn instead of the terminal interface (`omega chat`). With prompts piped in, every line runs; if any turn fails (its record has `error` and `recovery.status: "failed"`), the command exits 1 after the last line, and 0 when every turn answered. A line over `OMEGA_MAX_STDIN_BYTES` (32 MB by default) stops the run there with exit 2. See [Exit codes](../reference/exit-codes.md). |
| `--orchestration-scripts` | Opt in to experimental orchestration scripts in `omega chat`. [Turn it on and check it](../chat/orchestration-script-runs.md#turn-it-on-and-check-it) gives the launch commands, expected output and recovery steps. |
| `--port <n>`, `--host <h>` | Where `omega web` listens: a free port on `127.0.0.1` by default |

One chat turn on the `echo` backend runs offline:

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
echo "hello there" | omega chat --backend echo --json
```

The turn record's `content` is `Echo: hello there`. The chat keeps its state in `.omega/` in the working directory: `chat-memory.json` (the memory store) with `chat-memory.json.key` (its key) and `chat-memory.json.tombstones.json` (records parked for recovery), and `chat-sessions.v2/` (the sessions), plus a `.gitignore` that keeps that state out of git. `omega web` signs you in with a one-time token in the address it prints, which becomes a session cookie, and it also refuses requests from other hosts and other sites. [Local web console](../deploy/web-gui.md) covers it, and [See your run](see-your-run.md) opens it.

> [!WARNING]
> With no `--backend`, `omega chat` uses Vertex AI when Google Cloud credentials are in your environment, and bills that project. Pass `--backend echo` to stay offline. [Installation](installation.md#state-credentials-and-network) lists both routes that can call Vertex AI.
