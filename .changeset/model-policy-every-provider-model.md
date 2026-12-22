---
"@omega/cli": patch
---

Fixed: a provider-wide rule in the admin's model policy now covers every model of that provider. `together/*` in `models.denylist` or `models.allowlist` did not match a model id that contains a slash (`meta-llama/Llama-3.3-70B-Instruct-Turbo`), and a rule written with a colon (`together:*`, `openai:gpt-4o-mini`, as in the managed settings guide) matched nothing. Chat startup also lost the provider when it came from the saved config, from `--model <provider>/<model>` or from `--model auto`. With `--model <provider>/<model>`, a rule for the model id alone was missed too. All of these are matched now, so a denylist blocks what it names and an allowlist no longer refuses it.

The policy is also checked where it was skipped. `--model auto` in line mode keeps the current model when its pick is not allowed, and the second model of a one-shot run (`OMEGA_FUSION_MODEL`) is not called when it is not allowed. `/getstarted use <provider>` and the local-server choice in `omega setup` check the model before saving anything, and print the policy's reason instead of saying the provider is ready.
