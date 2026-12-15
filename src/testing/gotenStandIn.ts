// Test only: a stand-in for Goten, used by the server tests and the browser tests to turn an exported allocation request into a
// result file. It is not Goten and decides nothing for the app.
import { allocatedTarget } from '../lib/closing.ts'
import type { LinkFee } from '../lib/fees.ts'
import { finalPlatformFee, microSharesOf, ownFeeOn } from '../lib/handoff.ts'

/**
 * A stand-in for Goten: each person's T by C-ALL-0..2 on their own terms (or the scaled-back T it is given in `targets`), the
 * platform fee by Bulma's C-FEE-2/3. Only for driving the routes; the checks themselves are tested against Goten's own vectors
 * in `d5handoff.test.ts`.
 */
export function fakeGoten(requestText: string, o: { leaveOut?: string[]; blocked?: boolean; targets?: Record<string, bigint> } = {}): string {
  const req = JSON.parse(requestText)
  const pj = req.projection
  const head = { format: 'goten.allocation-result/1', handoff_id: req.handoff_id, engine: req.engine, projection_hash: req.projection_hash }
  if (o.blocked) return JSON.stringify({ ...head, can_close: false, blockers: [{ code: 'scale-back-below-minimum', ids: [pj.participants[0].id] }] })
  const pf = pj.platform_fee
  const config = pf
    ? {
        rate_bps: Number(pf.rate_bps),
        min_minor: BigInt(pf.minimum),
        max_minor: BigInt(pf.maximum),
        surcharge_threshold_minor: BigInt(pf.add_on_threshold),
        surcharge_bps: Number(pf.add_on_rate_bps),
      }
    : null
  const payer = pf?.payer ?? 'investors'
  type L = { id: string; allocated: boolean; exclusion: string | null; R: bigint; T: bigint; own: bigint }
  const lines: L[] = pj.participants.map((p: any) => {
    if (p.decision !== 'allocate') return { id: p.id, allocated: false, exclusion: 'not-in-allocation', R: 0n, T: 0n, own: 0n }
    const R = BigInt(p.allocation_amount)
    if (R === 0n || o.leaveOut?.includes(p.id)) return { id: p.id, allocated: false, exclusion: R === 0n ? 'no-funds' : 'below-minimum', R, T: 0n, own: 0n }
    const t = p.terms
    const fee: LinkFee =
      t.fee === null
        ? { kind: 'none' }
        : t.fee.kind === 'rate'
          ? { kind: 'percent', bps: Number(t.fee.rate_bps), mode: t.fee_mode }
          : { kind: 'fixed', minor: BigInt(t.fee.amount), mode: t.fee_mode }
    const T = o.targets?.[p.id] ?? allocatedTarget(R, fee, BigInt(pj.minimum))
    return { id: p.id, allocated: true, exclusion: null, R, T, own: ownFeeOn(T, fee) }
  })
  const inAlloc = lines.filter((l) => l.allocated)
  const final = finalPlatformFee(
    config,
    payer,
    inAlloc.map((l) => ({ id: l.id, target: l.T })),
  )
  if (final.blocked !== null) throw new Error(`fake Goten: ${final.blocked}`)
  const share = new Map(inAlloc.map((l, n) => [l.id, final.shares[n]!]))
  const participants = lines.map((l) => {
    if (l.exclusion === 'not-in-allocation') return { id: l.id, allocated: false, exclusion: l.exclusion }
    if (!l.allocated) return { id: l.id, allocated: false, exclusion: l.exclusion, refund: String(l.R) }
    const invested = l.T - share.get(l.id)!
    return {
      id: l.id,
      allocated: true,
      exclusion: null,
      target: String(l.T),
      own_fee: String(l.own),
      platform_fee_share: String(share.get(l.id)!),
      invested: String(invested),
      refund: String(l.R - l.T - l.own),
      ...(pj.instrument === 'equity' ? { micro_shares: String(microSharesOf(invested, BigInt(pj.share_price_micros))) } : {}),
    }
  })
  const sum = (f: (l: L) => bigint) => lines.reduce((a, l) => a + f(l), 0n)
  const invested = inAlloc.reduce((a, l) => a + l.T - share.get(l.id)!, 0n)
  const company = pf && payer === 'company' ? final.fee : 0n
  return JSON.stringify({
    ...head,
    can_close: true,
    blockers: [],
    participants,
    totals: {
      received: String(sum((l) => l.R)),
      invested: String(invested),
      investor_fees: String(sum((l) => l.own)),
      ...(pf ? { platform_fee: String(final.fee), platform_fee_payer: payer } : {}),
      refunds: String(sum((l) => (l.allocated ? l.R - l.T - l.own : l.R))),
      company_fees: String(company),
      lead_invoice: String(pf && payer === 'lead' ? final.fee : 0n),
      wire: String(invested - company),
    },
    deal_fees: [],
  })
}
