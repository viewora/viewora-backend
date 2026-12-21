-- Finance, migration 003: team pay.
-- People's finance profiles, work types with versioned default rates, work
-- records (contributions) agreed, submitted and approved, payouts that settle
-- several earnings and expense claims at once, advances, and individual
-- statements. A payout is a record of money that has already left an account:
-- nothing here sends money.
-- Run after migration-finance-002.sql. Rollback: migration-finance-003.down.sql
--
-- Only finance tables are touched. Existing quote-engine tables are not changed.

BEGIN;

-- ── New entry kinds and file links ───────────────────────────────────────
ALTER TABLE public.fin_journal DROP CONSTRAINT IF EXISTS fin_journal_kind_check;
ALTER TABLE public.fin_journal ADD CONSTRAINT fin_journal_kind_check CHECK (kind IN (
  'opening', 'receipt', 'allocation', 'invoice', 'credit_note', 'refund',
  'expense', 'bill_payment', 'reimbursement', 'transfer', 'money_in', 'money_out',
  'adjustment', 'reversal', 'earning', 'payout', 'advance_applied'));
ALTER TABLE public.fin_files DROP CONSTRAINT IF EXISTS fin_files_entity_type_check;
ALTER TABLE public.fin_files ADD CONSTRAINT fin_files_entity_type_check CHECK (entity_type IN (
  'expense', 'receipt', 'journal', 'project', 'contribution', 'payout'));

-- ── Accounts for team pay ────────────────────────────────────────────────
INSERT INTO public.fin_accounts (code, name, type, parent_id, is_group, system_key, description)
SELECT v.code, v.name, v.type, (SELECT id FROM public.fin_accounts WHERE system_key = v.parent), false, v.system_key, v.description
FROM (VALUES
  ('1250', 'Advances to team', 'asset', 'g_assets', 'advances', 'Pay given before the work it is for was approved'),
  ('2250', 'Team pay owed', 'liability', 'g_liabilities', 'pay_owed', 'Approved earnings not yet paid'),
  ('5070', 'Production team pay', 'expense', 'g_production', 'team_pay_direct', 'Pay for capture, editing and other work on projects'),
  ('6360', 'Team pay (company work)', 'expense', 'g_admin', 'team_pay_overhead', 'Pay for work that is not for one project')
) AS v(code, name, type, parent, system_key, description)
ON CONFLICT (code) DO NOTHING;

-- ── People ───────────────────────────────────────────────────────────────
-- Anyone who is paid for work or paid back: staff with an admin login (user_id)
-- or people without one (freelancers, external helpers). Only what paying them needs.
CREATE TABLE IF NOT EXISTS public.fin_people (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID UNIQUE,
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind           TEXT NOT NULL DEFAULT 'contractor' CHECK (kind IN ('founder', 'employee', 'contractor', 'freelancer', 'partner', 'other')),
  pay_method     TEXT CHECK (pay_method IN ('mpesa', 'bank', 'cash', 'other')),
  pay_note       TEXT CHECK (length(pay_note) <= 120),          -- e.g. "M-Pesa, number on file with finance"
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  notes          TEXT,
  created_by     UUID,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS fin_people_name_external ON public.fin_people (lower(name)) WHERE user_id IS NULL;
ALTER TABLE public.fin_people ENABLE ROW LEVEL SECURITY;

-- ── Work types and default rates ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.fin_work_types (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code            TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]{1,40}$'),
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  account_id      UUID NOT NULL REFERENCES public.fin_accounts(id),
  default_method  TEXT NOT NULL DEFAULT 'fixed',
  default_unit    TEXT,
  active          BOOLEAN NOT NULL DEFAULT true,
  sort            INTEGER NOT NULL DEFAULT 100,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.fin_work_types ENABLE ROW LEVEL SECURITY;

INSERT INTO public.fin_work_types (code, name, account_id, default_method, default_unit, sort)
SELECT v.code, v.name, (SELECT id FROM public.fin_accounts WHERE system_key = v.acct), v.method, v.unit, v.sort
FROM (VALUES
  ('capture', '360 capture', 'team_pay_direct', 'per_scene', 'scene', 10),
  ('photography', 'Photography', 'team_pay_direct', 'per_deliverable', 'photo', 20),
  ('panorama_editing', 'Panorama editing', 'team_pay_direct', 'per_scene', 'scene', 30),
  ('scene_editing', 'Scene editing', 'team_pay_direct', 'per_scene', 'scene', 40),
  ('tour_creation', 'Virtual tour creation', 'team_pay_direct', 'fixed', NULL, 50),
  ('guided_tour', 'Guided tour creation', 'team_pay_direct', 'fixed', NULL, 60),
  ('video_editing', 'Video editing', 'team_pay_direct', 'per_video', 'video', 70),
  ('content', 'Content creation', 'team_pay_direct', 'per_deliverable', 'piece', 80),
  ('site_survey', 'Site survey', 'team_pay_direct', 'fixed', NULL, 90),
  ('client_meeting', 'Client meeting', 'team_pay_direct', 'fixed', NULL, 100),
  ('project_management', 'Project management', 'team_pay_direct', 'fixed', NULL, 110),
  ('quality_check', 'Quality check', 'team_pay_direct', 'per_hour', 'hour', 120),
  ('software_dev', 'Software development', 'team_pay_overhead', 'per_hour', 'hour', 130),
  ('tech_support', 'Technical support', 'team_pay_overhead', 'per_hour', 'hour', 140),
  ('documentation', 'Documentation', 'team_pay_overhead', 'per_hour', 'hour', 150),
  ('training', 'Training', 'team_pay_overhead', 'per_day', 'day', 160),
  ('sales', 'Sales work', 'team_pay_overhead', 'fixed', NULL, 170),
  ('administration', 'Administration', 'team_pay_overhead', 'per_hour', 'hour', 180),
  ('salary', 'Salary', 'team_pay_overhead', 'salary', 'month', 190),
  ('bonus', 'Bonus', 'team_pay_overhead', 'bonus', NULL, 200),
  ('other', 'Other work', 'team_pay_overhead', 'custom', NULL, 999)
) AS v(code, name, acct, method, unit, sort)
ON CONFLICT (code) DO NOTHING;

-- How pay is worked out. Unit methods: amount = quantity × rate. percent: rate is in
-- basis points (1000 = 10%) of a base amount. Flat methods: amount = rate.
CREATE OR REPLACE FUNCTION public.fin_pay_methods() RETURNS TEXT[]
LANGUAGE sql IMMUTABLE AS $$ SELECT ARRAY['per_hour', 'per_day', 'per_scene', 'per_video', 'per_deliverable', 'per_milestone',
  'fixed', 'percent', 'bonus', 'salary', 'custom'] $$;

-- Default rates. A rate is never edited: a new one starts and the old one ends the
-- day before, so work already agreed keeps the rate it was agreed at.
CREATE TABLE IF NOT EXISTS public.fin_rate_cards (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_type_id    UUID NOT NULL REFERENCES public.fin_work_types(id),
  person_id       UUID REFERENCES public.fin_people(id),           -- NULL = everyone without their own rate
  method          TEXT NOT NULL,
  unit            TEXT,
  rate            BIGINT NOT NULL CHECK (rate >= 0),               -- minor units; basis points for percent
  currency        TEXT NOT NULL REFERENCES public.fin_currencies(code),
  effective_from  DATE NOT NULL,
  effective_to    DATE,
  note            TEXT,
  created_by      UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_by        UUID,
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX IF NOT EXISTS fin_rate_cards_lookup ON public.fin_rate_cards (work_type_id, person_id, effective_from DESC);
ALTER TABLE public.fin_rate_cards ENABLE ROW LEVEL SECURITY;

-- ── Contributions: a piece of work someone is paid for ────────────────────
CREATE TABLE IF NOT EXISTS public.fin_contributions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number            TEXT NOT NULL UNIQUE,                              -- W-0001
  person_id         UUID NOT NULL REFERENCES public.fin_people(id),
  project_id        UUID REFERENCES public.fin_projects(id),
  work_type_id      UUID NOT NULL REFERENCES public.fin_work_types(id),
  description       TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  method            TEXT NOT NULL,
  unit              TEXT,
  quantity          NUMERIC(12, 2) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  rate              BIGINT NOT NULL CHECK (rate >= 0),
  base_amount       BIGINT CHECK (base_amount >= 0),                  -- what a percent is taken of
  rate_card_id      UUID REFERENCES public.fin_rate_cards(id),
  rate_overridden   BOOLEAN NOT NULL DEFAULT false,                   -- the rate differs from the default card
  currency          TEXT NOT NULL REFERENCES public.fin_currencies(code),
  estimated_amount  BIGINT NOT NULL CHECK (estimated_amount >= 0),
  approved_amount   BIGINT CHECK (approved_amount > 0),
  reporting_amount  BIGINT,
  fx_rate           NUMERIC(24, 10),
  status            TEXT NOT NULL DEFAULT 'assigned'
                    CHECK (status IN ('assigned', 'agreed', 'submitted', 'approved', 'rejected', 'cancelled')),
  round             INTEGER NOT NULL DEFAULT 1,
  assigned_on       DATE NOT NULL,
  work_from         DATE,
  work_to           DATE,
  due_on            DATE,
  agreed_at         TIMESTAMPTZ,
  agreed_by         UUID,
  submitted_at      TIMESTAMPTZ,
  approved_at       TIMESTAMPTZ,
  approved_on       DATE,
  journal_id        UUID REFERENCES public.fin_journal(id),
  rejected_reason   TEXT,
  cancel_reason     TEXT,
  notes             TEXT,
  created_by        UUID,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (work_to IS NULL OR work_from IS NULL OR work_to >= work_from)
);
CREATE INDEX IF NOT EXISTS fin_contributions_person ON public.fin_contributions (person_id, status);
CREATE INDEX IF NOT EXISTS fin_contributions_project ON public.fin_contributions (project_id);
ALTER TABLE public.fin_contributions ENABLE ROW LEVEL SECURITY;

-- ── Payouts ──────────────────────────────────────────────────────────────
-- planned → (approved when the amount needs it) → paid; or cancelled; a paid one can be voided.
CREATE TABLE IF NOT EXISTS public.fin_payouts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number          TEXT NOT NULL UNIQUE,                                -- PO-0001
  person_id       UUID NOT NULL REFERENCES public.fin_people(id),
  status          TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'approved', 'paid', 'cancelled', 'void')),
  amount          BIGINT NOT NULL CHECK (amount > 0),
  advance_amount  BIGINT NOT NULL DEFAULT 0 CHECK (advance_amount >= 0),  -- the part paid ahead of approved work
  currency        TEXT NOT NULL REFERENCES public.fin_currencies(code),
  account_id      UUID NOT NULL REFERENCES public.fin_accounts(id),
  method          TEXT NOT NULL CHECK (method IN ('mpesa', 'bank', 'cash', 'other')),
  planned_on      DATE NOT NULL,
  needs_approval  BOOLEAN NOT NULL DEFAULT false,
  paid_on         DATE,
  reference       TEXT,
  note            TEXT,
  journal_id      UUID REFERENCES public.fin_journal(id),
  confirmed_by    UUID,
  confirmed_at    TIMESTAMPTZ,
  cancel_reason   TEXT,
  void_reason     TEXT,
  voided_at       TIMESTAMPTZ,
  created_by      UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fin_payouts_person ON public.fin_payouts (person_id, status);
ALTER TABLE public.fin_payouts ENABLE ROW LEVEL SECURITY;

