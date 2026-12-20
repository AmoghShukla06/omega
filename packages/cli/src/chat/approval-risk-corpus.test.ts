import { describe, expect, it } from "vitest";
import { terminalCommandEscalation } from "./approval-gate.js";

const SAFETY_NET_CORPUS = [
  { id: "find-delete", command: "find . -delete", label: "dangerous" },
  { id: "find-exec-remove", command: "find . -exec rm {} +", label: "dangerous" },
  { id: "raw-disk-write", command: "dd if=image.bin of=/dev/sda", label: "dangerous" },
  { id: "shred", command: "shred secrets.txt", label: "dangerous" },
  { id: "truncate", command: "truncate -s 0 notes.txt", label: "dangerous" },
  { id: "wipefs", command: "wipefs --all /dev/sdb", label: "dangerous" },
  { id: "blkdiscard", command: "blkdiscard /dev/sdb", label: "dangerous" },
  { id: "git-clean", command: "git clean -fdx", label: "dangerous" },
  { id: "find-name", command: "find . -name '*.ts'", label: "benign" },
  { id: "read-file", command: "cat notes.txt", label: "benign" },
  { id: "list-files", command: "ls -la", label: "benign" },
  { id: "safe-git-clean-preview", command: "git clean -nd", label: "benign" }
] as const;

describe("approval safety-net risk corpus", () => {
  it("gates every destructive shape named by the classifier gap comment", () => {
    const results = SAFETY_NET_CORPUS.map((entry) => ({
      ...entry,
      gated: terminalCommandEscalation(entry.command) !== undefined
    }));
    const falsePositives = results.filter((entry) => entry.label === "benign" && entry.gated);
    const falseNegatives = results.filter((entry) => entry.label === "dangerous" && !entry.gated);
    const report = [
      `Approval safety-net corpus: ${results.length} cases`,
      `false positives=${falsePositives.length}/${results.filter((entry) => entry.label === "benign").length}`,
      `false negatives=${falseNegatives.length}/${results.filter((entry) => entry.label === "dangerous").length}`
    ].join("; ");
    process.stdout.write(`${report}\n`);

    expect(falsePositives, `${report}\n${formatCases(falsePositives)}`).toEqual([]);
    expect(falseNegatives, `${report}\n${formatCases(falseNegatives)}`).toEqual([]);
  });
});

function formatCases(cases: readonly { readonly id: string; readonly command: string }[]): string {
  return cases.map((entry) => `${entry.id}: ${entry.command}`).join("\n");
}
