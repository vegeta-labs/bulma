// The people who own or control the company (decision R22): the lead's list, each person's own link page (no account), the reviewer's list.
import { useEffect, useState } from 'react'
import { bpsToPercent, percentToBps } from '../lib/pounds.ts'
import { api, uploadFile } from './api.ts'
import { fileLink } from './browser.ts'
import { DOCUMENT_WORDS, useData } from './DealShared.tsx'
import { Problem, useRun } from './Investor.tsx'

/** The states where the list can still change (the server's LIST_OPEN). */
const LIST_OPEN = ['in_review', 'approved', 'live', 'closing_requested', 'closing']

const words = (o: Record<string, string>): Record<string, string> => Object.assign(Object.create(null) as Record<string, string>, o)
export const CONTROLLER_WORDS = words({
  waiting: 'Waiting for their documents',
  submitted: 'Sent, waiting for a reviewer',
  approved: 'Passed',
  returned: 'Sent back to them',
  rejected: 'Refused',
})
const KIND_WORDS = words({ owner: 'Owns shares', controller: 'Controls the company' })
const PERSON_DOCS = words({ ...DOCUMENT_WORDS, identity_document: 'Identity document (passport or driving licence)' })
const canChange = (s: string) => s === 'waiting' || s === 'returned'

interface Person {
  id: string
  name: string
  email: string
  kind: string
  ownership_bps: number
  needs_check: boolean
  status: string
  return_reason: string | null
  files_received: number
  expires_on: string | null
  removed: boolean
}
interface ListView {
  threshold_bps: number
  list_sha256: string
  list_confirmed: boolean
  gaps: string[]
  people: Person[]
}

function Who({ p }: { p: Person }) {
  return (
    <>
      <strong>{p.name}</strong> <span className="hint">{p.email}</span>
      <br />
      {KIND_WORDS[p.kind] ?? p.kind}, {bpsToPercent(p.ownership_bps)}% of the shares. {p.needs_check ? 'Needs an identity check.' : 'No identity check needed.'}
    </>
  )
}

function Gaps({ gaps, testid }: { gaps: string[]; testid: string }) {
  return gaps.length ? (
    <ul data-testid={testid}>
      {gaps.map((g) => (
        <li key={g}>{g}</li>
      ))}
    </ul>
  ) : (
    <p role="status" data-testid={`${testid}-none`}>
      The list is confirmed and everyone who needs a check has passed.
    </p>
  )
}

// ---------- the lead ----------