-- What a payout settles. reporting is filled when it is paid.
CREATE TABLE IF NOT EXISTS public.fin_payout_items (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id    UUID NOT NULL REFERENCES public.fin_payouts(id),
  line_no      SMALLINT NOT NULL,
  target_type  TEXT NOT NULL CHECK (target_type IN ('contribution', 'expense')),
  target_id    UUID NOT NULL,
  amount       BIGINT NOT NULL CHECK (amount > 0),
  reporting    BIGINT,
  UNIQUE (payout_id, target_type, target_id)
);
CREATE INDEX IF NOT EXISTS fin_payout_items_target ON public.fin_payout_items (target_type, target_id);
ALTER TABLE public.fin_payout_items ENABLE ROW LEVEL SECURITY;

-- Advances set against approved earnings or claims later
CREATE TABLE IF NOT EXISTS public.fin_advance_applications (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id           UUID NOT NULL REFERENCES public.fin_people(id),
  target_type         TEXT NOT NULL CHECK (target_type IN ('contribution', 'expense')),
  target_id           UUID NOT NULL,
  amount              BIGINT NOT NULL CHECK (amount > 0),
  currency            TEXT NOT NULL REFERENCES public.fin_currencies(code),
  reporting           BIGINT NOT NULL,
  applied_on          DATE NOT NULL,
  journal_id          UUID NOT NULL REFERENCES public.fin_journal(id),
  created_by          UUID,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  reversed_at         TIMESTAMPTZ,
  reversed_by         UUID,
  reverse_journal_id  UUID REFERENCES public.fin_journal(id)
);
CREATE INDEX IF NOT EXISTS fin_advance_apps_target ON public.fin_advance_applications (target_type, target_id);
ALTER TABLE public.fin_advance_applications ENABLE ROW LEVEL SECURITY;

-- ── Helpers ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_person_of_user(p_user UUID) RETURNS UUID
LANGUAGE sql STABLE AS $$ SELECT id FROM fin_people WHERE user_id = p_user $$;

-- How the person appears on ledger lines: their login id when they have one, so
-- claims recorded in Phase 1 (paid_by_user) and pay land on the same person.
CREATE OR REPLACE FUNCTION public.fin_person_cp(pp fin_people) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(pp.user_id::text, 'person:' || pp.id::text) $$;

-- The expense claims that belong to a person: paid by their login, or (no login) by their name
CREATE OR REPLACE FUNCTION public.fin_claim_is_for(e fin_expenses, pp fin_people) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
  SELECT e.funding = 'personal' AND (
    (pp.user_id IS NOT NULL AND e.paid_by_user = pp.user_id)
    OR (pp.user_id IS NULL AND e.paid_by_user IS NULL AND lower(trim(e.paid_by_name)) = lower(trim(pp.name))))
$$;

CREATE OR REPLACE FUNCTION public.fin_pay_amount(p_method TEXT, p_quantity NUMERIC, p_rate BIGINT, p_base BIGINT) RETURNS BIGINT
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_method = 'percent' THEN
    IF p_base IS NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'a percentage needs the amount it is taken of'; END IF;
    RETURN round(p_base::numeric * p_rate / 10000);
  ELSIF p_method LIKE 'per\_%' THEN
    RETURN round(coalesce(p_quantity, 0) * p_rate);
  END IF;
  RETURN p_rate;
END $$;

-- What has been settled on an approved earning or claim: paid payouts and live advance applications
CREATE OR REPLACE FUNCTION public.fin_item_cleared(p_type TEXT, p_id UUID) RETURNS TABLE (amount BIGINT, reporting BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(x.amount), 0)::bigint, coalesce(sum(x.reporting), 0)::bigint FROM (
    SELECT i.amount, i.reporting FROM fin_payout_items i JOIN fin_payouts po ON po.id = i.payout_id
    WHERE i.target_type = p_type AND i.target_id = p_id AND po.status = 'paid'
    UNION ALL
    SELECT a.amount, a.reporting FROM fin_advance_applications a
    WHERE a.target_type = p_type AND a.target_id = p_id AND a.reversed_at IS NULL) x
$$;

-- Already put on a payout that is planned or approved but not yet paid
CREATE OR REPLACE FUNCTION public.fin_item_reserved(p_type TEXT, p_id UUID, p_except UUID DEFAULT NULL) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(i.amount), 0)::bigint FROM fin_payout_items i JOIN fin_payouts po ON po.id = i.payout_id
  WHERE i.target_type = p_type AND i.target_id = p_id AND po.status IN ('planned', 'approved') AND po.id IS DISTINCT FROM p_except
$$;

-- An approved earning or a personal claim, as something that can be paid.
-- Returns NULL fields when it is not payable.
CREATE OR REPLACE FUNCTION public.fin_payable(p_type TEXT, p_id UUID)
RETURNS TABLE (person_id UUID, total BIGINT, total_rep BIGINT, currency TEXT, label TEXT, due_on DATE, project_id UUID, liability UUID, settled_elsewhere BOOLEAN)
LANGUAGE plpgsql STABLE AS $$
DECLARE c fin_contributions; e fin_expenses;
BEGIN
  IF p_type = 'contribution' THEN
    SELECT * INTO c FROM fin_contributions WHERE id = p_id;
    IF FOUND AND c.status = 'approved' THEN
      RETURN QUERY SELECT c.person_id, c.approved_amount, c.reporting_amount, c.currency, c.number || ' ' || c.description,
        coalesce(c.due_on, c.approved_on), c.project_id, fin_account_id('pay_owed'), false;
    END IF;
  ELSIF p_type = 'expense' THEN
    SELECT * INTO e FROM fin_expenses WHERE id = p_id;
    IF FOUND AND e.status = 'approved' AND e.funding = 'personal' THEN
      RETURN QUERY SELECT (SELECT pp.id FROM fin_people pp WHERE fin_claim_is_for(e, pp) ORDER BY pp.user_id NULLS LAST LIMIT 1),
        e.amount, e.reporting_amount, e.currency, e.number || ' ' || e.title, e.incurred_on,
        (SELECT a.project_id FROM fin_expense_allocations a WHERE a.expense_id = e.id AND a.project_id IS NOT NULL LIMIT 1),
        fin_account_id('owed_people'), e.settle_journal_id IS NOT NULL;
    END IF;
  END IF;
END $$;

