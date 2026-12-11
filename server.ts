import "./server/env.ts";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { getSafeEnvDiagnostics } from "./server/env.ts";
import {
  formatGeminiError,
  generateChatWithFallback,
  getGeminiClients,
  openChatStreamForModel,
  sanitizeHistory,
  transcribeArabicAudio,
  verifyGeminiConnection,
} from "./server/aiEngine.ts";
import {
  buildFallbackSources,
  searchWikipediaAr,
} from "./server/searchService.ts";
import {
  generateStreamingTtsSegment,
  getTtsHealth,
  synthesizeUnaryTts,
} from "./server/ttsService.ts";
import type {
  ChatRequestBody,
  HistoryTurn,
  TranscribeRequestBody,
  TtsRequestBody,
  WikiSearchResult,
} from "./server/types.ts";
import {
  extractReadySpeechSegments,
  shouldTriggerSearchQuickly,
} from "./src/utils/voiceLogic.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const SERVER_STARTED_AT = Date.now();
const MAX_MESSAGE_CHARS = 8000;
const MAX_AUDIO_BASE64_CHARS = 10_000_000;

const rateBucket = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(key: string, maxRequests: number = 120): boolean {
  const now = Date.now();
  const entry = rateBucket.get(key);
  if (!entry || now > entry.resetAt) {
    if (rateBucket.size > 1000) {
      rateBucket.clear();
    }
    rateBucket.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= maxRequests) {
    return false;
  }
  entry.count += 1;
  return true;
}

function sendWsJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function streamTurnOverWebSocket(
  ws: WebSocket,
  params: {
    turnId: number;
    message: string;
    history: HistoryTurn[];
    useSearch: boolean;
    voiceType: "male" | "female";
    autoSpeak: boolean;
  },
  signal: AbortSignal
) {
  const clients = getGeminiClients();
  if (!clients) {
    sendWsJson(ws, {
      type: "error",
      turnId: params.turnId,
      error:
        "مفتاح Gemini API غير مُعدّ في متغيرات البيئة (GEMINI_API_KEY أو GOOGLE_API_KEY).",
    });
    return;
  }

  const cleanMessage = params.message.trim().slice(0, MAX_MESSAGE_CHARS);
  if (!cleanMessage) {
    sendWsJson(ws, {
      type: "error",
      turnId: params.turnId,
      error: "الرسالة فارغة.",
    });
    return;
  }

  const baseContents = sanitizeHistory(params.history, 12).map((turn) => ({
    role: turn.role,
    parts: [{ text: turn.text }],
  }));

  const shouldSearch =
    params.useSearch && shouldTriggerSearchQuickly(cleanMessage);
  const wikiPromise: Promise<WikiSearchResult | null> = shouldSearch
    ? searchWikipediaAr(cleanMessage).catch(() => null)
    : Promise.resolve(null);

  let quickWiki: WikiSearchResult | null = null;
  if (shouldSearch) {
    // Allow fast lookup up to 800ms; if slower, begin streaming reply immediately and attach links by completion
    quickWiki = await Promise.race([
      wikiPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 800)),
    ]);
  }

  if (signal.aborted) return;

  const userPrompt = quickWiki?.summary
    ? `${cleanMessage}\n\n[معلومة مرجعية من ويكيبيديا (${quickWiki.wikiTitle}): ${quickWiki.summary}]`
    : cleanMessage;

  const contents = [
    ...baseContents,
    { role: "user" as const, parts: [{ text: userPrompt }] },
  ];

  let ttsSeq = 0;
  let nextEmitSeq = 0;
  let activeTtsCount = 0;
  let sentTtsNotice = false;
  const pendingLaunchQueue: Array<() => void> = [];
  const ttsPromises: Promise<void>[] = [];
  const segmentSlots = new Map<
    number,
    { done: boolean; bufferedFrames: Array<Record<string, unknown>> }
  >();

  const flushOrderedSlots = () => {
    while (!signal.aborted) {
      const currentSlot = segmentSlots.get(nextEmitSeq);
      if (!currentSlot) break;
      if (currentSlot.bufferedFrames.length > 0) {
        const frames = currentSlot.bufferedFrames.splice(0);
        for (const frame of frames) {
          sendWsJson(ws, frame);
        }
      }
      if (currentSlot.done) {
        segmentSlots.delete(nextEmitSeq);
        nextEmitSeq += 1;
      } else {
        break;
      }
    }
  };

  const emitOrBuffer = (seq: number, payload: Record<string, unknown>) => {
    if (signal.aborted) return;
    if (seq === nextEmitSeq) {
      sendWsJson(ws, payload);
      return;
    }
    const slot = segmentSlots.get(seq);
    if (slot) {
      slot.bufferedFrames.push(payload);
    }
  };

  const acquireTtsSlot = (): Promise<void> => {
    if (activeTtsCount < 2) {
      activeTtsCount += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      pendingLaunchQueue.push(() => {
        activeTtsCount += 1;
        resolve();
      });
    });
  };

  const releaseTtsSlot = () => {
    activeTtsCount = Math.max(0, activeTtsCount - 1);
    const next = pendingLaunchQueue.shift();
    if (next) next();
  };

  const enqueueSpeechSegment = (segmentText: string) => {
    if (!params.autoSpeak || signal.aborted) return;
    const seq = ttsSeq++;
    const voiceType = params.voiceType === "female" ? "female" : "male";
    segmentSlots.set(seq, { done: false, bufferedFrames: [] });

    const task = (async () => {
      await acquireTtsSlot();
      try {
        if (signal.aborted) return;
        await generateStreamingTtsSegment(
          clients.ttsAi,
          seq,
          segmentText,
          voiceType,
          signal,
          {
            onAudioClip: (segmentSeq, text, audioBase64, mimeType) => {
              emitOrBuffer(segmentSeq, {
                type: "audio_clip",
                turnId: params.turnId,
                seq: segmentSeq,
                text,
                audioBase64,
                mimeType,
              });
            },
            onPcmChunk: (segmentSeq, pcmBase64, rate) => {
              emitOrBuffer(segmentSeq, {
                type: "audio_pcm",
                turnId: params.turnId,
                seq: segmentSeq,
                data: pcmBase64,
                rate,
              });
            },
            onUnavailable: (segmentSeq, _text, reason) => {
              if (!sentTtsNotice) {
                sentTtsNotice = true;
                emitOrBuffer(segmentSeq, {
                  type: "tts_notice",
                  turnId: params.turnId,
                  seq: segmentSeq,
                  reason,
                  message:
                    reason === "missing_key"
                      ? "الصوت الطبيعي غير مفعّل لأن مفتاح Gemini API غير مُعدّ."
                      : "تعذر تشغيل الصوت الطبيعي عالي الجودة مؤقتاً.",
                });
              }
            },
          }
        );
      } finally {
        releaseTtsSlot();
        const slot = segmentSlots.get(seq);
        if (slot) slot.done = true;
        flushOrderedSlots();
      }
    })();

    ttsPromises.push(task);
  };

  try {
    let fullText = "";
    let speechBuffer = "";
    const modelsToTry = ["gemini-3.5-flash-lite", "gemini-4-hydrogen"];
    let lastErr: unknown;

    for (const model of modelsToTry) {
      if (signal.aborted) return;
      try {
        const stream = await openChatStreamForModel(
          clients.ai,
          model,
          contents,
          signal
        );
        for await (const chunk of stream) {
          if (signal.aborted) return;
          const delta = chunk.text || "";
          if (!delta) continue;
          fullText += delta;
          speechBuffer += delta;

          sendWsJson(ws, {
            type: "token",
            turnId: params.turnId,
            delta,
            fullText,
          });

          const splitOpts =
            ttsSeq === 0
              ? { minSentenceChars: 14, minClauseChars: 48, maxChars: 115 }
              : { minSentenceChars: 45, minClauseChars: 140, maxChars: 260 };
          const split = extractReadySpeechSegments(speechBuffer, false, splitOpts);
          speechBuffer = split.remainder;
          for (const seg of split.segments) {
            enqueueSpeechSegment(seg);
          }
        }
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        const parsed = formatGeminiError(err);
        if (
          fullText.length === 0 &&
          (parsed.status === 429 ||
            parsed.status === 503 ||
            parsed.status === 404)
        ) {
          continue;
        }
        throw err;
      }
    }

    if (lastErr && fullText.length === 0) {
      throw lastErr;
    }

    if (signal.aborted) return;

    const flushed = extractReadySpeechSegments(speechBuffer, true, {
      minSentenceChars: 14,
      minClauseChars: 48,
      maxChars: 260,
    });
    for (const seg of flushed.segments) {
      enqueueSpeechSegment(seg);
    }

    const finalWiki =
      quickWiki ||
      (shouldSearch
        ? await Promise.race([
            wikiPromise,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 1200)),
          ])
        : null);

    if (signal.aborted) return;

    const sources = finalWiki ? buildFallbackSources(finalWiki) : [];
    const searchNote = finalWiki?.summary
      ? "تم الاستعانة بويكيبيديا مع رابط بحث جوجل."
      : finalWiki
        ? "تم إرفاق رابط بحث جوجل المباشر للمتابعة."
        : undefined;

    const finalReply = fullText.trim();
    if (!finalReply) {
      sendWsJson(ws, {
        type: "error",
        turnId: params.turnId,
        error: "لم يتمكن المساعد من توليد رد واضح. حاول مرة أخرى.",
      });
      return;
    }

    sendWsJson(ws, {
      type: "done",
      turnId: params.turnId,
      reply: finalReply,
      sources,
      searchNote,
    });

    await Promise.allSettled(ttsPromises);
    flushOrderedSlots();
    if (!signal.aborted) {
      sendWsJson(ws, {
        type: "tts_done",
        turnId: params.turnId,
        totalSegments: ttsSeq,
      });
    }
  } catch (err) {
    if (signal.aborted) return;
    const formatted = formatGeminiError(err);
    console.warn("WS chat stream notice:", formatted.status);
    sendWsJson(ws, {
      type: "error",
      turnId: params.turnId,
      error: formatted.message,
    });
  }
}

