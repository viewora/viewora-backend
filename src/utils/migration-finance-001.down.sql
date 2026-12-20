-- Rollback of migration-finance-001.sql. Run migration-finance-002.down.sql first.
-- WARNING: this deletes the whole finance ledger. Export it first
-- (Finance > Settings > Export, or pg_dump of the fin_* tables).
BEGIN;
DROP FUNCTION IF EXISTS public.fin_period_set(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_reverse(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_post(JSONB, UUID);
DROP FUNCTION IF EXISTS public.fin_money(JSONB, TEXT, BOOLEAN);
DROP FUNCTION IF EXISTS public.fin_to_reporting(BIGINT, TEXT, NUMERIC);
DROP FUNCTION IF EXISTS public.fin_rate_on(TEXT, DATE);
DROP FUNCTION IF EXISTS public.fin_audit(UUID, TEXT, TEXT, TEXT, JSONB, JSONB, TEXT);
DROP FUNCTION IF EXISTS public.fin_account_id(TEXT);
DROP FUNCTION IF EXISTS public.fin_next_number(TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.fin_month_locked(DATE);
DROP FUNCTION IF EXISTS public.fin_reporting_currency();
DROP TABLE IF EXISTS public.fin_audit_log;
DROP TABLE IF EXISTS public.fin_files;
DROP TABLE IF EXISTS public.fin_approvals;
DROP TABLE IF EXISTS public.fin_journal_lines;
DROP TABLE IF EXISTS public.fin_journal;
DROP FUNCTION IF EXISTS public.fin_check_balanced();
DROP TABLE IF EXISTS public.fin_project_budget_lines;
DROP TABLE IF EXISTS public.fin_projects;
DROP TABLE IF EXISTS public.fin_counters;
DROP TABLE IF EXISTS public.fin_period_events;
DROP TABLE IF EXISTS public.fin_periods;
DROP TABLE IF EXISTS public.fin_account_access;
DROP TABLE IF EXISTS public.fin_accounts;
DROP TABLE IF EXISTS public.fin_settings_history;
DROP TABLE IF EXISTS public.fin_settings;
DROP TABLE IF EXISTS public.fin_fx_rates;
DROP TABLE IF EXISTS public.fin_currencies;
DROP FUNCTION IF EXISTS public.fin_refuse_change();
COMMIT;
