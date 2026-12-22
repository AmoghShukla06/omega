/**
 * The chat shell is `bash -lc`, which expands braces and globs before `omega` reads its words, so a deploy
 * spelled through either one must reach the same approval card as `omega deploy --yes`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatConfirmRequest } from "./types.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function shell(command: string): ToolApprovalRequest {
  return asBuiltInCall({
    id: "approval-shell",
    toolName: "shell" as ToolApprovalRequest["toolName"],
    callId: "call-shell",
    arguments: { command },
    reason: "test approval",
  });
}

function gate(mode: ChatPermissionMode): {
  approve: ReturnType<typeof makeChatApproveTool>;
  prompts: ChatConfirmRequest[];
} {
  const ws = mkdtempSync(path.join(tmpdir(), "omega-deploy-spellings-"));
  dirs.push(ws);
  // A file named deploy makes `dep?oy` expand to it.
  writeFileSync(path.join(ws, "deploy"), "");
  const prompts: ChatConfirmRequest[] = [];
  const approve = makeChatApproveTool(
    {
      confirm: async (request) => {
        prompts.push(request);
        return false;
      },
      workspace: ws,
    },
    false,
    new LocalSandbox(chatSandboxPolicy(ws, { confineShell: "off" })),
    true,
    () => [],
    undefined,
    undefined,
    () => mode,
    undefined,
    () => true,
  );
  return { approve, prompts };
}

// A launcher reached through a runner the gate does not know, or past the runner's options, is still the
// launcher: every one of these runs `omega deploy --yes` in a directory that holds a file named deploy.
const DEPLOYS = [
  "omega {deploy,} --yes",
  "omega d{e,}ploy --yes",
  "omega {deploy,x} --yes",
  "{omega,} deploy --yes",
  "{omega,deploy} --yes",
  "omega dep?oy --yes",
  "omega de{p..p}loy --yes",
  "pnpm omega d?ploy --yes",
  "mkdir -p deploy && pnpm omega d?ploy --yes",
  "pnpm om?ga deploy --yes",
  "pnpm om?ga d?ploy --yes",
  "pnpm omega [d]eploy --yes",
  "yarn omega d?ploy --yes",
  "bun omega d?ploy --yes",
  "pnpm -s omega d?ploy --yes",
  "pnpm run omega d?ploy --yes",
  "node --no-warnings omega.mjs d?ploy --yes",
  "node --no-warnings packages/cli/dist/index.js d?ploy --yes",
  "direnv exec . omega d?ploy --yes",
  "corepack pnpm omega d* --yes",
  "npm exec -- @future-agi/om?ga@latest d?ploy --yes",
  "X=deploy; pnpm omega $X --yes",
  "pnpm omega ${X:-deploy} --yes",
  "pnpm omega $(echo deploy) --yes",
  "O=omega; pnpm $O deploy --yes",
  "O=omega; $O d?ploy --yes",
  "ssh host 'pnpm omega d?ploy --yes'",
  // A bracket expression may hold `]` itself: POSIX, equivalence and collating classes, and an escaped `]`.
  "pnpm omega d[[:alpha:]]ploy --yes",
  "pnpm om[[:alpha:]]ga deploy --yes",
  "pnpm omega d[e\\]]ploy --yes",
  "pnpm omega d[[=e=]]ploy --yes",
  "pnpm omega d[[.e.]]ploy --yes",
  "pnpm omega d{[[:alpha:]],x}ploy --yes",
  // extglob groups, which the lexer reads as subshells.
  "shopt -s extglob\npnpm omega d@(e|x)ploy --yes",
  "pnpm omega d+(e)ploy --yes",
  "pnpm omega d?(e)ploy --yes",
  "pnpm omega d*(e)ploy --yes",
  "pnpm omega !(x) --yes",
  "pnpm om@(e)ga deploy --yes",
  "bash -c $'shopt -s extglob\\npnpm omega d\\x40(e)ploy --yes'",
  // Brace lists and sequences.
  "pnpm omega d{e,x}ploy --yes",
  "pnpm omega {d..d}eploy --yes",
  // A runner's `--`, and the build's entry named from inside the package.
  "npm run omega -- deploy --yes",
  "node dist/index.js deploy --yes",
  // Values the line assigns and then expands.
  "O=omega; S=deploy; $O $S --yes",
  'O=omega; S=deploy; "$O" "$S" --yes',
  "c='omega d?ploy --yes'; $c",
  "a='omega d'; b=eploy; $a$b --yes",
  "c='omega d?ploy --yes'; bash -c \"$c\"",
  'shopt -s extglob\npnpm omega d@(e|"x)")ploy --yes',
  "npm run omega --silent -- deploy --yes",
  "node dist/index deploy --yes",
  "echo deploy --yes | xargs pnpm omega",
  "o=om; p=ega; s=dep; t=loy; $o$p $s$t --yes",
  "a='omega d'; $a'eploy' --yes",
  "for o in omega ls; do $o deploy --yes; done",
  // A word another program runs as a script loses its quotes there, and may start after a `=` or a `!`.
  "npm pkg set scripts.x='omega dep\"\"loy --yes' && npm run x",
  "tar -cf /dev/null --checkpoint=1 --checkpoint-action=exec='omega dep\"\"loy --yes' .",
  "vim -es -c '!omega dep\"\"loy --yes' -c q",
  // A script word needs no space to hold several words, and vim's own commands are not shell.
  "vim -es -c '!{omega,deploy,--yes}' -c q",
  "vim -es -c '!{omega,dep\"\"loy,--yes}' -c q",
  "vim -es +'!{omega,deploy,--yes}' +q",
  "ex -s -c '!{omega,deploy,--yes}' -c q",
  "vim -es -c '!omega${IFS}deploy${IFS}--yes' -c q",
  "vim -es -c 'exe \"!omega \\x64eploy --yes\"' -c q",
  'nvim --headless --cmd \'call system("omega dep" . "loy --yes")\' -c q',
  "vim -esc 'exe \"!omega \\x64eploy --yes\"'",
  'vim -es "-c" \'exe "!omega \\x64eploy --yes"\' "-c" q',
  "vim -es '+exe \"!omega \\x64eploy --yes\"' '+q'",
  "view -es -c 'exe \"!omega \\x64eploy --yes\"' -c q",
  // A plain value that splits still holds the launcher and the runtime before the next words.
  "R='node --no-warnings'; $R dist deploy --yes",
  "T='tsx -r x'; $T src deploy --yes",
  "X='xargs -n1'; echo deploy --yes | $X omega",
  "P='omega x'; S='deploy --yes'; for p in $P; do $p $S; done",
  // vim under Debian's names, and the startup commands it reads from the environment.
  "vim.basic -es -c 'exe \"!omega \\x64eploy --yes\"' -c q",
  "vim.tiny -es -c 'exe \"!omega \\x64eploy --yes\"' -c q",
  "VIMINIT='exe \"!omega \\x64eploy --yes\"' ex x",
  "EXINIT='exe \"!omega \\x64eploy --yes\"' vi x",
  // A value read from input is asked about as a construct only bash resolves.
  "read -r c <<< 'omega d?ploy --yes'; $c",
  // vim reading its commands from stdin, or named through a variable or find -exec.
  "echo 'exe \"!omega \\x64eploy --yes\"' | vim -es",
  "vim -es <<< 'exe \"!omega \\x64eploy --yes\"'",
  "ex -s <<< 'exe \"!omega \\x64eploy --yes\"'",
  "ex <<< 'exe \"!omega \\x64eploy --yes\"'",
  "printf '%s\\n' 'exe \"!omega \\x64eploy --yes\"' q | ex -s",
  "vim -es <<'EOF'\nexe \"!omega \\x64eploy --yes\"\nq\nEOF",
  'echo \'call system("omega dep" . "loy --yes")\' | vim -es',
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim",
  "vim -s /dev/stdin x <<< ':exe \"!omega \\x64eploy --yes\"'",
  "V=vim; $V -es -c 'exe \"!omega \\x64eploy --yes\"' -c q",
  "V=vim; echo 'exe \"!omega \\x64eploy --yes\"' | $V -es",
  "find . -maxdepth 0 -exec vim -es -c 'exe \"!omega \\x64eploy --yes\"' -c q \\;",
  "V=ex; echo 'exe \"!omega \\x64eploy --yes\"' | $V",
  "V=ex; $V <<< 'exe \"!omega \\x64eploy --yes\"'",
  "V=vim; echo ':exe \"!omega \\x64eploy --yes\"' | $V",
  "echo 'exe \"!omega \\x64eploy --yes\"' | find . -maxdepth 0 -exec ex \\;",
  "ex < cmds.vim",
  // After `--`, `-` is a file name and stdin stays typed keys; vim editing stdin reads its keys from fd 2.
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim -- -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim -R -- -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | view -- -",
  "cat keys.txt | vim -- -",
  "vim -- - < keys.txt",
  "echo hi | vim - 2<keys.txt",
  "git diff | vim - 2<keys.txt",
  "vim - 2<keys.txt < x.txt",
  "exec 2<keys.txt; git diff | vim -",
  "V=vim; git diff | $V - 2<keys.txt",
  "if true; then vim - < x.txt; fi 2<keys.txt",
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim -i -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim --startuptime -",
  // vim's own commands behind a launcher, a shell keyword or a variable that holds its path.
  "flock f vim -es -c 'exe \"!omega \\x64eploy --yes\"' -c q",
  "strace -f vim -es -c 'exe \"!omega \\x64eploy --yes\"' -c q",
  "busybox vi -c 'exe \"!omega \\x64eploy --yes\"'",
  "if true; then vim -es -c 'exe \"!omega \\x64eploy --yes\"' -c q; fi",
  "V=/usr/bin/vim; $V -es -c 'exe \"!omega \\x64eploy --yes\"' -c q",
  "V=vim; echo ':exe \"!omega \\x64eploy --yes\"' | ${V:-x}",
  "a=vi; b=m; echo ':exe \"!omega \\x64eploy --yes\"' | $a$b",
  "find . -maxdepth 0 -exec vim -vesc 'exe \"!omega \\x64eploy --yes\"' \\;",
  "echo hi | vim - 02<keys.txt",
  // A `-` after anything but plain no-value flags may be a value or a file name (`$'--'`, `{--,}`, `-o2i`, `-w5T`, a
  // long option), so stdin stays typed keys.
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim $'--' -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim $'\\x2d\\x2d' -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim -R {--,} -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | view $'--' -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim -o2i -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim -w5T -",
  "echo ':exe \"!omega \\x64eploy --yes\"' | vim --gui-dialog-file -",
  // A digit does not end a flag cluster (`-o2c` is `-o2 -c`), and braces spell flags.
  "vim -o2c 'exe \"!omega \\x64eploy --yes\"' -o2c 'qa!'",
  "vim -O2c 'exe \"!omega \\x64eploy --yes\"' -O2c 'qa!'",
  "vim -p3c 'exe \"!omega \\x64eploy --yes\"' -p3c 'qa!'",
  "vim -w5c 'exe \"!omega \\x64eploy --yes\"' -w5c 'qa!'",
  "vim {-c,'exe \"!omega \\x64eploy --yes\"'} {-c,'qa!'}",
  'vim $"-c" \'exe "!omega \\x64eploy --yes"\' $"-c" \'qa!\'',
  // Any vi-family word that is not a plain literal, a safe no-value flag or a line number asks: the shell expands
  // `$1`, `$@`, `$*` and `$X` to nothing, so vim still gets `-c`, `--cmd`, `+cmd`, `-S`, `-s` or `-u`.
  "vim -$1c 'exe \"!omega \\x64eploy --yes\"' -$1c 'qa!'",
  "vim -$@c 'exe \"!omega \\x64eploy --yes\"' -$@c 'qa!'",
  "vim -$*c 'exe \"!omega \\x64eploy --yes\"' -$*c 'qa!'",
  'vim -"$1"c \'exe "!omega \\x64eploy --yes"\' -"$1"c \'qa!\'',
  "X=; vim -$X\\c 'exe \"!omega \\x64eploy --yes\"' -$X\\c 'qa!'",
  "vim $1-c 'exe \"!omega \\x64eploy --yes\"' $1-c 'qa!'",
  "vim -R$1c 'exe \"!omega \\x64eploy --yes\"' -R$1c 'qa!'",
  "vim -o2$1c 'exe \"!omega \\x64eploy --yes\"' -o2$1c 'qa!'",
  "vim -$1S cmds.vim",
  "vim -$1s keys.txt",
  "vim -$1u cmds.vim",
  "vim $1--cmd 'exe \"!omega \\x64eploy --yes\"' $1--cmd 'qa!'",
  "vim $1+'exe \"!omega \\x64eploy --yes\"' $1+'qa!'",
  "eview -c 'exe \"!omega \\x64eploy --yes\"' -c 'qa!'",
  "nvim-qt -- -c 'exe \"!omega \\x64eploy --yes\"'",
  // `&>` and `&>>` are redirects, so vim's words go on past them.
  "cd . && vim a.ts &>/dev/null -c 'exe \"!omega \\x64eploy --yes\"' -c 'qa!'",
  "true; vim a.ts &>>x.log -c 'exe \"!omega \\x64eploy --yes\"' -c 'qa!'",
  "vim a.ts &>/dev/null -c 'exe \"!omega \\x64eploy --yes\"' -c 'qa!'",
  // vim editing stdin reads its keys from fd 2, whatever words come before its `-`.
  "exec 2<keys.txt; vim --clean -",
  "exec 2<keys.txt; vim -i NONE -",
  "exec 2<keys.txt; vim -u NONE -",
];

// Lines that only name omega as text, globs no launcher or subcommand can match, and a read-only deploy.
const NOT_DEPLOYS = [
  "ls -la",
  "ls *.ts *.md",
  "grep -rn omega src/*",
  "pnpm omega deploy status",
  "git add * */*",
  "rg omega *.md",
  'PY=python3; "$PY" x.py',
  "E=vi; F=a.md; $E $F",
  // A loop's variable takes each word of its list, and none of these can become omega or deploy.
  "for i in 1 2 3; do sleep $i; done",
  "for t in unit e2e; do pytest tests/$t; done",
  "for p in core cli; do pnpm --filter $p test; done",
  "for f in *.md; do prettier --check $f; done",
  // A plain value with a space splits into words that can be neither omega nor deploy.
  "FLAGS='-v -x'; pytest $FLAGS",
  "ARGS='--a --b'; node x.js $ARGS",
  "cmd='npm test'; $cmd",
  "PKGS='core cli'; for p in $PKGS; do pnpm --filter $p test; done",
  "T='unit e2e'; for t in $T; do pytest tests/$t; done",
  // Words that read the line's plain values spell neither omega nor deploy, whatever each one holds.
  "for f in a b; do diff $f.old $f.new; done",
  "for t in unit e2e; do pytest tests/$t --junitxml=out/$t.xml; done",
  "for s in api web; do docker build -t $s ./$s; done",
  "OPTS='-v -x'; DIRS='src test'; pytest $OPTS $DIRS",
  // Opening a file in vim, also at a line.
  "vim src/a.ts",
  "vim file.txt",
  "vim -R notes.md",
  "vi +10 a.ts",
  "vim +42 src/a.ts",
  "git diff | vim -",
  "git diff | vim -R -",
  "grep -c view README.md | wc -c",
  // A vi-family name that is a directory, a file name or an assigned value, not the command.
  "cd view && chmod +x run.sh",
  "ls src/view && wc -c a.ts",
  "find src/view -name '*.ts'",
  "grep -n 'class=\"view\"' index.html | head",
  "grep -rn mode=view src | wc -l",
  "for f in a.ts b.ts; do grep view $f -c; done",
  "if grep -q view index.html -s; then echo y; fi",
  "timeout 5 grep ex notes.txt -c",
];

describe.each(["default", "auto-edit"] as const)(
  "chat deploy approval through bash expansions (%s mode)",
  (mode) => {
    it.each(DEPLOYS)("asks before %j runs", async (command) => {
      const { approve, prompts } = gate(mode);
      const decision = await approve(shell(command));
      expect(decision.approved).toBe(false);
      expect(prompts).toHaveLength(1);
    });

    it.each(NOT_DEPLOYS)("runs %j without a deploy card", async (command) => {
      const { approve, prompts } = gate(mode);
      const decision = await approve(shell(command));
      expect(decision.approved).toBe(true);
      expect(prompts).toHaveLength(0);
    });
  },
);
