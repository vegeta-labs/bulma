import { readFileSync } from 'node:fs'
import { expect, test, type Page, type Route } from '@playwright/test'
import pg from 'pg'
import { codeAt, stepOf } from '../src/lib/totp.ts'
import { roleUrl, TEST_URL } from '../src/store/testdb.ts'

const FIRST = { email: 'first.admin@example.test', temp: 'temporary-password-1', next: 'first-admin-new-password' }

function fromBase32(s: string): Buffer {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let v = 0
  const out: number[] = []
  for (const ch of s) {
    v = (v << 5) | A.indexOf(ch)
    bits += 5
    if (bits >= 8) {
      out.push((v >>> (bits - 8)) & 255)
      bits -= 8
      v &= (1 << bits) - 1
    }
  }
  return Buffer.from(out)
}

let secret: Buffer | null = null

/** A code can be used once per step, so forget the last step between sign-ins in one test run. */
async function forgetLastStep() {
  const c = new pg.Client({ connectionString: roleUrl(TEST_URL, readFileSync('test-results-db.txt', 'utf8').trim()) })
  await c.connect()
  await c.query('UPDATE user_account SET mfa_last_step = NULL')
  await c.end()
}

async function signInFirst(page: Page) {
  await forgetLastStep()
  await page.goto('/')
  await page.getByLabel('Email').fill(FIRST.email)
  await page.getByLabel('Password', { exact: true }).fill(secret ? FIRST.next : FIRST.temp)
  if (secret) {
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByLabel(/Code from your authenticator/).fill(codeAt(secret, stepOf(Date.now())))
    await page.getByRole('button', { name: 'Sign in' }).click()
  } else {
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByLabel('Current password').fill(FIRST.temp)
    await page.getByLabel('New password').fill(FIRST.next)
    await page.getByRole('button', { name: 'Save' }).click()
    await page.getByLabel('Your password').fill(FIRST.next)
    await page.getByRole('button', { name: 'Start' }).click()
    secret = fromBase32(await page.getByTestId('mfa-secret').innerText())
    await page.getByLabel('Code from the app').fill(codeAt(secret, stepOf(Date.now())))
    await page.getByRole('button', { name: 'Confirm' }).click()
    await expect(page.getByTestId('recovery')).toBeVisible()
    await page.getByRole('button', { name: 'I have kept them' }).click()
  }
  await expect(page.getByTestId('mode')).toHaveText('Sandbox')
}

test('TC-OP-01 sandbox banner on every page state, no payment input, no outside request', async ({ page }) => {
  const outside: string[] = []
  const cspErrors: string[] = []
  page.on('request', (r) => {
    if (!r.url().startsWith(`http://127.0.0.1:${process.env.E2E_PORT ?? 4318}/`)) outside.push(r.url())
  })
  page.on('console', (m) => {
    if (m.type() === 'error' && /content security policy/i.test(m.text())) cspErrors.push(m.text())
  })
  await page.goto('/')
  await expect(page.getByTestId('sandbox-banner')).toContainText('fictional data')
  await signInFirst(page)
  await expect(page.getByTestId('sandbox-banner')).toContainText('fictional data')
  await expect(page.getByLabel(/account (name|number)|sort code|iban|holder/i)).toHaveCount(0)
  expect(outside).toEqual([])
  expect(cspErrors).toEqual([])
})

test('TC-OP-02 / TC-OP-03 the switch page lists what is missing and carries the required wording', async ({ page }) => {
  await signInFirst(page)
  await expect(page.getByTestId('switch-warning')).toContainText('does not make anyone compliant')
  await expect(page.getByTestId('switch-warning')).toContainText('legal advice')
  await expect(page.getByLabel('Operator accountable person')).toBeVisible()
  await expect(page.getByTestId('format-passed')).toContainText('Format check passed. This does not say whether the pack is compliant.')
  await expect(page.getByTestId('blockers')).toContainText('two admins and a reviewer')
  await page.getByRole('button', { name: 'Ask to switch to the real mode' }).click()
  await expect(page.getByRole('alert')).toContainText('Replace the placeholder legal text')
  await expect(page.getByTestId('mode')).toHaveText('Sandbox')
})

