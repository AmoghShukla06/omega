import { describe, expect, it } from "vitest";
import { createOrchestrationRunRegistry } from "./orchestration-script-registry.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";

function slash(env: NodeJS.ProcessEnv, enabled: boolean) {
  let output = "";
  const commands = createOrchestrationScriptSlashCommands({
    io: {
      env,
      stdout: {
        write: (chunk: string) => {
          output += chunk;
          return true;
        },
      },
    } as never,
    json: false,
    workspaceRoot: "/tmp/omega-ref1156-no-runs",
    getRuns: () => (enabled ? createOrchestrationRunRegistry() : undefined),
    now: () => 5_000,
  });
  const command = commands.find((candidate) => candidate.name === "/scripts");
  if (command === undefined) throw new Error("/scripts is not registered");
  return {
    run: async (line: string) => {
      output = "";
      await command.run(line, {});
      return output;
    },
  };
}

describe("/scripts launch-scoped affordances", () => {
  it("prints the enabled confirmation and next step for plain /scripts on", async () => {
    const s = slash({}, true);
    await expect(s.run("/scripts on")).resolves.toBe(
      "Code scripts are on: each runs in a sandbox with the network off, after you approve its card (full-access skips the card).\n" +
        'Next: ask for an exact answer, such as "What is the sum of the first 20 primes? Use code."\n',
    );
  });

  it("explains the restart command when /scripts on is requested while scripts are off", async () => {
    const s = slash({}, false);
    await expect(s.run("/scripts on")).resolves.toBe(
      "Code scripts are off in this chat. To turn them on, /exit and run omega chat --orchestration-scripts.\n",
    );
  });

  it("names the environment off switch when it outranks /scripts on", async () => {
    const s = slash({ OMEGA_ORCHESTRATION_SCRIPTS: "0" }, false);
    await expect(s.run("/scripts on")).resolves.toBe(
      "Code scripts are off: OMEGA_ORCHESTRATION_SCRIPTS=0 is set in the environment, and it outranks --orchestration-scripts.\n" +
        "To turn them on, /exit, unset OMEGA_ORCHESTRATION_SCRIPTS (or set OMEGA_ORCHESTRATION_SCRIPTS=1) and start omega chat again.\n",
    );
  });

  it("refuses extra operands to /scripts on as unexpected, with the usage that names on (text and JSON)", async () => {
    const s = slash({}, true);
    await expect(s.run("/scripts on extra")).resolves.toBe(
      "Usage: /scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]\n",
    );
    expect(JSON.parse(await s.run("/scripts on extra --json")).scripts).toEqual({
      ok: false,
      reason: "unexpected-arguments",
      error: "Usage: /scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]",
      usage: "/scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]",
    });
  });

  it("returns the launch-scoped /scripts on result in JSON", async () => {
    const enabled = JSON.parse(await slash({}, true).run("/scripts on --json"));
    const disabled = JSON.parse(await slash({}, false).run("/scripts on --json"));
    const envOff = JSON.parse(
      await slash({ OMEGA_ORCHESTRATION_SCRIPTS: "0" }, false).run("/scripts on --json"),
    );
    expect(enabled).toMatchObject({ scripts: { ok: true, action: "on", enabled: true } });
    expect(disabled).toMatchObject({ scripts: { ok: true, action: "on", enabled: false } });
    expect(envOff).toMatchObject({ scripts: { ok: true, action: "on", enabled: false } });
  });

  it("opens text /scripts list with a status line before its empty-workspace result", async () => {
    await expect(slash({}, true).run("/scripts list")).resolves.toBe(
      "Code scripts are on in this chat: each runs in a sandbox with the network off, after you approve its card (full-access skips the card).\n" +
        "No orchestration script runs in this workspace.\n",
    );
    await expect(slash({}, false).run("/scripts list")).resolves.toBe(
      "Code scripts are off in this chat. To turn them on, /exit and run omega chat --orchestration-scripts.\n" +
        "No orchestration script runs in this workspace.\n",
    );
  });

  it("advertises on in usage and the palette summary", async () => {
    const { ORCHESTRATION_SCRIPTS_USAGE } = await import("./orchestration-script-slash.js");
    expect(ORCHESTRATION_SCRIPTS_USAGE).toBe(
      "/scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]",
    );
    expect(
      (await import("./orchestration-script-slash.js")).createOrchestrationScriptSlashCommands({
        io: { env: {}, stdout: { write: () => true } } as never,
        json: false,
        workspaceRoot: "/tmp/omega-ref1156-no-runs",
        getRuns: () => undefined,
      })[0]?.summary,
    ).toBe(
      "code scripts: on, list, inspect or cancel runs — /scripts [on|list|inspect <runId|row number|last>|cancel <runId>]",
    );
  });
});
