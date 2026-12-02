-- Rollback of migration-viewer-options.sql. Tours go back to the default dock (open).
ALTER TABLE property_360_settings
  DROP COLUMN IF EXISTS viewer_options;
