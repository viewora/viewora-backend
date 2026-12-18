-- Single-image versions of each scene, for the low-draw viewer (utils/panoAssets.ts).
-- Holds { v, tiles, preview: {url,width,height,bytes,format}, base: {...} }.
-- `tiles` is the tile_manifest_url they were built from; viewers must ignore the
-- value when it no longer matches the scene's tile_manifest_url (an edit or re-tile
-- happened since). NULL = not made yet: the viewer keeps using tiles as today.
--
-- Safe to run any time: nothing reads this column yet. Run it BEFORE setting
-- PANO_ASSETS=1 on the worker, or the worker's scene update would name a column
-- that does not exist.
ALTER TABLE scenes
  ADD COLUMN IF NOT EXISTS pano_assets JSONB;

COMMENT ON COLUMN scenes.pano_assets IS
  'Single-image preview + 4096 base for the low-draw viewer; valid only while .tiles = tile_manifest_url';
