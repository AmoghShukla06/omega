---
"@omega/core": minor
---

Added shell resolution for POSIX command tools with lazy per-call validation, host/sandbox executable handling, and Windows PATH extension support. When zsh runs a command line, the sandbox line guard and the chat approval gate vouch only for lines zsh and bash read the same way (new `zshCommandLineDivergence`); any other zsh line is asked about before it runs, and a denied program named anywhere in it is refused.