test('TC-OP-08 the profile form keeps what was typed, fills in what is stored, and an old page cannot put back what changed since', async ({ page }) => {
  await signInFirst(page)
  const who = page.getByLabel('Operator accountable person')
  const on = page.getByLabel('Date they confirmed')
  const save = page.getByRole('button', { name: 'Save the profile' })
  const approve = page.getByRole('button', { name: 'Approve', exact: true })
  await page.getByLabel('Regulatory status').selectOption('authorised_firm')
  await who.fill('First Person')
  await on.fill('2026-11-01')
  await save.click()
  await expect(page.getByText('Sent. It takes effect when an admin approves it below.')).toBeVisible()
  // waiting for approval: nothing typed is lost
  await expect(who).toHaveValue('First Person')
  await expect(page.getByTestId('saved-now')).toHaveCount(3)
  // asked straight away, before the approval: what was typed goes, beside what is stored (nothing yet)
  const sent = page.waitForRequest('**/api/requests/mode-switch')
  await page.getByRole('button', { name: 'Ask to switch to the real mode' }).click()
  expect((await sent).postDataJSON()).toEqual({
    seen: { regulatory_status: null, accountable_person: null, accountable_confirmed_on: null },
    regulatory_status: 'authorised_firm', accountable_person: 'First Person', accountable_confirmed_on: '2026-11-01',
  })
  await expect(page.getByRole('alert')).toContainText('Replace the placeholder legal text')
  await expect(who).toHaveValue('First Person')
  await approve.click()
  await expect(page.getByTestId('saved-now')).toHaveCount(0)
  await page.reload()
  await expect(who).toHaveValue('First Person')
  await expect(on).toHaveValue('2026-11-01')
  await expect(page.getByLabel('Regulatory status')).toHaveValue('authorised_firm')
  // the switch takes the stored answers: other things are missing, not these
  await page.getByRole('button', { name: 'Ask to switch to the real mode' }).click()
  await expect(page.getByRole('alert')).toContainText('Replace the placeholder legal text')
  await expect(page.getByRole('alert')).not.toContainText('Choose the regulatory status')

  // the same admin has the page open twice
  const old = await page.context().newPage()
  await old.goto('/')
  await expect(old.getByLabel('Operator accountable person')).toHaveValue('First Person')
  await who.fill('Second Person')
  await on.fill('2026-11-02')
  await save.click()
  await approve.click()
  await expect(page.getByTestId('saved-now')).toHaveCount(0)
  await old.getByLabel('Date they confirmed').fill('2026-11-03')
  await old.getByRole('button', { name: 'Save the profile' }).click()
  await expect(old.getByRole('alert')).toContainText('The operator profile changed after this page was opened')
  // the field not edited takes the new value; the edited one stays, with the stored one beside it
  await expect(old.getByLabel('Operator accountable person')).toHaveValue('Second Person')
  await expect(old.getByLabel('Date they confirmed')).toHaveValue('2026-11-03')
  await expect(old.getByTestId('saved-now')).toHaveText('Saved now: 2026-11-02. Yours replaces it once approved.')
  await old.getByRole('button', { name: 'Save the profile' }).click()
  await expect(old.getByText('Sent. It takes effect when an admin approves it below.')).toBeVisible()
  await old.getByRole('button', { name: 'Reject', exact: true }).click()
  await old.close()

  // an answer overtaken by a later one is dropped: the older values do not come back into the form
  const stored = await (await page.request.get('/api/instance')).json()
  let held: (() => void) | undefined
  let asked = 0
  await page.route('**/api/instance', async (r) => {
    const n = ++asked
    if (n === 1) await new Promise<void>((go) => (held = go))
    await r.fulfill({ json: { ...stored, accountable_person: n === 1 ? 'Overtaken Answer' : 'Latest Answer' } })
  })
  await page.route('**/api/requests/profile', (r) => r.fulfill({ status: 409, json: { error: 'refused for the test' } }))
  await save.click()
  await expect.poll(() => asked).toBe(1)
  await save.click()
  await expect(who).toHaveValue('Latest Answer')
  const late = page.waitForResponse('**/api/instance')
  held!()
  await late
  await page.evaluate(() => new Promise((f) => setTimeout(f, 100)))
  await expect(who).toHaveValue('Latest Answer')
})

