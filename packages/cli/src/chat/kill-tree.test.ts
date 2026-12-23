import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  collectProcessDescendants,
  collectProcessGroupMembers,
  governedShellCommandHint,
  killGovernedShellTree,
  killOwnGroupChildrenNow,
  killProcessGroups,
  listGovernedShellChildren,
  parsePsProcessTable,
  selectGovernedShellChildren,
  withKilledProcesses,
  type PsProcessRow
} from "./kill-tree.js";

const ROOT = 100;

/** A realistic table: this process, a detached shell child + its grandchild, an MCP stdio server (in
 *  OUR group), a background lane's detached child, and an unrelated process. */
const TABLE: readonly PsProcessRow[] = [
  { pid: ROOT, pgid: ROOT, ppid: 1, command: "node omega chat" },
  { pid: 201, pgid: 201, ppid: ROOT, command: "bash -lc pnpm test --filter core" }, // active turn's shell
  { pid: 202, pgid: 201, ppid: 201, command: "node vitest-worker" }, // its grandchild (same group)
  { pid: 203, pgid: 203, ppid: 202, command: "sleep 60" }, // setsid descendant: escaped into a new group
  { pid: 301, pgid: ROOT, ppid: ROOT, command: "npx -y mcp-server-notion" }, // MCP stdio: NOT detached
  { pid: 401, pgid: 401, ppid: ROOT, command: "bash -lc python lane-script.py" }, // background lane's child
  { pid: 999, pgid: 999, ppid: 1, command: "totally-unrelated-daemon" }
];

describe("parsePsProcessTable", () => {
  it("parses padded ps output, keeping spaces inside the command", () => {
    const rows = parsePsProcessTable(
      "  100   100     1 node omega chat\n" +
      "  201   201   100 bash -lc pnpm test --filter core\n" +
      "garbage line without numbers\n" +
      "   \n"
    );
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({ pid: 201, pgid: 201, ppid: 100, command: "bash -lc pnpm test --filter core" });
  });
});

describe("selectGovernedShellChildren", () => {
  it("selects only DETACHED direct children (own group leaders) — MCP stdio, grandchildren, strangers excluded", () => {
    const picked = selectGovernedShellChildren(TABLE, { rootPid: ROOT });
    expect(picked.map((p) => p.pid).sort()).toEqual([201, 401]);
  });

  it("with command hints, only the ACTIVE turn's children match — a lane's identical spawn shape survives", () => {
    const picked = selectGovernedShellChildren(TABLE, {
      rootPid: ROOT,
      commandHints: ["pnpm test --filter core"]
    });
    expect(picked.map((p) => p.pid)).toEqual([201]);
  });

  it("empty-string hints are ignored (never match everything)", () => {
    const picked = selectGovernedShellChildren(TABLE, { rootPid: ROOT, commandHints: [""] });
    expect(picked.map((p) => p.pid).sort()).toEqual([201, 401]); // falls back to the no-hint selection
  });

  it("short hints only match the canonical spawn shapes, not arbitrary substrings", () => {
    const rows: readonly PsProcessRow[] = [
      { pid: 7, pgid: 7, ppid: ROOT, command: "bash -lc ls" },
      { pid: 8, pgid: 8, ppid: ROOT, command: "tools-runner --ls-like" } // contains "ls" but is not our spawn
    ];
    const picked = selectGovernedShellChildren(rows, { rootPid: ROOT, commandHints: ["ls"] });
    expect(picked.map((p) => p.pid)).toEqual([7]);
  });
});

describe("governedShellCommandHint", () => {
  it("shell → its command string; terminal_exec → command + argv", () => {
    expect(governedShellCommandHint("shell", { command: "pnpm test" })).toBe("pnpm test");
    expect(governedShellCommandHint("terminal_exec", { command: "git", args: ["status", "-sb"] })).toBe("git status -sb");
  });
  it("accepts JSON-string arguments too", () => {
    expect(governedShellCommandHint("shell", '{"command":"sleep 30"}')).toBe("sleep 30");
  });
  it("non-shell tools and malformed args yield no hint", () => {
    expect(governedShellCommandHint("file_read", { path: "a.ts" })).toBeUndefined();
    expect(governedShellCommandHint("shell", { command: "  " })).toBeUndefined();
    expect(governedShellCommandHint("shell", "not-json")).toBeUndefined();
    expect(governedShellCommandHint("shell", undefined)).toBeUndefined();
  });
});

