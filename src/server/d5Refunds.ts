// D5 refunds after the final amounts are confirmed, as one batch (PRD R-OPS-06, C-FEE-4, R-OPS-05; tech design §8.3 end).
// A reviewer with no stake prepares the batch from the confirmed figures; another approves it in one step, only once the deal
// is settled; the approved batch is exported for the bank's portal. Each refund is then marked sent and recorded one by one on
// the refunds list, as any other. The software never pays.
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { bankCsv, batchApproveRefusal, batchList, batchPrepareRefusal, type BatchLine, type RefundCandidate } from '../lib/closingRefunds.ts'
import { activeHold } from '../lib/gate.ts'
import { appendAudit } from '../store/audit.ts'
import type { Keyring } from '../store/crypto.ts'
import type { Db, Tx } from '../store/db.ts'
import type { SessionUser } from './auth.ts'
import { dealById, dealGateFacts, REAL_SINCE, type Q } from './d3Core.ts'
import { staffMoneyTx } from './d4Money.ts'
import { accountUnknown, apply, dealCurrency, ensureTodo, hasStake, loadMoney, noteReason, save, type Money } from './ledger.ts'
import { Refused } from './requests.ts'

export interface D5RefundDeps {
  db: Db
  k: Keyring
}

const Uuid = z.uuid()
const NOT_FOUND = 'Not found.'
const STAKE = 'You cannot change money records for a deal you lead, work on, receive carry from or invest in.'
const Lines = z
  .array(z.strictObject({ participation: Uuid, amount_minor: z.string().regex(/^[1-9]\d{0,11}$/) }))
  .min(1)
  .max(2000)

/** The payer of the latest receipt still counted: where the refund goes (R-OPS-05). */
async function sourcePayer(c: Q, pid: string) {
  return (
    await c.query<{ payer_name: string; payer_account: string; currency: string }>(
      'SELECT payer_name, payer_account, currency FROM receipt WHERE participation_id = $1 AND reversed_at IS NULL AND amount_minor > moved_out_minor ORDER BY created_at DESC, id DESC LIMIT 1',
      [pid],
    )
  ).rows[0]
}

/** A valid final confirmation, or a deal already settled (which needs one): the refunds owed follow the allocation. */
async function confirmedNow(c: Q, dealId: string, state: string): Promise<boolean> {
  if (state === 'settled' || state === 'closed') return true
  return (await c.query('SELECT 1 FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL', [dealId])).rowCount! > 0
}

/** Each active person's money, in joining order; with `lock` each row is held, always in that order. */
async function candidates(c: Q, dealId: string, lock: boolean): Promise<{ money: Money; candidate: RefundCandidate }[]> {
  const ids = (await c.query<{ id: string }>("SELECT id FROM participation WHERE deal_id = $1 AND outcome = 'active' ORDER BY join_seq", [dealId])).rows
  const out = []
  for (const { id } of ids) {
    const m = (await loadMoney(c, id, lock))!
    const open = (await c.query("SELECT 1 FROM refund_payment WHERE participation_id = $1 AND state IN ('prepared', 'approved', 'sent')", [id])).rowCount! > 0
    out.push({
      money: m,
      candidate: {
        participation: id,
        outcome: m.position.outcome,
        confirmed: m.settlement.confirmed,
        refundDue: m.figures.refundDue,
        openRefund: open,
        accountKnown: !accountUnknown((await sourcePayer(c, id))?.payer_account),
      },
    })
  }
  return out
}

