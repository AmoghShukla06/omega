// Edit a node's code (beyond LangGraph Studio, which edits prompts but never code): one concern. "Edit code" on a step
// opens the node's own code, read from the project's file on this machine through omega dev (a tool step's tool, an
// agent step's agent), in the left column; the map stays full on the right. Review the change shows the diff of the
// file, Save writes it (only if the file is still what was read), omega dev reloads its worker as for any save, and once
// the new code has loaded, Rerun from this step shows the server's dry run and starts a version of the turn on the new
// code. A save whose code does not load (the entry stops loading: omega dev's reload says so per entry) is said as it
// is, with the error, never as loaded, and offers no rerun; the editor keeps showing that code, to fix it here or undo.
// Undo puts back what Studio's save replaced, while the file is still that save, whether or not the code loads. Nothing
// here runs code: the browser sends text, and only omega dev's worker ever runs the project.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  diffStudioSourceLines, StudioClientError, type StudioGraphDocument, type StudioNodeSource, type StudioSourceSaved
} from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { useDevState } from "../drift/DevEvents.js";
import { reloadOffNote } from "./reload-off-note.js";
import { loadProblemWords, type EntryLoadError } from "../failure/load-problem.js";
import { pageNonce } from "../fork/JsonEditor.js";
import { RerunFromStep } from "../fork/RerunFromStep.js";
import { nodeName } from "../graph/node-words.js";
import { stepCheckpoints, type RunModel } from "../run/run-model.js";
import { changeWords, codeRegion, fileWithCode, rerunIndexOf, whereWords } from "./code-edit.js";
import { sharedSourceRead } from "./shared-edit.js";
import type { MountedCodeEditor } from "./code-view.js";
import { DiffView } from "./DiffView.js";
import "./editor.css";

export interface CodeEditorProps {
  readonly entryId: string;
  readonly nodeId: string;
  readonly graph: StudioGraphDocument | undefined;
  readonly run: RunModel | undefined;
  readonly where: string | undefined;
  /** The entry's load error and module, while omega dev lists its code as not loading (read again at every reload). */
  readonly load: { readonly error: EntryLoadError; readonly module: string } | undefined;
  readonly close: () => void;
  readonly openRun: (runId: string, threadId: string | null) => void;
}

/**
 * Unsaved edits per node, for this page's life: a window made narrow (where the editor is absent) and wide again, or a
 * step view opened in between, gives the edit back, never loses it, while the file still has the hash it was edited from.
 */
const drafts = new Map<string, { readonly hash: string; readonly text: string; readonly reviewing: boolean }>();
/** The last write per node, for this page's life: a remounted editor still knows its save and waits for the reload. */
const writes = new Map<string, Written>();
/** Each node's name from the last graph that had it: an entry whose code stopped loading has no graph to name it by. */
const names = new Map<string, string>();

type Loaded = { readonly state: "loading" } | { readonly state: "refused"; readonly text: string } | { readonly state: "ready"; readonly source: StudioNodeSource };
/**
 * What the last write was, the worker generation it was made under (the new code has loaded once it moves past it and
 * the entry loaded with it), and why no worker ran then, if none did.
 */
interface Written { readonly saved: StudioSourceSaved; readonly generation: number; readonly undone: boolean; readonly problem: string | undefined }

