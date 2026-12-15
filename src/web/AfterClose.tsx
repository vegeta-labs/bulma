// D5 on screen, once the company is paid (D5 chunk 6s5): a reviewer sends the documents (R-CLS-05), keeps each investor's tax
// document slot (R-CLS-05.1), adds the company's signed agreement and closes the deal (R-CLS-02 stage ⑤, R-ADM-13); the lead's view
// after closing (R-ADM-13); the investor's own documents and one download of all of them (R-CLS-05.2); and for an admin the
// certificate wording and the end of each holding (R-KYC-04). Nothing here judges: the server decides and says why not.
import { useState, type ChangeEvent, type FormEvent } from 'react'
import { money } from '../lib/dealSheet.ts'
import { bpsToPercent } from '../lib/pounds.ts'
import { api, uploadFile } from './api.ts'
import { fileLink, today } from './browser.ts'
import { useData } from './DealShared.tsx'
import { Problem, useRun } from './Investor.tsx'

const words = (o: Record<string, string>): Record<string, string> => Object.assign(Object.create(null) as Record<string, string>, o)
const amount = (m: string, c: string) => money(BigInt(m), c)
const day = (d: string) => d.slice(0, 10)

export const TAX_KIND_WORDS = words({ seis3: 'SEIS3 certificate', eis3: 'EIS3 certificate', other: 'Other tax document' })
const TAX_STATUS_WORDS = words({ not_yet: 'Not yet', expected: 'Expected', ready: 'Arrived' })
const AFTER_CLOSE = ['settled', 'closed']

interface TaxSlot {
  kind: string
  status: 'not_yet' | 'expected' | 'ready'
  expected_on: string | null
}
const taxWords = (t: TaxSlot) =>
  t.status === 'expected' && t.expected_on
    ? `${TAX_KIND_WORDS[t.kind] ?? t.kind}: expected on ${t.expected_on}`
    : `${TAX_KIND_WORDS[t.kind] ?? t.kind}: ${TAX_STATUS_WORDS[t.status] ?? t.status}`

interface AgreementRef {
  name: string
  added_at: string
}

// ---------- the reviewer ----------

interface DocRow {
  participation: string
  investor: string
  entity: string
  invested_minor: string
  certificate: { issued_on: string } | null
  missing: string[]
  tax_document: TaxSlot
}
interface Documents {
  state: string
  can_send: boolean
  refusal: string | null
  template: { version: number; placeholder: boolean } | null
  documents_sent: boolean
  signed_agreement: AgreementRef | null
  investors: DocRow[]
}

