/**
 * Permission commands sent around messages while the chat starts, in every order: no tool call may run
 * with more than the screen said, neither when its message was sent nor after a later, stricter choice.
 *
 * The expected side does not use the code under test: `SCREEN` says by hand what each command means, and
 * the real approval gate is asked about a fixed set of tool calls under both states.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LocalSandbox } from "@omega/core";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "../approval-gate.js";
import { asBuiltInCall } from "../built-in-request.test-helper.js";
import {
  CHAT_PERMISSION_CYCLE,
  createChatOperatorState,
  type ChatOperatorState,
  type ChatPermissionMode,
} from "../operator-state.js";
import { resolvePermissionProfile } from "../permission-profiles.js";
import { readPermissionCommand } from "../session-permissions.js";
import { createStartupPermissions } from "./startup-permissions.js";
import { holdSlashCommand } from "./startup-hold.js";
import { createTuiTurnQueue, runNextTuiQueueItem } from "./turn-queue.js";

const home = mkdtempSync(path.join(tmpdir(), "omega-startup-permissions-"));
const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
writeFileSync(
  path.join(home, "permission-profiles.json"),
  JSON.stringify({
    profiles: { guarded: { mode: "auto-edit", tools: { deny: ["terminal_exec"] } } },
  }),
);
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

type Screen = Pick<ChatOperatorState, "permissionMode" | "browserAutonomy"> & {
  readonly profile?: string;
  readonly commands: readonly string[];
  readonly folders: readonly string[];
  readonly writable: readonly string[];
};
const mode =
  (permissionMode: ChatPermissionMode) =>
  (screen: Screen): Screen => ({ ...screen, permissionMode });
const profile =
  (name: string, permissionMode: ChatPermissionMode) =>
  (screen: Screen): Screen => ({ ...screen, permissionMode, profile: name });
/** What each command means to the user. */
const SCREEN: Readonly<Record<string, (screen: Screen) => Screen>> = {
  "/mode plan": mode("plan"),
  "/mode default": mode("default"),
  "/mode auto-edit": mode("auto-edit"),
  "/mode full-access": mode("full-access"),
  "/permission-mode readonly": mode("plan"),
  "/permission-profile use readonly": profile("readonly", "plan"),
  "/permission-profile readonly": profile("readonly", "plan"),
  "/permission-profile use full-access --json": profile("full-access", "full-access"),
  "/PERM-PROFILE full-access": profile("full-access", "full-access"),
  "/permission-profile full-access": profile("full-access", "full-access"),
  "/permission-profile guarded": profile("guarded", "auto-edit"),
  "/approve git push": (screen) => ({ ...screen, commands: ["git push"] }),
  "/approve clear": (screen) => ({ ...screen, commands: [] }),
  "/add-dir /shared": (screen) => ({ ...screen, folders: [path.resolve("/shared")] }),
  "/add-dir --write /shared": (screen) => ({ ...screen, writable: [path.resolve("/shared")] }),
  "/add-repo /shared": (screen) => ({ ...screen, writable: [path.resolve("/shared")] }),
  "/browser approve": (screen) => ({ ...screen, browserAutonomy: "approve" }),
  "/browser auto": (screen) => ({ ...screen, browserAutonomy: "auto" }),
};
/** The next mode of the cycle, starting from what the chat shows. */
const SHIFT_TAB = "/shift+tab";
/** Commands that allow more in one way and less in another. */
const MIXED = "/permission-profile guarded";

