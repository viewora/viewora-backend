-- Rollback of migration-scene-source-hash.sql. Re-uploads then add every photo again.
DROP INDEX IF EXISTS scenes_space_source_hash_idx;
ALTER TABLE scenes
  DROP COLUMN IF EXISTS source_hash;
