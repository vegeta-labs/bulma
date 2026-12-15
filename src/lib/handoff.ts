// Allocation hand-off format v1 with Goten (tech design §8.1; the format is Goten's `docs/formats/allocation-handoff-v1.md`,
// approved 2026-11-25). Pure: the request Bulma writes, RFC 8785 canonical JSON and its SHA-256, a strict JSON reader, the
// result read back with every check, and the final platform fee (C-FEE-2, C-FEE-3) that the result must agree with.
// Integer minor units, BigInt only; every number in the files is a decimal string.
import { createHash } from 'node:crypto'
import { feeConfigErrors, MAX_MINOR, mulDivHalfUp, platformFee, type FeeConfig, type LinkFee } from './fees.ts'
import type { FeePayer } from './estimate.ts'
import type { Outcome } from './participation.ts'
import { canonicalJson as gotenCanonicalJson, parseRequest as gotenParseRequest } from '@vegeta/deal-calc/handoff'
import type { Currency } from '@vegeta/deal-calc/money'
import { RULES_VERSION } from '@vegeta/deal-calc/version'

export const REQUEST_FORMAT = 'goten.allocation-request/1'
export const RESULT_FORMAT = 'goten.allocation-result/1'
/** The Goten rules version the request needs (format §2); changes only with decision K's package version. */
export const ENGINE = RULES_VERSION
/** Goten I-08. */
export const MAX_PARTICIPANTS = 500
/** A result for 500 people is far below this; anything larger is not a result. */
export const MAX_FILE_CHARS = 4_000_000

const BPS = 10_000n

// ---------------------------------------------------------------- strict JSON (format §5)

/** A JSON number. v1 has none, so the checks below refuse it wherever it appears. */
export class JsonNumber {
  readonly text: string
  constructor(text: string) {
    this.text = text
  }
}

export type Json = string | boolean | null | JsonNumber | Json[] | { [k: string]: Json }

export type Parsed = { ok: true; value: Json } | { ok: false; error: string }

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const MAX_DEPTH = 32

/**
 * JSON (RFC 8259) that refuses what `JSON.parse` lets through and RFC 8785 forbids: a key twice in one object and a lone
 * surrogate, written raw or as a `\u` escape, in a key or a value. No byte-order mark. Objects have no prototype, so a key
 * such as `__proto__` is an ordinary (and, in v1, unknown) field.
 */
export function parseStrict(text: string): Parsed {
  if (typeof text !== 'string') return { ok: false, error: 'The file is not text.' }
  if (text.length > MAX_FILE_CHARS) return { ok: false, error: 'The file is too large to be a hand-off file.' }
  let i = 0
  const fail = (why: string): never => {
    throw new SyntaxError(`${why} (character ${i + 1}).`)
  }
  const ws = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++
  }
  const str = (): string => {
    i++ // opening quote
    let out = ''
    for (;;) {
      if (i >= text.length) fail('A text value is not closed')
      const c = text.charCodeAt(i)
      if (c === 0x22) {
        i++
        break
      }
      if (c < 0x20) fail('A control character must be escaped')
      if (c !== 0x5c) {
        out += text[i++]
        continue
      }
      const e = text[i + 1]
      i += 2
      if (e === '"' || e === '\\' || e === '/') out += e
      else if (e === 'b') out += '\b'
      else if (e === 'f') out += '\f'
      else if (e === 'n') out += '\n'
      else if (e === 'r') out += '\r'
      else if (e === 't') out += '\t'
      else if (e === 'u') {
        const h = text.slice(i, i + 4)
        if (!/^[0-9A-Fa-f]{4}$/.test(h)) fail('A \\u escape needs four hex digits')
        out += String.fromCharCode(parseInt(h, 16))
        i += 4
      } else fail('Unknown escape')
    }
    if (LONE_SURROGATE.test(out)) fail('The file contains a broken character (a lone surrogate)')
    return out
  }
  const value = (depth: number): Json => {
    if (depth > MAX_DEPTH) fail('The file is nested too deeply')
    ws()
    const c = text[i]
    if (c === '{') {
      i++
      const obj: { [k: string]: Json } = Object.create(null)
      ws()
      if (text[i] === '}') {
        i++
        return obj
      }
      for (;;) {
        ws()
        if (text[i] !== '"') fail('A field name must be in quotes')
        const k = str()
        if (Object.prototype.hasOwnProperty.call(obj, k)) fail(`The field "${k}" appears twice in one object`)
        ws()
        if (text[i] !== ':') fail('Expected ":"')
        i++
        obj[k] = value(depth + 1)
        ws()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] === '}') {
          i++
          return obj
        }
        fail('Expected "," or "}"')
      }
    }
    if (c === '[') {
      i++
      const arr: Json[] = []
      ws()
      if (text[i] === ']') {
        i++
        return arr
      }
      for (;;) {
        arr.push(value(depth + 1))
        ws()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] === ']') {
          i++
          return arr
        }
        fail('Expected "," or "]"')
      }
    }
    if (c === '"') return str()
    for (const [word, v] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length
        return v
      }
    }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 400))
    if (!m) fail('Not valid JSON')
    i += m![0].length
    return new JsonNumber(m![0])
  }
  try {
    const v = value(0)
    ws()
    if (i !== text.length) fail('Unexpected text after the end')
    return { ok: true, value: v }
  } catch (e) {
    return { ok: false, error: `The file is not valid JSON: ${(e as Error).message}` }
  }
}

