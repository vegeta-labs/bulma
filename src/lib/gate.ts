// Named access decisions (tech design T7, §4). Pure and deny-by-default. Every route names one; a route without one does
// not start (TC-AUTHZ-07). Deal and investor decisions join this file from D1.
import type { InstanceRole } from './instance.ts'

export interface Actor {
  id: string
  roles: readonly InstanceRole[]
  mustChangePassword: boolean
  emailVerified: boolean
  mfaOn: boolean
}

export type Gate = (actor: Actor | null) => boolean

// R-ACC-03: every role needs two-step sign-in switched on before it can do anything
const hasRole =
  (role: InstanceRole): Gate =>
  (a) =>
    !!a && !a.mustChangePassword && a.emailVerified && a.mfaOn && a.roles.includes(role)

export const GATES = {
  // reachable with no session; the full list is PUBLIC_ROUTES in the server, and a mismatch stops the start
  public: () => true,
  // signed in, even while the password must still be changed
  signedIn: (a) => !!a,
  // signed in with a password that is not a temporary one
  active: (a) => !!a && !a.mustChangePassword,
  // an investor or lead: signed in with a proven email address
  verified: (a) => !!a && !a.mustChangePassword && a.emailVerified,
  canAdministerInstance: hasRole('admin'),
  canReviewKyc: hasRole('reviewer'),
  canReviewDeals: hasRole('reviewer'),
  canApproveContent: hasRole('approver'),
  // R-PAY-09: a reviewer or an admin records money
  canRecordMoney: (a) => !!a && !a.mustChangePassword && a.emailVerified && a.mfaOn && (a.roles.includes('admin') || a.roles.includes('reviewer')),
  // R-OPS-01..03: the workbench, the deal board and every deal's list, read only
  canRunOperations: (a) => !!a && !a.mustChangePassword && a.emailVerified && a.mfaOn && (a.roles.includes('admin') || a.roles.includes('reviewer')),
  canReadAudit: (a) => !!a && !a.mustChangePassword && a.emailVerified && a.mfaOn && (a.roles.includes('admin') || a.roles.includes('reviewer')),
} as const satisfies Record<string, Gate>

export type GateName = keyof typeof GATES

export const isGateName = (x: unknown): x is GateName => typeof x === 'string' && Object.hasOwn(GATES, x)

/** Who has a stake in a deal. Carry recipients need no account, so they are known by address. */
export interface DealParties {
  /** The lead, co-leads and syndicate admins, who run the deal. */
  leadUserIds: readonly string[]
  /** The members assigned to this deal, who can read it but not change it (R-SYN-06). */
  memberUserIds: readonly string[]
  carryRecipientEmails: readonly string[]
  /** Everyone else in the syndicate. They cannot review its deals, but being in it gives them no access to one. */
  otherSyndicateMemberIds?: readonly string[]
}

const sameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** R-REV-04: the lead, anyone on the team, or a carry recipient. */
export function isInterestedParty(user: { id: string; email: string }, p: DealParties): boolean {
  return (
    p.leadUserIds.includes(user.id) ||
    p.memberUserIds.includes(user.id) ||
    !!p.otherSyndicateMemberIds?.includes(user.id) ||
    p.carryRecipientEmails.some((e) => sameAddress(e, user.email))
  )
}

export function canAdministerDeal(a: Actor | null, p: DealParties): boolean {
  return GATES.verified(a) && !!a && (p.leadUserIds.includes(a.id) || p.memberUserIds.includes(a.id))
}

export function canReviewDeal(a: Actor | null, email: string, p: DealParties): boolean {
  return hasRole('reviewer')(a) && !!a && !isInterestedParty({ id: a.id, email }, p)
}

/** What someone finds at a deal's review page. */
export type ReviewPage = 'open' | 'draft' | 'stake'

/**
 * The review page holds internal notes and the company's documents: not for someone with a stake, and a draft has not been
 * submitted to anyone. Null for anyone who is not a reviewer. The page's route and the operations page ask this one function; the
 * review queue and the to-do list have their own rules (`canReviewDeal`, `hasStake`), which are never wider.
 */
