import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MAX_DEAL_AMOUNT_MINOR } from './draft.ts'
import { submissionDigest } from './submission.ts'
import {
  allocatedRaise,
  allocatedTarget,
  allocates,
  allocationGaps,
  backOnLapse,
  choicesAt,
  confirmEffect,
  confirmRefusal,
  decisionChoices,
  decisionEffect,
  decisionMade,
  decisionRefusal,
  decisionRefusalAt,
  decisionTime,
  expectedIfIncluded,
  hasShares,
  needsDecision,
  openDecisions,
  priceRefusal,
  type AllocationFacts,
  type ConfirmFacts,
  type RaisePerson,
} from './closing.ts'
import {
  closingGaps,
  decideLife,
  LIFE_EVENTS,
  LIFE_STATES,
  recordPayout,
  refundOnRestore,
  restoreRefusal,
  type ClosingFacts,
  type LifeEvent,
  type LifeFacts,
  type LifeState,
  type PayoutFacts,
  actionCell,
  rowActions,
  WITHDRAW_AFTER_FINAL,
  acceptRefusal,
  moneyBack,
  stillOut,
} from './dealLife.ts'
import { allocatedTotal, handoffInstrument, lapseReason, resultHash, snapshotChanges, snapshotInputs, type SnapshotCheck, type SnapshotPerson } from './closingSnapshot.ts'
import type { ResultLine } from './handoff.ts'
import { mulDiv, mulDivHalfUp, type LinkFee } from './fees.ts'
import {
  canSeeIssuedInstructions,
  canSeeOwnInvestmentRecord,
  canSeePaymentInstructions,
  ownInvestmentRecord,
  type DealGateFacts,
  type OwnParticipationFacts,
  type PersonGateFacts,
} from './gate.ts'

const NONE: LinkFee = { kind: 'none' }
const CLOSING_OK: ClosingFacts = {
  investeeVerified: true,
  investeeUboKycPassed: true,
  leadKycPassed: true,
  reconfirmPending: 0,
  hold: false,
  minRaiseMinor: 10_000_000n,
  raisedMinor: 10_000_000n,
}
const ELIGIBLE: AllocationFacts = { qualified: true, kycPassed: true, signed: true, signatureCurrent: true, reconfirmPending: false, identityReview: false }
const person = (o: Partial<RaisePerson> = {}): RaisePerson => ({ outcome: 'active', held: 0n, due: 0n, eligible: true, decision: null, fee: NONE, ...o })

// ---------------------------------------------------------------- the rows to closing, settled, closed and the payout exception

const D5_FACTS = (actor: 'lead' | 'reviewer', userId = actor === 'lead' ? 'u-lead' : 'u-rev2'): LifeFacts => ({
  actor,
  userId,
  reason: 'Because.',
  reviewerConflicted: false,
  closing: CLOSING_OK,
  closingDecisionsOpen: 0,
  payoutException: false,
  openReleaseOrder: false,
  cancelRequest: { by: 'reviewer', userId: 'u-rev1' },
  refundsOpen: 0,
  holdsOpen: 0,
  payoutRecordedBy: 'u-rev1',
  evidence: 'Bank letter 12 Dec.',
  confirmationValid: true,
  documentsSent: true,
  tasksOpen: 0,
})
const inException = (actor: 'lead' | 'reviewer') => ({ ...D5_FACTS(actor), payoutException: true })

const PAYOUT_OK: PayoutFacts = {
  userId: 'u-rev1',
  recorderConflicted: false,
  payoutException: false,
  releaseOrder: { amountMinor: 9_750_000n },
  amountMinor: 9_750_000n,
  closing: CLOSING_OK,
  allocationIneligible: 0,
  confirmationValid: true,
}

describe('D5 deal states: closing, settled, closed and the payout exception (§5.1)', () => {
  it('TC-DEAL-06 entering closing applies the closing decisions and starts the task list', () => {
    expect(decideLife('closing_requested', 'start_closing', D5_FACTS('reviewer'))).toEqual({
      ok: true,
      to: 'closing',
      effects: ['apply_closing_decisions', 'start_task_list'],
    })
  })

  it('TC-DEAL-06 a payout recorded in closing with everything in order settles the deal', () => {
    expect(recordPayout('closing', PAYOUT_OK)).toEqual({ ok: true, to: 'settled' })
  })

  it.each(['live', 'closing_requested', 'cancelled', 'archived'] as const)(
    'TC-DEAL-06 a payout recorded on a %s deal is accepted and opens the payout exception in closing',
    (from) => {
      const r = recordPayout(from, PAYOUT_OK)
      expect(r).toEqual({ ok: true, to: 'closing', exception: ['The deal was not closing when the money went out.'] })
    },
  )

  it('TC-DEAL-06 after settled a further payout is refused: corrections are a later version', () => {
    for (const from of ['settled', 'closed'] as const) expect(recordPayout(from, PAYOUT_OK).ok).toBe(false)
  })

  it('TC-CLS-09 a payout above the largest a deal can have is refused as a typo; the largest itself is recorded', () => {
    expect(recordPayout('closing', { ...PAYOUT_OK, amountMinor: MAX_DEAL_AMOUNT_MINOR + 1n })).toEqual({ ok: false, reason: 'That is more than any deal can raise. Check the amount.' })
    expect(recordPayout('closing', { ...PAYOUT_OK, amountMinor: MAX_DEAL_AMOUNT_MINOR }).ok).toBe(true)
  })

  it('TC-DEAL-06 the payout exception is ended by a second person: accept goes to settled, money returned stays in closing', () => {
    expect(decideLife('closing', 'accept_payout_exception', inException('reviewer'))).toEqual({ ok: true, to: 'settled', effects: ['end_payout_exception'] })
    expect(decideLife('closing', 'payout_returned', inException('reviewer'))).toEqual({ ok: true, to: 'closing', effects: ['end_payout_exception'] })
    expect(decideLife('closing', 'payout_returned', { ...inException('reviewer'), openReleaseOrder: true })).toEqual({
      ok: true,
      to: 'closing',
      effects: ['end_payout_exception', 'void_release_order'],
    })
    for (const ev of ['accept_payout_exception', 'payout_returned'] as const) {
      expect(decideLife('closing', ev, D5_FACTS('reviewer')).ok, `${ev} with no exception`).toBe(false)
      expect(decideLife('closing', ev, { ...inException('reviewer'), payoutException: undefined }).ok).toBe(false)
      expect(decideLife('closing', ev, { ...inException('reviewer'), payoutRecordedBy: 'u-rev2' }).ok, `${ev} by the recorder`).toBe(false)
      expect(decideLife('closing', ev, { ...inException('reviewer'), payoutRecordedBy: undefined }).ok).toBe(false)
      expect(decideLife('closing', ev, { ...inException('reviewer'), reviewerConflicted: true }).ok, `${ev} with a stake`).toBe(false)
      expect(decideLife('closing', ev, { ...inException('reviewer'), reason: ' ' }).ok, `${ev} with no reason`).toBe(false)
      expect(decideLife('closing', ev, inException('lead')).ok).toBe(false)
    }
    expect(decideLife('closing', 'payout_returned', { ...inException('reviewer'), evidence: '  ' }).ok).toBe(false)
    expect(decideLife('closing', 'payout_returned', { ...inException('reviewer'), confirmationValid: false }).ok).toBe(true)
  })

  it('TC-DEAL-06 accepting the payout exception needs a confirmation that fits the current figures; nothing else is checked again', () => {
    expect(decideLife('closing', 'accept_payout_exception', { ...inException('reviewer'), confirmationValid: false }).ok).toBe(false)
    expect(decideLife('closing', 'accept_payout_exception', { ...inException('reviewer'), confirmationValid: undefined }).ok).toBe(false)
    const lapsed = { ...CLOSING_OK, leadKycPassed: false, hold: true, raisedMinor: 1n }
    expect(decideLife('closing', 'accept_payout_exception', { ...inException('reviewer'), closing: lapsed }).ok).toBe(true)
  })

  it('TC-DEAL-06 settled goes to closed once the documents are sent and the task list is done, never back', () => {
    expect(decideLife('settled', 'close', D5_FACTS('reviewer'))).toEqual({ ok: true, to: 'closed', effects: [] })
    for (const [k, v] of [
      ['documentsSent', false],
      ['documentsSent', undefined],
      ['tasksOpen', 1],
      ['tasksOpen', undefined],
      ['confirmationValid', false],
      ['confirmationValid', undefined],
      ['reviewerConflicted', true],
    ] as const)
      expect(decideLife('settled', 'close', { ...D5_FACTS('reviewer'), [k]: v }).ok, k).toBe(false)
    for (const ev of ['return_to_live', 'cancel', 'withdraw_closing'] as const)
      for (const from of ['settled', 'closed'] as const) expect(decideLife(from, ev, D5_FACTS('reviewer')).ok, `${from} ${ev}`).toBe(false)
  })

  it('TC-DEAL-06 every D5 event from any other state or by any other actor is refused however good the facts', () => {
    const legal: Array<[LifeState, LifeEvent, 'lead' | 'reviewer']> = [
      ['closing', 'accept_payout_exception', 'reviewer'],
      ['closing', 'payout_returned', 'reviewer'],
      ['settled', 'close', 'reviewer'],
    ]
    for (const from of LIFE_STATES)
      for (const event of ['accept_payout_exception', 'payout_returned', 'close'] as const)
        for (const actor of ['lead', 'reviewer'] as const) {
          const ok = decideLife(from, event, inException(actor)).ok || decideLife(from, event, D5_FACTS(actor)).ok
          expect(ok, `${from} ${event} ${actor}`).toBe(legal.some((l) => l[0] === from && l[1] === event && l[2] === actor))
        }
    expect(LIFE_EVENTS).toContain('close')
    for (const s of ['settled', 'closed'] as const)
      for (const ev of LIFE_EVENTS) if (ev !== 'close') expect(decideLife(s, ev, D5_FACTS('reviewer')).ok, `${s} ${ev}`).toBe(false)
  })

  it('TC-DEAL-06 withdrawing closing and going back to live clear the closing decisions', () => {
    const w = decideLife('closing_requested', 'withdraw_closing', D5_FACTS('lead'))
    expect(w.ok && w.effects).toContain('clear_closing_decisions')
    const r = decideLife('closing', 'return_to_live', D5_FACTS('reviewer'))
    expect(r.ok && r.effects).toContain('clear_closing_decisions')
  })
})