// ---------------------------------------------------------------- canonical JSON and hash (format §4)

/**
 * RFC 8785 for v1's value types (strings, objects, arrays, null, and the booleans of a result): keys sorted by UTF-16 code
 * units, no whitespace, strings as ECMAScript's JSON.stringify writes them (which is what RFC 8785 specifies). Numbers and
 * lone surrogates are refused: v1 has no numbers, and RFC 8785 forbids lone surrogates.
 */
export function canonicalJson(v: unknown): string {
  if (v === null) return 'null'
  if (v === true) return 'true'
  if (v === false) return 'false'
  if (typeof v === 'string') {
    if (LONE_SURROGATE.test(v)) throw new RangeError('a lone surrogate cannot be canonicalised')
    return JSON.stringify(v)
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (typeof v === 'object' && !(v instanceof JsonNumber)) {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o).filter((k) => o[k] !== undefined)
    // default sort compares UTF-16 code units, as RFC 8785 asks
    keys.sort()
    return `{${keys.map((k) => `${canonicalJson(k)}:${canonicalJson(o[k])}`).join(',')}}`
  }
  throw new RangeError('only strings, objects, arrays, booleans and null are canonicalised in v1')
}

/** `"sha256:"` + lowercase hex SHA-256 of the UTF-8 bytes of the canonical projection. */
export const projectionHash = (projection: unknown) => `sha256:${createHash('sha256').update(canonicalJson(projection), 'utf8').digest('hex')}`

// ---------------------------------------------------------------- field rules (format §1, §2)

const DECIMAL = /^(?:0|[1-9]\d{0,29})$/
const isDecimal = (v: unknown): v is string => typeof v === 'string' && DECIMAL.test(v)
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/
const isAsciiId = (v: unknown, max: number): v is string => typeof v === 'string' && v.length >= 1 && v.length <= max && PRINTABLE_ASCII.test(v)
const isText = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && v.length >= min && v.length <= max
const isObject = (v: unknown): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof JsonNumber)
const HASH = /^sha256:[0-9a-f]{64}$/
const CURRENCIES = new Set(['GBP', 'EUR', 'USD'])

/** Collects every problem, each once, in the order found. */
class Problems {
  readonly list: string[] = []
  add(p: string) {
    if (!this.list.includes(p)) this.list.push(p)
  }
  /** Fields outside `allowed` and `required` fields that are absent. */
  fields(at: string, o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) {
    for (const k of Object.keys(o)) if (!required.includes(k) && !optional.includes(k)) this.add(`${at}: unknown field "${k}"`)
    for (const k of required) if (!(k in o)) this.add(`${at}.${k}: missing`)
  }
  decimal(at: string, v: unknown, rule: (n: bigint) => boolean = () => true, why = '') {
    if (!isDecimal(v)) this.add(`${at}: must be a whole number written as text, such as "100"`)
    else if (!rule(BigInt(v))) this.add(`${at}: ${why}`)
  }
}

/**
 * Format §2 by Goten itself (decision K): every reason Goten's engine, `@vegeta/deal-calc` pinned in `vendor/goten/`, refuses
 * this request text when it is imported into a deal in the projection's currency. The hash Goten compares is made with
 * Goten's own canonical JSON, so a file whose hash only Bulma's canonicaliser agrees with is refused too.
 */
