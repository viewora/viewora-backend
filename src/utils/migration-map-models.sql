-- Migration: 3D floor maps (GLB / glTF models with scene markers)
-- Run in Supabase Dashboard > SQL Editor > New query. Rollback: migration-map-models.down.sql
--
-- Additive: one new table, no change to any existing table.
--
-- One row per uploaded model ("version"). Replacing a model inserts a new row
-- (version + 1) that starts with a copy of the previous doc, so markers are
-- kept and older versions can be reopened. Only one row per space is active.
--
-- `doc` holds the editable state (schema_version, transform, camera presets,
-- floors, markers). Marker positions are in the model's own local coordinates,
-- so camera moves and transform changes never move them. The backend validates
-- doc with zod (MapDoc in src/routes/mapModels.ts) and saves it with an
-- optimistic `revision` check, so two tabs can't overwrite each other silently.

CREATE TABLE IF NOT EXISTS map_models (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  -- uploading → (finalize) → ready | failed
  status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'ready', 'failed')),
  is_active BOOLEAN NOT NULL DEFAULT false,
  format TEXT NOT NULL CHECK (format IN ('glb', 'gltf')),
  -- R2 folder holding every file of this version; main = the .glb/.gltf entry file.
  storage_prefix TEXT NOT NULL,
  main_file TEXT NOT NULL,
  model_url TEXT,
  preview_url TEXT,
  file_names TEXT[] NOT NULL DEFAULT '{}',
  total_bytes BIGINT NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  -- Facts found by the server-side check: triangle estimate, extensions, counts.
  stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  doc JSONB NOT NULL DEFAULT '{"schema_version":1}'::jsonb,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (space_id, version)
);

CREATE INDEX IF NOT EXISTS map_models_space_idx ON map_models (space_id, version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS map_models_one_active ON map_models (space_id) WHERE is_active;

-- Only the backend (service key) reads/writes this table.
ALTER TABLE map_models ENABLE ROW LEVEL SECURITY;
