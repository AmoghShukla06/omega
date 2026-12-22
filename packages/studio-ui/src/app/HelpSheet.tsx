// In-product Help, quickstart orientation, glossary and keyboard shortcuts sheet.
// Opened from the persistent Header Help button or by pressing `?` anywhere in Studio.

import { useRef, type ReactElement } from "react";
import { SheetClose } from "./chunk-frame.js";
import { HOME_SHORTCUTS, STUDIO_GLOSSARY, STUDIO_GUIDE_URL } from "./help-content.js";
import { ENTRY_SHORTCUTS } from "./useEntryKeys.js";
import { useModalFocus } from "./useModalFocus.js";
import { TelemetryToggle } from "../telemetry/TelemetryToggle.js";

export function HelpSheet({ close }: { readonly close: () => void }): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  return (
    <div className="sheet-backdrop" onClick={close} data-testid="help-sheet-backdrop">
      <div
        ref={root}
        className="sheet help-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-sheet-title"
        data-testid="help-sheet"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="sheet-head">
          <h2 id="help-sheet-title" className="panel-title">Omega Studio help</h2>
          <SheetClose label="Close" testId="help-sheet-close" close={close} />
        </header>
        <div className="help-sheet-body">
          <p className="muted">
            Run, inspect and debug local agents step by step. Ask any agent from Home to start a chat, switch to Graph to
            set pause points (⏸) or edit step outputs, and fork from any checkpoint.
          </p>
          <p className="help-sheet-guide">
            <a
              href={STUDIO_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="button"
              data-variant="secondary"
              data-testid="help-guide-link"
            >
              Read the Studio guide
            </a>
          </p>
          <h3 className="help-section-title">Key concepts</h3>
          <dl className="shortcuts help-glossary" data-testid="help-glossary">
            {STUDIO_GLOSSARY.map(([term, detail]) => (
              <div key={term} className="shortcut"><dt>{term}</dt><dd>{detail}</dd></div>
            ))}
          </dl>
          <h3 className="help-section-title">Home shortcuts</h3>
          <dl className="shortcuts" data-testid="help-home-shortcuts">
            {HOME_SHORTCUTS.map(([keys, action]) => (
              <div key={keys} className="shortcut"><dt><kbd>{keys}</kbd></dt><dd>{action}</dd></div>
            ))}
          </dl>
          <h3 className="help-section-title">Workspace shortcuts</h3>
          <dl className="shortcuts" data-testid="help-entry-shortcuts">
            {ENTRY_SHORTCUTS.map(([keys, action]) => (
              <div key={keys} className="shortcut"><dt><kbd>{keys}</kbd></dt><dd>{action}</dd></div>
            ))}
          </dl>
          <TelemetryToggle />
        </div>
      </div>
    </div>
  );
}
