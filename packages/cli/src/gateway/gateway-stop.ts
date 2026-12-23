/**
 * What `omega gateway` does on SIGTERM and SIGINT: it stops polling, gives the turn being answered a short time to
 * finish, and says which messages were left without an answer.
 */
import type { GatewayBrain, TelegramPoller } from "@omega/gateway";
import { commandOwnsProcess } from "../bin-process.js";
import { killOwnGroupChildrenNow } from "../chat/kill-tree.js";
import { createSecondSignal } from "../second-signal.js";
import type { GatewaySessionBrain } from "./gateway-sessions.js";

/** How long the turn being answered may still run. With the time to send its reply, it fits the 10 s `docker stop` waits. */
export const GATEWAY_STOP_TURN_MS = 5_000;
/** How long a reply already on its way to Telegram may still take. */
export const GATEWAY_STOP_SEND_MS = 2_000;
/** When a stopping bot exits whatever is still open, such as a session waiting for an MCP server that never answers. */
const GATEWAY_STOP_EXIT_MS = 9_000;
/** When a second signal ends the bot at the latest: a little more than the 4 s its closed MCP servers get to save and exit. */
const GATEWAY_STOP_SECOND_MS = 4_700;

export interface GatewayStop {
  /** The session brain, except that a message a stop left without an answer stays open: nothing is sent for it, and the poller does not confirm it to Telegram. */
  readonly brain: GatewayBrain;
  stop(poller: TelegramPoller, print: (line: string) => void): Promise<void>;
}

export function createGatewayStop(sessions: GatewaySessionBrain): GatewayStop {
  let stopping = false;
  let running = 0;
  let unanswered = 0;
  const brain: GatewayBrain = {
    ...sessions.brain,
    async runTurn(input) {
      running += 1;
      try {
        return await sessions.brain.runTurn(input);
      } catch (error) {
        if (!stopping) throw error;
        unanswered += 1;
        return new Promise<string>(() => undefined);
      } finally {
        running -= 1;
      }
    },
  };
  return {
    brain,
    async stop(poller, print) {
      stopping = true;
      const began = performance.now();
      // Runs before the process is ended with work still open. A message without an answer must not keep its record.
      const leave = (): void => {
        poller.abandon?.();
        if (commandOwnsProcess()) killOwnGroupChildrenNow();
      };
      const second = createSecondSignal(GATEWAY_STOP_SECOND_MS, leave);
      second.stopping(); // the caller removes its handlers only after this, so a signal in between is not lost
      // The whole stop counts as a command, so a second signal shortens it instead of ending the process at once:
      // a message left without an answer would keep its record, and would then be skipped at the next start.
      await second.command(async () => {
        void poller.stop();
        if (running > 0)
          print(
            `  · stopping: the message being answered has up to ${GATEWAY_STOP_TURN_MS / 1000} s to finish. Signal again to stop at once.\n`,
          );
        const cutOff = (await sessions.stop(GATEWAY_STOP_TURN_MS, second.now)) ? 1 : 0;
        // Set only now: when the process could not run for a while, this timer would be due together with the turn's.
        if (commandOwnsProcess() && !second.now.aborted)
          setTimeout(
            () => {
              leave();
              process.exit();
            },
            GATEWAY_STOP_EXIT_MS - Math.min(performance.now() - began, GATEWAY_STOP_TURN_MS),
          ).unref();
        await new Promise(setImmediate); // every message left without an answer is counted now
        // Those never settle, so there is something to wait for only when a reply is still on its way.
        const sending = (await poller.stop()) > unanswered && !second.now.aborted;
        const unsettled = await poller.stop(sending ? GATEWAY_STOP_SEND_MS : 0);
        const left = [
          [cutOff, "cut off"],
          [unanswered - cutOff, "not run"],
          [unsettled - unanswered, "answered but not delivered"],
        ] as const;
        const parts = left
          .filter(([count]) => count > 0)
          .map(([count, what]) => `${count} ${what}`);
        if (parts.length > 0) print(`  ✗ messages left without a reply: ${parts.join(", ")}\n`);
        if (!commandOwnsProcess() && !second.now.aborted) return;
        // MCP servers may still be saving. Until nothing is left to wait for, a second signal does not leave them behind.
        const closed = second.command(
          () => new Promise<void>((done) => process.once("beforeExit", () => done())),
        );
        if (second.now.aborted) await closed;
      });
    },
  };
}
