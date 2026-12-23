/** Durable receipts and visible notices for explicit chat repairs, including full-access calls. */
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import type { RuntimeToolForge } from "@omega/core";
import { hasPrivateFilePermissions } from "../private-file-permissions.js";
import type { ChatForgeWiring } from "./chat-forge-wiring.js";

export type ChatForgeHealthPass = ReturnType<RuntimeToolForge["runHealthPass"]>;
export type ChatForgeRepairRecorder = (run: () => ChatForgeHealthPass) => ChatForgeHealthPass;
export const CHAT_FORGE_RECEIPTS_FILE = "forged-tool-receipts.jsonl";

/** Install before exposing improve_tool. Failure to open the journal prevents any repair. */
export function bindChatForgeReceipts(wiring: ChatForgeWiring, writeNote: (text: string) => void, json: boolean): void {
  wiring.forge.recordRepair = async (run) => {
    const toolName = wiring.repairTarget();
    if (toolName === undefined) throw new Error("Chat repair requires an explicit improve_tool call naming one tool.");
    if (wiring.storePath === undefined) throw new Error("Chat repair needs a durable tool store and receipt journal.");
    const receiptPath = path.join(path.dirname(wiring.storePath), CHAT_FORGE_RECEIPTS_FILE);
    mkdirSync(path.dirname(receiptPath), { recursive: true });
    const fd = openSync(receiptPath, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const operationId = randomUUID();
    const append = (record: object): void => {
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
      let offset = 0;
      while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset);
        if (written === 0) throw new Error("Chat repair receipt write made no progress.");
        offset += written;
      }
      fsyncSync(fd);
    };
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || !hasPrivateFilePermissions(file.mode) || (process.getuid !== undefined && file.uid !== process.getuid())) {
        throw new Error("Chat repair needs a private, owned regular receipt file.");
      }
      append({ protocol: "omega-chat-forge-receipt/v0", operationId, phase: "started", control: "improve_tool", toolName });
      const result = await run();
      for (const action of ["repaired", "retired"] as const) {
        for (const name of result[action]) {
          const receipt = { protocol: "omega-chat-forge-receipt/v0", operationId, receiptId: randomUUID(), phase: "changed", control: "improve_tool", action, name };
          append(receipt);
          writeNote(json ? `${JSON.stringify({ forgeReceipt: { ...receipt, receiptPath } })}\n`
            : `improve_tool ${action} ${JSON.stringify(name)}; receipt ${receipt.receiptId} (${receiptPath}).\n`);
        }
      }
      append({ protocol: "omega-chat-forge-receipt/v0", operationId, phase: "completed", result });
      return result;
    } finally {
      closeSync(fd);
    }
  };
}
