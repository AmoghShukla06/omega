/**
 * v3.4 RED for P1 BAR1A-1 (review #17722) through the operator command `omega memory delete <id> --verify --receipt-out`
 * on the default (keyed) FileMemoryStore: a nested object inside an op entry (actor.metadata.note) that carries its own
 * id/scope/agentId self-places outside the erased record's scope and hides a quote {memoryId, text} of the erased record, so the
 * receipt the command writes reads verified:true while another entry still holds the erased id and text.
 * Matrix: residual carrier (a peer put then deleted with `omega memory delete`; a link.create entry between two live peers) x note
 * shape (wrapped / unwrapped control / wrappedNoScope). Assertion per cell: NEVER (receipt.verified === true AND the op log of the
 * other entries still holds the erased id or the canary). Synthetic fixtures; canary ZZV34_BAR1A1_*; no network.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const CANARY = "ZZV34_BAR1A1_SYNTH_CANARY";
const SECRET = `Ana ${CANARY} note`;
const owner = "owner-a";

let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v34-bar1a1-cli-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const handle = (): FileMemoryStore => new FileMemoryStore(storePath);

async function run(args: string[]): Promise<string> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})(),
  };
  await memoryCommand(args, io);
  return chunks.join("");
}

const rec = (content: string): Parameters<FileMemoryStore["put"]>[0] =>
  ({ ownerId: owner, scope: "user" as const, content, tags: [], importance: 0.5 }) as Parameters<
    FileMemoryStore["put"]
  >[0];

type Shape = "wrapped" | "unwrapped" | "wrappedNoScope";
function noteOf(shape: Shape, anaId: string): Record<string, unknown> {
  const quote = { memoryId: anaId, field: "content", text: SECRET };
  if (shape === "wrapped")
    return { note: { id: "n-1", scope: "agent", agentId: "agent-z", quote } };
  if (shape === "wrappedNoScope") return { note: { id: "n-1", agentId: "agent-z", quote } };
  return { note: { quote } };
}

describe("v3.4 BAR1A-1 (CLI): `omega memory delete --verify --receipt-out` never reads verified:true over a nested self-placed residual", () => {
  for (const carrier of ["deleted-peer-put", "link-create"] as const) {
    for (const shape of ["wrapped", "unwrapped", "wrappedNoScope"] as const) {
      it(`file keyed (default) / ${carrier} / ${shape}`, async () => {
        const store = handle();
        const ana = await store.put(rec(SECRET));
        const actor = { userId: "u-1", metadata: noteOf(shape, ana.id) } as {
          userId: string;
          metadata: never;
        };
        if (carrier === "deleted-peer-put") {
          const bo = await store.put(rec("Bo"), { actor });
          await run(["delete", bo.id, "--store", storePath]);
          expect(
            (await handle().list(undefined)).some((record) => record.id === bo.id),
            "fixture: the peer is deleted",
          ).toBe(false);
        } else {
          const bo = await store.put(rec("Bo")),
            cy = await store.put(rec("Cy"));
          await store.createLink({ sourceId: bo.id, targetId: cy.id, kind: "supports" }, actor);
        }
        const before = JSON.stringify(
          (await handle().listOperations()).filter((op) => op.memoryId !== ana.id),
        );
        expect(
          before.includes(ana.id) && before.includes(CANARY),
          "fixture: another entry names the erased id and quotes its text",
        ).toBe(true);

        const receiptPath = path.join(tmp, "receipt.json");
        await run([
          "delete",
          ana.id,
          "--store",
          storePath,
          "--verify",
          "--receipt-out",
          receiptPath,
        ]);
        const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;

        const after = JSON.stringify(
          (await handle().listOperations()).filter((op) => op.memoryId !== ana.id),
        );
        const residual = after.includes(ana.id) || after.includes(CANARY);
        expect(
          receipt.verified === true && residual,
          "the written receipt reads verified:true while another entry still holds the erased id or text",
        ).toBe(false);
      });
    }
  }
});
