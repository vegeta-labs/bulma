// R-NTF-02: what the real mode could not send, for the admin, who is the only one able to mend the mail settings.
import type { UnsentMail } from '../lib/outbox.ts'
import { useData } from './DealShared.tsx'
import { Problem } from './Investor.tsx'

/** A try that is overdue (by the server's clock) waits for its turn: the queue sends one mail at a time. */
const nextTry = (at: string | null, overdue: boolean) => (!at ? 'none, given up' : overdue ? `as soon as it can, due since ${when(at)}` : when(at))
const when = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`

export function UnsentMailSection() {
  const { data, error, reload } = useData<UnsentMail>('/api/mail/unsent')
  return (
    <section className="card" data-testid="unsent-mail">
      <h2>Mail that could not be sent</h2>
      <Problem error={error} />
      {data && !data.set_up && <p className="warning">Email is not set up on this instance. New registrations and requests for a password reset are refused, and no other mail can go out.</p>}
      {data && data.waiting.count > 0 && (
        <p className="warning">
          {data.waiting.count} {data.waiting.count === 1 ? 'mail has' : 'mails have'} not been tried yet. The oldest has waited since {when(data.waiting.since!)}.
        </p>
      )}
      {data && data.total === 0 && data.waiting.count === 0 && <p>Nothing to show.</p>}
      {data && data.total > data.mail.length && (
        <p>
          The first {data.mail.length} of {data.total} are shown, urgent ones first.
        </p>
      )}
      {data && data.mail.length > 0 && (
        <ul className="list">
          {data.mail.map((m) => (
            <li key={m.id}>
              <div>
                <strong>{m.label}</strong>, to {m.to ?? 'an account since deleted'}
                <p className={m.urgent ? 'warning' : undefined}>{m.advice}</p>
                <dl className="details">
                  {m.error && (
                    <div>
                      <dt>Why</dt>
                      <dd>
                        {m.error}: {m.error_words}
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt>Tried</dt>
                    <dd>{m.attempts === 0 ? 'not yet: other mail is holding it up' : m.attempts === 1 ? 'once' : `${m.attempts} times`}</dd>
                  </div>
                  <div>
                    <dt>Next try</dt>
                    <dd>{nextTry(m.next_attempt_at, m.overdue)}</dd>
                  </div>
                  <div>
                    <dt>Written</dt>
                    <dd>{when(m.queued_at)}</dd>
                  </div>
                </dl>
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="hint">A mail leaves this list when your mail server takes it, when it is no longer needed, or 30 days after the last try. An empty list does not mean that every mail arrived.</p>
      <button type="button" className="secondary" onClick={reload}>
        Refresh
      </button>
    </section>
  )
}
