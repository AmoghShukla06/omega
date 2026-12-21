# {{title}}

## What it does

{{tagline}}

## Run it with no key

```bash
omega hub run {{id}}
```

It starts the server, lists its tools and calls one. No model runs.

## How it works

`plugin/omega.plugin.json` declares the MCP server in `plugin/server.mjs`; `main.ts` talks to the server the way an MCP client does.

To install the plugin into `omega chat` switched off until you review and enable it, pass `--disabled` (without `--disabled`, `omega plugins add` enables the plugin immediately and bridges its tools into the next `omega chat` session):

```bash
omega plugins add ./plugin --disabled
omega plugins enable community.greeter
omega plugins remove community.greeter
```

## Make it yours

Add tools to `TOOLS` in `plugin/server.mjs` and list them in the manifest and answer them in `tools/call`, then record the run again:

```bash
omega hub check {{id}} --record
```
