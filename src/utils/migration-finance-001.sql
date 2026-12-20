-- Finance, migration 001: the ledger.
-- Currencies, exchange rates, the chart of accounts, accounting periods,
-- the double-entry journal, approvals, files and the finance audit log.
-- Rollback: migration-finance-001.down.sql
--
-- Only NEW tables (prefix fin_); no existing table is changed.
--
-- Money: every amount is an integer in the currency's smallest unit as this
-- codebase already uses it: whole KES, whole TZS, USD cents (fin_currencies.exponent).
-- Reporting amounts (debit, credit) are in the reporting currency, KES by default.
-- Exchange rates are NUMERIC (exact decimal), never floating point.
--
-- Posted journal entries can never be changed or deleted (triggers below).
-- A mistake is corrected by a reversing entry, which keeps both on record.
--
-- People (created_by, actor) are stored as auth user ids WITHOUT a foreign key,
-- so a person leaving (their login deleted) never deletes or blocks history.
--
-- RLS is enabled on every table with NO policies: only the backend's service
-- role can read or write. Every function is revoked from anon and authenticated.
-- Run in the Supabase SQL editor, after the quote-engine and documents migrations.

BEGIN;

-- ── Currencies and exchange rates ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.fin_currencies (
  code      TEXT PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  name      TEXT     NOT NULL,
  exponent  SMALLINT NOT NULL CHECK (exponent BETWEEN 0 AND 3),   -- 0 = whole units, 2 = cents
  active    BOOLEAN  NOT NULL DEFAULT true
);
ALTER TABLE public.fin_currencies ENABLE ROW LEVEL SECURITY;
-- KES and TZS in whole units and USD in cents, as the quote engine stores them
INSERT INTO public.fin_currencies (code, name, exponent) VALUES
  ('KES', 'Kenyan shilling', 0),
  ('TZS', 'Tanzanian shilling', 0),
  ('UGX', 'Ugandan shilling', 0),
  ('USD', 'US dollar', 2),
  ('EUR', 'Euro', 2),
  ('GBP', 'British pound', 2)
ON CONFLICT (code) DO NOTHING;

-- One row per rate as it was entered. Rows are never changed: a correction is a
-- newer row for the same day, and entries already posted keep the rate they used.
CREATE TABLE IF NOT EXISTS public.fin_fx_rates (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  currency    TEXT          NOT NULL REFERENCES public.fin_currencies(code),
  rate_date   DATE          NOT NULL,
  rate        NUMERIC(24, 10) NOT NULL CHECK (rate > 0),   -- reporting units for ONE whole unit of `currency`
  source      TEXT          NOT NULL CHECK (length(source) BETWEEN 1 AND 80),   -- e.g. 'CBK', 'bank statement', 'M-Pesa'
  note        TEXT,
  created_by  UUID,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fin_fx_rates_lookup ON public.fin_fx_rates (currency, rate_date DESC, created_at DESC);
ALTER TABLE public.fin_fx_rates ENABLE ROW LEVEL SECURITY;

-- ── Settings (one row, every change kept in fin_settings_history) ────────
CREATE TABLE IF NOT EXISTS public.fin_settings (
  id                     BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  reporting_currency     TEXT    NOT NULL DEFAULT 'KES' REFERENCES public.fin_currencies(code),
  basis                  TEXT    NOT NULL DEFAULT 'accrual' CHECK (basis IN ('accrual')),
  -- When client revenue is counted: when the invoice is issued (the only policy built so far)
  revenue_on             TEXT    NOT NULL DEFAULT 'invoice' CHECK (revenue_on IN ('invoice')),
  -- Approvals: an expense at or below this (reporting units) may be approved by the person who submitted it
  self_approve_limit     BIGINT  NOT NULL DEFAULT 0 CHECK (self_approve_limit >= 0),
  -- Above this, an expense needs two different approvers. NULL = one approval is enough.
  second_approval_over   BIGINT CHECK (second_approval_over IS NULL OR second_approval_over >= 0),
  -- How a recorded quote-engine payment's channel maps to a money account: {"mobile_money": "<account id>", ...}
  channel_accounts       JSONB   NOT NULL DEFAULT '{}'::jsonb,
  low_cash_alert         BIGINT CHECK (low_cash_alert IS NULL OR low_cash_alert >= 0),
  -- Quote-engine payments made before this date are not brought into the ledger
  -- (their money is in the opening balances). NULL = bring in everything.
  sync_from              DATE,
  version                INTEGER NOT NULL DEFAULT 1,
  updated_by             UUID,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.fin_settings ENABLE ROW LEVEL SECURITY;
INSERT INTO public.fin_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.fin_settings_history (
  version     INTEGER     PRIMARY KEY,
  settings    JSONB       NOT NULL,
  reason      TEXT,
  changed_by  UUID,
  changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.fin_settings_history ENABLE ROW LEVEL SECURITY;

-- ── Chart of accounts ────────────────────────────────────────────────────
-- Money accounts (bank, M-Pesa, cash, Paystack) are asset accounts with is_money.
-- Expense categories are expense accounts; parent_id makes the hierarchy.
CREATE TABLE IF NOT EXISTS public.fin_accounts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code         TEXT    NOT NULL UNIQUE CHECK (code ~ '^[0-9]{3,6}$'),
  name         TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  type         TEXT    NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
  parent_id    UUID REFERENCES public.fin_accounts(id),
  is_group     BOOLEAN NOT NULL DEFAULT false,          -- a heading: entries go to its children
  system_key   TEXT UNIQUE,                             -- accounts the system posts to by itself
  currency     TEXT REFERENCES public.fin_currencies(code),   -- money accounts: the only currency they hold
  is_money     BOOLEAN NOT NULL DEFAULT false,
  money_kind   TEXT CHECK (money_kind IN ('bank', 'mpesa', 'cash', 'petty_cash', 'platform', 'other')),
  institution  TEXT,
  number_hint  TEXT CHECK (number_hint IS NULL OR length(number_hint) <= 8),   -- last digits only, never the full number
  description  TEXT,
  status       TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by   UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT is_money OR (type = 'asset' AND currency IS NOT NULL AND money_kind IS NOT NULL AND NOT is_group))
);
CREATE INDEX IF NOT EXISTS fin_accounts_parent ON public.fin_accounts (parent_id);
ALTER TABLE public.fin_accounts ENABLE ROW LEVEL SECURITY;

-- Who may record money moving in or out of a money account. No rows = anyone
-- whose role allows recording payments.
CREATE TABLE IF NOT EXISTS public.fin_account_access (
  account_id  UUID NOT NULL REFERENCES public.fin_accounts(id),
  user_id     UUID NOT NULL,
  added_by    UUID,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id)
);
ALTER TABLE public.fin_account_access ENABLE ROW LEVEL SECURITY;