export function gotenRefusals(text: string): string[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    raw = null
  }
  const projection = isObject(raw) ? raw.projection : undefined
  const currency = isObject(projection) && typeof projection.currency === 'string' ? projection.currency : ''
  let hash: string | null = null
  try {
    if (projection !== undefined) hash = `sha256:${createHash('sha256').update(gotenCanonicalJson(projection), 'utf8').digest('hex')}`
  } catch {
    hash = 'sha256:none'
  }
  const o = gotenParseRequest(text, { currency: currency as Currency, currencyLocked: false, hash })
  return o.ok ? [] : o.errors
}

// ---------------------------------------------------------------- the allocation projection (Bulma → Goten)

export type Instrument = 'equity' | 'convertible' | 'fund_units'

export interface ProjectionDeal {
  currency: string
  instrument: Instrument
  /** The confirmed share price (equity only); null when unset. */
  sharePriceMicros: bigint | null
  /** True while the price is the £1.00 placeholder (R-CLS-01.3). */
  pricePlaceholder: boolean
  /** The SPV allocation; null when none. */
  capMinor: bigint | null
  /** The deal's minimum commitment per person; 0 when none. */
  minimumMinor: bigint
  /** The operator's platform fee frozen on the deal; null when the deal has none. */
  platformFee: FeeConfig | null
  payer: FeePayer
}

export interface ProjectionPerson {
  participation: string
  /** `join_seq`: the order people joined, for the order and largest-remainder ties. */
  joinSeq: number
  outcome: Outcome
  /** A payment reference was issued at some point (only those are sent). */
  referenced: boolean
  /** `allocates` (closing.ts): active and going into the allocation under the closing decisions. */
  allocates: boolean
  /** The terms frozen on the invitation. */
  fee: LinkFee
  carryBps: number
  /** C and D. */
  commitment: bigint
  due: bigint
  /** N, money held (C-FEE-4). */
  held: bigint
  scheme: 'none' | 'seis' | 'eis'
  name: string
  email: string | null
}

const SCHEME_OUT = { none: 'none', seis: 'SEIS', eis: 'EIS' } as const

export interface Projected {
  /** Format §2.1, ready to hash and send; null when it cannot be made. */
  projection: Record<string, unknown> | null
  /** Format §2.2, the same people in the same order. */
  bookkeeping: { participants: Array<Record<string, string>> }
  /** Why no request can be made now: each names the person and the way out. */
  errors: string[]
}

const termsOf = (fee: LinkFee, carryBps: number) => ({
  // with no cash fee both modes give the same figures; Goten needs one, so `on_top` (tech design §8.1)
  fee_mode: fee.kind === 'none' ? 'on_top' : fee.mode,
  fee: fee.kind === 'percent' ? { kind: 'rate', rate_bps: String(fee.bps) } : fee.kind === 'fixed' ? { kind: 'fixed', amount: String(fee.minor) } : null,
  carry_bps: String(carryBps),
})

/**
 * The allocation projection (PRD §5.7): what Goten computes from, and what the closing snapshot hashes (R-CLS-04). Everyone who
 * ever had a payment reference, in joining order. Someone going into the allocation sends their full frozen terms, C, D and
 * min(N, D); everyone else only who they are and why they are out.
 */
