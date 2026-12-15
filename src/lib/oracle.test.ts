// TS against the independent Python oracle (T6). Random cases from a fixed seed, plus every boundary near a half and a limit.
import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import type { FeePayer } from './estimate.ts'
import { feeConfigErrors, MAX_MINOR, platformFee, type FeeConfig, type LinkFee } from './fees.ts'
import {
  allocationProjection,
  ENGINE,
  finalPlatformFee,
  microSharesOf,
  ownFeeOn,
  projectionHash,
  readResult,
  type ProjectionDeal,
  type ProjectionPerson,
} from './handoff.ts'
import { OUTCOMES } from './participation.ts'
import { reviewStatement, rosterExport, type BankLine, type ReferenceHolder, type RosterPerson } from './statement.ts'

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
}

it('TC-FEE-10 platform fee and config validity match the oracle on 4000 cases', () => {
  const r = rng(20261106)
  const big = () => (BigInt(r()) * BigInt(r())) % 10n ** BigInt(1 + (r() % 15))
  const bps = () => [0, 1, 5, 10, 250, 9999, 10000][r() % 7] ?? r() % 10001
  const cases: Array<Record<string, unknown>> = []
  const local: Array<bigint | boolean> = []
  const wire = (c: FeeConfig) => ({
    rate_bps: c.rate_bps,
    min_minor: String(c.min_minor),
    max_minor: String(c.max_minor),
    surcharge_threshold_minor: String(c.surcharge_threshold_minor),
    surcharge_bps: c.surcharge_bps,
  })
  for (let i = 0; i < 4000; i++) {
    const a = big()
    const b = big()
    const validOne = i % 4 !== 0
    const c: FeeConfig = {
      rate_bps: bps(),
      min_minor: validOne && a > b ? b : a,
      max_minor: validOne && a > b ? a : b,
      surcharge_threshold_minor: big(),
      surcharge_bps: bps(),
    }
    if (feeConfigErrors(c).length === 0) {
      const base = i % 5 === 0 ? c.surcharge_threshold_minor + BigInt(r() % 3) : big()
      cases.push({ id: `f${i}`, op: 'platform_fee', config: wire(c), base_minor: String(base) })
      local.push(platformFee(c, base))
    }
    cases.push({ id: `v${i}`, op: 'validate_fee_config', config: wire(c) })
    local.push(feeConfigErrors(c).length === 0)
  }
  const out = JSON.parse(execFileSync('python3', ['scripts/oracle/oracle.py'], { input: JSON.stringify({ cases }), encoding: 'utf8', maxBuffer: 1 << 28 })) as {
    results: Array<{ id: string; fee_minor?: string; valid?: boolean }>
  }
  expect(out.results.length).toBe(cases.length)
  out.results.forEach((res, i) => {
    expect(res.id).toBe(cases[i]!.id)
    const mine = local[i]
    if (typeof mine === 'boolean') expect(res.valid, res.id).toBe(mine)
    else expect(res.fee_minor, res.id).toBe(String(mine))
  })
  expect(local.filter((x) => x === false).length).toBeGreaterThan(100)
})

