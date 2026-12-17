ALTER TABLE summaries
  ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'research'
    CHECK (mode IN ('research', 'link_brief')),
  ADD COLUMN IF NOT EXISTS link_brief_items JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE generation_sessions
  ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'research'
    CHECK (mode IN ('research', 'link_brief')),
  ADD COLUMN IF NOT EXISTS link_brief_items JSONB NOT NULL DEFAULT '[]'::jsonb;
