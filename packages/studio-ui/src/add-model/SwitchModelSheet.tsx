// Switch an entry off the offline echo stub onto a real model/provider.
// Lets the user switch in one click to any available real model, or paste a provider API key for this session
// (via POST /studio/v1/model-keys) and immediately select that provider's model for subsequent runs.

import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { getModels, type StudioConfiguredModel } from "@omega/studio-protocol/client";
import { SheetClose } from "../app/chunk-frame.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { giveSessionKey, MODEL_KEYS_CAPABILITY, readKeySources, type KeySource } from "./model-access.js";
import { useModelChoice } from "../presets/useModelChoice.js";
import { isEchoModel, REAL_MODEL_OPTIONS } from "../story/echo-model.js";

export interface SwitchModelSheetProps {
  readonly entryId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly close: () => void;
  /** Called with the newly chosen model id once switched. */
  readonly onSwitched?: (modelId: string) => void;
}

export function SwitchModelSheet({ entryId, threadId, close, onSwitched }: SwitchModelSheetProps): ReactElement {
  const { connection } = useConnection();
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  const canKeys = connection.info?.capabilities.includes(MODEL_KEYS_CAPABILITY) === true;
  const choice = useModelChoice(entryId ?? "");
  const [models, setModels] = useState<readonly StudioConfiguredModel[]>([]);
  const [sources, setSources] = useState<readonly KeySource[]>([]);
  const [provider, setProvider] = useState<string>(REAL_MODEL_OPTIONS[0]!.provider);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [status, setStatus] = useState<string | undefined>();

  useEffect(() => {
    let alive = true;
    if (entryId !== undefined && entryId !== "") {
      connection.call((api) => getModels(api, entryId)).then(
        (answer) => {
          if (!alive) return;
          const list = Array.isArray(answer?.models) ? answer.models : [];
          setModels(list.filter((item) => item.available === true && !isEchoModel(item.id)));
        },
        () => undefined
      );
    }
    if (canKeys) {
      connection.call((api) => readKeySources(api)).then(
        (list) => { if (alive) setSources(list); },
        () => undefined
      );
    }
    return () => { alive = false; };
  }, [connection, entryId, canKeys]);

  const applyModel = async (modelId: string) => {
    if (entryId !== undefined && entryId !== "") {
      choice.choose(modelId);
    }
    if (threadId !== undefined) {
      try { await connection.call((api) => api.updateThread(threadId, { model: modelId })); } catch { /* next-run choice still applies */ }
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("omega:thread-model-switched", { detail: { entryId, threadId, model: modelId } }));
    }
    onSwitched?.(modelId);
    close();
  };

  const selectedOption = REAL_MODEL_OPTIONS.find((item) => item.provider === provider) ?? REAL_MODEL_OPTIONS[0]!;
  const readyProviders = new Set(sources.map((source) => source.id));

  // Models that already have credentials (either registered non-echo models whose provider has a key, or any custom registered model).
  const readyOptions = REAL_MODEL_OPTIONS.filter((option) => readyProviders.has(option.provider));
  const extraAvailable = models.filter((item) => !REAL_MODEL_OPTIONS.some((option) => option.model === item.id));

  const submitKey = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !canKeys) return;
    const trimmed = apiKey.trim();
    if (trimmed === "") {
      setProblem(`Paste your ${selectedOption.label} API key (${selectedOption.envVar}).`);
      return;
    }
    setBusy(true);
    setProblem(undefined);
    setStatus(`Checking ${selectedOption.label} key…`);
    try {
      const check = await connection.call((api) => giveSessionKey(api, selectedOption.provider, trimmed));
      if (check === "kept") {
        setApiKey("");
        await applyModel(selectedOption.model);
        return;
      }
      if (check === "refused" || (typeof check !== "string" && check.outcome === "refused")) {
        setApiKey("");
        setProblem(`${selectedOption.label} refused that key. Check the key and try again.`);
      } else if (typeof check !== "string" && check.outcome === "unreachable") {
        setProblem(`${check.message} Your key was kept for this session.`);
      } else {
        setProblem(`Could not verify that ${selectedOption.label} key.`);
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setStatus(undefined);
    }
  };

  return (
    <div className="sheet-backdrop" onClick={close} data-testid="switch-model-backdrop">
      <div
        ref={root}
        className="sheet add-model switch-model-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="switch-model-title"
        data-testid="switch-model-sheet"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="sheet-head">
          <h2 id="switch-model-title" className="panel-title">Switch off offline echo model</h2>
          <SheetClose label="Close" testId="switch-model-close" close={close} />
        </header>
        <div className="help-sheet-body">
          <p className="muted">
            This project is currently using the built-in <code>echo</code> stub, which runs offline and simply repeats your
            message. Switch to a real model below for live answers.
          </p>

          {(readyOptions.length > 0 || extraAvailable.length > 0) && (
            <section className="switch-model-section" data-testid="switch-model-ready">
              <h3 className="help-section-title">Ready now (one click)</h3>
              <div className="switch-model-pills">
                {readyOptions.map((option) => (
                  <button
                    key={option.model}
                    type="button"
                    className="button"
                    data-variant="primary"
                    data-testid={`switch-model-use-${option.provider}`}
                    disabled={busy}
                    onClick={() => void applyModel(option.model)}
                  >
                    Use {option.label} ({option.model})
                  </button>
                ))}
                {extraAvailable.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="button"
                    data-variant="secondary"
                    data-testid="switch-model-use-configured"
                    disabled={busy}
                    onClick={() => void applyModel(item.id)}
                  >
                    Use {item.id}
                  </button>
                ))}
              </div>
            </section>
          )}

          {canKeys && (
            <form className="switch-model-form" onSubmit={(event) => void submitKey(event)} data-testid="switch-model-key-form">
              <h3 className="help-section-title">Connect a provider key for this session</h3>
              <label className="switch-model-field">
                <span className="quiet">Provider</span>
                <select
                  className="preset-select"
                  value={provider}
                  disabled={busy}
                  data-testid="switch-model-provider"
                  onChange={(event) => { setProvider(event.target.value); setProblem(undefined); }}
                >
                  {REAL_MODEL_OPTIONS.map((option) => (
                    <option key={option.provider} value={option.provider}>
                      {option.label} ({option.model})
                    </option>
                  ))}
                </select>
              </label>
              <label className="switch-model-field">
                <span className="quiet">{selectedOption.envVar}</span>
                <input
                  type="password"
                  className="add-model-key"
                  autoComplete="off"
                  spellCheck={false}
                  value={apiKey}
                  disabled={busy}
                  placeholder={`Paste your ${selectedOption.label} API key`}
                  data-testid="switch-model-key-input"
                  onChange={(event) => { setApiKey(event.target.value); setProblem(undefined); }}
                />
              </label>
              <p className="muted">omega dev keeps this key in memory for this session only; it is never saved to disk.</p>
              {status !== undefined && <p className="muted" role="status">{status}</p>}
              {problem !== undefined && <p className="form-problem" role="alert" data-testid="switch-model-problem">{problem}</p>}
              <div className="add-model-actions">
                <button type="button" className="button" data-variant="secondary" onClick={close}>Cancel</button>
                <button type="submit" className="button" data-variant="primary" disabled={busy} data-testid="switch-model-submit">
                  Connect &amp; switch to {selectedOption.label}
                </button>
              </div>
            </form>
          )}

          <p className="quiet" data-testid="switch-model-cli-hint">
            Or configure permanently in your terminal with <code>omega login openai</code> (or <code>anthropic</code>,{" "}
            <code>gemini</code>, <code>openrouter</code>) and set <code>&quot;model&quot;</code> in{" "}
            <code>omega.agent.json</code> / <code>omega.workflow.json</code>.
          </p>
        </div>
      </div>
    </div>
  );
}