export function registerD5Refunds(app: FastifyInstance, d: D5RefundDeps) {
  const money = { config: { gate: 'canRecordMoney' as const } }
  const moneyTx = <T>(who: SessionUser, fn: (c: Tx) => Promise<T>) => staffMoneyTx(d.db, who, fn)

  async function dealFor(c: Q, who: SessionUser, dealId: string) {
    const deal = (await c.query<{ id: string; state: string }>(`SELECT id, state FROM deal WHERE id = $1 AND created_at >= ${REAL_SINCE}`, [dealId])).rows[0]
    if (!deal) throw new Refused(NOT_FOUND)
    if (await hasStake(c, who, deal.id)) throw new Refused(STAKE)
    return deal
  }

  async function batchMembers(c: Q, batchId: string) {
    return (
      await c.query<{
        id: string
        participation_id: string
        state: string
        amount_minor: string
        dest_name: string
        dest_account: string
        reference: string
        name: string
      }>(
        `SELECT r.id, r.participation_id, r.state, r.amount_minor::text, r.dest_name, r.dest_account, p.reference, u.name
           FROM refund_payment r JOIN participation p ON p.id = r.participation_id JOIN user_account u ON u.id = p.user_id
          WHERE r.batch_id = $1 ORDER BY p.join_seq`,
        [batchId],
      )
    ).rows
  }

  // ---------- the list (R-OPS-06) ----------

  app.get<{ Params: { id: string } }>('/api/review/deals/:id/refund-batches', money, async (req) => {
    const who = req.user!
    const deal = await dealFor(d.db, who, Uuid.parse(req.params.id))
    const confirmed = await confirmedNow(d.db, deal.id, deal.state)
    const list = batchList((await candidates(d.db, deal.id, false)).map((x) => x.candidate))
    const people = new Map(
      (
        await d.db.query<{ id: string; reference: string; name: string }>(
          'SELECT p.id, p.reference, u.name FROM participation p JOIN user_account u ON u.id = p.user_id WHERE p.deal_id = $1',
          [deal.id],
        )
      ).rows.map((r) => [r.id, r]),
    )
    const batches = []
    for (const b of (
      await d.db.query<{ id: string; state: string; prepared_by: string; approved_by: string | null; prepared_at: Date; ended_with_confirmation: boolean }>(
        // a batch cancelled by nobody was cancelled when the confirmation it was made on ended (R-CLS-04)
        `SELECT id, state, prepared_by, approved_by, prepared_at, (state = 'cancelled' AND cancelled_by IS NULL) AS ended_with_confirmation
           FROM refund_batch WHERE deal_id = $1 ORDER BY prepared_at, id`,
        [deal.id],
      )
    ).rows)
      batches.push({ ...b, refunds: (await batchMembers(d.db, b.id)).map(({ dest_account: _a, ...r }) => r) })
    return {
      deal_state: deal.state,
      confirmed,
      // C-FEE-4: what the allocation did not use is approved only from `settled` on
      can_approve: deal.state === 'settled' || deal.state === 'closed',
      currency: await dealCurrency(d.db, deal.id),
      lines: confirmed
        ? list.lines.map((l) => ({
            participation: l.participation,
            amount_minor: String(l.amount),
            reference: people.get(l.participation)!.reference,
            investor: people.get(l.participation)!.name,
          }))
        : [],
      one_by_one: confirmed ? list.oneByOne.map((o) => ({ ...o, reference: people.get(o.participation)!.reference })) : [],
      batches,
    }
  })

  // ---------- prepare, approve, cancel, the bank's file ----------

  app.post<{ Params: { id: string } }>('/api/review/deals/:id/refund-batches', money, async (req) => {
    const who = req.user!
    const dealId = Uuid.parse(req.params.id)
    const seen: BatchLine[] = z
      .strictObject({ lines: Lines })
      .parse(req.body)
      .lines.map((l) => ({ participation: l.participation, amount: BigInt(l.amount_minor) }))
    return moneyTx(who, async (c) => {
      const deal = await dealFor(c, who, dealId)
      await c.query('SELECT 1 FROM deal WHERE id = $1 FOR UPDATE', [deal.id])
      const all = await candidates(c, deal.id, true)
      const list = batchList(all.map((x) => x.candidate))
      const openBatch = (await c.query("SELECT 1 FROM refund_batch WHERE deal_id = $1 AND state = 'prepared'", [deal.id])).rowCount! > 0
      const refusal = batchPrepareRefusal({ confirmed: await confirmedNow(c, deal.id, deal.state), openBatch, seen, now: list.lines })
      if (refusal) throw new Refused(refusal)
      const id = randomUUID()
      await c.query("INSERT INTO refund_batch (id, deal_id, state, prepared_by) VALUES ($1, $2, 'prepared', $3)", [id, deal.id, who.id])
      for (const l of list.lines) {
        const m = all.find((x) => x.money.participationId === l.participation)!.money
        const src = (await sourcePayer(c, l.participation))!
        await ensureTodo(c, l.participation, m.position.outcome, who.id)
        const reason = await noteReason(c, m, who.id)
        // back to the account the money came from, so no evidence is needed (R-OPS-05)
        await c.query(
          `INSERT INTO refund_payment (id, participation_id, state, reason, currency, amount_minor, source_name, source_account, dest_name, dest_account, differs_from_source, prepared_by, prepared_at, batch_id)
           VALUES ($1, $2, 'prepared', $3, $4, $5, $6, $7, $6, $7, false, $8, clock_timestamp(), $9)`,
          [randomUUID(), l.participation, reason, src.currency, String(l.amount), src.payer_name, src.payer_account, who.id, id],
        )
      }
      await appendAudit(c, d.k, { actor: who.id, action: 'refund_batch.prepared', entity: id, detail: { refunds: list.lines.length } })
      return { id, refunds: list.lines.length }
    })
  })

  async function lockedBatch(c: Tx, who: SessionUser, id: string) {
    const b = (
      await c.query<{ id: string; deal_id: string; state: string; prepared_by: string }>(
        'SELECT id, deal_id, state, prepared_by FROM refund_batch WHERE id = $1 FOR UPDATE',
        [id],
      )
    ).rows[0]
    if (!b) throw new Refused(NOT_FOUND)
    const deal = await dealFor(c, who, b.deal_id)
    return { b, deal }
  }

  app.post<{ Params: { id: string } }>('/api/review/refund-batches/:id/approve', money, async (req) => {
    const who = req.user!
    const id = Uuid.parse(req.params.id)
    return moneyTx(who, async (c) => {
      const { b, deal } = await lockedBatch(c, who, id)
      // each person's row is held in joining order before their refund is approved
      const members = (await batchMembers(c, id)).filter((r) => r.state === 'prepared')
      const refusal = batchApproveRefusal({ dealState: deal.state, batchState: b.state, preparedBy: b.prepared_by, approver: who.id, open: members.length })
      if (refusal) throw new Refused(refusal)
      const held = activeHold((await dealGateFacts(c, (await dealById(c, deal.id))!)).holds)
      for (const r of members) {
        const before = (await loadMoney(c, r.participation_id, true))!
        let after: Money
        try {
          after = apply(before, { kind: 'approve_refund', id: r.id, amount: BigInt(r.amount_minor) })
        } catch (e) {
          // all or none: the whole batch waits, naming whom it is about
          if (e instanceof Refused) throw new Refused(`${r.reference}: ${e.message} Cancel the batch and prepare it again.`)
          throw e
        }
        await c.query(
          "UPDATE refund_payment SET state = 'approved', approved_by = $2, approved_at = clock_timestamp(), due_at_approval = $3, held_at_approval = $4 WHERE id = $1",
          [r.id, who.id, String(before.position.due), held || before.position.outcome === 'rejected_kyc'],
        )
        await save(c, before, after, who.id)
      }
      await c.query("UPDATE refund_batch SET state = 'approved', approved_by = $2, approved_at = clock_timestamp() WHERE id = $1", [id, who.id])
      await appendAudit(c, d.k, { actor: who.id, action: 'refund_batch.approved', entity: id, detail: { refunds: members.length } })
      return { ok: true, approved: members.length }
    })
  })

  app.post<{ Params: { id: string } }>('/api/review/refund-batches/:id/cancel', money, async (req) => {
    const who = req.user!
    const id = Uuid.parse(req.params.id)
    return moneyTx(who, async (c) => {
      const { b } = await lockedBatch(c, who, id)
      if (b.state !== 'prepared') throw new Refused('Only a batch waiting for approval can be cancelled; cancel an approved refund on its own.')
      // prepared refunds are not money yet: they are simply dropped
      await c.query(
        "UPDATE refund_payment SET state = 'cancelled', cancelled_by = $2, cancelled_at = clock_timestamp() WHERE batch_id = $1 AND state = 'prepared'",
        [id, who.id],
      )
      await c.query("UPDATE refund_batch SET state = 'cancelled', cancelled_by = $2, cancelled_at = clock_timestamp() WHERE id = $1", [id, who.id])
      await appendAudit(c, d.k, { actor: who.id, action: 'refund_batch.cancelled', entity: id })
      return { ok: true }
    })
  })

  app.get<{ Params: { id: string } }>('/api/review/refund-batches/:id/bank-file', money, async (req) => {
    const who = req.user!
    const id = Uuid.parse(req.params.id)
    const b = (await d.db.query<{ deal_id: string; state: string }>('SELECT deal_id, state FROM refund_batch WHERE id = $1', [id])).rows[0]
    if (!b) throw new Refused(NOT_FOUND)
    await dealFor(d.db, who, b.deal_id)
    if (b.state !== 'approved') throw new Refused('Only an approved batch goes to the bank.')
    // what is still to be paid: refunds cancelled, marked sent or recorded since are left out (R-OPS-05: sent money has gone)
    const rows = (await batchMembers(d.db, id)).filter((r) => r.state === 'approved')
    if (!rows.length) throw new Refused('Nothing in this batch is left to pay: every refund in it has been sent, recorded or cancelled.')
    const csv = bankCsv(
      rows.map((r) => ({ name: r.dest_name, account: r.dest_account, amount: BigInt(r.amount_minor), reference: r.reference })),
      await dealCurrency(d.db, b.deal_id),
    )
    return { csv, refunds: rows.length }
  })
}