// ---------------------------------------------------------------- recording a payout (R-CLS-06.1 as it moves the deal)

describe('D5 recording the payout is never refused (R-CLS-06.1)', () => {
  it('TC-DEAL-06 each failed condition is recorded as a payout exception with its reason, the deal kept in closing', () => {
    const cases: Array<[Partial<PayoutFacts>, string]> = [
      [{ releaseOrder: null }, 'There is no approved release sheet.'],
      [{ amountMinor: 9_750_001n }, 'The amount differs from the release sheet.'],
      [{ closing: { ...CLOSING_OK, hold: true } }, 'A compliance hold is in force.'],
      [{ allocationIneligible: 1 }, 'Some people in the allocation can no longer enter it.'],
      [{ confirmationValid: false }, 'The confirmation of the final amounts is no longer valid.'],
      [{ recorderConflicted: true }, 'The person recording leads, works on or receives carry from the deal.'],
      [{ payoutException: true }, 'A payout is already being sorted out on this deal.'],
    ]
    for (const [f, why] of cases) expect(recordPayout('closing', { ...PAYOUT_OK, ...f }), why).toEqual({ ok: true, to: 'closing', exception: [why] })
    const all = recordPayout('live', { ...PAYOUT_OK, releaseOrder: null, confirmationValid: false, allocationIneligible: Number.NaN })
    expect(all.ok && all.to === 'closing' && all.exception).toHaveLength(4)
  })

  it('TC-DEAL-06 facts not checked count against settling, never against recording', () => {
    for (const k of ['recorderConflicted', 'payoutException', 'confirmationValid'] as const) {
      const r = recordPayout('closing', { ...PAYOUT_OK, [k]: undefined })
      expect(r.ok && r.to, k).toBe('closing')
    }
    expect(recordPayout('closing', { ...PAYOUT_OK, amountMinor: 0n }).ok).toBe(false)
    expect(recordPayout('closing', { ...PAYOUT_OK, userId: '' }).ok).toBe(false)
  })

  it('TC-DEAL-05 the lead KYC lapsing before settled stops the payout settling; after settled closing still works', () => {
    const lapsed = { ...CLOSING_OK, leadKycPassed: false }
    expect(recordPayout('closing', { ...PAYOUT_OK, closing: lapsed })).toEqual({
      ok: true,
      to: 'closing',
      exception: ['The lead has not passed identity checks.'],
    })
    // closing a settled deal does not look at R-CLS-01 again
    expect(decideLife('settled', 'close', { ...D5_FACTS('reviewer'), closing: lapsed }).ok).toBe(true)
    expect(decideLife('settled', 'close', { ...D5_FACTS('reviewer'), closing: undefined }).ok).toBe(true)
  })
})

// ---------------------------------------------------------------- R-CLS-01 on the three moves, with the worked example

