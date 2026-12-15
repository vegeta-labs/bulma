import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { FeeConfig, LinkFee } from './fees.ts'
import {
  buildRequest,
  canonicalJson,
  ENGINE,
  finalPlatformFee,
  JsonNumber,
  largestRemainder,
  microSharesOf,
  ownFeeOn,
  parseStrict,
  projectionHash,
  readResult,
  gotenRefusals,
  allocationProjection,
  type ProjectionDeal,
  type ProjectionPerson,
  type SentHandoff,
} from './handoff.ts'
import { applyMoney, figures, refundCap, type Ledger } from './money.ts'
import { scaleBack } from './money.ts'
import { realGoten } from '../testing/gotenEngine.ts'

const VECTORS = readFileSync(new URL('../../fixtures/goten/allocation-handoff-v1.vectors.json', import.meta.url), 'utf8')
/** SHA-256 of the vectors file on Goten main `3c03a6e` (PR #108, 2026-11-25). A new version needs a new file and hash. */
/** `vendor/goten/SHA256SUMS`, as Goten's `release/deal-calc/SHA256SUMS` records it (decision K). */
const ENGINE_PACKAGE_SHA256 = 'f9b7ddfe2653e1444770f1b5521773885bc753e66edda53197aa0f4774af16f6'
const VECTORS_SHA256 = 'b6ac6581b226e7498d89c1f3f340a00f93f6b8c911455483eb53f85f74022373'
type Vector = {
  name: string
  kind: string
  projection?: unknown
  canonical_utf8_hex?: string
  projection_hash?: string
  request_text?: string
  expected_result?: unknown
}
const vectors: Vector[] = JSON.parse(VECTORS).vectors
const vector = (name: string) => vectors.find((v) => v.name === name)!

// ---------------------------------------------------------------- fixtures

const CONFIG: FeeConfig = { rate_bps: 250, min_minor: 400_000n, max_minor: 2_000_000n, surcharge_threshold_minor: 500_000_000n, surcharge_bps: 10 }
const deal = (o: Partial<ProjectionDeal> = {}): ProjectionDeal => ({
  currency: 'GBP',
  instrument: 'equity',
  sharePriceMicros: 1_000_000n,
  pricePlaceholder: false,
  capMinor: 30_000_000n,
  minimumMinor: 0n,
  platformFee: CONFIG,
  payer: 'investors',
  ...o,
})
const onTop4: LinkFee = { kind: 'percent', bps: 400, mode: 'on_top' }
const person = (o: Partial<ProjectionPerson> = {}): ProjectionPerson => ({
  participation: 'p_a',
  joinSeq: 1,
  outcome: 'active',
  referenced: true,
  allocates: true,
  fee: { kind: 'none' },
  carryBps: 2000,
  commitment: 1_000_000n,
  due: 1_000_000n,
  held: 1_000_000n,
  scheme: 'none',
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  ...o,
})
const projectionOf = (d: ProjectionDeal, people: ProjectionPerson[]) => {
  const p = allocationProjection(d, people)
  if (!p.projection) throw new Error(p.errors.join(' '))
  return p.projection
}
const participantsOf = (pj: Record<string, unknown>) => pj.participants as Array<Record<string, unknown>>

// The TC-J-45 vector: Goten's own expected result for a two-person deal (on top 4% and deducted 4%, 2.5% min £4,000).
const j45 = vector('result_tc_j_45')
const j45Request = JSON.parse(j45.request_text!)
const j45Sent = (o: Partial<SentHandoff> = {}): SentHandoff => ({
  handoffId: 'ho_TCJ45',
  engine: ENGINE,
  current: j45Request.projection,
  names: new Map([
    ['p_a', 'Investor A'],
    ['p_b', 'Investor B'],
  ]),
  ...o,
})
const j45Result = () => structuredClone(j45.expected_result) as Record<string, any>
const read = (r: unknown, o: Partial<SentHandoff> = {}) => readResult(JSON.stringify(r), j45Sent(o))
const errorsOf = (r: ReturnType<typeof readResult>) => (r.ok ? [] : r.errors)

// ---------------------------------------------------------------- shared vectors

describe('TC-IO-07 the shared hand-off vectors (Goten format v1)', () => {
  it('TC-IO-07 the vectors file is the one Goten recorded (SHA-256)', () => {
    expect(
      createHash('sha256')
        .update(readFileSync(new URL('../../fixtures/goten/allocation-handoff-v1.vectors.json', import.meta.url)))
        .digest('hex'),
    ).toBe(VECTORS_SHA256)
    expect(vectors).toHaveLength(20)
  })

  it.each(vectors.filter((v) => v.kind === 'canonical').map((v) => [v.name, v]))('TC-IO-07 canonical bytes and hash: %s', (_, v) => {
    const c = canonicalJson(v.projection)
    expect(Buffer.from(c, 'utf8').toString('hex')).toBe(v.canonical_utf8_hex)
    expect(projectionHash(v.projection)).toBe(v.projection_hash)
  })

  it.each(vectors.filter((v) => v.kind === 'accept').map((v) => [v.name, v]))('TC-IO-07 accepted by Goten’s own check, hash recomputed: %s', (_, v) => {
    expect(gotenRefusals(v.request_text!)).toEqual([])
    const parsed = parseStrict(v.request_text!)
    expect(parsed.ok).toBe(true)
    const top = (parsed as { value: Record<string, unknown> }).value
    expect(projectionHash(top.projection)).toBe(top.projection_hash)
  })

  it.each(vectors.filter((v) => v.kind === 'refuse').map((v) => [v.name, v]))('TC-IO-07 refused by Goten’s own check: %s', (_, v) => {
    expect(gotenRefusals(v.request_text!).length).toBeGreaterThan(0)
  })

  it('TC-IO-07 Goten’s check refuses more than the vectors show (decision K: the package’s parseRequest)', () => {
    const base = () => JSON.parse(vector('accept_base_request').request_text!)
    const check = (f: (r: any) => void) => {
      const r = base()
      f(r)
      r.projection_hash = projectionHash(r.projection)
      return gotenRefusals(JSON.stringify(r))
    }
    const refused = (f: (r: any) => void) => expect(check(f).length, 'refused').toBeGreaterThan(0)
    expect(check(() => {})).toEqual([])
    refused((r) => r.bookkeeping.participants.shift())
    refused((r) => r.bookkeeping.participants.push({ id: 'p_009', name: 'X' }))
    refused((r) => r.bookkeeping.participants.push({ id: 'p_002', name: 'X' }))
    refused((r) => (r.projection.participants[1].id = 'p_001'))
    refused((r) => Object.assign(r.projection.participants[0].terms, { fee_mode: 'deducted', fee: { kind: 'rate', rate_bps: '10000' } }))
    expect(check((r) => Object.assign(r.projection.participants[0].terms, { fee: { kind: 'rate', rate_bps: '10000' } }))).toEqual([])
    refused((r) => Object.assign(r.projection.platform_fee, { minimum: '2', maximum: '1' }))
    expect(check((r) => Object.assign(r.projection.platform_fee, { minimum: '1', maximum: '1' }))).toEqual([])
    refused((r) => Object.assign(r.projection, { instrument: 'convertible' }))
    refused((r) => (r.projection.participants[0].commitment = '01000000'))
    refused((r) => (r.projection.participants[0].terms.extra = '1'))
    // the hash Goten compares is its own: a projection changed after hashing is refused
    expect(gotenRefusals(JSON.stringify({ ...base(), projection: { ...base().projection, minimum: '1' } })).length).toBeGreaterThan(0)
    // Goten imports into a deal in the projection's currency: a EUR request is taken as it is
    expect(check((r) => (r.projection.currency = 'EUR'))).toEqual([])
    const many = (n: number) => (r: any) => {
      const w = r.projection.participants[1]
      r.projection.participants = [r.projection.participants[0], ...Array.from({ length: n - 1 }, (_, k) => ({ ...w, id: `p_w${k}`, order: String(k + 2) }))]
      // Goten wants a name for everyone in the request, not only the people allocated (its M7 r2 #5; Bulma names everyone)
      r.bookkeeping.participants = [r.bookkeeping.participants[0], ...r.projection.participants.slice(1).map((x: any) => ({ id: x.id, name: 'W' }))]
    }
    expect(check(many(500))).toEqual([])
    refused(many(501))
  })

  it('TC-IO-07 / TC-FEE-14 Goten’s TC-J-45 result is accepted as it is, with the mixed-link fee split', () => {
    const r = read(j45Result())
    expect(r).toMatchObject({ ok: true, canClose: true })
    if (!r.ok || !r.canClose) throw new Error()
    expect(r.lines.map((l) => [l.target, l.ownFee, l.share, l.invested, l.refund, l.microShares, l.cashUsed])).toEqual([
      [10_000_000n, 400_000n, 250_000n, 9_750_000n, 0n, 97_500_000_000n, 10_400_000n],
      [9_600_000n, 400_000n, 240_000n, 9_360_000n, 0n, 93_600_000_000n, 10_000_000n],
    ])
    expect(r.totals).toEqual({
      received: 20_400_000n,
      invested: 19_110_000n,
      investorFees: 800_000n,
      platformFee: 490_000n,
      refunds: 0n,
      companyFees: 0n,
      leadInvoice: 0n,
      wire: 19_110_000n,
    })
  })
})