INSERT INTO public.fin_accounts (code, name, type, is_group, system_key) VALUES
  ('1000', 'Assets', 'asset', true, 'g_assets'),
  ('2000', 'Liabilities', 'liability', true, 'g_liabilities'),
  ('3000', 'Equity', 'equity', true, 'g_equity'),
  ('4000', 'Income', 'income', true, 'g_income'),
  ('5000', 'Production costs', 'expense', true, 'g_production'),
  ('6000', 'Operating costs', 'expense', true, 'g_operating')
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.fin_accounts (code, name, type, parent_id, is_group, system_key, currency, is_money, money_kind, description)
SELECT v.code, v.name, v.type, (SELECT id FROM public.fin_accounts WHERE system_key = v.parent), v.is_group, v.system_key,
       v.currency, v.is_money, v.money_kind, v.description
FROM (VALUES
  ('1100', 'Money', 'asset', 'g_assets', true, 'g_money', NULL, false, NULL, 'Bank, M-Pesa, cash and payment platform balances'),
  ('1200', 'Client receivables', 'asset', 'g_assets', false, 'receivables', NULL, false, NULL, 'Invoices issued and not yet paid'),
  ('2100', 'Supplier bills to pay', 'liability', 'g_liabilities', false, 'payables', NULL, false, NULL, 'Approved bills not yet paid'),
  ('2200', 'Owed to team and founders', 'liability', 'g_liabilities', false, 'owed_people', NULL, false, NULL, 'Company costs a person paid with their own money'),
  ('2300', 'Client money held', 'liability', 'g_liabilities', false, 'deposits_held', NULL, false, NULL, 'Client payments not yet matched to an invoice: deposits and overpayments'),
  ('2400', 'VAT payable', 'liability', 'g_liabilities', false, 'vat_payable', NULL, false, NULL, 'VAT charged on invoices'),
  ('3100', 'Opening balances', 'equity', 'g_equity', false, 'opening_equity', NULL, false, NULL, 'The other side of balances that existed before the ledger started'),
  ('3200', 'Owner capital', 'equity', 'g_equity', false, 'owner_capital', NULL, false, NULL, 'Money founders put into the company'),
  ('3300', 'Owner withdrawals', 'equity', 'g_equity', false, 'owner_drawings', NULL, false, NULL, 'Money founders took out that was not pay or a loan'),
  ('3900', 'Retained earnings', 'equity', 'g_equity', false, 'retained', NULL, false, NULL, NULL),
  ('4100', 'Tour production', 'income', 'g_income', false, 'revenue_production', NULL, false, NULL, 'Virtual tours, 360 photos and video'),
  ('4200', 'Software subscriptions', 'income', 'g_income', false, 'revenue_subscriptions', NULL, false, NULL, NULL),
  ('4900', 'Other income', 'income', 'g_income', false, 'revenue_other', NULL, false, NULL, NULL),
  ('6100', 'Software and infrastructure', 'expense', 'g_operating', true, 'g_software', NULL, false, NULL, NULL),
  ('6200', 'Sales and marketing', 'expense', 'g_operating', true, 'g_marketing', NULL, false, NULL, NULL),
  ('6300', 'Administration', 'expense', 'g_operating', true, 'g_admin', NULL, false, NULL, NULL),
  ('6400', 'Equipment upkeep', 'expense', 'g_operating', true, 'g_equipment', NULL, false, NULL, 'Repairs and small items; large purchases are assets'),
  ('7900', 'Exchange differences', 'expense', 'g_operating', false, 'fx_difference', NULL, false, NULL, 'Gains (negative) and losses from exchange rates and rounding')
) AS v(code, name, type, parent, is_group, system_key, currency, is_money, money_kind, description)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.fin_accounts (code, name, type, parent_id, system_key, currency, is_money, money_kind, description)
SELECT '1110', 'Paystack balance', 'asset', (SELECT id FROM public.fin_accounts WHERE system_key = 'g_money'), 'paystack', 'KES', true, 'platform',
       'Card and M-Pesa payments collected by Paystack before they are settled to the bank'
