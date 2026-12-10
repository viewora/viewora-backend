-- Typed documents: quotes, invoices and receipts filled in by hand, with or
-- without a capture job. Run after migration-documents.sql.
-- Adds columns and a function; existing documents are unchanged.
-- Rollback: migration-documents-typed.down.sql

BEGIN;

ALTER TABLE public.qe_documents ALTER COLUMN job_id DROP NOT NULL;
ALTER TABLE public.qe_documents
  ADD COLUMN IF NOT EXISTS source              TEXT NOT NULL DEFAULT 'job' CHECK (source IN ('job', 'typed')),
  ADD COLUMN IF NOT EXISTS client              JSONB,      -- typed only: name, organisation, phone, email, address
  ADD COLUMN IF NOT EXISTS items               JSONB,      -- typed only: [{description, quantity, unitPrice}]
  ADD COLUMN IF NOT EXISTS subtotal            INTEGER CHECK (subtotal >= 0),
  ADD COLUMN IF NOT EXISTS vat_bp              INTEGER CHECK (vat_bp BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS vat_amount          INTEGER CHECK (vat_amount >= 0),
  ADD COLUMN IF NOT EXISTS valid_until         DATE,
  ADD COLUMN IF NOT EXISTS paid_on             DATE,
  ADD COLUMN IF NOT EXISTS pay_method          TEXT,
  ADD COLUMN IF NOT EXISTS pay_reference       TEXT,
  ADD COLUMN IF NOT EXISTS paid_for            TEXT,
  ADD COLUMN IF NOT EXISTS client_forgotten_at TIMESTAMPTZ;

ALTER TABLE public.qe_documents DROP CONSTRAINT IF EXISTS qe_documents_kind_check;
ALTER TABLE public.qe_documents ADD CONSTRAINT qe_documents_kind_check CHECK (kind IN ('quote', 'invoice', 'receipt'));
ALTER TABLE public.qe_documents DROP CONSTRAINT IF EXISTS qe_documents_job_needed;
ALTER TABLE public.qe_documents ADD CONSTRAINT qe_documents_job_needed CHECK (source = 'typed' OR job_id IS NOT NULL);
ALTER TABLE public.qe_documents DROP CONSTRAINT IF EXISTS qe_documents_quote_typed;
ALTER TABLE public.qe_documents ADD CONSTRAINT qe_documents_quote_typed CHECK (kind <> 'quote' OR source = 'typed');

ALTER TABLE public.qe_document_templates DROP CONSTRAINT IF EXISTS qe_document_templates_kind_check;
ALTER TABLE public.qe_document_templates ADD CONSTRAINT qe_document_templates_kind_check CHECK (kind IN ('quote', 'invoice', 'receipt'));
INSERT INTO public.qe_document_templates (kind, title, intro, terms) VALUES
  ('quote', 'Quote', 'Thank you for your interest. Here is our quote.', 'Prices are valid until the date shown.')
ON CONFLICT (kind) DO NOTHING;

CREATE OR REPLACE FUNCTION public.qe_issue_typed_document(
  p_kind TEXT, p_company UUID, p_client JSONB, p_items JSONB, p_subtotal INTEGER, p_vat_bp INTEGER,
  p_vat_amount INTEGER, p_amount INTEGER, p_currency TEXT, p_due DATE, p_valid DATE, p_paid_on DATE,
  p_method TEXT, p_reference TEXT, p_paid_for TEXT, p_note TEXT, p_actor UUID
) RETURNS public.qe_documents
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_n INTEGER;
  v_row public.qe_documents;
BEGIN
  INSERT INTO qe_document_counters (kind, next) VALUES (p_kind, 1) ON CONFLICT (kind) DO NOTHING;
  UPDATE qe_document_counters SET next = next + 1 WHERE kind = p_kind RETURNING next - 1 INTO v_n;
  INSERT INTO qe_documents (kind, source, number, company_id, client, items, subtotal, vat_bp, vat_amount, amount, currency,
                            due_date, valid_until, paid_on, pay_method, pay_reference, paid_for, note, created_by)
  VALUES (p_kind, 'typed',
          CASE p_kind WHEN 'quote' THEN 'QUO-' WHEN 'invoice' THEN 'INV-' ELSE 'RCT-' END || lpad(v_n::text, 4, '0'),
          p_company, p_client, p_items, p_subtotal, p_vat_bp, p_vat_amount, p_amount, p_currency,
          p_due, p_valid, p_paid_on, p_method, p_reference, p_paid_for, p_note, p_actor)
  RETURNING * INTO v_row;
  RETURN v_row;
END $$;
REVOKE ALL ON FUNCTION public.qe_issue_typed_document(TEXT, UUID, JSONB, JSONB, INTEGER, INTEGER, INTEGER, INTEGER, TEXT, DATE, DATE, DATE, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;

COMMIT;