export function reviewPage(a: Actor | null, email: string, state: string, p: DealParties): ReviewPage | null {
  if (!hasRole('reviewer')(a)) return null
  if (!canReviewDeal(a, email, p)) return 'stake'
  return state === 'draft' ? 'draft' : 'open'
}

/** R-PIP-01: the expected-investor list is read by the lead and the deal's team, and by reviewers and admins, read only. */
export function canReadPipeline(a: Actor | null, p: DealParties): boolean {
  return canAdministerDeal(a, p) || hasRole('reviewer')(a) || hasRole('admin')(a)
}

/** R-OP-09: a content approver passes the same conflict check as a reviewer. */
export function canApproveDealContent(a: Actor | null, email: string, p: DealParties): boolean {
  return hasRole('approver')(a) && !!a && !isInterestedParty({ id: a.id, email }, p)
}

// ---- Deal and investor decisions (PRD §5.5, R-CMP-01, tech design §4). D3. ----

/** Every deal state a gate may see; states past `live` arrive with D4 and D5, and are judged here already (TC-GATE-04). */
export type AnyDealState =
  | 'draft'
  | 'in_review'
  | 'changes_requested'
  | 'rejected'
  | 'approved'
  | 'live'
  | 'closing_requested'
  | 'closing'
  | 'settled'
  | 'closed'
  | 'cancelled'
  | 'archived'

/** R-CMP-01: holds in force at this moment, at any of the three levels. */
export interface Holds {
  deal: boolean
  lead: boolean
  instance: boolean
}
export const activeHold = (h: Holds) => h.deal || h.lead || h.instance

export interface DealGateFacts {
  state: AnyDealState
  holds: Holds
  /** R-CLS-04: final amounts confirmed. */
  finalConfirmed: boolean
}

export interface PersonGateFacts {
  /** isQualified from eligibility.ts: statement in date, not "neither", the pack's steps done. */
  qualified: boolean
  /** An invitation of this person's to this deal is in progress (§5.2). */
  invitationActive: boolean
}

export interface OwnParticipationFacts {
  outcome: 'active' | 'removed' | 'withdrawn' | 'deal_cancelled' | 'rejected_kyc' | 'excluded_at_close'
  kycPassed: boolean
  signed: boolean
  identityReview: boolean
  /** The entity version the participation is bound to is still the entity's current one. */
  entityVersionCurrent: boolean
  reconfirmPending: boolean
  /** N below zero (§5.2 "需要核对"). */
  needsCheck: boolean
  /** The person has acknowledged the current receiving-account version (instruction_ack, R-OP-05). */
  accountAcknowledged: boolean
}

/** canReceivePromotion (§5.5): deal page, memo, files, promotional email to a person who has not committed. */
export function canReceivePromotion(p: PersonGateFacts, d: DealGateFacts): boolean {
  return !activeHold(d.holds) && p.qualified && p.invitationActive && d.state === 'live'
}

/** R-CMT-02, R-ELG-02.1: a new commitment. The entity must hold what the pack asks of it. */
export function canCommit(p: PersonGateFacts, d: DealGateFacts, entityMeetsPack: boolean): boolean {
  return canReceivePromotion(p, d) && entityMeetsPack
}

const CONTINUE_STATES: readonly AnyDealState[] = ['live', 'closing_requested', 'closing']

/** canContinueOwnParticipation (§5.5): new content and actions for someone who committed. */
export function canContinueOwnParticipation(p: PersonGateFacts, part: OwnParticipationFacts, d: DealGateFacts): boolean {
  if (activeHold(d.holds) || !p.qualified || part.outcome !== 'active') return false
  if (!CONTINUE_STATES.includes(d.state)) return false
  // §5.1: signing and instructions in `closing` only before the final amounts are confirmed
  return !(d.state === 'closing' && d.finalConfirmed)
}

/** R-SIG-01, §5.1, §5.2: signing. `kycFirst` is whether the pack puts KYC before signing. */
export function canSign(p: PersonGateFacts, part: OwnParticipationFacts, d: DealGateFacts, kycFirst: boolean): boolean {
  if (!canContinueOwnParticipation(p, part, d)) return false
  if (kycFirst && !part.kycPassed) return false
  return !part.identityReview && part.entityVersionCurrent && !part.reconfirmPending && !part.signed
}

