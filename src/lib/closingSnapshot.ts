// The closing snapshot (PRD R-CLS-04; tech design §8.4, D5 chunk 4a): what the lead's confirmation of the final amounts is
// bound to. Pure functions only; the server reads the facts and writes the rows.
import { createHash } from 'node:crypto'
import { canonicalJson, type Instrument, type ResultLine } from './handoff.ts'

/** The instrument as the hand-off names it: a CLN, SAFE or ASA is a convertible (§5.4 item 8). */
export const handoffInstrument = (instrument: unknown): Instrument =>
  instrument === 'equity' ? 'equity' : instrument === 'fund_units' ? 'fund_units' : 'convertible'

export interface SnapshotPerson {
  participation: string
  entityVersion: number
  identityReview: 'none' | 'pending' | 'resolved'
  /** The current signature record, or null when there is none. */
  signature: string | null
}

export interface SnapshotInputs {
  inputs: {
    projection_hash: string
    result_hash: string
    people: Array<{ participation: string; entity_version: string; identity_review: string; signature: string | null }>
  }
  hash: string
}

/** R-CLS-04: the hash of Goten's result as imported, so the lead confirms the result the page showed and the snapshot names it. */
export const resultHash = (result: string) => `sha256:${createHash('sha256').update(result, 'utf8').digest('hex')}`

/**
 * R-CLS-04: the snapshot's hash covers the allocation projection (by its hash), Goten's result (by its hash) and, for each
 * person in the allocation, the identity version, the identity review and the signature. Any change to these invalidates the confirmation; a change of N
 * alone does not (the projection carries min(N, D), not N). People are taken in participation order, so the hash does not
 * depend on how they were read.
 */
export function snapshotInputs(projectionHash: string, resultSha: string, people: readonly SnapshotPerson[]): SnapshotInputs {
  const inputs = {
    projection_hash: projectionHash,
    result_hash: resultSha,
    people: [...people]
      .sort((a, b) => (a.participation < b.participation ? -1 : a.participation > b.participation ? 1 : 0))
      .map((p) => ({ participation: p.participation, entity_version: String(p.entityVersion), identity_review: p.identityReview, signature: p.signature })),
  }
  return { inputs, hash: `sha256:${createHash('sha256').update(canonicalJson(inputs), 'utf8').digest('hex')}` }
}

/** C-FEE-2's B on confirming: Σ T of the people Goten allocated. */
export const allocatedTotal = (lines: readonly ResultLine[]) => lines.reduce((a, l) => (l.allocated === true ? a + l.target : a), 0n)

/** What the snapshot keeps per person: the result line in strings (jsonb has no BigInt). */
export const storedLine = (l: ResultLine) => ({
  participation: l.id,
  allocated: l.allocated,
  exclusion: l.exclusion,
  target_minor: String(l.target),
  own_fee_minor: String(l.ownFee),
  platform_fee_share_minor: String(l.share),
  invested_minor: String(l.invested),
  refund_minor: String(l.refund),
  micro_shares: l.microShares === null ? null : String(l.microShares),
  cash_used_minor: String(l.cashUsed),
})
export type StoredLine = ReturnType<typeof storedLine>

/** What the snapshot keeps of Goten's totals: the release sheet pays the company `wire` (R-CLS-06). */
export const storedTotals = (t: { invested: bigint; companyFees: bigint; wire: bigint }) => ({
  invested_minor: String(t.invested),
  company_fees_minor: String(t.companyFees),
  wire_minor: String(t.wire),
})

type Json = Record<string, unknown>
const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null)

/** The deal's side of the projection, in words the lead reads (format §2). */
const DEAL_FIELDS: Record<string, string> = {
  currency: 'the currency',
  instrument: 'the instrument',
  share_price_micros: 'the share price',
  cap: 'the SPV allocation',
  minimum: 'the minimum commitment',
  platform_fee: 'the platform fee',
  deal_fees: 'the deal fees',
}
/** One person's line, in the same words. `order` follows the joining order and never changes on its own, so it is not compared. */
const PERSON_FIELDS: Record<string, string> = {
  status: 'their status',
  decision: 'whether they are in the allocation',
  terms: 'their fee or carry',
  commitment: 'their commitment',
  cash_due: 'the amount they owe',
  allocation_amount: 'the money counted for them',
  scheme: 'their tax scheme',
}
const PEOPLE_FIELDS: Record<string, string> = {
  entity_version: 'their identity details',
  identity_review: 'their identity review',
  signature: 'their signature',
}