export function allocationProjection(deal: ProjectionDeal, people: readonly ProjectionPerson[]): Projected {
  const errors: string[] = []
  const sent = people.filter((p) => p.referenced === true).sort((a, b) => a.joinSeq - b.joinSeq)
  // R-CLS-06.1: a cancelled deal brought back by a payout allocates only the people brought back; the others are refunded
  if (sent.some((p) => p.outcome === 'deal_cancelled') && !sent.some((p) => p.outcome === 'active'))
    errors.push('The deal was cancelled: there is nothing to allocate.')
  if (sent.length > MAX_PARTICIPANTS) errors.push(`Goten takes at most ${MAX_PARTICIPANTS} people in one allocation.`)
  if (!CURRENCIES.has(deal.currency)) errors.push('Goten takes only GBP, EUR or USD.')
  if (deal.instrument === 'equity') {
    const p = deal.sharePriceMicros
    if (p === null || p < 1n) errors.push('The share price has not been set.')
    else if (deal.pricePlaceholder !== false) errors.push('The share price is still a placeholder: confirm the final price first.')
  }
  if (deal.capMinor !== null && deal.capMinor < 1n) errors.push('The SPV allocation must be above 0.')
  if (deal.minimumMinor < 0n) errors.push('The minimum commitment cannot be negative.')
  if (deal.platformFee && feeConfigErrors(deal.platformFee).length) errors.push('The platform fee settings are not valid.')
  const participants: Array<Record<string, unknown>> = []
  const bookkeeping: Array<Record<string, string>> = []
  sent.forEach((p, n) => {
    const who = p.name || p.participation
    if (p.held < 0n) errors.push(`${who}: money held is below zero. Check their receipts and refunds (needs checking), then export again.`)
    if (!isAsciiId(p.participation, 40)) errors.push(`${who}: the participation ID cannot be sent to Goten.`)
    if (!isText(p.name, 1, 256)) errors.push(`${who}: the name must be 1 to 256 characters.`)
    if (p.email !== null && p.email.length > 320) errors.push(`${who}: the email is longer than 320 characters.`)
    if (LONE_SURROGATE.test(p.name) || (p.email !== null && LONE_SURROGATE.test(p.email)))
      errors.push(`${who}: the name or email contains a broken character; correct it, then export again.`)
    const base = { id: p.participation, order: String(n + 1), status: p.outcome }
    if (p.outcome === 'active' && p.allocates !== true) errors.push(`${who} still needs a closing decision.`)
    if (p.outcome === 'active' && p.allocates === true) {
      if (p.commitment < 1n || p.due < p.commitment) errors.push(`${who}: the commitment or the amount to pay is missing.`)
      if (!Number.isInteger(p.carryBps) || p.carryBps < 0 || p.carryBps > 10_000) errors.push(`${who}: the carry is not valid.`)
      const amount = p.held < p.due ? p.held : p.due
      participants.push({
        ...base,
        decision: 'allocate',
        terms: termsOf(p.fee, p.carryBps),
        commitment: String(p.commitment),
        cash_due: String(p.due),
        allocation_amount: String(amount < 0n ? 0n : amount),
        scheme: SCHEME_OUT[p.scheme],
      })
    } else participants.push({ ...base, decision: p.outcome === 'withdrawn' ? 'refund_withdrawn' : 'refund_closed' })
    const b: Record<string, string> = { id: p.participation, name: p.name }
    if (p.email) b.email = p.email
    b.money_held = String(p.held < 0n ? 0n : p.held)
    bookkeeping.push(b)
  })
  if (errors.length) return { projection: null, bookkeeping: { participants: bookkeeping }, errors }
  const projection: Record<string, unknown> = { currency: deal.currency, instrument: deal.instrument }
  if (deal.instrument === 'equity') projection.share_price_micros = String(deal.sharePriceMicros)
  if (deal.capMinor !== null) projection.cap = String(deal.capMinor)
  projection.minimum = String(deal.minimumMinor)
  if (deal.platformFee) {
    const f = deal.platformFee
    // Bulma's maximum is always set (0 caps at 0, R11) and its add-on always has a threshold (0 = from the first penny)
    projection.platform_fee = {
      rate_bps: String(f.rate_bps),
      minimum: String(f.min_minor),
      maximum: String(f.max_minor),
      add_on_threshold: String(f.surcharge_threshold_minor),
      add_on_rate_bps: String(f.surcharge_bps),
      payer: deal.payer,
    }
  }
  // Bulma has no deal-level fees besides the platform fee
  projection.deal_fees = []
  projection.participants = participants
  return { projection, bookkeeping: { participants: bookkeeping }, errors }
}

export type BuiltRequest = { ok: true; text: string; hash: string; projection: Record<string, unknown> } | { ok: false; errors: string[] }

/** The request file (format §2). Refused when the projection cannot be made, and checked against §2 before it is handed over. */
export function buildRequest(i: { handoffId: string; dealId: string; deal: ProjectionDeal; people: readonly ProjectionPerson[] }): BuiltRequest {
  const p = allocationProjection(i.deal, i.people)
  if (!p.projection) return { ok: false, errors: p.errors }
  const hash = projectionHash(p.projection)
  const request = {
    format: REQUEST_FORMAT,
    handoff_id: i.handoffId,
    deal_id: i.dealId,
    engine: ENGINE,
    projection_hash: hash,
    projection: p.projection,
    bookkeeping: p.bookkeeping,
  }
  const text = JSON.stringify(request, null, 2) + '\n'
  const errors = gotenRefusals(text)
  return errors.length ? { ok: false, errors: errors.map((e) => `Goten would refuse the file: ${e}`) } : { ok: true, text, hash, projection: p.projection }
}

// ---------------------------------------------------------------- final platform fee (C-FEE-2, C-FEE-3)

