import { createHash, randomUUID } from 'node:crypto'
import type pg from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { renderPdf } from './pdf.ts'
import { pdfText } from './pdfText.ts'
import { codeAt, stepOf } from '../lib/totp.ts'
import { tx } from '../store/db.ts'
import { appendAudit, verifyAudit } from '../store/audit.ts'
import { insertPack, packContent } from '../store/packs.ts'
import { createTestDb, type TestDb } from '../store/testdb.ts'
import { buildServer } from './app.ts'
import { bootstrapAdmin, createUser, grantRole } from './auth.ts'
import { afterEach } from 'vitest'
import { addDemoAccounts, beginDemoRun, endDemoRun, type DemoAccount, type DemoRun as DemoRunHandle } from './demo.ts'
import { attemptOne, drain, enqueue, mailQueue, type OutboxDeps, type QueuedMail } from './outbox.ts'
import { runReminders } from './reminders.ts'
import { FakeOutbox, MemoryStorage } from '../adapters/index.ts'
import { runRetention } from '../maintenance/retention.ts'
import { SAFETY_LINE } from '../lib/mailContent.ts'
import { forbiddenClaims } from '../lib/evidence.ts'
import { controllerListHash } from '../lib/controllers.ts'
import { stableJson } from '../lib/snapshot.ts'
import { fakeGoten } from '../testing/gotenStandIn.ts'
import { csvRows } from '../lib/csv.ts'
import { plainMoney } from '../lib/statement.ts'
import { submissionDigest } from '../lib/submission.ts'

// Tests that run a job, or ask for the to-do list or the deal board, many times over every deal in this shared database:
// up to 16 s on a fast machine and about three times that on the CI runner, so a longer limit than the 20 s default
const OVER_THE_WHOLE_DATABASE = 60_000
const PW = 'a-long-enough-password'
const MFA = Buffer.alloc(20, 9)
let t: TestDb
let app: FastifyInstance
let clock = new Date('2026-11-10T09:00:00.000Z')
let ipCounter = 0
const nextIp = () => `10.40.${Math.floor(ipCounter / 200)}.${(ipCounter++ % 200) + 1}`

interface Client {
  cookie: string
  csrf: string
  id: string
  email: string
}

const inject = (method: string, url: string, who?: Client, payload?: unknown, extraCookie?: string) =>
  app.inject({
    method: method as 'GET',
    url,
    remoteAddress: nextIp(),
    headers: {
      ...(who ? { 'x-csrf-token': who.csrf } : {}),
      ...(who || extraCookie ? { cookie: [who?.cookie, extraCookie].filter(Boolean).join('; ') } : {}),
    },
    ...(payload === undefined ? {} : { payload: payload as object }),
  })

const latestSha = async (deal: string, approvedOnly = false) =>
  (
    await t.owner.query<{ sha256: string }>(
      approvedOnly
        ? 'SELECT v.sha256 FROM deal d JOIN deal_version v ON v.deal_id = d.id AND v.n = d.approved_version WHERE d.id = $1'
        : 'SELECT sha256 FROM deal_version WHERE deal_id = $1 ORDER BY n DESC LIMIT 1',
      [deal],
    )
  ).rows[0]!.sha256

async function login(email: string): Promise<Client> {
  await t.owner.query('UPDATE user_account SET mfa_last_step = NULL WHERE lower(email) = lower($1)', [email])
  const r = await inject('POST', '/api/login', undefined, { email, password: PW, code: codeAt(MFA, stepOf(clock.getTime())) })
  expect(r.statusCode, r.body).toBe(200)
  return { cookie: `bulma_session=${r.cookies.find((c) => c.name === 'bulma_session')!.value}`, csrf: r.json().csrf, id: r.json().user.id, email }
}

async function staff(email: string, roles: Array<'admin' | 'reviewer' | 'approver'>): Promise<Client> {
  const id = await tx(t.app, async (c) => {
    const u = await createUser(c, t.keyring, { email, name: `Staff ${email}`, password: PW, by: null })
    await c.query('UPDATE user_account SET must_change_password = false WHERE id = $1', [u])
    for (const r of roles) await grantRole(c, t.keyring, u, r, null)
    return u
  })
  const e = t.keyring.encrypt(MFA)
  await t.owner.query('UPDATE user_account SET mfa_secret = $2, mfa_key_id = $3, mfa_wrapped_key = $4, mfa_enabled_at = now() WHERE id = $1', [
    id,
    e.ciphertext,
    e.keyId,
    e.wrappedDek,
  ])
  return login(email)
}

/** Registers, keeping any invitation cookie the browser holds (R-LNK-10). */
async function person(email: string, inviteCookie?: string): Promise<Client> {
  const [first_name, ...last] = seedName.split(' ')
  const r = await inject('POST', '/api/register', undefined, { first_name, last_name: last.join(' '), email, password: PW }, inviteCookie)
  expect(r.statusCode, r.body).toBe(200)
  const token = new URL(r.json().sandbox_link, 'http://x').searchParams.get('token')!
  expect((await inject('POST', '/api/verify-email', undefined, { token, password: PW })).statusCode).toBe(200)
  return login(email)
}

const NEUTRAL = 'This deal is not available to you at the moment.'
const PROPOSAL_ENDED = 'This proposal has ended. Your amount is unchanged.'
const RECONFIRM_ENDED = 'There is nothing to reconfirm here any more. Open the deal again.'
let n = 0
const unique = (s: string) => `${s}${++n}@example.test`
/** The seeded investor's name; TC-KYC-08 sets a name nobody else has, so a scan for it finds only what retention left. */
let seedName = 'Fay Fictional'

async function newEntity(who: Client, name = seedName): Promise<string> {
  const r = await inject('POST', '/api/entities', who, {
    type: 'individual',
    fields: { full_name: name, address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
    parties: [],
  })
  expect(r.statusCode, r.body).toBe(200)
  return r.json().id
}

/** KYC passed for the entity's current identity, put straight in the table: D1 tests the KYC flow itself. */
async function passKyc(entity: string) {
  await t.owner.query(
    "INSERT INTO kyc_case (id, entity_id, entity_version, provider, status, decided_by, decided_at, expires_on) SELECT $1, e.id, e.current_version, 'manual', 'approved', $2, now(), '2029-01-01' FROM legal_entity e WHERE e.id = $3",
    [randomUUID(), reviewer.id, entity],
  )
}

/** Through the real eligibility routes: statement, assessment, warning block (uk-fpo). */
async function qualify(u: Client, name = seedName) {
  const page = (await inject('GET', '/api/eligibility', u)).json()
  const net = { category: 'high_net_worth', high_net_worth: { income: { yes: true, amount_minor: '10000000' }, net_assets: { yes: false } } }
  expect((await inject('POST', '/api/eligibility/statement', u, { answers: net, signed_name: name, shown_sha256: page.shown_sha256 })).statusCode).toBe(200)
  const a = (await inject('POST', '/api/eligibility/assessment/start', u)).json()
  const pack = (
    await t.owner.query<{ content: { assessment: { questions: Array<{ id: string; correct_option: number }> } } }>(
      'SELECT r.content FROM regime_pack r JOIN instance_profile i ON i.active_pack_id = r.id',
    )
  ).rows[0]!.content
  const answers = Object.fromEntries(a.questions.map((q: { id: string }) => [q.id, pack.assessment.questions.find((x) => x.id === q.id)!.correct_option]))
  expect((await inject('POST', '/api/eligibility/assessment/answer', u, { attempt_id: a.id, answers })).json().passed).toBe(true)
  const w = (await inject('GET', '/api/eligibility', u)).json()
  expect((await inject('POST', '/api/eligibility/warning', u, { kind: 'warning_block', decision: 'continue', shown_sha256: w.shown_sha256 })).statusCode).toBe(
    200,
  )
  expect((await inject('GET', '/api/eligibility', u)).json().qualified).toBe(true)
}

const draftFor = (entity: string, over: Record<string, unknown> = {}) => ({
  basics: {
    structure: 'uk_bare_trust',
    deal_type: 'primary',
    name: 'Seedling Round',
    syndicate: { mode: 'new', name: `Seedling Friends ${++n}`, lead_entity_id: entity },
  },
  company: { legal_name: 'Seedling Ltd', contact_name: 'Sam Founder', contact_email: 'sam.founder@example.test', jurisdiction: 'England and Wales' },
  terms: {
    currency: 'GBP',
    instrument: 'equity',
    share_price_micros: '15000',
    pre_money_minor: '500000000',
    allocation_minor: '30000000',
    min_commitment_minor: '100000',
    voter: 'lead',
    target_close: '2027-01-31',
  },
  files: {},
  economics: {
    default_carry_bps: 2000,
    recipients: [{ kind: 'person', first_name: 'Cara', last_name: 'Carry', email: 'cara.carry@example.test', share_bps: 10000 }],
    fee_payer: 'investors',
  },
  attestations: { board_and_shareholders: true },
  ...over,
})

const leadEntities = new Map<string, string>()
async function liveDeal(who: Client, over: Record<string, unknown> = {}, o: { confirm?: boolean } = {}): Promise<string> {
  let ent = leadEntities.get(who.id)
  if (!ent) leadEntities.set(who.id, (ent = await newEntity(who, 'Fay Fictional')))
  const id = (await inject('POST', '/api/deals', who, {})).json().id as string
  expect((await inject('PUT', `/api/deals/${id}/draft`, who, draftFor(ent, over))).statusCode).toBe(200)
  await t.owner.query(
    "INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key, uploaded_by) SELECT $1, 'deal_shared', d.id, 'legal', 'a.pdf', 'application/pdf', 'x', 1, 'clean', 'k', 'k1', '\\x00', d.lead_user FROM deal d WHERE d.id = $2",
    [randomUUID(), id],
  )
  expect((await inject('POST', `/api/deals/${id}/submit`, who, {})).statusCode).toBe(200)
  expect((await inject('POST', `/api/review/deals/${id}/approve`, reviewer, { reviewed_sha256: await latestSha(id) })).statusCode).toBe(200)
  const r = await inject('POST', `/api/deals/${id}/launch`, who, { confirm: true, content_sha256: await latestSha(id, true) })
  expect(r.statusCode, r.body).toBe(200)
  if (o.confirm !== false) await confirmPolicy(who, id)
  return id
}

/** A launched deal whose document is a real PDF uploaded through the route (liveDeal's is a stand-in row with no stored bytes). */
async function liveDealWithPdf(who: Client, pdf: Buffer): Promise<string> {
  let ent = leadEntities.get(who.id)
  if (!ent) leadEntities.set(who.id, (ent = await newEntity(who, 'Fay Fictional')))
  const id = (await inject('POST', '/api/deals', who, {})).json().id as string
  expect((await inject('PUT', `/api/deals/${id}/draft`, who, draftFor(ent))).statusCode).toBe(200)
  const up = await app.inject({
    method: 'POST',
    url: `/api/deals/${id}/files?kind=legal&name=document.pdf`,
    remoteAddress: nextIp(),
    headers: { cookie: who.cookie, 'x-csrf-token': who.csrf, 'content-type': 'application/octet-stream' },
    payload: pdf,
  })
  expect(up.statusCode, up.body).toBe(200)
  expect((await inject('POST', `/api/deals/${id}/submit`, who, {})).statusCode).toBe(200)
  expect((await inject('POST', `/api/review/deals/${id}/approve`, reviewer, { reviewed_sha256: await latestSha(id) })).statusCode).toBe(200)
  const r = await inject('POST', `/api/deals/${id}/launch`, who, { confirm: true, content_sha256: await latestSha(id, true) })
  expect(r.statusCode, r.body).toBe(200)
  await confirmPolicy(who, id)
  return id
}

/** A one-page PDF whose text makes its bytes unique to the call. */
async function onePagePdf(text = `Document ${randomUUID()}`): Promise<Buffer> {
  const { PDFDocument } = await import('pdf-lib')
  const doc = await PDFDocument.create()
  doc.addPage([300, 300]).drawText(text)
  return Buffer.from(await doc.save())
}
const dealDoc = async (deal: string) =>
  (await t.owner.query<{ id: string }>("SELECT id FROM stored_file WHERE owner_id = $1 AND scope = 'deal_shared' AND removed_at IS NULL", [deal])).rows[0]!.id

/** R-PIP-06: the lead confirms the operator's text on whom to invite, as shown. */
async function confirmPolicy(who: Client, deal: string) {
  const p = (await inject('GET', `/api/deals/${deal}/invitee-policy`, who)).json()
  if (p.confirmed) return
  const r = await inject('POST', `/api/deals/${deal}/invitee-policy`, who, { version: p.text.version, sha256: p.text.sha256 })
  expect(r.statusCode, r.body).toBe(200)
}

interface LinkView {
  id: string
  kind: string
  carry_bps: number
  is_default: boolean
}
const links = async (deal: string, who = lead) => (await inject('GET', `/api/deals/${deal}/links`, who)).json().links as LinkView[]
const urlOf = async (deal: string, link: string, who = lead) => (await inject('GET', `/api/deals/${deal}/links/${link}/url`, who)).json().url as string
const tokenOf = (url: string) => new URL(url, 'http://x').searchParams.get('token')!
/** Codex r5 T10: a connection's backend, to wait on it alone. */
const pidOf = async (c: pg.ClientBase) => (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
/** Codex r5 T10: true once some request waits on `holder` itself (`pg_blocking_pids`), not on any lock at all. */
const blockedOn = async (holder: number) =>
  (await t.owner.query<{ b: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))) AS b', [holder])).rows[0]!.b

/** Opens a link in a fresh browser; returns the invitation cookie. */
async function open(token: string): Promise<string> {
  const r = await inject('POST', '/api/invite/open', undefined, { token })
  expect(r.statusCode, r.body).toBe(200)
  return `bulma_invite=${r.cookies.find((c) => c.name === 'bulma_invite')!.value}`
}

/** A qualified investor with a passed entity, invited to the deal through its default link. */
async function investor(deal: string, o: { link?: string; leader?: Client; qualify?: (u: Client) => Promise<void>; byAddress?: boolean } = {}) {
  const ls = await links(deal, o.leader)
  const link = o.link ?? ls.find((l) => l.is_default && l.carry_bps === 2000)!.id
  let cookie: string
  let email = unique('inv')
  if (o.byAddress) {
    // a link that keeps terms only (no open links, e.g. under COBS): a targeted invitation to the address
    email = unique('target')
    expect((await inject('POST', `/api/deals/${deal}/targeted`, o.leader ?? lead, { email, link_id: link })).statusCode).toBe(200)
    cookie = await open(/token=([\w-]+)/.exec((await mailTo(email))[0]!.body)![1]!)
  } else cookie = await open(tokenOf(await urlOf(deal, link, o.leader)))
  const u = await person(email, cookie)
  const acc = await inject('POST', '/api/invite/accept', u, {})
  expect(acc.json().results).toEqual([{ deal_code: expect.any(String), result: 'invited' }])
  await (o.qualify ?? qualify)(u)
  const entity = await newEntity(u)
  await passKyc(entity)
  return { u, entity }
}

/** As the screen does: quote, then commit what was shown. A quote that is refused is sent on as it is, to see the refusal. */
async function commit(u: Client, deal: string, entity: string, amount: string, extra: Record<string, unknown> = {}) {
  const q = /^\d+$/.test(amount) ? (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: amount })).json() : {}
  return inject('POST', `/api/my/deals/${deal}/commit`, u, {
    entity_id: entity,
    commitment_minor: amount,
    quoted_due_minor: q.due_minor,
    terms_link_id: q.terms_link_id,
    ...extra,
  })
}
/** A changed commitment, quoted first. */
async function change(u: Client, deal: string, p: string, amount: string) {
  const q = (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: amount })).json()
  return inject('PUT', `/api/my/participations/${p}/commitment`, u, { commitment_minor: amount, quoted_due_minor: q.due_minor ?? '1' })
}
const pid = async (u: Client, deal: string) => (await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0].id as string
async function sign(u: Client, p: string) {
  const sheet = (await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json()
  return inject('POST', `/api/my/participations/${p}/sign`, u, { agree: true, signed_name: seedName, document_sha256: sheet.document_sha256 })
}
const instructions = (u: Client, p: string) => inject('GET', `/api/my/participations/${p}/instructions`, u)
const mailTo = async (to: string) =>
  (
    await t.owner.query<{ subject: string; body: string }>('SELECT subject, body FROM sandbox_outbox WHERE lower(to_address) = lower($1) ORDER BY created_at', [
      to,
    ])
  ).rows
const count = async (sql: string, args: unknown[] = []) => Number((await t.owner.query<{ n: string }>(sql, args)).rows[0]!.n)
/** Decision R22: one controller of the company, passed, and the list confirmed, as a reviewer would leave it (the flow is TC-INV-05's). */
async function passControllers(deal: string) {
  const row = (await t.owner.query<{ investee: string; lead: string }>('SELECT i.id AS investee, d.lead_user AS lead FROM investee i JOIN deal d ON d.id = i.deal_id WHERE d.id = $1', [deal])).rows[0]!
  const id = randomUUID()
  await t.owner.query(
    "INSERT INTO investee_controller (id, investee_id, name, email, kind, ownership_bps, status, decided_by, decided_at, expires_on, added_by) VALUES ($1, $2, 'Cora Control', $3, 'controller', 0, 'approved', $4, now(), '2099-12-31', $4)",
    [id, row.investee, `cora.${id.slice(0, 8)}@example.test`, row.lead],
  )
  const list = (await t.owner.query<{ id: string; name: string; email: string; kind: 'owner' | 'controller'; ownership_bps: number }>('SELECT id, name, email, kind, ownership_bps FROM investee_controller WHERE investee_id = $1 AND removed_at IS NULL', [row.investee])).rows
  const sha = controllerListHash(list.map((r) => ({ id: r.id, name: r.name, email: r.email, kind: r.kind, ownershipBps: r.ownership_bps })))
  await t.owner.query('INSERT INTO controller_list_review (investee_id, list_sha256, confirmed_by) VALUES ($1, $2, $3) ON CONFLICT (investee_id) DO UPDATE SET list_sha256 = $2', [row.investee, sha, row.lead])
}

/** Words from the deal that must never appear before the gate (TC-GATE-01, E2E-03). */
const SEEDS = ['Seedling', 'Sam Founder', '300,000', '30000000', '500000000', 'Cara']
const holdsNoSeed = (body: string) => SEEDS.every((s) => !body.includes(s))

let admin: Client
let reviewer: Client
let reviewer2: Client
let lead: Client

type Reply = Awaited<ReturnType<FastifyInstance['inject']>>
interface D5Person { u: Client; p: string; entity: string; due: string }
/** The D5 block's ways to a deal at each step, for the retention tests further down (filled in when that block is collected). */
const d5 = {} as {
  pricedClosing: (amounts: string[]) => Promise<{ deal: string; people: D5Person[] }>
  confirmed: (deal: string) => Promise<unknown>
  settledDeal: (amounts?: string[]) => Promise<{ deal: string; people: D5Person[] }>
  sendDocs: (deal: string) => Promise<Reply>
  closeDeal: (deal: string) => Promise<Reply>
  addTax: (p: string) => Promise<Reply>
  addAgreement: (deal: string) => Promise<Reply>
  approvedSheet: (amounts?: string[]) => Promise<{ deal: string; people: D5Person[] }>
  payout: (deal: string, amount: string, who?: Client, b?: object) => Promise<Reply>
  returnedIt: (deal: string) => Promise<Reply>
  returnOne: (deal: string, payout: string, amount: string, who?: Client, b?: object) => Promise<Reply>
  prepareNow: (deal: string) => Promise<Reply>
  wireOf: (deal: string) => Promise<string>
  acceptIt: (deal: string) => Promise<Reply>
}

beforeAll(async () => {
  t = await createTestDb()
  app = await buildServer({ db: t.app, k: t.keyring, secureCookies: false, now: () => clock })
  await bootstrapAdmin(t.app, t.keyring, 'first@example.test', PW)
  await t.owner.query('UPDATE user_account SET must_change_password = false')
  const e = t.keyring.encrypt(MFA)
  await t.owner.query(
    "UPDATE user_account SET mfa_secret = $1, mfa_key_id = $2, mfa_wrapped_key = $3, mfa_enabled_at = now() WHERE email = 'first@example.test'",
    [e.ciphertext, e.keyId, e.wrappedDek],
  )
  admin = await login('first@example.test')
  reviewer = await staff('reviewer@example.test', ['reviewer'])
  reviewer2 = await staff('reviewer2@example.test', ['reviewer'])
  lead = await person('lead@example.test')
  await t.owner.query(
    'INSERT INTO fee_config (id, version, rate_bps, min_minor, max_minor, surcharge_threshold_minor, surcharge_bps, changed_by) SELECT $1, 101, 250, 400000, 2000000, 500000000, 10, id FROM user_account LIMIT 1',
    [randomUUID()],
  )
})
afterAll(async () => {
  await app?.close()
  await t?.drop()
})

// first in the file on purpose: the operator has saved no settings yet, so the active pack's defaults are the settings, and
// the settings table only ever takes new rows (Codex round 4)
describe('before any settings are saved', () => {
  it('TC-CMP-03 a pack whose defaults turn open links off applies at once, and an open link lets nobody new in', async () => {
    const deal = await liveDeal(lead)
    const open1 = (await links(deal)).find((l) => l.kind === 'open' && l.carry_bps === 2000)!
    const token = tokenOf(await urlOf(deal, open1.id))
    const cookie = await open(token)
    const { insertPack } = await import('../store/packs.ts')
    const before = (await t.owner.query<{ active_pack_id: string }>('SELECT active_pack_id FROM instance_profile')).rows[0]!.active_pack_id
    const content = (
      await t.owner.query<{ content: Record<string, unknown> & { version: number; policy_defaults: Record<string, boolean> } }>(
        'SELECT content FROM regime_pack WHERE id = $1',
        [before],
      )
    ).rows[0]!.content
    const strict = await tx(t.app, (c) =>
      insertPack(c, { ...content, version: content.version + 200 + n, policy_defaults: { ...content.policy_defaults, generic_links: false } } as never, {
        builtIn: false,
        by: null,
      }),
    )
    try {
      const asked = await inject('POST', '/api/requests/pack-activate', admin, { pack_id: strict })
      expect(asked.statusCode, asked.body).toBe(200)
      const reqId = asked.json().request_id ?? asked.json().requestId ?? asked.json().id
      expect((await inject('POST', `/api/requests/${reqId}/approve`, admin, {})).statusCode).toBe(200)
      expect((await t.owner.query('SELECT disabled_at FROM invite_link WHERE id = $1', [open1.id])).rows[0].disabled_at).not.toBeNull()
      const u = await person(unique('lateopen'), cookie)
      expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).not.toBe('invited')
    } finally {
      await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [before])
    }
  })
})

describe('links', () => {
  it('TC-LNK-11 launch makes two default links: no carry and the default carry, neither with a fee', async () => {
    const deal = await liveDeal(lead)
    const ls = await links(deal)
    expect(ls.map((l) => [l.carry_bps, l.kind, l.is_default]).sort()).toEqual([
      [0, 'open', true],
      [2000, 'open', true],
    ])
  })

  it('TC-LNK-01 / TC-LNK-02 only a live deal makes links; the URL can be found again; no token is stored in clear; the 501st is refused', async () => {
    const deal = await liveDeal(lead)
    const made = await inject('POST', `/api/deals/${deal}/links`, lead, {
      kind: 'open',
      label: 'Angels',
      carry_bps: 1500,
      fee: { kind: 'none' },
      reason: 'Early backers',
      confirm: true,
    })
    expect(made.statusCode, made.body).toBe(200)
    const url = made.json().url as string
    expect(await urlOf(deal, made.json().id)).toBe(url)
    expect(await count('SELECT count(*) AS n FROM invite_link WHERE token_hmac = $1', [tokenOf(url)])).toBe(0)
    expect(JSON.stringify((await t.owner.query('SELECT * FROM invite_link WHERE id = $1', [made.json().id])).rows)).not.toContain(tokenOf(url))
    // unconfirmed terms are not saved (R-LNK-02)
    expect((await inject('POST', `/api/deals/${deal}/links`, lead, { kind: 'open', carry_bps: 1500, fee: { kind: 'none' }, reason: 'x' })).statusCode).toBe(400)
    await t.owner.query(
      "INSERT INTO invite_link (id, deal_id, kind, carry_bps, fee_kind) SELECT gen_random_uuid(), $1, 'terms_only', 2000, 'none' FROM generate_series(1, 496)",
      [deal],
    )
    const at500 = await inject('POST', `/api/deals/${deal}/links`, lead, { kind: 'terms_only', carry_bps: 2000, fee: { kind: 'none' }, confirm: true })
    expect(at500.statusCode, at500.body).toBe(200)
    expect(
      (await inject('POST', `/api/deals/${deal}/links`, lead, { kind: 'terms_only', carry_bps: 2000, fee: { kind: 'none' }, confirm: true })).json().error,
    ).toMatch(/500/)
    expect((await inject('POST', `/api/deals/${deal}/links/${at500.json().id}/disable`, lead, {})).statusCode).toBe(200)
    expect(
      (await inject('POST', `/api/deals/${deal}/links`, lead, { kind: 'terms_only', carry_bps: 2000, fee: { kind: 'none' }, confirm: true })).statusCode,
    ).toBe(200)
  })

  it('TC-LNK-03 the database refuses any change to a link’s terms', async () => {
    const deal = await liveDeal(lead)
    const l = (await links(deal))[0]!
    await expect(t.owner.query('UPDATE invite_link SET carry_bps = 1 WHERE id = $1', [l.id])).rejects.toThrow(/cannot change/)
    await expect(t.owner.query('DELETE FROM invite_link WHERE id = $1', [l.id])).rejects.toThrow(/never deleted/)
    await t.owner.query("UPDATE invite_link SET label = 'renamed' WHERE id = $1", [l.id])
  })

  it('TC-FEE-07 the operator fee limit applies to new links', async () => {
    const deal = await liveDeal(lead)
    const over = await inject('POST', `/api/deals/${deal}/links`, lead, {
      kind: 'open',
      carry_bps: 2000,
      fee: { kind: 'percent', bps: 2501, mode: 'on_top' },
      reason: 'x',
      confirm: true,
    })
    expect(over.json().error).toMatch(/25.00%/)
  })
})

describe('opening and accepting', () => {
  it('TC-GATE-01 / E2E-03 before the gate nothing about the deal is returned, and the pages ask not to be indexed', async () => {
    const deal = await liveDeal(lead)
    const url = await urlOf(deal, (await links(deal))[0]!.id)
    const r = await inject('POST', '/api/invite/open', undefined, { token: tokenOf(url) })
    expect(r.statusCode).toBe(200)
    expect(holdsNoSeed(r.body)).toBe(true)
    expect(r.headers['referrer-policy']).toBe('no-referrer')
    const cookie = `bulma_invite=${r.cookies.find((c) => c.name === 'bulma_invite')!.value}`
    const pending = await inject('GET', '/api/invite/pending', undefined, undefined, cookie)
    expect(pending.headers['x-robots-tag']).toBe('noindex')
    expect(pending.json()).toEqual({ pending: true, deal_code: expect.stringMatching(/^[A-Z2-9]{6}$/) })
    const u = await person(unique('gate'), cookie)
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).toBe('invited')
    // invited but not qualified: the deal is not shown, and the list row is neutral
    const page = await inject('GET', `/api/my/deals/${deal}`, u)
    expect(page.statusCode).toBe(404)
    expect(holdsNoSeed(page.body)).toBe(true)
    const list = await inject('GET', '/api/my/deals', u)
    expect(holdsNoSeed(list.body)).toBe(true)
    expect(list.json().deals[0]).toMatchObject({ visible: false, name: null, company: null })
    // a bad token answers the same way as a disabled link
    expect((await inject('POST', '/api/invite/open', undefined, { token: 'x'.repeat(43) })).statusCode).toBe(404)
  })

  it('TC-LNK-10 a new user who opened the link keeps it after verifying on another device', async () => {
    const deal = await liveDeal(lead)
    const cookie = await open(tokenOf(await urlOf(deal, (await links(deal))[0]!.id)))
    const u = await person(unique('device'), cookie)
    // signed in without the cookie: the invitation was attached to the account at sign-up
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).toBe('invited')
    expect(await count("SELECT count(*) AS n FROM deal_invitation WHERE user_id = $1 AND state = 'active'", [u.id])).toBe(1)
  })

  it('TC-LNK-05 / TC-LNK-11 someone invited who opens a second link keeps their terms and the lead is told', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    const other = (await links(deal)).find((l) => l.carry_bps === 0)!
    const before = (await mailTo(lead.email)).length
    const cookie = await open(tokenOf(await urlOf(deal, other.id)))
    const r = await inject('POST', '/api/invite/accept', { ...u, cookie: `${u.cookie}; ${cookie}` }, {})
    expect(r.json().results[0].result).toBe('already_invited')
    const inv = (
      await t.owner.query<{ carry_bps: number }>('SELECT l.carry_bps FROM deal_invitation i JOIN invite_link l ON l.id = i.invite_link WHERE i.user_id = $1', [
        u.id,
      ])
    ).rows
    expect(inv).toEqual([{ carry_bps: 2000 }])
    expect((await mailTo(lead.email)).length).toBe(before + 1)
    const first = (await t.owner.query('SELECT second_link_seen_at FROM deal_invitation WHERE user_id = $1', [u.id])).rows[0].second_link_seen_at
    // the same second link opened again: still answered, the lead told again, the first time kept (Codex round 10)
    const again = await inject('POST', '/api/invite/accept', { ...u, cookie: `${u.cookie}; ${await open(tokenOf(await urlOf(deal, other.id)))}` }, {})
    expect(again.json().results[0].result).toBe('already_invited')
    expect((await mailTo(lead.email)).length).toBe(before + 2)
    expect((await t.owner.query('SELECT second_link_seen_at FROM deal_invitation WHERE user_id = $1', [u.id])).rows[0].second_link_seen_at).toEqual(first)
  })

  it('TC-LNK-04 / TC-LNK-07 / TC-LNK-10 a targeted invitation: no deal content in the mail; the wrong address is refused; a used one cannot be reused', async () => {
    const deal = await liveDeal(lead)
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    const email = unique('target')
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email, link_id: link.id })).statusCode).toBe(200)
    const mail = (await mailTo(email))[0]!
    expect(holdsNoSeed(mail.subject + mail.body)).toBe(true)
    const token = /token=([\w-]+)/.exec(mail.body)![1]!
    // forwarded to someone else with a verified account: refused
    const other = await person(unique('forward'), await open(token))
    expect((await inject('POST', '/api/invite/accept', other, {})).json().results[0].result).toBe('wrong_address')
    // the right person, signing up afterwards: accepted
    const right = await person(email, await open(token))
    expect((await inject('POST', '/api/invite/accept', right, {})).json().results[0].result).toBe('invited')
    expect((await inject('POST', '/api/invite/open', undefined, { token })).statusCode).toBe(404)
  })

  it('TC-LNK-10 turning a link off: unbound cannot open, bound and uncommitted are withdrawn, committed are unaffected', async () => {
    const deal = await liveDeal(lead)
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    const token = tokenOf(await urlOf(deal, link.id))
    const a = await investor(deal)
    const b = await investor(deal)
    expect((await commit(b.u, deal, b.entity, '1000000')).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/links/${link.id}/disable`, lead, {})).json().revoked).toBe(1)
    expect((await inject('POST', '/api/invite/open', undefined, { token })).statusCode).toBe(404)
    expect((await inject('GET', `/api/my/deals/${deal}`, a.u)).statusCode).toBe(404)
    expect((await inject('GET', `/api/my/deals/${deal}`, b.u)).statusCode).toBe(200)
  })
})

describe('the deal page and committing', () => {
  it('TC-PAGE-01 / TC-PAGE-04 the warning comes first; key terms with all fees; the share price is not shown; each view is logged', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    const r = await inject('GET', `/api/my/deals/${deal}`, u)
    expect(r.statusCode, r.body).toBe(200)
    expect(Object.keys(r.json())[0]).toBe('warning')
    const k = r.json().key_terms
    expect(k).toMatchObject({
      carry: '20.00%',
      lead_fee: 'No fee',
      platform_fee: { rate: '2.50%', min: '£4,000.00', max: '£20,000.00', payer: 'investors' },
      target_close: '2027-01-31',
    })
    expect(JSON.stringify(r.json())).not.toContain('15000')
    expect(r.json().deal_code).toMatch(/^[A-Z2-9]{6}$/)
    expect(await count('SELECT count(*) AS n FROM deal_view WHERE deal_id = $1 AND user_id = $2', [deal, u.id])).toBe(1)
  })

  it('TC-CMT-05 / TC-LNK-12 the quote adds up to the amount to pay, under FPO as a total commitment; estimates are labelled', async () => {
    const deal = await liveDeal(lead)
    const fee = await inject('POST', `/api/deals/${deal}/links`, lead, {
      kind: 'open',
      carry_bps: 2000,
      fee: { kind: 'percent', bps: 400, mode: 'on_top' },
      reason: 'Arranging fee',
      confirm: true,
    })
    const { u } = await investor(deal, { link: fee.json().id })
    const q = (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: '1000000' })).json()
    expect(q.lines).toEqual([
      { key: 'investment_part', label: expect.any(String), minor: '1000000' },
      { key: 'lead_fee', label: 'Lead fee', minor: '40000' },
      { key: 'total_commitment', label: 'Total commitment: the amount to pay', minor: '1040000' },
    ])
    expect(q.due_minor).toBe('1040000')
    // C-FEE-3 at the target: £7,500 over £300,000, so £250 on £10,000
    expect(q.expected_minor).toBe('975000')
    expect(q.least_minor).toBe('599999')
    expect(q.estimate_label).toMatch(/Estimate/)
    expect(q.oversubscription).toMatch(/scaled back/)
    expect(q.fixed_total).toMatch(/total you commit/)
  })

  it('TC-CMT-02 / TC-FEE-08 below the minimum, zero and too large are refused; eligibility is checked again', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    expect((await commit(u, deal, entity, '99999')).json().error).toMatch(/minimum/)
    expect((await commit(u, deal, entity, '0')).statusCode).toBe(400)
    expect((await commit(u, deal, entity, '100000000001')).json().error).toMatch(/largest/)
    // a statement that has run out stops the commitment
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])
    expect((await commit(u, deal, entity, '100000')).statusCode).toBe(409)
  })

  it('TC-LNK-06 / TC-LNK-07 / TC-CMT-07 the first commitment freezes the terms; a second entity uses them with its own reference; the same entity twice is refused', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    expect((await commit(u, deal, entity, '1000000')).statusCode).toBe(200)
    expect((await commit(u, deal, entity, '1000000')).json().error).toMatch(/already committed/)
    const second = await newEntity(u, 'Fay Fictional Two')
    expect((await commit(u, deal, second, '500000')).statusCode).toBe(200)
    const rows = (
      await t.owner.query<{ reference: string; invitation_id: string }>(
        'SELECT reference, invitation_id FROM participation WHERE user_id = $1 ORDER BY join_seq',
        [u.id],
      )
    ).rows
    expect(rows).toHaveLength(2)
    expect(rows[0]!.invitation_id).toBe(rows[1]!.invitation_id)
    expect(rows[0]!.reference).not.toBe(rows[1]!.reference)
    for (const r of rows) expect(r.reference).toMatch(/^BU-[A-HJKMNP-Z2-9]{6}$/)
    const inv = (
      await t.owner.query<{ id: string; terms_snapshot: { carry_bps: number } }>('SELECT id, terms_snapshot FROM deal_invitation WHERE user_id = $1', [u.id])
    ).rows[0]!
    expect(inv.terms_snapshot.carry_bps).toBe(2000)
    const other = (await links(deal)).find((l) => l.carry_bps === 0)!
    expect((await inject('POST', `/api/deals/${deal}/invitations/${inv.id}/link`, lead, { link_id: other.id })).json().error).toMatch(/committed/)
    // and the database refuses it too (R-LNK-05)
    await expect(t.app.query('UPDATE deal_invitation SET terms_snapshot = \'{"carry_bps": 0}\' WHERE id = $1', [inv.id])).rejects.toThrow(/frozen/)
    await expect(t.app.query('UPDATE deal_invitation SET invite_link = $2 WHERE id = $1', [inv.id, other.id])).rejects.toThrow(/frozen/)
  })

  it('TC-CMT-01 not investing moves the deal to the not-investing list', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    expect((await inject('POST', `/api/my/deals/${deal}/pass`, u, {})).statusCode).toBe(200)
    expect((await inject('GET', '/api/my/deals', u)).json().deals[0].kind).toBe('not_investing')
    expect((await inject('GET', `/api/my/deals/${deal}`, u)).statusCode).toBe(404)
  })

  it('TC-CMT-06 a commitment changes only while live; after money it only goes up', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    expect((await change(u, deal, p, '800000')).json().changed).toBe(true)
    await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: '100000',
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect((await change(u, deal, p, '700000')).json().error).toMatch(/only go up/)
    expect((await change(u, deal, p, '900000')).json().changed).toBe(true)
  })
})

describe('signing and paying', () => {
  async function signedAndIssued() {
    const deal = await liveDeal(lead)
    const fee = await inject('POST', `/api/deals/${deal}/links`, lead, {
      kind: 'open',
      carry_bps: 2000,
      fee: { kind: 'percent', bps: 400, mode: 'on_top' },
      reason: 'Arranging fee',
      confirm: true,
    })
    const inv = await investor(deal, { link: fee.json().id })
    expect((await commit(inv.u, deal, inv.entity, '1500000')).statusCode).toBe(200)
    const p = await pid(inv.u, deal)
    expect((await sign(inv.u, p)).statusCode).toBe(200)
    const r = await instructions(inv.u, p)
    expect(r.statusCode, r.body).toBe(200)
    return { deal, p, ...inv, page: r.json() }
  }

  it('TC-SIG-01 / TC-SIG-02 / TC-SIG-03 signing waits for KYC; the sheet carries this investor’s figures; the evidence is kept; a changed document is refused', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    const fresh = await newEntity(u, 'No Kyc Yet')
    expect((await commit(u, deal, fresh, '1000000')).statusCode).toBe(200)
    const p = await pid(u, deal)
    const sheet = (await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json()
    expect(sheet.can_sign).toBe(false)
    expect(sheet.document).toContain('£10,000.00')
    expect(sheet.document).toContain('No Kyc Yet')
    expect((await sign(u, p)).statusCode).toBe(409)
    await passKyc(fresh)
    expect(
      (await inject('POST', `/api/my/participations/${p}/sign`, u, { agree: true, signed_name: 'Fay Fictional', document_sha256: 'a'.repeat(64) })).json()
        .error,
    ).toMatch(/changed/)
    expect((await sign(u, p)).statusCode).toBe(200)
    const ev = (
      await t.owner.query(
        'SELECT document_sha256, template_id, signed_name, ip, auth_method, signed_at, entity_version FROM signature_record WHERE participation_id = $1',
        [p],
      )
    ).rows[0]
    expect(ev).toMatchObject({ signed_name: 'Fay Fictional', auth_method: 'password', entity_version: 1 })
    expect(ev.ip).toBeTruthy()
  })

  it('TC-SIG-04 a deed is not click-signed', async () => {
    await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deed for {investor_name}, amount {amount_to_pay}.', needs_deed: true })
    try {
      const deal = await liveDeal(lead)
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      expect((await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json()).toMatchObject({ needs_deed: true, can_sign: false })
      expect((await sign(u, p)).json().error).toMatch(/outside/)
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).statusCode).toBe(200)
    } finally {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {amount_to_pay}, reference {reference}.',
        needs_deed: false,
      })
    }
  })

  it('TC-PAY-01 / TC-PAY-07 the amount still to pay is the largest figure; reference, account, your-money panel and reminders; no money is held', async () => {
    const { page } = await signedAndIssued()
    expect(page.still_to_pay_minor).toBe('1560000')
    expect(page.due_minor).toBe('1560000')
    expect(page.reference).toMatch(/^BU-/)
    expect(page.account.fictional).toBe(true)
    expect(page.your_money.operator_statement).toMatch(/not checked/)
    expect(page.no_money_held).toMatch(/does not receive money/)
    expect(page.reminders.join(' ')).toMatch(/saved/)
    expect(page.reminders.join(' ')).toMatch(/Cryptocurrency/)
    expect(Object.keys(page).indexOf('your_money')).toBeLessThan(Object.keys(page).indexOf('breakdown'))
  })

  it('TC-PAY-01 D £15,600 and N £10,400: still to pay £5,200', async () => {
    const { u, p } = await signedAndIssued()
    await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: '1040000',
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect((await instructions(u, p)).json().still_to_pay_minor).toBe('520000')
  })

  it('TC-PAY-02 the PDF carries the warning first and a verify link; a larger commitment voids it, and both report it invalid', async () => {
    const { deal, u, p, page } = await signedAndIssued()
    const pdf = await inject('GET', `/api/my/participations/${p}/instructions.pdf`, u)
    expect(pdf.headers['content-type']).toBe('application/pdf')
    const text = await pdfText(pdf.rawPayload)
    expect(text.join(' ')).toContain('PLACEHOLDER')
    expect(text.join(' ')).toContain('£15,600.00')
    expect(text.join(' ')).toContain('verify-instruction')
    expect(text.join(' ')).toContain('Before paying, check that these details are still valid.')
    const token = new URL(page.verify_url, 'http://x').searchParams.get('token')!
    expect((await inject('GET', `/api/instructions/verify?token=${token}`)).json().valid).toBe(true)
    expect((await change(u, deal, p, '1600000')).statusCode).toBe(200)
    expect((await inject('GET', `/api/instructions/verify?token=${token}`)).json().valid).toBe(false)
    expect((await mailTo(u.email)).at(-1)!.subject).toMatch(/no longer valid/)
    // the new amount needs a new signature, then a new issue
    expect((await instructions(u, p)).statusCode).toBe(409)
    await sign(u, p)
    expect((await instructions(u, p)).json().due_minor).toBe('1664000')
  })

  it('TC-PAY-03 "I have paid" tells the lead and is not a receipt', async () => {
    const { u, p } = await signedAndIssued()
    expect((await inject('POST', `/api/my/participations/${p}/paid`, u, {})).statusCode).toBe(200)
    expect(await count('SELECT count(*) AS n FROM receipt WHERE participation_id = $1', [p])).toBe(0)
    expect((await mailTo(lead.email)).at(-1)!.body).toMatch(/not a receipt/)
  })

  it('TC-PAY-06 / TC-STAT-04 the lead cannot record money; a reviewer can, with a payer, once per payment; reversal moves the status back and is audited', async () => {
    const { deal, u, p } = await signedAndIssued()
    const body = { amount_minor: '1560000', received_on: '2026-11-10', payer_name: 'Fay Fictional', payer_account: '12345678' }
    expect((await inject('POST', `/api/review/participations/${p}/receipts`, lead, body)).statusCode).toBe(403)
    expect((await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, { ...body, payer_name: '' })).statusCode).toBe(400)
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, body)
    expect(r.json().payer_mismatch).toBe(false)
    const status = async () => (await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0].status
    expect(await status()).toBe('funded')
    expect((await inject('POST', `/api/review/receipts/${r.json().id}/reverse`, reviewer, { reason: 'Bank recalled it' })).statusCode).toBe(200)
    expect(await status()).toBe('to_pay')
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'receipt.reversed' AND entity_id = $1", [r.json().id])).toBe(1)
    // the app role cannot bring the receipt back, nor rewrite why it was reversed
    await expect(t.app.query('UPDATE receipt SET reversed_at = NULL, reversed_by = NULL, reverse_reason = NULL WHERE id = $1', [r.json().id])).rejects.toThrow(/stays reversed/)
    await expect(t.app.query("UPDATE receipt SET reverse_reason = 'other' WHERE id = $1", [r.json().id])).rejects.toThrow(/stays reversed/)
  })

  it('TC-ENT-05 a payer that does not match is listed for checking; "unknown" is allowed and listed', async () => {
    const { p } = await signedAndIssued()
    expect(
      (
        await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
          amount_minor: '100',
          received_on: '2026-11-10',
          payer_name: 'Someone Else',
          payer_account: '1',
        })
      ).json().payer_mismatch,
    ).toBe(true)
    expect(
      (
        await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
          amount_minor: '100',
          received_on: '2026-11-10',
          payer_name: 'unknown',
          payer_account: 'unknown',
        })
      ).json().payer_mismatch,
    ).toBe(true)
  })

  it('TC-SIG-06 / TC-GATE-03 after the statement runs out: the signed document and the issued instruction are still there; nothing new is', async () => {
    const { deal, u, p } = await signedAndIssued()
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])
    const signed = await inject('GET', `/api/my/participations/${p}/signed`, u)
    expect(signed.statusCode).toBe(200)
    expect(signed.headers['content-type']).toBe('application/pdf')
    expect((await instructions(u, p)).statusCode).toBe(200)
    expect((await inject('GET', `/api/my/deals/${deal}`, u)).statusCode).toBe(404)
    expect((await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).statusCode).toBe(409)
  })

  it('TC-GATE-07 a KYC rejection: the invitation stays and another entity commits on the same terms', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    const a = await newEntity(u, 'Entity A')
    const b = await newEntity(u, 'Entity B')
    await commit(u, deal, a, '1000000')
    await commit(u, deal, b, '1000000')
    // A withdraws (D4's route; set directly here), then B is rejected
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = now() WHERE entity_id = $1", [a])
    // a case waiting for a reviewer, put straight in the table: D1 tests how one gets there
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, b])
    const decided = await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })
    expect(decided.statusCode, decided.body).toBe(200)
    expect((await t.owner.query('SELECT outcome FROM participation WHERE entity_id = $1', [b])).rows[0].outcome).toBe('rejected_kyc')
    expect((await inject('GET', `/api/my/deals/${deal}`, u)).statusCode).toBe(200)
    const cEnt = await newEntity(u, 'Entity C')
    expect((await commit(u, deal, cEnt, '1000000')).statusCode).toBe(200)
    const terms = (await t.owner.query<{ n: string }>('SELECT count(DISTINCT invitation_id)::text AS n FROM participation WHERE user_id = $1', [u.id])).rows[0]!
      .n
    expect(terms).toBe('1')
  })

  it('TC-ENT-01 signed with A, A changes and passes again: instructions and signing stay blocked by the identity review', async () => {
    const { u, p, entity } = await signedAndIssued()
    const r = await inject('PUT', `/api/entities/${entity}`, u, {
      fields: { full_name: 'Fay Renamed', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
      parties: [],
    })
    expect(r.statusCode, r.body).toBe(200)
    await passKyc(entity)
    expect((await t.owner.query('SELECT identity_review FROM participation WHERE id = $1', [p])).rows[0].identity_review).toBe('pending')
    expect(await count('SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL', [p])).toBe(0)
    expect((await instructions(u, p)).statusCode).toBe(409)
  })
})

describe('holds', () => {
  it('TC-CMP-01 a reviewer pauses alone; everything new stops; the issued instruction says do not pay; mail only to those still owing; someone else releases', async () => {
    const deal = await liveDeal(lead)
    const owes = await investor(deal)
    await commit(owes.u, deal, owes.entity, '1000000')
    const p = await pid(owes.u, deal)
    await sign(owes.u, p)
    const page = (await instructions(owes.u, p)).json()
    const fresh = await investor(deal)
    // signed, but no instruction issued before the hold
    const signedOnly = await investor(deal)
    await commit(signedOnly.u, deal, signedOnly.entity, '1000000')
    const sp = await pid(signedOnly.u, deal)
    await sign(signedOnly.u, sp)
    const hold = await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Checking the company' })
    expect(hold.statusCode, hold.body).toBe(200)
    expect((await inject('GET', `/api/my/deals/${deal}`, fresh.u)).statusCode).toBe(404)
    expect((await commit(fresh.u, deal, fresh.entity, '1000000')).statusCode).toBe(409)
    const firstIssue = await instructions(signedOnly.u, sp)
    expect(firstIssue.statusCode).toBe(200)
    expect(firstIssue.json()).toMatchObject({ held: true })
    expect(await count('SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1', [sp])).toBe(0)
    const held = (await instructions(owes.u, p)).json()
    expect(held).toMatchObject({ held: true })
    expect(JSON.stringify(held)).not.toContain('Checking')
    const token = new URL(page.verify_url, 'http://x').searchParams.get('token')!
    expect((await inject('GET', `/api/instructions/verify?token=${token}`)).json()).toMatchObject({ valid: false, held: true })
    expect((await mailTo(owes.u.email)).at(-1)!.subject).toMatch(/do not send money/i)
    expect((await mailTo(fresh.u.email)).some((m) => /do not send money/i.test(m.subject))).toBe(false)
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: unique('x'), link_id: (await links(deal))[0]!.id })).json().error).toMatch(
      /paused/,
    )
    // receipts go on
    expect(
      (
        await inject('POST', `/api/review/participations/${p}/receipts`, reviewer2, {
          amount_minor: '100',
          received_on: '2026-11-10',
          payer_name: 'Fay Fictional',
          payer_account: '1',
        })
      ).statusCode,
    ).toBe(200)
    const id = (await inject('GET', '/api/holds', reviewer)).json().holds.find((h: { target_id: string }) => h.target_id === deal).id
    expect((await inject('POST', `/api/holds/${id}/release`, reviewer, {})).json().error).toMatch(/Someone else/)
    expect((await inject('POST', `/api/holds/${id}/release`, reviewer2, {})).statusCode).toBe(200)
    expect((await inject('GET', `/api/instructions/verify?token=${token}`)).json().valid).toBe(true)
    expect(await (await import('./d3Core.ts')).dealById(t.owner, deal).then((d) => d!.state)).toBe('live')
  })
})

describe('expected investors', () => {
  it('TC-PIP-01 paste with line numbers for bad rows, duplicates flagged, and the 500-row limit', async () => {
    const deal = await liveDeal(lead)
    const bad = await inject('POST', `/api/deals/${deal}/pipeline`, lead, {
      text: 'name,email,expected\nAnn,ann@example.test,£10,000\nBob,not-an-email,5000\n',
    })
    expect(bad.json().errors).toEqual([{ line: 3, message: 'Give a valid email address.' }])
    expect(bad.json().added).toBe(0)
    const ok = await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: 'Ann\tann@example.test\t10000\tdefault\nAnn Two\tANN@example.test\t\t\n' })
    expect(ok.json()).toMatchObject({ added: 2, duplicates: ['ann@example.test'] })
    const many = Array.from({ length: 498 }, (_, i) => `P${i},p${i}@example.test,100`).join('\n')
    expect((await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: many })).json().added).toBe(498)
    expect((await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: 'Q,q@example.test,1' })).json().errors[0].message).toMatch(/500/)
    const csv = await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: '=cmd,eq@example.test,1' })
    expect(csv.json().errors[0].message).toMatch(/500/)
  })

  it('TC-PIP-01 a list as long as an export can be, with 2,000-character notes, is read in one go (Codex round 10)', async () => {
    const deal = await liveDeal(lead)
    const note = 'n'.repeat(2000)
    const text = Array.from({ length: 300 }, (_, i) => `Ann ${i},${unique('long')},100,friends,${note}`).join('\n')
    expect(text.length).toBeGreaterThan(600_000)
    const r = await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text, dry_run: true })
    expect(r.json().errors).toEqual([])
    expect(r.json().rows).toHaveLength(300)
  })

  it('TC-PIP-01 a list larger than the usual 2 MB request is still read: JSON may write it longer than its text (Codex round 11)', async () => {
    const deal = await liveDeal(lead)
    // backslashes are written twice in JSON: 2.2 MB of request for 1.1 million characters
    const text = `Ann,${unique('slash')},100,friends,x\n` + '\\'.repeat(1_100_000)
    const r = await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text, dry_run: true })
    expect(r.statusCode).toBe(200)
    expect(r.json().rows).toHaveLength(1)
  })

  it('TC-PIP-02 / TC-PIP-03 one click: counted first, sent without deal content; the ones who respond show their status, the rest are named', async () => {
    const deal = await liveDeal(lead)
    const a = unique('pipe')
    const b = unique('pipe')
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, {
      text: `Ann Pipe,${a},10000,friends,Call on Friday\nBen Pipe,${b},20000\n=Formula,${unique('pipe')},1,,"-said yes, maybe"`,
    })
    const rows = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows as Array<{ id: string; name: string }>
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    const entries = rows.map((r) => ({ id: r.id, link_id: link.id }))
    const preview = (await inject('POST', `/api/deals/${deal}/pipeline/preview`, lead, { entries })).json()
    expect(preview.count).toBe(3)
    expect(preview.by_terms).toEqual({ '20.00% carry · No fee': 3 })
    expect(
      (await inject('POST', `/api/deals/${deal}/pipeline/invite`, lead, { entries, confirm_count: 2, plan_sha256: preview.plan_sha256 })).json().error,
    ).toMatch(/changed/)
    expect(
      (await inject('POST', `/api/deals/${deal}/pipeline/invite`, lead, { entries, confirm_count: 3, plan_sha256: preview.plan_sha256 })).json().sent,
    ).toBe(3)
    const mail = (await mailTo(a))[0]!
    expect(holdsNoSeed(mail.subject + mail.body)).toBe(true)
    const token = /token=([\w-]+)/.exec(mail.body)![1]!
    const ann = await person(a, await open(token))
    await inject('POST', '/api/invite/accept', ann, {})
    const after = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json()
    expect(after.rows.find((r: { email: string }) => r.email === a).status).toBe('invited')
    expect(after.not_responded).toContain('Ben Pipe')
    // R-PIP-04: nobody committed yet, so expected is every row's typed amount; the allocation is the deal's
    const typed = (after.rows as Array<{ expected_minor: string | null }>).reduce((x, r) => x + BigInt(r.expected_minor ?? '0'), 0n)
    expect(typed).toBeGreaterThan(0n)
    expect(after.totals).toMatchObject({ committed_minor: '0', expected_minor: String(typed) })
    expect(after.totals.allocation_minor).toBe((await t.owner.query("SELECT draft->'terms'->>'allocation_minor' AS a FROM deal WHERE id = $1", [deal])).rows[0]!.a)
    // sent once: a second click does not send again
    expect((await inject('POST', `/api/deals/${deal}/pipeline/preview`, lead, { entries })).json().count).toBe(0)
    // R-CMP-03: by default only staff export; the operator lets leads through a second admin
    expect((await inject('GET', `/api/deals/${deal}/pipeline.csv`, lead)).json().error).toMatch(/does not allow/)
    const pol = (await inject('GET', '/api/admin/policy', admin)).json()
    const asked = await inject('PUT', '/api/admin/policy', admin, {
      per_link_terms: pol.per_link_terms,
      generic_links: pol.generic_links,
      bulk_promo: pol.bulk_promo,
      export_roles: [...pol.export_roles, 'lead'],
      reminder_count: pol.reminder_count,
      reminder_every_days: pol.reminder_every_days,
    })
    expect(asked.json().requestId).toBeTruthy()
    expect((await inject('POST', `/api/requests/${asked.json().requestId}/approve`, admin, {})).statusCode).toBe(200)
    // the export writes a formula as text (Goten I-09) and amounts in pounds and pence, so it reads back the same
    const csv = (await inject('GET', `/api/deals/${deal}/pipeline.csv`, lead)).body
    expect(csv).toContain('Ann Pipe,' + a + ',10000.00')
    const again = await inject('POST', `/api/deals/${await liveDeal(lead)}/pipeline`, lead, { text: csv, dry_run: true })
    expect(again.json().rows.find((r: { email: string }) => r.email === a).expected_minor).toBe('1000000')
    expect(csv).toContain("'=Formula")
    // the whole row reads back as it was: name, email, amount, terms label and private note; the status column is left out (Codex round 9)
    const listed = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows as Array<Record<string, unknown>>
    const pick = (r: Record<string, unknown>) => ({ name: r.name, email: r.email, expected_minor: r.expected_minor, terms_label: r.terms_label, private_note: r.private_note })
    expect(again.json().errors).toEqual([])
    expect((again.json().rows as Array<Record<string, unknown>>).map(pick)).toEqual(listed.map(pick))
    expect(listed.map((r) => r.private_note)).toContain('Call on Friday')
    expect(listed.map((r) => r.private_note)).toContain('-said yes, maybe')
  })
})

describe('switches and access', () => {
  it('TC-CMP-03 tightening applies at once and turns off unbound links; loosening waits for a second admin', async () => {
    const deal = await liveDeal(lead)
    const before = (await inject('GET', '/api/admin/policy', admin)).json()
    const tight = {
      per_link_terms: false,
      generic_links: before.generic_links,
      bulk_promo: before.bulk_promo,
      export_roles: before.export_roles,
      reminder_count: before.reminder_count,
      reminder_every_days: before.reminder_every_days,
    }
    expect((await inject('PUT', '/api/admin/policy', admin, tight)).json()).toEqual({})
    const ls = await links(deal)
    expect(ls.find((l) => l.carry_bps === 0)).toMatchObject({ usable: false })
    expect(
      (await inject('POST', `/api/deals/${deal}/links`, lead, { kind: 'open', carry_bps: 1000, fee: { kind: 'none' }, reason: 'x', confirm: true })).json()
        .error,
    ).toMatch(/does not allow/)
    const loose = await inject('PUT', '/api/admin/policy', admin, { ...tight, per_link_terms: true })
    expect(loose.json().requestId).toBeTruthy()
    // the sandbox's only admin may approve their own request
    expect((await inject('POST', `/api/requests/${loose.json().requestId}/approve`, admin, {})).statusCode).toBe(200)
    expect((await inject('GET', '/api/admin/policy', admin)).json().per_link_terms).toBe(true)
  })

  it('TC-AUTHZ-01 nobody reaches another person’s participation, a lead’s routes or a reviewer’s', async () => {
    const deal = await liveDeal(lead)
    const a = await investor(deal)
    const b = await investor(deal)
    await commit(a.u, deal, a.entity, '1000000')
    const p = await pid(a.u, deal)
    for (const [m, url] of [
      ['GET', `/api/my/participations/${p}/deal-sheet`],
      ['GET', `/api/my/participations/${p}/instructions`],
      ['GET', `/api/my/participations/${p}/signed`],
      ['POST', `/api/my/participations/${p}/paid`],
      ['PUT', `/api/my/participations/${p}/commitment`],
    ] as const) {
      const r = await inject(m, url, b.u, m === 'PUT' ? { commitment_minor: '1', quoted_due_minor: '1' } : m === 'POST' ? {} : undefined)
      expect([404, 409], `${m} ${url}`).toContain(r.statusCode)
      expect(r.body).not.toContain(a.u.email)
    }
    for (const url of [`/api/deals/${deal}/links`, `/api/deals/${deal}/pipeline`, `/api/deals/${deal}/messages`])
      expect((await inject('GET', url, a.u)).statusCode).toBe(409)
    expect((await inject('POST', '/api/holds', a.u, { level: 'deal', target_id: deal, reason: 'nope' })).statusCode).toBe(403)
    expect((await inject('GET', `/api/review/deals/${deal}/participations`, lead)).statusCode).toBe(403)
    expect(
      (
        await inject('POST', `/api/review/participations/${p}/receipts`, a.u, {
          amount_minor: '1',
          received_on: '2026-11-10',
          payer_name: 'x',
          payer_account: 'y',
        })
      ).statusCode,
    ).toBe(403)
  })

  it('TC-PAGE-03 a message reaches the lead', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    expect((await inject('POST', `/api/my/deals/${deal}/message`, u, { body: 'When does it close?' })).statusCode).toBe(200)
    expect((await inject('GET', `/api/deals/${deal}/messages`, lead)).json().messages[0].body).toBe('When does it close?')
    expect((await mailTo(lead.email)).at(-1)!.subject).toMatch(/message from an investor/)
  })

  it('TC-LNK-09 people are counted once by country, as a reminder', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    expect((await inject('PUT', '/api/my/country', u, { country: 'gb' })).statusCode).toBe(400)
    expect((await inject('PUT', '/api/my/country', u, { country: 'GB' })).statusCode).toBe(200)
    expect((await inject('GET', '/api/my/country', u)).json().country).toBe('GB')
    const reach = (await inject('GET', `/api/deals/${deal}/links`, lead)).json().reach
    expect(reach.counts.uk).toBe(1)
    expect(reach.note).toMatch(/reminders/)
    expect(reach.note).toContain('Do not promote this deal publicly.')
  })

  it('TC-LNK-09 someone who passed or whose invitation was withdrawn still counts: they received the promotion, and the warning stays', async () => {
    const deal = await liveDeal(lead)
    const people = [await investor(deal), await investor(deal), await investor(deal)]
    for (const p of people) expect((await inject('PUT', '/api/my/country', p.u, { country: 'GB' })).statusCode).toBe(200)
    const link = (await links(deal)).find((l) => l.is_default && l.carry_bps === 2000)!
    // more people in the UK bound on the same link: 134 gives no warning, the 135th starts it (Codex group B r3 #11)
    const bind = (from: number, to: number) =>
      t.owner.query(
        `WITH u AS (INSERT INTO user_account (id, email, name, must_change_password, country)
                    SELECT gen_random_uuid(), 'reach' || g || '@example.test', 'R', false, 'GB' FROM generate_series($3::int, $4::int) g RETURNING id)
         INSERT INTO deal_invitation (id, deal_id, user_id, invite_link) SELECT gen_random_uuid(), $1, u.id, $2 FROM u`,
        [deal, link.id, from, to],
      )
    const reach = async () => (await inject('GET', `/api/deals/${deal}/links`, lead)).json().reach as { counts: { uk: number }; warnings: { ukPeopleNear: boolean } }
    await bind(1, 131)
    expect(await reach()).toMatchObject({ counts: { uk: 134 }, warnings: { ukPeopleNear: false } })
    await bind(132, 132)
    const expectWarned = async () => expect(await reach()).toMatchObject({ counts: { uk: 135 }, warnings: { ukPeopleNear: true } })
    await expectWarned()
    expect((await inject('POST', `/api/my/deals/${deal}/pass`, people[0]!.u, {})).statusCode).toBe(200)
    await expectWarned()
    // bound again after passing: still one person
    await t.owner.query('INSERT INTO deal_invitation (id, deal_id, user_id, invite_link) VALUES (gen_random_uuid(), $1, $2, $3)', [deal, people[0]!.u.id, link.id])
    await expectWarned()
    expect((await inject('POST', `/api/deals/${deal}/links/${link.id}/disable`, lead, {})).json().revoked).toBe(135)
    expect(await count("SELECT count(*) AS n FROM deal_invitation WHERE deal_id = $1 AND state = 'active'", [deal])).toBe(0)
    await expectWarned()
  })
})

describe('remaining D3 cases', () => {
  it('TC-FEE-12 nobody’s amount to pay moves when others commit or leave', async () => {
    const deal = await liveDeal(lead)
    const a = await investor(deal)
    await commit(a.u, deal, a.entity, '1000000')
    const due = async () =>
      (await t.owner.query<{ cash_due_minor: string }>('SELECT cash_due_minor FROM participation WHERE user_id = $1', [a.u.id])).rows[0]!.cash_due_minor
    const before = await due()
    for (let i = 0; i < 3; i++) {
      const b = await investor(deal)
      await commit(b.u, deal, b.entity, String(100000 + i * 777777))
      if (i === 1) await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = now() WHERE user_id = $1", [b.u.id])
      expect(await due()).toBe(before)
    }
  })

  it('TC-GATE-09 an expired statement: an uninvested deal is a neutral row without the company; an invested one is shown', async () => {
    const deal = await liveDeal(lead)
    const other = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    const cookie = await open(tokenOf(await urlOf(other, (await links(other))[0]!.id)))
    await inject('POST', '/api/invite/accept', { ...u, cookie: `${u.cookie}; ${cookie}` }, {})
    await commit(u, deal, entity, '1000000')
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])
    const rows = (await inject('GET', '/api/my/deals', u)).json().deals as Array<{
      deal_id: string
      visible: boolean
      company: string | null
      name: string | null
    }>
    expect(rows.find((r) => r.deal_id === other)).toMatchObject({ visible: false, company: null, name: null })
    // the committed one keeps the person's own record; new promotion is what the expiry stops
    expect(rows.find((r) => r.deal_id === deal)!.visible).toBe(false)
    expect(holdsNoSeed(JSON.stringify(rows.find((r) => r.deal_id === other)))).toBe(true)
  })

  it('TC-CMT-03 the wording on what a commitment means comes from the pack, and a placeholder stops the real mode', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    const q = (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: '1000000' })).json()
    const pack = (
      await t.owner.query<{ content: { legal_texts: Array<{ text_key: string; body: string; is_placeholder: boolean }> } }>(
        'SELECT r.content FROM regime_pack r JOIN instance_profile i ON i.active_pack_id = r.id',
      )
    ).rows[0]!.content
    const text = pack.legal_texts.find((x) => x.text_key === 'commitment_effect')!
    expect(q.commitment_effect).toBe(text.body)
    expect(text.is_placeholder).toBe(true)
    const blockers = (await inject('GET', '/api/instance', admin)).json().blockers as Array<{ code: string; message: string }>
    expect(JSON.stringify(blockers)).toMatch(/placeholder/i)
  })

  it('TC-CMT-04 an S/EIS deal shows the remainder note and keeps each person’s scheme; a scheme the deal does not offer is refused', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, seis: true } })
    const { u, entity } = await investor(deal)
    const q = (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: '1000000' })).json()
    expect(q.scheme_note).toMatch(/remainder/)
    expect(q.scheme_note).toMatch(/whole number of shares/)
    expect((await commit(u, deal, entity, '1000000', { scheme: 'eis' })).json().error).toMatch(/EIS/)
    expect((await commit(u, deal, entity, '1000000', { scheme: 'seis' })).statusCode).toBe(200)
    expect((await t.owner.query('SELECT scheme FROM participation WHERE user_id = $1', [u.id])).rows[0].scheme).toBe('seis')
  })

  it('TC-CMP-02 investors see the approved version, not the lead’s working copy', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    await t.owner.query("UPDATE deal SET draft = jsonb_set(draft, '{basics,name}', '\"Typed After Launch\"') WHERE id = $1", [deal])
    const page = await inject('GET', `/api/my/deals/${deal}`, u)
    expect(page.json().name).toBe('Seedling Round')
    expect(page.body).not.toContain('Typed After Launch')
  })

  it('TC-PAGE-02 the documents are the deal’s; the deal sheet is the person’s own; invest or not', async () => {
    const deal = await liveDeal(lead)
    const a = await investor(deal)
    const b = await investor(deal)
    const page = (await inject('GET', `/api/my/deals/${deal}`, a.u)).json()
    expect(page.documents.map((d: { display_name: string }) => d.display_name)).toEqual(['a.pdf'])
    expect(page.can_commit).toBe(true)
    await commit(a.u, deal, a.entity, '1000000')
    const p = await pid(a.u, deal)
    expect((await inject('GET', `/api/my/participations/${p}/deal-sheet`, b.u)).statusCode).toBe(409)
    expect((await inject('GET', `/api/my/participations/${p}/deal-sheet`, a.u)).statusCode).toBe(200)
    expect((await inject('POST', `/api/my/deals/${deal}/pass`, b.u, {})).statusCode).toBe(200)
  })

  // R-SIG-05 is P1: no outside provider exists yet, so this checks the adapter shape only (Codex round 1, finding 22, rejected for D3)
  it('TC-SIG-05 the signature adapter shape: the fake one starts and reports a signature', async () => {
    const { FakeSignature } = await import('../adapters/index.ts')
    const s = new FakeSignature()
    const { ref } = await s.start('a'.repeat(64), 'signer')
    expect(['pending', 'signed']).toContain(await s.status(ref))
  })

  it('TC-PAY-04 paying more than due lists a refund and does not raise the commitment', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    await sign(u, p)
    await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: '600000',
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '1',
    })
    let part = (await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0]
    expect(part).toMatchObject({ status: 'part_paid', still_to_pay_minor: '400000' })
    await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: '500000',
      received_on: '2026-11-11',
      payer_name: 'Fay Fictional',
      payer_account: '1',
    })
    part = (await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0]
    expect(part).toMatchObject({ status: 'refund_due', commitment_minor: '1000000', due_minor: '1000000', still_to_pay_minor: '0' })
  })
})

describe('the warning cover (decision R26)', () => {
  it('TC-GATE-05 a third-party PDF is served with the warning as its first page; an unreadable one is not served', async () => {
    const { PDFDocument } = await import('pdf-lib')
    const doc = await PDFDocument.create()
    doc.addPage([300, 300]).drawText('Company agreement page')
    const real = Buffer.from(await doc.save())
    let ent = leadEntities.get(lead.id)
    if (!ent) leadEntities.set(lead.id, (ent = await newEntity(lead, 'Fay Fictional')))
    const id = (await inject('POST', '/api/deals', lead, {})).json().id as string
    await inject('PUT', `/api/deals/${id}/draft`, lead, draftFor(ent))
    const put = (body: Buffer, name: string) =>
      app.inject({
        method: 'POST',
        url: `/api/deals/${id}/files?kind=legal&name=${name}`,
        remoteAddress: nextIp(),
        headers: { cookie: lead.cookie, 'x-csrf-token': lead.csrf, 'content-type': 'application/octet-stream' },
        payload: body,
      })
    expect((await put(real, 'agreement.pdf')).statusCode).toBe(200)
    // a PDF that cannot take its cover is refused at upload, while the lead can still replace it (Codex round 4)
    const refused = await put(Buffer.from('%PDF-1.7 not really a pdf'), 'broken.pdf')
    expect(refused.statusCode).toBe(422)
    expect(refused.json().error).toMatch(/cannot be read/)
    expect((await inject('POST', `/api/deals/${id}/submit`, lead, {})).statusCode).toBe(200)
    expect((await inject('POST', `/api/review/deals/${id}/approve`, reviewer, { reviewed_sha256: await latestSha(id) })).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${id}/launch`, lead, { confirm: true, content_sha256: await latestSha(id, true) })).statusCode).toBe(200)
    const { u } = await investor(id)
    const docs = (await inject('GET', `/api/my/deals/${id}`, u)).json().documents as Array<{ id: string; display_name: string }>
    const got = await inject('GET', `/api/my/deals/${id}/files/${docs.find((d) => d.display_name === 'agreement.pdf')!.id}`, u)
    expect(got.statusCode).toBe(200)
    expect(got.headers['content-type']).toBe('application/pdf')
    const out = await PDFDocument.load(got.rawPayload)
    expect(out.getPageCount()).toBe(2)
    // the cover's text, from its compressed content streams: the first page comes from us
    const { inflateSync } = await import('node:zlib')
    const raw = got.rawPayload.toString('latin1')
    const texts = [...raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)].map((m) => {
      try {
        return inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1')
      } catch {
        return ''
      }
    })
    expect(texts.some((x) => x.includes('PLACEHOLDER') || /<[0-9A-F]+> Tj/.test(x))).toBe(true)
    expect(docs.some((d) => d.display_name === 'broken.pdf')).toBe(false)
  })
})

describe('fixes from the first fresh-context review', () => {
  it('TC-GATE-05 / TC-SIG-02 under FPO the deal sheet leads with the warning for the person’s category, and the signed copy keeps it', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    const sheet = (await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json()
    expect(sheet.warning.text).toMatch(/PLACEHOLDER/)
    await sign(u, p)
    const doc = (await t.owner.query<{ document: string }>('SELECT document FROM signature_record WHERE participation_id = $1', [p])).rows[0]!.document
    expect(doc.startsWith(sheet.warning.text)).toBe(true)
  })

  it('TC-ENT-01 an entity changed before signing: the commitment follows the new version and can be signed once it passes', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    const r = await inject('PUT', `/api/entities/${entity}`, u, {
      fields: { full_name: 'Fay Changed', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
      parties: [],
    })
    expect(r.statusCode, r.body).toBe(200)
    const row = (await t.owner.query('SELECT entity_version, identity_review FROM participation WHERE id = $1', [p])).rows[0]
    expect(row).toEqual({ entity_version: 2, identity_review: 'none' })
    expect((await sign(u, p)).statusCode).toBe(409)
    await passKyc(entity)
    expect((await sign(u, p)).statusCode).toBe(200)
  })

  it('TC-CMP-01 a reviewer who is the lead cannot end a pause on their own deal or read its reason, nor reverse money on it', async () => {
    const both = await person(unique('leadrev'))
    await t.owner.query("INSERT INTO role_grant (user_id, role) VALUES ($1, 'reviewer')", [both.id])
    const e = t.keyring.encrypt(MFA)
    await t.owner.query('UPDATE user_account SET mfa_secret = $2, mfa_key_id = $3, mfa_wrapped_key = $4, mfa_enabled_at = now() WHERE id = $1', [
      both.id,
      e.ciphertext,
      e.keyId,
      e.wrappedDek,
    ])
    const lr = await login(both.email)
    const deal = await liveDeal(lr)
    const { u, entity } = await investor(deal, { leader: lr })
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    const rec = (
      await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
        amount_minor: '100',
        received_on: '2026-11-10',
        payer_name: 'Fay Fictional',
        payer_account: '1',
      })
    ).json()
    expect((await inject('POST', `/api/review/receipts/${rec.id}/reverse`, lr, { reason: 'mine' })).json().error).toMatch(/lead, work on/)
    await inject('POST', '/api/holds', reviewer, { level: 'lead', target_id: lr.id, reason: 'Secret reason' })
    const mine = (await inject('GET', '/api/holds', lr)).json().holds.find((h: { target_id: string }) => h.target_id === lr.id)
    expect(mine.reason).toBeNull()
    expect((await inject('POST', `/api/holds/${mine.id}/release`, lr, {})).json().error).toMatch(/stake/)
    expect((await inject('POST', `/api/holds/${mine.id}/release`, reviewer2, {})).statusCode).toBe(200)
  })

  it('TC-CMP-01 ending one pause while another still covers the deal tells nobody the pause has ended', async () => {
    const deal = await liveDeal(lead)
    const owes = await investor(deal)
    await commit(owes.u, deal, owes.entity, '1000000')
    const p = await pid(owes.u, deal)
    await sign(owes.u, p)
    await instructions(owes.u, p)
    await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'One' })
    await inject('POST', '/api/holds', reviewer, { level: 'lead', target_id: lead.id, reason: 'Two' })
    const id = (await inject('GET', '/api/holds', reviewer2))
      .json()
      .holds.find((h: { target_id: string; released_at: string | null }) => h.target_id === deal && !h.released_at).id
    expect((await inject('POST', `/api/holds/${id}/release`, reviewer2, {})).statusCode).toBe(200)
    expect((await mailTo(owes.u.email)).some((m) => /pause has ended/.test(m.subject))).toBe(false)
    const other = (await inject('GET', '/api/holds', reviewer2))
      .json()
      .holds.find((h: { target_id: string; released_at: string | null }) => h.target_id === lead.id && !h.released_at).id
    await inject('POST', `/api/holds/${other}/release`, reviewer2, {})
    expect((await mailTo(owes.u.email)).some((m) => /pause has ended/.test(m.subject))).toBe(true)
  })

  it('TC-OP-05 in the real mode nobody short of the payment gate sees the receiving account, even to acknowledge it', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    // a second person, signed in the sandbox: the placeholder deal sheet cannot be signed in the real mode
    const other = await investor(deal)
    await commit(other.u, deal, other.entity, '1000000')
    const op = await pid(other.u, deal)
    expect((await sign(other.u, op)).statusCode).toBe(200)
    try {
      await t.owner.query(
        "UPDATE instance_profile SET mode = 'real', real_since = '2000-01-01', regulatory_status = 'authorised_firm', accountable_person = 'A Person', accountable_confirmed_on = '2026-11-10', approved_by = $1",
        [admin.id],
      )
      await t.owner.query(
        `INSERT INTO payment_instruction (id, currency, version, account_fields, holder, holder_capacity, asserted_client_money, your_money_text_key, refund_days, receipt_check_note, prepared_by, approved_by)
         VALUES ($1, 'GBP', 1, '{"sort_code": "11-22-33", "account_number": "98765432"}', 'Real Holder Ltd', 'Operator', true, 'your_money', 10, 'Daily', $2, $3)`,
        [randomUUID(), admin.id, reviewer.id],
      )
      const before = await instructions(u, p)
      expect(before.statusCode).toBe(409)
      expect(before.body).not.toContain('98765432')
      const ack = await instructions(other.u, op)
      // told it changed, not shown it, until they confirm (R-OP-05)
      expect(ack.json()).toMatchObject({ acknowledge: true })
      expect(ack.body).not.toContain('98765432')
      expect(
        (await inject('POST', `/api/my/participations/${op}/acknowledge-account`, other.u, { account_sha256: ack.json().account_sha256 })).statusCode,
      ).toBe(200)
      expect((await instructions(other.u, op)).json().account.account_number).toBe('98765432')
    } finally {
      await t.owner.query(
        "UPDATE instance_profile SET mode = 'sandbox', real_since = NULL, regulatory_status = NULL, accountable_person = NULL, accountable_confirmed_on = NULL, approved_by = NULL",
      )
      // the row stays: the table only takes new rows, and the sandbox never reads it
    }
  })
})

describe('fixes from Codex round 1', () => {
  it('TC-CMT-05 a commitment is refused when the amount or the terms moved after the quote', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    const q = (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: '1000000' })).json()
    expect(
      (
        await inject('POST', `/api/my/deals/${deal}/commit`, u, {
          entity_id: entity,
          commitment_minor: '10000000',
          quoted_due_minor: q.due_minor,
          terms_link_id: q.terms_link_id,
        })
      ).json().error,
    ).toMatch(/changed after you checked/)
    // the lead moves this person to a fee link between the quote and the commitment
    const fee = (
      await inject('POST', `/api/deals/${deal}/links`, lead, {
        kind: 'open',
        carry_bps: 2000,
        fee: { kind: 'percent', bps: 400, mode: 'on_top' },
        reason: 'x',
        confirm: true,
      })
    ).json().id
    const inv = (await t.owner.query<{ id: string }>('SELECT id FROM deal_invitation WHERE user_id = $1', [u.id])).rows[0]!.id
    expect((await inject('POST', `/api/deals/${deal}/invitations/${inv}/link`, lead, { link_id: fee })).statusCode).toBe(200)
    expect(
      (
        await inject('POST', `/api/my/deals/${deal}/commit`, u, {
          entity_id: entity,
          commitment_minor: '1000000',
          quoted_due_minor: q.due_minor,
          terms_link_id: q.terms_link_id,
        })
      ).json().error,
    ).toMatch(/changed after you checked/)
    expect((await inject('POST', `/api/my/deals/${deal}/commit`, u, { entity_id: entity, commitment_minor: '1000000' })).json().error).toMatch(
      /Check the amount/,
    )
  })

  it('TC-CMT-04 a scheme the deal does not offer is refused, not dropped', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    expect((await commit(u, deal, entity, '1000000', { scheme: 'seis' })).json().error).toMatch(/SEIS/)
  })

  it('TC-ENT-01 both identity decisions: same entity signs again; another entity ends the commitment', async () => {
    const deal = await liveDeal(lead)
    for (const decision of ['same_entity', 'other_entity'] as const) {
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      await sign(u, p)
      await inject('PUT', `/api/entities/${entity}`, u, {
        fields: { full_name: 'Fay Renamed', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
        parties: [],
      })
      expect((await inject('POST', `/api/review/participations/${p}/identity`, reviewer, { decision, reason: 'checked' })).json().error ?? '').toMatch(
        decision === 'same_entity' ? /not passed/ : /^$/,
      )
      if (decision === 'same_entity') {
        await passKyc(entity)
        expect((await inject('POST', `/api/review/participations/${p}/identity`, reviewer, { decision, reason: 'checked' })).statusCode).toBe(200)
        expect((await t.owner.query('SELECT entity_version, identity_review, outcome FROM participation WHERE id = $1', [p])).rows[0]).toEqual({
          entity_version: 2,
          identity_review: 'resolved',
          outcome: 'active',
        })
        expect((await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0].status).toBe('to_sign')
        expect((await sign(u, p)).statusCode).toBe(200)
      } else {
        expect((await t.owner.query('SELECT outcome FROM participation WHERE id = $1', [p])).rows[0].outcome).toBe('withdrawn')
      }
    }
  })

  it('TC-CMP-02 in the real mode a new deal sheet wording reaches investors only once approved', async () => {
    const approverC = await staff(unique('approver'), ['approver'])
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = true')
    try {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Approved wording for {investor_name}: {breakdown}', needs_deed: false })
      expect((await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json().error).toMatch(/not set up/)
      const t1 = (await inject('GET', '/api/approvals/templates', approverC)).json().templates[0]
      expect(
        (await inject('POST', `/api/approvals/templates/${t1.id}`, approverC, { content_sha256: 'a'.repeat(64), self_declared_name: 'Ana' })).json().error,
      ).toMatch(/changed/)
      expect((await inject('POST', `/api/approvals/templates/${t1.id}`, approverC, { content_sha256: t1.sha256, self_declared_name: 'Ana' })).statusCode).toBe(
        200,
      )
      expect((await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json().document).toContain('Approved wording')
      // a later unapproved version does not replace it
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Unapproved wording for {investor_name}: {breakdown}', needs_deed: false })
      expect((await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json().document).toContain('Approved wording')
    } finally {
      await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = false')
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.',
        needs_deed: false,
      })
    }
  })

  it('TC-CMP-02 the shipped placeholder saved again unchanged, or with its heading kept, stays a placeholder and cannot be approved', async () => {
    const approverC = await staff(unique('approver'), ['approver'])
    const shipped = (await t.owner.query<{ body: string }>("SELECT body FROM document_template WHERE kind = 'deal_sheet' AND version = 1")).rows[0]!.body
    try {
      for (const body of [shipped, shipped.replace('The operator replaces this text before real use.', 'Edited a little.')]) {
        expect((await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body, needs_deed: false })).statusCode).toBe(200)
        const t1 = (await inject('GET', '/api/approvals/templates', approverC)).json().templates[0]
        expect(t1.is_placeholder).toBe(true)
        expect((await inject('POST', `/api/approvals/templates/${t1.id}`, approverC, { content_sha256: t1.sha256, self_declared_name: 'Ana' })).json().error).toMatch(
          /Placeholder/,
        )
      }
    } finally {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.',
        needs_deed: false,
      })
    }
  })

  it('TC-PAY-06 an admin without the reviewer role records money', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    expect(
      (
        await inject('POST', `/api/review/participations/${p}/receipts`, admin, {
          amount_minor: '100',
          received_on: '2026-11-10',
          payer_name: 'Fay Fictional',
          payer_account: '1',
        })
      ).statusCode,
    ).toBe(200)
    expect((await inject('GET', '/api/review/live-deals', admin)).json().deals.some((x: { id: string }) => x.id === deal)).toBe(true)
  })

  it('TC-LNK-02 the 500th person can join a deal, the 501st cannot', async () => {
    const deal = await liveDeal(lead)
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    const filler = await t.owner.query<{ id: string }>(
      "INSERT INTO user_account (id, email, name, password_hash) SELECT gen_random_uuid(), 'fill' || g || '-' || $1 || '@example.test', 'Fill', 'x' FROM generate_series(1, 499) g RETURNING id",
      [deal.slice(0, 8)],
    )
    for (const r of filler.rows)
      await t.owner.query('INSERT INTO deal_invitation (id, deal_id, user_id, invite_link) VALUES (gen_random_uuid(), $1, $2, $3)', [deal, r.id, link.id])
    const at500 = await person(unique('p500'), await open(tokenOf(await urlOf(deal, link.id))))
    expect((await inject('POST', '/api/invite/accept', at500, {})).json().results[0].result).toBe('invited')
    const at501 = await person(unique('p501'), await open(tokenOf(await urlOf(deal, link.id))))
    expect((await inject('POST', '/api/invite/accept', at501, {})).json().results[0].result).toBe('deal_full')
  })

  it('TC-CMP-01 a lead-level pause: the lead’s team cannot read its reason or end it', async () => {
    const deal = await liveDeal(lead)
    const member = await staff(unique('teamrev'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    await inject('POST', '/api/holds', reviewer, { level: 'lead', target_id: lead.id, reason: 'Lead secret' })
    const h = (await inject('GET', '/api/holds', member))
      .json()
      .holds.find((x: { target_id: string; released_at: string | null }) => x.target_id === lead.id && !x.released_at)
    expect(h.reason).toBeNull()
    expect((await inject('POST', `/api/holds/${h.id}/release`, member, {})).json().error).toMatch(/stake/)
    expect((await inject('POST', `/api/holds/${h.id}/release`, reviewer2, {})).statusCode).toBe(200)
  })

  it('TC-CMP-03 / TC-LNK-11 turning both switches off stops an open link someone is bound to; COBS launch makes no different-terms link', async () => {
    const deal = await liveDeal(lead)
    const zero = (await links(deal)).find((l) => l.carry_bps === 0)!
    const token = tokenOf(await urlOf(deal, zero.id))
    const bound = await person(unique('bound'), await open(token))
    await inject('POST', '/api/invite/accept', bound, {})
    const pol = (await inject('GET', '/api/admin/policy', admin)).json()
    await inject('PUT', '/api/admin/policy', admin, { ...pol, version: undefined, per_link_terms: false, generic_links: false })
    expect((await inject('POST', '/api/invite/open', undefined, { token })).statusCode).toBe(404)
    expect(await count("SELECT count(*) AS n FROM deal_invitation WHERE user_id = $1 AND state = 'active'", [bound.id])).toBe(1)
    const cobs = (await t.owner.query<{ id: string }>("SELECT id FROM regime_pack WHERE key = 'uk-cobs-template' ORDER BY version DESC LIMIT 1")).rows[0]!.id
    const fpo = (await t.owner.query<{ active_pack_id: string }>('SELECT active_pack_id FROM instance_profile')).rows[0]!.active_pack_id
    await t.owner.query(
      "INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count) SELECT max(version) + 1, true, true, true, ARRAY['admin'], 2 FROM operator_policy",
    )
    await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [cobs])
    try {
      const c = await liveDeal(lead)
      expect((await links(c)).map((l) => l.carry_bps)).toEqual([2000])
    } finally {
      await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [fpo])
    }
  })

  it('TC-SIG-04 a deed cannot be recorded for someone whose statement has run out; the record holds the sheet sent out', async () => {
    await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deed for {investor_name}: {breakdown}', needs_deed: true })
    try {
      const deal = await liveDeal(lead)
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).json().error).toMatch(/statement/)
      await t.owner.query("UPDATE eligibility_statement SET expires_at = now() + interval '1 year' WHERE user_id = $1", [u.id])
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).json().error).toMatch(/Send it first/)
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      // the amount changes after the document went out: recording that document is refused (Codex round 5)
      expect((await change(u, deal, p, '1200000')).statusCode).toBe(200)
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).json().error).toMatch(/Send it first|no longer current/)
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      // the wording changes after the document went out, while the sent record stays: still refused as no longer current
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'New deed wording for {investor_name}: {breakdown}', needs_deed: true })
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).json().error).toMatch(/no longer current/)
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deed for {investor_name}: {breakdown}', needs_deed: true })
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).statusCode).toBe(200)
      const doc = (
        await t.owner.query<{ document: string }>('SELECT document FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [p])
      ).rows[0]!.document
      expect(doc).toContain('Deed for Fay Fictional')
      expect(doc).toContain('£12,000.00')
    } finally {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.',
        needs_deed: false,
      })
    }
  })

  it('TC-PIP-03 a KYC refusal is never shown to the lead; extra columns are refused with their line', async () => {
    const deal = await liveDeal(lead)
    const email = unique('piprej')
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Rae Ject,${email},5000` })
    const cookie = await open(tokenOf(await urlOf(deal, (await links(deal)).find((l) => l.carry_bps === 2000)!.id)))
    const u = await person(email, cookie)
    await inject('POST', '/api/invite/accept', u, {})
    await qualify(u)
    const e = await newEntity(u)
    await passKyc(e)
    await commit(u, deal, e, '1000000')
    await t.owner.query("UPDATE participation SET outcome = 'rejected_kyc', ended_at = now() WHERE user_id = $1", [u.id])
    const rows = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows
    // R-KYC-02.1: a refusal reads as being with the operator (Codex round 2)
    expect(rows.find((r: { email: string }) => r.email === email).status_label).toBe('With the operator')
    expect(JSON.stringify(rows)).not.toMatch(/Not approved/)
    expect((await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: 'A,a1@example.test,1,t,n,extra' })).json().errors[0]).toMatchObject({
      line: 1,
      message: expect.stringMatching(/five columns/),
    })
  })

  it('TC-GATE-03 / TC-PAY-07 your own documents stay reachable when the statement lapses; the list leads with the warning; money facts shown', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    await sign(u, p)
    const page = (await instructions(u, p)).json()
    expect(page.your_money).toMatchObject({ operator_statement: expect.any(String) })
    expect((await inject('GET', '/api/my/deals', u)).json().warning.text).toMatch(/PLACEHOLDER/)
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])
    const mine = (await inject('GET', '/api/my/participations', u)).json().participations
    expect(mine).toEqual([
      { id: p, deal_code: expect.any(String), signed: true, certificate: false, tax_document: 'not_yet', instruction: true, held: false, exclusion_notice: null },
    ])
    expect(JSON.stringify(mine)).not.toContain('Seedling')
  })
})

describe('fixes from Codex round 2', () => {
  it('TC-OP-05 a new receiving account through the real request: shown to the second admin, old instructions voided, investors told', async () => {
    const { writeFileSync, mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { insertPack } = await import('../store/packs.ts')
    const dir = mkdtempSync(join(tmpdir(), 'bulma-pay-'))
    const file = join(dir, 'payment.json')
    const entry = (n: string) => ({
      currency: 'GBP',
      account_fields: { sort_code: '11-22-33', account_number: n },
      holder: 'Real Holder Ltd',
      holder_capacity: 'Operator',
      holder_frn: null,
      asserted_client_money: true,
      your_money_text_key: 'your_money',
      refund_days: 10,
      receipt_check_note: 'Daily',
    })
    writeFileSync(file, JSON.stringify([entry('22222222')]))
    // in the real mode mail goes to the configured mailer, not the sandbox outbox: this one records what it is given
    const sent: Array<{ to: string; subject: string }> = []
    const real = { mailer: { send: async (m: { to: string; subject: string }) => (sent.push(m), { delivered: true }) } }
    const app2 = await buildServer({ db: t.app, k: t.keyring, secureCookies: false, now: () => clock, paymentFile: file, real: real as never })
    const admin2 = await staff(unique('admin2'), ['admin'])
    const before = (await t.owner.query<{ active_pack_id: string }>('SELECT active_pack_id FROM instance_profile')).rows[0]!.active_pack_id
    const content = (
      await t.owner.query<{ content: { legal_texts: Array<{ text_key: string; is_placeholder: boolean }> } & Record<string, unknown> }>(
        'SELECT content FROM regime_pack WHERE id = $1',
        [before],
      )
    ).rows[0]!.content
    const final = {
      ...content,
      key: 'test-final-money',
      version: 1,
      legal_texts: content.legal_texts.map((x) => (x.text_key === 'your_money' ? { ...x, is_placeholder: false } : x)),
    }
    const packId = await tx(t.app, (c) => insertPack(c, final as never, { builtIn: false, by: null }))
    await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [packId])
    // this deal goes live a minute after the others, so the switch can fall between them
    const savedClock = clock
    clock = new Date(clock.getTime() + 60_000)
    try {
      const deal = await liveDeal(lead)
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      expect((await sign(u, p)).statusCode).toBe(200)
      await t.owner.query(
        // the switch counted as just before this deal went live: earlier sandbox deals are stopped (R25)
        "UPDATE instance_profile SET mode = 'real', real_since = (SELECT went_live_at - interval '1 second' FROM deal WHERE id = $2), regulatory_status = 'authorised_firm', accountable_person = 'A Person', accountable_confirmed_on = '2026-11-10', approved_by = $1",
        [admin.id, deal],
      )
      await t.owner.query(
        `INSERT INTO payment_instruction (id, currency, version, account_fields, holder, holder_capacity, asserted_client_money, your_money_text_key, refund_days, receipt_check_note, prepared_by, approved_by)
         SELECT $1, 'GBP', coalesce(max(version), 0) + 1, '{"sort_code": "11-22-33", "account_number": "11111111"}', 'Real Holder Ltd', 'Operator', true, 'your_money', 10, 'Daily', $2, $3 FROM payment_instruction WHERE currency = 'GBP'`,
        [randomUUID(), admin.id, reviewer.id],
      )
      const ack = (await instructions(u, p)).json()
      await inject('POST', `/api/my/participations/${p}/acknowledge-account`, u, { account_sha256: ack.account_sha256 })
      const page = (await instructions(u, p)).json()
      expect(page.account.account_number).toBe('11111111')
      const token = new URL(page.verify_url, 'http://x').searchParams.get('token')!
      const asked = await app2.inject({
        method: 'POST',
        url: '/api/admin/receiving-accounts/reload',
        headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf },
        payload: {},
      })
      expect(asked.statusCode, asked.body).toBe(200)
      const list = await app2.inject({ method: 'GET', url: '/api/requests', headers: { cookie: admin2.cookie } })
      expect(list.body).toContain('22222222')
      expect(list.body).toContain('11111111')
      const ok = await app2.inject({
        method: 'POST',
        url: `/api/requests/${asked.json().request_id}/approve`,
        headers: { cookie: admin2.cookie, 'x-csrf-token': admin2.csrf },
        payload: {},
      })
      expect(ok.statusCode, ok.body).toBe(200)
      expect((await inject('GET', `/api/instructions/verify?token=${token}`)).json().valid).toBe(false)
      // the real mode does not wait for the mail (R23): the queue sends it just after
      await expect.poll(() => sent.some((m) => m.to === u.email && /receiving account has changed/.test(m.subject))).toBe(true)
      // the notice names the deal only by its code, and keeps the deal it is about for that deal's evidence pack
      expect(
        (await t.owner.query<{ deal_id: string | null }>("SELECT deal_id FROM notification_outbox WHERE user_id = $1 AND audience = 'urgent' AND subject LIKE '%receiving account has changed%'", [u.id])).rows,
      ).toEqual([{ deal_id: deal }])
      expect((await instructions(u, p)).json()).toMatchObject({ acknowledge: true })
    } finally {
      clock = savedClock
      await t.owner.query(
        "UPDATE instance_profile SET mode = 'sandbox', real_since = NULL, regulatory_status = NULL, accountable_person = NULL, accountable_confirmed_on = NULL, approved_by = NULL, active_pack_id = $1",
        [before],
      )
      await app2.close()
    }
  })

  it('TC-OP-05 an account file naming placeholder "your money" wording is refused', async () => {
    const { writeFileSync, mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'bulma-pay-'))
    const file = join(dir, 'payment.json')
    writeFileSync(
      file,
      JSON.stringify([
        {
          currency: 'GBP',
          account_fields: { a: '1' },
          holder: 'H',
          holder_capacity: 'O',
          holder_frn: null,
          asserted_client_money: false,
          your_money_text_key: 'your_money',
          refund_days: 1,
          receipt_check_note: 'x',
        },
      ]),
    )
    const app2 = await buildServer({ db: t.app, k: t.keyring, secureCookies: false, now: () => clock, paymentFile: file })
    await t.owner.query(
      "UPDATE instance_profile SET mode = 'real', real_since = '2000-01-01', regulatory_status = 'authorised_firm', accountable_person = 'A', accountable_confirmed_on = '2026-11-10', approved_by = $1",
      [admin.id],
    )
    try {
      const r = await app2.inject({
        method: 'POST',
        url: '/api/admin/receiving-accounts/reload',
        headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf },
        payload: {},
      })
      expect(r.json().error).toMatch(/final form/)
    } finally {
      await t.owner.query(
        "UPDATE instance_profile SET mode = 'sandbox', real_since = NULL, regulatory_status = NULL, accountable_person = NULL, accountable_confirmed_on = NULL, approved_by = NULL",
      )
      await app2.close()
    }
  })

  it('TC-CMP-01 / TC-PAY-06 a reviewer who invested in the deal cannot record its money, read a pause reason on it or end that pause', async () => {
    const deal = await liveDeal(lead)
    const rv = await staff(unique('revinv'), ['reviewer'])
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    await inject('POST', '/api/invite/accept', { ...rv, cookie: `${rv.cookie}; ${await open(tokenOf(await urlOf(deal, link.id)))}` }, {})
    await qualify(rv, `Staff ${rv.email}`)
    const e = await newEntity(rv)
    await passKyc(e)
    await commit(rv, deal, e, '1000000')
    const p = await pid(rv, deal)
    expect(
      (
        await inject('POST', `/api/review/participations/${p}/receipts`, rv, {
          amount_minor: '100',
          received_on: '2026-11-10',
          payer_name: 'Fay Fictional',
          payer_account: '1',
        })
      ).json().error,
    ).toMatch(/invest in/)
    await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Investor secret' })
    const h = (await inject('GET', '/api/holds', rv))
      .json()
      .holds.find((x: { target_id: string; released_at: string | null }) => x.target_id === deal && !x.released_at)
    expect(h.reason).toBeNull()
    expect((await inject('POST', `/api/holds/${h.id}/release`, rv, {})).json().error).toMatch(/stake/)
    // an investment that has ended, with money still to sort out, is still a stake (Codex round 3); last, as an end is one-way
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = now() WHERE id = $1", [p])
    const ended = await inject('POST', `/api/review/participations/${p}/receipts`, rv, {
      amount_minor: '100',
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '1',
    })
    expect(ended.json().error).toMatch(/invest in/)
  })

  it('TC-ENT-01 another entity ends the invitation with the commitment; KYC running out after signing does not send it back', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    await sign(u, p)
    await t.owner.query("UPDATE kyc_case SET expires_on = '2026-01-01' WHERE entity_id = $1", [entity])
    expect((await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0].status).toBe('to_pay')
    expect((await instructions(u, p)).statusCode).toBe(200)
    await t.owner.query("UPDATE kyc_case SET expires_on = '2029-01-01' WHERE entity_id = $1", [entity])
    await inject('PUT', `/api/entities/${entity}`, u, {
      fields: { full_name: 'Fay Other', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
      parties: [],
    })
    expect((await mailTo(u.email)).at(-1)!.subject).toMatch(/do not send money/i)
    expect((await inject('POST', `/api/review/participations/${p}/identity`, reviewer, { decision: 'other_entity', reason: 'A new company' })).statusCode).toBe(
      200,
    )
    expect(await count("SELECT count(*) AS n FROM deal_invitation WHERE user_id = $1 AND state = 'active'", [u.id])).toBe(0)
    expect((await inject('GET', `/api/my/deals/${deal}`, u)).statusCode).toBe(404)
  })

  it('TC-STAT-01 staff and lead see the status from the real facts; a refusal reads as with the operator', async () => {
    const deal = await liveDeal(lead)
    const email = unique('realstat')
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Real Stat,${email},5000` })
    const u = await person(email, await open(tokenOf(await urlOf(deal, (await links(deal)).find((l) => l.carry_bps === 2000)!.id))))
    await inject('POST', '/api/invite/accept', u, {})
    await qualify(u)
    const e = await newEntity(u)
    await commit(u, deal, e, '1000000')
    const staffView = (await inject('GET', `/api/review/deals/${deal}/participations`, reviewer)).json().participations[0]
    expect(staffView.status).toBe('verifying')
    expect((await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows[0].status).toBe('verifying')
    await t.owner.query("UPDATE participation SET outcome = 'rejected_kyc', ended_at = now() WHERE user_id = $1", [u.id])
    expect((await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows[0].status_label).toBe('With the operator')
  })

  it('TC-PIP-02 sending refuses a plan other than the one previewed', async () => {
    const deal = await liveDeal(lead)
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Plan Person,${unique('plan')},1` })
    const row = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows[0]
    const ls = await links(deal)
    const zero = ls.find((l) => l.carry_bps === 0)!
    const twenty = ls.find((l) => l.carry_bps === 2000)!
    // the same row twice is refused before anything is planned
    expect(
      (
        await inject('POST', `/api/deals/${deal}/pipeline/preview`, lead, {
          entries: [
            { id: row.id, link_id: zero.id },
            { id: row.id, link_id: zero.id },
          ],
        })
      ).statusCode,
    ).toBe(400)
    const prev = (await inject('POST', `/api/deals/${deal}/pipeline/preview`, lead, { entries: [{ id: row.id, link_id: zero.id }] })).json()
    expect(
      (
        await inject('POST', `/api/deals/${deal}/pipeline/invite`, lead, {
          entries: [{ id: row.id, link_id: twenty.id }],
          confirm_count: 1,
          plan_sha256: prev.plan_sha256,
        })
      ).json().error,
    ).toMatch(/changed/)
    expect(
      (
        await inject('POST', `/api/deals/${deal}/pipeline/invite`, lead, {
          entries: [{ id: row.id, link_id: zero.id }],
          confirm_count: 1,
          plan_sha256: prev.plan_sha256,
        })
      ).json().sent,
    ).toBe(1)
  })

  it('TC-FEE-11 a quote for a changed amount replaces the old commitment in the estimate', async () => {
    // a £100,000 target: replacing £60,000 with £80,000 leaves £80,000 in, under the target; counting both would be £140,000
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, allocation_minor: '10000000' } })
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '6000000')
    const p = await pid(u, deal)
    const fresh = (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: '8000000', replacing: p })).json()
    const added = (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: '8000000' })).json()
    // fee at the target is the £4,000 minimum: £4,000 × 80/100 = £3,200 against £4,000 × 80/140
    expect(fresh.expected_minor).toBe('7680000')
    expect(added.expected_minor).toBe(String(8000000n - (400000n * 8000000n * 2n + 14000000n) / (14000000n * 2n)))
  })
})

describe('the route-by-condition gate matrix (TC-GATE-02, TC-GATE-03)', () => {
  type Condition = [string, (u: Client) => Promise<void>, ('cobs' | undefined)?]
  const conditions: Condition[] = [
    ['no statement', async (u) => void (await t.owner.query('DELETE FROM eligibility_statement WHERE user_id = $1', [u.id]))],
    [
      'statement expired',
      async (u) => void (await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])),
    ],
    [
      'renewed as none of these',
      async (u) => {
        await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])
        const page = (await inject('GET', '/api/eligibility', u)).json()
        expect(
          (
            await inject('POST', '/api/eligibility/statement', u, {
              answers: { category: 'neither' },
              signed_name: 'Fay Fictional',
              shown_sha256: page.shown_sha256,
            })
          ).statusCode,
        ).toBe(200)
      },
    ],
    ['assessment not passed', async (u) => void (await t.owner.query('UPDATE assessment_attempt SET passed = false WHERE user_id = $1', [u.id]))],
    ['warning block not confirmed', async (u) => void (await t.owner.query("UPDATE warning_ack SET legal_text_sha256 = 'x' WHERE user_id = $1", [u.id]))],
    // under the COBS pack (a deal keeps the pack it was launched under, so the deal is launched under COBS): R-ELG-06
    [
      'COBS, cooling-off not over',
      async (u) => {
        // a wait that has not run its 24 hours, so the choice to continue is not open yet
        await t.owner.query("UPDATE cooling_off SET started_at = $2::timestamptz - interval '1 hour', ends_at = $2::timestamptz + interval '23 hours', decision = NULL WHERE user_id = $1", [
          u.id,
          clock.toISOString(),
        ])
        expect((await inject('GET', '/api/eligibility', u)).json()).toMatchObject({ next: 'cooling_off_decision', cooling_off_over: false, qualified: false })
      },
      'cobs',
    ],
    [
      'COBS, assessment locked',
      async (u) => {
        // the pass taken away, then the second failure through the route locks the assessment
        await t.owner.query('UPDATE assessment_attempt SET passed = false WHERE user_id = $1', [u.id])
        expect((await answerAssessment(u, false)).locked_until).toBeTruthy()
        expect((await inject('POST', '/api/eligibility/assessment/start', u)).statusCode).toBe(409)
        const e = (await inject('GET', '/api/eligibility', u)).json()
        expect(e).toMatchObject({ next: 'assessment', qualified: false })
        expect(e.assessment_locked_until).toBeTruthy()
      },
      'cobs',
    ],
  ]

  /** COBS through its routes: request, personalised warning, classification, assessment; the 24 hours pass; continue. */
  async function qualifyCobs(u: Client) {
    expect((await inject('POST', '/api/eligibility/request', u, {})).statusCode).toBe(200)
    let e = (await inject('GET', '/api/eligibility', u)).json()
    expect(e.next).toBe('personalised_warning')
    expect(
      (await inject('POST', '/api/eligibility/warning', u, { kind: 'personalised_warning', decision: 'continue', shown_sha256: e.shown_sha256 })).statusCode,
    ).toBe(200)
    e = (await inject('GET', '/api/eligibility', u)).json()
    expect(e.next).toBe('classification')
    const net = { category: 'high_net_worth', high_net_worth: { income: { yes: true, amount_minor: '10000000' }, net_assets: { yes: false } } }
    const s = await inject('POST', '/api/eligibility/statement', u, { answers: net, signed_name: 'Fay Fictional', shown_sha256: e.shown_sha256 })
    expect(s.json().qualifies).toBe(true)
    expect((await answerAssessment(u, true)).passed).toBe(true)
    expect((await inject('POST', '/api/eligibility/cooling-off', u, { decision: 'continue' })).statusCode).toBe(409) // not 24 hours yet
    await t.owner.query("UPDATE cooling_off SET started_at = started_at - interval '25 hours', ends_at = ends_at - interval '25 hours' WHERE user_id = $1", [u.id])
    expect((await inject('POST', '/api/eligibility/cooling-off', u, { decision: 'continue' })).statusCode).toBe(200)
    expect((await inject('GET', '/api/eligibility', u)).json().qualified).toBe(true)
  }
  /** One attempt under the active pack, every answer right or every answer wrong. */
  async function answerAssessment(u: Client, right: boolean): Promise<{ passed: boolean; locked_until: string | null }> {
    const a = (await inject('POST', '/api/eligibility/assessment/start', u)).json()
    const pack = (
      await t.owner.query<{ content: { assessment: { questions: Array<{ id: string; correct_option: number; options: unknown[] }> } } }>(
        'SELECT r.content FROM regime_pack r JOIN instance_profile i ON i.active_pack_id = r.id',
      )
    ).rows[0]!.content
    const answers = Object.fromEntries(
      a.questions.map((q: { id: string }) => {
        const x = pack.assessment.questions.find((y) => y.id === q.id)!
        return [q.id, right ? x.correct_option : (x.correct_option + 1) % x.options.length]
      }),
    )
    return (await inject('POST', '/api/eligibility/assessment/answer', u, { attempt_id: a.id, answers })).json()
  }

  it.each(conditions)(
    'TC-GATE-02 / TC-GATE-03 %s: every new step refused with no deal content; the signed document and the issued instruction still served',
    async (_name, apply, pack) => {
      if (pack === 'cobs') {
        const fpo = (await t.owner.query<{ active_pack_id: string }>('SELECT active_pack_id FROM instance_profile')).rows[0]!.active_pack_id
        const cobs = (await t.owner.query<{ id: string }>("SELECT id FROM regime_pack WHERE key = 'uk-cobs-template' ORDER BY version DESC LIMIT 1")).rows[0]!.id
        await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [cobs])
        onTestFinished(async () => void (await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [fpo])))
      }
      const deal = await liveDealWithPdf(lead, await onePagePdf())
      const { u, entity } = await investor(deal, pack === 'cobs' ? { qualify: qualifyCobs, byAddress: true } : {})
      // a second entity, committed and unsigned, for the signing routes
      const second = await newEntity(u, 'Fay Second')
      await passKyc(second)
      await commit(u, deal, entity, '1000000')
      await commit(u, deal, second, '500000')
      const parts = (await inject('GET', `/api/my/deals/${deal}`, u)).json().participations as Array<{ id: string; entity: { id: string } }>
      const p = parts.find((x) => x.entity.id === entity)!.id
      const unsigned = parts.find((x) => x.entity.id === second)!.id
      await sign(u, p)
      expect((await instructions(u, p)).statusCode).toBe(200)
      // money in, so a renewal that does not qualify leaves it to the operator rather than ending it (R-ELG-03)
      await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
        amount_minor: '100',
        received_on: '2026-11-10',
        payer_name: 'Fay Fictional',
        payer_account: '1',
      })
      const sheet = (await inject('GET', `/api/my/participations/${unsigned}/deal-sheet`, u)).json()
      // the commit probe is a whole, valid commitment: a fresh KYC-passed entity and the deal's own link, quoted before the
      // condition; the same body for another fresh entity is accepted while the condition is off (fresh review 3)
      const [fresh, control] = [await newEntity(u, 'Fay Third'), await newEntity(u, 'Fay Fourth')]
      await passKyc(fresh)
      await passKyc(control)
      const q = (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: '1000000' })).json()
      const commitBody = (e: string) => ({ entity_id: e, commitment_minor: '1000000', quoted_due_minor: q.due_minor, terms_link_id: q.terms_link_id })
      const accepted = await inject('POST', `/api/my/deals/${deal}/commit`, u, commitBody(control))
      expect(accepted.statusCode, accepted.body).toBe(200)
      // the other gated steps, each shown to work before the condition (Codex group B r1 #6): the deal's document, a change to
      // a commitment quoted now, the amount-proposal and reconfirmation screens, the updates
      const controlPart = (await inject('GET', `/api/my/deals/${deal}`, u)).json().participations.find((x: { entity: { id: string } }) => x.entity.id === control).id as string
      const changeBody = async (amount: string) => ({
        commitment_minor: amount,
        quoted_due_minor: (await inject('POST', `/api/my/deals/${deal}/quote`, u, { commitment_minor: amount })).json().due_minor as string,
      })
      const changed = await inject('PUT', `/api/my/participations/${controlPart}/commitment`, u, await changeBody('1500000'))
      expect(changed.statusCode, changed.body).toBe(200)
      const raise = await changeBody('2000000')
      const doc = await dealDoc(deal)
      const steps: Array<[string, string, unknown, string]> = [
        ['GET', `/api/my/deals/${deal}/files/${doc}`, undefined, 'Not found.'],
        ['PUT', `/api/my/participations/${controlPart}/commitment`, raise, NEUTRAL],
        ['GET', `/api/my/participations/${p}/amount-proposal`, undefined, NEUTRAL],
        ['GET', `/api/my/participations/${p}/reconfirmation`, undefined, NEUTRAL],
        ['GET', `/api/my/deals/${deal}/updates`, undefined, NEUTRAL],
      ]
      for (const [m, url] of steps.filter(([m]) => m === 'GET')) expect((await inject(m, url, u)).statusCode, `before: ${m} ${url}`).toBe(200)
      // the four decisions, with whole bodies: before the condition each gets past the gate to its own "ended" answer (nothing
      // is open), so after it the gate's refusal is the gate's (Codex group B r2 #5)
      const decisions: Array<[string, unknown, string]> = [
        [`/api/my/participations/${p}/amount-proposal/accept`, { proposal_id: randomUUID(), quoted_due_minor: '1000000' }, PROPOSAL_ENDED],
        [`/api/my/participations/${p}/amount-proposal/decline`, { proposal_id: randomUUID() }, PROPOSAL_ENDED],
        [`/api/my/participations/${p}/reconfirmation/agree`, { reconfirmation_id: randomUUID(), agree: true }, RECONFIRM_ENDED],
        [`/api/my/participations/${p}/reconfirmation/decline`, { reconfirmation_id: randomUUID() }, RECONFIRM_ENDED],
      ]
      for (const [url, body, ended] of decisions) {
        const r = await inject('POST', url, u, body)
        expect([r.statusCode, r.json().error], `before: POST ${url}`).toEqual([409, ended])
      }
      // money on the other parts probed too, so a renewal that does not qualify leaves every one of them active and each probe
      // below reaches the gate rather than an ended part (Codex group B r2 #6)
      for (const part of [controlPart, unsigned]) {
        const r = await inject('POST', `/api/review/participations/${part}/receipts`, reviewer, { amount_minor: '100', received_on: '2026-11-10', payer_name: 'Fay Fictional', payer_account: '1' })
        expect(r.statusCode, r.body).toBe(200)
      }
      await apply(u)
      expect(await count("SELECT count(*) AS n FROM participation WHERE id = ANY($1::uuid[]) AND outcome = 'active'", [[p, controlPart, unsigned]])).toBe(3)
      const refused: Array<[string, string, unknown, string]> = [
        ['GET', `/api/my/deals/${deal}`, undefined, NEUTRAL],
        ['POST', `/api/my/deals/${deal}/quote`, { commitment_minor: '1000000' }, NEUTRAL],
        ['POST', `/api/my/deals/${deal}/commit`, commitBody(fresh), NEUTRAL],
        ['GET', `/api/my/participations/${unsigned}/deal-sheet`, undefined, NEUTRAL],
        [
          'POST',
          `/api/my/participations/${unsigned}/sign`,
          { agree: true, signed_name: 'Fay Fictional', document_sha256: sheet.document_sha256 ?? 'a'.repeat(64) },
          'This cannot be signed now.',
        ],
        ...steps,
        ...decisions.map(([url, body]): [string, string, unknown, string] => ['POST', url, body, NEUTRAL]),
      ]
      for (const [m, url, body, error] of refused) {
        const r = await inject(m, url, u, body)
        // the gate's own refusal, not any refusal (a stale quote would also be one)
        expect([404, 409], `${m} ${url}`).toContain(r.statusCode)
        expect(r.json().error, `${m} ${url}`).toBe(error)
        expect(holdsNoSeed(r.body), `${m} ${url}`).toBe(true)
      }

      expect((await inject('GET', '/api/my/deals', u)).json().deals[0]).toMatchObject({ visible: false, name: null, company: null })
      // the narrow exceptions (§5.5)
      expect((await inject('GET', `/api/my/participations/${p}/signed`, u)).statusCode).toBe(200)
      const kept = await instructions(u, p)
      expect(kept.statusCode).toBe(200)
      expect(kept.json().warning.text).toMatch(/PLACEHOLDER/)
      const pdf = await inject('GET', `/api/my/participations/${p}/instructions.pdf`, u)
      expect((await pdfText(pdf.rawPayload)).join(' ')).toContain('PLACEHOLDER')
    },
  )
})

describe('fixes from Codex round 3', () => {
  it('TC-CMP-03 a link whose terms the switches no longer allow is given to nobody new', async () => {
    const deal = await liveDeal(lead)
    const fee = (
      await inject('POST', `/api/deals/${deal}/links`, lead, {
        kind: 'terms_only',
        carry_bps: 0,
        fee: { kind: 'percent', bps: 400, mode: 'on_top' },
        reason: 'x',
        confirm: true,
      })
    ).json().id
    const first = unique('termsonly')
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: first, link_id: fee })).statusCode).toBe(200)
    // the first person accepts, so the link stays on for them when the switch is tightened
    const token = /token=([\w-]+)/.exec((await mailTo(first))[0]!.body)![1]!
    const bound = await person(first, await open(token))
    expect((await inject('POST', '/api/invite/accept', bound, {})).json().results[0].result).toBe('invited')
    const pol = (await inject('GET', '/api/admin/policy', admin)).json()
    await inject('PUT', '/api/admin/policy', admin, { ...pol, version: undefined, per_link_terms: false })
    try {
      expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: unique('second'), link_id: fee })).json().error).toMatch(/current settings/)
    } finally {
      const asked = await inject('PUT', '/api/admin/policy', admin, { ...pol, version: undefined, per_link_terms: true })
      if (asked.json().requestId) await inject('POST', `/api/requests/${asked.json().requestId}/approve`, admin, {})
    }
  })

  it('TC-LNK-10 a pending invitation survives a refusal for now, and is accepted after the pause ends', async () => {
    const deal = await liveDeal(lead)
    const cookie = await open(tokenOf(await urlOf(deal, (await links(deal)).find((l) => l.carry_bps === 2000)!.id)))
    await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Wait' })
    const u = await person(unique('waits'), cookie)
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).toBe('held')
    const h = (await inject('GET', '/api/holds', reviewer2))
      .json()
      .holds.find((x: { target_id: string; released_at: string | null }) => x.target_id === deal && !x.released_at)
    await inject('POST', `/api/holds/${h.id}/release`, reviewer2, {})
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).toBe('invited')
  })

  it('TC-LNK-07 an invitation that was replaced cannot be resent again', async () => {
    const deal = await liveDeal(lead)
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    const first = (await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: unique('resend'), link_id: link.id })).json().id
    expect((await inject('POST', `/api/deals/${deal}/targeted/${first}/resend`, lead, {})).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/targeted/${first}/resend`, lead, {})).json().error).toMatch(/replaced already/)
  })

  it('TC-ELG-03 a renewal as none of these ends unpaid commitments and voids their instructions, with a mail', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    await sign(u, p)
    const page = (await instructions(u, p)).json()
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])
    const e = (await inject('GET', '/api/eligibility', u)).json()
    await inject('POST', '/api/eligibility/statement', u, { answers: { category: 'neither' }, signed_name: 'Fay Fictional', shown_sha256: e.shown_sha256 })
    expect((await t.owner.query('SELECT outcome FROM participation WHERE id = $1', [p])).rows[0].outcome).toBe('withdrawn')
    expect((await inject('GET', `/api/instructions/verify?token=${new URL(page.verify_url, 'http://x').searchParams.get('token')}`)).json().valid).toBe(false)
    expect((await mailTo(u.email)).at(-1)!.subject).toMatch(/do not send money/i)
    // the app role cannot make the old issue valid again, nor change why it was voided
    await expect(t.app.query('UPDATE issued_instruction SET voided_at = NULL, void_reason = NULL WHERE participation_id = $1', [p])).rejects.toThrow(/stays void/)
    await expect(t.app.query("UPDATE issued_instruction SET void_reason = 'other' WHERE participation_id = $1", [p])).rejects.toThrow(/stays void/)
  })

  it('TC-LNK-07 / TC-LNK-05 / TC-CMP-01 every end is one-way: the app role cannot revive an invitation, invite, link, commitment, release or removal (Codex round 9)', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    const ti = (await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: unique('oneway'), link_id: link.id })).json().id
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Ann\t${unique('pipe')}\t10000\tdefault\n` })
    const hold = randomUUID()
    await t.owner.query("INSERT INTO compliance_hold (id, level, target_id, reason, applied_by) VALUES ($1, 'deal', $2, 'r', $3)", [hold, deal, lead.id])
    // each ended the way the app ends it: set once
    await t.owner.query('UPDATE targeted_invite SET consumed_at = now(), consumed_by = $2, revoked_at = now() WHERE id = $1', [ti, u.id])
    await t.owner.query("UPDATE deal_invitation SET state = 'passed', ended_at = now(), second_link_seen_at = now() WHERE deal_id = $1", [deal])
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = now() WHERE id = $1", [p])
    await t.owner.query("UPDATE invite_link SET disabled_at = now(), disabled_reason = 'lead', terms_approved_at = now(), terms_approved_by = $2 WHERE id = $1", [link.id, reviewer.id])
    await t.owner.query('UPDATE compliance_hold SET released_at = now(), released_by = $2 WHERE id = $1', [hold, reviewer.id])
    await t.owner.query('UPDATE pipeline_entry SET removed_at = now() WHERE deal_id = $1', [deal])
    const refused: Array<[string, unknown[], RegExp]> = [
      ['UPDATE targeted_invite SET consumed_at = NULL, consumed_by = NULL WHERE id = $1', [ti], /stays used/],
      ['UPDATE targeted_invite SET consumed_by = $2 WHERE id = $1', [ti, lead.id], /stays used/],
      ['UPDATE targeted_invite SET revoked_at = NULL WHERE id = $1', [ti], /stays revoked/],
      ["UPDATE deal_invitation SET state = 'active', ended_at = NULL WHERE deal_id = $1", [deal], /stays ended/],
      ["UPDATE deal_invitation SET state = 'revoked' WHERE deal_id = $1", [deal], /stays ended/],
      ['UPDATE deal_invitation SET second_link_seen_at = NULL WHERE deal_id = $1', [deal], /stays seen/],
      ["UPDATE participation SET outcome = 'active', ended_at = NULL WHERE id = $1", [p], /stays ended/],
      ['UPDATE invite_link SET disabled_at = NULL, disabled_reason = NULL WHERE id = $1', [link.id], /stays disabled/],
      ['UPDATE invite_link SET terms_approved_by = $2 WHERE id = $1', [link.id, lead.id], /stays as given/],
      ['UPDATE compliance_hold SET released_at = NULL, released_by = NULL WHERE id = $1', [hold], /stays as recorded/],
      ['UPDATE compliance_hold SET single_admin_exception = true WHERE id = $1', [hold], /stays as recorded/],
      ['UPDATE pipeline_entry SET removed_at = NULL WHERE deal_id = $1', [deal], /stays removed/],
    ]
    for (const [sql, args, err] of refused) await expect(t.app.query(sql, args), sql).rejects.toThrow(err)
    // what is not an end still changes
    await t.app.query('UPDATE targeted_invite SET sent_count = sent_count + 1 WHERE id = $1', [ti])
  })

  it('TC-ELG-03 a statement under another regime that does not qualify leaves a commitment under this regime alone', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    await sign(u, p)
    const page = (await instructions(u, p)).json()
    const fpo = (await t.owner.query<{ active_pack_id: string }>('SELECT active_pack_id FROM instance_profile')).rows[0]!.active_pack_id
    const cobs = (await t.owner.query<{ id: string }>("SELECT id FROM regime_pack WHERE key = 'uk-cobs-template' ORDER BY version DESC LIMIT 1")).rows[0]!.id
    await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [cobs])
    try {
      await inject('POST', '/api/eligibility/request', u, {})
      let e = (await inject('GET', '/api/eligibility', u)).json()
      expect(e.next).toBe('personalised_warning')
      await inject('POST', '/api/eligibility/warning', u, { kind: 'personalised_warning', decision: 'continue', shown_sha256: e.shown_sha256 })
      e = (await inject('GET', '/api/eligibility', u)).json()
      expect(e.next).toBe('classification')
      const r = await inject('POST', '/api/eligibility/statement', u, { answers: { category: 'neither' }, signed_name: 'Fay Fictional', shown_sha256: e.shown_sha256 })
      expect(r.json().qualifies).toBe(false)
    } finally {
      await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [fpo])
    }
    expect((await t.owner.query('SELECT outcome FROM participation WHERE id = $1', [p])).rows[0].outcome).toBe('active')
    expect((await inject('GET', `/api/instructions/verify?token=${new URL(page.verify_url, 'http://x').searchParams.get('token')}`)).json().valid).toBe(true)
  })

  it('TC-SIG-04 a recorded deed is kept with a hash of exactly what is kept', async () => {
    await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deed for {investor_name}: {breakdown}', needs_deed: true })
    try {
      const deal = await liveDeal(lead)
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).statusCode).toBe(200)
      const r = (
        await t.owner.query<{ document: string; document_sha256: string }>(
          'SELECT document, document_sha256 FROM signature_record WHERE participation_id = $1',
          [p],
        )
      ).rows[0]!
      const { createHash } = await import('node:crypto')
      expect(createHash('sha256').update(r.document, 'utf8').digest('hex')).toBe(r.document_sha256)
    } finally {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.',
        needs_deed: false,
      })
    }
  })
})

describe('fixes from Codex round 4', () => {
  /** A new version of the active pack with its own warning wording, made active; returns a function to switch back. */
  async function packWithNewWarning(extra = ' Second wording.'): Promise<{ id: string; restore: () => Promise<void> }> {
    const { insertPack } = await import('../store/packs.ts')
    const before = (await t.owner.query<{ active_pack_id: string }>('SELECT active_pack_id FROM instance_profile')).rows[0]!.active_pack_id
    const content = (
      await t.owner.query<{ content: { version: number; legal_texts: Array<{ text_key: string; body: string }> } & Record<string, unknown> }>(
        'SELECT content FROM regime_pack WHERE id = $1',
        [before],
      )
    ).rows[0]!.content
    const next = {
      ...content,
      version: content.version + 100 + n,
      legal_texts: content.legal_texts.map((x) => (x.text_key === 'promotion_warning' ? { ...x, body: `${x.body}${extra}` } : x)),
    }
    const id = await tx(t.app, (c) => insertPack(c, next as never, { builtIn: false, by: null }))
    await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [id])
    return { id, restore: async () => void (await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [before])) }
  }

  it('TC-PAGE-05 two deals whose warnings are worded differently: the list names neither company', async () => {
    const first = await liveDeal(lead)
    const { u } = await investor(first)
    const v2 = await packWithNewWarning()
    try {
      const second = await liveDeal(lead)
      await inject('POST', '/api/invite/accept', { ...u, cookie: `${u.cookie}; ${await open(tokenOf(await urlOf(second, (await links(second))[0]!.id)))}` }, {})
      // the new wording is confirmed too, so the person is qualified for both
      const w = (await inject('GET', '/api/eligibility', u)).json()
      expect(
        (await inject('POST', '/api/eligibility/warning', u, { kind: 'warning_block', decision: 'continue', shown_sha256: w.shown_sha256 })).statusCode,
      ).toBe(200)
      const list = (await inject('GET', '/api/my/deals', u)).json()
      expect(list.warning).toBeNull()
      expect(list.deals.every((d: { name: string | null; company: string | null }) => d.name === null && d.company === null)).toBe(true)
    } finally {
      await v2.restore()
    }
  })

  it('TC-SIG-02 a long warning and a sheet near its own limit: refused before signing, so every signed sheet downloads (Codex round 11)', async () => {
    const v2 = await packWithNewWarning(` ${'w'.repeat(110_000)}`)
    try {
      const terms = 'Investors attend the dinner. '.repeat(500)
      const custom = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: terms }] }] }
      const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, custom_terms: custom } })
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      // about 392,000 characters of sheet: inside the sheet limit, but not with a 110,000-character warning in front
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: `Sheet for {investor_name}. ${'{custom_terms} '.repeat(27)}`, needs_deed: false })
      try {
        const res = await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)
        // the sheet alone fits, so the message names the warning as well (owner 2026-11-11)
        expect(res.json().error).toMatch(/not together with the warning/)
        expect(res.json().error).toMatch(/warning texts in the regime pack/)
        // the lead's preview has no warning in front, so it is still shown
        expect((await inject('GET', `/api/deals/${deal}/deal-sheet-preview`, lead)).json().body).toContain('Sheet for')
      } finally {
        await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
          body: 'Deal sheet for {investor_name}: {amount_to_pay}, reference {reference}.',
          needs_deed: false,
        })
      }
      // the same deal with the usual template is offered as before
      expect((await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json().document).toContain('Deal sheet for')
    } finally {
      await v2.restore()
    }
  })

  it('TC-AUTHZ-01 staff with a stake in a deal see no money roster for it', async () => {
    const deal = await liveDeal(lead)
    const member = await staff(unique('rosterrev'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    expect((await inject('GET', `/api/review/deals/${deal}/participations`, member)).json().error).toMatch(/cannot see/)
    expect((await inject('GET', `/api/review/deals/${deal}/participations`, reviewer)).statusCode).toBe(200)
  })

  it('TC-LNK-07 a targeted invitation is used up even when the person was already invited', async () => {
    const deal = await liveDeal(lead)
    const { u } = await investor(deal)
    // a second set of terms the current settings allow: the default carry, kept for invitations sent to an address
    const other = (
      await inject('POST', `/api/deals/${deal}/links`, lead, { kind: 'terms_only', label: 'second', carry_bps: 2000, fee: { kind: 'none' }, confirm: true })
    ).json().id
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: u.email, link_id: other })).statusCode).toBe(200)
    const token = /token=([\w-]+)/.exec((await mailTo(u.email)).at(-1)!.body)![1]!
    const again = { ...u, cookie: `${u.cookie}; ${await open(token)}` }
    expect((await inject('POST', '/api/invite/accept', again, {})).json().results[0].result).toBe('already_invited')
    expect((await inject('POST', '/api/invite/open', undefined, { token })).statusCode).toBe(404)
  })
})

describe('fixes from Codex round 5', () => {
  it('TC-PAGE-01 / TC-SIG-02 a convertible’s cap and discount are on the page, and approved custom terms are on the page and in the signed sheet', async () => {
    const custom = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Investors attend the annual dinner.' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Payment is due in' }, { type: 'hard_break' }, { type: 'text', text: '30 days.' }] },
      ],
    }
    const deal = await liveDeal(lead, {
      terms: {
        ...draftFor('x').terms,
        instrument: 'safe',
        share_price_micros: undefined,
        pre_money_minor: undefined,
        cap_type: 'pre_money',
        cap_minor: '500000000',
        discount_bps: 2000,
        custom_terms: custom,
      },
    })
    const { u, entity } = await investor(deal)
    const k = (await inject('GET', `/api/my/deals/${deal}`, u)).json().key_terms
    expect(k).toMatchObject({ cap_type: 'pre_money', cap_minor: '500000000', discount_bps: 2000 })
    expect(JSON.stringify(k.custom_terms)).toContain('annual dinner')
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    const sheet = (await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)).json()
    expect(sheet.document).toContain('Custom terms of this deal:\nInvestors attend the annual dinner.')
    await sign(u, p)
    const doc = (await t.owner.query<{ document: string }>('SELECT document FROM signature_record WHERE participation_id = $1', [p])).rows[0]!.document
    expect(doc).toContain('annual dinner')
    // a line break typed in the terms is kept in what is signed
    expect(sheet.document).toContain('Payment is due in\n30 days.')
    expect(doc).toContain('Payment is due in\n30 days.')
  })

  it('TC-SIG-02 a template naming the custom terms many times is refused once filled in past the limit, before any PDF (Codex round 9)', async () => {
    const long = 'Investors attend the dinner. '.repeat(600)
    const custom = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: long }] }] }
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, custom_terms: custom } })
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: `Sheet for {investor_name}. ${'{custom_terms} '.repeat(30)}`, needs_deed: false })
    try {
      const res = await inject('GET', `/api/my/participations/${p}/deal-sheet`, u)
      expect(res.json().error).toMatch(/too long once filled in/)
      expect((await inject('GET', `/api/deals/${deal}/deal-sheet-preview`, lead)).json().error).toMatch(/too long once filled in/)
    } finally {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {amount_to_pay}, reference {reference}.',
        needs_deed: false,
      })
    }
  })

  it('TC-SIG-04 a deed cannot be sent for a sandbox deal stopped at the switch (R25)', async () => {
    await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deed for {investor_name}: {breakdown}', needs_deed: true })
    try {
      const deal = await liveDeal(lead)
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      // the deal went live before the switch: it is stopped for good
      await t.owner.query("UPDATE deal SET went_live_at = now() - interval '1 day' WHERE id = $1", [deal])
      await t.owner.query("UPDATE instance_profile SET real_since = now() - interval '1 hour'")
      try {
        expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).json().error).toMatch(/Nothing new/)
      } finally {
        await t.owner.query('UPDATE instance_profile SET real_since = NULL')
      }
    } finally {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.',
        needs_deed: false,
      })
    }
  })

  it('TC-LNK-10 registering again on an unconfirmed address keeps the invitation opened this time', async () => {
    const deal = await liveDeal(lead)
    const email = unique('again')
    // first registration, with no invitation, never confirmed
    expect((await inject('POST', '/api/register', undefined, { first_name: 'Fay', last_name: 'Fictional', email, password: PW })).statusCode).toBe(200)
    const cookie = await open(tokenOf(await urlOf(deal, (await links(deal))[0]!.id)))
    const r = await inject('POST', '/api/register', undefined, { first_name: 'Fay', last_name: 'Fictional', email, password: PW }, cookie)
    const token = new URL(r.json().sandbox_link, 'http://x').searchParams.get('token')!
    expect((await inject('POST', '/api/verify-email', undefined, { token, password: PW })).statusCode).toBe(200)
    // signed in elsewhere, with no cookie: the invitation is still there
    const u = await login(email)
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).toBe('invited')
  })

  it('TC-LNK-04 an opened invitation is kept and ended on the clock that dated it, the app’s: someone else opening a link does not sweep it while the database’s clock is ahead; just before 30 days it is kept, at 30 days it is gone, swept or not (Codex r7 V4, V7)', async () => {
    const saved = clock
    try {
      // the app's clock 40 days behind the database's: an invitation dated by the app runs out, by the database's clock, before it is made
      const base = new Date(Date.now() - 40 * 86_400_000)
      clock = base
      const deal = await liveDeal(lead)
      const link = (await links(deal))[0]!.id
      const opening = async (cookie?: string) => {
        const r = await inject('POST', '/api/invite/open', undefined, { token: tokenOf(await urlOf(deal, link)) }, cookie)
        expect(r.statusCode, r.body).toBe(200)
        return `bulma_invite=${r.cookies.find((c) => c.name === 'bulma_invite')!.value}`
      }
      const kept = await opening()
      const late = await opening()
      const end = new Date(base.getTime() + 30 * 86_400_000)
      const unattached = () => count('SELECT count(*) AS n FROM pending_invite WHERE expires_at = $1 AND user_id IS NULL', [end.toISOString()])
      expect(await unattached()).toBe(2)
      // a second before 30 days: someone else opening a link sweeps neither, and registering attaches it
      clock = new Date(end.getTime() - 1000)
      await opening()
      expect(await unattached()).toBe(2)
      const u = await person(unique('clock'), kept)
      expect((await inject('POST', '/api/invite/accept', u, {})).json().results).toEqual([{ deal_code: expect.any(String), result: 'invited' }])
      expect(await unattached()).toBe(1)
      // at 30 days, not yet swept: registering does not attach it, nor does registering the same unconfirmed address again
      clock = end
      const v = await person(unique('late'), late)
      expect(await unattached()).toBe(1)
      expect((await inject('POST', '/api/invite/accept', v, {})).json().results).toEqual([])
      const again = unique('again')
      const register = (cookie?: string) => inject('POST', '/api/register', undefined, { first_name: 'Fay', last_name: 'Fictional', email: again, password: PW }, cookie)
      expect((await register()).statusCode).toBe(200)
      expect((await register(late)).statusCode).toBe(200)
      expect(await unattached()).toBe(1)
      // the same browser opening it again at that instant gets a new invitation, not the old one registration would ignore; the old one is swept
      const reopened = await opening(late)
      expect(reopened).not.toBe(late)
      expect(await unattached()).toBe(0)
      expect(await count('SELECT count(*) AS n FROM pending_invite WHERE expires_at <= $1', [clock.toISOString()])).toBe(0)
    } finally {
      clock = saved
    }
  })

  it('TC-GATE-01 / TC-ELG-05 the invitation page carries the pack’s preparation, with no deal content', async () => {
    const deal = await liveDeal(lead)
    const r = await inject('POST', '/api/invite/open', undefined, { token: tokenOf(await urlOf(deal, (await links(deal))[0]!.id)) })
    expect(r.json().preparation).toMatchObject({
      steps: expect.any(Number),
      individual: expect.stringMatching(/PLACEHOLDER/),
      company: expect.stringMatching(/PLACEHOLDER/),
    })
    expect(holdsNoSeed(r.body)).toBe(true)
  })
})

describe('fixes from Codex round 6', () => {
  const deedTemplate = (body: string) => inject('PUT', '/api/admin/templates/deal-sheet', admin, { body, needs_deed: true })
  const resetTemplate = () =>
    inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.', needs_deed: false })

  it('TC-SIG-04 / TC-SIG-06 a deed sent and not yet signed is not a signed document; once recorded it is, and it is never replaced', async () => {
    await deedTemplate('Deed for {investor_name}: {breakdown}')
    try {
      const deal = await liveDeal(lead)
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      // the investor holds no signed document yet, and the list does not say so
      expect((await inject('GET', `/api/my/participations/${p}/signed`, u)).json().error).toMatch(/Not found/)
      const listed = (await inject('GET', '/api/my/participations', u)).json().participations.find((x: { id: string }) => x.id === p)
      expect(listed.signed).toBe(false)
      // the reviewer can download exactly what was saved, to send it out
      const sent = await inject('GET', `/api/review/participations/${p}/deed`, reviewer)
      expect(sent.statusCode).toBe(200)
      expect(sent.headers['content-type']).toMatch(/pdf/)
      const roster = (await inject('GET', `/api/review/deals/${deal}/participations`, reviewer)).json().participations
      expect(roster.find((x: { id: string }) => x.id === p).deed_status).toBe('sent')
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).statusCode).toBe(200)
      expect((await inject('GET', `/api/my/participations/${p}/signed`, u)).statusCode).toBe(200)
      const rec = (
        await t.owner.query<{ signed_name: string }>('SELECT signed_name FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [p])
      ).rows[0]!
      expect(rec.signed_name).toMatch(/^Signed outside this site; recorded by /)
      // an executed deed is not replaced by sending another
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).json().error).toMatch(/already signed/)
      expect((await inject('GET', `/api/my/participations/${p}/signed`, u)).statusCode).toBe(200)
    } finally {
      await resetTemplate()
    }
  })

  it('TC-SIG-04 a dated deed sent one day is recorded on the next, against the date it carried', async () => {
    await deedTemplate('Deed for {investor_name} dated {date}: {breakdown}')
    const saved = clock
    try {
      const deal = await liveDeal(lead)
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      const day = clock.toISOString().slice(0, 10)
      clock = new Date(clock.getTime() + 24 * 3600_000)
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).statusCode).toBe(200)
      const doc = (
        await t.owner.query<{ document: string }>('SELECT document FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [p])
      ).rows[0]!.document
      expect(doc).toContain(`dated ${day}`)
    } finally {
      clock = saved
      await resetTemplate()
    }
  })

  it('TC-ENT-01 a deed only sent is not signed: when the entity changes the participation follows it, and the old deed cannot be recorded', async () => {
    await deedTemplate('Deed for {entity_name}: {breakdown}')
    try {
      const deal = await liveDeal(lead)
      const { u, entity } = await investor(deal)
      await commit(u, deal, entity, '1000000')
      const p = await pid(u, deal)
      expect((await inject('POST', `/api/review/participations/${p}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      const r = await inject('PUT', `/api/entities/${entity}`, u, {
        fields: { full_name: 'Fay Renamed', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
        parties: [],
      })
      expect(r.statusCode, r.body).toBe(200)
      expect((await t.owner.query('SELECT identity_review FROM participation WHERE id = $1', [p])).rows[0].identity_review).not.toBe('pending')
      // it follows the entity's new version, as an unsigned participation does
      const v = (
        await t.owner.query<{ pv: number; ev: number }>(
          'SELECT p.entity_version AS pv, e.current_version AS ev FROM participation p JOIN legal_entity e ON e.id = p.entity_id WHERE p.id = $1',
          [p],
        )
      ).rows[0]!
      expect(v.pv).toBe(v.ev)
      expect((await inject('POST', `/api/review/participations/${p}/deed-signed`, reviewer, {})).json().error).toMatch(/no longer current|identity/)
    } finally {
      await resetTemplate()
    }
  })

  it('TC-PIP-01 reviewers and admins read the expected-investor list, and cannot change it', async () => {
    const deal = await liveDeal(lead)
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Ann Staff,${unique('staffread')},10000` })
    for (const who of [reviewer, admin]) {
      const r = await inject('GET', `/api/deals/${deal}/pipeline`, who)
      expect(r.statusCode, r.body).toBe(200)
      expect(r.json().rows.map((x: { name: string }) => x.name)).toContain('Ann Staff')
      expect((await inject('POST', `/api/deals/${deal}/pipeline`, who, { text: `Bo Staff,${unique('staffwrite')},1` })).statusCode).not.toBe(200)
    }
  })

  it('TC-PIP-03 an invitation sent to a mistyped address is sent again to the right one; the old token stops and the row follows', async () => {
    const deal = await liveDeal(lead)
    const wrong = unique('typo')
    const right = unique('fixed')
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Cy Typo,${wrong},10000` })
    const row = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows.find((x: { name: string }) => x.name === 'Cy Typo')
    const link = (await links(deal))[0]!
    const entries = [{ id: row.id, link_id: link.id }]
    const plan = (await inject('POST', `/api/deals/${deal}/pipeline/preview`, lead, { entries })).json()
    expect((await inject('POST', `/api/deals/${deal}/pipeline/invite`, lead, { entries, confirm_count: 1, plan_sha256: plan.plan_sha256 })).json().sent).toBe(1)
    const first = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows.find((x: { id: string }) => x.id === row.id).targeted_invite
    expect((await inject('POST', `/api/deals/${deal}/targeted/${first}/resend`, lead, { email: right })).statusCode).toBe(200)
    const after = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows.find((x: { id: string }) => x.id === row.id)
    expect(after.email).toBe(right)
    expect(after.targeted_invite).not.toBe(first)
    expect((await t.owner.query('SELECT revoked_at FROM targeted_invite WHERE id = $1', [first])).rows[0].revoked_at).not.toBeNull()
    const token = /token=([\w-]+)/.exec((await mailTo(right))[0]!.body)![1]!
    const cy = await person(right, await open(token))
    expect((await inject('POST', '/api/invite/accept', cy, {})).json().results[0].result).toBe('invited')
  })

  it('TC-GATE-01 the invitation page’s overview is filled in, never shown with its slots', async () => {
    const deal = await liveDeal(lead)
    const r = await inject('POST', '/api/invite/open', undefined, { token: tokenOf(await urlOf(deal, (await links(deal))[0]!.id)) })
    const prep = r.json().preparation
    expect(prep.overview).toContain(`${prep.steps} steps in all`)
    expect(prep.overview).not.toMatch(/[{}]/)
  })
})

describe('fixes from Codex round 7', () => {
  it('TC-SIG-03 signature evidence cannot be rewritten by the application, except recording a sent deed once', async () => {
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    await commit(u, deal, entity, '1000000')
    const p = await pid(u, deal)
    await sign(u, p)
    const id = (await t.owner.query<{ id: string }>('SELECT id FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [p])).rows[0]!.id
    await expect(t.app.query("UPDATE signature_record SET signed_name = 'Someone else' WHERE id = $1", [id])).rejects.toThrow(/cannot change/)
    await expect(t.app.query("UPDATE signature_record SET signed_at = now() - interval '1 year' WHERE id = $1", [id])).rejects.toThrow(/cannot change/)
    await expect(t.app.query("UPDATE signature_record SET external_status = 'signed' WHERE id = $1", [id])).rejects.toThrow(/cannot change/)
    await t.app.query('UPDATE signature_record SET superseded_at = now() WHERE id = $1', [id])
    await expect(t.app.query('UPDATE signature_record SET superseded_at = NULL WHERE id = $1', [id])).rejects.toThrow(/stays superseded/)
    // a deed recorded as signed does not go back to sent
    await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deed for {investor_name}: {breakdown}', needs_deed: true })
    try {
      const d2 = await liveDeal(lead)
      const x = await investor(d2)
      await commit(x.u, d2, x.entity, '1000000')
      const q = await pid(x.u, d2)
      expect((await inject('POST', `/api/review/participations/${q}/deed-sent`, reviewer, {})).statusCode).toBe(200)
      expect((await inject('POST', `/api/review/participations/${q}/deed-signed`, reviewer, {})).statusCode).toBe(200)
      const deed = (await t.owner.query<{ id: string }>('SELECT id FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [q])).rows[0]!
        .id
      await expect(t.app.query("UPDATE signature_record SET external_status = 'sent' WHERE id = $1", [deed])).rejects.toThrow(/cannot change/)
      await expect(t.app.query("UPDATE signature_record SET signed_name = 'Again' WHERE id = $1", [deed])).rejects.toThrow(/cannot change/)
    } finally {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.',
        needs_deed: false,
      })
    }
  })

  it('TC-LNK-08 opening a link is limited per address and per token, and the same browser reuses what it holds', async () => {
    const deal = await liveDeal(lead)
    const token = tokenOf(await urlOf(deal, (await links(deal))[0]!.id))
    const from = (ip: string, cookie?: string) =>
      app.inject({ method: 'POST', url: '/api/invite/open', remoteAddress: ip, headers: cookie ? { cookie } : {}, payload: { token } })
    // the same browser opening again: one pending row, not one per click
    const first = await from(nextIp())
    const cookie = `bulma_invite=${first.cookies.find((c) => c.name === 'bulma_invite')!.value}`
    const rows = async () => Number((await t.owner.query('SELECT count(*) AS n FROM pending_invite')).rows[0].n)
    const before = await rows()
    for (let i = 0; i < 3; i++) expect((await from(nextIp(), cookie)).statusCode).toBe(200)
    expect(await rows()).toBe(before)
    // one address: refused past its limit, and nothing stored for the refused ones
    const ip = nextIp()
    for (let i = 0; i < 30; i++) expect((await from(ip, cookie)).statusCode).toBe(200)
    const refused = await from(ip)
    expect(refused.statusCode).toBe(429)
    expect(await rows()).toBe(before)
    // one token, from many addresses: refused past its own limit
    let last = 200
    for (let i = 0; i < 300 && last === 200; i++) last = (await from(nextIp(), cookie)).statusCode
    expect(last).toBe(429)
  })

  it('TC-PAGE-01 an approved deck embed is on the investor page while its site is allowed, and frames are allowed from those sites only', async () => {
    const { frameAllowing, CSP } = await import('./app.ts')
    expect(frameAllowing([])).toBe(CSP)
    expect(frameAllowing(['decks.example.test'])).toBe(`${CSP}; frame-src https://decks.example.test`)
    expect(frameAllowing(["x.test; script-src 'unsafe-inline'"])).toBe(CSP)
    const saved = (await t.owner.query<{ h: string[] }>('SELECT embed_hosts AS h FROM deal_config WHERE id = 1')).rows[0]!.h
    await t.owner.query("UPDATE deal_config SET embed_hosts = ARRAY['decks.example.test']")
    try {
      const deal = await liveDeal(lead, {
        files: { deck: { kind: 'link', url: 'https://decks.example.test/view/1', embed_url: 'https://decks.example.test/embed/1' } },
      })
      const { u } = await investor(deal)
      expect((await inject('GET', `/api/my/deals/${deal}`, u)).json().deck).toMatchObject({ embed_url: 'https://decks.example.test/embed/1' })
      // the operator stops allowing the site: the page no longer frames it, the plain link stays
      await t.owner.query('UPDATE deal_config SET embed_hosts = ARRAY[]::text[]')
      expect((await inject('GET', `/api/my/deals/${deal}`, u)).json().deck).toMatchObject({ embed_url: null, url: 'https://decks.example.test/view/1' })
    } finally {
      await t.owner.query('UPDATE deal_config SET embed_hosts = $1', [saved])
    }
  })

  it('TC-SIG-02 the lead previews the default deal sheet: the deal’s values and default terms, investor details left blank', async () => {
    // the shipped template is a placeholder: save the ordinary one, so the test does not rely on an earlier test having done so
    await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.', needs_deed: false })
    const deal = await liveDeal(lead)
    const r = await inject('GET', `/api/deals/${deal}/deal-sheet-preview`, lead)
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().body).toContain('Deal sheet for [investor name]')
    expect(r.json().body).not.toMatch(/[{}]/)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'deal_sheet.previewed' AND entity_id = $1", [deal])).toBeGreaterThan(0)
    expect(await count('SELECT count(*) AS n FROM participation WHERE deal_id = $1', [deal])).toBe(0)
    // nobody else on the deal: refused as not found
    const { u } = await investor(deal)
    expect((await inject('GET', `/api/deals/${deal}/deal-sheet-preview`, u)).json().error).toMatch(/not found/i)
  })

  it('TC-SIG-02 the preview shows the deal’s default carry, not the no-carry link launch also makes', async () => {
    // launch makes the no-carry link only while different terms per link are allowed; an earlier test may have turned that off
    const copy = (perLink: string) =>
      t.owner.query(
        `INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count)
         SELECT version + 1, ${perLink}, generic_links, bulk_promo, export_roles, reminder_count FROM operator_policy ORDER BY version DESC LIMIT 1`,
      )
    const was = (await t.owner.query<{ p: boolean }>('SELECT per_link_terms AS p FROM operator_policy ORDER BY version DESC LIMIT 1')).rows[0]!.p
    await copy('true')
    const deal = await liveDeal(lead)
    await copy(String(was))
    const defaults = (await links(deal)).filter((l) => l.is_default).map((l) => l.carry_bps)
    expect(defaults.sort()).toEqual([0, 2000])
    await inject('PUT', '/api/admin/templates/deal-sheet', admin, { body: 'Deal sheet: carry {carry}; fees {fee_terms}.', needs_deed: false })
    try {
      const body = (await inject('GET', `/api/deals/${deal}/deal-sheet-preview`, lead)).json().body
      expect(body).toContain('carry 20.00%')
      expect(body).toContain('fees No fee')
    } finally {
      await inject('PUT', '/api/admin/templates/deal-sheet', admin, {
        body: 'Deal sheet for {investor_name}: {breakdown}, reference {reference}.',
        needs_deed: false,
      })
    }
  })
})


describe('D4 durable mail queue (R23, R-NTF-02)', () => {
  // far ahead of the shared clock, so the sends after other requests leave these rows alone
  let ahead = new Date(clock.getTime() + 400 * 86_400_000)
  const later = () => (ahead = new Date(ahead.getTime() + 86_400_000))
  type Sent = { to: string; subject: string; body: string }
  const worker = (at: Date, send: (m: Sent) => Promise<unknown> = async () => undefined): OutboxDeps & { sent: Sent[] } => {
    const sent: Sent[] = []
    return {
      db: t.app,
      k: t.keyring,
      now: () => at,
      sent,
      mailer: async () => ({ send: async (m: Sent) => (await send(m), sent.push(m), { delivered: false }) }),
    }
  }
  const queued = (at: Date, m: QueuedMail) => tx(t.app, (c) => enqueue(c, t.keyring, at, m))
  const row = async (id: string) =>
    (
      await t.owner.query<{ status: string; cancel_reason: string | null; attempts: number; last_error: string | null; body_sealed: Buffer | null; next_attempt_at: Date; to_address: string }>(
        'SELECT status, cancel_reason, attempts, last_error, body_sealed, next_attempt_at, to_address FROM notification_outbox WHERE id = $1',
        [id],
      )
    ).rows[0]!
  const audited = async (id: string, action: string) => count('SELECT count(*) AS n FROM audit WHERE entity_id = $1 AND action = $2', [id, action])

  it('TC-NTF-02 a mail is written with its change: a refused change leaves none, a done one is sent and keeps no body', async () => {
    const deal = await liveDeal(lead)
    const link = (await links(deal))[0]!
    const email = unique('queued')
    const rows = () => count('SELECT count(*) AS n FROM notification_outbox WHERE lower(to_address) = lower($1)', [email])
    // refused inside the transaction (a link that is not this deal's): nothing queued
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email, link_id: randomUUID() })).statusCode).toBe(409)
    expect(await rows()).toBe(0)
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email, link_id: link.id })).statusCode).toBe(200)
    const r = (await t.owner.query<{ id: string; audience: string }>('SELECT id, audience FROM notification_outbox WHERE lower(to_address) = lower($1)', [email])).rows[0]!
    // decided again at every attempt as an invitation, not as a bare address
    expect(r.audience).toBe('invite')
    const done = await row(r.id)
    expect([done.status, done.attempts, done.body_sealed]).toEqual(['sent', 1, null])
    expect((await mailTo(email)).length).toBe(1)
  })

  it('TC-NTF-02 the body waits sealed: the sign-in link in it is not readable in the table', async () => {
    const at = later()
    const id = await queued(at, { audience: { kind: 'address' }, to: unique('sealed'), subject: 'Choose a new password', body: 'Choose a new password: /reset-password?token=SECRET-TOKEN-123' })
    const r = await row(id)
    expect(r.status).toBe('queued')
    expect(r.body_sealed!.toString('latin1')).not.toContain('SECRET-TOKEN-123')
    const w = worker(at)
    await drain(w)
    expect(w.sent.find((m) => m.subject === 'Choose a new password')!.body).toContain('SECRET-TOKEN-123')
    expect((await row(id)).body_sealed).toBeNull()
  })

  it('TC-NTF-02 decided again at the send: an invitation withdrawn or a deal paused after queueing is not sent, and why is kept', async () => {
    const deal = await liveDeal(lead)
    const link = (await links(deal))[0]!
    const email = unique('withdrawn')
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email, link_id: link.id })).statusCode).toBe(200)
    const invite = (await t.owner.query<{ id: string }>('SELECT id FROM targeted_invite WHERE lower(email) = lower($1)', [email])).rows[0]!.id
    const at = later()
    const m: QueuedMail = { audience: { kind: 'invite', inviteId: invite, dealId: deal }, to: email, subject: 'Invitation again', body: 'no content' }
    // paused after it was queued
    const paused = await queued(at, m)
    const hold = await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Checking' })
    expect(hold.statusCode).toBe(200)
    const w = worker(at)
    await drain(w)
    expect(w.sent.some((x) => x.to === email)).toBe(false)
    expect(await row(paused)).toMatchObject({ status: 'cancelled', cancel_reason: 'held', body_sealed: null })
    expect(await audited(paused, 'mail.cancelled')).toBe(1)
    const holdId = (await inject('GET', '/api/holds', reviewer)).json().holds.find((h: { target_id: string }) => h.target_id === deal).id
    expect((await inject('POST', `/api/holds/${holdId}/release`, reviewer2)).statusCode).toBe(200)
    // released again: it would go, until the invitation is withdrawn
    const open = await queued(at, m)
    const withdrawn = await queued(at, m)
    await drain(worker(at), 1)
    expect((await row(open)).status).toBe('sent')
    await t.owner.query('UPDATE targeted_invite SET revoked_at = now() WHERE id = $1', [invite])
    await drain(worker(at))
    expect(await row(withdrawn)).toMatchObject({ status: 'cancelled', cancel_reason: 'role_ended' })
  })

  it('TC-NTF-02 the current role and address are read at the send: a lead mail goes to the new address, and to nobody once they no longer lead', async () => {
    const deal = await liveDeal(lead)
    const at = later()
    const toLead = await queued(at, { audience: { kind: 'lead', userId: lead.id, dealId: deal }, to: lead.email, subject: 'For the lead', body: 'b' })
    const notLead = await queued(at, { audience: { kind: 'lead', userId: reviewer.id, dealId: deal }, to: reviewer.email, subject: 'Not the lead', body: 'b' })
    const w = worker(at)
    await drain(w)
    expect(w.sent.filter((m) => m.subject === 'For the lead').map((m) => m.to)).toEqual([lead.email])
    expect((await row(toLead)).status).toBe('sent')
    expect(await row(notLead)).toMatchObject({ status: 'cancelled', cancel_reason: 'role_ended' })
    // an account whose address changed after queueing
    const u = await person(unique('moved'))
    const moved = await queued(at, { audience: { kind: 'account', userId: u.id }, to: u.email, subject: 'Moved', body: 'b' })
    const fresh = unique('fresh')
    await t.owner.query('UPDATE user_account SET email = $2 WHERE id = $1', [u.id, fresh])
    const w2 = worker(at)
    await drain(w2)
    expect(w2.sent.filter((m) => m.subject === 'Moved').map((m) => m.to)).toEqual([fresh])
    expect((await row(moved)).to_address).toBe(u.email)
    await t.owner.query('UPDATE user_account SET email = $2 WHERE id = $1', [u.id, u.email])
  })

  it('TC-NTF-02 / TC-NTF-03 an urgent notice still goes under a hold and to a closed account', async () => {
    const u = await person(unique('urgent'))
    await t.owner.query('UPDATE user_account SET disabled_at = now() WHERE id = $1', [u.id])
    const at = later()
    const id = await queued(at, { audience: { kind: 'urgent', userId: u.id }, to: u.email, subject: 'Do not send money', body: 'b' })
    const plain = await queued(at, { audience: { kind: 'account', userId: u.id }, to: u.email, subject: 'Plain', body: 'b' })
    await drain(worker(at))
    expect((await row(id)).status).toBe('sent')
    expect(await row(plain)).toMatchObject({ status: 'cancelled', cancel_reason: 'recipient_disabled' })
    await t.owner.query('UPDATE user_account SET disabled_at = NULL WHERE id = $1', [u.id])
  })

  it('TC-NTF-02 a sandbox mail is never handed to a mailer in the other mode', async () => {
    const at = later()
    const id = await queued(at, { audience: { kind: 'address' }, to: unique('mode'), subject: 'Mode', body: 'b' })
    // as if queued before a switch: the row's mode is not the instance's
    await t.owner.query("UPDATE notification_outbox SET mode = 'real' WHERE id = $1", [id])
    const w = worker(at)
    await drain(w)
    expect(w.sent.some((m) => m.subject === 'Mode')).toBe(false)
    expect(await row(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'mode_changed' })
  })

  it('TC-NTF-02 a failed send is tried five more times, decided again each time, then listed for the operator', async () => {
    let at = later()
    const fail = async () => {
      throw Object.assign(new Error('refused by the server for someone@example.test'), { code: 'ECONNECTION' })
    }
    const id = await queued(at, { audience: { kind: 'address' }, to: unique('retry'), subject: 'Retry', body: 'b' })
    await drain(worker(at, fail))
    let r = await row(id)
    expect([r.status, r.attempts, r.last_error]).toEqual(['queued', 1, 'ECONNECTION'])
    expect(r.next_attempt_at.getTime() - at.getTime()).toBe(60_000)
    // not due yet: left alone
    await drain(worker(at, fail))
    expect((await row(id)).attempts).toBe(1)
    for (const wait of [1, 10, 60, 360, 1440]) {
      at = new Date(at.getTime() + wait * 60_000)
      await drain(worker(at, fail))
    }
    r = await row(id)
    expect([r.status, r.attempts, r.body_sealed]).toEqual(['failed', 6, null])
    expect(await audited(id, 'mail.failed')).toBe(1)
    // a retry is decided again: an account closed between two tries is not written to
    const u = await person(unique('closing'))
    const at2 = later()
    const second = await queued(at2, { audience: { kind: 'account', userId: u.id }, to: u.email, subject: 'Second', body: 'b' })
    await drain(worker(at2, fail))
    await t.owner.query('UPDATE user_account SET disabled_at = now() WHERE id = $1', [u.id])
    await drain(worker(new Date(at2.getTime() + 60_000)))
    expect(await row(second)).toMatchObject({ status: 'cancelled', cancel_reason: 'recipient_disabled', attempts: 1 })
    await t.owner.query('UPDATE user_account SET disabled_at = NULL WHERE id = $1', [u.id])
  })

  it('TC-NTF-02 two workers at once send a mail once', async () => {
    const at = later()
    const id = await queued(at, { audience: { kind: 'address' }, to: unique('once'), subject: 'Once', body: 'b' })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const slow = worker(at, () => gate)
    const fast = worker(at)
    const first = attemptOne(slow)
    // the first holds the row while it sends; the second finds nothing due
    await expect.poll(async () => (await t.owner.query("SELECT 1 FROM pg_stat_activity WHERE state = 'idle in transaction'")).rowCount).toBeGreaterThan(0)
    const second = await attemptOne(fast)
    release()
    await first
    expect(second).toBe(false)
    expect([...slow.sent, ...fast.sent].filter((m) => m.subject === 'Once')).toHaveLength(1)
    expect((await row(id)).status).toBe('sent')
  })

  it('TC-NTF-02 one row that cannot be read does not stop the rest of the queue', async () => {
    const at = later()
    const bad = await queued(at, { audience: { kind: 'address' }, to: unique('bad'), subject: 'Bad', body: 'b' })
    const good = await queued(at, { audience: { kind: 'address' }, to: unique('good'), subject: 'Good', body: 'b' })
    // a sealed body that no longer opens
    await t.owner.query("UPDATE notification_outbox SET body_sealed = '\\x00'::bytea WHERE id = $1", [bad])
    const w = worker(at)
    await drain(w)
    expect(w.sent.some((m) => m.subject === 'Good')).toBe(true)
    expect((await row(good)).status).toBe('sent')
    expect(await row(bad)).toMatchObject({ status: 'queued', attempts: 1, last_error: 'EUNREADABLE' })
  })
})

describe('D4 mail content (R-NTF-01, R-COM-04, R-COM-06)', () => {
  type Mail = { subject: string; body: string; is_html: boolean }
  const mailsTo = async (to: string) =>
    (await t.owner.query<Mail>('SELECT subject, body, is_html FROM sandbox_outbox WHERE lower(to_address) = lower($1) ORDER BY created_at', [to])).rows
  const codeOf = async (deal: string) => (await t.owner.query<{ public_code: string }>('SELECT public_code FROM deal WHERE id = $1', [deal])).rows[0]!.public_code
  const DAY = 86_400_000
  const plus = (d: Date, days: number) => new Date(new Date(d).getTime() + days * DAY)
  // the job runs over every deal in this shared database, so the queue is drained to the end, not the usual 200
  const remindAt = async (at: Date) => {
    const o: OutboxDeps = { db: t.app, k: t.keyring, now: () => at, mailer: async () => new FakeOutbox(t.app) }
    await runReminders({ db: t.app, now: () => at, mail: mailQueue(o, () => undefined) })
    while ((await drain(o, 1000)) > 0);
  }
  // queues without sending: flush is replaced, so nothing is drained
  const queueOnly = (): OutboxDeps => ({ db: t.app, k: t.keyring, now: () => new Date(), mailer: async () => new FakeOutbox(t.app) })
  async function setReminders(count: number, every: number) {
    const rows = await count_('SELECT count(*) AS n FROM operator_policy')
    if (!rows)
      await t.owner.query("INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days) VALUES (1, true, true, true, ARRAY['admin','reviewer'], $1, $2)", [count, every])
    else
      await t.owner.query(
        `INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days)
         SELECT version + 1, per_link_terms, generic_links, bulk_promo, export_roles, $1, $2 FROM operator_policy ORDER BY version DESC LIMIT 1`,
        [count, every],
      )
  }
  const count_ = count
  const holdOn = async (deal: string) =>
    (await inject('GET', '/api/holds', reviewer)).json().holds.find((h: { target_id: string; released_at: string | null }) => h.target_id === deal && !h.released_at).id as string
  /** Every line is one of the fixed fields (TC-NTF-01). */
  const onlyFixed = (m: Mail, code: string) => {
    expect(m.is_html).toBe(false)
    expect(holdsNoSeed(m.subject + m.body)).toBe(true)
    expect(m.subject.endsWith(`(deal ${code})`)).toBe(true)
    expect(m.body).toContain(`Deal reference: ${code}`)
    expect(m.body.endsWith(SAFETY_LINE)).toBe(true)
    expect(m.body.split('\n').length).toBeLessThanOrEqual(10)
  }
  const termsWith = (extra: Record<string, unknown>) => ({ terms: { ...(draftFor('x').terms as object), ...extra } })
  async function owingInvestor(deal: string) {
    const x = await investor(deal)
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    await sign(x.u, p)
    expect((await instructions(x.u, p)).statusCode).toBe(200)
    const issuedAt = (await t.owner.query<{ created_at: Date }>('SELECT created_at FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL', [p])).rows[0]!.created_at
    return { ...x, p, issuedAt }
  }
  const payInFull = async (p: string) => {
    const due = (await t.owner.query<{ cash_due_minor: string }>('SELECT cash_due_minor FROM participation WHERE id = $1', [p])).rows[0]!.cash_due_minor
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, { amount_minor: due, received_on: '2026-11-10', payer_name: 'Fay Fictional', payer_account: '12345678' })
    expect(r.statusCode, r.body).toBe(200)
  }

  it('TC-NTF-01 commitment and money received mails hold only the fixed fields; the code is the deal page\'s', async () => {
    const deal = await liveDeal(lead)
    const code = await codeOf(deal)
    const { u, p } = await owingInvestor(deal)
    expect((await inject('GET', `/api/my/deals/${deal}`, u)).body).toContain(code)
    await payInFull(p)
    const mails = await mailsTo(u.email)
    const confirmed = mails.find((m) => m.subject.startsWith('Your commitment has been recorded'))!
    const received = mails.find((m) => m.subject.startsWith('Money received'))!
    for (const m of [confirmed, received]) onlyFixed(m, code)
    // the deal code is random and may hold four digits in a row; only amounts are looked for
    expect(received.body.replaceAll(code, '')).not.toMatch(/\d{4,}|£/)
  })

  it('TC-NTF-01 invitation reminders: the operator\'s count, every three days, none at 0, none once taken up', async () => {
    const deal = await liveDeal(lead)
    const code = await codeOf(deal)
    const link = (await links(deal))[0]!.id
    await setReminders(2, 3)
    const to = unique('remind')
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: to, link_id: link })).statusCode).toBe(200)
    const sent = (await t.owner.query<{ last_sent_at: Date }>('SELECT last_sent_at FROM targeted_invite WHERE lower(email) = lower($1)', [to])).rows[0]!.last_sent_at
    const reminders = async () => (await mailsTo(to)).filter((m) => m.subject.startsWith('Reminder: an invitation is waiting'))
    await remindAt(plus(sent, 2.9))
    expect(await reminders()).toHaveLength(0)
    await remindAt(plus(sent, 3))
    await remindAt(plus(sent, 3.1))
    expect(await reminders()).toHaveLength(1)
    onlyFixed((await reminders())[0]!, code)
    await remindAt(plus(sent, 6))
    await remindAt(plus(sent, 40))
    expect(await reminders()).toHaveLength(2)
    // someone who took the invitation up but has not committed: reminded too, within the same count, until they commit
    const x = await investor(deal)
    const inv = (await t.owner.query<{ id: string; created_at: Date }>('SELECT id, created_at FROM deal_invitation WHERE user_id = $1 AND deal_id = $2', [x.u.id, deal])).rows[0]!
    const theirs = async () => (await mailsTo(x.u.email)).filter((m) => m.subject.startsWith('Reminder: an invitation is waiting'))
    await remindAt(plus(inv.created_at, 2.9))
    expect(await theirs()).toHaveLength(0)
    await remindAt(plus(inv.created_at, 3))
    await remindAt(plus(inv.created_at, 3.1))
    expect(await theirs()).toHaveLength(1)
    onlyFixed((await theirs())[0]!, code)
    expect((await t.owner.query('SELECT audience, about_kind FROM notification_outbox WHERE about_id = $1', [inv.id])).rows).toEqual([{ audience: 'reminder', about_kind: 'commit' }])
    // queued, then they commit before it goes: decided again at the send, not sent
    await runReminders({ db: t.app, now: () => plus(inv.created_at, 6), mail: { ...mailQueue(queueOnly(), () => undefined), flush: async () => undefined } })
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    await remindAt(plus(inv.created_at, 6))
    expect(await theirs()).toHaveLength(1)
    expect((await t.owner.query('SELECT status, cancel_reason FROM notification_outbox WHERE about_id = $1 ORDER BY created_at', [inv.id])).rows).toEqual([
      { status: 'sent', cancel_reason: null },
      { status: 'cancelled', cancel_reason: 'role_ended' },
    ])
    // committed once and ended: they have decided, and no reminder brings them back
    await setReminders(5, 3)
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = now() WHERE invitation_id = $1", [inv.id])
    await remindAt(plus(inv.created_at, 9))
    expect(await theirs()).toHaveLength(1)
    await setReminders(2, 3)
    // taken up from a targeted invitation that was already reminded twice: the count is used up, not started again
    const tid = (await t.owner.query<{ id: string }>('SELECT id FROM targeted_invite WHERE lower(email) = lower($1)', [to])).rows[0]!.id
    const y = await investor(deal)
    const yInv = (await t.owner.query<{ id: string; created_at: Date }>('UPDATE deal_invitation SET targeted_invite = $3 WHERE user_id = $1 AND deal_id = $2 RETURNING id, created_at', [y.u.id, deal, tid])).rows[0]!
    await remindAt(plus(yInv.created_at, 3.1))
    expect((await mailsTo(y.u.email)).filter((m) => m.subject.startsWith('Reminder'))).toHaveLength(0)
    // reminders can be turned off
    await setReminders(0, 3)
    const quiet = unique('quiet')
    await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: quiet, link_id: link })
    await remindAt(plus(sent, 40))
    expect((await mailsTo(quiet)).filter((m) => m.subject.startsWith('Reminder'))).toHaveLength(0)
    await setReminders(2, 3)
  }, OVER_THE_WHOLE_DATABASE)

  it('TC-NTF-01 / TC-NTF-02 payment reminders carry the payment deadline, stop once paid, after the deadline and during a pause', async () => {
    const payBy = '2027-06-30'
    const deal = await liveDeal(lead, termsWith({ pay_by: payBy }))
    const code = await codeOf(deal)
    await setReminders(2, 3)
    const a = await owingInvestor(deal)
    const paymentMails = async (to: string) => (await mailsTo(to)).filter((m) => m.subject.startsWith('Payment needed'))
    await remindAt(plus(a.issuedAt, 2.9))
    expect(await paymentMails(a.u.email)).toHaveLength(0)
    await remindAt(plus(a.issuedAt, 3))
    await remindAt(plus(a.issuedAt, 3.5))
    const first = await paymentMails(a.u.email)
    expect(first).toHaveLength(1)
    onlyFixed(first[0]!, code)
    expect(first[0]!.body).toContain(`Deadline for this step: ${payBy}`)
    // paid in full: no more
    await payInFull(a.p)
    await remindAt(plus(a.issuedAt, 6))
    expect(await paymentMails(a.u.email)).toHaveLength(1)
    // queued, then paid before it went: decided again, cancelled
    const b = await owingInvestor(deal)
    const queuedId = await tx(t.app, (c) =>
      enqueue(c, t.keyring, plus(b.issuedAt, 3), { audience: { kind: 'reminder', userId: b.u.id, dealId: deal, about: 'payment', aboutId: b.p }, to: b.u.email, subject: 'x', body: 'x' }),
    )
    await payInFull(b.p)
    await drain({ db: t.app, k: t.keyring, now: () => plus(b.issuedAt, 3), mailer: async () => new FakeOutbox(t.app) })
    expect((await t.owner.query('SELECT status, cancel_reason FROM notification_outbox WHERE id = $1', [queuedId])).rows[0]).toEqual({ status: 'cancelled', cancel_reason: 'role_ended' })
    // a pause stops them; so does the deadline passing
    const c2 = await owingInvestor(deal)
    expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Checking' })).statusCode).toBe(200)
    await remindAt(plus(c2.issuedAt, 4))
    expect(await paymentMails(c2.u.email)).toHaveLength(0)
    // not even queued: the job checks the pause itself, as the queue does again later
    expect(await count("SELECT count(*) AS n FROM notification_outbox WHERE about_id = $1", [c2.p])).toBe(0)
    expect((await inject('POST', `/api/holds/${await holdOn(deal)}/release`, reviewer2, {})).statusCode).toBe(200)
    await remindAt(new Date(new Date(`${payBy}T23:59:59.999Z`).getTime() + 1))
    expect(await paymentMails(c2.u.email)).toHaveLength(0)
    // with no payment deadline there are none
    const open = await liveDeal(lead)
    const d = await owingInvestor(open)
    await remindAt(plus(d.issuedAt, 30))
    expect(await paymentMails(d.u.email)).toHaveLength(0)
  }, OVER_THE_WHOLE_DATABASE)

  it('TC-NTF-01 / TC-CMP-03 payment reminders more often, or back on, is a loosening a second admin approves; less often applies at once', async () => {
    const now = (await inject('GET', '/api/admin/policy', admin)).json()
    const put = (days: number) => inject('PUT', '/api/admin/policy', admin, { ...now, version: undefined, reminder_every_days: days })
    expect((await put(now.reminder_every_days + 2)).json()).toEqual({})
    expect((await put(0)).json()).toEqual({})
    // back on, from none
    expect((await put(5)).json().requestId).toBeTruthy()
    expect((await inject('GET', '/api/admin/policy', admin)).json().reminder_every_days).toBe(0)
    await setReminders(2, 5)
    // more often
    expect((await put(4)).json().requestId).toBeTruthy()
    expect((await put(6)).json()).toEqual({})
    await setReminders(2, 3)
  })

  it('TC-NTF-03 an urgent notice cannot be edited, and reaches someone whose statement has lapsed, with nothing of the deal in it', async () => {
    expect((await inject('PUT', '/api/admin/mail-templates/urgent.hold', admin, { subject: 'Hi', body: 'Text' })).json().error).toBe('Urgent notices cannot be changed.')
    expect((await inject('PUT', '/api/admin/mail-templates/investor.invitation', admin, { subject: 'Hi', body: 'Text' })).statusCode).toBe(409)
    const list = (await inject('GET', '/api/admin/mail-templates', admin)).json()
    expect(list.urgent.map((u: { key: string }) => u.key)).toContain('urgent.hold')
    expect(list.templates.map((x: { key: string }) => x.key)).not.toContain('investor.invitation')
    const deal = await liveDeal(lead)
    const code = await codeOf(deal)
    const x = await owingInvestor(deal)
    // an edited, unapproved template elsewhere changes nothing for urgent notices
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = true')
    expect((await inject('PUT', '/api/admin/mail-templates/investor.payment_reminder', admin, { subject: 'Pay {code}', body: 'Please pay.' })).statusCode).toBe(200)
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [x.u.id, clock.toISOString()])
    expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Checking the company' })).statusCode).toBe(200)
    const m = (await mailsTo(x.u.email)).at(-1)!
    expect(m.subject).toBe(`Do not send money for now (deal ${code})`)
    expect(holdsNoSeed(m.body) && !m.body.includes('Checking') && !m.is_html).toBe(true)
    expect((await inject('POST', `/api/holds/${await holdOn(deal)}/release`, reviewer2, {})).statusCode).toBe(200)
    expect((await inject('PUT', '/api/admin/mail-templates/investor.payment_reminder', admin, { reset: true })).json()).toMatchObject({ promotional: false })
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = false')
  })

  it('TC-NTF-01 / TC-COM-04 / TC-CMP-07 an edited investor template is promotional: HTML with the warning first, approved wording, only to someone who passes', async () => {
    const put = (body: unknown) => inject('PUT', '/api/admin/mail-templates/investor.money_received', admin, body)
    expect((await put({ subject: 'Thanks', body: 'You sent {amount}' })).json().error).toMatch(/\{amount\} is not a field/)
    expect((await put({ subject: 'Thanks', body: 'Hi' })).statusCode).toBe(200)
    // the lead cannot edit
    expect((await inject('PUT', '/api/admin/mail-templates/investor.money_received', lead, { subject: 'x', body: 'y' })).statusCode).toBe(403)
    const saved = await put({ subject: 'Thanks for {code} <3', body: 'We got it. <b>Thanks</b>\n\nFrom {operator}' })
    expect(saved.json()).toMatchObject({ promotional: true })
    const deal = await liveDeal(lead)
    const code = await codeOf(deal)
    const lastTo = async (to: string) => (await mailsTo(to)).filter((m) => m.subject.startsWith('Thanks for') || m.subject.startsWith('Money received')).at(-1)!
    const variant = async (to: string) =>
      (await t.owner.query<{ sent_variant: string }>("SELECT sent_variant FROM notification_outbox WHERE lower(to_address) = lower($1) AND promo_template = 'investor.money_received' ORDER BY created_at DESC LIMIT 1", [to])).rows[0]!.sent_variant
    const pay = async (p: string) =>
      expect((await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, { amount_minor: '1000', received_on: '2026-11-10', payer_name: 'Fay Fictional', payer_account: '12345678' })).statusCode).toBe(200)

    // passes today: the edited version, as HTML, the warning before anything else
    const yes = await owingInvestor(deal)
    await pay(yes.p)
    const promo = await lastTo(yes.u.email)
    expect(promo.is_html).toBe(true)
    expect(promo.subject).toBe(`Thanks for ${code} <3`)
    expect(promo.body.slice(promo.body.indexOf('<body>') + 6).startsWith('<div role="note" id="warning"><p>')).toBe(true)
    expect(promo.body).toContain('PLACEHOLDER')
    expect(promo.body.indexOf('We got it.')).toBeGreaterThan(promo.body.indexOf('</div>'))
    expect(promo.body).toContain('&lt;b&gt;Thanks&lt;/b&gt;')
    expect(holdsNoSeed(promo.body)).toBe(true)
    expect(await variant(yes.u.email)).toBe('promo')

    // no longer passes (the statement lapsed): the fixed mail, no edited words
    const no = await owingInvestor(deal)
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [no.u.id, clock.toISOString()])
    await pay(no.p)
    const fixed = await lastTo(no.u.email)
    onlyFixed(fixed, code)
    expect(fixed.body).not.toContain('We got it')
    expect(await variant(no.u.email)).toBe('fixed')

    // approvals asked for: unapproved wording is not sent; approved wording is
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = true')
    await pay(yes.p)
    expect((await lastTo(yes.u.email)).is_html).toBe(false)
    const approverC = await staff(unique('approver'), ['approver'])
    const waiting = (await inject('GET', '/api/approvals/mail-templates', approverC)).json().templates.find((x: { key: string }) => x.key === 'investor.money_received')
    const approve = (sha: string) =>
      inject('POST', `/api/approvals/mail-templates/investor.money_received/${waiting.version}`, approverC, { content_sha256: sha, self_declared_name: 'Ann Approver' })
    expect((await approve('0'.repeat(64))).json().error).toMatch(/changed since you opened it/)
    expect((await approve(waiting.sha256)).statusCode).toBe(200)
    await pay(yes.p)
    expect((await lastTo(yes.u.email)).is_html).toBe(true)
    // a new edit needs its own approval
    expect((await put({ subject: 'Thanks again for {code}', body: 'Again.' })).statusCode).toBe(200)
    await pay(yes.p)
    expect((await lastTo(yes.u.email)).is_html).toBe(false)
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = false')

    // back to the fixed wording
    expect((await put({ reset: true })).json()).toMatchObject({ promotional: false })
    await pay(yes.p)
    onlyFixed(await lastTo(yes.u.email), code)
  })
})

describe('D4 operator money (C-FEE-4, R-KYC-02.1, R-OPS-05, R-WDR-04)', () => {
  /** A committed investor on a live deal, with what they are to pay (D). Receipts need no signature. */
  async function committed(amount = '1000000') {
    const deal = await liveDeal(lead)
    const inv = await investor(deal)
    expect((await commit(inv.u, deal, inv.entity, amount)).statusCode).toBe(200)
    const p = await pid(inv.u, deal)
    const due = BigInt((await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [p])).rows[0]!.d)
    return { deal, p, due, ...inv }
  }
  async function receive(p: string, amount: bigint) {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: String(amount),
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
    return r.json().id as string
  }
  const row = async (p: string, who = reviewer) => (await inject('GET', '/api/review/refunds', who)).json().rows.find((r: { participation_id: string }) => r.participation_id === p)
  const prepare = (p: string, amount: bigint, who = reviewer, extra: Record<string, unknown> = {}) =>
    inject('POST', `/api/review/participations/${p}/refunds`, who, { amount_minor: String(amount), ...extra })
  const act = (id: string, what: 'approve' | 'sent' | 'cancel', who = reviewer2, body: Record<string, unknown> = {}) => inject('POST', `/api/review/refunds/${id}/${what}`, who, body)
  const record = (p: string, actual: bigint, extra: Record<string, unknown> = {}) =>
    inject('POST', `/api/review/participations/${p}/refund-records`, reviewer, { submission_id: randomUUID(), actual_minor: String(actual), sent_on: '2026-11-11', ...extra })
  /** Prepared by one reviewer, approved by the other. */
  async function approved(p: string, amount: bigint) {
    const r = await prepare(p, amount)
    expect(r.statusCode, r.body).toBe(200)
    const a = await act(r.json().id, 'approve')
    expect(a.statusCode, a.body).toBe(200)
    return r.json().id as string
  }
  async function reject(entity: string) {
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, entity])
    const r = await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })
    expect(r.statusCode, r.body).toBe(200)
  }
  const step = (p: string, to: string) => inject('POST', `/api/review/participations/${p}/hold-step`, reviewer, { step: to, basis: `Decided: ${to}` })
  const release = (p: string, receipt: string, amount: bigint) =>
    inject('POST', `/api/review/participations/${p}/release`, reviewer, { items: [{ receipt, amount_minor: String(amount) }], basis: 'No disclosure needed; consent not required' })

  /** Codex r3 R8: what approving a sheet or settling holds first, the deal, is held while `step` runs; the step must wait for it before it holds the entity. */
  async function dealHeldWhile(deal: string, entity: string, step: () => Promise<Reply>) {
    const other = await t.app.connect()
    try {
      await other.query('BEGIN')
      await other.query('SELECT 1 FROM deal WHERE id = $1 FOR UPDATE', [deal])
      const holder = await pidOf(other)
      let done = false
      const running = step().finally(() => (done = true))
      let waiting = false
      for (let i = 0; i < 3000 && !done && !waiting; i++) {
        waiting = await blockedOn(holder)
        if (!waiting) await new Promise((r) => setTimeout(r, 10))
      }
      expect(done, 'the step went on without waiting for the deal').toBe(false)
      expect(waiting).toBe(true)
      // what settling takes next, the entity, shared: free, the step holds nothing of it yet (the other way round they deadlock)
      await other.query('SELECT 1 FROM legal_entity WHERE id = $1 FOR SHARE NOWAIT', [entity])
      await other.query('COMMIT')
      return await running
    } finally {
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
  }

  it('TC-ENT-03 / TC-KYC-02 an entity change, a file added and a KYC refusal wait for the deals they touch before holding the entity, as settling does: no deadlock (Codex r3 R8)', async () => {
    const a = await committed()
    const edit = await dealHeldWhile(a.deal, a.entity, () =>
      inject('PUT', `/api/entities/${a.entity}`, a.u, { fields: { full_name: 'Fay Renamed', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' }, parties: [] }),
    )
    expect(edit.statusCode, edit.body).toBe(200)
    const file = await dealHeldWhile(a.deal, a.entity, () =>
      app.inject({
        method: 'POST',
        url: `/api/entities/${a.entity}/files?requirement=identity_proof&name=passport.pdf`,
        remoteAddress: nextIp(),
        headers: { cookie: a.u.cookie, 'x-csrf-token': a.u.csrf, 'content-type': 'application/octet-stream' },
        payload: Buffer.from('%PDF-1.4 seed passport contents'),
      }),
    )
    expect(file.statusCode, file.body).toBe(200)
    const b = await committed()
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, b.entity])
    const kyc = await dealHeldWhile(b.deal, b.entity, () => inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' }))
    expect(kyc.statusCode, kyc.body).toBe(200)
    expect((await t.owner.query('SELECT outcome FROM participation WHERE id = $1', [b.p])).rows[0]).toMatchObject({ outcome: 'rejected_kyc' })
  })

  it('TC-ENT-03 a person changing their entity holds their account without a key update: mail queued to them meanwhile does not wait (Codex r3 R8)', async () => {
    const a = await committed()
    const other = await t.app.connect()
    try {
      await other.query('BEGIN')
      // as settling holds the lead entity before it queues the lead's mail
      await other.query('SELECT 1 FROM legal_entity WHERE id = $1 FOR SHARE', [a.entity])
      const holder = await pidOf(other)
      let done = false
      const running = inject('PUT', `/api/entities/${a.entity}`, a.u, {
        fields: { full_name: 'Fay Renamed', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
        parties: [],
      }).finally(() => (done = true))
      let waiting = false
      for (let i = 0; i < 3000 && !done && !waiting; i++) {
        waiting = await blockedOn(holder)
        if (!waiting) await new Promise((r) => setTimeout(r, 10))
      }
      expect(done, 'the change went on without waiting for the entity').toBe(false)
      expect(waiting).toBe(true)
      // the foreign-key check of a mail row naming this person: it does not wait for the change, which waits for this
      await other.query("SET LOCAL lock_timeout = '300ms'")
      await other.query('SELECT 1 FROM user_account WHERE id = $1 FOR KEY SHARE', [a.u.id])
      await other.query('COMMIT')
      const r = await running
      expect(r.statusCode, r.body).toBe(200)
    } finally {
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
  })

  type Held = pg.PoolClient
  /** Codex r4 S7: `hold` takes a lock on `other`, `step` runs and must wait for it; `meanwhile` then runs on `other` while the step waits. */
  async function waitsWhile(hold: (o: Held) => Promise<unknown>, step: () => Promise<Reply>, meanwhile: (o: Held) => Promise<unknown>) {
    const other = await t.app.connect()
    try {
      await other.query('BEGIN')
      await hold(other)
      const holder = await pidOf(other)
      let done = false
      const running = step().finally(() => (done = true))
      let waiting = false
      for (let i = 0; i < 3000 && !done && !waiting; i++) {
        waiting = await blockedOn(holder)
        if (!waiting) await new Promise((r) => setTimeout(r, 10))
      }
      expect(done, 'the step went on without waiting').toBe(false)
      expect(waiting).toBe(true)
      // a wait here, behind the waiting step, would be a deadlock: fail at once instead of letting the server pick a victim
      await other.query("SET LOCAL lock_timeout = '300ms'")
      await meanwhile(other)
      await other.query('COMMIT')
      return await running
    } finally {
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
  }

  it('TC-CMT-06 a person committing holds their account without a key update: a payout holding the deal can still queue mail to them (Codex r4 S7)', async () => {
    const deal = await liveDeal(lead)
    const inv = await investor(deal)
    const r = await waitsWhile(
      // as recording a payout holds the deal
      (o) => o.query('SELECT 1 FROM deal WHERE id = $1 FOR UPDATE', [deal]),
      () => commit(inv.u, deal, inv.entity, '1000000'),
      // the foreign-key check of a mail row naming this person
      (o) => o.query('SELECT 1 FROM user_account WHERE id = $1 FOR KEY SHARE', [inv.u.id]),
    )
    expect(r.statusCode, r.body).toBe(200)
  })

  it('TC-KYC-02 a KYC refusal holds the accounts it updates before the entity, as the owner changing that entity does: no deadlock (Codex r4 S7)', async () => {
    const a = await committed()
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, a.entity])
    const r = await waitsWhile(
      // as the owner's entity change holds their account first
      (o) => o.query('SELECT 1 FROM user_account WHERE id = $1 FOR NO KEY UPDATE', [a.u.id]),
      () => inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' }),
      // what the change takes next, the entity: free, the refusal holds nothing of it yet
      (o) => o.query('SELECT 1 FROM legal_entity WHERE id = $1 FOR UPDATE', [a.entity]),
    )
    expect(r.statusCode, r.body).toBe(200)
    expect((await t.owner.query('SELECT outcome FROM participation WHERE id = $1', [a.p])).rows[0]).toMatchObject({ outcome: 'rejected_kyc' })
  })

  it('TC-OPS-05 a refund record sent twice from the same form is one refund, with or without an approval; other details on the same form are refused', async () => {
    const { p, due } = await committed()
    await receive(p, due + 100000n)
    // no approval: the money went, the record is kept once
    const key = randomUUID()
    const first = await record(p, 30000n, { submission_id: key })
    expect(first.statusCode, first.body).toBe(200)
    const again = await record(p, 30000n, { submission_id: key })
    expect(again.statusCode, again.body).toBe(200)
    expect(again.json()).toMatchObject({ id: first.json().id, exceptions: first.json().exceptions, on_hand_minor: String(due + 70000n) })
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE participation_id = $1 AND state = 'recorded'", [p])).toBe(1)
    // any other detail on the same form: amount, day, the account it went to, the evidence, which refund (Codex r2 M5)
    for (const b of [
      { actual_minor: '30001' },
      { sent_on: '2026-11-12' },
      // each destination field alone (Codex r3 m6)
      { dest_name: 'Someone Else' },
      { dest_account: '87654321' },
      { evidence: 'Bank letter of 11 November' },
      { refund_id: randomUUID() },
    ])
      expect((await record(p, 30000n, { submission_id: key, ...b })).json().error).toMatch(/already sent with other details/)
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE participation_id = $1 AND state = 'recorded'", [p])).toBe(1)
    // with an approval: sent again, the same record, not "already finished"
    const id = await approved(p, 50000n)
    const k2 = randomUUID()
    expect((await record(p, 50000n, { refund_id: id, submission_id: k2 })).statusCode).toBe(200)
    const twice = await record(p, 50000n, { refund_id: id, submission_id: k2 })
    expect(twice.statusCode, twice.body).toBe(200)
    expect(twice.json().id).toBe(id)
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE participation_id = $1 AND state = 'recorded'", [p])).toBe(2)
    expect((await row(p)).refund_due_minor).toBe('20000')
    // the key of another person's record is not this one's
    const other = await committed()
    await receive(other.p, other.due + 1000n)
    expect((await record(other.p, 30000n, { submission_id: key })).json().error).toMatch(/already sent with other details/)
  })

  it('TC-OPS-05 R-OPS-05 a refund that went to another account than the one approved is recorded on that refund: the transfer leaves flight once, the approved account stays, no evidence is an exception (Codex r4 S1)', async () => {
    const { p, due } = await committed()
    await receive(p, due + 100000n)
    const refunds = (pid: string) =>
      t.owner.query<{ state: string; dest_name: string; dest_account: string; sent_to_name: string | null; sent_to_account: string | null; sent_to_evidence: string | null; exceptions: string[] }>(
        'SELECT state, dest_name, dest_account, sent_to_name, sent_to_account, sent_to_evidence, exceptions FROM refund_payment WHERE participation_id = $1 ORDER BY created_at',
        [pid],
      )
    // sent, then recorded as gone to another account with its evidence
    const id = await approved(p, 50000n)
    const approvedTo = (await refunds(p)).rows[0]!
    expect((await act(id, 'sent', reviewer)).statusCode).toBe(200)
    const r = await record(p, 50000n, { refund_id: id, dest_name: 'Someone Else', dest_account: '87654321', evidence: 'Bank letter of 11 November' })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ id, exceptions: [], in_flight_minor: '0', on_hand_minor: String(due + 50000n), needs_check: false })
    expect((await refunds(p)).rows).toEqual([
      expect.objectContaining({
        state: 'recorded',
        dest_name: approvedTo.dest_name,
        dest_account: approvedTo.dest_account,
        sent_to_name: 'Someone Else',
        sent_to_account: '87654321',
        sent_to_evidence: 'Bank letter of 11 November',
      }),
    ])
    expect((await row(p)).refund_due_minor).toBe('50000')
    // approved, not marked sent, gone elsewhere with no evidence: recorded, kept to check
    const id2 = await approved(p, 20000n)
    const r2 = await record(p, 20000n, { refund_id: id2, dest_account: '11112222' })
    expect(r2.statusCode, r2.body).toBe(200)
    expect(r2.json()).toMatchObject({ id: id2, exceptions: ['account_differs'], in_flight_minor: '0', on_hand_minor: String(due + 30000n) })
    expect((await refunds(p)).rows[1]).toMatchObject({ sent_to_name: approvedTo.dest_name, sent_to_account: '11112222', sent_to_evidence: 'None given when recorded.' })
    // the approved account typed again, spaced and cased differently, is that account: nothing kept beside it
    const id3 = await approved(p, 10000n)
    const r3 = await record(p, 10000n, { refund_id: id3, dest_name: ` ${approvedTo.dest_name.toUpperCase()} `, dest_account: approvedTo.dest_account.split('').join(' ') })
    expect(r3.statusCode, r3.body).toBe(200)
    expect(r3.json().exceptions).toEqual([])
    expect((await refunds(p)).rows[2]).toMatchObject({ sent_to_name: null, sent_to_account: null, sent_to_evidence: null })
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE participation_id = $1", [p])).toBe(3)
    // only a recorded refund that was prepared keeps where it went
    await expect(t.owner.query("UPDATE refund_payment SET sent_to_name = 'x', sent_to_account = 'y', sent_to_evidence = 'zzz' WHERE id = $1", [id3])).rejects.toThrow(
      /finished refund/,
    )
    const open = await prepare(p, 1000n)
    await expect(
      t.owner.query("UPDATE refund_payment SET sent_to_name = 'x', sent_to_account = 'y', sent_to_evidence = 'zzz' WHERE id = $1", [open.json().id]),
    ).rejects.toThrow(/refund_sent_to_recorded/)
    // Codex r5 T5: nor on a row the app writes already recorded, as if it had been prepared
    await expect(
      t.app.query(
        `INSERT INTO refund_payment (id, participation_id, state, reason, currency, amount_minor, actual_minor, source_name, source_account, dest_name, dest_account, differs_from_source,
                                     prepared_by, recorded_by, recorded_at, sent_on, sent_to_name, sent_to_account, sent_to_evidence)
         VALUES ($1, $2, 'recorded', 'overpaid', 'GBP', 1000, 1000, 'x', 'y', 'x', 'y', false, $3, $3, now(), '2026-11-11', 'Sam Elsewhere', '99998888', 'Letter from Sam')`,
        [randomUUID(), p, reviewer.id],
      ),
    ).rejects.toThrow(/kept only on a refund already prepared/)
    // all three or none (the forward rule set aside, so only the row's own checks speak)
    const c = await t.owner.connect()
    try {
      await c.query("BEGIN; SET LOCAL session_replication_role = replica")
      await expect(c.query("UPDATE refund_payment SET sent_to_name = 'x' WHERE id = $1", [id3])).rejects.toThrow(/refund_sent_to_whole/)
    } finally {
      await c.query('ROLLBACK')
      c.release()
    }
  })

  it('TC-FEE-19 / TC-WDR-03 one obligation through overpaid, withdrawn, a part refund and late money; a reversal after a refund is needs-check, not 0', async () => {
    const { p, due, deal, u } = await committed()
    await receive(p, due + 100000n)
    let r = await row(p)
    expect([r.on_hand_minor, r.effective_minor, r.refund_due_minor, r.reason]).toEqual([String(due + 100000n), String(due), '100000', 'overpaid'])
    const id = await approved(p, 50000n)
    expect((await act(id, 'sent', reviewer)).statusCode).toBe(200)
    expect((await record(p, 50000n, { refund_id: id })).json().exceptions).toEqual([])
    // another refund prepared and dropped for the same reason adds no second reason
    const dropped = await prepare(p, 1000n)
    expect((await act(dropped.json().id, 'cancel', reviewer)).statusCode).toBe(200)
    // withdrawn (chunk 6's route; set directly here): E 0, everything left is due back
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = clock_timestamp() WHERE id = $1", [p])
    r = await row(p)
    expect([r.effective_minor, r.refund_due_minor, r.reason, r.late_money]).toEqual(['0', String(due + 50000n), 'withdrawn', false])
    await receive(p, 30000n)
    r = await row(p)
    // still one row and one amount; the reasons are only history
    expect((await inject('GET', '/api/review/refunds', reviewer)).json().rows.filter((x: { participation_id: string }) => x.participation_id === p)).toHaveLength(1)
    expect([r.refund_due_minor, r.late_money, r.reason_history]).toEqual([String(due + 80000n), true, ['overpaid']])
    const unapproved = await record(p, due + 80000n)
    expect(unapproved.json().exceptions).toEqual(['no_approval'])
    // nothing is due back now, but a refund with no approval stays until a reviewer marks it checked (Codex r5 T1)
    r = await row(p)
    expect([r.refund_due_minor, r.refunds.at(-1).checked_at]).toEqual(['0', null])
    expect((await inject('POST', `/api/review/refunds/${unapproved.json().id}/check`, reviewer2, { note: 'Investor confirmed receipt' })).statusCode).toBe(200)
    r = await row(p)
    expect(r).toBeUndefined()
    expect(await count("SELECT count(*) AS n FROM refund_todo_event WHERE participation_id = $1 AND kind = 'reason'", [p])).toBe(2)
    // a receipt reversed after the refund: N < 0 is the needs-check overlay, and no refund can be prepared
    const other = await committed()
    const rc = await receive(other.p, other.due)
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = clock_timestamp() WHERE id = $1", [other.p])
    expect((await record(other.p, other.due)).statusCode).toBe(200)
    expect((await inject('POST', `/api/review/receipts/${rc}/reverse`, reviewer, { reason: 'Bank recalled it' })).statusCode).toBe(200)
    r = await row(other.p)
    expect([r.on_hand_minor, r.needs_check, r.refund_due_minor]).toEqual([String(-other.due), true, null])
    expect((await prepare(other.p, 1n)).json().error).toMatch(/needs checking/)
    void deal
    void u
  })

  it('TC-FEE-19 / TC-FEE-23 D, an overpayment refunded, then a larger commitment: the gap shows; cancelling an approval adds it back', async () => {
    const { p, due, deal, u } = await committed()
    await receive(p, due + 100000n)
    const id = await approved(p, 100000n)
    let r = await row(p)
    // in flight comes off N at once
    expect([r.on_hand_minor, r.in_flight_minor, r.refund_due_minor]).toEqual([String(due), '100000', '0'])
    // and from what the investor's page and status count as received
    expect((await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0].held_minor).toBe(String(due))
    expect((await act(id, 'cancel', reviewer)).statusCode).toBe(200)
    r = await row(p)
    expect([r.on_hand_minor, r.refund_due_minor]).toEqual([String(due + 100000n), '100000'])
    const id2 = await approved(p, 100000n)
    expect((await act(id2, 'sent', reviewer)).statusCode).toBe(200)
    // sent: back only with evidence that the recall worked
    expect((await act(id2, 'cancel', reviewer)).json().error).toMatch(/recall worked/)
    expect((await act(id2, 'cancel', reviewer, { recall_evidence: 'Bank confirmed the recall' })).statusCode).toBe(200)
    const id3 = await approved(p, 100000n)
    expect((await act(id3, 'sent', reviewer)).statusCode).toBe(200)
    expect((await record(p, 100000n, { refund_id: id3 })).statusCode).toBe(200)
    expect((await change(u, deal, p, '1100000')).statusCode).toBe(200)
    const due2 = BigInt((await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [p])).rows[0]!.d)
    const mine = (await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0]
    // E is the old D: the refunded money is not counted again, and the gap is what the larger commitment added
    expect(due2).toBeGreaterThan(due)
    expect([mine.held_minor, mine.still_to_pay_minor]).toEqual([String(due), String(due2 - due)])
    expect((await row(p)) ?? null).toBeNull()
  })

  it('TC-OPS-04 a second person approves; one in progress; the destination defaults to the payer; recording is never refused and odd ones are flagged', async () => {
    const { p, due, deal, u } = await committed()
    await receive(p, due + 100000n)
    expect((await prepare(p, 100001n)).json().error).toMatch(/more than the amount due/)
    expect((await prepare(p, 1000n, lead)).statusCode).toBe(403)
    expect((await prepare(p, 1000n, reviewer, { dest_account: '99999999' })).json().error).toMatch(/evidence/)
    // two people take it at once: one wins
    const both = await Promise.all([prepare(p, 1000n, reviewer), prepare(p, 1000n, reviewer2)])
    expect(both.map((x) => x.statusCode).sort()).toEqual([200, 409])
    const id = both.find((x) => x.statusCode === 200)!.json().id
    const preparer = both[0]!.statusCode === 200 ? reviewer : reviewer2
    const other = preparer === reviewer ? reviewer2 : reviewer
    expect((await act(id, 'approve', preparer)).json().error).toMatch(/cannot approve/)
    await expect(t.app.query('UPDATE refund_payment SET approved_by = prepared_by, approved_at = now(), state = $2 WHERE id = $1', [id, 'approved'])).rejects.toThrow(/second_person/)
    expect((await prepare(p, 1000n, other)).json().error).toBe('Someone is already working on a refund for this person.')
    expect((await act(id, 'cancel', other)).statusCode).toBe(200)
    // the destination: the payer's account by default; another one needs evidence and is marked
    const d = await prepare(p, 100000n, reviewer, { dest_account: '99999999', evidence: 'Signed letter from the investor' })
    expect(d.json().differs_from_source).toBe(true)
    // the approver's cap is checked again: money reversed meanwhile leaves less to give back
    const rc = await receive(p, 5000n)
    await act(d.json().id, 'cancel', reviewer2)
    const big = await prepare(p, 105000n)
    expect((await inject('POST', `/api/review/receipts/${rc}/reverse`, reviewer, { reason: 'Bank recalled it' })).statusCode).toBe(200)
    expect((await act(big.json().id, 'approve')).json().error).toMatch(/more than the amount due/)
    await act(big.json().id, 'cancel', reviewer)
    // approved £1,000, sent £600: recorded, N gets £400 back, flagged, reviewers told; a commitment raised meanwhile is flagged too
    const id2 = await approved(p, 100000n)
    expect((await change(u, deal, p, '1100000')).statusCode).toBe(200)
    expect((await act(id2, 'sent', reviewer)).statusCode).toBe(200)
    const rec = await record(p, 60000n, { refund_id: id2 })
    expect(rec.statusCode, rec.body).toBe(200)
    expect(rec.json().exceptions).toEqual(['amount_differs', 'commitment_changed'])
    expect(rec.json().on_hand_minor).toBe(String(due + 40000n))
    expect((await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0].held_minor).toBe(String(due + 40000n))
    expect((await mailTo(reviewer2.email)).some((m) => m.subject === 'A refund to check' && holdsNoSeed(m.body))).toBe(true)
    // more than approved is recorded as well (fresh money first: the larger commitment used up what was due back)
    await receive(p, 1000000n)
    const id3 = await approved(p, 1000n)
    expect((await record(p, 2000n, { refund_id: id3 })).json().exceptions).toEqual(['amount_differs'])
    // a finished refund stays finished
    await expect(t.app.query("UPDATE refund_payment SET state = 'approved' WHERE id = $1", [id3])).rejects.toThrow(/stays finished/)
    // nor is what was recorded rewritten, and an open one never goes back
    await expect(t.app.query("UPDATE refund_payment SET actual_minor = 1, exceptions = '{}' WHERE id = $1", [id3])).rejects.toThrow(/stays finished/)
    await expect(t.app.query("UPDATE refund_payment SET hold_used_minor = hold_used_minor WHERE id = $1", [id3])).resolves.toBeDefined()
    await expect(t.app.query("UPDATE refund_payment SET cancelled_at = now() WHERE id = $1", [id])).rejects.toThrow(/stays finished/)
    const back = await approved(p, 1000n)
    expect((await act(back, 'sent', reviewer)).statusCode).toBe(200)
    await expect(t.app.query("UPDATE refund_payment SET state = 'approved' WHERE id = $1", [back])).rejects.toThrow(/only moves forward/)
    expect((await act(back, 'cancel', reviewer, { recall_evidence: 'Bank confirmed the recall' })).statusCode).toBe(200)
    // Codex r3 R4: what a finished refund's recall says is never rewritten or added by the app, cancelled or recorded
    await expect(t.app.query("UPDATE refund_payment SET recall_evidence = 'Rewritten later' WHERE id = $1", [back])).rejects.toThrow(/stays finished/)
    await expect(t.app.query("UPDATE refund_payment SET recall_evidence = 'Added later' WHERE id = $1", [id3])).rejects.toThrow(/stays finished/)
    // a held deal meanwhile: still recorded
    const id4 = await approved(p, 1000n)
    await t.owner.query("INSERT INTO compliance_hold (id, level, target_id, reason, applied_by) VALUES ($1, 'deal', $2, 'Checking', $3)", [randomUUID(), deal, admin.id])
    expect((await record(p, 1000n, { refund_id: id4 })).json().exceptions).toEqual(['held_meanwhile'])
    await t.owner.query("UPDATE compliance_hold SET released_at = now(), released_by = $2 WHERE target_id = $1 AND released_at IS NULL", [deal, reviewer2.id])
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'refund.recorded' AND entity_id = ANY($1)", [[id2, id3, id4]])).toBe(3)
  })

  it('TC-OPS-04 R-OPS-05 a refund recorded with something to check stays on the refund list and in the workbench, even when it clears what was due, until a reviewer other than its recorder marks it checked with a note (Codex r5 T1)', async () => {
    const { p, due } = await committed()
    await receive(p, due + 100000n)
    const one = async <T extends Record<string, unknown>>(sql: string, args: unknown[]) => (await t.owner.query<T>(sql, args)).rows[0]!
    const work = async () => ((await inject('GET', '/api/ops/work', reviewer2)).json().items as Array<{ key: string; note: string }>)
    const check = (id: string, who = reviewer2, note: unknown = 'Bank statement shows it reached the investor') => inject('POST', `/api/review/refunds/${id}/check`, who, { note })
    // all that was due back went, to another account with no evidence: nothing is due, nothing is in flight
    const id = await approved(p, 100000n)
    const rec = await record(p, 100000n, { refund_id: id, dest_account: '11112222' })
    expect(rec.statusCode, rec.body).toBe(200)
    expect(rec.json()).toMatchObject({ exceptions: ['account_differs'], in_flight_minor: '0', refund_due_minor: '0', needs_check: false })
    expect((await mailTo(reviewer2.email)).some((m) => m.subject === 'A refund to check' && /refunds list/.test(m.body))).toBe(true)
    // the mail's list and the workbench both show it, with where the money went
    const r = await row(p)
    expect(r.refunds.find((x: { id: string }) => x.id === id)).toMatchObject({ sent_to_account: '11112222', exceptions: ['account_differs'], recorded_by: reviewer.id, checked_at: null })
    expect((await work()).find((i) => i.key === `refund:${id}`)?.note).toBe('Refund recorded with something to check.')
    // not by who recorded it, nor by someone who is not a reviewer, nor with no note
    expect((await check(id, reviewer)).json().error).toBe('You recorded this refund, so someone else checks it.')
    expect((await check(id, lead)).statusCode).toBe(403)
    expect((await check(id, reviewer2, 'x')).statusCode).toBe(400)
    // a reviewer checks it: gone from both, and it stays checked
    const ok = await check(id)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(await row(p)).toBeUndefined()
    expect((await work()).some((i) => i.key === `refund:${id}`)).toBe(false)
    expect((await check(id)).json().error).toBe('This refund was already checked.')
    const checked = await one<{ checked_by: string; check_note: string; later: boolean }>(
      'SELECT checked_by, check_note, checked_at >= recorded_at AS later FROM refund_payment WHERE id = $1',
      [id],
    )
    expect(checked).toEqual({ checked_by: reviewer2.id, check_note: 'Bank statement shows it reached the investor', later: true })
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'refund.checked' AND entity_id = $1", [id])).toBe(1)
    // a refund recorded as approved has nothing to check
    await receive(p, 1000n)
    const plain = await approved(p, 1000n)
    expect((await record(p, 1000n, { refund_id: plain })).json().exceptions).toEqual([])
    expect((await check(plain)).json().error).toBe('Only a refund recorded with something to check is marked checked.')
    // the database: a check is never rewritten, dated by the database, not by who recorded it, only on such a refund, never written on insert
    // the expiry job writes only its own word over a note (Codex r6 U9: before the app's tries, so it is this line that fails
    // when the guard goes, not the app's refusal changing words)
    const note = (text: string) => tx(t.maintenance, (c) => c.query('UPDATE refund_payment SET check_note = $2 WHERE participation_id = $1 AND checked_at IS NOT NULL', [p, text]))
    await expect(note('Other text')).rejects.toThrow(/never rewritten/)
    // the app is refused by this guard or by the one keeping a finished refund as it is: either way, not rewritten
    await expect(t.app.query("UPDATE refund_payment SET check_note = 'Rewritten' WHERE id = $1", [id])).rejects.toThrow(/never rewritten|stays finished/)
    await expect(t.app.query('UPDATE refund_payment SET checked_by = $2 WHERE id = $1', [id, reviewer.id])).rejects.toThrow(/stays finished/)
    await expect(t.app.query("UPDATE refund_payment SET check_note = 'Removed' WHERE id = $1", [id])).rejects.toThrow(/stays finished/)
    await receive(p, 1000n)
    const other = (await record(p, 1000n)).json().id as string
    await expect(t.app.query("UPDATE refund_payment SET checked_by = $2, check_note = 'Fine' WHERE id = $1", [other, reviewer.id])).rejects.toThrow(/does not check it/)
    await t.app.query("UPDATE refund_payment SET checked_by = $2, checked_at = '2020-01-01', check_note = 'Fine' WHERE id = $1", [other, reviewer2.id])
    expect(await one('SELECT checked_at > recorded_at AS later FROM refund_payment WHERE id = $1', [other])).toEqual({ later: true })
    await expect(t.app.query("UPDATE refund_payment SET checked_by = $2, check_note = 'Fine' WHERE id = $1", [plain, reviewer2.id])).rejects.toThrow(/after it is recorded with something to check/)
    await expect(
      t.app.query(
        `INSERT INTO refund_payment (id, participation_id, state, reason, currency, actual_minor, source_name, source_account, dest_name, dest_account, differs_from_source,
                                     recorded_by, recorded_at, sent_on, exceptions, checked_by, checked_at, check_note)
         VALUES ($1, $2, 'recorded', 'overpaid', 'GBP', 1000, 'x', 'y', 'x', 'y', false, $3, now(), '2026-11-11', '{no_approval}', $4, now(), 'Fine')`,
        [randomUUID(), p, reviewer.id, reviewer2.id],
      ),
    ).rejects.toThrow(/checked only after it is recorded/)
    // the expiry job's own word goes over both notes
    await expect(note('Other text')).rejects.toThrow(/never rewritten/)
    await note('Removed')
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE participation_id = $1 AND check_note = 'Removed'", [p])).toBe(2)
  })

  it('TC-OPS-04 R-OPS-05 recording and checking a refund are never one update, and a recorded refund names who recorded it, so whoever checks it is someone else, and the route says so of one that names nobody (Codex r6 U1, r7 V1, r8 W1, W2)', async () => {
    const { p, due } = await committed()
    await receive(p, due + 1000n)
    const one = async <T extends Record<string, unknown>>(sql: string, args: unknown[]) => (await t.owner.query<T>(sql, args)).rows[0]!
    const open = await approved(p, 1000n)
    // Codex r8 W1: the refund already names its recorder, so only the step's own rule (not the recorder's) refuses a check
    // written with the recording: without it, the update below would be recorded and checked at once
    await t.app.query('UPDATE refund_payment SET recorded_by = $2 WHERE id = $1', [open, reviewer.id])
    // Codex r6 U1: by another or by the same person (another first: for the same person the recorder's rule refuses it too)
    for (const by of [reviewer2, reviewer]) {
      await expect(
        t.app.query(
          `UPDATE refund_payment SET state = 'recorded', actual_minor = 2000, recorded_by = $2, recorded_at = now(), sent_on = '2026-11-11', exceptions = '{amount_differs}',
                                     checked_by = $3, check_note = 'Fine' WHERE id = $1`,
          [open, reviewer.id, by.id],
        ),
      ).rejects.toThrow(/after it is recorded with something to check/)
      expect(await one('SELECT state, checked_by, checked_at FROM refund_payment WHERE id = $1', [open])).toEqual({ state: 'approved', checked_by: null, checked_at: null })
    }
    await t.app.query('UPDATE refund_payment SET recorded_by = NULL WHERE id = $1', [open])
    // Codex r7 V1: the app does not record a refund without saying who recorded it
    await expect(
      t.app.query(
        `UPDATE refund_payment SET state = 'recorded', actual_minor = 2000, recorded_at = now(), sent_on = '2026-11-11', exceptions = '{amount_differs}' WHERE id = $1`,
        [open],
      ),
    ).rejects.toThrow(/names who recorded it/)
    await expect(
      t.app.query(
        `INSERT INTO refund_payment (id, participation_id, state, reason, currency, actual_minor, source_name, source_account, dest_name, dest_account, differs_from_source,
                                     recorded_at, sent_on, exceptions)
         VALUES ($1, $2, 'recorded', 'overpaid', 'GBP', 1000, 'x', 'y', 'x', 'y', false, now(), '2026-11-11', '{no_approval}')`,
        [randomUUID(), p],
      ),
    ).rejects.toThrow(/names who recorded it/)
    expect(await one('SELECT state FROM refund_payment WHERE id = $1', [open])).toEqual({ state: 'approved' })
    // one recorded before this rule (an installed instance's older row): nobody checks it
    const old = await t.owner.connect()
    try {
      await old.query('BEGIN')
      await old.query('ALTER TABLE refund_payment DISABLE TRIGGER refund_check_once')
      await old.query(
        `UPDATE refund_payment SET state = 'recorded', actual_minor = 2000, recorded_at = now(), sent_on = '2026-11-11', exceptions = '{amount_differs}' WHERE id = $1`,
        [open],
      )
      await old.query('ALTER TABLE refund_payment ENABLE TRIGGER refund_check_once')
      await old.query('COMMIT')
    } finally {
      await old.query('ROLLBACK').catch(() => undefined)
      old.release()
    }
    for (const by of [reviewer, reviewer2]) {
      await expect(t.app.query("UPDATE refund_payment SET checked_by = $2, check_note = 'Fine' WHERE id = $1", [open, by.id])).rejects.toThrow(/does not check it/)
    }
    // Codex r8 W2: the route says so in words (the page shows them in place of the form), not a server error
    const asked = await inject('POST', `/api/review/refunds/${open}/check`, reviewer2, { note: 'Bank statement shows it reached the investor' })
    expect(asked.statusCode, asked.body).toBe(409)
    expect(asked.json().error).toBe(
      'This refund does not say who recorded it, so no one can show they are someone else: it is not marked checked here and stays on this list.',
    )
    expect(await one('SELECT checked_by, check_note FROM refund_payment WHERE id = $1', [open])).toEqual({ checked_by: null, check_note: null })
    // its blanking by the expiry job: the D4 retention block (Codex r8 W3)
  })

  it('TC-OPS-04 / R28 (3) the payer account is not known: no default destination; the account typed counts as different; the deal currency, the £1bn limit', async () => {
    const { p, due } = await committed()
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: String(due + 100000n),
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: 'Unknown',
    })
    expect(r.statusCode, r.body).toBe(200)
    expect((await prepare(p, 1000n)).json().error).toMatch(/not known: type the account/)
    // typing "unknown" again is no account either: still a different one, with evidence
    expect((await prepare(p, 1000n, reviewer, { dest_account: 'unknown' })).json().error).toMatch(/evidence/)
    expect((await prepare(p, 1000n, reviewer, { dest_account: '12345678' })).json().error).toMatch(/evidence/)
    const ok = await prepare(p, 1000n, reviewer, { dest_account: '12345678', evidence: 'The investor wrote with their account' })
    expect(ok.statusCode, ok.body).toBe(200)
    expect((await t.owner.query('SELECT differs_from_source FROM refund_payment WHERE id = $1', [ok.json().id])).rows[0]!.differs_from_source).toBe(true)
    expect((await act(ok.json().id, 'cancel', reviewer2)).statusCode).toBe(200)
    // recorded with no approval, nowhere known, no evidence: kept and flagged
    const rec = await record(p, 1000n, { dest_account: 'unknown' })
    expect(rec.statusCode, rec.body).toBe(200)
    const row2 = (await t.owner.query<{ exceptions: string[]; currency: string }>("SELECT exceptions, currency FROM refund_payment WHERE participation_id = $1 AND state = 'recorded'", [p])).rows[0]!
    expect(row2.exceptions).toContain('account_differs')
    expect(row2.currency).toBe('GBP')
    // over the database's limit: refused, not a server error
    expect((await record(p, 100_000_000_001n)).statusCode).toBe(400)
    // a year 0001 date is refused, as on the receipt
    expect((await record(p, 1000n, { sent_on: '0001-01-01' })).statusCode).toBe(400)
    expect(
      (await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, { amount_minor: '100', received_on: '1999-12-31', payer_name: 'Fay', payer_account: '1' })).statusCode,
    ).toBe(400)
  })

  it('TC-FEE-22 / TC-KYC-05 a rejection holds the money: nothing is refunded before a release decision; later money goes back to considering; the lead sees only "with the operator"', async () => {
    const { p, due, deal, u, entity } = await committed()
    await reject(entity)
    // the hold record exists with no money
    let r = await row(p)
    expect([r.hold_step, r.hold_minor, r.refund_due_minor]).toEqual(['considering', '0', '0'])
    const r1 = await receive(p, due)
    r = await row(p)
    expect([r.hold_minor, r.refund_due_minor]).toEqual([String(due), '0'])
    expect((await prepare(p, 1n)).json().error).toMatch(/more than the amount due/)
    // considering and disclosure/consent are not a release
    expect((await release(p, r1, 1000n)).json().error).toMatch(/release decision/)
    expect((await step(p, 'disclosure_consent')).statusCode).toBe(200)
    expect((await release(p, r1, 1000n)).json().error).toMatch(/release decision/)
    expect((await step(p, 'disclosure_consent')).json().error).toMatch(/does not follow/)
    expect((await step(p, 'release_allowed')).statusCode).toBe(200)
    expect((await release(p, r1, due + 1n)).json().error).toMatch(/more than/)
    const rel = await release(p, r1, 400000n)
    expect(rel.statusCode, rel.body).toBe(200)
    expect([rel.json().hold_minor, rel.json().refund_due_minor]).toEqual([String(due - 400000n), '400000'])
    // only the released part can be approved
    expect((await prepare(p, 400001n)).json().error).toMatch(/more than the amount due/)
    const id = await approved(p, 400000n)
    // new money is held and the hold starts again at considering
    await receive(p, 50000n)
    r = await row(p)
    expect([r.hold_step, r.hold_minor]).toEqual(['considering', String(due - 400000n + 50000n)])
    // the release form's receipts: each one still counted, with the part already released
    expect(r.receipts.map((x: { id: string; left_minor: string; released_minor: string }) => [x.id === r1, x.left_minor, x.released_minor])).toEqual([
      [true, String(due), '400000'],
      [false, '50000', '0'],
    ])
    expect([r.deal_id, r.currency]).toEqual([deal, 'GBP'])
    expect(await count("SELECT count(*) AS n FROM refund_todo_event WHERE participation_id = $1 AND kind = 'hold_step' AND basis IS NOT NULL", [p])).toBe(2)
    // the approval cancelled: the release it used comes back as usable, the hold stays what it was
    expect((await act(id, 'cancel', reviewer)).statusCode).toBe(200)
    r = await row(p)
    expect([r.hold_minor, r.refund_due_minor]).toEqual([String(due - 400000n + 50000n), '400000'])
    // the lead's panel: only the neutral status, and no hold figure in the body
    expect((await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Fay\t${u.email}\t\t\n` })).statusCode).toBe(200)
    const pipe = await inject('GET', `/api/deals/${deal}/pipeline`, lead)
    expect(pipe.statusCode).toBe(200)
    expect(pipe.body).not.toMatch(/"hold[a-z_]*":/)
    expect(pipe.body).toContain('with_operator')
    // a new commitment with another entity: reviewers are told, nobody else hears why
    const e2 = await newEntity(u, 'Entity Two')
    await passKyc(e2)
    expect((await commit(u, deal, e2, '1000000')).statusCode).toBe(200)
    expect((await mailTo(reviewer2.email)).some((m) => m.subject === 'A new commitment to check')).toBe(true)
    expect((await mailTo(u.email)).some((m) => /\bhold|reject|release/i.test(m.subject + m.body))).toBe(false)
  })
})


describe('D4 unallocated money and payment queries (R-OPS-04, R-PAY-07, R-PAY-08)', () => {
  async function committed(amount = '1000000') {
    const deal = await liveDeal(lead)
    const inv = await investor(deal)
    expect((await commit(inv.u, deal, inv.entity, amount)).statusCode).toBe(200)
    const p = await pid(inv.u, deal)
    const due = BigInt((await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [p])).rows[0]!.d)
    return { deal, p, due, ...inv }
  }
  async function receive(p: string, amount: bigint, payer = 'Fay Fictional') {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: String(amount),
      received_on: '2026-11-10',
      payer_name: payer,
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
    return r.json().id as string
  }
  /** C-FEE-4 N as every screen counts it. */
  const onHand = async (p: string) =>
    BigInt(
      (
        await t.owner.query<{ n: string }>(
          `SELECT ((SELECT coalesce(sum(amount_minor - moved_out_minor), 0) FROM receipt WHERE participation_id = $1 AND reversed_at IS NULL)
                 - (SELECT coalesce(sum(CASE WHEN state = 'recorded' THEN actual_minor WHEN state IN ('approved', 'sent') THEN amount_minor ELSE 0 END), 0)
                      FROM refund_payment WHERE participation_id = $1))::text AS n`,
          [p],
        )
      ).rows[0]!.n,
    )
  const list = (amount: bigint, extra: Record<string, unknown> = {}) =>
    inject('POST', '/api/review/unallocated', reviewer, {
      currency: 'GBP',
      amount_minor: String(amount),
      received_on: '2026-11-11',
      payer_name: 'Fay Fictional',
      payer_account: '87654321',
      ...extra,
    })
  const allocate = (id: string, parts: Array<[string, bigint]>, who = reviewer) =>
    inject('POST', `/api/review/unallocated/${id}/allocate`, who, { parts: parts.map(([p, a]) => ({ participation_id: p, amount_minor: String(a) })) })
  const move = (receipt: string, parts: Array<[string | null, bigint]>, who = reviewer) =>
    inject('POST', `/api/review/receipts/${receipt}/move`, who, {
      parts: parts.map(([p, a]) => ({ participation_id: p, amount_minor: String(a) })),
      reason: 'Paid with the wrong reference',
    })
  const openRows = async () => (await inject('GET', '/api/review/unallocated', reviewer)).json().rows as Array<Record<string, unknown> & { id: string }>

  it('TC-OPS-03 listed in no N, suggested across deals, allocated whole or split to the penny, other currency refused, returned only by a second person', async () => {
    // an amount nobody else in the test database owes, so these two rank first
    const a = await committed('1234567')
    const b = await committed('1234567')
    const r = await list(a.due)
    expect(r.statusCode, r.body).toBe(200)
    const id = r.json().id as string
    expect([await onHand(a.p), await onHand(b.p)]).toEqual([0n, 0n])
    const row = (await openRows()).find((x) => x.id === id)!
    expect([row.days_open, row.owner]).toEqual([0, reviewer.id])
    // suggestions only, across deals: same amount owed and the payer's name
    const sug = row.suggestions as Array<{ participation_id: string; by_amount: boolean; by_name: boolean; deal_code: string }>
    expect(sug.filter((s) => [a.p, b.p].includes(s.participation_id)).map((s) => [s.by_amount, s.by_name])).toEqual([
      [true, true],
      [true, true],
    ])
    // the lead never sees the list
    expect((await inject('GET', '/api/review/unallocated', lead)).statusCode).toBe(403)
    // split: the parts must add up exactly
    expect((await allocate(id, [[a.p, 500000n], [b.p, a.due - 500001n]])).json().error).toMatch(/add up/)
    expect((await allocate(id, [[a.p, 500000n], [a.p, a.due - 500000n]])).json().error).toMatch(/different place/)
    const split = await allocate(id, [
      [a.p, 500000n],
      [b.p, a.due - 500000n],
    ])
    expect(split.statusCode, split.body).toBe(200)
    expect(split.json().outcome).toBe('split')
    expect([await onHand(a.p), await onHand(b.p)]).toEqual([500000n, a.due - 500000n])
    expect((await allocate(id, [[a.p, a.due]])).json().error).toMatch(/already been dealt with/)
    expect(await count("SELECT count(*) AS n FROM receipt WHERE unallocated_id = $1 AND source = 'unallocated'", [id])).toBe(2)
    // whole, to one person
    const whole = (await list(1000n)).json().id as string
    expect((await allocate(whole, [[a.p, 1000n]])).json().outcome).toBe('allocated')
    expect(await onHand(a.p)).toBe(501000n)
    // another currency from the deal's cannot be allocated
    const eur = (await list(1000n, { currency: 'EUR' })).json().id as string
    expect((await allocate(eur, [[a.p, 1000n]])).json().error).toMatch(/another currency/)
    expect(await onHand(a.p)).toBe(501000n)
    // return: asked by one, approved by another; nothing else meanwhile
    expect((await inject('POST', `/api/review/unallocated/${eur}/return`, reviewer, { basis: 'Nobody can be found' })).statusCode).toBe(200)
    expect((await allocate(eur, [[a.p, 1000n]])).json().error).toMatch(/waiting for approval/)
    expect((await inject('POST', `/api/review/unallocated/${eur}/return/approve`, reviewer)).json().error).toMatch(/other than/)
    expect((await inject('POST', `/api/review/unallocated/${eur}/return/approve`, reviewer2)).statusCode).toBe(200)
    expect((await openRows()).some((x) => x.id === eur)).toBe(false)
    expect((await t.owner.query('SELECT outcome, returned_approved_by FROM unallocated_receipt WHERE id = $1', [eur])).rows[0]).toEqual({
      outcome: 'returned',
      returned_approved_by: reviewer2.id,
    })
    // every outcome is audited
    for (const action of ['unallocated.listed', 'unallocated.split', 'unallocated.allocated', 'unallocated.return_requested', 'unallocated.returned'])
      expect(await count('SELECT count(*) AS n FROM audit WHERE action = $1', [action])).toBeGreaterThan(0)
  })

  it('TC-OPS-03 a move changes both N; money approved, sent, refunded, used by a confirmed allocation or held cannot move; at most what is free', async () => {
    const a = await committed()
    const b = await committed()
    const rc = await receive(a.p, a.due)
    expect((await move(rc, [[a.p, 1n]])).json().error).toMatch(/already with this person/)
    expect((await move(rc, [[b.p, 300000n]])).statusCode).toBe(200)
    expect([await onHand(a.p), await onHand(b.p)]).toEqual([a.due - 300000n, 300000n])
    // what both investors' pages count as received
    expect((await inject('GET', `/api/my/deals/${a.deal}`, a.u)).json().participations[0].held_minor).toBe(String(a.due - 300000n))
    expect((await inject('GET', `/api/my/deals/${b.deal}`, b.u)).json().participations[0].held_minor).toBe('300000')
    // a refund approved for A: it is in flight, so only the rest is free to move
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = clock_timestamp() WHERE id = $1", [a.p])
    const prep = await inject('POST', `/api/review/participations/${a.p}/refunds`, reviewer, { amount_minor: '100000' })
    expect(prep.statusCode, prep.body).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${prep.json().id}/approve`, reviewer2)).statusCode).toBe(200)
    const free = a.due - 400000n
    expect(await onHand(a.p)).toBe(free)
    expect((await move(rc, [[b.p, free + 1n]])).json().error).toMatch(/free to move/)
    expect((await move(rc, [[b.p, free]])).statusCode).toBe(200)
    // sent, then recorded: still nothing left to move
    expect((await inject('POST', `/api/review/refunds/${prep.json().id}/sent`, reviewer)).statusCode).toBe(200)
    expect((await move(rc, [[b.p, 1n]])).json().error).toMatch(/free to move/)
    expect((await inject('POST', `/api/review/participations/${a.p}/refund-records`, reviewer, { submission_id: randomUUID(), actual_minor: '100000', sent_on: '2026-11-11', refund_id: prep.json().id })).statusCode).toBe(200)
    expect((await move(rc, [[b.p, 1n]])).json().error).toMatch(/free to move/)
    expect([await onHand(a.p), await onHand(b.p)]).toEqual([0n, a.due - 100000n])
    // used by a confirmed allocation (`settled`, D5): `movable` in the lib test (TC-FEE-19 after settled)
    // held money (a KYC rejection) does not move before a release decision
    const h = await committed()
    const hr = await receive(h.p, h.due)
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, h.entity])
    expect((await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })).statusCode).toBe(200)
    expect((await move(hr, [[b.p, 1n]])).json().error).toMatch(/free to move|Held money/)
    expect(await onHand(h.p)).toBe(h.due)
    // back to unallocated money, and the moved receipt says where it came from
    const bReceipt = (await t.owner.query<{ id: string }>('SELECT id FROM receipt WHERE participation_id = $1 AND moved_from = $2 LIMIT 1', [b.p, rc])).rows[0]!.id
    const back = await move(bReceipt, [[null, 1000n]])
    expect(back.statusCode, back.body).toBe(200)
    const u = back.json().moved[0].unallocated as string
    expect((await openRows()).find((x) => x.id === u)?.amount_minor).toBe('1000')
    expect(await onHand(b.p)).toBe(a.due - 100000n - 1000n)
    // the lead cannot reach the route
    expect((await move(bReceipt, [[a.p, 1n]], lead)).statusCode).toBe(403)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'receipt.moved'")).toBeGreaterThanOrEqual(3)
  })

  it('TC-OPS-03 / TC-CMP-01 a reviewer who invests in a deal cannot allocate to it, move money off it, see it suggested or decide its payment queries', async () => {
    const deal = await liveDeal(lead)
    const rv = await staff(unique('revalloc'), ['reviewer'])
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    await inject('POST', '/api/invite/accept', { ...rv, cookie: `${rv.cookie}; ${await open(tokenOf(await urlOf(deal, link.id)))}` }, {})
    await qualify(rv, `Staff ${rv.email}`)
    const e = await newEntity(rv)
    await passKyc(e)
    await commit(rv, deal, e, '1000000')
    const mine = await pid(rv, deal)
    const other = await committed()
    const inv = await investor(deal)
    expect((await commit(inv.u, deal, inv.entity, '1000000')).statusCode).toBe(200)
    const theirs = await pid(inv.u, deal)
    const id = (await list(1000n)).json().id as string
    const seen = (await inject('GET', '/api/review/unallocated', rv)).json().rows.find((x: { id: string }) => x.id === id)
    expect(seen.suggestions.some((x: { participation_id: string }) => [mine, theirs].includes(x.participation_id))).toBe(false)
    // nor among the people the screen offers to assign to by hand
    const offered = (await inject('GET', '/api/review/unallocated', rv)).json().people as Array<{ participation_id: string; owed_minor: string; currency: string }>
    expect(offered.some((x) => [mine, theirs].includes(x.participation_id))).toBe(false)
    expect(offered.find((x) => x.participation_id === other.p)).toMatchObject({ currency: 'GBP', owed_minor: String(other.due) })
    expect((await allocate(id, [[theirs, 1000n]], rv)).json().error).toMatch(/invest in/)
    const rc = await receive(theirs, 5000n, 'Uncle Bob')
    expect((await move(rc, [[other.p, 1000n]], rv)).json().error).toMatch(/invest in/)
    const oc = await receive(other.p, 5000n)
    expect((await move(oc, [[theirs, 1000n]], rv)).json().error).toMatch(/invest in/)
    const q = (await inject('GET', '/api/review/transfer-queries', reviewer)).json().rows.find((x: { participation_id: string }) => x.participation_id === theirs)
    expect((await inject('GET', '/api/review/transfer-queries', rv)).json().rows.some((x: { id: string }) => x.id === q.id)).toBe(false)
    expect((await inject('POST', `/api/review/transfer-queries/${q.id}/decide`, rv, { decision: 'approved', note: 'Looks fine' })).json().error).toMatch(/invest in/)
  })

  it('TC-PAY-05 a wrong reference goes on the list to check; a payment from someone else is approved by a reviewer; stuck payments get the trace text', async () => {
    const a = await committed()
    // R-PAY-07: the investor reports it; once, until dealt with; nobody else can for them
    const report = (who: Client) => inject('POST', `/api/my/participations/${a.p}/reference-report`, who, { note: 'I used my old reference' })
    expect((await report(a.u)).statusCode).toBe(200)
    expect((await report(a.u)).json().error).toMatch(/already told us/)
    const other = await committed()
    expect((await report(other.u)).json().error).toBe('Not found.')
    expect((await mailTo(reviewer2.email)).some((m) => m.subject === 'A payment needs checking')).toBe(true)
    let qs = (await inject('GET', '/api/review/transfer-queries', reviewer)).json().rows as Array<{ id: string; kind: string; participation_id: string; status: string }>
    const wrong = qs.find((q) => q.participation_id === a.p && q.kind === 'wrong_reference')!
    expect(wrong.status).toBe('open')
    expect((await inject('POST', `/api/review/transfer-queries/${wrong.id}/decide`, reviewer, { decision: 'approved', note: 'Found it' })).json().error).toMatch(/closed once/)
    expect((await inject('POST', `/api/review/transfer-queries/${wrong.id}/decide`, reviewer, { decision: 'closed', note: 'Found it and allocated' })).statusCode).toBe(200)
    // R-PAY-08: someone else paid; listed, and only a reviewer approves
    await receive(a.p, 1000n, 'Uncle Bob')
    await receive(a.p, 1000n, 'unknown')
    qs = (await inject('GET', '/api/review/transfer-queries', reviewer)).json().rows
    const third = qs.filter((q) => q.participation_id === a.p && q.kind === 'third_party')
    expect(third).toHaveLength(1)
    const admin2 = await staff(unique('moneyadmin'), ['admin'])
    expect((await inject('POST', `/api/review/transfer-queries/${third[0]!.id}/decide`, admin2, { decision: 'approved', note: 'Family member' })).json().error).toMatch(
      /Only a reviewer/,
    )
    expect((await inject('POST', `/api/review/transfer-queries/${third[0]!.id}/decide`, reviewer, { decision: 'closed', note: 'Family member' })).json().error).toMatch(
      /approved or declined/,
    )
    expect((await inject('POST', `/api/review/transfer-queries/${third[0]!.id}/decide`, reviewer, { decision: 'approved', note: 'Family member' })).statusCode).toBe(200)
    expect((await inject('POST', `/api/review/transfer-queries/${third[0]!.id}/decide`, reviewer2, { decision: 'declined', note: 'Changed mind' })).json().error).toMatch(
      /already been decided/,
    )
    // and the database keeps it decided: not re-decided, given other evidence, or reopened
    for (const sql of [
      "UPDATE payment_query SET status = 'declined' WHERE id = $1",
      "UPDATE payment_query SET decision_note = 'Other evidence' WHERE id = $1",
      "UPDATE payment_query SET status = 'open', decided_by = NULL, decided_at = NULL, decision_note = NULL WHERE id = $1",
    ])
      await expect(t.app.query(sql, [third[0]!.id]), sql).rejects.toThrow(/stays decided/)
    await expect(t.app.query("UPDATE payment_query SET decision_note = 'Other' WHERE id = $1", [wrong.id])).rejects.toThrow(/stays decided/)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action IN ('payment_query.raised', 'payment_query.closed', 'payment_query.approved')")).toBeGreaterThanOrEqual(4)
    // R-PAY-07: the instructions carry how to trace a payment that has not arrived
    const s = await committed()
    expect((await sign(s.u, s.p)).statusCode).toBe(200)
    expect((await instructions(s.u, s.p)).json().stuck_payment_help).toMatch(/MT103 .*UETR/)
  })
})

describe('D4 statement import, Goten read-back and roster (R-OPS-07, §5.7)', () => {
  async function committed(amount = '1000000', over: Record<string, unknown> = {}) {
    const deal = await liveDeal(lead, over)
    const inv = await investor(deal)
    expect((await commit(inv.u, deal, inv.entity, amount)).statusCode).toBe(200)
    const p = await pid(inv.u, deal)
    const q = (await t.owner.query<{ d: string; reference: string }>('SELECT cash_due_minor::text AS d, reference FROM participation WHERE id = $1', [p])).rows[0]!
    return { deal, p, due: BigInt(q.d), reference: q.reference, ...inv }
  }
  /** Another investor in the same deal. */
  async function another(deal: string, amount = '1000000') {
    const inv = await investor(deal)
    expect((await commit(inv.u, deal, inv.entity, amount)).statusCode).toBe(200)
    const p = await pid(inv.u, deal)
    return { p, ...inv }
  }
  const onHand = async (p: string) =>
    BigInt(
      (
        await t.owner.query<{ n: string }>(
          `SELECT ((SELECT coalesce(sum(amount_minor - moved_out_minor), 0) FROM receipt WHERE participation_id = $1 AND reversed_at IS NULL)
                 - (SELECT coalesce(sum(CASE WHEN state = 'recorded' THEN actual_minor WHEN state IN ('approved', 'sent') THEN amount_minor ELSE 0 END), 0)
                      FROM refund_payment WHERE participation_id = $1))::text AS n`,
          [p],
        )
      ).rows[0]!.n,
    )
  const money = (m: bigint) => `${m / 100n}.${String(m % 100n).padStart(2, '0')}`
  const statement = (rows: Array<[string, string, bigint, string, string] | [string, string, bigint, string, string, string]>, withCurrency = false) =>
    [
      withCurrency ? 'transaction_id,date,amount,payer,reference,currency' : 'transaction_id,date,amount,payer,reference',
      ...rows.map(([id, date, amount, payer, ref, ccy]) => [id, date, money(amount), payer, ref, ...(withCurrency ? [ccy ?? ''] : [])].join(',')),
    ].join('\n')
  const ledgerCsv = (rows: Array<[string, bigint, string, string, string]>) =>
    [
      'transaction_id,date,amount,payer,reference,status,investor_id,investor_name,decided_by,withdrawn_on,currency',
      ...rows.map(([id, amount, status, investorId, payer]) => [id, '2026-11-10', money(amount), payer, 'REF', status, investorId, 'Name', 'auto', '', 'GBP'].join(',')),
    ].join('\n')
  const accounts = async () => (await inject('GET', '/api/review/receiving-accounts', reviewer)).json().accounts as Array<{ account: string; currency: string }>
  const gbp = async () => (await accounts()).find((a) => a.currency === 'GBP')!.account
  type Row = { n: number; kind: string; participation_id: string | null; receipt_id: string | null; reason?: string; pair_with?: string[]; late?: boolean; amount_minor: string | null }
  const importStatement = async (csv: string, account?: string) => {
    const r = await inject('POST', '/api/review/statement-imports', reviewer, { account: account ?? (await gbp()), csv })
    expect(r.statusCode, r.body).toBe(200)
    return r.json() as { import_id: string; rows: Row[]; already_imported: number[]; errors?: unknown[] }
  }
  const decide = (imp: string, n: number, decision: string, extra: Record<string, unknown> = {}, who = reviewer) =>
    inject('POST', `/api/review/imports/${imp}/rows/${n}`, who, { decision, ...extra })
  async function receive(p: string, amount: bigint) {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, { amount_minor: String(amount), received_on: '2026-11-10', payer_name: 'Fay Fictional', payer_account: '12345678' })
    expect(r.statusCode, r.body).toBe(200)
    return r.json().id as string
  }

  it('TC-OPS-06 the receiving account first; its currency only: a reference to a EUR deal or a EUR currency cell goes to unallocated, N unchanged', async () => {
    const eur = await committed('1000000', { terms: { ...(draftFor('x').terms as object), currency: 'EUR' } })
    const g = await committed()
    const none = await inject('POST', '/api/review/statement-imports', reviewer, { csv: statement([['', '2026-11-10', 1_000_000n, 'Fay', eur.reference]]) })
    expect([none.statusCode, none.json().error]).toEqual([409, expect.stringMatching(/receiving account/)])
    expect((await accounts()).map((a) => a.currency).sort()).toEqual(['EUR', 'GBP', 'USD'])
    const r = await importStatement(statement([['', '2026-11-10', 1_000_000n, 'Fay', eur.reference]]))
    expect(r.rows).toMatchObject([{ kind: 'unallocated', reason: 'deal_currency', amount_minor: '1000000' }])
    // a currency cell naming another currency, with a GBP person's reference
    const c = await importStatement(statement([['X-EUR-1', '2026-11-10', 500_000n, 'Fay', g.reference, 'EUR']], true))
    expect(c.rows).toMatchObject([{ kind: 'unallocated', reason: 'currency_column' }])
    expect([await onHand(eur.p), await onHand(g.p)]).toEqual([0n, 0n])
    // decided: the money is listed in pounds, the account's currency, never as euros
    const d = await decide(r.import_id, 1, 'unallocated')
    expect(d.statusCode, d.body).toBe(200)
    const u = (await t.owner.query<{ currency: string; amount_minor: string }>('SELECT currency, amount_minor FROM unallocated_receipt WHERE id = $1', [d.json().unallocated_id])).rows[0]
    expect(u).toEqual({ currency: 'GBP', amount_minor: '1000000' })
    expect(await onHand(eur.p)).toBe(0n)
    // a match cannot be recorded into the other deal either
    expect((await decide(c.import_id, 1, 'record')).statusCode).toBe(409)
  })

  it('TC-OPS-06 three references in one file: each matched, nothing counts before a person confirms; unknown and several go to unallocated; a second import counts nothing twice', async () => {
    const a = await committed()
    const b = await another(a.deal)
    const c = await committed()
    const refOf = async (p: string) => (await t.owner.query<{ reference: string }>('SELECT reference FROM participation WHERE id = $1', [p])).rows[0]!.reference
    const bRef = await refOf(b.p)
    const csv = statement([
      ['', '2026-11-10', a.due, 'Fay Fictional', `INV ${a.reference}`],
      ['', '2026-11-10', 300_000n, 'Fay Fictional', `${bRef} and ${c.reference}`],
      ['', '2026-11-10', 400_000n, 'Fay Fictional', c.reference.toLowerCase()],
      ['', '2026-11-10', 700_000n, 'Somebody', 'no reference here'],
    ])
    const r = await importStatement(csv)
    expect(r.rows.map((x) => [x.kind, x.participation_id ?? x.reason])).toEqual([
      ['match', a.p],
      ['unallocated', 'several'],
      ['match', c.p],
      ['unallocated', 'no_match'],
    ])
    expect([await onHand(a.p), await onHand(b.p), await onHand(c.p)]).toEqual([0n, 0n, 0n])
    expect((await decide(r.import_id, 1, 'record')).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(a.due)
    expect((await decide(r.import_id, 1, 'record')).json().error).toMatch(/already been decided/)
    expect((await decide(r.import_id, 1 + 1, 'record')).json().error).toMatch(/not a choice/)
    // the same file again: the confirmed line is known; the others are offered again, never counted twice
    const again = await importStatement(csv)
    expect(again.already_imported).toEqual([2])
    expect(again.rows.map((x) => x.kind)).toEqual(['unallocated', 'match', 'unallocated'])
    // the first import's undecided row and the second's are one line: only one person can take it
    expect((await decide(r.import_id, 3, 'record')).statusCode).toBe(200)
    expect((await decide(again.import_id, 2, 'record')).json().error).toMatch(/taken in already/)
    expect(await onHand(c.p)).toBe(400_000n)
    // a statement is only a period: a later file without these lines offers nothing to undo
    const later = await importStatement(statement([['', '2026-11-12', 1_000n, 'Somebody', 'nothing']]))
    expect(later.rows.map((x) => x.kind)).toEqual(['unallocated'])
    // a line a person says is not money to count is remembered as looked at
    expect((await decide(later.import_id, 1, 'skip')).statusCode).toBe(200)
    expect((await importStatement(statement([['', '2026-11-12', 1_000n, 'Somebody', 'nothing']]))).already_imported).toEqual([2])
  })

  it('TC-OPS-06 the same transfer recorded by hand: offered as a pair, counted once; recorded money stores the account currency', async () => {
    const a = await committed()
    const hand = await receive(a.p, 250_000n)
    const r = await importStatement(statement([['BANK-77', '2026-11-10', 250_000n, 'Fay Fictional', a.reference]]))
    expect(r.rows[0]).toMatchObject({ kind: 'match', pair_with: [hand], late: false })
    // what the screen shows to say "the same transfer"
    expect((r.rows[0] as unknown as { pair_details: unknown }).pair_details).toEqual([
      { id: hand, received_on: '2026-11-10', amount_minor: '250000', payer_name: 'Fay Fictional', source: 'manual' },
    ])
    expect((await decide(r.import_id, 1, 'pair', { receipt_id: randomUUID() })).json().error).toMatch(/cannot be paired/)
    expect((await decide(r.import_id, 1, 'pair', { receipt_id: hand })).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(250_000n)
    // the same transfer read back from Goten too: still offered as a pair, still counted once
    const gl = await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, {
      ledger_name: 'Main',
      csv: ledgerCsv([['G1', 250_000n, 'confirmed', a.p, 'Fay Fictional']]),
    })
    expect(gl.statusCode, gl.body).toBe(200)
    expect(gl.json().rows[0]).toMatchObject({ kind: 'added', pair_with: [hand] })
    expect((await decide(gl.json().import_id, 1, 'pair', { receipt_id: hand })).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(250_000n)
    // the statement's own line is already on that receipt: the bank line again is not new
    expect((await importStatement(statement([['BANK-77', '2026-11-10', 250_000n, 'Fay Fictional', a.reference]]))).rows).toEqual([])
    // another transfer of the same amount in that account: the receipt already has this account's line, so it is not offered
    expect((await importStatement(statement([['BANK-79', '2026-11-12', 250_000n, 'Fay Fictional', a.reference]]))).rows[0]).toMatchObject({ kind: 'match', pair_with: [] })
    // money recorded from a statement keeps the account's currency and says where it came from (`settled` and its late money are D5; lib tests)
    const more = await importStatement(statement([['BANK-78', '2026-11-11', 10_000n, 'Fay Fictional', a.reference]]))
    expect(more.rows[0]).toMatchObject({ kind: 'match', late: false, pair_with: [] })
    const d = await decide(more.import_id, 1, 'record')
    expect(d.statusCode, d.body).toBe(200)
    const rc = (await t.owner.query<{ currency: string; source: string }>('SELECT currency, source FROM receipt WHERE id = $1', [d.json().receipt_id])).rows[0]
    expect(rc).toEqual({ currency: 'GBP', source: 'statement' })
  })

  it('TC-IO-02 read-back: unbooked lines do not count; re-import counts nothing twice; two identical transfers count twice; ledgers do not clash; pair, then undo only on a person’s word', async () => {
    const a = await committed('2000000')
    const b = await another(a.deal)
    const hand = await receive(a.p, 500_000n)
    const handB = await receive(b.p, 123_400n)
    const file1 = ledgerCsv([
      ['T1', 500_000n, 'auto', a.p, 'Fay Fictional'],
      ['T2', 500_000n, 'confirmed', a.p, 'Fay Fictional'],
      ['', 200_000n, 'confirmed', b.p, 'Fay Fictional'],
      ['', 200_000n, 'confirmed', b.p, 'Fay Fictional'],
      ['T9', 900_000n, 'suggested', '', 'Fay Fictional'],
    ])
    const up = await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_name: 'Main', csv: file1 })
    expect(up.statusCode, up.body).toBe(200)
    const r = up.json() as { import_id: string; ledger_id: string; rows: Row[]; not_booked: number[]; unpaired_manual: string[] }
    expect(r.rows.map((x) => [x.kind, x.participation_id, x.amount_minor])).toEqual([
      ['added', a.p, '500000'],
      ['added', a.p, '500000'],
      ['added', b.p, '200000'],
      ['added', b.p, '200000'],
    ])
    expect(r.not_booked).toEqual([6])
    expect(r.rows[0]!.pair_with).toEqual([hand])
    expect(r.unpaired_manual.sort()).toEqual([hand, handB].sort())
    expect(await onHand(a.p)).toBe(500_000n)
    expect((await decide(r.import_id, 1, 'pair', { receipt_id: hand })).statusCode).toBe(200)
    for (const n of [2, 3, 4]) expect((await decide(r.import_id, n, 'record')).statusCode).toBe(200)
    // hand £5,000 + ledger £5,000 (the same) + £5,000 = £10,000; two identical transfers on one day are two
    expect([await onHand(a.p), await onHand(b.p)]).toEqual([1_000_000n, 123_400n + 400_000n])
    // the same file again: nothing new
    const again = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_id: r.ledger_id, csv: file1 })).json()
    expect([again.rows, again.unchanged, again.unpaired_manual]).toEqual([[], 4, [handB]])
    expect((await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_name: 'Main', csv: file1 })).json().error).toMatch(/already has a ledger/)
    // another ledger with the same transaction ID: no clash
    const other = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_name: 'Second', csv: ledgerCsv([['T1', 500_000n, 'auto', a.p, 'X']]) })).json()
    expect(other.rows.map((x: Row) => x.kind)).toEqual(['added'])
    // a corrected import without T2 and without T1: offered to undo, nothing changes until a person confirms
    const fixed = (
      await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, {
        ledger_id: r.ledger_id,
        csv: ledgerCsv([
          ['', 200_000n, 'confirmed', b.p, 'Fay Fictional'],
          ['', 200_000n, 'confirmed', b.p, 'Fay Fictional'],
        ]),
      })
    ).json() as { import_id: string; rows: Row[] }
    expect(fixed.rows.map((x) => x.kind)).toEqual(['gone', 'gone'])
    expect(await onHand(a.p)).toBe(1_000_000n)
    const goneHand = fixed.rows.find((x) => x.receipt_id === hand)!
    const goneT2 = fixed.rows.find((x) => x.receipt_id !== hand)!
    expect((await decide(fixed.import_id, goneT2.n, 'reverse')).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(500_000n)
    // the hand record was only paired: the pairing ends, the record stays
    expect((await decide(fixed.import_id, goneHand.n, 'reverse')).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(500_000n)
    // a changed line: another amount under the same ID reverses the old receipt and takes the new one, once confirmed
    const changed = (
      await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_id: r.ledger_id, csv: ledgerCsv([['T1', 600_000n, 'auto', a.p, 'X']]) })
    ).json() as { import_id: string; rows: Row[] }
    expect(changed.rows.map((x) => x.kind).sort()).toEqual(['added', 'gone', 'gone'])
  })

  it('TC-IO-02 a changed ledger line is undone and replaced only when confirmed; not by someone with a stake', async () => {
    const a = await committed()
    const first = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_name: 'L', csv: ledgerCsv([['T1', 300_000n, 'auto', a.p, 'X']]) })).json()
    const twice = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_id: first.ledger_id, csv: ledgerCsv([['T1', 300_000n, 'auto', a.p, 'X']]) })).json()
    expect((await decide(first.import_id, 1, 'record')).statusCode).toBe(200)
    // the same line proposed by two imports before either was decided counts once
    expect((await decide(twice.import_id, 1, 'record')).json().error).toMatch(/taken in already/)
    const next = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_id: first.ledger_id, csv: ledgerCsv([['T1', 350_000n, 'auto', a.p, 'X']]) })).json()
    expect(next.rows).toMatchObject([{ kind: 'changed', amount_minor: '350000', receipt_id: expect.any(String) }])
    expect(await onHand(a.p)).toBe(300_000n)
    expect((await decide(next.import_id, 1, 'record')).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(350_000n)
    // the lead has a stake (and no money role)
    expect((await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, lead, { ledger_id: first.ledger_id, csv: ledgerCsv([]) })).statusCode).toBe(403)
  })

  it('TC-IO-02 a changed line paired with a hand record: the new amount is not recorded on top; reversed by hand first, then taken in once', async () => {
    const a = await committed()
    const hand = await receive(a.p, 100_000n)
    const first = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_name: 'L', csv: ledgerCsv([['T1', 100_000n, 'auto', a.p, 'X']]) })).json()
    expect((await decide(first.import_id, 1, 'pair', { receipt_id: hand })).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(100_000n)
    // Goten now books T1 at £900: the hand £1,000 stays, so recording £900 as well would make £1,900
    const next = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_id: first.ledger_id, csv: ledgerCsv([['T1', 90_000n, 'auto', a.p, 'X']]) })).json()
    expect(next.rows).toMatchObject([{ kind: 'changed', receipt_id: hand, amount_minor: '90000' }])
    expect((await decide(next.import_id, 1, 'record')).json().error).toMatch(/paired with money recorded another way/)
    expect(await onHand(a.p)).toBe(100_000n)
    // the person puts the hand record right, then the ledger's amount is taken in once
    expect((await inject('POST', `/api/review/receipts/${hand}/reverse`, reviewer, { reason: 'Goten has the right amount' })).statusCode).toBe(200)
    const again = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_id: first.ledger_id, csv: ledgerCsv([['T1', 90_000n, 'auto', a.p, 'X']]) })).json()
    const row = (again.rows as Row[]).find((x) => x.amount_minor === '90000')!
    expect((await decide(again.import_id, row.n, 'record')).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(90_000n)
  })

  it('TC-IO-02 a paired line gone and back at another amount: not recorded on top of the hand record that stayed; after its reversal taken in once', async () => {
    const a = await committed()
    const hand = await receive(a.p, 100_000n)
    const first = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_name: 'L', csv: ledgerCsv([['T1', 100_000n, 'auto', a.p, 'X']]) })).json()
    expect((await decide(first.import_id, 1, 'pair', { receipt_id: hand })).statusCode).toBe(200)
    // T1 leaves the ledger: ending the pairing keeps the hand £1,000
    const gone = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_id: first.ledger_id, csv: ledgerCsv([['T2', 5_000n, 'auto', a.p, 'X']]) })).json()
    const goneRow = (gone.rows as Row[]).find((x) => x.kind === 'gone')!
    expect((await decide(gone.import_id, goneRow.n, 'reverse')).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(100_000n)
    // T1 comes back at £900, now a new line: recording it as well would make £1,900
    const back = (await inject('POST', `/api/review/deals/${a.deal}/ledger-imports`, reviewer, { ledger_id: first.ledger_id, csv: ledgerCsv([['T1', 90_000n, 'auto', a.p, 'X']]) })).json()
    const t1 = (back.rows as Row[]).find((x) => x.amount_minor === '90000')!
    expect(t1.kind).toBe('added')
    expect((await decide(back.import_id, t1.n, 'record')).json().error).toMatch(/paired with money recorded another way, which still counts/)
    expect(await onHand(a.p)).toBe(100_000n)
    expect((await inject('POST', `/api/review/receipts/${hand}/reverse`, reviewer, { reason: 'Goten has the right amount' })).statusCode).toBe(200)
    expect((await decide(back.import_id, t1.n, 'record')).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(90_000n)
  })

  it('TC-OPS-06 someone with a stake in the matched deal decides nothing about a statement line: not record, set aside or skip', async () => {
    const a = await committed()
    const staked = await staff(unique('staked'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [a.deal, staked.id])
    const r = await importStatement(statement([['', '2026-11-10', 100_000n, 'Fay Fictional', a.reference]]))
    expect(r.rows).toMatchObject([{ kind: 'match', participation_id: a.p }])
    for (const choice of ['record', 'unallocated', 'skip'])
      expect((await decide(r.import_id, 1, choice, {}, staked)).json().error, choice).toMatch(/deal you lead, work on/)
    expect(await count('SELECT count(*) AS n FROM imported_line WHERE import_id = $1', [r.import_id])).toBe(0)
    expect((await decide(r.import_id, 1, 'record')).statusCode).toBe(200)
    expect(await onHand(a.p)).toBe(100_000n)
  })

  it('TC-IO-01 / TC-IO-03 / TC-IO-06 / TC-IO-10 roster: issued references exported with own terms, refund_only withdrawn, refunded net, no reference named', async () => {
    const a = await committed()
    await sign(a.u, a.p)
    expect((await instructions(a.u, a.p)).statusCode).toBe(200)
    const b = await another(a.deal)
    const c = await another(a.deal)
    await sign(c.u, c.p)
    expect((await instructions(c.u, c.p)).statusCode).toBe(200)
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = clock_timestamp() WHERE id = $1", [c.p])
    await receive(c.p, 100_000n)
    const prep = await inject('POST', `/api/review/participations/${c.p}/refunds`, reviewer, { amount_minor: '100000' })
    expect(prep.statusCode, prep.body).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${prep.json().id}/approve`, reviewer2)).statusCode).toBe(200)
    const r = await inject('GET', `/api/review/deals/${a.deal}/roster`, reviewer)
    expect(r.statusCode, r.body).toBe(200)
    const out = r.json()
    const lines = (out.csv as string).trimEnd().split('\r\n')
    expect(lines[0]).toBe('investor_id,name,email,reference,cash_due,scheme,own_fee_mode,own_fee_rate,own_fee_fixed,carry,refunded,refund_only,currency')
    const cells = lines.slice(1).map((l) => l.split(','))
    expect(cells.map((x) => [x[0], x[10], x[11]])).toEqual([
      [a.p, '0.00', ''],
      [c.p, '1000.00', 'withdrawn'],
    ])
    // each person's own frozen terms, never empty (empty means the deal default in Goten)
    for (const x of cells) {
      expect(['on_top', 'deducted']).toContain(x[6])
      expect(x[9]).toMatch(/^\d+\.\d{2}$/)
    }
    expect(out.no_reference).toEqual([b.p])
    expect(Object.keys(out).sort()).toEqual(['csv', 'no_reference'])
  })

  it('TC-IO-06 £11,000 received, £1,000 approved back, D raised to £11,000: refunded 1000.00 and £1,000 still to pay in Bulma; the approval undone, exported again: refunded 0.00', async () => {
    const a = await committed()
    await sign(a.u, a.p)
    expect((await instructions(a.u, a.p)).statusCode).toBe(200)
    expect(a.due).toBe(1_000_000n)
    await receive(a.p, 1_100_000n)
    const prep = await inject('POST', `/api/review/participations/${a.p}/refunds`, reviewer, { amount_minor: '100000' })
    expect(prep.statusCode, prep.body).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${prep.json().id}/approve`, reviewer2)).statusCode).toBe(200)
    expect((await change(a.u, a.deal, a.p, '1100000')).statusCode).toBe(200)
    const roster = async () => {
      const r = await inject('GET', `/api/review/deals/${a.deal}/roster`, reviewer)
      expect(r.statusCode, r.body).toBe(200)
      const row = (r.json().csv as string).trimEnd().split('\r\n').slice(1).map((l) => l.split(',')).find((x) => x[0] === a.p)!
      return { due: row[4], refunded: row[10] }
    }
    const mine = async () => (await inject('GET', `/api/my/deals/${a.deal}`, a.u)).json().participations[0].still_to_pay_minor
    // Goten reads D £11,000 and £1,000 refunded against £11,000 received: £1,000 short, as Bulma says
    expect(await roster()).toEqual({ due: '11000.00', refunded: '1000.00' })
    expect(await mine()).toBe('100000')
    // the approval is undone: nothing is refunded any more, and nothing is short
    expect((await inject('POST', `/api/review/refunds/${prep.json().id}/cancel`, reviewer, {})).statusCode).toBe(200)
    expect(await roster()).toEqual({ due: '11000.00', refunded: '0.00' })
    expect(await mine()).toBe('0')
  })
})

void clock

describe('D4 lead lifecycle: closing asked for, removal, withdrawal, cancellation (§5.1, R-WDR-01..05, R-CLS-01)', () => {
  const stateOf = async (deal: string) => (await t.owner.query<{ state: string }>('SELECT state FROM deal WHERE id = $1', [deal])).rows[0]!.state
  const outcomeOf = async (p: string) => (await t.owner.query<{ outcome: string }>('SELECT outcome FROM participation WHERE id = $1', [p])).rows[0]!.outcome
  const validInstruction = (p: string) => count('SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL', [p])
  async function committed(deal: string, amount = '1000000') {
    const x = await investor(deal)
    expect((await commit(x.u, deal, x.entity, amount)).statusCode).toBe(200)
    return { ...x, p: await pid(x.u, deal) }
  }
  async function withInstructions(deal: string) {
    const x = await committed(deal)
    expect((await sign(x.u, x.p)).statusCode).toBe(200)
    expect((await instructions(x.u, x.p)).statusCode).toBe(200)
    return x
  }
  async function receive(p: string, amount: string) {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: amount,
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
  }
  const remove = (deal: string, p: string, body: Record<string, unknown> = {}, who = lead) => inject('POST', `/api/deals/${deal}/participations/${p}/remove`, who, body)
  const askWithdrawal = (deal: string, p: string, body: Record<string, unknown>, who = lead) =>
    inject('POST', `/api/deals/${deal}/participations/${p}/withdrawal`, who, body)
  const CONSENT = { consent_confirmed: true, evidence: 'Email from the investor, 10 Nov 2026: "Please take me out of this deal."' }
  /** The company checked and the lead's own entity passed: what R-CLS-01 needs before D5. */
  async function readyToClose(deal: string) {
    await t.owner.query(
      "UPDATE investee_company SET verified_at = now(), verified_until = '2027-12-31' WHERE id = (SELECT company_id FROM investee WHERE deal_id = $1)",
      [deal],
    )
    await t.owner.query("UPDATE investee SET status = 'approved', decided_at = now() WHERE deal_id = $1", [deal])
    await passKyc(leadEntities.get(lead.id)!)
    await passControllers(deal)
  }

  it('TC-GATE-06 one entity removed while another of the same person stays in: the invitation stays and the deal is still shown', async () => {
    const deal = await liveDeal(lead)
    const a = await committed(deal)
    const second = await newEntity(a.u, 'Fay Fictional Ltd')
    await passKyc(second)
    expect((await commit(a.u, deal, second, '1000000')).statusCode).toBe(200)
    const parts = (await t.owner.query<{ id: string; invitation_id: string }>('SELECT id, invitation_id FROM participation WHERE user_id = $1 ORDER BY join_seq', [a.u.id])).rows
    expect(parts).toHaveLength(2)
    expect((await inject('POST', `/api/deals/${deal}/participations/${parts[0]!.id}/remove`, lead, {})).statusCode).toBe(200)
    expect((await t.owner.query('SELECT state FROM deal_invitation WHERE id = $1', [parts[0]!.invitation_id])).rows[0]!.state).toBe('active')
    expect((await inject('GET', `/api/my/deals/${deal}`, a.u)).statusCode).toBe(200)
    // and when the last one goes, the invitation ends
    expect((await inject('POST', `/api/deals/${deal}/participations/${parts[1]!.id}/remove`, lead, {})).statusCode).toBe(200)
    expect((await t.owner.query('SELECT state FROM deal_invitation WHERE id = $1', [parts[0]!.invitation_id])).rows[0]!.state).toBe('revoked')
  })

  it('TC-WDR-01 removal only before money; after "I have paid" the lead confirms first; instructions voided with the urgent mail; not in closing', async () => {
    const deal = await liveDeal(lead)
    // committed, nothing issued: removed with a plain notice, the invitation ends
    const a = await committed(deal)
    const r = await remove(deal, a.p, { reason: 'Asked to step back' })
    expect(r.statusCode, r.body).toBe(200)
    expect(await outcomeOf(a.p)).toBe('removed')
    expect(await count("SELECT count(*) AS n FROM deal_invitation WHERE deal_id = $1 AND user_id = $2 AND state = 'revoked'", [deal, a.u.id])).toBe(1)
    expect((await mailTo(a.u.email)).map((m) => m.subject).some((s) => s.startsWith('Your commitment to this deal has ended'))).toBe(true)
    expect((await remove(deal, a.p)).json().error).toMatch(/already ended/)
    // another deal's participation is not found through this one
    const other = await liveDeal(lead)
    expect((await remove(other, (await committed(deal)).p)).json().error).toBe('Not found.')
    // instructions issued: voided in the same move, with the urgent "do not pay" mail
    const b = await withInstructions(deal)
    // "I have paid": the lead must say they checked the money first
    expect((await inject('POST', `/api/my/participations/${b.p}/paid`, b.u, {})).statusCode).toBe(200)
    expect((await remove(deal, b.p)).json().error).toMatch(/check where the money is/)
    expect((await remove(deal, b.p, { money_checked: true })).statusCode).toBe(200)
    expect(await validInstruction(b.p)).toBe(0)
    expect((await mailTo(b.u.email)).map((m) => m.subject).some((s) => s.startsWith('Do not send money'))).toBe(true)
    expect((await instructions(b.u, b.p)).statusCode).not.toBe(200)
    expect(await count("SELECT count(*) AS n FROM notification_outbox WHERE user_id = $1 AND audience = 'urgent' AND deal_id = $2", [b.u.id, deal])).toBe(1)
    // money arrived: a withdrawal, not a removal
    const c = await committed(deal)
    await receive(c.p, '1000000')
    expect((await remove(deal, c.p, { money_checked: true })).json().error).toMatch(/withdrawal/)
    // §5.1: not in `closing` (exclusion is D5's), still in `closing_requested`
    const d1 = await committed(deal)
    await t.owner.query("UPDATE deal SET state = 'closing' WHERE id = $1", [deal])
    expect((await remove(deal, d1.p)).json().error).toMatch(/Nobody can be removed/)
    await t.owner.query("UPDATE deal SET state = 'closing_requested' WHERE id = $1", [deal])
    expect((await remove(deal, d1.p)).statusCode).toBe(200)
    await t.owner.query("UPDATE deal SET state = 'live' WHERE id = $1", [deal])
  })

  it('TC-WDR-02 withdrawal needs money and written consent; a reviewer with no stake accepts; only then a refund to-do; limited by the state table', async () => {
    const deal = await liveDeal(lead)
    const a = await withInstructions(deal)
    expect((await askWithdrawal(deal, a.p, CONSENT)).json().error).toMatch(/remove them instead/)
    await receive(a.p, '600000')
    expect((await askWithdrawal(deal, a.p, { ...CONSENT, consent_confirmed: false })).json().error).toMatch(/written consent/)
    expect((await askWithdrawal(deal, a.p, { ...CONSENT, evidence: ' ' })).json().error).toMatch(/where the written consent is/)
    const asked = await askWithdrawal(deal, a.p, CONSENT)
    expect(asked.statusCode, asked.body).toBe(200)
    expect((await askWithdrawal(deal, a.p, CONSENT)).json().error).toMatch(/already waiting/)
    // nothing changes before a reviewer accepts: still active, nothing due back
    expect(await outcomeOf(a.p)).toBe('active')
    const due = async () =>
      (await inject('GET', '/api/review/refunds', reviewer)).json().rows.find((r: { participation_id: string }) => r.participation_id === a.p)?.refund_due_minor
    expect(await due()).toBeUndefined()
    // the lead cannot accept; a reviewer who invests in the deal does not see it and cannot accept
    const id = asked.json().id as string
    expect((await inject('POST', `/api/review/withdrawals/${id}/accept`, lead, {})).statusCode).toBe(403)
    const rv = await staff(unique('rvinv'), ['reviewer'])
    const theirEntity = await newEntity(rv, 'Rita Reviewer')
    await passKyc(theirEntity)
    await t.owner.query(
      "INSERT INTO participation (id, invitation_id, deal_id, user_id, entity_id, entity_version, commitment_minor, invest_minor, lead_fee_minor, rounding_minor, cash_due_minor, reference, reference_norm) SELECT $1, invitation_id, deal_id, $2, $3, 1, 1000000, 1000000, 0, 0, 1000000, 'RV-ABCDEF', 'RVABCDEF' FROM participation WHERE id = $4",
      [randomUUID(), rv.id, theirEntity, a.p],
    )
    expect((await inject('GET', '/api/review/withdrawals', rv)).json().withdrawals.some((w: { id: string }) => w.id === id)).toBe(false)
    expect((await inject('POST', `/api/review/withdrawals/${id}/accept`, rv, {})).json().error).toMatch(/invest in/)
    expect((await inject('GET', '/api/review/withdrawals', reviewer)).json().withdrawals.some((w: { id: string }) => w.id === id)).toBe(true)
    const ok = await inject('POST', `/api/review/withdrawals/${id}/accept`, reviewer, {})
    expect(ok.statusCode, ok.body).toBe(200)
    expect(await outcomeOf(a.p)).toBe('withdrawn')
    expect(await validInstruction(a.p)).toBe(0)
    expect(await due()).toBe('600000')
    expect((await inject('POST', `/api/review/withdrawals/${id}/accept`, reviewer, {})).json().error).toMatch(/already been decided/)
    // declined: stays in, with the note
    const b = await committed(deal)
    await receive(b.p, '100000')
    const id2 = (await askWithdrawal(deal, b.p, CONSENT)).json().id as string
    expect((await inject('POST', `/api/review/withdrawals/${id2}/decline`, reviewer, { note: 'The email is not from the investor' })).statusCode).toBe(200)
    expect(await outcomeOf(b.p)).toBe('active')
    // §5.1: not once the deal is cancelled (or closed); a reviewer may ask on the investor's behalf
    await t.owner.query("UPDATE deal SET state = 'cancelled' WHERE id = $1", [deal])
    expect((await inject('POST', `/api/review/participations/${b.p}/withdrawal`, reviewer, CONSENT)).json().error).toMatch(/cannot be recorded in this state/)
    await t.owner.query("UPDATE deal SET state = 'live' WHERE id = $1", [deal])
    expect((await inject('POST', `/api/review/participations/${b.p}/withdrawal`, reviewer, CONSENT)).statusCode).toBe(200)
    // the money reversed after asking: no longer a withdrawal
    const c = await committed(deal)
    await receive(c.p, '100000')
    const id3 = (await askWithdrawal(deal, c.p, CONSENT)).json().id as string
    await t.owner.query("UPDATE receipt SET reversed_at = now(), reverse_reason = 'test: wrong person', reversed_by = $2 WHERE participation_id = $1", [c.p, reviewer.id])
    expect((await inject('POST', `/api/review/withdrawals/${id3}/accept`, reviewer, {})).json().error).toMatch(/No money counts/)
    expect(await outcomeOf(c.p)).toBe('active')
    // the part ended another way first (a failed identity check): the ask lapses
    const e = await committed(deal)
    await receive(e.p, '100000')
    const id4 = (await askWithdrawal(deal, e.p, CONSENT)).json().id as string
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, e.entity])
    expect((await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })).statusCode).toBe(200)
    // lapsed in the same step, as every other end of a part does
    expect((await t.owner.query('SELECT decision FROM withdrawal_request WHERE id = $1', [id4])).rows[0]!.decision).toBe('lapsed')
    expect((await inject('POST', `/api/review/withdrawals/${id4}/accept`, reviewer, {})).json().error).toMatch(/already been decided/)
    expect(await outcomeOf(e.p)).toBe('rejected_kyc')
    // ended by the identity review (another entity) while the ask was open: that path leaves the ask, so accepting it lapses it
    // instead of ending the part a second time
    const f = await committed(deal)
    await receive(f.p, '100000')
    expect((await sign(f.u, f.p)).statusCode).toBe(200)
    const id5 = (await askWithdrawal(deal, f.p, CONSENT)).json().id as string
    await inject('PUT', `/api/entities/${f.entity}`, f.u, {
      fields: { full_name: 'Fay Renamed', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
      parties: [],
    })
    expect((await inject('POST', `/api/review/participations/${f.p}/identity`, reviewer, { decision: 'other_entity', reason: 'checked' })).statusCode).toBe(200)
    expect(await outcomeOf(f.p)).toBe('withdrawn')
    const events = () => count("SELECT count(*) AS n FROM participation_event WHERE participation_id = $1 AND event = 'withdrawn'", [f.p])
    const before = await events()
    const lapsed = await inject('POST', `/api/review/withdrawals/${id5}/accept`, reviewer, {})
    expect(lapsed.statusCode, lapsed.body).toBe(200)
    expect(lapsed.json().outcome).toBe('lapsed')
    expect((await t.owner.query('SELECT decision FROM withdrawal_request WHERE id = $1', [id5])).rows[0]!.decision).toBe('lapsed')
    expect(await events()).toBe(before)
  })

  it('TC-DEAL-03 / TC-PAY-08 cancel: asked by the lead, confirmed by a reviewer; each investor case; held money stays held; archive waits for refunds and holds', async () => {
    const deal = await liveDeal(lead)
    const code = (await t.owner.query<{ public_code: string }>('SELECT public_code FROM deal WHERE id = $1', [deal])).rows[0]!.public_code
    // not committed: told
    const ls = await links(deal)
    const cookie = await open(tokenOf(await urlOf(deal, ls.find((l) => l.is_default && l.carry_bps === 2000)!.id)))
    const looker = await person(unique('look'), cookie)
    expect((await inject('POST', '/api/invite/accept', looker, {})).statusCode).toBe(200)
    const committedOnly = await committed(deal)
    const owing = await withInstructions(deal)
    const paid = await withInstructions(deal)
    await receive(paid.p, '1040000')
    // a KYC rejection with money: on hold before the cancellation, and still on hold after it
    const rejected = await committed(deal)
    await receive(rejected.p, '500000')
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, rejected.entity])
    expect((await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })).statusCode).toBe(200)

    // asked by the lead; the lead cannot confirm; a second ask waits
    const ask = await inject('POST', `/api/deals/${deal}/cancel-request`, lead, { reason: 'The company withdrew' })
    expect(ask.statusCode, ask.body).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/cancel-request`, lead, {})).json().error).toMatch(/already waiting/)
    const id = ask.json().id as string
    expect((await inject('POST', `/api/review/cancel-requests/${id}/confirm`, lead, {})).statusCode).toBe(403)
    expect(await stateOf(deal)).toBe('live')
    const ok = await inject('POST', `/api/review/cancel-requests/${id}/confirm`, reviewer, {})
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toEqual({ state: 'cancelled', participations_ended: 3 })
    expect(await stateOf(deal)).toBe('cancelled')
    for (const x of [committedOnly, owing, paid]) expect(await outcomeOf(x.p)).toBe('deal_cancelled')
    expect(await outcomeOf(rejected.p)).toBe('rejected_kyc')
    // instructions voided with an urgent mail that says the deal is cancelled; the others get a plain notice
    expect(await validInstruction(owing.p)).toBe(0)
    expect((await mailTo(owing.u.email)).some((m) => m.subject === `Do not send money: this deal has been cancelled (deal ${code})`)).toBe(true)
    for (const x of [looker, committedOnly.u]) expect((await mailTo(x.email)).some((m) => m.subject.startsWith('This deal has been cancelled'))).toBe(true)
    // signed documents are kept
    expect(await count('SELECT count(*) AS n FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [paid.p])).toBe(1)
    // money received: a refund to-do with the reason; held money cannot be refunded until released
    const rows = (await inject('GET', '/api/review/refunds', reviewer2)).json().rows as Array<{ participation_id: string; reason: string; refund_due_minor: string; hold_minor: string }>
    expect(rows.find((r) => r.participation_id === paid.p)).toMatchObject({ reason: 'deal_cancelled', refund_due_minor: '1040000' })
    expect(await count("SELECT count(*) AS n FROM refund_todo_event WHERE participation_id = $1 AND kind = 'reason' AND value = 'deal_cancelled'", [paid.p])).toBe(1)
    expect(rows.find((r) => r.participation_id === rejected.p)).toMatchObject({ hold_minor: '500000' })
    expect((await inject('POST', `/api/review/participations/${rejected.p}/refunds`, reviewer, { amount_minor: '500000' })).statusCode).not.toBe(200)
    // archive waits for every refund and every hold
    expect((await inject('POST', `/api/review/deals/${deal}/archive`, reviewer, {})).json().error).toMatch(/Finish every refund/)
    const prep = await inject('POST', `/api/review/participations/${paid.p}/refunds`, reviewer, { amount_minor: '1040000' })
    expect(prep.statusCode, prep.body).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${prep.json().id}/approve`, reviewer2, {})).statusCode).toBe(200)
    const rec = await inject('POST', `/api/review/participations/${paid.p}/refund-records`, reviewer, { submission_id: randomUUID(), actual_minor: '1040000', sent_on: '2026-11-11', refund_id: prep.json().id })
    expect(rec.statusCode, rec.body).toBe(200)
    expect((await inject('POST', `/api/review/deals/${deal}/archive`, reviewer, {})).json().error).toMatch(/hold/)
    await t.owner.query('UPDATE receipt SET reversed_at = now(), reverse_reason = $2, reversed_by = $3 WHERE participation_id = $1', [rejected.p, 'test: hold settled', reviewer.id])
    const arch = await inject('POST', `/api/review/deals/${deal}/archive`, reviewer, {})
    expect(arch.statusCode, arch.body).toBe(200)
    expect(await stateOf(deal)).toBe('archived')
  })

  it('TC-DEAL-03 a reviewer who asks needs a second person; a decline is told to the lead; not after the deal is cancelled', async () => {
    const deal = await liveDeal(lead)
    const ask = await inject('POST', `/api/review/deals/${deal}/cancel-request`, reviewer, {})
    expect(ask.statusCode, ask.body).toBe(200)
    const id = ask.json().id as string
    expect((await inject('POST', `/api/review/cancel-requests/${id}/confirm`, reviewer, {})).json().error).toMatch(/other than the person who asked/)
    expect((await inject('POST', `/api/review/cancel-requests/${id}/decline`, reviewer, { note: 'Changed my mind' })).json().error).toMatch(/other than/)
    expect((await inject('POST', `/api/review/cancel-requests/${id}/decline`, reviewer2, { note: 'Not a reason to cancel' })).statusCode).toBe(200)
    expect(await stateOf(deal)).toBe('live')
    const lead2 = await inject('POST', `/api/deals/${deal}/cancel-request`, lead, {})
    expect((await inject('POST', `/api/review/cancel-requests/${lead2.json().id}/decline`, reviewer, { note: 'Talk to us first' })).statusCode).toBe(200)
    expect((await mailTo(lead.email)).some((m) => m.subject === 'Your cancellation was not confirmed' && m.body.includes('Talk to us first'))).toBe(true)
    const again = (await inject('POST', `/api/deals/${deal}/cancel-request`, lead, {})).json().id as string
    expect((await inject('POST', `/api/review/cancel-requests/${again}/confirm`, reviewer2, {})).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/cancel-request`, lead, {})).json().error).toMatch(/cannot be cancelled/)
  })

  it('TC-DEAL-03 a deal waiting for closing can still be cancelled: asked and confirmed from closing_requested', async () => {
    const deal = await liveDeal(lead)
    await committed(deal)
    await readyToClose(deal)
    const asked = await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })
    expect(asked.statusCode, asked.body).toBe(200)
    expect(await stateOf(deal)).toBe('closing_requested')
    const id = (await inject('POST', `/api/deals/${deal}/cancel-request`, lead, {})).json().id as string
    expect((await inject('POST', `/api/review/cancel-requests/${id}/confirm`, reviewer, {})).statusCode).toBe(200)
    expect(await stateOf(deal)).toBe('cancelled')
  })

  it('TC-WDR-04 the operator’s note on what cancelling may cost is shown to whoever asks and in the lead’s cancellation mail', async () => {
    const before = (await inject('GET', '/api/admin/policy', admin)).json()
    expect(before.cancel_fee_note).toBeNull()
    const { version: _v, ...current } = before
    const note = 'Cancelling during closing may carry a fee from the platform.'
    const put = await inject('PUT', '/api/admin/policy', admin, { ...current, cancel_fee_note: note })
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().requestId).toBeUndefined()
    expect((await inject('GET', '/api/admin/policy', admin)).json().cancel_fee_note).toBe(note)
    // left out keeps it
    const { cancel_fee_note: _n, ...without } = current
    expect((await inject('PUT', '/api/admin/policy', admin, { ...without, reminder_count: Math.max(0, current.reminder_count - 1) })).statusCode).toBe(200)
    expect((await inject('GET', '/api/admin/policy', admin)).json().cancel_fee_note).toBe(note)
    const deal = await liveDeal(lead)
    expect((await inject('GET', `/api/deals/${deal}/cancel-note`, lead)).json().cancel_fee_note).toBe(note)
    const ask = await inject('POST', `/api/deals/${deal}/cancel-request`, lead, {})
    expect(ask.json().cancel_fee_note).toBe(note)
    expect((await inject('POST', `/api/review/cancel-requests/${ask.json().id}/confirm`, reviewer, {})).statusCode).toBe(200)
    expect((await mailTo(lead.email)).some((m) => m.subject === 'Your deal has been cancelled' && m.body.includes(note))).toBe(true)
  })

  it('TC-INV-05 closing cannot be asked until the company’s controllers are listed, confirmed by a reviewer and each checked; the lead sees progress only; any change to the list asks again', async () => {
    const deal = await liveDeal(lead)
    await committed(deal)
    await t.owner.query("UPDATE investee_company SET verified_at = now(), verified_until = '2027-12-31' WHERE id = (SELECT company_id FROM investee WHERE deal_id = $1)", [deal])
    await t.owner.query("UPDATE investee SET status = 'approved', decided_at = now() WHERE deal_id = $1", [deal])
    await passKyc(leadEntities.get(lead.id)!)
    const UBO = 'The people who control the company have not passed identity checks.'
    expect((await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps).toEqual([UBO])
    expect((await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })).json().error).toMatch(/control the company/)
    const email = `cora.${randomUUID().slice(0, 8)}@example.test`
    const add = (b: object) => inject('POST', `/api/deals/${deal}/controllers`, lead, b)
    const cora = (await add({ name: 'Cora Control', email, kind: 'controller', ownership_bps: 0 })).json().id as string
    // an owner at the threshold needs no check; the shares cannot pass 100%; one address once
    const small = await add({ name: 'Sid Small', email: 'sid.small@example.test', kind: 'owner', ownership_bps: 2500 })
    expect(small.statusCode, small.body).toBe(200)
    expect((await add({ name: 'Too Much', email: 'too.much@example.test', kind: 'owner', ownership_bps: 7501 })).json().error).toMatch(/more than 100%/)
    expect((await add({ name: 'Again', email: email.toUpperCase(), kind: 'owner', ownership_bps: 0 })).json().error).toMatch(/already on the list/)
    // a share is whole basis points from 0 to 100%: nothing below, above, between, written as text or left out is stored
    for (const ownership_bps of [-1, 10_001, 1.5, '2500', null, undefined])
      expect((await add({ name: 'Odd Share', email: 'odd.share@example.test', kind: 'owner', ownership_bps })).statusCode, String(ownership_bps)).toBe(400)
    expect(await count("SELECT count(*) AS n FROM investee_controller WHERE email = 'odd.share@example.test'")).toBe(0)
    let mine = (await inject('GET', `/api/deals/${deal}/controllers`, lead)).json()
    expect(mine.people.map((x: { needs_check: boolean }) => x.needs_check)).toEqual([true, false])
    expect(mine.list_confirmed).toBe(false)
    // the link goes to the person; not again straight away
    expect((await inject('POST', `/api/deals/${deal}/controllers/${cora}/link`, lead, {})).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/controllers/${cora}/link`, lead, {})).json().error).toMatch(/sent recently/)
    const sent = (await mailTo(email)).at(-1)!
    const token = /token=([A-Za-z0-9_-]+)/.exec(sent.body)![1]!
    expect((await mailTo(lead.email)).some((m) => m.body.includes(token))).toBe(false)
    const view = await inject('POST', '/api/controller/view', undefined, { token })
    expect(view.statusCode, view.body).toBe(200)
    expect(view.json()).toMatchObject({ name: 'Cora Control', status: 'waiting', required: ['identity_document', 'address_proof'] })
    expect((await inject('POST', '/api/controller/view', undefined, { token: 'x'.repeat(43) })).statusCode).toBe(404)
    expect((await inject('POST', '/api/controller/submit', undefined, { token, details_confirmed: true })).json().error).toMatch(/Still missing: identity_document, address_proof/)
    const upload = (requirement: string) =>
      app.inject({
        method: 'POST',
        url: `/api/controller/files?requirement=${requirement}&name=${requirement}.pdf`,
        remoteAddress: nextIp(),
        headers: { 'x-controller-token': token, 'content-type': 'application/octet-stream' },
        payload: Buffer.from(`%PDF-1.4 ${requirement} ${randomUUID()}`),
      })
    // hostile files first: not a PDF or image, a virus, nothing at all; none is kept
    const raw = (payload: Buffer) =>
      app.inject({
        method: 'POST',
        url: '/api/controller/files?requirement=identity_document&name=id.pdf',
        remoteAddress: nextIp(),
        headers: { 'x-controller-token': token, 'content-type': 'application/octet-stream' },
        payload,
      })
    const stored = () => count("SELECT count(*) AS n FROM stored_file WHERE owner_id = $1 AND scope = 'controller_kyc'", [cora])
    expect((await raw(Buffer.from('MZ not a document'))).json()).toEqual({ error: 'only PDF, PNG and JPEG files are accepted' })
    expect((await raw(Buffer.from('%PDF-1.4 EICAR-STANDARD-ANTIVIRUS-TEST-FILE'))).json()).toEqual({ error: 'this file did not pass the virus check' })
    expect((await raw(Buffer.alloc(0))).statusCode).toBe(400)
    expect(await stored()).toBe(0)
    for (const r of ['identity_document', 'address_proof']) expect((await upload(r)).statusCode).toBe(200)
    expect((await upload('passport_scan')).statusCode).toBe(400)
    expect((await inject('POST', '/api/controller/submit', undefined, { token, details_confirmed: true })).json()).toEqual({ status: 'submitted' })
    expect((await upload('address_proof')).json().error).toMatch(/already been sent/)
    // R-INV-05, decision R19: the lead sees how many files came, not the files
    mine = (await inject('GET', `/api/deals/${deal}/controllers`, lead)).json()
    expect(mine.people[0]).toMatchObject({ status: 'submitted', files_received: 2 })
    expect(JSON.stringify(mine)).not.toMatch(/identity_document\.pdf/)
    expect((await inject('GET', `/api/review/deals/${deal}/controllers`, lead)).statusCode).toBe(403)
    // the reviewer: decides from what was opened, and confirms the list as it is
    let rv = (await inject('GET', `/api/review/deals/${deal}/controllers`, reviewer)).json()
    const person = rv.people[0]
    expect(person.files.map((f: { requirement: string }) => f.requirement).sort()).toEqual(['address_proof', 'identity_document'])
    const file = await inject('GET', `/api/review/deals/${deal}/controllers/${cora}/files/${person.files[0].id}`, reviewer)
    expect(file.statusCode).toBe(200)
    expect(file.body).toMatch(/^%PDF-1\.4/)
    const decide = (b: object) => inject('POST', `/api/review/deals/${deal}/controllers/${cora}/decide`, reviewer, b)
    expect((await decide({ decision: 'return', reason: null, reviewed_sha256: person.reviewed_sha256 })).json().error).toBe('Say why.')
    expect((await decide({ decision: 'approve', reason: null, reviewed_sha256: 'a'.repeat(64) })).json().error).toMatch(/changed since you opened it/)
    expect((await decide({ decision: 'approve', reason: null, reviewed_sha256: person.reviewed_sha256 })).json()).toEqual({ status: 'approved' })
    expect((await mailTo(lead.email)).some((m) => m.body.includes('has passed identity checks'))).toBe(true)
    expect((await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps).toEqual([UBO])
    expect((await inject('POST', `/api/review/deals/${deal}/controllers/confirm`, reviewer, { list_sha256: 'a'.repeat(64) })).json().error).toMatch(/list has changed/)
    expect((await inject('POST', `/api/review/deals/${deal}/controllers/confirm`, reviewer, { list_sha256: rv.list_sha256 })).statusCode).toBe(200)
    expect((await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps).toEqual([])
    // a change to the list ends the confirmation, a removal too; added and removed again still needs a reviewer to look
    const brief = (await add({ name: 'Bree Brief', email: 'bree.brief@example.test', kind: 'controller', ownership_bps: 0 })).json().id as string
    expect((await inject('POST', `/api/deals/${deal}/controllers/${brief}/remove`, lead, {})).statusCode).toBe(200)
    expect((await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps).toEqual([UBO])
    rv = (await inject('GET', `/api/review/deals/${deal}/controllers`, reviewer)).json()
    expect((await inject('POST', `/api/review/deals/${deal}/controllers/confirm`, reviewer, { list_sha256: rv.list_sha256 })).statusCode).toBe(200)
    expect((await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps).toEqual([])
    const late = (await add({ name: 'Lee Late', email: 'lee.late@example.test', kind: 'owner', ownership_bps: 1000 })).json().id as string
    expect((await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps).toEqual([UBO])
    rv = (await inject('GET', `/api/review/deals/${deal}/controllers`, reviewer)).json()
    expect((await inject('POST', `/api/review/deals/${deal}/controllers/confirm`, reviewer, { list_sha256: rv.list_sha256 })).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/controllers/${late}/remove`, lead, {})).statusCode).toBe(200)
    expect((await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps).toEqual([UBO])
    rv = (await inject('GET', `/api/review/deals/${deal}/controllers`, reviewer)).json()
    expect(rv.people.find((x: { id: string }) => x.id === late).removed).toBe(true)
    expect((await inject('POST', `/api/review/deals/${deal}/controllers/confirm`, reviewer, { list_sha256: rv.list_sha256 })).statusCode).toBe(200)
    // a pass that has run out no longer counts
    await t.owner.query("UPDATE investee_controller SET expires_on = '2026-11-09' WHERE id = $1", [cora])
    expect((await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps).toEqual([UBO])
    await t.owner.query("UPDATE investee_controller SET expires_on = '2029-11-10' WHERE id = $1", [cora])
    const asked = await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })
    expect(asked.statusCode, asked.body).toBe(200)
  })

  it('TC-INV-04 / TC-PAY-08 closing cannot be asked while the company is not checked; asking pauses links and stops commitments; taking it back resumes only those; a passed deadline voids nothing', async () => {
    const deal = await liveDeal(lead, { terms: { ...(draftFor('x').terms as object), pay_by: '2026-11-20' } })
    const owing = await withInstructions(deal)
    let gaps = (await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps as string[]
    expect(gaps).toContain('The company has not confirmed the deal.')
    expect((await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })).json().error).toMatch(/company has not confirmed/)
    await readyToClose(deal)
    gaps = (await inject('GET', `/api/deals/${deal}/closing`, lead)).json().gaps
    expect(gaps).toEqual([])
    // a link the lead turned off stays off afterwards
    const made = await inject('POST', `/api/deals/${deal}/links`, lead, { kind: 'terms_only', carry_bps: 2000, fee: { kind: 'none' }, confirm: true })
    expect(made.statusCode, made.body).toBe(200)
    const off = { id: made.json().id as string }
    expect((await inject('POST', `/api/deals/${deal}/links/${off.id}/disable`, lead, {})).statusCode).toBe(200)
    type Usable = LinkView & { usable: boolean; disabled: boolean }
    // a hold is a gap too
    const hold = await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Checking' })
    expect((await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })).json().error).toMatch(/compliance hold/)
    const holdId = (await t.owner.query<{ id: string }>('SELECT id FROM compliance_hold WHERE target_id = $1 AND released_at IS NULL', [deal])).rows[0]!.id
    expect(hold.statusCode).toBe(200)
    await t.owner.query('UPDATE compliance_hold SET released_at = now(), released_by = $2 WHERE id = $1', [holdId, reviewer2.id])
    const r = await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })
    expect(r.statusCode, r.body).toBe(200)
    expect(await stateOf(deal)).toBe('closing_requested')
    expect(await count('SELECT count(*) AS n FROM invite_link WHERE deal_id = $1 AND closing_paused_at IS NULL', [deal])).toBe(0)
    // no one new comes in while closing is asked for: every link is paused
    expect(((await links(deal)) as Usable[]).some((l) => l.usable)).toBe(false)
    // a passed payment deadline voids nothing (R-DRF-04: it only reminds)
    clock = new Date('2026-12-01T09:00:00.000Z')
    expect((await instructions(owing.u, owing.p)).statusCode).toBe(200)
    expect(await validInstruction(owing.p)).toBe(1)
    clock = new Date('2026-11-10T09:00:00.000Z')
    // taken back: links paused for closing come back, the one the lead turned off does not
    expect((await inject('POST', `/api/deals/${deal}/withdraw-closing`, lead, {})).statusCode).toBe(200)
    expect(await stateOf(deal)).toBe('live')
    const after = await links(deal)
    expect(after.find((l) => l.id === off.id)).toMatchObject({ disabled: true })
    const rest = (after as Usable[]).filter((l) => l.id !== off.id)
    expect(rest.length).toBeGreaterThan(0)
    expect(rest.every((l) => l.usable)).toBe(true)
    // a reviewer may take it back too; not from `live`
    expect((await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })).statusCode).toBe(200)
    expect((await inject('POST', `/api/review/deals/${deal}/withdraw-closing`, reviewer, {})).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/withdraw-closing`, lead, {})).json().error).toMatch(/this state/)
  })
})

describe('D5 entering closing: decisions, allocated T, exclusions (R-CLS-01, R-CLS-01.1, R-CLS-01.2, §5.1)', () => {
  const stateOf = async (deal: string) => (await t.owner.query<{ state: string }>('SELECT state FROM deal WHERE id = $1', [deal])).rows[0]!.state
  const outcomeOf = async (p: string) => (await t.owner.query<{ outcome: string }>('SELECT outcome FROM participation WHERE id = $1', [p])).rows[0]!.outcome
  const validInstruction = (p: string) => count('SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL', [p])
  const todos = (p: string) => count('SELECT count(*) AS n FROM refund_todo WHERE participation_id = $1', [p])
  const current = (deal: string) => count('SELECT count(*) AS n FROM closing_decision WHERE deal_id = $1 AND ended_at IS NULL', [deal])
  /** Committed and signed, with the instruction issued, as most investors are by closing. */
  async function signedUp(deal: string, amount: string, o: { sign?: boolean; instructions?: boolean } = {}) {
    const x = await investor(deal)
    expect((await commit(x.u, deal, x.entity, amount)).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    if (o.sign !== false) {
      expect((await sign(x.u, p)).statusCode).toBe(200)
      if (o.instructions !== false) expect((await instructions(x.u, p)).statusCode).toBe(200)
    }
    return { ...x, p }
  }
  async function receive(p: string, amount: string) {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: amount,
      received_on: '2026-11-10',
      payer_name: seedName,
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
  }
  async function readyToClose(deal: string) {
    await t.owner.query(
      "UPDATE investee_company SET verified_at = now(), verified_until = '2027-12-31' WHERE id = (SELECT company_id FROM investee WHERE deal_id = $1)",
      [deal],
    )
    await t.owner.query("UPDATE investee SET status = 'approved', decided_at = now() WHERE deal_id = $1", [deal])
    await passKyc(leadEntities.get(lead.id)!)
    await passControllers(deal)
  }
  const ask = async (deal: string) => {
    const r = await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })
    expect(r.statusCode, r.body).toBe(200)
  }
  const decide = (deal: string, p: string, decision: string, who = lead) => inject('POST', `/api/deals/${deal}/closing-decisions/${p}`, who, { decision })
  const view = async (deal: string, who = lead) => (await inject('GET', `/api/deals/${deal}/closing-decisions`, who)).json()
  const start = (deal: string, who = reviewer) => inject('POST', `/api/review/deals/${deal}/start-closing`, who, {})

  it('TC-DEAL-05 minimum £100,000: A £10,000 in full, B £90,000 with £45,000 arrived going ahead with that → asking passes on committed T, entering closing is refused on allocated T £55,000', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, min_raise_minor: '10000000' } })
    const a = await signedUp(deal, '1000000')
    const b = await signedUp(deal, '9000000')
    await receive(a.p, '1000000')
    await receive(b.p, '4500000')
    await readyToClose(deal)
    await ask(deal)
    let v = await view(deal)
    expect(v.people).toEqual([
      expect.objectContaining({ participation: b.p, held_minor: '4500000', due_minor: '9000000', gaps: [], choices: ['wait', 'include_received', 'exclude_refund'], decision: null, open: true }),
    ])
    expect(v.open).toBe(1)
    expect((await start(deal)).json().error).toMatch(/Decide for every investor/)
    expect((await decide(deal, b.p, 'include_received')).statusCode).toBe(200)
    v = await view(deal)
    expect(v).toMatchObject({ open: 0, allocated_raise_minor: '5500000', min_raise_minor: '10000000', gaps: ['The minimum raise has not been reached.'] })
    // what going ahead gives by Goten's rules, the same T the allocated raise counts
    expect(v.people[0]).toMatchObject({ expected_minor: '4500000', goten: null })
    // the reviewer sees the same and is refused on allocated T; the deal stays where it was
    expect((await inject('GET', `/api/review/deals/${deal}/closing-decisions`, reviewer)).json().allocated_raise_minor).toBe('5500000')
    expect((await start(deal)).json().error).toMatch(/minimum raise/)
    expect(await stateOf(deal)).toBe('closing_requested')
    // the rest arrives: B needs no decision any more, the one recorded does nothing, and the deal enters closing with both in
    await receive(b.p, '4500000')
    expect((await view(deal)).people).toEqual([expect.objectContaining({ participation: b.p, needs_decision: false, choices: [], open: false })])
    const s = await start(deal)
    expect(s.statusCode, s.body).toBe(200)
    expect(s.json()).toEqual({ state: 'closing', excluded: 0 })
    expect([await outcomeOf(a.p), await outcomeOf(b.p)]).toEqual(['active', 'active'])
    expect((await mailTo(lead.email)).some((m) => m.subject === 'Your deal is closing')).toBe(true)
    // in closing the decisions are kept for the hand-off and shown, but no longer made
    expect((await view(deal)).people[0].choices).toEqual([])
    expect((await decide(deal, b.p, 'exclude_refund')).json().error).toMatch(/while closing is asked for/)
  })

  it('TC-CLS-01 the three decisions: waiting blocks entering closing; exclude and refund ends the participation in the move, with a refund to-do only where money is held and the "do not pay" mail; only a reviewer with no stake moves it', async () => {
    const deal = await liveDeal(lead)
    const full = await signedUp(deal, '1000000')
    const part = await signedUp(deal, '2000000')
    const none = await signedUp(deal, '3000000')
    await receive(full.p, '1000000')
    await receive(part.p, '500000')
    await readyToClose(deal)
    // no decisions before closing is asked for
    expect((await decide(deal, part.p, 'wait')).json().error).toMatch(/while closing is asked for/)
    expect((await inject('GET', `/api/deals/${deal}/closing-decisions`, lead)).json().error).toMatch(/once closing has been asked for/)
    await ask(deal)
    const v = await view(deal)
    expect(v.people.map((p: { participation: string }) => p.participation)).toEqual([part.p, none.p])
    // going ahead with what arrived is only for someone who paid part
    expect(v.people[1].choices).toEqual(['wait', 'exclude_refund'])
    expect((await decide(deal, none.p, 'include_received')).json().error).toMatch(/only for someone who has paid part/)
    expect((await decide(deal, full.p, 'wait')).json().error).toMatch(/needs no decision/)
    expect((await decide(deal, randomUUID(), 'wait')).json().error).toBe('Not found.')
    expect((await inject('POST', `/api/deals/${deal}/closing-decisions/${part.p}`, lead, { decision: 'later' })).statusCode).toBe(400)
    // someone else's lead cannot decide or read
    const otherLead = await person(unique('olead'))
    expect((await decide(deal, part.p, 'wait', otherLead)).json().error).toBe('Not found.')
    expect((await decide(deal, part.p, 'wait')).statusCode).toBe(200)
    expect((await decide(deal, none.p, 'exclude_refund')).statusCode).toBe(200)
    expect((await start(deal)).json().error).toMatch(/nobody may be left waiting/)
    // a changed decision replaces the one before
    expect((await decide(deal, part.p, 'exclude_refund')).statusCode).toBe(200)
    expect(await current(deal)).toBe(2)
    expect(await count("SELECT count(*) AS n FROM closing_decision WHERE participation_id = $1 AND ended_why = 'replaced'", [part.p])).toBe(1)
    // the lead cannot move it; staff with a stake cannot
    expect((await start(deal, lead)).statusCode).toBe(403)
    const member = await staff(unique('stake'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    expect((await start(deal, member)).json().error).toMatch(/cannot act as reviewer/)
    const s = await start(deal)
    expect(s.statusCode, s.body).toBe(200)
    expect(s.json()).toEqual({ state: 'closing', excluded: 2 })
    expect([await outcomeOf(full.p), await outcomeOf(part.p), await outcomeOf(none.p)]).toEqual(['active', 'excluded_at_close', 'excluded_at_close'])
    expect([await todos(full.p), await todos(part.p), await todos(none.p)]).toEqual([0, 1, 0])
    expect([await validInstruction(part.p), await validInstruction(none.p)]).toEqual([0, 0])
    for (const x of [part, none]) expect((await mailTo(x.u.email)).some((m) => m.subject.startsWith('Do not send money'))).toBe(true)
    expect((await mailTo(full.u.email)).some((m) => m.subject.startsWith('Do not send money'))).toBe(false)
    // the decisions stay for the hand-off
    expect(await current(deal)).toBe(2)
  })

  it('TC-CLS-02 money recorded by hand for someone who has not signed, is under identity review, whose statement ran out or who signed for an older identity: they cannot enter the allocation, so only wait or exclude', async () => {
    const deal = await liveDeal(lead)
    const unsigned = await signedUp(deal, '1000000', { sign: false })
    const review = await signedUp(deal, '1000000')
    const stale = await signedUp(deal, '1000000')
    const moved = await signedUp(deal, '1000000')
    for (const x of [unsigned, review, stale, moved]) await receive(x.p, '1000000')
    await t.owner.query("UPDATE participation SET identity_review = 'pending' WHERE id = $1", [review.p])
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [stale.u.id, clock.toISOString()])
    await t.owner.query('UPDATE legal_entity SET current_version = current_version + 1 WHERE id = $1', [moved.entity])
    await readyToClose(deal)
    await ask(deal)
    const v = await view(deal)
    expect(v.people).toEqual([
      expect.objectContaining({ participation: unsigned.p, held_minor: '1000000', due_minor: '1000000', gaps: ['They have not signed.'], choices: ['wait', 'exclude_refund'] }),
      expect.objectContaining({ participation: review.p, gaps: ['Their identity is being reviewed.'], choices: ['wait', 'exclude_refund'] }),
      expect.objectContaining({ participation: stale.p, gaps: ['Their investor statement or the steps the rules ask for are not complete.'], choices: ['wait', 'exclude_refund'] }),
      expect.objectContaining({ participation: moved.p, gaps: expect.arrayContaining(['Their signature is no longer valid: they must sign again.']) }),
    ])
    expect((await decide(deal, unsigned.p, 'include_received')).json().error).toMatch(/cannot enter the allocation yet/)
    expect((await start(deal)).json().error).toMatch(/Decide for every investor/)
    // the review clears before the move: that person needs no decision and goes in
    expect((await decide(deal, unsigned.p, 'exclude_refund')).statusCode).toBe(200)
    expect((await decide(deal, review.p, 'exclude_refund')).statusCode).toBe(200)
    for (const x of [stale, moved]) expect((await decide(deal, x.p, 'exclude_refund')).statusCode).toBe(200)
    await t.owner.query("UPDATE participation SET identity_review = 'none' WHERE id = $1", [review.p])
    const s = await start(deal)
    expect(s.statusCode, s.body).toBe(200)
    expect([await outcomeOf(unsigned.p), await outcomeOf(review.p)]).toEqual(['excluded_at_close', 'active'])
  })

  it('TC-OPS-03 the deal board reads R-CLS-01 on allocated T once the deal is closing: money that went away shows the minimum raise missing', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, min_raise_minor: '5000000' } })
    const a = await signedUp(deal, '1000000')
    const b = await signedUp(deal, '9000000')
    await receive(a.p, '1000000')
    await receive(b.p, '4500000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, b.p, 'include_received')).statusCode).toBe(200)
    expect((await start(deal)).statusCode).toBe(200)
    const board = async () => ((await inject('GET', '/api/ops/deals', reviewer)).json().deals as Array<Record<string, unknown>>).find((r) => r.id === deal)!
    expect((await board()).closing_gaps).toEqual([])
    // A's money was never theirs to count: committed T is still £100,000, allocated T is £45,000
    await t.owner.query("UPDATE receipt SET reversed_at = now(), reversed_by = $2, reverse_reason = 'Bounced' WHERE participation_id = $1", [a.p, reviewer.id])
    expect(await board()).toMatchObject({ closing_gaps: ['The minimum raise has not been reached.'], flags: expect.arrayContaining(['money_cannot_close']) })
  })

  it('TC-CLS-01 taking the request back or sending the deal back to live clears every decision, so the next request asks again; going back needs a reason and resumes the links closing paused', async () => {
    const deal = await liveDeal(lead)
    const part = await signedUp(deal, '2000000')
    await receive(part.p, '500000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, part.p, 'include_received')).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/withdraw-closing`, lead, {})).statusCode).toBe(200)
    expect(await current(deal)).toBe(0)
    await ask(deal)
    expect((await view(deal)).people[0]).toMatchObject({ decision: null, open: true })
    expect((await decide(deal, part.p, 'include_received')).statusCode).toBe(200)
    expect((await start(deal)).statusCode).toBe(200)
    // in closing the decision is shown, kept for the hand-off, and offers no choices
    expect((await view(deal)).people[0]).toMatchObject({ decision: 'include_received', needs_decision: true, choices: [] })
    expect(await count('SELECT count(*) AS n FROM invite_link WHERE deal_id = $1 AND closing_paused_at IS NULL', [deal])).toBe(0)
    const back = (b: object) => inject('POST', `/api/review/deals/${deal}/return-to-live`, reviewer, b)
    expect((await back({})).statusCode).toBe(400)
    expect((await back({ reason: '  ' })).statusCode).toBe(400)
    expect((await inject('POST', `/api/review/deals/${deal}/return-to-live`, lead, { reason: 'Big change' })).statusCode).toBe(403)
    const r = await back({ reason: 'The company changed the round size.' })
    expect(r.statusCode, r.body).toBe(200)
    expect(await stateOf(deal)).toBe('live')
    expect(await current(deal)).toBe(0)
    expect(await count('SELECT count(*) AS n FROM invite_link WHERE deal_id = $1 AND closing_paused_at IS NOT NULL', [deal])).toBe(0)
    expect((await mailTo(lead.email)).some((m) => m.subject === 'Your deal is open again' && m.body.includes('The company changed the round size.'))).toBe(true)
    // only from `closing`
    expect((await back({ reason: 'Again' })).json().error).toMatch(/this state/)
    expect((await start(deal)).json().error).toMatch(/this state/)
  })

  // ---------- the task list and the company's bank account (R-CLS-02, R-CLS-02.1, D5 chunk 3c) ----------

  const tasks = async (deal: string, who: Client = lead) => (await inject('GET', `/api/deals/${deal}/closing-tasks`, who)).json()
  const reviewTasks = async (deal: string) => (await inject('GET', `/api/review/deals/${deal}/closing-tasks`, reviewer)).json()
  const advance = (deal: string, stage: string, who: Client = reviewer, note?: string) =>
    inject('POST', `/api/review/deals/${deal}/closing-tasks/advance`, who, { stage, ...(note ? { note } : {}) })
  const giveBank = (deal: string, b: object, who: Client = lead) => inject('POST', `/api/deals/${deal}/investee-bank`, who, b)
  const decideBank = (deal: string, version: number, b: object, who: Client = reviewer) => inject('POST', `/api/review/deals/${deal}/investee-bank/${version}/decide`, who, b)
  const ACCOUNT = { holder: 'Seedling Ltd', account_fields: { sort_code: '00-00-00', account_number: '00000000' } }
  /** Stage 1 ends when the lead confirms the final amounts, which arrives with chunk 4: done here by hand. */
  const pastAmounts = (deal: string) =>
    t.owner.query(
      `WITH l AS (SELECT id FROM closing_task_list WHERE deal_id = $1 AND ended_at IS NULL)
       UPDATE closing_task SET done_at = CASE WHEN stage = 'amounts' THEN now() END, entered_at = now(), expected_by = now() + interval '10 days'
        WHERE list_id = (SELECT id FROM l) AND stage IN ('amounts', 'company_papers')`,
      [deal],
    )
  async function closingDeal() {
    const deal = await liveDeal(lead)
    const a = await signedUp(deal, '1000000')
    await receive(a.p, '1000000')
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    return deal
  }

  it('TC-CLS-03 entering closing starts the five stages at the first, each with whom it waits on and an expected day, and mails the lead; a reviewer ends only the agreement stages', async () => {
    const deal = await liveDeal(lead)
    const a = await signedUp(deal, '1000000')
    await receive(a.p, '1000000')
    await readyToClose(deal)
    await ask(deal)
    expect((await tasks(deal)).tasks).toBeNull()
    expect((await start(deal)).statusCode).toBe(200)
    const v = await tasks(deal)
    expect(v.tasks.map((x: { stage: string; status: string; waiting_on: string }) => [x.stage, x.status, x.waiting_on])).toEqual([
      ['amounts', 'current', 'lead'],
      ['company_papers', 'waiting', 'company'],
      ['signing', 'waiting', 'lead'],
      ['payout', 'waiting', 'operator'],
      ['documents', 'waiting', 'operator'],
    ])
    expect(v.tasks[0].expected_by).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(v.tasks[1].expected_by).toBeNull()
    expect(v.bank_account).toMatchObject({ current: null, late: false })
    expect(v.bank_account.due_by).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect((await mailTo(lead.email)).some((m) => m.subject === 'Your deal is closing' && m.body.includes('stage 1 of 5'))).toBe(true)
    // only this deal's leads and reviewers with no stake read it
    const otherLead = await person(unique('tlead'))
    expect((await inject('GET', `/api/deals/${deal}/closing-tasks`, otherLead)).json().error).toBe('Not found.')
    expect((await reviewTasks(deal)).tasks).toHaveLength(5)
    // stage 1 ends with the confirmation of the final amounts, not by hand; the lead cannot move stages
    expect((await advance(deal, 'amounts')).json().error).toMatch(/lead confirms the final amounts/)
    expect((await advance(deal, 'amounts', lead)).statusCode).toBe(403)
    // past its expected day a stage shows as late
    await t.owner.query("UPDATE closing_task SET expected_by = $2 WHERE stage = 'amounts' AND list_id = (SELECT id FROM closing_task_list WHERE deal_id = $1)", [deal, new Date(clock.getTime() - 3_600_000)])
    expect((await tasks(deal)).tasks.map((x: { late: boolean }) => x.late)).toEqual([true, false, false, false, false])
    await pastAmounts(deal)
    // a page that still shows the stage before does not end the next one
    expect((await advance(deal, 'signing')).json().error).toMatch(/moved on/)
    expect((await advance(deal, 'later')).statusCode).toBe(400)
    const member = await staff(unique('tstake'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    expect((await advance(deal, 'company_papers', member)).json().error).toMatch(/cannot act as reviewer/)
    const r = await advance(deal, 'company_papers', reviewer, 'Signed agreement received from the company.')
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toEqual({ stage: 'signing' })
    const after = (await tasks(deal)).tasks
    expect(after.map((x: { status: string }) => x.status)).toEqual(['done', 'done', 'current', 'waiting', 'waiting'])
    expect(after[1].note).toBe('Signed agreement received from the company.')
    expect((await mailTo(lead.email)).some((m) => m.subject === 'Closing: Reviewing and signing the agreement' && m.body.includes('stage 3 of 5'))).toBe(true)
    // the payout stage waits for the checked account
    expect((await advance(deal, 'signing')).json().error).toMatch(/bank account/)
    expect((await inject('POST', `/api/review/deals/${deal}/closing-tasks/tracking`, reviewer, { tracking_ref: 'REF1' })).json().error).toMatch(/being paid/)
  })

  it("TC-CLS-03 the company's account: the lead gives it in the company's name, a reviewer with no stake checks it and says how; only then the payout stage; a change replaces it unchecked", async () => {
    const deal = await closingDeal()
    await pastAmounts(deal)
    expect((await advance(deal, 'company_papers')).statusCode).toBe(200)
    // past the day it was due, a missing account shows as late until it is checked
    await t.owner.query('UPDATE closing_task_list SET bank_due_at = $2 WHERE deal_id = $1', [deal, new Date(clock.getTime() - 3_600_000)])
    expect((await tasks(deal)).bank_account.late).toBe(true)
    expect((await giveBank(deal, { ...ACCOUNT, holder: 'Someone Else Ltd' })).json().error).toMatch(/company's own name/)
    expect((await giveBank(deal, { ...ACCOUNT, account_fields: { account_number: '00000000' } })).json().error).toMatch(/IBAN/)
    // a field named like an object's own property is only a name: it does not stand in for the details; at most 20 fields
    expect((await giveBank(deal, { ...ACCOUNT, account_fields: { constructor: 'GB00 0000' } })).json().error).toMatch(/IBAN/)
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, n) => [`field_${String.fromCharCode(97 + n)}`, 'x']))
    expect((await giveBank(deal, { ...ACCOUNT, account_fields: { ...ACCOUNT.account_fields, ...many } })).json().error).toBe('Too many account fields.')
    expect(await count('SELECT count(*) AS n FROM investee_bank_account WHERE deal_id = $1', [deal])).toBe(0)
    expect((await giveBank(deal, ACCOUNT, await person(unique('blead')))).json().error).toBe('Not found.')
    const g = await giveBank(deal, ACCOUNT)
    expect(g.statusCode, g.body).toBe(200)
    expect(g.json()).toEqual({ version: 1 })
    expect((await mailTo(reviewer.email)).some((m) => m.subject === "A company's bank account to check")).toBe(true)
    expect((await tasks(deal)).bank_account.current).toMatchObject({ version: 1, status: 'pending', holder: 'Seedling Ltd' })
    expect((await advance(deal, 'signing')).json().error).toMatch(/bank account/)
    // the lead cannot check it; a reviewer must say how it was checked
    expect((await decideBank(deal, 1, { decision: 'verify', note: 'Called them.' }, lead)).statusCode).toBe(403)
    expect((await decideBank(deal, 1, { decision: 'verify' })).statusCode).toBe(400)
    expect((await decideBank(deal, 2, { decision: 'verify', note: 'Called them.' })).json().error).toMatch(/not waiting/)
    expect((await inject('POST', `/api/review/deals/${deal}/investee-bank/1e0/decide`, reviewer, { decision: 'verify', note: 'Called them.' })).statusCode).toBe(400)
    // refused: the lead is told why and gives it again
    expect((await decideBank(deal, 1, { decision: 'refuse', note: 'The bank letter names another company.' })).statusCode).toBe(200)
    expect((await mailTo(lead.email)).some((m) => m.subject === "The company's bank account was not accepted" && m.body.includes('another company'))).toBe(true)
    expect((await tasks(deal)).bank_account.current).toBeNull()
    expect((await giveBank(deal, ACCOUNT)).json()).toEqual({ version: 2 })
    const ok = await decideBank(deal, 2, { decision: 'verify', note: 'Called the company on the number in its filings.' })
    expect(ok.statusCode, ok.body).toBe(200)
    expect((await decideBank(deal, 2, { decision: 'verify', note: 'Again.' })).json().error).toMatch(/not waiting/)
    expect((await mailTo(lead.email)).some((m) => m.subject === "The company's bank account is checked")).toBe(true)
    expect((await reviewTasks(deal)).bank_account).toMatchObject({ current: { version: 2, status: 'verified' }, decision_note: 'Called the company on the number in its filings.', late: false })
    const p = await advance(deal, 'signing')
    expect(p.statusCode, p.body).toBe(200)
    expect(p.json()).toEqual({ stage: 'payout' })
    expect((await mailTo(lead.email)).some((m) => m.subject === 'Closing: Paying the company')).toBe(true)
    // the payout stage ends with the payout, not by hand; its tracking is recorded
    expect((await advance(deal, 'payout')).json().error).toMatch(/payout is recorded/)
    expect((await inject('POST', `/api/review/deals/${deal}/closing-tasks/tracking`, reviewer, { tracking_ref: 'CHAPS 2026-12-01 #77' })).statusCode).toBe(200)
    expect((await tasks(deal)).tasks[3].tracking_ref).toBe('CHAPS 2026-12-01 #77')
    // a change replaces the checked account at once: the company is never paid into an account nobody checked
    expect((await giveBank(deal, { holder: 'SEEDLING LTD', account_fields: { iban: 'GB00TEST00000000000000' } })).json()).toEqual({ version: 3 })
    expect((await mailTo(reviewer.email)).some((m) => m.subject === "A company's bank account changed")).toBe(true)
    expect(await count("SELECT count(*) AS n FROM investee_bank_account WHERE deal_id = $1 AND status = 'replaced'", [deal])).toBe(1)
    expect((await tasks(deal)).bank_account.current).toMatchObject({ version: 3, status: 'pending' })
  })

  it('TC-CLS-03 a check made before the switch to the real mode does not count after it, and can be made again; an account’s status only moves forward; the database dates each decision, waiting for a switch being made (Codex r3 R3, Codex r4 S3, Codex r5 T2)', async () => {
    const deal = await closingDeal()
    await pastAmounts(deal)
    expect((await advance(deal, 'company_papers')).statusCode).toBe(200)
    expect((await giveBank(deal, ACCOUNT)).statusCode).toBe(200)
    expect((await decideBank(deal, 1, { decision: 'verify', note: 'Called them.' })).statusCode).toBe(200)
    // what the database lets the app do to an account, tried in a transaction rolled back
    const triedSql = async (sql: string, params: unknown[]) => {
      const c = await t.app.connect()
      try {
        await c.query('BEGIN')
        await c.query(sql, params)
        return 'changed'
      } catch (e) {
        return (e as Error).message
      } finally {
        await c.query('ROLLBACK')
        c.release()
      }
    }
    const tried = (version: number, set: string) => triedSql(`UPDATE investee_bank_account SET ${set} WHERE deal_id = $1 AND version = $2`, [deal, version])
    const KEPT = 'how a company account was checked stays as decided'
    const decided = (status: string, at = 'clock_timestamp()') =>
      `status = '${status}', decided_by = '${reviewer2.id}', decided_at = ${at}, decision_note = 'Called them again.'`
    // in the sandbox a check is not made again, and a verified account never goes back to waiting
    expect(await tried(1, decided('refused'))).toBe(KEPT)
    expect(await tried(1, "status = 'pending'")).toBe(KEPT)
    // Codex r4 S3: nor with a decision dated at the end of time, which no switch comes after
    expect(await tried(1, decided('refused', "'infinity'"))).toBe(KEPT)
    // Codex r5 T2: a decision is dated by the database, whatever time is written: true when it counts as made in the real mode
    const madeReal = async (version: number, set: string) => {
      const c = await t.app.connect()
      try {
        await c.query('BEGIN')
        await c.query(`UPDATE investee_bank_account SET ${set} WHERE deal_id = $1 AND version = $2`, [deal, version])
        const r = await c.query<{ real: boolean; now: boolean }>(
          `SELECT decided_at >= (SELECT real_since FROM instance_profile WHERE id = 1) AS real, decided_at BETWEEN now() AND clock_timestamp() AS now
             FROM investee_bank_account WHERE deal_id = $1 AND version = $2`,
          [deal, version],
        )
        expect(r.rows[0]!.now, 'dated when it was made').toBe(true)
        return r.rows[0]!.real
      } catch (e) {
        return (e as Error).message
      } finally {
        await c.query('ROLLBACK')
        c.release()
      }
    }
    // Codex r5 T2: a check made again while the switch is being made waits for it, and so is made in the real mode; without
    // the wait it would be judged in the sandbox and refused, or dated before the switch it came after
    const switching = await t.owner.connect()
    try {
      await switching.query('BEGIN')
      await switching.query('UPDATE instance_profile SET real_since = clock_timestamp() WHERE id = 1')
      const holder = (await switching.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      const c = await t.app.connect()
      try {
        const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
        await c.query('BEGIN')
        const again = c.query(`UPDATE investee_bank_account SET ${decided('refused', "'2020-01-01'")} WHERE deal_id = $1 AND version = 1`, [deal]).then(
          () => 'changed',
          (e: Error) => e.message,
        )
        let blocked = false
        for (let i = 0; i < 3000 && !blocked; i++) {
          const w = await t.owner.query<{ b: boolean }>('SELECT $2::int = ANY(pg_blocking_pids($1)) AS b', [pid, holder])
          blocked = w.rows[0]!.b
          if (!blocked) await new Promise((r) => setTimeout(r, 10))
        }
        expect(blocked, 'the check waits for the switch').toBe(true)
        await switching.query('COMMIT')
        expect(await again).toBe('changed')
        expect(
          (await c.query<{ real: boolean }>('SELECT decided_at >= (SELECT real_since FROM instance_profile WHERE id = 1) AS real FROM investee_bank_account WHERE deal_id = $1 AND version = 1', [deal]))
            .rows[0]!.real,
        ).toBe(true)
      } finally {
        await c.query('ROLLBACK')
        c.release()
      }
    } finally {
      await switching.query('ROLLBACK').catch(() => undefined)
      switching.release()
      await t.owner.query('UPDATE instance_profile SET real_since = NULL')
    }
    // Codex r4 S3: an account is given waiting, never already decided
    const give = (status: string, note: string | null) =>
      triedSql(
        `INSERT INTO investee_bank_account (id, deal_id, version, holder, account_fields, given_by, status, decision_note)
         SELECT $1, deal_id, 50, holder, account_fields, given_by, $3, $4 FROM investee_bank_account WHERE deal_id = $2 AND version = 1`,
        [randomUUID(), deal, status, note],
      )
    const BORN = 'a company account is given waiting for a check'
    expect(await give('verified', 'Called them.')).toBe(BORN)
    expect(await give('replaced', null)).toBe(BORN)
    expect(await give('pending', 'Called them.')).toBe(BORN)
    await t.owner.query('UPDATE instance_profile SET real_since = clock_timestamp()')
    try {
      expect((await tasks(deal)).bank_account.current).toMatchObject({ version: 1, status: 'pending', decided_at: null })
      expect((await advance(deal, 'signing')).json().error).toMatch(/bank account/)
      // after the switch the check is made again, now: it may refuse; the old decision is not reworded
      expect(await tried(1, decided('refused'))).toBe('changed')
      expect(await tried(1, decided('verified'))).toBe('changed')
      expect(await tried(1, "decision_note = 'Called them, really.'")).toBe(KEPT)
      // Codex r4 S3: checked again means verified or refused, never replaced with a new decision; Codex r5 T2: dated now by
      // the database, a time written before the switch (or at the end of time) is not kept
      expect(await tried(1, decided('replaced'))).toBe(KEPT)
      expect(await madeReal(1, decided('refused', "'2020-01-01'"))).toBe(true)
      expect(await madeReal(1, decided('verified', "'infinity'"))).toBe(true)
      // a check is made again only by writing its time: a status alone is no new decision
      expect(await tried(1, "status = 'refused'")).toBe(KEPT)
      expect((await decideBank(deal, 1, { decision: 'verify', note: 'Called them again after the switch.' })).statusCode).toBe(200)
      expect((await tasks(deal)).bank_account.current).toMatchObject({ status: 'verified' })
      // checked in the real mode: not checked again
      expect(await tried(1, decided('refused'))).toBe(KEPT)
      // a new account replaces it, a reviewer refuses that one: refused and replaced are final
      expect((await giveBank(deal, { ...ACCOUNT, account_fields: { sort_code: '11-22-33', account_number: '12345678' } })).json()).toEqual({ version: 2 })
      expect((await decideBank(deal, 2, { decision: 'refuse', note: 'The number did not answer.' })).statusCode).toBe(200)
      expect(await tried(1, "status = 'verified'")).toBe(KEPT)
      expect(await tried(2, "status = 'verified'")).toBe(KEPT)
      expect(await tried(2, "status = 'replaced'")).toBe(KEPT)
      expect(await tried(1, `decided_by = '${reviewer2.id}'`)).toBe(KEPT)
      // nothing else on an account is the app's to change (why the guard needs no rule of its own for refused and replaced)
      expect(await tried(2, "holder = 'Someone Else'")).toMatch(/permission denied/)
      expect((await tasks(deal)).bank_account.current).toBeNull()
      // one replaced while still waiting is never decided afterwards
      const OTHER = (n: string) => ({ ...ACCOUNT, account_fields: { sort_code: '11-22-33', account_number: n } })
      expect((await giveBank(deal, OTHER('22222222'))).json()).toEqual({ version: 3 })
      expect((await giveBank(deal, OTHER('33333333'))).json()).toEqual({ version: 4 })
      expect(await tried(3, `decided_by = '${reviewer2.id}', decided_at = clock_timestamp(), decision_note = 'Called them.'`)).toBe(KEPT)
      // Codex r4 S3: a waiting account gets a decision only with its status
      expect(await tried(4, `decided_by = '${reviewer2.id}', decided_at = clock_timestamp(), decision_note = 'Called them.'`)).toBe(KEPT)
      expect(await tried(4, decided('verified'))).toBe('changed')
      expect(await madeReal(4, decided('verified', "'infinity'"))).toBe(true)
      expect(await madeReal(4, decided('refused', "'2020-01-01'"))).toBe(true)
    } finally {
      await t.owner.query('UPDATE instance_profile SET real_since = NULL')
    }
  })

  it('TC-CLS-03 going back to live or cancelling ends the list; entering closing again starts a new one at stage 1; the account given stays', async () => {
    const deal = await closingDeal()
    await pastAmounts(deal)
    expect((await advance(deal, 'company_papers')).statusCode).toBe(200)
    expect((await giveBank(deal, ACCOUNT)).statusCode).toBe(200)
    expect((await inject('POST', `/api/review/deals/${deal}/return-to-live`, reviewer, { reason: 'The round changed.' })).statusCode).toBe(200)
    expect((await tasks(deal)).tasks).toBeNull()
    expect(await count("SELECT count(*) AS n FROM closing_task_list WHERE deal_id = $1 AND ended_why = 'returned_to_live'", [deal])).toBe(1)
    expect((await advance(deal, 'signing')).json().error).toMatch(/only while/)
    // the account can still be checked while live
    expect((await decideBank(deal, 1, { decision: 'verify', note: 'Called them.' })).statusCode).toBe(200)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    const v = await tasks(deal)
    expect(v.tasks.map((x: { status: string }) => x.status)).toEqual(['current', 'waiting', 'waiting', 'waiting', 'waiting'])
    expect(v.bank_account.current).toMatchObject({ version: 1, status: 'verified' })
    // an account given just before the deal ends is never checked after it
    expect((await giveBank(deal, ACCOUNT)).json()).toEqual({ version: 2 })
    // cancelling a closing deal ends its list too
    const asked = await inject('POST', `/api/deals/${deal}/cancel-request`, lead, { reason: 'The company withdrew' })
    expect(asked.statusCode, asked.body).toBe(200)
    const c = await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer, {})
    expect(c.statusCode, c.body).toBe(200)
    expect(await count('SELECT count(*) AS n FROM closing_task_list WHERE deal_id = $1 AND ended_at IS NULL', [deal])).toBe(0)
    expect(await count("SELECT count(*) AS n FROM closing_task_list WHERE deal_id = $1 AND ended_why = 'cancelled'", [deal])).toBe(1)
    // once the deal has ended the account cannot change
    expect((await giveBank(deal, ACCOUNT)).json().error).toMatch(/this state/)
    expect((await decideBank(deal, 2, { decision: 'verify', note: 'Called them.' })).json().error).toMatch(/this state/)
  })

  // ---------- the hand-off and the final amounts (R-CLS-03, R-CLS-04, §5.7, D5 chunk 4a) ----------

  const PRICED = {}
  const exportIt = (deal: string, who: Client = reviewer) => inject('POST', `/api/review/deals/${deal}/handoff`, who, {})
  const importIt = (deal: string, file: string, who: Client = reviewer) => inject('POST', `/api/review/deals/${deal}/handoff/result`, who, { file })
  const finalView = async (deal: string, who: Client = lead) => (await inject('GET', `/api/deals/${deal}/final-amounts`, who)).json()
  /** The result hash of the latest import, as the lead's page shows it, unless the test names one. */
  const confirmIt = async (deal: string, b: Record<string, unknown>, who: Client = lead) => {
    const r = (await t.owner.query<{ result: string | null }>('SELECT result FROM allocation_handoff WHERE deal_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1', [deal])).rows[0]
    const shown = `sha256:${r?.result ? createHash('sha256').update(r.result, 'utf8').digest('hex') : '0'.repeat(64)}`
    return inject('POST', `/api/deals/${deal}/final-amounts/confirm`, who, { result_hash: shown, ...b })
  }
  /** `invitee`: someone also invited who never commits (they hold nothing at the end). */
  async function pricedClosing(amounts: string[], o: { invitee?: boolean } = {}) {
    const deal = await liveDeal(lead, PRICED)
    const invitee = o.invitee ? (await investor(deal)).u : undefined
    const people = []
    for (const a of amounts) {
      const x = await signedUp(deal, a)
      const due = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d
      await receive(x.p, due)
      people.push({ ...x, due })
    }
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    return { deal, people, invitee }
  }

  it('TC-IO-08 a result larger than any request may be is refused with a plain reason, on any route, and nothing is kept', async () => {
    const { deal } = await pricedClosing(['1000000'])
    expect((await exportIt(deal)).statusCode).toBe(200)
    // above the 2 MB body limit, below the parser's 4M characters: said as it is, not as a broken request
    const big = await importIt(deal, ' '.repeat(2 * 1024 * 1024 + 1))
    expect(big.statusCode).toBe(413)
    expect(big.json()).toEqual({ error: 'This is too large to send.' })
    expect((await finalView(deal)).proposal).toBeNull()
    // the same answer on a route that has nothing to do with the hand-off
    const note = await inject('POST', '/api/my/complaints', lead, { body: 'x'.repeat(2 * 1024 * 1024 + 1) })
    expect(note.json()).toEqual({ error: 'This is too large to send.' })
  })

  it('TC-CLS-04 / TC-DRF-02a a reviewer exports and imports, the lead confirms what they saw: the snapshot, each final amount, stage ① done, the investor sees the amount', async () => {
    const deal = await liveDeal(lead, PRICED)
    const a = await signedUp(deal, '1000000')
    // b paid by hand without ever opening the instructions: still active, so still sent
    const b = await signedUp(deal, '2000000', { instructions: false })
    // c paid nothing and is excluded on entering closing: sent as out, never shown to the lead
    const c = await signedUp(deal, '1000000')
    for (const x of [a, b]) await receive(x.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, c.p, 'exclude_refund')).statusCode).toBe(200)
    expect((await start(deal)).statusCode).toBe(200)
    // only a reviewer with no stake exports; the lead may not see why others are out
    expect((await exportIt(deal, lead)).statusCode).toBe(403)
    const ex = await exportIt(deal)
    expect(ex.statusCode, ex.body).toBe(200)
    const req = JSON.parse(ex.json().file)
    expect(req).toMatchObject({ format: 'goten.allocation-request/1', handoff_id: ex.json().handoff_id, projection_hash: ex.json().projection_hash })
    // R-DRF-05: the deal's £0.015 share price goes into the request unchanged
    expect(req.projection.share_price_micros).toBe('15000')
    expect(req.projection.participants.map((p: { id: string; decision: string }) => [p.id, p.decision])).toEqual([
      [a!.p, 'allocate'],
      [b!.p, 'allocate'],
      [c.p, 'refund_closed'],
    ])
    // nothing to confirm before a result is taken
    expect((await finalView(deal)).proposal).toBeNull()
    // a broken file is refused whole, listing the problem; a blocked result shows why and books nothing
    expect((await importIt(deal, '{"a":1,"a":2}')).json()).toMatchObject({ accepted: false })
    const blocked = (await importIt(deal, fakeGoten(ex.json().file, { blocked: true }))).json()
    expect(blocked).toMatchObject({ accepted: true, can_close: false })
    expect(blocked.blockers[0].message).toMatch(/below the minimum commitment/)
    expect(await count('SELECT count(*) AS n FROM allocation_handoff WHERE deal_id = $1 AND result IS NOT NULL', [deal])).toBe(0)
    const good = fakeGoten(ex.json().file)
    expect((await importIt(deal, good, lead)).statusCode).toBe(403)
    const im = await importIt(deal, good)
    expect(im.json(), im.body).toMatchObject({ accepted: true, can_close: true })
    // the lead sees the proposal for the people still in, and nothing is booked yet
    const v = await finalView(deal)
    expect(v).toMatchObject({ confirmed: false, refusal: null })
    expect(v.proposal.lines.map((l: { participation: string; allocated: boolean }) => [l.participation, l.allocated])).toEqual([
      [a!.p, true],
      [b!.p, true],
    ])
    const goten = JSON.parse(good).participants.filter((g: { allocated: boolean }) => g.allocated)
    expect(v.proposal.lines.map((l: { invested_minor: string }) => l.invested_minor)).toEqual(goten.map((g: { invested: string }) => g.invested))
    // the lead reads the shares and the price they come from (R-CLS-01.3)
    expect(v.proposal.lines.map((l: { micro_shares: string | null }) => l.micro_shares)).toEqual(goten.map((g: { micro_shares?: string }) => g.micro_shares ?? null))
    expect(v.proposal.share_price_micros).toBe(req.projection.share_price_micros ?? null)
    expect(await count('SELECT count(*) AS n FROM participation WHERE deal_id = $1 AND invested_minor IS NOT NULL', [deal])).toBe(0)
    // the page names what it showed; another export or hash means it is out of date
    expect((await confirmIt(deal, { handoff_id: v.proposal.handoff_id, projection_hash: `sha256:${'0'.repeat(64)}` })).json().error).toMatch(/out of date/)
    expect((await confirmIt(deal, { handoff_id: 'ho_another', projection_hash: v.proposal.projection_hash })).json().error).toMatch(/out of date/)
    expect((await confirmIt(deal, { handoff_id: v.proposal.handoff_id, projection_hash: v.proposal.projection_hash }, reviewer)).json().error).toBe('Not found.')
    // R-CLS-04: a result imported again under the same export, after the lead's page loaded, is not confirmed unseen
    expect(v.proposal.result_hash).toBe(im.json().result_hash)
    const other = await importIt(deal, fakeGoten(ex.json().file, { leaveOut: [b!.p] }))
    expect(other.json()).toMatchObject({ accepted: true, can_close: true, handoff_id: v.proposal.handoff_id })
    expect(other.json().result_hash).not.toBe(v.proposal.result_hash)
    const seen = { handoff_id: v.proposal.handoff_id, projection_hash: v.proposal.projection_hash, result_hash: v.proposal.result_hash }
    const stale = await confirmIt(deal, seen)
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error).toMatch(/out of date: reload/)
    expect(await count('SELECT count(*) AS n FROM closing_snapshot WHERE deal_id = $1', [deal])).toBe(0)
    expect((await finalView(deal)).proposal.result_hash).toBe(other.json().result_hash)
    // the result the lead saw imported again: the page is current again
    expect((await importIt(deal, good)).json().result_hash).toBe(v.proposal.result_hash)
    const before = (await mailTo(a!.u.email)).length
    const ok = await confirmIt(deal, seen)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toMatchObject({ confirmed: true, excluded: 0 })
    expect((await t.owner.query('SELECT inputs->>\'result_hash\' AS r FROM closing_snapshot WHERE deal_id = $1', [deal])).rows[0].r).toBe(v.proposal.result_hash)
    // R-CLS-04: each final amount and the cash used, bound to one snapshot
    const rows = (
      await t.owner.query<{ id: string; invested_minor: string; cash_consumed_minor: string }>(
        "SELECT id, invested_minor::text, cash_consumed_minor::text FROM participation WHERE deal_id = $1 AND outcome = 'active' ORDER BY join_seq",
        [deal],
      )
    ).rows
    expect(rows.map((r) => [r.id, r.invested_minor, r.cash_consumed_minor])).toEqual(
      goten.map((g: { id: string; invested: string; target: string; own_fee: string }) => [g.id, g.invested, String(BigInt(g.target) + BigInt(g.own_fee))]),
    )
    const snap = (await t.owner.query('SELECT * FROM closing_snapshot WHERE deal_id = $1', [deal])).rows
    expect(snap).toHaveLength(1)
    expect(snap[0]).toMatchObject({ handoff_id: v.proposal.handoff_id, projection_sha256: v.proposal.projection_hash, invalidated_at: null })
    expect(snap[0].inputs.people.map((p: { participation: string }) => p.participation).sort()).toEqual([a!.p, b!.p].sort())
    // R-PAY-03: no instruction stays valid, and the investor is told not to send more
    expect(await validInstruction(a!.p)).toBe(0)
    const mails = (await mailTo(a!.u.email)).slice(before)
    expect(mails.some((m) => m.subject.startsWith('Do not send money: the final amounts are set'))).toBe(true)
    // R-CLS-02: stage ① ends with the confirmation
    expect((await tasks(deal)).tasks.map((x: { status: string }) => x.status)).toEqual(['done', 'current', 'waiting', 'waiting', 'waiting'])
    // the investor's page shows the final amount at once; the price waits for close (R-PAGE-02)
    const page = (await inject('GET', `/api/my/deals/${deal}`, a!.u)).json()
    expect(page.investment_records).toEqual([
      { participation: a!.p, company: 'Seedling Ltd', currency: 'GBP', invested_minor: goten[0].invested, share_price_micros: null, micro_shares: null, state: 'closing' },
    ])
    // the deal's content and actions end for investors (§5.1): only the record, and no instruction is issued any more
    expect(page.participations).toBeUndefined()
    expect((await instructions(b!.u, b!.p)).statusCode).not.toBe(200)
    expect(await validInstruction(b!.p)).toBe(0)
    // confirmed once: nothing is exported, imported or confirmed again while it holds
    expect((await exportIt(deal)).json().error).toMatch(/already confirmed/)
    expect((await importIt(deal, good)).json().error).toMatch(/already confirmed/)
    expect((await confirmIt(deal, { handoff_id: v.proposal.handoff_id, projection_hash: v.proposal.projection_hash })).json().error).toMatch(/already confirmed/)
    // the lead reads the confirmed figures by name, with the shares and the total paid to the company
    const done = await finalView(deal)
    expect(done.confirmed).toBe(true)
    expect(done.lines.map((l: { participation: string; name: string; invested_minor: string; micro_shares: string | null }) => [l.participation, l.name, l.invested_minor, l.micro_shares])).toEqual(
      goten.map((g: { id: string; invested: string; micro_shares?: string }, n: number) => [g.id, v.proposal.lines[n].name, g.invested, g.micro_shares ?? null]),
    )
    expect(done).toMatchObject({ invested_minor: JSON.parse(good).totals.invested, wire_minor: JSON.parse(good).totals.wire })
    // §5.1: before_final actions end with the confirmation
    expect((await inject('POST', `/api/deals/${deal}/participations/${b!.p}/withdrawal`, lead, { consent_confirmed: true, evidence: 'Email of 1 Dec' })).json().error).toMatch(
      /final amounts are confirmed/,
    )
  })

  it('TC-IO-04 only the latest export takes a result; a result for figures that changed since is refused; the export is refused while the price is a placeholder', async () => {
    const { deal, people } = await pricedClosing(['1000000'])
    const first = (await exportIt(deal)).json()
    const second = (await exportIt(deal)).json()
    expect(second.handoff_id).not.toBe(first.handoff_id)
    // same figures, same hash, but the result of the older export no longer counts
    expect(second.projection_hash).toBe(first.projection_hash)
    expect((await importIt(deal, fakeGoten(first.file))).json()).toEqual({
      accepted: false,
      problems: ['This result is for a different export: import the result of the latest export.'],
    })
    // the tax scheme changes after the export: the same amounts are no longer the same figures
    const scheme = (v: string) => t.owner.query('UPDATE participation SET scheme = $2 WHERE id = $1', [people[0]!.p, v])
    await scheme('seis')
    expect((await importIt(deal, fakeGoten(second.file))).json().problems).toEqual([
      "The deal's figures changed after this export: export again and recalculate in Goten.",
    ])
    // taken first, then the figures change: the lead is told to export again and cannot confirm
    await scheme('none')
    expect((await importIt(deal, fakeGoten(second.file))).json()).toMatchObject({ accepted: true, can_close: true })
    await scheme('seis')
    expect(await finalView(deal)).toMatchObject({ proposal: null, refusal: expect.stringMatching(/Export again/) })
    const c = await confirmIt(deal, { handoff_id: second.handoff_id, projection_hash: second.projection_hash })
    expect(c.json().error).toMatch(/Export again and recalculate in Goten/)
    expect(await count('SELECT count(*) AS n FROM closing_snapshot WHERE deal_id = $1', [deal])).toBe(0)
    // in `closing` no decision can be made: someone who no longer fits is named, with the way out
    await t.owner.query("UPDATE receipt SET reversed_at = now(), reversed_by = $2, reverse_reason = 'Bounced' WHERE participation_id = $1", [people[0]!.p, reviewer.id])
    const named = (await exportIt(deal)).json().error
    expect(named).toMatch(/can no longer enter the allocation.*sends the deal back to live/)
    // named once, with the way out: not again as "still needs a closing decision" (4b note)
    expect(named).not.toMatch(/still needs a closing decision/)
    // a deal whose price is still the placeholder is not exported (R-CLS-01.3)
    const placeholder = await liveDeal(lead, { terms: { ...draftFor('x').terms, price_is_placeholder: true, share_price_micros: '1000000' } })
    const x = await signedUp(placeholder, '1000000')
    await receive(x.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    await readyToClose(placeholder)
    await ask(placeholder)
    expect((await start(placeholder)).statusCode).toBe(200)
    expect((await exportIt(placeholder)).json().error).toMatch(/placeholder/)
    // only in `closing`
    const live = await liveDeal(lead, PRICED)
    expect((await exportIt(live)).json().error).toMatch(/while the deal is closing/)
  })

  it('TC-CLS-04 someone Goten leaves out is excluded on confirming, with a refund to-do and the urgent mail; the others are confirmed', async () => {
    const { deal, people } = await pricedClosing(['1000000', '2000000'])
    const [a, b] = people
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { leaveOut: [a!.p] }))).json()).toMatchObject({ can_close: true })
    const v = await finalView(deal)
    expect(v.proposal.lines.find((l: { participation: string }) => l.participation === a!.p)).toMatchObject({
      allocated: false,
      note: 'Not in the allocation: excluded and refunded when you confirm.',
    })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).json()).toMatchObject({ confirmed: true, excluded: 1 })
    expect([await outcomeOf(a!.p), await outcomeOf(b!.p)]).toEqual(['excluded_at_close', 'active'])
    expect(await todos(a!.p)).toBe(1)
    expect((await mailTo(a!.u.email)).some((m) => m.subject.startsWith('Do not send money'))).toBe(true)
    expect((await t.owner.query('SELECT invested_minor FROM participation WHERE id = $1', [a!.p])).rows[0].invested_minor).toBeNull()
    // the excluded person has no record; the other one does
    expect((await inject('GET', `/api/my/deals/${deal}`, a!.u)).statusCode).toBe(404)
    expect((await inject('GET', `/api/my/deals/${deal}`, b!.u)).json().investment_records).toHaveLength(1)
  })

  /** Prepared and approved by a second person; recorded as sent when `record` is set. */
  async function refundFor(p: string, amount: string, record = false) {
    const r = await inject('POST', `/api/review/participations/${p}/refunds`, reviewer, { amount_minor: amount })
    expect(r.statusCode, r.body).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${r.json().id}/approve`, reviewer2, {})).statusCode).toBe(200)
    if (record) {
      const rec = await inject('POST', `/api/review/participations/${p}/refund-records`, reviewer, { submission_id: randomUUID(), actual_minor: amount, sent_on: '2026-11-11', refund_id: r.json().id })
      expect(rec.statusCode, rec.body).toBe(200)
    }
    return r.json().id as string
  }
  const invitationState = async (p: string) =>
    (await t.owner.query<{ state: string }>('SELECT i.state FROM deal_invitation i JOIN participation p ON p.invitation_id = i.id WHERE p.id = $1', [p])).rows[0]!.state

  it('TC-CLS-05 when the confirmation ends, those Goten left out come back with their invitation, an unsent refund cancelled and a mail; one whose refund went out stays out', async () => {
    const { deal, people } = await pricedClosing(['1000000', '2000000', '1000000', '1000000'])
    const [a, b, c, e] = people
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { leaveOut: [a!.p, c!.p, e!.p] }))).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).json()).toMatchObject({ confirmed: true, excluded: 3 })
    expect(await invitationState(a!.p)).toBe('revoked')
    // c's refund goes out and is recorded; e's is approved, not yet sent
    await refundFor(c!.p, c!.due, true)
    const eRefund = await refundFor(e!.p, e!.due)
    const leadMails = (await mailTo(lead.email)).length
    const aMails = (await mailTo(a!.u.email)).length
    // b's money bounces: the confirmation ends
    expect((await inject('POST', `/api/review/receipts/${await receiptOf(b!.p)}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    expect((await snapshots(deal))[0]!.invalidated_at).not.toBeNull()
    expect([await outcomeOf(a!.p), await outcomeOf(c!.p), await outcomeOf(e!.p)]).toEqual(['active', 'excluded_at_close', 'active'])
    expect([await invitationState(a!.p), await invitationState(c!.p)]).toEqual(['active', 'revoked'])
    expect((await t.owner.query('SELECT state, cancelled_by FROM refund_payment WHERE id = $1', [eRefund])).rows[0]).toEqual({ state: 'cancelled', cancelled_by: null })
    expect(await count('SELECT count(*) AS n FROM participation_restore WHERE participation_id = ANY($1) AND snapshot_id IS NOT NULL AND restored_by IS NULL', [[a!.p, e!.p]])).toBe(2)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'participation.restored' AND entity_id = ANY($1)", [[a!.p, c!.p, e!.p]])).toBe(2)
    expect((await inject('GET', `/api/my/deals/${deal}`, a!.u)).statusCode).toBe(200)
    // a and e enter the next allocation; c does not
    await receive(b!.p, b!.due)
    await receive(e!.p, e!.due)
    // a is told; the leads are told how many came back (queued with the reversal, sent with the next mail out)
    expect((await mailTo(a!.u.email)).slice(aMails).some((m) => m.subject.startsWith('Your commitment to a deal is back on'))).toBe(true)
    const told = (await mailTo(lead.email)).slice(leadMails).find((m) => m.subject === 'Closing: the final amounts need confirming again')
    expect(told?.body).toMatch(/2 people Goten had left out are back in the deal/)
    const again = (await exportIt(deal)).json()
    const decisions = new Map((JSON.parse(again.file).projection.participants as Array<{ id: string; decision: string }>).map((x) => [x.id, x.decision]))
    expect([a!.p, b!.p, c!.p, e!.p].map((id) => decisions.get(id) === 'allocate')).toEqual([true, true, false, true])
  })

  it('TC-CLS-05 back to live, those Goten left out come back but not the one the lead excluded; on a cancelled deal they stay out', async () => {
    const deal = await liveDeal(lead, PRICED)
    const a = await signedUp(deal, '1000000')
    await receive(a.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [a.p])).rows[0]!.d)
    const b = await signedUp(deal, '1000000')
    await receive(b.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [b.p])).rows[0]!.d)
    const x = await signedUp(deal, '1000000')
    await receive(x.p, '100000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, x.p, 'exclude_refund')).statusCode).toBe(200)
    expect((await start(deal)).json()).toEqual({ state: 'closing', excluded: 1 })
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { leaveOut: [a.p] }))).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).statusCode).toBe(200)
    const leadMails = (await mailTo(lead.email)).length
    const back = await inject('POST', `/api/review/deals/${deal}/return-to-live`, reviewer, { reason: 'The company asked for more time' })
    expect(back.statusCode, back.body).toBe(200)
    expect([await outcomeOf(a.p), await outcomeOf(b.p), await outcomeOf(x.p)]).toEqual(['active', 'active', 'excluded_at_close'])
    // the lead hears the reason, and in a mail of its own who came back; decisions are made again (Codex r1 #12)
    const told = (await mailTo(lead.email)).slice(leadMails)
    expect(told.map((m) => m.subject).sort()).toEqual(['Your deal is open again', 'Your deal is open again: people are back in it'])
    expect(told.find((m) => m.subject.endsWith('back in it'))?.body).toMatch(/^One person Goten had left out is back in the deal, .*you decide again/)
    expect((await t.owner.query('SELECT 1 FROM closing_decision WHERE deal_id = $1 AND ended_at IS NULL', [deal])).rowCount).toBe(0)
    // nor can the database be made to bring the lead's exclusion back with that ended confirmation
    const ended = (await t.owner.query<{ id: string }>('SELECT id FROM closing_snapshot WHERE deal_id = $1', [deal])).rows[0]!.id
    await expect(
      tx(t.app, async (c) => {
        await c.query(
          "INSERT INTO participation_restore (id, participation_id, deal_id, snapshot_id, ended_at, reason) SELECT gen_random_uuid(), id, deal_id, $2, ended_at, 'Testing.' FROM participation WHERE id = $1",
          [x.p, ended],
        )
        await c.query("UPDATE participation SET outcome = 'active', ended_at = NULL WHERE id = $1", [x.p])
      }),
    ).rejects.toThrow(/an ended participation stays ended/)
    // cancelled from closing: the person Goten left out stays out, as the cancellation would end them anyway
    const two = await pricedClosing(['1000000', '1000000'])
    const ex2 = (await exportIt(two.deal)).json()
    expect((await importIt(two.deal, fakeGoten(ex2.file, { leaveOut: [two.people[0]!.p] }))).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(two.deal, { handoff_id: ex2.handoff_id, projection_hash: ex2.projection_hash })).statusCode).toBe(200)
    const asked = await inject('POST', `/api/review/deals/${two.deal}/cancel-request`, reviewer, {})
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer2, {})).statusCode).toBe(200)
    expect([await outcomeOf(two.people[0]!.p), await outcomeOf(two.people[1]!.p)]).toEqual(['excluded_at_close', 'deal_cancelled'])
  })

  it('TC-CLS-05 the database lets an exclusion be undone only once its confirmation has ended, with a restore row for that ending', async () => {
    const { deal, people } = await pricedClosing(['1000000', '1000000'])
    const [a] = people
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { leaveOut: [a!.p] }))).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).statusCode).toBe(200)
    const snap = (await t.owner.query<{ id: string }>('SELECT id FROM closing_snapshot WHERE deal_id = $1', [deal])).rows[0]!.id
    const undo = () => tx(t.app, (c) => c.query("UPDATE participation SET outcome = 'active', ended_at = NULL WHERE id = $1", [a!.p]))
    await expect(undo()).rejects.toThrow(/an ended participation stays ended/)
    // a restore row for a confirmation still standing is not enough
    await expect(
      tx(t.app, async (c) => {
        await c.query(
          "INSERT INTO participation_restore (id, participation_id, deal_id, snapshot_id, ended_at, reason) SELECT gen_random_uuid(), id, deal_id, $2, ended_at, 'Testing.' FROM participation WHERE id = $1",
          [a!.p, snap],
        )
        await c.query("UPDATE participation SET outcome = 'active', ended_at = NULL WHERE id = $1", [a!.p])
      }),
    ).rejects.toThrow(/an ended participation stays ended/)
    // nor is an invitation brought back on its own
    await expect(tx(t.app, (c) => c.query("UPDATE deal_invitation SET state = 'active', ended_at = NULL WHERE id = (SELECT invitation_id FROM participation WHERE id = $1)", [a!.p]))).rejects.toThrow(
      /an ended invitation stays ended/,
    )
  })

  it('TC-CLS-05 / TC-KYC-07 the person Goten left out is named on their row, so they come back on a lapse even after their history was deleted', async () => {
    const { deal, people } = await pricedClosing(['1000000', '1000000'])
    const [a, b] = people
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { leaveOut: [a!.p] }))).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).statusCode).toBe(200)
    const snap = (await t.owner.query<{ id: string }>('SELECT id FROM closing_snapshot WHERE deal_id = $1', [deal])).rows[0]!.id
    const named = async (p: string) =>
      (await t.owner.query<{ s: string | null }>('SELECT excluded_snapshot_id AS s FROM participation WHERE id = $1', [p])).rows[0]!.s
    expect([await named(a!.p), await named(b!.p)]).toEqual([snap, null])
    // a retention period of 0 takes the participation's history
    await tx(t.maintenance, (c) => c.query('DELETE FROM participation_event WHERE participation_id = $1', [a!.p]))
    expect(await count('SELECT count(*) AS n FROM participation_event WHERE participation_id = $1', [a!.p])).toBe(0)
    expect((await inject('POST', `/api/review/receipts/${await receiptOf(b!.p)}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    expect(await outcomeOf(a!.p)).toBe('active')
    expect(await named(a!.p)).toBeNull()
  })

  it('TC-CLS-05 the database keeps an ended confirmation, closing decision and task list ended, and the confirmation that left someone out on their row', async () => {
    const { deal, people } = await pricedClosing(['1000000', '1000000'])
    const [a, b] = people
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { leaveOut: [a!.p] }))).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).statusCode).toBe(200)
    const snap = (await t.owner.query<{ id: string }>('SELECT id FROM closing_snapshot WHERE deal_id = $1', [deal])).rows[0]!.id
    // the ended row keeps the confirmation that left it out: not changed, not cleared, not added to another ending
    await expect(tx(t.app, (c) => c.query('UPDATE participation SET excluded_snapshot_id = NULL WHERE id = $1', [a!.p]))).rejects.toThrow(/stays ended/)
    await expect(tx(t.app, (c) => c.query('UPDATE participation SET excluded_snapshot_id = $2 WHERE id = $1', [b!.p, snap]))).rejects.toThrow(/participation_excluded_snapshot/)
    // the confirmation ends; it cannot be made valid again or its reason changed, but the retention job may blank a name in it
    expect((await inject('POST', `/api/review/receipts/${await receiptOf(b!.p)}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    for (const sql of [
      'UPDATE closing_snapshot SET invalidated_at = NULL, invalidated_why = NULL WHERE id = $1',
      'UPDATE closing_snapshot SET invalidated_at = clock_timestamp() WHERE id = $1',
      "UPDATE closing_snapshot SET invalidated_why = 'Something else.' WHERE id = $1",
    ])
      await expect(tx(t.app, (c) => c.query(sql, [snap])), sql).rejects.toThrow(/an ended confirmation stays ended/)
    await tx(t.maintenance, (c) => c.query("UPDATE closing_snapshot SET invalidated_why = 'Blanked.' WHERE deal_id = $1", [deal]))
    expect((await snapshots(deal))[0]!.invalidated_why).toBe('Blanked.')
    // back to live ends the task list; it stays ended
    expect((await inject('POST', `/api/review/deals/${deal}/return-to-live`, reviewer, { reason: 'The company asked for more time' })).statusCode).toBe(200)
    const list = (await t.owner.query<{ id: string }>('SELECT id FROM closing_task_list WHERE deal_id = $1 AND ended_at IS NOT NULL', [deal])).rows[0]!.id
    await expect(tx(t.app, (c) => c.query('UPDATE closing_task_list SET ended_at = NULL, ended_why = NULL WHERE id = $1', [list]))).rejects.toThrow(
      /an ended closing task list stays ended/,
    )
    await expect(tx(t.app, (c) => c.query("UPDATE closing_task_list SET ended_why = 'cancelled' WHERE id = $1", [list]))).rejects.toThrow(/stays ended/)
    // an ended closing decision likewise
    const dec = randomUUID()
    await t.owner.query(
      "INSERT INTO closing_decision (id, deal_id, participation_id, decision, decided_by, ended_at, ended_why) SELECT $1, deal_id, id, 'wait', user_id, clock_timestamp(), 'cleared' FROM participation WHERE id = $2",
      [dec, b!.p],
    )
    await expect(tx(t.app, (c) => c.query('UPDATE closing_decision SET ended_at = NULL, ended_why = NULL WHERE id = $1', [dec]))).rejects.toThrow(
      /an ended closing decision stays ended/,
    )
    await expect(tx(t.app, (c) => c.query("UPDATE closing_decision SET ended_why = 'replaced' WHERE id = $1", [dec]))).rejects.toThrow(/stays ended/)
  })

  it('TC-CLS-01 / TC-CLS-04 someone going ahead with what arrived whom Goten then leaves out is excluded on confirming, with the refund to-do', async () => {
    const deal = await liveDeal(lead, PRICED)
    const a = await signedUp(deal, '1000000')
    await receive(a.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [a.p])).rows[0]!.d)
    const b = await signedUp(deal, '1000000')
    await receive(b.p, '100000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, b.p, 'include_received')).statusCode).toBe(200)
    expect((await start(deal)).json()).toEqual({ state: 'closing', excluded: 0 })
    expect(await outcomeOf(b.p)).toBe('active')
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { leaveOut: [b.p] }))).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).json()).toMatchObject({ confirmed: true, excluded: 1 })
    expect([await outcomeOf(a.p), await outcomeOf(b.p)]).toEqual(['active', 'excluded_at_close'])
    expect(await todos(b.p)).toBe(1)
  })

  it('TC-CLS-07 a share price of £1.00 set as final, not the placeholder, is exported and confirmed, with shares at £1', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, price_is_placeholder: false, share_price_micros: '1000000' } })
    const x = await signedUp(deal, '1000000')
    await receive(x.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    await confirmed(deal)
    const line = (
      await t.owner.query<{ m: string; s: string }>(
        "SELECT l->>'invested_minor' AS m, l->>'micro_shares' AS s FROM closing_snapshot c, jsonb_array_elements(c.allocation->'lines') l WHERE c.deal_id = $1 AND c.invalidated_at IS NULL",
        [deal],
      )
    ).rows[0]!
    // £1 a share: one share for every 100 pence invested, in millionths of a share
    expect(BigInt(line.s)).toBe((BigInt(line.m) * 1_000_000n) / 100n)
  })

  it('TC-CLS-07 a price so high that a line buys less than one millionth of a share: confirming is refused, naming the person and the ways out (Codex r1 #9)', async () => {
    // Goten's highest share price, £1,000,000 (I-03); the lead pays the platform fee. Goten would need T under £1 for a line to
    // buy less than one millionth of a share, so the stand-in gives T = 50p: 50p / £1,000,000 = 0.0000005 shares
    const deal = await liveDeal(lead, {
      terms: { ...draftFor('x').terms, price_is_placeholder: false, share_price_micros: '1000000000000' },
      economics: { ...(draftFor('x').economics as object), fee_payer: 'lead' },
    })
    const x = await signedUp(deal, '1000000')
    await receive(x.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    const ex = (await exportIt(deal)).json()
    const good = fakeGoten(ex.file, { targets: { [x.p]: 50n } })
    expect(JSON.parse(good).participants[0].micro_shares).toBe('0')
    expect((await importIt(deal, good)).json()).toMatchObject({ can_close: true })
    const why = /^At this share price the investment of Fay Fictional buys less than one millionth of a share, so no certificate could be issued\. Exclude them and refund, return the deal to live and change the share price, or cancel the deal\.$/
    expect((await inject('GET', `/api/deals/${deal}/final-amounts`, lead)).json().refusal).toMatch(why)
    const r = await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toMatch(why)
    expect(await snapshots(deal)).toEqual([])
  })

  it('TC-IO-09 decision K: a share price above Goten’s highest (I-03, £1,000,000) is not exported: Goten’s own check refuses it', async () => {
    // the draft refuses this price since PRD v0.40 (R-DRF-05): a deal approved before that is planted as a newer approved version
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, price_is_placeholder: false, share_price_micros: '1000000000000' } })
    const over = `jsonb_set(%s, '{terms,share_price_micros}', '"1000000000001"')`
    await t.owner.query(
      `INSERT INTO deal_version (deal_id, n, snapshot, sha256, kind, approved_by)
       SELECT deal_id, n + 1, ${over.replace('%s', 'snapshot')}, sha256, kind, approved_by FROM deal_version WHERE deal_id = $1 AND n = (SELECT approved_version FROM deal WHERE id = $1)`,
      [deal],
    )
    await t.owner.query(`UPDATE deal SET approved_version = approved_version + 1, draft = ${over.replace('%s', 'draft')} WHERE id = $1`, [deal])
    const x = await signedUp(deal, '1000000')
    await receive(x.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    const r = await exportIt(deal)
    expect(r.statusCode).toBe(409)
    expect(JSON.stringify(r.json())).toContain('Goten would refuse the file: projection.share_price_micros')
  })

  it('TC-FEE-15 the company pays a platform fee that takes all of B: confirming is refused with the ways out, and no release sheet is made (Codex r1 #8)', async () => {
    // the platform fee's minimum is £4,000: £4,000 invested with the company paying leaves it nothing
    const deal = await liveDeal(lead, { economics: { ...(draftFor('x').economics as object), fee_payer: 'company' } })
    const x = await signedUp(deal, '400000')
    await receive(x.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    const ex = (await exportIt(deal)).json()
    const good = fakeGoten(ex.file)
    expect(JSON.parse(good).totals).toMatchObject({ invested: '400000', company_fees: '400000', wire: '0' })
    expect((await importIt(deal, good)).json()).toMatchObject({ can_close: true })
    const why =
      'The company would be paid nothing: the fees it pays take all the money invested. Cancel the deal, or return it to live and change who pays the platform fee.'
    const page = (await inject('GET', `/api/deals/${deal}/final-amounts`, lead)).json()
    expect([page.refusal, page.proposal.wire_minor]).toEqual([why, '0'])
    const r = await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })
    expect([r.statusCode, r.json().error]).toEqual([409, why])
    expect(await snapshots(deal)).toEqual([])
  })

  it('TC-DEAL-05 a compliance hold placed after asking for closing stops entering closing; once a second person releases it, closing starts', async () => {
    const deal = await liveDeal(lead, PRICED)
    const x = await signedUp(deal, '1000000')
    await receive(x.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    await readyToClose(deal)
    await ask(deal)
    expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Checking the company.' })).statusCode).toBe(200)
    expect((await start(deal)).json().error).toMatch(/compliance hold/)
    expect(await stateOf(deal)).toBe('closing_requested')
    const holds = (await inject('GET', '/api/holds', reviewer)).json().holds as Array<{ id: string; target_id: string | null; released_at: string | null }>
    for (const h of holds.filter((h) => !h.released_at && h.target_id === deal))
      expect((await inject('POST', `/api/holds/${h.id}/release`, reviewer2, {})).statusCode).toBe(200)
    expect((await start(deal)).json()).toEqual({ state: 'closing', excluded: 0 })
  })

  /** Export, import what the fake Goten gives back and confirm it, as a reviewer and the lead would. */
  async function confirmed(deal: string) {
    const ex = (await exportIt(deal)).json()
    expect(ex.handoff_id, JSON.stringify(ex)).toBeDefined()
    const good = fakeGoten(ex.file)
    expect((await importIt(deal, good)).json()).toMatchObject({ can_close: true })
    const ok = await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })
    expect(ok.statusCode, ok.body).toBe(200)
    return { ex, good }
  }
  const snapshots = async (deal: string) =>
    (
      await t.owner.query<{ invalidated_at: Date | null; invalidated_why: string | null }>(
        'SELECT invalidated_at, invalidated_why FROM closing_snapshot WHERE deal_id = $1 ORDER BY confirmed_at',
        [deal],
      )
    ).rows
  const investedSet = (deal: string) =>
    count('SELECT count(*) AS n FROM participation WHERE deal_id = $1 AND (invested_minor IS NOT NULL OR cash_consumed_minor IS NOT NULL)', [deal])
  const receiptOf = async (p: string) =>
    (await t.owner.query<{ id: string }>('SELECT id FROM receipt WHERE participation_id = $1 AND reversed_at IS NULL ORDER BY created_at LIMIT 1', [p])).rows[0]!.id

  it('TC-OPS-03 cash the confirmed allocation uses cannot move in closing, not even a penny; the refusal says how; back in live it moves', async () => {
    const { deal, people } = await pricedClosing(['1000000', '2000000'])
    const [a, b] = people
    await confirmed(deal)
    const rc = await receiptOf(a!.p)
    const move = (amount: bigint) =>
      inject('POST', `/api/review/receipts/${rc}/move`, reviewer, {
        parts: [{ participation_id: b!.p, amount_minor: String(amount) }],
        reason: 'Paid with the wrong reference',
      })
    const refused = await move(1n)
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error).toMatch(/confirmed allocation uses it.*back to live/)
    expect((await snapshots(deal)).map((x) => x.invalidated_at)).toEqual([null])
    const back = await inject('POST', `/api/review/deals/${deal}/return-to-live`, reviewer, { reason: 'The wrong person paid' })
    expect(back.statusCode, back.body).toBe(200)
    expect((await move(1n)).statusCode).toBe(200)
  })

  it('TC-CLS-05 money over D refunded or added keeps the confirmation; a receipt reversed ends it in the same transaction: invested cleared, the page no longer shows it, stage ① again, the leads told what changed, the old result refused, then confirmed again', async () => {
    const { deal, people } = await pricedClosing(['1000000', '2000000'])
    const [a, b] = people
    const { ex, good } = await confirmed(deal)
    // an over-payment arrives after confirming: N above D changes nothing in the snapshot (R-CLS-04)
    await receive(a!.p, '50000')
    expect((await snapshots(deal)).map((s) => s.invalidated_at)).toEqual([null])
    expect(await investedSet(deal)).toBe(2)
    // b's money bounces: N below D, the confirmation ends with the reversal
    const leadMails = (await mailTo(lead.email)).length
    const rev = await inject('POST', `/api/review/receipts/${await receiptOf(b!.p)}/reverse`, reviewer, { reason: 'Bounced' })
    expect(rev.statusCode, rev.body).toBe(200)
    const [s] = await snapshots(deal)
    expect(s!.invalidated_at).not.toBeNull()
    expect(s!.invalidated_why).toMatch(/the money counted for them changed/)
    expect(s!.invalidated_why).not.toMatch(new RegExp(a!.p))
    expect(await investedSet(deal)).toBe(0)
    // the lead sees that it no longer holds and why; the investor's page no longer shows a final amount
    const v = await finalView(deal)
    expect(v).toMatchObject({ confirmed: false, proposal: null, refusal: expect.stringMatching(/no longer holds/), what_changed: s!.invalidated_why })
    expect((await inject('GET', `/api/my/deals/${deal}`, a!.u)).json().investment_records ?? []).toEqual([])
    expect((await tasks(deal)).tasks.map((x: { status: string }) => x.status)).toEqual(['current', 'waiting', 'waiting', 'waiting', 'waiting'])
    // the old result and the old page are refused; nothing is confirmed from that export again
    expect((await importIt(deal, good)).json().error).toMatch(/no longer holds/)
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).json().error).toMatch(/no longer holds/)
    // b cannot go in short in `closing`: the export says so; the money comes again and the deal is confirmed again
    expect((await exportIt(deal)).json().error).toMatch(/can no longer enter the allocation/)
    await receive(b!.p, b!.due)
    await confirmed(deal)
    expect((await snapshots(deal)).map((x) => x.invalidated_at === null)).toEqual([false, true])
    expect(await investedSet(deal)).toBe(2)
    // the leads were told, with what changed (queued with the reversal, sent with the next mail out)
    const told = (await mailTo(lead.email)).slice(leadMails).find((m) => m.subject === 'Closing: the final amounts need confirming again')
    expect(told?.body).toMatch(/the money counted for them changed/)
    expect((await tasks(deal)).tasks.map((x: { status: string }) => x.status)).toEqual(['done', 'current', 'waiting', 'waiting', 'waiting'])
  })

  it('TC-CLS-05 a term with the same amounts changed under the app ends the confirmation; going back to live and cancelling end it in the same transaction, and the old result stays refused', async () => {
    const one = await pricedClosing(['1000000'])
    const { ex, good } = await confirmed(one.deal)
    // any write in the app's transactions is checked, not only the routes this chunk knows: the tax scheme changes, the amounts do not
    await tx(t.app, (c) => c.query("UPDATE participation SET scheme = 'seis' WHERE id = $1", [one.people[0]!.p]))
    expect((await snapshots(one.deal))[0]!.invalidated_why).toMatch(/their tax scheme changed/)
    expect(await investedSet(one.deal)).toBe(0)
    expect((await importIt(one.deal, good)).json().error).toMatch(/no longer holds/)
    expect((await confirmIt(one.deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).json().error).toMatch(/no longer holds/)
    // back to live: the confirmation always ends; the list ends, it does not start again
    const two = await pricedClosing(['1000000'])
    const { ex: twoEx } = await confirmed(two.deal)
    const leadMails = (await mailTo(lead.email)).length
    const back = await inject('POST', `/api/review/deals/${two.deal}/return-to-live`, reviewer, { reason: 'The company asked for more time' })
    expect(back.statusCode, back.body).toBe(200)
    // the move tells the leads itself; no second mail asking them to confirm again
    expect((await mailTo(lead.email)).slice(leadMails).map((m) => m.subject)).not.toContain('Closing: the final amounts need confirming again')
    expect((await snapshots(two.deal))[0]!.invalidated_why).toBe('The deal went back to live.')
    expect(await investedSet(two.deal)).toBe(0)
    expect(await count('SELECT count(*) AS n FROM closing_task_list WHERE deal_id = $1 AND ended_at IS NULL', [two.deal])).toBe(0)
    // closing again later: the result Goten gave for the old export is not taken
    await ask(two.deal)
    expect((await start(two.deal)).statusCode).toBe(200)
    expect((await importIt(two.deal, fakeGoten(twoEx.file))).json().error).toMatch(/no longer holds/)
    // cancelled from closing: the same
    const three = await pricedClosing(['1000000'])
    await confirmed(three.deal)
    const asked = await inject('POST', `/api/review/deals/${three.deal}/cancel-request`, reviewer, {})
    expect(asked.statusCode, asked.body).toBe(200)
    const done = await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer2, {})
    expect(done.statusCode, done.body).toBe(200)
    expect((await snapshots(three.deal))[0]!.invalidated_why).toBe('The deal was cancelled.')
    expect(await investedSet(three.deal)).toBe(0)
  })

  // ---------- refunds after confirming (R-OPS-06, C-FEE-4, §5.7, D5 chunk 4c) ----------

  it('TC-PAY-09 confirming voids the instructions with the urgent mail; the confirmation ended, new ones are issued; confirmed again, voided again', async () => {
    const { deal, people } = await pricedClosing(['1000000', '2000000'])
    const [a, b] = people
    const valid = (p: string) => count('SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL', [p])
    const voidMails = async () => (await mailTo(a!.u.email)).filter((m) => m.subject.startsWith('Do not send money: the final amounts are set')).length
    expect(await valid(a!.p)).toBe(1)
    const before = await voidMails()
    await confirmed(deal)
    expect(await valid(a!.p)).toBe(0)
    expect(await voidMails()).toBe(before + 1)
    // confirmed: no new instruction is issued
    expect((await instructions(a!.u, a!.p)).statusCode).not.toBe(200)
    expect(await valid(a!.p)).toBe(0)
    // b's money bounces: the confirmation ends, and a may be given instructions again
    expect((await inject('POST', `/api/review/receipts/${await receiptOf(b!.p)}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    expect((await instructions(a!.u, a!.p)).statusCode).toBe(200)
    expect(await valid(a!.p)).toBe(1)
    // confirmed again: voided again, with a second urgent mail
    await receive(b!.p, b!.due)
    await confirmed(deal)
    expect(await valid(a!.p)).toBe(0)
    expect(await voidMails()).toBe(before + 2)
  })

  it('TC-CLS-05 a lapse cancels a prepared refund batch and its refunds; owed is worked out as before confirming, never below 0; the sheet is not approved and the deal not settled until confirmed again', async () => {
    const x = await preparedSheet()
    const [a, b] = x.people
    const wire = await wireOf(x.deal)
    // money above D after confirming goes in a batch, which waits for settling
    await receive(a!.p, '30000')
    const newBatch = () => inject('POST', `/api/review/deals/${x.deal}/refund-batches`, reviewer, { lines: [{ participation: a!.p, amount_minor: '30000' }] })
    const batch = await newBatch()
    expect(batch.statusCode, batch.body).toBe(200)
    const id = batch.json().id as string
    // b's money bounces: the confirmation ends, and the batch with it, in the same transaction
    expect((await inject('POST', `/api/review/receipts/${await receiptOf(b!.p)}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    const row = (await t.owner.query('SELECT state, cancelled_by FROM refund_batch WHERE id = $1', [id])).rows[0]
    expect(row).toEqual({ state: 'cancelled', cancelled_by: null })
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE batch_id = $1 AND state <> 'cancelled'", [id])).toBe(0)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'refund_batch.cancelled' AND entity_id = $1", [id])).toBe(1)
    // the list says it ended with the confirmation; a batch a person cancels does not
    const listed = async () => (await inject('GET', `/api/review/deals/${x.deal}/refund-batches`, reviewer)).json().batches as Array<{ id: string; ended_with_confirmation: boolean }>
    expect((await listed()).find((l) => l.id === id)?.ended_with_confirmation).toBe(true)
    // owed as before confirming: a's money above D; b, now short, owes nothing back (never a negative refund)
    const owed = async (p: string) =>
      (await inject('GET', '/api/review/refunds', reviewer)).json().rows.find((r: { participation_id: string }) => r.participation_id === p)
    expect((await owed(a!.p)).refund_due_minor).toBe('30000')
    expect((await owed(b!.p))?.refund_due_minor ?? '0').toBe('0')
    // nothing new is batched, the sheet is not approved and the deal is not settled on the ended figures
    expect((await newBatch()).json().error).toMatch(/not confirmed/)
    expect((await approveSheet(x.sheet)).statusCode).not.toBe(200)
    // a payout recorded now is never refused, but it does not settle the deal: it is an exception (R-CLS-06.1)
    const paid = await payout(x.deal, wire)
    expect(paid.statusCode, paid.body).toBe(200)
    expect(paid.json()).toMatchObject({ state: 'closing', exception: expect.anything() })
    expect(await stateOf(x.deal)).toBe('closing')
    // confirmed again: a new batch can be prepared
    await receive(b!.p, b!.due)
    await confirmed(x.deal)
    const again = await newBatch()
    expect(again.statusCode).toBe(200)
    expect((await inject('POST', `/api/review/refund-batches/${again.json().id}/cancel`, reviewer, {})).statusCode).toBe(200)
    expect((await listed()).map((l) => [l.id, l.ended_with_confirmation])).toEqual([
      [id, true],
      [again.json().id, false],
    ])
  })

  it('TC-FEE-20 the lead\'s final amounts: paid £1,000 above what is due and scaled back to £50,000: the refund from the allocation and the refund due in all', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, allocation_minor: '10000000' } })
    const x = await signedUp(deal, '10000000')
    const due = BigInt((await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    const pay = await inject('POST', `/api/review/participations/${x.p}/receipts`, reviewer, {
      amount_minor: String(due + 100000n),
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(pay.statusCode, pay.body).toBe(200)
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    const ex = (await exportIt(deal)).json()
    const good = fakeGoten(ex.file, { targets: { [x.p]: 5_000_000n } })
    expect((await importIt(deal, good)).json()).toMatchObject({ can_close: true })
    const g = JSON.parse(good).participants.find((p: { id: string }) => p.id === x.p)
    const used = BigInt(g.target) + BigInt(g.own_fee)
    const line = (await inject('GET', `/api/deals/${deal}/final-amounts`, lead)).json().proposal.lines[0]
    // Goten refunds only what min(N, D) did not use; the £1,000 above D is owed back as well (C-FEE-4)
    expect([line.refund_minor, line.refund_due_minor]).toEqual([String(due - used), String(due + 100000n - used)])
  })

  it('TC-FEE-20 / TC-OPS-05 / TC-IO-05 scaled back £200,000 → £100,000: owed and shown once confirmed, approved only from settled as one batch by a second person; the bank file is escaped; settled: no roster or read-back; late money is owed back', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, allocation_minor: '10000000' } })
    const people = []
    for (const payer of ['=HYPERLINK("http://x")', 'Fay Fictional']) {
      const x = await signedUp(deal, '10000000')
      const due = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d
      const r = await inject('POST', `/api/review/participations/${x.p}/receipts`, reviewer, { amount_minor: due, received_on: '2026-11-10', payer_name: payer, payer_account: '12345678' })
      expect(r.statusCode, r.body).toBe(200)
      people.push({ ...x, due: BigInt(due) })
    }
    const [a, b] = people
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    // Goten scales each £100,000 back to £50,000
    const ex = (await exportIt(deal)).json()
    const good = fakeGoten(ex.file, { targets: { [a!.p]: 5_000_000n, [b!.p]: 5_000_000n } })
    expect((await importIt(deal, good)).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).statusCode).toBe(200)
    const used = (p: string) => BigInt(JSON.parse(good).participants.find((g: { id: string }) => g.id === p).target) + BigInt(JSON.parse(good).participants.find((g: { id: string }) => g.id === p).own_fee)
    const owed = (x: typeof a) => x!.due - used(x!.p)
    const refundRow = async (p: string) => (await inject('GET', '/api/review/refunds', reviewer)).json().rows.find((r: { participation_id: string }) => r.participation_id === p)
    // C-FEE-4: the confirmed figure is what is owed back; before settled nothing within D may be approved
    expect(await refundRow(a!.p)).toMatchObject({ refund_due_minor: String(owed(a)), refund_cap_minor: '0', reason: 'after_allocation' })
    // one person's refund on its own: prepared from the figure owed, but its approval is refused until settled
    const single = await inject('POST', `/api/review/participations/${a!.p}/refunds`, reviewer, { amount_minor: String(owed(a)) })
    expect(single.statusCode, single.body).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${single.json().id}/approve`, reviewer2, {})).json().error).toMatch(/Until the deal is settled/)
    expect((await inject('POST', `/api/review/refunds/${single.json().id}/cancel`, reviewer, {})).statusCode).toBe(200)
    const list = async () => (await inject('GET', `/api/review/deals/${deal}/refund-batches`, reviewer)).json()
    const l = await list()
    expect(l).toMatchObject({ confirmed: true, can_approve: false, one_by_one: [] })
    expect(l.lines.map((x: { participation: string; amount_minor: string }) => [x.participation, x.amount_minor])).toEqual([
      [a!.p, String(owed(a))],
      [b!.p, String(owed(b))],
    ])
    // only staff with no stake see or prepare it
    expect((await inject('GET', `/api/review/deals/${deal}/refund-batches`, lead)).statusCode).toBe(403)
    const seen = l.lines.map((x: { participation: string; amount_minor: string }) => ({ participation: x.participation, amount_minor: x.amount_minor }))
    expect((await inject('POST', `/api/review/deals/${deal}/refund-batches`, reviewer, { lines: seen.slice(1) })).json().error).toMatch(/changed since this page was opened/)
    const prep = await inject('POST', `/api/review/deals/${deal}/refund-batches`, reviewer, { lines: seen })
    expect(prep.statusCode, prep.body).toBe(200)
    expect(prep.json().refunds).toBe(2)
    const batch = prep.json().id as string
    expect((await inject('POST', `/api/review/deals/${deal}/refund-batches`, reviewer, { lines: seen })).json().error).toMatch(/already waiting for approval|changed since/)
    // preparing is not money: the confirmation holds
    expect((await snapshots(deal)).map((s) => s.invalidated_at)).toEqual([null])
    // in closing the batch is refused, and so is a single refund of the same money
    expect((await inject('POST', `/api/review/refund-batches/${batch}/approve`, reviewer2, {})).json().error).toMatch(/only once the deal is settled/)
    expect((await inject('GET', `/api/review/refund-batches/${batch}/bank-file`, reviewer)).json().error).toMatch(/Only an approved batch/)
    // settled (chunk 5 records the payout; here the state is set directly)
    await t.owner.query("UPDATE deal SET state = 'settled' WHERE id = $1", [deal])
    // R-OPS-06: a refund in the batch is never approved or, while the batch waits, cancelled on its own (Codex r1 #6)
    const [member] = (await t.owner.query<{ id: string }>('SELECT id FROM refund_payment WHERE batch_id = $1 ORDER BY id LIMIT 1', [batch])).rows
    expect((await inject('POST', `/api/review/refunds/${member!.id}/approve`, reviewer2, {})).json().error).toMatch(/part of a batch: approve or cancel the batch/)
    expect((await inject('POST', `/api/review/refunds/${member!.id}/cancel`, reviewer2, {})).json().error).toMatch(/batch waiting for approval: approve or cancel the batch/)
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE batch_id = $1 AND state = 'prepared'", [batch])).toBe(2)
    // the screen knows, so it offers neither
    expect((await refundRow(a!.p)).refunds).toEqual(expect.arrayContaining([expect.objectContaining({ batch_id: batch, state: 'prepared' })]))
    expect((await list()).can_approve).toBe(true)
    expect((await inject('POST', `/api/review/refund-batches/${batch}/approve`, reviewer, {})).json().error).toMatch(/cannot approve it/)
    const ok = await inject('POST', `/api/review/refund-batches/${batch}/approve`, reviewer2, {})
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toEqual({ ok: true, approved: 2 })
    expect((await inject('POST', `/api/review/refund-batches/${batch}/approve`, reviewer2, {})).json().error).toMatch(/Only a batch waiting/)
    // the bank file: one line each, every text cell escaped as I-09
    const file = (await inject('GET', `/api/review/refund-batches/${batch}/bank-file`, reviewer)).json()
    const rows = csvRows(file.csv)
    expect(rows[0]!.join(',')).toBe('payee_name,payee_account,amount,currency,payment_reference')
    expect(rows.slice(1).map((r) => r[0])).toEqual([`'=HYPERLINK("http://x")`, 'Fay Fictional'])
    expect(rows[1]!.slice(2, 4)).toEqual([plainMoney(owed(a)), 'GBP'])
    // marked sent and recorded one by one: nothing more owed, the invested amount and the confirmation unchanged
    const [ra] = (await t.owner.query<{ id: string }>('SELECT id FROM refund_payment WHERE batch_id = $1 AND participation_id = $2', [batch, a!.p])).rows
    expect((await inject('POST', `/api/review/refunds/${ra!.id}/sent`, reviewer, {})).statusCode).toBe(200)
    // the bank file again after one transfer is marked sent: only what is still to be paid (R-OPS-05: sent money has gone)
    const left = (await inject('GET', `/api/review/refund-batches/${batch}/bank-file`, reviewer)).json()
    expect(left.refunds).toBe(1)
    expect(csvRows(left.csv).slice(1).map((r) => r[0])).toEqual(['Fay Fictional'])
    const rec = await inject('POST', `/api/review/participations/${a!.p}/refund-records`, reviewer, { submission_id: randomUUID(), refund_id: ra!.id, actual_minor: String(owed(a)), sent_on: '2026-12-01' })
    expect(rec.statusCode, rec.body).toBe(200)
    expect(rec.json()).toMatchObject({ exceptions: [], refund_due_minor: '0' })
    const investedA = JSON.parse(good).participants.find((g: { id: string }) => g.id === a!.p).invested
    expect((await t.owner.query('SELECT invested_minor::text AS i FROM participation WHERE id = $1', [a!.p])).rows[0].i).toBe(investedA)
    expect((await snapshots(deal)).map((s) => s.invalidated_at)).toEqual([null])
    // §5.7 after settled: no roster and no read-back; nothing is clawed back from Goten
    expect((await inject('GET', `/api/review/deals/${deal}/roster`, reviewer)).json().error).toMatch(/settled, Bulma is the only ledger/)
    expect((await inject('POST', `/api/review/deals/${deal}/ledger-imports`, reviewer, { ledger_name: 'Main', csv: 'x' })).json().error).toMatch(/settled, Bulma is the only ledger/)
    // late money is recorded in Bulma and owed back in full; b, whose refund is still out, is named instead of batched
    await receive(a!.p, '25000')
    await receive(b!.p, '10000')
    expect(await refundRow(a!.p)).toMatchObject({ refund_due_minor: '25000', refund_cap_minor: '25000', reason: 'after_allocation' })
    const late = await list()
    expect(late.lines.map((x: { participation: string; amount_minor: string }) => [x.participation, x.amount_minor])).toEqual([[a!.p, '25000']])
    expect(late.one_by_one).toEqual([expect.objectContaining({ participation: b!.p, why: expect.stringMatching(/already in progress/) })])
    expect(late.batches.map((x: { state: string }) => x.state)).toEqual(['approved'])
  })

  it('TC-OPS-05 a batch is cancelled whole before approval; a refund cancelled from an approved batch leaves the bank file; nothing is batched before confirming; a stake refuses; approval is all or none', async () => {
    const { deal, people } = await pricedClosing(['1000000'])
    const [a] = people
    // nobody is owed anything as a batch before confirming, or when nothing is left over
    expect((await inject('GET', `/api/review/deals/${deal}/refund-batches`, reviewer)).json()).toMatchObject({ confirmed: false, lines: [] })
    await confirmed(deal)
    expect((await inject('POST', `/api/review/deals/${deal}/refund-batches`, reviewer, { lines: [{ participation: a!.p, amount_minor: '1' }] })).json().error).toMatch(/Nobody is owed/)
    // money above D after confirming is owed back; it goes in the batch
    await receive(a!.p, '30000')
    const seen = [{ participation: a!.p, amount_minor: '30000' }]
    const batch = (await inject('POST', `/api/review/deals/${deal}/refund-batches`, reviewer, { lines: seen })).json().id as string
    expect((await inject('POST', `/api/review/refund-batches/${batch}/cancel`, reviewer2, {})).json()).toEqual({ ok: true })
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE batch_id = $1 AND state = 'cancelled'", [batch])).toBe(1)
    expect((await inject('POST', `/api/review/refund-batches/${batch}/approve`, reviewer2, {})).json().error).toMatch(/Only a batch waiting/)
    // a new batch may be prepared after the old one is cancelled
    const again = (await inject('POST', `/api/review/deals/${deal}/refund-batches`, reviewer, { lines: seen })).json().id as string
    await t.owner.query("UPDATE deal SET state = 'settled' WHERE id = $1", [deal])
    expect((await inject('POST', `/api/review/refund-batches/${again}/approve`, reviewer2, {})).json()).toEqual({ ok: true, approved: 1 })
    const [r] = (await t.owner.query<{ id: string }>('SELECT id FROM refund_payment WHERE batch_id = $1', [again])).rows
    expect((await inject('POST', `/api/review/refunds/${r!.id}/cancel`, reviewer, {})).statusCode).toBe(200)
    expect((await inject('GET', `/api/review/refund-batches/${again}/bank-file`, reviewer)).json().error).toMatch(/Nothing in this batch is left to pay/)
    expect((await inject('POST', `/api/review/refund-batches/${again}/cancel`, reviewer, {})).json().error).toMatch(/Only a batch waiting/)
    // R-OPS-05: staff who work on the deal see and change none of it
    const staked = await staff(unique('staked'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, staked.id])
    expect((await inject('GET', `/api/review/deals/${deal}/refund-batches`, staked)).json().error).toMatch(/deal you lead, work on/)
    expect((await inject('GET', `/api/review/refund-batches/${again}/bank-file`, staked)).json().error).toMatch(/deal you lead, work on/)
    // the money changes between preparing and approving: the whole batch is refused, naming whom, and nothing is approved
    // (the £300 whose refund was cancelled is still owed, so £700 in all)
    await receive(a!.p, '40000')
    const prepared = await inject('POST', `/api/review/deals/${deal}/refund-batches`, reviewer, { lines: [{ participation: a!.p, amount_minor: '70000' }] })
    expect(prepared.statusCode, prepared.body).toBe(200)
    const third = prepared.json().id as string
    expect((await inject('POST', `/api/review/refund-batches/${third}/approve`, staked, {})).json().error).toMatch(/deal you lead, work on/)
    const late = (await t.owner.query<{ id: string }>('SELECT id FROM receipt WHERE participation_id = $1 AND amount_minor = 40000', [a!.p])).rows[0]!.id
    expect((await inject('POST', `/api/review/receipts/${late}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    const no = (await inject('POST', `/api/review/refund-batches/${third}/approve`, reviewer2, {})).json().error
    const ref = (await t.owner.query<{ r: string }>('SELECT reference AS r FROM participation WHERE id = $1', [a!.p])).rows[0]!.r
    expect(no).toMatch(new RegExp(`^${ref}: The refund is more than the amount due back`))
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE batch_id = $1 AND state = 'prepared'", [third])).toBe(1)
  })

  it('TC-ENT-04 / TC-CLS-05 one entity, one deal settled and one confirmed in closing: the change sends only the open one to identity review and ends its confirmation; resolved and signed again, it is confirmed again', async () => {
    // deal A: signed and paid, then settled
    const settled = await liveDeal(lead, PRICED)
    const x = await signedUp(settled, '1000000')
    await receive(x.p, '1000000')
    await t.owner.query("UPDATE deal SET state = 'settled' WHERE id = $1", [settled])
    // deal B: the same person and entity, confirmed in closing
    const deal = await liveDeal(lead, PRICED)
    const link = (await links(deal)).find((l) => l.is_default && l.carry_bps === 2000)!.id
    expect((await inject('POST', '/api/invite/accept', x.u, {}, await open(tokenOf(await urlOf(deal, link))))).json().results[0].result).toBe('invited')
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    expect((await sign(x.u, p)).statusCode).toBe(200)
    expect((await instructions(x.u, p)).statusCode).toBe(200)
    await receive(p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [p])).rows[0]!.d)
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    await confirmed(deal)
    // the investor changes the entity's address
    const r = await inject('PUT', `/api/entities/${x.entity}`, x.u, {
      fields: { full_name: 'Fay Fictional', address: '2 New Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
      parties: [],
    })
    expect(r.statusCode, r.body).toBe(200)
    const review = async (id: string) => (await t.owner.query('SELECT identity_review, entity_version FROM participation WHERE id = $1', [id])).rows[0]
    // R-ENT-03: only the open deal goes to review; the settled one keeps the version it settled on
    expect(await review(x.p)).toEqual({ identity_review: 'none', entity_version: 1 })
    expect((await review(p)).identity_review).toBe('pending')
    expect((await snapshots(settled)).length).toBe(0)
    expect((await snapshots(deal))[0]!.invalidated_why).toMatch(/their identity review changed/)
    expect(await investedSet(deal)).toBe(0)
    // blocked until it is resolved: nothing can be exported for them
    expect((await exportIt(deal)).json().error).toMatch(/identity is being reviewed/)
    await passKyc(x.entity)
    const same = await inject('POST', `/api/review/participations/${p}/identity`, reviewer, { decision: 'same_entity', reason: 'Moved house, same person' })
    expect(same.statusCode, same.body).toBe(200)
    expect((await exportIt(deal)).json().error).toMatch(/have not signed/)
    expect((await sign(x.u, p)).statusCode).toBe(200)
    await confirmed(deal)
    expect((await snapshots(deal)).map((s) => s.invalidated_at === null)).toEqual([false, true])
  })

  // ---------- the release sheet (R-CLS-06, D5 chunk 5a) ----------

  const sheetView = async (deal: string, who: Client = reviewer) => (await inject('GET', `/api/review/deals/${deal}/release-sheet`, who)).json()
  const prepareSheet = (deal: string, b: object, who: Client = reviewer) => inject('POST', `/api/review/deals/${deal}/release-sheet`, who, b)
  const approveSheet = (id: string, who: Client = reviewer2) => inject('POST', `/api/review/release-sheets/${id}/approve`, who, {})
  const seenOn = (v: { draft: { snapshot_hash: string; bank_version: number; amount_minor: string } }) => ({
    snapshot_hash: v.draft.snapshot_hash,
    bank_version: v.draft.bank_version,
    amount_minor: v.draft.amount_minor,
  })
  const sheetRow = async (id: string) =>
    (
      await t.owner.query<{ void_reason: string | null; no_wire_note: string | null; no_wire_by: string | null; approved_by: string | null }>(
        'SELECT void_reason, no_wire_note, no_wire_by, approved_by FROM release_sheet WHERE id = $1',
        [id],
      )
    ).rows[0]!
  const VOIDED_URGENT = 'Urgent: do not pay the company on the voided release sheet'
  /** Confirmed, the company's account checked, stages ② and ③ ended: the closing waits at the payout stage. */
  async function atPayout(amounts = ['1000000', '2000000'], o: { invitee?: boolean } = {}) {
    const { deal, people, invitee } = await pricedClosing(amounts, o)
    const { good } = await confirmed(deal)
    expect((await giveBank(deal, ACCOUNT)).statusCode).toBe(200)
    const version = (await t.owner.query<{ v: number }>("SELECT max(version) AS v FROM investee_bank_account WHERE deal_id = $1", [deal])).rows[0]!.v
    expect((await decideBank(deal, version, { decision: 'verify', note: 'Called the company on the number in its filings.' })).statusCode).toBe(200)
    expect((await advance(deal, 'company_papers')).statusCode).toBe(200)
    expect((await advance(deal, 'signing')).statusCode).toBe(200)
    return { deal, people, good, invitee }
  }
  async function preparedSheet(amounts?: string[], o: { invitee?: boolean } = {}) {
    const x = await atPayout(amounts, o)
    const p = await prepareSheet(x.deal, seenOn(await sheetView(x.deal)))
    expect(p.statusCode, p.body).toBe(200)
    return { ...x, sheet: p.json().id as string }
  }
  async function approvedSheet(amounts?: string[], o: { invitee?: boolean } = {}) {
    const x = await preparedSheet(amounts, o)
    const a = await approveSheet(x.sheet)
    expect(a.statusCode, a.body).toBe(200)
    return x
  }

  it('TC-CLS-08 the system makes the sheet at the payout stage (payee, checked account version, amount and currency, snapshot hash, deal name, who confirmed and when, unpaired hand receipts); one reviewer prepares, another with no stake approves and R-CLS-01 is checked again', async () => {
    const { deal, people } = await pricedClosing(['1000000', '2000000'])
    const { good } = await confirmed(deal)
    expect((await sheetView(deal)).prepare_refusal).toMatch(/payout stage/)
    expect((await giveBank(deal, ACCOUNT)).statusCode).toBe(200)
    expect((await decideBank(deal, 1, { decision: 'verify', note: 'Called the company on the number in its filings.' })).statusCode).toBe(200)
    expect((await advance(deal, 'company_papers')).statusCode).toBe(200)
    expect((await advance(deal, 'signing')).statusCode).toBe(200)
    const v = await sheetView(deal)
    expect(v.prepare_refusal).toBeNull()
    const wire = JSON.parse(good).totals.wire as string
    const snap = (
      await t.owner.query<{ id: string; inputs_sha256: string; confirmed_at: Date }>(
        'SELECT id, inputs_sha256, confirmed_at FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL',
        [deal],
      )
    ).rows[0]!
    expect(v.draft).toMatchObject({
      snapshot_id: snap.id,
      snapshot_hash: snap.inputs_sha256,
      bank_version: 1,
      payee: 'Seedling Ltd',
      account_fields: ACCOUNT.account_fields,
      amount_minor: wire,
      currency: 'GBP',
      confirmed_by: lead.id,
      confirmed_at: snap.confirmed_at.toISOString(),
    })
    expect(v.draft.deal_name.length).toBeGreaterThan(0)
    // both receipts were recorded by hand and no import paired them: shown as a hint, never a block
    expect(v.unpaired_manual_now).toBe(2)
    // staff with no stake only
    expect((await inject('GET', `/api/review/deals/${deal}/release-sheet`, lead)).statusCode).toBe(403)
    const staked = await staff(unique('staked'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, staked.id])
    expect((await prepareSheet(deal, seenOn(v), staked)).json().error).toMatch(/deal you lead, work on/)
    // the page must show what is there now
    expect((await prepareSheet(deal, { ...seenOn(v), amount_minor: String(BigInt(wire) + 1n) })).json().error).toMatch(/out of date/)
    expect((await prepareSheet(deal, { ...seenOn(v), bank_version: 2 })).json().error).toMatch(/out of date/)
    expect((await prepareSheet(deal, { ...seenOn(v), snapshot_hash: `sha256:${'0'.repeat(64)}` })).json().error).toMatch(/out of date/)
    const p = await prepareSheet(deal, seenOn(v))
    expect(p.statusCode, p.body).toBe(200)
    const id = p.json().id as string
    expect((await prepareSheet(deal, seenOn(v))).json().error).toMatch(/already has a release sheet/)
    // R-OPS-02: it waits for a second person on the to-do list
    const waiting = async () =>
      ((await inject('GET', '/api/ops/work', reviewer2)).json().items as Array<{ key: string }>).some((i) => i.key === `release_sheet:${id}`)
    expect(await waiting()).toBe(true)
    // the preparer and anyone with a stake cannot approve
    expect((await approveSheet(id, reviewer)).json().error).toMatch(/other than the person who prepared/)
    expect((await approveSheet(id, staked)).json().error).toMatch(/deal you lead, work on/)
    // R-CLS-01 again at approval: the controllers' checks have run out
    await t.owner.query("UPDATE investee_controller SET expires_on = '2026-11-09' WHERE investee_id = (SELECT id FROM investee WHERE deal_id = $1)", [deal])
    expect((await sheetView(deal, reviewer2)).approve_refusal).toMatch(/control the company/)
    expect((await approveSheet(id)).json().error).toMatch(/control the company/)
    await t.owner.query("UPDATE investee_controller SET expires_on = '2099-12-31' WHERE investee_id = (SELECT id FROM investee WHERE deal_id = $1)", [deal])
    // R-CLS-01.2 again: someone in the allocation whose investor statement has run out (a fact that does not end the confirmation)
    const until = (await t.owner.query<{ e: Date }>('SELECT max(expires_at) AS e FROM eligibility_statement WHERE user_id = $1', [people[0]!.u.id])).rows[0]!.e
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [people[0]!.u.id, clock.toISOString()])
    expect((await approveSheet(id)).json().error).toMatch(/can no longer enter/)
    await t.owner.query('UPDATE eligibility_statement SET expires_at = $2 WHERE user_id = $1', [people[0]!.u.id, until])
    expect((await snapshots(deal)).map((s) => s.invalidated_at)).toEqual([null])
    expect((await sheetView(deal, reviewer2)).approve_refusal).toBeNull()
    const ok = await approveSheet(id)
    expect(ok.statusCode, ok.body).toBe(200)
    expect((await mailTo(reviewer.email)).some((m) => m.subject === 'A release sheet you prepared is approved')).toBe(true)
    expect((await sheetView(deal)).sheet).toMatchObject({ id, status: 'approved', prepared_by: reviewer.id, approved_by: reviewer2.id, amount_minor: wire, unpaired_manual_when_prepared: 2 })
    expect((await approveSheet(id)).json().error).toMatch(/already approved/)
    expect(await waiting()).toBe(false)
    // a sheet only moves forward
    await expect(t.owner.query('UPDATE release_sheet SET amount_minor = 1 WHERE id = $1', [id])).rejects.toThrow(/only moves forward/)
    await expect(t.owner.query('UPDATE release_sheet SET approved_by = NULL, approved_at = NULL WHERE id = $1', [id])).rejects.toThrow(/only moves forward/)
  })

  it('TC-CLS-08 / TC-CMP-06 after approval a receipt reversed, a new company account or a compliance hold voids the sheet with an urgent mail to both; money above D refunded keeps the sheet and the confirmation; a held deal gets no new sheet', async () => {
    // money above D comes in and goes back: neither the confirmation nor the sheet ends
    const a = await approvedSheet()
    const x = a.people[0]!
    await receive(x.p, '50000')
    const rf = await inject('POST', `/api/review/participations/${x.p}/refunds`, reviewer, { amount_minor: '50000' })
    expect(rf.statusCode, rf.body).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${rf.json().id}/approve`, reviewer2, {})).statusCode).toBe(200)
    expect((await sheetView(a.deal)).sheet).toMatchObject({ id: a.sheet, status: 'approved' })
    expect((await snapshots(a.deal)).map((s) => s.invalidated_at)).toEqual([null])
    // a receipt reversed: the confirmation ends and the sheet with it, in the same transaction
    const urgentBefore = (await mailTo(reviewer2.email)).filter((m) => m.subject === VOIDED_URGENT).length
    expect((await mailTo(reviewer.email)).filter((m) => m.subject === VOIDED_URGENT).length).toBe(urgentBefore)
    const rev = await inject('POST', `/api/review/receipts/${await receiptOf(a.people[1]!.p)}/reverse`, reviewer, { reason: 'Bounced' })
    expect(rev.statusCode, rev.body).toBe(200)
    expect((await sheetRow(a.sheet)).void_reason).toBe('The confirmation of the final amounts no longer holds.')
    expect((await sheetView(a.deal)).sheet).toBeNull()
    // the lead gives a new account for the company: voided; no new sheet until it is checked
    const b = await approvedSheet()
    // the urgent mail was queued with the reversal and went out with the next mail (the approval above)
    for (const who of [reviewer, reviewer2]) {
      const m = (await mailTo(who.email)).filter((x) => x.subject === VOIDED_URGENT)
      expect(m.length, who.email).toBe(urgentBefore + 1)
      expect(m.at(-1)!.body).toMatch(/no longer holds\. Do not pay the company/)
    }
    // TC-NTF-04: queued as the urgent notice R-CLS-06 asks for, so a failure comes first on the admin's list
    const kinds = (await t.owner.query<{ audience: string }>('SELECT DISTINCT audience FROM notification_outbox WHERE subject = $1', [VOIDED_URGENT])).rows
    expect(kinds).toEqual([{ audience: 'urgent' }])
    // a signer whose account was disabled since may still hold the sheet: told too
    await t.owner.query('UPDATE user_account SET disabled_at = now() WHERE id = $1', [reviewer2.id])
    const told = () => count('SELECT count(*) AS n FROM notification_outbox WHERE subject = $1 AND user_id = $2', [VOIDED_URGENT, reviewer2.id])
    const toldBefore = await told()
    // the same once the instance has switched: this sheet was prepared after that
    await t.owner.query(
      "UPDATE instance_profile SET mode = 'real', real_since = (SELECT prepared_at - interval '1 second' FROM release_sheet WHERE id = $2), regulatory_status = 'authorised_firm', accountable_person = 'A Person', accountable_confirmed_on = '2026-11-10', approved_by = $1",
      [admin.id, b.sheet],
    )
    try {
      expect((await giveBank(b.deal, { holder: 'SEEDLING LTD', account_fields: { iban: 'GB00TEST00000000000000' } })).statusCode).toBe(200)
    } finally {
      await t.owner.query("UPDATE instance_profile SET mode = 'sandbox', real_since = NULL, regulatory_status = NULL, accountable_person = NULL, accountable_confirmed_on = NULL, approved_by = NULL")
    }
    const sent = (await t.owner.query<{ mode: string; audience: string; user_id: string }>('SELECT mode, audience, user_id FROM notification_outbox WHERE subject = $1 AND deal_id = $2', [VOIDED_URGENT, b.deal])).rows
    expect(sent.map((m) => m.user_id).sort()).toEqual([reviewer.id, reviewer2.id].sort())
    expect(sent.every((m) => m.mode === 'real' && m.audience === 'urgent')).toBe(true)
    expect((await sheetRow(b.sheet)).void_reason).toBe('The lead gave a new bank account for the company.')
    expect(await told()).toBe(toldBefore + 1)
    await t.owner.query('UPDATE user_account SET disabled_at = NULL WHERE id = $1', [reviewer2.id])
    expect((await sheetView(b.deal)).prepare_refusal).toMatch(/bank account must be checked/)
    // a compliance hold on the deal: voided; nothing new while it is in force
    const c = await approvedSheet()
    // R-OP-01: a sheet prepared before the switch to the real mode is voided like any other, and its signers get no mail about it
    // in the real mode, switched after the sheet was prepared and before it is voided: only the time it was prepared keeps it quiet
    const urgentMail = () => count('SELECT count(*) AS n FROM notification_outbox WHERE subject = $1 AND deal_id = $2', [VOIDED_URGENT, c.deal])
    await t.owner.query(
      "UPDATE instance_profile SET mode = 'real', real_since = clock_timestamp(), regulatory_status = 'authorised_firm', accountable_person = 'A Person', accountable_confirmed_on = '2026-11-10', approved_by = $1",
      [admin.id],
    )
    try {
      expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: c.deal, reason: 'Checking the company.' })).statusCode).toBe(200)
    } finally {
      await t.owner.query("UPDATE instance_profile SET mode = 'sandbox', real_since = NULL, regulatory_status = NULL, accountable_person = NULL, accountable_confirmed_on = NULL, approved_by = NULL")
    }
    expect(await urgentMail()).toBe(0)
    expect((await sheetRow(c.sheet)).void_reason).toBe('A compliance hold now covers the deal.')
    expect((await sheetView(c.deal)).prepare_refusal).toMatch(/compliance hold/)
    // a hold on the lead reaches each of their deals; a sheet only prepared tells its preparer, not urgently
    const d = await preparedSheet(['1000000'])
    const quietBefore = (await mailTo(reviewer.email)).filter((m) => m.subject === 'A release sheet you prepared was voided').length
    // every sheet of this lead's deals only prepared so far is voided by it (earlier tests may have left some)
    const prepared = await count('SELECT count(*) AS n FROM release_sheet s JOIN deal d ON d.id = s.deal_id WHERE d.lead_user = $1 AND s.voided_at IS NULL AND s.approved_by IS NULL', [lead.id])
    expect(prepared).toBeGreaterThanOrEqual(1)
    expect((await inject('POST', '/api/holds', reviewer, { level: 'lead', target_id: lead.id, reason: 'Checking the lead.' })).statusCode).toBe(200)
    expect((await sheetRow(d.sheet)).void_reason).toBe('A compliance hold now covers the deal.')
    expect((await mailTo(reviewer.email)).filter((m) => m.subject === 'A release sheet you prepared was voided').length).toBe(quietBefore + prepared)
    // TC-NTF-04: a sheet voided before anyone approved it is an ordinary notice
    expect((await t.owner.query("SELECT DISTINCT audience FROM notification_outbox WHERE subject = 'A release sheet you prepared was voided'")).rows).toEqual([{ audience: 'account' }])
    expect(await count('SELECT count(*) AS n FROM release_sheet s JOIN deal d ON d.id = s.deal_id WHERE d.lead_user = $1 AND s.voided_at IS NULL', [lead.id])).toBe(0)
    // the holds end (another person), so the rest of the suite is not held; ending one does not bring the sheet back
    const holds = (await inject('GET', '/api/holds', reviewer)).json().holds as Array<{ id: string; target_id: string | null; released_at: string | null }>
    for (const h of holds.filter((h) => !h.released_at && (h.target_id === lead.id || h.target_id === c.deal)))
      expect((await inject('POST', `/api/holds/${h.id}/release`, reviewer2, {})).statusCode).toBe(200)
    expect((await sheetView(d.deal)).sheet).toBeNull()
    expect((await sheetView(d.deal)).prepare_refusal).toBeNull()
  })

  it('TC-CLS-08 / TC-CLS-05 an over-payment refunded and recorded, and an excluded person refunded and recorded: the sheet and the confirmation both hold', async () => {
    const { deal, people } = await pricedClosing(['1000000', '2000000', '1000000'])
    const [a, , c] = people
    // Goten leaves c out: excluded on confirming, with the money held owed back
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { leaveOut: [c!.p] }))).json()).toMatchObject({ can_close: true })
    expect((await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })).json()).toMatchObject({ confirmed: true, excluded: 1 })
    expect((await giveBank(deal, ACCOUNT)).statusCode).toBe(200)
    const version = (await t.owner.query<{ v: number }>('SELECT max(version) AS v FROM investee_bank_account WHERE deal_id = $1', [deal])).rows[0]!.v
    expect((await decideBank(deal, version, { decision: 'verify', note: 'Called the company on the number in its filings.' })).statusCode).toBe(200)
    expect((await advance(deal, 'company_papers')).statusCode).toBe(200)
    expect((await advance(deal, 'signing')).statusCode).toBe(200)
    const prepared = await prepareSheet(deal, seenOn(await sheetView(deal)))
    expect(prepared.statusCode, prepared.body).toBe(200)
    const sheet = prepared.json().id as string
    expect((await approveSheet(sheet)).statusCode).toBe(200)
    /** Prepared, approved by a second person and recorded as sent. */
    async function refundAndRecord(p: string, amount: string) {
      const r = await inject('POST', `/api/review/participations/${p}/refunds`, reviewer, { amount_minor: amount })
      expect(r.statusCode, r.body).toBe(200)
      expect((await inject('POST', `/api/review/refunds/${r.json().id}/approve`, reviewer2, {})).statusCode).toBe(200)
      const rec = await inject('POST', `/api/review/participations/${p}/refund-records`, reviewer, { submission_id: randomUUID(),
        actual_minor: amount,
        sent_on: '2026-11-11',
        refund_id: r.json().id,
      })
      expect(rec.statusCode, rec.body).toBe(200)
    }
    await receive(a!.p, '50000')
    await refundAndRecord(a!.p, '50000')
    await refundAndRecord(c!.p, c!.due)
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE participation_id = ANY($1) AND state = 'recorded'", [[a!.p, c!.p]])).toBe(2)
    expect((await sheetView(deal)).sheet).toMatchObject({ id: sheet, status: 'approved' })
    expect((await snapshots(deal)).map((s) => s.invalidated_at)).toEqual([null])
  })

  it('TC-CLS-08 with a sheet not voided, going back to live or cancelling needs the word that the money was not sent; given, the sheet is voided in the same step and the note kept', async () => {
    const a = await approvedSheet(['1000000'])
    const back = (b: object) => inject('POST', `/api/review/deals/${a.deal}/return-to-live`, reviewer, { reason: 'The company asked for more time', ...b })
    expect((await back({})).json().error).toMatch(/money was not sent/)
    expect(await stateOf(a.deal)).toBe('closing')
    const ok = await back({ money_not_sent: 'Checked with the bank: nothing went out.' })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(await sheetRow(a.sheet)).toMatchObject({ void_reason: 'The deal was sent back to live.', no_wire_note: 'Checked with the bank: nothing went out.', no_wire_by: reviewer.id })
    // a sheet only prepared counts too
    const b = await preparedSheet(['1000000'])
    const asked = await inject('POST', `/api/review/deals/${b.deal}/cancel-request`, reviewer, {})
    expect(asked.statusCode, asked.body).toBe(200)
    const confirm = (body: object) => inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer2, body)
    expect((await confirm({})).json().error).toMatch(/money was not sent/)
    expect(await stateOf(b.deal)).toBe('closing')
    const done = await confirm({ money_not_sent: 'Nothing was paid to the company.' })
    expect(done.statusCode, done.body).toBe(200)
    expect(await stateOf(b.deal)).toBe('cancelled')
    expect(await sheetRow(b.sheet)).toMatchObject({ void_reason: 'The deal was cancelled.', no_wire_note: 'Nothing was paid to the company.', no_wire_by: reviewer2.id, approved_by: null })
  })

  // ---------- recording the payout and the payout exception (R-CLS-06.1, §5.1, D5 chunk 5b) ----------

  const payout = (deal: string, amount: string, who: Client = reviewer, b: object = {}) =>
    inject('POST', `/api/review/deals/${deal}/payout`, who, { paid_on: '2026-11-10', amount_minor: amount, evidence: 'Bank confirmation PAY-1', submission_id: randomUUID(), ...b })
  /** Accepts what is still out now, as the page shows it (Codex r2 M1); `seen` sends another figure. Nothing open sends '1'. */
  const acceptIt = async (deal: string, who: Client = reviewer2, reason = 'The difference was the bank charge, agreed with the lead.', seen?: string) => {
    const out = (await stillOutOn(deal)).reduce((a, p) => a + BigInt(p.out), 0n)
    return inject('POST', `/api/review/deals/${deal}/payout-exception/accept`, who, { reason, still_out_minor: seen ?? String(out || 1n) })
  }
  const RETURN = { reason: 'Paid in error.', returned_on: '2026-11-10', evidence: 'Statement line RET-1' }
  /** What is still out on each open payout, in recording order (Codex r1 #11). */
  const stillOutOn = async (deal: string) =>
    (
      await t.owner.query<{ id: string; out: string }>(
        `SELECT d.id, (d.amount_minor - coalesce((SELECT sum(r.amount_minor) FROM payout_return r WHERE r.disbursement_id = d.id), 0))::text AS out
           FROM disbursement d WHERE d.deal_id = $1 AND d.exception = 'open' ORDER BY d.recorded_at, d.id`,
        [deal],
      )
    ).rows
  const returnOne = (deal: string, payout: string, amount: string, who: Client = reviewer2, b: object = {}) =>
    inject('POST', `/api/review/deals/${deal}/payout-exception/returned`, who, { ...RETURN, payout, amount_minor: amount, submission_id: randomUUID(), ...b })
  /** All of every open payout came back, one record each; the last reply (or the refusal). */
  const returnedIt = async (deal: string, who: Client = reviewer2, b: object = {}) => {
    const open = await stillOutOn(deal)
    if (!open.length) return returnOne(deal, randomUUID(), '1', who, b)
    let last = await returnOne(deal, open[0]!.id, open[0]!.out, who, b)
    for (const p of open.slice(1)) if (last.statusCode === 200) last = await returnOne(deal, p.id, p.out, who, b)
    return last
  }
  const wireOf = async (deal: string) =>
    (await t.owner.query<{ w: string }>("SELECT allocation->'totals'->>'wire_minor' AS w FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL", [deal])).rows[0]!.w
  const stages = async (deal: string) =>
    (
      await t.owner.query<{ stage: string; entered: boolean; done: boolean }>(
        `SELECT t.stage, t.entered_at IS NOT NULL AS entered, t.done_at IS NOT NULL AS done FROM closing_task t JOIN closing_task_list l ON l.id = t.list_id
          WHERE l.deal_id = $1 AND l.ended_at IS NULL ORDER BY t.position`,
        [deal],
      )
    ).rows
  const workKeys = async () => ((await inject('GET', '/api/ops/work', reviewer2)).json().items as Array<{ key: string; assignee: { id: string } | null }>)
  const payoutRows = async (deal: string) => (await inject('GET', `/api/review/deals/${deal}/payouts`, reviewer2)).json()

  it('TC-CLS-08 / TC-CLS-09 / TC-OPS-05 amounts and dates in the wrong shape on the sheet, the payout and the refund batch are refused whole; nothing is kept', async () => {
    const x = await atPayout(['1000000'])
    const seen = seenOn(await sheetView(x.deal))
    // whole minor units only, written plainly: no sign, no leading zero, no decimals, exponent, spaces or hex, nothing past 18 digits
    const BAD: unknown[] = ['0', '-1', '01', '1.5', '1e5', '', ' 1', '1 ', '+1', '0x10', '1000000000000000000', 1, null]
    for (const amount_minor of BAD) {
      expect((await prepareSheet(x.deal, { ...seen, amount_minor })).statusCode, `sheet ${String(amount_minor)}`).toBe(400)
      expect((await payout(x.deal, amount_minor as string)).statusCode, `payout ${String(amount_minor)}`).toBe(400)
    }
    for (const paid_on of ['', '2026-1-10', '10/11/2026', '2026-11-10T00:00'])
      expect((await payout(x.deal, seen.amount_minor, reviewer, { paid_on })).statusCode, `paid_on ${paid_on}`).toBe(400)
    // a refund line is at most 12 digits
    for (const amount_minor of ['0', '01', '-1', '1.5', '1e5', '1234567890123', ''])
      expect(
        (await inject('POST', `/api/review/deals/${x.deal}/refund-batches`, reviewer, { lines: [{ participation: x.people[0]!.p, amount_minor }] })).statusCode,
        `batch ${amount_minor}`,
      ).toBe(400)
    for (const returned_on of ['', '2026-1-10', '10/11/2026'])
      expect(
        (await returnOne(x.deal, randomUUID(), '1', reviewer2, { returned_on })).statusCode,
        `returned_on ${returned_on}`,
      ).toBe(400)
    const kept = async (table: string) => count(`SELECT count(*) AS n FROM ${table} WHERE deal_id = $1`, [x.deal])
    expect([await kept('release_sheet'), await kept('disbursement'), await kept('refund_batch')]).toEqual([0, 0, 0])
    // the same sheet, written plainly, is taken
    expect((await prepareSheet(x.deal, seen)).statusCode).toBe(200)
  })

  it('TC-CLS-09 an approved sheet, the same amount and R-CLS-01 / R-CLS-01.2 passing again settle the deal: stage ④ ends, ⑤ starts; no cancel or return; the confirmation no longer lapses; a second payout is refused as a correction', async () => {
    const a = await approvedSheet()
    const wire = await wireOf(a.deal)
    // hostile input: nothing is recorded
    expect((await payout(a.deal, '0')).statusCode).toBe(400)
    expect((await payout(a.deal, wire, reviewer, { paid_on: '2026-02-30' })).json().error).toMatch(/day the money was paid/)
    expect((await payout(a.deal, wire, reviewer, { paid_on: '2026-13-01' })).json().error).toMatch(/day the money was paid/)
    expect((await payout(a.deal, wire, reviewer, { paid_on: '2099-01-01' })).json().error).toMatch(/cannot be in the future/)
    expect((await payout(a.deal, wire, reviewer, { evidence: ' ' })).statusCode).toBe(400)
    expect((await payout(a.deal, wire, lead)).statusCode).toBe(403)
    expect(await count('SELECT count(*) AS n FROM disbursement WHERE deal_id = $1', [a.deal])).toBe(0)
    const r = await payout(a.deal, wire)
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ state: 'settled', exception: null })
    expect(await stateOf(a.deal)).toBe('settled')
    expect((await stages(a.deal)).map((x) => [x.stage, x.done])).toEqual([
      ['amounts', true],
      ['company_papers', true],
      ['signing', true],
      ['payout', true],
      ['documents', false],
    ])
    expect((await stages(a.deal)).at(-1)!.entered).toBe(true)
    expect((await mailTo(lead.email)).some((m) => m.subject === 'Your deal is settled')).toBe(true)
    expect((await payoutRows(a.deal)).payouts).toEqual([expect.objectContaining({ exception: 'none', exception_reasons: [], amount_minor: wire, recorded_by: reviewer.id })])
    // §5.1: no way back once the money is with the company
    expect((await inject('POST', `/api/review/deals/${a.deal}/return-to-live`, reviewer, { reason: 'The company asked.', money_not_sent: 'Nothing went out.' })).json().error).toMatch(/this state/)
    expect((await inject('POST', `/api/review/deals/${a.deal}/cancel-request`, reviewer, {})).json().error).toMatch(/cannot be cancelled/)
    // the confirmation no longer lapses: a receipt reversed after settling keeps it
    expect((await inject('POST', `/api/review/receipts/${await receiptOf(a.people[1]!.p)}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    expect((await snapshots(a.deal)).map((s) => s.invalidated_at)).toEqual([null])
    // a further payout is a correction: a later version
    expect((await payout(a.deal, wire)).json().error).toMatch(/already recorded/)
    // the record only moves forward
    await expect(t.owner.query("UPDATE disbursement SET amount_minor = 1 WHERE deal_id = $1", [a.deal])).rejects.toThrow(/only moves forward/)
  })

  /** Codex r1 #4: another transaction holds the deal's valid confirmation, as the pre-commit recheck does, and ends it while `step` runs. */
  async function lapseWhile(deal: string, step: () => Promise<Reply>) {
    const other = await t.app.connect()
    try {
      await other.query('BEGIN')
      expect((await other.query('SELECT id FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL FOR UPDATE', [deal])).rowCount).toBe(1)
      const holder = await pidOf(other)
      let done = false
      const running = step().finally(() => (done = true))
      // the step must wait for the confirmation instead of reading it as valid meanwhile
      let waiting = false
      for (let i = 0; i < 3000 && !done && !waiting; i++) {
        waiting = await blockedOn(holder)
        if (!waiting) await new Promise((r) => setTimeout(r, 10))
      }
      expect(done, 'the step went on without waiting for the confirmation').toBe(false)
      expect(waiting).toBe(true)
      await other.query("UPDATE closing_snapshot SET invalidated_at = clock_timestamp(), invalidated_why = 'Changed meanwhile.' WHERE deal_id = $1 AND invalidated_at IS NULL", [deal])
      await other.query('COMMIT')
      return await running
    } finally {
      // never hand the pool a connection still holding the lock
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
  }

  it('TC-CLS-08 / TC-CLS-09 a confirmation ending while the sheet is approved, the payout recorded or the exception accepted: the step waits for it and sees it ended', async () => {
    // the payout: recorded as an exception, never settled on an ended confirmation
    const a = await approvedSheet()
    const wire = await wireOf(a.deal)
    const r = await lapseWhile(a.deal, () => payout(a.deal, wire))
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().state).toBe('closing')
    expect(r.json().exception.length).toBeGreaterThan(0)
    expect(await stateOf(a.deal)).toBe('closing')
    // the approval: refused
    const b = await preparedSheet()
    const ap = await lapseWhile(b.deal, () => approveSheet(b.sheet))
    expect(ap.statusCode).toBe(409)
    expect((await t.owner.query('SELECT approved_by FROM release_sheet WHERE id = $1', [b.sheet])).rows[0].approved_by).toBeNull()
    // accepting the exception: refused, the deal stays in closing
    const c = await approvedSheet()
    expect((await payout(c.deal, '100')).json().state).toBe('closing')
    const ac = await lapseWhile(c.deal, () => acceptIt(c.deal))
    expect(ac.statusCode).toBe(409)
    expect(await stateOf(c.deal)).toBe('closing')
  })

  it('TC-CLS-08 / TC-DEAL-05 the lead entity changing while the sheet is approved or the payout recorded: the step waits for the edit and sees the lead not checked (Codex r2 M4)', async () => {
    /** Another transaction edits the lead entity as a new identity version does (entity held for update, new version current) while `step` runs. */
    async function editLeadWhile(deal: string, step: () => Promise<Reply>) {
      const e = (
        await t.owner.query<{ id: string; v: number }>(
          'SELECT e.id, e.current_version AS v FROM deal dl JOIN syndicate s ON s.id = dl.syndicate_id JOIN legal_entity e ON e.id = s.lead_entity WHERE dl.id = $1',
          [deal],
        )
      ).rows[0]!
      // a lead who does not invest: the participations alone would not hold the edit back
      expect(await count("SELECT count(*) AS n FROM participation WHERE deal_id = $1 AND entity_id = $2", [deal, e.id])).toBe(0)
      const other = await t.app.connect()
      try {
        await other.query('BEGIN')
        await other.query('SELECT 1 FROM legal_entity WHERE id = $1 FOR UPDATE', [e.id])
        const next = (await other.query<{ n: number }>('SELECT max(version) + 1 AS n FROM legal_entity_version WHERE entity_id = $1', [e.id])).rows[0]!.n
        await other.query('INSERT INTO legal_entity_version (entity_id, version, fields) SELECT entity_id, $3, fields FROM legal_entity_version WHERE entity_id = $1 AND version = $2', [e.id, e.v, next])
        await other.query('UPDATE legal_entity SET current_version = $2 WHERE id = $1', [e.id, next])
        const holder = await pidOf(other)
        let done = false
        const running = step().finally(() => (done = true))
        let waiting = false
        for (let i = 0; i < 3000 && !done && !waiting; i++) {
          waiting = await blockedOn(holder)
          if (!waiting) await new Promise((r) => setTimeout(r, 10))
        }
        expect(done, 'the step went on without waiting for the lead entity').toBe(false)
        expect(waiting).toBe(true)
        await other.query('COMMIT')
        return await running
      } finally {
        await other.query('ROLLBACK').catch(() => undefined)
        other.release()
        // the lead entity is shared by every deal here: its checked version is current again
        await t.owner.query('UPDATE legal_entity SET current_version = $2 WHERE id = $1', [e.id, e.v])
      }
    }
    const b = await preparedSheet()
    const ap = await editLeadWhile(b.deal, () => approveSheet(b.sheet))
    expect(ap.statusCode).toBe(409)
    expect(ap.json().error).toMatch(/lead has not passed/)
    expect((await t.owner.query('SELECT approved_by FROM release_sheet WHERE id = $1', [b.sheet])).rows[0].approved_by).toBeNull()
    const a = await approvedSheet()
    const r = await editLeadWhile(a.deal, async () => payout(a.deal, await wireOf(a.deal)))
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().state).toBe('closing')
    expect(r.json().exception.join(' ')).toMatch(/lead has not passed/)
  })

  it('TC-CLS-09 the same payout form sent twice is one record; the same form with other details is refused; another form for the same amount is a second payout', async () => {
    const a = await approvedSheet()
    const key = randomUUID()
    const first = await payout(a.deal, '90000', reviewer, { submission_id: key })
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().state).toBe('closing')
    // the reply was lost: the form is sent again as it was
    const again = await payout(a.deal, '90000', reviewer, { submission_id: key })
    expect(again.statusCode, again.body).toBe(200)
    expect(again.json()).toEqual(first.json())
    expect(await count('SELECT count(*) AS n FROM disbursement WHERE deal_id = $1', [a.deal])).toBe(1)
    expect(await count("SELECT count(*) AS n FROM work_item_assignment WHERE item_key LIKE 'payout_exception:%' AND item_key = $1", [`payout_exception:${first.json().id}`])).toBe(1)
    // the same form with another amount, day or evidence is refused, naming the way out
    for (const b of [{ amount_minor: '90001' }, { paid_on: '2026-11-09' }, { evidence: 'Another confirmation' }]) {
      const r = await payout(a.deal, '90000', reviewer, { submission_id: key, ...b })
      expect(r.statusCode).toBe(409)
      expect(r.json().error).toMatch(/already sent with other details: reload the page/)
    }
    // a second real transfer of the same amount is a new form, recorded as such
    expect((await payout(a.deal, '90000')).statusCode).toBe(200)
    expect(await count('SELECT count(*) AS n FROM disbursement WHERE deal_id = $1', [a.deal])).toBe(2)
    // a key used on another deal is not this deal's record
    const other = await approvedSheet()
    expect((await payout(other.deal, '90000', reviewer, { submission_id: key })).json().error).toMatch(/already sent with other details/)
    expect(await count('SELECT count(*) AS n FROM disbursement WHERE deal_id = $1', [other.deal])).toBe(0)
  })

  it('TC-CLS-09 a different amount is still recorded, as a payout exception: closing, no cancel / return / refund approval, on the work queue with its owner; the recorder and anyone with a stake cannot accept; a second person accepts → settled', async () => {
    const a = await approvedSheet()
    const wire = await wireOf(a.deal)
    // money above D comes in and a refund is prepared before the payout
    const x = a.people[0]!
    await receive(x.p, '50000')
    const rf = await inject('POST', `/api/review/participations/${x.p}/refunds`, reviewer, { amount_minor: '50000' })
    expect(rf.statusCode, rf.body).toBe(200)
    // a cancellation asked for before the payout cannot be confirmed during the exception
    const cr = await inject('POST', `/api/review/deals/${a.deal}/cancel-request`, reviewer, {})
    expect(cr.statusCode, cr.body).toBe(200)
    const r = await payout(a.deal, String(BigInt(wire) - 2500n))
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ state: 'closing', exception: ['The amount differs from the release sheet.'] })
    expect(await stateOf(a.deal)).toBe('closing')
    const id = r.json().id as string
    expect((await workKeys()).find((i) => i.key === `payout_exception:${id}`)?.assignee?.id).toBe(reviewer.id)
    // the payouts list names the same owner: the work-queue assignment is the one record of it
    expect((await payoutRows(a.deal)).payouts[0].owner).toBe(reviewer.id)
    // handed on through the work queue: the latest assignment is the owner
    expect((await inject('POST', '/api/ops/work/assign', reviewer, { key: `payout_exception:${id}`, assignee: reviewer2.id })).statusCode).toBe(200)
    expect((await payoutRows(a.deal)).payouts[0].owner).toBe(reviewer2.id)
    expect((await mailTo(reviewer2.email)).some((m) => m.subject === 'A payout needs sorting out')).toBe(true)
    // R-CLS-06.1: frozen meanwhile
    expect((await inject('POST', `/api/review/refunds/${rf.json().id}/approve`, reviewer2, {})).json().error).toMatch(/while a payout is being sorted out/)
    expect((await inject('POST', `/api/review/deals/${a.deal}/return-to-live`, reviewer, { reason: 'The company asked.', money_not_sent: 'Nothing went out.' })).json().error).toMatch(/payout is being sorted out/)
    expect((await inject('POST', `/api/review/deals/${a.deal}/cancel-request`, reviewer, {})).json().error).toMatch(/payout is being sorted out/)
    const confirmCancel = await inject('POST', `/api/review/cancel-requests/${cr.json().id}/confirm`, reviewer2, { money_not_sent: 'Nothing went out.' })
    expect(confirmCancel.json().error).toMatch(/payout is being sorted out/)
    expect((await advance(a.deal, 'payout')).json().error).toMatch(/Sort out the payout first/)
    expect((await giveBank(a.deal, { holder: 'SEEDLING LTD', account_fields: { iban: 'GB00TEST00000000000000' } })).json().error).toMatch(/Sort out the payout first/)
    // a second payout during the exception is recorded too, and ended with the first
    const again = await payout(a.deal, '2500', reviewer2)
    expect(again.json().exception).toEqual(expect.arrayContaining(['A payout is already being sorted out on this deal.']))
    // the two people who recorded cannot decide; nor can someone with a stake
    expect((await acceptIt(a.deal, reviewer)).json().error).toMatch(/other than the person who recorded/)
    expect((await acceptIt(a.deal, reviewer2)).json().error).toMatch(/other than the person who recorded/)
    const third = await staff(unique('third'), ['reviewer'])
    const staked = await staff(unique('staked'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [a.deal, staked.id])
    expect((await acceptIt(a.deal, staked)).json().error).toMatch(/deal you lead, work on/)
    expect((await acceptIt(a.deal, third, ' ')).statusCode).toBe(400)
    const ok = await acceptIt(a.deal, third)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(await stateOf(a.deal)).toBe('settled')
    // R-CLS-06 once settled: the sheet still says what was approved, not what went out, and offers nothing to do
    expect(await sheetView(a.deal)).toMatchObject({ state: 'settled', sheet: { status: 'approved', amount_minor: await wireOf(a.deal) }, approve_refusal: null })
    const rows = (await payoutRows(a.deal)).payouts as Array<{ exception: string; resolved_by: string; accepted_snapshot_id: string }>
    const snap = (await t.owner.query<{ id: string }>('SELECT id FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL', [a.deal])).rows[0]!.id
    expect(rows.map((p) => [p.exception, p.resolved_by, p.accepted_snapshot_id])).toEqual([
      ['accepted', third.id, snap],
      ['accepted', third.id, snap],
    ])
    expect((await workKeys()).some((i) => i.key.startsWith('payout_exception:') && [id, again.json().id].includes(i.key.slice(17)))).toBe(false)
    expect(await investedSet(a.deal)).toBe(2)
    expect((await stages(a.deal)).filter((s) => !s.done).map((s) => s.stage)).toEqual(['documents'])
    // the refund waits for settling and goes ahead now
    expect((await inject('POST', `/api/review/refunds/${rf.json().id}/approve`, reviewer2, {})).statusCode).toBe(200)
  })

  it('TC-CLS-09 / TC-CMP-06 no sheet, under a hold, or by someone with a stake: recorded as an exception with every reason; a lapsed confirmation cannot be accepted until recalculated and confirmed again; the money coming back voids the sheet and the release goes again', async () => {
    // under a hold, with no sheet, by a reviewer who works on the deal
    const a = await atPayout(['1000000'])
    const wire = await wireOf(a.deal)
    const staked = await staff(unique('staked'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [a.deal, staked.id])
    expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: a.deal, reason: 'Checking the company.' })).statusCode).toBe(200)
    const r = await payout(a.deal, wire, staked)
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().exception).toEqual([
      'There is no approved release sheet.',
      'A compliance hold is in force.',
      'The person recording leads, works on or receives carry from the deal.',
    ])
    // nobody owns it yet: someone with a stake cannot
    expect((await workKeys()).find((i) => i.key === `payout_exception:${r.json().id}`)?.assignee).toBeNull()
    expect((await payoutRows(a.deal)).payouts[0].owner).toBeNull()
    expect((await t.owner.query('SELECT exception_owner FROM disbursement WHERE id = $1', [r.json().id])).rows[0].exception_owner).toBeNull()
    // given an owner on the work queue, the payouts list follows it
    const given = await inject('POST', '/api/ops/work/assign', reviewer, { key: `payout_exception:${r.json().id}`, assignee: reviewer2.id })
    expect(given.statusCode, given.body).toBe(200)
    expect((await payoutRows(a.deal)).payouts[0].owner).toBe(reviewer2.id)
    const holds = (await inject('GET', '/api/holds', reviewer)).json().holds as Array<{ id: string; target_id: string | null; released_at: string | null }>
    for (const h of holds.filter((h) => !h.released_at && h.target_id === a.deal))
      expect((await inject('POST', `/api/holds/${h.id}/release`, reviewer2, {})).statusCode).toBe(200)
    expect((await sheetView(a.deal)).prepare_refusal).toMatch(/Sort out the payout first/)
    // the confirmation lapses during the exception: accepting needs a new one (recalculated in Goten, confirmed again)
    const rc = await receiptOf(a.people[0]!.p)
    expect((await inject('POST', `/api/review/receipts/${rc}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    expect((await snapshots(a.deal)).at(-1)!.invalidated_at).not.toBeNull()
    expect((await acceptIt(a.deal)).json().error).toMatch(/confirm the final amounts again/)
    await receive(a.people[0]!.p, a.people[0]!.due)
    await confirmed(a.deal)
    // or the money came back: the exception ends, the deal stays closing and the release goes again
    expect((await returnedIt(a.deal, reviewer2, { evidence: undefined })).statusCode).toBe(400)
    const backKey = randomUUID()
    const back = await returnedIt(a.deal, reviewer2, { submission_id: backKey })
    expect(back.statusCode, back.body).toBe(200)
    expect(back.json()).toEqual({ state: 'closing', ended: true, resolution: 'returned', still_out_minor: '0' })
    expect(await stateOf(a.deal)).toBe('closing')
    const row = (await payoutRows(a.deal)).payouts[0]
    expect(row).toMatchObject({ exception: 'returned', resolution_reason: 'Paid in error.' })
    expect(row.returns).toMatchObject([{ amount_minor: row.amount_minor, returned_on: '2026-11-10', evidence: 'Statement line RET-1', reason: 'Paid in error.' }])
    expect((await acceptIt(a.deal)).json().error).toMatch(/No payout is being sorted out/)
    // the release again: ② ③ again, a new sheet, the same amount → settled; `invested` from the new confirmation
    expect((await advance(a.deal, 'company_papers')).statusCode).toBe(200)
    expect((await advance(a.deal, 'signing')).statusCode).toBe(200)
    const p = await prepareSheet(a.deal, seenOn(await sheetView(a.deal)))
    expect(p.statusCode, p.body).toBe(200)
    expect((await approveSheet(p.json().id)).statusCode).toBe(200)
    expect((await payout(a.deal, await wireOf(a.deal))).json()).toMatchObject({ state: 'settled', exception: null })
    // the money-back form sent again after that: already recorded, and the deal settled since; no release again (Codex r4 S5)
    const replay = await returnOne(a.deal, row.id, row.amount_minor, reviewer2, { submission_id: backKey })
    expect(replay.json()).toEqual({ state: 'settled', ended: true, resolution: 'returned', still_out_minor: '0', replayed: true })

    // a sheet approved, then the money comes back: the sheet is voided with the urgent mail
    const b = await approvedSheet(['1000000'])
    expect((await payout(b.deal, '1')).json().state).toBe('closing')
    expect((await returnedIt(b.deal)).statusCode).toBe(200)
    expect((await sheetRow(b.sheet)).void_reason).toBe('The money paid to the company came back.')
    expect((await sheetView(b.deal)).prepare_refusal).toBeNull()
    // a sheet only prepared is not enough
    const p2 = await prepareSheet(b.deal, seenOn(await sheetView(b.deal)))
    expect(p2.statusCode, p2.body).toBe(200)
    // R-OPS-02: it waits on the to-do list only while it can be approved: not once a payout is to sort out, nor once settled
    const waiting = async () => (await workKeys()).some((i) => i.key === `release_sheet:${p2.json().id}`)
    expect(await waiting()).toBe(true)
    const early = (await payout(b.deal, await wireOf(b.deal))).json()
    expect(early.exception).toEqual(['There is no approved release sheet.'])
    expect((await approveSheet(p2.json().id)).json().error).toMatch(/payout is being sorted out/)
    expect(await waiting()).toBe(false)
    expect((await workKeys()).some((i) => i.key === `payout_exception:${early.id}`)).toBe(true)
    expect((await acceptIt(b.deal)).json()).toMatchObject({ state: 'settled' })
    expect((await sheetView(b.deal)).sheet).toMatchObject({ status: 'prepared' })
    expect((await approveSheet(p2.json().id)).json().error).toMatch(/approved while the deal is closing/)
    expect(await waiting()).toBe(false)
  })

  it('TC-CLS-09 a lapse during the payout exception leaves the paid sheet alone: nobody is told not to pay a company already paid; the money coming back voids it then', async () => {
    const x = await approvedSheet(['1000000'])
    expect((await payout(x.deal, '1')).json().state).toBe('closing')
    const urgent = async () => (await mailTo(reviewer.email)).filter((m) => m.subject === VOIDED_URGENT).length + (await mailTo(reviewer2.email)).filter((m) => m.subject === VOIDED_URGENT).length
    const before = await urgent()
    const rc = await receiptOf(x.people[0]!.p)
    expect((await inject('POST', `/api/review/receipts/${rc}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    expect((await snapshots(x.deal)).at(-1)!.invalidated_at).not.toBeNull()
    expect((await sheetRow(x.sheet)).void_reason).toBeNull()
    expect(await urgent()).toBe(before)
    expect((await returnedIt(x.deal)).statusCode).toBe(200)
    expect((await sheetRow(x.sheet)).void_reason).toBe('The money paid to the company came back.')
    expect(await urgent()).toBe(before + 2)
  })

  it('TC-CLS-09 part of the money comes back (Codex r1 #11): recorded against its payout by amount; the exception stays open until nothing is still out, and accepting accepts what stayed', async () => {
    const x = await approvedSheet(['1000000'])
    const [a, b] = [(await payout(x.deal, '60000')).json(), (await payout(x.deal, '40000')).json()]
    expect([a.state, b.state]).toEqual(['closing', 'closing'])
    expect((await payoutRows(x.deal)).still_out_minor).toBe('100000')
    // the person who recorded a payout does not record money back on the deal; nor more than is still out; nor on another payout
    expect((await returnOne(x.deal, b.id, '40000', reviewer)).json().error).toMatch(/Someone other than the person who recorded/)
    expect((await returnOne(x.deal, b.id, '40001')).json().error).toBe('That is more than is still out on this payout. Check the amount.')
    expect((await returnOne(x.deal, randomUUID(), '1')).json().error).toBe('Choose a payout that is being sorted out.')
    // £400 of £1,000 back: still open, £600 still out, the paid sheet stays
    const key = randomUUID()
    const part = await returnOne(x.deal, b.id, '40000', reviewer2, { submission_id: key })
    expect(part.json()).toEqual({ state: 'closing', ended: false, resolution: 'open', still_out_minor: '60000' })
    const rows = await payoutRows(x.deal)
    expect([rows.payout_exception, rows.still_out_minor, rows.payouts.map((p: { exception: string }) => p.exception)]).toEqual([true, '60000', ['open', 'open']])
    expect(rows.payouts[1].returns).toMatchObject([{ amount_minor: '40000', returned_on: '2026-11-10', evidence: 'Statement line RET-1' }])
    expect((await sheetRow(x.sheet)).void_reason).toBeNull()
    // the same form again finds its record; the same key with other details is refused
    expect((await returnOne(x.deal, b.id, '40000', reviewer2, { submission_id: key })).json()).toEqual({ state: 'closing', ended: false, resolution: 'open', still_out_minor: '60000', replayed: true })
    // any other detail on the same key: amount, day, evidence, reason, or another payout (Codex r2 M5)
    for (const [on, other] of [
      [b.id, { amount_minor: '30000' }],
      [b.id, { returned_on: '2026-11-11' }],
      [b.id, { evidence: 'Statement line RET-2' }],
      [b.id, { reason: 'Sent back by mistake.' }],
      [a.id, {}],
    ] as const)
      expect((await returnOne(x.deal, on, '40000', reviewer2, { submission_id: key, ...other })).json().error).toMatch(/already sent with other details/)
    expect(await count('SELECT count(*) AS n FROM payout_return WHERE deal_id = $1', [x.deal])).toBe(1)
    // nothing is still out on that payout now
    expect((await returnOne(x.deal, b.id, '1')).json().error).toBe('That is more than is still out on this payout. Check the amount.')
    // the database holds the same line, whatever the route does
    await expect(
      t.app.query(
        "INSERT INTO payout_return (id, disbursement_id, deal_id, amount_minor, returned_on, evidence, reason, recorded_by, submission_id) VALUES ($1, $2, $3, 1, '2026-11-10', 'Bank', 'Back', $4, $5)",
        [randomUUID(), b.id, x.deal, reviewer2.id, randomUUID()],
      ),
    ).rejects.toThrow(/up to what is still out/)
    // money cannot come back before the day it was paid (Codex r2 m2): the route and the database
    expect((await returnOne(x.deal, a.id, '1', reviewer2, { returned_on: '2026-11-09' })).json().error).toBe(
      'The money cannot have come back before the payout was made on 2026-11-10. Check the date.',
    )
    await expect(
      t.app.query(
        "INSERT INTO payout_return (id, disbursement_id, deal_id, amount_minor, returned_on, evidence, reason, recorded_by, submission_id) VALUES ($1, $2, $3, 1, '2026-11-09', 'Bank', 'Back', $4, $5)",
        [randomUUID(), a.id, x.deal, reviewer2.id, randomUUID()],
      ),
    ).rejects.toThrow(/on or after the day it was paid/)
    expect(await count('SELECT count(*) AS n FROM payout_return WHERE deal_id = $1', [x.deal])).toBe(1)
    // the database ends a payout as returned only once all of it came back, and only with who, when and why (Codex r2 M6)
    // a: £600 of £600 still out; b: all £400 back. Each try in its own rolled-back transaction, so a pass leaves nothing behind.
    const ended = async (id: string, set: string) => {
      const c = await t.app.connect()
      try {
        await c.query('BEGIN')
        await c.query(`UPDATE disbursement SET ${set} WHERE id = $1`, [id])
        return 'ended'
      } catch (e) {
        return (e as Error).message
      } finally {
        await c.query('ROLLBACK')
        c.release()
      }
    }
    const by = `resolved_by = '${reviewer2.id}'`
    const refused = 'a payout is ended by a second person with a reason, and as returned only once all of it came back'
    expect(await ended(b.id, `exception = 'returned', ${by}, resolved_at = now(), resolution_reason = 'Back'`)).toBe('ended')
    expect(await ended(a.id, `exception = 'returned', ${by}, resolved_at = now(), resolution_reason = 'Back'`)).toBe(refused)
    expect(await ended(b.id, `exception = 'returned', ${by}, resolved_at = now()`)).toBe(refused)
    expect(await ended(b.id, `exception = 'returned', ${by}, resolution_reason = 'Back'`)).toBe(refused)
    expect(await ended(b.id, `exception = 'returned', resolved_at = now(), resolution_reason = 'Back'`)).toBe(refused)
    expect((await payoutRows(x.deal)).payouts.map((p: { exception: string }) => p.exception)).toEqual(['open', 'open'])
    // accepting an amount the reviewer did not see is refused (Codex r2 M1): the page showed £1,000 before the £400 came back
    const stale = await acceptIt(x.deal, reviewer2, 'Agreed with the lead.', '100000')
    expect(stale.json().error).toBe('What is still with the company has changed since you opened the page. Reload the page to see it, then decide.')
    expect(await stateOf(x.deal)).toBe('closing')
    // accepting accepts the £600 that stayed with the company: settled, both payouts accepted, the return kept
    const ok = await acceptIt(x.deal)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(await stateOf(x.deal)).toBe('settled')
    const done = await payoutRows(x.deal)
    expect([done.still_out_minor, done.payouts.map((p: { exception: string }) => p.exception), done.payouts[1].returns.length]).toEqual([null, ['accepted', 'accepted'], 1])
    // the money-back form sent again now says what became of its payout: the rest was accepted, not a release again (Codex r3 R12)
    expect((await returnOne(x.deal, b.id, '40000', reviewer2, { submission_id: key })).json()).toEqual({ state: 'settled', ended: true, resolution: 'accepted', replayed: true })
    await expect(t.app.query('DELETE FROM payout_return WHERE deal_id = $1', [x.deal])).rejects.toThrow()
  })

  it('TC-AUTHZ-10 a reviewer who is also an admin loses the reviewer role while accepting a payout exception: refused, the exception stays open (Codex r3 R9)', async () => {
    const a = await approvedSheet()
    expect((await payout(a.deal, '100')).json().state).toBe('closing')
    const both = await staff(unique('reviewadmin'), ['admin', 'reviewer'])
    const c = await t.owner.connect()
    try {
      await c.query('BEGIN')
      await c.query('SELECT 1 FROM instance_profile WHERE id = 1 FOR UPDATE')
      await c.query("DELETE FROM role_grant WHERE user_id = $1 AND role = 'reviewer'", [both.id])
      // the request passes the gate on the role it had, then waits for the change: seen waiting on this transaction (Codex r4 S10)
      const xid = (await c.query<{ x: string }>('SELECT pg_current_xact_id()::text AS x')).rows[0]!.x
      let done = false
      const pending = acceptIt(a.deal, both).finally(() => (done = true))
      let waiting = false
      for (let i = 0; i < 3000 && !done && !waiting; i++) {
        const w = await t.owner.query<{ n: string }>("SELECT count(*) AS n FROM pg_locks WHERE locktype = 'transactionid' AND transactionid::text = $1 AND NOT granted", [xid])
        waiting = Number(w.rows[0]!.n) > 0
        if (!waiting) await new Promise((r) => setTimeout(r, 10))
      }
      expect(done, 'the request ended before it waited for the change').toBe(false)
      expect(waiting).toBe(true)
      await c.query('COMMIT')
      const r = await pending
      expect(r.statusCode).toBe(409)
      expect(r.json().error).toBe('Only a reviewer can do this.')
    } finally {
      await c.query('ROLLBACK').catch(() => undefined)
      c.release()
    }
    expect(await stateOf(a.deal)).toBe('closing')
    expect(await count("SELECT count(*) AS n FROM disbursement WHERE deal_id = $1 AND exception = 'open'", [a.deal])).toBe(1)
  })

  it('TC-CLS-09 two open payouts recorded by two people: neither records money back on either, in the route or the database (Codex r3 R2)', async () => {
    const x = await approvedSheet(['1000000'])
    const a = (await payout(x.deal, '60000')).json()
    const b = (await payout(x.deal, '40000', reviewer2)).json()
    expect([a.state, b.state]).toEqual(['closing', 'closing'])
    expect((await returnOne(x.deal, a.id, '1', reviewer2)).json().error).toMatch(/Someone other than the person who recorded/)
    expect((await returnOne(x.deal, b.id, '1', reviewer)).json().error).toMatch(/Someone other than the person who recorded/)
    for (const [on, by] of [
      [a.id, reviewer2],
      [b.id, reviewer],
    ] as const)
      await expect(
        t.app.query(
          "INSERT INTO payout_return (id, disbursement_id, deal_id, amount_minor, returned_on, evidence, reason, recorded_by, submission_id, submission_sha256) VALUES ($1, $2, $3, 1, '2026-11-10', 'Bank', 'Back', $4, $5, $6)",
          [randomUUID(), on, x.deal, by.id, randomUUID(), `hmac1:${'0'.repeat(64)}`],
        ),
      ).rejects.toThrow(/by a second person/)
    expect(await count('SELECT count(*) AS n FROM payout_return WHERE deal_id = $1', [x.deal])).toBe(0)
  })

  it('TC-CLS-09 money back written straight to the database while the same person’s payout is being written waits for it, then is refused (Codex r4 S6)', async () => {
    const x = await approvedSheet(['1000000'])
    const a = (await payout(x.deal, '60000')).json()
    expect(a.state).toBe('closing')
    // a second payout by reviewer2, held open in its own transaction
    const hold = await t.app.connect()
    try {
      await hold.query('BEGIN')
      await hold.query(
        `INSERT INTO disbursement (id, deal_id, from_state, release_sheet_id, snapshot_id, paid_on, amount_minor, currency, evidence, recorded_by, exception, exception_reasons,
                                   submission_id, submission_sha256)
         SELECT $1, deal_id, from_state, release_sheet_id, snapshot_id, paid_on, 1000, currency, evidence, $2, 'open', exception_reasons, $3, submission_sha256
           FROM disbursement WHERE id = $4`,
        [randomUUID(), reviewer2.id, randomUUID(), a.id],
      )
      // meanwhile reviewer2 records money back on the first payout
      const back = t.app
        .query(
          "INSERT INTO payout_return (id, disbursement_id, deal_id, amount_minor, returned_on, evidence, reason, recorded_by, submission_id, submission_sha256) VALUES ($1, $2, $3, 1, '2026-11-10', 'Bank', 'Back', $4, $5, $6)",
          [randomUUID(), a.id, x.deal, reviewer2.id, randomUUID(), `hmac1:${'0'.repeat(64)}`],
        )
        .then(
          () => 'written',
          (e: Error) => e.message,
        )
      const holder = await pidOf(hold)
      for (let i = 0; ; i++) {
        if (await blockedOn(holder)) break
        if (i === 300) throw new Error('the money back never waited')
        await new Promise((r) => setTimeout(r, 10))
      }
      await hold.query('COMMIT')
      expect(await back).toMatch(/by a second person/)
    } finally {
      await hold.query('ROLLBACK').catch(() => undefined)
      hold.release()
    }
    expect(await count('SELECT count(*) AS n FROM payout_return WHERE deal_id = $1', [x.deal])).toBe(0)
  })

  it('TC-CLS-09 / TC-OPS-05 one money form sent at once on two deals: the second waits for the first, then answers as sent with other details, never a server error (Codex r3 m2)', async () => {
    const x = await approvedSheet(['1000000'])
    const y = await approvedSheet(['1000000'])
    const a = (await payout(x.deal, '60000')).json()
    const b = (await payout(y.deal, '60000')).json()
    const waiting = async (holder: number) => {
      for (let i = 0; i < 300; i++) {
        if (await blockedOn(holder)) return
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error('the second form never waited')
    }
    // the first, on deal x, held open in its own transaction as the route writes it; the same key sent on deal y meanwhile
    const key = randomUUID()
    const hold = await t.app.connect()
    try {
      await hold.query('BEGIN')
      await hold.query(
        `INSERT INTO payout_return (id, disbursement_id, deal_id, amount_minor, returned_on, evidence, reason, recorded_by, submission_id, submission_sha256)
         VALUES ($1, $2, $3, 10000, $4, $5, $6, $7, $8, $9)`,
        [
          randomUUID(),
          a.id,
          x.deal,
          RETURN.returned_on,
          RETURN.evidence,
          RETURN.reason,
          reviewer2.id,
          key,
          submissionDigest((s) => t.keyring.hmac(s), 'payout-return', x.deal, { ...RETURN, payout: a.id, amount_minor: 10000n }),
        ],
      )
      const second = returnOne(y.deal, b.id, '10000', reviewer2, { submission_id: key })
      await waiting(await pidOf(hold))
      await hold.query('COMMIT')
      const r = await second
      expect(r.statusCode, r.body).toBe(409)
      expect(r.json().error).toBe('This form was already sent with other details: reload the page to see what was recorded.')
    } finally {
      await hold.query('ROLLBACK').catch(() => {})
      hold.release()
    }
    expect(await count('SELECT count(*) AS n FROM payout_return WHERE deal_id = ANY($1::uuid[])', [[x.deal, y.deal]])).toBe(1)
  })

  it('TC-CLS-09 all of it comes back in parts (Codex r1 #11): only the last part ends the exception as returned and voids the sheet; sent again, it says what is still out now (Codex r5 T6)', async () => {
    const x = await approvedSheet(['1000000'])
    const a = (await payout(x.deal, '60000')).json()
    expect((await returnOne(x.deal, a.id, '20000')).json()).toEqual({ state: 'closing', ended: false, resolution: 'open', still_out_minor: '40000' })
    expect((await sheetRow(x.sheet)).void_reason).toBeNull()
    const last = randomUUID()
    expect((await returnOne(x.deal, a.id, '40000', reviewer2, { submission_id: last })).json()).toEqual({ state: 'closing', ended: true, resolution: 'returned', still_out_minor: '0' })
    // sent again: all of it came back (Codex r3 R12)
    expect((await returnOne(x.deal, a.id, '40000', reviewer2, { submission_id: last })).json()).toEqual({ state: 'closing', ended: true, resolution: 'returned', still_out_minor: '0', replayed: true })
    expect((await payoutRows(x.deal)).payouts[0]).toMatchObject({ exception: 'returned', returns: [{ amount_minor: '20000' }, { amount_minor: '40000' }] })
    expect((await sheetRow(x.sheet)).void_reason).toBe('The money paid to the company came back.')
    expect((await acceptIt(x.deal)).json().error).toMatch(/No payout is being sorted out/)
    // Codex r5 T6: sent again once another payout is out (here with no sheet), what is still out is the deal's now
    const b = await payout(x.deal, '60000')
    expect(b.statusCode, b.body).toBe(200)
    expect((await returnOne(x.deal, a.id, '40000', reviewer2, { submission_id: last })).json()).toEqual({ state: 'closing', ended: true, resolution: 'returned', still_out_minor: '60000', replayed: true })
  })

  it('TC-CMP-06 a compliance hold placed after the payout is recorded leaves the paid sheet alone (R-CLS-06, PRD v0.37); the money coming back voids it then', async () => {
    const x = await approvedSheet(['1000000'])
    expect((await payout(x.deal, '1')).json().state).toBe('closing')
    const urgent = async () => (await mailTo(reviewer.email)).filter((m) => m.subject === VOIDED_URGENT).length + (await mailTo(reviewer2.email)).filter((m) => m.subject === VOIDED_URGENT).length
    const before = await urgent()
    expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: x.deal, reason: 'Checking the company.' })).statusCode).toBe(200)
    expect((await sheetRow(x.sheet)).void_reason).toBeNull()
    expect(await urgent()).toBe(before)
    expect((await returnedIt(x.deal)).statusCode).toBe(200)
    expect((await sheetRow(x.sheet)).void_reason).not.toBeNull()
  })

  it('TC-DEAL-06 a payout recorded from live, closing_requested, cancelled or archived takes the deal to closing as a payout exception without the usual checks: links paused from live, a task list, a cancelled deal not ended any more', async () => {
    // live
    const live = await liveDeal(lead, PRICED)
    const r1 = await payout(live, '100000')
    expect(r1.statusCode, r1.body).toBe(200)
    expect(r1.json().exception).toEqual(
      expect.arrayContaining([
        'The deal was not closing when the money went out.',
        'There is no approved release sheet.',
        'The confirmation of the final amounts is no longer valid.',
      ]),
    )
    expect(await stateOf(live)).toBe('closing')
    expect(await count('SELECT count(*) AS n FROM invite_link WHERE deal_id = $1 AND closing_paused_at IS NULL', [live])).toBe(0)
    expect((await stages(live)).map((s) => s.entered)).toEqual([true, false, false, false, false])
    expect((await mailTo(lead.email)).some((m) => m.subject === 'A payout to the company was recorded on your deal')).toBe(true)
    // closing_requested with someone's decision still open: recorded all the same
    const asked = await liveDeal(lead, PRICED)
    const w = await signedUp(asked, '1000000')
    await receive(w.p, '100000')
    await readyToClose(asked)
    await ask(asked)
    expect((await payout(asked, '100000')).json().state).toBe('closing')
    expect(await stateOf(asked)).toBe('closing')
    // cancelled, money held and no refund: back in closing, not ended
    const gone = await liveDeal(lead, PRICED)
    const g = await signedUp(gone, '1000000')
    await receive(g.p, '1000000')
    const cr = await inject('POST', `/api/review/deals/${gone}/cancel-request`, reviewer, {})
    expect((await inject('POST', `/api/review/cancel-requests/${cr.json().id}/confirm`, reviewer2, {})).statusCode).toBe(200)
    expect(await stateOf(gone)).toBe('cancelled')
    expect((await payout(gone, '1000000')).json().state).toBe('closing')
    expect((await t.owner.query<{ e: Date | null }>('SELECT ended_at AS e FROM deal WHERE id = $1', [gone])).rows[0]!.e).toBeNull()
    expect((await payoutRows(gone)).payouts[0].from_state).toBe('cancelled')
    // archived
    const old = await liveDeal(lead, PRICED)
    await t.owner.query("UPDATE deal SET state = 'archived', ended_at = now() WHERE id = $1", [old])
    expect((await payout(old, '1000')).json().state).toBe('closing')
    // not from settled or closed
    await t.owner.query("UPDATE deal SET state = 'closed' WHERE id = $1", [old])
    expect((await payout(old, '1000')).json().error).toMatch(/already recorded/)
  })

  // ---------- a cancelled deal brought back by a payout, and closing decisions during the exception (D5 chunk 5b2) ----------

  /** N (C-FEE-4): money received less refunds recorded and in flight. */
  const heldOf = async (p: string) =>
    (
      await t.owner.query<{ n: string }>(
        `SELECT ((SELECT coalesce(sum(amount_minor - moved_out_minor), 0) FROM receipt WHERE participation_id = $1 AND reversed_at IS NULL)
               - (SELECT coalesce(sum(CASE WHEN state = 'recorded' THEN actual_minor ELSE amount_minor END), 0) FROM refund_payment
                   WHERE participation_id = $1 AND state IN ('approved', 'sent', 'recorded')))::text AS n`,
        [p],
      )
    ).rows[0]!.n
  const prepRefund = async (p: string, amount: string) => {
    const r = await inject('POST', `/api/review/participations/${p}/refunds`, reviewer, { amount_minor: amount })
    expect(r.statusCode, r.body).toBe(200)
    return r.json().id as string
  }
  const refundAct = (id: string, what: 'approve' | 'sent' | 'cancel', who: Client = reviewer2, body: object = {}) =>
    inject('POST', `/api/review/refunds/${id}/${what}`, who, body)
  const refundState = async (id: string) => (await t.owner.query<{ state: string }>('SELECT state FROM refund_payment WHERE id = $1', [id])).rows[0]!.state
  const restore = (deal: string, p: string, who: Client = reviewer2, reason = 'The investor still wants in; the money is with the company.') =>
    inject('POST', `/api/review/deals/${deal}/cancelled-participations/${p}/restore`, who, { reason })

  it('TC-CLS-09 a cancelled deal, £100,000 held each: after a payout a second person brings people back one by one (history kept) — a £10,000 refund only approved is cancelled, N £100,000; sent, N stays £90,000 until a recall is shown; recorded, N £90,000 — those not brought back keep their refunds; recalculated, confirmed, accepted → settled', async () => {
    const deal = await liveDeal(lead, PRICED)
    const people = []
    for (let n = 0; n < 4; n++) {
      const x = await signedUp(deal, '10000000')
      const due = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d
      await receive(x.p, due)
      people.push({ ...x, due })
    }
    const [ap, se, re, keep] = people as [(typeof people)[0], (typeof people)[0], (typeof people)[0], (typeof people)[0]]
    await readyToClose(deal)
    const cr = await inject('POST', `/api/review/deals/${deal}/cancel-request`, reviewer, {})
    expect((await inject('POST', `/api/review/cancel-requests/${cr.json().id}/confirm`, reviewer2, {})).statusCode).toBe(200)
    expect(await stateOf(deal)).toBe('cancelled')
    // £10,000 of each refund in three states; the fourth person's whole refund only prepared
    const apId = await prepRefund(ap.p, '1000000')
    expect((await refundAct(apId, 'approve')).statusCode).toBe(200)
    const seId = await prepRefund(se.p, '1000000')
    expect((await refundAct(seId, 'approve')).statusCode).toBe(200)
    expect((await refundAct(seId, 'sent', reviewer)).statusCode).toBe(200)
    const reId = await prepRefund(re.p, '1000000')
    expect((await refundAct(reId, 'approve')).statusCode).toBe(200)
    const rec = await inject('POST', `/api/review/participations/${re.p}/refund-records`, reviewer, { submission_id: randomUUID(), refund_id: reId, actual_minor: '1000000', sent_on: '2026-11-11' })
    expect(rec.statusCode, rec.body).toBe(200)
    const keepId = await prepRefund(keep.p, keep.due)
    const less = String(BigInt(ap.due) - 1000000n)
    expect([await heldOf(ap.p), await heldOf(se.p), await heldOf(re.p)]).toEqual([less, less, less])

    // nobody can be brought back before a payout
    expect((await restore(deal, ap.p)).json().error).toMatch(/only while a payout/)
    const r = await payout(deal, String(BigInt(ap.due) * 3n))
    expect(r.json().state, r.body).toBe('closing')
    // the list the second person decides from
    const list = (await inject('GET', `/api/review/deals/${deal}/cancelled-participations`, reviewer2)).json()
    expect(list.payout_exception).toBe(true)
    expect(list.people.map((x: { participation: string }) => x.participation)).toEqual(people.map((x) => x.p))
    expect(list.people[0].refunds).toEqual([{ id: apId, state: 'approved', on_restore: 'cancel' }])
    expect(list.people[1].refunds).toEqual([{ id: seId, state: 'sent', on_restore: 'keep' }])
    // hostile: the recorder, the lead, someone with a stake, no reason, another deal's participation, someone not cancelled
    expect((await restore(deal, ap.p, reviewer)).json().error).toMatch(/other than the person who recorded/)
    expect((await restore(deal, ap.p, lead)).statusCode).toBe(403)
    const staked = await staff(unique('staked'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, staked.id])
    expect((await restore(deal, ap.p, staked)).json().error).toMatch(/deal you lead, work on/)
    expect((await restore(deal, ap.p, reviewer2, ' ')).statusCode).toBe(400)
    const other = await liveDeal(lead, PRICED)
    expect((await restore(other, ap.p)).json().error).toBe('Not found.')
    // the database keeps an ended participation ended without a restore row
    await expect(t.owner.query("UPDATE participation SET outcome = 'active', ended_at = NULL WHERE id = $1", [ap.p])).rejects.toThrow(/stays ended/)

    // approved only: cancelled, N £100,000 again
    const a1 = await restore(deal, ap.p)
    expect(a1.statusCode, a1.body).toBe(200)
    expect(a1.json()).toMatchObject({ outcome: 'active', refunds_cancelled: [apId], refunds_kept: [] })
    expect(await refundState(apId)).toBe('cancelled')
    expect(await outcomeOf(ap.p)).toBe('active')
    expect(await heldOf(ap.p)).toBe(ap.due)
    // history kept: the cancellation and the return are both in the participation's history
    expect(
      (await t.owner.query<{ event: string }>('SELECT event FROM participation_event WHERE participation_id = $1 ORDER BY created_at', [ap.p])).rows.map((x) => x.event).slice(-2),
    ).toEqual(['deal_cancelled', 'restored'])
    expect(await count('SELECT count(*) AS n FROM participation_restore WHERE participation_id = $1 AND restored_by = $2', [ap.p, reviewer2.id])).toBe(1)
    expect((await mailTo(ap.u.email)).some((m) => m.subject.startsWith('Your commitment to a deal is back on'))).toBe(true)
    expect((await restore(deal, ap.p)).json().error).toMatch(/ended when the deal was cancelled/)
    // sent: kept, N £90,000 until the recall is shown
    const s1 = await restore(deal, se.p)
    expect(s1.json()).toMatchObject({ refunds_cancelled: [], refunds_kept: [{ id: seId, state: 'sent' }] })
    expect(await heldOf(se.p)).toBe(less)
    expect((await refundAct(seId, 'cancel', reviewer2)).json().error).toMatch(/recall worked/)
    expect((await refundAct(seId, 'cancel', reviewer2, { recall_evidence: 'Bank recall REC-7 succeeded.' })).statusCode).toBe(200)
    expect(await heldOf(se.p)).toBe(se.due)
    // recorded: already off N
    const r1 = await restore(deal, re.p)
    expect(r1.json()).toMatchObject({ refunds_cancelled: [], refunds_kept: [{ id: reId, state: 'recorded' }] })
    expect(await heldOf(re.p)).toBe(less)
    // the fourth is not brought back: still cancelled, the refund waits for the exception to end
    expect(await outcomeOf(keep.p)).toBe('deal_cancelled')
    expect((await refundAct(keepId, 'approve')).json().error).toMatch(/while a payout is being sorted out/)

    // re paid only part now: the lead decides during the exception, at once
    const v = await view(deal)
    expect(v.people.find((x: { participation: string }) => x.participation === re.p)).toMatchObject({ needs_decision: true, choices: ['wait', 'include_received', 'exclude_refund'] })
    expect((await exportIt(deal)).json().error).toMatch(/the lead makes a closing decision for them/)
    expect((await decide(deal, re.p, 'include_received')).statusCode).toBe(200)
    // recalculated (the people not brought back go to Goten as out), confirmed, accepted → settled
    await confirmed(deal)
    const ok = await acceptIt(deal)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(await stateOf(deal)).toBe('settled')
    expect(await count('SELECT count(*) AS n FROM participation WHERE deal_id = $1 AND invested_minor IS NOT NULL', [deal])).toBe(3)
    expect(await outcomeOf(keep.p)).toBe('deal_cancelled')
    expect((await restore(deal, keep.p)).json().error).toMatch(/only while a payout/)
    // those not brought back go on with their refunds
    expect((await refundAct(keepId, 'approve')).statusCode).toBe(200)
  })

  it('TC-CLS-09 / TC-DEAL-06 a payout in closing_requested while a decision is still "wait": during the exception the lead decides, and it takes effect at once (an exclusion ends them with the refund to-do); outside it no decision is taken in closing', async () => {
    const deal = await liveDeal(lead, PRICED)
    const full = await signedUp(deal, '1000000')
    const fullDue = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [full.p])).rows[0]!.d
    await receive(full.p, fullDue)
    const part = await signedUp(deal, '1000000')
    await receive(part.p, '100000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, part.p, 'wait')).statusCode).toBe(200)
    expect((await payout(deal, '100000')).json().state).toBe('closing')
    // the export names them and the way out
    expect((await exportIt(deal)).json().error).toMatch(/can no longer enter the allocation: wait until it is resolved, or the lead makes a closing decision for them/)
    expect((await view(deal)).people[0]).toMatchObject({ participation: part.p, choices: ['wait', 'include_received', 'exclude_refund'] })
    // the lead only, for someone who needs it
    expect((await decide(deal, part.p, 'exclude_refund', reviewer)).json().error).toBe('Not found.')
    expect((await decide(deal, full.p, 'exclude_refund')).json().error).toMatch(/needs no decision/)
    const x = await decide(deal, part.p, 'exclude_refund')
    expect(x.statusCode, x.body).toBe(200)
    expect(x.json()).toEqual({ decision: 'exclude_refund', excluded: true })
    expect(await outcomeOf(part.p)).toBe('excluded_at_close')
    expect(await todos(part.p)).toBe(1)
    expect((await mailTo(part.u.email)).some((m) => m.subject.startsWith('Do not send money'))).toBe(true)
    // now it exports, and closes through the exception
    await confirmed(deal)
    expect((await acceptIt(deal)).statusCode).toBe(200)
    expect(await stateOf(deal)).toBe('settled')
    // stages ③ and ④ were never entered: they end with the payout all the same, each with its date
    expect((await stages(deal)).map((x) => [x.stage, x.entered, x.done])).toEqual([
      ['amounts', true, true],
      ['company_papers', true, true],
      ['signing', true, true],
      ['payout', true, true],
      ['documents', true, false],
    ])
    expect((await decide(deal, full.p, 'wait')).json().error).toMatch(/while a payout is being sorted out/)

    // a deal in closing with no exception: no decision in closing, the export says go back to live
    const { deal: plain, people } = await pricedClosing(['1000000'])
    expect((await view(plain)).people).toEqual([])
    const rc = await receiptOf(people[0]!.p)
    expect((await inject('POST', `/api/review/receipts/${rc}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    expect((await view(plain)).people[0]).toMatchObject({ needs_decision: true, choices: [] })
    expect((await decide(plain, people[0]!.p, 'exclude_refund')).json().error).toMatch(/while closing is asked for, or while a payout/)
    expect((await exportIt(plain)).json().error).toMatch(/a reviewer sends the deal back to live/)
  })
  it('TC-CLS-09 during a payout exception a decision already in effect stays: going ahead cannot become "wait"; a decision written past the route ends the confirmation', async () => {
    const deal = await liveDeal(lead, PRICED)
    const full = await signedUp(deal, '1000000')
    await receive(full.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [full.p])).rows[0]!.d)
    const part = await signedUp(deal, '1000000')
    await receive(part.p, '500000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, part.p, 'include_received')).statusCode).toBe(200)
    expect((await start(deal)).statusCode).toBe(200)
    await confirmed(deal)
    // the money went out short: a payout exception
    expect((await payout(deal, '100')).json().exception.length).toBeGreaterThan(0)
    // R-CLS-06.1: only a missing or "wait" decision is made now; going ahead already took effect
    expect((await view(deal)).people.find((x: { participation: string }) => x.participation === part.p)).toMatchObject({ decision: 'include_received', choices: [] })
    for (const d of ['wait', 'exclude_refund']) {
      const r = await decide(deal, part.p, d)
      expect(r.statusCode).toBe(409)
      expect(r.json().error).toMatch(/already in effect.*back in live/)
    }
    expect((await snapshots(deal)).map((x) => x.invalidated_at)).toEqual([null])
    // Codex r2 M3: their eligibility lapses; going ahead no longer fits but stays in effect, so excluding is still refused
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [part.u.id, clock.toISOString()])
    expect((await view(deal)).people.find((x: { participation: string }) => x.participation === part.p)).toMatchObject({ decision: 'include_received', choices: [] })
    for (const d of ['wait', 'exclude_refund']) expect((await decide(deal, part.p, d)).json().error).toMatch(/already in effect/)
    expect((await t.owner.query('SELECT outcome FROM participation WHERE id = $1', [part.p])).rows[0]).toMatchObject({ outcome: 'active' })
    await t.owner.query("UPDATE eligibility_statement SET expires_at = now() + interval '1 year' WHERE user_id = $1", [part.u.id])
    // past the route, a "wait" written for someone the confirmation allocated ends it in the same transaction
    await tx(t.app, async (c) => {
      await c.query("UPDATE closing_decision SET ended_at = clock_timestamp(), ended_why = 'replaced' WHERE participation_id = $1 AND ended_at IS NULL", [part.p])
      await c.query("INSERT INTO closing_decision (id, deal_id, participation_id, decision, decided_by) VALUES ($1, $2, $3, 'wait', $4)", [randomUUID(), deal, part.p, lead.id])
    })
    const [s] = await snapshots(deal)
    expect(s!.invalidated_at).not.toBeNull()
    expect(s!.invalidated_why).toMatch(/can no longer enter the allocation/)
    expect((await acceptIt(deal)).json().error).toBeDefined()
    expect(await stateOf(deal)).toBe('closing')
  })
  it('TC-CLS-09 during a payout exception, going ahead in effect and then no longer fitting: the hand-off refusal offers no decision the lead cannot make (Codex r3 m3)', async () => {
    const deal = await liveDeal(lead, PRICED)
    const full = await signedUp(deal, '1000000')
    await receive(full.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [full.p])).rows[0]!.d)
    const part = await signedUp(deal, '1000000')
    await receive(part.p, '500000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, part.p, 'include_received')).statusCode).toBe(200)
    expect((await start(deal)).statusCode).toBe(200)
    await confirmed(deal)
    expect((await payout(deal, '100')).json().exception.length).toBeGreaterThan(0)
    // their eligibility lapses and the confirmation ends: a fresh hand-off names them
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [part.u.id, clock.toISOString()])
    await t.owner.query("UPDATE closing_snapshot SET invalidated_at = clock_timestamp(), invalidated_why = 'Changed meanwhile.' WHERE deal_id = $1 AND invalidated_at IS NULL", [deal])
    try {
      expect((await view(deal)).people.find((x: { participation: string }) => x.participation === part.p)).toMatchObject({ decision: 'include_received', choices: [] })
      const e = (await exportIt(deal)).json().error as string
      expect(e).toMatch(/can no longer enter the allocation.*: wait until it is resolved, or once the payout is sorted out, a reviewer sends the deal back to live to decide again\./)
      expect(e).not.toMatch(/the lead makes a closing decision/)
    } finally {
      await t.owner.query("UPDATE eligibility_statement SET expires_at = now() + interval '1 year' WHERE user_id = $1", [part.u.id])
    }
  })
  it('TC-CLS-07 during a payout exception a line with no shares is refused with the ways out that wait for the money to come back (Codex r2 m1)', async () => {
    // as TC-CLS-07: Goten's highest price, the lead pays the platform fee, and a result giving T = 50p buys 0 micro-shares
    const deal = await liveDeal(lead, {
      terms: { ...draftFor('x').terms, price_is_placeholder: false, share_price_micros: '1000000000000' },
      economics: { ...(draftFor('x').economics as object), fee_payer: 'lead' },
    })
    const x = await signedUp(deal, '1000000')
    await receive(x.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [x.p])).rows[0]!.d)
    await readyToClose(deal)
    await ask(deal)
    expect((await start(deal)).statusCode).toBe(200)
    await confirmed(deal)
    expect((await payout(deal, '100')).json().exception.length).toBeGreaterThan(0)
    // the confirmation ends (planted) and the next result gives T = 50p
    await t.owner.query("UPDATE closing_snapshot SET invalidated_at = clock_timestamp(), invalidated_why = 'Changed meanwhile.' WHERE deal_id = $1 AND invalidated_at IS NULL", [deal])
    const ex = (await exportIt(deal)).json()
    expect((await importIt(deal, fakeGoten(ex.file, { targets: { [x.p]: 50n } }))).json()).toMatchObject({ can_close: true })
    const why =
      'At this share price the investment of Fay Fictional buys less than one millionth of a share, so no certificate could be issued. Exclude them and refund where the closing decisions offer it. A payout is being sorted out, so returning the deal to live to change the share price, or cancelling it, waits until a reviewer has recorded the money coming back from the company.'
    expect((await inject('GET', `/api/deals/${deal}/final-amounts`, lead)).json().refusal).toBe(why)
    const r = await confirmIt(deal, { handoff_id: ex.handoff_id, projection_hash: ex.projection_hash })
    expect([r.statusCode, r.json().error]).toEqual([409, why])
  })
  it("TC-CLS-01 the decision page shows Goten's result for each person: before an import what going ahead would give by its rules (0 = left out), after one Goten's own line", async () => {
    const deal = await liveDeal(lead, PRICED)
    const full = await signedUp(deal, '1000000')
    await receive(full.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [full.p])).rows[0]!.d)
    const part = await signedUp(deal, '1000000')
    await receive(part.p, '400000')
    // below the deal's £1,000 minimum commitment: Goten would leave them out
    const small = await signedUp(deal, '1000000')
    await receive(small.p, '50000')
    const none = await signedUp(deal, '1000000')
    await readyToClose(deal)
    await ask(deal)
    const row = async (p: string) => (await view(deal)).people.find((x: { participation: string }) => x.participation === p)
    const before = await row(part.p)
    expect(before).toMatchObject({ goten: null })
    expect(BigInt(before.expected_minor)).toBeGreaterThan(0n)
    expect(BigInt(before.expected_minor)).toBeLessThanOrEqual(400000n)
    expect(await row(small.p)).toMatchObject({ expected_minor: '0', goten: null })
    // going ahead is not open to someone who paid nothing: nothing expected
    expect(await row(none.p)).toMatchObject({ expected_minor: null, goten: null })
    expect((await decide(deal, part.p, 'include_received')).statusCode).toBe(200)
    expect((await decide(deal, small.p, 'exclude_refund')).statusCode).toBe(200)
    expect((await decide(deal, none.p, 'exclude_refund')).statusCode).toBe(200)
    // the reviewer reads the same
    const seen = (await inject('GET', `/api/review/deals/${deal}/closing-decisions`, reviewer)).json().people
    expect(seen.find((x: { participation: string }) => x.participation === part.p)).toMatchObject({ expected_minor: before.expected_minor })
    expect((await start(deal)).statusCode).toBe(200)
    // in closing, still no import: the expected figure stays
    expect(await row(part.p)).toMatchObject({ expected_minor: before.expected_minor, goten: null })
    const ex = (await exportIt(deal)).json()
    expect(await row(part.p)).toMatchObject({ goten: null })
    expect((await importIt(deal, fakeGoten(ex.file))).json()).toMatchObject({ can_close: true })
    // Goten's own line replaces the expectation, and with no scale-back it is the figure expected
    expect(await row(part.p)).toMatchObject({ expected_minor: null, goten: { allocated: true, target_minor: before.expected_minor } })
    // a newer export takes the result away again
    expect((await exportIt(deal)).statusCode).toBe(200)
    expect(await row(part.p)).toMatchObject({ expected_minor: before.expected_minor, goten: null })
  })
  it('TC-CLS-09 / TC-DEAL-06 / TC-CLS-02 a payout in closing_requested after the lead chose "exclude and refund": the decision takes effect then, so the person ends with the refund to-do and the export asks nothing more; the lead\'s mail carries stage ①', async () => {
    const deal = await liveDeal(lead, PRICED)
    const full = await signedUp(deal, '1000000')
    const fullDue = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [full.p])).rows[0]!.d
    await receive(full.p, fullDue)
    const part = await signedUp(deal, '1000000')
    await receive(part.p, '100000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, part.p, 'exclude_refund')).json()).toEqual({ decision: 'exclude_refund' })
    expect(await outcomeOf(part.p)).toBe('active')
    const before = (await mailTo(lead.email)).length
    const r = await payout(deal, '100000')
    expect(r.json(), r.body).toMatchObject({ state: 'closing' })
    expect(await outcomeOf(part.p)).toBe('excluded_at_close')
    expect(await todos(part.p)).toBe(1)
    expect(await outcomeOf(full.p)).toBe('active')
    // nobody is left to decide: the export goes ahead
    expect((await view(deal)).open).toBe(0)
    expect((await exportIt(deal)).statusCode).toBe(200)
    const mails = (await mailTo(lead.email)).slice(before).filter((m) => m.subject === 'A payout to the company was recorded on your deal')
    expect(mails).toHaveLength(1)
    expect(mails[0]!.body).toMatch(/1 investor\(s\) were excluded as you decided/)
    expect(mails[0]!.body).toMatch(/The closing task list is at stage 1 of 5/)
  })

  it('TC-CLS-09 / TC-KYC-07 a payout that excludes someone does not wait for their account, which a KYC decision holds before it takes the deal: no deadlock (Codex r5 T8)', async () => {
    const deal = await liveDeal(lead, PRICED)
    const full = await signedUp(deal, '1000000')
    await receive(full.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [full.p])).rows[0]!.d)
    const part = await signedUp(deal, '1000000')
    await receive(part.p, '100000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, part.p, 'exclude_refund')).json()).toEqual({ decision: 'exclude_refund' })
    const other = await t.app.connect()
    try {
      await other.query('BEGIN')
      // as a KYC decision on this person's entity holds their account before the deals
      await other.query('SELECT 1 FROM user_account WHERE id = $1 FOR NO KEY UPDATE', [part.u.id])
      const holder = await pidOf(other)
      let done = false
      const running = payout(deal, '100000').finally(() => (done = true))
      let blocked = false
      while (!done && !blocked) {
        blocked = await blockedOn(holder)
        if (!blocked) await new Promise((r) => setTimeout(r, 10))
      }
      expect(blocked, 'the payout waited for the account').toBe(false)
      const r = await running
      expect(r.json(), r.body).toMatchObject({ state: 'closing' })
      // what the decision takes next, the deal: free, the payout is done
      await other.query("SET LOCAL lock_timeout = '300ms'")
      await other.query('SELECT 1 FROM deal WHERE id = $1 FOR UPDATE', [deal])
      await other.query('COMMIT')
    } finally {
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
    expect(await outcomeOf(part.p)).toBe('excluded_at_close')
    // §5.6: their only part ended, so did the relationship
    expect((await t.owner.query('SELECT ended_at FROM relationship_end WHERE user_id = $1 AND ended_at IS NOT NULL', [part.u.id])).rowCount).toBe(1)
  })

  it('TC-CLS-09 the payout amount is at most the largest a deal can have, and the day the money was paid or came back is not before 2000', async () => {
    const a = await approvedSheet()
    expect((await payout(a.deal, '100000000001')).json().error).toBe('That is more than any deal can raise. Check the amount.')
    expect((await payout(a.deal, '100000', reviewer, { paid_on: '1999-12-31' })).json().error).toBe('The day the money was paid cannot be before 2000.')
    expect(await stateOf(a.deal)).toBe('closing')
    expect((await payoutRows(a.deal)).payouts).toEqual([])
    // the cap itself is a payout (an exception here, as it differs from the sheet)
    expect((await payout(a.deal, '100000000000', reviewer, { paid_on: '2000-01-01' })).json()).toMatchObject({ state: 'closing' })
    const back = await returnedIt(a.deal, reviewer2, { returned_on: '1999-12-31' })
    expect(back.json().error).toBe('The day the money was returned cannot be before 2000.')
  })

  // ---------- documents after the payout (R-CLS-05, R-CLS-05.1, R-CLS-05.2, R-PAGE-02, D5 chunk 6a) ----------

  async function settledDeal(amounts = ['1000000', '2000000'], o: { invitee?: boolean } = {}) {
    const a = await approvedSheet(amounts, o)
    const r = await payout(a.deal, await wireOf(a.deal))
    expect(r.json(), r.body).toMatchObject({ state: 'settled' })
    return a
  }
  const docsView = async (deal: string, who: Client = reviewer) => (await inject('GET', `/api/review/deals/${deal}/documents`, who)).json()
  const sendDocs = (deal: string, who: Client = reviewer) => inject('POST', `/api/review/deals/${deal}/documents/send`, who, {})
  const READY = 'Your investment documents are ready: sign in to download them and keep your own copy'
  const TAX_READY = 'A tax document for one of your investments has arrived: sign in to download it'
  const PDF = Buffer.from('%PDF-1.4\n% tax document\n')
  const addTax = (p: string, who: Client = reviewer, data: Buffer = PDF, kind = 'eis3') =>
    app.inject({
      method: 'POST',
      url: `/api/review/participations/${p}/tax-document/file?kind=${kind}&name=EIS3.pdf`,
      remoteAddress: nextIp(),
      headers: { cookie: who.cookie, 'x-csrf-token': who.csrf, 'content-type': 'application/octet-stream' },
      payload: data,
    })
  /** Someone else's file: refused as Not found, as the signed sheet is (TC-AUTHZ-01). */
  const nobody = (r: { statusCode: number; json: () => { error?: string } }) => ([404, 409].includes(r.statusCode) ? r.json().error : `status ${r.statusCode}`)
  const taxStatus = (p: string, b: object, who: Client = reviewer) => inject('POST', `/api/review/participations/${p}/tax-document`, who, b)
  /** The names stored in a zip, read from its central directory. */
  const zipNames = (z: Buffer) => {
    const out: string[] = []
    for (let i = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); i >= 0; i = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), i + 4))
      out.push(z.subarray(i + 46, i + 46 + z.readUInt16LE(i + 28)).toString('ascii'))
    return out
  }

  it('TC-CLS-06 the operator sets the wording (every required field named); from settled a reviewer with no stake sends one certificate per investor at once, none if anyone would miss a field; the investor downloads it and the portfolio shows it', async () => {
    // the wording: required fields and no unknown slot, a new version each time
    const tpl = (await inject('GET', '/api/admin/templates/certificate', admin)).json()
    expect(tpl.template).toMatchObject({ is_placeholder: true })
    expect(tpl.required).toEqual(['entity_name', 'invested', 'shares', 'share_price', 'issue_date'])
    const put = (body: string, who: Client = admin) => inject('PUT', '/api/admin/templates/certificate', who, { body })
    expect((await put('Certificate for {entity_name}: {invested}, {shares} at {share_price}.')).json().error).toMatch(/must name \{issue_date\}/)
    expect((await put('Certificate for {entity_name}: {invested}, {shares} at {share_price} on {issue_date} {sharez}.')).json().error).toMatch(/Unknown slots: \{sharez\}/)
    expect((await put('Certificate for {entity_name}: {invested}, {shares} at {share_price} on {issue_date}.', reviewer)).statusCode).toBe(403)
    const saved = await put('INVESTMENT CERTIFICATE\n{company_name} ({deal_code})\n{entity_name} invested {invested}: {shares} shares at {share_price}.\nIssued {issue_date}.')
    expect(saved.statusCode, saved.body).toBe(200)
    expect(saved.json().version).toBeGreaterThan(1)

    // before settled: nothing goes out
    const early = await atPayout(['1000000'])
    expect((await docsView(early.deal)).refusal).toMatch(/settled/)
    expect((await sendDocs(early.deal)).json().error).toMatch(/settled/)

    const a = await settledDeal()
    const [x, y] = a.people
    // the investment record carries the price once settled (R-PAGE-02)
    const rec = (await inject('GET', `/api/my/deals/${a.deal}`, x!.u)).json().investment_records[0]
    expect(rec).toMatchObject({ share_price_micros: '15000', state: 'settled' })
    expect(rec.micro_shares).not.toBeNull()
    // only a reviewer with no stake
    expect((await sendDocs(a.deal, lead)).statusCode).toBe(403)
    expect((await inject('GET', `/api/review/deals/${a.deal}/documents`, lead)).statusCode).toBe(403)
    const v = await docsView(a.deal)
    expect(v).toMatchObject({ state: 'settled', can_send: true, refusal: null, documents_sent: false })
    expect(v.investors.map((i: { participation: string }) => i.participation)).toEqual([x!.p, y!.p])
    // hostile: someone's shares gone from the confirmation → nobody's certificate, the person named with what is missing
    const keep = (await t.owner.query<{ allocation: { lines: Array<Record<string, unknown>> } }>('SELECT allocation FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL', [a.deal])).rows[0]!
      .allocation
    const broken = { ...keep, lines: keep.lines.map((l) => (l.participation === y!.p ? { ...l, micro_shares: null } : l)) }
    await t.owner.query('UPDATE closing_snapshot SET allocation = $2 WHERE deal_id = $1 AND invalidated_at IS NULL', [a.deal, JSON.stringify(broken)])
    expect((await sendDocs(a.deal)).json().error).toMatch(/No certificate can be made yet: .*\(missing the number of shares\)/)
    expect(await count('SELECT count(*) AS n FROM certificate WHERE deal_id = $1', [a.deal])).toBe(0)
    await t.owner.query('UPDATE closing_snapshot SET allocation = $2 WHERE deal_id = $1 AND invalidated_at IS NULL', [a.deal, JSON.stringify(keep)])
    // a hold stops the documents (R-CMP-01); the paid release sheet stays as it is, and nobody is told not to pay a company already paid
    const urgent = async () => (await Promise.all([reviewer, reviewer2].map((r) => mailTo(r.email)))).flat().filter((m) => m.subject.startsWith(VOIDED_URGENT)).length
    const urgentBefore = await urgent()
    expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: a.deal, reason: 'Checking the company.' })).statusCode).toBe(200)
    expect((await sendDocs(a.deal)).json().error).toMatch(/compliance hold/)
    expect(await count('SELECT count(*) AS n FROM release_sheet WHERE deal_id = $1 AND voided_at IS NULL', [a.deal])).toBe(1)
    expect(await urgent()).toBe(urgentBefore)
    const holds = (await inject('GET', '/api/holds', reviewer)).json().holds as Array<{ id: string; target_id: string | null; released_at: string | null }>
    for (const h of holds.filter((h) => !h.released_at && h.target_id === a.deal))
      expect((await inject('POST', `/api/holds/${h.id}/release`, reviewer2, {})).statusCode).toBe(200)

    const sent = await sendDocs(a.deal)
    expect(sent.statusCode, sent.body).toBe(200)
    expect(sent.json()).toEqual({ sent: 2 })
    expect((await docsView(a.deal)).documents_sent).toBe(true)
    expect((await sendDocs(a.deal)).json().error).toMatch(/already been sent/)
    for (const p of [x!, y!]) expect((await mailTo(p.u.email)).filter((m) => m.subject.startsWith(READY))).toHaveLength(1)
    // the text as issued: the investor's entity, amount, shares and price, the date
    const cert = (await t.owner.query<{ body: string; issued_on: string }>('SELECT body, issued_on::text FROM certificate WHERE participation_id = $1', [x!.p])).rows[0]!
    expect(cert.body).toContain('Seedling Ltd')
    expect(cert.body).toMatch(/invested £[\d,]+\.\d\d: [\d,.]+ shares at £0\.015\./)
    expect(cert.body).toContain(`Issued ${cert.issued_on}.`)
    await expect(t.owner.query("UPDATE certificate SET body = 'x' WHERE participation_id = $1", [x!.p])).rejects.toThrow(/only takes new rows/)
    // the investor's own: the list, the PDF; someone else's is Not found
    const docs = (await inject('GET', `/api/my/participations/${x!.p}/documents`, x!.u)).json()
    expect(docs).toMatchObject({ signed_deal_sheet: true, certificate: { issued_on: cert.issued_on }, tax_document: { status: 'not_yet' } })
    expect(docs.keep_a_copy).toMatch(/keep your own copy/)
    const pdf = await inject('GET', `/api/my/participations/${x!.p}/certificate`, x!.u)
    expect(pdf.statusCode).toBe(200)
    expect(pdf.headers['content-type']).toBe('application/pdf')
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
    expect(nobody(await inject('GET', `/api/my/participations/${x!.p}/certificate`, y!.u))).toBe('Not found.')
    expect(nobody(await inject('GET', `/api/my/participations/${x!.p}/documents`, y!.u))).toBe('Not found.')
    // the portfolio list shows it
    const mine = (await inject('GET', '/api/my/participations', x!.u)).json()
    expect(mine.participations ?? mine).toEqual(expect.arrayContaining([expect.objectContaining({ id: x!.p, certificate: true, tax_document: 'not_yet' })]))
    // someone who already has a certificate keeps it and gets no second one; the others get theirs
    const b = await settledDeal()
    await t.owner.query(
      `INSERT INTO certificate (id, participation_id, deal_id, snapshot_id, template_id, body, body_sha256, issued_on, issued_by)
       SELECT gen_random_uuid(), $1, $2, s.id, (SELECT id FROM document_template WHERE kind = 'certificate' ORDER BY version DESC LIMIT 1), 'Issued earlier', repeat('0', 64), current_date, $3
         FROM closing_snapshot s WHERE s.deal_id = $2 AND s.invalidated_at IS NULL`,
      [b.people[0]!.p, b.deal, reviewer.id],
    )
    expect((await docsView(b.deal)).can_send).toBe(true)
    expect((await sendDocs(b.deal)).json()).toEqual({ sent: 1 })
    expect((await t.owner.query<{ body: string }>('SELECT body FROM certificate WHERE participation_id = $1', [b.people[0]!.p])).rows.map((r) => r.body)).toEqual(['Issued earlier'])
    expect((await mailTo(b.people[0]!.u.email)).filter((m) => m.subject.startsWith(READY))).toHaveLength(0)
    expect((await mailTo(b.people[1]!.u.email)).filter((m) => m.subject.startsWith(READY))).toHaveLength(1)

    // hostile: a wording within its own limit whose slots, filled in, make more text than one PDF takes. Refused before
    // anything is stored, on the page too, with the way out: shorter wording, and then the same deal goes out
    const c = await settledDeal(['1000000'])
    await t.owner.query("UPDATE legal_entity_version SET fields = jsonb_set(fields, '{full_name}', to_jsonb(repeat('N', 200))) WHERE entity_id = $1", [c.people[0]!.entity])
    const long = `INVESTMENT CERTIFICATE {invested} {shares} {share_price} {issue_date}\n${'{entity_name} '.repeat(7000)}`
    expect(long.length).toBeLessThan(100_000)
    expect((await put(long)).statusCode).toBe(200)
    const tooLong = 'The certificate wording is too long once the details are filled in. Ask an admin to save shorter wording.'
    expect(await docsView(c.deal)).toMatchObject({ can_send: false, refusal: tooLong })
    expect((await sendDocs(c.deal)).json().error).toBe(tooLong)
    expect(await count('SELECT count(*) AS n FROM certificate WHERE deal_id = $1', [c.deal])).toBe(0)
    expect((await mailTo(c.people[0]!.u.email)).filter((m) => m.subject.startsWith(READY))).toHaveLength(0)
    expect((await put('INVESTMENT CERTIFICATE\n{company_name} ({deal_code})\n{entity_name} invested {invested}: {shares} shares at {share_price}.\nIssued {issue_date}.')).statusCode).toBe(200)
    expect((await sendDocs(c.deal)).json()).toEqual({ sent: 1 })
    expect((await inject('GET', `/api/my/participations/${c.people[0]!.p}/certificate`, c.people[0]!.u)).statusCode).toBe(200)
  })

  it('TC-CLS-10 the tax slot: not yet, expected on a date, arrived with a transactional mail (no personal fields); still downloadable after the statement lapses; nobody else gets it; everything in one download', async () => {
    const a = await settledDeal(['1000000'])
    const x = a.people[0]!
    const other = (await settledDeal(['1000000'])).people[0]!
    expect((await docsView(a.deal)).investors[0].tax_document).toMatchObject({ status: 'not_yet' })
    // hostile: a past date, a lead, a deal not yet paid, a file that is not a PDF or image
    expect((await taxStatus(x.p, { kind: 'eis3', status: 'expected', expected_on: '2020-01-01' })).json().error).toMatch(/passed/)
    expect((await taxStatus(x.p, { kind: 'eis3', status: 'expected', expected_on: '2026-02-30x' })).statusCode).toBe(400)
    // a day the calendar does not have is refused with the reason, not by the database (§5.8); nothing is stored
    for (const bad of ['2027-02-31', '2027-13-01', '2027-00-01'])
      expect((await taxStatus(x.p, { kind: 'eis3', status: 'expected', expected_on: bad })).json()).toEqual({ error: 'Give the date it is expected.' })
    expect(await count('SELECT count(*) AS n FROM tax_document WHERE participation_id = $1', [x.p])).toBe(0)
    expect((await taxStatus(x.p, { kind: 'eis3', status: 'expected', expected_on: '2099-03-01' }, lead)).statusCode).toBe(403)
    expect((await addTax(x.p, lead)).statusCode).toBe(403)
    // refused before the body is read: a large file from someone who is not a reviewer is never held
    expect((await addTax(x.p, lead, Buffer.alloc(15 * 1024 * 1024 + 1, 0x25))).statusCode).toBe(403)
    expect((await addTax(x.p, reviewer, Buffer.from('not a pdf'))).statusCode).toBe(415)
    const closing = await atPayout(['1000000'])
    expect((await taxStatus(closing.people[0]!.p, { kind: 'eis3', status: 'expected', expected_on: '2099-03-01' })).json().error).toMatch(/company is paid/)
    expect((await addTax(closing.people[0]!.p)).json().error).toMatch(/company is paid/)
    // expected
    const ex = await taxStatus(x.p, { kind: 'eis3', status: 'expected', expected_on: '2099-03-01' })
    expect(ex.statusCode, ex.body).toBe(200)
    expect((await inject('GET', `/api/my/participations/${x.p}/documents`, x.u)).json().tax_document).toEqual({ kind: 'eis3', status: 'expected', expected_on: '2099-03-01' })
    expect((await inject('GET', `/api/my/participations/${x.p}/tax-document`, x.u)).statusCode).toBe(404)
    const before = (await mailTo(x.u.email)).length
    // arrived: one mail with fixed words that name nobody and nothing
    const up = await addTax(x.p)
    expect(up.statusCode, up.body).toBe(200)
    const mails = (await mailTo(x.u.email)).slice(before)
    expect(mails.map((m) => m.subject.replace(/ \(deal \w+\)$/, ''))).toEqual([TAX_READY])
    const name = (await t.owner.query<{ name: string }>('SELECT name FROM user_account WHERE id = $1', [x.u.id])).rows[0]!.name
    for (const seed of [name, 'Seedling', '10,000', 'EIS3.pdf']) expect(mails[0]!.body).not.toContain(seed)
    expect((await docsView(a.deal)).investors[0].tax_document).toMatchObject({ kind: 'eis3', status: 'ready' })
    // arrived stays arrived
    expect((await taxStatus(x.p, { kind: 'eis3', status: 'expected', expected_on: '2099-03-01' })).json().error).toMatch(/already arrived/)
    expect((await taxStatus(x.p, { kind: 'eis3', status: 'not_yet' })).json().error).toMatch(/already arrived/)
    // the statement lapses: the file is still the investor's (R-CLS-05, §5.5)
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [x.u.id, clock.toISOString()])
    const got = await inject('GET', `/api/my/participations/${x.p}/tax-document`, x.u)
    expect(got.statusCode).toBe(200)
    expect(got.rawPayload.equals(PDF)).toBe(true)
    expect(nobody(await inject('GET', `/api/my/participations/${x.p}/tax-document`, other.u))).toBe('Not found.')
    expect(nobody(await inject('GET', `/api/my/participations/${x.p}/documents/all`, other.u))).toBe('Not found.')
    // the reviewer can look at what was uploaded
    expect((await inject('GET', `/api/review/participations/${x.p}/tax-document/file`, reviewer)).rawPayload.equals(PDF)).toBe(true)
    // everything in one download: the signed sheet and the tax document (no certificate sent yet)
    const all = await inject('GET', `/api/my/participations/${x.p}/documents/all`, x.u)
    expect(all.statusCode).toBe(200)
    expect(all.headers['content-type']).toBe('application/zip')
    expect(zipNames(all.rawPayload)).toEqual(['deal-sheet.pdf', 'tax-document.pdf'])
    expect((await sendDocs(a.deal)).statusCode).toBe(200)
    expect(zipNames((await inject('GET', `/api/my/participations/${x.p}/documents/all`, x.u)).rawPayload)).toEqual([
      'deal-sheet.pdf',
      'investment-certificate.pdf',
      'tax-document.pdf',
    ])
    // a corrected file replaces it and tells the investor again
    expect((await addTax(x.p, reviewer, Buffer.from('%PDF-1.4\n% corrected\n'))).statusCode).toBe(200)
    expect((await mailTo(x.u.email)).filter((m) => m.subject.startsWith(TAX_READY))).toHaveLength(2)
    expect((await inject('GET', `/api/my/participations/${x.p}/tax-document`, x.u)).rawPayload.toString()).toContain('corrected')
    await expect(t.owner.query("UPDATE tax_document SET status = 'not_yet' WHERE participation_id = $1", [x.p])).rejects.toThrow(/only takes new rows/)
    // storage loses the tax file: the one download says which file and what to do, not a zip without it (Codex r1 #21); the others still download alone
    const UNREAD = { error: 'The tax document could not be read just now, so the files were not put together. Try again later, or download each file on its own.' }
    // Codex r2 m3: a read that fails otherwise (here a key the storage refuses, then a key that does not decrypt) says the same
    const kept = (await t.owner.query<{ storage_key: string; wrapped_key: Buffer }>("SELECT storage_key, wrapped_key FROM stored_file WHERE scope = 'tax_document' AND owner_id = $1 AND removed_at IS NULL", [x.p])).rows[0]!
    await t.owner.query("UPDATE stored_file SET storage_key = '../outside' WHERE scope = 'tax_document' AND owner_id = $1 AND removed_at IS NULL", [x.p])
    const refused = await inject('GET', `/api/my/participations/${x.p}/documents/all`, x.u)
    expect([refused.statusCode, refused.json()]).toEqual([503, UNREAD])
    await t.owner.query("UPDATE stored_file SET storage_key = $2, wrapped_key = '\\x00' WHERE scope = 'tax_document' AND owner_id = $1 AND removed_at IS NULL", [x.p, kept.storage_key])
    const sealed = await inject('GET', `/api/my/participations/${x.p}/documents/all`, x.u)
    expect([sealed.statusCode, sealed.json()]).toEqual([503, UNREAD])
    await t.owner.query("UPDATE stored_file SET wrapped_key = $2 WHERE scope = 'tax_document' AND owner_id = $1 AND removed_at IS NULL", [x.p, kept.wrapped_key])
    expect((await inject('GET', `/api/my/participations/${x.p}/documents/all`, x.u)).statusCode).toBe(200)
    await t.owner.query("UPDATE stored_file SET storage_key = 'gone/' || id WHERE scope = 'tax_document' AND owner_id = $1", [x.p])
    const short = await inject('GET', `/api/my/participations/${x.p}/documents/all`, x.u)
    expect([short.statusCode, short.json()]).toEqual([503, UNREAD])
    expect((await inject('GET', `/api/my/participations/${x.p}/tax-document`, x.u)).statusCode).toBe(404)
    expect((await inject('GET', `/api/my/participations/${x.p}/certificate`, x.u)).statusCode).toBe(200)
  })

  it('TC-GATE-11 R-PAGE-05 once confirmed, a lapsed statement or a hold leaves the own record on the list with the company only, and the record, the certificate and the tax file still download; someone only invited gets the neutral row', async () => {
    const a = await settledDeal(['1000000'], { invitee: true })
    const x = a.people[0]!
    expect((await addTax(x.p)).statusCode).toBe(200)
    expect((await sendDocs(a.deal)).statusCode).toBe(200)
    const rowOf = async (u: Client) => (await inject('GET', '/api/my/deals', u)).json().deals.find((r: { deal_id: string }) => r.deal_id === a.deal)
    const files = async () => [
      (await inject('GET', `/api/my/participations/${x.p}/certificate`, x.u)).statusCode,
      (await inject('GET', `/api/my/participations/${x.p}/tax-document`, x.u)).statusCode,
      (await inject('GET', `/api/my/participations/${x.p}/documents/all`, x.u)).statusCode,
    ]
    // settled: the deal's title and terms no longer show on the list, only what they hold, by the company (Codex r1 #14)
    expect(await rowOf(x.u)).toEqual(expect.objectContaining({ visible: false, record: true, company: 'Seedling Ltd', name: null, note: null }))
    // the statement lapses: no deal page, but what they hold still shows by the company, with no deal name or terms
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [x.u.id, clock.toISOString()])
    expect(await rowOf(x.u)).toEqual(expect.objectContaining({ visible: false, record: true, company: 'Seedling Ltd', name: null, note: null }))
    const page = (await inject('GET', `/api/my/deals/${a.deal}`, x.u)).json()
    expect(page.investment_records).toEqual([expect.objectContaining({ participation: x.p, company: 'Seedling Ltd' })])
    expect(page.terms).toBeUndefined()
    expect(await files()).toEqual([200, 200, 200])
    // the same person under a hold, statement renewed: the record and the files are still theirs
    await t.owner.query("UPDATE eligibility_statement SET expires_at = now() + interval '1 year' WHERE user_id = $1", [x.u.id])
    await holdDeal(a.deal)
    expect(await rowOf(x.u)).toEqual(expect.objectContaining({ visible: false, record: true, company: 'Seedling Ltd', name: null, note: null }))
    const held = (await inject('GET', `/api/my/deals/${a.deal}`, x.u)).json()
    expect(held).toMatchObject({ held: true, investment_records: [expect.objectContaining({ participation: x.p, company: 'Seedling Ltd' })] })
    expect(await files()).toEqual([200, 200, 200])
    // someone only invited, under the same hold: the neutral row, no company
    expect(await rowOf(a.invitee!)).toMatchObject({ visible: false, record: false, company: null, note: expect.any(String) })
    await releaseHolds(a.deal)
  })
  it("TC-GATE-11 the pack's option to show the price before close: hidden by default while closing; with the option, the record and the key terms carry it", async () => {
    const { deal, people } = await pricedClosing(['1000000'])
    await confirmed(deal)
    const x = people[0]!
    const page = async () => (await inject('GET', `/api/my/deals/${deal}`, x.u)).json()
    expect((await page()).investment_records[0]).toMatchObject({ share_price_micros: null, micro_shares: null, state: 'closing' })
    // the same pack with the option on, as a new version
    const pack = (await t.owner.query<{ key: string; regime: string; content: Record<string, unknown> }>('SELECT p.key, p.regime, p.content FROM regime_pack p JOIN deal d ON d.pack_id = p.id WHERE d.id = $1', [deal])).rows[0]!
    expect(pack.content.show_price_before_close).toBe(false)
    const content = JSON.stringify({ ...pack.content, show_price_before_close: true })
    const id = (
      await t.owner.query<{ id: string }>(
        "INSERT INTO regime_pack (id, key, version, regime, content, content_sha256) SELECT gen_random_uuid(), $1, max(version) + 1, $2, $3::text::jsonb, encode(sha256(convert_to($3::text, 'UTF8')), 'hex') FROM regime_pack WHERE key = $1 RETURNING id",
        [pack.key, pack.regime, content],
      )
    ).rows[0]!.id
    await t.owner.query('UPDATE deal SET pack_id = $2 WHERE id = $1', [deal, id])
    const rec = (await page()).investment_records[0]
    expect(rec).toMatchObject({ share_price_micros: '15000', state: 'closing' })
    expect(rec.micro_shares).not.toBeNull()
    // a live deal's page: the key terms leave the price out, unless the pack shows it
    const live = await liveDeal(lead, PRICED)
    const y = await investor(live)
    expect((await inject('GET', `/api/my/deals/${live}`, y.u)).json().key_terms.share_price_micros).toBeUndefined()
    await t.owner.query('UPDATE deal SET pack_id = $2 WHERE id = $1', [live, id])
    expect((await inject('GET', `/api/my/deals/${live}`, y.u)).json().key_terms.share_price_micros).toBe('15000')
  })

  // ---------- closing the deal, the view after it, company updates (R-CLS-02 ⑤, R-ADM-12, R-ADM-13, R-COM-05, D5 chunk 6b) ----------

  const closeDeal = (deal: string, who: Client = reviewer) => inject('POST', `/api/review/deals/${deal}/close`, who, {})
  const afterClose = (deal: string, who: Client = lead) => inject('GET', `/api/deals/${deal}/after-close`, who)
  const AGREEMENT = Buffer.from('%PDF-1.4\n% signed investment agreement\n')
  const addAgreement = (deal: string, who: Client = reviewer, data: Buffer = AGREEMENT) =>
    app.inject({
      method: 'POST',
      url: `/api/review/deals/${deal}/signed-agreement?name=Signed%20agreement.pdf`,
      remoteAddress: nextIp(),
      headers: { cookie: who.cookie, 'x-csrf-token': who.csrf, 'content-type': 'application/octet-stream' },
      payload: data,
    })
  const holdDeal = async (deal: string) => expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Checking the company.' })).statusCode).toBe(200)
  async function releaseHolds(deal: string) {
    const holds = (await inject('GET', '/api/holds', reviewer)).json().holds as Array<{ id: string; target_id: string | null; released_at: string | null }>
    for (const h of holds.filter((h) => !h.released_at && h.target_id === deal)) expect((await inject('POST', `/api/holds/${h.id}/release`, reviewer2, {})).statusCode).toBe(200)
  }
  const prepareNow = async (deal: string) => prepareSheet(deal, seenOn(await sheetView(deal)))
  Object.assign(d5, { pricedClosing, confirmed, settledDeal, sendDocs, closeDeal, addTax, addAgreement, approvedSheet, payout, returnedIt, returnOne })
  Object.assign(d5, { prepareNow, wireOf, acceptIt })

  it('TC-ADM-06 closing progress to the end; closed only with the documents out and the list ticked; after the payout the lead sees received, final fees, final investment and carry per investor; no more invitations; the signed agreement in the files area for the lead and the investors only', async () => {
    // before the payout: no view after closing, no agreement
    const early = await atPayout(['1000000'])
    expect((await afterClose(early.deal)).json().error).toBe('This view is there once the company has been paid.')
    expect((await addAgreement(early.deal)).json().error).toBe('The signed agreement is added once the company has been paid.')
    expect((await closeDeal(early.deal)).json().error).toBe('That cannot be done to a deal in this state.')

    const a = await settledDeal(['1000000', '2000000'], { invitee: true })
    const [x, y] = a.people
    // the view, from settled: one row per investor, each figure from the ledger and the confirmation
    const lines = (
      await t.owner.query<{ allocation: { lines: Array<{ participation: string; invested_minor: string; own_fee_minor: string; platform_fee_share_minor: string }> } }>(
        'SELECT allocation FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL',
        [a.deal],
      )
    ).rows[0]!.allocation.lines
    const v = (await afterClose(a.deal)).json()
    expect(v).toMatchObject({ state: 'settled', can_invite: false, company_updates: false, signed_agreement: null })
    expect(v.people.map((p: { participation: string }) => p.participation)).toEqual([x!.p, y!.p])
    for (const [n, p] of [x!, y!].entries()) {
      const l = lines.find((l) => l.participation === p.p)!
      expect(v.people[n]).toMatchObject({
        received_minor: p.due,
        invested_minor: l.invested_minor,
        final_fees_minor: String(BigInt(l.own_fee_minor) + BigInt(l.platform_fee_share_minor)),
        carry_bps: 2000,
      })
      expect(BigInt(v.people[n].invested_minor) + BigInt(v.people[n].final_fees_minor)).toBeLessThanOrEqual(BigInt(p.due))
    }
    expect(v.totals.received_minor).toBe(String(BigInt(x!.due) + BigInt(y!.due)))
    expect(v.totals.invested_minor).toBe(String(lines.filter((l) => [x!.p, y!.p].includes(l.participation)).reduce((s, l) => s + BigInt(l.invested_minor), 0n)))
    // the lead's only: an investor and a reviewer do not get it
    expect(nobody(await afterClose(a.deal, x!.u))).toBe('Not found.')

    // closing: a reviewer with no stake, the documents out first
    expect((await closeDeal(a.deal, lead)).statusCode).toBe(403)
    expect((await closeDeal(a.deal)).json().error).toBe('Send the documents to the investors first.')
    expect((await sendDocs(a.deal)).statusCode).toBe(200)
    // hostile: a stage before ⑤ not ticked (only one stage is current, so ⑤ steps back with it)
    const list = `(SELECT id FROM closing_task_list WHERE deal_id = $1 AND ended_at IS NULL)`
    const keep = (await t.owner.query<{ entered_at: Date; expected_by: Date }>(`SELECT entered_at, expected_by FROM closing_task WHERE stage = 'documents' AND list_id = ${list}`, [a.deal])).rows[0]!
    await t.owner.query(`UPDATE closing_task SET entered_at = NULL, expected_by = NULL WHERE stage = 'documents' AND list_id = ${list}`, [a.deal])
    await t.owner.query(`UPDATE closing_task SET done_at = NULL, done_by = NULL WHERE stage = 'signing' AND list_id = ${list}`, [a.deal])
    expect((await closeDeal(a.deal)).json().error).toBe('Tick every item on the closing task list first.')
    await t.owner.query(`UPDATE closing_task SET done_at = clock_timestamp(), done_by = $2 WHERE stage = 'signing' AND list_id = ${list}`, [a.deal, reviewer.id])
    await t.owner.query(`UPDATE closing_task SET entered_at = $2, expected_by = $3 WHERE stage = 'documents' AND list_id = ${list}`, [a.deal, keep.entered_at, keep.expected_by])
    const leadMails = (await mailTo(lead.email)).length
    const c = await closeDeal(a.deal)
    expect(c.statusCode, c.body).toBe(200)
    expect(c.json()).toEqual({ state: 'closed' })
    expect(await stateOf(a.deal)).toBe('closed')
    expect((await closeDeal(a.deal)).json().error).toBe('That cannot be done to a deal in this state.')
    // R-ADM-12: the closing progress, every stage done, ⑤ with the close; the lead is told
    expect((await stages(a.deal)).every((s) => s.entered && s.done)).toBe(true)
    const progress = (await inject('GET', `/api/deals/${a.deal}/closing-tasks`, lead)).json()
    expect(progress.tasks.map((s: { status: string }) => s.status)).toEqual(['done', 'done', 'done', 'done', 'done'])
    expect((await mailTo(lead.email)).slice(leadMails).map((m) => m.subject)).toEqual([expect.stringMatching(/^Your deal is closed/)])
    expect((await afterClose(a.deal)).json()).toMatchObject({ state: 'closed', company_updates: true })

    // no more invitations
    const link = (await links(a.deal))[0]!.id
    expect((await inject('POST', `/api/deals/${a.deal}/targeted`, lead, { email: unique('late'), link_id: link })).json().error).toBe(
      'Invitations can be sent only while the deal is live.',
    )

    // the signed agreement: a reviewer adds it; the lead and the investors see it, a lapsed statement or a hold changes nothing
    expect((await addAgreement(a.deal, lead)).statusCode).toBe(403)
    expect((await addAgreement(a.deal, lead, Buffer.alloc(15 * 1024 * 1024 + 1, 0x25))).statusCode).toBe(403)
    expect((await addAgreement(a.deal, reviewer, Buffer.from('not a pdf'))).statusCode).toBe(415)
    expect((await inject('GET', `/api/deals/${a.deal}/signed-agreement`, lead)).statusCode).toBe(404)
    expect((await inject('GET', `/api/review/deals/${a.deal}/documents`, reviewer)).json().signed_agreement).toBeNull()
    const up = await addAgreement(a.deal)
    expect(up.statusCode, up.body).toBe(200)
    expect((await afterClose(a.deal)).json().signed_agreement).toMatchObject({ name: 'Signed agreement.pdf' })
    expect((await inject('GET', `/api/review/deals/${a.deal}/documents`, reviewer)).json().signed_agreement).toMatchObject({ name: 'Signed agreement.pdf' })
    expect((await inject('GET', `/api/deals/${a.deal}/signed-agreement`, lead)).rawPayload.equals(AGREEMENT)).toBe(true)
    expect((await inject('GET', `/api/review/deals/${a.deal}/signed-agreement`, reviewer)).rawPayload.equals(AGREEMENT)).toBe(true)
    expect(nobody(await inject('GET', `/api/deals/${a.deal}/signed-agreement`, x!.u))).toBe('Not found.')
    expect((await inject('GET', `/api/my/participations/${x!.p}/documents`, x!.u)).json().signed_agreement).toMatchObject({ name: 'Signed agreement.pdf' })
    await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [x!.u.id, clock.toISOString()])
    await holdDeal(a.deal)
    expect((await inject('GET', `/api/my/participations/${x!.p}/signed-agreement`, x!.u)).rawPayload.equals(AGREEMENT)).toBe(true)
    expect(zipNames((await inject('GET', `/api/my/participations/${x!.p}/documents/all`, x!.u)).rawPayload)).toEqual([
      'deal-sheet.pdf',
      'investment-certificate.pdf',
      'signed-agreement.pdf',
    ])
    await releaseHolds(a.deal)
    // someone else's participation is Not found; someone who never invested has nothing to open
    expect(nobody(await inject('GET', `/api/my/participations/${x!.p}/signed-agreement`, y!.u))).toBe('Not found.')
    const other = (await settledDeal(['1000000'])).people[0]!
    expect((await inject('GET', `/api/my/participations/${other.p}/signed-agreement`, other.u)).statusCode).toBe(404)
    expect((await inject('GET', `/api/my/participations/${other.p}/documents`, other.u)).json().signed_agreement).toBeNull()
    // a corrected file replaces it; the first stays on record
    const fixed = Buffer.from('%PDF-1.4\n% corrected agreement\n')
    expect((await addAgreement(a.deal, reviewer, fixed)).statusCode).toBe(200)
    expect((await inject('GET', `/api/my/participations/${y!.p}/signed-agreement`, y!.u)).rawPayload.equals(fixed)).toBe(true)
    expect(await count("SELECT count(*) AS n FROM stored_file WHERE scope = 'signed_agreement' AND owner_id = $1", [a.deal])).toBe(2)
  })

  /** The lead's identity check rows, to run them out and put them back (the lead is shared by every test). */
  async function leadKycLapse() {
    const entity = leadEntities.get(lead.id)!
    const rows = (await t.owner.query<{ id: string; e: string | null }>("SELECT id, to_char(expires_on, 'YYYY-MM-DD') AS e FROM kyc_case WHERE entity_id = $1", [entity])).rows
    await t.owner.query("UPDATE kyc_case SET expires_on = '2026-01-01' WHERE entity_id = $1", [entity])
    return async () => {
      for (const r of rows) await t.owner.query('UPDATE kyc_case SET expires_on = $2 WHERE id = $1', [r.id, r.e])
    }
  }
  const LEAD_KYC = 'The lead has not passed identity checks.'
  const NOT_SETTLED = 'The documents go out once the payout is recorded and the deal is settled.'

  it('TC-STAT-06 while closing is asked for, someone not paid in full waits on the lead until the lead has decided for them ("wait" is not a decision, nor one that no longer fits)', async () => {
    const deal = await liveDeal(lead, PRICED)
    const full = await signedUp(deal, '1000000')
    await receive(full.p, (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [full.p])).rows[0]!.d)
    const part = await signedUp(deal, '1000000')
    await receive(part.p, '400000')
    const none = await signedUp(deal, '1000000')
    const waits = async (x: { p: string }) =>
      ((await inject('GET', `/api/deals/${deal}/panel`, lead)).json().rows as Array<{ participation_id: string; waiting: string | null }>).find(
        (r) => r.participation_id === x.p,
      )!.waiting
    expect([await waits(part), await waits(none)]).toEqual(['investor', 'investor'])
    await readyToClose(deal)
    await ask(deal)
    expect([await waits(full), await waits(part), await waits(none)]).toEqual([null, 'lead', 'lead'])
    expect((await decide(deal, part.p, 'wait')).statusCode).toBe(200)
    expect(await waits(part)).toBe('lead')
    expect((await decide(deal, part.p, 'include_received')).statusCode).toBe(200)
    expect((await decide(deal, none.p, 'exclude_refund')).statusCode).toBe(200)
    expect([await waits(part), await waits(none)]).toEqual(['investor', 'investor'])
    // the money that arrived is reversed: going ahead with it no longer fits, so it is the lead's again
    const rc = await receiptOf(part.p)
    expect((await inject('POST', `/api/review/receipts/${rc}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    expect(await waits(part)).toBe('lead')
  })
  it('TC-STAT-01 Invested only once the deal is closed: from confirming the final amounts each status sets what is held against the cash the allocation uses, so a part-payer going ahead owes nothing more; the reviewer and the lead read the same', async () => {
    const deal = await liveDeal(lead, PRICED)
    const full = await signedUp(deal, '1000000')
    const fullDue = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [full.p])).rows[0]!.d
    await receive(full.p, fullDue)
    const part = await signedUp(deal, '1000000')
    await receive(part.p, '400000')
    await readyToClose(deal)
    await ask(deal)
    expect((await decide(deal, part.p, 'include_received')).statusCode).toBe(200)
    expect((await start(deal)).statusCode).toBe(200)
    const mine = async (x: { u: Client }) => (await inject('GET', `/api/my/deals/${deal}`, x.u)).json().participations[0].status
    const staff = async (x: { p: string }) =>
      (await inject('GET', `/api/review/deals/${deal}/participations`, reviewer)).json().participations.find((r: { id: string }) => r.id === x.p).status
    const panel = async () => (await inject('GET', `/api/deals/${deal}/panel`, lead)).json().rows as Array<{ participation_id: string; status: string }>
    const panelOf = async (x: { p: string }) => (await panel()).find((r) => r.participation_id === x.p)?.status
    const all = async (x: { p: string }) => [await staff(x), await panelOf(x)]
    expect([await mine(part), ...(await all(part))]).toEqual(['part_paid', 'part_paid', 'part_paid'])
    await confirmed(deal)
    // what the confirmed allocation uses, as C-FEE-4 counts after confirming
    const used = async (p: string) =>
      (await t.owner.query<{ c: string }>('SELECT cash_consumed_minor::text AS c FROM participation WHERE id = $1', [p])).rows[0]!.c
    expect(await used(part.p)).toBe('400000')
    const fullNow = BigInt(fullDue) > BigInt(await used(full.p)) ? 'refund_due' : 'funded'
    expect(await all(part)).toEqual(['funded', 'funded'])
    expect(await all(full)).toEqual([fullNow, fullNow])
    // through the payout to settled: still not invested
    expect((await giveBank(deal, ACCOUNT)).statusCode).toBe(200)
    const version = (await t.owner.query<{ v: number }>('SELECT max(version) AS v FROM investee_bank_account WHERE deal_id = $1', [deal])).rows[0]!.v
    expect((await decideBank(deal, version, { decision: 'verify', note: 'Called the company on the number in its filings.' })).statusCode).toBe(200)
    expect((await advance(deal, 'company_papers')).statusCode).toBe(200)
    expect((await advance(deal, 'signing')).statusCode).toBe(200)
    const sheet = await prepareSheet(deal, seenOn(await sheetView(deal)))
    expect(sheet.statusCode, sheet.body).toBe(200)
    expect((await approveSheet(sheet.json().id)).statusCode).toBe(200)
    expect((await payout(deal, await wireOf(deal))).json()).toMatchObject({ state: 'settled' })
    expect(await all(part)).toEqual(['funded', 'funded'])
    // closed: Invested for both, everywhere
    expect((await sendDocs(deal)).statusCode).toBe(200)
    expect((await closeDeal(deal)).statusCode).toBe(200)
    expect(await all(part)).toEqual(['invested', 'invested'])
    expect(await all(full)).toEqual(['invested', 'invested'])
  })
  it("TC-DEAL-05 the lead's identity check runs out before the payout: the payout is an exception naming it, and no documents go out; once settled, it running out stops neither the documents nor closing", async () => {
    const a = await approvedSheet(['1000000'])
    let restore = await leadKycLapse()
    try {
      const r = await payout(a.deal, await wireOf(a.deal))
      expect(r.json(), r.body).toMatchObject({ state: 'closing', exception: [LEAD_KYC] })
      expect((await sendDocs(a.deal)).json().error).toBe(NOT_SETTLED)
    } finally {
      await restore()
    }
    const b = await settledDeal(['1000000'])
    restore = await leadKycLapse()
    try {
      expect((await sendDocs(b.deal)).json()).toEqual({ sent: 1 })
      expect((await closeDeal(b.deal)).json()).toEqual({ state: 'closed' })
    } finally {
      await restore()
    }
  })

  it("TC-CLS-09 after approval the lead's identity check and an investor's statement run out: the payout is an exception naming both, no documents meanwhile; recalculated and confirmed again, then accepted, the certificate carries the new amount; a sheet voided before the payout is an exception too", async () => {
    const a = await approvedSheet()
    const x = a.people[0]!
    const until = (await t.owner.query<{ e: Date }>('SELECT max(expires_at) AS e FROM eligibility_statement WHERE user_id = $1', [x.u.id])).rows[0]!.e
    const restore = await leadKycLapse()
    let r
    try {
      await t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [x.u.id, clock.toISOString()])
      r = await payout(a.deal, await wireOf(a.deal))
      expect(r.json().exception).toEqual([LEAD_KYC, 'Some people in the allocation can no longer enter it.'])
      expect((await sendDocs(a.deal)).json().error).toBe(NOT_SETTLED)
    } finally {
      await restore()
      await t.owner.query('UPDATE eligibility_statement SET expires_at = $2 WHERE user_id = $1', [x.u.id, until])
    }
    // during the exception half of x's money bounces: the lead goes ahead with what arrived, a new confirmation, accepted
    const investedOf = async () =>
      (
        await t.owner.query<{ m: string }>(
          "SELECT l->>'invested_minor' AS m FROM closing_snapshot s, jsonb_array_elements(s.allocation->'lines') l WHERE s.deal_id = $1 AND s.invalidated_at IS NULL AND l->>'participation' = $2",
          [a.deal, x.p],
        )
      ).rows[0]!.m
    const before = await investedOf()
    const rc = await receiptOf(x.p)
    expect((await inject('POST', `/api/review/receipts/${rc}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    await receive(x.p, String(BigInt(x.due) / 2n))
    expect((await decide(a.deal, x.p, 'include_received')).statusCode).toBe(200)
    await confirmed(a.deal)
    const after = await investedOf()
    expect(BigInt(after)).toBeLessThan(BigInt(before))
    expect((await acceptIt(a.deal)).statusCode).toBe(200)
    expect((await sendDocs(a.deal)).json()).toEqual({ sent: 2 })
    const pounds = (m: string) => `£${(BigInt(m) / 100n).toLocaleString('en-GB')}.${String(BigInt(m) % 100n).padStart(2, '0')}`
    const cert = (await t.owner.query<{ body: string }>('SELECT body FROM certificate WHERE participation_id = $1', [x.p])).rows[0]!.body
    // the amount as printed, whichever wording is current (the shipped one, or the one TC-CLS-06 saves)
    expect(cert).toContain(pounds(after))
    expect(cert).not.toContain(pounds(before))
    expect((await t.owner.query('SELECT invested_minor::text AS m FROM participation WHERE id = $1', [x.p])).rows[0].m).toBe(after)

    // a new company account voids the approved sheet; a payout then is an exception for want of one
    const b = await approvedSheet(['1000000'])
    expect((await giveBank(b.deal, { holder: 'SEEDLING LTD', account_fields: { iban: 'GB00TEST00000000000000' } })).statusCode).toBe(200)
    expect((await sheetRow(b.sheet)).void_reason).toBe('The lead gave a new bank account for the company.')
    expect((await payout(b.deal, await wireOf(b.deal))).json()).toMatchObject({ state: 'closing', exception: ['There is no approved release sheet.'] })
  })

  it("TC-ADM-06 an assigned member reads the lead's closing views and downloads the signed agreement; writes and the company's people list stay with the lead; an outsider sees nothing", async () => {
    const a = await settledDeal(['1000000'])
    expect((await addAgreement(a.deal)).statusCode).toBe(200)
    const member = await person(unique('member'))
    const outsider = await person(unique('outsider'))
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [a.deal, member.id])
    const reads = ['closing', 'closing-decisions', 'cancel-note', 'waitlist', 'final-amounts', 'closing-tasks', 'after-close']
    for (const path of reads) {
      // the member gets what the lead gets (closing-decisions refuses both alike once settled), never "Not found."
      const mine = await inject('GET', `/api/deals/${a.deal}/${path}`, member)
      const theirs = await inject('GET', `/api/deals/${a.deal}/${path}`, lead)
      expect([mine.statusCode, mine.json()], path).toEqual([theirs.statusCode, theirs.json()])
      expect(mine.json().error, path).not.toBe('Not found.')
      expect(nobody(await inject('GET', `/api/deals/${a.deal}/${path}`, outsider)), path).toBe('Not found.')
    }
    expect((await inject('GET', `/api/deals/${a.deal}/signed-agreement`, member)).rawPayload.equals(AGREEMENT)).toBe(true)
    expect(nobody(await inject('GET', `/api/deals/${a.deal}/signed-agreement`, outsider))).toBe('Not found.')
    // the people who control the company are personal data: the lead's, as in the company check (D2)
    expect(nobody(await inject('GET', `/api/deals/${a.deal}/controllers`, member))).toBe('Deal not found.')
    expect((await inject('GET', `/api/deals/${a.deal}/controllers`, lead)).statusCode).toBe(200)
    // a write by the member is refused before anything is looked at
    const bank = { holder: 'SEEDLING LTD', account_fields: { iban: 'GB00TEST00000000000000' } }
    expect(nobody(await inject('POST', `/api/deals/${a.deal}/investee-bank`, member, bank))).toBe('Not found.')
  })

  it('TC-COM-03 / TC-CMP-06 once closed, company updates go to the investors only, approved first when the operator asks; not before closing, not as a filtered group or to one row; a hold stops them; the investor reads it on the site', async () => {
    const a = await settledDeal(['1000000', '2000000'], { invitee: true })
    const [x, y] = a.people
    const write = (to: object) => inject('POST', `/api/deals/${a.deal}/mail`, lead, { subject: 'First quarter', body: 'Revenue grew this quarter.', to })
    expect((await write({ investors: true })).json().error).toBe('Company updates can be sent only once the deal is closed.')
    expect((await sendDocs(a.deal)).statusCode).toBe(200)
    expect((await closeDeal(a.deal)).statusCode).toBe(200)
    // after closing nobody else is written to (PRD v0.35)
    for (const to of [{ filter: {} }, { filter: { committed: false } }, { invitation_id: (await t.owner.query<{ i: string }>('SELECT invitation_id AS i FROM participation WHERE id = $1', [x!.p])).rows[0]!.i }])
      expect((await write(to)).json().error).toBe('After closing, write a company update to the investors instead.')
    expect((await write({ investors: false })).statusCode).toBe(400)
    const mailsOf = async () => Promise.all([x!.u, y!.u, a.invitee!].map(async (u) => (await mailTo(u.email)).length))
    const before = await mailsOf()
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = true')
    try {
      const w = (await write({ investors: true })).json()
      expect(w.needs_approval).toBe(true)
      const send = () => inject('POST', `/api/deals/${a.deal}/mail/${w.id}/send`, lead, { content_sha256: w.content_sha256 })
      expect((await send()).json().error).toBe('An approver must approve this message before it can be sent.')
      const approverM = await staff(unique('approver'), ['approver'])
      expect((await inject('GET', '/api/approvals/mail', approverM)).json().messages.find((m: { id: string }) => m.id === w.id)).toMatchObject({ kind: 'company_update' })
      expect((await inject('POST', `/api/approvals/mail/${w.id}`, approverM, { content_sha256: w.content_sha256, self_declared_name: 'Ann Approver' })).statusCode).toBe(200)
      // a hold stops company updates (R-CMP-01)
      await holdDeal(a.deal)
      expect((await send()).json().error).toBe('The operator has paused this deal.')
      await releaseHolds(a.deal)
      const r = await send()
      expect(r.statusCode, r.body).toBe(200)
      expect(r.json()).toEqual({ sent: 2, excluded: [] })
    } finally {
      await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = false')
    }
    const after = await mailsOf()
    expect(after.map((n, i) => n - before[i]!)).toEqual([1, 1, 0])
    // the archive: who got it; the investor reads it on the site, the invitee has nothing
    const archived = (await inject('GET', `/api/deals/${a.deal}/mail`, lead)).json().messages[0]
    expect(archived).toMatchObject({ kind: 'company_update', subject: 'First quarter' })
    expect(archived.recipients).toHaveLength(2)
    expect((await inject('GET', '/api/my/mail', x!.u)).json().messages[0]).toMatchObject({ subject: 'First quarter', body: 'Revenue grew this quarter.' })
    expect((await inject('GET', '/api/my/mail', a.invitee!)).json().messages).toEqual([])
    // a lead's message from before closing (here one x got as a notice) does not open once the deal is closed: only a company update does (Codex r1 #13)
    const old = randomUUID()
    await t.owner.query(
      "INSERT INTO message (id, deal_id, author, kind, audience, subject, body, sha256, sent_at) VALUES ($1, $2, $3, 'bulk', '{}', 'Series B at 2 a share', 'Last places left.', $4, clock_timestamp())",
      [old, a.deal, lead.id, 'c'.repeat(64)],
    )
    await t.owner.query(
      "INSERT INTO message_recipient (message_id, user_id, delivery, outbox_id) SELECT $1, $2, 'notice', id FROM notification_outbox WHERE user_id = $2 ORDER BY created_at LIMIT 1",
      [old, x!.u.id],
    )
    const mine = (await inject('GET', '/api/my/mail', x!.u)).json().messages
    expect(mine.find((m: { id: string }) => m.id === old)).toEqual({ id: old, deal_code: expect.any(String), sent_at: expect.any(String), hidden: true })
    expect(mine.find((m: { subject?: string }) => m.subject === 'First quarter')).toMatchObject({ body: 'Revenue grew this quarter.' })
  })

  // ---------- every D5 route in the access matrix (R-AUD-03, R-REV-04, TC-AUTHZ-10, D5 chunk 6c2) ----------

  it('TC-AUTHZ-10 / TC-INV-05 controller link: another controller\'s file_id is refused and the file stays; reviewer: a controller, a file or a participation from another deal is refused on a deal they may review, a removed controller\'s files too', async () => {
    /** A controller on the deal with a link; returns the id and the link's token. */
    const withLink = async (deal: string, name: string) => {
      const email = `${name.toLowerCase()}.${randomUUID().slice(0, 8)}@example.test`
      const id = (await inject('POST', `/api/deals/${deal}/controllers`, lead, { name: `${name} Control`, email, kind: 'controller', ownership_bps: 0 })).json().id as string
      expect((await inject('POST', `/api/deals/${deal}/controllers/${id}/link`, lead, {})).statusCode).toBe(200)
      return { id, token: /token=([A-Za-z0-9_-]+)/.exec((await mailTo(email)).at(-1)!.body)![1]! }
    }
    const upload = async (token: string) => {
      const r = await app.inject({
        method: 'POST',
        url: '/api/controller/files?requirement=identity_document&name=id.pdf',
        remoteAddress: nextIp(),
        headers: { 'x-controller-token': token, 'content-type': 'application/octet-stream' },
        payload: Buffer.from(`%PDF-1.4 identity ${randomUUID()}`),
      })
      expect(r.statusCode, r.body).toBe(200)
    }
    const removeFile = (token: string, file_id: string) => app.inject({ method: 'POST', url: '/api/controller/files/remove', remoteAddress: nextIp(), payload: { token, file_id } })
    const fileGone = async (id: string) => (await t.owner.query<{ gone: boolean }>('SELECT removed_at IS NOT NULL AS gone FROM stored_file WHERE id = $1', [id])).rows[0]!.gone

    const other = await liveDeal(lead)
    const cora = await withLink(other, 'Cora')
    const dan = await withLink(other, 'Dan')
    await upload(cora.token)
    const file = (await t.owner.query<{ id: string }>("SELECT id FROM stored_file WHERE owner_id = $1 AND scope = 'controller_kyc'", [cora.id])).rows[0]!.id
    const y = await investor(other)
    expect((await commit(y.u, other, y.entity, '1000000')).statusCode).toBe(200)
    const theirs = await pid(y.u, other)

    // the reviewer may review this deal (no stake); every id below belongs to the other deal
    const deal = await liveDeal(lead)
    const mine = await withLink(deal, 'Mia')
    const audit = () => count('SELECT count(*) AS n FROM audit')
    const one = async (sql: string, args: unknown[]) => (await t.owner.query(sql, args)).rows[0]
    const before = { audit: await audit(), cora: await one('SELECT status FROM investee_controller WHERE id = $1', [cora.id]) }
    const decided = await inject('POST', `/api/review/deals/${deal}/controllers/${cora.id}/decide`, reviewer, { decision: 'approve', reason: null, reviewed_sha256: 'a'.repeat(64) })
    expect(decided.json().error).toBe('This person is not on the list.')
    for (const url of [`/api/review/deals/${deal}/controllers/${cora.id}/files/${file}`, `/api/review/deals/${deal}/controllers/${mine.id}/files/${file}`]) {
      const r = await inject('GET', url, reviewer)
      expect([r.statusCode, r.json().error], url).toEqual([404, 'no such file'])
    }
    expect((await inject('POST', `/api/review/deals/${deal}/cancelled-participations/${theirs}/restore`, reviewer, { reason: 'Back in' })).json().error).toBe('Not found.')
    // the same file on its own deal is there: the refusals above are the deal check, not a missing file
    expect((await inject('GET', `/api/review/deals/${other}/controllers/${cora.id}/files/${file}`, reviewer)).statusCode).toBe(200)
    expect(await one('SELECT status FROM investee_controller WHERE id = $1', [cora.id])).toEqual(before.cora)
    expect(await audit()).toBe(before.audit + 1) // only the one real download is recorded

    // the person's link reaches only their own files: Dan's, or Mia's on another deal, cannot remove Cora's
    for (const token of [dan.token, mine.token]) {
      const r = await removeFile(token, file)
      expect([r.statusCode, r.json().error]).toEqual([409, 'no such file'])
      expect(await fileGone(file)).toBe(false)
    }
    expect((await inject('GET', `/api/review/deals/${other}/controllers`, reviewer)).json().people.find((p: { id: string }) => p.id === cora.id).files).toHaveLength(1)
    // once the lead removes Dan, his file is gone from the list and cannot be opened by its id either
    await upload(dan.token)
    const dans = (await t.owner.query<{ id: string }>("SELECT id FROM stored_file WHERE owner_id = $1 AND scope = 'controller_kyc'", [dan.id])).rows[0]!.id
    const dansUrl = `/api/review/deals/${other}/controllers/${dan.id}/files/${dans}`
    expect((await inject('GET', dansUrl, reviewer)).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${other}/controllers/${dan.id}/remove`, lead, {})).statusCode).toBe(200)
    expect((await inject('GET', `/api/review/deals/${other}/controllers`, reviewer)).json().people.find((p: { id: string }) => p.id === dan.id).files).toEqual([])
    const gone = await inject('GET', dansUrl, reviewer)
    expect([gone.statusCode, gone.json().error]).toEqual([404, 'no such file'])
    // Cora's own link can
    expect((await removeFile(cora.token, file)).json()).toEqual({ ok: true })
    expect(await fileGone(file)).toBe(true)
  })

  it('TC-AUTHZ-10 every D5 route, tried on a settled deal by a lead of another deal, an investor of another deal and staff with a stake: nothing read, nothing done', async () => {
    const a = await settledDeal(['1000000', '2000000'])
    const deal = a.deal
    const x = a.people[0]!
    /** An investor given the reviewer role: their stake is the investment, not a place on the deal's team. */
    const asReviewer = async (u: Client) => {
      await tx(t.app, (c) => grantRole(c, t.keyring, u.id, 'reviewer', null))
      const e = t.keyring.encrypt(MFA)
      await t.owner.query('UPDATE user_account SET mfa_secret = $2, mfa_key_id = $3, mfa_wrapped_key = $4, mfa_enabled_at = now() WHERE id = $1', [
        u.id,
        e.ciphertext,
        e.keyId,
        e.wrappedDek,
      ])
      return login(u.email)
    }
    const holder = await asReviewer(a.people[1]!.u)
    const otherLead = await person(unique('olead'))
    const outsider = await investor(await liveDeal(otherLead), { leader: otherLead })
    const member = await staff(unique('stake'), ['reviewer', 'approver'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    const one = async (sql: string) => (await t.owner.query<{ id: string }>(sql, [deal])).rows[0]!.id
    const controller = await one('SELECT c.id FROM investee_controller c JOIN investee i ON i.id = c.investee_id WHERE i.deal_id = $1 LIMIT 1')
    const sheet = await one('SELECT id FROM release_sheet WHERE deal_id = $1')
    const bank = await one('SELECT max(version)::text AS id FROM investee_bank_account WHERE deal_id = $1')
    const name = (await t.owner.query<{ name: string }>('SELECT name FROM user_account WHERE id = $1', [x.u.id])).rows[0]!.name
    // a refund batch waiting for approval, so the batch routes reach this deal and not Not found
    const batch = randomUUID()
    await t.owner.query("INSERT INTO refund_batch (id, deal_id, state, prepared_by) VALUES ($1, $2, 'prepared', $3)", [batch, deal, reviewer.id])
    // a controller's identity file, sent through their link on a live deal where the same staff member works
    const ctlDeal = await liveDeal(lead)
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [ctlDeal, member.id])
    const ctlEmail = `cora.${randomUUID().slice(0, 8)}@example.test`
    const added = await inject('POST', `/api/deals/${ctlDeal}/controllers`, lead, { name: 'Cora Control', email: ctlEmail, kind: 'controller', ownership_bps: 0 })
    const cora = added.json().id as string
    expect((await inject('POST', `/api/deals/${ctlDeal}/controllers/${cora}/link`, lead, {})).statusCode).toBe(200)
    const token = /token=([A-Za-z0-9_-]+)/.exec((await mailTo(ctlEmail)).at(-1)!.body)![1]!
    const sent = await app.inject({
      method: 'POST',
      url: '/api/controller/files?requirement=identity_document&name=id.pdf',
      remoteAddress: nextIp(),
      headers: { 'x-controller-token': token, 'content-type': 'application/octet-stream' },
      payload: Buffer.from(`%PDF-1.4 identity ${randomUUID()}`),
    })
    expect(sent.statusCode, sent.body).toBe(200)
    const y = await investor(ctlDeal)
    expect((await commit(y.u, ctlDeal, y.entity, '1000000')).statusCode).toBe(200)
    const ctlHolder = await asReviewer(y.u)
    const ctlFile = (await inject('GET', `/api/review/deals/${ctlDeal}/controllers`, reviewer)).json().people[0].files[0].id as string
    const ctlFileUrl = `/api/review/deals/${ctlDeal}/controllers/${cora}/files/${ctlFile}`
    expect((await inject('GET', ctlFileUrl, reviewer)).statusCode).toBe(200)
    const sha = 'a'.repeat(64)
    type R = readonly [string, string, unknown?]
    // the lead's routes and the investor's own routes on this deal
    const dealRoutes: R[] = [
      ['GET', `/api/deals/${deal}/controllers`],
      ['POST', `/api/deals/${deal}/controllers`, { name: 'A', email: 'a@example.test', kind: 'controller', ownership_bps: 0 }],
      ['POST', `/api/deals/${deal}/controllers/${controller}/remove`, {}],
      ['POST', `/api/deals/${deal}/controllers/${controller}/link`, {}],
      ['GET', `/api/deals/${deal}/closing-decisions`],
      ['POST', `/api/deals/${deal}/closing-decisions/${x.p}`, { decision: 'wait' }],
      ['GET', `/api/deals/${deal}/closing-tasks`],
      ['GET', `/api/deals/${deal}/final-amounts`],
      ['POST', `/api/deals/${deal}/final-amounts/confirm`, { handoff_id: 'ho_x', projection_hash: `sha256:${'0'.repeat(64)}`, result_hash: `sha256:${'0'.repeat(64)}` }],
      ['POST', `/api/deals/${deal}/investee-bank`, { holder: 'Seedling Ltd', account_fields: { sort_code: '00-00-00', account_number: '00000000' } }],
      ['GET', `/api/deals/${deal}/after-close`],
      ['GET', `/api/deals/${deal}/signed-agreement`],
      ['GET', `/api/my/participations/${x.p}/documents`],
      ['GET', `/api/my/participations/${x.p}/certificate`],
      ['GET', `/api/my/participations/${x.p}/tax-document`],
      ['GET', `/api/my/participations/${x.p}/documents/all`],
      ['GET', `/api/my/participations/${x.p}/signed-agreement`],
    ]
    // staff routes: refused outright to anyone without the role. The last cell is what staff with a stake get (R-REV-04): the
    // stake refusal, or a 403 where the role is admin only; `raw` routes take the file as the body
    const REVIEW = 'You cannot act as reviewer on a deal you lead, work on, receive carry from or invest in.'
    const CHECKS = 'You cannot review a deal you lead, work on, receive carry from or invest in.'
    const MONEY = 'You cannot change money records for a deal you lead, work on, receive carry from or invest in.'
    // R-CLS-06.1: a stake never stops a payout being recorded (it makes it an exception, TC-CLS-09); here the deal is settled
    // and the one payout is already there, so it is refused to everyone with these words
    const RECORDED = 'The payout for this deal is already recorded. A correction comes in a later version.'
    // the controller's file answers a stake as it answers someone else's file, so the file is not revealed
    const NO_FILE = 'no such file'
    type S = readonly [string, string, unknown, string | 403, 'raw'?]
    const staffRoutes: S[] = [
      ['GET', `/api/review/deals/${deal}/closing-decisions`, undefined, REVIEW],
      ['POST', `/api/review/deals/${deal}/start-closing`, {}, REVIEW],
      ['GET', `/api/review/deals/${deal}/controllers`, undefined, CHECKS],
      ['POST', `/api/review/deals/${deal}/controllers/confirm`, { list_sha256: sha }, CHECKS],
      ['POST', `/api/review/deals/${deal}/controllers/${controller}/decide`, { decision: 'approve', reason: null, reviewed_sha256: sha }, CHECKS],
      ['GET', ctlFileUrl, undefined, NO_FILE],
      ['POST', `/api/review/deals/${deal}/handoff`, {}, REVIEW],
      ['POST', `/api/review/deals/${deal}/handoff/result`, { file: '{}' }, REVIEW],
      ['GET', `/api/review/deals/${deal}/closing-tasks`, undefined, REVIEW],
      ['POST', `/api/review/deals/${deal}/closing-tasks/advance`, { stage: 'documents' }, REVIEW],
      ['POST', `/api/review/deals/${deal}/closing-tasks/tracking`, { tracking_ref: 'X1' }, REVIEW],
      ['POST', `/api/review/deals/${deal}/investee-bank/${bank}/decide`, { decision: 'refuse', note: 'Not the company.' }, REVIEW],
      ['GET', `/api/review/deals/${deal}/release-sheet`, undefined, REVIEW],
      ['POST', `/api/review/deals/${deal}/release-sheet`, { snapshot_hash: `sha256:${sha}`, bank_version: Number(bank), amount_minor: '1' }, REVIEW],
      ['POST', `/api/review/release-sheets/${sheet}/approve`, {}, REVIEW],
      ['POST', `/api/review/deals/${deal}/payout`, { paid_on: '2026-11-10', amount_minor: '1', evidence: 'Bank statement', submission_id: randomUUID() }, RECORDED],
      ['GET', `/api/review/deals/${deal}/payouts`, undefined, REVIEW],
      ['GET', `/api/review/deals/${deal}/cancelled-participations`, undefined, REVIEW],
      ['POST', `/api/review/deals/${deal}/cancelled-participations/${x.p}/restore`, { reason: 'Back in' }, REVIEW],
      ['POST', `/api/review/deals/${deal}/payout-exception/accept`, { reason: 'Fine', still_out_minor: '1' }, REVIEW],
      [
        'POST',
        `/api/review/deals/${deal}/payout-exception/returned`,
        { reason: 'Back', returned_on: '2026-11-10', evidence: 'Bank statement', payout: randomUUID(), amount_minor: '1', submission_id: randomUUID() },
        REVIEW,
      ],
      ['GET', `/api/review/deals/${deal}/refund-batches`, undefined, MONEY],
      ['POST', `/api/review/deals/${deal}/refund-batches`, { lines: [{ participation: x.p, amount_minor: '1' }] }, MONEY],
      ['POST', `/api/review/refund-batches/${batch}/approve`, {}, MONEY],
      ['POST', `/api/review/refund-batches/${batch}/cancel`, {}, MONEY],
      ['GET', `/api/review/refund-batches/${batch}/bank-file`, undefined, MONEY],
      ['GET', `/api/review/deals/${deal}/documents`, undefined, REVIEW],
      ['POST', `/api/review/deals/${deal}/documents/send`, {}, REVIEW],
      ['POST', `/api/review/participations/${x.p}/tax-document`, { kind: 'eis3', status: 'expected', expected_on: '2027-01-10' }, REVIEW],
      ['POST', `/api/review/participations/${x.p}/tax-document/file?kind=eis3&name=EIS3.pdf`, PDF, REVIEW, 'raw'],
      ['GET', `/api/review/participations/${x.p}/tax-document/file`, undefined, REVIEW],
      ['POST', `/api/review/deals/${deal}/close`, {}, REVIEW],
      ['GET', `/api/review/deals/${deal}/signed-agreement`, undefined, REVIEW],
      ['POST', `/api/review/deals/${deal}/signed-agreement?name=Signed.pdf`, AGREEMENT, REVIEW, 'raw'],
      ['GET', '/api/admin/templates/certificate', undefined, 403],
      ['PUT', '/api/admin/templates/certificate', { body: 'This certifies that someone holds shares.' }, 403],
      ['GET', `/api/admin/deals/${deal}/holdings`, undefined, 403],
      ['POST', `/api/admin/participations/${x.p}/holding-ended`, {}, 403],
    ]
    const send = (m: string, url: string, who: Client, body?: unknown, raw?: 'raw') =>
      raw
        ? app.inject({
            method: m as 'POST',
            url,
            remoteAddress: nextIp(),
            headers: { cookie: who.cookie, 'x-csrf-token': who.csrf, 'content-type': 'application/octet-stream' },
            payload: body as Buffer,
          })
        : inject(m, url, who, body ?? (m === 'GET' ? undefined : {}))
    // what a route could have changed: the deal, its closing records, the files and the mail
    const state = async () =>
      (
        await t.owner.query<{ s: string }>(
          `SELECT json_build_object(
             'deal', (SELECT state FROM deal WHERE id = $1),
             'audit', (SELECT count(*) FROM audit),
             'mail', (SELECT count(*) FROM notification_outbox),
             'files', (SELECT count(*) FROM stored_file),
             'controllers', (SELECT count(*) FROM investee_controller c JOIN investee i ON i.id = c.investee_id WHERE i.deal_id = $1 AND c.removed_at IS NULL),
             'banks', (SELECT count(*) FROM investee_bank_account WHERE deal_id = $1),
             'snapshots', (SELECT count(*) FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL),
             'sheets', (SELECT json_agg(json_build_array(id, approved_by, voided_at) ORDER BY id) FROM release_sheet WHERE deal_id = $1),
             'payouts', (SELECT count(*) FROM disbursement WHERE deal_id = $1),
             'batches', (SELECT json_agg(json_build_array(id, state) ORDER BY id) FROM refund_batch WHERE deal_id = $1),
             'tasks', (SELECT json_agg(json_build_array(stage, ended_at) ORDER BY stage) FROM closing_task t JOIN closing_task_list l ON l.id = t.list_id WHERE l.deal_id = $1),
             'certificates', (SELECT count(*) FROM certificate),
             'tax', (SELECT count(*) FROM tax_document),
             'held', (SELECT holding_ended_at FROM participation WHERE id = $2),
             'templates', (SELECT count(*) FROM document_template)
           )::text AS s`,
          [deal, x.p],
        )
      ).rows[0]!.s
    const before = await state()
    const error = (r: { body: string }) => (JSON.parse(r.body || '{}') as { error?: string }).error
    for (const who of [otherLead, outsider.u]) {
      // the owner check itself: Not found for the lead's and the investor's routes, 403 for every staff route
      for (const [m, url, body] of dealRoutes) {
        const r = await send(m, url, who, body)
        expect([403, 404, 409], `${m} ${url}`).toContain(r.statusCode)
        if (r.statusCode !== 403) expect(['Not found.', 'Deal not found.'], `${m} ${url}`).toContain(error(r))
      }
      for (const [m, url, body, , raw] of staffRoutes) {
        const r = await send(m, url, who, body, raw)
        expect(r.statusCode, `${m} ${url}`).toBe(403)
        expect(r.body, `${m} ${url}`).not.toContain(x.u.email)
        expect(r.body, `${m} ${url}`).not.toContain(name)
      }
    }
    // staff with a stake, on the deal's team or investing in it: refused for the stake, reads as well as acts (the closing
    // records name people and accounts); the investor's stake in the controller's file is in the deal they invest in
    for (const [who, label] of [[member, 'team'], [holder, 'investor']] as const)
      for (const [m, url, body, expected, raw] of staffRoutes) {
        const r = await send(m, url, url === ctlFileUrl && who === holder ? ctlHolder : who, body, raw)
        if (expected === 403) expect(r.statusCode, `${label} ${m} ${url}`).toBe(403)
        else expect(error(r), `${label} ${m} ${url}`).toBe(expected)
        expect(r.body, `${label} ${m} ${url}`).not.toContain(x.u.email)
      }
    expect(await state()).toBe(before)
  })
})

describe('D4 amount proposals, a full deal and the waiting list (R-ALO-01, R-ALO-03, R-ALO-04, R-LNK-11, §5.6)', () => {
  const validInstruction = (p: string) => count('SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL', [p])
  const dueOf = async (p: string) => (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [p])).rows[0]!.d
  const decisionOf = async (p: string) =>
    (await t.owner.query<{ decision: string | null }>('SELECT decision FROM amount_proposal WHERE participation_id = $1 ORDER BY created_at DESC LIMIT 1', [p]))
      .rows[0]?.decision
  const subjects = async (to: string) => (await mailTo(to)).map((m) => m.subject)
  const propose = (deal: string, p: string, amount: string, who = lead) =>
    inject('POST', `/api/deals/${deal}/participations/${p}/amount-proposal`, who, { commitment_minor: amount })
  const proposalOf = async (u: Client, p: string) => (await inject('GET', `/api/my/participations/${p}/amount-proposal`, u)).json().proposal
  async function accept(u: Client, p: string, quoted?: string) {
    const o = await proposalOf(u, p)
    return inject('POST', `/api/my/participations/${p}/amount-proposal/accept`, u, { proposal_id: o.id, quoted_due_minor: quoted ?? o.quote.due_minor })
  }
  async function receive(p: string, amount: string) {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: amount,
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
  }
  /** A link with its own fee, and an investor brought in on it by a targeted invitation. */
  async function feeLink(deal: string, fee: Record<string, unknown>) {
    const r = await inject('POST', `/api/deals/${deal}/links`, lead, { kind: 'terms_only', carry_bps: 0, fee, reason: 'x', confirm: true })
    expect(r.statusCode, r.body).toBe(200)
    return r.json().id as string
  }
  async function viaLink(deal: string, link: string) {
    const email = unique('feeinv')
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email, link_id: link })).statusCode).toBe(200)
    const token = /token=([\w-]+)/.exec((await mailTo(email))[0]!.body)![1]!
    const u = await person(email, await open(token))
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).toBe('invited')
    await qualify(u)
    const entity = await newEntity(u)
    await passKyc(entity)
    return { u, entity }
  }
  async function committed(deal: string, amount: string, link?: string) {
    const x = link ? await viaLink(deal, link) : await investor(deal)
    const r = await commit(x.u, deal, x.entity, amount)
    expect(r.statusCode, r.body).toBe(200)
    return { ...x, p: await pid(x.u, deal) }
  }
  /** A deal that stops at its allocation and keeps a waiting list. */
  const stopDeal = (allocation: string) =>
    liveDeal(lead, { terms: { ...draftFor('x').terms, allocation_minor: allocation, over_allocation: 'stop_and_waitlist' } })
  async function readyToClose(deal: string) {
    await t.owner.query(
      "UPDATE investee_company SET verified_at = now(), verified_until = '2027-12-31' WHERE id = (SELECT company_id FROM investee WHERE deal_id = $1)",
      [deal],
    )
    await t.owner.query("UPDATE investee SET status = 'approved', decided_at = now() WHERE deal_id = $1", [deal])
    await passKyc(leadEntities.get(lead.id)!)
    await passControllers(deal)
  }
  const ON_TOP = { kind: 'percent', bps: 400, mode: 'on_top' }
  // earlier tests in this file tighten the operator's settings; links with their own fee are allowed again here
  beforeAll(async () => {
    await t.owner.query(
      `INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days, cancel_fee_note, amount_proposal_days, changed_by)
       SELECT version + 1, true, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days, cancel_fee_note, amount_proposal_days, $1
         FROM operator_policy ORDER BY version DESC LIMIT 1`,
      [reviewer.id],
    )
  })

  it('TC-CLS-11 R-CLS-00 the closing page shows the allocation, money received, lead fees and estimated investment, the same figures as the panel', async () => {
    const deal = await liveDeal(lead)
    const a = await committed(deal, '2000000', await feeLink(deal, ON_TOP))
    await receive(a.p, '2080000')
    const c = (await inject('GET', `/api/deals/${deal}/closing`, lead)).json()
    const m = (await inject('GET', `/api/deals/${deal}/panel`, lead)).json().metrics
    expect(c.allocation_minor).toBe((await t.owner.query("SELECT draft->'terms'->>'allocation_minor' AS a FROM deal WHERE id = $1", [deal])).rows[0]!.a)
    // £20,800 received at 4% on top: £800 lead fee, £20,000 to invest before the platform fee
    expect(c).toMatchObject({ received_minor: '2080000', lead_fees_minor: '80000', estimated_investment_minor: '2000000' })
    expect(c).toMatchObject({ received_minor: m.received_minor, lead_fees_minor: m.lead_fees_minor, estimated_investment_minor: m.usable_gross_minor })
    expect(c.platform_fee_note).toMatch(/worked out at closing/)
  })

  it('TC-ALO-01 / TC-PAY-08 £20,000 proposed down to £10,000 with 4% on top: instruction voided; agreed → D £10,400; no reviewer, no change request; audited', async () => {
    const deal = await liveDeal(lead)
    const a = await committed(deal, '2000000', await feeLink(deal, ON_TOP))
    expect(await dueOf(a.p)).toBe('2080000')
    expect((await sign(a.u, a.p)).statusCode).toBe(200)
    expect((await instructions(a.u, a.p)).statusCode).toBe(200)
    const made = await propose(deal, a.p, '1000000')
    expect(made.statusCode, made.body).toBe(200)
    // R-PAY-03: void in the same move, with the urgent mail; the investor is asked, with a deadline and no amount
    expect(await validInstruction(a.p)).toBe(0)
    const s = await subjects(a.u.email)
    expect(s.some((x) => x.startsWith('Do not send money'))).toBe(true)
    const asked = (await mailTo(a.u.email)).find((m) => m.subject.startsWith('A new amount has been proposed'))!
    expect(asked.body).toMatch(/Deadline for this step: \d{4}-\d{2}-\d{2}/)
    expect(asked.body).not.toMatch(/10,400|10400|20,800/)
    expect((await propose(deal, a.p, '1500000')).json().error).toMatch(/already waiting/)
    // nothing new is issued, the person cannot change the amount themselves meanwhile, and the status says what to do
    expect((await instructions(a.u, a.p)).json().error).toMatch(/Answer that first/)
    expect((await change(a.u, deal, a.p, '2500000')).json().error).toMatch(/Answer that first/)
    expect((await inject('GET', `/api/my/deals/${deal}`, a.u)).json().participations[0].status).toBe('confirm_amount')
    // one screen: the new amount to pay, and the deal sheet signed again
    const o = await proposalOf(a.u, a.p)
    expect(o).toMatchObject({ current_due_minor: '2080000', proposed_commitment_minor: '1000000', sign_again: true })
    expect(o.quote.due_minor).toBe('1040000')
    expect((await accept(a.u, a.p, '1040001')).json().error).toMatch(/changed after you checked/)
    const ok = await accept(a.u, a.p)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json().due_minor).toBe('1040000')
    expect(await dueOf(a.p)).toBe('1040000')
    expect(await decisionOf(a.p)).toBe('accepted')
    // signed again before the new instruction, which is for the new amount
    expect((await instructions(a.u, a.p)).statusCode).not.toBe(200)
    expect((await sign(a.u, a.p)).statusCode).toBe(200)
    expect((await instructions(a.u, a.p)).statusCode).toBe(200)
    expect(
      await count("SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL AND cash_due_minor = 1040000", [a.p]),
    ).toBe(1)
    // R-LNK-03: the new amount and the agreement on the record; audited; no reviewer, the deal's version unchanged
    expect(await count("SELECT count(*) AS n FROM participation_event WHERE participation_id = $1 AND event = 'amount_agreed'", [a.p])).toBe(1)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action IN ('amount_proposal.made', 'participation.amount_agreed') AND entity_id IN ($1, $2)", [made.json().id, a.p])).toBe(2)
    expect(await count("SELECT count(*) AS n FROM review_event WHERE deal_id = $1 AND event NOT IN ('submit', 'approve', 'launch')", [deal])).toBe(0)
  })

  it('TC-ALO-01 declined, past the deadline (fixed clock), on asking for closing, or money arriving: the amount stays £20,800 and the instruction comes back', async () => {
    const deal = await liveDeal(lead)
    const link = await feeLink(deal, ON_TOP)
    // declined: the lead is told; the instruction is issued again at the original amount
    const a = await committed(deal, '2000000', link)
    expect((await sign(a.u, a.p)).statusCode).toBe(200)
    expect((await instructions(a.u, a.p)).statusCode).toBe(200)
    expect((await propose(deal, a.p, '1000000')).statusCode).toBe(200)
    const o = await proposalOf(a.u, a.p)
    expect((await inject('POST', `/api/my/participations/${a.p}/amount-proposal/decline`, a.u, { proposal_id: o.id })).statusCode).toBe(200)
    expect(await decisionOf(a.p)).toBe('declined')
    expect(await dueOf(a.p)).toBe('2080000')
    expect((await subjects(a.u.email)).some((x) => x.startsWith('The proposed new amount has ended'))).toBe(true)
    expect((await subjects(lead.email)).some((x) => x.startsWith('A proposed amount was declined'))).toBe(true)
    expect((await instructions(a.u, a.p)).statusCode).toBe(200)
    expect(
      await count("SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL AND cash_due_minor = 2080000", [a.p]),
    ).toBe(1)
    // a decided proposal cannot be accepted afterwards
    expect((await inject('POST', `/api/my/participations/${a.p}/amount-proposal/accept`, a.u, { proposal_id: o.id, quoted_due_minor: '1040000' })).json().error).toMatch(
      /has ended/,
    )
    // past the deadline: ended as soon as anyone looks, and by the hourly run when nobody does
    const b = await committed(deal, '2000000', link)
    expect((await propose(deal, b.p, '1000000')).statusCode).toBe(200)
    const pending = await proposalOf(b.u, b.p)
    // the app's clock is fixed in these tests: a deadline long past
    await t.owner.query("UPDATE amount_proposal SET deadline_at = '2000-01-03' WHERE participation_id = $1 AND decision IS NULL", [b.p])
    // before anyone records the lapse, the status no longer asks the investor to confirm an amount
    const shown = (await inject('GET', `/api/my/deals/${deal}`, b.u)).json().participations[0]
    expect(shown.status).not.toBe('confirm_amount')
    expect(await decisionOf(b.p)).toBeNull()
    expect(await proposalOf(b.u, b.p)).toBeNull()
    expect(await decisionOf(b.p)).toBe('lapsed')
    expect((await inject('POST', `/api/my/participations/${b.p}/amount-proposal/accept`, b.u, { proposal_id: pending.id, quoted_due_minor: '1040000' })).json().error).toMatch(
      /has ended/,
    )
    expect(await dueOf(b.p)).toBe('2080000')
    const c = await committed(deal, '2000000', link)
    expect((await propose(deal, c.p, '3000000')).statusCode).toBe(200)
    const deadline = new Date(
      (await t.owner.query<{ at: Date }>('SELECT deadline_at AS at FROM amount_proposal WHERE participation_id = $1', [c.p])).rows[0]!.at,
    )
    const runAt = async (at: Date) => {
      const ob: OutboxDeps = { db: t.app, k: t.keyring, now: () => at, mailer: async () => new FakeOutbox(t.app) }
      await runReminders({ db: t.app, k: t.keyring, now: () => at, mail: mailQueue(ob, () => undefined) })
      while ((await drain(ob, 1000)) > 0);
    }
    await runAt(new Date(deadline.getTime() - 1000))
    expect(await decisionOf(c.p)).toBeNull()
    await runAt(deadline)
    expect(await decisionOf(c.p)).toBe('lapsed')
    expect(await dueOf(c.p)).toBe('2080000')
    // money arriving ends it
    const d1 = await committed(deal, '2000000', link)
    expect((await propose(deal, d1.p, '1000000')).statusCode).toBe(200)
    await receive(d1.p, '100000')
    expect(await decisionOf(d1.p)).toBe('money_arrived')
    expect(await dueOf(d1.p)).toBe('2080000')
    // asking for closing ends every open one
    const e = await committed(deal, '2000000', link)
    expect((await propose(deal, e.p, '1000000')).statusCode).toBe(200)
    await readyToClose(deal)
    const asked = await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })
    expect(asked.statusCode, asked.body).toBe(200)
    expect(await decisionOf(e.p)).toBe('closing_requested')
    expect(await dueOf(e.p)).toBe('2080000')
    expect((await inject('POST', `/api/deals/${deal}/withdraw-closing`, lead, {})).statusCode).toBe(200)
  })

  it('TC-ALO-01 refused: money held, "I have paid", below the minimum, the same amount, not live, an increase past a stopping allocation; acceptance with money held', async () => {
    const deal = await liveDeal(lead)
    const a = await committed(deal, '1000000')
    await receive(a.p, '100000')
    expect((await propose(deal, a.p, '2000000')).json().error).toMatch(/Money has arrived/)
    const b = await committed(deal, '1000000')
    expect((await sign(b.u, b.p)).statusCode).toBe(200)
    expect((await instructions(b.u, b.p)).statusCode).toBe(200)
    expect((await inject('POST', `/api/my/participations/${b.p}/paid`, b.u, {})).statusCode).toBe(200)
    expect((await propose(deal, b.p, '2000000')).json().error).toMatch(/said they paid/)
    const c = await committed(deal, '1000000')
    expect((await propose(deal, c.p, '99999')).statusCode).not.toBe(200)
    expect((await propose(deal, c.p, '1000000')).json().error).toMatch(/different from the current/)
    // only the lead or a co-lead proposes
    expect((await propose(deal, c.p, '2000000', c.u)).json().error).toBe('Not found.')
    await t.owner.query("UPDATE deal SET state = 'closing_requested' WHERE id = $1", [deal])
    expect((await propose(deal, c.p, '2000000')).json().error).toMatch(/only be proposed while the deal is live/)
    await t.owner.query("UPDATE deal SET state = 'live' WHERE id = $1", [deal])
    // money that reached the books without the usual path (as a check): acceptance still finds N > 0 and refuses
    expect((await propose(deal, c.p, '2000000')).statusCode).toBe(200)
    await t.owner.query(
      "INSERT INTO receipt (id, participation_id, amount_minor, currency, source, received_on, payer_name, payer_account, entered_by) VALUES ($1, $2, 1000, 'GBP', 'manual', '2026-11-10', 'Fay Fictional', '1', $3)",
      [randomUUID(), c.p, reviewer.id],
    )
    expect((await accept(c.u, c.p)).json().error).toMatch(/Money has arrived/)
    // stop mode: an increase that does not fit is refused when proposed, and again when accepted after the room went
    const full = await stopDeal('2000000')
    const x = await committed(full, '1000000')
    expect((await propose(full, x.p, '2100000')).json().error).toMatch(/room only for a commitment of up to £20,000.00/)
    expect((await propose(full, x.p, '1500000')).statusCode).toBe(200)
    await committed(full, '1000000')
    expect((await accept(x.u, x.p)).json().error).toMatch(/up to|no longer room/)
    expect(await dueOf(x.p)).toBe('1000000')
  })

  it('TC-ALO-03 reminder mode never blocks; stop mode: up to what is left, then only the waiting list; the fee decides what fits; an increase is judged alike', async () => {
    // reminder (the default): over the allocation is taken and flagged
    const remind = await liveDeal(lead, { terms: { ...draftFor('x').terms, allocation_minor: '1000000' } })
    const r1 = await investor(remind)
    const over = await commit(r1.u, remind, r1.entity, '1500000')
    expect(over.statusCode, over.body).toBe(200)
    expect(over.json().over_allocation).toBe(true)
    const r2 = await investor(remind)
    expect((await inject('POST', `/api/my/deals/${remind}/waitlist`, r2.u, { desired_minor: '100000' })).json().error).toMatch(/no waiting list/)
    // stop: £10,000, minimum £1,000
    const deal = await stopDeal('1000000')
    await committed(deal, '500000')
    const b = await investor(deal)
    const q = (await inject('POST', `/api/my/deals/${deal}/quote`, b.u, { commitment_minor: '600000' })).json()
    expect(q).toMatchObject({ capacity: 'limit', max_commitment_minor: '500000' })
    expect((await commit(b.u, deal, b.entity, '600000')).json().error).toMatch(/up to £5,000.00/)
    expect((await commit(b.u, deal, b.entity, '500000')).statusCode).toBe(200)
    const c = await investor(deal)
    expect((await inject('POST', `/api/my/deals/${deal}/quote`, c.u, { commitment_minor: '100000' })).json().capacity).toBe('waitlist')
    expect((await commit(c.u, deal, c.entity, '100000')).json().error).toMatch(/full.*waiting list/)
    // what fits depends on the fee: 4% taken from the payment with £960 left fits £1,000; 4% on top does not
    const fees = await stopDeal('1000000')
    await committed(fees, '904000')
    const onTop = await viaLink(fees, await feeLink(fees, ON_TOP))
    expect((await commit(onTop.u, fees, onTop.entity, '100000')).json().error).toMatch(/full/)
    const deducted = await viaLink(fees, await feeLink(fees, { kind: 'percent', bps: 400, mode: 'deducted' }))
    expect((await commit(deducted.u, fees, deducted.entity, '100000')).statusCode).toBe(200)
    // an increase: the person's own T is not counted twice
    const inc = await stopDeal('1000000')
    const x = await committed(inc, '500000')
    await committed(inc, '200000')
    expect((await change(x.u, inc, x.p, '900000')).json().error).toMatch(/up to £8,000.00/)
    expect((await change(x.u, inc, x.p, '800000')).statusCode).toBe(200)
    // a decrease always fits
    expect((await change(x.u, inc, x.p, '700000')).statusCode).toBe(200)
  })

  it('TC-ALO-03 two people at once for the last room: only one gets it', async () => {
    const deal = await stopDeal('1000000')
    await committed(deal, '500000')
    const a = await investor(deal)
    const b = await investor(deal)
    const both = await Promise.all([commit(a.u, deal, a.entity, '500000'), commit(b.u, deal, b.entity, '500000')])
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409])
    expect(await count("SELECT count(*) AS n FROM participation WHERE deal_id = $1 AND outcome = 'active'", [deal])).toBe(2)
  })

  it('TC-ALO-04 a part ended by an identity refusal also tells the lead there may be room, and ends an open withdrawal', async () => {
    const deal = await stopDeal('1000000')
    const a = await committed(deal, '1000000')
    const c = await investor(deal)
    expect((await inject('POST', `/api/my/deals/${deal}/waitlist`, c.u, { desired_minor: '200000' })).statusCode).toBe(200)
    await t.owner.query(
      'INSERT INTO withdrawal_request (id, participation_id, asked_by, consent_confirmed, evidence) VALUES ($1, $2, $3, true, $4)',
      [randomUUID(), a.p, lead.id, 'Email from the investor'],
    )
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, a.entity])
    const r = await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })
    expect(r.statusCode, r.body).toBe(200)
    expect((await subjects(lead.email)).some((x) => x.startsWith('Room may have opened'))).toBe(true)
    expect(await count('SELECT count(*) AS n FROM withdrawal_request WHERE participation_id = $1 AND decision IS NULL', [a.p])).toBe(0)
  })

  it('TC-ALO-04 the waiting list: no participation, amount or reference; the lead lets people in out of order only with room; then a normal commitment; ends on closing or cancel', async () => {
    const deal = await stopDeal('1000000')
    const a = await committed(deal, '600000')
    await committed(deal, '400000')
    const join = async (x: { u: Client }, amount = '200000') => inject('POST', `/api/my/deals/${deal}/waitlist`, x.u, { desired_minor: amount })
    const c = await investor(deal)
    const e = await investor(deal)
    expect((await join(c, '50000')).statusCode).not.toBe(200)
    const cj = await join(c)
    expect(cj.statusCode, cj.body).toBe(200)
    expect((await join(c)).json().error).toMatch(/already on the waiting list/)
    expect((await join(e, '300000')).statusCode).toBe(200)
    expect((await subjects(lead.email)).some((x) => x.startsWith('Someone joined your waiting list'))).toBe(true)
    // nothing to pay: no participation, no reference, no instruction
    expect(await count('SELECT count(*) AS n FROM participation WHERE user_id = $1', [c.u.id])).toBe(0)
    const page = (await inject('GET', `/api/my/deals/${deal}`, c.u)).json()
    expect(page.waitlist).toEqual({ desired_minor: '200000', state: 'waiting' })
    expect(page.participations).toEqual([])
    // the lead sees the list, and cannot let anyone in without room
    const list = (await inject('GET', `/api/deals/${deal}/waitlist`, lead)).json()
    expect(list).toMatchObject({ mode: 'stop', room_minor: '0' })
    expect(list.entries.map((w: { desired_minor: string }) => w.desired_minor)).toEqual(['200000', '300000'])
    const [first, second] = list.entries as Array<{ id: string }>
    expect((await inject('POST', `/api/deals/${deal}/waitlist/${second!.id}/release`, lead, {})).json().error).toMatch(/no room/)
    expect((await inject('POST', `/api/deals/${deal}/waitlist/${second!.id}/release`, c.u, {})).json().error).toBe('Not found.')
    // someone leaves: the lead is told; the second in line is let in first, at the lead's choice
    expect((await inject('POST', `/api/deals/${deal}/participations/${a.p}/remove`, lead, {})).statusCode).toBe(200)
    expect((await subjects(lead.email)).some((x) => x.startsWith('Room may have opened'))).toBe(true)
    const let1 = await inject('POST', `/api/deals/${deal}/waitlist/${second!.id}/release`, lead, {})
    expect(let1.statusCode, let1.body).toBe(200)
    expect((await subjects(e.u.email)).some((x) => x.startsWith('A place has opened for you'))).toBe(true)
    expect((await inject('POST', `/api/deals/${deal}/waitlist/${second!.id}/release`, lead, {})).json().error).toMatch(/no longer waiting/)
    // back through the normal commitment, judged by R-ALO-03 again
    expect((await commit(e.u, deal, e.entity, '700000')).json().error).toMatch(/up to £6,000.00/)
    expect((await commit(e.u, deal, e.entity, '300000')).statusCode).toBe(200)
    expect((await t.owner.query<{ state: string }>('SELECT state FROM waitlist_entry WHERE user_id = $1', [e.u.id])).rows[0]!.state).toBe('committed')
    // the investor can leave; asking for closing ends whoever still waits, with a notice
    const f = await investor(deal)
    expect((await join(f, '400000')).statusCode).toBe(200)
    expect((await inject('POST', `/api/my/deals/${deal}/waitlist/leave`, f.u, {})).statusCode).toBe(200)
    expect((await inject('POST', `/api/my/deals/${deal}/waitlist/leave`, f.u, {})).json().error).toMatch(/not on the waiting list/)
    await readyToClose(deal)
    expect((await inject('POST', `/api/deals/${deal}/request-closing`, lead, { confirm: true })).statusCode).toBe(200)
    expect((await t.owner.query<{ state: string; end_reason: string }>('SELECT state, end_reason FROM waitlist_entry WHERE id = $1', [first!.id])).rows[0]).toEqual({
      state: 'ended',
      end_reason: 'closing_requested',
    })
    expect((await subjects(c.u.email)).some((x) => x.startsWith('The waiting list for a deal has closed'))).toBe(true)
    // cancellation ends a waiting list too, the cancellation notice reaching those on it
    const other = await stopDeal('500000')
    await committed(other, '500000')
    const g = await investor(other)
    expect((await inject('POST', `/api/my/deals/${other}/waitlist`, g.u, { desired_minor: '100000' })).statusCode).toBe(200)
    const asked = await inject('POST', `/api/deals/${other}/cancel-request`, lead, {})
    expect(asked.statusCode, asked.body).toBe(200)
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer, {})).statusCode).toBe(200)
    expect((await t.owner.query<{ end_reason: string }>('SELECT end_reason FROM waitlist_entry WHERE user_id = $1', [g.u.id])).rows[0]!.end_reason).toBe('cancelled')
    expect((await subjects(g.u.email)).some((x) => x.startsWith('This deal has been cancelled'))).toBe(true)
  })

  it('TC-GATE-08 an ended person: no way back through an open link; a personal invitation lets them see the deal and commit again with a new reference', async () => {
    const deal = await liveDeal(lead)
    const a = await committed(deal, '1000000')
    const oldRef = (await t.owner.query<{ reference: string }>('SELECT reference FROM participation WHERE id = $1', [a.p])).rows[0]!.reference
    expect((await inject('POST', `/api/deals/${deal}/participations/${a.p}/remove`, lead, {})).statusCode).toBe(200)
    // §5.6: the relationship ended with the last participation
    const ended = async () => (await t.owner.query<{ at: Date | null }>('SELECT (SELECT ended_at FROM relationship_end WHERE user_id = $1) AS at', [a.u.id])).rows[0]!.at
    expect(await ended()).not.toBeNull()
    const link = (await links(deal)).find((l) => l.is_default && l.carry_bps === 2000)!
    const generic = await open(tokenOf(await urlOf(deal, link.id)))
    expect((await inject('POST', '/api/invite/accept', a.u, {}, generic)).json().results[0].result).toBe('ended_before')
    expect((await inject('GET', `/api/my/deals/${deal}`, a.u)).statusCode).toBe(404)
    // a personal invitation sent to someone else, picked up by this person: refused
    const elsewhere = unique('someoneelse')
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: elsewhere, link_id: link.id, allows_reentry: true })).statusCode).toBe(200)
    const theirs = /token=([\w-]+)/.exec((await mailTo(elsewhere))[0]!.body)![1]!
    expect((await inject('POST', '/api/invite/accept', a.u, {}, await open(theirs))).json().results[0].result).toBe('wrong_address')
    // the one sent to them: back in; the deal is shown before any new commitment, the old ending still there
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: a.u.email, link_id: link.id, allows_reentry: true })).statusCode).toBe(200)
    const mine = /token=([\w-]+)/.exec((await mailTo(a.u.email)).find((m) => m.subject.startsWith('You have been invited'))!.body)![1]!
    expect((await inject('POST', '/api/invite/accept', a.u, {}, await open(mine))).json().results[0].result).toBe('invited')
    const page = await inject('GET', `/api/my/deals/${deal}`, a.u)
    expect(page.statusCode, page.body).toBe(200)
    expect(await count("SELECT count(*) AS n FROM participation WHERE id = $1 AND outcome = 'removed'", [a.p])).toBe(1)
    expect(await count("SELECT count(*) AS n FROM deal_invitation WHERE deal_id = $1 AND user_id = $2 AND state = 'revoked'", [deal, a.u.id])).toBe(1)
    expect((await commit(a.u, deal, a.entity, '1000000')).statusCode).toBe(200)
    const again = (
      await t.owner.query<{ reference: string }>("SELECT reference FROM participation WHERE user_id = $1 AND deal_id = $2 AND outcome = 'active'", [a.u.id, deal])
    ).rows[0]!.reference
    expect(again).not.toBe(oldRef)
    expect(await ended()).toBeNull()
  })

  it('TC-KYC-07 the relationship end is set by the real flows: choosing not to invest, cancellation; a person still in another deal keeps it open', async () => {
    const endedAt = async (u: Client) =>
      (await t.owner.query<{ at: Date | null }>('SELECT (SELECT ended_at FROM relationship_end WHERE user_id = $1) AS at', [u.id])).rows[0]!.at
    const deal = await liveDeal(lead)
    const a = await investor(deal)
    expect(await endedAt(a.u)).toBeNull()
    expect((await inject('POST', `/api/my/deals/${deal}/pass`, a.u, {})).statusCode).toBe(200)
    expect(await endedAt(a.u)).not.toBeNull()
    // cancellation: set for each person whose last part it ended
    const b = await committed(deal, '1000000')
    expect(await endedAt(b.u)).toBeNull()
    const asked = await inject('POST', `/api/deals/${deal}/cancel-request`, lead, {})
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer, {})).statusCode).toBe(200)
    expect(await endedAt(b.u)).not.toBeNull()
  })

  it('TC-KYC-07 two deals ending the same person\'s last two parts at once: the second waits for the first and sees it, so the relationship ends (Codex r5 T8)', async () => {
    const x = await liveDeal(lead)
    const y = await liveDeal(lead)
    const a = await committed(x, '1000000')
    // the same person in a second deal, by a personal invitation
    const link = (await links(y)).find((l) => l.is_default && l.carry_bps === 2000)!
    expect((await inject('POST', `/api/deals/${y}/targeted`, lead, { email: a.u.email, link_id: link.id })).statusCode).toBe(200)
    const token = /token=([\w-]+)/.exec((await mailTo(a.u.email)).find((m) => m.subject.startsWith('You have been invited'))!.body)![1]!
    expect((await inject('POST', '/api/invite/accept', a.u, {}, await open(token))).json().results[0].result).toBe('invited')
    expect((await commit(a.u, y, a.entity, '1000000')).statusCode).toBe(200)
    const inY = (await t.owner.query<{ id: string }>("SELECT id FROM participation WHERE user_id = $1 AND deal_id = $2 AND outcome = 'active'", [a.u.id, y])).rows[0]!.id
    const other = await t.owner.connect()
    try {
      await other.query('BEGIN')
      // as removing them from deal y does: it holds their relationship row, then ends that part
      await other.query('SELECT 1 FROM relationship_end WHERE user_id = $1 FOR UPDATE', [a.u.id])
      await other.query("UPDATE participation SET outcome = 'removed', ended_at = clock_timestamp() WHERE id = $1", [inY])
      const holder = await pidOf(other)
      let done = false
      const running = inject('POST', `/api/deals/${x}/participations/${a.p}/remove`, lead, {}).finally(() => (done = true))
      let blocked = false
      for (let i = 0; i < 3000 && !done && !blocked; i++) {
        blocked = await blockedOn(holder)
        if (!blocked) await new Promise((r) => setTimeout(r, 10))
      }
      expect(blocked, 'the removal read the other part as still running').toBe(true)
      await other.query('COMMIT')
      expect((await running).statusCode).toBe(200)
    } finally {
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
    expect((await t.owner.query('SELECT 1 FROM relationship_end WHERE user_id = $1 AND ended_at IS NOT NULL', [a.u.id])).rowCount).toBe(1)
    // Codex r6 U5, r7 V3: the app dates or clears an end; it never moves a person's row to someone else, nor adds one
    await expect(t.app.query('UPDATE relationship_end SET user_id = $2 WHERE user_id = $1', [a.u.id, lead.id])).rejects.toThrow(/permission denied/)
    await expect(t.app.query('INSERT INTO relationship_end (user_id, ended_at) VALUES ($1, now())', [lead.id])).rejects.toThrow(/permission denied/)
    await expect(t.app.query('INSERT INTO relationship_end (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [lead.id])).rejects.toThrow(/permission denied/)
  })

  it('TC-KYC-07 / TC-LNK-10 turning a link off waits for the audit before it holds the relationship row, so a step that wrote its audit first (a KYC refusal) can still refresh the same person: no deadlock (Codex r6 U4)', async () => {
    const deal = await liveDeal(lead)
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    const a = await investor(deal)
    const other = await t.app.connect()
    try {
      await other.query('BEGIN')
      // as a KYC refusal does: its audit (the chain's lock) first, the person's relationship row after
      await other.query('SELECT pg_advisory_xact_lock(7440001)')
      const holder = await pidOf(other)
      let done = false
      const running = inject('POST', `/api/deals/${deal}/links/${link.id}/disable`, lead, {}).finally(() => (done = true))
      let blocked = false
      for (let i = 0; i < 3000 && !done && !blocked; i++) {
        blocked = await blockedOn(holder)
        if (!blocked) await new Promise((r) => setTimeout(r, 10))
      }
      expect(blocked, 'turning the link off did not wait for the audit').toBe(true)
      // the link step waits for the audit lock without holding the row: taking it here does not wait (a wait would be the deadlock)
      await other.query("SET LOCAL lock_timeout = '300ms'")
      await other.query('SELECT 1 FROM relationship_end WHERE user_id = $1 FOR UPDATE', [a.u.id])
      await other.query('COMMIT')
      const r = await running
      expect(r.statusCode, r.body).toBe(200)
      expect(r.json().revoked).toBe(1)
    } finally {
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
    expect((await t.owner.query('SELECT 1 FROM relationship_end WHERE user_id = $1 AND ended_at IS NOT NULL', [a.u.id])).rowCount).toBe(1)
  })

  it('TC-KYC-07 / TC-LNK-10 every account has its relationship row from the start, so a refresh never touches the account: turning a link off does not wait for someone holding the account, as a password change does before its audit (Codex r7 V3, r8 W5)', async () => {
    const deal = await liveDeal(lead)
    const link = (await links(deal)).find((l) => l.carry_bps === 2000)!
    // Codex r8 W5: made with the account, open: read just after registering, before accepting the invitation refreshes it
    const u = await person(unique('inv'), await open(tokenOf(await urlOf(deal, link.id))))
    expect((await t.owner.query('SELECT ended_at FROM relationship_end WHERE user_id = $1', [u.id])).rows).toEqual([{ ended_at: null }])
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results).toEqual([{ deal_code: expect.any(String), result: 'invited' }])
    const a = { u }
    const other = await t.app.connect()
    try {
      await other.query('BEGIN')
      // as a password change does: the account first, its audit after
      await other.query('SELECT 1 FROM user_account WHERE id = $1 FOR UPDATE', [a.u.id])
      const holder = await pidOf(other)
      let done = false
      const running = inject('POST', `/api/deals/${deal}/links/${link.id}/disable`, lead, {}).finally(() => (done = true))
      let blocked = false
      for (let i = 0; i < 3000 && !done && !blocked; i++) {
        blocked = await blockedOn(holder)
        if (!blocked) await new Promise((r) => setTimeout(r, 10))
      }
      expect(blocked, 'turning the link off waited for the account').toBe(false)
      const r = await running
      expect(r.statusCode, r.body).toBe(200)
      expect(r.json().revoked).toBe(1)
      await other.query('COMMIT')
    } finally {
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
    expect((await t.owner.query('SELECT 1 FROM relationship_end WHERE user_id = $1 AND ended_at IS NOT NULL', [a.u.id])).rowCount).toBe(1)
  })

  it('TC-KYC-07 / TC-CLS-05 / TC-DEMO-06 a function that runs as the owner is run only by a role it is granted to: neither run role can attach one to a table of its own (Codex r8 W4)', async () => {
    const definers = (
      await t.owner.query<{ name: string; trigger: boolean; open: boolean; app: boolean; maintenance: boolean }>(
        `SELECT p.proname AS name, p.prorettype = 'trigger'::regtype AS trigger,
                p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS open,
                has_function_privilege('bulma_app', p.oid, 'EXECUTE') AS app, has_function_privilege('bulma_maintenance', p.oid, 'EXECUTE') AS maintenance
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.prosecdef ORDER BY 1`,
      )
    ).rows
    // the whole class, every migration: none left to everyone; a trigger function is run by no run role
    expect(definers.filter((f) => f.open).map((f) => f.name)).toEqual([])
    expect(definers.filter((f) => f.trigger && (f.app || f.maintenance)).map((f) => f.name)).toEqual([])
    expect(definers.filter((f) => f.trigger).map((f) => f.name)).toEqual(expect.arrayContaining(['closing_inputs_touched', 'relationship_end_born', 'demo_boundary_guard']))
    // as Codex found it: a temporary table of the role's own, with the owner's function as its trigger
    for (const [db, fn] of [
      [t.maintenance, 'relationship_end_born'],
      [t.app, 'closing_inputs_touched'],
    ] as const) {
      await expect(
        tx(db, async (c) => {
          await c.query('CREATE TEMP TABLE w4 (id uuid) ON COMMIT DROP')
          await c.query(`CREATE TRIGGER w4 AFTER INSERT ON w4 FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
        }),
      ).rejects.toThrow(/permission denied for function/)
    }
  })

  it('TC-KYC-07 an entity refused at KYC ends the relationship; committing again with another entity on the same invitation opens it', async () => {
    const endedAt = async (u: Client) =>
      (await t.owner.query<{ at: Date | null }>('SELECT (SELECT ended_at FROM relationship_end WHERE user_id = $1) AS at', [u.id])).rows[0]!.at
    const deal = await liveDeal(lead)
    const { u, entity } = await investor(deal)
    expect((await commit(u, deal, entity, '1000000')).statusCode).toBe(200)
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, entity])
    expect((await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })).statusCode).toBe(200)
    // the invitation stays (TC-GATE-07) but has a part, so nothing is going on: ended
    expect(await endedAt(u)).not.toBeNull()
    const other = await newEntity(u, 'Entity Two')
    expect((await commit(u, deal, other, '1000000')).statusCode).toBe(200)
    expect(await endedAt(u)).toBeNull()
  })
})

describe('D4 changes to a live deal (R-CHG-01, R-CHG-02, R-CHG-05, R-CMP-02, §5.3)', () => {
  const validInstruction = (p: string) => count('SELECT count(*) AS n FROM issued_instruction WHERE participation_id = $1 AND voided_at IS NULL', [p])
  const subjects = async (to: string) => (await mailTo(to)).map((m) => m.subject)
  const got = async (to: string, start: string) => (await subjects(to)).some((x) => x.startsWith(start))
  const UPDATED = 'A deal you committed to has been updated'
  const RECONFIRM = 'The terms of a deal you committed to have changed'
  const VOID = 'Do not send money'
  const memo = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
  const dealRow = async (deal: string) =>
    (await t.owner.query<{ draft: Record<string, Record<string, unknown>>; approved_version: number }>('SELECT draft, approved_version FROM deal WHERE id = $1', [deal]))
      .rows[0]!
  /** The lead asks for a change: `edit` alters a copy of the deal as it is now. */
  async function ask(deal: string, edit: (d: Record<string, Record<string, unknown>>) => void, summary = 'A plain sentence.', who = lead) {
    const row = await dealRow(deal)
    const draft = structuredClone(row.draft)
    edit(draft)
    return inject('POST', `/api/deals/${deal}/changes`, who, { draft, summary, base_version: row.approved_version })
  }
  const shaOf = async (cid: string) => (await t.owner.query<{ s: string }>('SELECT proposed_sha256 AS s FROM change_request WHERE id = $1', [cid])).rows[0]!.s
  const decide = async (cid: string, body: Record<string, unknown> = {}, who = reviewer) =>
    inject('POST', `/api/review/changes/${cid}/decide`, who, { proposed_sha256: await shaOf(cid), ...body })
  const pending = (p: string) => count("SELECT count(*) AS n FROM reconfirmation WHERE participation_id = $1 AND state = 'pending'", [p])
  const termsVersion = async (p: string) => (await t.owner.query<{ v: number }>('SELECT terms_version AS v FROM participation WHERE id = $1', [p])).rows[0]!.v
  /** An investor who has committed, signed and been given an instruction. */
  async function ready(deal: string, amount: string) {
    const x = await investor(deal)
    const r = await commit(x.u, deal, x.entity, amount)
    expect(r.statusCode, r.body).toBe(200)
    const p = await pid(x.u, deal)
    expect((await sign(x.u, p)).statusCode).toBe(200)
    expect((await instructions(x.u, p)).statusCode).toBe(200)
    return { ...x, p }
  }

  it('TC-CHG-01 the lead moves the target close: in force at once, a new version, investors told; no reviewer, no reconfirmation, the instruction stays', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const before = (await dealRow(deal)).approved_version
    const r = await ask(deal, (d) => (d.terms!.target_close = '2027-02-28'), 'We need four more weeks.')
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ state: 'applied', version: before + 1 })
    expect(await count("SELECT count(*) AS n FROM deal_version WHERE deal_id = $1 AND kind = 'self_service' AND approved_by IS NULL", [deal])).toBe(1)
    expect((await dealRow(deal)).draft.terms!.target_close).toBe('2027-02-28')
    expect(await got(a.u.email, UPDATED)).toBe(true)
    expect(await pending(a.p)).toBe(0)
    expect(await validInstruction(a.p)).toBe(1)
    const listed = (await inject('GET', `/api/deals/${deal}/changes`, lead)).json().changes
    expect(listed[0]).toMatchObject({ state: 'applied', summary: 'We need four more weeks.', self_service: true })
    expect(listed[0].changes).toEqual([{ field: 'terms.target_close', before: '2027-01-31', after: '2027-02-28' }])
  })

  it('TC-ALO-03 the lead switches a full deal to stop and waitlist alone: in force at once, investors told, the next commitment past the allocation waits; back to alert alone too', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, allocation_minor: '1000000' } })
    const a = await ready(deal, '1000000')
    const before = (await dealRow(deal)).approved_version
    const r = await ask(deal, (d) => (d.terms!.over_allocation = 'stop_and_waitlist'), 'We stop at the allocation from now on.')
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ state: 'applied', version: before + 1 })
    expect(await count("SELECT count(*) AS n FROM deal_version WHERE deal_id = $1 AND kind = 'self_service' AND approved_by IS NULL", [deal])).toBe(1)
    expect(await got(a.u.email, UPDATED)).toBe(true)
    expect(await pending(a.p)).toBe(0)
    expect(await validInstruction(a.p)).toBe(1)
    const b = await investor(deal)
    expect((await commit(b.u, deal, b.entity, '200000')).json().error).toBe('This deal is full. You can join the waiting list instead.')
    const back = await ask(deal, (d) => (d.terms!.over_allocation = 'alert'), 'We take everyone again.')
    expect(back.json()).toMatchObject({ state: 'applied', version: before + 2 })
    expect((await commit(b.u, deal, b.entity, '200000')).statusCode).toBe(200)
    // neither change went to a reviewer
    expect(await count("SELECT count(*) AS n FROM change_request WHERE deal_id = $1 AND NOT self_service", [deal])).toBe(0)
  })

  it('TC-CHG-02 minimum £1,000 → £5,000 judged notice: C £2,000 reconfirms (instruction void, urgent mail), C £10,000 is only told; a reason is required', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const b = await ready(deal, '1000000')
    const r = await ask(deal, (d) => (d.terms!.min_commitment_minor = '500000'))
    expect(r.json().state).toBe('submitted')
    const cid = r.json().id as string
    // investors still see the version before, and nothing has happened to them yet
    expect(await pending(a.p)).toBe(0)
    const shown = (await inject('GET', `/api/review/changes/${cid}`, reviewer)).json()
    expect(shown).toMatchObject({ needs_judgement: true, below_new_minimum: 1, resign: false })
    expect(shown.items).toEqual([expect.objectContaining({ field: 'terms.min_commitment_minor', kind: 'content', item: 'min_commitment_raise' })])
    expect((await decide(cid, { verdict: 'notice' })).json().error).toMatch(/Give a reason/)
    expect((await decide(cid, {})).json().error).toMatch(/Decide whether/)
    const ok = await decide(cid, { verdict: 'notice', reason: 'Tidies the minimum; only one person is below it.' })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json().state).toBe('applied')
    expect(await pending(a.p)).toBe(1)
    expect(await pending(b.p)).toBe(0)
    expect(await validInstruction(a.p)).toBe(0)
    expect(await validInstruction(b.p)).toBe(1)
    expect(await termsVersion(a.p)).toBe(2)
    expect(await termsVersion(b.p)).toBe(1)
    expect(await got(a.u.email, VOID)).toBe(true)
    expect(await got(a.u.email, RECONFIRM)).toBe(true)
    expect(await got(b.u.email, VOID)).toBe(false)
    expect(await got(b.u.email, UPDATED)).toBe(true)
    // §5.3: only the person asked is held back: no new instruction, the status says what to do
    expect((await inject('GET', `/api/my/deals/${deal}`, a.u)).json().participations[0].status).toBe('reconfirm')
    expect((await instructions(a.u, a.p)).statusCode).not.toBe(200)
    expect((await instructions(b.u, b.p)).statusCode).toBe(200)
  })

  it('TC-CHG-02 / TC-PAY-08 a memo typo judged notice: differences and a notice, no reconfirmation, no signing again, the instruction stays', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const r = await ask(deal, (d) => (d.files!.memo = memo('Seedling grows tomatoes.')), 'Fixed a typo in the memo.')
    const cid = r.json().id as string
    expect((await decide(cid, { verdict: 'notice', reason: 'A spelling fix.' })).json().state).toBe('applied')
    expect(await pending(a.p)).toBe(0)
    expect(await termsVersion(a.p)).toBe(1)
    expect(await validInstruction(a.p)).toBe(1)
    expect(await count('SELECT count(*) AS n FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [a.p])).toBe(1)
    expect(await got(a.u.email, VOID)).toBe(false)
    expect(await got(a.u.email, UPDATED)).toBe(true)
    const listed = (await inject('GET', `/api/deals/${deal}/changes`, lead)).json().changes
    expect(listed[0]).toMatchObject({ state: 'applied', verdict: 'notice', verdict_reason: 'A spelling fix.' })
  })

  it('TC-CHG-02 the valuation and the company name on the deal sheet: everyone reconfirms whatever the reviewer says; the deal sheet changes, so they sign again', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const b = await ready(deal, '1000000')
    const r = await ask(deal, (d) => {
      d.terms!.pre_money_minor = '600000000'
      d.company!.legal_name = 'Seedling Holdings Ltd'
    })
    const cid = r.json().id as string
    expect((await inject('GET', `/api/review/changes/${cid}`, reviewer)).json()).toMatchObject({ needs_judgement: false, resign: true })
    // "notice" is not the reviewer's to give here: it is not read, and everyone is asked
    expect((await decide(cid, { verdict: 'notice', reason: 'Small.' })).json().state).toBe('applied')
    expect(await pending(a.p)).toBe(1)
    expect(await pending(b.p)).toBe(1)
    expect(await count('SELECT count(*) AS n FROM reconfirmation WHERE deal_id = $1 AND resign', [deal])).toBe(2)
    expect((await t.owner.query('SELECT verdict FROM change_request WHERE id = $1', [cid])).rows[0]!.verdict).toBeNull()
  })

  it('TC-CHG-03 R-CHG-04 who pays the platform fee changes: the amount to pay stays, the expected investment moves, both ways; investors reconfirm', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '1000000')
    const mine = async () => (await inject('GET', `/api/my/deals/${deal}`, a.u)).json().participations[0]
    const start = await mine()
    expect(start).toMatchObject({ payer: 'investors', estimate: true })
    const due = start.due_minor as string
    // C-FEE-3: the investors' share comes out of their T, so the estimate is below T
    expect(BigInt(start.expected_minor)).toBeLessThan(1_000_000n)
    const change = async (payer: string) => {
      const r = await ask(deal, (d) => (d.economics!.fee_payer = payer), `The ${payer} pays the platform fee now.`)
      expect(r.statusCode, r.body).toBe(200)
      const cid = r.json().id as string
      // R-CHG-02: who pays is always reconfirmed; the reviewer is not asked to judge it
      expect((await inject('GET', `/api/review/changes/${cid}`, reviewer)).json()).toMatchObject({ needs_judgement: false })
      expect((await decide(cid, { verdict: 'notice', reason: 'Small.' })).json().state).toBe('applied')
      expect(await pending(a.p)).toBe(1)
      const ok = await agree(a.u, a.p)
      expect(ok.statusCode, ok.body).toBe(200)
      return mine()
    }
    // to the lead: D the same, the investment up to T
    const up = await change('lead')
    expect(up).toMatchObject({ payer: 'lead', due_minor: due, commitment_minor: start.commitment_minor })
    expect(up.expected_minor).toBe('1000000')
    expect(BigInt(up.expected_minor)).toBeGreaterThan(BigInt(start.expected_minor))
    // back to the investors: D the same, the investment down again
    const down = await change('investors')
    expect(down).toMatchObject({ payer: 'investors', due_minor: due, expected_minor: start.expected_minor })
    expect((await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [a.p])).rows[0]!.d).toBe(due)
  })

  it('TC-CHG-02 a second change before they answer: a re-signing still owed is kept, though the second change alone is off the deal sheet', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    // v2 renames the company (on the deal sheet): a signs again
    const first = await ask(deal, (d) => (d.company!.legal_name = 'Seedling Holdings Ltd'))
    expect((await decide(first.json().id, {})).json().state).toBe('applied')
    // v3, before a answers, changes only the valuation (not on the sheet); a's signature is still on the v1 sheet
    const second = await ask(deal, (d) => (d.terms!.pre_money_minor = '600000000'))
    expect((await inject('GET', `/api/review/changes/${second.json().id}`, reviewer)).json()).toMatchObject({ resign: false })
    expect((await decide(second.json().id, {})).json().state).toBe('applied')
    const rows = (
      await t.owner.query<{ state: string; resign: boolean }>('SELECT state, resign FROM reconfirmation WHERE participation_id = $1 ORDER BY started_at, state', [a.p])
    ).rows
    expect(rows.find((r) => r.state === 'pending')).toEqual({ state: 'pending', resign: true })
    expect(rows.filter((r) => r.state === 'superseded')).toHaveLength(1)
  })

  it('TC-CHG-02 limits only in live; a correction still in closing_requested; the currency never once committed; one change at a time', async () => {
    const deal = await liveDeal(lead)
    await ready(deal, '200000')
    expect((await ask(deal, (d) => (d.terms!.currency = 'EUR'))).json().error).toMatch(/currency cannot change/)
    const first = await ask(deal, (d) => (d.files!.memo = memo('One.')))
    expect((await ask(deal, (d) => (d.files!.memo = memo('Two.')))).json().error).toMatch(/waiting for a decision/)
    expect((await inject('POST', `/api/deals/${deal}/changes/${first.json().id}/withdraw`, lead, {})).json().state).toBe('withdrawn')
    await t.owner.query("UPDATE deal SET state = 'closing_requested' WHERE id = $1", [deal])
    expect((await ask(deal, (d) => (d.terms!.allocation_minor = '40000000'))).json().error).toMatch(/only change while the deal is live/)
    expect((await ask(deal, (d) => (d.terms!.pre_money_minor = '600000000'))).json().error).toMatch(/closing request withdrawn first/)
    const fix = await ask(deal, (d) => (d.files!.memo = memo('Three.')))
    expect(fix.json().state).toBe('submitted')
    expect((await decide(fix.json().id, { verdict: 'reconfirm', reason: 'x' })).json().error).toMatch(/closing request withdrawn first/)
    expect((await decide(fix.json().id, { verdict: 'notice', reason: 'A correction.' })).json().state).toBe('applied')
    await t.owner.query("UPDATE deal SET state = 'live' WHERE id = $1", [deal])
  })

  it('TC-CHG-04 setting a placeholder price is a correction; raising a published price must be reconfirmed', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, price_is_placeholder: true, share_price_micros: '1000000' } })
    const a = await ready(deal, '200000')
    const set = await ask(deal, (d) => {
      d.terms!.share_price_micros = '1500000'
      d.terms!.price_is_placeholder = false
    })
    const item = (await inject('GET', `/api/review/changes/${set.json().id}`, reviewer)).json().items[0]
    expect(item).toMatchObject({ kind: 'content', item: 'price_set', suggested: 'notice' })
    expect((await decide(set.json().id, { verdict: 'notice', reason: 'The price is now known.' })).json().state).toBe('applied')
    expect(await pending(a.p)).toBe(0)
    const raise = await ask(deal, (d) => (d.terms!.share_price_micros = '1600000'))
    expect((await inject('GET', `/api/review/changes/${raise.json().id}`, reviewer)).json()).toMatchObject({ needs_judgement: false })
    expect((await decide(raise.json().id)).json().state).toBe('applied')
    expect(await pending(a.p)).toBe(1)
  })

  it("TC-DRF-02 / TC-CHG-04 a live deal's price cannot be changed to more than Goten's limit of 1,000,000 a share", async () => {
    const deal = await liveDeal(lead)
    const over = await ask(deal, (d) => (d.terms!.share_price_micros = '1000000000001'))
    expect(over.statusCode).toBe(409)
    expect(over.json().error).toBe('Fix these first: Share price.')
    const at = await ask(deal, (d) => (d.terms!.share_price_micros = '1000000000000'))
    expect(at.statusCode, at.body).toBe(200)
  })

  it('TC-DRF-02 / TC-CHG-04 a price above the limit from before it (legacy) stays only while left alone: changing it to another price above the limit is refused (Codex r2 M10)', async () => {
    const deal = await liveDeal(lead)
    // approved before the cap (PRD v0.40): planted as the version in force
    const legacy = `jsonb_set(%s, '{terms,share_price_micros}', '"1100000000000"')`
    await t.owner.query(
      `INSERT INTO deal_version (deal_id, n, snapshot, sha256, kind, approved_by)
       SELECT deal_id, n + 1, ${legacy.replace('%s', 'snapshot')}, sha256, kind, approved_by FROM deal_version WHERE deal_id = $1 AND n = (SELECT approved_version FROM deal WHERE id = $1)`,
      [deal],
    )
    await t.owner.query(`UPDATE deal SET approved_version = approved_version + 1, draft = ${legacy.replace('%s', 'draft')} WHERE id = $1`, [deal])
    const still = await ask(deal, (d) => (d.terms!.share_price_micros = '1200000000000'))
    expect(still.statusCode).toBe(409)
    expect(still.json().error).toBe('Fix these first: Share price.')
    // the same wrong price, untouched, does not stop an unrelated change
    const other = await ask(deal, (d) => (d.terms!.pre_money_minor = '600000000'))
    expect(other.statusCode, other.body).toBe(200)
  })

  it('TC-DRF-02 / TC-CHG-04 / TC-CMP-02 a change judged again when it is reviewed and when it is approved: a payment deadline after today when asked, not after today now, is refused; it can still be returned (Codex r3 R10)', async () => {
    const approver = await staff(unique('approver'), ['approver'])
    const deal = await liveDeal(lead)
    const saved = clock
    const NOW_WRONG = 'This change would now leave these wrong: Payment deadline. It can only be returned to the lead or withdrawn.'
    const tomorrow = () => new Date(clock.getTime() + 24 * 3600_000).toISOString().slice(0, 10)
    const later = () => (clock = new Date(clock.getTime() + 2 * 24 * 3600_000))
    const askLate = async () => {
      const day = tomorrow()
      const asked = await ask(deal, (d) => {
        d.terms!.pay_by = day
        d.terms!.pre_money_minor = '600000000'
      })
      expect(asked.statusCode, asked.body).toBe(200)
      expect(asked.json().state).toBe('submitted')
      return asked.json().id as string
    }
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = true')
    try {
      // reviewed after the day has passed: not passed on to the approver
      const one = await askLate()
      later()
      const late = await decide(one)
      expect(late.statusCode).toBe(409)
      expect(late.json().error).toBe(NOW_WRONG)
      expect((await inject('POST', `/api/review/changes/${one}/return`, reviewer, { reason: 'The payment deadline has passed.' })).statusCode).toBe(200)
      // passed in time, approved after the day has passed: not put in force
      const two = await askLate()
      expect((await decide(two)).json().state).toBe('reviewed')
      later()
      const approved = await inject('POST', `/api/approvals/changes/${two}`, approver, { content_sha256: await shaOf(two), self_declared_name: 'Op' })
      expect(approved.statusCode).toBe(409)
      expect(approved.json().error).toBe(NOW_WRONG)
      expect((await dealRow(deal)).draft.terms!.pre_money_minor).not.toBe('600000000')
      expect((await inject('POST', `/api/review/changes/${two}/return`, reviewer, { reason: 'The payment deadline has passed.' })).statusCode).toBe(200)
    } finally {
      clock = saved
      await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = false')
    }
  })

  it('TC-DRF-05 / TC-CHG-04 / TC-CMP-02 a change is judged by the fee the deal is bound to when it is reviewed and approved, not by a newer fee version (Codex r4 S2)', async () => {
    const approver = await staff(unique('approver'), ['approver'])
    const deal = await liveDeal(lead)
    const fee = (min: string, version: number) =>
      t.owner.query(
        'INSERT INTO fee_config (id, version, rate_bps, min_minor, max_minor, surcharge_threshold_minor, surcharge_bps, changed_by) SELECT $1, $2, 250, $3, 2000000, 500000000, 10, id FROM user_account LIMIT 1',
        [randomUUID(), version, min],
      )
    // £10,000: under the bound fee (at least £4,000) the deal can close; under a fee of at least £20,000 it never could
    const smaller = async () => {
      const asked = await ask(deal, (d) => (d.terms!.allocation_minor = '1000000'), 'A smaller round.')
      expect(asked.statusCode, asked.body).toBe(200)
      expect(asked.json().state).toBe('submitted')
      return asked.json().id as string
    }
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = true')
    const one = await smaller()
    await fee('2000000', 9001)
    try {
      const shown = await inject('GET', `/api/review/changes/${one}`, reviewer)
      expect(shown.statusCode, shown.body).toBe(200)
      expect((await decide(one, { verdict: 'notice', reason: 'Smaller round.' })).json()).toEqual({ state: 'reviewed', version: null })
      const page = await inject('GET', `/api/approvals/changes/${one}`, approver)
      expect(page.statusCode, page.body).toBe(200)
      const ok = await inject('POST', `/api/approvals/changes/${one}`, approver, { content_sha256: await shaOf(one), self_declared_name: 'Op' })
      expect(ok.statusCode, ok.body).toBe(200)
      expect((await dealRow(deal)).draft.terms!.allocation_minor).toBe('1000000')
    } finally {
      await fee('400000', 9002)
      await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = false')
    }
  })

  it('TC-STAT-05 §5.3 a second change replaces the first: the first is superseded and both compare with the version last agreed', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const agreed = (await dealRow(deal)).approved_version
    const one = await ask(deal, (d) => (d.terms!.pre_money_minor = '600000000'))
    await decide(one.json().id)
    const two = await ask(deal, (d) => (d.terms!.pre_money_minor = '700000000'))
    await decide(two.json().id)
    const rows = (
      await t.owner.query<{ state: string; compared_to: number; deal_version: number }>(
        'SELECT state, compared_to, deal_version FROM reconfirmation WHERE participation_id = $1 ORDER BY started_at',
        [a.p],
      )
    ).rows
    expect(rows.map((r) => r.state)).toEqual(['superseded', 'pending'])
    expect(rows.every((r) => r.compared_to === agreed)).toBe(true)
    expect(rows[1]!.deal_version).toBe((await dealRow(deal)).approved_version)
    expect(await termsVersion(a.p)).toBe(3)
  })

  it('TC-CMP-02 R-CMP-02 with content approval on: after review investors still see the old version until an approver with no stake approves', async () => {
    const approver = await staff(unique('approver'), ['approver'])
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = true')
    try {
      const before = (await dealRow(deal)).approved_version
      const r = await ask(deal, (d) => (d.files!.memo = memo('Better words.')))
      const cid = r.json().id as string
      expect((await decide(cid, { verdict: 'notice', reason: 'Wording.' })).json()).toEqual({ state: 'reviewed', version: null })
      expect((await dealRow(deal)).approved_version).toBe(before)
      expect(await got(a.u.email, UPDATED)).toBe(false)
      const listed = (await inject('GET', '/api/approvals/changes', approver)).json().changes
      expect(listed.map((x: { id: string }) => x.id)).toContain(cid)
      const page = (await inject('GET', `/api/approvals/changes/${cid}`, approver)).json()
      expect((await inject('POST', `/api/approvals/changes/${cid}`, approver, { content_sha256: 'f'.repeat(64), self_declared_name: 'Op' })).json().error).toMatch(
        /not the one you opened/,
      )
      // another version in force after the review (as by a fix made outside this flow): the approval must not land on it
      await t.owner.query(
        "INSERT INTO deal_version (deal_id, n, snapshot, sha256, kind, approved_by) SELECT deal_id, n + 1, snapshot, sha256, 'self_service', NULL FROM deal_version WHERE deal_id = $1 AND n = $2",
        [deal, before],
      )
      await t.owner.query('UPDATE deal SET approved_version = $2 WHERE id = $1', [deal, before + 1])
      expect((await inject('POST', `/api/approvals/changes/${cid}`, approver, { content_sha256: page.proposed_sha256, self_declared_name: 'Op' })).json().error).toMatch(
        /changed since this was asked/,
      )
      await t.owner.query('UPDATE deal SET approved_version = $2 WHERE id = $1', [deal, before])
      const ok = await inject('POST', `/api/approvals/changes/${cid}`, approver, { content_sha256: page.proposed_sha256, self_declared_name: 'Op' })
      expect(ok.statusCode, ok.body).toBe(200)
      // the unused row stays (versions are only added); the change becomes the next one
      expect((await dealRow(deal)).approved_version).toBe(before + 2)
      expect(await count("SELECT count(*) AS n FROM promotion_approval WHERE subject_id = $1", [`${deal}:${before + 2}`])).toBe(1)
      expect(await got(a.u.email, UPDATED)).toBe(true)
    } finally {
      await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = false')
    }
  })

  it('TC-CHG-02 R-CHG-02 refused: a page from an older version, nothing changed, a decision on other content, the lead returning it; returned with a reason', async () => {
    const deal = await liveDeal(lead)
    const row = await dealRow(deal)
    expect(
      (await inject('POST', `/api/deals/${deal}/changes`, lead, { draft: row.draft, summary: 'x', base_version: row.approved_version - 1 })).json().error,
    ).toMatch(/changed this deal since you opened it/)
    expect((await ask(deal, () => {})).json().error).toMatch(/Nothing has changed/)
    const r = await ask(deal, (d) => (d.files!.memo = memo('New.')))
    const cid = r.json().id as string
    expect((await inject('POST', `/api/review/changes/${cid}/decide`, reviewer, { proposed_sha256: 'a'.repeat(64) })).json().error).toMatch(/not the one/)
    expect((await inject('POST', `/api/review/changes/${cid}/return`, lead, { reason: 'no' })).statusCode).not.toBe(200)
    const back = await inject('POST', `/api/review/changes/${cid}/return`, reviewer, { reason: 'Say what changed in the memo.' })
    expect(back.json().state).toBe('returned')
    expect((await inject('GET', `/api/deals/${deal}/changes`, lead)).json().changes[0]).toMatchObject({ state: 'returned', return_reason: 'Say what changed in the memo.' })
    expect((await mailTo(lead.email)).some((m) => m.body.includes('Say what changed in the memo.'))).toBe(true)
  })

  // ---------- 7b: the investor's answer, the deadline and silence (§5.3) ----------

  const reconfirmOf = async (u: Client, p: string) => (await inject('GET', `/api/my/participations/${p}/reconfirmation`, u)).json().reconfirmation
  async function agree(u: Client, p: string, o: { sign?: boolean; sha?: string } = {}) {
    const rc = await reconfirmOf(u, p)
    const signing = o.sign === false ? {} : { signed_name: 'Fay Fictional', document_sha256: o.sha ?? rc.deal_sheet?.document_sha256 }
    return inject('POST', `/api/my/participations/${p}/reconfirmation/agree`, u, { reconfirmation_id: rc.id, agree: true, ...(rc.sign_again ? signing : {}) })
  }
  const declineRc = async (u: Client, p: string) =>
    inject('POST', `/api/my/participations/${p}/reconfirmation/decline`, u, { reconfirmation_id: (await reconfirmOf(u, p)).id })
  const rcRow = async (p: string) =>
    (
      await t.owner.query<{ id: string; state: string; signature_id: string | null; deal_version: number; compared_to: number }>(
        'SELECT id, state, signature_id, deal_version, compared_to FROM reconfirmation WHERE participation_id = $1 ORDER BY started_at DESC, id LIMIT 1',
        [p],
      )
    ).rows[0]!
  const outcomeOf = async (p: string) => (await t.owner.query<{ outcome: string }>('SELECT outcome FROM participation WHERE id = $1', [p])).rows[0]!.outcome
  const statusOf = async (u: Client, deal: string) => (await inject('GET', `/api/my/deals/${deal}`, u)).json().participations[0]
  const staffList = async (deal: string) =>
    ((await inject('GET', '/api/review/reconfirmations', reviewer)).json().reconfirmations as Array<Record<string, string>>).filter((r) => r.deal_id === deal)
  async function pay(p: string, amount: string) {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: amount,
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
  }
  /** Statements made before the test clock, so that the clock reads them as covering the whole time (they are stamped by the database). */
  const statementSince = (u: Client) => t.owner.query("UPDATE eligibility_statement SET created_at = '2026-11-01T00:00:00Z' WHERE user_id = $1", [u.id])
  async function at<T>(when: Date, fn: () => Promise<T>): Promise<T> {
    const saved = clock
    clock = when
    try {
      return await fn()
    } finally {
      clock = saved
    }
  }
  const valuation = (deal: string, v: string, summary = 'The round is now priced higher.') =>
    ask(deal, (d) => {
      d.terms!.pre_money_minor = v
      d.company!.legal_name = `Seedling ${v} Ltd`
    }, summary)
  // started on Tue 10 Nov 09:00; five working days end with Tue 17 Nov
  const DEADLINE = '2026-11-18T00:00:00.000Z'
  const AFTER = new Date('2026-11-18T09:00:00Z')

  it('E2E-05 / TC-STAT-05 a change to reconfirm: the differences, the sentence, the deadline; agree and sign again on one screen; the instruction comes back', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const first = (await dealRow(deal)).approved_version
    const oldSig = (await t.owner.query<{ id: string }>('SELECT id FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [a.p])).rows[0]!.id
    await decide((await valuation(deal, '600000000')).json().id)
    const rc = await reconfirmOf(a.u, a.p)
    expect(rc).toMatchObject({ summary: 'The round is now priced higher.', compared_to: first, sign_again: true, clock: 'open', deadline: DEADLINE, working_days: 5 })
    expect(rc.differences).toEqual(
      expect.arrayContaining([
        { field: 'key_terms.pre_money_minor', before: '500000000', after: '600000000' },
        { field: 'company.legal_name', before: expect.any(String), after: 'Seedling 600000000 Ltd' },
      ]),
    )
    // the sheet to sign is the one for the new version (an earlier test may have changed the template's words)
    expect(rc.deal_sheet.document_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect((await statusOf(a.u, deal)).status).toBe('reconfirm')
    // the deal sheet is not signed apart from agreeing; agreeing needs the signature, of the sheet shown
    expect((await sign(a.u, a.p)).statusCode).not.toBe(200)
    expect((await agree(a.u, a.p, { sign: false })).json().error).toMatch(/Sign the new deal sheet/)
    expect((await agree(a.u, a.p, { sha: 'b'.repeat(64) })).json().error).toMatch(/changed since you opened it/)
    expect(await rcRow(a.p)).toMatchObject({ state: 'pending' })
    const r = await agree(a.u, a.p)
    expect(r.json(), r.body).toEqual({ ok: true, signed_again: true })
    const row = await rcRow(a.p)
    expect(row.state).toBe('agreed')
    expect(row.signature_id).not.toBeNull()
    expect(await count('SELECT count(*) AS n FROM signature_record WHERE id = $1 AND superseded_at IS NOT NULL', [oldSig])).toBe(1)
    expect((await t.owner.query('SELECT agreed_version FROM participation WHERE id = $1', [a.p])).rows[0]!.agreed_version).toBe(row.deal_version)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'participation.reconfirmed' AND entity_id = $1", [a.p])).toBe(1)
    expect((await statusOf(a.u, deal)).status).toBe('to_pay')
    expect((await instructions(a.u, a.p)).statusCode).toBe(200)
    expect(await validInstruction(a.p)).toBe(1)
    // answered once only
    expect((await inject('POST', `/api/my/participations/${a.p}/reconfirmation/agree`, a.u, { reconfirmation_id: row.id, agree: true })).json().error).toMatch(
      /nothing to reconfirm/,
    )
    expect(await reconfirmOf(a.u, a.p)).toBeNull()
  })

  it('E2E-05 a typo judged notice: the investor sees the difference and the sentence, and nothing is asked of them', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const cid = (await ask(deal, (d) => (d.files!.memo = memo('Fixed a typo.')), 'A typo in the memo.')).json().id
    expect((await decide(cid, { verdict: 'notice', reason: 'A typo.' })).json().state).toBe('applied')
    expect(await reconfirmOf(a.u, a.p)).toBeNull()
    const ups = (await inject('GET', `/api/my/deals/${deal}/updates`, a.u)).json().updates
    expect(ups).toHaveLength(1)
    expect(ups[0]).toMatchObject({ summary: 'A typo in the memo.', kind: 'notice' })
    // the memo was empty before: nothing, not the word null
    expect(ups[0].differences).toEqual([{ field: 'memo', before: null, after: 'Fixed a typo.' }])
    expect((await statusOf(a.u, deal)).status).toBe('to_pay')
    // someone not in the deal sees nothing
    expect((await inject('GET', `/api/my/deals/${deal}/updates`, lead)).statusCode).toBe(404)
  })

  it('TC-STAT-05 a notice after a change still waiting: the person can still agree, to the version now in force, same deadline', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    await decide((await ask(deal, (d) => (d.terms!.pre_money_minor = '600000000'))).json().id)
    const full = async () =>
      (await t.owner.query("SELECT id, state, days, started_at, deal_version FROM reconfirmation WHERE participation_id = $1 AND state = 'pending'", [a.p])).rows[0]!
    const first = await full()
    const cid = (await ask(deal, (d) => (d.files!.memo = memo('Fixed a typo.')), 'A typo in the memo.')).json().id
    expect((await decide(cid, { verdict: 'notice', reason: 'A typo.' })).json().state).toBe('applied')
    const moved = await full()
    expect(moved).toMatchObject({ id: first.id, state: 'pending', days: first.days, started_at: first.started_at })
    expect(moved.deal_version).toBe((await dealRow(deal)).approved_version)
    expect(moved.deal_version).toBeGreaterThan(first.deal_version)
    expect((await agree(a.u, a.p)).json()).toMatchObject({ ok: true })
    expect((await rcRow(a.p)).state).toBe('agreed')
    expect((await t.owner.query('SELECT agreed_version FROM participation WHERE id = $1', [a.p])).rows[0]!.agreed_version).toBe(moved.deal_version)
  })

  it('TC-CHG-04 R-CHG-05 a price set while it stays hidden: shown only as "set"; its value never reaches the investor', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    await decide((await ask(deal, (d) => (d.terms!.pre_money_minor = '600000000'))).json().id)
    const before = (await dealRow(deal)).draft.terms!.share_price_micros
    await agree(a.u, a.p)
    const cid = (
      await ask(deal, (d) => {
        d.terms!.pre_money_minor = '650000000'
        d.terms!.share_price_micros = '7777777'
        d.terms!.price_is_placeholder = false
      })
    ).json().id
    await decide(cid)
    const rc = await reconfirmOf(a.u, a.p)
    expect(rc.differences).toEqual(expect.arrayContaining([{ field: 'terms.share_price_micros', before: null, after: 'The price is set; it is shown after closing.' }]))
    expect(JSON.stringify(rc)).not.toContain('7777777')
    expect(before).not.toBe('7777777')
  })

  it('TC-STAT-05 saying no: with no money the part ends (withdrawn, no refund to do); with money, a withdrawal with a refund to do; the lead is told', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const b = await ready(deal, '200000')
    const due = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [b.p])).rows[0]!.d
    await pay(b.p, due)
    await decide((await valuation(deal, '600000000')).json().id)
    expect((await declineRc(a.u, a.p)).json()).toEqual({ outcome: 'withdrawn', refund: false })
    expect(await outcomeOf(a.p)).toBe('withdrawn')
    expect((await rcRow(a.p)).state).toBe('declined')
    expect(await count('SELECT count(*) AS n FROM refund_todo WHERE participation_id = $1', [a.p])).toBe(0)
    expect((await declineRc(b.u, b.p)).json()).toEqual({ outcome: 'withdrawn', refund: true })
    expect(await outcomeOf(b.p)).toBe('withdrawn')
    expect(await count("SELECT count(*) AS n FROM refund_todo_event WHERE participation_id = $1 AND kind = 'reason' AND value = 'withdrawn'", [b.p])).toBe(1)
    expect(await got(lead.email, 'Changed terms declined')).toBe(true)
    // nobody is left to reconfirm, so closing can be asked for as far as reconfirmation goes
    expect(await count("SELECT count(*) AS n FROM reconfirmation WHERE deal_id = $1 AND state = 'pending'", [deal])).toBe(0)
  })

  it('TC-OPS-01 a change waiting for a reviewer, and silence after the deadline, are on the operator’s to-do list until dealt with', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    await statementSince(a.u)
    const keys = async () => ((await inject('GET', '/api/ops/work', reviewer)).json().items as Array<{ key: string; deadline: string | null }>)
    const asked = await valuation(deal, '600000000')
    expect(asked.statusCode, asked.body).toBe(200)
    const cid = asked.json().id as string
    expect((await keys()).map((i) => i.key)).toContain(`change:${cid}`)
    expect((await decide(cid)).statusCode).toBe(200)
    expect((await keys()).map((i) => i.key)).not.toContain(`change:${cid}`)
    const rc = (await rcRow(a.p)).id
    // still within the deadline: waiting on the investor, not the operator
    expect((await keys()).map((i) => i.key)).not.toContain(`reconfirm_silent:${rc}`)
    await at(AFTER, async () => {
      const it = (await keys()).find((i) => i.key === `reconfirm_silent:${rc}`)
      expect(it).toMatchObject({ deadline: DEADLINE })
    })
  })

  it('TC-STAT-05 silence: "no response" after the deadline; the lead removes someone with no money; the operator decides for someone with money', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const b = await ready(deal, '200000')
    for (const x of [a, b]) await statementSince(x.u)
    const due = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [b.p])).rows[0]!.d
    await pay(b.p, due)
    await decide((await valuation(deal, '600000000')).json().id)
    expect((await staffList(deal)).map((r) => r.clock)).toEqual(['open', 'open'])
    await at(AFTER, async () => {
      expect((await statusOf(a.u, deal)).overlays).toContain('no_response')
      const staffView = (await inject('GET', `/api/review/deals/${deal}/participations`, reviewer)).json().participations
      expect(staffView.every((x: { overlays: string[] }) => x.overlays.includes('no_response'))).toBe(true)
      const list = await staffList(deal)
      expect(Object.fromEntries(list.map((r) => [r.participation_id, [r.clock, r.next]]))).toEqual({
        [a.p]: ['lapsed', 'may_remove'],
        [b.p]: ['lapsed', 'operator_decides'],
      })
      // silence is not agreement: the instruction stays void and the step is still the investor's
      expect(await validInstruction(a.p)).toBe(0)
      // the operator excludes only someone with money, only with the pack's notice
      const rcA = list.find((r) => r.participation_id === a.p)!.id
      const rcB = list.find((r) => r.participation_id === b.p)!.id
      expect((await inject('POST', `/api/review/reconfirmations/${rcA}/exclude`, reviewer, { evidence: 'Mailed twice.' })).json().error).toMatch(/remove them/)
      expect((await inject('POST', `/api/review/reconfirmations/${rcB}/exclude`, reviewer, { evidence: 'Mailed twice.' })).json().error).toMatch(
        /reconfirm_exclusion_notice/,
      )
      // the lead removes the one with no money; the reconfirmation ends with the part
      expect((await inject('POST', `/api/deals/${deal}/participations/${a.p}/remove`, lead, {})).json()).toEqual({ outcome: 'removed' })
      expect((await rcRow(a.p)).state).toBe('ended')
    })
  })

  it('TC-STAT-05 the operator excludes a silent person with money after the pack\'s notice: evidence kept, refund to do, the notice shown to them; not before the deadline', async () => {
    const deal = await liveDeal(lead)
    const b = await ready(deal, '200000')
    await statementSince(b.u)
    const due = (await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [b.p])).rows[0]!.d
    await pay(b.p, due)
    // the deal's pack, with the operator's words for this notice added as a new pack version
    const packId = (await t.owner.query<{ pack_id: string }>('SELECT pack_id FROM deal WHERE id = $1', [deal])).rows[0]!.pack_id
    const content = (await t.owner.query<{ content: Record<string, unknown> & { legal_texts: unknown[]; key: string } }>('SELECT content FROM regime_pack WHERE id = $1', [packId]))
      .rows[0]!.content
    const NOTICE = 'You did not answer the changed terms in time, so you are excluded and your money will be refunded.'
    const next = {
      ...content,
      key: `notice-test-${randomUUID().slice(0, 8)}`,
      legal_texts: [
        ...content.legal_texts,
        { text_key: 'reconfirm_exclusion_notice', variant: 'default', version: 1, format: 'plain', body: NOTICE, required_bold: [], is_placeholder: false },
      ],
    }
    const { insertPack } = await import('../store/packs.ts')
    const newPack = await tx(t.owner, (c) => insertPack(c, next as never, { builtIn: false, by: null }))
    await t.owner.query('UPDATE deal SET pack_id = $2 WHERE id = $1', [deal, newPack])
    await decide((await valuation(deal, '600000000')).json().id)
    const rc = (await staffList(deal))[0]!.id
    expect((await inject('POST', `/api/review/reconfirmations/${rc}/exclude`, reviewer, { evidence: 'Mailed twice.' })).json().error).toMatch(/not passed/)
    await at(AFTER, async () => {
      expect((await inject('POST', `/api/review/reconfirmations/${rc}/exclude`, reviewer, { evidence: ' x ' })).json().error).toMatch(/Write down/)
      // a reviewer with a stake cannot
      expect((await inject('POST', `/api/review/reconfirmations/${rc}/exclude`, b.u, { evidence: 'Mailed twice.' })).statusCode).not.toBe(200)
      const r = await inject('POST', `/api/review/reconfirmations/${rc}/exclude`, reviewer, { evidence: 'Mailed twice, called once.' })
      expect(r.json(), r.body).toMatchObject({ outcome: 'excluded_at_close' })
    })
    expect(await outcomeOf(b.p)).toBe('excluded_at_close')
    expect((await rcRow(b.p)).state).toBe('ended')
    const x = (await t.owner.query('SELECT notice_text, evidence, deadline_at FROM reconfirm_exclusion WHERE reconfirmation_id = $1', [rc])).rows[0]!
    expect(x).toMatchObject({ notice_text: NOTICE, evidence: 'Mailed twice, called once.', deadline_at: new Date(DEADLINE) })
    expect(await count("SELECT count(*) AS n FROM refund_todo_event WHERE participation_id = $1 AND kind = 'reason' AND value = 'excluded_at_close'", [b.p])).toBe(1)
    const mine = (await inject('GET', '/api/my/participations', b.u)).json().participations
    expect(mine.find((m: { id: string }) => m.id === b.p).exclusion_notice).toBe(NOTICE)
    await expect(t.owner.query('UPDATE reconfirm_exclusion SET evidence = $2 WHERE reconfirmation_id = $1', [rc, 'other'])).rejects.toThrow()
  })

  it('TC-STAT-05 an expired statement stops the clock until it is renewed; reminders go every N days only while the clock runs', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    await statementSince(a.u)
    await decide((await valuation(deal, '600000000')).json().id)
    const rc = (await rcRow(a.p)).id
    // every three days, whatever earlier tests left as the newest settings
    await t.owner.query(
      `INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days)
       SELECT coalesce(max(version), 0) + 1, true, true, true, ARRAY['admin','reviewer'], 2, 3 FROM operator_policy`,
    )
    const remind = (when: Date) =>
      runReminders({ db: t.app, now: () => when, mail: { ...mailQueue({ db: t.app, k: t.keyring, now: () => when, mailer: async () => new FakeOutbox(t.app) }, () => undefined), flush: async () => undefined } })
    const reminded = () => count("SELECT count(*) AS n FROM mail_reminder WHERE kind = 'reconfirm' AND about_id = $1", [rc])
    await remind(new Date('2026-11-12T09:00:00Z'))
    expect(await reminded()).toBe(0)
    await remind(new Date('2026-11-13T09:00:01Z'))
    expect(await reminded()).toBe(1)
    await remind(new Date('2026-11-14T09:00:01Z'))
    expect(await reminded()).toBe(1)
    // the statement ran out on Fri 13 Nov 00:00 and was renewed on Mon 16 Nov 00:00: three days paused
    await t.owner.query("UPDATE eligibility_statement SET expires_at = '2026-11-13T00:00:00Z' WHERE user_id = $1", [a.u.id])
    await at(new Date('2026-11-15T09:00:00Z'), async () => expect((await staffList(deal))[0]).toMatchObject({ clock: 'paused', deadline: null }))
    await remind(new Date('2026-11-17T09:00:01Z'))
    expect(await reminded()).toBe(1)
    await t.owner.query(
      `INSERT INTO eligibility_statement (id, user_id, regime, pack_id, category, qualifies, answers, legal_text_sha256, signed_name, signed_on, payload_sha256, ip, auth_method, expires_at, created_at)
       SELECT $2, user_id, regime, pack_id, category, qualifies, answers, legal_text_sha256, signed_name, signed_on, payload_sha256, ip, auth_method, '2027-11-16T00:00:00Z', '2026-11-16T00:00:00Z'
         FROM eligibility_statement WHERE user_id = $1 LIMIT 1`,
      [a.u.id, randomUUID()],
    )
    await at(AFTER, async () => expect((await staffList(deal))[0]).toMatchObject({ clock: 'open', deadline: '2026-11-21T00:00:00.000Z' }))
    await remind(new Date('2026-11-17T09:00:01Z'))
    expect(await reminded()).toBe(2)
    // agreed: no more reminders
    await at(AFTER, async () => expect((await agree(a.u, a.p)).statusCode).toBe(200))
    await remind(new Date('2026-11-20T09:00:01Z'))
    expect(await reminded()).toBe(2)
  }, OVER_THE_WHOLE_DATABASE)

  it('TC-STAT-05 §5.3 a second change replaces the first and restarts the clock: the one who agreed compares with what they agreed, the silent one with the older version', async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const b = await ready(deal, '200000')
    for (const x of [a, b]) await statementSince(x.u)
    const first = (await dealRow(deal)).approved_version
    await decide((await valuation(deal, '600000000')).json().id)
    const agreedTo = (await dealRow(deal)).approved_version
    expect((await agree(a.u, a.p)).statusCode).toBe(200)
    await at(new Date('2026-11-12T09:00:00Z'), async () => {
      await decide((await valuation(deal, '700000000', 'Higher again.')).json().id)
      const ra = await reconfirmOf(a.u, a.p)
      const rb = await reconfirmOf(b.u, b.p)
      expect(ra).toMatchObject({ compared_to: agreedTo, summary: 'Higher again.', deadline: '2026-11-20T00:00:00.000Z' })
      expect(rb).toMatchObject({ compared_to: first, summary: 'Higher again.' })
      expect(ra.differences).toContainEqual({ field: 'key_terms.pre_money_minor', before: '600000000', after: '700000000' })
      expect(rb.differences).toContainEqual({ field: 'key_terms.pre_money_minor', before: '500000000', after: '700000000' })
      // the replaced one cannot be answered
      const old = (await t.owner.query<{ id: string }>("SELECT id FROM reconfirmation WHERE participation_id = $1 AND state = 'superseded'", [b.p])).rows[0]!.id
      expect((await inject('POST', `/api/my/participations/${b.p}/reconfirmation/agree`, b.u, { reconfirmation_id: old, agree: true })).json().error).toMatch(
        /nothing to reconfirm/,
      )
    })
  })

  // ---------- 7c: one person's terms, taking a change back, a larger allocation ----------

  const ON_TOP_4 = { kind: 'percent', bps: 400, mode: 'on_top' }
  // run alone, this block may find no operator policy yet (the pack's defaults stand); one is written either way
  const allowLinkTerms = async (on: boolean) =>
    (await count('SELECT count(*) AS n FROM operator_policy'))
      ? linkTermsPolicy(on)
      : t.owner.query(
          "INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count) VALUES (1, $1, true, true, ARRAY['admin', 'reviewer'], 2)",
          [on],
        )
  const linkTermsPolicy = (on: boolean) =>
    t.owner.query(
      `INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days, cancel_fee_note, amount_proposal_days, reconfirm_days, changed_by)
       SELECT version + 1, $1, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days, cancel_fee_note, amount_proposal_days, 5, $2
         FROM operator_policy ORDER BY version DESC LIMIT 1`,
      [on, reviewer.id],
    )
  async function personTerms(deal: string, p: string, body: Record<string, unknown>, who = lead) {
    return inject('POST', `/api/deals/${deal}/participations/${p}/terms`, who, {
      carry_bps: 2000,
      fee: ON_TOP_4,
      summary: 'The fee we agreed on the phone.',
      base_version: (await dealRow(deal)).approved_version,
      ...body,
    })
  }
  const partRow = async (p: string) =>
    (
      await t.owner.query<{ cash_due_minor: string; invest_minor: string; agreed_terms_n: number; terms_version: number }>(
        'SELECT cash_due_minor::text, invest_minor::text, agreed_terms_n, terms_version FROM participation WHERE id = $1',
        [p],
      )
    ).rows[0]!

  it("TC-CHG-02 / TC-STAT-05 one person's terms: only they reconfirm and sign again; the amount to pay is worked out again and someone paid in full owes the difference", async () => {
    await allowLinkTerms(true)
    const deal = await liveDeal(lead)
    const a = await ready(deal, '1000000')
    const b = await ready(deal, '200000')
    await pay(a.p, '1000000')
    expect((await statusOf(a.u, deal)).status).toBe('funded')
    const before = (await dealRow(deal)).approved_version
    const r = await personTerms(deal, a.p, {})
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().state).toBe('submitted')
    const cid = r.json().id as string
    // nothing moves before the reviewer decides
    expect((await partRow(a.p)).cash_due_minor).toBe('1000000')
    const shown = (await inject('GET', `/api/review/changes/${cid}`, reviewer)).json()
    expect(shown).toMatchObject({ person: { commitments: 1 }, needs_judgement: false, resign: true, summary: 'The fee we agreed on the phone.' })
    expect(shown.differences).toEqual([{ field: 'lead_fee', before: 'No fee', after: '4.00% added on top of the commitment' }])
    expect((await inject('GET', `/api/deals/${deal}/changes`, lead)).json().changes[0].changes).toEqual(shown.differences)
    // one change at a time, for the whole deal too
    expect((await ask(deal, (d) => (d.terms!.target_close = '2027-02-28'))).json().error).toMatch(/Another change/)
    const ok = await decide(cid)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json().state).toBe('applied')
    // no new deal version: the deal is the same for everyone else
    expect((await dealRow(deal)).approved_version).toBe(before)
    expect(await pending(a.p)).toBe(1)
    expect(await pending(b.p)).toBe(0)
    expect(await validInstruction(a.p)).toBe(0)
    expect(await validInstruction(b.p)).toBe(1)
    expect(await partRow(a.p)).toMatchObject({ cash_due_minor: '1040000', invest_minor: '1000000', terms_version: 2, agreed_terms_n: 0 })
    expect((await partRow(b.p)).terms_version).toBe(1)
    expect(await got(a.u.email, VOID)).toBe(true)
    expect(await got(a.u.email, RECONFIRM)).toBe(true)
    expect(await got(b.u.email, UPDATED)).toBe(false)
    expect(await count('SELECT count(*) AS n FROM invitation_terms WHERE invitation_id = (SELECT invitation_id FROM participation WHERE id = $1)', [a.p])).toBe(2)
    // the investor sees their own terms change, signs the new deal sheet and agrees on one screen
    const rc = await reconfirmOf(a.u, a.p)
    expect(rc).toMatchObject({ summary: 'The fee we agreed on the phone.', sign_again: true, compared_to: before })
    expect(rc.differences).toEqual([{ field: 'key_terms.lead_fee', before: 'No fee', after: '4.00% added on top of the commitment' }])
    expect((await statusOf(a.u, deal)).status).toBe('reconfirm')
    const agreed = await agree(a.u, a.p)
    expect(agreed.json(), agreed.body).toEqual({ ok: true, signed_again: true })
    expect((await partRow(a.p)).agreed_terms_n).toBe(1)
    // §5.3: paid in full before, now short by the new fee
    expect((await statusOf(a.u, deal)).status).toBe('part_paid')
    expect((await instructions(a.u, a.p)).statusCode).toBe(200)
    // nobody else sees one person's terms among the deal's updates
    expect((await inject('GET', `/api/my/deals/${deal}/updates`, b.u)).json().updates).toEqual([])
    // the frozen terms never change except to a set a change wrote
    await expect(
      t.owner.query("UPDATE deal_invitation SET terms_snapshot = terms_snapshot || '{\"carry_bps\": 0}' WHERE id = (SELECT invitation_id FROM participation WHERE id = $1)", [a.p]),
    ).rejects.toThrow(/frozen terms cannot change/)
  })

  it("TC-CHG-02 one person's fixed fee in another currency reads in that currency for the lead and the reviewer", async () => {
    await allowLinkTerms(true)
    const deal = await liveDeal(lead, { terms: { ...(draftFor('x').terms as object), currency: 'EUR' } })
    const a = await ready(deal, '1000000')
    const r = await personTerms(deal, a.p, { fee: { kind: 'fixed', minor: '50000', mode: 'on_top' } })
    expect(r.statusCode, r.body).toBe(200)
    const cid = r.json().id as string
    const words = [{ field: 'lead_fee', before: 'No fee', after: '€500.00 added on top of the commitment' }]
    expect((await inject('GET', `/api/review/changes/${cid}`, reviewer)).json().differences).toEqual(words)
    expect((await inject('GET', `/api/deals/${deal}/changes`, lead)).json().changes[0].changes).toEqual(words)
    expect((await inject('POST', `/api/deals/${deal}/changes/${cid}/withdraw`, lead, {})).statusCode).toBe(200)
  })

  it("TC-CHG-02 one person's terms refused: the operator's switch, nothing changed, a fee as large as the commitment, a stake, no longer live; a lower fee leaves money to refund", async () => {
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    await allowLinkTerms(false)
    const off = await personTerms(deal, a.p, {})
    expect(off.json().error).toMatch(/does not allow terms that differ/)
    await allowLinkTerms(true)
    expect((await personTerms(deal, a.p, { fee: { kind: 'none' } })).json().error).toMatch(/Nothing has changed/)
    expect((await personTerms(deal, a.p, { fee: { kind: 'fixed', minor: '200000', mode: 'deducted' } })).json().error).toMatch(/whole of a commitment/)
    expect((await personTerms(deal, a.p, { carry_bps: 10001 })).json().error).toMatch(/Carry must be/)
    expect((await personTerms(deal, a.p, {}, a.u)).statusCode).not.toBe(200)
    expect((await personTerms(deal, a.p, { base_version: (await dealRow(deal)).approved_version - 1 })).json().error).toMatch(/Someone has changed/)
    // one change at a time: a deal change waiting for review stops one person's
    const open = (await ask(deal, (d) => (d.files!.memo = memo('Waiting.')))).json().id
    expect((await personTerms(deal, a.p, {})).json().error).toMatch(/Another change/)
    await inject('POST', `/api/deals/${deal}/changes/${open}/withdraw`, lead, {})
    // a fee lowered after full payment: the difference is money to refund
    const cid = (await personTerms(deal, a.p, {})).json().id
    expect((await decide(cid)).json().state).toBe('applied')
    expect((await agree(a.u, a.p)).statusCode).toBe(200)
    await pay(a.p, '208000')
    expect((await statusOf(a.u, deal)).status).toBe('funded')
    const back = (await personTerms(deal, a.p, { fee: { kind: 'none' }, summary: 'No fee after all.' })).json().id
    expect((await decide(back)).json().state).toBe('applied')
    expect((await partRow(a.p)).cash_due_minor).toBe('200000')
    expect((await agree(a.u, a.p)).statusCode).toBe(200)
    expect((await statusOf(a.u, deal)).status).toBe('refund_due')
    // only while live
    await t.owner.query("UPDATE deal SET state = 'closing_requested' WHERE id = $1", [deal])
    expect((await personTerms(deal, a.p, {})).json().error).toMatch(/closing request withdrawn first/)
    await t.owner.query("UPDATE deal SET state = 'closing' WHERE id = $1", [deal])
    expect((await personTerms(deal, a.p, {})).json().error).toBe('A change that investors must reconfirm needs the deal back in live, or cancelled.')
    // cancelled the real way (§5.1 has no way back): the plain refusal, not "back in live, or cancelled"
    await t.owner.query("UPDATE deal SET state = 'live' WHERE id = $1", [deal])
    const cancel = await inject('POST', `/api/deals/${deal}/cancel-request`, lead, { reason: 'The company withdrew' })
    expect(cancel.statusCode, cancel.body).toBe(200)
    const confirmed = await inject('POST', `/api/review/cancel-requests/${cancel.json().id}/confirm`, reviewer, {})
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    const refused = await personTerms(deal, a.p, {})
    expect(refused.statusCode).not.toBe(200)
    expect(refused.json().error).toBe('This deal cannot be changed in its state.')
  })

  it('TC-STAT-05 §5.3 taking a change back: a silent person whose agreed version is in force again has nothing to reconfirm; the one who agreed to the change is asked again', async () => {
    await allowLinkTerms(true)
    const deal = await liveDeal(lead)
    const a = await ready(deal, '200000')
    const b = await ready(deal, '200000')
    await pay(b.p, '200000')
    const first = (await dealRow(deal)).approved_version
    const name = (await dealRow(deal)).draft.company!.legal_name
    await decide((await valuation(deal, '600000000')).json().id)
    expect((await agree(a.u, a.p)).statusCode).toBe(200)
    // b stays silent with money on hand; the lead takes the change back through the normal path
    const undo = await ask(deal, (d) => {
      d.terms!.pre_money_minor = '500000000'
      d.company!.legal_name = name
    }, 'We are going back to the earlier valuation.')
    const row = (await t.owner.query<{ snapshot: Record<string, unknown> }>('SELECT snapshot FROM deal_version WHERE deal_id = $1 AND n = $2', [deal, first])).rows[0]!
    expect((await t.owner.query<{ s: string }>('SELECT proposed_snapshot AS s FROM change_request WHERE id = $1', [undo.json().id])).rows[0]!.s).toEqual(row.snapshot)
    expect((await decide(undo.json().id)).json().state).toBe('applied')
    const now = (await dealRow(deal)).approved_version
    expect(await pending(b.p)).toBe(0)
    expect((await t.owner.query('SELECT agreed_version FROM participation WHERE id = $1', [b.p])).rows[0]!.agreed_version).toBe(now)
    expect((await statusOf(b.u, deal)).status).toBe('funded')
    expect((await instructions(b.u, b.p)).statusCode).toBe(200)
    expect(await pending(a.p)).toBe(1)
    expect((await reconfirmOf(a.u, a.p)).differences).toContainEqual({ field: 'key_terms.pre_money_minor', before: '600000000', after: '500000000' })
    // the same for one person's terms put back while they stayed silent
    const c1 = (await personTerms(deal, b.p, {})).json().id
    await decide(c1)
    expect(await pending(b.p)).toBe(1)
    const c2 = (await personTerms(deal, b.p, { fee: { kind: 'none' }, summary: 'Back to no fee.' })).json().id
    await decide(c2)
    expect(await pending(b.p)).toBe(0)
    expect(await partRow(b.p)).toMatchObject({ cash_due_minor: '200000', agreed_terms_n: 2 })
    // one person's terms are never among anyone else's updates
    const ups = (await inject('GET', `/api/my/deals/${deal}/updates`, a.u)).json().updates as Array<{ summary: string }>
    expect(ups.map((x) => x.summary)).toEqual(['We are going back to the earlier valuation.'])
    expect((await statusOf(b.u, deal)).status).toBe('funded')
  })

  it('TC-ALO-04 R-ALO-04 a larger allocation tells the lead when people are waiting', async () => {
    const deal = await liveDeal(lead, { terms: { ...draftFor('x').terms, allocation_minor: '1000000', over_allocation: 'stop_and_waitlist' } })
    const full = await investor(deal)
    const done = await commit(full.u, deal, full.entity, '1000000')
    expect(done.statusCode, done.body).toBe(200)
    const w = await investor(deal)
    expect((await inject('POST', `/api/my/deals/${deal}/waitlist`, w.u, { desired_minor: '200000' })).statusCode).toBe(200)
    const roomMails = async () => (await subjects(lead.email)).filter((x) => x.startsWith('Room may have opened')).length
    const was = await roomMails()
    const cid = (await ask(deal, (d) => (d.terms!.allocation_minor = '2000000'), 'More room.')).json().id
    expect((await decide(cid, { verdict: 'notice', reason: 'More room for the waiting list.' })).json().state).toBe('applied')
    expect(await roomMails()).toBe(was + 1)
    expect((await mailTo(lead.email)).some((m) => m.body.includes('allocation of a deal with people on its waiting list is now larger'))).toBe(true)
  })
})

describe('D4 whom to invite (R-PIP-06, decision R29)', () => {
  it('TC-PIP-05 no list and no targeted invitation before the lead confirms the operator’s text, by version; another lead’s confirmation does not count; the sandbox asks too', async () => {
    const lead5 = await person('pip5-lead@example.test')
    const deal = await liveDeal(lead5, {}, { confirm: false })
    const link = (await links(deal, lead5)).find((l) => l.is_default)!.id
    const row = 'Pat Expected, pat5@example.test, 1000, standard, met at a dinner'
    const refusedAll = async (why: RegExp) => {
      for (const [url, body] of [
        [`/api/deals/${deal}/pipeline`, { text: row }],
        [`/api/deals/${deal}/pipeline`, { text: row, dry_run: true }],
        [`/api/deals/${deal}/targeted`, { email: 'tara5@example.test', link_id: link }],
      ] as const) {
        const r = await inject('POST', url, lead5, body)
        expect(r.statusCode, url).toBe(409)
        expect(r.json().error, url).toMatch(why)
      }
    }
    // this instance is in the sandbox: the text is the template's placeholder and still has to be confirmed
    expect((await t.owner.query('SELECT mode FROM instance_profile')).rows[0].mode).toBe('sandbox')
    const shown = (await inject('GET', `/api/deals/${deal}/invitee-policy`, lead5)).json()
    expect(shown).toMatchObject({ confirmed: false, confirmed_before: false, text: { version: 1, placeholder: true } })
    expect(shown.text.body).toMatch(/whom a lead may invite/)
    await refusedAll(/confirm it first/)
    expect(await count('SELECT count(*) AS n FROM pipeline_entry WHERE deal_id = $1', [deal])).toBe(0)
    expect(await count('SELECT count(*) AS n FROM targeted_invite WHERE deal_id = $1', [deal])).toBe(0)

    // the lead's own confirmation, made on another deal, does not count for this one's lead
    const other = await liveDeal(lead)
    expect((await inject('GET', `/api/deals/${other}/invitee-policy`, lead)).json().confirmed).toBe(true)
    await refusedAll(/confirm it first/)
    // what was confirmed must be what is in force: another version number or other words are refused
    for (const wrong of [{ version: 2, sha256: shown.text.sha256 }, { version: 1, sha256: '0'.repeat(64) }]) {
      const r = await inject('POST', `/api/deals/${deal}/invitee-policy`, lead5, wrong)
      expect(r.statusCode).toBe(409)
      expect(r.json().error).toMatch(/changed this text/)
    }
    // someone who is not a lead of this deal cannot confirm on it
    expect((await inject('POST', `/api/deals/${deal}/invitee-policy`, lead, { version: 1, sha256: shown.text.sha256 })).statusCode).toBe(409)

    const ok = await inject('POST', `/api/deals/${deal}/invitee-policy`, lead5, { version: 1, sha256: shown.text.sha256 })
    expect(ok.statusCode, ok.body).toBe(200)
    // confirming again records nothing new
    expect((await inject('POST', `/api/deals/${deal}/invitee-policy`, lead5, { version: 1, sha256: shown.text.sha256 })).statusCode).toBe(200)
    const lead5Id = (await t.owner.query<{ id: string }>("SELECT id FROM user_account WHERE email = 'pip5-lead@example.test'")).rows[0]!.id
    const acks = (
      await t.owner.query<{ id: string; text_version: number; text_sha256: string; deal_id: string; pack_id: string; created_at: Date }>(
        'SELECT id, text_version, text_sha256, deal_id, pack_id, created_at FROM invitee_policy_ack WHERE user_id = $1',
        [lead5Id],
      )
    ).rows
    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({ text_version: 1, text_sha256: shown.text.sha256, deal_id: deal })
    expect(acks[0]!.created_at).toBeInstanceOf(Date)
    const audit = (
      await t.owner.query<{ actor_id: string; detail: string }>(
        "SELECT a.actor_id, d.detail FROM audit a JOIN audit_detail d ON d.audit_seq = a.seq WHERE a.action = 'invitee_policy.confirmed' AND a.entity_id = $1",
        [acks[0]!.id],
      )
    ).rows
    expect(audit.map((a) => ({ ...a, detail: JSON.parse(a.detail) }))).toEqual([{ actor_id: lead5Id, detail: { version: 1, sha256: shown.text.sha256 } }])
    // a confirmation is never changed or taken away
    await expect(t.app.query('UPDATE invitee_policy_ack SET text_version = 2 WHERE id = $1', [acks[0]!.id])).rejects.toThrow()
    await expect(t.app.query('DELETE FROM invitee_policy_ack WHERE id = $1', [acks[0]!.id])).rejects.toThrow()

    const added = await inject('POST', `/api/deals/${deal}/pipeline`, lead5, { text: row })
    expect(added.statusCode, added.body).toBe(200)
    expect(added.json().added).toBe(1)
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead5, { email: 'tara5@example.test', link_id: link })).statusCode).toBe(200)

    // the operator loads a pack with a new version of the text: refused again until confirmed again
    const before = (await t.owner.query<{ active_pack_id: string }>('SELECT active_pack_id FROM instance_profile')).rows[0]!.active_pack_id
    const pack = (await packContent(t.owner, before))!
    const newer = {
      ...pack,
      version: pack.version + 1000,
      legal_texts: pack.legal_texts.map((x) => (x.text_key === 'invitee_policy' ? { ...x, version: 2, body: `${x.body} Second version.` } : x)),
    }
    const newId = await tx(t.owner as never, (c) => insertPack(c, newer, { builtIn: false, by: null }))
    await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [newId])
    try {
      const again = (await inject('GET', `/api/deals/${deal}/invitee-policy`, lead5)).json()
      expect(again).toMatchObject({ confirmed: false, confirmed_before: true, text: { version: 2 } })
      await refusedAll(/changed its text/)
      const pipe = (await inject('GET', `/api/deals/${deal}/pipeline`, lead5)).json().rows as Array<{ id: string; targeted_invite: string | null }>
      const sent = pipe[0]!
      // sending from the list and resending are refused as well
      const viaList = await inject('POST', `/api/deals/${deal}/pipeline/invite`, lead5, { entries: [{ id: sent.id, link_id: link }], confirm_count: 1, plan_sha256: '0'.repeat(64) })
      expect(viaList.json().error).toMatch(/changed its text/)
      const tid = (await t.owner.query<{ id: string }>("SELECT id FROM targeted_invite WHERE deal_id = $1 AND email = 'tara5@example.test'", [deal])).rows[0]!.id
      const resend = await inject('POST', `/api/deals/${deal}/targeted/${tid}/resend`, lead5, {})
      expect(resend.json().error).toMatch(/changed its text/)
      const ok2 = await inject('POST', `/api/deals/${deal}/invitee-policy`, lead5, { version: 2, sha256: again.text.sha256 })
      expect(ok2.statusCode, ok2.body).toBe(200)
      expect((await inject('POST', `/api/deals/${deal}/targeted/${tid}/resend`, lead5, {})).statusCode).toBe(200)
      expect(await count('SELECT count(*) AS n FROM invitee_policy_ack WHERE user_id = $1', [lead5Id])).toBe(2)
    } finally {
      await t.owner.query('UPDATE instance_profile SET active_pack_id = $1', [before])
    }
  })
})

describe('D4 lead panel: list, waiting on, days, figures, export (R-ADM-02, R-ADM-05, R-ADM-07, R-ADM-11)', () => {
  interface Row {
    invitation_id: string
    participation_id: string | null
    status: string
    label: string
    waiting: string | null
    days: number | null
    own: boolean
    entity: string | null
    commitment_minor: string | null
    received_minor: string
    lead_fee_minor: string
    carry_bps: number
  }
  const panel = async (deal: string, q = '', who = lead) => inject('GET', `/api/deals/${deal}/panel${q}`, who)
  const rowsOf = async (deal: string, q = '') => (await panel(deal, q)).json().rows as Row[]
  async function receive(p: string, amount: string) {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: amount,
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
  }
  async function committed(deal: string, amount = '1000000', o: { entityName?: string; leader?: Client; signed?: boolean; link?: string } = {}) {
    const ls = await links(deal, o.leader)
    const cookie = await open(tokenOf(await urlOf(deal, o.link ?? ls.find((l) => l.is_default && l.carry_bps === 2000)!.id, o.leader)))
    const u = await person(unique('panel'), cookie)
    expect((await inject('POST', '/api/invite/accept', u, {})).statusCode).toBe(200)
    await qualify(u)
    const entity = await newEntity(u, o.entityName)
    await passKyc(entity)
    expect((await commit(u, deal, entity, amount)).statusCode).toBe(200)
    const p = await pid(u, deal)
    if (o.signed !== false) expect((await sign(u, p)).statusCode).toBe(200)
    return { u, entity, p }
  }
  /** A new policy version with these export roles, keeping the rest; with no policy yet, the pack's defaults as policyNow reads them. */
  async function exportTo(roles: string[]) {
    await t.owner.query(
      `INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count)
       SELECT coalesce(max(version), 0) + 1,
              coalesce((array_agg(per_link_terms ORDER BY version DESC))[1], true), coalesce((array_agg(generic_links ORDER BY version DESC))[1], true),
              coalesce((array_agg(bulk_promo ORDER BY version DESC))[1], true), $1, coalesce((array_agg(reminder_count ORDER BY version DESC))[1], 2)
         FROM operator_policy`,
      [roles],
    )
  }
  const exportRoles = async () =>
    (await t.owner.query<{ export_roles: string[] }>('SELECT export_roles FROM operator_policy ORDER BY version DESC LIMIT 1')).rows[0]?.export_roles ?? ['admin', 'reviewer']

  it('TC-STAT-06 / TC-ADM-02 each person by status and who it waits on; days at the step by the fixed clock; filters; a refusal reads as with the operator; no documents or reasons', async () => {
    const deal = await liveDeal(lead)
    const a = await investor(deal)
    const b = await committed(deal)
    expect((await instructions(b.u, b.p)).statusCode).toBe(200)
    const c = await committed(deal)
    await receive(c.p, '1000000')
    const e = await committed(deal)
    await receive(e.p, '500000')
    await t.owner.query("UPDATE participation SET outcome = 'rejected_kyc', ended_at = now() WHERE id = $1", [e.p])
    // a case with a reviewer: what the lead sees is only who it waits on
    const f = await committed(deal, '1000000', { signed: false })
    await t.owner.query("UPDATE participation SET identity_review = 'pending' WHERE id = $1", [f.p])
    // an identity check sent to a reviewer
    const k = await committed(deal, '1000000', { signed: false })
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) SELECT $1, id, current_version, 'manual', 'pending_review' FROM legal_entity WHERE id = $2", [
      randomUUID(),
      k.entity,
    ])
    // left the deal with money still to give back
    const w = await committed(deal)
    await receive(w.p, '300000')
    await t.owner.query("UPDATE participation SET outcome = 'withdrawn', ended_at = now() WHERE id = $1", [w.p])
    // paid in full with a refund being prepared: a reviewer's
    const rf = await committed(deal)
    await receive(rf.p, '1000000')

    const r = await panel(deal)
    expect(r.statusCode, r.body).toBe(200)
    const rows = r.json().rows as Row[]
    const row = (p: string) => rows.find((x) => x.participation_id === p)!
    expect(rows.find((x) => x.participation_id === null && x.invitation_id && x.status === 'deciding')).toBeTruthy()
    expect(row(b.p)).toMatchObject({ status: 'to_pay', waiting: 'investor', entity: 'Fay Fictional', commitment_minor: '1000000', received_minor: '0' })
    expect(row(c.p)).toMatchObject({ status: 'funded', waiting: null, received_minor: '1000000' })
    expect(row(e.p)).toMatchObject({ status: 'with_operator', label: 'With the operator', waiting: 'reviewer' })
    expect(row(f.p).waiting).toBe('reviewer')
    expect(row(k.p)).toMatchObject({ status: 'verifying', waiting: 'reviewer' })
    expect(row(w.p)).toMatchObject({ status: 'withdrawn', waiting: 'reviewer' })
    expect(row(rf.p)).toMatchObject({ status: 'funded', waiting: null })
    // £0.01 too much, its refund approved and on its way: funded again, but a reviewer's until the refund is done
    await receive(rf.p, '1')
    const prep = await inject('POST', `/api/review/participations/${rf.p}/refunds`, reviewer, { amount_minor: '1' })
    expect(prep.statusCode, prep.body).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${prep.json().id}/approve`, reviewer2)).statusCode).toBe(200)
    expect((await rowsOf(deal)).find((x) => x.participation_id === rf.p)).toMatchObject({ status: 'funded', waiting: 'reviewer' })
    // R-ADM-05, R-KYC-02.1: no refusal, no identity review, no overlay names, no documents
    expect(r.body).not.toMatch(/not_approved|Not approved|identity_review|needs_check|rejected|overlays|kyc/i)
    expect(rows.every((x) => !x.own)).toBe(true)
    // "I have paid": now the reviewer's to check
    expect((await inject('POST', `/api/my/participations/${b.p}/paid`, b.u, {})).statusCode).toBe(200)
    expect((await rowsOf(deal)).find((x) => x.participation_id === b.p)).toMatchObject({ status: 'payment_sent', waiting: 'reviewer' })

    // filters, and how many are in each
    expect(new Set((await rowsOf(deal, '?status=funded')).map((x) => x.participation_id))).toEqual(new Set([c.p, rf.p]))
    expect((await rowsOf(deal, '?waiting=none')).map((x) => x.participation_id)).toEqual([c.p])
    expect(new Set((await rowsOf(deal, '?waiting=reviewer')).map((x) => x.participation_id))).toEqual(new Set([b.p, e.p, f.p, k.p, w.p, rf.p]))
    expect((await rowsOf(deal, '?status=with_operator&waiting=investor')).length).toBe(0)
    expect((await panel(deal, '?status=nonsense')).statusCode).toBe(400)
    expect((await panel(deal, '?waiting=lead&extra=1')).statusCode).toBe(400)
    expect((await panel(deal)).json().counts).toMatchObject({ status: { funded: 2, deciding: 1, payment_sent: 1, with_operator: 1, withdrawn: 1 }, waiting: { none: 1 } })

    // days at the step, by the app's clock: from the latest thing recorded on the person's part
    await t.owner.query("UPDATE deal_invitation SET created_at = created_at - interval '2 days' WHERE deal_id = $1 AND user_id = $2", [deal, a.u.id])
    const was = clock
    clock = new Date(Date.now() + 3 * 86_400_000 + 60_000)
    try {
      const later = await rowsOf(deal)
      expect(later.find((x) => x.participation_id === null)!.days).toBe(5)
      expect(later.find((x) => x.participation_id === c.p)!.days).toBe(3)
      // a new event starts the count again (the database stamps it now: put it at the app's time)
      await receive(c.p, '1')
      await t.owner.query("UPDATE receipt SET created_at = $2 WHERE participation_id = $1 AND amount_minor = 1", [c.p, clock])
      expect((await rowsOf(deal)).find((x) => x.participation_id === c.p)!).toMatchObject({ status: 'refund_due', waiting: 'reviewer', days: 0 })
    } finally {
      clock = was
    }

    // only the lead and the deal's team: an investor, a reviewer or another lead gets "not found"
    for (const who of [b.u, reviewer, admin]) expect((await panel(deal, '', who)).statusCode, who.email).toBe(409)
    const lead2 = await person(unique('panel-other-lead'))
    expect((await panel(deal, '', lead2)).json().error).toBe('Not found.')
  })

  it('TC-ADM-01 the figures come from the rules and match a hand count', async () => {
    const deal = await liveDeal(lead)
    await investor(deal)
    const b = await committed(deal, '2000000')
    const c = await committed(deal, '1000000')
    await receive(c.p, '1000000')
    const d2 = await committed(deal, '1500000')
    await receive(d2.p, '400000')
    const e = await committed(deal, '3000000')
    await receive(e.p, '700000')
    await t.owner.query("UPDATE participation SET outcome = 'rejected_kyc', ended_at = now() WHERE id = $1", [e.p])
    const g = await committed(deal, '500000')
    await receive(g.p, '600000')
    void b
    // a link with a 4% lead fee on top: £10,000 commitment, £10,400 to pay, all paid: the fee is £400 of it
    const feeLink = await inject('POST', `/api/deals/${deal}/links`, lead, {
      kind: 'open',
      carry_bps: 2000,
      fee: { kind: 'percent', bps: 400, mode: 'on_top' },
      reason: 'Arranging fee',
      confirm: true,
    })
    expect(feeLink.statusCode, feeLink.body).toBe(200)
    const h = await committed(deal, '1000000', { link: feeLink.json().id })
    await receive(h.p, '1040000')
    const m = (await panel(deal)).json()
    // by hand: committed = 2,000,000 + 1,000,000 + 1,500,000 + 500,000 (the refused person's 3,000,000 does not count);
    // received = 1,000,000 + 400,000 + 700,000 + 600,000; the refused person's 700,000 is with the operator; g paid 100,000 too much.
    // No lead fee on the default link, so usable gross = what counts: 1,000,000 + 400,000 + 500,000; h adds 1,000,000 of
    // commitment, 1,040,000 received, 40,000 lead fee and 1,000,000 usable.
    expect(m.metrics).toEqual({
      committed_minor: '6000000',
      received_minor: '3740000',
      refund_due_minor: '100000',
      refunded_minor: '0',
      operator_handling_minor: '700000',
      lead_fees_minor: '40000',
      usable_gross_minor: '2900000',
    })
    expect((m.rows as Row[]).find((r) => r.participation_id === h.p)).toMatchObject({ lead_fee_minor: '40000', carry_bps: 2000, received_minor: '1040000' })
    expect(m.currency).toBe('GBP')
  })

  it('TC-ADM-05 the export: refused unless the operator allows leads; formulas guarded; written to the audit', async () => {
    const deal = await liveDeal(lead)
    const x = await committed(deal, '1000000', { entityName: '=HYPERLINK("http://x")' })
    await receive(x.p, '250000')
    const before = await count("SELECT count(*) AS n FROM audit WHERE action = 'investors.exported'")
    const pol = await exportRoles()
    await exportTo(pol.filter((r) => r !== 'lead'))
    try {
      const no = await inject('GET', `/api/deals/${deal}/investors.csv`, lead)
      expect(no.json().error).toMatch(/does not allow/)
      expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'investors.exported'")).toBe(before)
      await exportTo([...pol.filter((r) => r !== 'lead'), 'lead'])
      const r = await inject('GET', `/api/deals/${deal}/investors.csv`, lead)
      expect(r.statusCode, r.body).toBe(200)
      expect(r.headers['content-type']).toMatch(/text\/csv/)
      const lines = r.body.split('\r\n')
      expect(lines[0]).toBe('name,entity,status,waiting_on,days_at_step,currency,commitment,received,lead_fee,carry_percent')
      const line = lines.find((l) => l.includes('HYPERLINK'))!
      expect(line).toContain(`"'=HYPERLINK(""http://x"")"`)
      expect(line).toMatch(/,Part paid,investor,\d+,GBP,10000\.00,2500\.00,0\.00,20\.00$/)
      expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'investors.exported' AND entity_id = $1", [deal])).toBe(1)
      // an investor cannot export
      expect((await inject('GET', `/api/deals/${deal}/investors.csv`, x.u)).statusCode).toBe(409)
    } finally {
      await exportTo(pol)
    }
  })

  it('TC-AUTHZ-06 a lead invests through the same steps as anyone; other investors never see the lead’s commitment', async () => {
    const lead8 = await person(unique('panel-lead'))
    const deal = await liveDeal(lead8)
    const ls = await inject('GET', `/api/deals/${deal}/links`, lead8)
    expect(ls.statusCode, ls.body).toBe(200)
    const cookie = await open(tokenOf(await urlOf(deal, (ls.json().links as LinkView[]).find((l) => l.is_default && l.carry_bps === 2000)!.id, lead8)))
    expect((await inject('POST', '/api/invite/accept', lead8, {}, cookie)).statusCode).toBe(200)
    const entity = leadEntities.get(lead8.id)!
    // not qualified yet: refused as anyone would be
    const early = await commit(lead8, deal, entity, '1234500')
    expect(early.statusCode).not.toBe(200)
    await qualify(lead8)
    await passKyc(entity)
    const ok = await commit(lead8, deal, entity, '1234500')
    expect(ok.statusCode, ok.body).toBe(200)
    const own = (await panel(deal, '', lead8)).json().rows as Row[]
    expect(own.find((r) => r.commitment_minor === '1234500')).toMatchObject({ own: true, status: 'to_sign' })

    // another investor in the same deal: nothing they can read names the lead's amount
    const other = await committed(deal, '1000000', { leader: lead8 })
    for (const url of [`/api/my/deals/${deal}`, `/api/my/deals/${deal}/updates`, '/api/my/participations', '/api/my/deals']) {
      const r = await inject('GET', url, other.u)
      expect(r.statusCode, url).toBe(200)
      expect(r.body, url).not.toMatch(/1234500|12,345|12345\.00/)
    }
  })
})

describe('D4 lead panel: preview, calculator, copy (R-ADM-01, R-ADM-03, R-PIP-05)', () => {
  const tally = async (deal: string) => ({
    parts: await count('SELECT count(*) AS n FROM participation WHERE deal_id = $1', [deal]),
    invitations: await count('SELECT count(*) AS n FROM deal_invitation WHERE deal_id = $1', [deal]),
    views: await count('SELECT count(*) AS n FROM deal_view WHERE deal_id = $1', [deal]),
  })

  it('TC-AUTHZ-05 preview as an investor: read only, the default terms, nothing created, audited; only those who run the deal', async () => {
    const deal = await liveDeal(lead)
    const before = await tally(deal)
    const r = await inject('GET', `/api/deals/${deal}/investor-preview`, lead)
    expect(r.statusCode, r.body).toBe(200)
    const p = r.json()
    expect(p).toMatchObject({ preview: true, read_only: true, name: 'Seedling Round', company: { legal_name: 'Seedling Ltd' } })
    expect(p.key_terms).toMatchObject({ carry: '20.00%', currency: 'GBP', instrument: 'equity' })
    expect(p.warnings.length).toBeGreaterThan(1)
    for (const w of p.warnings) expect(w.text.length, w.variant).toBeGreaterThan(0)
    // no way to commit, nothing of anyone's own
    expect(p).not.toHaveProperty('can_commit')
    expect(p).not.toHaveProperty('participations')
    expect(await tally(deal)).toEqual(before)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'deal.previewed_as_investor' AND entity_id = $1 AND actor_id = $2", [deal, lead.id])).toBe(1)
    // an investor in the deal, a stranger and a reviewer (who reads in the workbench) get the same refusal as a missing deal
    const { u } = await investor(deal)
    for (const who of [u, await person(unique('stranger')), reviewer]) expect((await inject('GET', `/api/deals/${deal}/investor-preview`, who)).statusCode).not.toBe(200)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'deal.previewed_as_investor' AND entity_id = $1", [deal])).toBe(1)
    // before approval there is nothing to preview
    const draft = (await inject('POST', '/api/deals', lead, {})).json().id as string
    const early = await inject('GET', `/api/deals/${draft}/investor-preview`, lead)
    expect(early.statusCode).not.toBe(200)
    expect(early.body).toMatch(/once the deal is approved/)
  })

  it('TC-ADM-01 calculator: what to raise for X to reach the company, by the deal’s fee and payer, as an estimate', async () => {
    const deal = await liveDeal(lead)
    const calc = (id: string, target: string, who = lead) => inject('POST', `/api/deals/${id}/calculator`, who, { target_minor: target })
    // 2.5%, minimum £4,000: £100,000 to the company needs £104,000
    const r = await calc(deal, '10000000')
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toMatchObject({ payer: 'investors', raise_minor: '10400000', fee_minor: '400000', net_minor: '10000000', estimate: true })
    expect(r.json().note).toMatch(/estimate/i)
    expect((await calc(deal, '48750000')).json().raise_minor).toBe('50000000')
    // a draft where the lead pays: raise X, the fee on top
    const ent = leadEntities.get(lead.id)!
    const d2 = (await inject('POST', '/api/deals', lead, {})).json().id as string
    expect((await inject('PUT', `/api/deals/${d2}/draft`, lead, draftFor(ent, { economics: { default_carry_bps: 2000, fee_payer: 'lead' } }))).statusCode).toBe(200)
    expect((await calc(d2, '10000000')).json()).toMatchObject({ payer: 'lead', raise_minor: '10000000', fee_minor: '400000' })
    // the company pays: the fee comes out of what it is paid, so £100,000 to it needs £104,000
    expect((await inject('PUT', `/api/deals/${d2}/draft`, lead, draftFor(ent, { economics: { default_carry_bps: 2000, fee_payer: 'company' } }))).statusCode).toBe(200)
    expect((await calc(d2, '10000000')).json()).toMatchObject({ payer: 'company', raise_minor: '10400000', fee_minor: '400000', net_minor: '10000000' })
    // no payer chosen yet, bad amounts, someone else's deal
    const d3 = (await inject('POST', '/api/deals', lead, {})).json().id as string
    expect((await calc(d3, '10000000')).statusCode).not.toBe(200)
    for (const bad of ['0', '-1', '1.5', '01', '99999999999999999']) expect((await calc(deal, bad)).statusCode, bad).not.toBe(200)
    expect((await calc(deal, '10000000', await person(unique('stranger')))).statusCode).not.toBe(200)
  })

  it('TC-PIP-04 copy a deal: only the listed fields, no company, valuation, price, files or approvals; invited people as name and address', async () => {
    const deal = await liveDeal(lead, {
      terms: { ...draftFor('x').terms, custom_terms: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Pro rata rights.' }] }] } },
    })
    const a = await investor(deal)
    // a targeted invitation from the list, and a list row never invited
    expect((await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: 'name,email,expected\nTara Target,tara.target@example.test,5000\nNed Never,ned@example.test,7000' })).statusCode).toBe(200)
    const rows = (await inject('GET', `/api/deals/${deal}/pipeline`, lead)).json().rows as Array<{ id: string; email: string }>
    await t.owner.query("UPDATE pipeline_entry SET targeted_invite = (SELECT id FROM targeted_invite LIMIT 1) WHERE deal_id = $1 AND email = 'tara.target@example.test'", [deal])
    expect(rows.length).toBe(2)
    if (!(await count('SELECT count(*) AS n FROM targeted_invite'))) {
      // no targeted invitation anywhere yet: send one so the row counts as invited
      const link = (await links(deal)).find((l) => l.is_default && l.carry_bps === 2000)!.id
      expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: 'tara.target@example.test', link_id: link })).statusCode).toBe(200)
      await t.owner.query("UPDATE pipeline_entry SET targeted_invite = (SELECT id FROM targeted_invite LIMIT 1) WHERE deal_id = $1 AND email = 'tara.target@example.test'", [deal])
    }

    const r = await inject('POST', `/api/deals/${deal}/copy`, lead, { import_invited: true })
    expect(r.statusCode, r.body).toBe(200)
    const id = r.json().id as string
    const row = (await t.owner.query('SELECT state, lead_user, draft, syndicate_id, approved_version, pack_id, fee_config_id, submitted_at FROM deal WHERE id = $1', [id])).rows[0]
    const src = (await t.owner.query<{ syndicate_id: string }>('SELECT syndicate_id FROM deal WHERE id = $1', [deal])).rows[0]!
    expect(row).toMatchObject({ state: 'draft', lead_user: lead.id, syndicate_id: null, approved_version: null, pack_id: null, fee_config_id: null, submitted_at: null })
    expect(row.draft).toEqual({
      basics: { structure: 'uk_bare_trust', syndicate: { mode: 'existing', id: src.syndicate_id } },
      terms: { instrument: 'equity', custom_terms: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Pro rata rights.' }] }] } },
      economics: {
        default_carry_bps: 2000,
        recipients: [{ kind: 'person', first_name: 'Cara', last_name: 'Carry', email: 'cara.carry@example.test', share_bps: 10000 }],
        fee_payer: 'investors',
      },
    })
    expect(await count('SELECT count(*) AS n FROM stored_file WHERE owner_id = $1', [id])).toBe(0)
    expect(await count('SELECT count(*) AS n FROM deal_version WHERE deal_id = $1', [id])).toBe(0)
    expect(await count('SELECT count(*) AS n FROM invite_link WHERE deal_id = $1', [id])).toBe(0)
    // the invited, by name and address only; the list row never invited is not carried
    const copied = (
      await t.owner.query('SELECT name, email, expected_minor, terms_label, invite_link, private_note, targeted_invite FROM pipeline_entry WHERE deal_id = $1 ORDER BY email', [id])
    ).rows
    const accountOf = (await t.owner.query<{ name: string; email: string }>('SELECT name, email FROM user_account WHERE id = $1', [a.u.id])).rows[0]!
    const blank = { expected_minor: null, terms_label: '', invite_link: null, private_note: null, targeted_invite: null }
    expect(copied).toEqual(
      expect.arrayContaining([
        { name: accountOf.name, email: accountOf.email, ...blank },
        { name: 'Tara Target', email: 'tara.target@example.test', ...blank },
      ]),
    )
    expect(copied.map((x) => x.email)).not.toContain('ned@example.test')
    expect(r.json().invited).toBe(copied.length)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'deal.copied' AND entity_id = $1", [id])).toBe(1)

    // no right to the deal: refused as if it did not exist; an investor in it too
    for (const who of [await person(unique('stranger')), a.u]) expect((await inject('POST', `/api/deals/${deal}/copy`, who, {})).statusCode).not.toBe(200)
    // R-PIP-06: importing the people needs the lead's own confirmation; copying alone does not
    const lead9 = await person(unique('copy-lead'))
    const own = await liveDeal(lead9, {}, { confirm: false })
    expect((await inject('POST', `/api/deals/${own}/copy`, lead9, { import_invited: true })).statusCode).not.toBe(200)
    const plain = await inject('POST', `/api/deals/${own}/copy`, lead9, {})
    expect(plain.statusCode, plain.body).toBe(200)
    expect(plain.json().invited).toBe(0)
    // a team member may copy with the people too (R-PIP-05): they confirm the text themselves, which changes nothing on the deal
    const mate = await person(unique('copy-member'))
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, mate.id])
    expect((await inject('POST', `/api/deals/${deal}/copy`, mate, { import_invited: true })).statusCode).not.toBe(200)
    const before = (await t.owner.query('SELECT draft, updated_at FROM deal WHERE id = $1', [deal])).rows[0]
    await confirmPolicy(mate, deal)
    expect((await t.owner.query('SELECT draft, updated_at FROM deal WHERE id = $1', [deal])).rows[0]).toEqual(before)
    const theirs = await inject('POST', `/api/deals/${deal}/copy`, mate, { import_invited: true })
    expect(theirs.statusCode, theirs.body).toBe(200)
    expect(theirs.json().invited).toBe(copied.length)
    // the stranger still cannot confirm on a deal they do not run
    const stranger = await person(unique('stranger2'))
    const shown = (await inject('GET', `/api/deals/${deal}/invitee-policy`, mate)).json()
    expect((await inject('POST', `/api/deals/${deal}/invitee-policy`, stranger, { version: shown.text.version, sha256: shown.text.sha256 })).statusCode).not.toBe(200)
  })
})

describe('D4 lead panel: row actions, terms, files, memo (R-ADM-06, R-ADM-08, R-ADM-09, R-ADM-10)', () => {
  interface Act {
    action: string
    allowed: boolean
    why: string | null
    confirm?: string
  }
  interface Row {
    invitation_id: string
    participation_id: string | null
    actions: Act[]
  }
  const ACTIONS = ['email', 'view_documents', 'remove', 'withdrawal', 'replace_link', 'amount_proposal', 'change_terms'] as const
  type ActionName = (typeof ACTIONS)[number]
  const rowsOf = async (deal: string, who = lead) => {
    const r = await inject('GET', `/api/deals/${deal}/panel`, who)
    expect(r.statusCode, r.body).toBe(200)
    return r.json().rows as Row[]
  }
  const acts = async (deal: string, p: string | null, who = lead) => {
    const row = (await rowsOf(deal, who)).find((x) => x.participation_id === p)!
    return { inv: row.invitation_id, a: Object.fromEntries(row.actions.map((x) => [x.action, x])) as Record<ActionName, Act> }
  }
  const draftOf = async (deal: string) =>
    (await t.owner.query<{ draft: Record<string, Record<string, unknown>>; approved_version: number }>('SELECT draft, approved_version FROM deal WHERE id = $1', [deal]))
      .rows[0]!
  async function ask(deal: string, edit: (d: Record<string, Record<string, unknown>>) => void, summary: string) {
    const row = await draftOf(deal)
    const draft = structuredClone(row.draft)
    edit(draft)
    return inject('POST', `/api/deals/${deal}/changes`, lead, { draft, summary, base_version: row.approved_version })
  }
  async function receive(p: string, amount: string) {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: amount,
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
  }
  async function signedUp(deal: string, amount = '1000000') {
    const x = await investor(deal)
    expect((await commit(x.u, deal, x.entity, amount)).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    expect((await sign(x.u, p)).statusCode).toBe(200)
    return { ...x, p }
  }
  const memo = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })

  it('TC-ADM-03 each row lists every action, allowed or with the words the action itself refuses with; the team only reads', async () => {
    const deal = await liveDeal(lead)
    await investor(deal)
    const b = await signedUp(deal)
    const c = await signedUp(deal)
    await receive(c.p, '500000')
    const m = await signedUp(deal)
    expect((await instructions(m.u, m.p)).statusCode).toBe(200)
    expect((await inject('POST', `/api/my/participations/${m.p}/paid`, m.u, {})).statusCode).toBe(200)
    const NOT = 'This person has not committed.'

    // invited, nothing committed: only the link can change
    const inv = await acts(deal, null)
    expect(Object.keys(inv.a)).toEqual(ACTIONS)
    expect(inv.a.replace_link).toMatchObject({ allowed: true, why: null })
    expect(inv.a.email).toMatchObject({ allowed: true, why: null })
    for (const k of ['view_documents', 'remove', 'withdrawal', 'amount_proposal', 'change_terms'] as const) expect(inv.a[k], k).toMatchObject({ allowed: false, why: NOT })

    /** The action refuses with exactly the words the row gave. */
    const sameRefusal = async (row: Act, r: { json(): { error?: string }; statusCode: number }) => {
      expect(row.allowed).toBe(false)
      expect(r.statusCode).not.toBe(200)
      expect(r.json().error).toBe(row.why)
    }
    const otherLink = (await links(deal))[0]!.id as string

    // committed, no money: removal, a new amount and new terms are open; a withdrawal and a new link are not
    const bb = await acts(deal, b.p)
    expect(bb.a.view_documents.allowed).toBe(true)
    expect(bb.a.remove).toEqual({ action: 'remove', allowed: true, why: null })
    expect(bb.a.amount_proposal.allowed).toBe(true)
    expect(bb.a.change_terms.allowed).toBe(true)
    await sameRefusal(bb.a.withdrawal, await inject('POST', `/api/deals/${deal}/participations/${b.p}/withdrawal`, lead, { consent_confirmed: true, evidence: 'Email of 1 Nov.' }))
    await sameRefusal(bb.a.replace_link, await inject('POST', `/api/deals/${deal}/invitations/${bb.inv}/link`, lead, { link_id: otherLink }))

    // money arrived: a withdrawal, not a removal or a new amount
    const cc = await acts(deal, c.p)
    expect(cc.a.withdrawal.allowed).toBe(true)
    await sameRefusal(cc.a.remove, await inject('POST', `/api/deals/${deal}/participations/${c.p}/remove`, lead, {}))
    await sameRefusal(cc.a.amount_proposal, await inject('POST', `/api/deals/${deal}/participations/${c.p}/amount-proposal`, lead, { commitment_minor: '2000000' }))

    // "I have paid": removal asks the lead to confirm where the money is, and no new amount
    const mm = await acts(deal, m.p)
    expect(mm.a.remove).toMatchObject({ allowed: true, confirm: 'money_checked' })
    await sameRefusal(mm.a.amount_proposal, await inject('POST', `/api/deals/${deal}/participations/${m.p}/amount-proposal`, lead, { commitment_minor: '2000000' }))

    // one open at a time: a withdrawal waiting, a new amount waiting, a change waiting
    expect((await inject('POST', `/api/deals/${deal}/participations/${c.p}/withdrawal`, lead, { consent_confirmed: true, evidence: 'Email of 1 Nov.' })).statusCode).toBe(200)
    await sameRefusal(
      (await acts(deal, c.p)).a.withdrawal,
      await inject('POST', `/api/deals/${deal}/participations/${c.p}/withdrawal`, lead, { consent_confirmed: true, evidence: 'Email of 1 Nov.' }),
    )
    expect((await inject('POST', `/api/deals/${deal}/participations/${b.p}/amount-proposal`, lead, { commitment_minor: '2000000' })).statusCode).toBe(200)
    await sameRefusal(
      (await acts(deal, b.p)).a.amount_proposal,
      await inject('POST', `/api/deals/${deal}/participations/${b.p}/amount-proposal`, lead, { commitment_minor: '3000000' }),
    )
    // a proposal past its deadline has ended, so a new one is offered again
    const deadline = (await t.owner.query<{ d: Date }>('SELECT deadline_at AS d FROM amount_proposal WHERE participation_id = $1', [b.p])).rows[0]!.d
    // by the app's clock: a day ahead of it is still waiting, whatever the machine's date
    await t.owner.query('UPDATE amount_proposal SET deadline_at = $2 WHERE participation_id = $1', [b.p, new Date(clock.getTime() + 86_400_000)])
    expect((await acts(deal, b.p)).a.amount_proposal.allowed).toBe(false)
    await t.owner.query('UPDATE amount_proposal SET deadline_at = $2 WHERE participation_id = $1', [b.p, clock])
    expect((await acts(deal, b.p)).a.amount_proposal.allowed).toBe(true)
    await t.owner.query('UPDATE amount_proposal SET deadline_at = $2 WHERE participation_id = $1', [b.p, deadline])
    expect((await ask(deal, (d) => (d.files!.memo = memo('Better words.')), 'Fixed a typo.')).statusCode).toBe(200)
    const bt = (await acts(deal, b.p)).a.change_terms
    await sameRefusal(
      bt,
      await inject('POST', `/api/deals/${deal}/participations/${b.p}/terms`, lead, {
        carry_bps: 1500,
        fee: { kind: 'percent', bps: 400, mode: 'on_top' },
        summary: 'The carry we agreed.',
        base_version: (await draftOf(deal)).approved_version,
      }),
    )

    // the deal's team reads the same list; every action that writes says only the lead or a co-lead may
    const member = await person(unique('panel-team'))
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    const seen = (await acts(deal, b.p, member)).a
    expect(seen.view_documents.allowed).toBe(true)
    for (const k of ACTIONS.filter((a) => a !== 'view_documents')) expect(seen[k], k).toMatchObject({ allowed: false, why: 'Only the lead or a co-lead can do this.' })
    expect((await inject('POST', `/api/deals/${deal}/participations/${b.p}/remove`, member, {})).statusCode).not.toBe(200)

    // outside live: by the state's own words
    await t.owner.query("UPDATE deal SET state = 'closing_requested' WHERE id = $1", [deal])
    try {
      const late = (await acts(deal, m.p)).a
      expect(late.remove.allowed).toBe(true)
      await sameRefusal(late.amount_proposal, await inject('POST', `/api/deals/${deal}/participations/${m.p}/amount-proposal`, lead, { commitment_minor: '2000000' }))
      expect(late.change_terms.why).toBe('A change that investors must reconfirm needs the closing request withdrawn first.')
      expect((await acts(deal, null)).a.replace_link.why).toBe('Links can be replaced only while the deal is live.')
    } finally {
      await t.owner.query("UPDATE deal SET state = 'live' WHERE id = $1", [deal])
    }
  })

  it("TC-ADM-03 one person's documents: what they signed, current and replaced; only those who run the deal; audited", async () => {
    const deal = await liveDeal(lead)
    const b = await signedUp(deal)
    const r = await inject('GET', `/api/deals/${deal}/participations/${b.p}/documents`, lead)
    expect(r.statusCode, r.body).toBe(200)
    const signed = r.json().signed as Array<{ document: string; replaced: boolean; awaiting_deed: boolean; terms_version: number }>
    expect(signed).toHaveLength(1)
    expect(signed[0]).toMatchObject({ replaced: false, awaiting_deed: false, terms_version: 1 })
    expect(signed[0]!.document).toContain('Fay Fictional')
    // no IP, no signing method
    expect(r.body).not.toMatch(/"ip"|auth_method|signed_name/)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'participation.documents_viewed' AND entity_id = $1", [b.p])).toBe(1)
    // the investor, a stranger, another deal's lead: not found; another deal's participation through this deal: not found
    for (const who of [b.u, await person(unique('docs-stranger')), reviewer])
      expect((await inject('GET', `/api/deals/${deal}/participations/${b.p}/documents`, who)).statusCode, who.email).not.toBe(200)
    const other = await liveDeal(lead)
    expect((await inject('GET', `/api/deals/${other}/participations/${b.p}/documents`, lead)).json().error).toBe('Not found.')
  })

  it('TC-ADM-04 terms by how they change, every version and how many saw it, the files, and the memo exactly as investors read it', async () => {
    const deal = await liveDeal(lead, { files: { memo: memo('Seedling grows tomatoes.') } })
    const r0 = await inject('GET', `/api/deals/${deal}/content`, lead)
    expect(r0.statusCode, r0.body).toBe(200)
    const c0 = r0.json()
    const term = (f: string) => (c0.terms as Array<{ field: string }>).find((x) => x.field === f)
    expect(term('terms.target_close')).toMatchObject({ route: 'yourself', live_only: false })
    expect(term('terms.pay_by')).toMatchObject({ route: 'yourself' })
    expect(term('terms.instrument')).toMatchObject({ route: 'reconfirm' })
    expect(term('terms.allocation_minor')).toMatchObject({ route: 'reviewer', live_only: true })
    expect(term('terms.currency')).toMatchObject({ route: 'reconfirm', locked: false, value: 'GBP' })
    expect(term('basics.name')).toMatchObject({ route: 'reviewer', value: 'Seedling Round' })
    expect(c0.terms.some((x: { field: string }) => x.field.startsWith('files.'))).toBe(false)
    expect(c0.memo_change).toMatchObject({ route: 'reviewer' })
    expect(c0.files.deal_sheet).toBe(`/api/deals/${deal}/deal-sheet-preview`)
    expect((await inject('GET', c0.files.deal_sheet, lead)).statusCode).toBe(200)
    expect(c0.versions).toEqual([expect.objectContaining({ n: c0.version, in_force: true, shown_to: 0, self_service: false })])

    // the investor's page and the lead's preview carry the same memo, deck and documents
    const x = await signedUp(deal)
    const page = (await inject('GET', `/api/my/deals/${deal}`, x.u)).json()
    const preview = (await inject('GET', `/api/deals/${deal}/investor-preview`, lead)).json()
    const c1 = (await inject('GET', `/api/deals/${deal}/content`, lead)).json()
    expect(c1.memo).toEqual(page.memo)
    expect(c1.memo).toEqual(preview.memo)
    expect(c1.memo).not.toBeNull()
    expect(c1.files.documents).toEqual(page.documents)
    expect(c1.files.deck).toEqual(page.deck)
    // committed: the currency is locked; the version shows one person was shown it
    expect((c1.terms as Array<{ field: string; locked: boolean }>).find((t) => t.field === 'terms.currency')!.locked).toBe(true)
    expect(c1.versions[0]).toMatchObject({ shown_to: 1 })

    // the lead's own date: a new version, with its sentence, in force; the earlier one kept
    expect((await ask(deal, (d) => (d.terms!.target_close = '2027-02-28'), 'We need four more weeks.')).statusCode).toBe(200)
    const c2 = (await inject('GET', `/api/deals/${deal}/content`, lead)).json()
    expect(c2.versions.map((v: { n: number }) => v.n)).toEqual([c0.version + 1, c0.version])
    expect(c2.versions[0]).toMatchObject({ self_service: true, summary: 'We need four more weeks.', in_force: true, shown_to: 0 })
    expect(c2.versions[1]).toMatchObject({ in_force: false, shown_to: 1 })
    expect((c2.terms as Array<{ field: string; value: unknown }>).find((t) => t.field === 'terms.target_close')!.value).toBe('2027-02-28')

    // the team reads it; an investor and a stranger do not; before approval there is nothing
    for (const who of [x.u, await person(unique('content-stranger'))]) expect((await inject('GET', `/api/deals/${deal}/content`, who)).statusCode).not.toBe(200)
    const draft = (await inject('POST', '/api/deals', lead, {})).json().id as string
    expect((await inject('GET', `/api/deals/${draft}/content`, lead)).json().error).toMatch(/once the deal is approved/)
  })
})

describe('D4 messages (R-COM-01..04, R-CMP-02, R-CMP-03)', () => {
  type Mail = { subject: string; body: string; is_html: boolean; reply_to: string | null }
  const mailsTo = async (to: string) =>
    (await t.owner.query<Mail>('SELECT subject, body, is_html, reply_to FROM sandbox_outbox WHERE lower(to_address) = lower($1) ORDER BY created_at', [to])).rows
  const lapse = (u: Client) => t.owner.query("UPDATE eligibility_statement SET expires_at = $2::timestamptz - interval '1 day' WHERE user_id = $1", [u.id, clock.toISOString()])
  const renew = (u: Client) => t.owner.query("UPDATE eligibility_statement SET expires_at = now() + interval '1 year' WHERE user_id = $1", [u.id])
  const write = (deal: string, to: unknown, subject = 'Founders call on Friday', body = 'Join us at {link}.\n\n<b>Questions</b> welcome.', who = lead) =>
    inject('POST', `/api/deals/${deal}/mail`, who, { subject, body, to })
  async function sendNow(deal: string, to: unknown, who = lead) {
    const w = await write(deal, to, undefined, undefined, who)
    expect(w.statusCode, w.body).toBe(200)
    const r = await inject('POST', `/api/deals/${deal}/mail/${w.json().id}/send`, who, { content_sha256: w.json().content_sha256 })
    expect(r.statusCode, r.body).toBe(200)
    return { id: w.json().id as string, ...(r.json() as { sent: number; excluded: { name: string; why: string }[] }) }
  }
  const rowOf = async (deal: string, u: Client) => {
    const name = (await t.owner.query<{ name: string }>('SELECT name FROM user_account WHERE id = $1', [u.id])).rows[0]!.name
    return ((await inject('GET', `/api/deals/${deal}/panel`, lead)).json().rows as Array<{ name: string; invitation_id: string; actions: Array<{ action: string; allowed: boolean; why: string | null }> }>).find(
      (r) => r.name === name,
    )!
  }
  /** Each person by a name of their own, as the list shows it. */
  async function named(deal: string) {
    const x = await investor(deal)
    await t.owner.query('UPDATE user_account SET name = $2 WHERE id = $1', [x.u.id, unique('Ivy')])
    return x
  }
  async function committed(deal: string) {
    const x = await named(deal)
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    return x
  }
  async function bulkPromo(on: boolean) {
    await t.owner.query(
      `INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days)
       SELECT coalesce(max(version), 0) + 1, true, true, $1, ARRAY['admin','reviewer','lead'], 0, 3 FROM operator_policy`,
      [on],
    )
  }

  it('TC-COM-01 each status and "committed" as a group, the names of those with a step to do, a single message from a row, kept for both sides', async () => {
    const deal = await liveDeal(lead)
    const deciding = await named(deal)
    const done = await committed(deal)
    const passed = await named(deal)
    expect((await inject('POST', `/api/my/deals/${deal}/pass`, passed.u, {})).statusCode).toBe(200)
    const removed = await committed(deal)
    expect((await inject('POST', `/api/deals/${deal}/participations/${await pid(removed.u, deal)}/remove`, lead, {})).statusCode).toBe(200)
    const panel = (await inject('GET', `/api/deals/${deal}/panel`, lead)).json()
    // every status on the list is a group of its own, of the same size
    for (const [status, n] of Object.entries(panel.counts.status as Record<string, number>)) {
      const a = (await inject('GET', `/api/deals/${deal}/mail/audience?status=${status}`, lead)).json()
      expect(a.people, status).toBe(n)
    }
    expect((await inject('GET', `/api/deals/${deal}/mail/audience?status=declined`, lead)).json().people).toBe(1)
    expect((await inject('GET', `/api/deals/${deal}/mail/audience?committed=true`, lead)).json().people).toBe(1)
    expect((await inject('GET', `/api/deals/${deal}/mail/audience?committed=false`, lead)).json().people).toBe(3)
    const all = (await inject('GET', `/api/deals/${deal}/mail/audience`, lead)).json()
    expect(all.people).toBe(4)
    const waitingOnThem = (panel.rows as Array<{ name: string; waiting: string | null }>).filter((r) => r.waiting === 'investor').map((r) => r.name)
    expect(all.unfinished_names.sort()).toEqual(waitingOnThem.sort())
    expect(all.unfinished_names.length).toBeGreaterThan(0)
    expect((await inject('GET', `/api/deals/${deal}/mail/audience?status=bogus`, lead)).statusCode).toBe(400)

    // single, from the row; replies go to the lead
    const row = await rowOf(deal, deciding.u)
    expect(row.actions.find((a) => a.action === 'email')).toMatchObject({ allowed: true, why: null })
    const one = await sendNow(deal, { invitation_id: row.invitation_id })
    expect(one).toMatchObject({ sent: 1, excluded: [] })
    const got = (await mailsTo(deciding.u.email)).at(-1)!
    expect(got.is_html).toBe(true)
    expect(got.subject).toBe('Founders call on Friday')
    expect(got.reply_to).toBe(lead.email)
    // the text as written: braces stay, markup is escaped
    expect(got.body).toContain('Join us at {link}.')
    expect(got.body).toContain('&lt;b&gt;Questions&lt;/b&gt;')
    expect((await mailsTo(done.u.email)).some((m) => m.subject === 'Founders call on Friday')).toBe(false)

    // kept: the lead's list and the investor's own, each saying replies are not kept
    const kept = (await inject('GET', `/api/deals/${deal}/mail`, lead)).json()
    expect(kept.note).toBe('Only messages sent through this site are kept here. Replies, and anything said outside the site, are not.')
    expect(kept.messages[0]).toMatchObject({ id: one.id, kind: 'single', subject: 'Founders call on Friday', recipients: [{ sent: true, mail: 'sent' }] })
    const mine = (await inject('GET', '/api/my/mail', deciding.u)).json()
    expect(mine.note).toBe(kept.note)
    expect(mine.messages[0]).toMatchObject({ id: one.id, subject: 'Founders call on Friday', body: 'Join us at {link}.\n\n<b>Questions</b> welcome.' })
    expect(mine.messages[0].warning.text).toContain('PLACEHOLDER')
    expect((await inject('GET', '/api/my/mail', done.u)).json().messages).toEqual([])

    // the deal's team reads the archive; only the lead and co-leads write
    const member = await person(unique('mail-team'))
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    expect((await inject('GET', `/api/deals/${deal}/mail`, member)).json().messages).toHaveLength(1)
    expect((await write(deal, { invitation_id: row.invitation_id }, 'Hi', 'Hello', member)).json().error).toBe('Only the lead or a co-lead can do this.')
    expect((await inject('GET', `/api/deals/${deal}/mail`, deciding.u)).statusCode).toBe(409)
    // a sent message stays as sent
    expect((await inject('PUT', `/api/deals/${deal}/mail/${one.id}`, lead, { subject: 'x', body: 'y' })).json().error).toBe('This message has already been sent.')
    expect((await inject('POST', `/api/deals/${deal}/mail/${one.id}/send`, lead, { content_sha256: kept.messages[0].content_sha256 })).json().error).toBe(
      'This message has already been sent.',
    )
  })

  it('TC-COM-02 each person decided for: the message with the warning first, a sign-in notice with nothing in it, or left out and listed', async () => {
    const deal = await liveDeal(lead)
    const code = (await t.owner.query<{ public_code: string }>('SELECT public_code FROM deal WHERE id = $1', [deal])).rows[0]!.public_code
    const yes = await committed(deal)
    const lapsedC = await committed(deal)
    const lapsedI = await named(deal)
    const gone = await named(deal)
    expect((await inject('POST', `/api/my/deals/${deal}/pass`, gone.u, {})).statusCode).toBe(200)
    const removed = await committed(deal)
    expect((await inject('POST', `/api/deals/${deal}/participations/${await pid(removed.u, deal)}/remove`, lead, {})).statusCode).toBe(200)
    const closed = await named(deal)
    await t.owner.query('UPDATE user_account SET disabled_at = now() WHERE id = $1', [closed.u.id])
    await lapse(lapsedC.u)
    await lapse(lapsedI.u)
    const nameOf = async (u: Client) => (await t.owner.query<{ name: string }>('SELECT name FROM user_account WHERE id = $1', [u.id])).rows[0]!.name

    const r = await sendNow(deal, { filter: {} })
    expect(r.sent).toBe(3)
    const ended = 'They no longer take part in this deal.'
    expect(r.excluded).toEqual(
      expect.arrayContaining([
        { name: await nameOf(gone.u), why: ended },
        { name: await nameOf(removed.u), why: ended },
        { name: await nameOf(closed.u), why: 'Their account is closed.' },
      ]),
    )
    expect(r.excluded).toHaveLength(3)

    const promo = (await mailsTo(yes.u.email)).at(-1)!
    expect(promo.is_html).toBe(true)
    expect(promo.body.slice(promo.body.indexOf('<body>') + 6).startsWith('<div role="note" id="warning"><p>')).toBe(true)
    expect(promo.body.indexOf('Join us')).toBeGreaterThan(promo.body.indexOf('</div>'))
    for (const u of [lapsedC.u, lapsedI.u]) {
      const n = (await mailsTo(u.email)).at(-1)!
      expect(n.is_html).toBe(false)
      expect(n.subject).toBe(`You have a new message about a deal: sign in to read it (deal ${code})`)
      expect(n.body).not.toMatch(/Founders|Join us|Questions/)
      expect(holdsNoSeed(n.subject + n.body)).toBe(true)
      expect(n.reply_to).toBe(lead.email)
    }
    for (const u of [gone.u, removed.u, closed.u]) expect((await mailsTo(u.email)).some((m) => m.subject.includes('new message'))).toBe(false)
    // nor kept for them
    expect((await inject('GET', '/api/my/mail', gone.u)).json().messages).toEqual([])
    const variants = (
      await t.owner.query<{ user_id: string; delivery: string; sent_variant: string | null }>(
        'SELECT r.user_id, r.delivery, o.sent_variant FROM message_recipient r LEFT JOIN notification_outbox o ON o.id = r.outbox_id WHERE r.message_id = $1',
        [r.id],
      )
    ).rows
    const v = (u: Client) => variants.find((x) => x.user_id === u.id)
    expect(v(yes.u)).toMatchObject({ delivery: 'message', sent_variant: 'promo' })
    expect(v(lapsedC.u)).toMatchObject({ delivery: 'notice', sent_variant: 'fixed' })
    expect(v(gone.u)).toMatchObject({ delivery: 'excluded', sent_variant: null })

    // the lead sees whether each person got it, not how: the notice is not told apart (§5.2)
    const kept = (await inject('GET', `/api/deals/${deal}/mail`, lead)).json().messages[0]
    expect(kept.recipients.filter((x: { sent: boolean }) => x.sent)).toHaveLength(3)
    expect(JSON.stringify(kept)).not.toMatch(/notice|lapse|statement/)
    // in the site the text waits until the person may see the deal again
    expect((await inject('GET', '/api/my/mail', lapsedC.u)).json().messages[0]).toEqual({ id: r.id, deal_code: code, sent_at: expect.any(String), hidden: true })
    await renew(lapsedC.u)
    expect((await inject('GET', '/api/my/mail', lapsedC.u)).json().messages[0].body).toContain('Join us')

    // someone with no part in the deal is not written to from a row either, in the row's own words
    const row = await rowOf(deal, gone.u)
    const act = row.actions.find((a) => a.action === 'email')!
    expect(act).toMatchObject({ allowed: false, why: 'They no longer take part in this deal.' })
    expect((await write(deal, { invitation_id: row.invitation_id })).json().error).toBe(act.why)

    // paused: nothing is written or sent, in the row's words too
    expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: deal, reason: 'Checking' })).statusCode).toBe(200)
    const held = (await rowOf(deal, yes.u)).actions.find((a) => a.action === 'email')!
    expect(held.why).toBe('The operator has paused this deal.')
    expect((await write(deal, { filter: {} })).json().error).toBe(held.why)
    const hold = (await inject('GET', '/api/holds', reviewer)).json().holds.find((h: { target_id: string; released_at: string | null }) => h.target_id === deal && !h.released_at)
    expect((await inject('POST', `/api/holds/${hold.id}/release`, reviewer2, {})).statusCode).toBe(200)
  })

  it('TC-CMP-07 approved content only, single messages too: an edit after approval stops it; an approver with a stake cannot; fixed mail needs none; the switch stops bulk', async () => {
    const deal = await liveDeal(lead)
    const x = await committed(deal)
    const p = await pid(x.u, deal)
    expect((await sign(x.u, p)).statusCode).toBe(200)
    expect((await instructions(x.u, p)).statusCode).toBe(200)
    const row = await rowOf(deal, x.u)
    await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = true')
    try {
      for (const to of [{ filter: { committed: true } }, { invitation_id: row.invitation_id }]) {
        const w = (await write(deal, to)).json()
        expect(w.needs_approval).toBe(true)
        const send = (sha: string) => inject('POST', `/api/deals/${deal}/mail/${w.id}/send`, lead, { content_sha256: sha })
        expect((await send(w.content_sha256)).json().error).toBe('An approver must approve this message before it can be sent.')
        // the queue shows it with the words of an internal approval
        const approverM = await staff(unique('approver'), ['approver'])
        const q = (await inject('GET', '/api/approvals/mail', approverM)).json()
        expect(q.note).toBe("This is the operator's internal record that the content was approved. It is not the statutory approval of a financial promotion.")
        const item = q.messages.find((m: { id: string }) => m.id === w.id)
        expect(item).toMatchObject({ subject: 'Founders call on Friday', content_sha256: w.content_sha256 })
        const approve = (sha: string, who = approverM) => inject('POST', `/api/approvals/mail/${w.id}`, who, { content_sha256: sha, self_declared_name: 'Ann Approver' })
        expect((await approve('0'.repeat(64))).json().error).toBe('This message has changed since you opened it. Open it again.')
        expect((await approve(w.content_sha256)).json()).toEqual({ ok: true, note: q.note })
        // changed after approval: not sent; a new text needs its own approval
        const edited = (await inject('PUT', `/api/deals/${deal}/mail/${w.id}`, lead, { subject: 'Founders call moved', body: 'Now Monday.' })).json()
        expect(edited.approved).toBe(false)
        expect((await send(w.content_sha256)).json().error).toBe('This message has changed since you opened it. Open it again.')
        expect((await send(edited.content_sha256)).json().error).toBe('An approver must approve this message before it can be sent.')
        // someone working on the deal cannot approve it
        const inside = await staff(unique('approver-team'), ['approver'])
        await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING", [deal, inside.id])
        expect((await approve(edited.content_sha256, inside)).json().error).toBe('You cannot approve the content of a deal you lead, work on, or receive carry from.')
        expect((await approve(edited.content_sha256)).statusCode).toBe(200)
        expect((await inject('GET', '/api/approvals/mail', approverM)).json().messages.some((m: { id: string }) => m.id === w.id)).toBe(false)
        expect((await send(edited.content_sha256)).json()).toEqual({ sent: 1, excluded: [] })
        expect((await mailsTo(x.u.email)).at(-1)!).toMatchObject({ subject: 'Founders call moved', is_html: true })
        const recorded = (
          await t.owner.query("SELECT self_declared_name, content_sha256 FROM promotion_approval WHERE subject_kind = 'message' AND subject_id = $1 ORDER BY created_at", [w.id])
        ).rows
        expect(recorded).toEqual([
          { self_declared_name: 'Ann Approver', content_sha256: w.content_sha256 },
          { self_declared_name: 'Ann Approver', content_sha256: edited.content_sha256 },
        ])
      }
      // fixed-structure mail goes without approval while approvals are asked for
      const before = (await mailsTo(x.u.email)).length
      const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, { amount_minor: '1000', received_on: '2026-11-10', payer_name: 'Fay Fictional', payer_account: '12345678' })
      expect(r.statusCode, r.body).toBe(200)
      expect((await mailsTo(x.u.email)).slice(before).some((m) => m.subject.startsWith('Money received') && !m.is_html)).toBe(true)
    } finally {
      await t.owner.query('UPDATE deal_config SET content_approval_in_sandbox = false')
    }

    // R-CMP-03: the operator's switch stops bulk; one person from a row still can be written to
    await bulkPromo(false)
    try {
      expect((await inject('GET', `/api/deals/${deal}/mail/audience`, lead)).json().bulk_allowed).toBe(false)
      expect((await write(deal, { filter: {} })).json().error).toBe('The operator has turned off messages to many investors at once.')
      expect((await sendNow(deal, { invitation_id: row.invitation_id })).sent).toBe(1)
    } finally {
      await bulkPromo(true)
    }
    // checks on the text
    expect((await write(deal, { filter: {} }, 'Two\nlines', 'x')).json().error).toBe('The subject must be one line of 1 to 150 characters.')
    expect((await write(deal, { filter: {} }, 'Hi', '  ')).json().error).toBe('The text must be 1 to 10000 characters.')
  })
})

describe('D4 operator workbench: to-do list, deal board, every deal’s list (R-OPS-01..03)', () => {
  type Item = { key: string; kind: string; deal_id: string | null; deal_code: string | null; person: string | null; amount_minor: string | null; currency: string | null; days: number; deadline: string | null; note: string; assignee: { id: string; name: string } | null }
  const work = async (who: Client = reviewer, q = '') => (await inject('GET', `/api/ops/work${q}`, who)).json() as { items: Item[]; counts: Record<string, number>; left_out: number }
  const item = async (key: string, who: Client = reviewer) => (await work(who)).items.find((i) => i.key === key)
  const nameAs = (u: { id: string }, name: string) => t.owner.query('UPDATE user_account SET name = $2 WHERE id = $1', [u.id, name])
  async function receive(p: string, amount: bigint, payer = 'Fay Fictional') {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, { amount_minor: String(amount), received_on: '2026-11-10', payer_name: payer, payer_account: '12345678' })
    expect(r.statusCode, r.body).toBe(200)
    return r.json().id as string
  }
  async function committed(deal: string, amount = '1000000') {
    const x = await investor(deal)
    expect((await commit(x.u, deal, x.entity, amount)).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    const due = BigInt((await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [p])).rows[0]!.d)
    return { ...x, p, due }
  }
  /** A deal submitted for review, and optionally approved, not launched. */
  async function submitted(approve = false) {
    let ent = leadEntities.get(lead.id)
    if (!ent) leadEntities.set(lead.id, (ent = await newEntity(lead, 'Fay Fictional')))
    const id = (await inject('POST', '/api/deals', lead, {})).json().id as string
    expect((await inject('PUT', `/api/deals/${id}/draft`, lead, draftFor(ent))).statusCode).toBe(200)
    await t.owner.query(
      "INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key, uploaded_by) SELECT $1, 'deal_shared', d.id, 'legal', 'a.pdf', 'application/pdf', 'x', 1, 'clean', 'k', 'k1', '\\x00', d.lead_user FROM deal d WHERE d.id = $2",
      [randomUUID(), id],
    )
    expect((await inject('POST', `/api/deals/${id}/submit`, lead, {})).statusCode).toBe(200)
    if (approve) expect((await inject('POST', `/api/review/deals/${id}/approve`, reviewer, { reviewed_sha256: await latestSha(id) })).statusCode).toBe(200)
    return id
  }

  it('TC-OPS-01 / TC-AUTHZ-09 one seed of each kind: listed with deal, person, amount, days, deadline; assigned shows who; resolved goes; leads and investors are refused', async () => {
    const deal = await liveDeal(lead)
    const code = (await t.owner.query<{ c: string }>('SELECT public_code AS c FROM deal WHERE id = $1', [deal])).rows[0]!.c
    // refund: paid 50.00 more than due
    const over = await committed(deal)
    await nameAs(over.u, 'Olive Over')
    await receive(over.p, over.due + 5000n)
    // a third party paid
    const third = await committed(deal)
    await nameAs(third.u, 'Theo Third')
    await receive(third.p, 300000n, 'Someone Else')
    // identity check waiting since 3 Nov
    const kycId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status, created_at) VALUES ($1, $2, 1, 'manual', 'pending_review', '2026-11-03T09:00:00Z')", [kycId, third.entity])
    // withdrawal asked for
    const w = await committed(deal)
    expect((await sign(w.u, w.p)).statusCode).toBe(200)
    expect((await instructions(w.u, w.p)).statusCode).toBe(200)
    await receive(w.p, 600000n)
    const asked = await inject('POST', `/api/deals/${deal}/participations/${w.p}/withdrawal`, lead, { consent_confirmed: true, evidence: 'Email from the investor, 10 Nov 2026.' })
    expect(asked.statusCode, asked.body).toBe(200)
    // other deals: a hold, a cancellation asked for, closing asked for, one in review, one approved
    const held = await liveDeal(lead)
    expect((await inject('POST', '/api/holds', reviewer, { level: 'deal', target_id: held, reason: 'Checking' })).statusCode).toBe(200)
    const cancelling = await liveDeal(lead)
    const cancel = await inject('POST', `/api/deals/${cancelling}/cancel-request`, lead, {})
    expect(cancel.statusCode, cancel.body).toBe(200)
    const closing = await liveDeal(lead)
    await t.owner.query("UPDATE deal SET state = 'closing_requested' WHERE id = $1", [closing])
    const inReview = await submitted()
    const approved = await submitted(true)
    await t.owner.query("UPDATE investee SET status = 'submitted' WHERE deal_id = $1", [inReview])
    const investeeId = (await t.owner.query<{ id: string }>('SELECT id FROM investee WHERE deal_id = $1', [inReview])).rows[0]!.id
    // money held after an identity check is refused (R-KYC-02.1)
    const refused = await committed(deal)
    await receive(refused.p, 250000n)
    const refuseCase = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [refuseCase, refused.entity])
    expect((await inject('POST', `/api/review/kyc/${refuseCase}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })).statusCode).toBe(200)
    // money nobody's yet, and a statement line nobody has decided
    const un = await inject('POST', '/api/review/unallocated', reviewer, { currency: 'GBP', amount_minor: '12345', received_on: '2026-11-11', payer_name: 'Pat Payer', payer_account: '87654321' })
    expect(un.statusCode, un.body).toBe(200)
    const account = ((await inject('GET', '/api/review/receiving-accounts', reviewer)).json().accounts as Array<{ account: string; currency: string }>).find((a) => a.currency === 'GBP')!.account
    const imp = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: `transaction_id,date,amount,payer,reference\nWB-${randomUUID()},2026-11-10,10.00,Nobody,NO-SUCH-REF` })
    expect(imp.statusCode, imp.body).toBe(200)

    const got = await work()
    const byKey = new Map(got.items.map((i) => [i.key, i]))
    const pq = (await t.owner.query<{ id: string }>("SELECT id FROM payment_query WHERE participation_id = $1 AND kind = 'third_party'", [third.p])).rows[0]!.id
    const holdId = (await t.owner.query<{ id: string }>('SELECT id FROM compliance_hold WHERE target_id = $1 AND released_at IS NULL', [held])).rows[0]!.id
    const wid = (await t.owner.query<{ id: string }>('SELECT id FROM withdrawal_request WHERE participation_id = $1', [w.p])).rows[0]!.id
    expect(byKey.get(`refund:${over.p}`)).toMatchObject({ deal_id: deal, deal_code: code, person: 'Olive Over', amount_minor: '5000', currency: 'GBP', assignee: null })
    expect(byKey.get(`payer_check:${pq}`)).toMatchObject({ deal_id: deal, person: 'Theo Third', amount_minor: '300000', note: 'Paid by someone else.' })
    expect(byKey.get(`kyc:${kycId}`)).toMatchObject({ deal_id: null, person: 'Theo Third', days: 7, amount_minor: null })
    expect(byKey.get(`withdrawal:${wid}`)).toMatchObject({ deal_id: deal, kind: 'withdrawal' })
    expect(byKey.get(`hold:${refused.p}`)).toMatchObject({ deal_id: deal, amount_minor: '250000', note: 'Money held after an identity check was refused.' })
    expect(byKey.get(`hold:${holdId}`)).toMatchObject({ deal_id: held, note: 'A hold on this deal.' })
    expect(byKey.get(`cancel_request:${cancel.json().id}`)).toMatchObject({ deal_id: cancelling, note: 'Asked by the lead.' })
    expect(byKey.get(`closing:${closing}`)).toMatchObject({ deal_id: closing, deadline: '2027-01-31', note: 'The lead asked to close.' })
    expect(byKey.get(`deal_review:${inReview}`)).toMatchObject({ deadline: '2027-01-31' })
    expect(byKey.get(`investee:${investeeId}`)).toMatchObject({ deal_id: inReview })
    expect(byKey.get(`content_approval:${approved}`)).toMatchObject({ deal_id: approved })
    expect(byKey.get(`unallocated:${un.json().id}`)).toMatchObject({ person: 'Pat Payer', amount_minor: '12345', assignee: { id: reviewer.id } })
    expect(byKey.get(`statement_import:${imp.json().import_id}`)?.note).toMatch(/1 row to decide/)
    // the lead is named on deal-level items
    expect(byKey.get(`deal_review:${inReview}`)!.person).toBe((await t.owner.query<{ name: string }>('SELECT name FROM user_account WHERE id = $1', [lead.id])).rows[0]!.name)
    // filters
    expect((await work(reviewer, '?kind=refund')).items.every((i) => i.kind === 'refund')).toBe(true)
    expect((await work(reviewer, `?deal=${deal}`)).items.every((i) => i.deal_id === deal)).toBe(true)
    expect((await inject('GET', '/api/ops/work?kind=nope', reviewer)).statusCode).toBe(400)

    // put someone on it: shown, history kept; a lead cannot be; a closed item cannot be
    const assign = (key: string, assignee: string | null, who = reviewer) => inject('POST', '/api/ops/work/assign', who, { key, assignee })
    expect((await assign(`refund:${over.p}`, reviewer2.id)).statusCode).toBe(200)
    expect((await item(`refund:${over.p}`))!.assignee).toMatchObject({ id: reviewer2.id, name: 'Staff reviewer2@example.test' })
    // whom an item can be given to: staff by name, never a lead or an investor
    const staffIds = ((await inject('GET', '/api/ops/work', reviewer)).json().staff as Array<{ id: string; name: string }>).map((x) => x.id)
    expect(staffIds).toEqual(expect.arrayContaining([reviewer.id, reviewer2.id]))
    expect(staffIds).not.toContain(lead.id)
    expect((await work(reviewer, `?assignee=${reviewer2.id}`)).items.map((i) => i.key)).toContain(`refund:${over.p}`)
    expect((await work(reviewer, '?assignee=none')).items.map((i) => i.key)).not.toContain(`refund:${over.p}`)
    expect((await assign(`refund:${over.p}`, lead.id)).json().error).toBe('Only a reviewer or an admin can work on this.')
    expect((await assign(`refund:${randomUUID()}`, reviewer2.id)).json().error).toBe('This item is no longer open.')
    expect((await assign(`refund:${over.p}`, null)).statusCode).toBe(200)
    expect((await item(`refund:${over.p}`))!.assignee).toBeNull()
    expect(await count("SELECT count(*) AS n FROM work_item_assignment WHERE item_key = $1", [`refund:${over.p}`])).toBe(2)
    // money nobody's yet keeps its own owner (R-OPS-04)
    expect((await assign(`unallocated:${un.json().id}`, reviewer2.id)).statusCode).toBe(200)
    expect((await t.owner.query<{ owner: string }>('SELECT owner FROM unallocated_receipt WHERE id = $1', [un.json().id])).rows[0]!.owner).toBe(reviewer2.id)
    expect((await assign(`unallocated:${un.json().id}`, null)).json().error).toMatch(/always has someone/)

    // resolved: gone, even with someone on it
    expect((await assign(`kyc:${kycId}`, reviewer2.id)).statusCode).toBe(200)
    expect((await inject('POST', `/api/review/kyc/${kycId}/decide`, reviewer, { decision: 'approve' })).statusCode).toBe(200)
    expect(await item(`kyc:${kycId}`)).toBeUndefined()
    await t.owner.query('UPDATE compliance_hold SET released_at = now(), released_by = $2 WHERE id = $1', [holdId, reviewer2.id])
    expect(await item(`hold:${holdId}`)).toBeUndefined()

    // only reviewers and admins
    expect((await work(admin)).items.some((i) => i.key === `refund:${over.p}`)).toBe(true)
    for (const who of [lead, over.u])
      for (const [m, url, body] of [
        ['GET', '/api/ops/work', undefined],
        ['POST', '/api/ops/work/assign', { key: `refund:${over.p}`, assignee: null }],
        ['GET', '/api/ops/deals', undefined],
        ['GET', `/api/ops/deals/${deal}/investors`, undefined],
        ['GET', `/api/ops/deals/${deal}/investors.csv`, undefined],
      ] as const)
        expect((await inject(m, url, who, body)).statusCode, `${m} ${url}`).toBe(403)

    // a reviewer on the deal's team sees none of its items, only how many were left out (R-REV-04)
    const member = await staff(unique('member'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    const theirs = await work(member)
    expect(theirs.items.some((i) => i.deal_id === deal)).toBe(false)
    expect(theirs.left_out).toBeGreaterThanOrEqual(3)
    // and cannot be put on one
    expect((await assign(`payer_check:${pq}`, member.id)).json().error).toMatch(/stake/)
  }, OVER_THE_WHOLE_DATABASE)

  it('TC-OPS-02 the deal board: stage, target date and days left, received and due, what closing lacks, and the three flags', async () => {
    const deal = await liveDeal(lead)
    const x = await committed(deal)
    const board = async () => ((await inject('GET', '/api/ops/deals', reviewer)).json().deals as Array<Record<string, unknown>>).find((r) => r.id === deal)!
    let row = await board()
    // clock: 10 Nov 2026; target 31 Jan 2027
    expect(row).toMatchObject({ state: 'live', target_close: '2027-01-31', days_left: 82, received_minor: '0', due_minor: String(x.due), flags: [], target_changes: 0 })
    expect(row.closing_gaps).toContain('The company has not confirmed the deal.')
    // money but cannot close
    await receive(x.p, 100000n)
    row = await board()
    expect(row).toMatchObject({ received_minor: '100000', flags: ['money_cannot_close'], flag_labels: ['Money received but cannot close now'] })
    // the target date moved twice by the lead's own change, then passed
    const move = async (to: string) => {
      const d = (await t.owner.query<{ draft: Record<string, Record<string, unknown>>; approved_version: number }>('SELECT draft, approved_version FROM deal WHERE id = $1', [deal])).rows[0]!
      const draft = structuredClone(d.draft)
      draft.terms!.target_close = to
      const r = await inject('POST', `/api/deals/${deal}/changes`, lead, { draft, summary: 'New date.', base_version: d.approved_version })
      expect(r.statusCode, r.body).toBe(200)
    }
    await move('2027-02-28')
    expect((await board()).flags).toEqual(['money_cannot_close'])
    await move('2026-11-09')
    row = await board()
    expect(row).toMatchObject({ target_close: '2026-11-09', days_left: -1, target_changes: 2, flags: ['target_passed', 'target_moved', 'money_cannot_close'] })
    // a draft has no closing gaps; a cancelled deal has no days left
    const draft = (await inject('POST', '/api/deals', lead, {})).json().id as string
    const drow = ((await inject('GET', '/api/ops/deals', admin)).json().deals as Array<Record<string, unknown>>).find((r) => r.id === draft)!
    expect(drow).toMatchObject({ state: 'draft', closing_gaps: null, flags: [] })
  }, OVER_THE_WHOLE_DATABASE)

  it('TC-OPS-02 the board says whether the reader can open the review page, and the page answers the same', async () => {
    const live = await liveDeal(lead)
    const draft = (await inject('POST', '/api/deals', lead, {})).json().id as string
    const member = await staff(unique('stake'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [live, member.id])
    for (const [who, deal, says, status] of [
      [reviewer, live, 'open', 200],
      [reviewer, draft, 'draft', 404],
      [member, live, 'stake', 404],
    ] as const) {
      const row = ((await inject('GET', '/api/ops/deals', who)).json().deals as Array<Record<string, unknown>>).find((r) => r.id === deal)!
      expect(row.review_page).toBe(says)
      expect((await inject('GET', `/api/review/deals/${deal}`, who)).statusCode, says).toBe(status)
    }
    const onlyAdmin = await staff(unique('admin'), ['admin'])
    expect(((await inject('GET', '/api/ops/deals', onlyAdmin)).json().deals as Array<Record<string, unknown>>).find((r) => r.id === live)!.review_page).toBeNull()
  }, OVER_THE_WHOLE_DATABASE)

  it('TC-OPS-01 company details leave the to-do list while nobody can decide them: the deal is back to a draft, or rejected', async () => {
    const deal = await submitted()
    await t.owner.query("UPDATE investee SET status = 'submitted' WHERE deal_id = $1", [deal])
    const key = `investee:${(await t.owner.query<{ id: string }>('SELECT id FROM investee WHERE deal_id = $1', [deal])).rows[0]!.id}`
    expect(await item(key)).toBeDefined()
    expect((await inject('POST', `/api/deals/${deal}/withdraw`, lead, {})).statusCode).toBe(200)
    expect(await item(key)).toBeUndefined()
    // submitted again: back on the list
    expect((await inject('POST', `/api/deals/${deal}/submit`, lead, {})).statusCode).toBe(200)
    expect(await item(key)).toBeDefined()
    const no = await inject('POST', `/api/review/deals/${deal}/reject`, reviewer, { reviewed_sha256: await latestSha(deal), reason: 'Not for us' })
    expect(no.statusCode, no.body).toBe(200)
    expect(await item(key)).toBeUndefined()
  }, OVER_THE_WHOLE_DATABASE)

  it('TC-AUTHZ-08 reviewers and admins read every deal’s list, even with a stake, and change nothing; the export is audited and follows the operator’s roles', async () => {
    const deal = await liveDeal(lead)
    const x = await committed(deal)
    await nameAs(x.u, 'Lena List')
    const member = await staff(unique('team'), ['reviewer'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    for (const who of [reviewer, admin, member]) {
      const r = await inject('GET', `/api/ops/deals/${deal}/investors`, who)
      expect(r.statusCode, r.body).toBe(200)
      const row = r.json().rows.find((y: { name: string }) => y.name === 'Lena List')
      expect(row).toBeTruthy()
      // read only: no actions, and nothing the lead would not see
      expect(row.actions).toBeUndefined()
      expect(JSON.stringify(r.json())).not.toMatch(/reason|document|kyc/i)
    }
    const before = await count("SELECT count(*) AS n FROM audit WHERE action = 'investors.exported' AND entity_id = $1", [deal])
    await inject('GET', `/api/ops/deals/${deal}/investors`, reviewer)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'investors.exported' AND entity_id = $1", [deal])).toBe(before)
    const csv = await inject('GET', `/api/ops/deals/${deal}/investors.csv`, reviewer)
    expect(csv.statusCode, csv.body).toBe(200)
    expect(csv.body).toContain('Lena List')
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'investors.exported' AND entity_id = $1", [deal])).toBe(before + 1)
    // the operator's export roles apply to staff too
    const now = (await inject('GET', '/api/admin/policy', admin)).json()
    const policy = (roles: string[]) =>
      t.owner.query(
        `INSERT INTO operator_policy (version, per_link_terms, generic_links, bulk_promo, export_roles, reminder_count, reminder_every_days, cancel_fee_note, amount_proposal_days, reconfirm_days)
         VALUES ((SELECT coalesce(max(version), 0) + 1 FROM operator_policy), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [now.per_link_terms, now.generic_links, now.bulk_promo, roles, now.reminder_count, now.reminder_every_days, now.cancel_fee_note, now.amount_proposal_days, now.reconfirm_days],
      )
    const roles = now.export_roles as string[]
    await policy(['admin'])
    try {
      expect((await inject('GET', `/api/ops/deals/${deal}/investors.csv`, reviewer)).json().error).toBe('The operator does not allow your role to export this list.')
      expect((await inject('GET', `/api/ops/deals/${deal}/investors.csv`, admin)).statusCode).toBe(200)
    } finally {
      await policy(roles)
    }
    // the expected-investor list: staff read it, the team member with a stake too, and none of them write it
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Ann Staff,${unique('opsread')},10000` })
    for (const who of [reviewer, admin, member]) {
      expect((await inject('GET', `/api/deals/${deal}/pipeline`, who)).json().rows.map((y: { name: string }) => y.name)).toContain('Ann Staff')
      expect((await inject('POST', `/api/deals/${deal}/pipeline`, who, { text: `Bo Staff,${unique('opswrite')},1` })).statusCode).not.toBe(200)
    }
    expect((await inject('POST', `/api/deals/${deal}/participations/${x.p}/remove`, reviewer, {})).statusCode).not.toBe(200)
    // an investor reads neither list
    expect((await inject('GET', `/api/deals/${deal}/pipeline`, x.u)).statusCode).toBe(409)
    expect((await inject('GET', `/api/ops/deals/${deal}/investors`, x.u)).statusCode).toBe(403)
  })

  it('TC-AUTHZ-09 every D4 route, tried on someone else\'s deal by a lead of another deal, an investor of another deal and staff with a stake: nothing read, nothing done', async () => {
    const deal = await liveDeal(lead)
    const x = await committed(deal)
    await receive(x.p, 100_000n)
    const inv = (await t.owner.query<{ id: string }>('SELECT invitation_id AS id FROM participation WHERE id = $1', [x.p])).rows[0]!.id
    const otherLead = await person(unique('olead'))
    const other = await liveDeal(otherLead)
    const outsider = await investor(other, { leader: otherLead })
    const member = await staff(unique('stake'), ['reviewer', 'approver'])
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, member.id])
    const name = (await t.owner.query<{ name: string }>('SELECT name FROM user_account WHERE id = $1', [x.u.id])).rows[0]!.name
    const someId = randomUUID()
    const sha = 'a'.repeat(64)
    type R = readonly [string, string, unknown?]
    // the lead's routes and the investor's own routes on this deal
    const dealRoutes: R[] = [
      ['GET', `/api/deals/${deal}/panel`],
      ['GET', `/api/deals/${deal}/investors.csv`],
      ['GET', `/api/deals/${deal}/investor-preview`],
      ['GET', `/api/deals/${deal}/content`],
      ['GET', `/api/deals/${deal}/closing`],
      ['GET', `/api/deals/${deal}/cancel-note`],
      ['GET', `/api/deals/${deal}/changes`],
      ['GET', `/api/deals/${deal}/mail`],
      ['GET', `/api/deals/${deal}/mail/audience`],
      ['GET', `/api/deals/${deal}/waitlist`],
      ['GET', `/api/deals/${deal}/invitee-policy`],
      ['GET', `/api/deals/${deal}/participations/${x.p}/documents`],
      ['POST', `/api/deals/${deal}/calculator`, { raise_minor: '1000000' }],
      ['POST', `/api/deals/${deal}/cancel-request`, {}],
      ['POST', `/api/deals/${deal}/request-closing`, { confirm: true }],
      ['POST', `/api/deals/${deal}/withdraw-closing`, {}],
      ['POST', `/api/deals/${deal}/copy`, {}],
      ['POST', `/api/deals/${deal}/invitee-policy`, { version: 1 }],
      ['POST', `/api/deals/${deal}/mail`, { kind: 'bulk', subject: 'Hi', body: 'Hello', filter: {} }],
      ['PUT', `/api/deals/${deal}/mail/${someId}`, { subject: 'Hi', body: 'Hello' }],
      ['POST', `/api/deals/${deal}/mail/${someId}/send`, { sha256: sha }],
      ['POST', `/api/deals/${deal}/changes/${someId}/withdraw`, {}],
      ['POST', `/api/deals/${deal}/participations/${x.p}/amount-proposal`, { amount_minor: '500000' }],
      ['POST', `/api/deals/${deal}/participations/${x.p}/remove`, {}],
      ['POST', `/api/deals/${deal}/participations/${x.p}/withdrawal`, { consent_confirmed: true, evidence: 'Email from them' }],
      ['POST', `/api/deals/${deal}/waitlist/${someId}/release`, {}],
      ['GET', `/api/my/deals/${deal}/updates`],
      ['POST', `/api/my/deals/${deal}/waitlist`, { desired_minor: '100000' }],
      ['GET', `/api/my/participations/${x.p}/amount-proposal`],
      ['GET', `/api/my/participations/${x.p}/reconfirmation`],
      ['POST', `/api/my/participations/${x.p}/amount-proposal/accept`, { proposal_id: someId, quoted_due_minor: '1' }],
      ['POST', `/api/my/participations/${x.p}/amount-proposal/decline`, { proposal_id: someId }],
      ['POST', `/api/my/participations/${x.p}/reconfirmation/agree`, { reconfirmation_id: someId, agree: true }],
      ['POST', `/api/my/participations/${x.p}/reconfirmation/decline`, { reconfirmation_id: someId }],
      ['POST', `/api/my/participations/${x.p}/reference-report`, {}],
    ]
    // staff routes: refused outright to anyone without the role
    const staffRoutes: R[] = [
      ['GET', '/api/ops/work'],
      ['GET', '/api/ops/deals'],
      ['GET', `/api/ops/deals/${deal}/investors`],
      ['GET', `/api/ops/deals/${deal}/investors.csv`],
      ['GET', `/api/ops/invitations/${inv}/evidence.json`],
      ['GET', `/api/ops/invitations/${inv}/evidence.pdf`],
      ['GET', '/api/ops/complaints'],
      ['GET', '/api/review/refunds'],
      ['GET', '/api/review/unallocated'],
      ['GET', '/api/review/withdrawals'],
      ['GET', '/api/review/cancel-requests'],
      ['GET', '/api/review/reconfirmations'],
      ['GET', '/api/review/changes'],
      ['GET', '/api/review/transfer-queries'],
      ['GET', '/api/review/receiving-accounts'],
      ['GET', `/api/review/deals/${deal}/ledgers`],
      ['GET', `/api/review/deals/${deal}/roster`],
      ['GET', '/api/approvals/mail'],
      ['GET', '/api/approvals/changes'],
      ['GET', '/api/approvals/mail-templates'],
      ['GET', '/api/admin/mail-templates'],
      ['POST', '/api/ops/work/assign', { key: `refund:${x.p}`, assignee: null }],
      ['POST', `/api/review/participations/${x.p}/refunds`, { amount_minor: '1000' }],
      ['POST', `/api/review/participations/${x.p}/refund-records`, { submission_id: randomUUID(), actual_minor: '1000', sent_on: '2026-11-11' }],
      ['POST', `/api/review/participations/${x.p}/hold-step`, { step: 'considering', basis: 'A reason' }],
      ['POST', `/api/review/participations/${x.p}/release`, { basis: 'A reason', items: [] }],
      ['POST', `/api/review/participations/${x.p}/withdrawal`, { consent_confirmed: true, evidence: 'Email from them' }],
      ['POST', `/api/review/deals/${deal}/cancel-request`, {}],
      ['POST', `/api/review/deals/${deal}/withdraw-closing`, {}],
      ['POST', `/api/review/deals/${deal}/archive`, {}],
      ['POST', `/api/review/deals/${deal}/ledger-imports`, { ledger_name: 'Main', csv: 'transaction_id' }],
      ['POST', `/api/review/unallocated`, { currency: 'GBP', amount_minor: '1', received_on: '2026-11-10', payer_name: 'X', payer_account: 'Y' }],
      ['POST', `/api/review/statement-imports`, { account: someId, csv: 'x' }],
      ['POST', `/api/review/refunds/${someId}/approve`, {}],
      ['POST', `/api/review/receipts/${someId}/move`, {}],
      ['POST', `/api/approvals/mail/${someId}`, { sha256: sha }],
      ['POST', `/api/approvals/changes/${someId}`, {}],
      ['POST', `/api/ops/complaints`, { from_address: 'a@b.test', received_on: '2026-11-01', body: 'x' }],
    ]
    const audits = async () => count('SELECT count(*) AS n FROM audit', [])
    const before = await audits()
    for (const who of [otherLead, outsider.u])
      for (const [m, url, body] of [...dealRoutes, ...staffRoutes]) {
        const r = await inject(m, url, who, body ?? (m === 'GET' ? undefined : {}))
        expect(r.statusCode, `${m} ${url}`).not.toBeLessThan(400)
        expect(r.body, `${m} ${url}`).not.toContain(x.u.email)
        expect(r.body, `${m} ${url}`).not.toContain(name)
      }
    for (const [m, url, body] of staffRoutes) expect((await inject(m, url, outsider.u, body ?? (m === 'GET' ? undefined : {}))).statusCode, `${m} ${url}`).toBe(403)
    // staff with a stake: they read every deal's list (R-OPS-01) but act on nothing of this deal, and see none of its items
    for (const [m, url, body] of staffRoutes.filter(([m, u]) => m === 'POST' && (u.includes(deal) || u.includes(x.p)))) {
      const r = await inject(m, url, member, body)
      expect(r.statusCode, `${m} ${url}`).not.toBeLessThan(400)
    }
    // the evidence pack is for staff with no stake (R-AUD-02); the roster is staff reading, as the lists (chunk 5b2)
    expect((await inject('GET', `/api/ops/invitations/${inv}/evidence.json`, member)).statusCode).not.toBe(200)
    expect((await inject('GET', '/api/ops/work', member)).json().items.some((i: Item) => i.deal_id === deal)).toBe(false)
    expect(((await inject('GET', '/api/review/refunds', member)).json().rows as Array<{ participation_id: string }>).some((r) => r.participation_id === x.p)).toBe(false)
    expect(await audits()).toBe(before)
  })
})

describe('D4 evidence pack and complaints (R-AUD-02, R-AUD-05)', () => {
  type Shown = { hashed_as: string; sha256_recorded: string; sha256_now: string; matches: boolean; text?: string; subject?: string; value?: unknown }
  type Item = { at: string | null; what: string; fields?: Record<string, unknown>; shown?: Shown }
  type Pack = { format: string; limits: string[]; software_version: string; sections: { key: string; note: string | null; items: Item[] }[]; mismatches: number }
  const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
  const invitationOf = async (u: Client, deal: string) =>
    (await t.owner.query<{ id: string }>('SELECT id FROM deal_invitation WHERE deal_id = $1 AND user_id = $2', [deal, u.id])).rows[0]!.id
  const section = (p: Pack, key: string) => p.sections.find((s) => s.key === key)!.items

  it('TC-AUD-02 one investor’s pack: limits first, every text rebuilt with its hash, approvals marked internal, messages, terms, instructions, versions; no answers; staff only', async () => {
    const deal = await liveDeal(lead)
    const x = await investor(deal)
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    expect((await sign(x.u, p)).statusCode).toBe(200)
    const ins = (await instructions(x.u, p)).json()
    if (ins.account_sha256) await inject('POST', `/api/my/participations/${p}/acknowledge-account`, x.u, { account_sha256: ins.account_sha256 })
    const inv = await invitationOf(x.u, deal)
    const w = await inject('POST', `/api/deals/${deal}/mail`, lead, { subject: 'Founders call', body: 'Friday at ten.', to: { invitation_id: inv } })
    expect(w.statusCode, w.body).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/mail/${w.json().id}/send`, lead, { content_sha256: w.json().content_sha256 })).statusCode).toBe(200)
    // a second investor in the same deal, with a signature and a message of their own: none of it is in the first one's pack
    const y = await investor(deal)
    expect((await commit(y.u, deal, y.entity, '2000000')).statusCode).toBe(200)
    expect((await sign(y.u, await pid(y.u, deal))).statusCode).toBe(200)
    const wy = await inject('POST', `/api/deals/${deal}/mail`, lead, { subject: 'Only for the second', body: 'Private note.', to: { invitation_id: await invitationOf(y.u, deal) } })
    expect((await inject('POST', `/api/deals/${deal}/mail/${wy.json().id}/send`, lead, { content_sha256: wy.json().content_sha256 })).statusCode).toBe(200)

    const r = await inject('GET', `/api/ops/invitations/${inv}/evidence.json`, reviewer)
    expect(r.statusCode, r.body).toBe(200)
    expect(r.headers['content-disposition']).toBe('attachment; filename="evidence-pack.json"')
    const pack = r.json() as Pack
    expect(pack.format).toBe('bulma-evidence-pack/1')
    expect(pack.limits[1]).toMatch(/cannot tell whether they read/)
    expect(pack.mismatches).toBe(0)
    for (const key of ['statements', 'warnings', 'assessment', 'kyc', 'deal_versions', 'link_terms', 'instructions', 'signatures', 'messages', 'mails', 'versions'])
      expect(section(pack, key).length, key).toBeGreaterThan(0)
    const whole = JSON.stringify(pack)
    for (const theirs of [y.u.email, 'Only for the second', 'Private note.']) expect(whole, theirs).not.toContain(theirs)
    expect(section(pack, 'signatures')).toHaveLength(1)
    expect(section(pack, 'messages')).toHaveLength(1)

    // every kept text hashes, by this test's own sums, to what was recorded when it was shown
    let texts = 0
    for (const s of pack.sections)
      for (const i of s.items) {
        if (!i.shown) continue
        texts += 1
        const again =
          i.shown.value !== undefined ? sha(stableJson(i.shown.value)) : i.shown.subject !== undefined ? sha(JSON.stringify([i.shown.subject, i.shown.text])) : sha(i.shown.text!)
        expect(again, `${s.key}: ${i.what}`).toBe(i.shown.sha256_recorded)
        expect(i.shown.matches).toBe(true)
      }
    expect(texts).toBeGreaterThanOrEqual(5)
    // the deal page version served, with the hash the database recorded for it
    const version = section(pack, 'deal_versions')[0]!
    const recorded = (await t.owner.query<{ sha256: string }>('SELECT sha256 FROM deal_version WHERE deal_id = $1 AND n = $2', [deal, version.fields!.version])).rows[0]!.sha256
    expect(version.shown!.sha256_recorded).toBe(recorded)
    expect(pack.sections.find((s) => s.key === 'deal_versions')!.note).toMatch(/internal record that the content was approved. It is not the statutory approval/)
    // the signed deal sheet, word for word
    const signed = (await t.owner.query<{ document: string }>('SELECT document FROM signature_record WHERE participation_id = $1', [p])).rows[0]!.document
    expect(section(pack, 'signatures')[0]!.shown!.text).toBe(signed)
    // the message as sent, and the archive note
    expect(section(pack, 'messages')[0]).toMatchObject({ shown: { subject: 'Founders call', text: 'Friday at ten.', matches: true } })
    expect(pack.sections.find((s) => s.key === 'messages')!.note).toMatch(/Replies, and anything said outside the site, are not/)
    // link terms, rule pack and software versions
    expect(section(pack, 'link_terms')[0]!.fields).toMatchObject({ carry_bps: 2000, default_terms: true })
    expect(section(pack, 'versions').map((i) => i.what).join('\n')).toMatch(/Rule pack .* version \d+[\s\S]*Software version /)
    expect(pack.software_version).toMatch(/^\d+\.\d+\.\d+/)
    // results only: no question or answer from the assessment
    for (const a of section(pack, 'assessment')) expect(Object.keys(a.fields!).sort()).toEqual(['answered_at', 'next_try_from', 'result'])
    const asked = (await t.owner.query<{ q: string[] }>('SELECT questions_used AS q FROM assessment_attempt WHERE user_id = $1', [x.u.id])).rows.flatMap((a) => a.q)
    const body = JSON.stringify(pack)
    for (const q of asked) expect(body).not.toContain(JSON.stringify(q))
    expect(body).not.toContain('correct_option')
    // our own words make no claim that anyone saw or read anything, or that every exchange is kept
    const ours = JSON.stringify({ ...pack, sections: pack.sections.map((s) => ({ ...s, items: s.items.map(({ shown: _s, ...i }) => i) })) })
    expect(forbiddenClaims(ours)).toEqual([])

    // the PDF: the limits come first; the same records
    const pdf = await inject('GET', `/api/ops/invitations/${inv}/evidence.pdf`, reviewer)
    expect(pdf.statusCode, pdf.body).toBe(200)
    expect(pdf.headers['content-type']).toBe('application/pdf')
    const lines = (await pdfText(pdf.rawPayload)).join(' ')
    expect(lines.indexOf('What this pack can and cannot show.')).toBe(0)
    expect(lines).toContain('Founders call')
    expect(lines).toContain('Every kept text has the hash recorded when it was shown.')
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'evidence.exported' AND entity_id = $1", [inv])).toBe(2)

    // the database keeps a sent message as it went
    await expect(t.app.query("UPDATE message SET body = 'Thursday at ten.' WHERE id = $1", [w.json().id])).rejects.toThrow(/stays as it was sent/)
    // a text changed after it was sent (by someone going round the database's guard) shows as changed
    await t.owner.query('ALTER TABLE message DISABLE TRIGGER message_sent_fixed')
    await t.owner.query("UPDATE message SET body = 'Thursday at ten.' WHERE id = $1", [w.json().id])
    await t.owner.query('ALTER TABLE message ENABLE TRIGGER message_sent_fixed')
    const after = (await inject('GET', `/api/ops/invitations/${inv}/evidence.json`, reviewer)).json() as Pack
    expect(after.mismatches).toBe(1)
    expect(section(after, 'messages')[0]!.shown).toMatchObject({ matches: false, sha256_recorded: section(pack, 'messages')[0]!.shown!.sha256_recorded })

    // what reached the person is the queue's outcome at the attempt, not the choice made when it was queued
    const more = async (subject: string) => {
      const m = await inject('POST', `/api/deals/${deal}/mail`, lead, { subject, body: 'Not for the pack.', to: { invitation_id: inv } })
      expect((await inject('POST', `/api/deals/${deal}/mail/${m.json().id}/send`, lead, { content_sha256: m.json().content_sha256 })).statusCode).toBe(200)
      const o = (await t.owner.query<{ outbox_id: string }>('SELECT outbox_id FROM message_recipient WHERE message_id = $1', [m.json().id])).rows[0]!.outbox_id
      return { id: m.json().id as string, outbox: o }
    }
    const asNotice = await more('Went as a notice')
    // the person no longer passed when it went: the worker sent only the notice to sign in
    await t.owner.query("UPDATE notification_outbox SET sent_variant = 'fixed' WHERE id = $1", [asNotice.outbox])
    const stopped = await more('Stopped before it went')
    await t.owner.query("UPDATE notification_outbox SET status = 'cancelled', sent_variant = NULL, cancel_reason = 'held' WHERE id = $1", [stopped.outbox])
    const failed = await more('Could not be delivered')
    await t.owner.query("UPDATE notification_outbox SET status = 'failed', sent_variant = NULL, last_error = 'EENVELOPE' WHERE id = $1", [failed.outbox])
    const outcome = (await inject('GET', `/api/ops/invitations/${inv}/evidence.json`, reviewer)).json() as Pack
    const of = (id: string) => section(outcome, 'messages').find((i) => i.fields!.message === id)!
    expect(of(asNotice.id)).toMatchObject({ what: expect.stringMatching(/only a notice to sign in was sent/) })
    expect(of(stopped.id)).toMatchObject({ what: expect.stringMatching(/not sent to this person/), fields: { why_not_sent: 'held' } })
    expect(of(failed.id)).toMatchObject({ what: expect.stringMatching(/not sent to this person/), fields: { why_not_sent: 'the email could not be delivered' } })
    for (const id of [asNotice.id, stopped.id, failed.id]) expect(of(id).shown, id).toBeUndefined()
    expect(JSON.stringify(outcome)).not.toContain('Not for the pack.')

    // a fixed notice keeps the deal it is about: the commitment's confirmation is this deal's, another deal's notice is not here
    expect(
      await count("SELECT count(*) AS n FROM notification_outbox WHERE user_id = $1 AND audience = 'account' AND deal_id = $2 AND status = 'sent'", [x.u.id, deal]),
    ).toBeGreaterThan(0)
    const elsewhere = await liveDeal(lead)
    await t.owner.query(
      `INSERT INTO notification_outbox (id, mode, audience, user_id, deal_id, subject, next_attempt_at, status, sent_variant, finished_at)
       VALUES ($1, 'sandbox', 'urgent', $2, $3, 'Another deal: your payment details are no longer valid', now(), 'sent', 'fixed', now())`,
      [randomUUID(), x.u.id, elsewhere],
    )
    const mails = JSON.stringify(section((await inject('GET', `/api/ops/invitations/${inv}/evidence.json`, reviewer)).json() as Pack, 'mails'))
    expect(mails).toContain('Email sent:')
    expect(mails).not.toContain('Another deal:')

    // the lead and the investor never reach it; staff with a stake in the deal are refused
    expect((await inject('GET', `/api/ops/invitations/${inv}/evidence.json`, lead)).statusCode).toBe(403)
    expect((await inject('GET', `/api/ops/invitations/${inv}/evidence.pdf`, x.u)).statusCode).toBe(403)
    await t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [deal, reviewer2.id])
    expect((await inject('GET', `/api/ops/invitations/${inv}/evidence.json`, reviewer2)).json().error).toMatch(/stake in this deal/)
    expect((await inject('GET', `/api/ops/invitations/${randomUUID()}/evidence.json`, reviewer)).json().error).toBe('No such invitation.')
  })

  it('TC-AUD-03 complaints: the form and the operator’s address, acknowledged within 30 days from the to-do list, emailed ones entered by staff', async () => {
    const open = await inject('GET', '/api/complaints/channel')
    expect(open.statusCode).toBe(200)
    expect(open.json()).toEqual({ email: null, text: 'Your complaint is kept on this site and acknowledged within 30 days.' })
    const policy = (await inject('GET', '/api/admin/policy', admin)).json()
    const { version: _v, ...same } = policy
    expect((await inject('PUT', '/api/admin/policy', admin, { ...same, complaints_email: 'complaints@op.test' })).statusCode).toBe(200)
    expect((await inject('GET', '/api/complaints/channel')).json().email).toBe('complaints@op.test')

    const u = await person(unique('complainer'))
    const other = await person(unique('other'))
    expect((await inject('POST', '/api/my/complaints', u, { body: '   ' })).json().error).toMatch(/Write what/)
    const sent = await inject('POST', '/api/my/complaints', u, { body: 'My refund is late.' })
    expect(sent.statusCode, sent.body).toBe(200)
    const due = new Date(Date.UTC(clock.getUTCFullYear(), clock.getUTCMonth(), clock.getUTCDate()) + 30 * 86_400_000).toISOString().slice(0, 10)
    expect(sent.json()).toMatchObject({ acknowledge_by: due, text: expect.stringContaining('complaints@op.test') })
    const id = sent.json().id as string
    expect((await inject('GET', '/api/my/complaints', u)).json().complaints).toEqual([{ id, body: 'My refund is late.', received_at: clock.toISOString(), acknowledged_at: null }])
    expect((await inject('GET', '/api/my/complaints', other)).json().complaints).toEqual([])
    // the audit holds the id, never the words
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'complaint.received' AND entity_id = $1", [id])).toBe(1)
    expect(await count("SELECT count(*) AS n FROM audit_detail WHERE detail LIKE '%refund is late%'")).toBe(0)

    // staff enter one that came by email, from the day it arrived
    expect((await inject('POST', '/api/ops/complaints', lead, { from_address: 'a@b.test', received_on: '2026-10-01', body: 'x' })).statusCode).toBe(403)
    const future = new Date(clock.getTime() + 86_400_000).toISOString().slice(0, 10)
    expect((await inject('POST', '/api/ops/complaints', reviewer, { from_address: 'a@b.test', received_on: future, body: 'x' })).json().error).toMatch(/future/)
    // a year typed wrong would be erased at the next run: refused
    expect((await inject('POST', '/api/ops/complaints', reviewer, { from_address: 'a@b.test', received_on: '2006-10-01', body: 'x' })).json().error).toMatch(/older than complaints are kept/)
    const mailed = await inject('POST', '/api/ops/complaints', reviewer, { from_address: 'writer@b.test', received_on: '2026-10-01', body: 'Your site was down.' })
    expect(mailed.json()).toMatchObject({ acknowledge_by: '2026-10-31' })
    const mid = mailed.json().id as string

    // both on the to-do list, the overdue one first, until acknowledged
    const work = async () =>
      ((await inject('GET', '/api/ops/work?kind=complaint', reviewer)).json().items as Array<{ key: string; deadline: string; person: string | null }>).filter((i) =>
        [`complaint:${id}`, `complaint:${mid}`].includes(i.key),
      )
    const name = (await t.owner.query<{ name: string }>('SELECT name FROM user_account WHERE id = $1', [u.id])).rows[0]!.name
    expect(await work()).toEqual([
      expect.objectContaining({ key: `complaint:${mid}`, deadline: '2026-10-31', person: null }),
      expect.objectContaining({ key: `complaint:${id}`, deadline: due, person: name }),
    ])
    const list = (await inject('GET', '/api/ops/complaints', reviewer)).json().complaints as Array<{ id: string; from: { email: string } }>
    expect(list.find((c) => c.id === id)!.from.email).toBe(u.email)
    expect(list.find((c) => c.id === mid)!.from.email).toBe('writer@b.test')
    expect((await inject('GET', '/api/ops/complaints', lead)).statusCode).toBe(403)

    // acknowledging: the form's sender gets the fixed email; once only; off the list
    const ack = await inject('POST', `/api/ops/complaints/${id}/acknowledge`, reviewer, {})
    expect(ack.json()).toMatchObject({ emailed: true })
    const got = (await mailTo(u.email)).at(-1)!
    expect(got.subject).toBe('We have received your complaint')
    expect(got.body).not.toContain('refund is late')
    expect((await inject('POST', `/api/ops/complaints/${id}/acknowledge`, reviewer, {})).json().error).toMatch(/already been acknowledged/)
    const before = (await mailTo('writer@b.test')).length
    expect((await inject('POST', `/api/ops/complaints/${mid}/acknowledge`, reviewer, {})).json()).toMatchObject({ emailed: false })
    expect((await mailTo('writer@b.test')).length).toBe(before)
    expect(await work()).toEqual([])
    // a reviewer's own complaint is acknowledged by someone else
    const mine = await inject('POST', '/api/my/complaints', reviewer, { body: 'The page was slow.' })
    expect(mine.statusCode, mine.body).toBe(200)
    expect((await inject('POST', `/api/ops/complaints/${mine.json().id}/acknowledge`, reviewer, {})).json().error).toMatch(/Someone else/)
    expect((await inject('POST', `/api/ops/complaints/${mine.json().id}/acknowledge`, reviewer2, {})).statusCode).toBe(200)
    expect((await inject('GET', '/api/my/complaints', u)).json().complaints[0].acknowledged_at).toBe(clock.toISOString())

    // a day's limit on the form, so the list cannot be flooded
    for (let i = 1; i < 10; i++) expect((await inject('POST', '/api/my/complaints', u, { body: `again ${i}` })).statusCode).toBe(200)
    expect((await inject('POST', '/api/my/complaints', u, { body: 'one more' })).json().error).toMatch(/10 complaints in the last day/)
  })
})

describe('D4 retention: the person, the deal and the transaction clocks (R-KYC-04, §5.6)', () => {
  // these runs look years ahead and act on everything in the database, so this block comes last
  const at = (d: Date, years: number, days = 0) =>
    new Date(Date.UTC(d.getUTCFullYear() + years, d.getUTCMonth(), d.getUTCDate() + days, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()))
  const run = async (now: Date) => {
    const r = await runRetention(t.maintenance, t.keyring, new MemoryStorage(), now)
    expect(r.failed).toEqual([])
    return r
  }
  const one = async <T extends Record<string, unknown>>(sql: string, args: unknown[]) => (await t.owner.query<T>(sql, args)).rows[0]!
  const defaultLink = async (deal: string) => (await links(deal)).find((l) => l.is_default && l.carry_bps === 2000)!.id
  const receipt = async (p: string, payer = 'Kim Kept') => {
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: '500000',
      received_on: '2026-11-10',
      payer_name: payer,
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
  }
  const endedAt = async (u: Client) => (await one<{ at: Date | null }>('SELECT (SELECT ended_at FROM relationship_end WHERE user_id = $1) AS at', [u.id])).at
  const cancel = async (deal: string) => {
    const asked = await inject('POST', `/api/deals/${deal}/cancel-request`, lead, {})
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer, {})).statusCode).toBe(200)
  }
  // ---------- D5: held investments, closed deals, the lead's list (R-KYC-04, §5.6, D5 chunk 6c) ----------
  // before the D4 cases: their runs go far enough ahead to remove the lead these use

  /** Every table where a value of this person still shows (TC-KYC-08): their unique address, looked for in every row. */
  const tablesWith = async (needle: string) => {
    const tables = (await t.owner.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).rows
    const hit: string[] = []
    for (const { name } of tables)
      if (await count(`SELECT count(*) AS n FROM "${name}" x WHERE strpos(lower(row_to_json(x)::text), lower($1)) > 0`, [needle])) hit.push(name)
    return hit
  }
  const holdingEnded = (p: string, who: Client = admin) => inject('POST', `/api/admin/participations/${p}/holding-ended`, who, {})

  /** A name no other test uses, for the investor these tests seed (TC-KYC-08 looks for it in every table at the end). */
  const uniqueName = (who: string) => {
    seedName = who
    onTestFinished(() => {
      seedName = 'Fay Fictional'
    })
  }

  it('TC-KYC-06 / TC-KYC-08 a closed deal still held: years on, the statement, the signature, the certificate and the tax document stay; the clock starts once an admin records the end of holding; then they and the person go', async () => {
    uniqueName('Hedda Heldlong')
    const a = await d5.settledDeal(['1000000'])
    const x = a.people[0]!
    expect((await d5.sendDocs(a.deal)).statusCode).toBe(200)
    expect((await d5.addTax(x.p)).statusCode).toBe(200)
    expect((await d5.addAgreement(a.deal)).statusCode).toBe(200)
    // the end of holding is refused before the payout and for someone with nothing invested
    // someone else, on another deal that stays open: not the name looked for at the end
    seedName = 'Fay Fictional'
    const early = await d5.pricedClosing(['1000000'])
    expect((await holdingEnded(early.people[0]!.p)).json().error).toBe('An investment is held once the company has been paid.')
    expect((await d5.closeDeal(a.deal)).statusCode).toBe(200)
    const w = (await inject('POST', `/api/deals/${a.deal}/mail`, lead, { subject: 'First quarter', body: 'Revenue grew this quarter.', to: { investors: true } })).json()
    expect((await inject('POST', `/api/deals/${a.deal}/mail/${w.id}/send`, lead, { content_sha256: w.content_sha256 })).statusCode).toBe(200)
    // closing ends the deal (people with no account count from today) but not the investor's relationship
    const closed = (await one<{ at: Date | null }>('SELECT ended_at AS at FROM deal WHERE id = $1', [a.deal])).at!
    expect(closed).not.toBeNull()
    expect(await endedAt(x.u)).toBeNull()
    const kept = async () => ({
      statements: await count('SELECT count(*) AS n FROM eligibility_statement WHERE user_id = $1', [x.u.id]),
      warnings: await count('SELECT count(*) AS n FROM warning_ack WHERE user_id = $1', [x.u.id]),
      signed: await count("SELECT count(*) AS n FROM signature_record WHERE participation_id = $1 AND signed_name <> 'Removed' AND document <> ''", [x.p]),
      certificates: await count('SELECT count(*) AS n FROM certificate WHERE participation_id = $1', [x.p]),
      tax: await count('SELECT count(*) AS n FROM tax_document WHERE participation_id = $1', [x.p]),
      taxFiles: await count("SELECT count(*) AS n FROM stored_file WHERE scope = 'tax_document' AND owner_id = $1", [x.p]),
      agreement: await count("SELECT count(*) AS n FROM stored_file WHERE scope = 'signed_agreement' AND owner_id = $1", [a.deal]),
      messages: await count('SELECT count(*) AS n FROM message WHERE deal_id = $1 AND erased_at IS NULL', [a.deal]),
    })
    const all = await kept()
    expect(Object.values(all).every((n) => n > 0), JSON.stringify(all)).toBe(true)
    const controllers = async () =>
      count("SELECT count(*) AS n FROM investee_controller c JOIN investee i ON i.id = c.investee_id WHERE i.deal_id = $1 AND c.name <> 'Removed'", [a.deal])
    expect(await controllers()).toBeGreaterThan(0)
    // a reviewer's reasons for sending the company and a controller back, as `investee.returned` and `controller.returned` record them
    const ids = (await t.owner.query<{ investee: string; controller: string }>(
      'SELECT i.id AS investee, c.id AS controller FROM investee i JOIN investee_controller c ON c.investee_id = i.id WHERE i.deal_id = $1 LIMIT 1',
      [a.deal],
    )).rows[0]!
    const reasons = [
      await tx(t.app, (c) => appendAudit(c, t.keyring, { actor: reviewer.id, action: 'investee.returned', entity: ids.investee, detail: 'Cora Control is not on the register' })),
      await tx(t.app, (c) => appendAudit(c, t.keyring, { actor: reviewer.id, action: 'controller.returned', entity: ids.controller, detail: 'Cora Control: the passport is unreadable' })),
    ].map((r) => r.seq)
    const reasonsKept = () => count('SELECT count(*) AS n FROM audit_detail WHERE audit_seq = ANY($1::bigint[])', [reasons])
    expect(await reasonsKept()).toBe(2)

    // six years on: the deal's own clock has run (contacts, controllers), what the investor holds is all there
    const r6 = await run(at(closed, 6))
    expect(r6.removed).not.toContain(x.u.id)
    expect(r6.deals).toContain(a.deal)
    expect(r6.heldDeals).not.toContain(a.deal)
    expect(await kept()).toEqual(all)
    expect(await controllers()).toBe(0)
    expect(await count("SELECT count(*) AS n FROM stored_file f JOIN investee_controller c ON c.id = f.owner_id JOIN investee i ON i.id = c.investee_id WHERE f.scope = 'controller_kyc' AND i.deal_id = $1", [a.deal])).toBe(0)
    // TC-KYC-06: those reasons go with the deal's clock; the audit rows keep the ids and the chain still verifies
    expect(await reasonsKept()).toBe(0)
    expect(await count('SELECT count(*) AS n FROM audit WHERE seq = ANY($1::bigint[])', [reasons])).toBe(2)
    expect(await verifyAudit(t.owner, t.keyring)).toMatchObject({ ok: true })

    // the admin's list and the record: admins only, once, audited
    expect((await inject('GET', `/api/admin/deals/${a.deal}/holdings`, reviewer)).statusCode).toBe(403)
    expect((await inject('GET', `/api/admin/deals/${a.deal}/holdings`, admin)).json().people).toEqual([
      { participation: x.p, entity: 'Hedda Heldlong', invested_minor: expect.any(String), holding_ended_at: null },
    ])
    expect((await holdingEnded(x.p, reviewer)).statusCode).toBe(403)
    expect((await holdingEnded(x.p, x.u)).statusCode).toBe(403)
    expect((await holdingEnded(x.p)).statusCode).toBe(200)
    expect((await holdingEnded(x.p)).json().error).toBe('The end of holding is already recorded.')
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'participation.holding_ended' AND entity_id = $1", [x.p])).toBe(1)
    const ended = (await endedAt(x.u))!
    expect(ended).not.toBeNull()
    expect((await one<{ at: Date }>('SELECT holding_ended_at AS at FROM participation WHERE id = $1', [x.p])).at).toEqual(ended)

    // the person's period runs from the end of holding, not from the close
    const before = await run(at(ended, 5, -1))
    expect(before.removed).not.toContain(x.u.id)
    expect(before.heldDeals).not.toContain(a.deal)
    expect(await kept()).toEqual(all)
    const r = await run(at(ended, 5, 1))
    expect(r.removed).toContain(x.u.id)
    // what the deal kept for its investors counts from the later of the close and the last end of holding (here the app's
    // clock, which records the end of holding, runs behind the database's, which dated the close)
    const later = closed > ended ? closed : ended
    expect([...r.heldDeals, ...(await run(at(later, 5, 1))).heldDeals]).toContain(a.deal)
    // TC-KYC-08: the signed sheet, the certificate, the tax document and its file, the statement go; the person is nowhere
    expect(await kept()).toEqual({ statements: 0, warnings: 0, signed: 0, certificates: 0, tax: 0, taxFiles: 0, agreement: 0, messages: 0 })
    expect(await tablesWith(x.u.email)).toEqual([])
    // and nowhere by name either: the certificate, the hand-off file, the receipts and every other record that named her
    expect(await tablesWith('Hedda Heldlong')).toEqual([])
    // the amounts stay
    expect(await one('SELECT outcome, invested_minor IS NOT NULL AS invested FROM participation WHERE id = $1', [x.p])).toEqual({ outcome: 'active', invested: true })
  })

  it('TC-KYC-06 / TC-KYC-08 a deal confirmed and then cancelled: the final amounts are cleared and the relationship ends with the cancellation as usual', async () => {
    uniqueName('Carla Cancelwood')
    const c = await d5.pricedClosing(['1000000'])
    const x = c.people[0]!
    await d5.confirmed(c.deal)
    expect(await one('SELECT invested_minor IS NOT NULL AS set FROM participation WHERE id = $1', [x.p])).toEqual({ set: true })
    expect(await endedAt(x.u)).toBeNull()
    // her money bounces: the confirmation ends with a reason that names her (R-CLS-04); the audit row keeps the deal only (Codex r1 #19)
    const receipt = (await one<{ id: string }>('SELECT id FROM receipt WHERE participation_id = $1 AND reversed_at IS NULL', [x.p])).id
    expect((await inject('POST', `/api/review/receipts/${receipt}/reverse`, reviewer, { reason: 'Bounced' })).statusCode).toBe(200)
    const why = (await one<{ why: string }>('SELECT invalidated_why AS why FROM closing_snapshot WHERE deal_id = $1', [c.deal])).why
    expect(why).toContain('Carla Cancelwood')
    expect(
      (await t.owner.query("SELECT d.detail FROM audit a JOIN audit_detail d ON d.audit_seq = a.seq WHERE a.action = 'closing.confirmation_lapsed' AND d.detail LIKE $1", [`%${c.deal}%`])).rows,
    ).toEqual([{ detail: JSON.stringify({ deal: c.deal }) }])
    await cancel(c.deal)
    expect(await one('SELECT invested_minor FROM participation WHERE id = $1', [x.p])).toEqual({ invested_minor: null })
    const ended = (await endedAt(x.u))!
    expect(ended).not.toBeNull()
    expect((await holdingEnded(x.p)).json().error).toBe('An investment is held once the company has been paid.')
    expect((await run(at(ended, 5, -1))).removed).not.toContain(x.u.id)
    expect((await run(at(ended, 5, 1))).removed).toContain(x.u.id)
    expect(await one('SELECT invalidated_why AS why FROM closing_snapshot WHERE deal_id = $1', [c.deal])).toEqual({ why: why.replaceAll('Carla Cancelwood', 'Removed') })
    expect(await tablesWith(x.u.email)).toEqual([])
    expect(await tablesWith('Carla Cancelwood')).toEqual([])
  })
  it('TC-KYC-06 / TC-KYC-07 an amount confirmed on a deal not yet paid is no investment held: a KYC refusal ending the part ends the relationship (r5 T8 mutation run)', async () => {
    const c = await d5.pricedClosing(['1000000'])
    const x = c.people[0]!
    await d5.confirmed(c.deal)
    expect(await one('SELECT invested_minor IS NOT NULL AS set FROM participation WHERE id = $1', [x.p])).toEqual({ set: true })
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, x.entity])
    expect((await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })).statusCode).toBe(200)
    // the part ended while the amount was still set: the confirmation ends with it, and the relationship too
    expect(await one('SELECT outcome, invested_minor FROM participation WHERE id = $1', [x.p])).toEqual({ outcome: 'rejected_kyc', invested_minor: null })
    expect(await endedAt(x.u)).not.toBeNull()
  })
  it('TC-KYC-07 the company’s account, the release sheet and the payout records are on the transaction clock (Codex r1 #18): payee, account and free text go, amounts, fingerprint and approver stay; open work and a legal hold keep them', async () => {
    const paid = await d5.settledDeal(['1000000'])
    const held = await d5.settledDeal(['1000000'])
    await t.owner.query('UPDATE deal SET retention_hold = true WHERE id = $1', [held.deal])
    // and an account refused there, which no sheet shows: the hold alone keeps it (written decided, going round the guard that
    // has every account given waiting: Codex r4 S3)
    await t.owner.query('ALTER TABLE investee_bank_account DISABLE TRIGGER investee_bank_born')
    await t.owner.query(
      `INSERT INTO investee_bank_account (id, deal_id, version, holder, account_fields, given_by, status, decided_by, decided_at, decision_note)
       SELECT $1, deal_id, 99, holder, account_fields, given_by, 'refused', decided_by, decided_at, 'The name did not match.' FROM investee_bank_account WHERE deal_id = $2`,
      [randomUUID(), held.deal],
    )
    await t.owner.query('ALTER TABLE investee_bank_account ENABLE TRIGGER investee_bank_born')
    // the money came back: that payout and its voided sheet are finished; the account is still the one the deal pays into.
    // Codex r2 M8: the evidence typed is the very word the job writes, and the reason names someone (Codex r2 M9)
    const back = await d5.approvedSheet(['1000000'])
    const payoutForm = { submission_id: randomUUID() }
    const backPayout = (await d5.payout(back.deal, '100000', reviewer, payoutForm)).json()
    expect(backPayout).toMatchObject({ state: 'closing' })
    const returnForm = { evidence: 'Removed', reason: 'Returned from Jane Smith’s account.', submission_id: randomUUID() }
    expect((await d5.returnOne(back.deal, backPayout.id, '100000', reviewer2, returnForm)).json()).toMatchObject({ ended: true })
    // accepted, with a reason naming someone (Codex r2 M9)
    const accepted = await d5.approvedSheet(['1000000'])
    expect((await d5.payout(accepted.deal, '100000')).json()).toMatchObject({ state: 'closing' })
    const acceptReason = 'Jane Smith agreed the bank charge.'
    expect((await inject('POST', `/api/review/deals/${accepted.deal}/payout-exception/accept`, reviewer2, { reason: acceptReason, still_out_minor: '100000' })).json()).toMatchObject({
      state: 'settled',
    })
    // a payout exception still open: the payout, its sheet and the account are still someone's work
    const open = await d5.approvedSheet(['1000000'])
    const openPayout = (await d5.payout(open.deal, '100000')).json()
    expect(openPayout).toMatchObject({ state: 'closing' })
    // part of it came back (Codex r1 #11): that record is the open payout's, so it stays too
    expect((await d5.returnOne(open.deal, openPayout.id, '40000')).json()).toMatchObject({ ended: false })
    // all of it came back on a deal under a legal hold: the hold keeps the payout and what came back
    const heldBack = await d5.approvedSheet(['1000000'])
    expect((await d5.payout(heldBack.deal, '100000')).json()).toMatchObject({ state: 'closing' })
    expect((await d5.returnedIt(heldBack.deal)).statusCode).toBe(200)
    await t.owner.query('UPDATE deal SET retention_hold = true WHERE id = $1', [heldBack.deal])
    const sheets = async (deal: string) =>
      (
        await t.owner.query(
          `SELECT payee, account_fields, no_wire_note, amount_minor::text AS amount, snapshot_inputs_sha256 IS NOT NULL AS hash, approved_by IS NOT NULL AS approved,
                  voided_at IS NOT NULL AS voided FROM release_sheet WHERE deal_id = $1 ORDER BY prepared_at`,
          [deal],
        )
      ).rows
    const payouts = async (deal: string) =>
      (
        await t.owner.query(
          `SELECT evidence, resolution_reason, amount_minor::text AS amount, exception,
                  (SELECT jsonb_agg(jsonb_build_object('amount', r.amount_minor::text, 'evidence', r.evidence, 'reason', r.reason)) FROM payout_return r WHERE r.disbursement_id = d.id) AS returns
             FROM disbursement d WHERE deal_id = $1`,
          [deal],
        )
      ).rows
    const accounts = async (deal: string) =>
      (await t.owner.query('SELECT holder, account_fields, decision_note, status FROM investee_bank_account WHERE deal_id = $1 ORDER BY version', [deal])).rows
    const KEPT = { sort_code: '00-00-00', account_number: '00000000' }
    const GONE = { sort_code: 'Removed', account_number: 'Removed' }
    const CHECKED = 'Called the company on the number in its filings.'
    const years = (n: number) => t.owner.query('UPDATE retention_config SET transaction_years = $1', [n])
    const deals = [paid, held, back, open, heldBack, accepted].map((x) => x.deal)
    const read = async () => ({
      sheets: await Promise.all(deals.map(sheets)),
      payouts: await Promise.all(deals.map(payouts)),
      accounts: await Promise.all(deals.map(accounts)),
    })
    try {
      // within the period: nothing changes. An account given long ago stays while a sheet on it is within the period.
      // (dated back going round the database's guard, which keeps when an account was checked: Codex r2 M8)
      await t.owner.query('ALTER TABLE investee_bank_account DISABLE TRIGGER investee_bank_kept')
      await t.owner.query("UPDATE investee_bank_account SET created_at = '2020-01-01', decided_at = '2020-01-02' WHERE deal_id = $1", [paid.deal])
      await t.owner.query('ALTER TABLE investee_bank_account ENABLE TRIGGER investee_bank_kept')
      await years(1)
      const before = await read()
      await run(new Date())
      expect(await read()).toEqual(before)
      expect(before.sheets[0]).toEqual([{ payee: 'Seedling Ltd', account_fields: KEPT, no_wire_note: null, amount: expect.any(String), hash: true, approved: true, voided: false }])

      await years(0)
      expect((await run(new Date())).transactionRows).toBeGreaterThan(0)
      const after = await read()
      // paid and settled: the sheet, the payout and the account lose the payee, account and text; amount, fingerprint, approver stay
      expect(after.sheets[0]).toEqual([{ ...before.sheets[0]![0], payee: 'Removed', account_fields: GONE }])
      expect(after.payouts[0]).toEqual([{ ...before.payouts[0]![0], evidence: 'Removed' }])
      expect(after.accounts[0]).toEqual([{ holder: 'Removed', account_fields: GONE, decision_note: 'Removed', status: 'verified' }])
      // a legal hold on the deal keeps all three
      expect(after.sheets[1]).toEqual(before.sheets[1])
      expect(after.payouts[1]).toEqual(before.payouts[1])
      expect(after.accounts[1]).toEqual(before.accounts[1])
      // the money came back: the voided sheet and the returned payout go; the account the deal still pays into stays
      expect(after.sheets[2]).toEqual([{ ...before.sheets[2]![0], payee: 'Removed', account_fields: GONE, voided: true }])
      expect(after.payouts[2]).toEqual([
        {
          ...before.payouts[2]![0],
          evidence: 'Removed',
          resolution_reason: 'Removed',
          returns: [{ amount: before.payouts[2]![0].amount, evidence: 'Removed', reason: 'Removed' }],
          exception: 'returned',
        },
      ])
      expect(after.accounts[2]).toEqual([{ holder: 'Seedling Ltd', account_fields: KEPT, decision_note: CHECKED, status: 'verified' }])
      // an open payout exception: nothing on that deal changes
      expect(after.sheets[3]).toEqual(before.sheets[3])
      expect(after.payouts[3]).toEqual(before.payouts[3])
      expect(before.payouts[3]![0].returns).toEqual([{ amount: '40000', evidence: 'Statement line RET-1', reason: 'Paid in error.' }])
      expect(after.payouts[4]).toEqual(before.payouts[4])
      expect(after.sheets[4]).toEqual(before.sheets[4])
      expect(before.payouts[4]![0].returns).toHaveLength(1)
      expect(after.accounts[3]).toEqual(before.accounts[3])
      // each blanked row says when (Codex r2 M8): the return whose evidence was typed as the job's word lost its reason too
      const marked = async (table: string, deal: string) =>
        (await t.owner.query<{ m: boolean }>(`SELECT redacted_at IS NOT NULL AS m FROM ${table} WHERE deal_id = $1`, [deal])).rows.map((r) => r.m)
      expect(await marked('payout_return', back.deal)).toEqual([true])
      expect(await marked('disbursement', back.deal)).toEqual([true])
      expect(await marked('release_sheet', paid.deal)).toEqual([true])
      expect(await marked('investee_bank_account', paid.deal)).toEqual([true])
      expect(await marked('investee_bank_account', back.deal)).toEqual([false])
      expect(await marked('disbursement', open.deal)).toEqual([false])
      // Codex r2 M9: the deal's history never held the reviewers' reasons; it names what happened and the payout
      const history = async (deal: string) =>
        (await t.owner.query<{ reason: string | null }>("SELECT reason FROM review_event WHERE deal_id = $1 AND event IN ('payout_returned', 'accept_payout_exception')", [deal])).rows.map(
          (r) => r.reason,
        )
      expect(await history(back.deal)).toEqual([`Money back recorded (payout ${backPayout.id})`])
      expect(await history(accepted.deal)).toEqual([expect.stringMatching(/^Payout exception accepted \(payout [0-9a-f-]{36}\)$/)])
      expect(await count("SELECT count(*) AS n FROM review_event WHERE reason LIKE '%Jane Smith%'", [])).toBe(0)
      expect(await count("SELECT count(*) AS n FROM disbursement WHERE deal_id = $1 AND resolution_reason = 'Removed'", [accepted.deal])).toBe(1)
      // Codex r2 M5: the same forms sent again after their text was blanked still find their records
      const again = await d5.payout(back.deal, '100000', reviewer, payoutForm)
      expect(again.statusCode, again.body).toBe(200)
      expect(again.json().id).toBe(backPayout.id)
      const backAgain = await d5.returnOne(back.deal, backPayout.id, '100000', reviewer2, returnForm)
      expect(backAgain.statusCode, backAgain.body).toBe(200)
      expect(await count('SELECT count(*) AS n FROM payout_return WHERE deal_id = $1', [back.deal])).toBe(1)
      // once only: the next run finds nothing more
      expect((await run(new Date())).transactionRows).toBe(0)
      // Codex r2 M8: a blanked sheet does not change for the app, even to the same value
      await expect(t.app.query('UPDATE release_sheet SET approved_at = approved_at WHERE deal_id = $1', [paid.deal])).rejects.toThrow(/only moves forward/)
      // Codex r2 M8: how an account was checked stays as decided, blanked or not
      await expect(t.app.query("UPDATE investee_bank_account SET decision_note = 'Changed later' WHERE deal_id = $1", [held.deal])).rejects.toThrow(/stays as decided/)
      await expect(t.app.query("UPDATE investee_bank_account SET decision_note = 'Changed later' WHERE deal_id = $1", [paid.deal])).rejects.toThrow(/stays as decided/)
      // the app still cannot change a finished sheet or payout
      await expect(t.app.query("UPDATE release_sheet SET no_wire_note = 'Not sent' WHERE deal_id = $1", [back.deal])).rejects.toThrow(/only moves forward/)
      await expect(t.app.query("UPDATE disbursement SET resolution_reason = 'Changed' WHERE deal_id = $1", [paid.deal])).rejects.toThrow(/only moves forward/)
      await expect(t.app.query("UPDATE payout_return SET evidence = 'Changed' WHERE deal_id = $1", [back.deal])).rejects.toThrow(/permission denied/)
      // Codex r3 R1: an ended payout keeps who, when and why, even for the expiry job; the app never writes one already ended
      await expect(
        tx(t.maintenance, (c) => c.query('UPDATE disbursement SET resolution_reason = NULL WHERE deal_id = $1', [accepted.deal])),
      ).rejects.toThrow(/disbursement_resolved/)
      for (const ended of ['accepted', 'returned'])
        await expect(t.app.query('INSERT INTO disbursement (exception) VALUES ($1)', [ended])).rejects.toThrow(/as settling the deal or as an open exception/)
      // Codex r3 R6: no row is written already marked blanked, so the job never skips it (the trigger answers before the empty row is checked)
      for (const table of ['investee_bank_account', 'release_sheet', 'disbursement', 'payout_return', 'receipt', 'unallocated_receipt', 'refund_payment'])
        await expect(t.app.query(`INSERT INTO ${table} (redacted_at) VALUES (clock_timestamp())`), table).rejects.toThrow(/blanked only by the expiry job/)
      // Codex r3 m4: the job cannot read the text it only overwrites
      for (const [table, col] of [
        ['investee_bank_account', 'holder'],
        ['release_sheet', 'payee'],
        ['disbursement', 'evidence'],
        ['payout_return', 'evidence'],
        ['payout_return', 'reason'],
        ['refund_payment', 'source_name'],
        // Codex r4 S8, S4
        ['receipt', 'payer_name'],
        ['unallocated_receipt', 'payer_name'],
        ['receipt', 'reverse_reason'],
      ])
        await expect(tx(t.maintenance, (c) => c.query(`SELECT ${col} FROM ${table} LIMIT 1`)), `${table}.${col}`).rejects.toThrow(/permission denied/)
    } finally {
      await years(10)
    }
  })

  it('TC-KYC-07 a release sheet no payout names goes with the payouts that settled its deal, and then the company’s account it shows; while the deal is closing both stay', async () => {
    // the money came back on the first payout, so its sheet is voided; the next sheet is prepared and never approved
    const again = async () => {
      const x = await d5.approvedSheet(['1000000'])
      expect((await d5.payout(x.deal, '1')).json()).toMatchObject({ state: 'closing' })
      expect((await d5.returnedIt(x.deal)).statusCode).toBe(200)
      const p = await d5.prepareNow(x.deal)
      expect(p.statusCode, p.body).toBe(200)
      return { deal: x.deal, sheet: p.json().id as string }
    }
    const [settled, held, closing, closed] = [await again(), await again(), await again(), await again()]
    for (const x of [settled, held, closed]) {
      expect((await d5.payout(x.deal, await d5.wireOf(x.deal))).json()).toMatchObject({ state: 'closing' })
      expect((await d5.acceptIt(x.deal)).json()).toMatchObject({ state: 'settled' })
    }
    expect((await d5.sendDocs(closed.deal)).statusCode).toBe(200)
    const shut = await d5.closeDeal(closed.deal)
    expect(shut.statusCode, shut.body).toBe(200)
    expect(await one('SELECT state FROM deal WHERE id = $1', [closed.deal])).toEqual({ state: 'closed' })
    await t.owner.query('UPDATE deal SET retention_hold = true WHERE id = $1', [held.deal])
    const read = async (x: { deal: string; sheet: string }) => ({
      sheet: await one('SELECT payee, account_fields, approved_by, voided_at, amount_minor::text AS amount, redacted_at IS NOT NULL AS blanked FROM release_sheet WHERE id = $1', [x.sheet]),
      account: await one('SELECT holder, account_fields FROM investee_bank_account WHERE deal_id = $1', [x.deal]),
      named: await count('SELECT count(*) AS n FROM disbursement WHERE release_sheet_id = $1', [x.sheet]),
    })
    const all = async () => Promise.all([settled, held, closing, closed].map(read))
    const years = (n: number) => t.owner.query('UPDATE retention_config SET transaction_years = $1', [n])
    const before = await all()
    for (const b of before) expect(b).toMatchObject({ sheet: { payee: 'Seedling Ltd', approved_by: null, voided_at: null, blanked: false }, named: 0 })
    try {
      await years(1)
      await run(new Date())
      expect(await all()).toEqual(before)
      await years(0)
      await run(new Date())
      const after = await all()
      const GONE = { sort_code: 'Removed', account_number: 'Removed' }
      for (const i of [0, 3])
        expect(after[i]).toEqual({
          sheet: { ...before[i]!.sheet, payee: 'Removed', account_fields: GONE, blanked: true },
          account: { holder: 'Removed', account_fields: GONE },
          named: 0,
        })
      // a legal hold keeps them; so does a deal still closing, where the sheet can still be approved and paid on
      expect(after[1]).toEqual(before[1])
      expect(after[2]).toEqual(before[2])
      expect((await run(new Date())).transactionRows).toBe(0)
    } finally {
      await years(10)
    }
  })

  it('TC-KYC-07 / TC-CLS-09 a company account blanked at expiry is never paid into again: a payout brings the cancelled deal back, the lead gives the account again and a reviewer checks it (Codex r2 M7)', async () => {
    const x = await d5.approvedSheet(['1000000'])
    const asked = await inject('POST', `/api/review/deals/${x.deal}/cancel-request`, reviewer, {})
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer2, { money_not_sent: 'Nothing was paid to the company.' })).statusCode).toBe(200)
    // and one whose new account was still waiting for its check when the deal was cancelled
    const y = await d5.approvedSheet(['1000000'])
    const NEW_BANK = { holder: 'Seedling Ltd', account_fields: { sort_code: '11-22-33', account_number: '12345678' } }
    expect((await inject('POST', `/api/deals/${y.deal}/investee-bank`, lead, NEW_BANK)).json()).toEqual({ version: 2 })
    const askedY = await inject('POST', `/api/review/deals/${y.deal}/cancel-request`, reviewer, {})
    expect((await inject('POST', `/api/review/cancel-requests/${askedY.json().id}/confirm`, reviewer2, {})).statusCode).toBe(200)
    try {
      await t.owner.query('UPDATE retention_config SET transaction_years = 0')
      await run(new Date())
    } finally {
      await t.owner.query('UPDATE retention_config SET transaction_years = 10')
    }
    expect(await one('SELECT status, holder, redacted_at IS NOT NULL AS blanked FROM investee_bank_account WHERE deal_id = $1', [x.deal])).toEqual({
      status: 'verified',
      holder: 'Removed',
      blanked: true,
    })
    // the money went all the same: the deal is back in closing, with no account to pay into and none to check
    expect((await d5.payout(x.deal, '100000')).json()).toMatchObject({ state: 'closing' })
    const current = async () => (await inject('GET', `/api/review/deals/${x.deal}/closing-tasks`, reviewer)).json().bank_account.current
    expect(await current()).toBeNull()
    const check = await inject('POST', `/api/review/deals/${x.deal}/investee-bank/1/decide`, reviewer2, { decision: 'verify', note: 'Called them again.' })
    expect(check.json().error).toBe('That account is not waiting for a check. Look again.')
    // the blanked one that was waiting is not checked either: nothing is left of it to check
    expect((await d5.payout(y.deal, '100000')).json()).toMatchObject({ state: 'closing' })
    const checkY = await inject('POST', `/api/review/deals/${y.deal}/investee-bank/2/decide`, reviewer2, { decision: 'verify', note: 'Called them again.' })
    expect(checkY.json().error).toBe('That account is not waiting for a check. Look again.')
    // all of it came back: the release goes again, into an account given again and checked
    expect((await d5.returnedIt(x.deal)).statusCode).toBe(200)
    const given = await inject('POST', `/api/deals/${x.deal}/investee-bank`, lead, NEW_BANK)
    expect(given.json()).toEqual({ version: 2 })
    expect(await current()).toMatchObject({ version: 2, status: 'pending' })
    expect((await t.owner.query('SELECT version, status FROM investee_bank_account WHERE deal_id = $1 ORDER BY version', [x.deal])).rows).toEqual([
      { version: 1, status: 'replaced' },
      { version: 2, status: 'pending' },
    ])
    // and a reviewer checks it: the account the release goes to (Codex r3 m6)
    const checked = await inject('POST', `/api/review/deals/${x.deal}/investee-bank/2/decide`, reviewer2, { decision: 'verify', note: 'Called them again.' })
    expect(checked.statusCode, checked.body).toBe(200)
    expect(await current()).toMatchObject({ version: 2, status: 'verified', holder: 'Seedling Ltd' })
    // the blanked one moves to replaced and nowhere else
    await expect(t.app.query("UPDATE investee_bank_account SET status = 'verified' WHERE deal_id = $1 AND version = 1", [x.deal])).rejects.toThrow(/stays as decided/)
    // nor is the blanked one that was waiting ever decided (the status rule alone would let a waiting account be checked)
    await expect(
      t.app.query(
        "UPDATE investee_bank_account SET status = 'verified', decided_by = $2, decided_at = clock_timestamp(), decision_note = 'Called them again.' WHERE deal_id = $1 AND version = 2",
        [y.deal, reviewer2.id],
      ),
    ).rejects.toThrow(/stays as decided/)
  })

  it('TC-KYC-06 the lead’s list: rows nobody answered go 90 days after the deal ends, an idle or deleted draft’s too; answered rows wait for the deal’s clock; a legal hold keeps them', async () => {
    const rows = (d: string) =>
      t.owner.query<{ name: string }>('SELECT name FROM pipeline_entry WHERE deal_id = $1 ORDER BY name', [d]).then((r) => r.rows.map((x) => x.name))
    const add = async (d: string, text: string) => expect((await inject('POST', `/api/deals/${d}/pipeline`, lead, { text })).statusCode).toBe(200)
    // a live deal: one row answered (invited at that address), one never
    const deal = await liveDeal(lead)
    const email = unique('answered')
    await add(deal, `Ann Answered\t${email}\t10000\tdefault\nNed Never\t${unique('never')}\t10000\tdefault`)
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email, link_id: await defaultLink(deal), allows_reentry: false })).statusCode).toBe(200)
    const u = await person(email, await open(/token=([\w-]+)/.exec((await mailTo(email))[0]!.body)![1]!))
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).toBe('invited')
    // a draft nobody touches, and a draft deleted
    const draftWith = async (name: string) => {
      const id = (await inject('POST', '/api/deals', lead, {})).json().id as string
      await add(id, `${name}\t${unique('draft')}\t10000\tdefault`)
      return id
    }
    const idle = await draftWith('Ida Idle')
    const gone = await draftWith('Dee Deleted')
    expect((await inject('DELETE', `/api/deals/${gone}`, lead)).statusCode).toBe(200)
    const held = await draftWith('Hal Held')
    await t.owner.query('UPDATE deal SET retention_hold = true WHERE id = $1', [held])

    await cancel(deal)
    const ended = (await one<{ at: Date }>('SELECT ended_at AS at FROM deal WHERE id = $1', [deal])).at
    // the deletion is dated by the app's clock, which runs behind the database's here: it comes first
    const deleted = (await one<{ at: Date }>('SELECT deleted_at AS at FROM deal WHERE id = $1', [gone])).at
    const touched = (await one<{ at: Date }>('SELECT updated_at AS at FROM deal WHERE id = $1', [idle])).at
    await run(at(deleted, 0, 89))
    expect(await rows(gone)).toEqual(['Dee Deleted'])
    await run(at(deleted, 0, 91))
    expect(await rows(gone)).toEqual([])
    await run(at(ended, 0, 89))
    expect(await rows(deal)).toEqual(['Ann Answered', 'Ned Never'])
    expect((await run(at(ended, 0, 91))).unansweredRows).toBeGreaterThanOrEqual(1)
    expect(await rows(deal)).toEqual(['Ann Answered'])
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'retention.unanswered_rows_removed' AND entity_id = $1", [deal])).toBe(1)
    // the idle draft: twelve months without a change, then ninety days
    await run(at(touched, 1, 89))
    expect(await rows(idle)).toEqual(['Ida Idle'])
    await run(at(touched, 1, 91))
    expect(await rows(idle)).toEqual([])
    expect(await rows(held)).toEqual(['Hal Held'])
    // the answered row goes with the deal's clock (Ann's own account held, so her person clock does not do it)
    await t.owner.query('UPDATE user_account SET retention_hold = true WHERE id = $1', [u.id])
    await run(at(ended, 5, -1))
    expect(await rows(deal)).toEqual(['Ann Answered'])
    await run(at(ended, 5, 1))
    expect(await rows(deal)).toEqual([])
    await t.owner.query('UPDATE user_account SET retention_hold = false WHERE id = $1', [u.id])
    await t.owner.query('UPDATE deal SET retention_hold = false WHERE id = $1', [held])
  })

  it('TC-KYC-06 the list’s two periods are the operator’s settings: a shorter one applies at the next run, leaving them out keeps them', async () => {
    const set = (body: Record<string, number>) => inject('PUT', '/api/retention-config', admin, body)
    const now = async () => (await inject('GET', '/api/retention-config', admin)).json()
    const before = await now()
    expect(before).toMatchObject({ unanswered_days: 90, draft_idle_months: 12 })
    const periods = { relationship_years: before.relationship_years, idle_months: before.idle_months, kyc_valid_years: before.kyc_valid_years }
    expect((await set({ ...periods, unanswered_days: -1 })).statusCode).toBe(400)
    expect((await set({ ...periods, draft_idle_months: 0 })).statusCode).toBe(400)
    expect((await inject('PUT', '/api/retention-config', reviewer, { ...periods, unanswered_days: 0 })).statusCode).toBe(403)
    const deal = await liveDeal(lead)
    await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Sid Short\t${unique('short')}\t10000\tdefault` })
    await cancel(deal)
    const ended = (await one<{ at: Date }>('SELECT ended_at AS at FROM deal WHERE id = $1', [deal])).at
    try {
      expect((await set({ ...periods, unanswered_days: 10, draft_idle_months: 6 })).statusCode).toBe(200)
      expect(await now()).toMatchObject({ unanswered_days: 10, draft_idle_months: 6 })
      expect((await set(periods)).statusCode).toBe(200)
      expect(await now()).toMatchObject({ unanswered_days: 10, draft_idle_months: 6 })
      await run(at(ended, 0, 11))
      expect(await count('SELECT count(*) AS n FROM pipeline_entry WHERE deal_id = $1', [deal])).toBe(0)
    } finally {
      expect((await set({ ...periods, unanswered_days: 90, draft_idle_months: 12 })).statusCode).toBe(200)
    }
  })

  it('TC-KYC-07 a person at the end of retention: what they did in deals goes or is blanked, amounts stay; their address leaves the lead’s list and the personal invitation', async () => {
    const deal = await liveDeal(lead)
    const email = unique('kept')
    expect((await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Kim Kept\t${email}\t10000\tdefault` })).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email, link_id: await defaultLink(deal), allows_reentry: false })).statusCode).toBe(200)
    const token = /token=([\w-]+)/.exec((await mailTo(email))[0]!.body)![1]!
    const u = await person(email, await open(token))
    expect((await inject('POST', '/api/invite/accept', u, {})).json().results[0].result).toBe('invited')
    await qualify(u)
    const entity = await newEntity(u)
    await passKyc(entity)
    expect((await commit(u, deal, entity, '1000000')).statusCode).toBe(200)
    const p = await pid(u, deal)
    expect((await sign(u, p)).statusCode).toBe(200)
    await receipt(p)
    expect((await inject('POST', `/api/my/deals/${deal}/message`, u, { body: 'A question for the lead.' })).statusCode).toBe(200)
    expect((await inject('POST', '/api/my/complaints', u, { body: 'My refund is late.' })).statusCode).toBe(200)
    // someone else in the same deal, who stays
    const other = await investor(deal)
    expect((await commit(other.u, deal, other.entity, '1000000')).statusCode).toBe(200)
    const op = await pid(other.u, deal)

    // their identity check is rejected through the real flow: the part ends and the relationship with it; the deal goes on
    expect(await endedAt(u)).toBeNull()
    const caseId = randomUUID()
    await t.owner.query("INSERT INTO kyc_case (id, entity_id, entity_version, provider, status) VALUES ($1, $2, 1, 'manual', 'pending_review')", [caseId, entity])
    expect((await inject('POST', `/api/review/kyc/${caseId}/decide`, reviewer, { decision: 'reject', reason: 'Not satisfied' })).statusCode).toBe(200)
    const ended = (await endedAt(u))!
    expect(ended).not.toBeNull()

    expect((await run(at(ended, 5, -1))).removed).not.toContain(u.id)
    expect(await count('SELECT count(*) AS n FROM participation_event WHERE participation_id = $1', [p])).toBeGreaterThan(0)
    const r = await run(at(ended, 5, 1))
    expect(r.removed).toContain(u.id)
    expect(r.deals).not.toContain(deal)

    for (const table of ['participation_event', 'instruction_ack', 'payment_query', 'withdrawal_request', 'refund_todo_event', 'reconfirm_exclusion'])
      expect(await count(`SELECT count(*) AS n FROM ${table} WHERE participation_id = $1`, [p]), table).toBe(0)
    for (const [table, col] of [['deal_view', 'user_id'], ['deal_message', 'author'], ['complaint', 'user_id'], ['message_recipient', 'user_id'], ['invitee_policy_ack', 'user_id']])
      expect(await count(`SELECT count(*) AS n FROM ${table} WHERE ${col} = $1`, [u.id]), table).toBe(0)
    expect(await one('SELECT signed_name, ip, document FROM signature_record WHERE participation_id = $1', [p])).toEqual({ signed_name: 'Removed', ip: '', document: '' })
    expect(await one('SELECT payer_name, payer_account, amount_minor::text AS amount FROM receipt WHERE participation_id = $1', [p])).toEqual({
      payer_name: 'Removed',
      payer_account: 'Removed',
      amount: '500000',
    })
    // the part itself stays, with its amounts, so the deal's figures still add up
    expect(await one('SELECT outcome, commitment_minor::text AS c FROM participation WHERE id = $1', [p])).toEqual({ outcome: 'rejected_kyc', c: '1000000' })
    expect(await one('SELECT email FROM targeted_invite WHERE consumed_by = $1', [u.id])).toEqual({ email: 'removed@invalid' })
    expect(await count("SELECT count(*) AS n FROM pipeline_entry WHERE deal_id = $1 AND (name = 'Kim Kept' OR lower(email) = lower($2))", [deal, email])).toBe(0)
    expect(await count("SELECT count(*) AS n FROM pipeline_entry WHERE deal_id = $1 AND name = 'Removed'", [deal])).toBe(1)
    // the other investor and the deal are untouched
    expect(await count('SELECT count(*) AS n FROM participation_event WHERE participation_id = $1', [op])).toBeGreaterThan(0)
    expect(await one('SELECT anonymised_at FROM user_account WHERE id = $1', [other.u.id])).toEqual({ anonymised_at: null })
    expect(await one('SELECT records_erased_at FROM deal WHERE id = $1', [deal])).toEqual({ records_erased_at: null })
  })

  it('TC-KYC-07 a person at the end of retention takes nothing of another account with them: an address on their entity that someone else holds keeps that person’s mail, complaint and invitation (Codex 0.4.1 r1 #5)', async () => {
    const deal = await liveDeal(lead)
    const a = await investor(deal)
    const b = await investor(deal)
    expect((await commit(b.u, deal, b.entity, '1000000')).statusCode).toBe(200)
    // A names B as a director, with B's own address typed another way, and a director with no account
    const bAddr = b.u.email.toUpperCase()
    const lone = unique('lone.director')
    // an address B had before, and one a third person is changing to
    const bOld = unique('b.old')
    const c = await person(unique('changing'))
    const cNew = unique('c.new')
    expect((await inject('POST', '/api/account/email', c, { email: cNew, password: PW })).statusCode).toBe(200)
    for (const email of [bAddr, lone, bOld, cNew])
      await t.owner.query(
        "INSERT INTO entity_party (id, entity_id, entity_version, name, email, kind) SELECT gen_random_uuid(), id, current_version, 'Dee Director', $2, 'director' FROM legal_entity WHERE id = $1",
        [a.entity, email],
      )
    // B's mail, complaint and invitation, each found only by B's address or tied to B
    const other = await liveDeal(lead)
    expect((await inject('POST', `/api/deals/${other}/pipeline`, lead, { text: `Bea Kept\t${b.u.email}\t10000\tdefault` })).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${other}/targeted`, lead, { email: b.u.email, link_id: await defaultLink(other), allows_reentry: false })).statusCode).toBe(200)
    expect((await inject('POST', '/api/my/deals/' + deal + '/pass', a.u, {})).statusCode).toBe(200)
    const ended = (await endedAt(a.u))!
    const due = at(ended, 5, 1)
    const queue = async (to: string, user: string | null, status: 'queued' | 'failed') =>
      t.owner.query(
        `INSERT INTO notification_outbox (id, mode, audience, user_id, to_address, subject, status, next_attempt_at, finished_at, key_id, wrapped_key, body_sealed)
         VALUES (gen_random_uuid(), 'sandbox', $3, $2, $1, 'Kept apart', $4, $5, CASE WHEN $4 = 'queued' THEN NULL ELSE $5::timestamptz END,
                 CASE WHEN $4 = 'queued' THEN 'k' END, CASE WHEN $4 = 'queued' THEN '\\x00'::bytea END, CASE WHEN $4 = 'queued' THEN '\\x00'::bytea END)`,
        [to, user, user ? 'urgent' : 'address', status, due],
      )
    await queue(bAddr, b.u.id, 'queued')
    await queue(bAddr, null, 'failed')
    await queue(lone, null, 'failed')
    await t.owner.query('INSERT INTO user_email_history (user_id, email) VALUES ($1, $2)', [b.u.id, bOld])
    await queue(bOld, null, 'failed')
    // tied to B, at an address only A's entity names: B's all the same
    await queue(lone, b.u.id, 'failed')
    await t.owner.query("INSERT INTO sandbox_outbox (id, to_address, subject, body, created_at) VALUES (gen_random_uuid(), $1, 's', 'b', $2), (gen_random_uuid(), $3, 's', 'b', $2), (gen_random_uuid(), $4, 's', 'b', $2), (gen_random_uuid(), $5, 's', 'b', $2)", [
      bAddr,
      due,
      lone,
      cNew,
      bOld,
    ])
    // a lead's message to someone else, with B's address to reply to
    await t.owner.query("INSERT INTO sandbox_outbox (id, to_address, reply_to, subject, body, created_at) VALUES (gen_random_uuid(), 'someone.else@example.test', $1, 's', 'b', $2)", [bAddr, due])
    await t.owner.query(
      "INSERT INTO complaint (id, channel, from_address, body, received_at, recorded_by) VALUES (gen_random_uuid(), 'email', $1, 'Kept complaint', $2, $3)",
      [bAddr, due, admin.id],
    )
    const bRows = async () => ({
      queue: await count("SELECT count(*) AS n FROM notification_outbox WHERE lower(to_address) = lower($1) AND subject = 'Kept apart'", [b.u.email]),
      sandbox: await count("SELECT count(*) AS n FROM sandbox_outbox WHERE lower(to_address) = lower($1) AND created_at = $2", [b.u.email, due]),
      complaint: await count("SELECT count(*) AS n FROM complaint WHERE lower(from_address) = lower($1)", [b.u.email]),
      invite: await count('SELECT count(*) AS n FROM targeted_invite WHERE deal_id = $1 AND lower(email) = lower($2)', [other, b.u.email]),
      list: await count("SELECT count(*) AS n FROM pipeline_entry WHERE deal_id = $1 AND name = 'Bea Kept' AND lower(email) = lower($2)", [other, b.u.email]),
    })
    const kept = async () => ({
      ...(await bRows()),
      old: await count('SELECT count(*) AS n FROM notification_outbox WHERE to_address = $1', [bOld]),
      oldSandbox: await count('SELECT count(*) AS n FROM sandbox_outbox WHERE to_address = $1 AND created_at = $2', [bOld, due]),
      tied: await count('SELECT count(*) AS n FROM notification_outbox WHERE to_address = $1 AND user_id = $2', [lone, b.u.id]),
      replyTo: await count('SELECT count(*) AS n FROM sandbox_outbox WHERE lower(reply_to) = lower($1) AND created_at = $2', [b.u.email, due]),
      changing: await count('SELECT count(*) AS n FROM sandbox_outbox WHERE to_address = $1 AND created_at = $2', [cNew, due]),
    })
    const before = await kept()
    expect(before).toEqual({ queue: 2, sandbox: 1, complaint: 1, invite: 1, list: 1, old: 1, oldSandbox: 1, tied: 1, replyTo: 1, changing: 1 })

    const r = await run(due)
    expect(r.removed).toContain(a.u.id)
    expect(r.removed).not.toContain(b.u.id)
    expect(await kept()).toEqual(before)
    // an address no one else holds still goes with the person who named it
    expect(await count('SELECT count(*) AS n FROM notification_outbox WHERE lower(to_address) = lower($1) AND user_id IS NULL', [lone])).toBe(0)
    expect(await count('SELECT count(*) AS n FROM sandbox_outbox WHERE lower(to_address) = lower($1)', [lone])).toBe(0)
  })

  it('TC-KYC-07 the deal’s clock: five years after a cancellation or a rejection, contacts and recipients with no account, the investee’s files, messages and the lead’s list go; a legal hold stops it; a live deal is untouched', async () => {
    const deal = await liveDeal(lead)
    const live = await liveDeal(lead)
    const x = await investor(deal)
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const inv = (await one<{ id: string }>('SELECT id FROM deal_invitation WHERE deal_id = $1 AND user_id = $2', [deal, x.u.id])).id
    const w = await inject('POST', `/api/deals/${deal}/mail`, lead, { subject: 'Founders call', body: 'Friday at ten.', to: { invitation_id: inv } })
    expect(w.statusCode, w.body).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/mail/${w.json().id}/send`, lead, { content_sha256: w.json().content_sha256 })).statusCode).toBe(200)
    const investee = (await one<{ id: string }>('SELECT id FROM investee WHERE deal_id = $1', [deal])).id
    await t.owner.query(
      "INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key) VALUES ($1, 'investee_verification', $2, 'id', 'passport.pdf', 'application/pdf', 'x', 1, 'clean', $3, 'k1', '\\x00')",
      [randomUUID(), investee, `inv-${investee}`],
    )
    expect((await inject('POST', `/api/deals/${deal}/pipeline`, lead, { text: `Nora Never\t${unique('never')}\t10000\tdefault` })).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${deal}/targeted`, lead, { email: unique('never'), link_id: await defaultLink(deal), allows_reentry: false })).statusCode).toBe(200)
    // §5.6 "邀请全部结束": choosing not to invest ends it; a new invitation opens it again; choosing not to invest while
    // invited to another running deal ends nothing; someone who never answers ends with the deal
    const join = async (u: Client, d: string) =>
      expect((await inject('POST', '/api/invite/accept', u, {}, await open(tokenOf(await urlOf(d, await defaultLink(d)))))).json().results[0].result).toBe('invited')
    const y = await investor(live)
    expect((await inject('POST', `/api/my/deals/${live}/pass`, y.u, {})).statusCode).toBe(200)
    expect(await endedAt(y.u)).not.toBeNull()
    await join(y.u, deal)
    expect(await endedAt(y.u)).toBeNull()
    const v = await investor(live)
    await join(v.u, deal)
    expect((await inject('POST', `/api/my/deals/${live}/pass`, v.u, {})).statusCode).toBe(200)
    expect(await endedAt(v.u)).toBeNull()
    const z = await investor(deal)
    // a link turned off ends the invitations bound to it
    const made = await inject('POST', `/api/deals/${live}/links`, lead, { kind: 'open', label: 'Angels', carry_bps: 1500, fee: { kind: 'none' }, reason: 'Early backers', confirm: true })
    expect(made.statusCode, made.body).toBe(200)
    const off = await investor(live, { link: made.json().id })
    expect(await endedAt(off.u)).toBeNull()
    expect((await inject('POST', `/api/deals/${live}/links/${made.json().id}/disable`, lead, {})).statusCode).toBe(200)
    expect(await endedAt(off.u)).not.toBeNull()

    await cancel(deal)
    for (const u of [y.u, v.u, z.u]) expect(await endedAt(u)).not.toBeNull()
    const ended = (await one<{ at: Date | null }>('SELECT ended_at AS at FROM deal WHERE id = $1', [deal])).at!
    expect(ended).not.toBeNull()
    // a deal the reviewer rejects ends too
    const ent = await newEntity(lead)
    const rejected = (await inject('POST', '/api/deals', lead, {})).json().id as string
    expect((await inject('PUT', `/api/deals/${rejected}/draft`, lead, draftFor(ent))).statusCode).toBe(200)
    await t.owner.query(
      "INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key, uploaded_by) SELECT $1, 'deal_shared', d.id, 'legal', 'a.pdf', 'application/pdf', 'x', 1, 'clean', 'k', 'k1', '\\x00', d.lead_user FROM deal d WHERE d.id = $2",
      [randomUUID(), rejected],
    )
    expect((await inject('POST', `/api/deals/${rejected}/submit`, lead, {})).statusCode).toBe(200)
    const no = await inject('POST', `/api/review/deals/${rejected}/reject`, reviewer, { reason: 'Out of scope.', reviewed_sha256: await latestSha(rejected) })
    expect(no.statusCode, no.body).toBe(200)
    expect((await one<{ at: Date | null }>('SELECT ended_at AS at FROM deal WHERE id = $1', [rejected])).at).not.toBeNull()

    const people = async (d: string) =>
      JSON.stringify(
        (
          await t.owner.query<{ fields: unknown }>(
            'SELECT fields FROM person_version WHERE id IN (SELECT contact_version FROM investee WHERE deal_id = $1 UNION SELECT person_version FROM carry_recipient WHERE deal_id = $1)',
            [d],
          )
        ).rows.map((r) => r.fields),
      )
    expect(await people(deal)).toMatch(/Sam Founder/)
    expect((await run(at(ended, 5, -1))).deals).not.toContain(deal)
    await t.owner.query('UPDATE deal SET retention_hold = true WHERE id = $1', [deal])
    expect((await run(at(ended, 5, 1))).deals).not.toContain(deal)
    expect(await people(deal)).toMatch(/Sam Founder/)
    await t.owner.query('UPDATE deal SET retention_hold = false WHERE id = $1', [deal])
    const r = await run(at(ended, 5, 1))
    expect(r.deals).toContain(deal)
    expect(r.deals).not.toContain(live)
    // the rejection was dated by the app's clock, a week before: an earlier run already took it
    expect(await one('SELECT records_erased_at IS NOT NULL AS done FROM deal WHERE id = $1', [rejected])).toEqual({ done: true })

    for (const d of [deal, rejected]) {
      expect(await people(d)).not.toMatch(/Sam Founder|Cara|example\.test/)
      const draft = (await one<{ draft: { company: Record<string, unknown>; economics: { recipients: Record<string, unknown>[] } } }>('SELECT draft FROM deal WHERE id = $1', [d])).draft
      expect(draft.company).not.toHaveProperty('contact_name')
      expect(draft.company).not.toHaveProperty('contact_email')
      expect(draft.company.legal_name).toBe('Seedling Ltd')
      expect(draft.economics.recipients[0]).toEqual({ kind: 'person', share_bps: 10000 })
    }
    expect(await people(live)).toMatch(/Sam Founder/)
    expect(await one('SELECT subject, body, erased_at IS NOT NULL AS erased FROM message WHERE deal_id = $1', [deal])).toEqual({ subject: null, body: null, erased: true })
    expect(await count("SELECT count(*) AS n FROM stored_file WHERE scope = 'investee_verification' AND owner_id = $1", [investee])).toBe(0)
    expect(await count("SELECT count(*) AS n FROM pipeline_entry WHERE deal_id = $1 AND name <> 'Removed'", [deal])).toBe(0)
    expect(await count("SELECT count(*) AS n FROM targeted_invite WHERE deal_id = $1 AND email <> 'removed@invalid'", [deal])).toBe(0)
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'retention.deal_records_removed' AND entity_id = $1", [deal])).toBe(1)
    // done once: a later run leaves it alone
    expect((await run(at(ended, 6))).deals).not.toContain(deal)
  })

  it('TC-KYC-07 the transaction period is the operator’s setting (0 to 10 years): a shorter one applies at the next run; a change that leaves it out keeps it, zero included', async () => {
    const deal = await liveDeal(lead)
    const a = await investor(deal)
    const cm = await commit(a.u, deal, a.entity, '1000000')
    expect(cm.statusCode, cm.body).toBe(200)
    const pa = await pid(a.u, deal)
    await receipt(pa, 'Sam Short')
    const set = (body: Record<string, number>) => inject('PUT', '/api/retention-config', admin, body)
    const now = async () => (await inject('GET', '/api/retention-config', admin)).json()
    const before = await now()
    // the other periods stay as they are, so the run below removes nobody the later tests use
    const periods = { relationship_years: before.relationship_years, idle_months: before.idle_months, kyc_valid_years: before.kyc_valid_years }
    expect(before.transaction_years).toBe(10)
    expect((await set({ ...before, transaction_years: 11 })).statusCode).toBe(400)
    expect((await inject('PUT', '/api/retention-config', reviewer, { ...before, transaction_years: 0 })).statusCode).toBe(403)
    try {
      expect((await set({ ...periods, transaction_years: 0 })).statusCode).toBe(200)
      expect(await now()).toMatchObject({ ...periods, transaction_years: 0 })
      expect((await set(periods)).statusCode).toBe(200)
      expect((await now()).transaction_years).toBe(0)
      expect(await count(
          "SELECT count(*) AS n FROM audit a JOIN audit_detail d ON d.audit_seq = a.seq WHERE a.action = $1 AND d.detail = '{\"transaction_years\":0}'",
          [`retention.config_changed.${periods.relationship_years}.${periods.idle_months}.${periods.kyc_valid_years}`],
        )).toBe(1)
      // open work stays whatever its age: a withdrawal not decided, money nobody has placed
      const w = await inject('POST', `/api/deals/${deal}/participations/${pa}/withdrawal`, lead, { consent_confirmed: true, evidence: 'Email from the investor' })
      expect(w.statusCode, w.body).toBe(200)
      const un = await inject('POST', '/api/review/unallocated', reviewer, {
        currency: 'GBP',
        amount_minor: '5000',
        received_on: new Date().toISOString().slice(0, 10),
        payer_name: 'Olive Open',
        payer_account: '11112222',
      })
      expect(un.statusCode, un.body).toBe(200)
      // zero: payer details go at the next run, here a day after the receipt was recorded
      await run(at(new Date(), 0, 1))
      expect(await one('SELECT payer_name FROM receipt WHERE participation_id = $1', [pa])).toEqual({ payer_name: 'Removed' })
      expect(await count("SELECT count(*) AS n FROM withdrawal_request WHERE participation_id = $1 AND decision IS NULL", [pa])).toBe(1)
      expect(await one("SELECT payer_name FROM unallocated_receipt WHERE payer_name = 'Olive Open'", [])).toEqual({ payer_name: 'Olive Open' })
      // once placed it goes at the next run, and says when (Codex r2 M8)
      await t.owner.query("UPDATE unallocated_receipt SET outcome = 'allocated', decided_by = $2, decided_at = now() WHERE id = $1", [un.json().id, reviewer.id])
      await run(at(new Date(), 0, 1))
      expect(await one('SELECT payer_name, redacted_at IS NOT NULL AS marked FROM unallocated_receipt WHERE id = $1', [un.json().id])).toEqual({
        payer_name: 'Removed',
        marked: true,
      })
    } finally {
      expect((await set(before)).statusCode).toBe(200)
    }
  })

  it('TC-KYC-07 transaction records: a receipt 11 years old loses its payer while the relationship and the account go on; identity checks and files stay; a legal hold keeps it', async () => {
    const deal = await liveDeal(lead)
    const a = await investor(deal)
    const b = await investor(deal)
    for (const x of [a, b]) expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const pa = await pid(a.u, deal)
    const pb = await pid(b.u, deal)
    await receipt(pa, 'Pat Payer')
    await receipt(pb, 'Pat Payer')
    // and a refund recorded from it: a finished refund, blanked and marked by the job (Codex r2 M8)
    const refunded = await inject('POST', `/api/review/participations/${pa}/refund-records`, reviewer, { submission_id: randomUUID(), actual_minor: '1000', sent_on: '2026-11-11' })
    expect(refunded.statusCode, refunded.body).toBe(200)
    // recorded with no approval: checked with a note naming the payer, which goes with them (Codex r5 T1)
    expect((await inject('POST', `/api/review/refunds/${refunded.json().id}/check`, reviewer2, { note: 'Pat Payer confirmed it' })).statusCode).toBe(200)
    // and an approved refund that went to another account (a fixture: the route's own test is TC-OPS-05, Codex r4 S1), recorded
    // on the refund already there (Codex r5 T5)
    const elsewhere = randomUUID()
    await t.owner.query(
      `INSERT INTO refund_payment (id, participation_id, state, reason, currency, amount_minor, source_name, source_account, dest_name, dest_account, differs_from_source,
                                   prepared_by, prepared_at, approved_by, approved_at)
       VALUES ($1, $2, 'approved', 'overpaid', 'GBP', 1000, 'Pat Payer', '12345678', 'Pat Payer', '12345678', false, $3, now(), $4, now())`,
      [elsewhere, pa, reviewer.id, reviewer2.id],
    )
    await t.owner.query(
      `UPDATE refund_payment SET state = 'recorded', actual_minor = 1000, recorded_by = $2, recorded_at = now(), sent_on = '2026-11-11',
              sent_to_name = 'Sam Elsewhere', sent_to_account = '99998888', sent_to_evidence = 'Letter from Sam Elsewhere' WHERE id = $1`,
      [elsewhere, reviewer.id],
    )
    await t.owner.query(
      "INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key, uploaded_by) VALUES ($1, 'entity_kyc', $2, 'id', 'passport.pdf', 'application/pdf', 'x', 1, 'clean', $3, 'k1', '\\x00', $4)",
      [randomUUID(), a.entity, `kyc-${a.entity}`, a.u.id],
    )
    await t.owner.query('UPDATE user_account SET retention_hold = true WHERE id = $1', [b.u.id])
    const payer = async (p: string) => one('SELECT payer_name, amount_minor::text AS amount FROM receipt WHERE participation_id = $1', [p])

    // nine years on: kept; and the account, idle for years, stays while the part is still running
    await run(new Date('2035-11-11T00:00:00Z'))
    expect(await payer(pa)).toEqual({ payer_name: 'Pat Payer', amount: '500000' })
    const r = await run(new Date('2037-11-11T00:00:00Z'))
    expect(r.transactionRows).toBeGreaterThan(0)
    expect(r.removed).not.toContain(a.u.id)
    expect(await payer(pa)).toEqual({ payer_name: 'Removed', amount: '500000' })
    expect(await payer(pb)).toEqual({ payer_name: 'Pat Payer', amount: '500000' })
    expect(await one('SELECT source_name, actual_minor::text AS amount, check_note, redacted_at IS NOT NULL AS marked FROM refund_payment WHERE id = $1', [refunded.json().id])).toEqual({
      source_name: 'Removed',
      amount: '1000',
      check_note: 'Removed',
      marked: true,
    })
    expect(await one('SELECT sent_to_name, sent_to_account, sent_to_evidence, redacted_at IS NOT NULL AS marked FROM refund_payment WHERE id = $1', [elsewhere])).toEqual({
      sent_to_name: 'Removed',
      sent_to_account: 'Removed',
      sent_to_evidence: 'Removed',
      marked: true,
    })
    // CDD records are on the person's clock, not this one
    expect(await one('SELECT anonymised_at FROM user_account WHERE id = $1', [a.u.id])).toEqual({ anonymised_at: null })
    expect(await count('SELECT count(*) AS n FROM kyc_case WHERE entity_id = $1', [a.entity])).toBe(1)
    expect(await count("SELECT count(*) AS n FROM stored_file WHERE scope = 'entity_kyc' AND owner_id = $1", [a.entity])).toBe(1)
    expect(await count("SELECT count(*) AS n FROM legal_entity_version WHERE entity_id = $1 AND fields <> '{}'", [a.entity])).toBeGreaterThan(0)
    expect(await count('SELECT count(*) AS n FROM participation_event WHERE participation_id = $1', [pa])).toBe(0)
    expect(await count('SELECT count(*) AS n FROM participation_event WHERE participation_id = $1', [pb])).toBeGreaterThan(0)
  }, OVER_THE_WHOLE_DATABASE)

  it('TC-KYC-07 a blanked payer account is no account to refund to: money still due back needs the account typed, with evidence (plan R28 (3))', async () => {
    // the runs above, years ahead, removed the shared lead
    const leader = await person(unique('retention-refund-lead'))
    const deal = await liveDeal(leader)
    const a = await investor(deal, { leader })
    expect((await commit(a.u, deal, a.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(a.u, deal)
    const paid = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: '5000000',
      received_on: '2026-11-10',
      payer_name: 'Pat Payer',
      payer_account: '12345678',
    })
    expect(paid.statusCode, paid.body).toBe(200)
    await run(new Date('2037-11-11T00:00:00Z'))
    expect(await one('SELECT DISTINCT payer_account FROM receipt WHERE participation_id = $1', [p])).toEqual({ payer_account: 'Removed' })
    const known = (await inject('GET', '/api/review/refunds', reviewer)).json().rows.find((r: { participation_id: string }) => r.participation_id === p)
    expect(known.payer_account_known).toBe(false)
    const ask = (extra: object) => inject('POST', `/api/review/participations/${p}/refunds`, reviewer, { amount_minor: '1000', ...extra })
    expect((await ask({})).json().error).toMatch(/not known: type the account/)
    expect((await ask({ dest_name: 'Pat Payer', dest_account: '12345678' })).json().error).toMatch(/evidence/)
    const typed = await ask({ dest_name: 'Pat Payer', dest_account: '12345678', evidence: 'Bank letter naming the account' })
    expect(typed.statusCode, typed.body).toBe(200)
    expect(typed.json().differs_from_source).toBe(true)
  })

  it('TC-KYC-07 a person removed while a refund of theirs is out and money moved off them is still open: their details go now, and what is written later goes on the transaction clock (Codex r3 R5)', async () => {
    // the runs above, years ahead, removed the shared lead
    const leader = await person(unique('retention-r5-lead'))
    const deal = await liveDeal(leader)
    const x = await investor(deal, { leader })
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    await receipt(p)
    const rc = (await one<{ id: string }>('SELECT id FROM receipt WHERE participation_id = $1', [p])).id
    const asked = await inject('POST', `/api/deals/${deal}/cancel-request`, leader, {})
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer, {})).statusCode).toBe(200)
    const prep = await inject('POST', `/api/review/participations/${p}/refunds`, reviewer, { amount_minor: '400000' })
    expect(prep.statusCode, prep.body).toBe(200)
    const refund = prep.json().id as string
    for (const step of ['approve', 'sent']) expect((await inject('POST', `/api/review/refunds/${refund}/${step}`, reviewer2, {})).statusCode, step).toBe(200)
    // money moved back off their receipt, not yet placed or returned (a fixture: the route's own tests are in TC-OPS-03)
    const un = randomUUID()
    await t.owner.query(
      "INSERT INTO unallocated_receipt (id, currency, amount_minor, received_on, payer_name, payer_account, from_receipt, owner, entered_by) VALUES ($1, 'GBP', 1000, '2026-11-10', 'Kim Kept', '12345678', $2, $3, $3)",
      [un, rc, reviewer.id],
    )
    const ended = (await endedAt(x.u))!
    expect(ended).not.toBeNull()
    expect((await run(at(ended, 5, 1))).removed).toContain(x.u.id)
    const refundRow = () => one('SELECT state, source_name, recall_evidence, redacted_at IS NOT NULL AS marked FROM refund_payment WHERE id = $1', [refund])
    const unRow = () => one('SELECT payer_name, return_basis, redacted_at IS NOT NULL AS marked FROM unallocated_receipt WHERE id = $1', [un])
    // details gone at once; only the finished receipt is marked, the open rows stay for the transaction clock
    expect(await one('SELECT payer_name, redacted_at IS NOT NULL AS marked FROM receipt WHERE id = $1', [rc])).toEqual({ payer_name: 'Removed', marked: true })
    expect(await refundRow()).toEqual({ state: 'sent', source_name: 'Removed', recall_evidence: null, marked: false })
    expect(await unRow()).toEqual({ payer_name: 'Removed', return_basis: null, marked: false })
    // the work goes on, and its words name the person again
    const back = await inject('POST', `/api/review/refunds/${refund}/cancel`, reviewer2, { recall_evidence: 'Recall confirmed for Kim Kept' })
    expect(back.statusCode, back.body).toBe(200)
    await t.owner.query(
      "UPDATE unallocated_receipt SET outcome = 'returned', decided_by = $2, decided_at = now(), return_requested_by = $2, return_requested_at = now(), return_basis = 'Sent back to Kim Kept', returned_approved_by = $3 WHERE id = $1",
      [un, reviewer.id, reviewer2.id],
    )
    // kept until the transaction period, then blanked and marked like any other
    await run(at(new Date(), 9))
    expect(await refundRow()).toEqual({ state: 'cancelled', source_name: 'Removed', recall_evidence: 'Recall confirmed for Kim Kept', marked: false })
    expect(await unRow()).toEqual({ payer_name: 'Removed', return_basis: 'Sent back to Kim Kept', marked: false })
    await run(at(new Date(), 10, 1))
    expect(await refundRow()).toEqual({ state: 'cancelled', source_name: 'Removed', recall_evidence: 'Removed', marked: true })
    expect(await unRow()).toEqual({ payer_name: 'Removed', return_basis: 'Removed', marked: true })
  })

  it('TC-KYC-07 / TC-OPS-04 a refund out when its person is removed is recorded as prepared without counting the blanked account as another one, also when the form gives back the approved values; a refund still to check stays open work and its note goes on the transaction clock (Codex r5 T1, T4, Codex r6 U6)', async () => {
    // the runs above, years ahead, removed the shared lead
    const leader = await person(unique('retention-t4-lead'))
    const deal = await liveDeal(leader)
    const x = await investor(deal, { leader })
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    await receipt(p)
    // Codex r6 U6: a second person, whose refund is recorded with the approved (blanked) values given back
    const z = await investor(deal, { leader })
    expect((await commit(z.u, deal, z.entity, '1000000')).statusCode).toBe(200)
    const pz = await pid(z.u, deal)
    await receipt(pz)
    const asked = await inject('POST', `/api/deals/${deal}/cancel-request`, leader, {})
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer, {})).statusCode).toBe(200)
    // a refund recorded with no approval, not yet checked; and one approved and sent
    const unchecked = await inject('POST', `/api/review/participations/${p}/refund-records`, reviewer, { submission_id: randomUUID(), actual_minor: '1000', sent_on: '2026-11-11' })
    expect(unchecked.json().exceptions).toEqual(['no_approval'])
    // and one already checked, with a note naming them
    const checked = await inject('POST', `/api/review/participations/${p}/refund-records`, reviewer, { submission_id: randomUUID(), actual_minor: '1000', sent_on: '2026-11-11' })
    expect((await inject('POST', `/api/review/refunds/${checked.json().id}/check`, reviewer2, { note: 'Checked with Kim Kept' })).statusCode).toBe(200)
    const prep = await inject('POST', `/api/review/participations/${p}/refunds`, reviewer, { amount_minor: '400000' })
    expect(prep.statusCode, prep.body).toBe(200)
    const refund = prep.json().id as string
    for (const step of ['approve', 'sent']) expect((await inject('POST', `/api/review/refunds/${refund}/${step}`, reviewer2, {})).statusCode, step).toBe(200)
    const prepZ = await inject('POST', `/api/review/participations/${pz}/refunds`, reviewer, { amount_minor: '400000' })
    expect(prepZ.statusCode, prepZ.body).toBe(200)
    const refundZ = prepZ.json().id as string
    for (const step of ['approve', 'sent']) expect((await inject('POST', `/api/review/refunds/${refundZ}/${step}`, reviewer2, {})).statusCode, step).toBe(200)
    const ended = (await endedAt(x.u))!
    expect((await run(at(ended, 5, 1))).removed).toEqual(expect.arrayContaining([x.u.id, z.u.id]))
    const checkRow = () => one('SELECT source_name, check_note, redacted_at IS NOT NULL AS marked FROM refund_payment WHERE id = $1', [unchecked.json().id])
    // still to check: its details go now, but it is open work, not marked; the checked one is finished: blanked and marked
    expect(await checkRow()).toEqual({ source_name: 'Removed', check_note: null, marked: false })
    expect(await one('SELECT check_note, redacted_at IS NOT NULL AS marked FROM refund_payment WHERE id = $1', [checked.json().id])).toEqual({ check_note: 'Removed', marked: true })
    expect(await one('SELECT dest_account FROM refund_payment WHERE id = $1', [refund])).toEqual({ dest_account: 'Removed' })
    // T4: recorded as prepared, it went where it was approved to: nothing kept beside it, nothing to check
    const rec = await inject('POST', `/api/review/participations/${p}/refund-records`, reviewer, {
      submission_id: randomUUID(),
      refund_id: refund,
      actual_minor: '400000',
      sent_on: '2026-11-12',
    })
    expect(rec.statusCode, rec.body).toBe(200)
    expect(rec.json().exceptions).toEqual([])
    expect(await one('SELECT sent_to_name, sent_to_account, sent_to_evidence FROM refund_payment WHERE id = $1', [refund])).toEqual({
      sent_to_name: null,
      sent_to_account: null,
      sent_to_evidence: null,
    })
    // Codex r6 U6: the form gives back the approved name and account, both blanked: still recorded as prepared
    const approvedZ = await one('SELECT dest_name, dest_account FROM refund_payment WHERE id = $1', [refundZ])
    expect(approvedZ).toEqual({ dest_name: 'Removed', dest_account: 'Removed' })
    const recZ = await inject('POST', `/api/review/participations/${pz}/refund-records`, reviewer, {
      submission_id: randomUUID(),
      refund_id: refundZ,
      actual_minor: '400000',
      sent_on: '2026-11-12',
      dest_name: approvedZ.dest_name,
      dest_account: approvedZ.dest_account,
    })
    expect(recZ.statusCode, recZ.body).toBe(200)
    expect(recZ.json().exceptions).toEqual([])
    expect(await one('SELECT sent_to_name, sent_to_account, sent_to_evidence FROM refund_payment WHERE id = $1', [refundZ])).toEqual({
      sent_to_name: null,
      sent_to_account: null,
      sent_to_evidence: null,
    })
    // past the transaction period it is still open work; checked later with a note naming them, it is blanked at the next run
    await run(at(new Date(), 10, 1))
    expect(await checkRow()).toEqual({ source_name: 'Removed', check_note: null, marked: false })
    expect((await inject('POST', `/api/review/refunds/${unchecked.json().id}/check`, reviewer2, { note: 'Kim Kept confirmed it' })).statusCode).toBe(200)
    await run(at(new Date(), 9))
    expect(await checkRow()).toEqual({ source_name: 'Removed', check_note: 'Kim Kept confirmed it', marked: false })
    await run(at(new Date(), 10, 1))
    expect(await checkRow()).toEqual({ source_name: 'Removed', check_note: 'Removed', marked: true })
  })

  it('TC-KYC-07 / TC-OPS-04 an older recorded refund that names nobody (a direct write before Codex r7 V1) is blanked on the transaction clock when nothing is left to check; with something to check it stays open work (Codex r8 W3)', async () => {
    // the runs above, years ahead, removed the shared lead
    const leader = await person(unique('retention-w3-lead'))
    const deal = await liveDeal(leader)
    // still taking part, so only the transaction clock acts on its refunds, not the person's removal
    const x = await investor(deal, { leader })
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    const due = (await one<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [p])).d
    const paid = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: String(BigInt(due) + 2000n),
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(paid.statusCode, paid.body).toBe(200)
    const refund = async (exceptions: string) => {
      const prep = await inject('POST', `/api/review/participations/${p}/refunds`, reviewer, { amount_minor: '1000' })
      expect(prep.statusCode, prep.body).toBe(200)
      const id = prep.json().id as string
      expect((await inject('POST', `/api/review/refunds/${id}/approve`, reviewer2, {})).statusCode).toBe(200)
      // recorded before the rule, naming nobody: only a direct write makes one now
      const old = await t.owner.connect()
      try {
        await old.query('BEGIN')
        await old.query('ALTER TABLE refund_payment DISABLE TRIGGER refund_check_once')
        await old.query(
          "UPDATE refund_payment SET state = 'recorded', actual_minor = 1000, recorded_at = now(), sent_on = '2026-11-11', exceptions = $2 WHERE id = $1",
          [id, exceptions],
        )
        await old.query('ALTER TABLE refund_payment ENABLE TRIGGER refund_check_once')
        await old.query('COMMIT')
      } finally {
        await old.query('ROLLBACK').catch(() => undefined)
        old.release()
      }
      return id
    }
    const clean = await refund('{}')
    const toCheck = await refund('{amount_differs}')
    const rowOf = (id: string) => one('SELECT recorded_by, source_name, dest_account, redacted_at IS NOT NULL AS marked FROM refund_payment WHERE id = $1', [id])
    expect(await rowOf(clean)).toEqual({ recorded_by: null, source_name: 'Fay Fictional', dest_account: '12345678', marked: false })
    await run(at(new Date(), 10, 1))
    // nothing to check: its accounts go and it is marked, though it names nobody (the database lets the job write it)
    expect(await rowOf(clean)).toEqual({ recorded_by: null, source_name: 'Removed', dest_account: 'Removed', marked: true })
    // something to check: open work, kept; nobody checks it (TC-OPS-04)
    expect(await rowOf(toCheck)).toEqual({ recorded_by: null, source_name: 'Fay Fictional', dest_account: '12345678', marked: false })
  })

  it('TC-KYC-07 why a receipt was reversed goes with the payer: at a person’s removal, and on the transaction clock when it was reversed after the receipt was blanked, dated by the database (Codex r4 S4, Codex r5 T3)', async () => {
    // the runs above, years ahead, removed the shared lead
    const leader = await person(unique('retention-s4-lead'))
    const deal = await liveDeal(leader)
    const x = await investor(deal, { leader })
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    await receipt(p)
    await receipt(p)
    await receipt(p)
    const [early, late, direct] = (await t.owner.query<{ id: string }>('SELECT id FROM receipt WHERE participation_id = $1 ORDER BY created_at', [p])).rows.map((r) => r.id)
    const reverse = async (id: string, reason: string) => {
      const r = await inject('POST', `/api/review/receipts/${id}/reverse`, reviewer, { reason })
      expect(r.statusCode, r.body).toBe(200)
    }
    await reverse(early!, 'Kim Kept’s bank recalled it')
    const asked = await inject('POST', `/api/deals/${deal}/cancel-request`, leader, {})
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer, {})).statusCode).toBe(200)
    const ended = (await endedAt(x.u))!
    expect((await run(at(ended, 5, 1))).removed).toContain(x.u.id)
    const row = (id: string) => one('SELECT payer_name, reverse_reason, reversed_at IS NOT NULL AS reversed, redacted_at IS NOT NULL AS marked FROM receipt WHERE id = $1', [id])
    expect(await row(early!)).toEqual({ payer_name: 'Removed', reverse_reason: 'Removed', reversed: true, marked: true })
    expect(await row(late!)).toEqual({ payer_name: 'Removed', reverse_reason: null, reversed: false, marked: true })
    // reversed after it was blanked, with words naming the person again
    await reverse(late!, 'Recalled: Kim Kept paid twice')
    // Codex r5 T3: written straight by the app with a time before the blanking, it is still dated when it was recorded
    await t.app.query("UPDATE receipt SET reversed_at = '2020-01-01', reversed_by = $2, reverse_reason = 'Recalled: Kim Kept again' WHERE id = $1", [direct, reviewer.id])
    expect(await one('SELECT reversed_at > redacted_at AS later FROM receipt WHERE id = $1', [direct])).toEqual({ later: true })
    await run(at(new Date(), 9))
    expect(await row(late!)).toEqual({ payer_name: 'Removed', reverse_reason: 'Recalled: Kim Kept paid twice', reversed: true, marked: true })
    await run(at(new Date(), 10, 1))
    expect(await row(late!)).toEqual({ payer_name: 'Removed', reverse_reason: 'Removed', reversed: true, marked: true })
    expect(await row(direct!)).toEqual({ payer_name: 'Removed', reverse_reason: 'Removed', reversed: true, marked: true })
    expect((await run(at(new Date(), 10, 2))).transactionRows).toBe(0)
    // the job overwrites only the reason; the reversal itself stays, for it as for the app
    await expect(tx(t.maintenance, (c) => c.query('UPDATE receipt SET reversed_at = NULL, reversed_by = NULL, reverse_reason = NULL WHERE id = $1', [late]))).rejects.toThrow(
      /stays reversed|permission denied/,
    )
    await expect(t.app.query("UPDATE receipt SET reverse_reason = 'Changed later' WHERE id = $1", [late])).rejects.toThrow(/stays reversed/)
    // Codex r5 T3: the job writes only its own word over a reason, never text again
    await expect(tx(t.maintenance, (c) => c.query("UPDATE receipt SET reverse_reason = 'Kim Kept, recalled' WHERE id = $1", [late]))).rejects.toThrow(/stays reversed/)
    await expect(t.app.query('UPDATE receipt SET reversed_at = clock_timestamp() WHERE id = $1', [late])).rejects.toThrow(/stays reversed/)
    // Codex r6 U3: nor is a receipt made already reversed, with the app's own time (one in the future would be found again at every run)
    for (const cols of [
      ["reversed_at, reversed_by, reverse_reason", "'infinity', $3, 'Kim Kept, recalled'"],
      ['reversed_at', "'infinity'"],
      ['reversed_by', '$3'],
      ['reverse_reason', "'Kim Kept, recalled'"],
    ]) {
      await expect(
        t.app.query(
          `INSERT INTO receipt (id, participation_id, amount_minor, currency, source, received_on, payer_name, payer_account, entered_by, ${cols[0]})
           VALUES ($1, $2, 1000, 'GBP', 'manual', '2026-11-10', 'Kim Kept', '1', $3, ${cols[1]})`,
          [randomUUID(), p, reviewer.id],
        ),
        cols[0],
      ).rejects.toThrow(/reversed only after it is recorded/)
    }
  })

  it('TC-KYC-07 / TC-OPS-04 R-OP-02 a sandbox refund left to check at the switch is not open work: the expiry job blanks it on the transaction clock and no one checks it (Codex r6 U2)', async () => {
    const leader = await person(unique('retention-u2-lead'))
    const deal = await liveDeal(leader)
    const x = await investor(deal, { leader })
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    await receipt(p)
    const asked = await inject('POST', `/api/deals/${deal}/cancel-request`, leader, {})
    expect((await inject('POST', `/api/review/cancel-requests/${asked.json().id}/confirm`, reviewer, {})).statusCode).toBe(200)
    const rec = await inject('POST', `/api/review/participations/${p}/refund-records`, reviewer, { submission_id: randomUUID(), actual_minor: '1000', sent_on: '2026-11-11' })
    expect(rec.json().exceptions).toEqual(['no_approval'])
    const id = rec.json().id as string
    const refundRow = () => one('SELECT source_name, check_note, checked_at, redacted_at IS NOT NULL AS marked FROM refund_payment WHERE id = $1', [id])
    // before the switch it is open work: kept past the period
    await run(at(new Date(), 10, 1))
    expect(await refundRow()).toMatchObject({ checked_at: null, marked: false })
    await t.owner.query('UPDATE instance_profile SET real_since = now()')
    try {
      // after it, the list and the workbench no longer show it, so it is not checked either, and the job treats it as finished
      expect((await inject('POST', `/api/review/refunds/${id}/check`, reviewer2, { note: 'Checked with Kim Kept' })).json().error).toBe(
        'This refund is from the sandbox, so it is not checked now the instance is live.',
      )
      await run(at(new Date(), 10, 1))
      expect(await refundRow()).toEqual({ source_name: 'Removed', check_note: null, checked_at: null, marked: true })
      // Codex r7 V2: nor by a direct write: a note on a blanked refund would never be blanked
      await expect(t.app.query("UPDATE refund_payment SET checked_by = $2, check_note = 'Checked with Kim Kept' WHERE id = $1", [id, reviewer2.id])).rejects.toThrow(
        /blanked refund is not checked/,
      )
      expect(await refundRow()).toEqual({ source_name: 'Removed', check_note: null, checked_at: null, marked: true })
    } finally {
      await t.owner.query('UPDATE instance_profile SET real_since = NULL')
    }
  })
})

describe('demo records and ordinary records stay apart (R-DEMO-05)', () => {
  // earlier blocks move the clock and end sessions: these tests start from fresh ones
  beforeAll(async () => {
    clock = new Date('2026-11-10T09:00:00.000Z')
    plainLead = await person(unique('plain-lead'))
    reviewer = await login('reviewer@example.test')
  })
  let plainLead: Client
  /** A seed run with its accounts, as the seed makes them; the run stays open while the test acts (clearing it is TC-DEMO-04). */
  async function demoRun() {
    await t.owner.query("UPDATE demo_run SET state = 'retired', finished_at = clock_timestamp() WHERE state <> 'retired'")
    await t.owner.query('UPDATE instance_profile SET demo_adding = NULL WHERE id = 1')
    const run = await beginDemoRun(t.app, t.keyring, { by: admin.id, via: 'button' })
    open_ = run
    const accounts = await addDemoAccounts(t.app, t.keyring, run.id, admin.id)
    return { run: run.id, accounts }
  }
  // the run holds its lock until it ends; each test ends its own
  let open_: DemoRunHandle | null = null
  afterEach(async () => {
    if (open_) await endDemoRun(t.app, t.keyring, open_, { ok: true })
    open_ = null
  })
  async function signIn(a: DemoAccount, cookie?: string): Promise<Client> {
    const r = await inject('POST', '/api/login', undefined, { email: a.email, password: a.password }, cookie)
    expect(r.statusCode, r.body).toBe(200)
    // the browser keeps the invitation cookie it holds, as a person who signs in after opening a link (R-LNK-10)
    const session = `bulma_session=${r.cookies.find((c) => c.name === 'bulma_session')!.value}`
    return { cookie: cookie ? `${session}; ${cookie}` : session, csrf: r.json().csrf, id: r.json().user.id, email: a.email }
  }
  const runOf = async (table: 'deal' | 'syndicate' | 'investee_company', id: string) =>
    (await t.owner.query<{ demo_run: string | null }>(`SELECT demo_run FROM ${table} WHERE id = $1`, [id])).rows[0]!.demo_run
  const APART = 'Demo records and ordinary records stay apart: this account cannot take part here.'
  const MONEY_APART = 'Demo money and ordinary money stay apart: it cannot go there.'
  const MIXED = 'This statement has payments for demo deals and for ordinary deals. Import them as two separate files.'
  const DEMO_RETIRED_STATEMENT = 'This statement has lines a removed demo deal already took. Upload a statement without them.'

  it('TC-DEMO-05 invitation, link and commitment refuse across the line both ways; the demo lead’s own deal and syndicate are demo; a reviewer may review it', async () => {
    const { run, accounts } = await demoRun()
    const demoLead = await signIn(accounts.lead)
    // made through the ordinary routes, reviewed and approved by an ordinary reviewer with two-step sign-in (a staff act)
    const demoDeal = await liveDeal(demoLead)
    const ordinaryDeal = await liveDeal(plainLead)
    expect(await runOf('deal', demoDeal)).toBe(run)
    expect(await runOf('deal', ordinaryDeal)).toBeNull()
    const syndicate = (await t.owner.query<{ syndicate_id: string }>('SELECT syndicate_id FROM deal WHERE id = $1', [demoDeal])).rows[0]!.syndicate_id
    expect(await runOf('syndicate', syndicate)).toBe(run)
    // the lead's own next deal and syndicate, made by hand, are demo as well
    const next = (await inject('POST', '/api/deals', demoLead, {})).json().id as string
    expect(await runOf('deal', next)).toBe(run)
    const ent = await newEntity(demoLead, accounts.lead.name)
    const own = await inject('POST', '/api/syndicates', demoLead, { name: 'Capsule Friends', lead_entity_id: ent })
    expect(own.statusCode, own.body).toBe(200)
    expect(await runOf('syndicate', own.json().id)).toBe(run)

    // an ordinary person with the demo deal's link: refused, and the invitation is spent
    const demoLink = (await links(demoDeal, demoLead)).find((l) => l.is_default && l.carry_bps === 2000)!.id
    const ordinary = await person(unique('plain'), await open(tokenOf(await urlOf(demoDeal, demoLink, demoLead))))
    expect((await inject('POST', '/api/invite/accept', ordinary, {})).json().results).toEqual([{ deal_code: expect.any(String), result: 'demo_apart' }])
    expect((await inject('POST', '/api/invite/accept', ordinary, {})).json().results).toEqual([])
    // a demo investor with the ordinary deal's link: refused; with the demo deal's link: in
    const ordinaryLink = (await links(ordinaryDeal, plainLead)).find((l) => l.is_default && l.carry_bps === 2000)!.id
    const goku = accounts.investors[0]!
    const g = await signIn(goku, await open(tokenOf(await urlOf(ordinaryDeal, ordinaryLink, plainLead))))
    expect((await inject('POST', '/api/invite/accept', g, {})).json().results).toEqual([{ deal_code: expect.any(String), result: 'demo_apart' }])
    const g2 = await signIn(goku, await open(tokenOf(await urlOf(demoDeal, demoLink, demoLead))))
    expect((await inject('POST', '/api/invite/accept', g2, {})).json().results).toEqual([{ deal_code: expect.any(String), result: 'invited' }])

    // a commitment across the line is refused in words before anything else is looked at
    const oEnt = await newEntity(ordinary)
    // no quote can be had across the line, so what a screen would send is made up: the refusal comes first anyway
    const shown = { quoted_due_minor: '1000000', terms_link_id: randomUUID() }
    const c1 = await commit(ordinary, demoDeal, oEnt, '1000000', shown)
    expect([c1.statusCode, c1.json().error]).toEqual([409, APART])
    const gEnt = await newEntity(g2, goku.name)
    const c2 = await commit(g2, ordinaryDeal, gEnt, '1000000', shown)
    expect([c2.statusCode, c2.json().error]).toEqual([409, APART])

    // a syndicate link across the line: refused both ways, nobody joins
    const inviteTo = async (synd: string, who: Client) => tokenOf((await inject('POST', `/api/syndicates/${synd}/invites`, who, { role: 'deal_member' })).json().link)
    const s1 = await inject('POST', '/api/syndicate-invites/accept', ordinary, { token: await inviteTo(syndicate, demoLead) })
    expect([s1.statusCode, s1.json().error]).toEqual([409, APART])
    const ordinarySyndicate = (await t.owner.query<{ syndicate_id: string }>('SELECT syndicate_id FROM deal WHERE id = $1', [ordinaryDeal])).rows[0]!.syndicate_id
    const s2 = await inject('POST', '/api/syndicate-invites/accept', g2, { token: await inviteTo(ordinarySyndicate, plainLead) })
    expect([s2.statusCode, s2.json().error]).toEqual([409, APART])
    expect(await count('SELECT count(*) AS n FROM syndicate_member WHERE user_id = ANY($1::uuid[])', [[ordinary.id, g2.id]])).toBe(0)

    // the database refuses whatever path forgets: a person, a deal's syndicate, a company, across the line
    const plainLink = (await t.owner.query<{ id: string }>('SELECT id FROM invite_link WHERE deal_id = $1 LIMIT 1', [ordinaryDeal])).rows[0]!.id
    await expect(
      t.owner.query('INSERT INTO deal_invitation (id, deal_id, user_id, invite_link) VALUES ($1, $2, $3, $4)', [randomUUID(), ordinaryDeal, g2.id, plainLink]),
    ).rejects.toThrow('demo and ordinary records stay apart')
    await expect(t.owner.query("INSERT INTO deal_member (deal_id, user_id, role) VALUES ($1, $2, 'member')", [demoDeal, ordinary.id])).rejects.toThrow(
      'demo and ordinary records stay apart',
    )
    await expect(t.owner.query("INSERT INTO syndicate_member (syndicate_id, user_id, role) VALUES ($1, $2, 'deal_member')", [ordinarySyndicate, g2.id])).rejects.toThrow(
      'demo and ordinary records stay apart',
    )
    await expect(t.owner.query('UPDATE deal SET syndicate_id = $2 WHERE id = $1', [next, ordinarySyndicate])).rejects.toThrow('demo and ordinary records stay apart')
    const plainCompany = (await t.owner.query<{ company_id: string }>('SELECT company_id FROM investee WHERE deal_id = $1', [ordinaryDeal])).rows[0]!.company_id
    await expect(t.owner.query('UPDATE investee SET company_id = $2 WHERE deal_id = $1', [demoDeal, plainCompany])).rejects.toThrow(
      'demo and ordinary records stay apart',
    )

    // R-DEMO-05 exception: reviewing is a staff act, so the ordinary reviewer did it above; an admin alone cannot
    const adminOnly = await staff(unique('adm'), ['admin'])
    const third = (await inject('POST', '/api/deals', demoLead, {})).json().id as string
    expect((await inject('POST', `/api/review/deals/${third}/approve`, adminOnly, { reviewed_sha256: 'x'.repeat(64) })).statusCode).toBe(403)
  })

  it('TC-DEMO-05 a company check is never reused across the line', async () => {
    const { run, accounts } = await demoRun()
    const demoLead = await signIn(accounts.lead)
    const number = `DEMO${++n}`
    const checked = randomUUID()
    await t.owner.query(
      "INSERT INTO investee_company (id, legal_name, jurisdiction, registration_number, verified_at, verified_until) VALUES ($1, 'Seedling Ltd', 'England and Wales', $2, now(), '2030-01-01')",
      [checked, number],
    )
    const submitted = async (who: Client) => {
      const e = await newEntity(who)
      const id = (await inject('POST', '/api/deals', who, {})).json().id as string
      const draft = draftFor(e, {
        company: { legal_name: 'Seedling Ltd', contact_name: 'Sam Founder', contact_email: 'sam.founder@example.test', jurisdiction: 'England and Wales', registration_number: number },
      })
      expect((await inject('PUT', `/api/deals/${id}/draft`, who, draft)).statusCode).toBe(200)
      await t.owner.query(
        "INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key, uploaded_by) SELECT $1, 'deal_shared', d.id, 'legal', 'a.pdf', 'application/pdf', 'x', 1, 'clean', 'k', 'k1', '\\x00', d.lead_user FROM deal d WHERE d.id = $2",
        [randomUUID(), id],
      )
      const r = await inject('POST', `/api/deals/${id}/submit`, who, {})
      expect(r.statusCode, r.body).toBe(200)
      return (await t.owner.query<{ company_id: string; status: string }>('SELECT company_id, status FROM investee WHERE deal_id = $1', [id])).rows[0]!
    }
    expect(await submitted(plainLead)).toEqual({ company_id: checked, status: 'approved' })
    const demo = await submitted(demoLead)
    expect(demo.company_id).not.toBe(checked)
    expect(demo.status).toBe('waiting')
    expect(await runOf('investee_company', demo.company_id)).toBe(run)
    // and the demo record is not reused by the ordinary side either, once checked
    await t.owner.query("UPDATE investee_company SET verified_at = now(), verified_until = '2031-01-01' WHERE id = $1", [demo.company_id])
    await t.owner.query("UPDATE investee_company SET verified_until = '2026-01-01' WHERE id = $1", [checked])
    expect((await submitted(plainLead)).company_id).not.toBe(demo.company_id)
  })

  it('TC-DEMO-05 money never crosses the line: a statement is on one side (both refused), unallocated money keeps its side, demo money never leaves it', async () => {
    const { run, accounts } = await demoRun()
    const demoLead = await signIn(accounts.lead)
    const demoDeal = await liveDeal(demoLead)
    const krillin = accounts.investors[2]!
    const demoLink = (await links(demoDeal, demoLead)).find((l) => l.is_default && l.carry_bps === 2000)!.id
    const k = await signIn(krillin, await open(tokenOf(await urlOf(demoDeal, demoLink, demoLead))))
    expect((await inject('POST', '/api/invite/accept', k, {})).json().results).toEqual([{ deal_code: expect.any(String), result: 'invited' }])
    await qualify(k, krillin.name)
    const kEnt = await newEntity(k, krillin.name)
    await passKyc(kEnt)
    expect((await commit(k, demoDeal, kEnt, '1000000')).statusCode).toBe(200)
    const demoP = await pid(k, demoDeal)
    const ref = (await t.owner.query<{ reference: string }>('SELECT reference FROM participation WHERE id = $1', [demoP])).rows[0]!.reference
    const ordinaryDeal = await liveDeal(plainLead)
    const plain = await investor(ordinaryDeal, { leader: plainLead })
    expect((await commit(plain.u, ordinaryDeal, plain.entity, '1000000')).statusCode).toBe(200)
    const plainP = await pid(plain.u, ordinaryDeal)

    const plainRef = (await t.owner.query<{ reference: string }>('SELECT reference FROM participation WHERE id = $1', [plainP])).rows[0]!.reference
    const account = ((await inject('GET', '/api/review/receiving-accounts', reviewer)).json().accounts as Array<{ account: string; currency: string }>).find(
      (a) => a.currency === 'GBP',
    )!.account
    const statement = (lines: Array<[string, string]>) =>
      inject('POST', '/api/review/statement-imports', reviewer, {
        account,
        csv: ['transaction_id,date,amount,payer,reference', ...lines.map(([payer, r]) => `DEMO-${randomUUID()},2026-11-10,10.00,${payer},${r}`)].join('\n'),
      })
    const sideOf = async (imp: string) => (await t.owner.query<{ demo_run: string | null }>('SELECT demo_run FROM goten_import WHERE id = $1', [imp])).rows[0]!.demo_run

    // a statement with people from both sides is refused whole: nothing is staged
    const before = await count('SELECT count(*) AS n FROM goten_import')
    const mixed = await statement([
      ['Krillin', ref],
      ['Fay', plainRef],
    ])
    expect([mixed.statusCode, mixed.json().error]).toEqual([409, MIXED])
    expect(await count('SELECT count(*) AS n FROM goten_import')).toBe(before)

    // a statement of the demo side matches the demo person and records to them; its unmatched line is demo money
    const demoImp = await statement([
      ['Krillin', ref],
      // the payer's name finds the demo person as a suggestion, the reference finds nobody
      ['Krillin', 'NO-SUCH-REF'],
    ])
    expect(demoImp.statusCode, demoImp.body).toBe(200)
    const di = demoImp.json().import_id as string
    expect(await sideOf(di)).toBe(run)
    expect(demoImp.json().rows).toMatchObject([
      { kind: 'match', participation_id: demoP },
      { kind: 'unallocated', participation_id: null },
    ])
    expect((await inject('POST', `/api/review/imports/${di}/rows/1`, reviewer, { decision: 'record' })).statusCode).toBe(200)
    expect(await count('SELECT count(*) AS n FROM receipt WHERE participation_id = $1', [demoP])).toBe(1)
    const toList = await inject('POST', `/api/review/imports/${di}/rows/2`, reviewer, { decision: 'unallocated' })
    expect(toList.statusCode, toList.body).toBe(200)
    const demoMoney = toList.json().unallocated_id as string

    // an ordinary statement is ordinary; a line pointed at the demo person by any path is refused by the database, and
    // checked again when a person decides
    const plainImp = await statement([['Fay', plainRef]])
    const pi = plainImp.json().import_id as string
    expect(await sideOf(pi)).toBeNull()
    await expect(t.owner.query('UPDATE goten_import_row SET participation_id = $2 WHERE import_id = $1 AND n = 1', [pi, demoP])).rejects.toThrow(
      'demo and ordinary records stay apart',
    )
    await t.owner.query('ALTER TABLE goten_import_row DISABLE TRIGGER goten_import_row_demo_boundary')
    try {
      await t.owner.query('UPDATE goten_import_row SET participation_id = $2 WHERE import_id = $1 AND n = 1', [pi, demoP])
    } finally {
      await t.owner.query('ALTER TABLE goten_import_row ENABLE TRIGGER goten_import_row_demo_boundary')
    }
    const late = await inject('POST', `/api/review/imports/${pi}/rows/1`, reviewer, { decision: 'record' })
    expect([late.statusCode, late.json().error]).toEqual([409, MONEY_APART])
    expect(await count('SELECT count(*) AS n FROM receipt WHERE participation_id = $1', [demoP])).toBe(1)

    // unallocated money keeps its side: suggestions and allocation only on that side, both ways
    const plainMoney = await inject('POST', '/api/review/unallocated', reviewer, {
      currency: 'GBP',
      amount_minor: '1000',
      received_on: '2026-11-10',
      payer_name: 'Krillin',
      payer_account: 'unknown',
    })
    expect(plainMoney.statusCode, plainMoney.body).toBe(200)
    const list = (await inject('GET', '/api/review/unallocated', reviewer)).json()
    const rowOf = (id: string) => list.rows.find((r: { id: string }) => r.id === id)
    const suggested = (id: string) => rowOf(id).suggestions.map((x: { participation_id: string }) => x.participation_id)
    expect([rowOf(plainMoney.json().id).demo, rowOf(demoMoney).demo]).toEqual([false, true])
    expect(suggested(plainMoney.json().id)).not.toContain(demoP)
    expect(suggested(demoMoney)).toContain(demoP)
    expect(suggested(demoMoney)).not.toContain(plainP)
    const flag = (p: string) => list.people.find((x: { participation_id: string }) => x.participation_id === p).demo
    expect([flag(demoP), flag(plainP)]).toEqual([true, false])
    const allocate = (u: string, to: string) =>
      inject('POST', `/api/review/unallocated/${u}/allocate`, reviewer, { parts: [{ participation_id: to, amount_minor: '1000' }] })
    for (const [u, to] of [
      [plainMoney.json().id, demoP],
      [demoMoney, plainP],
    ]) {
      const a = await allocate(u, to)
      expect([a.statusCode, a.json().error]).toEqual([409, MONEY_APART])
    }
    expect((await allocate(demoMoney, demoP)).statusCode).toBe(200)

    // demo money recorded by hand: to an ordinary person refused; to the unallocated list it stays demo money
    const rec = await inject('POST', `/api/review/participations/${demoP}/receipts`, reviewer, {
      amount_minor: '1000',
      received_on: '2026-11-10',
      payer_name: 'Krillin',
      payer_account: '12345678',
    })
    expect(rec.statusCode, rec.body).toBe(200)
    const move = (to: string | null) =>
      inject('POST', `/api/review/receipts/${rec.json().id}/move`, reviewer, { parts: [{ participation_id: to, amount_minor: '1000' }], reason: 'Paid to the wrong deal.' })
    const m = await move(plainP)
    expect([m.statusCode, m.json().error]).toEqual([409, MONEY_APART])
    const back = await move(null)
    expect(back.statusCode, back.body).toBe(200)
    expect(
      (await t.owner.query<{ demo_run: string | null }>('SELECT demo_run FROM unallocated_receipt WHERE from_receipt = $1', [rec.json().id])).rows[0]!.demo_run,
    ).toBe(run)

    // the same file uploaded again after only its demo line was recorded: still the demo side, so its other line cannot
    // reach an ordinary person (Codex r1 #1)
    const again = ['transaction_id,date,amount,payer,reference', `DEMO-${randomUUID()},2026-11-11,10.00,Krillin,${ref}`, `DEMO-${randomUUID()},2026-11-11,10.00,Someone,NO-SUCH-REF`].join('\n')
    const once = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: again })
    expect(once.statusCode, once.body).toBe(200)
    expect((await inject('POST', `/api/review/imports/${once.json().import_id}/rows/1`, reviewer, { decision: 'record' })).statusCode).toBe(200)
    const twice = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: again })
    expect(twice.statusCode, twice.body).toBe(200)
    expect(twice.json().already_imported).toEqual([2])
    expect(await sideOf(twice.json().import_id)).toBe(run)
    // and an ordinary line uploaded with it now is both sides at once: refused whole
    const withPlain = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: `${again}\nPLAIN-${randomUUID()},2026-11-11,10.00,Fay,${plainRef}` })
    expect([withPlain.statusCode, withPlain.json().error]).toEqual([409, MIXED])
    // a skipped line counts too: it was taken by the demo import, so the file stays demo (Codex r2 #1)
    const skipped = ['transaction_id,date,amount,payer,reference', `DEMO-${randomUUID()},2026-11-12,10.00,Krillin,${ref}`, `DEMO-${randomUUID()},2026-11-12,10.00,Someone,NO-SUCH-REF`].join('\n')
    const s1 = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: skipped })
    expect(await sideOf(s1.json().import_id)).toBe(run)
    expect((await inject('POST', `/api/review/imports/${s1.json().import_id}/rows/1`, reviewer, { decision: 'skip' })).statusCode).toBe(200)
    const s2 = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: skipped })
    expect(s2.statusCode, s2.body).toBe(200)
    expect(s2.json().already_imported).toEqual([2])
    expect(await sideOf(s2.json().import_id)).toBe(run)
    // an ordinary file uploaded again stays ordinary
    const plainFile = ['transaction_id,date,amount,payer,reference', `PLAIN-${randomUUID()},2026-11-12,10.00,Fay,${plainRef}`, `PLAIN-${randomUUID()},2026-11-12,10.00,Someone,NO-SUCH-REF`].join('\n')
    const p1 = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: plainFile })
    expect((await inject('POST', `/api/review/imports/${p1.json().import_id}/rows/1`, reviewer, { decision: 'skip' })).statusCode).toBe(200)
    const p2 = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: plainFile })
    expect(p2.statusCode, p2.body).toBe(200)
    expect(await sideOf(p2.json().import_id)).toBeNull()
    // once the run is retired its imports are hidden: a file with a line one of them took is refused, not taken as ordinary
    await endDemoRun(t.app, t.keyring, open_!, { ok: false, failure: 'retired for the test' })
    open_ = null
    const gone = await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: skipped })
    expect([gone.statusCode, gone.json().error]).toEqual([409, DEMO_RETIRED_STATEMENT])
    expect((await inject('POST', '/api/review/statement-imports', reviewer, { account, csv: plainFile })).statusCode).toBe(200)
  })
})

describe('the access matrix, every route from the route table (TC-AUTHZ-01, TC-AUTHZ-02, R-AUD-03, R-KYC-03)', () => {
  const NEUTRAL_REFUSAL = 'This deal is not available to you at the moment.'
  const NEUTRAL_WHY = 'a person never invited gets the same words as any other refusal, so the deal is not revealed'
  type Route = { method: string; url: string; gate: string }
  type Ids = { deal: string; p: string; entity: string; file: string; syndicate: string; link: string; invitation: string; entry: string; dealFile: string; user: string }
  // who tries a route that names someone else's thing: the lead of another deal, an investor of another deal, an investor in the
  // same deal (not the owner), and the lead of the owner's deal where the thing is the investor's own
  type Who = 'otherLead' | 'outsider' | 'sameDeal' | 'dealLead'
  const LEAD: Who[] = ['otherLead', 'outsider', 'sameDeal']
  const INVITED: Who[] = ['otherLead', 'outsider']
  const PERSONAL: Who[] = ['otherLead', 'outsider', 'sameDeal', 'dealLead']
  const routeKey = (m: string, u: string) => `${m} ${u}`

  /** Every route that is not public and not behind a staff role, and how it is tried. A new route not named here fails the first test. */
  type Probe = { who: Who[]; body?: unknown; raw?: string; refusal?: { error: string; why: string } }
  const plan = (i: Ids): Record<string, Probe | { own: string }> => {
    const own = (why: string) => ({ own: why })
    const MINE = 'acts only on the caller’s own account or records; no id of another person or deal is taken'
    return {
      'POST /api/logout': own(MINE),
      'GET /api/session': own(MINE),
      'POST /api/password': own(MINE),
      'GET /api/sandbox/payment-instruction/:currency': own('the same fictional sandbox details for everyone (R-OP-01)'),
      'POST /api/account/resend-verification': own(MINE),
      'POST /api/mfa/start': own(MINE),
      'POST /api/mfa/confirm': own(MINE),
      'POST /api/account/name': own(MINE),
      'POST /api/account/email': own(MINE),
      'POST /api/account/delete': own(MINE),
      'GET /api/entities': own(MINE),
      'POST /api/entities': own(MINE),
      'GET /api/kyc/routes': own(MINE),
      'GET /api/eligibility': own(MINE),
      'POST /api/eligibility/request': own(MINE),
      'POST /api/eligibility/warning': own(MINE),
      'POST /api/eligibility/statement': own(MINE),
      'POST /api/eligibility/assessment/start': own(MINE),
      'POST /api/eligibility/assessment/answer': own('the attempt id it takes is tried with another person’s open attempt in the test of ids in a body below'),
      'POST /api/eligibility/cooling-off': own(MINE),
      'POST /api/deals': own('takes no body: a new empty draft of the caller’s own; the syndicate a draft names is tried in the test of ids in a body below'),
      'GET /api/deals': own(MINE),
      'POST /api/syndicates': own(MINE),
      'GET /api/syndicates': own(MINE),
      'POST /api/syndicate-invites/accept': own('takes a one-time invitation token, not an id (TC-SYN-02)'),
      'POST /api/invite/accept': own('takes the invitation cookie of this browser, not an id (R-LNK-10)'),
      'GET /api/my/deals': own(MINE),
      'GET /api/my/participations': own(MINE),
      'GET /api/my/country': own(MINE),
      'PUT /api/my/country': own(MINE),
      'GET /api/my/mail': own(MINE),
      'GET /api/my/complaints': own(MINE),
      'POST /api/my/complaints': own(MINE),
      // someone else's entity and KYC file
      'PUT /api/entities/:id': { who: PERSONAL, body: { fields: { full_name: 'Mallory' }, parties: [] } },
      'GET /api/files/:id': { who: PERSONAL },
      'POST /api/entities/:id/parties/:party/link': { who: PERSONAL, body: {} },
      'POST /api/entities/:id/bank': { who: PERSONAL, body: { holder: 'Fay Fictional', account_fields: { sort_code: '11-22-33', account_number: '12345678' }, evidence_file: null } },
      'POST /api/entities/:id/kyc': { who: PERSONAL, body: { path: 'manual', confirm_true: true } },
      'POST /api/entities/:id/kyc/link': { who: PERSONAL, body: {} },
      'POST /api/entities/:id/files': { who: PERSONAL, raw: '?requirement=identity_proof&name=a.pdf' },
      // someone else's deal, as its lead would
      'GET /api/deals/:id': { who: LEAD },
      'POST /api/deals/:id/calculator': { who: LEAD, body: { target_minor: '1000000' } },
      'PUT /api/deals/:id/draft': { who: LEAD, body: {} },
      'DELETE /api/deals/:id': { who: LEAD },
      'POST /api/deals/:id/restore': { who: LEAD, body: {} },
      'POST /api/deals/:id/submit': { who: LEAD, body: {} },
      'POST /api/deals/:id/withdraw': { who: LEAD, body: {} },
      'POST /api/deals/:id/launch': { who: LEAD, body: { confirm: true, content_sha256: 'a'.repeat(64) } },
      'POST /api/deals/:id/folders': { who: LEAD, body: { name: 'x' } },
      'POST /api/deals/:id/files': { who: LEAD, raw: '?kind=legal&name=a.pdf' },
      'DELETE /api/deals/:id/files/:file': { who: LEAD },
      'GET /api/deals/:id/files/:file': { who: LEAD },
      'PUT /api/deals/:id/members/:user': { who: LEAD, body: { role: 'co_lead' } },
      'DELETE /api/deals/:id/members/:user': { who: LEAD },
      'POST /api/deals/:id/participations/:pid/terms': { who: LEAD, body: { carry_bps: 0, fee: { kind: 'none' }, summary: 'x', base_version: 1 } },
      'POST /api/deals/:id/changes': { who: LEAD, body: { draft: {}, summary: 'x', base_version: 1 } },
      'GET /api/deals/:id/changes': { who: LEAD },
      'POST /api/deals/:id/changes/:cid/withdraw': { who: LEAD, body: {} },
      'POST /api/deals/:id/investee/remind': { who: LEAD, body: {} },
      'POST /api/deals/:id/investee/contacts': { who: LEAD, body: { name: 'A', email: 'a@example.test' } },
      'GET /api/deals/:id/controllers': { who: LEAD },
      'POST /api/deals/:id/controllers': { who: LEAD, body: { name: 'A', email: 'a@example.test', kind: 'controller', ownership_bps: 0 } },
      'POST /api/deals/:id/controllers/:controller/remove': { who: LEAD, body: {} },
      'POST /api/deals/:id/controllers/:controller/link': { who: LEAD, body: {} },
      'GET /api/deals/:id/links': { who: LEAD },
      'POST /api/deals/:id/links': { who: LEAD, body: { kind: 'open', carry_bps: 2000, fee: { kind: 'none' }, reason: 'x', confirm: true } },
      'GET /api/deals/:id/links/:link/url': { who: LEAD },
      'POST /api/deals/:id/links/:link/disable': { who: LEAD, body: {} },
      'POST /api/deals/:id/invitations/:invitation/link': { who: LEAD, body: { link_id: i.link } },
      'GET /api/deals/:id/invitee-policy': { who: LEAD },
      'POST /api/deals/:id/invitee-policy': { who: LEAD, body: { version: 1, sha256: 'a'.repeat(64) } },
      'POST /api/deals/:id/targeted': { who: LEAD, body: { email: 'someone@example.test', link_id: i.link } },
      'POST /api/deals/:id/targeted/:targeted/resend': { who: LEAD, body: {} },
      'GET /api/deals/:id/deal-sheet-preview': { who: LEAD },
      'POST /api/deals/:id/copy': { who: LEAD, body: {} },
      'GET /api/deals/:id/pipeline': { who: LEAD },
      'POST /api/deals/:id/pipeline': { who: LEAD, body: { text: 'Pat\tpat@example.test\t10000\tdefault\n' } },
      'DELETE /api/deals/:id/pipeline/:entry': { who: LEAD },
      'GET /api/deals/:id/pipeline.csv': { who: LEAD },
      'POST /api/deals/:id/pipeline/preview': { who: LEAD, body: { entries: [{ id: randomUUID(), link_id: i.link }] } },
      'POST /api/deals/:id/pipeline/invite': { who: LEAD, body: { entries: [{ id: randomUUID(), link_id: i.link }], confirm_count: 1, plan_sha256: 'a'.repeat(64) } },
      'GET /api/deals/:id/messages': { who: LEAD },
      'GET /api/deals/:id/closing': { who: LEAD },
      'POST /api/deals/:id/request-closing': { who: LEAD, body: { confirm: true } },
      'POST /api/deals/:id/withdraw-closing': { who: LEAD, body: {} },
      'GET /api/deals/:id/closing-decisions': { who: LEAD },
      'POST /api/deals/:id/closing-decisions/:pid': { who: LEAD, body: { decision: 'wait' } },
      'GET /api/deals/:id/closing-tasks': { who: LEAD },
      'GET /api/deals/:id/final-amounts': { who: LEAD },
      'GET /api/deals/:id/after-close': { who: LEAD },
      'GET /api/deals/:id/signed-agreement': { who: LEAD },
      'POST /api/deals/:id/final-amounts/confirm': { who: LEAD, body: { handoff_id: 'ho_x', projection_hash: `sha256:${'0'.repeat(64)}`, result_hash: `sha256:${'0'.repeat(64)}` } },
      'POST /api/deals/:id/investee-bank': { who: LEAD, body: { holder: 'Seedling Ltd', account_fields: { sort_code: '00-00-00', account_number: '00000000' } } },
      'POST /api/deals/:id/participations/:pid/remove': { who: LEAD, body: {} },
      'POST /api/deals/:id/participations/:pid/withdrawal': { who: LEAD, body: { consent_confirmed: true, evidence: 'Email from them' } },
      'GET /api/deals/:id/cancel-note': { who: LEAD },
      'POST /api/deals/:id/cancel-request': { who: LEAD, body: {} },
      'POST /api/deals/:id/participations/:pid/amount-proposal': { who: LEAD, body: { commitment_minor: '500000' } },
      'GET /api/deals/:id/waitlist': { who: LEAD },
      'POST /api/deals/:id/waitlist/:wid/release': { who: LEAD, body: {} },
      'GET /api/deals/:id/panel': { who: LEAD },
      'GET /api/deals/:id/investor-preview': { who: LEAD },
      'GET /api/deals/:id/content': { who: LEAD },
      'GET /api/deals/:id/participations/:pid/documents': { who: LEAD },
      'GET /api/deals/:id/investors.csv': { who: LEAD },
      'GET /api/deals/:id/mail/audience': { who: LEAD },
      'POST /api/deals/:id/mail': { who: LEAD, body: { subject: 'Hi', body: 'Hello', to: { invitation_id: i.invitation } } },
      'PUT /api/deals/:id/mail/:mid': { who: LEAD, body: { subject: 'Hi', body: 'Hello' } },
      'POST /api/deals/:id/mail/:mid/send': { who: LEAD, body: { content_sha256: 'a'.repeat(64) } },
      'GET /api/deals/:id/mail': { who: LEAD },
      // someone else's syndicate
      'GET /api/syndicates/:id': { who: LEAD },
      'PUT /api/syndicates/:id': { who: LEAD, body: { name: 'Mallory Friends' } },
      'POST /api/syndicates/:id/archive': { who: LEAD, body: {} },
      'POST /api/syndicates/:id/invites': { who: LEAD, body: { role: 'admin' } },
      'GET /api/syndicates/:id/invites': { who: LEAD },
      'POST /api/syndicates/:id/invites/:invite/revoke': { who: LEAD, body: {} },
      'PUT /api/syndicates/:id/members/:user': { who: LEAD, body: { role: 'deal_member' } },
      'DELETE /api/syndicates/:id/members/:user': { who: LEAD },
      // a deal the caller was never invited to, as an investor would
      'GET /api/my/deals/:id': { who: INVITED, refusal: { error: NEUTRAL_REFUSAL, why: NEUTRAL_WHY } },
      'GET /api/my/deals/:id/files/:file': { who: INVITED },
      'POST /api/my/deals/:id/pass': { who: INVITED, body: {} },
      'POST /api/my/deals/:id/quote': { who: INVITED, body: { commitment_minor: '1000000' }, refusal: { error: NEUTRAL_REFUSAL, why: NEUTRAL_WHY } },
      'POST /api/my/deals/:id/commit': { who: INVITED, body: { entity_id: i.entity, commitment_minor: '1000000', quoted_due_minor: '1' } },
      'GET /api/my/deals/:id/updates': { who: INVITED, refusal: { error: NEUTRAL_REFUSAL, why: NEUTRAL_WHY } },
      'POST /api/my/deals/:id/waitlist': { who: INVITED, body: { desired_minor: '100000' }, refusal: { error: NEUTRAL_REFUSAL, why: NEUTRAL_WHY } },
      'POST /api/my/deals/:id/waitlist/leave': {
        who: INVITED,
        body: {},
        refusal: { error: 'You are not on the waiting list for this deal.', why: 'leaving acts only on the caller’s own place on the list, and the caller has none' },
      },
      'POST /api/my/deals/:id/message': { who: INVITED, body: { body: 'Hello' } },
      // someone else's participation, including the lead of that deal
      'PUT /api/my/participations/:id/commitment': { who: PERSONAL, body: { commitment_minor: '2000000', quoted_due_minor: '1' } },
      'GET /api/my/participations/:id/amount-proposal': { who: PERSONAL },
      'POST /api/my/participations/:id/amount-proposal/accept': { who: PERSONAL, body: { proposal_id: randomUUID(), quoted_due_minor: '1' } },
      'POST /api/my/participations/:id/amount-proposal/decline': { who: PERSONAL, body: { proposal_id: randomUUID() } },
      'GET /api/my/participations/:id/reconfirmation': { who: PERSONAL },
      'POST /api/my/participations/:id/reconfirmation/agree': { who: PERSONAL, body: { reconfirmation_id: randomUUID(), agree: true } },
      'POST /api/my/participations/:id/reconfirmation/decline': { who: PERSONAL, body: { reconfirmation_id: randomUUID() } },
      'GET /api/my/participations/:id/deal-sheet': { who: PERSONAL },
      'POST /api/my/participations/:id/sign': { who: PERSONAL, body: { agree: true, signed_name: 'Mallory', document_sha256: 'a'.repeat(64) } },
      'GET /api/my/participations/:id/signed': { who: PERSONAL },
      'GET /api/my/participations/:id/documents': { who: PERSONAL },
      'GET /api/my/participations/:id/certificate': { who: PERSONAL },
      'GET /api/my/participations/:id/tax-document': { who: PERSONAL },
      'GET /api/my/participations/:id/documents/all': { who: PERSONAL },
      'GET /api/my/participations/:id/signed-agreement': { who: PERSONAL },
      'POST /api/my/participations/:id/acknowledge-account': { who: PERSONAL, body: { account_sha256: 'a'.repeat(64) } },
      'GET /api/my/participations/:id/instructions': { who: PERSONAL },
      'GET /api/my/participations/:id/instructions.pdf': { who: PERSONAL },
      'POST /api/my/participations/:id/paid': { who: PERSONAL, body: {} },
      'POST /api/my/participations/:id/reference-report': { who: PERSONAL, body: { note: 'x' } },
    }
  }

  /** The path with each :param filled from the owner's things. */
  const fill = (url: string, i: Ids) =>
    url.replace(/\/([^/]+)\/:([a-z]+)/g, (_m, seg: string, param: string) => {
      const v =
        param === 'pid'
          ? i.p
          : param === 'link'
            ? i.link
            : param === 'invitation'
              ? i.invitation
              : param === 'entry'
                ? i.entry
                : param === 'file'
                  ? i.dealFile
                  : param === 'user'
                    ? i.user
                    : param === 'id'
                      ? { deals: i.deal, participations: i.p, entities: i.entity, files: i.file, syndicates: i.syndicate, invitations: i.invitation }[seg] ?? randomUUID()
                      : param === 'currency'
                        ? 'GBP'
                        : randomUUID()
      return `/${seg}/${v}`
    })

  /** The route table without the HEAD alias Fastify adds to each GET; a HEAD route of its own stays (Codex group B r1 #10). */
  const withoutHeadAliases = (rows: Route[]) =>
    rows.filter((r) => r.method !== 'HEAD' || !rows.some((g) => g.url === r.url && g.method.split(',').includes('GET')))
  const table = () => withoutHeadAliases((app as unknown as { routeTable: Route[] }).routeTable)
  /**
   * The owner refusal itself (fresh review 2): 403, or 404/409 with one of the not-found answers, or the one answer a probe lists
   * with its reason. Any other refusal (every business refusal is a 409) could hide a lost owner check.
   */
  const OWNER_REFUSALS = ['Not found.', 'Deal not found.', 'No such entity.', 'Syndicate not found.', 'no such file']
  const ownerRefusal = (res: { statusCode: number; body: string }, listed?: string) => {
    if (res.statusCode === 403) return true
    if (res.statusCode !== 404 && res.statusCode !== 409) return false
    const error = (JSON.parse(res.body || '{}') as { error?: string }).error ?? ''
    return OWNER_REFUSALS.includes(error) || error === listed
  }
  const isStaffGate = (g: string) => g.startsWith('can')

  it('TC-AUTHZ-01 every route is in the matrix: public, a staff role, the caller’s own, or tried on someone else’s', () => {
    const p = plan({ deal: 'd', p: 'p', entity: 'e', file: 'f', syndicate: 's', link: 'l', invitation: 'i', entry: 'n', dealFile: 'f', user: 'u' })
    const missing = table()
      .filter((r) => r.gate !== 'public' && !isStaffGate(r.gate))
      .map((r) => routeKey(r.method.replace('GET,HEAD', 'GET'), r.url))
      .filter((k) => !(k in p))
    expect(missing).toEqual([])
    const gone = Object.keys(p).filter((k) => !table().some((r) => routeKey(r.method.replace('GET,HEAD', 'GET'), r.url) === k))
    expect(gone).toEqual([])
    const rows = (m: string, url: string) => ({ method: m, url, gate: 'verified' }) as Route
    expect(withoutHeadAliases([rows('GET', '/a'), rows('HEAD', '/a'), rows('GET,HEAD', '/b'), rows('HEAD', '/c')]).map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /a',
      'GET,HEAD /b',
      'HEAD /c',
    ])
  })

  it('TC-AUTHZ-01 / TC-AUTHZ-02 every route tried on someone else’s participation, deal, syndicate, entity or KYC file: nothing read, nothing done', async () => {
    const dealLead = await person(unique('vlead'))
    const deal = await liveDeal(dealLead)
    const x = await investor(deal, { leader: dealLead })
    // a real KYC upload by the investor on the entity that then passes KYC and invests (Codex group B r1 #3): a lead page that
    // showed the documents of the entities in the deal would serve it
    const kycEntity = await newEntity(x.u)
    const secretName = `passport-${randomUUID()}.pdf`
    const secretBody = `%PDF-1.4 passport ${randomUUID()}`
    const up = await app.inject({
      method: 'POST',
      url: `/api/entities/${kycEntity}/files?requirement=identity_proof&name=${secretName}`,
      remoteAddress: nextIp(),
      headers: { cookie: x.u.cookie, 'x-csrf-token': x.u.csrf, 'content-type': 'application/octet-stream' },
      payload: Buffer.from(secretBody),
    })
    expect(up.statusCode, up.body).toBe(200)
    const file = up.json().id as string
    await passKyc(kycEntity)
    expect((await commit(x.u, deal, kycEntity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    expect((await sign(x.u, p)).statusCode).toBe(200)
    expect((await t.owner.query('SELECT 1 FROM participation WHERE id = $1 AND entity_id = $2', [p, kycEntity])).rowCount).toBe(1)
    expect((await inject('GET', `/api/files/${file}`, x.u)).body).toContain(secretBody)
    const sameDeal = (await investor(deal, { leader: dealLead })).u
    const otherLead = await person(unique('olead'))
    const outsider = (await investor(await liveDeal(otherLead), { leader: otherLead })).u
    const one = async <T,>(sql: string, args: unknown[]) => (await t.owner.query<{ v: T }>(sql, args)).rows[0]!.v
    const ids: Ids = {
      deal,
      p,
      entity: kycEntity,
      file,
      syndicate: await one<string>('SELECT syndicate_id AS v FROM deal WHERE id = $1', [deal]),
      link: (await links(deal, dealLead))[0]!.id,
      invitation: await one<string>('SELECT invitation_id AS v FROM participation WHERE id = $1', [p]),
      entry: randomUUID(),
      dealFile: await one<string>("SELECT id AS v FROM stored_file WHERE owner_id = $1 AND scope = 'deal_shared' LIMIT 1", [deal]),
      user: x.u.id,
    }
    const callers: Record<Who, Client> = { otherLead, outsider, sameDeal, dealLead }
    const secrets = [x.u.email, p, x.entity, kycEntity, file, secretName, secretBody]
    const leaks = (body: string) => secrets.filter((s) => body.includes(s))
    const audits = () => count('SELECT count(*) AS n FROM audit', [])
    const before = await audits()
    const p0 = plan(ids)
    const refused: string[] = []
    const ownRead = new Map<string, string>()
    for (const r of table().filter((r) => r.gate !== 'public')) {
      const m = r.method.replace('GET,HEAD', 'GET')
      const url = fill(r.url, ids)
      const entry = p0[routeKey(m, r.url)]
      const body = (e: typeof entry) => (e && 'body' in e ? e.body : m === 'GET' || m === 'DELETE' ? undefined : {})
      if (isStaffGate(r.gate)) {
        // no staff role: refused at the gate, whatever the ids
        for (const who of [otherLead, outsider, dealLead]) {
          const res = await inject(m, url, who, body(undefined))
          if (res.statusCode !== 403) refused.push(`${m} ${r.url} as ${who.email}: ${res.statusCode}`)
        }
        continue
      }
      if (!entry) continue // the first test names it
      if ('own' in entry) {
        if (m !== 'GET') continue
        // the caller's own page answers, and shows nothing of the investor; the deal and its syndicate only to people in it
        // (Codex group B r1 #5)
        for (const who of [otherLead, outsider, sameDeal, dealLead]) {
          const res = await inject(m, url, who)
          expect(res.statusCode, `${m} ${r.url} as ${who.email}`).toBe(200)
          expect(leaks(res.body), `${m} ${r.url} as ${who.email}`).toEqual([])
          if (who === otherLead || who === outsider) expect([deal, ids.syndicate].filter((s) => res.body.includes(s)), `${m} ${r.url} as ${who.email}`).toEqual([])
          ownRead.set(`${m} ${r.url} ${who.email}`, res.body)
        }
        continue
      }
      for (const w of entry.who) {
        const res = entry.raw
          ? await app.inject({ method: 'POST', url: url + entry.raw, remoteAddress: nextIp(), headers: { cookie: callers[w].cookie, 'x-csrf-token': callers[w].csrf, 'content-type': 'application/octet-stream' }, payload: Buffer.from('%PDF-1.4 x') })
          : await inject(m, url, callers[w], body(entry))
        if (!ownerRefusal(res, entry.refusal?.error)) refused.push(`${m} ${r.url} as ${w}: ${res.statusCode} ${res.body.slice(0, 120)}`)
        expect(leaks(res.body), `${m} ${r.url} as ${w}`).toEqual([])
      }
    }
    expect(refused).toEqual([])
    // the same pages do show it to the people in the deal: the markers above would find a leak
    expect(ownRead.get(`GET /api/deals ${dealLead.email}`)).toContain(deal)
    expect(ownRead.get(`GET /api/syndicates ${dealLead.email}`)).toContain(ids.syndicate)
    expect(ownRead.get(`GET /api/my/deals ${sameDeal.email}`)).toContain(deal)
    // an investor in the deal sees it as an investor, not on the lead's list (Codex group B r2 #8)
    expect(ownRead.get(`GET /api/deals ${sameDeal.email}`)).not.toContain(deal)
    expect(ownRead.get(`GET /api/syndicates ${sameDeal.email}`)).not.toContain(ids.syndicate)
    expect(await audits()).toBe(before)
    // R-KYC-03: the lead of the deal reads none of the investor's KYC on any of the lead's own pages (these reads are the
    // lead's own and may be audited, so they come after the count)
    expect(ownerRefusal(await inject('GET', `/api/files/${file}`, dealLead))).toBe(true)
    // nor through the deal's own file route with the passport's id (Codex group B r2 #7)
    const viaDeal = await inject('GET', `/api/deals/${deal}/files/${file}`, dealLead)
    expect(ownerRefusal(viaDeal)).toBe(true)
    expect([secretName, secretBody].filter((s) => viaDeal.body.includes(s))).toEqual([])
    const read: string[] = []
    for (const r of table().filter((r) => r.method.startsWith('GET') && r.url.startsWith('/api/deals/:id'))) {
      const res = await inject('GET', fill(r.url, ids), dealLead)
      if (res.statusCode === 200) read.push(r.url)
      expect([file, secretName, secretBody].filter((s) => res.body.includes(s)), r.url).toEqual([])
    }
    // the lead's own pages answered, and the panel lists the participation of that entity
    expect(read).toEqual(expect.arrayContaining(['/api/deals/:id', '/api/deals/:id/panel']))
    expect((await inject('GET', `/api/deals/${deal}/panel`, dealLead)).body).toContain(p)
  })
  it('TC-AUTHZ-01 / TC-AUTHZ-02 another deal’s records by their own ids: each child route on the caller’s own deal, syndicate or entity, and each id a body takes, refused; nothing read, nothing changed', async () => {
    const one = async (sql: string, args: unknown[]) => (await t.owner.query<{ v: string }>(sql, args)).rows[0]!.v
    // the victim: a lead whose deal stops at its allocation and keeps a waiting list, with one real record of each kind
    const vLead = await person(unique('vlead'))
    const vDeal = await liveDeal(vLead, { terms: { ...draftFor('x').terms, allocation_minor: '1000000', over_allocation: 'stop_and_waitlist' } })
    const x = await investor(vDeal, { leader: vLead })
    expect((await commit(x.u, vDeal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, vDeal)
    const waiting = await investor(vDeal, { leader: vLead })
    expect((await inject('POST', `/api/my/deals/${vDeal}/waitlist`, waiting.u, { desired_minor: '200000' })).statusCode).toBe(200)
    const vLink = (await links(vDeal, vLead))[0]!.id
    const vInvitation = await one('SELECT invitation_id AS v FROM participation WHERE id = $1', [p])
    const vEmail = unique('vtarget')
    expect((await inject('POST', `/api/deals/${vDeal}/targeted`, vLead, { email: vEmail, link_id: vLink })).statusCode).toBe(200)
    expect((await inject('POST', `/api/deals/${vDeal}/pipeline`, vLead, { text: 'Vic Pipe\tvic.pipe@example.test\t10000\tdefault\n' })).json().added).toBe(1)
    const mail = await inject('POST', `/api/deals/${vDeal}/mail`, vLead, { subject: 'Founders call', body: 'Friday at ten.', to: { invitation_id: vInvitation } })
    expect(mail.statusCode, mail.body).toBe(200)
    const row = (await t.owner.query<{ draft: Record<string, Record<string, unknown>>; approved_version: number }>('SELECT draft, approved_version FROM deal WHERE id = $1', [vDeal])).rows[0]!
    const asked = await inject('POST', `/api/deals/${vDeal}/changes`, vLead, {
      draft: { ...row.draft, terms: { ...row.draft.terms, target_close: '2027-02-28' } },
      summary: 'We need four more weeks.',
      base_version: row.approved_version,
    })
    expect(asked.statusCode, asked.body).toBe(200)
    const vSyndicate = await one('SELECT syndicate_id AS v FROM deal WHERE id = $1', [vDeal])
    expect((await inject('POST', `/api/syndicates/${vSyndicate}/invites`, vLead, { role: 'admin' })).statusCode).toBe(200)
    const made = await inject('POST', '/api/entities', x.u, {
      type: 'individual',
      fields: { full_name: 'Fay Fictional', address: '1 Seed Street', tax_residence: 'UK', tax_id: 'SEEDTAX1' },
      parties: [{ name: 'Pat Party', email: 'pat.party@example.test', kind: 'representative', ownership_bps: 0 }],
    })
    expect(made.statusCode, made.body).toBe(200)
    const vEntity = made.json().id as string
    const up = await app.inject({
      method: 'POST',
      url: `/api/entities/${vEntity}/files?requirement=identity_proof&name=passport.pdf`,
      remoteAddress: nextIp(),
      headers: { cookie: x.u.cookie, 'x-csrf-token': x.u.csrf, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('%PDF-1.4 passport'),
    })
    expect(up.statusCode, up.body).toBe(200)
    // a real deal file, uploaded to a draft of the victim's, so that a lost owner check would serve its bytes
    const vDraft = (await inject('POST', '/api/deals', vLead, {})).json().id as string
    expect((await inject('PUT', `/api/deals/${vDraft}/draft`, vLead, draftFor(leadEntities.get(vLead.id)!))).statusCode).toBe(200)
    const dealSecret = await renderPdf([{ text: `Term sheet ${randomUUID()}` }], 'Terms')
    const vUp = await app.inject({
      method: 'POST',
      url: `/api/deals/${vDraft}/files?kind=legal&name=terms.pdf`,
      remoteAddress: nextIp(),
      headers: { cookie: vLead.cookie, 'x-csrf-token': vLead.csrf, 'content-type': 'application/octet-stream' },
      payload: dealSecret,
    })
    expect(vUp.statusCode, vUp.body).toBe(200)
    expect((await inject('GET', `/api/deals/${vDraft}/files/${vUp.json().id}`, vLead)).rawPayload.equals(dealSecret)).toBe(true)
    // another person part-way through the assessment: an open attempt of theirs
    const vQualifying = await person(unique('vqual'))
    const statement = async (u: Client) => {
      const page = (await inject('GET', '/api/eligibility', u)).json()
      const net = { category: 'high_net_worth', high_net_worth: { income: { yes: true, amount_minor: '10000000' }, net_assets: { yes: false } } }
      expect((await inject('POST', '/api/eligibility/statement', u, { answers: net, signed_name: 'Fay Fictional', shown_sha256: page.shown_sha256 })).statusCode).toBe(200)
      return (await inject('POST', '/api/eligibility/assessment/start', u)).json() as { id: string; questions: Array<{ id: string }> }
    }
    const vAttempt = await statement(vQualifying)
    const kid = {
      pid: p,
      link: vLink,
      invitation: vInvitation,
      file: vUp.json().id as string,
      cid: await one('SELECT id AS v FROM change_request WHERE deal_id = $1', [vDeal]),
      mid: await one('SELECT id AS v FROM message WHERE deal_id = $1', [vDeal]),
      wid: await one('SELECT id AS v FROM waitlist_entry WHERE deal_id = $1', [vDeal]),
      targeted: await one('SELECT id AS v FROM targeted_invite WHERE deal_id = $1 AND lower(email) = lower($2)', [vDeal, vEmail]),
      entry: await one('SELECT id AS v FROM pipeline_entry WHERE deal_id = $1', [vDeal]),
      invite: await one('SELECT id AS v FROM member_invite WHERE syndicate_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1', [vSyndicate]),
      party: await one('SELECT id AS v FROM entity_party WHERE entity_id = $1', [vEntity]),
      controller: (await inject('POST', `/api/deals/${vDeal}/controllers`, vLead, { name: 'Vic Owner', email: 'vic.owner@example.test', kind: 'controller', ownership_bps: 0 })).json().id as string,
    }
    const kycFile = up.json().id as string

    // the attacker: the lead of their own live deal, in their own syndicate, with their own entity, invitation and list entry
    const aLead = await person(unique('alead'))
    const aDeal = await liveDeal(aLead)
    const aInvestor = await investor(aDeal, { leader: aLead })
    const aLink = (await links(aDeal, aLead))[0]!.id
    const aInvitation = await one('SELECT id AS v FROM deal_invitation WHERE deal_id = $1 AND user_id = $2', [aDeal, aInvestor.u.id])
    expect((await inject('POST', `/api/deals/${aDeal}/pipeline`, aLead, { text: 'Own Pipe\town.pipe@example.test\t10000\tdefault\n' })).json().added).toBe(1)
    const aEntry = await one('SELECT id AS v FROM pipeline_entry WHERE deal_id = $1', [aDeal])
    // a draft of the attacker's too: a deal's files are removed only while it can be edited
    const aDraft = (await inject('POST', '/api/deals', aLead, {})).json().id as string
    const base = draftFor(leadEntities.get(aLead.id)!)
    expect((await inject('PUT', `/api/deals/${aDraft}/draft`, aLead, base)).statusCode).toBe(200)
    // its legal document, as for a live deal, so the syndicate is the one thing a submit can still find missing
    await t.owner.query(
      "INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key, uploaded_by) SELECT $1, 'deal_shared', d.id, 'legal', 'a.pdf', 'application/pdf', 'x', 1, 'clean', 'k', 'k1', '\\x00', d.lead_user FROM deal d WHERE d.id = $2",
      [randomUUID(), aDraft],
    )
    const aApproved = Number(await one('SELECT approved_version::text AS v FROM deal WHERE id = $1', [aDeal]))
    const parent: Record<string, string> = {
      deals: aDeal,
      syndicates: await one('SELECT syndicate_id AS v FROM deal WHERE id = $1', [aDeal]),
      entities: leadEntities.get(aLead.id)!,
    }

    // a person of the attacker's own part-way through the assessment, with an open attempt of their own
    const aQualifying = await person(unique('aqual'))
    const own = await statement(aQualifying)
    // the victim's records, read whole before and after: a refused call changes none of them
    const watched: Array<[string, string[]]> = [
      ['participation', [p]],
      ['invite_link', [vLink]],
      ['deal_invitation', [vInvitation]],
      ['stored_file', [kid.file, kycFile]],
      ['change_request', [kid.cid]],
      ['message', [kid.mid]],
      ['waitlist_entry', [kid.wid]],
      ['targeted_invite', [kid.targeted]],
      ['pipeline_entry', [kid.entry]],
      ['member_invite', [kid.invite]],
      ['entity_party', [kid.party]],
      ['assessment_attempt', [vAttempt.id]],
      ['legal_entity', [x.entity, vEntity]],
      ['deal', [vDeal]],
      ['syndicate', [vSyndicate]],
    ]
    const snapshot = async () =>
      Promise.all(watched.map(async ([tb, ids]) => (await t.owner.query<{ v: string }>(`SELECT t::text AS v FROM ${tb} t WHERE id = ANY($1::uuid[]) ORDER BY id`, [ids])).rows.map((r) => r.v)))
    // the investor's file route (Codex group B r1 #4): two deals of other leads with the same document bytes; an investor of the
    // first downloads its document
    const bytes = await onePagePdf()
    const fLead = await person(unique('flead'))
    const [mineDeal, theirsDeal] = [await liveDealWithPdf(fLead, bytes), await liveDealWithPdf(await person(unique('fvlead')), bytes)]
    const [mine, theirs] = [{ id: mineDeal, file: await dealDoc(mineDeal) }, { id: theirsDeal, file: await dealDoc(theirsDeal) }]
    expect(await one('SELECT count(DISTINCT sha256)::text AS v FROM stored_file WHERE id = ANY($1::uuid[])', [[mine.file, theirs.file]])).toBe('1')
    const reader = (await investor(mine.id, { leader: fLead })).u
    const ownDoc = await inject('GET', `/api/my/deals/${mine.id}/files/${mine.file}`, reader)
    expect(ownDoc.statusCode, ownDoc.body.slice(0, 160)).toBe(200)
    expect(ownDoc.headers['content-type']).toBe('application/pdf')
    const before = await snapshot()
    const audits = () => count('SELECT count(*) AS n FROM audit', [])
    const auditsBefore = await audits()
    const secrets = [x.u.email, waiting.u.email, vEmail, 'vic.pipe@example.test', 'Friday at ten.', 'Pat Party', 'pat.party@example.test', 'passport.pdf']
    const leaks = (body: string) => secrets.filter((v) => body.includes(v))
    const wrong: string[] = []
    const expectRefused = (what: string, res: { statusCode: number; body: string }, listed?: string) => {
      if (!ownerRefusal(res, listed)) wrong.push(`${what}: ${res.statusCode} ${res.body.slice(0, 160)}`)
      expect(leaks(res.body), what).toEqual([])
    }

    // 1. every child route: the caller's own parent, the victim's child. A person id (:user) names no record of the deal and is
    // left to the matrix above. Where the lookup by both ids ends in another answer, that answer is listed with why.
    const INVESTOR_FILE = 'GET /api/my/deals/:id/files/:file'
    const CHILD_REFUSAL: Record<string, string> = {
      // the update finds no row of this entity, so no address is found to write to
      'POST /api/entities/:id/parties/:party/link': 'This person has no email address.',
      // the revoke finds no open link of this syndicate with that id
      'POST /api/syndicates/:id/invites/:invite/revoke': 'That link is not active.',
      // the switch-off finds no link of this deal still on
      'POST /api/deals/:id/links/:link/disable': 'This link is already off.',
      // the lookup by both ids finds nobody on this deal's list of the company's controllers
      'POST /api/deals/:id/controllers/:controller/remove': 'This person is not on the list.',
      'POST /api/deals/:id/controllers/:controller/link': 'This person is not on the list.',
    }
    const probes = plan({ deal: aDeal, p: kid.pid, entity: parent.entities!, file: kycFile, syndicate: parent.syndicates!, link: aLink, invitation: aInvitation, entry: aEntry, dealFile: kid.file, user: aLead.id })
    const childRoutes = table().filter((r) => r.gate !== 'public' && !isStaffGate(r.gate) && /\/:(?!id\b|currency\b|user\b)[a-z]+/.test(r.url))
    expect(childRoutes.length).toBeGreaterThanOrEqual(18)
    const tried = new Set<string>()
    for (const r of childRoutes) {
      const m = r.method.replace('GET,HEAD', 'GET')
      const url = r.url.replace(/\/([a-z-]+)\/:([a-z]+)/g, (_x, seg: string, param: string) =>
        `/${seg}/${param === 'id' ? parent[seg]! : (kid as Record<string, string>)[param]!}`,
      )
      expect(url, r.url).not.toMatch(/undefined|:/)
      const entry = probes[routeKey(m, r.url)]
      let body = entry && 'body' in entry ? entry.body : m === 'GET' || m === 'DELETE' ? undefined : {}
      // the steps before the owner check pass on the attacker's side: the deal's own version, and a deal that can be edited
      if (r.url.endsWith('/terms')) body = { ...(body as object), base_version: aApproved }
      const at = routeKey(m, r.url) === 'DELETE /api/deals/:id/files/:file' ? url.replace(aDeal, aDraft) : url
      for (const k of Object.keys(kid)) if (r.url.includes(`/:${k}`)) tried.add(k)
      if (routeKey(m, r.url) === INVESTOR_FILE) continue // tried below, as an invited investor
      expectRefused(`${m} ${r.url}`, await inject(m, at, aLead, body), CHILD_REFUSAL[routeKey(m, r.url)])
    }
    expect([...tried].sort()).toEqual(Object.keys(kid).sort())
    // the investor's file route as that investor, past the gate: the other deal's document has the same bytes, so only the deal
    // the file belongs to tells them apart
    expect(childRoutes.map((r) => routeKey(r.method.replace('GET,HEAD', 'GET'), r.url))).toContain(INVESTOR_FILE)
    expectRefused(`${INVESTOR_FILE}, a file of another deal with the same bytes`, await inject('GET', `/api/my/deals/${mine.id}/files/${theirs.file}`, reader))

    // 2. every id a body takes, given someone else's
    const q = (await inject('POST', `/api/my/deals/${aDeal}/quote`, aInvestor.u, { commitment_minor: '1000000' })).json()
    expectRefused(
      'commit with another person’s entity',
      await inject('POST', `/api/my/deals/${aDeal}/commit`, aInvestor.u, { entity_id: x.entity, commitment_minor: '1000000', quoted_due_minor: q.due_minor, terms_link_id: q.terms_link_id }),
    )
    expectRefused(
      'bank proof that is another person’s KYC file',
      await inject('POST', `/api/entities/${parent.entities}/bank`, aLead, {
        holder: 'Fay Fictional',
        account_fields: { sort_code: '11-22-33', account_number: '12345678' },
        evidence_file: kycFile,
      }),
      'That proof is not a file of this entity.',
    )
    const pack = (
      await t.owner.query<{ content: { assessment: { questions: Array<{ id: string; correct_option: number }> } } }>(
        'SELECT r.content FROM regime_pack r JOIN instance_profile i ON i.active_pack_id = r.id',
      )
    ).rows[0]!.content
    const right = Object.fromEntries(vAttempt.questions.map((qq) => [qq.id, pack.assessment.questions.find((y) => y.id === qq.id)!.correct_option]))
    expectRefused(
      'answers to another person’s open assessment',
      await inject('POST', '/api/eligibility/assessment/answer', aQualifying, { attempt_id: vAttempt.id, answers: right }),
      'No such assessment open.',
    )
    expect(own.id).not.toBe(vAttempt.id)
    const choose = 'Choose a link that is in use and allowed by the current settings.'
    expectRefused('an invitation sent on another deal’s link', await inject('POST', `/api/deals/${aDeal}/targeted`, aLead, { email: unique('atarget'), link_id: vLink }), choose)
    expectRefused('an own invitation moved to another deal’s link', await inject('POST', `/api/deals/${aDeal}/invitations/${aInvitation}/link`, aLead, { link_id: vLink }), choose)
    expectRefused(
      'a message to another deal’s investor',
      await inject('POST', `/api/deals/${aDeal}/mail`, aLead, { subject: 'Hi', body: 'Hello', to: { invitation_id: vInvitation } }),
    )
    const preview = await inject('POST', `/api/deals/${aDeal}/pipeline/preview`, aLead, { entries: [{ id: aEntry, link_id: vLink }] })
    expect(preview.statusCode, preview.body).toBe(200)
    expect(JSON.stringify(preview.json())).toContain('The chosen link is not in use')
    expect(wrong).toEqual([])
    expect(await snapshot()).toEqual(before)
    expect(await audits()).toBe(auditsBefore)
    expect(await count('SELECT count(*) AS n FROM targeted_invite WHERE invite_link = $1 AND deal_id <> $2', [vLink, vDeal])).toBe(0)
    expect(await count('SELECT count(*) AS n FROM message WHERE deal_id = $1', [aDeal])).toBe(0)

    // 3. a draft naming another lead's syndicate: saved as words, never submitted into it, and its people untouched
    const draft = aDraft
    expect((await inject('PUT', `/api/deals/${draft}/draft`, aLead, { ...base, basics: { ...base.basics, syndicate: { mode: 'existing', id: vSyndicate } } })).statusCode).toBe(200)
    const submitted = await inject('POST', `/api/deals/${draft}/submit`, aLead, {})
    expect([submitted.statusCode, submitted.json().error]).toEqual([409, 'Still missing: Syndicate.'])
    expect(await one('SELECT syndicate_id::text AS v FROM deal WHERE id = $1', [draft])).toBeNull()
    expect(await count('SELECT count(*) AS n FROM deal_member WHERE deal_id = $1', [draft])).toBe(0)
    expect(leaks((await inject('GET', `/api/deals/${draft}`, aLead)).body)).toEqual([])
    expect((await snapshot()).at(-1)).toEqual(before.at(-1))
  })
})

describe('the statement after twelve months and its renewal (TC-GATE-03, TC-ELG-03, R-ELG-03, decision R15)', () => {
  it('TC-GATE-03 / TC-ELG-03 signed through the route: allowed up to the end of the day before the anniversary, refused from 00:00 London on it with own papers still served; renewal re-signs the statement only, no new attempt', async () => {
    const start = clock
    try {
      const ownLead = await person(unique('rlead'))
      const deal = await liveDeal(ownLead)
      const { u, entity } = await investor(deal, { leader: ownLead }) // statement signed and test passed through the routes at `start`
      expect((await commit(u, deal, entity, '1000000')).statusCode).toBe(200)
      const p = await pid(u, deal)
      expect((await sign(u, p)).statusCode).toBe(200)
      expect((await instructions(u, p)).statusCode).toBe(200)
      const attempts = () => count('SELECT count(*) AS n FROM assessment_attempt WHERE user_id = $1', [u.id])
      const tests = await attempts()
      expect(tests).toBe(1)
      const expires = (await t.owner.query<{ e: Date }>('SELECT expires_at AS e FROM eligibility_statement WHERE user_id = $1', [u.id])).rows[0]!.e
      // twelve months end at 00:00 London on the anniversary of the UK signing date (FPO art 48(2)(a)): at `start`, 10 Nov 2026
      expect(start.toISOString()).toBe('2026-11-10T09:00:00.000Z')
      const twelve = new Date('2027-11-10T00:00:00.000Z')
      expect(expires.toISOString()).toBe(twelve.toISOString())
      const quote = async (who: Client) => (await inject('POST', `/api/my/deals/${deal}/quote`, who, { commitment_minor: '2000000' })).statusCode

      // the last moment of 9 November 2027: still allowed
      clock = new Date(twelve.getTime() - 1)
      let me = await login(u.email)
      expect((await inject('GET', '/api/eligibility', me)).json().qualified).toBe(true)
      expect(await quote(me)).toBe(200)
      // a raise quoted while still allowed, so the day after only the gate can refuse it (Codex group B r1 #6)
      const raise = { commitment_minor: '2000000', quoted_due_minor: (await inject('POST', `/api/my/deals/${deal}/quote`, me, { commitment_minor: '2000000' })).json().due_minor }
      expect(raise.quoted_due_minor).toMatch(/^\d+$/)

      // from 00:00 on the anniversary: no new promotion, commitment or signing; what they signed and the payment details they were given stay readable
      clock = twelve
      me = await login(u.email)
      expect((await inject('GET', '/api/eligibility', me)).json().qualified).toBe(false)
      const q = await inject('POST', `/api/my/deals/${deal}/quote`, me, { commitment_minor: '2000000' })
      expect([q.statusCode, q.json().error]).toEqual([409, NEUTRAL])
      const raised = await inject('PUT', `/api/my/participations/${p}/commitment`, me, raise)
      expect([raised.statusCode, raised.json().error]).toEqual([409, NEUTRAL])
      expect((await inject('GET', `/api/my/participations/${p}/signed`, me)).statusCode).toBe(200)
      expect((await instructions(me, p)).statusCode).toBe(200)

      // renewal (decision R15): the statement is signed again through the route; the passed test still counts
      const page = (await inject('GET', '/api/eligibility', me)).json()
      const net = { category: 'high_net_worth', high_net_worth: { income: { yes: true, amount_minor: '10000000' }, net_assets: { yes: false } } }
      const renewed = await inject('POST', '/api/eligibility/statement', me, { answers: net, signed_name: 'Fay Fictional', shown_sha256: page.shown_sha256 })
      expect(renewed.statusCode, renewed.body).toBe(200)
      const after = (await inject('GET', '/api/eligibility', me)).json()
      expect(after.qualified, JSON.stringify(after)).toBe(true)
      expect(await attempts()).toBe(tests)
      expect((await inject('POST', '/api/eligibility/assessment/start', me)).statusCode).not.toBe(200)
      expect(await attempts()).toBe(tests)
      expect(await quote(me)).toBe(200)
      const next = new Date('2028-11-10T00:00:00.000Z') // renewed on 10 November 2027
      expect(
        (await t.owner.query<{ e: Date }>('SELECT max(expires_at) AS e FROM eligibility_statement WHERE user_id = $1', [u.id])).rows[0]!.e.toISOString(),
      ).toBe(next.toISOString())
    } finally {
      clock = start
    }
  })
})

describe('a payment reference clash in the database (TC-REF-01, C-REF-1, R-PAY-02)', () => {
  /**
   * The server draws a reference and relies on the UNIQUE `reference_norm` constraint, retrying under a savepoint.
   * A trigger stands in for chance: the first `clashes` inserts get a reference already in use (a real clash on the real
   * constraint); the first `other` inserts fail on another unique constraint. It counts with a sequence, which a
   * savepoint rollback does not undo.
   */
  async function withClashes(o: { clashes: number; other: number; taken: string }, run: () => Promise<void>) {
    await t.owner.query('CREATE SEQUENCE ref_clash_seen')
    await t.owner.query('CREATE TABLE ref_clash (clashes int NOT NULL, other int NOT NULL, taken text NOT NULL)')
    await t.owner.query('INSERT INTO ref_clash VALUES ($1, $2, $3)', [o.clashes, o.other, o.taken])
    await t.owner.query(`CREATE FUNCTION ref_clash() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE n bigint := nextval('ref_clash_seen'); c ref_clash;
      BEGIN
        SELECT * INTO c FROM ref_clash;
        IF n <= c.other THEN RAISE unique_violation USING MESSAGE = 'another unique value', CONSTRAINT = 'participation_other_key'; END IF;
        IF n <= c.clashes THEN NEW.reference := c.taken; NEW.reference_norm := replace(c.taken, '-', ''); END IF;
        RETURN NEW;
      END $$`)
    await t.owner.query('CREATE TRIGGER ref_clash BEFORE INSERT ON participation FOR EACH ROW EXECUTE FUNCTION ref_clash()')
    try {
      await run()
    } finally {
      await t.owner.query('DROP TRIGGER ref_clash ON participation')
      await t.owner.query('DROP FUNCTION ref_clash()')
      await t.owner.query('DROP TABLE ref_clash')
      await t.owner.query('DROP SEQUENCE ref_clash_seen')
    }
  }
  const inserts = async () => Number((await t.owner.query<{ n: string }>('SELECT last_value AS n FROM ref_clash_seen')).rows[0]!.n)
  const refsOf = async (u: Client) =>
    (await t.owner.query<{ reference: string }>('SELECT reference FROM participation WHERE user_id = $1', [u.id])).rows.map((r) => r.reference)

  async function setUp() {
    const ownLead = await person(unique('reflead'))
    const deal = await liveDeal(ownLead)
    const first = await investor(deal, { leader: ownLead })
    expect((await commit(first.u, deal, first.entity, '1000000')).statusCode).toBe(200)
    const [taken] = await refsOf(first.u)
    const second = await investor(deal, { leader: ownLead })
    return { deal, taken: taken!, ...second }
  }

  it('TC-REF-01 a reference already in use draws again: the commitment goes through with a fresh reference, no error', async () => {
    const { deal, taken, u, entity } = await setUp()
    await withClashes({ clashes: 2, other: 0, taken }, async () => {
      const r = await commit(u, deal, entity, '1000000')
      expect(r.statusCode, r.body).toBe(200)
      expect(await inserts()).toBe(3) // two clashes, then a fresh draw
    })
    const refs = await refsOf(u)
    expect(refs).toHaveLength(1)
    expect(refs[0]).not.toBe(taken)
    expect(refs[0]!.replace('-', '')).not.toBe(taken.replace('-', ''))
    expect(await count('SELECT count(*) AS n FROM participation WHERE reference_norm = $1', [taken.replace('-', '')])).toBe(1)
  })

  it('TC-REF-01 a clash every time gives up rather than reuse one: nothing is committed', async () => {
    const { deal, taken, u, entity } = await setUp()
    await withClashes({ clashes: 1000, other: 0, taken }, async () => {
      const r = await commit(u, deal, entity, '1000000')
      expect(r.statusCode).toBe(500)
      expect(r.body).not.toContain(taken)
      expect(await inserts()).toBe(21) // the first draw and 20 more
    })
    expect(await refsOf(u)).toEqual([])
    expect(await count("SELECT count(*) AS n FROM audit WHERE action = 'participation.committed' AND actor_id = $1", [u.id])).toBe(0)
  })

  it('TC-REF-01 only a clash on the reference draws again: another failure is not retried', async () => {
    const { deal, taken, u, entity } = await setUp()
    await withClashes({ clashes: 0, other: 1, taken }, async () => {
      const r = await commit(u, deal, entity, '1000000')
      expect(r.statusCode).toBe(500)
      expect(await inserts()).toBe(1)
    })
    expect(await refsOf(u)).toEqual([])
  })
})

describe('a pause over what is already under way (TC-CMP-08, R-CMP-01)', () => {
  /** Committed £10,000; `paid` gets what they are to pay (D) and gives what arrives. */
  async function committedWith(deal: string, leader: Client, paid: (due: bigint) => bigint) {
    const x = await investor(deal, { leader })
    expect((await commit(x.u, deal, x.entity, '1000000')).statusCode).toBe(200)
    const p = await pid(x.u, deal)
    const due = BigInt((await t.owner.query<{ d: string }>('SELECT cash_due_minor::text AS d FROM participation WHERE id = $1', [p])).rows[0]!.d)
    const r = await inject('POST', `/api/review/participations/${p}/receipts`, reviewer, {
      amount_minor: String(paid(due)),
      received_on: '2026-11-10',
      payer_name: 'Fay Fictional',
      payer_account: '12345678',
    })
    expect(r.statusCode, r.body).toBe(200)
    return { ...x, p, due }
  }
  const outcomeOf = async (p: string) => (await t.owner.query<{ outcome: string }>('SELECT outcome FROM participation WHERE id = $1', [p])).rows[0]!.outcome
  async function pause(level: 'deal' | 'lead', target: string) {
    const r = await inject('POST', '/api/holds', reviewer, { level, target_id: target, reason: 'Checking' })
    expect(r.statusCode, r.body).toBe(200)
    // released when the test ends, passed or failed, so no later test meets the pause (fresh review 6)
    onTestFinished(async () => {
      const id = (await inject('GET', '/api/holds', reviewer2)).json().holds.find((h: { target_id: string }) => h.target_id === target).id
      expect((await inject('POST', `/api/holds/${id}/release`, reviewer2, {})).statusCode).toBe(200)
    })
  }

  it('TC-CMP-08 under a deal pause an approved refund is sent and recorded, a new one is prepared, approved and sent, and a withdrawal is asked for and accepted', async () => {
    // its own lead: the shared one's session has expired this late in the file
    const lead8 = await person(unique('cmp8-lead'))
    const deal = await liveDeal(lead8)
    // overpaid by £1,000: £500 of it prepared and approved before the pause
    const a = await committedWith(deal, lead8, (due) => due + 100000n)
    const prep = await inject('POST', `/api/review/participations/${a.p}/refunds`, reviewer, { amount_minor: '50000' })
    expect(prep.statusCode, prep.body).toBe(200)
    const refund = prep.json().id as string
    expect((await inject('POST', `/api/review/refunds/${refund}/approve`, reviewer2, {})).statusCode).toBe(200)
    const b = await committedWith(deal, lead8, () => 600000n)
    await pause('deal', deal)
    // the pause is in force: something new is refused
    const raised = await change(a.u, deal, a.p, '1100000')
    expect([raised.statusCode, raised.json().error]).toEqual([409, 'This deal is not available to you at the moment.'])
    // the approved refund carries on
    const sent = await inject('POST', `/api/review/refunds/${refund}/sent`, reviewer2, {})
    expect(sent.statusCode, sent.body).toBe(200)
    const rec = await inject('POST', `/api/review/participations/${a.p}/refund-records`, reviewer, { submission_id: randomUUID(),
      refund_id: refund,
      actual_minor: '50000',
      sent_on: '2026-11-11',
    })
    expect(rec.statusCode, rec.body).toBe(200)
    expect(rec.json().exceptions).toEqual(['held_meanwhile'])
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE id = $1 AND state = 'recorded'", [refund])).toBe(1)
    // a new refund of the other £500 is prepared, approved and sent during the pause (owner 2026-11-23, option A)
    const prep2 = await inject('POST', `/api/review/participations/${a.p}/refunds`, reviewer, { amount_minor: '50000' })
    expect(prep2.statusCode, prep2.body).toBe(200)
    const refund2 = prep2.json().id as string
    expect((await inject('POST', `/api/review/refunds/${refund2}/approve`, reviewer2, {})).statusCode).toBe(200)
    expect((await inject('POST', `/api/review/refunds/${refund2}/sent`, reviewer2, {})).statusCode).toBe(200)
    expect(await count("SELECT count(*) AS n FROM refund_payment WHERE id = $1 AND state = 'sent'", [refund2])).toBe(1)
    // a withdrawal is asked for and accepted; the money becomes due back
    const asked = await inject('POST', `/api/deals/${deal}/participations/${b.p}/withdrawal`, lead8, {
      consent_confirmed: true,
      evidence: 'Email from the investor, 10 Nov 2026: "Please take me out of this deal."',
    })
    expect(asked.statusCode, asked.body).toBe(200)
    const ok = await inject('POST', `/api/review/withdrawals/${asked.json().id}/accept`, reviewer, {})
    expect(ok.statusCode, ok.body).toBe(200)
    expect(await outcomeOf(b.p)).toBe('withdrawn')
    const due = (await inject('GET', '/api/review/refunds', reviewer)).json().rows.find((r: { participation_id: string }) => r.participation_id === b.p)
    expect(due.refund_due_minor).toBe('600000')
  })

  it('TC-CMP-08 under a lead pause a new commitment is refused, and the lead’s deal can still be cancelled: asked by the lead, confirmed by a reviewer', async () => {
    const lead8 = await person(unique('cmp8-lead'))
    const deal = await liveDeal(lead8)
    const x = await committedWith(deal, lead8, () => 400000n)
    const y = await investor(deal, { leader: lead8 })
    await pause('lead', lead8.id)
    // the pause is in force: a new commitment on the lead's deal is refused
    const late = await commit(y.u, deal, y.entity, '1000000')
    expect([late.statusCode, late.json().error]).toEqual([409, 'This deal is not available to you at the moment.'])
    const ask = await inject('POST', `/api/deals/${deal}/cancel-request`, lead8, { reason: 'The company withdrew' })
    expect(ask.statusCode, ask.body).toBe(200)
    const ok = await inject('POST', `/api/review/cancel-requests/${ask.json().id}/confirm`, reviewer, {})
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json().state).toBe('cancelled')
    expect(await outcomeOf(x.p)).toBe('deal_cancelled')
  })
})
