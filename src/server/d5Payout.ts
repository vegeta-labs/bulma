// Recording the payout to the company, and the payout exception (PRD R-CLS-06.1, §5.1; tech design §8.3 end, D5 chunk 5b).
// The money goes out outside the software, so recording it is never refused: `recordPayout` in `lib/dealLife.ts` says whether
// it settles the deal or opens a payout exception, with every reason. A second person, not the one who recorded it, ends the
// exception: accepted (the deal settles on a confirmation that fits today's figures) or the money came back (the release goes again).
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { acceptRefusal, decideLife, moneyBack, recordPayout, refundOnRestore, restoreRefusal, stillOut, type LifeEvent, type LifeState } from '../lib/dealLife.ts'
import { MIN_MONEY_DATE } from '../lib/statement.ts'
import { submissionDigest } from '../lib/submission.ts'
import { workKey } from '../lib/workQueue.ts'
import { appendAudit } from '../store/audit.ts'
import type { Tx } from '../store/db.ts'
import type { Keyring } from '../store/crypto.ts'
import type { SessionUser } from './auth.ts'
import { dealById, logParticipation, type D3Deal, type Q } from './d3Core.ts'
import { staffMoneyTx } from './d4Money.ts'
import { validSnapshot } from './d5Handoff.ts'
import { approvedSheet, hasOpenSheet, lockForSettling, settleChecks, voidSheet, type ReleaseDeps } from './d5Release.ts'
import { payoutEndsStages, startTaskList } from './d5Tasks.ts'
import { cancelUnsentRefunds, dealCurrency, hasStake, loadMoney, tellReviewers } from './ledger.ts'
import { Refused } from './requests.ts'
import { refreshRelationship, tellLeads } from './allocation.ts'

const NOT_FOUND = 'Not found.'
const SENT_OTHER = 'This form was already sent with other details: reload the page to see what was recorded.'
type ReturnForm = { reason: string; returned_on?: string; evidence?: string; payout?: string; amount_minor?: bigint; submission_id?: string }
/** Codex r2 M5: the money-back form's fingerprint, on the deal it was sent to */
const returnDigest = (k: Keyring, dealId: string, b: ReturnForm) =>
  submissionDigest((s) => k.hmac(s), 'payout-return', dealId, {
    reason: b.reason,
    returned_on: b.returned_on,
    evidence: b.evidence,
    payout: b.payout,
    amount_minor: b.amount_minor,
  })
const Note = z.string().trim().min(3).max(2000)
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const Minor = z
  .string()
  .regex(/^[1-9][0-9]{0,17}$/)
  .transform(BigInt)

export interface PayoutDeps extends Pick<ReleaseDeps, 'k' | 'mail' | 'db' | 'today' | 'qualified' | 'closingFacts' | 'reviewTx'> {
  now: () => Date
  /** The state move with its review event and audit (d4Life's `moveDeal`). */
  moveDeal: (c: Tx, deal: D3Deal, to: LifeState, event: LifeEvent | 'record_payout', actor: string, reason: string | null) => Promise<void>
  /** What asking for closing does from `live` (links paused, proposals and the waitlist ended), for a payout recorded on a live deal. */
  pauseForClosing: (c: Tx, deal: D3Deal, actor: string) => Promise<void>
  /** R-CLS-06.1 「当时生效」: the lead's closing decisions take effect as entering `closing` would apply them; returns how many were excluded. */
  applyDecisions: (c: Tx, deal: D3Deal, actor: string) => Promise<number>
}

/** A real calendar day, not after today and not before 2000, like the other typed money dates (§5.7 (10)). */
function paidOnRefusal(day: string, today: string): string | null {
  const t = new Date(`${day}T00:00:00Z`)
  if (Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== day) return 'Give the day the money was paid.'
  if (day < MIN_MONEY_DATE) return 'The day the money was paid cannot be before 2000.'
  return day > today ? 'The day the money was paid cannot be in the future.' : null
}

