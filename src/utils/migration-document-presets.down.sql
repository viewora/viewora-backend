-- Undo migration-document-presets.sql: deletes every saved service and note.
BEGIN;
DROP TABLE IF EXISTS public.qe_document_presets;
COMMIT;
