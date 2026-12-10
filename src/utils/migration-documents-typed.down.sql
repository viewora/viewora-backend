-- Undo migration-documents-typed.sql. Deletes every typed document (quotes,
-- and invoices and receipts filled in by hand); job documents are kept.

BEGIN;
DROP FUNCTION IF EXISTS public.qe_issue_typed_document(TEXT, UUID, JSONB, JSONB, INTEGER, INTEGER, INTEGER, INTEGER, TEXT, DATE, DATE, DATE, TEXT, TEXT, TEXT, TEXT, UUID);
DELETE FROM public.qe_documents WHERE source = 'typed';
DELETE FROM public.qe_document_counters WHERE kind = 'quote';
DELETE FROM public.qe_document_templates WHERE kind = 'quote';
ALTER TABLE public.qe_document_templates DROP CONSTRAINT IF EXISTS qe_document_templates_kind_check;
ALTER TABLE public.qe_document_templates ADD CONSTRAINT qe_document_templates_kind_check CHECK (kind IN ('invoice', 'receipt'));
ALTER TABLE public.qe_documents DROP CONSTRAINT IF EXISTS qe_documents_quote_typed;
ALTER TABLE public.qe_documents DROP CONSTRAINT IF EXISTS qe_documents_job_needed;
ALTER TABLE public.qe_documents DROP CONSTRAINT IF EXISTS qe_documents_kind_check;
ALTER TABLE public.qe_documents ADD CONSTRAINT qe_documents_kind_check CHECK (kind IN ('invoice', 'receipt'));
ALTER TABLE public.qe_documents
  DROP COLUMN IF EXISTS source, DROP COLUMN IF EXISTS client, DROP COLUMN IF EXISTS items,
  DROP COLUMN IF EXISTS subtotal, DROP COLUMN IF EXISTS vat_bp, DROP COLUMN IF EXISTS vat_amount,
  DROP COLUMN IF EXISTS valid_until, DROP COLUMN IF EXISTS paid_on, DROP COLUMN IF EXISTS pay_method,
  DROP COLUMN IF EXISTS pay_reference, DROP COLUMN IF EXISTS paid_for, DROP COLUMN IF EXISTS client_forgotten_at;
ALTER TABLE public.qe_documents ALTER COLUMN job_id SET NOT NULL;
COMMIT;
