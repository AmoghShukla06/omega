// "Trial a tool before trusting it": a governed tool refuses calls until admit() measures a gain,
// the working body is promoted and the broken one refused, both decisions are in the ledger, the
// admitted tool works inside an agent run, and the limits the page names hold.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defineHarness, runAgent } from "@omega/sdk";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as output, RECORDED } from "./trial-a-tool-before-trusting-it-output.ts";
import { asAgentTool, defineSlugTool, main, SLUGIFY, trial } from "./trial-a-tool-before-trusting-it.ts";

const realTmp = () => realpathSync(tmpdir());

async function withHarness<T>(run: (harness: Awaited<ReturnType<typeof boot>>, rootDir: string) => Promise<T>) {
  const rootDir = await mkdtemp(join(realTmp(), "omega-howto-trial-test-"));
  const harness = await boot(rootDir);
  try {
    return await run(harness, rootDir);
  } finally {
    await harness.stop();
    await rm(rootDir, { recursive: true, force: true });
  }
}
const boot = (rootDir: string) => defineHarness({ name: "slug-tools", rootDir, sandbox: "local" }).start();

test("the check prints the refusal before admission, both decisions and the agent's answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'call before admit: Tool "slugify" must be admitted before it can be called.',
    "slugify: promote, gained lowercases-words, drops-punctuation",
    "slugify_v0: reject, no capability gain (empowerment delta <= 0) - tool theater",
    "answer: release-notes-2-4"
  ]);
  assert.equal(run.admitted.admitted, true);
  assert.equal(run.refused.admitted, false);
  assert.equal(run.result.toolResults[0]!.content, "release-notes-2-4");
});

test("both decisions go into the ledger on disk, and only the admitted tool can be granted", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.TMPDIR = realTmp();
  await withHarness(async (harness, rootDir) => {
    const { slugify } = await trial(harness);
    assert.equal(harness.os.promotion.ledger.size(), 2);
    assert.equal(harness.os.promotion.ledger.verifyChain().valid, true);
    const lines = (await readFile(join(rootDir, "promotion", "decisions.jsonl"), "utf8")).trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(slugify.toGrant(), "slugify");
    assert.throws(() => defineSlugTool(harness, "slugify_v0", "x").toGrant(), /not admitted/);
  });
});

test("any gain promotes: a body that passes one probe of two is admitted, with a warning check", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.TMPDIR = realTmp();
  await withHarness(async (harness) => {
    const lowerOnly = 'process.stdout.write((process.argv.at(-1) ?? "").toLowerCase().replace(/ /g, "-"));';
    const admission = await defineSlugTool(harness, "slugify_lower", lowerOnly).admit();
    assert.equal(admission.admitted, true);
    assert.deepEqual(admission.delta?.newlyReached, ["lowercases-words"]);
    const statuses = admission.receipt.checks.map((check) => [check.id, check.status]);
    assert.deepEqual(statuses, [
      ["probe:lowercases-words", "passed"],
      ["probe:drops-punctuation", "warning"],
      ["empowerment-delta", "passed"]
    ]);
  });
});

test("an unadmitted handle fails inside the agent run, and the model is shown why", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.TMPDIR = realTmp();
  await withHarness(async (harness) => {
    const unadmitted = defineSlugTool(harness, "slugify", SLUGIFY);
    const exchanges = [RECORDED[0]!, replyExchange(MODELS.openai, { id: "02", text: "I could not make a slug." })];
    const { result, requests } = await withReplay({ exchanges }, () =>
      runAgent(
        { name: "Publisher", instructions: "Use slugify.", model: MODELS.openai, tools: [asAgentTool(unadmitted)] },
        "Slug for 'Release Notes: 2.4'?"
      )
    );
    assert.equal(result.toolResults[0]!.ok, false);
    assert.match(requests[1]!.view.toolResults[0]!.output, /must be admitted before it can be called/);
  });
});

test("an admission survives a restart on the same rootDir; a changed source starts unadmitted", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.TMPDIR = realTmp();
  const rootDir = await mkdtemp(join(realTmp(), "omega-howto-trial-restart-"));
  try {
    const first = await boot(rootDir);
    await defineSlugTool(first, "slugify", SLUGIFY).admit();
    await first.stop();
    const second = await boot(rootDir);
    try {
      assert.equal(second.os.promotion.ledger.size(), 1);
      assert.equal(defineSlugTool(second, "slugify", SLUGIFY).admitted, true);
      assert.equal(defineSlugTool(second, "slugify", `${SLUGIFY}\n// changed`).admitted, false);
      assert.equal(second.os.promotion.ledger.size(), 1);
    } finally {
      await second.stop();
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("a symlinked temp directory is refused; sandboxOptions.baseDir with a real path works", async (t) => {
  t.mock.method(console, "log", () => {});
  const real = await mkdtemp(join(realTmp(), "omega-howto-trial-base-"));
  const link = join(realTmp(), `omega-howto-trial-link-${process.pid}`);
  await mkdir(join(real, "root"));
  await symlink(real, link);
  const previous = process.env.TMPDIR;
  try {
    process.env.TMPDIR = link;
    const refused = await defineHarness({ name: "slug-tools", rootDir: join(real, "root"), sandbox: "local" }).start();
    try {
      await assert.rejects(defineSlugTool(refused, "slugify", SLUGIFY).admit(), /non-symlink directory/);
    } finally {
      await refused.stop();
    }
    const fixed = await defineHarness({ name: "slug-tools", rootDir: join(real, "root"), sandboxOptions: { baseDir: real }, sandbox: "local" }).start();
    try {
      assert.equal((await defineSlugTool(fixed, "slugify", SLUGIFY).admit()).admitted, true);
    } finally {
      await fixed.stop();
    }
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(link, { force: true });
    await rm(real, { recursive: true, force: true });
  }
});

test("main() runs the whole trial", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.TMPDIR = realTmp();
  const rootDir = await mkdtemp(join(realTmp(), "omega-howto-trial-main-"));
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => main(rootDir));
    assert.equal(result.admitted.decision.decision, "promote");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