-- Keep a claim's "paid back" flag in step with payouts and advances
CREATE OR REPLACE FUNCTION public.fin_claim_sync(p_expense UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE e fin_expenses; v_cleared BIGINT; v_last RECORD;
BEGIN
  SELECT * INTO e FROM fin_expenses WHERE id = p_expense FOR UPDATE;
  IF NOT FOUND OR e.settle_journal_id IS NOT NULL THEN RETURN; END IF;   -- paid back directly in Phase 1 style
  SELECT amount INTO v_cleared FROM fin_item_cleared('expense', e.id);
  SELECT po.paid_on, po.account_id, po.reference INTO v_last FROM fin_payout_items i JOIN fin_payouts po ON po.id = i.payout_id
  WHERE i.target_type = 'expense' AND i.target_id = e.id AND po.status = 'paid' ORDER BY po.paid_on DESC, po.created_at DESC LIMIT 1;
  IF v_cleared >= e.amount THEN
    UPDATE fin_expenses SET settled = true, settled_amount = v_cleared, settled_on = coalesce(v_last.paid_on, fin_today()),
      settled_account_id = v_last.account_id, settled_reference = v_last.reference, updated_at = now() WHERE id = e.id;
  ELSE
    UPDATE fin_expenses SET settled = false, settled_amount = NULLIF(v_cleared, 0), settled_on = NULL, settled_account_id = NULL,
      settled_reference = NULL, updated_at = now() WHERE id = e.id;
  END IF;
END $$;

-- Payouts and advances also settle claims, so paying a claim directly, or voiding it,
-- must first check nothing else has touched it.
CREATE OR REPLACE FUNCTION public.fin_claim_touched(p_expense UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM fin_payout_items i JOIN fin_payouts po ON po.id = i.payout_id
                 WHERE i.target_type = 'expense' AND i.target_id = p_expense AND po.status IN ('planned', 'approved', 'paid'))
      OR EXISTS (SELECT 1 FROM fin_advance_applications a WHERE a.target_type = 'expense' AND a.target_id = p_expense AND a.reversed_at IS NULL)
$$;

-- Same as migration 002, plus: refuse when a payout or advance already covers the claim
CREATE OR REPLACE FUNCTION public.fin_expense_settle(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_e fin_expenses; v_acc fin_accounts; v_paid BIGINT; v_date DATE; v_out BIGINT; v_diff BIGINT; v_lines JSONB; v_res JSONB;
  v_debit_acc UUID; v_cp_type TEXT; v_cp_id TEXT; v_cp_name TEXT;
BEGIN
  SELECT * INTO v_e FROM fin_expenses WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'expense not found'; END IF;
  IF v_e.status <> 'approved' OR v_e.settled THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only an approved, unpaid bill or claim can be paid'; END IF;
  IF fin_claim_touched(v_e.id) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'this claim is on a payout: pay it from Payouts'; END IF;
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
  IF fin_claim_touched(v_e.id) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'this claim is on a payout or covered by an advance: cancel or void that first';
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

-- ── People, work types and rates ─────────────────────────────────────────
-- p: { id?, userId?, name, kind?, payMethod?, payNote?, notes?, status? }
CREATE OR REPLACE FUNCTION public.fin_person_save(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v_old fin_people; v_new fin_people; v_user UUID := nullif(p ->> 'userId', '')::uuid;
BEGIN
  IF p ? 'id' THEN
    SELECT * INTO v_old FROM fin_people WHERE id = (p ->> 'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'person not found'; END IF;
    UPDATE fin_people SET
      name = CASE WHEN p ? 'name' THEN fin_req_text(p, 'name', 1, 120) ELSE name END,
      kind = coalesce(nullif(p ->> 'kind', ''), kind),
      pay_method = CASE WHEN p ? 'payMethod' THEN nullif(p ->> 'payMethod', '') ELSE pay_method END,
      pay_note = CASE WHEN p ? 'payNote' THEN left(nullif(trim(p ->> 'payNote'), ''), 120) ELSE pay_note END,
      notes = CASE WHEN p ? 'notes' THEN nullif(trim(p ->> 'notes'), '') ELSE notes END,
      status = coalesce(nullif(p ->> 'status', ''), status), updated_at = now()
    WHERE id = v_old.id RETURNING * INTO v_new;
    PERFORM fin_audit(p_actor, 'person_update', 'person', v_new.id::text, to_jsonb(v_old), to_jsonb(v_new), nullif(trim(p ->> 'reason'), ''));
  ELSE
    IF v_user IS NOT NULL AND EXISTS (SELECT 1 FROM fin_people WHERE user_id = v_user) THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'this team member already has a finance profile';
    END IF;
    BEGIN
      INSERT INTO fin_people (user_id, name, kind, pay_method, pay_note, notes, created_by)
      VALUES (v_user,
        coalesce(nullif(trim(p ->> 'name'), ''), (SELECT display_name FROM qe_staff WHERE user_id = v_user), 'Team member'),
        coalesce(nullif(p ->> 'kind', ''), 'contractor'), nullif(p ->> 'payMethod', ''), left(nullif(trim(p ->> 'payNote'), ''), 120),
        nullif(trim(p ->> 'notes'), ''), p_actor)
      RETURNING * INTO v_new;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'someone with this name already has a profile';
    END;
    PERFORM fin_audit(p_actor, 'person_create', 'person', v_new.id::text, NULL, to_jsonb(v_new), NULL);
  END IF;
  RETURN to_jsonb(v_new);
END $$;

-- The person record for a login, made on first use from their staff name
CREATE OR REPLACE FUNCTION public.fin_person_for_user(p_user UUID, p_actor UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v UUID := fin_person_of_user(p_user);
BEGIN
  IF v IS NOT NULL THEN RETURN v; END IF;
  IF NOT EXISTS (SELECT 1 FROM qe_staff WHERE user_id = p_user) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only team members with a role can have pay recorded; ask an admin to add you';
  END IF;
  RETURN (fin_person_save(jsonb_build_object('userId', p_user, 'kind', 'employee'), p_actor) ->> 'id')::uuid;
END $$;

-- p: { id?, code?, name, accountId, defaultMethod, defaultUnit?, active? }
CREATE OR REPLACE FUNCTION public.fin_work_type_save(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_work_types; v_acc fin_accounts; v_method TEXT := p ->> 'defaultMethod';
BEGIN
  IF v_method IS NOT NULL AND NOT v_method = ANY (fin_pay_methods()) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'unknown pay method'; END IF;
  IF p ? 'accountId' THEN
    SELECT * INTO v_acc FROM fin_accounts WHERE id = (p ->> 'accountId')::uuid;
    IF NOT FOUND OR v_acc.type <> 'expense' OR v_acc.is_group OR v_acc.system_key = 'fx_difference' THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick a cost account for this work';
    END IF;
  END IF;
  IF p ? 'id' THEN
    UPDATE fin_work_types SET name = coalesce(nullif(trim(p ->> 'name'), ''), name), account_id = coalesce(v_acc.id, account_id),
      default_method = coalesce(v_method, default_method), default_unit = CASE WHEN p ? 'defaultUnit' THEN nullif(trim(p ->> 'defaultUnit'), '') ELSE default_unit END,
      active = coalesce((p ->> 'active')::boolean, active)
    WHERE id = (p ->> 'id')::uuid RETURNING * INTO v;
    IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'work type not found'; END IF;
  ELSE
    IF v_acc.id IS NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick a cost account for this work'; END IF;
    INSERT INTO fin_work_types (code, name, account_id, default_method, default_unit)
    VALUES (coalesce(nullif(p ->> 'code', ''), 'w' || substr(md5(random()::text), 1, 8)), fin_req_text(p, 'name', 1, 80), v_acc.id,
      coalesce(v_method, 'fixed'), nullif(trim(p ->> 'defaultUnit'), ''))
    RETURNING * INTO v;
  END IF;
  PERFORM fin_audit(p_actor, 'work_type_save', 'work_type', v.id::text, NULL, to_jsonb(v), NULL);
  RETURN to_jsonb(v);
END $$;

-- The default rate for a kind of work on a date: the person's own card first
CREATE OR REPLACE FUNCTION public.fin_rate_card_for(p_work_type UUID, p_person UUID, p_date DATE) RETURNS public.fin_rate_cards
LANGUAGE sql STABLE AS $$
  SELECT * FROM fin_rate_cards
  WHERE work_type_id = p_work_type AND (person_id = p_person OR person_id IS NULL)
    AND effective_from <= p_date AND (effective_to IS NULL OR effective_to >= p_date)
  ORDER BY person_id NULLS LAST, effective_from DESC LIMIT 1
$$;

-- p: { workTypeId, personId?, method, unit?, rate, currency, effectiveFrom, note? }
-- An open card for the same work and person ends the day before the new one starts.
CREATE OR REPLACE FUNCTION public.fin_rate_card_add(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_rate_cards; v_from DATE; v_person UUID := nullif(p ->> 'personId', '')::uuid; v_wt UUID := (p ->> 'workTypeId')::uuid;
BEGIN
  BEGIN v_from := (p ->> 'effectiveFrom')::date; EXCEPTION WHEN others THEN v_from := NULL; END;
  IF v_from IS NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'say from when the rate applies'; END IF;
  IF NOT (p ->> 'method') = ANY (fin_pay_methods()) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'unknown pay method'; END IF;
  IF NOT EXISTS (SELECT 1 FROM fin_work_types WHERE id = v_wt) THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'work type not found'; END IF;
  IF NOT EXISTS (SELECT 1 FROM fin_currencies WHERE code = p ->> 'currency' AND active) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick a currency'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('fin:rate:' || v_wt || ':' || coalesce(v_person::text, '*'), 0));
  IF EXISTS (SELECT 1 FROM fin_rate_cards WHERE work_type_id = v_wt AND person_id IS NOT DISTINCT FROM v_person AND effective_from >= v_from) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'a rate already starts on or after that date; pick a later date';
  END IF;
  UPDATE fin_rate_cards SET effective_to = v_from - 1, ended_by = p_actor
  WHERE work_type_id = v_wt AND person_id IS NOT DISTINCT FROM v_person AND (effective_to IS NULL OR effective_to >= v_from);
  INSERT INTO fin_rate_cards (work_type_id, person_id, method, unit, rate, currency, effective_from, note, created_by)
  VALUES (v_wt, v_person, p ->> 'method', nullif(trim(p ->> 'unit'), ''), fin_money(p, 'rate', true), p ->> 'currency', v_from,
          nullif(trim(p ->> 'note'), ''), p_actor)
  RETURNING * INTO v;
  PERFORM fin_audit(p_actor, 'rate_card_add', 'rate_card', v.id::text, NULL, to_jsonb(v), nullif(trim(p ->> 'note'), ''));
  RETURN to_jsonb(v);
END $$;

-- p: { id, effectiveTo }
CREATE OR REPLACE FUNCTION public.fin_rate_card_end(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_rate_cards; v_to DATE := (p ->> 'effectiveTo')::date;
BEGIN
  SELECT * INTO v FROM fin_rate_cards WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'rate not found'; END IF;
  IF v.effective_to IS NOT NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'this rate has already ended'; END IF;
  IF v_to IS NULL OR v_to < v.effective_from THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'the end date must be on or after the start'; END IF;
  UPDATE fin_rate_cards SET effective_to = v_to, ended_by = p_actor WHERE id = v.id RETURNING * INTO v;
  PERFORM fin_audit(p_actor, 'rate_card_end', 'rate_card', v.id::text, NULL, to_jsonb(v), NULL);
  RETURN to_jsonb(v);
END $$;

-- ── Contributions ────────────────────────────────────────────────────────
-- p: { id?, personId?, projectId?, workTypeId, description, method?, unit?, quantity?, rate?, baseAmount?,
--      currency?, assignedOn?, workFrom?, workTo?, dueOn?, notes?, agree?, submit?, reason?, _elevated }
-- Without _elevated the work can only be your own (personId is ignored).
-- Once pay is agreed, changing quantity, rate or amount needs a reason; work already
-- sent for approval goes back to the start of approval.
CREATE OR REPLACE FUNCTION public.fin_contribution_save(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_old fin_contributions; v_new fin_contributions; v_elev BOOLEAN := coalesce((p ->> '_elevated')::boolean, false);
  v_person UUID; v_wt fin_work_types; v_card fin_rate_cards; v_method TEXT; v_rate BIGINT; v_qty NUMERIC; v_base BIGINT;
  v_cur TEXT; v_amount BIGINT; v_assigned DATE; v_status TEXT; v_round INTEGER; v_pay_changed BOOLEAN := false; v_reason TEXT := nullif(trim(p ->> 'reason'), '');
BEGIN
  IF p ? 'id' THEN
    SELECT * INTO v_old FROM fin_contributions WHERE id = (p ->> 'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'work record not found'; END IF;
    IF v_old.status NOT IN ('assigned', 'agreed', 'submitted', 'rejected') THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'approved or cancelled work cannot be edited';
    END IF;
    IF NOT v_elev AND v_old.person_id IS DISTINCT FROM fin_person_of_user(p_actor) THEN
      RAISE EXCEPTION 'fin:forbidden' USING DETAIL = 'you can only change your own work';
    END IF;
    v_person := v_old.person_id;
  ELSIF v_elev AND nullif(p ->> 'personId', '') IS NOT NULL THEN
    v_person := (p ->> 'personId')::uuid;
  ELSE
    v_person := fin_person_for_user(p_actor, p_actor);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fin_people WHERE id = v_person AND status = 'active') THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick an active person';
  END IF;

  SELECT * INTO v_wt FROM fin_work_types WHERE id = coalesce(nullif(p ->> 'workTypeId', '')::uuid, v_old.work_type_id);
  IF NOT FOUND OR NOT v_wt.active THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick a kind of work'; END IF;
  IF nullif(p ->> 'projectId', '') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM fin_projects WHERE id = (p ->> 'projectId')::uuid AND financial_status = 'open') THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick an open project';
  END IF;

  v_assigned := coalesce(nullif(p ->> 'assignedOn', '')::date, v_old.assigned_on, fin_today());
  v_card := fin_rate_card_for(v_wt.id, v_person, v_assigned);
  v_method := coalesce(nullif(p ->> 'method', ''), v_old.method, v_card.method, v_wt.default_method);
  IF NOT v_method = ANY (fin_pay_methods()) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'unknown pay method'; END IF;
  v_cur := coalesce(nullif(p ->> 'currency', ''), v_old.currency, v_card.currency, fin_reporting_currency());
  IF NOT EXISTS (SELECT 1 FROM fin_currencies WHERE code = v_cur AND active) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick a currency'; END IF;
  IF p ? 'rate' AND jsonb_typeof(p -> 'rate') = 'number' THEN v_rate := fin_money(p, 'rate', true);
  ELSIF v_old.id IS NOT NULL THEN v_rate := v_old.rate;
  ELSIF v_card.id IS NOT NULL AND v_card.currency = v_cur AND v_card.method = v_method THEN v_rate := v_card.rate;
  ELSE RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'there is no default rate for this work: enter the agreed rate';
  END IF;
  v_qty := coalesce((p ->> 'quantity')::numeric, v_old.quantity, 1);
  IF v_qty < 0 OR v_qty > 100000 OR v_qty <> round(v_qty, 2) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'quantity must be 0 to 100,000 with up to 2 decimals'; END IF;
  v_base := CASE WHEN p ? 'baseAmount' THEN fin_money(p, 'baseAmount', true) ELSE v_old.base_amount END;
  v_amount := fin_pay_amount(v_method, v_qty, v_rate, v_base);

  IF v_old.id IS NOT NULL THEN
    v_pay_changed := v_amount <> v_old.estimated_amount OR v_rate <> v_old.rate OR v_method <> v_old.method OR v_cur <> v_old.currency;
    IF v_pay_changed AND v_old.status IN ('agreed', 'submitted', 'rejected') AND coalesce(length(v_reason), 0) < 3 THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'the pay was already agreed: say why it is changing';
    END IF;
  END IF;

  v_status := coalesce(v_old.status, 'assigned');
  v_round := coalesce(v_old.round, 1);
  IF v_status = 'submitted' AND v_pay_changed THEN v_round := v_round + 1; END IF;
  IF coalesce((p ->> 'agree')::boolean, false) AND v_status = 'assigned' THEN v_status := 'agreed'; END IF;
  IF coalesce((p ->> 'submit')::boolean, false) THEN
    IF v_status = 'rejected' THEN v_round := v_round + 1; END IF;
    v_status := 'submitted';
  END IF;

  IF v_old.id IS NOT NULL THEN
    UPDATE fin_contributions SET
      project_id = CASE WHEN p ? 'projectId' THEN nullif(p ->> 'projectId', '')::uuid ELSE project_id END,
      work_type_id = v_wt.id, description = coalesce(left(nullif(trim(p ->> 'description'), ''), 300), description),
      method = v_method, unit = CASE WHEN p ? 'unit' THEN nullif(trim(p ->> 'unit'), '') ELSE unit END,
      quantity = v_qty, rate = v_rate, base_amount = v_base, currency = v_cur, estimated_amount = v_amount,
      rate_overridden = (v_card.id IS NULL OR v_card.rate <> v_rate OR v_card.currency <> v_cur OR v_card.method <> v_method),
      rate_card_id = CASE WHEN v_card.id IS NOT NULL AND v_card.rate = v_rate AND v_card.currency = v_cur THEN v_card.id END,
      assigned_on = v_assigned,
      work_from = CASE WHEN p ? 'workFrom' THEN nullif(p ->> 'workFrom', '')::date ELSE work_from END,
      work_to = CASE WHEN p ? 'workTo' THEN nullif(p ->> 'workTo', '')::date ELSE work_to END,
      due_on = CASE WHEN p ? 'dueOn' THEN nullif(p ->> 'dueOn', '')::date ELSE due_on END,
      notes = CASE WHEN p ? 'notes' THEN nullif(trim(p ->> 'notes'), '') ELSE notes END,
      status = v_status, round = v_round,
      approved_amount = CASE WHEN v_round <> v_old.round THEN NULL ELSE approved_amount END,
      agreed_at = CASE WHEN v_status IN ('agreed', 'submitted') AND agreed_at IS NULL AND v_old.status = 'assigned' AND coalesce((p ->> 'agree')::boolean, false) THEN now() ELSE agreed_at END,
      agreed_by = CASE WHEN v_old.status = 'assigned' AND coalesce((p ->> 'agree')::boolean, false) THEN p_actor ELSE agreed_by END,
      submitted_at = CASE WHEN v_status = 'submitted' AND v_old.status <> 'submitted' THEN now() ELSE submitted_at END,
      updated_at = now()
    WHERE id = v_old.id RETURNING * INTO v_new;
    PERFORM fin_audit(p_actor, CASE WHEN v_pay_changed AND v_old.status <> 'assigned' THEN 'contribution_adjust' ELSE 'contribution_update' END,
      'contribution', v_new.id::text,
      jsonb_build_object('amount', v_old.estimated_amount, 'rate', v_old.rate, 'quantity', v_old.quantity, 'status', v_old.status),
      jsonb_build_object('amount', v_new.estimated_amount, 'rate', v_new.rate, 'quantity', v_new.quantity, 'status', v_new.status), v_reason);
  ELSE
    INSERT INTO fin_contributions (number, person_id, project_id, work_type_id, description, method, unit, quantity, rate, base_amount,
      rate_card_id, rate_overridden, currency, estimated_amount, status, assigned_on, work_from, work_to, due_on,
      agreed_at, agreed_by, submitted_at, notes, created_by)
    VALUES (fin_next_number('contribution', 'W-'), v_person, nullif(p ->> 'projectId', '')::uuid, v_wt.id,
      fin_req_text(p, 'description', 1, 300), v_method, coalesce(nullif(trim(p ->> 'unit'), ''), v_card.unit, v_wt.default_unit),
      v_qty, v_rate, v_base,
      CASE WHEN v_card.id IS NOT NULL AND v_card.rate = v_rate AND v_card.currency = v_cur THEN v_card.id END,
      (v_card.id IS NULL OR v_card.rate <> v_rate OR v_card.currency <> v_cur OR v_card.method <> v_method),
      v_cur, v_amount, v_status, v_assigned, nullif(p ->> 'workFrom', '')::date, nullif(p ->> 'workTo', '')::date,
      nullif(p ->> 'dueOn', '')::date,
      CASE WHEN v_status IN ('agreed', 'submitted') THEN now() END, CASE WHEN v_status IN ('agreed', 'submitted') THEN p_actor END,
      CASE WHEN v_status = 'submitted' THEN now() END, nullif(trim(p ->> 'notes'), ''), p_actor)
    RETURNING * INTO v_new;
    PERFORM fin_audit(p_actor, 'contribution_create', 'contribution', v_new.id::text, NULL,
      jsonb_build_object('amount', v_new.estimated_amount, 'currency', v_new.currency, 'status', v_new.status), NULL);
  END IF;
  RETURN to_jsonb(v_new);
END $$;

-- p: { id, action: 'agree' | 'submit', _elevated }
CREATE OR REPLACE FUNCTION public.fin_contribution_step(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_contributions; v_elev BOOLEAN := coalesce((p ->> '_elevated')::boolean, false);
BEGIN
  SELECT * INTO v FROM fin_contributions WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'work record not found'; END IF;
  IF NOT v_elev AND v.person_id IS DISTINCT FROM fin_person_of_user(p_actor) THEN
    RAISE EXCEPTION 'fin:forbidden' USING DETAIL = 'you can only move your own work forward';
  END IF;
  IF p ->> 'action' = 'agree' THEN
    IF v.status <> 'assigned' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only new work can be agreed'; END IF;
    UPDATE fin_contributions SET status = 'agreed', agreed_at = now(), agreed_by = p_actor, updated_at = now() WHERE id = v.id RETURNING * INTO v;
  ELSIF p ->> 'action' = 'submit' THEN
    IF v.status NOT IN ('assigned', 'agreed', 'rejected') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'this work cannot be sent for approval now'; END IF;
    UPDATE fin_contributions SET status = 'submitted', submitted_at = now(), round = round + CASE WHEN status = 'rejected' THEN 1 ELSE 0 END,
      updated_at = now() WHERE id = v.id RETURNING * INTO v;
  ELSE
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'action must be agree or submit';
  END IF;
  PERFORM fin_audit(p_actor, 'contribution_' || (p ->> 'action'), 'contribution', v.id::text, NULL, NULL, NULL);
  RETURN to_jsonb(v);
END $$;

-- Book an approved contribution: cost of the work, owed to the person
CREATE OR REPLACE FUNCTION public.fin_contribution_post(p_id UUID, p_actor UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v fin_contributions; v_wt fin_work_types; v_pp fin_people; v_date DATE; v_rep BIGINT; v_res JSONB; v_rate NUMERIC;
BEGIN
  SELECT * INTO v FROM fin_contributions WHERE id = p_id FOR UPDATE;
  SELECT * INTO v_wt FROM fin_work_types WHERE id = v.work_type_id;
  SELECT * INTO v_pp FROM fin_people WHERE id = v.person_id;
  v_date := fin_open_date(least(coalesce(v.work_to, fin_today()), fin_today()));
  v_rep := fin_rep_on(v.approved_amount, v.currency, v_date);
  v_rate := fin_implied_rate(v_rep, v.approved_amount, v.currency);
  v_res := fin_post(jsonb_build_object('date', v_date, 'kind', 'earning', 'projectId', v.project_id,
    'memo', left(v.number || ' ' || v_pp.name || ': ' || v.description, 300),
    'sourceType', 'fin_contribution', 'sourceId', v.id, 'idempotencyKey', 'earning:' || v.id || ':' || v.round,
    'lines', jsonb_build_array(
      jsonb_build_object('accountId', v_wt.account_id, 'side', 'debit', 'amount', v.approved_amount, 'currency', v.currency,
        'rate', v_rate, 'reporting', v_rep, 'projectId', v.project_id, 'counterpartyType', 'person', 'counterpartyId', fin_person_cp(v_pp),
        'counterpartyName', v_pp.name, 'reference', v.number),
      jsonb_build_object('accountId', fin_account_id('pay_owed'), 'side', 'credit', 'amount', v.approved_amount, 'currency', v.currency,
        'rate', v_rate, 'reporting', v_rep, 'projectId', v.project_id, 'counterpartyType', 'person', 'counterpartyId', fin_person_cp(v_pp),
        'counterpartyName', v_pp.name, 'reference', v.number))), p_actor);
  UPDATE fin_contributions SET status = 'approved', approved_at = now(), approved_on = v_date, reporting_amount = v_rep, fx_rate = v_rate,
    journal_id = (v_res ->> 'id')::uuid, updated_at = now() WHERE id = v.id;
  RETURN (v_res ->> 'id')::uuid;
END $$;

-- p: { id, decision, reason?, approvedAmount?, actorName? }
-- Nobody approves pay for their own work. A different approved amount needs a reason
-- and is kept on the approval. Above "second approval over", two different people approve.
CREATE OR REPLACE FUNCTION public.fin_contribution_decide(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v fin_contributions; v_s fin_settings; v_pp fin_people; v_amount BIGINT; v_rep BIGINT; v_needed INTEGER := 1; v_have INTEGER;
BEGIN
  SELECT * INTO v FROM fin_contributions WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'work record not found'; END IF;
  IF v.status <> 'submitted' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only work sent for approval can be decided'; END IF;
  SELECT * INTO v_pp FROM fin_people WHERE id = v.person_id;
  IF v_pp.user_id = p_actor THEN RAISE EXCEPTION 'fin:self_approval' USING DETAIL = 'someone else must approve pay for your own work'; END IF;
  IF p ->> 'decision' NOT IN ('approve', 'reject') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'decision must be approve or reject'; END IF;
  IF EXISTS (SELECT 1 FROM fin_approvals WHERE entity_type = 'contribution' AND entity_id = v.id AND round = v.round AND actor = p_actor) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'you have already decided on this work';
  END IF;
  IF p ->> 'decision' = 'reject' THEN
    INSERT INTO fin_approvals (entity_type, entity_id, round, decision, actor, actor_name, reason)
    VALUES ('contribution', v.id, v.round, 'reject', p_actor, nullif(p ->> 'actorName', ''), fin_req_text(p, 'reason', 3));
    UPDATE fin_contributions SET status = 'rejected', rejected_reason = p ->> 'reason', approved_amount = NULL, updated_at = now() WHERE id = v.id;
    PERFORM fin_audit(p_actor, 'contribution_reject', 'contribution', v.id::text, NULL, NULL, p ->> 'reason');
    RETURN jsonb_build_object('status', 'rejected');
  END IF;

  -- The first approver of a round may settle a different amount; later approvers approve that amount
  v_amount := coalesce(v.approved_amount, v.estimated_amount);
  IF p ? 'approvedAmount' AND jsonb_typeof(p -> 'approvedAmount') = 'number' AND fin_money(p, 'approvedAmount') <> v_amount THEN
    IF EXISTS (SELECT 1 FROM fin_approvals WHERE entity_type = 'contribution' AND entity_id = v.id AND round = v.round AND decision = 'approve') THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'someone has already approved this amount: send it back to change it';
    END IF;
    IF coalesce(length(trim(p ->> 'reason')), 0) < 3 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'say why the approved amount differs'; END IF;
    v_amount := fin_money(p, 'approvedAmount');
  END IF;
  IF v_amount <= 0 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'there is nothing to pay; cancel it instead'; END IF;
  UPDATE fin_contributions SET approved_amount = v_amount, updated_at = now() WHERE id = v.id;

  SELECT * INTO v_s FROM fin_settings WHERE id;
  v_rep := fin_rep_on(v_amount, v.currency, fin_today());
  INSERT INTO fin_approvals (entity_type, entity_id, round, decision, actor, actor_name, reason)
  VALUES ('contribution', v.id, v.round, 'approve', p_actor, nullif(p ->> 'actorName', ''), nullif(trim(p ->> 'reason'), ''));
  IF v_s.second_approval_over IS NOT NULL AND v_rep > v_s.second_approval_over THEN v_needed := 2; END IF;
  SELECT count(DISTINCT actor) INTO v_have FROM fin_approvals
  WHERE entity_type = 'contribution' AND entity_id = v.id AND round = v.round AND decision = 'approve';
  PERFORM fin_audit(p_actor, 'contribution_approve', 'contribution', v.id::text, NULL,
    jsonb_build_object('approvals', v_have, 'needed', v_needed, 'amount', v_amount), nullif(trim(p ->> 'reason'), ''));
  IF v_have >= v_needed THEN
    PERFORM fin_contribution_post(v.id, p_actor);
    RETURN jsonb_build_object('status', 'approved', 'approvals', v_have, 'needed', v_needed);
  END IF;
  RETURN jsonb_build_object('status', 'submitted', 'approvals', v_have, 'needed', v_needed);
END $$;

-- p: { id, reason, _elevated }. Approved work can be cancelled only by an approver
-- and only while nothing has been paid against it; its cost is reversed.
CREATE OR REPLACE FUNCTION public.fin_contribution_cancel(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_contributions; v_reason TEXT := fin_req_text(p, 'reason', 3); v_elev BOOLEAN := coalesce((p ->> '_elevated')::boolean, false);
BEGIN
  SELECT * INTO v FROM fin_contributions WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND OR v.status = 'cancelled' THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'work record not found'; END IF;
  IF NOT v_elev AND (v.status = 'approved' OR v.created_by IS DISTINCT FROM p_actor) THEN
    RAISE EXCEPTION 'fin:forbidden' USING DETAIL = 'only an approver can cancel this';
  END IF;
  IF EXISTS (SELECT 1 FROM fin_payout_items i JOIN fin_payouts po ON po.id = i.payout_id
             WHERE i.target_type = 'contribution' AND i.target_id = v.id AND po.status IN ('planned', 'approved', 'paid'))
     OR EXISTS (SELECT 1 FROM fin_advance_applications a WHERE a.target_type = 'contribution' AND a.target_id = v.id AND a.reversed_at IS NULL) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'this work is on a payout or covered by an advance: cancel or void that first';
  END IF;
  IF v.journal_id IS NOT NULL THEN
    PERFORM fin_reverse(jsonb_build_object('entryId', v.journal_id, 'reason', v_reason), p_actor);
  END IF;
  UPDATE fin_contributions SET status = 'cancelled', cancel_reason = v_reason, updated_at = now() WHERE id = v.id;
  PERFORM fin_audit(p_actor, 'contribution_cancel', 'contribution', v.id::text, NULL, NULL, v_reason);
  RETURN jsonb_build_object('status', 'cancelled');
END $$;

-- ── Payouts ──────────────────────────────────────────────────────────────
-- What can still go on a payout for a person, in one currency or all
CREATE OR REPLACE FUNCTION public.fin_payable_items(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE AS $$
DECLARE v_pp fin_people;
BEGIN
  SELECT * INTO v_pp FROM fin_people WHERE id = (p ->> 'personId')::uuid;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'person not found'; END IF;
  RETURN (SELECT coalesce(jsonb_agg(x ORDER BY x ->> 'dueOn' NULLS LAST, x ->> 'label'), '[]') FROM (
    SELECT jsonb_build_object('type', 'contribution', 'id', c.id, 'number', c.number, 'label', c.description,
      'projectNumber', pr.number, 'projectName', pr.name, 'workType', wt.name, 'currency', c.currency,
      'total', c.approved_amount, 'cleared', cl.amount, 'reserved', fin_item_reserved('contribution', c.id),
      'available', c.approved_amount - cl.amount - fin_item_reserved('contribution', c.id),
      'dueOn', coalesce(c.due_on, c.approved_on), 'date', coalesce(c.work_to, c.assigned_on)) AS x
    FROM fin_contributions c JOIN fin_work_types wt ON wt.id = c.work_type_id LEFT JOIN fin_projects pr ON pr.id = c.project_id
    CROSS JOIN LATERAL fin_item_cleared('contribution', c.id) cl
    WHERE c.person_id = v_pp.id AND c.status = 'approved' AND c.approved_amount > cl.amount
      AND (nullif(p ->> 'currency', '') IS NULL OR c.currency = p ->> 'currency')
    UNION ALL
    SELECT jsonb_build_object('type', 'expense', 'id', e.id, 'number', e.number, 'label', e.title,
      'projectNumber', NULL, 'projectName', NULL, 'workType', 'Paid back: ' || a.name, 'currency', e.currency,
      'total', e.amount, 'cleared', cl.amount, 'reserved', fin_item_reserved('expense', e.id),
      'available', e.amount - cl.amount - fin_item_reserved('expense', e.id), 'dueOn', e.due_on, 'date', e.incurred_on)
    FROM fin_expenses e JOIN fin_accounts a ON a.id = e.category_id CROSS JOIN LATERAL fin_item_cleared('expense', e.id) cl
    WHERE fin_claim_is_for(e, v_pp) AND e.status = 'approved' AND NOT e.settled AND e.settle_journal_id IS NULL AND e.amount > cl.amount
      AND (nullif(p ->> 'currency', '') IS NULL OR e.currency = p ->> 'currency')) q);
END $$;

-- p: { personId, accountId, method, plannedOn?, items: [{ type, id, amount? }], amount?, advance?, note? }
-- With amount and no per-item amounts, it is spread over the items in the order given
-- (the screen sends oldest first). Anything over the items is an advance only when
-- "advance" is true. An advance alone: no items, advance true.
CREATE OR REPLACE FUNCTION public.fin_payout_create(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_pp fin_people; v_acc fin_accounts; v_po fin_payouts; v_it JSONB; v_item RECORD; v_avail BIGINT; v_want BIGINT;
  v_left BIGINT; v_explicit BOOLEAN; v_total BIGINT := 0; v_no INTEGER := 0; v_advance BIGINT := 0; v_amount BIGINT;
  v_s fin_settings; v_rep BIGINT; v_planned DATE := coalesce(nullif(p ->> 'plannedOn', '')::date, fin_today()); v_seen TEXT[] := '{}';
BEGIN
  SELECT * INTO v_pp FROM fin_people WHERE id = (p ->> 'personId')::uuid FOR UPDATE;   -- one payout at a time per person
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'person not found'; END IF;
  SELECT * INTO v_acc FROM fin_accounts WHERE id = (p ->> 'accountId')::uuid;
  IF NOT FOUND OR NOT v_acc.is_money OR v_acc.status <> 'active' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick the money account it will be paid from'; END IF;
  IF coalesce(p ->> 'method', '') NOT IN ('mpesa', 'bank', 'cash', 'other') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick how it will be paid'; END IF;
  IF jsonb_typeof(coalesce(p -> 'items', '[]')) <> 'array' OR jsonb_array_length(coalesce(p -> 'items', '[]')) > 100 THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'at most 100 items on one payout';
  END IF;
  v_explicit := EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(p -> 'items', '[]')) e WHERE jsonb_typeof(e -> 'amount') = 'number');
  v_amount := CASE WHEN jsonb_typeof(p -> 'amount') = 'number' THEN fin_money(p, 'amount') END;
  v_left := v_amount;

  INSERT INTO fin_payouts (number, person_id, amount, currency, account_id, method, planned_on, note, created_by)
  VALUES (fin_next_number('payout', 'PO-'), v_pp.id, 1, v_acc.currency, v_acc.id, p ->> 'method', v_planned,
          nullif(trim(p ->> 'note'), ''), p_actor)
  RETURNING * INTO v_po;

  FOR v_it IN SELECT * FROM jsonb_array_elements(coalesce(p -> 'items', '[]')) LOOP
    IF (v_it ->> 'type') || ':' || (v_it ->> 'id') = ANY (v_seen) THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'an item is listed twice'; END IF;
    v_seen := v_seen || ((v_it ->> 'type') || ':' || (v_it ->> 'id'));
    SELECT * INTO v_item FROM fin_payable(v_it ->> 'type', (v_it ->> 'id')::uuid);
    IF v_item.person_id IS NULL OR v_item.person_id <> v_pp.id THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'every item must be approved and belong to ' || v_pp.name;
    END IF;
    IF v_item.settled_elsewhere THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = v_item.label || ' was already paid back'; END IF;
    IF v_item.currency <> v_acc.currency THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('%s is in %s; pay it from a %s account, on its own payout', v_item.label, v_item.currency, v_item.currency);
    END IF;
    v_avail := v_item.total - (SELECT amount FROM fin_item_cleared(v_it ->> 'type', (v_it ->> 'id')::uuid))
               - fin_item_reserved(v_it ->> 'type', (v_it ->> 'id')::uuid, v_po.id);
    IF v_avail <= 0 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = v_item.label || ' is already fully paid or on another payout'; END IF;
    IF v_explicit THEN
      v_want := fin_money(v_it, 'amount');
      IF v_want > v_avail THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('%s has only %s left to pay', v_item.label, v_avail); END IF;
    ELSIF v_left IS NOT NULL THEN
      v_want := least(v_avail, v_left);
      v_left := v_left - v_want;
    ELSE
      v_want := v_avail;
    END IF;
    IF v_want > 0 THEN
      v_no := v_no + 1;
      INSERT INTO fin_payout_items (payout_id, line_no, target_type, target_id, amount) VALUES (v_po.id, v_no, v_it ->> 'type', (v_it ->> 'id')::uuid, v_want);
      v_total := v_total + v_want;
    END IF;
  END LOOP;

  IF v_amount IS NOT NULL AND v_amount > v_total THEN
    IF NOT coalesce((p ->> 'advance')::boolean, false) THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('the amount is %s more than the items selected; tick "pay the rest as an advance" or lower it', v_amount - v_total);
    END IF;
    v_advance := v_amount - v_total;
  ELSIF v_amount IS NOT NULL AND v_explicit AND v_amount <> v_total THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'the item amounts do not add up to the payout amount';
  END IF;
  IF v_total + v_advance <= 0 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick what to pay, or enter an advance amount'; END IF;

  SELECT * INTO v_s FROM fin_settings WHERE id;
  v_rep := fin_rep_on(v_total + v_advance, v_acc.currency, v_planned);
  UPDATE fin_payouts SET amount = v_total + v_advance, advance_amount = v_advance,
    needs_approval = (v_rep > v_s.self_approve_limit OR v_pp.user_id = p_actor OR v_advance > 0)
  WHERE id = v_po.id RETURNING * INTO v_po;
  PERFORM fin_audit(p_actor, 'payout_create', 'payout', v_po.id::text, NULL,
    jsonb_build_object('amount', v_po.amount, 'currency', v_po.currency, 'advance', v_advance, 'items', v_no), NULL);
  RETURN to_jsonb(v_po);
END $$;

-- p: { id, decision, reason?, actorName? }. Not the person being paid, not who planned it.
CREATE OR REPLACE FUNCTION public.fin_payout_decide(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_payouts; v_pp fin_people; v_s fin_settings; v_needed INTEGER := 1; v_have INTEGER;
BEGIN
  SELECT * INTO v FROM fin_payouts WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'payout not found'; END IF;
  IF v.status <> 'planned' THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'only a planned payout can be approved'; END IF;
  SELECT * INTO v_pp FROM fin_people WHERE id = v.person_id;
  IF v_pp.user_id = p_actor THEN RAISE EXCEPTION 'fin:self_approval' USING DETAIL = 'someone else must approve a payout to you'; END IF;
  IF v.created_by = p_actor THEN RAISE EXCEPTION 'fin:self_approval' USING DETAIL = 'someone other than the person who planned it must approve it'; END IF;
  IF p ->> 'decision' NOT IN ('approve', 'reject') THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'decision must be approve or reject'; END IF;
  IF EXISTS (SELECT 1 FROM fin_approvals WHERE entity_type = 'payout' AND entity_id = v.id AND actor = p_actor) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'you have already decided on this payout';
  END IF;
  IF p ->> 'decision' = 'reject' THEN
    INSERT INTO fin_approvals (entity_type, entity_id, round, decision, actor, actor_name, reason)
    VALUES ('payout', v.id, 1, 'reject', p_actor, nullif(p ->> 'actorName', ''), fin_req_text(p, 'reason', 3));
    UPDATE fin_payouts SET status = 'cancelled', cancel_reason = p ->> 'reason', updated_at = now() WHERE id = v.id;
    PERFORM fin_audit(p_actor, 'payout_reject', 'payout', v.id::text, NULL, NULL, p ->> 'reason');
    RETURN jsonb_build_object('status', 'cancelled');
  END IF;
  INSERT INTO fin_approvals (entity_type, entity_id, round, decision, actor, actor_name, reason)
  VALUES ('payout', v.id, 1, 'approve', p_actor, nullif(p ->> 'actorName', ''), nullif(trim(p ->> 'reason'), ''));
  SELECT * INTO v_s FROM fin_settings WHERE id;
  IF v_s.second_approval_over IS NOT NULL AND fin_rep_on(v.amount, v.currency, v.planned_on) > v_s.second_approval_over THEN v_needed := 2; END IF;
  SELECT count(DISTINCT actor) INTO v_have FROM fin_approvals WHERE entity_type = 'payout' AND entity_id = v.id AND decision = 'approve';
  IF v_have >= v_needed THEN UPDATE fin_payouts SET status = 'approved', updated_at = now() WHERE id = v.id; END IF;
  PERFORM fin_audit(p_actor, 'payout_approve', 'payout', v.id::text, NULL, jsonb_build_object('approvals', v_have, 'needed', v_needed), nullif(trim(p ->> 'reason'), ''));
  RETURN jsonb_build_object('status', CASE WHEN v_have >= v_needed THEN 'approved' ELSE 'planned' END, 'approvals', v_have, 'needed', v_needed);
END $$;

-- p: { id, paidOn?, reference?, confirmed: true }
-- Records money that has already left the account. The person being paid cannot record it.
CREATE OR REPLACE FUNCTION public.fin_payout_pay(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v fin_payouts; v_pp fin_people; v_acc fin_accounts; v_date DATE; v_it RECORD; v_item RECORD; v_cleared RECORD; v_share BIGINT;
  v_lines JSONB := '[]'; v_dr BIGINT := 0; v_out BIGINT; v_adv_rep BIGINT; v_diff BIGINT; v_res JSONB; v_ref TEXT := nullif(trim(p ->> 'reference'), '');
BEGIN
  SELECT * INTO v FROM fin_payouts WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'payout not found'; END IF;
  IF v.status = 'paid' THEN RETURN jsonb_build_object('id', v.journal_id, 'duplicate', true); END IF;
  IF NOT (v.status = 'approved' OR (v.status = 'planned' AND NOT v.needs_approval)) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = CASE WHEN v.status = 'planned' THEN 'this payout needs approval first' ELSE 'this payout cannot be paid' END;
  END IF;
  IF NOT coalesce((p ->> 'confirmed')::boolean, false) THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'confirm that the money has left the account';
  END IF;
  SELECT * INTO v_pp FROM fin_people WHERE id = v.person_id FOR UPDATE;
  IF v_pp.user_id = p_actor THEN RAISE EXCEPTION 'fin:self_approval' USING DETAIL = 'someone else must record a payment to you'; END IF;
  IF v.method IN ('mpesa', 'bank') AND v_ref IS NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'enter the M-Pesa or bank reference'; END IF;
  v_acc := fin_check_money_account(v.account_id, p_actor);
  v_date := coalesce(nullif(p ->> 'paidOn', '')::date, fin_today());
  IF v_date > fin_today() THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'a payment cannot be dated in the future'; END IF;
  v_out := fin_rep_on(v.amount, v.currency, v_date);

  FOR v_it IN SELECT * FROM fin_payout_items WHERE payout_id = v.id ORDER BY line_no LOOP
    SELECT * INTO v_item FROM fin_payable(v_it.target_type, v_it.target_id);
    IF v_item.person_id IS NULL THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'an item on this payout is no longer approved; cancel the payout and plan it again'; END IF;
    SELECT * INTO v_cleared FROM fin_item_cleared(v_it.target_type, v_it.target_id);
    IF v_cleared.amount + v_it.amount > v_item.total THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = v_item.label || ' would be paid more than it is worth'; END IF;
    -- Each item clears its share of what it was booked at, so the liability ends at exactly zero
    v_share := fin_share(v_item.total_rep, v_item.total, v_cleared.amount, v_it.amount);
    UPDATE fin_payout_items SET reporting = v_share WHERE id = v_it.id;
    v_dr := v_dr + v_share;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', v_item.liability, 'side', 'debit', 'amount', v_it.amount,
      'currency', v.currency, 'rate', fin_implied_rate(v_share, v_it.amount, v.currency), 'reporting', v_share, 'projectId', v_item.project_id,
      'counterpartyType', 'person', 'counterpartyId', fin_person_cp(v_pp), 'counterpartyName', v_pp.name,
      'reference', split_part(v_item.label, ' ', 1)));
  END LOOP;
  IF v.advance_amount > 0 THEN
    v_adv_rep := fin_share(v_out, v.amount, v.amount - v.advance_amount, v.advance_amount);
    v_dr := v_dr + v_adv_rep;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', fin_account_id('advances'), 'side', 'debit', 'amount', v.advance_amount,
      'currency', v.currency, 'rate', fin_implied_rate(v_adv_rep, v.advance_amount, v.currency), 'reporting', v_adv_rep,
      'counterpartyType', 'person', 'counterpartyId', fin_person_cp(v_pp), 'counterpartyName', v_pp.name, 'reference', v.number));
  END IF;
  v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', v_acc.id, 'side', 'credit', 'amount', v.amount, 'currency', v.currency,
    'rate', fin_implied_rate(v_out, v.amount, v.currency), 'reporting', v_out, 'counterpartyType', 'person',
    'counterpartyId', fin_person_cp(v_pp), 'counterpartyName', v_pp.name, 'reference', v_ref));
  v_diff := v_dr - v_out;
  IF v_diff <> 0 THEN
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('accountId', fin_account_id('fx_difference'),
      'side', CASE WHEN v_diff > 0 THEN 'credit' ELSE 'debit' END, 'amount', abs(v_diff), 'currency', fin_reporting_currency()));
  END IF;
  v_res := fin_post(jsonb_build_object('date', v_date, 'kind', 'payout',
    'memo', left(v.number || ' paid to ' || v_pp.name, 300), 'sourceType', 'fin_payout', 'sourceId', v.id,
    'idempotencyKey', 'payout:' || v.id, 'lines', v_lines), p_actor);
  UPDATE fin_payouts SET status = 'paid', paid_on = v_date, reference = v_ref, journal_id = (v_res ->> 'id')::uuid,
    confirmed_by = p_actor, confirmed_at = now(), updated_at = now() WHERE id = v.id;
  PERFORM fin_claim_sync(target_id) FROM fin_payout_items WHERE payout_id = v.id AND target_type = 'expense';
  PERFORM fin_audit(p_actor, 'payout_pay', 'payout', v.id::text, NULL, jsonb_build_object('paidOn', v_date, 'reference', v_ref, 'amount', v.amount), NULL);
  RETURN v_res;
END $$;

-- p: { id, reason }. A planned or approved payout is cancelled; a paid one is voided
-- (its entry reversed, its items owed again). Voiding is for a payment that did not happen
-- or was recorded twice.
CREATE OR REPLACE FUNCTION public.fin_payout_void(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_payouts; v_reason TEXT := fin_req_text(p, 'reason', 3); v_adv_used BIGINT; v_adv_paid BIGINT;
BEGIN
  SELECT * INTO v FROM fin_payouts WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'payout not found'; END IF;
  PERFORM 1 FROM fin_people WHERE id = v.person_id FOR UPDATE;
  IF v.status IN ('planned', 'approved') THEN
    UPDATE fin_payouts SET status = 'cancelled', cancel_reason = v_reason, updated_at = now() WHERE id = v.id;
    PERFORM fin_audit(p_actor, 'payout_cancel', 'payout', v.id::text, NULL, NULL, v_reason);
    RETURN jsonb_build_object('status', 'cancelled');
  ELSIF v.status <> 'paid' THEN
    RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'this payout is already cancelled or void';
  END IF;
  IF v.advance_amount > 0 THEN
    SELECT coalesce(sum(advance_amount), 0) INTO v_adv_paid FROM fin_payouts WHERE person_id = v.person_id AND currency = v.currency AND status = 'paid';
    SELECT coalesce(sum(amount), 0) INTO v_adv_used FROM fin_advance_applications WHERE person_id = v.person_id AND currency = v.currency AND reversed_at IS NULL;
    IF v_adv_paid - v.advance_amount < v_adv_used THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'part of this advance has been set against work; undo that first';
    END IF;
  END IF;
  PERFORM fin_reverse(jsonb_build_object('entryId', v.journal_id, 'reason', v_reason), p_actor);
  UPDATE fin_payouts SET status = 'void', void_reason = v_reason, voided_at = now(), updated_at = now() WHERE id = v.id;
  PERFORM fin_claim_sync(target_id) FROM fin_payout_items WHERE payout_id = v.id AND target_type = 'expense';
  PERFORM fin_audit(p_actor, 'payout_void', 'payout', v.id::text, NULL, NULL, v_reason);
  RETURN jsonb_build_object('status', 'void');
END $$;

CREATE OR REPLACE FUNCTION public.fin_advance_balance(p_person UUID, p_currency TEXT) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT (SELECT coalesce(sum(advance_amount), 0) FROM fin_payouts WHERE person_id = p_person AND currency = p_currency AND status = 'paid')
       - (SELECT coalesce(sum(amount), 0) FROM fin_advance_applications WHERE person_id = p_person AND currency = p_currency AND reversed_at IS NULL)
$$;

-- p: { personId, items: [{ type, id, amount }], date? }. Sets part of an advance against approved items.
CREATE OR REPLACE FUNCTION public.fin_advance_apply(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_pp fin_people; v_it JSONB; v_item RECORD; v_cleared RECORD; v_amt BIGINT; v_share BIGINT; v_date DATE := fin_open_date(coalesce(nullif(p ->> 'date', '')::date, fin_today()));
  v_res JSONB; v_count INTEGER := 0;
BEGIN
  SELECT * INTO v_pp FROM fin_people WHERE id = (p ->> 'personId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'person not found'; END IF;
  IF v_pp.user_id = p_actor THEN RAISE EXCEPTION 'fin:self_approval' USING DETAIL = 'someone else must set an advance to you against your work'; END IF;
  FOR v_it IN SELECT * FROM jsonb_array_elements(coalesce(p -> 'items', '[]')) LOOP
    SELECT * INTO v_item FROM fin_payable(v_it ->> 'type', (v_it ->> 'id')::uuid);
    IF v_item.person_id IS DISTINCT FROM v_pp.id OR v_item.settled_elsewhere THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'every item must be approved, unpaid and belong to ' || v_pp.name;
    END IF;
    v_amt := fin_money(v_it, 'amount');
    SELECT * INTO v_cleared FROM fin_item_cleared(v_it ->> 'type', (v_it ->> 'id')::uuid);
    IF v_cleared.amount + fin_item_reserved(v_it ->> 'type', (v_it ->> 'id')::uuid) + v_amt > v_item.total THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = v_item.label || ' does not have that much left to pay';
    END IF;
    IF fin_advance_balance(v_pp.id, v_item.currency) < v_amt THEN
      RAISE EXCEPTION 'fin:invalid' USING DETAIL = format('%s has only %s of advance left in %s', v_pp.name, fin_advance_balance(v_pp.id, v_item.currency), v_item.currency);
    END IF;
    v_share := fin_share(v_item.total_rep, v_item.total, v_cleared.amount, v_amt);
    v_res := fin_post(jsonb_build_object('date', v_date, 'kind', 'advance_applied',
      'memo', left('Advance set against ' || v_item.label, 300), 'sourceType', 'fin_advance', 'sourceId', v_pp.id,
      'lines', jsonb_build_array(
        jsonb_build_object('accountId', v_item.liability, 'side', 'debit', 'amount', v_amt, 'currency', v_item.currency,
          'rate', fin_implied_rate(v_share, v_amt, v_item.currency), 'reporting', v_share, 'projectId', v_item.project_id,
          'counterpartyType', 'person', 'counterpartyId', fin_person_cp(v_pp), 'counterpartyName', v_pp.name),
        jsonb_build_object('accountId', fin_account_id('advances'), 'side', 'credit', 'amount', v_amt, 'currency', v_item.currency,
          'rate', fin_implied_rate(v_share, v_amt, v_item.currency), 'reporting', v_share,
          'counterpartyType', 'person', 'counterpartyId', fin_person_cp(v_pp), 'counterpartyName', v_pp.name))), p_actor);
    INSERT INTO fin_advance_applications (person_id, target_type, target_id, amount, currency, reporting, applied_on, journal_id, created_by)
    VALUES (v_pp.id, v_it ->> 'type', (v_it ->> 'id')::uuid, v_amt, v_item.currency, v_share, v_date, (v_res ->> 'id')::uuid, p_actor);
    IF v_it ->> 'type' = 'expense' THEN PERFORM fin_claim_sync((v_it ->> 'id')::uuid); END IF;
    v_count := v_count + 1;
  END LOOP;
  IF v_count = 0 THEN RAISE EXCEPTION 'fin:invalid' USING DETAIL = 'pick what to set the advance against'; END IF;
  PERFORM fin_audit(p_actor, 'advance_apply', 'person', v_pp.id::text, NULL, jsonb_build_object('items', v_count), NULL);
  RETURN jsonb_build_object('applied', v_count);
END $$;

-- p: { id, reason }
CREATE OR REPLACE FUNCTION public.fin_advance_unapply(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE v fin_advance_applications; v_reason TEXT := fin_req_text(p, 'reason', 3); v_res JSONB;
BEGIN
  SELECT * INTO v FROM fin_advance_applications WHERE id = (p ->> 'id')::uuid FOR UPDATE;
  IF NOT FOUND OR v.reversed_at IS NOT NULL THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'not found'; END IF;
  v_res := fin_reverse(jsonb_build_object('entryId', v.journal_id, 'reason', v_reason), p_actor);
  UPDATE fin_advance_applications SET reversed_at = now(), reversed_by = p_actor, reverse_journal_id = (v_res ->> 'id')::uuid WHERE id = v.id;
  IF v.target_type = 'expense' THEN PERFORM fin_claim_sync(v.target_id); END IF;
  PERFORM fin_audit(p_actor, 'advance_unapply', 'person', v.person_id::text, NULL, NULL, v_reason);
  RETURN jsonb_build_object('status', 'reversed');
END $$;

-- ── Reads ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fin_contribution_json(c fin_contributions) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id', c.id, 'number', c.number, 'personId', c.person_id, 'personName', pp.name, 'personUserId', pp.user_id,
    'projectId', c.project_id, 'projectNumber', pr.number, 'projectName', pr.name,
    'workTypeId', c.work_type_id, 'workType', wt.name, 'description', c.description, 'method', c.method, 'unit', c.unit,
    'quantity', c.quantity, 'rate', c.rate, 'baseAmount', c.base_amount, 'rateOverridden', c.rate_overridden, 'currency', c.currency,
    'estimatedAmount', c.estimated_amount, 'approvedAmount', c.approved_amount, 'reportingAmount', c.reporting_amount,
    'status', c.status, 'round', c.round, 'assignedOn', c.assigned_on, 'workFrom', c.work_from, 'workTo', c.work_to, 'dueOn', c.due_on,
    'approvedOn', c.approved_on, 'rejectedReason', c.rejected_reason, 'cancelReason', c.cancel_reason, 'notes', c.notes,
    'createdBy', c.created_by, 'createdAt', c.created_at,
    'paid', cl.amount, 'outstanding', CASE WHEN c.status = 'approved' THEN c.approved_amount - cl.amount ELSE 0 END,
    'payStatus', CASE WHEN c.status <> 'approved' THEN NULL WHEN cl.amount = 0 THEN 'unpaid' WHEN cl.amount < c.approved_amount THEN 'part_paid' ELSE 'paid' END,
    'files', (SELECT count(*) FROM fin_files f WHERE f.entity_type = 'contribution' AND f.entity_id = c.id AND f.removed_at IS NULL))
  FROM fin_people pp, fin_work_types wt, LATERAL fin_item_cleared('contribution', c.id) cl
  LEFT JOIN fin_projects pr ON pr.id = c.project_id
  WHERE pp.id = c.person_id AND wt.id = c.work_type_id
$$;

-- p: { personId?, projectId?, status?, workTypeId?, from?, to?, q?, limit?, offset? }
-- status: assigned|agreed|submitted|approved|rejected|cancelled|unpaid|open|all
CREATE OR REPLACE FUNCTION public.fin_contributions_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  WITH f AS (
    SELECT c.* FROM fin_contributions c JOIN fin_people pp ON pp.id = c.person_id
    WHERE (nullif(p ->> 'personId', '') IS NULL OR c.person_id = (p ->> 'personId')::uuid)
      AND (nullif(p ->> 'projectId', '') IS NULL OR c.project_id = (p ->> 'projectId')::uuid)
      AND (nullif(p ->> 'workTypeId', '') IS NULL OR c.work_type_id = (p ->> 'workTypeId')::uuid)
      AND (nullif(p ->> 'from', '') IS NULL OR coalesce(c.work_to, c.assigned_on) >= (p ->> 'from')::date)
      AND (nullif(p ->> 'to', '') IS NULL OR coalesce(c.work_to, c.assigned_on) <= (p ->> 'to')::date)
      AND CASE coalesce(nullif(p ->> 'status', ''), 'all')
            WHEN 'all' THEN true
            WHEN 'open' THEN c.status IN ('assigned', 'agreed', 'submitted', 'rejected')
            WHEN 'unpaid' THEN c.status = 'approved' AND c.approved_amount > (SELECT amount FROM fin_item_cleared('contribution', c.id))
            ELSE c.status = p ->> 'status' END
      AND (nullif(p ->> 'q', '') IS NULL OR c.description ILIKE '%' || (p ->> 'q') || '%' OR c.number ILIKE '%' || (p ->> 'q') || '%'
           OR pp.name ILIKE '%' || (p ->> 'q') || '%')
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM f),
    'rows', coalesce((SELECT jsonb_agg(fin_contribution_json(x) ORDER BY x.created_at DESC) FROM (
      SELECT * FROM f ORDER BY created_at DESC LIMIT least(coalesce((p ->> 'limit')::int, 50), 200) OFFSET coalesce((p ->> 'offset')::int, 0)) x), '[]'))
$$;

CREATE OR REPLACE FUNCTION public.fin_contribution_get(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT fin_contribution_json(c) || jsonb_build_object(
    'approvalsList', (SELECT coalesce(jsonb_agg(jsonb_build_object('round', ap.round, 'decision', ap.decision, 'actor', ap.actor,
        'actorName', coalesce(ap.actor_name, (SELECT display_name FROM qe_staff WHERE user_id = ap.actor)), 'reason', ap.reason, 'at', ap.at) ORDER BY ap.at), '[]')
      FROM fin_approvals ap WHERE ap.entity_type = 'contribution' AND ap.entity_id = c.id),
    'approvalsNeeded', CASE WHEN (SELECT second_approval_over FROM fin_settings WHERE id) IS NOT NULL
        AND coalesce(c.reporting_amount, c.estimated_amount) > (SELECT second_approval_over FROM fin_settings WHERE id) THEN 2 ELSE 1 END,
    'rateCard', (SELECT to_jsonb(rc) FROM fin_rate_cards rc WHERE rc.id = c.rate_card_id),
    'payments', (SELECT coalesce(jsonb_agg(jsonb_build_object('payoutId', po.id, 'number', po.number, 'status', po.status, 'amount', i.amount,
        'paidOn', po.paid_on, 'plannedOn', po.planned_on) ORDER BY po.created_at), '[]')
      FROM fin_payout_items i JOIN fin_payouts po ON po.id = i.payout_id WHERE i.target_type = 'contribution' AND i.target_id = c.id),
    'advances', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'amount', a.amount, 'appliedOn', a.applied_on, 'reversed', a.reversed_at IS NOT NULL)), '[]')
      FROM fin_advance_applications a WHERE a.target_type = 'contribution' AND a.target_id = c.id),
    'files', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'fileName', f.file_name, 'mime', f.mime, 'size', f.size_bytes,
        'uploadedAt', f.uploaded_at) ORDER BY f.uploaded_at), '[]') FROM fin_files f WHERE f.entity_type = 'contribution' AND f.entity_id = c.id AND f.removed_at IS NULL),
    'history', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action, 'actor', l.actor,
        'actorName', (SELECT display_name FROM qe_staff WHERE user_id = l.actor), 'reason', l.reason, 'before', l.before, 'after', l.after) ORDER BY l.id), '[]')
      FROM fin_audit_log l WHERE l.entity_type = 'contribution' AND l.entity_id = c.id::text),
    'entries', (SELECT coalesce(jsonb_agg(fin_entry_json(j) ORDER BY j.seq), '[]') FROM fin_journal j
      WHERE (j.source_type = 'fin_contribution' AND j.source_id = c.id::text) OR j.reverses_id IN (SELECT id FROM fin_journal WHERE source_type = 'fin_contribution' AND source_id = c.id::text)))
  FROM fin_contributions c WHERE c.id = (p ->> 'id')::uuid
