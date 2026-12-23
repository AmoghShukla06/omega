# The omega CLI
<!-- page: type=concept status=ready -->

`omega` is Omega's command line: it connects a model, scaffolds and runs agents kept as files, gates them in CI, and opens a chat with an agent in your terminal or browser.

```mermaid title="The omega command families a new user meets first"
flowchart LR
  setup[setup, login, auth] --> build[init, validate, run, eval]
  build --> check[first-run status, contract, release]
  setup --> talk[chat, web]
  health[doctor, update, completions] -.-> setup
```

## Why it exists

Code that imports Omega needs no CLI. The CLI is for everything around that code:

- storing a model credential once;
- checking a spec before it runs;
- running an agent from a CI job, with an exit code that fails the build;
- talking to an agent without writing a program.

It runs agents on the same runtime as the libraries.

## How it works

### Run it from your checkout

The CLI package is `@future-agi/omega`. In this checkout-based section, `omega` is the built CLI: `node packages/cli/dist/index.js`. [Installation](installation.md#check-your-setup) defines `omega` as a shell function, or installs a standalone copy. Check the build:

<!-- output-of: node packages/cli/dist/index.js --version -->
```text
1.8.2
```

The CLI dispatches <!-- n: cli-families -->83<!-- /n --> command families. `omega help --all` lists the public ones, `omega <command> --help` prints every option of one command, and the [CLI reference](../reference/cli.md) documents each family.

For running `omega` in scripts and CI or talking to an agent with `chat` and `web`, see [CLI usage in scripts, CI, chat and web](cli-workflows.md).

### Connect a model: `setup`, `login`, `auth`

| Command | What it does |
| --- | --- |
| `omega setup` | A guided first run: finds a credential you already have (a stored one, or a vendor's API-key variable), and otherwise asks for an API key and stores it |
| `omega login <vendor> --api-key` | Stores an API key for one vendor. Pass the key with `--key <value>`, or run it in a terminal to be prompted (without a TTY and without `--key` it exits with "No API key provided"). The vendors include `anthropic`, `openai`, `google`, `groq`, `openrouter`, `xai`, `deepseek` and `mistral` |
| `omega login claude` | Opens the Anthropic Console's API-keys page in your browser, then stores the key you create there (metered). Without a terminal it stores nothing and names the page |
| `omega login --reuse` | Checks that Claude Code (`claude`) is installed and signed in (`claude auth status --json`, launching `claude auth login --claudeai` when interactive) for `omega chat --backend claude-code` and `omega code-worker chat --provider claude-code`. Reads no Claude credential and stores nothing |
| `omega auth status` | Shows which backends have a credential. It does not print secrets |

Stored credentials go to `~/.omega/connect.json`, readable only by you. The CLI's chat and web commands read them. Code that calls `runAgent` does not: it reads the vendor's environment variable, as [First real model](first-real-model.md) shows.

> [!NOTE]
> Omega does not sign in to a Claude plan or present itself as Claude Code, because Anthropic does not permit third-party applications to use Claude plan credentials. A Claude subscription works through Claude Code itself: see [Your Claude subscription through Claude Code](../chat/setup-and-login.md#your-claude-subscription-through-claude-code).

<details><summary>Source</summary>

Credentials are written with mode `0600` in a `0700` directory (`packages/cli/src/connect/store.ts:390-402`). The ChatGPT subscription paths go through one acknowledgment gate, which refuses when there is no terminal to ask on (`packages/cli/src/auth-command.ts:1133-1162`, `packages/cli/src/auth-command.ts:1303-1311`). The Claude routes need no acknowledgment: `omega login claude` reads a key (`packages/cli/src/auth-claude-routes.ts:69-95`), and `omega login --reuse` stores nothing (`packages/cli/src/auth-claude-routes.ts:102-133`).

</details>

### Build and check an agent: `init`, `validate`, `run`, `eval`

These read an agent kept as files. [Project structure](project-structure.md) walks through them on a scaffold. Run them from a folder outside the checkout, such as `cd ~`:

<!-- verified-by: examples/docs/get-started/project.test.ts -->
```bash
omega init greeter --sandbox local
cd greeter
omega validate --spec omega.agent.json
omega run --spec omega.agent.json --input hello
omega eval --spec omega.agent.json --suite omega.eval.json
omega first-run status
```

`omega first-run status` exits 1 when a check is blocked, such as the sandbox on a host that refuses unprivileged user namespaces. Its first line then reads `First-run status: blocked (3 of 5 ready; to review: release packet; blocked: sandbox posture)`, and the `blocked Sandbox Posture` entry names the missing piece and the fix. The three commands before it exit 0 in the same run.

If a `greeter` folder from [Project structure](project-structure.md) is still there, `omega init` exits 1 with `would overwrite existing files`; remove the folder or pass `--force`.

- `omega init` scaffolds a project; `--sandbox local|docker|none|auto` chooses the sandbox its spec asks for.
- `omega validate` checks the spec against the schema, `omega run` runs it once, and `omega eval` scores it against a suite. Each exits 1 on a failure, so a CI job can gate on it.
- `omega run` runs on the built-in `echo` model, which answers with its input and needs no key. A spec that names another model is refused (`omega run: no provider for model openai:gpt-4o-mini; pass --backend openai --model gpt-4o-mini, or set the spec's model to echo for a local check.`) unless you pass `--backend <vendor>`, which resolves the vendor the way `omega chat --backend` does.
- `omega run` refuses a flag it does not read with exit code 2, and reads `--policy=release` as `--policy release`. When a flag it reads is within two edits of the one you typed (three if you typed more than eight characters, dashes included), the message names the nearest: `--polcy` gets "did you mean --policy?".
- A flag that takes a value needs one. Given last, followed by a token that starts with `--` (another flag, or `--`), or written `--policy=` with nothing after the `=`, it exits 2 with `omega run: --policy needs a value.` and nothing runs. An empty value, `--flag ""` or `--flag=`, is refused the same way. Write a value that starts with `--` as `--input=--value`. `omega release` and `omega memory list` check their flags the same way.
- `omega run` resolves a relative sandbox `root` against the spec file's folder.
- `omega run` masks secrets in tool results before the model reads them, by shape and by field name. Text spans matching `scanSecretsAndPii` secret detectors become `[REDACTED:<detector>]`, including supported `sk-`, GitHub, AWS-access-key, JWT, PEM and URL-password formats, and an AWS secret access key next to its access key id or after a key name (`secret.aws-secret-access-key`). JSON-escaped or URL-encoded secrets and a CSV row that gives a secret by position, with no name, are not detected. A scalar value under a secret-named field such as `apiKey`, `password` or `token` becomes `[redacted]`; objects and arrays are traversed instead. A secret of any other shape reaches the model unmasked unless it is a scalar value under a secret-named field.
- When output masking fails inside an `omega` command, affected output is withheld or replaced with `[redacted]`; the command tries once to print a fixed notice on standard error and exits with an error. If `connect.json` cannot be read, long strings of letters and digits are shown as `[redacted]`, with one separate notice, and that alone does not change the exit status. A notice whose write fails is not retried. Code that calls the CLI's masking helpers outside a command gets the same fail-closed result, plus one Node warning per kind (`OmegaOutputMaskWarning`, code `OMEGA_OUTPUT_MASK_FAILED` or `OMEGA_CONNECT_STORE_UNREADABLE`); its exit status does not change, and installing your own listener replaces the warning. After an in-process `runMain` returns, its notice listeners are removed; the `omega` bin keeps output masked and keeps its notice listeners for the rest of the process.
- `omega first-run status` reports the project's launch checklist.

<details><summary>Source</summary>

`omega run` registers only the echo provider, and resolves a real one only with `--backend` (`packages/cli/src/cli-main.ts:1505-1524`). Its flags are checked against `RUN_FLAG_TABLE` (`packages/cli/src/strict-flag-tables.ts:10-38`, `packages/cli/src/run-spec-file.ts:9-19`); the sandbox root is prepared at `packages/cli/src/run-spec-file.ts:102-119`, and tool results are screened at `packages/cli/src/cli-main.ts:1559`.

</details>

### Keep it healthy: `doctor`, `update`, `completions`

| Command | What it does |
| --- | --- |
| `omega doctor` | Checks Node, credentials, MCP servers and project config, and exits 0 unless a check fails. It only reads. With `--fix`, it can set the chat backend, keeping a `.bak` copy of an existing project config, and `--json` prints the report |
| `omega update --check` | Reports whether a newer version exists. In a source checkout it compares against the checkout's own git remote |
| `omega completions <bash\|zsh\|fish>` | Prints a completion script; `omega completions install` explains how to load it |

`OMEGA_NO_UPDATE_CHECK=1` stops the background update check that `omega chat` starts.

## Where you meet it

- [Project structure](project-structure.md): the files `init`, `validate`, `run` and `eval` work on.
- [CLI reference](../reference/cli.md): every family, command and flag.
- [Installation](installation.md): what the CLI writes and contacts.
- [Local web console](../deploy/web-gui.md): `omega web` in depth.

## Terms

[Backend, credential, spec and eval suite](../reference/glossary.md) are defined in the glossary.

## Next steps

<!-- cards cols=3 icons=layers,terminal,eye -->
- [Project structure](project-structure.md): An agent as files, from `omega init` to a CI gate.
- [CLI reference](../reference/cli.md): Every command family.
- [See your run](see-your-run.md): Traces, results and the web console.
<!-- /cards -->
