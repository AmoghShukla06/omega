# Core journey: install, chat in a fresh folder, trust, a tool call, omega runs

This walk installs the CLI the way a new user gets it, from a packed tarball, then chats in a fresh folder. It answers the trust card both ways, lets the agent read a file with a tool, and looks the run up afterwards. A scripted model on `127.0.0.1` answers, so the walk needs no key and contacts no provider.

`walk.sh` runs every step below and exits 0 when each check passes. The CLI's test suite runs the line-mode part in `packages/cli/src/journey-core-walk.test.ts`.

## Run the whole walk

<!-- verified-by: examples/journeys/core/walk.sh -->
```bash
examples/journeys/core/walk.sh
```

- **What you see:** one `== N.` heading per step, an `ok:` line per check, then `walk: ok. Transcripts and logs are in <dir>`. Each run writes a fresh `core-walk.*` directory under `.omega/journeys/`, or under a directory you name.
- **If it fails:** the script stops at the first failed check with `walk: FAILED:` and the file to read, such as `build.log` in that directory. Set `WALK_SKIP_BUILD=1` to rerun without `pnpm -r --sort build` once a build has passed.
- **Source:** `examples/journeys/core/walk.sh`.

You need Node 22.18 or later, pnpm 10.12.1 and `python3` (for the pseudo-terminal). Build from a checkout first, as [Installation](../../../docs/public-docs/get-started/installation.md) describes.

## The steps

### 1. Install from a packed tarball

```bash
pnpm -r --sort build
pnpm --filter @omega/cli bundle
mkdir -p /tmp/omega-pack
cd packages/cli/dist-bundle && npm pack --pack-destination /tmp/omega-pack && cd -
export HOME=$(mktemp -d)
npm i -g --prefix ~/omega-user /tmp/omega-pack/omega-cli-1.8.2.tgz
export PATH=~/omega-user/bin:$PATH
omega --version
omega --help
```

- **What you see:** `npm pack` prints `omega-cli-1.8.2.tgz`, which it writes to `/tmp/omega-pack/`. `omega --version` prints `1.8.2`, and `omega --help` lists `omega chat` under "Getting started".
- **If it fails:** `npm pack` stops with `ENOENT` when the `--pack-destination` folder is missing, so run the `mkdir -p /tmp/omega-pack` line first. Pack `dist-bundle/`, not `packages/cli`. A tarball of `packages/cli` holds `workspace:*` dependencies, so `npm i -g` stops with `EUNSUPPORTEDPROTOCOL`. A build error is covered in [Install and build](../../../docs/public-docs/help/troubleshooting/install-and-build.md).
- **Source:** the bundle step, `packages/cli/scripts/bundle.mjs`; the install it mirrors, `install.sh`.

### 2. Start the scripted model

```bash
node examples/journeys/core/fake-model.mjs /tmp/omega-model-url &
export OMEGA_MODEL_BASE_URL=$(cat /tmp/omega-model-url) OMEGA_MODEL=fake-model OMEGA_MODEL_API_KEY=local-walk-key
```

- **What you see:** `fake model listening at http://127.0.0.1:<port>/v1`. It answers a question with a `file_read` call for `notes.txt`, then quotes what the tool returned.
- **If it fails:** the script imports `packages/core/dist/testing.js`, so build the checkout first. `OMEGA_MODEL_BASE_URL` empty means the URL file was read before the server wrote it; read it again.
- **Source:** `examples/journeys/core/fake-model.mjs`; the endpoint variables of `--backend gateway`, [Set up and log in](../../../docs/public-docs/chat/setup-and-login.md).

### 3. Chat in a fresh folder, in line mode

```bash
mkdir ~/proj && cd ~/proj && echo hello > notes.txt
echo "what is in notes.txt?" | OMEGA_TRACE_FILE=.omega/trace.json omega chat --backend gateway
```

- **What you see:** under `omega`, the tool call `◦ read notes.txt`, its result `→ 1 line`, then the answer `notes.txt says: hello`. The session ends with `session saved — resume: omega chat --continue`. With `OMEGA_TRACE_FILE` set, this line-mode chat writes its trace to `.omega/trace.json`, which step 5 opens. The full-screen chat in step 4 writes no trace file.
- **If it fails:** with `OMEGA_MODEL_BASE_URL` unset, the chat names it and says to `/exit`, set it and start `omega chat` again. Line mode asks no trust question, so pass `--trust-directory reduced` in a folder you did not write.
- **Source:** the line-mode tool cards, `packages/cli/src/chat/stream-records.ts`; the trust rules, [Sandbox and safety](../../../docs/public-docs/chat/sandbox-and-safety.md#directory-trust).

### 4. The full-screen chat and the trust card

```bash
mkdir ~/proj-tui && cd ~/proj-tui && echo hello > notes.txt
omega chat --backend gateway
```

- **What you see:** the card `New directory — trust check`, which opens on **run reduced**. Press Enter to keep the session reduced (`Running reduced for this session (answer not saved)`), or press ↑ then Enter to trust the folder for this session (`Directory trusted for this session (answer not saved)`). Ask `what is in notes.txt?`: a `Read · notes.txt` card shows `hello`, then the answer.
- **If it fails:** if the trust card does not appear, check that you are in an interactive terminal and check for a saved decision with `omega permissions trust-directory status` (`/trust reset` forgets a saved trust; for a saved reduced choice, use `/trust` or start in a fresh folder), then re-run `omega chat --backend gateway`. If you picked the wrong choice, type `/trust` inside chat, move to the row you want with ↑/↓, then press Enter; or `/exit` and re-run `omega chat --backend gateway` since session-only answers save nothing. In reduced mode, `file_read` only reads, so it still runs; shell commands and network tools ask first.
- **Source:** the card, `packages/cli/src/chat/directory-trust.ts`; the walk's pseudo-terminal driver, `examples/journeys/core/pty-walk.mjs`.

### 5. omega runs, and the run's trace

```bash
cd ~/proj
omega runs list
omega trace list
omega trace get <traceId>
```

- **What you see:** `omega runs list` prints `(no durable runs in .omega/runs.json)`, then `omega chat sessions in .omega/chat-sessions.v2/ (kept apart from durable runs), newest first:`, then the chat session from step 3 as `chat-…  saved  1 turn  started …  last …  open: omega chat --session chat-…`, then `traces of line-mode chats run with OMEGA_TRACE_FILE=.omega/trace.json: omega trace list, then omega trace get <traceId>`. `omega trace list` reads `.omega/trace.json` in this folder and prints one line per run; its first column is the `<traceId>`. `omega trace get` lists the run's events, with `tool.started  file_read` and `tool.finished  file_read ok`.
- **If it fails:** a chat session is not a durable run; the `omega chat --session` command on its row reopens it. `omega trace list` asks for `--trace-file` when this folder has no `.omega/trace.json`: only the line-mode chat started with `OMEGA_TRACE_FILE` (step 3) records a trace, and the full-screen chat (step 4) records none.
- **Source:** `packages/cli/src/runs-command.ts`, `packages/cli/src/trace-command.ts`; the commands, [omega runs](../../../docs/public-docs/reference/cli/runs.md) and [omega trace](../../../docs/public-docs/reference/cli/trace.md).
