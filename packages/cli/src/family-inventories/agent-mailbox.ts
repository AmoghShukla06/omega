import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `agent-mailbox` family's command inventory — the ONE list `omega agent-mailbox --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const AGENT_MAILBOX_COMMANDS: FamilyCommandInventory = {
  family: "agent-mailbox",
  lines: [
  {
    usage: `omega agent-mailbox open --objective "..." [--participant main:agent:main --participant worker:agent:worker] [--worker agent:worker] [--peer-edge agent:main->agent:worker] [--max-pending 10] [--allowed-intent delegation ...] [--claim-lease-ms 300000] [--max-attempts 3] [--require-ack|--no-require-ack] [--policy-metadata-json '{...}'] [--store .omega/agent-mailboxes.json] [--json]`,
    detail: "The policy flags are enforced by the store: --peer-edge is a directed sender-to-recipient route admitted when the adapter-authenticated caller matches the sender; --max-pending refuses a queued delivery past that many queued ones; --allowed-intent refuses any other intent; --claim-lease-ms is a claim's lease when claim sets no --lease-ms; --max-attempts dead-letters a delivery (status failed) instead of a claim past that many; --require-ack refuses close and archive while a delivery still owes its acknowledgement. Protected send, claim, acknowledgement and inbox reads require --caller."
  },
  { usage: `omega agent-mailbox list [--store .omega/agent-mailboxes.json] [--status open] [--participant-id agent:worker] [--json]` },
  { usage: `omega agent-mailbox get <sessionId> [--caller agent:worker] [--store .omega/agent-mailboxes.json] [--json]` },
  { usage: `omega agent-mailbox send <sessionId> --from agent:main --to agent:worker --intent delegation --content "..." [--thread-id work-1] [--store .omega/agent-mailboxes.json] [--json]` },
  { usage: `omega agent-mailbox deliveries [--session-id id] [--to agent:worker] [--caller agent:worker] [--status queued] [--available] [--store .omega/agent-mailboxes.json] [--json]` },
  { usage: `omega agent-mailbox delivery <deliveryId> [--caller agent:worker] [--store .omega/agent-mailboxes.json] [--json]` },
  { usage: `omega agent-mailbox claim <sessionId> --to agent:worker [--claimer agent:worker] [--lease-ms 300000] [--store .omega/agent-mailboxes.json] [--json]` },
  { usage: `omega agent-mailbox ack <deliveryId> --by agent:worker [--status handled|blocked|failed] [--summary "..."] [--evidence-ref ref] [--takeover-reason "..."] [--store .omega/agent-mailboxes.json] [--json]` },
  { usage: `omega agent-mailbox close <sessionId> [--status closed|archived|paused|open] [--store .omega/agent-mailboxes.json] [--json]` },
  ]
};