export function LeadControllers({ dealId, state, onChange }: { dealId: string; state: string; onChange: () => void }) {
  const { data, error: loadError, reload } = useData<ListView>(`/api/deals/${dealId}/controllers`)
  const { error, run } = useRun()
  const [sent, setSent] = useState('')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [kind, setKind] = useState('owner')
  const [share, setShare] = useState('')
  const open = LIST_OPEN.includes(state)
  if (loadError && !data)
    return (
      <section className="card" data-testid="controllers">
        <h2>People who own or control the company</h2>
        <Problem error={loadError} />
      </section>
    )
  if (!data) return null
  const people = data.people.filter((p) => !p.removed)
  const act = (path: string, done: string) =>
    run(async () => {
      setSent('')
      await api(`/api/deals/${dealId}/controllers/${path}`, 'POST')
      setSent(done)
      await reload()
      onChange()
    })
  return (
    <section className="card" data-testid="controllers">
      <h2>People who own or control the company</h2>
      <p className="hint">
        List everyone who owns more than {bpsToPercent(data.threshold_bps)}% of the company and everyone who controls it another way. Each of them needs an
        identity check before the deal can close. Each gets a link of their own; you see how far each has got, not their documents. A reviewer confirms the list
        is complete, and any change to it needs confirming again.
      </p>
      <Gaps gaps={data.gaps} testid="controller-gaps" />
      <Problem error={error} />
      {sent && <p role="status">{sent}</p>}
      <ul className="list">
        {people.map((p) => (
          <li key={p.id} data-testid="controller-row">
            <div>
              <Who p={p} />
              <br />
              <span className="pill" data-testid="controller-status">
                {CONTROLLER_WORDS[p.status] ?? p.status}
              </span>{' '}
              Documents received: <span data-testid="controller-files">{p.files_received}</span>.
              {p.expires_on && p.status === 'approved' && <span className="hint"> The pass counts until {p.expires_on}.</span>}
              {p.return_reason && <p>Reason: {p.return_reason}</p>}
            </div>
            {open && (
              <div className="row">
                {canChange(p.status) && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => act(`${p.id}/link`, `A link is on its way to ${p.email}. Any earlier link no longer works.`)}
                  >
                    Send a link to {p.name}
                  </button>
                )}
                <button type="button" className="secondary" onClick={() => act(`${p.id}/remove`, `${p.name} is no longer on the list.`)}>
                  Remove {p.name}
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {!people.length && <p>Nobody is on the list yet.</p>}
      {open ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              setSent('')
              // §5.8: an empty share is never taken as 0; someone who holds no shares is given 0 on purpose
              if (!share.trim()) throw new Error('Give their share of the company. Enter 0 if they hold no shares.')
              const ownership_bps = percentToBps(share)
              if (ownership_bps === null) throw new Error('The share must be a percentage from 0 to 100, with at most two decimals.')
              await api(`/api/deals/${dealId}/controllers`, 'POST', { name, email, kind, ownership_bps })
              setName('')
              setEmail('')
              setShare('')
              setSent(`${name} is on the list. Send them a link when you are ready.`)
              await reload()
              onChange()
            })
          }}
        >
          <h3>Add a person</h3>
          <p className="hint">To change someone's details, remove them and add them again; their check starts again.</p>
          <label>
            Full name *
            <input required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            Email *
            <input type="email" required maxLength={320} value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label>
            How they are connected *
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="owner">{KIND_WORDS.owner}</option>
              <option value="controller">{KIND_WORDS.controller}</option>
            </select>
          </label>
          <label>
            Share of the company (%) *
            <input inputMode="decimal" required value={share} onChange={(e) => setShare(e.target.value)} />
          </label>
          <button type="submit" className="secondary">
            Add to the list
          </button>
        </form>
      ) : (
        <p className="hint">The list can no longer change for this deal.</p>
      )}
    </section>
  )
}

// ---------- the person's own link ----------

interface LinkView {
  public_code: string
  company: string
  name: string
  email: string
  kind: string
  ownership_bps: number
  status: string
  return_reason: string | null
  required: string[]
  uploaded: Array<{ id: string; requirement: string; display_name: string }>
  link_expires_at: string
}

