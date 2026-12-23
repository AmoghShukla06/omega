import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { formatReport, parseArgs, parseMarker, runChecks, shardPages } from "./check-doc-outputs.mjs";
import { chatShellHost, mountNamespaceSkip } from "./lib/chat-shell-host.mjs";

const checkerPath = fileURLToPath(new URL("./check-doc-outputs.mjs", import.meta.url));

// Fixture commands use only sh builtins and POSIX tools (printf, echo, cat, test, sleep), never a
// model, a network call or the Omega build.

function fence(lang, lines, indent = "") {
  return [`${indent}\`\`\`${lang}`, ...lines.map((line) => (line === "" ? "" : indent + line)), `${indent}\`\`\``].join("\n");
}

/** A marker directly above its fence: the canonical form. */
function marked(command, lang, lines, indent = "") {
  return `${indent}<!-- output-of: ${command} -->\n${fence(lang, lines, indent)}`;
}

function page(...parts) {
  return `${parts.join("\n\n")}\n`;
}

function writeTree(t, files) {
  const root = mkdtempSync(join(tmpdir(), "omega-doc-outputs-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relative)), { recursive: true });
    writeFileSync(join(root, relative), content);
  }
  return root;
}

function run(root, args = [], env = process.env) {
  const result = spawnSync(process.execPath, [checkerPath, "--root", root, ...args], { encoding: "utf8", env, timeout: 60_000 });
  let report = null;
  if (args.includes("--json")) {
    try {
      report = JSON.parse(result.stdout);
    } catch {
      assert.fail(`--json did not print JSON (status ${result.status}):\n${result.stdout}\n${result.stderr}`);
    }
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, report };
}

const codes = (report) => report.violations.map((violation) => `${violation.file}:${violation.line} ${violation.code}`);

test("a matching block passes: root cwd, console fence, list-item indent, trailing whitespace forgiven", (t) => {
  const root = writeTree(t, {
    "docs/public-docs/index.md": page(
      "# Home",
      marked("test -f docs/public-docs/index.md && echo at-the-root", "text", ["at-the-root"]),
      "A blank line may sit between the marker and its fence:",
      "<!-- output-of: printf 'first   \\nsecond\\n\\n\\n' -->\n\n" + fence("console", ["first", "second  ", ""]),
      "- a step\n\n" + marked("printf '  indented\\nplain\\n'", "text", ["  indented", "plain"], "  "),
      "An unmarked fence is never run:",
      fence("text", ["whatever it says"])
    ),
    "README.md": page("# Repo", marked("echo readme", "text", ["readme"]))
  });
  const { status, report } = run(root, ["--json"]);
  assert.deepEqual(codes(report), []);
  assert.equal(status, 0);
  assert.equal(report.ok, true);
  assert.equal(report.blockCount, 4);
  assert.deepEqual(
    report.blocks.map((block) => `${block.file}:${block.line} ${block.status}`),
    ["README.md:3 pass", "docs/public-docs/index.md:3 pass", "docs/public-docs/index.md:10 pass", "docs/public-docs/index.md:20 pass"]
  );
});

test("a changed line fails and the report names the first differing page line", (t) => {
  const root = writeTree(t, {
    "docs/public-docs/changed.md": page(
      "# Changed",
      marked("printf 'alpha\\nbeta\\ngamma\\n'", "text", ["alpha", "BETA", "GAMMA"]),
      marked("printf 'one\\ntwo\\n'", "text", ["one"]),
      marked("printf 'solo\\n'", "text", ["solo", "extra"])
    )
  });
  const { status, report } = run(root, ["--json"]);
  assert.equal(status, 1);
  assert.equal(report.ok, false);
  assert.deepEqual(codes(report), [
    "docs/public-docs/changed.md:6 output-mismatch",
    "docs/public-docs/changed.md:13 output-mismatch",
    "docs/public-docs/changed.md:18 output-mismatch"
  ]);
  const [changed, missing, extra] = report.violations;
  // Line 6 is "BETA": the first difference, not the second one on line 7.
  assert.deepEqual(
    { pageLine: changed.detail.pageLine, outputLine: changed.detail.outputLine, shown: changed.detail.shown, printed: changed.detail.printed },
    { pageLine: 6, outputLine: 2, shown: "BETA", printed: "beta" }
  );
  assert.match(changed.message, /page line 6 shows "BETA" but `printf 'alpha\\nbeta\\ngamma\\n'` printed "beta"/);
  assert.match(missing.message, /printed 2 line\(s\) but the fence shows 1; the fence is missing output line 2: "two"/);
  assert.match(extra.message, /page line 18 shows "extra", which the command did not print/);
  const text = run(root);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /L6 +output-mismatch/);
  assert.match(text.stdout, /FAIL: 3 violation\(s\) in 1 file\(s\)\./);
});

