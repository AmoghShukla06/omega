---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Linux, every shell command in `omega chat` failed with exit code 125 under the default sandbox setting if your home folder had a `.npmrc`, `.netrc`, `.git-credentials`, `.pypirc` or `.docker/config.json` file, or your Git project was on a disk mounted `nosuid`. This happened on systems that allow unprivileged user namespaces (such as Ubuntu 22.04) and for root on Ubuntu 24.04. The commands run again, still without access to those files.