/** Split `total` in proportion to `weights` by largest remainder, equal remainders to the lower index; sums to `total`. */
export function largestRemainder(total: bigint, weights: readonly bigint[]): bigint[] {
  if (total < 0n || weights.some((w) => w < 0n)) throw new RangeError('largestRemainder needs non-negative amounts')
  const sum = weights.reduce((a, w) => a + w, 0n)
  if (sum === 0n) throw new RangeError('largestRemainder needs a positive total weight')
  const parts = weights.map((w, n) => ({ n, base: (total * w) / sum, rest: (total * w) % sum }))
  let left = total - parts.reduce((a, x) => a + x.base, 0n)
  for (const x of [...parts].sort((a, b) => (a.rest === b.rest ? a.n - b.n : a.rest > b.rest ? -1 : 1))) {
    if (left === 0n) break
    x.base += 1n
    left -= 1n
  }
  return parts.map((x) => x.base)
}

export type FinalFee =
  | { blocked: 'no-participants'; ids: string[] }
  | { blocked: 'platform-fee-exceeds' | 'company-fees-exceed'; ids: string[] }
  | { blocked: null; base: bigint; fee: bigint; shares: bigint[] }

/**
 * C-FEE-2 and C-FEE-3 at close: B = Σ allocated T of the people in the allocation (in joining order), fee = C-FEE-2(B); when
 * investors pay, S split by T by largest remainder, ties to whoever joined first. Blocked when B = 0 (no division), when the
 * fee is above B or any S ≥ T (investors pay, everyone named), or when the company's fee is above what is invested.
 */
export function finalPlatformFee(config: FeeConfig | null, payer: FeePayer, people: ReadonlyArray<{ id: string; target: bigint }>): FinalFee {
  if (people.some((p) => p.target < 1n)) throw new RangeError('only people in the allocation, each with T above 0')
  const base = people.reduce((a, p) => a + p.target, 0n)
  if (base === 0n) return { blocked: 'no-participants', ids: [] }
  const fee = config ? platformFee(config, base) : 0n
  const zero = people.map(() => 0n)
  if (payer === 'company') return fee > base ? { blocked: 'company-fees-exceed', ids: [] } : { blocked: null, base, fee, shares: zero }
  if (payer !== 'investors') return { blocked: null, base, fee, shares: zero }
  if (fee > base) return { blocked: 'platform-fee-exceeds', ids: people.map((p) => p.id) }
  const shares = largestRemainder(
    fee,
    people.map((p) => p.target),
  )
  const over = people.filter((p, n) => shares[n]! >= p.target).map((p) => p.id)
  return over.length ? { blocked: 'platform-fee-exceeds', ids: over } : { blocked: null, base, fee, shares }
}

/** C-ALL-4, C-ALL-6 for one person's own terms: the cash fee on an allocated T (Bulma C-FEE-1 uses the same rounding). */
export function ownFeeOn(target: bigint, fee: LinkFee): bigint {
  if (fee.kind === 'none') return 0n
  if (fee.kind === 'fixed') return fee.minor
  const bps = BigInt(fee.bps)
  return fee.mode === 'deducted' ? mulDivHalfUp(target, bps, BPS - bps) : mulDivHalfUp(target, bps, BPS)
}

// ---------------------------------------------------------------- the result (Goten → Bulma), tech design §8.1 checks 1–5

const BLOCKERS = {
  'no-participants': 'No one can be allocated: the deal cannot close, only be cancelled',
  'company-fees-exceed': 'The fees the company pays are more than the money invested',
  'scale-back-below-minimum': 'After scale-back these people are below the minimum commitment',
  'platform-fee-exceeds': "The platform fee is more than the money invested, or takes someone's whole investment",
} as const
export type BlockerCode = keyof typeof BLOCKERS
const EXCLUSIONS = new Set(['no-funds', 'fees-exceed-receipt', 'below-minimum', 'zero-investment'])

export interface ResultLine {
  id: string
  allocated: boolean
  /** null when allocated. */
  exclusion: string | null
  target: bigint
  ownFee: bigint
  share: bigint
  invested: bigint
  /** The part of allocation_amount handed back by the allocation (C-ALL-7 rounding, or all of it when not allocated). */
  refund: bigint
  /** Equity only; shares × 1,000,000, floor. */
  microShares: bigint | null
  /** Cash this allocation uses: T + own fee (C-FEE-4 after confirming); 0 when not allocated. */
  cashUsed: bigint
}

export interface ResultTotals {
  received: bigint
  invested: bigint
  investorFees: bigint
  platformFee: bigint | null
  refunds: bigint
  companyFees: bigint
  leadInvoice: bigint
  wire: bigint
}