describe("collectProcessGroupMembers", () => {
  it("returns the leader plus every same-group pid; a leader missing from the table still counts", () => {
    expect(collectProcessGroupMembers(TABLE, [201]).sort()).toEqual([201, 202]);
    expect(collectProcessGroupMembers([], [55])).toEqual([55]);
  });
});

describe("collectProcessDescendants", () => {
  it("walks transitive children across process-group boundaries", () => {
    expect(collectProcessDescendants(TABLE, [201]).sort()).toEqual([202, 203]);
    expect(collectProcessDescendants(TABLE, [401])).toEqual([]);
  });
});

/** A fake signal fabric: tracks live pids, records every signal, TERM kills unless the pid resists. */
function fakeSignals(livePids: readonly number[], opts: { readonly resistTerm?: readonly number[] } = {}) {
  const live = new Set(livePids);
  const resist = new Set(opts.resistTerm ?? []);
  const sent: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
  const kill = (pid: number, signal: NodeJS.Signals | 0): void => {
    const targets = pid < 0 ? [...live].filter((p) => groupOf(p) === -pid) : [pid];
    if (signal === 0) {
      if (!live.has(pid)) {
        throw new Error("ESRCH");
      }
      return;
    }
    sent.push({ pid, signal });
    if (targets.length === 0 || (pid > 0 && !live.has(pid))) {
      throw new Error("ESRCH");
    }
    for (const target of targets) {
      if (signal === "SIGKILL" || (signal === "SIGTERM" && !resist.has(target))) {
        live.delete(target);
      }
    }
  };
  const groupOf = (pid: number): number => {
    const row = TABLE.find((r) => r.pid === pid);
    return row?.pgid ?? pid;
  };
  return { live, sent, kill };
}

const instantSleep = (): Promise<void> => Promise.resolve();

describe("killProcessGroups", () => {
  it("SIGTERM kills the group; no escalation; killedProcesses counts the members alive at TERM time", async () => {
    const fabric = fakeSignals([201, 202]);
    const result = await killProcessGroups([201], TABLE, { kill: fabric.kill, sleep: instantSleep });
    expect(result).toEqual({ targetedGroups: 1, killedProcesses: 2, escalatedGroups: 0 });
    expect(fabric.sent.filter((s) => s.signal === "SIGKILL")).toHaveLength(0);
    expect(fabric.live.size).toBe(0);
  });

  it("a TERM-resisting group is escalated to SIGKILL after the grace period", async () => {
    const fabric = fakeSignals([201, 202], { resistTerm: [202] });
    const result = await killProcessGroups([201], TABLE, { kill: fabric.kill, sleep: instantSleep });
    expect(result.killedProcesses).toBe(2);
    expect(result.escalatedGroups).toBe(1);
    expect(fabric.sent.some((s) => s.signal === "SIGKILL")).toBe(true);
    expect(fabric.live.size).toBe(0); // SIGKILL is uncatchable — the straggler is gone
  });

  it("an already-dead target kills nothing and sends no signals beyond the aliveness probes", async () => {
    const fabric = fakeSignals([]); // nothing alive
    const result = await killProcessGroups([201], TABLE, { kill: fabric.kill, sleep: instantSleep });
    expect(result).toEqual({ targetedGroups: 1, killedProcesses: 0, escalatedGroups: 0 });
    expect(fabric.sent).toHaveLength(0);
  });
});

