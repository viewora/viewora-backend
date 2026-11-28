-- Phase 1: private, review-only analysis for 360° scenes.
-- No public API reads this table, and analysis never changes a published tour.

CREATE TABLE IF NOT EXISTS scene_map_intelligence (
  scene_id UUID PRIMARY KEY REFERENCES scenes(id) ON DELETE CASCADE,
  space_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'ready', 'failed')),
  run_id UUID NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'accepted', 'rejected')),
  analysis JSONB,
  model_version TEXT,
  error_message TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT scene_map_intelligence_ready_has_analysis CHECK (status <> 'ready' OR analysis IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS scene_map_intelligence_space_idx
  ON scene_map_intelligence (space_id, updated_at DESC);
