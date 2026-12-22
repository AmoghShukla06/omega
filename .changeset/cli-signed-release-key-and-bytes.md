---
"@omega/cli": patch
---

Fixed: a signed release now works the same in the installer (`scripts/install-remote.sh`) and in `omega update`. Both take `OMEGA_RELEASE_PUBLIC_KEY` as a PEM public key, as a PEM key with its line ends written as `\n`, or as the path of a PEM file. Before, the installer took only a path and `omega update` took only PEM text. Both now check the signature over the published file's exact bytes, and both read a `.sig` file that holds the raw signature or its base64, which is the form Omega's own releases publish. A value that is not an Ed25519 public key stops the run before anything is requested, with a message that names the setting.

Upgrade: if you sign your own `latest.json`, sign the whole file, last newline included (`openssl pkeyutl -sign -rawin -in latest.json`). The installer used to accept a signature made without that newline, and now refuses it.
