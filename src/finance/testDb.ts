// A real Postgres (PGlite, in-process) with the quote-engine, documents and
// finance migrations applied, for tests and the local finance dev server.
// Not used in production: there the backend calls the same SQL functions
// through Supabase.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'

const UTILS = join(dirname(fileURLToPath(import.meta.url)), '..', 'utils')

// What Supabase provides and the migrations expect
const SUPABASE_STUBS = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid primary key, email text);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE TABLE IF NOT EXISTS public.profiles (id uuid primary key, email text, full_name text, is_admin boolean default false);
CREATE TABLE IF NOT EXISTS public.properties (id uuid primary key, user_id uuid, title text);
CREATE TABLE IF NOT EXISTS public.usage_counters (user_id uuid primary key, spaces_used int default 0);
`

export const QUOTE_MIGRATIONS = [
  '001', '002-seed', '003', '004', '005', '006', '007', '008', '009', '010', '011', '012', '013', '014',
].map(n => `migration-quote-engine-${n}.sql`).concat([
  'migration-staff-roles.sql', 'migration-documents.sql', 'migration-documents-typed.sql', 'migration-document-presets.sql',
])
export const FINANCE_MIGRATIONS = ['migration-finance-001.sql', 'migration-finance-002.sql', 'migration-finance-003.sql']

let template: Promise<File | Blob> | null = null

async function build(): Promise<PGlite> {
  const db = new PGlite()
  await db.exec(SUPABASE_STUBS)
  for (const f of [...QUOTE_MIGRATIONS, ...FINANCE_MIGRATIONS]) {
    try { await db.exec(readFileSync(join(UTILS, f), 'utf8')) } catch (err: any) { throw new Error(`${f}: ${err.message}`) }
  }
  return db
}

/** A fresh database with every migration applied. The first call builds it; later calls copy that. */
export async function freshDb(): Promise<PGlite> {
  if (!template) template = build().then(db => db.dumpDataDir('none'))
  const dump = await template
  return new PGlite({ loadDataDir: dump })
}
