import { describe, expect, it } from 'vitest'
import type { Draft } from './draft.ts'
import { holdingEndRefusal } from './postClose.ts'
import { dealRecordsDue, emailComplaintDue, heldDealRecordsDue, listEnd, transactionCutoff, unansweredRowsDue, withoutHandoffPeople, withoutPeople } from './retention.ts'

describe('D4 retention rules (R-KYC-04, §5.6)', () => {
  const ended = new Date('2026-11-17T10:00:00Z')

  it('TC-KYC-07 (lib) the deal’s clock starts at its end: the configured years to the day, never under a hold or with no end', () => {
    expect(dealRecordsDue({ endedAt: ended, hold: false }, 5, new Date('2031-11-17T09:59:59Z'))).toBe(false)
    expect(dealRecordsDue({ endedAt: ended, hold: false }, 5, new Date('2031-11-17T10:00:00Z'))).toBe(true)
    expect(dealRecordsDue({ endedAt: ended, hold: true }, 5, new Date('2040-01-01T00:00:00Z'))).toBe(false)
    expect(dealRecordsDue({ endedAt: null, hold: false }, 5, new Date('2040-01-01T00:00:00Z'))).toBe(false)
    // zero years is allowed (R-KYC-04 sets no lower limit): due at once
    expect(dealRecordsDue({ endedAt: ended, hold: false }, 0, ended)).toBe(true)
  })

  it('TC-KYC-07 (lib) transaction records: rows dated on or before the day the configured years back; a leap day falls back to the month’s end', () => {
    expect(transactionCutoff(new Date('2037-11-11T08:00:00Z'), 10)).toBe('2027-11-11')
    expect(transactionCutoff(new Date('2037-11-11T08:00:00Z'), 11)).toBe('2026-11-11')
    expect(transactionCutoff(new Date('2036-02-29T12:00:00Z'), 1)).toBe('2035-02-28')
    expect(transactionCutoff(new Date('2037-11-11T08:00:00Z'), 0)).toBe('2037-11-11')
  })

  it('TC-KYC-07 (lib) an emailed complaint with no account is kept the same years from receipt', () => {
    const received = new Date('2026-11-17T00:00:00Z')
    expect(emailComplaintDue(received, 5, new Date('2031-11-16T23:59:59Z'))).toBe(false)
    expect(emailComplaintDue(received, 5, new Date('2031-11-17T00:00:00Z'))).toBe(true)
  })

  it('TC-KYC-07 (lib) the working copy loses the contact’s and each recipient’s name and address; the company and the rest stay', () => {
    const draft: Draft = {
      basics: { name: 'Seed round' },
      company: { legal_name: 'Seedling Ltd', contact_name: 'Sam Founder', contact_email: 'sam@example.test', jurisdiction: 'England and Wales' },
      economics: {
        default_carry_bps: 2000,
        recipients: [
          { kind: 'person', first_name: 'Cara', last_name: 'Carry', email: 'cara@example.test', share_bps: 6000 },
          {
            kind: 'company',
            legal_name: 'Carry Co Ltd',
            registration_number: '123',
            contact_name: 'Con Tact',
            contact_email: 'con@example.test',
            share_bps: 4000,
          },
        ],
      },
    }
    expect(withoutPeople(draft)).toEqual({
      basics: { name: 'Seed round' },
      company: { legal_name: 'Seedling Ltd', jurisdiction: 'England and Wales' },
      economics: {
        default_carry_bps: 2000,
        recipients: [
          { kind: 'person', share_bps: 6000 },
          { kind: 'company', legal_name: 'Carry Co Ltd', registration_number: '123', share_bps: 4000 },
        ],
      },
    })
    // nothing to take: unchanged, and the input is not touched
    expect(withoutPeople({ terms: { currency: 'GBP' } })).toEqual({ terms: { currency: 'GBP' } })
    expect(draft.company!.contact_name).toBe('Sam Founder')
  })
})

