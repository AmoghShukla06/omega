/**
 * THE COMMANDS `help --all` NEVER CARRIED.
 *
 * `omega help --all` calls itself "the complete command reference (every command + flag)".
 * `family-command-lines.ts` made that true for thirteen families by rendering both surfaces from one
 * inventory — but every other family kept a hand-written help of its own that the reference never
 * saw, and the guard could not tell, because it only ever checked lines that were ALREADY in an
 * inventory. Measured by rendering `help --all`, removing exactly what this file contributes, and
 * re-running the sweep over all 100 registered commands and their groups: FIFTY-NINE dispatched
 * commands across twenty-one families are printed by `omega <family> --help` and absent from the
 * "complete" reference without it, and twelve of those families then carry no line at all. `omega
 * memory put` and `omega workflow communication-policy evolve-protocol` are among them
 * (OMEGA-QA-021 / GATE-RW-206, QA-0143).
 *
 * These are those commands, copied from each family's own `--help`. Being a second copy is the
 * honest description of this file: it is NOT complete-by-construction the way an inventory is, and
 * the durable repair is to move each of these families onto one shared inventory the way `context`,
 * `memory` and `workflow` already are. What makes the copy safe in the meantime is that
 * `family-help-coverage.test.ts` now reads the commands out of the family's OWN help with no
 * inventory in the loop, so this file falling behind a family is a red test rather than a silent
 * omission — which is precisely what could not happen before.
 *
 * Not here on purpose: commands the public CLI withholds from both surfaces. `omega personal start`,
 * `supervise`, and service planning/installation are hosted-product commands, absent from `printPersonalHelp`
 * and stripped from the reference by `fullHelpText()`; adding them here would advertise a capability this build
 * does not ship. Service uninstall is public and appears in the personal inventory.
 */

import { renderUsageLine } from "./cli-option-table.js";
import { MEMORY_PUT_USAGE } from "./memory-put-usage.js";
import { SOCIETY_RUN_USAGE } from "./society-command.js";

/** One family's commands, as the family's own `--help` prints them. */
export interface SupplementalFamilyReference {
  readonly family: string;
  readonly lines: readonly string[];
}

/**
 * Ordered roughly as the reference already reads — authoring and agent surfaces first, then the
 * operator and hosted-account surfaces.
 */