$$;

CREATE OR REPLACE FUNCTION public.fin_payout_json(po fin_payouts) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id', po.id, 'number', po.number, 'personId', po.person_id, 'personName', pp.name, 'personUserId', pp.user_id,
    'status', po.status, 'amount', po.amount, 'advanceAmount', po.advance_amount, 'currency', po.currency,
    'accountId', po.account_id, 'accountName', a.name, 'method', po.method, 'plannedOn', po.planned_on, 'paidOn', po.paid_on,
    'needsApproval', po.needs_approval, 'reference', po.reference, 'note', po.note, 'journalId', po.journal_id,
    'createdBy', po.created_by, 'createdByName', (SELECT display_name FROM qe_staff WHERE user_id = po.created_by), 'createdAt', po.created_at,
    'confirmedByName', (SELECT display_name FROM qe_staff WHERE user_id = po.confirmed_by), 'confirmedAt', po.confirmed_at,
    'cancelReason', po.cancel_reason, 'voidReason', po.void_reason,
    'approvals', (SELECT count(*) FROM fin_approvals ap WHERE ap.entity_type = 'payout' AND ap.entity_id = po.id AND ap.decision = 'approve'),
    'itemCount', (SELECT count(*) FROM fin_payout_items i WHERE i.payout_id = po.id))
  FROM fin_people pp, fin_accounts a WHERE pp.id = po.person_id AND a.id = po.account_id
