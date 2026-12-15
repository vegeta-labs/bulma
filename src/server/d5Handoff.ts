// The allocation hand-off and the confirmation of the final amounts (PRD §5.7, R-CLS-03, R-CLS-04; tech design §8.1, §8.4,
// D5 chunk 4a). The hand-off format and its checks are in `lib/handoff.ts`, the snapshot hash in `lib/closingSnapshot.ts`;
// this file reads the deal's facts, keeps each export and the accepted result, and writes the confirmation in one transaction.
// A reviewer with no stake exports and imports (the request names refusals the lead may not see); the lead confirms.
import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { allocates, backOnLapse, choicesAt, confirmEffect, confirmRefusal } from '../lib/closing.ts'
import {
  allocatedTotal,
  handoffInstrument,
  lapseReason,
  resultHash,
  snapshotChanges,
  snapshotInputs,
  storedLine,
  storedTotals,
  type SnapshotInputs,
  type SnapshotPerson,
  type StoredLine,
} from '../lib/closingSnapshot.ts'
import type { ClosingFacts } from '../lib/dealLife.ts'
import type { FeePayer } from '../lib/estimate.ts'
import {
  buildRequest,
  ENGINE,
  MAX_FILE_CHARS,
  readResult,
  REQUEST_FORMAT,
  type ProjectionDeal,
  type ProjectionPerson,
  type ResultLine,
  type ResultRead,
} from '../lib/handoff.ts'
import type { Outcome } from '../lib/participation.ts'
import { appendAudit } from '../store/audit.ts'
import type { Keyring } from '../store/crypto.ts'
import type { Tx } from '../store/db.ts'
import type { SessionUser } from './auth.ts'
import { allocationOf, refreshRelationship, tellLeads } from './allocation.ts'
import {
  approvedSnapshot,
  dealById,
  feeConfigOf,
  finalConfirmed,
  heldMinor,
  linkFee,
  logParticipation,
  payoutExceptionOpen,
  REAL_SINCE,
  voidInstruction,
  type D3Deal,
  type FrozenTerms,
  type Q,
} from './d3Core.ts'
import { closingPeople, type ClosingPerson, type Qualified } from './d5Closing.ts'
import { endStageIfCurrent, restartTaskList } from './d5Tasks.ts'
import { refundDueAfter } from '../lib/money.ts'
import { cancelUnsentRefunds, ensureTodo, loadMoney, noteReason } from './ledger.ts'
import { voidSheet } from './d5Release.ts'
import type { MailQueue } from './outbox.ts'
import { Refused } from './requests.ts'

const Hash = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const HandoffId = z.string().regex(/^ho_[A-Za-z0-9_-]{1,77}$/)

export interface EndPart {
  (
    c: Tx,
    deal: D3Deal,
    p: { id: string; deal_id: string; user_id: string; invitation_id: string; email: string; outcome: Outcome },
    outcome: 'excluded_at_close',
    actor: string,
    detail: Record<string, unknown>,
  ): Promise<void>
}

export interface HandoffDeps {
  k: Keyring
  mail: MailQueue
  now: () => Date
  today: () => string
  qualified: Qualified
  /** `endParticipation` of the lifecycle: the urgent mail, the invitation, open proposals and the leads' room notice. */
  endPart: EndPart
  /** R-CLS-01 as asked for (`closingFacts`); its raised total is replaced by B from Goten's result. */
  closingFacts: (c: Q, deal: D3Deal, day: string) => Promise<ClosingFacts>
  leadTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
  /** A read for the lead, co-leads and assigned members (R-SYN-06); writes stay with `leadTx`. */
  readTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
  reviewTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
}

interface Row {
  id: string
  outcome: Outcome
  join_seq: string
  entity_version: number
  identity_review: 'none' | 'pending' | 'resolved'
  issued: boolean
  name: string
  email: string
  scheme: 'none' | 'seis' | 'eis'
  commitment_minor: string
  cash_due_minor: string
  terms: FrozenTerms | null
}

interface Facts {
  deal: ProjectionDeal
  people: ProjectionPerson[]
  rows: Row[]
  active: Map<string, ClosingPerson>
  /** Problems that only Bulma knows the way out of, said before the projection's own. */
  errors: string[]
  /** The people `errors` names. */
  namedIds: string[]
}

