CREATE TABLE IF NOT EXISTS daily_usage (
  user_id UUID NOT NULL REFERENCES users(id),
  usage_date DATE NOT NULL,
  generation_count INTEGER NOT NULL DEFAULT 0 CHECK (generation_count >= 0),
  PRIMARY KEY (user_id, usage_date)
);

CREATE TABLE IF NOT EXISTS summaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  category TEXT NOT NULL CHECK (category IN ('Brand', 'Industry', 'Competition', 'General')),
  brand_name TEXT NOT NULL DEFAULT '',
  sector TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  prompt TEXT NOT NULL,
  date_range TEXT NOT NULL DEFAULT '7 days',
  lede TEXT NOT NULL,
  short_version TEXT NOT NULL,
  key_points JSONB NOT NULL DEFAULT '[]'::jsonb,
  why_it_matters TEXT NOT NULL,
  read_time TEXT NOT NULL DEFAULT '3 min read',
  competitors JSONB NOT NULL DEFAULT '[]'::jsonb,
  attachment_filenames JSONB NOT NULL DEFAULT '[]'::jsonb,
  used_note_titles JSONB NOT NULL DEFAULT '[]'::jsonb,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '2 years')
);

CREATE INDEX IF NOT EXISTS idx_summaries_user_active
  ON summaries (user_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_summaries_user_deleted
  ON summaries (user_id, deleted_at DESC)
  WHERE deleted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_summaries_expires_at ON summaries (expires_at);

CREATE TABLE IF NOT EXISTS notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  category TEXT NOT NULL CHECK (category IN ('Brand', 'Industry', 'Competition', 'General')),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notes_user_cat
  ON notes (user_id, category, updated_at DESC);

ALTER TABLE daily_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