it('TC-FEE-21 / TC-FEE-11 / TC-FEE-01 amounts to pay, commitment checks and estimates match the oracle on random cases', async () => {
  const { commitmentRefusal, dueFor, feeConfigErrors: errs } = await import('./fees.ts')
  const { expectedInvestment, leastInvestment } = await import('./estimate.ts')
  type LinkFee = Parameters<typeof dueFor>[1]
  const r = rng(20261110)
  const amt = (digits: number) => (BigInt(r()) * BigInt(r())) % 10n ** BigInt(1 + (r() % digits))
  const pick = <T>(xs: readonly T[]) => xs[r() % xs.length]!
  const wireFee = (f: LinkFee) => (f.kind === 'none' ? f : f.kind === 'percent' ? f : { kind: 'fixed', minor: String(f.minor), mode: f.mode })
  const wire = (c: FeeConfig) => ({
    rate_bps: c.rate_bps,
    min_minor: String(c.min_minor),
    max_minor: String(c.max_minor),
    surcharge_threshold_minor: String(c.surcharge_threshold_minor),
    surcharge_bps: c.surcharge_bps,
  })
  const cases: Array<Record<string, unknown>> = []
  const local: unknown[] = []
  for (let i = 0; i < 4000; i++) {
    const mode = pick(['on_top', 'deducted'] as const)
    const fee: LinkFee = pick([
      { kind: 'none' },
      { kind: 'percent', bps: 1 + (r() % 5000), mode },
      { kind: 'percent', bps: pick([1, 400, 4999, 5000]), mode },
      { kind: 'fixed', minor: 1n + amt(8), mode },
    ] as LinkFee[])
    const c = i % 7 === 0 ? 1n + BigInt(r() % 3) : amt(12)
    const minimum = i % 3 === 0 ? amt(8) : 0n
    cases.push({ id: `k${i}`, op: 'commitment_ok', commitment_minor: String(c), fee: wireFee(fee), minimum_minor: String(minimum) })
    local.push({ ok: commitmentRefusal(c, fee, minimum) === null })
    if (commitmentRefusal(c, fee, 0n) !== null) continue
    const d = dueFor(c, fee)
    cases.push({ id: `d${i}`, op: 'due', commitment_minor: String(c), fee: wireFee(fee) })
    local.push({ due_minor: String(d.due), invest_minor: String(d.invest), lead_fee_minor: String(d.leadFee), rounding_minor: String(d.rounding) })
    let cfg: FeeConfig
    do {
      const a = amt(9)
      const b = amt(9)
      cfg = {
        rate_bps: pick([0, 1, 250, 1000, r() % 10001]),
        min_minor: a < b ? a : b,
        max_minor: a < b ? b : a,
        surcharge_threshold_minor: amt(10),
        surcharge_bps: pick([0, 10, r() % 1001]),
      }
    } while (errs(cfg).length)
    const payer = pick(['investors', 'investors', 'investors', 'lead', 'company'] as const)
    const allocation = amt(11)
    const total = d.invest + (i % 2 ? amt(11) : 0n)
    const stage = pick(['live', 'closing'] as const)
    if (stage === 'live' || total > 0n) {
      const e = expectedInvestment({ config: cfg, payer, allocation, invest: d.invest, totalInvest: total, stage })
      if (!(stage === 'live' && allocation === 0n && total === 0n)) {
        cases.push({
          id: `e${i}`,
          op: 'expected_investment',
          config: wire(cfg),
          payer,
          allocation_minor: String(allocation),
          invest_minor: String(d.invest),
          total_invest_minor: String(total),
          stage,
        })
        local.push({ share_minor: String(e.share), expected_minor: String(e.expected) })
      }
    }
    const minRaise = i % 3 === 0 ? null : amt(11)
    const l = leastInvestment({ config: cfg, payer, allocation, minRaise, invest: d.invest })
    cases.push({
      id: `l${i}`,
      op: 'least_investment',
      config: wire(cfg),
      payer,
      allocation_minor: String(allocation),
      min_raise_minor: minRaise === null ? null : String(minRaise),
      invest_minor: String(d.invest),
    })
    local.push({ least_minor: l === null ? null : String(l) })
  }
  const out = JSON.parse(execFileSync('python3', ['scripts/oracle/oracle.py'], { input: JSON.stringify({ cases }), encoding: 'utf8', maxBuffer: 1 << 28 })) as {
    results: Array<Record<string, unknown>>
  }
  expect(out.results.length).toBe(cases.length)
  out.results.forEach((res, i) => {
    const { id, ...rest } = res
    expect(id).toBe(cases[i]!.id)
    expect(rest, String(id)).toEqual(local[i])
  })
  expect(local.filter((x) => (x as { least_minor?: unknown }).least_minor === null).length).toBeGreaterThan(100)
  expect(local.filter((x) => typeof (x as { least_minor?: unknown }).least_minor === 'string').length).toBeGreaterThan(100)
  expect(local.filter((x) => (x as { ok?: boolean }).ok === false).length).toBeGreaterThan(100)
})

