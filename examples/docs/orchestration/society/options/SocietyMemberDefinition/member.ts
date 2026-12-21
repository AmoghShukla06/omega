// SocietyMemberDefinition: name, duty, capacity and scopes. The name is the member's role, the duty
// and scopes are recorded on its process, and capacity is how many open assignments it holds before
// rebalance moves work away from it. assign itself does not check capacity.
import { join } from "node:path";
import { defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "release-desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const crew = harness.defineSociety({
    name: "release-crew",
    members: [
      { name: "implementer", duty: "make the change", capacity: 1, scopes: ["repo:write"] }, // (1)
      { name: "critic", duty: "try to break it", capacity: 2 }
    ]
  });
  const roster = crew.roster();
  const implementer = roster.find((member) => member.role === "implementer")!;
  const process = harness.os.processes.getProcess(implementer.process.id)!;

  for (const description of ["Fix login", "Fix upload", "Fix search"]) {
    crew.assign({ description }, { memberId: implementer.process.id, withinCapacity: false }); // (2)
  }
  const scheduler = harness.os.society("release-crew");
  const loadOf = () =>
    roster.map((member) => {
      const open = scheduler.listAssignments({ memberId: member.process.id, open: true });
      return `${member.role}=${open.length}`;
    });
  const before = loadOf();
  const moved = crew.rebalance().length; // (3)
  const after = loadOf();
  await harness.stop();
  return {
    root,
    identity: {
      role: process.identity.role,
      duty: process.identity.duty,
      permissions: process.permissions
    },
    capacities: roster.map((member) => `${member.role}=${member.capacity}`),
    before,
    moved,
    after
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
