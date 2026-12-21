-- Rollback for migration-map-models.sql. Model files in R2 (map_model/ folders)
-- are not removed by this; delete them from the bucket if you want the space back.
DROP INDEX IF EXISTS map_models_one_active;
DROP INDEX IF EXISTS map_models_space_idx;
DROP TABLE IF EXISTS map_models;
