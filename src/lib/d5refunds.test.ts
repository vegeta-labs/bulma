import { describe, expect, it } from 'vitest'
import { BANK_HEADER, bankCsv, batchApproveRefusal, batchList, batchPrepareRefusal, type RefundCandidate } from './closingRefunds.ts'
import { csvRows, uncell } from './csv.ts'

const person = (o: Partial<RefundCandidate> & { participation: string }): RefundCandidate => ({
  outcome: 'active',
  confirmed: true,
  refundDue: 100n,
  openRefund: false,
  accountKnown: true,
  ...o,
})

describe('TC-OPS-05 refunds after the allocation as one batch (lib)', () => {
  it('TC-OPS-05 the batch is the confirmed active people owed money back; the others are named with the way out', () => {
    const list = batchList([
      person({ participation: 'a', refundDue: 1n }),
      person({ participation: 'b', refundDue: 0n }),
      person({ participation: 'c', openRefund: true }),
      person({ participation: 'd', accountKnown: false }),
      person({ participation: 'e', refundDue: null }),
      person({ participation: 'f', outcome: 'excluded_at_close', refundDue: 5_000n }),
      person({ participation: 'g', confirmed: false }),
      person({ participation: 'h', refundDue: 600_000n }),
    ])
    expect(list.lines).toEqual([
      { participation: 'a', amount: 1n },
      { participation: 'h', amount: 600_000n },
    ])
    expect(list.oneByOne.map((o) => o.participation)).toEqual(['c', 'd', 'e'])
    expect(list.oneByOne[0]!.why).toMatch(/already in progress/)
    expect(list.oneByOne[1]!.why).toMatch(/not known: refund this person on their own, with evidence/)
    expect(list.oneByOne[2]!.why).toMatch(/needs checking/)
  })

  it('TC-OPS-05 preparing names the lines seen; a changed list, an open batch, no confirmation or nobody owed is refused', () => {
    const now = [
      { participation: 'a', amount: 1n },
      { participation: 'b', amount: 2n },
    ]
    const ok = { confirmed: true, openBatch: false, seen: [...now].reverse(), now }
    expect(batchPrepareRefusal(ok)).toBeNull()
    expect(batchPrepareRefusal({ ...ok, confirmed: false })).toMatch(/not confirmed/)
    expect(batchPrepareRefusal({ ...ok, openBatch: true })).toMatch(/already waiting for approval/)
    expect(batchPrepareRefusal({ ...ok, now: [], seen: [] })).toMatch(/Nobody is owed/)
    expect(batchPrepareRefusal({ ...ok, seen: [{ participation: 'a', amount: 1n }] })).toMatch(/changed since this page was opened/)
    expect(batchPrepareRefusal({ ...ok, seen: [now[0]!, { participation: 'b', amount: 3n }] })).toMatch(/changed since/)
    expect(batchPrepareRefusal({ ...ok, seen: [now[0]!, { participation: 'c', amount: 2n }] })).toMatch(/changed since/)
    expect(batchPrepareRefusal({ ...ok, seen: [...now, now[0]!] })).toMatch(/changed since/)
  })

  it('TC-OPS-05 / TC-FEE-20 one approval for the batch, by another person, only from settled', () => {
    const ok = { dealState: 'settled', batchState: 'prepared', preparedBy: 'u1', approver: 'u2', open: 2 }
    expect(batchApproveRefusal(ok)).toBeNull()
    expect(batchApproveRefusal({ ...ok, dealState: 'closed' })).toBeNull()
    expect(batchApproveRefusal({ ...ok, dealState: 'closing' })).toMatch(/only once the deal is settled/)
    expect(batchApproveRefusal({ ...ok, approver: 'u1' })).toMatch(/cannot approve it/)
    expect(batchApproveRefusal({ ...ok, batchState: 'approved' })).toMatch(/Only a batch waiting/)
    expect(batchApproveRefusal({ ...ok, batchState: 'cancelled' })).toMatch(/Only a batch waiting/)
    expect(batchApproveRefusal({ ...ok, open: 0 })).toMatch(/nothing to approve/)
  })

  it('TC-OPS-05 the bank file escapes every text cell as I-09: a payee name never runs as a formula', () => {
    const csv = bankCsv(
      [
        { name: '=HYPERLINK("http://x")', account: '12-34-56 12345678', amount: 100_000_01n, reference: 'BUL-AAAA' },
        { name: 'Ann, "Jr"', account: '+44 1', amount: 1n, reference: '@ref' },
      ],
      'GBP',
    )
    const rows = csvRows(csv)
    expect(rows[0]!.join(',')).toBe(BANK_HEADER)
    expect(rows[1]).toEqual([`'=HYPERLINK("http://x")`, '12-34-56 12345678', '100000.01', 'GBP', 'BUL-AAAA'])
    expect(rows[2]).toEqual(['Ann, "Jr"', `'+44 1`, '0.01', 'GBP', `'@ref`])
    expect(rows.slice(1).map((r) => uncell(r[0]!))).toEqual(['=HYPERLINK("http://x")', 'Ann, "Jr"'])
    // the other cells a spreadsheet reads as a formula: a leading minus, tab or carriage return, and an apostrophe already there
    const more = csvRows(
      bankCsv(
        [
          { name: '-2+3', account: '\t12345678', amount: 5n, reference: '\rBUL-B' },
          { name: "'kept", account: '-1', amount: 1n, reference: 'BUL-C' },
        ],
        'GBP',
      ),
    )
    expect(more[1]).toEqual([`'-2+3`, `'\t12345678`, '0.05', 'GBP', `'\rBUL-B`])
    expect(more[2]).toEqual([`''kept`, `'-1`, '0.01', 'GBP', 'BUL-C'])
    expect(more.slice(1).flatMap((r) => [r[0]!, r[1]!, r[4]!]).map(uncell)).toEqual(['-2+3', '\t12345678', '\rBUL-B', "'kept", '-1', 'BUL-C'])
    expect(() => bankCsv([{ name: 'a', account: 'b', amount: 0n, reference: 'c' }], 'GBP')).toThrow(RangeError)
  })
})
