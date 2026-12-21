"""The wire shapes of a deployed agent's `/studio/v1` API, as the client's methods return them.

Each view is a `TypedDict`: at run time every value is a plain `dict` decoded from JSON, and these classes only
tell a type checker which keys it has. Field names are the server's own (`entryId`, `createdAt`). Fields a
server may leave out are in a `total=False` class; the rest are always present, some as `None`.

Naming: the server's run presets are LangGraph's assistants. The client namespace is `assistants`; on the wire a
run names its assistant as `preset` and a catalog lists `presets`.
"""
from collections.abc import Mapping, Sequence
from typing import Any, Dict, List, Literal, Optional, Protocol, Tuple, TypedDict, Union

__all__ = [
    "JsonObject", "RunStatus", "StreamMode", "MultitaskStrategy", "CancelAction", "ThreadStatus", "InterruptDecision",
    "ServerInfo", "Entry", "EntryList", "GraphDocument", "EntrySchemas",
    "AssistantRef", "AssistantConfig", "AssistantVersion", "Assistant", "AssistantCatalog", "AssistantChange",
    "AssistantDiff", "AssistantDeleted", "AssistantSubgraph", "AssistantSubgraphs",
    "EvaluatorCreate", "EvaluatorVersion", "EvaluatorList", "EvaluatorDeleted", "EvaluatorQuery",
    "ExperimentPresetRef", "ExperimentCreate", "ExperimentRunPreset", "ExperimentJudgeScore", "ExperimentResult", "ExperimentSummary",
    "Experiment", "ExperimentList", "ExperimentQuery", "ExperimentChange", "ExperimentRowSide", "ExperimentRowComparison",
    "ExperimentComparison", "ExperimentStatus", "ExperimentResultStatus",
    "ThreadRun", "ThreadTtl", "Thread", "ThreadList", "ThreadField", "THREAD_FIELDS", "ThreadSelected", "ThreadSelectedList", "ThreadDeleted",
    "DatasetRowSource", "DatasetRow", "DatasetSummary", "DatasetList", "Dataset", "DatasetDeleted", "DatasetRowAdded",
    "DatasetRowsAdded", "DatasetRowsBatchError", "DatasetRowsBatchErrorDetail", "DatasetRowUpdated", "DatasetRowDeleted", "DatasetRowPreview",
    "RunState", "SubgraphState", "ThreadState", "CheckpointState", "Checkpoint", "HistoryPage", "ThreadHistoryState", "CheckpointPage",
    "Breakpoints", "RunBreakpoints", "RunRequest", "Command", "RunEvent", "RunPolicyView", "RunStep", "RunPreset", "Run", "RunCreateMetadata", "RunListItem", "RunList", "RunDeleted", "RunsCancelled",
    "RunMemoryRecord", "RunMemory", "RunMemoryCreate", "RunMemoryCreated", "RunMemoryDeleted", "CheckpointDrift", "RunDrift",
    "RunEvaluationRequest", "RunEvaluation", "RunEvaluationList", "RunFeedback", "RunFeedbackList", "RunFeedbackDeleted",
    "Receipt", "ListedReceipt", "ReceiptList", "ReceiptBreak", "ReceiptVerification",
    "Interrupt", "InterruptList", "InterruptResolved", "InterruptResolution", "InterruptsResolveRequest", "InterruptsResolved",
    "CronCreate", "Cron", "CronList", "CronDeleted",
    "StoreItem", "StoreSearchItem", "StoreSearchResult", "StoreDeleted", "Namespaces",
    "StreamPart", "ModeFrame",
    "ForkDecision", "ForkReroute", "ForkDrift", "ForkPlan", "ForkPreview", "ForkResult",
    "ThreadChatChoice", "ThreadChatNavigation", "ThreadChatToolCall", "ThreadChatMessage", "ThreadChatView",
    "TracedKind", "TraceSpanData", "TraceEvent", "TraceSink",
]

JsonObject = Dict[str, Any]


class _EvaluatorCreate(TypedDict):
    name: str
    judge: JsonObject


class EvaluatorCreate(_EvaluatorCreate, total=False):
    """A named experiment evaluator; the server validates the judge specification."""
    description: str


class EvaluatorVersion(EvaluatorCreate):
    """One immutable version of a named evaluator."""
    version: int
    createdAt: str


class EvaluatorList(TypedDict):
    """Latest versions in name order; total counts names, not versions."""
    evaluators: List[EvaluatorVersion]
    total: int


class EvaluatorDeleted(TypedDict):
    """Deletion removes every version of the named evaluator."""
    protocol: Literal[1]
    evaluator: str
    versions: int


class EvaluatorQuery(TypedDict, total=False):
    """Names to return (default 100, zero allowed) and skip (default zero)."""
    limit: int
    offset: int

# ── Experiments ──────────────────────────────────────────────────────────────────────────────────────

ExperimentStatus = Literal["running", "completed", "interrupted"]
"""`running` while rows remain, `completed` once every row has run, `interrupted` when the server stopped first."""

ExperimentResultStatus = Literal["pending", "running", "waiting", "scored", "failed"]
"""A row's progress; `waiting` while its run waits for a person."""


class _ExperimentPresetRef(TypedDict):
    id: str


class ExperimentPresetRef(_ExperimentPresetRef, total=False):
    """A run preset an experiment runs with; without `version` the preset's active version."""
    version: int


class _ExperimentCreate(TypedDict):
    dataset: str
    entry: str


class ExperimentCreate(_ExperimentCreate, total=False):
    """The body of `experiments.start`: one entry run on every row of one dataset.

    preset is a preset reference, None to run the entry as written, or absent for the entry's default preset.
    evaluators holds one to twenty inline judge specs or `{"ref": "name"}` / `{"ref": "name@2"}` registry references.
    The server validates everything but the two names.
    """
    preset: Optional[ExperimentPresetRef]
    evaluators: List[JsonObject]
    name: str


