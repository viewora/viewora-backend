-- Rollback of quote engine 014. Details already blanked stay blanked: the
-- point of deleting them is that they cannot come back.
DROP FUNCTION IF EXISTS public.qe_retention_candidates(INTEGER, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS public.qe_delete_lead(UUID, UUID, TEXT, TEXT, JSONB);
DELETE FROM public.qe_settings WHERE key = 'retention';
