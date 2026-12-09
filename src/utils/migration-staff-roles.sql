-- Staff roles for the whole admin (run after migration-quote-engine-001.sql).
-- Widens the roles allowed in qe_staff. Changes no rows: everyone keeps their role,
-- and admins with no qe_staff row keep full access until given a role.
-- Rollback: migration-staff-roles.down.sql

BEGIN;
ALTER TABLE public.qe_staff DROP CONSTRAINT IF EXISTS qe_staff_role_check;
ALTER TABLE public.qe_staff ADD CONSTRAINT qe_staff_role_check
  CHECK (role IN ('admin', 'operations', 'sales', 'finance', 'capture', 'editor', 'developer', 'viewer'));
COMMIT;