export function CodeEditor({ entryId, nodeId, graph, run, where, load, close, openRun }: CodeEditorProps): ReactElement {
  const { connection } = useConnection();
  const dev = useDevState();
  const draftKey = `${entryId}\u0000${nodeId}`;
  const node = graph?.nodes.find((item) => item.id === nodeId);
  if (node !== undefined) names.set(draftKey, nodeName(node));
  const name = names.get(draftKey) ?? nodeId;
  const nameOf = (id: string) => { const found = graph?.nodes.find((item) => item.id === id); return found === undefined ? id : nodeName(found); };
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [reads, setReads] = useState(0);
  const [text, setText] = useState<string | undefined>();
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [remoteConflict, setRemoteConflict] = useState(false);
  const [written, setWrittenState] = useState<Written | undefined>(() => writes.get(`${entryId}\u0000${nodeId}`));
  const setWritten = (next: Written | undefined) => {
    if (next === undefined) writes.delete(draftKey); else writes.set(draftKey, next);
    setWrittenState(next);
  };
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus({ preventScroll: true }); }, [nodeId]);
  useEffect(() => {
    let live = true;
    setLoaded({ state: "loading" });
    setRemoteConflict(false);
    connection.call((api) => api.nodeSource(entryId, nodeId)).then(
      (source) => {
        if (!live) return;
        const kept = drafts.get(draftKey);
        setLoaded({ state: "ready", source });
        setText(kept?.hash === source.hash ? kept.text : codeRegion(source).text);
        setReviewing(kept?.hash === source.hash ? kept.reviewing : false);
      },
      // A caller refused the code (operator-only on omega serve) is told so in the one reason (caller-may.ts).
      (error: unknown) => { if (live) setLoaded({ state: "refused", text: refusedOnAttempt(error, "source:read", connection.info) ?? (error instanceof Error ? error.message : String(error)) }); }
    );
    return () => { live = false; };
  }, [connection, entryId, nodeId, reads]); // eslint-disable-line react-hooks/exhaustive-deps
  const source = loaded.state === "ready" ? loaded.source : undefined;
  // A second Studio window can save while this editor is open. Poll the source endpoint so a clean editor follows that
  // save immediately, while a dirty editor keeps its draft and makes the conflict explicit instead of silently losing it.
  useEffect(() => {
    if (source === undefined) return;
    let live = true;
    let inFlight = false;
    const check = () => {
      if (inFlight) return;
      inFlight = true;
      void connection.api.nodeSource(entryId, nodeId).then((remote) => {
        if (!live) return;
        const draftHash = drafts.get(draftKey)?.hash;
        const state = sharedSourceRead(source.hash, remote.hash, draftHash);
        if (state === "advanced-with-draft") {
          // Move the base to the other editor's version but keep this editor's text. The next save then splices only
          // this node into the current file, preserving unrelated work made by the other editor.
          setLoaded({ state: "ready", source: remote });
          setText((current) => current ?? codeRegion(remote).text);
          setReviewing(true);
          setRemoteConflict(true);
        } else if (state === "advanced") {
          setLoaded({ state: "ready", source: remote });
          setText(codeRegion(remote).text);
          setReviewing(false);
          setRemoteConflict(false);
        }
      }).catch(() => undefined).finally(() => { inFlight = false; });
    };
    const timer = setInterval(check, 2_000);
    return () => { live = false; clearInterval(timer); };
  }, [connection, draftKey, entryId, nodeId, source]);
  const region = source === undefined ? undefined : codeRegion(source);
  const after = source === undefined || text === undefined ? undefined : fileWithCode(source, text);
  const diff = useMemo(() => (source === undefined || after === undefined ? undefined : diffStudioSourceLines(source.content, after)), [source, after]);
  const changed = diff !== undefined && diff.added + diff.removed > 0;
  // An unsaved edit is kept for this page's life until it is saved or discarded (calm rule 11).
  useEffect(() => {
    if (source === undefined || text === undefined) return;
    if (changed) drafts.set(draftKey, { hash: source.hash, text, reviewing }); else drafts.delete(draftKey);
  }, [draftKey, source, text, reviewing, changed]);
  // The new code has loaded once omega dev's worker moved past the generation the write was made under and loaded this
  // entry with it. A worker that moved on without this entry (its code does not load), or none at all, is said as it is.
  const moved = written !== undefined && dev.generation > written.generation && !dev.reloading;
  const loadProblem = written === undefined || dev.reloading ? undefined
    : dev.problem !== undefined && (moved || dev.problem !== written.problem) ? dev.problem
    : moved && dev.unloaded.includes(entryId) ? notLoading(load) : undefined;
  const reloaded = moved && loadProblem === undefined;
  const steps = run === undefined ? [] : stepCheckpoints(run);
  const index = rerunIndexOf(steps, nodeId);

  const failed = (error: unknown) => {
    setBusy(false);
    if (error instanceof StudioClientError && error.code === "source_changed") setProblem(`${error.message}`);
    else setProblem(error instanceof Error ? error.message : String(error));
  };
  const save = useCallback(() => {
    if (source === undefined || after === undefined || busy || !changed) return;
    setBusy(true);
    setProblem(undefined);
    const { generation, problem: workerProblem } = dev;
    connection.call((api) => api.saveNodeSource(entryId, nodeId, { baseHash: source.hash, content: after })).then((saved) => {
      setBusy(false);
      drafts.delete(draftKey);
      setWritten({ saved, generation, undone: false, problem: workerProblem });
      // Read again: the server finds the node's code in the file as it is now (its lines may have moved).
      setReads((count) => count + 1);
    }, failed);
  }, [source, after, busy, changed, remoteConflict, dev, connection, entryId, nodeId, draftKey]);
  const undo = () => {
    const hash = written?.saved.undo?.hash ?? source?.undo?.hash;
    if (hash === undefined || busy) return;
    setBusy(true);
    setProblem(undefined);
    const { generation, problem: workerProblem } = dev;
    connection.call((api) => api.undoNodeSource(entryId, nodeId, { hash })).then((saved) => {
      setBusy(false);
      setWritten({ saved, generation, undone: true, problem: workerProblem });
      setReads((count) => count + 1);
    }, failed);
  };
  const editorKey = `${source?.hash ?? ""}:${reads}`;
  const canUndo = (written?.saved.undo ?? source?.undo ?? null) !== null;
  return (
    <section className="step-view code-editor" data-testid="code-editor" data-node-id={nodeId} data-state={loaded.state} aria-label={`Code of ${name}`}>
      <header className="step-view-head">
        <button type="button" className="text-button" onClick={close} data-testid="code-editor-back">← Chat</button>
        {where !== undefined && <span className="step-view-where quiet">{where}</span>}
      </header>
      <h2 className="step-view-title" tabIndex={-1} ref={title} data-testid="code-editor-title">Code of {name}</h2>
      {loaded.state === "loading" && <p className="quiet" aria-busy="true">Reading the code from this machine…</p>}
      {loaded.state === "refused" && <p className="problem" role="alert" data-testid="code-editor-refused">{loaded.text}</p>}
      {source !== undefined && region !== undefined && (
        <>
          <p className="step-view-meta quiet" data-testid="code-editor-where">{whereWords(source)}</p>
          {remoteConflict && (
            <p className="problem" role="alert" data-testid="code-editor-remote-conflict">
              Another editor saved this step while you were working. Your draft is kept; review it against the newer file before saving.
              <button type="button" className="link-button" onClick={() => { drafts.delete(draftKey); setRemoteConflict(false); setReads((count) => count + 1); }}
                data-testid="code-editor-remote-reread">Discard this draft and read the newer file</button>
            </p>
          )}
          {!reviewing && (
            <CodeBox key={editorKey} initial={text ?? region.text} firstLine={region.firstLine} label={`Code of ${name}`} onChange={setText}
              onSubmit={() => { if (changed) setReviewing(true); }} />
          )}
          {reviewing && diff !== undefined && <DiffView diff={diff} file={source.file} />}
          {problem !== undefined && (
            <p className="problem" role="alert" data-testid="code-editor-problem">
              {problem}{" "}
              <button type="button" className="link-button" onClick={() => { setProblem(undefined); setWritten(undefined); setReads((count) => count + 1); }}
                data-testid="code-editor-reread">Read it again</button>
            </p>
          )}
          <div className="sheet-actions">
            {changed && !reviewing && (
              <button type="button" className="button" data-variant="primary" onClick={() => setReviewing(true)} data-testid="code-review">
                Review the change ({changeWords(diff!)})
              </button>
            )}
            {changed && reviewing && (
              <>
                <button type="button" className="button" data-variant="primary" aria-busy={busy} onClick={save} data-testid="code-save">Save to {source.file}</button>
                <button type="button" className="text-button" onClick={() => setReviewing(false)} data-testid="code-back-to-edit">Back to editing</button>
              </>
            )}
            {changed && <button type="button" className="text-button" onClick={() => { drafts.delete(draftKey); setText(region.text); setReviewing(false); setReads((count) => count + 1); }}
              data-testid="code-discard">Discard changes</button>}
            {!changed && canUndo && (
              <button type="button" className="text-button" aria-busy={busy} onClick={undo} data-testid="code-undo">Undo Studio's last save</button>
            )}
          </div>
          {written !== undefined && (
            <p className={loadProblem === undefined ? "quiet" : "problem"} role="status" data-testid="code-saved" data-reloaded={reloaded}
              data-state={dev.reload === "off" ? "off" : loadProblem !== undefined ? "not-loaded" : reloaded ? "loaded" : "loading"}>
              {written.undone ? "Put back" : "Saved"} {written.saved.file} ({changeWords(written.saved.changes)}).{" "}
              {dev.reload === "off" ? reloadOffNote(connection.info?.server.name)
                : loadProblem !== undefined ? `The new code did not load: ${sentence(loadProblem)} Fix it here and save again, or undo the save.`
                : reloaded ? "omega dev loaded the new code." : "omega dev is loading the new code…"}
            </p>
          )}
          {!changed && index >= 0 && loadProblem === undefined && (
            <RerunFromStep run={run} nodeId={nodeId} index={index} extra={{ reason: `code of ${name} changed` }} ready={reloaded && loadProblem === undefined}
              version={`${written?.saved.hash ?? ""}:${dev.generation}`} nameOf={nameOf} openRun={openRun} primary />
          )}
        </>
      )}
    </section>
  );
}

