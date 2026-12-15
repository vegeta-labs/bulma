import { describe, expect, it } from 'vitest'
import {
  controllerCanChange,
  controllerDecisionRefusal,
  controllerDocGaps,
  controllerGaps,
  controllerLinkRefusal,
  controllerListHash,
  controllerNeedsKyc,
  controllerPassed,
  type ControllerCheck,
  type ControllerFacts,
} from './controllers.ts'

const TODAY = '2026-11-26'
const passed: ControllerCheck = { kind: 'controller', ownershipBps: 0, status: 'approved', decidedReal: true, expiresOn: '2029-11-26' }
const facts = (people: ControllerCheck[], over: Partial<ControllerFacts> = {}): ControllerFacts => ({
  confirmedSha: 'a'.repeat(64),
  currentSha: 'a'.repeat(64),
  people,
  thresholdBps: 2500,
  today: TODAY,
  ...over,
})
const LIST = 'A reviewer has not confirmed the list of people who control the company.'
const NOBODY = 'The list names nobody who owns more than the threshold or controls the company.'
const NOT_ALL = 'Not everyone who controls the company has passed identity checks.'

describe('the company’s controllers (decision R22, R-INV-02, R-CLS-01, R-ENT-04)', () => {
  it('TC-INV-05 who needs a check: control whatever the share, or over the threshold, not at it', () => {
    expect(controllerNeedsKyc({ kind: 'controller', ownershipBps: 0 }, 2500)).toBe(true)
    expect(controllerNeedsKyc({ kind: 'owner', ownershipBps: 2501 }, 2500)).toBe(true)
    expect(controllerNeedsKyc({ kind: 'owner', ownershipBps: 2500 }, 2500)).toBe(false)
    expect(controllerNeedsKyc({ kind: 'owner', ownershipBps: 1000 }, 900)).toBe(true)
  })

  it('TC-INV-05 passed only with the list confirmed as it is now, someone who needs a check, and every such person passed', () => {
    expect(controllerGaps(facts([passed]))).toEqual([])
    expect(controllerGaps(facts([passed], { confirmedSha: null }))).toEqual([LIST])
    expect(controllerGaps(facts([passed], { currentSha: 'b'.repeat(64) }))).toEqual([LIST])
    expect(controllerGaps(facts([]))).toEqual([NOBODY])
    // an owner at or under the threshold needs no check and does not count as the person who does
    const small: ControllerCheck = { kind: 'owner', ownershipBps: 2500, status: 'waiting', decidedReal: false, expiresOn: null }
    expect(controllerGaps(facts([small]))).toEqual([NOBODY])
    expect(controllerGaps(facts([passed, small]))).toEqual([])
    const big: ControllerCheck = { ...small, ownershipBps: 2501 }
    expect(controllerGaps(facts([passed, big]))).toEqual([NOT_ALL])
    expect(controllerGaps(facts([big], { confirmedSha: null }))).toEqual([LIST, NOT_ALL])
  })

  it('TC-INV-05 a pass counts only approved, decided in the real mode, and on or before its last day', () => {
    expect(controllerPassed(passed, TODAY)).toBe(true)
    expect(controllerPassed({ ...passed, expiresOn: TODAY }, TODAY)).toBe(true)
    expect(controllerPassed({ ...passed, expiresOn: '2026-11-25' }, TODAY)).toBe(false)
    expect(controllerPassed({ ...passed, decidedReal: false }, TODAY)).toBe(false)
    expect(controllerPassed({ ...passed, expiresOn: null }, TODAY)).toBe(false)
    expect(controllerPassed({ ...passed, expiresOn: 'soon' }, TODAY)).toBe(false)
    expect(controllerPassed(passed, 'today')).toBe(false)
    for (const status of ['waiting', 'submitted', 'returned', 'rejected'] as const) expect(controllerPassed({ ...passed, status }, TODAY)).toBe(false)
    expect(controllerGaps(facts([{ ...passed, expiresOn: '2026-11-25' }]))).toEqual([NOT_ALL])
  })

  it('TC-INV-05 the list hash changes with any person added, removed or changed, not with order or the case of an email', () => {
    const a = { id: '1', name: 'Ann', email: 'ann@example.test', kind: 'controller' as const, ownershipBps: 0 }
    const b = { id: '2', name: 'Bo', email: 'bo@example.test', kind: 'owner' as const, ownershipBps: 3000 }
    const h = controllerListHash([a, b])
    expect(h).toMatch(/^[0-9a-f]{64}$/)
    expect(controllerListHash([b, a])).toBe(h)
    expect(controllerListHash([a, { ...b, email: 'BO@example.test' }])).toBe(h)
    expect(controllerListHash([a])).not.toBe(h)
    expect(controllerListHash([a, { ...b, ownershipBps: 3001 }])).not.toBe(h)
    expect(controllerListHash([a, { ...b, name: 'Bob' }])).not.toBe(h)
    expect(controllerListHash([a, { ...b, kind: 'controller' }])).not.toBe(h)
    expect(controllerListHash([a, { ...b, id: '3' }])).not.toBe(h)
    expect(controllerListHash([a, { ...b, email: 'bo2@example.test' }])).not.toBe(h)
  })

  it('TC-INV-05 sending, deciding and the documents asked for', () => {
    expect(controllerDocGaps([])).toEqual(['identity_document', 'address_proof'])
    expect(controllerDocGaps(['address_proof'])).toEqual(['identity_document'])
    expect(controllerDocGaps(['identity_document', 'address_proof'])).toEqual([])
    expect(controllerCanChange('waiting')).toBe(true)
    expect(controllerCanChange('returned')).toBe(true)
    for (const s of ['submitted', 'approved', 'rejected'] as const) expect(controllerCanChange(s)).toBe(false)
    expect(controllerLinkRefusal('waiting', false)).toBeNull()
    expect(controllerLinkRefusal('returned', false)).toBeNull()
    expect(controllerLinkRefusal('waiting', true)).toBe('This person is no longer on the list.')
    expect(controllerLinkRefusal('rejected', false)).toBe('This check was refused.')
    expect(controllerLinkRefusal('submitted', false)).toBe('This person has already sent their documents.')
    expect(controllerLinkRefusal('approved', false)).toBe('This person has already sent their documents.')
    expect(controllerDecisionRefusal('submitted', 'approve', null)).toBeNull()
    expect(controllerDecisionRefusal('submitted', 'return', 'Blurred')).toBeNull()
    expect(controllerDecisionRefusal('submitted', 'reject', 'Not the person')).toBeNull()
    expect(controllerDecisionRefusal('submitted', 'return', '  ')).toBe('Say why.')
    expect(controllerDecisionRefusal('submitted', 'reject', null)).toBe('Say why.')
    for (const s of ['waiting', 'approved', 'returned', 'rejected'] as const)
      expect(controllerDecisionRefusal(s, 'approve', null)).toBe('Only a check that has been sent can be decided.')
  })
})