class ExperimentRunPreset(TypedDict):
    """The preset an experiment ran with, pinned to one version."""
    id: str
    name: str
    version: int


class ExperimentJudgeScore(TypedDict):
    """One judge's score on one row."""
    id: str
    kind: str
    score: float
    passed: bool
    required: bool
    weight: float
    reason: str


class _ExperimentResult(TypedDict):
    index: int
    rowId: str
    status: ExperimentResultStatus
    runId: Optional[str]
    runStatus: Optional[str]
    score: Optional[float]
    passed: Optional[bool]
    judges: List[ExperimentJudgeScore]
    error: Optional[str]


class ExperimentResult(_ExperimentResult, total=False):
    """One dataset row's result: the stored run it became and how it scored.

    reference is the row's reference output; output is the run's output once it ended (absent when too large);
    notScored is `no_reference` when an evaluator needs a reference the row lacks.
    """
    reference: Any
    output: Any
    notScored: Literal["no_reference"]


class ExperimentSummary(TypedDict):
    """An experiment without its per-row results, as `experiments.list` returns it."""
    protocol: str
    id: str
    name: str
    dataset: str
    entryId: str
    preset: Optional[ExperimentRunPreset]
    status: ExperimentStatus
    total: int
    done: int
    scored: int
    passed: int
    score: Optional[float]
    createdAt: str
    updatedAt: str
    endedAt: Optional[str]
    problem: Optional[str]


class Experiment(ExperimentSummary):
    """An experiment with its resolved evaluators and every row's result."""
    evaluators: List[JsonObject]
    results: List[ExperimentResult]


class ExperimentList(TypedDict):
    """Experiments, newest first."""
    protocol: str
    experiments: List[ExperimentSummary]


class ExperimentQuery(TypedDict, total=False):
    """Narrows `experiments.list` to one dataset or one entry."""
    dataset: str
    entry: str


ExperimentChange = TypedDict("ExperimentChange", {
    "id": str, "metric": str, "label": str, "from": Any, "to": Any, "delta": Optional[float],
    "direction": Literal["improved", "regressed", "changed", "unchanged"],
    "severity": Literal["info", "warning", "critical"], "summary": str
})
"""One metric that differs between the two experiments. `from` is a Python keyword, so this type is declared in its functional form."""


class _ExperimentRowSide(TypedDict):
    runId: Optional[str]
    passed: Optional[bool]
    score: Optional[float]


class ExperimentRowSide(_ExperimentRowSide, total=False):
    """One side of a compared row; output is the run's output as that experiment kept it, when it kept one."""
    output: Any


class _ExperimentRowComparison(TypedDict):
    rowId: str
    baseline: Optional[ExperimentRowSide]
    candidate: Optional[ExperimentRowSide]
    direction: Literal["improved", "regressed", "changed", "unchanged"]


class ExperimentRowComparison(_ExperimentRowComparison, total=False):
    """One dataset row in both experiments; a side is None when the row is not in that experiment.

    reference is the row's reference output as the candidate ran it, else as the baseline did; absent when neither had one.
    """
    reference: Any


class ExperimentComparison(TypedDict):
    """Two experiments of one entry on one dataset, compared; the verdict reads the checks only."""
    protocol: str
    baselineId: str
    candidateId: str
    entryId: str
    dataset: str
    baselinePreset: Optional[ExperimentRunPreset]
    candidatePreset: Optional[ExperimentRunPreset]
    status: Literal["improved", "regressed", "changed", "unchanged"]
    verdict: Literal["better", "worse", "mixed", "changed", "same"]
    summary: str
    improvements: int
    regressions: int
    criticalRegressions: int
    changes: List[ExperimentChange]
    rows: List[ExperimentRowComparison]
    generatedAt: str


class DatasetRowSource(TypedDict):
    """The step of a run that a row was kept from."""
    runId: str
    nodeId: str
    superstep: int
    entryId: Optional[str]


class _DatasetRow(TypedDict):
    id: str
    input: Any
    output: Any
    source: Optional[DatasetRowSource]
    createdAt: Optional[str]


class DatasetRow(_DatasetRow, total=False):
    """One row: its input, its reference output (None: none) and, for a kept step, where it came from."""
    split: str


class DatasetSummary(TypedDict):
    name: str
    rows: int
    updatedAt: Optional[str]
    entries: List[str]


class DatasetList(TypedDict):
    """Every local dataset, and the folder they are kept in (None: in memory only)."""
    protocol: Literal["studio-datasets/1"]
    location: Optional[str]
    datasets: List[DatasetSummary]


class Dataset(TypedDict):
    """One dataset with every row."""
    protocol: Literal["studio-datasets/1"]
    name: str
    location: Optional[str]
    rows: List[DatasetRow]


class DatasetDeleted(TypedDict):
    protocol: Literal["studio-datasets/1"]
    dataset: str
    rows: int


class DatasetRowAdded(TypedDict):
    """The row as stored and how many rows the dataset holds."""
    protocol: Literal["studio-datasets/1"]
    dataset: str
    row: DatasetRow
    rows: int


class DatasetRowsBatchErrorDetail(TypedDict):
    """The exception's class name and message, HTTP status if known, error code and batch outcome."""
    name: str
    message: str
    status: Optional[int]
    code: str
    outcome: Literal["refused", "unknown"]


class DatasetRowsBatchError(TypedDict):
    """The failed batch's index (from 0), first row index, row count, refusal flag, upload ID and plain error record."""
    batch: int
    firstRow: int
    rowCount: int
    refused: bool
    idempotencyKey: str
    error: DatasetRowsBatchErrorDetail


class DatasetRowsAdded(TypedDict):
    """`add_rows`'s answer: acknowledged rows and batches (including replayed batches), the replayed batch count,
    dataset size from the last acknowledgement, completion flag, failed batch and count of rows not sent or refused."""
    protocol: Literal["studio-datasets/1"]
    dataset: str
    added: int
    rows: Optional[int]
    batches: int
    replayed: int
    complete: bool
    errors: List[DatasetRowsBatchError]
    notSent: int