it('TC-FEE-22 / TC-ALO-02 lead fee, scale-back and money sequences match the oracle on random cases', async () => {
  const { applyMoney, EMPTY_LEDGER, figures, leadFeeOn, scaleBack } = await import('./money.ts')
  const { OUTCOMES } = await import('./participation.ts')
  type LinkFee = Parameters<typeof leadFeeOn>[1]
  type MoneyEvent = Parameters<typeof applyMoney>[1]
  const r = rng(20261111)
  const amt = (digits: number) => (BigInt(r()) * BigInt(r())) % 10n ** BigInt(1 + (r() % digits))
  const pick = <T>(xs: readonly T[]) => xs[r() % xs.length]!
  const wireFee = (f: LinkFee) => (f.kind === 'fixed' ? { kind: 'fixed', minor: String(f.minor), mode: f.mode } : f)
  const cases: Array<Record<string, unknown>> = []
  const local: unknown[] = []

  for (let i = 0; i < 3000; i++) {
    const mode = pick(['on_top', 'deducted'] as const)
    const fee: LinkFee = pick([
      { kind: 'none' },
      { kind: 'percent', bps: 1 + (r() % 5000), mode },
      { kind: 'percent', bps: pick([1, 400, 4999, 5000]), mode },
      { kind: 'fixed', minor: 1n + amt(8), mode },
    ] as LinkFee[])
    const e = i % 9 === 0 ? BigInt(r() % 4) : fee.kind === 'fixed' && i % 3 === 0 ? fee.minor + BigInt(r() % 3) - 1n : amt(12)
    if (e < 0n) continue
    cases.push({ id: `lf${i}`, op: 'lead_fee', effective_minor: String(e), fee: wireFee(fee) })
    local.push({ fee_minor: String(leadFeeOn(e, fee)) })
  }

  for (let i = 0; i < 1500; i++) {
    const n = 1 + (r() % 8)
    const same = i % 4 === 0 ? amt(6) : null
    const entries = Array.from({ length: n }, (_, k) => ({ id: `p${k}`, invest: same ?? (i % 5 === 0 ? BigInt(r() % 4) : amt(9)) }))
    const total = entries.reduce((a, x) => a + x.invest, 0n)
    const allocation = i % 6 === 0 ? total : total === 0n ? 0n : (total * BigInt(r() % 1000)) / 1000n
    const s = scaleBack(entries, allocation)
    cases.push({
      id: `sb${i}`,
      op: 'scale_back',
      allocation_minor: String(allocation),
      entries: entries.map((x) => ({ id: x.id, invest_minor: String(x.invest) })),
    })
    local.push(
      s === null
        ? { over_minor: null, scaled: null }
        : { over_minor: String(s.over), scaled: entries.map((x) => ({ id: x.id, invest_minor: String(s.scaled.get(x.id)) })) },
    )
  }

  let accepted = 0
  let refused = 0
  let negative = 0
  for (let i = 0; i < 5000; i++) {
    const outcome = i % 3 === 0 ? 'rejected_kyc' : pick(OUTCOMES)
    const due = 1n + BigInt(r() % 1000)
    const allocated = outcome === 'active' && i % 4 === 0 ? BigInt(r() % Number(due + 1n)) : null
    const p = { outcome, due }
    // R-CLS-04 / C-FEE-4: a valid confirmation before `settled` (cap N − E − H, moves N − allocated − H) and after it
    const settled = allocated !== null && i % 8 === 0
    const s = allocated === null ? undefined : { confirmed: true, settled, allocatedCash: allocated }
    const small = () => BigInt(r() % 600) - (r() % 20 === 0 ? 1n : 0n)
    const receipts: string[] = []
    const refunds: string[] = []
    let nextRefund = 0
    const events: MoneyEvent[] = []
    const wire: Array<Record<string, unknown>> = []
    let ledger = EMPTY_LEDGER
    const steps: unknown[] = []
    const len = 1 + (r() % 24)
    for (let k = 0; k < len; k++) {
      const rc = () => (receipts.length && r() % 15 ? pick(receipts) : `r${r() % 9}`)
      const rf = () => (refunds.length && r() % 15 ? pick(refunds) : `f${r() % 9}`)
      const kind = pick([
        'receive',
        'receive',
        'reverse',
        'restore',
        'move_out',
        'release',
        'release',
        'release',
        'approve_refund',
        'approve_refund',
        'send_refund',
        'send_refund',
        'cancel_refund',
        'record_refund',
        'record_refund',
      ] as const)
      let ev: MoneyEvent
      let w: Record<string, unknown>
      if (kind === 'receive') {
        const id = r() % 10 ? `r${receipts.length}` : rc()
        ev = { kind, id, amount: small() }
        w = { kind, id, amount_minor: String(ev.amount) }
      } else if (kind === 'reverse' || kind === 'restore') {
        const receipt = rc()
        ev = { kind, receipt }
        w = { kind, receipt }
      } else if (kind === 'move_out') {
        ev = { kind, receipt: rc(), amount: small() }
        w = { kind, receipt: ev.receipt, amount_minor: String(ev.amount) }
      } else if (kind === 'release') {
        const basis = pick(['consent given', 'ok', '', '   '])
        ev = { kind, receipt: rc(), amount: small(), basis }
        w = { kind, receipt: ev.receipt, amount_minor: String(ev.amount), basis }
      } else if (kind === 'approve_refund') {
        const id = `f${nextRefund++}`
        ev = { kind, id, amount: small() }
        w = { kind, id, amount_minor: String(ev.amount) }
      } else if (kind === 'send_refund') {
        ev = { kind, refund: rf() }
        w = { kind, refund: ev.refund }
      } else if (kind === 'cancel_refund') {
        const evidence = pick([null, null, 'bank confirmed the recall', ' '])
        ev = evidence === null ? { kind, refund: rf() } : { kind, refund: rf(), recallEvidence: evidence }
        w = { kind, refund: ev.refund, recall_evidence: evidence }
      } else {
        const unapproved = r() % 4 === 0
        const id = `f${nextRefund++}`
        ev = { kind, refund: unapproved ? null : rf(), id, actual: small() }
        w = { kind, refund: ev.refund, id, actual_minor: String(ev.actual) }
      }
      const res = applyMoney(ledger, ev, p, s)
      if (res.ok) {
        ledger = res.ledger
        accepted++
        if (ev.kind === 'receive' && !receipts.includes(ev.id)) receipts.push(ev.id)
        if (ev.kind === 'approve_refund' && !refunds.includes(ev.id)) refunds.push(ev.id)
        if (ev.kind === 'record_refund' && ev.refund === null && !refunds.includes(ev.id)) refunds.push(ev.id)
      } else refused++
      const f = figures(ledger, p, s)
      if (f.needsCheck) negative++
      events.push(ev)
      wire.push(w)
      steps.push({
        accepted: res.ok,
        on_hand_minor: String(f.onHand),
        usable_minor: String(f.usable),
        hold_minor: String(f.hold),
        refund_due_minor: f.refundDue === null ? null : String(f.refundDue),
        needs_check: f.needsCheck,
      })
    }
    cases.push({
      id: `ms${i}`,
      op: 'money_sequence',
      outcome,
      due_minor: String(due),
      allocated_cash_minor: allocated === null ? null : String(allocated),
      settled,
      events: wire,
    })
    local.push({ steps })
  }

  const out = JSON.parse(execFileSync('python3', ['scripts/oracle/oracle.py'], { input: JSON.stringify({ cases }), encoding: 'utf8', maxBuffer: 1 << 28 })) as {
    results: Array<Record<string, unknown>>
  }
  expect(out.results.length).toBe(cases.length)
  out.results.forEach((res, i) => {
    const { id, ...rest } = res
    expect(id).toBe(cases[i]!.id)
    expect(rest, String(id)).toEqual(local[i])
  })
  expect(accepted).toBeGreaterThan(12000)
  expect(refused).toBeGreaterThan(20000)
  expect(negative).toBeGreaterThan(500)
})

