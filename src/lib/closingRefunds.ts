// Refunds after the final amounts are confirmed, as one batch (PRD R-OPS-06, C-FEE-4, R-OPS-05). Pure; integer minor units.
// What the allocation did not use (scale-back, rounding, money above D, late money) goes back to each confirmed person. The
// batch is prepared by one person and approved in one step by another, only once the deal is `settled`; the approved batch is
// exported for the bank's portal with the I-09 escaping. Each refund is still marked sent and recorded one by one (R-OPS-05).
import { csvCell } from './csv.ts'
import type { Outcome } from './participation.ts'
import { plainMoney } from './statement.ts'

export interface RefundCandidate {
  participation: string
  outcome: Outcome
  /** Cash used is set by a valid final confirmation (R-CLS-04). */
  confirmed: boolean
  /** C-FEE-4 待退款 after confirming; null under the needs-check overlay. */
  refundDue: bigint | null
  /** Someone is already working on a refund for this person (one in progress at a time). */
  openRefund: boolean
  /** The account the money came from is known, so the refund goes back there with no evidence (plan R28 (3)). */
  accountKnown: boolean
}

export interface BatchLine {
  participation: string
  amount: bigint
}

export interface BatchList {
  lines: BatchLine[]
  /** People owed money back after confirming who cannot go in the batch, with the way out. */
  oneByOne: { participation: string; why: string }[]
}

/**
 * R-OPS-06: the batch is the confirmed active people owed money back. Excluded people, withdrawals and released holds are
 * refunded one by one, as before confirming. Someone whose money needs checking, whose refund is already under way, or whose
 * paying account is not known is named instead, with what to do.
 */
export function batchList(people: readonly RefundCandidate[]): BatchList {
  const out: BatchList = { lines: [], oneByOne: [] }
  for (const p of people) {
    if (p.outcome !== 'active' || !p.confirmed) continue
    if (p.refundDue === null) {
      out.oneByOne.push({ participation: p.participation, why: 'This person’s money needs checking first.' })
      continue
    }
    if (p.refundDue <= 0n) continue
    if (p.openRefund) out.oneByOne.push({ participation: p.participation, why: 'A refund for this person is already in progress: finish or cancel it first.' })
    else if (!p.accountKnown)
      out.oneByOne.push({
        participation: p.participation,
        why: 'The account the money came from is not known: refund this person on their own, with evidence.',
      })
    else out.lines.push({ participation: p.participation, amount: p.refundDue })
  }
  return out
}

const key = (l: BatchLine) => `${l.participation} ${l.amount}`

/** The page names the lines it showed; any difference with the list now means it is out of date (as with the final amounts). */
export function batchPrepareRefusal(o: { confirmed: boolean; openBatch: boolean; seen: readonly BatchLine[]; now: readonly BatchLine[] }): string | null {
  if (!o.confirmed) return 'The final amounts are not confirmed: there is nothing to refund as a batch yet.'
  if (o.openBatch) return 'A batch for this deal is already waiting for approval: approve or cancel it first.'
  if (o.now.length === 0) return 'Nobody is owed money back as a batch.'
  const seen = o.seen.map(key).sort()
  const now = o.now.map(key).sort()
  if (seen.length !== now.length || seen.some((k, n) => k !== now[n])) return 'The refunds owed have changed since this page was opened: open it again.'
  return null
}

/** C-FEE-4: before `settled`, what the allocation did not use may not go back; a second person approves (R-OPS-05). */
export function batchApproveRefusal(o: { dealState: string; batchState: string; preparedBy: string; approver: string; open: number }): string | null {
  if (o.batchState !== 'prepared') return 'Only a batch waiting for approval can be approved.'
  if (o.preparedBy === o.approver) return 'The person who prepared a batch cannot approve it.'
  if (o.dealState !== 'settled' && o.dealState !== 'closed') return 'Refunds after the allocation are approved only once the deal is settled.'
  if (o.open === 0) return 'Every refund in this batch was cancelled: there is nothing to approve.'
  return null
}

export interface BankLine {
  name: string
  account: string
  amount: bigint
  reference: string
}

export const BANK_HEADER = 'payee_name,payee_account,amount,currency,payment_reference'

/** R-OPS-06: the approved batch for the bank's portal; every text cell is escaped as I-09, so a payee name never runs as a formula. */
export function bankCsv(lines: readonly BankLine[], currency: string): string {
  const rows = [BANK_HEADER]
  for (const l of lines) {
    if (l.amount < 1n) throw new RangeError('a refund is above 0')
    rows.push([csvCell(l.name), csvCell(l.account), plainMoney(l.amount), currency, csvCell(l.reference)].join(','))
  }
  return `${rows.join('\n')}\n`
}
