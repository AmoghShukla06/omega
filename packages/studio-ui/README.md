# `@omega/studio-ui`

The Omega Studio page that `omega dev` serves at `/`: "Omega Studio · running on this machine". It is a React 18 app
with an [@xyflow/react](https://reactflow.dev) canvas (MIT) laid out by `@dagrejs/dagre`, bundled by esbuild into
static, content-hashed files. Nothing is loaded from a CDN, nothing is sent anywhere but the `omega dev` that served
the page, and no account is involved. The CLI pins React 19 for its terminal UI, so this package keeps its own
React 18 and the CLI only copies the built page (`dist/app`).

## What the page does

- Takes the key out of the link `omega dev` printed (`/#t=<key>`) before anything renders, keeps it for this tab only
  (sessionStorage), and sends it only as `Authorization: Bearer` (`src/connection/`). A tab already signed in with
  another key does not switch on a key link: the page checks the link's key on its own and asks "Sign in as <caller> on
  <host>?", naming both callers, and switches only on Switch (Cancel or Escape keeps the current key). A link key the
  server refuses keeps the current key, and the page says the link's key was not accepted. A tab whose own key
  `omega dev` answered 401 for holds no key, so it takes a link carrying `omega dev`'s key shape without asking. A
  copied link (Copy link to this turn, a conversation's or a subagent's Copy link) carries a key only for `omega dev`'s
  own key on a page `omega dev` answered; an app key or `omega serve`'s token copies the route alone. So "Open a
  deployment thread…" in the rail takes the thread's link and, in its own field, the deployment's key. Behind a caller's list
  (`caller.may`) that link follows `threads:create` and `runs:create` (the import makes a conversation and carries its runs): a
  refused one is off with its reason on the line under it, and a 403 on the import reads in the role's words. A gate (no key, key not
  accepted, `omega dev` not reachable, protocol mismatch) appears only after a real request failed that way. When the
  browser says the network went, a ready page asks `omega dev` at once (one on this machine usually still answers,
  and nothing changes); a page that could not reach it asks again by itself when the browser says the network is back
  (no Retry needed). A gate that arrives mid-session sits over the dimmed view, and the header then says "Not
  following changes"; a failure read before the gate is not shown beside what the run says after it. If a link offers
  a different key in a connected tab, Studio asks which key to use. If the server refuses the link's key, Studio keeps
  this tab's key and shows a notice between the header and the view. Tabbing past it leaves it open; Dismiss or Escape
  while focus is in the notice closes it.
