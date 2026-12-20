// The release sheet before the company is paid (PRD R-CLS-06; tech design §8.3 end, D5 chunk 5a). The rules are in
// `lib/releaseSheet.ts`; this file builds the sheet from the stored facts, keeps it, and voids it in the transaction of
// whatever makes it wrong. A reviewer with no stake prepares it and another approves it; the money goes out outside the software.
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { ClosingFacts } from '../lib/dealLife.ts'
import { activeHold } from '../lib/gate.ts'
import { approveRefusal, prepareRefusal, seenDiffers, voidMail, VOID_WHY, type VoidWhy } from '../lib/releaseSheet.ts'
import { appendAudit } from '../store/audit.ts'
import type { Keyring } from '../store/crypto.ts'
import type { Db, Tx } from '../store/db.ts'
import type { SessionUser } from './auth.ts'
import { approvedSnapshot, dealGateFacts, payoutExceptionOpen, REAL_SINCE, type D3Deal, type Q } from './d3Core.ts'
import { closingPeople, type Qualified } from './d5Closing.ts'
import { bankVerified, currentBank, currentStage } from './d5Tasks.ts'
import { dealCurrency } from './ledger.ts'
import type { MailQueue } from './outbox.ts'
import { Refused } from './requests.ts'

const NOT_FOUND = 'Not found.'

const Hash = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const Minor = z
  .string()
  .regex(/^[1-9][0-9]{0,17}$/)
  .transform(BigInt)

interface SheetSnapshot {
  id: string
  inputs_sha256: string
  confirmed_by: string
  confirmed_at: Date
  allocation: { lines: Array<{ allocated: boolean; participation: string; target_minor: string }>; totals?: { wire_minor: string } }
}

/** The confirmation that holds now, with what the sheet reads from it. */
const confirmation = async (c: Q, dealId: string) =>
  (
    await c.query<SheetSnapshot>(
      'SELECT id, inputs_sha256, confirmed_by, confirmed_at, allocation FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL',
      [dealId],
    )
  ).rows[0] ?? null

