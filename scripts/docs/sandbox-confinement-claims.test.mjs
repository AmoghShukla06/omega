// LocalSandbox shell confinement: Linux has kernel write confinement (Landlock) next to macOS (Seatbelt),
// so no page or module comment may say shell writes are confined on macOS only. Each test asserts the new
// text is present, not only that the old text is gone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");

const HEADING =
  "### LocalSandbox confines shell writes on macOS and Linux, and secret reads only on macOS";
const ANCHOR =
  "known-issues.md#localsandbox-confines-shell-writes-on-macos-and-linux-and-secret-reads-only-on-macos";
const OLD_ANCHOR =
  "known-issues.md#localsandbox-confines-shell-reads-only-of-secrets-and-only-on-macos";
const LINKING_PAGES = [
  "CHANGELOG.md",
  "docs/public-docs/components/sandbox.md",
  "docs/public-docs/help/troubleshooting/sandbox-and-shell.md",
  "docs/public-docs/how-to/tools/run-commands-in-a-sandbox.md",
  "docs/public-docs/production/security.md",
  "docs/public-docs/reference/cli/code-worker.md",
  "examples/cookbook/17-sandboxed-coding-helper/README.md",
];

test("sandbox-claims: the known issue heading names Linux write confinement", () => {
  const issues = read("docs/public-docs/help/known-issues.md");
  assert.ok(issues.includes(`\n${HEADING}\n`), "the renamed heading exists");
  assert.ok(
    !issues.includes("### LocalSandbox confines shell reads only of secrets, and only on macOS"),
  );
  const start = issues.indexOf(`\n${HEADING}\n`);
  const body = issues.slice(start, issues.indexOf("\n### ", start + HEADING.length + 2));
  assert.ok(body.includes("Linux 5.13+ (Landlock)"));
  assert.ok(!body.includes("where it refuses every command"));
});

test("sandbox-claims: every page links the renamed heading, none the old one", () => {
  for (const page of LINKING_PAGES) {
    const text = read(page);
    assert.ok(text.includes(ANCHOR), `${page} links the renamed heading`);
    assert.ok(!text.includes(OLD_ANCHOR), `${page} has no link to the old heading`);
  }
});

test("sandbox-claims: the confinement module lists Landlock as a mechanism", () => {
  const source = read("packages/core/src/sandbox-shell-confinement.ts");
  const mechanisms = source.slice(
    source.indexOf(" * ## Mechanisms"),
    source.indexOf(" */", source.indexOf(" * ## Mechanisms")),
  );
  assert.ok(mechanisms.includes("`linux-landlock`"));
  assert.ok(mechanisms.includes("`macos-seatbelt`"));
  assert.ok(!mechanisms.includes("The only mechanism"));
  assert.ok(
    source.includes(
      'export type SandboxShellConfinementMechanism = "macos-seatbelt" | "linux-landlock" | "none";',
    ),
  );
});

test("sandbox-claims: the coding agent tutorial says Linux confines writes too", () => {
  const tutorial = read("docs/public-docs/tutorials/coding-agent.md");
  assert.ok(!tutorial.includes("seatbelt is the only mechanism"));
  assert.ok(tutorial.includes("the mechanisms are seatbelt on macOS and Landlock on Linux"));
  assert.ok(
    tutorial.includes(
      "4. On macOS (Seatbelt) and on Linux 5.13+ (Landlock) the kernel confines the shell's writes",
    ),
  );
});