async function startServer() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "microphone=(self)");
    next();
  });

  app.use(express.json({ limit: "12mb" }));

  app.use("/api", (req, res, next) => {
    const ip = req.ip || "local";
    if (!checkRateLimit(ip, 140)) {
      res.status(429).json({
        error: "تم تجاوز الحد المؤقت للطلبات. انتظر لحظة ثم حاول مجدداً.",
      });
      return;
    }
    next();
  });

  const activeSockets = new Set<WebSocket>();

  app.get("/api/health", async (req, res) => {
    const clients = getGeminiClients();
    const tts = getTtsHealth();
    const envInfo = getSafeEnvDiagnostics();
    const shouldProbeAi = req.query.probe === "ai";
    const aiProbe = shouldProbeAi ? await verifyGeminiConnection(9000) : undefined;

    res.json({
      status: clients ? "ready" : "degraded",
      uptimeSec: Math.floor((Date.now() - SERVER_STARTED_AT) / 1000),
      environment: envInfo.nodeEnv,
      services: {
        ai: clients ? "configured" : "missing_key",
        keySource: envInfo.keySource,
        dualKeyConflict: envInfo.dualKeyConflict,
        ...(aiProbe ? { aiProbe } : {}),
        tts,
        wsConnections: activeSockets.size,
        search: "wikipedia_and_google",
        database: {
          provider: "firestore",
          configured: true,
          postgresqlEnvConfigured: envInfo.hasDatabaseUrl,
        },
      },
    });
  });

  app.post("/api/chat", async (req, res) => {
    try {
      const clients = getGeminiClients();
      if (!clients) {
        res.status(503).json({
          error:
            "مفتاح Gemini API غير مُعدّ في متغيرات البيئة (GEMINI_API_KEY أو GOOGLE_API_KEY).",
        });
        return;
      }

      const body = (req.body || {}) as ChatRequestBody;
      const rawMessage = typeof body.message === "string" ? body.message.trim() : "";
      if (!rawMessage) {
        res.status(400).json({ error: "الرسالة فارغة." });
        return;
      }
      const message = rawMessage.slice(0, MAX_MESSAGE_CHARS);

      const history = sanitizeHistory(body.history, 12);
      const useSearch = Boolean(body.useSearch);

      const contents = [
        ...history.map((turn) => ({
          role: turn.role,
          parts: [{ text: turn.text }],
        })),
        { role: "user" as const, parts: [{ text: message }] },
      ];

      const abortController = new AbortController();
      const timeoutId = setTimeout(() => abortController.abort(new Error("TimeoutError")), 35_000);
      req.on("close", () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      });

      let result;
      try {
        result = await generateChatWithFallback(
          clients.ai,
          contents,
          useSearch,
          message,
          abortController.signal
        );
      } finally {
        clearTimeout(timeoutId);
      }

      const { replyText, sources, searchNote } = result;

      if (!replyText) {
        res.status(502).json({
          error: "لم يتمكن المساعد من توليد رد واضح. حاول إعادة صياغة سؤالك.",
        });
        return;
      }

      res.json({
        reply: replyText,
        sources,
        searchNote,
      });
    } catch (err) {
      if (res.headersSent) return;
      const formatted = formatGeminiError(err);
      console.warn("Chat API notice:", formatted.status);
      res.status(formatted.status).json({
        error: formatted.message,
      });
    }
  });

  app.post("/api/tts", async (req, res) => {
    try {
      const clients = getGeminiClients();
      const body = (req.body || {}) as TtsRequestBody;
      const rawText = typeof body.text === "string" ? body.text.trim() : "";
      if (!rawText) {
        res.status(400).json({ error: "النص فارغ." });
        return;
      }

      const voiceType = body.voiceType === "female" ? "female" : "male";
      const result = await synthesizeUnaryTts(
        clients?.ttsAi ?? null,
        rawText,
        voiceType
      );
      res.json(result);
    } catch {
      res.json({
        fallback: true,
        reason: "unavailable",
        message: "تعذر تشغيل الصوت الطبيعي عالي الجودة مؤقتاً.",
      });
    }
  });

  app.post("/api/transcribe", async (req, res) => {
    try {
      const clients = getGeminiClients();
      if (!clients) {
        res.status(503).json({
          error:
            "مفتاح Gemini API غير مُعدّ في متغيرات البيئة (GEMINI_API_KEY أو GOOGLE_API_KEY).",
        });
        return;
      }

      const body = (req.body || {}) as TranscribeRequestBody;
      const audioBase64 =
        typeof body.audioBase64 === "string" ? body.audioBase64.trim() : "";
      const mimeType =
        typeof body.mimeType === "string" ? body.mimeType : "audio/webm";

      if (!audioBase64) {
        res.status(400).json({ error: "الملف الصوتي مفقود." });
        return;
      }
      if (audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
        res.status(413).json({ error: "حجم المقطع الصوتي يتجاوز الحد المسموح." });
        return;
      }

      const transcript = await transcribeArabicAudio(
        clients,
        audioBase64,
        mimeType
      );
      res.json({ transcript });
    } catch (err) {
      const formatted = formatGeminiError(err);
      console.warn("Transcribe API notice:", formatted.status);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "نقطة النهاية المطلوبة غير موجودة." });
  });

  app.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) return;
      const isJsonSyntax =
        err instanceof SyntaxError && "status" in err && err.status === 400;
      if (isJsonSyntax) {
        res.status(400).json({ error: "صيغة البيانات المرسلة غير صالحة." });
        return;
      }
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  );

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const disableHmr = process.env.DISABLE_HMR === "true";
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ...(disableHmr ? { hmr: false, ws: false } : {}),
      },
      ...(disableHmr
        ? {
            plugins: [
              {
                name: "disable-hmr-client-ws",
                enforce: "post" as const,
                transform(code: string, id: string) {
                  if (id.endsWith("vite/dist/client/client.mjs")) {
                    return {
                      code: code.replace(
                        /transport\.connect\(createHMRHandler\(handleMessage\)\);?/g,
                        "/* HMR WebSocket disabled */"
                      ),
                      map: null,
                    };
                  }
                },
              },
            ],
          }
        : {}),
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, "dist");
    app.use(express.static(distPath, { index: false, maxAge: "1h" }));
    app.get("/{*splat}", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws/voice",
    maxPayload: 10 * 1024 * 1024,
  });

  wss.on("connection", (ws) => {
    activeSockets.add(ws);
    let activeTurnId = 0;
    let activeAbort: AbortController | null = null;

    const cancelActiveTurn = () => {
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
    };

    ws.on("message", async (raw) => {
      try {
        const data = JSON.parse(raw.toString()) as {
          type?: string;
          turnId?: number;
          message?: string;
          audioBase64?: string;
          mimeType?: string;
          history?: HistoryTurn[];
          useSearch?: boolean;
          voiceType?: "male" | "female";
          autoSpeak?: boolean;
        };

        if (data.type === "ping") {
          sendWsJson(ws, { type: "pong" });
          return;
        }

        if (data.type === "cancel") {
          cancelActiveTurn();
          return;
        }

        if (data.type === "ask") {
          const turnId = typeof data.turnId === "number" ? data.turnId : Date.now();
          cancelActiveTurn();
          activeTurnId = turnId;
          const controller = new AbortController();
          activeAbort = controller;

          void streamTurnOverWebSocket(
            ws,
            {
              turnId,
              message: data.message || "",
              history: Array.isArray(data.history) ? data.history : [],
              useSearch: Boolean(data.useSearch),
              voiceType: data.voiceType === "female" ? "female" : "male",
              autoSpeak: data.autoSpeak !== false,
            },
            controller.signal
          );
          return;
        }

        if (data.type === "transcribe_ask" && data.audioBase64) {
          const turnId = typeof data.turnId === "number" ? data.turnId : Date.now();
          cancelActiveTurn();
          activeTurnId = turnId;
          const controller = new AbortController();
          activeAbort = controller;

          const clients = getGeminiClients();
          if (!clients) {
            sendWsJson(ws, {
              type: "error",
              turnId,
              error:
                "مفتاح Gemini API غير مُعدّ في متغيرات البيئة (GEMINI_API_KEY أو GOOGLE_API_KEY).",
            });
            return;
          }

          if (data.audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
            sendWsJson(ws, {
              type: "error",
              turnId,
              error: "حجم المقطع الصوتي يتجاوز الحد المسموح.",
            });
            return;
          }

          try {
            const transcript = await transcribeArabicAudio(
              clients,
              data.audioBase64,
              data.mimeType || "audio/webm"
            );

            if (controller.signal.aborted || activeTurnId !== turnId) return;
            if (!transcript) {
              sendWsJson(ws, { type: "empty_transcript", turnId });
              return;
            }
            sendWsJson(ws, { type: "transcript", turnId, text: transcript });

            await streamTurnOverWebSocket(
              ws,
              {
                turnId,
                message: transcript,
                history: Array.isArray(data.history) ? data.history : [],
                useSearch: Boolean(data.useSearch),
                voiceType: data.voiceType === "female" ? "female" : "male",
                autoSpeak: data.autoSpeak !== false,
              },
              controller.signal
            );
          } catch (err) {
            if (controller.signal.aborted) return;
            const formatted = formatGeminiError(err);
            sendWsJson(ws, {
              type: "error",
              turnId,
              error: formatted.message,
            });
          }
        }
      } catch {
        // Ignore malformed socket frames
      }
    });

    ws.on("close", () => {
      activeSockets.delete(ws);
      cancelActiveTurn();
    });
  });

  httpServer.listen(PORT, "0.0.0.0", () => {
    const envInfo = getSafeEnvDiagnostics();
    console.log(
      `Rafeeq server listening on 0.0.0.0:${PORT} (env=${envInfo.nodeEnv}, ai=${envInfo.configured ? envInfo.keySource : "missing_key"})`
    );
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down server gracefully...`);
    for (const sock of activeSockets) {
      try {
        sock.close(1001, "Server restarting");
      } catch {
        // Ignore socket close error
      }
    }
    wss.close(() => {
      httpServer.close(() => {
        process.exit(0);
      });
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

startServer();
