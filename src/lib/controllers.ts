// The company's controllers and their identity checks (decision R22, PRD R-INV-02, R-CLS-01, R-ENT-04; tech design §8.3).
// Pure and refuse-by-default: a fact that is missing counts against closing.
import { createHash } from 'node:crypto'
import { isBeneficialOwner } from './entity.ts'

export const CONTROLLER_KINDS = ['owner', 'controller'] as const
export type ControllerKind = (typeof CONTROLLER_KINDS)[number]
export const CONTROLLER_STATUSES = ['waiting', 'submitted', 'approved', 'returned', 'rejected'] as const
export type ControllerStatus = (typeof CONTROLLER_STATUSES)[number]
/** R-KYC-01's manual route: an identity document and a proof of address. */
export const CONTROLLER_DOCS = ['identity_document', 'address_proof'] as const
export const MAX_CONTROLLERS = 30
export const MAX_CONTROLLER_FILES = 10
/** Every file one person has ever sent, removed ones included: the link needs no account. */
export const MAX_CONTROLLER_UPLOADS = 30

export interface ListedController {
  id: string
  name: string
  email: string
  kind: ControllerKind
  ownershipBps: number
}

/** Over the pack's threshold, or exercising control whatever the share (R-ENT-04, MLR reg 5). */
export const controllerNeedsKyc = (p: { kind: ControllerKind; ownershipBps: number }, thresholdBps: number) =>
  isBeneficialOwner({ kind: p.kind, ownershipBps: p.ownershipBps }, thresholdBps)

/** What a reviewer confirmed as complete: any person added, removed or changed gives another hash. */
export function controllerListHash(list: readonly ListedController[]): string {
  const rows = [...list]
    .map((p) => [p.id, p.name, p.email.toLowerCase(), p.kind, p.ownershipBps])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(rows), 'utf8').digest('hex')
}

export interface ControllerCheck {
  kind: ControllerKind
  ownershipBps: number
  status: ControllerStatus
  /** The pass was decided after the switch to the real mode (decision R13). */
  decidedReal: boolean
  /** YYYY-MM-DD, the last day the pass counts; null when there is none. */
  expiresOn: string | null
}

export interface ControllerFacts {
  /** The hash a reviewer confirmed, or null. */
  confirmedSha: string | null
  currentSha: string
  people: readonly ControllerCheck[]
  thresholdBps: number
  /** YYYY-MM-DD */
  today: string
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** Whether one person's pass counts today. */
export const controllerPassed = (p: ControllerCheck, today: string) =>
  p.status === 'approved' && p.decidedReal === true && typeof p.expiresOn === 'string' && DAY.test(p.expiresOn) && DAY.test(today) && p.expiresOn >= today

/** Every reason the company's controllers do not count as checked, in a fixed order. Empty means they do (R-CLS-01). */
export function controllerGaps(f: ControllerFacts): string[] {
  const out: string[] = []
  if (f.confirmedSha === null || f.confirmedSha !== f.currentSha) out.push('A reviewer has not confirmed the list of people who control the company.')
  const needing = f.people.filter((p) => controllerNeedsKyc(p, f.thresholdBps))
  if (!needing.length) out.push('The list names nobody who owns more than the threshold or controls the company.')
  else if (!needing.every((p) => controllerPassed(p, f.today))) out.push('Not everyone who controls the company has passed identity checks.')
  return out
}

/** The person can still send or change their documents. */
export const controllerCanChange = (s: ControllerStatus) => s === 'waiting' || s === 'returned'

/** What the person still has to give before sending. */
export const controllerDocGaps = (uploaded: readonly string[]) => CONTROLLER_DOCS.filter((r) => !uploaded.includes(r))

export type ControllerDecision = 'approve' | 'return' | 'reject'

/** Why a reviewer cannot decide this check now, or null. */
export function controllerDecisionRefusal(status: ControllerStatus, decision: ControllerDecision, reason: string | null): string | null {
  if (status !== 'submitted') return 'Only a check that has been sent can be decided.'
  if (decision !== 'approve' && !(typeof reason === 'string' && reason.trim().length > 0)) return 'Say why.'
  return null
}

/** Why the lead cannot send this person a link now, or null. */
export function controllerLinkRefusal(status: ControllerStatus, removed: boolean): string | null {
  if (removed) return 'This person is no longer on the list.'
  if (!controllerCanChange(status)) return status === 'rejected' ? 'This check was refused.' : 'This person has already sent their documents.'
  return null
}