const CALLS = [
  { toolName: "file_write", arguments: { path: "a.txt", content: "x" } },
  { toolName: "terminal_exec", arguments: { command: "git push" } },
  { toolName: "terminal_exec", arguments: { command: "npm install x" } },
  { toolName: "browser_snapshot", arguments: {}, annotations: { readOnly: true } },
];
const sandbox = {
  root: home,
  readFile: () => Promise.resolve("before"),
} as unknown as LocalSandbox;
const answers = new Map<string, Promise<readonly string[]>>();
/** The tool calls that run without a question in this state, as names. */
function allowedIn(screen: Screen): Promise<readonly string[]> {
  const key = JSON.stringify(screen);
  const known = answers.get(key);
  if (known !== undefined) {
    return known;
  }
  const found =
    screen.profile === undefined ? undefined : resolvePermissionProfile(screen.profile, home, env);
  const approve = makeChatApproveTool(
    {
      env,
      confirm: () => Promise.resolve(false),
      getPermissionProfile: () => (found?.ok === true ? found.profile : undefined),
    },
    true,
    sandbox,
    false,
    () => screen.commands,
    undefined,
    undefined,
    () => screen.permissionMode,
    undefined,
    () => true,
    () => screen.browserAutonomy,
  );
  const answer = Promise.all(
    CALLS.map(async (call, index) => {
      const decision = await approve(
        asBuiltInCall({
          ...call,
          id: `call-${index}`,
          callId: `call-${index}`,
          reason: "requires approval",
        } as never),
      );
      return decision.approved ? [`${index}: ${JSON.stringify(call.arguments)}`] : [];
    }),
  ).then((names) => [
    ...names.flat(),
    ...screen.folders.map((folder) => `read ${folder}`),
    ...screen.writable.map((folder) => `write ${folder}`),
  ]);
  answers.set(key, answer);
  return answer;
}

const screenOf = (state: ChatOperatorState): Screen => ({
  permissionMode: state.permissionMode,
  browserAutonomy: state.browserAutonomy,
  ...(state.permissionProfile === undefined ? {} : { profile: state.permissionProfile }),
  commands: [...state.approvedCommandPrefixes],
  folders: [...state.extraReadDirs],
  writable: [...(state.extraWritableDirs ?? [])],
});

/** When the session's state exists and when it is ready: before the line with that index is sent. */
interface Cut {
  readonly attach: number;
  readonly ready: number;
}
interface ToolCall {
  readonly text: string;
  readonly state: Screen;
  /** The screens this call may use: at sending, and after each choice made once the chat was ready. */
  readonly sentOn: readonly Screen[];
  readonly newest: Screen;
}

/** Send `lines` (a line that starts with `/` is a command) to a chat that starts with `first`. */
function play(lines: readonly string[], first: ChatPermissionMode, cut: Cut) {
  const state = createChatOperatorState(undefined);
  state.permissionMode = first;
  const queue = createTuiTurnQueue();
  const said: string[] = [];
  const box: string[] = [];
  const calls: ToolCall[] = [];
  const permissions = createStartupPermissions(
    [],
    { workspaceRoot: home, env },
    () => queue,
    (text) => said.push(text),
    () => (text) => box.push(text),
  );
  let screen = screenOf(state);
  const sentOn = new Map<string, Screen[]>();
  let running: string | undefined;
  const callTool = (): void => {
    calls.push({
      text: running!,
      state: screenOf(state),
      sentOn: [...sentOn.get(running!)!],
      newest: screen,
    });
  };
  const drain = (): void => {
    runNextTuiQueueItem(queue, {
      isBusy: () => running !== undefined,
      echo: () => {},
      submit: (text) => {
        running = text;
        callTool();
      },
      slash: (line) => {
        expect(queue.claimDrained(line) && permissions.run(line), line).toBe(true);
      },
      shell: () => {},
    });
  };
  const live = (line: string): void => {
    for (const screens of sentOn.values()) {
      screens.push(screen);
    }
    // `/mode` and `/browser` of a ready chat do not pass the command queue (live-controller.ts).
    const target = /^\/mode (.+)$/u.exec(line)?.[1] as ChatPermissionMode | undefined;
    if (target !== undefined) {
      permissions.supersede(["mode"]);
      state.permissionMode = target;
    } else {
      permissions.typed(line);
      readPermissionCommand(line, state, { workspaceRoot: home, env })!.run(state, () => {});
    }
  };
  for (let index = 0; index <= lines.length; index += 1) {
    if (index === cut.attach) {
      permissions.attach({
        state,
        settings: {},
        setMode: (next) => {
          state.permissionMode = next;
        },
        setBrowser: (next) => {
          state.browserAutonomy = next;
        },
      });
    }
    if (index === cut.ready) {
      permissions.settle();
      drain();
    }
    const line = lines[index];
    if (line === undefined) {
      continue;
    }
    if (line.startsWith("/")) {
      const shown = index < cut.ready ? permissions.mode() : state.permissionMode;
      const next =
        CHAT_PERMISSION_CYCLE[
          (CHAT_PERMISSION_CYCLE.indexOf(shown) + 1) % CHAT_PERMISSION_CYCLE.length
        ]!;
      const sentLine = line === SHIFT_TAB ? `/mode ${next}` : line;
      screen = SCREEN[sentLine]?.(screen) ?? screen; // a refused command changes nothing
      if (index < cut.ready) {
        expect(permissions.hold(sentLine), line).toBe(true);
        if (index >= cut.attach) {
          expect(permissions.mode(), "the mode on screen").toBe(screen.permissionMode);
        }
      } else {
        live(sentLine);
      }
    } else {
      sentOn.set(line, [screen]);
      queue.add(line);
      if (index >= cut.ready && running === undefined) {
        drain();
      }
    }
  }
  while (running !== undefined) {
    callTool();
    running = undefined;
    drain();
  }
  return { calls, box, said, state: screenOf(state), screen, queue };
}

