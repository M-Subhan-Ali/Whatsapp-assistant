// The only place the product talks to a speech-to-text service. Everything else uses this
// interface, so the provider can be swapped (after the benchmark in task 51) without touching
// product code, the same way WhatsAppClient hides Meta.

export type TranscribeInput = {
  /** The recording, e.g. a WhatsApp voice note (Ogg/Opus). */
  audio: Uint8Array;
  mimeType: string;
  /**
   * Words the service should expect: the menu's item names, in the customer's spellings. This
   * noticeably improves accuracy on names such as "karahi" or "seekh kabab".
   */
  vocabulary?: string[];
  /** ISO language code (e.g. "ur") if known. Leave out for mixed Urdu/English speech. */
  language?: string;
};

export type Transcript = {
  text: string;
  /** Language the service detected, when it says. */
  language?: string;
  /**
   * How sure the service is of its words, from 0 to 1. Undefined if it does not say. Used to
   * decide whether to trust the order or ask the customer to repeat it.
   */
  confidence?: number;
  /** Chance, from 0 to 1, that the recording holds no speech at all. Undefined if not reported. */
  noSpeechProbability?: number;
  /** Which service answered, for logs and cost reports. */
  provider: string;
};

export interface SpeechToText {
  transcribe(input: TranscribeInput): Promise<Transcript>;
}

export class SpeechToTextError extends Error {
  readonly status: number;
  /** True for rate limits, outages and timeouts, which are worth another try. */
  readonly retryable: boolean;
  constructor(message: string, status: number, retryable = status === 429 || status >= 500) {
    super(message);
    this.name = "SpeechToTextError";
    this.status = status;
    this.retryable = retryable;
  }
}

/** Development stand-in: returns scripted transcripts, and remembers what it was asked. */
export class FakeSpeechToText implements SpeechToText {
  readonly calls: TranscribeInput[] = [];
  private readonly respond: (input: TranscribeInput) => Transcript | Promise<Transcript>;

  /** Pass a fixed transcript, or a function to decide per recording. */
  constructor(
    response:
      Partial<Transcript> | ((input: TranscribeInput) => Transcript | Promise<Transcript>) = {},
  ) {
    this.respond =
      typeof response === "function"
        ? response
        : () => ({ provider: "fake", text: "", ...response });
  }

  async transcribe(input: TranscribeInput): Promise<Transcript> {
    this.calls.push(input);
    return this.respond(input);
  }
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

const REQUEST_TIMEOUT_MS = 30_000;

/** Shape of the `verbose_json` reply shared by OpenAI-style transcription APIs. */
type VerboseJson = {
  text?: string;
  language?: string;
  segments?: {
    start?: number;
    end?: number;
    avg_logprob?: number;
    no_speech_prob?: number;
  }[];
};

/** Turns the service's per-segment scores into one confidence and one no-speech figure. */
export function summarizeSegments(segments: VerboseJson["segments"]): {
  confidence?: number;
  noSpeechProbability?: number;
} {
  const scored = (segments ?? []).filter((s) => typeof s.avg_logprob === "number");
  if (scored.length === 0) return {};

  // Longer segments count for more. exp(avg log-probability) is the average word probability.
  let weight = 0;
  let sum = 0;
  for (const s of scored) {
    const w = Math.max((s.end ?? 0) - (s.start ?? 0), 0.01);
    weight += w;
    sum += w * Math.exp(Math.min(s.avg_logprob!, 0));
  }
  const noSpeech = scored
    .map((s) => s.no_speech_prob)
    .filter((p): p is number => typeof p === "number");
  return {
    confidence: Math.round((sum / weight) * 1000) / 1000,
    noSpeechProbability: noSpeech.length > 0 ? Math.max(...noSpeech) : undefined,
  };
}

/**
 * Speech-to-text over an OpenAI-style `/audio/transcriptions` API. OpenAI itself and several
 * other services (such as Groq) speak this same format, so one adapter covers them: only the
 * base URL, key and model name differ.
 */
export class OpenAiStyleSpeechToText implements SpeechToText {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly provider: string;
  private readonly fetchFn: FetchFn;

  constructor(opts: {
    baseUrl: string;
    apiKey: string;
    model: string;
    /** Name used in logs and cost reports. */
    provider?: string;
    fetchFn?: FetchFn;
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.model = opts.model;
    this.provider = opts.provider ?? "openai-style";
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async transcribe(input: TranscribeInput): Promise<Transcript> {
    const form = new FormData();
    form.set("model", this.model);
    form.set("response_format", "verbose_json");
    // Copied into a plain ArrayBuffer-backed array, which is what Blob accepts.
    const bytes = new Uint8Array(input.audio);
    form.set("file", new Blob([bytes], { type: input.mimeType }), fileName(input.mimeType));
    if (input.language) form.set("language", input.language);
    if (input.vocabulary?.length) form.set("prompt", vocabularyPrompt(input.vocabulary));

    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // Network failure or timeout: the service may be fine, so try again later.
      throw new SpeechToTextError(
        `speech-to-text request failed: ${err instanceof Error ? err.message : String(err)}`,
        0,
        true,
      );
    }
    if (!res.ok) {
      throw new SpeechToTextError(`speech-to-text failed: ${res.status}`, res.status);
    }

    const data = (await res.json()) as VerboseJson;
    return {
      text: (data.text ?? "").trim(),
      language: data.language,
      ...summarizeSegments(data.segments),
      provider: this.provider,
    };
  }
}

function fileName(mimeType: string): string {
  if (mimeType.includes("ogg")) return "voice.ogg";
  if (mimeType.includes("mpeg")) return "voice.mp3";
  if (mimeType.includes("mp4") || mimeType.includes("m4a")) return "voice.m4a";
  return "voice.audio";
}

/** A short prompt listing the words to expect. Services use it as context for the audio. */
function vocabularyPrompt(words: string[]): string {
  const unique = [...new Set(words.map((w) => w.trim()).filter(Boolean))];
  return `Food order. Words that may be said: ${unique.join(", ")}.`.slice(0, 800);
}
