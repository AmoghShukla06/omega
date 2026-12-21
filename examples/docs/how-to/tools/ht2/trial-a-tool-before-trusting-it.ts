// How-to: measure a new tool before an agent may call it. Each `### Step` on the page includes one
// range of this file, in page order.
import { execFileSync } from "node:child_process";
import { defineHarness, runAgent, tool, type HarnessHandle, type ToolHandle } from "@omega/sdk";

// Step 1: write the tool's body, and probes that say what "works" means.
export const SLUGIFY = [
  'const text = process.argv.at(-1) ?? "";',
  'process.stdout.write(text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));'
].join("\n");
export const SLUGIFY_V0 = 'process.stdout.write((process.argv.at(-1) ?? "").replace(/ /g, "-"));';

const probe = (id: string, input: string, expected: string) => ({
  id,
  script: [
    "#!/usr/bin/env node",
    'const { execFileSync } = require("node:child_process");',
    "const tool = process.env.OMEGA_TOOL;",
    `const out = execFileSync(process.execPath, [tool, ${JSON.stringify(input)}]);`, // (1)
    `process.exit(String(out) === ${JSON.stringify(expected)} ? 0 : 1);`
  ].join("\n")
});
export const PROBES = [
  probe("lowercases-words", "Release Notes", "release-notes"),
  probe("drops-punctuation", "Hello, World!", "hello-world")
];

// Step 2: define the tool on a governed runtime.
type Slug = { text: string };

export function defineSlugTool(harness: HarnessHandle, name: string, source: string) {
  const handle = harness.defineTool<Slug, string>({
    name,
    description: "Turn a title into a URL slug.",
    source, // (1)
    probes: PROBES
  });
  // The application toolkit executes the exact admitted source after checking its grant.
  return {
    name: handle.name,
    get admitted() { return handle.admitted; },
    get decision() { return handle.decision; },
    admit: () => handle.admit(),
    toGrant: () => handle.toGrant(),
    async call(input: Slug): Promise<string> {
      if (!handle.admitted) return handle.call(input);
      handle.toGrant(); // (2)
      return execFileSync(process.execPath, ["-e", source, input.text], { encoding: "utf8" });
    }
  };
}

// Step 3: admit it, or refuse it, on evidence.
export async function trial(harness: HarnessHandle) {
  const slugify = defineSlugTool(harness, "slugify", SLUGIFY);
  const early = await slugify.call({ text: "Hi" }).catch((error: Error) => error.message);
  console.log(`call before admit: ${early}`); // (1)

  const admitted = await slugify.admit(); // (2)
  const gained = admitted.delta?.newlyReached.join(", ");
  console.log(`slugify: ${admitted.decision.decision}, gained ${gained}`);

  const refused = await defineSlugTool(harness, "slugify_v0", SLUGIFY_V0).admit();
  const why = refused.receipt.checks.at(-1)?.summary;
  console.log(`slugify_v0: ${refused.decision.decision}, ${why}`);
  return { slugify, admitted, refused };
}

// Step 4: give the admitted tool to an agent.
export function asAgentTool(handle: ToolHandle<Slug, string>) {
  return tool({
    name: handle.name,
    description: "Turn a title into a URL slug.",
    inputSchema: { text: "string" },
    execute: (input: Slug) => handle.call(input) // (1)
  });
}

export async function main(rootDir: string) {
  const harness = await defineHarness({ name: "slug-tools", rootDir, sandbox: "local" }).start(); // (2)
  try {
    const { slugify, admitted, refused } = await trial(harness);
    const result = await runAgent(
      {
        name: "Publisher",
        instructions: "Use slugify for every slug. Answer with the slug only.",
        model: "openai:gpt-4o-mini",
        tools: [asAgentTool(slugify)]
      },
      "What is the URL slug for 'Release Notes: 2.4'?"
    );
    console.log(`answer: ${result.content}`);
    return { admitted, refused, result };
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".omega/slug-tools");