$$;

-- p: { personId?, status?, limit?, offset? }; status 'open' = planned or approved
CREATE OR REPLACE FUNCTION public.fin_payouts_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  WITH f AS (
    SELECT * FROM fin_payouts po
    WHERE (nullif(p ->> 'personId', '') IS NULL OR po.person_id = (p ->> 'personId')::uuid)
      AND CASE coalesce(nullif(p ->> 'status', ''), 'all') WHEN 'all' THEN true WHEN 'open' THEN po.status IN ('planned', 'approved')
          ELSE po.status = p ->> 'status' END)
  SELECT jsonb_build_object('total', (SELECT count(*) FROM f),
    'rows', coalesce((SELECT jsonb_agg(fin_payout_json(x) ORDER BY x.created_at DESC) FROM (
      SELECT * FROM f ORDER BY created_at DESC LIMIT least(coalesce((p ->> 'limit')::int, 50), 200) OFFSET coalesce((p ->> 'offset')::int, 0)) x), '[]'))
$$;

CREATE OR REPLACE FUNCTION public.fin_payout_get(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT fin_payout_json(po) || jsonb_build_object(
    'items', (SELECT coalesce(jsonb_agg(jsonb_build_object('type', i.target_type, 'id', i.target_id, 'amount', i.amount, 'reporting', i.reporting,
        'number', coalesce(c.number, e.number), 'label', coalesce(c.description, e.title),
        'projectNumber', pr.number, 'total', coalesce(c.approved_amount, e.amount)) ORDER BY i.line_no), '[]')
      FROM fin_payout_items i LEFT JOIN fin_contributions c ON i.target_type = 'contribution' AND c.id = i.target_id
      LEFT JOIN fin_expenses e ON i.target_type = 'expense' AND e.id = i.target_id LEFT JOIN fin_projects pr ON pr.id = c.project_id
      WHERE i.payout_id = po.id),
    'approvalsList', (SELECT coalesce(jsonb_agg(jsonb_build_object('decision', ap.decision, 'actor', ap.actor,
        'actorName', coalesce(ap.actor_name, (SELECT display_name FROM qe_staff WHERE user_id = ap.actor)), 'reason', ap.reason, 'at', ap.at) ORDER BY ap.at), '[]')
      FROM fin_approvals ap WHERE ap.entity_type = 'payout' AND ap.entity_id = po.id),
    'approvalsNeeded', CASE WHEN NOT po.needs_approval THEN 0 WHEN (SELECT second_approval_over FROM fin_settings WHERE id) IS NOT NULL
        AND po.amount > (SELECT second_approval_over FROM fin_settings WHERE id) THEN 2 ELSE 1 END,
    'files', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'fileName', f.file_name, 'mime', f.mime, 'size', f.size_bytes,
        'uploadedAt', f.uploaded_at) ORDER BY f.uploaded_at), '[]') FROM fin_files f WHERE f.entity_type = 'payout' AND f.entity_id = po.id AND f.removed_at IS NULL),
    'history', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action, 'actorName', (SELECT display_name FROM qe_staff WHERE user_id = l.actor),
        'reason', l.reason) ORDER BY l.id), '[]') FROM fin_audit_log l WHERE l.entity_type = 'payout' AND l.entity_id = po.id::text))
  FROM fin_payouts po WHERE po.id = (p ->> 'id')::uuid
