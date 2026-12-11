import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { resolveGeminiApiKey } from "./env.ts";
import {
  buildFallbackSources,
  extractGroundingSources,
  searchWikipediaAr,
} from "./searchService.ts";
import type { GroundedSource, HistoryTurn, WikiSearchResult } from "./types.ts";

export interface GeminiClients {
  ai: GoogleGenAI;
  ttsAi: GoogleGenAI;
  keySource: "GEMINI_API_KEY" | "GOOGLE_API_KEY";
}

export const KAI_SYSTEM_INSTRUCTION = `أنت "كاي" (Kai)، المساعد الذكي لتطبيق "رفيق".
- تتحدث العربية بطلاقة ودفء ووضوح وبأسلوب شاب هادئ ومهذب وذكي.
- أجب بإيجاز مفيد ومنظّم دون حشو مفرط، وشارك معلومات دقيقة ومباشرة.
- اكتب النص بصياغة عربية طبيعية واضحة مع استخدام علامات الترقيم (الفاصلة والنقطة) للوقفات الصوتية الطبيعية، وتجنّب رموز تنسيق ماركداون مثل النجوم (**) أو الوسوم (#) أو الإيموجي أو الأكواد ما لم يُطلب منك ذلك صراحةً، حتى يُقرأ صوتياً بسلاسة تامة.
- عند استخدام البحث عبر الويب أو المعلومة المرجعية، لخّص النتائج بوضوح باللغة العربية دون اختلاق أي روابط أو نتائج غير موجودة.
- إذا سُئلت من أنت، عرّف بنفسك كـ "كاي"، رفيقك الذكي في تطبيق رفيق، القادر على المحادثة الصوتية والنصية والبحث في الويب.
- لا تذكر نماذج ذكاء اصطناعي داخلية أو تفاصيل برمجية ما لم يُطلب ذلك.`;

let cachedEntry: { key: string; clients: GeminiClients } | null = null;
let searchToolBlockedUntil = 0;

