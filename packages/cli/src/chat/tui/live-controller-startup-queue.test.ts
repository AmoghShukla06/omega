import { afterEach, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiTurnQueue } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

let ws: string | undefined;
let controller: ChatTuiController | undefined;
afterEach(async () => {
  if (controller !== undefined)
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  if (ws !== undefined)
    await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  controller = undefined;
  ws = undefined;
});

it("a message sent while the session is still starting is kept, and runs once it is ready", async () => {
  ws = await mkdtemp(path.join(tmpdir(), "omega-startup-queue-"));
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    async generate() {
      return { content: "ok" };
    },
  };
  const live = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: ws,
  });
  controller = live;
  const { turnQueue } = live as typeof live & { readonly turnQueue: TuiTurnQueue };
  const events: TuiEventHandlers = {
    onMessage: () => {},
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
  expect(turnQueue.add("list the files").accepted).toBe(true);
  await live.start(events);
  expect(turnQueue.snapshot().items.map((item) => item.input)).toEqual(["list the files"]);
  // Not held for review like a prompt restored from an earlier session: the next drain runs it.
  expect(turnQueue.shiftNext()).toMatchObject({ payload: "list the files" });
}, 45_000);
