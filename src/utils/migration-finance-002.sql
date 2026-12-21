-- Finance, migration 002: what people do with the ledger.
-- Accounts, rates and settings; projects; expenses with approvals; client
-- receipts matched to invoices, credit notes and refunds; transfers; bringing
-- in quote-engine payments and invoices; and the read functions the admin uses.
-- Run after migration-finance-001.sql. Rollback: migration-finance-002.down.sql
--
-- Existing tables are only READ (qe_jobs, qe_payments, qe_documents, qe_leads,
-- qe_quotes, qe_quote_requests, qe_quote_options, qe_job_costs). Nothing here
-- changes them. New tables reference them without ON DELETE CASCADE.

BEGIN;

-- ── Expenses ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.fin_expenses (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number             TEXT    NOT NULL UNIQUE,                          -- EXP-0001
  title              TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  description        TEXT,
  category_id        UUID    NOT NULL REFERENCES public.fin_accounts(id),
  vendor             TEXT,
  amount             BIGINT  NOT NULL CHECK (amount > 0),              -- expense currency, tax included
  currency           TEXT    NOT NULL REFERENCES public.fin_currencies(code),
  tax_amount         BIGINT  NOT NULL DEFAULT 0 CHECK (tax_amount >= 0 AND tax_amount <= amount),
  tax_note           TEXT,
  incurred_on        DATE    NOT NULL,
  due_on             DATE,
  -- account: paid from a company money account; bill: to pay the supplier later;
  -- personal: someone paid with their own money and is owed it back
  funding            TEXT    NOT NULL CHECK (funding IN ('account', 'bill', 'personal')),
  account_id         UUID REFERENCES public.fin_accounts(id),
  paid_amount        BIGINT CHECK (paid_amount IS NULL OR paid_amount > 0),   -- in the account's currency, when it differs
  paid_by_user       UUID,
  paid_by_name       TEXT,
  department         TEXT,
  reference          TEXT,
  status             TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'void')),
  round              INTEGER NOT NULL DEFAULT 1,
  settled            BOOLEAN NOT NULL DEFAULT false,                   -- the money has left the company for it
  settled_on         DATE,
  settled_account_id UUID REFERENCES public.fin_accounts(id),
  settled_amount     BIGINT,
  settled_reference  TEXT,
  reporting_amount   BIGINT,                                           -- fixed when approved
  fx_rate            NUMERIC(24, 10),
  journal_id         UUID REFERENCES public.fin_journal(id),
  settle_journal_id  UUID REFERENCES public.fin_journal(id),
  void_reason        TEXT,
  voided_at          TIMESTAMPTZ,
  rejected_reason    TEXT,
  notes              TEXT,
  submitted_at       TIMESTAMPTZ,
  approved_at        TIMESTAMPTZ,
  created_by         UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (funding <> 'account' OR account_id IS NOT NULL),
  CHECK (funding <> 'personal' OR paid_by_user IS NOT NULL OR paid_by_name IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS fin_expenses_status ON public.fin_expenses (status, incurred_on DESC);
CREATE INDEX IF NOT EXISTS fin_expenses_creator ON public.fin_expenses (created_by);
ALTER TABLE public.fin_expenses ENABLE ROW LEVEL SECURITY;

-- One expense split across projects or departments. The parts add up to the expense.
CREATE TABLE IF NOT EXISTS public.fin_expense_allocations (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id  UUID     NOT NULL REFERENCES public.fin_expenses(id),
  line_no     SMALLINT NOT NULL,
  project_id  UUID REFERENCES public.fin_projects(id),
  department  TEXT,
  amount      BIGINT   NOT NULL CHECK (amount > 0),
  UNIQUE (expense_id, line_no)
);
CREATE INDEX IF NOT EXISTS fin_expense_alloc_project ON public.fin_expense_allocations (project_id);
ALTER TABLE public.fin_expense_allocations ENABLE ROW LEVEL SECURITY;

-- ── Receivables ──────────────────────────────────────────────────────────
-- An invoice from Documents (qe_documents, kind invoice) once it is in the ledger
CREATE TABLE IF NOT EXISTS public.fin_invoice_posts (
  document_id         UUID PRIMARY KEY REFERENCES public.qe_documents(id),
  number              TEXT    NOT NULL,
  project_id          UUID REFERENCES public.fin_projects(id),
  client_name         TEXT,
  amount              BIGINT  NOT NULL CHECK (amount > 0),
  currency            TEXT    NOT NULL REFERENCES public.fin_currencies(code),
  net                 BIGINT  NOT NULL,
  vat                 BIGINT  NOT NULL DEFAULT 0,
  reporting           BIGINT  NOT NULL,                  -- what the receivable was recorded at
  revenue_account_id  UUID    NOT NULL REFERENCES public.fin_accounts(id),
  issued_on           DATE    NOT NULL,
  due_on              DATE,
  journal_id          UUID    NOT NULL REFERENCES public.fin_journal(id),
  void_journal_id     UUID REFERENCES public.fin_journal(id),
  posted_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fin_invoice_posts_project ON public.fin_invoice_posts (project_id);
ALTER TABLE public.fin_invoice_posts ENABLE ROW LEVEL SECURITY;

-- Money received from a client. It is held (2300) until matched to invoices.
CREATE TABLE IF NOT EXISTS public.fin_receipts (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number           TEXT    NOT NULL UNIQUE,                  -- PAY-0001
  received_on      DATE    NOT NULL,
  amount           BIGINT  NOT NULL CHECK (amount > 0),
  currency         TEXT    NOT NULL REFERENCES public.fin_currencies(code),
  account_id       UUID    NOT NULL REFERENCES public.fin_accounts(id),
  method           TEXT    NOT NULL CHECK (method IN ('mpesa', 'bank', 'cash', 'card', 'paystack', 'cheque', 'other')),
  reference        TEXT,
  payer_name       TEXT,
  project_id       UUID REFERENCES public.fin_projects(id),
  qe_payment_id    UUID UNIQUE REFERENCES public.qe_payments(id),   -- brought in from the quote engine
  note             TEXT,
  reporting        BIGINT  NOT NULL,
  journal_id       UUID    NOT NULL REFERENCES public.fin_journal(id),
  status           TEXT    NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'void')),
  void_journal_id  UUID REFERENCES public.fin_journal(id),
  void_reason      TEXT,
  created_by       UUID,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fin_receipts_project ON public.fin_receipts (project_id);
CREATE INDEX IF NOT EXISTS fin_receipts_reference ON public.fin_receipts (account_id, lower(reference));
ALTER TABLE public.fin_receipts ENABLE ROW LEVEL SECURITY;

-- Part of a receipt applied to an invoice. One payment can cover many invoices,
-- and many payments one invoice.
CREATE TABLE IF NOT EXISTS public.fin_allocations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id          UUID   NOT NULL REFERENCES public.fin_receipts(id),
  document_id         UUID   NOT NULL REFERENCES public.fin_invoice_posts(document_id),
  amount              BIGINT NOT NULL CHECK (amount > 0),
  receipt_reporting   BIGINT NOT NULL,
  invoice_reporting   BIGINT NOT NULL,
  journal_id          UUID   NOT NULL REFERENCES public.fin_journal(id),
  reversed_at         TIMESTAMPTZ,
  reverse_journal_id  UUID REFERENCES public.fin_journal(id),
  reverse_reason      TEXT,
  created_by          UUID,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fin_allocations_receipt ON public.fin_allocations (receipt_id);
CREATE INDEX IF NOT EXISTS fin_allocations_document ON public.fin_allocations (document_id);
ALTER TABLE public.fin_allocations ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.fin_credit_notes (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number       TEXT   NOT NULL UNIQUE,                     -- CN-0001
  document_id  UUID   NOT NULL REFERENCES public.fin_invoice_posts(document_id),
  amount       BIGINT NOT NULL CHECK (amount > 0),
  vat          BIGINT NOT NULL DEFAULT 0,
  reporting    BIGINT NOT NULL,
  reason       TEXT   NOT NULL,
  issued_on    DATE   NOT NULL,
  journal_id   UUID   NOT NULL REFERENCES public.fin_journal(id),
  created_by   UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fin_credit_notes_document ON public.fin_credit_notes (document_id);
ALTER TABLE public.fin_credit_notes ENABLE ROW LEVEL SECURITY;

-- Client money paid back (from what is held, not yet matched to an invoice)
CREATE TABLE IF NOT EXISTS public.fin_refunds (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number       TEXT   NOT NULL UNIQUE,                     -- RF-0001
  receipt_id   UUID   NOT NULL REFERENCES public.fin_receipts(id),
  amount       BIGINT NOT NULL CHECK (amount > 0),
  account_id   UUID   NOT NULL REFERENCES public.fin_accounts(id),
  refunded_on  DATE   NOT NULL,
  reference    TEXT,
  reason       TEXT   NOT NULL,
  reporting    BIGINT NOT NULL,                            -- of the held money released
  journal_id   UUID   NOT NULL REFERENCES public.fin_journal(id),
  created_by   UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fin_refunds_receipt ON public.fin_refunds (receipt_id);
ALTER TABLE public.fin_refunds ENABLE ROW LEVEL SECURITY;

-- ── Small helpers ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_today() RETURNS DATE
LANGUAGE sql STABLE AS $$ SELECT (now() AT TIME ZONE 'Africa/Nairobi')::date $$;

-- An entry date in an open month: the date itself, or today when its month is locked
CREATE OR REPLACE FUNCTION public.fin_open_date(p_date DATE) RETURNS DATE
LANGUAGE sql STABLE AS $$ SELECT CASE WHEN fin_month_locked(p_date) THEN fin_today() ELSE p_date END $$;

CREATE OR REPLACE FUNCTION public.fin_req_text(p JSONB, p_key TEXT, p_min INTEGER DEFAULT 1, p_max INTEGER DEFAULT 300) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v TEXT := nullif(trim(p ->> p_key), '');
BEGIN
  IF v IS NULL OR length(v) < p_min THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = CASE WHEN p_min > 1 THEN format('%s needs at least %s characters', p_key, p_min) ELSE p_key || ' is required' END;
  END IF;
  IF length(v) > p_max THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('%s is longer than %s characters', p_key, p_max); END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION public.fin_req_date(p JSONB, p_key TEXT) RETURNS DATE
LANGUAGE plpgsql STABLE AS $$
DECLARE v DATE;
BEGIN
  BEGIN v := (p ->> p_key)::date; EXCEPTION WHEN others THEN v := NULL; END;
  IF v IS NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = p_key || ' must be a date'; END IF;
  IF v > fin_today() + 1 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = p_key || ' cannot be in the future'; END IF;
  RETURN v;
END $$;

-- Signed balance in reporting units as at a date: assets and expenses debit-positive,
-- the rest credit-positive. NULL date = everything.
CREATE OR REPLACE FUNCTION public.fin_balance(p_account UUID, p_to DATE DEFAULT NULL) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(CASE WHEN a.type IN ('asset', 'expense') THEN l.debit - l.credit ELSE l.credit - l.debit END), 0)::bigint
  FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id JOIN fin_accounts a ON a.id = l.account_id
  WHERE l.account_id = p_account AND (p_to IS NULL OR j.entry_date <= p_to)
$$;

-- A money account's balance in its own currency
CREATE OR REPLACE FUNCTION public.fin_native_balance(p_account UUID, p_to DATE DEFAULT NULL) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(CASE WHEN l.side = 'D' THEN l.amount ELSE -l.amount END), 0)::bigint
  FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id
  WHERE l.account_id = p_account AND (p_to IS NULL OR j.entry_date <= p_to)
$$;

-- Throws unless the person may move money in or out of this account
CREATE OR REPLACE FUNCTION public.fin_check_money_account(p_account UUID, p_actor UUID) RETURNS public.fin_accounts
LANGUAGE plpgsql STABLE AS $$
DECLARE v fin_accounts;
BEGIN
  SELECT * INTO v FROM fin_accounts WHERE id = p_account;
  IF NOT FOUND OR NOT v.is_money THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick a money account (bank, M-Pesa, cash or Paystack)'; END IF;
  IF v.status <> 'active' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = v.name || ' is archived'; END IF;
  IF EXISTS (SELECT 1 FROM fin_account_access WHERE account_id = p_account)
     AND NOT EXISTS (SELECT 1 FROM fin_account_access WHERE account_id = p_account AND user_id = p_actor) THEN
    RAISE EXCEPTION 'fin:forbidden' USING DETAIL = 'you are not on the list of people who may record money for ' || v.name;
  END IF;
  RETURN v;
END $$;

-- Splits a reporting total across parts in proportion, so the parts add up exactly
CREATE OR REPLACE FUNCTION public.fin_share(p_total_rep BIGINT, p_total BIGINT, p_before BIGINT, p_part BIGINT) RETURNS BIGINT
LANGUAGE sql IMMUTABLE AS $$
  SELECT (round((p_before + p_part)::numeric * p_total_rep / p_total) - round(p_before::numeric * p_total_rep / p_total))::bigint
$$;

-- The rate a set of reporting units implies for an amount (for storing on lines)
CREATE OR REPLACE FUNCTION public.fin_implied_rate(p_rep BIGINT, p_amount BIGINT, p_currency TEXT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_amount = 0 THEN 1 ELSE round(
    (p_rep::numeric / (10::numeric ^ (SELECT exponent FROM fin_currencies WHERE code = fin_reporting_currency())))
    / (p_amount::numeric / (10::numeric ^ (SELECT exponent FROM fin_currencies WHERE code = p_currency))), 10) END
$$;

-- What one amount is worth in reporting units on a date (throws when no rate is set)
CREATE OR REPLACE FUNCTION public.fin_rep_on(p_amount BIGINT, p_currency TEXT, p_date DATE) RETURNS BIGINT
LANGUAGE plpgsql STABLE AS $$
DECLARE v_r fin_fx_rates;
BEGIN
  IF p_currency = fin_reporting_currency() THEN RETURN p_amount; END IF;
  v_r := fin_rate_on(p_currency, p_date);
  IF v_r.id IS NULL THEN
    RAISE EXCEPTION 'fin:no_rate' USING DETAIL = format('no %s rate on or before %s: add one in Settings', p_currency, p_date);
  END IF;
  RETURN fin_to_reporting(p_amount, p_currency, v_r.rate);
END $$;

CREATE OR REPLACE FUNCTION public.fin_je(p_seq BIGINT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$ SELECT 'JE-' || lpad(p_seq::text, 6, '0') $$;

-- ── Settings, rates and accounts ─────────────────────────────────────────
-- p: { selfApproveLimit?, secondApprovalOver?, channelAccounts?, lowCashAlert?, syncFrom?, reason? }
CREATE OR REPLACE FUNCTION public.fin_settings_update(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_old fin_settings; v_new fin_settings; v_k TEXT;
BEGIN
  SELECT * INTO v_old FROM fin_settings WHERE id FOR UPDATE;
  IF p ? 'channelAccounts' THEN
    IF jsonb_typeof(p -> 'channelAccounts') <> 'object' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'channelAccounts must be an object'; END IF;
    FOR v_k IN SELECT jsonb_object_keys(p -> 'channelAccounts') LOOP
      IF NOT EXISTS (SELECT 1 FROM fin_accounts WHERE id = (p -> 'channelAccounts' ->> v_k)::uuid AND is_money) THEN
        RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'channel ' || v_k || ' must point at a money account';
      END IF;
    END LOOP;
  END IF;
  UPDATE fin_settings SET
    self_approve_limit = CASE WHEN p ? 'selfApproveLimit' THEN fin_money(p, 'selfApproveLimit', true) ELSE self_approve_limit END,
    second_approval_over = CASE WHEN p ? 'secondApprovalOver' THEN
      CASE WHEN jsonb_typeof(p -> 'secondApprovalOver') = 'null' THEN NULL ELSE fin_money(p, 'secondApprovalOver', true) END
      ELSE second_approval_over END,
    channel_accounts = CASE WHEN p ? 'channelAccounts' THEN p -> 'channelAccounts' ELSE channel_accounts END,
    low_cash_alert = CASE WHEN p ? 'lowCashAlert' THEN
      CASE WHEN jsonb_typeof(p -> 'lowCashAlert') = 'null' THEN NULL ELSE fin_money(p, 'lowCashAlert', true) END
      ELSE low_cash_alert END,
    sync_from = CASE WHEN p ? 'syncFrom' THEN nullif(p ->> 'syncFrom', '')::date ELSE sync_from END,
    version = version + 1, updated_by = p_actor, updated_at = now()
  WHERE id RETURNING * INTO v_new;
  INSERT INTO fin_settings_history (version, settings, reason, changed_by) VALUES (v_new.version, to_jsonb(v_new), nullif(trim(p ->> 'reason'), ''), p_actor);
  PERFORM fin_audit(p_actor, 'settings_update', 'settings', 'finance', to_jsonb(v_old), to_jsonb(v_new), nullif(trim(p ->> 'reason'), ''));
  RETURN to_jsonb(v_new);
END $$;

-- p: { currency, date, rate, source, note? }
CREATE OR REPLACE FUNCTION public.fin_rate_add(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_fx_rates; v_rate NUMERIC;
BEGIN
  IF p ->> 'currency' = fin_reporting_currency() THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'the reporting currency has no rate'; END IF;
  IF NOT EXISTS (SELECT 1 FROM fin_currencies WHERE code = p ->> 'currency' AND active) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'unknown currency';
  END IF;
  BEGIN v_rate := (p ->> 'rate')::numeric; EXCEPTION WHEN others THEN v_rate := NULL; END;
  IF v_rate IS NULL OR v_rate <= 0 OR v_rate > 1000000 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'rate must be a positive number'; END IF;
  INSERT INTO fin_fx_rates (currency, rate_date, rate, source, note, created_by)
  VALUES (p ->> 'currency', fin_req_date(p, 'date'), v_rate, fin_req_text(p, 'source', 1, 80), nullif(trim(p ->> 'note'), ''), p_actor)
  RETURNING * INTO v;
  PERFORM fin_audit(p_actor, 'rate_add', 'fx_rate', v.id::text, NULL, to_jsonb(v), NULL);
  RETURN to_jsonb(v);
END $$;

CREATE OR REPLACE FUNCTION public.fin_next_code(p_parent UUID) RETURNS TEXT
LANGUAGE plpgsql STABLE AS $$
DECLARE v_parent fin_accounts; v_max INTEGER; v_step INTEGER; v_try INTEGER;
BEGIN
  SELECT * INTO v_parent FROM fin_accounts WHERE id = p_parent;
  SELECT max(code::int) INTO v_max FROM fin_accounts WHERE parent_id = p_parent AND system_key IS DISTINCT FROM 'clearing';
  v_step := CASE WHEN v_parent.system_key = 'g_money' THEN 1 WHEN right(v_parent.code, 2) = '00' THEN 10 ELSE 1 END;
  v_try := coalesce(v_max, v_parent.code::int) + v_step;
  WHILE EXISTS (SELECT 1 FROM fin_accounts WHERE code = v_try::text) LOOP v_try := v_try + 1; END LOOP;
  RETURN v_try::text;
END $$;

-- Opening balance of a money account, once. p: { accountId, amount, date }
CREATE OR REPLACE FUNCTION public.fin_account_opening(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_acc fin_accounts; v_amount BIGINT := fin_money(p, 'amount');
BEGIN
  SELECT * INTO v_acc FROM fin_accounts WHERE id = (p ->> 'accountId')::uuid;
  IF NOT FOUND OR NOT v_acc.is_money THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'opening balances are for money accounts'; END IF;
  RETURN fin_post(jsonb_build_object(
    'date', fin_req_date(p, 'date'), 'kind', 'opening', 'memo', 'Opening balance: ' || v_acc.name,
    'sourceType', 'fin_account', 'sourceId', v_acc.id, 'idempotencyKey', 'opening:' || v_acc.id,
    'lines', jsonb_build_array(
      jsonb_strip_nulls(jsonb_build_object('accountId', v_acc.id, 'side', 'debit', 'amount', v_amount, 'currency', v_acc.currency, 'rate', p -> 'rate')),
      jsonb_strip_nulls(jsonb_build_object('accountId', fin_account_id('opening_equity'), 'side', 'credit', 'amount', v_amount, 'currency', v_acc.currency, 'rate', p -> 'rate')))
  ), p_actor);
END $$;

-- Create (no id) or change (id) an account.
-- Create: { kind: 'money'|'category'|'ledger', name, parentId?, type? (ledger), currency? (money), moneyKind?,
--           institution?, numberHint?, description?, isGroup?, openingBalance?, openingDate? }
-- Change: { id, name?, description?, institution?, numberHint?, status?, parentId? }
CREATE OR REPLACE FUNCTION public.fin_account_save(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_old fin_accounts; v_new fin_accounts; v_parent fin_accounts; v_kind TEXT := p ->> 'kind'; v_type TEXT;
BEGIN
  IF p ? 'id' THEN
    SELECT * INTO v_old FROM fin_accounts WHERE id = (p ->> 'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'account not found'; END IF;
    IF p ->> 'status' = 'archived' AND v_old.status <> 'archived' THEN
      IF v_old.system_key IS NOT NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'the system uses this account; it cannot be archived'; END IF;
      IF fin_balance(v_old.id) <> 0 OR (v_old.is_money AND fin_native_balance(v_old.id) <> 0) THEN
        RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'move the balance out before archiving this account';
      END IF;
      IF v_old.is_group AND EXISTS (SELECT 1 FROM fin_accounts WHERE parent_id = v_old.id AND status = 'active') THEN
        RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'archive the accounts under this heading first';
      END IF;
    END IF;
    IF p ? 'parentId' AND (p ->> 'parentId')::uuid IS DISTINCT FROM v_old.parent_id THEN
      SELECT * INTO v_parent FROM fin_accounts WHERE id = (p ->> 'parentId')::uuid;
      IF NOT FOUND OR NOT v_parent.is_group OR v_parent.type <> v_old.type OR v_old.is_money OR v_old.system_key IS NOT NULL THEN
        RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'an account can only move under a heading of the same type';
      END IF;
    END IF;
    UPDATE fin_accounts SET
      name = CASE WHEN p ? 'name' THEN fin_req_text(p, 'name', 1, 120) ELSE name END,
      description = CASE WHEN p ? 'description' THEN nullif(trim(p ->> 'description'), '') ELSE description END,
      institution = CASE WHEN p ? 'institution' THEN nullif(trim(p ->> 'institution'), '') ELSE institution END,
      number_hint = CASE WHEN p ? 'numberHint' THEN nullif(right(regexp_replace(p ->> 'numberHint', '\s', '', 'g'), 4), '') ELSE number_hint END,
      status = CASE WHEN p ->> 'status' IN ('active', 'archived') THEN p ->> 'status' ELSE status END,
      parent_id = CASE WHEN p ? 'parentId' AND NOT is_money AND system_key IS NULL THEN (p ->> 'parentId')::uuid ELSE parent_id END,
      updated_at = now()
    WHERE id = v_old.id RETURNING * INTO v_new;
    PERFORM fin_audit(p_actor, 'account_update', 'account', v_new.id::text, to_jsonb(v_old), to_jsonb(v_new), nullif(trim(p ->> 'reason'), ''));
    RETURN to_jsonb(v_new);
  END IF;

  IF v_kind = 'money' THEN
    v_parent := (SELECT a FROM fin_accounts a WHERE system_key = 'g_money');
    IF NOT EXISTS (SELECT 1 FROM fin_currencies WHERE code = p ->> 'currency' AND active) THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick the currency this account holds';
    END IF;
    IF coalesce(p ->> 'moneyKind', '') NOT IN ('bank', 'mpesa', 'cash', 'petty_cash', 'platform', 'other') THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick the kind of account';
    END IF;
    v_type := 'asset';
  ELSIF v_kind IN ('category', 'ledger') THEN
    SELECT * INTO v_parent FROM fin_accounts WHERE id = (p ->> 'parentId')::uuid;
    IF NOT FOUND OR NOT v_parent.is_group THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick a heading to put it under'; END IF;
    IF v_kind = 'category' AND v_parent.type <> 'expense' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'categories go under an expense heading'; END IF;
    IF v_parent.system_key = 'g_money' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'add money accounts as money accounts'; END IF;
    v_type := v_parent.type;
  ELSE
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'kind must be money, category or ledger';
  END IF;

  INSERT INTO fin_accounts (code, name, type, parent_id, is_group, currency, is_money, money_kind, institution, number_hint, description, created_by)
  VALUES (fin_next_code(v_parent.id), fin_req_text(p, 'name', 1, 120), v_type, v_parent.id,
    v_kind <> 'money' AND coalesce((p ->> 'isGroup')::boolean, false),
    CASE WHEN v_kind = 'money' THEN p ->> 'currency' END, v_kind = 'money', CASE WHEN v_kind = 'money' THEN p ->> 'moneyKind' END,
    nullif(trim(p ->> 'institution'), ''), nullif(right(regexp_replace(coalesce(p ->> 'numberHint', ''), '\s', '', 'g'), 4), ''),
    nullif(trim(p ->> 'description'), ''), p_actor)
  RETURNING * INTO v_new;
  PERFORM fin_audit(p_actor, 'account_create', 'account', v_new.id::text, NULL, to_jsonb(v_new), NULL);
  IF v_kind = 'money' AND coalesce((p ->> 'openingBalance')::numeric, 0) > 0 THEN
    PERFORM fin_account_opening(jsonb_build_object('accountId', v_new.id, 'amount', p -> 'openingBalance',
      'date', coalesce(p ->> 'openingDate', fin_today()::text)), p_actor);
  END IF;
  RETURN to_jsonb(v_new);
END $$;

-- p: { accountId, userIds: [] }  (empty list = anyone allowed to record payments)
CREATE OR REPLACE FUNCTION public.fin_account_access_set(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_before JSONB; v_after JSONB;
BEGIN
  SELECT coalesce(jsonb_agg(user_id), '[]') INTO v_before FROM fin_account_access WHERE account_id = (p ->> 'accountId')::uuid;
  DELETE FROM fin_account_access WHERE account_id = (p ->> 'accountId')::uuid;
  INSERT INTO fin_account_access (account_id, user_id, added_by)
  SELECT (p ->> 'accountId')::uuid, u::uuid, p_actor FROM jsonb_array_elements_text(coalesce(p -> 'userIds', '[]')) u;
  SELECT coalesce(jsonb_agg(user_id), '[]') INTO v_after FROM fin_account_access WHERE account_id = (p ->> 'accountId')::uuid;
  PERFORM fin_audit(p_actor, 'account_access', 'account', p ->> 'accountId', v_before, v_after, NULL);
  RETURN v_after;
END $$;

-- ── Projects ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_job_client(p_job UUID) RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(r.organisation, ''), CASE WHEN l.deleted_at IS NULL THEN nullif(l.first_name, '') END, 'Client')
  FROM qe_jobs j JOIN qe_quotes q ON q.id = j.quote_id JOIN qe_quote_requests r ON r.id = q.request_id
  LEFT JOIN qe_leads l ON l.id = j.lead_id WHERE j.id = p_job
$$;

-- The project for a capture job, made the first time it is needed
CREATE OR REPLACE FUNCTION public.fin_project_for_job(p_job UUID, p_actor UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_id UUID; v_job qe_jobs;
BEGIN
  SELECT id INTO v_id FROM fin_projects WHERE job_id = p_job;
  IF FOUND THEN RETURN v_id; END IF;
  SELECT * INTO v_job FROM qe_jobs WHERE id = p_job;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('fin:job:' || p_job, 0));
  SELECT id INTO v_id FROM fin_projects WHERE job_id = p_job;
  IF FOUND THEN RETURN v_id; END IF;
  INSERT INTO fin_projects (number, job_id, lead_id, name, client_name, service, currency, contract_value, revenue_account_id,
    acquisition_source, created_by)
  VALUES (fin_next_number('project', 'P-'), v_job.id, v_job.lead_id,
    left(coalesce(v_job.ref || ' · ', '') || coalesce(nullif(v_job.location_text, ''), initcap(replace(coalesce(v_job.industry, 'capture job'), '_', ' '))), 160),
    fin_job_client(v_job.id), coalesce(v_job.industry, 'capture'),
    CASE WHEN EXISTS (SELECT 1 FROM fin_currencies WHERE code = v_job.currency) THEN v_job.currency ELSE 'KES' END,
    v_job.price, fin_account_id('revenue_production'), v_job.source, p_actor)
  RETURNING id INTO v_id;
  PERFORM fin_audit(p_actor, 'project_create', 'project', v_id::text, NULL, jsonb_build_object('jobId', p_job), 'from capture job');
  RETURN v_id;
END $$;

-- Create (no id) or change a project.
-- { id?, jobId?, name, clientName?, service?, currency?, contractValue?, revenueAccountId?, stage?, managerId?, acquisitionSource?, notes? }
CREATE OR REPLACE FUNCTION public.fin_project_save(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_old fin_projects; v_new fin_projects; v_id UUID;
BEGIN
  IF p ? 'revenueAccountId' AND NOT EXISTS (SELECT 1 FROM fin_accounts WHERE id = (p ->> 'revenueAccountId')::uuid AND type = 'income' AND NOT is_group) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick an income account';
  END IF;
  IF p ? 'id' THEN
    SELECT * INTO v_old FROM fin_projects WHERE id = (p ->> 'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'project not found'; END IF;
    IF p ? 'currency' AND p ->> 'currency' <> v_old.currency AND (
         EXISTS (SELECT 1 FROM fin_invoice_posts WHERE project_id = v_old.id) OR EXISTS (SELECT 1 FROM fin_receipts WHERE project_id = v_old.id)) THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'the currency cannot change once money is recorded';
    END IF;
    UPDATE fin_projects SET
      name = CASE WHEN p ? 'name' THEN fin_req_text(p, 'name', 1, 160) ELSE name END,
      client_name = CASE WHEN p ? 'clientName' THEN nullif(trim(p ->> 'clientName'), '') ELSE client_name END,
      service = CASE WHEN p ? 'service' THEN nullif(trim(p ->> 'service'), '') ELSE service END,
      currency = CASE WHEN p ? 'currency' THEN p ->> 'currency' ELSE currency END,
      -- a job's price lives on the job; only other projects carry their own contract value
      contract_value = CASE WHEN p ? 'contractValue' AND job_id IS NULL THEN
        CASE WHEN jsonb_typeof(p -> 'contractValue') = 'null' THEN NULL ELSE fin_money(p, 'contractValue', true) END ELSE contract_value END,
      revenue_account_id = CASE WHEN p ? 'revenueAccountId' THEN (p ->> 'revenueAccountId')::uuid ELSE revenue_account_id END,
      stage = CASE WHEN p ? 'stage' AND job_id IS NULL THEN p ->> 'stage' ELSE stage END,
      manager_id = CASE WHEN p ? 'managerId' THEN nullif(p ->> 'managerId', '')::uuid ELSE manager_id END,
      acquisition_source = CASE WHEN p ? 'acquisitionSource' THEN nullif(trim(p ->> 'acquisitionSource'), '') ELSE acquisition_source END,
      notes = CASE WHEN p ? 'notes' THEN nullif(trim(p ->> 'notes'), '') ELSE notes END,
      updated_at = now()
    WHERE id = v_old.id RETURNING * INTO v_new;
    PERFORM fin_audit(p_actor, 'project_update', 'project', v_new.id::text, to_jsonb(v_old), to_jsonb(v_new), nullif(trim(p ->> 'reason'), ''));
    RETURN to_jsonb(v_new);
  END IF;
  IF p ? 'jobId' THEN
    v_id := fin_project_for_job((p ->> 'jobId')::uuid, p_actor);
    IF v_id IS NULL THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'job not found'; END IF;
    RETURN (SELECT to_jsonb(x) FROM fin_projects x WHERE id = v_id);
  END IF;
  INSERT INTO fin_projects (number, name, client_name, service, currency, contract_value, revenue_account_id, stage, manager_id, acquisition_source, notes, created_by)
  VALUES (fin_next_number('project', 'P-'), fin_req_text(p, 'name', 1, 160), nullif(trim(p ->> 'clientName'), ''), nullif(trim(p ->> 'service'), ''),
    coalesce(nullif(p ->> 'currency', ''), fin_reporting_currency()),
    CASE WHEN p ? 'contractValue' AND jsonb_typeof(p -> 'contractValue') <> 'null' THEN fin_money(p, 'contractValue', true) END,
    coalesce((p ->> 'revenueAccountId')::uuid, fin_account_id('revenue_other')), coalesce(p ->> 'stage', 'approved'),
    nullif(p ->> 'managerId', '')::uuid, nullif(trim(p ->> 'acquisitionSource'), ''), nullif(trim(p ->> 'notes'), ''), p_actor)
  RETURNING * INTO v_new;
  PERFORM fin_audit(p_actor, 'project_create', 'project', v_new.id::text, NULL, to_jsonb(v_new), NULL);
  RETURN to_jsonb(v_new);
END $$;

-- Replace a project's estimated budget. p: { projectId, lines: [{ accountId, label?, amount }], reason? }
CREATE OR REPLACE FUNCTION public.fin_project_budget_set(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_pid UUID := (p ->> 'projectId')::uuid; v_before JSONB; v_after JSONB; v_line JSONB;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM fin_projects WHERE id = v_pid) THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'project not found'; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('accountId', account_id, 'label', label, 'amount', amount)), '[]') INTO v_before
  FROM fin_project_budget_lines WHERE project_id = v_pid AND removed_at IS NULL;
  UPDATE fin_project_budget_lines SET removed_at = now(), removed_by = p_actor WHERE project_id = v_pid AND removed_at IS NULL;
  FOR v_line IN SELECT * FROM jsonb_array_elements(coalesce(p -> 'lines', '[]')) LOOP
    IF NOT EXISTS (SELECT 1 FROM fin_accounts WHERE id = (v_line ->> 'accountId')::uuid AND type = 'expense' AND NOT is_group) THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'each budget line needs an expense category';
    END IF;
    INSERT INTO fin_project_budget_lines (project_id, account_id, label, amount, created_by)
    VALUES (v_pid, (v_line ->> 'accountId')::uuid, nullif(trim(v_line ->> 'label'), ''), fin_money(v_line, 'amount', true), p_actor);
  END LOOP;
  SELECT coalesce(jsonb_agg(jsonb_build_object('accountId', account_id, 'label', label, 'amount', amount)), '[]') INTO v_after
  FROM fin_project_budget_lines WHERE project_id = v_pid AND removed_at IS NULL;
  PERFORM fin_audit(p_actor, 'budget_set', 'project', v_pid::text, v_before, v_after, nullif(trim(p ->> 'reason'), ''));
  RETURN v_after;
END $$;

-- ── Receivables: invoice state ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_invoice_cleared(p_doc UUID) RETURNS TABLE (amount BIGINT, reporting BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(x.amount), 0)::bigint, coalesce(sum(x.rep), 0)::bigint FROM (
    SELECT a.amount, a.invoice_reporting AS rep FROM fin_allocations a WHERE a.document_id = p_doc AND a.reversed_at IS NULL
    UNION ALL
    SELECT c.amount, c.reporting FROM fin_credit_notes c WHERE c.document_id = p_doc
  ) x
$$;

CREATE OR REPLACE FUNCTION public.fin_invoice_outstanding(p_doc UUID) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN i.void_journal_id IS NOT NULL THEN 0 ELSE i.amount - (SELECT amount FROM fin_invoice_cleared(p_doc)) END
  FROM fin_invoice_posts i WHERE i.document_id = p_doc
$$;

CREATE OR REPLACE FUNCTION public.fin_receipt_used(p_receipt UUID) RETURNS TABLE (amount BIGINT, reporting BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(x.amount), 0)::bigint, coalesce(sum(x.rep), 0)::bigint FROM (
    SELECT a.amount, a.receipt_reporting AS rep FROM fin_allocations a WHERE a.receipt_id = p_receipt AND a.reversed_at IS NULL
    UNION ALL
    SELECT r.amount, r.reporting FROM fin_refunds r WHERE r.receipt_id = p_receipt
  ) x
$$;

CREATE OR REPLACE FUNCTION public.fin_receipt_unallocated(p_receipt UUID) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN r.status <> 'posted' THEN 0 ELSE r.amount - (SELECT amount FROM fin_receipt_used(p_receipt)) END
  FROM fin_receipts r WHERE r.id = p_receipt
$$;

-- Post an invoice from Documents into the ledger. Returns NULL when already posted.
CREATE OR REPLACE FUNCTION public.fin_invoice_post(p_doc UUID, p_actor UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
  v_doc qe_documents; v_pid UUID; v_project fin_projects; v_opt qe_quote_options;
  v_vat BIGINT := 0; v_net BIGINT; v_date DATE; v_client TEXT; v_rev UUID; v_res JSONB; v_rep BIGINT;
BEGIN
  IF EXISTS (SELECT 1 FROM fin_invoice_posts WHERE document_id = p_doc) THEN RETURN NULL; END IF;
  SELECT * INTO v_doc FROM qe_documents WHERE id = p_doc;
  IF NOT FOUND OR v_doc.kind <> 'invoice' OR v_doc.status <> 'issued' THEN RETURN NULL; END IF;
  IF v_doc.amount <= 0 THEN RETURN NULL; END IF;
  IF v_doc.job_id IS NOT NULL THEN
    v_pid := fin_project_for_job(v_doc.job_id, p_actor);
    SELECT o.* INTO v_opt FROM qe_jobs j JOIN qe_quote_options o ON o.id = j.option_id WHERE j.id = v_doc.job_id;
    IF v_opt.total > 0 AND v_opt.vat > 0 THEN v_vat := round(v_doc.amount::numeric * v_opt.vat / v_opt.total)::bigint; END IF;
    v_client := fin_job_client(v_doc.job_id);
  ELSE
    v_vat := coalesce(v_doc.vat_amount, 0);
    v_client := coalesce(nullif(v_doc.client ->> 'organisation', ''), nullif(v_doc.client ->> 'name', ''), 'Client');
  END IF;
  v_net := v_doc.amount - v_vat;
  SELECT * INTO v_project FROM fin_projects WHERE id = v_pid;
  v_rev := coalesce(v_project.revenue_account_id, CASE WHEN v_doc.job_id IS NOT NULL THEN fin_account_id('revenue_production') ELSE fin_account_id('revenue_other') END);
  v_date := (v_doc.created_at AT TIME ZONE 'Africa/Nairobi')::date;
  v_res := fin_post(jsonb_build_object(
    'date', v_date, 'kind', 'invoice', 'memo', v_doc.number || ' to ' || v_client, 'projectId', v_pid,
    'sourceType', 'qe_document', 'sourceId', v_doc.id, 'idempotencyKey', 'invoice:' || v_doc.id,
    'lines', jsonb_build_array(
      jsonb_build_object('accountId', fin_account_id('receivables'), 'side', 'debit', 'amount', v_doc.amount, 'currency', v_doc.currency,
        'counterpartyType', 'invoice', 'counterpartyId', v_doc.id, 'counterpartyName', v_client, 'reference', v_doc.number),
      jsonb_build_object('accountId', v_rev, 'side', 'credit', 'amount', v_net, 'currency', v_doc.currency,
        'counterpartyType', 'client', 'counterpartyName', v_client, 'reference', v_doc.number))
      || CASE WHEN v_vat > 0 THEN jsonb_build_array(jsonb_build_object('accountId', fin_account_id('vat_payable'), 'side', 'credit',
           'amount', v_vat, 'currency', v_doc.currency, 'reference', v_doc.number)) ELSE '[]'::jsonb END
  ), p_actor);
  SELECT debit INTO v_rep FROM fin_journal_lines WHERE journal_id = (v_res ->> 'id')::uuid AND line_no = 1;
  INSERT INTO fin_invoice_posts (document_id, number, project_id, client_name, amount, currency, net, vat, reporting, revenue_account_id, issued_on, due_on, journal_id)
  VALUES (v_doc.id, v_doc.number, v_pid, v_client, v_doc.amount, v_doc.currency, v_net, v_vat, v_rep, v_rev, v_date, v_doc.due_date, (v_res ->> 'id')::uuid);
  RETURN (v_res ->> 'id')::uuid;
END $$;

-- ── Receipts, matching, credit notes and refunds ─────────────────────────
-- p: { date, amount, accountId, method, reference?, payerName?, projectId?, note?, allowDuplicateReference?,
--      documentId? (match to this invoice straight away) }
CREATE OR REPLACE FUNCTION public.fin_receipt_record(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_acc fin_accounts; v_amount BIGINT := fin_money(p, 'amount'); v_date DATE; v_ref TEXT := nullif(trim(p ->> 'reference'), '');
  v_pid UUID := nullif(p ->> 'projectId', '')::uuid; v_res JSONB; v_rec fin_receipts; v_number TEXT; v_payer TEXT;
  v_project fin_projects; v_dup fin_receipts;
BEGIN
  v_acc := fin_check_money_account((p ->> 'accountId')::uuid, p_actor);
  v_date := coalesce(nullif(p ->> 'date', '')::date, fin_today());
  IF coalesce(p ->> 'method', '') NOT IN ('mpesa', 'bank', 'cash', 'card', 'paystack', 'cheque', 'other') THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick how the client paid';
  END IF;
  IF v_pid IS NOT NULL THEN
    SELECT * INTO v_project FROM fin_projects WHERE id = v_pid;
    IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'project not found'; END IF;
  END IF;
  IF v_ref IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('fin:ref:' || v_acc.id || ':' || lower(v_ref), 0));
    SELECT * INTO v_dup FROM fin_receipts WHERE account_id = v_acc.id AND lower(reference) = lower(v_ref) AND status = 'posted' LIMIT 1;
    IF FOUND AND NOT coalesce((p ->> 'allowDuplicateReference')::boolean, false) THEN
      RAISE EXCEPTION 'fin:duplicate_reference' USING DETAIL = format('%s is already recorded as %s on %s', v_ref, v_dup.number, v_dup.received_on);
    END IF;
  END IF;
  v_payer := coalesce(nullif(trim(p ->> 'payerName'), ''), v_project.client_name);
  v_number := fin_next_number('receipt', 'PAY-');
  v_res := fin_post(jsonb_build_object(
    'date', v_date, 'kind', 'receipt', 'memo', left(v_number || ' from ' || coalesce(v_payer, 'client') || coalesce(' (' || v_project.number || ')', ''), 300),
    'projectId', v_pid, 'sourceType', 'fin_receipt', 'sourceId', v_number,
    'idempotencyKey', coalesce(nullif(p ->> 'idempotencyKey', ''), 'receipt:' || v_number),
    'lines', jsonb_build_array(
      jsonb_build_object('accountId', v_acc.id, 'side', 'debit', 'amount', v_amount, 'currency', v_acc.currency,
        'counterpartyType', 'client', 'counterpartyName', v_payer, 'reference', v_ref),
      jsonb_build_object('accountId', fin_account_id('deposits_held'), 'side', 'credit', 'amount', v_amount, 'currency', v_acc.currency,
        'counterpartyType', 'client', 'counterpartyId', v_pid, 'counterpartyName', v_payer, 'reference', v_ref))
  ), p_actor);
  IF (v_res ->> 'duplicate')::boolean THEN
    RETURN (SELECT to_jsonb(r) FROM fin_receipts r WHERE journal_id = (v_res ->> 'id')::uuid);
  END IF;
  INSERT INTO fin_receipts (number, received_on, amount, currency, account_id, method, reference, payer_name, project_id, qe_payment_id, note,
    reporting, journal_id, created_by)
  VALUES (v_number, v_date, v_amount, v_acc.currency, v_acc.id, p ->> 'method', v_ref, v_payer, v_pid, nullif(p ->> 'qePaymentId', '')::uuid,
    nullif(trim(p ->> 'note'), ''), (SELECT debit FROM fin_journal_lines WHERE journal_id = (v_res ->> 'id')::uuid AND line_no = 1),
    (v_res ->> 'id')::uuid, p_actor)
  RETURNING * INTO v_rec;
  IF nullif(p ->> 'documentId', '') IS NOT NULL AND coalesce(fin_invoice_outstanding((p ->> 'documentId')::uuid), 0) > 0 THEN
    PERFORM fin_allocate(jsonb_build_object('receiptId', v_rec.id, 'documentId', p ->> 'documentId',
      'amount', least(v_amount, coalesce(fin_invoice_outstanding((p ->> 'documentId')::uuid), 0))), p_actor);
  END IF;
  RETURN to_jsonb(v_rec);
END $$;

-- Apply part of a receipt to an invoice. p: { receiptId, documentId, amount }
CREATE OR REPLACE FUNCTION public.fin_allocate(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_rec fin_receipts; v_inv fin_invoice_posts; v_amount BIGINT := fin_money(p, 'amount');
  v_r_left BIGINT; v_i_left BIGINT; v_r_used RECORD; v_i_used RECORD; v_rr BIGINT; v_ir BIGINT; v_diff BIGINT;
  v_lines JSONB; v_res JSONB; v_alloc fin_allocations;
BEGIN
  SELECT * INTO v_rec FROM fin_receipts WHERE id = (p ->> 'receiptId')::uuid FOR UPDATE;
  IF NOT FOUND OR v_rec.status <> 'posted' THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'payment not found'; END IF;
  SELECT * INTO v_inv FROM fin_invoice_posts WHERE document_id = (p ->> 'documentId')::uuid FOR UPDATE;
  IF NOT FOUND OR v_inv.void_journal_id IS NOT NULL THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'invoice not found in the ledger'; END IF;
  IF v_rec.currency <> v_inv.currency THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('the payment is in %s and the invoice in %s', v_rec.currency, v_inv.currency);
  END IF;
  SELECT * INTO v_r_used FROM fin_receipt_used(v_rec.id);
  SELECT * INTO v_i_used FROM fin_invoice_cleared(v_inv.document_id);
  v_r_left := v_rec.amount - v_r_used.amount;
  v_i_left := v_inv.amount - v_i_used.amount;
  IF v_amount > v_r_left THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('only %s of this payment is not yet matched', v_r_left); END IF;
  IF v_amount > v_i_left THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('only %s is still due on %s', v_i_left, v_inv.number); END IF;
  v_rr := CASE WHEN v_amount = v_r_left THEN v_rec.reporting - v_r_used.reporting ELSE fin_share(v_rec.reporting, v_rec.amount, v_r_used.amount, v_amount) END;
  v_ir := CASE WHEN v_amount = v_i_left THEN v_inv.reporting - v_i_used.reporting ELSE fin_share(v_inv.reporting, v_inv.amount, v_i_used.amount, v_amount) END;
  v_diff := v_rr - v_ir;
  v_lines := jsonb_build_array(
    jsonb_build_object('accountId', fin_account_id('deposits_held'), 'side', 'debit', 'amount', v_amount, 'currency', v_rec.currency,
      'rate', fin_implied_rate(v_rec.reporting, v_rec.amount, v_rec.currency), 'reporting', v_rr,
      'counterpartyType', 'client', 'counterpartyId', v_rec.project_id, 'counterpartyName', v_rec.payer_name, 'reference', v_rec.number),
    jsonb_build_object('accountId', fin_account_id('receivables'), 'side', 'credit', 'amount', v_amount, 'currency', v_inv.currency,
      'rate', fin_implied_rate(v_inv.reporting, v_inv.amount, v_inv.currency), 'reporting', v_ir,
      'counterpartyType', 'invoice', 'counterpartyId', v_inv.document_id, 'counterpartyName', v_inv.client_name, 'reference', v_inv.number));
  IF v_diff <> 0 THEN
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', fin_account_id('fx_difference'),
      'side', CASE WHEN v_diff > 0 THEN 'credit' ELSE 'debit' END, 'amount', abs(v_diff), 'currency', fin_reporting_currency(),
      'memo', 'Exchange difference between payment and invoice'));
  END IF;
  v_res := fin_post(jsonb_build_object(
    'date', fin_open_date(greatest(v_rec.received_on, v_inv.issued_on)), 'kind', 'allocation',
    'memo', left(v_rec.number || ' applied to ' || v_inv.number, 300), 'projectId', coalesce(v_inv.project_id, v_rec.project_id),
    'sourceType', 'fin_allocation', 'sourceId', v_rec.id || ':' || v_inv.document_id, 'lines', v_lines), p_actor);
  INSERT INTO fin_allocations (receipt_id, document_id, amount, receipt_reporting, invoice_reporting, journal_id, created_by)
  VALUES (v_rec.id, v_inv.document_id, v_amount, v_rr, v_ir, (v_res ->> 'id')::uuid, p_actor)
  RETURNING * INTO v_alloc;
  -- A payment for no project takes the invoice's project
  IF v_rec.project_id IS NULL AND v_inv.project_id IS NOT NULL THEN
    UPDATE fin_receipts SET project_id = v_inv.project_id WHERE id = v_rec.id;
  END IF;
  RETURN to_jsonb(v_alloc);
END $$;

-- p: { allocationId, reason }
CREATE OR REPLACE FUNCTION public.fin_unallocate(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_a fin_allocations; v_res JSONB;
BEGIN
  SELECT * INTO v_a FROM fin_allocations WHERE id = (p ->> 'allocationId')::uuid FOR UPDATE;
  IF NOT FOUND OR v_a.reversed_at IS NOT NULL THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'match not found'; END IF;
  v_res := fin_reverse(jsonb_build_object('entryId', v_a.journal_id, 'reason', fin_req_text(p, 'reason', 3),
    'date', fin_open_date((SELECT entry_date FROM fin_journal WHERE id = v_a.journal_id))), p_actor);
  UPDATE fin_allocations SET reversed_at = now(), reverse_journal_id = (v_res ->> 'id')::uuid, reverse_reason = p ->> 'reason' WHERE id = v_a.id;
  RETURN v_res;
END $$;

-- Match a project's unmatched client money to its open invoices, oldest first
CREATE OR REPLACE FUNCTION public.fin_auto_allocate(p_project UUID, p_actor UUID) RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE v_n INTEGER := 0; v_r RECORD; v_i RECORD; v_left BIGINT; v_due BIGINT;
BEGIN
  IF p_project IS NULL THEN RETURN 0; END IF;
  FOR v_r IN SELECT id, currency FROM fin_receipts WHERE project_id = p_project AND status = 'posted' ORDER BY received_on, created_at LOOP
    FOR v_i IN SELECT document_id FROM fin_invoice_posts WHERE project_id = p_project AND void_journal_id IS NULL AND currency = v_r.currency
               ORDER BY coalesce(due_on, issued_on), issued_on, number LOOP
      v_left := fin_receipt_unallocated(v_r.id);
      EXIT WHEN v_left <= 0;
      v_due := fin_invoice_outstanding(v_i.document_id);
      IF v_due > 0 THEN
        PERFORM fin_allocate(jsonb_build_object('receiptId', v_r.id, 'documentId', v_i.document_id, 'amount', least(v_left, v_due)), p_actor);
        v_n := v_n + 1;
      END IF;
    END LOOP;
  END LOOP;
  RETURN v_n;
END $$;

-- p: { documentId, amount, reason, date? }
CREATE OR REPLACE FUNCTION public.fin_credit_note(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_inv fin_invoice_posts; v_amount BIGINT := fin_money(p, 'amount'); v_used RECORD; v_left BIGINT;
  v_rep BIGINT; v_vat BIGINT; v_rep_vat BIGINT; v_number TEXT; v_res JSONB; v_cn fin_credit_notes; v_date DATE; v_rate NUMERIC;
BEGIN
  SELECT * INTO v_inv FROM fin_invoice_posts WHERE document_id = (p ->> 'documentId')::uuid FOR UPDATE;
  IF NOT FOUND OR v_inv.void_journal_id IS NOT NULL THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'invoice not found in the ledger'; END IF;
  SELECT * INTO v_used FROM fin_invoice_cleared(v_inv.document_id);
  v_left := v_inv.amount - v_used.amount;
  IF v_amount > v_left THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('only %s is still due; to give back money already paid, undo the payment match first, then refund it', v_left);
  END IF;
  v_rep := CASE WHEN v_amount = v_left THEN v_inv.reporting - v_used.reporting ELSE fin_share(v_inv.reporting, v_inv.amount, v_used.amount, v_amount) END;
  v_vat := CASE WHEN v_inv.vat > 0 THEN round(v_amount::numeric * v_inv.vat / v_inv.amount)::bigint ELSE 0 END;
  v_rep_vat := CASE WHEN v_vat > 0 THEN round(v_rep::numeric * v_vat / v_amount)::bigint ELSE 0 END;
  v_rate := fin_implied_rate(v_inv.reporting, v_inv.amount, v_inv.currency);
  v_number := fin_next_number('credit_note', 'CN-');
  v_date := coalesce(nullif(p ->> 'date', '')::date, fin_today());
  v_res := fin_post(jsonb_build_object(
    'date', v_date, 'kind', 'credit_note', 'memo', left(v_number || ' against ' || v_inv.number || ': ' || fin_req_text(p, 'reason', 3), 300),
    'projectId', v_inv.project_id, 'sourceType', 'fin_credit_note', 'sourceId', v_number, 'reason', p ->> 'reason',
    'lines', jsonb_build_array(
      jsonb_build_object('accountId', v_inv.revenue_account_id, 'side', 'debit', 'amount', v_amount - v_vat, 'currency', v_inv.currency,
        'rate', v_rate, 'reporting', v_rep - v_rep_vat, 'reference', v_number),
      jsonb_build_object('accountId', fin_account_id('receivables'), 'side', 'credit', 'amount', v_amount, 'currency', v_inv.currency,
        'rate', v_rate, 'reporting', v_rep, 'counterpartyType', 'invoice', 'counterpartyId', v_inv.document_id,
        'counterpartyName', v_inv.client_name, 'reference', v_number))
      || CASE WHEN v_vat > 0 THEN jsonb_build_array(jsonb_build_object('accountId', fin_account_id('vat_payable'), 'side', 'debit',
           'amount', v_vat, 'currency', v_inv.currency, 'rate', v_rate, 'reporting', v_rep_vat, 'reference', v_number)) ELSE '[]'::jsonb END
  ), p_actor);
  INSERT INTO fin_credit_notes (number, document_id, amount, vat, reporting, reason, issued_on, journal_id, created_by)
  VALUES (v_number, v_inv.document_id, v_amount, v_vat, v_rep, p ->> 'reason', v_date, (v_res ->> 'id')::uuid, p_actor)
  RETURNING * INTO v_cn;
  RETURN to_jsonb(v_cn);
END $$;

-- Pay back client money that is held (not matched to an invoice).
-- p: { receiptId, amount, accountId?, date?, reference?, reason }
CREATE OR REPLACE FUNCTION public.fin_refund(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_rec fin_receipts; v_acc fin_accounts; v_amount BIGINT := fin_money(p, 'amount'); v_used RECORD; v_left BIGINT;
  v_rr BIGINT; v_out BIGINT; v_diff BIGINT; v_date DATE; v_number TEXT; v_res JSONB; v_lines JSONB; v_rf fin_refunds;
BEGIN
  SELECT * INTO v_rec FROM fin_receipts WHERE id = (p ->> 'receiptId')::uuid FOR UPDATE;
  IF NOT FOUND OR v_rec.status <> 'posted' THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'payment not found'; END IF;
  v_acc := fin_check_money_account(coalesce(nullif(p ->> 'accountId', '')::uuid, v_rec.account_id), p_actor);
  IF v_acc.currency <> v_rec.currency THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'refund from an account in ' || v_rec.currency; END IF;
  SELECT * INTO v_used FROM fin_receipt_used(v_rec.id);
  v_left := v_rec.amount - v_used.amount;
  IF v_amount > v_left THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('only %s of this payment is not matched to an invoice; undo a match or add a credit note first', v_left);
  END IF;
  v_date := coalesce(nullif(p ->> 'date', '')::date, fin_today());
  v_rr := CASE WHEN v_amount = v_left THEN v_rec.reporting - v_used.reporting ELSE fin_share(v_rec.reporting, v_rec.amount, v_used.amount, v_amount) END;
  v_out := fin_rep_on(v_amount, v_acc.currency, v_date);
  v_diff := v_rr - v_out;
  v_number := fin_next_number('refund', 'RF-');
  v_lines := jsonb_build_array(
    jsonb_build_object('accountId', fin_account_id('deposits_held'), 'side', 'debit', 'amount', v_amount, 'currency', v_rec.currency,
      'rate', fin_implied_rate(v_rec.reporting, v_rec.amount, v_rec.currency), 'reporting', v_rr,
      'counterpartyType', 'client', 'counterpartyId', v_rec.project_id, 'counterpartyName', v_rec.payer_name, 'reference', v_rec.number),
    jsonb_build_object('accountId', v_acc.id, 'side', 'credit', 'amount', v_amount, 'currency', v_acc.currency,
      'rate', fin_implied_rate(v_out, v_amount, v_acc.currency), 'reporting', v_out,
      'counterpartyType', 'client', 'counterpartyName', v_rec.payer_name, 'reference', nullif(trim(p ->> 'reference'), '')));
  IF v_diff <> 0 THEN
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', fin_account_id('fx_difference'),
      'side', CASE WHEN v_diff > 0 THEN 'credit' ELSE 'debit' END, 'amount', abs(v_diff), 'currency', fin_reporting_currency()));
  END IF;
  v_res := fin_post(jsonb_build_object('date', v_date, 'kind', 'refund',
    'memo', left(v_number || ' to ' || coalesce(v_rec.payer_name, 'client') || ' from ' || v_rec.number || ': ' || fin_req_text(p, 'reason', 3), 300),
    'projectId', v_rec.project_id, 'sourceType', 'fin_refund', 'sourceId', v_number, 'lines', v_lines), p_actor);
  INSERT INTO fin_refunds (number, receipt_id, amount, account_id, refunded_on, reference, reason, reporting, journal_id, created_by)
  VALUES (v_number, v_rec.id, v_amount, v_acc.id, v_date, nullif(trim(p ->> 'reference'), ''), p ->> 'reason', v_rr, (v_res ->> 'id')::uuid, p_actor)
  RETURNING * INTO v_rf;
  RETURN to_jsonb(v_rf);
END $$;

-- A receipt recorded by mistake. p: { receiptId, reason }
CREATE OR REPLACE FUNCTION public.fin_receipt_void(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_rec fin_receipts; v_res JSONB;
BEGIN
  SELECT * INTO v_rec FROM fin_receipts WHERE id = (p ->> 'receiptId')::uuid FOR UPDATE;
  IF NOT FOUND OR v_rec.status <> 'posted' THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'payment not found'; END IF;
  IF v_rec.qe_payment_id IS NOT NULL THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'this payment came from the quote engine; correct it there or refund it';
  END IF;
  IF (SELECT amount FROM fin_receipt_used(v_rec.id)) > 0 THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'undo its invoice matches first; refunded payments cannot be voided';
  END IF;
  v_res := fin_reverse(jsonb_build_object('entryId', v_rec.journal_id, 'reason', fin_req_text(p, 'reason', 3),
    'date', fin_open_date(v_rec.received_on)), p_actor);
  UPDATE fin_receipts SET status = 'void', void_journal_id = (v_res ->> 'id')::uuid, void_reason = p ->> 'reason' WHERE id = v_rec.id;
  RETURN v_res;
END $$;

-- ── Expenses ─────────────────────────────────────────────────────────────
-- Create or change an expense (draft, submitted or rejected).
-- p: { id?, title, description?, categoryId, vendor?, amount, currency, taxAmount?, taxNote?, incurredOn, dueOn?,
--      funding, accountId?, paidAmount?, paidByUser?, paidByName?, department?, reference?, notes?,
--      projectId? | allocations?: [{ projectId?, department?, amount }], submit?, _elevated? }
CREATE OR REPLACE FUNCTION public.fin_expense_save(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_old fin_expenses; v_new fin_expenses; v_amount BIGINT := fin_money(p, 'amount'); v_cat fin_accounts; v_acc fin_accounts;
  v_allocs JSONB; v_sum BIGINT := 0; v_a JSONB; v_no INTEGER := 0; v_funding TEXT := p ->> 'funding'; v_paid BIGINT;
  v_elevated BOOLEAN := coalesce((p ->> '_elevated')::boolean, false);
BEGIN
  -- Only approvers record a claim for someone else; everyone else claims for themselves
  IF v_funding = 'personal' AND NOT v_elevated THEN
    p := (p - 'paidByName') || jsonb_build_object('paidByUser', p_actor);
  END IF;
  SELECT * INTO v_cat FROM fin_accounts WHERE id = (p ->> 'categoryId')::uuid;
  IF NOT FOUND OR v_cat.type <> 'expense' OR v_cat.is_group OR v_cat.status <> 'active' OR v_cat.system_key = 'fx_difference' THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick an expense category';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fin_currencies WHERE code = p ->> 'currency' AND active) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick a currency'; END IF;
  IF coalesce(v_funding, '') NOT IN ('account', 'bill', 'personal') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'say who paid'; END IF;
  IF v_funding = 'account' THEN
    v_acc := fin_check_money_account((p ->> 'accountId')::uuid, p_actor);
    IF v_acc.currency <> p ->> 'currency' THEN
      v_paid := fin_money(p, 'paidAmount');
    END IF;
  END IF;
  IF v_funding = 'personal' AND nullif(p ->> 'paidByUser', '') IS NULL AND nullif(trim(p ->> 'paidByName'), '') IS NULL THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'say who paid with their own money';
  END IF;
  IF p ? 'taxAmount' AND jsonb_typeof(p -> 'taxAmount') = 'number' THEN
    IF fin_money(p, 'taxAmount', true) > v_amount THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'tax cannot be more than the amount'; END IF;
  END IF;

  v_allocs := CASE WHEN jsonb_typeof(p -> 'allocations') = 'array' AND jsonb_array_length(p -> 'allocations') > 0 THEN p -> 'allocations'
                   ELSE jsonb_build_array(jsonb_build_object('projectId', p -> 'projectId', 'department', p -> 'department', 'amount', v_amount)) END;
  IF jsonb_array_length(v_allocs) > 50 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'at most 50 parts'; END IF;
  FOR v_a IN SELECT * FROM jsonb_array_elements(v_allocs) LOOP
    v_sum := v_sum + fin_money(v_a, 'amount');
    IF nullif(v_a ->> 'projectId', '') IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM fin_projects WHERE id = (v_a ->> 'projectId')::uuid AND financial_status = 'open') THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'a project in the split is closed or missing';
    END IF;
  END LOOP;
  IF v_sum <> v_amount THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('the split adds up to %s but the expense is %s', v_sum, v_amount);
  END IF;

  IF p ? 'id' THEN
    SELECT * INTO v_old FROM fin_expenses WHERE id = (p ->> 'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'expense not found'; END IF;
    IF v_old.status NOT IN ('draft', 'submitted', 'rejected') THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'an approved or void expense cannot be changed; void it and record it again';
    END IF;
    IF v_old.created_by IS DISTINCT FROM p_actor AND NOT v_elevated THEN
      RAISE EXCEPTION 'fin:forbidden' USING DETAIL = 'only the person who recorded it or an approver can change it';
    END IF;
    UPDATE fin_expenses SET title = fin_req_text(p, 'title', 1, 160), description = nullif(trim(p ->> 'description'), ''),
      category_id = v_cat.id, vendor = nullif(trim(p ->> 'vendor'), ''), amount = v_amount, currency = p ->> 'currency',
      tax_amount = coalesce(CASE WHEN jsonb_typeof(p -> 'taxAmount') = 'number' THEN fin_money(p, 'taxAmount', true) END, 0), tax_note = nullif(trim(p ->> 'taxNote'), ''),
      incurred_on = fin_req_date(p, 'incurredOn'), due_on = nullif(p ->> 'dueOn', '')::date, funding = v_funding,
      account_id = CASE WHEN v_funding = 'account' THEN v_acc.id END, paid_amount = v_paid,
      paid_by_user = CASE WHEN v_funding = 'personal' THEN nullif(p ->> 'paidByUser', '')::uuid END,
      paid_by_name = CASE WHEN v_funding = 'personal' THEN nullif(trim(p ->> 'paidByName'), '') END,
      department = nullif(trim(p ->> 'department'), ''), reference = nullif(trim(p ->> 'reference'), ''), notes = nullif(trim(p ->> 'notes'), ''),
      -- a change after a decision needs new approvals
      round = CASE WHEN status IN ('submitted', 'rejected') AND EXISTS (SELECT 1 FROM fin_approvals WHERE entity_type = 'expense' AND entity_id = v_old.id AND round = v_old.round)
                   THEN round + 1 ELSE round END,
      status = CASE WHEN coalesce((p ->> 'submit')::boolean, false) THEN 'submitted' WHEN status = 'rejected' THEN 'draft' ELSE status END,
      submitted_at = CASE WHEN coalesce((p ->> 'submit')::boolean, false) THEN now() ELSE submitted_at END,
      rejected_reason = NULL, updated_at = now()
    WHERE id = v_old.id RETURNING * INTO v_new;
    DELETE FROM fin_expense_allocations WHERE expense_id = v_old.id;
  ELSE
    INSERT INTO fin_expenses (number, title, description, category_id, vendor, amount, currency, tax_amount, tax_note, incurred_on, due_on,
      funding, account_id, paid_amount, paid_by_user, paid_by_name, department, reference, notes, status, submitted_at, created_by)
    VALUES (fin_next_number('expense', 'EXP-'), fin_req_text(p, 'title', 1, 160), nullif(trim(p ->> 'description'), ''), v_cat.id,
      nullif(trim(p ->> 'vendor'), ''), v_amount, p ->> 'currency', coalesce(CASE WHEN jsonb_typeof(p -> 'taxAmount') = 'number' THEN fin_money(p, 'taxAmount', true) END, 0),
      nullif(trim(p ->> 'taxNote'), ''), fin_req_date(p, 'incurredOn'), nullif(p ->> 'dueOn', '')::date, v_funding,
      CASE WHEN v_funding = 'account' THEN v_acc.id END, v_paid,
      CASE WHEN v_funding = 'personal' THEN nullif(p ->> 'paidByUser', '')::uuid END,
      CASE WHEN v_funding = 'personal' THEN nullif(trim(p ->> 'paidByName'), '') END,
      nullif(trim(p ->> 'department'), ''), nullif(trim(p ->> 'reference'), ''), nullif(trim(p ->> 'notes'), ''),
      CASE WHEN coalesce((p ->> 'submit')::boolean, false) THEN 'submitted' ELSE 'draft' END,
      CASE WHEN coalesce((p ->> 'submit')::boolean, false) THEN now() END, p_actor)
    RETURNING * INTO v_new;
  END IF;
  FOR v_a IN SELECT * FROM jsonb_array_elements(v_allocs) LOOP
    v_no := v_no + 1;
    INSERT INTO fin_expense_allocations (expense_id, line_no, project_id, department, amount)
    VALUES (v_new.id, v_no, nullif(v_a ->> 'projectId', '')::uuid, nullif(trim(v_a ->> 'department'), ''), (v_a ->> 'amount')::bigint);
  END LOOP;
  PERFORM fin_audit(p_actor, CASE WHEN v_old.id IS NULL THEN 'expense_create' ELSE 'expense_update' END, 'expense', v_new.id::text,
    to_jsonb(v_old), to_jsonb(v_new) || jsonb_build_object('allocations', v_allocs), NULL);
  RETURN to_jsonb(v_new);
END $$;

-- p: { id }
CREATE OR REPLACE FUNCTION public.fin_expense_submit(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_expenses;
BEGIN
  UPDATE fin_expenses SET status = 'submitted', submitted_at = now(), updated_at = now()
  WHERE id = (p ->> 'id')::uuid AND status IN ('draft', 'rejected') AND (created_by = p_actor OR coalesce((p ->> '_elevated')::boolean, false))
  RETURNING * INTO v;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only your own draft can be sent for approval'; END IF;
  PERFORM fin_audit(p_actor, 'expense_submit', 'expense', v.id::text, NULL, NULL, NULL);
  RETURN to_jsonb(v);
END $$;

-- Post an approved expense to the ledger
CREATE OR REPLACE FUNCTION public.fin_expense_post(p_id UUID, p_actor UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
  v_e fin_expenses; v_acc fin_accounts; v_rep BIGINT; v_rate NUMERIC; v_lines JSONB := '[]'; v_a RECORD; v_before BIGINT := 0;
  v_credit_acc UUID; v_date DATE; v_res JSONB; v_cp_type TEXT; v_cp_id TEXT; v_cp_name TEXT; v_cat TEXT;
BEGIN
  SELECT * INTO v_e FROM fin_expenses WHERE id = p_id FOR UPDATE;
  v_date := fin_open_date(v_e.incurred_on);
  IF v_e.funding = 'account' THEN
    SELECT * INTO v_acc FROM fin_accounts WHERE id = v_e.account_id;
    v_rep := fin_rep_on(coalesce(v_e.paid_amount, v_e.amount), v_acc.currency, v_e.incurred_on);
  ELSE
    v_rep := fin_rep_on(v_e.amount, v_e.currency, v_e.incurred_on);
  END IF;
  v_rate := fin_implied_rate(v_rep, v_e.amount, v_e.currency);
  SELECT name INTO v_cat FROM fin_accounts WHERE id = v_e.category_id;
  FOR v_a IN SELECT * FROM fin_expense_allocations WHERE expense_id = p_id ORDER BY line_no LOOP
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', v_e.category_id, 'side', 'debit', 'amount', v_a.amount,
      'currency', v_e.currency, 'rate', v_rate, 'reporting', fin_share(v_rep, v_e.amount, v_before, v_a.amount),
      'projectId', v_a.project_id, 'counterpartyType', 'vendor', 'counterpartyName', v_e.vendor, 'reference', v_e.number,
      'memo', coalesce(v_a.department, v_e.department)));
    v_before := v_before + v_a.amount;
  END LOOP;
  IF v_e.funding = 'account' THEN
    v_credit_acc := v_e.account_id; v_cp_type := 'vendor'; v_cp_name := v_e.vendor;
  ELSIF v_e.funding = 'bill' THEN
    v_credit_acc := fin_account_id('payables'); v_cp_type := 'vendor'; v_cp_id := v_e.id::text; v_cp_name := v_e.vendor;
  ELSE
    v_credit_acc := fin_account_id('owed_people'); v_cp_type := 'person'; v_cp_id := coalesce(v_e.paid_by_user::text, 'name:' || lower(v_e.paid_by_name));
    v_cp_name := coalesce(v_e.paid_by_name, (SELECT display_name FROM qe_staff WHERE user_id = v_e.paid_by_user));
  END IF;
  v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', v_credit_acc, 'side', 'credit',
    'amount', CASE WHEN v_e.funding = 'account' THEN coalesce(v_e.paid_amount, v_e.amount) ELSE v_e.amount END,
    'currency', CASE WHEN v_e.funding = 'account' THEN v_acc.currency ELSE v_e.currency END,
    'rate', CASE WHEN v_e.funding = 'account' THEN fin_implied_rate(v_rep, coalesce(v_e.paid_amount, v_e.amount), v_acc.currency) ELSE v_rate END,
    'reporting', v_rep, 'counterpartyType', v_cp_type, 'counterpartyId', v_cp_id, 'counterpartyName', v_cp_name, 'reference', coalesce(v_e.reference, v_e.number)));
  v_res := fin_post(jsonb_build_object('date', v_date, 'kind', 'expense',
    'memo', left(v_e.number || ' ' || v_e.title || ' (' || v_cat || ')' ||
      CASE WHEN v_date <> v_e.incurred_on THEN ', spent ' || v_e.incurred_on || ' in a locked month' ELSE '' END, 300),
    'projectId', (SELECT project_id FROM fin_expense_allocations WHERE expense_id = p_id GROUP BY project_id HAVING count(*) >= 1
                  ORDER BY sum(amount) DESC LIMIT 1),
    'sourceType', 'fin_expense', 'sourceId', v_e.id, 'idempotencyKey', 'expense:' || v_e.id || ':' || v_e.round, 'lines', v_lines), p_actor);
  UPDATE fin_expenses SET status = 'approved', approved_at = now(), reporting_amount = v_rep, fx_rate = v_rate,
    journal_id = (v_res ->> 'id')::uuid,
    settled = (funding = 'account'), settled_on = CASE WHEN funding = 'account' THEN incurred_on END,
    settled_account_id = CASE WHEN funding = 'account' THEN account_id END,
    settled_amount = CASE WHEN funding = 'account' THEN coalesce(paid_amount, amount) END,
    updated_at = now()
  WHERE id = p_id;
  RETURN (v_res ->> 'id')::uuid;
END $$;

-- Approve or reject. p: { id, decision: 'approve'|'reject', reason?, actorName? }
CREATE OR REPLACE FUNCTION public.fin_expense_decide(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_e fin_expenses; v_s fin_settings; v_rep BIGINT; v_needed INTEGER := 1; v_have INTEGER; v_acc fin_accounts;
BEGIN
  SELECT * INTO v_e FROM fin_expenses WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'expense not found'; END IF;
  IF v_e.status <> 'submitted' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only an expense waiting for approval can be decided'; END IF;
  IF p ->> 'decision' NOT IN ('approve', 'reject') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'decision must be approve or reject'; END IF;
  IF EXISTS (SELECT 1 FROM fin_approvals WHERE entity_type = 'expense' AND entity_id = v_e.id AND round = v_e.round AND actor = p_actor) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'you have already decided on this expense';
  END IF;
  IF p ->> 'decision' = 'reject' THEN
    INSERT INTO fin_approvals (entity_type, entity_id, round, decision, actor, actor_name, reason)
    VALUES ('expense', v_e.id, v_e.round, 'reject', p_actor, nullif(p ->> 'actorName', ''), fin_req_text(p, 'reason', 3));
    UPDATE fin_expenses SET status = 'rejected', rejected_reason = p ->> 'reason', updated_at = now() WHERE id = v_e.id;
    PERFORM fin_audit(p_actor, 'expense_reject', 'expense', v_e.id::text, NULL, NULL, p ->> 'reason');
    RETURN jsonb_build_object('status', 'rejected');
  END IF;

  SELECT * INTO v_s FROM fin_settings WHERE id;
  IF v_e.funding = 'account' THEN
    SELECT * INTO v_acc FROM fin_accounts WHERE id = v_e.account_id;
    v_rep := fin_rep_on(coalesce(v_e.paid_amount, v_e.amount), v_acc.currency, v_e.incurred_on);
  ELSE
    v_rep := fin_rep_on(v_e.amount, v_e.currency, v_e.incurred_on);
  END IF;
  IF (v_e.created_by = p_actor OR v_e.paid_by_user = p_actor) AND v_rep > v_s.self_approve_limit THEN
    RAISE EXCEPTION 'fin:self_approval' USING DETAIL = 'someone else must approve an expense you recorded or paid';
  END IF;
  INSERT INTO fin_approvals (entity_type, entity_id, round, decision, actor, actor_name, reason)
  VALUES ('expense', v_e.id, v_e.round, 'approve', p_actor, nullif(p ->> 'actorName', ''), nullif(trim(p ->> 'reason'), ''));
  IF v_s.second_approval_over IS NOT NULL AND v_rep > v_s.second_approval_over THEN v_needed := 2; END IF;
  SELECT count(DISTINCT actor) INTO v_have FROM fin_approvals
  WHERE entity_type = 'expense' AND entity_id = v_e.id AND round = v_e.round AND decision = 'approve';
  PERFORM fin_audit(p_actor, 'expense_approve', 'expense', v_e.id::text, NULL, jsonb_build_object('approvals', v_have, 'needed', v_needed), nullif(trim(p ->> 'reason'), ''));
  IF v_have >= v_needed THEN
    PERFORM fin_expense_post(v_e.id, p_actor);
    RETURN jsonb_build_object('status', 'approved', 'approvals', v_have, 'needed', v_needed);
  END IF;
  RETURN jsonb_build_object('status', 'submitted', 'approvals', v_have, 'needed', v_needed);
END $$;

-- Pay a supplier bill, or pay back someone who paid with their own money.
-- p: { id, accountId, date?, paidAmount? (when the account's currency differs), reference? }
CREATE OR REPLACE FUNCTION public.fin_expense_settle(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_e fin_expenses; v_acc fin_accounts; v_paid BIGINT; v_date DATE; v_out BIGINT; v_diff BIGINT; v_lines JSONB; v_res JSONB;
  v_debit_acc UUID; v_cp_type TEXT; v_cp_id TEXT; v_cp_name TEXT;
BEGIN
  SELECT * INTO v_e FROM fin_expenses WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'expense not found'; END IF;
  IF v_e.status <> 'approved' OR v_e.settled THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only an approved, unpaid bill or claim can be paid'; END IF;
  v_acc := fin_check_money_account((p ->> 'accountId')::uuid, p_actor);
  v_paid := CASE WHEN v_acc.currency = v_e.currency THEN v_e.amount ELSE fin_money(p, 'paidAmount') END;
  v_date := coalesce(nullif(p ->> 'date', '')::date, fin_today());
  IF v_date < v_e.incurred_on THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'it cannot be paid before it was spent'; END IF;
  v_out := fin_rep_on(v_paid, v_acc.currency, v_date);
  v_diff := v_e.reporting_amount - v_out;
  IF v_e.funding = 'bill' THEN
    v_debit_acc := fin_account_id('payables'); v_cp_type := 'vendor'; v_cp_id := v_e.id::text; v_cp_name := v_e.vendor;
  ELSE
    v_debit_acc := fin_account_id('owed_people'); v_cp_type := 'person'; v_cp_id := coalesce(v_e.paid_by_user::text, 'name:' || lower(v_e.paid_by_name));
    v_cp_name := coalesce(v_e.paid_by_name, (SELECT display_name FROM qe_staff WHERE user_id = v_e.paid_by_user));
  END IF;
  v_lines := jsonb_build_array(
    jsonb_build_object('accountId', v_debit_acc, 'side', 'debit', 'amount', v_e.amount, 'currency', v_e.currency,
      'rate', v_e.fx_rate, 'reporting', v_e.reporting_amount, 'counterpartyType', v_cp_type, 'counterpartyId', v_cp_id,
      'counterpartyName', v_cp_name, 'reference', v_e.number),
    jsonb_build_object('accountId', v_acc.id, 'side', 'credit', 'amount', v_paid, 'currency', v_acc.currency,
      'rate', fin_implied_rate(v_out, v_paid, v_acc.currency), 'reporting', v_out,
      'counterpartyType', v_cp_type, 'counterpartyName', v_cp_name, 'reference', nullif(trim(p ->> 'reference'), '')));
  IF v_diff <> 0 THEN
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', fin_account_id('fx_difference'),
      'side', CASE WHEN v_diff > 0 THEN 'credit' ELSE 'debit' END, 'amount', abs(v_diff), 'currency', fin_reporting_currency()));
  END IF;
  v_res := fin_post(jsonb_build_object('date', v_date, 'kind', CASE v_e.funding WHEN 'bill' THEN 'bill_payment' ELSE 'reimbursement' END,
    'memo', left(CASE v_e.funding WHEN 'bill' THEN 'Paid ' || coalesce(v_e.vendor, 'supplier') ELSE 'Paid back ' || coalesce(v_cp_name, 'team member') END
      || ' for ' || v_e.number || ' ' || v_e.title, 300),
    'sourceType', 'fin_expense', 'sourceId', v_e.id, 'idempotencyKey', 'settle:' || v_e.id, 'lines', v_lines), p_actor);
  UPDATE fin_expenses SET settled = true, settled_on = v_date, settled_account_id = v_acc.id, settled_amount = v_paid,
    settled_reference = nullif(trim(p ->> 'reference'), ''), settle_journal_id = (v_res ->> 'id')::uuid, updated_at = now()
  WHERE id = v_e.id;
  PERFORM fin_audit(p_actor, 'expense_settle', 'expense', v_e.id::text, NULL, jsonb_build_object('accountId', v_acc.id, 'amount', v_paid), NULL);
  RETURN v_res;
END $$;

-- p: { id, reason }. An approved expense is reversed in the ledger (and its payment, if any).
CREATE OR REPLACE FUNCTION public.fin_expense_void(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_e fin_expenses; v_reason TEXT := fin_req_text(p, 'reason', 3);
BEGIN
  SELECT * INTO v_e FROM fin_expenses WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND OR v_e.status = 'void' THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'expense not found'; END IF;
  IF v_e.status <> 'approved' AND v_e.created_by IS DISTINCT FROM p_actor AND NOT coalesce((p ->> '_elevated')::boolean, false) THEN
    RAISE EXCEPTION 'fin:forbidden' USING DETAIL = 'only the person who recorded it or an approver can void it';
  END IF;
  IF v_e.status = 'approved' AND NOT coalesce((p ->> '_elevated')::boolean, false) THEN
    RAISE EXCEPTION 'fin:forbidden' USING DETAIL = 'only an approver can void an approved expense';
  END IF;
  IF v_e.settle_journal_id IS NOT NULL THEN
    PERFORM fin_reverse(jsonb_build_object('entryId', v_e.settle_journal_id, 'reason', v_reason), p_actor);
  END IF;
  IF v_e.journal_id IS NOT NULL THEN
    PERFORM fin_reverse(jsonb_build_object('entryId', v_e.journal_id, 'reason', v_reason), p_actor);
  END IF;
  UPDATE fin_expenses SET status = 'void', void_reason = v_reason, voided_at = now(), updated_at = now() WHERE id = v_e.id;
  PERFORM fin_audit(p_actor, 'expense_void', 'expense', v_e.id::text, NULL, NULL, v_reason);
  RETURN jsonb_build_object('status', 'void');
END $$;

-- ── Transfers, other money in and out, and manual entries ────────────────
-- p: { fromId, toId, amount, amountIn? (when currencies differ), fee?, date?, reference?, memo? }
-- The receiving account is valued at what left the sending one, so a transfer
-- never creates income or cost (apart from the fee).
CREATE OR REPLACE FUNCTION public.fin_transfer(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_from fin_accounts; v_to fin_accounts; v_amount BIGINT := fin_money(p, 'amount'); v_in BIGINT; v_fee BIGINT := 0;
  v_date DATE; v_rep BIGINT; v_fee_rep BIGINT := 0; v_lines JSONB;
BEGIN
  v_from := fin_check_money_account((p ->> 'fromId')::uuid, p_actor);
  v_to := fin_check_money_account((p ->> 'toId')::uuid, p_actor);
  IF v_from.id = v_to.id THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick two different accounts'; END IF;
  v_in := CASE WHEN v_from.currency = v_to.currency THEN v_amount ELSE fin_money(p, 'amountIn') END;
  IF p ? 'fee' AND jsonb_typeof(p -> 'fee') = 'number' THEN v_fee := fin_money(p, 'fee', true); END IF;
  v_date := coalesce(nullif(p ->> 'date', '')::date, fin_today());
  v_rep := fin_rep_on(v_amount, v_from.currency, v_date);
  v_lines := jsonb_build_array(
    jsonb_build_object('accountId', v_to.id, 'side', 'debit', 'amount', v_in, 'currency', v_to.currency,
      'rate', fin_implied_rate(v_rep, v_in, v_to.currency), 'reporting', v_rep, 'reference', nullif(trim(p ->> 'reference'), '')),
    jsonb_build_object('accountId', v_from.id, 'side', 'credit', 'amount', v_amount, 'currency', v_from.currency,
      'rate', fin_implied_rate(v_rep, v_amount, v_from.currency), 'reporting', v_rep, 'reference', nullif(trim(p ->> 'reference'), '')));
  IF v_fee > 0 THEN
    v_fee_rep := fin_rep_on(v_fee, v_from.currency, v_date);
    v_lines := v_lines || jsonb_build_array(
      jsonb_build_object('accountId', fin_account_id('bank_charges'), 'side', 'debit', 'amount', v_fee, 'currency', v_from.currency,
        'rate', fin_implied_rate(v_fee_rep, v_fee, v_from.currency), 'reporting', v_fee_rep, 'memo', 'Transfer fee'),
      jsonb_build_object('accountId', v_from.id, 'side', 'credit', 'amount', v_fee, 'currency', v_from.currency,
        'rate', fin_implied_rate(v_fee_rep, v_fee, v_from.currency), 'reporting', v_fee_rep, 'memo', 'Transfer fee'));
  END IF;
  RETURN fin_post(jsonb_build_object('date', v_date, 'kind', 'transfer',
    'memo', left(coalesce(nullif(trim(p ->> 'memo'), ''), 'Transfer from ' || v_from.name || ' to ' || v_to.name), 300),
    'idempotencyKey', nullif(p ->> 'idempotencyKey', ''), 'lines', v_lines), p_actor);
END $$;

-- Money in or out that is not a client payment or an expense: a founder putting
-- money in or taking it out, a loan, interest, a grant.
-- p: { direction: 'in'|'out', accountId, counterAccountId, amount, date?, memo, reference?, counterpartyName? }
CREATE OR REPLACE FUNCTION public.fin_money_move(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_acc fin_accounts; v_counter fin_accounts; v_amount BIGINT := fin_money(p, 'amount'); v_in BOOLEAN := p ->> 'direction' = 'in';
BEGIN
  IF p ->> 'direction' NOT IN ('in', 'out') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'direction must be in or out'; END IF;
  v_acc := fin_check_money_account((p ->> 'accountId')::uuid, p_actor);
  SELECT * INTO v_counter FROM fin_accounts WHERE id = (p ->> 'counterAccountId')::uuid;
  IF NOT FOUND OR v_counter.is_group OR v_counter.is_money OR v_counter.type NOT IN ('equity', 'liability', 'income')
     OR v_counter.system_key IN ('receivables', 'deposits_held', 'payables', 'owed_people', 'opening_equity') THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick what the money is: owner capital, a withdrawal, a loan or other income. Client payments and expenses have their own forms.';
  END IF;
  RETURN fin_post(jsonb_build_object('date', coalesce(nullif(p ->> 'date', ''), fin_today()::text),
    'kind', CASE WHEN v_in THEN 'money_in' ELSE 'money_out' END, 'memo', fin_req_text(p, 'memo', 3),
    'idempotencyKey', nullif(p ->> 'idempotencyKey', ''),
    'lines', jsonb_build_array(
      jsonb_build_object('accountId', v_acc.id, 'side', CASE WHEN v_in THEN 'debit' ELSE 'credit' END, 'amount', v_amount, 'currency', v_acc.currency,
        'reference', nullif(trim(p ->> 'reference'), ''), 'counterpartyType', 'other', 'counterpartyName', nullif(trim(p ->> 'counterpartyName'), '')),
      jsonb_build_object('accountId', v_counter.id, 'side', CASE WHEN v_in THEN 'credit' ELSE 'debit' END, 'amount', v_amount, 'currency', v_acc.currency,
        'reference', nullif(trim(p ->> 'reference'), ''), 'counterpartyType', 'other', 'counterpartyName', nullif(trim(p ->> 'counterpartyName'), '')))
  ), p_actor);
END $$;

-- A hand-made entry (corrections an accountant asks for). Accounts that other
-- records keep track of (client receivables and held money, bills, money owed to
-- people) are refused: use their own forms so those records stay right.
-- p: { date, memo, reason, lines: [...] as fin_post }
CREATE OR REPLACE FUNCTION public.fin_journal_manual(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_line JSONB;
BEGIN
  FOR v_line IN SELECT * FROM jsonb_array_elements(coalesce(p -> 'lines', '[]')) LOOP
    IF EXISTS (SELECT 1 FROM fin_accounts WHERE id = (v_line ->> 'accountId')::uuid
               AND system_key IN ('receivables', 'deposits_held', 'payables', 'owed_people')) THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'client receivables, client money held, bills and money owed to people change only through their own forms';
    END IF;
    IF v_line ? 'reporting' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'reporting amounts are worked out from rates'; END IF;
  END LOOP;
  RETURN fin_post(jsonb_build_object('date', p -> 'date', 'kind', 'adjustment', 'memo', p -> 'memo', 'reason', fin_req_text(p, 'reason', 10),
    'idempotencyKey', nullif(p ->> 'idempotencyKey', ''), 'lines', p -> 'lines'), p_actor);
END $$;

-- ── Bringing in the quote engine ─────────────────────────────────────────
-- Makes a project for every capture job, brings in successful payments (live
-- Paystack and recorded by hand) and posts issued invoices; reverses voided ones.
-- Safe to run again and again: everything is keyed on the source record's id.
CREATE OR REPLACE FUNCTION public.fin_sync(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_s fin_settings; v_job RECORD; v_pay RECORD; v_doc RECORD; v_post fin_invoice_posts; v_pid UUID; v_acc UUID; v_acc_row fin_accounts;
  v_projects INTEGER := 0; v_receipts INTEGER := 0; v_invoices INTEGER := 0; v_voided INTEGER := 0; v_matched INTEGER := 0;
  v_problems JSONB := '[]'; v_a RECORD; v_date DATE; v_job_id UUID; v_res JSONB; v_touched UUID[] := '{}';
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('fin:sync', 0));
  SELECT * INTO v_s FROM fin_settings WHERE id;

  FOR v_job IN SELECT j.id FROM qe_jobs j WHERE NOT EXISTS (SELECT 1 FROM fin_projects f WHERE f.job_id = j.id) LOOP
    PERFORM fin_project_for_job(v_job.id, p_actor);
    v_projects := v_projects + 1;
  END LOOP;

  FOR v_pay IN
    SELECT q.* FROM qe_payments q
    WHERE q.status = 'success' AND (q.provider = 'manual' OR q.live)
      AND NOT EXISTS (SELECT 1 FROM fin_receipts r WHERE r.qe_payment_id = q.id)
      AND (v_s.sync_from IS NULL OR (coalesce(q.paid_at, q.processed_at, q.created_at) AT TIME ZONE 'Africa/Nairobi')::date >= v_s.sync_from)
    ORDER BY coalesce(q.paid_at, q.processed_at, q.created_at)
  LOOP
    v_date := (coalesce(v_pay.paid_at, v_pay.processed_at, v_pay.created_at) AT TIME ZONE 'Africa/Nairobi')::date;
    v_acc := coalesce(
      nullif(v_s.channel_accounts ->> (v_pay.provider || ':' || v_pay.currency), '')::uuid,
      CASE WHEN v_pay.provider = 'manual' THEN nullif(v_s.channel_accounts ->> coalesce(v_pay.channel, ''), '')::uuid END,
      nullif(v_s.channel_accounts ->> v_pay.provider, '')::uuid,
      CASE WHEN v_pay.provider = 'paystack' THEN fin_account_id('paystack') ELSE fin_account_id('clearing') END);
    SELECT * INTO v_acc_row FROM fin_accounts WHERE id = v_acc;
    IF v_acc_row.currency <> v_pay.currency THEN
      v_problems := v_problems || jsonb_build_object('type', 'payment', 'id', v_pay.id, 'reference', v_pay.reference,
        'reason', format('a %s payment needs a %s account: set one for "%s:%s" in Settings', v_pay.currency, v_pay.currency, v_pay.provider, v_pay.currency));
      CONTINUE;
    END IF;
    IF fin_month_locked(v_date) THEN
      v_problems := v_problems || jsonb_build_object('type', 'payment', 'id', v_pay.id, 'reference', v_pay.reference,
        'reason', to_char(v_date, 'Mon YYYY') || ' is locked; reopen it or record this payment by hand');
      CONTINUE;
    END IF;
    v_job_id := coalesce(v_pay.job_id, (SELECT id FROM qe_jobs WHERE quote_id = v_pay.quote_id ORDER BY created_at LIMIT 1));
    v_pid := CASE WHEN v_job_id IS NOT NULL THEN fin_project_for_job(v_job_id, p_actor) END;
    BEGIN
    PERFORM fin_receipt_record(jsonb_build_object(
      'date', v_date, 'amount', v_pay.amount, 'accountId', v_acc,
      'method', CASE WHEN v_pay.provider = 'paystack' THEN 'paystack'
                     WHEN v_pay.channel IN ('mpesa', 'mobile_money') THEN 'mpesa'
                     WHEN v_pay.channel IN ('bank', 'bank_transfer') THEN 'bank'
                     WHEN v_pay.channel = 'cash' THEN 'cash' WHEN v_pay.channel = 'card' THEN 'card' ELSE 'other' END,
      'reference', v_pay.reference, 'projectId', v_pid, 'qePaymentId', v_pay.id, 'allowDuplicateReference', true,
      'note', initcap(v_pay.kind) || ' from the quote engine' || coalesce(': ' || v_pay.note, ''),
      'idempotencyKey', 'qe_payment:' || v_pay.id), p_actor);
    v_receipts := v_receipts + 1;
    v_touched := v_touched || v_pid;
    EXCEPTION WHEN raise_exception THEN
      v_problems := v_problems || jsonb_build_object('type', 'payment', 'id', v_pay.id, 'reference', v_pay.reference,
        'reason', SQLERRM || ': ' || coalesce(PG_EXCEPTION_DETAIL, ''));
    END;
  END LOOP;

  FOR v_doc IN
    SELECT d.* FROM qe_documents d
    WHERE d.kind = 'invoice' AND d.status = 'issued' AND d.amount > 0
      AND NOT EXISTS (SELECT 1 FROM fin_invoice_posts f WHERE f.document_id = d.id)
      AND (v_s.sync_from IS NULL OR (d.created_at AT TIME ZONE 'Africa/Nairobi')::date >= v_s.sync_from)
    ORDER BY d.created_at
  LOOP
    IF NOT EXISTS (SELECT 1 FROM fin_currencies WHERE code = v_doc.currency) THEN CONTINUE; END IF;
    IF fin_month_locked((v_doc.created_at AT TIME ZONE 'Africa/Nairobi')::date) THEN
      v_problems := v_problems || jsonb_build_object('type', 'invoice', 'id', v_doc.id, 'reference', v_doc.number,
        'reason', 'its month is locked; reopen it to bring this invoice in');
      CONTINUE;
    END IF;
    BEGIN
      PERFORM fin_invoice_post(v_doc.id, p_actor);
      v_invoices := v_invoices + 1;
      v_touched := v_touched || (SELECT project_id FROM fin_invoice_posts WHERE document_id = v_doc.id);
    EXCEPTION WHEN raise_exception THEN
      v_problems := v_problems || jsonb_build_object('type', 'invoice', 'id', v_doc.id, 'reference', v_doc.number, 'reason', SQLERRM || ': ' || coalesce(PG_EXCEPTION_DETAIL, ''));
    END;
  END LOOP;

  -- Invoices voided in Documents after they were posted
  FOR v_post IN
    SELECT f.* FROM fin_invoice_posts f JOIN qe_documents d ON d.id = f.document_id
    WHERE d.status = 'void' AND f.void_journal_id IS NULL
  LOOP
    IF EXISTS (SELECT 1 FROM fin_credit_notes WHERE document_id = v_post.document_id) THEN
      v_problems := v_problems || jsonb_build_object('type', 'invoice', 'id', v_post.document_id, 'reference', v_post.number,
        'reason', 'voided in Documents but it has a credit note; reverse it by hand');
      CONTINUE;
    END IF;
    FOR v_a IN SELECT id FROM fin_allocations WHERE document_id = v_post.document_id AND reversed_at IS NULL LOOP
      PERFORM fin_unallocate(jsonb_build_object('allocationId', v_a.id, 'reason', 'Invoice ' || v_post.number || ' was voided'), p_actor);
    END LOOP;
    v_res := fin_reverse(jsonb_build_object('entryId', v_post.journal_id, 'reason', 'Invoice ' || v_post.number || ' was voided in Documents',
      'date', fin_open_date(fin_today())), p_actor);
    UPDATE fin_invoice_posts SET void_journal_id = (v_res ->> 'id')::uuid WHERE document_id = v_post.document_id;
    v_voided := v_voided + 1;
    v_touched := v_touched || v_post.project_id;
  END LOOP;

  FOR v_pid IN SELECT DISTINCT x FROM unnest(v_touched) x WHERE x IS NOT NULL LOOP
    v_matched := v_matched + fin_auto_allocate(v_pid, p_actor);
  END LOOP;

  IF v_projects + v_receipts + v_invoices + v_voided > 0 THEN
    PERFORM fin_audit(p_actor, 'sync', 'sync', 'quote_engine', NULL, jsonb_build_object('projects', v_projects, 'receipts', v_receipts,
      'invoices', v_invoices, 'voided', v_voided, 'matched', v_matched), NULL);
  END IF;
  RETURN jsonb_build_object('projects', v_projects, 'receipts', v_receipts, 'invoices', v_invoices, 'voided', v_voided,
    'matched', v_matched, 'problems', v_problems);
END $$;

-- ── Projects: closing ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_project_open_items(p_project UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'receivable', nullif((SELECT coalesce(sum(fin_invoice_outstanding(document_id)), 0) FROM fin_invoice_posts WHERE project_id = p_project), 0),
    'clientMoneyHeld', nullif((SELECT coalesce(sum(fin_receipt_unallocated(id)), 0) FROM fin_receipts WHERE project_id = p_project AND status = 'posted'), 0),
    'unpaidCosts', nullif((SELECT count(DISTINCT e.id) FROM fin_expenses e JOIN fin_expense_allocations a ON a.expense_id = e.id
                           WHERE a.project_id = p_project AND e.status = 'approved' AND NOT e.settled), 0),
    'costsAwaitingApproval', nullif((SELECT count(DISTINCT e.id) FROM fin_expenses e JOIN fin_expense_allocations a ON a.expense_id = e.id
                           WHERE a.project_id = p_project AND e.status IN ('draft', 'submitted')), 0)
  ))
$$;

-- p: { projectId, reason?, force? }  force needs a reason; what was open is kept with it.
CREATE OR REPLACE FUNCTION public.fin_project_close(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_projects; v_open JSONB;
BEGIN
  SELECT * INTO v FROM fin_projects WHERE id = (p ->> 'projectId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'project not found'; END IF;
  IF v.financial_status = 'closed' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'already closed'; END IF;
  v_open := fin_project_open_items(v.id);
  IF v_open <> '{}'::jsonb AND NOT coalesce((p ->> 'force')::boolean, false) THEN
    RAISE EXCEPTION 'fin:open_items' USING DETAIL = v_open::text;
  END IF;
  IF v_open <> '{}'::jsonb THEN PERFORM fin_req_text(p, 'reason', 10); END IF;
  UPDATE fin_projects SET financial_status = 'closed', closed_at = now(), closed_by = p_actor,
    close_reason = nullif(trim(p ->> 'reason'), ''), close_exceptions = nullif(v_open, '{}'::jsonb), updated_at = now()
  WHERE id = v.id;
  PERFORM fin_audit(p_actor, 'project_close', 'project', v.id::text, NULL, jsonb_build_object('openItems', v_open), nullif(trim(p ->> 'reason'), ''));
  RETURN jsonb_build_object('status', 'closed', 'openItems', v_open);
END $$;

-- p: { projectId, reason }
CREATE OR REPLACE FUNCTION public.fin_project_reopen(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_reason TEXT := fin_req_text(p, 'reason', 10);
BEGIN
  UPDATE fin_projects SET financial_status = 'open', closed_at = NULL, closed_by = NULL, updated_at = now()
  WHERE id = (p ->> 'projectId')::uuid AND financial_status = 'closed';
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only a closed project can be reopened'; END IF;
  PERFORM fin_audit(p_actor, 'project_reopen', 'project', p ->> 'projectId', NULL, NULL, v_reason);
  RETURN jsonb_build_object('status', 'open');
END $$;

-- ── Reading ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_account_json(a fin_accounts) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id', a.id, 'code', a.code, 'name', a.name, 'type', a.type, 'parentId', a.parent_id, 'isGroup', a.is_group,
    'systemKey', a.system_key, 'currency', a.currency, 'isMoney', a.is_money, 'moneyKind', a.money_kind, 'institution', a.institution,
    'numberHint', a.number_hint, 'description', a.description, 'status', a.status)
$$;

-- p: { to? } every account with its balance; money accounts also in their own currency
CREATE OR REPLACE FUNCTION public.fin_accounts_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  WITH bal AS (
    SELECT l.account_id,
      sum(l.debit - l.credit) AS net,
      sum(CASE WHEN l.side = 'D' THEN l.amount ELSE -l.amount END) AS native,
      count(*) AS lines
    FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id
    WHERE nullif(p ->> 'to', '') IS NULL OR j.entry_date <= (p ->> 'to')::date
    GROUP BY l.account_id
  )
  SELECT coalesce(jsonb_agg(fin_account_json(a) || jsonb_build_object(
      'balance', CASE WHEN a.type IN ('asset', 'expense') THEN coalesce(b.net, 0) ELSE -coalesce(b.net, 0) END,
      'nativeBalance', CASE WHEN a.is_money THEN coalesce(b.native, 0) END,
      'lines', coalesce(b.lines, 0),
      'access', (SELECT coalesce(jsonb_agg(user_id), '[]') FROM fin_account_access x WHERE x.account_id = a.id))
    ORDER BY a.code), '[]')
  FROM fin_accounts a LEFT JOIN bal b ON b.account_id = a.id
$$;

CREATE OR REPLACE FUNCTION public.fin_entry_json(j fin_journal) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id', j.id, 'number', fin_je(j.seq), 'seq', j.seq, 'date', j.entry_date, 'kind', j.kind, 'memo', j.memo,
    'projectId', j.project_id, 'sourceType', j.source_type, 'sourceId', j.source_id, 'reversesId', j.reverses_id,
    'reversedBy', (SELECT jsonb_build_object('id', r.id, 'number', fin_je(r.seq)) FROM fin_journal r WHERE r.reverses_id = j.id),
    'reason', j.reason, 'createdBy', j.created_by, 'createdByName', (SELECT display_name FROM qe_staff WHERE user_id = j.created_by),
    'createdAt', j.created_at,
    'total', (SELECT sum(debit) FROM fin_journal_lines WHERE journal_id = j.id))
$$;

-- p: { from?, to?, kind?, accountId?, projectId?, q?, limit?, offset? }
CREATE OR REPLACE FUNCTION public.fin_ledger(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE AS $$
DECLARE v_limit INTEGER := least(greatest(coalesce((p ->> 'limit')::int, 50), 1), 200); v_offset INTEGER := greatest(coalesce((p ->> 'offset')::int, 0), 0);
  v_q TEXT := nullif(trim(p ->> 'q'), ''); v_rows JSONB; v_total BIGINT; v_acc UUID := nullif(p ->> 'accountId', '')::uuid;
BEGIN
  WITH hits AS (
    SELECT j.* FROM fin_journal j
    WHERE (nullif(p ->> 'from', '') IS NULL OR j.entry_date >= (p ->> 'from')::date)
      AND (nullif(p ->> 'to', '') IS NULL OR j.entry_date <= (p ->> 'to')::date)
      AND (nullif(p ->> 'kind', '') IS NULL OR j.kind = p ->> 'kind')
      AND (nullif(p ->> 'projectId', '') IS NULL OR j.project_id = (p ->> 'projectId')::uuid
           OR EXISTS (SELECT 1 FROM fin_journal_lines l WHERE l.journal_id = j.id AND l.project_id = (p ->> 'projectId')::uuid))
      AND (v_acc IS NULL OR EXISTS (SELECT 1 FROM fin_journal_lines l WHERE l.journal_id = j.id AND l.account_id = v_acc))
      AND (v_q IS NULL OR j.memo ILIKE '%' || v_q || '%' OR fin_je(j.seq) ILIKE '%' || v_q || '%'
           OR EXISTS (SELECT 1 FROM fin_journal_lines l WHERE l.journal_id = j.id AND (
                l.reference ILIKE '%' || v_q || '%' OR l.counterparty_name ILIKE '%' || v_q || '%'
                OR (v_q ~ '^[0-9]+$' AND (l.amount = v_q::bigint OR l.debit + l.credit = v_q::bigint)))))
  )
  SELECT (SELECT count(*) FROM hits),
    coalesce((SELECT jsonb_agg(x.j ORDER BY x.d DESC, x.s DESC) FROM (
      SELECT fin_entry_json(h) || CASE WHEN v_acc IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
          'accountChange', (SELECT sum(CASE WHEN a.type IN ('asset', 'expense') THEN l.debit - l.credit ELSE l.credit - l.debit END)
                            FROM fin_journal_lines l JOIN fin_accounts a ON a.id = l.account_id WHERE l.journal_id = h.id AND l.account_id = v_acc),
          'accountNative', (SELECT sum(CASE WHEN l.side = 'D' THEN l.amount ELSE -l.amount END)
                            FROM fin_journal_lines l WHERE l.journal_id = h.id AND l.account_id = v_acc)) END
        || jsonb_build_object('accounts', (SELECT jsonb_agg(DISTINCT a.name) FROM fin_journal_lines l JOIN fin_accounts a ON a.id = l.account_id WHERE l.journal_id = h.id))
        AS j, h.entry_date AS d, h.seq AS s
      FROM hits h ORDER BY h.entry_date DESC, h.seq DESC LIMIT v_limit OFFSET v_offset) x), '[]')
  INTO v_total, v_rows;
  RETURN jsonb_build_object('total', v_total, 'rows', v_rows,
    'accountBalance', CASE WHEN v_acc IS NOT NULL THEN fin_balance(v_acc, nullif(p ->> 'to', '')::date) END,
    'accountNativeBalance', CASE WHEN v_acc IS NOT NULL THEN fin_native_balance(v_acc, nullif(p ->> 'to', '')::date) END);
END $$;

-- p: { id }
CREATE OR REPLACE FUNCTION public.fin_entry_get(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT fin_entry_json(j) || jsonb_build_object(
    'lines', (SELECT jsonb_agg(jsonb_build_object('lineNo', l.line_no, 'accountId', l.account_id, 'accountCode', a.code, 'accountName', a.name,
       'debit', l.debit, 'credit', l.credit, 'amount', l.amount, 'currency', l.currency, 'rate', l.fx_rate, 'rateDate', l.fx_rate_date,
       'rateSource', l.fx_source, 'projectId', l.project_id, 'projectNumber', pr.number, 'counterpartyType', l.counterparty_type,
       'counterpartyId', l.counterparty_id, 'counterpartyName', l.counterparty_name, 'reference', l.reference, 'memo', l.memo) ORDER BY l.line_no)
       FROM fin_journal_lines l JOIN fin_accounts a ON a.id = l.account_id LEFT JOIN fin_projects pr ON pr.id = l.project_id WHERE l.journal_id = j.id),
    'reverses', (SELECT jsonb_build_object('id', o.id, 'number', fin_je(o.seq)) FROM fin_journal o WHERE o.id = j.reverses_id),
    'project', (SELECT jsonb_build_object('id', pr.id, 'number', pr.number, 'name', pr.name) FROM fin_projects pr WHERE pr.id = j.project_id),
    'files', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'fileName', f.file_name, 'mime', f.mime, 'size', f.size_bytes)), '[]')
              FROM fin_files f WHERE f.entity_type = 'journal' AND f.entity_id = j.id AND f.removed_at IS NULL))
  FROM fin_journal j WHERE j.id = (p ->> 'id')::uuid
$$;

-- p: { status?: open|paid|overdue|all, projectId?, q? }
CREATE OR REPLACE FUNCTION public.fin_receivables(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  WITH inv AS (
    SELECT i.*, fin_invoice_outstanding(i.document_id) AS outstanding, (SELECT amount FROM fin_invoice_cleared(i.document_id)) AS cleared,
      (SELECT coalesce(sum(amount), 0) FROM fin_credit_notes c WHERE c.document_id = i.document_id) AS credited,
      pr.number AS project_number, pr.name AS project_name
    FROM fin_invoice_posts i LEFT JOIN fin_projects pr ON pr.id = i.project_id
    WHERE (nullif(p ->> 'projectId', '') IS NULL OR i.project_id = (p ->> 'projectId')::uuid)
      AND (nullif(trim(p ->> 'q'), '') IS NULL OR i.number ILIKE '%' || trim(p ->> 'q') || '%' OR i.client_name ILIKE '%' || trim(p ->> 'q') || '%')
  ), rec AS (
    SELECT r.*, fin_receipt_unallocated(r.id) AS unallocated, a.name AS account_name, pr.number AS project_number
    FROM fin_receipts r JOIN fin_accounts a ON a.id = r.account_id LEFT JOIN fin_projects pr ON pr.id = r.project_id
    WHERE (nullif(p ->> 'projectId', '') IS NULL OR r.project_id = (p ->> 'projectId')::uuid)
      AND (nullif(trim(p ->> 'q'), '') IS NULL OR r.number ILIKE '%' || trim(p ->> 'q') || '%' OR r.payer_name ILIKE '%' || trim(p ->> 'q') || '%'
           OR r.reference ILIKE '%' || trim(p ->> 'q') || '%')
  )
  SELECT jsonb_build_object(
    'invoices', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'documentId', document_id, 'number', number, 'clientName', client_name, 'projectId', project_id, 'projectNumber', project_number,
        'projectName', project_name, 'amount', amount, 'currency', currency, 'net', net, 'vat', vat, 'reporting', reporting,
        'cleared', cleared, 'credited', credited, 'outstanding', outstanding, 'issuedOn', issued_on, 'dueOn', due_on,
        'void', void_journal_id IS NOT NULL, 'journalId', journal_id,
        'daysOverdue', CASE WHEN outstanding > 0 AND due_on < fin_today() THEN fin_today() - due_on ELSE 0 END,
        'status', CASE WHEN void_journal_id IS NOT NULL THEN 'void' WHEN outstanding = 0 THEN 'paid'
                       WHEN due_on < fin_today() THEN 'overdue' WHEN cleared > 0 THEN 'part_paid' ELSE 'open' END)
      ORDER BY issued_on DESC, number DESC) FROM inv
      WHERE coalesce(p ->> 'status', 'all') = 'all'
         OR (p ->> 'status' = 'open' AND outstanding > 0)
         OR (p ->> 'status' = 'paid' AND outstanding = 0 AND void_journal_id IS NULL)
         OR (p ->> 'status' = 'overdue' AND outstanding > 0 AND due_on < fin_today())), '[]'),
    'receipts', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'number', number, 'receivedOn', received_on, 'amount', amount, 'currency', currency, 'accountId', account_id,
        'accountName', account_name, 'method', method, 'reference', reference, 'payerName', payer_name, 'projectId', project_id,
        'projectNumber', project_number, 'fromQuoteEngine', qe_payment_id IS NOT NULL, 'unallocated', unallocated, 'status', status,
        'journalId', journal_id, 'note', note) ORDER BY received_on DESC, number DESC) FROM rec), '[]'),
    'aging', (SELECT jsonb_build_object(
        'current', coalesce(sum(CASE WHEN due_on IS NULL OR due_on >= fin_today() THEN outstanding END), 0),
        'd1_30', coalesce(sum(CASE WHEN fin_today() - due_on BETWEEN 1 AND 30 THEN outstanding END), 0),
        'd31_60', coalesce(sum(CASE WHEN fin_today() - due_on BETWEEN 31 AND 60 THEN outstanding END), 0),
        'd61_90', coalesce(sum(CASE WHEN fin_today() - due_on BETWEEN 61 AND 90 THEN outstanding END), 0),
        'over90', coalesce(sum(CASE WHEN fin_today() - due_on > 90 THEN outstanding END), 0),
        'currency', fin_reporting_currency(), 'note', 'Outstanding in each invoice''s currency; only KES invoices are summed here')
      FROM inv WHERE void_journal_id IS NULL AND currency = fin_reporting_currency()),
    'unmatchedDocuments', (SELECT count(*) FROM qe_documents d WHERE d.kind = 'invoice' AND d.status = 'issued'
                           AND NOT EXISTS (SELECT 1 FROM fin_invoice_posts f WHERE f.document_id = d.id)))
$$;

-- p: { status?, mine?, projectId?, q?, limit?, offset? }
CREATE OR REPLACE FUNCTION public.fin_expenses_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  WITH hits AS (
    SELECT e.*, c.name AS category_name, ma.name AS account_name,
      (SELECT count(*) FROM fin_files f WHERE f.entity_type = 'expense' AND f.entity_id = e.id AND f.removed_at IS NULL) AS files,
      (SELECT count(*) FROM fin_approvals ap WHERE ap.entity_type = 'expense' AND ap.entity_id = e.id AND ap.round = e.round AND ap.decision = 'approve') AS approvals
    FROM fin_expenses e JOIN fin_accounts c ON c.id = e.category_id LEFT JOIN fin_accounts ma ON ma.id = e.account_id
    WHERE (nullif(p ->> 'status', '') IS NULL OR p ->> 'status' = 'all'
           OR (p ->> 'status' = 'unpaid' AND e.status = 'approved' AND NOT e.settled)
           OR e.status = p ->> 'status')
      AND (NOT coalesce((p ->> 'mine')::boolean, false) OR e.created_by = p_actor OR e.paid_by_user = p_actor)
      AND (nullif(p ->> 'projectId', '') IS NULL OR EXISTS (SELECT 1 FROM fin_expense_allocations a WHERE a.expense_id = e.id AND a.project_id = (p ->> 'projectId')::uuid))
      AND (nullif(trim(p ->> 'q'), '') IS NULL OR e.title ILIKE '%' || trim(p ->> 'q') || '%' OR e.vendor ILIKE '%' || trim(p ->> 'q') || '%'
           OR e.number ILIKE '%' || trim(p ->> 'q') || '%' OR e.reference ILIKE '%' || trim(p ->> 'q') || '%')
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM hits), 'rows', coalesce((SELECT jsonb_agg(x.j ORDER BY x.d DESC, x.n DESC) FROM (
    SELECT jsonb_build_object('id', id, 'number', number, 'title', title, 'categoryId', category_id, 'categoryName', category_name,
      'vendor', vendor, 'amount', amount, 'currency', currency, 'incurredOn', incurred_on, 'dueOn', due_on, 'funding', funding,
      'accountName', account_name, 'paidByUser', paid_by_user, 'paidByName', coalesce(paid_by_name, (SELECT display_name FROM qe_staff WHERE user_id = paid_by_user)),
      'status', status, 'settled', settled, 'reportingAmount', reporting_amount, 'files', files, 'approvals', approvals,
      'createdBy', created_by, 'createdByName', (SELECT display_name FROM qe_staff WHERE user_id = created_by), 'createdAt', created_at) AS j,
      incurred_on AS d, number AS n
    FROM hits ORDER BY incurred_on DESC, number DESC
    LIMIT least(greatest(coalesce((p ->> 'limit')::int, 50), 1), 200) OFFSET greatest(coalesce((p ->> 'offset')::int, 0), 0)) x), '[]'))
$$;

-- p: { id }
CREATE OR REPLACE FUNCTION public.fin_expense_get(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT to_jsonb(e) || jsonb_build_object(
    'categoryName', (SELECT name FROM fin_accounts WHERE id = e.category_id),
    'accountName', (SELECT name FROM fin_accounts WHERE id = e.account_id),
    'settledAccountName', (SELECT name FROM fin_accounts WHERE id = e.settled_account_id),
    'paidByDisplay', coalesce(e.paid_by_name, (SELECT display_name FROM qe_staff WHERE user_id = e.paid_by_user)),
    'createdByName', (SELECT display_name FROM qe_staff WHERE user_id = e.created_by),
    'allocations', (SELECT coalesce(jsonb_agg(jsonb_build_object('lineNo', a.line_no, 'projectId', a.project_id, 'projectNumber', pr.number,
        'projectName', pr.name, 'department', a.department, 'amount', a.amount) ORDER BY a.line_no), '[]')
      FROM fin_expense_allocations a LEFT JOIN fin_projects pr ON pr.id = a.project_id WHERE a.expense_id = e.id),
    'approvalsList', (SELECT coalesce(jsonb_agg(jsonb_build_object('round', ap.round, 'decision', ap.decision, 'actor', ap.actor,
        'actorName', coalesce(ap.actor_name, (SELECT display_name FROM qe_staff WHERE user_id = ap.actor)), 'reason', ap.reason, 'at', ap.at) ORDER BY ap.at), '[]')
      FROM fin_approvals ap WHERE ap.entity_type = 'expense' AND ap.entity_id = e.id),
    'approvalsNeeded', CASE WHEN (SELECT second_approval_over FROM fin_settings WHERE id) IS NOT NULL
        AND coalesce(e.reporting_amount, fin_to_reporting(e.amount, e.currency, coalesce((fin_rate_on(e.currency, e.incurred_on)).rate, 1)))
            > (SELECT second_approval_over FROM fin_settings WHERE id) THEN 2 ELSE 1 END,
    'files', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'fileName', f.file_name, 'mime', f.mime, 'size', f.size_bytes,
        'uploadedAt', f.uploaded_at) ORDER BY f.uploaded_at), '[]') FROM fin_files f WHERE f.entity_type = 'expense' AND f.entity_id = e.id AND f.removed_at IS NULL),
    'entries', (SELECT coalesce(jsonb_agg(fin_entry_json(j) ORDER BY j.seq), '[]') FROM fin_journal j WHERE j.source_type = 'fin_expense' AND j.source_id = e.id::text
               OR j.reverses_id IN (SELECT id FROM fin_journal WHERE source_type = 'fin_expense' AND source_id = e.id::text)),
    'history', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action, 'actor', l.actor,
        'actorName', (SELECT display_name FROM qe_staff WHERE user_id = l.actor), 'reason', l.reason) ORDER BY l.at), '[]')
      FROM fin_audit_log l WHERE l.entity_type = 'expense' AND l.entity_id = e.id::text))
  FROM fin_expenses e WHERE e.id = (p ->> 'id')::uuid
