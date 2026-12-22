import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  detectReusableLogins,
  reusableLoginLabel,
  reusableLoginOffer,
  reusableLoginPaths
} from "./reusable-login.js";

function tempHome(): string {
  return mkdtempSync(path.join(tmpdir(), "omega-reuse-"));
}

function writeStore(home: string, rel: string, body: string): void {
  const file = path.join(home, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}

describe("detectReusableLogins", () => {
  it("finds nothing in an empty home", () => {
    expect(detectReusableLogins({ home: tempHome() })).toEqual([]);
  });

  it("detects a Codex login store", () => {
    const home = tempHome();
    writeStore(home, ".codex/auth.json", '{"tokens":{}}');
    expect(detectReusableLogins({ home })).toEqual(["codex"]);
  });

  it("detects a GitHub Copilot editor login store", () => {
    const home = tempHome();
    writeStore(home, ".config/github-copilot/apps.json", '{"github.com:Iv1.b507a08c87ecfe98":{}}');
    expect(detectReusableLogins({ home })).toEqual(["github-copilot"]);
  });

  it("detects a Claude Code credential store after Codex", () => {
    const home = tempHome();
    writeStore(home, ".codex/auth.json", "{}");
    writeStore(home, ".claude/.credentials.json", '{"claudeAiOauth":{}}');
    expect(detectReusableLogins({ home })).toEqual(["codex", "claude-code"]);
  });

  it("treats an EMPTY store as no login (a truncated file is not a credential)", () => {
    const home = tempHome();
    writeStore(home, ".codex/auth.json", "");
    expect(detectReusableLogins({ home })).toEqual([]);
  });

  it("treats a DIRECTORY at the store path as no login", () => {
    const home = tempHome();
    mkdirSync(path.join(home, ".codex", "auth.json"), { recursive: true });
    expect(detectReusableLogins({ home })).toEqual([]);
  });

  it("honours an explicit codexHome", () => {
    const home = tempHome();
    const codexHome = tempHome();
    writeFileSync(path.join(codexHome, "auth.json"), "{}");
    expect(detectReusableLogins({ home, codexHome })).toEqual(["codex"]);
  });

  it("does NOT let the ambient CODEX_HOME redirect a pinned home (isolation boundary)", () => {
    const home = tempHome();
    const elsewhere = tempHome();
    writeFileSync(path.join(elsewhere, "auth.json"), "{}");
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = elsewhere;
    try {
      expect(detectReusableLogins({ home })).toEqual([]);
      expect(reusableLoginPaths({ home })[0]!.file).toBe(path.join(home, ".codex", "auth.json"));
    } finally {
      if (previous === undefined) { delete process.env.CODEX_HOME; } else { process.env.CODEX_HOME = previous; }
    }
  });

  it("probes exactly one known path and never any other location", () => {
    const home = "/nowhere";
    expect(reusableLoginPaths({ home }).map((entry) => entry.file)).toEqual([
      path.join(home, ".codex", "auth.json"),
      path.join(home, ".claude", ".credentials.json"),
      path.join(home, ".config", "github-copilot", "apps.json")
    ]);
  });
});

describe("reusableLoginOffer", () => {
  it("is undefined when nothing was detected", () => {
    expect(reusableLoginOffer([])).toBeUndefined();
  });
  it("names one vendor", () => {
    expect(reusableLoginOffer(["codex"])).toBe("Continue with your ChatGPT (Codex) login");
  });
  it("labels the vendor by the product name the operator knows", () => {
    expect(reusableLoginLabel("codex")).toBe("ChatGPT (Codex)");
    expect(reusableLoginLabel("claude-code")).toBe("Anthropic Claude Code");
    expect(reusableLoginLabel("github-copilot")).toBe("GitHub Copilot (editor)");
  });
});

describe("reusableLoginPaths — environment edge cases", () => {
  it("a SET-BUT-BLANK CODEX_HOME falls back to <home>/.codex, never a relative path", () => {
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = "   ";
    try {
      const [codex] = reusableLoginPaths();
      expect(codex!.file.startsWith(path.sep)).toBe(true);
      expect(codex!.file).not.toBe(path.join("", "auth.json"));
      expect(codex!.file.endsWith(path.join(".codex", "auth.json"))).toBe(true);
    } finally {
      if (previous === undefined) { delete process.env.CODEX_HOME; } else { process.env.CODEX_HOME = previous; }
    }
  });

  it("a blank explicit codexHome also falls back rather than probing the cwd", () => {
    const home = tempHome();
    const [codex] = reusableLoginPaths({ home, codexHome: "" });
    expect(codex!.file).toBe(path.join(home, ".codex", "auth.json"));
  });
});
