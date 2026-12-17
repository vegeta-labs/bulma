// The demo deal seed's steps (PRD R-DEMO-03, decision R30, plan 05 §3, §4). Every step goes through the real routes, as a
// person on the screens would, with each demo account signed in on its own: the gates, audit and rule checks apply as for
// anyone, so the demo never shows a state the screens cannot reach. Only four things are done in-process: the run itself
// (`runDemo`, with its accounts), on an instance that never set one a sample platform fee (owner 2026-11-23), the demo
// rules pack (R-DEMO-07: no route may install one), and reading the sandbox outbox for the links mailed to the closed deal's
// company and controller, who have no account: only mail to this run's own addresses is read.
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { realGoten } from '../demo/gotenEngine.ts'
import { demoScenario, DEMO_CURRENCY, DEMO_PAYER_ACCOUNT, type DemoInvestor, type DemoStage } from '../demo/scenario.ts'
import { money, percent } from '../lib/dealSheet.ts'
import { demoPackContent, demoPackKey } from '../lib/demo.ts'
import { STATEMENT_DIGITS } from '../lib/eligibility.ts'
import { feeConfigErrors, type FeeConfig } from '../lib/fees.ts'
import { buildRequest } from '../lib/handoff.ts'
import { parsePack, type RegimePack, type StepKind } from '../lib/regimePack.ts'
import { codeAt, stepOf } from '../lib/totp.ts'
import { appendAudit } from '../store/audit.ts'
import type { Keyring } from '../store/crypto.ts'
import { tx, type Db, type Tx } from '../store/db.ts'
import { insertPack, packContent, packSha256 } from '../store/packs.ts'
import {
  addDemoAccounts,
  demoEmail,
  demoStepAllowed,
  recoverDemoRun,
  runDemo,
  type DemoAccount,
  type DemoAccounts,
  type DemoVia,
  type DropFiles,
} from './demo.ts'
import { activePack, policyNow, REAL_SINCE } from './d3Core.ts'
import { renderPdf } from './pdf.ts'
import { Refused } from './requests.ts'

type Q = Pick<Tx, 'query'>

/** Set only when the operator never set a platform fee: the demo deal pays its own fee from the lead, so the amount is free. */
export const SAMPLE_PLATFORM_FEE = { rate_bps: 500, min_minor: 50_000n, max_minor: 2_500_000n, surcharge_threshold_minor: 0n, surcharge_bps: 0 } as const

/**
 * What stops the seed before anything is made (owner 2026-11-23: refuse at the start, never half a demo). The live deal's
 * link carries terms of its own and is opened by anyone holding it, so the operator's settings must allow both, without a
 * reviewer having to approve the terms first.
 */
export async function demoSeedRefusals(c: Q): Promise<string[]> {
  const out: string[] = []
  const mode = (await c.query<{ mode: string }>('SELECT mode FROM instance_profile WHERE id = 1')).rows[0]!.mode
  if (mode !== 'sandbox') return ['A demo deal can only be added in the sandbox.']
  const policy = await policyNow(c)
  if (!policy.perLinkTerms) out.push('The operator settings do not allow a link with terms of its own, which the demo deal needs.')
  if (!policy.genericLinks) out.push('The operator settings do not allow links that anyone holding them can open, which the demo deal needs.')
  const { pack } = await activePack(c)
  if (pack.incentive_attestation_required)
    out.push('The current rules pack asks a reviewer to approve each link with terms of its own; the demo deal needs one that does not.')
  // the investors walk the pack's own steps before the deal; a step the seed does not know is refused here (Codex r1 #5)
  const unknown = stepsBeforeDeal(pack).filter((k) => !WALKED.includes(k))
  if (unknown.length) out.push(`The current rules pack has steps before the deal that the demo deal does not walk: ${unknown.join(', ')}.`)
  // the investors sign at the pack's income threshold, which a statement takes only as at most 15 digits (Codex r2 #4)
  if (stepsBeforeDeal(pack).includes('statement') && BigInt(pack.thresholds.hnw_income_minor).toString().length > STATEMENT_DIGITS)
    out.push("The current rules pack's income threshold is longer than a statement's amount can be, so the demo investors cannot sign at it.")
  // self-test review 2026-11-24: each deal setting the scenario's steps depend on is checked here, not found failing half-way
  const cfg = (
    await c.query<{ enabled_structures: string[]; min_commitment_floor_minor: string; content_approval_in_sandbox: boolean; link_fee_max_bps: number }>(
      'SELECT enabled_structures, min_commitment_floor_minor::text, content_approval_in_sandbox, link_fee_max_bps FROM deal_config WHERE id = 1',
    )
  ).rows[0]!
  if (!cfg.enabled_structures.includes(DEMO_STRUCTURE))
    out.push('The deal settings do not allow the UK bare trust structure, which the demo deals use.')
  const smallest = demoScenario.investors.reduce((m, x) => (x.commitmentMinor < m ? x.commitmentMinor : m), demoScenario.investors[0]!.commitmentMinor)
  if (BigInt(cfg.min_commitment_floor_minor) > smallest)
    out.push(`The deal settings' minimum commitment is above ${money(smallest, DEMO_CURRENCY)}, the smallest commitment in the demo deal.`)
  if (cfg.content_approval_in_sandbox)
    out.push('The deal settings ask for promotion approval before launch in the sandbox; the demo deal has no approver to give it.')
  if (cfg.link_fee_max_bps < demoScenario.link.fee.bps)
    out.push(`The deal settings cap a link's lead fee below ${percent(demoScenario.link.fee.bps)}, the demo link's fee.`)
  const fee = (await c.query('SELECT 1 FROM fee_config LIMIT 1')).rowCount
  if (!fee && !(await sampleFeeBy(c, null))) out.push('No platform fee is set and there is no admin to set the sample one. Set the platform fee first.')
  // the closed deal (plan 05 §8.6): Goten takes a narrower platform fee than Bulma's settings do, and would refuse it only at closing
  const goten = gotenFeeRefusals(await platformFeeNow(c))
  if (goten.length) out.push(`The platform fee settings are outside what Goten can calculate, which the closed demo deal needs: ${goten.join(' ')}`)
  const sheet = (await c.query<{ needs_deed: boolean }>("SELECT needs_deed FROM document_template WHERE kind = 'deal_sheet' ORDER BY version DESC LIMIT 1"))
    .rows[0]
  if (sheet?.needs_deed) out.push('The deal sheet must be signed as a deed outside this site; the demo investors sign on it.')
  const held = await c.query(`SELECT 1 FROM compliance_hold WHERE level = 'instance' AND released_at IS NULL AND applied_at >= ${REAL_SINCE} LIMIT 1`)
  if (held.rowCount) out.push('A compliance hold covers the whole instance, so no deal can go ahead. Release it first.')
  return out
}