// ---------------------------------------------------------------- strict JSON and canonical form

describe('TC-IO-08 strict JSON and the canonical form', () => {
  it('TC-IO-08 refuses what JSON.parse lets through: a duplicate key at any depth, a lone surrogate raw or escaped, in a key too', () => {
    expect(JSON.parse('{"a":{"b":1,"b":2}}')).toEqual({ a: { b: 2 } })
    for (const t of ['{"a":{"b":"1","b":"2"}}', '{"a":"1","\\u0061":"2"}', '{"a":"\\ud800"}', '{"a":"\\udc00x"}', '{"\\ud800":"1"}', `{"a":"${'\ud800'}"}`]) {
      const p = parseStrict(t)
      expect(p.ok, t).toBe(false)
    }
    expect(parseStrict('{"a":"\\ud83d\\ude00"}')).toEqual({ ok: true, value: { a: '😀' } })
  })

  it('TC-IO-08 the rest of JSON: no byte-order mark, nothing after the end, controls escaped, numbers kept apart, depth limited', () => {
    expect(parseStrict('﻿{}').ok).toBe(false)
    expect(parseStrict('{} x').ok).toBe(false)
    expect(parseStrict('{"a":"x\ny"}').ok).toBe(false)
    expect(parseStrict('{"a":"\\x"}').ok).toBe(false)
    expect(parseStrict('{"a":"\\u12zz"}').ok).toBe(false)
    expect(parseStrict('{"a" "b"}').ok).toBe(false)
    expect(parseStrict('{"a":"b",}').ok).toBe(false)
    expect(parseStrict('["a" "b"]').ok).toBe(false)
    expect(parseStrict('{a:1}').ok).toBe(false)
    expect(parseStrict('"abc').ok).toBe(false)
    expect(parseStrict('01').ok).toBe(false)
    expect(parseStrict('['.repeat(40) + ']'.repeat(40)).ok).toBe(false)
    expect(parseStrict('['.repeat(30) + ']'.repeat(30)).ok).toBe(true)
    expect(parseStrict(' { "a" : [ true , false , null , -1.5e3 , "\\"\\\\\\/\\b\\f\\n\\r\\t" ] } ')).toEqual({
      ok: true,
      value: { a: [true, false, null, new JsonNumber('-1.5e3'), '"\\/\b\f\n\r\t'] },
    })
    expect(parseStrict('{}')).toEqual({ ok: true, value: {} })
    expect(parseStrict('[]')).toEqual({ ok: true, value: [] })
    expect(parseStrict('"' + 'x'.repeat(3_999_998) + '"').ok).toBe(true)
    expect(parseStrict('"' + 'x'.repeat(3_999_999) + '"').ok).toBe(false)
  })

  it('TC-IO-08 an object has no prototype: "__proto__" is an ordinary field, so an unknown one', () => {
    const p = parseStrict('{"__proto__":{"x":"1"}}')
    expect(p.ok && Object.keys(p.value as object)).toEqual(['__proto__'])
    const r = j45Result()
    const text = JSON.stringify(r).replace('{"format"', '{"__proto__":"x","format"')
    expect(errorsOf(readResult(text, j45Sent()))).toEqual(['result: unknown field "__proto__"'])
  })

  it('TC-IO-04 the canonical hash does not depend on key order or whitespace; it refuses numbers and lone surrogates', () => {
    expect(canonicalJson({ b: '1', a: ['x', null, { d: true, c: false }] })).toBe('{"a":["x",null,{"c":false,"d":true}],"b":"1"}')
    expect(projectionHash({ b: '1', a: '2' })).toBe(projectionHash({ a: '2', b: '1' }))
    expect(canonicalJson({ a: undefined, b: '\u0001\u001f\t/\u007f é😀' })).toBe('{"b":"\\u0001\\u001f\\t/\u007f é😀"}')
    expect(() => canonicalJson({ a: 1 })).toThrow()
    expect(() => canonicalJson(new JsonNumber('1'))).toThrow()
    expect(() => canonicalJson('\ud800')).toThrow()
    // keys sort by UTF-16 code units, not by code point: U+E000 sorts after the surrogate pair of U+1F600
    expect(canonicalJson({ '': '1', '😀': '2' })).toBe('{"😀":"2","":"1"}')
  })
})

// ---------------------------------------------------------------- the request

