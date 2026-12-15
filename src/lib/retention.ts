// Retention clocks for deal and transaction records (PRD §5.6, R-KYC-04; tech design §3.1). The person's own clock is
// `retentionDue` in entity.ts; these are the other two, and what is taken out of a deal's working copy when its time comes.
import { addMonths } from './entity.ts'
import type { Draft } from './draft.ts'

/** What a blanked name or account reads as; a blanked address is `REMOVED_ADDRESS`. */
export const REMOVED = 'Removed'
export const REMOVED_ADDRESS = 'removed@invalid'

/**
 * §5.6: people without an account (the investee's contacts, carry recipients) and what was said in the deal go with the
 * deal, from the day it ended (cancelled, rejected, closed). A legal hold on the deal stops it; no end, no clock.
 */
export function dealRecordsDue(d: { endedAt: Date | null; hold: boolean }, relationshipYears: number, now: Date): boolean {
  if (d.hold || !d.endedAt) return false
  return addMonths(d.endedAt, relationshipYears * 12) <= now
}

/**
 * §5.6: what the deal kept for its investors (what the lead wrote to them, the company's signed agreement) is theirs as much
 * as the deal's, so it waits while anyone still holds an investment in it, as their certificates do; then the deal's period
 * runs from the later of the deal's end and the last end of holding. A deal nobody invested in counts from its end.
 */
export function heldDealRecordsDue(
  d: { endedAt: Date | null; hold: boolean; stillHeld: boolean; lastHoldingEnd: Date | null },
  relationshipYears: number,
  now: Date,
): boolean {
  if (d.stillHeld || !d.endedAt) return false
  const from = d.lastHoldingEnd && d.lastHoldingEnd > d.endedAt ? d.lastHoldingEnd : d.endedAt
  return dealRecordsDue({ endedAt: from, hold: d.hold }, relationshipYears, now)
}

/** A deal the lead can still change before review: not yet sent, or sent back with changes asked for. */
const DRAFT_STATES = ['draft', 'changes_requested']

/**
 * §5.6: when a deal ended for the rows of the lead's list nobody answered: the day it ended (closed, cancelled, rejected),
 * the day its draft was deleted, or, for a draft nobody changed, the day it had gone `draftIdleMonths` without a change.
 * The earliest counts; null while none has happened yet or is coming.
 */
export function listEnd(d: { endedAt: Date | null; deletedAt: Date | null; state: string; updatedAt: Date }, draftIdleMonths: number): Date | null {
  const idle = DRAFT_STATES.includes(d.state) ? addMonths(d.updatedAt, draftIdleMonths) : null
  const all = [d.endedAt, d.deletedAt, idle].filter((x): x is Date => x !== null)
  return all.length ? new Date(Math.min(...all.map((x) => x.getTime()))) : null
}

/** §5.6: those rows have no relationship behind them and go `unansweredDays` after the deal's end; a legal hold on the deal stops it. */
export function unansweredRowsDue(end: Date | null, hold: boolean, unansweredDays: number, now: Date): boolean {
  if (hold || !end) return false
  return end.getTime() + unansweredDays * 86_400_000 <= now.getTime()
}

/**
 * MLR reg 40(4): records of a transaction are kept at most this many years after it, even while the relationship goes on.
 * A row whose money date is on or before the day returned has its payer details taken out; amounts stay.
 */
export function transactionCutoff(now: Date, transactionYears: number): string {
  return addMonths(now, -transactionYears * 12)
    .toISOString()
    .slice(0, 10)
}

/** A complaint emailed in by someone with no account has no relationship to follow: it is kept the same years from receipt. */
export function emailComplaintDue(receivedAt: Date, relationshipYears: number, now: Date): boolean {
  return addMonths(receivedAt, relationshipYears * 12) <= now
}

const PERSON_KEYS = ['first_name', 'last_name', 'email', 'contact_name', 'contact_email'] as const

/**
 * The deal's working copy (and a change asked for) holds the contact's and recipients' names as typed; versions refer to
 * them by id. Everything else, a company recipient's legal name included, stays.
 */
export function withoutPeople(d: Draft): Draft {
  const out: Draft = { ...d }
  if (d.company) {
    const { contact_name: _n, contact_email: _e, ...company } = d.company
    out.company = company
  }
  if (d.economics?.recipients)
    out.economics = {
      ...d.economics,
      recipients: d.economics.recipients.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !(PERSON_KEYS as readonly string[]).includes(k)))),
    }
  return out
}

/**
 * The hand-off request (tech design §8.1) names each person in `bookkeeping.participants` for Goten's bookkeeping; that part
 * is outside the projection hash. A person at the end of retention keeps their id there, their name becomes `REMOVED` and
 * their address goes; the projection is untouched, so the stored file still checks against its hash. Written back as built.
 * Also returns the names taken out: the words saying why a confirmation lapsed name people the same way.
 */
export function withoutHandoffPeople(payload: string, ids: ReadonlySet<string>): { payload: string; names: string[] } {
  const request = JSON.parse(payload) as { bookkeeping?: { participants?: Array<Record<string, unknown>> } }
  const people = request.bookkeeping?.participants
  if (!Array.isArray(people) || !people.some((b) => ids.has(String(b.id)))) return { payload, names: [] }
  const names = new Set<string>()
  request.bookkeeping!.participants = people.map((b) => {
    if (!ids.has(String(b.id))) return b
    if (typeof b.name === 'string' && b.name !== REMOVED) names.add(b.name)
    const { email: _e, ...rest } = b
    return { ...rest, name: REMOVED }
  })
  return { payload: JSON.stringify(request, null, 2) + '\n', names: [...names] }
}