describe('D5 the minimum raise on committed T, then allocated T (R-CLS-01)', () => {
  // minimum raise £100,000; A £10,000 paid in full; B £90,000 with £45,000 arrived and "go ahead with what arrived"
  const A = person({ held: 1_000_000n, due: 1_000_000n })
  const B = person({ held: 4_500_000n, due: 9_000_000n, decision: 'include_received' })
  const MIN = 10_000_000n

  it('TC-DEAL-05 asking for closing passes on committed T; entering closing is stopped on allocated T £55,000', () => {
    const asked = { ...CLOSING_OK, minRaiseMinor: MIN, raisedMinor: 1_000_000n + 9_000_000n }
    expect(decideLife('live', 'request_closing', { ...D5_FACTS('lead'), closing: asked }).ok).toBe(true)
    const raised = allocatedRaise([A, B], 0n, 20_000_000n)
    expect(raised).toBe(5_500_000n)
    const entering = { ...CLOSING_OK, minRaiseMinor: MIN, raisedMinor: raised }
    expect(closingGaps(entering)).toEqual(['The minimum raise has not been reached.'])
    const r = decideLife('closing_requested', 'start_closing', { ...D5_FACTS('reviewer'), closing: entering, closingDecisionsOpen: openDecisions([A, B]) })
    expect(r).toEqual({ ok: false, reason: 'Not yet: The minimum raise has not been reached.' })
    // a decision still open is named first: allocated T is not known until every decision is made
    const waiting = decideLife('closing_requested', 'start_closing', { ...D5_FACTS('reviewer'), closing: entering, closingDecisionsOpen: 1 })
    expect(waiting).toEqual({ ok: false, reason: 'Decide for every investor who has not paid in full, and nobody may be left waiting.' })
  })

  it('TC-STAT-06 a decision is made when it is not "wait" and still fits the facts', () => {
    expect(decisionMade(B)).toBe(true)
    expect(decisionMade({ ...B, decision: 'exclude_refund' })).toBe(true)
    expect(decisionMade({ ...B, decision: 'wait' })).toBe(false)
    expect(decisionMade({ ...B, decision: null })).toBe(false)
    // no longer fits: nothing arrived, cannot enter the allocation, paid in full (needs none)
    expect(decisionMade({ ...B, held: 0n })).toBe(false)
    expect(decisionMade({ ...B, eligible: false })).toBe(false)
    expect(decisionMade({ ...B, held: B.due })).toBe(false)
    expect(decisionMade({ ...B, eligible: false, decision: 'exclude_refund' })).toBe(true)
  })

  it("TC-CLS-01 the decision page's expected figure: what going ahead gives by Goten's rules, only where going ahead is open", () => {
    // B going ahead with £45,000: the same T the allocated raise counts
    expect(expectedIfIncluded(B, 0n)).toBe(4_500_000n)
    expect(expectedIfIncluded({ ...B, decision: null }, 0n)).toBe(4_500_000n)
    // below the per-person minimum Goten leaves them out
    expect(expectedIfIncluded(B, 4_500_001n)).toBe(0n)
    expect(expectedIfIncluded(B, 4_500_000n)).toBe(4_500_000n)
    // the person's own fee is taken as Goten takes it
    expect(expectedIfIncluded({ ...B, fee: { kind: 'percent', bps: 300, mode: 'deducted' } }, 0n)).toBe(4_365_000n)
    // not open: paid in full, paid nothing, cannot enter the allocation, no longer active
    expect(expectedIfIncluded(A, 0n)).toBeNull()
    expect(expectedIfIncluded({ ...B, held: 0n }, 0n)).toBeNull()
    expect(expectedIfIncluded({ ...B, eligible: false }, 0n)).toBeNull()
    expect(expectedIfIncluded({ ...B, outcome: 'excluded_at_close' }, 0n)).toBeNull()
  })

  it('TC-DEAL-05 a compliance hold stops all three moves', () => {
    const held = { ...CLOSING_OK, hold: true }
    expect(decideLife('live', 'request_closing', { ...D5_FACTS('lead'), closing: held }).ok).toBe(false)
    expect(decideLife('closing_requested', 'start_closing', { ...D5_FACTS('reviewer'), closing: held }).ok).toBe(false)
    expect(recordPayout('closing', { ...PAYOUT_OK, closing: held }).ok && recordPayout('closing', { ...PAYOUT_OK, closing: held })).toMatchObject({
      to: 'closing',
    })
  })

  it('TC-DEAL-05 allocated T counts only who goes into the allocation, at most the SPV allocation', () => {
    const waiting = person({ held: 4_500_000n, due: 9_000_000n, decision: 'wait' })
    const excluded = person({ held: 4_500_000n, due: 9_000_000n, decision: 'exclude_refund' })
    const unsigned = person({ held: 1_000_000n, due: 1_000_000n, eligible: false })
    const ended = person({ held: 1_000_000n, due: 1_000_000n, outcome: 'withdrawn' })
    const overpaid = person({ held: 1_200_000n, due: 1_000_000n })
    expect(allocatedRaise([waiting, excluded, unsigned, ended], 0n, 20_000_000n)).toBe(0n)
    expect(allocatedRaise([overpaid], 0n, 20_000_000n)).toBe(1_000_000n)
    expect(allocatedRaise([A, overpaid], 0n, 1_500_000n)).toBe(1_500_000n)
    expect(allocatedRaise([], 0n, 1_500_000n)).toBe(0n)
  })
})

// ---------------------------------------------------------------- allocated T matches Goten's C-ALL-0, 1 and 2

describe('D5 allocated T per person, as Goten computes it (C-FEE-2)', () => {
  const pct = (bps: number, mode: 'on_top' | 'deducted'): LinkFee => ({ kind: 'percent', bps, mode })
  const fixed = (minor: bigint, mode: 'on_top' | 'deducted'): LinkFee => ({ kind: 'fixed', minor, mode })

  it("TC-DEAL-05 Goten's worked cases: taken from the payment, on top, fixed fees and fees above what arrived", () => {
    expect(allocatedTarget(1_000_000n, pct(300, 'deducted'), 0n)).toBe(970_000n) // Goten TC-ALL-02
    expect(allocatedTarget(1_030_000n, pct(300, 'on_top'), 0n)).toBe(1_000_000n) // Goten TC-ALL-03
    expect(allocatedTarget(1_000n, fixed(1_000n, 'deducted'), 0n)).toBe(0n) // Goten TC-ALL-21, A: R ≤ F
    expect(allocatedTarget(10_000n, fixed(1_000n, 'deducted'), 0n)).toBe(9_000n) // TC-ALL-21, B
    expect(allocatedTarget(20_000n, fixed(25_000n, 'deducted'), 0n)).toBe(0n) // Goten TC-J-04
    expect(allocatedTarget(1_025_000n, fixed(25_000n, 'on_top'), 0n)).toBe(1_000_000n)
    expect(allocatedTarget(34_667n, pct(400, 'on_top'), 0n)).toBe(33_333n) // C-FEE-1: C £333.33 at 4% on top, D £346.67
    expect(allocatedTarget(33_333n, pct(400, 'deducted'), 0n)).toBe(31_999n) // C-FEE-1: taken from £333.33, T £319.99
    expect(allocatedTarget(4_500_000n, NONE, 0n)).toBe(4_500_000n)
    expect(allocatedTarget(0n, NONE, 0n)).toBe(0n)
    expect(allocatedTarget(1n, pct(5_000, 'deducted'), 0n)).toBe(0n) // M = 0
  })

  it('TC-DEAL-05 the minimum is compared with R when the fee is taken from the payment, and with M when it is on top', () => {
    // £1,000 arrived, 4%: taken from the payment R = £1,000 meets a £1,000 minimum; on top M = £961.53 does not
    expect(allocatedTarget(100_000n, pct(400, 'deducted'), 100_000n)).toBe(96_000n)
    expect(allocatedTarget(100_000n, pct(400, 'on_top'), 100_000n)).toBe(0n)
    expect(allocatedTarget(100_000n, pct(400, 'on_top'), 96_153n)).toBe(96_153n)
    expect(allocatedTarget(100_000n, pct(400, 'on_top'), 96_154n)).toBe(0n)
    expect(allocatedTarget(99_999n, NONE, 100_000n)).toBe(0n)
    expect(allocatedTarget(100_000n, fixed(5_000n, 'deducted'), 100_000n)).toBe(95_000n)
  })

  it('TC-DEAL-05 with one cash fee the refund is never negative, so the penny-down step of C-ALL-7 never applies', () => {
    for (const mode of ['on_top', 'deducted'] as const)
      for (let bps = 1; bps <= 5_000; bps += 53)
        for (let r = 1n; r <= 4_000n; r += 7n) {
          const t = allocatedTarget(r, pct(bps, mode), 0n)
          if (t === 0n) continue
          const b = BigInt(bps)
          const fee = mode === 'deducted' ? mulDivHalfUp(t, b, 10_000n - b) : mulDivHalfUp(t, b, 10_000n)
          expect(r - t - fee >= 0n, `${mode} ${bps} ${r}`).toBe(true)
          expect(t).toBe(mode === 'deducted' ? mulDiv(r, 10_000n - b, 10_000n) : mulDiv(r, 10_000n, 10_000n + b))
        }
  })

  it('TC-DEAL-05 terms that cannot be right are refused, not computed', () => {
    expect(() => allocatedTarget(100n, pct(10_000, 'deducted'), 0n)).toThrow(RangeError)
    expect(() => allocatedTarget(100n, pct(-1, 'on_top'), 0n)).toThrow(RangeError)
    expect(() => allocatedTarget(100n, fixed(-1n, 'on_top'), 0n)).toThrow(RangeError)
    expect(() => allocatedTarget(100n, NONE, -1n)).toThrow(RangeError)
  })
})

