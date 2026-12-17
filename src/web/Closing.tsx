// D5 on screen: entering closing. The lead's closing decisions for those not fully paid or not yet able to enter the allocation
// (R-CLS-01.1, R-CLS-01.2), the reviewer starting closing or sending the deal back to live, the five-stage task list (R-CLS-02)
// and the company's bank account (R-CLS-02.1). Nothing here judges: the server decides and says why not.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { money } from '../lib/dealSheet.ts'
import { BANK_DETAILS_NEEDED, bankDetailsGiven } from '../lib/entity.ts'
import { api } from './api.ts'
import { useData } from './DealShared.tsx'
import { LeadFinalAmounts, ReviewHandoff } from './Handoff.tsx'
import { Problem, useRun } from './Investor.tsx'
import { ApprovedSheet, ReleaseSheet, type SheetDone } from './Release.tsx'

const words = (o: Record<string, string>): Record<string, string> => Object.assign(Object.create(null) as Record<string, string>, o)
const amount = (m: string, c: string) => money(BigInt(m), c)
const day = (d: string) => d.slice(0, 10)

export const DECISION_WORDS = words({
  wait: 'Wait for the money',
  include_received: 'Go ahead with what has arrived',
  exclude_refund: 'Exclude them and refund what arrived',
})
const PARTY_WORDS = words({ lead: 'the lead', company: 'the company', operator: 'the operator', investors: 'the investors' })
const TASK_WORDS = words({ done: 'Done', current: 'Now', waiting: 'Not started' })
const BANK_WORDS = words({ pending: "Waiting for a reviewer's check", verified: 'Checked' })
const FIELD_WORDS = words({ sort_code: 'Sort code', account_number: 'Account number', iban: 'IBAN' })

/** The states where the lead can still give the company's account (the server's bankChangeRefusal). */
const BANK_OPEN = ['live', 'closing_requested', 'closing']
const DECIDING = ['closing_requested', 'closing']
const LISTED = ['closing', 'settled', 'closed']

interface DecisionRow {
  participation: string
  name: string
  reference: string
  held_minor: string
  due_minor: string
  gaps: string[]
  needs_decision: boolean
  choices: string[]
  decision: string | null
  open: boolean
  /** By Goten's rules, before an import; null where going ahead is not open to them. */
  expected_minor: string | null
  /** Goten's own line, once a current result is imported. */
  goten: { allocated: boolean; target_minor: string } | null
}
interface Decisions {
  state: string
  people: DecisionRow[]
  open: number
  allocated_raise_minor: string
  min_raise_minor: string | null
  gaps: string[]
}
interface Task {
  stage: string
  position: number
  label: string
  waiting_on: string
  working_days: number
  status: 'done' | 'current' | 'waiting'
  entered_at: string | null
  expected_by: string | null
  late: boolean
  done_at: string | null
  note: string | null
  tracking_ref: string | null
}
interface Bank {
  due_by: string | null
  late: boolean
  decision_note?: string | null
  current: { version: number; holder: string; account_fields: Record<string, string>; status: string; given_at: string; decided_at: string | null } | null
}
interface Tasks {
  state: string
  tasks: Task[] | null
  bank_account: Bank
}

// ---------- shared ----------

function DecisionSummary({ data, currency }: { data: Decisions; currency: string }) {
  return (
    <>
      <p data-testid="decisions-raise">
        Raise once the decisions apply: {amount(data.allocated_raise_minor, currency)}
        {data.min_raise_minor !== null && <> of a minimum raise of {amount(data.min_raise_minor, currency)}</>}
      </p>
      {data.gaps.length > 0 && (
        <ul data-testid="decisions-gaps">
          {data.gaps.map((g) => (
            <li key={g}>{g}</li>
          ))}
        </ul>
      )}
      <p role="status" data-testid="decisions-open">
        {data.open === 0 ? 'Every decision is made.' : `Decisions still needed: ${data.open}.`}
      </p>
    </>
  )
}

