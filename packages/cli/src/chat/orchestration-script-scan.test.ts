import { describe, expect, it } from "vitest";
// Imported here, not inside the first test: vitest transforms every built core module this reaches, about 2,000, and
// that takes longer than a test's limit. The limit is for the scan.
import {
  loadOrchestrationScriptParser,
  readOrchestrationScriptAgents,
  scanOrchestrationScript,
} from "./orchestration-script-scan.js";

describe("scanOrchestrationScript refusals", () => {
  it.each([
    ['import x from "fs";', "import", "fs", 1, 1],
    ['const m = await import("node:fs");', "import", "fs", 1, 17],
    ['const m = await import("path");', "import", "import", 1, 17],
    ["const u = import.meta.url;", "import", "import", 1, 11],
    ['const fs = require("fs");', "require", "fs", 1, 12],
    ['const cp = require("child_process");', "require", "require", 1, 12],
    ["module.exports = 1;", "module", "require", 1, 1],
    ["exports.x = 1;", "exports", "require", 1, 1],
    ["process.binding('fs');", "process", "process", 1, 1],
    ["const p = globalThis.process;", "globalThis", "global", 1, 11],
    ["global.x = 1;", "global", "global", 1, 1],
    ["const t = Date.now();", "Date", "clock", 1, 11],
    ["const d = new Date();", "Date", "clock", 1, 15],
    ["const t = performance.now();", "performance", "clock", 1, 11],
    ["const r = Math.random();", "Math.random", "randomness", 1, 11],
    ["const r = crypto.getRandomValues(new Uint8Array(1));", "crypto", "randomness", 1, 11],
    ["setTimeout(() => 1, 5);", "setTimeout", "timer", 1, 1],
    ["setInterval(() => 1, 5);", "setInterval", "timer", 1, 1],
    ["setImmediate(() => 1);", "setImmediate", "timer", 1, 1],
    ["queueMicrotask(() => 1);", "queueMicrotask", "timer", 1, 1],
    ['eval("1");', "eval", "codegen", 1, 1],
    ['const f = Function("x");', "Function", "codegen", 1, 11]
  ])("refuses %s as %s (%s)", (source, token, reason, line, column) => {
    const findings = scanOrchestrationScript(source);
    expect(findings[0]).toMatchObject({ token, reason, line, column });
    expect(typeof findings[0]?.hint).toBe("string");
  });

  it("reports the line and column of a refusal on a later line", () => {
    const findings = scanOrchestrationScript('const a = await agent("x");\n  const b = Date.now();\n');
    expect(findings).toEqual([expect.objectContaining({ token: "Date", reason: "clock", line: 2, column: 13 })]);
  });

  it("returns at most ten findings", () => {
    const findings = scanOrchestrationScript(Array.from({ length: 15 }, () => "Date.now();").join("\n"));
    expect(findings).toHaveLength(10);
  });

  it("flags code inside template substitutions", () => {
    const findings = scanOrchestrationScript("const s = `at ${Date.now()} and ${`${Math.random()}`}`;");
    expect(findings.map((finding) => finding.token)).toEqual(["Date", "Math.random"]);
  });
});

describe("scanOrchestrationScript refusals through unicode escapes (lens sandbox findings)", () => {
  it.each([
    ["const d = \\u0044ate.now();", "Date", "clock"],
    ["const d = new \\u{44}ate();", "Date", "clock"],
    ["const r = Math.\\u0072andom();", "Math.random", "randomness"],
    ["const r = M\\u0061th.random();", "Math.random", "randomness"],
    ['const m = await imp\\u006frt("fs");', "import", "fs"],
    ["const p = pro\\u0063ess.env;", "process", "process"]
  ])("refuses the escaped identifier in %s as %s (%s)", (source, token, reason) => {
    const findings = scanOrchestrationScript(source);
    expect(findings[0]).toMatchObject({ token, reason, line: 1 });
  });
});

describe("scanOrchestrationScript allowances", () => {
  it("does not flag the words inside strings, comments, template text or regex literals", () => {
    const source = [
      'const a = "import require process Date.now() Math.random() eval";',
      "const b = 'globalThis setTimeout Function fs';",
      "// import fs from 'fs'; Date.now(); process.exit()",
      "/* require('fs'); new Date(); Math.random() */",
      "const c = `template text: Date.now() process require ${\"inner Date\"}`;",
      "const d = /import|require|Date\\.now|Math\\.random/g.test(a);",
      "return [a, b, c, d];"
    ].join("\n");
    expect(scanOrchestrationScript(source)).toEqual([]);
  });

  it("does not refuse constructor, random or other member names, self or Buffer", () => {
    const source = [
      "const o = { random: 1, constructor: 2, process: 3, Date: 4 };",
      "const r = o.random + o.constructor + o.process + o.Date;",
      "const self = 1; const Buffer = 2;",
      "const k = o?.random;",
      "return [r, self, Buffer, k, x.constructor.name];"
    ].join("\n");
    expect(scanOrchestrationScript(source)).toEqual([]);
  });

  it("accepts an ordinary orchestration script", () => {
    const source = [
      "const files = args.files;",
      "const notes = await parallel(files, (file) => agent(`Summarise ${file}`, { label: file }));",
      "log('done', notes.length);",
      "return notes;"
    ].join("\n");
    expect(scanOrchestrationScript(source)).toEqual([]);
  });
});

describe("readOrchestrationScriptAgents", () => {
  it.each([
    'return agent("local", { agent: "editor" }); function agent(value) { return value; }',
    'return ((agent) => agent("local", { agent: "editor" }))((value) => value);',
    'const { method: agent } = { method: (value) => value }; return agent("local", { agent: "editor" });',
    'try { throw (value) => value; } catch (agent) { return agent("local", { agent: "editor" }); }'
  ])("does not read agent options from a local binding in %s", async (source) => {
    await loadOrchestrationScriptParser();
    expect(readOrchestrationScriptAgents(source)).toEqual({ ids: [], computed: false });
  });

  it("reads unshadowed agent calls outside a local binding's block", async () => {
    await loadOrchestrationScriptParser();
    expect(readOrchestrationScriptAgents(`{
      const agent = (value) => value;
      agent("local", { agent: "scout" });
    }
    return await agent("review", { agent: "editor" });`)).toEqual({ ids: ["editor"], computed: false });
  });
});
