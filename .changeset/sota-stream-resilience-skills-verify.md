---
"@omega/core": minor
"@omega/cli": minor
---

Added: bounded self-verification continuation (`OmegaRuntimeOptions.selfVerify`, `OmegaRuntimeRunOptions.selfVerify`, `TraceEventKind` `"model.self_verify.continued"`, and `omega chat --self-verify`), `--prompt-file` for `omega chat`, opt-in `--retry-incomplete-turns` (`OMEGA_RETRY_INCOMPLETE_TURNS=1`) for retrying empty-output/abnormally-terminated turns and post-output stream cuts (`resendStreamCutAfterOutput: true`), abnormal chat-completions `finish_reason` (`error`/`abort`/`cancelled`/`interrupted`) interruption detection, CLTH fusion CLI/ATIF wiring with explicit `baseUrl` and key isolation, and Harbor adapter skills/MCP/prompt-file parity.

<!-- api-compatible: @omega/core#TraceEventKind - additive union member "model.self_verify.continued" emitted only when selfVerify is enabled -->
<!-- api-compatible: @omega/core/framework#TraceEventKind - additive union member "model.self_verify.continued" emitted only when selfVerify is enabled -->
<!-- api-compatible: @omega/core/evolution#TraceEventKind - additive union member "model.self_verify.continued" emitted only when selfVerify is enabled -->
<!-- api-compatible: @omega/core/harness-os-managed-agents#TraceEventKind - additive union member "model.self_verify.continued" emitted only when selfVerify is enabled -->
<!-- api-compatible: @omega/core/leaf-utilities#TraceEventKind - additive union member "model.self_verify.continued" emitted only when selfVerify is enabled -->