/** TC-IO-02's definition: money recorded by hand that no import made or is paired with. Only a hint on the sheet. */
async function unpairedManual(c: Q, dealId: string): Promise<number> {
  return (
    await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM receipt r JOIN participation p ON p.id = r.participation_id
        WHERE p.deal_id = $1 AND p.created_at >= ${REAL_SINCE} AND r.reversed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM imported_line l WHERE l.receipt_id = r.id AND (l.origin OR l.ended_at IS NULL))`,
      [dealId],
    )
  ).rows[0]!.n
}

interface SheetRow {
  id: string
  deal_id: string
  snapshot_id: string
  snapshot_inputs_sha256: string
  bank_account_id: string
  bank_version: number
  payee: string
  account_fields: Record<string, string>
  amount_minor: string
  currency: string
  deal_name: string
  confirmed_by: string
  confirmed_at: Date
  unpaired_manual: number
  prepared_by: string
  prepared_at: Date
  approved_by: string | null
  approved_at: Date | null
}
const SHEET_COLS =
  'id, deal_id, snapshot_id, snapshot_inputs_sha256, bank_account_id, bank_version, payee, account_fields, amount_minor::text AS amount_minor, currency, deal_name, confirmed_by, confirmed_at, unpaired_manual, prepared_by, prepared_at, approved_by, approved_at'
const openSheet = async (c: Q, dealId: string, lock = false) =>
  (await c.query<SheetRow>(`SELECT ${SHEET_COLS} FROM release_sheet WHERE deal_id = $1 AND voided_at IS NULL${lock ? ' FOR UPDATE' : ''}`, [dealId])).rows[0] ??
  null

const held = async (c: Q, deal: D3Deal) => activeHold((await dealGateFacts(c, deal)).holds)

export interface ReleaseDeps {
  k: Keyring
  mail: MailQueue
  db: Db
  today: () => string
  qualified: Qualified
  /** R-CLS-01 as asked for (`closingFacts`); its raised total is replaced by B of the confirmation. */
  closingFacts: (c: Q, deal: D3Deal, day: string) => Promise<ClosingFacts>
  reviewTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
}

/** Mail to the people named on a sheet (staff accounts). */
async function tellNamed(c: Q, mail: MailQueue, ids: readonly string[], m: { subject: string; body: string }, dealId: string, kind: 'account' | 'urgent' = 'account') {
  // an urgent notice goes to a closed account too, as `decideSend` allows: its holder may still have the sheet
  const open = kind === 'urgent' ? 'anonymised_at IS NULL' : 'disabled_at IS NULL'
  const rows = (await c.query<{ id: string; email: string }>(`SELECT id, email FROM user_account WHERE id = ANY($1::uuid[]) AND ${open}`, [ids])).rows
  for (const r of rows) await mail.queue(c, { audience: { kind, userId: r.id }, to: r.email, subject: m.subject, body: m.body, dealId })
}

/**
 * R-CLS-06: voids the deal's sheet that is not voided, in the caller's transaction, and tells the people on it (urgently once
 * approved). `noWire` is the operator's word that the money did not go out, required before cancelling or going back to live.
 * Returns whether there was a sheet.
 */
export async function voidSheet(c: Tx, x: { k: Keyring; mail: MailQueue }, dealId: string, why: VoidWhy, actor: string, noWire?: { note: string; by: string }) {
  const s = await openSheet(c, dealId, true)
  if (!s) return false
  // a sheet whose money has gone out (a payout recorded and not returned) is left alone: voiding it would tell its signers
  // not to pay a company already paid. A payout that came back is marked returned first, so its sheet is voided then.
  if ((await c.query("SELECT 1 FROM disbursement WHERE deal_id = $1 AND exception <> 'returned'", [dealId])).rowCount) return false
  await c.query('UPDATE release_sheet SET voided_at = clock_timestamp(), void_reason = $2, no_wire_note = $3, no_wire_by = $4 WHERE id = $1', [
    s.id,
    VOID_WHY[why],
    noWire?.note ?? null,
    noWire?.by ?? null,
  ])
  await appendAudit(c, x.k, { actor, action: 'release_sheet.voided', entity: s.id, detail: { deal: dealId, why, approved: s.approved_by !== null } })
  const named = s.approved_by ? [s.prepared_by, s.approved_by] : [s.prepared_by]
  // R-OP-01: a sheet of the sandbox days stands for no money, and its signers get no mail about it from the real mode
  if (!(await c.query(`SELECT 1 FROM release_sheet WHERE id = $1 AND prepared_at >= ${REAL_SINCE}`, [s.id])).rowCount) return true
  await tellNamed(c, x.mail, named, voidMail(s.approved_by !== null, why), dealId, s.approved_by ? 'urgent' : 'account')
  return true
}

/**
 * R-CMP-01: a hold voids the sheet of every deal it covers, in the hold's transaction, so that nobody pays on it (a sheet
 * already paid on stays, see `voidSheet`).
 */
export async function voidSheetsUnderHold(
  c: Tx,
  x: { k: Keyring; mail: MailQueue },
  level: 'deal' | 'lead' | 'instance',
  target: string | null,
  actor: string,
) {
  const deals = (
    await c.query<{ deal_id: string }>(
      `SELECT s.deal_id FROM release_sheet s JOIN deal d ON d.id = s.deal_id
        WHERE s.voided_at IS NULL AND ($1 = 'instance' OR ($1 = 'deal' AND d.id = $2::uuid) OR ($1 = 'lead' AND d.lead_user = $2::uuid))
          ORDER BY s.deal_id`,
      [level, target],
    )
  ).rows
  for (const r of deals) await voidSheet(c, x, r.deal_id, 'hold', actor)
}

/**
 * R-CLS-01 and R-CLS-01.2 as approving a sheet and recording the payout check them again: the minimum raise on the sum of
 * allocated T in the confirmation that holds, and each allocated person still active with nothing missing. With no
 * confirmation the raise is the committed T (the missing confirmation is its own reason).
 */
export async function settleChecks(c: Q, deal: D3Deal, d: Pick<ReleaseDeps, 'today' | 'qualified' | 'closingFacts'>) {
  const snap = await confirmation(c, deal.id)
  const lines = snap?.allocation.lines.filter((l) => l.allocated) ?? []
  const active = new Map((await closingPeople(c, deal, d.today(), d.qualified)).map((p) => [p.id, p]))
  const asked = await d.closingFacts(c, deal, d.today())
  return {
    snap,
    closing: snap ? { ...asked, raisedMinor: lines.reduce((a, l) => a + BigInt(l.target_minor), 0n) } : asked,
    allocationIneligible: lines.filter((l) => (active.get(l.participation)?.gaps.length ?? 1) > 0).length,
  }
}

/**
 * Codex r1 #4: a step that approves a sheet or settles the deal holds, after the deal, the lead entity, the deal's participations and its valid
 * snapshot, in that order, before reading them. The pre-commit recheck (R-CLS-04) locks the snapshot after the participation
 * it touched, so a confirmation cannot end between this step's checks and its commit; it ends first or waits for it.
 * Codex D5 r3 R8: an entity change or KYC decision holds the deals it can touch before the entity (d1.ts `dealsBeforeEntity`),
 * and an account held for a write is held without a key update, so the mail this step queues (rows checked by the person's
 * and the deal's key) never waits on either.
 */
export async function lockForSettling(c: Tx, dealId: string) {
  // Codex r2 M4: the lead entity first, shared: its edits and KYC decisions hold it for update before they touch participations,
  // so the lead's KYC read below cannot be overtaken by a new identity version committing before this step does
  await c.query(
    'SELECT e.id FROM deal dl JOIN syndicate s ON s.id = dl.syndicate_id JOIN legal_entity e ON e.id = s.lead_entity WHERE dl.id = $1 FOR SHARE OF e',
    [dealId],
  )
  await c.query('SELECT id FROM participation WHERE deal_id = $1 ORDER BY id FOR UPDATE', [dealId])
  await c.query('SELECT id FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL FOR UPDATE', [dealId])
}

/** The approved sheet not voided, or null (R-CLS-06.1 settles only on one of the same amount). */
export async function approvedSheet(c: Q, dealId: string) {
  const s = await openSheet(c, dealId)
  return s?.approved_by ? { id: s.id, amountMinor: BigInt(s.amount_minor) } : null
}

/** R-CLS-06: whether the deal has a sheet that is not voided (a cancel or a return to live needs the "not sent" note then). */
export const hasOpenSheet = async (c: Q, dealId: string) => (await openSheet(c, dealId)) !== null

export function registerRelease(app: FastifyInstance, d: ReleaseDeps) {
  const reviewer = { config: { gate: 'canReviewDeals' as const } }
  const Uuid = z.uuid()

  /** What the system puts on a sheet now, or why it cannot. */
  async function draftOf(c: Q, deal: D3Deal) {
    const snap = await confirmation(c, deal.id)
    const wire = snap?.allocation.totals?.wire_minor
    const bank = await currentBank(c, deal.id)
    const refusal = prepareRefusal({
      dealState: deal.state,
      stage: await currentStage(c, deal.id),
      held: await held(c, deal),
      payoutException: await payoutExceptionOpen(c, deal.id),
      confirmation: !!snap && wire !== undefined,
      nothingToPay: wire !== undefined && BigInt(wire) <= 0n,
      bankVerified: bankVerified(bank),
      openSheet: (await openSheet(c, deal.id)) !== null,
    })
    const content =
      snap && wire !== undefined && bank
        ? {
            snapshot_id: snap.id,
            snapshot_hash: snap.inputs_sha256,
            bank_account_id: bank.id,
            bank_version: bank.version,
            payee: bank.holder,
            account_fields: bank.account_fields,
            amount_minor: BigInt(wire),
            currency: await dealCurrency(c, deal.id),
            deal_name: (await approvedSnapshot(c, deal))?.snapshot.basics?.name || deal.public_code,
            confirmed_by: snap.confirmed_by,
            confirmed_at: snap.confirmed_at,
          }
        : null
    return { refusal, content, snap }
  }

  /** R-CLS-06's checks at approval, every reason listed. */
  async function approvalRefusal(c: Q, deal: D3Deal, s: SheetRow & { voided?: boolean }, userId: string) {
    const { snap, closing, allocationIneligible } = await settleChecks(c, deal, d)
    const bank = await currentBank(c, deal.id)
    return approveRefusal({
      userId,
      preparedBy: s.prepared_by,
      voided: s.voided === true,
      approved: s.approved_by !== null,
      dealState: deal.state,
      payoutException: await payoutExceptionOpen(c, deal.id),
      closing,
      allocationIneligible,
      snapshotCurrent: snap?.id === s.snapshot_id,
      bankCurrent: bankVerified(bank) && bank!.id === s.bank_account_id,
      amountMatches: snap?.allocation.totals?.wire_minor === s.amount_minor,
    })
  }

  const sheetView = (s: SheetRow) => ({
    id: s.id,
    status: s.approved_by ? 'approved' : 'prepared',
    snapshot_id: s.snapshot_id,
    snapshot_hash: s.snapshot_inputs_sha256,
    bank_version: s.bank_version,
    payee: s.payee,
    account_fields: s.account_fields,
    amount_minor: s.amount_minor,
    currency: s.currency,
    deal_name: s.deal_name,
    final_amounts_confirmed_by: s.confirmed_by,
    final_amounts_confirmed_at: s.confirmed_at,
    unpaired_manual_when_prepared: s.unpaired_manual,
    prepared_by: s.prepared_by,
    prepared_at: s.prepared_at,
    approved_by: s.approved_by,
    approved_at: s.approved_at,
  })

  app.get<{ Params: { id: string } }>('/api/review/deals/:id/release-sheet', reviewer, async (req) =>
    d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const s = await openSheet(c, deal.id)
      const unpaired = await unpairedManual(c, deal.id)
      if (s)
        return {
          state: deal.state,
          sheet: sheetView(s),
          unpaired_manual_now: unpaired,
          approve_refusal: s.approved_by ? null : await approvalRefusal(c, deal, s, req.user!.id),
        }
      const dr = await draftOf(c, deal)
      return {
        state: deal.state,
        sheet: null,
        draft: dr.content && { ...dr.content, amount_minor: String(dr.content.amount_minor) },
        unpaired_manual_now: unpaired,
        prepare_refusal: dr.refusal,
      }
    }),
  )

  // R-CLS-06: the person who submits the system's sheet for approval is its preparer; the page names what it showed
  app.post<{ Params: { id: string } }>('/api/review/deals/:id/release-sheet', reviewer, async (req) => {
    const b = z.strictObject({ snapshot_hash: Hash, bank_version: z.number().int().min(1), amount_minor: Minor }).parse(req.body)
    return d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const dr = await draftOf(c, deal)
      if (dr.refusal) throw new Refused(dr.refusal)
      const x = dr.content!
      if (
        seenDiffers(
          { snapshotHash: b.snapshot_hash, bankVersion: b.bank_version, amountMinor: b.amount_minor },
          { snapshotHash: x.snapshot_hash, bankVersion: x.bank_version, amountMinor: x.amount_minor },
        )
      )
        throw new Refused('The release sheet on your page is out of date: reload it and check it again.')
      const id = randomUUID()
      await c.query(
        `INSERT INTO release_sheet (id, deal_id, snapshot_id, snapshot_inputs_sha256, bank_account_id, bank_version, payee, account_fields, amount_minor, currency,
                                    deal_name, confirmed_by, confirmed_at, unpaired_manual, prepared_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          id,
          deal.id,
          x.snapshot_id,
          x.snapshot_hash,
          x.bank_account_id,
          x.bank_version,
          x.payee,
          JSON.stringify(x.account_fields),
          String(x.amount_minor),
          x.currency,
          x.deal_name,
          x.confirmed_by,
          x.confirmed_at,
          await unpairedManual(c, deal.id),
          req.user!.id,
        ],
      )
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'release_sheet.prepared', entity: id, detail: { deal: deal.id, snapshot: x.snapshot_id } })
      return { id }
    })
  })

  app.post<{ Params: { id: string } }>('/api/review/release-sheets/:id/approve', reviewer, async (req) => {
    z.strictObject({}).parse(req.body ?? {})
    const id = Uuid.parse(req.params.id)
    const dealId = (await d.db.query<{ deal_id: string }>('SELECT deal_id FROM release_sheet WHERE id = $1', [id])).rows[0]?.deal_id
    if (!dealId) throw new Refused(NOT_FOUND)
    const r = await d.reviewTx(req.user!, dealId, async (c, deal) => {
      await lockForSettling(c, deal.id)
      const s = (
        await c.query<SheetRow & { voided: boolean }>(`SELECT ${SHEET_COLS}, voided_at IS NOT NULL AS voided FROM release_sheet WHERE id = $1 FOR UPDATE`, [id])
      ).rows[0]!
      const why = await approvalRefusal(c, deal, s, req.user!.id)
      if (why) throw new Refused(why)
      await c.query('UPDATE release_sheet SET approved_by = $2, approved_at = clock_timestamp() WHERE id = $1', [id, req.user!.id])
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'release_sheet.approved', entity: id, detail: { deal: deal.id } })
      await tellNamed(
        c,
        d.mail,
        [s.prepared_by],
        {
          subject: 'A release sheet you prepared is approved',
          body: 'A second person has approved a release sheet you prepared. The company can now be paid as it says.',
        },
        deal.id,
      )
      return { status: 'approved' as const }
    })
    await d.mail.flush()
    return r
  })
}
