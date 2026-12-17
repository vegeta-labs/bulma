// What the static demo reads (plan 05 §5.2): each answer the screens got, by view and request; the keys live in
// src/demo/snapshot.ts, shared with the static build. Pure functions only, so the rules for keys, secrets and allowed fields
// are tested on their own (scripts/demo-export/record.test.ts).

import { createHash } from 'node:crypto'

import { demoScenario } from '../../src/demo/scenario.ts'
import { canonical, getKey, postKey, type Snapshot } from '../../src/demo/snapshot.ts'

export { canonical, getKey, postKey, type Answer, type Snapshot, type View } from '../../src/demo/snapshot.ts'

/**
 * Every secret the export saw (session values, CSRF values, link tokens) becomes a fixed stand-in that works nowhere, in keys
 * and values alike, longest first so a secret inside another is not half replaced (plan §5.7).
 */
export function replaceSecrets<T>(value: T, secrets: ReadonlyMap<string, string>): T {
  const order = [...secrets.keys()].filter((s) => s.length >= 8).sort((a, b) => b.length - a.length)
  if (secrets.size !== order.length) throw new Error('a secret shorter than 8 characters cannot be replaced safely')
  const swap = (s: string) => order.reduce((acc, secret) => acc.split(secret).join(secrets.get(secret)!), s)
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return swap(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [swap(k), walk(x)]))
    return v
  }
  return walk(value) as T
}

/** `token=` values in any string of an answer: links the screens show carry them. */
export function tokensIn(value: unknown): string[] {
  const found = new Set<string>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(/[?&]token=([A-Za-z0-9_\-.~%]+)/g)) found.add(decodedOrAsIs(m[1]!))
      // a link inside another link's query is percent-encoded once (`?next=%2Finvite%3Ftoken%3D…`); its value is cut at the
      // encoded `&` and decoded twice
      for (const m of v.matchAll(/%(?:3F|26)token%3D([A-Za-z0-9_\-.~%]+?)(?=%26|[^A-Za-z0-9_\-.~%]|$)/gi)) found.add(decodedOrAsIs(decodedOrAsIs(m[1]!)))
    } else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(value)
  return [...found]
}

/**
 * The link tokens in the mails the sandbox kept, the closed deal's company's and controller's among them (plan §8.7): neither
 * has an account, so nothing else the export holds names their links. Stops if either is missing, rather than not look for it.
 */
export function mailedTokens(bodies: readonly string[]): string[] {
  for (const page of ['investee', 'controller']) if (!bodies.some((b) => new RegExp(`/${page}\\?token=[^\\s&]`).test(b))) throw new Error(`no mail holds a /${page} link`)
  return tokensIn(bodies)
}

/**
 * A link the export leaves out (plan §8.7): one download of all an investment's files is a ZIP, which the archive's scan cannot
 * read. The pack's link leads to "not in the demo"; each file has its own link beside it.
 */
export const notTaken = (href: string) => /^\/api\/my\/participations\/[^/?]+\/documents\/all$/.test(href)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Field names in JSON answers that are not on the list (plan §5.7: the snapshot's fields are a whitelist). Ids as keys pass. */
export function unknownFields(value: unknown, allowed: ReadonlySet<string>): string[] {
  const out = new Set<string>()
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        if (!UUID.test(k) && !allowed.has(k)) out.add(k)
        walk(x)
      }
  }
  walk(value)
  return [...out].sort()
}

const EXTENSION: Record<string, string> = { 'application/pdf': '.pdf', 'text/csv': '.csv', 'application/json': '.json', 'image/png': '.png', 'image/jpeg': '.jpg' }

/**
 * Where a file goes in the pack (plan §5.3): `files/<32 hex of its sha256>/<name>`. The folder keeps files of one name apart
 * (four evidence packs); the name is the server's, cut to letters, digits, dot, dash and underscore and given its type's
 * extension, so a link without a `download` name still saves under it.
 */
