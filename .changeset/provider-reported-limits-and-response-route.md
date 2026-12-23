---
"@omega/core": minor
---

Added: a model's context window and capability limits can come from the active provider account or server (`ModelContextWindowSource` and `ModelCapabilitySource` gain `"provider"`), a `RuntimeModelResponseHandler` is told which provider (`providerId`) and route answered each model response, an MCP token callback can be asked again for more scopes (`McpHttpAuthTokenContext.reason` gains `"insufficient_scope"`, with `scopes`), and `ModelProviderHttpError` takes optional rate-limit metadata as its last constructor argument. The OpenAI-compatible Chat Completions and Responses providers take options for strict endpoints: `supportsToolChoice: false` leaves `tool_choice` out, `outputTokenParameter` names the output-token field and `reasoningField` names the reasoning field (`"none"` leaves it out). Chat Completions also takes `supportsToolChoiceNone` and `supportsTemperature`; `supportsTemperature: false` leaves `temperature` out.

Upgrade: nothing to change for most code. Code that switches over every `ModelContextWindowSource`, `ModelCapabilitySource` or `McpHttpAuthTokenContext.reason` value should also handle `"provider"` and `"insufficient_scope"`.

<!-- api-compatible: @omega/core#ModelCapabilitySource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core/framework#ModelCapabilitySource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core/evolution#ModelCapabilitySource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core/harness-os-managed-agents#ModelCapabilitySource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core/testing#ModelCapabilitySource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core#ModelContextWindowSource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core/framework#ModelContextWindowSource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core/evolution#ModelContextWindowSource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core/harness-os-managed-agents#ModelContextWindowSource - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core#RuntimeModelResponseHandler.providerId - the runtime fills the field in the context it passes to a handler; an existing handler that ignores it still works -->
<!-- api-compatible: @omega/core/framework#RuntimeModelResponseHandler.providerId - the runtime fills the field in the context it passes to a handler; an existing handler that ignores it still works -->
<!-- api-compatible: @omega/core#McpHttpAuthTokenContext.reason - the reason passed to a token callback gains one value; a callback that treats an unknown reason as a fresh request still works -->
<!-- api-compatible: @omega/core#ModelProviderHttpError.admissionRefusal - the constructor gains one optional last parameter; every existing call still compiles and behaves the same -->