/** The platform fee the demo deals will freeze: the operator's current one, or the sample the seed sets. */
async function platformFeeNow(c: Q): Promise<FeeConfig> {
  const f = (
    await c.query<{ rate_bps: number; min_minor: string; max_minor: string; surcharge_threshold_minor: string; surcharge_bps: number }>(
      'SELECT rate_bps, min_minor::text, max_minor::text, surcharge_threshold_minor::text, surcharge_bps FROM fee_config ORDER BY version DESC LIMIT 1',
    )
  ).rows[0]
  if (!f) return SAMPLE_PLATFORM_FEE
  return {
    rate_bps: f.rate_bps,
    min_minor: BigInt(f.min_minor),
    max_minor: BigInt(f.max_minor),
    surcharge_threshold_minor: BigInt(f.surcharge_threshold_minor),
    surcharge_bps: f.surcharge_bps,
  }
}

/** What Goten would say to the closed deal's own request under this platform fee: the same request the export will make. */
function gotenFeeRefusals(platformFee: FeeConfig): string[] {
  const b = buildRequest({
    handoffId: 'ho_demo_check',
    dealId: randomUUID(),
    deal: {
      currency: DEMO_CURRENCY,
      instrument: 'equity',
      sharePriceMicros: BigInt(DEMO_TERMS.share_price_micros),
      pricePlaceholder: false,
      capMinor: BigInt(DEMO_TERMS.allocation_minor),
      minimumMinor: 0n,
      platformFee,
      payer: DEMO_FEE_PAYER,
    },
    people: demoScenario.closedDeal.investors.map((h, i) => ({
      participation: randomUUID(),
      joinSeq: i + 1,
      outcome: 'active',
      referenced: true,
      allocates: true,
      fee: demoScenario.link.fee,
      carryBps: demoScenario.link.carryBps,
      commitment: h.commitmentMinor,
      due: h.receivedMinor,
      held: h.receivedMinor,
      scheme: 'none',
      name: h.mailbox,
      email: null,
    })),
  })
  return b.ok ? [] : b.errors
}

/** Who the sample fee is recorded as set by: the admin who started the run, or else the first ordinary admin. */
async function sampleFeeBy(c: Q, by: string | null): Promise<string | null> {
  if (by) return by
  const r = await c.query<{ user_id: string }>(
    "SELECT g.user_id FROM role_grant g JOIN user_account u ON u.id = g.user_id WHERE g.role = 'admin' AND u.demo_run IS NULL AND u.disabled_at IS NULL ORDER BY g.created_at, g.user_id LIMIT 1",
  )
  return r.rows[0]?.user_id ?? null
}

/** Owner 2026-11-23: on an instance that never set a platform fee, the seed sets a sample one, audited as the demo's. */
async function ensurePlatformFee(db: Db, k: Keyring, runId: string, by: string | null): Promise<boolean> {
  return tx(db, async (c) => {
    await demoStepAllowed(c, runId)
    if ((await c.query('SELECT 1 FROM fee_config LIMIT 1')).rowCount) return false
    const who = await sampleFeeBy(c, by)
    if (!who) throw new Error('No platform fee is set and there is no admin to set the sample one.')
    const f = SAMPLE_PLATFORM_FEE
    if (feeConfigErrors(f).length) throw new Error('the sample platform fee is not valid')
    // version 1: an admin setting the first fee at the same moment makes this fail on the version, and the run is retired
    await c.query(
      'INSERT INTO fee_config (id, version, rate_bps, min_minor, max_minor, surcharge_threshold_minor, surcharge_bps, changed_by) VALUES ($1, 1, $2, $3, $4, $5, $6, $7)',
      [randomUUID(), f.rate_bps, String(f.min_minor), String(f.max_minor), String(f.surcharge_threshold_minor), f.surcharge_bps, who],
    )
    await appendAudit(c, k, { actor: by ?? 'system', action: 'demo.sample_fee', entity: runId })
    return true
  })
}

/**
 * R-DEMO-07: the run's rules pack, made from the current one with the three sample texts. A run whose demo pack would be
 * the same as one already stored takes that one, so retried runs do not pile up versions. The launch binds it (d2.ts).
 */