class DatasetRowUpdated(TypedDict):
    """The row as it is now and how many rows the dataset holds."""
    protocol: Literal["studio-datasets/1"]
    dataset: str
    row: DatasetRow
    rows: int


class DatasetRowDeleted(TypedDict):
    protocol: Literal["studio-datasets/1"]
    dataset: str
    rowId: str
    rows: int


class DatasetRowPreview(TypedDict):
    """The row that keeping a step as a test would write; nothing is stored."""
    protocol: Literal["studio-datasets/1"]
    input: Any
    output: Any
    source: DatasetRowSource


# ── Literal sets: the JavaScript client's, value for value and in its order ──────────────────────────

RunStatus = Literal["succeeded", "failed", "waiting", "running", "paused", "interrupted", "cancelled", "queued"]
"""A run's status: core's `succeeded`, `failed` and `waiting`, and the server's `running`, `paused`, `interrupted`, `cancelled` and `queued`."""

StreamMode = Literal["values", "updates", "messages", "messages-tuple", "custom", "debug", "events", "tasks", "checkpoints"]
"""A run stream's mode. `values`: the state at each checkpoint. `updates`: each finished node's output. `messages`:
model text as it streams. `custom`: data the graph's own code emits. `debug`: all of it. `events`: every stored event
as it is. `tasks`: node starts, retries and results. `checkpoints`: each checkpoint with its state."""

MultitaskStrategy = Literal["reject", "enqueue", "interrupt", "rollback"]
"""What a run start does when its thread is busy: refuse it (409 `thread_busy`), queue it, or cancel the busy run (kept, or deleted)."""

CancelAction = Literal["interrupt", "rollback"]
"""A cancel `interrupt`s a run (cancelled, every checkpoint kept) or `rollback`s it (cancelled and deleted)."""

ThreadStatus = Literal["idle", "busy", "waiting", "paused", "interrupted", "error"]
"""A thread's status, derived from its runs."""

InterruptDecision = Literal["approve", "reject", "answer", "continue"]
"""A person's decision for an interrupt; the interrupt lists which decisions it accepts."""

# ── Server and entries ───────────────────────────────────────────────────────────────────────────────

class _ServerName(TypedDict):
    name: str
    version: str

class _ProjectSummary(TypedDict):
    name: str
    entries: int
    loadErrors: int

class _Deployment(TypedDict):
    name: str
    revision: int

class _ServerInfo(TypedDict):
    protocol: str
    supported: List[str]
    server: _ServerName
    project: _ProjectSummary
    capabilities: List[str]

class ServerInfo(_ServerInfo, total=False):
    """`info()`: which server answers and what it serves."""
    deployment: Optional[_Deployment]

class _Entry(TypedDict):
    id: str
    kind: str
    label: str
    status: Literal["ready", "error"]
    runnable: bool
    default: bool

class Entry(_Entry, total=False):
    """One runnable thing the project declares (an agent, a workflow, a team)."""
    description: str
    examples: List[str]

class EntryList(TypedDict):
    """`entries()`: the deployed project's entries."""
    entries: List[Entry]

class _GraphXray(TypedDict):
    requested: int
    available: int

class GraphDocument(TypedDict):
    """An entry's declared graph; nested node, edge and issue records pass through as JSON."""
    protocol: Literal["studio-graph/1"]
    entryId: str
    kind: str
    static: Literal[True]
    workflowId: Optional[str]
    name: str
    fingerprint: str
    entryNodeIds: List[str]
    outputNodeId: Optional[str]
    xray: _GraphXray
    nodes: List[JsonObject]
    edges: List[JsonObject]
    issues: List[JsonObject]

class _DeclaredSchema(TypedDict):
    source: Literal["manifest", "agent", "langgraph"]
    schema: JsonObject

class _ToolSchema(TypedDict):
    name: str
    description: str
    input: JsonObject
    nodeIds: List[str]

class _EntrySchemas(TypedDict):
    protocol: Literal["studio-schemas/1"]
    entryId: str
    input: Optional[_DeclaredSchema]
    output: Optional[_DeclaredSchema]
    state: Optional[_DeclaredSchema]
    tools: List[_ToolSchema]

class EntrySchemas(_EntrySchemas, total=False):
    """An entry's declared schemas, with None where none was declared. A LangGraph bridge entry also has its
    graph's `config` and `context` schemas (source "langgraph"); other entries leave them out."""
    config: Optional[_DeclaredSchema]
    context: Optional[_DeclaredSchema]

# ── Assistants (the server's run presets) ────────────────────────────────────────────────────────────

class _AssistantSubgraph(TypedDict):
    nodes: List[JsonObject]
    edges: List[JsonObject]

class AssistantSubgraph(_AssistantSubgraph, total=False):
    """A flattened subgraph descriptor with immediate children selected by parentId.

    Descriptor fields and extensions pass through unchanged; even an empty descriptor is retained.
    Collapsed subgraphs have empty child lists. This is graph structure, not a schema document.
    """
    workflowId: str
    name: str
    mode: Literal["workflow", "map"]
    expanded: bool
    nodeCount: int
    edgeCount: int
    totalNodeCount: int
    entryNodeIds: List[str]
    outputNodeId: Optional[str]

AssistantSubgraphs = Dict[str, AssistantSubgraph]
"""Visible subgraphs keyed by their owning nodes' namespaced ids."""

class _AssistantRef(TypedDict):
    id: str

class AssistantRef(_AssistantRef, total=False):
    """An assistant a run uses: its active version unless one is pinned."""
    version: int

class AssistantConfig(TypedDict, total=False):
    """One assistant version's configuration; what it leaves out stays as the project's source has it."""
    model: str
    instructions: str
    tools: List[str]
    metadata: JsonObject
    context: JsonObject
    nodes: Dict[str, JsonObject]

class _AssistantVersion(TypedDict):
    version: int
    config: AssistantConfig
    createdAt: str
    note: Optional[str]