/** The deal's side of the projection (tech design §8.1): the approved terms, the frozen platform fee and its payer. */
async function projectionDeal(c: Q, deal: D3Deal): Promise<ProjectionDeal> {
  const snap = (await approvedSnapshot(c, deal))?.snapshot
  const t = snap?.terms ?? {}
  const instrument = handoffInstrument(t.instrument)
  const price = typeof t.share_price_micros === 'string' && /^[1-9][0-9]{0,17}$/.test(t.share_price_micros) ? BigInt(t.share_price_micros) : null
  const a = await allocationOf(c, deal)
  return {
    currency: t.currency ?? 'GBP',
    instrument,
    sharePriceMicros: price,
    pricePlaceholder: t.price_is_placeholder === true,
    capMinor: t.allocation_minor === undefined ? null : a.allocation,
    minimumMinor: BigInt(t.min_commitment_minor ?? '0'),
    platformFee: await feeConfigOf(c, deal),
    payer: (snap?.economics?.fee_payer ?? 'investors') as FeePayer,
  }
}

/**
 * Everyone the projection is made from, in joining order. Active people carry the facts the closing decisions read. `kept`
 * (the check of a confirmation, chunk 4b) takes the people the confirmation allocated as still allocating: whether they still
 * fit R-CLS-01.2 is checked again when the release sheet is approved and the payout recorded (R-CLS-06), not here.
 */
async function handoffFacts(c: Q, d: Pick<HandoffDeps, 'today' | 'qualified'>, deal: D3Deal, lock = false, kept?: ReadonlySet<string>): Promise<Facts> {
  const rows = (
    await c.query<Row>(
      `SELECT p.id, p.outcome, p.join_seq::text AS join_seq, p.entity_version, p.identity_review, p.scheme, p.commitment_minor::text AS commitment_minor,
              p.cash_due_minor::text AS cash_due_minor, u.email, i.terms_snapshot AS terms,
              EXISTS (SELECT 1 FROM issued_instruction x WHERE x.participation_id = p.id) AS issued,
              coalesce(v.fields->>'full_name', v.fields->>'name', '') AS name
         FROM participation p JOIN user_account u ON u.id = p.user_id
         JOIN legal_entity e ON e.id = p.entity_id JOIN legal_entity_version v ON v.entity_id = e.id AND v.version = e.current_version
         JOIN deal_invitation i ON i.id = p.invitation_id
        WHERE p.deal_id = $1 AND p.created_at >= ${REAL_SINCE} ORDER BY p.join_seq${lock ? ' FOR UPDATE OF p' : ''}`,
      [deal.id],
    )
  ).rows
  const active = new Map((await closingPeople(c, deal, d.today(), d.qualified)).map((p) => [p.id, p]))
  // R-CLS-06.1: during a payout exception the lead decides in `closing`, and going back to live is refused
  const deciding = deal.state === 'closing' && (await payoutExceptionOpen(c, deal.id))
  const errors: string[] = []
  const namedIds: string[] = []
  const people: ProjectionPerson[] = []
  for (const r of rows) {
    if (!r.terms) throw new Refused('Some terms were never frozen on an invitation: the allocation cannot be made.')
    const a = active.get(r.id)
    const fee = linkFee(r.terms)
    // someone the confirmation allocated stays in on changing facts (R-CLS-06 rechecks them), but not on the lead's decision
    // to wait or exclude: that is a change (R-CLS-06.1, Codex r1 #3)
    const goesIn = a ? (kept?.has(r.id) && a.decision !== 'wait' && a.decision !== 'exclude_refund') || allocates(a) : false
    // in `closing` no decision can be made any more (but during a payout exception): someone who no longer fits is waited
    // for, or the deal goes back to live
    if (a && !goesIn && deal.state === 'closing') {
      namedIds.push(r.id)
      errors.push(
        `${r.name || r.id} can no longer enter the allocation${a.gaps.length ? ` (${a.gaps.join(' ')})` : ''}: wait until it is resolved, or ${
          // Codex r3 m3: the same facts as the lead's choices; a decision already in effect stays during the exception
          !deciding
            ? 'a reviewer sends the deal back to live to decide again'
            : choicesAt(a, 'at_once').length
              ? 'the lead makes a closing decision for them'
              : 'once the payout is sorted out, a reviewer sends the deal back to live to decide again'
        }.`,
      )
    }
    people.push({
      participation: r.id,
      joinSeq: Number(r.join_seq),
      outcome: r.outcome,
      // everyone a reference was issued to, and everyone still active, so nobody's money is left out
      referenced: r.issued || r.outcome === 'active',
      allocates: goesIn,
      fee,
      carryBps: r.terms.carry_bps,
      commitment: BigInt(r.commitment_minor),
      due: BigInt(r.cash_due_minor),
      held: a ? a.held : await heldMinor(c, r.id),
      scheme: r.scheme,
      name: r.name,
      email: r.email,
    })
  }
  return { deal: await projectionDeal(c, deal), people, rows, active, errors, namedIds }
}

