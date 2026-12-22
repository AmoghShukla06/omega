/**
 * `omega swarm pools <spec.json> --swarm <hub-url> --swarm-id <id>`: keep a swarm's worker pools sized
 * to its queue. Each pass reads the hub's demand, places it on the spec's `pools` by `requires`
 * labels, replaces workers that died, and starts or stops workers through each pool's driver; a
 * worker holding work is never stopped to scale down, and workers an earlier run left are taken
 * over. The swarm bearer comes from
 * `OMEGA_SWARM_TOKEN` (or `--token-env NAME`) and is only ever handed on by env name. A `byo` pool
 * starts nothing; its `omega worker --swarm` line is printed once for the operator to run anywhere.
 */
import { readFile } from "node:fs/promises";
import {
  SWARM_POOL_TOKEN_ENV,
  createSwarmPoolReconciler,
  createSwarmWorkerPool,
  parseSwarmPools,
  resolveSwarmPoolDriver,
  swarmWorkerCommand,
  type SwarmPoolDriver,
  type SwarmPoolReconcilerReport,
  type SwarmPressure,
} from "@omega/core";

const USAGE =
  "Usage: omega swarm pools <spec.json> --swarm <hub-url> --swarm-id <id> [--token-env OMEGA_SWARM_TOKEN] [--interval-ms 5000] [--once] [--json]\n";
const DEFAULT_INTERVAL_MS = 5_000;

export interface SwarmCommandDeps {
  readonly fetch?: typeof fetch;
  readonly write?: (text: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  /** Drivers by pool id or driver name, in place of the built-in ones. */
  readonly drivers?: Readonly<Record<string, SwarmPoolDriver>>;
  /** Resolves when a long-running loop should stop. Default: SIGINT or SIGTERM. */
  readonly stopped?: Promise<void>;
}

export async function swarmCommand(
  args: readonly string[],
  deps: SwarmCommandDeps = {},
): Promise<number> {
  const write = deps.write ?? ((text: string) => void process.stdout.write(text));
  if (args[0] !== "pools" || args.includes("--help") || args[1] === undefined) {
    write(USAGE);
    return args[0] === "help" || args.includes("--help") ? 0 : 2;
  }
  const env = deps.env ?? process.env;
  const json = args.includes("--json");
  try {
    const spec = JSON.parse(await readFile(args[1], "utf8")) as Record<string, unknown>;
    const swarmUrl = (flag(args, "--swarm") ?? text(spec.swarm) ?? "").replace(/\/+$/u, "");
    const swarmId = flag(args, "--swarm-id") ?? text(spec.swarmId);
    const tokenEnv = flag(args, "--token-env") ?? SWARM_POOL_TOKEN_ENV;
    const token = env[tokenEnv];
    if (swarmUrl === "" || swarmId === undefined)
      throw new UsageError("Name the hub with --swarm and the swarm with --swarm-id.");
    if (token === undefined || token.trim() === "")
      throw new UsageError(`Set ${tokenEnv} to the swarm's bearer token.`);
    const intervalMs = Number(flag(args, "--interval-ms") ?? DEFAULT_INTERVAL_MS);
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 100)
      throw new UsageError("--interval-ms must be an integer of at least 100.");

    const context = {
      swarmUrl,
      swarmId,
      tokenEnv,
      ...(deps.drivers === undefined ? {} : { drivers: deps.drivers }),
    };
    const pools = parseSwarmPools(spec).map((pool) => {
      const driver = resolveSwarmPoolDriver(pool, context);
      if (driver === undefined) {
        write(
          `Pool ${pool.id} (byo) starts nothing. Run this on any machine you own, with ${tokenEnv} set:\n`,
        );
        write(`  ${swarmWorkerCommand({ ...context, slots: pool.slots, labels: pool.labels })}\n`);
      }
      return createSwarmWorkerPool({ pool, ...(driver === undefined ? {} : { driver }) });
    });
    const fetchImpl = deps.fetch ?? fetch;
    const reconciler = createSwarmPoolReconciler({
      pools,
      demand: async (): Promise<SwarmPressure> => {
        const response = await fetchImpl(
          `${swarmUrl}/swarm/v1/swarms/${encodeURIComponent(swarmId)}/demand`,
          {
            headers: { authorization: `Bearer ${token}` },
          },
        );
        if (!response.ok)
          throw new Error(`The hub answered ${response.status} for the swarm's demand.`);
        return (await response.json()) as SwarmPressure;
      },
    });
    const print = (report: SwarmPoolReconcilerReport): void =>
      write(json ? `${JSON.stringify(report)}\n` : describe(report));

    if (args.includes("--once")) {
      const report = await reconciler.reconcile();
      print(report);
      return report.pools.some((pool) => pool.actions.some((action) => action.outcome === "failed"))
        ? 1
        : 0;
    }
    reconciler.start(intervalMs, print, (error) =>
      write(`Pool pass failed: ${messageOf(error)}\n`),
    );
    await (deps.stopped ?? untilSignal());
    await reconciler.stop();
    for (const pool of pools)
      print({
        pools: [await pool.shutdown()],
        unplaced: { queued: 0, leased: 0 },
        skippedOverlap: false,
      });
    return 0;
  } catch (error) {
    write(`omega swarm pools: ${messageOf(error)}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}

function describe(report: SwarmPoolReconcilerReport): string {
  if (report.skippedOverlap) return "";
  const lines = report.pools.map((pool) => {
    const failed = pool.actions.filter((action) => action.outcome === "failed");
    return (
      `${pool.poolId} (${pool.driver}): ${pool.queued} queued, ${pool.leased} leased, ${pool.current}/${pool.desired} workers` +
      failed
        .map(
          (action) =>
            `\n  ${action.action} ${action.workerId} failed: ${action.detail ?? "unknown error"}`,
        )
        .join("")
    );
  });
  const { queued, leased } = report.unplaced;
  if (queued + leased > 0)
    lines.push(`unplaced: ${queued} queued and ${leased} leased items match no pool's labels`);
  return `${lines.join("\n")}\n`;
}

class UsageError extends Error {}

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