describe("killGovernedShellTree", () => {
  it("kills exactly the hinted turn's tree — the lane's child is untouched", async () => {
    const fabric = fakeSignals([201, 202, 401]);
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: ["pnpm test --filter core"],
      io: { listProcessTable: () => TABLE, kill: fabric.kill, sleep: instantSleep }
    });
    expect(result.killedProcesses).toBe(2);
    expect(fabric.live.has(401)).toBe(true); // the background lane kept its process
  });

  it("kills a setsid descendant outside the selected shell's process group", async () => {
    const fabric = fakeSignals([201, 202, 203, 401]);
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: ["pnpm test --filter core"],
      io: { listProcessTable: () => TABLE, kill: fabric.kill, sleep: instantSleep }
    });
    expect(result.killedProcesses).toBe(3);
    expect(fabric.sent).toContainEqual({ pid: 203, signal: "SIGTERM" });
    expect(fabric.live.has(203)).toBe(false);
    expect(fabric.live.has(401)).toBe(true); // the background lane kept its process
  });

  it("awaits an async process-table read before selecting the active command", async () => {
    const fabric = fakeSignals([201, 202, 401]);
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: ["pnpm test --filter core"],
      io: { listProcessTable: async () => TABLE, kill: fabric.kill, sleep: instantSleep }
    });
    expect(result.killedProcesses).toBe(2);
    expect(fabric.live.has(401)).toBe(true);
  });

  it("has sent SIGTERM when it returns if the process table is read at once", async () => {
    const fabric = fakeSignals([201, 202, 401]);
    const result = killGovernedShellTree({
      rootPid: ROOT,
      commandHints: ["pnpm test --filter core"],
      io: { listProcessTable: () => TABLE, kill: fabric.kill, sleep: instantSleep }
    });
    expect(fabric.sent.some(({ signal }) => signal === "SIGTERM")).toBe(true);
    expect((await result).killedProcesses).toBe(2);
  });

  it("no hints ⇒ zero result and NO signals sent (never guess at targets)", async () => {
    const fabric = fakeSignals([201, 202, 401]);
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: [],
      io: { listProcessTable: () => TABLE, kill: fabric.kill, sleep: instantSleep }
    });
    expect(result).toEqual({ targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 });
    expect(fabric.sent).toHaveLength(0);
  });

  it("hints that match nothing ⇒ zero result", async () => {
    const fabric = fakeSignals([201, 202]);
    const result = await killGovernedShellTree({
      rootPid: ROOT,
      commandHints: ["some other command"],
      io: { listProcessTable: () => TABLE, kill: fabric.kill, sleep: instantSleep }
    });
    expect(result.targetedGroups).toBe(0);
    expect(fabric.sent).toHaveLength(0);
  });
});

describe("withKilledProcesses (salvage line stays true)", () => {
  it("inserts the killed segment right after the interrupt prefix", () => {
    expect(
      withKilledProcesses("⊘ interrupted — kept 1 finished tool result · your next message steers from here.", 2)
    ).toBe("⊘ interrupted — killed 2 processes · kept 1 finished tool result · your next message steers from here.");
  });
  it("singularizes and leaves a zero-kill line untouched", () => {
    expect(withKilledProcesses("⊘ interrupted — your next message steers from here.", 1)).toContain("killed 1 process ·");
    const untouched = "⊘ interrupted — your next message steers from here.";
    expect(withKilledProcesses(untouched, 0)).toBe(untouched);
  });
});

describe("killOwnGroupChildrenNow", () => {
  it("kills the servers in this process's group with what they started, and nothing else", () => {
    const row = (pid: number, ppid: number, pgid: number): PsProcessRow => ({ pid, ppid, pgid, command: `p${pid}` });
    const table = [
      row(100, 50, 50), // this process, started by a script that leads the group
      row(110, 100, 50), // an MCP server
      row(111, 110, 50), // what it started
      row(112, 111, 112), // and that one's child, in a group of its own
      row(120, 100, 120), // a tool's command, or a background update
      row(130, 50, 50), // the script's other child, for example a second bot
      row(131, 130, 50) // that bot's server
    ];
    const killed: Array<[number, string | number]> = [];
    killOwnGroupChildrenNow(100, { listProcessTable: () => table, kill: (pid, signal) => { killed.push([pid, signal]); } });
    expect(killed.sort(([a], [b]) => a - b)).toEqual([[110, "SIGKILL"], [111, "SIGKILL"], [112, "SIGKILL"]]);
    killOwnGroupChildrenNow(999, { listProcessTable: () => table, kill: () => { throw new Error("nothing to kill"); } });
  });
});

describe("real-process integration (darwin/linux)", () => {
  it.skipIf(process.platform === "win32")(
    "kills a real detached child the way the sandbox spawns them",
    async () => {
      const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
      expect(child.pid).toBeGreaterThan(0);
      child.unref();
      // The real ps table must show it as a governed-shaped child of this process.
      await new Promise((resolve) => setTimeout(resolve, 150)); // let ps see it
      const listed = listGovernedShellChildren({ rootPid: process.pid });
      expect(listed.some((row) => row.pid === child.pid)).toBe(true);

      const result = await killGovernedShellTree({
        rootPid: process.pid,
        commandHints: ["sleep 300"],
        io: { graceMs: 200 }
      });
      expect(result.killedProcesses).toBeGreaterThanOrEqual(1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(() => process.kill(child.pid!, 0)).toThrow(); // actually dead
    },
    15_000
  );
});
