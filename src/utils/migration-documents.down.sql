-- Undo migration-documents.sql. Deletes every invoice and receipt made in the admin
-- (not payments, jobs or eTIMS rows). Export what you need first.
BEGIN;
DROP FUNCTION IF EXISTS public.qe_issue_document(TEXT, UUID, UUID, UUID, TEXT, INTEGER, TEXT, DATE, TEXT, UUID);
DROP TABLE IF EXISTS public.qe_documents;
DROP TABLE IF EXISTS public.qe_document_counters;
DROP TABLE IF EXISTS public.qe_document_templates;
DROP TABLE IF EXISTS public.qe_companies;
COMMIT;
