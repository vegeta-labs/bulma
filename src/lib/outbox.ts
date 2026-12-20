// R23, R-NTF-02: the durable mail queue's rules. A mail is written in the same transaction as the change it reports; a worker
// sends it later and, before every attempt (retries too), decides again from what is true then (tech design "外发邮件").
import type { Mode } from './instance.ts'

/** Whom a queued mail is for, and so what is checked again before each attempt. */
export type Audience =
  /** Account links and notices to an address that was typed, and people with no account (investee contacts, parties). */
  | { kind: 'address' }
  /** R-NTF-01 urgent notice: never stopped by a gate, a hold or an approval. Goes to the person's current address. */
  | { kind: 'urgent'; userId: string }
  /** A notice about a person's own account. */
  | { kind: 'account'; userId: string }
  /** A targeted invitation (R-LNK-07): only while it is still open, the deal live and not held. */
  | { kind: 'invite'; inviteId: string; dealId: string }
  /** The lead or a co-lead of a deal: only while they still are. */
  | { kind: 'lead'; userId: string; dealId: string }
  /** R-NTF-01: a reminder to an investor, only while what it reminds about is still to do and the deal is not held. */
  | { kind: 'reminder'; userId: string; dealId: string; about: ReminderAbout; aboutId: string }
  /** R-COM-04: a lead's message: only while the person still takes part and the deal is not held; content decided per attempt. */
  | { kind: 'message'; userId: string; dealId: string; messageId: string }

/** commit: a bound invitation with no commitment yet; payment: a participation that owes; reconfirm: one asked to reconfirm. */
export type ReminderAbout = 'commit' | 'payment' | 'reconfirm'
export type AudienceKind = Audience['kind']
export const AUDIENCE_KINDS: readonly AudienceKind[] = ['address', 'urgent', 'account', 'invite', 'lead', 'reminder', 'message']

/** What the worker read just before an attempt. Only the fields the audience needs are read. */
export interface SendFacts {
  modeNow: Mode
  /** The account named by the audience; null when it does not exist. */
  user?: { email: string; disabled: boolean; anonymised: boolean } | null
  /** invite: still open; lead: still the lead or a co-lead; reminder: still to do; message: still takes part in the deal. */
  stillHolds?: boolean
  /** invite: the deal is live; reminder: the deal is in a state where the step can still be done. */
  dealLive?: boolean
  /** invite, reminder, message: a hold at any level (R-CMP-01). */
  held?: boolean
}

export type CancelReason = 'mode_changed' | 'no_recipient' | 'recipient_disabled' | 'role_ended' | 'deal_not_live' | 'held'
export type SendDecision = { send: true; to: string } | { send: false; reason: CancelReason }

/**
 * R-NTF-02: decided again before every attempt. A mail queued in one mode never goes out in the other: sandbox mail never
 * leaves, and the switch ends what the sandbox started (R-OP-01).
 */
export function decideSend(a: Audience, queuedTo: string, queuedMode: Mode, f: SendFacts): SendDecision {
  if (f.modeNow !== queuedMode) return { send: false, reason: 'mode_changed' }
  switch (a.kind) {
    case 'address':
      return { send: true, to: queuedTo }
    case 'urgent':
      // a closed account may still hold payment details, so it is told; an anonymised one has no address left
      if (!f.user || f.user.anonymised) return { send: false, reason: 'no_recipient' }
      return { send: true, to: f.user.email }
    case 'account':
    case 'lead':
    case 'reminder':
      if (!f.user || f.user.anonymised) return { send: false, reason: 'no_recipient' }
      if (f.user.disabled) return { send: false, reason: 'recipient_disabled' }
      if (a.kind !== 'account' && !f.stillHolds) return { send: false, reason: 'role_ended' }
      // a reminder never asks for money or a decision while the deal is paused (R-CMP-01)
      if (a.kind === 'reminder' && f.held) return { send: false, reason: 'held' }
      if (a.kind === 'reminder' && !f.dealLive) return { send: false, reason: 'deal_not_live' }
      return { send: true, to: f.user.email }
    case 'message':
      if (!f.user || f.user.anonymised) return { send: false, reason: 'no_recipient' }
      if (f.user.disabled) return { send: false, reason: 'recipient_disabled' }
      // R-CMP-01: queued promotional mail stops while the deal is paused
      if (f.held) return { send: false, reason: 'held' }
      if (!f.stillHolds) return { send: false, reason: 'role_ended' }
      return { send: true, to: f.user.email }
    case 'invite':
      if (!f.stillHolds) return { send: false, reason: 'role_ended' }
      if (f.held) return { send: false, reason: 'held' }
      if (!f.dealLive) return { send: false, reason: 'deal_not_live' }
      return { send: true, to: queuedTo }
  }
}