test("normalisation forgives only trailing whitespace and trailing blank lines", (t) => {
  const root = writeTree(t, {
    "docs/public-docs/strict.md": page(
      "# Strict",
      marked("printf '  lead\\n'", "text", ["lead"]),
      marked("printf 'a\\n\\nb\\n'", "text", ["a", "b"]),
      marked("printf '\\nlate\\n'", "text", ["late"]),
      marked("printf 'tail  \\n\\n\\n'", "text", ["tail"])
    )
  });
  const { status, report } = run(root, ["--json"]);
  assert.equal(status, 1);
  assert.deepEqual(codes(report), [
    "docs/public-docs/strict.md:5 output-mismatch",
    "docs/public-docs/strict.md:11 output-mismatch",
    "docs/public-docs/strict.md:16 output-mismatch"
  ]);
  assert.deepEqual(
    report.blocks.map((block) => block.status),
    ["mismatch", "mismatch", "mismatch", "pass"]
  );
});

test("a failing command fails even when its stdout matches, and its stderr is reported", (t) => {
  const root = writeTree(t, {
    "docs/public-docs/fails.md": page(
      "# Fails",
      marked("echo shown; echo boom-on-stderr >&2; exit 3", "text", ["shown"]),
      marked("kill -9 $$", "text", [])
    )
  });
  const { status, report } = run(root, ["--json"]);
  assert.equal(status, 1);
  assert.deepEqual(codes(report), ["docs/public-docs/fails.md:3 command-failed", "docs/public-docs/fails.md:8 command-failed"]);
  const [exited, killed] = report.violations;
  assert.equal(exited.detail.exitCode, 3);
  assert.deepEqual(exited.detail.stderrTail, ["boom-on-stderr"]);
  assert.match(exited.message, /exited 3 \(cwd \.\); stderr: boom-on-stderr/);
  assert.equal(killed.detail.signal, "SIGKILL");
  assert.deepEqual(
    report.blocks.map((block) => block.status),
    ["failed", "failed"]
  );
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a command past its timeout= is killed with everything it started and fails", async (t) => {
  const root = writeTree(t, {
    "docs/public-docs/slow.md": page("# Slow", marked("sleep 8 & echo $! > sleep.pid; wait timeout=0.5", "text", []))
  });
  const started = Date.now();
  const { status, report } = run(root, ["--json"]);
  assert.equal(status, 1);
  assert.deepEqual(codes(report), ["docs/public-docs/slow.md:3 command-timeout"]);
  assert.equal(report.blocks[0].status, "timeout");
  assert.equal(report.blocks[0].timeoutSeconds, 0.5);
  assert.ok(Date.now() - started < 6_000, `the checker waited ${Date.now() - started} ms for a 0.5 s timeout`);
  // The background sleep is a grandchild: only a process-group kill reaches it.
  const pid = Number(readFileSync(join(root, "sleep.pid"), "utf8"));
  assert.ok(pid > 0);
  for (let waited = 0; alive(pid) && waited < 2_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(pid), false, `the background sleep (pid ${pid}) outlived the timeout`);
});

