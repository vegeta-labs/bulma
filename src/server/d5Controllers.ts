// The company's controllers and their identity checks (decision R22, R-INV-02, R-CLS-01; tech design §8.3). No account: each
// person gets a link of their own, as the company does. The lead lists them and sends the links, and sees only progress
// (R-INV-05, decision R19); a reviewer with no stake confirms the list and decides each check from the files.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { StorageFull } from '../adapters/index.ts'
import {
  CONTROLLER_DOCS,
  controllerCanChange,
  controllerDecisionRefusal,
  controllerDocGaps,
  controllerGaps,
  controllerLinkRefusal,
  controllerListHash,
  controllerNeedsKyc,
  MAX_CONTROLLER_FILES,
  MAX_CONTROLLER_UPLOADS,
  MAX_CONTROLLERS,
  type ControllerFacts,
  type ControllerKind,
  type ControllerStatus,
  type ListedController,
} from '../lib/controllers.ts'
import { addYears } from '../lib/entity.ts'
import { canReviewDeal } from '../lib/gate.ts'
import { investeeLinkOpen, reminderAllowed } from '../lib/investee.ts'
import { thresholds } from '../lib/regimePack.ts'
import { appendAudit } from '../store/audit.ts'
import { tx, type Tx } from '../store/db.ts'
import { reserveAttempt, type SessionUser } from './auth.ts'
import { instanceEpoch } from './d2Files.ts'
import { ALLOWED, FILE_LIMIT, investeeConfig, toLead, type InvesteeDeps } from './d2Investee.ts'
import { activePack, packOf } from './d3Core.ts'
import { hasStake, tellReviewers } from './ledger.ts'
import { Refused, reviewerTx } from './requests.ts'
import { UploadHolds } from './uploadSlots.ts'

type Q = Pick<Tx, 'query'>
const Uuid = z.uuid()
const Hash = z.string().regex(/^[0-9a-f]{64}$/)
const Token = z.string().min(20).max(200)
const NOT_VALID = 'This link has expired or is not valid.'
const DAY_MS = 86_400_000
const REAL_SINCE = "coalesce((SELECT real_since FROM instance_profile WHERE id = 1), '-infinity'::timestamptz)"
/** The list can change until the money has gone: after that nothing it says can matter to this deal. */
const LIST_OPEN = ['in_review', 'approved', 'live', 'closing_requested', 'closing']
const hashLink = (k: InvesteeDeps['k'], token: string) => k.hmac(`controller-link\0${token}`)

interface Row {
  id: string
  investee_id: string
  name: string
  email: string
  kind: ControllerKind
  ownership_bps: number
  status: ControllerStatus
  return_reason: string | null
  last_sent_at: Date | null
  submitted_at: Date | null
  decided_at: Date | null
  decided_real: boolean
  expires_on: string | null
  removed_at: Date | null
}
const COLS = `c.id, c.investee_id, c.name, c.email, c.kind, c.ownership_bps, c.status, c.return_reason, c.last_sent_at, c.submitted_at, c.decided_at,
  (c.decided_at IS NOT NULL AND c.decided_at >= ${REAL_SINCE}) AS decided_real, to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on, c.removed_at`

const listOf = async (q: Q, investee: string, withRemoved = false) =>
  (
    await q.query<Row>(
      `SELECT ${COLS} FROM investee_controller c WHERE c.investee_id = $1 ${withRemoved ? '' : 'AND c.removed_at IS NULL'} ORDER BY c.created_at, c.id`,
      [investee],
    )
  ).rows
const listed = (rows: readonly Row[]): ListedController[] =>
  rows.filter((r) => !r.removed_at).map((r) => ({ id: r.id, name: r.name, email: r.email, kind: r.kind, ownershipBps: r.ownership_bps }))
const filesOf = async (q: Q, controller: string) =>
  (
    await q.query<{ id: string; requirement: string; display_name: string; sha256: string }>(
      "SELECT id, requirement, display_name, sha256 FROM stored_file WHERE scope = 'controller_kyc' AND owner_id = $1 AND removed_at IS NULL ORDER BY created_at, id",
      [controller],
    )
  ).rows
