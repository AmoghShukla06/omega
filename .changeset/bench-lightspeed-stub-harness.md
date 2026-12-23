---
"@omega/bench": minor
---

Added: an offline Lightspeed stub-provider harness (`runLightspeedHarness`, `serializeLightspeedRequest`, `LIGHTSPEED_WIRE_FORMATS`, `LIGHTSPEED_HARNESS_LABEL`, `DEFAULT_LIGHTSPEED_TURNS`, `printLightspeedReport` and the `Lightspeed*Report` types) and the `lightspeed-stub-provider` launcher. It runs a deterministic chat session against a stub provider with no live model calls and no credentials, counts model calls per turn, and reports how many prompt-prefix bytes stay the same between turns for each wire format. `--help` prints how to call it, and a wrong argument prints that line instead of a stack trace.
