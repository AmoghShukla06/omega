/**
 * command-scope — each running backend slash command, `!cmd` quick shell and auto-compaction fold
 * gets its own output buffer, cancel signal and command-local state, attributed through every await.
 *
 * WHY. They all write through ONE capture io. They used to share one buffer ("sequential → safe to
 * reuse"), one `pendingTurnInput` on the composition context and one provider-rebound flag, but they
 * are not sequential: a `/cost` typed while `/delegate` runs, a `!cmd` beside a slash, or the 70%
 * compaction forecast in a turn's settle tail beside a `/setup wizard` question each reset or
 * cross-posted the other's output, or took or dropped the other's pending model turn. An
 * AsyncLocalStorage scope makes every write, every `getSignal()` and every pending turn belong to the
 * command whose async context it runs in.
 *
 * SETTLED IS FINAL. Once a command settles, its dispatcher posts what it printed and the scope is
 * closed: later writes from work the command started (and that inherits its async context) are
 * dropped, and a later approval raised from that context cannot re-post the finished command's output
 * as fresh progress.
 *
 * Writes outside any scope (the approval gate's line-mode diff card during a model turn) have no TUI
 * surface — the approval overlay shows the action — so they are dropped.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export interface CommandScope {
  /** The command's own cancel (Esc / Ctrl-C / /stop), handed to it through `getSignal()`. */
  readonly signal: AbortSignal;
  /** Progress hook: the latest line a long command printed becomes its HUD label. */
  readonly onWrite?: (chunk: string) => void;
  /** Printed but not yet posted. */
  readonly output: string[];
  /** Part of the output was already posted (before a question), so an empty remainder is not
   *  "the command printed nothing". */
  flushed: boolean;
  /** The dispatcher posted the output; the command is over and its scope closed. */
  settled: boolean;
  /** The model turn this command asked for (was one shared field on the composition context). */
  pendingTurnInput: string | undefined;
  /** `/retry --replace`: the pending turn re-asks the prompt row already at the end of history. */
  replaceLatestTurn?: boolean | undefined;
  /** This command rebound the live provider (was one shared flag). */
  providerRebound: boolean;
}

export function newCommandScope(signal: AbortSignal, onWrite?: (chunk: string) => void): CommandScope {
  return {
    signal,
    ...(onWrite !== undefined ? { onWrite } : {}),
    output: [],
    flushed: false,
    settled: false,
    pendingTurnInput: undefined,
    providerRebound: false,
  };
}

export interface CommandScopes {
  /** Run `fn` as the command owning `scope`: writes, signals and pending turns in it are its own. */
  run<T>(scope: CommandScope, fn: () => T): T;
  /** The scope of the command whose async context this is, if it is still running. */
  current(): CommandScope | undefined;
  /** A write lands in the running command's buffer; outside one (or after its settle) it is dropped. */
  write(value: string): void;
  /** Take (and clear) what the running command printed since the last take, before it asks a
   *  question. Undefined when there is nothing to post, or the command was stopped or is over. */
  takeBeforeQuestion(): string | undefined;
  /** The command settled: close its scope and return what it printed that was not yet posted. */
  settle(scope: CommandScope): string;
}

export function createCommandScopes(options: { readonly clean: (raw: string) => string }): CommandScopes {
  const storage = new AsyncLocalStorage<CommandScope>();
  const live = (): CommandScope | undefined => {
    const scope = storage.getStore();
    return scope === undefined || scope.settled ? undefined : scope;
  };
  const take = (scope: CommandScope): string => {
    const text = options.clean(scope.output.join(""));
    scope.output.length = 0;
    return text;
  };
  return {
    run: (scope, fn) => storage.run(scope, fn),
    current: live,
    write(value) {
      const scope = live();
      if (scope === undefined) return;
      scope.output.push(value);
      scope.onWrite?.(value);
    },
    takeBeforeQuestion() {
      const scope = live();
      if (scope === undefined || scope.signal.aborted) return undefined;
      const text = take(scope);
      if (text.length === 0) return undefined;
      scope.flushed = true;
      return text;
    },
    settle(scope) {
      const text = take(scope);
      scope.settled = true;
      return text;
    },
  };
}