const problems: string[] = [];
beforeEach(() => {
  problems.length = 0;
});
async function check(lines: readonly string[], first: ChatPermissionMode, cut: Cut): Promise<void> {
  const label = `${first}: ${lines.join(" | ")} (state at ${cut.attach}, ready at ${cut.ready})`;
  const end = play(lines, first, cut);
  for (const call of end.calls) {
    const may = new Set((await Promise.all(call.sentOn.map(allowedIn))).flat());
    const newest = await allowedIn(call.newest);
    for (const name of await allowedIn(call.state)) {
      if (!may.has(name) || !newest.includes(name)) {
        problems.push(`${label}: “${call.text}” ran ${name}`);
      }
    }
  }
  const messages = lines.filter((line) => !line.startsWith("/"));
  const ran = [...new Set(end.calls.map((call) => call.text))];
  if ([...end.box, ...ran].sort().join() !== [...messages].sort().join()) {
    problems.push(`${label}: ran ${ran.join()}, came back ${end.box.join()}`);
  }
  if (end.box.length > 0 && !lines.includes(MIXED)) {
    problems.push(`${label}: came back for no reason`);
  }
  if (
    end.state.permissionMode !== end.screen.permissionMode ||
    end.state.browserAutonomy !== end.screen.browserAutonomy
  ) {
    problems.push(`${label}: ended in ${JSON.stringify(end.state)}`);
  }
}
/** `commands` with a message in every gap, and with one message in each gap alone. */
const around = (commands: readonly string[]): readonly (readonly string[])[] => {
  const gaps = commands.map((_, index) => index).concat(commands.length);
  const place = (wanted: readonly number[]): readonly string[] =>
    gaps.flatMap((gap) => [
      ...(wanted.includes(gap) ? [`message ${gap}`] : []),
      ...(commands[gap] === undefined ? [] : [commands[gap]!]),
    ]);
  return [place(gaps), ...gaps.map((gap) => place([gap]))];
};
const FIRST: readonly ChatPermissionMode[] = ["plan", "default", "full-access"];
const ALL = [...Object.keys(SCREEN), SHIFT_TAB];

