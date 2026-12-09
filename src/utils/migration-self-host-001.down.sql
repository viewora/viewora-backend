-- Rollback for migration-self-host-001.sql. Drops the self-hosting tables, the license
-- number sequence and its function. Existing tables are not touched. Copies already
-- delivered to clients keep working: they need nothing from these tables.

BEGIN;

DROP FUNCTION IF EXISTS public.self_host_next_license_number();
DROP TABLE IF EXISTS
  public.self_host_exports,
  public.self_host_prices,
  public.self_host_licenses;
DROP SEQUENCE IF EXISTS public.self_host_license_number_seq;

COMMIT;
