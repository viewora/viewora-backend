-- Migration: viewer options the owner sets in the editor's Tour Settings.
-- Run in Supabase Dashboard > SQL Editor > New query. Rollback: migration-viewer-options.down.sql
--
-- Purely additive. NULL = defaults (every existing tour looks exactly the same).
--
-- Shape (validated by PATCH /spaces/:id/settings, see viewerOptionsSchema in utils/viewerOptions.ts):
--   { "dock": "open" | "closed",     -- scene dock open or folded when a visitor opens the tour
--     "start_scene_id": "<uuid>" }    -- the scene the tour opens on (absent: the first scene)
--
-- get_tour_data() is NOT changed: routes/public.ts reads this column fresh on
-- every request (like nadir_cover), and skips it while the column is missing.

ALTER TABLE property_360_settings
  ADD COLUMN IF NOT EXISTS viewer_options JSONB;
