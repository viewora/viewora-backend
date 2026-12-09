// Runs migration-self-host-001 and its rollback on PGlite (Postgres in WebAssembly) and
// checks the constraints. PGlite is not a dependency of this repo: install it in a scratch
// folder and run from there:
//   npm i @electric-sql/pglite@0.3 && node <this file> <viewora-backend>/src/utils
import { PGlite } from '@electric-sql/pglite'
import fs from 'node:fs'
const dir = process.argv[2]
const up = fs.readFileSync(`${dir}/migration-self-host-001.sql`, 'utf8')
const down = fs.readFileSync(`${dir}/migration-self-host-001.down.sql`, 'utf8')
const db = new PGlite()
let pass = 0, fail = 0
const ok = (name, cond) => { cond ? pass++ : fail++; console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`) }
const rejects = async (name, sql, params = []) => { try { await db.query(sql, params); ok(name, false) } catch { ok(name, true) } }
// Supabase-like stand-ins
await db.exec(`CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid primary key);
  CREATE ROLE anon; CREATE ROLE authenticated;
  INSERT INTO auth.users VALUES ('11111111-1111-4111-8111-111111111111');`)
await db.exec(up)
ok('migration runs', true)
const n1 = (await db.query('select public.self_host_next_license_number() n')).rows[0].n
const n2 = (await db.query('select public.self_host_next_license_number() n')).rows[0].n
ok('license numbers count up', n1 === 'VO-SH-000001' && n2 === 'VO-SH-000002')
ok('six placeholder prices, all empty', (await db.query('select count(*)::int c, count(amount_kes)::int k from public.self_host_prices')).rows[0].c === 6 && (await db.query('select count(amount_kes)::int k from public.self_host_prices')).rows[0].k === 0)
const ins = `insert into public.self_host_licenses (license_number, customer_name, owner_user_id, tier, domains, space_ids, updates_until, leads_mode, leads_endpoint) values ($1,'Acme','11111111-1111-4111-8111-111111111111',$2,$3,$4,'2027-12-09',$5,$6) returning id`
const sid = '{33333333-3333-4333-8333-333333333333}'
const lic = (await db.query(ins, ['VO-SH-000001', 'connected', '{acme.co.ke}', sid, 'client', 'https://acme.co.ke/leads'])).rows[0].id
ok('a valid license inserts', Boolean(lic))
await rejects('duplicate license number refused', ins, ['VO-SH-000001', 'static', '{}', sid, 'off', null])
await rejects('unknown tier refused', ins, ['VO-SH-000009', 'gold', '{}', sid, 'off', null])
await rejects('a license with no tours refused', ins, ['VO-SH-000010', 'static', '{}', '{}', 'off', null])
await rejects('http (not https) lead endpoint refused', ins, ['VO-SH-000011', 'static', '{}', sid, 'client', 'http://acme.co.ke/leads'])
await rejects('unknown owner refused', `insert into public.self_host_licenses (license_number, customer_name, owner_user_id, tier, space_ids, updates_until) values ('VO-SH-000012','X','99999999-9999-4999-8999-999999999999','static','${sid}','2027-01-01')`)
ok('money columns are integers (the API refuses fractions)', (await db.query("select count(*)::int c from information_schema.columns where table_name='self_host_prices' and column_name in ('amount_kes','amount_usd_cents') and data_type='integer'")).rows[0].c === 2)
await db.query(`update public.self_host_prices set amount_kes = 15000 where key='static_export'`)
ok('whole KES amount accepted', (await db.query(`select amount_kes from public.self_host_prices where key='static_export'`)).rows[0].amount_kes === 15000)
await rejects('negative price refused', `update public.self_host_prices set amount_kes = -1 where key='static_export'`)
const ex = `insert into public.self_host_exports (license_id, space_id, export_number, via, player_version, tour_sha256, file_count) values ($1,'33333333-3333-4333-8333-333333333333',$2,'sync','1.0.0','x',10)`
await db.query(ex, [lic, 1])
await rejects('export numbers are unique per license and tour', ex, [lic, 1])
ok('RLS on for all three tables', (await db.query(`select count(*)::int c from pg_class where relname like 'self_host_%' and relkind='r' and relrowsecurity`)).rows[0].c === 3)
await db.query(`delete from public.self_host_licenses where id=$1`, [lic])
ok('deleting a license removes its exports', (await db.query('select count(*)::int c from public.self_host_exports')).rows[0].c === 0)
await db.exec(down)
ok('rollback removes everything', (await db.query(`select count(*)::int c from pg_class where relname like 'self_host_%'`)).rows[0].c === 0 && (await db.query(`select count(*)::int c from pg_proc where proname='self_host_next_license_number'`)).rows[0].c === 0)
await db.exec(up)
ok('migration runs again after rollback', true)
console.log(`\n${pass}/${pass + fail} passed`)
process.exit(fail ? 1 : 0)
