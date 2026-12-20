import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createServeSpeechProvider,
  type ServeSpeechProviderSetup,
} from "../../serve-speech-provider.js";
import type { OmegaSpeechProvider } from "@omega/core";

export const TUI_SPEECH_OUTPUT_ENV = "OMEGA_SPEECH_OUTPUT" as const;
export const TUI_SPEECH_MAX_CHARS_ENV = "OMEGA_SPEECH_MAX_CHARS" as const;
const DEFAULT_SPEECH_MAX_CHARS = 1_200;

export interface TuiSpeechOutput {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly speak: (text: string) => Promise<void>;
}

export interface TuiSpeechOutputOptions {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly provider?: OmegaSpeechProvider;
  readonly playAudio?: (audio: Uint8Array, contentType: string) => Promise<void>;
}

/** Speech output is opt-in so an existing chat session never starts playing audio unexpectedly. */
export function tuiSpeechOutputEnabled(
  args: readonly string[] = [],
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (args.includes("--no-speech-output")) return false;
  if (args.includes("--speech-output")) return true;
  const value = env[TUI_SPEECH_OUTPUT_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

/** Keep spoken replies useful without reading markdown syntax, source dumps, or an unbounded answer. */
export function spokenTextForReply(text: string, maxChars = DEFAULT_SPEECH_MAX_CHARS): string {
  const normalizedMax =
    Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_SPEECH_MAX_CHARS;
  const withoutCode = text.replace(/```[\s\S]*?```/gu, " code omitted ");
  const withoutLinks = withoutCode.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1");
  const plain = withoutLinks
    .replace(/[`*_>#]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (plain.length <= normalizedMax) return plain;
  const suffix = " … reply shortened for speech.";
  if (normalizedMax <= suffix.length)
    return `${plain.slice(0, Math.max(0, normalizedMax - 1)).trimEnd()}…`;
  return `${plain.slice(0, normalizedMax - suffix.length).trimEnd()}${suffix}`;
}

export function createTuiSpeechOutput(options: TuiSpeechOutputOptions = {}): TuiSpeechOutput {
  const args = options.args ?? [];
  const env = options.env ?? process.env;
  const enabled = tuiSpeechOutputEnabled(args, env);
  if (!enabled) return disabledSpeechOutput(false);

  let setup: ServeSpeechProviderSetup | undefined;
  try {
    setup =
      options.provider === undefined
        ? createServeSpeechProvider(args, env, {
            ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
          })
        : undefined;
  } catch {
    return disabledSpeechOutput(true);
  }
  const provider = options.provider ?? setup?.provider;
  if (provider === undefined) return disabledSpeechOutput(true);

  const maxChars = configuredMaxChars(env[TUI_SPEECH_MAX_CHARS_ENV]);
  const playAudio = options.playAudio ?? playAudioOnHost;
  let queue = Promise.resolve();
  return {
    enabled: true,
    configured: true,
    speak: (text: string): Promise<void> => {
      const spoken = spokenTextForReply(text, maxChars);
      if (spoken.length === 0) return Promise.resolve();
      const next = queue
        .catch(() => undefined)
        .then(async () => {
          const result = await provider.synthesize({ text: spoken });
          await playAudio(result.audio, result.contentType);
        });
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

function disabledSpeechOutput(enabled: boolean): TuiSpeechOutput {
  return {
    enabled,
    configured: false,
    speak: async () => undefined,
  };
}

function configuredMaxChars(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_SPEECH_MAX_CHARS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 20_000
    ? parsed
    : DEFAULT_SPEECH_MAX_CHARS;
}

async function playAudioOnHost(audio: Uint8Array, contentType: string): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omega-speech-"));
  const filePath = path.join(directory, `reply${audioExtension(contentType)}`);
  try {
    await writeFile(filePath, audio);
    const [command, args] = playbackCommand(filePath);
    await runPlayback(command, args);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function playbackCommand(filePath: string): readonly [string, readonly string[]] {
  if (process.platform === "darwin") return ["afplay", [filePath]];
  if (process.platform === "win32") {
    return [
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(New-Object Media.SoundPlayer '${filePath.replaceAll("'", "''")}').PlaySync()`,
      ],
    ];
  }
  return ["ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", filePath]];
}

function runPlayback(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`audio playback exited with code ${code ?? "unknown"}`));
    });
  });
}

function audioExtension(contentType: string): string {
  const normalized = contentType.toLowerCase();
  if (normalized.includes("wav")) return ".wav";
  if (normalized.includes("ogg") || normalized.includes("opus")) return ".ogg";
  if (normalized.includes("aac")) return ".aac";
  if (normalized.includes("flac")) return ".flac";
  return ".mp3";
}
