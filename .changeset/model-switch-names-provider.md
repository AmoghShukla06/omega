---
"@omega/cli": patch
---
Fixed: the full-screen chat now says which provider answers. After `/model fx/gpt-4o`, the receipt, the status line and the header of the model picker show `fx/gpt-4o`, so two providers that serve the same model id no longer look the same. A model on the provider that makes it, such as `claude-opus-5-5` on Anthropic, keeps its short name, and so does the status line on a terminal narrower than 80 columns. A route too long for the line leaves out its middle parts, so the full-access warning and the context figure stay on screen. The context size is also right immediately after a switch: it used the built-in catalog, and the value from `models.json` came back only with the next turn.