describe('TC-IO-04 the allocation request', () => {
  it('TC-IO-04 N £11,000: D £10,000 sends £10,000 into the allocation; D £11,000 sends £11,000 and the hash differs', () => {
    const a = projectionOf(deal(), [person({ held: 1_100_000n, due: 1_000_000n })])
    const b = projectionOf(deal(), [person({ held: 1_100_000n, due: 1_100_000n, commitment: 1_100_000n })])
    expect(participantsOf(a)[0]!.allocation_amount).toBe('1000000')
    expect(participantsOf(b)[0]!.allocation_amount).toBe('1100000')
    expect(projectionHash(a)).not.toBe(projectionHash(b))
  })

  it('TC-IO-04 refunding the over-payment after export (N £11,000 → £10,000, D £10,000) keeps the hash and the result; N £9,000 changes both', () => {
    const before = projectionOf(deal(), [person({ held: 1_100_000n })])
    const after = projectionOf(deal(), [person({ held: 1_000_000n })])
    expect(projectionHash(after)).toBe(projectionHash(before))
    const short = projectionOf(deal(), [person({ held: 900_000n, allocates: true })])
    expect(projectionHash(short)).not.toBe(projectionHash(before))
    const result = {
      format: 'goten.allocation-result/1',
      handoff_id: 'ho_1',
      engine: ENGINE,
      projection_hash: projectionHash(before),
      can_close: true,
      blockers: [],
      participants: [
        {
          id: 'p_a',
          allocated: true,
          exclusion: null,
          target: '1000000',
          own_fee: '0',
          platform_fee_share: '400000',
          invested: '600000',
          refund: '0',
          micro_shares: '6000000000',
        },
      ],
      totals: {
        received: '1000000',
        invested: '600000',
        investor_fees: '0',
        platform_fee: '400000',
        platform_fee_payer: 'investors',
        refunds: '0',
        company_fees: '0',
        lead_invoice: '0',
        wire: '600000',
      },
      deal_fees: [],
    }
    const sent = (current: Record<string, unknown>): SentHandoff => ({ handoffId: 'ho_1', engine: ENGINE, current, names: new Map() })
    expect(readResult(JSON.stringify(result), sent(after))).toMatchObject({ ok: true, canClose: true })
    expect(errorsOf(readResult(JSON.stringify(result), sent(short)))).toEqual([
      "The deal's figures changed after this export: export again and recalculate in Goten.",
    ])
  })

  it('TC-IO-04 every input is in the request: full own terms per person, carry always, no cash fee as fee null on top', () => {
    const pj = projectionOf(deal(), [
      person({ participation: 'p_1', joinSeq: 1, fee: onTop4, due: 1_040_000n, held: 1_040_000n, scheme: 'seis' }),
      person({ participation: 'p_2', joinSeq: 2, fee: { kind: 'fixed', minor: 25_000n, mode: 'deducted' }, carryBps: 0, scheme: 'eis' }),
      person({ participation: 'p_3', joinSeq: 3, fee: { kind: 'none' }, carryBps: 10_000 }),
      person({ participation: 'p_4', joinSeq: 4, fee: { kind: 'percent', bps: 5000, mode: 'deducted' } }),
    ])
    expect(pj).toEqual({
      currency: 'GBP',
      instrument: 'equity',
      share_price_micros: '1000000',
      cap: '30000000',
      minimum: '0',
      platform_fee: { rate_bps: '250', minimum: '400000', maximum: '2000000', add_on_threshold: '500000000', add_on_rate_bps: '10', payer: 'investors' },
      deal_fees: [],
      participants: [
        {
          id: 'p_1',
          order: '1',
          status: 'active',
          decision: 'allocate',
          terms: { fee_mode: 'on_top', fee: { kind: 'rate', rate_bps: '400' }, carry_bps: '2000' },
          commitment: '1000000',
          cash_due: '1040000',
          allocation_amount: '1040000',
          scheme: 'SEIS',
        },
        {
          id: 'p_2',
          order: '2',
          status: 'active',
          decision: 'allocate',
          terms: { fee_mode: 'deducted', fee: { kind: 'fixed', amount: '25000' }, carry_bps: '0' },
          commitment: '1000000',
          cash_due: '1000000',
          allocation_amount: '1000000',
          scheme: 'EIS',
        },
        {
          id: 'p_3',
          order: '3',
          status: 'active',
          decision: 'allocate',
          terms: { fee_mode: 'on_top', fee: null, carry_bps: '10000' },
          commitment: '1000000',
          cash_due: '1000000',
          allocation_amount: '1000000',
          scheme: 'none',
        },
        {
          id: 'p_4',
          order: '4',
          status: 'active',
          decision: 'allocate',
          terms: { fee_mode: 'deducted', fee: { kind: 'rate', rate_bps: '5000' }, carry_bps: '2000' },
          commitment: '1000000',
          cash_due: '1000000',
          allocation_amount: '1000000',
          scheme: 'none',
        },
      ],
    })
  })

  it('TC-IO-04 everyone who had a reference, in joining order; people out of the allocation carry only who they are and why', () => {
    const p = allocationProjection(deal({ instrument: 'convertible', sharePriceMicros: null, capMinor: null, minimumMinor: 50_000n, platformFee: null }), [
      person({ participation: 'p_late', joinSeq: 9, outcome: 'excluded_at_close', allocates: false, held: 0n }),
      person({ participation: 'p_w', joinSeq: 2, outcome: 'withdrawn', allocates: false, email: null }),
      person({ participation: 'p_none', joinSeq: 3, referenced: false, outcome: 'active', allocates: false }),
      person({ participation: 'p_r', joinSeq: 4, outcome: 'removed', allocates: false }),
      person({ participation: 'p_k', joinSeq: 5, outcome: 'rejected_kyc', allocates: false }),
      person({ participation: 'p_a', joinSeq: 1, held: 400_000n, allocates: true }),
    ])
    expect(p.errors).toEqual([])
    expect(p.projection).toEqual({
      currency: 'GBP',
      instrument: 'convertible',
      minimum: '50000',
      deal_fees: [],
      participants: [
        {
          id: 'p_a',
          order: '1',
          status: 'active',
          decision: 'allocate',
          terms: { fee_mode: 'on_top', fee: null, carry_bps: '2000' },
          commitment: '1000000',
          cash_due: '1000000',
          allocation_amount: '400000',
          scheme: 'none',
        },
        { id: 'p_w', order: '2', status: 'withdrawn', decision: 'refund_withdrawn' },
        { id: 'p_r', order: '3', status: 'removed', decision: 'refund_closed' },
        { id: 'p_k', order: '4', status: 'rejected_kyc', decision: 'refund_closed' },
        { id: 'p_late', order: '5', status: 'excluded_at_close', decision: 'refund_closed' },
      ],
    })
    expect(p.bookkeeping.participants).toEqual([
      { id: 'p_a', name: 'Ada Lovelace', email: 'ada@example.com', money_held: '400000' },
      { id: 'p_w', name: 'Ada Lovelace', money_held: '1000000' },
      { id: 'p_r', name: 'Ada Lovelace', email: 'ada@example.com', money_held: '1000000' },
      { id: 'p_k', name: 'Ada Lovelace', email: 'ada@example.com', money_held: '1000000' },
      { id: 'p_late', name: 'Ada Lovelace', email: 'ada@example.com', money_held: '0' },
    ])
  })

  it('TC-IO-04 the request file passes Goten’s format rules, carries the hash, and names and money held outside it', () => {
    const b = buildRequest({ handoffId: 'ho_7K2M9QX4', dealId: 'deal-1', deal: deal(), people: [person({ held: 1_100_000n })] })
    if (!b.ok) throw new Error(b.errors.join(' '))
    expect(gotenRefusals(b.text)).toEqual([])
    const file = JSON.parse(b.text)
    expect(file).toMatchObject({
      format: 'goten.allocation-request/1',
      handoff_id: 'ho_7K2M9QX4',
      deal_id: 'deal-1',
      engine: 'goten-rules/0.9',
      projection_hash: b.hash,
    })
    expect(file.bookkeeping).toEqual({ participants: [{ id: 'p_a', name: 'Ada Lovelace', email: 'ada@example.com', money_held: '1100000' }] })
    expect(b.hash).toBe(projectionHash(b.projection))
    expect(b.text.endsWith('}\n')).toBe(true)
    // a hand-off ID Goten would refuse is caught before the file is handed over
    const bad = buildRequest({ handoffId: 'ho with space', dealId: 'deal-1', deal: deal(), people: [person()] })
    expect(bad).toEqual({ ok: false, errors: ['Goten would refuse the file: handoff_id: 1–80 printable characters without spaces'] })
  })
})

describe('TC-IO-09 when no request is made', () => {
  const errs = (d: Partial<ProjectionDeal>, people: ProjectionPerson[]) => allocationProjection(deal(d), people).errors
  it('TC-IO-09 anyone with N below zero stops the export, named, with the way out', () => {
    const b = buildRequest({ handoffId: 'ho_1', dealId: 'd', deal: deal(), people: [person({ held: -1n, name: 'Bea' })] })
    expect(b).toEqual({ ok: false, errors: ['Bea: money held is below zero. Check their receipts and refunds (needs checking), then export again.'] })
    expect(errs({}, [person({ outcome: 'withdrawn', allocates: false, held: -5n, name: 'Wen' })])).toEqual([
      'Wen: money held is below zero. Check their receipts and refunds (needs checking), then export again.',
    ])
    expect(errs({}, [person({ held: 0n })])).toEqual([])
  })

  it('TC-IO-09 an open closing decision, a cancelled deal, an unset or placeholder price, a cap of 0, too many people', () => {
    expect(errs({}, [person({ allocates: false, name: 'Ola' })])).toEqual(['Ola still needs a closing decision.'])
    expect(errs({}, [person({ outcome: 'deal_cancelled', allocates: false })])).toEqual(['The deal was cancelled: there is nothing to allocate.'])
    // R-CLS-06.1: a cancelled deal brought back by a payout allocates the people brought back; the others go as out
    expect(errs({}, [person({ outcome: 'deal_cancelled', allocates: false }), person({ participation: 'p_back', joinSeq: 2 })])).toEqual([])
    expect(errs({ sharePriceMicros: null }, [person()])).toEqual(['The share price has not been set.'])
    expect(errs({ sharePriceMicros: 0n }, [person()])).toEqual(['The share price has not been set.'])
    expect(errs({ pricePlaceholder: true }, [person()])).toEqual(['The share price is still a placeholder: confirm the final price first.'])
    expect(errs({ instrument: 'fund_units', sharePriceMicros: null, pricePlaceholder: true }, [person()])).toEqual([])
    expect(errs({ capMinor: 0n }, [person()])).toEqual(['The SPV allocation must be above 0.'])
    expect(errs({ capMinor: 1n }, [person()])).toEqual([])
    expect(errs({ currency: 'JPY' }, [person()])).toEqual(['Goten takes only GBP, EUR or USD.'])
    expect(errs({ minimumMinor: -1n }, [person()])).toEqual(['The minimum commitment cannot be negative.'])
    expect(errs({ platformFee: { ...CONFIG, min_minor: 3_000_000n } }, [person()])).toEqual(['The platform fee settings are not valid.'])
    const many = Array.from({ length: 501 }, (_, n) => person({ participation: `p_${n}`, joinSeq: n }))
    expect(errs({}, many)).toEqual(['Goten takes at most 500 people in one allocation.'])
    expect(errs({}, many.slice(0, 500))).toEqual([])
  })

  it('TC-IO-09 a person Goten could not take: ID, name length, email length, a broken character, missing amounts, carry', () => {
    expect(errs({}, [person({ participation: 'p 1', name: 'Al' })])).toEqual(['Al: the participation ID cannot be sent to Goten.'])
    expect(errs({}, [person({ participation: 'p'.repeat(41), name: 'Al' })])).toEqual(['Al: the participation ID cannot be sent to Goten.'])
    expect(errs({}, [person({ participation: 'p'.repeat(40) })])).toEqual([])
    expect(errs({}, [person({ name: '😀'.repeat(128) + 'x' })])[0]).toContain('the name must be 1 to 256 characters')
    expect(errs({}, [person({ name: '😀'.repeat(128) })])).toEqual([])
    expect(errs({}, [person({ name: '' })])).toEqual(['p_a: the name must be 1 to 256 characters.'])
    expect(errs({}, [person({ email: 'a'.repeat(321), name: 'Al' })])).toEqual(['Al: the email is longer than 320 characters.'])
    expect(errs({}, [person({ email: 'a'.repeat(320) })])).toEqual([])
    expect(errs({}, [person({ name: 'A\ud800', email: null })])).toEqual([
      'A\ud800: the name or email contains a broken character; correct it, then export again.',
    ])
    expect(errs({}, [person({ email: '\udc00', name: 'Al' })])).toEqual(['Al: the name or email contains a broken character; correct it, then export again.'])
    expect(errs({}, [person({ commitment: 0n, name: 'Al' })])).toEqual(['Al: the commitment or the amount to pay is missing.'])
    expect(errs({}, [person({ due: 999_999n, name: 'Al' })])).toEqual(['Al: the commitment or the amount to pay is missing.'])
    expect(errs({}, [person({ carryBps: 10_001, name: 'Al' })])).toEqual(['Al: the carry is not valid.'])
    expect(errs({}, [person({ carryBps: -1, name: 'Al' })])).toEqual(['Al: the carry is not valid.'])
    expect(errs({}, [person({ carryBps: 0.5, name: 'Al' })])).toEqual(['Al: the carry is not valid.'])
  })
})