it('TC-OPS-06 statement matching (C-REC-1, C-REC-2, R-OPS-07 currencies) matches the oracle on random memos', () => {
  const r = rng(20261111)
  const pick = <T,>(xs: readonly T[]) => xs[r() % xs.length]!
  const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const code = () => Array.from({ length: 6 }, () => ALPHA[r() % ALPHA.length]).join('')
  const SEPS = ['-', ' ', '/', '.', '_', ':', '  ', '\t', ',', '#']
  const ODD = ['É', 'ß', '–', ' ', '9', 'X', 'é', '0']
  const cases: Array<Record<string, unknown>> = []
  const local: Array<{ kind: string; participation: string | null; reason?: string }> = []
  for (let i = 0; i < 4000; i++) {
    const holders: ReferenceHolder[] = Array.from({ length: 1 + (r() % 6) }, (_, k) => ({
      participation: `p${i}-${k}`,
      reference: `${pick(['NW', 'AB', 'QRS', 'ZXYW'])}-${code()}`,
      currency: pick(['GBP', 'GBP', 'GBP', 'EUR']),
      settled: false,
    }))
    // sometimes two holders share a normalised reference written differently, to reach "several"
    if (i % 17 === 0 && holders.length > 1) holders[1]!.reference = holders[0]!.reference.replace('-', ' ').toLowerCase()
    const parts: string[] = []
    for (let n = r() % 4; n > 0; n--) {
      const h = pick(holders)
      const raw = h.reference
      const variant = r() % 8
      const piece =
        variant === 0 ? raw.toLowerCase() : variant === 1 ? raw.replace('-', '') : variant === 2 ? raw + pick(ODD) : variant === 3 ? pick(ODD) + raw : variant === 4 ? raw.split('').join(pick(SEPS)) : variant === 5 ? raw.slice(0, 5) + pick(SEPS) + raw.slice(5) : raw
      parts.push(piece)
    }
    if (r() % 3 === 0) parts.push(pick(['SPV', 'invest', 'ref', 'Ünï', '']))
    const memo = parts.join(pick(SEPS))
    const rowCurrency = pick([null, null, null, '', 'gbp', 'GBP', 'eur', 'USD'])
    const accountCurrency = pick(['GBP', 'GBP', 'EUR'])
    const line: BankLine = { line: 2, transactionId: null, date: '2026-10-06', amountMinor: 100n, payer: '', reference: memo, otherCurrency: rowCurrency && rowCurrency.toUpperCase() !== accountCurrency ? rowCurrency.toUpperCase() : null }
    const row = reviewStatement({ lines: [line], accountCurrency, scope: 's', holders, known: new Map(), receipts: [] }).rows[0]!
    local.push(row.kind === 'match' ? { kind: 'match', participation: row.participation } : { kind: 'unallocated', participation: null, reason: (row as { reason: string }).reason })
    cases.push({
      id: `m${i}`,
      op: 'statement_match',
      account_currency: accountCurrency,
      row_currency: rowCurrency === '' ? null : rowCurrency,
      memo,
      holders: holders.map((h) => ({ participation: h.participation, reference: h.reference, currency: h.currency })),
    })
  }
  const out = JSON.parse(execFileSync('python3', ['scripts/oracle/oracle.py'], { input: JSON.stringify({ cases }), encoding: 'utf8', maxBuffer: 1 << 28 })) as {
    results: Array<{ id: string; kind: string; participation: string | null; reason?: string }>
  }
  expect(out.results.length).toBe(cases.length)
  out.results.forEach((res, i) => expect({ kind: res.kind, participation: res.participation, reason: res.reason }, `${res.id} ${JSON.stringify(cases[i])}`).toEqual({ reason: undefined, ...local[i] }))
  const kinds = (k: string) => local.filter((x) => (x.reason ?? x.kind) === k).length
  for (const k of ['match', 'no_match', 'several', 'currency_column', 'deal_currency']) expect(kinds(k), k).toBeGreaterThan(50)
})

// ---------------------------------------------------------------- D5: the allocation hand-off (decision J, Goten format v1)

const oracleRun = (cases: Array<Record<string, unknown>>) => {
  const out = JSON.parse(execFileSync('python3', ['scripts/oracle/oracle.py'], { input: JSON.stringify({ cases }), encoding: 'utf8', maxBuffer: 1 << 28 })) as {
    results: Array<Record<string, unknown>>
  }
  expect(out.results.length).toBe(cases.length)
  out.results.forEach((res, i) => expect(res.id).toBe(cases[i]!.id))
  return out.results.map(({ id: _id, ...rest }) => rest)
}
const wireLinkFee = (f: LinkFee) => (f.kind === 'fixed' ? { kind: 'fixed', minor: String(f.minor), mode: f.mode } : f)
const wireConfig = (c: FeeConfig | null) =>
  c && {
    rate_bps: c.rate_bps,
    min_minor: String(c.min_minor),
    max_minor: String(c.max_minor),
    surcharge_threshold_minor: String(c.surcharge_threshold_minor),
    surcharge_bps: c.surcharge_bps,
  }

