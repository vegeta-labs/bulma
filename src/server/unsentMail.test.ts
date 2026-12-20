// R-NTF-02: what the real mode's mail queue could not send, as an admin's Home lists it.
import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Mailer } from '../adapters/index.ts'
import { SECURITY_SUBJECTS, UNSENT_WORDS, type UnsentMail } from '../lib/outbox.ts'
import { codeAt, stepOf } from '../lib/totp.ts'
import { tx } from '../store/db.ts'
import { Keyring } from '../store/crypto.ts'
import { createTestDb, type TestDb } from '../store/testdb.ts'
import { buildServer } from './app.ts'
import { createUser, grantRole } from './auth.ts'
import { attemptOne, drain, enqueue, unsentMail, type OutboxDeps, type QueuedMail } from './outbox.ts'

const PW = 'a-long-enough-password'
const MFA = Buffer.alloc(20, 7)
const MIN = 60_000
const DAY = 86_400_000
type Person = { id: string; email: string; h: Record<string, string> }

let t: TestDb
let app: FastifyInstance
let noMail: FastifyInstance
let admin: Person
let reviewer: Person
let investor: Person
// the app's clock; the queue's own rows are written with it too
const clock = new Date()
const real = { mailer: { send: async () => ({ delivered: true }) } satisfies Mailer }

async function person(email: string, roles: Array<'admin' | 'reviewer' | 'approver'>): Promise<Person> {
  const id = await tx(t.app, async (c) => {
    const u = await createUser(c, t.keyring, { email, name: email, password: PW, by: null })
    await c.query('UPDATE user_account SET must_change_password = false, email_verified_at = now() WHERE id = $1', [u])
    for (const r of roles) await grantRole(c, t.keyring, u, r, null)
    return u
  })
  const e = t.keyring.encrypt(MFA)
  await t.owner.query('UPDATE user_account SET mfa_secret = $2, mfa_key_id = $3, mfa_wrapped_key = $4, mfa_enabled_at = now() WHERE id = $1', [id, e.ciphertext, e.keyId, e.wrappedDek])
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { email, password: PW, code: codeAt(MFA, stepOf(clock.getTime())) } })
  expect(r.statusCode).toBe(200)
  return { id, email, h: { cookie: `bulma_session=${r.cookies.find((c) => c.name === 'bulma_session')!.value}`, 'x-csrf-token': r.json().csrf } }
}
const ask = (who?: Person, on = app) => on.inject({ method: 'GET', url: '/api/mail/unsent', headers: who?.h ?? {} })
const list = async () => {
  const r = await ask(admin)
  expect(r.statusCode).toBe(200)
  return r.json() as UnsentMail
}
const worker = (at: Date, code: string | null): OutboxDeps => ({
  db: t.app,
  k: t.keyring,
  now: () => at,
  mailer: async () => ({
    send: async () => {
      if (code) throw Object.assign(new Error('the server said no to someone@example.test'), { code })
      return { delivered: true }
    },
  }),
})
const queue = (m: QueuedMail, at = clock) => tx(t.app, (c) => enqueue(c, t.keyring, at, m))
/** Tries until it is given up; returns when that was. */
async function giveUp(from: Date, code = 'ETLS'): Promise<Date> {
  let at = from
  await drain(worker(at, code))
  for (const wait of [1, 10, 60, 360, 1440]) {
    at = new Date(at.getTime() + wait * MIN)
    await drain(worker(at, code))
  }
  return at
}

beforeAll(async () => {
  t = await createTestDb()
  app = await buildServer({ db: t.app, k: t.keyring, secureCookies: false, now: () => clock, real })
  noMail = await buildServer({ db: t.app, k: t.keyring, secureCookies: false, now: () => clock })
  admin = await person('admin@example.test', ['admin'])
  reviewer = await person('reviewer@example.test', ['reviewer', 'approver'])
  investor = await person('investor@example.test', [])
})
afterAll(async () => {
  await app?.close()
  await noMail?.close()
  await t?.drop()
})
beforeEach(async () => {
  await t.owner.query('DELETE FROM notification_outbox')
  await t.owner.query(
    "UPDATE instance_profile SET mode = 'real', regulatory_status = 'authorised_firm', accountable_person = 'P', accountable_confirmed_on = '2026-01-01', approved_by = $1",
    [admin.id],
  )
})