export type ResultRead =
  | { ok: false; errors: string[] }
  | { ok: true; canClose: false; blockers: Array<{ code: BlockerCode; message: string; names: string[] }> }
  | { ok: true; canClose: true; lines: ResultLine[]; totals: ResultTotals }

export interface SentHandoff {
  /** The `allocation_handoff` row the result must belong to. */
  handoffId: string
  /** The engine version that row sent. */
  engine: string
  /** The deal's projection now (allocationProjection), not the one sent: a result for older figures is refused. */
  current: Record<string, unknown>
  /** participation → name, for naming people in blockers. */
  names: ReadonlyMap<string, string>
}

const big = (v: unknown) => BigInt(v as string)

function linkFeeOf(terms: Record<string, unknown>): LinkFee {
  const mode = terms.fee_mode as 'on_top' | 'deducted'
  const f = terms.fee as Record<string, string> | null
  if (f === null) return { kind: 'none' }
  return f.kind === 'rate' ? { kind: 'percent', bps: Number(f.rate_bps), mode } : { kind: 'fixed', minor: BigInt(f.amount!), mode }
}

function feeConfigOf(f: Record<string, string>): FeeConfig {
  return {
    rate_bps: Number(f.rate_bps),
    min_minor: BigInt(f.minimum!),
    max_minor: f.maximum === undefined ? MAX_MINOR : BigInt(f.maximum),
    surcharge_threshold_minor: f.add_on_threshold === undefined ? MAX_MINOR : BigInt(f.add_on_threshold),
    surcharge_bps: f.add_on_rate_bps === undefined ? 0 : Number(f.add_on_rate_bps),
  }
}

/** shares × 1,000,000 = ⌊I (minor units, 2 decimals) × 10^4 × 10^6 ÷ price (micro-units)⌋. */
export const microSharesOf = (invested: bigint, priceMicros: bigint) => (invested * 10_000_000_000n) / priceMicros

/**
 * Tech design §8.1: read Goten's result, whole or not at all, listing every problem; nothing is repaired. Passing is only a
 * proposal: the lead confirms it (R-CLS-03, R-CLS-04) before anything is booked.
 */
