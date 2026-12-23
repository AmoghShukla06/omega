# Android and Termux
<!-- page: type=how-to status=ready backed-by=examples/docs/get-started/setup.test.ts -->

A best-effort install path for an arm64 Android device running Termux. Android/Termux is not tested in CI. Termux normally does not provide the unprivileged user namespaces used by Omega's local sandbox.

## Before you start

Use an arm64 Termux environment and meet the [Node.js requirement](installation.md#before-you-start).

## Steps

### Install the CLI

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

### Create a trusted project

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
mkdir -p "$HOME/omega-project"
cd "$HOME/omega-project"
omega init --sandbox none
omega first-run status
```

`--sandbox none` is an explicit opt-in: tools run on the Termux host without filesystem or network isolation. Use it only for projects and prompts you trust; it is not a workaround for running untrusted code.

## Check that it works

Run `omega --version`, `omega doctor`, and `omega first-run status`. `omega doctor sandbox` reports the host's confinement and supported fixes.

## If something goes wrong

If the Termux package does not meet the Node.js requirement, upgrade Node before installing Omega. For isolated shell tools, use a supported Linux host or container instead.

## Related

- [Installation](installation.md)
- [Supported environments](../reference/supported-environments.md)
