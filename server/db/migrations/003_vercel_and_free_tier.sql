CREATE TABLE IF NOT EXISTS global_daily_usage (
  usage_date DATE PRIMARY KEY,
  generation_count INTEGER NOT NULL DEFAULT 0 CHECK (generation_count >= 0)
);

CREATE TABLE IF NOT EXISTS rpm_buckets (
  window_key BIGINT PRIMARY KEY,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS generation_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id),
  category TEXT NOT NULL CHECK (category IN ('Brand', 'Industry', 'Competition', 'General')),
  brand_name TEXT NOT NULL DEFAULT '',
  sector TEXT NOT NULL DEFAULT '',
  competitors JSONB NOT NULL DEFAULT '[]'::jsonb,
  original_prompt TEXT NOT NULL DEFAULT '',
  date_range TEXT NOT NULL DEFAULT '7 days',
  time_zone TEXT NOT NULL DEFAULT 'UTC',
  preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  notes_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
  urls JSONB NOT NULL DEFAULT '[]'::jsonb,
  attachment_labels JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_summary_text TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '60 minutes')
);

CREATE INDEX IF NOT EXISTS idx_generation_sessions_user ON generation_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_generation_sessions_expires ON generation_sessions (expires_at);

CREATE TABLE IF NOT EXISTS ephemeral_gemini_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  session_id UUID NOT NULL,
  gemini_file_name TEXT NOT NULL,
  gemini_file_uri TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  original_name TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '60 minutes'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ephemeral_files_user ON ephemeral_gemini_files (user_id);
CREATE INDEX IF NOT EXISTS idx_ephemeral_files_session ON ephemeral_gemini_files (session_id);
CREATE INDEX IF NOT EXISTS idx_ephemeral_files_expires ON ephemeral_gemini_files (expires_at);

ALTER TABLE global_daily_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE rpm_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE generation_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ephemeral_gemini_files ENABLE ROW LEVEL SECURITY;
