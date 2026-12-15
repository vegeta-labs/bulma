// The release sheet before the company is paid (PRD R-CLS-06; tech design §8.3 end, D5 chunk 5a). Pure: who may prepare and
// approve it, what approving checks again, and what a voided sheet tells the people named on it. The money itself is sent
// outside the software; the sheet is what a second person signs off before that happens.
import { closingGaps, type ClosingFacts } from './dealLife.ts'
import type { Stage } from './closingTasks.ts'

export interface PrepareFacts {
  dealState: string
  /** The running task list's current stage, or null. */
  stage: Stage | null
  /** A compliance hold covers the deal (R-CMP-01). */
  held: boolean
  payoutException: boolean
  /** A valid confirmation of the final amounts with its totals kept. */
  confirmation: boolean
  /** That confirmation's payout to the company is £0 (refused at confirming since Codex r1 #8; kept as a guard). */
  nothingToPay: boolean
  /** The company's current account, checked in the real mode (R-CLS-02.1). */
  bankVerified: boolean
  /** A sheet that is not voided already exists for the deal. */
  openSheet: boolean
}

/** R-CLS-06: the sheet is made in stage ④, from a valid confirmation and a checked account, never while held. */
export function prepareRefusal(f: PrepareFacts): string | null {
  if (f.dealState !== 'closing') return 'A release sheet is made while the deal is closing.'
  if (f.held) return 'The deal is paused by a compliance hold: no release sheet now.'
  if (f.payoutException) return 'Sort out the payout first.'
  if (f.openSheet) return 'This deal already has a release sheet. It must be voided before another is made.'
  if (f.stage !== 'payout') return 'A release sheet is made once the closing reaches the payout stage.'
  if (!f.confirmation) return 'The final amounts must be confirmed again first.'
  if (f.nothingToPay) return 'The confirmed payout to the company is nothing, so there is nothing to release. Cancel the deal, or return it to live and change who pays the platform fee.'
  return f.bankVerified ? null : "The company's current bank account must be checked first."
}

/** What the page showed when the sheet was prepared; anything else now means the page is out of date. */
export interface Seen {
  snapshotHash: string
  bankVersion: number
  amountMinor: bigint
}
export const seenDiffers = (seen: Seen, now: Seen) =>
  seen.snapshotHash !== now.snapshotHash || seen.bankVersion !== now.bankVersion || seen.amountMinor !== now.amountMinor

export interface ApproveFacts {
  userId: string
  preparedBy: string
  voided: boolean
  approved: boolean
  dealState: string
  payoutException: boolean
  /** R-CLS-01 with `raisedMinor` = B of the confirmation; its `hold` is the compliance hold (R-CMP-01). */
  closing: ClosingFacts
  /** People in the allocation who are no longer active or no longer pass R-CLS-01.2. */
  allocationIneligible: number
  /** The confirmation on the sheet is the one that holds now. */
  snapshotCurrent: boolean
  /** The account on the sheet is the current one, checked in the real mode. */
  bankCurrent: boolean
  /** The amount on the sheet is still the confirmation's payout. */
  amountMatches: boolean
}

/**
 * R-CLS-06: a second person approves, and approving checks R-CLS-01, R-CLS-01.2 and the confirmation again. Every reason is
 * listed. The last three cannot normally differ (whatever changes them voids the sheet in the same transaction): kept as guards.
 */
export function approveRefusal(f: ApproveFacts): string | null {
  if (f.voided) return 'This release sheet has been voided.'
  if (f.approved) return 'This release sheet is already approved.'
  if (!f.userId || f.userId === f.preparedBy) return 'Someone other than the person who prepared the release sheet must approve it.'
  if (f.dealState !== 'closing') return 'A release sheet is approved while the deal is closing.'
  const why: string[] = []
  if (f.payoutException) why.push('A payout is being sorted out on this deal.')
  why.push(...closingGaps(f.closing))
  if (!(Number.isInteger(f.allocationIneligible) && f.allocationIneligible === 0)) why.push('Some people in the allocation can no longer enter it.')
  if (!f.snapshotCurrent) why.push('The confirmation of the final amounts on this sheet no longer holds.')
  if (!f.bankCurrent) why.push("The company's bank account on this sheet is no longer the checked current one.")
  if (!f.amountMatches) why.push('The amount on this sheet is no longer the confirmed payout.')
  return why.length ? `Not yet: ${why.join(' ')}` : null
}

/** Why a sheet is voided (R-CLS-06), in the words the people on it read. */
export const VOID_WHY = {
  confirmation_ended: 'The confirmation of the final amounts no longer holds.',
  bank_changed: 'The lead gave a new bank account for the company.',
  hold: 'A compliance hold now covers the deal.',
  cancelled: 'The deal was cancelled.',
  returned_to_live: 'The deal was sent back to live.',
  payout_returned: 'The money paid to the company came back.',
} as const
export type VoidWhy = keyof typeof VOID_WHY

/** The mail to the people named on a voided sheet: urgent once it was approved, since someone may be about to pay. */
export function voidMail(approved: boolean, why: VoidWhy): { subject: string; body: string } {
  return approved
    ? {
        subject: 'Urgent: do not pay the company on the voided release sheet',
        body: `A release sheet you prepared or approved has been voided. ${VOID_WHY[why]} Do not pay the company on it. If the money has already gone out, record the payout at once.`,
      }
    : {
        subject: 'A release sheet you prepared was voided',
        body: `A release sheet you prepared has been voided before it was approved. ${VOID_WHY[why]} Prepare a new one when the deal is ready.`,
      }
}
