import { describe, expect, it } from 'vitest'
import { canSeeSignedAgreement, priceShown, type AnyDealState, type DealGateFacts } from './gate.ts'
import { deliveryFor, messageRefusal, type RecipientFacts } from './message.ts'
import {
  certificateMissing,
  certificateTemplateProblems,
  certificateText,
  afterCloseRefusal,
  agreementRefusal,
  documentsSent,
  finalFees,
  NOT_EQUITY,
  priceWords,
  sendRefusal,
  sharesWords,
  taxChangeRefusal,
  taxMail,
  tasksOpen,
  type CertificateFacts,
  type SendFacts,
  type TaxFacts,
} from './postClose.ts'

const BODY = 'Investor {entity_name} invested {invested} in {company_name}: {shares} shares at {share_price}, issued {issue_date}.'
const equity = (over: Partial<CertificateFacts> = {}): CertificateFacts => ({
  dealCode: 'D-1',
  company: 'Acme Ltd',
  instrument: 'equity',
  investorName: 'Ann Example',
  entityName: 'Ann Example',
  currency: 'GBP',
  invested: 10_000_000n,
  equity: true,
  sharePriceMicros: 1_500_000n,
  pricePlaceholder: false,
  microShares: 66_666_666_666n,
  issueDate: '2026-11-26',
  ...over,
})
const send = (over: Partial<SendFacts> = {}): SendFacts => ({
  dealState: 'settled',
  held: false,
  confirmationValid: true,
  placeholderInRealMode: false,
  investors: 2,
  issued: 0,
  missing: [],
  tooLong: 0,
  ...over,
})
const tax = (over: Partial<TaxFacts> = {}): TaxFacts => ({ dealState: 'closed', invested: true, current: 'not_yet', today: '2026-11-26', ...over })

