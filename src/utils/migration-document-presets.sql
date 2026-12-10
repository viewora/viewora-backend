-- Saved services and notes for the document maker's dropdowns.
-- Run after migration-documents-typed.sql. Adds one new table.
-- Rollback: migration-document-presets.down.sql

BEGIN;
CREATE TABLE IF NOT EXISTS public.qe_document_presets (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        TEXT        NOT NULL CHECK (kind IN ('service', 'note')),
  label       TEXT        NOT NULL CHECK (length(label) BETWEEN 1 AND 600),
  unit_price  INTEGER CHECK (unit_price >= 0),            -- services only: whole KES, optional
  active      BOOLEAN     NOT NULL DEFAULT true,
  created_by  UUID REFERENCES public.qe_staff(user_id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS qe_document_presets_label ON public.qe_document_presets (kind, lower(label)) WHERE active;
ALTER TABLE public.qe_document_presets ENABLE ROW LEVEL SECURITY;
COMMIT;
