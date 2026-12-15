// Closing rules (PRD R-CLS-01, R-CLS-01.1, R-CLS-01.2, R-CLS-01.3, R-CLS-04, R-PAY-03). Pure and refuse-by-default: a fact that
// is missing counts against the move. Integer minor units and BigInt only.
import { mulDiv, type LinkFee } from './fees.ts'
import type { Outcome } from './participation.ts'
import { closingGaps, type ClosingFacts } from './dealLife.ts'

const BPS = 10_000n

// ---- Who can enter the allocation (R-CLS-01.2) ----

export interface AllocationFacts {
  /** isQualified under the deal's pack: statement in date, or what the pack says for one that ran out. */
  qualified: boolean
  kycPassed: boolean
  signed: boolean
  /** The signature is still good: same entity version, no re-sign asked for. */
  signatureCurrent: boolean
  reconfirmPending: boolean
  identityReview: boolean
}

/** R-CLS-01.2: every reason this person cannot enter the allocation, in a fixed order. Empty means they can. */
export function allocationGaps(f: AllocationFacts): string[] {
  const out: string[] = []
  if (f.qualified !== true) out.push('Their investor statement or the steps the rules ask for are not complete.')
  if (f.kycPassed !== true) out.push('They have not passed identity checks.')
  if (f.signed !== true) out.push('They have not signed.')
  else if (f.signatureCurrent !== true) out.push('Their signature is no longer valid: they must sign again.')
  if (f.reconfirmPending !== false) out.push('They still have to reconfirm the terms.')
  if (f.identityReview !== false) out.push('Their identity is being reviewed.')
  return out
}

// ---- Closing decisions (R-CLS-01.1) ----

export const CLOSING_DECISIONS = ['wait', 'include_received', 'exclude_refund'] as const
export type ClosingDecision = (typeof CLOSING_DECISIONS)[number]

export interface DecisionPerson {
  outcome: Outcome
  /** N, money held (C-FEE-4). */
  held: bigint
  /** D, the amount to pay (C-FEE-1). */
  due: bigint
  /** allocationGaps is empty. */
  eligible: boolean
  /** The decision recorded for this closing, or null. */
  decision: ClosingDecision | null
}

/** R-CLS-01.1, R-CLS-01.2: an active person who has not paid in full, or who cannot enter the allocation, needs a decision. */
export const needsDecision = (p: DecisionPerson) => p.outcome === 'active' && (p.held < p.due || p.eligible !== true)

/**
 * What the lead may choose for this person. Waiting and excluding are always there; going ahead with what arrived only for
 * someone who paid part and may enter the allocation. Nothing for someone who needs no decision.
 */
export function decisionChoices(p: DecisionPerson): ClosingDecision[] {
  if (!needsDecision(p)) return []
  const partPaid = p.held > 0n && p.held < p.due
  return partPaid && p.eligible === true ? ['wait', 'include_received', 'exclude_refund'] : ['wait', 'exclude_refund']
}

/** Why this decision cannot be recorded for this person, or null. */
export function decisionRefusal(p: DecisionPerson, d: ClosingDecision): string | null {
  if (!needsDecision(p)) return 'This person needs no decision.'
  if (decisionChoices(p).includes(d)) return null
  return p.eligible !== true
    ? 'This person cannot enter the allocation yet: wait, or exclude them and refund.'
    : 'Going ahead with what arrived is only for someone who has paid part of the amount.'
}

/**
 * R-CLS-01.1, R-CLS-06.1: when the lead may record closing decisions. While closing is asked for they take effect on entering
 * `closing`; during a payout exception (the money went out before everyone was decided) they take effect at once. Never else.
 */
export function decisionTime(state: string, payoutException: boolean): 'on_entering' | 'at_once' | null {
  if (state === 'closing_requested') return 'on_entering'
  return state === 'closing' && payoutException === true ? 'at_once' : null
}

/** R-CLS-01.1, §5.2: the lead has decided for this person: a decision other than "wait" that still fits the facts. */
export const decisionMade = (p: DecisionPerson) => p.decision !== null && p.decision !== 'wait' && decisionRefusal(p, p.decision) === null

/** R-CLS-01.1: people whose decision is missing, is "wait", or no longer fits the facts. Entering `closing` needs 0. */
export const openDecisions = (people: readonly DecisionPerson[]) => people.filter((p) => needsDecision(p) && !decisionMade(p)).length

/**
 * R-CLS-06.1: during a payout exception the lead makes only a decision that is missing or "wait", taking effect at once; a
 * decision already in effect stays (the money may have gone out on it). While closing is asked for any decision may change.
 */
export function decisionRefusalAt(p: DecisionPerson, d: ClosingDecision, when: 'on_entering' | 'at_once'): string | null {
  // the stored decision, not whether it still fits: one that took effect stays even when eligibility lapsed since (Codex r2 M3)
  if (when === 'at_once' && p.decision !== null && p.decision !== 'wait')
    return 'This decision is already in effect: during a payout exception only a missing or "wait" decision can be made. It can change once the payout is sorted out and the deal is back in live.'
  return decisionRefusal(p, d)
}

