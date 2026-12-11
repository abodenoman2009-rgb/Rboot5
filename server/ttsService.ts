import type { GoogleGenAI } from "@google/genai";
import { cleanSpeechText } from "../src/utils/voiceLogic.ts";

export type TtsCacheEntry =
  | { kind: "clip"; audioBase64: string; mimeType: "audio/wav" }
  | { kind: "pcm"; chunks: string[]; rate: 24000 };

export interface AudioClipPayload {
  audioBase64: string;
  mimeType: "audio/wav";
}

const GEMINI_TTS_MODELS = [
  "gemini-3.8-flash-lite-tts",
  "gemini-3.8-flash-tts",
] as const;

const COOLDOWN_MS = 45_000;
const MAX_CONSECUTIVE_FAILURES = 2;
const ttsCache = new Map<string, TtsCacheEntry>();
const modelBlockedUntil = new Map<string, number>();
const modelFailureCount = new Map<string, number>();

function setTtsCache(key: string, entry: TtsCacheEntry) {
  if (ttsCache.size >= 120) {
    const oldestKey = ttsCache.keys().next().value;
    if (oldestKey) ttsCache.delete(oldestKey);
  }
  ttsCache.set(key, entry);
}

function isModelBlocked(model: string): boolean {
  const until = modelBlockedUntil.get(model) ?? 0;
  if (until > 0 && Date.now() >= until) {
    modelBlockedUntil.delete(model);
    modelFailureCount.set(model, 0);
    return false;
  }
  return Date.now() < until;
}

function recordModelSuccess(model: string) {
  modelFailureCount.set(model, 0);
  modelBlockedUntil.delete(model);
}

function recordModelFailure(model: string, isQuotaOrAuth: boolean) {
  const count = (modelFailureCount.get(model) ?? 0) + 1;
  modelFailureCount.set(model, count);
  if (isQuotaOrAuth && count >= MAX_CONSECUTIVE_FAILURES) {
    modelBlockedUntil.set(model, Date.now() + COOLDOWN_MS);
  }
}

function isQuotaOrAuthError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return (
    raw.includes("429") ||
    raw.includes("RESOURCE_EXHAUSTED") ||
    raw.includes("403") ||
    raw.includes("PERMISSION_DENIED") ||
    raw.includes("API_KEY_INVALID")
  );
}

