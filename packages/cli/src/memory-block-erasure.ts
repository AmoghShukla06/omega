/**
 * (S8): the block erasure that `omega memory block delete` and `omega memory erase --blocks` share. Each block goes
 * through the memory package's verifiablyEraseMemoryBlock (the block erased, its `block.*` log entries redacted, the store
 * read back), and the screen shows one value-free line per receipt: the short id, the scope and label, the redaction count
 * and the verdict. The block text is on no line and in no receipt.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { verifiablyEraseMemoryBlock, type MemoryBlock, type MemoryBlockErasureReceipt, type MemoryStore } from "@omega/memory";

/** A label or workspace id a line may show: short words only, the rule block update uses. */
const SHOWN_NAME = /^[A-Za-z0-9._:-]{1,24}$/u;

/** The short form of a block id: `memblock_` and the first group of its UUID, the form block create prints. */
export function memoryBlockShortIdOf(id: string): string {
  return /^memblock_[0-9a-f]{8}-[0-9a-f-]+$/u.test(id) ? id.split("-")[0] ?? id : id;
}

/** One line per block receipt: `block memblock_1a2b3c4d erased (workspace/goal) · audit redacted=2 · verified ✓`. */
export function summarizeMemoryBlockErasure(receipt: MemoryBlockErasureReceipt, block?: Pick<MemoryBlock, "scope" | "label">): string {
  const where = block !== undefined && SHOWN_NAME.test(block.label) ? ` (${block.scope}/${block.label})` : "";
  const parts = [`block ${memoryBlockShortIdOf(receipt.blockId)} ${receipt.found ? "erased" : "NOT erased"}${where}`, `audit redacted=${receipt.auditEntriesRedacted}`];
  if (receipt.auditContentResidual) parts.push("AUDIT RESIDUAL ⚠");
  if (receipt.physicalResidual) parts.push("FILE RESIDUAL ⚠");
  parts.push(receipt.verified ? "verified ✓" : "VERIFY FAILED ✗");
  return parts.join(" · ");
}

/** Erase `block` and return its receipt. */
export async function eraseMemoryBlockWithReceipt(store: MemoryStore, block: Pick<MemoryBlock, "id">, options: { readonly reason?: string; readonly requestedBy?: string } = {}): Promise<MemoryBlockErasureReceipt> {
  return verifiablyEraseMemoryBlock(store, block.id, {
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
    ...(options.requestedBy !== undefined ? { requestedBy: options.requestedBy } : {})
  });
}

/** Writes a block receipt as JSON (mode 644), making its folder first. */
export async function writeMemoryBlockReceipt(file: string, receipt: MemoryBlockErasureReceipt): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  await chmod(file, 0o644);
}

/**
 * The blocks `omega memory erase --blocks` selects: a block whose `ownerId` is the named user, or whose `workspaceId` is the
 * named workspace. A block carries no session id and no org id, so `--sessions` selects no block and `--org-id` narrows none.
 */
export function memoryEraseSelectsBlock(block: Pick<MemoryBlock, "ownerId" | "workspaceId">, selection: { readonly ownerId?: string; readonly workspaceId?: string }): boolean {
  if (selection.ownerId !== undefined && block.ownerId === selection.ownerId) return true;
  return selection.workspaceId !== undefined && block.workspaceId === selection.workspaceId;
}