export async function installDemoPack(db: Db, k: Keyring, runId: string, by: string | null): Promise<string> {
  return tx(db, async (c) => {
    await demoStepAllowed(c, runId)
    const { pack } = await activePack(c)
    const key = demoPackKey(pack.regime)
    const stored = (await c.query<{ id: string; version: number; content_sha256: string }>('SELECT id, version, content_sha256 FROM regime_pack WHERE key = $1 AND demo_only', [key])).rows
    // stored as parsed, so compared as parsed
    const demo = (version: number) => {
      const parsed = parsePack(demoPackContent(pack, version))
      if (!parsed.pack) throw new Error(`the demo rules pack does not load: ${parsed.errors.join('; ')}`)
      return parsed.pack
    }
    let id = stored.find((r) => r.content_sha256 === packSha256(demo(r.version)))?.id
    if (!id) {
      const version = Math.max(0, ...(await c.query<{ version: number }>('SELECT version FROM regime_pack WHERE key = $1', [key])).rows.map((r) => r.version)) + 1
      id = await insertPack(c, demo(version), { builtIn: false, by, demoOnly: true })
      await appendAudit(c, k, { actor: by ?? 'system', action: 'pack.added', entity: id, detail: { demo_run: runId } })
    }
    await c.query('UPDATE demo_run SET pack_id = $2 WHERE id = $1', [runId, id])
    return id
  })
}

/** One demo account signed in through the login route, calling the routes as its browser would; `who` null is someone with a mailed link and no account. */
class Caller {
  private cookie = ''
  private csrf = ''
  private readonly app: FastifyInstance
  private readonly ip: string
  private readonly who: { email: string; password: string; mfaSecret?: Buffer } | null
  constructor(app: FastifyInstance, ip: string, who: { email: string; password: string; mfaSecret?: Buffer } | null) {
    this.app = app
    this.ip = ip
    this.who = who
  }

  async signIn(): Promise<void> {
    if (!this.who) throw new Error('demo step sign-in: no account')
    const { email, password, mfaSecret } = this.who
    const code = mfaSecret ? codeAt(mfaSecret, stepOf(Date.now())) : undefined
    const r = await this.send('POST', '/api/login', { email, password, ...(code ? { code } : {}) })
    this.cookie = `bulma_session=${r.cookies.find((c) => c.name === 'bulma_session')!.value}`
    this.csrf = (r.json() as { csrf: string }).csrf
  }

  /**
   * Signs in the first time, and again only when the session has ended. With the real clock a run never outlives a session, so this adds no
   * sign-in (and no two-step code used twice); the export moves its clock by days between investors (plan 05 §5.6).
   */
  async keepSignedIn(): Promise<void> {
    const r = await this.app.inject({ method: 'GET', url: '/api/session', remoteAddress: this.ip, headers: { cookie: this.cookie } })
    if (r.statusCode !== 200) await this.signIn()
  }

  async call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PUT', url: string, body?: object, extraCookie?: string): Promise<T> {
    return (await this.send(method, url, body, extraCookie)).json() as T
  }

  async upload(url: string, bytes: Buffer, headers: Record<string, string> = {}): Promise<void> {
    await this.send('POST', url, bytes, undefined, headers)
  }

  /** The response, or an error naming the route and its refusal: the run's failure says which step stopped it. */
  async send(
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    body?: object | Buffer,
    extraCookie?: string,
    headers: Record<string, string> = {},
  ): Promise<LightMyRequestResponse> {
    const cookies = [this.cookie, extraCookie].filter(Boolean).join('; ')
    const r = await this.app.inject({
      method,
      url,
      remoteAddress: this.ip,
      headers: {
        ...(this.csrf ? { 'x-csrf-token': this.csrf } : {}),
        ...(cookies ? { cookie: cookies } : {}),
        ...(Buffer.isBuffer(body) ? { 'content-type': 'application/octet-stream' } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { payload: body as object }),
    })
    if (r.statusCode !== 200) {
      let why = ''
      try {
        why = String((r.json() as { error?: unknown }).error ?? '')
      } catch {
        why = ''
      }
      throw new Error(`demo step ${method} ${url.split('?')[0]} refused (${r.statusCode})${why ? `: ${why.slice(0, 300)}` : ''}`)
    }
    return r
  }
}

/** R-DEMO-03: every generated file says on each page that it is a fictional sample. */
export const SAMPLE_MARK = 'SAMPLE — fictional'
const samplePdf = (what: string, whose: string) =>
  renderPdf(
    [
      { text: SAMPLE_MARK, bold: true, boxed: true, size: 14 },
      { text: `${what} for ${whose}.` },
      { text: 'Made by the demo deal of a Bulma sandbox. Not a real document; no real person is named in it.' },
    ],
    `${SAMPLE_MARK}: ${what}`,
  )

const DEMO_STRUCTURE = 'uk_bare_trust'
/** £1.50 a share, at most £250,000. No minimum of its own: the operator's floor applies, which the refusals have checked is at most the smallest commitment. */
const DEMO_TERMS = { share_price_micros: '1500000', allocation_minor: '25000000' } as const
/** The lead pays the platform fee: what each investor sees invested is the commitment itself, not an estimate that moves with whatever fee the operator set. */
const DEMO_FEE_PAYER = 'lead'

interface DemoCompany {
  company: string
  registrationNumber: string
  contact: string
  contactEmail: string
}

const isoDay = (daysAhead: number) => new Date(Date.now() + daysAhead * 86_400_000).toISOString().slice(0, 10)