/** Why the entry's code does not load, in the words its card in the composer's place uses (failure/load-problem.ts). */
function notLoading(load: CodeEditorProps["load"]): string {
  return load === undefined ? "omega dev could not load it." : loadProblemWords(load.error, load.module, { hadTurns: true }).detail;
}

/** The text as a sentence: ended with a full stop unless it ends with one already. */
function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The CodeMirror box (its own chunk, loaded on first use); a plain text area when it cannot load, so no edit is lost. */
function CodeBox({ initial, firstLine, label, onChange, onSubmit }: {
  readonly initial: string; readonly firstLine: number; readonly label: string; readonly onChange: (text: string) => void; readonly onSubmit: () => void;
}): ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const handlers = useRef({ onChange, onSubmit });
  handlers.current = { onChange, onSubmit };
  const [state, setState] = useState<"loading" | "ready" | "fallback">("loading");
  useEffect(() => {
    let editor: MountedCodeEditor | undefined;
    let live = true;
    import("./code-view.js").then(({ mountCodeEditor }) => {
      if (!live || host.current === null) return;
      editor = mountCodeEditor(host.current, initial, {
        nonce: pageNonce(), label, firstLine, onChange: (text) => handlers.current.onChange(text), onSubmit: () => handlers.current.onSubmit()
      });
      setState("ready");
      editor.focus();
    }, () => { if (live) setState("fallback"); });
    return () => { live = false; editor?.destroy(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="code-box" data-testid="code-box" data-state={state}>
      {state === "loading" && <p className="quiet" aria-busy="true">Loading the editor…</p>}
      <div ref={host} hidden={state !== "ready"} />
      {state === "fallback" && (
        <textarea className="fork-textarea" defaultValue={initial} aria-label={label} spellCheck={false} rows={16} data-testid="code-editor-input"
          onChange={(event) => handlers.current.onChange(event.target.value)} />
      )}
    </div>
  );
}