test('TC-NTF-04 mail that could not be sent: an admin of a real instance sees who to contact; a sandbox has no such card', async ({ page }) => {
  await signInFirst(page)
  await expect(page.getByRole('heading', { name: 'Instance mode' })).toBeVisible()
  await expect(page.getByTestId('unsent-mail')).toHaveCount(0)
  // the browser tests' server is a sandbox, so the real mode's answers are put in its place
  await page.route('**/api/instance/notice', (r) => r.fulfill({ json: { mode: 'real', banner: null, version: 'x' } }))
  await page.route('**/api/mail/unsent', (r) =>
    r.fulfill({
      json: {
        set_up: false, waiting: { count: 2, since: '2026-12-17T09:00:00.000Z' }, total: 60,
        mail: [
          { id: '0', to: 'waiting@example.test', label: 'Urgent notice about payment', advice: 'Contact this person another way now.', urgent: true, attempts: 0, error: null, error_words: null, overdue: true, next_attempt_at: '2026-12-17T08:00:00.000Z', queued_at: '2026-12-17T08:00:00.000Z' },
          { id: '1', to: 'investor@example.test', label: 'Urgent notice about payment', advice: 'Contact this person another way now.', urgent: true, attempts: 6, error: 'ETLS', error_words: 'No encrypted connection.', overdue: false, next_attempt_at: null, queued_at: '2026-12-17T08:00:00.000Z' },
          { id: '2', to: null, label: 'Notice to an account holder', advice: 'Most of these can be seen after signing in.', urgent: false, attempts: 1, error: 'ETLS', error_words: 'No encrypted connection.', overdue: true, next_attempt_at: '2026-12-17T10:01:00.000Z', queued_at: '2026-12-17T08:30:00.000Z' },
          { id: '3', to: 'later@example.test', label: 'Reminder to an investor', advice: 'x', urgent: false, attempts: 2, error: 'ETLS', error_words: 'x', overdue: false, next_attempt_at: '2099-01-01T10:00:00.000Z', queued_at: '2026-12-17T08:30:00.000Z' },
        ],
      },
    }),
  )
  await page.route('**/api/review/live-deals', (r) => r.fulfill({ json: { deals: [{ id: '00000000-0000-4000-8000-000000000001', public_code: 'ABCD23', name: 'A deal' }] } }))
  // whether a try is overdue is the server's word: a browser clock that is wrong changes nothing
  await page.clock.setFixedTime('2026-12-17T07:00:00Z')
  await page.reload()
  const card = page.getByTestId('unsent-mail')
  await expect(page.getByTestId('money-deals')).toBeVisible()
  await expect(card).toContainText('Email is not set up on this instance. New registrations and requests for a password reset are refused, and no other mail can go out.')
  await expect(card).toContainText('2 mails have not been tried yet. The oldest has waited since 2026-12-17 09:00 UTC.')
  await expect(card).toContainText('The first 4 of 60 are shown, urgent ones first.')
  await expect(card.locator('li').nth(0)).toContainText('not yet: other mail is holding it up')
  await expect(card.locator('li').nth(0)).toContainText('as soon as it can, due since 2026-12-17 08:00 UTC')
  await expect(card.locator('li').nth(0)).not.toContainText('Why')
  const [first, second] = [card.locator('li').nth(1), card.locator('li').nth(2)]
  await expect(first).toContainText('Urgent notice about payment, to investor@example.test')
  await expect(first.locator('.warning')).toHaveText('Contact this person another way now.')
  await expect(first).toContainText('none, given up')
  await expect(second).toContainText('to an account since deleted')
  await expect(second).toContainText('as soon as it can, due since 2026-12-17 10:01 UTC')
  await expect(card.locator('li').nth(3)).toContainText('2099-01-01 10:00 UTC')
  await expect(card.locator('li').nth(3)).not.toContainText('due since')
  // before everything else on the page
  await expect(page.locator('main section.card').first()).toHaveAttribute('data-testid', 'unsent-mail')
  await page.unroute('**/api/mail/unsent')
  await page.route('**/api/mail/unsent', (r) => r.fulfill({ json: { set_up: true, waiting: { count: 0, since: null }, total: 0, mail: [] } }))
  await card.getByRole('button', { name: 'Refresh' }).click()
  await expect(card).toContainText('Nothing to show.')
  await expect(card).toContainText('An empty list does not mean that every mail arrived.')
})