WHERE NOT EXISTS (SELECT 1 FROM public.fin_accounts WHERE code = '1110');
INSERT INTO public.fin_accounts (code, name, type, parent_id, system_key, currency, is_money, money_kind, description)
SELECT '1190', 'Money to sort', 'asset', (SELECT id FROM public.fin_accounts WHERE system_key = 'g_money'), 'clearing', 'KES', true, 'other',
       'Payments recorded without a known account. Move them to the right account with a transfer.'
WHERE NOT EXISTS (SELECT 1 FROM public.fin_accounts WHERE code = '1190');

-- Expense categories from the brief; rename, add or archive them in Settings
INSERT INTO public.fin_accounts (code, name, type, parent_id)
SELECT v.code, v.name, 'expense', (SELECT id FROM public.fin_accounts WHERE system_key = v.parent)
FROM (VALUES
  ('5010', 'Transport', 'g_production'), ('5020', 'Accommodation', 'g_production'), ('5030', 'Meals', 'g_production'),
  ('5040', 'Models', 'g_production'), ('5050', 'Equipment rental', 'g_production'), ('5060', 'Editing services', 'g_production'),
  ('6110', 'Hosting', 'g_software'), ('6120', 'Database', 'g_software'), ('6130', 'Cloud storage', 'g_software'),
  ('6140', 'Domains', 'g_software'), ('6150', 'API usage', 'g_software'), ('6160', 'AI tools', 'g_software'),
  ('6170', 'Email', 'g_software'), ('6180', 'Development tools', 'g_software'),
  ('6210', 'Advertising', 'g_marketing'), ('6220', 'Sales visits', 'g_marketing'), ('6230', 'Promotional materials', 'g_marketing'),
  ('6240', 'Campaign production', 'g_marketing'), ('6250', 'Marketing contractors', 'g_marketing'),
  ('6310', 'Legal', 'g_admin'), ('6320', 'Accounting', 'g_admin'), ('6330', 'Registration and licences', 'g_admin'),
  ('6340', 'Bank and M-Pesa charges', 'g_admin'), ('6350', 'Insurance', 'g_admin'),
  ('6410', 'Repairs', 'g_equipment'), ('6420', 'Accessories', 'g_equipment'), ('6430', 'Small equipment', 'g_equipment')
) AS v(code, name, parent)
ON CONFLICT (code) DO NOTHING;
UPDATE public.fin_accounts SET system_key = 'bank_charges' WHERE code = '6340' AND system_key IS NULL;

