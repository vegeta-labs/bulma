// D5 on screen: the hand-off to Goten and the final amounts (R-CLS-03, R-CLS-04, R-CLS-01.3), the investor's own record once
// they are confirmed, and the refunds the confirmation leaves, as one batch with a second person (R-OPS-06, C-FEE-4). A reviewer
// exports the allocation and reads Goten's result back; the lead checks it and confirms. Nothing here judges or computes an
// amount: the server reads the result against the deal's figures now and says why not.
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { money } from '../lib/dealSheet.ts'
import { priceWords, sharesWords } from '../lib/postClose.ts'
import { MyInvestmentDocuments } from './AfterClose.tsx'
import { api } from './api.ts'
import { STATE_WORDS, useData } from './DealShared.tsx'
import { Problem, useRun } from './Investor.tsx'

const words = (o: Record<string, string>): Record<string, string> => Object.assign(Object.create(null) as Record<string, string>, o)
const amount = (m: string, c: string) => money(BigInt(m), c)
const day = (d: string) => d.slice(0, 10)

/** A text file the browser saves; the link is made here, from text the page already has. */
function SaveLink({ text, name, type, children }: { text: string; name: string; type: string; children: string }) {
  const href = useMemo(() => URL.createObjectURL(new Blob([text], { type })), [text, type])
  useEffect(() => () => URL.revokeObjectURL(href), [href])
  return (
    <a href={href} download={name}>
      {children}
    </a>
  )
}

// ---------- the reviewer: export and import ----------

interface Exported {
  handoff_id: string
  projection_hash: string
  file: string
}
type Imported =
  | { accepted: false; problems: string[] }
  | { accepted: true; can_close: false; blockers: { code: string; message: string }[] }
  | { accepted: true; can_close: true }

