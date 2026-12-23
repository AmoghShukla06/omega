---
"@omega/cli": patch
---

Fixed: plain `omega chat` now answers with a provider you signed in to or whose key you saved, without a flag, on every surface: the full screen, `--no-tui`, piped input, a prompt argument and `--json`. Before, when no backend was saved in the chat config, only the full screen did; the others ran the offline echo, or refused the prompt with "No backend was selected". One line says which provider and model answer (on stderr for a script). With several saved providers, it is the one you used last, else the first in the order `omega setup` lists them, and the line says how to change it. `--backend`, `--model` and a backend in the chat config still win, `--backend echo` always stays offline (`--model echo` does too, unless the chat config names a provider, as in 1.9.0), and a key that is only in the environment is still not used without a flag.