// ---------------------------------------------------------------- the result's five checks

describe('TC-IO-08 the result is taken whole or not at all', () => {
  it('TC-IO-08 check 1: not JSON, a duplicate key, the wrong format, an unknown or missing field, a number', () => {
    expect(errorsOf(readResult('{"a":"1","a":"2"}', j45Sent()))[0]).toContain('appears twice')
    expect(errorsOf(readResult('[]', j45Sent()))).toEqual(['The file is not a Goten allocation result.'])
    expect(errorsOf(read({ ...j45Result(), format: 'goten.allocation-request/1' }))).toEqual([
      'The file is not a Goten allocation result (format must be "goten.allocation-result/1").',
    ])
    expect(errorsOf(read({ ...j45Result(), note: 'x' }))).toEqual(['result: unknown field "note"'])
    const r = j45Result()
    delete r.totals
    expect(errorsOf(read(r))).toEqual(['result.totals: missing'])
    const n = j45Result()
    n.participants[0].refund = 0
    expect(errorsOf(read(n))[0]).toBe('result.participants[0].refund: must be a whole number written as text, such as "100"')
    // the result side reads amounts as the request does: plain digits, at most 30, never through a JavaScript number
    for (const bad of ['-1', '1e3', '1.0', ' 1', '01', '+1', '', '1' + '0'.repeat(30)]) {
      const b = j45Result()
      b.participants[0].refund = bad
      expect(errorsOf(read(b)), bad).toContain('result.participants[0].refund: must be a whole number written as text, such as "100"')
    }
    // 30 digits, far past 2^53, is the right shape (and then simply not the deal's figure)
    const wide = j45Result()
    wide.participants[0].refund = '9'.repeat(30)
    expect(errorsOf(read(wide)).join(' ')).not.toContain('must be a whole number')
    const extra = j45Result()
    extra.participants[1].note = 'x'
    expect(errorsOf(read(extra))).toEqual(['result.participants[1]: unknown field "note"'])
    expect(errorsOf(read({ ...j45Result(), can_close: 'yes' }))[0]).toBe('result.can_close: true or false')
  })

  it('TC-IO-04 / TC-IO-08 check 2: the hand-off ID, the engine (an unknown version too) and the current hash must match; every problem listed', () => {
    expect(errorsOf(read({ ...j45Result(), handoff_id: 'ho_other' }))).toEqual([
      'This result is for a different export: import the result of the latest export.',
    ])
    expect(errorsOf(read({ ...j45Result(), engine: 'goten-rules/0.8' }))).toEqual([
      'This result was computed with goten-rules/0.8; the export asked for goten-rules/0.9.',
    ])
    expect(errorsOf(read({ ...j45Result(), engine: 'goten-rules/9.9' }))[0]).toContain('goten-rules/9.9')
    expect(errorsOf(read({ ...j45Result(), projection_hash: 'sha256:' + '0'.repeat(64) }))).toEqual([
      "The deal's figures changed after this export: export again and recalculate in Goten.",
    ])
    expect(errorsOf(read({ ...j45Result(), projection_hash: 'SHA256:x' }))).toEqual(['result.projection_hash: "sha256:" and 64 lowercase hex digits'])
    expect(errorsOf(read({ ...j45Result(), handoff_id: 'x', engine: 'y' }))).toHaveLength(2)
  })

  it('TC-IO-08 / TC-FEE-15 check 3: a blocked result shows the reasons with names and books nothing', () => {
    const blocked = {
      format: 'goten.allocation-result/1',
      handoff_id: 'ho_TCJ45',
      engine: ENGINE,
      projection_hash: j45Request.projection_hash,
      can_close: false,
    }
    expect(
      read({
        ...blocked,
        blockers: [
          { code: 'platform-fee-exceeds', ids: ['p_b'] },
          { code: 'no-participants', ids: [] },
        ],
      }),
    ).toEqual({
      ok: true,
      canClose: false,
      blockers: [
        {
          code: 'platform-fee-exceeds',
          message: "The platform fee is more than the money invested, or takes someone's whole investment: Investor B.",
          names: ['Investor B'],
        },
        { code: 'no-participants', message: 'No one can be allocated: the deal cannot close, only be cancelled.', names: [] },
      ],
    })
    expect(
      read({
        ...blocked,
        blockers: [
          { code: 'scale-back-below-minimum', ids: ['p_a', 'p_b'] },
          { code: 'company-fees-exceed', ids: [] },
        ],
      }),
    ).toMatchObject({
      blockers: [
        { message: 'After scale-back these people are below the minimum commitment: Investor A, Investor B.' },
        { message: 'The fees the company pays are more than the money invested.' },
      ],
    })
    // a name not in the bookkeeping falls back to the ID
    expect(read({ ...blocked, blockers: [{ code: 'platform-fee-exceeds', ids: ['p_a'] }] }, { names: new Map() })).toMatchObject({
      blockers: [{ names: ['p_a'] }],
    })
    // amounts in a blocked result are refused, not booked
    const r = j45Result()
    expect(errorsOf(read({ ...r, can_close: false, blockers: [{ code: 'no-participants', ids: [] }] }))).toEqual([
      'result: unknown field "participants"',
      'result: unknown field "totals"',
      'result: unknown field "deal_fees"',
    ])
    expect(errorsOf(read({ ...blocked, blockers: [] }))).toEqual(['result: a result that cannot close must say why (blockers is empty)'])
    expect(errorsOf(read({ ...blocked, blockers: [{ code: 'other', ids: [] }] }))).toEqual(['result.blockers[0].code: not a blocker Goten 0.9 writes'])
    expect(errorsOf(read({ ...blocked, blockers: [{ code: 'no-participants', ids: ['p_z'] }] }))).toEqual([
      'result.blockers[0].ids: must name people in the export',
    ])
    expect(errorsOf(read({ ...blocked, blockers: [{ code: 'no-participants', ids: [1] }] }))).toEqual([
      'result.blockers[0].ids: must name people in the export',
    ])
    expect(errorsOf(read({ ...blocked, blockers: [{ code: 'no-participants' }] }))).toEqual([
      'result.blockers[0].ids: missing',
      'result.blockers[0].ids: must name people in the export',
    ])
    expect(errorsOf(read({ ...blocked, blockers: ['x'] }))).toEqual(['result.blockers[0]: must be an object'])
    expect(errorsOf(read({ ...blocked, blockers: 'x' }))).toEqual(['result.blockers: must be a list'])
    expect(errorsOf(read({ ...j45Result(), blockers: [{ code: 'no-participants', ids: [] }] }))).toEqual(['result: a result that can close has no blockers'])
  })

  it('TC-IO-08 check 4: the same people in the same order', () => {
    const r = j45Result()
    r.participants.reverse()
    expect(errorsOf(read(r))).toEqual(['result.participants[0]: expected "p_a" here', 'result.participants[1]: expected "p_b" here'])
    const short = j45Result()
    short.participants.pop()
    expect(errorsOf(read(short))).toEqual(['result.participants: must list every person in the export, in the same order'])
    expect(errorsOf(read({ ...j45Result(), participants: 'x' }))).toEqual(['result.participants: must list every person in the export, in the same order'])
    const odd = j45Result()
    odd.participants[0] = 'x'
    expect(errorsOf(read(odd))).toEqual(['result.participants[0]: expected "p_a" here'])
    const al = j45Result()
    al.participants[0].allocated = 'yes'
    expect(errorsOf(read(al))).toEqual(['result.participants[0].allocated: true or false'])
  })

  it('TC-IO-08 check 4: each identity per person; a broken one is refused, never repaired', () => {
    const a = j45Result()
    a.participants[0].refund = '1'
    expect(errorsOf(read(a))).toEqual(['result.participants[0]: allocation_amount must equal target + own_fee + refund'])
    const b = j45Result()
    b.participants[0].invested = '9750001'
    b.participants[0].micro_shares = '97500010000'
    b.totals.invested = '19110001'
    b.totals.wire = '19110001'
    expect(errorsOf(read(b))).toEqual(['result.participants[0]: invested must equal target − platform_fee_share'])
    const c = j45Result()
    c.participants[0].exclusion = 'below-minimum'
    expect(errorsOf(read(c))).toEqual(['result.participants[0].exclusion: must be null for someone allocated'])
    const z = j45Result()
    Object.assign(z.participants[0], { target: '0', own_fee: '0', platform_fee_share: '0', invested: '0', refund: '10400000', micro_shares: '0' })
    expect(errorsOf(read(z))).toContain('result.participants[0]: someone allocated must have an amount invested above 0')
    const s = j45Result()
    Object.assign(s.participants[0], { platform_fee_share: '10000000', invested: '0', micro_shares: '0' })
    expect(errorsOf(read(s))).toContain('result.participants[0]: someone allocated must have an amount invested above 0')
  })

  it('TC-IO-08 check 4: the own fee follows the person’s terms (on top, taken from the payment, fixed, none)', () => {
    const r = j45Result()
    r.participants[1].own_fee = '384000'
    r.participants[1].refund = '16000'
    r.totals.investor_fees = '784000'
    r.totals.refunds = '16000'
    expect(errorsOf(read(r))).toEqual(["result.participants[1].own_fee: does not match this person's own fee terms on their target"])
    expect(ownFeeOn(9_600_000n, { kind: 'percent', bps: 400, mode: 'deducted' })).toBe(400_000n)
    expect(ownFeeOn(10_000_000n, { kind: 'percent', bps: 400, mode: 'on_top' })).toBe(400_000n)
    expect(ownFeeOn(12_345n, { kind: 'percent', bps: 400, mode: 'on_top' })).toBe(494n) // 493.8 half up
    expect(ownFeeOn(12_345n, { kind: 'percent', bps: 400, mode: 'deducted' })).toBe(514n) // 514.375
    // exactly half a penny goes up, both ways of charging (not to the even penny)
    expect(ownFeeOn(150n, { kind: 'percent', bps: 100, mode: 'on_top' })).toBe(2n) // 1.5
    expect(ownFeeOn(250n, { kind: 'percent', bps: 100, mode: 'on_top' })).toBe(3n) // 2.5
    expect(ownFeeOn(2n, { kind: 'percent', bps: 2000, mode: 'deducted' })).toBe(1n) // 0.5
    expect(ownFeeOn(10n, { kind: 'percent', bps: 2000, mode: 'deducted' })).toBe(3n) // 2.5
    expect(ownFeeOn(1n, { kind: 'fixed', minor: 25_000n, mode: 'on_top' })).toBe(25_000n)
    expect(ownFeeOn(1_000n, { kind: 'none' })).toBe(0n)
  })

  it('TC-IO-08 check 4: shares only for equity, equal to invested ÷ price', () => {
    const r = j45Result()
    r.participants[0].micro_shares = '97500000001'
    expect(errorsOf(read(r))).toEqual(['result.participants[0].micro_shares: does not match invested ÷ share price'])
    const m = j45Result()
    delete m.participants[0].micro_shares
    expect(errorsOf(read(m))).toEqual([
      'result.participants[0].micro_shares: missing',
      'result.participants[0].micro_shares: must be a whole number written as text, such as "100"',
    ])
    expect(microSharesOf(975_000n, 1_250_000n)).toBe(7_800_000_000n)
    expect(microSharesOf(1n, 3_000_000n)).toBe(3_333n)
    const conv = { ...j45Request.projection, instrument: 'convertible' }
    delete conv.share_price_micros
    const c: Record<string, any> = { ...j45Result(), projection_hash: projectionHash(conv) }
    expect(errorsOf(read(c, { current: conv }))).toEqual([
      'result.participants[0]: unknown field "micro_shares"',
      'result.participants[1]: unknown field "micro_shares"',
    ])
    c.participants.forEach((p: Record<string, unknown>) => delete p.micro_shares)
    expect(read(c, { current: conv })).toMatchObject({ ok: true, canClose: true, lines: [{ microShares: null }, { microShares: null }] })
  })

  it('TC-IO-08 check 4: people outside the allocation are "not-in-allocation"; someone Goten left out gets back what was sent in', () => {
    const pj = projectionOf(deal({ platformFee: null }), [
      person({ participation: 'p_a', joinSeq: 1 }),
      person({ participation: 'p_w', joinSeq: 2, outcome: 'withdrawn', allocates: false }),
      person({ participation: 'p_s', joinSeq: 3, held: 0n }),
    ])
    const base = () => ({
      format: 'goten.allocation-result/1',
      handoff_id: 'ho_1',
      engine: ENGINE,
      projection_hash: projectionHash(pj),
      can_close: true,
      blockers: [],
      participants: [
        {
          id: 'p_a',
          allocated: true,
          exclusion: null,
          target: '1000000',
          own_fee: '0',
          platform_fee_share: '0',
          invested: '1000000',
          refund: '0',
          micro_shares: '10000000000',
        },
        { id: 'p_w', allocated: false, exclusion: 'not-in-allocation' },
        { id: 'p_s', allocated: false, exclusion: 'no-funds', refund: '0' },
      ] as Array<Record<string, unknown>>,
      totals: { received: '1000000', invested: '1000000', investor_fees: '0', refunds: '0', company_fees: '0', lead_invoice: '0', wire: '1000000' } as Record<
        string,
        string
      >,
      deal_fees: [] as unknown[],
    })
    const sent: SentHandoff = { handoffId: 'ho_1', engine: ENGINE, current: pj, names: new Map() }
    const ok = readResult(JSON.stringify(base()), sent)
    expect(ok).toMatchObject({ ok: true, canClose: true, totals: { platformFee: null } })
    if (!ok.ok || !ok.canClose) throw new Error()
    expect(ok.lines[1]).toEqual({
      id: 'p_w',
      allocated: false,
      exclusion: 'not-in-allocation',
      target: 0n,
      ownFee: 0n,
      share: 0n,
      invested: 0n,
      refund: 0n,
      microShares: null,
      cashUsed: 0n,
    })
    expect(ok.lines[2]).toMatchObject({ allocated: false, exclusion: 'no-funds', refund: 0n, cashUsed: 0n })
    const w = base()
    w.participants[1] = { id: 'p_w', allocated: false, exclusion: 'no-funds' }
    expect(errorsOf(readResult(JSON.stringify(w), sent))).toEqual(['result.participants[1]: someone outside the allocation must be "not-in-allocation"'])
    const w2 = base()
    w2.participants[1] = { id: 'p_w', allocated: true, exclusion: 'not-in-allocation' }
    expect(errorsOf(readResult(JSON.stringify(w2), sent))).toEqual(['result.participants[1]: someone outside the allocation must be "not-in-allocation"'])
    const w3 = base()
    w3.participants[1] = { id: 'p_w', allocated: false, exclusion: 'not-in-allocation', refund: '0' }
    expect(errorsOf(readResult(JSON.stringify(w3), sent))).toEqual(['result.participants[1]: unknown field "refund"'])
    const s = base()
    s.participants[2] = { id: 'p_s', allocated: false, exclusion: 'left-out', refund: '0' }
    expect(errorsOf(readResult(JSON.stringify(s), sent))).toEqual(['result.participants[2].exclusion: not a reason Goten 0.9 writes for this person'])
    const s2 = base()
    s2.participants[2] = { id: 'p_s', allocated: false, exclusion: 'no-funds', refund: '1' }
    s2.totals.refunds = '1'
    s2.totals.received = '1000000'
    expect(errorsOf(readResult(JSON.stringify(s2), sent))).toEqual(['result.participants[2].refund: must be the whole amount sent in (allocation_amount)'])
    for (const code of ['fees-exceed-receipt', 'below-minimum', 'zero-investment']) {
      const x = base()
      x.participants[2] = { id: 'p_s', allocated: false, exclusion: code, refund: '0' }
      expect(readResult(JSON.stringify(x), sent).ok, code).toBe(true)
    }
    // a person Goten excluded refunds the whole allocation_amount, and the totals count it
    const pj2 = projectionOf(deal({ platformFee: null }), [
      person({ participation: 'p_a', joinSeq: 1 }),
      person({ participation: 'p_s', joinSeq: 2, held: 300_000n }),
    ])
    const x: ReturnType<typeof base> = { ...base(), projection_hash: projectionHash(pj2) }
    x.participants = [x.participants[0]!, { id: 'p_s', allocated: false, exclusion: 'below-minimum', refund: '300000' }]
    x.totals = { ...x.totals, received: '1300000', refunds: '300000' }
    expect(readResult(JSON.stringify(x), { ...sent, current: pj2 })).toMatchObject({ ok: true, lines: [{}, { refund: 300_000n, cashUsed: 0n }] })
  })

  it('TC-IO-08 check 4: totals add up, with the platform fee where the payer says', () => {
    const t = (o: Record<string, string>) => ({ ...j45Result(), totals: { ...j45Result().totals, ...o } })
    expect(errorsOf(read(t({ received: '20400001' })))).toEqual([
      'result.totals.received: must be the sum of allocation_amount of the people in the allocation',
    ])
    expect(errorsOf(read(t({ invested: '1', wire: '1' })))).toEqual(['result.totals.invested: must be the sum of invested'])
    expect(errorsOf(read(t({ investor_fees: '1' })))).toEqual(['result.totals.investor_fees: must be the sum of own_fee'])
    expect(errorsOf(read(t({ refunds: '1' })))).toEqual(['result.totals.refunds: must be the sum of refund'])
    expect(errorsOf(read(t({ company_fees: '1', wire: '19109999' })))).toEqual([
      'result.totals.company_fees: must be the platform fee when the company pays, else 0',
    ])
    expect(errorsOf(read(t({ lead_invoice: '1' })))).toEqual(['result.totals.lead_invoice: must be the platform fee when the lead pays, else 0'])
    expect(errorsOf(read(t({ wire: '1' })))).toEqual(['result.totals.wire: must be invested − company_fees'])
    expect(errorsOf(read(t({ platform_fee_payer: 'lead' })))).toEqual(['result.totals.platform_fee_payer: must be who pays in the export'])
    expect(errorsOf(read(t({ platform_fee: 'x' })))).toEqual(['result.totals.platform_fee: must be a whole number written as text, such as "100"'])
    expect(errorsOf(read({ ...j45Result(), totals: 'x' }))).toEqual(['result.totals: must be an object'])
    expect(errorsOf(read({ ...j45Result(), deal_fees: [{ id: 'x', amount: '1' }] }))).toEqual([
      'result.deal_fees: the export had no deal fees, so this must be []',
    ])
    expect(errorsOf(read({ ...j45Result(), deal_fees: {} }))).toEqual(['result.deal_fees: the export had no deal fees, so this must be []'])
    const r = j45Result()
    delete r.totals.platform_fee_payer
    expect(errorsOf(read(r))).toEqual(['result.totals.platform_fee_payer: missing', 'result.totals.platform_fee_payer: must be who pays in the export'])
  })

  it('TC-IO-08 / TC-FEE-14 check 4: the platform fee and each share must agree with Bulma’s fee rules (C-FEE-2, C-FEE-3)', () => {
    // the shares swapped: every identity still holds, but the split is not by T
    const r = j45Result()
    Object.assign(r.participants[0], { platform_fee_share: '240000', invested: '9760000', micro_shares: '97600000000' })
    Object.assign(r.participants[1], { platform_fee_share: '250000', invested: '9350000', micro_shares: '93500000000' })
    expect(errorsOf(read(r))).toEqual([
      "result.participants: Investor A's platform fee share should be 250000",
      "result.participants: Investor B's platform fee share should be 240000",
    ])
    // a fee one penny off, the shares and totals made consistent with it
    const f = j45Result()
    Object.assign(f.participants[1], { platform_fee_share: '240001', invested: '9359999', micro_shares: '93599990000' })
    Object.assign(f.totals, { platform_fee: '490001', invested: '19109999', wire: '19109999' })
    expect(errorsOf(read(f))).toEqual([
      "result.totals.platform_fee: Bulma's fee rules give 490000 on a base of 19600000",
      "result.participants: Investor B's platform fee share should be 240000",
    ])
    // a maximum that binds: Bulma caps the fee at it
    const capped = { ...j45Request.projection, platform_fee: { rate_bps: '250', minimum: '0', maximum: '300000', payer: 'investors' } }
    expect(errorsOf(read({ ...j45Result(), projection_hash: projectionHash(capped) }, { current: capped }))).toContain(
      "result.totals.platform_fee: Bulma's fee rules give 300000 on a base of 19600000",
    )
    // Goten says it can close, Bulma's rules block (a minimum fee above B)
    const big = { ...j45Request.projection, platform_fee: { rate_bps: '250', minimum: '30000000', payer: 'investors' } }
    expect(errorsOf(read({ ...j45Result(), projection_hash: projectionHash(big) }, { current: big }))).toContain(
      "Goten says the deal can close, but by Bulma's fee rules it cannot (the platform fee share would take all of the target of: Investor A, Investor B): do not use this result.",
    )
  })

  it('TC-FEE-15 Goten says it can close but one share reaches its target: refused, naming the person; the company paying too much too', () => {
    // a minimum of £196,000 on £196,000: each share is the whole target
    const all = { ...j45Request.projection, platform_fee: { rate_bps: '250', minimum: '19600000', payer: 'investors' } }
    expect(errorsOf(read({ ...j45Result(), projection_hash: projectionHash(all) }, { current: all }))).toContain(
      "Goten says the deal can close, but by Bulma's fee rules it cannot (the platform fee share would take all of the target of: Investor A, Investor B): do not use this result.",
    )
    const company = { ...j45Request.projection, platform_fee: { rate_bps: '250', minimum: '30000000', payer: 'company' } }
    const paid = j45Result()
    paid.totals.platform_fee_payer = 'company'
    expect(errorsOf(read({ ...paid, projection_hash: projectionHash(company) }, { current: company }))).toContain(
      "Goten says the deal can close, but by Bulma's fee rules it cannot (the platform fee the company pays is above what is invested): do not use this result.",
    )
  })

  it('TC-IO-08 Σ target over the cap is refused (C-FEE-2: already scaled back); at the cap it passes', () => {
    // the vector's targets add up to £196,000
    const at = { ...j45Request.projection, cap: '19600000' }
    expect(read({ ...j45Result(), projection_hash: projectionHash(at) }, { current: at })).toMatchObject({ ok: true, canClose: true })
    const under = { ...j45Request.projection, cap: '19599999' }
    expect(errorsOf(read({ ...j45Result(), projection_hash: projectionHash(under) }, { current: under }))).toEqual([
      'result.participants: the targets add up to 19600000, above the SPV allocation of 19599999: recalculate in Goten and import again',
    ])
  })

  it('TC-IO-08 the lead or the company pays: no shares, the fee on the lead invoice or taken from the wire', () => {
    for (const payer of ['lead', 'company'] as const) {
      const pj = { ...j45Request.projection, platform_fee: { rate_bps: '250', minimum: '400000', payer } }
      const r = j45Result()
      r.projection_hash = projectionHash(pj)
      Object.assign(r.participants[0], { platform_fee_share: '0', invested: '10000000', micro_shares: '100000000000' })
      Object.assign(r.participants[1], { platform_fee_share: '0', invested: '9600000', micro_shares: '96000000000' })
      const company = payer === 'company' ? '490000' : '0'
      Object.assign(r.totals, {
        invested: '19600000',
        platform_fee_payer: payer,
        company_fees: company,
        lead_invoice: payer === 'lead' ? '490000' : '0',
        wire: String(19_600_000n - BigInt(company)),
      })
      expect(read(r, { current: pj }), payer).toMatchObject({ ok: true, canClose: true, totals: { platformFee: 490_000n } })
      const wrong = structuredClone(r)
      Object.assign(wrong.participants[0], { platform_fee_share: '250000', invested: '9750000', micro_shares: '97500000000' })
      Object.assign(wrong.totals, { invested: '19350000', wire: String(19_350_000n - BigInt(company)) })
      expect(errorsOf(read(wrong, { current: pj })), payer).toEqual(["result.participants: Investor A's platform fee share should be 0"])
    }
    // no platform fee in the export: none in the result
    const none = { ...j45Request.projection }
    delete none.platform_fee
    const r = j45Result()
    r.projection_hash = projectionHash(none)
    expect(errorsOf(read(r, { current: none }))).toEqual(['result.totals: unknown field "platform_fee"', 'result.totals: unknown field "platform_fee_payer"'])
  })
})

