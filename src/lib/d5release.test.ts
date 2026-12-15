import { describe, expect, it } from 'vitest'
import type { ClosingFacts } from './dealLife.ts'
import { approveRefusal, prepareRefusal, seenDiffers, voidMail, VOID_WHY, type ApproveFacts, type PrepareFacts } from './releaseSheet.ts'

const closing = (over: Partial<ClosingFacts> = {}): ClosingFacts => ({
  investeeVerified: true,
  investeeUboKycPassed: true,
  leadKycPassed: true,
  reconfirmPending: 0,
  hold: false,
  minRaiseMinor: 10_000_000n,
  raisedMinor: 10_000_000n,
  ...over,
})
const prep = (over: Partial<PrepareFacts> = {}): PrepareFacts => ({
  dealState: 'closing',
  stage: 'payout',
  held: false,
  payoutException: false,
  confirmation: true,
  nothingToPay: false,
  bankVerified: true,
  openSheet: false,
  ...over,
})
const appr = (over: Partial<ApproveFacts> = {}): ApproveFacts => ({
  userId: 'u2',
  preparedBy: 'u1',
  voided: false,
  approved: false,
  dealState: 'closing',
  payoutException: false,
  closing: closing(),
  allocationIneligible: 0,
  snapshotCurrent: true,
  bankCurrent: true,
  amountMatches: true,
  ...over,
})

describe('D5 release sheet rules (R-CLS-06)', () => {
  it('TC-CLS-08 a sheet is made only in closing, at the payout stage, from a valid confirmation and a checked account, never while held or with one open', () => {
    expect(prepareRefusal(prep())).toBeNull()
    expect(prepareRefusal(prep({ dealState: 'closing_requested' }))).toMatch(/while the deal is closing/)
    expect(prepareRefusal(prep({ dealState: 'settled' }))).toMatch(/while the deal is closing/)
    expect(prepareRefusal(prep({ held: true }))).toMatch(/compliance hold/)
    // Codex r1 #8: its own reason, not "confirm again" (which would never help)
    expect(prepareRefusal(prep({ nothingToPay: true }))).toBe(
      'The confirmed payout to the company is nothing, so there is nothing to release. Cancel the deal, or return it to live and change who pays the platform fee.',
    )
    expect(prepareRefusal(prep({ payoutException: true }))).toMatch(/payout first/)
    expect(prepareRefusal(prep({ openSheet: true }))).toMatch(/already has a release sheet/)
    for (const stage of ['amounts', 'company_papers', 'signing', 'documents', null] as const) expect(prepareRefusal(prep({ stage }))).toMatch(/payout stage/)
    expect(prepareRefusal(prep({ confirmation: false }))).toMatch(/confirmed again/)
    expect(prepareRefusal(prep({ bankVerified: false }))).toMatch(/bank account must be checked/)
  })

  it('TC-CLS-08 the page names the confirmation, the account version and the amount it showed; any of them different is out of date', () => {
    const now = { snapshotHash: `sha256:${'a'.repeat(64)}`, bankVersion: 2, amountMinor: 9_800_000n }
    expect(seenDiffers({ ...now }, now)).toBe(false)
    expect(seenDiffers({ ...now, snapshotHash: `sha256:${'b'.repeat(64)}` }, now)).toBe(true)
    expect(seenDiffers({ ...now, bankVersion: 1 }, now)).toBe(true)
    expect(seenDiffers({ ...now, amountMinor: 9_800_001n }, now)).toBe(true)
  })

  it('TC-CLS-08 a second person approves; approving checks R-CLS-01, R-CLS-01.2 and the confirmation again and lists every reason', () => {
    expect(approveRefusal(appr())).toBeNull()
    expect(approveRefusal(appr({ userId: 'u1' }))).toMatch(/other than the person who prepared/)
    expect(approveRefusal(appr({ userId: '' }))).toMatch(/other than the person who prepared/)
    expect(approveRefusal(appr({ voided: true }))).toMatch(/voided/)
    expect(approveRefusal(appr({ approved: true }))).toMatch(/already approved/)
    expect(approveRefusal(appr({ dealState: 'live' }))).toMatch(/while the deal is closing/)
    expect(approveRefusal(appr({ closing: closing({ hold: true }) }))).toMatch(/compliance hold/)
    expect(approveRefusal(appr({ closing: closing({ leadKycPassed: false }) }))).toMatch(/lead has not passed/)
    expect(approveRefusal(appr({ closing: closing({ raisedMinor: 9_999_999n }) }))).toMatch(/minimum raise/)
    expect(approveRefusal(appr({ allocationIneligible: 1 }))).toMatch(/can no longer enter/)
    expect(approveRefusal(appr({ allocationIneligible: Number.NaN }))).toMatch(/can no longer enter/)
    expect(approveRefusal(appr({ payoutException: true }))).toMatch(/payout is being sorted out/)
    expect(approveRefusal(appr({ snapshotCurrent: false }))).toMatch(/confirmation .* no longer holds/)
    expect(approveRefusal(appr({ bankCurrent: false }))).toMatch(/bank account on this sheet/)
    expect(approveRefusal(appr({ amountMatches: false }))).toMatch(/no longer the confirmed payout/)
    // every reason at once, in order
    const all = approveRefusal(
      appr({ allocationIneligible: 2, snapshotCurrent: false, bankCurrent: false, amountMatches: false, closing: closing({ hold: true }) }),
    )!
    expect(all.indexOf('compliance hold')).toBeLessThan(all.indexOf('can no longer enter'))
    expect(all).toMatch(/^Not yet: .*no longer holds.*bank account.*confirmed payout\.$/)
  })

  it('TC-CLS-08 / TC-CMP-06 a voided sheet tells the people on it: urgently, not to pay, once it was approved; the reason in words', () => {
    const urgent = voidMail(true, 'hold')
    expect(urgent.subject).toMatch(/^Urgent: do not pay/)
    expect(urgent.body).toContain(VOID_WHY.hold)
    expect(urgent.body).toMatch(/record the payout at once/)
    const quiet = voidMail(false, 'bank_changed')
    expect(quiet.subject).not.toMatch(/Urgent/)
    expect(quiet.body).toContain(VOID_WHY.bank_changed)
    expect(Object.keys(VOID_WHY).sort()).toEqual(['bank_changed', 'cancelled', 'confirmation_ended', 'hold', 'payout_returned', 'returned_to_live'])
  })
})