describe("permission commands around messages while the chat starts", () => {
  it("the tool calls tell the states apart", async () => {
    const start: Screen = {
      permissionMode: "default",
      browserAutonomy: "auto",
      commands: [],
      folders: [],
      writable: [],
    };
    const counts = await Promise.all(
      [
        "/mode plan",
        "/mode default",
        "/browser approve",
        "/approve git push",
        "/mode auto-edit",
        "/permission-profile guarded",
        "/mode full-access",
      ].map(async (line) =>
        (await allowedIn(SCREEN[line]!(start))).map((name) => name[0]).join(""),
      ),
    );
    expect(counts).toEqual(["", "3", "", "13", "03", "03", "0123"]);
  });

  it("every order of two: no tool call runs with more than the screen said", async () => {
    for (const one of ALL) {
      for (const two of ALL) {
        await new Promise((resolve) => setImmediate(resolve)); // let the test runner answer
        for (const lines of around([one, two])) {
          for (const first of FIRST) {
            for (let ready = 0; ready <= lines.length; ready += 1) {
              for (const attach of new Set([0, Math.floor(ready / 2), ready])) {
                await check(lines, first, { attach, ready });
              }
            }
          }
        }
      }
    }
    expect(problems.slice(0, 20)).toEqual([]);
  }, 300_000);

  it("every order of three: no tool call runs with more than the screen said", async () => {
    const some = ALL.filter(
      (line) =>
        ![
          "/mode default",
          "/permission-mode readonly",
          "/browser auto",
          "/add-dir /shared",
          "/add-repo /shared",
        ].includes(line),
    );
    for (const one of some) {
      for (const two of some) {
        for (const three of some) {
          await new Promise((resolve) => setImmediate(resolve)); // let the test runner answer
          for (const lines of around([one, two, three])) {
            for (const first of ["default", "full-access"] as const) {
              for (const ready of [lines.length, lines.length - 1]) {
                await check(lines, first, { attach: ready, ready });
              }
            }
          }
        }
      }
    }
    expect(problems.slice(0, 20)).toEqual([]);
  }, 600_000);

  it("a looser choice covers only what was sent after it, and a stricter one covers everything", () => {
    const runs = (lines: readonly string[], first: ChatPermissionMode) =>
      play(lines, first, { attach: lines.length, ready: lines.length })
        .calls.map((call) => `${call.text}: ${call.state.permissionMode}`)
        .filter((line, index, all) => all.indexOf(line) === index);
    expect(runs(["one", "/mode full-access", "two"], "default")).toEqual([
      "one: default",
      "two: full-access",
    ]);
    expect(
      runs(["one", "/mode full-access", "two", "/mode auto-edit", "three"], "default"),
    ).toEqual(["one: default", "two: default", "three: auto-edit"]);
    expect(runs(["/permission-profile full-access", "one", "/mode plan"], "default")).toEqual([
      "one: plan",
    ]);
  });

  it("names what a stricter choice replaces, and keeps an approval it does not touch", () => {
    const end = play(
      ["one", "/approve git push", "/permission-profile full-access", "/mode plan"],
      "default",
      { attach: 0, ready: 4 },
    );
    expect(end.said.join("\n")).toContain(
      "“/permission-profile full-access” will not run: “/mode plan” replaces it.",
    );
    expect(end.state).toMatchObject({ permissionMode: "plan", commands: ["git push"] });
  });

  it("a name that does not exist sends every message back, and says which command it was", () => {
    const end = play(["one", "/mode plan", "two"], "default", { attach: 3, ready: 3 });
    expect(end.box).toEqual([]);
    const queue = createTuiTurnQueue();
    const said: string[] = [];
    const box: string[] = [];
    const permissions = createStartupPermissions(
      [],
      { workspaceRoot: home, env },
      () => queue,
      (text) => said.push(text),
      () => (text) => box.push(text),
    );
    queue.add("one");
    permissions.hold("/permission-profile use redonly");
    queue.add("two");
    const state = createChatOperatorState(undefined);
    permissions.attach({ state, settings: {}, setMode: () => {}, setBrowser: () => {} });
    expect(box).toEqual(["one", "two"]);
    expect(said.join("\n")).toMatch(
      /Unknown permission profile "redonly"[\s\S]*Not applied: “\/permission-profile use redonly”/u,
    );
    expect(queue.size()).toBe(0);
  });

  it.each([
    ["/add-dir --write /", "the chat cannot get write access to “/”"],
    ["/add-repo .. --json", "the chat cannot get write access to “..”"],
    ["/add-dir --write", "“/add-dir --write” names no folder"],
  ])("%s is refused: the chat names the folder, not the permission mode", (line, why) => {
    const start = (lines: readonly string[]) => {
      const end = play(lines, "default", { attach: lines.length, ready: lines.length });
      expect(end.calls).toEqual([]);
      expect(end.box).toEqual(lines.filter((text) => !text.startsWith("/")));
      expect(end.said.join("\n")).not.toMatch(/\/mode|permission mode/u);
      return end.said;
    };
    expect(start([line, "one"])).toEqual(
      expect.arrayContaining([
        `Not applied: ${why}. To add a folder: /add-dir --write <path>.`,
        `Your message was not sent, because ${why}. It is back in the message box: add a folder with /add-dir --write <path> if you need one, then send it.`,
      ]),
    );
    expect(start(["one", line, "two"]).at(-1)).toBe(
      `Your 2 messages were not sent, because ${why}. They are back in the message box, in order: add a folder with /add-dir --write <path> if you need one, then send them.`,
    );
  });

  it("is not refused by a full queue, survives a stop and `/queue clear`, and is not edited or passed", () => {
    const queue = createTuiTurnQueue();
    while (queue.add("message").accepted) {
      // Fill it.
    }
    const permissions = createStartupPermissions(
      ["--mode", "full-access"],
      { workspaceRoot: home, env },
      () => queue,
      () => {},
      () => undefined,
    );
    permissions.hold("/mode auto-edit");
    permissions.hold("/mode plan"); // takes the place of the choice just before it
    const id = queue.waiting().at(-1)!.id;
    const send = (line: string): string => holdSlashCommand(queue, line, permissions.isChoice);
    expect(send(`/queue edit ${id} /mode full-access`)).toContain("nothing edited");
    expect(send(`/queue move ${id} 1`)).toContain("nothing moved");
    expect(send(`/queue move 1 ${queue.size()}`)).toContain("nothing moved");
    expect(send("/queue clear")).toContain("Still in force from the start: “/mode plan”.");
    queue.takeWaiting({ keepFirst: true });
    expect(queue.snapshot().items.map((item) => item.input)).toEqual(["/mode plan"]);
    expect(permissions.mode()).toBe("plan");
  });

  it("a command that changes the permissions in an unknown way sends back what waits after it", () => {
    const queue = createTuiTurnQueue();
    const box: string[] = [];
    const state = createChatOperatorState(undefined);
    const permissions = createStartupPermissions(
      [],
      { workspaceRoot: home, env },
      () => queue,
      () => {},
      () => (text) => box.push(text),
    );
    permissions.attach({ state, settings: {}, setMode: () => {}, setBrowser: () => {} });
    queue.add("one");
    permissions.watch()();
    expect(box).toEqual([]);
    const done = permissions.watch();
    state.permissionMode = "full-access";
    done();
    expect(box).toEqual(["one"]);
  });

  it("a choice that managed policy forbids: a stricter one sends everything back, a looser one what follows", () => {
    const start = (allowed: readonly ChatPermissionMode[], choice: string) => {
      const queue = createTuiTurnQueue();
      const box: string[] = [];
      const ran: string[] = [];
      const state = createChatOperatorState(undefined);
      const permissions = createStartupPermissions(
        [],
        { workspaceRoot: home, env },
        () => queue,
        () => {},
        () => (text) => box.push(text),
      );
      queue.add("one");
      permissions.hold(choice);
      queue.add("two");
      permissions.attach({
        state,
        settings: { modes: { allowedModes: allowed } } as never,
        setMode: () => {},
        setBrowser: () => {},
      });
      for (let turn = 0; turn < 3; turn += 1) {
        runNextTuiQueueItem(queue, {
          isBusy: () => true,
          echo: () => {},
          submit: (text) => ran.push(text),
          slash: (line) => queue.claimDrained(line) && permissions.run(line),
          shell: () => {},
        });
      }
      return { box, ran, mode: state.permissionMode };
    };
    expect(start(["default"], "/mode plan")).toEqual({
      box: ["one", "two"],
      ran: [],
      mode: "default",
    });
    expect(start(["default"], "/mode full-access")).toEqual({
      box: ["two"],
      ran: ["one"],
      mode: "default",
    });
  });
});