/** The projection as it is now: what a result must have been computed from. */
function currentProjection(f: Facts, handoffId: string, dealId: string) {
  const b = buildRequest({ handoffId, dealId, deal: f.deal, people: f.people })
  return b.ok ? b : null
}

interface HandoffRow {
  id: string
  engine_version: string
  input_sha256: string
  created_at: Date
  result: string | null
  result_input_sha256: string | null
  result_at: Date | null
}

const latestHandoff = async (c: Q, dealId: string) =>
  (
    await c.query<HandoffRow>(
      'SELECT id, engine_version, input_sha256, created_at, result, result_input_sha256, result_at FROM allocation_handoff WHERE deal_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
      [dealId],
    )
  ).rows[0] ?? null

/** R-CLS-04: the confirmation made from this export that ended, if one did. Its result is never used again: export again. */
const lapsedFrom = async (c: Q, handoffId: string) =>
  (
    await c.query<{ why: string }>(
      'SELECT invalidated_why AS why FROM closing_snapshot WHERE handoff_id = $1 AND invalidated_at IS NOT NULL ORDER BY invalidated_at DESC LIMIT 1',
      [handoffId],
    )
  ).rows[0]?.why ?? null
const LAPSED = 'The confirmation made from the latest export no longer holds: a reviewer exports the allocation again and recalculates it in Goten.'

/** Goten's result read against the deal's figures now (tech design §8.1, check 2): an older result is refused. */
function readAgainstNow(text: string, h: HandoffRow, f: Facts, dealId: string): ResultRead {
  const now = currentProjection(f, h.id, dealId)
  if (!now || f.errors.length) return { ok: false, errors: ["The deal's figures cannot be exported now, so no result can be taken.", ...f.errors] }
  return readResult(text, {
    handoffId: h.id,
    engine: h.engine_version,
    current: now.projection,
    names: new Map(f.people.map((p) => [p.participation, p.name || p.participation])),
  })
}

/**
 * R-CLS-01.1: Goten's own line for each person, from the latest export's result while it still reads against the figures now;
 * null when there is none (no import yet, a newer export, a lapsed confirmation, or figures that changed since).
 */
export async function gotenLines(c: Q, d: Pick<HandoffDeps, 'today' | 'qualified'>, deal: D3Deal): Promise<ReadonlyMap<string, ResultLine> | null> {
  const h = await latestHandoff(c, deal.id)
  if (!h?.result || (await lapsedFrom(c, h.id))) return null
  const r = readAgainstNow(h.result, h, await handoffFacts(c, d, deal), deal.id)
  return r.ok && r.canClose ? new Map(r.lines.map((l) => [l.id, l])) : null
}

/** One line of the proposal as the lead sees it: only people still active, by name. */
function proposalLine(l: ResultLine, f: Facts) {
  const a = f.active.get(l.id)
  const row = f.rows.find((r) => r.id === l.id)!
  const held = f.people.find((p) => p.participation === l.id)!.held
  return {
    participation: l.id,
    name: row.name,
    reference: a?.reference ?? null,
    allocated: l.allocated,
    // R-CLS-01.2: someone Goten left out is excluded and refunded on confirming
    note: l.allocated ? null : 'Not in the allocation: excluded and refunded when you confirm.',
    target_minor: String(l.target),
    own_fee_minor: String(l.ownFee),
    platform_fee_share_minor: String(l.share),
    invested_minor: String(l.invested),
    refund_minor: String(l.refund),
    // C-FEE-4: what confirming leaves owed back in all, money above D included (H is 0 for someone still active); not in the snapshot
    refund_due_minor: String(refundDueAfter(held, l.cashUsed, 0n)),
    cash_used_minor: String(l.cashUsed),
    // equity only: the lead reads the shares with the price they come from (R-CLS-01.3)
    micro_shares: l.microShares === null ? null : String(l.microShares),
  }
}

export interface Snapshot {
  id: string
  handoff_id: string
  projection_sha256: string
  inputs_sha256: string
  allocation: { lines: StoredLine[]; totals?: { invested_minor: string; company_fees_minor: string; wire_minor: string } | null }
  confirmed_at: Date
}

/** R-CLS-04: the confirmation that holds now, or null. */
export const validSnapshot = async (c: Q, dealId: string) =>
  (
    await c.query<Snapshot>(
      'SELECT id, handoff_id, projection_sha256, inputs_sha256, allocation, confirmed_at FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL',
      [dealId],
    )
  ).rows[0] ?? null