// ---------------------------------------------------------------- closing decisions (R-CLS-01.1)

describe('D5 closing decisions (R-CLS-01.1)', () => {
  const part = person({ held: 4_500_000n, due: 9_000_000n })
  const nothing = person({ held: 0n, due: 9_000_000n })
  const full = person({ held: 9_000_000n, due: 9_000_000n })

  it('TC-CLS-01 the three decisions: going ahead with what arrived only for someone who paid part', () => {
    expect(decisionChoices(part)).toEqual(['wait', 'include_received', 'exclude_refund'])
    expect(decisionChoices(nothing)).toEqual(['wait', 'exclude_refund'])
    expect(decisionChoices(person({ held: -1n, due: 9_000_000n }))).toEqual(['wait', 'exclude_refund'])
    expect(decisionChoices(full)).toEqual([])
    expect(decisionChoices(person({ held: 100n, due: 99n }))).toEqual([])
    expect(decisionRefusal(full, 'wait')).toBe('This person needs no decision.')
    expect(decisionRefusal(nothing, 'include_received')).toBe('Going ahead with what arrived is only for someone who has paid part of the amount.')
    expect(decisionRefusal(part, 'include_received')).toBeNull()
    for (const o of ['withdrawn', 'removed', 'excluded_at_close', 'rejected_kyc', 'deal_cancelled'] as const)
      expect(needsDecision({ ...part, outcome: o }), o).toBe(false)
  })

  it('TC-CLS-01 anyone waiting, or with no decision, or a decision that no longer fits, keeps the deal out of closing', () => {
    expect(openDecisions([full, { ...part, decision: 'include_received' }, { ...nothing, decision: 'exclude_refund' }])).toBe(0)
    expect(openDecisions([{ ...part, decision: 'wait' }])).toBe(1)
    expect(openDecisions([part, nothing])).toBe(2)
    // going ahead with part was chosen, then the rest of the money was refunded: no longer fits
    expect(openDecisions([{ ...nothing, decision: 'include_received' }])).toBe(1)
    const r = decideLife('closing_requested', 'start_closing', {
      ...D5_FACTS('reviewer'),
      closingDecisionsOpen: openDecisions([{ ...part, decision: 'wait' }]),
    })
    expect(r.ok).toBe(false)
  })

  it('TC-CLS-01 someone refunded who then committed more needs a decision again', () => {
    // paid in full, needed no decision; after a refund and a larger commitment N < D again, and the decisions were cleared
    const before = person({ held: 1_000_000n, due: 1_000_000n })
    expect(openDecisions([before])).toBe(0)
    const after = { ...before, held: 500_000n, due: 1_500_000n }
    expect(openDecisions([after])).toBe(1)
  })

  it('TC-CLS-01 entering closing excludes and refunds those excluded, voiding their instructions; the others are left alone', () => {
    expect(decisionEffect({ ...part, decision: 'exclude_refund' })).toEqual({ exclude: true, refundToDo: true, voidInstructions: true, notify: true })
    expect(decisionEffect({ ...nothing, decision: 'exclude_refund' })).toEqual({ exclude: true, refundToDo: false, voidInstructions: true, notify: true })
    for (const p of [{ ...part, decision: 'include_received' as const }, full, { ...full, decision: 'exclude_refund' as const }])
      expect(decisionEffect(p)).toEqual({ exclude: false, refundToDo: false, voidInstructions: false, notify: false })
    expect(allocates({ ...part, decision: 'include_received' })).toBe(true)
    expect(allocates(full)).toBe(true)
    expect(allocates({ ...part, decision: 'wait' })).toBe(false)
    expect(allocates({ ...part, decision: null })).toBe(false)
    expect(allocates({ ...nothing, decision: 'include_received' })).toBe(false)
  })

  it('TC-CLS-01 someone Goten leaves out, or whose allocation is 0, becomes excluded at close with a refund to-do', () => {
    expect(confirmEffect({ outcome: 'active', allocated: false, held: 4_500_000n })).toEqual({
      exclude: true,
      refundToDo: true,
      notify: true,
    })
    expect(confirmEffect({ outcome: 'active', allocated: false, held: 0n })).toEqual({ exclude: true, refundToDo: false, notify: true })
    expect(confirmEffect({ outcome: 'active', allocated: true, held: 4_500_000n })).toEqual({
      exclude: false,
      refundToDo: false,
      notify: false,
    })
    expect(confirmEffect({ outcome: 'withdrawn', allocated: false, held: 100n }).exclude).toBe(false)
  })
})

// ---------------------------------------------------------------- who can enter the allocation (R-CLS-01.2)

describe('D5 who can enter the allocation (R-CLS-01.2)', () => {
  it('TC-CLS-02 money recorded by hand from someone without KYC or a signature does not get them into the allocation', () => {
    expect(allocationGaps(ELIGIBLE)).toEqual([])
    for (const [k, v] of [
      ['qualified', false],
      ['kycPassed', false],
      ['signed', false],
      ['signatureCurrent', false],
      ['reconfirmPending', true],
      ['identityReview', true],
      ['kycPassed', undefined],
      ['reconfirmPending', undefined],
      ['identityReview', undefined],
    ] as const)
      expect(allocationGaps({ ...ELIGIBLE, [k]: v }), String(k)).toHaveLength(1)
    expect(
      allocationGaps({ qualified: false, kycPassed: false, signed: false, signatureCurrent: false, reconfirmPending: true, identityReview: true }),
    ).toHaveLength(5)
    // paid in full by hand, but not eligible: wait or exclude, never in the allocation
    const paidNoKyc = person({ held: 1_000_000n, due: 1_000_000n, eligible: allocationGaps({ ...ELIGIBLE, kycPassed: false }).length === 0 })
    expect(needsDecision(paidNoKyc)).toBe(true)
    expect(decisionChoices(paidNoKyc)).toEqual(['wait', 'exclude_refund'])
    expect(decisionRefusal(paidNoKyc, 'include_received')).toBe('This person cannot enter the allocation yet: wait, or exclude them and refund.')
    expect(allocates({ ...paidNoKyc, decision: 'include_received' })).toBe(false)
    expect(decisionChoices({ ...paidNoKyc, held: 500_000n })).toEqual(['wait', 'exclude_refund'])
    expect(allocatedRaise([{ ...paidNoKyc, decision: 'wait' }], 0n, 9_000_000n)).toBe(0n)
  })

  it('TC-CLS-02 confirming the final amounts and settling check it again', () => {
    expect(confirmRefusal({ ...CONFIRM_OK, allocationIneligible: 1 })).toBe(
      'Some people in the allocation can no longer enter it: wait for them, or exclude them and refund.',
    )
    expect(confirmRefusal({ ...CONFIRM_OK, allocationIneligible: Number.NaN })).not.toBeNull()
    const r = recordPayout('closing', { ...PAYOUT_OK, allocationIneligible: 1 })
    expect(r.ok && r.to).toBe('closing')
  })
})