- Home (`#/`, `src/home/`): one card per agent with its name, kind, the purpose line the server sends
  (`description`), up to three example chips (the entry's `examples`, else its input schema's) and an ask box; focus
  starts in the first ask box, and `1`, `2` and `3` on a focused card send its examples. Then "Waiting for you",
  recent conversations (titled by their first input, never an id) and, collapsed, what needs attention. An entry the
  server cannot run is listed and never offered a Run. When `omega dev` stops, Home keeps what it last read and says
  so under the header, and the reconnect page (`src/connection/`) asks again by itself. When the server advertises
  `model-keys` and an agent's model has no key, the first send opens Add a model (`src/add-model/`): it names the
  variable to set, or takes a key (a Vertex key file's path) for this session; the key never reaches browser storage.
- An entry's graph (`#/e/<entry>`) or one of its threads (`#/t/<thread>`): dagre layout top to bottom, nested
  `workflow`/`map` graphs opened and closed in place, branch conditions on edges, validation issues as a ⚠ with the
  validator's message (`src/graph/`). With a run shown, each card says what its step did at the moment selected (its
  output's first words, the answer a person gave, or Not run in words), earlier steps are dimmed, taken edges stay
  drawn as taken, and the map never scales below 0.85 (at that floor a graph wider than a phone's map panel makes the
  panel scroll sideways in its own box, opening centred; the page never scrolls sideways); a card's own time and a
  person's wait come from the server's run totals (`GET /studio/v1/runs/:id/totals`, read only when `/info`
  advertises `run-totals`).
- Every selection is in the URL (`src/router/`): `run`, `step`, `node`, `tab` and `xray` on either screen, so a link
  reopens the same run, step, node and tab, and Back and Forward move between selections.
- Schedules (`src/schedules/`), when the page is served by `omega serve` or by `omega dev` (both serve the cron routes and fire their crons): the header's Schedules opens a sheet that
  reads the schedules this connection may see (`GET /studio/v1/crons`) and shows each one's schedule and timezone, its
  entry, whether it is paused or when it fires next, and when it last fired or was skipped. Loading, no permission,
  unavailable and no schedules each say so; closing and reopening reads again, and a new connection drops what was
  read. New schedule makes one, and each schedule has Pause or Resume, a button that runs it at once, Edit (Save changes) and Delete (Delete
  schedule). Behind a caller's list (`caller.may`), New schedule follows `crons:create`; Pause, Resume, Edit and running a schedule
  at once follow `crons:update`; Delete follows `crons:delete`. Running one at once also needs the run the schedule would start
  (`runs:create`, or `run` on a conversation, with `threads:create` for one that starts a new conversation each time), and that
  refusal reads "Your role can't start this schedule's run". Save changes of an edit that replaces the input asks the same (the
  server decides that update as the run it would start), and for a schedule that starts a new conversation each time and deletes
  it once the run completes, `threads:delete` as well; an edit of the schedule or timezone alone needs `crons:update` only. Each refused control is off with its reason on the line under it. Under `omega dev` the header has the same Schedules, listing the crons omega dev fires. Under `omega serve` the header also names the deployment and
  revision it answers for ("support-bot · revision 7").
- The workspace is the conversation (`src/story/`, STUDIO-10X §6.3 and §6.4): the story on the left, the map on the
  right, always full. The story is a list of turns, each one input and everything that ran because of it: the input as
  written (or its fields), its steps as rows (named by their nodes, each with the server's time for that execution; a
  person's time is a row of its own, so model time and human time never mix), the answer as text or fields (never a
  runtime record) on screen after Done with no click, and one quiet run line (status, time with the time waiting for
  you apart, model calls, tokens, and cost when priced). `d` cycles answers only, every step and raw events; `w`
  opens Why? on the last answer; `[`, `]`, Home and End move along the selected turn's steps; a click on a turn moves
  the map to it. While no step, node, tab or drawer is open, the map also follows the turn being read: a newer turn that arrives
  while it shows the newest (a Slack message run after a deployment resumes), and the turn the reader scrolls to
  (`story/read-turn.ts`: the turn on a line a fifth of the way down once the reader's scroll has been still for 150 ms,
  or the newest at the story's end). Its head reads "Turn 2 · v1". Every finished turn keeps its ⋯ in sight, in ink
  that reads at AA; an earlier turn's Why? shows on hover or focus. A turn whose tool step ran agents names them above
  its answer (`team/turn-team.tsx`, from the run's `studio.agent_run` events): "Planner and Reviewer answered in this
  turn.", and one line per agent when the answer is their words, each part led by its agent's name and a colon. A
  channel run a deployment stop held says "Held while the deployment was stopped · ran after resume at <time>" under
  its run line (`story/HeldNote.tsx`, from the run's `metadata.channelHeldByStop`); a failed turn whose run has `metadata.channelStartedBy` adds a line saying a Studio retry does not answer in the channel (`story/TurnView.tsx`). A turn's versions (a fork, a retry) show one at a time; a later turn asked after another version is a
  note with Open that branch, never stacked under this one. Below 1280 px the story takes the width and the map opens
  from its Map button, with "← Conversation" back; at 390 px the page never scrolls sideways and Send works.
- One filled button for the whole conversation (`src/story/primary.ts`): the open decision card, the last turn's
  Retry this step, Open that branch, or the composer's Send (Run for a form, Continue on the pause bar); a running
  turn offers Cancel (`⌘.`), never filled. The composer (`src/input/`) never moves: a message box for an agent whose
  input is one text (Enter sends; its examples are chips on a new conversation), a form built from the declared
  `inputSchema` (folded to one line after the first send, Edit opens it in full), or JSON when nothing is declared,
  starting from the last input it was given. Problems show inline, before any request; `⌘↑` recalls this viewer's
  earlier inputs (localStorage, never the key). Live runs stream over `/studio/v1/runs/:id/stream`; each step's status
  (Not run, Running, Done, Failed, Waiting for you, Paused, Interrupted, Stopped) appears only from the event that
  causes it, with icon, word and colour (`src/run/`). A failed turn shows its failure card (`src/failure/`): where and
  why, and Retry this step, previewed from the server's dry run before anything runs.
- At most one side panel beside the map, and never more than three tabs in it:
  - STEP n, from its link (`step=` in the URL; `src/state/`): State (Pretty or JSON; Full, or Lifecycle with the
    values left out) and
    Diff, the RFC 6902 changes against the previous step or any picked step, as added, removed and changed paths
    with + − ~ and words, or as the patch document. `d` flips the two.
  - NODE id (`src/node-panel/`): Output, Input and About (kind, role, agent, tool, arguments, retries, nested
    graph, issues), as of the selected step; About alone in a static graph. A failed node's Output is its
    exception context: attempt n of m, the error, its input and the state when it failed, and a failed run opens
    on it. Values are text, never markup (`src/render/SafeText.tsx`).
- The conversations list (`src/threads/`), 240 px, closed by default beside the story and toggled with `\` or an
  answer's ⋯ > Show conversations: the agent's conversations, newest first, each a tree of its turns ("Turn 1",
  "Turn 2"; a branch of a turn, "Branch 2", under the run it came from, grouped as the story groups them:
  `rail-turns.ts`; no run id in a label or title); "Search conversations", and filters by status, agent and recency;
  rename (double-click) and delete (confirmed by name). In the agent workspace the list keeps no footer (calm rule 14):
  New conversation is in an answer's ⋯ and "Send without a conversation" (the API's stateless runs) in Run settings;
  the task tree and team screens keep both in the list's footer. A run from an agent's screen starts a conversation
  named by its first message (else "Conversation N"; an older "Thread N" is read the same way); from a conversation it
  joins it. A thread's
  mark (on the line under its name, so a long word never cuts the name short), its run rows and its status filter
  are one reading (`shown-thread.ts`): the thread as the project change stream last told it and the tool calls
  waiting now, through the protocol's `studioShownThread`. Each row says what its run's header says, the mark is the
  word of the row that decides it. The list (which threads, in what order) is read again when a thread is made,
  renamed, given a run or deleted anywhere, and, with a status filter on, when a thread's status changes.
  Next and Previous replace the page of conversations (up to 100 server matches a page); the count tells the
  conversations shown on this page from the server's total that match, before the recency filter. Changing the entry, a
  filter or the connection goes back to the first page, and an older page's answer never replaces the current one;
  Previous stays usable after an older page fails to load. Pages follow current activity rather than a snapshot, so a
  conversation can move between pages as runs come in.
- One source for every status (`src/changes/`): the page follows `/studio/v1/changes/stream`, the project change
  stream, into one store. The run's header and its action, the canvas's nodes, the node panel's Calls, the trace,
  the threads rail and "N waiting for you" all read that store through the protocol's one rule
  (`studioShownRunStatus`, `src/run/shown-run.ts`), so they say the same thing whoever changed a run: this page,
  another tab, the API or a script. A run continued, decided or cancelled elsewhere is read again and followed if
  it executes; a run started elsewhere shows in the rail while it runs. After an action here, the action stays busy
  until the stream says what it did, so the header never offers an action for a status the run has left. A run or
  thread deleted anywhere (a change says so, or a reconnect's snapshot no longer lists it) is shown as gone: a
  thread's screen says "This thread was deleted, with its runs." (or, when the workflow's own run store kept them,
  that they were kept) and links to its entry; a run on its entry's
  screen says "This run was deleted." with only Run (a link to a run the server does not know says "was not
  found."); neither keeps a status word or an action. A dropped stream shows "Reconnecting…" in the header only
  while it reconnects (a stream that ended, gave up or was closed, and a run read again, clear it, as a read clears
  an older failure); each reconnect's snapshot replaces what the page held. A stream that sends nothing, not even
  the server's 15 s heartbeat, for 45 s is taken for dropped and reconnected: through a silent stall (no error, no
  close) the page goes on showing what it last heard, with no mark, for at most about 45 s, then every view agrees
  with the server again.
- Reloads (`src/drift/`): the page follows `/studio/v1/dev/stream`. While a saved file reloads `omega dev`'s worker,
  the header says "Reloading…"; then one "Code reloaded" toast, and every view of declared code (entries, graph,
  run drift) is read again. Nothing is disabled meanwhile: a run started during a reload waits for the new worker.
  A turn whose entry changed since it ran says "Ran on an older graph · N nodes changed" under its run line (the
  words open the list of changed, removed and added nodes), and the step panel says whether a run could be forked
  from that step: nothing when it can, "Code changed since this run · N nodes" (amber, with the names), or a grey warning when the node is absent.
  After a worker exit, use **Continue** for runs marked interrupted with a saved checkpoint. If the run is still waiting for approval, see [A worker exit can strand a workflow approval claim](../../docs/public-docs/help/known-issues.md#a-worker-exit-can-strand-a-workflow-approval-claim).
- Chat (`src/chat/`): an agent entry opens in Chat (a transcript centred at most 760 px wide; the URL's `run` is the
  reply it ends at), and `Chat | Graph` (or `g`; `view=graph` in the URL) shows the graph a turn runs on with the
  agent's tools named beside it. Replies stream word by word. Hover a message for Edit (a new branch; "‹ 2 / 2 ›"
  moves between versions) or a reply for **Retry answering this message** (the earlier attempts stay viewable).
  Send becomes Stop while a reply is written, and a second message waits with "Wait for the answer or stop it". Tool calls are hidden
  until "Show tool calls" in ⋯ (remembered for this viewer only), then shown as collapsed rows with their arguments
  and results. The run's tool events show and settle these rows as calls start and finish, even if the model
  does not stream tool plans.
  A run started in Graph with fields shows in Chat as one row with each field's short value ("order 1042 · priority
  high") and an Open in Graph link, and a line above the message box says replies start fresh. On a phone the Graph
  bar names the open run ("Turn 2 · Branch 1"), and picking a conversation closes the list over the chat and moves
  focus into the opened conversation. The map's zoom controls sit at its top left, clear of the tools pill.
- Agents (`src/presets/`; the word "agent" names the graph and every saved set of run settings in the picker, the sheet, the run
  header and the captions): a quiet choice in the map's head and the chat bar (the graph's own agent, listed first as
  "<graph>'s own agent", tagged "· default" while it is the entry's default, or a saved agent; remembered per entry for
  this viewer, else the entry's default) is sent with every run, message, edit and retry. A reply says "Ran with Ada (v2)" (or
  "Ran with <graph>'s own agent") once, at the end of the line under the turn, the same line in Chat and Graph. The model choice agrees with
  the agent: one that sets the model shows it, locked, with "set by <agent>", and the model choice is not sent beside it.
  "Agents" opens a sheet with the chosen agent's detail and actions first and "Find in every agent" below: create an
  agent (model, instructions, tools, context, metadata, a note), Edit it (the whole next version, made active), see what
  each version changed, "Use v1" to roll back, Make default, Copy as JSON (Studio writes no source) and Delete. "Make default" is
  also beside the picker for whatever it shows (the graph's own agent included); the picker and the next run follow it at
  once, and a line says "New runs use <agent>". A refusal (a scoped caller, an agent that is gone) is said in words. The
  graph's own agent has no Delete and says what to do instead (make another agent the default); deleting the default
  agent says that new runs will use the graph's own agent. A failed reply of a saved agent says in words that it
  could not run, with the exact message behind "Details". The Graph view's composer shows the same agent picker, and the turn menu's item
  is "Agents…", the name of the bar's Agents button. The picker carries a visible "Agent" label, names the graph's own
  agent by the entry's display name ("Support's own agent"), and a line beside it says "New runs use <default>" whichever
  agent is picked. "New agent" sits at the top of the sheet whichever row is selected and says beside the name when it
  repeats an agent of the graph; its form opens with one line, "Creates a named agent configuration of <graph> with its own
  model and instructions.", and the saved agent is listed in the picker by its name. On the map, the graph's single
  changeable agent node carries "Agent: <name>" and, under it, the instructions that agent runs with (the chosen agent's,
  else the code's own): their first two lines at rest, the whole text as their title, and Show all opens every line on the card. The bar's choice offers "New agent" too, with no agent saved and with some, so a
  second agent is made from the chat bar the same way as the first; the graph's own row says which agent new runs use when another is the default. At phone
  width the agent choice is one chip naming the chosen agent (cut with an ellipsis) that opens the Agents sheet, the
  chat bar is two rows: the agent's name, the chip, Chat / Graph and ⋯ first, then the model choice and one line of words ("Ran with …" once a
  reply shows, else "New runs use …", cut with an ellipsis, the whole sentence its title), the closed conversations strip takes no width, and the
  sheet's actions stack as full-width buttons of at least 44 px. A node whose fields the manifest declares configurable has "Settings for this step"
  in its step view's ⋯: saving them changes only those fields, as the chosen agent's next version (or a new agent when the
  graph's own agent is chosen).
- Behind `omega serve` with authorization handlers (`src/presets/`, `src/calls/ModelPrice.tsx`, `src/connection/`): a caller
  refused `assistants:read` receives assistants as `{ id, entryId, name }`, and the server refuses a run with one of them as it
  refuses an unknown id (policy authors: a caller needs `assistants:read` on an assistant to run with it). The picker lists each
  by name ("Name · name only") as a disabled option, a stored choice of one is dropped, and no request carries its id. Its row in
  the sheet opens a short panel that says the caller can see only its name, so cannot run with it, and that the operator or a
  project admin can give access to its details; it has no Use action. Everything the page says uses one noun, "assistant". A list
  with none says "No assistants exist in your view", what an assistant is for, and, to a caller who may create one, how. Where the
  server names the caller's list (`caller.may`), what the list refuses is off up front with its reason on the line under it: New
  assistant and Duplicate (`assistants:create`), Edit, Use vN and Make default (`assistants:edit`), Delete (`assistants:delete`),
  a node's "Settings for this step" and its gear (read-only fields and an off Save: a new assistant or the chosen one's next
  version), and the model picker's Keep for this conversation and Stop keeping (`threads:update`); a 403 that still comes back reads
  "Your role can't …". Where the server names no list, a refused action is read from the refusal: a 403 on "Use for every new
  turn", Delete or "Use vN" says in words that nothing changed, then keeps that control disabled with the server's reason as its
  description. A cost
  line for a model with no price says "No price set for <model>" (a call, a step, the run line, the conversation line and the
  model sheet use that one wording), and the run line, each call and the model sheet offer "Set a price" there. A price edit
  refused for lack of the `prices:write` permission keeps the old value and says in plain words that changing prices needs
  permission to edit prices, which a project admin can give. A 401 whose message says the request carries no valid identity, and a
  403 on opening Studio, show a plain page: "You're not signed in to this server" with a field for the access key, or "This server
  did not give you access to Studio". At 390 px a link-style action is at least 44 px tall and wide, and the chat bar takes the
  height of its wrapped rows.

### Opening a served Studio

`omega serve` serves the Studio page at `/` and asks who each caller is before it answers a Studio request. With an
`authenticate` function in the project's authorization file (`omega.studio.json`, `auth: { path: "./auth.mjs:auth" }`), the
page sends the person's access key as `Authorization: Bearer <key>`, and the function reads it from `headers.authorization`
and returns the person (`{ kind: "user", id }`). A browser user signs in by opening the link the operator gave
(`/#t=<access key>`) or by pasting the key or that whole link into the page's sign-in card; the key stays in that tab's
sessionStorage, so a reload of the tab stays signed in. In a tab signed in with another key, the link asks "Sign in as
<caller> on <host>?" and switches only on Switch; a link carries no key when copied from a served page, so the operator
gives each person their link. The page takes any key of 8 to 2048 bearer-token characters
(letters, digits, `-._~+/`, trailing `=`; no whitespace), such as `sk-ada-0001`; the server alone decides whether it is
accepted. The auth table names what a
person may do as `resource:action` keys:

- `assistants`: `search` (the list), `read` (a preset's versions and configuration; without it a preset is `{ id, entryId, name }`),
  `create`, `update` (edit, a new version, Use vN, the entry's default) and `delete`.
- `prices:write`: a custom price (`Set a price`, `Remove this price`). It is looked up as `prices:write`, then `prices`; `*` does
  not cover it, and on a loopback address the operator needs no handler.
- `entries`, `threads` and `runs` with `read`, `search` and `create_run` decide the chat, the run and what the page lists.

A 401 means the key is missing or not accepted; a 403 on opening Studio means the person is signed in without access. A key
the server refuses, typed or from a link opened in a tab with no key, shows one not-accepted card (an error alert), and a typed
key stays in its masked field; a link's key refused in a signed-in tab keeps that tab's key and says the link's key was not accepted,
in a toast titled "Link not used" at the window's bottom right edge (Escape or Close dismisses it). The sign-in card, the popover's
Use a different key and that toast share one key-problem look: a warning icon and the words on a soft error box, announced as an alert.

The header chip names who is signed in, and its popover says who that is. Under its heading ("Signed in as Ada") it gives the
caller's Role, ID and Server (the host only), one line on what the role may change, and what a reload and a new tab keep ("Reloading
this tab keeps you signed in. A new tab asks for your key again, even one opened from a link you copied here."). The line on the
role reads "You can do everything this page offers.", "You can look at everything here but not change anything.", or, with four
refused things or fewer, names them ("You can do everything this page offers except: delete anything; open Deploy and deploy.",
refused rows that share a verb said once). A caller refused only what the deployment's operator alone may do reads "You can do
everything this page offers. Deploying, stopping the deployment and an agent's code are kept for the server's operator.", as its
Full access role says. With more refused, it names the one or two changes the role may make ("You can look at everything here and
change prices, but not change anything else.") or says "You can make some changes here but not others." and to open "Everything you
can and can't do" to see which; opening an agent's code is not a change, so neither this line nor the role counts it. That disclosure, closed when the popover opens, holds the two lists, "You can" (headed by "Open Studio on this server") and
then "You can't", each grouped by area under small headings: Run and chat (schedules included), Assistants, Deploy, Projects and
review, Data (the reads, prices, and deleting conversations and runs), and Evaluators and tests; an area with nothing in it is left
out. The lists come from the server: `GET /studio/v1/info` reports `caller.may`, the abilities that the same authorization decision
every request goes through allows this caller (run; start, rename and delete conversations; delete runs; run several inputs; make,
change or run, and delete schedules, `crons:create`, `crons:update`, `crons:delete`; create, edit and delete assistants; change
prices; stop the deployment; deploy; open an agent's code; create, rename and delete tracing projects; create and delete review
queues, add runs to a review queue and review its runs; create and delete evaluators, `evaluators:create`, `evaluators:delete`; add,
import, edit or remove a test set's tests and delete a test set, `datasets:update`, `datasets:delete`; and run tests,
`experiments:create`), and "You can't" lists the others, with the reason of a refusal the page has met. The popover is a dialog:
Tab and Shift+Tab stay inside it while it is open; Escape or Close closes it and gives focus back to the chip; a click outside
closes it as well. On a phone, browser Back closes it too and leaves the page where it was: the popover adds a history entry for the same address while
it is open and takes it off when it closes another way, and a tap outside on a link closes it without a step back, so the link's
navigation stands. It holds no Deploy, Schedules or Stop; those are the header's (on a phone, the ☰ menu's Deployment group).

Every control whose action the list refuses is off where it shows, in one look: greyed, with a not-allowed cursor and no hover
highlight, marked disabled (a menu item `aria-disabled`), its reason as its title and in words on a line at the one refused-note size,
in one wording built by `roleCant` in `src/connection/caller-may.ts`: "Your role can't <action>". A refused item in any menu (a conversation's ⋯, the conversations rail's ⋯, Runs › Run actions,
Make default, the ☰ menu's Deployment items) reads the same, and a tap on a refused ☰ item leaves that menu open. A conversation's
⋯ and the rail's ⋯ open in the page's top layer at fixed coordinates from the ⋯, kept 8 px inside the window (below the ⋯ when the
menu fits there, else above), so no scrolling list cuts them; they close on Escape (focus back on the ⋯) and on a click away, one
open at a time; Runs › Run actions belongs to the
run whose ⋯ opened it and closes on Escape, on a press outside it and when the list comes back in another order. A refusal that still comes back as
a 403 is said in place in the same words, with the server's reason after them when the list had allowed the action; where the server
names no list for the caller (`omega dev`, or a caller with no `caller.may`), it reads "The server refused this", with the server's
reason. Send or Run that starts a new conversation needs "start conversations" as well as "run"; on a conversation that exists, "run"
alone. A caller the list refuses running gets read-only composers (Chat's message box, the story's Run composer and the ask box on
a Home agent card) that say "Your role can't run agents or send messages" on the line under the box, once per screen: on a
conversation that note is the one visible line of the reason, Edit and Retry carry it as their title and are described by that note
(`aria-describedby`), and the map's pause point actions point at its status line the same way. Send, the ↵, the example chips, Add image
and Run several are off, and the story's composer offers no Format, no Recent inputs and no ⌘↑ recall. For the same caller, Run
settings shows every field off and offers only Close, under the reason; the map's pause points are off, and its status line says the
reason where it would say "Saved for next run"; and Edit state shows a step's values to read, with Fork from here off. New evaluator,
New version and Delete evaluator, a test set's Add example, Import rows, Edit, Remove and "Delete this test set", and Run tests follow
their abilities the same way, as do the schedules' and the assistants' controls (above). With no projects, a caller who may not create
one is told so, with the reason, in place of a link to create one. Which control offers which action is one table,
`src/connection/caller-controls.ts`.

A caller the file gave no display name (`attributes.name`) is named by its id, as a principal known only by its id may be a person
or a key: the chip shows the bare id, and its title, accessible name and popover heading read "Signed in as <id> (no display name)";
the popover shows its ID row as it does for every caller with an id. An id that is an email address reads "ID <id>" in the chip and "Signed in as ID
<id>" in its popover, without "(no display name)". A deployment token or dispatch credential shows a key icon and "Deployment token"
or "API key: <label>". A person shows their initials in the chip and beside the popover's title, from the first and last capitalised whole
words of the name: lowercase words such as "of", "de" or "van" give no letter (a name with no capitalised word uses its first and last
words), the fragment the server's cap leaves at the end of a long name gives none ("Maximilian Alexander Wellington-Fairbanks Senior
Director of Re…" gives "MD"), and a one-word name is not split at its punctuation ("D'Angelo" gives "D"); a caller named by its id shows initials from the id,
split at its punctuation ("u_8f2c41" gives "U8"). A name the server shortened at its 64-character cap reads in the popover's heading
as every character the server kept, its "…" included, wrapped, then "(shortened by the server)"; the chip's title and accessible
name say the same, and the chip shows one ellipsis (the stylesheet cuts the name once, without the server's "…").
The popover's Role is named from `caller.may` (the server sends no role): every ability, or every one but those the deployment's
operator alone holds (deploy, stop the deployment, open an agent's code), reads "Full access", one that may run but not everything
"Editor", one that may change nothing "Viewer", and one that may make one or two changes but not run "Viewer, can also change
prices" ("Viewer, can also make some changes" for more); a key or the platform service keeps its kind, as in "Editor (API key)". Below an Editor or a Viewer a quiet
line says a project admin can change what the role may do. A record names the signed-in caller as "Name (id)" and anyone else by id.
The popover is no taller than the window below the chip: its body scrolls, and its footer (Use a different key, Sign out, Close)
stays whole at its foot: Use a different key and Sign out are secondary buttons reached by Tab in that order, and Close a quiet
button at the end of the row. Every caller has one "Sign out", which forgets the key kept in the tab and reloads it; the sign-in page it
reloads into says what happened, once, with the key field focused: "You signed out. To sign back in, open your Studio link again or
paste your access key below." "Use a different key" signs nothing out: it asks in the popover for the other access key or its Studio
link, in a masked field with Show, and checks it with a request of its own while this tab stays signed in with its own key. A key the
server refuses is said under the field and the tab keeps its sign-in; an accepted key becomes this tab's key and the tab reloads (in a
page that embeds Studio, it switches without a reload), and the reloaded page says once, in a polite live region under the chip,
which name the tab is signed in as ("… signed in as Ada", or "… signed in with API key: CI"). Cancel, Escape or a click outside while the key is checked switches nothing.
On a phone, Sign out and that reload wait for the popover's history entry to come off, so the reloaded page's first Back is the user's
own.
- Tests, local datasets and test runs (`src/datasets/`, `src/experiments/`; STUDIO-10X §6.15): a step view has "Keep as a
  test", which keeps the step's turn (what it was given and the answer it gave) in a named set of tests. Once the agent
  has one, the answer's ⋯ has "Tests…": the agent's tests (kept from it, or written by hand; never another agent's), each
  said in words (what it sends, what it answered, the step it was kept from; never an id or a runtime record), Remove,
  and "Run tests" (a setting, and the checks: Finishes as Done, Finishes without a failed step, Answer mentions, These
  steps ran, by the steps' names on the map; in tests every tool call that asks first is approved, and the test's turn
  says so: "Approved by the tests · issue_refund" in its story and on the call in the step view; a Replay from here or
  Edit output of a test's turn is a person's turn and asks first again). A test run can also use saved checks, each
  pinned to the version chosen (name@version), beside these checks or alone: the list loads more on request, a chosen
  version stays chosen when the list refreshes or fails to load until it is removed, and a run takes at most 20 checks
  in all, saying which one is chosen twice. A test run can also pin one saved version of the chosen setting for this run
  only (left at Active, it takes the version active when it starts; it never makes a version active), and the pin
  stays when the list refreshes or fails to load. Inside a set of tests, Add example writes a test by hand before any
  turn exists: what it sends, as JSON, and optionally a reference answer, as JSON (kept for comparison; it does not
  turn on scoring against it). Invalid JSON is caught before anything is sent, a failed save keeps the draft, a blank
  reference answer is left out, and Add example is not offered where the page only reads. A test run goes on
  in the background: the map's head shows "Tests 2 of 3" while the page stays usable, and its results give every test's
  score, what each check found in words and "Open this turn". A test whose turn stops for a person (a workflow's
  approval) reads "Waiting for you" until that turn is answered. Once a test run has ended, "Compare with"
  (`src/experiments/ExperimentCompare.tsx`) picks another ended one on the same tests and says what the checks give,
  Better, Worse, Mixed, Changed or Same, by which checks, then each test before and after; time and path length are
  said apart and never decide it.
- An entry the server cannot run (`runnable: false`, `src/run/runnable.ts`) is shown, never offered a composer, a
  threads rail or the Run shortcut: the composer's place says why in one quiet line.
- Decisions (`src/interrupts/`): the header's "N waiting for you" (only when N > 0) counts the approvals and waits
  pending across runs, kept current by the project change stream, and opens the waiting list (what waits,
  which run, for how long; a row opens the run with its decision). A decision is a card in the story where its turn
  stopped (`DecisionCard.tsx`), one open at a time ("Also waiting for you: …" lines for the others): what is being
  approved and what led here, Approve (the filled button; no `a` shortcut for tools tagged `destructive`, meaning their `destructive` annotation is `true`) and Reject (`r`; a reason is asked for before anything
  is sent), or a wait's answer form built from its `answerSchema` with Raw JSON one click away; a refused answer
  shows each failing path. Once decided the card folds to one line ("Approved by you · write_file · 14:02"); a
  decision made elsewhere says so, with a link to its receipt.
- Answer all (`src/interrupts/AnswerAllForm.tsx`): a run that waits on two or more questions at one checkpoint offers
  "Answer all N". Each question gets its own answer (the schema's form or JSON, checked as it is edited), and Resume all
  sends every answer in one request, so sibling deadlines cannot fire between them. On a LangGraph entry the Command
  editor goes with it and the answers go as one resume whose `command.resume` maps each interrupt id to its answer. A
  refusal names the question it is about and keeps every edit.
- Tool calls (`src/calls/`): a run whose model asked to run a tool that needs a person (an interrupt of kind `tool`)
  shows Waiting for you while the server still runs it: the asking step waits and its decision card is in the
  story. It names the tool and its `read-only` / `writes` / `destructive` tag in words, shows the
  arguments as a form built from the tool's argument schema (Raw JSON one click away, and the only view when the
  schema has no form), names each field the person changed as "edited" with the model's value on hover, and sends
  the edited arguments with Approve only when something changed; Reject needs a reason. A field the server refuses
  (`invalid_tool_arguments`) shows its path.
- Calls (`src/calls/`): an agent or tool step in a run has Output, Input and Calls; About is the button beside the
  panel's close. Calls lists the node's model and tool calls in the order they began: each row names the model or
  tool (with its tag), its state in words, how long it took and one line more (tokens or "Tokens unavailable", what
  the model asked for, a tool's latest progress or its error); opening a row shows the prompt and reply, the cost
  as Studio priced it when it recorded the call (`$—` when it was not, with why on hover: no price for the model then,
  or too few token counts), or a tool's arguments, progress updates in order, and result or error. While the
  run executes, the tab follows the run's stream: a model's text appears as it streams. With `omega dev
  --content-lane=off` calls recorded with capture off are listed without captured prompts, model text or tool arguments.
  A run recorded with local capture can still display captured call content, and the note identifies that case.
  When served with capture off, its Calls view still uses the [thread-wide reviewer-instruction mask](../../docs/public-docs/reference/cli/dev.md#studio-content-capture-off).
- Timing (`src/calls/`, STUDIO-10X §6.14): `[Map | Timing]` in the map's head (`MapTimingToggle.tsx`), Shift+T from
  anywhere but a field, or the answer's ⋯ > Timing swaps the map pane for the turn's trace (nothing overlays the
  canvas, which stays drawn out of sight; the same toggle or Esc swaps back). It reads the server's trace tree
  (`GET /studio/v1/runs/{runId}/trace-tree`, `useRunTrace.ts`) and draws it as one ARIA tree with one tab stop
  (`trace-rows.ts`, `TimingView.tsx`): the whole turn first, then each step and each wait for a person in the order they
  began, named as the story names them, with the model and tool calls made inside a step indented under it (a call
  made inside a child workflow under the step that ran the child, §6.4), each bar at its real start, so steps that ran
  side by side start at the same x. The header line is wall-clock, agent time and a person's time apart, calls, tokens
  and cost (priced where a price exists, "not priced" and why otherwise). One row opens in place (`TraceDetails.tsx`):
  a step's input, output and error by the answer rules, a model call's model, tokens, latency, cost, what it was sent
  and answered, a tool call's arguments and result, a wait's question and decision. No run id and no file path is
  said; a screen with no map shows the same rows in a drawer (`TraceDrawer.tsx`). Its Whole turn row says what the
  run's header says; a step or call left open by an attempt that stopped (a crash, a reload) says Interrupted with "no
  end recorded", a wait the run went past says "Waited for you", and nothing says Running unless the run is running.
- Chat shows one live ask headline. It names the sending call and, for an open ask after a timeout, says
  **stopped waiting, answer can be collected later**. The collapsed sending row can preview a matching answer
  collected in the same reply. For a later reply, read the collect row. **Open Travel Desk's run** appears when
  the row has the asked agent ID and run ID and an outcome that links a run (an uncollected open ask does not). **Open the turn that asked** returns
  from the child's read-only trace; on HTTP 404, **Find conversations in Studio** opens Home. See
  [Follow an ask in Studio Chat](../../docs/public-docs/reference/ask-agent-tools.md#follow-an-ask-in-studio-chat)
  for the exact row and turn labels, retry, and recovery steps.
- Collect a stopped ask from Chat: on a row that says **Stopped waiting · answer can be collected later** (or
  **Asked Travel Desk · answer can be collected later**) with an open, uncollected ask and its exact askId, select the
  **Collect** button in Chat's compact **Asks** row or beside the tool-call row (`src/chat/AskCollectAction.tsx`); the
  thread view's ask rows (`src/story/TurnAsks.tsx`) show the same row with no **Collect**. Its
  rendered text and `aria-label` are **Collect**; its tooltip is `Collect the answer of ask <askId> from Travel Desk in
  this conversation`, or `Collect the answer of ask <askId> from Travel Desk once this turn finishes` during an active
  turn. Chat sends `Collect the answer of ask <askId> from Travel Desk (ask_agent_result with askId "<askId>").` as a
  new message in the same thread, through the same model check as Send (`collectMessageText` in `src/chat/chat-asks.ts`).
  When the collection succeeds, the new turn's collect row reads **Answered by Travel Desk**; the stopped row reads **Answer collected …
  after the ask (collect-1)** when the calls are linked. **Collect** is disabled while a turn is sending or answering.
  A read-only transcript, a row without an exact askId, a closed timeout, a refusal, and an `ask_agent_result` row show no
  **Collect**. A refused collection reads **Nothing to collect · no open ask to Travel Desk in this thread**,
  **Nothing to collect · no open ask with that askId in this thread** (`ask_unknown_handle`), **Not collected · several
  asks to Travel Desk are open; pick one by askId** or, for asks to more than one agent, **Not collected · several asks
  are open in this thread; pick one by askId** (`ask_ambiguous_handle`), or **Refused by unknown agent · not sent** (`ask_unknown_agent`); follow
  [Resolve a collection refusal](../../docs/public-docs/reference/ask-agent-tools.md#resolve-a-collection-refusal).
  Docs: [Collect a stopped ask in Studio Chat](../../docs/public-docs/reference/ask-agent-tools.md#collect-a-stopped-ask-in-studio-chat).
- Subagents (`src/subagents/`): the answer's ⋯ > Subagents opens a drawer with the turn's subagent sessions as one ARIA
  tree with one tab stop (`SubagentsView.tsx`, `subagent-rows.ts`), read from the trace tree's `subagents`: each row
  says its status, task, profile and how long it ran, a session's own spawns indented under it, and a spawn refused by
  `maxDepth` or `maxConcurrent` says Refused with its message. A row opens its session's detail in place (profile,
  runtime, times, exit code, the refusal's code); a child with an Omega run of its own links to that run's view. A
  run that started none says "This run started no subagents." No command, argument or env is shown. The turn's chip
  (`subagent-chip.tsx`, loaded as its own chunk by `subagent-chip-loader.ts`) counts them, says "still running" for a
  child with a start and no end ("Done · 1 subagent running" once the turn is done), and reads the tree
  every 2 s until its end is recorded (`subagent-follow.ts`; paused in a hidden tab, read again when it shows, and
  for at most 30 minutes after that child's own recorded start); meanwhile a row of a child still running after its
  turn says "Running after the turn ended" and how long so far, ticking each second. A child that ends after its turn
  reads "Finished after the turn" (or "Failed after the turn", "Timed out after the turn", "Stopped after the turn") with its recorded duration, live and on reload; one
  with no end past 30 minutes reads "Status unknown since <time of the read>" and "No end recorded". A succeeded turn
  row in the conversation list reads "Done · 1 subagent running" while a child runs (`threads/turn-subagents.ts`). With
  keyboard focus the chip writes its shortcut beside it. In Chat, the header's ⋯ > Subagents and Alt+S open the
  conversation's panel: each turn that started subagents or had spawn calls not allowed, turns with a subagent still
  running first, then latest first, under its turn's name, focus on the first such group (`conversation-turns.ts`,
  `ConversationSubagentsDrawer`); a reply's chip opens its own turn's drawer. An open drawer stays open across a send.
  Esc closes it from the message box too and leaves focus in the box, and from 1200 px the chat column gives up the
  drawer's width. Narrower, the panel is a modal (`subagent-modal.ts`): `aria-modal`, Tab kept inside, the rest of the
  page inert under a scrim that closes it on a click, and focus back where it was once it closes. A spawn's approval card
  in Chat keeps Approve and Reject at its foot while its arguments scroll. Below 600 px the Chats rail closes once a chat
  is chosen. Below 1100 px the open Chats rail lies over the page with a backdrop behind it (a workflow's workspace and Home's chat history place it in the page, with no backdrop): a tap on the backdrop
  closes the rail and puts focus back on the control that opened it (`ThreadsRail.tsx`). Under a Chat reply, a spawn that did not start adds one line, "Subagent not started: <reason>" (the
  reason the trace records), with Show in Subagents to open the drawer at that row; a spawn's approval card folds to
  "<tool> not started: <reason>" once the trace records that approval as withdrawn, and a person's rejection keeps a
  decided card, "You rejected <tool>", over that line (`spawn-decided.tsx`). A panel whose spawn calls a person
  rejected says so and does not point at Studio's hooks. A refusal about one running subagent reads in the singular.
- LLM calls (N) and Try this call (`src/inspector/StepView.tsx`, `src/try-call/`, STUDIO-10X §6.13): an agent step's
  view lists its model calls as "LLM calls (N)". Try this call (from that list or from a model call's row in Timing)
  opens one recorded call in place on what the turn ran it with (`GET /studio/v1/runs/{runId}/calls/{callId}/try`); the
  person changes the model, temperature, instructions, the user's message or the tools offered, and Run sends that one
  call (`POST` on the same path): no run is made, nothing else runs again, no tool runs, and the answer sits beside the
  original. It says "Not applied" until the person chooses Use for new turns (a setting named "<step> as tried") or
  Rerun from this step, whose plan says the step runs again with new settings and which steps are reused. Earlier
  plain-text user and assistant messages can be edited too, in their order, for this try only: Use for new turns and
  Rerun from this step never keep them. Roles, tool-call links and other messages stay as they were; messages that
  carry tool calls, cut text and non-text parts are read-only, and no message is added or removed. Opening another
  recorded call starts from its own messages again. A call made
  inside a child workflow is not tried (its agent is declared in the child's graph).
  In a fork or replay, a step the run took from the run it came from made its calls there: Calls says "Step 2 came
  from run 1, its output edited in this fork. Its calls are on that run." (run 1 a link to its Calls), the node's
  foot says "taken from run 1", and Timing says which steps' spans are on that run's trace. "This step made no
  model or tool calls" is said only of steps the run executed, and a node with no step says it has not run.
- Pause points (`src/breakpoints/`; the API's breakpoints): every top-level workflow step shows a ring on its top edge (pause before)
  and bottom edge (pause after) at rest, never only on hover, its edge 3:1 or more against the map and the card in
  light and dark (WCAG 1.4.11); Tab reaches each and a click, Enter or Space toggles it (`b` and `Shift+B` on the
  selected node). A set one also says "⏸ before" or "⏸ after" in words across that edge of the card (STUDIO-10X §6.10). A dot before an entry node pauses the run before
  its first step; a dot after a final step pauses the run once that step finishes, and Continue finishes the run without repeating the step.
  Nested steps and bridge maps do not offer pause points. The entry's breakpoints are kept in this
  browser and go with its next run; while the shown run has not ended they are also sent to it (`PUT
  /studio/v1/runs/:id/breakpoints`). The choice is always kept for the next run; for the shown run it says
  "Applying", then "Applied to this run" only once the server has taken the chosen set, "Accepted for this run's
  Continue" on a paused run, and "Could not apply to this run" when the server refuses (the choice stays saved). These
  words are about this page's latest change, not changes made elsewhere, and a point the run has already passed does
  not pause it. Continue does not wait for a pending change: wait for "Applied" before relying on a new pause point. A paused turn's composer is the pause bar: "Paused before Final", Stop and
  Continue. "Pause after every step" sets the after-point of every step that can take one and "Clear all pause
  points" turns every point off, each as one change saved and sent like a single toggle; a set too large for the
  server's request limit is not changed, and the status says so.
- The run's ⋯ menu in the map's head (`src/run-options/RunMenu.tsx`; its drawers are hosted with the map by
  `src/app/run-drawer.tsx`) opens the run record (`src/receipts/`; STUDIO-10X §4: the UI says run record, entry and
  conversation, never audit trail, receipt or thread, and says no id): the turn's entries (the API's receipts) as
  stored (or its whole conversation's), newest first, one per stored row keyed by its `rowId` (so a receipt id copied onto
  another row hides neither), each in words with actor, time and reason, and its number, segment
  and hashes when opened; the top line is the server's check of the stored chain. "Chain verified", or one banner in
  the error colour. A chain-level break says "The run record breaks between #k and #k+1: one of these was edited,
  or entries were removed or reordered" (the page's own words for the break, `breakWords`): the chain is unkeyed, so it
  cannot tell which side changed. It marks no row. "Chain broken at entry N" is for an entry whose own record fails its check, the only row ever marked
  (`src/receipts/chain-mark.ts`: by the id and hash verify names). While the chain does not verify, every other row
  says "not checked" (`data-check`). Receipts written after a break carry "segment 2", and the first of a segment says where the chain
  broke. A folded "How the check works" states the limits and, opened, shows every entry's number, segment and hashes (the rows are the record, not controls). Rows and the head rewritten together verify, and so
  does an empty file. The check shows that receipts changed, never who changed them, and it is not a security
  boundary against someone who can change the file's schema (`packages/studio/README.md` says what Studio repairs).
  A decided decision's "run record" link opens the record of the turn the decision was made in, on its entry, even
  when the page shows a later turn or another version (the story is left as it is; Timing gives the map's place back).
  Below the entries, "Saved evaluations" (`src/evaluators/RunEvaluations.tsx`) lists the quality results already
  stored for that turn through the SDK or API, newest first: the overall score and whether it passed, each check's
  reason, score and status, when it was evaluated and the saved check version it used (kept even if that check is
  later deleted). It only reads: it never runs a check or the agent, and it is separate from the chain check above.
  No saved evaluations and a failed read say different things.
  "Run notifications" (`src/receipts/RunEventsPanel.tsx`) beside it reads, for that run, what the server recorded
  about its notifications: why one is held, and each attempt as pending, rejected, expired or sent, with its refusal
  code and webhook routing when recorded. Sent means the server's run-events endpoint accepted it, not that anything
  downstream received it, and evidence an older run never recorded reads as unavailable, never as success. It says
  when it was last read (close and reopen the run record to read again), shows even when the entries cannot be
  checked or Whole conversation is chosen, and never shows a callback address or context or offers to change or retry one.
- Thread state history (`src/threads/ThreadHistoryDrawer.tsx`), from a turn's ⋯, also while it runs: the conversation's
  saved checkpoints, newest first, each with its run, time and step, what the run has done so far ("Done so far: …")
  and what runs next ("Next: …", or that the run ends there); the checkpoint saved before any step ran reads "Before
  the first step". The newest page follows the shown run as it saves checkpoints, and two checkpoints compare older
  to newer. A run forked or replayed from the workflow input says it came "from the start".
- Compare saved points (`src/compare/CompareDrawer.tsx`), from a turn's ⋯, compares two saved points from the shown run
  or from different runs, even when the shown run has only one saved point. It follows the shown run as it saves points
  and opens on a selected pair from a step, the history drawer, the Runs list or a shared comparison link.
- Compare checkpoints across runs (`src/compare/CheckpointCompare.tsx`), from a turn's ⋯ ("Compare checkpoints across runs"): each side picks a
  run and then one of its checkpoints (step, node as the map names it, and time shown). It opens on the turn's latest
  checkpoint against the run it came from (a fork, replay or copy), else the run before it on its chat; a run with no
  chat and no parent compares with its own checkpoint before the latest. "Same chat only" limits the right side to the left
  run's chat; a run reads "Turn N · input · time", its raw id behind Copy reference). It shows every state channel as added, removed, changed or unchanged with the values (a value over
  2000 characters is folded; Show expands it), the node that wrote each checkpoint and which side is newer. The address
  carries both run ids and checkpoint ids (`cmp=<run>,<checkpoint>,<run>,<checkpoint>`), so a link reopens the same
  pair in Compare saved points. The drawer distinguishes a missing checkpoint from one the caller cannot read, and
  hides values from that side. It reads the existing run and checkpoint routes and reuses `inspector/state-diff.ts`.
- Time travel (`src/fork/`, `src/run-tree/`): a step panel offers "Replay from here" and "Edit <node>" for each node
  that finished in that step, and a node panel "Edit output and fork" (at the step it finished in) and "Replay from
  here" (from the step before it ran); none is offered while the run executes, or from a step that
  can't be forked. They open the fork takeover in the left column, in the turns' place with the map full beside it (`tab=fork` in the URL with `step` and, to edit,
  `node`), in three stages: Edit ("Edit `route` at step 2", a JSON editor holding the node's output; CodeMirror 6 is
  loaded with `import()` in its own chunk the first time and given the page's CSP nonce, and a text area takes its
  place if it cannot load), Preview (the server's dry run in plain lines: "Next: slow (was fast)", what is reused,
  decisions kept and asked again, what no longer runs and what can run after the next step (both sides of a branch:
  only the next step is certain), that the steps make their calls again, what is
  not rewound; changed code adds an amber line and the required "Run with the current code"), and Confirm (an optional
  reason, then Fork or Replay). Only the changed fields are sent. A node that did not finish in that step says
  "Edit `input` at step 1 instead" (a link), a Wait or Approval step (its kind as the map names it) "A Wait step's answer can't
  be edited. Replay from the step before it to answer it again.", and the server's refusals are said in the same words.
  A fork at a finished run's last step is refused when the panel opens where nothing can run after it, and a fork or
  replay whose dry run runs nothing where the run ended is refused at Preview (a fork's with Copy your edit):
  "Can't fork here: the run ended at this step, so nothing runs after it. Edit the step before it: Edit Support at
  step 2" (a link; "Replay from step 2" where no output there can be edited), and no Fork button is offered.
  Where Edit would be for a Wait or Approval step that finished, the node panel and the step panel say why as text, not
  a button ("A Wait step's answer can't be edited. Replay from here to answer it again."). The new run opens under its parent: the rail
  shows each thread's runs as a tree (a fork ⑂ or replay ↻ indented under the run it came from), the story shows it
  as the turn's next branch ("Branch 2 of 2" beside "Fork: input edited", ‹ back to Original), and the canvas marks edited nodes ◆ and
  the nodes taken as they were dashed. The turn's ⋯ "Compare with the run it came from" (`src/compare/RunCompare.tsx`)
  lists each step once, as the map names it: Same in both, Changed, New in this run or Not in this run (an answered
  wait is one step), above what changed in words. A thread's ⋯ menu also copies it (an independent copy, opened at once).
- Change a step and rerun it (`src/presets/NodeSettings.tsx`, `src/editor/`, `src/fork/RerunFromStep.tsx`; STUDIO-10X §6.7,
  §6.11): a gear on each agent's card on the map (and Change settings… in the step view's ⋯) opens Settings for that node
  in the left column, the map full on the right: model, temperature, instructions and tools. The instructions box holds
  the text the node runs with (the code's own until a setting changes it), so a line is edited in place; the lines
  changed from the code are marked under it and counted ("instructions (+1 line)"), and an emptied box is the code's own
  again. The model box is empty for as written (named beside it), suggests the entry's models that can run here, and
  refuses one whose provider has no credential here or that nothing would run. Save writes only what differs from the
  code as the chosen setting's next version (or a new one, chosen at once), so the next turn runs with it and the
  composer says so. Rerun from step N, on a turn where the node ran, shows the
  server's dry run first ("Runs again with new settings: Route", what is reused, what asks again, what is not undone;
  no model is called), then starts a version of the turn. Code on the selected card (and Edit code… in the ⋯) opens the
  node's own code from the project's file through omega dev (`source-edit`; absent elsewhere) in a
  CodeMirror box with the file's line numbers; Review the change shows the file's diff (+N −M; a CRLF file keeps CRLF),
  Save writes it, the page waits until omega dev has loaded the new code, and Rerun from step N runs it. Code that does
  not load (the entry stops loading at the reload) is said with its error ("The new code did not load: Syntax error at
  line 29 …"), never as loaded, and offers no rerun; the editor keeps showing that code to fix it there. Undo Studio's
  last save puts the file back while nothing else changed it, also when the code it saved does not load. A read-only
  file is never written over. Edit output and fork opens in the left column too, and
  while any of these shows a plan the map draws it ("Preview · nothing has run yet"): Reused, ◆ changed, ↻ Will run,
  Won't run, the new path's edges dotted and the old path's struck.
- Keyboard paths (`?` lists them), a screen-reader outline of the graph with polite status announcements, system,
  light and dark themes, and three quiet animations that stop under `prefers-reduced-motion`.
- The header on a phone (below 600 px): Projects, Runs and Review are one menu button whose list opens under the header
  (inside an agent it starts with Home, and the Studio mark gives its place to the theme, in view on every page). Deploy and
  Schedules are Home's. On a phone behind `omega serve`, and inside an agent, they leave the header row and the menu's list
  ends with them under a "Deployment" heading: Deploy, Schedules (where the server lists schedules) and, behind `omega serve`,
  "Stop or resume the deployment". Each opens the same panel as the header's button and closes the list; one the caller's list
  refuses is greyed with its reason on its own line, and a tap on it leaves the list open. The menu button's name is then
  "Projects, Runs, Review and Deployment". From 600 px Deploy and Schedules are Home's header buttons; behind `omega serve`, a
  caller the list refuses Deploy also finds "Stop or resume" beside it, which opens Stop and Resume alone (with Deploy allowed
  they sit in its panel), and a refused Deploy or Stop or resume says its reason on the line under the button, inside the header.
  A 403 on Deploy, Stop or Resume in their panel reads in the role's words ("Your role can't stop the deployment"), with the
  server's reason after them when the list had allowed it; any other failure reads as before.
  Each of them is reachable once at every width. From 600 px, inside an agent, the theme stays in view as well, without a hover.

- The run's ⋯ menu in the map's head (`src/run-options/`, `src/events/`), absent while nothing in it applies: Events,
  a drawer over the map with the run's stream read in any of the eight stream modes together (events by default), one row
  per frame with its seq, mode, namespace (`research › deep`), event and node, and "Parent only" to hide nested
  graphs' rows (the drawer keeps the newest 2,000 frames; when earlier ones fall outside it, a polite line says how
  many are not shown, whatever Find or Parent only is set to: a bound of the view, not frames the run lost); Run options, a sheet for the next run started on the page (if its thread is busy, if this page
  closes, start after n seconds, when checkpoints are saved), which one line under the composer names when they
  differ from the defaults; every turn sent from the page goes with them. Run this turn again, once the run stopped: a branch of
  that turn ("Branch 2 of 2" beside "Replay from the start"), replayed from the turn's own stored input, so it carries the same history
  the turn was asked with; never a turn of its own (the old one stays, one ◂ away). A delayed or waiting turn shows Queued, with Cancel in the
  composer. A turn cut off before it saved a checkpoint (saved only when a run stops) says "No checkpoints were
  saved" under its run line and offers no Continue: the composer sends again.

- A task tree entry (`src/tree/`, kind `tree`) gets its own screen (`STUDIO_ENTRY_SCREENS` in the registry;
  `src/app/EntryScreen.tsx` picks it): the tree grows top down on the canvas while the run executes, folded from the
  run's `custom` stream (`omega.tree` events). Each card shows the task, its assignee and a verdict chip (Pass, Fail,
  Uncertain, Not checked), "×2" on a task solved twice, and a word while it works, is split or was given up; a
  revised or pruned task is dashed and faded with that word. The step strip becomes an event scrubber ("Event 12 of
  40"; [ ] Home End too): dragging back shows the tree as it was after that event, and Replay plays the recorded
  events back (nothing runs again; a tree is never forked). A task's panel has Task, Evidence (the last
  certificate's verdict and evidence, or its length when it was too long for its event) and Attempts (every
  certificate it got), as of the scrubber's position.

- A society entry (`src/society/`, kind `society`) gets its own screen too: the societies on one row (the root first,
  each sub-society a collapsed group with its state and roster size) and the members in role lanes, left to right in
  the order rosters named the roles, with a last lane for members no roster names. It is folded from the run's
  `custom` stream (`omega.society` frames), so membership evolves on the page while the run executes. Message lines
  appear only for the selected member. The strip is the same kind of event scrubber, with Replay only. A member's
  panel has Member (its role in each society, the tasks it holds and its bids), Messages (the last 20, newest first)
  and Cost (tasks, output size and bids; the society's events carry no token or spend figures, so none are shown).
- A graph with agent nodes gets a Handoffs toggle in the canvas corner (`src/handoffs/`, a canvas layer in
  `src/graph/canvas-layers.ts`, which loads with the map; off by default, `h` flips it, and it stays as set while the page is open). When on, every route the
  agent specs declare (`GET .../entries/{id}/handoffs`) is a dotted curve between its two nodes, bowed off the
  workflow's own edges, with a lock where its policy requires approval. Each delegation the shown run stored
  (`studio.handoff` events, read from the `events` mode) draws its route once: solid, with its count. A click on a
  route opens its card: the approval it needs, the policy as declared, and this run's delegations along it.
- An agent node's About tab adds the agent as its spec declares it (`src/team/`, a registered About section): its
  model, a summary of its instructions (all of them behind a disclosure), its tools and the agents it may hand off to,
  with "needs approval" on a locked route and "not in this graph" for an agent the graph does not run.

- ⋯ > Schemas… (`src/schemas/`): the entry's declared input, output, state, config and context schemas, read-only. The
  entry view has no entry-level tab strip, so the view is a sheet in the ⋯ menu beside Evaluators… and Keyed store…. It
  shows the `entrySchemas` read the page already made and makes no request of its own. Each schema is a collapsible tree
  (a native `<details>` per property, so it opens from the keyboard) with property names, types, required markers,
  descriptions and allowed values, and a Copy JSON button. A schema the entry does not declare is one line: "This agent
  does not declare a state schema".

`src/app/registry.ts` is the seam later features register panels, drawers, ⋯ menu items and stream reducers in.
A registration using `src/app/lazy-chunk.ts` keeps its view out of the page's initial load; the view import starts
when the registration's module loads. Its loading shell is part of the page,
so it can show the frame and Close as the view loads. A retry rebuilds the failed view chunk and any failed static
dependencies, reusing modules that loaded successfully. While the shell is shown, a failed load is tried again by
itself up to the third attempt; during those attempts the shell names the cause (offline, the server's status, a
timed-out request) and the attempt, as in "The server answered 503. Attempt 2 of 3. Trying again…", with no Try again.
Once the third attempt fails, Try again appears and takes focus; closing and reopening the view also starts over.
If the page's own first module graph does not load, the boot guard in `index.html` (`build/boot-fallback.mjs`)
refetches the entry script past the HTTP cache and reloads once per tab session, then shows "Studio could not finish loading." with a focused Reload.

## Review queues

"Review…" in the ⋯ menu lists the project's annotation queues (`src/annotation-queues/`). A queue holds runs for a person to
look at one at a time. Making a queue asks "What should reviewers rate?": one line per criterion, each a thumbs up or down or a
1 to 5 scale (Poor, Fair, OK, Good, Excellent). A queue stores them as its feedback keys: a plain name is a thumbs criterion
and `name:1-5` a five-step one. A review writes feedback under the plain name, with the label as its value and the step as its
score, so the feedback reads the same on any run. A delete the server refuses because runs are waiting, or because some are
outside the caller's access, says nothing was deleted.

"Review next run" claims the next run and shows its input, output and steps. A chat turn's input reads as messages (role and
text); other input and output read as labelled fields, with the raw JSON behind a "Raw" disclosure and no internal ids. Skip passes over a run (the server releases the
hold and offers the next one; `POST …/next?skip=<item>`), and a "Skipped (n)" list reopens any of them
(`POST …/next?item=<item>`). When only skipped runs remain the reviewer says it reached the end of the queue and offers them.
Done saves the review as Studio feedback on the run and claims the next one; Ctrl or Cmd with Enter does the same. Number
keys 1 to 5 pick a rating on the first 1 to 5 criterion, and `y` and `n` pick thumbs up and down on the first thumbs criterion
(a lone thumbs criterion also takes 1 and 2); keys are ignored while typing, and a hint line lists them. The "Note for the team"
is kept on the queue item and also written to the run as feedback (key `team_note`), so it stays with the run when the queue is
deleted. Deleting a queue keeps each run and the feedback on it, and removes the queue, its list of runs and their review
status. The open "Skipped (n)" list sits below the run, in a block that scrolls on its own and does not cover the run.

Runs are added from the Runs sheet or from "Add to review queue…" on a run. The Runs sheet shows each run's first input line,
agent and relative time, marks runs already in a queue ("In <queue>"), and does not add a run to a queue twice. A run's feedback
shows under its turn, in Chat and in Graph (who rated it, the rating in words, the comment and the team note), and in the run record. The Review pages load on demand,
so they add nothing to the page's first load. The screens use the `/studio/v1/annotation-queues` routes through
`StudioClient.annotationQueues`.

## Tracing projects

A tracing project is a named group that runs are recorded into (`/studio/v1/projects`; in Studio "project" also means the code project, so the page says "tracing project" where the two could be mistaken). Home's Projects link, beside its Agents heading, opens the Projects page (`#/projects`, `src/projects/`): each project with its name, description, run count and last run time, and one action, New project, on an empty page. The counts and times are left out when the server does not give them (a caller whose runs are scoped). A project is made, renamed and deleted on that page. A name is checked before the server is asked (a letter or digit first, then letters, digits, spaces and `. _ : -`, up to 128 characters), and the server's own answer, such as a name already taken, is shown in its words with the form kept open. Deleting asks first and says the runs stay and lose the project. A project's page (`#/projects/<id>`) shows its runs, the Runs list filtered by `?project=`, each linking to its run, with a link back to the Projects page.

A run joins a project in Run settings: the Project choice lists the caller's projects by name, and the next runs from the page send `project` with that name (a stateless batch sends it too). Where a run is sent, the composer shows the choice in words, "Project: <name>" or "No project", and a click opens Run settings (in an agent's Graph the message box's Options button holds a Project choice in its place); with a project chosen the line under the composer reads "New runs go to <name>". The runs list (the Runs sheet) has a Project filter, shows each run's project, and shows an active project as a chip, "Project: <name> ×", whose × clears it. Home has a Runs link beside Projects that opens the list over Home, and a project's page has "Show these runs in the runs list", which opens it filtered to that project; from those places a row opens its run on its conversation. A project's page lists each run by the first line of its input, with the agent, the status in words and a relative time (the exact time on hover); the run's id is behind a Copy run id action. The run record opens with the run's project as a link to its page. A run with no project shows nothing in those places.

## Edit state and reducers

Edit state on a native workflow lists each shared state channel the entry declares (`stateChannels` on the entry view, read-only) with its reducer's name and its current value at the checkpoint. A channel takes an add: the JSON you enter is the value its reducer receives, and Studio does not compute the result in the browser; the line under the field says it is applied by that reducer on save. A channel left empty is not sent, and the node's own values (shown without the channel keys) stay a merge into the chosen node's output. "As node" lists the nodes that finished at the checkpoint and starts on the first of them. Save sends the one thread state update; after a write that used a channel, the panel shows the state the server returned and Open run follows. A refusal, such as a repeated key on a channel without a reducer (400 naming `command.update`), is shown in the server's words, nothing is applied, and the edits stay. The LangGraph bridge fork panel says its updates are applied by the app's reducer on save and shows each channel's current value; the bridge does not report reducer names, so it names none.

## Continuing a fork, thread history and branches

A forked run that is paused shows Continue from here on its turn and in its step view; it calls the same continue route as the run bar, and the turn reads running at once, then its real step count. In a paused run a node that has not run reads "Waiting to run"; a finished run still reads "Not run". The forked turn shows the question of the turn it came from. Thread state history reads in plain words: rows are grouped by turn and read like "Turn 1 · after Route · 3:36 PM", with the relative time and the exact time on hover. Run and checkpoint ids and the raw JSON sit behind Details, with Copy id. Where Edit state is unavailable a row gives one short reason. Compare says "Pick 2 checkpoints to compare", then "1 of 2 picked"; two picks open the side-by-side per-channel checkpoint compare through its link. From 1280px wide the history docks beside the graph. A turn with more than one branch has a labelled "Branch 2 of 2" control with Previous and Next buttons, and the conversations rail shows how many branches a thread has. A run forked from a state edit shows each value the edit changed under its lineage note, paused and after Continue, in any tab: "State changed: title = \"Edited\"" for a value, or for a channel the value its reducer gave ("State changed: notes = [...]"), read by comparing the parent's checkpoint with the new run's checkpoint at that step; the next step's view shows the same value in what it was given.

## Generative UI components

A bridge chat shows each UI message a LangGraph graph pushes (`push_ui_message`) under the chat message its `metadata.message_id` names; one without a message id follows the conversation. Each component renders in `GenUiFrame`: an iframe with `sandbox="allow-scripts"` and no `allow-same-origin`, loaded from `/studio/v1/ui-frame`. Each frame load starts with a handshake: the page posts a hello holding a fresh random nonce and posts nothing else before the frame's `omega-ui:ready` reply echoes it, and every later message in either direction carries the nonce. A frame that loads a second document is replaced by the placeholder. The page fetches the entry's bundle with its own key, posts it into the frame, then posts props. It accepts only messages from that frame's window that pass `parseStudioUiFrameMessage` (each with the nonce; `omega-ui:size` sizes the frame within a bound, `omega-ui:event` reaches the page as data, `omega-ui:error` shows a note). Page code does not evaluate component output. A name the entry's bundles do not export, and a bundle that failed to build, show a placeholder. The state view lists the thread state's `ui` key.

## Build

`pnpm --filter @omega/studio-ui build` runs `build/build.mjs` through the repository's atomic dist publisher: tsc for
the Node side (`src/index.ts`: `findStudioUiApp()` locates the built page) and esbuild for the page into `dist/app`
(`index.html` with a nonce placeholder, `assets/*` and `asset-manifest.json`). The build fails when the page is over
its size budget: 450 KB gzipped for the initial load, 900 KB for everything (`build/budgets.mjs`). The page links one stylesheet; a lazy chunk's CSS file whose every style is in it is left out of
`dist/app` and of the budget (`build/page-styles.mjs`). The page displays a
loading shell before React mounts: a 48 px header with the product name, "Omega Studio", in the app's header tokens,
and a live status that is empty in the HTML. An inline script sets the status to "Loading Studio…" 100 ms after the
stylesheet has loaded, so screen readers announce it, and after four seconds updates the same status to "Still loading
Studio…", without another request. The shell stays over the page while the first view (Home, an agent, a card) draws
nothing, and goes in the frame where that view first paints, so no frame is empty (`src/app/boot-shell.ts`).

What counts as initial is `INITIAL_DEFINITION` in `build/budgets.mjs`; the build guard measures it with `initialFiles`
and records each file as `initial` in `asset-manifest.json`:

> The initial load is every JS and CSS byte the first route (Home) requests before it is interactive: index.html, the entry script with all its static imports (transitive), every chunk index.html preloads (modulepreload) with its static imports, and the stylesheets index.html links, each measured with gzip at level 9. Chunks the page loads with import() are not initial; the total is index.html and every file the build emits, fonts included, gzip level 9 as well.

An agent's workspace (`src/app/entry-screen-chunk.tsx`: the map, the chat, the panels and their menus) is its
own chunk, loaded the first time an agent is opened; while it loads, the page shows "Opening the agent…" in the
workspace's place, the line the workspace shows while it reads the agent. The "Open a deployment chat" sheet's chunk, which Home's
modules start loading as they load, is preloaded by index.html and counted as initial.
`e2e/r3-home-initial.spec.ts` checks that a cold load of Home requests no JS or CSS outside the initial files.

Drawers opened from a ⋯ menu (Memory, the keyed store, Evaluators, Subagents, Audit, Thread state history, Edit
state) load as their own chunks (`src/app/lazy-chunk.ts`), outside the initial load; their CSS stays in the entry style.

## Tests

- `pnpm --filter @omega/studio-ui test`: unit tests in Node (run model, layout, key intake and gate, safe text,
  routes and selection, the state diff, the form model and recall, thread words, budgets, the Events drawer's rows,
  run options, the task tree's layout and words, the society's lanes, panel and words, the handoff route geometry and
  card, the instructions summary).
- `pnpm --filter @omega/studio-ui test:e2e`: the acceptance suites in Chromium, Firefox and WebKit (Playwright
  1.60.0) against the built `omega dev` on a copy of the Studio fixture project: the page (`e2e/studio.e2e.test.ts`,
  the screenshot sheet), inspection (`e2e/inspect.spec.ts`: State and Diff, whose patch must equal one the test
  computes from `GET` checkpoints; the typed form; recall; a failed node; thread filters; deep links) and reloads
  (`e2e/reload.spec.ts`: an edit to `router.ts` while the page is open, then a rename of `fast`; and the worker
  killed during a run, then Continue) and the run protocol (`e2e/run-protocol.e2e.test.ts`: the Events drawer's rows
  equal the server's mode frames and Parent only hides nested graphs' rows; a run set to cancel when its page closes
  is cancelled when its tab closes; a delayed start shows Queued; Run again on a failed run) and the task tree
  (`e2e/task-tree.e2e.test.ts`: the tree's card count rises across at least 3 frames during the run and the live
  tree equals the tree step's output; scrubbing to event N equals the test's own fold of the first N events the
  server streams; after a restart the replayed tree equals the live one; its solver and certifier are scripted
  (deterministic)), the society (`e2e/society.e2e.test.ts`: the server's frames are numbered 1..N and core's
  sequences run from 0 with none missing; each roster gives every role to its highest streamed bid; scrubbing to
  frame N equals the test's own fold of the first N frames; after a restart the replayed society equals the live
  one; its bidding model, planner and workers are scripted (deterministic)) and handoffs (`e2e/handoffs.e2e.test.ts`:
  the overlay is off by default and, on, its routes equal exactly the routes the test works out from the specs, with
  locks on the approval ones; a run draws each delegation's route once and every count equals the delegations the
  server stored; a team renders one agent node per member; the About tab), and chat (`e2e/chat.spec.ts`: three
  streamed turns on `support`, a restart after which the transcript is byte-identical, an edit whose original branch
  keeps its hash, a retry, tool-call ids equal to `GET`, a concurrent API send's `409 thread_busy`, and Stop) and run
  presets (`e2e/presets.spec.ts`: two presets made in the sheet whose instructions `support`'s model asserts, one
  thread under both, one stored graph, a version with its diff and a rollback that reproduces v1's reply, a `422`
  context path, a gear edit whose diff is the one field, a run from the agent's Graph, Copy as JSON, and a restart) and
  datasets (`e2e/datasets.spec.ts`: the route step added from the node panel equals the step, in
  `.omega/studio/datasets/lanes.jsonl`; a 3-row experiment under a preset shows "3 of 3" while the page is used
  meanwhile, with exactly 3 scores, each linked to a stored run whose input equals its row, and "Open run" opens
  one), and decisions (`e2e/decisions.spec.ts`: approval-pair's two decisions,
  a reject that needs a reason, a wait answer refused with its paths, the before-dot on `final` and Continue, an
  API race and a replayed key, a tampered receipt the audit trail names, and an unreadable row that is one banner),
  the audit trail on an audit file edited behind `omega dev`'s back (`e2e/audit-restart.spec.ts`, one seeded project
  copied per case: a receipt's own seq field changed is the one row marked; the newest receipt stripped, the middle
  one deleted while stopped or while running, or the newest deleted: one banner, no row marked, and the next run's
  receipt starts segment 2 at seq 4; the middle receipt rewritten with its hash recomputed: a banner between #2 and
  #3 that names neither, no row marked or checked; a receipt's own hash or id edited while running: that row is
  marked; the head table dropped, or its trigger, while running, or replaced under its name in another case: every
  write still answers and is receipted; a receipt's id set to another's: every row is listed by its row id), and
  time travel (`e2e/fork.spec.ts`: FORK-A through the side panel, previewed "Next: slow (was fast)" and run slow,
  final, where a replay from the same step runs fast, final; an approved approval-pair run replayed from its waiting
  step asks again; refusals in words; a child fork and earlier-step patches refused by the built server; a thread
  copied from the rail and independent; changed code needing "Run with the current code", a renamed node blocking the
  step), and
  tool calls (`e2e/tools.spec.ts`:
  support-tools' write_file decided with edited content, written exactly once; a reject that writes nothing; the
  worker killed while the call waits, then Continue asks again), and Calls (`e2e/calls.spec.ts`: the prompt and
  tokens of support-tools' first model call, its reply seen growing as it streams, the progress tool, the failing
  tool, Timing, and `--content-lane=off`). Its models
  are function models (deterministic). Every non-loopback request is aborted and recorded and must not happen.
  Build the CLI first
  (`pnpm --filter "@omega/cli..." build`) and install the browsers (`pnpm --filter @omega/studio-ui exec playwright
  install chromium firefox webkit`).
