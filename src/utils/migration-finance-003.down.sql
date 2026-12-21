-- Rollback of migration-finance-003.sql (team pay). Run before migration-finance-002.down.sql.
-- WARNING: deletes people, work types, rates, work records and payouts recorded in Finance.
-- Their journal entries stay (and so do the four team-pay accounts if any entry uses them)
-- until 001 is rolled back. Export first.
BEGIN;
DROP FUNCTION IF EXISTS public.fin_team_summary(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_rate_suggest(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_work_types_list(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_person_statement(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_people_list(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_person_json(fin_people);
DROP FUNCTION IF EXISTS public.fin_person_owed(UUID);
DROP FUNCTION IF EXISTS public.fin_payout_get(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_payouts_list(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_payout_json(fin_payouts);
DROP FUNCTION IF EXISTS public.fin_contribution_get(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_contributions_list(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_contribution_json(fin_contributions);
DROP FUNCTION IF EXISTS public.fin_advance_unapply(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_advance_apply(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_advance_balance(UUID, TEXT);
DROP FUNCTION IF EXISTS public.fin_payout_void(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_payout_pay(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_payout_decide(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_payout_create(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_payable_items(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_contribution_cancel(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_contribution_decide(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_contribution_post(UUID, UUID);
DROP FUNCTION IF EXISTS public.fin_contribution_step(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_contribution_save(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_rate_card_end(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_rate_card_add(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_rate_card_for(UUID, UUID, DATE);
DROP FUNCTION IF EXISTS public.fin_work_type_save(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_person_for_user(UUID, UUID);
DROP FUNCTION IF EXISTS public.fin_person_save(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_claim_touched(UUID);
DROP FUNCTION IF EXISTS public.fin_claim_sync(UUID);
DROP FUNCTION IF EXISTS public.fin_payable(TEXT, UUID);
DROP FUNCTION IF EXISTS public.fin_item_reserved(TEXT, UUID, UUID);
DROP FUNCTION IF EXISTS public.fin_item_cleared(TEXT, UUID);
DROP FUNCTION IF EXISTS public.fin_pay_amount(TEXT, NUMERIC, BIGINT, BIGINT);
DROP FUNCTION IF EXISTS public.fin_claim_is_for(fin_expenses, fin_people);
DROP FUNCTION IF EXISTS public.fin_person_cp(fin_people);
DROP FUNCTION IF EXISTS public.fin_person_of_user(UUID);
DROP FUNCTION IF EXISTS public.fin_pay_methods();

-- The expense functions as migration 002 defines them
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

DROP TABLE IF EXISTS public.fin_advance_applications;
DROP TABLE IF EXISTS public.fin_payout_items;
DROP TABLE IF EXISTS public.fin_payouts;
DROP TABLE IF EXISTS public.fin_contributions;
DROP TABLE IF EXISTS public.fin_rate_cards;
DROP TABLE IF EXISTS public.fin_work_types;
DROP TABLE IF EXISTS public.fin_people;
DELETE FROM public.fin_counters WHERE kind IN ('contribution', 'payout');
DELETE FROM public.fin_accounts a WHERE a.system_key IN ('advances', 'pay_owed', 'team_pay_direct', 'team_pay_overhead')
  AND NOT EXISTS (SELECT 1 FROM public.fin_journal_lines l WHERE l.account_id = a.id);
DELETE FROM public.fin_files WHERE entity_type IN ('contribution', 'payout');

ALTER TABLE public.fin_files DROP CONSTRAINT IF EXISTS fin_files_entity_type_check;
ALTER TABLE public.fin_files ADD CONSTRAINT fin_files_entity_type_check CHECK (entity_type IN ('expense', 'receipt', 'journal', 'project'));
-- Only possible when no team-pay entries exist; otherwise roll back 001 as well.
ALTER TABLE public.fin_journal DROP CONSTRAINT IF EXISTS fin_journal_kind_check;
ALTER TABLE public.fin_journal ADD CONSTRAINT fin_journal_kind_check CHECK (kind IN (
  'opening', 'receipt', 'allocation', 'invoice', 'credit_note', 'refund',
  'expense', 'bill_payment', 'reimbursement', 'transfer', 'money_in', 'money_out',
  'adjustment', 'reversal'));
COMMIT;