// ---------------------------------------------------------------- the share price and confirming (R-CLS-01.3, R-CLS-04)

const EQUITY = { instrument: 'equity', share_price_micros: '1000000', price_is_placeholder: false }
const CONFIRM_OK: ConfirmFacts = { state: 'closing', closing: CLOSING_OK, allocationIneligible: 0, terms: EQUITY, resultCurrent: true, wireMinor: 1n, zeroShares: [], payoutException: false }

describe('D5 the share price before the final amounts (R-CLS-01.3)', () => {
  it('TC-CLS-07 a placeholder £1 cannot be confirmed; a £1 confirmed as final can', () => {
    expect(priceRefusal({ ...EQUITY, price_is_placeholder: true })).toBe('The share price is still a placeholder: confirm the final price first.')
    // a price set without the placeholder mark is a real one, as the draft and change requests write it
    expect(priceRefusal({ ...EQUITY, price_is_placeholder: undefined })).toBeNull()
    expect(priceRefusal(EQUITY)).toBeNull()
    expect(confirmRefusal({ ...CONFIRM_OK, terms: { ...EQUITY, price_is_placeholder: true } })).not.toBeNull()
    expect(confirmRefusal(CONFIRM_OK)).toBeNull()
    for (const p of [undefined, '0', '-1', '1.5', 1_000_000, '01000000'])
      expect(priceRefusal({ ...EQUITY, share_price_micros: p }), String(p)).toBe('The share price has not been set.')
  })

  it('TC-CLS-07 convertibles and fund units have no price and no shares, and still go through', () => {
    for (const instrument of ['cln', 'safe', 'asa', 'fund_units']) {
      const t = { instrument }
      expect(hasShares(t)).toBe(false)
      expect(priceRefusal(t)).toBeNull()
      expect(confirmRefusal({ ...CONFIRM_OK, terms: t })).toBeNull()
    }
    expect(hasShares(EQUITY)).toBe(true)
  })

  it('TC-CLS-07 confirming needs closing, R-CLS-01 on allocated T and a current Goten result', () => {
    expect(confirmRefusal({ ...CONFIRM_OK, state: 'closing_requested' })).toBe('Final amounts are confirmed only while the deal is closing.')
    expect(confirmRefusal({ ...CONFIRM_OK, state: 'settled' })).not.toBeNull()
    expect(confirmRefusal({ ...CONFIRM_OK, closing: { ...CLOSING_OK, raisedMinor: 9_999_999n } })).toBe('Not yet: The minimum raise has not been reached.')
    expect(confirmRefusal({ ...CONFIRM_OK, resultCurrent: false })).toBe(
      "Export again and recalculate in Goten: the result does not match the deal's current figures.",
    )
  })

  it('TC-CLS-07 a line that buys less than one millionth of a share is refused at confirming, naming the people and the ways out (Codex r1 #9)', () => {
    expect(confirmRefusal({ ...CONFIRM_OK, zeroShares: ['Ann Example', 'Bob Example'] })).toBe(
      'At this share price the investment of Ann Example, Bob Example buys less than one millionth of a share, so no certificate could be issued. Exclude them and refund, return the deal to live and change the share price, or cancel the deal.',
    )
    // Codex r2 m1: during a payout exception returning to live and cancelling wait for the money to come back
    expect(confirmRefusal({ ...CONFIRM_OK, payoutException: true, zeroShares: ['Ann Example'] })).toBe(
      'At this share price the investment of Ann Example buys less than one millionth of a share, so no certificate could be issued. Exclude them and refund where the closing decisions offer it. A payout is being sorted out, so returning the deal to live to change the share price, or cancelling it, waits until a reviewer has recorded the money coming back from the company.',
    )
    // an out-of-date result is said first: its lines are not the ones confirmed
    expect(confirmRefusal({ ...CONFIRM_OK, resultCurrent: false, zeroShares: ['Ann Example'] })).toMatch(/^Export again/)
  })

  it('TC-FEE-15 a payout of nothing to the company is refused at confirming, with the ways out (Codex r1 #8)', () => {
    const nothing = 'The company would be paid nothing: the fees it pays take all the money invested. Cancel the deal, or return it to live and change who pays the platform fee.'
    expect(confirmRefusal({ ...CONFIRM_OK, wireMinor: 0n })).toBe(nothing)
    expect(confirmRefusal({ ...CONFIRM_OK, wireMinor: -1n })).toBe(nothing)
    expect(confirmRefusal({ ...CONFIRM_OK, wireMinor: 1n })).toBeNull()
    // Codex r2 m1: during a payout exception the ways out come after the money is back
    expect(confirmRefusal({ ...CONFIRM_OK, wireMinor: 0n, payoutException: true })).toBe(
      'The company would be paid nothing: the fees it pays take all the money invested. A payout is being sorted out, so cancelling the deal, or returning it to live to change who pays the platform fee, waits until a reviewer has recorded the money coming back from the company.',
    )
    expect(confirmRefusal({ ...CONFIRM_OK, wireMinor: 1n, payoutException: true })).toBeNull()
  })
})

// ---------------------------------------------------------------- payment instructions around the final amounts (R-PAY-03)

describe('D5 payment instructions after exclusion and confirmation (R-PAY-03)', () => {
  const person0: PersonGateFacts = { qualified: true, invitationActive: true }
  const part: OwnParticipationFacts = {
    outcome: 'active',
    kycPassed: true,
    signed: true,
    identityReview: false,
    entityVersionCurrent: true,
    reconfirmPending: false,
    needsCheck: false,
    accountAcknowledged: true,
  }
  const deal = (finalConfirmed: boolean): DealGateFacts => ({ state: 'closing', holds: { deal: false, lead: false, instance: false }, finalConfirmed })

  it('TC-PAY-09 exclusion voids the instructions and no new ones are issued', () => {
    const fx = decisionEffect(person({ held: 100n, due: 1_000n, decision: 'exclude_refund' }))
    expect(fx.voidInstructions).toBe(true)
    expect(canSeeIssuedInstructions(true, { voided: fx.voidInstructions }, deal(false))).toBe(false)
    expect(canSeePaymentInstructions(person0, { ...part, outcome: 'excluded_at_close' }, deal(false))).toBe(false)
  })

  // the voiding itself and its order (confirm, lapse, issue, confirm again) are server facts: srv TC-PAY-09
  it('TC-PAY-09 confirmed, no instructions are shown; the confirmation ended, they may be again', () => {
    expect(canSeePaymentInstructions(person0, part, deal(true))).toBe(false)
    expect(canSeePaymentInstructions(person0, part, deal(false))).toBe(true)
    expect(canSeeIssuedInstructions(true, { voided: true }, deal(true))).toBe(false)
  })
})

// ---------------------------------------------------------------- the investor's own record (canSeeOwnInvestmentRecord)

