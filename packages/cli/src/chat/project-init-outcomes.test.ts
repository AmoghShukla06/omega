import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { handleProjectInitCommand, type ProjectInitSandbox } from "./project-init-surface.js";

function sandbox() {
  const readFile = vi.fn(async (target: string) => {
    if (["AGENTS.md", "CLAUDE.md", ".omega/instructions.md"].includes(target)) return "INSTRUCTION_EXCERPT_MARKER";
    if (target === "package.json") return '{"name":"fixture-project"}';
    throw new Error("not found");
  });
  const value: ProjectInitSandbox = {
    listFiles: async (target) => {
      if (target === ".") return ["src", "package.json", "AGENTS.md", "CLAUDE.md", ".omega"];
      if (target === "src" || target === ".omega") return [];
      throw new Error("not a directory");
    },
    readFile
  };
  return { value, readFile };
}

async function run(outcome: "created" | "skipped-existing" | "failed", json: boolean) {
  const memory = new InMemoryMemoryStore();
  if (outcome === "skipped-existing") {
    await memory.put({
      scope: "workspace", workspaceId: "fixture-project", agentId: "fixture-agent",
      content: "Existing summary", tags: ["project", "init", "structure"], importance: 0.7,
      metadata: { projectId: "fixture-project", kind: "project-init" }
    });
  }
  if (outcome === "failed") vi.spyOn(memory, "put").mockRejectedValue(new Error("fixture write failure"));
  const output: string[] = [];
  await handleProjectInitCommand({
    sandbox: sandbox().value, memory, projectId: "fixture-project", agentId: "fixture-agent",
    io: { stdout: { write: (chunk: string) => { output.push(chunk); return true; } } }, json
  });
  return { text: output.join(""), memory };
}

describe("/init memory-write output", () => {
  it.each([
    // Fixture workspace includes an existing AGENTS.md, which /init counts as skipped-existing without overwriting.
    ["created", "initialized project memory (saved)", { created: 1, skipped: 1, failed: 0 }],
    ["skipped-existing", "project memory not saved: a summary already exists", { created: 0, skipped: 2, failed: 0 }],
    ["failed", "project memory not saved: write failed", { created: 0, skipped: 1, failed: 1 }]
  ] as const)("plain text agrees with the %s JSON write receipt", async (outcome, message, counts) => {
    const plain = await run(outcome, false);
    const json = await run(outcome, true);
    const receipt = JSON.parse(json.text).projectInit;
    expect(receipt.writes.memory.status).toBe(outcome);
    expect(receipt.writes.agentsMd.status).toBe("skipped-existing");
    expect(receipt.counts).toEqual(counts);
    expect(plain.text).toContain(message);
    expect(plain.text).toContain(`\n  \u270e ${message} \u00b7 2 dirs, 3 files, 1 signal(s) scanned.\n`);
    if (outcome !== "created") expect(plain.text).not.toContain("initialized project memory");
    expect(plain.text).not.toContain("Later turns in this project will recall");
    expect(plain.text).toContain("Project scan complete; inspect stored records with /memory.");
    const records = await plain.memory.list("workspace");
    expect(records).toHaveLength(outcome === "failed" ? 0 : 1);
    if (outcome === "skipped-existing") expect(records[0]!.content).toBe("Existing summary");
  });
});

describe("/init does not read instruction files without the session trust grant", () => {
  for (const trust of [false, undefined, true]) {
    it(`trust grant ${String(trust)} controls reads, not the structure scan`, async () => {
      const fixture = sandbox();
      const memory = new InMemoryMemoryStore();
      const output: string[] = [];
      // A spread keeps this red-first test compilable against the old interface.
      const gate = trust === undefined ? {} : { getTrustAllowsFileInstructions: () => trust };
      await handleProjectInitCommand({
        sandbox: fixture.value, memory, projectId: "fixture-project", agentId: "fixture-agent",
        io: { stdout: { write: (chunk: string) => { output.push(chunk); return true; } } }, json: true,
        ...gate
      });
      const records = await memory.list("workspace");
      expect(records).toHaveLength(1);
      expect(records[0]!.content).toContain("AGENTS.md");
      expect(records[0]!.content).toContain("fixture-project");
      const reads = fixture.readFile.mock.calls.map(([target]) => target);
      if (trust === true) {
        expect(reads).toEqual(["package.json", "AGENTS.md", "CLAUDE.md", ".omega/instructions.md"]);
        expect(records[0]!.content).toContain("INSTRUCTION_EXCERPT_MARKER");
      } else {
        expect(reads).toEqual(["package.json"]);
        expect(records[0]!.content).not.toContain("INSTRUCTION_EXCERPT_MARKER");
        const receipt = JSON.parse(output.join("")).projectInit;
        expect(receipt.instructions.status).toBe("withheld");
        expect(receipt.instructions.files).toEqual([]);
        expect(output.join("")).not.toContain("INSTRUCTION_EXCERPT_MARKER");
      }
    });
  }
});