describe('TC-CLS-04 export, import, and the read-back is only a proposal', () => {
  it('TC-CLS-04 a request Bulma wrote, its result read back: figures for the lead to confirm, nothing else', () => {
    const people = [
      person({ participation: 'p_a', joinSeq: 1, fee: onTop4, due: 1_040_000n, held: 1_040_000n }),
      person({ participation: 'p_w', joinSeq: 2, outcome: 'withdrawn', allocates: false }),
    ]
    const b = buildRequest({ handoffId: 'ho_x', dealId: 'deal-1', deal: deal({ platformFee: null, capMinor: null }), people })
    if (!b.ok) throw new Error()
    const result = {
      format: 'goten.allocation-result/1',
      handoff_id: 'ho_x',
      engine: ENGINE,
      projection_hash: b.hash,
      can_close: true,
      blockers: [],
      participants: [
        {
          id: 'p_a',
          allocated: true,
          exclusion: null,
          target: '1000000',
          own_fee: '40000',
          platform_fee_share: '0',
          invested: '1000000',
          refund: '0',
          micro_shares: '10000000000',
        },
        { id: 'p_w', allocated: false, exclusion: 'not-in-allocation' },
      ],
      totals: { received: '1040000', invested: '1000000', investor_fees: '40000', refunds: '0', company_fees: '0', lead_invoice: '0', wire: '1000000' },
      deal_fees: [],
    }
    const text = JSON.stringify(result, null, 2)
    const sent: SentHandoff = { handoffId: 'ho_x', engine: ENGINE, current: JSON.parse(b.text).projection, names: new Map() }
    const r = readResult(text, sent)
    expect(r).toMatchObject({ ok: true, canClose: true, lines: [{ cashUsed: 1_040_000n }, { cashUsed: 0n }] })
    expect(readResult(text, sent)).toEqual(r)
  })
})