function isTransientError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return (
    raw.includes("429") ||
    raw.includes("RESOURCE_EXHAUSTED") ||
    raw.includes("503") ||
    raw.includes("UNAVAILABLE") ||
    raw.includes("ECONNRESET") ||
    raw.includes("ETIMEDOUT") ||
    raw.includes("fetch failed")
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Guarantees every emitted PCM chunk is strictly even-byte aligned 16-bit LE PCM
 * and strips any accidental 44-byte RIFF WAV header on the initial chunk so
 * odd-byte network framing never shifts samples into metallic distortion.
 */
export class PcmStreamNormalizer {
  private leftover: Buffer | null = null;
  private checkedHeader = false;

  public pushBase64(chunkBase64: string): string | null {
    const raw = Buffer.from(chunkBase64, "base64");
    if (raw.byteLength === 0) return null;

    let buf: Buffer = this.leftover ? Buffer.concat([this.leftover, raw]) : raw;
    this.leftover = null;

    if (!this.checkedHeader) {
      if (buf.byteLength < 4) {
        this.leftover = buf;
        return null;
      }
      this.checkedHeader = true;
      if (
        buf.byteLength >= 44 &&
        buf[0] === 0x52 && // R
        buf[1] === 0x49 && // I
        buf[2] === 0x46 && // F
        buf[3] === 0x46 // F
      ) {
        buf = buf.subarray(44);
      }
    }

    if (buf.byteLength < 2) {
      if (buf.byteLength === 1) {
        this.leftover = buf;
      }
      return null;
    }

    const usableLen = buf.byteLength - (buf.byteLength % 2);
    if (usableLen < buf.byteLength) {
      this.leftover = buf.subarray(usableLen);
    }

    return buf.subarray(0, usableLen).toString("base64");
  }
}

export function getTtsHealth() {
  const availableGeminiModel =
    GEMINI_TTS_MODELS.find((m) => !isModelBlocked(m)) ?? null;
  const maxBlockedUntil = Math.max(
    0,
    ...GEMINI_TTS_MODELS.map((m) => modelBlockedUntil.get(m) ?? 0)
  );
  return {
    provider: "gemini-tts",
    cacheEntries: ttsCache.size,
    quotaCooldownActive: availableGeminiModel === null,
    quotaCooldownRemainingSec: Math.max(
      0,
      Math.ceil((maxBlockedUntil - Date.now()) / 1000)
    ),
    activeModel: availableGeminiModel ?? "cooldown-recovering",
    models: [...GEMINI_TTS_MODELS],
    voices: {
      male: "Puck",
      female: "Kore",
    },
  };
}

function getVoiceConfig(voiceType: "male" | "female") {
  const voiceName = voiceType === "female" ? "Kore" : "Puck";
  const stylePrompt =
    voiceType === "female"
      ? "Calm, warm, natural young Arab female voice with clear Arabic articulation, steady relaxed pacing, gentle intonation, and natural pauses at punctuation."
      : "Calm, warm, confident young Arab male voice with clear Arabic articulation, steady relaxed pacing, gentle natural intonation, and brief natural pauses at punctuation. Pleasant, human, never rushed or robotic.";
  return { voiceName, stylePrompt };
}

export function splitArabicTtsChunks(
  text: string,
  maxLen: number = 280
): string[] {
  const clean = cleanSpeechText(text);
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const chunks: string[] = [];
  let remaining = clean;

  while (remaining.length > maxLen) {
    const windowSlice = remaining.slice(0, maxLen);
    let splitIdx = -1;

    for (const sep of [". ", "؟ ", "! ", "، ", "؛ ", " "]) {
      const idx = windowSlice.lastIndexOf(sep);
      if (idx >= Math.floor(maxLen * 0.35)) {
        splitIdx = idx + sep.length;
        break;
      }
    }

    if (splitIdx <= 0) {
      splitIdx = maxLen;
    }

    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

async function synthesizeSingleUnaryChunk(
  ttsAi: GoogleGenAI,
  chunkText: string,
  voiceType: "male" | "female"
): Promise<AudioClipPayload | null> {
  const cacheKey = `unary:${voiceType}:${chunkText}`;
  const cached = ttsCache.get(cacheKey);
  if (cached?.kind === "clip") {
    return { audioBase64: cached.audioBase64, mimeType: cached.mimeType };
  }

  const { voiceName, stylePrompt } = getVoiceConfig(voiceType);

  for (const model of GEMINI_TTS_MODELS) {
    if (isModelBlocked(model)) continue;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const useStyleMetadata = attempt === 0;
        const response = await ttsAi.models.generateContent({
          model,
          contents: [
            {
              role: "user",
              parts: [
                useStyleMetadata
                  ? {
                      text: chunkText,
                      speechMetadata: { style: stylePrompt },
                    }
                  : { text: chunkText },
              ],
            },
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        });

        const parts = response.candidates?.[0]?.content?.parts ?? [];
        const audioBase64 = parts.find((p) => p.inlineData?.data)?.inlineData
          ?.data;

        if (audioBase64) {
          recordModelSuccess(model);
          const payload: AudioClipPayload = {
            audioBase64,
            mimeType: "audio/wav",
          };
          setTtsCache(cacheKey, { kind: "clip", ...payload });
          return payload;
        }
        break;
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err ?? "");
        if (attempt === 0 && isTransientError(err)) {
          await sleepAbortable(300);
          continue;
        }
        if (attempt === 0 && raw.includes("400") && raw.includes("speechMetadata")) {
          continue;
        }
        recordModelFailure(model, isQuotaOrAuthError(err));
        console.warn(`TTS unary unavailable on ${model} (attempt ${attempt + 1}).`);
        break;
      }
    }
  }

  return null;
}

export async function synthesizeUnaryTts(
  ttsAi: GoogleGenAI | null,
  rawText: string,
  voiceType: "male" | "female"
): Promise<
  | {
      audioBase64: string;
      mimeType: "audio/wav";
      clips?: AudioClipPayload[];
      voiceName: string;
      provider: "gemini-tts";
      fallback?: false;
    }
  | { fallback: true; reason: string; message: string }
> {
  const cleanText = cleanSpeechText(rawText).slice(0, 3200);
  if (!cleanText) {
    return {
      fallback: true,
      reason: "empty_text",
      message: "النص لا يحتوي على محتوى قابل للنطق.",
    };
  }

  if (!ttsAi) {
    return {
      fallback: true,
      reason: "missing_key",
      message:
        "الصوت الطبيعي عالي الجودة غير متاح لأن مفتاح Gemini API غير مُعدّ.",
    };
  }

  const { voiceName } = getVoiceConfig(voiceType);
  const chunks = splitArabicTtsChunks(cleanText, 280).slice(0, 12);
  const clips: Array<AudioClipPayload | null> = new Array(chunks.length).fill(
    null
  );

  // Bounded concurrency (2 at a time) preserves strict order while minimizing latency on long answers
  let cursor = 0;
  const worker = async () => {
    while (cursor < chunks.length) {
      const idx = cursor++;
      clips[idx] = await synthesizeSingleUnaryChunk(
        ttsAi,
        chunks[idx],
        voiceType
      );
    }
  };
  await Promise.all([worker(), worker()]);

  const validClips = clips.filter((c): c is AudioClipPayload => c !== null);
  if (validClips.length === 0) {
    return {
      fallback: true,
      reason: "tts_unavailable",
      message:
        "تعذر تشغيل الصوت الطبيعي عالي الجودة مؤقتاً بسبب ضغط على خدمة الصوت.",
    };
  }

  return {
    audioBase64: validClips[0].audioBase64,
    mimeType: validClips[0].mimeType,
    clips: validClips,
    voiceName,
    provider: "gemini-tts",
  };
}

export interface StreamSegmentHandlers {
  onAudioClip: (
    seq: number,
    cleanText: string,
    audioBase64: string,
    mimeType: "audio/wav"
  ) => void;
  onPcmChunk: (seq: number, pcmBase64: string, rate: number) => void;
  onUnavailable: (seq: number, cleanText: string, reason: string) => void;
}

export async function generateStreamingTtsSegment(
  ttsAi: GoogleGenAI | null,
  seq: number,
  rawSegmentText: string,
  voiceType: "male" | "female",
  signal: AbortSignal,
  handlers: StreamSegmentHandlers
): Promise<void> {
  if (signal.aborted) return;

  const cleanText = cleanSpeechText(rawSegmentText).slice(0, 360);
  if (!cleanText) return;

  const cacheKey = `pcm:${voiceType}:${cleanText}`;
  const cached = ttsCache.get(cacheKey);
  if (cached) {
    if (cached.kind === "clip") {
      handlers.onAudioClip(seq, cleanText, cached.audioBase64, cached.mimeType);
      return;
    }
    for (const chunk of cached.chunks) {
      if (signal.aborted) return;
      handlers.onPcmChunk(seq, chunk, cached.rate);
    }
    return;
  }

  if (!ttsAi) {
    handlers.onUnavailable(seq, cleanText, "missing_key");
    return;
  }

  const { voiceName, stylePrompt } = getVoiceConfig(voiceType);

  for (const model of GEMINI_TTS_MODELS) {
    if (signal.aborted) return;
    if (isModelBlocked(model)) continue;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) return;
      try {
        const useStyleMetadata = attempt === 0;
        const stream = await ttsAi.models.generateContentStream({
          model,
          contents: [
            {
              role: "user",
              parts: [
                useStyleMetadata
                  ? {
                      text: cleanText,
                      speechMetadata: { style: stylePrompt },
                    }
                  : { text: cleanText },
              ],
            },
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        });

        const normalizer = new PcmStreamNormalizer();
        const recordedPcmChunks: string[] = [];

        for await (const chunk of stream) {
          if (signal.aborted) return;
          const parts = chunk.candidates?.[0]?.content?.parts ?? [];
          for (const part of parts) {
            const rawBase64 = part.inlineData?.data;
            if (!rawBase64) continue;
            const alignedBase64 = normalizer.pushBase64(rawBase64);
            if (alignedBase64) {
              recordedPcmChunks.push(alignedBase64);
              handlers.onPcmChunk(seq, alignedBase64, 24000);
            }
          }
        }

        if (recordedPcmChunks.length > 0 && !signal.aborted) {
          recordModelSuccess(model);
          setTtsCache(cacheKey, {
            kind: "pcm",
            chunks: recordedPcmChunks,
            rate: 24000,
          });
          return;
        }
        break;
      } catch (err) {
        if (signal.aborted) return;
        const raw = err instanceof Error ? err.message : String(err ?? "");
        if (attempt === 0 && isTransientError(err)) {
          await sleepAbortable(300, signal);
          continue;
        }
        if (attempt === 0 && raw.includes("400") && raw.includes("speechMetadata")) {
          continue;
        }
        recordModelFailure(model, isQuotaOrAuthError(err));
        console.warn(`TTS stream unavailable on ${model} (attempt ${attempt + 1}).`);
        break;
      }
    }
  }

  if (!signal.aborted) {
    handlers.onUnavailable(seq, cleanText, "tts_unavailable");
  }
}