/** What a reviewer looked at: the person as listed and the files they sent. A decision names it. */
const checkHash = (r: Pick<Row, 'id' | 'name' | 'email' | 'kind' | 'ownership_bps'>, files: ReadonlyArray<{ id: string; sha256: string }>) =>
  createHash('sha256')
    .update(
      JSON.stringify({ id: r.id, name: r.name, email: r.email, kind: r.kind, own: r.ownership_bps, files: files.map((f) => `${f.id}:${f.sha256}`).sort() }),
      'utf8',
    )
    .digest('hex')

const investeeOf = async (q: Q, dealId: string) => (await q.query<{ id: string }>('SELECT id FROM investee WHERE deal_id = $1', [dealId])).rows[0]?.id ?? null
const thresholdFor = async (q: Q, dealId: string) => {
  const deal = (await q.query<{ pack_id: string | null }>('SELECT pack_id FROM deal WHERE id = $1', [dealId])).rows[0]
  const pack = (deal && (await packOf(q, deal))) ?? (await activePack(q)).pack
  return thresholds(pack).uboOverBps
}

/** R-CLS-01's facts for the company's controllers, as of `today` (YYYY-MM-DD). No company check, no list: not passed. */
export async function controllerFacts(q: Q, dealId: string, today: string): Promise<ControllerFacts> {
  const investee = await investeeOf(q, dealId)
  const rows = investee ? await listOf(q, investee) : []
  const review = investee
    ? (await q.query<{ list_sha256: string }>('SELECT list_sha256 FROM controller_list_review WHERE investee_id = $1', [investee])).rows[0]
    : undefined
  return {
    confirmedSha: review?.list_sha256 ?? null,
    currentSha: controllerListHash(listed(rows)),
    people: rows.map((r) => ({ kind: r.kind, ownershipBps: r.ownership_bps, status: r.status, decidedReal: r.decided_real, expiresOn: r.expires_on })),
    thresholdBps: await thresholdFor(q, dealId),
    today,
  }
}