class AssistantVersion(_AssistantVersion, total=False):
    """One saved version of an assistant. name, description and entryId are the assistant's with this version: None on a
    version written before versions kept them, and absent from an older server."""
    name: Optional[str]
    description: Optional[str]
    entryId: Optional[str]

class _AssistantIncarnation(TypedDict, total=False):
    """Keys an older server omits."""
    incarnation: str


class Assistant(_AssistantIncarnation):
    """A named, versioned run configuration of one entry. Versions never change; activating an older one rolls back."""
    id: str
    entryId: str
    name: str
    description: Optional[str]
    activeVersion: int
    latestVersion: int
    default: bool
    createdAt: str
    updatedAt: str
    versions: List[AssistantVersion]

class AssistantCatalog(TypedDict):
    """An entry's assistants, its default, and what an assistant of it can set."""
    protocol: str
    entryId: str
    defaultPresetId: Optional[str]
    presets: List[Assistant]
    options: JsonObject

class AssistantChange(TypedDict):
    """One changed path between two versions, such as `$.instructions`."""
    path: str
    kind: Literal["added", "removed", "changed"]
    before: Any
    after: Any

# `from` is a Python keyword, so this view is spelled the functional way.
AssistantDiff = TypedDict("AssistantDiff", {
    "protocol": str,
    "presetId": str,
    "from": int,
    "to": int,
    "changes": List[AssistantChange],
})
AssistantDiff.__doc__ = "Field-level changes between two versions of an assistant."

class AssistantDeleted(TypedDict):
    """The result of deleting an assistant."""
    presetId: str
    entryId: str
    deletedVersions: int
    wasDefault: bool

# ── Threads ──────────────────────────────────────────────────────────────────────────────────────────

class ThreadRun(TypedDict):
    """A run's summary within a thread."""
    id: str
    status: RunStatus
    toolCallWaiting: bool

class ThreadTtl(TypedDict):
    """A thread's own time-to-live: under omega serve it is deleted once ttlMinutes (1 to 525600) pass without activity."""
    strategy: Literal["delete"]
    ttlMinutes: int

class _Thread(TypedDict):
    id: str
    entryId: Optional[str]
    name: str
    metadata: JsonObject
    status: ThreadStatus
    runs: List[ThreadRun]
    runCount: int
    lastRunId: Optional[str]
    lastRunStatus: Optional[RunStatus]
    createdAt: str
    updatedAt: str

class Thread(_Thread, total=False):
    """A thread groups the runs of one entry; its status and state come from its runs."""
    ttl: ThreadTtl
    # Each extract alias's value, None where its path is missing; present when the list asked for extract.
    extracted: Dict[str, Any]

class ThreadList(TypedDict):
    """A page of matching threads, with the total match count and the next page's offset (None on the last)."""
    threads: List[Thread]
    total: int
    nextOffset: Optional[int]

ThreadField = Literal["id", "entryId", "name", "metadata", "model", "status", "runs", "runCount", "lastRunId",
                      "lastRunStatus", "createdAt", "updatedAt", "ttl", "extracted"]
# Every field a thread list's select accepts; id is returned whether or not it is named.
THREAD_FIELDS = ("id", "entryId", "name", "metadata", "model", "status", "runs", "runCount", "lastRunId",
                 "lastRunStatus", "createdAt", "updatedAt", "ttl", "extracted")

class ThreadSelected(TypedDict, total=False):
    """A thread under a list's select: id and only the selected fields."""
    id: str
    entryId: Optional[str]
    name: str
    metadata: JsonObject
    model: Optional[str]
    status: ThreadStatus
    runs: List[ThreadRun]
    runCount: int
    lastRunId: Optional[str]
    lastRunStatus: Optional[RunStatus]
    createdAt: str
    updatedAt: str
    ttl: JsonObject
    extracted: Dict[str, Any]

class ThreadSelectedList(TypedDict):
    """A thread list asked with select: the same page, total and paging, with projected threads."""
    threads: List[ThreadSelected]
    total: int
    nextOffset: Optional[int]

class ThreadDeleted(TypedDict):
    """The runs a thread delete removed, and those kept because the project's own run store holds them."""
    threadId: str
    deletedRunIds: List[str]
    keptRunIds: List[str]

# ── State, history and checkpoints ───────────────────────────────────────────────────────────────────

class RunState(TypedDict):
    """What a run holds now: the state of its last durable checkpoint, or Nones before its first."""
    runId: str
    threadId: Optional[str]
    status: RunStatus
    checkpointId: Optional[str]
    phase: Optional[str]
    superstep: Optional[int]
    values: Optional[JsonObject]
    next: List[str]
    completed: List[str]
    output: Any

class SubgraphState(TypedDict, total=False):
    """A child workflow (or one map item) of a checkpoint, with its own state as that checkpoint recorded it."""
    node: str
    namespace: str
    index: int
    state: RunState
    subgraphs: List["SubgraphState"]
    cut: bool

class _ThreadStateRequired(TypedDict):
    threadId: str
    runId: Optional[str]
    state: Optional[RunState]

class ThreadState(_ThreadStateRequired, total=False):
    """A thread's state: its newest run's state, or Nones when it has no run yet.

    `subgraphs` and `subgraphsUnavailable` are present only when state was read with subgraphs=True.
    """
    subgraphs: List[SubgraphState]
    subgraphsUnavailable: Dict[str, str]

class _CheckpointState(TypedDict):
    runId: str
    threadId: Optional[str]
    checkpoint: JsonObject

class CheckpointState(_CheckpointState, total=False):
    """A checkpoint, together with its run and thread ids.

    Thread history items also carry metadata: source ("input" for the initial boundary at
    superstep -1, "loop" otherwise), step (the superstep) and run_id, plus the top-level keys
    of the metadata the run was started with.
    """
    metadata: JsonObject

Checkpoint = CheckpointState

