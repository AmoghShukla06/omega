/**
 * What `omega gateway` does on SIGTERM and SIGINT: it stops polling, gives the turn being answered a short time to
 * finish, and says which messages were left without an answer.
 */
import type { GatewayBrain, TelegramPoller } from "@omega/gateway";
import type { GatewaySessionBrain } from "./gateway-sessions.js";

/** How long the turn being answered may still run. With the time to send its reply, it fits the 10 s `docker stop` waits. */
export const GATEWAY_STOP_TURN_MS = 5_000;
/** How long a reply already on its way to Telegram may still take. */
export const GATEWAY_STOP_SEND_MS = 2_000;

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
      void poller.stop();
      if (running > 0)
        print(
          `  · stopping: the message being answered has up to ${GATEWAY_STOP_TURN_MS / 1000} s to finish. Signal again to stop at once and lose that message.\n`,
        );
      const cutOff = (await sessions.stop(GATEWAY_STOP_TURN_MS)) ? 1 : 0;
      const unsettled = await poller.stop(GATEWAY_STOP_SEND_MS);
      const left = [
        [cutOff, "cut off"],
        [unanswered - cutOff, "not run"],
        [unsettled - unanswered, "answered but not delivered"],
      ] as const;
      const parts = left.filter(([count]) => count > 0).map(([count, what]) => `${count} ${what}`);
      if (parts.length > 0) print(`  ✗ messages left without a reply: ${parts.join(", ")}\n`);
    },
  };
}