// ---------------------------------------------------------------- final fees

describe('TC-FEE-13..16 the final platform fee at close', () => {
  const flat = (fee: bigint): FeeConfig => ({ rate_bps: 0, min_minor: fee, max_minor: fee, surcharge_threshold_minor: 0n, surcharge_bps: 0 })
  it('TC-FEE-13 three equal T, a fee that does not divide: the extra pennies go to whoever joined first; the shares add up to the fee', () => {
    const r = finalPlatformFee(flat(10n), 'investors', [
      { id: 'a', target: 1_000n },
      { id: 'b', target: 1_000n },
      { id: 'c', target: 1_000n },
    ])
    expect(r).toEqual({ blocked: null, base: 3_000n, fee: 10n, shares: [4n, 3n, 3n] })
    expect(
      finalPlatformFee(flat(11n), 'investors', [
        { id: 'a', target: 1_000n },
        { id: 'b', target: 1_000n },
        { id: 'c', target: 1_000n },
      ]),
    ).toMatchObject({ shares: [4n, 4n, 3n] })
    expect(largestRemainder(10n, [1n, 1n, 1n])).toEqual([4n, 3n, 3n])
    expect(largestRemainder(10n, [1n, 2n, 1n])).toEqual([3n, 5n, 2n])
    expect(largestRemainder(7n, [5n, 0n, 2n])).toEqual([5n, 0n, 2n])
    expect(largestRemainder(0n, [5n])).toEqual([0n])
    expect(() => largestRemainder(1n, [0n])).toThrow()
    expect(() => largestRemainder(-1n, [1n])).toThrow()
    expect(() => largestRemainder(1n, [-1n, 2n])).toThrow()
  })

  it('TC-FEE-14 mixed links: T £100,000 and £96,000, fee £4,900 → S £2,500 and £2,400; I £97,500 and £93,600', () => {
    const r = finalPlatformFee(CONFIG, 'investors', [
      { id: 'a', target: 10_000_000n },
      { id: 'b', target: 9_600_000n },
    ])
    expect(r).toEqual({ blocked: null, base: 19_600_000n, fee: 490_000n, shares: [250_000n, 240_000n] })
  })

  it('TC-FEE-15 a fee above B, or any S ≥ T, blocks with the names; B = 0 cannot close and divides by nothing', () => {
    expect(
      finalPlatformFee(CONFIG, 'investors', [
        { id: 'a', target: 100_000n },
        { id: 'b', target: 200_000n },
      ]),
    ).toEqual({ blocked: 'platform-fee-exceeds', ids: ['a', 'b'] })
    expect(
      finalPlatformFee(CONFIG, 'investors', [
        { id: 'a', target: 1n },
        { id: 'b', target: 400_000n },
      ]),
    ).toEqual({ blocked: 'platform-fee-exceeds', ids: ['a'] })
    expect(finalPlatformFee(CONFIG, 'investors', [{ id: 'a', target: 400_000n }])).toEqual({ blocked: 'platform-fee-exceeds', ids: ['a'] })
    expect(finalPlatformFee(CONFIG, 'investors', [{ id: 'a', target: 400_001n }])).toEqual({ blocked: null, base: 400_001n, fee: 400_000n, shares: [400_000n] })
    expect(finalPlatformFee(CONFIG, 'investors', [])).toEqual({ blocked: 'no-participants', ids: [] })
    expect(finalPlatformFee(CONFIG, 'lead', [])).toEqual({ blocked: 'no-participants', ids: [] })
    expect(() => finalPlatformFee(CONFIG, 'investors', [{ id: 'a', target: 0n }])).toThrow()
    // the company: its fee comes off the wire, blocked only when above what is invested; the lead is invoiced, never blocked
    expect(finalPlatformFee(CONFIG, 'company', [{ id: 'a', target: 300_000n }])).toEqual({ blocked: 'company-fees-exceed', ids: [] })
    expect(finalPlatformFee(CONFIG, 'company', [{ id: 'a', target: 400_000n }])).toEqual({ blocked: null, base: 400_000n, fee: 400_000n, shares: [0n] })
    expect(finalPlatformFee(CONFIG, 'lead', [{ id: 'a', target: 1n }])).toEqual({ blocked: null, base: 1n, fee: 400_000n, shares: [0n] })
    expect(finalPlatformFee(null, 'investors', [{ id: 'a', target: 5n }])).toEqual({ blocked: null, base: 5n, fee: 0n, shares: [0n] })
  })

  it('TC-FEE-16 over-subscription: cap £100,000, £200,000 received → B £100,000, fee £4,000', () => {
    const scaled = scaleBack([{ id: 'a', invest: 20_000_000n }], 10_000_000n)!
    const r = finalPlatformFee(CONFIG, 'investors', [{ id: 'a', target: scaled.scaled.get('a')! }])
    expect(r).toEqual({ blocked: null, base: 10_000_000n, fee: 400_000n, shares: [400_000n] })
  })
})