/** The six parts of a deal, for a company of the demo; `parts` picks which are filled (a draft can stop part-way). */
function demoDraft(o: DemoCompany & { syndicateId: string; lead: DemoAccount }, parts: 'all' | 'some') {
  const basics = {
    structure: DEMO_STRUCTURE,
    deal_type: 'primary',
    name: `${o.company.replace(/ Ltd$/, '')} round`,
    syndicate: { mode: 'existing', id: o.syndicateId },
  }
  // registration number and address are filled even when the operator does not require them, so a setting that does
  // never stops the seed (self-test review 2026-11-24); both are visibly fictional
  const company = {
    legal_name: o.company,
    contact_name: o.contact,
    contact_email: o.contactEmail,
    jurisdiction: 'England and Wales',
    registration_number: o.registrationNumber,
    address: '1 Sample Street, Fictional Town',
  }
  if (parts === 'some') return { basics, company }
  return {
    basics,
    company,
    terms: {
      currency: DEMO_CURRENCY,
      instrument: 'equity',
      ...DEMO_TERMS,
      pre_money_minor: '400000000',
      voter: 'lead',
      target_close: isoDay(90),
    },
    files: {},
    economics: {
      default_carry_bps: demoScenario.link.carryBps,
      recipients: [{ kind: 'person', first_name: 'Bulma', last_name: 'Briefs', email: o.lead.email, share_bps: 10_000 }],
      fee_payer: DEMO_FEE_PAYER,
    },
    attestations: { board_and_shareholders: true },
  }
}

interface Seeded {
  runId: string
  accounts: DemoAccounts
  sampleFee: boolean
  deals: { live: string; draft: string; inReview: string; closed: string }
}

/** Where the export moves its clock (plan 05 §8.4), besides before each investor of the live deal. */
export type DemoMoment = 'closing' | 'other_deals'

/** How long the seed waits for a mailed link: one flush sends at most 200, so a full outbox takes a few rounds. */
const MAIL_WAIT_MS = 30_000

/**
 * The link last mailed to one address of this run (R-DEMO-05: an ordinary deal's company may have mail waiting too). Neither
 * the error nor any log line carries the token or the mail.
 */
export async function mailedToken(db: Q, to: string, page: 'investee' | 'controller', waitMs = MAIL_WAIT_MS): Promise<string> {
  const until = Date.now() + waitMs
  for (;;) {
    const r = await db.query<{ token: string | null }>(
      'SELECT substring(body from $2) AS token FROM sandbox_outbox WHERE to_address = $1 AND body ~ $2 ORDER BY created_at DESC, id DESC LIMIT 1',
      [to, `/${page}\\?token=([A-Za-z0-9_-]{20,200})`],
    )
    if (r.rows[0]?.token) return r.rows[0].token
    if (Date.now() >= until) throw new Error(`demo step ${page} link: no mail with the link arrived`)
    await new Promise((done) => setTimeout(done, 100))
  }
}

/** A step's answer is not what the scenario says: the run stops rather than show something else. */
function expectStep(ok: boolean, step: string, got: unknown): asserts ok {
  if (!ok) throw new Error(`demo step ${step}: ${JSON.stringify(got).slice(0, 300)}`)
}

/**
 * R-DEMO-03: adds the demo, or throws `Refused` before anything is made. One run: the accounts, the lead's syndicate, the
 * earlier deal from its launch to closed (plan 05 §8.3), then the lead's other three deals, then the live deal's four
 * investors each to their step, the longest in their step first. Any failure retires the run (`runDemo`).
 */
