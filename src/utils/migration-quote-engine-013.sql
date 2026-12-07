-- Quote engine 013: organisations (Phase C)
--
-- Hospitals, schools, offices, places of worship and other organisations
-- ask for quotes through someone with a job title. The request records the
-- organisation and who asked, so staff know who they are talking to and the
-- quote page and PDF can say "Prepared for <organisation>" and
-- "Attention: <name>, <role>". Nothing here changes a price.
--
--   qe_quote_requests.organisation   organisation name, as typed (or fixed by staff)
--   qe_quote_requests.contact_role   facilities | procurement | comms | leadership | other
--   qe_quote_requests.contact_title  their own title, only with role 'other'
--   qe_admin_leads_v2                returns organisation and contactRole; search matches organisation
--   qe_admin_lead_v2                 returns organisation, contactRole and contactTitle per request
--
-- "Pay on LPO / bank transfer" needs no column: it is the request flag 'pay:lpo'.
-- Additive only: existing rows keep NULLs. CREATE OR REPLACE keeps each
-- function's signature and grants (service role only).
-- Rollback: migration-quote-engine-013.down.sql

ALTER TABLE public.qe_quote_requests
  ADD COLUMN IF NOT EXISTS organisation  TEXT CHECK (char_length(organisation) <= 120),
  ADD COLUMN IF NOT EXISTS contact_role  TEXT CHECK (contact_role IN ('facilities', 'procurement', 'comms', 'leadership', 'other')),
  ADD COLUMN IF NOT EXISTS contact_title TEXT CHECK (char_length(contact_title) <= 60);

CREATE OR REPLACE FUNCTION public.qe_admin_leads_v2(
  p_stage    TEXT    DEFAULT NULL,
  p_industry TEXT    DEFAULT NULL,
  p_source   TEXT    DEFAULT NULL,
  p_status   TEXT    DEFAULT NULL,   -- 'completed' | 'abandoned'
  p_q        TEXT    DEFAULT NULL,
  p_limit    INTEGER DEFAULT 50,
  p_offset   INTEGER DEFAULT 0,
  p_owner    TEXT    DEFAULT NULL    -- staff uuid, or 'none' for unassigned
) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
DECLARE
  v_text   TEXT := NULLIF(btrim(p_q), '');
  v_like   TEXT;
  v_digits TEXT;
  v_result JSONB;
