/**
 * `omega memory conflict policy` flags. The store is set up first (not shown): three invoice rules
 * for one workspace, joined by two `contradicts` links into one cluster.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    for (const amount of ["50000", "10000", "25000"]) {
      cli.run(["put", "--content", `Invoices above ${amount} USD need a second signature.`, "--importance", "0.9",
        "--workspace-id", "acme"], setup);
    }
    cli.run(["link", "create", "--source-id", "{mem_2}", "--target-id", "{mem_1}", "--kind", "contradicts"], setup);
    cli.run(["link", "create", "--source-id", "{mem_3}", "--target-id", "{mem_1}", "--kind", "contradicts"], setup);
    cli.run(["conflicts", "--json"], setup);

    cli.run(["conflict", "policy"]);
    cli.run(["conflict", "policy", "--max-open-contradictions", "5"]);
    cli.run(["conflict", "policy", "--max-open-contradictions", "5", "--max-cluster-size", "1"]);
    cli.run([
      "conflict", "policy", "--max-open-contradictions", "5", "--reviewed-cluster", "{memconfcluster_1}",
      "--reviewer-id", "dana", "--reason", "Finance review"
    ]);
    cli.run(["conflict", "policy", "--strict"]);
    cli.run(["delete", "{mem_3}"]);
    cli.run(["conflict", "policy", "--max-open-contradictions", "5"]);
    cli.run(["conflict", "policy", "--max-open-contradictions", "5", "--allow-missing-endpoints"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
