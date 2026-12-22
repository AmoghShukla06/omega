/**
 * Erase every record of one user as one request: `omega memory erase --user <id>` selects the records the user owns
 * (and, with `--sessions`, the records of those sessions), erases them in one set and writes one receipt per record.
 * A byte-identical copy held by another record of the same request verifies; a copy the request held in another form
 * (a turn that holds a remembered fact) verifies on the re-check after the set; a copy held outside it reads
 * verified=false, the line names the record that holds it, and the command exits 3. Synthetic data only. Prints the transcript the page shows.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

/** The receipt files a run wrote under the session directory: name, mode and parsed body. */
export interface ReceiptFile {
  readonly name: string;
  readonly mode: number;
  readonly receipt: Record<string, unknown>;
}

function receiptFiles(dir: string): ReceiptFile[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return names.map((name) => ({
    name,
    mode: statSync(path.join(dir, name)).mode & 0o777,
    receipt: JSON.parse(readFileSync(path.join(dir, name), "utf8")) as Record<string, unknown>
  }));
}

export async function main() {
  const cli = new MemoryCliSession();
  const receiptDir = path.join(cli.dir, ".omega", "erase-receipts");
  try {
    const dana = ["--scope", "user", "--owner-id", "dana"];
    cli.run(["put", "--content", "Dana's locker code is 4417.", "--importance", "0.6", ...dana, "--session-id", "dana-1"]);
    cli.run(["put", "--content", "Dana's locker code is 4417.", "--importance", "0.6", ...dana, "--session-id", "dana-2"]);
    cli.run(["put", "--content", "Dana walks to work on Tuesdays.", "--importance", "0.4", "--scope", "session", "--session-id", "dana-2"]);
    cli.run(["put", "--content", "Ezra's desk is by the window.", "--importance", "0.4", "--scope", "user", "--owner-id", "ezra"]);
    cli.run(["erase", "--user", "dana", "--sessions", "dana-2", "--dry-run"]);
    const afterDryRun = { store: cli.readJson<StoreFile>(), receipts: receiptFiles(receiptDir) };
    cli.run(["erase", "--user", "dana", "--sessions", "dana-2", "--requested-by", "dpo@acme.example"]);
    const afterErase = { store: cli.readJson<StoreFile>(), receipts: receiptFiles(receiptDir) };
    cli.run(["list"]);
    // the copy counts because the erasure could own it: a record with no owner in Fay's own workspace (front-desk).
    cli.run(["put", "--content", "Fay's badge number is 0042.", "--importance", "0.5", "--scope", "user", "--owner-id", "fay", "--workspace-id", "front-desk"]);
    cli.run(["put", "--content", "Fay's badge number is 0042.", "--importance", "0.5", "--workspace-id", "front-desk"]);
    cli.run(["erase", "--user", "fay"]);
    const afterOutside = { store: cli.readJson<StoreFile>(), receipts: receiptFiles(receiptDir) };
    cli.run(["delete", "{mem_6}", "--erase"]);
    cli.run(["delete", "{mem_5}", "--erase"]);
    // A copy inside the request in another form: a chat turn that holds a remembered fact in its text. The fact's first pass
    // reads verified=false while the turn is live; the re-check after the set verifies it in the same command.
    cli.run(["put", "--content", "Gus parks in bay 12.", "--importance", "0.9", "--workspace-id", "gus", "--tag", "user-fact", "--metadata", '{"origin":"assistant-remember-tool","sessionId":"gus-1"}']);
    cli.run(["put", "--content", "Please remember this: Gus parks in bay 12.", "--importance", "0.4", "--workspace-id", "gus", "--tag", "conversation", "--metadata", '{"sessionId":"gus-2","checkpointSource":"omega-chat/turn-checkpoint"}']);
    const beforeRecheck = receiptFiles(receiptDir).length;
    cli.run(["erase", "--workspace-id", "gus"]);
    const afterRecheck = { store: cli.readJson<StoreFile>(), receipts: receiptFiles(receiptDir), before: beforeRecheck };
    // A later process (as after a restart) re-checks every receipt in the folder against the store as it reads at that call.
    // Fay's receipt reads verified=false on disk, so it fails; a new receipt for that erased id then verifies.
    cli.run(["erase", "--verify-receipts"]);
    cli.run(["delete", "{mem_5}", "--erase", "--receipt-out", ".omega/erase-receipts/{mem_5}.json"]);
    cli.run(["erase", "--verify-receipts"]);
    // The text of an erased record put back under another record: that receipt fails, by id, and the command exits 3.
    cli.run(["put", "--content", "Dana walks to work on Tuesdays.", "--importance", "0.4", "--scope", "session", "--session-id", "dana-9"]);
    cli.run(["erase", "--verify-receipts"]);
    // The digest is keyed under the store's random data key, so it differs on every run.
    const transcript = cli.transcript.replace(/sha256=[0-9a-f]{12}…/g, "sha256=<12 hex>…");
    console.log(transcript);
    return {
      transcript,
      runs: cli.runs,
      ids: { dana: [cli.real("mem_1"), cli.real("mem_2"), cli.real("mem_3")], ezra: cli.real("mem_4"), fay: cli.real("mem_5"), copy: cli.real("mem_6"), gus: [cli.real("mem_7"), cli.real("mem_8")], putBack: cli.real("mem_9") },
      afterDryRun,
      afterErase,
      afterOutside,
      afterRecheck,
      store: cli.readJson<StoreFile>()
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
