---
"@omega/cli": patch
---

Security: a blank `OMEGA_RELEASE_PUBLIC_KEY` is now an error in `omega update` and in the release installer. Before, both read a blank value, such as the one a failed `$(cat key.pem)` leaves, as "no key set" and went on without the signature check.

Upgrade: if a script or a compose file sets `OMEGA_RELEASE_PUBLIC_KEY` to an empty value to mean "no key", unset it instead.