/** R28 (8): five retries after the first attempt, the wait growing to at most 24 hours; then it is given up and an admin sees it on Home. */
export const RETRY_MINUTES = [1, 10, 60, 6 * 60, 24 * 60] as const
export const MAX_ATTEMPTS = 1 + RETRY_MINUTES.length

/** After `attempts` failed attempts: when to try again, or null when it has run out of tries. */
export function nextAttemptAt(attempts: number, failedAt: Date): Date | null {
  if (attempts < 1 || attempts >= MAX_ATTEMPTS) return null
  return new Date(failedAt.getTime() + RETRY_MINUTES[attempts - 1]! * 60_000)
}

// ---------- R-NTF-02: mail that could not be sent, on an admin's Home ----------

/** A mail not tried this long after it was due is waiting behind a server that does not answer (the queue sends one at a time). */
export const BACKLOG_MINUTES = 10
/** A mail given up is listed this long; its body is gone by then, so it cannot be sent again. */
export const GIVEN_UP_DAYS = 30
export const UNSENT_SHOWN = 50

export const unsentSince = (now: Date) => ({
  dueBefore: new Date(now.getTime() - BACKLOG_MINUTES * 60_000),
  givenUpAfter: new Date(now.getTime() - GIVEN_UP_DAYS * 86_400_000),
})

/** What the admin is sent. Never the subject, the body, a link or the deal. */
export interface UnsentMail {
  /** Whether the operator set up a mail server at all. */
  set_up: boolean
  /** Due for a while and never tried. */
  waiting: { count: number; since: string | null }
  total: number
  mail: Array<{ id: string; to: string | null; label: string; advice: string; urgent: boolean; attempts: number; error: string | null; error_words: string | null; overdue: boolean; next_attempt_at: string | null; queued_at: string }>
}

const MAYBE_SECURITY = 'It may also be a security notice: if this person’s email address or two-step sign-in changed recently, reach them another way.'

/** Notices that someone's way of signing in was changed, known by their subject: right after the urgent ones on the admin's list. */
export const SECURITY_SUBJECTS = { mfa_reset: 'Your two-step sign-in was reset', email_changed: 'Your email address was changed' } as const

/** What kind of mail it is and what an admin can do about it: fixed words, so nothing from the mail itself is shown. */
export const UNSENT_WORDS: Readonly<Record<AudienceKind, { label: string; advice: string }>> = {
  urgent: {
    label: 'Urgent notice about payment',
    // also says that a pause has ended, and tells staff not to pay the company: so it never says that paying is fine
    advice: 'Contact this person another way now; do not wait for another try. They may be about to send money on details that no longer hold. Ask them to send nothing until they, or a reviewer with them, have read in the app what each of their deals says now.',
  },
  address: {
    label: 'Account link, or a notice to an address',
    advice: `If the app gives up on it, the person, or whoever sent them the link, starts that step again. ${MAYBE_SECURITY}`,
  },
  account: { label: 'Notice to an account holder', advice: `Most of these can be seen after signing in. ${MAYBE_SECURITY}` },
  invite: { label: 'Invitation to a deal, or a reminder of one', advice: 'Tell the lead who invited this person.' },
  message: { label: 'Message from a lead', advice: 'Tell the lead who wrote to this person.' },
  lead: { label: 'Notice to a lead', advice: 'The lead sees it after signing in.' },
  reminder: { label: 'Reminder to an investor', advice: 'The investor sees what is still to do after signing in.' },
}

/** Our own code for a waiting mail that the keys do not open. */
export const UNREADABLE = 'EUNREADABLE'

/** The stored error code in plain words. A code not listed is shown on its own. */
export function mailErrorWords(code: string): string {
  switch (code) {
    case UNREADABLE:
      return 'The waiting mail could not be opened. Check that the master keys in `secrets` are the ones this database was used with.'
    case 'ETLS':
    case 'EREQUIRETLS':
      return 'No encrypted connection: the mail server does not offer STARTTLS, or it failed. Mail is never sent unencrypted.'
    case 'ESOCKET':
      return 'No secure connection. Check that the server is up, the host, the port and the "secure" setting, and that its certificate is trusted.'
    case 'ETIMEDOUT':
      return 'The mail server took too long to connect or to answer. Check the host, the port and the firewall.'
    case 'ECONNECTION':
      return 'The app could not connect to the mail server, or the server ended the connection. Check the host, the port and the firewall.'
    case 'EDNS':
      return 'The mail server’s name was not found. Check the host.'
    case 'EAUTH':
    case 'ENOAUTH':
      return 'The mail server refused the user or the password.'
    case 'EENVELOPE':
      return 'The mail server refused the sender or this address.'
    case 'EMESSAGE':
      return 'The mail server refused the mail.'
    case 'EPROTOCOL':
      return 'The mail server gave an answer the app did not expect. Check the port and the "secure" setting.'
    default:
      return 'No more is known than this code.'
  }
}