/** One investor's tax document slot: not yet, expected on a day, or arrived with its file (which tells the investor). */
function TaxSlotForm({ row, onDone }: { row: DocRow; onDone: (said: string) => void }) {
  const t = row.tax_document
  const [kind, setKind] = useState(t.kind)
  const [status, setStatus] = useState<'not_yet' | 'expected'>(t.status === 'expected' ? 'expected' : 'not_yet')
  const [on, setOn] = useState(t.expected_on ?? '')
  const { error, run } = useRun()
  const pid = row.participation
  const save = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => {
      await api(`/api/review/participations/${pid}/tax-document`, 'POST', { kind, status, ...(status === 'expected' ? { expected_on: on } : {}) })
      onDone(`${row.entity || row.investor}: the tax document is saved as ${status === 'expected' ? `expected on ${on}` : 'not yet'}.`)
    })
  }
  const add = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    void run(async () => {
      await uploadFile(`/api/review/participations/${pid}/tax-document/file?${new URLSearchParams({ kind, name: file.name })}`, file)
      onDone(`${row.entity || row.investor}: the tax document has arrived and the investor is told.`)
    })
  }
  return (
    <div data-testid="tax-slot">
      <p>
        Tax document: <span data-testid="tax-status">{taxWords(t)}</span>
        {t.status === 'ready' && (
          <>
            {' · '}
            <a {...fileLink(`/api/review/participations/${pid}/tax-document/file`)}>Open the file</a>
          </>
        )}
      </p>
      <label>
        Kind
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          {Object.entries(TAX_KIND_WORDS).map(([k, w]) => (
            <option key={k} value={k}>
              {w}
            </option>
          ))}
        </select>
      </label>
      {t.status !== 'ready' && (
        <form onSubmit={save}>
          <fieldset>
            <legend>Where it is</legend>
            <label className="check">
              <input type="radio" name={`tax-${pid}`} checked={status === 'not_yet'} onChange={() => setStatus('not_yet')} /> Not yet
            </label>
            <label className="check">
              <input type="radio" name={`tax-${pid}`} checked={status === 'expected'} onChange={() => setStatus('expected')} /> Expected on a day
            </label>
          </fieldset>
          {status === 'expected' && (
            <label>
              Expected on
              <input type="date" min={today()} value={on} onChange={(e) => setOn(e.target.value)} />
            </label>
          )}
          <button type="submit" className="secondary" disabled={status === 'expected' && !on}>
            Save where it is
          </button>
        </form>
      )}
      <label>
        {t.status === 'ready' ? 'Add the right file, if this one is wrong (PDF, PNG or JPEG)' : 'Add the file once it arrives (PDF, PNG or JPEG)'}
        <input type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={add} />
      </label>
      <p className="hint">Adding the file marks it as arrived and sends the investor an email that names no company, amount or person.</p>
      <Problem error={error} />
    </div>
  )
}

function AgreementUpload({ dealId, current, onDone }: { dealId: string; current: AgreementRef | null; onDone: (said: string) => void }) {
  const { error, run } = useRun()
  const add = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    void run(async () => {
      await uploadFile(`/api/review/deals/${dealId}/signed-agreement?${new URLSearchParams({ name: file.name })}`, file)
      onDone('The signed agreement is added. The lead and the investors can download it.')
    })
  }
  return (
    <div data-testid="review-agreement">
      <h3>The company's signed investment agreement</h3>
      {current ? (
        <p data-testid="agreement-added">
          <a {...fileLink(`/api/review/deals/${dealId}/signed-agreement`)}>{current.name}</a> <span className="hint">added on {day(current.added_at)}</span>
        </p>
      ) : (
        <p className="hint" data-testid="agreement-none">
          Not added yet.
        </p>
      )}
      <label>
        {current ? 'Add a newer file (it replaces this one on screen; the older stays on record)' : 'Add the signed agreement (PDF, PNG or JPEG)'}
        <input type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={add} />
      </label>
      <p className="hint">The lead and the people who invested see it. People who did not invest do not.</p>
      <Problem error={error} />
    </div>
  )
}

