-- Documents: company profiles, editable document wording, and numbered
-- invoices and receipts made from capture jobs and their recorded payments.
-- Run after the quote-engine migrations (001-005). Adds new tables only.
-- Rollback: migration-documents.down.sql

BEGIN;

-- Who a document is from. Only the name is required; empty fields are left off the PDF.
CREATE TABLE IF NOT EXISTS public.qe_companies (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name             TEXT        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  logo_data        TEXT,                        -- base64 PNG or JPEG, at most ~300 KB
  logo_mime        TEXT CHECK (logo_mime IN ('image/png', 'image/jpeg')),
  address          TEXT,
  phone            TEXT,
  email            TEXT,
  website          TEXT,
  kra_pin          TEXT,
  payment_details  TEXT,                        -- e.g. M-Pesa paybill and account, bank details
  footer           TEXT,
  is_default       BOOLEAN     NOT NULL DEFAULT false,
  active           BOOLEAN     NOT NULL DEFAULT true,
  updated_by       UUID REFERENCES public.qe_staff(user_id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS qe_companies_one_default ON public.qe_companies (is_default) WHERE is_default;
ALTER TABLE public.qe_companies ENABLE ROW LEVEL SECURITY;

INSERT INTO public.qe_companies (name, is_default)
SELECT 'Viewora', true WHERE NOT EXISTS (SELECT 1 FROM public.qe_companies);

-- The wording on each kind of document, edited by admins
CREATE TABLE IF NOT EXISTS public.qe_document_templates (
  kind        TEXT PRIMARY KEY CHECK (kind IN ('invoice', 'receipt')),
  title       TEXT        NOT NULL,
  intro       TEXT,
  terms       TEXT,
  updated_by  UUID REFERENCES public.qe_staff(user_id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.qe_document_templates ENABLE ROW LEVEL SECURITY;
INSERT INTO public.qe_document_templates (kind, title, intro, terms) VALUES
  ('invoice', 'Invoice', 'Thank you for choosing us. Here is what is due for your virtual tour.',
   'Please pay by the due date using the details below. Quote the invoice number as the reference.'),
  ('receipt', 'Receipt', 'Thank you. We have received your payment.', NULL)
ON CONFLICT (kind) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.qe_document_counters (
  kind  TEXT PRIMARY KEY,
  next  INTEGER NOT NULL DEFAULT 1
);
ALTER TABLE public.qe_document_counters ENABLE ROW LEVEL SECURITY;

-- Client details are read from the job's lead when the PDF is made, so deleting
-- a person's details also clears them from their documents.
CREATE TABLE IF NOT EXISTS public.qe_documents (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         TEXT        NOT NULL CHECK (kind IN ('invoice', 'receipt')),
  number       TEXT        NOT NULL UNIQUE,
  company_id   UUID        NOT NULL REFERENCES public.qe_companies(id),
  job_id       UUID        NOT NULL REFERENCES public.qe_jobs(id) ON DELETE CASCADE,
  payment_id   UUID REFERENCES public.qe_payments(id),
  part         TEXT CHECK (part IN ('deposit', 'balance', 'full')),   -- invoices only
  amount       INTEGER     NOT NULL CHECK (amount >= 0),               -- whole KES or USD cents
  currency     TEXT        NOT NULL,
  due_date     DATE,
  note         TEXT,
  status       TEXT        NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'void')),
  void_reason  TEXT,
  created_by   UUID REFERENCES public.qe_staff(user_id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  voided_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS qe_documents_job ON public.qe_documents (job_id);
CREATE INDEX IF NOT EXISTS qe_documents_created ON public.qe_documents (created_at DESC);
-- One receipt per payment
CREATE UNIQUE INDEX IF NOT EXISTS qe_documents_one_receipt ON public.qe_documents (payment_id) WHERE kind = 'receipt' AND status = 'issued';
ALTER TABLE public.qe_documents ENABLE ROW LEVEL SECURITY;

-- Number and save in one transaction: no gaps, no duplicates
CREATE OR REPLACE FUNCTION public.qe_issue_document(
  p_kind TEXT, p_company UUID, p_job UUID, p_payment UUID, p_part TEXT,
  p_amount INTEGER, p_currency TEXT, p_due DATE, p_note TEXT, p_actor UUID
) RETURNS public.qe_documents
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_n INTEGER;
  v_row public.qe_documents;
BEGIN
  INSERT INTO qe_document_counters (kind, next) VALUES (p_kind, 1) ON CONFLICT (kind) DO NOTHING;
  UPDATE qe_document_counters SET next = next + 1 WHERE kind = p_kind RETURNING next - 1 INTO v_n;
  INSERT INTO qe_documents (kind, number, company_id, job_id, payment_id, part, amount, currency, due_date, note, created_by)
  VALUES (p_kind, CASE p_kind WHEN 'invoice' THEN 'INV-' ELSE 'RCT-' END || lpad(v_n::text, 4, '0'),
          p_company, p_job, p_payment, p_part, p_amount, p_currency, p_due, p_note, p_actor)
  RETURNING * INTO v_row;
  RETURN v_row;
END $$;
REVOKE ALL ON FUNCTION public.qe_issue_document(TEXT, UUID, UUID, UUID, TEXT, INTEGER, TEXT, DATE, TEXT, UUID) FROM PUBLIC, anon, authenticated;

COMMIT;
