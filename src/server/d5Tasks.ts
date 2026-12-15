// The closing task list and the company's bank account (PRD R-CLS-02, R-CLS-02.1; tech design §8.3, D5 chunk 3c). The rules
// are in `lib/closingTasks.ts`; this file reads the facts and writes each move with its mail in one transaction. The lead
// and co-leads see the list and give the account; a reviewer with no stake ends the manual stages and checks the account.
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  advanceRefusal,
  bankAccountDue,
  bankChangeRefusal,
  isLate,
  lastDay,
  nextStage,
  STAGES,
  stageExpectedBy,
  stageLabel,
  stageMail,
  taskSettings,
  type BankStatus,
  type Party,
  type Stage,
} from '../lib/closingTasks.ts'
import { BANK_DETAILS_NEEDED, bankDetailsGiven, sameHolder } from '../lib/entity.ts'
import { appendAudit } from '../store/audit.ts'
import type { Keyring } from '../store/crypto.ts'
import type { Tx } from '../store/db.ts'
import type { SessionUser } from './auth.ts'
import { tellLeads } from './allocation.ts'
import { packOf, payoutExceptionOpen, REAL_SINCE, type D3Deal, type Q } from './d3Core.ts'
import { tellReviewers } from './ledger.ts'
import { voidSheet } from './d5Release.ts'
import type { MailQueue } from './outbox.ts'
import { Refused } from './requests.ts'

const Note = z.string().trim().min(3).max(2000)
const Version = z.string().regex(/^[1-9][0-9]{0,6}$/).transform(Number)

interface TaskRow {
  id: string
  stage: Stage
  position: number
  waiting_on: Party
  working_days: number
  entered_at: Date | null
  expected_by: Date | null
  done_at: Date | null
  note: string | null
  tracking_ref: string | null
}
interface BankRow {
  id: string
  version: number
  holder: string
  account_fields: Record<string, string>
  status: BankStatus
  created_at: Date
  decided_at: Date | null
  decision_note: string | null
  decided_real: boolean
}

const currentList = async (c: Q, dealId: string) =>
  (
    await c.query<{ id: string; started_at: Date; bank_due_at: Date }>(
      'SELECT id, started_at, bank_due_at FROM closing_task_list WHERE deal_id = $1 AND ended_at IS NULL',
      [dealId],
    )
  ).rows[0] ?? null
const TASK_COLS = 'id, stage, position, waiting_on, working_days, entered_at, expected_by, done_at, note, tracking_ref'
const tasksOf = async (c: Q, list: string) =>
  (await c.query<TaskRow>(`SELECT ${TASK_COLS} FROM closing_task WHERE list_id = $1 ORDER BY position`, [list])).rows
const currentTask = (rows: readonly TaskRow[]) => rows.find((r) => r.entered_at && !r.done_at) ?? null
/** The running list's current stage, or null when no list runs (R-CLS-06 reads it). */
export async function currentStage(c: Q, dealId: string): Promise<Stage | null> {
  const list = await currentList(c, dealId)
  return list ? (currentTask(await tasksOf(c, list.id))?.stage ?? null) : null
}

/** The running list's stages and whether each is done, or null when no list runs (`close` reads it, R-CLS-02). */
export async function taskStatus(c: Q, dealId: string): Promise<{ stage: Stage; done: boolean }[] | null> {
  const list = await currentList(c, dealId)
  return list ? (await tasksOf(c, list.id)).map((r) => ({ stage: r.stage, done: r.done_at !== null })) : null
}

/**
 * The account the company would be paid into now: the latest one not refused or replaced, and not blanked by the expiry job
 * (Codex r2 M7: a payout can bring a cancelled deal back after that; the lead then gives the account again and it is checked).
 */
export async function currentBank(c: Q, dealId: string): Promise<BankRow | null> {
  return (
    (
      await c.query<BankRow>(
        `SELECT id, version, holder, account_fields, status, created_at, decided_at, decision_note, (decided_at IS NOT NULL AND decided_at >= ${REAL_SINCE}) AS decided_real
           FROM investee_bank_account WHERE deal_id = $1 AND status IN ('pending', 'verified') AND redacted_at IS NULL`,
        [dealId],
      )
    ).rows[0] ?? null
  )
}
/** R-CLS-02.1: checked by a reviewer, and after the switch to the real mode (decision R13). */
export const bankVerified = (b: BankRow | null) => b?.status === 'verified' && b.decided_real

