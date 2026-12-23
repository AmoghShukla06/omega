import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMemoryEventLog, type MemoryEvent } from "../event-log/index.js";
import { ManagedMemoryError, type ManagedMemoryErrorCode } from "./errors.js";
import { createMemoryScopeTree } from "./scope-tree.js";
import { createManagedMemoryService, type ManagedMemoryService } from "./service.js";
import { createManagedMemoryStore } from "./store.js";
import { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } from "./types.js";

// Later additive authority-path evidence, not original test-first evidence or an execution claim.
// Only dispatch on this test's real grants descriptor is injected. All other filesystem work is real.
// open/write/sync/close already exist on ORIGINAL; no fstat/read/fallback-specific hook is required.
const io = vi.hoisted(() => ({
  target: "",
  opened: new Set<number>(),
  armed: false,
  opens: 0,
  calls: 0,
  progress: 0,
  chunks: [] as Buffer[],
  throws: 0,
  syncs: 0,
  closes: 0,
  failure: Object.assign(new Error("injected authority append failure"), { code: "EIO" })
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { storePathOf } = await import("../held-directory.test-support.js");
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      // The numeric flags are the ruling: O_RDWR|O_APPEND|O_CREAT|O_NOFOLLOW (readable) or O_WRONLY|... (append-only), mode 0600.
      const noFollowAppend = actual.constants.O_APPEND | actual.constants.O_CREAT | actual.constants.O_NOFOLLOW;
      if (storePathOf(args[0]) === io.target && args[2] === 0o600 &&
        (args[1] === (actual.constants.O_WRONLY | noFollowAppend) || args[1] === (actual.constants.O_RDWR | noFollowAppend))) {
        io.opened.add(fd);
        io.opens += 1;
      }
      return fd;
    },
    writeSync: (fd: number, buffer: Buffer, offset: number, length: number, position?: number | null) => {
      if (io.opened.has(fd)) {
        io.calls += 1;
        if (io.armed) {
          if (io.calls > 1) {
            io.throws += 1;
            throw io.failure;
          }
          const written = actual.writeSync(fd, buffer, offset, Math.min(length, 11), position);
          io.progress += written;
          io.chunks.push(Buffer.from(buffer.subarray(offset, offset + written)));
          return written;
        }
      }
      return actual.writeSync(fd, buffer, offset, length, position);
    },
    fsyncSync: (fd: number) => {
      actual.fsyncSync(fd);
      if (io.opened.has(fd)) io.syncs += 1;
    },
    closeSync: (fd: number) => {
      const tracked = io.opened.has(fd);
      actual.closeSync(fd);
      if (tracked) {
        io.opened.delete(fd);
        io.closes += 1;
      }
    }
  };
});

const ADMIN = "authority-admin";
const WRITER = "authority-writer";
const STEADY = "authority-steady";
const ORG = "org:authority-fixture";
const AT = "2026-07-01T00:00:00.000Z";
const revokes = ["NAMED", "FULL"] as const;
type Revoke = typeof revokes[number];
const retries = ["SAME", "REOPENED"] as const;
const rowIds = ["JSON", "PROTOCOL", "OP", "SHAPE", "NULL", "NO-RIGHTS", "UNKNOWN-RIGHT"] as const;
type RowId = typeof rowIds[number];
const endings = ["LF", "TAIL"] as const;
const roots: string[] = [];

function open(rootDir: string): ManagedMemoryService {
  return createManagedMemoryService({
    eventLog: createMemoryEventLog({ filePath: join(rootDir, "memory.jsonl") }),
    tree: createMemoryScopeTree({ now: () => AT }), rootDir, superAdminIds: [ADMIN], now: () => AT
  });
}

function write(service: ManagedMemoryService, principal: string, text: string): MemoryEvent {
  const event = service.write({ id: principal, kind: "user" }, ORG, {
    kind: "observe", content: { text }, recordedAt: AT
  });
  expect(event.content?.text === text && text.length > 0,
    "public write returns exact nonempty fixture content").toBe(true);
  expect(event.producer.id === principal && event.scope.id === ORG,
    "public write binds the intended non-admin and valid scope").toBe(true);
  return event;
}

function expectRead(service: ManagedMemoryService, principal: string, event: MemoryEvent): void {
  const entries = service.read(principal, { node: ORG, recursive: false }).entries;
  expect(entries.some((entry) => entry.eventId === event.id && entry.text === event.content?.text &&
    entry.scopeId === ORG && entry.producerId === event.producer.id && !entry.redacted),
  "public read returns the exact acknowledged content and provenance").toBe(true);
}