class ThreadHistoryState(TypedDict, total=False):
    """One item of LangGraph's thread history (threads.get_history): the checkpoint's values, next nodes and tasks, its interrupts
    (empty for a checkpoint of this server), created_at, a checkpoint reference (thread_id, checkpoint_ns, checkpoint_id,
    checkpoint_map {}), the next older item's as parent_checkpoint (None for the oldest of a page) and metadata. A server-sent
    native LangGraph view is passed through whole."""
    values: JsonObject
    next: List[str]
    tasks: List[JsonObject]
    interrupts: List[JsonObject]
    created_at: Optional[str]
    checkpoint: Optional[JsonObject]
    parent_checkpoint: Optional[JsonObject]
    metadata: JsonObject

class HistoryPage(TypedDict):
    """A thread's checkpoints newest first, a page at a time; pass `before` for the next (older) page."""
    order: Literal["newest_first"]
    items: List[CheckpointState]
    before: Optional[str]

class CheckpointPage(TypedDict):
    """A run's checkpoints newest first, a page at a time; pass `before` for the next (older) page."""
    order: str
    items: List[CheckpointState]
    before: Optional[str]

# ── Runs ─────────────────────────────────────────────────────────────────────────────────────────────

class Breakpoints(TypedDict, total=False):
    """Nodes of the top-level graph to pause before or after."""
    before: List[str]
    after: List[str]

class RunBreakpoints(TypedDict):
    """A run's breakpoint lists and whether they are live, returned by get_breakpoints and set_breakpoints."""
    runId: str
    breakpoints: Breakpoints
    live: bool

class Command(TypedDict, total=False):
    """LangGraph's Command, as runs.create, runs.wait and runs.stream take it (command=...).

    On a thread, ``{"resume": value}`` answers the thread's waiting interrupt instead of starting a run: with one
    waiting interrupt, value is its answer, or a mapping whose one key is that interrupt's id (a mapping with that id and
    other keys is refused); with several, value is a mapping of each waiting interrupt id to its answer.
    ``update`` (a mapping of state channels, or a sequence of ``(channel, value)`` pairs as LangGraph takes it,
    written before the run carries on) and ``goto`` (a node name, a Send
    ``{"node", "input"}`` or LangGraph's ``Send``, or a list of them) go in the thread's run request, with or without
    ``resume``, and the server resumes the waiting run with them. A native workflow takes ``update`` beside ``resume``
    and refuses ``goto``; a LangGraph entry takes all three. A None ``resume``, ``update`` or ``goto`` is refused before any
    request, as the server refuses it; leave the field out. An empty ``update`` beside a ``resume`` or a ``goto`` is sent as given and changes nothing, as in LangGraph; alone it is refused. ``command=None`` is no command, as in LangGraph: the call starts
    an ordinary run. A malformed command raises ``invalid_request`` before sending; the server answers one it receives with
    ``invalid_run``.
    """
    goto: Any
    update: Union[Mapping[str, Any], Sequence[Tuple[str, Any]]]
    resume: Any

class _RunRequest(TypedDict):
    input: Any

class RunRequest(_RunRequest, total=False):
    """A run request. On a thread, the entry is the thread's own."""
    entry: str
    preset: Optional[AssistantRef]
    metadata: JsonObject
    breakpoints: Breakpoints
    sessionId: str
    userId: str
    workspaceId: str
    multitaskStrategy: MultitaskStrategy
    onDisconnect: Literal["cancel", "continue"]
    afterSeconds: int
    durability: Literal["sync", "exit"]
    # Thread runs only: "create" creates the thread with the path's id together with the run.
    ifNotExists: Literal["create", "reject"]
    webhook: Optional[str]
    webhookContext: Optional[Dict[str, Union[str, int, float, bool, None]]]

class RunEvent(TypedDict):
    """One notice of a run's result, as the run's policy view lists it under `runEvents`: never its body, the
    webhook or the context. `webhookStatus` is what the receiving route said of the run's webhook, or None."""
    noticeId: str
    attempt: int
    event: Literal["run.completed", "run.failed", "run.waiting"]
    state: Literal["pending", "sent", "rejected", "expired"]
    code: Optional[str]
    webhookStatus: Optional[str]

class _RunPolicyView(TypedDict):
    multitaskStrategy: Optional[MultitaskStrategy]
    onDisconnect: Literal["cancel", "continue"]
    afterSeconds: Optional[int]
    durability: Literal["sync", "exit"]
    startAfter: Optional[str]
    rerunOf: Optional[str]

class RunPolicyView(_RunPolicyView, total=False):
    """The policy a run was started with. `startAfter` is when a queued run may start (its delay) and `rerunOf` the
    run this one ran again, each or None. `cancellationReason` says why Studio itself cancelled this run (absent when a
    user cancelled it): "interrupted", a multitask interrupt cancelled it to restart with new input (its status stays
    cancelled); "studio_restart_before_start", Studio restarted before the delayed start; "studio_restart_queued",
    Studio restarted before a queued run with no delay started. With either restart reason, `cancellationMessage` says
    so in words a person can read. `webhook` is present when the run names a webhook or a webhook
    context, whose values are never shown. `runEvents` lists the notices of the run's result, oldest attempt first,
    on a server that sends run events. `runEventsHeld` says, in words a person can act on, why such a server holds
    the run's notices (it has a run events address but no credential it can use)."""
    cancellationReason: Literal["interrupted", "studio_restart_before_start", "studio_restart_queued"]
    cancellationMessage: str
    webhook: Literal[True]
    runEvents: List[RunEvent]
    runEventsHeld: str

class _RunStep(TypedDict):
    nodeId: str
    kind: str
    status: Literal["succeeded", "failed", "skipped", "waiting"]
    superstep: int
    startedAt: str
    endedAt: str
    input: Any

class RunStep(_RunStep, total=False):
    """One step of a run, as the run view reports it."""
    output: Any
    error: str

class RunPreset(TypedDict):
    """The assistant a run used."""
    id: str
    name: str
    version: int

