import test from "node:test";
import assert from "node:assert/strict";
import { formatGeminiError, getGeminiClients, sanitizeHistory } from "./aiEngine.ts";
import { resolveGeminiApiKey } from "./env.ts";
import {
  buildFallbackSources,
  cleanSearchQuery,
  extractGroundingSources,
} from "./searchService.ts";

test("formatGeminiError maps upstream quota/auth/timeout/network codes to safe Arabic messages without leaking internals", () => {
  const err429 = formatGeminiError(new Error("ApiError 429 RESOURCE_EXHAUSTED key=secret"));
  assert.equal(err429.status, 429);
  assert.equal(err429.message.includes("secret"), false);

  const err403 = formatGeminiError(new Error("403 PERMISSION_DENIED AIzaFake"));
  assert.equal(err403.status, 403);
  assert.equal(err403.message.includes("AIzaFake"), false);

  const errInvalidKey = formatGeminiError(new Error("400 API_KEY_INVALID"));
  assert.equal(errInvalidKey.status, 400);
  assert.ok(errInvalidKey.message.includes("GEMINI_API_KEY"));

  const errBadArg = formatGeminiError(new Error("400 INVALID_ARGUMENT bad mime"));
  assert.equal(errBadArg.status, 400);
  assert.equal(errBadArg.message.includes("GEMINI_API_KEY"), false);

  const err404 = formatGeminiError(new Error("404 NOT_FOUND model missing"));
  assert.equal(err404.status, 404);

  const err504 = formatGeminiError(new Error("TimeoutError: request timed out"));
  assert.equal(err504.status, 504);

  const err502 = formatGeminiError(new Error("fetch failed: ECONNRESET"));
  assert.equal(err502.status, 502);

  const err500 = formatGeminiError(new Error("Unexpected internal stack trace"));
  assert.equal(err500.status, 500);
  assert.equal(err500.message.includes("stack"), false);
});

test("resolveGeminiApiKey and getGeminiClients handle GEMINI_API_KEY, GOOGLE_API_KEY fallback, quotes, placeholders, and non-sticky caching", () => {
  const origGemini = process.env.GEMINI_API_KEY;
  const origGoogle = process.env.GOOGLE_API_KEY;

  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    assert.equal(resolveGeminiApiKey(), null);
    assert.equal(getGeminiClients(), null);

    process.env.GEMINI_API_KEY = "MY_GEMINI_API_KEY";
    assert.equal(resolveGeminiApiKey(), null);

    process.env.GOOGLE_API_KEY = '  "test_google_key_value"  ';
    const googleRes = resolveGeminiApiKey();
    assert.deepEqual(googleRes, {
      key: "test_google_key_value",
      source: "GOOGLE_API_KEY",
    });
    const googleClients = getGeminiClients();
    assert.ok(googleClients);
    assert.equal(googleClients.keySource, "GOOGLE_API_KEY");

    process.env.GEMINI_API_KEY = "  test_gemini_key_value  ";
    const geminiRes = resolveGeminiApiKey();
    assert.deepEqual(geminiRes, {
      key: "test_gemini_key_value",
      source: "GEMINI_API_KEY",
    });
    const geminiClients = getGeminiClients();
    assert.ok(geminiClients);
    assert.equal(geminiClients.keySource, "GEMINI_API_KEY");
  } finally {
    if (origGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origGemini;
    if (origGoogle === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = origGoogle;
  }
});

test("sanitizeHistory filters invalid items, trims text, and caps history length", () => {
  const dirty = [
    { role: "user", text: "   أهلاً   " },
    { role: "system", text: "ignored role" },
    { role: "model", text: "" },
    null,
    { role: "model", text: "مرحباً بك!" },
  ];
  const cleaned = sanitizeHistory(dirty, 12);
  assert.deepEqual(cleaned, [
    { role: "user", text: "أهلاً" },
    { role: "model", text: "مرحباً بك!" },
  ]);
});

test("searchService validates grounding URLs and builds safe fallback sources", () => {
  assert.equal(cleanSearchQuery("ما هي عاصمة الأردن؟"), "عاصمة الأردن");

  const sources = extractGroundingSources([
    { web: { uri: "javascript:alert(1)", title: "bad" } },
    { web: { uri: "https://ar.wikipedia.org/wiki/عمان", title: "عمان" } },
    { web: { uri: "https://ar.wikipedia.org/wiki/عمان", title: "dup" } },
  ]);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].title, "عمان");

  const fallback = buildFallbackSources({
    query: "الذكاء الاصطناعي",
    wikiTitle: "ذكاء اصطناعي",
    wikiUrl: "https://ar.wikipedia.org/wiki/ذكاء_اصطناعي",
    googleUrl: "https://www.google.com/search?q=test",
  });
  assert.equal(fallback.length, 2);
});

test("ttsService splits long Arabic text cleanly and reports Gemini TTS health", async () => {
  const { getTtsHealth, splitArabicTtsChunks } = await import("./ttsService.ts");

  const chunks = splitArabicTtsChunks(
    "مرحباً يا صديقي! هذه جملة عربية طويلة للتأكد من تقسيم النص الصوتي بشكل سليم وواضح دون قطع الكلمات أو فقدان المعنى عند التشغيل.",
    60
  );
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 60));

  const health = getTtsHealth();
  assert.equal(health.provider, "gemini-tts");
  assert.deepEqual(health.models, [
    "gemini-3.8-flash-lite-tts",
    "gemini-3.8-flash-tts",
  ]);
  assert.equal(health.voices.male, "Puck");
  assert.equal(health.voices.female, "Kore");
});

test("PcmStreamNormalizer aligns odd-byte PCM chunks and strips RIFF header safely", async () => {
  const { PcmStreamNormalizer } = await import("./ttsService.ts");
  const norm = new PcmStreamNormalizer();

  // Build 44-byte RIFF header + 3 bytes of PCM (1.5 samples -> odd byte!)
  const riff = Buffer.alloc(44, 0);
  riff.write("RIFF", 0, "ascii");
  const firstPayload = Buffer.concat([riff, Buffer.from([0x10, 0x20, 0x30])]);
  const out1 = norm.pushBase64(firstPayload.toString("base64"));
  assert.ok(out1);
  assert.deepEqual(Buffer.from(out1, "base64"), Buffer.from([0x10, 0x20]));

  // Next chunk starts with 1 byte, combining with carried 0x30 to form [0x30, 0x40]
  const out2 = norm.pushBase64(Buffer.from([0x40]).toString("base64"));
  assert.ok(out2);
  assert.deepEqual(Buffer.from(out2, "base64"), Buffer.from([0x30, 0x40]));
});

test("ttsService reports unavailable notice transparently instead of silent robotic fallback", async () => {
  const { generateStreamingTtsSegment, synthesizeUnaryTts } = await import(
    "./ttsService.ts"
  );

  const unary = await synthesizeUnaryTts(null, "مرحباً يا صديقي", "male");
  assert.equal("reason" in unary, true);
  if ("reason" in unary) {
    assert.equal(unary.fallback, true);
    assert.equal(unary.reason, "missing_key");
    assert.ok(unary.message.length > 0);
  }

  let unavailableReason = "";
  const ac = new AbortController();
  await generateStreamingTtsSegment(null, 0, "أهلاً بك", "male", ac.signal, {
    onAudioClip: () => {
      assert.fail("Should not emit audio clip without TTS provider");
    },
    onPcmChunk: () => {
      assert.fail("Should not emit PCM without TTS provider");
    },
    onUnavailable: (_seq, _text, reason) => {
      unavailableReason = reason;
    },
  });
  assert.equal(unavailableReason, "missing_key");
});