export async function seedDemo(
  app: FastifyInstance,
  db: Db,
  k: Keyring,
  o: {
    by: string | null
    via: DemoVia
    /** P's export only: moves its clock to the investor's day before they are walked. The seed itself has no clock. */
    beforeInvestor?: (x: DemoInvestor) => Promise<void>
    /** P's export only, as `beforeInvestor`: before the earlier deal closes, and before the other deals are made. */
    beforeMoment?: (m: DemoMoment) => Promise<void>
  },
): Promise<Seeded> {
  // set by buildServer: a failed run's files leave the sandbox's in-memory store too
  const drop = (app as FastifyInstance & { dropSandboxFiles?: DropFiles }).dropSandboxFiles
  // a run left adding because its own clean-up failed is retired first (Codex r2 #3)
  await recoverDemoRun(db, k, drop)
  const refusals = await demoSeedRefusals(db)
  if (refusals.length) throw new Refused(refusals.join(' '))
  let accounts: DemoAccounts | undefined
  let sampleFee = false
  const ids: Record<string, string> = {}
  const s = demoScenario
  const past = s.closedDeal
  const caller = (n: number, who: ConstructorParameters<typeof Caller>[2]) => new Caller(app, `127.0.44.${n}`, who)
  let lead!: Caller
  let reviewer!: Caller
  let second!: Caller
  const investors: Array<{ c: Caller; who: DemoAccount; plan: DemoInvestor; entity?: string }> = []
  const acc = () => accounts!
  const inPast = past.investors.map((h) => ({ h, i: s.investors.findIndex((x) => x.mailbox === h.mailbox) }))

  const runId = await runDemo(db, k, { by: o.by, via: o.via, drop }, [
    async (run) => {
      accounts = await addDemoAccounts(db, k, run, o.by)
      sampleFee = await ensurePlatformFee(db, k, run, o.by)
      await installDemoPack(db, k, run, o.by)
      lead = caller(1, acc().lead)
      reviewer = caller(2, acc().reviewer)
      second = caller(3, acc().secondReviewer)
      s.investors.forEach((plan, i) => investors.push({ c: caller(10 + i, acc().investors[i]!), who: acc().investors[i]!, plan }))
    },
    // the lead: own entity, checked, and the syndicate; then the earlier deal through review
    async (run) => {
      await staffSignedIn()
      const entity = await individual(lead, s.lead.name, 'SAMPLE01')
      await passKyc(lead, entity)
      ids.syndicate = (await lead.call<{ id: string }>('POST', '/api/syndicates', { name: s.syndicate.name, lead_entity_id: entity })).id
      ids.closed = await submittedDeal({ ...past, contactEmail: demoEmail(run, past.mailbox) })
      ids.pastLink = await launched(ids.closed, past.link.name)
    },
    companyPapers,
    async () => {
      const token = await linkToken(ids.closed!, ids.pastLink!)
      for (const { i } of inPast) await accept(investors[i]!, token)
    },
    ...inPast.map(({ h, i }) => async (run: string) => {
      const p = await walk(run, investors[i]!, ids.closed!, h.commitmentMinor, 'funded', h.receivedMinor)
      ids[`past:${h.mailbox}`] = p
    }),
    async () => {
      await o.beforeMoment?.('closing')
      await staffSignedIn()
      await finalAmounts(ids.closed!)
    },
    () => paidAndClosed(ids.closed!),
    // the live deal through review, and the lead's other two: one stops in draft, one waits for review
    async (run) => {
      await o.beforeMoment?.('other_deals')
      await staffSignedIn()
      ids.live = await submittedDeal({ ...s.investee, contactEmail: demoEmail(run, s.investee.mailbox) })
      ids.link = await launched(ids.live, s.link.name)
    },
    async (run) => {
      for (const d of s.otherDeals) {
        const company = { ...d, contact: 'Sample Contact', contactEmail: demoEmail(run, `contact-${d.stop}`) }
        if (d.stop === 'draft') {
          ids.draft = (await lead.call<{ id: string }>('POST', '/api/deals', {})).id
          await lead.call('PUT', `/api/deals/${ids.draft}/draft`, demoDraft({ ...company, syndicateId: ids.syndicate!, lead: acc().lead }, 'some'))
        } else ids.inReview = await submittedDeal(company)
      }
    },
    // each investor in through the lead-fee link, in the scenario's order: the lead's list shows them in the order they came
    async () => {
      const token = await linkToken(ids.live!, ids.link!)
      for (const x of investors) await accept(x, token)
    },
    // then one investor at a time, walked to their stop, the longest in their step first: each one's last step comes after
    // everything the earlier ones did, so the export's clock gives each the days of the scenario (plan 05 §5.6)
    ...[...s.investors.keys()]
      .sort((i, j) => s.investors[j]!.daysAtStep - s.investors[i]!.daysAtStep)
      .map((i) => async (run: string) => {
        const x = investors[i]!
        await o.beforeInvestor?.(x.plan)
        await walk(run, x, ids.live!, x.plan.commitmentMinor, x.plan.stage)
      }),
  ])
  return { runId, accounts: acc(), sampleFee, deals: { live: ids.live!, draft: ids.draft!, inReview: ids.inReview!, closed: ids.closed! } }

  async function staffSignedIn(): Promise<void> {
    for (const c of [lead, reviewer, second]) await c.keepSignedIn()
  }

  /** A person's own entity with its three sample files. */
  async function individual(c: Caller, name: string, taxId: string): Promise<string> {
    const { id } = await c.call<{ id: string }>('POST', '/api/entities', {
      type: 'individual',
      fields: { full_name: name, address: '1 Sample Street, Fictional Town', tax_residence: 'UK', tax_id: taxId },
      parties: [],
    })
    for (const [requirement, what] of [
      ['identity_proof', 'Proof of identity'],
      ['address_proof', 'Proof of address'],
      ['source_of_wealth', 'Source of wealth'],
    ] as const)
      await c.upload(
        `/api/entities/${id}/files?requirement=${requirement}&name=${encodeURIComponent(`sample-${requirement}.pdf`)}`,
        await samplePdf(what, name),
      )
    return id
  }

  /** The check sent in, returning its id: the review queue lists only the first 200, so it is not looked for there. */
  async function askKyc(c: Caller, entity: string): Promise<string> {
    return (await c.call<{ id: string }>('POST', `/api/entities/${entity}/kyc`, { path: 'manual', confirm_true: true })).id
  }
  async function passKyc(c: Caller, entity: string): Promise<void> {
    const id = await askKyc(c, entity)
    await reviewer.keepSignedIn()
    await reviewer.call('POST', `/api/review/kyc/${id}/decide`, { decision: 'approve' })
  }

  /** Approved, launched, and a link with the scenario's lead fee opened, as the default link has none. Returns the link's id. */
  async function launched(deal: string, label: string): Promise<string> {
    const sha = (await reviewer.call<{ latest_sha256: string }>('GET', `/api/review/deals/${deal}`)).latest_sha256
    await reviewer.call('POST', `/api/review/deals/${deal}/approve`, { reviewed_sha256: sha })
    const approved = (await lead.call<{ approved_sha256: string }>('GET', `/api/deals/${deal}`)).approved_sha256
    await lead.call('POST', `/api/deals/${deal}/launch`, { confirm: true, content_sha256: approved })
    const policy = await lead.call<{ text: { version: number; sha256: string } }>('GET', `/api/deals/${deal}/invitee-policy`)
    await lead.call('POST', `/api/deals/${deal}/invitee-policy`, { version: policy.text.version, sha256: policy.text.sha256 })
    const made = await lead.call<{ id: string }>('POST', `/api/deals/${deal}/links`, {
      kind: 'open',
      label,
      carry_bps: s.link.carryBps,
      fee: s.link.fee,
      reason: 'The lead fee of the demo deal.',
      confirm: true,
    })
    return made.id
  }

  async function linkToken(deal: string, link: string): Promise<string> {
    const { url } = await lead.call<{ url: string }>('GET', `/api/deals/${deal}/links/${link}/url`)
    return new URLSearchParams(url.split('?')[1] ?? '').get('token')!
  }

  async function accept(x: (typeof investors)[number], token: string): Promise<void> {
    await x.c.keepSignedIn()
    const opened = await x.c.send('POST', '/api/invite/open', { token })
    const invite = `bulma_invite=${opened.cookies.find((c) => c.name === 'bulma_invite')!.value}`
    const accepted = await x.c.call<{ results: Array<{ result: string }> }>('POST', '/api/invite/accept', {}, invite)
    if (accepted.results[0]?.result !== 'invited') throw new Error(`demo step invite: ${accepted.results[0]?.result ?? 'nothing to accept'}`)
  }

  /** Plan 05 §8.3 step 2: the company's contact and the person who controls it, each through their own mailed link, and both checked. */
  async function companyPapers(run: string): Promise<void> {
    const deal = ids.closed!
    const contact = caller(4, null)
    const token = await mailedToken(db, demoEmail(run, past.mailbox), 'investee')
    const { required } = await contact.call<{ required: string[] }>('POST', '/api/investee/view', { token })
    for (const r of required)
      await contact.upload(`/api/investee/files?requirement=${r}&name=sample-${r}.pdf`, await samplePdf(`Company document (${r})`, past.company), {
        'x-investee-token': token,
      })
    await contact.call('POST', '/api/investee/submit', { token, needs_notarised_signature: false })
    const check = (await reviewer.call<{ investee: { check_sha256: string } }>('GET', `/api/review/deals/${deal}`)).investee.check_sha256
    await reviewer.call('POST', `/api/review/deals/${deal}/investee/approve`, { reviewed_sha256: check })

    const email = demoEmail(run, past.controller.mailbox)
    const { id } = await lead.call<{ id: string }>('POST', `/api/deals/${deal}/controllers`, {
      name: past.controller.name,
      email,
      kind: 'controller', // counts whatever share the rules pack asks an owner to be over
      ownership_bps: past.controller.ownershipBps,
    })
    await lead.call('POST', `/api/deals/${deal}/controllers/${id}/link`, {})
    const person = caller(5, null)
    const own = await mailedToken(db, email, 'controller')
    const asked = await person.call<{ required: string[] }>('POST', '/api/controller/view', { token: own })
    for (const r of asked.required)
      await person.upload(`/api/controller/files?requirement=${r}&name=sample-${r}.pdf`, await samplePdf(`Identity check (${r})`, past.controller.name), {
        'x-controller-token': own,
      })
    await person.call('POST', '/api/controller/submit', { token: own, details_confirmed: true })
    const list = await reviewer.call<{ list_sha256: string; people: Array<{ id: string; reviewed_sha256: string }> }>(
      'GET',
      `/api/review/deals/${deal}/controllers`,
    )
    const seen = list.people.find((p) => p.id === id)!
    await reviewer.call('POST', `/api/review/deals/${deal}/controllers/${id}/decide`, {
      decision: 'approve',
      reason: null,
      reviewed_sha256: seen.reviewed_sha256,
    })
    await reviewer.call('POST', `/api/review/deals/${deal}/controllers/confirm`, { list_sha256: list.list_sha256 })
  }

  /**
   * One investor on one deal, to `stage`: qualified with an entity and a KYC check the first time, all three carried over to a
   * second deal; a commitment; then, by the stop, signed and paid. Returns the participation.
   */
  async function walk(run: string, x: (typeof investors)[number], deal: string, commitment: bigint, stage: DemoStage, receives?: bigint): Promise<string> {
    await x.c.keepSignedIn()
    const known = x.entity !== undefined
    if (!known) await qualify(x.c, db, run, x.who.name)
    const entity = (x.entity ??= await individual(x.c, x.who.name, 'SAMPLE02'))
    const amount = String(commitment)
    const q = await x.c.call<{ due_minor: string; terms_link_id: string }>('POST', `/api/my/deals/${deal}/quote`, { commitment_minor: amount })
    await x.c.call('POST', `/api/my/deals/${deal}/commit`, {
      entity_id: entity,
      commitment_minor: amount,
      quoted_due_minor: q.due_minor,
      terms_link_id: q.terms_link_id,
    })
    const p = (await x.c.call<{ participations: Array<{ id: string }> }>('GET', `/api/my/deals/${deal}`)).participations[0]!.id
    // the reviewer passes every check but Krillin's
    if (stage === 'kyc_in_review') {
      await askKyc(x.c, entity)
      return p
    }
    if (!known) await passKyc(x.c, entity)
    // Goku and Tien sign and see how to pay; Tien's money is recorded
    if (stage === 'to_sign') return p
    const sheet = await x.c.call<{ document_sha256: string }>('GET', `/api/my/participations/${p}/deal-sheet`)
    await x.c.call('POST', `/api/my/participations/${p}/sign`, { agree: true, signed_name: x.who.name, document_sha256: sheet.document_sha256 })
    // as the payment page does: a receiving account not yet seen is confirmed first, then the details are issued
    const first = await x.c.call<{ acknowledge?: boolean; account_sha256?: string }>('GET', `/api/my/participations/${p}/instructions`)
    if (first.acknowledge) await x.c.call('POST', `/api/my/participations/${p}/acknowledge-account`, { account_sha256: first.account_sha256 })
    const pay = await x.c.call<{ due_minor?: string }>('GET', `/api/my/participations/${p}/instructions`)
    if (!pay.due_minor) throw new Error('demo step payment details: none were issued')
    if (receives !== undefined) expectStep(pay.due_minor === String(receives), 'payment details', pay.due_minor)
    if (stage === 'funded') {
      await reviewer.keepSignedIn()
      await reviewer.call('POST', `/api/review/participations/${p}/receipts`, {
        amount_minor: pay.due_minor,
        received_on: isoDay(0),
        payer_name: x.who.name,
        payer_account: DEMO_PAYER_ACCOUNT,
      })
    }
    return p
  }

  /** Plan 05 §8.3 steps 4 and 5: closing asked for and started, Goten's allocation, and the lead's confirmation of what the page shows. */
  async function finalAmounts(deal: string): Promise<void> {
    await lead.call('POST', `/api/deals/${deal}/request-closing`, { confirm: true })
    const { open } = await lead.call<{ open: number }>('GET', `/api/deals/${deal}/closing-decisions`)
    expectStep(open === 0, 'closing decisions', { open })
    const started = await reviewer.call<{ state: string }>('POST', `/api/review/deals/${deal}/start-closing`, {})
    expectStep(started.state === 'closing', 'start closing', started)
    const request = await reviewer.call<{ file: string }>('POST', `/api/review/deals/${deal}/handoff`, {})
    const taken = await reviewer.call<{ accepted: boolean; can_close?: boolean }>('POST', `/api/review/deals/${deal}/handoff/result`, {
      file: await realGoten(request.file),
    })
    expectStep(taken.accepted && taken.can_close === true, 'allocation result', taken)
    const { proposal, refusal } = await lead.call<{
      refusal: string | null
      proposal: {
        handoff_id: string
        projection_hash: string
        result_hash: string
        wire_minor: string
        lines: Array<{ participation: string; invested_minor: string; micro_shares: string | null; refund_due_minor: string }>
      } | null
    }>('GET', `/api/deals/${deal}/final-amounts`)
    expectStep(proposal !== null && refusal === null, 'final amounts', { refusal })
    for (const h of past.investors) {
      const l = proposal.lines.find((x) => x.participation === ids[`past:${h.mailbox}`])
      expectStep(
        l?.invested_minor === String(h.commitmentMinor) && l.micro_shares === String(h.shares * 1_000_000n) && l.refund_due_minor === '0',
        `final amounts of ${h.mailbox}`,
        l ?? null,
      )
    }
    expectStep(proposal.wire_minor === String(past.wireMinor), 'final amounts', { wire_minor: proposal.wire_minor })
    await lead.call('POST', `/api/deals/${deal}/final-amounts/confirm`, {
      handoff_id: proposal.handoff_id,
      projection_hash: proposal.projection_hash,
      result_hash: proposal.result_hash,
    })
  }

  /** Plan 05 §8.3 steps 6 to 8: the company's account, the release sheet two people sign off, the payout, the certificates, the close. */
  async function paidAndClosed(deal: string): Promise<void> {
    const advance = async (from: string, to: string) => {
      const r = await reviewer.call<{ stage: string }>('POST', `/api/review/deals/${deal}/closing-tasks/advance`, { stage: from })
      expectStep(r.stage === to, `closing task ${from}`, r)
    }
    await advance('company_papers', 'signing')
    const bank = await lead.call<{ version: number }>('POST', `/api/deals/${deal}/investee-bank`, { holder: past.company, account_fields: past.bank })
    await reviewer.call('POST', `/api/review/deals/${deal}/investee-bank/${bank.version}/decide`, {
      decision: 'verify',
      note: 'Checked with the fictional company by phone, for the demo.',
    })
    await advance('signing', 'payout')
    const { draft } = await reviewer.call<{ draft: { snapshot_hash: string; bank_version: number; amount_minor: string } | null }>(
      'GET',
      `/api/review/deals/${deal}/release-sheet`,
    )
    expectStep(draft?.amount_minor === String(past.wireMinor), 'release sheet', { amount_minor: draft?.amount_minor })
    const sheet = await reviewer.call<{ id: string }>('POST', `/api/review/deals/${deal}/release-sheet`, {
      snapshot_hash: draft!.snapshot_hash,
      bank_version: draft!.bank_version,
      amount_minor: draft!.amount_minor,
    })
    await second.call('POST', `/api/review/release-sheets/${sheet.id}/approve`, {})
    // a payout with something out of order is recorded too, as one to sort out: here that stops the run
    const paid = await reviewer.call<{ state: string; exception: string[] | null }>('POST', `/api/review/deals/${deal}/payout`, {
      paid_on: isoDay(0),
      amount_minor: String(past.wireMinor),
      evidence: 'Sample bank confirmation, for the demo. No money moved.',
      submission_id: randomUUID(),
    })
    expectStep(paid.state === 'settled' && paid.exception === null, 'payout', paid)
    await reviewer.upload(
      `/api/review/deals/${deal}/signed-agreement?name=${encodeURIComponent('sample-signed-agreement.pdf')}`,
      await samplePdf('Signed investment agreement', past.company),
    )
    const sent = await reviewer.call<{ sent: number }>('POST', `/api/review/deals/${deal}/documents/send`, {})
    expectStep(sent.sent === past.investors.length, 'certificates', sent)
    const closed = await reviewer.call<{ state: string }>('POST', `/api/review/deals/${deal}/close`, {})
    expectStep(closed.state === 'closed', 'close', closed)
  }

  async function submittedDeal(c: DemoCompany): Promise<string> {
    const id = (await lead.call<{ id: string }>('POST', '/api/deals', {})).id
    await lead.call('PUT', `/api/deals/${id}/draft`, demoDraft({ ...c, syndicateId: ids.syndicate!, lead: acc().lead }, 'all'))
    await lead.upload(
      `/api/deals/${id}/files?kind=legal&name=${encodeURIComponent('sample-subscription-terms.pdf')}`,
      await samplePdf('Subscription terms', c.company),
    )
    await lead.call('POST', `/api/deals/${id}/submit`, {})
    return id
  }
}

