---
"@omega/core": minor
---

Changed: `SandboxNetworkNoneHostInput` also takes `probeEgressNamespace`, the test seam for the Linux egress namespace probe, so the no-network host check sees the same egress answer as the sandbox confinement it reports on.

Upgrade: nothing to change for existing callers; `probeEgressNamespace` is optional and defaults to the built-in probe. Pass it only to stub the egress namespace probe in tests.