export function filePath(bytes: Uint8Array, type: string, name?: string): string {
  const ext = EXTENSION[type] ?? '.bin'
  const base = (name ?? 'file').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 80) || 'file'
  return `files/${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}/${base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`}`
}

const decodedOrAsIs = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** `%xx` written as the character, leaving any other `%` alone (a malformed one does not throw). */
// each run of `%xx` is decoded as UTF-8 bytes, so `Caf%C3%A9` reads `Café` (Codex P r2 #5); an escape that is not one is left
export const percentDecoded = (s: string) =>
  s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => Buffer.from(run.replace(/%/g, ''), 'hex').toString('utf8'))

/** The column names of a CSV's first line that are not on the list (plan §5.7, as for JSON). */
export function csvFields(text: string, allowed: ReadonlySet<string>): string[] {
  const head = (text.split(/\r?\n/, 1)[0] ?? '').split(',').map((c) => c.trim().replace(/^"(.*)"$/, '$1'))
  return [...new Set(head.filter((c) => !allowed.has(c)))].sort()
}

/** The secrets a file's text still holds (plan §5.7): the export stops on any, a PDF's printed link included. */
// as written and with `%xx` decoded once, as the archive's scan reads it (Codex P r3 #5)
export function secretsIn(text: string, secrets: Iterable<string>): string[] {
  const decoded = percentDecoded(text)
  return [...secrets].filter((s) => text.includes(s) || decoded.includes(s))
}

/**
 * Where the recorded screens differ from the shared scenario (plan §3): the lead's totals, the four rows (status, days at the
 * step, amounts), Goku's amount to pay, the £10,000 quote and the payment check; then the closed deal. The export stops on any.
 */
export function scenarioProblems(snap: Snapshot, ids: { live: string; closed: string; closedOn: string }): string[] {
  const wrong: string[] = []
  const want = (what: string, got: unknown, expected: unknown) => got === expected || wrong.push(`${what}: ${String(got)}, expected ${String(expected)}`)
  const panel = snap.get[getKey('lead', `/api/deals/${ids.live}/panel`)]?.body as
    { metrics: Record<string, string>; rows: Array<{ name: string; status: string; days: number | null; commitment_minor: string }> } | undefined
  if (!panel) return ["the lead's investor list was not read"]
  const s = demoScenario
  want('committed', panel.metrics.committed_minor, String(s.investors.reduce((n, x) => n + x.commitmentMinor, 0n)))
  want('received', panel.metrics.received_minor, '1530000')
  want('lead fees', panel.metrics.lead_fees_minor, '30000')
  const status = { kyc_in_review: 'verifying', to_sign: 'to_sign', to_pay: 'to_pay', funded: 'funded' } as const
  want('rows', panel.rows.map((r) => r.name).join(', '), 'Son Goku, Yamcha, Krillin, Tien')
  for (const x of s.investors) {
    const r = panel.rows.find((row) => row.name === x.name)
    want(`${x.name} status`, r?.status, status[x.stage])
    want(`${x.name} days`, r?.days, x.daysAtStep)
    want(`${x.name} commitment`, r?.commitment_minor, String(x.commitmentMinor))
  }
  const pay = Object.entries(snap.get).find(([key]) => /^investor GET \/api\/my\/participations\/[^/]+\/instructions$/.test(key))?.[1].body as
    { due_minor?: string; received_minor?: string } | undefined
  want("Goku's amount to pay", pay?.due_minor, '1020000')
  const quote = snap.post[postKey('investor', `/api/my/deals/${ids.live}/quote`, { commitment_minor: '1000000' })]?.body as { due_minor?: string } | undefined
  want('quote for £10,000.00', quote?.due_minor, '1020000')
  const check = Object.entries(snap.get).find(([key]) => key.startsWith('investor GET /api/instructions/verify?token=demo-'))?.[1].body as
    { valid?: boolean } | undefined
  want('payment details check', check?.valid, true)
  return [...wrong, ...closedDealProblems(snap, ids)]
}

/**
 * The closed deal as the three pages show it (plan §8.2, §8.7), against the figures worked by hand in the scenario: each
 * person's amounts and shares, five stages done, the release sheet two people signed off with the fictional account, one
 * payout in order on the closing day, and Goku's own record with the three files to download.
 */
function closedDealProblems(snap: Snapshot, { closed, closedOn }: { closed: string; closedOn: string }): string[] {
  const wrong: string[] = []
  const want = (what: string, got: unknown, expected: unknown) =>
    got === expected || wrong.push(`closed deal, ${what}: ${String(got)}, expected ${String(expected)}`)
  const body = <T>(view: 'investor' | 'lead' | 'reviewer', url: string) => snap.get[getKey(view, url)]?.body as T | undefined
  const d = demoScenario.closedDeal
  const bank = canonical(d.bank)
  const people = d.investors.map((h) => ({ ...h, name: demoScenario.investors.find((x) => x.mailbox === h.mailbox)!.name }))
  const names = people.map((p) => p.name).join(', ')
  const sum = (f: (p: (typeof people)[number]) => bigint) => String(people.reduce((n, p) => n + f(p), 0n))

  const final = body<{ wire_minor?: string; lines?: Array<{ name: string; invested_minor: string; micro_shares: string }> }>(
    'lead',
    `/api/deals/${closed}/final-amounts`,
  )
  want('final amounts', final?.lines?.map((l) => l.name).join(', '), names)
  want('amount for the company', final?.wire_minor, String(d.wireMinor))
  const after = body<{
    state?: string
    people?: Array<{ investor: string; received_minor: string; final_fees_minor: string; invested_minor: string }>
    totals?: { received_minor: string; final_fees_minor: string; invested_minor: string }
  }>('lead', `/api/deals/${closed}/after-close`)
  want('state', after?.state, 'closed')
  want('people', after?.people?.map((p) => p.investor).join(', '), names)
  for (const p of people) {
    const l = final?.lines?.find((x) => x.name === p.name)
    want(`${p.name} invested`, l?.invested_minor, String(p.commitmentMinor))
    want(`${p.name} shares`, l?.micro_shares, String(p.shares * 1_000_000n))
    const a = after?.people?.find((x) => x.investor === p.name)
    want(`${p.name} received`, a?.received_minor, String(p.receivedMinor))
    want(`${p.name} invested, after closing`, a?.invested_minor, String(p.commitmentMinor))
    want(`${p.name} lead fee`, a?.final_fees_minor, String(p.receivedMinor - p.commitmentMinor))
  }
  want('total received', after?.totals?.received_minor, sum((p) => p.receivedMinor))
  want('total lead fees', after?.totals?.final_fees_minor, sum((p) => p.receivedMinor - p.commitmentMinor))
  want('total invested', after?.totals?.invested_minor, sum((p) => p.commitmentMinor))

  for (const [view, url] of [
    ['lead', `/api/deals/${closed}/closing-tasks`],
    ['reviewer', `/api/review/deals/${closed}/closing-tasks`],
  ] as const) {
    const t = body<{ tasks?: Array<{ stage: string; status: string }>; bank_account?: { current?: { account_fields?: object } } }>(view, url)
    want(
      `stages (${view})`,
      t?.tasks?.map((x) => `${x.stage} ${x.status}`).join(', '),
      'amounts done, company_papers done, signing done, payout done, documents done',
    )
    want(`company account (${view})`, canonical(t?.bank_account?.current?.account_fields ?? null), bank)
  }
  const sheet = body<{ sheet?: { status: string; amount_minor: string; account_fields: object; prepared_by: string; approved_by: string } }>(
    'reviewer',
    `/api/review/deals/${closed}/release-sheet`,
  )?.sheet
  want('release sheet', sheet?.status, 'approved')
  want('release sheet amount', sheet?.amount_minor, String(d.wireMinor))
  want('release sheet account', canonical(sheet?.account_fields ?? null), bank)
  want('release sheet signed off by two people', Boolean(sheet?.approved_by && sheet.prepared_by !== sheet.approved_by), true)
  const paid = body<{ payouts?: Array<{ amount_minor: string; paid_on: string; exception: string }> }>('reviewer', `/api/review/deals/${closed}/payouts`)?.payouts
  want('payouts', paid?.map((p) => `${p.amount_minor} on ${p.paid_on}, exception ${p.exception}`).join('; '), `${String(d.wireMinor)} on ${closedOn}, exception none`)

  const goku = people[0]!
  const mine = body<{ investment_records?: Array<{ participation: string; invested_minor: string; micro_shares: string; share_price_micros: string }> }>(
    'investor',
    `/api/my/deals/${closed}`,
  )?.investment_records
  want('own records', mine?.length, 1)
  want('own investment', mine?.[0]?.invested_minor, String(goku.commitmentMinor))
  want('own shares', mine?.[0]?.micro_shares, String(goku.shares * 1_000_000n))
  // pence to micros of a pound, by the share
  want('own share price', mine?.[0]?.share_price_micros, String((goku.commitmentMinor * 10_000n) / goku.shares))
  for (const f of ['certificate', 'signed', 'signed-agreement'])
    want(`own file ${f}`, snap.get[getKey('investor', `/api/my/participations/${mine?.[0]?.participation ?? ''}/${f}`)]?.file?.type, 'application/pdf')
  return wrong
}