$$;

-- Money figures for a project, in reporting units
CREATE OR REPLACE FUNCTION public.fin_project_figures(p_project UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  WITH l AS (
    SELECT a.type, a.system_key, a.parent_id, l.debit, l.credit FROM fin_journal_lines l JOIN fin_accounts a ON a.id = l.account_id
    WHERE l.project_id = p_project
  )
  SELECT jsonb_build_object(
    'revenue', coalesce((SELECT sum(credit - debit) FROM l WHERE type = 'income'), 0),
    'directCosts', coalesce((SELECT sum(debit - credit) FROM l WHERE type = 'expense' AND parent_id = (SELECT id FROM fin_accounts WHERE system_key = 'g_production')), 0),
    'otherCosts', coalesce((SELECT sum(debit - credit) FROM l WHERE type = 'expense' AND parent_id IS DISTINCT FROM (SELECT id FROM fin_accounts WHERE system_key = 'g_production')), 0),
    'invoiced', coalesce((SELECT sum(reporting) FROM fin_invoice_posts WHERE project_id = p_project AND void_journal_id IS NULL), 0),
    'collected', coalesce((SELECT sum(reporting) FROM fin_receipts WHERE project_id = p_project AND status = 'posted'), 0)
               - coalesce((SELECT sum(rf.reporting) FROM fin_refunds rf JOIN fin_receipts r ON r.id = rf.receipt_id WHERE r.project_id = p_project), 0),
    'receivable', coalesce((SELECT sum(debit - credit) FROM l WHERE system_key = 'receivables'), 0),
    'clientMoneyHeld', coalesce((SELECT sum(credit - debit) FROM l WHERE system_key = 'deposits_held'), 0),
    'unpaidCosts', coalesce((SELECT sum(fin_share(e.reporting_amount, e.amount, 0, a.amount)) FROM fin_expenses e JOIN fin_expense_allocations a ON a.expense_id = e.id
                    WHERE a.project_id = p_project AND e.status = 'approved' AND NOT e.settled), 0),
    'pendingCosts', coalesce((SELECT sum(a.amount) FROM fin_expenses e JOIN fin_expense_allocations a ON a.expense_id = e.id
                    WHERE a.project_id = p_project AND e.status IN ('draft', 'submitted') AND e.currency = fin_reporting_currency()), 0),
    'budget', coalesce((SELECT sum(amount) FROM fin_project_budget_lines WHERE project_id = p_project AND removed_at IS NULL), 0))
$$;

CREATE OR REPLACE FUNCTION public.fin_project_json(pr fin_projects) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id', pr.id, 'number', pr.number, 'name', pr.name, 'jobId', pr.job_id, 'jobRef', j.ref, 'jobStatus', j.status,
    'clientName', pr.client_name, 'service', pr.service, 'currency', pr.currency,
    'contractValue', coalesce(j.price::bigint, pr.contract_value), 'revenueAccountId', pr.revenue_account_id,
    'stage', CASE WHEN j.id IS NOT NULL THEN j.status ELSE pr.stage END, 'financialStatus', pr.financial_status,
    'closedAt', pr.closed_at, 'closeReason', pr.close_reason, 'closeExceptions', pr.close_exceptions,
    'managerId', pr.manager_id, 'acquisitionSource', pr.acquisition_source, 'notes', pr.notes, 'createdAt', pr.created_at,
    'shootDate', j.shoot_date, 'deliveredAt', j.delivered_at)
  FROM (SELECT 1) x LEFT JOIN qe_jobs j ON j.id = pr.job_id
