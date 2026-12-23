/**
 * Minimal structural subset of the VS Code Extension Host API used by the Omega extension.
 * Keeps the extension self-contained, strictly typed, and testable without requiring the
 * full Electron extension host during unit tests or esbuild bundling.
 */

export interface VsCodeDisposable {
  dispose(): void;
}

export interface VsCodeUri {
  readonly scheme: string;
  readonly path: string;
  readonly fsPath: string;
  toString(): string;
}

export interface VsCodeEventEmitter<T> {
  readonly event: (listener: (e: T) => void) => VsCodeDisposable;
  fire(data: T): void;
  dispose(): void;
}

export interface VsCodeTextDocument {
  readonly uri: VsCodeUri;
  readonly languageId: string;
  getText(range?: unknown): string;
}

export interface VsCodeTextEditor {
  readonly document: VsCodeTextDocument;
  readonly selection: {
    readonly isEmpty: boolean;
    readonly start?: { readonly line: number; readonly character?: number };
    readonly end?: { readonly line: number; readonly character?: number };
  };
}

export interface VsCodeDiagnostic {
  readonly message: string;
  readonly severity?: number;
  readonly range?: {
    readonly start?: { readonly line?: number };
  };
}

export interface VsCodeWebview {
  options: { enableScripts?: boolean; localResourceRoots?: readonly VsCodeUri[] };
  html: string;
  postMessage(message: unknown): PromiseLike<boolean>;
  onDidReceiveMessage(listener: (message: unknown) => void): VsCodeDisposable;
}

export interface VsCodeWebviewView {
  readonly webview: VsCodeWebview;
  show?(preserveFocus?: boolean): void;
}

export interface VsCodeWebviewViewProvider {
  resolveWebviewView(webviewView: VsCodeWebviewView): void;
}

export interface VsCodeTextDocumentContentProvider {
  readonly onDidChange?: (listener: (uri: VsCodeUri) => void) => VsCodeDisposable;
  provideTextDocumentContent(uri: VsCodeUri): string;
}

export interface VsCodeExtensionContext {
  readonly extensionPath: string;
  readonly subscriptions: VsCodeDisposable[];
  readonly workspaceState?: {
    get<T>(key: string, defaultValue?: T): T | undefined;
    update(key: string, value: unknown): PromiseLike<void>;
  };
}

export interface VsCodeApi {
  readonly Uri: {
    file(filePath: string): VsCodeUri;
    parse(value: string): VsCodeUri;
  };
  readonly EventEmitter: new <T>() => VsCodeEventEmitter<T>;
  readonly workspace: {
    readonly workspaceFolders?: ReadonlyArray<{ readonly uri: VsCodeUri; readonly name: string }>;
    readonly fs: {
      writeFile(uri: VsCodeUri, content: Uint8Array): PromiseLike<void>;
      readFile(uri: VsCodeUri): PromiseLike<Uint8Array>;
    };
    getConfiguration(section?: string, scope?: VsCodeUri): {
      get<T>(key: string, defaultValue?: T): T | undefined;
      /** The value from each place it is set in: `globalValue` is the user or remote settings, the other two a project's. */
      inspect<T>(key: string):
        | {
            readonly defaultValue?: T;
            readonly globalValue?: T;
            readonly workspaceValue?: T;
            readonly workspaceFolderValue?: T;
          }
        | undefined;
    };
    registerTextDocumentContentProvider(
      scheme: string,
      provider: VsCodeTextDocumentContentProvider
    ): VsCodeDisposable;
  };
  readonly languages?: {
    getDiagnostics(
      uri?: VsCodeUri
    ): ReadonlyArray<readonly [VsCodeUri, ReadonlyArray<VsCodeDiagnostic>]>;
  };
  readonly window: {
    readonly activeTextEditor?: VsCodeTextEditor;
    registerWebviewViewProvider(viewId: string, provider: VsCodeWebviewViewProvider): VsCodeDisposable;
    showInformationMessage(message: string, ...items: string[]): PromiseLike<string | undefined>;
    showWarningMessage(message: string, ...items: string[]): PromiseLike<string | undefined>;
    showErrorMessage(message: string, ...items: string[]): PromiseLike<string | undefined>;
  };
  readonly commands: {
    registerCommand(command: string, callback: (...args: unknown[]) => unknown): VsCodeDisposable;
    executeCommand(command: string, ...rest: unknown[]): PromiseLike<unknown>;
  };
  readonly env?: {
    readonly isTelemetryEnabled?: boolean;
    readonly onDidChangeTelemetryEnabled?: (listener: (enabled: boolean) => void) => VsCodeDisposable;
  };
}
