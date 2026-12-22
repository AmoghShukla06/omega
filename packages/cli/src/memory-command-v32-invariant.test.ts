/**
 * v3.2 INVARIANT (step 0) through the operator command `omega memory delete <id> --verify`: the receipt the command prints
 * and writes (`--receipt-out`) reads verified:true only after a positive scrub check over every entry in the caller's own scope by ids
 * (organization unknown or equal) that names the erased id or holds its text. Same table as packages/memory/src/memory-erasure-v32-invariant.test.ts,
 * reduced to a file store the command opens itself: argument set x scenario x residual. Strict residuals (a plain-deleted same-scope peer whose
 * entries name the id and quote the text; a live peer whose tag names the id or holds the text) give verified:false and no write. A live peer
 * whose entries name the id (conditional) may verify only when its entries hold neither the id nor the text. A live org-b record with reused ids
 * does not flip an org-a receipt. Controls: a clean erase verifies and the summary line reads verified. Synthetic fixtures; canary V32_CLI_*; no network.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type MemoryOperation, type MemoryRecord } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const CONTENT = "Ana V32_CLI_CANARY_7 lives at 12 Quay Lane";
const owner = "owner-a";
const admin = { allTenants: true as const, actor: { userId: "fixture-administrator" } };

let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v32-cli-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const handle = (): FileMemoryStore => new FileMemoryStore(storePath);

async function run(args: string[]): Promise<{ readonly stdout: string }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})(),
  };
  await memoryCommand(args, io);
  return { stdout: chunks.join("") };
}

interface Scenario {
  readonly name: string;
  readonly anaOrg?: string | undefined;
  readonly peerOrg?: string | undefined;
}
const scenarios: readonly Scenario[] = [
  { name: "org-less pair" },
  { name: "org-a pair", anaOrg: "org-a", peerOrg: "org-a" },
  { name: "org-a erased, org-less peer", anaOrg: "org-a" },
];

type Residual = "deleted-peer" | "tag-id" | "tag-text" | "live-peer";
const residuals: readonly Residual[] = ["deleted-peer", "tag-id", "tag-text", "live-peer"];

interface ArgSet {
  readonly name: string;
  readonly flags: (org: string | undefined) => string[];
  readonly notLive?: true;
  readonly needsOrg?: true;
}
const argSets: readonly ArgSet[] = [
  { name: "--verify", flags: () => ["--verify"] },
  { name: "--erase", flags: () => ["--erase"] },
  {
    name: "--verify with the owner flag",
    flags: (org) => [
      "--verify",
      "--owner-id",
      owner,
      ...(org === undefined ? [] : ["--org-id", org]),
    ],
  },
  {
    name: "--verify with --tenancy multi-tenant and the tenant flags",
    needsOrg: true,
    flags: (org) => [
      "--verify",
      "--owner-id",
      owner,
      "--org-id",
      org!,
      "--tenancy",
      "multi-tenant",
    ],
  },
  {
    name: "a plain delete, then --verify on the id that is not live",
    notLive: true,
    flags: () => ["--verify"],
  },
];

const user = (
  org: string | undefined,
  content: string,
  metadata?: Record<string, unknown>,
  tags: string[] = [],
): Parameters<FileMemoryStore["put"]>[0] =>
  ({
    ...(org === undefined ? {} : { orgId: org }),
    ownerId: owner,
    scope: "user" as const,
    content,
    tags,
    importance: 0.5,
    ...(metadata === undefined ? {} : { metadata }),
  }) as Parameters<FileMemoryStore["put"]>[0];
const residualMetadata = (id: string) => ({
  edge: { sourceId: id, kind: "supports" },
  quote: { memoryId: id, field: "content", text: CONTENT },
});
const entriesOf = (log: readonly MemoryOperation[], memoryId: string): string =>
  JSON.stringify(log.filter((op) => op.memoryId === memoryId));
const liveJson = async (id: string): Promise<string> =>
  JSON.stringify(
    (await handle().list(undefined, { allTenants: true })).filter((record) => record.id === id),
  );

/** Plants the erased record and one residual peer. */
async function plant(
  scenario: Scenario,
  residual: Residual,
): Promise<{ ana: MemoryRecord; peer: MemoryRecord }> {
  const store = handle();
  const ana = await store.put(user(scenario.anaOrg, CONTENT));
  if (residual === "tag-id" || residual === "tag-text") {
    const peer = await store.put(
      user(scenario.peerOrg, "Bo tags a reference", undefined, [
        residual === "tag-id" ? `ref-${ana.id}` : CONTENT,
      ]),
    );
    return { ana, peer };
  }
  const peer = await store.put(
    user(scenario.peerOrg, "Bo quotes and names Ana", residualMetadata(ana.id)),
  );
  if (residual === "live-peer")
    await store.update(peer.id, { metadata: { plain: true } }, { ...admin });
  else
    expect(await store.delete(peer.id, { ...admin }), "fixture: the plain delete of the peer").toBe(
      true,
    );
  const held = entriesOf(await handle().listOperations(), peer.id);
  expect(
    held.includes(ana.id) && held.includes(CONTENT),
    "fixture: the peer's entries name the erased id and hold the erased text",
  ).toBe(true);
  return { ana, peer };
}

/** Runs the command in text mode with --receipt-out: the printed lines and the receipt file the auditor archives. */
async function erase(set: ArgSet, org: string | undefined, id: string, json: boolean) {
  if (set.notLive) await run(["delete", id, "--store", storePath]);
  const receiptPath = path.join(tmp, "receipts", "erase.json");
  const { stdout } = await run([
    "delete",
    id,
    "--store",
    storePath,
    ...set.flags(org),
    "--receipt-out",
    receiptPath,
    ...(json ? ["--json"] : []),
  ]);
  const file = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
  return {
    stdout,
    file,
    printed: json
      ? (JSON.parse(stdout) as { receipt: Record<string, unknown> }).receipt
      : undefined,
  };
}

