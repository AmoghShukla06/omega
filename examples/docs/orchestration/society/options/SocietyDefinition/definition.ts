// SocietyDefinition: name and members. The name is the scheduler id, the societyId on every member
// process and the prefix of generated work ids. Defining the society again after a reboot on the
// same rootDir reattaches the recorded members by role instead of adding new ones.
import { join } from "node:path";
import { defineHarness, type SocietyDefinition } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  const config = {
    name: "release-desk",
    rootDir: join(root, "state"),
    sandbox: "local" as const,
    sandboxOptions: { baseDir: join(root, "sandboxes") }
  };
  const definition: SocietyDefinition = {
    name: "release-crew", // (1)
    members: [{ name: "researcher" }, { name: "implementer" }] // (2)
  };

  const boot1 = await defineHarness(config).start();
  const crew = boot1.defineSociety(definition);
  const work = crew.assign({ description: "Fix the login timeout" });
  const ids = crew.roster().map((member) => member.process.id);
  const societyIds = ids.map((id) => boot1.os.processes.getProcess(id)?.ref.societyId);
  await boot1.stop();

  const boot2 = await defineHarness(config).start();
  const again = boot2.defineSociety(definition); // (3)
  const rosterAfterReboot = again.roster().length;
  const sameProcesses = again.roster().every((member) => ids.includes(member.process.id));
  const next = again.assign({ description: "Fix the upload retry" });
  let refused = "";
  try {
    boot2.defineSociety({ name: "empty-crew", members: [] }); // (4)
  } catch (error) {
    refused = (error as { code?: string }).code ?? "";
  }
  await boot2.stop();

  return {
    root,
    workIds: [work.workItemId, next.workItemId],
    societyIds,
    rosterAfterReboot,
    sameProcesses,
    refused
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