class _Run(TypedDict):
    id: str
    workflowId: str
    traceId: str
    status: RunStatus
    createdAt: str
    updatedAt: str
    startedAt: str
    endedAt: Optional[str]
    output: Any
    supersteps: int
    steps: List[RunStep]
    checkpoints: List[JsonObject]
    threadId: Optional[str]
    entryId: Optional[str]

class RunCreateMetadata(TypedDict):
    """What on_run_created is called with: the new run's id, and its thread's id (None for a stateless run)."""
    run_id: str
    thread_id: Optional[str]

class Run(_Run, total=False):
    """A run as the server reports it, with the thread and entry it was started on."""
    approvals: List[JsonObject]
    metadata: JsonObject
    lastCheckpointId: str
    pause: JsonObject
    policy: RunPolicyView
    preset: RunPreset
    lineage: JsonObject
    stopReason: Any

class _RunListItem(TypedDict):
    id: str
    workflowId: str
    status: RunStatus
    createdAt: str
    updatedAt: str
    lastCheckpointId: Optional[str]
    threadId: Optional[str]
    entryId: Optional[str]

class RunListItem(_RunListItem, total=False):
    """A run summary in a run list.

    project is the id of the tracing project the run was recorded into; None when it has none or the
    caller's scope does not cover it."""
    project: Optional[str]

class RunList(TypedDict):
    """Runs, newest first."""
    runs: List[RunListItem]

class _RunDeleted(TypedDict):
    deleted: str

class RunDeleted(_RunDeleted, total=False):
    """The id of the deleted run; additional server response fields are preserved.

    receiptId is the write receipt the deletion left (the studio-receipt-id response header); it is
    left out when the server names none."""
    receiptId: str
class RunMemoryRecord(TypedDict, total=False):
    """One memory a run's identity can see. id, scope, content, tags and createdAt are always present."""
    id: str
    scope: Literal["global", "org", "workspace", "agent", "user", "session"]
    content: str
    tags: List[str]
    createdAt: str
    metadata: Dict[str, Any]
    changeable: bool
    shared: bool

class RunMemory(TypedDict, total=False):
    """A run's current memory, as get_memory returns it. With available True, records is present and writableScopes may be;
    with available False, reason says why the entry offers none here (and entryStore may be True)."""
    available: bool
    records: List[RunMemoryRecord]
    writableScopes: List[Literal["session", "user", "workspace", "agent", "org"]]
    reason: str
    entryStore: bool

class RunMemoryCreate(TypedDict, total=False):
    """A memory to add with create_memory. content is required."""
    content: str
    tags: List[str]
    scope: Literal["session", "user", "workspace", "agent", "org"]

class RunMemoryCreated(TypedDict):
    """The memory create_memory added."""
    record: RunMemoryRecord

class RunMemoryDeleted(TypedDict):
    """The answer to delete_memory."""
    deleted: bool

class CheckpointDrift(TypedDict):
    """Whether one checkpoint can still be forked on the graph its entry declares now: ok, warn or blocked."""
    checkpointId: str
    forkable: Literal["ok", "warn", "blocked"]
    reason: Optional[str]
    nodes: List[str]

class RunDrift(TypedDict):
    """Whether a run ran on its entry's current graph (graph: current, older or unknown), which nodes changed since,
    and its checkpoints' forkability."""
    runId: str
    entryId: Optional[str]
    graph: Literal["current", "older", "unknown"]
    basis: Literal["recorded", "graph"]
    ranOn: Optional[str]
    current: Optional[str]
    changedNodes: List[str]
    removedNodes: List[str]
    addedNodes: List[str]
    label: Optional[str]
    checkpoints: List[CheckpointDrift]

class RunsCancelled(TypedDict):
    """A bulk cancel's answer: the ids cancelled and the ids that had already ended, in request order."""
    cancelled: List[str]
    skipped: List[str]

class RunEvaluationRequest(TypedDict):
    """One to twenty inline StudioExperimentEvaluator records or StudioExperimentEvaluatorRef registry references.

    The server validates and resolves the nested JSON records; the client sends them unchanged.
    """
    evaluators: List[JsonObject]

class RunEvaluation(TypedDict):
    """A persisted evaluation of a terminal stored run, without executing the run again.

    evaluators holds StudioExperimentResolvedEvaluator records; judges holds StudioExperimentJudgeScore records.
    These nested records pass through unchanged. score is the server's non-negative aggregate score.
    """
    protocol: str
    id: str
    runId: str
    evaluators: List[JsonObject]
    score: float
    passed: bool
    judges: List[JsonObject]
    createdAt: str

class RunEvaluationList(TypedDict):
    """History in server order: newest first, with timestamp ties broken by insertion order."""
    protocol: str
    evaluations: List[RunEvaluation]

class RunFeedback(TypedDict):
    """One stored judgement on a run. The fields the caller did not send are None."""
    protocol: str
    id: str
    runId: str
    key: str
    score: Union[float, bool, None]
    value: Union[str, float, bool, None]
    comment: Optional[str]
    correction: Any
    source: str
    actor: str
    createdAt: str
    mine: bool

class RunFeedbackList(TypedDict):
    """A page of a run's feedback, newest first; nextCursor is None on the last page."""
    protocol: str
    feedback: List[RunFeedback]
    nextCursor: Optional[str]

class RunFeedbackDeleted(TypedDict):
    protocol: str
    id: str
    runId: str
    deleted: bool

# ── Interrupts ───────────────────────────────────────────────────────────────────────────────────────

class Interrupt(TypedDict):
    """One pause that waits on a person: an approval, a wait's answer, a breakpoint or a tool call."""
    id: str
    runId: str
    threadId: Optional[str]
    entryId: Optional[str]
    workflowId: str
    kind: Literal["approval", "wait", "breakpoint", "tool"]
    nodeId: str
    label: Optional[str]
    key: str
    checkpointId: str
    reason: str
    input: Any
    answerSchema: Optional[JsonObject]
    decisions: List[InterruptDecision]
    status: Literal["pending", "resolved", "withdrawn"]
    createdAt: str
    updatedAt: str
    expiresAt: Optional[str]
    resolution: Optional[JsonObject]

