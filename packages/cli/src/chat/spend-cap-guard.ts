/**
 * GATE-CMP-018 — refuse the hard pre-inference spend caps on the chat surfaces, which cannot honor
 * them.
 *
 * `--spend-max-usd` / `--spend-max-tokens` (and the rest of the `--spend-*` family) configure the
 * blocking pre-inference ledger built by `codeWorkerSpendBudget`
 * (`code-worker-chat-runtime.ts`), reached only through `omega code-worker`. They sat in the chat
 * launch allowlist (`chat-command/tui-routing.ts`) so `omega chat --spend-max-usd 5` launched
 * clean — and no chat surface ever read them. An operator who capped a hard ceiling got no
 * ceiling and no word about it: measured, the model call fired and the system transcript was
 * empty. That is the same class as GATE-CMP-008 and the approvals floor — a guard that can be
 * configured and never fires.
 *
 * WHY REFUSE RATHER THAN WIRE. Wiring was probed, not assumed. Handing `spendBudget` to the chat
 * assembly (plus a caller-supplied budgeted provider around the workflow entry provider) makes the
 * FIRST turn die with an internal string in the user's transcript:
 *
 *     Message failed: Hard spend budgets with cognitive/verifier model paths require a
 *     caller-supplied shared budgeted provider.
 *
 * `runtime.ts` fails closed whenever a hard budget meets a rich organ stack (context manager,
 * tool forge, foraging, adversarial verifier) or a tool owning a nested model provider — all of
 * which chat builds by default — unless the ledger is threaded through every one of those model
 * paths AND survives mid-session provider rebinding (`getProvider: () => activeProvider`). That is
 * a multi-seam project, not a defect fix, and a partial wiring would reproduce exactly the failure
 * this program keeps rejecting: a cap that engages on one dimension or one surface and is inert on
 * its twin. Refusing is total and testable; the operator is told, in the same breath, where the
 * flag DOES work.
 *
 * MATCHED BY FAMILY PREFIX, NOT BY NAME. Enumerating the three names in the defect row would let
 * `--spend-input-per-million-usd` and anything added later walk through. Matched in BOTH argv
 * encodings (`--spend-max-usd 5` and `--spend-max-usd=5`) — a backstop that saw only the
 * space-separated form would be a door standing open beside a locked one.
 *
 * ROUND 4 — the encoding note above has changed on the OTHER side of the redirection. When this was
 * written the `=` form was invisible to every consumer (`valueAfter` resolves with
 * `args.indexOf(flag)`), so the command this refusal points at silently ignored it too: measured,
 * `omega code-worker … --spend-max-tokens 11` blocked and `--spend-max-tokens=11` built no ledger
 * and ran unbounded. `code-worker-spend-argv.ts` now normalizes the family there, so BOTH encodings
 * are honored where the message sends the operator and refused here. This guard is unchanged: it
 * matches the prefix, which strictly contains every encoding any consumer can read.
 *
 * WHAT THIS GUARD CANNOT SEE, stated rather than left to be discovered. It reads argv tokens and
 * nothing else. Verified at this pin that argv is the ONLY route a spend policy can take into a
 * chat launch: `codeWorkerSpendBudget` reads no environment variable; `augmentArgsWithConfig`
 * (chat/config.ts) emits a CLOSED set of flags from a saved `chat.config.json` and none of them is
 * a `--spend-*`; and `resolveContinueSessionArgs` only ever appends `--session <id>`, so a resumed
 * session cannot smuggle one past a check placed above it. If a later change gives a spend policy
 * an env or config route, this guard will not see it and the silent-acceptance defect returns by
 * that door.
 */

/** Every `--spend-*` launch flag belongs to the code-worker ledger; chat honors none of them. */
const CHAT_UNSUPPORTED_SPEND_FLAG_PREFIX = "--spend-";