/** Whether `value` holds `id` or the erased text. */
function holds(value: unknown, id: string): boolean {
  if (typeof value === "string") return value.includes(id) || value.includes(CONTENT);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) => key.includes(id) || holds(child, id));
}

describe("v3.2 invariant: omega memory delete --verify", () => {
  for (const scenario of scenarios) {
    for (const residual of residuals) {
      for (const set of argSets) {
        if (set.needsOrg && scenario.anaOrg === undefined) continue;
        if (residual === "tag-text" && set.notLive) continue; // a record that is not live has no text left to compare
        for (const json of [false, true]) {
          if (json && set.notLive) continue;
          it(`[${scenario.name}] residual ${residual}, ${set.name}, ${json ? "--json" : "text"} output`, async () => {
            const { ana, peer } = await plant(scenario, residual);
            const before = entriesOf(await handle().listOperations(), peer.id),
              bodyBefore = await liveJson(peer.id);
            const out = await erase(set, scenario.anaOrg, ana.id, json);
            const strict = residual !== "live-peer";
            const verified = out.file.verified as boolean;
            if (strict) {
              expect
                .soft(verified, "the receipt file reads verified:true over an unscrubbed residual")
                .toBe(false);
              expect
                .soft(
                  out.printed === undefined || out.printed.verified === false,
                  "the printed JSON reads verified:true over an unscrubbed residual",
                )
                .toBe(true);
              expect
                .soft(
                  json || out.stdout.includes("VERIFY FAILED"),
                  "the printed summary does not read VERIFY FAILED",
                )
                .toBe(true);
              expect
                .soft(
                  out.file.auditContentResidual === true ||
                    typeof out.file.auditVerificationReason === "string",
                  "the failing receipt names neither a residual flag nor a reason",
                )
                .toBe(true);
              expect
                .soft(
                  entriesOf(await handle().listOperations(), peer.id) === before,
                  "the erase wrote the peer's entries, which it may not place",
                )
                .toBe(true);
              expect
                .soft(
                  (await liveJson(peer.id)) === bodyBefore,
                  "the erase changed the peer's live record",
                )
                .toBe(true);
            } else if (verified) {
              expect
                .soft(
                  holds(
                    (await handle().listOperations()).filter((op) => op.memoryId === peer.id),
                    ana.id,
                  ),
                  "verified:true while the live peer's entries still name the erased id or hold its text",
                )
                .toBe(false);
            }
            const bytes = JSON.stringify(out.file) + out.stdout;
            expect
              .soft(bytes.includes(CONTENT), "the receipt or the output carries the erased text")
              .toBe(false);
            expect
              .soft(bytes.includes(peer.id), "the receipt or the output names the peer")
              .toBe(false);
          });
        }
      }
    }
  }

  describe("cross-tenant rows", () => {
    for (const variant of ["entry", "tag"] as const) {
      for (const set of argSets.filter((entry) => !entry.notLive)) {
        it(`a live org-b ${variant} with reused ids does not flip an org-a receipt, ${set.name}`, async () => {
          const store = handle();
          const ana = await store.put(user("org-a", CONTENT));
          const peer = await store.put(
            variant === "entry"
              ? user("org-b", "Bo quotes and names Ana", residualMetadata(ana.id))
              : user("org-b", "Bo tags a reference", undefined, [`ref-${ana.id}`]),
          );
          if (variant === "entry")
            await store.update(peer.id, { metadata: { plain: true } }, { ...admin });
          const before = entriesOf(await handle().listOperations(), peer.id),
            bodyBefore = await liveJson(peer.id);
          expect(bodyBefore.includes("org-b"), "fixture: the org-b record is live").toBe(true);
          const out = await erase(set, "org-a", ana.id, false);
          expect
            .soft(out.file.verified, "another organization's live record flipped the receipt")
            .toBe(true);
          expect
            .soft(
              entriesOf(await handle().listOperations(), peer.id) === before,
              "the erase wrote another organization's entries",
            )
            .toBe(true);
          expect
            .soft(
              (await liveJson(peer.id)) === bodyBefore,
              "the erase changed another organization's live record",
            )
            .toBe(true);
        });
      }
    }
  });

  describe("positive controls", () => {
    it("a clean erase verifies and the summary line reads verified", async () => {
      const ana = await handle().put(user(undefined, CONTENT));
      const out = await erase(argSets[0]!, undefined, ana.id, false);
      expect(out.file, "a clean erase did not verify").toMatchObject({
        found: true,
        deleted: true,
        verified: true,
        auditContentResidual: false,
      });
      expect(
        out.stdout.includes("verified ✓") && !out.stdout.includes("VERIFY FAILED"),
        "the summary line does not read verified",
      ).toBe(true);
    });

    for (const [label, org] of [
      ["no organization anywhere", undefined],
      ["org-a pair", "org-a"],
    ] as const) {
      it(`[${label}] a live same-scope peer whose entries quote and name the erased record is scrubbed, and the receipt verifies`, async () => {
        const { ana, peer } = await plant({ name: label, anaOrg: org, peerOrg: org }, "live-peer");
        const out = await erase(argSets[0]!, org, ana.id, false);
        expect
          .soft(
            holds(
              (await handle().listOperations()).filter((op) => op.memoryId === peer.id),
              ana.id,
            ),
            "the erase left the id or the text in a live same-scope peer's entries",
          )
          .toBe(false);
        expect
          .soft(out.file, "the erase did not verify after the scrub")
          .toMatchObject({ found: true, verified: true, auditContentResidual: false });
      });
    }
  });
});
