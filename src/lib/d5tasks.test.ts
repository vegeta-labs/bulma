import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  advanceRefusal,
  bankAccountDue,
  bankChangeRefusal,
  DEFAULT_TASK_SETTINGS,
  isLate,
  lastDay,
  MANUAL_STAGES,
  nextStage,
  STAGES,
  stageExpectedBy,
  stageMail,
  taskSettings,
  type AdvanceFacts,
} from './closingTasks.ts'
import { parsePack } from './regimePack.ts'

const fpo = JSON.parse(readFileSync(new URL('../../packs/uk-fpo-template/pack.json', import.meta.url), 'utf8'))

const ok = (over: Partial<AdvanceFacts> = {}): AdvanceFacts => ({
  seen: 'company_papers',
  current: 'company_papers',
  dealState: 'closing',
  payoutException: false,
  bankVerified: true,
  ...over,
})
// a Friday morning
const FRI = new Date('2026-11-27T10:00:00Z')

describe('D5 closing task list (R-CLS-02, R-CLS-02.1)', () => {
  it('TC-CLS-03 five stages in order, the last has no next', () => {
    expect(STAGES).toHaveLength(5)
    expect(STAGES.map(nextStage)).toEqual(['company_papers', 'signing', 'payout', 'documents', null])
    expect(MANUAL_STAGES).toEqual(['company_papers', 'signing'])
  })

  it('TC-CLS-03 a reviewer ends only the two stages about the agreement, on the stage they saw, while closing', () => {
    expect(advanceRefusal(ok())).toBeNull()
    expect(advanceRefusal(ok({ seen: 'signing', current: 'signing' }))).toBeNull()
    for (const s of ['amounts', 'payout', 'documents'] as const) expect(advanceRefusal(ok({ seen: s, current: s }))).toMatch(/ends when/)
    expect(advanceRefusal(ok({ seen: 'signing' }))).toMatch(/moved on/)
    for (const st of ['live', 'closing_requested', 'settled', 'closed', 'cancelled']) expect(advanceRefusal(ok({ dealState: st }))).toMatch(/only while/)
    expect(advanceRefusal(ok({ current: null }))).toMatch(/only while/)
    expect(advanceRefusal(ok({ payoutException: true }))).toMatch(/payout/)
  })

  it('TC-CLS-03 the payout stage needs the checked account; ending the papers stage does not', () => {
    expect(advanceRefusal(ok({ seen: 'signing', current: 'signing', bankVerified: false }))).toMatch(/bank account/)
    expect(advanceRefusal(ok({ bankVerified: false }))).toBeNull()
  })

  it('TC-CLS-03 each stage has a time in working days; the date shown is the last day, not the next midnight', () => {
    const by = stageExpectedBy(FRI, { waiting_on: 'lead', working_days: 3 })!
    expect(by.toISOString()).toBe('2026-12-03T00:00:00.000Z')
    expect(lastDay(by)).toBe('2026-12-02')
    expect(isLate(by, null, new Date('2026-12-02T23:59:59Z'))).toBe(false)
    expect(isLate(by, null, by)).toBe(true)
    expect(isLate(by, new Date('2026-12-04T00:00:00Z'), new Date('2026-12-05T00:00:00Z'))).toBe(false)
    expect(isLate(null, null, by)).toBe(false)
  })

  it('TC-CLS-03 the account is due 5 working days before the payout is expected, or at once when that leaves none', () => {
    // 3 + 10 + 5 + 3 = 21 working days to the payout, less 5 = the 16th working day after the Friday
    expect(bankAccountDue(FRI, DEFAULT_TASK_SETTINGS).toISOString()).toBe('2026-12-22T00:00:00.000Z')
    const short = {
      ...DEFAULT_TASK_SETTINGS,
      stages: {
        ...DEFAULT_TASK_SETTINGS.stages,
        amounts: { waiting_on: 'lead' as const, working_days: 1 },
        company_papers: { waiting_on: 'company' as const, working_days: 1 },
        signing: { waiting_on: 'lead' as const, working_days: 1 },
        payout: { waiting_on: 'operator' as const, working_days: 1 },
      },
    }
    expect(bankAccountDue(FRI, { ...short, bank_account_working_days: 4 })).toEqual(FRI)
    expect(bankAccountDue(FRI, { ...short, bank_account_working_days: 3 }).toISOString()).toBe('2026-12-01T00:00:00.000Z')
    expect(bankAccountDue(FRI, { ...short, bank_account_working_days: 0 }).toISOString()).toBe('2026-12-04T00:00:00.000Z')
  })

  it('TC-CLS-03 the mail for a stage says which, whom it waits on and by when', () => {
    const m = stageMail('company_papers', { waiting_on: 'company', working_days: 10 }, new Date('2026-12-12T00:00:00Z'))
    expect(m).toContain('stage 2 of 5')
    expect(m).toContain('the company')
    expect(m).toContain('2026-12-11')
  })

  it("TC-CLS-03 the company's account can be given until the money has gone", () => {
    for (const s of ['live', 'closing_requested', 'closing']) expect(bankChangeRefusal({ dealState: s, payoutException: false })).toBeNull()
    for (const s of ['draft', 'in_review', 'approved', 'settled', 'closed', 'cancelled', 'archived'])
      expect(bankChangeRefusal({ dealState: s, payoutException: false })).not.toBeNull()
    expect(bankChangeRefusal({ dealState: 'closing', payoutException: true })).toMatch(/payout/)
  })

  it("TC-CLS-03 the operator's numbers come from the pack; one without them gets the defaults; bad numbers are refused", () => {
    const parsed = parsePack(fpo)
    expect(parsed.errors).toEqual([])
    expect(taskSettings(parsed.pack)).toEqual(DEFAULT_TASK_SETTINGS)
    const { closing_tasks: _, ...without } = fpo
    expect(parsePack(without).pack?.closing_tasks).toEqual(DEFAULT_TASK_SETTINGS)
    expect(taskSettings(null)).toEqual(DEFAULT_TASK_SETTINGS)
    const changed = structuredClone(fpo)
    changed.closing_tasks.stages.signing.working_days = 9
    expect(taskSettings(parsePack(changed).pack).stages.signing.working_days).toBe(9)
    for (const bad of [0, 61, 1.5]) {
      const b = structuredClone(fpo)
      b.closing_tasks.stages.payout.working_days = bad
      expect(parsePack(b).pack).toBeNull()
    }
    const who = structuredClone(fpo) as unknown as { closing_tasks: { stages: { payout: { waiting_on: string } } } }
    who.closing_tasks.stages.payout.waiting_on = 'anyone'
    expect(parsePack(who).pack).toBeNull()
    const missing = structuredClone(fpo) as unknown as { closing_tasks: { stages: Record<string, unknown> } }
    delete missing.closing_tasks.stages.documents
    expect(parsePack(missing).pack).toBeNull()
  })
})