describe('D5 chunk 6a: certificates, tax documents, the price rule', () => {
  it('TC-CLS-06 the wording must name every required field and no unknown slot', () => {
    expect(certificateTemplateProblems(BODY)).toEqual([])
    expect(certificateTemplateProblems('For {entity_name}: {invested}, {shares} at {share_price}.')).toEqual(['A certificate must name {issue_date}.'])
    expect(certificateTemplateProblems(`${BODY} {investor_nmae}`)).toEqual(['Unknown slots: {investor_nmae}.'])
    expect(certificateTemplateProblems('Nothing at all here')).toEqual([
      'A certificate must name {entity_name}, {invested}, {shares}, {share_price}, {issue_date}.',
    ])
  })

  it('TC-CLS-06 one certificate per person; a missing required field makes none, with what is missing', () => {
    expect(certificateText(BODY, equity())).toBe('Investor Ann Example invested £100,000.00 in Acme Ltd: 66,666.666666 shares at £1.50, issued 2026-11-26.')
    expect(certificateMissing(equity({ entityName: '  ' }))).toEqual(['who invests (the investing entity)'])
    expect(certificateMissing(equity({ invested: null }))).toEqual(['the amount invested'])
    expect(certificateMissing(equity({ invested: 0n }))).toEqual(['the amount invested'])
    expect(certificateMissing(equity({ pricePlaceholder: true }))).toEqual(['the share price'])
    expect(certificateMissing(equity({ sharePriceMicros: null, microShares: null }))).toEqual(['the share price', 'the number of shares'])
    expect(certificateMissing(equity({ issueDate: '' }))).toEqual(['the date of issue'])
    expect(certificateMissing(equity({ company: '' }))).toEqual(['the company'])
    expect(certificateText(BODY, equity({ microShares: 0n }))).toBeNull()
    // off equity there are no shares or price, and none is asked for
    const cln = equity({ instrument: 'cln', equity: false, sharePriceMicros: null, microShares: null })
    expect(certificateMissing(cln)).toEqual([])
    expect(certificateText(BODY, cln)).toBe(`Investor Ann Example invested £100,000.00 in Acme Ltd: ${NOT_EQUITY} shares at ${NOT_EQUITY}, issued 2026-11-26.`)
    // a name is text: markup stays as typed (the PDF draws text only) and a slot inside a name is not filled a second time
    const odd = equity({ entityName: '<b>{invested}</b> & {__proto__} Ltd', company: '{entity_name} Holdings' })
    expect(certificateText(BODY, odd)).toBe(
      'Investor <b>{invested}</b> & {__proto__} Ltd invested £100,000.00 in {entity_name} Holdings: 66,666.666666 shares at £1.50, issued 2026-11-26.',
    )
  })

  it('TC-CLS-06 shares and price exact, by integer arithmetic', () => {
    expect(sharesWords(1_234_500_000n)).toBe('1,234.5')
    expect(sharesWords(1_000_000n)).toBe('1')
    expect(sharesWords(1n)).toBe('0.000001')
    expect(priceWords(1_500_000n, 'GBP')).toBe('£1.50')
    expect(priceWords(1_234_567n, 'GBP')).toBe('£1.234567')
    expect(priceWords(10_000n, 'USD')).toBe('$0.01')
    expect(priceWords(1n, 'EUR')).toBe('€0.000001')
  })

  it('TC-CLS-06 documents go out from settled, all at once, never while held or before approved wording', () => {
    expect(sendRefusal(send())).toBeNull()
    for (const s of ['closing', 'closed', 'live', 'cancelled']) expect(sendRefusal(send({ dealState: s }))).toMatch(/settled/)
    expect(sendRefusal(send({ held: true }))).toMatch(/hold/)
    expect(sendRefusal(send({ confirmationValid: false }))).toMatch(/no longer valid/)
    expect(sendRefusal(send({ placeholderInRealMode: true }))).toMatch(/placeholder/)
    expect(sendRefusal(send({ investors: 0 }))).toMatch(/Nobody/)
    expect(sendRefusal(send({ issued: 2 }))).toMatch(/already/)
    expect(sendRefusal(send({ issued: 1 }))).toBeNull()
    expect(
      sendRefusal(
        send({
          missing: [
            { name: 'Ann Ltd', missing: ['the share price'] },
            { name: 'Bob', missing: ['a', 'b'] },
          ],
        }),
      ),
    ).toBe('No certificate can be made yet: Ann Ltd (missing the share price); Bob (missing a, b).')
    // a wording that fits its own limit but not one PDF once the slots are filled: refused before anything is stored, with the way out
    expect(sendRefusal(send({ tooLong: 1 }))).toBe('The certificate wording is too long once the details are filled in. Ask an admin to save shorter wording.')
    expect(documentsSent(2, 2)).toBe(true)
    expect(documentsSent(2, 1)).toBe(false)
    expect(documentsSent(0, 0)).toBe(false)
  })

  it('TC-CLS-10 the tax slot: not yet, expected on a date, arrived; arrived stays arrived and only arriving mails', () => {
    const exp = { status: 'expected' as const, expectedOn: '2027-03-01', hasFile: false }
    const ready = { status: 'ready' as const, expectedOn: null, hasFile: true }
    expect(taxChangeRefusal(tax(), exp)).toBeNull()
    expect(taxChangeRefusal(tax({ dealState: 'settled' }), ready)).toBeNull()
    expect(taxChangeRefusal(tax({ current: 'expected' }), ready)).toBeNull()
    expect(taxChangeRefusal(tax({ current: 'ready' }), ready)).toBeNull()
    for (const s of ['closing', 'live', 'cancelled', 'archived']) expect(taxChangeRefusal(tax({ dealState: s }), ready)).toMatch(/company is paid/)
    expect(taxChangeRefusal(tax({ invested: false }), ready)).toMatch(/no investment/)
    expect(taxChangeRefusal(tax(), { ...ready, hasFile: false })).toBe('Add the file.')
    expect(taxChangeRefusal(tax(), { ...exp, hasFile: true })).toMatch(/has arrived/)
    expect(taxChangeRefusal(tax({ current: 'ready' }), exp)).toMatch(/already arrived/)
    expect(taxChangeRefusal(tax({ current: 'ready' }), { status: 'not_yet', expectedOn: null, hasFile: false })).toMatch(/already arrived/)
    expect(taxChangeRefusal(tax(), { ...exp, expectedOn: null })).toMatch(/Give the date/)
    // a real calendar day only, with no upper bound (§5.8): these would otherwise reach the date column
    for (const bad of ['2027-02-31', '2027-13-01', '2027-00-10', '2027-2-01', '2027-02-01x']) expect(taxChangeRefusal(tax(), { ...exp, expectedOn: bad })).toBe('Give the date it is expected.')
    expect(taxChangeRefusal(tax(), { ...exp, expectedOn: '2028-02-29' })).toBeNull()
    expect(taxChangeRefusal(tax(), { ...exp, expectedOn: '9999-12-31' })).toBeNull()
    expect(taxChangeRefusal(tax(), { ...exp, expectedOn: '2026-11-25' })).toMatch(/passed/)
    expect(taxChangeRefusal(tax(), { ...exp, expectedOn: '2026-11-26' })).toBeNull()
    expect(taxChangeRefusal(tax(), { status: 'not_yet', expectedOn: null, hasFile: false })).toBe('Nothing to change.')
    expect(taxChangeRefusal(tax({ current: 'expected' }), { status: 'not_yet', expectedOn: null, hasFile: false })).toBeNull()
    expect(taxMail(ready)).toBe(true)
    expect(taxMail(exp)).toBe(false)
  })

  it('TC-GATE-11 the price shows from the payout on, or earlier where the pack says so', () => {
    for (const s of ['settled', 'closed'] as const) expect(priceShown(s, false)).toBe(true)
    for (const s of ['live', 'closing_requested', 'closing', 'cancelled'] as const) {
      expect(priceShown(s, false)).toBe(false)
      expect(priceShown(s, true)).toBe(true)
    }
  })
})