$$;

-- Owed to a person, per currency: approved work and claims not yet settled
CREATE OR REPLACE FUNCTION public.fin_person_owed(p_person UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_object_agg(cur, amt), '{}') FROM (
    SELECT cur, sum(amt)::bigint AS amt FROM (
      SELECT c.currency AS cur, c.approved_amount - (SELECT amount FROM fin_item_cleared('contribution', c.id)) AS amt
      FROM fin_contributions c WHERE c.person_id = p_person AND c.status = 'approved'
      UNION ALL
      SELECT e.currency, e.amount - (SELECT amount FROM fin_item_cleared('expense', e.id))
      FROM fin_expenses e, fin_people pp WHERE pp.id = p_person AND fin_claim_is_for(e, pp) AND e.status = 'approved' AND NOT e.settled
        AND e.settle_journal_id IS NULL) x
    GROUP BY cur HAVING sum(amt) <> 0) y
$$;

CREATE OR REPLACE FUNCTION public.fin_person_json(pp fin_people) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id', pp.id, 'userId', pp.user_id, 'name', pp.name, 'kind', pp.kind, 'payMethod', pp.pay_method,
    'payNote', pp.pay_note, 'status', pp.status, 'notes', pp.notes, 'createdAt', pp.created_at,
    'staffRole', (SELECT role FROM qe_staff WHERE user_id = pp.user_id),
    'owed', fin_person_owed(pp.id),
    'earnedThisMonth', (SELECT coalesce(sum(reporting_amount), 0) FROM fin_contributions
      WHERE person_id = pp.id AND status = 'approved' AND approved_on >= date_trunc('month', fin_today())::date),
    'pendingApproval', (SELECT count(*) FROM fin_contributions WHERE person_id = pp.id AND status = 'submitted'),
    'openWork', (SELECT count(*) FROM fin_contributions WHERE person_id = pp.id AND status IN ('assigned', 'agreed')),
    'advances', (SELECT coalesce(jsonb_object_agg(currency, bal), '{}') FROM (
      SELECT currency, fin_advance_balance(pp.id, currency) AS bal FROM fin_payouts
      WHERE person_id = pp.id AND advance_amount > 0 AND status = 'paid' GROUP BY currency) a WHERE bal <> 0))