/** On `/review/:id` once the company is paid: the documents, each tax document, the signed agreement, then closing the deal. */
export function ReviewAfterClose({ dealId, state, currency, onChange }: { dealId: string; state: string; currency: string; onChange: () => void }) {
  const open = AFTER_CLOSE.includes(state)
  const { data, error: loadError, reload } = useData<Documents>(open ? `/api/review/deals/${dealId}/documents` : null)
  const [said, setSaid] = useState('')
  const [sure, setSure] = useState(false)
  const { error, run } = useRun()
  if (!open) return null
  const done = async (words: string) => {
    setSaid(words)
    await reload()
  }
  const act = (call: () => Promise<unknown>, words: string) =>
    void run(async () => {
      setSaid('')
      await call()
      setSure(false)
      await done(words)
      onChange()
    })
  return (
    <section className="card" data-testid="review-after-close">
      <h2>After the payout</h2>
      {!!loadError && !data && <Problem error={loadError} />}
      {data && (
        <>
          <h3>Documents for the investors</h3>
          {data.template?.placeholder && (
            <p className="warning" data-testid="certificate-placeholder">
              The certificate wording is still the placeholder (version {data.template.version}). An admin replaces it.
            </p>
          )}
          <p data-testid="documents-sent">{data.documents_sent ? 'Every investor has their certificate.' : 'Not every investor has their certificate yet.'}</p>
          <ul className="list stacked">
            {data.investors.map((r) => (
              <li key={r.participation} data-testid="document-row">
                <strong>{r.entity || r.investor}</strong> <span className="hint">{r.investor}</span>
                <p>Invested: {amount(r.invested_minor, currency)}</p>
                <p data-testid="certificate-status">
                  {r.certificate
                    ? `Certificate sent on ${r.certificate.issued_on}`
                    : r.missing.length
                      ? `No certificate can be made yet: missing ${r.missing.join(', ')}`
                      : 'Certificate not sent yet'}
                </p>
                <TaxSlotForm key={`${r.tax_document.status}-${r.tax_document.kind}-${r.tax_document.expected_on ?? ''}`} row={r} onDone={(w) => void done(w)} />
              </li>
            ))}
          </ul>
          {state === 'settled' &&
            (data.can_send ? (
              <>
                <p className="hint">Each investor gets their certificate and an email to download their documents and keep a copy.</p>
                <button type="button" onClick={() => act(() => api(`/api/review/deals/${dealId}/documents/send`, 'POST', {}), 'The documents are sent.')}>
                  Send the documents
                </button>
              </>
            ) : (
              data.refusal && (
                <p className="notice" data-testid="documents-refusal">
                  {data.refusal}
                </p>
              )
            ))}
          <AgreementUpload dealId={dealId} current={data.signed_agreement} onDone={(w) => void done(w)} />
        </>
      )}
      {state === 'settled' && (
        <div data-testid="close-deal">
          <h3>Close the deal</h3>
          <p className="hint">
            Closing is the last step: it ends the documents stage and tells the lead. After it, the lead writes only company updates to the investors.
          </p>
          {sure ? (
            <div className="row">
              <button type="button" onClick={() => act(() => api(`/api/review/deals/${dealId}/close`, 'POST', {}), 'The deal is closed.')}>
                Yes, close the deal
              </button>
              <button type="button" className="secondary" onClick={() => setSure(false)}>
                Not now
              </button>
            </div>
          ) : (
            <button type="button" className="secondary" onClick={() => setSure(true)}>
              Close the deal
            </button>
          )}
        </div>
      )}
      {said && (
        <p role="status" data-testid="after-close-said">
          {said}
        </p>
      )}
      <Problem error={error} />
    </section>
  )
}

// ---------- the lead ----------

interface AfterCloseView {
  state: string
  can_invite: boolean
  people: {
    participation: string
    investor: string
    entity: string
    received_minor: string
    final_fees_minor: string
    invested_minor: string
    carry_bps: number | null
  }[]
  totals: { received_minor: string; final_fees_minor: string; invested_minor: string }
  signed_agreement: AgreementRef | null
  company_updates: boolean
}

