---
"@omega/cli": patch
---

Fixed: after `omega providers add`, an `omega chat` with no backend chosen no longer says that no model is connected and to run `omega login`. The refusal of a one-shot or `--json` launch, the offline echo's notice and `--model auto` now name the provider you added and the command that uses it, such as `omega chat --backend my-proxy`. Omega still does not choose the provider for you, and a key stored with `omega login` is still named first.