describe('D5 after closing (R-CLS-02 stage ⑤, R-ADM-13, R-COM-05; chunk 6b)', () => {
  const ALL: AnyDealState[] = ['draft', 'approved', 'live', 'closing_requested', 'closing', 'settled', 'closed', 'cancelled', 'archived']

  it('TC-ADM-06 close counts the stages before ⑤ only; the view and the signed agreement are there from the payout on', () => {
    const done = (open: string[]) => ['amounts', 'company_papers', 'signing', 'payout', 'documents'].map((stage) => ({ stage, done: !open.includes(stage) }))
    expect(tasksOpen(done(['documents']))).toBe(0)
    expect(tasksOpen(done(['signing', 'documents']))).toBe(1)
    expect(tasksOpen(done(['amounts', 'payout']))).toBe(2)
    // no list cannot be checked, so close refuses
    expect(tasksOpen(null)).toBeUndefined()
    expect(tasksOpen([])).toBeUndefined()
    for (const s of ALL) {
      const paid = s === 'settled' || s === 'closed'
      expect(afterCloseRefusal(s), s).toBe(paid ? null : 'This view is there once the company has been paid.')
      expect(agreementRefusal(s), s).toBe(paid ? null : 'The signed agreement is added once the company has been paid.')
    }
    expect(finalFees(1_500n, 250n)).toBe(1_750n)
  })

  it('TC-ADM-06 the signed agreement: the lead and whoever invested, from the payout on; never someone who did not invest', () => {
    for (const s of ALL) {
      const paid = s === 'settled' || s === 'closed'
      expect(canSeeSignedAgreement({ state: s, administers: true, invested: null }), s).toBe(paid)
      expect(canSeeSignedAgreement({ state: s, administers: false, invested: 1n }), s).toBe(paid)
    }
    expect(canSeeSignedAgreement({ state: 'closed', administers: false, invested: null })).toBe(false)
    expect(canSeeSignedAgreement({ state: 'closed', administers: false, invested: 0n })).toBe(false)
  })

  it('TC-COM-03 / TC-CMP-06 company updates only once closed and only to whoever invested; a hold stops them, a lapsed statement does not', () => {
    const f = { state: 'closed' as AnyDealState, isLead: true, held: false, bulk: true, bulkAllowed: true, companyUpdate: true }
    expect(messageRefusal(f)).toBeNull()
    for (const state of ALL.filter((s) => s !== 'closed')) expect(messageRefusal({ ...f, state }), state).toBe('Company updates can be sent only once the deal is closed.')
    expect(messageRefusal({ ...f, isLead: false })).toBe('Only the lead or a co-lead can do this.')
    expect(messageRefusal({ ...f, held: true })).toBe('The operator has paused this deal.')
    expect(messageRefusal({ ...f, bulkAllowed: false })).toBe('The operator has turned off messages to many investors at once.')
    // who gets it once closed
    const closed: DealGateFacts = { state: 'closed', holds: { deal: false, lead: false, instance: false }, finalConfirmed: true }
    const base: RecipientFacts = { reachable: true, person: { qualified: false, invitationActive: false }, activeCommitment: true, invested: 1n, companyUpdate: true, deal: closed }
    expect(deliveryFor(base)).toEqual({ kind: 'message' })
    expect(deliveryFor({ ...base, invested: null })).toEqual({ kind: 'excluded', reason: 'ended' })
    expect(deliveryFor({ ...base, invested: 0n })).toEqual({ kind: 'excluded', reason: 'ended' })
    // someone still invited who never invested gets nothing, though they pass today
    expect(deliveryFor({ ...base, person: { qualified: true, invitationActive: true }, activeCommitment: false, invested: null })).toEqual({ kind: 'excluded', reason: 'ended' })
    for (const h of ['deal', 'lead', 'instance'] as const)
      expect(deliveryFor({ ...base, deal: { ...closed, holds: { ...closed.holds, [h]: true } } }), h).toEqual({ kind: 'excluded', reason: 'held' })
    expect(deliveryFor({ ...base, reachable: false })).toEqual({ kind: 'excluded', reason: 'no_account' })
    // a lead's message keeps its own rule once closed: the investor does not get (or open in the archive) its text, even passing today (Codex r1 #13)
    expect(deliveryFor({ ...base, companyUpdate: false })).toEqual({ kind: 'excluded', reason: 'ended' })
    expect(deliveryFor({ ...base, person: { qualified: true, invitationActive: true }, companyUpdate: undefined })).toEqual({ kind: 'excluded', reason: 'ended' })
  })
})