test("--fix rewrites mismatched bodies with the real output and never touches a failing block", (t) => {
  const failing = page("# Failing", marked("echo partial; exit 4", "text", ["keep-me-untouched"]));
  const root = writeTree(t, {
    "docs/public-docs/fix.md": page(
      "# Fix",
      marked("printf 'one\\ntwo  \\n\\n'", "text", ["one", "stale"]),
      "- a step\n\n" + marked("printf 'a\\n```\\nb\\n'", "console", ["old"], "  "),
      marked("echo same", "text", ["same"])
    ),
    "docs/public-docs/failing.md": failing
  });
  const { status, report } = run(root, ["--json", "--fix"]);
  assert.equal(status, 1, "the failing page still fails after --fix");
  assert.deepEqual(report.fixed, [{ file: "docs/public-docs/fix.md", fences: 2 }]);
  assert.deepEqual(codes(report), ["docs/public-docs/failing.md:3 command-failed"]);
  assert.equal(
    readFileSync(join(root, "docs/public-docs/fix.md"), "utf8"),
    page(
      "# Fix",
      marked("printf 'one\\ntwo  \\n\\n'", "text", ["one", "two"]),
      "- a step\n\n  <!-- output-of: printf 'a\\n```\\nb\\n' -->\n  ````console\n  a\n  ```\n  b\n  ````",
      marked("echo same", "text", ["same"])
    )
  );
  assert.equal(readFileSync(join(root, "docs/public-docs/failing.md"), "utf8"), failing);
  const again = run(root, ["--json", "--paths", "docs/public-docs/fix.md"]);
  assert.equal(again.status, 0);
  assert.equal(again.report.blockCount, 3);
});

test("the command sees a fresh HOME, OMEGA_NO_UPDATE_CHECK=1 and none of the caller's credentials", (t) => {
  const root = writeTree(t, {});
  const probe = [
    'echo "lang=$LANG update=$OMEGA_NO_UPDATE_CHECK no_color=$NO_COLOR"',
    'echo "live=${OMEGA_LIVE_VERTEX-unset} openai=${OPENAI_API_KEY-unset} model=${OMEGA_MODEL_API_KEY-unset} gac=${GOOGLE_APPLICATION_CREDENTIALS-unset} xdg=${XDG_CONFIG_HOME-unset}"',
    `test "$HOME" != "${homedir()}" && test -d "$HOME" && test -z "$(ls -A "$HOME")" && echo home=fresh-and-empty`,
    'echo "path0=${PATH%%:*}"'
  ].join("; ");
  writeFileSync(
    join(root, "README.md"),
    page(
      "# Env",
      marked(probe, "text", [
        "lang=en_US.UTF-8 update=1 no_color=1",
        "live=unset openai=unset model=unset gac=unset xdg=unset",
        "home=fresh-and-empty",
        `path0=${join(root, "node_modules/.bin")}`
      ])
    )
  );
  const parent = {
    ...process.env,
    // A passed variable is the known positive: it proves the probe can see what the caller sets.
    LANG: "en_US.UTF-8",
    OMEGA_LIVE_VERTEX: "1",
    OPENAI_API_KEY: "sk-leak",
    OMEGA_MODEL_API_KEY: "leak",
    GOOGLE_APPLICATION_CREDENTIALS: "/leak/key.json",
    XDG_CONFIG_HOME: "/leak/config",
    OMEGA_NO_UPDATE_CHECK: ""
  };
  const { status, report } = run(root, ["--json"], parent);
  assert.deepEqual(report.violations, []);
  assert.equal(status, 0);
  assert.equal(report.blockCount, 1);
});