export interface SnapshotCheck {
  /** The projection the confirmation was made from (the export's `projection`). */
  stored: Json
  /** The projection made now, or null when it cannot be made, with the reasons. */
  current: Json | null
  currentErrors: readonly string[]
  /**
   * People Goten left out of the allocation. Confirming ends them (`excluded_at_close`) and refunds them, so their own line
   * changes by the confirmation itself; a change of N for them does not end it (R-CLS-04: refunds to those excluded).
   */
  leftOut: ReadonlySet<string>
  storedPeople: SnapshotInputs['inputs']['people']
  currentPeople: SnapshotInputs['inputs']['people']
  names: ReadonlyMap<string, string>
}

/**
 * R-CLS-04: what changed since the lead confirmed, in words; empty while the confirmation holds. Compares the projection the
 * confirmation was made from with the one made now, and each allocated person's identity version, review and signature.
 */
export function snapshotChanges(x: SnapshotCheck): string[] {
  const who = (id: string) => x.names.get(id) || id
  if (!x.current) return [`The allocation can no longer be made from the deal's figures. ${x.currentErrors.join(' ')}`.trim()]
  const out: string[] = []
  const keys = new Set([...Object.keys(x.stored), ...Object.keys(x.current)].filter((k) => k !== 'participants'))
  for (const k of [...keys].sort()) if (!same(x.stored[k], x.current[k])) out.push(`The deal's terms changed: ${DEAL_FIELDS[k] ?? k}.`)
  const lines = (p: Json) => new Map(((p.participants ?? []) as Json[]).map((l) => [String(l.id), l]))
  const was = lines(x.stored)
  const now = lines(x.current)
  for (const [id, a] of was) {
    if (x.leftOut.has(id)) continue
    const b = now.get(id)
    if (!b) {
      out.push(`${who(id)} is no longer in the allocation file.`)
      continue
    }
    const fields = Object.keys(PERSON_FIELDS).filter((f) => !same(a[f], b[f]))
    const other = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => f !== 'order' && !(f in PERSON_FIELDS) && !same(a[f], b[f]))
    if (fields.length || other.length) out.push(`${who(id)}: ${[...fields.map((f) => PERSON_FIELDS[f]), ...other].join(', ')} changed.`)
  }
  for (const id of now.keys()) if (!was.has(id)) out.push(`${who(id)} is new in the allocation file.`)
  const people = (ps: SnapshotCheck['storedPeople']) => new Map(ps.map((p) => [p.participation, p]))
  const before = people(x.storedPeople)
  const after = people(x.currentPeople)
  for (const [id, a] of before) {
    const b = after.get(id)
    const fields = b ? Object.keys(PEOPLE_FIELDS).filter((f) => !same(a[f as keyof typeof a], b[f as keyof typeof b])) : Object.keys(PEOPLE_FIELDS)
    if (fields.length) out.push(`${who(id)}: ${fields.map((f) => PEOPLE_FIELDS[f]).join(', ')} changed.`)
  }
  return out
}

/**
 * R-CLS-04, §5.1: why the confirmation ends now, or null while it holds. From `settled` on it never ends (the money has gone);
 * back to `live` or cancelled it always ends; in `closing` it ends when an input changed.
 */
export function lapseReason(state: string, changes: readonly string[]): string | null {
  if (state === 'settled' || state === 'closed') return null
  if (state === 'live') return 'The deal went back to live.'
  if (state !== 'closing') return state === 'cancelled' ? 'The deal was cancelled.' : `The deal is ${state}.`
  return changes.length ? changes.join(' ') : null
}