/** The steps the seed's investors know how to walk before the deal. */
const WALKED: readonly StepKind[] = ['statement', 'assessment', 'warning_block']
const stepsBeforeDeal = (p: RegimePack): StepKind[] => {
  const kinds = p.steps.map((s) => s.kind)
  const at = kinds.indexOf('view_deal')
  return at < 0 ? kinds : kinds.slice(0, at)
}

/**
 * Through the eligibility routes, as the screens go, in the order of the run's own rules pack (the one a demo account's
 * eligibility reads): a signed statement at the pack's income threshold, the assessment if the pack has one, the warning.
 * The answers come from that pack, as a person who read the material would give them.
 */
async function qualify(c: Caller, db: Db, run: string, name: string): Promise<void> {
  const pack = await tx(db, async (q) => {
    const id = (await q.query<{ pack_id: string }>('SELECT pack_id FROM demo_run WHERE id = $1', [run])).rows[0]!.pack_id
    return (await packContent(q, id))!
  })
  const shown = async () => (await c.call<{ shown_sha256: string }>('GET', '/api/eligibility')).shown_sha256
  for (const kind of stepsBeforeDeal(pack)) {
    if (kind === 'statement') {
      // exactly at the threshold is always accepted, whatever the rounding (lib/eligibility.ts)
      const income = { yes: true, amount_minor: BigInt(pack.thresholds.hnw_income_minor).toString() } // a padded threshold is the same amount (Codex r2 #4)
      const answers = { category: 'high_net_worth', high_net_worth: { income, net_assets: { yes: false } } }
      await c.call('POST', '/api/eligibility/statement', { answers, signed_name: name, shown_sha256: await shown() })
    } else if (kind === 'assessment') {
      const a = await c.call<{ id: string; questions: Array<{ id: string }> }>('POST', '/api/eligibility/assessment/start', {})
      const chosen = Object.fromEntries(a.questions.map((q) => [q.id, pack.assessment.questions.find((r) => r.id === q.id)!.correct_option]))
      const passed = await c.call<{ passed: boolean }>('POST', '/api/eligibility/assessment/answer', { attempt_id: a.id, answers: chosen })
      if (!passed.passed) throw new Error('demo step eligibility: the assessment was not passed')
    } else if (kind === 'warning_block') {
      await c.call('POST', '/api/eligibility/warning', { kind: 'warning_block', decision: 'continue', shown_sha256: await shown() })
    } else throw new Error(`demo step eligibility: the step ${kind} is not one the demo walks`)
  }
}

