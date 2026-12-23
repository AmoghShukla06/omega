# Installation
<!-- page: type=how-to status=ready backed-by=examples/docs/get-started/setup.test.ts -->

Install Omega `v1.8.2` from [GitHub](https://github.com/future-agi/omega), npm, PyPI, Homebrew, or GHCR, or build from source.

## Quick install (GA `v1.8.2`)

<!-- verified-by: scripts/release/install-remote.test.mjs -->
```bash
# Omega CLI via npm global install or zero-install npx (Node.js >=22.18.0)
npm i -g @future-agi/omega
npx @future-agi/omega --version

# Omega CLI via Homebrew (macOS / Linux)
# Linux: Homebrew builds this formula from source (no bottle yet), so first run: sudo apt-get install -y build-essential
brew install future-agi/tap/omega

# TypeScript runtime, SDK, and Memory packages (npm)
npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory

# Python client (PyPI; on PEP 668 externally-managed Python, such as Debian/Ubuntu or Homebrew, run inside a venv:
# python3 -m venv .venv && .venv/bin/pip install omega-client, or use uv/pipx)
pip install omega-client

# Prebuilt container images (GHCR)
docker pull ghcr.io/future-agi/omega-server:1.8.2   # ghcr.io/future-agi/omega-*

# Standalone GitHub Releases installer (SHA-256 verified; needs Node.js >=22.18.0 and exits non-zero without it or on download failure)
sh -eu -c 'f=$(mktemp); trap "rm -f \"$f\"" EXIT; curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh -o "$f" && sh "$f" --github'
```

> **Self-hosted tracing:** For Omega or the Future AGI SDKs' default HTTP transport, set `FI_TRACES_URL` to your own collector's traces URL (`http://localhost:4318/tracer/v1/traces` locally, not Django's port 8000) with `FI_API_KEY` and `FI_SECRET_KEY`.
>
> Keep `FI_BASE_URL` as the Future AGI API address. With neither set, trace content and both keys go to Future AGI cloud.
>
> Compose publishes port 4318 only on loopback; containers and remote clients need a collector address they can reach.

## [Android/Termux](termux.md)

## Before you start

| You need | Why |
| --- | --- |
| Node.js <!-- n: node-tested -->22<!-- /n -->, release 22.18 or later | SQLite stores use `node:sqlite` (unflagged from 22.13), and Omega loads TypeScript through type stripping (on by default from 22.18). CI tests this major; packages declare <!-- n: node-declared -->>=22.18.0<!-- /n -->. Check `node -v`; if missing or old, [install Node 22.18+ locally](#if-node-is-missing-or-old) |
| pnpm <!-- n: pnpm-version -->10.12.1<!-- /n --> | The version pinned in the root `package.json` |
| Git | To clone the repository |
| Network access | Cloning the repository and downloading its dependencies need the network |
| On Linux, unprivileged user namespaces and util-linux `unshare` | Chat's shell tool runs in a Linux mount namespace that hides the credential stores in your home folder, and a local sandbox with `network: "none"` uses a network namespace; both need unprivileged user namespaces. Ubuntu 23.10 and later restrict them (`kernel.apparmor_restrict_unprivileged_userns=1`). Without them the shell tool runs without filesystem isolation, so your home folder's credential stores stay readable and every command asks before it runs, even a low-risk one, and a project's local sandbox with `network: "none"` refuses its shell commands. `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` allows them for the whole machine, which lowers a kernel protection. Docker access for your user (the `docker` group) runs a docker sandbox with `network: "none"` and code scripts in containers instead, but chat's own shell still runs on the host. Bubblewrap (`bwrap`), which runs code scripts, also needs user namespaces. `omega doctor` warns when this host cannot confine them, and [`omega doctor sandbox`](../reference/cli/doctor.md#this-hosts-sandbox) lists every fix |
| Python 3.10 or later with `venv` and `pip` (only for the Python client and the LangGraph Python starter) | Stock Debian and Ubuntu Python has neither: `python3 -m venv` fails with `ensurepip is not available` and `pip` is not found. Install them with `sudo apt install python3-venv python3-pip`. The LangGraph Python starter is tested on Python 3.12 |
| [uv](https://docs.astral.sh/uv/) (optional, for the LangGraph Python starter) | The starter's first step is `uv venv --python 3.12 && uv pip install -r requirements.txt`. Without uv, run `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt` instead |

Get pnpm with `corepack enable`: Node 22 ships corepack, which selects the pinned version. With a system Node, a non-root user gets `EACCES` from it and from `npm install -g`; a home-folder Node avoids that. Node 25+ omits corepack, so install pnpm with npm into a prefix you own:

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
npm config set prefix "$HOME/.npm-global"
npm install -g pnpm@10.12.1
export PATH="$HOME/.npm-global/bin:$PATH"
pnpm -v
```

Packages are Apache-2.0 licensed; `@omega/` names are workspace-only, not npm package names.

### If Node is missing or old

On Node 22.11.0, `pnpm install` warns `Unsupported engine` and `pnpm build` fails (`stripTypeScriptTypes`). Install Node 22.18+ in your home folder without root (Linux x64; others: [nodejs.org](https://nodejs.org/en/download)):

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
curl -O https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz
mkdir -p "$HOME/node"
tar -xJf node-v22.23.5-linux-x64.tar.xz -C "$HOME/node" --strip-components=1
export PATH="$HOME/node/bin:$PATH"
node -v
```

`node -v` prints `v22.23.5`; `pnpm install` then warns of nothing and `pnpm build` takes about 4 minutes. Put the `export` line in your shell profile.

## Steps

<!-- steps -->
### Clone and build

Clone the public repository and build all workspace packages:

```text title="Clone and build (CI builds its own checkout the same way)"
git clone https://github.com/future-agi/omega.git
cd omega
pnpm install --frozen-lockfile
pnpm build
```

The **`Ignored build scripts: esbuild`** notice needs no `pnpm approve-builds`: esbuild works without its install script. For an unexpected `WARN Failed to create bin at … ENOENT`, check the named path.

`pnpm build` builds all workspace packages in dependency order; isolated builds are unsupported. Packages not linked at the root, such as `@omega/agent-server`, resolve through `packages/<name>/dist/index.js`.

### Check your setup

`omega` here is the checkout's built CLI; define this bash/zsh function at the repository root to use it anywhere. Scripts/CI need [a real command](cli-workflows.md#an-omega-command-for-scripts-and-ci):

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
omega_checkout="$PWD"
omega() { node "$omega_checkout/packages/cli/dist/index.js" "$@"; }
omega --version
omega doctor
```

`omega doctor` checks Node, model credentials, MCP servers and project configuration without writing. New setups warn once about no connected model; keyless examples need none. Some Linux hosts also warn about the [shell sandbox](#before-you-start):

```text title="Excerpt of the output, about 19 lines in full (your Node version and paths differ)"
omega doctor — checking your setup

  core
    ✓ Node.js · Node v22.23.5
    ✓ update cache · none yet
    ✓ browser tools · not ready: … Run npx -y playwright@1.65.1 install chromium
  model
    ▲ AI connection · none connected (this project's echo model needs none) · fix: omega login
  …
  ▲ 1 warning: AI connection. Next: omega login
```

`omega doctor --fix` can write `.omega/chat.config.json`, backing up an existing file. `omega first-run status` reports an `omega init` project's [launch checklist](project-structure-reference.md#the-launch-checklist).
<!-- /steps -->

## Check that it works

Run the keyless quickstart agent; recorded model replies need no network:

<!-- verified-by: examples/docs/get-started/hello.test.ts -->
```bash
node --import tsx examples/docs/get-started/hello-no-key.ts
```

<!-- output-of: node --import tsx examples/docs/get-started/hello-no-key.ts -->
```text
tool get_weather ok=true -> {"city":"Lisbon","forecast":"sunny, 24 degrees"}
answer: In Lisbon today it is sunny and 24 degrees.
```

Continue to the [Quickstart](quickstart.md).

## Variations

| Run | You see | If it fails | Source |
| --- | --- | --- | --- |
| The short route to pack a local CLI tarball from source: `pnpm pack:cli --out <folder>` at the repository root, then install the printed `.tgz`. It installs and builds the workspace, bundles the CLI into `packages/cli/dist-bundle` and runs `npm pack` locally (for published GA releases, prefer `npm i -g @future-agi/omega`, `npx @future-agi/omega`, or `brew install future-agi/tap/omega`). Without `--out` the tarball goes to `.omega/cli-pack`. `--no-build` reuses the current build; `--dry-run` prints the lines and runs nothing | After pnpm's own `>` header, seven lines, as below: `pack-cli: step 1/4` to `step 4/4`, the log that keeps pnpm's and npm's output (`<folder>/pack-cli.log`), the tarball, then the install line | The log's last 20 lines, then `pack-cli: step <n> (<step>) failed with exit <code>; its output is in <folder>/pack-cli.log`. `npm pack` run in `packages/cli` stops with `EUNSUPPORTEDPROTOCOL`, because that `package.json` names `workspace:` dependencies: pack with `pnpm pack:cli` | `scripts/pack-cli.mjs`, `packages/cli/scripts/bundle.mjs` |
| The last line, as printed: `npm install -g <folder>/omega-cli-<version>.tgz`. Add `--prefix <dir>` to install into a folder you own | npm reports the package added; `omega --version` prints the tarball's version | `EACCES` from a system Node: add `--prefix "$HOME/.npm-global"` and put `$HOME/.npm-global/bin` on your `PATH`. `omega requires Node.js 22.18 or later`: install a newer Node ([Before you start](#before-you-start)) | `examples/journeys/agents/walk.sh` installs a tarball this way |

<!-- verified-by: scripts/pack-cli.test.mjs -->
```text title="pnpm pack:cli --out /tmp/packs (your paths differ)"

> @future-agi/omega-workspace@1.8.2 pack:cli /home/me/omega
> node scripts/pack-cli.mjs --out /tmp/packs

pack-cli: step 1/4 (.) pnpm install --frozen-lockfile
pack-cli: step 2/4 (.) pnpm -r --sort build
pack-cli: step 3/4 (.) node packages/cli/scripts/bundle.mjs
pack-cli: step 4/4 (packages/cli/dist-bundle) npm pack --silent --pack-destination /tmp/packs
pack-cli: the steps' output is in /tmp/packs/pack-cli.log
CLI tarball: /tmp/packs/omega-cli-1.8.2.tgz
npm install -g /tmp/packs/omega-cli-1.8.2.tgz
```

### One-command install

`install.sh` installs dependencies, builds a standalone CLI under `~/.local/share/omega` and links it into `~/.local/bin`, without `sudo`; `OMEGA_INSTALL_DIR` and `OMEGA_BIN_DIR` move them (absolute paths). After `git clone` and `cd omega`, run it alone ([Clone and build](#clone-and-build) first builds twice). It also installs release tarballs (`--tarball <url> --sha256 <hex>`) and removes copies from `install.sh` or `install-remote.sh`:

<!-- verified-by: scripts/release/install-remote.test.mjs -->
```text title="Verified by scripts/release/install-remote.test.mjs"
./install.sh                      # install from checkout
./install.sh uninstall            # remove CLI and installed copy
./install.sh uninstall --purge    # also remove ~/.omega (or $OMEGA_HOME)
```

| Channel | Install | Update | Uninstall |
| --- | --- | --- | --- |
| npm | `npm i -g @future-agi/omega` ([`--env-file` note](../help/troubleshooting/install-and-build.md#plain-npm-global-install-exits-9-on-a-missing---env-file)) | `npm i -g @future-agi/omega@latest` | `npm uninstall -g @future-agi/omega` |
| Homebrew | `brew install future-agi/tap/omega` | `brew upgrade future-agi/tap/omega` | `brew uninstall future-agi/tap/omega` |
| GitHub one-liner | `scripts/install-remote.sh --github` | `omega update --yes` | `scripts/install-remote.sh --uninstall` or `./install.sh uninstall` |
| Source checkout | `./install.sh` | `git pull && ./install.sh` | `./install.sh uninstall` (`--purge` deletes `~/.omega`) |

<details><summary>Source</summary>

What the script installs and where: `install.sh:1-12`. Its Node and pnpm checks: `install.sh:44-49`.

</details>

<a id="your-own-agent-file-until-the-packages-are-published"></a>
<a id="your-own-agent-file-source-checkout-or-npm"></a>

### Your own agent file (npm or source checkout)

In a standalone project, install the npm packages and run your file with `npx tsx` or Node 22.18+:

<!-- verified-by: scripts/release/stage-npm.test.mjs -->
```bash
mkdir my-agent && cd my-agent
npm init -y
npm pkg set type=module   # optional for tsx; required for native node file.ts
npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory
npx tsx agent.ts          # or: node agent.ts
```

In a built checkout, run examples with `node --import tsx --import ./examples/docs/_shared/preload.ts` or import `<checkout>/packages/core/dist/index.js`.

## State, credentials and network

State writes, paid-cloud triggers and automatic contacts; the [environment variable reference](../reference/env.md) lists every variable.

### What gets written where

<!-- table: stack -->
| Location | Written by | Contents |
| --- | --- | --- |
| `<workspace>/.omega/` | `omega chat`, `omega run --durable`, `omega worker`, `omega workflow`, `omega release`, `omega setup`, `omega doctor --fix`, `omega dev` and others | Chat memory and sessions, run stores, workflow runs, project chat config, releases. `omega dev` keeps the project's Studio key in `studio.key`, creating or replacing it when needed or with `--new-key`; when writing the key, it also creates `.gitignore` if absent. These two files remain after shutdown. To open Studio in a browser, it writes the temporary forwarding page `studio-open.html`; `--no-open` skips the initial opening, and `BROWSER=none` disables opening. The page is removed when `omega dev` closes, on Ctrl+C, SIGTERM or SIGHUP, and on normal process exit; SIGKILL or another unhandled fatal signal leaves it behind. `<workspace>` is the command's directory, except `omega dev` uses the selected project's directory (`--project`); `--workflow` uses the command's directory |
| Your project, and any path you name | `omega init`, the agent's file and shell tools, and commands given an output path such as `--out` | `omega init`'s files ([Project structure](project-structure.md)), the agent's edits, and the outputs you asked for |
| `~/.omega/connect.json`, `~/.omega/connect.lock` | `omega login`, `omega setup`, `omega auth` | Stored model credentials, readable only by you. Treat it as a secret. The lock file is there while a write runs |
| `~/.omega/providers.json`, `~/.omega/providers.lock` | `omega providers add`, `remove` and `default`; a model call through a stored account records when it was last used | v2 provider accounts and keys (0600); also the default custom-providers path when `OMEGA_PROVIDERS_FILE` is unset (use `OMEGA_PROVIDERS_FILE` to avoid overwriting custom endpoints). Treat it as a secret. The lock file exists during writes |
| `~/.omega/account.json` | `omega account login` | The session of your account on a managed Omega server, readable only by you |
| `~/.omega/auth.json` | `omega subscribe` | Future AGI Gateway session token and account metadata, readable only by you. Treat it as a secret |
| `~/.omega/config.json` | `omega mcp`, `omega setup`, `omega theme`, `omega features`, chat's `/mcp` and connector setup, you | User configuration, including user-scope MCP servers, the active TUI theme, the local-server backend/model `omega setup` saves, and the release server `omega update` reads |
| `~/.omega/deploy-targets.json` | `omega deploy target add`, `remove` and `use` | The saved deploy targets: each one's control-plane URL, token file path and region, and which is the default. Readable only by you. `deploy-targets.json.lock` is there while a change runs |
| `~/.omega/mcp-tokens.json`, `~/.omega/mcp-oauth-receipts.json` | `omega mcp login` and `logout`, and a token refresh | MCP servers' OAuth tokens, readable only by you, and a hash-chained grant, refresh and revoke record with an optional token fingerprint |
| `~/.omega/mcp-secrets.json` | full-screen `omega chat`, when you enter an MCP server's secret | MCP servers' secrets by environment variable name, readable only by you |
| `~/.omega/plugins.json` | `omega plugins` | Installed plugins and their integrity records, with `plugins.json.lock` while a change runs |
| `~/.omega/plugin-secrets.json` | `omega plugins add` and `enable`, when you type a plugin's secret setting | Plugins' secret settings in plain text, readable only by you. Treat it as a secret |
| `~/.omega-mcp-state/<plugin>/` (beside the Omega home), `~/.omega/mcp-receipts/<plugin>/` | a plugin's local MCP server, and chat when it starts one | For each folder the plugin was added from: the one folder its server may write in the sandbox, another for a run without limits, and a record of the limits it last ran with. `omega plugins remove` deletes them |
| `~/.omega/mcp-surface.json`, `~/.omega/mcp-surface.key` | `omega chat` when it loads an MCP server's tools, `omega mcp trust` | The tools and prompts last accepted for each server, with their descriptions and schemas, and the key that signs that list |
| `~/.omega/feature-reset-receipts.json` | `omega features` and chat, when settings are reset | Hashes of the last 100 resets made on this machine: user settings come back only for one of them |
| `~/.omega/session-receipt-signing.key` | `omega receipt create` | The private key that signs session receipts, readable only by you |
| `~/.omega/registry-install-history.json` | `omega update`, on a copy installed from a package registry | The last five registry installs (package, version and the npm prefix that owns it), newest last; `omega update rollback` reads it. Readable only by you |
| `~/.omega/update-check.json`, `~/.omega/auto-update.lock/owner.json`, `~/.omega/auto-update.log` | the update check and the background auto-update | When updates were last checked, the lock held while an auto-update runs, and npm's output from the last background update of a global npm install, with the reason when it was refused or failed. A corrupt check file moves to `update-check.json.corrupt-<time>` |
| `~/.omega/telemetry.json` | `omega telemetry on` / `off`, and CLI/TUI telemetry when enabled | Telemetry choice, notice state and an anonymous install ID, readable only by you |
| `~/.omega/models-dev.json`, `~/.omega/model-list.json` | full-screen `omega chat`, `omega models` | Cached copies of the models.dev catalog and refreshed per-provider model lists (0600, model IDs and timestamps only) |
| `~/.omega/models.json` | `omega models` overlay edits (and user-edited `models.yaml` / `models.yml`) | Global model-registry overlay merged underneath `<workspace>/.omega/models.json`, which cannot change its providers (0600) |
| `~/.omega/chat-input-history.jsonl` | full-screen `omega chat` | Lines you submit, trimmed, and drafts as typed; some lines are not saved. Secrets are included, without masking. When a chat trims the file, it keeps at most 1,000 entries and 4 MiB. Delete it with every chat closed to clear it. See [Input history](../chat/sessions-and-context.md#input-history) |
| `~/.omega/composer-drafts/<digest>.json` | full-screen `omega chat`, as you type | The message you have not sent yet, one file per chat session, so a crash does not lose it. Pastes and secrets are included, without masking; a draft over 1 MiB is not saved. Readable only by you. Sending or clearing the message deletes the file |
| `~/.omega/tui-preferences.json`, `~/.omega/tui-keymap.json`, `~/.omega/chat-first-touch-hints.json`, `~/.omega/notify-settings.json` | full-screen `omega chat` | Display settings and the saved chat auto-compaction preference, key bindings, which first-use hints were shown, and notification settings. A notification-settings file that does not parse is moved to `notify-settings.json.corrupt-<time>` |
| `~/.omega/live-sessions/<pid>.json` | `omega chat`, while it runs | One small file per running chat on this machine: its folder, session id, state, cost so far and pending approvals, which `omega sessions --live` and `/sessions live` list. It holds no prompt or reply text, except for a chat started with `--session-messaging`: that one keeps a short, secret-masked copy of its latest prompt and reply, which only `omega sessions inspect` shows. The chat deletes its file when it exits, and a listing deletes the file of a chat that is no longer running |
| `~/.omega/directory-trust/decisions.json`, `~/.omega/directory-trust.key` | `omega chat`, when you save a decision (remember on the trust card, or `--trust-directory`); `omega permissions trust-directory` | The workspaces you trusted or ran reduced, and the key that signs that list. They stay out of the workspace, so a cloned repository cannot approve itself. `decisions.json.lock` is there while a write runs; a list that does not verify is moved to `decisions.json.corrupt-<time>` |
| `~/.omega/directory-trust/project-providers.json` | the same, in a folder with a `.omega/models.json`; `omega providers add --project` | The model providers you confirmed for each folder, as a digest of where each connects and what it sends. A provider that changes later stays out of use until you confirm it. `project-providers.json.lock` is there while a write runs |
| `~/.omega/approval-rules.key`, `~/.omega/local-diagnostics.key`, `~/.omega/session-handoff.key`, `~/.omega/world-import.key`, `~/.omega/skill-signing.key`, `~/.omega/skills-journal.key` | `omega chat`, the first time it signs that kind of record | Machine-local keys, readable only by you, that sign records in `<workspace>/.omega/`: approval rules saved with the `always` choice, opt-in diagnostics, `/offload` handoffs, the `/import` journal, signed skills and the skills journal. A cloned repository cannot ship them |
| `~/.omega/store.key` | the run, session and approval file stores (`omega run --durable`, `omega worker`, `omega workflow`, `omega subagent`, `omega permissions` and others), on their first save when `OMEGA_STORE_KEY` is not set | The key that encrypts those stores in `<workspace>/.omega/`, readable only by you. Back it up: without it, or the same `OMEGA_STORE_KEY`, they cannot be read. It stays in the base home under `OMEGA_PROFILE` ([Encryption at rest](../orchestration/durable-runs.md#encryption-at-rest)) |
| `~/.omega/pairing/pairings.json`, `~/.omega/pairing.key` | `omega login --pair` | Requests to pair a headless machine, and the key their codes are hashed with. A store that does not parse is moved to `pairings.json.corrupt-<time>` |
| `~/.omega/brain/` | `omega chat`, unless `--solo`, `--brain-dir` or `OMEGA_BRAIN_DIR` points it elsewhere | The brain chat sessions share: `insights-brain.json`, `verified-tree.json` and `decompositions-tree.json`, each with a `.lock` directory beside it while in use |
| `~/.omega/trajectories/trajectories.jsonl`, `~/.omega/trajectories/users/<user>-<hash>.jsonl` | `omega chat` (`packages/cli/src/chat/trajectdb-bridge.ts`) | Durable local JSONL trajectory fallback recorded per chat turn (or per `--user` under `trajectories/users/*.jsonl` for multi-user isolation) when no remote TrajectDB server is configured |
| `~/.omega/journal-corroboration/<digest>.witness` | `omega capability-packs`, when it changes an installed pack | A record, outside the workspace, of how long each pack journal is, so restoring older files beside the journal is detected |
| `~/.omega/state-version.json`, `~/.omega/backups/` | automatic user-data upgrade on first CLI run after upgrading from an older release | Schema-version receipt and pre-migration backups (`0700`/`0600`) created before upgrading legacy memory stores, configs or credential envelopes |
| `~/.omega/profiles.json`, `~/.omega/profiles.key`, `~/.omega/profiles/<name>/` | chat's `/profiles` | Named profiles, and the key that signs their exports. These stay in the base home under `OMEGA_PROFILE`. `profiles/<name>/` holds that profile's own copy of the `~/.omega` files above. A registry that does not parse is moved to `profiles.json.corrupt-<time>` |
| `~/.omega/gateway.json`, `~/.omega/gateway-pairing.json`, `~/.omega/gateway-identity.json`, `~/.omega/gateway-salt` | `omega gateway connect`, `approve` and `disconnect` | For the managed gateway server, not stored under a profile: bot tokens and webhook secrets in plain text, readable only by you (treat it as a secret), pairing requests, linked identities, and the salt pairing codes are hashed with |
| `~/.omega/gateway-dedupe.json` | `omega gateway` | The ids of the last 4096 messages whose turn the local Telegram bot started, each with its bot's id, so one Telegram sends again after a restart or to a second copy of the bot is not run twice; readable only by you |
| `~/.omega/gateway/<workspace>/<platform>-user-<id>-<digest>/` | `omega gateway`, when it admits more than one user | One directory per sender, created readable only by you, with every directory from `gateway/` down. The chat run for that sender keeps its session store (`chat-sessions.v2/`), memory store (`chat-memory.json` and the files beside it) and brain (`brain/`) there, so one user's chats do not reach another's. `<workspace>` is a digest of the working directory. With one allowed user the stores stay in `<workspace>/.omega/`. The bot refuses to start when `~/.omega/gateway` is inside the working directory |
| `~/.omega/container-sandboxes/` | `@omega/core`'s container sandbox (`defineHarness` with `sandbox: "container"`) when no `baseDir` is set | One `omega-csbx-*` directory per sandbox workspace, and ownership records in `.omega-container-workspace-ownership/`. `OMEGA_HOME` does not move it |
| Your git credential stores, such as `~/.config/git/credentials`, `~/.git-credentials`, `~/.ssh` and `~/.cargo/credentials` | Delegated work's review and merge git, on macOS | Read-only: the sandbox profile denies those paths to that git and the programs it starts. Nothing is written there. On Linux that git is refused instead |
| `$XDG_CONFIG_HOME/omega/hub.json` (by default `~/.config/omega/hub.json`) | `omega hub login` | The Hub registry you logged in to and your token, readable only by you. Treat it as a secret |
| `$XDG_CACHE_HOME/omega/hub/` (by default `~/.cache/omega/hub/`) | `omega hub add` and `omega hub run` with a `hub:` entry, and the `omega hub` commands that refresh the blocklist | Verified copies of Hub entries, one directory per digest; `refs.json`, which records the digest each registry reference resolved to, so `omega hub run` can find a verified copy without asking the registry; and `blocklist.json` |
| `~/Library/LaunchAgents/com.omega.omega-personal.plist` (macOS), `~/.config/systemd/user/omega-personal.service` (Linux), `%APPDATA%\Omega\omega-personal.task.ps1` (Windows) | Hosted personal service | A service definition may remain after hosted personal-service use. The public CLI removes it with `omega personal service uninstall [--activate]`; generated log files are not removed |
| `~/.local/share/omega/`, or `OMEGA_INSTALL_DIR` | `install.sh`; in that install, `omega update --yes` and `omega update rollback` | The installed copy. `omega update --yes` keeps the copy it replaced inside it, for `omega update rollback` |
| `omega-update-rollback.json` in a source checkout's git directory | `omega update` in that checkout | The commit it updated from, for `omega update rollback`. `omega update` also pulls and rebuilds the checkout |
| The system temporary directory | `omega chat`, `omega update`, the sandbox and other commands | Scratch files: a sandbox's private temp directory, coder lanes' git worktrees in `omega-chat-worktrees/`, images pasted on macOS, update downloads, and the forge's and the verifier's working directories |

One `omega chat --backend echo` turn writes only `.omega/chat-memory.json*`, `.omega/chat-sessions.v2/` and `.omega/.gitignore`, excluding that state from git. Set `OMEGA_HOME` to move `~/.omega`; `OMEGA_PROFILE` keeps named profile files in its subdirectories.

<details><summary>Source</summary>

Credentials are written with mode `0600` in a `0700` directory (`packages/cli/src/connect/store.ts:132-135`). `OMEGA_HOME` replaces `~/.omega` (`packages/cli/src/connect/store.ts:198-203`). The directory-trust files live under that home (`packages/cli/src/chat/directory-trust.ts:114-125`). The `omega doctor --fix` command backs up the project chat config before writing if it exists; otherwise it creates a project override without a `.bak` copy (`packages/cli/src/doctor/fixes.ts:37-51`).

</details>

### CLI embedding and billing

Chat, shared-store recall and code-worker forge embeddings have different consent rules.

> [!CAUTION]
> **`omega chat` uses Vertex AI when no backend is named.** With no `--backend` and no backend in `.omega/chat.config.json`, a readable service account in `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` or `GOOGLE_APPLICATION_CREDENTIALS` makes chat run on Vertex AI (`gemini-3.5-flash`, location `global`). Pass `--backend echo` to stay offline. `omega run` does not take this route.

> [!CAUTION]
> **Shared-store recall needs `OMEGA_SEMANTIC_RECALL=1`.** It selects [the first configured embedding provider](../memory/embeddings.md#semantic-recall-in-the-cli) (Vertex AI first), unless `OMEGA_EMBEDDER` names one. Remote embeddings send memory text and bill that account; keys alone do not enable this shared-store path. So does the tool forge of `omega code-worker`, on by default, and of `omega chat --forge-tools` with the descriptions of its tools.

> [!CAUTION]
> **The code-worker forge is an exception.** With a configured service-account file and project, its SkillLibrary can use billed Vertex embeddings without `OMEGA_SEMANTIC_RECALL=1` or a notice. `OMEGA_OFFLINE=1` disables this embedder.

`@omega/memory` has no default embedder unless one is installed.

<details><summary>Source</summary>

The chat fallback to Vertex AI and its notice: `packages/cli/src/chat/backend-resolution.ts:449-493`, `packages/cli/src/chat/backend-resolution.ts:170-177`; its model, project and location: `packages/cli/src/chat/vertex-backend.ts:37`, `packages/cli/src/chat/vertex-backend.ts:107`, `packages/cli/src/chat/vertex-backend.ts:116`. The CLI installs its embedder at start (`packages/cli/src/cli-main.ts:937`), behind `OMEGA_SEMANTIC_RECALL=1` (`packages/cli/src/model-resolver.ts:170-187`); the order of the providers: `packages/cli/src/memory-embedder-selection.ts:60-66`; the Vertex AI embedder's model and region, and its notice: `packages/cli/src/model-resolver.ts:117-120`, `packages/cli/src/model-resolver.ts:199-209`; the other providers' notices: `packages/cli/src/memory-embedder-selection.ts:185-360`. The library has no default embedder unless one is installed (`packages/memory/src/memory-embedding-default.ts:106-114`).

</details>

### What Omega contacts on its own

Beyond configured destinations, Omega contacts these automatically, and sends anonymous usage data by default ([how to turn it off](../chat/telemetry.md)).

| Check | When | Contacts | Turn it off |
| --- | --- | --- | --- |
| Update check | At `omega chat` launch (not with `--json`), at most once a day, in a detached background process. For a Homebrew or npm install, only in a terminal and never in CI | In a source checkout, a `git fetch` of the checkout's own remote. For a Homebrew install, the tap's formula from `raw.githubusercontent.com`; for an npm install, the latest version and its published size from `registry.npmjs.org`, and a global npm install then updates itself with npm ([Upgrading](../help/upgrading.md#update-a-homebrew-or-npm-install)). For an `install.sh` copy, only a release server you configure; there is no default one | `OMEGA_NO_UPDATE_CHECK=1`; `OMEGA_NO_AUTO_UPDATE=1` keeps the check and stops the npm update |
| Model list | At full-screen `omega chat` launch, at most every 6 hours; `/model refresh` and `omega models refresh` on demand | `https://models.dev/api.json`, and each connected provider's own model list (OpenAI, OpenRouter, Gemini, Anthropic with an API key, a local Ollama); a key goes only to its own provider | `OMEGA_OFFLINE=1` or `OMEGA_MODELS_DEV_REFRESH=0` |
| [Future AGI tracing](../integrations/observability/futureagi.md) | With `OMEGA_TRACE_EXPORT_MODE` unset, both `FI_API_KEY` and `FI_SECRET_KEY` enable export for automatically traced runtimes. Omega Agents additionally requires `OMEGA_AGENTS_TRACE=fi` in SDK `options.env` or the CLI's shell environment | `https://api.futureagi.com/tracer/v1/traces`, or `FI_BASE_URL`. The trace carries no prompts or tool input and output unless `OMEGA_FI_CAPTURE_CONTENT=true`, which sends them redacted | `OMEGA_FI_TRACING=off`; leave `OMEGA_FI_CAPTURE_CONTENT` unset to send no content |

Neither of the first two runs for `omega run`, `omega eval`, `omega workflow` or other non-interactive commands.

<details><summary>Source</summary>

Future AGI tracing is configured only by both keys (`packages/core/src/futureagi-tracing.ts:68-83`) and attached by the runtime (`packages/core/src/runtime.ts:2385`). The update check and its opt-out: `packages/cli/src/update/update-command.ts:777-825`, and the Homebrew and npm check and update: `packages/cli/src/update/package-manager-update.ts`; no default release server: `packages/cli/src/update/release-source.ts:29`. The catalog URL, cache age and opt-outs: `packages/cli/src/connect/models-dev.ts:25-31`, `packages/cli/src/connect/models-dev.ts:183`; the 6-hour model-list refresh: `packages/cli/src/connect/model-list-refresh.ts:62`. Telemetry posture and opt-in: `packages/cli/src/chat/privacy-surface.ts:132-141`.

</details>

### Opt-outs in one place

| You want | Do this |
| --- | --- |
| Chat without a call to a model service | `--backend echo` |
| No shared-store embeddings from the CLI | Leave `OMEGA_SEMANTIC_RECALL` unset (the default), or set `OMEGA_OFFLINE=1` |
| No remote code-worker forge embeddings | `OMEGA_OFFLINE=1` |
| No update check | `OMEGA_NO_UPDATE_CHECK=1` |
| No models.dev fetch | `OMEGA_OFFLINE=1` (or `OMEGA_MODELS_DEV_REFRESH=0`) |
| No traces to Future AGI with its keys set | `OMEGA_FI_TRACING=off` (content is already kept out unless `OMEGA_FI_CAPTURE_CONTENT=true`) |
| State somewhere other than `~/.omega` | `OMEGA_HOME=/absolute/path` |

## If something goes wrong

- A build or install error: [Install and build](../help/troubleshooting/install-and-build.md).
- `omega doctor` reports a failed check: [Diagnostics](../help/troubleshooting/diagnostics.md).
- A run fails with `Model provider … failed: 401`: [Models and keys](../help/troubleshooting/models-and-keys.md).

## Related

- [Quickstart](quickstart.md): first agent, no key, then on a real model.
- [The omega CLI](cli.md): what each command is for.
- [Project structure](project-structure.md): an agent as files, from `omega init`.
- [Supported environments](../reference/supported-environments.md): Node versions and operating systems.
