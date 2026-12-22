---
"@omega/cli": minor
---

Fixed: a provider you defined yourself keeps its `baseUrl`, `auth` and `headers` in every project. A project's `.omega/models.json` may set its `label` and `defaultModel`, and model metadata, hiding and compaction as before; an entry that changes its connection is not used, and Omega says so.

Fixed: a project's own provider needs a key variable of its own: not a built-in provider's (such as `OPENAI_API_KEY`), not one that your own providers read, and not a stored key. Otherwise it is listed as not in use, with what to change. `omega providers add --project` follows the same rule, and `omega providers remove --project` leaves stored keys alone.

Added: trusting a folder now shows what its `.omega/models.json` brings: each provider, the address it connects to and the variables it sends. `omega permissions trust-directory status` lists it too. A provider that is new, or connects or signs in differently, since you trusted the folder stays out of use until you confirm it with `/trust` or `omega permissions trust-directory trusted`. So does one that the question showed as not used and that can be used later. `--trust-directory trusted` asks nothing, so it covers only a provider that sends no variable, and lists the rest. `omega providers list` names the variables a provider's headers read.

Added: the question shows the address requests go to, with a host outside ASCII in its `xn--` form, and a `baseUrl` with a space, an invisible character or a backslash is refused. In the full-screen chat, a chat that could not start because its provider waits for your answer starts once you give it at `/trust`; `/model <provider>` says that a provider waits and what to do, and the picker lists it as waiting. `/trust reset` forgets the answers about the folder's providers too. A project's entry with the name of a vendor Omega routes itself, such as `cohere`, leaves that vendor in use until you confirm the entry.

Upgrade: in a folder you trusted before this version, run `omega permissions trust-directory trusted` once to confirm the providers its `.omega/models.json` defines; until then they are not used. A script or CI job that starts with `--trust-directory trusted` and uses a project provider that sends a variable defines it in its own file instead, with `omega providers add` and no `--project`. A project provider that reads a built-in provider's key variable, or was added with `--project --key-stdin`, needs a variable of its own, or belongs in your own file (`omega providers add` without `--project`).
