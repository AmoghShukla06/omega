// "worktree" on the customize page: the block the page shows is read by the chat's own config parser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pickChatConfig, readJsonFileSafely } from "../../../../packages/cli/dist/chat/config.js";

test("the chat's config parser reads the page's worktree block", () => {
  const raw = readJsonFileSafely(fileURLToPath(new URL("./config/worktree.json", import.meta.url)));
  assert.deepEqual(pickChatConfig(raw).worktree, {
    root: "../omega-worktrees",
    allowedRoots: [".."],
  });
});
