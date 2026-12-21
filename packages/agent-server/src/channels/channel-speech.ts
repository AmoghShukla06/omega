import {
  createOmegaOpenAISpeechProvider,
  type ContentPart,
  type OmegaSpeechProvider,
} from "@omega/core";

/** A speech failure is handled like an unreadable attachment and starts no run. */
export class ChannelSpeechRefusal extends Error {
  constructor() {
    super("I can't transcribe that audio");
  }
}

/**
 * Replace inline audio parts with transcripts before a channel starts its run.
 * Text and non-audio attachments stay in their original order. A configured speech
 * provider is host-held, so audio never needs to be exposed to the project worker.
 */
export async function transcribeAudioParts(
  parts: readonly ContentPart[],
  provider: Pick<OmegaSpeechProvider, "transcribe"> | undefined,
  signal?: AbortSignal,
): Promise<ContentPart[]> {
  if (
    provider === undefined ||
    !parts.some((part) => part.type === "audio" && part.data !== undefined)
  )
    return [...parts];
  const output: ContentPart[] = [];
  for (const part of parts) {
    if (part.type !== "audio" || part.data === undefined) {
      output.push(part);
      continue;
    }
    signal?.throwIfAborted();
    try {
      const result = await provider.transcribe({
        audio: Buffer.from(part.data, "base64"),
        ...(part.filename === undefined ? {} : { filename: part.filename }),
        ...(part.mimeType === undefined ? {} : { mimeType: part.mimeType }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (result.text.trim() !== "") output.push({ type: "text", text: result.text });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw new ChannelSpeechRefusal();
    }
  }
  return output;
}

/** Build the host-held OpenAI-compatible provider used by `omega serve` voice notes. */
export function channelSpeechProviderFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): OmegaSpeechProvider | undefined {
  if (env.OMEGA_SPEECH_PROVIDER === "none") return undefined;
  const baseUrl = env.OMEGA_SPEECH_BASE_URL?.trim();
  if (!baseUrl) return undefined;
  const apiKey = env.OMEGA_SPEECH_API_KEY?.trim();
  const transcribeModel = env.OMEGA_SPEECH_TRANSCRIBE_MODEL?.trim();
  const speechModel = env.OMEGA_SPEECH_MODEL?.trim();
  const voice = env.OMEGA_SPEECH_VOICE?.trim();
  return createOmegaOpenAISpeechProvider({
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(transcribeModel ? { transcribeModel } : {}),
    ...(speechModel ? { speechModel } : {}),
    ...(voice ? { voice } : {}),
  });
}
