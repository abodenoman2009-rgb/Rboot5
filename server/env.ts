import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

const cwd = process.cwd();
for (const filename of [".env", ".env.local"]) {
  const fullPath = path.join(cwd, filename);
  if (fs.existsSync(fullPath)) {
    dotenv.config({ path: fullPath, override: false, quiet: true });
  }
}

const PLACEHOLDER_KEYS = new Set([
  "",
  "MY_GEMINI_API_KEY",
  "YOUR_GEMINI_API_KEY",
  "YOUR_API_KEY",
  "REPLACE_ME",
  "undefined",
  "null",
]);

function normalizeEnvSecret(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
  if (PLACEHOLDER_KEYS.has(trimmed) || PLACEHOLDER_KEYS.has(trimmed.toUpperCase())) {
    return "";
  }
  return trimmed;
}

export type GeminiKeySource = "GEMINI_API_KEY" | "GOOGLE_API_KEY" | "none";

export interface ResolvedGeminiKey {
  key: string;
  source: Exclude<GeminiKeySource, "none">;
}

/**
 * Resolves the Gemini API key safely on the server only.
 * Checks GEMINI_API_KEY first, then GOOGLE_API_KEY for hosting compatibility
 * (e.g., Railway, Cloud Run, Docker) without leaking secrets.
 */
export function resolveGeminiApiKey(): ResolvedGeminiKey | null {
  const geminiKey = normalizeEnvSecret(process.env.GEMINI_API_KEY);
  if (geminiKey) {
    return { key: geminiKey, source: "GEMINI_API_KEY" };
  }

  const googleKey = normalizeEnvSecret(process.env.GOOGLE_API_KEY);
  if (googleKey) {
    return { key: googleKey, source: "GOOGLE_API_KEY" };
  }

  return null;
}

export function getSafeEnvDiagnostics() {
  const geminiKey = normalizeEnvSecret(process.env.GEMINI_API_KEY);
  const googleKey = normalizeEnvSecret(process.env.GOOGLE_API_KEY);
  const resolved = resolveGeminiApiKey();
  return {
    configured: Boolean(resolved),
    keySource: (resolved?.source ?? "none") as GeminiKeySource,
    dualKeyConflict: Boolean(geminiKey && googleKey && geminiKey !== googleKey),
    port: Number(process.env.PORT || 3000),
    nodeEnv: process.env.NODE_ENV || "development",
    hasDatabaseUrl: Boolean(normalizeEnvSecret(process.env.DATABASE_URL)),
  };
}
