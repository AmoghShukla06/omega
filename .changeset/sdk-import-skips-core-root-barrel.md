---
"@omega/core": minor
"@omega/sdk": minor
"@omega/studio-protocol": minor
"@omega/agent-server": patch
---

Changed: `import "@omega/sdk"` (and `@omega/sdk/react`, `@omega/sdk/langgraph`) no longer loads the `@omega/core` root barrel. The SDK takes `createOmega`, `agent`, `tool` and `runAgent` from `@omega/core/framework`, and the SDK, `@omega/studio-protocol` and the copied deploy client take their other core values from a new evolving entry point, `@omega/core/leaf-utilities` (secret masking and redaction, `traceEvent`, `envProxyFetch`, `canonicalJson`, `createId`, the run-control model, the workflow-run claim key, breakpoint pauses and approval requests). A cold `import "@omega/sdk"` loads about 840 fewer modules, which shortens the start of short-lived processes (scripts, CLI tools, serverless cold starts, test workers). Every exported name, type and value is the same as before: the four authoring functions are the same objects the core root exports, and the run-control names `@omega/studio-protocol` re-exports are the same values from the same module. The alert webhook sender resolves a webhook host's DNS only while `globalThis.fetch` is the `fetch` it recorded as native; that `fetch` is still recorded when `@omega/sdk` loads, so a test or an app that replaces `fetch` after importing the SDK gets the same check as before.

Changed: `@omega/core/framework` is now a stable entry point (it was experimental), held to the same semver promise as `@omega/sdk`, so the authoring functions the SDK forwards and everything they reference stay stable. `@omega/core/leaf-utilities` is evolving.

Upgrade: nothing to change. The run-control names `@omega/studio-protocol` re-exports now come through `@omega/core/leaf-utilities` instead of the `@omega/core` root; the values and their types are unchanged.

<!-- api-compatible: @omega/sdk#agent - the same function from the same module, now forwarded from @omega/core/framework, which the @omega/core root re-exports -->
<!-- api-compatible: @omega/sdk#createOmega - the same function from the same module, now forwarded from @omega/core/framework, which the @omega/core root re-exports -->
<!-- api-compatible: @omega/sdk#runAgent - the same function from the same module, now forwarded from @omega/core/framework, which the @omega/core root re-exports -->
<!-- api-compatible: @omega/sdk#tool - the same function from the same module, now forwarded from @omega/core/framework, which the @omega/core root re-exports -->