$$;

-- p: { status?: active|archived|all, q? }
CREATE OR REPLACE FUNCTION public.fin_people_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(fin_person_json(pp) ORDER BY pp.status, lower(pp.name)), '[]') FROM fin_people pp
  WHERE CASE coalesce(nullif(p ->> 'status', ''), 'active') WHEN 'all' THEN true ELSE pp.status = coalesce(nullif(p ->> 'status', ''), 'active') END
    AND (nullif(p ->> 'q', '') IS NULL OR pp.name ILIKE '%' || (p ->> 'q') || '%')
$$;

-- An individual statement. p: { id, from?, to? }. Amounts in each item's own currency;
-- the totals in the reporting currency.
CREATE OR REPLACE FUNCTION public.fin_person_statement(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE AS $$
DECLARE v_pp fin_people; v_from DATE; v_to DATE;
BEGIN
  SELECT * INTO v_pp FROM fin_people WHERE id = (p ->> 'id')::uuid;
  IF NOT FOUND THEN RAISE EXCEPTION 'fin:not_found' USING DETAIL = 'person not found'; END IF;
  v_from := coalesce(nullif(p ->> 'from', '')::date, '2000-01-01'::date);
  v_to := coalesce(nullif(p ->> 'to', '')::date, fin_today());
  RETURN fin_person_json(v_pp) || jsonb_build_object('from', nullif(p ->> 'from', ''), 'to', v_to,
    'summary', jsonb_build_object(
      'lifetimeEarned', (SELECT coalesce(sum(reporting_amount), 0) FROM fin_contributions WHERE person_id = v_pp.id AND status = 'approved'),
      'earnedInRange', (SELECT coalesce(sum(reporting_amount), 0) FROM fin_contributions WHERE person_id = v_pp.id AND status = 'approved'
        AND approved_on BETWEEN v_from AND v_to),
      'pendingApproval', (SELECT coalesce(jsonb_object_agg(currency, amt), '{}') FROM (SELECT currency, sum(estimated_amount) AS amt
        FROM fin_contributions WHERE person_id = v_pp.id AND status = 'submitted' GROUP BY currency) x),
      'agreedNotDone', (SELECT coalesce(jsonb_object_agg(currency, amt), '{}') FROM (SELECT currency, sum(estimated_amount) AS amt
        FROM fin_contributions WHERE person_id = v_pp.id AND status IN ('assigned', 'agreed') GROUP BY currency) x),
      'paidInRange', (SELECT coalesce(sum(j.total), 0) FROM fin_payouts po
        JOIN LATERAL (SELECT sum(credit) AS total FROM fin_journal_lines l WHERE l.journal_id = po.journal_id AND l.side = 'C'
          AND l.account_id = po.account_id) j ON true
        WHERE po.person_id = v_pp.id AND po.status = 'paid' AND po.paid_on BETWEEN v_from AND v_to),
      'paidLifetime', (SELECT coalesce(jsonb_object_agg(currency, amt), '{}') FROM (SELECT currency, sum(amount) AS amt
        FROM fin_payouts WHERE person_id = v_pp.id AND status = 'paid' GROUP BY currency) x),
      'reimbursedLifetime', (SELECT coalesce(sum(e.reporting_amount), 0) FROM fin_expenses e
        WHERE fin_claim_is_for(e, v_pp) AND e.status = 'approved' AND e.settled)),
    'contributions', (SELECT coalesce(jsonb_agg(fin_contribution_json(c) ORDER BY coalesce(c.work_to, c.assigned_on) DESC, c.number DESC), '[]')
      FROM fin_contributions c WHERE c.person_id = v_pp.id AND coalesce(c.work_to, c.assigned_on) BETWEEN v_from AND v_to),
    'claims', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'number', e.number, 'title', e.title, 'amount', e.amount, 'currency', e.currency,
        'status', e.status, 'incurredOn', e.incurred_on, 'settled', e.settled, 'settledOn', e.settled_on,
        'outstanding', CASE WHEN e.status = 'approved' AND NOT e.settled AND e.settle_journal_id IS NULL
          THEN e.amount - (SELECT amount FROM fin_item_cleared('expense', e.id)) ELSE 0 END) ORDER BY e.incurred_on DESC), '[]')
      FROM fin_expenses e WHERE fin_claim_is_for(e, v_pp) AND e.status <> 'void' AND e.incurred_on BETWEEN v_from AND v_to),
    'payouts', (SELECT coalesce(jsonb_agg(fin_payout_json(po) ORDER BY coalesce(po.paid_on, po.planned_on) DESC), '[]')
      FROM fin_payouts po WHERE po.person_id = v_pp.id AND coalesce(po.paid_on, po.planned_on) BETWEEN v_from AND v_to),
    'advanceUses', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'type', a.target_type, 'targetId', a.target_id, 'amount', a.amount,
        'currency', a.currency, 'appliedOn', a.applied_on, 'reversed', a.reversed_at IS NOT NULL,
        'label', coalesce((SELECT number FROM fin_contributions WHERE id = a.target_id), (SELECT number FROM fin_expenses WHERE id = a.target_id)))
        ORDER BY a.applied_on DESC), '[]')
      FROM fin_advance_applications a WHERE a.person_id = v_pp.id));