test("cwd= runs the command in that directory; a missing, miscased or escaping cwd is reported, not run", (t) => {
  const root = writeTree(t, {
    "examples/cookbook/01-demo/marker.txt": "inside the demo\n",
    "examples/cookbook/01-demo/README.md": page(
      "# Demo",
      marked("cat marker.txt cwd=examples/cookbook/01-demo timeout=20", "text", ["inside the demo"]),
      marked("touch ran-miscased.txt; echo x cwd=examples/Cookbook/01-demo", "text", ["x"]),
      marked("touch ran-escaping.txt; echo x cwd=../outside", "text", ["x"])
    )
  });
  const { status, report } = run(root, ["--json"]);
  assert.equal(status, 1);
  assert.deepEqual(codes(report), ["examples/cookbook/01-demo/README.md:8 cwd-missing", "examples/cookbook/01-demo/README.md:13 cwd-missing"]);
  assert.deepEqual(
    report.blocks.map((block) => `${block.line} ${block.cwd} ${block.status}`),
    ["3 examples/cookbook/01-demo pass"]
  );
  assert.equal(existsSync(join(root, "ran-miscased.txt")), false);
  assert.equal(existsSync(join(root, "ran-escaping.txt")), false);
});

test("a marker that cannot be checked is a violation and its command never runs", (t) => {
  const root = writeTree(t, {
    "docs/developer-guide/01-start.md": page(
      "# Start",
      marked("touch ran-js.txt", "js", ["const x = 1;"]),
      "<!-- output-of: touch ran-dangling.txt -->",
      "Prose, not a fence.",
      marked("touch ran-timeout.txt timeout=soon", "text", []),
      marked("cwd=docs", "text", []),
      "<!-- output-of touch ran-no-colon.txt -->\n" + fence("text", [])
    )
  });
  const { status, report } = run(root, ["--json"]);
  assert.equal(status, 1);
  assert.deepEqual(codes(report), [
    "docs/developer-guide/01-start.md:3 fence-language",
    "docs/developer-guide/01-start.md:8 marker-dangling",
    "docs/developer-guide/01-start.md:12 marker-malformed",
    "docs/developer-guide/01-start.md:16 marker-malformed",
    "docs/developer-guide/01-start.md:20 marker-malformed"
  ]);
  assert.equal(report.blockCount, 0);
  for (const name of ["ran-js.txt", "ran-dangling.txt", "ran-timeout.txt", "ran-no-colon.txt"]) assert.equal(existsSync(join(root, name)), false, name);
});

test("--paths runs only the selected pages; a selector that matches nothing exits 2", (t) => {
  const root = writeTree(t, {
    "docs/public-docs/good.md": page("# Good", marked("echo good", "text", ["good"])),
    "docs/public-docs/bad.md": page("# Bad", marked("touch ran-bad.txt; echo bad", "text", ["not what it prints"]))
  });
  const selected = run(root, ["--json", "--paths", "docs/public-docs/good.md"]);
  assert.equal(selected.status, 0);
  assert.deepEqual(selected.report.checkedFiles, ["docs/public-docs/good.md"]);
  assert.equal(selected.report.blockCount, 1);
  assert.equal(existsSync(join(root, "ran-bad.txt")), false);
  const all = run(root, ["--json"]);
  assert.equal(all.status, 1);
  assert.deepEqual(codes(all.report), ["docs/public-docs/bad.md:5 output-mismatch"]);
  const typo = run(root, ["--paths", "docs/public-docs/goood.md"]);
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /matched no page this gate checks/);
  assert.equal(run(root, ["--no-such-flag"]).status, 2);
});

test("parseMarker strips trailing cwd=/timeout= in any order and keeps the command verbatim", () => {
  assert.deepEqual(parseMarker("<!-- output-of: node a.mjs --x cwd=keep 'q  q' timeout=5 cwd=examples/one -->"), {
    command: "node a.mjs --x cwd=keep 'q  q'",
    cwd: "examples/one",
    timeoutSeconds: 5
  });
  assert.deepEqual(parseMarker("<!--output-of:   echo hi   -->"), { command: "echo hi", cwd: null, timeoutSeconds: 60 });
  assert.match(parseMarker("<!-- output-of: echo a cwd=x cwd=y -->").error, /sets cwd= twice/);
  assert.match(parseMarker("<!-- output-of: echo a --> b -->").error, /contains `-->`/);
  assert.match(parseMarker("<!-- output-of: echo a timeout=0 -->").error, /timeout=0 is not a number of seconds/);
  assert.deepEqual(parseMarker("<!-- output-of: echo a requires=mount-namespace timeout=5 -->"), {
    command: "echo a",
    cwd: null,
    timeoutSeconds: 5,
    requires: "mount-namespace"
  });
  assert.match(parseMarker("<!-- output-of: echo a requires=docker -->").error, /requires=docker is not a known host requirement/);
  assert.match(parseMarker("<!-- output-of: echo a requires= -->").error, /requires= is not a known host requirement/);
});