export const SUPPLEMENTAL_FAMILY_REFERENCES: readonly SupplementalFamilyReference[] = [
  {
    family: "memory",
    lines: [
      renderUsageLine(MEMORY_PUT_USAGE)
    ]
  },
  {
    family: "workflow communication-policy",
    lines: [
      "omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json [--workflow-optimization-plan workflow.optimize.json] [--workflow-optimization-result workflow.opt.json] [--protocol-id team-coordination] [--workflow-id workflow] [--release-id release] [--owner id] [--reviewer id] [--record] [--spec omega.agent.json] [--learning-artifact-plan-out plan.json] [--materialize-learning] [--queue-learning-reviews] [--learning-review-store .omega/learning-reviews.json] [--store .omega/workflow-communication-policies.json] [--json]",
      "omega workflow communication-policy get <policyRecordId> [--store .omega/workflow-communication-policies.json] [--json]",
      "omega workflow communication-policy accept <policyRecordId> [--reviewer id] [--json]",
      "omega workflow communication-policy retire <policyRecordId> [--reviewer id] [--json]"
    ]
  },
  {
    family: "society",
    lines: [
      SOCIETY_RUN_USAGE,
      "omega society optimize --fitness <fitness.json> [--current <allocation.json>] [--json]",
      "omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] [--model <vendor:model>] [--json]"
    ]
  },
  {
    family: "orchestrate",
    lines: [
      "omega orchestrate run --plan <plan-input.json> [--trace <trace.json>] [--check] [--now <iso>] [--json]",
      "omega orchestrate run --plan-json '<inline-json>' [--trace-json '<inline-json>'] [--check] [--now <iso>] [--json]"
    ]
  },
  {
    family: "experiment",
    lines: [
      "omega experiment run --goal <text> --variants <variants.json> [--baseline <baseline.json>] [--baseline-margin <n>] [--repeats <n>] [--json]"
    ]
  },
  {
    family: "living-agents",
    lines: [
      "omega living-agents list [--tenant <t>] [--json]",
      "omega living-agents deploy --agent <id> --tenant <t> --spec <text> [--signal accept-callback|tool-success|test-command|explicit-reward] [--tools a,b]",
      "omega living-agents record --agent <id> --tenant <t> --input <text> --outcome success|failure|unknown [--score <0..1>]",
      "omega living-agents history --agent <id> --tenant <t> [--json]",
      "omega living-agents rollback --agent <id> --tenant <t> [--to <version>] [--applied <file.json>] [--out <file.json>] [--json]"
    ]
  },
  {
    family: "learn",
    lines: [
      "omega learn cohort --dataset <store.json> [--min-rows-per-capability N] [--min-total-rows N] [--json]",
      "omega learn export --dataset <store.json> [--out train.jsonl] [--holdout-out holdout.jsonl]",
      "omega learn gate --baseline <results.json> --candidate <results.json>",
      "omega learn loop --dataset <store.json> --base-model <id> --candidate-model <id> --train-file <train.jsonl> [--outputs <answers.json>] [--dry-run] [--json]",
      "    Experimental: promotes a candidate only if it beats the base model on held-out rows; all flags: omega learn loop help. Grading by meaning costs one grader-model call per answer; --overlap-scoring makes none.",
      "omega learn loop retention --receipts <receipts.json> [--json]",
      "omega learn loop imitate --peer-trace <trace.json> --task <task.json> [--json]"
    ]
  },
  {
    family: "capability-packs",
    lines: [
      "omega capability-packs get <installId> [--store .omega/skillpacks/installations.json] [--json]",
      'omega capability-packs rollback <installId> [--apply] [--workspace .] [--force] [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--reason "..."] [--json]'
    ]
  },
  {
    family: "proof",
    lines: [
      "omega proof get <recordId> [--store .omega/proof-receipts.json|.omega/proof-receipts.sqlite] [--json]",
      "omega proof summary <receipt.json> [--json] [--require-passed|--check]"
    ]
  },
  {
    family: "trace",
    lines: [
      "omega trace communication-summary --trace-file .omega/traces.json [--trace-id trace] [--json]"
    ]
  },
  {
    family: "first-run",
    lines: ["omega first-run check [--dir .] [--json]"]
  },
  {
    family: "mcp",
    lines: [
      "omega mcp enable <name> [--scope user|project]",
      "omega mcp disable <name> [--scope user|project]",
      "omega mcp test <name> [--scope user|project] [--json]",
      "omega mcp trust <name>|--reset [--json]",
      "omega mcp login <name> [--paste] [--scope user|project] [--json]",
      "omega mcp logout <name> [--scope user|project] [--json]",
      "omega mcp serve --spec <file> [--tool-name <name>] [--backend <vendor> [--model <model>]] [--capabilities <file>] [--http [--port 8788] [--host 127.0.0.1] [--auth-token-env <VAR>]]"
    ]
  },
  {
    family: "personal",
    lines: [
      'omega personal stop [--state .omega/personal-process.json] [--id <processId>] [--reason "why"] [--json]'
    ]
  },
  {
    family: "os",
    lines: [
      "omega os status [--url <url>] [--api-key <key>] [--json]",
      "omega os processes <list|inspect|events|pause|resume|stop|kill|retry> ...",
      "omega os promotions <list|verify|inspect|rollback> ...",
      "omega os connectors <list|show|tools|connect|test|disconnect|oauth|api-key> ...",
      // `oauth` and `api-key` are groups of their own, and this line documents only their NAMES:
      // all nine of their subcommands were dispatched, printed by `omega os connectors oauth|api-key
      // --help`, and absent from the reference that calls itself complete. They were invisible to the
      // dispatch guard too, because the branch that reaches each group is braceless
      // (os-command.ts:286-287) and the reader could only find a branch that opened a brace
      // (GATE-RW-214). Copied from printConnectorOAuthHelp / printConnectorApiKeyHelp.
      "omega os connectors oauth status <id> [--limit <n>]",
      "omega os connectors oauth start <id> --agent <agent>",
      "omega os connectors oauth remount <id> --agent <agent>",
      "omega os connectors oauth disconnect <id> --agent <agent> --confirm",
      "omega os connectors api-key status <id> [--agent <agent>] [--limit <n>]",
      "omega os connectors api-key connect <id> --agent <agent> --credential-env <ENV>",
      "omega os connectors api-key rotate <id> --agent <agent> --credential-env <ENV>",
      "omega os connectors api-key remount <id> --agent <agent>",
      "omega os connectors api-key disconnect <id> --agent <agent> --confirm",
      "omega os channels <list|events|event|subscriptions|subscription|deliveries|schemas|replays|subscribe|rotate-secret|test|emit|redrive|disable> ..."
    ]
  },
  {
    family: "fleet",
    lines: [
      "omega fleet list [--status <status>] [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
      "omega fleet get <agent> [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
      "omega fleet inspect <agent> [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
      "omega fleet create (--markdown <file> | --name <name> --role <role> --purpose <text> [--responsibility <text>...] [--model <id>]) [--url <url>] [--api-key <key>] [--json]",
      "omega fleet deploy <agent> [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
      "omega fleet invoke <agent> [--input <text> | <prompt>] [--stream | --async] [--title <text>] [--idempotency-key <key>] [--workspace] [--url <url>] [--api-key <key>] [--json]",
      "omega fleet runs [agent] [--status <status>] [--limit <n>] [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet logs <runId> [--since <iso>] [--limit <n>] [--os] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet rewind <runId> --step <n|msgId> [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
      "omega fleet fork <runId> [--step <n|msgId>] [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
      "omega fleet approvals list [--conversation <id>] [--status <status>] [--state <state>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet approve <approvalId> [--reason <text>] [--edit <json>] [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet reject <approvalId> --reason <text> [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet pause <agentOrRun> [--run | --process] [--reason <text>] [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet resume <agentOrRun> [--run | --process] [--reason <text>] [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet trigger list [--agent <id>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet trigger create <agentId> [--name <text>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet trigger fire <triggerId> --secret <secret> [--payload <json> | --payload-file <path>] [--event-id <id>] [--timestamp <sec>] [--url <url>] [--json]",
      "omega fleet trigger receipts <triggerId> [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet trigger rotate <triggerId> [--grace-seconds <n>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet trigger delete <triggerId> [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet schedule list [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]",
      "omega fleet schedule create --prompt <text> --cadence <cron|interval> [--title <text>] [--agent <id>] [--disabled] [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--json]",
      "omega fleet schedule run <scheduleId> [--idempotency-key <key>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet schedule delete <scheduleId> [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet budget get [--agent <id>] [--run <id>] [--url <url>] [--api-key <key>] [--token-file <path>] [--json]",
      "omega fleet budget set [--agent <id>] [--run <id>] [--daily-usd <n>] [--monthly-usd <n>] [--per-run-usd <n>] [--cap-id <id> --limit-micros <n|null>] [--expected-revision <rev>] [--url <url>] [--api-key <key>] [--json]",
      "omega fleet delete <agent> [--workspace] [--url <url>] [--api-key <key>] [--token-file <path>] [--mode <auto|console|workspace|studio>] [--json]"
    ]
  },
  {
    family: "realtime",
    lines: [
      "omega realtime list --server http://127.0.0.1:8787 [--json]",
      "omega realtime get <sessionId> --server http://127.0.0.1:8787 [--json]",
      "omega realtime events <sessionId> --server http://127.0.0.1:8787 [--json]",
      'omega realtime input <sessionId> --server http://127.0.0.1:8787 --text "hello" [--source transport] [--json]',
      "omega realtime turn <sessionId> --server http://127.0.0.1:8787 [--metadata-json '{}'] [--json]",
      "omega realtime signal <sessionId> --server http://127.0.0.1:8787 --kind audio_level --audio-level 0.8 [--json]",
      'omega realtime interrupt <sessionId> --server http://127.0.0.1:8787 --reason "operator" [--json]',
      "omega realtime replay <sessionId> --server http://127.0.0.1:8787 [--json]",
      "omega realtime close <sessionId> --server http://127.0.0.1:8787 [--reason done] [--json]"
    ]
  },
  {
    family: "runtime-session",
    lines: [
      "omega runtime-session list --server http://127.0.0.1:8787 [--full] [--session-id id] [--status status] [--json]",
      "omega runtime-session get <sessionId|recordId> --server http://127.0.0.1:8787 [--json]"
    ]
  },
  {
    family: "worker-runtime",
    lines: [
      'omega worker-runtime admit --contract runtime.json --task "..." [--worker-control-answer "..."] [--require-control-answer] [--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787] [--adapter-store .omega/delegated-worker-adapters.json] [--session-out session.json] [--eval-out eval.json] [--adapter-out adapter.json] [--out admission.json] [--check] [--json]',
      "omega worker-runtime admission-save admission.json (--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787) [--adapter-store .omega/delegated-worker-adapters.json] [--json]",
      "omega worker-runtime admission-list (--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787) [--ready] [--control-ready] [--role implementer] [--capability code_edit] [--json]",
      "omega worker-runtime admission-get <record-id> (--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787) [--json]"
    ]
  },
  {
    family: "workers",
    lines: [
      "omega workers recovery-plan (--sessions .omega/delegated-work.json | --plan plan.json) [--mailbox-store .omega/agent-mailboxes.json] [--session-store .omega/worker-recovery-sessions.json] [--out plan.json] [--check] [--json]",
      "omega workers recovery-plan --server http://127.0.0.1:8787 [--session-id mailbox-session] [--limit 100] [--out plan.json] [--check] [--json]",
      "omega workers apply-recovery (--plan plan.json | --sessions .omega/delegated-work.json) --mailbox-store .omega/agent-mailboxes.json --session-store .omega/worker-recovery-sessions.json [--now 2026-06-02T01:00:00.000Z] [--out execution.json] [--save-record --record-store .omega/delegated-work.json] [--json]",
      "omega workers apply-recovery --server http://127.0.0.1:8787 --plan plan.json [--out execution.json] [--save-record --record-id id] [--json]"
    ]
  },
  {
    // `attribute` takes flags rather than subcommands, so no subcommand sweep could ever have
    // reached it — it was simply not in the reference at all.
    family: "attribute",
    lines: ["omega attribute --trace <trace.json> [--rollback <causeId>] [--json]"]
  },
  {
    // `gateway` and `provider` were absent from the reference ENTIRELY — not a missing subcommand
    // but a missing family, which is why a sweep that reads subcommands could not see them: both
    // families print only a bracketed synopsis (`<connect|approve|…>`), and the parser reads a
    // bracketed run as a value, so it had no command to look up. Copied verbatim from
    // `omega gateway --help`, which names four management subcommands.
    family: "gateway",
    lines: [
      "omega gateway --platform telegram --allow <userId> [--allow <userId>…]",
      "omega gateway <connect|approve|status|disconnect|unpair>   owner setup and pairing management",
      "omega gateway connect <platform> --bot-token <token> [--webhook-secret <secret>] [--verify-token <t>] [--phone-number-id <id>]",
      "omega gateway disconnect <platform>",
      "omega gateway approve <CODE> [--account <id>]",
      "omega gateway status",
      "omega gateway list",
      "omega gateway unpair <platform> <user-id>"
    ]
  },
  {
    // `omega providers` and `omega provider` are one dispatch (cli-main.ts:1082); the family's own
    // help prints the `provider` spelling, so the reference does too.
    family: "provider",
    lines: [
      "omega provider <list|catalog|add|edit|rotate|remove|default|capabilities|check>",
      "omega provider edit <accountId> [--label <name>] [--endpoint <id>]   change an account label or endpoint in place",
      "omega provider rotate <accountId> [--key-stdin]   check and replace an account's stored API key",
      "omega provider check <vendor>/<model> [--live]   the key a route binds; --live asks the vendor (active, refused or unreachable)",
      "omega provider add --openai-compatible <base-url> [--id <id>] [--auth-env NAME|--key-stdin|--keyless] [--header Name=Value|Name=env:VAR] [--discover] [--project] [--json]   a custom endpoint in ~/.omega/models.json",
      "omega provider discover <id> [--json]   list a custom provider's /models into ~/.omega/models.json",
      "omega provider remove <custom id> [--project] [--json]   remove a custom provider and its models, and without --project the key --key-stdin stored"
    ]
  },
  {
    // `gaia` is dispatched at cli-main.ts:1011 and the string "gaia" appeared nowhere in
    // `fullHelpText()` — a fourth family missing outright. It hid from the first version of the
    // family sweep too, because its one help line is written `usage: omega gaia run …` and the
    // parser only read lines that BEGAN `omega gaia `; `family-help-lexicon.ts` now drops that
    // label. Copied verbatim from `omega gaia --help`.
    family: "gaia",
    lines: [
      "omega gaia run --tasks <tasks.json> [--env <path>] [--model <provider:model>] [--gemini-model <id>] [--max <n>] [--json]",
      "omega gaia fetch --out <tasks.json> [--env <path>] [--max <n>]"
    ]
  },
  {
    // `omega account` parses no `--json` anywhere (account-command.ts), so these lines carry the
    // flags the family's own help carries and nothing more. A reference that invents a flag is
    // worse than one that omits a command.
    family: "account",
    lines: [
      "omega account login [--server URL] [--email you@example.com] [--code 123456]",
      "omega account login --password [--email you@example.com]",
      "omega account status",
      "omega account whoami",
      "omega account models",
      'omega account run "..."',
      "omega account watch <conversationId>",
      "omega account usage",
      "omega account org members [list]",
      "omega account org members invite EMAIL [--role owner|admin|member]",
      "omega account org members role ACCOUNT_ID ROLE --yes",
      "omega account org members remove ACCOUNT_ID --yes",
      "omega account logout"
    ]
  }
];

/** The supplement as reference lines, indented to match the rest of `fullHelpText()`. */
export function renderSupplementalFamilyReferences(indent = "  "): string {
  return SUPPLEMENTAL_FAMILY_REFERENCES.map((reference) =>
    reference.lines.map((line) => `${indent}${line}`).join("\n")
  ).join("\n\n");
}
