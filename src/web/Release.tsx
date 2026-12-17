// D5 on screen: the release sheet (R-CLS-06), recording the payout to the company and the payout exception (R-CLS-06.1), and
// bringing back the people a cancellation ended when the money went out after all. One reviewer prepares the sheet the system
// draws up; someone else approves it. Recording a payout is never refused for what is not in order: the server records it as a
// payout to sort out, with every reason, and a second person accepts it or records the money coming back. Nothing here judges.
import { useState, type FormEvent } from 'react'
import { money } from '../lib/dealSheet.ts'
import { draftAmountToTyped, typedAmountToDraft } from '../lib/pounds.ts'
import { api } from './api.ts'
import { today } from './browser.ts'
import { useData } from './DealShared.tsx'
import { REFUND_WORDS } from './Handoff.tsx'
import { Problem, useRun } from './Investor.tsx'

const words = (o: Record<string, string>): Record<string, string> => Object.assign(Object.create(null) as Record<string, string>, o)
const amount = (m: string, c: string) => money(BigInt(m), c)
const day = (d: string) => d.slice(0, 10)

const FIELD_WORDS = words({ sort_code: 'Sort code', account_number: 'Account number', iban: 'IBAN' })
const EXCEPTION_WORDS = words({ open: 'To sort out', accepted: 'Accepted', returned: 'Money came back', none: 'In order' })
const FROM_WORDS = words({ live: 'live', closing_requested: 'asked to close', closing: 'closing', cancelled: 'cancelled', archived: 'archived' })

/** The states a payout can be recorded in (the server's PAYOUT_FROM), and those where the record is shown afterwards. */
const PAYOUT_FROM = ['live', 'closing_requested', 'closing', 'cancelled', 'archived']
const PAYOUT_SHOWN = [...PAYOUT_FROM, 'settled', 'closed']

interface SheetFields {
  snapshot_hash: string
  bank_version: number
  payee: string
  account_fields: Record<string, string>
  amount_minor: string
  currency: string
  deal_name: string
}
interface Sheet extends SheetFields {
  id: string
  status: 'prepared' | 'approved'
  final_amounts_confirmed_at: string
  unpaired_manual_when_prepared: number
  prepared_at: string
  approved_at: string | null
}
interface Draft extends SheetFields {
  confirmed_at: string
}
type SheetData =
  | { state: string; sheet: Sheet; unpaired_manual_now: number; approve_refusal: string | null }
  | { state: string; sheet: null; draft: Draft | null; unpaired_manual_now: number; prepare_refusal: string | null }

