-- Migration: a fingerprint of the photo each scene was made from.
-- Run in Supabase Dashboard > SQL Editor > New query. Rollback: migration-scene-source-hash.down.sql
--
-- Purely additive. source_hash is the SHA-256 (hex) of the file the owner
-- picked, worked out in their browser before upload. Uploading the same
-- folder again then skips the photos that are already scenes in that tour
-- (GET /spaces/:spaceId/scenes/fingerprints). NULL for scenes made before
-- this: those are matched by name and file size instead.

ALTER TABLE scenes
  ADD COLUMN IF NOT EXISTS source_hash TEXT;

CREATE INDEX IF NOT EXISTS scenes_space_source_hash_idx
  ON scenes (space_id, source_hash)
  WHERE source_hash IS NOT NULL;