class _Receipt(TypedDict):
    id: str
    seq: int
    segment: int
    opens: Optional[Dict[str, Any]]
    at: str
    actor: str
    action: str
    operationId: str
    summary: str
    runId: Optional[str]
    threadId: Optional[str]
    interruptId: Optional[str]
    detail: JsonObject
    previousHash: Optional[str]
    hash: str

class Receipt(_Receipt):
    """One write in the audit trail: what was done, by whom, and the hash that chains it to the receipt before."""

class ListedReceipt(Receipt):
    """A receipt as the list shows it, with the id of the stored row it was read from."""
    rowId: str

class ReceiptList(TypedDict):
    """The audit trail, newest first; total counts every receipt the chain holds, whatever the filter."""
    receipts: List[ListedReceipt]
    total: int

class ReceiptBreak(TypedDict):
    """One place the receipt chain does not hold: scope is "receipt" (one record fails) or "chain" (a link fails)."""
    scope: Literal["receipt", "chain"]
    segment: int
    seq: int
    afterSeq: int
    receiptId: Optional[str]
    receiptHash: Optional[str]
    reason: str
    message: str

# The chain re-read from storage and checked receipt by receipt. `break` is the first break (None when the chain
# holds); it is a Python keyword, so this TypedDict is written in its functional form.
ReceiptVerification = TypedDict("ReceiptVerification", {
    "ok": bool, "length": int, "checkedAt": str, "break": Optional[ReceiptBreak], "breaks": List[ReceiptBreak], "segments": int})

class InterruptList(TypedDict):
    """Matching interrupts, with the server-wide pending count and the last event id."""
    interrupts: List[Interrupt]
    pending: int
    lastEventId: Optional[str]

class InterruptResolved(TypedDict):
    """The interrupt as decided, its audit receipt, and the run."""
    interrupt: Interrupt
    receipt: JsonObject
    run: Run

class _InterruptResolution(TypedDict):
    interruptId: str
    decision: InterruptDecision

class InterruptResolution(_InterruptResolution, total=False):
    """One batch decision; wire keys retain the server's camelCase spelling."""
    reason: str
    answer: Any
    edits: JsonObject

class InterruptsResolveRequest(TypedDict):
    """The batch route's wire body; resolve_many wraps its items in resolutions."""
    resolutions: List[InterruptResolution]

class InterruptsResolved(TypedDict):
    """One receipt per requested interrupt, in request order."""
    receipts: List[JsonObject]

# ── Crons ────────────────────────────────────────────────────────────────────────────────────────────

class _CronCreate(TypedDict):
    schedule: str
    input: Any

class CronCreate(_CronCreate, total=False):
    """A cron: a schedule, and the run each firing starts."""
    timezone: str
    newThread: bool
    onRunCompleted: Literal["keep", "delete"]
    entry: str
    metadata: JsonObject
    preset: Optional[AssistantRef]
    multitaskStrategy: MultitaskStrategy
    durability: Literal["sync", "exit"]
    webhook: Optional[str]
    webhookContext: Optional[Dict[str, Union[str, int, float, bool, None]]]

class _Cron(TypedDict):
    id: str
    schedule: str
    timezone: str
    entry: str
    threadId: Optional[str]
    paused: bool
    nextRunAt: Optional[str]
    lastRunAt: Optional[str]
    lastRunId: Optional[str]
    lastSkippedAt: Optional[str]
    createdAt: str
    createdBy: str

class Cron(_Cron, total=False):
    """A cron as the server shows it: never its input, and never a token."""
    newThread: Literal[True]
    onRunCompleted: Literal["keep", "delete"]
    webhook: Literal[True]
    endTime: str

class CronList(TypedDict):
    """The deployment's crons and the most it takes."""
    crons: List[Cron]
    limit: int

class CronDeleted(TypedDict):
    """Confirmation that the cron with this id was deleted."""
    id: str
    deleted: Literal[True]

# ── Store ────────────────────────────────────────────────────────────────────────────────────────────

class StoreItem(TypedDict):
    """An item in the deployment's keyed store: a JSON object under a namespace and a key."""
    namespace: List[str]
    key: str
    value: JsonObject
    expiresAt: Optional[int]
    created_at: Optional[str]
    updated_at: Optional[str]

class StoreSearchItem(StoreItem):
    """A search match: the item and its score (None when the search had no query)."""
    score: Optional[float]

class StoreSearchResult(TypedDict):
    """The items a search found, best first, and how it matched them."""
    mode: Literal["list", "lexical", "semantic"]
    items: List[StoreSearchItem]

class StoreDeleted(TypedDict):
    """Confirmation that the item was deleted."""
    deleted: Literal[True]

Namespaces = List[List[str]]

# ── Streams ──────────────────────────────────────────────────────────────────────────────────────────

class StreamPart(TypedDict):
    """One server-sent frame: its event name, its id (None when it has none) and its data, parsed when it is JSON."""
    event: str
    id: Optional[str]
    data: Any

class ModeFrame(TypedDict):
    """The data of a stream-mode frame. `ns` names the nested graph that produced it (`[]` for the run's own graph)."""
    mode: StreamMode
    runId: str
    seq: int
    ns: Optional[List[str]]
    data: Any

# ── Forks and replays ────────────────────────────────────────────────────────────────────────────────

class ForkDecision(TypedDict):
    """A decision a fork keeps or asks again."""
    nodeId: Optional[str]
    bag: Literal["workflowApprovals", "workflowResumes"]
    key: str

class ForkReroute(TypedDict):
    removedEdgeIds: List[str]
    addedEdgeIds: List[str]

class ForkDrift(TypedDict):
    """The entry's code compared with what the run executed: `warn` needs `acknowledgeDrift`."""
    status: Literal["ok", "warn"]
    reason: Optional[str]
    nodeIds: List[str]
    acknowledged: bool

