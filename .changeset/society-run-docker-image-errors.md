---
"@omega/cli": patch
---

Fixed: an image Docker cannot get is no longer reported as the answer's code failing. `omega society run --route tree` looks up the image named by `--docker-image` or `OMEGA_SOCIETY_DOCKER_IMAGE`, and pulls it if needed, before any model call; when Docker cannot get it, the run is refused with exit code 2 and Docker's reason. A check whose container never started, because the image, its pull or the command in it was missing, is now reported as `status: "unverified"` with `executed: false`, not as `failed` with `executed: true`.