describe('mail that could not be sent (R-NTF-02)', () => {
  it('TC-NTF-04 a mail shows from its first failure, with the next try, and is gone once the server takes it', async () => {
    const id = await queue({ audience: { kind: 'address' }, to: 'typed@example.test', subject: 'SECRET-SUBJECT', body: 'SECRET-BODY /reset-password?token=SECRET-TOKEN' })
    expect(await list()).toEqual({ set_up: true, waiting: { count: 0, since: null }, total: 0, mail: [] })
    await drain(worker(clock, 'ETLS'))
    const shown = await list()
    expect(shown.total).toBe(1)
    expect(shown.mail[0]).toMatchObject({ id, to: 'typed@example.test', urgent: false, attempts: 1, error: 'ETLS', overdue: false, next_attempt_at: new Date(clock.getTime() + MIN).toISOString() })
    expect(shown.mail[0]!.error_words).toMatch(/STARTTLS/)
    // looking changes nothing, and nothing from the mail itself is in the answer
    const row = async () => (await t.owner.query('SELECT * FROM notification_outbox WHERE id = $1', [id])).rows
    const before = await row()
    expect((await ask(admin)).body).not.toMatch(/SECRET/)
    // and no field that could carry the deal
    expect(Object.keys(shown.mail[0]!).sort()).toEqual(['advice', 'attempts', 'error', 'error_words', 'id', 'label', 'next_attempt_at', 'overdue', 'queued_at', 'to', 'urgent'])
    expect(await row()).toEqual(before)
    await drain(worker(new Date(clock.getTime() + MIN), null))
    expect((await list()).total).toBe(0)
  })

  it('TC-NTF-04 a mail given up says so, and is listed until 30 days after the last try; a cancelled one is not listed', async () => {
    try {
      await queue({ audience: { kind: 'address' }, to: 'gone@example.test', subject: 's', body: 'b' })
      const closed = await queue({ audience: { kind: 'account', userId: investor.id }, to: investor.email, subject: 's', body: 'b' })
      await drain(worker(clock, 'EAUTH'))
      await t.owner.query('UPDATE user_account SET disabled_at = now() WHERE id = $1', [investor.id])
      const last = await giveUp(new Date(clock.getTime() + MIN), 'EAUTH')
      expect((await t.owner.query('SELECT status FROM notification_outbox WHERE id = $1', [closed])).rows[0]).toEqual({ status: 'cancelled' })
      const all = (await t.owner.query<{ finished_at: Date }>("SELECT finished_at FROM notification_outbox WHERE status = 'failed'")).rows
      expect(all).toHaveLength(1)
      const end = all[0]!.finished_at.getTime()
      expect(end).toBeLessThanOrEqual(last.getTime())
      expect((await list()).mail).toMatchObject([{ to: 'gone@example.test', next_attempt_at: null }])
      // asked of the list itself: no session lasts 30 days
      const at = (d: number) => unsentMail(t.app, new Date(d), true)
      expect((await at(end + 30 * DAY - 1)).mail).toMatchObject([{ to: 'gone@example.test', attempts: 6, next_attempt_at: null }])
      expect((await at(end + 30 * DAY)).total).toBe(0)
    } finally {
      await t.owner.query('UPDATE user_account SET disabled_at = NULL WHERE id = $1', [investor.id])
    }
  })

  it('TC-NTF-04 only an admin of a real instance can see it, and only what the real mode queued', async () => {
    await queue({ audience: { kind: 'address' }, to: 'a@example.test', subject: 's', body: 'b' })
    await drain(worker(clock, 'ETLS'))
    expect((await ask()).statusCode).toBe(401)
    expect((await ask(reviewer)).statusCode).toBe(403)
    expect((await ask(investor)).statusCode).toBe(403)
    await t.owner.query("UPDATE notification_outbox SET mode = 'sandbox'")
    expect((await list()).total).toBe(0)
    await t.owner.query("UPDATE notification_outbox SET mode = 'real'")
    await t.owner.query("UPDATE instance_profile SET mode = 'sandbox'")
    expect((await ask(admin)).statusCode).toBe(404)
  })

  it('TC-NTF-04 the address shown is where it really goes: the current one for an account, the typed one for anyone else', async () => {
    const deal = randomUUID()
    await t.owner.query("INSERT INTO deal (id, lead_user, public_code, draft) VALUES ($1, $2, 'ABCD23', $3)", [deal, reviewer.id, { basics: { name: 'SECRETDEAL' } }])
    await queue({ audience: { kind: 'account', userId: investor.id }, to: 'old-address@example.test', subject: 's', body: 'b', dealId: deal })
    await drain(worker(clock, 'EENVELOPE'))
    const r = await list()
    expect(r.mail.map((m) => m.to)).toEqual([investor.email])
    // about a deal, and the answer does not say which: the fixed words and nothing added
    expect(r.mail[0]).toMatchObject(UNSENT_WORDS.account)
    expect(JSON.stringify(r)).not.toContain(deal)
    expect(JSON.stringify(r)).not.toContain('SECRETDEAL')
    await t.owner.query('UPDATE user_account SET anonymised_at = now() WHERE id = $1', [investor.id])
    try {
      expect((await list()).mail.map((m) => m.to)).toEqual([null])
    } finally {
      await t.owner.query('UPDATE user_account SET anonymised_at = NULL WHERE id = $1', [investor.id])
    }
  })

  it('TC-NTF-04 urgent notices come first however many others failed, then mail to accounts, then what was given up; 50 are shown and all are counted', async () => {
    const retrying = await queue({ audience: { kind: 'address' }, to: 'retrying@example.test', subject: 's', body: 'b' })
    const urgent = await queue({ audience: { kind: 'urgent', userId: investor.id }, to: investor.email, subject: 's', body: 'b' })
    const account = await queue({ audience: { kind: 'account', userId: investor.id }, to: investor.email, subject: SECURITY_SUBJECTS.mfa_reset, body: 'b' })
    const oldAddress = await queue({ audience: { kind: 'address' }, to: 'before@example.test', subject: SECURITY_SUBJECTS.email_changed, body: 'b' })
    // an ordinary notice to an account, no security subject: after those two, before any bare address
    const plain = await queue({ audience: { kind: 'account', userId: investor.id }, to: investor.email, subject: 's', body: 'b' })
    const changed = (ids: string[]) => ids.sort()
    await drain(worker(clock, 'ETLS'))
    // later than all four, as from someone registering address after address
    await t.owner.query(
      `INSERT INTO notification_outbox (id, mode, audience, to_address, subject, status, attempts, last_error, next_attempt_at, created_at, finished_at)
       SELECT gen_random_uuid(), 'real', 'address', 'junk' || n || '@example.test', 's', 'failed', 6, 'EENVELOPE', $1, clock_timestamp() + interval '1 minute', $1 FROM generate_series(1, 60) n`,
      [clock.toISOString()],
    )
    const r = await list()
    expect(r.total).toBe(65)
    expect(r.mail).toHaveLength(50)
    expect(r.mail[0]).toMatchObject({ id: urgent, urgent: true })
    expect(r.mail[0]!.advice).toMatch(/another way now/)
    expect(changed(r.mail.slice(1, 3).map((m) => m.id))).toEqual(changed([account, oldAddress]))
    expect(r.mail[3]!.id).toBe(plain)
    expect(r.mail.slice(4).every((m) => m.to!.startsWith('junk'))).toBe(true)
    // invitations go to bare addresses too: they push nothing off either
    const [deal, link, invite] = [randomUUID(), randomUUID(), randomUUID()]
    await t.owner.query("INSERT INTO deal (id, lead_user, public_code) VALUES ($1, $2, 'ABCD24')", [deal, reviewer.id])
    await t.owner.query("INSERT INTO invite_link (id, deal_id, kind, carry_bps, fee_kind, created_by) VALUES ($1, $2, 'terms_only', 0, 'none', $3)", [link, deal, reviewer.id])
    await t.owner.query("INSERT INTO targeted_invite (id, deal_id, invite_link, token_hmac, email, sent_by) VALUES ($1, $2, $3, $4, 'junk@example.test', $5)", [invite, deal, link, randomUUID(), reviewer.id])
    await t.owner.query("UPDATE notification_outbox SET audience = 'invite', deal_id = $1, invite_id = $2 WHERE to_address LIKE 'junk%'", [deal, invite])
    const again = await list()
    expect(again.mail[0]!.id).toBe(urgent)
    expect(changed(again.mail.slice(1, 3).map((m) => m.id))).toEqual(changed([account, oldAddress]))
    expect(again.mail[3]!.id).toBe(plain)
    expect(again.mail[4]!.label).toBe(UNSENT_WORDS.invite.label)
    // nor do reminders and other notices to accounts, about a deal or (an identity check) not
    for (const kind of ['reminder', 'account']) {
      await t.owner.query(
        "UPDATE notification_outbox SET audience = $1, user_id = $2, invite_id = NULL, about_kind = CASE WHEN $1 = 'reminder' THEN 'payment' END, about_id = CASE WHEN $1 = 'reminder' THEN $3::uuid END WHERE to_address LIKE 'junk%'",
        [kind, investor.id, deal],
      )
      const now = (await list()).mail.map((m) => m.id)
      expect(now[0], kind).toBe(urgent)
      expect(changed(now.slice(1, 3)), kind).toEqual(changed([account, oldAddress]))
      if (kind === 'account') await t.owner.query("UPDATE notification_outbox SET deal_id = NULL WHERE to_address LIKE 'junk%'")
    }
    expect(changed((await list()).mail.slice(1, 3).map((m) => m.id))).toEqual(changed([account, oldAddress]))
    await t.owner.query("UPDATE notification_outbox SET audience = 'address', user_id = NULL, deal_id = NULL WHERE to_address LIKE 'junk%'")
    await t.owner.query("DELETE FROM notification_outbox WHERE to_address LIKE 'junk%' AND id NOT IN (SELECT id FROM notification_outbox WHERE to_address LIKE 'junk%' LIMIT 3)")
    // given up comes before still being tried, whichever is newer
    await t.owner.query("UPDATE notification_outbox SET created_at = created_at + interval '1 day' WHERE id = $1", [retrying])
    expect((await list()).mail.map((m) => m.id).at(-1)).toBe(retrying)
  })

  it('TC-NTF-04 an urgent notice held up untried behind other mail is named too, 10 minutes after it was due', async () => {
    const at = (min: number) => new Date(clock.getTime() - min * MIN)
    const held = await queue({ audience: { kind: 'urgent', userId: investor.id }, to: investor.email, subject: 's', body: 'b' }, at(10))
    await queue({ audience: { kind: 'urgent', userId: investor.id }, to: investor.email, subject: 's', body: 'b' }, at(9))
    await queue({ audience: { kind: 'address' }, to: 'other@example.test', subject: 's', body: 'b' }, at(20))
    const r = await list()
    expect(r.waiting.count).toBe(2)
    expect(r.total).toBe(1)
    expect(r.mail).toMatchObject([{ id: held, to: investor.email, urgent: true, attempts: 0, error: null, error_words: null, overdue: true }])
  })

  it('TC-NTF-04 after a restore with the wrong keys the list says to check them: same key name or another', async () => {
    for (const name of ['k', 'another']) {
      await t.owner.query('DELETE FROM notification_outbox')
      const id = await queue({ audience: { kind: 'address' }, to: 'a@example.test', subject: 's', body: 'b' })
      const keyId = (await t.owner.query<{ key_id: string }>('SELECT key_id FROM notification_outbox WHERE id = $1', [id])).rows[0]!.key_id
      const used = name === 'k' ? keyId : name
      const wrong = new Keyring([{ id: used, key: randomBytes(32) }], used, randomBytes(32))
      await attemptOne({ ...worker(clock, null), k: wrong })
      expect((await list()).mail).toMatchObject([{ id, attempts: 1, error: 'EUNREADABLE' }])
      expect((await list()).mail[0]!.error_words).toMatch(/master keys/)
    }
  })

  it('TC-NTF-04 mail never tried 10 minutes after it was due is counted, with the oldest; without a mail server it says so', async () => {
    const due = async (minutesAgo: number) => {
      const at = new Date(clock.getTime() - minutesAgo * MIN)
      const id = await queue({ audience: { kind: 'address' }, to: `${randomUUID()}@example.test`, subject: 's', body: 'b' }, at)
      await t.owner.query('UPDATE notification_outbox SET created_at = $2 WHERE id = $1', [id, at.toISOString()])
      return at.toISOString()
    }
    await due(9)
    expect((await list()).waiting).toEqual({ count: 0, since: null })
    await due(10)
    const oldest = await due(25)
    expect((await list()).waiting).toEqual({ count: 2, since: oldest })
    // one tried and failed is in the list, not counted as waiting
    await attemptOne(worker(clock, 'ECONNECTION'))
    const r = await list()
    expect([r.waiting.count, r.total]).toEqual([1, 1])
    // also when its next try is itself overdue
    await t.owner.query('UPDATE notification_outbox SET next_attempt_at = $1 WHERE attempts = 1', [new Date(clock.getTime() - 20 * MIN).toISOString()])
    expect((await list()).waiting.count).toBe(1)
    expect((await ask(admin, noMail)).json()).toMatchObject({ set_up: false })
  })
})
