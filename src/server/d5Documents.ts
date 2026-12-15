// After the payout (PRD R-CLS-05, R-CLS-05.1, R-CLS-05.2; tech design §8.3 end, D5 chunk 6a): the operator's certificate wording,
// each investor's certificate sent from `settled` all at once, one slot per investment for the company's tax document, and the
// investor's own downloads. Investors reach their files by ownership alone (canSeeOwnExecutedDocs): a lapsed statement or a
// hold takes none of them away.
import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { StorageFull, type Adapters } from '../adapters/index.ts'
import { activeHold, canSeeOwnExecutedDocs, canSeeSignedAgreement, GATES, type AnyDealState } from '../lib/gate.ts'
import {
  CERTIFICATE_REQUIRED,
  CERTIFICATE_SLOTS,
  certificateMissing,
  certificateTemplateProblems,
  certificateText,
  documentsSent,
  sendRefusal,
  TAX_KINDS,
  taxChangeRefusal,
  taxMail,
  type CertificateFacts,
  type TaxStatus,
} from '../lib/postClose.ts'
import { appendAudit } from '../store/audit.ts'
import type { Keyring } from '../store/crypto.ts'
import { tx, type Db, type Tx } from '../store/db.ts'
import { SESSION, sessionUser, type SessionUser } from './auth.ts'
import { instanceEpoch } from './d2Files.ts'
import { ALLOWED, FILE_LIMIT } from './d2Investee.ts'
import { approvedSnapshot, dealGateFacts, REAL_SINCE, type D3Deal, type Q } from './d3Core.ts'
import { entityName } from './d3Invest.ts'
import { validSnapshot } from './d5Handoff.ts'
import { modeOf, type MailQueue } from './outbox.ts'
import { signedSheetPdf } from './ownDocs.ts'
import { PDF_MAX_CHARS, renderPdf } from './pdf.ts'
import { adminTx, Refused } from './requests.ts'
import { UploadHolds } from './uploadSlots.ts'
import { zip, type ZipEntry } from './zip.ts'

export interface DocumentDeps {
  db: Db
  k: Keyring
  mail: MailQueue
  adapters: () => Promise<Adapters>
  today: () => string
  uploadDeadlineMs?: number
  reviewTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
}

const NOT_FOUND = 'Not found.'
const PLACEHOLDER = /PLACEHOLDER INVESTMENT CERTIFICATE/i
/** R-CLS-05.2: what the investor is told once the documents are out. */
export const KEEP_A_COPY = 'Download your documents and keep your own copy: this service is not a permanent store.'

interface Template {
  id: string
  version: number
  body: string
  is_placeholder: boolean
}

/**
 * The certificate wording that serves now. As with the deal sheet (R-CMP-02), the real mode issues only from an approved
 * version, the sandbox only when the operator turned approval on; until a newer one is approved, the last approved serves.
 */
async function certificateTemplate(c: Q): Promise<{ tpl: Template | null; real: boolean }> {
  const real = (await modeOf(c)) === 'real'
  const ask = real || (await c.query<{ a: boolean }>('SELECT content_approval_in_sandbox AS a FROM deal_config WHERE id = 1')).rows[0]!.a
  const tpl =
    (
      await c.query<Template>(
        `SELECT t.id, t.version, t.body, t.is_placeholder FROM document_template t WHERE t.kind = 'certificate'
           AND ($1 = false OR EXISTS (SELECT 1 FROM promotion_approval a WHERE a.subject_kind = 'template' AND a.subject_id = t.id::text AND a.content_sha256 = t.sha256 AND a.created_at >= ${REAL_SINCE}))
         ORDER BY t.version DESC LIMIT 1`,
        [ask],
      )
    ).rows[0] ?? null
  return { tpl, real }
}

interface Investor {
  id: string
  user_id: string
  email: string
  name: string
  entity_type: string
  entity_fields: Record<string, string>
  invested_minor: string
}