$$;

-- p: { q?, status?: open|closed|all, limit?, offset? }
CREATE OR REPLACE FUNCTION public.fin_projects_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  WITH hits AS (
    SELECT pr.* FROM fin_projects pr
    WHERE (coalesce(p ->> 'status', 'all') = 'all' OR pr.financial_status = p ->> 'status')
      AND (nullif(trim(p ->> 'q'), '') IS NULL OR pr.name ILIKE '%' || trim(p ->> 'q') || '%' OR pr.number ILIKE '%' || trim(p ->> 'q') || '%'
           OR pr.client_name ILIKE '%' || trim(p ->> 'q') || '%')
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM hits), 'rows', coalesce((SELECT jsonb_agg(x.j ORDER BY x.c DESC) FROM (
    SELECT fin_project_json(h) || jsonb_build_object('figures', fin_project_figures(h.id)) AS j, h.created_at AS c
    FROM hits h ORDER BY h.created_at DESC
    LIMIT least(greatest(coalesce((p ->> 'limit')::int, 50), 1), 200) OFFSET greatest(coalesce((p ->> 'offset')::int, 0), 0)) x), '[]'))
$$;

-- p: { id }  The project's whole financial workspace
CREATE OR REPLACE FUNCTION public.fin_project_get(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT fin_project_json(pr) || jsonb_build_object(
    'figures', fin_project_figures(pr.id),
    'openItems', fin_project_open_items(pr.id),
    'budget', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'accountId', b.account_id, 'accountName', a.name, 'label', b.label,
        'amount', b.amount,
        'actual', (SELECT coalesce(sum(l.debit - l.credit), 0) FROM fin_journal_lines l WHERE l.project_id = pr.id AND l.account_id = b.account_id))
        ORDER BY a.code), '[]') FROM fin_project_budget_lines b JOIN fin_accounts a ON a.id = b.account_id WHERE b.project_id = pr.id AND b.removed_at IS NULL),
    'costsByCategory', (SELECT coalesce(jsonb_agg(jsonb_build_object('accountId', a.id, 'accountName', a.name, 'amount', s.amt) ORDER BY s.amt DESC), '[]')
      FROM (SELECT l.account_id, sum(l.debit - l.credit) AS amt FROM fin_journal_lines l JOIN fin_accounts x ON x.id = l.account_id
            WHERE l.project_id = pr.id AND x.type = 'expense' GROUP BY l.account_id HAVING sum(l.debit - l.credit) <> 0) s JOIN fin_accounts a ON a.id = s.account_id),
    'receivables', fin_receivables(jsonb_build_object('projectId', pr.id), p_actor),
    'expenses', (fin_expenses_list(jsonb_build_object('projectId', pr.id, 'limit', 200), p_actor)) -> 'rows',
    'jobCosts', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'label', c.label, 'amount', c.amount, 'createdAt', c.created_at) ORDER BY c.created_at), '[]')
      FROM qe_job_costs c WHERE c.job_id = pr.job_id),
    'entries', (SELECT coalesce(jsonb_agg(fin_entry_json(j) ORDER BY j.entry_date DESC, j.seq DESC), '[]') FROM fin_journal j
      WHERE j.project_id = pr.id OR EXISTS (SELECT 1 FROM fin_journal_lines l WHERE l.journal_id = j.id AND l.project_id = pr.id)),
    'history', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action, 'actor', l.actor,
        'actorName', (SELECT display_name FROM qe_staff WHERE user_id = l.actor), 'reason', l.reason, 'after', l.after) ORDER BY l.at DESC), '[]')
      FROM fin_audit_log l WHERE l.entity_type = 'project' AND l.entity_id = pr.id::text))
  FROM fin_projects pr WHERE pr.id = (p ->> 'id')::uuid
