-- Quote engine 012: several properties in one quote (Phase B)
--
-- A request can now hold up to 10 properties, each priced on its own and
-- added up into one quote. Each line records which property it belongs to,
-- and the quote keeps a short heading per property, so the quote page, PDF
-- and editor can group lines. Quotes for one property have no item numbers
-- and look exactly as before.
--
--   qe_quote_lines.item           1-based property number; NULL for one-property quotes
--   engine_trace.itemTitles       [{item, title}], read back as the quote's "items"
--   qe_desk_quote                 returns line.item and items
--   qe_desk_save_quote            stores them
--
-- Additive only: no existing row changes. CREATE OR REPLACE keeps each
-- function's existing grants (service role only).
-- Rollback: migration-quote-engine-012.down.sql

ALTER TABLE public.qe_quote_lines
  ADD COLUMN IF NOT EXISTS item SMALLINT CHECK (item BETWEEN 1 AND 10);

CREATE OR REPLACE FUNCTION public.qe_desk_quote(p_id UUID) RETURNS JSONB
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT jsonb_build_object(
    'id', q.id, 'requestId', q.request_id, 'leadId', r.lead_id, 'version', q.version,
    'supersedesId', q.supersedes_id, 'status', q.status, 'mode', q.result_mode, 'currency', q.currency,
    'vatCharged', q.vat_charged, 'vatRateBp', q.vat_rate_bp, 'depositBp', q.deposit_bp,
    'validUntil', to_char(q.valid_until, 'YYYY-MM-DD'),
    'discountReason', q.discount_reason, 'discountApprovedBy', q.discount_approved_by,
    'clientNote', q.client_note, 'rateTableId', q.rate_table_id, 'rateTableVersion', t.version,
    'createdBy', q.created_by, 'createdAt', q.created_at, 'sentAt', q.sent_at, 'viewedAt', q.viewed_at,
    'baseline', COALESCE(q.engine_trace -> 'baseline', '{}'::jsonb),
    'warnings', COALESCE(q.engine_trace -> 'warnings', '[]'::jsonb),
    'items', COALESCE(q.engine_trace -> 'itemTitles', '[]'::jsonb),
    -- The engine output, for quotes the form made (staff edits have none)
    'trace', CASE WHEN q.engine_trace ? 'options' THEN q.engine_trace END,
    'options', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'tier', o.tier, 'selected', o.selected,
        'subtotal', o.subtotal, 'discount', o.discount,
        'discountBp', CASE WHEN o.subtotal = 0 THEN 0 ELSE round(o.discount * 10000.0 / o.subtotal)::int END,
        'net', o.net, 'vat', o.vat, 'total', o.total, 'deposit', o.deposit,
        'lines', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'key', li.rate_item_key, 'kind', li.kind, 'label', li.label, 'qty', li.quantity,
            'unit', li.unit_price, 'amount', li.amount, 'tbc', li.tbc, 'note', li.note, 'item', li.item
          ) ORDER BY li.position)
          FROM qe_quote_lines li WHERE li.option_id = o.id
        ), '[]'::jsonb)
      ) ORDER BY array_position(ARRAY['essential', 'standard', 'premium', 'estimate', 'draft'], o.tier))
      FROM qe_quote_options o WHERE o.quote_id = q.id
    ), '[]'::jsonb)
  )
  FROM qe_quotes q
  JOIN qe_quote_requests r ON r.id = q.request_id
  JOIN qe_rate_tables t ON t.id = q.rate_table_id
  WHERE q.id = p_id
$$;

CREATE OR REPLACE FUNCTION public.qe_desk_save_quote(p_doc JSONB, p_trace JSONB, p_actor UUID, p_action TEXT, p_reason TEXT)
RETURNS UUID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_id      UUID := NULLIF(p_doc ->> 'id', '')::uuid;
  v_request UUID := (p_doc ->> 'requestId')::uuid;
  v_status  TEXT := p_doc ->> 'status';
  v_before  JSONB;
  v_version INTEGER;
  v_option  JSONB;
  v_line    JSONB;
  v_opt_id  UUID;
  v_pos     INTEGER;
  v_trace   JSONB := jsonb_build_object('baseline', COALESCE(p_doc -> 'baseline', '{}'::jsonb), 'warnings', COALESCE(p_doc -> 'warnings', '[]'::jsonb),
                       'itemTitles', COALESCE(p_doc -> 'items', '[]'::jsonb));