export function registerControllers(app: FastifyInstance, d: InvesteeDeps) {
  const pub = { config: { gate: 'public' as const } }
  const verified = { config: { gate: 'verified' as const } }
  const reviewer = { config: { gate: 'canReviewDeals' as const } }
  const holds = new UploadHolds(d.uploadDeadlineMs)
  const downloads = new UploadHolds(120_000, 4, 16)
  const today = () => d.now().toISOString().slice(0, 10)

  /** The lead or a co-lead, the deal held; the list changes only while it can still matter. */
  const leadList = <T>(who: SessionUser, dealId: string, fn: (c: Tx, investee: string, code: string) => Promise<T>) =>
    d.leadTx(who, dealId, async (c, deal) => {
      const state = (deal as { state?: string }).state ?? ''
      if (!LIST_OPEN.includes(state)) throw new Refused('The list of the people who control the company can no longer change for this deal.')
      const investee = await investeeOf(c, dealId)
      if (!investee) throw new Refused('The company check has not started.')
      return fn(c, investee, deal.public_code)
    })

  /**
   * A change to the list ends any confirmation of it. The hash alone is not enough: someone added and then removed (a person
   * refused, say) brings back the very list that was confirmed, and a reviewer must look at that.
   */
  const listChanged = async (c: Tx, investee: string) => {
    await c.query('DELETE FROM controller_list_review WHERE investee_id = $1', [investee])
  }

  const progress = async (q: Q, dealId: string, rows: readonly Row[]) => {
    const f = await controllerFacts(q, dealId, today())
    return {
      threshold_bps: f.thresholdBps,
      list_sha256: f.currentSha,
      list_confirmed: f.confirmedSha !== null && f.confirmedSha === f.currentSha,
      gaps: controllerGaps(f),
      people: await Promise.all(
        rows.map(async (r) => ({
          id: r.id,
          name: r.name,
          email: r.email,
          kind: r.kind,
          ownership_bps: r.ownership_bps,
          needs_check: controllerNeedsKyc({ kind: r.kind, ownershipBps: r.ownership_bps }, f.thresholdBps),
          status: r.status,
          return_reason: r.return_reason,
          // R-INV-05, decision R19: how many files arrived, never the files
          files_received: (await filesOf(q, r.id)).length,
          expires_on: r.expires_on,
          removed: r.removed_at !== null,
        })),
      ),
    }
  }

  // ---------- the lead: the list and the links ----------

  app.get<{ Params: { id: string } }>('/api/deals/:id/controllers', verified, async (req) => {
    const id = Uuid.parse(req.params.id)
    return d.leadTx(req.user!, id, async (c) => {
      const investee = await investeeOf(c, id)
      if (!investee) throw new Refused('The company check has not started.')
      return progress(c, id, await listOf(c, investee))
    })
  })

  const Person = z.strictObject({
    name: z.string().trim().min(1).max(200),
    email: z.email().max(320),
    kind: z.enum(['owner', 'controller']),
    ownership_bps: z.number().int().min(0).max(10000),
  })
  app.post<{ Params: { id: string } }>('/api/deals/:id/controllers', verified, async (req) => {
    const id = Uuid.parse(req.params.id)
    const b = Person.parse(req.body)
    return leadList(req.user!, id, async (c, investee) => {
      const rows = await listOf(c, investee)
      if (rows.length >= MAX_CONTROLLERS) throw new Refused(`There can be at most ${MAX_CONTROLLERS} people on the list.`)
      if (rows.some((r) => r.email.toLowerCase() === b.email.toLowerCase())) throw new Refused('This email address is already on the list.')
      const total = rows.reduce((s, r) => s + r.ownership_bps, 0) + b.ownership_bps
      if (total > 10000) throw new Refused('Together the shares come to more than 100%.')
      const cid = randomUUID()
      await c.query('INSERT INTO investee_controller (id, investee_id, name, email, kind, ownership_bps, added_by) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        cid,
        investee,
        b.name,
        b.email,
        b.kind,
        b.ownership_bps,
        req.user!.id,
      ])
      await listChanged(c, investee)
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'controller.added', entity: cid })
      return { id: cid }
    })
  })

  app.post<{ Params: { id: string; controller: string } }>('/api/deals/:id/controllers/:controller/remove', verified, async (req) => {
    const id = Uuid.parse(req.params.id)
    const cid = Uuid.parse(req.params.controller)
    return leadList(req.user!, id, async (c, investee) => {
      const r = await c.query(
        'UPDATE investee_controller SET removed_at = $3::timestamptz, removed_by = $4, link_token_hmac = NULL, link_expires_at = NULL WHERE id = $1 AND investee_id = $2 AND removed_at IS NULL',
        [cid, investee, d.now().toISOString(), req.user!.id],
      )
      if (!r.rowCount) throw new Refused('This person is not on the list.')
      await listChanged(c, investee)
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'controller.removed', entity: cid })
      return { ok: true }
    })
  })

  // the link goes to the person, never to whoever asked; sending again ends the earlier link, at most once per period
  app.post<{ Params: { id: string; controller: string } }>('/api/deals/:id/controllers/:controller/link', verified, async (req) => {
    const id = Uuid.parse(req.params.id)
    const cid = Uuid.parse(req.params.controller)
    await leadList(req.user!, id, async (c, investee, code) => {
      const r = (await c.query<Row>(`SELECT ${COLS} FROM investee_controller c WHERE c.id = $1 AND c.investee_id = $2 FOR UPDATE`, [cid, investee])).rows[0]
      if (!r) throw new Refused('This person is not on the list.')
      const why = controllerLinkRefusal(r.status, r.removed_at !== null)
      if (why) throw new Refused(why)
      const cfg = await investeeConfig(c)
      if (!reminderAllowed(r.last_sent_at, d.now(), cfg.investee_reminder_hours)) throw new Refused('A link was sent recently. Try again later.')
      const token = randomBytes(32).toString('base64url')
      await c.query('UPDATE investee_controller SET link_token_hmac = $2, link_expires_at = $3::timestamptz, last_sent_at = $4::timestamptz WHERE id = $1', [
        cid,
        hashLink(d.k, token),
        new Date(d.now().getTime() + cfg.investee_link_days * DAY_MS).toISOString(),
        d.now().toISOString(),
      ])
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'controller.link_sent', entity: cid })
      await d.mail.queue(c, {
        audience: { kind: 'address' },
        to: r.email,
        subject: `Identity check for deal ${code}`,
        body: `You are listed as someone who owns or controls a company raising money in deal ${code}. Please send an identity document and a proof of address here. No account is needed.\n\n${d.linkTo(`/controller?token=${token}`)}\n\nThe link expires in ${cfg.investee_link_days} days. Any earlier link no longer works.`,
      })
    })
    await d.mail.flush()
    return { ok: true }
  })

  // ---------- the person: their own link ----------

  interface OpenLink extends Row {
    deal_id: string
    public_code: string
    lead_user: string
    company_name: string
    link_expires_at: Date
  }
  const findLink = async (q: Q, token: string, lock = false): Promise<OpenLink | null> => {
    if (lock) await q.query('SELECT 1 FROM investee_controller WHERE link_token_hmac = $1 FOR UPDATE', [hashLink(d.k, token)])
    const r = (
      await q.query<OpenLink>(
        `SELECT ${COLS}, c.link_expires_at, i.deal_id, deal.public_code, deal.lead_user, co.legal_name AS company_name
           FROM investee_controller c JOIN investee i ON i.id = c.investee_id JOIN deal ON deal.id = i.deal_id JOIN investee_company co ON co.id = i.company_id
          WHERE c.link_token_hmac = $1 AND c.removed_at IS NULL AND deal.deleted_at IS NULL AND deal.state = ANY($2::text[])`,
        [hashLink(d.k, token), LIST_OPEN],
      )
    ).rows[0]
    return r && investeeLinkOpen({ expiresAt: r.link_expires_at, revokedAt: null }, d.now()) ? r : null
  }
  const refuseLink = async (req: FastifyRequest, reply: FastifyReply) => {
    const allowed = await reserveAttempt(d.db, [d.k.hmac(`controller-link-ip\0${req.ip}`)])
    return reply.code(allowed ? 404 : 429).send({ error: NOT_VALID })
  }

  app.post('/api/controller/view', pub, async (req, reply) => {
    const { token } = z.strictObject({ token: Token }).parse(req.body)
    const page = await tx(d.db, async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const l = await findLink(c, token)
      if (!l) return null
      return {
        public_code: l.public_code,
        company: l.company_name,
        name: l.name,
        email: l.email,
        kind: l.kind,
        ownership_bps: l.ownership_bps,
        status: l.status,
        return_reason: l.return_reason,
        required: [...CONTROLLER_DOCS],
        uploaded: (await filesOf(c, l.id)).map(({ id, requirement, display_name }) => ({ id, requirement, display_name })),
        link_expires_at: l.link_expires_at,
      }
    })
    return page ?? refuseLink(req, reply)
  })

  type Upload = { Querystring: { requirement?: string; name?: string } }
  const tokenOf = (req: FastifyRequest) => Token.safeParse(req.headers['x-controller-token'])
  const addFile = async (req: FastifyRequest<Upload>, reply: FastifyReply) => {
    const parsed = tokenOf(req)
    if (!parsed.success) return refuseLink(req, reply)
    const name = z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((s) => !s.includes('\0'))
      .parse(req.query.name)
    const requirement = z.enum(CONTROLLER_DOCS).parse(req.query.requirement)
    const data = req.body
    if (!Buffer.isBuffer(data) || !data.length) return reply.code(400).send({ error: 'send the file as raw bytes' })
    const kind = ALLOWED.find((f) => data.subarray(0, f.magic.length).equals(f.magic))
    if (!kind) return reply.code(415).send({ error: 'only PDF, PNG and JPEG files are accepted' })
    const first = await findLink(d.db, parsed.data)
    if (!first) return refuseLink(req, reply)
    if (!controllerCanChange(first.status)) throw new Refused('These documents have already been sent.')
    const epoch = await instanceEpoch(d.db)
    const a = await d.adapters()
    if (!(await a.scanner.scan(data)).clean) return reply.code(422).send({ error: 'this file did not pass the virus check' })
    const fileId = randomUUID()
    const sealed = d.k.encrypt(data)
    const key = `controller/${first.id}/${fileId}`
    try {
      await a.storage.put(key, sealed.ciphertext)
    } catch (e) {
      if (e instanceof StorageFull) return reply.code(507).send({ error: e.message })
      throw e
    }
    try {
      await tx(d.db, async (c) => {
        await c.query('SELECT 1 FROM instance_profile WHERE id = 1 FOR SHARE')
        if ((await instanceEpoch(c)) !== epoch) throw new Refused('The instance changed while this file was being added. Add it again.')
        const l = await findLink(c, parsed.data, true)
        if (!l || l.id !== first.id || !controllerCanChange(l.status)) throw new Refused(NOT_VALID)
        if ((await filesOf(c, l.id)).length >= MAX_CONTROLLER_FILES) throw new Refused('There are too many files.')
        const ever = await c.query<{ n: string }>("SELECT count(*) AS n FROM stored_file WHERE scope = 'controller_kyc' AND owner_id = $1", [l.id])
        if (Number(ever.rows[0]!.n) >= MAX_CONTROLLER_UPLOADS) throw new Refused('There are too many files.')
        await c.query(
          'INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
          [
            fileId,
            'controller_kyc',
            l.id,
            requirement,
            name,
            kind.type,
            createHash('sha256').update(data).digest('hex'),
            data.length,
            'clean',
            key,
            sealed.keyId,
            sealed.wrappedDek,
          ],
        )
        await appendAudit(c, d.k, { actor: 'controller', action: 'controller.file_added', entity: fileId })
      })
    } catch (e) {
      await a.storage.delete(key).catch(() => undefined)
      throw e
    }
    return { id: fileId }
  }

  void app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: FILE_LIMIT }, (_r, body, done) => done(null, body))
    scope.post<Upload>(
      '/api/controller/files',
      {
        ...pub,
        bodyLimit: FILE_LIMIT,
        // before the body is read: only someone holding a live link can make the server hold a file
        onRequest: async (req, reply) => {
          const parsed = tokenOf(req)
          const l = parsed.success ? await findLink(d.db, parsed.data) : null
          if (!l) return refuseLink(req, reply)
          if (!holds.hold(req, reply, l.id)) return reply.code(429).send({ error: 'too many uploads at once, try again in a moment' })
        },
      },
      async (req, reply) => holds.work(req, reply, () => addFile(req, reply)),
    )
  })

  app.post('/api/controller/files/remove', pub, async (req, reply) => {
    const body = z.strictObject({ token: Token, file_id: Uuid }).parse(req.body)
    const ok = await tx(d.db, async (c) => {
      const l = await findLink(c, body.token, true)
      if (!l) return false
      if (!controllerCanChange(l.status)) throw new Refused('These documents have already been sent.')
      const r = await c.query(
        "UPDATE stored_file SET removed_at = $3::timestamptz WHERE id = $1 AND owner_id = $2 AND scope = 'controller_kyc' AND removed_at IS NULL",
        [body.file_id, l.id, d.now().toISOString()],
      )
      if (!r.rowCount) throw new Refused('no such file')
      await appendAudit(c, d.k, { actor: 'controller', action: 'controller.file_removed', entity: body.file_id })
      return true
    })
    return ok ? { ok: true } : refuseLink(req, reply)
  })

  app.post('/api/controller/submit', pub, async (req, reply) => {
    // the person confirms that what the lead wrote about them is right (R-ENT-04: the link is theirs, not the asker's)
    const body = z.strictObject({ token: Token, details_confirmed: z.literal(true) }).parse(req.body)
    const ok = await tx(d.db, async (c) => {
      const l = await findLink(c, body.token, true)
      if (!l) return false
      if (!controllerCanChange(l.status)) throw new Refused('These documents have already been sent.')
      const gaps = controllerDocGaps((await filesOf(c, l.id)).map((f) => f.requirement))
      if (gaps.length) throw new Refused(`Still missing: ${gaps.join(', ')}.`)
      // a returned check comes back undecided: what was decided before is in the audit trail
      await c.query(
        "UPDATE investee_controller SET status = 'submitted', submitted_at = $2::timestamptz, return_reason = NULL, decided_by = NULL, decided_at = NULL, decided_sha256 = NULL WHERE id = $1",
        [l.id, d.now().toISOString()],
      )
      await appendAudit(c, d.k, { actor: 'controller', action: 'controller.submitted', entity: l.id })
      await d.mail.queue(
        c,
        await toLead(
          c,
          l.lead_user,
          l.deal_id,
          `Identity check for deal ${l.public_code}`,
          'Someone who controls the company has sent their documents. A reviewer will look at them next.',
        ),
      )
      await tellReviewers(
        c,
        d.mail,
        'An identity check is waiting',
        'Someone who controls a company has sent their documents. It is waiting in the review list.',
      )
      return true
    })
    if (!ok) return refuseLink(req, reply)
    await d.mail.flush()
    return { status: 'submitted' }
  })

  // ---------- a reviewer with no stake: the list and each check ----------

  const review = <T>(who: SessionUser, dealId: string, fn: (c: Tx, investee: string, held: { lead: string; code: string }) => Promise<T>) =>
    reviewerTx({ db: d.db, k: d.k }, who, async (c, recheck) => {
      const held = await d.partiesInTx(c, dealId)
      if (!held || held.state === 'draft') throw new Refused('Deal not found.')
      // after the waiting: someone whose session or role ended meanwhile decides nothing
      await recheck()
      if (!canReviewDeal(who, who.email, held.parties) || (await hasStake(c, who, dealId)))
        throw new Refused('You cannot review a deal you lead, work on, receive carry from or invest in.')
      const investee = await investeeOf(c, dealId)
      if (!investee) throw new Refused('The company check has not started.')
      return fn(c, investee, held)
    })

  app.get<{ Params: { id: string } }>('/api/review/deals/:id/controllers', reviewer, async (req) => {
    const id = Uuid.parse(req.params.id)
    return review(req.user!, id, async (c, investee) => {
      const rows = await listOf(c, investee, true)
      const p = await progress(c, id, rows)
      return {
        ...p,
        people: await Promise.all(
          p.people.map(async (x, i) => {
            const files = rows[i]!.removed_at ? [] : await filesOf(c, x.id)
            return {
              ...x,
              files: files.map(({ id: fid, requirement, display_name }) => ({ id: fid, requirement, display_name })),
              reviewed_sha256: checkHash(rows[i]!, files),
            }
          }),
        ),
      }
    })
  })

  app.post<{ Params: { id: string } }>('/api/review/deals/:id/controllers/confirm', reviewer, async (req) => {
    const id = Uuid.parse(req.params.id)
    const { list_sha256 } = z.strictObject({ list_sha256: Hash }).parse(req.body)
    return review(req.user!, id, async (c, investee) => {
      const held = (await c.query<{ state: string }>('SELECT state FROM deal WHERE id = $1', [id])).rows[0]!
      if (!LIST_OPEN.includes(held.state)) throw new Refused('The list of the people who control the company can no longer change for this deal.')
      await c.query('SELECT 1 FROM investee WHERE id = $1 FOR UPDATE', [investee])
      const current = controllerListHash(listed(await listOf(c, investee)))
      if (current !== list_sha256) throw new Refused('The list has changed since you opened it. Open it again.')
      await c.query(
        'INSERT INTO controller_list_review (investee_id, list_sha256, confirmed_by) VALUES ($1, $2, $3) ON CONFLICT (investee_id) DO UPDATE SET list_sha256 = $2, confirmed_by = $3, confirmed_at = clock_timestamp()',
        [investee, current, req.user!.id],
      )
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'controller.list_confirmed', entity: investee })
      return { ok: true }
    })
  })

  const Decide = z.strictObject({ decision: z.enum(['approve', 'return', 'reject']), reason: z.string().trim().max(5_000).nullable(), reviewed_sha256: Hash })
  app.post<{ Params: { id: string; controller: string } }>('/api/review/deals/:id/controllers/:controller/decide', reviewer, async (req) => {
    const id = Uuid.parse(req.params.id)
    const cid = Uuid.parse(req.params.controller)
    const b = Decide.parse(req.body)
    const status = await review(req.user!, id, async (c, investee, held) => {
      const r = (
        await c.query<Row>(`SELECT ${COLS} FROM investee_controller c WHERE c.id = $1 AND c.investee_id = $2 AND c.removed_at IS NULL FOR UPDATE`, [
          cid,
          investee,
        ])
      ).rows[0]
      if (!r) throw new Refused('This person is not on the list.')
      const why = controllerDecisionRefusal(r.status, b.decision, b.reason)
      if (why) throw new Refused(why)
      if (checkHash(r, await filesOf(c, r.id)) !== b.reviewed_sha256) throw new Refused('This check has changed since you opened it. Open it again.')
      const at = d.now().toISOString()
      const to: ControllerStatus = b.decision === 'approve' ? 'approved' : b.decision === 'return' ? 'returned' : 'rejected'
      const years = (await c.query<{ kyc_valid_years: number }>('SELECT kyc_valid_years FROM retention_config WHERE id = 1')).rows[0]!.kyc_valid_years
      const until = to === 'approved' ? addYears(today(), years) : null
      await c.query(
        'UPDATE investee_controller SET status = $2, decided_by = $3, decided_at = $4::timestamptz, decided_sha256 = $5, return_reason = $6, expires_on = $7::date, link_token_hmac = CASE WHEN $2 = $8 THEN link_token_hmac END, link_expires_at = CASE WHEN $2 = $8 THEN link_expires_at END WHERE id = $1',
        [r.id, to, req.user!.id, at, b.reviewed_sha256, to === 'approved' ? null : b.reason, until, 'returned'],
      )
      await appendAudit(c, d.k, { actor: req.user!.id, action: `controller.${to}`, entity: r.id, detail: to === 'approved' ? undefined : b.reason })
      const words =
        to === 'approved'
          ? 'passed identity checks'
          : to === 'returned'
            ? 'been asked for more: send them a new link from the deal'
            : 'not passed identity checks. The deal cannot close until the list is settled with a reviewer'
      await d.mail.queue(c, await toLead(c, held.lead, id, `Identity check for deal ${held.code}`, `Someone who controls the company has ${words}.`))
      return to
    })
    await d.mail.flush()
    return { status }
  })

  app.get<{ Params: { id: string; controller: string; file: string } }>(
    '/api/review/deals/:id/controllers/:controller/files/:file',
    reviewer,
    async (req, reply) => {
      const id = Uuid.parse(req.params.id)
      const cid = Uuid.parse(req.params.controller)
      const file = Uuid.parse(req.params.file)
      const held = await d.partiesRead(id)
      if (!held || held.state === 'draft' || !canReviewDeal(req.user, req.user!.email, held.parties) || (await hasStake(d.db, req.user!, id)))
        return reply.code(404).send({ error: 'no such file' })
      const f = (
        await d.db.query<{ content_type: string; storage_key: string; key_id: string; wrapped_key: Buffer }>(
          `SELECT f.content_type, f.storage_key, f.key_id, f.wrapped_key FROM stored_file f JOIN investee_controller c ON c.id = f.owner_id JOIN investee i ON i.id = c.investee_id
          WHERE f.id = $1 AND c.id = $2 AND i.deal_id = $3 AND f.scope = 'controller_kyc' AND f.removed_at IS NULL AND c.removed_at IS NULL`,
          [file, cid, id],
        )
      ).rows[0]
      if (!f) return reply.code(404).send({ error: 'no such file' })
      return downloads.work(
        req,
        reply,
        async () => {
          const sealed = await (await d.adapters()).storage.get(f.storage_key)
          if (!sealed) return reply.code(404).send({ error: 'no such file' })
          await tx(d.db, (c) => appendAudit(c, d.k, { actor: req.user!.id, action: 'controller.file_viewed', entity: file }))
          return reply
            .header('content-disposition', 'attachment; filename="document"')
            .type(f.content_type)
            .send(d.k.decrypt(f.key_id, f.wrapped_key, sealed))
        },
        req.user!.id,
      )
    },
  )
}