interface OpenPayout {
  id: string
  recorded_by: string
  paidOn: string
  amountMinor: bigint
  /** What the company has sent back on it so far (Codex r1 #11). */
  returnedMinor: bigint
}
const openPayouts = async (c: Q, dealId: string, lock = false): Promise<OpenPayout[]> =>
  (
    await c.query<{ id: string; recorded_by: string; paid_on: string; amount: string; back: string }>(
      `SELECT d.id, d.recorded_by, to_char(d.paid_on, 'YYYY-MM-DD') AS paid_on, d.amount_minor::text AS amount,
              (SELECT coalesce(sum(r.amount_minor), 0) FROM payout_return r WHERE r.disbursement_id = d.id)::text AS back
         FROM disbursement d WHERE d.deal_id = $1 AND d.exception = 'open' ORDER BY d.recorded_at, d.id${lock ? ' FOR UPDATE' : ''}`,
      [dealId],
    )
  ).rows.map((r) => ({ id: r.id, recorded_by: r.recorded_by, paidOn: r.paid_on, amountMinor: BigInt(r.amount), returnedMinor: BigInt(r.back) }))

const SETTLED_MAIL = {
  subject: 'Your deal is settled',
  body: 'The payout to the company has been recorded and the deal is settled. The documents for the investors come next.',
}