describe('D5 retention rules: held investments, the lead’s list (R-KYC-04, §5.6, chunk 6c)', () => {
  const closed = new Date('2026-11-20T10:00:00Z')

  it('TC-KYC-06 (lib) what a deal kept for its investors waits while anyone holds, then counts from the later of the close and the last end of holding', () => {
    const base = { endedAt: closed, hold: false, stillHeld: false, lastHoldingEnd: null }
    expect(heldDealRecordsDue({ ...base, stillHeld: true }, 5, new Date('2060-01-01T00:00:00Z'))).toBe(false)
    expect(heldDealRecordsDue(base, 5, new Date('2031-11-20T09:59:59Z'))).toBe(false)
    expect(heldDealRecordsDue(base, 5, new Date('2031-11-20T10:00:00Z'))).toBe(true)
    const later = { ...base, lastHoldingEnd: new Date('2028-03-01T00:00:00Z') }
    expect(heldDealRecordsDue(later, 5, new Date('2033-02-28T23:59:59Z'))).toBe(false)
    expect(heldDealRecordsDue(later, 5, new Date('2033-03-01T00:00:00Z'))).toBe(true)
    // an end of holding recorded before the close counts from the close
    expect(heldDealRecordsDue({ ...base, lastHoldingEnd: new Date('2026-11-01T00:00:00Z') }, 5, new Date('2031-11-19T00:00:00Z'))).toBe(false)
    expect(heldDealRecordsDue({ ...base, hold: true }, 5, new Date('2060-01-01T00:00:00Z'))).toBe(false)
    expect(heldDealRecordsDue({ ...base, endedAt: null }, 5, new Date('2060-01-01T00:00:00Z'))).toBe(false)
  })

  it('TC-KYC-06 (lib) the lead’s list: the deal ends when it ended, its draft was deleted, or a draft went the idle months without a change, whichever is first; rows go the days after, never under a hold', () => {
    const touched = new Date('2026-01-10T00:00:00Z')
    const draft = { endedAt: null, deletedAt: null, state: 'draft', updatedAt: touched }
    expect(listEnd(draft, 12)).toEqual(new Date('2027-01-10T00:00:00Z'))
    expect(listEnd({ ...draft, state: 'changes_requested' }, 12)).toEqual(new Date('2027-01-10T00:00:00Z'))
    expect(listEnd({ ...draft, state: 'live' }, 12)).toBeNull()
    expect(listEnd({ ...draft, state: 'in_review' }, 12)).toBeNull()
    expect(listEnd({ ...draft, deletedAt: new Date('2026-03-01T00:00:00Z') }, 12)).toEqual(new Date('2026-03-01T00:00:00Z'))
    expect(listEnd({ ...draft, state: 'closed', endedAt: closed }, 12)).toEqual(closed)
    expect(listEnd({ ...draft, state: 'cancelled', endedAt: new Date('2027-06-01T00:00:00Z') }, 12)).toEqual(new Date('2027-06-01T00:00:00Z'))
    expect(unansweredRowsDue(closed, false, 90, new Date('2027-02-18T09:59:59Z'))).toBe(false)
    expect(unansweredRowsDue(closed, false, 90, new Date('2027-02-18T10:00:00Z'))).toBe(true)
    expect(unansweredRowsDue(closed, false, 0, closed)).toBe(true)
    expect(unansweredRowsDue(closed, true, 90, new Date('2060-01-01T00:00:00Z'))).toBe(false)
    expect(unansweredRowsDue(null, false, 90, new Date('2060-01-01T00:00:00Z'))).toBe(false)
  })

  it('TC-KYC-06 (lib) an admin records the end of holding only for an investment the payout made, once', () => {
    const ok = { dealState: 'closed', invested: 600000n, holdingEnded: false }
    expect(holdingEndRefusal(ok)).toBeNull()
    expect(holdingEndRefusal({ ...ok, dealState: 'settled' })).toBeNull()
    for (const dealState of ['live', 'closing', 'cancelled', 'archived']) expect(holdingEndRefusal({ ...ok, dealState })).toBe('An investment is held once the company has been paid.')
    expect(holdingEndRefusal({ ...ok, invested: null })).toBe('Nothing was invested here, so nothing is held.')
    expect(holdingEndRefusal({ ...ok, invested: 0n })).toBe('Nothing was invested here, so nothing is held.')
    expect(holdingEndRefusal({ ...ok, holdingEnded: true })).toBe('The end of holding is already recorded.')
  })

  it('TC-KYC-08 (lib) the hand-off file loses the person’s name and address from its bookkeeping; the projection and everyone else stay', () => {
    const request = {
      format: 'goten.allocation-request/1',
      projection: { participants: [{ id: 'p1', commitment: '1000000' }, { id: 'p2', commitment: '2000000' }] },
      bookkeeping: { participants: [{ id: 'p1', name: 'Fay Fictional', email: 'fay@example.test', money_held: '1000000' }, { id: 'p2', name: 'Kim Kept', email: 'kim@example.test' }] },
    }
    const text = JSON.stringify(request, null, 2) + '\n'
    const out = withoutHandoffPeople(text, new Set(['p1']))
    expect(out.names).toEqual(['Fay Fictional'])
    const back = JSON.parse(out.payload)
    expect(back.projection).toEqual(request.projection)
    expect(back.bookkeeping.participants).toEqual([{ id: 'p1', name: 'Removed', money_held: '1000000' }, request.bookkeeping.participants[1]])
    expect(out.payload.endsWith('}\n')).toBe(true)
    // nobody of theirs in it, or already removed: the file is left exactly as it is
    expect(withoutHandoffPeople(text, new Set(['p3']))).toEqual({ payload: text, names: [] })
    expect(withoutHandoffPeople(out.payload, new Set(['p1']))).toEqual({ payload: JSON.stringify(back, null, 2) + '\n', names: [] })
  })
})