describe('TC-FEE-20 refunds after the confirmed figures (lib)', () => {
  const ledger = (received: bigint): Ledger => ({ receipts: [{ id: 'r', amount: received, released: 0n, reversed: false }], refunds: [] })
  it('TC-FEE-20 C £1,000.01 at 4% on top, D £1,040.02: Goten invests £1,000.01, fee £40.00, £0.01 back; only from settled', () => {
    const pj = projectionOf(deal({ platformFee: null, capMinor: null }), [person({ commitment: 100_001n, due: 104_002n, held: 104_002n, fee: onTop4 })])
    const result = {
      format: 'goten.allocation-result/1',
      handoff_id: 'ho_1',
      engine: ENGINE,
      projection_hash: projectionHash(pj),
      can_close: true,
      blockers: [],
      participants: [
        {
          id: 'p_a',
          allocated: true,
          exclusion: null,
          target: '100001',
          own_fee: '4000',
          platform_fee_share: '0',
          invested: '100001',
          refund: '1',
          micro_shares: '1000010000',
        },
      ],
      totals: { received: '104002', invested: '100001', investor_fees: '4000', refunds: '1', company_fees: '0', lead_invoice: '0', wire: '100001' },
      deal_fees: [],
    }
    const r = readResult(JSON.stringify(result), { handoffId: 'ho_1', engine: ENGINE, current: pj, names: new Map() })
    if (!r.ok || !r.canClose) throw new Error(JSON.stringify(r))
    const used = r.lines[0]!.cashUsed
    expect(used).toBe(104_001n)
    const p = { outcome: 'active' as const, due: 104_002n }
    expect(refundCap(ledger(104_002n), p)).toBe(0n)
    expect(refundCap(ledger(104_002n), p, { confirmed: true, settled: true, allocatedCash: used })).toBe(1n)
  })

  it('TC-FEE-20 N £11,000, D £10,000, allocated £5,000: before settled at most £1,000 back, from settled £6,000', () => {
    const line = { target: 500_000n, ownFee: 0n }
    const used = line.target + line.ownFee
    const p = { outcome: 'active' as const, due: 1_000_000n }
    expect(refundCap(ledger(1_100_000n), p)).toBe(100_000n)
    expect(figures(ledger(1_100_000n), p, { confirmed: true, settled: true, allocatedCash: used }).refundDue).toBe(600_000n)
    // confirmed, not yet settled: £6,000 is owed and shown, but an approval may take only the £1,000 above D
    const confirmed = { confirmed: true, settled: false, allocatedCash: used }
    expect(figures(ledger(1_100_000n), p, confirmed)).toMatchObject({ refundDue: 600_000n, refundCap: 100_000n })
    expect(applyMoney(ledger(1_100_000n), { kind: 'approve_refund', id: 'f', amount: 100_001n }, p, confirmed)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/Until the deal is settled/),
    })
    expect(applyMoney(ledger(1_100_000n), { kind: 'approve_refund', id: 'f', amount: 100_000n }, p, confirmed).ok).toBe(true)
    expect(applyMoney(ledger(1_100_000n), { kind: 'approve_refund', id: 'f', amount: 600_000n }, p, { ...confirmed, settled: true }).ok).toBe(true)
    // more than is owed is refused with the plain reason, settled or not
    expect(applyMoney(ledger(1_100_000n), { kind: 'approve_refund', id: 'f', amount: 600_001n }, p, { ...confirmed, settled: true })).toMatchObject({
      reason: 'The refund is more than the amount due back.',
    })
    // a person excluded or ended is owed everything and may be refunded at once
    expect(figures(ledger(1_100_000n), { outcome: 'excluded_at_close', due: 1_000_000n }, { ...confirmed, allocatedCash: 0n })).toMatchObject({
      refundDue: 1_100_000n,
      refundCap: 1_100_000n,
    })
    // the needs-check overlay: nothing owed is shown and nothing may be approved
    const bounced: Ledger = { receipts: [], refunds: [{ id: 'x', state: 'recorded', approved: 1n, actual: 5n, occupied: 0n }] }
    expect(figures(bounced, p, confirmed)).toMatchObject({ refundDue: null, refundCap: 0n })
  })
})