/** `unpaired` null: after the payout, where only what was approved is shown. */
function SheetFacts({ s, confirmedAt, unpaired }: { s: SheetFields; confirmedAt: string; unpaired: number | null }) {
  const account = Object.entries(s.account_fields)
    .map(([k, v]) => `${FIELD_WORDS[k] ?? k}: ${v}`)
    .join(', ')
  const rows: [string, string, string][] = [
    ['Deal', s.deal_name, 'sheet-deal'],
    [unpaired === null ? 'Company' : 'Pay', s.payee, 'sheet-payee'],
    ['Account', `${account} (version ${s.bank_version}, as checked)`, 'sheet-account'],
    ['Amount', amount(s.amount_minor, s.currency), 'sheet-amount'],
    ['Final amounts', `Confirmed by the lead on ${day(confirmedAt)}`, 'sheet-confirmed'],
    ['Fingerprint', s.snapshot_hash, 'sheet-hash'],
    ...(unpaired === null ? [] : [['Money recorded by hand, not matched to a bank line', String(unpaired), 'sheet-unpaired'] as [string, string, string]]),
  ]
  return (
    <dl className="details" data-testid="sheet-facts">
      {rows.map(([k, v, id]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd data-testid={id}>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export type SheetDone = 'prepared' | 'approved'
const DONE_WORDS: Record<SheetDone, string> = {
  prepared: 'The release sheet is prepared. Someone else approves it.',
  approved: 'The release sheet is approved.',
}

/** On `/review/:id` while closing: the system's release sheet, prepared by one person, approved by another. */
export function ReleaseSheet({
  dealId,
  done,
  onDone,
  onChange,
}: {
  dealId: string
  /** What was last done here. Kept by the page: this block is built again when the stage or the account moves. */
  done: SheetDone | null
  onDone: (done: SheetDone | null) => void
  onChange: () => void
}) {
  const { data, error: loadError, reload } = useData<SheetData>(`/api/review/deals/${dealId}/release-sheet`)
  const { error, run } = useRun()
  if (!data) return loadError ? <Problem error={loadError} /> : null
  // this answer can be newer than the page around it: paid meanwhile, the sheet no longer says that the company can be paid
  if (data.state !== 'closing') return <ApprovedFacts s={data.sheet} />
  const act = (call: () => Promise<unknown>, what: SheetDone) =>
    void run(async () => {
      onDone(null)
      try {
        await call()
        onDone(what)
      } finally {
        await reload()
      }
      onChange()
    })
  return (
    <div data-testid="release-sheet">
      <h3>Release sheet</h3>
      <p className="hint">
        The system draws up what the company is paid, from the confirmed final amounts and the company's checked account. One person prepares it; someone else
        approves it. Anything that changes after that (a reversal, a new account, a hold) voids it and tells both of them.
      </p>
      {data.sheet ? (
        <>
          <p>
            <span className="pill" data-testid="sheet-status">
              {data.sheet.status === 'approved' ? 'Approved: the company can be paid' : 'Waiting for a second person'}
            </span>{' '}
            <span className="hint">
              Prepared on {day(data.sheet.prepared_at)}
              {data.sheet.approved_at && <>, approved on {day(data.sheet.approved_at)}</>}
            </span>
          </p>
          <SheetFacts s={data.sheet} confirmedAt={data.sheet.final_amounts_confirmed_at} unpaired={data.sheet.unpaired_manual_when_prepared} />
          {data.unpaired_manual_now !== data.sheet.unpaired_manual_when_prepared && (
            <p className="warning" data-testid="sheet-unpaired-now">
              Money recorded by hand and not matched now: {data.unpaired_manual_now}.
            </p>
          )}
          {data.sheet.status === 'prepared' &&
            (data.approve_refusal ? (
              <p className="notice" data-testid="sheet-approve-refusal">
                {data.approve_refusal}
              </p>
            ) : (
              <button type="button" onClick={() => act(() => api(`/api/review/release-sheets/${data.sheet.id}/approve`, 'POST', {}), 'approved')}>
                Approve the release sheet
              </button>
            ))}
        </>
      ) : data.prepare_refusal ? (
        <p className="notice" data-testid="sheet-prepare-refusal">
          {data.prepare_refusal}
        </p>
      ) : (
        data.draft && (
          <>
            <SheetFacts s={data.draft} confirmedAt={data.draft.confirmed_at} unpaired={data.unpaired_manual_now} />
            <button
              type="button"
              onClick={() =>
                act(
                  () =>
                    api(`/api/review/deals/${dealId}/release-sheet`, 'POST', {
                      snapshot_hash: data.draft!.snapshot_hash,
                      bank_version: data.draft!.bank_version,
                      amount_minor: data.draft!.amount_minor,
                    }),
                  'prepared',
                )
              }
            >
              Prepare the release sheet
            </button>
          </>
        )
      )}
      {/* only while it is still so: not beside a sheet that moved on or was voided */}
      {done && data.sheet?.status === done && (
        <p role="status" data-testid="sheet-said">
          {DONE_WORDS[done]}
        </p>
      )}
      <Problem error={error} />
    </div>
  )
}

/**
 * On `/review/:id` once the company is paid, read only: what was approved, and nothing about whether or how much was paid, which
 * the payout record on the same page says (a payout may differ from the sheet and be accepted). No approved sheet, no block.
 */
export function ApprovedSheet({ dealId }: { dealId: string }) {
  const { data, error } = useData<SheetData>(`/api/review/deals/${dealId}/release-sheet`)
  if (!data) return error ? <Problem error={error} /> : null
  return <ApprovedFacts s={data.sheet} />
}

function ApprovedFacts({ s }: { s: Sheet | null }) {
  if (s?.status !== 'approved') return null
  return (
    <div data-testid="release-sheet">
      <h3>Release sheet</h3>
      <p>
        <span className="pill" data-testid="sheet-status">
          Approved
        </span>{' '}
        <span className="hint">
          Prepared on {day(s.prepared_at)}, approved on {day(s.approved_at!)}
        </span>
      </p>
      <SheetFacts s={s} confirmedAt={s.final_amounts_confirmed_at} unpaired={null} />
    </div>
  )
}

// ---------- the payout ----------

interface Payout {
  id: string
  from_state: string
  release_sheet_id: string | null
  paid_on: string
  amount_minor: string
  currency: string
  evidence: string
  recorded_at: string
  exception: 'none' | 'open' | 'accepted' | 'returned'
  exception_reasons: string[]
  resolved_at: string | null
  resolution_reason: string | null
  /** Codex r1 #11: what the company sent back on it, each time by amount. */
  returns: Array<{ amount_minor: string; returned_on: string; evidence: string; reason: string }>
}
interface Payouts {
  state: string
  payout_exception: boolean
  /** What is still with the company on the open payouts; null when none is open. */
  still_out_minor: string | null
  payouts: Payout[]
}
interface CancelledPerson {
  participation: string
  reference: string
  name: string
  email: string
  held_minor: string
  refunds: { id: string; state: string; on_restore: 'cancel' | 'keep' | null }[]
}

function RecordPayout({ dealId, state, currency, onDone }: { dealId: string; state: string; currency: string; onDone: (said: string) => void }) {
  const [f, setF] = useState({ paidOn: today(), amount: '', evidence: '' })
  // Codex r1 #10: one key per form, so sending it again after a lost reply finds the same record
  const [key, setKey] = useState(() => crypto.randomUUID())
  const { error, run } = useRun()
  const save = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => {
      const r = await api<{ state: string; exception: string[] | null }>(`/api/review/deals/${dealId}/payout`, 'POST', {
        paid_on: f.paidOn,
        amount_minor: typedAmountToDraft(f.amount),
        evidence: f.evidence.trim(),
        submission_id: key,
      })
      setF({ paidOn: today(), amount: '', evidence: '' })
      setKey(crypto.randomUUID())
      onDone(
        r.exception
          ? 'The payout is recorded as one to sort out. Someone else accepts it or records the money coming back.'
          : 'The payout is recorded. The deal is settled.',
      )
    })
  }
  return (
    <form onSubmit={save} data-testid="record-payout">
      <h3>Record the payout to the company</h3>
      <p className="hint">
        Record what went out, as the bank shows it. A payout is always recorded: if anything is not in order (no approved release sheet, a different amount, the
        deal {state === 'closing' ? 'not ready' : 'not closing'}) it is kept as one to sort out and the deal stays closing until someone else deals with it.
      </p>
      <div className="row">
        <label>
          Paid on
          <input required type="date" max={today()} value={f.paidOn} onChange={(e) => setF({ ...f, paidOn: e.target.value })} />
        </label>
        <label>
          Amount ({currency})
          <input required inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
        </label>
      </div>
      <label>
        How you know it went (the bank's reference or statement line)
        <textarea required minLength={3} maxLength={2000} value={f.evidence} onChange={(e) => setF({ ...f, evidence: e.target.value })} />
      </label>
      <button type="submit" className="secondary">
        Record the payout
      </button>
      <Problem error={error} />
    </form>
  )
}

function EndException({
  dealId,
  currency,
  open,
  stillOut,
  onDone,
}: {
  dealId: string
  currency: string
  open: Payout[]
  stillOut: string
  onDone: (said: string) => void
}) {
  const outOn = (p: Payout) => BigInt(p.amount_minor) - p.returns.reduce((a, r) => a + BigInt(r.amount_minor), 0n)
  const owing = open.filter((p) => outOn(p) > 0n)
  const fresh = (p: Payout | undefined) => ({ on: today(), evidence: '', payout: p?.id ?? '', amount: p ? draftAmountToTyped(String(outOn(p))) : '' })
  const [reason, setReason] = useState('')
  const [back, setBack] = useState(() => fresh(owing[0]))
  const [key, setKey] = useState(() => crypto.randomUUID())
  const { error, run } = useRun()
  const post = (path: string, body: unknown, said: (r: Answer) => string) =>
    void run(async () => {
      const r = await api<Answer>(`/api/review/deals/${dealId}/payout-exception/${path}`, 'POST', body)
      setReason('')
      setKey(crypto.randomUUID())
      onDone(said(r))
    })
  const r = reason.trim()
  const amountMinor = typedAmountToDraft(back.amount)
  return (
    <div data-testid="payout-exception">
      <h3>Sort out the payout</h3>
      <p className="hint">
        Someone other than the person who recorded it decides. Accepting settles the deal on final amounts that are confirmed for today's figures; if the money
        came back, the release goes again with a new sheet. Until then refunds on this deal are not approved.
      </p>
      <p data-testid="payout-still-out">Still with the company: {amount(stillOut, currency)}. Accepting accepts this amount as paid.</p>
      <label>
        Your reason
        <textarea minLength={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <button
        type="button"
        disabled={r.length < 3}
        onClick={() => post('accept', { reason: r, still_out_minor: stillOut }, () => 'The payout is accepted. The deal is settled.')}
      >
        Accept the payout
      </button>
      {owing.length > 0 && (
        <details data-testid="payout-returned">
          <summary>The money came back</summary>
          <p className="hint">
            Record each amount the company sent back against the payout it came from. Once nothing is still out, the release goes again with a new sheet.
          </p>
          {owing.length > 1 && (
            <label>
              Which payout
              <select value={back.payout} onChange={(e) => setBack(fresh(owing.find((p) => p.id === e.target.value)))}>
                {owing.map((p) => (
                  <option key={p.id} value={p.id}>
                    {amount(p.amount_minor, p.currency)} paid on {p.paid_on} ({amount(String(outOn(p)), p.currency)} still out)
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="row">
            <label>
              Amount that came back
              <input inputMode="decimal" value={back.amount} onChange={(e) => setBack({ ...back, amount: e.target.value })} />
            </label>
            <label>
              Came back on
              <input type="date" max={today()} value={back.on} onChange={(e) => setBack({ ...back, on: e.target.value })} />
            </label>
          </div>
          <label>
            How you know (the bank's reference or statement line)
            <textarea minLength={3} maxLength={2000} value={back.evidence} onChange={(e) => setBack({ ...back, evidence: e.target.value })} />
          </label>
          <button
            type="button"
            className="secondary"
            disabled={r.length < 3 || back.evidence.trim().length < 3 || !/^[1-9]\d*$/.test(amountMinor ?? '') || !back.payout}
            onClick={() =>
              post(
                'returned',
                { reason: r, returned_on: back.on, evidence: back.evidence.trim(), payout: back.payout, amount_minor: amountMinor, submission_id: key },
                (x) => returnSaid(x, currency),
              )
            }
          >
            Record that the money came back
          </button>
        </details>
      )}
      <Problem error={error} />
    </div>
  )
}

interface Answer {
  state?: string
  resolution?: 'open' | 'returned' | 'accepted'
  still_out_minor?: string
  /** The same form sent again: this return was recorded before (Codex r4 S5). */
  replayed?: boolean
}

/** Codex r4 S5: what the screen says after a return, from the deal as it is now; what is still out is the deal's, across its open payouts. */
function returnSaid(x: Answer, currency: string): string {
  const out = `${amount(x.still_out_minor ?? '0', currency)} is still with the company across the deal's open payouts.`
  if (x.replayed) {
    if (x.state === 'settled') return 'This return was already recorded. The deal has since been settled: nothing more to do here.'
    return x.resolution === 'open' ? `This return was already recorded. ${out}` : 'This return was already recorded. The page shows where the deal stands now.'
  }
  if (x.resolution === 'accepted') return 'The money that came back is recorded. What stayed with the company was then accepted, and the deal is settled.'
  if (x.resolution === 'returned') return 'The money is recorded as come back. The release goes again with a new sheet.'
  return `The money that came back is recorded. ${out}`
}

function Restore({ dealId, currency, onDone }: { dealId: string; currency: string; onDone: (said: string) => void }) {
  const { data, reload } = useData<{ payout_exception: boolean; people: CancelledPerson[] }>(`/api/review/deals/${dealId}/cancelled-participations`)
  const [reason, setReason] = useState('')
  const { error, run } = useRun()
  if (!data?.payout_exception || data.people.length === 0) return null
  const restore = (p: CancelledPerson) =>
    void run(async () => {
      try {
        await api(`/api/review/deals/${dealId}/cancelled-participations/${p.participation}/restore`, 'POST', { reason: reason.trim() })
        setReason('')
      } finally {
        await reload()
      }
      onDone(`${p.name} is back in the deal. The lead makes a closing decision for them if they have not paid in full.`)
    })
  return (
    <div data-testid="restore">
      <h3>People the cancellation ended</h3>
      <p className="hint">
        The company was paid after the deal was cancelled. Someone other than the person who recorded the payout can bring each of them back; the record of the
        cancellation is kept. Whoever is not brought back is still refunded.
      </p>
      <label>
        Reason for bringing someone back
        <textarea minLength={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <ul className="list stacked">
        {data.people.map((p) => (
          <li key={p.participation} data-testid="restore-person">
            <span>
              <strong>{p.name}</strong> <span className="hint">{p.reference}</span>
              <br />
              Money held now: {amount(p.held_minor, currency)}
              {p.refunds.length > 0 && (
                <ul>
                  {p.refunds.map((x) => (
                    <li key={x.id} data-testid="restore-refund">
                      Refund {REFUND_WORDS[x.state] ?? x.state}
                      {x.on_restore === 'cancel' && ': cancelled if they are brought back'}
                      {x.on_restore === 'keep' && ': stays, it has gone out'}
                    </li>
                  ))}
                </ul>
              )}
            </span>
            <button type="button" className="secondary" disabled={reason.trim().length < 3} onClick={() => restore(p)}>
              Bring {p.name} back
            </button>
          </li>
        ))}
      </ul>
      <Problem error={error} />
    </div>
  )
}

/** On `/review/:id`: record the payout, the payouts so far, and the ways out of a payout exception. */
export function ReviewPayouts({ dealId, state, currency, onChange }: { dealId: string; state: string; currency: string; onChange: () => void }) {
  const { data, reload } = useData<Payouts>(PAYOUT_SHOWN.includes(state) ? `/api/review/deals/${dealId}/payouts` : null)
  const [said, setSaid] = useState('')
  if (!PAYOUT_SHOWN.includes(state) || !data) return null
  const done = (s: string) => {
    setSaid(s)
    void reload()
    onChange()
  }
  const recordable = PAYOUT_FROM.includes(state)
  if (!recordable && data.payouts.length === 0) return null
  return (
    <section className="card" data-testid="payouts">
      <h2>Payout to the company</h2>
      {said && (
        <p role="status" data-testid="payouts-said">
          {said}
        </p>
      )}
      {data.payouts.length > 0 && (
        <ul className="list stacked">
          {data.payouts.map((p) => (
            <li key={p.id} data-testid="payout">
              <div className="panel-head">
                <strong>
                  {amount(p.amount_minor, p.currency)} paid on {p.paid_on}
                </strong>
                <span className={p.exception === 'open' ? 'pill flag' : 'pill'} data-testid="payout-status">
                  {EXCEPTION_WORDS[p.exception] ?? p.exception}
                </span>
              </div>
              <p className="hint">
                Recorded on {day(p.recorded_at)} while the deal was {FROM_WORDS[p.from_state] ?? p.from_state}
                {p.release_sheet_id ? ', on the approved release sheet.' : ', with no approved release sheet.'}
              </p>
              <p className="prewrap">Evidence: {p.evidence}</p>
              {p.exception_reasons.length > 0 && (
                <ul data-testid="payout-reasons">
                  {p.exception_reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              )}
              {p.returns.length > 0 && (
                <ul data-testid="payout-returns">
                  {p.returns.map((x, n) => (
                    <li key={n} className="prewrap">
                      {amount(x.amount_minor, p.currency)} came back on {x.returned_on}: {x.reason} ({x.evidence})
                    </li>
                  ))}
                </ul>
              )}
              {p.resolution_reason && (
                <p className="prewrap" data-testid="payout-resolution">
                  {p.exception === 'returned' ? 'Came back: ' : 'Accepted: '}
                  {p.resolution_reason}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {data.payout_exception && (
        <>
          <EndException
            key={data.payouts.map((p) => `${p.id}:${p.returns.length}`).join(',')}
            dealId={dealId}
            currency={currency}
            open={data.payouts.filter((p) => p.exception === 'open')}
            stillOut={data.still_out_minor ?? '0'}
            onDone={done}
          />
          <Restore dealId={dealId} currency={currency} onDone={done} />
        </>
      )}
      {recordable && <RecordPayout dealId={dealId} state={state} currency={currency} onDone={done} />}
    </section>
  )
}