function caught(operation: () => unknown): unknown {
  try { operation(); } catch (error) { return error; }
  return undefined;
}

function expectCode(error: unknown, code: ManagedMemoryErrorCode): void {
  expect(error instanceof ManagedMemoryError, "the real managed-memory error class is required").toBe(true);
  expect((error as ManagedMemoryError | undefined)?.code === code,
    "only the expected exact managed-memory error code satisfies the oracle").toBe(true);
}

function expectRevoked(service: ManagedMemoryService, kind: Revoke, seed: MemoryEvent): void {
  expect(service.tree.has(ORG), "the enforcing target node remains valid and present").toBe(true);
  expectCode(caught(() => service.write({ id: WRITER, kind: "user" }, ORG, {
    kind: "observe", content: { text: "authority denied content" }, recordedAt: AT
  })), "MMS_ACCESS_DENIED");
  if (kind === "FULL") {
    expectCode(caught(() => service.read(WRITER, { node: ORG, recursive: false })), "MMS_ACCESS_DENIED");
  } else {
    expectRead(service, WRITER, seed);
  }
}

function healthy(service: ManagedMemoryService, seed: MemoryEvent): MemoryEvent {
  expectRead(service, STEADY, seed);
  const event = write(service, STEADY, "authority unaffected content");
  expectRead(service, STEADY, event);
  return event;
}

function fixture() {
  const rootDir = mkdtempSync(join(tmpdir(), "omega-authority-faults-"));
  roots.push(rootDir);
  const service = open(rootDir);
  service.addNode(ADMIN, { path: ORG });
  service.grant(ADMIN, ORG, STEADY, ["read", "write"]);
  service.grant(ADMIN, ORG, WRITER, ["read", "write"]);
  const seed = write(service, WRITER, "authority original content");
  expectRead(service, WRITER, seed);
  const steady = healthy(service, seed);
  expectRead(service, WRITER, steady);
  const file = join(rootDir, "memory-service", "grants.jsonl");
  const prior = createManagedMemoryStore({ rootDir }).loadGrantOps();
  expect(prior.length === 2 && prior.every((record) => record.op === "grant"),
    "both supported prior grants are present before the fault").toBe(true);
  return { rootDir, service, seed, file, prior };
}

function revokeRecord(kind: Revoke) {
  return {
    protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL, op: "revoke", node: ORG, principalId: WRITER,
    ...(kind === "NAMED" ? { rights: ["write"] } : {}), by: ADMIN, at: AT
  };
}

function revoke(service: ManagedMemoryService, kind: Revoke): void {
  expect(service.revoke(ADMIN, ORG, WRITER, kind === "NAMED" ? ["write"] : undefined),
    "the subsequent administrative revoke returns normally").toBeUndefined();
}

