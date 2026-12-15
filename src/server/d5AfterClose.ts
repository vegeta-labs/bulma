// Closing the deal and what the lead sees after it (PRD R-CLS-02 stage ⑤, R-ADM-12, R-ADM-13; tech design §8.3 end, D5 chunk
// 6b). A reviewer with no stake closes a settled deal once every investor has their documents and the task list is ticked; stage
// ⑤ ends with it. From the payout on, the lead sees each investor's money received, final fees, final investment and carry, and
// the company's signed investment agreement, which a reviewer adds (PRD v0.35). Company updates are in `d4Messages.ts`.
import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { StorageFull, type Adapters } from '../adapters/index.ts'
import { decideLife, type LifeEvent, type LifeState } from '../lib/dealLife.ts'
import { canSeeSignedAgreement, GATES } from '../lib/gate.ts'
import { afterCloseRefusal, agreementRefusal, finalFees, holdingEndRefusal, tasksOpen } from '../lib/postClose.ts'
import { appendAudit } from '../store/audit.ts'
import type { Keyring } from '../store/crypto.ts'
import type { Db, Tx } from '../store/db.ts'
import { refreshRelationship, tellLeads } from './allocation.ts'
import { SESSION, sessionUser, type SessionUser } from './auth.ts'
import { instanceEpoch } from './d2Files.ts'
import { ALLOWED, FILE_LIMIT } from './d2Investee.ts'
import { REAL_SINCE, type D3Deal } from './d3Core.ts'
import { entityName } from './d3Invest.ts'
import { documentsOut, signedAgreementFile, type StoredFileRef } from './d5Documents.ts'
import { validSnapshot } from './d5Handoff.ts'
import { endStageIfCurrent, taskStatus } from './d5Tasks.ts'
import { loadMoney } from './ledger.ts'
import type { MailQueue } from './outbox.ts'
import { adminTx, Refused } from './requests.ts'
import { UploadHolds } from './uploadSlots.ts'

export interface AfterCloseDeps {
  db: Db
  k: Keyring
  mail: MailQueue
  adapters: () => Promise<Adapters>
  now: () => Date
  uploadDeadlineMs?: number
  leadTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
  /** A read for the lead, co-leads and assigned members (R-SYN-06); writes stay with `leadTx`. */
  readTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
  reviewTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
  /** The state move with its review event and audit (d4Life's `moveDeal`). */
  moveDeal: (c: Tx, deal: D3Deal, to: LifeState, event: LifeEvent, actor: string, reason: string | null) => Promise<void>
}

const NOT_FOUND = 'Not found.'
const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' }

const CLOSED_MAIL = {
  subject: 'Your deal is closed',
  body: 'A reviewer has closed your deal. No more invitations can be sent; you can write company updates to the investors.',
}

interface InvestorRow {
  id: string
  name: string
  entity_type: string
  entity_fields: Record<string, string>
  invested_minor: string
  carry_bps: number | string | null
}

