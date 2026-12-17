// For the demo seed and the tests only: Goten's own engine (decision K: `@vegeta/deal-calc`, pinned in `vendor/goten/`) turning an exported allocation
// request into a result file by the steps Goten's page takes: hash the projection, parse and check the request, allocate,
// write the result. An ordinary deal's allocation is exported and imported by a person (R-CLS-03). The stand-in in `testing/gotenStandIn.ts` stays for screens that need a result Goten would not give.
import { allocate } from '@vegeta/deal-calc/allocation'
import { buildResult, hashProjection, parseRequest } from '@vegeta/deal-calc/handoff'
import type { Currency } from '@vegeta/deal-calc/money'

export async function realGoten(requestText: string): Promise<string> {
  const raw = JSON.parse(requestText) as { projection: { currency: Currency } }
  const hash = await hashProjection(raw.projection)
  const o = parseRequest(requestText, { currency: raw.projection.currency, currencyLocked: false, hash })
  if (!o.ok) throw new Error(`Goten refuses the request: ${o.errors.join('; ')}`)
  const a = allocate(o.value.input)
  if (!a.ok) throw new Error(`Goten cannot allocate: ${JSON.stringify(a.errors)}`)
  return buildResult(o.value, a.result)
}