/** Where the demo stands, for the instance page: the button shows only in the sandbox with no run adding or added. */
export async function demoState(c: Q): Promise<'none' | 'adding' | 'added' | null> {
  const mode = (await c.query<{ mode: string }>('SELECT mode FROM instance_profile WHERE id = 1')).rows[0]!.mode
  if (mode !== 'sandbox') return null
  const r = await c.query<{ state: 'adding' | 'added' }>("SELECT state FROM demo_run WHERE state IN ('adding', 'added')")
  return r.rows[0]?.state ?? 'none'
}

/** R-DEMO-08: the accounts to sign in as, shown once. Not the reviewers: they were made for the run alone and are already retired. */
export const demoSignIns = (a: DemoAccounts) => [
  { as: 'Lead', name: a.lead.name, email: a.lead.email, password: a.lead.password },
  ...a.investors.map((x) => ({ as: 'Investor', name: x.name, email: x.email, password: x.password })),
]

/**
 * R-DEMO-03: the instance page's "Add demo deal". The passwords go back in this one answer and are kept nowhere else (every
 * answer is sent `no-store`, app.ts). The real mode is refused by `demoSeedRefusals` with its reason.
 */
export function registerDemo(app: FastifyInstance, d: { db: Db; k: Keyring }) {
  app.post('/api/demo-deal', { config: { gate: 'canAdministerInstance' as const } }, async (req) => {
    const s = await seedDemo(app, d.db, d.k, { by: req.user!.id, via: 'button' })
    return { sign_ins: demoSignIns(s.accounts), sample_fee: s.sampleFee }
  })
}

