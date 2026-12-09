-- Self-hosted tours, migration 001: licenses for tours a client hosts on their own
-- servers, the export history, and the price list for these products.
-- Rollback: migration-self-host-001.down.sql
--
-- Only NEW tables (prefix self_host_); no existing table is changed.
-- RLS is enabled on every table with NO policies: only the backend's service role can
-- read or write. Sync tokens are stored as SHA-256 hashes only. The license signing key
-- is NOT in the database: it is the SELF_HOST_SIGNING_KEY environment variable.
-- Run in the Supabase SQL editor.

BEGIN;

CREATE SEQUENCE public.self_host_license_number_seq START 1;

CREATE TABLE public.self_host_licenses (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Human number printed on the license and order form: VO-SH-000001
  license_number     TEXT        NOT NULL UNIQUE,
  customer_name      TEXT        NOT NULL CHECK (char_length(customer_name) BETWEEN 1 AND 160),
  contact_email      TEXT        CHECK (contact_email IS NULL OR char_length(contact_email) <= 255),
  -- The Viewora account whose tours this license covers. Editing stays on Viewora.
  owner_user_id      UUID        NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  -- static: download and host; connected: also the sync script with a token
  tier               TEXT        NOT NULL CHECK (tier IN ('static', 'connected')),
  -- Hostnames the white-label right applies on (a subdomain of one also matches)
  domains            TEXT[]      NOT NULL DEFAULT '{}' CHECK (cardinality(domains) <= 20),
  -- properties.id of each covered tour
  space_ids          UUID[]      NOT NULL CHECK (cardinality(space_ids) BETWEEN 1 AND 500),
  white_label        BOOLEAN     NOT NULL DEFAULT false,
  -- Player releases made on or before this day are covered, for ever. Not an expiry.
  updates_until      DATE        NOT NULL,
  -- Defaults written into each export's viewora.config.json (the client can change them)
  leads_mode         TEXT        NOT NULL DEFAULT 'client' CHECK (leads_mode IN ('client', 'email', 'off')),
  leads_endpoint     TEXT        CHECK (leads_endpoint IS NULL OR leads_endpoint ~ '^https://'),
  leads_email        TEXT,
  sync_token_prefix  TEXT,
  sync_token_hash    TEXT        UNIQUE,
  sync_last_used_at  TIMESTAMPTZ,
  status             TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_at         TIMESTAMPTZ,
  revoked_reason     TEXT,
  notes              TEXT        CHECK (notes IS NULL OR char_length(notes) <= 2000),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX self_host_licenses_owner_idx ON public.self_host_licenses (owner_user_id);

-- One row per export plan handed out (dashboard download, sync script or staff).
-- Files are packaged on the client's side; nothing is stored here but the record.
CREATE TABLE public.self_host_exports (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  license_id     UUID        NOT NULL REFERENCES public.self_host_licenses(id) ON DELETE CASCADE,
  space_id       UUID        NOT NULL,
  -- 1, 2, 3... per license and tour
  export_number  INTEGER     NOT NULL CHECK (export_number > 0),
  via            TEXT        NOT NULL CHECK (via IN ('dashboard', 'sync', 'staff')),
  player_version TEXT        NOT NULL,
  tour_sha256    TEXT        NOT NULL,
  file_count     INTEGER     NOT NULL CHECK (file_count >= 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (license_id, space_id, export_number)
);
CREATE INDEX self_host_exports_license_idx ON public.self_host_exports (license_id, created_at DESC);

-- Prices for the self-hosting products. Placeholders: amounts stay empty until staff set
-- them in the admin. Whole KES and USD cents, never floats.
CREATE TABLE public.self_host_prices (
  key              TEXT PRIMARY KEY CHECK (key ~ '^[a-z0-9_]{2,60}$'),
  label            TEXT        NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
  unit             TEXT        NOT NULL CHECK (unit IN ('per_tour', 'per_tour_year', 'per_job', 'quote')),
  amount_kes       INTEGER     CHECK (amount_kes IS NULL OR amount_kes >= 0),
  amount_usd_cents INTEGER     CHECK (amount_usd_cents IS NULL OR amount_usd_cents >= 0),
  note             TEXT        CHECK (note IS NULL OR char_length(note) <= 500),
  sort_order       INTEGER     NOT NULL DEFAULT 0,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.self_host_prices (key, label, unit, sort_order, note) VALUES
  ('static_export',   'Self-hosted export license',            'per_tour',      10, 'Perpetual use of the exported tour on the licensed domains'),
  ('connected_export','Connected export license (with sync)',  'per_tour',      20, 'Static export plus the sync script for updates from Viewora'),
  ('white_label',     'White-label (no Viewora badge)',        'per_tour',      30, NULL),
  ('updates_year',    'Player updates and support, per year',  'per_tour_year', 40, 'New player releases and email support for 12 months'),
  ('install_help',    'Installation assistance',               'per_job',       50, NULL),
  ('enterprise',      'Enterprise on-premise',                 'quote',         60, 'Quoted per contract');

ALTER TABLE public.self_host_licenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.self_host_exports  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.self_host_prices   ENABLE ROW LEVEL SECURITY;

-- Issues the next license number and its row in one step.
CREATE OR REPLACE FUNCTION public.self_host_next_license_number()
RETURNS TEXT LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT 'VO-SH-' || lpad(nextval('public.self_host_license_number_seq')::text, 6, '0');
$$;
REVOKE ALL ON FUNCTION public.self_host_next_license_number() FROM PUBLIC, anon, authenticated;

COMMIT;
