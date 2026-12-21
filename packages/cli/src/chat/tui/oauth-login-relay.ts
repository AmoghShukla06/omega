/**
 * The TUI side of a browser OAuth login (`/login` → "Log in with ChatGPT (Codex)").
 *
 * The flow prints its own guidance — most importantly "If it doesn't open, paste this URL: …" — and
 * then waits up to five minutes for the browser callback. The TUI used to hand it an io whose `write`
 * dropped everything, so over SSH, in a container or on any headless box (no browser can open) the
 * user never saw the URL and the login sat waiting for a callback that could not come. Choosing the
 * login again meanwhile started a SECOND flow, which for ChatGPT competes for the one pinned
 * callback port.
 *
 * {@link createOAuthLoginRelay} forwards each line the flow writes to the transcript;
 * {@link createOAuthLoginGate} admits one browser login at a time and says why it refuses another.
 *
 * The subscription terms (X03). The login is gated on an acknowledgment of the subscription terms. The
 * TUI used to hand the flow an io with no prompt and no terminal, so the gate refused with "Re-run
 * interactively" inside the interactive TUI, after the TUI had already said it was opening the browser.
 * {@link createTuiOAuthLoginIo} gives the flow a prompt backed by the TUI's terms card and `isTty: true`:
 * the user is asked on screen, and "opening your browser" is said only once the terms are acknowledged.
 */

/** What the terms card shows. */
export interface SubscriptionTermsRequest {
  /** The vendor whose subscription login is gated (`openai` for the ChatGPT login). */
  readonly vendor: string;
  /** The terms notice, one unwrapped paragraph; the card wraps it to the terminal. */
  readonly notice: string;
}

/** What the TUI hands the controller's `loginOAuth`, so the terms are asked on screen. */
export interface TuiOAuthLoginHooks {
  /** Show the terms card; resolves `true` when the user acknowledges, `false` when they go back. */
  readonly confirmTerms?: (request: SubscriptionTermsRequest) => Promise<boolean>;
  /**
   * Called once, when the terms are acknowledged (now on the card, or stored earlier) and the browser
   * step is about to start. The TUI says "opening your browser" here, never before.
   */
  readonly onProceed?: () => void;
}

/** The one line the TUI shows when the terms card is declined (it then reopens the login menu). */
export const TERMS_DECLINED_LINE = "Subscription terms not acknowledged; nothing changed.";

/** The io {@link createTuiOAuthLoginIo} builds: the relay, a terms-card prompt, and `isTty: true`. */
export interface TuiOAuthLoginIo extends OAuthLoginRelayIo {
  readonly isTty: true;
  readonly supportsCodePastePrompt: false;
  readonly prompt: (question: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>;
}

/** What {@link createTuiOAuthLoginIo} returns: the io for `loginViaOAuth`, and what became of the terms. */
export interface TuiOAuthLogin {
  readonly io: TuiOAuthLoginIo;
  /** Start the browser step for terms acknowledged earlier (no question will be asked). */
  proceed(): void;
  /** Did the user go back from the terms card? */
  declined(): boolean;
}

/**
 * The io the TUI hands `loginViaOAuth`. Its prompt answers only the terms question (the one that carries
 * `opts.notice`): it shows the card and answers `yes` or `no`. Any other question gets an empty answer.
 * Without a `confirmTerms` hook nothing can be asked, so the terms are declined (fail-closed). After a
 * decline the flow's own lines are not relayed: the TUI shows {@link TERMS_DECLINED_LINE} instead.
 */
export function createTuiOAuthLoginIo(options: {
  readonly vendor: string;
  readonly emit: (line: string) => void;
  readonly hooks?: TuiOAuthLoginHooks;
}): TuiOAuthLogin {
  let declined = false;
  let proceeded = false;
  const proceed = (): void => {
    if (proceeded) { return; }
    proceeded = true;
    try {
      options.hooks?.onProceed?.();
    } catch {
      // Saying "opening your browser" must never fail the login itself.
    }
  };
  const relay = createOAuthLoginRelay((line) => {
    if (!declined) { options.emit(line); }
  });
  return {
    io: {
      ...relay,
      isTty: true,
      supportsCodePastePrompt: false,
      async prompt(_question, opts) {
        if (opts?.notice === undefined) { return ""; }
        const confirm = options.hooks?.confirmTerms;
        let acknowledged = false;
        if (confirm !== undefined) {
          try {
            acknowledged = await confirm({ vendor: options.vendor, notice: opts.notice });
          } catch {
            acknowledged = false;
          }
        }
        if (!acknowledged) {
          declined = true;
          return "no";
        }
        proceed();
        return "yes";
      },
    },
    proceed,
    declined: () => declined,
  };
}

/** The minimal writable io the auth command writes to. */
export interface OAuthLoginRelayIo {
  readonly stdout: { write(chunk: string): boolean };
}

/** Forward every non-empty chunk the OAuth flow writes, trailing whitespace trimmed. */
export function createOAuthLoginRelay(emit: (line: string) => void): OAuthLoginRelayIo {
  return {
    stdout: {
      write(chunk: string): boolean {
        const text = String(chunk).trimEnd();
        if (text.trim().length > 0) {
          try {
            emit(text);
          } catch {
            // Relaying guidance must never fail the login itself.
          }
        }
        return true;
      },
    },
  };
}

export interface OAuthLoginGate {
  /** Claim the slot; returns a refusal sentence when a login is already waiting. */
  begin(vendor: string): string | undefined;
  /** Release the slot (call in `finally`). */
  end(): void;
  /** The vendor whose login holds the slot now, if any. */
  waiting(): string | undefined;
  /** The waiting login's abort signal: hand it to the flow so a cancel closes its callback listener. */
  signal(): AbortSignal | undefined;
  /**
   * Abort the waiting login (Esc or `/login cancel`): the flow stops waiting, closes its listener and stores
   * nothing. Returns the vendor that was waiting, or undefined when none was (or it is already stopping).
   * The slot itself is freed by the flow's own `end()`.
   */
  cancel(): string | undefined;
}

export function createOAuthLoginGate(): OAuthLoginGate {
  let waiting: string | undefined;
  let controller: AbortController | undefined;
  return {
    begin(vendor) {
      if (waiting !== undefined) {
        return `a ${waiting} browser login is already waiting — finish it in the browser, or stop it with Esc or /login cancel, then try again.`;
      }
      waiting = vendor;
      controller = new AbortController();
      return undefined;
    },
    end() {
      waiting = undefined;
      controller = undefined;
    },
    waiting() {
      return waiting;
    },
    signal() {
      return controller?.signal;
    },
    cancel() {
      if (waiting === undefined || controller === undefined || controller.signal.aborted) {
        return undefined;
      }
      controller.abort();
      return waiting;
    },
  };
}