/** `start_task_list`, in the transaction that enters `closing`: five stages from the pack, the first one entered. Returns its mail. */
export async function startTaskList(c: Tx, k: Keyring, deal: D3Deal, actor: string, now: Date): Promise<string> {
  const t = taskSettings(await packOf(c, deal))
  const list = randomUUID()
  await c.query('INSERT INTO closing_task_list (id, deal_id, started_by, started_at, bank_due_at) VALUES ($1, $2, $3, $4, $5)', [
    list,
    deal.id,
    actor,
    now,
    bankAccountDue(now, t),
  ])
  for (const [i, s] of STAGES.entries()) {
    const set = t.stages[s]
    const first = i === 0
    await c.query(
      'INSERT INTO closing_task (id, list_id, stage, position, waiting_on, working_days, entered_at, expected_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [randomUUID(), list, s, i + 1, set.waiting_on, set.working_days, first ? now : null, first ? stageExpectedBy(now, set) : null],
    )
  }
  await appendAudit(c, k, { actor, action: 'closing.task_list_started', entity: list, detail: { deal: deal.id } })
  return stageMail(STAGES[0], t.stages[STAGES[0]], stageExpectedBy(now, t.stages[STAGES[0]]))
}

/** `end_task_list`: going back to `live` or cancelling ends the running list; the next entry into `closing` starts a new one. */
export async function endTaskList(c: Tx, k: Keyring, dealId: string, why: 'returned_to_live' | 'cancelled', actor: string) {
  const r = await c.query<{ id: string }>(
    'UPDATE closing_task_list SET ended_at = clock_timestamp(), ended_why = $2 WHERE deal_id = $1 AND ended_at IS NULL RETURNING id',
    [dealId, why],
  )
  for (const row of r.rows) await appendAudit(c, k, { actor, action: 'closing.task_list_ended', entity: row.id, detail: { why } })
}

/** Ends the current stage and enters the next one, with the mail to the leads (R-CLS-02). Later chunks call it for the automatic stages. */
export async function enterNext(c: Tx, x: { k: Keyring; mail: MailQueue }, deal: D3Deal, current: TaskRow, actor: string, now: Date, note: string | null) {
  await c.query('UPDATE closing_task SET done_at = $2, done_by = $3, note = coalesce($4, note) WHERE id = $1', [current.id, now, actor, note])
  const next = nextStage(current.stage)
  if (next) {
    const row = (
      await c.query<TaskRow>(`SELECT ${TASK_COLS} FROM closing_task WHERE list_id = (SELECT list_id FROM closing_task WHERE id = $1) AND stage = $2`, [
        current.id,
        next,
      ])
    ).rows[0]!
    const by = stageExpectedBy(now, row)
    await c.query('UPDATE closing_task SET entered_at = $2, expected_by = $3 WHERE id = $1', [row.id, now, by])
    await tellLeads(c, x.mail, deal, `Closing: ${stageLabel(next)}`, stageMail(next, row, by))
  }
  await appendAudit(c, x.k, { actor, action: 'closing.task_done', entity: current.id, detail: { stage: current.stage, next } })
}

/**
 * R-CLS-04, R-CLS-02 (chunk 4b): the confirmation ended, so the running list goes back to stage ①; the later stages start
 * again (whoever ended ② and ③ is kept in the audit). Past stage ① therefore always means the confirmation holds. Returns the
 * stage ① text for the leads' mail, or null when no list is running.
 */
