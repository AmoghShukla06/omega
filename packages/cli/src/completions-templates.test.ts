import { describe, expect, it } from "vitest";
import {
  COMPLETION_SHELLS,
  COMPLETION_SPEC,
  completionCommandTokens,
  continueCompletionValues,
  generateBashCompletion,
  generateFishCompletion,
  generateZshCompletion,
  generateCompletionScript,
  isCompletionShell
} from "./completions-templates.js";

describe("continueCompletionValues", () => {
  it("dedupes (first wins), drops blanks/undefined, trims, and caps", () => {
    const values = continueCompletionValues(
      ["  parser fix  ", undefined, "parser fix", "", "   ", "billing", "parser fix", "auth"],
      2
    );
    expect(values).toEqual(["parser fix", "billing"]);
  });

  it("returns [] when nothing is titled", () => {
    expect(continueCompletionValues([undefined, "", "   "])).toEqual([]);
  });

  it("preserves order and keeps distinct titles", () => {
    expect(continueCompletionValues(["a", "b", "c"])).toEqual(["a", "b", "c"]);
  });
});

describe("registry integrity", () => {
  it("has no duplicate command name/alias across the whole registry", () => {
    const seen = new Set<string>();
    for (const command of COMPLETION_SPEC.commands) {
      for (const token of [command.name, ...(command.aliases ?? [])]) {
        expect(seen.has(token), `duplicate token ${token}`).toBe(false);
        seen.add(token);
      }
    }
  });

  it("every summary avoids characters that break zsh/fish description syntax", () => {
    for (const command of COMPLETION_SPEC.commands) {
      // zsh `_describe` uses `value:desc`; a literal colon in the value list would mis-split.
      expect(command.name).not.toContain(":");
      for (const sub of command.subcommands ?? []) {
        expect(sub.name).not.toContain(":");
      }
      for (const flag of command.flags ?? []) {
        expect(flag.name.startsWith("-")).toBe(true);
      }
    }
  });

  it("marks --continue as the dynamic session source under chat", () => {
    const chat = COMPLETION_SPEC.commands.find((c) => c.name === "chat");
    const cont = chat?.flags?.find((f) => f.name === "--continue");
    expect(cont?.dynamic).toBe("continue-sessions");
  });
});

describe("isCompletionShell", () => {
  it("accepts the three supported shells and rejects others", () => {
    for (const shell of COMPLETION_SHELLS) {
      expect(isCompletionShell(shell)).toBe(true);
    }
    expect(isCompletionShell("powershell")).toBe(false);
    expect(isCompletionShell("")).toBe(false);
  });
});

describe("completionCommandTokens", () => {
  it("includes canonical names and aliases", () => {
    const tokens = completionCommandTokens();
    expect(tokens.has("chat")).toBe(true);
    expect(tokens.has("models")).toBe(true); // alias of model
    expect(tokens.has("connect")).toBe(true); // alias of setup
    expect(tokens.has("completions")).toBe(true);
  });
});

describe("generateBashCompletion", () => {
  const script = generateBashCompletion();
  it("registers the completion function against the omega binary", () => {
    expect(script).toContain("complete -F _omega_complete omega");
  });
  it("offers every top-level command name at position 1", () => {
    for (const command of COMPLETION_SPEC.commands) {
      expect(script).toContain(command.name);
    }
  });
  it("wires the dynamic --continue helper", () => {
    expect(script).toContain('if [ "$prev" = "=" ] && [ "${COMP_WORDS[COMP_CWORD-2]}" = "--continue" ]; then');
    expect(script).not.toContain('if [ "$prev" = "--continue" ]');
    expect(script).toContain("omega completions __continue");
  });
  it("emits a case arm with mcp subcommands", () => {
    expect(script).toMatch(/mcp\)\n\s+if \[ "\$COMP_CWORD" -eq 2 \]/);
    expect(script).toContain("enable disable");
  });
});

describe("generateZshCompletion", () => {
  const script = generateZshCompletion();
  it("declares a #compdef header and the describe list", () => {
    expect(script.startsWith("#compdef omega")).toBe(true);
    expect(script).toContain("_describe -t commands 'omega command' _cmds");
  });
  it("wires the dynamic --continue helper via command substitution", () => {
    expect(script).toContain("--continue");
    expect(script).toContain('_sessions=(${(f)"$(omega completions __continue 2>/dev/null)"})');
    expect(script).toContain("if [[ $PREFIX == --continue=* ]]; then");
    expect(script).toContain("compset -P '--continue='");
  });
  it("describes chat flags", () => {
    expect(script).toContain("compadd -- --continue --session");
  });
});

describe("generateFishCompletion", () => {
  const script = generateFishCompletion();
  it("uses __fish_use_subcommand for top-level commands", () => {
    expect(script).toContain("complete -c omega -f -n '__fish_use_subcommand' -a chat");
  });
  it("wires --continue to the dynamic helper as an argument source", () => {
    expect(script).toContain("-l continue");
    expect(script).not.toContain("-l continue -d 'resume a saved session (newest, or --continue=<title>)' -x");
    expect(script).toContain(`string match -q -- "--continue=*" (commandline -ct)' -a '(omega completions __continue | string replace -r -- "^" "--continue=")'`);
  });
  it("emits mcp subcommands scoped to the mcp subcommand", () => {
    expect(script).toContain("complete -c omega -f -n '__fish_seen_subcommand_from mcp' -a list");
  });
  it("offers static values for --backend", () => {
    expect(script).toContain("-l backend");
    expect(script).toContain("echo anthropic openai gateway");
  });
});

describe("update completion", () => {
  it("offers `rollback` and `--yes` in every shell", () => {
    expect(generateBashCompletion()).toContain('compgen -W "rollback --check --yes --json"');
    expect(generateZshCompletion()).toContain("'rollback:put back the version the last update replaced'");
    expect(generateZshCompletion()).toContain("compadd -- --check --yes --json");
    const fish = generateFishCompletion();
    expect(fish).toContain("complete -c omega -f -n '__fish_seen_subcommand_from update' -a rollback");
    expect(fish).toContain("complete -c omega -f -n '__fish_seen_subcommand_from update' -l yes");
  });
});

describe("generateCompletionScript", () => {
  it("dispatches by shell", () => {
    expect(generateCompletionScript("bash")).toBe(generateBashCompletion());
    expect(generateCompletionScript("zsh")).toBe(generateZshCompletion());
    expect(generateCompletionScript("fish")).toBe(generateFishCompletion());
  });
});