BEGIN
  IF v_text IS NOT NULL THEN
    v_like := '%' || replace(replace(replace(v_text, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    v_digits := NULLIF(regexp_replace(v_text, '\D', '', 'g'), '');
    IF v_digits LIKE '0%' THEN v_digits := '254' || substr(v_digits, 2); END IF;
  END IF;

  WITH base AS (
    SELECT
      l.id, l.first_name, l.whatsapp_e164, l.email, l.source, l.stage, l.created_at, l.last_activity_at,
      l.consent_whatsapp, l.opted_out_at, l.owner_staff_id, s.display_name AS owner_name,
      r.id AS request_id, r.module_key, r.client_type, r.step_reached, r.flags, r.completed_at,
      r.organisation, r.contact_role,
      GREATEST(l.last_activity_at, r.last_saved_at) AS activity_at,
      COALESCE(
        (SELECT substr(f, 10) FROM unnest(r.flags) AS f WHERE f LIKE 'industry:%' LIMIT 1),
        r.module_key
      ) AS industry
    FROM qe_leads l
    LEFT JOIN qe_staff s ON s.user_id = l.owner_staff_id
    LEFT JOIN LATERAL (
      SELECT * FROM qe_quote_requests x WHERE x.lead_id = l.id ORDER BY x.last_saved_at DESC LIMIT 1
    ) r ON true
    WHERE l.deleted_at IS NULL
  ),
  filtered AS (
    SELECT * FROM base b
    WHERE (p_stage IS NULL OR b.stage = p_stage)
      AND (p_source IS NULL OR b.source = p_source)
      AND (p_industry IS NULL OR b.industry = p_industry)
      AND (p_owner IS NULL
           OR (p_owner = 'none' AND b.owner_staff_id IS NULL)
           OR b.owner_staff_id::text = p_owner)
      AND (p_status IS NULL
           OR (p_status = 'completed' AND b.completed_at IS NOT NULL)
           OR (p_status = 'abandoned' AND b.completed_at IS NULL))
      AND (v_text IS NULL
           OR b.first_name ILIKE v_like
           OR b.email ILIKE v_like
           OR b.organisation ILIKE v_like
           OR (v_digits IS NOT NULL AND b.whatsapp_e164 LIKE '%' || v_digits || '%'))
  ),
  page AS (
    SELECT f.*, q.result_mode, q.status AS quote_status, q.total, q.total_high,
      EXISTS (SELECT 1 FROM qe_quotes w JOIN qe_quote_requests wr ON wr.id = w.request_id
              WHERE wr.lead_id = f.id AND w.status = 'needs_approval') AS needs_approval
    FROM filtered f
    LEFT JOIN LATERAL (
      SELECT qq.result_mode, qq.status, o.total, o.total_high
      FROM qe_quotes qq
      LEFT JOIN LATERAL (
        SELECT oo.total, oo.total_high FROM qe_quote_options oo
        WHERE oo.quote_id = qq.id
        ORDER BY oo.selected DESC, (oo.tier = 'standard') DESC, oo.total ASC
        LIMIT 1
      ) o ON true
      WHERE qq.request_id = f.request_id
      ORDER BY qq.version DESC
      LIMIT 1
    ) q ON true
    ORDER BY f.activity_at DESC, f.id
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
    OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'rows', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'leadId', p.id,
        'requestId', p.request_id,
        'firstName', p.first_name,
        'whatsapp', p.whatsapp_e164,
        'email', p.email,
        'source', p.source,
        'stage', p.stage,
        'industry', p.industry,
        'moduleKey', p.module_key,
        'clientType', p.client_type,
        'stepReached', COALESCE(p.step_reached, 0),
        'completed', p.completed_at IS NOT NULL,
        'flags', COALESCE(to_jsonb(p.flags), '[]'::jsonb),
        'optedOut', p.opted_out_at IS NOT NULL,
        'createdAt', p.created_at,
        'lastActivityAt', p.activity_at,
        'mode', p.result_mode,
        'quoteStatus', p.quote_status,
        'needsApproval', p.needs_approval,
        'ownerId', p.owner_staff_id,
        'ownerName', p.owner_name,
        'total', p.total,
        'totalHigh', p.total_high,
        'organisation', p.organisation,
        'contactRole', p.contact_role
      ) ORDER BY p.activity_at DESC, p.id)
      FROM page p
    ), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION public.qe_admin_lead_v2(p_id UUID) RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'lead', jsonb_build_object(
      'id', l.id, 'firstName', l.first_name, 'whatsapp', l.whatsapp_e164, 'email', l.email,
      'source', l.source, 'utm', l.utm, 'stage', l.stage,
      'ownerId', l.owner_staff_id, 'ownerName', os.display_name,
      'consentWhatsapp', l.consent_whatsapp, 'consentEmail', l.consent_email, 'consentAt', l.consent_at,
      'consentText', c.body, 'optedOutAt', l.opted_out_at,
      'createdAt', l.created_at, 'lastActivityAt', l.last_activity_at
    ),
    'requests', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', r.id, 'moduleKey', r.module_key, 'moduleVersion', r.module_version, 'clientType', r.client_type,
        'answers', COALESCE(r.answers -> 'answers', '{}'::jsonb), 'entry', COALESCE(r.answers -> 'entry', '{}'::jsonb),
        'stepReached', r.step_reached, 'flags', to_jsonb(r.flags), 'abVariant', r.ab_variant,
        'startedAt', r.started_at, 'lastSavedAt', r.last_saved_at, 'completedAt', r.completed_at,
        'organisation', r.organisation, 'contactRole', r.contact_role, 'contactTitle', r.contact_title,
        'quotes', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', q.id, 'version', q.version, 'supersedesId', q.supersedes_id,
            'mode', q.result_mode, 'status', q.status, 'currency', q.currency,
            'vatCharged', q.vat_charged, 'depositBp', q.deposit_bp, 'validUntil', to_char(q.valid_until, 'YYYY-MM-DD'),
            'discountReason', q.discount_reason, 'clientNote', q.client_note,
            'createdAt', q.created_at, 'sentAt', q.sent_at, 'viewedAt', q.viewed_at,
            'createdByName', cs.display_name,
            'links', (SELECT jsonb_build_object('count', count(*), 'views', COALESCE(sum(k.views), 0), 'lastViewedAt', max(k.last_viewed_at))
                      FROM qe_quote_links k WHERE k.quote_id = q.id),
            'warnings', COALESCE(q.engine_trace -> 'warnings', '[]'::jsonb),
            'options', COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'tier', o.tier, 'subtotal', o.subtotal, 'discount', o.discount, 'net', o.net, 'vat', o.vat,
                'total', o.total, 'totalHigh', o.total_high, 'deposit', o.deposit, 'selected', o.selected,
                'lines', COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                    'kind', li.kind, 'label', li.label, 'qty', li.quantity, 'unit', li.unit_price,
                    'amount', li.amount, 'tbc', li.tbc, 'note', li.note
                  ) ORDER BY li.position)
                  FROM qe_quote_lines li WHERE li.option_id = o.id
                ), '[]'::jsonb)
              ) ORDER BY array_position(ARRAY['essential', 'standard', 'premium', 'estimate', 'draft'], o.tier))
              FROM qe_quote_options o WHERE o.quote_id = q.id
            ), '[]'::jsonb)
          ) ORDER BY q.version DESC)
          FROM qe_quotes q LEFT JOIN qe_staff cs ON cs.user_id = q.created_by
          WHERE q.request_id = r.id
        ), '[]'::jsonb)
      ) ORDER BY r.last_saved_at DESC)
      FROM qe_quote_requests r WHERE r.lead_id = l.id
    ), '[]'::jsonb),
    'messages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', m.id, 'channel', m.channel, 'templateKey', m.template_key, 'status', m.status, 'quoteId', m.quote_id,
        'skipReason', m.skip_reason, 'error', m.error, 'sentAt', m.sent_at, 'createdAt', m.created_at
      ) ORDER BY m.created_at DESC)
      FROM qe_messages m WHERE m.lead_id = l.id
    ), '[]'::jsonb),
    'notes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', n.id, 'body', n.body, 'authorId', n.author_id, 'authorName', ns.display_name, 'createdAt', n.created_at)
        ORDER BY n.created_at DESC)
      FROM qe_notes n LEFT JOIN qe_staff ns ON ns.user_id = n.author_id WHERE n.lead_id = l.id
    ), '[]'::jsonb),
    -- Staff changes to this lead and its quotes, newest first
    'activity', COALESCE((
      SELECT jsonb_agg(x.item ORDER BY x.at DESC) FROM (
        SELECT a.created_at AS at, jsonb_build_object('id', a.id, 'entityType', a.entity_type, 'entityId', a.entity_id,
          'action', a.action, 'actorName', au.display_name, 'before', a.before, 'after', a.after,
          'reason', a.reason, 'createdAt', a.created_at) AS item
        FROM qe_audit_log a LEFT JOIN qe_staff au ON au.user_id = a.actor_id
        WHERE (a.entity_type = 'lead' AND a.entity_id = l.id::text)
           OR (a.entity_type = 'quote' AND a.entity_id IN (
                SELECT q.id::text FROM qe_quotes q JOIN qe_quote_requests r ON r.id = q.request_id WHERE r.lead_id = l.id))
        ORDER BY a.created_at DESC
        LIMIT 100
      ) x
    ), '[]'::jsonb)
  )
  FROM qe_leads l
  LEFT JOIN qe_consent_texts c ON c.id = l.consent_text_id
  LEFT JOIN qe_staff os ON os.user_id = l.owner_staff_id
  WHERE l.id = p_id AND l.deleted_at IS NULL
$$;
