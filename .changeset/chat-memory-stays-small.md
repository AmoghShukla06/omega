---
"@omega/cli": patch
"@omega/core": minor
"@omega/memory": minor
---

Changed: `omega chat` keeps the newest 600 of the records it writes by itself in a project's memory file, about 200 turns: each turn's question, its answer and a one-line task episode. They were never removed, and every write reads, encrypts and rewrites the whole file, so each turn in a project cost more than the one before it, in new chats too. The write that adds one now removes the oldest past the limit, and their operation-log entries, and an answer's text is in the file once instead of twice. The first turn after the upgrade trims a file that has grown past the limit. What someone asked to keep is not counted and not removed: remembered facts, standing directives, `omega memory put`, and any turn that was changed, linked, pinned or held for review. The chat transcripts are separate files and are not touched. The file format is the same, so 1.9.0 opens a file this release wrote.

`FileMemoryStore` takes the same limit as `automaticRecordLimit`; without it a store keeps every record, as before. A sealed store file no longer holds indentation, which makes it about a third smaller.

Upgrade: nothing to change. The first chat turn with this release removes the older chat turns from memory. To keep them, export the file before that: `omega memory export --store .omega/chat-memory.json --out chat-memory-bundle.json`. To search them later, import the bundle into another file: `omega memory import --bundle chat-memory-bundle.json --store older-chat-turns.json`.