-- ── Accounting periods (calendar months) ─────────────────────────────────
-- A month with no row is open. Locking a month stops any entry dated in it;
-- corrections then go in an open month as reversing entries.
CREATE TABLE IF NOT EXISTS public.fin_periods (
  month       DATE PRIMARY KEY CHECK (extract(day FROM month) = 1),
  status      TEXT        NOT NULL CHECK (status IN ('open', 'locked')),
  changed_by  UUID,
  changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.fin_periods ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.fin_period_events (
  id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  month   DATE        NOT NULL,
  action  TEXT        NOT NULL CHECK (action IN ('lock', 'reopen')),
  reason  TEXT,
  actor   UUID,
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.fin_period_events ENABLE ROW LEVEL SECURITY;

-- ── Projects: the financial side of a capture job or any other piece of work ──
CREATE TABLE IF NOT EXISTS public.fin_counters (
  kind  TEXT PRIMARY KEY,
  next  BIGINT NOT NULL DEFAULT 1
);
ALTER TABLE public.fin_counters ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.fin_projects (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number              TEXT    NOT NULL UNIQUE,                 -- P-0001
  job_id              UUID UNIQUE REFERENCES public.qe_jobs(id),   -- NULL for work that did not come through a quote
  lead_id             UUID REFERENCES public.qe_leads(id) ON DELETE SET NULL,
  name                TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  client_name         TEXT,                                    -- as it was when the project started
  service             TEXT,
  currency            TEXT    NOT NULL DEFAULT 'KES' REFERENCES public.fin_currencies(code),
  contract_value      BIGINT CHECK (contract_value IS NULL OR contract_value >= 0),
  revenue_account_id  UUID REFERENCES public.fin_accounts(id),
  -- Operational stage for projects without a job (a job's stage comes from the job)
  stage               TEXT    NOT NULL DEFAULT 'approved' CHECK (stage IN
                        ('draft', 'quoted', 'approved', 'in_progress', 'delivered', 'cancelled')),
  -- Financial completion is separate from delivery
  financial_status    TEXT    NOT NULL DEFAULT 'open' CHECK (financial_status IN ('open', 'closed')),
  closed_at           TIMESTAMPTZ,
  closed_by           UUID,
  close_reason        TEXT,
  close_exceptions    JSONB,                                   -- what was still open when it was closed anyway
  manager_id          UUID,
  acquisition_source  TEXT,
  notes               TEXT,
  created_by          UUID,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.fin_projects ENABLE ROW LEVEL SECURITY;

-- Estimated budget by category. Edits are kept in fin_audit_log.
CREATE TABLE IF NOT EXISTS public.fin_project_budget_lines (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID   NOT NULL REFERENCES public.fin_projects(id),
  account_id  UUID   NOT NULL REFERENCES public.fin_accounts(id),
  label       TEXT,
  amount      BIGINT NOT NULL CHECK (amount >= 0),             -- project currency
  created_by  UUID,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at  TIMESTAMPTZ,
  removed_by  UUID
);
CREATE INDEX IF NOT EXISTS fin_budget_project ON public.fin_project_budget_lines (project_id);
ALTER TABLE public.fin_project_budget_lines ENABLE ROW LEVEL SECURITY;

-- ── The journal ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.fin_journal (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,   -- shown as JE-000001
  entry_date       DATE        NOT NULL,
  kind             TEXT        NOT NULL CHECK (kind IN (
                     'opening', 'receipt', 'allocation', 'invoice', 'credit_note', 'refund',
                     'expense', 'bill_payment', 'reimbursement', 'transfer', 'money_in', 'money_out',
                     'adjustment', 'reversal')),
  memo             TEXT        NOT NULL CHECK (length(memo) BETWEEN 1 AND 300),
  project_id       UUID REFERENCES public.fin_projects(id),
  source_type      TEXT,                                          -- what made it: qe_document, fin_expense...
  source_id        TEXT,
  idempotency_key  TEXT        UNIQUE,                            -- the same request never posts twice
  reverses_id      UUID UNIQUE REFERENCES public.fin_journal(id), -- one reversal per entry
  reason           TEXT,                                          -- required for reversals and adjustments
  created_by       UUID,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fin_journal_date ON public.fin_journal (entry_date DESC, seq DESC);
CREATE INDEX IF NOT EXISTS fin_journal_source ON public.fin_journal (source_type, source_id);
CREATE INDEX IF NOT EXISTS fin_journal_project ON public.fin_journal (project_id);
ALTER TABLE public.fin_journal ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.fin_journal_lines (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id         UUID   NOT NULL REFERENCES public.fin_journal(id),
  line_no            SMALLINT NOT NULL,
  side               CHAR(1) NOT NULL CHECK (side IN ('D', 'C')),         -- kept even when the reporting amount rounds to 0
  account_id         UUID   NOT NULL REFERENCES public.fin_accounts(id),
  debit              BIGINT NOT NULL DEFAULT 0 CHECK (debit >= 0),     -- reporting currency
  credit             BIGINT NOT NULL DEFAULT 0 CHECK (credit >= 0),
  amount             BIGINT NOT NULL CHECK (amount >= 0),              -- original currency, always positive
  currency           TEXT   NOT NULL REFERENCES public.fin_currencies(code),
  fx_rate            NUMERIC(24, 10) NOT NULL CHECK (fx_rate > 0),     -- 1 when currency = reporting currency
  fx_rate_date       DATE,
  fx_source          TEXT,
  project_id         UUID REFERENCES public.fin_projects(id),
  counterparty_type  TEXT CHECK (counterparty_type IN ('client', 'person', 'vendor', 'partner', 'invoice', 'other')),
  counterparty_id    TEXT,
  counterparty_name  TEXT,                                             -- as it was when posted
  reference          TEXT,                                             -- M-Pesa code, bank reference
  memo               TEXT,
  CHECK ((side = 'D' AND credit = 0) OR (side = 'C' AND debit = 0)),
  UNIQUE (journal_id, line_no)
);
CREATE INDEX IF NOT EXISTS fin_lines_account ON public.fin_journal_lines (account_id);
CREATE INDEX IF NOT EXISTS fin_lines_project ON public.fin_journal_lines (project_id);
CREATE INDEX IF NOT EXISTS fin_lines_counterparty ON public.fin_journal_lines (counterparty_type, counterparty_id);
CREATE INDEX IF NOT EXISTS fin_lines_reference ON public.fin_journal_lines (lower(reference));
ALTER TABLE public.fin_journal_lines ENABLE ROW LEVEL SECURITY;

-- ── Approvals, files and the audit log ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.fin_approvals (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type  TEXT        NOT NULL,
  entity_id    UUID        NOT NULL,
  round        INTEGER     NOT NULL DEFAULT 1,     -- editing a record after a decision starts a new round
  decision     TEXT        NOT NULL CHECK (decision IN ('approve', 'reject')),
  actor        UUID        NOT NULL,
  actor_name   TEXT,
  reason       TEXT,
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (entity_type, entity_id, round, actor)
);
CREATE INDEX IF NOT EXISTS fin_approvals_entity ON public.fin_approvals (entity_type, entity_id);
ALTER TABLE public.fin_approvals ENABLE ROW LEVEL SECURITY;

-- Receipts and supporting documents. The file itself lives in private storage.
CREATE TABLE IF NOT EXISTS public.fin_files (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type  TEXT        NOT NULL CHECK (entity_type IN ('expense', 'receipt', 'journal', 'project')),
  entity_id    UUID        NOT NULL,
  storage_key  TEXT        NOT NULL UNIQUE,
  file_name    TEXT        NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  mime         TEXT        NOT NULL,
  size_bytes   INTEGER     NOT NULL CHECK (size_bytes > 0),
  sha256       TEXT        NOT NULL,
  uploaded_by  UUID,
  uploaded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at   TIMESTAMPTZ,
  removed_by   UUID
);
CREATE INDEX IF NOT EXISTS fin_files_entity ON public.fin_files (entity_type, entity_id);
ALTER TABLE public.fin_files ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.fin_audit_log (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor        UUID,
  action       TEXT        NOT NULL,
  entity_type  TEXT        NOT NULL,
  entity_id    TEXT        NOT NULL,
  before       JSONB,
  after        JSONB,
  reason       TEXT
);
CREATE INDEX IF NOT EXISTS fin_audit_entity ON public.fin_audit_log (entity_type, entity_id, at DESC);
CREATE INDEX IF NOT EXISTS fin_audit_at ON public.fin_audit_log (at DESC);
ALTER TABLE public.fin_audit_log ENABLE ROW LEVEL SECURITY;

-- ── Guards: history cannot be rewritten ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'fin:immutable' USING DETAIL = TG_TABLE_NAME || ' rows cannot be changed or deleted; post a reversing entry instead';
END $$;

DROP TRIGGER IF EXISTS fin_journal_immutable ON public.fin_journal;
CREATE TRIGGER fin_journal_immutable BEFORE UPDATE OR DELETE ON public.fin_journal
  FOR EACH ROW EXECUTE FUNCTION public.fin_refuse_change();
DROP TRIGGER IF EXISTS fin_lines_immutable ON public.fin_journal_lines;
CREATE TRIGGER fin_lines_immutable BEFORE UPDATE OR DELETE ON public.fin_journal_lines
  FOR EACH ROW EXECUTE FUNCTION public.fin_refuse_change();
DROP TRIGGER IF EXISTS fin_audit_immutable ON public.fin_audit_log;
CREATE TRIGGER fin_audit_immutable BEFORE UPDATE OR DELETE ON public.fin_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.fin_refuse_change();
DROP TRIGGER IF EXISTS fin_fx_immutable ON public.fin_fx_rates;
CREATE TRIGGER fin_fx_immutable BEFORE UPDATE OR DELETE ON public.fin_fx_rates
  FOR EACH ROW EXECUTE FUNCTION public.fin_refuse_change();
DROP TRIGGER IF EXISTS fin_approvals_immutable ON public.fin_approvals;
CREATE TRIGGER fin_approvals_immutable BEFORE UPDATE OR DELETE ON public.fin_approvals
  FOR EACH ROW EXECUTE FUNCTION public.fin_refuse_change();
DROP TRIGGER IF EXISTS fin_period_events_immutable ON public.fin_period_events;
CREATE TRIGGER fin_period_events_immutable BEFORE UPDATE OR DELETE ON public.fin_period_events
  FOR EACH ROW EXECUTE FUNCTION public.fin_refuse_change();

-- Every entry balances, checked at COMMIT whichever way the rows were written
CREATE OR REPLACE FUNCTION public.fin_check_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_dr BIGINT; v_cr BIGINT; v_n INTEGER;
BEGIN
  SELECT coalesce(sum(debit), 0), coalesce(sum(credit), 0), count(*) INTO v_dr, v_cr, v_n
  FROM fin_journal_lines WHERE journal_id = NEW.id;
  IF v_n < 2 THEN RAISE EXCEPTION 'fin:unbalanced' USING DETAIL = 'an entry needs at least two lines'; END IF;
  IF v_dr <> v_cr THEN RAISE EXCEPTION 'fin:unbalanced' USING DETAIL = format('debits %s, credits %s', v_dr, v_cr); END IF;
  IF v_dr = 0 THEN RAISE EXCEPTION 'fin:unbalanced' USING DETAIL = 'an entry cannot be zero'; END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS fin_journal_balanced ON public.fin_journal;
CREATE CONSTRAINT TRIGGER fin_journal_balanced AFTER INSERT ON public.fin_journal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.fin_check_balanced();

-- ── Helpers ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_reporting_currency() RETURNS TEXT
LANGUAGE sql STABLE AS $$ SELECT reporting_currency FROM fin_settings WHERE id $$;

CREATE OR REPLACE FUNCTION public.fin_month_locked(p_date DATE) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT status = 'locked' FROM fin_periods WHERE month = date_trunc('month', p_date)::date), false)
$$;

CREATE OR REPLACE FUNCTION public.fin_next_number(p_kind TEXT, p_prefix TEXT, p_width INTEGER DEFAULT 4) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE v BIGINT;
BEGIN
  INSERT INTO fin_counters (kind, next) VALUES (p_kind, 1) ON CONFLICT (kind) DO NOTHING;
  UPDATE fin_counters SET next = next + 1 WHERE kind = p_kind RETURNING next - 1 INTO v;
  RETURN p_prefix || lpad(v::text, p_width, '0');
END $$;

CREATE OR REPLACE FUNCTION public.fin_account_id(p_key TEXT) RETURNS UUID
LANGUAGE plpgsql STABLE AS $$
DECLARE v UUID;
BEGIN
  SELECT id INTO v FROM fin_accounts WHERE system_key = p_key;
  IF v IS NULL THEN RAISE EXCEPTION 'fin:setup' USING DETAIL = 'missing system account ' || p_key; END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION public.fin_audit(p_actor UUID, p_action TEXT, p_type TEXT, p_id TEXT, p_before JSONB, p_after JSONB, p_reason TEXT)
RETURNS VOID LANGUAGE sql AS $$
  INSERT INTO fin_audit_log (actor, action, entity_type, entity_id, before, after, reason)
  VALUES (p_actor, p_action, p_type, p_id, p_before, p_after, p_reason)
$$;

-- The rate for a currency on a date: the latest rate on or before it.
-- Returns NULL when none has been entered.
CREATE OR REPLACE FUNCTION public.fin_rate_on(p_currency TEXT, p_date DATE) RETURNS public.fin_fx_rates
LANGUAGE sql STABLE AS $$
  SELECT * FROM fin_fx_rates WHERE currency = p_currency AND rate_date <= p_date
  ORDER BY rate_date DESC, created_at DESC LIMIT 1
$$;

-- An original amount in the reporting currency's units, rounded half away from zero.
-- p_amount is in the currency's smallest unit; p_rate is reporting units per whole unit.
CREATE OR REPLACE FUNCTION public.fin_to_reporting(p_amount BIGINT, p_currency TEXT, p_rate NUMERIC) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT round(
    (p_amount::numeric / (10::numeric ^ (SELECT exponent FROM fin_currencies WHERE code = p_currency)))
    * p_rate
    * (10::numeric ^ (SELECT exponent FROM fin_currencies WHERE code = fin_reporting_currency()))
  )::bigint
$$;

-- A safe amount of money from JSON: a whole number, never a fraction
CREATE OR REPLACE FUNCTION public.fin_money(p JSONB, p_key TEXT, p_allow_zero BOOLEAN DEFAULT false) RETURNS BIGINT
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v NUMERIC;
BEGIN
  IF p -> p_key IS NULL OR jsonb_typeof(p -> p_key) <> 'number' THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = p_key || ' must be a number';
  END IF;
  v := (p ->> p_key)::numeric;
  IF v <> trunc(v) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = p_key || ' must be a whole number of the smallest unit'; END IF;
  IF v < 0 OR (v = 0 AND NOT p_allow_zero) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = p_key || ' must be more than zero'; END IF;
  IF v > 900000000000000 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = p_key || ' is too large'; END IF;
  RETURN v::bigint;
END $$;

-- ── Posting ──────────────────────────────────────────────────────────────
-- p: { date, kind, memo, projectId?, sourceType?, sourceId?, idempotencyKey?, reversesId?, reason?,
--      lines: [{ accountId, side: 'debit'|'credit', amount, currency?, rate?, rateDate?, rateSource?,
--                reporting?, projectId?, counterpartyType?, counterpartyId?, counterpartyName?, reference?, memo? }] }
-- `reporting` fixes a line's reporting amount (used when clearing a balance at the rate it was
-- recorded at). A line in a foreign currency without `rate` uses the latest rate on or before the date.
-- Rounding left over from converting (at most 1 unit per converted line) goes to Exchange differences.
-- Returns { id, seq, duplicate }. Posting the same idempotencyKey again returns the first entry.
CREATE OR REPLACE FUNCTION public.fin_post(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_rep TEXT := fin_reporting_currency();
  v_key TEXT := nullif(p ->> 'idempotencyKey', '');
  v_date DATE;
  v_existing fin_journal;
  v_id UUID;
  v_seq BIGINT;
  v_line JSONB;
  v_acc fin_accounts;
  v_cur TEXT;
  v_amount BIGINT;
  v_rate NUMERIC;
  v_rate_date DATE;
  v_rate_src TEXT;
  v_r fin_fx_rates;
  v_rep_amt BIGINT;
  v_no INTEGER := 0;
  v_dr BIGINT := 0;
  v_cr BIGINT := 0;
  v_converted INTEGER := 0;
  v_diff BIGINT;
  v_side TEXT;
BEGIN
  IF v_key IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('fin:' || v_key, 0));
    SELECT * INTO v_existing FROM fin_journal WHERE idempotency_key = v_key;
    IF FOUND THEN RETURN jsonb_build_object('id', v_existing.id, 'seq', v_existing.seq, 'duplicate', true); END IF;
  END IF;

  BEGIN v_date := (p ->> 'date')::date;
  EXCEPTION WHEN others THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'date is not a date'; END;
  IF v_date IS NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'date is required'; END IF;
  IF v_date > (now() AT TIME ZONE 'Africa/Nairobi')::date + 1 THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'an entry cannot be dated in the future';
  END IF;
  IF fin_month_locked(v_date) THEN
    RAISE EXCEPTION 'fin:period_locked' USING DETAIL = to_char(v_date, 'Mon YYYY') || ' is locked';
  END IF;
  IF coalesce(length(trim(p ->> 'memo')), 0) = 0 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'memo is required'; END IF;
  IF p ->> 'kind' IN ('adjustment', 'reversal') AND coalesce(length(trim(p ->> 'reason')), 0) < 3 THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'a reason is required';
  END IF;
  IF jsonb_typeof(p -> 'lines') <> 'array' OR jsonb_array_length(p -> 'lines') < 2 OR jsonb_array_length(p -> 'lines') > 200 THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'an entry needs 2 to 200 lines';
  END IF;

  INSERT INTO fin_journal (entry_date, kind, memo, project_id, source_type, source_id, idempotency_key, reverses_id, reason, created_by)
  VALUES (v_date, p ->> 'kind', left(trim(p ->> 'memo'), 300), nullif(p ->> 'projectId', '')::uuid,
          nullif(p ->> 'sourceType', ''), nullif(p ->> 'sourceId', ''), v_key, nullif(p ->> 'reversesId', '')::uuid,
          nullif(trim(p ->> 'reason'), ''), p_actor)
  RETURNING id, seq INTO v_id, v_seq;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p -> 'lines') LOOP
    v_no := v_no + 1;
    SELECT * INTO v_acc FROM fin_accounts WHERE id = (v_line ->> 'accountId')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('line %s: account not found', v_no); END IF;
    IF v_acc.is_group THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('line %s: %s is a heading, pick an account under it', v_no, v_acc.name); END IF;
    IF v_acc.status <> 'active' AND p ->> 'kind' <> 'reversal' THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('line %s: %s is archived', v_no, v_acc.name);
    END IF;
    v_side := v_line ->> 'side';
    IF v_side NOT IN ('debit', 'credit') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('line %s: side must be debit or credit', v_no); END IF;
    v_cur := coalesce(nullif(v_line ->> 'currency', ''), v_acc.currency, v_rep);
    IF NOT EXISTS (SELECT 1 FROM fin_currencies WHERE code = v_cur) THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('line %s: unknown currency %s', v_no, v_cur);
    END IF;
    IF v_acc.currency IS NOT NULL AND v_acc.currency <> v_cur THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('line %s: %s holds %s only', v_no, v_acc.name, v_acc.currency);
    END IF;
    v_amount := fin_money(v_line, 'amount', p ->> 'kind' = 'reversal');

    IF v_cur = v_rep THEN
      v_rate := 1; v_rate_date := NULL; v_rate_src := NULL;
    ELSIF v_line ? 'rate' THEN
      v_rate := (v_line ->> 'rate')::numeric;
      IF v_rate IS NULL OR v_rate <= 0 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('line %s: rate must be more than zero', v_no); END IF;
      v_rate_date := coalesce((v_line ->> 'rateDate')::date, v_date);
      v_rate_src := coalesce(nullif(v_line ->> 'rateSource', ''), 'entered');
    ELSE
      v_r := fin_rate_on(v_cur, v_date);
      IF v_r.id IS NULL THEN
        RAISE EXCEPTION 'fin:no_rate' USING DETAIL = format('no %s rate on or before %s: add one in Settings', v_cur, v_date);
      END IF;
      v_rate := v_r.rate; v_rate_date := v_r.rate_date; v_rate_src := v_r.source;
    END IF;

    IF v_line ? 'reporting' THEN
      v_rep_amt := fin_money(v_line, 'reporting', true);
    ELSE
      v_rep_amt := fin_to_reporting(v_amount, v_cur, v_rate);
      IF v_cur <> v_rep THEN v_converted := v_converted + 1; END IF;
    END IF;

    INSERT INTO fin_journal_lines (journal_id, line_no, side, account_id, debit, credit, amount, currency, fx_rate, fx_rate_date, fx_source,
      project_id, counterparty_type, counterparty_id, counterparty_name, reference, memo)
    VALUES (v_id, v_no, CASE WHEN v_side = 'debit' THEN 'D' ELSE 'C' END, v_acc.id,
      CASE WHEN v_side = 'debit' THEN v_rep_amt ELSE 0 END, CASE WHEN v_side = 'credit' THEN v_rep_amt ELSE 0 END,
      v_amount, v_cur, v_rate, v_rate_date, v_rate_src,
      coalesce(nullif(v_line ->> 'projectId', '')::uuid, nullif(p ->> 'projectId', '')::uuid),
      nullif(v_line ->> 'counterpartyType', ''), nullif(v_line ->> 'counterpartyId', ''), left(nullif(v_line ->> 'counterpartyName', ''), 160),
      left(nullif(trim(v_line ->> 'reference'), ''), 80), left(nullif(trim(v_line ->> 'memo'), ''), 300));
    IF v_side = 'debit' THEN v_dr := v_dr + v_rep_amt; ELSE v_cr := v_cr + v_rep_amt; END IF;
  END LOOP;

  v_diff := v_dr - v_cr;
  IF v_diff <> 0 AND v_converted > 0 AND abs(v_diff) <= v_converted THEN
    v_no := v_no + 1;
    INSERT INTO fin_journal_lines (journal_id, line_no, side, account_id, debit, credit, amount, currency, fx_rate, memo)
    VALUES (v_id, v_no, CASE WHEN v_diff < 0 THEN 'D' ELSE 'C' END, fin_account_id('fx_difference'),
      CASE WHEN v_diff < 0 THEN -v_diff ELSE 0 END, CASE WHEN v_diff > 0 THEN v_diff ELSE 0 END,
      abs(v_diff), v_rep, 1, 'Rounding from currency conversion');
  ELSIF v_diff <> 0 THEN
    RAISE EXCEPTION 'fin:unbalanced' USING DETAIL = format('debits %s and credits %s do not match', v_dr, v_cr);
  END IF;

  PERFORM fin_audit(p_actor, 'post', 'journal', v_id::text, NULL,
    jsonb_build_object('seq', v_seq, 'kind', p ->> 'kind', 'date', v_date, 'total', v_dr), nullif(trim(p ->> 'reason'), ''));
  RETURN jsonb_build_object('id', v_id, 'seq', v_seq, 'duplicate', false);
END $$;

-- Reverse a posted entry: the same lines with debit and credit swapped, at the same
-- reporting amounts. p: { entryId, date?, reason, idempotencyKey? }. The reversal is
-- dated `date` (default today); it must fall in an open month, the original may not.
CREATE OR REPLACE FUNCTION public.fin_reverse(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_orig fin_journal;
  v_lines JSONB;
BEGIN
  SELECT * INTO v_orig FROM fin_journal WHERE id = (p ->> 'entryId')::uuid FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'entry not found'; END IF;
  IF v_orig.kind = 'reversal' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'a reversal cannot be reversed; post a new entry instead'; END IF;
  IF EXISTS (SELECT 1 FROM fin_journal WHERE reverses_id = v_orig.id) THEN
    RAISE EXCEPTION 'fin:already_reversed' USING DETAIL = 'JE-' || lpad(v_orig.seq::text, 6, '0') || ' is already reversed';
  END IF;
  SELECT jsonb_agg(jsonb_build_object(
      'accountId', l.account_id,
      'side', CASE WHEN l.side = 'D' THEN 'credit' ELSE 'debit' END,
      'amount', l.amount, 'currency', l.currency, 'rate', l.fx_rate, 'rateDate', l.fx_rate_date, 'rateSource', l.fx_source,
      'reporting', l.debit + l.credit, 'projectId', l.project_id,
      'counterpartyType', l.counterparty_type, 'counterpartyId', l.counterparty_id, 'counterpartyName', l.counterparty_name,
      'reference', l.reference, 'memo', l.memo) ORDER BY l.line_no)
  INTO v_lines FROM fin_journal_lines l WHERE l.journal_id = v_orig.id;
  RETURN fin_post(jsonb_build_object(
    'date', coalesce(nullif(p ->> 'date', ''), ((now() AT TIME ZONE 'Africa/Nairobi')::date)::text),
    'kind', 'reversal',
    'memo', left('Reversal of JE-' || lpad(v_orig.seq::text, 6, '0') || ': ' || v_orig.memo, 300),
    'projectId', v_orig.project_id, 'sourceType', v_orig.source_type, 'sourceId', v_orig.source_id,
    'reversesId', v_orig.id, 'reason', p ->> 'reason',
    'idempotencyKey', coalesce(nullif(p ->> 'idempotencyKey', ''), 'reverse:' || v_orig.id),
    'lines', v_lines), p_actor);
END $$;

-- ── Periods ──────────────────────────────────────────────────────────────
-- p: { month: 'YYYY-MM-01', action: 'lock'|'reopen', reason }
CREATE OR REPLACE FUNCTION public.fin_period_set(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_month DATE := date_trunc('month', (p ->> 'month')::date)::date;
  v_action TEXT := p ->> 'action';
  v_reason TEXT := nullif(trim(p ->> 'reason'), '');
BEGIN
  IF v_action NOT IN ('lock', 'reopen') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'action must be lock or reopen'; END IF;
  IF v_action = 'reopen' AND coalesce(length(v_reason), 0) < 10 THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'say why the month is being reopened (at least 10 characters)';
  END IF;
  IF v_action = 'lock' AND v_month >= date_trunc('month', now() AT TIME ZONE 'Africa/Nairobi')::date THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only a month that has ended can be locked';
  END IF;
  INSERT INTO fin_periods (month, status, changed_by, changed_at)
  VALUES (v_month, CASE v_action WHEN 'lock' THEN 'locked' ELSE 'open' END, p_actor, now())
  ON CONFLICT (month) DO UPDATE SET status = EXCLUDED.status, changed_by = p_actor, changed_at = now();
  INSERT INTO fin_period_events (month, action, reason, actor) VALUES (v_month, v_action, v_reason, p_actor);
  PERFORM fin_audit(p_actor, 'period_' || v_action, 'period', v_month::text, NULL, NULL, v_reason);
  RETURN jsonb_build_object('month', v_month, 'status', CASE v_action WHEN 'lock' THEN 'locked' ELSE 'open' END);
END $$;

-- ── Lock down: only the backend's service role may call these ────────────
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
