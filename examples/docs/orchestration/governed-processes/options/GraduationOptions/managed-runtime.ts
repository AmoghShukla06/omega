// GraduationOptions: sandboxKind, schedule and approvalPolicy. sandboxKind defaults to the
// harness's own sandbox and approvalPolicy to requiring approval for risky actions.
// createManagedAgentSpec checks the policy and the cron format of schedule.
import { join } from "node:path";
import { createManagedAgentSpec, defineHarness } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";

export async function main() {
  const root = tempRoot();
  const harness = await defineHarness({
    name: "desk",
    sandboxOptions: { baseDir: join(root, "sandboxes") },
    sandbox: "local"
  }).start();
  const writer = harness.defineAgentProcess({ name: "report-writer", main: async () => "ok" });

  const defaults = createManagedAgentSpec(writer.graduate({ accountId: "acct-acme" })); // (1)
  const tuned = createManagedAgentSpec(
    writer.graduate({
      accountId: "acct-acme",
      sandboxKind: "container", // (2)
      schedule: "30 6 * * 1-5",
      approvalPolicy: {
        riskyActions: "require_approval",
        approvers: ["user:dana"],
        unattended: true
      }
    })
  );
  const denying = createManagedAgentSpec(
    writer.graduate({
      accountId: "acct-acme",
      approvalPolicy: { riskyActions: "deny", unattended: true }
    })
  );
  const refused = (schedule: string) => {
    try {
      createManagedAgentSpec(writer.graduate({ accountId: "acct-acme", schedule })); // (3)
      return "accepted";
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };
  await harness.stop();
  const describe = (spec: typeof defaults) =>
    [spec.sandboxPolicy.kind, spec.schedule, JSON.stringify(spec.approvalPolicy)];
  return {
    root,
    defaults: describe(defaults),
    tuned: describe(tuned),
    denying: JSON.stringify(denying.approvalPolicy),
    badSchedule: refused("every morning")
  };
}

if (process.argv[1] === import.meta.filename) {
  const { root: _root, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
