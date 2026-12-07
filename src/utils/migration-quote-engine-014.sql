-- Quote engine 014: deleting a person's details, and the retention clean-up
--
-- Kenya's Data Protection Act: a person can ask for their details to be
-- deleted, and leads who never booked are kept only for the confirmed period
-- (owner's decision, 2026-12-07): 90 days after the last activity for a form
-- that was never finished, 12 months for a finished form or a quote that was
-- never booked. Booked and paid leads are never cleaned up automatically.
--
-- Deletion blanks personal details; no row is removed, so amounts, dates,
-- industry and source still count in reports and the books, and paid
-- invoices stay for tax. See src/quote/privacy.ts for the full list.
--
--   qe_settings('retention')     the periods; staff can change them without a deploy
--   qe_delete_lead(...)          blanks one lead in one transaction; returns false if already deleted
--   qe_retention_candidates(...) the leads the next clean-up would delete (also used for the dry-run count)
--
-- Changes existing rows only when a lead is deleted. Both functions are
-- service-role only, like the other qe_ functions.
-- Rollback: migration-quote-engine-014.down.sql (drops the functions and the
-- setting; details already blanked stay blanked).

INSERT INTO public.qe_settings (key, value) VALUES
  ('retention', '{"enabled": true, "unfinishedDays": 90, "quotedDays": 365}')
ON CONFLICT DO NOTHING;

-- p_requests: [{id, answers}] with the form answers already cleaned of free
-- text and locations (the question list lives in the app). A request of the
-- lead that is not listed keeps only its entry (source) and no answers.
CREATE OR REPLACE FUNCTION public.qe_delete_lead(p_lead UUID, p_actor UUID, p_reason TEXT, p_via TEXT, p_requests JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_req    JSONB;
  v_ids    UUID[];
  v_quotes UUID[];
  v_jobs   UUID[];
BEGIN
  PERFORM 1 FROM qe_leads WHERE id = p_lead AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  SELECT COALESCE(array_agg(id), '{}') INTO v_ids FROM qe_quote_requests WHERE lead_id = p_lead;
  SELECT COALESCE(array_agg(q.id), '{}') INTO v_quotes FROM qe_quotes q WHERE q.request_id = ANY(v_ids);
  SELECT COALESCE(array_agg(j.id), '{}') INTO v_jobs FROM qe_jobs j WHERE j.lead_id = p_lead;

  -- The person: no name, number or email; nothing more is ever sent
  UPDATE qe_leads SET
    first_name = NULL, whatsapp_e164 = NULL, email = NULL, user_id = NULL,
    consent_whatsapp = false, consent_email = false,
    opted_out_at = COALESCE(opted_out_at, now()), deleted_at = now()
  WHERE id = p_lead;

  -- Form answers: cleaned copies from the app, else answers dropped (entry kept)
  FOR v_req IN SELECT * FROM jsonb_array_elements(COALESCE(p_requests, '[]'::jsonb)) LOOP
    UPDATE qe_quote_requests
    SET answers = jsonb_build_object('answers', v_req -> 'answers', 'entry', COALESCE(answers -> 'entry', '{}'::jsonb))
    WHERE id = (v_req ->> 'id')::uuid AND lead_id = p_lead;
  END LOOP;
  UPDATE qe_quote_requests
  SET answers = jsonb_build_object('answers', jsonb_build_object('details', '{}'::jsonb, 'addons', '{}'::jsonb), 'entry', COALESCE(answers -> 'entry', '{}'::jsonb))
  WHERE lead_id = p_lead
    AND id::text NOT IN (SELECT e ->> 'id' FROM jsonb_array_elements(COALESCE(p_requests, '[]'::jsonb)) e WHERE e ->> 'id' IS NOT NULL);
  -- Organisation, job title, browser, account; the old resume link stops working
  UPDATE qe_quote_requests SET
    organisation = NULL, contact_title = NULL, device = '{}'::jsonb, user_id = NULL,
    resume_token_hash = 'deleted:' || id::text
  WHERE lead_id = p_lead;
  DELETE FROM qe_resume_tokens WHERE request_id = ANY(v_ids);

  -- Quotes: the note to the client and the engine's copy of the answers; links stop working
  UPDATE qe_quotes SET
    client_note = NULL,
    engine_trace = jsonb_build_object('baseline', COALESCE(engine_trace -> 'baseline', '{}'::jsonb), 'warnings', COALESCE(engine_trace -> 'warnings', '[]'::jsonb))
  WHERE id = ANY(v_quotes);
  UPDATE qe_quote_links SET revoked_at = COALESCE(revoked_at, now()) WHERE quote_id = ANY(v_quotes);

  -- Jobs and payments: the address and the payer's details; amounts stay
  UPDATE qe_jobs SET location_text = NULL, location_lat = NULL, location_lng = NULL, notes = NULL WHERE id = ANY(v_jobs);
  UPDATE qe_payments SET raw_event = raw_event #- '{data,customer}' #- '{data,authorization}' #- '{data,metadata}'
  WHERE raw_event IS NOT NULL AND (quote_id = ANY(v_quotes) OR job_id = ANY(v_jobs));

  -- What was sent and said; follow-ups stop
  UPDATE qe_messages SET rendered_body = NULL, error = NULL WHERE lead_id = p_lead;
  UPDATE qe_notes SET body = '(deleted with this person''s details)' WHERE lead_id = p_lead;
  UPDATE qe_sequences SET status = 'stopped', stop_reason = 'deleted', stopped_at = now(), updated_at = now()
  WHERE lead_id = p_lead AND status = 'active';

  -- Earlier before/after copies held names and notes; the deletion itself is recorded without them
  UPDATE qe_audit_log SET before = NULL, after = NULL
  WHERE (entity_type = 'lead' AND entity_id = p_lead::text)
     OR (entity_type = 'quote' AND entity_id IN (SELECT unnest(v_quotes)::text))
     OR (entity_type = 'job' AND entity_id IN (SELECT unnest(v_jobs)::text));
  INSERT INTO qe_audit_log (actor_id, entity_type, entity_id, action, before, after, reason)
  VALUES (p_actor, 'lead', p_lead::text, 'details_deleted', NULL, jsonb_build_object('via', p_via), p_reason);
  RETURN true;
END $$;

-- Leads the clean-up would delete, oldest first. Booked leads (any job) never
-- appear. Last activity is the later of the lead's and its newest form save.
CREATE OR REPLACE FUNCTION public.qe_retention_candidates(p_unfinished_days INTEGER, p_quoted_days INTEGER, p_limit INTEGER)
RETURNS TABLE (lead_id UUID, kind TEXT, last_activity_at TIMESTAMPTZ)
LANGUAGE sql STABLE SET search_path = public AS $$
  WITH l AS (
    SELECT
      ld.id,
      GREATEST(ld.last_activity_at, COALESCE((SELECT max(r.last_saved_at) FROM qe_quote_requests r WHERE r.lead_id = ld.id), ld.last_activity_at)) AS active_at,
      EXISTS (SELECT 1 FROM qe_quote_requests r WHERE r.lead_id = ld.id AND r.completed_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM qe_quotes q JOIN qe_quote_requests r ON r.id = q.request_id WHERE r.lead_id = ld.id AND q.sent_at IS NOT NULL) AS finished
    FROM qe_leads ld
    WHERE ld.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM qe_jobs j WHERE j.lead_id = ld.id)
  )
  SELECT id, CASE WHEN finished THEN 'quoted' ELSE 'unfinished' END, active_at
  FROM l
  WHERE (NOT finished AND active_at < now() - make_interval(days => p_unfinished_days))
     OR (finished AND active_at < now() - make_interval(days => p_quoted_days))
  ORDER BY active_at
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 100000)
$$;

REVOKE ALL ON FUNCTION public.qe_delete_lead(UUID, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.qe_retention_candidates(INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.qe_delete_lead(UUID, UUID, TEXT, TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.qe_retention_candidates(INTEGER, INTEGER, INTEGER) TO service_role;