$$;

-- p: { from, to }  (defaults: this month). Everything the Overview shows.
CREATE OR REPLACE FUNCTION public.fin_overview(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_to DATE := coalesce(nullif(p ->> 'to', '')::date, fin_today());
  v_from DATE := coalesce(nullif(p ->> 'from', '')::date, date_trunc('month', v_to)::date);
  v_prod UUID := (SELECT id FROM fin_accounts WHERE system_key = 'g_production');
  v_fx UUID := (SELECT id FROM fin_accounts WHERE system_key = 'fx_difference');
  v_cash BIGINT; v_out JSONB; v_rev BIGINT; v_direct BIGINT; v_opex BIGINT; v_fxamt BIGINT;
BEGIN
  SELECT coalesce(sum(fin_balance(id, v_to)), 0) INTO v_cash FROM fin_accounts WHERE is_money;
  WITH pl AS (
    SELECT a.type, a.id AS account_id, a.parent_id, l.debit, l.credit FROM fin_journal_lines l
    JOIN fin_journal j ON j.id = l.journal_id JOIN fin_accounts a ON a.id = l.account_id
    WHERE j.entry_date BETWEEN v_from AND v_to AND a.type IN ('income', 'expense')
  )
  SELECT coalesce(sum(CASE WHEN type = 'income' THEN credit - debit END), 0),
         coalesce(sum(CASE WHEN type = 'expense' AND parent_id = v_prod THEN debit - credit END), 0),
         coalesce(sum(CASE WHEN type = 'expense' AND parent_id IS DISTINCT FROM v_prod AND account_id <> v_fx THEN debit - credit END), 0),
         coalesce(sum(CASE WHEN account_id = v_fx THEN debit - credit END), 0)
  INTO v_rev, v_direct, v_opex, v_fxamt FROM pl;

  v_out := jsonb_build_object(
    'from', v_from, 'to', v_to, 'currency', fin_reporting_currency(),
    'cash', v_cash,
    'accounts', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'moneyKind', money_kind, 'currency', currency,
        'balance', fin_balance(id, v_to), 'nativeBalance', fin_native_balance(id, v_to)) ORDER BY code), '[]')
      FROM fin_accounts WHERE is_money AND (status = 'active' OR fin_native_balance(id, v_to) <> 0)),
    'receivables', fin_balance(fin_account_id('receivables'), v_to),
    'clientMoneyHeld', fin_balance(fin_account_id('deposits_held'), v_to),
    'payables', fin_balance(fin_account_id('payables'), v_to),
    'owedToPeople', fin_balance(fin_account_id('owed_people'), v_to),
    'vatPayable', fin_balance(fin_account_id('vat_payable'), v_to),
    'revenue', v_rev, 'directCosts', v_direct, 'operatingCosts', v_opex, 'fxDifference', v_fxamt,
    'grossProfit', v_rev - v_direct, 'operatingProfit', v_rev - v_direct - v_opex, 'netProfit', v_rev - v_direct - v_opex - v_fxamt,
    'collected', (SELECT coalesce(sum(reporting), 0) FROM fin_receipts WHERE status = 'posted' AND received_on BETWEEN v_from AND v_to)
               - (SELECT coalesce(sum(reporting), 0) FROM fin_refunds WHERE refunded_on BETWEEN v_from AND v_to),
    'pendingApproval', (SELECT coalesce(jsonb_object_agg(currency, amt), '{}') FROM
      (SELECT currency, sum(amount) AS amt FROM fin_expenses WHERE status = 'submitted' GROUP BY currency) s),
    'pendingApprovalCount', (SELECT count(*) FROM fin_expenses WHERE status = 'submitted'),
    'overdue', (SELECT coalesce(jsonb_agg(x ORDER BY (x ->> 'daysOverdue')::int DESC), '[]') FROM (
        SELECT jsonb_build_object('documentId', i.document_id, 'number', i.number, 'clientName', i.client_name, 'outstanding', fin_invoice_outstanding(i.document_id),
          'currency', i.currency, 'dueOn', i.due_on, 'daysOverdue', fin_today() - i.due_on) AS x
        FROM fin_invoice_posts i WHERE i.void_journal_id IS NULL AND i.due_on < fin_today() AND fin_invoice_outstanding(i.document_id) > 0
        LIMIT 20) y),
    'upcoming', (SELECT coalesce(jsonb_agg(x ORDER BY x ->> 'dueOn'), '[]') FROM (
        SELECT jsonb_build_object('type', 'bill', 'id', e.id, 'number', e.number, 'title', e.title, 'amount', e.amount, 'currency', e.currency,
          'dueOn', coalesce(e.due_on, e.incurred_on), 'funding', e.funding,
          'who', coalesce(e.vendor, e.paid_by_name, (SELECT display_name FROM qe_staff WHERE user_id = e.paid_by_user))) AS x
        FROM fin_expenses e WHERE e.status = 'approved' AND NOT e.settled LIMIT 20) y),
    'expensesByCategory', (SELECT coalesce(jsonb_agg(jsonb_build_object('accountId', a.id, 'name', a.name, 'parentName', pa.name, 'amount', s.amt) ORDER BY s.amt DESC), '[]')
      FROM (SELECT l.account_id, sum(l.debit - l.credit) AS amt FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id
            JOIN fin_accounts a ON a.id = l.account_id WHERE a.type = 'expense' AND a.id <> v_fx AND j.entry_date BETWEEN v_from AND v_to
            GROUP BY l.account_id HAVING sum(l.debit - l.credit) <> 0) s
      JOIN fin_accounts a ON a.id = s.account_id LEFT JOIN fin_accounts pa ON pa.id = a.parent_id),
    'revenueByService', (SELECT coalesce(jsonb_agg(jsonb_build_object('service', s.service, 'amount', s.amt) ORDER BY s.amt DESC), '[]')
      FROM (SELECT coalesce(pr.service, 'No project') AS service, sum(l.credit - l.debit) AS amt FROM fin_journal_lines l
            JOIN fin_journal j ON j.id = l.journal_id JOIN fin_accounts a ON a.id = l.account_id LEFT JOIN fin_projects pr ON pr.id = l.project_id
            WHERE a.type = 'income' AND j.entry_date BETWEEN v_from AND v_to GROUP BY 1 HAVING sum(l.credit - l.debit) <> 0) s),
    'revenueBySource', (SELECT coalesce(jsonb_agg(jsonb_build_object('source', s.source, 'amount', s.amt) ORDER BY s.amt DESC), '[]')
      FROM (SELECT coalesce(pr.acquisition_source, 'Not recorded') AS source, sum(l.credit - l.debit) AS amt FROM fin_journal_lines l
            JOIN fin_journal j ON j.id = l.journal_id JOIN fin_accounts a ON a.id = l.account_id LEFT JOIN fin_projects pr ON pr.id = l.project_id
            WHERE a.type = 'income' AND j.entry_date BETWEEN v_from AND v_to GROUP BY 1 HAVING sum(l.credit - l.debit) <> 0) s),
    'topProjects', (SELECT coalesce(jsonb_agg(x ORDER BY (x ->> 'profit')::bigint DESC), '[]') FROM (
        SELECT jsonb_build_object('id', pr.id, 'number', pr.number, 'name', pr.name, 'revenue', s.rev, 'costs', s.cost, 'profit', s.rev - s.cost) AS x
        FROM (SELECT l.project_id, sum(CASE WHEN a.type = 'income' THEN l.credit - l.debit ELSE 0 END) AS rev,
                     sum(CASE WHEN a.type = 'expense' THEN l.debit - l.credit ELSE 0 END) AS cost
              FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id JOIN fin_accounts a ON a.id = l.account_id
              WHERE l.project_id IS NOT NULL AND j.entry_date BETWEEN v_from AND v_to GROUP BY l.project_id) s
        JOIN fin_projects pr ON pr.id = s.project_id ORDER BY s.rev - s.cost DESC LIMIT 5) y),
    'monthly', (SELECT coalesce(jsonb_agg(jsonb_build_object('month', m.month, 'revenue', m.rev, 'expenses', m.exp, 'cash',
        (SELECT coalesce(sum(fin_balance(id, (m.month + interval '1 month - 1 day')::date)), 0) FROM fin_accounts WHERE is_money)) ORDER BY m.month), '[]')
      FROM (SELECT gs::date AS month,
              (SELECT coalesce(sum(l.credit - l.debit), 0) FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id JOIN fin_accounts a ON a.id = l.account_id
               WHERE a.type = 'income' AND date_trunc('month', j.entry_date) = gs) AS rev,
              (SELECT coalesce(sum(l.debit - l.credit), 0) FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id JOIN fin_accounts a ON a.id = l.account_id
               WHERE a.type = 'expense' AND date_trunc('month', j.entry_date) = gs) AS exp
            FROM generate_series(date_trunc('month', v_to) - interval '11 months', date_trunc('month', v_to), interval '1 month') gs) m),
    'recent', (SELECT coalesce(jsonb_agg(fin_entry_json(j) ORDER BY j.seq DESC), '[]') FROM (SELECT * FROM fin_journal ORDER BY seq DESC LIMIT 8) j),
    'notInLedger', jsonb_build_object(
      'payments', (SELECT count(*) FROM qe_payments q WHERE q.status = 'success' AND (q.provider = 'manual' OR q.live)
                   AND NOT EXISTS (SELECT 1 FROM fin_receipts r WHERE r.qe_payment_id = q.id)
                   AND ((SELECT sync_from FROM fin_settings WHERE id) IS NULL
                        OR (coalesce(q.paid_at, q.processed_at, q.created_at) AT TIME ZONE 'Africa/Nairobi')::date >= (SELECT sync_from FROM fin_settings WHERE id))),
      'invoices', (SELECT count(*) FROM qe_documents d WHERE d.kind = 'invoice' AND d.status = 'issued' AND d.amount > 0
                   AND NOT EXISTS (SELECT 1 FROM fin_invoice_posts f WHERE f.document_id = d.id)
                   AND ((SELECT sync_from FROM fin_settings WHERE id) IS NULL
                        OR (d.created_at AT TIME ZONE 'Africa/Nairobi')::date >= (SELECT sync_from FROM fin_settings WHERE id))),
      'jobs', (SELECT count(*) FROM qe_jobs j WHERE NOT EXISTS (SELECT 1 FROM fin_projects f WHERE f.job_id = j.id))),
    'lowCashAlert', (SELECT low_cash_alert FROM fin_settings WHERE id),
    'entries', (SELECT count(*) FROM fin_journal)
  );
  -- What is free to spend: cash less what is already owed out (bills, people, VAT)
  v_out := v_out || jsonb_build_object('available',
    v_cash - (v_out ->> 'payables')::bigint - (v_out ->> 'owedToPeople')::bigint - (v_out ->> 'vatPayable')::bigint);
  RETURN v_out;