export function getGeminiClients(): GeminiClients | null {
  const resolved = resolveGeminiApiKey();
  if (!resolved) {
    return null;
  }

  if (cachedEntry && cachedEntry.key === resolved.key) {
    return cachedEntry.clients;
  }

  const ai = new GoogleGenAI({
    apiKey: resolved.key,
    httpOptions: {
      timeout: 30_000,
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  // Dedicated v1beta client required for Gemini 3.8 TTS speechMetadata / speechConfig
  const ttsAi = new GoogleGenAI({
    apiKey: resolved.key,
    apiVersion: "v1beta",
    httpOptions: {
      timeout: 30_000,
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  const clients: GeminiClients = { ai, ttsAi, keySource: resolved.source };
  cachedEntry = { key: resolved.key, clients };
  return clients;
}

export function formatGeminiError(err: unknown): {
  status: number;
  message: string;
} {
  const rawUnsafe = err instanceof Error ? err.message : String(err ?? "");
  const raw = rawUnsafe
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
  const lower = raw.toLowerCase();

  if (raw.includes("429") || raw.includes("RESOURCE_EXHAUSTED")) {
    return {
      status: 429,
      message:
        "تم بلوغ الحد المسموح للطلبات حالياً. انتظر لحظة ثم حاول مرة أخرى.",
    };
  }
  if (raw.includes("503") || raw.includes("UNAVAILABLE")) {
    return {
      status: 503,
      message: "الخدمة تشهد ضغطاً مؤقتاً حالياً. حاول مرة أخرى بعد لحظات.",
    };
  }
  if (raw.includes("403") || raw.includes("PERMISSION_DENIED")) {
    return {
      status: 403,
      message:
        "مفتاح Gemini API لا يملك الصلاحية المطلوبة. يرجى التحقق من المفتاح في إعدادات المتغيرات.",
    };
  }
  if (
    raw.includes("API_KEY_INVALID") ||
    lower.includes("api key not valid") ||
    lower.includes("api_key_invalid")
  ) {
    return {
      status: 400,
      message:
        "مفتاح Gemini API غير صالح. يرجى مراجعة GEMINI_API_KEY في إعدادات المتغيرات.",
    };
  }
  if (raw.includes("404") || raw.includes("NOT_FOUND")) {
    return {
      status: 404,
      message:
        "النموذج المطلوب غير متاح حالياً لهذا الحساب. يرجى التحقق من إعدادات النماذج.",
    };
  }
  if (raw.includes("400") || raw.includes("INVALID_ARGUMENT")) {
    return {
      status: 400,
      message: "تعذر معالجة الطلب لأن البيانات المرسلة غير صالحة.",
    };
  }
  if (
    raw.includes("AbortError") ||
    raw.includes("TimeoutError") ||
    raw.includes("ETIMEDOUT") ||
    lower.includes("timed out") ||
    lower.includes("timeout")
  ) {
    return {
      status: 504,
      message:
        "انتهت مهلة الاتصال بخدمة الذكاء الاصطناعي. يرجى المحاولة مرة أخرى.",
    };
  }
  if (
    raw.includes("ECONNRESET") ||
    raw.includes("ENOTFOUND") ||
    raw.includes("EAI_AGAIN") ||
    lower.includes("fetch failed")
  ) {
    return {
      status: 502,
      message:
        "تعذر الوصول إلى خادم Gemini حالياً بسبب مشكلة شبكة مؤقتة. حاول مجدداً.",
    };
  }
  return {
    status: 500,
    message: "حدث خطأ مؤقت أثناء التواصل مع المساعد الذكي. حاول مرة أخرى.",
  };
}

export function sanitizeHistory(
  rawHistory: unknown,
  maxTurns: number = 12
): Array<{ role: "user" | "model"; text: string }> {
  if (!Array.isArray(rawHistory)) return [];
  const cleaned: Array<{ role: "user" | "model"; text: string }> = [];
  for (const item of rawHistory) {
    if (!item || typeof item !== "object") continue;
    const role = (item as HistoryTurn).role;
    const text = (item as HistoryTurn).text;
    if (
      (role === "user" || role === "model") &&
      typeof text === "string" &&
      text.trim().length > 0
    ) {
      cleaned.push({
        role,
        text: text.trim().slice(0, 4000),
      });
    }
  }
  return cleaned.slice(-maxTurns);
}

export function openChatStreamForModel(
  ai: GoogleGenAI,
  model: string,
  contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }>,
  abortSignal?: AbortSignal
) {
  return ai.models.generateContentStream({
    model,
    contents,
    config: {
      systemInstruction: KAI_SYSTEM_INSTRUCTION,
      ...(abortSignal ? { abortSignal } : {}),
      ...(model === "gemini-4-hydrogen"
        ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
        : { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }),
    },
  });
}

export async function generateChatWithFallback(
  ai: GoogleGenAI,
  contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }>,
  useSearch: boolean,
  latestUserMessage: string,
  abortSignal?: AbortSignal
): Promise<{
  replyText: string;
  sources: GroundedSource[];
  searchNote?: string;
}> {
  let searchNote: string | undefined;
  let extraSources: GroundedSource[] = [];

  const callModel = (
    model: string,
    turnContents: Array<{
      role: "user" | "model";
      parts: Array<{ text: string }>;
    }>,
    withSearch: boolean
  ) =>
    ai.models.generateContent({
      model,
      contents: turnContents,
      config: {
        systemInstruction: KAI_SYSTEM_INSTRUCTION,
        ...(abortSignal ? { abortSignal } : {}),
        ...(model === "gemini-4-hydrogen"
          ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
          : { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }),
        ...(withSearch ? { tools: [{ googleSearch: {} }] } : {}),
      },
    });

  const buildWikiAugmented = async () => {
    const wiki: WikiSearchResult = await searchWikipediaAr(latestUserMessage);
    extraSources = buildFallbackSources(wiki);
    searchNote = wiki.summary
      ? "تم الاستعانة بويكيبيديا مع رابط بحث جوجل."
      : "تم إرفاق رابط بحث جوجل المباشر للمتابعة.";

    if (!wiki.summary) return contents;

    return [
      ...contents.slice(0, -1),
      {
        role: "user" as const,
        parts: [
          {
            text: `${latestUserMessage}\n\n[معلومة مرجعية من ويكيبيديا (${wiki.wikiTitle}): ${wiki.summary}]`,
          },
        ],
      },
    ];
  };

  let response;
  if (useSearch && Date.now() < searchToolBlockedUntil) {
    const augmentedContents = await buildWikiAugmented();
    try {
      response = await callModel("gemini-4-hydrogen", augmentedContents, false);
    } catch (err) {
      const parsed = formatGeminiError(err);
      if (parsed.status === 429 || parsed.status === 503 || parsed.status === 404) {
        response = await callModel(
          "gemini-3.5-flash-lite",
          augmentedContents,
          false
        );
      } else {
        throw err;
      }
    }
  } else {
    try {
      response = await callModel("gemini-4-hydrogen", contents, useSearch);
    } catch (err) {
      const parsed = formatGeminiError(err);

      if (useSearch && (parsed.status === 429 || parsed.status === 403)) {
        searchToolBlockedUntil = Date.now() + 15 * 60 * 1000;
        const augmentedContents = await buildWikiAugmented();

        try {
          response = await callModel(
            "gemini-4-hydrogen",
            augmentedContents,
            false
          );
        } catch (innerErr) {
          const innerParsed = formatGeminiError(innerErr);
          if (
            innerParsed.status === 429 ||
            innerParsed.status === 503 ||
            innerParsed.status === 404
          ) {
            response = await callModel(
              "gemini-3.5-flash-lite",
              augmentedContents,
              false
            );
          } else {
            throw innerErr;
          }
        }
      } else if (
        parsed.status === 429 ||
        parsed.status === 503 ||
        parsed.status === 404
      ) {
        const augmentedContents = useSearch
          ? await buildWikiAugmented()
          : contents;
        response = await callModel(
          "gemini-3.5-flash-lite",
          augmentedContents,
          false
        );
      } else {
        throw err;
      }
    }
  }

  const replyText = (response.text || "").trim();
  const groundingChunks =
    response.candidates?.[0]?.groundingMetadata?.groundingChunks;
  const groundedSources = extractGroundingSources(groundingChunks);
  const sources = groundedSources.length > 0 ? groundedSources : extraSources;

  return { replyText, sources, searchNote };
}

export async function transcribeArabicAudio(
  clients: GeminiClients,
  audioBase64: string,
  mimeType: string
): Promise<string> {
  const safeMime =
    mimeType && mimeType.startsWith("audio/") ? mimeType.slice(0, 64) : "audio/webm";
  const parts = [
    {
      inlineData: {
        mimeType: safeMime,
        data: audioBase64,
      },
    },
    {
      text: "انسخ هذا التسجيل الصوتي باللغة العربية بدقة، وأرجع النص المنطوق فقط دون أي إضافات. إذا كان المقطع صمتاً فقط أرجع نصاً فارغاً.",
    },
  ];

  try {
    const response = await clients.ai.models.generateContent({
      model: "gemini-3.5-transcribe",
      contents: { parts },
    });
    return (response.text || "").trim();
  } catch (err) {
    const parsed = formatGeminiError(err);
    if (parsed.status === 400 || parsed.status === 403) {
      throw err;
    }
    try {
      const betaRes = await clients.ttsAi.models.generateContent({
        model: "gemini-3.5-transcribe",
        contents: { parts },
      });
      return (betaRes.text || "").trim();
    } catch {
      const fallbackRes = await clients.ai.models.generateContent({
        model: "gemini-3.5-flash-lite",
        contents: { parts },
      });
      return (fallbackRes.text || "").trim();
    }
  }
}

export async function verifyGeminiConnection(
  timeoutMs: number = 10_000
): Promise<
  | { ok: true; model: string; latencyMs: number }
  | { ok: false; status: number; message: string }
> {
  const clients = getGeminiClients();
  if (!clients) {
    return {
      ok: false,
      status: 503,
      message:
        "مفتاح Gemini API غير مُعدّ في متغيرات البيئة (GEMINI_API_KEY أو GOOGLE_API_KEY).",
    };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("TimeoutError")),
    timeoutMs
  );

  try {
    const models = ["gemini-3.5-flash-lite", "gemini-4-hydrogen"] as const;
    let lastErr: unknown;
    for (const model of models) {
      try {
        const res = await clients.ai.models.generateContent({
          model,
          contents: "أجب بكلمة واحدة: جاهز",
          config: {
            abortSignal: controller.signal,
            ...(model === "gemini-4-hydrogen"
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }),
          },
        });
        if ((res.text || "").trim().length > 0) {
          return { ok: true, model, latencyMs: Date.now() - startedAt };
        }
      } catch (err) {
        lastErr = err;
        const parsed = formatGeminiError(err);
        if (parsed.status === 400 || parsed.status === 403) {
          return { ok: false, status: parsed.status, message: parsed.message };
        }
      }
    }
    const formatted = formatGeminiError(lastErr);
    return { ok: false, status: formatted.status, message: formatted.message };
  } finally {
    clearTimeout(timer);
  }
}
