import { useEffect, useRef, useState, type ReactElement } from "react";
import { parseStudioEvaluatorCreateRequest, type StudioEvaluatorVersion, type StudioExperiment } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { useLoad, type Loaded } from "../app/hooks.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { useDevState } from "../drift/DevEvents.js";
import { entryLoadProblem } from "../failure/load-problem.js";
import { JsonEditor } from "../fork/JsonEditor.js";
import { SafeText } from "../render/SafeText.js";
import { EVALUATORS_LOADING, EvaluatorsActions, EvaluatorsAnnounce, EvaluatorsFrame, EvaluatorsLine, evaluatorSkeletonRows, evaluatorsLoaded } from "./evaluators-frame.js";
import "../presets/presets.css";
import "../fork/fork.css";
import "./evaluators.css";

type SheetProps = Pick<DrawerProps, "entryId" | "close"> & { readonly readOnly?: boolean };
const DEFAULT_SPEC = { kind: "workflow.status", params: { status: "succeeded" } };
const words = (error: unknown) => error instanceof Error ? error.message : String(error);
export function EvaluatorsSheet(props: SheetProps): ReactElement {
  // useLoad refreshes on connection epochs; refresh data without replacing the draft owner.
  return <EvaluatorRegistry key={props.entryId} {...props} />;
}
function EvaluatorRegistry(props: SheetProps): ReactElement {
  const { entryId, close } = props;
  const readOnly = Object.hasOwn(props, "readOnly") && props.readOnly === true;
  const { connection, gate } = useConnection();
  const { generation } = useDevState();
  const entry = useLoad(`evaluators-entry:${entryId}:${generation}`, (api) => api.entry(entryId));
  const writable = !readOnly && gate.kind === "ready" && entry.state === "ready" && entry.value.runnable && entryLoadProblem(entry.value) === undefined;
  const [revision, refresh] = useState(0), [offset, setOffset] = useState(0);
  const list = useLoad(`evaluators:${offset}:${revision}:${generation}`, (api) => api.evaluators.list({ limit: 100, offset }));
  // The list contains summaries; keep one provenance snapshot per sheet open, not per version or reconnect.
  const experimentRead = useRef<Promise<StudioExperiment[]>>();
  const experiments = useLoad("evaluator-experiments", (api) => experimentRead.current ??= (async () => {
    const summaries = await api.experiments();
    return Promise.all((Object.hasOwn(summaries, "experiments") ? summaries.experiments : [])
      .filter((row) => Object.hasOwn(row, "id")).map((row) => api.experiment(row.id)));
  })());
  const [chosen, choose] = useState<StudioEvaluatorVersion>();
  const [draft, edit] = useState<"new" | StudioEvaluatorVersion>();
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const histories = useRef(new Map<string, { row: StudioEvaluatorVersion; staleRows: readonly StudioEvaluatorVersion[]; revision: number }>());
  const listedRows = list.state === "ready" ? list.value.evaluators : [];
  // Said once, when the first read ends: the region is mounted empty, then given its text.
  const [announced, announce] = useState("");
  useEffect(() => { if (list.state === "ready") announce((said) => said || evaluatorsLoaded(list.value.evaluators.length)); }, [list]);
  // A completed recreation supersedes the retained list until its refresh arrives.
  const rows = listedRows.map((row) => {
    const history = Object.hasOwn(row, "name") ? histories.current.get(row.name) : undefined;
    return history !== undefined && history.staleRows === listedRows ? history.row : row;
  });
  // Names deleted in this sheet: the shown rows can still list them while a list refresh is pending.
  const gone = useRef(new Set<string>());
  const saves = useRef(new Map<string, number>());
  const pick = chosen !== undefined && gone.current.has(chosen.name) ? undefined : chosen;
  const listed = rows.find((row) => row.name === pick?.name);
  const latest = pick === undefined ? rows.find((row) => !gone.current.has(row.name)) : listed !== undefined && listed.version >= pick.version ? listed : pick;
  const saved = (row: StudioEvaluatorVersion, editorActive: boolean) => {
    if (!active.current || !Object.hasOwn(row, "name")) return;
    saves.current.set(row.name, (saves.current.get(row.name) ?? 0) + 1);
    gone.current.delete(row.name);
    if (Object.hasOwn(row, "version") && row.version === 1) {
      histories.current.set(row.name, { row, staleRows: shown.current.listedRows, revision: saves.current.get(row.name)! });
      // Only a restarted history replaces a background selection; advancing versions retain the reader's place.
      if (!editorActive) choose((selected) => selected !== undefined && Object.hasOwn(selected, "name") && selected.name === row.name ? row : selected);
    }
    if (editorActive) { choose(row); edit(undefined); setOffset(0); }
    refresh((value) => value + 1);
  };
  const saveOrder = useRef(new Map<string, { started: number; applied: number }>());
  const beginSave = (name: string) => {
    const order = saveOrder.current.get(name) ?? { started: 0, applied: 0 };
    saveOrder.current.set(name, order);
    const started = ++order.started;
    return (row: StudioEvaluatorVersion, editorActive: boolean) => {
      // A later successful same-name submission owns the history, regardless of response order.
      if (started < order.applied) { if (active.current) refresh((value) => value + 1); return; }
      order.applied = started;
      saved(row, editorActive);
    };
  };
  // A delete can finish after the reader moved on: settle it against the rows and selection shown now, not at its start.
  const shown = useRef({ rows, listedRows, offset }); shown.current = { rows, listedRows, offset };
  const deleted = (name: string) => {
    if (!active.current) return;
    gone.current.add(name);
    const now = shown.current, index = now.rows.findIndex((row) => row.name === name);
    const left = now.rows.filter((row) => !gone.current.has(row.name));
    const position = index < 0 ? -1 : now.rows.slice(0, index).filter((row) => !gone.current.has(row.name)).length;
    choose((selected) => selected === undefined || (selected.name !== name && !gone.current.has(selected.name)) ? selected
      : position < 0 ? undefined : left[position] ?? left[position - 1]);
    if (index >= 0 && left.length === 0 && now.offset > 0) setOffset(Math.max(0, now.offset - 100));
    refresh((value) => value + 1);
  };
  const beginDelete = (name: string) => {
    const savedBefore = saves.current.get(name);
    return () => {
      // A save after this delete started owns the name, even if the delete response arrives last.
      if (saves.current.get(name) === savedBefore) deleted(name);
      else if (active.current) refresh((value) => value + 1);
    };
  };
  const page = (next: number) => { setOffset(next); choose(undefined); edit(undefined); };
  const createRefused = refusedReason(connection.info, "evaluators:create");
  return <EvaluatorsFrame close={close} busy={list.state === "loading"}>
    <EvaluatorsActions browseOnly={!writable && (readOnly || gate.kind !== "ready" || entry.state !== "loading")}>
      {writable && <div className="refused-control"><button type="button" className="link-button" data-testid="evaluator-new" disabled={createRefused !== null}
        data-refused={createRefused === null ? undefined : true} title={createRefused ?? undefined} onClick={() => edit("new")}>New evaluator</button>
        <RefusedNote reason={createRefused} className="refused-line" /></div>}
    </EvaluatorsActions>
    <div className="preset-sheet-body">
      <ul className="preset-list" aria-label="Evaluators">{list.state === "loading" && evaluatorSkeletonRows()}{rows.map((row) => <li key={row.name} className="evaluator-row">
        <button type="button" className="preset-row" aria-pressed={latest?.name === row.name} data-testid="evaluator-choice" onClick={() => { choose(row); edit(undefined); }}>
          <span className="preset-row-name">{row.name}</span><span className="quiet preset-row-detail">Version {row.version} · {row.judge.kind}</span>
          {Object.hasOwn(row, "description") && <span className="quiet preset-row-detail">{row.description}</span>}
          <EvaluatorWhen className="quiet preset-row-detail" iso={row.createdAt} />
        </button></li>)}</ul>
      {/* What the read came to takes the loading line's place, beside the list, so the list keeps its place. */}
      <div className="preset-main">{list.state === "loading" && <EvaluatorsLine text={EVALUATORS_LOADING} />}
        {list.state === "failed" && <p className="form-problem" role="alert">{list.message}</p>}
        {list.state === "ready" && rows.length === 0 && <p className="muted">No evaluators yet.</p>}{draft !== undefined ?
        <EvaluatorDraft key={draft === "new" ? "new" : `${draft.name}:${draft.version}`} name={draft === "new" ? undefined : draft.name} writable={writable} cancel={() => edit(undefined)} beginSave={beginSave} /> :
        latest !== undefined && <EvaluatorDetail key={Object.hasOwn(latest, "name") ? `${latest.name}:${histories.current.get(latest.name)?.revision ?? 0}` : undefined} latest={latest} experiments={experiments} beginDelete={beginDelete} newVersion={writable ? () => edit(latest) : undefined} createRefused={createRefused} />}</div>
    </div>
    <EvaluatorsAnnounce text={announced} />
    {list.state === "ready" && <nav className="sheet-actions" aria-label="Evaluator pages">
      {offset > 0 && <button type="button" className="link-button" onClick={() => page(Math.max(0, offset - 100))}>Previous evaluators</button>}
      {offset + 100 < list.value.total && <button type="button" className="link-button" data-testid="evaluators-more" onClick={() => page(offset + 100)}>More evaluators</button>}
    </nav>}
  </EvaluatorsFrame>;
}
function EvaluatorDetail({ latest, newVersion, experiments, beginDelete, createRefused }: {
  readonly latest: StudioEvaluatorVersion; readonly newVersion: (() => void) | undefined; readonly createRefused: string | null;
  readonly experiments: Loaded<readonly StudioExperiment[]>; readonly beginDelete: (name: string) => () => void;
}): ReactElement {
  const { connection } = useConnection();
  const deleteRefused = refusedReason(connection.info, "evaluators:delete");
  const [version, select] = useState(latest.version);
  const newestVersion = Object.hasOwn(latest, "version") ? latest.version : version;
  // Reusing a deleted name can restart its history; retain only versions that still exist.
  useEffect(() => { select((current) => Math.min(current, newestVersion)); }, [newestVersion]);
  const [confirming, confirm] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string>();
  const pending = useRef(false), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const remove = async () => {
    if (newVersion === undefined || pending.current || !active.current || !Object.hasOwn(latest, "name")) return;
    pending.current = true; setBusy(true); setProblem(undefined);
    const deleted = beginDelete(latest.name);
    try {
      await connection.call((api) => api.evaluators.remove(latest.name));
      deleted();
    } catch (error) { if (active.current) setProblem(refusedOnAttempt(error, "evaluators:delete", connection.info) ?? words(error)); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  };
  const usedBy = experiments.state === "ready" ? experiments.value.filter((experiment) =>
    Object.hasOwn(experiment, "id") && Object.hasOwn(experiment, "name") && Object.hasOwn(experiment, "evaluators") && experiment.evaluators.some((judge) => {
      const source = Object.hasOwn(judge, "source") ? judge.source : undefined;
      return source != null && Object.hasOwn(source, "name") && Object.hasOwn(source, "version") && source.name === latest.name && source.version === version;
    })) : [];
  // A bounded page of versions, not an allocation proportional to the registry's version counter.
  const start = Math.floor((version - 1) / 100) * 100 + 1, end = Math.min(latest.version, start + 99);
  return <section className="preset-detail" aria-label="Evaluator detail"><h3 className="section-title">{latest.name}</h3>
    <label className="preset-field">Version<select className="preset-select" data-testid="evaluator-version" value={version} onChange={(event) => select(Number(event.target.value))}>
      {Array.from({ length: end - start + 1 }, (_, index) => end - index).map((number) => <option key={number} value={number}>Version {number}</option>)}
    </select></label>
    <div className="sheet-actions">{start > 1 && <button type="button" className="link-button" onClick={() => select(start - 1)}>Earlier versions</button>}
      {end < latest.version && <button type="button" className="link-button" onClick={() => select(end + 1)}>Later versions</button>}
      {newVersion !== undefined && <div className="refused-control"><button type="button" className="link-button" data-testid="evaluator-next" disabled={createRefused !== null}
        data-refused={createRefused === null ? undefined : true} title={createRefused ?? undefined} onClick={newVersion}>New version</button>
        <RefusedNote reason={createRefused} className="refused-line" /></div>}</div>
    <VersionSpec key={`${latest.name}:${version}`} name={latest.name} version={version} />
    <section aria-label="Used by experiments" data-testid="evaluator-usage"><h4 className="section-title">Used by experiments</h4>
      {experiments.state === "loading" ? <p className="muted">Loading experiment usage…</p> : experiments.state === "failed" ?
        <p className="form-problem" role="alert">{experiments.message}</p> : usedBy.length === 0 ? <p className="muted">Not used by any experiment</p> :
        <ul>{usedBy.map((experiment) => <li key={experiment.id}>{experiment.name}</li>)}</ul>}</section>
    {newVersion !== undefined && (confirming ? <div><p className="sheet-text">Delete {latest.name} and all its versions?</p>
      <div className="sheet-actions"><button type="button" className="link-button" data-testid="evaluator-delete-confirm" disabled={busy} onClick={() => { void remove(); }}>{busy ? "Deleting…" : "Delete"}</button>
        <button type="button" className="link-button" data-testid="evaluator-delete-cancel" disabled={busy} onClick={() => { confirm(false); setProblem(undefined); }}>Keep evaluator</button></div></div> :
      <div className="refused-control"><button type="button" className="link-button" data-testid="evaluator-delete" disabled={deleteRefused !== null}
        data-refused={deleteRefused === null ? undefined : true} title={deleteRefused ?? undefined} onClick={() => confirm(true)}>Delete evaluator</button>
        <RefusedNote reason={deleteRefused} className="refused-line" /></div>)}
    {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
  </section>;
}
function VersionSpec({ name, version }: { readonly name: string; readonly version: number }): ReactElement {
  const { generation } = useDevState();
  const loaded = useLoad(`evaluator:${name}:${version}:${generation}`, (api) => api.evaluators.getVersion(name, version));
  if (loaded.state === "loading") return <p className="muted">Loading version…</p>;
  if (loaded.state === "failed") return <p className="form-problem" role="alert">{loaded.message}</p>;
  return <><p className="quiet">Created <EvaluatorWhen iso={loaded.value.createdAt} /></p>
    <SafeText value={loaded.value.judge} testId="evaluator-spec" /></>;
}
function EvaluatorWhen({ iso, className }: { readonly iso: string; readonly className?: string }): ReactElement {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return <time className={className} dateTime={iso} title={iso}>{date.toLocaleString("en-US", {
    hour: "2-digit", minute: "2-digit", hour12: true,
    ...(today ? {} : { month: "short", day: "numeric" })
  })}</time>;
}
type EditorActions = { readonly writable: boolean; readonly cancel: () => void; readonly beginSave: (name: string) => (row: StudioEvaluatorVersion, editorActive: boolean) => void };
function EvaluatorDraft({ name, ...actions }: EditorActions & { readonly name: string | undefined }): ReactElement {
  const { generation } = useDevState();
  const latest = useLoad<StudioEvaluatorVersion | undefined>(`evaluator-latest:${name ?? "new"}:${generation}`, (api) => name === undefined ? Promise.resolve(undefined) : api.evaluators.get(name));
  const [seed, setSeed] = useState<StudioEvaluatorVersion>();
  // Once editing starts, even a failed refresh must leave the editor and its initial seed intact.
  useEffect(() => { if (latest.state === "ready") setSeed((current) => current ?? latest.value); }, [latest]);
  if (name !== undefined && seed === undefined) return <div className="preset-detail">
    {latest.state === "failed" ? <p className="form-problem" role="alert">{latest.message}</p> : <p className="muted">Loading latest spec…</p>}
    {actions.writable && <button type="button" className="link-button" data-testid="evaluator-cancel" onClick={actions.cancel}>Cancel</button>}</div>;
  return <EvaluatorEditor seed={seed} {...actions} />;
}
function EvaluatorEditor({ seed, writable, cancel, beginSave }: EditorActions & { readonly seed: StudioEvaluatorVersion | undefined }): ReactElement {
  const { connection } = useConnection();
  const [name, setName] = useState(seed?.name ?? ""), [text, setText] = useState(() => JSON.stringify(seed?.judge ?? DEFAULT_SPEC, null, 2));
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string>();
  const pending = useRef(false), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const save = async () => {
    if (!writable || pending.current || !active.current) return;
    setProblem(undefined);
    try {
      const judge: unknown = JSON.parse(text);
      const request = parseStudioEvaluatorCreateRequest({ name: seed?.name ?? name, judge,
        ...(seed !== undefined && Object.hasOwn(seed, "description") ? { description: seed.description } : {}) });
      if (!Object.hasOwn(request, "name")) return;
      const saved = beginSave(request.name);
      pending.current = true; setBusy(true);
      const row = await connection.call((api) => api.evaluators.create(request));
      saved(row, active.current);
    } catch (error) { if (active.current) setProblem(refusedOnAttempt(error, "evaluators:create", connection.info) ?? words(error)); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  };
  // Keep this state owner mounted through temporary gates; only its editable controls disappear.
  if (!writable) return <section className="preset-detail" aria-label="Evaluator draft">
    <h3 className="section-title">{name || "Evaluator draft"}</h3><pre className="value">{text}</pre>
    {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}</section>;
  return <form className="preset-editor" aria-label={seed === undefined ? "New evaluator" : "New version"} onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <h3 className="section-title">{seed === undefined ? "New evaluator" : `New version of ${seed.name}`}</h3>
    <label className="preset-field">Name<input className="filter" data-testid="evaluator-name" value={name} disabled={busy || seed !== undefined} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
    <p className="quiet">Use 1–40 lowercase letters, digits or hyphens, starting with a letter.</p>
    <fieldset className="evaluator-spec-editor" disabled={busy}><legend>Evaluator spec (JSON)</legend>
      {busy ? <pre className="value" data-testid="evaluator-submitted-spec">{text}</pre> :
        <JsonEditor initial={text} label="Evaluator spec" onChange={setText} />}</fieldset>
    <div className="preset-editor-foot">{problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
      <div className="sheet-actions"><button type="button" className="button" data-testid="evaluator-save" disabled={busy || name.length === 0} onClick={() => { void save(); }}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" className="link-button" data-testid="evaluator-cancel" disabled={busy} onClick={cancel}>Cancel</button></div></div>
  </form>;
}
