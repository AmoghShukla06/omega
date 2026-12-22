// SandboxKernelRulesInput: each field changes the derived rules. writableRoots adds anchors,
// kernelReadableProtectedPaths restores reads of secret entries only, and the git probe (run
// through gitConfine) restores reads of tracked secret files unless skipTrackedSecretProbe is set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveSandboxKernelRules } from "@omega/core";
import { main } from "./rules-input.ts";

test("writableRoots, kernelReadableProtectedPaths and the git probe", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { rules, probes, base } = await main();
  const rel = (path: string) => path.slice(base.length + 1);
  assert.ok(rules.anchoredPaths.map(rel).includes("cache"), "the writable root holding a protected path is anchored");
  const readable = new Map(rules.readableSecrets.map((s) => [rel(s.path), s.reason]));
  assert.equal(readable.get("app/.ssh"), "operator-downgrade");
  assert.equal(readable.get("app/creds/ci.pub"), "git-tracked");
  assert.equal(readable.has("app/.env"), false, ".env is not a secret entry, so the downgrade ignores it");
  assert.ok(rules.secretPaths.map(rel).includes("app/.ssh"), "a downgraded secret stays write-protected");
  assert.ok(rules.secretPaths.map(rel).includes("cache/tokens"), "an absolute protected path is classified too");
  assert.deepEqual(probes, ["git ls-files -z --stage -- .ssh creds"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "no move:  app, cache",
    "readable: app/.ssh (operator-downgrade), app/creds/ci.pub (git-tracked)",
    "probe:    git ls-files -z --stage -- .ssh creds"
  ]);
});

test("without writableRoots, and with skipTrackedSecretProbe", () => {
  const input = { root: "/work/app", protectedPaths: ["creds", "/work/cache/tokens"] };
  const anchors = (extra: object) => deriveSandboxKernelRules({ ...input, ...extra, skipTrackedSecretProbe: true }).anchoredPaths;
  assert.equal(anchors({}).includes("/work/cache"), false, "outside every writable root: nothing to anchor");
  assert.ok(anchors({ writableRoots: ["/work/cache"] }).includes("/work/cache"));

  const calls: string[] = [];
  const skipped = deriveSandboxKernelRules({
    ...input,
    skipTrackedSecretProbe: true,
    kernelReadableProtectedPaths: ["creds"],
    gitConfine: (command, args) => {
      calls.push(command);
      return { command, args };
    }
  });
  assert.deepEqual(calls, [], "the probe does not run, so gitConfine is not called");
  assert.deepEqual([...new Set(skipped.readableSecrets.map((s) => s.reason))], ["operator-downgrade"]);
});
