# Android and Termux
<!-- page: type=how-to status=ready backed-by=examples/docs/get-started/setup.test.ts -->

This is a best-effort install path for an arm64 Android device running Termux. Android/Termux is not tested in CI. The npm CLI is JavaScript, but Termux normally does not provide the unprivileged user namespaces used by Omega's local sandbox.

## Install the CLI

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
pkg update
pkg install nodejs
node --version
npm install --global @future-agi/omega
omega --version
omega doctor
omega doctor sandbox
```

Check `node --version` against the [Node.js 22.18+ requirement](installation.md#before-you-start). If the Termux package is older, do not continue until Node is upgraded.

## Create a trusted project

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
mkdir -p "$HOME/omega-project"
cd "$HOME/omega-project"
omega init --sandbox none
omega first-run status
```

`--sandbox none` is an explicit opt-in: tools run on the Termux host without filesystem or network isolation. Use it only for projects and prompts you trust; it is not a workaround for running untrusted code. `omega doctor sandbox` reports the host's confinement and the supported fixes. For isolated shell tools, use a supported Linux host or container instead.

The [support matrix](../reference/supported-environments.md) records Android/Termux arm64 as not tested. Please report a successful device and Node version so this path can become a real CI target.