function d5Random(seed: number) {
  const r = rng(seed)
  const pick = <T,>(xs: readonly T[]) => xs[r() % xs.length]!
  const amount = (digits: number) => BigInt(r()) % 10n ** BigInt(1 + (r() % digits))
  const linkFee = (): LinkFee => {
    const mode = pick(['on_top', 'deducted'] as const)
    return pick([
      { kind: 'none' },
      { kind: 'percent', bps: 1 + (r() % 5000), mode },
      { kind: 'percent', bps: pick([1, 400, 2500, 4999, 5000]), mode },
      { kind: 'fixed', minor: amount(6), mode },
      { kind: 'fixed', minor: pick([0n, 1n, 25_000n]), mode },
    ] as LinkFee[])
  }
  const config = (): FeeConfig | null => {
    if (r() % 4 === 0) return null
    const a = amount(7)
    const b = amount(9)
    return {
      rate_bps: pick([0, 1, 250, 500, 9999, 10000, r() % 10001]),
      min_minor: a < b ? a : b,
      max_minor: pick([a < b ? b : a, MAX_MINOR]),
      surcharge_threshold_minor: pick([0n, amount(8), MAX_MINOR]),
      surcharge_bps: pick([0, 10, r() % 10001]),
    }
  }
  return { r, pick, amount, linkFee, config }
}

it('TC-FEE-13 / TC-FEE-14 / TC-FEE-15 / TC-FEE-16 own fee, final platform fee and shares at close (C-FEE-2/3, C-ALL-4/5/6/9b) match the oracle', () => {
  const { r, pick, amount, linkFee, config } = d5Random(20261126)
  const cases: Array<Record<string, unknown>> = []
  const local: Array<Record<string, unknown>> = []
  for (let i = 0; i < 3000; i++) {
    const target = 1n + amount(12)
    const fee = linkFee()
    cases.push({ id: `o${i}`, op: 'own_fee', target_minor: String(target), fee: wireLinkFee(fee) })
    local.push({ fee_minor: String(ownFeeOn(target, fee)) })

    const invested = amount(13)
    const price = 1n + amount(9)
    cases.push({ id: `m${i}`, op: 'micro_shares', invested_minor: String(invested), price_micros: String(price) })
    local.push({ micro_shares: String(microSharesOf(invested, price)) })

    // small targets beside large minimum fees reach every block; equal targets reach the largest-remainder ties
    const c = config()
    const payer = pick(['investors', 'investors', 'lead', 'company'] as const)
    const same = 1n + amount(4)
    const people = Array.from({ length: r() % 7 }, (_, k) => ({ id: `p${k}`, target: i % 5 === 0 ? same : 1n + amount(pick([2, 6, 9])) }))
    cases.push({ id: `f${i}`, op: 'final_platform_fee', config: wireConfig(c), payer, people: people.map((p) => ({ id: p.id, target_minor: String(p.target) })) })
    const got = finalPlatformFee(c, payer, people)
    local.push(got.blocked === null ? { blocked: null, fee_minor: String(got.fee), shares: got.shares.map(String) } : { blocked: got.blocked, ids: got.ids })
  }
  const out = oracleRun(cases)
  out.forEach((res, i) => expect(res, `${cases[i]!.id} ${JSON.stringify(cases[i])}`).toEqual(local[i]))
  const blocks = (b: string | null) => local.filter((x) => 'blocked' in x && x.blocked === b).length
  for (const b of [null, 'no-participants', 'platform-fee-exceeds', 'company-fees-exceed']) expect(blocks(b), String(b)).toBeGreaterThan(30)
})

