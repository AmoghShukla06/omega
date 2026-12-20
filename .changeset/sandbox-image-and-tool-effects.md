---
"@omega/core": minor
---

Changed: the container sandbox's default image is now `ghcr.io/future-agi/omega-sandbox:latest`, which includes `uv` for approved user-space tool installs, instead of `alpine:latest`. Tool results also record whether the call had an effect (`effect`), and a local sandbox policy can grant one program narrow capabilities (`programCapabilityGrants`).

Upgrade: to keep the previous image, set `image: "alpine:latest"` on the container sandbox provider.
