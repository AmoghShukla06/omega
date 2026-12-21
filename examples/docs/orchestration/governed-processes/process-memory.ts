// Governed processes: ctx.memory is scoped to one process. Each start() is a new process with a new
// scope, so a second run of the same definition reads none of the first run's notes. Write shared
// facts to a scope you name, through harness.os.memory.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "./temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "notes-desk",
    rootDir: join(root, "state"),
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const noter = harness.defineAgentProcess({
    name: "noter",
    main: async (ctx) => {
      const seen = ctx.memory.read().map((entry) => entry.text); // (1)
      ctx.memory.append({ text: `note from ${ctx.processId}` });
      return { scope: ctx.memory.scope.id, seen };
    }
  });
  const first = await noter.start();
  const second = await noter.start(); // (2)
  console.log(`first run saw ${first.value?.seen.length} notes`);
  console.log(`second run saw ${second.value?.seen.length} notes`);
  console.log(`notes in the log: ${harness.os.memory.list().length}`);
  await harness.stop();
  return { first, second };
}

if (process.argv[1] === import.meta.filename) await main();