test('TC-OP-08 a list that could not be read is not shown as empty, and an answer already received is kept', async ({ page }) => {
  await signInFirst(page)
  const none = page.getByText('Nothing has been asked yet.')
  const failed = page.getByText('This could not be loaded')
  const refuse = { status: 503, json: { error: 'refused for the test' } }
  await page.route('**/api/requests', (r) => r.fulfill(refuse))
  await page.route('**/api/instance', (r) => r.fulfill(refuse))
  await page.reload()
  // the instance mode and the requests; the demo deal waits on the same load as the mode
  await expect(failed).toHaveCount(2)
  await expect(none).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Demo deal' })).toHaveCount(0)
  // one retry in the mode box brings the demo deal back too: both wait on the same load
  await page.unroute('**/api/instance')
  await page.locator('section', { has: page.getByRole('heading', { name: 'Instance mode' }) }).getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('heading', { name: 'Demo deal' })).toBeVisible()
  // read once, then a refresh fails: the instance may have switched since, so no demo deal from the older answer
  let m = 0
  await page.route('**/api/instance', (r) => (++m === 1 ? r.continue() : r.fulfill(refuse)))
  await page.reload()
  await expect(page.getByText('What you see is from the last time it could.')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Demo deal' })).toHaveCount(0)
  await page.unroute('**/api/instance')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Demo deal' })).toBeVisible()
  // another admin switched the instance since this page read it: adding is refused, and the page reads the instance again
  let switched = false
  await page.route('**/api/demo-deal', (r) => {
    switched = true
    return r.fulfill({ status: 409, json: { error: 'The instance is in the real mode.' } })
  })
  await page.route('**/api/instance', async (r) => {
    if (!switched) return r.continue()
    const real = await (await r.fetch()).json()
    return r.fulfill({ json: { ...real, mode: 'real' } })
  })
  await page.route('**/api/instance/notice', async (r) => {
    if (!switched) return r.continue()
    const real = await (await r.fetch()).json()
    return r.fulfill({ json: { ...real, mode: 'real', banner: null } })
  })
  await expect(page.getByTestId('sandbox-banner')).toBeVisible()
  await page.getByTestId('add-demo').click()
  await expect(page.getByRole('heading', { name: 'Demo deal' })).toHaveCount(0)
  // the rest of the page reads it again too: no sandbox banner over the real mode, and the real mode's mail card shows
  await expect(page.getByTestId('sandbox-banner')).toHaveCount(0)
  await expect(page.getByTestId('unsent-mail')).toBeVisible()
  await page.unroute('**/api/demo-deal')
  await page.unroute('**/api/instance')
  await page.unroute('**/api/instance/notice')
  // the page asks twice as it opens: the first answer good, the second refused
  await page.unroute('**/api/requests')
  let n = 0
  const waiting = { id: 'r1', kind: 'profile_change', status: 'pending', requested_by: 'x', requested_by_name: 'Someone Else', decided_by_name: null, single_admin_exception: false, details: [] }
  await page.route('**/api/requests', (r) => (++n === 1 ? r.fulfill({ json: { requests: [waiting] } }) : r.fulfill(refuse)))
  await page.reload()
  await expect(failed).toHaveCount(1)
  await expect(page.getByText('asked by Someone Else')).toBeVisible()
  await expect(none).toHaveCount(0)
  // an empty list read before says nothing once a refresh fails; a retry that works clears the error
  await page.unroute('**/api/requests')
  await page.route('**/api/requests', (r) => r.fulfill({ json: { requests: [] } }))
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(none).toBeVisible()
  await expect(failed).toHaveCount(0)
  // an empty list, then a refresh that fails: no "nothing asked" left beside the error
  await page.unroute('**/api/requests')
  n = 0
  await page.route('**/api/requests', (r) => (++n === 1 ? r.fulfill({ json: { requests: [] } }) : r.fulfill(refuse)))
  await page.reload()
  await expect(failed).toHaveCount(1)
  await expect(none).toHaveCount(0)
  // two retries: the first works while the second is still on its way; the error goes with the first
  await page.unroute('**/api/requests')
  n = 0
  let held: Route | undefined
  // the first is answered only once the second has been sent; the second is never answered
  await page.route('**/api/requests', (r) => {
    if (++n === 1) held = r
    else void held!.fulfill({ json: { requests: [] } })
  })
  const retry = page.getByRole('button', { name: 'Try again' })
  await retry.click()
  await retry.click()
  await expect(failed).toHaveCount(0)
  await expect(none).toBeVisible()
  await page.unroute('**/api/requests')
  // what cannot be read is not shown as not set
  await page.route('**/api/fee-config', (r) => r.fulfill(refuse))
  await page.route('**/api/users', (r) => r.fulfill(refuse))
  await page.route('**/api/packs', (r) => r.fulfill(refuse))
  await page.reload()
  await expect(failed).toHaveCount(3)
  await expect(page.getByText('Not configured.')).toHaveCount(0)
})

test('phone width has no sideways page scroll', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 })
  await signInFirst(page)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})

test('TC-KYC-03 a setting left blank is an error, not a zero: retention periods and fee rates', async ({ page }) => {
  await signInFirst(page)
  const years = page.getByLabel('Years after a relationship ends')
  const before = await years.inputValue()
  await years.fill('   ')
  await page.locator('form', { has: years }).getByRole('button').click()
  await expect(page.getByRole('alert')).toContainText('whole number')
  await page.reload()
  await expect(years).toHaveValue(before)
  const rate = page.getByLabel('Rate (basis points)', { exact: true })
  await rate.fill('   ')
  await page.locator('form', { has: rate }).getByRole('button').click()
  await expect(page.getByRole('alert')).toContainText('whole number')
})

test('TC-OP-04 approving a change shows at once on the page, with what is being approved beside the button', async ({ page }) => {
  await signInFirst(page)
  await expect(page.getByTestId('active-pack')).toContainText('uk-fpo-template')
  const pack = page.getByRole('listitem').filter({ hasText: 'uk-cobs-template' }).last()
  await pack.getByRole('button', { name: 'Ask to activate' }).click()
  const request = page.getByRole('listitem').filter({ hasText: 'Activate a regime pack' })
  await expect(request).toContainText('Changed setting steps')
  await request.getByRole('button', { name: 'Approve' }).click()
  await expect(page.getByTestId('active-pack')).toContainText('uk-cobs-template')
  await expect(request).toContainText('approved')
})