/** R-PAY-01, §5.2: new payment instructions. KYC and signing always come first (pack invariant c). */
export function canSeePaymentInstructions(p: PersonGateFacts, part: OwnParticipationFacts, d: DealGateFacts): boolean {
  if (!canContinueOwnParticipation(p, part, d)) return false
  return (
    part.kycPassed && part.signed && part.accountAcknowledged && !part.identityReview && part.entityVersionCurrent && !part.reconfirmPending && !part.needsCheck
  )
}

/** canSeeOwnExecutedDocs (§5.5, R-SIG-06): narrow exception. Only whether the file is the person's own. */
export const canSeeOwnExecutedDocs = (own: boolean) => own

/**
 * canSeeSignedAgreement (R-ADM-13, PRD v0.35): the company's signed investment agreement in the deal's files area, once the
 * company is paid. The lead, co-leads and team, and whoever holds an investment in the deal; like the person's own executed
 * documents (R-CLS-05) a lapsed statement or a hold does not take it away. Someone who did not invest never sees it.
 */
export function canSeeSignedAgreement(f: { state: AnyDealState; administers: boolean; invested: bigint | null }): boolean {
  if (f.state !== 'settled' && f.state !== 'closed') return false
  return f.administers === true || (f.invested !== null && f.invested > 0n)
}

export interface OwnInvestment {
  own: boolean
  /** `invested` after the final amounts were confirmed; null when none (not confirmed, invalidated, returned to live, cancelled). */
  invested: bigint | null
  /** The confirmation still holds (R-CLS-04). */
  confirmationValid: boolean
}

/** canSeeOwnInvestmentRecord (§5.5, R-CLS-04): narrow exception. Ignores qualification and holds; needs a confirmed `invested` > 0. */
export function canSeeOwnInvestmentRecord(r: OwnInvestment): boolean {
  return r.own === true && r.confirmationValid === true && r.invested !== null && r.invested > 0n
}

export interface InvestmentRecordView {
  company: string
  invested: bigint
  /** Equity only, and only after close or where the pack shows the price earlier (R-PAGE-02): shares give the price away. */
  sharePriceMicros: bigint | null
  microShares: bigint | null
  state: AnyDealState
}

/**
 * R-PAGE-02: the share price (and the shares, which give it away) is shown from the payout on (`settled`, `closed`), or
 * earlier where the pack's option says so. One rule for the deal page, the changes shown and the investment record.
 */
export const priceShown = (state: AnyDealState, priceBeforeClose: boolean) => state === 'settled' || state === 'closed' || priceBeforeClose === true

/**
 * The only fields canSeeOwnInvestmentRecord returns, or null when it refuses. `settled` counts as closed: the money is with the
 * company and the certificates that carry the price go out from there. `priceBeforeClose` is the pack's R-PAGE-02 option.
 */
export function ownInvestmentRecord(
  r: OwnInvestment & { company: string; equity: boolean; sharePriceMicros: bigint | null; microShares: bigint | null },
  d: { state: AnyDealState; priceBeforeClose: boolean },
): InvestmentRecordView | null {
  if (!canSeeOwnInvestmentRecord(r)) return null
  const price = r.equity === true && priceShown(d.state, d.priceBeforeClose)
  return {
    company: r.company,
    invested: r.invested!,
    sharePriceMicros: price ? r.sharePriceMicros : null,
    microShares: price ? r.microShares : null,
    state: d.state,
  }
}

/** canSeeIssuedInstructions (§5.5, R-ELG-03): narrow exception. Not voided; a hold hides them (R-CMP-01). */
export function canSeeIssuedInstructions(own: boolean, issued: { voided: boolean }, d: DealGateFacts): boolean {
  return own && !issued.voided && !activeHold(d.holds)
}

/** canReceiveCompanyUpdate (§5.5): closed and invested. A hold stops it (R-CMP-01). */
export function canReceiveCompanyUpdate(invested: bigint | null, d: DealGateFacts): boolean {
  return !activeHold(d.holds) && d.state === 'closed' && invested !== null && invested > 0n
}