END $$;

-- Months with their status and number of entries (last 24 months and any locked month)
CREATE OR REPLACE FUNCTION public.fin_periods_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('month', m.month, 'status', coalesce(fp.status, 'open'), 'changedAt', fp.changed_at,
      'changedBy', fp.changed_by, 'changedByName', (SELECT display_name FROM qe_staff WHERE user_id = fp.changed_by),
      'entries', (SELECT count(*) FROM fin_journal j WHERE date_trunc('month', j.entry_date) = m.month),
      'events', (SELECT coalesce(jsonb_agg(jsonb_build_object('action', e.action, 'reason', e.reason, 'at', e.at,
          'actorName', (SELECT display_name FROM qe_staff WHERE user_id = e.actor)) ORDER BY e.at DESC), '[]') FROM fin_period_events e WHERE e.month = m.month))
    ORDER BY m.month DESC), '[]')
  FROM (SELECT DISTINCT x::date AS month FROM (
          SELECT generate_series(date_trunc('month', fin_today()) - interval '23 months', date_trunc('month', fin_today()), interval '1 month') AS x
          UNION SELECT month FROM fin_periods) s) m
  LEFT JOIN fin_periods fp ON fp.month = m.month
$$;

CREATE OR REPLACE FUNCTION public.fin_settings_get(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'settings', (SELECT to_jsonb(s) FROM fin_settings s WHERE id),
    'currencies', (SELECT jsonb_agg(jsonb_build_object('code', code, 'name', name, 'exponent', exponent, 'active', active,
        'latestRate', (SELECT jsonb_build_object('rate', r.rate, 'date', r.rate_date, 'source', r.source)
                       FROM fin_fx_rates r WHERE r.currency = c.code ORDER BY rate_date DESC, created_at DESC LIMIT 1)) ORDER BY code) FROM fin_currencies c),
    'rates', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'currency', currency, 'date', rate_date, 'rate', rate, 'source', source,
        'note', note, 'createdAt', created_at, 'createdByName', (SELECT display_name FROM qe_staff WHERE user_id = r.created_by))
        ORDER BY rate_date DESC, created_at DESC), '[]') FROM (SELECT * FROM fin_fx_rates ORDER BY rate_date DESC, created_at DESC LIMIT 200) r),
    'history', (SELECT coalesce(jsonb_agg(jsonb_build_object('version', version, 'reason', reason, 'changedAt', changed_at,
        'changedByName', (SELECT display_name FROM qe_staff WHERE user_id = h.changed_by)) ORDER BY version DESC), '[]') FROM fin_settings_history h))
