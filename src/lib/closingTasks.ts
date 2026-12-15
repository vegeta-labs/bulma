// The closing task list and the company's bank account (PRD R-CLS-02, R-CLS-02.1; tech design §8.3, D5 chunk 3c). Pure.
// Five stages in order; each says whom it waits on and by when, from the operator's numbers in the pack. Two stages end by
// themselves (the final amounts confirmed, the payout recorded); a reviewer ends the two about the company's agreement.
// The list is past stage 1 only while the confirmation holds: a confirmation that lapses takes it back (D5 chunk 4).
import { workingDayDeadline } from './deadline.ts'

export const STAGES = ['amounts', 'company_papers', 'signing', 'payout', 'documents'] as const
export type Stage = (typeof STAGES)[number]
export const PARTIES = ['lead', 'company', 'operator', 'investors'] as const
export type Party = (typeof PARTIES)[number]

export interface StageSetting {
  waiting_on: Party
  working_days: number
}
export interface TaskSettings {
  stages: Record<Stage, StageSetting>
  /** R-CLS-02.1: the company's account is due this many working days before the payout is expected. */
  bank_account_working_days: number
}

/** Used when a pack says nothing: the operator's own numbers replace them. */
export const DEFAULT_TASK_SETTINGS: TaskSettings = {
  stages: {
    amounts: { waiting_on: 'lead', working_days: 3 },
    company_papers: { waiting_on: 'company', working_days: 10 },
    signing: { waiting_on: 'lead', working_days: 5 },
    payout: { waiting_on: 'operator', working_days: 3 },
    documents: { waiting_on: 'operator', working_days: 5 },
  },
  bank_account_working_days: 5,
}

/** The deal's pack's numbers; a pack stored before the field existed has none. */
export const taskSettings = (pack: { closing_tasks?: TaskSettings } | null): TaskSettings => pack?.closing_tasks ?? DEFAULT_TASK_SETTINGS

/** The stages a reviewer ends by hand; the others end with the move they wait for. */
export const MANUAL_STAGES: readonly Stage[] = ['company_papers', 'signing']

export const nextStage = (s: Stage): Stage | null => STAGES[STAGES.indexOf(s) + 1] ?? null

export interface AdvanceFacts {
  /** The stage the reviewer saw as current; a stale page must not end the next one. */
  seen: Stage
  current: Stage | null
  dealState: string
  payoutException: boolean
  /** R-CLS-02.1: the company's current account has been checked, after the switch to the real mode. */
  bankVerified: boolean
}

/** Why a reviewer cannot end the current stage by hand, or null. */
export function advanceRefusal(f: AdvanceFacts): string | null {
  if (f.dealState !== 'closing' || f.current === null) return 'The task list runs only while the deal is closing.'
  if (f.payoutException) return 'Sort out the payout first.'
  if (f.seen !== f.current) return 'The task list has moved on since you looked. Look again.'
  if (!MANUAL_STAGES.includes(f.current))
    return f.current === 'amounts'
      ? 'This stage ends when the lead confirms the final amounts.'
      : f.current === 'payout'
        ? 'This stage ends when the payout is recorded.'
        : 'This stage ends when the deal is closed.'
  if (f.current === 'signing' && !f.bankVerified) return "A reviewer must check the company's bank account before the payout stage."
  return null
}

/** The end of the expected time of a stage entered at `entered`. */
export const stageExpectedBy = (entered: Date, s: StageSetting) => workingDayDeadline(entered, s.working_days)

/**
 * R-CLS-02.1: the account is due `bank_account_working_days` before the payout is expected, counted from the start of the
 * list over the expected times of the stages up to and including the payout. When that leaves no days, it is due at once.
 */
export function bankAccountDue(started: Date, t: TaskSettings): Date {
  const upToPayout = STAGES.slice(0, STAGES.indexOf('payout') + 1).reduce((n, s) => n + t.stages[s].working_days, 0)
  const days = upToPayout - t.bank_account_working_days
  return (days >= 1 && workingDayDeadline(started, days)) || started
}

/** The day a deadline falls on: it is the end of that day, so the instant itself is already the next day. */
export const lastDay = (deadline: Date) => new Date(deadline.getTime() - 1).toISOString().slice(0, 10)

/** Late once its time is over and it has not ended. */
export const isLate = (expectedBy: Date | null, doneAt: Date | null, now: Date) => !doneAt && !!expectedBy && now.getTime() >= expectedBy.getTime()

export type BankStatus = 'pending' | 'verified' | 'refused' | 'replaced'

/** Why the lead cannot give the company's account now, or null. Once paid the account no longer matters to this deal. */
export function bankChangeRefusal(f: { dealState: string; payoutException: boolean }): string | null {
  if (!['live', 'closing_requested', 'closing'].includes(f.dealState)) return "The company's bank account cannot be changed in this state."
  return f.payoutException ? 'Sort out the payout first.' : null
}

const LABEL: Record<Stage, string> = {
  amounts: 'Fees and final amounts',
  company_papers: "Waiting for the company's agreement",
  signing: 'Reviewing and signing the agreement',
  payout: 'Paying the company',
  documents: 'Documents to investors, then closed',
}
const PARTY: Record<Party, string> = { lead: 'the lead', company: 'the company', operator: 'the operator', investors: 'the investors' }
export const stageLabel = (s: Stage) => LABEL[s]

/** The mail for entering a stage (R-CLS-02): which stage, whom it waits on, and by when. */
export function stageMail(s: Stage, setting: StageSetting, expectedBy: Date | null): string {
  const n = STAGES.indexOf(s) + 1
  const by = expectedBy ? ` It is expected to end by ${lastDay(expectedBy)} (an estimate, in working days).` : ''
  return `The closing task list is at stage ${n} of 5: ${LABEL[s]}. It waits on ${PARTY[setting.waiting_on]}.${by}`
}