// output that holds only where chat's shell gets its Linux mount namespace.
test("requires=mount-namespace: skipped (never run, never rewritten) where chat's shell has no mount namespace", async (t) => {
  const stale = page("# Host", marked("touch ran.txt; echo printed requires=mount-namespace", "text", ["not what it prints"]));
  const root = writeTree(t, { "docs/public-docs/host.md": stale, "README.md": page("# Repo", marked("echo readme", "text", ["readme"])) });
  const unconfined = async () => ({ unconfined: true, reason: "a user and mount namespace could not be made (test)" });
  const report = await runChecks({ root, host: unconfined });
  assert.equal(report.ok, true);
  assert.equal(report.blockCount, 1, "only the README block ran");
  assert.equal(report.skippedCount, 1);
  const skipped = report.blocks.find((block) => block.file === "docs/public-docs/host.md");
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.requires, "mount-namespace");
  assert.match(skipped.skipReason, /no Linux mount namespace \(a user and mount namespace could not be made \(test\)\)/);
  assert.equal(existsSync(join(root, "ran.txt")), false, "a skipped block's command never runs");
  const text = formatReport(report);
  assert.match(text, /1 output-of block\(s\) run, 1 skipped on this host/);
  assert.match(text, /SKIP {2}docs\/public-docs\/host\.md:3 /);
  assert.match(text, /OK: all 1 output-of block\(s\) that ran match\. 1 block\(s\) marked requires=mount-namespace were NOT run on this host/);
  const fixed = await runChecks({ root, host: unconfined, fix: true });
  assert.equal(fixed.ok, true);
  assert.equal(readFileSync(join(root, "docs/public-docs/host.md"), "utf8"), stale, "--fix leaves a skipped block alone");
});

test("requires=mount-namespace: where the namespace holds, or the answer is unknown, the block runs and a mismatch still fails", async (t) => {
  const root = writeTree(t, { "docs/public-docs/host.md": page("# Host", marked("echo printed requires=mount-namespace", "text", ["not what it prints"])) });
  for (const answer of [{ unconfined: false }, { unconfined: false, unknown: "the mount namespace probe could not be read (test)" }]) {
    const report = await runChecks({ root, host: async () => answer });
    assert.equal(report.ok, false);
    assert.equal(report.skippedCount, 0);
    assert.deepEqual(codes(report), ["docs/public-docs/host.md:5 output-mismatch"]);
  }
  const confined = await runChecks({ root, host: async () => ({ unconfined: false }), fix: true });
  assert.equal(confined.ok, true, "--fix rewrites it where it runs");
  assert.match(readFileSync(join(root, "docs/public-docs/host.md"), "utf8"), /```text\nprinted\n```/);
});

test("a page without requires= never asks the host probe", async (t) => {
  const root = writeTree(t, { "README.md": page("# Repo", marked("echo readme", "text", ["readme"])) });
  const report = await runChecks({ root, host: async () => assert.fail("the probe was asked") });
  assert.equal(report.ok, true);
  assert.equal(report.skippedCount, 0);
});

