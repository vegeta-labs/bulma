# Bulma — SPV Workspace — release notes

Only what is built, tested and in the tagged version is listed. Format: [release notes template](release-notes-template.md).

## v0.4.2 (2026-12-21): A statement runs out on the day the law counts, in UK time

An investor's high net worth or sophisticated investor statement now counts up to the end of the day before the same date a year later, in UK time, as articles 48(2)(a) and 50A(1)(a) of the Financial Promotion Order count it. Before, it ran until the signing moment a year later, in UTC, so it kept working for some hours of the anniversary. Signed on 14 September 2026, it now counts up to the end of 13 September 2027. A statement signed on 29 February runs out at the start of 28 February.

- **Statement end.** A statement runs out at 00:00 UK time on the anniversary of the UK date it was signed on. The 12 months an investor waits after a statement that does not qualify end at the same moment.
- **Signing date.** The date recorded with a signed statement is now the UK date. Before, it was the UTC date, which differs between midnight and 01:00 in summer.
- **Statements already signed.** On upgrade, the end of each stored statement is brought forward to the new end. No end moves later. The date recorded when it was signed stays as it was.
- **Reconfirmation clock.** At the exact moment a statement runs out, or is renewed, the reconfirmation deadline's pause now starts or ends at that moment, as the gates count it.
- **Investor guide.** Says how long a statement counts, with the example above.

### Gates
- A statement stops letting an investor see new deals, commit or sign at 00:00 UK time on its anniversary, up to a day earlier than before. Nothing else changes in who can see or do what.

### Warnings
No change.

### Calculations
No change.

### Other changes
- Upgrading from 0.4.1 runs one migration (`009`), which moves stored statement ends earlier as above. It changes nothing in the settings or the regime packs.
- In the static demo pack, the statement end dates move by some hours. The deals, people, amounts and reference numbers are unchanged.

Checked on 2026-12-21, run locally:
- Unit and real-database tests: 1,554 of 1,554 pass. One test failed once and passed when run again: the test database's clock stepped back by some milliseconds between two writes.
- Browser tests: 56 of 56 pass. Static demo pack tests: 7 of 7 pass.
- Deliberate code breakages: full run, 2,922 of 2,922 caught; one of them on a second run, after stray copies of files that are not part of the code were removed from the checkout.

## v0.4.1 (2026-12-20): Easier to deploy, upgrade and restore, and an admin can see mail that could not be sent