function randomDeal(g: ReturnType<typeof d5Random>, i: number): { deal: ProjectionDeal; people: ProjectionPerson[] } {
  const { r, pick, amount, linkFee, config } = g
  const odd = (n: number) => r() % n === 0
  const instrument = pick(['equity', 'equity', 'convertible', 'fund_units'] as const)
  const deal: ProjectionDeal = {
    currency: odd(40) ? pick(['JPY', 'gbp', '']) : pick(['GBP', 'EUR', 'USD']),
    instrument,
    sharePriceMicros: odd(40) ? pick([null, 0n]) : 1n + amount(8),
    pricePlaceholder: odd(40),
    capMinor: odd(3) ? null : odd(40) ? 0n : 1n + amount(9),
    minimumMinor: odd(60) ? -1n : pick([0n, amount(6)]),
    platformFee: odd(50) ? { rate_bps: 250, min_minor: 2n, max_minor: 1n, surcharge_threshold_minor: 0n, surcharge_bps: 0 } : config(),
    payer: pick(['investors', 'lead', 'company'] as const),
  }
  const n = i === 0 ? 501 : r() % 7
  const seqs = Array.from({ length: n }, (_, k) => k * 3 + (r() % 3)).sort(() => (r() % 2 ? 1 : -1))
  const people = seqs.map((joinSeq, k): ProjectionPerson => {
    const outcome = odd(3) ? pick(['removed', 'withdrawn', 'withdrawn', 'rejected_kyc', 'excluded_at_close', odd(10) ? 'deal_cancelled' : 'removed'] as const) : 'active'
    const commitment = odd(60) ? 0n : 1n + amount(8)
    const due = odd(60) ? commitment - 1n : commitment + pick([0n, amount(5)])
    const held = odd(40) ? -1n - amount(3) : pick([due, due, 0n, amount(9), due + amount(4), due - (due > 0n ? 1n : 0n)])
    return {
      participation: odd(80) ? pick(['', 'has space', 'x'.repeat(41), 'é']) : pick([`p${i}_${k}`, `!~${k}`, `${'z'.repeat(37)}${String(k).padStart(3, '0')}`]),
      joinSeq,
      outcome,
      referenced: !odd(6),
      allocates: outcome === 'active' ? !odd(25) : odd(2),
      fee: linkFee(),
      carryBps: odd(80) ? pick([10_001, -1]) : pick([0, 2000, 10_000, r() % 10_001]),
      commitment,
      due,
      held,
      scheme: pick(['none', 'seis', 'eis'] as const),
      name: odd(80) ? pick(['', 'n'.repeat(257), 'a\uD800b']) : pick(['Ada Lovelace', 'Zoë', '名字', '😀'.repeat(128), 'tab\there']),
      email: odd(80) ? pick([`${'e'.repeat(316)}@x.io`, 'b\uDC00@x.io']) : pick([null, '', 'ada@example.com']),
    }
  })
  // participation ids are unique in the database: at most one of each odd id per deal
  const seen = new Set<string>()
  for (const [k, p] of people.entries()) {
    if (seen.has(p.participation)) p.participation = `p${i}_${k}`
    seen.add(p.participation)
  }
  return { deal, people }
}
const wireDeal = (d: ProjectionDeal) => ({
  currency: d.currency,
  instrument: d.instrument,
  share_price_micros: d.sharePriceMicros === null ? null : String(d.sharePriceMicros),
  price_placeholder: d.pricePlaceholder,
  cap_minor: d.capMinor === null ? null : String(d.capMinor),
  minimum_minor: String(d.minimumMinor),
  config: wireConfig(d.platformFee),
  payer: d.payer,
})
const wirePerson = (p: ProjectionPerson) => ({
  id: p.participation,
  join_seq: p.joinSeq,
  outcome: p.outcome,
  referenced: p.referenced,
  allocates: p.allocates,
  fee: wireLinkFee(p.fee),
  carry_bps: p.carryBps,
  commitment_minor: String(p.commitment),
  due_minor: String(p.due),
  held_minor: String(p.held),
  scheme: p.scheme,
  name: p.name,
  email: p.email,
})

it('TC-IO-04 / TC-IO-09 the allocation projection, its refusals and its hash match the oracle', () => {
  const g = d5Random(20261127)
  const cases: Array<Record<string, unknown>> = []
  const local: Array<Record<string, unknown>> = []
  for (let i = 0; i < 1500; i++) {
    const { deal, people } = randomDeal(g, i)
    cases.push({ id: `j${i}`, op: 'projection', deal: wireDeal(deal), people: people.map(wirePerson) })
    const p = allocationProjection(deal, people)
    local.push(p.projection ? { ok: true, projection: p.projection, bookkeeping: p.bookkeeping, projection_hash: projectionHash(p.projection) } : { ok: false })
  }
  const out = oracleRun(cases)
  out.forEach((res, i) => expect(res, `${cases[i]!.id} ${JSON.stringify(cases[i])}`).toEqual(local[i]))
  const ok = local.filter((x) => x.ok).length
  expect(ok).toBeGreaterThan(300)
  expect(local.length - ok).toBeGreaterThan(300)
})