describe('D5 canSeeOwnInvestmentRecord (§5.5, R-PAGE-02)', () => {
  const rec = {
    own: true,
    invested: 975_000n,
    confirmationValid: true,
    company: 'Acme Ltd',
    equity: true,
    sharePriceMicros: 1_250_000n,
    microShares: 780_000_000_000n,
  }

  it('TC-GATE-11 the own record after confirmation, whatever the statement or a hold; only the listed fields', () => {
    expect(canSeeOwnInvestmentRecord(rec)).toBe(true)
    expect(ownInvestmentRecord(rec, { state: 'closed', priceBeforeClose: false })).toEqual({
      company: 'Acme Ltd',
      invested: 975_000n,
      sharePriceMicros: 1_250_000n,
      microShares: 780_000_000_000n,
      state: 'closed',
    })
  })

  it("TC-GATE-11 confirmation invalidated, nothing invested, or someone else's: nothing", () => {
    expect(ownInvestmentRecord({ ...rec, confirmationValid: false }, { state: 'closing', priceBeforeClose: false })).toBeNull()
    expect(ownInvestmentRecord({ ...rec, invested: null }, { state: 'closing', priceBeforeClose: false })).toBeNull()
    expect(ownInvestmentRecord({ ...rec, invested: 0n }, { state: 'closing', priceBeforeClose: false })).toBeNull()
    expect(ownInvestmentRecord({ ...rec, own: false }, { state: 'closed', priceBeforeClose: true })).toBeNull()
  })

  it('TC-GATE-11 confirmed but not yet closed: the amount without price or shares, unless the pack shows the price early', () => {
    const before = ownInvestmentRecord(rec, { state: 'closing', priceBeforeClose: false })
    expect(before).toMatchObject({ invested: 975_000n, sharePriceMicros: null, microShares: null })
    expect(ownInvestmentRecord(rec, { state: 'closing', priceBeforeClose: true })).toMatchObject({
      sharePriceMicros: 1_250_000n,
      microShares: 780_000_000_000n,
    })
    expect(ownInvestmentRecord(rec, { state: 'settled', priceBeforeClose: false })).toMatchObject({ sharePriceMicros: 1_250_000n })
    expect(ownInvestmentRecord({ ...rec, equity: false }, { state: 'closed', priceBeforeClose: true })).toMatchObject({
      sharePriceMicros: null,
      microShares: null,
    })
  })
})