export async function restartTaskList(c: Tx, k: Keyring, deal: D3Deal, now: Date): Promise<string | null> {
  const list = await currentList(c, deal.id)
  if (!list) return null
  const first = (await tasksOf(c, list.id)).find((r) => r.stage === STAGES[0])!
  await c.query('UPDATE closing_task SET entered_at = NULL, expected_by = NULL, done_at = NULL, done_by = NULL WHERE list_id = $1 AND id <> $2', [
    list.id,
    first.id,
  ])
  const by = stageExpectedBy(now, first)
  await c.query('UPDATE closing_task SET entered_at = $2, expected_by = $3, done_at = NULL, done_by = NULL WHERE id = $1', [first.id, now, by])
  await appendAudit(c, k, { actor: 'system', action: 'closing.task_list_restarted', entity: list.id, detail: { deal: deal.id } })
  return stageMail(STAGES[0], first, by)
}

/** Ends `stage` if it is the running list's current stage (the automatic stages: ① on confirming, ④ on the payout, ⑤ on `closed`). */
export async function endStageIfCurrent(c: Tx, x: { k: Keyring; mail: MailQueue }, deal: D3Deal, stage: Stage, actor: string, now: Date) {
  const list = await currentList(c, deal.id)
  const current = list ? currentTask(await tasksOf(c, list.id)) : null
  if (current?.stage === stage) await enterNext(c, x, deal, current, actor, now, null)
}

/**
 * R-CLS-02 stage ④ ends on the payout: when the deal settles (straight away, or by accepting a payout exception) every stage
 * before ⑤ not yet done is ended with the payout, and ⑤ is entered with its mail. Stages ② and ③ cannot be ended by hand after
 * `settled`, so they end here too (who did what stays in the audit). Nothing happens when no list runs.
 */
export async function payoutEndsStages(c: Tx, x: { k: Keyring; mail: MailQueue }, deal: D3Deal, actor: string, now: Date) {
  const list = await currentList(c, deal.id)
  if (!list) return
  const rows = await tasksOf(c, list.id)
  const last = STAGES[STAGES.length - 1]!
  const open = rows.filter((r) => r.stage !== last && !r.done_at)
  // a stage never entered (the payout came before it) is entered and ended at once, with the date it would have had
  for (const r of open)
    await c.query('UPDATE closing_task SET entered_at = coalesce(entered_at, $2), expected_by = coalesce(expected_by, $4), done_at = $2, done_by = $3 WHERE id = $1', [
      r.id,
      now,
      actor,
      r.entered_at ? null : stageExpectedBy(now, r),
    ])
  const docs = rows.find((r) => r.stage === last)!
  if (!docs.entered_at) {
    const by = stageExpectedBy(now, docs)
    await c.query('UPDATE closing_task SET entered_at = $2, expected_by = $3 WHERE id = $1', [docs.id, now, by])
    await tellLeads(c, x.mail, deal, `Closing: ${stageLabel(last)}`, stageMail(last, docs, by))
  }
  await appendAudit(c, x.k, { actor, action: 'closing.payout_ended_stages', entity: list.id, detail: { ended: open.map((r) => r.stage) } })
}

export interface TaskDeps {
  k: Keyring
  mail: MailQueue
  now: () => Date
  leadTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
  /** A read for the lead, co-leads and assigned members (R-SYN-06); writes stay with `leadTx`. */
  readTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
  reviewTx: <T>(who: SessionUser, id: string, fn: (c: Tx, deal: D3Deal) => Promise<T>) => Promise<T>
}

