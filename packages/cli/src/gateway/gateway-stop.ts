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
/** How long a second signal waits for the MCP servers to save and exit: a little more than the 4 s a closed one gets. */
const GATEWAY_STOP_SERVERS_MS = 4_200;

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
      if (commandOwnsProcess())
        setTimeout(() => {
          killOwnGroupChildrenNow();
          process.exit();
        }, GATEWAY_STOP_EXIT_MS).unref();
      const second = createSecondSignal(GATEWAY_STOP_SERVERS_MS + 1_000);
      second.stopping();
      // The whole stop counts as a command, so a second signal shortens it instead of ending the process at once:
      // a message left without an answer would keep its record, and would then be skipped at the next start.
      await second.command(async () => {
        void poller.stop();
        if (running > 0)
          print(
            `  · stopping: the message being answered has up to ${GATEWAY_STOP_TURN_MS / 1000} s to finish. Signal again to stop at once.\n`,
          );
        const cutOff = (await sessions.stop(GATEWAY_STOP_TURN_MS, second.now)) ? 1 : 0;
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
        if (!second.now.aborted) return;
        await new Promise((done) => {
          process.once("beforeExit", done); // nothing is left to wait for
          setTimeout(done, GATEWAY_STOP_SERVERS_MS).unref();
        });
        if (commandOwnsProcess()) killOwnGroupChildrenNow();
      });
    },
  };
}