/** Each allocated person's identity version, identity review and current signature (R-CLS-04, tech design §8.4). */
async function snapshotPeople(c: Q, f: Facts, allocated: readonly string[]): Promise<SnapshotPerson[]> {
  const out: SnapshotPerson[] = []
  for (const id of allocated) {
    const r = f.rows.find((x) => x.id === id)!
    const sig = (await c.query<{ id: string }>('SELECT id FROM signature_record WHERE participation_id = $1 AND superseded_at IS NULL', [r.id])).rows[0]
    out.push({ participation: r.id, entityVersion: r.entity_version, identityReview: r.identity_review, signature: sig?.id ?? null })
  }
  return out
}

export function registerHandoff(app: FastifyInstance, d: HandoffDeps) {
  const verified = { config: { gate: 'verified' as const } }
  const reviewer = { config: { gate: 'canReviewDeals' as const } }
  const Uuid = z.uuid()

  const onlyClosing = (deal: D3Deal) => {
    if (deal.state !== 'closing') throw new Refused('The allocation is exported and confirmed while the deal is closing.')
  }

  // ---------- export (reviewer) ----------

  app.post<{ Params: { id: string } }>('/api/review/deals/:id/handoff', reviewer, async (req) => {
    z.strictObject({}).parse(req.body ?? {})
    return d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      onlyClosing(deal)
      if (await finalConfirmed(c, deal.id))
        throw new Refused('The final amounts are already confirmed: nothing is exported again unless the confirmation ends.')
      const f = await handoffFacts(c, d, deal, true)
      const id = `ho_${randomBytes(18).toString('base64url')}`
      const b = buildRequest({ handoffId: id, dealId: deal.id, deal: f.deal, people: f.people })
      // someone Bulma already named (with the way out) is not named again by the projection's "still needs a closing decision"
      const named = new Set(f.namedIds.map((id) => `${f.people.find((x) => x.participation === id)!.name || id} still needs a closing decision.`))
      const errors = [...f.errors, ...(b.ok ? [] : b.errors.filter((e) => !named.has(e)))]
      if (errors.length || !b.ok) throw new Refused(`The allocation cannot be exported yet. ${errors.join(' ')}`)
      await c.query(
        'INSERT INTO allocation_handoff (id, deal_id, format_version, payload, input_sha256, engine_version, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [id, deal.id, REQUEST_FORMAT, b.text, b.hash, ENGINE, req.user!.id],
      )
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'handoff.exported', entity: id, detail: { deal: deal.id, projection_hash: b.hash } })
      return { handoff_id: id, projection_hash: b.hash, file: b.text }
    })
  })

  // ---------- import (reviewer) ----------

  app.post<{ Params: { id: string } }>('/api/review/deals/:id/handoff/result', reviewer, async (req) => {
    const b = z.strictObject({ file: z.string().max(MAX_FILE_CHARS) }).parse(req.body)
    return d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      onlyClosing(deal)
      if (await finalConfirmed(c, deal.id)) throw new Refused('The final amounts are already confirmed: no result is taken unless the confirmation ends.')
      const h = await latestHandoff(c, deal.id)
      if (!h) throw new Refused('Export the allocation first, then import the result Goten gives back.')
      if (await lapsedFrom(c, h.id)) throw new Refused(LAPSED)
      const f = await handoffFacts(c, d, deal)
      const r = readAgainstNow(b.file, h, f, deal.id)
      if (!r.ok) {
        await appendAudit(c, d.k, { actor: req.user!.id, action: 'handoff.result_refused', entity: h.id, detail: { problems: r.errors.length } })
        return { accepted: false, problems: r.errors }
      }
      if (!r.canClose) {
        // blocked: why and who, never an amount, nothing kept
        await appendAudit(c, d.k, { actor: req.user!.id, action: 'handoff.result_blocked', entity: h.id, detail: { blockers: r.blockers.map((x) => x.code) } })
        return { accepted: true, can_close: false, blockers: r.blockers.map((x) => ({ code: x.code, message: x.message })) }
      }
      await c.query('UPDATE allocation_handoff SET result = $2, result_input_sha256 = $3, result_by = $4, result_at = clock_timestamp() WHERE id = $1', [
        h.id,
        b.file,
        h.input_sha256,
        req.user!.id,
      ])
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'handoff.result_taken', entity: h.id, detail: { deal: deal.id } })
      return { accepted: true, can_close: true, handoff_id: h.id, projection_hash: h.input_sha256, result_hash: resultHash(b.file) }
    })
  })

  // ---------- the proposal and the confirmation (lead) ----------

  /** The stored result of the latest export read again now, with what confirming would say. */
  async function proposal(c: Q, deal: D3Deal) {
    const h = await latestHandoff(c, deal.id)
    if (!h?.result) return { h, f: null, read: null }
    const f = await handoffFacts(c, d, deal)
    return { h, f, read: readAgainstNow(h.result, h, f, deal.id) }
  }

  async function refusalNow(c: Q, deal: D3Deal, f: Facts, lines: readonly ResultLine[], current: boolean, wire: bigint) {
    const asked = await d.closingFacts(c, deal, d.today())
    const t = (await approvedSnapshot(c, deal))?.snapshot.terms ?? {}
    const ineligible = lines.filter((l) => l.allocated && (f.active.get(l.id)?.gaps.length ?? 1) > 0).length
    return confirmRefusal({
      state: deal.state,
      closing: { ...asked, raisedMinor: allocatedTotal(lines) },
      allocationIneligible: ineligible,
      terms: t,
      resultCurrent: current,
      wireMinor: wire,
      zeroShares: lines.filter((l) => l.allocated && l.microShares === 0n).map((l) => f.rows.find((r) => r.id === l.id)?.name || 'someone'),
      payoutException: await payoutExceptionOpen(c, deal.id),
    })
  }

  app.get<{ Params: { id: string } }>('/api/deals/:id/final-amounts', verified, async (req) =>
    d.readTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const snap = await validSnapshot(c, deal.id)
      if (snap) {
        // the names, as the proposal showed them, so the lead reads the confirmed figures by person
        const names = new Map(
          (
            await c.query<{ id: string; name: string }>(
              `SELECT p.id, coalesce(v.fields->>'full_name', v.fields->>'name', '') AS name
                 FROM participation p JOIN legal_entity e ON e.id = p.entity_id JOIN legal_entity_version v ON v.entity_id = e.id AND v.version = e.current_version
                WHERE p.deal_id = $1`,
              [deal.id],
            )
          ).rows.map((r) => [r.id, r.name]),
        )
        return {
          state: deal.state,
          confirmed: true,
          confirmed_at: snap.confirmed_at,
          handoff_id: snap.handoff_id,
          projection_hash: snap.projection_sha256,
          lines: snap.allocation.lines
            .filter((l) => l.allocated)
            .map((l) => ({
              participation: l.participation,
              name: names.get(l.participation) ?? '',
              invested_minor: l.invested_minor,
              micro_shares: l.micro_shares,
            })),
          invested_minor: snap.allocation.totals?.invested_minor ?? null,
          wire_minor: snap.allocation.totals?.wire_minor ?? null,
        }
      }
      const p = await proposal(c, deal)
      const ended = p.h ? await lapsedFrom(c, p.h.id) : null
      if (ended) return { state: deal.state, confirmed: false, proposal: null, refusal: LAPSED, what_changed: ended }
      if (!p.read)
        return {
          state: deal.state,
          confirmed: false,
          proposal: null,
          refusal: 'No result from Goten has been taken yet: a reviewer exports the allocation and imports the result.',
        }
      if (!p.read.ok || !p.read.canClose)
        return {
          state: deal.state,
          confirmed: false,
          proposal: null,
          refusal: "Export again and recalculate in Goten: the result does not match the deal's current figures.",
        }
      const lines = p.read.lines.filter((l) => p.f!.active.has(l.id))
      return {
        state: deal.state,
        confirmed: false,
        proposal: {
          handoff_id: p.h!.id,
          projection_hash: p.h!.input_sha256,
          // R-CLS-04: the result this page shows; a result imported again after it is out of date on confirming
          result_hash: resultHash(p.h!.result!),
          lines: lines.map((l) => proposalLine(l, p.f!)),
          share_price_micros: p.f!.deal.instrument === 'equity' && p.f!.deal.sharePriceMicros !== null ? String(p.f!.deal.sharePriceMicros) : null,
          invested_minor: String(p.read.totals.invested),
          platform_fee_minor: p.read.totals.platformFee === null ? null : String(p.read.totals.platformFee),
          wire_minor: String(p.read.totals.wire),
        },
        refusal: await refusalNow(c, deal, p.f!, p.read.lines, true, p.read.totals.wire),
      }
    }),
  )

  app.post<{ Params: { id: string } }>('/api/deals/:id/final-amounts/confirm', verified, async (req) => {
    const b = z.strictObject({ handoff_id: HandoffId, projection_hash: Hash, result_hash: Hash }).parse(req.body)
    const r = await d.leadTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      onlyClosing(deal)
      if (await finalConfirmed(c, deal.id)) throw new Refused('The final amounts are already confirmed.')
      const h = await latestHandoff(c, deal.id)
      // the page names what was seen; a newer export or result means the page is out of date
      if (!h?.result || h.id !== b.handoff_id || h.input_sha256 !== b.projection_hash)
        throw new Refused('The figures on your page are out of date: reload it and check them again.')
      if (await lapsedFrom(c, h.id)) throw new Refused(LAPSED)
      if (resultHash(h.result) !== b.result_hash) throw new Refused('The figures on your page are out of date: reload it and check them again.')
      const f = await handoffFacts(c, d, deal, true)
      const read = readAgainstNow(h.result, h, f, deal.id)
      const lines = read.ok && read.canClose ? read.lines : []
      const why = await refusalNow(c, deal, f, lines, read.ok && read.canClose, read.ok && read.canClose ? read.totals.wire : 0n)
      if (why) throw new Refused(why)
      const people = await snapshotPeople(
        c,
        f,
        lines.filter((l) => l.allocated).map((l) => l.id),
      )
      const s = snapshotInputs(h.input_sha256, b.result_hash, people)
      const snapId = randomUUID()
      await c.query(
        `INSERT INTO closing_snapshot (id, deal_id, handoff_id, projection_sha256, inputs_sha256, inputs, allocation, engine_version, confirmed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          snapId,
          deal.id,
          h.id,
          h.input_sha256,
          s.hash,
          JSON.stringify(s.inputs),
          // R-CLS-06: the release sheet reads the payout to the company from here
          JSON.stringify({ lines: lines.map(storedLine), totals: read.ok && read.canClose ? storedTotals(read.totals) : null }),
          h.engine_version,
          req.user!.id,
        ],
      )
      let excluded = 0
      for (const l of lines) {
        const a = f.active.get(l.id)
        if (!a) continue
        if (l.allocated) {
          await c.query('UPDATE participation SET invested_minor = $2, cash_consumed_minor = $3, updated_at = clock_timestamp() WHERE id = $1', [
            l.id,
            String(l.invested),
            String(l.cashUsed),
          ])
          // R-PAY-03: the final amounts are set, so no instruction stays valid
          if (await voidInstruction(c, d.k, l.id, 'final_confirmed', req.user!.id))
            await d.mail.urgent(c, 'void_final_confirmed', { userId: a.userId, to: a.email, dealId: deal.id })
          continue
        }
        const e = confirmEffect({ outcome: a.outcome, allocated: false, held: a.held })
        if (!e.exclude) continue
        const part = { id: a.id, deal_id: deal.id, user_id: a.userId, invitation_id: a.invitationId, email: a.email, outcome: a.outcome }
        await d.endPart(c, deal, part, 'excluded_at_close', req.user!.id, { goten_exclusion: l.exclusion, snapshot: snapId })
        if (e.refundToDo) {
          await ensureTodo(c, a.id, 'excluded_at_close', req.user!.id)
          await noteReason(c, (await loadMoney(c, a.id))!, req.user!.id)
        }
        excluded++
      }
      await appendAudit(c, d.k, {
        actor: req.user!.id,
        action: 'closing.final_confirmed',
        entity: snapId,
        detail: { deal: deal.id, handoff: h.id, inputs: s.hash, excluded },
      })
      // R-CLS-02: stage ① ends on confirming
      await endStageIfCurrent(c, d, deal, 'amounts', req.user!.id, d.now())
      return { confirmed: true, snapshot: snapId, excluded }
    })
    await d.mail.flush()
    return r
  })
}

/** The investor's own record after confirming (R-CLS-04): read from the valid snapshot only. */
export async function ownSnapshotLine(c: Q, dealId: string, participationId: string): Promise<StoredLine | null> {
  const s = await validSnapshot(c, dealId)
  return s?.allocation.lines.find((l) => l.participation === participationId && l.allocated) ?? null
}

// ---------- the confirmation ends (R-CLS-04, D5 chunk 4b) ----------

export type RecheckDeps = Pick<HandoffDeps, 'k' | 'mail' | 'now' | 'today' | 'qualified'>

/** What changed since the confirmation, in words; empty while it holds. Read from the facts now, as an export would be. */
async function changesSince(c: Q, d: RecheckDeps, deal: D3Deal, snap: Snapshot & { inputs: SnapshotInputs['inputs'] }): Promise<string[]> {
  const payload = (await c.query<{ payload: string }>('SELECT payload FROM allocation_handoff WHERE id = $1', [snap.handoff_id])).rows[0]!.payload
  const stored = (JSON.parse(payload) as { projection: Record<string, unknown> }).projection
  const lines = snap.allocation.lines
  const kept = new Set(lines.filter((l) => l.allocated).map((l) => l.participation))
  const asked = new Set(((stored.participants ?? []) as Array<{ id: string; decision: string }>).filter((p) => p.decision === 'allocate').map((p) => p.id))
  const leftOut = new Set(lines.filter((l) => !l.allocated && asked.has(l.participation)).map((l) => l.participation))
  let f: Facts
  try {
    f = await handoffFacts(c, d, deal, false, kept)
  } catch (e) {
    // a fact that cannot be read counts as a change: the confirmation is not kept on figures nobody can make again
    if (e instanceof Refused) return [e.message]
    throw e
  }
  const b = buildRequest({ handoffId: snap.handoff_id, dealId: deal.id, deal: f.deal, people: f.people })
  const errors = [...f.errors, ...(b.ok ? [] : b.errors)]
  const people = await snapshotPeople(c, f, [...kept])
  return snapshotChanges({
    stored,
    current: b.ok && !errors.length ? b.projection : null,
    currentErrors: errors,
    leftOut,
    storedPeople: snap.inputs.people,
    currentPeople: snapshotInputs(snap.projection_sha256, snap.inputs.result_hash, people).inputs.people,
    names: new Map(f.rows.map((r) => [r.id, r.name])),
  })
}

/** Ends the confirmation in the caller's transaction: `invested` and the cash used cleared, the task list back to stage ①. */
async function lapse(c: Tx, d: RecheckDeps, deal: D3Deal, snapId: string, why: string) {
  const text = why.length > 2000 ? `${why.slice(0, 1996)} ...` : why
  await c.query('UPDATE closing_snapshot SET invalidated_at = clock_timestamp(), invalidated_why = $2 WHERE id = $1', [snapId, text])
  // R-CLS-04: the refund to-dos are worked out as before the confirmation again
  await c.query(
    'UPDATE participation SET invested_minor = NULL, cash_consumed_minor = NULL, updated_at = clock_timestamp() WHERE deal_id = $1 AND (invested_minor IS NOT NULL OR cash_consumed_minor IS NOT NULL)',
    [deal.id],
  )
  await appendAudit(c, d.k, { actor: 'system', action: 'closing.confirmation_lapsed', entity: snapId, detail: { deal: deal.id } })
  // the reason names people: it stays on the snapshot only, which retention redacts (Codex r1 #19)
  // a refund batch prepared from these figures waits on amounts that no longer hold: dropped, with its refunds (not money yet)
  const batches = (await c.query<{ id: string }>("SELECT id FROM refund_batch WHERE deal_id = $1 AND state = 'prepared' FOR UPDATE", [deal.id])).rows
  for (const b of batches) {
    await c.query("UPDATE refund_payment SET state = 'cancelled', cancelled_at = clock_timestamp() WHERE batch_id = $1 AND state = 'prepared'", [b.id])
    await c.query("UPDATE refund_batch SET state = 'cancelled', cancelled_at = clock_timestamp() WHERE id = $1", [b.id])
    await appendAudit(c, d.k, { actor: 'system', action: 'refund_batch.cancelled', entity: b.id, detail: { deal: deal.id, why: 'confirmation_ended' } })
  }
  const back = await bringBackLeftOut(c, d, deal, snapId)
  // R-CLS-06: the release sheet was made from this confirmation
  await voidSheet(c, d, deal.id, 'confirmation_ended', 'system')
  const backWords = back ? `${back === 1 ? 'One person' : `${back} people`} Goten had left out ${back === 1 ? 'is' : 'are'} back in the deal` : ''
  // R-CLS-04: the move back to live told the leads its reason before this ran; who came back gets its own mail (Codex r1 #12)
  if (deal.state === 'live' && back)
    await tellLeads(
      c,
      d.mail,
      deal,
      'Your deal is open again: people are back in it',
      `${backWords}, as the final amounts no longer hold; any refund of theirs not yet sent was cancelled. Closing decisions were cleared for everyone: when you ask to close again, you decide again for anyone who has not paid in full.`,
    )
  // back to live and cancelling end the task list and tell the leads themselves
  if (deal.state !== 'closing') return
  const stage = await restartTaskList(c, d.k, deal, d.now())
  await tellLeads(
    c,
    d.mail,
    deal,
    'Closing: the final amounts need confirming again',
    `The final amounts you confirmed no longer hold. ${text} A reviewer exports the allocation again and recalculates it in Goten; then you confirm the new amounts.${back ? ` ${backWords} with their closing decision.` : ''}${stage ? `\n\n${stage}` : ''}`,
  )
}

/**
 * R-CLS-04 (owner 2026-11-30, `backOnLapse`): people this confirmation ended as `excluded_at_close` (named on the row,
 * `excluded_snapshot_id`, Codex r1 #17) come back, each with a
 * restore row naming the snapshot (the database lets an ending be undone only so), their invitation if the exclusion ended it,
 * and their unsent refunds cancelled. Returns how many came back.
 */
async function bringBackLeftOut(c: Tx, d: RecheckDeps, deal: D3Deal, snapId: string): Promise<number> {
  const left = (
    await c.query<{ id: string; user_id: string; email: string; invitation_id: string; ended_at: Date }>(
      `SELECT p.id, p.user_id, u.email, p.invitation_id, p.ended_at FROM participation p JOIN user_account u ON u.id = p.user_id
        WHERE p.deal_id = $1 AND p.outcome = 'excluded_at_close' AND p.excluded_snapshot_id = $2
        ORDER BY p.join_seq FOR UPDATE OF p`,
      [deal.id, snapId],
    )
  ).rows
  let back = 0
  for (const p of left) {
    const refunds = (await c.query<{ state: string }>("SELECT state FROM refund_payment WHERE participation_id = $1 AND state <> 'cancelled'", [p.id])).rows
    if (!backOnLapse({ dealState: deal.state, refunds: refunds.map((r) => r.state) })) continue
    const restoreId = randomUUID()
    await c.query(
      // the ending is copied in the database: a JavaScript date would lose its microseconds
      `INSERT INTO participation_restore (id, participation_id, deal_id, snapshot_id, ended_at, reason)
       SELECT $1, p.id, $3, $4, p.ended_at, 'The confirmation that left them out ended.' FROM participation p WHERE p.id = $2`,
      [restoreId, p.id, deal.id, snapId],
    )
    await c.query("UPDATE participation SET outcome = 'active', ended_at = NULL, excluded_snapshot_id = NULL, updated_at = clock_timestamp() WHERE id = $1", [
      p.id,
    ])
    // §5.2: the exclusion ended the invitation when it was the last one in; it comes back with them
    await c.query(
      `UPDATE deal_invitation i SET state = 'active', ended_at = NULL WHERE i.id = $1 AND i.state = 'revoked'
          AND NOT EXISTS (SELECT 1 FROM deal_invitation o WHERE o.deal_id = i.deal_id AND o.user_id = i.user_id AND o.state = 'active')`,
      [p.invitation_id],
    )
    await logParticipation(c, p.id, 'restored', null, { restore: restoreId, snapshot: snapId, excluded_ended_at: p.ended_at.toISOString() })
    const { cancelled } = await cancelUnsentRefunds(c, p.id, null)
    await appendAudit(c, d.k, {
      actor: 'system',
      action: 'participation.restored',
      entity: p.id,
      detail: { restore: restoreId, snapshot: snapId, refunds_cancelled: cancelled },
    })
    await refreshRelationship(c, p.user_id, d.now())
    await d.mail.investor(c, { action: 'commitment_restored', audience: { kind: 'account', userId: p.user_id }, to: p.email, dealId: deal.id })
    back++
  }
  return back
}

/** Checks one deal whose snapshot inputs were touched in this transaction. The snapshot row is locked, so checks follow each other. */
async function recheckDeal(c: Tx, d: RecheckDeps, dealId: string) {
  const snap = (
    await c.query<Snapshot & { inputs: SnapshotInputs['inputs'] }>(
      'SELECT id, handoff_id, projection_sha256, inputs_sha256, inputs, allocation, confirmed_at FROM closing_snapshot WHERE deal_id = $1 AND invalidated_at IS NULL FOR UPDATE',
      [dealId],
    )
  ).rows[0]
  if (!snap) return
  const deal = await dealById(c, dealId)
  if (!deal) return
  const why = lapseReason(deal.state, deal.state === 'closing' ? await changesSince(c, d, deal, snap) : [])
  if (why) await lapse(c, d, deal, snap.id, why)
}

/**
 * R-CLS-04: run before every transaction commits (`setBeforeCommit`). The database notes each deal whose snapshot inputs a
 * statement touched (`closing_inputs_touched`, 007); each is checked again and its confirmation ended in the same transaction
 * when an input changed, the deal went back to live or was cancelled. Ending it touches the participations again, but the deal
 * then has no valid snapshot, so the second round finds nothing.
 */
export function closingRecheck(d: RecheckDeps) {
  return async (c: Tx) => {
    for (let round = 0; round < 3; round++) {
      const v = (await c.query<{ v: string | null }>("SELECT current_setting('bulma.closing_recheck', true) AS v")).rows[0]!.v
      if (!v) return
      await c.query("SELECT set_config('bulma.closing_recheck', '', true)")
      for (const id of new Set(v.split(',').filter(Boolean))) await recheckDeal(c, d, id)
    }
    throw new Error('the closing snapshot check did not settle')
  }
}