export function registerAfterClose(app: FastifyInstance, d: AfterCloseDeps) {
  const verified = { config: { gate: 'verified' as const } }
  const reviewer = { config: { gate: 'canReviewDeals' as const } }
  const admin = { config: { gate: 'canAdministerInstance' as const } }
  const Uuid = z.uuid()
  const uploads = new UploadHolds(d.uploadDeadlineMs)
  const downloads = new UploadHolds(120_000, 4, 16)

  // ---------- closing (R-CLS-02 stage ⑤, §5.1 `settled` → `closed`) ----------

  app.post<{ Params: { id: string } }>('/api/review/deals/:id/close', reviewer, async (req) => {
    z.strictObject({}).parse(req.body ?? {})
    const who = req.user!
    const r = await d.reviewTx(who, Uuid.parse(req.params.id), async (c, deal) => {
      const decision = decideLife(deal.state as LifeState, 'close', {
        actor: 'reviewer',
        userId: who.id,
        reviewerConflicted: false,
        confirmationValid: (await validSnapshot(c, deal.id)) !== null,
        documentsSent: await documentsOut(c, deal.id),
        tasksOpen: tasksOpen(await taskStatus(c, deal.id)),
      })
      if (!decision.ok) throw new Refused(decision.reason)
      await d.moveDeal(c, deal, decision.to, 'close', who.id, null)
      // stage ⑤ ends with the close; it is the last, so no stage follows and no stage mail goes
      await endStageIfCurrent(c, { k: d.k, mail: d.mail }, deal, 'documents', who.id, d.now())
      await tellLeads(c, d.mail, deal, CLOSED_MAIL.subject, CLOSED_MAIL.body)
      return { state: decision.to }
    })
    await d.mail.flush()
    return r
  })

  // ---------- the view after closing (R-ADM-13) ----------

  app.get<{ Params: { id: string } }>('/api/deals/:id/after-close', verified, async (req) =>
    d.readTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const no = afterCloseRefusal(deal.state)
      if (no) throw new Refused(no)
      const snap = await validSnapshot(c, deal.id)
      const lines = new Map((snap?.allocation.lines ?? []).filter((l) => l.allocated).map((l) => [l.participation, l]))
      const rows = (
        await c.query<InvestorRow>(
          `SELECT p.id, u.name, e.type AS entity_type, v.fields AS entity_fields, p.invested_minor::text, i.terms_snapshot->>'carry_bps' AS carry_bps
             FROM participation p JOIN user_account u ON u.id = p.user_id
             JOIN legal_entity e ON e.id = p.entity_id JOIN legal_entity_version v ON v.entity_id = e.id AND v.version = p.entity_version
             JOIN deal_invitation i ON i.id = p.invitation_id
            WHERE p.deal_id = $1 AND p.outcome = 'active' AND p.invested_minor > 0 AND p.created_at >= ${REAL_SINCE} ORDER BY p.join_seq`,
          [deal.id],
        )
      ).rows
      let received = 0n
      let fees = 0n
      let invested = 0n
      const people = []
      for (const r of rows) {
        const line = lines.get(r.id)
        const got = (await loadMoney(c, r.id))?.figures.received ?? 0n
        const fee = line ? finalFees(BigInt(line.own_fee_minor), BigInt(line.platform_fee_share_minor)) : 0n
        received += got
        fees += fee
        invested += BigInt(r.invested_minor)
        people.push({
          participation: r.id,
          investor: r.name,
          entity: entityName(r.entity_type, r.entity_fields),
          received_minor: String(got),
          final_fees_minor: String(fee),
          invested_minor: r.invested_minor,
          carry_bps: r.carry_bps === null ? null : Number(r.carry_bps),
        })
      }
      const agreement = await signedAgreementFile(c, deal.id)
      return {
        state: deal.state,
        // invitations are sent only while the deal is live (d3Lead.ts); said here so the page needs no rule of its own
        can_invite: false,
        people,
        totals: { received_minor: String(received), final_fees_minor: String(fees), invested_minor: String(invested) },
        signed_agreement: agreement ? { name: agreement.display_name, added_at: agreement.created_at } : null,
        // R-COM-05: company updates once the deal is closed, to the investors only (PRD v0.35)
        company_updates: deal.state === 'closed',
      }
    }),
  )

  // ---------- the company's signed investment agreement (R-ADM-13, PRD v0.35) ----------

  async function send(req: FastifyRequest, reply: FastifyReply, f: StoredFileRef, who: string) {
    return downloads.work(
      req,
      reply,
      async () => {
        const sealed = await (await d.adapters()).storage.get(f.storage_key)
        const data = sealed ? d.k.decrypt(f.key_id, f.wrapped_key, sealed) : null
        if (!data) return reply.code(404).send({ error: NOT_FOUND })
        return reply
          .header('content-disposition', `attachment; filename="signed-agreement.${EXT[f.content_type] ?? 'bin'}"`)
          .type(f.content_type)
          .send(data)
      },
      who,
    )
  }

  app.get<{ Params: { id: string } }>('/api/deals/:id/signed-agreement', verified, async (req, reply) => {
    const who = req.user!
    // §5.5 canSeeSignedAgreement: the lead's side, team included (Codex r1 #15)
    const f = await d.readTx(who, Uuid.parse(req.params.id), async (c, deal) =>
      canSeeSignedAgreement({ state: deal.state, administers: true, invested: null }) ? signedAgreementFile(c, deal.id) : null,
    )
    if (!f) return reply.code(404).send({ error: NOT_FOUND })
    return send(req, reply, f, who.id)
  })

  app.get<{ Params: { id: string } }>('/api/review/deals/:id/signed-agreement', reviewer, async (req, reply) => {
    const who = req.user!
    const f = await d.reviewTx(who, Uuid.parse(req.params.id), async (c, deal) => {
      const x = await signedAgreementFile(c, deal.id)
      if (x) await appendAudit(c, d.k, { actor: who.id, action: 'signed_agreement.viewed', entity: x.id })
      return x
    })
    if (!f) return reply.code(404).send({ error: NOT_FOUND })
    return send(req, reply, f, who.id)
  })

  type Upload = { Params: { id: string }; Querystring: { name?: string } }
  const addAgreement = async (req: FastifyRequest<Upload>, reply: FastifyReply) => {
    const who = req.user!
    const dealId = Uuid.parse(req.params.id)
    const name = z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((s) => !s.includes('\0'))
      .parse(req.query.name)
    const data = req.body
    if (!Buffer.isBuffer(data) || !data.length) return reply.code(400).send({ error: 'send the file as raw bytes' })
    const type = ALLOWED.find((f) => data.subarray(0, f.magic.length).equals(f.magic))
    if (!type) return reply.code(415).send({ error: 'only PDF, PNG and JPEG files are accepted' })
    // before storing anything: the same check as in the transaction below
    await d.reviewTx(who, dealId, async (_c, deal) => {
      const no = agreementRefusal(deal.state)
      if (no) throw new Refused(no)
    })
    const epoch = await instanceEpoch(d.db)
    const a = await d.adapters()
    if (!(await a.scanner.scan(data)).clean) return reply.code(422).send({ error: 'this file did not pass the virus check' })
    const fileId = randomUUID()
    const sealed = d.k.encrypt(data)
    const key = `agreement/${dealId}/${fileId}`
    try {
      await a.storage.put(key, sealed.ciphertext)
    } catch (e) {
      if (e instanceof StorageFull) return reply.code(507).send({ error: e.message })
      throw e
    }
    try {
      await d.reviewTx(who, dealId, async (c, deal) => {
        await c.query('SELECT 1 FROM instance_profile WHERE id = 1 FOR SHARE')
        if ((await instanceEpoch(c)) !== epoch) throw new Refused('The instance changed while this file was being added. Add it again.')
        const no = agreementRefusal(deal.state)
        if (no) throw new Refused(no)
        // a wrong file is replaced by adding the right one: the newest is the one shown, the older stays on record
        await c.query(
          'INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
          [
            fileId,
            'signed_agreement',
            deal.id,
            'signed_agreement',
            name,
            type.type,
            createHash('sha256').update(data).digest('hex'),
            data.length,
            'clean',
            key,
            sealed.keyId,
            sealed.wrappedDek,
            who.id,
          ],
        )
        await appendAudit(c, d.k, { actor: who.id, action: 'signed_agreement.added', entity: fileId, detail: { deal: deal.id } })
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
      '/api/review/deals/:id/signed-agreement',
      {
        ...reviewer,
        bodyLimit: FILE_LIMIT,
        // before the body is read: only a reviewer can make the server hold a file
        onRequest: async (req, reply) => {
          const who = await sessionUser(d.db, d.k, req.cookies[SESSION])
          if (!who) return reply.code(401).send({ error: 'not signed in' })
          if (!GATES.canReviewDeals(who)) return reply.code(403).send({ error: 'not allowed' })
          if (!uploads.hold(req, reply, who.id)) return reply.code(429).send({ error: 'too many uploads at once, try again in a moment' })
        },
      },
      async (req, reply) => uploads.work(req, reply, () => addAgreement(req, reply)),
    )
  })

  // ---------- the end of holding (PRD §5.6, R-KYC-04; D5 chunk 6c) ----------

  // an admin's list of a paid deal's investments and whether each is still held
  app.get<{ Params: { id: string } }>('/api/admin/deals/:id/holdings', admin, async (req) =>
    adminTx({ db: d.db, k: d.k }, req.user!, async (c) => {
      const deal = (await c.query<{ state: string }>(`SELECT state FROM deal WHERE id = $1 AND created_at >= ${REAL_SINCE}`, [Uuid.parse(req.params.id)])).rows[0]
      if (!deal) throw new Refused(NOT_FOUND)
      const refusal = afterCloseRefusal(deal.state)
      if (refusal) throw new Refused(refusal)
      const rows = (
        await c.query<{ id: string; entity_type: string; entity_fields: Record<string, string>; invested_minor: string; holding_ended_at: Date | null }>(
          `SELECT p.id, e.type AS entity_type, v.fields AS entity_fields, p.invested_minor::text, p.holding_ended_at
             FROM participation p JOIN legal_entity e ON e.id = p.entity_id JOIN legal_entity_version v ON v.entity_id = e.id AND v.version = p.entity_version
            WHERE p.deal_id = $1 AND p.invested_minor > 0 AND p.created_at >= ${REAL_SINCE} ORDER BY p.join_seq`,
          [req.params.id],
        )
      ).rows
      return {
        people: rows.map((r) => ({ participation: r.id, entity: entityName(r.entity_type, r.entity_fields), invested_minor: r.invested_minor, holding_ended_at: r.holding_ended_at })),
      }
    }),
  )

  // recorded once, from now; the person's relationship may end with it (§5.6), and their retention clock starts
  app.post<{ Params: { id: string } }>('/api/admin/participations/:id/holding-ended', admin, async (req) => {
    z.strictObject({}).parse(req.body ?? {})
    const at = d.now()
    return adminTx({ db: d.db, k: d.k }, req.user!, async (c) => {
      const p = (
        await c.query<{ id: string; user_id: string; deal_state: string; invested_minor: string | null; holding_ended_at: Date | null }>(
          `SELECT p.id, p.user_id, dl.state AS deal_state, p.invested_minor::text, p.holding_ended_at
             FROM participation p JOIN deal dl ON dl.id = p.deal_id WHERE p.id = $1 AND p.created_at >= ${REAL_SINCE} FOR UPDATE OF p, dl`,
          [Uuid.parse(req.params.id)],
        )
      ).rows[0]
      if (!p) throw new Refused(NOT_FOUND)
      const no = holdingEndRefusal({ dealState: p.deal_state, invested: p.invested_minor === null ? null : BigInt(p.invested_minor), holdingEnded: p.holding_ended_at !== null })
      if (no) throw new Refused(no)
      await c.query('UPDATE participation SET holding_ended_at = $2::timestamptz WHERE id = $1', [p.id, at.toISOString()])
      await refreshRelationship(c, p.user_id, at)
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'participation.holding_ended', entity: p.id })
      return { ok: true, holding_ended_at: at }
    })
  })

}
