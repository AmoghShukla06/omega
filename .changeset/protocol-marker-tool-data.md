---
"@omega/core": minor
---

Changed: add the "protocol_marker" ReAct parse error and reject a tool call whose name, title, path, id, tool or function field starts with a leaked tool-call envelope. Free-text fields such as content, comments, descriptions, messages, prompts and searches keep literal chat-template and tool-protocol markers as data.

Upgrade: callers that exhaustively handle `ReActParseErrorCode` must add a `protocol_marker` case. This code is raised when an identifier-like field of an Action Input starts with a leaked chat-template or tool-protocol envelope; markers in free-text fields remain valid.