BEGIN
  IF v_id IS NULL THEN
    -- Lock the request so two saves can't take the same version number
    PERFORM 1 FROM qe_quote_requests WHERE id = v_request FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'qe:not_found'; END IF;
    SELECT COALESCE(max(version), 0) + 1 INTO v_version FROM qe_quotes WHERE request_id = v_request;
    INSERT INTO qe_quotes (
      request_id, rate_table_id, version, supersedes_id, result_mode, currency, vat_charged, vat_rate_bp,
      discount_reason, discount_approved_by, deposit_bp, valid_until, status, engine_trace, created_by,
      client_note, sent_at
    ) VALUES (
      v_request, (p_doc ->> 'rateTableId')::uuid, v_version, NULLIF(p_doc ->> 'supersedesId', '')::uuid,
      p_doc ->> 'mode', COALESCE(p_doc ->> 'currency', 'KES'), (p_doc ->> 'vatCharged')::boolean,
      (p_doc ->> 'vatRateBp')::int, p_doc ->> 'discountReason', NULLIF(p_doc ->> 'discountApprovedBy', '')::uuid,
      (p_doc ->> 'depositBp')::int, NULLIF(p_doc ->> 'validUntil', '')::date, v_status,
      COALESCE(p_trace || jsonb_build_object('itemTitles', COALESCE(p_doc -> 'items', '[]'::jsonb)), v_trace), p_actor, p_doc ->> 'clientNote',
      CASE WHEN v_status = 'sent' THEN now() END
    ) RETURNING id INTO v_id;
  ELSE
    SELECT status INTO v_status FROM qe_quotes WHERE id = v_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'qe:not_found'; END IF;
    IF v_status NOT IN ('draft', 'needs_approval') THEN RAISE EXCEPTION 'qe:locked'; END IF;
    v_before := qe_desk_quote(v_id) - 'trace';
    UPDATE qe_quotes SET
      status = p_doc ->> 'status',
      currency = COALESCE(p_doc ->> 'currency', currency),
      vat_charged = (p_doc ->> 'vatCharged')::boolean,
      deposit_bp = (p_doc ->> 'depositBp')::int,
      valid_until = NULLIF(p_doc ->> 'validUntil', '')::date,
      discount_reason = p_doc ->> 'discountReason',
      discount_approved_by = NULLIF(p_doc ->> 'discountApprovedBy', '')::uuid,
      client_note = p_doc ->> 'clientNote',
      engine_trace = COALESCE(engine_trace, '{}'::jsonb) || v_trace,
      updated_at = now()
    WHERE id = v_id;
    DELETE FROM qe_quote_options WHERE quote_id = v_id;   -- lines go with them
  END IF;

  FOR v_option IN SELECT * FROM jsonb_array_elements(COALESCE(p_doc -> 'options', '[]'::jsonb)) LOOP
    INSERT INTO qe_quote_options (quote_id, tier, subtotal, discount, net, vat, total, total_high, deposit, selected)
    VALUES (v_id, v_option ->> 'tier', (v_option ->> 'subtotal')::int, (v_option ->> 'discount')::int,
      (v_option ->> 'net')::int, (v_option ->> 'vat')::int, (v_option ->> 'total')::int,
      NULLIF(v_option ->> 'totalHigh', '')::int, (v_option ->> 'deposit')::int, COALESCE((v_option ->> 'selected')::boolean, false))
    RETURNING id INTO v_opt_id;
    v_pos := 0;
    FOR v_line IN SELECT * FROM jsonb_array_elements(COALESCE(v_option -> 'lines', '[]'::jsonb)) LOOP
      INSERT INTO qe_quote_lines (option_id, position, rate_item_key, kind, label, quantity, unit_price, amount, tbc, note, item)
      VALUES (v_opt_id, v_pos, NULLIF(v_line ->> 'key', ''), v_line ->> 'kind', v_line ->> 'label',
        (v_line ->> 'qty')::int, (v_line ->> 'unit')::int, (v_line ->> 'amount')::int,
        COALESCE((v_line ->> 'tbc')::boolean, false), v_line ->> 'note', NULLIF(v_line ->> 'item', '')::smallint);
      v_pos := v_pos + 1;
    END LOOP;
  END LOOP;

  -- Quotes the form makes are not staff changes; everything else is audited
  IF p_actor IS NOT NULL THEN
    PERFORM qe_desk_audit(p_actor, 'quote', v_id::text, p_action, v_before, qe_desk_quote(v_id) - 'trace', p_reason);
  END IF;
  RETURN v_id;
END $$;