/** R-CLS-01.1: Goten's result for this person, or what going ahead would give by its rules until there is one. */
function GotenSays({ p, currency }: { p: DecisionRow; currency: string }) {
  if (p.goten)
    return (
      <span className="hint" data-testid="decision-goten">
        {' '}
        {p.goten.allocated
          ? `Goten's result: ${amount(p.goten.target_minor, currency)} goes into the allocation.`
          : "Goten's result: not in the allocation, so excluded and refunded."}
      </span>
    )
  if (p.expected_minor === null) return null
  return (
    <span className="hint" data-testid="decision-expected">
      {' '}
      {BigInt(p.expected_minor) === 0n
        ? 'If they go ahead with what arrived, Goten would leave them out: excluded and refunded.'
        : `If they go ahead with what arrived, about ${amount(p.expected_minor, currency)} goes into the allocation (expected by Goten's rules, before any scale-back).`}
    </span>
  )
}

function PersonFacts({ p, currency }: { p: DecisionRow; currency: string }) {
  return (
    <>
      <strong>{p.name}</strong> <span className="hint">{p.reference}</span>
      <br />
      Received {amount(p.held_minor, currency)} of {amount(p.due_minor, currency)}.
      <GotenSays p={p} currency={currency} />
      {p.gaps.length > 0 && (
        <ul data-testid="decision-person-gaps">
          {p.gaps.map((g) => (
            <li key={g}>{g}</li>
          ))}
        </ul>
      )}
      <br />
      <span className={p.open ? 'pill flag' : 'pill'} data-testid="decision-now">
        {p.decision ? DECISION_WORDS[p.decision] : 'No decision yet'}
        {p.open && p.decision !== null && ' (still open)'}
      </span>
    </>
  )
}

function TaskList({ tasks, onAdvance, onTracking }: { tasks: Task[]; onAdvance?: (t: Task, note: string) => void; onTracking?: (ref: string) => void }) {
  const [note, setNote] = useState('')
  const [tracking, setTracking] = useState('')
  return (
    <ol className="list stacked" data-testid="tasks">
      {tasks.map((t) => (
        <li key={t.stage} data-testid="task" data-stage={t.stage}>
          <div className="panel-head">
            <strong>
              {t.position}. {t.label}
            </strong>
            <span className="pill" data-testid="task-status">
              {TASK_WORDS[t.status] ?? t.status}
            </span>
            {t.late && <span className="pill flag">Late</span>}
          </div>
          <p className="hint">
            Waits on {PARTY_WORDS[t.waiting_on] ?? t.waiting_on}, about {t.working_days} working days.
            {t.expected_by && !t.done_at && <> Expected by {t.expected_by} (an estimate).</>}
            {t.done_at && <> Ended on {day(t.done_at)}.</>}
          </p>
          {t.note && <p className="prewrap">Note: {t.note}</p>}
          {t.tracking_ref && <p data-testid="task-tracking">Payout tracking: {t.tracking_ref}</p>}
          {t.status === 'current' && onAdvance && (t.stage === 'company_papers' || t.stage === 'signing') && (
            <>
              <label>
                Note (optional)
                <textarea maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <button
                type="button"
                onClick={() => {
                  onAdvance(t, note.trim())
                  setNote('')
                }}
              >
                Mark “{t.label}” done
              </button>
            </>
          )}
          {t.status === 'current' && onTracking && t.stage === 'payout' && (
            <>
              <label>
                Where the payout can be followed
                <input maxLength={200} value={tracking} onChange={(e) => setTracking(e.target.value)} />
              </label>
              <button type="button" className="secondary" disabled={!tracking.trim()} onClick={() => onTracking(tracking.trim())}>
                Save the tracking
              </button>
            </>
          )}
        </li>
      ))}
    </ol>
  )
}

function BankFacts({ bank }: { bank: Bank }) {
  const b = bank.current
  return (
    <>
      {bank.due_by && (
        <p className="hint">
          Due by {bank.due_by}
          {bank.late && (
            <>
              {' '}
              <span className="pill flag">Late</span>
            </>
          )}
        </p>
      )}
      {b ? (
        <p data-testid="bank-current">
          <strong>{b.holder}</strong>,{' '}
          {Object.entries(b.account_fields)
            .map(([k, v]) => `${FIELD_WORDS[k] ?? k}: ${v}`)
            .join(', ')}
          <br />
          <span className="pill" data-testid="bank-status">
            {BANK_WORDS[b.status] ?? b.status}
          </span>{' '}
          <span className="hint">Given on {day(b.given_at)}</span>
        </p>
      ) : (
        <p data-testid="bank-none">
          No account is waiting for a check or checked. If a reviewer did not accept the last one, their reason was mailed to the lead.
        </p>
      )}
    </>
  )
}

