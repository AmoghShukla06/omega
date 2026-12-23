import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiTurnQueue } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

let ws: string | undefined;
let controller: ChatTuiController | undefined;
async function close(): Promise<void> {
  if (controller !== undefined)
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  controller = undefined;
}
afterEach(async () => {
  await close();
  if (ws !== undefined)
    await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  ws = undefined;
});

const said: string[] = [];
const events: TuiEventHandlers = {
  onMessage: (message) => void said.push(message.text),
  onStreamDelta: () => {},
  onStreamEnd: () => {},
  onTool: () => {},
  onThinking: () => {},
  onStatus: () => {},
  onApproval: () => {},
  onModelOptions: () => {},
  onSocietyTree: () => {},
  onExit: () => {},
};

it("a prompt held from an earlier session is never sent by /resume, and still waits in its own session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-held-prompt-"));
  ws = root;
  // Each launch opens the sessions on disk again, as a new process does.
  const env = {
    ...process.env,
    HOME: path.join(root, "home"),
    OMEGA_HOME: path.join(root, "omega"),
  };
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    async generate() {
      return { content: "ok" };
    },
  };
  const open = async (session: string) => {
    await close();
    const live = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: root, env },
      args: ["--model", "fixture", "--no-society-auto", "--session", session],
      workspaceRoot: root,
    }) as ChatTuiController & { readonly turnQueue: TuiTurnQueue };
    controller = live;
    await live.start(events);
    return live;
  };
  const inputs = (queue: TuiTurnQueue): readonly string[] =>
    queue.snapshot().items.map((item) => item.input);

  await open("session-b");
  const first = await open("session-a");
  expect(first.turnQueue.add("old prompt").accepted).toBe(true);

  const reopened = await open("session-a");
  expect(inputs(reopened.turnQueue)).toEqual(["old prompt"]);
  expect(reopened.turnQueue.shiftNext()).toBeUndefined(); // held: the queue sends nothing by itself
  said.length = 0;
  reopened.dispatchSlash!("/resume session-b");
  await vi.waitFor(() => expect(said.join(" ")).toContain("switched to session session-b"), {
    timeout: 20_000,
  });
  expect(reopened.turnQueue.shiftNext()).toBeUndefined();
  expect(inputs(reopened.turnQueue)).toEqual([]);

  const again = await open("session-a");
  expect(inputs(again.turnQueue)).toEqual(["old prompt"]);
  expect(again.turnQueue.shiftNext()).toBeUndefined();
}, 90_000);