$$;

-- p: { entityType?, entityId?, limit?, offset? }
CREATE OR REPLACE FUNCTION public.fin_audit_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'at', l.at, 'actor', l.actor, 'actorName', (SELECT display_name FROM qe_staff WHERE user_id = l.actor),
      'action', l.action, 'entityType', l.entity_type, 'entityId', l.entity_id, 'before', l.before, 'after', l.after, 'reason', l.reason) ORDER BY l.id DESC), '[]')
  FROM (SELECT * FROM fin_audit_log
        WHERE (nullif(p ->> 'entityType', '') IS NULL OR entity_type = p ->> 'entityType')
          AND (nullif(p ->> 'entityId', '') IS NULL OR entity_id = p ->> 'entityId')
        ORDER BY id DESC LIMIT least(greatest(coalesce((p ->> 'limit')::int, 100), 1), 500) OFFSET greatest(coalesce((p ->> 'offset')::int, 0), 0)) l
$$;

-- Register a stored file. p: { entityType, entityId, storageKey, fileName, mime, size, sha256 }
CREATE OR REPLACE FUNCTION public.fin_file_add(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_files;
BEGIN
  IF p ->> 'entityType' = 'expense' AND NOT EXISTS (SELECT 1 FROM fin_expenses WHERE id = (p ->> 'entityId')::uuid) THEN
    RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'expense not found';
  END IF;
  INSERT INTO fin_files (entity_type, entity_id, storage_key, file_name, mime, size_bytes, sha256, uploaded_by)
  VALUES (p ->> 'entityType', (p ->> 'entityId')::uuid, p ->> 'storageKey', left(p ->> 'fileName', 200), p ->> 'mime',
    (p ->> 'size')::int, p ->> 'sha256', p_actor)
  RETURNING * INTO v;
  PERFORM fin_audit(p_actor, 'file_add', p ->> 'entityType', p ->> 'entityId', NULL, jsonb_build_object('file', v.id, 'name', v.file_name), NULL);
  RETURN to_jsonb(v);
END $$;

-- p: { id, reason }. The record stays (removed_at), the file stays in storage.
CREATE OR REPLACE FUNCTION public.fin_file_remove(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_files;
BEGIN
  UPDATE fin_files SET removed_at = now(), removed_by = p_actor WHERE id = (p ->> 'id')::uuid AND removed_at IS NULL RETURNING * INTO v;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'file not found'; END IF;
  PERFORM fin_audit(p_actor, 'file_remove', v.entity_type, v.entity_id::text, jsonb_build_object('file', v.id, 'name', v.file_name), NULL, fin_req_text(p, 'reason', 3));
  RETURN to_jsonb(v);
END $$;

CREATE OR REPLACE FUNCTION public.fin_file_get(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$ SELECT to_jsonb(f) FROM fin_files f WHERE f.id = (p ->> 'id')::uuid AND f.removed_at IS NULL $$;

-- Every account's total debits and credits; they must be equal
CREATE OR REPLACE FUNCTION public.fin_trial_balance(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'rows', coalesce((SELECT jsonb_agg(jsonb_build_object('code', a.code, 'name', a.name, 'type', a.type, 'debit', s.dr, 'credit', s.cr) ORDER BY a.code)
      FROM (SELECT l.account_id, sum(l.debit) AS dr, sum(l.credit) AS cr FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id
            WHERE nullif(p ->> 'to', '') IS NULL OR j.entry_date <= (p ->> 'to')::date GROUP BY l.account_id) s
      JOIN fin_accounts a ON a.id = s.account_id), '[]'),
    'debit', (SELECT coalesce(sum(debit), 0) FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id
              WHERE nullif(p ->> 'to', '') IS NULL OR j.entry_date <= (p ->> 'to')::date),
    'credit', (SELECT coalesce(sum(credit), 0) FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id
               WHERE nullif(p ->> 'to', '') IS NULL OR j.entry_date <= (p ->> 'to')::date))
$$;

-- Every journal line in a date range, for the CSV export. p: { from, to }
CREATE OR REPLACE FUNCTION public.fin_ledger_lines(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'entry', fin_je(j.seq), 'date', j.entry_date, 'kind', j.kind, 'memo', j.memo, 'reason', j.reason,
      'reverses', (SELECT fin_je(o.seq) FROM fin_journal o WHERE o.id = j.reverses_id),
      'line', l.line_no, 'accountCode', a.code, 'accountName', a.name, 'debit', l.debit, 'credit', l.credit,
      'amount', l.amount, 'currency', l.currency, 'rate', l.fx_rate, 'rateDate', l.fx_rate_date, 'rateSource', l.fx_source,
      'project', pr.number, 'counterparty', l.counterparty_name, 'reference', l.reference, 'lineMemo', l.memo,
      'createdBy', coalesce((SELECT display_name FROM qe_staff WHERE user_id = j.created_by), j.created_by::text), 'createdAt', j.created_at)
    ORDER BY j.entry_date, j.seq, l.line_no), '[]')
  FROM fin_journal j JOIN fin_journal_lines l ON l.journal_id = j.id JOIN fin_accounts a ON a.id = l.account_id
  LEFT JOIN fin_projects pr ON pr.id = l.project_id
  WHERE j.entry_date BETWEEN (p ->> 'from')::date AND (p ->> 'to')::date
$$;

-- ── Lock down ────────────────────────────────────────────────────────────
DO $$
DECLARE f RECORD;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname LIKE 'fin\_%' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f.sig); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig); END IF;
  END LOOP;
END $$;

COMMIT;