/** On the lead's deal page once the company is paid: each investor's final figures, the totals and the signed agreement. */
export function LeadAfterClose({ dealId, state, currency }: { dealId: string; state: string; currency: string }) {
  const open = AFTER_CLOSE.includes(state)
  const { data, error } = useData<AfterCloseView>(open ? `/api/deals/${dealId}/after-close` : null)
  if (!open) return null
  return (
    <section className="card" data-testid="lead-after-close">
      <h2>{state === 'closed' ? 'The deal is closed' : 'The company is paid'}</h2>
      {!!error && !data && <Problem error={error} />}
      {data && (
        <>
          {!data.can_invite && <p className="hint">No more invitations: the deal is no longer live.</p>}
          <ul className="list stacked">
            {data.people.map((p) => (
              <li key={p.participation} data-testid="after-close-row">
                <strong>{p.entity || p.investor}</strong> <span className="hint">{p.investor}</span>
                <dl className="details">
                  <div>
                    <dt>Received</dt>
                    <dd data-testid="row-received">{amount(p.received_minor, currency)}</dd>
                  </div>
                  <div>
                    <dt>Final fees</dt>
                    <dd data-testid="row-fees">{amount(p.final_fees_minor, currency)}</dd>
                  </div>
                  <div>
                    <dt>Final investment</dt>
                    <dd data-testid="row-invested">{amount(p.invested_minor, currency)}</dd>
                  </div>
                  <div>
                    <dt>Carry</dt>
                    <dd data-testid="row-carry">{p.carry_bps === null ? 'None' : `${bpsToPercent(p.carry_bps)}%`}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
          <dl className="details" data-testid="after-close-totals">
            <div>
              <dt>Received in all</dt>
              <dd data-testid="total-received">{amount(data.totals.received_minor, currency)}</dd>
            </div>
            <div>
              <dt>Fees in all</dt>
              <dd data-testid="total-fees">{amount(data.totals.final_fees_minor, currency)}</dd>
            </div>
            <div>
              <dt>Invested in all</dt>
              <dd data-testid="total-invested">{amount(data.totals.invested_minor, currency)}</dd>
            </div>
          </dl>
          <h3>Files</h3>
          {data.signed_agreement ? (
            <p data-testid="lead-agreement">
              <a {...fileLink(`/api/deals/${dealId}/signed-agreement`)}>Signed agreement: {data.signed_agreement.name}</a>{' '}
              <span className="hint">added on {day(data.signed_agreement.added_at)}</span>
            </p>
          ) : (
            <p className="hint">The operator has not added the company's signed agreement yet.</p>
          )}
          {data.company_updates && <p className="hint">Write company updates to the investors under “Messages to investors” below.</p>}
        </>
      )}
    </section>
  )
}

// ---------- the investor ----------

interface MyDocs {
  signed_deal_sheet: boolean
  signed_agreement: AgreementRef | null
  certificate: { issued_on: string } | null
  tax_document: TaxSlot
  keep_a_copy: string | null
}

/** The person's own files for one investment, whatever their statement or a hold (canSeeOwnExecutedDocs), and all of them at once. */
export function MyInvestmentDocuments({ participation }: { participation: string }) {
  const { data, error } = useData<MyDocs>(`/api/my/participations/${participation}/documents`)
  if (!data) return error ? <Problem error={error} /> : null
  const base = `/api/my/participations/${participation}`
  const any = data.signed_deal_sheet || data.signed_agreement || data.certificate || data.tax_document.status === 'ready'
  return (
    <div data-testid="my-investment-documents">
      <h3>Your documents</h3>
      {data.keep_a_copy && (
        <p className="notice" data-testid="keep-a-copy">
          {data.keep_a_copy}
        </p>
      )}
      <ul className="list">
        {data.certificate && (
          <li>
            <a {...fileLink(`${base}/certificate`)}>Investment certificate</a> <span className="hint">issued on {data.certificate.issued_on}</span>
          </li>
        )}
        {data.signed_deal_sheet && (
          <li>
            <a {...fileLink(`${base}/signed`)}>Signed deal sheet</a>
          </li>
        )}
        {data.signed_agreement && (
          <li>
            <a {...fileLink(`${base}/signed-agreement`)}>The company's signed agreement</a> <span className="hint">{data.signed_agreement.name}</span>
          </li>
        )}
        <li data-testid="my-tax-document">
          {data.tax_document.status === 'ready' ? (
            <a {...fileLink(`${base}/tax-document`)}>{TAX_KIND_WORDS[data.tax_document.kind] ?? 'Tax document'}</a>
          ) : (
            <span>
              Tax document:{' '}
              {data.tax_document.status === 'expected' && data.tax_document.expected_on ? `expected on ${data.tax_document.expected_on}` : 'not yet'}
            </span>
          )}
        </li>
      </ul>
      {any && <a {...fileLink(`${base}/documents/all`)}>Download all your documents for this investment</a>}
    </div>
  )
}

// ---------- the admin ----------

/** R-CLS-05: the operator's certificate wording, saved as a new version; it is approved like the deal sheet (R-CMP-02). */
export function CertificateTemplateSection() {
  const { data, reload } = useData<{ template: { version: number; body: string; is_placeholder: boolean } | null; slots: string[]; required: string[] }>(
    '/api/admin/templates/certificate',
  )
  const [body, setBody] = useState<string | null>(null)
  const [saved, setSaved] = useState('')
  const { error, run } = useRun()
  if (!data) return null
  const text = body ?? data.template?.body ?? ''
  const save = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => {
      setSaved('')
      const r = await api<{ version: number }>('/api/admin/templates/certificate', 'PUT', { body: text })
      setBody(null)
      setSaved(`Saved as version ${r.version}. An approver approves it before certificates use it in the real mode.`)
      await reload()
    })
  }
  return (
    <form className="card" onSubmit={save} data-testid="certificate-template">
      <h2>Investment certificate</h2>
      {data.template?.is_placeholder && <p className="warning">This is placeholder text. The real mode sends no certificate with it.</p>}
      <p className="hint">Slots: {data.slots.map((s) => `{${s}}`).join(' ')}</p>
      <p className="hint">Every certificate must name {data.required.map((s) => `{${s}}`).join(', ')}.</p>
      <label>
        Text (version {data.template?.version ?? 0})
        <textarea rows={10} aria-label="Certificate text" value={text} onChange={(e) => setBody(e.target.value)} />
      </label>
      <button type="submit" className="secondary">
        Save as a new version
      </button>
      {saved && <p role="status">{saved}</p>}
      <Problem error={error} />
    </form>
  )
}

interface Holding {
  participation: string
  entity: string
  invested_minor: string
  holding_ended_at: string | null
}

/** §5.6, R-KYC-04: who still holds this deal's investment; recording that a holding ended starts that person's retention clock. */
export function Holdings({ dealId, state, currency }: { dealId: string; state: string | null; currency: string }) {
  const open = state !== null && AFTER_CLOSE.includes(state)
  const { data, error: loadError, reload } = useData<{ people: Holding[] }>(open ? `/api/admin/deals/${dealId}/holdings` : null)
  const [sure, setSure] = useState<string | null>(null)
  const { error, run } = useRun()
  if (!open) return null
  return (
    <section className="card" data-testid="holdings">
      <h2>Holdings</h2>
      <p className="hint">
        Records are kept while someone still holds the investment. Record the end of a holding only once you know it, for example after a sale or a write-off.
        It is recorded once and cannot be undone: the retention period starts from it.
      </p>
      {!!loadError && !data && <Problem error={loadError} />}
      <ul className="list stacked">
        {data?.people.map((h) => (
          <li key={h.participation} data-testid="holding">
            <strong>{h.entity}</strong> <span className="hint">invested {amount(h.invested_minor, currency)}</span>
            {h.holding_ended_at ? (
              <p data-testid="holding-status">Holding ended on {day(h.holding_ended_at)}</p>
            ) : (
              <>
                <p data-testid="holding-status">Still held</p>
                {sure === h.participation ? (
                  <div className="row">
                    <button
                      type="button"
                      className="danger"
                      onClick={() =>
                        void run(async () => {
                          await api(`/api/admin/participations/${h.participation}/holding-ended`, 'POST', {})
                          setSure(null)
                          await reload()
                        })
                      }
                    >
                      Yes, the holding has ended
                    </button>
                    <button type="button" className="secondary" onClick={() => setSure(null)}>
                      Not now
                    </button>
                  </div>
                ) : (
                  <button type="button" className="secondary" onClick={() => setSure(h.participation)}>
                    Record that the holding ended
                  </button>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      <Problem error={error} />
    </section>
  )
}
