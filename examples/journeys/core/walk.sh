#!/usr/bin/env bash
# The core journey, as a brand-new user walks it, against a local scripted model:
# install the CLI from a packed tarball, omega chat in a fresh folder (line mode and the
# full-screen chat under a real pseudo-terminal), the trust card answered both ways, the agent
# reading a file with a tool, then omega runs and the run's trace.
# Usage: examples/journeys/core/walk.sh [work-dir]
#   Each run writes to a fresh core-walk.XXXXXX directory under [work-dir] (default <checkout>/.omega/journeys).
#   WALK_SKIP_BUILD=1 skips `pnpm -r --sort build` (the bundle and the pack still run).
# Every step prints what it checks; the first failed check exits 1. No provider is contacted.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
# Each run gets a fresh directory under the given parent (default: the checkout's ignored .omega/ tree),
# so a rerun reuses no model URL, project, trace or install prefix of an earlier one.
parent="${1:-$repo/.omega/journeys}"
mkdir -p "$parent"
work="$(mktemp -d "$(cd "$parent" && pwd)/core-walk.XXXXXX")"
node_bin="$(dirname "$(command -v node)")"

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'walk: FAILED: %s\n' "$*" >&2; exit 1; }
expect_in() { # expect_in <file> <text> <what>
  grep -F -q -- "$2" "$1" || fail "$3: '$2' is not in $1"
  printf '   ok: %s\n' "$3"
}

step "1. Install: build, bundle, npm pack, npm install into a fresh prefix and HOME"
if [ "${WALK_SKIP_BUILD:-0}" != "1" ]; then
  (cd "$repo" && pnpm -r --sort build) > "$work/build.log" 2>&1 || fail "pnpm -r --sort build (see $work/build.log)"
fi
(cd "$repo" && pnpm --filter @omega/cli bundle) > "$work/bundle.log" 2>&1 || fail "pnpm --filter @omega/cli bundle (see $work/bundle.log)"
# README step 1 creates the pack folder first (mkdir -p /tmp/omega-pack): npm pack does not create it.
mkdir -p "$work/pack"
(cd "$repo/packages/cli/dist-bundle" && npm pack --silent --pack-destination "$work/pack") > "$work/pack.log" 2>&1 || fail "npm pack (see $work/pack.log)"
tarball="$(find "$work/pack" -name '*.tgz' -print -quit)"
[ -n "$tarball" ] || fail "npm pack wrote no tarball (see $work/pack.log)"
export HOME="$work/home"
mkdir -p "$HOME"
# The walk is local: no inherited Omega home, profile or Studio connection reaches it.
export OMEGA_HOME="$HOME/.omega"
unset OMEGA_PROFILE OMEGA_RUNS_SERVER OMEGA_RUNS_TOKEN_FILE OMEGA_TRACES_SERVER OMEGA_TRACES_TOKEN_FILE OMEGA_CHAT_LIVE
unset OMEGA_VERTEX_CREDS OMEGA_VERTEX_SA GOOGLE_APPLICATION_CREDENTIALS OMEGA_PROVIDERS_FILE OMEGA_TRACE_FILE
npm i -g --prefix "$work/omega-user" "$tarball" > "$work/install.log" 2>&1 || fail "npm i -g (see $work/install.log)"
export PATH="$work/omega-user/bin:$node_bin:$PATH"
export OMEGA_NO_UPDATE_CHECK=1 OMEGA_OFFLINE=1 OMEGA_MODELS_DEV_REFRESH=0
omega --version > "$work/version.txt" || fail "omega --version"
printf '   omega --version: %s\n' "$(cat "$work/version.txt")"
omega --help > "$work/help.txt" || fail "omega --help"
expect_in "$work/help.txt" "omega chat" "omega --help lists omega chat"

step "2. Model: a scripted OpenAI-compatible endpoint on 127.0.0.1"
node "$here/fake-model.mjs" "$work/model-url" "$work/model-requests.log" > "$work/model.log" 2>&1 &
model_pid=$!
trap 'kill "$model_pid" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do [ -s "$work/model-url" ] && break; sleep 0.1; done
[ -s "$work/model-url" ] || fail "the fake model did not start (see $work/model.log)"
export OMEGA_MODEL_BASE_URL="$(cat "$work/model-url")" OMEGA_MODEL=fake-model OMEGA_MODEL_API_KEY=local-walk-key
printf '   OMEGA_MODEL_BASE_URL=%s\n' "$OMEGA_MODEL_BASE_URL"