class _ForkPlan(TypedDict):
    kind: Literal["fork", "replay"]
    runId: str
    checkpointId: str
    step: int
    editedNodeIds: List[str]
    inheritedNodeIds: List[str]
    reroute: ForkReroute
    frontier: List[str]
    wasFrontier: List[str]
    willRun: List[str]
    nowUnreachable: List[str]
    inheritedDecisions: List[ForkDecision]
    droppedDecisions: List[ForkDecision]
    drift: ForkDrift
    notRewound: List[str]

class ForkPlan(_ForkPlan, total=False):
    """What a fork or replay will do, from the server's dry run."""
    settings: JsonObject
    loops: List[JsonObject]

class ForkPreview(TypedDict):
    """The plan of a fork or replay; nothing is created."""
    plan: ForkPlan

class ForkResult(TypedDict):
    """A started fork or replay: the new run (on the parent's thread) and the plan it ran."""
    run: Run
    plan: ForkPlan


class ThreadChatChoice(TypedDict):
    """Another branch or attempt to switch to: its turn or run id, and the newest reply under it (pass as `leaf`)."""
    id: str
    leaf: str


class ThreadChatNavigation(TypedDict):
    """The siblings or attempts around one transcript message, in order, and this message's place among them."""
    choices: List[ThreadChatChoice]
    index: int


class ThreadChatToolCall(TypedDict):
    """A tool call in a reply; `ok` and `result` are null when the call has no result."""
    id: str
    name: str
    arguments: Optional[JsonObject]
    ok: Optional[bool]
    result: Any
    error: Optional[str]


class _ThreadChatMessage(TypedDict):
    role: Literal["user", "agent"]
    turn: str
    text: str


class ThreadChatMessage(_ThreadChatMessage, total=False):
    """A user message, or an agent reply. Reply fields (`runId`, `status`, `error`, `toolCalls`, and
    `preset` or `outputTruncation` when present) are absent on user messages."""
    runId: str
    status: str
    error: Optional[str]
    toolCalls: List[ThreadChatToolCall]
    preset: JsonObject
    outputTruncation: JsonObject


class ThreadChatView(TypedDict):
    """The transcript of one branch of a thread, with `navigation` entries in the transcript's order."""
    protocol: Literal["studio-chat/1"]
    threadId: str
    entryId: Optional[str]
    leaf: Optional[str]
    transcript: List[ThreadChatMessage]
    transcriptHash: str
    navigation: List[ThreadChatNavigation]
    activeRunId: Optional[str]


TracedKind = Literal["chain", "tool", "llm", "retriever", "custom"]
"""The kind a traced span is shown as (`omega.span.kind`)."""


class _TraceSpanData(TypedDict):
    name: str
    spanId: str
    startTime: str
    endTime: str
    durationMs: float
    status: Literal["OK", "ERROR"]
    attributes: JsonObject


class TraceSpanData(_TraceSpanData, total=False):
    """The `data` of a span event. `parentSpanId` is absent on a span that no other traced call encloses."""
    parentSpanId: str


class TraceEvent(TypedDict):
    """One trace event as the Omega trace files hold it. A traced call writes `span.custom` events."""
    id: str
    traceId: str
    runId: str
    kind: str
    timestamp: str
    data: TraceSpanData


class TraceSink(Protocol):
    """Anything with a `record(event)` method: `FileTraceSink`, `InMemoryTraceSink` or your own."""

    def record(self, event: TraceEvent) -> Any: ...


class DreamMetrics(TypedDict, total=False):
    beforeRecordCount: int
    afterRecordCount: int
    beforeTokenEstimate: int
    afterTokenEstimate: int
    episodesMerged: int
    abstractionsCreated: int
    conflictsDetected: int
    conflictsResolved: int
    conflictsFlagged: int
    echoesDemoted: int
    reweightedRecords: int
    lessonsSynthesized: int
    recordsPruned: int
    decayedEvicted: int
    expiredPurged: int
    eventLogCompacted: int
    tokensReclaimed: int
    tokensUsed: int
    costUsd: float


class DreamPhaseSummary(TypedDict):
    phase: int
    name: str
    status: Literal["completed", "budget_capped", "skipped"]
    durationMs: float
    tokensUsed: int
    costUsd: float
    detail: str


class DreamDiffEntry(TypedDict, total=False):
    action: Literal["added", "superseded", "demoted", "reweighted", "pruned", "flagged"]
    phase: int
    recordId: str
    kind: str
    scope: str
    summary: str
    beforeImportance: float
    afterImportance: float
    consolidatedFrom: List[str]
    supersededBy: str


class DreamReceipt(TypedDict, total=False):
    protocol: str
    dreamId: str
    status: Literal["applied", "dry_run", "rolled_back"]
    dryRun: bool
    applied: bool
    reversible: bool
    trigger: str
    startedAt: str
    finishedAt: str
    durationMs: float
    budget: JsonObject
    metrics: DreamMetrics
    phases: List[DreamPhaseSummary]
    diff: List[DreamDiffEntry]
    rolledBackAt: str


class DreamScheduleConfig(TypedDict, total=False):
    protocol: str
    enabled: bool
    cron: str
    idleAfterMs: int
    maxCostUsd: float
    maxTokens: int
    dryRun: bool
    updatedAt: str


class DreamScheduleState(TypedDict, total=False):
    schedule: DreamScheduleConfig
    running: bool
    activeDreamId: str
    nextCronRunAt: str
    lastActivityAt: str
    idleForMs: int
    idleDue: bool
    totalDreams: int


class DreamHistory(TypedDict, total=False):
    items: List[DreamReceipt]
    total: int
    latestReceipt: DreamReceipt


class DreamRollbackResult(TypedDict, total=False):
    protocol: str
    dreamId: str
    restored: bool
    byteExact: bool
    restoredAt: str
    restoredRecordCount: int
    expectedStateSha256: str
    actualStateSha256: str

