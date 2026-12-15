// Database access: one pool per database role. Transactions run at READ COMMITTED.
import pg from 'pg'

export type Db = pg.Pool
export type Tx = pg.PoolClient

// dates stay ISO strings; a Date would shift with the server time zone. bigint columns stay strings: money is read with
// BigInt(), never through a JavaScript number.
pg.types.setTypeParser(1082, (v) => v)

export function pool(url: string, max = 10): Db {
  const p = new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: 10_000 }) // a waiter gives up instead of hanging the server for ever
  // an idle connection the server ends must not crash the process; only the code is logged, the message can carry details
  p.on('error', (e: Error & { code?: string }) => console.error(`database connection lost (${e.code ?? 'no code'})`))
  return p
}

/** Work every transaction on a pool does last, before it commits (the closing snapshot's check, D5 chunk 4b). */
export type BeforeCommit = (c: Tx) => Promise<void>
const beforeCommit = new WeakMap<Db, BeforeCommit>()
export const setBeforeCommit = (db: Db, fn: BeforeCommit) => void beforeCommit.set(db, fn)

/** Run fn in a transaction; retry the whole transaction on a deadlock or serialization failure. */
/**
 * Codex r3 m2: a money form's key is unique. The same form sent twice at once makes the second wait on the first and then
 * fail on that key; tried again, it finds the first one's record and answers as a form sent again (or sent with other details).
 */
const SAME_FORM = new Set(['disbursement_submission_id_key', 'payout_return_submission_id_key', 'refund_payment_submission_id_key'])
const tryAgain = (e: unknown) => {
  const { code, constraint } = e as { code?: string; constraint?: string }
  return code === '40P01' || code === '40001' || (code === '23505' && SAME_FORM.has(constraint ?? ''))
}

export async function tx<T>(db: Db, fn: (c: Tx) => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    const c = await db.connect()
    try {
      await c.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      const out = await fn(c)
      await beforeCommit.get(db)?.(c)
      await c.query('COMMIT')
      return out
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      if (!tryAgain(e) || i >= attempts) throw e
    } finally {
      c.release()
    }
  }
}