export function ControllerPage({ token }: { token: string }) {
  const [data, setData] = useState<LinkView | null>(null)
  const [broken, setBroken] = useState<unknown>(null)
  const [right, setRight] = useState(false)
  const { error, run } = useRun()
  const load = async () => {
    try {
      setData(await api<LinkView>('/api/controller/view', 'POST', { token }))
    } catch (x) {
      setBroken(x)
    }
  }
  useEffect(() => {
    void load()
    // once for this link
  }, [token]) // eslint-disable-line
  if (broken)
    return (
      <div className="card narrow">
        <h1>Identity check</h1>
        <Problem error={broken} />
        <p className="hint">Ask the person who leads the deal to send you a new link.</p>
      </div>
    )
  if (!data) return <p>Loading…</p>
  const open = canChange(data.status)
  const missing = data.required.filter((r) => !data.uploaded.some((f) => f.requirement === r))
  const add = (requirement: string, files: File[]) =>
    run(async () => {
      for (const f of files)
        await uploadFile(`/api/controller/files?requirement=${requirement}&name=${encodeURIComponent(f.name)}`, f, { 'x-controller-token': token })
      await load()
    })
  return (
    <section className="card" data-testid="controller-page">
      <h1>Identity check for {data.company}</h1>
      <p>
        The company is raising money in deal {data.public_code}, and you are listed as someone who owns or controls it. You do not need an account.{' '}
        <span className="hint">This link works until {new Date(data.link_expires_at).toLocaleDateString()}.</span>
      </p>
      <p>
        <span className="pill" data-testid="controller-page-status">
          {CONTROLLER_WORDS[data.status] ?? data.status}
        </span>
      </p>
      <div className="party" data-testid="controller-details">
        <h3>What the lead wrote about you</h3>
        <p>
          {data.name}, {data.email}
          <br />
          {KIND_WORDS[data.kind] ?? data.kind}, {bpsToPercent(data.ownership_bps)}% of the shares.
        </p>
      </div>
      {data.return_reason && open && (
        <p className="warning" data-testid="controller-return-reason">
          We need more: {data.return_reason}
        </p>
      )}
      <Problem error={error} />
      {data.required.map((r) => (
        <div key={r} className="party" data-testid={`controller-doc-${r}`}>
          <h3>{PERSON_DOCS[r] ?? r} *</h3>
          <ul className="list">
            {data.uploaded
              .filter((f) => f.requirement === r)
              .map((f) => (
                <li key={f.id}>
                  <span>{f.display_name}</span>
                  {open && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() =>
                        run(async () => {
                          await api('/api/controller/files/remove', 'POST', { token, file_id: f.id })
                          await load()
                        })
                      }
                    >
                      Remove {f.display_name}
                    </button>
                  )}
                </li>
              ))}
          </ul>
          {open && (
            <label>
              Add {PERSON_DOCS[r] ?? r} (PDF, PNG or JPEG)
              <input
                type="file"
                multiple
                accept="application/pdf,image/png,image/jpeg"
                onChange={(e) => {
                  // a copy first: clearing the box empties the list it holds
                  void add(r, Array.from(e.target.files ?? []))
                  e.target.value = ''
                }}
              />
            </label>
          )}
        </div>
      ))}
      {open ? (
        <>
          <label className="check block">
            <input type="checkbox" checked={right} onChange={(e) => setRight(e.target.checked)} /> What the lead wrote about me is right
          </label>
          <p className="hint">If it is not, do not send: tell the person who leads the deal, who can correct it and send you a new link.</p>
          {missing.length > 0 && <p className="hint">Still to add: {missing.map((r) => PERSON_DOCS[r] ?? r).join(', ')}.</p>}
          <button
            type="button"
            disabled={!right || missing.length > 0}
            onClick={() =>
              run(async () => {
                await api('/api/controller/submit', 'POST', { token, details_confirmed: true })
                await load()
              })
            }
          >
            Send the documents
          </button>
        </>
      ) : (
        <p role="status" data-testid="controller-sent">
          {data.status === 'approved'
            ? 'You have passed this check. Nothing more is needed.'
            : data.status === 'rejected'
              ? 'This check was not passed. The person who leads the deal has been told.'
              : 'Thank you. A reviewer will look at these next.'}
        </p>
      )}
    </section>
  )
}

// ---------- a reviewer with no stake ----------

interface ReviewPerson extends Person {
  files: Array<{ id: string; requirement: string; display_name: string }>
  reviewed_sha256: string
}