export function readResult(text: string, sent: SentHandoff): ResultRead {
  // 1. strict parse, format, fields
  const parsed = parseStrict(text)
  if (!parsed.ok) return { ok: false, errors: [parsed.error] }
  const r = parsed.value
  if (!isObject(r)) return { ok: false, errors: ['The file is not a Goten allocation result.'] }
  const P = new Problems()
  if (r.format !== RESULT_FORMAT) return { ok: false, errors: [`The file is not a Goten allocation result (format must be "${RESULT_FORMAT}").`] }
  const canClose = r.can_close
  if (canClose !== true && canClose !== false) P.add('result.can_close: true or false')
  const head = ['format', 'handoff_id', 'engine', 'projection_hash', 'can_close', 'blockers']
  if (canClose === true) P.fields('result', r, [...head, 'participants', 'totals', 'deal_fees'])
  else P.fields('result', r, head)
  // 2. the same hand-off, engine and current figures
  if (r.handoff_id !== sent.handoffId) P.add('This result is for a different export: import the result of the latest export.')
  if (r.engine !== sent.engine) P.add(`This result was computed with ${String(r.engine)}; the export asked for ${sent.engine}.`)
  if (typeof r.projection_hash !== 'string' || !HASH.test(r.projection_hash)) P.add('result.projection_hash: "sha256:" and 64 lowercase hex digits')
  else if (r.projection_hash !== projectionHash(sent.current)) P.add("The deal's figures changed after this export: export again and recalculate in Goten.")
  const people = (sent.current.participants ?? []) as Array<Record<string, unknown>>
  const ids = new Set(people.map((p) => p.id as string))
  // blockers: listed even on a closing result so that a wrong one is seen
  const blockers: Array<{ code: BlockerCode; message: string; names: string[] }> = []
  if (!Array.isArray(r.blockers)) P.add('result.blockers: must be a list')
  else
    r.blockers.forEach((b, n) => {
      const at = `result.blockers[${n}]`
      if (!isObject(b)) return P.add(`${at}: must be an object`)
      P.fields(at, b, ['code', 'ids'])
      const code = b.code as BlockerCode
      if (typeof b.code !== 'string' || !Object.prototype.hasOwnProperty.call(BLOCKERS, b.code)) P.add(`${at}.code: not a blocker Goten 0.9 writes`)
      if (!Array.isArray(b.ids) || b.ids.some((id) => typeof id !== 'string' || !ids.has(id))) P.add(`${at}.ids: must name people in the export`)
      else {
        const names = (b.ids as string[]).map((id) => sent.names.get(id) ?? id)
        if (BLOCKERS[code]) blockers.push({ code, message: names.length ? `${BLOCKERS[code]}: ${names.join(', ')}.` : `${BLOCKERS[code]}.`, names })
      }
    })
  // 3. blocked: show why, book nothing
  if (canClose === false) {
    if (Array.isArray(r.blockers) && r.blockers.length === 0) P.add('result: a result that cannot close must say why (blockers is empty)')
    return P.list.length ? { ok: false, errors: P.list } : { ok: true, canClose: false, blockers }
  }
  if (Array.isArray(r.blockers) && r.blockers.length) P.add('result: a result that can close has no blockers')
  if (P.list.length) return { ok: false, errors: P.list }
  // 4. one line per person, in order, each identity holding
  const pj = sent.current
  const equity = pj.instrument === 'equity'
  const lines: ResultLine[] = []
  const got = r.participants
  if (!Array.isArray(got) || got.length !== people.length) P.add('result.participants: must list every person in the export, in the same order')
  else
    people.forEach((want, n) => {
      const g = got[n]
      const at = `result.participants[${n}]`
      if (!isObject(g) || g.id !== want.id) return P.add(`${at}: expected "${String(want.id)}" here`)
      const line: ResultLine = {
        id: g.id as string,
        allocated: false,
        exclusion: null,
        target: 0n,
        ownFee: 0n,
        share: 0n,
        invested: 0n,
        refund: 0n,
        microShares: null,
        cashUsed: 0n,
      }
      if (want.decision !== 'allocate') {
        P.fields(at, g, ['id', 'allocated', 'exclusion'])
        if (g.allocated !== false || g.exclusion !== 'not-in-allocation') P.add(`${at}: someone outside the allocation must be "not-in-allocation"`)
        line.exclusion = 'not-in-allocation'
        return lines.push(line)
      }
      const amount = big(want.allocation_amount)
      if (g.allocated === false) {
        P.fields(at, g, ['id', 'allocated', 'exclusion', 'refund'])
        if (typeof g.exclusion !== 'string' || !EXCLUSIONS.has(g.exclusion)) P.add(`${at}.exclusion: not a reason Goten 0.9 writes for this person`)
        P.decimal(`${at}.refund`, g.refund, (x) => x === amount, 'must be the whole amount sent in (allocation_amount)')
        line.exclusion = typeof g.exclusion === 'string' ? g.exclusion : null
        line.refund = amount
        return lines.push(line)
      }
      if (g.allocated !== true) return P.add(`${at}.allocated: true or false`)
      P.fields(at, g, ['id', 'allocated', 'exclusion', 'target', 'own_fee', 'platform_fee_share', 'invested', 'refund', ...(equity ? ['micro_shares'] : [])])
      if (g.exclusion !== null) P.add(`${at}.exclusion: must be null for someone allocated`)
      const keys = ['target', 'own_fee', 'platform_fee_share', 'invested', 'refund', ...(equity ? ['micro_shares'] : [])]
      const before = P.list.length
      for (const k of keys) P.decimal(`${at}.${k}`, g[k])
      if (P.list.length !== before) return
      line.allocated = true
      line.target = big(g.target)
      line.ownFee = big(g.own_fee)
      line.share = big(g.platform_fee_share)
      line.invested = big(g.invested)
      line.refund = big(g.refund)
      line.cashUsed = line.target + line.ownFee
      if (line.target < 1n || line.invested < 1n) P.add(`${at}: someone allocated must have an amount invested above 0`)
      if (amount !== line.target + line.ownFee + line.refund) P.add(`${at}: allocation_amount must equal target + own_fee + refund`)
      if (line.invested !== line.target - line.share) P.add(`${at}: invested must equal target − platform_fee_share`)
      if (line.ownFee !== ownFeeOn(line.target, linkFeeOf(want.terms as Record<string, unknown>)))
        P.add(`${at}.own_fee: does not match this person's own fee terms on their target`)
      if (equity) {
        line.microShares = big(g.micro_shares)
        if (line.microShares !== microSharesOf(line.invested, big(pj.share_price_micros))) P.add(`${at}.micro_shares: does not match invested ÷ share price`)
      }
      lines.push(line)
    })
  // totals and the platform fee, recomputed by Bulma's rules (C-FEE-2, C-FEE-3, Goten C-ALL-9)
  const t = r.totals
  const fee = pj.platform_fee as Record<string, string> | undefined
  const totalKeys = ['received', 'invested', 'investor_fees', 'refunds', 'company_fees', 'lead_invoice', 'wire']
  if (!isObject(t)) P.add('result.totals: must be an object')
  else {
    P.fields('result.totals', t, fee ? [...totalKeys, 'platform_fee', 'platform_fee_payer'] : totalKeys)
    for (const k of [...totalKeys, ...(fee ? ['platform_fee'] : [])]) P.decimal(`result.totals.${k}`, t[k])
    if (fee && t.platform_fee_payer !== fee.payer) P.add('result.totals.platform_fee_payer: must be who pays in the export')
  }
  if (!Array.isArray(r.deal_fees) || r.deal_fees.length !== 0) P.add('result.deal_fees: the export had no deal fees, so this must be []')
  if (P.list.length) return { ok: false, errors: P.list }
  const T = t as Record<string, string>
  const sum = (f: (l: ResultLine) => bigint) => lines.reduce((a, l) => a + f(l), 0n)
  const allocatedLines = lines.filter((l) => l.allocated)
  const totals: ResultTotals = {
    received: big(T.received),
    invested: big(T.invested),
    investorFees: big(T.investor_fees),
    platformFee: fee ? big(T.platform_fee) : null,
    refunds: big(T.refunds),
    companyFees: big(T.company_fees),
    leadInvoice: big(T.lead_invoice),
    wire: big(T.wire),
  }
  const received = people.reduce((a, p) => (p.decision === 'allocate' ? a + big(p.allocation_amount) : a), 0n)
  if (totals.received !== received) P.add('result.totals.received: must be the sum of allocation_amount of the people in the allocation')
  if (totals.invested !== sum((l) => l.invested)) P.add('result.totals.invested: must be the sum of invested')
  if (totals.investorFees !== sum((l) => l.ownFee)) P.add('result.totals.investor_fees: must be the sum of own_fee')
  if (totals.refunds !== sum((l) => l.refund)) P.add('result.totals.refunds: must be the sum of refund')
  const payer = (fee?.payer ?? 'investors') as FeePayer
  const final = allocatedLines.length
    ? finalPlatformFee(
        fee ? feeConfigOf(fee) : null,
        payer,
        allocatedLines.map((l) => ({ id: l.id, target: l.target })),
      )
    : ({ blocked: 'no-participants', ids: [] } as FinalFee)
  // C-FEE-2: B is Σ allocated T, already scaled back to the cap; the split itself is Goten's
  const base = sum((l) => l.target)
  if (pj.cap !== undefined && base > big(pj.cap))
    P.add(`result.participants: the targets add up to ${base}, above the SPV allocation of ${String(pj.cap)}: recalculate in Goten and import again`)
  if (final.blocked !== null) {
    // C-FEE-3: a block names the people it falls on
    const who = final.ids.map((id) => sent.names.get(id) ?? id).join(', ')
    const why =
      final.blocked === 'platform-fee-exceeds'
        ? `the platform fee share would take all of the target of: ${who}`
        : final.blocked === 'company-fees-exceed'
          ? 'the platform fee the company pays is above what is invested'
          : 'nobody is in the allocation'
    P.add(`Goten says the deal can close, but by Bulma's fee rules it cannot (${why}): do not use this result.`)
  } else {
    if (fee && totals.platformFee !== final.fee) P.add(`result.totals.platform_fee: Bulma's fee rules give ${final.fee} on a base of ${final.base}`)
    allocatedLines.forEach((l, n) => {
      if (l.share !== final.shares[n]) P.add(`result.participants: ${sent.names.get(l.id) ?? l.id}'s platform fee share should be ${final.shares[n]}`)
    })
    const company = fee && payer === 'company' ? final.fee : 0n
    const lead = fee && payer === 'lead' ? final.fee : 0n
    if (totals.companyFees !== company) P.add('result.totals.company_fees: must be the platform fee when the company pays, else 0')
    if (totals.leadInvoice !== lead) P.add('result.totals.lead_invoice: must be the platform fee when the lead pays, else 0')
    if (totals.wire !== totals.invested - totals.companyFees) P.add('result.totals.wire: must be invested − company_fees')
  }
  return P.list.length ? { ok: false, errors: P.list } : { ok: true, canClose: true, lines, totals }
}