step "3. Chat in a fresh folder, line mode (the prompt piped in)"
mkdir -p "$HOME/proj"
cd "$HOME/proj"
echo hello > notes.txt
echo "what is in notes.txt?" | OMEGA_TRACE_FILE=.omega/trace.json omega chat --backend gateway > "$work/chat-line.txt" 2> "$work/chat-line.err" \
  || fail "omega chat in line mode (see $work/chat-line.txt and $work/chat-line.err)"
expect_in "$work/chat-line.txt" "◦ read notes.txt" "the reply shows the tool call"
expect_in "$work/chat-line.txt" "→ 1 line" "the tool's result: one line read"
expect_in "$work/chat-line.txt" "notes.txt says: hello" "the final answer"
expect_in "$work/chat-line.txt" "session saved — resume: omega chat --continue" "the session is saved"

step "4. The full-screen chat under a pty: the trust card, accepted"
mkdir -p "$HOME/proj-tui"
echo hello > "$HOME/proj-tui/notes.txt"
node "$here/pty-walk.mjs" accept "$HOME/proj-tui" "$work/chat-tui-accept.txt" || fail "full-screen chat, trust accepted"
expect_in "$work/chat-tui-accept.txt" "New directory — trust check" "the trust card shows in an untrusted folder"
expect_in "$work/chat-tui-accept.txt" "Directory trusted for this session (answer not saved)" "↑ then Enter trusts it for this session"
expect_in "$work/chat-tui-accept.txt" "Read · notes.txt" "the tool card"
expect_in "$work/chat-tui-accept.txt" "notes.txt says: hello" "the final answer"
printf '   note: the full-screen chat writes no trace file; step 5/6 opens the line-mode trace of step 3\n'

step "4b. The trust card, refused (run reduced): a read-only tool still runs"
mkdir -p "$HOME/proj-reduced"
echo hello > "$HOME/proj-reduced/notes.txt"
node "$here/pty-walk.mjs" reduced "$HOME/proj-reduced" "$work/chat-tui-reduced.txt" || fail "full-screen chat, run reduced"
expect_in "$work/chat-tui-reduced.txt" "Running reduced for this session (answer not saved)" "run reduced is said, and that the answer is not saved"
expect_in "$work/chat-tui-reduced.txt" "notes.txt says: hello" "file_read only reads, so it runs without asking"
[ ! -e "$HOME/.omega/directory-trust/decisions.json" ] || fail "a session-only answer saved a trust decision"
printf '   ok: no trust decision saved for a session-only answer\n'

step "5/6. omega runs, and the run's trace with its tool step"
cd "$HOME/proj"
omega runs list > "$work/runs-list.txt" 2> "$work/runs-list.err" || fail "omega runs list"
expect_in "$work/runs-list.txt" "(no durable runs in .omega/runs.json)" "chat sessions are not durable runs"
expect_in "$work/runs-list.txt" "chat-sessions.v2" "omega runs list says where the chat sessions are"
expect_in "$work/runs-list.txt" "open: omega chat --session chat-" "and lists the chat session with the command that reopens it"
expect_in "$work/runs-list.txt" "omega trace list, then omega trace get <traceId>" "and the trace commands for this folder"
# As README step 5 shows them: no --trace-file; OMEGA_TRACE_FILE is unset here, so they read ./.omega/trace.json.
omega trace list > "$work/trace-list.txt" || fail "omega trace list"
trace_id="$(awk 'NR==1 {print $1}' "$work/trace-list.txt")"
[ -n "$trace_id" ] || fail "omega trace list printed no trace"
omega trace get "$trace_id" > "$work/trace-get.txt" || fail "omega trace get"
expect_in "$work/trace-get.txt" "tool.started  file_read" "the trace shows the tool step"
expect_in "$work/trace-get.txt" "tool.finished  file_read ok" "and that it finished ok"
expect_in "$work/trace-get.txt" "run.finished" "and the run's end"

printf '\nwalk: ok. Transcripts and logs are in %s\n' "$work"