export function registerPayout(app: FastifyInstance, d: PayoutDeps) {
  const money = { config: { gate: 'canRecordMoney' as const } }
  const reviewer = { config: { gate: 'canReviewDeals' as const } }
  const Uuid = z.uuid()

  /** Settling, in the move's transaction: stage ④ ends on the payout (with ② and ③ if still open), the leads are told. */
  async function settle(c: Tx, deal: D3Deal, event: LifeEvent | 'record_payout', actor: string, reason: string | null) {
    await d.moveDeal(c, deal, 'settled', event, actor, reason)
    await payoutEndsStages(c, d, deal, actor, d.now())
    await tellLeads(c, d.mail, deal, SETTLED_MAIL.subject, SETTLED_MAIL.body)
  }

  // R-CLS-06.1: a reviewer or an admin records what went out; a stake does not stop the record, it makes it an exception
  app.post<{ Params: { id: string } }>('/api/review/deals/:id/payout', money, async (req) => {
    const who = req.user!
    const b = z.strictObject({ paid_on: Day, amount_minor: Minor, evidence: Note, submission_id: Uuid }).parse(req.body)
    const dealId = Uuid.parse(req.params.id)
    const r = await staffMoneyTx(d.db, who, async (c) => {
      const deal = await dealById(c, dealId, true)
      if (!deal) throw new Refused(NOT_FOUND)
      // Codex r1 #10: the same form sent again (a reply lost after the commit) finds its record; nothing is recorded twice.
      // Codex r2 M5: it is the same form when its fingerprint is, which the expiry job's blanking does not touch
      const digest = submissionDigest((s) => d.k.hmac(s), 'payout', deal.id, b)
      const sent = (
        await c.query<{ id: string; submission_sha256: string; exception_reasons: string[] }>(
          'SELECT id, submission_sha256, exception_reasons FROM disbursement WHERE submission_id = $1',
          [b.submission_id],
        )
      ).rows[0]
      if (sent) {
        if (sent.submission_sha256 !== digest) throw new Refused(SENT_OTHER)
        return { id: sent.id, state: deal.state as 'settled' | 'closing', exception: sent.exception_reasons.length ? sent.exception_reasons : null }
      }
      const why = paidOnRefusal(b.paid_on, d.today())
      if (why) throw new Refused(why)
      const from = deal.state as LifeState
      await lockForSettling(c, deal.id)
      const sheet = await approvedSheet(c, deal.id)
      const checks = await settleChecks(c, deal, d)
      const stake = await hasStake(c, who, deal.id)
      const decision = recordPayout(from, {
        userId: who.id,
        recorderConflicted: stake,
        payoutException: (await openPayouts(c, deal.id)).length > 0,
        releaseOrder: sheet,
        amountMinor: b.amount_minor,
        closing: checks.closing,
        allocationIneligible: checks.allocationIneligible,
        confirmationValid: checks.snap !== null,
      })
      if (!decision.ok) throw new Refused(decision.reason)
      const reasons = decision.to === 'closing' ? decision.exception : []
      const id = randomUUID()
      await c.query(
        // the exception's owner is its work-queue assignment (R-CLS-06.1 「有负责人并进工作台」); `exception_owner` is no longer written
        `INSERT INTO disbursement (id, deal_id, from_state, release_sheet_id, snapshot_id, paid_on, amount_minor, currency, evidence, recorded_by, exception, exception_reasons,
                                   submission_id, submission_sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          id,
          deal.id,
          from,
          sheet?.id ?? null,
          checks.snap?.id ?? null,
          b.paid_on,
          String(b.amount_minor),
          await dealCurrency(c, deal.id),
          b.evidence,
          who.id,
          reasons.length ? 'open' : 'none',
          reasons,
          b.submission_id,
          digest,
        ],
      )
      await appendAudit(c, d.k, { actor: who.id, action: 'payout.recorded', entity: id, detail: { deal: deal.id, from, exception: reasons.length > 0 } })
      if (!reasons.length) {
        await settle(c, deal, 'record_payout', who.id, null)
        return { id, state: 'settled' as const, exception: null }
      }
      // the exception: back in (or kept in) `closing` with a task list; it is somebody's on the work queue
      if (from !== 'closing') {
        await d.moveDeal(c, deal, 'closing', 'record_payout', who.id, null)
        if (from === 'live') await d.pauseForClosing(c, deal, who.id)
        // the decisions the lead already made take effect now: an exclusion ends the person with a refund to-do
        const excluded = await d.applyDecisions(c, deal, who.id)
        // R-CLS-02: entering stage ① sends its mail
        const stage = await startTaskList(c, d.k, deal, who.id, d.now())
        await tellLeads(
          c,
          d.mail,
          deal,
          'A payout to the company was recorded on your deal',
          `A payout to the company has been recorded before the deal was ready to close. The deal is now closing while a reviewer sorts it out.${excluded ? ` ${excluded} investor(s) were excluded as you decided.` : ''}\n\n${stage}`,
        )
      }
      if (!stake)
        await c.query('INSERT INTO work_item_assignment (id, item_key, assignee, assigned_by) VALUES ($1, $2, $3, $3)', [
          randomUUID(),
          workKey('payout_exception', id),
          who.id,
        ])
      await tellReviewers(
        c,
        d.mail,
        'A payout needs sorting out',
        'A payout to a company was recorded that did not settle its deal. Refund approvals on the deal wait until another person accepts it or records the money coming back.',
      )
      return { id, state: 'closing' as const, exception: reasons }
    })
    await d.mail.flush()
    return r
  })

  app.get<{ Params: { id: string } }>('/api/review/deals/:id/payouts', reviewer, async (req) =>
    d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const rows = (
        await c.query(
          `SELECT id, from_state, release_sheet_id, snapshot_id, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, amount_minor::text AS amount_minor, currency, evidence,
                  recorded_by, recorded_at, exception, exception_reasons, resolved_by, resolved_at, resolution_reason,
                  accepted_snapshot_id,
                  -- Codex r1 #11: what came back on it, each time by amount
                  (SELECT coalesce(jsonb_agg(jsonb_build_object('amount_minor', r.amount_minor::text, 'returned_on', to_char(r.returned_on, 'YYYY-MM-DD'),
                            'evidence', r.evidence, 'reason', r.reason, 'recorded_by', r.recorded_by, 'recorded_at', r.recorded_at) ORDER BY r.recorded_at, r.id), '[]'::jsonb)
                     FROM payout_return r WHERE r.disbursement_id = d.id) AS returns,
                  -- the owner is whoever the work queue has it assigned to now (null: nobody yet)
                  (SELECT w.assignee FROM work_item_assignment w WHERE w.item_key = 'payout_exception:' || d.id ORDER BY w.created_at DESC, w.id LIMIT 1) AS owner
             FROM disbursement d WHERE deal_id = $1 ORDER BY recorded_at, id`,
          [deal.id],
        )
      ).rows
      const open = await openPayouts(c, deal.id)
      // what stayed with the company on the open payouts: what accepting accepts (Codex r1 #11)
      return { state: deal.state, payout_exception: open.length > 0, still_out_minor: open.length ? String(stillOut(open)) : null, payouts: rows }
    }),
  )

  /** The two ways out (R-CLS-06.1, §5.1), by a reviewer with no stake who did not record any of the open payouts. */
  async function endException(
    c: Tx,
    deal: D3Deal,
    who: SessionUser,
    event: 'accept_payout_exception' | 'payout_returned',
    b: { reason: string; still_out_minor?: bigint; returned_on?: string; evidence?: string; payout?: string; amount_minor?: bigint; submission_id?: string },
  ) {
    await lockForSettling(c, deal.id)
    const open = await openPayouts(c, deal.id, true)
    const mine = open.find((p) => p.recorded_by === who.id)
    const snap = await validSnapshot(c, deal.id)
    const decision = decideLife(deal.state as LifeState, event, {
      actor: 'reviewer',
      userId: who.id,
      reviewerConflicted: false,
      payoutException: open.length > 0,
      payoutRecordedBy: (mine ?? open[0])?.recorded_by,
      reason: b.reason,
      evidence: b.evidence,
      confirmationValid: snap !== null,
      openReleaseOrder: await hasOpenSheet(c, deal.id),
    })
    if (!decision.ok) throw new Refused(decision.reason)
    if (event === 'accept_payout_exception') {
      const why = acceptRefusal(open, b.still_out_minor!)
      if (why) throw new Refused(why)
    }
    if (event === 'payout_returned') {
      const why = paidOnRefusal(b.returned_on!, d.today())
      if (why) throw new Refused(why.replace('paid', 'returned'))
      const back = moneyBack(open, b.payout!, b.amount_minor!, b.returned_on!)
      if (!back.ok) throw new Refused(back.reason)
      const returnId = randomUUID()
      await c.query(
        `INSERT INTO payout_return (id, disbursement_id, deal_id, amount_minor, returned_on, evidence, reason, recorded_by, submission_id, submission_sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [returnId, b.payout, deal.id, String(b.amount_minor), b.returned_on, b.evidence, b.reason, who.id, b.submission_id, returnDigest(d.k, deal.id, b)],
      )
      await appendAudit(c, d.k, { actor: who.id, action: 'payout.money_back', entity: b.payout!, detail: { deal: deal.id, return: returnId } })
      // part of it is still with the company: the exception stays open (accept what stayed, or record the rest coming back)
      if (!back.ends) return { state: 'closing' as const, ended: false, resolution: 'open' as const, still_out_minor: String(stillOut(open) - b.amount_minor!) }
    }
    const ids = open.map((p) => p.id)
    if (event === 'accept_payout_exception')
      await c.query(
        "UPDATE disbursement SET exception = 'accepted', resolved_by = $2, resolved_at = clock_timestamp(), resolution_reason = $3, accepted_snapshot_id = $4 WHERE id = ANY($1::uuid[])",
        [ids, who.id, b.reason, snap!.id],
      )
    else
      await c.query(
        "UPDATE disbursement SET exception = 'returned', resolved_by = $2, resolved_at = clock_timestamp(), resolution_reason = $3 WHERE id = ANY($1::uuid[])",
        [ids, who.id, b.reason],
      )
    await appendAudit(c, d.k, {
      actor: who.id,
      action: `payout.${event === 'accept_payout_exception' ? 'accepted' : 'returned'}`,
      entity: deal.id,
      detail: { payouts: ids },
    })
    // Codex r2 M9: the deal's history says what happened and to which payouts; the reviewer's reason stays on the payout
    // records only, where the expiry job blanks it
    const history = `${event === 'accept_payout_exception' ? 'Payout exception accepted' : 'Money back recorded'} (payout ${ids.join(', ')})`
    if (event === 'accept_payout_exception') {
      await settle(c, deal, event, who.id, history)
      return { state: 'settled' as const, ended: true }
    }
    await d.moveDeal(c, deal, 'closing', event, who.id, history)
    // the old sheet is for money that came back: the release goes again
    if (decision.effects.includes('void_release_order')) await voidSheet(c, d, deal.id, 'payout_returned', who.id)
    return { state: 'closing' as const, ended: true, resolution: 'returned' as const, still_out_minor: '0' }
  }

  // R-CLS-06.1, a cancelled deal brought back by a payout: the people the cancellation ended, and what is left of their money
  app.get<{ Params: { id: string } }>('/api/review/deals/:id/cancelled-participations', reviewer, async (req) =>
    d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const rows = (
        await c.query<{ id: string; reference: string; name: string; email: string }>(
          `SELECT p.id, p.reference, u.name, u.email FROM participation p JOIN user_account u ON u.id = p.user_id
            WHERE p.deal_id = $1 AND p.outcome = 'deal_cancelled' ORDER BY p.join_seq`,
          [deal.id],
        )
      ).rows
      const people = []
      for (const r of rows) {
        const m = (await loadMoney(c, r.id))!
        const refunds = (await c.query<{ id: string; state: string }>('SELECT id, state FROM refund_payment WHERE participation_id = $1 ORDER BY created_at, id', [r.id]))
          .rows
        people.push({
          participation: r.id,
          reference: r.reference,
          name: r.name,
          email: r.email,
          held_minor: String(m.figures.onHand),
          refunds: refunds.map((x) => ({ id: x.id, state: x.state, on_restore: x.state === 'cancelled' ? null : refundOnRestore(x.state as 'prepared') })),
        })
      }
      return { payout_exception: (await openPayouts(c, deal.id)).length > 0, people }
    }),
  )

  app.post<{ Params: { id: string; pid: string } }>('/api/review/deals/:id/cancelled-participations/:pid/restore', reviewer, async (req) => {
    const b = z.strictObject({ reason: Note }).parse(req.body)
    const pid = Uuid.parse(req.params.pid)
    const who = req.user!
    const r = await d.reviewTx(who, Uuid.parse(req.params.id), async (c, deal) => {
      // only a participation of this deal is found
      const p = (
        await c.query<{ id: string; user_id: string; email: string; outcome: string; ended_at: Date | null }>(
          `SELECT p.id, p.user_id, u.email, p.outcome, p.ended_at FROM participation p JOIN user_account u ON u.id = p.user_id
            WHERE p.id = $1 AND p.deal_id = $2 FOR UPDATE OF p`,
          [pid, deal.id],
        )
      ).rows[0]
      if (!p) throw new Refused(NOT_FOUND)
      const open = await openPayouts(c, deal.id, true)
      const why = restoreRefusal({
        payoutException: open.length > 0,
        outcome: p.outcome as 'deal_cancelled',
        recordedBy: open.map((x) => x.recorded_by),
        userId: who.id,
        reason: b.reason,
      })
      if (why) throw new Refused(why)
      const restoreId = randomUUID()
      await c.query(
        // the ending is copied in the database: a JavaScript date would lose its microseconds
        `INSERT INTO participation_restore (id, participation_id, deal_id, disbursement_id, ended_at, restored_by, reason)
         SELECT $1, p.id, $3, $4, p.ended_at, $5, $6 FROM participation p WHERE p.id = $2`,
        [restoreId, p.id, deal.id, open[0]!.id, who.id, b.reason],
      )
      await c.query("UPDATE participation SET outcome = 'active', ended_at = NULL, updated_at = clock_timestamp() WHERE id = $1", [p.id])
      await logParticipation(c, p.id, 'restored', who.id, { restore: restoreId, cancelled_ended_at: p.ended_at!.toISOString() })
      // a refund not yet sent is cancelled; one sent stays off N until it is recorded or recalled; one recorded is off N already
      const { cancelled, kept } = await cancelUnsentRefunds(c, p.id, who.id)
      await appendAudit(c, d.k, { actor: who.id, action: 'participation.restored', entity: p.id, detail: { restore: restoreId, refunds_cancelled: cancelled } })
      await refreshRelationship(c, p.user_id, d.now())
      await d.mail.investor(c, { action: 'commitment_restored', audience: { kind: 'account', userId: p.user_id }, to: p.email, dealId: deal.id })
      await tellLeads(
        c,
        d.mail,
        deal,
        'An investor was brought back on your deal',
        'A reviewer brought back an investor whose commitment ended when the deal was cancelled. Make a closing decision for them if they have not paid in full.',
      )
      return {
        participation: p.id,
        outcome: 'active' as const,
        refunds_cancelled: cancelled,
        refunds_kept: kept,
      }
    })
    await d.mail.flush()
    return r
  })

  app.post<{ Params: { id: string } }>('/api/review/deals/:id/payout-exception/accept', reviewer, async (req) => {
    // the amount still with the company as the page showed it (Codex r2 M1)
    const b = z.strictObject({ reason: Note, still_out_minor: Minor }).parse(req.body)
    const r = await d.reviewTx(req.user!, Uuid.parse(req.params.id), (c, deal) => endException(c, deal, req.user!, 'accept_payout_exception', b))
    await d.mail.flush()
    return r
  })

  app.post<{ Params: { id: string } }>('/api/review/deals/:id/payout-exception/returned', reviewer, async (req) => {
    const b = z.strictObject({ reason: Note, returned_on: Day, evidence: Note, payout: Uuid, amount_minor: Minor, submission_id: Uuid }).parse(req.body)
    const who = req.user!
    const r = await d.reviewTx(who, Uuid.parse(req.params.id), async (c, deal) => {
      // the same form sent again (a reply lost after the commit) finds its record, as a payout does (Codex r1 #10, #11)
      // Codex r3 R12: the answer is how its payout stands now (still open, all back, or the rest accepted), not the deal's;
      // Codex r4 S5: marked as already recorded, with the deal's state now, so the page does not offer a step already taken;
      // Codex r5 T6: what is still out is the deal's now, across its open payouts (another may have been paid since)
      const sent = (
        await c.query<{ submission_sha256: string; exception: 'open' | 'returned' | 'accepted' }>(
          'SELECT r.submission_sha256, p.exception FROM payout_return r JOIN disbursement p ON p.id = r.disbursement_id WHERE r.submission_id = $1',
          [b.submission_id],
        )
      ).rows[0]
      if (sent) {
        if (sent.submission_sha256 !== returnDigest(d.k, deal.id, b)) throw new Refused(SENT_OTHER)
        if (sent.exception === 'accepted') return { state: deal.state, ended: true, resolution: 'accepted' as const, replayed: true }
        const out = String(stillOut(await openPayouts(c, deal.id)))
        if (sent.exception === 'returned') return { state: deal.state, ended: true, resolution: 'returned' as const, still_out_minor: out, replayed: true }
        return { state: deal.state, ended: false, resolution: 'open' as const, still_out_minor: out, replayed: true }
      }
      return endException(c, deal, who, 'payout_returned', b)
    })
    await d.mail.flush()
    return r
  })
}
