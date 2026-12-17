// D5 on screen: the people who control the company and their identity checks (TC-INV-05); entering closing, the task list and the
// company's bank account (TC-CLS-01/02/03); the hand-off to Goten, the final amounts and the refund batch (TC-CLS-04/05); later
// closing screens follow chunk by chunk.
// The release sheet, the payout and the payout exception, and people a cancellation ended brought back: TC-CLS-08/09.
// After the payout: documents, tax documents, the signed agreement, closing, the lead's view, company updates, and the admin's
// certificate wording, retention periods and holdings: TC-CLS-06/10, TC-ADM-06, TC-COM-03, TC-KYC-06.
// The whole closing for each kind of instrument, every figure against the hand-worked one: E2E-06.
import { readFileSync } from 'node:fs'
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import { money } from '../src/lib/dealSheet.ts'
import { NOT_EQUITY, priceWords, sharesWords } from '../src/lib/postClose.ts'
import { renderPdf } from '../src/server/pdf.ts'
import { pdfText } from '../src/server/pdfText.ts'
import { realGoten } from '../src/demo/gotenEngine.ts'
import { fakeGoten } from '../src/testing/gotenStandIn.ts'
import {
  address,
  approveKyc,
  committedAndSigned,
  dealSetup,
  liveDeal,
  noSideScroll,
  onTheDeal,
  passControllers,
  readableInBothThemes,
  sql,
  staff,
} from './helpers.ts'

test.beforeEach(dealSetup)
// a button that never comes fails the test within the limit instead of waiting for the test's own timeout (mutation runs)
test.use({ actionTimeout: 30_000 })

const doc = async (name: string) => ({ name, mimeType: 'application/pdf', buffer: await renderPdf([{ text: `fictional ${name}` }], name) })

/** The path in the latest identity-check link sent to this address. */
async function linkFor(to: string) {
  await expect.poll(async () => (await sql('SELECT 1 FROM sandbox_outbox WHERE lower(to_address) = lower($1)', [to])).length).toBeGreaterThan(0)
  const body = (await sql<{ body: string }>('SELECT body FROM sandbox_outbox WHERE lower(to_address) = lower($1) ORDER BY created_at DESC LIMIT 1', [to]))[0]!
    .body
  return /\/controller\?token=[\w-]+/.exec(body)![0]
}

/** Someone with no account opens their link, adds both documents and sends them. */
async function sendDocuments(browser: Browser, link: string, extra: (p: Page) => Promise<void> = async () => undefined) {
  const context = await browser.newContext()
  const p = await context.newPage()
  await p.goto(link)
  const page = p.getByTestId('controller-page')
  await expect(page).toBeVisible()
  await extra(p)
  await p.getByLabel(/^Add Identity document/).setInputFiles(await doc('passport.pdf'))
  await expect(p.getByTestId('controller-doc-identity_document')).toContainText('passport.pdf')
  await p.getByLabel(/^Add Proof of address/).setInputFiles(await doc('bill.pdf'))
  await expect(p.getByTestId('controller-doc-address_proof')).toContainText('bill.pdf')
  // both documents but not her word that the details are right: nothing to send yet
  await expect(p.getByRole('button', { name: 'Send the documents' })).toBeDisabled()
  await p.getByLabel('What the lead wrote about me is right').check()
  await p.getByRole('button', { name: 'Send the documents' }).click()
  await expect(p.getByTestId('controller-sent')).toContainText('A reviewer will look at these next.')
  await expect(p.getByTestId('controller-page-status')).toHaveText('Sent, waiting for a reviewer')
  await context.close()
}