Someone who had never seen the code deployed 0.4.0 from the public documents alone. It worked in the end, but two steps failed as written and some faults stayed out of sight. This version fixes what they ran into. **Coming from 0.4.0 or earlier, do the [two extra steps](upgrade-and-backup.md#from-040-or-earlier) before you change version.**

- **Mail that could not be sent.** In the real mode, an admin's **Home** lists mail the mail server did not take (50 at most, with the total): the address, the kind of mail, the reason in plain words, the next try and what to do. Urgent notices about payment, such as "do not send money", come first. It also says when mail is waiting untried, or when no mail server is set up. Before, an admin could not see any of this in the app.
- **Operator profile.** The form is now filled in with what is saved. Before, it came back empty after approval, and asking for the switch to the real mode was refused for answers already given.
- **Building the image.** On a new machine, `docker compose build` could fail with `already exists`. The image is now built once, for all services.
- **Payment instructions file.** If the file is missing, the app does not start and says so. Before, Docker made a folder of that name and the app ran without payment details.
- **Your own settings stay out of the way of upgrades.** The port is `BULMA_PORT` in `.env`, and your own Compose entries go in `deploy/compose.local.yml`, which Git ignores.
- **Documents.** New or rewritten: what to back up, upgrading, restoring on a fresh machine, reverse proxy examples, the proxy's address, the order of the steps to the real mode, and how to write a regime pack.

### Gates
- Only admins can see the list of mail that could not be sent, and only in the real mode. It never shows the subject, the text or the deal.
- The operator profile, and the request to switch to the real mode, are refused from a page that was opened before someone else changed the profile. The page then shows what is saved now. A page left open during the upgrade asks to be reloaded.

### Warnings
No change.

### Calculations
No change.

### Other changes
- The expiry job now also clears a release sheet that was prepared, never approved and left behind when its payout was accepted as an exception, with the company account it shows, when the deal's payment records reach the end of their period. Before, they were kept for good.
- The mail that tells staff not to pay the company on a voided release sheet now counts as an urgent notice, as the notices to investors do, so it is also sent to a signer whose account has been disabled. Its words are unchanged.
- On an admin's **Home**, a list that could not be loaded now says so, with **Try again**. Before, it could look empty or not set up.
- Upgrading from 0.4.0 changes nothing in the database or the regime packs.

Checked on the release branch on 2026-12-17, run locally:
- Unit and real-database tests: 1,550 of 1,550 pass.
- Browser tests: 56 of 56 pass.
- Deliberate code breakages: of the 439 that the main changes could affect, 276 were run and all are caught, two of them only after their tests were made stricter. The other 163, in the code for accounts and identity checks, were not run again. Those that the later review fixes could affect were run and are caught. The last full run was on 2026-12-14, before 0.3.0: 2,801 of 2,801 caught.
- Deployment: someone who had not seen the code followed the new documents through an upgrade from 0.4.0, the switch to the real mode, a restore and a roll back. The documents were corrected after that. A roll back now means restoring the backup on another machine at the earlier version; the machine in use is only stopped, not changed. The backup makes its three files in one step and says it is made only when all three are, and it reads the files through the app's own image.

## v0.4.0 (2026-12-17): A closed deal in the demo, and the approved release sheet stays on the review page after closing

The demo used to stop before closing. It now has a fourth deal, Snake Way Logistics Ltd, taken all the way from launch to closed: three investors, £52,500.00 paid to the company, and an investment certificate for each of them. Like the rest of the demo, the company, the people and the money are made up.

- **Demo deal in the sandbox.** **Add demo deal** (or `BULMA_DEMO_DEAL=1`) now adds four deals. The closed one goes through the same steps as a real one, including the allocation worked out with Goten and a release sheet prepared by one reviewer and approved by another. The other three deals are as before. See [Walk the sandbox](use/getting-started.md#a-ready-made-demo-deal).
- **A sandbox that already has the demo does not get the fourth deal.** The demo can be added only once, and upgrading does not change it. To see the closed deal, set up a new sandbox.
- **Static demo pack.** `bulma-demo-v0.4.0.tar.gz` has three more pages: the closed deal as the lead, the reviewer and an investor see it. The documents open one by one; **Download all your documents for this investment** is not in the pack and says so.
- **Release sheet after the payout.** On every deal, the review page now keeps the approved release sheet once the company is paid and after the deal is closed. Before, it disappeared on closing, and until then it still said that the company could be paid. It is read only and says only what was approved; the payout record on the same page says what was paid.

### Gates
- Who can see or do what on ordinary deals is unchanged.
- Adding the demo deal is now also refused, before anything is made, when the platform fee settings are outside what Goten can calculate, when the deal sheet must be signed as a deed outside the site, or when a compliance hold covers the whole instance. The page says which one it is.
- The demo now uses two reviewers of its own. Both are retired as soon as the demo is added, even if an admin has taken their role away meanwhile.
- When the demo is removed, the links sent to the people who control a demo company stop working too.

### Warnings
No change. The certificates in the demo use the instance's current wording; the one shipped is placeholder text.

### Calculations
No change.

### Other changes
- Upgrading from 0.3.1 changes nothing in the database, the settings or the regime packs.
- To-do list: a release sheet that nobody approved leaves the list as soon as a payout on the deal has to be sorted out, and does not come back once that payout is accepted. Before, it stayed there although nobody could approve it any more.

Checked on the release branch on 2026-12-17, run locally:
- Unit and real-database tests: 1,534 of 1,534 pass.
- Browser tests: 53 of 53 pass, and 7 of 7 on the static demo pack.
- Test-plan cases due by this version: 239 of 239 have a passing test.
- Deliberate code breakages: the 536 that the changes since 0.3.1 could affect were run and all are caught, two of them only after their tests were made stricter. The last full run was on 2026-12-14, before 0.3.0: 2,801 of 2,801 caught.
- Upgrade: a 0.3.1 database filled by that version's browser tests and its three-deal demo was started on this version; its 140 accounts stayed signed in, every page request was answered with the same status as before, and the audit log verified. This was done before the last review fixes, none of which touches the database layout.

## v0.3.1 (2026-12-16): Fixes for reviewers: links to the review page that open, a to-do list without items nobody can act on, and a release sheet that keeps its message

Three small faults in 0.3.0 are fixed. None of them changed an amount, an approval or who can see a deal.

- **Review page link.** A deal's page under **Operations** showed **Open the deal's review page** on drafts and on deals the reviewer has a stake in, and the link led to a "not found" answer. The link is now there only when the page opens for that reviewer; otherwise the page says why. It also says so when the deal board does not load or does not list the deal.
- **To-do list.** Company details waiting for a check stayed on the list when the deal had gone back to a draft or was rejected, where nobody could decide them. They now leave the list. If a deal that went back to a draft is submitted again, they return.
- **Release sheet.** On a slow connection, the line that says the release sheet is approved or prepared could disappear. The approval itself was saved and the status was right. The line now stays.

### Gates
No change.

### Warnings
No change.

### Calculations
No change.

### Other changes
- Upgrading from 0.3.0 changes nothing in the database, the settings or the regime packs.
- The static demo pack `bulma-demo-v0.3.1.tar.gz` shows the same scenario as before.
- For people who build the demo pack themselves: its temporary database now uses port 45491 (55491 before), and no longer stops at random during the export.

Checked on the release branch on 2026-12-16, run locally:
- Unit and real-database tests: 1,521 of 1,521 pass.
- Browser tests: 52 of 52 pass, and 6 of 6 on the static demo pack.
- Test-plan cases due by this version: 239 of 239 have a passing test.
- Deliberate code breakages: the 190 that the changes since 0.3.0 could affect were run, 190 of 190 caught (121 of them on the branch with the fixes, before it was merged). The last full run was on 2026-12-14, before 0.3.0: 2,801 of 2,801 caught.
- Upgrade: a 0.3.0 database filled by that version's browser tests was started on this version; its 134 accounts stayed signed in, every page request was answered with the same status as before, and the audit log verified.

## v0.3.0 (2026-12-15): Close a deal: final amounts worked out with Goten, the payout to the company approved by a second person, and investment certificates

A deal can now go all the way from set-up to closed. The lead decides for each investor who has not paid in full, the allocation is worked out in Goten and read back, the lead confirms the final amounts, a second person approves the release sheet before the company is paid, and each investor gets a certificate. The software still never moves money: the operator pays from its own bank and records it.

Also in this version:
- The people who own or control the company: the lead lists them, and each sends their documents through a link of their own, without an account. A reviewer checks them and confirms the list is complete.
- The lead's closing decisions: wait for the money, go ahead with what has arrived, or exclude and refund.
- A task list with five stages for the closing. It shows who each stage waits on, an expected date and whether it is late.
- The company's bank account: given by the lead, checked by a reviewer outside the software.
- The hand-off to Goten: export the allocation as a file, read Goten's result back, and the lead confirms. If the deal's figures change afterwards, the confirmation ends and the steps are done again.
- Refunds after the final amounts as one batch, approved by a second person, with a CSV file for the bank.
- A payout that does not match its release sheet is still recorded, and a second person sorts it out: accepts it, or records the money that came back. If the company was paid after the deal was cancelled, people can be brought back one by one.
- After the payout: investment certificates from the operator's own wording, a place for each investor's tax document, the company's signed agreement, and one download with all of an investor's documents for the deal.
- Once a deal is closed, the lead's company updates reach only the people who hold an investment in it.

See the [Lead guide](use/lead-guide.md), the [Investor guide](use/investor-guide.md) and the [Operator guide](operator-guide.md#closing-a-deal).

### Gates
- **Asking to close now also needs the people who own or control the company** to be listed, checked and confirmed by a reviewer. This applies to deals that are already live, so start it early.
- Closing cannot start while a decision is open or anyone is left on "wait". Who can go into the allocation is checked again when the final amounts are confirmed and when the payout is recorded.
- A second person, not the one who prepared it, approves the release sheet and each batch of refunds. Someone other than the person who recorded a payout sorts it out.
- A refund recorded with something to check stays on the refund list until a reviewer other than the one who recorded it marks it checked. This includes refunds recorded before the upgrade, so some can come back onto the list.
- When an instance switches to the real mode, the closing records and files of the demo deal are hidden or deleted like its other records.

### Warnings
No change to the warnings investors see before they commit. A certificate has its own wording: the one shipped is placeholder text, and the real mode uses a wording only once an approver has approved it.

### Calculations
- Final investment amounts, fees, shares and refunds now exist. Goten works them out, and Bulma checks the file it reads back before it takes it. Until the lead confirms, the amounts on screen are still estimates.
- The share price of an equity deal can be at most 1,000,000 a share, the highest Goten takes.
- The amount to pay is worked out as before.

### Other changes
- Upgrading adds new tables to the database. Back up first: see [Upgrades and backups](upgrade-and-backup.md).
- The shipped regime packs are now version 3: they also hold the days for each closing stage and whether investors see the share price before the deal closes. The legal texts are the same. An upgraded instance keeps the pack it uses, with the same days and the price hidden, until another is activated.
- **Rows are now deleted from a lead's expected-investor list.** People on it who never answered are deleted 90 days after the deal ends. A draft, or a deal sent back for changes, counts as ended for this after 12 months without a change. This also applies to deals from before the upgrade, and the expiry job runs as soon as it starts; only a hold on the deal's records stops it. To keep the rows longer, run `docker compose stop maintenance` before the upgrade and start only the app with `docker compose up -d app`. Set the two periods under **How long things are kept**, then run `docker compose up -d`.
- **The roster file for Goten has new columns**: each person's own fee terms, their carry and what was refunded. `refund_only` now says `withdrawn` or `closed` instead of `yes`. The roster and the closing need Goten 0.9; a script that reads the file needs changing.
- A deal's history says in words that it was cancelled or changed; it showed a code before.
- The static demo pack `bulma-demo-v0.3.0.tar.gz` shows the same scenario as before. It does not show a closing.

Checked on the release branch on 2026-12-15, run locally:
- Unit and real-database tests: 1,517 of 1,517 pass.
- Browser tests: 52 of 52 pass, and 6 of 6 on the static demo pack.
- Test-plan cases due by this version: 239 of 239 have a passing test.
- Deliberate code breakages: 2,801 of 2,801 caught in the full run on 2026-12-14; the 198 that the release's last fixes could affect were run again, 198 of 198 caught.
- Python oracle, written separately from the code: 50,084 of 50,084 random and boundary cases match.
- Upgrade: a 0.2.0 database filled by that version's browser tests was started on this version; its 44 accounts stayed signed in and could open their pages, and the audit log verified.

## v0.2.0 (2026-11-27): A ready-made demo deal for the sandbox, and a static demo of it to look at without installing anything

In the sandbox, an admin can add a demo deal with one click: a fictional lead with three deals and four investors at different steps, so there is something to look at straight away. The same scenario, recorded on a fixed date, is also published as a static demo pack that opens in a browser with no server.

Also in this version:
- The demo deal: **Add demo deal** on the admin's **Home**, or `BULMA_DEMO_DEAL=1` when the app starts. The sign-ins are shown once, or written to a file only the app's user can read. The demo accounts are never admins or approvers; the demo reviewer that approves the demo deal is retired as soon as it is added. Demo and ordinary people, deals, syndicates, companies and money never mix. When the instance switches to the real mode, the demo accounts stop working and the demo records are hidden. See [Walk the sandbox](use/getting-started.md#a-ready-made-demo-deal).
- The static demo pack `bulma-demo-v0.2.0.tar.gz`: the investor's, the lead's and the reviewer's view of the demo deal, with its PDFs and CSV files, as recorded on 2 November 2026. It sends nothing anywhere and stores nothing; buttons that would change something say that this is a demo.

### Gates
- The reminder about how many people a deal has reached now also counts people who have passed it or whose invitation was withdrawn: they have received the promotion. It is still only a reminder.
- An eligibility retake recognises a question by its wording, not by its number, so the same question under a new number is not asked again. If the question bank has too few questions left that the person has not seen, the retake does not start and says why. A test already given and not finished is shown as it was given.
- Only an admin can add the demo deal, only in the sandbox and only once. Who can see or do what on ordinary deals is unchanged.

### Warnings
No change for ordinary deals. The demo deal uses its own demo regime pack, whose warnings are sample text that says it is not legal text.

### Calculations
No change. If no platform fee has been set when the demo deal is added, it sets a sample one so the demo can run.

### Other changes
Checked on the release branch on 2026-11-27, run locally:
- Unit and real-database tests: 1,246 of 1,246 pass.
- Browser tests: 41 of 41 pass, and 6 of 6 on the static demo pack.
- Test-plan cases due by this version: 201 of 201 have a passing test.
- Deliberate code breakages (full mutation run): 1,878 of 1,878 caught.
- Python oracle, written separately from the code: 35,084 of 35,084 random and boundary cases match.

## v0.1.0 (2026-11-21): Run an SPV deal from set-up to money received, refunds and a request to close, in a sandbox by default

The first version. A new instance starts as a sandbox with fictional data, and no email leaves it. A lead sets up a deal and a syndicate; the company sends its documents through a link without an account; a reviewer approves the deal and the lead takes it live. Investors are invited by link or email, confirm eligibility, commit, pass an identity check decided by a person at the operator, sign the deal sheet and get payment instructions. A reviewer or admin records the money that arrives, by hand or from a bank statement, and handles money nobody could be matched to, refunds and money held after a refused identity check. The software never moves money.

Also in this version:
- Email from a real instance through the operator's SMTP server, with a queue that retries; reminders to commit, to pay and to reconfirm.
- The lead's panel: who is waiting on whom, figures, filters, a CSV of the list, a preview of the deal as an investor sees it, and messages to investors that an approver passes first.
- Changes to a live deal: changes to what investors get are always reconfirmed; for other changes a reviewer decides whether investors are only told or must reconfirm. Investors reconfirm on screen.
- When a deal is full: a proposed new amount that the investor answers on one screen, or a waiting list.
- Removing an investor from whom no money has arrived; recording a withdrawal, with written consent whose evidence a reviewer accepts before the withdrawal takes effect and its refund is listed; cancelling a deal, confirmed by a second person.
- For the operator: one to-do list across deals, complaints, an evidence pack per investor (PDF and JSON), and time limits on how long records are kept.
- A roster for Goten and a read-back of Goten's reconciliation ledger, which a person confirms row by row.

Not in this version: closing. A lead can ask to close, but nothing takes the deal on to completion, and no deal's closing or allocation is handed to Goten yet. Only reconciliation is handed over: the roster goes to Goten and Goten's ledger is read back. Bulma's matching is its own code, not Goten's; the differences are listed in the [Operator guide](operator-guide.md).

### Gates
First version: who can see or do what is described in the [Lead guide](use/lead-guide.md), the [Investor guide](use/investor-guide.md) and the [Operator guide](operator-guide.md).

### Warnings
First version: warning texts come from the operator's regime pack. The packs shipped with the software hold placeholder text, and the real mode refuses placeholders.

### Calculations
First version: amounts are integer minor units and rates are basis points. Only the amount to pay is exact; investment amounts and fees are shown as estimates, because they are settled at closing, which this version does not do.

### Other changes
Checked on the release branch on 2026-11-20, run locally:
- Unit and real-database tests: 1,130 of 1,130 pass.
- Browser tests: 40 of 40 pass.
- Test-plan cases due by this version: 185 of 185 have a passing test.
- Deliberate code breakages (full mutation run): 1,477 of 1,477 caught.
- Python oracle, written separately from the code: 35,084 of 35,084 random and boundary cases match.

The published version adds two tests for the check that keeps private files out of the public repository, and gives two slow reminder tests a longer time limit. In the public repository's CI on 2026-11-20, 1,131 of its 1,132 unit and real-database tests passed and one was skipped (it needs the private list, which only the development repository has), and the 40 browser tests passed.