/**
 * The invocation that DOES read these flags, named in the refusal so the operator is not left
 * guessing. Verified against the real argv contract rather than assumed: `codeWorkerCommand` routes
 * on `args[0]`, and `chat` (aliases `run`/`ask`/`prototype`) is the subcommand whose `rest` is handed
 * to `runCodeWorkerChatRuntime`, where `codeWorkerSpendBudget` reads them — so the bare
 * `omega code-worker "<task>"` shape would not parse at all.
 */
export const CHAT_SPEND_CAP_HOST_COMMAND = "omega code-worker chat --task";

/**
 * The `--spend-*` flags present in `args`, in either encoding, de-duplicated and in argv order.
 *
 * Scans EVERY token, including tokens after a `--` separator: `hasFlag`/`valueAfter` and the
 * code-worker's own `numberArg` all reach past a separator too (`indexOf`/`includes` over the whole
 * array), so stopping at one would let `-- --spend-max-usd 5` read as configured-and-honored to a
 * parser while reading as not-present to this guard. A positional prompt is unaffected: an argv
 * token only matches when the token ITSELF begins `--spend-`, which a quoted sentence does not.
 */
export function unsupportedChatSpendFlags(args: readonly string[]): string[] {
  const found: string[] = [];
  for (const token of args) {
    if (!token.startsWith(CHAT_UNSUPPORTED_SPEND_FLAG_PREFIX)) continue;
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    // An empty suffix is malformed, but still needs refusal: line mode has no later flag guard.
    if (!found.includes(flag)) found.push(flag);
  }
  return found;
}

/**
 * The refusal an operator reads. Names the flags refused, the command that honors them, and the
 * chat-native budgets that DO work on this surface, so the message is a redirection rather than a
 * dead end.
 */
export function formatUnsupportedChatSpendFlagError(flags: readonly string[]): string {
  const one = flags.length === 1;
  const plural = one ? "flag" : "flags";
  // Agreement, not decoration: singular printed "The --spend-* flag configure …", and a refusal an
  // operator has to re-read is a refusal they trust less.
  const verb = one ? "configures" : "configure";
  return [
    "",
    `omega chat does not honor ${flags.join(", ")}.`,
    "",
    `The --spend-* ${plural} ${verb} the pre-inference spend ledger that only the code-worker`,
    "runtime builds — blocking by default, advisory with --spend-warn. Chat accepted them and read",
    "none of them, so a ceiling set here never fired.",
    "",
    "  Where they work:",
    `    ${CHAT_SPEND_CAP_HOST_COMMAND} "<task>" --spend-max-usd 5`,
    `    ${CHAT_SPEND_CAP_HOST_COMMAND} "<task>" --spend-max-tokens 100000`,
    "",
    "  Chat's own session budgets (they warn; past them no further member of a society route or task-tree team starts, never the lead's turn; delegate_to_society, plan_task_tree and wide_research are counted but not stopped):",
    "    omega chat --cost-budget-usd 5",
    "    omega chat --token-budget 100000",
    "",
    "Refused rather than accepted: a spend cap this surface cannot enforce is more dangerous",
    "accepted in silence than rejected out loud.",
    "",
  ].join("\n");
}

/**
 * The refusal as a thrown error, for surfaces that build a controller directly (the gateway's
 * `createChatTurnRunner`, embedding callers) and never pass through `chatCommand`'s launch
 * validation. Fail closed: these callers get an exception rather than a session that quietly
 * ignores the ceiling they configured.
 */
export function assertChatSpendCapsUnset(args: readonly string[]): void {
  const flags = unsupportedChatSpendFlags(args);
  if (flags.length === 0) return;
  throw new Error(
    `omega chat does not honor ${flags.join(", ")}: the pre-inference spend ledger they ` +
      `configure is built only by \`${CHAT_SPEND_CAP_HOST_COMMAND} "<task>"\`. Use ` +
      "--cost-budget-usd / --token-budget for this surface's session budgets, which warn and, past them, start no further member of a society route " +
      "or task-tree team, never stopping the lead's turn (delegate_to_society, plan_task_tree and wide_research are counted but not stopped).",
  );
}