/** The choices the lead is offered now: none when no decision can be made, or none fits. */
export const choicesAt = (p: DecisionPerson, when: 'on_entering' | 'at_once' | null): ClosingDecision[] =>
  when === null ? [] : decisionChoices(p).filter((d) => decisionRefusalAt(p, d, when) === null)

/** Whether this person goes into the allocation on entering `closing`: paid in full and eligible, or going ahead with part. */
export function allocates(p: DecisionPerson): boolean {
  // someone who cannot enter the allocation always needs a decision, and going ahead never fits them
  if (p.outcome !== 'active') return false
  if (!needsDecision(p)) return true
  return p.decision === 'include_received' && decisionRefusal(p, p.decision) === null
}

export interface DecisionEffect {
  /** The participation becomes `excluded_at_close`. */
  exclude: boolean
  /** A refund to-do for what is held. */
  refundToDo: boolean
  /** Payment instructions still open are voided (R-PAY-03), with the urgent mail. */
  voidInstructions: boolean
  notify: boolean
}

const NO_EFFECT: DecisionEffect = { exclude: false, refundToDo: false, voidInstructions: false, notify: false }

/** R-CLS-01.1, R-PAY-03: what entering `closing` does to this person. Applied in the same transaction as the move. */
export function decisionEffect(p: DecisionPerson): DecisionEffect {
  if (!needsDecision(p) || p.decision !== 'exclude_refund') return NO_EFFECT
  return { exclude: true, refundToDo: p.held > 0n, voidInstructions: true, notify: true }
}

// ---- Allocated T before Goten runs (C-FEE-2) ----

/**
 * One person's T from what they paid, before scale-back: Goten's C-ALL-0, 1, 2 and 7 with the person's own terms, so the
 * figure matches what Goten will return when there is no scale-back. `paid` is R = min(N, D). 0 means not in the allocation.
 */
export function allocatedTarget(paid: bigint, fee: LinkFee, minimum: bigint): bigint {
  const fixed = fee.kind === 'fixed' ? fee.minor : 0n
  const bps = fee.kind === 'percent' ? BigInt(fee.bps) : 0n
  const deducted = fee.kind !== 'none' && fee.mode === 'deducted'
  if (bps < 0n || bps >= BPS || fixed < 0n || minimum < 0n) throw new RangeError('invalid terms')
  if (paid <= fixed) return 0n
  // C-ALL-1: taken from the payment, M = ⌊(R − F)(1 − p)⌋; on top, M = ⌊(R − F) ÷ (1 + p)⌋
  const invest = deducted ? mulDiv(paid - fixed, BPS - bps, BPS) : mulDiv(paid - fixed, BPS, BPS + bps)
  if (invest <= 0n) return 0n
  // C-ALL-2: the minimum is compared on the commitment basis: R when taken from the payment, M when on top.
  // C-ALL-7 (one penny less while the refund is negative) never applies with one cash fee: R − F − M is a whole number of
  // pennies at least the unrounded fee (taken from the payment: ≥ R × p ≥ M × p ÷ (1 − p); on top: ≥ M × p), so at least the
  // fee rounded half up. The tests check this over a sweep of rates and amounts.
  return (deducted ? paid : invest) < minimum ? 0n : invest
}

export interface RaisePerson extends DecisionPerson {
  fee: LinkFee
}

/**
 * R-CLS-01 on entering `closing`: Σ allocated T of the people who go into the allocation, at most the SPV allocation (scale-back
 * shares the allocation out, so the sum is the allocation). Goten's result gives the exact B for the later checks.
 */
export function allocatedRaise(people: readonly RaisePerson[], minimum: bigint, allocation: bigint): bigint {
  let sum = 0n
  for (const p of people) if (allocates(p)) sum += allocatedTarget(p.held < p.due ? p.held : p.due, p.fee, minimum)
  return sum < allocation ? sum : allocation
}

/**
 * R-CLS-01.1: what going ahead with what arrived would put in, by Goten's rules before any scale-back, for someone that choice
 * is open to; null for anyone else. 0 means Goten would leave them out, so they would be excluded and refunded.
 */
export function expectedIfIncluded(p: RaisePerson, minimum: bigint): bigint | null {
  if (!decisionChoices(p).includes('include_received')) return null
  return allocatedTarget(p.held, p.fee, minimum)
}

// ---- Share price (R-CLS-01.3) ----

export interface PriceTerms {
  instrument?: unknown
  share_price_micros?: unknown
  price_is_placeholder?: unknown
}

/** Only equity has a share price and shares; a convertible or fund units have an amount only (§5.4 item 8). */
export const hasShares = (t: PriceTerms) => t.instrument === 'equity'