export function registerTasks(app: FastifyInstance, d: TaskDeps) {
  const verified = { config: { gate: 'verified' as const } }
  const reviewer = { config: { gate: 'canReviewDeals' as const } }
  const Uuid = z.uuid()

  async function view(c: Q, deal: D3Deal) {
    const now = d.now()
    const list = await currentList(c, deal.id)
    const bank = await currentBank(c, deal.id)
    const verifiedNow = bankVerified(bank)
    return {
      state: deal.state,
      tasks: list
        ? (await tasksOf(c, list.id)).map((r) => ({
            stage: r.stage,
            position: r.position,
            label: stageLabel(r.stage),
            waiting_on: r.waiting_on,
            working_days: r.working_days,
            status: r.done_at ? 'done' : r.entered_at ? 'current' : 'waiting',
            entered_at: r.entered_at,
            expected_by: r.expected_by && lastDay(r.expected_by),
            late: isLate(r.expected_by, r.done_at, now),
            done_at: r.done_at,
            note: r.note,
            tracking_ref: r.tracking_ref,
          }))
        : null,
      bank_account: {
        due_by: list ? lastDay(list.bank_due_at) : null,
        late: !!list && !verifiedNow && isLate(list.bank_due_at, null, now),
        current: bank && {
          version: bank.version,
          holder: bank.holder,
          account_fields: bank.account_fields,
          // a sandbox check does not count after the switch: it shows as waiting again
          status: bank.status === 'verified' && !verifiedNow ? 'pending' : bank.status,
          given_at: bank.created_at,
          decided_at: verifiedNow ? bank.decided_at : null,
        },
      },
    }
  }

  app.get<{ Params: { id: string } }>('/api/deals/:id/closing-tasks', verified, async (req) =>
    d.readTx(req.user!, Uuid.parse(req.params.id), (c, deal) => view(c, deal)),
  )
  app.get<{ Params: { id: string } }>('/api/review/deals/:id/closing-tasks', reviewer, async (req) =>
    d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const v = await view(c, deal)
      // the reviewer also reads how the last check was done
      const b = await currentBank(c, deal.id)
      return { ...v, bank_account: { ...v.bank_account, decision_note: b && bankVerified(b) ? b.decision_note : null } }
    }),
  )

  // R-CLS-02: a reviewer ends stage 2 (the company's agreement is in) or stage 3 (signed); the payout stage needs the checked account
  app.post<{ Params: { id: string } }>('/api/review/deals/:id/closing-tasks/advance', reviewer, async (req) => {
    const b = z.strictObject({ stage: z.enum(STAGES), note: Note.optional() }).parse(req.body)
    const r = await d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const list = await currentList(c, deal.id)
      const rows = list ? await tasksOf(c, list.id) : []
      const current = currentTask(rows)
      const why = advanceRefusal({
        seen: b.stage,
        current: current?.stage ?? null,
        dealState: deal.state,
        payoutException: await payoutExceptionOpen(c, deal.id),
        bankVerified: bankVerified(await currentBank(c, deal.id)),
      })
      if (why) throw new Refused(why)
      await enterNext(c, d, deal, current!, req.user!.id, d.now(), b.note ?? null)
      return { stage: nextStage(current!.stage) }
    })
    await d.mail.flush()
    return r
  })

  // R-CLS-02 stage 4: where the payout can be followed
  app.post<{ Params: { id: string } }>('/api/review/deals/:id/closing-tasks/tracking', reviewer, async (req) => {
    const b = z.strictObject({ tracking_ref: z.string().trim().min(1).max(200) }).parse(req.body)
    return d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const list = deal.state === 'closing' ? await currentList(c, deal.id) : null
      const current = list ? currentTask(await tasksOf(c, list.id)) : null
      if (current?.stage !== 'payout') throw new Refused('Tracking is recorded while the company is being paid.')
      await c.query('UPDATE closing_task SET tracking_ref = $2 WHERE id = $1', [current.id, b.tracking_ref])
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'closing.payout_tracking', entity: current.id })
      return { tracking_ref: b.tracking_ref }
    })
  })

  // R-CLS-02.1: the lead gives the company's account, in the company's own name; a new one replaces the old one unchecked
  app.post<{ Params: { id: string } }>('/api/deals/:id/investee-bank', verified, async (req) => {
    const b = z
      .strictObject({
        holder: z.string().trim().min(1).max(200),
        account_fields: z.record(z.string().regex(/^[a-z_]{1,40}$/), z.string().trim().min(1).max(100)),
      })
      .parse(req.body)
    if (Object.keys(b.account_fields).length > 20) throw new Refused('Too many account fields.')
    if (!bankDetailsGiven(b.account_fields)) throw new Refused(BANK_DETAILS_NEEDED)
    const r = await d.leadTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      const why = bankChangeRefusal({ dealState: deal.state, payoutException: await payoutExceptionOpen(c, deal.id) })
      if (why) throw new Refused(why)
      const company = (
        await c.query<{ legal_name: string }>('SELECT co.legal_name FROM investee i JOIN investee_company co ON co.id = i.company_id WHERE i.deal_id = $1', [
          deal.id,
        ])
      ).rows[0]
      if (!company || !sameHolder(b.holder, company.legal_name)) throw new Refused("The account must be in the company's own name.")
      const version = (await c.query<{ v: number }>('SELECT coalesce(max(version), 0) + 1 AS v FROM investee_bank_account WHERE deal_id = $1', [deal.id]))
        .rows[0]!.v
      const replaced = await c.query("UPDATE investee_bank_account SET status = 'replaced' WHERE deal_id = $1 AND status IN ('pending', 'verified')", [deal.id])
      await c.query('INSERT INTO investee_bank_account (id, deal_id, version, holder, account_fields, given_by) VALUES ($1, $2, $3, $4, $5, $6)', [
        randomUUID(),
        deal.id,
        version,
        b.holder,
        JSON.stringify(b.account_fields),
        req.user!.id,
      ])
      await appendAudit(c, d.k, { actor: req.user!.id, action: 'investee.bank_given', entity: deal.id, detail: { version } })
      // R-CLS-06: a sheet names the account it pays into, so a new account voids it
      await voidSheet(c, d, deal.id, 'bank_changed', req.user!.id)
      await tellReviewers(
        c,
        d.mail,
        replaced.rowCount ? "A company's bank account changed" : "A company's bank account to check",
        replaced.rowCount
          ? 'A lead gave a new bank account for the company of a deal. It replaces the old one and must be checked before the company is paid.'
          : 'A lead gave the bank account of the company of a deal. It must be checked before the company is paid.',
      )
      return { version }
    })
    await d.mail.flush()
    return r
  })

  // R-CLS-02.1: a reviewer with no stake checks the account outside the software (a call to a known number, a bank letter) and says how
  app.post<{ Params: { id: string; version: string } }>('/api/review/deals/:id/investee-bank/:version/decide', reviewer, async (req) => {
    const b = z.strictObject({ decision: z.enum(['verify', 'refuse']), note: Note }).parse(req.body)
    const version = Version.parse(req.params.version)
    const r = await d.reviewTx(req.user!, Uuid.parse(req.params.id), async (c, deal) => {
      if (!['live', 'closing_requested', 'closing'].includes(deal.state)) throw new Refused("The company's bank account cannot be checked in this state.")
      const row = (
        await c.query<{ id: string; status: BankStatus; given_by: string; decided_real: boolean }>(
          `SELECT id, status, given_by, (decided_at IS NOT NULL AND decided_at >= ${REAL_SINCE}) AS decided_real FROM investee_bank_account WHERE deal_id = $1 AND version = $2 AND redacted_at IS NULL FOR UPDATE`,
          [deal.id, version],
        )
      ).rows[0]
      // a check made in the sandbox does not count after the switch, so that account waits for a check again (decision R13)
      const waiting = row?.status === 'pending' || (row?.status === 'verified' && !row.decided_real)
      if (!row || !waiting) throw new Refused('That account is not waiting for a check. Look again.')
      if (row.given_by === req.user!.id) throw new Refused('Someone other than the person who gave the account must check it.')
      await c.query('UPDATE investee_bank_account SET status = $2, decided_by = $3, decided_at = clock_timestamp(), decision_note = $4 WHERE id = $1', [
        row.id,
        b.decision === 'verify' ? 'verified' : 'refused',
        req.user!.id,
        b.note,
      ])
      await appendAudit(c, d.k, { actor: req.user!.id, action: `investee.bank_${b.decision}`, entity: deal.id, detail: { version } })
      await tellLeads(
        c,
        d.mail,
        deal,
        b.decision === 'verify' ? "The company's bank account is checked" : "The company's bank account was not accepted",
        b.decision === 'verify'
          ? "A reviewer has checked the company's bank account."
          : `A reviewer did not accept the company's bank account. Their reason: ${b.note}\n\nGive the account again.`,
      )
      return { status: b.decision === 'verify' ? 'verified' : 'refused' }
    })
    await d.mail.flush()
    return r
  })
}