// ---------- the lead ----------

function LeadDecisions({ dealId, state, currency, onChange }: { dealId: string; state: string; currency: string; onChange: () => void }) {
  const { data, error: loadError, reload } = useData<Decisions>(`/api/deals/${dealId}/closing-decisions`)
  const { error, run } = useRun()
  const [sure, setSure] = useState<string | null>(null)
  if (loadError && !data) return <Problem error={loadError} />
  if (!data || data.state !== state) return null
  // in `closing` the lead decides only during a payout exception, and the decision applies at once
  const atOnce = state === 'closing'
  const decide = (pid: string, decision: string) =>
    void run(async () => {
      await api(`/api/deals/${dealId}/closing-decisions/${pid}`, 'POST', { decision })
      setSure(null)
      await reload()
      onChange()
    })
  return (
    <div data-testid="lead-decisions">
      <h3>Closing decisions</h3>
      <p className="hint">
        {atOnce
          ? 'The company was paid before everyone was decided. A decision here applies at once.'
          : 'Decide for everyone who has not paid in full or cannot yet go into the allocation. The decisions apply when a reviewer starts closing; nobody waiting can be left open by then.'}
      </p>
      <DecisionSummary data={data} currency={currency} />
      <Problem error={error} />
      {data.people.length === 0 ? (
        <p className="hint">Nobody needs a decision.</p>
      ) : (
        <ul className="list stacked">
          {data.people.map((p) => (
            <li key={p.participation} data-testid="decision-row">
              <PersonFacts p={p} currency={currency} />
              {p.choices.length > 0 && (
                <div className="row">
                  {p.choices.map((c) =>
                    c === 'exclude_refund' && atOnce && sure !== p.participation ? (
                      <button key={c} type="button" className="secondary" onClick={() => setSure(p.participation)}>
                        {DECISION_WORDS[c]}
                      </button>
                    ) : (
                      <button
                        key={c}
                        type="button"
                        className={c === 'exclude_refund' && atOnce ? 'danger' : 'secondary'}
                        disabled={p.decision === c}
                        aria-pressed={p.decision === c}
                        onClick={() => decide(p.participation, c)}
                      >
                        {c === 'exclude_refund' && atOnce ? `Yes, exclude ${p.name} now` : DECISION_WORDS[c]}
                      </button>
                    ),
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function LeadBank({ dealId, state, bank, onDone }: { dealId: string; state: string; bank: Bank; onDone: () => void }) {
  const [holder, setHolder] = useState('')
  const [sort, setSort] = useState('')
  const [account, setAccount] = useState('')
  const [iban, setIban] = useState('')
  const [said, setSaid] = useState('')
  const { error, run } = useRun()
  const submit = (x: FormEvent) => {
    x.preventDefault()
    void run(async () => {
      setSaid('')
      const account_fields = Object.fromEntries(Object.entries({ sort_code: sort, account_number: account, iban }).filter(([, v]) => v.trim()))
      if (!bankDetailsGiven(account_fields)) throw new Error(BANK_DETAILS_NEEDED)
      await api(`/api/deals/${dealId}/investee-bank`, 'POST', { holder, account_fields })
      setHolder('')
      setSort('')
      setAccount('')
      setIban('')
      setSaid('Saved. A reviewer checks it before the company is paid.')
      onDone()
    })
  }
  return (
    <div data-testid="lead-bank">
      <h3>The company's bank account</h3>
      <p className="hint">
        The money for the investment is paid into this account. It must be in the company's own name. A reviewer checks it outside this software before the
        company is paid; giving a new one replaces the old one, which must then be checked again.
      </p>
      <BankFacts bank={bank} />
      {BANK_OPEN.includes(state) && (
        <form onSubmit={submit} data-testid="lead-bank-form">
          <label>
            Account holder (the company's legal name)
            <input required maxLength={200} value={holder} onChange={(e) => setHolder(e.target.value)} />
          </label>
          <label>
            Sort code
            <input maxLength={100} value={sort} onChange={(e) => setSort(e.target.value)} />
          </label>
          <label>
            Account number
            <input maxLength={100} value={account} onChange={(e) => setAccount(e.target.value)} />
          </label>
          <label>
            IBAN
            <input maxLength={100} value={iban} onChange={(e) => setIban(e.target.value)} />
          </label>
          <Problem error={error} />
          {said && <p role="status">{said}</p>}
          <button type="submit" className="secondary">
            {bank.current ? 'Give a new account' : 'Give the account'}
          </button>
        </form>
      )}
    </div>
  )
}

/** On the lead's deal page from `live` on: the closing decisions, the task list and the company's bank account. */
export function LeadClosing({ dealId, state, currency, onChange }: { dealId: string; state: string; currency: string; onChange: () => void }) {
  const { data, error, reload } = useData<Tasks>(`/api/deals/${dealId}/closing-tasks`)
  if (![...BANK_OPEN, ...LISTED].includes(state)) return null
  return (
    <section className="card" data-testid="lead-closing">
      <h2>Getting to close</h2>
      {!!error && !data && <Problem error={error} />}
      {/* siblings: each needs its own key, or in `closing` React mixes the two up and leaves a second copy on screen */}
      {DECIDING.includes(state) && <LeadDecisions key={`decisions-${state}`} dealId={dealId} state={state} currency={currency} onChange={onChange} />}
      {LISTED.includes(state) && (
        <LeadFinalAmounts
          key={`final-${state}`}
          dealId={dealId}
          state={state}
          currency={currency}
          onChange={() => {
            void reload()
            onChange()
          }}
        />
      )}
      {data?.tasks && (
        <>
          <h3>Closing tasks</h3>
          <TaskList tasks={data.tasks} />
        </>
      )}
      {data && <LeadBank dealId={dealId} state={state} bank={data.bank_account} onDone={() => void reload()} />}
    </section>
  )
}

// ---------- the reviewer ----------

function ReviewBank({ dealId, bank, onDone }: { dealId: string; bank: Bank; onDone: () => void }) {
  const [note, setNote] = useState('')
  const { error, run } = useRun()
  const b = bank.current
  const decide = (decision: 'verify' | 'refuse') =>
    void run(async () => {
      await api(`/api/review/deals/${dealId}/investee-bank/${b!.version}/decide`, 'POST', { decision, note: note.trim() })
      setNote('')
      onDone()
    })
  return (
    <div data-testid="review-bank">
      <h3>The company's bank account</h3>
      <BankFacts bank={bank} />
      {bank.decision_note && <p className="prewrap">How it was checked: {bank.decision_note}</p>}
      {b?.status === 'pending' && (
        <>
          <p className="hint">Check it outside this software, for example by calling the company on a number you already know or from a bank letter.</p>
          <label>
            How you checked it, or why you do not accept it
            <textarea minLength={3} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <div className="row">
            <button type="button" disabled={note.trim().length < 3} onClick={() => decide('verify')}>
              The account is checked
            </button>
            <button type="button" className="secondary" disabled={note.trim().length < 3} onClick={() => decide('refuse')}>
              Do not accept it
            </button>
          </div>
        </>
      )}
      <Problem error={error} />
    </div>
  )
}

/** On `/review/:id` once closing is asked for: the decisions (read only), start closing or back to live, the task list, the account. */
export function ReviewClosing({ dealId, state, currency, onChange }: { dealId: string; state: string; currency: string; onChange: () => void }) {
  const decisions = useData<Decisions>(DECIDING.includes(state) ? `/api/review/deals/${dealId}/closing-decisions` : null)
  const tasks = useData<Tasks>(`/api/review/deals/${dealId}/closing-tasks`)
  const [sheetDone, setSheetDone] = useState<SheetDone | null>(null)
  // the list reads again when the deal moves on elsewhere on the page (closing the deal ends stage ⑤ on the server)
  const seen = useRef(state)
  const reloadTasks = tasks.reload
  useEffect(() => {
    if (seen.current === state) return
    seen.current = state
    void reloadTasks()
  }, [state, reloadTasks])
  const [reason, setReason] = useState('')
  const [moneyNote, setMoneyNote] = useState('')
  const [said, setSaid] = useState('')
  const { error, run } = useRun()
  if (![...BANK_OPEN, ...LISTED].includes(state)) return null
  const post = (path: string, body: unknown, done: string) =>
    void run(async () => {
      setSaid('')
      await api(`/api/review/deals/${dealId}/${path}`, 'POST', body)
      setSaid(done)
      setReason('')
      setMoneyNote('')
      await Promise.all([decisions.reload(), tasks.reload()])
      onChange()
    })
  const d = decisions.data
  const t = tasks.data
  const excluding = d?.people.filter((p) => p.decision === 'exclude_refund').length ?? 0
  const sheetKey = `${t?.tasks?.find((x) => x.status === 'current')?.stage ?? ''}-${t?.bank_account.current?.version ?? ''}-${t?.bank_account.current?.status ?? ''}`
  return (
    <section className="card" data-testid="review-closing">
      <h2>Closing</h2>
      {!!tasks.error && !t && <Problem error={tasks.error} />}
      {DECIDING.includes(state) && d && (
        <>
          <h3>The lead's closing decisions</h3>
          <DecisionSummary data={d} currency={currency} />
          <ul className="list stacked">
            {d.people.map((p) => (
              <li key={p.participation} data-testid="review-decision-row">
                <PersonFacts p={p} currency={currency} />
              </li>
            ))}
          </ul>
        </>
      )}
      {state === 'closing_requested' && (
        <>
          <p className="hint">
            Starting closing applies the lead's decisions
            {excluding > 0 && <> ({excluding} excluded and refunded)</>}, starts the task list and tells the lead.
          </p>
          <button type="button" onClick={() => post('start-closing', {}, 'Closing has started.')}>
            Start closing
          </button>
        </>
      )}
      {state === 'closing' && (
        <details data-testid="return-to-live">
          <summary>Send the deal back to live</summary>
          <p className="hint">The links open again, the decisions and the task list end, and the lead is told your reason.</p>
          <label>
            Reason (the lead reads it)
            <textarea minLength={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <label>
            Only if a release sheet is open: how you know no money went to the company
            <textarea maxLength={2000} value={moneyNote} onChange={(e) => setMoneyNote(e.target.value)} />
          </label>
          <button
            type="button"
            className="secondary"
            disabled={reason.trim().length < 3}
            onClick={() =>
              post('return-to-live', { reason: reason.trim(), ...(moneyNote.trim() ? { money_not_sent: moneyNote.trim() } : {}) }, 'The deal is live again.')
            }
          >
            Send it back to live
          </button>
        </details>
      )}
      {said && (
        <p role="status" data-testid="review-closing-said">
          {said}
        </p>
      )}
      <Problem error={error} />
      {state === 'closing' && <ReviewHandoff dealId={dealId} onChange={() => void tasks.reload()} />}
      {state === 'closing' && (!!t || !!tasks.error) && (
        // the sheet reads again when the stage or the account moves (a sheet is drawn up only at the payout stage, on a checked account).
        // Not before the task list has answered or failed: its first answer changes the key, and would build the sheet again under an approval
        <ReleaseSheet key={sheetKey} dealId={dealId} done={sheetDone} onDone={setSheetDone} onChange={() => void tasks.reload()} />
      )}
      {(state === 'settled' || state === 'closed') && <ApprovedSheet dealId={dealId} />}
      {t?.tasks && (
        <>
          <h3>Closing tasks</h3>
          <TaskList
            tasks={t.tasks}
            onAdvance={
              state === 'closing'
                ? (task, note) => post('closing-tasks/advance', { stage: task.stage, ...(note ? { note } : {}) }, `“${task.label}” is done.`)
                : undefined
            }
            onTracking={state === 'closing' ? (ref) => post('closing-tasks/tracking', { tracking_ref: ref }, 'The tracking is saved.') : undefined}
          />
        </>
      )}
      {t && <ReviewBank dealId={dealId} bank={t.bank_account} onDone={() => void tasks.reload()} />}
    </section>
  )
}
