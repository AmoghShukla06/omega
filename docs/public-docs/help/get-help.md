# Get help
<!-- page: type=meta status=ready -->

Where to look for an answer, how to file a bug report that someone else can reproduce, and how to report a security problem privately.

## Look it up first

- **An error message:** search these docs for the exact text. [Troubleshooting](troubleshooting/index.md) lists fixes by the message you see.
- **Something that does not work as a page says:** check [Known issues](known-issues.md), which lists every open defect with what to do instead.
- **After an upgrade:** read the **Breaking** entries of the [changelog](../../../CHANGELOG.md) and [Upgrading](upgrading.md).
- **A general question:** the [FAQ](faq.md) answers the common ones and links the page that explains each.

## Check your setup first

`omega doctor` checks Node.js, your model credentials, the MCP servers in your configuration and the project's configuration files. It only reads, changes nothing, and exits 1 only when a check fails:

<!-- verified-by: examples/docs/help/hl3/get-help/doctor.test.ts -->
```bash
omega doctor
omega doctor --json
```

```text title="Example output of omega doctor --json, shortened (yours will differ)"
{"protocol":"omega-doctor-report/v1","ok":true,"summary":{"ok":10,"warn":1,"fail":0},
 "checks":[{"id":"node","group":"core","label":"Node.js","expected":"≥ v22.18.0, the installer's floor",
 "status":"ok","measured":"Node v22.23.3"},{"id":"credentials","group":"model",
 "label":"AI connection","expected":"at least one vendor connected","status":"warn",
 "measured":"none connected","fixCommand":"omega login"}, …]}
```

Each check has an `id`, what it `expected`, what it `measured`, a `status` of `ok`, `warn` or `fail`, and a `fixCommand` when there is one. The report names the vendors you connected and your chat backend and model, counts your MCP servers, and names a server only when its entry has a problem. The credential check lists vendor names rather than credential values. Other checks include configuration text; inspect the report before sharing it. The `omega doctor --fix` command can repair the chat configuration, keeping a `.bak` copy if the project file exists or creating a project override without a backup otherwise.

In these docs `omega` is the CLI built in your checkout ([Installation](../get-started/installation.md#check-your-setup)).

<details><summary>Source</summary>

The checks and what each one measures: `packages/cli/src/doctor/checks.ts:76-358`. The report and its exit code: `packages/cli/src/doctor/doctor-command.ts:166-174` and `packages/cli/src/doctor/doctor-command.ts:203-270`. The repair and its conditional `.bak` copy: `packages/cli/src/doctor/fixes.ts:31-51`.

</details>

## Ask a question

Questions and ideas go to the Discussions tab of the `future-agi/omega` repository, and bugs to its Issues tab, where the bug form asks for what this page lists. Both need read access to the repository; while it is private, only people with access can read it. The managed product has its own support at futureagi.com; this repository is the open framework only.

<details><summary>Source</summary>

The issue forms and their links: `.github/ISSUE_TEMPLATE/config.yml:1-14` and `.github/ISSUE_TEMPLATE/bug_report.yml:1-60`.

</details>

## File a bug report

A report that someone can run gets fixed first. Give these, and remove every credential and private value from what you paste:

1. **What happened, and what you expected instead.**
2. **The exact output**, error message and exit code included. For a run, add its `runId` or `traceId` when it printed one.
3. **The commit you built from**, with `git rev-parse HEAD`. `omega --version` prints the package version, which is the same for every commit today.
4. **Your environment**: `node -v`, `pnpm -v`, your operating system, and the output of `omega doctor --json`.
5. **A reproduction**: the command you ran, or a short script, as below.
6. **The trace of the run**, when the problem is in a run. Set `OMEGA_TRACE_FILE=.omega/bug-trace.json` and run again. Most events record names, ids, counts and outcomes rather than text, but some carry text, such as a memory query, so read the file before you attach it.

For automatic tracing, see [Automatic trace export policy](../production/observability.md#automatic-trace-export-policy).

### Make the reproduction run with no key

A reproduction that calls a paid model cannot be run by the person reading it. Replace the model with `scriptedModel` from `@omega/core/testing`, which returns the replies you saw, and keep the tool and the agent that show the problem:

<!-- include: examples/docs/help/hl3/get-help/bug-repro.ts#L4-L33 -->
```ts
import { runAgent, tool } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by id.",
  inputSchema: { id: "string" },
  execute: ({ id }: { id: string }) => ({ id, status: "shipped" })
});

export async function main() {
  const model = scriptedModel({
    turns: [
      { toolCalls: [{ id: "c1", name: "lookup_order", arguments: { id: "A-42" } }] },
      "Order A-42 has shipped." // (1)
    ]
  });
  const result = await runAgent(
    { name: "Repro", instructions: "Look the order up.", model: model.id, tools: [lookupOrder] },
    "Where is order A-42?",
    { providers: [model] } // (2)
  );
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`); // (3)
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Copy the replies from your trace, or write the ones that trigger the problem. A run that asks for more replies than the script holds fails with `script exhausted`, which shows a loop.
2. The agent's `model` names the scripted model's id, `scripted`, so the run uses it.
3. Print what you got; say in the report what you expected.

<!-- output-of: node --import tsx examples/docs/help/hl3/get-help/bug-repro.ts -->
```text
tool lookup_order ok=true -> {"id":"A-42","status":"shipped"}
answer: Order A-42 has shipped.
```

Put the file in a folder of your own inside the checkout, so `@omega/core` resolves, and run it with `node --import tsx <file>`. [Testing](../production/testing.md#script-the-model) explains scripted models, and how to replay a vendor's wire format when the problem is in the provider.

## Report a security problem

Do not report a vulnerability in a public issue, discussion or pull request. Use GitHub's private vulnerability reporting (the **Report a vulnerability** button on the repository's Security tab), or email `security@futureagi.com`. A maintainer acknowledges the report within 3 business days. [Security](../../../SECURITY.md) says what to include and how disclosure is coordinated.

## Report a problem with these docs

Use the same bug form and choose **Examples or docs**. Give the page's address and heading, the command you ran and what it printed. Every code example on these pages is included from a file that CI runs, so an example that fails for you points at a gap in the page or a difference in your setup, and both are worth a report.

## Next steps

<!-- cards -->
- [Troubleshooting](troubleshooting/index.md): fixes keyed by the exact error.
- [Known issues](known-issues.md): what does not work.
- [Contributing](../../../CONTRIBUTING.md): how to send a fix.
<!-- /cards -->