/** People holding a confirmed investment: active, with `invested` > 0 (set only while a confirmation holds). */
const investors = async (c: Q, dealId: string) =>
  (
    await c.query<Investor>(
      `SELECT p.id, p.user_id, u.email, u.name, e.type AS entity_type, v.fields AS entity_fields, p.invested_minor::text
         FROM participation p JOIN user_account u ON u.id = p.user_id
         JOIN legal_entity e ON e.id = p.entity_id JOIN legal_entity_version v ON v.entity_id = e.id AND v.version = p.entity_version
        WHERE p.deal_id = $1 AND p.outcome = 'active' AND p.invested_minor > 0 ORDER BY p.join_seq`,
      [dealId],
    )
  ).rows

const issuedFor = async (c: Q, dealId: string) =>
  new Map(
    (
      await c.query<{ participation_id: string; issued_on: string }>('SELECT participation_id, issued_on::text FROM certificate WHERE deal_id = $1', [dealId])
    ).rows.map((r) => [r.participation_id, r.issued_on]),
  )

interface Slot {
  kind: string
  status: TaxStatus
  expected_on: string | null
  file_id: string | null
}

/** R-CLS-05.1: the slot as it stands: the newest row, or "not yet" when there is none. */
async function taxSlot(c: Q, participationId: string): Promise<Slot> {
  const r = (
    await c.query<Slot>(
      'SELECT kind, status, expected_on::text, file_id FROM tax_document WHERE participation_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
      [participationId],
    )
  ).rows[0]
  return r ?? { kind: 'other', status: 'not_yet', expected_on: null, file_id: null }
}

export interface StoredFileRef {
  id: string
  display_name: string
  content_type: string
  storage_key: string
  key_id: string
  wrapped_key: Buffer
  created_at: Date
}

/** R-ADM-13 (PRD v0.35): the company's signed investment agreement for the deal: the newest one added, or null. */
export async function signedAgreementFile(c: Q, dealId: string): Promise<StoredFileRef | null> {
  return (
    (
      await c.query<StoredFileRef>(
        `SELECT id, display_name, content_type, storage_key, key_id, wrapped_key, created_at FROM stored_file
          WHERE scope = 'signed_agreement' AND owner_id = $1 AND removed_at IS NULL AND created_at >= ${REAL_SINCE} ORDER BY created_at DESC, id DESC LIMIT 1`,
        [dealId],
      )
    ).rows[0] ?? null
  )
}

/** R-CLS-05: whether every investor has a certificate (`close` needs it; D5 chunk 6b). */
export async function documentsOut(c: Q, dealId: string): Promise<boolean> {
  const people = await investors(c, dealId)
  const issued = await issuedFor(c, dealId)
  return documentsSent(people.length, people.filter((p) => issued.has(p.id)).length)
}