/** A result Goten could have written for this projection (or a blocked one), from Bulma's own rules: the oracle and readResult judge it. */
function fakeResult(g: ReturnType<typeof d5Random>, pj: Record<string, any>, hash: string): Record<string, any> {
  const { r } = g
  const fc = pj.platform_fee as Record<string, string> | undefined
  const config: FeeConfig | null = fc
    ? {
        rate_bps: Number(fc.rate_bps),
        min_minor: BigInt(fc.minimum!),
        max_minor: BigInt(fc.maximum!),
        surcharge_threshold_minor: BigInt(fc.add_on_threshold!),
        surcharge_bps: Number(fc.add_on_rate_bps),
      }
    : null
  const head = { format: 'goten.allocation-result/1', handoff_id: 'ho_1', engine: ENGINE, projection_hash: hash }
  const lines = (pj.participants as Array<Record<string, any>>).map((p) => {
    if (p.decision !== 'allocate') return { id: p.id, allocated: false, exclusion: 'not-in-allocation' }
    const amount = BigInt(p.allocation_amount)
    const t = p.terms
    const fee: LinkFee = t.fee === null ? { kind: 'none' } : t.fee.kind === 'rate' ? { kind: 'percent', bps: Number(t.fee.rate_bps), mode: t.fee_mode } : { kind: 'fixed', minor: BigInt(t.fee.amount), mode: t.fee_mode }
    let target = fee.kind === 'percent' ? (amount * (10_000n - BigInt(fee.bps))) / 10_000n + 2n : amount
    while (target > 0n && target + ownFeeOn(target, fee) > amount) target -= 1n
    if (r() % 3 === 0 && target > 1n) target -= BigInt(r() % 3)
    if (target < 1n || r() % 9 === 0) return { id: p.id, allocated: false, exclusion: ['no-funds', 'fees-exceed-receipt', 'below-minimum', 'zero-investment'][r() % 4], refund: String(amount) }
    const own = ownFeeOn(target, fee)
    return { id: p.id, allocated: true, exclusion: null, target, own_fee: own, refund: amount - target - own }
  })
  const allocated = lines.filter((l) => l.allocated) as Array<{ id: string; target: bigint; own_fee: bigint; refund: bigint }>
  const payer = fc?.payer ?? 'investors'
  const final = finalPlatformFee(config, payer as FeePayer, allocated.map((l) => ({ id: l.id, target: l.target })))
  if (final.blocked !== null) return { ...head, can_close: false, blockers: [{ code: final.blocked, ids: final.ids }] }
  const participants = lines.map((l) => {
    if (!l.allocated) return l
    const a = l as (typeof allocated)[number]
    const share = final.shares[allocated.indexOf(a)]!
    const invested = a.target - share
    const line: Record<string, unknown> = {
      id: a.id,
      allocated: true,
      exclusion: null,
      target: String(a.target),
      own_fee: String(a.own_fee),
      platform_fee_share: String(share),
      invested: String(invested),
      refund: String(a.refund),
    }
    if (pj.instrument === 'equity') line.micro_shares = String(microSharesOf(invested, BigInt(pj.share_price_micros)))
    return line
  })
  const sum = (k: string) => String(participants.reduce((s, p: any) => s + BigInt(p[k] ?? 0), 0n))
  const received = (pj.participants as any[]).reduce((s, p) => (p.decision === 'allocate' ? s + BigInt(p.allocation_amount) : s), 0n)
  const company = payer === 'company' ? final.fee : 0n
  const totals: Record<string, string> = {
    received: String(received),
    invested: sum('invested'),
    investor_fees: sum('own_fee'),
    refunds: sum('refund'),
    company_fees: String(company),
    lead_invoice: String(payer === 'lead' ? final.fee : 0n),
    wire: String(BigInt(sum('invested')) - company),
  }
  if (fc) Object.assign(totals, { platform_fee: String(final.fee), platform_fee_payer: payer })
  return { ...head, can_close: true, blockers: [], participants, totals, deal_fees: [] }
}

/** One way to break a result, or none: each is a rule of format §3 or tech design §8.1 checks 1 to 4. */
const BREAKS: Array<(x: Record<string, any>, g: ReturnType<typeof d5Random>) => string | void> = [
  () => {},
  () => {},
  () => {},
  (x) => void (x.handoff_id = 'ho_2'),
  (x) => void (x.engine = 'goten-rules/0.8'),
  (x) => void (x.projection_hash = `sha256:${'0'.repeat(64)}`),
  (x) => void (x.format = 'goten.allocation-result/2'),
  (x) => void (x.extra = '1'),
  (x) => void delete x.blockers,
  (x) => void (x.can_close = 'true'),
  (x) => void (x.blockers = x.can_close ? [{ code: 'no-participants', ids: [] }] : []),
  (x) => void (x.blockers = x.can_close ? x.blockers : [{ code: 'not-a-code', ids: [] }]),
  (x) => void (x.blockers = x.can_close ? x.blockers : [{ code: 'platform-fee-exceeds', ids: ['nobody'] }]),
  (x) => void (x.can_close ? delete x.totals : (x.participants = [])),
  (x) => void (x.can_close ? (x.deal_fees = [{}]) : (x.totals = {})),
  (x, g) => {
    const p = x.participants?.find((l: any) => l.allocated)
    if (!p) return
    const k = g.pick(['target', 'own_fee', 'platform_fee_share', 'invested', 'refund', 'micro_shares'])
    if (k in p) p[k] = String(BigInt(p[k]) + g.pick([1n, -1n]))
    if (BigInt(p[k] ?? 0) < 0n) p[k] = '0'
  },
  (x) => {
    const p = x.participants?.find((l: any) => l.allocated)
    if (p) Object.assign(p, { target: String(BigInt(p.target) + 1n), refund: String(BigInt(p.refund) - 1n) })
  },
  (x) => {
    const p = x.participants?.find((l: any) => l.allocated && BigInt(l.platform_fee_share) > 0n)
    if (p) Object.assign(p, { platform_fee_share: String(BigInt(p.platform_fee_share) - 1n), invested: String(BigInt(p.invested) + 1n) })
  },
  (x) => {
    const p = x.participants?.find((l: any) => l.allocated)
    if (p?.micro_shares === undefined) {
      if (p) p.micro_shares = '1'
    } else delete p.micro_shares
  },
  (x) => {
    const p = x.participants?.find((l: any) => !l.allocated)
    if (p) p.exclusion = p.exclusion === 'not-in-allocation' ? 'no-funds' : 'not-in-allocation'
  },
  (x) => {
    const p = x.participants?.find((l: any) => !l.allocated && l.refund)
    if (p) p.refund = String(BigInt(p.refund) + 1n)
  },
  (x) => void (x.participants?.length > 1 && x.participants.reverse()),
  (x) => void x.participants?.pop(),
  (x, g) => {
    if (!x.totals) return
    const k = g.pick(Object.keys(x.totals))
    x.totals[k] = k === 'platform_fee_payer' ? (x.totals[k] === 'lead' ? 'company' : 'lead') : String(BigInt(x.totals[k]) + 1n)
  },
  (x) => void (x.totals && (x.totals.platform_fee_payer ? delete x.totals.platform_fee_payer : (x.totals.platform_fee = '0'))),
  (x) => void (x.totals && (x.totals.received = `0${x.totals.received}`)),
]
const TEXT_BREAKS: Array<(s: string) => string> = [
  (s) => s,
  (s) => `﻿${s}`,
  (s) => s.replace('"engine":', '"engine":"x","engine":'),
  (s) => s.replace('"ho_1"', '"ho_\\ud800"'),
  (s) => s.replace('"ho_1"', '"ho_\uDC00"'),
  (s) => s.replace(/"refunds":"(\d+)"/, '"refunds":$1'),
  (s) => s.replace('"can_close":', '"can_close" :'),
  (s) => s.slice(0, -1),
]

