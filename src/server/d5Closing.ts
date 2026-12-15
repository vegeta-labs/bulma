// D5 chunk 3b: the closing decisions (R-CLS-01.1) and what entering `closing` reads (R-CLS-01 on allocated T, R-CLS-01.2).
// The rules are in `lib/closing.ts`; this file reads each person's facts, records the lead's decisions and clears them.
import { randomUUID } from 'node:crypto'
import {
  allocatedRaise,
  allocationGaps,
  choicesAt,
  expectedIfIncluded,
  needsDecision,
  openDecisions,
  type ClosingDecision,
  type RaisePerson,
} from '../lib/closing.ts'
import type { ClosingFacts } from '../lib/dealLife.ts'
import type { ResultLine } from '../lib/handoff.ts'
import type { Outcome } from '../lib/participation.ts'
import { appendAudit } from '../store/audit.ts'
import type { Keyring } from '../store/crypto.ts'
import type { Tx } from '../store/db.ts'
import { allocationOf } from './allocation.ts'
import { linkFee, participationFacts, REAL_SINCE, type D3Deal, type FrozenTerms, type Q } from './d3Core.ts'
import { Refused } from './requests.ts'

/** isQualified for a person on the deal's pack (§5.5), as the investor's own gates read it. */
export type Qualified = (c: Q, userId: string, dealId: string) => Promise<boolean>

export interface ClosingPerson extends RaisePerson {
  id: string
  userId: string
  invitationId: string
  email: string
  name: string
  reference: string
  /** R-CLS-01.2: why this person cannot enter the allocation; empty when they can. */
  gaps: string[]
  decisionId: string | null
}

/**
 * Every active participation of the deal with the facts the closing decisions read, in join order. `lock` holds the rows for
 * the move. A commitment always has its terms frozen; one without them cannot be priced, so nothing goes ahead.
 */
export async function closingPeople(c: Q, deal: D3Deal, today: string, qualified: Qualified, lock = false): Promise<ClosingPerson[]> {
  const rows = (
    await c.query<{
      id: string
      user_id: string
      invitation_id: string
      entity_id: string
      entity_version: number
      outcome: Outcome
      identity_review: string
      cash_due_minor: string
      invested_minor: string | null
      reference: string
      email: string
      name: string
      terms: FrozenTerms | null
      decision_id: string | null
      decision: ClosingDecision | null
    }>(
      `SELECT p.id, p.user_id, p.invitation_id, p.entity_id, p.entity_version, p.outcome, p.identity_review, p.cash_due_minor::text AS cash_due_minor,
              p.invested_minor::text AS invested_minor, p.reference, u.email, u.name, i.terms_snapshot AS terms, cd.id AS decision_id, cd.decision
         FROM participation p JOIN user_account u ON u.id = p.user_id JOIN deal_invitation i ON i.id = p.invitation_id
         LEFT JOIN closing_decision cd ON cd.participation_id = p.id AND cd.ended_at IS NULL
        WHERE p.deal_id = $1 AND p.outcome = 'active' AND p.created_at >= ${REAL_SINCE}
        ORDER BY p.join_seq${lock ? ' FOR UPDATE OF p' : ''}`,
      [deal.id],
    )
  ).rows
  const out: ClosingPerson[] = []
  for (const r of rows) {
    if (!r.terms) throw new Refused('Some terms were never frozen on an invitation: the closing cannot go ahead.')
    const f = await participationFacts(c, r, today)
    const gaps = allocationGaps({
      qualified: await qualified(c, r.user_id, deal.id),
      kycPassed: f.kycPassed,
      signed: f.signed,
      signatureCurrent: f.signatureCurrent,
      reconfirmPending: f.reconfirmPending,
      identityReview: f.identityReview,
    })
    out.push({
      id: r.id,
      userId: r.user_id,
      invitationId: r.invitation_id,
      email: r.email,
      name: r.name,
      reference: r.reference,
      outcome: r.outcome,
      held: f.held,
      due: BigInt(r.cash_due_minor),
      eligible: gaps.length === 0,
      gaps,
      decision: r.decision,
      decisionId: r.decision_id,
      fee: linkFee(r.terms),
    })
  }
  return out
}

export interface Entering {
  people: ClosingPerson[]
  /** R-CLS-01 with `raisedMinor` = Σ allocated T after the decisions (C-FEE-2's B before Goten runs). */
  closing: ClosingFacts
  open: number
  /** The deal's minimum commitment, Goten's per-person minimum (C-ALL-2). */
  minimum: bigint
}

/** R-CLS-01, R-CLS-01.1 on entering `closing`: `asked` is R-CLS-01 as asked for, whose committed T is replaced by allocated T. */
export async function enteringFacts(c: Q, deal: D3Deal, today: string, qualified: Qualified, asked: ClosingFacts, lock = false): Promise<Entering> {
  const people = await closingPeople(c, deal, today, qualified, lock)
  const a = await allocationOf(c, deal)
  return { people, closing: { ...asked, raisedMinor: allocatedRaise(people, a.minimum, a.allocation) }, open: openDecisions(people), minimum: a.minimum }
}

/**
 * What the lead and the reviewer see for one person who needs a decision or has one. Choices only while they can be made.
 * R-CLS-01.1 「页面显示 Goten 对此人的结果」: Goten's own line once a current result is imported (`goten`), else what going ahead
 * would give by Goten's rules (`expected_minor`, labelled as expected; null where going ahead is not open to them).
 */
export const decisionView = (p: ClosingPerson, when: 'on_entering' | 'at_once' | null, minimum: bigint, line: ResultLine | null) => ({
  participation: p.id,
  name: p.name,
  reference: p.reference,
  held_minor: String(p.held),
  due_minor: String(p.due),
  gaps: p.gaps,
  needs_decision: needsDecision(p),
  choices: choicesAt(p, when),
  decision: p.decision,
  open: openDecisions([p]) === 1,
  expected_minor: line ? null : nullable(expectedIfIncluded(p, minimum)),
  goten: line && { allocated: line.allocated, target_minor: String(line.target) },
})

const nullable = (n: bigint | null) => (n === null ? null : String(n))

/** The lead's decision for one person, replacing the one before; returns the current decision's id. The caller has checked the deal's state and the refusal. */
export async function recordDecision(c: Tx, k: Keyring, p: ClosingPerson, dealId: string, decision: ClosingDecision, actor: string): Promise<string> {
  if (p.decision === decision && p.decisionId) return p.decisionId
  if (p.decisionId)
    await c.query("UPDATE closing_decision SET ended_at = clock_timestamp(), ended_why = 'replaced' WHERE id = $1 AND ended_at IS NULL", [p.decisionId])
  const id = randomUUID()
  await c.query('INSERT INTO closing_decision (id, deal_id, participation_id, decision, decided_by) VALUES ($1, $2, $3, $4, $5)', [
    id,
    dealId,
    p.id,
    decision,
    actor,
  ])
  await appendAudit(c, k, { actor, action: 'closing.decision', entity: p.id, detail: { decision, before: p.decision } })
  return id
}

/** Decisions are made for one closing: going back to `live` clears them, so the next request asks again (TC-CLS-01). */
export async function clearDecisions(c: Tx, k: Keyring, dealId: string, actor: string) {
  const r = await c.query("UPDATE closing_decision SET ended_at = clock_timestamp(), ended_why = 'cleared' WHERE deal_id = $1 AND ended_at IS NULL", [dealId])
  if (r.rowCount) await appendAudit(c, k, { actor, action: 'closing.decisions_cleared', entity: dealId, detail: { count: r.rowCount } })
}