// ---------------------------------------------------------------- decision K: Goten's own engine

describe('TC-IO-07 decision K: Goten’s engine package', () => {
  it('TC-IO-07 the engine package is the one Goten packed (SHA-256), at the rules version Bulma sends', () => {
    const sums = readFileSync(new URL('../../vendor/goten/SHA256SUMS', import.meta.url), 'utf8').trim()
    expect(sums).toBe(`${ENGINE_PACKAGE_SHA256}  vegeta-deal-calc-0.9.0.tgz`)
    const tgz = readFileSync(new URL('../../vendor/goten/vegeta-deal-calc-0.9.0.tgz', import.meta.url))
    expect(createHash('sha256').update(tgz).digest('hex')).toBe(ENGINE_PACKAGE_SHA256)
    const installed = JSON.parse(readFileSync(new URL('../../node_modules/@vegeta/deal-calc/package.json', import.meta.url), 'utf8'))
    expect(installed.version).toBe('0.9.0')
    expect(ENGINE).toBe('goten-rules/0.9')
  })

  // Cap £100,000, minimum £16,800, platform fee 2.5% paid by investors; four kinds of terms. D (£15,000) is under the minimum.
  // A, B, C come to more than the cap, so Goten scales back; C's scaled T is under £16,800 but its commitment basis (T + its
  // £250 fixed fee taken from the payment) is not (R31 (1)), so C stays in.
  const kFee: FeeConfig = { rate_bps: 250, min_minor: 0n, max_minor: 100_000_000n, surcharge_threshold_minor: 0n, surcharge_bps: 0 }
  const kDeal = (o: Partial<ProjectionDeal> = {}) =>
    deal({ capMinor: 10_000_000n, minimumMinor: 1_680_000n, sharePriceMicros: 1_000_000n, platformFee: kFee, payer: 'investors', ...o })
  const kPeople = (cMinor = 2_000_000n) => [
    person({ participation: 'p_a', joinSeq: 1, fee: { kind: 'percent', bps: 200, mode: 'on_top' }, commitment: 6_000_000n, due: 6_120_000n, held: 6_120_000n, name: 'A' }),
    person({ participation: 'p_b', joinSeq: 2, fee: { kind: 'percent', bps: 200, mode: 'deducted' }, commitment: 4_000_000n, due: 4_000_000n, held: 4_000_000n, name: 'B' }),
    person({ participation: 'p_c', joinSeq: 3, fee: { kind: 'fixed', minor: 25_000n, mode: 'deducted' }, commitment: cMinor, due: cMinor, held: cMinor, name: 'C' }),
    person({ participation: 'p_d', joinSeq: 4, fee: { kind: 'none' }, commitment: 1_500_000n, due: 1_500_000n, held: 1_500_000n, name: 'D' }),
  ]
  const roundTrip = async (people: ProjectionPerson[]) => {
    const b = buildRequest({ handoffId: 'ho_K1', dealId: 'deal-k', deal: kDeal(), people })
    if (!b.ok) throw new Error(b.errors.join(' '))
    const sent: SentHandoff = { handoffId: 'ho_K1', engine: ENGINE, current: b.projection, names: new Map(people.map((p) => [p.participation, p.name])) }
    return readResult(await realGoten(b.text), sent)
  }

  it('TC-IO-04 / TC-CLS-04 a request Bulma writes goes through Goten’s engine and its result is accepted: mixed fee modes, scale-back, R31 minimum', async () => {
    const r = await roundTrip(kPeople())
    if (!r.ok || !r.canClose) throw new Error(JSON.stringify(r, (_, v) => (typeof v === 'bigint' ? String(v) : v)))
    expect(r.lines.map((l) => [l.id, l.allocated, l.exclusion, l.target, l.ownFee, l.share, l.invested, l.refund])).toEqual([
      ['p_a', true, null, 5_044_136n, 100_883n, 126_103n, 4_918_033n, 974_981n],
      ['p_b', true, null, 3_295_502n, 67_255n, 82_388n, 3_213_114n, 637_243n],
      ['p_c', true, null, 1_660_362n, 25_000n, 41_509n, 1_618_853n, 314_638n],
      ['p_d', false, 'below-minimum', 0n, 0n, 0n, 0n, 1_500_000n],
    ])
    // the cap holds; C's T is under the minimum, its commitment basis is not
    expect(r.lines.reduce((a, l) => a + l.target, 0n)).toBe(10_000_000n)
    expect(r.lines[2]!.target < 1_680_000n && r.lines[2]!.target + 25_000n >= 1_680_000n).toBe(true)
    // by hand: the fee is 2.5% of £100,000, split by T; A's own fee 2% of T rounded half up; each line adds back to what it paid
    expect(r.totals.platformFee).toBe(250_000n)
    expect(r.lines.slice(0, 3).reduce((a, l) => a + l.share, 0n)).toBe(250_000n)
    expect(r.lines[0]!.ownFee).toBe((5_044_136n * 200n + 5_000n) / 10_000n)
    for (const [n, held] of [6_120_000n, 4_000_000n, 2_000_000n, 1_500_000n].entries()) {
      const l = r.lines[n]!
      expect(l.target + l.ownFee + l.refund, l.id).toBe(held)
    }
  })

  it('TC-IO-04 / TC-CLS-04 when R31’s minimum is missed after the scale-back, Goten blocks and Bulma names who', async () => {
    // C commits £19,500: scaled T plus £250 comes under £16,800
    const r = await roundTrip(kPeople(1_950_000n))
    expect(r).toMatchObject({ ok: true, canClose: false })
    if (!r.ok || r.canClose) throw new Error()
    expect(r.blockers.map((b) => [b.code, b.names])).toEqual([['scale-back-below-minimum', ['C']]])
  })
})
