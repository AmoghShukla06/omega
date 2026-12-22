---
"@omega/cli": patch
---

Fixed: `omega chat --model <provider>/<model>` and `--model <provider>:<model>` now work for a provider you added with `omega providers add`, as `/model <provider>/<model>` does. Before, the launch was refused with "names no backend, and none is configured", or the whole text was sent as the model id to the saved backend, or answered by the offline echo. The provider named in `--model` is used over a saved backend, also one that no longer exists; a `--backend` that names another provider still wins. The prefix is also taken off with `--backend <provider> --model <provider>/<model>`, and from a saved model, when that provider lists `<model>`. Otherwise the id is sent as written, so a model whose own id starts with the provider's name, such as `moonshotai/Kimi-K2` on a provider named `moonshotai`, stays whole; `--model moonshotai/moonshotai/Kimi-K2` names it with no backend. A provider that lists the whole text as one of its own models keeps it, as do a saved `openrouter` and `gateway`.

Changed: a `--model` with no backend now names the providers you added that list the model, and the exact `--backend` command to use.
