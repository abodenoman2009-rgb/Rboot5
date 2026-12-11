-- PostgreSQL Migration 0001: Initial Production Schema for Rafeeq
-- Compatible with Railway PostgreSQL (psql "$DATABASE_URL" -f migrations/0001_init.sql)

CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  uid VARCHAR(128) NOT NULL UNIQUE,
  email VARCHAR(320) NOT NULL,
  display_name VARCHAR(120) NOT NULL,
  photo_url VARCHAR(512),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_uid VARCHAR(128) PRIMARY KEY REFERENCES users(uid) ON DELETE CASCADE,
  character_form VARCHAR(16) NOT NULL DEFAULT 'kid' CHECK (character_form IN ('kid', 'man')),
  voice_type VARCHAR(16) NOT NULL DEFAULT 'male' CHECK (voice_type IN ('male', 'female')),
  speech_rate NUMERIC(3,1) NOT NULL DEFAULT 1.0 CHECK (speech_rate IN (0.8, 0.9, 1.0, 1.1, 1.3)),
  auto_speak BOOLEAN NOT NULL DEFAULT TRUE,
  use_search BOOLEAN NOT NULL DEFAULT TRUE,
  backdrop_id VARCHAR(32) NOT NULL DEFAULT 'meadow' CHECK (backdrop_id IN ('meadow', 'twilight', 'aurora')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversations (
  id VARCHAR(128) PRIMARY KEY,
  user_uid VARCHAR(128) NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  title VARCHAR(160) NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
  ON conversations(user_uid, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id VARCHAR(128) PRIMARY KEY,
  conversation_id VARCHAR(128) NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_uid VARCHAR(128) NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  sender VARCHAR(16) NOT NULL CHECK (sender IN ('user', 'bot')),
  text TEXT NOT NULL,
  timestamp_label VARCHAR(20) NOT NULL,
  note VARCHAR(500),
  is_error BOOLEAN NOT NULL DEFAULT FALSE,
  sources_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON messages(conversation_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_messages_user_uid
  ON messages(user_uid);

CREATE TABLE IF NOT EXISTS usage_logs (
  id VARCHAR(128) PRIMARY KEY,
  user_uid VARCHAR(128) NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
  action_type VARCHAR(32) NOT NULL CHECK (action_type IN ('chat', 'voice', 'tts', 'transcribe')),
  status VARCHAR(16) NOT NULL CHECK (status IN ('ok', 'error')),
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_usage_logs_user_created
  ON usage_logs(user_uid, created_at DESC);