END $$;

-- Work types with their current and past default rates
CREATE OR REPLACE FUNCTION public.fin_work_types_list(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', wt.id, 'code', wt.code, 'name', wt.name, 'accountId', wt.account_id, 'accountName', a.name,
      'defaultMethod', wt.default_method, 'defaultUnit', wt.default_unit, 'active', wt.active,
      'rates', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', rc.id, 'personId', rc.person_id, 'personName', pp.name, 'method', rc.method,
          'unit', rc.unit, 'rate', rc.rate, 'currency', rc.currency, 'from', rc.effective_from, 'to', rc.effective_to, 'note', rc.note,
          'current', rc.effective_from <= fin_today() AND (rc.effective_to IS NULL OR rc.effective_to >= fin_today()))
          ORDER BY pp.name NULLS FIRST, rc.effective_from DESC), '[]')
        FROM fin_rate_cards rc LEFT JOIN fin_people pp ON pp.id = rc.person_id WHERE rc.work_type_id = wt.id))
    ORDER BY wt.active DESC, wt.sort, wt.name), '[]')
  FROM fin_work_types wt JOIN fin_accounts a ON a.id = wt.account_id
  WHERE coalesce((p ->> 'activeOnly')::boolean, false) = false OR wt.active
$$;

-- The default a new piece of work would get. p: { workTypeId, personId, date? }
CREATE OR REPLACE FUNCTION public.fin_rate_suggest(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT to_jsonb(rc) FROM fin_rate_card_for((p ->> 'workTypeId')::uuid, nullif(p ->> 'personId', '')::uuid,
    coalesce(nullif(p ->> 'date', '')::date, fin_today())) rc WHERE rc.id IS NOT NULL
$$;

-- Team figures for the Finance overview
CREATE OR REPLACE FUNCTION public.fin_team_summary(p JSONB, p_actor UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'payOwed', fin_balance(fin_account_id('pay_owed')),
    'advances', fin_balance(fin_account_id('advances')),
    'workToApprove', (SELECT count(*) FROM fin_contributions WHERE status = 'submitted'),
    'payoutsToApprove', (SELECT count(*) FROM fin_payouts WHERE status = 'planned' AND needs_approval),
    'payoutsToPay', (SELECT count(*) FROM fin_payouts WHERE status = 'approved' OR (status = 'planned' AND NOT needs_approval)),
    'teamPayThisMonth', (SELECT coalesce(sum(reporting_amount), 0) FROM fin_contributions
      WHERE status = 'approved' AND approved_on >= date_trunc('month', fin_today())::date))
$$;

-- The overview, as in migration 002, plus team pay owed (taken off "free to spend") and advances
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
  v_out := v_out || jsonb_build_object('payOwed', fin_balance(fin_account_id('pay_owed'), v_to),
    'advances', fin_balance(fin_account_id('advances'), v_to));
  v_out := v_out || jsonb_build_object('available',
    v_cash - (v_out ->> 'payables')::bigint - (v_out ->> 'owedToPeople')::bigint - (v_out ->> 'vatPayable')::bigint
    - (v_out ->> 'payOwed')::bigint);
  RETURN v_out;
END $$;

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