test("chatShellHost reads the product probe: off Linux, namespace held, namespace refused, probe unreadable", async () => {
  assert.deepEqual(await chatShellHost({ platform: "darwin", loadProbe: async () => assert.fail("not asked off Linux") }), { unconfined: false });
  assert.deepEqual(await chatShellHost({ platform: "linux", loadProbe: async () => () => ({ ok: true }) }), { unconfined: false });
  const refused = await chatShellHost({ platform: "linux", loadProbe: async () => () => ({ ok: false, reason: "no user namespaces" }) });
  assert.deepEqual(refused, { unconfined: true, reason: "no user namespaces" });
  assert.match(String(mountNamespaceSkip(refused)), /no Linux mount namespace \(no user namespaces\), so every command asks first/);
  assert.equal(mountNamespaceSkip({ unconfined: false }), false);
  const unreadable = await chatShellHost({ platform: "linux", loadProbe: async () => { throw new Error("Cannot find module"); } });
  assert.equal(unreadable.unconfined, false, "an unknown answer never skips");
  assert.match(String(unreadable.unknown), /could not be read \(Cannot find module\); run pnpm build/);
});

test("a command that would open a browser is not run, and a Node process that tries one fails", (t) => {
  const root = writeTree(t, {
    "opener.mjs": [
      'import { spawn } from "node:child_process";',
      'try { spawn("open", ["https://claude.ai/oauth/authorize"], { stdio: "ignore" }); } catch {}',
      'console.log("carried on");'
    ].join("\n"),
    // A CLI whose own Node child opens the browser; the CLI ignores the child's exit status.
    "cli.mjs": [
      'import { spawnSync } from "node:child_process";',
      'spawnSync(process.execPath, ["opener.mjs"], { stdio: "ignore" });',
      'console.log("cli carried on");'
    ].join("\n")
  });
  writeFileSync(
    join(root, "README.md"),
    page(
      "# Sign-in",
      marked("touch ran.txt && open https://auth.openai.com/oauth/authorize", "text", ["anything"]),
      marked(`${JSON.stringify(process.execPath)} opener.mjs`, "text", ["carried on"]),
      marked(`${JSON.stringify(process.execPath)} cli.mjs`, "text", ["cli carried on"])
    )
  );
  const { status, report } = run(root, ["--json"]);
  assert.equal(status, 1);
  const [shellBlock, nodeBlock, cliBlock] = report.violations;
  assert.match(JSON.stringify(shellBlock), /sign-in guard: this opens a browser \(open https:\/\/auth\.openai\.com\/oauth\/authorize\)/);
  assert.equal(existsSync(join(root, "ran.txt")), false, "the blocked command never ran");
  assert.match(JSON.stringify(nodeBlock), /opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\)/);
  assert.match(JSON.stringify(cliBlock), /in child process \d+: opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\)/);
});

test("--shard: the parts check every page with a marker once, and a page without one belongs to no part", async (t) => {
  const pages = Object.fromEntries(["a", "b", "c", "d", "e"].map((name) => [`docs/public-docs/${name}.md`, page(marked(`echo ${name}`, "text", [name]))]));
  const root = writeTree(t, { ...pages, "docs/public-docs/plain.md": "# no block\n" });
  const paths = [...Object.keys(pages), "docs/public-docs/plain.md"];
  const parts = [1, 2].map((index) => shardPages(root, paths, { index, count: 2 }));
  assert.deepEqual(parts.map((part) => part.map((file) => file.slice("docs/public-docs/".length))), [["a.md", "c.md", "e.md"], ["b.md", "d.md"]]);
  assert.deepEqual(shardPages(root, paths, undefined), paths);
  assert.throws(() => shardPages(root, paths, { index: 6, count: 6 }), /selects no page/);
  assert.deepEqual(parseArgs(["--shard", "2/5"]).shard, { index: 2, count: 5 });
  assert.throws(() => parseArgs(["--shard", "6/5"]), /--shard needs/);

  // A wrong block is found in its own part, and only there.
  writeFileSync(join(root, "docs/public-docs/b.md"), page(marked("echo b", "text", ["wrong"])));
  assert.equal(run(root, ["--shard", "1/2"]).status, 0);
  assert.equal(run(root, ["--shard", "2/2"]).status, 1);
});
