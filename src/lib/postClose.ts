// What investors get once the company is paid (PRD R-CLS-05, R-CLS-05.1, R-CLS-05.2; tech design §8.3 end, D5 chunk 6a). Pure:
// the operator's certificate wording and what it must name, each person's certificate and what stops it, when the documents
// go out, and the one slot per investment for a tax document. None of this judges tax relief: the operator uploads what the
// company sends, and the software only says whether it has arrived.
import { money } from './dealSheet.ts'
import { realDate } from './draft.ts'
import { fillText } from './regimePack.ts'

/** The only slots a certificate may use. */
export const CERTIFICATE_SLOTS = [
  'deal_code',
  'company_name',
  'instrument',
  'investor_name',
  'entity_name',
  'invested',
  'shares',
  'share_price',
  'issue_date',
] as const
export type CertificateSlot = (typeof CERTIFICATE_SLOTS)[number]

/** R-CLS-05: what every certificate must name. Shares and price are named too; they read "not applicable" off equity. */
export const CERTIFICATE_REQUIRED: readonly CertificateSlot[] = ['entity_name', 'invested', 'shares', 'share_price', 'issue_date']

export const NOT_EQUITY = 'Not applicable (not equity)'

/** The wording an operator saves, before it is kept as a new version: every required slot present, no slot it does not know. */
export function certificateTemplateProblems(body: string): string[] {
  const out: string[] = []
  const used = new Set([...body.matchAll(/\{([^{}\s]*)\}/g)].map((m) => m[1]!))
  const unknown = [...used].filter((s) => !(CERTIFICATE_SLOTS as readonly string[]).includes(s))
  if (unknown.length) out.push(`Unknown slots: ${unknown.map((s) => `{${s}}`).join(', ')}.`)
  const missing = CERTIFICATE_REQUIRED.filter((s) => !used.has(s))
  if (missing.length) out.push(`A certificate must name ${missing.map((s) => `{${s}}`).join(', ')}.`)
  return out
}

/** Shares × 1,000,000 as shares, exact: 1234500000n reads "1,234.5". */
export function sharesWords(micro: bigint): string {
  const whole = String(micro / 1_000_000n).replace(/\B(?=(\d{3})+$)/g, ',')
  const frac = String(micro % 1_000_000n)
    .padStart(6, '0')
    .replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole
}

/** A price in millionths of the currency unit, exact and never shorter than pence: 1500000n in GBP reads "£1.50". */
export function priceWords(micros: bigint, currency: string): string {
  const pence = money(micros / 10_000n, currency)
  const rest = String(micros % 10_000n)
    .padStart(4, '0')
    .replace(/0+$/, '')
  return rest ? `${pence}${rest}` : pence
}

export interface CertificateFacts {
  dealCode: string
  company: string
  instrument: string
  investorName: string
  entityName: string
  currency: string
  /** `invested` from the valid confirmation, or null. */
  invested: bigint | null
  equity: boolean
  /** Equity: the share price, and whether it is still the placeholder. */
  sharePriceMicros: bigint | null
  pricePlaceholder: boolean
  /** Equity: the person's shares from the confirmation. */
  microShares: bigint | null
  /** YYYY-MM-DD. */
  issueDate: string
}

const blank = (s: string | null | undefined) => typeof s !== 'string' || s.trim().length === 0

/** R-CLS-05 「缺必填字段不能生成」: the fields this person's certificate would be missing, in words. */
export function certificateMissing(f: CertificateFacts): string[] {
  const out: string[] = []
  if (blank(f.entityName)) out.push('who invests (the investing entity)')
  if (f.invested === null || f.invested <= 0n) out.push('the amount invested')
  if (f.equity) {
    if (f.sharePriceMicros === null || f.sharePriceMicros <= 0n || f.pricePlaceholder === true) out.push('the share price')
    if (f.microShares === null || f.microShares <= 0n) out.push('the number of shares')
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.issueDate)) out.push('the date of issue')
  if (blank(f.company)) out.push('the company')
  return out
}

/** The certificate's text, or null when a required field is missing. */
export function certificateText(body: string, f: CertificateFacts): string | null {
  if (certificateMissing(f).length) return null
  return fillText(body, {
    deal_code: f.dealCode,
    company_name: f.company,
    instrument: f.instrument,
    investor_name: f.investorName,
    entity_name: f.entityName,
    invested: money(f.invested!, f.currency),
    shares: f.equity ? sharesWords(f.microShares!) : NOT_EQUITY,
    share_price: f.equity ? priceWords(f.sharePriceMicros!, f.currency) : NOT_EQUITY,
    issue_date: f.issueDate,
  } satisfies Record<CertificateSlot, string>)
}

export interface SendFacts {
  dealState: string
  /** A compliance hold covers the deal (R-CMP-01). */
  held: boolean
  confirmationValid: boolean
  /** The newest certificate wording is the shipped placeholder, and the instance is in the real mode. */
  placeholderInRealMode: boolean
  /** People with a confirmed `invested` > 0. */
  investors: number
  /** Of them, those who already have a certificate. */
  issued: number
  /** Each person who would get no certificate, with what is missing. */
  missing: readonly { name: string; missing: readonly string[] }[]
  /** Of those still to get one, how many certificates would be too long for one PDF once the details are filled in. */
  tooLong: number
}