describe('D5 chunk 4a: the closing snapshot and what confirming ends (R-CLS-04, §5.1)', () => {
  const HASH = `sha256:${'a'.repeat(64)}`
  const people: SnapshotPerson[] = [
    { participation: 'p_2', entityVersion: 1, identityReview: 'none', signature: 's_2' },
    { participation: 'p_1', entityVersion: 3, identityReview: 'resolved', signature: 's_1' },
  ]

  it('TC-CLS-05 the snapshot hash covers the projection, Goten\'s result and each allocated person\'s identity version, identity review and signature; not the order read', () => {
    const RESULT = resultHash('{"a":1}')
    expect(RESULT).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(resultHash('{"a":2}')).not.toBe(RESULT)
    const base = snapshotInputs(HASH, RESULT, people)
    expect(base.hash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(base.inputs.people.map((p) => p.participation)).toEqual(['p_1', 'p_2'])
    expect(base.inputs.people[0]).toEqual({ participation: 'p_1', entity_version: '3', identity_review: 'resolved', signature: 's_1' })
    expect(snapshotInputs(HASH, RESULT, [...people].reverse()).hash).toBe(base.hash)
    const changed = (i: number, o: Partial<SnapshotPerson>) => snapshotInputs(HASH, RESULT, people.map((p, n) => (n === i ? { ...p, ...o } : p))).hash
    for (const h of [
      snapshotInputs(`sha256:${'b'.repeat(64)}`, RESULT, people).hash,
      snapshotInputs(HASH, resultHash('{"a":2}'), people).hash,
      changed(0, { entityVersion: 2 }),
      changed(1, { identityReview: 'pending' }),
      changed(0, { signature: 's_3' }),
      changed(1, { signature: null }),
      snapshotInputs(HASH, RESULT, people.slice(1)).hash,
    ])
      expect(h).not.toBe(base.hash)
  })

  describe('TC-CLS-05 what ends the confirmation (chunk 4b)', () => {
    const terms = (carry: string) => ({ fee: { kind: 'rate', rate_bps: '200' }, fee_mode: 'on_top', carry_bps: carry })
    const line = (id: string, order: string, o: Record<string, unknown> = {}) => ({
      id,
      order,
      status: 'active',
      decision: 'allocate',
      terms: terms('2000'),
      commitment: '1000000',
      cash_due: '1020000',
      allocation_amount: '1020000',
      scheme: 'none',
      ...o,
    })
    const projection = (ps: unknown[], o: Record<string, unknown> = {}) => ({
      currency: 'GBP',
      instrument: 'equity',
      share_price_micros: '1000000',
      minimum: '100000',
      deal_fees: [],
      participants: ps,
      ...o,
    })
    const person = (id: string, o: Record<string, unknown> = {}) => ({ participation: id, entity_version: '1', identity_review: 'none', signature: `s_${id}`, ...o })
    const stored = projection([line('p_a', '1'), line('p_b', '2'), line('p_c', '3')])
    const check = (o: Partial<SnapshotCheck>): string[] =>
      snapshotChanges({
        stored,
        current: stored,
        currentErrors: [],
        leftOut: new Set(['p_c']),
        storedPeople: [person('p_a'), person('p_b')],
        currentPeople: [person('p_a'), person('p_b')],
        names: new Map([
          ['p_a', 'Ann'],
          ['p_b', 'Ben'],
        ]),
        ...o,
      })

    it('TC-CLS-05 nothing changed, or only someone Goten left out (ended and refunded by the confirmation): it holds', () => {
      expect(check({})).toEqual([])
      // confirming ends p_c and refunds them: their status, decision and money change, they may drop out of the file
      const cOut = projection([line('p_a', '1'), line('p_b', '2'), { id: 'p_c', order: '3', status: 'excluded_at_close', decision: 'refund_closed' }])
      expect(check({ current: cOut })).toEqual([])
      expect(check({ current: projection([line('p_a', '1'), line('p_b', '2')]) })).toEqual([])
      // the joining order is not compared: it never changes for the people kept
      expect(check({ current: projection([line('p_a', '1'), line('p_b', '3'), line('p_c', '2')]) })).toEqual([])
    })

    it('TC-CLS-05 a carry change with the same amounts ends it; so does each other input, said in words with the name', () => {
      const one = (o: Record<string, unknown>) => projection([line('p_a', '1', o), line('p_b', '2'), line('p_c', '3')])
      expect(check({ current: one({ terms: terms('1500') }) })).toEqual(['Ann: their fee or carry changed.'])
      expect(check({ current: one({ allocation_amount: '1000000' }) })).toEqual(['Ann: the money counted for them changed.'])
      expect(check({ current: one({ commitment: '900000', cash_due: '918000' }) })).toEqual(['Ann: their commitment, the amount they owe changed.'])
      expect(check({ current: one({ scheme: 'seis' }) })).toEqual(['Ann: their tax scheme changed.'])
      expect(check({ current: one({ status: 'withdrawn', decision: 'refund_withdrawn' }) })).toEqual([
        'Ann: their status, whether they are in the allocation changed.',
      ])
      expect(check({ current: one({ extra: '1' }) })).toEqual(['Ann: extra changed.'])
      expect(check({ current: projection([line('p_b', '2'), line('p_c', '3')]) })).toEqual(['Ann is no longer in the allocation file.'])
      expect(check({ current: projection([...(stored.participants as unknown[]), line('p_d', '4')]) })).toEqual(['p_d is new in the allocation file.'])
      expect(check({ current: { ...stored, share_price_micros: '2000000', cap: '5000000' } })).toEqual([
        "The deal's terms changed: the SPV allocation.",
        "The deal's terms changed: the share price.",
      ])
      expect(check({ current: { ...stored, platform_fee: { rate_bps: '100' } } })).toEqual(["The deal's terms changed: the platform fee."])
    })

    it("TC-CLS-05 an allocated person's identity version, review or signature ends it; figures that cannot be made again end it", () => {
      expect(check({ currentPeople: [person('p_a', { identity_review: 'pending' }), person('p_b')] })).toEqual(['Ann: their identity review changed.'])
      expect(check({ currentPeople: [person('p_a'), person('p_b', { entity_version: '2', signature: null })] })).toEqual([
        'Ben: their identity details, their signature changed.',
      ])
      expect(check({ currentPeople: [person('p_a')] })).toEqual(['Ben: their identity details, their identity review, their signature changed.'])
      expect(check({ current: null, currentErrors: ['Ben can no longer enter the allocation.'] })).toEqual([
        "The allocation can no longer be made from the deal's figures. Ben can no longer enter the allocation.",
      ])
    })

    it('TC-CLS-05 §5.1: back to live and cancelled always end it; from settled on it never ends; in closing only on a change', () => {
      expect(lapseReason('live', [])).toBe('The deal went back to live.')
      expect(lapseReason('cancelled', [])).toBe('The deal was cancelled.')
      expect(lapseReason('closing_requested', [])).toBe('The deal is closing_requested.')
      expect(lapseReason('closing', [])).toBeNull()
      expect(lapseReason('closing', ['A.', 'B.'])).toBe('A. B.')
      for (const s of ['settled', 'closed']) expect(lapseReason(s, ['A.'])).toBeNull()
    })
  })

  it('TC-CLS-04 B on confirming is Σ T of the people Goten allocated; a CLN, SAFE or ASA goes to Goten as a convertible', () => {
    const line = (o: Partial<ResultLine>): ResultLine => ({
      id: 'p',
      allocated: true,
      exclusion: null,
      target: 0n,
      ownFee: 0n,
      share: 0n,
      invested: 0n,
      refund: 0n,
      microShares: null,
      cashUsed: 0n,
      ...o,
    })
    expect(allocatedTotal([line({ target: 1_000_00n }), line({ allocated: false, target: 7n }), line({ target: 2_000_00n })])).toBe(3_000_00n)
    expect(allocatedTotal([])).toBe(0n)
    expect(['equity', 'fund_units', 'cln', 'safe', 'asa'].map(handoffInstrument)).toEqual(['equity', 'fund_units', 'convertible', 'convertible', 'convertible'])
  })

  it('TC-CLS-05 §5.1: signing, instructions and withdrawal in closing end with the confirmation; money and refunds go on', () => {
    const at = (action: Parameters<typeof actionCell>[0], finalConfirmed: boolean) => actionCell(action, { state: 'closing', payoutException: false, finalConfirmed })
    for (const a of ['sign', 'see_instructions', 'withdraw'] as const) {
      expect(at(a, false)).toBe('before_final')
      expect(at(a, true)).toBe('no')
    }
    expect(at('record_receipt', true)).toBe('yes')
    expect(at('approve_refund', true)).toBe('yes')
    // the payout exception acts as closing, so the same limit holds there
    expect(actionCell('withdraw', { state: 'closing', payoutException: true, finalConfirmed: true })).toBe('no')
    expect(actionCell('withdraw', { state: 'live', payoutException: false, finalConfirmed: true })).toBe('yes')
    const part = { outcome: 'active' as const, moneyArrived: true, transferMarked: true, onHand: 100n, withdrawalOpen: false, proposalOpen: false }
    const row = (finalConfirmed: boolean) =>
      rowActions({ state: 'closing', payoutException: false, finalConfirmed, isLead: true, invitationActive: true, termsFrozen: true, part, changeOpen: false, held: false }).find(
        (a) => a.action === 'withdrawal',
      )!
    expect(row(false)).toMatchObject({ allowed: true, why: null })
    expect(row(true)).toMatchObject({ allowed: false, why: WITHDRAW_AFTER_FINAL })
  })
})

describe('D5 a cancelled deal brought back by a payout, and decisions during the exception (R-CLS-06.1, R-CLS-01.1)', () => {
  const OK = { payoutException: true, outcome: 'deal_cancelled' as const, recordedBy: ['u-rec'], userId: 'u-2nd', reason: 'Still wants in.' }

  it('TC-CLS-09 a second person brings back a cancelled participation, with a reason, only during the payout exception', () => {
    expect(restoreRefusal(OK)).toBeNull()
    expect(restoreRefusal({ ...OK, payoutException: false })).toMatch(/only while a payout/)
    expect(restoreRefusal({ ...OK, payoutException: undefined as unknown as boolean })).toMatch(/only while a payout/)
    for (const outcome of ['active', 'withdrawn', 'removed', 'rejected_kyc', 'excluded_at_close'] as const)
      expect(restoreRefusal({ ...OK, outcome }), outcome).toMatch(/ended when the deal was cancelled/)
    expect(restoreRefusal({ ...OK, userId: 'u-rec' })).toMatch(/other than the person who recorded/)
    expect(restoreRefusal({ ...OK, recordedBy: ['u-a', 'u-2nd'] })).toMatch(/other than the person who recorded/)
    expect(restoreRefusal({ ...OK, recordedBy: [] })).toMatch(/other than the person who recorded/)
    expect(restoreRefusal({ ...OK, userId: '' })).toMatch(/other than the person who recorded/)
    expect(restoreRefusal({ ...OK, reason: '  ' })).toBe('Give a reason.')
    expect(restoreRefusal({ ...OK, reason: undefined })).toBe('Give a reason.')
  })

  it('TC-CLS-09 bringing someone back cancels a refund not yet sent; one sent or recorded stays', () => {
    expect((['prepared', 'approved', 'sent', 'recorded', 'cancelled'] as const).map(refundOnRestore)).toEqual(['cancel', 'cancel', 'keep', 'keep', 'keep'])
  })

  it('TC-CLS-09 the lead decides while closing is asked for (on entering closing) or during a payout exception (at once), never else', () => {
    expect(decisionTime('closing_requested', false)).toBe('on_entering')
    expect(decisionTime('closing_requested', true)).toBe('on_entering')
    expect(decisionTime('closing', true)).toBe('at_once')
    expect(decisionTime('closing', false)).toBeNull()
    expect(decisionTime('closing', undefined as unknown as boolean)).toBeNull()
    for (const s of ['live', 'settled', 'closed', 'cancelled', 'archived']) expect(decisionTime(s, true), s).toBeNull()
  })
  it('TC-CLS-09 during a payout exception only a missing or "wait" decision is made; one in effect stays (R-CLS-06.1)', () => {
    const part = person({ held: 4_500_000n, due: 9_000_000n })
    const going = { ...part, decision: 'include_received' as const }
    const excluded = { ...part, decision: 'exclude_refund' as const }
    for (const d of ['wait', 'include_received', 'exclude_refund'] as const) {
      expect(decisionRefusalAt(going, d, 'at_once'), d).toMatch(/already in effect.*back in live/)
      expect(decisionRefusalAt(excluded, d, 'at_once'), d).toMatch(/already in effect/)
      expect(decisionRefusalAt(part, d, 'at_once'), d).toBe(decisionRefusal(part, d))
      expect(decisionRefusalAt({ ...part, decision: 'wait' }, d, 'at_once'), d).toBe(decisionRefusal(part, d))
      // while closing is asked for, any decision may still change
      expect(decisionRefusalAt(going, d, 'on_entering'), d).toBe(decisionRefusal(going, d))
    }
    expect(choicesAt(going, 'at_once')).toEqual([])
    // Codex r2 M3: going ahead stays in effect when eligibility lapsed since, though it no longer fits
    const lapsed = { ...going, eligible: false }
    for (const d of ['wait', 'include_received', 'exclude_refund'] as const) expect(decisionRefusalAt(lapsed, d, 'at_once'), d).toMatch(/already in effect/)
    expect(choicesAt(lapsed, 'at_once')).toEqual([])
    expect(choicesAt({ ...part, eligible: false, decision: 'wait' }, 'at_once')).toEqual(['wait', 'exclude_refund'])
    expect(choicesAt({ ...part, decision: 'wait' }, 'at_once')).toEqual(['wait', 'include_received', 'exclude_refund'])
    expect(choicesAt(going, 'on_entering')).toEqual(['wait', 'include_received', 'exclude_refund'])
    expect(choicesAt(part, null)).toEqual([])
  })
})

describe('R-CLS-04 people Goten left out, when the confirmation ends (owner 2026-11-30)', () => {
  it('TC-CLS-05 they come back in closing or live unless a refund went out; on a cancelled deal they stay out', () => {
    expect(backOnLapse({ dealState: 'closing', refunds: [] })).toBe(true)
    expect(backOnLapse({ dealState: 'live', refunds: ['approved', 'prepared', 'cancelled'] })).toBe(true)
    expect(backOnLapse({ dealState: 'closing', refunds: ['approved', 'sent'] })).toBe(false)
    expect(backOnLapse({ dealState: 'closing', refunds: ['recorded'] })).toBe(false)
    expect(backOnLapse({ dealState: 'cancelled', refunds: [] })).toBe(false)
    expect(backOnLapse({ dealState: 'closing_requested', refunds: [] })).toBe(false)
  })
})

describe('D5 money back from the company (R-CLS-06.1, Codex r1 #11)', () => {
  const open = [
    { id: 'a', paidOn: '2026-11-10', amountMinor: 60000n, returnedMinor: 0n },
    { id: 'b', paidOn: '2026-11-12', amountMinor: 40000n, returnedMinor: 10000n },
  ]
  const ON = '2026-11-12'
  it('TC-CLS-09 recorded against one open payout, up to what is still out on it; ends the exception only when nothing is still out', () => {
    expect(stillOut(open)).toBe(90000n)
    expect(moneyBack(open, 'b', 30000n, ON)).toEqual({ ok: true, ends: false })
    expect(moneyBack(open, 'b', 30001n, ON)).toEqual({ ok: false, reason: 'That is more than is still out on this payout. Check the amount.' })
    expect(moneyBack(open, 'a', 60000n, ON)).toEqual({ ok: true, ends: false })
    expect(moneyBack([open[0]!], 'a', 60000n, ON)).toEqual({ ok: true, ends: true })
    expect(moneyBack([open[0]!], 'a', 59999n, ON)).toEqual({ ok: true, ends: false })
    expect(moneyBack([open[1]!], 'b', 30000n, ON)).toEqual({ ok: true, ends: true })
    expect(moneyBack(open, 'c', 1n, ON)).toEqual({ ok: false, reason: 'Choose a payout that is being sorted out.' })
    for (const bad of [0n, -1n]) expect(moneyBack(open, 'a', bad, ON)).toEqual({ ok: false, reason: 'Give the amount that came back.' })
  })

  it('TC-CLS-09 money cannot come back before the day its payout was made (Codex r2 m2)', () => {
    const early = { ok: false, reason: 'The money cannot have come back before the payout was made on 2026-11-12. Check the date.' }
    expect(moneyBack(open, 'b', 1n, '2026-11-11')).toEqual(early)
    expect(moneyBack(open, 'b', 1n, '2026-11-12')).toEqual({ ok: true, ends: false })
    expect(moneyBack(open, 'a', 1n, '2026-11-10')).toEqual({ ok: true, ends: false })
    expect(moneyBack(open, 'b', 1n, '')).toEqual(early)
  })

  it('TC-CLS-09 accepting accepts only the amount still out that the reviewer saw (Codex r2 M1)', () => {
    const changed = 'What is still with the company has changed since you opened the page. Reload the page to see it, then decide.'
    expect(acceptRefusal(open, 90000n)).toBeNull()
    expect(acceptRefusal(open, 89999n)).toBe(changed)
    expect(acceptRefusal(open, 90001n)).toBe(changed)
    expect(acceptRefusal(open, 100000n)).toBe(changed)
    expect(acceptRefusal(open, '90000' as unknown as bigint)).toBe(changed)
  })

  it('TC-CLS-09 / TC-OPS-05 a money form is one fingerprint: the same form sent again matches; another field, a field left out, another record or another form does not; the key is not part of it; keyed with the instance’s key (Codex r2 M5, r3 m1)', () => {
    const form = { paid_on: '2026-11-10', amount_minor: 90000n, evidence: 'Bank confirmation PAY-1', submission_id: 'k1' }
    const keyed = (key: string) => (x: string) => createHmac('sha256', key).update(x).digest('hex')
    const digest = (...a: Parameters<typeof submissionDigest> extends [unknown, ...infer R] ? R : never) => submissionDigest(keyed('instance key'), ...a)
    const fp = digest('payout', 'deal-1', form)
    expect(fp).toMatch(/^hmac1:[0-9a-f]{64}$/)
    // keyed (Codex r3 m1): the same form under another instance's key is another fingerprint
    expect(submissionDigest(keyed('another key'), 'payout', 'deal-1', form)).not.toBe(fp)
    expect(digest('payout', 'deal-1', { ...form })).toBe(fp)
    expect(digest('payout', 'deal-1', { ...form, submission_id: 'k2' })).toBe(fp)
    expect(digest('payout', 'deal-1', { ...form, amount_minor: '90000' })).toBe(fp)
    for (const other of [
      digest('payout', 'deal-1', { ...form, amount_minor: 90001n }),
      digest('payout', 'deal-1', { ...form, evidence: 'Bank confirmation PAY-2' }),
      digest('payout', 'deal-1', { ...form, paid_on: '2026-11-09' }),
      digest('payout', 'deal-2', form),
      digest('payout-return', 'deal-1', form),
    ])
      expect(other).not.toBe(fp)
    // a field left out is not the same as one given, even empty
    const refund = { actual_minor: '30000', sent_on: '2026-11-11', submission_id: 'k' }
    expect(digest('refund-record', 'p', { ...refund, evidence: undefined })).toBe(digest('refund-record', 'p', refund))
    expect(digest('refund-record', 'p', { ...refund, evidence: '' })).not.toBe(digest('refund-record', 'p', refund))
  })
})