/** On `/review/:id` while closing: export the allocation for Goten, then read its result back. */
export function ReviewHandoff({ dealId, onChange }: { dealId: string; onChange: () => void }) {
  const [out, setOut] = useState<Exported | null>(null)
  const [file, setFile] = useState('')
  const [result, setResult] = useState<Imported | null>(null)
  const exp = useRun()
  const imp = useRun()
  const exportIt = () =>
    void exp.run(async () => {
      setOut(null)
      setResult(null)
      setOut(await api<Exported>(`/api/review/deals/${dealId}/handoff`, 'POST', {}))
    })
  const importIt = (e: FormEvent) => {
    e.preventDefault()
    void imp.run(async () => {
      setResult(null)
      const r = await api<Imported>(`/api/review/deals/${dealId}/handoff/result`, 'POST', { file })
      setResult(r)
      if (r.accepted && r.can_close) {
        setFile('')
        onChange()
      }
    })
  }
  // the bytes as they are: a leading BOM is kept and bad bytes are refused, so the server's own checks (TC-IO-08) see the file
  const chooseFile = (f: File | undefined) => {
    if (!f) return
    void imp.run(async () => {
      setResult(null)
      setFile('')
      const bytes = await f.arrayBuffer()
      try {
        setFile(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
      } catch {
        throw new Error('This file is not UTF-8 text. Save the result from Goten again and choose that file.')
      }
    })
  }
  return (
    <div data-testid="review-handoff">
      <h3>The allocation in Goten</h3>
      <p className="hint">
        Export the allocation, work it out in Goten, then read Goten's result back here. The lead then checks the final amounts and confirms them. A result is
        taken only for the latest export and only while the deal's figures are the same; if anything changes, export again.
      </p>
      <button type="button" className="secondary" onClick={exportIt}>
        Export the allocation
      </button>
      <Problem error={exp.error} />
      {out && (
        <div data-testid="handoff-file">
          <label>
            The file for Goten
            <textarea readOnly value={out.file} data-testid="handoff-text" />
          </label>
          <p>
            <SaveLink text={out.file} name={`allocation-${out.handoff_id}.json`} type="application/json">
              Save the file
            </SaveLink>{' '}
            <span className="hint">Fingerprint {out.projection_hash}</span>
          </p>
        </div>
      )}
      <form onSubmit={importIt} data-testid="handoff-import">
        <label>
          Goten's result
          <textarea required value={file} onChange={(e) => setFile(e.target.value)} />
        </label>
        <label>
          Or choose the file
          <input type="file" accept=".json,application/json" onChange={(e) => chooseFile(e.target.files?.[0])} />
        </label>
        <button type="submit" className="secondary">
          Read the result back
        </button>
      </form>
      <Problem error={imp.error} />
      {result && !result.accepted && (
        <div className="problem" role="alert" data-testid="handoff-problems">
          <p>The file is not taken. Nothing was kept.</p>
          <ul>
            {result.problems.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}
      {result?.accepted && !result.can_close && (
        <div className="problem" role="alert" data-testid="handoff-blocked">
          <p>Goten cannot close this allocation as it is. Nothing was kept.</p>
          <ul>
            {result.blockers.map((b) => (
              <li key={b.code + b.message}>{b.message}</li>
            ))}
          </ul>
        </div>
      )}
      {result?.accepted && result.can_close && (
        <p role="status" data-testid="handoff-taken">
          The result is taken. The lead now checks the final amounts and confirms them.
        </p>
      )}
    </div>
  )
}

// ---------- the lead: the final amounts ----------

interface ProposalLine {
  participation: string
  name: string
  reference: string | null
  allocated: boolean
  note: string | null
  own_fee_minor: string
  platform_fee_share_minor: string
  invested_minor: string
  refund_minor: string
  refund_due_minor: string
  micro_shares: string | null
}
type FinalView = { state: string } & (
  | {
      confirmed: true
      confirmed_at: string
      lines: { participation: string; name: string; invested_minor: string; micro_shares: string | null }[]
      invested_minor: string | null
      wire_minor: string | null
    }
  | {
      confirmed: false
      proposal: null | {
        handoff_id: string
        projection_hash: string
        result_hash: string
        lines: ProposalLine[]
        share_price_micros: string | null
        invested_minor: string
        platform_fee_minor: string | null
        wire_minor: string
      }
      refusal: string | null
      what_changed?: string
    }
)

const shares = (m: string | null) => (m === null ? null : `${sharesWords(BigInt(m))} shares`)

/** On the lead's deal page while closing and after: Goten's result to check and confirm, then the confirmed figures. */
export function LeadFinalAmounts({ dealId, state, currency, onChange }: { dealId: string; state: string; currency: string; onChange: () => void }) {
  const { data, error: loadError, reload } = useData<FinalView>(`/api/deals/${dealId}/final-amounts`)
  const [checked, setChecked] = useState(false)
  const { error, run } = useRun()
  // a stale answer from another state is not shown (the page reloads it on the next change)
  if (loadError && !data) return <Problem error={loadError} />
  if (!data || data.state !== state) return null
  if (data.confirmed)
    return (
      <div data-testid="final-amounts">
        <h3>Final amounts</h3>
        <p role="status" data-testid="final-confirmed">
          You confirmed the final amounts on {day(data.confirmed_at)}.
        </p>
        <ul className="list">
          {data.lines.map((l) => (
            <li key={l.participation} data-testid="final-line">
              <strong>{l.name}</strong>
              <span>
                {amount(l.invested_minor, currency)}
                {l.micro_shares !== null && <> · {shares(l.micro_shares)}</>}
              </span>
            </li>
          ))}
        </ul>
        {data.invested_minor !== null && <p data-testid="final-total">Invested in all: {amount(data.invested_minor, currency)}</p>}
        {data.wire_minor !== null && <p data-testid="final-wire">To be paid to the company: {amount(data.wire_minor, currency)}</p>}
      </div>
    )
  const p = data.proposal
  const confirm = () =>
    void run(async () => {
      await api(`/api/deals/${dealId}/final-amounts/confirm`, 'POST', {
        handoff_id: p!.handoff_id,
        projection_hash: p!.projection_hash,
        result_hash: p!.result_hash,
      })
      setChecked(false)
      await reload()
      onChange()
    })
  return (
    <div data-testid="final-amounts">
      <h3>Final amounts</h3>
      {!p ? (
        <>
          <p data-testid="final-none">{data.refusal}</p>
          {data.what_changed && <p className="hint">What changed: {data.what_changed}</p>}
        </>
      ) : (
        <>
          <p className="hint">
            Goten's result for everyone still in the deal. Check it: confirming sets each person's final investment, ends every payment instruction, and
            excludes and refunds anyone not in the allocation.
          </p>
          {p.share_price_micros !== null && <p data-testid="final-price">Share price: {priceWords(BigInt(p.share_price_micros), currency)}</p>}
          <ul className="list stacked">
            {p.lines.map((l) => (
              <li key={l.participation} data-testid="proposal-line">
                <strong>{l.name}</strong> {l.reference && <span className="hint">{l.reference}</span>}
                {l.allocated ? (
                  <p data-testid="proposal-figures">
                    Invests {amount(l.invested_minor, currency)}
                    {l.micro_shares !== null && <> ({shares(l.micro_shares)})</>}. Own fee {amount(l.own_fee_minor, currency)}, share of the platform fee{' '}
                    {amount(l.platform_fee_share_minor, currency)}, refund from the allocation {amount(l.refund_minor, currency)}. Refund due in all{' '}
                    {amount(l.refund_due_minor, currency)}.
                  </p>
                ) : (
                  <p className="warning" data-testid="proposal-out">
                    {l.note} Refund due in all {amount(l.refund_due_minor, currency)}.
                  </p>
                )}
              </li>
            ))}
          </ul>
          <p data-testid="proposal-total">Invested in all: {amount(p.invested_minor, currency)}</p>
          {p.platform_fee_minor !== null && <p>Platform fee: {amount(p.platform_fee_minor, currency)}</p>}
          <p data-testid="proposal-wire">To be paid to the company: {amount(p.wire_minor, currency)}</p>
          {data.refusal ? (
            <p className="warning" data-testid="final-refusal">
              {data.refusal}
            </p>
          ) : (
            <>
              <label className="check block">
                <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> I have checked these amounts
              </label>
              <button type="button" disabled={!checked} onClick={confirm}>
                Confirm the final amounts
              </button>
            </>
          )}
        </>
      )}
      <Problem error={error} />
    </div>
  )
}

// ---------- the investor: their own record ----------

export interface InvestmentRecord {
  participation: string
  company: string
  currency: string
  invested_minor: string
  share_price_micros: string | null
  micro_shares: string | null
  state: string
}

/** On `/invest/:id` once the final amounts are confirmed: only the person's own investment (canSeeOwnInvestmentRecord). */
export function InvestmentRecords({ records }: { records: InvestmentRecord[] }) {
  if (!records.length) return null
  return (
    <section className="card" data-testid="investment-records">
      <h2>Your investment</h2>
      <ul className="list stacked">
        {records.map((r) => (
          <li key={r.participation} data-testid="investment-record">
            <strong>{r.company}</strong> <span className="pill">{STATE_WORDS[r.state] ?? r.state}</span>
            <p data-testid="record-invested">Your final investment: {amount(r.invested_minor, r.currency)}</p>
            {r.micro_shares !== null && <p data-testid="record-shares">{shares(r.micro_shares)}</p>}
            {r.share_price_micros !== null && <p>Share price: {priceWords(BigInt(r.share_price_micros), r.currency)}</p>}
            {/* R-CLS-05: the documents come once the company is paid; the record alone before that */}
            {(r.state === 'settled' || r.state === 'closed') && <MyInvestmentDocuments participation={r.participation} />}
          </li>
        ))}
      </ul>
    </section>
  )
}

// ---------- refunds after the final amounts, as one batch ----------

const BATCH_WORDS = words({ prepared: 'Waiting for a second person', approved: 'Approved', cancelled: 'Cancelled' })
export const REFUND_WORDS = words({
  prepared: 'Prepared',
  approved: 'Approved, to send',
  sent: 'Sent, to record',
  recorded: 'Recorded',
  cancelled: 'Cancelled',
})

interface Batches {
  deal_state: string
  confirmed: boolean
  can_approve: boolean
  currency: string
  lines: { participation: string; amount_minor: string; reference: string; investor: string }[]
  one_by_one: { participation: string; why: string; reference: string }[]
  batches: {
    id: string
    state: string
    prepared_at: string
    ended_with_confirmation: boolean
    refunds: { id: string; state: string; amount_minor: string; reference: string; name: string; dest_name: string }[]
  }[]
}

/** On a deal's operations page: the refunds the confirmed allocation leaves, prepared as one batch and approved by someone else. */
export function RefundBatches({ dealId }: { dealId: string }) {
  const { data, error: loadError, reload } = useData<Batches>(`/api/review/deals/${dealId}/refund-batches`)
  const [bank, setBank] = useState<{ id: string; csv: string } | null>(null)
  // Codex r3 R7: only the latest request for a bank file shows a file or an error, whatever order the replies come in
  const bankAsked = useRef(0)
  const [sure, setSure] = useState<string | null>(null)
  const [said, setSaid] = useState('')
  const { error, run } = useRun()
  if (loadError && !data)
    return (
      <section className="card" data-testid="refund-batches">
        <h2>Refunds after the final amounts</h2>
        <Problem error={loadError} />
      </section>
    )
  if (!data) return null
  const c = data.currency
  const act = (fn: () => Promise<unknown>, done: string) =>
    void run(async () => {
      setSaid('')
      await fn()
      setSure(null)
      setSaid(done)
      await reload()
    })
  const open = data.batches.some((b) => b.state === 'prepared')
  return (
    <section className="card" data-testid="refund-batches">
      <h2>Refunds after the final amounts</h2>
      {!data.confirmed ? (
        <p className="hint" data-testid="batch-not-yet">
          Nothing to prepare yet: these refunds follow the confirmed final amounts.
        </p>
      ) : (
        <>
          <p className="hint">
            What the allocation did not use goes back to the account it came from. One person prepares the batch; someone else approves it, and only once the
            deal is settled. Each refund is then marked sent and recorded on the refunds list.
          </p>
          {data.lines.length > 0 ? (
            <>
              <ul className="list">
                {data.lines.map((l) => (
                  <li key={l.participation} data-testid="batch-line">
                    <span>
                      <strong>{l.investor}</strong> <span className="hint">{l.reference}</span>
                    </span>
                    <span>{amount(l.amount_minor, c)}</span>
                  </li>
                ))}
              </ul>
              {!open && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() =>
                    act(
                      () =>
                        api(`/api/review/deals/${dealId}/refund-batches`, 'POST', {
                          lines: data.lines.map((l) => ({ participation: l.participation, amount_minor: l.amount_minor })),
                        }),
                      'The batch is prepared. Someone else approves it.',
                    )
                  }
                >
                  Prepare these refunds as one batch
                </button>
              )}
            </>
          ) : (
            <p data-testid="batch-none">No refund is waiting to go into a batch.</p>
          )}
          {data.one_by_one.length > 0 && (
            <>
              <h3>Done one by one, on the refunds list</h3>
              <ul className="list">
                {data.one_by_one.map((o) => (
                  <li key={o.participation} data-testid="batch-one-by-one">
                    <span className="hint">{o.reference}</span> <span>{o.why}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      {said && (
        <p role="status" data-testid="batch-said">
          {said}
        </p>
      )}
      <Problem error={error} />
      {data.batches.map((b) => (
        <div key={b.id} data-testid="batch">
          <h3>
            Batch of {day(b.prepared_at)}{' '}
            <span className="pill" data-testid="batch-state">
              {BATCH_WORDS[b.state] ?? b.state}
            </span>
          </h3>
          {b.ended_with_confirmation && (
            <p className="hint" data-testid="batch-ended">
              Cancelled when the confirmation it was made on ended. Once the final amounts are confirmed again, prepare the refunds again.
            </p>
          )}
          <ul className="list">
            {b.refunds.map((r) => (
              <li key={r.id} data-testid="batch-refund">
                <span>
                  {r.name} <span className="hint">{r.reference}</span>
                </span>
                <span>
                  {amount(r.amount_minor, c)} <span className="pill">{REFUND_WORDS[r.state] ?? r.state}</span>
                </span>
              </li>
            ))}
          </ul>
          {b.state === 'prepared' && (
            <div className="row">
              <button
                type="button"
                disabled={!data.can_approve}
                onClick={() => act(() => api(`/api/review/refund-batches/${b.id}/approve`, 'POST', {}), 'The batch is approved.')}
              >
                Approve the batch
              </button>
              {sure === b.id ? (
                <button
                  type="button"
                  className="danger"
                  onClick={() => act(() => api(`/api/review/refund-batches/${b.id}/cancel`, 'POST', {}), 'The batch is cancelled.')}
                >
                  Yes, cancel this batch
                </button>
              ) : (
                <button type="button" className="secondary" onClick={() => setSure(b.id)}>
                  Cancel the batch
                </button>
              )}
            </div>
          )}
          {b.state === 'prepared' && !data.can_approve && <p className="hint">It can be approved once the deal is settled.</p>}
          {b.state === 'approved' && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                const mine = ++bankAsked.current
                void run(async () => {
                  // Codex r2 M2: only the file of the latest request that succeeded; a refused one leaves none to save
                  setBank(null)
                  try {
                    const { csv } = await api<{ csv: string }>(`/api/review/refund-batches/${b.id}/bank-file`)
                    if (mine === bankAsked.current) setBank({ id: b.id, csv })
                  } catch (x) {
                    if (mine === bankAsked.current) throw x
                  }
                })
              }}
            >
              Make the file for the bank
            </button>
          )}
          {bank?.id === b.id && (
            <div data-testid="batch-bank-file">
              <label>
                For the bank's portal (CSV)
                <textarea readOnly value={bank.csv} data-testid="batch-csv" />
              </label>
              <SaveLink text={bank.csv} name={`refunds-${b.id}.csv`} type="text/csv">
                Save the file
              </SaveLink>
            </div>
          )}
        </div>
      ))}
    </section>
  )
}