function line(record: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(record)}\n`);
}

function expectRows(rootDir: string, expected: readonly unknown[]): void {
  const records = createManagedMemoryStore({ rootDir }).loadGrantOps();
  expect(JSON.stringify(records) === JSON.stringify(expected),
    "the actual loader retains exactly the expected ordered supported rows").toBe(true);
}

function expectOnlyRevoke(file: string, before: Buffer, kind: Revoke): void {
  const fence = before.length > 0 && before[before.length - 1] !== 0x0a ? Buffer.from("\n") : Buffer.alloc(0);
  expect(readFileSync(file).equals(Buffer.concat([before, fence, line(revokeRecord(kind))])),
    "the acknowledged revoke is separated without rewriting any prior byte").toBe(true);
}

// isGrantOp checks protocol/op/string node/string principal only. Rehydrate and the ACL impose
// different additional semantics. Do not replace this tolerant loader with a stricter test model.
function row(id: RowId): { bytes: Buffer; retained: readonly unknown[] } {
  const supported = revokeRecord("FULL");
  let value: unknown;
  switch (id) {
    case "JSON": return {
      bytes: Buffer.concat([Buffer.from('{"unfinished":"'), Buffer.from([0xe2, 0x82])]), retained: []
    };
    case "PROTOCOL": value = { ...supported, protocol: "authority-unsupported/v1" }; break;
    case "OP": value = { ...supported, op: "authority-unsupported-op" }; break;
    case "SHAPE": value = { ...supported, principalId: 7 }; break;
    case "NULL": value = null; break;
    case "NO-RIGHTS": {
      const value = { ...supported, op: "grant" };
      // Store accepts this row; service skips a grant whose rights are undefined.
      return { bytes: Buffer.from(JSON.stringify(value)), retained: [value] };
    }
    case "UNKNOWN-RIGHT": {
      const value = { ...supported, rights: ["authority-unsupported-right"] };
      // Store accepts this revoke; subtracting an unknown right removes neither read nor write.
      return { bytes: Buffer.from(JSON.stringify(value)), retained: [value] };
    }
  }
  return { bytes: Buffer.from(JSON.stringify(value)), retained: [] };
}

beforeEach(() => {
  io.target = "";
  io.opened.clear();
  io.armed = false;
  io.opens = 0;
  io.calls = 0;
  io.progress = 0;
  io.chunks.length = 0;
  io.throws = 0;
  io.syncs = 0;
  io.closes = 0;
});

afterEach(() => {
  io.armed = false;
  io.target = "";
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("AUTHORITY-R3", () => {
  const partialCases = retries.flatMap((retry) => revokes.map((kind) => ({
    id: `AUTH-PARTIAL-${retry}-${kind}`, retry, kind
  })));
  it.each(partialCases)("$id", ({ retry, kind }) => {
    const f = fixture();
    const before = readFileSync(f.file);
    const attempted = line(revokeRecord(kind));
    expect(before[before.length - 1] === 0x0a, "the live failed revoke begins on a healthy grants log").toBe(true);
    io.target = f.file;
    io.armed = true;
    let acknowledged = false;
    const error = caught(() => {
      f.service.revoke(ADMIN, ORG, WRITER, kind === "NAMED" ? ["write"] : undefined);
      acknowledged = true;
    });
    io.armed = false;
    expect(!acknowledged && error === io.failure,
      "the exact intentional append error escapes and the failed revoke is never acknowledged").toBe(true);
    expect(io.opens === 1 && io.calls === 2 && io.throws === 1,
      "the original-compatible grants dispatch reaches the intentional second-write fault").toBe(true);
    expect(io.progress > 0 && io.progress < attempted.length && io.chunks.length === 1,
      "a real filesystem write makes positive incomplete progress before the injected error").toBe(true);
    const prefix = attempted.subarray(0, io.progress);
    expect(Buffer.concat(io.chunks).equals(prefix), "the real written bytes are the attempted revoke prefix").toBe(true);
    const partial = readFileSync(f.file);
    expect(partial.equals(Buffer.concat([before, prefix])),
      "the exact partially written revoke stays on disk without rollback").toBe(true);
    expect(io.syncs === 0 && io.closes === 1 && io.opened.size === 0,
      "failed partial append is closed without reaching file sync").toBe(true);

    // The live ACL mutation preceded the failed append. It is not rolled back by the error.
    expectRevoked(f.service, kind, f.seed);
    const livePositive = healthy(f.service, f.seed);
    if (kind === "NAMED") expectRead(f.service, WRITER, livePositive);
    expectRows(f.rootDir, f.prior);

    // Reconstructed authority differs: the incomplete unacknowledged revoke cannot be replayed.
    const reconstructed = open(f.rootDir);
    expectRead(reconstructed, WRITER, f.seed);
    expectRead(reconstructed, WRITER, livePositive);
    const afterFailure = write(reconstructed, WRITER, "authority prior grant still effective");
    expectRead(reconstructed, WRITER, afterFailure);
    expectRead(reconstructed, STEADY, afterFailure);
    const restoredPositive = healthy(reconstructed, f.seed);
    expect(readFileSync(f.file).equals(partial),
      "construction and real content operations do not repair the partial grants log").toBe(true);

    // SAME retries the already-mutated ACL; REOPENED retries the reconstructed prior grant.
    // After reconstruction, the stale first event-log object is never used for a content append.
    const actor = retry === "SAME" ? f.service : reconstructed;
    revoke(actor, kind);
    expectRevoked(actor, kind, f.seed);
    expect(io.syncs === 1 && io.closes === 2 && io.opened.size === 0,
      "the successful retry reaches real file sync and closes its descriptor").toBe(true);
    const reopened = open(f.rootDir);
    // Keep this public-operation oracle BEFORE the byte oracle: ORIGINAL loses the ACKed revoke.
    expectRevoked(reopened, kind, f.seed);
    expectRead(reopened, STEADY, afterFailure);
    expectRead(reopened, STEADY, restoredPositive);
    const finalPositive = healthy(reopened, f.seed);
    if (kind === "NAMED") expectRead(reopened, WRITER, finalPositive);
    expectRows(f.rootDir, [...f.prior, revokeRecord(kind)]);
    expectOnlyRevoke(f.file, partial, kind);
  });

  const rowCases = rowIds.flatMap((rowId) => endings.flatMap((ending) => revokes.map((kind) => ({
    id: `AUTH-ROW-${rowId}-${ending}-${kind}`, rowId, ending, kind
  }))));
  it.each(rowCases)("$id", ({ rowId, ending, kind }) => {
    const f = fixture();
    const candidate = row(rowId);
    appendFileSync(f.file, Buffer.concat([candidate.bytes, ending === "LF" ? Buffer.from("\n") : Buffer.alloc(0)]));
    const before = readFileSync(f.file);
    const actor = open(f.rootDir);
    expect(actor.tree.has(ORG), "unsupported rows do not erase the supported target node").toBe(true);
    expectRows(f.rootDir, [...f.prior, ...candidate.retained]);
    expectRead(actor, WRITER, f.seed);
    const afterLoad = write(actor, WRITER, "authority supported grant survives row load");
    expectRead(actor, WRITER, afterLoad);
    expectRead(actor, STEADY, afterLoad);
    const positive = healthy(actor, f.seed);
    expectRead(actor, WRITER, positive);
    expect(readFileSync(f.file).equals(before),
      "tolerant construction and content access leave every unsupported byte intact").toBe(true);
    revoke(actor, kind);
    expectRevoked(actor, kind, f.seed);
    const livePositive = healthy(actor, f.seed);
    if (kind === "NAMED") expectRead(actor, WRITER, livePositive);
    const reopened = open(f.rootDir);
    expectRevoked(reopened, kind, f.seed);
    expectRead(reopened, STEADY, afterLoad);
    const finalPositive = healthy(reopened, f.seed);
    if (kind === "NAMED") expectRead(reopened, WRITER, finalPositive);
    expectRows(f.rootDir, [...f.prior, ...candidate.retained, revokeRecord(kind)]);
    expectOnlyRevoke(f.file, before, kind);
  });

  it.each(revokes.map((kind) => ({ id: `AUTH-CLEAN-${kind}`, kind })))("$id", ({ kind }) => {
    const f = fixture();
    const before = readFileSync(f.file);
    const actor = open(f.rootDir);
    expectRead(actor, WRITER, f.seed);
    const positive = write(actor, WRITER, "authority clean supported content");
    expectRead(actor, WRITER, positive);
    revoke(actor, kind);
    expectRevoked(actor, kind, positive);
    healthy(actor, positive);
    const reopened = open(f.rootDir);
    expectRevoked(reopened, kind, positive);
    const finalPositive = healthy(reopened, positive);
    if (kind === "NAMED") expectRead(reopened, WRITER, finalPositive);
    expectRows(f.rootDir, [...f.prior, revokeRecord(kind)]);
    expectOnlyRevoke(f.file, before, kind);
  });

  it.each(["UNKNOWN", "EMPTY"] as const)("AUTH-REFUSE-%s", (shape) => {
    const f = fixture();
    const invalid = {
      ...revokeRecord("FULL"), op: "grant",
      rights: shape === "UNKNOWN" ? ["authority-unsupported-right"] : []
    };
    appendFileSync(f.file, line(invalid));
    const before = readFileSync(f.file);
    // Shallow row acceptance is not service acceptance: normalizeRights yields no valid grant.
    expectRows(f.rootDir, [...f.prior, invalid]);
    let constructed: ManagedMemoryService | undefined;
    const error = caught(() => { constructed = open(f.rootDir); });
    expect(constructed === undefined, "a refused construction never returns a usable service").toBe(true);
    expectCode(error, "MMS_INVALID_GRANT");
    expect(readFileSync(f.file).equals(before), "refused load preserves the invalid authority bytes").toBe(true);
    // The existing live service has a real target, content and prior grants, not a blanket-denied fixture.
    const positive = write(f.service, WRITER, "authority live positive after refused load");
    expectRead(f.service, WRITER, positive);
    healthy(f.service, positive);
    revoke(f.service, "FULL");
    expectRevoked(f.service, "FULL", positive);
    healthy(f.service, positive);
    expectOnlyRevoke(f.file, before, "FULL");
    expectRows(f.rootDir, [...f.prior, invalid, revokeRecord("FULL")]);
    // A later supported revoke is not a repair: rehydrate still rejects the earlier invalid grant.
    let reopened: ManagedMemoryService | undefined;
    const reloadError = caught(() => { reopened = open(f.rootDir); });
    expect(reopened === undefined, "a later supported revoke cannot bypass an earlier reducer refusal").toBe(true);
    expectCode(reloadError, "MMS_INVALID_GRANT");
    expectOnlyRevoke(f.file, before, "FULL");
  });
});
