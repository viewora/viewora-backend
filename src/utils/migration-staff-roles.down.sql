-- Undo migration-staff-roles.sql. Refuses while anyone has one of the new roles,
-- so no role is changed silently: give those people admin, sales or viewer first.

BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.qe_staff WHERE role NOT IN ('admin', 'sales', 'viewer')) THEN
    RAISE EXCEPTION 'Some staff have a new role (operations, finance, capture, editor or developer). Change them to admin, sales or viewer first.';
  END IF;
END $$;
ALTER TABLE public.qe_staff DROP CONSTRAINT IF EXISTS qe_staff_role_check;
ALTER TABLE public.qe_staff ADD CONSTRAINT qe_staff_role_check CHECK (role IN ('admin', 'sales', 'viewer'));
COMMIT;