test('TC-INV-05 on screen: the lead lists who owns and controls the company and sends each a link; each sends their documents with no account; a reviewer confirms the list, sends one back, passes, refuses; any change needs confirming again; asking to close waits for all of it', async ({
  browser,
}) => {
  test.setTimeout(300_000)
  const { lead, reviewer, dealId } = await liveDeal(browser)
  // the company and the lead are checked, so what stands between the deal and asking to close is the controllers
  await sql("UPDATE investee_company SET verified_at = now(), verified_until = '2029-01-01' WHERE id IN (SELECT company_id FROM investee WHERE deal_id = $1)", [
    dealId,
  ])
  await sql("UPDATE investee SET status = 'approved' WHERE deal_id = $1", [dealId])
  await sql(
    "INSERT INTO kyc_case (id, entity_id, entity_version, provider, status, decided_at, expires_on) SELECT gen_random_uuid(), e.id, e.current_version, 'manual', 'approved', now(), '2029-01-01' FROM legal_entity e JOIN user_account u ON u.id = e.owner_user WHERE u.email = $1",
    [lead.email],
  )
  const p = lead.page
  await p.reload()
  const list = p.getByTestId('controllers')
  const closingGaps = p.getByTestId('deal-life').getByTestId('closing').getByTestId('closing-gaps')
  // the button first: the list of gaps is also absent while the page loads
  const canAsk = async () => {
    await expect(p.getByTestId('deal-life').getByTestId('closing').getByRole('button', { name: 'Ask to close' })).toBeVisible()
    await expect(closingGaps).toHaveCount(0)
  }
  await expect(closingGaps).toContainText('The people who control the company have not passed identity checks.')
  await expect(list.getByTestId('controller-gaps')).toContainText('A reviewer has not confirmed the list of people who control the company.')
  await expect(list.getByTestId('controller-gaps')).toContainText('The list names nobody who owns more than the threshold or controls the company.')

  // the lead adds three people: one who controls it, one over the threshold, one under it
  const cora = address('cora')
  const olly = address('olly')
  // while the list can change, the lead can add to it
  await expect(list.getByRole('button', { name: 'Add to the list' })).toBeVisible()
  const add = async (name: string, email: string, kind: string, share: string) => {
    await list.getByLabel(/^Full name/).fill(name)
    await list.getByLabel(/^Email/).fill(email)
    await list.getByLabel(/^How they are connected/).selectOption({ label: kind })
    await list.getByLabel(/^Share of the company/).fill(share)
    await list.getByRole('button', { name: 'Add to the list' }).click()
    await expect(list.getByTestId('controller-row').filter({ hasText: name })).toBeVisible()
  }
  await add('Cora Control', cora, 'Controls the company', '0')
  await add('Olly Owner', olly, 'Owns shares', '30')
  await add('Sid Small', address('sid'), 'Owns shares', '10')
  // a share that is not a percentage stops before the server
  await list.getByLabel(/^Full name/).fill('Bad Share')
  await list.getByLabel(/^Email/).fill(address('bad'))
  await list.getByLabel(/^Share of the company/).fill('12.345')
  await list.getByRole('button', { name: 'Add to the list' }).click()
  await expect(list).toContainText('The share must be a percentage from 0 to 100, with at most two decimals.')
  await expect(list.getByTestId('controller-row')).toHaveCount(3)
  // §5.8: an empty share is never sent as 0 (the field is required; spaces get past that and are refused by the page)
  await expect(list.getByLabel(/^Share of the company/)).toHaveAttribute('required', '')
  await list.getByLabel(/^Share of the company/).fill('  ')
  await list.getByRole('button', { name: 'Add to the list' }).click()
  await expect(list).toContainText('Give their share of the company. Enter 0 if they hold no shares.')
  await expect(list.getByTestId('controller-row')).toHaveCount(3)
  const row = (name: string) => list.getByTestId('controller-row').filter({ hasText: name })
  await expect(row('Cora Control')).toContainText('Needs an identity check.')
  await expect(row('Olly Owner')).toContainText('30% of the shares. Needs an identity check.')
  await expect(row('Sid Small')).toContainText('No identity check needed.')
  await expect(row('Cora Control').getByTestId('controller-status')).toHaveText('Waiting for their documents')

  // Cora's link: what the lead wrote is shown; sending waits for both documents and her word that the details are right
  await row('Cora Control').getByRole('button', { name: 'Send a link to Cora Control' }).click()
  await expect(list).toContainText(`A link is on its way to ${cora}.`)
  const first = await linkFor(cora)
  await sendDocuments(browser, first, async (c) => {
    await expect(c.getByTestId('controller-details')).toContainText('Cora Control')
    await expect(c.getByTestId('controller-details')).toContainText('Controls the company, 0% of the shares.')
    // ticked but with no documents: still nothing to send
    await c.getByLabel('What the lead wrote about me is right').check()
    await expect(c.getByRole('button', { name: 'Send the documents' })).toBeDisabled()
    await c.getByLabel('What the lead wrote about me is right').uncheck()
    // a wrong file can be taken out again
    await c.getByLabel(/^Add Identity document/).setInputFiles(await doc('wrong.pdf'))
    await c.getByRole('button', { name: 'Remove wrong.pdf' }).click()
    await expect(c.getByTestId('controller-doc-identity_document')).not.toContainText('wrong.pdf')
    await c.setViewportSize({ width: 375, height: 800 })
    await readableInBothThemes(c, 'controller link page, 375px')
    await noSideScroll(c)
  })

  // the lead sees how far it got and how many files, never the files
  await p.reload()
  await expect(row('Cora Control').getByTestId('controller-status')).toHaveText('Sent, waiting for a reviewer')
  await expect(row('Cora Control').getByTestId('controller-files')).toHaveText('2')
  await expect(list.getByRole('link')).toHaveCount(0)
  await expect(row('Cora Control').getByRole('button', { name: /^Send a link/ })).toHaveCount(0)

  // the reviewer confirms the list and sends Cora's check back
  const r = reviewer.page
  await r.goto(`/review/${dealId}`)
  const rev = r.getByTestId('review-controllers')
  await expect(rev.getByRole('button', { name: 'Confirm the list is complete' })).toBeDisabled()
  await rev.getByLabel(/I checked this list against the company's records/).check()
  await rev.getByRole('button', { name: 'Confirm the list is complete' }).click()
  await expect(rev.getByTestId('controller-list-confirmed')).toBeVisible()
  await expect(rev.getByTestId('review-controller-gaps')).not.toContainText('A reviewer has not confirmed')
  const rrow = (name: string) => rev.getByTestId('review-controller-row').filter({ hasText: name })
  const download = r.waitForEvent('download')
  await rrow('Cora Control').getByRole('link', { name: 'passport.pdf' }).click()
  // the server names every file "document"; what arrives is the file she sent
  const got = await download
  expect(
    readFileSync((await got.path())!)
      .subarray(0, 5)
      .toString(),
  ).toBe('%PDF-')
  await expect(rrow('Cora Control').getByRole('button', { name: 'Send back to Cora Control' })).toBeDisabled()
  await rrow('Cora Control')
    .getByLabel(/^Reason/)
    .fill('The proof of address is older than three months.')
  await rrow('Cora Control').getByRole('button', { name: 'Send back to Cora Control' }).click()
  await expect(rrow('Cora Control').getByTestId('review-controller-status')).toHaveText('Sent back to them')
  await readableInBothThemes(r, 'reviewer, controllers')

  // the lead sees why and sends a new link; it is too soon at first, and the old link stops working
  await p.reload()
  await expect(row('Cora Control').getByTestId('controller-status')).toHaveText('Sent back to them')
  await expect(row('Cora Control')).toContainText('The proof of address is older than three months.')
  await row('Cora Control').getByRole('button', { name: 'Send a link to Cora Control' }).click()
  await expect(list).toContainText('A link was sent recently. Try again later.')
  await sql("UPDATE investee_controller SET last_sent_at = now() - interval '30 days' WHERE email = $1", [cora])
  await row('Cora Control').getByRole('button', { name: 'Send a link to Cora Control' }).click()
  await expect(list).toContainText(`A link is on its way to ${cora}.`)
  const second = await linkFor(cora)
  expect(second).not.toBe(first)
  const stale = await browser.newContext()
  const sp = await stale.newPage()
  await sp.goto(first)
  await expect(sp.getByText('This link has expired or is not valid.')).toBeVisible()
  await expect(sp.getByText('Ask the person who leads the deal to send you a new link.')).toBeVisible()
  await stale.close()
  await sendDocuments(browser, second, async (c) => {
    await expect(c.getByTestId('controller-return-reason')).toContainText('The proof of address is older than three months.')
    // what she sent before is still there; she replaces the proof of address
    await c.getByRole('button', { name: 'Remove bill.pdf' }).click()
    await c.getByRole('button', { name: 'Remove passport.pdf' }).click()
  })

  // Olly sends his, and the reviewer passes both
  await row('Olly Owner').getByRole('button', { name: 'Send a link to Olly Owner' }).click()
  await expect(list).toContainText(`A link is on its way to ${olly}.`)
  await sendDocuments(browser, await linkFor(olly))
  await r.reload()
  for (const name of ['Cora Control', 'Olly Owner']) {
    await rrow(name)
      .getByRole('button', { name: `Pass ${name}` })
      .click()
    await expect(rrow(name).getByTestId('review-controller-status')).toHaveText('Passed')
  }
  await expect(rev.getByTestId('review-controller-gaps-none')).toBeVisible()
  await p.reload()
  await expect(list.getByTestId('controller-gaps-none')).toBeVisible()
  await expect(row('Olly Owner')).toContainText('The pass counts until')
  await canAsk()

  // a fourth person: the list is no longer confirmed, closing waits again; the reviewer refuses him, and the lead takes him off
  const rex = address('rex')
  await add('Rex Refused', rex, 'Controls the company', '0')
  await expect(list.getByTestId('controller-gaps')).toContainText('A reviewer has not confirmed the list')
  await expect(closingGaps).toContainText('The people who control the company have not passed identity checks.')
  await row('Rex Refused').getByRole('button', { name: 'Send a link to Rex Refused' }).click()
  await expect(list).toContainText(`A link is on its way to ${rex}.`)
  await sendDocuments(browser, await linkFor(rex))
  await r.reload()
  await expect(rev.getByTestId('controller-list-confirmed')).toHaveCount(0)
  await rrow('Rex Refused')
    .getByLabel(/^Reason/)
    .fill('The identity document belongs to someone else.')
  await rrow('Rex Refused').getByRole('button', { name: 'Refuse', exact: true }).click()
  // nothing is decided on the first click
  await expect(rrow('Rex Refused').getByRole('button', { name: 'Yes, refuse Rex Refused' })).toBeVisible()
  await expect(rrow('Rex Refused').getByTestId('review-controller-status')).toHaveText('Sent, waiting for a reviewer')
  await rrow('Rex Refused').getByRole('button', { name: 'Yes, refuse Rex Refused' }).click()
  await expect(rrow('Rex Refused').getByTestId('review-controller-status')).toHaveText('Refused')
  await p.reload()
  await expect(row('Rex Refused').getByTestId('controller-status')).toHaveText('Refused')
  await expect(row('Rex Refused').getByRole('button', { name: /^Send a link/ })).toHaveCount(0)
  await row('Rex Refused').getByRole('button', { name: 'Remove Rex Refused' }).click()
  await expect(row('Rex Refused')).toHaveCount(0)
  await expect(list.getByTestId('controller-gaps')).toContainText('A reviewer has not confirmed the list')
  await r.reload()
  await expect(rrow('Rex Refused')).toContainText('Removed from the list')
  await rev.getByLabel(/I checked this list against the company's records/).check()
  await rev.getByRole('button', { name: 'Confirm the list is complete' }).click()
  await expect(rev.getByTestId('review-controller-gaps-none')).toBeVisible()
  await p.reload()
  await canAsk()
  await p.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(p, 'lead, controllers, 375px')
  await noSideScroll(p)
})

test("TC-CLS-01 / TC-CLS-02 / TC-CLS-03 on screen: the lead decides for who has not paid in full or cannot go in; closing waits for every decision; a reviewer starts it; the task list waits on the company's checked bank account, a new account needs checking again; back to live", async ({
  browser,
}) => {
  test.setTimeout(480_000)
  const { lead, reviewer, dealId } = await liveDeal(browser)
  await sql("UPDATE investee_company SET verified_at = now(), verified_until = '2029-01-01' WHERE id IN (SELECT company_id FROM investee WHERE deal_id = $1)", [
    dealId,
  ])
  await sql("UPDATE investee SET status = 'approved' WHERE deal_id = $1", [dealId])
  await approveKyc(lead.email)
  await passControllers(dealId)
  const fiona = await committedAndSigned(browser, lead, 'fiona', 'Fiona Full')
  const pat = await committedAndSigned(browser, lead, 'pat', 'Pat Part')
  const nina = await committedAndSigned(browser, lead, 'nina', 'Nina Nothing')
  // Kim commits and pays in full but has not signed: she cannot go into the allocation (TC-CLS-02)
  const kim = await onTheDeal(browser, lead, 'kim', 'Kim Unsigned')
  const commit = kim.page.getByTestId('commit')
  await commit.getByLabel(/^Amount/).fill('10,000')
  await commit.getByRole('button', { name: 'Show what I would pay' }).click()
  await expect(commit.getByTestId('quote')).toBeVisible()
  await commit.getByLabel('Who is investing').selectOption({ label: 'Kim Unsigned' })
  await commit.getByRole('button', { name: /^Commit / }).click()
  await expect(kim.page.getByTestId('participation')).toBeVisible()
  const due = async (email: string) =>
    BigInt(
      (
        await sql<{ due: string }>('SELECT p.cash_due_minor::text AS due FROM participation p JOIN user_account u ON u.id = p.user_id WHERE u.email = $1', [
          email,
        ])
      )[0]!.due,
    )
  const pounds = (m: bigint) => `${m / 100n}.${String(m % 100n).padStart(2, '0')}`
  const r = reviewer.page
  await r.goto(`/review/${dealId}`)
  const pay = async (name: string, minor: bigint) => {
    const row = r.getByTestId('receipts').locator(':scope > ul > li').filter({ hasText: name })
    await row.getByLabel(/^Amount/).fill(pounds(minor))
    await row.getByLabel(/^Payer name/).fill(name)
    await row.getByLabel(/^Payer account/).fill('12345678')
    await row.getByRole('button', { name: 'Record money received' }).click()
    await expect(row).toContainText(' on ')
  }
  await pay('Fiona Full', await due(fiona.email))
  await pay('Pat Part', (await due(pat.email)) / 2n)
  await pay('Kim Unsigned', await due(kim.email))

  // the lead asks to close; the decisions appear
  const p = lead.page
  await p.reload()
  const closing = p.getByTestId('deal-life').getByTestId('closing')
  await closing.getByRole('checkbox', { name: /I want to close/ }).check()
  await closing.getByRole('button', { name: 'Ask to close' }).click()
  await expect(closing.getByTestId('closing-asked')).toBeVisible()
  const dec = p.getByTestId('lead-closing').getByTestId('lead-decisions')
  const row = (name: string) => dec.getByTestId('decision-row').filter({ hasText: name })
  await expect(dec.getByTestId('decisions-open')).toHaveText('Decisions still needed: 3.')
  // paid in full and able to go in: nobody asks the lead about Fiona
  await expect(row('Fiona Full')).toHaveCount(0)
  await expect(row('Pat Part').getByRole('button')).toHaveText(['Wait for the money', 'Go ahead with what has arrived', 'Exclude them and refund what arrived'])
  await expect(row('Nina Nothing').getByRole('button')).toHaveText(['Wait for the money', 'Exclude them and refund what arrived'])
  // TC-CLS-01: going ahead is not open to someone who paid nothing, so nothing is expected for them
  await expect(row('Nina Nothing').getByTestId('decision-expected')).toHaveCount(0)
  await expect(row('Pat Part').getByTestId('decision-expected')).toContainText('goes into the allocation (expected by Goten')
  // TC-CLS-02: money arrived, but not signed: no going ahead
  await expect(row('Kim Unsigned').getByTestId('decision-person-gaps')).toContainText('They have not signed.')
  await expect(row('Kim Unsigned').getByRole('button')).toHaveText(['Wait for the money', 'Exclude them and refund what arrived'])
  await row('Pat Part').getByRole('button', { name: 'Go ahead with what has arrived' }).click()
  await expect(row('Pat Part').getByTestId('decision-now')).toHaveText('Go ahead with what has arrived')
  await expect(row('Pat Part').getByRole('button', { name: 'Go ahead with what has arrived' })).toBeDisabled()
  await row('Nina Nothing').getByRole('button', { name: 'Wait for the money' }).click()
  await expect(row('Nina Nothing').getByTestId('decision-now')).toHaveText('Wait for the money (still open)')
  await row('Kim Unsigned').getByRole('button', { name: 'Exclude them and refund what arrived' }).click()
  await expect(row('Kim Unsigned').getByTestId('decision-now')).toHaveText('Exclude them and refund what arrived')
  await expect(dec.getByTestId('decisions-open')).toHaveText('Decisions still needed: 1.')
  await p.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(p, 'lead, closing decisions, 375px')
  await noSideScroll(p)
  await p.setViewportSize({ width: 1280, height: 800 })

  // TC-CLS-01: someone still waiting stops closing; the reviewer reads the decisions and is told why
  await r.reload()
  const rc = r.getByTestId('review-closing')
  await expect(rc.getByTestId('review-decision-row').filter({ hasText: 'Nina Nothing' }).getByTestId('decision-now')).toHaveText(
    'Wait for the money (still open)',
  )
  await expect(rc.getByTestId('review-decision-row').getByRole('button')).toHaveCount(0)
  await rc.getByRole('button', { name: 'Start closing' }).click()
  await expect(rc.getByRole('alert')).toBeVisible()
  await expect(r.getByTestId('review-state')).toHaveText('Closing asked for')
  await p.reload()
  await row('Nina Nothing').getByRole('button', { name: 'Exclude them and refund what arrived' }).click()
  await expect(dec.getByTestId('decisions-open')).toHaveText('Every decision is made.')
  await r.reload()
  await expect(rc).toContainText('(2 excluded and refunded)')
  await rc.getByRole('button', { name: 'Start closing' }).click()
  await expect(rc.getByTestId('review-closing-said')).toHaveText('Closing has started.')
  await expect(r.getByTestId('review-state')).toHaveText('Closing')
  await expect(rc.getByRole('button', { name: 'Start closing' })).toHaveCount(0)
  const outcome = async (email: string) =>
    (await sql<{ outcome: string }>('SELECT p.outcome FROM participation p JOIN user_account u ON u.id = p.user_id WHERE u.email = $1', [email]))[0]!.outcome
  expect(await outcome(nina.email)).toBe('excluded_at_close')
  expect(await outcome(kim.email)).toBe('excluded_at_close')
  expect(await outcome(pat.email)).toBe('active')

  // TC-CLS-03: five stages, each waiting on someone with a time; the lead reads them and makes no decision in plain closing
  await p.reload()
  const lc = p.getByTestId('lead-closing')
  await expect(lc.getByTestId('lead-decisions')).toHaveCount(0)
  const stage = (s: string, where = lc) => where.getByTestId('task').and(where.locator(`[data-stage="${s}"]`))
  await expect(lc.getByTestId('task')).toHaveCount(5)
  await expect(stage('amounts').getByTestId('task-status')).toHaveText('Now')
  await expect(stage('amounts')).toContainText('Waits on the lead')
  await expect(stage('amounts')).toContainText('Expected by')
  await expect(stage('payout').getByTestId('task-status')).toHaveText('Not started')
  await expect(lc.getByRole('button', { name: /^Mark/ })).toHaveCount(0)
  // the reviewer cannot end stage 1 by hand (it ends when the lead confirms the final amounts, the next chunk's screen)
  await r.reload()
  await expect(stage('amounts', rc).getByTestId('task-status')).toHaveText('Now')
  await expect(rc.getByRole('button', { name: /^Mark/ })).toHaveCount(0)
  await sql(
    "UPDATE closing_task SET done_at = now(), done_by = (SELECT lead_user FROM deal WHERE id = $1) WHERE stage = 'amounts' AND list_id = (SELECT id FROM closing_task_list WHERE deal_id = $1 AND ended_at IS NULL)",
    [dealId],
  )
  await sql(
    "UPDATE closing_task SET entered_at = now(), expected_by = now() + interval '7 days' WHERE stage = 'company_papers' AND list_id = (SELECT id FROM closing_task_list WHERE deal_id = $1 AND ended_at IS NULL)",
    [dealId],
  )
  await r.reload()
  await stage('company_papers', rc).getByLabel(/^Note/).fill('The company sent its signed agreement on 3 March.')
  await stage('company_papers', rc).getByRole('button', { name: /^Mark/ }).click()
  await expect(stage('company_papers', rc).getByTestId('task-status')).toHaveText('Done')
  await expect(stage('company_papers', rc)).toContainText('The company sent its signed agreement on 3 March.')
  await expect(stage('signing', rc).getByTestId('task-status')).toHaveText('Now')
  // entering a stage mails the lead
  await expect
    .poll(
      async () =>
        (
          await sql("SELECT 1 FROM sandbox_outbox WHERE lower(to_address) = lower($1) AND subject = 'Closing: Reviewing and signing the agreement'", [
            lead.email,
          ])
        ).length,
    )
    .toBe(1)
  // no checked account: no payout stage
  await stage('signing', rc).getByRole('button', { name: /^Mark/ }).click()
  await expect(rc.getByRole('alert')).toContainText("A reviewer must check the company's bank account before the payout stage.")
  await expect(stage('signing', rc).getByTestId('task-status')).toHaveText('Now')

  // the lead gives the account: details are needed, and it must be in the company's own name
  await p.reload()
  // the lead reads stage 3 as current and cannot end it
  await expect(stage('signing').getByTestId('task-status')).toHaveText('Now')
  await expect(lc.getByRole('button', { name: /^Mark/ })).toHaveCount(0)
  const bank = lc.getByTestId('lead-bank')
  await expect(bank.getByTestId('bank-none')).toBeVisible()
  await bank.getByLabel(/^Account holder/).fill('Seedling Ltd')
  await bank.getByRole('button', { name: 'Give the account' }).click()
  await expect(bank.getByRole('alert')).toBeVisible()
  await bank.getByLabel(/^Account holder/).fill('Someone Else Ltd')
  await bank.getByLabel(/^Sort code/).fill('10-20-30')
  await bank.getByLabel(/^Account number/).fill('11112222')
  await bank.getByRole('button', { name: 'Give the account' }).click()
  await expect(bank.getByRole('alert')).toContainText("The account must be in the company's own name.")
  await bank.getByLabel(/^Account holder/).fill('Seedling Ltd')
  await bank.getByRole('button', { name: 'Give the account' }).click()
  await expect(bank.getByTestId('bank-status')).toHaveText("Waiting for a reviewer's check")
  await expect(bank.getByTestId('bank-current')).toContainText('Sort code: 10-20-30, Account number: 11112222')

  // the reviewer checks it, saying how; then the signing stage ends and the payout stage takes a tracking reference
  await r.reload()
  const rb = rc.getByTestId('review-bank')
  await expect(rb.getByRole('button', { name: 'The account is checked' })).toBeDisabled()
  await rb.getByLabel(/^How you checked it/).fill('Called the company on the number in its filed accounts.')
  await rb.getByRole('button', { name: 'The account is checked' }).click()
  await expect(rb.getByTestId('bank-status')).toHaveText('Checked')
  await expect(rb.getByRole('button', { name: 'The account is checked' })).toHaveCount(0)
  await expect(rb).toContainText('How it was checked: Called the company on the number in its filed accounts.')
  await stage('signing', rc).getByRole('button', { name: /^Mark/ }).click()
  await expect(stage('payout', rc).getByTestId('task-status')).toHaveText('Now')
  await stage('payout', rc)
    .getByLabel(/^Where the payout can be followed/)
    .fill('Bank transfer ref SEED-001')
  await stage('payout', rc).getByRole('button', { name: 'Save the tracking' }).click()
  await expect(stage('payout', rc).getByTestId('task-tracking')).toHaveText('Payout tracking: Bank transfer ref SEED-001')
  await readableInBothThemes(r, 'reviewer, closing tasks')
  await p.reload()
  await expect(stage('payout').getByTestId('task-tracking')).toHaveText('Payout tracking: Bank transfer ref SEED-001')
  await expect(bank.getByTestId('bank-status')).toHaveText('Checked')

  // a new account replaces the checked one and waits for a check again; the reviewer refuses it and the lead is told to give it again
  await bank.getByLabel(/^Account holder/).fill('Seedling Ltd')
  await bank.getByLabel(/^IBAN/).fill('GB33BUKB20201555555555')
  await bank.getByRole('button', { name: 'Give a new account' }).click()
  await expect(bank.getByTestId('bank-status')).toHaveText("Waiting for a reviewer's check")
  await r.reload()
  await expect(rb.getByTestId('bank-status')).toHaveText("Waiting for a reviewer's check")
  await rb.getByLabel(/^How you checked it/).fill('The company does not recognise this account.')
  await rb.getByRole('button', { name: 'Do not accept it' }).click()
  await expect(rb.getByTestId('bank-none')).toBeVisible()
  await p.reload()
  await expect(bank.getByTestId('bank-none')).toBeVisible()
  await expect(bank.getByRole('button', { name: 'Give the account' })).toBeVisible()
  await p.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(p, 'lead, closing tasks and bank account, 375px')
  await noSideScroll(p)
  await p.setViewportSize({ width: 1280, height: 800 })

  // back to live: a reason is needed; the lead sees the deal live and the task list gone
  const back = rc.getByTestId('return-to-live')
  await back.getByText('Send the deal back to live').click()
  await expect(back.getByRole('button', { name: 'Send it back to live' })).toBeDisabled()
  await back.getByLabel(/^Reason/).fill('The company asked for one more week to sign.')
  await back.getByRole('button', { name: 'Send it back to live' }).click()
  await expect(rc.getByTestId('review-closing-said')).toHaveText('The deal is live again.')
  await expect(r.getByTestId('review-state')).toHaveText('Live')
  await p.reload()
  await expect(p.getByTestId('deal-state')).toHaveText('Live')
  await expect(lc.getByTestId('tasks')).toHaveCount(0)
  await expect(lc.getByTestId('lead-bank-form')).toBeVisible()
})

test("TC-CLS-04 / TC-CLS-05 on screen: a reviewer exports the allocation and reads Goten's result back; the lead checks and confirms the final amounts; the investor sees theirs at once; a reversal ends the confirmation; the refunds it leaves go as one batch with a second person", async ({
  browser,
}) => {
  test.setTimeout(240_000)
  const { lead, reviewer, dealId } = await liveDeal(browser)
  await sql("UPDATE investee_company SET verified_at = now(), verified_until = '2029-01-01' WHERE id IN (SELECT company_id FROM investee WHERE deal_id = $1)", [
    dealId,
  ])
  await sql("UPDATE investee SET status = 'approved' WHERE deal_id = $1", [dealId])
  await approveKyc(lead.email)
  await passControllers(dealId)
  const fiona = await committedAndSigned(browser, lead, 'fiona', 'Fiona Full')
  const pat = await committedAndSigned(browser, lead, 'pat', 'Pat Part')
  const due = async (email: string) =>
    BigInt(
      (
        await sql<{ due: string }>('SELECT p.cash_due_minor::text AS due FROM participation p JOIN user_account u ON u.id = p.user_id WHERE u.email = $1', [
          email,
        ])
      )[0]!.due,
    )
  const pounds = (m: bigint) => `${m / 100n}.${String(m % 100n).padStart(2, '0')}`
  const gbp = (m: bigint | string) => money(BigInt(m), 'GBP')
  const r = reviewer.page
  await r.goto(`/review/${dealId}`)
  const receipts = (name: string) => r.getByTestId('receipts').locator(':scope > ul > li').filter({ hasText: name })
  const pay = async (name: string, minor: bigint, held: bigint) => {
    const row = receipts(name)
    await row.getByLabel(/^Amount/).fill(pounds(minor))
    await row.getByLabel(/^Payer name/).fill(name)
    await row.getByLabel(/^Payer account/).fill('12345678')
    await row.getByRole('button', { name: 'Record money received' }).click()
    await expect(row).toContainText(`held ${gbp(held)}`)
  }
  const fionaDue = await due(fiona.email)
  const patDue = await due(pat.email)
  // Fiona sends £50 more than she owes: the confirmation leaves it to refund
  await pay('Fiona Full', fionaDue + 5000n, fionaDue + 5000n)
  await pay('Pat Part', patDue, patDue)

  // closing asked for and started; nobody needs a decision
  const p = lead.page
  await p.reload()
  const closing = p.getByTestId('deal-life').getByTestId('closing')
  await closing.getByRole('checkbox', { name: /I want to close/ }).check()
  await closing.getByRole('button', { name: 'Ask to close' }).click()
  await expect(closing.getByTestId('closing-asked')).toBeVisible()
  await r.reload()
  const rc = r.getByTestId('review-closing')
  await rc.getByRole('button', { name: 'Start closing' }).click()
  await expect(rc.getByTestId('review-closing-said')).toHaveText('Closing has started.')
  const lc = p.getByTestId('lead-closing')
  const fa = lc.getByTestId('final-amounts')
  const stage = (s: string, where = lc) => where.getByTestId('task').and(where.locator(`[data-stage="${s}"]`))
  await p.reload()
  await expect(fa.getByTestId('final-none')).toHaveText('No result from Goten has been taken yet: a reviewer exports the allocation and imports the result.')
  await expect(fa.getByRole('button', { name: 'Confirm the final amounts' })).toHaveCount(0)

  // Pat's money bounces: the export names her once, with the way out (not again as "still needs a closing decision")
  const ho = rc.getByTestId('review-handoff')
  await r.getByLabel('Reason for a reversal or an identity decision').fill('Bounced')
  await receipts('Pat Part').getByRole('button', { name: 'Reverse' }).click()
  await expect(receipts('Pat Part')).toContainText('reversed')
  await ho.getByRole('button', { name: 'Export the allocation' }).click()
  await expect(ho.getByRole('alert')).toContainText('Pat Part can no longer enter the allocation')
  await expect(ho.getByRole('alert')).toContainText('a reviewer sends the deal back to live to decide again')
  await expect(ho.getByRole('alert')).not.toContainText('still needs a closing decision')
  await expect(ho.getByTestId('handoff-file')).toHaveCount(0)
  await pay('Pat Part', patDue, patDue)

  // the export, then a broken file, a blocked result and the real one read back
  const exportNow = async () => {
    await ho.getByRole('button', { name: 'Export the allocation' }).click()
    await expect(ho.getByTestId('handoff-file')).toBeVisible()
    await expect(ho.getByRole('link', { name: 'Save the file' })).toBeVisible()
    return ho.getByTestId('handoff-text').inputValue()
  }
  const readBack = async (text: string) => {
    await ho.getByLabel('Or choose the file').setInputFiles({ name: 'result.json', mimeType: 'application/json', buffer: Buffer.from(text) })
    await expect(ho.getByLabel("Goten's result")).toHaveValue(text)
    await ho.getByRole('button', { name: 'Read the result back' }).click()
  }
  let request = await exportNow()
  expect(JSON.parse(request)).toMatchObject({ format: 'goten.allocation-request/1' })
  await ho.getByLabel("Goten's result").fill('{"a":1,"a":2}')
  await ho.getByRole('button', { name: 'Read the result back' }).click()
  await expect(ho.getByTestId('handoff-problems')).toContainText('The field "a" appears twice in one object')
  await readBack(fakeGoten(request, { blocked: true }))
  await expect(ho.getByTestId('handoff-blocked')).toContainText('below the minimum commitment')
  // TC-IO-08: the chosen file is read byte for byte, so a leading byte-order mark reaches the server and is refused there,
  // and bytes that are not UTF-8 are refused on the page with the way out
  const real = fakeGoten(request)
  await ho.getByLabel('Or choose the file').setInputFiles({ name: 'bom.json', mimeType: 'application/json', buffer: Buffer.from(`\ufeff${real}`) })
  await expect(ho.getByLabel("Goten's result")).toHaveValue(`\ufeff${real}`)
  await ho.getByRole('button', { name: 'Read the result back' }).click()
  await expect(ho.getByTestId('handoff-problems')).toContainText('The file is not valid JSON: Not valid JSON (character 1).')
  await ho
    .getByLabel('Or choose the file')
    .setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')]) })
  await expect(ho.getByRole('alert')).toContainText('This file is not UTF-8 text. Save the result from Goten again and choose that file.')
  await expect(ho.getByLabel("Goten's result")).toHaveValue('')
  await p.reload()
  await expect(fa.getByTestId('final-none')).toBeVisible()
  let result = fakeGoten(request)
  await readBack(result)
  await expect(ho.getByTestId('handoff-taken')).toHaveText('The result is taken. The lead now checks the final amounts and confirms them.')
  await readableInBothThemes(r, 'reviewer, the allocation in Goten')

  // the lead reads each person's final amount, shares and the price, the total and what the company is paid, then confirms
  const goten = (text: string) => JSON.parse(text) as { participants: { invested: string; micro_shares: string }[]; totals: { invested: string; wire: string } }
  const checkProposal = async (text: string) => {
    const g = goten(text)
    await p.reload()
    await expect(fa.getByTestId('final-price')).toHaveText(`Share price: ${priceWords(15_000n, 'GBP')}`)
    await expect(fa.getByTestId('proposal-line')).toHaveCount(2)
    for (const [n, name] of ['Fiona Full', 'Pat Part'].entries()) {
      const line = fa.getByTestId('proposal-line').filter({ hasText: name })
      await expect(line.getByTestId('proposal-figures')).toContainText(
        `Invests ${gbp(g.participants[n]!.invested)} (${sharesWords(BigInt(g.participants[n]!.micro_shares))} shares).`,
      )
    }
    await expect(fa.getByTestId('proposal-total')).toHaveText(`Invested in all: ${gbp(g.totals.invested)}`)
    await expect(fa.getByTestId('proposal-wire')).toHaveText(`To be paid to the company: ${gbp(g.totals.wire)}`)
  }
  await checkProposal(result)
  await p.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(p, 'lead, final amounts, 375px')
  await noSideScroll(p)
  await p.setViewportSize({ width: 1280, height: 800 })
  const confirm = async () => {
    await expect(fa.getByRole('button', { name: 'Confirm the final amounts' })).toBeDisabled()
    await fa.getByLabel('I have checked these amounts').check()
    await fa.getByRole('button', { name: 'Confirm the final amounts' }).click()
    await expect(fa.getByTestId('final-confirmed')).toBeVisible()
  }
  await confirm()
  const g = goten(result)
  await expect(fa.getByTestId('final-line')).toHaveText([
    `Fiona Full${gbp(g.participants[0]!.invested)} · ${sharesWords(BigInt(g.participants[0]!.micro_shares))} shares`,
    `Pat Part${gbp(g.participants[1]!.invested)} · ${sharesWords(BigInt(g.participants[1]!.micro_shares))} shares`,
  ])
  await expect(fa.getByTestId('final-wire')).toHaveText(`To be paid to the company: ${gbp(g.totals.wire)}`)
  // stage ① ends with the confirmation
  await expect(stage('amounts').getByTestId('task-status')).toHaveText('Done')
  await expect(stage('company_papers').getByTestId('task-status')).toHaveText('Now')

  // TC-CLS-05: Fiona's page shows her final amount at once; the price and shares wait for close (R-PAGE-02)
  const f = fiona.page
  await f.reload()
  const rec = f.getByTestId('investment-record')
  await expect(rec.getByTestId('record-invested')).toHaveText(`Your final investment: ${gbp(g.participants[0]!.invested)}`)
  await expect(rec.getByTestId('record-shares')).toHaveCount(0)
  await f.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(f, 'investor, final investment, 375px')
  await noSideScroll(f)
  await f.setViewportSize({ width: 1280, height: 800 })
  // the reviewer cannot export again while it holds
  await ho.getByRole('button', { name: 'Export the allocation' }).click()
  await expect(ho.getByRole('alert')).toContainText('The final amounts are already confirmed')

  // the refunds the confirmation leaves: Fiona's £50, prepared as one batch; approved only once settled, and by someone else
  const ops = await staff(browser, 'reviewer', ['reviewer'])
  await r.goto(`/ops/${dealId}`)
  const rb = r.getByTestId('refund-batches')
  await expect(rb.getByTestId('batch-line')).toHaveCount(1)
  await expect(rb.getByTestId('batch-line')).toContainText('Fiona Full')
  await expect(rb.getByTestId('batch-line')).toContainText(gbp(5000n))
  await rb.getByRole('button', { name: 'Prepare these refunds as one batch' }).click()
  await expect(rb.getByTestId('batch-said')).toHaveText('The batch is prepared. Someone else approves it.')
  await expect(rb.getByTestId('batch-state')).toHaveText('Waiting for a second person')
  await expect(rb.getByRole('button', { name: 'Prepare these refunds as one batch' })).toHaveCount(0)
  await expect(rb.getByRole('button', { name: 'Approve the batch' })).toBeDisabled()
  await expect(rb).toContainText('It can be approved once the deal is settled.')
  // cancelling takes a second click; then it is prepared again
  await rb.getByRole('button', { name: 'Cancel the batch' }).click()
  await expect(rb.getByRole('button', { name: 'Yes, cancel this batch' })).toBeVisible()
  await expect(rb.getByTestId('batch-state')).toHaveText('Waiting for a second person')
  await rb.getByRole('button', { name: 'Yes, cancel this batch' }).click()
  await expect(rb.getByTestId('batch-state')).toHaveText('Cancelled')
  await rb.getByRole('button', { name: 'Prepare these refunds as one batch' }).click()
  await expect(rb.getByTestId('batch')).toHaveCount(2)
  await readableInBothThemes(r, 'operations, refund batch')

  // a reversal after confirming ends the confirmation: the lead is told what changed, Fiona's record goes, the old result is refused
  await r.goto(`/review/${dealId}`)
  await r.getByLabel('Reason for a reversal or an identity decision').fill('Bounced')
  await receipts('Pat Part').getByRole('button', { name: 'Reverse' }).click()
  await expect(receipts('Pat Part')).toContainText(`held ${gbp(0n)}`)
  await p.reload()
  await expect(fa.getByTestId('final-none')).toHaveText(
    'The confirmation made from the latest export no longer holds: a reviewer exports the allocation again and recalculates it in Goten.',
  )
  await expect(fa).toContainText('What changed:')
  await expect(stage('amounts').getByTestId('task-status')).toHaveText('Now')
  await f.reload()
  await expect(f.getByTestId('investment-record')).toHaveCount(0)
  await readBack(result)
  await expect(ho.getByRole('alert')).toContainText('no longer holds')
  // paid again, exported again and confirmed again
  await pay('Pat Part', patDue, patDue)
  request = await exportNow()
  result = fakeGoten(request)
  await readBack(result)
  await expect(ho.getByTestId('handoff-taken')).toBeVisible()
  await checkProposal(result)
  await confirm()

  // the reversal ended the confirmation and the prepared batch with it: the list says why, and the refunds are prepared again
  await r.goto(`/ops/${dealId}`)
  const batches = rb.getByTestId('batch')
  await expect(batches).toHaveCount(2)
  await expect(batches.nth(1).getByTestId('batch-state')).toHaveText('Cancelled')
  await expect(batches.nth(1).getByTestId('batch-ended')).toHaveText(
    'Cancelled when the confirmation it was made on ended. Once the final amounts are confirmed again, prepare the refunds again.',
  )
  await expect(batches.nth(0).getByTestId('batch-ended')).toHaveCount(0)
  await rb.getByRole('button', { name: 'Prepare these refunds as one batch' }).click()
  await expect(batches).toHaveCount(3)

  // settled (the release sheet and payout are the next chunk's screens): the preparer cannot approve, a second reviewer does
  await sql("UPDATE deal SET state = 'settled' WHERE id = $1", [dealId])
  await r.goto(`/ops/${dealId}`)
  const open = rb.getByTestId('batch').filter({ has: r.getByTestId('batch-state').filter({ hasText: 'Waiting for a second person' }) })
  await open.getByRole('button', { name: 'Approve the batch' }).click()
  await expect(rb.getByRole('alert')).toBeVisible()
  await expect(open.getByTestId('batch-state')).toHaveText('Waiting for a second person')
  const o = ops.page
  // R-OPS-06: on the refunds list, a refund in the waiting batch offers no approval or cancelling of its own
  await o.goto('/ops/money')
  const inBatch = o
    .getByTestId('refunds')
    .getByTestId('money-row')
    .filter({ hasText: 'Fiona Full' })
    .getByTestId('refund')
    .filter({ hasText: 'Part of a refund batch' })
  await expect(inBatch).toHaveCount(1)
  await expect(inBatch.getByRole('button', { name: 'Approve the refund' })).toHaveCount(0)
  await expect(inBatch.getByRole('button', { name: 'Cancel the refund' })).toHaveCount(0)
  await o.goto(`/ops/${dealId}`)
  const ob = o.getByTestId('refund-batches')
  const second = ob.getByTestId('batch').filter({ has: o.getByTestId('batch-state').filter({ hasText: 'Waiting for a second person' }) })
  await second.getByRole('button', { name: 'Approve the batch' }).click()
  await expect(ob.getByTestId('batch-said')).toHaveText('The batch is approved.')
  const approved = ob.getByTestId('batch').filter({ has: o.getByTestId('batch-state').filter({ hasText: 'Approved' }) })
  await expect(approved.getByTestId('batch-refund')).toContainText('Approved, to send')
  await approved.getByRole('button', { name: 'Make the file for the bank' }).click()
  const csv = await approved.getByTestId('batch-csv').inputValue()
  const ref = (
    await sql<{ reference: string }>('SELECT p.reference FROM participation p JOIN user_account u ON u.id = p.user_id WHERE u.email = $1', [fiona.email])
  )[0]!.reference
  expect(csv).toContain(`12345678,50.00,GBP,${ref}`)
  await expect(approved.getByRole('link', { name: 'Save the file' })).toBeVisible()
  await o.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(o, 'operations, refund batch approved, 375px')
  await noSideScroll(o)
  // Codex r2 M2: every refund in it is marked sent in another tab; asking for the file again is refused and the old one is gone
  const csrf = ((await (await o.request.get('/api/session')).json()) as { csrf: string }).csrf
  const inIt = await sql<{ id: string }>(
    "SELECT r.id FROM refund_payment r JOIN refund_batch b ON b.id = r.batch_id WHERE b.deal_id = $1 AND b.state = 'approved' AND r.state = 'approved'",
    [dealId],
  )
  expect(inIt.length).toBeGreaterThan(0)
  // Codex r3 R7: a request made before they were marked sent answers last; its old file is not shown next to the refusal
  let fetched!: () => void
  const gotOld = new Promise<void>((f) => (fetched = f))
  let release!: () => void
  const held = new Promise<void>((f) => (release = f))
  let answered!: () => void
  const late = new Promise<void>((f) => (answered = f))
  // Codex r4 S10: the page marks when it has read the first bank-file reply and the steps after it have run (its own handler,
  // then a render): the check below waits for that, not for a time
  await o.evaluate(() => {
    const w = window as unknown as { lateRead?: boolean; plainFetch?: typeof fetch }
    const plain = (w.plainFetch = window.fetch)
    let seen = 0
    window.fetch = async (...a: Parameters<typeof fetch>) => {
      // Codex r5 T9: numbered when sent, so the first request is the held one even though its reply comes last
      const n = String(a[0] instanceof Request ? a[0].url : a[0]).endsWith('/bank-file') ? seen++ : -1
      const res = await plain(...a)
      if (n === 0) {
        const json = res.json.bind(res)
        res.json = () => json().finally(() => setTimeout(() => requestAnimationFrame(() => setTimeout(() => (w.lateRead = true)))))
      }
      return res
    }
  })
  let first = true
  await o.route('**/bank-file', async (route) => {
    if (!first) return route.continue()
    first = false
    const reply = await route.fetch()
    fetched()
    await held
    await route.fulfill({ response: reply })
    answered()
  })
  await approved.getByRole('button', { name: 'Make the file for the bank' }).click()
  await gotOld
  for (const { id } of inIt) expect((await o.request.post(`/api/review/refunds/${id}/sent`, { headers: { 'x-csrf-token': csrf } })).ok()).toBe(true)
  await approved.getByRole('button', { name: 'Make the file for the bank' }).click()
  await expect(ob.getByRole('alert')).toContainText('Nothing in this batch is left to pay')
  release()
  await late
  // the page has read the old reply and done what it does with it
  await o.waitForFunction(() => (window as unknown as { lateRead?: boolean }).lateRead === true)
  await o.evaluate(() => {
    const w = window as unknown as { plainFetch?: typeof fetch }
    window.fetch = w.plainFetch!
  })
  await expect(ob.getByRole('alert')).toContainText('Nothing in this batch is left to pay')
  await expect(ob.getByTestId('batch-bank-file')).toHaveCount(0)
  await expect(ob.getByRole('link', { name: 'Save the file' })).toHaveCount(0)
  await o.unroute('**/bank-file')
})

const pounds = (m: bigint) => `${m / 100n}.${String(m % 100n).padStart(2, '0')}`
const gbp = (m: bigint | string) => money(BigInt(m), 'GBP')

/**
 * A deal at the payout stage, through the screens: Fiona and Pat paid in full, closing started, the final amounts confirmed
 * from Goten's result, the company's account checked and stages ② ③ ended. Returns what the payout tests need.
 */
/** A reviewer records money received from someone, as a bank line would show it. */
async function recordReceipt(r: Page, name: string, minor: bigint) {
  const row = r.getByTestId('receipts').locator(':scope > ul > li').filter({ hasText: name })
  await row.getByLabel(/^Amount/).fill(pounds(minor))
  await row.getByLabel(/^Payer name/).fill(name)
  await row.getByLabel(/^Payer account/).fill('12345678')
  await row.getByRole('button', { name: 'Record money received' }).click()
  await expect(row).toContainText(`held ${gbp(minor)}`)
}

const dueOf = async (email: string) =>
  BigInt(
    (
      await sql<{ due: string }>('SELECT p.cash_due_minor::text AS due FROM participation p JOIN user_account u ON u.id = p.user_id WHERE u.email = $1', [
        email,
      ])
    )[0]!.due,
  )

/** A live deal whose company, lead and controllers are checked, ready for investors. */
async function checkedDeal(
  browser: Browser,
  instrument?: 'equity' | 'cln' | 'fund_units',
  terms: { allocation?: string; minimum?: string; price?: string } = {},
) {
  const at = await liveDeal(browser, { instrument, ...terms })
  await sql("UPDATE investee_company SET verified_at = now(), verified_until = '2029-01-01' WHERE id IN (SELECT company_id FROM investee WHERE deal_id = $1)", [
    at.dealId,
  ])
  await sql("UPDATE investee SET status = 'approved' WHERE deal_id = $1", [at.dealId])
  await approveKyc(at.lead.email)
  await passControllers(at.dealId)
  return at
}

/** The lead gives the company's account, a reviewer checks it and ends stages ② and ③: the closing reaches the payout. */
async function toPayout(p: Page, r: Page, rc: Locator) {
  await p.reload()
  const bank = p.getByTestId('lead-closing').getByTestId('lead-bank')
  await bank.getByLabel(/^Account holder/).fill('Seedling Ltd')
  await bank.getByLabel(/^Sort code/).fill('10-20-30')
  await bank.getByLabel(/^Account number/).fill('11112222')
  await bank.getByRole('button', { name: 'Give the account' }).click()
  await expect(bank.getByTestId('bank-status')).toHaveText("Waiting for a reviewer's check")
  await r.reload()
  const rb = rc.getByTestId('review-bank')
  await rb.getByLabel(/^How you checked it/).fill('Called the company on the number in its filed accounts.')
  await rb.getByRole('button', { name: 'The account is checked' }).click()
  await expect(rb.getByTestId('bank-status')).toHaveText('Checked')
  const sheet = rc.getByTestId('release-sheet')
  await expect(sheet.getByTestId('sheet-prepare-refusal')).toHaveText('A release sheet is made once the closing reaches the payout stage.')
  for (const s of ['company_papers', 'signing']) {
    const t = rc.getByTestId('task').and(rc.locator(`[data-stage="${s}"]`))
    await t.getByRole('button', { name: /^Mark/ }).click()
    await expect(t.getByTestId('task-status')).toHaveText('Done')
  }
  return sheet
}

async function atPayoutStage(browser: Browser) {
  const { lead, reviewer, dealId } = await checkedDeal(browser)
  const fiona = await committedAndSigned(browser, lead, 'fiona', 'Fiona Full')
  const pat = await committedAndSigned(browser, lead, 'pat', 'Pat Part')
  const r = reviewer.page
  await r.goto(`/review/${dealId}`)
  await recordReceipt(r, 'Fiona Full', await dueOf(fiona.email))
  await recordReceipt(r, 'Pat Part', await dueOf(pat.email))
  const p = lead.page
  await p.reload()
  const closing = p.getByTestId('deal-life').getByTestId('closing')
  await closing.getByRole('checkbox', { name: /I want to close/ }).check()
  await closing.getByRole('button', { name: 'Ask to close' }).click()
  await expect(closing.getByTestId('closing-asked')).toBeVisible()
  await r.reload()
  const rc = r.getByTestId('review-closing')
  await rc.getByRole('button', { name: 'Start closing' }).click()
  await expect(rc.getByTestId('review-closing-said')).toHaveText('Closing has started.')
  // the final amounts, from Goten's result
  const { wire } = await confirmFinal(r, p)
  // the company's account, given by the lead and checked by the reviewer; then ② and ③
  const sheet = await toPayout(p, r, rc)
  return { lead, reviewer, dealId, fiona, pat, r, rc, sheet, wire }
}

/** Export, read Goten's stand-in result back, and the lead confirms; returns what the company is to be paid. */
async function confirmFinal(r: Page, p: Page, check: (fa: Locator) => Promise<void> = async () => undefined) {
  const ho = r.getByTestId('review-handoff')
  await ho.getByRole('button', { name: 'Export the allocation' }).click()
  await expect(ho.getByTestId('handoff-file')).toBeVisible()
  const result = fakeGoten(await ho.getByTestId('handoff-text').inputValue())
  await ho.getByLabel("Goten's result").fill(result)
  await ho.getByRole('button', { name: 'Read the result back' }).click()
  await expect(ho.getByTestId('handoff-taken')).toBeVisible()
  await p.reload()
  const fa = p.getByTestId('lead-closing').getByTestId('final-amounts')
  await check(fa)
  await fa.getByLabel('I have checked these amounts').check()
  await fa.getByRole('button', { name: 'Confirm the final amounts' }).click()
  await expect(fa.getByTestId('final-confirmed')).toBeVisible()
  return { wire: BigInt((JSON.parse(result) as { totals: { wire: string } }).totals.wire) }
}

const outbox = async (email: string, subject: string) =>
  (await sql('SELECT 1 FROM sandbox_outbox WHERE lower(to_address) = lower($1) AND subject = $2', [email, subject])).length
/** An investor action's mail: its subject starts with the fixed words. */
const outboxStarting = async (email: string, start: string) =>
  (await sql('SELECT 1 FROM sandbox_outbox WHERE lower(to_address) = lower($1) AND starts_with(subject, $2)', [email, start])).length

test('TC-CLS-08 / TC-CLS-09 on screen: one reviewer prepares the release sheet and another approves it; a payout of a different amount is recorded as one to sort out; its recorder cannot end it; the money coming back voids the sheet; the release goes again and the right payout settles the deal', async ({
  browser,
}) => {
  test.setTimeout(360_000)
  const { lead, reviewer, dealId, r, rc, sheet, wire } = await atPayoutStage(browser)
  const second = await staff(browser, 'second', ['reviewer'])
  const s = second.page

  // the system's sheet: who is paid, into which checked account, how much, on which confirmation
  await expect(sheet.getByTestId('sheet-payee')).toHaveText('Seedling Ltd')
  await expect(sheet.getByTestId('sheet-account')).toHaveText('Sort code: 10-20-30, Account number: 11112222 (version 1, as checked)')
  await expect(sheet.getByTestId('sheet-amount')).toHaveText(gbp(wire))
  await expect(sheet.getByTestId('sheet-confirmed')).toContainText('Confirmed by the lead on')
  await expect(sheet.getByTestId('sheet-hash')).toHaveText(/^sha256:[0-9a-f]{64}$/)
  await expect(sheet.getByTestId('sheet-unpaired')).toHaveText('2')
  await sheet.getByRole('button', { name: 'Prepare the release sheet' }).click()
  await expect(sheet.getByTestId('sheet-said')).toHaveText('The release sheet is prepared. Someone else approves it.')
  await expect(sheet.getByTestId('sheet-status')).toHaveText('Waiting for a second person')
  // the preparer is told why not instead of a button
  await expect(sheet.getByTestId('sheet-approve-refusal')).toHaveText('Someone other than the person who prepared the release sheet must approve it.')
  await expect(sheet.getByRole('button', { name: 'Approve the release sheet' })).toHaveCount(0)
  await readableInBothThemes(r, 'reviewer, release sheet prepared')
  // the task list is slow, then does not load: no sheet to approve while it is awaited, and there is one once it has failed. Approving
  // reads the list again; it loads this time and the sheet is built again, which still says what was done
  const list = `**/api/review/deals/${dealId}/closing-tasks`
  let failList = () => {}
  const held = new Promise<void>((go) => (failList = go))
  await s.route(list, async (route) => {
    await held
    await route.abort()
  })
  await s.goto(`/review/${dealId}`)
  const ss = s.getByTestId('release-sheet')
  const sc = s.getByTestId('review-closing')
  await expect(sc).toBeVisible()
  await s.waitForTimeout(1_000)
  await expect(ss).toHaveCount(0)
  failList()
  const approve = ss.getByRole('button', { name: 'Approve the release sheet' })
  await expect(approve).toBeVisible()
  await s.unroute(list)
  await approve.click()
  await expect(sc.getByRole('heading', { name: 'Closing tasks' })).toBeVisible()
  await expect(ss.getByTestId('sheet-status')).toHaveText('Approved: the company can be paid')
  await expect(ss.getByTestId('sheet-said')).toHaveText('The release sheet is approved.')
  await expect(ss.getByRole('button')).toHaveCount(0) // approved, still closing: not offered again
  expect(await outbox(reviewer.email, 'A release sheet you prepared is approved')).toBe(1)

  // £1 more goes out than the sheet says: recorded, as one to sort out, and the deal stays closing
  const pay = r.getByTestId('payouts')
  const record = async (page: Page, minor: bigint, evidence: string) => {
    const f = page.getByTestId('record-payout')
    await f.getByLabel(/^Amount/).fill(pounds(minor))
    await f.getByLabel(/^How you know it went/).fill(evidence)
    await f.getByRole('button', { name: 'Record the payout' }).click()
  }
  await r.reload()
  await record(r, wire + 100n, 'Statement line SEED-PAY-1')
  await expect(pay.getByTestId('payouts-said')).toHaveText(
    'The payout is recorded as one to sort out. Someone else accepts it or records the money coming back.',
  )
  await expect(pay.getByTestId('payout')).toHaveCount(1)
  await expect(pay.getByTestId('payout-status')).toHaveText('To sort out')
  await expect(pay.getByTestId('payout-reasons')).toHaveText('The amount differs from the release sheet.')
  await expect(pay.getByTestId('payout')).toContainText('on the approved release sheet')
  await expect(r.getByTestId('review-state')).toHaveText('Closing')
  await expect(sheet.getByTestId('sheet-status')).toHaveText('Approved: the company can be paid')
  // whoever recorded it cannot end it
  const ex = pay.getByTestId('payout-exception')
  await ex.getByLabel('Your reason').fill('It is close enough')
  await ex.getByRole('button', { name: 'Accept the payout' }).click()
  await expect(ex.getByRole('alert')).toHaveText('Someone other than the person who recorded the payout must decide.')
  await expect(pay.getByTestId('payout-status')).toHaveText('To sort out')
  await r.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(r, 'reviewer, payout to sort out, 375px')
  await noSideScroll(r)
  await r.setViewportSize({ width: 1280, height: 800 })

  // the second reviewer records the money coming back: the sheet is voided with an urgent mail, the release goes again
  await s.reload()
  const sx = s.getByTestId('payout-exception')
  await sx.getByLabel('Your reason').fill('The company sent the whole payment back')
  // Codex r1 #11: what is still out, and the amount field starts with all of it
  await expect(sx.getByTestId('payout-still-out')).toContainText('Still with the company:')
  await sx.getByText('The money came back', { exact: true }).click()
  await expect(sx.getByLabel('Amount that came back')).not.toHaveValue('')
  await expect(sx.getByRole('button', { name: 'Record that the money came back' })).toBeDisabled()
  await sx.getByLabel(/^How you know/).fill('Statement line SEED-BACK-1')
  await sx.getByRole('button', { name: 'Record that the money came back' }).click()
  const sp = s.getByTestId('payouts')
  await expect(sp.getByTestId('payouts-said')).toHaveText('The money is recorded as come back. The release goes again with a new sheet.')
  await expect(sp.getByTestId('payout-status')).toHaveText('Money came back')
  await expect(sp.getByTestId('payout-returns')).toContainText('The company sent the whole payment back (Statement line SEED-BACK-1)')
  await expect(sp.getByTestId('payout-resolution')).toHaveText('Came back: The company sent the whole payment back')
  await expect(sp.getByTestId('payout-exception')).toHaveCount(0)
  await expect(ss.getByRole('button', { name: 'Prepare the release sheet' })).toBeVisible()
  for (const who of [reviewer.email, second.email]) expect(await outbox(who, 'Urgent: do not pay the company on the voided release sheet')).toBe(1)

  // a new sheet, prepared by the second reviewer this time and approved by the first; the right amount settles the deal
  await ss.getByRole('button', { name: 'Prepare the release sheet' }).click()
  await expect(ss.getByTestId('sheet-status')).toHaveText('Waiting for a second person')
  await r.reload()
  await sheet.getByRole('button', { name: 'Approve the release sheet' }).click()
  await expect(sheet.getByTestId('sheet-status')).toHaveText('Approved: the company can be paid')
  await record(r, wire, 'Statement line SEED-PAY-2')
  await expect(pay.getByTestId('payouts-said')).toHaveText('The payout is recorded. The deal is settled.')
  await expect(r.getByTestId('review-state')).toHaveText('Company paid')
  await expect(pay.getByTestId('payout')).toHaveCount(2)
  await expect(pay.getByTestId('payout-status').last()).toHaveText('In order')
  await expect(pay.getByTestId('record-payout')).toHaveCount(0)
  // read only once settled: the sheet, and the task list with stage ④ ended
  await sheetReadOnly(r, wire)
  await expect(rc.getByTestId('task').and(rc.locator('[data-stage="payout"]')).getByTestId('task-status')).toHaveText('Done')
  await expect(rc.getByTestId('return-to-live')).toHaveCount(0)
  expect(await outbox(lead.email, 'Your deal is settled')).toBe(1)
  await readableInBothThemes(r, 'reviewer, settled')
  // a sheet nobody approved (its payout was accepted as an exception) is not shown as one
  const url = `**/api/review/deals/${dealId}/release-sheet`
  await r.route(url, async (route) => {
    const got = await route.fetch()
    const body = (await got.json()) as { sheet: object }
    await route.fulfill({ response: got, json: { ...body, sheet: { ...body.sheet, status: 'prepared', approved_at: null } } })
  })
  const answered = r.waitForResponse(url)
  await r.reload()
  await answered
  await expect(rc.getByRole('heading', { name: 'Closing tasks' })).toBeVisible()
  await expect(sheet).toHaveCount(0)
  await r.unroute(url)
})

test('TC-CLS-08 / TC-CLS-09 on screen: cancelling with an open release sheet needs the word that no money went out; a payout recorded after the cancellation brings the deal back to closing; a second reviewer brings one person back; the payout is accepted only on final amounts confirmed again', async ({
  browser,
}) => {
  test.setTimeout(420_000)
  const { lead, reviewer, dealId, fiona, pat, r, sheet } = await atPayoutStage(browser)
  const second = await staff(browser, 'second', ['reviewer'])
  const s = second.page
  await sheet.getByRole('button', { name: 'Prepare the release sheet' }).click()
  await expect(sheet.getByTestId('sheet-status')).toHaveText('Waiting for a second person')

  // the lead asks to cancel; a reviewer must say how they know nothing was paid while the sheet is open
  const p = lead.page
  await p.reload()
  const cd = p.getByTestId('cancel-deal')
  await cd.getByRole('button', { name: 'Ask to cancel the deal' }).click()
  await cd.getByRole('button', { name: 'Send the request to cancel' }).click()
  await expect(cd.getByTestId('cancel-asked')).toBeVisible()
  await s.goto(`/ops/${dealId}`)
  const req = s.getByTestId('cancel-request')
  await req.getByRole('button', { name: 'Confirm the cancellation' }).click()
  await expect(req.getByRole('alert')).toHaveText('A release sheet is open: write down that the money was not sent.')
  await req.getByLabel(/^Only if a release sheet is open/).fill('The bank portal shows no payment to the company.')
  await req.getByRole('button', { name: 'Confirm the cancellation' }).click()
  await expect(s.getByTestId('cancel-request')).toHaveCount(0)
  await r.reload()
  await expect(r.getByTestId('review-state')).toHaveText('Cancelled')
  expect(await outbox(reviewer.email, 'A release sheet you prepared was voided')).toBe(1)

  // the money had gone out after all: recorded on the cancelled deal, which is closing again with the payout to sort out
  const pay = r.getByTestId('payouts')
  const f = pay.getByTestId('record-payout')
  await f.getByLabel(/^Amount/).fill('1000.00')
  await f.getByLabel(/^How you know it went/).fill('Statement line SEED-LATE-1')
  await f.getByRole('button', { name: 'Record the payout' }).click()
  await expect(pay.getByTestId('payouts-said')).toHaveText(
    'The payout is recorded as one to sort out. Someone else accepts it or records the money coming back.',
  )
  await expect(r.getByTestId('review-state')).toHaveText('Closing')
  await expect(pay.getByTestId('payout-reasons')).toContainText('The deal was not closing when the money went out.')
  await expect(pay.getByTestId('payout-reasons')).toContainText('There is no approved release sheet.')
  await expect(pay.getByTestId('payout')).toContainText('while the deal was cancelled, with no approved release sheet.')

  // the recorder cannot bring anyone back; the second reviewer brings Fiona back and leaves Pat refunded
  const restore = pay.getByTestId('restore')
  await expect(restore.getByTestId('restore-person')).toHaveCount(2)
  await restore.getByLabel('Reason for bringing someone back').fill('Fiona still wants her shares')
  await restore.getByTestId('restore-person').filter({ hasText: 'Fiona Full' }).getByRole('button', { name: 'Bring Fiona Full back' }).click()
  await expect(restore.getByRole('alert')).toHaveText('Someone other than the person who recorded the payout must decide.')
  await s.goto(`/review/${dealId}`)
  const sr = s.getByTestId('payouts').getByTestId('restore')
  await expect(sr.getByRole('button', { name: 'Bring Fiona Full back' })).toBeDisabled()
  await sr.getByLabel('Reason for bringing someone back').fill('Fiona still wants her shares')
  await sr.getByRole('button', { name: 'Bring Fiona Full back' }).click()
  await expect(s.getByTestId('payouts-said')).toHaveText(
    'Fiona Full is back in the deal. The lead makes a closing decision for them if they have not paid in full.',
  )
  await expect(sr.getByTestId('restore-person')).toHaveCount(1)
  await expect(sr.getByTestId('restore-person')).toContainText('Pat Part')
  await s.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(s, 'reviewer, bring people back, 375px')
  await noSideScroll(s)
  await s.setViewportSize({ width: 1280, height: 800 })
  const outcome = async (email: string) =>
    (await sql<{ outcome: string }>('SELECT p.outcome FROM participation p JOIN user_account u ON u.id = p.user_id WHERE u.email = $1', [email]))[0]!.outcome
  expect(await outcome(fiona.email)).toBe('active')
  expect(await outcome(pat.email)).toBe('deal_cancelled')

  // accepting waits for final amounts confirmed on today's figures; once confirmed again it settles the deal
  const sx = s.getByTestId('payout-exception')
  await sx.getByLabel('Your reason').fill('The company was paid for Fiona alone')
  await sx.getByRole('button', { name: 'Accept the payout' }).click()
  await expect(sx.getByRole('alert')).toHaveText('Recalculate and confirm the final amounts again first.')
  await s.reload()
  await confirmFinal(s, p)
  await s.reload()
  await sx.getByLabel('Your reason').fill('The company was paid for Fiona alone')
  await sx.getByRole('button', { name: 'Accept the payout' }).click()
  await expect(s.getByTestId('payouts-said')).toHaveText('The payout is accepted. The deal is settled.')
  await expect(s.getByTestId('review-state')).toHaveText('Company paid')
  await expect(s.getByTestId('payout-status')).toHaveText('Accepted')
  await expect(s.getByTestId('payout-resolution')).toHaveText('Accepted: The company was paid for Fiona alone')
  await expect(s.getByTestId('restore')).toHaveCount(0)
  // TC-CLS-08: settled with no approved sheet, so none is shown
  await expect(s.getByTestId('review-closing').getByRole('heading', { name: 'Closing tasks' })).toBeVisible()
  await s.waitForLoadState('networkidle')
  await expect(s.getByTestId('release-sheet')).toHaveCount(0)
})

/** TC-CLS-08: once the company is paid the sheet says what was approved, nothing about the payment, and offers nothing to do. */
async function sheetReadOnly(page: Page, wire: bigint) {
  const sheet = page.getByTestId('release-sheet')
  await expect(sheet.getByTestId('sheet-status')).toHaveText('Approved')
  await expect(sheet.getByTestId('sheet-payee')).toHaveText('Seedling Ltd')
  await expect(sheet.getByTestId('sheet-account')).toHaveText('Sort code: 10-20-30, Account number: 11112222 (version 1, as checked)')
  await expect(sheet.getByTestId('sheet-amount')).toHaveText(gbp(wire))
  await expect(sheet).toContainText(/Prepared on \d{4}-\d\d-\d\d, approved on \d{4}-\d\d-\d\d/)
  await expect(sheet.locator('dt')).toHaveText(['Deal', 'Company', 'Account', 'Amount', 'Final amounts', 'Fingerprint'])
  await expect(sheet.getByRole('button')).toHaveCount(0)
  await expect(sheet.getByTestId('sheet-said')).toHaveCount(0)
  await expect(sheet).not.toContainText(/can be paid|One person prepares it/)
}

test('TC-CLS-08 on screen: the company is paid £1 more than approved and a second person accepts it; the settled deal shows the approved amount on the release sheet and the paid one on the payout record', async ({
  browser,
}) => {
  test.setTimeout(240_000)
  const { r, sheet, dealId, wire } = await atPayoutStage(browser)
  const s = (await staff(browser, 'second', ['reviewer'])).page
  await sheet.getByRole('button', { name: 'Prepare the release sheet' }).click()
  await expect(sheet.getByTestId('sheet-status')).toHaveText('Waiting for a second person')
  await s.goto(`/review/${dealId}`)
  await s.getByTestId('release-sheet').getByRole('button', { name: 'Approve the release sheet' }).click()
  await expect(s.getByTestId('release-sheet').getByTestId('sheet-status')).toHaveText('Approved: the company can be paid')
  await r.reload()
  const f = r.getByTestId('record-payout')
  await f.getByLabel(/^Amount/).fill(pounds(wire + 100n))
  await f.getByLabel(/^How you know it went/).fill('Statement line SEED-PAY-1')
  await f.getByRole('button', { name: 'Record the payout' }).click()
  await expect(r.getByTestId('payout-status')).toHaveText('To sort out')
  // the first reviewer's page was opened while closing; its release sheet is answered only after the deal is settled
  const url = `**/api/review/deals/${dealId}/release-sheet`
  let answer = () => {}
  const settled = new Promise<void>((go) => (answer = go))
  await r.route(url, async (route) => {
    await settled
    await route.continue()
  })
  const asked = r.waitForRequest(url)
  await r.reload()
  await asked
  await s.reload()
  const ex = s.getByTestId('payout-exception')
  await ex.getByLabel('Your reason').fill('Rounded up by the bank, agreed with the company')
  await ex.getByRole('button', { name: 'Accept the payout' }).click()
  await expect(s.getByTestId('review-state')).toHaveText('Company paid')
  answer()
  await sheetReadOnly(r, wire)
  await expect(r.getByTestId('review-state')).toHaveText('Closing')
  await s.reload()
  await sheetReadOnly(s, wire)
  await expect(s.getByTestId('payout')).toHaveCount(1)
  await expect(s.getByTestId('payout')).toContainText(gbp(wire + 100n))
  await expect(s.getByTestId('payout-status')).toHaveText('Accepted')
  await expect(s.getByTestId('payout-reasons')).toHaveText('The amount differs from the release sheet.')
})

/** From the payout stage to `settled` through the screens: one reviewer prepares, a second approves, the right payout is recorded. */
async function settledDeal(browser: Browser) {
  const at = await atPayoutStage(browser)
  const second = await staff(browser, 'second', ['reviewer'])
  await at.sheet.getByRole('button', { name: 'Prepare the release sheet' }).click()
  await expect(at.sheet.getByTestId('sheet-status')).toHaveText('Waiting for a second person')
  await second.page.goto(`/review/${at.dealId}`)
  await second.page.getByTestId('release-sheet').getByRole('button', { name: 'Approve the release sheet' }).click()
  await expect(second.page.getByTestId('release-sheet').getByTestId('sheet-status')).toHaveText('Approved: the company can be paid')
  await at.r.reload()
  const f = at.r.getByTestId('record-payout')
  await f.getByLabel(/^Amount/).fill(pounds(at.wire))
  await f.getByLabel(/^How you know it went/).fill('Statement line SEED-PAY-1')
  await f.getByRole('button', { name: 'Record the payout' }).click()
  await expect(at.r.getByTestId('payouts').getByTestId('payouts-said')).toHaveText('The payout is recorded. The deal is settled.')
  return { ...at, second }
}

test('TC-CLS-06 / TC-CLS-10 / TC-ADM-06 / TC-COM-03 / TC-KYC-06 on screen: once settled a reviewer keeps each tax document, sends every certificate, adds the signed agreement and closes the deal; each investor downloads their own files, all at once too, whatever their statement; the lead sees the final figures and writes a company update to the investors only; an admin edits the certificate wording, the two new retention periods and records the end of a holding', async ({
  browser,
}) => {
  test.setTimeout(420_000)
  const { lead, dealId, fiona, pat, r, wire } = await settledDeal(browser)
  await sheetReadOnly(r, wire)
  const ac = r.getByTestId('review-after-close')
  const row = (name: string) => ac.getByTestId('document-row').filter({ hasText: name })
  await expect(ac.getByTestId('document-row')).toHaveCount(2)
  await expect(ac.getByTestId('certificate-placeholder')).toBeVisible()
  await expect(ac.getByTestId('documents-sent')).toHaveText('Not every investor has their certificate yet.')
  await expect(row('Fiona Full').getByTestId('certificate-status')).toHaveText('Certificate not sent yet')
  await expect(ac.getByTestId('agreement-none')).toBeVisible()

  // closing waits for the documents: the server's refusal is shown
  await ac.getByRole('button', { name: 'Close the deal', exact: true }).click()
  await ac.getByRole('button', { name: 'Yes, close the deal' }).click()
  await expect(ac.getByRole('alert')).toHaveText('Send the documents to the investors first.')
  await expect(r.getByTestId('review-state')).toHaveText('Company paid')

  // the tax document slot: not yet, then expected on a day; an empty day cannot be saved
  const ft = row('Fiona Full').getByTestId('tax-slot')
  await expect(ft.getByTestId('tax-status')).toHaveText('Other tax document: Not yet')
  await ft.getByLabel('Kind').selectOption({ label: 'EIS3 certificate' })
  await ft.getByLabel('Expected on a day').check()
  await expect(ft.getByRole('button', { name: 'Save where it is' })).toBeDisabled()
  await ft.getByLabel('Expected on', { exact: true }).fill('2099-03-01')
  await ft.getByRole('button', { name: 'Save where it is' }).click()
  await expect(ac.getByTestId('after-close-said')).toHaveText('Fiona Full: the tax document is saved as expected on 2099-03-01.')
  await expect(ft.getByTestId('tax-status')).toHaveText('EIS3 certificate: expected on 2099-03-01')
  const pt = row('Pat Part').getByTestId('tax-slot')
  await pt.getByRole('button', { name: 'Save where it is' }).click()
  await expect(pt.getByRole('alert')).toHaveText('Nothing to change.')

  // every certificate at once; each investor is mailed
  await ac.getByRole('button', { name: 'Send the documents' }).click()
  await expect(ac.getByTestId('after-close-said')).toHaveText('The documents are sent.')
  await expect(ac.getByTestId('documents-sent')).toHaveText('Every investor has their certificate.')
  await expect(row('Fiona Full').getByTestId('certificate-status')).toContainText('Certificate sent on')
  await expect(ac.getByRole('button', { name: 'Send the documents' })).toHaveCount(0)
  const READY = 'Your investment documents are ready: sign in to download them and keep your own copy'
  for (const who of [fiona, pat]) expect(await outboxStarting(who.email, READY)).toBe(1)

  // the investor's own files: the certificate, the expected tax document, and the reminder to keep a copy
  const f = fiona.page
  await f.goto(`/invest/${dealId}`)
  const mine = f.getByTestId('investment-record').getByTestId('my-investment-documents')
  await expect(mine.getByTestId('keep-a-copy')).toHaveText('Download your documents and keep your own copy: this service is not a permanent store.')
  await expect(mine.getByTestId('my-tax-document')).toHaveText('Tax document: expected on 2099-03-01')
  const href = async (name: string) => (await mine.getByRole('link', { name }).getAttribute('href'))!
  const cert = await f.request.get(await href('Investment certificate'))
  expect(cert.headers()['content-type']).toBe('application/pdf')
  expect((await cert.body()).subarray(0, 5).toString()).toBe('%PDF-')
  await readableInBothThemes(f, 'investor, documents')
  await f.setViewportSize({ width: 375, height: 800 })
  await noSideScroll(f)
  await f.setViewportSize({ width: 1280, height: 800 })

  // the tax document arrives: the file marks it so and mails the investor with fixed words
  const tax = await doc('EIS3 Fiona.pdf')
  await ft.getByLabel(/^Add the file once it arrives/).setInputFiles(tax)
  await expect(ac.getByTestId('after-close-said')).toHaveText('Fiona Full: the tax document has arrived and the investor is told.')
  await expect(ft.getByTestId('tax-status')).toHaveText('EIS3 certificate: Arrived')
  await expect(ft.getByRole('button', { name: 'Save where it is' })).toHaveCount(0)
  expect(await outboxStarting(fiona.email, 'A tax document for one of your investments has arrived: sign in to download it')).toBe(1)
  expect(await outboxStarting(pat.email, 'A tax document for one of your investments has arrived: sign in to download it')).toBe(0)

  // the company's signed agreement
  const agreement = await doc('Signed agreement.pdf')
  await ac.getByLabel(/^Add the signed agreement/).setInputFiles(agreement)
  await expect(ac.getByTestId('after-close-said')).toHaveText('The signed agreement is added. The lead and the investors can download it.')
  await expect(ac.getByTestId('agreement-added')).toContainText('Signed agreement.pdf')
  await r.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(r, 'reviewer, after the payout, 375px')
  await noSideScroll(r)
  await r.setViewportSize({ width: 1280, height: 800 })

  // a lapsed statement changes nothing for the person's own files (canSeeOwnExecutedDocs)
  await sql("UPDATE eligibility_statement SET expires_at = now() - interval '1 day' WHERE user_id = (SELECT id FROM user_account WHERE email = $1)", [
    fiona.email,
  ])
  await f.reload()
  await expect(mine.getByRole('link', { name: 'EIS3 certificate' })).toBeVisible()
  const fionaTax = await href('EIS3 certificate')
  expect((await (await f.request.get(fionaTax)).body()).equals(tax.buffer)).toBe(true)
  expect((await (await f.request.get(await href("The company's signed agreement"))).body()).equals(agreement.buffer)).toBe(true)
  const all = await f.request.get(await href('Download all your documents for this investment'))
  expect(all.headers()['content-type']).toBe('application/zip')
  const zipText = (await all.body()).toString('latin1')
  for (const name of ['deal-sheet.pdf', 'investment-certificate.pdf', 'tax-document.pdf', 'signed-agreement.pdf']) expect(zipText).toContain(name)
  // the portfolio on the home page lists them too
  await f.goto('/')
  const home = f.getByTestId('my-documents')
  await expect(home.getByRole('link', { name: 'Investment certificate' })).toBeVisible()
  await expect(home.getByRole('link', { name: 'Tax document' })).toBeVisible()
  // Pat has no tax document yet, and cannot get Fiona's
  await pat.page.goto(`/invest/${dealId}`)
  const patDocs = pat.page.getByTestId('my-investment-documents')
  await expect(patDocs.getByTestId('my-tax-document')).toHaveText('Tax document: not yet')
  expect(((await (await pat.page.request.get(fionaTax)).json()) as { error: string }).error).toBe('Not found.')

  // the lead's view: each investor's final figures as confirmed (each paid in full), and the agreement
  const p = lead.page
  await p.goto(`/deals/${dealId}`)
  const la = p.getByTestId('lead-after-close')
  await expect(la.getByRole('heading', { name: 'The company is paid' })).toBeVisible()
  const figures = await sql<{ name: string; received: string; invested: string; fees: string }>(
    `SELECT u.name, p.cash_due_minor::text AS received, p.invested_minor::text AS invested,
            ((l->>'own_fee_minor')::bigint + (l->>'platform_fee_share_minor')::bigint)::text AS fees
       FROM participation p JOIN user_account u ON u.id = p.user_id
       JOIN closing_snapshot cs ON cs.deal_id = p.deal_id AND cs.invalidated_at IS NULL
       JOIN LATERAL jsonb_array_elements(cs.allocation->'lines') l ON l->>'participation' = p.id::text
      WHERE p.deal_id = $1 ORDER BY u.name`,
    [dealId],
  )
  expect(figures).toHaveLength(2)
  for (const x of figures) {
    const lr = la.getByTestId('after-close-row').filter({ hasText: x.name })
    await expect(lr.getByTestId('row-received')).toHaveText(gbp(x.received))
    await expect(lr.getByTestId('row-fees')).toHaveText(gbp(x.fees))
    await expect(lr.getByTestId('row-invested')).toHaveText(gbp(x.invested))
  }
  const sum = (k: 'received' | 'invested' | 'fees') => figures.reduce((t, x) => t + BigInt(x[k]), 0n)
  await expect(la.getByTestId('total-received')).toHaveText(gbp(sum('received')))
  await expect(la.getByTestId('total-fees')).toHaveText(gbp(sum('fees')))
  await expect(la.getByTestId('total-invested')).toHaveText(gbp(sum('invested')))
  expect((await (await p.request.get((await la.getByRole('link', { name: /^Signed agreement/ }).getAttribute('href'))!)).body()).equals(agreement.buffer)).toBe(
    true,
  )
  // settled: nothing is written to anyone yet
  await expect(p.getByTestId('deal-mail')).toHaveCount(0)
  await readableInBothThemes(p, 'lead, after the payout')

  // closing the deal: stage ⑤ ends, the lead is told
  await r.reload()
  await ac.getByRole('button', { name: 'Close the deal', exact: true }).click()
  await ac.getByRole('button', { name: 'Yes, close the deal' }).click()
  await expect(r.getByTestId('review-state')).toHaveText('Closed')
  await expect(ac.getByTestId('close-deal')).toHaveCount(0)
  // the open page reads its task list again, before any reload
  await expect(r.getByTestId('task').and(r.locator('[data-stage="documents"]')).getByTestId('task-status')).toHaveText('Done')
  await r.reload()
  await sheetReadOnly(r, wire)
  expect(await outbox(lead.email, 'Your deal is closed')).toBe(1)
  // the tax slot stays open after the close
  await expect(ft.getByLabel(/^Add the right file/)).toBeVisible()

  // a company update goes to the investors only
  await p.reload()
  await expect(la.getByRole('heading', { name: 'The deal is closed' })).toBeVisible()
  const mail = p.getByTestId('deal-mail')
  await expect(mail.getByTestId('company-update-note')).toBeVisible()
  await expect(mail.getByTestId('audience')).toHaveCount(0)
  await mail.getByLabel('Subject').fill('Seedling: first quarter')
  await mail.getByLabel('Message').fill('Revenue grew and the team hired two engineers.')
  await mail.getByRole('button', { name: 'Save the message' }).click()
  await expect(mail.getByRole('status')).toHaveText('Saved. Send it from the list below.')
  const msg = mail.getByTestId('archive-message').filter({ hasText: 'Seedling: first quarter' })
  await expect(msg).toContainText('to the investors (a company update)')
  await msg.getByRole('button', { name: 'Send' }).click()
  await expect(mail.getByTestId('send-result')).toContainText('Sent to 2.')
  await expect(msg.locator('.steps li')).toHaveCount(2)
  const to = await sql<{ email: string; delivery: string }>(
    "SELECT u.email, r.delivery FROM message_recipient r JOIN message m ON m.id = r.message_id JOIN user_account u ON u.id = r.user_id WHERE m.subject = 'Seedling: first quarter' ORDER BY u.name",
  )
  expect(to).toEqual([
    { email: fiona.email, delivery: 'message' },
    { email: pat.email, delivery: 'message' },
  ])
  await readableInBothThemes(p, 'lead, closed, company update')

  // an admin: the certificate wording (a required slot missing is refused), the two new retention periods, the end of a holding
  const admin = await staff(browser, 'admin', ['admin'])
  const a = admin.page
  await a.goto('/')
  const ct = a.getByTestId('certificate-template')
  await expect(ct).toContainText('This is placeholder text.')
  await ct.getByLabel('Certificate text').fill('Certificate for {entity_name}: {invested} invested on {issue_date}.')
  await ct.getByRole('button', { name: 'Save as a new version' }).click()
  await expect(ct.getByRole('alert')).toHaveText('A certificate must name {shares}, {share_price}.')
  await ct.getByLabel('Certificate text').fill('Certificate for {entity_name}: {invested} invested, {shares} shares at {share_price}, issued {issue_date}.')
  await ct.getByRole('button', { name: 'Save as a new version' }).click()
  await expect(ct.getByRole('status')).toHaveText('Saved as version 2. An approver approves it before certificates use it in the real mode.')
  await expect(ct).not.toContainText('This is placeholder text.')
  const keep = a.locator('form').filter({ has: a.getByLabel(/^Days after a deal's list ends/) })
  await expect(keep.getByLabel(/^Days after a deal's list ends/)).toHaveValue('90')
  await expect(keep.getByLabel(/^Months untouched/)).toHaveValue('12')
  await keep.getByLabel(/^Days after a deal's list ends/).fill('120')
  await keep.getByLabel(/^Months untouched/).fill('18')
  await keep.getByRole('button', { name: 'Save' }).click()
  await expect(keep.getByRole('status')).toHaveText('Saved.')
  expect(await sql('SELECT unanswered_days, draft_idle_months FROM retention_config')).toEqual([{ unanswered_days: 120, draft_idle_months: 18 }])
  await a.goto(`/ops/${dealId}`)
  const hold = a.getByTestId('holdings')
  const h = (name: string) => hold.getByTestId('holding').filter({ hasText: name })
  await expect(hold.getByTestId('holding')).toHaveCount(2)
  await expect(h('Pat Part').getByTestId('holding-status')).toHaveText('Still held')
  await h('Pat Part').getByRole('button', { name: 'Record that the holding ended' }).click()
  await h('Pat Part').getByRole('button', { name: 'Yes, the holding has ended' }).click()
  await expect(h('Pat Part').getByTestId('holding-status')).toContainText('Holding ended on')
  await expect(h('Pat Part').getByRole('button')).toHaveCount(0)
  await expect(h('Fiona Full').getByTestId('holding-status')).toHaveText('Still held')
  await a.setViewportSize({ width: 375, height: 800 })
  await readableInBothThemes(a, 'admin, holdings, 375px')
  await noSideScroll(a)
})

// E2E-06 by hand, the same for every instrument (pence). Fiona commits and pays 100,000; Pat commits 80,000, pays 70,000 and the
// lead goes ahead with what arrived. Both links: no fee, so each person's target is what they paid. The platform fee: 2.5% of
// 170,000 = 4,250 (above the 4,000 minimum, below the 20,000 maximum), shared by target: 2,500 and 1,750. Invested: 97,500 and
// 68,250, 165,750 in all; no refunds; the investors pay the fee, so the company is paid 165,750. Equity at £0.015 a share:
// 97,500 / 0.015 = 6,500,000 shares and 68,250 / 0.015 = 4,550,000.
const HAND = {
  fiona: { received: 10_000_000n, fee: 250_000n, invested: 9_750_000n, shares: '6,500,000' },
  pat: { received: 7_000_000n, fee: 175_000n, invested: 6_825_000n, shares: '4,550,000' },
  platformFee: 425_000n,
  invested: 16_575_000n,
  wire: 16_575_000n,
}
const INSTRUMENTS = [
  { code: 'equity', name: 'equity' },
  { code: 'cln', name: 'a convertible loan note' },
  { code: 'fund_units', name: 'fund units' },
] as const

for (const ins of INSTRUMENTS)
  test(`E2E-06 the whole closing for ${ins.name}: export to Goten, read back, the lead's decision, confirm, a release sheet approved by a second person, the payout, the close and each certificate; every amount as worked by hand`, async ({
    browser,
  }) => {
    test.setTimeout(480_000)
    const equity = ins.code === 'equity'
    const { lead, reviewer, dealId } = await checkedDeal(browser, ins.code)
    const fiona = await committedAndSigned(browser, lead, 'fiona', 'Fiona Full', '100,000')
    const pat = await committedAndSigned(browser, lead, 'pat', 'Pat Part', '80,000')
    expect(await dueOf(fiona.email)).toBe(10_000_000n)
    expect(await dueOf(pat.email)).toBe(8_000_000n)
    const r = reviewer.page
    // the reviewer gets to the deal's review page from the operations page, not by typing its address
    await r.goto(`/ops/${dealId}`)
    await r.getByTestId('ops-review-page').getByRole('link', { name: "Open the deal's review page" }).click()
    await expect(r).toHaveURL(new RegExp(`/review/${dealId}$`))
    await recordReceipt(r, 'Fiona Full', HAND.fiona.received)
    await recordReceipt(r, 'Pat Part', HAND.pat.received)

    // the lead asks to close and decides for Pat, who paid part: go ahead with what arrived
    const p = lead.page
    await p.reload()
    const closing = p.getByTestId('deal-life').getByTestId('closing')
    await closing.getByRole('checkbox', { name: /I want to close/ }).check()
    await closing.getByRole('button', { name: 'Ask to close' }).click()
    await expect(closing.getByTestId('closing-asked')).toBeVisible()
    const dec = p.getByTestId('lead-closing').getByTestId('lead-decisions')
    await expect(dec.getByTestId('decisions-open')).toHaveText('Decisions still needed: 1.')
    const patRow = dec.getByTestId('decision-row').filter({ hasText: 'Pat Part' })
    // TC-CLS-01: before Goten runs, what going ahead would give by its rules
    await expect(patRow.getByTestId('decision-expected')).toHaveText(
      `If they go ahead with what arrived, about ${gbp(HAND.pat.received)} goes into the allocation (expected by Goten's rules, before any scale-back).`,
    )
    await patRow.getByRole('button', { name: 'Go ahead with what has arrived' }).click()
    await expect(patRow.getByTestId('decision-now')).toHaveText('Go ahead with what has arrived')
    await expect(dec.getByTestId('decisions-open')).toHaveText('Every decision is made.')
    await r.reload()
    const rc = r.getByTestId('review-closing')
    await rc.getByRole('button', { name: 'Start closing' }).click()
    await expect(rc.getByTestId('review-closing-said')).toHaveText('Closing has started.')

    // export, Goten's result read back, and the lead checks every figure against the hand-worked ones before confirming
    const { wire } = await confirmFinal(r, p, async (fa) => {
      const line = (name: string) => fa.getByTestId('proposal-line').filter({ hasText: name }).getByTestId('proposal-figures')
      for (const [name, h] of [
        ['Fiona Full', HAND.fiona],
        ['Pat Part', HAND.pat],
      ] as const)
        await expect(line(name)).toHaveText(
          `Invests ${gbp(h.invested)}${equity ? ` (${h.shares} shares)` : ''}. Own fee £0.00, share of the platform fee ${gbp(h.fee)}, refund from the allocation £0.00. Refund due in all £0.00.`,
        )
      if (equity) await expect(fa.getByTestId('final-price')).toHaveText('Share price: £0.015')
      else await expect(fa.getByTestId('final-price')).toHaveCount(0)
      await expect(fa.getByTestId('proposal-total')).toHaveText(`Invested in all: ${gbp(HAND.invested)}`)
      await expect(fa).toContainText(`Platform fee: ${gbp(HAND.platformFee)}`)
      await expect(fa.getByTestId('proposal-wire')).toHaveText(`To be paid to the company: ${gbp(HAND.wire)}`)
    })
    expect(wire).toBe(HAND.wire)
    // TC-CLS-01: once Goten's result is in, its own line replaces the expectation
    await p.reload()
    await expect(patRow.getByTestId('decision-goten')).toHaveText(`Goten's result: ${gbp(HAND.pat.received)} goes into the allocation.`)
    await expect(patRow.getByTestId('decision-expected')).toHaveCount(0)
    const fa = p.getByTestId('lead-closing').getByTestId('final-amounts')
    await expect(fa.getByTestId('final-line').filter({ hasText: 'Fiona Full' })).toContainText(
      `${gbp(HAND.fiona.invested)}${equity ? ` · ${HAND.fiona.shares} shares` : ''}`,
    )
    await expect(fa.getByTestId('final-wire')).toHaveText(`To be paid to the company: ${gbp(HAND.wire)}`)
    // the investor sees their own final amount at once; the shares and the price only from the payout on (R-PAGE-02)
    await fiona.page.goto(`/invest/${dealId}`)
    const rec = fiona.page.getByTestId('investment-record')
    await expect(rec.getByTestId('record-invested')).toHaveText(`Your final investment: ${gbp(HAND.fiona.invested)}`)
    await expect(rec.getByTestId('record-shares')).toHaveCount(0)
    await expect(rec).not.toContainText('Share price')

    // the release sheet for the hand-worked amount, approved by a second reviewer; the payout of that amount settles the deal
    const sheet = await toPayout(p, r, rc)
    await expect(sheet.getByTestId('sheet-amount')).toHaveText(gbp(HAND.wire))
    await sheet.getByRole('button', { name: 'Prepare the release sheet' }).click()
    await expect(sheet.getByTestId('sheet-status')).toHaveText('Waiting for a second person')
    const second = await staff(browser, 'second', ['reviewer'])
    // the second reviewer finds the sheet on the to-do list and opens it from there
    await second.page.goto('/ops')
    const wl = second.page.getByTestId('work-list')
    await wl.getByLabel('Kind').selectOption('release_sheet')
    await wl
      .getByTestId('work-item')
      .filter({ has: second.page.locator(`a[href="/ops/${dealId}"]`) })
      .filter({ hasText: 'Release sheet to approve' })
      .getByRole('link', { name: 'Open' })
      .click()
    await expect(second.page).toHaveURL(new RegExp(`/review/${dealId}$`))
    const ss = second.page.getByTestId('release-sheet')
    await ss.getByRole('button', { name: 'Approve the release sheet' }).click()
    await expect(ss.getByTestId('sheet-status')).toHaveText('Approved: the company can be paid')
    await r.reload()
    const f = r.getByTestId('record-payout')
    await f.getByLabel(/^Amount/).fill(pounds(HAND.wire))
    await f.getByLabel(/^How you know it went/).fill('Statement line SEED-PAY-1')
    await f.getByRole('button', { name: 'Record the payout' }).click()
    await expect(r.getByTestId('payouts').getByTestId('payouts-said')).toHaveText('The payout is recorded. The deal is settled.')
    await expect(r.getByTestId('review-state')).toHaveText('Company paid')

    // the documents, then the close
    const ac = r.getByTestId('review-after-close')
    await ac.getByRole('button', { name: 'Send the documents' }).click()
    await expect(ac.getByTestId('documents-sent')).toHaveText('Every investor has their certificate.')
    await ac.getByRole('button', { name: 'Close the deal', exact: true }).click()
    await ac.getByRole('button', { name: 'Yes, close the deal' }).click()
    await expect(r.getByTestId('review-state')).toHaveText('Closed')
    expect(await outbox(lead.email, 'Your deal is closed')).toBe(1)

    // each investor's record and certificate say what they invested, and for equity the shares and the price; nothing else for the others
    for (const [who, name, h] of [
      [fiona, 'Fiona Full', HAND.fiona],
      [pat, 'Pat Part', HAND.pat],
    ] as const) {
      await who.page.goto(`/invest/${dealId}`)
      const rec = who.page.getByTestId('investment-record')
      await expect(rec.getByTestId('record-invested')).toHaveText(`Your final investment: ${gbp(h.invested)}`)
      if (equity) {
        await expect(rec.getByTestId('record-shares')).toHaveText(`${h.shares} shares`)
        await expect(rec).toContainText('Share price: £0.015')
      } else {
        await expect(rec.getByTestId('record-shares')).toHaveCount(0)
        await expect(rec).not.toContainText('Share price')
      }
      const link = who.page.getByTestId('my-investment-documents').getByRole('link', { name: 'Investment certificate' })
      const text = (await pdfText(await (await who.page.request.get((await link.getAttribute('href'))!)).body())).join('\n')
      // the figures, not the labels: an admin may have changed the wording (the TC-ADM-06 test saves a version of its own)
      expect(text).toContain(name)
      expect(text).toContain(gbp(h.invested))
      if (equity) {
        expect(text).toContain(h.shares)
        expect(text).toContain('£0.015')
      } else {
        expect(text).toContain(NOT_EQUITY)
        expect(text).not.toContain('£0.015')
      }
    }

    // the lead's figures after the close, and the record kept
    await p.reload()
    const la = p.getByTestId('lead-after-close')
    for (const [name, h] of [
      ['Fiona Full', HAND.fiona],
      ['Pat Part', HAND.pat],
    ] as const) {
      const lr = la.getByTestId('after-close-row').filter({ hasText: name })
      await expect(lr.getByTestId('row-received')).toHaveText(gbp(h.received))
      await expect(lr.getByTestId('row-fees')).toHaveText(gbp(h.fee))
      await expect(lr.getByTestId('row-invested')).toHaveText(gbp(h.invested))
    }
    await expect(la.getByTestId('total-invested')).toHaveText(gbp(HAND.invested))
    expect(
      await sql(
        'SELECT u.name, p.invested_minor::text AS invested FROM participation p JOIN user_account u ON u.id = p.user_id WHERE p.deal_id = $1 ORDER BY u.name',
        [dealId],
      ),
    ).toEqual([
      { name: 'Fiona Full', invested: String(HAND.fiona.invested) },
      { name: 'Pat Part', invested: String(HAND.pat.invested) },
    ])
  })

// E2E-06 through Goten's own engine (decision K), the same people and figures as the lib round trip (TC-IO-04), worked by hand
// there (pence). Cap 10,000,000, minimum 16,800 per person, £1 a share, platform fee 2.5% with no minimum or maximum, paid by the
// investors. Ann commits 60,000 at 2% on top (pays 61,200), Ben 40,000 at 2% taken from the payment, Cal 20,000 with £250 taken
// from the payment, Dee 17,000 with no fee and pays 15,000; the lead lets Dee go ahead with what arrived, which is under the
// minimum, so Goten leaves Dee out and refunds it all. Ann, Ben and Cal come to more than the cap: Goten scales back to 100,000 of
// targets; Cal's scaled target is under 16,800 but target plus the £250 fee is not (R31), so Cal stays in. The fee: 2,500, shared
// by target. Each line adds back to what was paid: target + own fee + refund.
const K = {
  ann: { received: 6_120_000n, target: 5_044_136n, own: 100_883n, share: 126_103n, invested: 4_918_033n, refund: 974_981n, shares: '49,180.33' },
  ben: { received: 4_000_000n, target: 3_295_502n, own: 67_255n, share: 82_388n, invested: 3_213_114n, refund: 637_243n, shares: '32,131.14' },
  cal: { received: 2_000_000n, target: 1_660_362n, own: 25_000n, share: 41_509n, invested: 1_618_853n, refund: 314_638n, shares: '16,188.53' },
  dee: { received: 1_500_000n, refund: 1_500_000n },
  platformFee: 250_000n,
  invested: 9_750_000n,
  wire: 9_750_000n,
}

test("E2E-06 / TC-IO-04 / TC-CLS-04 through Goten's own engine: four sets of terms, the file saved from the page and Goten's result chosen back; the scale-back, R31's minimum and every figure as worked by hand", async ({
  browser,
}) => {
  test.setTimeout(480_000)
  await sql(
    'INSERT INTO fee_config (id, version, rate_bps, min_minor, max_minor, surcharge_threshold_minor, surcharge_bps, changed_by) SELECT gen_random_uuid(), (SELECT coalesce(max(version), 0) + 1 FROM fee_config), 250, 0, 100000000, 0, 0, (SELECT id FROM user_account ORDER BY created_at LIMIT 1)',
  )
  const { lead, reviewer, dealId } = await checkedDeal(browser, 'equity', { allocation: '100,000', minimum: '16,800', price: '1' })
  const p = lead.page
  const tools = p.getByTestId('live-tools')
  for (const [note, kind, fee, mode] of [
    ['Two on top', 'percent', '2', 'on_top'],
    ['Two taken', 'percent', '2', 'deducted'],
    ['Fixed taken', 'fixed', '250', 'deducted'],
  ] as const) {
    const form = tools.getByTestId('new-link')
    await form.getByLabel('Note (who it is for)').fill(note)
    await form.getByLabel('Carry %').fill('20')
    await form.getByLabel('Cash fee').selectOption(kind)
    await form.getByLabel(kind === 'percent' ? 'Fee %' : 'Fee amount').fill(fee)
    await form.getByLabel('How it is paid').selectOption(mode)
    await form.getByLabel(/^Why these terms differ/).fill('Different terms for the round trip')
    await form.getByRole('button', { name: 'Check the terms' }).click()
    await form.getByRole('button', { name: 'Save these terms' }).click()
    await expect(tools.getByTestId('link-row').filter({ hasText: note })).toBeVisible()
  }
  const ann = await committedAndSigned(browser, lead, 'ann', 'Ann Ontop', '60,000', 'Two on top')
  const ben = await committedAndSigned(browser, lead, 'ben', 'Ben Taken', '40,000', 'Two taken')
  const cal = await committedAndSigned(browser, lead, 'cal', 'Cal Fixed', '20,000', 'Fixed taken')
  const dee = await committedAndSigned(browser, lead, 'dee', 'Dee Part', '17,000')
  expect([await dueOf(ann.email), await dueOf(ben.email), await dueOf(cal.email), await dueOf(dee.email)]).toEqual([
    6_120_000n,
    4_000_000n,
    2_000_000n,
    1_700_000n,
  ])
  const r = reviewer.page
  await r.goto(`/review/${dealId}`)
  for (const [name, h] of [
    ['Ann Ontop', K.ann],
    ['Ben Taken', K.ben],
    ['Cal Fixed', K.cal],
    ['Dee Part', K.dee],
  ] as const)
    await recordReceipt(r, name, h.received)

  // the lead asks to close and lets Dee go ahead with what arrived; a reviewer starts closing
  await p.reload()
  const closing = p.getByTestId('deal-life').getByTestId('closing')
  await closing.getByRole('checkbox', { name: /I want to close/ }).check()
  await closing.getByRole('button', { name: 'Ask to close' }).click()
  await expect(closing.getByTestId('closing-asked')).toBeVisible()
  const dec = p.getByTestId('lead-closing').getByTestId('lead-decisions')
  await expect(dec.getByTestId('decisions-open')).toHaveText('Decisions still needed: 1.')
  await dec.getByTestId('decision-row').filter({ hasText: 'Dee Part' }).getByRole('button', { name: 'Go ahead with what has arrived' }).click()
  await expect(dec.getByTestId('decisions-open')).toHaveText('Every decision is made.')
  await r.reload()
  const rc = r.getByTestId('review-closing')
  await rc.getByRole('button', { name: 'Start closing' }).click()
  await expect(rc.getByTestId('review-closing-said')).toHaveText('Closing has started.')

  // the file saved from the page goes through Goten's own engine; its result file is chosen on the page
  const ho = r.getByTestId('review-handoff')
  await ho.getByRole('button', { name: 'Export the allocation' }).click()
  const [download] = await Promise.all([r.waitForEvent('download'), ho.getByRole('link', { name: 'Save the file' }).click()])
  const request = readFileSync((await download.path())!, 'utf8')
  expect(request).toBe(await ho.getByTestId('handoff-text').inputValue())
  const result = await realGoten(request)
  await ho.getByLabel('Or choose the file').setInputFiles({ name: 'goten-result.json', mimeType: 'application/json', buffer: Buffer.from(result) })
  await expect(ho.getByLabel("Goten's result")).toHaveValue(result)
  await ho.getByRole('button', { name: 'Read the result back' }).click()
  await expect(ho.getByTestId('handoff-taken')).toBeVisible()

  // the lead checks every figure against the hand-worked ones and confirms
  await p.reload()
  const fa = p.getByTestId('lead-closing').getByTestId('final-amounts')
  const line = (name: string) => fa.getByTestId('proposal-line').filter({ hasText: name })
  for (const [name, h] of [
    ['Ann Ontop', K.ann],
    ['Ben Taken', K.ben],
    ['Cal Fixed', K.cal],
  ] as const)
    await expect(line(name).getByTestId('proposal-figures')).toHaveText(
      `Invests ${gbp(h.invested)} (${h.shares} shares). Own fee ${gbp(h.own)}, share of the platform fee ${gbp(h.share)}, refund from the allocation ${gbp(h.refund)}. Refund due in all ${gbp(h.refund)}.`,
    )
  await expect(line('Dee Part').getByTestId('proposal-out')).toHaveText(
    `Not in the allocation: excluded and refunded when you confirm. Refund due in all ${gbp(K.dee.refund)}.`,
  )
  await expect(line('Dee Part').getByTestId('proposal-figures')).toHaveCount(0)
  await expect(fa.getByTestId('final-price')).toHaveText('Share price: £1.00')
  await expect(fa.getByTestId('proposal-total')).toHaveText(`Invested in all: ${gbp(K.invested)}`)
  await expect(fa).toContainText(`Platform fee: ${gbp(K.platformFee)}`)
  await expect(fa.getByTestId('proposal-wire')).toHaveText(`To be paid to the company: ${gbp(K.wire)}`)
  await fa.getByLabel('I have checked these amounts').check()
  await fa.getByRole('button', { name: 'Confirm the final amounts' }).click()
  await expect(fa.getByTestId('final-confirmed')).toBeVisible()
  await expect(fa.getByTestId('final-wire')).toHaveText(`To be paid to the company: ${gbp(K.wire)}`)

  // what each person keeps: Ann, Ben and Cal their final investment, Dee left out by Goten with nothing invested
  await ann.page.goto(`/invest/${dealId}`)
  await expect(ann.page.getByTestId('investment-record').getByTestId('record-invested')).toHaveText(`Your final investment: ${gbp(K.ann.invested)}`)
  expect(
    await sql(
      'SELECT u.name, p.outcome, p.invested_minor::text AS invested FROM participation p JOIN user_account u ON u.id = p.user_id WHERE p.deal_id = $1 ORDER BY u.name',
      [dealId],
    ),
  ).toEqual([
    { name: 'Ann Ontop', outcome: 'active', invested: String(K.ann.invested) },
    { name: 'Ben Taken', outcome: 'active', invested: String(K.ben.invested) },
    { name: 'Cal Fixed', outcome: 'active', invested: String(K.cal.invested) },
    { name: 'Dee Part', outcome: 'excluded_at_close', invested: null },
  ])
})

test('TC-ALO-04 on screen: once the lead asks to close, the waiting list and its Let them in leave the open page at once; taken back, nobody is waiting', async ({
  browser,
}) => {
  test.setTimeout(240_000)
  const { lead, dealId } = await liveDeal(browser, { full: 'stop' })
  await sql("UPDATE investee_company SET verified_at = now(), verified_until = '2029-01-01' WHERE id IN (SELECT company_id FROM investee WHERE deal_id = $1)", [
    dealId,
  ])
  await sql("UPDATE investee SET status = 'approved' WHERE deal_id = $1", [dealId])
  await approveKyc(lead.email)
  await passControllers(dealId)
  await committedAndSigned(browser, lead, 'ann', 'Ann Full', '300,000')
  const bo = await onTheDeal(browser, lead, 'bo', 'Bo Waits')
  const commit = bo.page.getByTestId('commit')
  await commit.getByLabel(/^Amount/).fill('50,000')
  await commit.getByRole('button', { name: 'Show what I would pay' }).click()
  await commit.getByTestId('capacity').getByRole('button', { name: 'Join the waiting list for £50,000.00' }).click()
  await expect(bo.page.getByTestId('waitlist-me')).toContainText('Waiting')

  const p = lead.page
  await p.goto(`/deals/${dealId}`)
  const life = p.getByTestId('deal-life')
  const wl = life.getByTestId('waitlist')
  await expect(wl.getByTestId('waitlist-row').filter({ hasText: 'Bo Waits' }).getByRole('button', { name: 'Let them in' })).toBeVisible()
  const closing = life.getByTestId('closing')
  await closing.getByRole('checkbox', { name: /I want to close/ }).check()
  await closing.getByRole('button', { name: 'Ask to close' }).click()
  await expect(closing.getByTestId('closing-asked')).toBeVisible()
  // the same page, not reloaded: no waiting list and no Let them in
  await expect(wl).toHaveCount(0)
  await expect(p.getByRole('button', { name: 'Let them in' })).toHaveCount(0)
  expect((await sql('SELECT state, end_reason FROM waitlist_entry WHERE deal_id = $1', [dealId])).map((r) => `${r.state} ${r.end_reason}`)).toEqual([
    'ended closing_requested',
  ])

  await p.reload()
  await expect(closing.getByTestId('closing-asked')).toBeVisible()
  await expect(wl).toHaveCount(0)

  // the lead takes the request back: the list is there again on the same page, with nobody waiting
  await closing.getByRole('button', { name: 'Take back the request to close' }).click()
  await expect(p.getByTestId('deal-state')).toHaveText('Live')
  await expect(wl).toContainText('Nobody is waiting.')
  await expect(p.getByRole('button', { name: 'Let them in' })).toHaveCount(0)
})