/** R-CLS-01.3: equity needs a price confirmed as final before the amounts can be confirmed; a placeholder £1.00 is not one. */
export function priceRefusal(t: PriceTerms): string | null {
  if (!hasShares(t)) return null
  const p = t.share_price_micros
  if (typeof p !== 'string' || !/^[1-9]\d{0,17}$/.test(p)) return 'The share price has not been set.'
  // the draft marks a placeholder with `true` only (draft.ts, D4 change requests drop the flag when a real price is set)
  return t.price_is_placeholder === true ? 'The share price is still a placeholder: confirm the final price first.' : null
}

// ---- Confirming the final amounts (R-CLS-04) ----

export interface ConfirmFacts {
  /** Only in `closing`, the payout exception included (R-CLS-06.1 allows recalculating and reconfirming there). */
  state: string
  /** R-CLS-01 with `raisedMinor` = B from Goten's result. */
  closing: ClosingFacts
  /** People in the allocation who no longer pass R-CLS-01.2. */
  allocationIneligible: number
  terms: PriceTerms
  /** Goten's result was checked and matches the current projection (tech design §8.1). */
  resultCurrent: boolean
  /** The result's payout to the company (Goten's `wire`); 0 when there is no current result. */
  wireMinor: bigint
  /** Equity: the names of people in the allocation whose investment buys 0 micro-shares at the price. */
  zeroShares: readonly string[]
  /** R-CLS-06.1: a payout is being sorted out; returning to live and cancelling wait until it is. */
  payoutException: boolean
}

/** Codex r2 m1: during a payout exception returning to live and cancelling wait until a reviewer records the money coming back. */
const WAITS = 'waits until a reviewer has recorded the money coming back from the company.'

/** R-CLS-04: why the lead cannot confirm the final amounts now, or null. */
export function confirmRefusal(f: ConfirmFacts): string | null {
  if (f.state !== 'closing') return 'Final amounts are confirmed only while the deal is closing.'
  const gaps = closingGaps(f.closing)
  if (gaps.length) return `Not yet: ${gaps.join(' ')}`
  if (!(Number.isInteger(f.allocationIneligible) && f.allocationIneligible === 0))
    return 'Some people in the allocation can no longer enter it: wait for them, or exclude them and refund.'
  const price = priceRefusal(f.terms)
  if (price) return price
  if (f.resultCurrent !== true) return "Export again and recalculate in Goten: the result does not match the deal's current figures."
  // Codex r1 #9 (owner 2026-11-30): a line with no shares could never get its certificate (R-CLS-05), so it does not settle
  // (during a payout exception only someone still to be decided for can be excluded: R-CLS-06.1)
  if (f.zeroShares.length) {
    const why = `At this share price the investment of ${f.zeroShares.join(', ')} buys less than one millionth of a share, so no certificate could be issued.`
    return f.payoutException !== false
      ? `${why} Exclude them and refund where the closing decisions offer it. A payout is being sorted out, so returning the deal to live to change the share price, or cancelling it, ${WAITS}`
      : `${why} Exclude them and refund, return the deal to live and change the share price, or cancel the deal.`
  }
  // Codex r1 #8 (owner 2026-11-30): the fees the company pays take all of B; there is no £0 payout (R-CLS-06)
  if (f.wireMinor > 0n) return null
  const nothing = 'The company would be paid nothing: the fees it pays take all the money invested.'
  return f.payoutException !== false
    ? `${nothing} A payout is being sorted out, so cancelling the deal, or returning it to live to change who pays the platform fee, ${WAITS}`
    : `${nothing} Cancel the deal, or return it to live and change who pays the platform fee.`
}

/**
 * R-CLS-01.2: on confirming, someone Goten left out is excluded (ending them voids their instructions). Everyone else's open
 * instructions are voided by the confirmation itself (R-PAY-03), in the route, not here.
 */
export function confirmEffect(p: { outcome: Outcome; allocated: boolean; held: bigint }): Omit<DecisionEffect, 'voidInstructions'> {
  const exclude = p.outcome === 'active' && p.allocated !== true
  return { exclude, refundToDo: exclude && p.held > 0n, notify: exclude }
}

/**
 * R-CLS-04 (owner 2026-11-30): when a confirmation ends, someone Goten's result of that confirmation left out comes back, with
 * their closing decision, unless a refund of theirs has gone out (sent or recorded: they stay out). Their refunds not yet sent
 * are cancelled. Only while the deal is in `closing` or back in `live`: on a cancelled deal the cancellation ends them anyway.
 * People the lead excluded with "exclude and refund" are not Goten's exclusions and stay out.
 */
export function backOnLapse(f: { dealState: string; refunds: readonly string[] }): boolean {
  if (f.dealState !== 'closing' && f.dealState !== 'live') return false
  return !f.refunds.some((s) => s === 'sent' || s === 'recorded')
}
