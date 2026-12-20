// Every finance read and write is one SQL function (migration-finance-00x.sql)
// called as fn(p jsonb, p_actor uuid). The functions do the arithmetic, the
// checks and the locking inside one database transaction, so the backend
// never adds up money itself. In production they run through Supabase's RPC;
// in tests and the local dev server through PGlite, the same SQL.

export class FinError extends Error {
  constructor(public code: string, public detail: string) {
    super(`${code}: ${detail}`)
  }
}

export interface FinDb {
  call<T = any>(fn: string, p: Record<string, unknown>, actor: string | null): Promise<T>
}

const FN = /^fin_[a-z_]+$/

function toFinError(message: string | undefined, detail: string | undefined): FinError | null {
  const m = /^fin:([a-z_]+)/.exec(message ?? '')
  return m ? new FinError(m[1], detail ?? '') : null
}

/** Supabase (production): rpc() runs each call in its own transaction */
export function supabaseFinDb(supabase: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: any }> }): FinDb {
  return {
    async call(fn, p, actor) {
      if (!FN.test(fn)) throw new Error(`not a finance function: ${fn}`)
      const { data, error } = await supabase.rpc(fn, { p, p_actor: actor })
      if (error) {
        throw toFinError(error.message, error.details) ?? Object.assign(new Error(error.message ?? 'database error'), { cause: error })
      }
      return data
    },
  }
}

interface PgLike {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>
  transaction?<T>(fn: (tx: PgLike) => Promise<T>): Promise<T>
}

/** PGlite (tests, local dev): each call in a transaction, like PostgREST */
export function pgFinDb(db: PgLike): FinDb {
  return {
    async call(fn, p, actor) {
      if (!FN.test(fn)) throw new Error(`not a finance function: ${fn}`)
      const run = async (tx: PgLike) => {
        const res = await tx.query<{ r: any }>(`SELECT public.${fn}($1::jsonb, $2::uuid) AS r`, [JSON.stringify(p), actor])
        return res.rows[0]?.r ?? null
      }
      try {
        return db.transaction ? await db.transaction(run) : await run(db)
      } catch (err: any) {
        throw toFinError(err?.message, err?.detail) ?? err
      }
    },
  }
}