it('TC-IO-08 / TC-CLS-04 / TC-FEE-20 reading a result back: accept, refuse, blockers and cash used match the oracle', () => {
  const g = d5Random(20261128)
  const cases: Array<Record<string, unknown>> = []
  const local: Array<Record<string, unknown>> = []
  let made = 0
  for (let i = 1; made < 2500; i++) {
    const { deal, people } = randomDeal(g, i)
    let pj = allocationProjection(deal, people).projection
    if (!pj) continue
    made++
    let hash = projectionHash(pj)
    const result = fakeResult(g, pj, hash)
    // Goten scales back to the cap (C-FEE-2): most fakes over it are made to fit by raising the cap to their sum; the rest are refused
    const targets = Array.isArray(result.participants)
      ? (result.participants as Array<{ allocated?: boolean; target?: string }>).reduce((a, x) => (x.allocated === true ? a + BigInt(x.target!) : a), 0n)
      : 0n
    if (deal.capMinor !== null && targets > deal.capMinor && g.r() % 4 !== 0) {
      pj = allocationProjection({ ...deal, capMinor: targets }, people).projection!
      hash = projectionHash(pj)
      result.projection_hash = hash
    }
    g.pick(BREAKS)(result, g)
    const text = g.r() % 4 === 0 ? g.pick(TEXT_BREAKS)(JSON.stringify(result)) : JSON.stringify(result)
    const ids = (pj.participants as Array<{ id: string }>).map((p) => p.id)
    cases.push({ id: `r${made}`, op: 'read_result', projection: pj, handoff_id: 'ho_1', engine: ENGINE, result_text: text })
    const got = readResult(text, { handoffId: 'ho_1', engine: ENGINE, current: pj, names: new Map(ids.map((id) => [id, id])) })
    local.push(
      !got.ok
        ? { ok: false }
        : got.canClose
          ? { ok: true, can_close: true, cash_used: got.lines.map((l) => String(l.cashUsed)) }
          : { ok: true, can_close: false, blockers: got.blockers.map((b) => ({ code: b.code, ids: b.names })) },
    )
  }
  const out = oracleRun(cases)
  out.forEach((res, i) => expect(res, `${cases[i]!.id} ${JSON.stringify(cases[i])}`).toEqual(local[i]))
  const kind = (f: (x: Record<string, unknown>) => boolean) => local.filter(f).length
  expect(kind((x) => x.ok === false)).toBeGreaterThan(800)
  expect(kind((x) => x.can_close === true)).toBeGreaterThan(200)
  expect(kind((x) => x.can_close === false)).toBeGreaterThan(50)
})

it('TC-IO-06 / TC-IO-10 roster D5 columns (own terms, carry, refunded, refund_only) match the oracle', () => {
  const { r, pick, amount, linkFee } = d5Random(20261129)
  const cases: Array<Record<string, unknown>> = []
  const local: Array<Record<string, unknown>> = []
  const KEYS = ['own_fee_mode', 'own_fee_rate', 'own_fee_fixed', 'carry', 'refunded', 'refund_only'] as const
  for (let i = 0; i < 2000; i++) {
    const p: RosterPerson = {
      participation: `p${i}`,
      name: 'Ada',
      email: 'ada@example.com',
      reference: 'NW-ABC123',
      dueMinor: amount(10),
      scheme: 'none',
      outcome: pick(OUTCOMES),
      fee: linkFee(),
      carryBps: pick([0, 1, 2000, 10_000, r() % 10_001]),
      refundedMinor: pick([0n, 1n, amount(9)]),
    }
    cases.push({ id: `c${i}`, op: 'roster_row', due_minor: String(p.dueMinor), fee: wireLinkFee(p.fee), carry_bps: p.carryBps, refunded_minor: String(p.refundedMinor), outcome: p.outcome })
    const cells = rosterExport([p], 'GBP', false).csv.split('\n')[1]!.split(',')
    local.push(Object.fromEntries(KEYS.map((k, n) => [k, cells[6 + n]])))
  }
  const out = oracleRun(cases)
  out.forEach((res, i) => expect(res, `${cases[i]!.id} ${JSON.stringify(cases[i])}`).toEqual(local[i]))
})
