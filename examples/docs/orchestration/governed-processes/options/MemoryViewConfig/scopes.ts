// MemoryViewConfig: id, version, scope, parentScopes and scopeInheritance. With the default
// "hierarchy" a view sees its own scope and every broader scope that contains it; "exact" sees only
// the scope ids you name. Sibling scopes stay hidden either way.
import { join } from "node:path";
import {
  createMemoryScopeRef,
  defineHarness,
  type MemoryViewConfig,
  type OmegaMemoryScopeRef
} from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

const org = createMemoryScopeRef({ id: "org:acme", scope: "org", orgId: "acme" });
const team = createMemoryScopeRef({
  id: "workspace:billing",
  scope: "workspace",
  orgId: "acme",
  workspaceId: "billing"
});
const person = (userId: string) =>
  createMemoryScopeRef({ ...team, id: `user:${userId}`, scope: "user", userId });
const ana = person("ana");

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const producer = { id: "ops", source: "runtime" } as const;
  const notes: [OmegaMemoryScopeRef, string][] = [
    [org, "org policy"],
    [team, "team runbook"],
    [ana, "ana's note"],
    [person("ben"), "ben's note"]
  ];
  for (const [scope, text] of notes) {
    harness.os.memory.append({ kind: "observe", scope, producer, content: { text } });
  }
  const texts = (config: MemoryViewConfig) =>
    harness.defineMemoryView(config).entries().map((entry) => entry.text);

  const hierarchy = texts({ id: "ana-context", scope: ana }); // (1)
  const exact = texts({ id: "ana-own", scope: ana, scopeInheritance: "exact" }); // (2)
  const exactPlusTeam = texts({
    id: "ana-team",
    scope: ana,
    parentScopes: [team], // (3)
    scopeInheritance: "exact"
  });
  const view = harness.defineMemoryView({ id: "ana-context", version: "2", scope: ana }); // (4)
  const header = view.read();
  await harness.stop();
  const { translatorId, translatorVersion, scopeInheritance } = header;
  return {
    root,
    hierarchy,
    exact,
    exactPlusTeam,
    header: `${translatorId} v${translatorVersion} (${scopeInheritance})`
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