export function registerDocuments(app: FastifyInstance, d: DocumentDeps) {
  const admin = { config: { gate: 'canAdministerInstance' as const } }
  const reviewer = { config: { gate: 'canReviewDeals' as const } }
  const verified = { config: { gate: 'verified' as const } }
  const Uuid = z.uuid()
  const uploads = new UploadHolds(d.uploadDeadlineMs)
  const downloads = new UploadHolds(120_000, 4, 16)

  // ---------- the operator's wording (R-CLS-05) ----------

  app.get('/api/admin/templates/certificate', admin, async () => ({
    template:
      (await d.db.query("SELECT version, body, is_placeholder, created_at FROM document_template WHERE kind = 'certificate' ORDER BY version DESC LIMIT 1"))
        .rows[0] ?? null,
    slots: [...CERTIFICATE_SLOTS],
    required: [...CERTIFICATE_REQUIRED],
  }))

  app.put('/api/admin/templates/certificate', admin, async (req) => {
    const b = z.strictObject({ body: z.string().trim().min(20).max(100_000) }).parse(req.body)
    const problems = certificateTemplateProblems(b.body)
    if (problems.length) throw new Refused(problems.join(' '))
    return adminTx({ db: d.db, k: d.k }, req.user!, async (c) => {
      const v = (await c.query<{ v: number }>("SELECT coalesce(max(version), 0) AS v FROM document_template WHERE kind = 'certificate'")).rows[0]!.v + 1
      const id = randomUUID()
      // the shipped wording saved again stays a placeholder while it keeps its heading
      await c.query(
        "INSERT INTO document_template (id, kind, version, body, needs_deed, is_placeholder, sha256, created_by) VALUES ($1, 'certificate', $2, $3, false, $4, $5, $6)",
        [id, v, b.body, PLACEHOLDER.test(b.body), createHash('sha256').update(b.body, 'utf8').digest('hex'), req.user!.id],
      )
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'template.certificate_saved', entity: id })
      return { version: v }
    })
  })

  // ---------- sending the documents (R-CLS-05, stage ⑤) ----------

  /** Each investor's certificate facts today, and the refusal to send, every reason named. */
  async function plan(c: Q, deal: D3Deal) {
    const snap = await validSnapshot(c, deal.id)
    const shown = (await approvedSnapshot(c, deal))?.snapshot
    const terms = shown?.terms ?? {}
    const { tpl, real } = await certificateTemplate(c)
    const people = await investors(c, deal.id)
    const issued = await issuedFor(c, deal.id)
    const issueDate = d.today()
    const facts = people.map((p) => {
      const line = snap?.allocation.lines.find((l) => l.participation === p.id && l.allocated) ?? null
      const f: CertificateFacts = {
        dealCode: deal.public_code,
        company: shown?.company?.legal_name ?? '',
        instrument: String(terms.instrument ?? ''),
        investorName: p.name,
        entityName: entityName(p.entity_type, p.entity_fields),
        currency: terms.currency ?? 'GBP',
        invested: line ? BigInt(p.invested_minor) : null,
        equity: terms.instrument === 'equity',
        sharePriceMicros: typeof terms.share_price_micros === 'string' ? BigInt(terms.share_price_micros) : null,
        pricePlaceholder: terms.price_is_placeholder === true,
        microShares: line?.micro_shares ? BigInt(line.micro_shares) : null,
        issueDate,
      }
      return { p, f, missing: certificateMissing(f), issuedOn: issued.get(p.id) ?? null }
    })
    let refusal = sendRefusal({
      dealState: deal.state,
      held: activeHold((await dealGateFacts(c, deal)).holds),
      confirmationValid: snap !== null,
      placeholderInRealMode: real && tpl?.is_placeholder === true,
      investors: people.length,
      issued: facts.filter((x) => x.issuedOn !== null).length,
      missing: facts.filter((x) => x.issuedOn === null && x.missing.length).map((x) => ({ name: x.f.entityName || x.p.name, missing: x.missing })),
      // the wording's slots are filled here, so a wording within its own limit can still make a text no PDF takes
      tooLong: tpl ? facts.filter((x) => x.issuedOn === null && !x.missing.length && certificateText(tpl.body, x.f)!.length > PDF_MAX_CHARS).length : 0,
    })
    if (!refusal && !tpl) refusal = 'No certificate wording has been approved yet.'
    return { snap, tpl, facts, refusal }
  }

  app.get<{ Params: { id: string } }>('/api/review/deals/:id/documents', reviewer, async (req) =>
    d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const { tpl, facts, refusal } = await plan(c, deal)
      const agreement = await signedAgreementFile(c, deal.id)
      return {
        state: deal.state,
        // R-ADM-13: whether the company's signed agreement is in, so the page can say so (the file itself is its own download)
        signed_agreement: agreement ? { name: agreement.display_name, added_at: agreement.created_at } : null,
        can_send: refusal === null,
        refusal,
        template: tpl ? { version: tpl.version, placeholder: tpl.is_placeholder } : null,
        documents_sent: documentsSent(facts.length, facts.filter((x) => x.issuedOn !== null).length),
        investors: await Promise.all(
          facts.map(async ({ p, f, missing, issuedOn }) => {
            const slot = await taxSlot(c, p.id)
            return {
              participation: p.id,
              investor: p.name,
              entity: f.entityName,
              invested_minor: p.invested_minor,
              certificate: issuedOn ? { issued_on: issuedOn } : null,
              missing,
              tax_document: { kind: slot.kind, status: slot.status, expected_on: slot.expected_on },
            }
          }),
        ),
      }
    }),
  )

  app.post<{ Params: { id: string } }>('/api/review/deals/:id/documents/send', reviewer, async (req) => {
    z.strictObject({}).parse(req.body ?? {})
    const who = req.user!
    const r = await d.reviewTx(who, Uuid.parse(req.params.id), async (c, deal) => {
      const { snap, tpl, facts, refusal } = await plan(c, deal)
      if (refusal) throw new Refused(refusal)
      const sent: string[] = []
      for (const x of facts) {
        if (x.issuedOn !== null) continue
        const body = certificateText(tpl!.body, x.f)!
        const id = randomUUID()
        await c.query(
          'INSERT INTO certificate (id, participation_id, deal_id, snapshot_id, template_id, body, body_sha256, issued_on, issued_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [id, x.p.id, deal.id, snap!.id, tpl!.id, body, createHash('sha256').update(body, 'utf8').digest('hex'), x.f.issueDate, who.id],
        )
        // R-CLS-05.2: the mail says to download and keep a copy; fixed words, no deal content
        await d.mail.investor(c, { action: 'documents_ready', audience: { kind: 'account', userId: x.p.user_id }, to: x.p.email, dealId: deal.id })
        sent.push(x.p.id)
      }
      await appendAudit(c, d.k, { actor: who.id, action: 'closing.documents_sent', entity: deal.id, detail: { certificates: sent.length, template: tpl!.id } })
      return { sent: sent.length }
    })
    await d.mail.flush()
    return r
  })

  // ---------- the tax document slot (R-CLS-05.1) ----------

  /** The participation and its deal, for a reviewer's change; another deal's or an unknown id is Not found. */
  async function slotOwner(c: Q, pid: string) {
    const p = (
      await c.query<{ id: string; deal_id: string; user_id: string; email: string; invested_minor: string | null; outcome: string }>(
        `SELECT p.id, p.deal_id, p.user_id, u.email, p.invested_minor::text, p.outcome FROM participation p JOIN user_account u ON u.id = p.user_id
          WHERE p.id = $1 AND p.created_at >= ${REAL_SINCE}`,
        [pid],
      )
    ).rows[0]
    if (!p) throw new Refused(NOT_FOUND)
    return p
  }
  const holdsInvestment = (p: { outcome: string; invested_minor: string | null }) =>
    p.outcome === 'active' && p.invested_minor !== null && BigInt(p.invested_minor) > 0n

  const Kind = z.enum(TAX_KINDS)
  const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

  app.post<{ Params: { pid: string } }>('/api/review/participations/:pid/tax-document', reviewer, async (req) => {
    const b = z.strictObject({ kind: Kind, status: z.enum(['not_yet', 'expected']), expected_on: Day.nullable().optional() }).parse(req.body)
    const pid = Uuid.parse(req.params.pid)
    const p0 = await slotOwner(d.db, pid)
    return d.reviewTx(req.user!, p0.deal_id, async (c, deal) => {
      const p = await slotOwner(c, pid)
      const now = await taxSlot(c, p.id)
      const ch = { status: b.status, expectedOn: b.expected_on ?? null, hasFile: false }
      const refusal = taxChangeRefusal({ dealState: deal.state, invested: holdsInvestment(p), current: now.status, today: d.today() }, ch)
      if (refusal) throw new Refused(refusal)
      const id = randomUUID()
      await c.query('INSERT INTO tax_document (id, participation_id, deal_id, kind, status, expected_on, set_by) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        id,
        p.id,
        deal.id,
        b.kind,
        b.status,
        b.status === 'expected' ? b.expected_on : null,
        req.user!.id,
      ])
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'tax_document.status', entity: id, detail: { participation: p.id, status: b.status } })
      return { status: b.status }
    })
  })

  type Upload = { Params: { pid: string }; Querystring: { kind?: string; name?: string } }
  const addTaxFile = async (req: FastifyRequest<Upload>, reply: FastifyReply) => {
    const who = req.user!
    const pid = Uuid.parse(req.params.pid)
    const kind = Kind.parse(req.query.kind)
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
    const p0 = await slotOwner(d.db, pid)
    const check = (deal: D3Deal, p: Awaited<ReturnType<typeof slotOwner>>, current: TaxStatus) =>
      taxChangeRefusal({ dealState: deal.state, invested: holdsInvestment(p), current, today: d.today() }, { status: 'ready', expectedOn: null, hasFile: true })
    // before storing anything: the same checks as in the transaction below
    await d.reviewTx(who, p0.deal_id, async (c, deal) => {
      const refusal = check(deal, p0, (await taxSlot(c, p0.id)).status)
      if (refusal) throw new Refused(refusal)
    })
    const epoch = await instanceEpoch(d.db)
    const a = await d.adapters()
    if (!(await a.scanner.scan(data)).clean) return reply.code(422).send({ error: 'this file did not pass the virus check' })
    const fileId = randomUUID()
    const sealed = d.k.encrypt(data)
    const key = `tax/${pid}/${fileId}`
    try {
      await a.storage.put(key, sealed.ciphertext)
    } catch (e) {
      if (e instanceof StorageFull) return reply.code(507).send({ error: e.message })
      throw e
    }
    try {
      await d.reviewTx(who, p0.deal_id, async (c, deal) => {
        await c.query('SELECT 1 FROM instance_profile WHERE id = 1 FOR SHARE')
        if ((await instanceEpoch(c)) !== epoch) throw new Refused('The instance changed while this file was being added. Add it again.')
        const p = await slotOwner(c, pid)
        const refusal = check(deal, p, (await taxSlot(c, p.id)).status)
        if (refusal) throw new Refused(refusal)
        await c.query(
          'INSERT INTO stored_file (id, scope, owner_id, requirement, display_name, content_type, sha256, size_bytes, scan_status, storage_key, key_id, wrapped_key, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
          [
            fileId,
            'tax_document',
            p.id,
            kind,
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
        const id = randomUUID()
        await c.query("INSERT INTO tax_document (id, participation_id, deal_id, kind, status, file_id, set_by) VALUES ($1, $2, $3, $4, 'ready', $5, $6)", [
          id,
          p.id,
          deal.id,
          kind,
          fileId,
          who.id,
        ])
        // R-CLS-05.1: a transactional mail with fixed words; it names no company, amount or person
        if (taxMail({ status: 'ready', expectedOn: null, hasFile: true }))
          await d.mail.investor(c, { action: 'tax_document_ready', audience: { kind: 'account', userId: p.user_id }, to: p.email, dealId: deal.id })
        await appendAudit(c, d.k, { actor: who.id, action: 'tax_document.added', entity: id, detail: { participation: p.id, file: fileId } })
      })
    } catch (e) {
      await a.storage.delete(key).catch(() => undefined)
      throw e
    }
    await d.mail.flush()
    return { id: fileId }
  }

  void app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: FILE_LIMIT }, (_r, body, done) => done(null, body))
    scope.post<Upload>(
      '/api/review/participations/:pid/tax-document/file',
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
      async (req, reply) => uploads.work(req, reply, () => addTaxFile(req, reply)),
    )
  })

  // ---------- the investor's own files (canSeeOwnExecutedDocs) ----------

  /** The person's own participation; anyone else's is Not found. */
  async function own(c: Q, pid: string, userId: string) {
    const p = (
      await c.query<{ id: string; user_id: string; deal_id: string; outcome: string; invested_minor: string | null; state: AnyDealState }>(
        `SELECT p.id, p.user_id, p.deal_id, p.outcome, p.invested_minor::text, d.state FROM participation p JOIN deal d ON d.id = p.deal_id
          WHERE p.id = $1 AND p.user_id = $2 AND p.created_at >= ${REAL_SINCE}`,
        [pid, userId],
      )
    ).rows[0]
    if (!p || !canSeeOwnExecutedDocs(p.user_id === userId)) throw new Refused(NOT_FOUND)
    return p
  }

  const certificateOf = async (c: Q, pid: string) =>
    (await c.query<{ body: string; issued_on: string }>('SELECT body, issued_on::text FROM certificate WHERE participation_id = $1', [pid])).rows[0] ?? null
  const certificatePdf = (body: string) => renderPdf([{ text: body }], 'Investment certificate')

  /** The arrived tax document's stored file, or null. */
  async function taxFile(c: Q, pid: string) {
    const slot = await taxSlot(c, pid)
    if (slot.status !== 'ready' || !slot.file_id) return null
    return (
      (
        await c.query<{ content_type: string; storage_key: string; key_id: string; wrapped_key: Buffer }>(
          "SELECT content_type, storage_key, key_id, wrapped_key FROM stored_file WHERE id = $1 AND scope = 'tax_document' AND owner_id = $2 AND removed_at IS NULL",
          [slot.file_id, pid],
        )
      ).rows[0] ?? null
    )
  }
  async function openFile(f: { storage_key: string; key_id: string; wrapped_key: Buffer }) {
    const sealed = await (await d.adapters()).storage.get(f.storage_key)
    return sealed ? d.k.decrypt(f.key_id, f.wrapped_key, sealed) : null
  }
  const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' }

  /** R-ADM-13: the deal's signed agreement, for someone who holds this investment (canSeeSignedAgreement); else null. */
  async function agreementFor(c: Q, p: Awaited<ReturnType<typeof own>>) {
    const invested = holdsInvestment(p) ? BigInt(p.invested_minor!) : null
    return canSeeSignedAgreement({ state: p.state, administers: false, invested }) ? signedAgreementFile(c, p.deal_id) : null
  }

  app.get<{ Params: { id: string } }>('/api/my/participations/:id/documents', verified, async (req) => {
    const who = req.user!
    return tx(d.db, async (c) => {
      const p = await own(c, Uuid.parse(req.params.id), who.id)
      const cert = await certificateOf(c, p.id)
      const slot = await taxSlot(c, p.id)
      const signed = (await signedSheetPdf(c, p.id)) !== null
      const agreement = await agreementFor(c, p)
      return {
        signed_deal_sheet: signed,
        signed_agreement: agreement ? { name: agreement.display_name, added_at: agreement.created_at } : null,
        certificate: cert ? { issued_on: cert.issued_on } : null,
        tax_document: { kind: slot.kind, status: slot.status, expected_on: slot.expected_on },
        keep_a_copy: cert ? KEEP_A_COPY : null,
      }
    })
  })

  app.get<{ Params: { id: string } }>('/api/my/participations/:id/certificate', verified, async (req, reply) => {
    const who = req.user!
    const cert = await tx(d.db, async (c) => {
      const p = await own(c, Uuid.parse(req.params.id), who.id)
      const x = await certificateOf(c, p.id)
      if (!x) throw new Refused(NOT_FOUND)
      return x
    })
    reply.header('Content-Type', 'application/pdf').header('Content-Disposition', 'attachment; filename="investment-certificate.pdf"')
    return reply.send(await certificatePdf(cert.body))
  })

  app.get<{ Params: { id: string } }>('/api/my/participations/:id/tax-document', verified, async (req, reply) => {
    const who = req.user!
    const f = await tx(d.db, async (c) => taxFile(c, (await own(c, Uuid.parse(req.params.id), who.id)).id))
    if (!f) return reply.code(404).send({ error: NOT_FOUND })
    return downloads.work(
      req,
      reply,
      async () => {
        const data = await openFile(f)
        if (!data) return reply.code(404).send({ error: NOT_FOUND })
        return reply
          .header('content-disposition', `attachment; filename="tax-document.${EXT[f.content_type] ?? 'bin'}"`)
          .type(f.content_type)
          .send(data)
      },
      who.id,
    )
  })

  app.get<{ Params: { id: string } }>('/api/my/participations/:id/signed-agreement', verified, async (req, reply) => {
    const who = req.user!
    const f = await tx(d.db, async (c) => agreementFor(c, await own(c, Uuid.parse(req.params.id), who.id)))
    if (!f) return reply.code(404).send({ error: NOT_FOUND })
    return downloads.work(
      req,
      reply,
      async () => {
        const data = await openFile(f)
        if (!data) return reply.code(404).send({ error: NOT_FOUND })
        return reply
          .header('content-disposition', `attachment; filename="signed-agreement.${EXT[f.content_type] ?? 'bin'}"`)
          .type(f.content_type)
          .send(data)
      },
      who.id,
    )
  })

  /** R-CLS-05.2: why the files were not put together, and what to do instead. */
  const zipUnreadWords = (unread: string[]) =>
    `${unread.join(' and ').replace(/^t/, 'T')} could not be read just now, so the files were not put together. Try again later, or download each file on its own.`

  // R-CLS-05.2: every file of this investment in one download
  app.get<{ Params: { id: string } }>('/api/my/participations/:id/documents/all', verified, async (req, reply) => {
    const who = req.user!
    const found = await tx(d.db, async (c) => {
      const p = await own(c, Uuid.parse(req.params.id), who.id)
      return { sheet: await signedSheetPdf(c, p.id), cert: await certificateOf(c, p.id), tax: await taxFile(c, p.id), agreement: await agreementFor(c, p) }
    })
    if (!found.sheet && !found.cert && !found.tax && !found.agreement) return reply.code(404).send({ error: NOT_FOUND })
    return downloads.work(
      req,
      reply,
      async () => {
        const entries: ZipEntry[] = []
        const unread: string[] = []
        // Codex r2 m3: a storage or decryption error names the file as a missing one does; the error itself is only logged
        const read = (f: Parameters<typeof openFile>[0], what: string) =>
          openFile(f).catch((e: unknown) => {
            req.log.error({ err: e, what }, 'a document for the download of all could not be read')
            return null
          })
        if (found.sheet) entries.push({ name: 'deal-sheet.pdf', data: found.sheet })
        if (found.cert) entries.push({ name: 'investment-certificate.pdf', data: await certificatePdf(found.cert.body) })
        if (found.tax) {
          const data = await read(found.tax, 'tax document')
          if (data) entries.push({ name: `tax-document.${EXT[found.tax.content_type] ?? 'bin'}`, data })
          else unread.push('the tax document')
        }
        if (found.agreement) {
          const data = await read(found.agreement, 'signed agreement')
          if (data) entries.push({ name: `signed-agreement.${EXT[found.agreement.content_type] ?? 'bin'}`, data })
          else unread.push('the signed agreement')
        }
        // a file listed but not read is not left out quietly (Codex r1 #21); the single downloads stay the way out
        if (unread.length) return reply.code(503).send({ error: zipUnreadWords(unread) })
        return reply.header('content-disposition', 'attachment; filename="investment-documents.zip"').type('application/zip').send(zip(entries))
      },
      who.id,
    )
  })

  // the reviewer's look at an uploaded tax document, before or after it went out
  app.get<{ Params: { pid: string } }>('/api/review/participations/:pid/tax-document/file', reviewer, async (req, reply) => {
    const who = req.user!
    const pid = Uuid.parse(req.params.pid)
    const p0 = await slotOwner(d.db, pid)
    const f = await d.reviewTx(who, p0.deal_id, async (c) => {
      const x = await taxFile(c, pid)
      if (x) await appendAudit(c, d.k, { actor: who.id, action: 'tax_document.viewed', entity: pid })
      return x
    })
    if (!f) return reply.code(404).send({ error: NOT_FOUND })
    return downloads.work(
      req,
      reply,
      async () => {
        const data = await openFile(f)
        if (!data) return reply.code(404).send({ error: NOT_FOUND })
        return reply.header('content-disposition', 'attachment; filename="tax-document"').type(f.content_type).send(data)
      },
      who.id,
    )
  })
}