/**
 * R-CLS-05, stage ⑤: the documents go out once the company is paid (`settled`), all at once: if anyone's certificate cannot
 * be made, nobody's is, and each person is named with what is missing.
 */
export function sendRefusal(f: SendFacts): string | null {
  if (f.dealState !== 'settled') return 'The documents go out once the payout is recorded and the deal is settled.'
  if (f.held) return 'The deal is paused by a compliance hold: no documents now.'
  if (f.confirmationValid !== true) return 'The confirmation of the final amounts is no longer valid.'
  if (f.placeholderInRealMode) return 'Replace the placeholder certificate wording first.'
  if (f.investors <= 0) return 'Nobody invested in this deal.'
  if (f.issued >= f.investors) return 'The documents have already been sent.'
  if (f.missing.length) return `No certificate can be made yet: ${f.missing.map((m) => `${m.name} (missing ${m.missing.join(', ')})`).join('; ')}.`
  if (f.tooLong > 0) return 'The certificate wording is too long once the details are filled in. Ask an admin to save shorter wording.'
  return null
}

/** R-CLS-05: whether every investor has their certificate; `close` needs it. */
export const documentsSent = (investors: number, issued: number) => investors > 0 && issued >= investors

// ---------- R-CLS-05.1: tax documents ----------

export const TAX_KINDS = ['seis3', 'eis3', 'other'] as const
export type TaxKind = (typeof TAX_KINDS)[number]
export type TaxStatus = 'not_yet' | 'expected' | 'ready'

export interface TaxChange {
  status: TaxStatus
  expectedOn: string | null
  hasFile: boolean
}

export interface TaxFacts {
  dealState: string
  /** The person holds a confirmed `invested` > 0. */
  invested: boolean
  /** The slot as it stands now. */
  current: TaxStatus
  today: string
}

/**
 * R-CLS-05.1: the operator's one slot per investment. Once a file has arrived the slot stays arrived (a wrong file is replaced
 * by another); "expected" names a date that has not passed.
 */
export function taxChangeRefusal(f: TaxFacts, ch: TaxChange): string | null {
  if (f.dealState !== 'settled' && f.dealState !== 'closed') return 'Tax documents are added once the company is paid.'
  if (!f.invested) return 'This person holds no investment in this deal.'
  if (ch.status === 'ready') return ch.hasFile ? null : 'Add the file.'
  if (ch.hasFile) return 'A file means the document has arrived.'
  if (f.current === 'ready') return 'This tax document has already arrived. To correct it, add the right file.'
  if (ch.status === 'expected') {
    // a real calendar day (2027-02-31 is not one), so Postgres never sees a date it cannot store
    if (!realDate(ch.expectedOn)) return 'Give the date it is expected.'
    return ch.expectedOn < f.today ? 'The expected date has passed: give a later one.' : null
  }
  return f.current === 'not_yet' ? 'Nothing to change.' : null
}

/** Only a document that arrives tells the investor, a corrected file too (a transactional mail with fixed words). */
export const taxMail = (ch: TaxChange) => ch.status === 'ready'

// ---- Closing the deal and the view after it (R-CLS-02 stage ⑤, R-ADM-12, R-ADM-13; D5 chunk 6b) ----

/** `tasksOpen` for `close`: stages before ⑤ not done. Stage ⑤ ends with the close itself; no list at all cannot be checked. */
export function tasksOpen(tasks: ReadonlyArray<{ stage: string; done: boolean }> | null): number | undefined {
  if (!tasks || tasks.length === 0) return undefined
  return tasks.filter((t) => t.stage !== 'documents' && t.done !== true).length
}

/** The figures are final from the payout on: the view after closing is there in `settled` and `closed`. */
export const afterCloseRefusal = (dealState: string): string | null =>
  dealState === 'settled' || dealState === 'closed' ? null : 'This view is there once the company has been paid.'

/** R-ADM-13 (PRD v0.35): the company's signed investment agreement goes in once the company is paid, by a reviewer with no stake. */
export const agreementRefusal = (dealState: string): string | null =>
  dealState === 'settled' || dealState === 'closed' ? null : 'The signed agreement is added once the company has been paid.'

/** One person's final fees: their own fee and their part of the platform fee (C-FEE-4, from the confirmation). */
export const finalFees = (ownFee: bigint, platformShare: bigint) => ownFee + platformShare

/**
 * PRD §5.6, R-KYC-04 (D5 chunk 6c): the first version has no exit flow, so an admin records when someone stopped holding an
 * investment; their retention clock starts then. Only an investment the payout made, and only once.
 */
export function holdingEndRefusal(p: { dealState: string; invested: bigint | null; holdingEnded: boolean }): string | null {
  if (p.dealState !== 'settled' && p.dealState !== 'closed') return 'An investment is held once the company has been paid.'
  if (p.invested === null || p.invested <= 0n) return 'Nothing was invested here, so nothing is held.'
  if (p.holdingEnded) return 'The end of holding is already recorded.'
  return null
}
