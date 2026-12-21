// The approvals floor: risky actions need approval unless a definition tightens them to `deny`.
// A looser value is refused when the file is parsed, and `unattended` never widens a `deny` agent.
import {
  compileAgentDefinition,
  createManagedAgentSpec,
  isAgentDefinitionError,
  parseAgentDefinition
} from "@omega/core";

const file = (approvals: string) =>
  `---\nname: ops-bot\ndescription: Restarts services.\nsandbox:\n  kind: container\napprovals:\n${approvals}\n---\nRestart.`;

export async function main() {
  for (const approvals of [
    "  riskyActions: require_approval\n  unattended: true",
    "  riskyActions: deny\n  unattended: true",
    "  riskyActions: auto"
  ]) {
    try {
      const definition = parseAgentDefinition(file(approvals));
      const spec = createManagedAgentSpec(compileAgentDefinition(definition, { accountId: "ops" }));
      const { riskyActions, unattended } = spec.approvalPolicy;
      console.log(`${riskyActions}: unattended=${unattended ?? false}`);
    } catch (error) {
      if (!isAgentDefinitionError(error)) throw error;
      console.log(`refused: ${error.code}`);
    }
  }
}

if (process.argv[1] === import.meta.filename) await main();