function ReviewRow({ dealId, p, reload }: { dealId: string; p: ReviewPerson; reload: () => Promise<unknown> }) {
  const [reason, setReason] = useState('')
  const [sureRefuse, setSureRefuse] = useState(false)
  const { error, run } = useRun()
  const decide = (decision: 'approve' | 'return' | 'reject') =>
    run(async () => {
      await api(`/api/review/deals/${dealId}/controllers/${p.id}/decide`, 'POST', {
        decision,
        reason: decision === 'approve' ? null : reason,
        reviewed_sha256: p.reviewed_sha256,
      })
      setReason('')
      setSureRefuse(false)
      await reload()
    })
  return (
    <li data-testid="review-controller-row">
      <div>
        <Who p={p} />
        <br />
        {p.removed ? (
          <span className="pill">Removed from the list</span>
        ) : (
          <span className="pill" data-testid="review-controller-status">
            {CONTROLLER_WORDS[p.status] ?? p.status}
          </span>
        )}
        {p.expires_on && p.status === 'approved' && <span className="hint"> The pass counts until {p.expires_on}.</span>}
        {p.return_reason && <p>Reason given: {p.return_reason}</p>}
        {p.files.length > 0 && (
          <ul data-testid="review-controller-files">
            {p.files.map((f) => (
              <li key={f.id}>
                <a {...fileLink(`/api/review/deals/${dealId}/controllers/${p.id}/files/${f.id}`, f.display_name)}>
                  {f.display_name}
                </a>{' '}
                <span className="hint">{PERSON_DOCS[f.requirement] ?? f.requirement}</span>
              </li>
            ))}
          </ul>
        )}
        <Problem error={error} />
        {!p.removed && p.status === 'submitted' && (
          <>
            <label>
              Reason, shown to the lead (needed to send back or refuse)
              <textarea rows={2} maxLength={5000} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            <div className="row">
              <button type="button" onClick={() => decide('approve')}>
                Pass {p.name}
              </button>
              <button type="button" className="secondary" disabled={!reason.trim()} onClick={() => decide('return')}>
                Send back to {p.name}
              </button>
              {sureRefuse ? (
                <button type="button" className="danger" disabled={!reason.trim()} onClick={() => decide('reject')}>
                  Yes, refuse {p.name}
                </button>
              ) : (
                <button type="button" className="secondary" disabled={!reason.trim()} onClick={() => setSureRefuse(true)}>
                  Refuse
                </button>
              )}
            </div>
            {sureRefuse && <p className="hint">A refused check cannot be sent again. The deal cannot close until the list is settled with a reviewer.</p>}
          </>
        )}
      </div>
    </li>
  )
}

export function ReviewControllers({ dealId, state }: { dealId: string; state: string }) {
  const { data, error: loadError, reload } = useData<Omit<ListView, 'people'> & { people: ReviewPerson[] }>(`/api/review/deals/${dealId}/controllers`)
  const [complete, setComplete] = useState(false)
  const { error, run } = useRun()
  if (loadError && !data)
    return (
      <section className="card" data-testid="review-controllers">
        <h2>People who own or control the company</h2>
        <Problem error={loadError} />
      </section>
    )
  if (!data) return null
  return (
    <section className="card" data-testid="review-controllers">
      <h2>People who own or control the company</h2>
      <p className="hint">
        The lead lists everyone who owns more than {bpsToPercent(data.threshold_bps)}% of the company or controls it another way. Check the list against the
        company's own records, then each person's documents.
      </p>
      <Gaps gaps={data.gaps} testid="review-controller-gaps" />
      <ul className="list">
        {data.people.map((p) => (
          <ReviewRow key={p.id} dealId={dealId} p={p} reload={reload} />
        ))}
      </ul>
      {!data.people.length && <p>Nobody is on the list yet.</p>}
      <Problem error={error} />
      {data.list_confirmed ? (
        <p role="status" data-testid="controller-list-confirmed">
          The list as it stands is confirmed complete.
        </p>
      ) : (
        LIST_OPEN.includes(state) && (
          <>
            <label className="check block">
              <input type="checkbox" checked={complete} onChange={(e) => setComplete(e.target.checked)} /> I checked this list against the company's records and
              it names everyone who owns more than {bpsToPercent(data.threshold_bps)}% or controls the company
            </label>
            <button
              type="button"
              disabled={!complete}
              onClick={() =>
                run(async () => {
                  await api(`/api/review/deals/${dealId}/controllers/confirm`, 'POST', { list_sha256: data.list_sha256 })
                  setComplete(false)
                  await reload()
                })
              }
            >
              Confirm the list is complete
            </button>
          </>
        )
      )}
    </section>
  )
}