/**
 * R-DEMO-03, R-DEMO-08: `BULMA_DEMO_DEAL=1` at start-up calls the same seed in-process: no route, no sign-in skipped. The
 * passwords go to a file only the process user can read; the log names the file, never a password. Ignored in the real
 * mode, and a restart with the demo already added adds nothing: either way one log line says why. Returns that line.
 */
export async function demoOnStart(app: FastifyInstance, db: Db, k: Keyring, o: { flag: string | undefined; file: string }): Promise<string | null> {
  if (o.flag !== '1') return null
  let s: Seeded
  try {
    s = await seedDemo(app, db, k, { by: null, via: 'env' })
  } catch (e) {
    if (e instanceof Refused) return `BULMA_DEMO_DEAL is ignored: ${e.message}`
    return `BULMA_DEMO_DEAL: adding the demo deal failed and the run was retired: ${e instanceof Error ? e.message : String(e)}`
  }
  const lines = demoSignIns(s.accounts).map((x) => `${x.as}\t${x.name}\t${x.email}\t${x.password}`)
  try {
    // a file left by an earlier run may be readable by others: it goes, and the new one is made private from the start
    await rm(o.file, { force: true })
    await writeFile(o.file, `# Bulma demo deal: sign-ins (sandbox only, fictional)\n${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' })
  } catch (e) {
    return `BULMA_DEMO_DEAL: the demo deal was added, but the sign-ins could not be written to ${o.file} (${(e as { code?: string }).code ?? 'error'})`
  }
  return `BULMA_DEMO_DEAL: the demo deal was added; the sign-ins are in ${o.file}`
}
