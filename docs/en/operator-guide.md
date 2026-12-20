# Operator guide

The operator runs a Bulma instance: it deploys it, configures it and reviews what leads and investors do in it. This page lists the guides and the review work in the app. Leads and investors have their own guides: see [Use Bulma](use/README.md).

Read [who does what](responsibilities.md) and the [due-diligence note](due-diligence.md) first. Compliance is yours: the software records what people state and decide, and that page lists the gaps no control covers.

## Deploy and run

| Guide | What it covers |
|---|---|
| [Run locally and deploy your own copy](run-and-deploy.md) | Build and start an instance, the first admin, HTTPS and `TRUST_PROXY`. |
| [What the real mode asks for](real-mode.md) | The switch from sandbox to real, two-admin approvals, sending mail, the KYC provider and the payment instructions file. |
| [Upgrades and backups](upgrade-and-backup.md) | Backing up the database, files and secrets; upgrading, rolling back and restoring. |
| [Who does what](responsibilities.md) | Which controls the software has, and which are yours. |
| [Due-diligence note](due-diligence.md) | For anyone deciding whether to rely on this software. |
| [Release notes](RELEASE_NOTES.md) | What changed in each version, including gates, warnings and calculations. |

A real instance sends mail through your own SMTP server. Until one is set up, registration, password resets and other steps that send a link are refused: see [sending mail](real-mode.md#sending-mail). Once it is, look now and then at **Mail that could not be sent** on an admin's **Home**: it names who did not get a mail, why, and what to do.

## Roles

There are three staff roles: **admin**, **reviewer** and **approver**. Admins give them under **People and roles** on **Home**. A role works only once its holder has turned on two-step sign-in. In the real mode, a second admin approves each role change. A reviewer cannot review a deal they lead, work on or receive carry from.

## Review work in the app

Your work appears as sections on **Home**, plus **Deal review**, **Content approval** and **Operations** in the menu. An approver's queues are on **Content approval**, except the deal sheet wording, which is on **Home**.

- **Deal review** (reviewer): read the deal and decide **Approve**, **Ask for changes** or **Refuse**. Refusing is final. Also pass or send back the **Company check**.
- **Content approval** (approver): **Record the approval** of the reviewed version. It is needed before a deal on a real instance goes live, and in the sandbox if an admin turned that on in **Deal settings**. It is your internal record, not the statutory approval of a financial promotion.
- **Identity checks waiting** (reviewer): **Pass the documents**, **Send back** or **Refuse for good**. A provider result is a suggestion: the decision is yours. Sanctions and PEP screening are outside this software.
- **Bank accounts waiting** and **Statements that did not qualify** (reviewer).
- **Link terms waiting for you** (reviewer): approve link terms that differ from the default, where your pack asks for it.
- **Money received** (reviewer or admin, from **Live deals**): record each payment that reached your account, as the bank shows it. A reversal keeps the record. Leads cannot record money.
- **Deal sheet wording, version** N and **Investment certificate wording, version** N (approver, on **Home**): approve the admin's new text with **Approve this wording**.
- **Pause** (reviewer): stop one deal, one lead's deals, or everything, at once. Someone else must end it.
- **Changes to live deals waiting for approval** (approver, on **Content approval**): **Approve the change** after a reviewer has passed it.
- **Messages waiting for approval** (approver, on **Content approval**): a lead's message to investors; **Approve this message** with your name as you state it.
- **Mail wording waiting for approval** (approver, on **Content approval**): an admin's new wording for mail to investors.

Admin sections: **Instance mode**, **Changes waiting for an admin**, **Regime packs**, **Platform fee**, **Deal settings**, **Switches**, **Deal sheet**, **Investment certificate**, **Mail to investors**, **Receiving accounts**, **Audit log**, **How long things are kept** and, in the sandbox, **Sandbox outbox**.

**Instance mode** is filled in with the operator profile that is saved. If another admin changed it after you opened the page, your change is refused: what you typed stays, with the saved value beside it, and sending again replaces it. Typing in an old date again does not confirm anything anew; the second admin sees every answer before approving.

In the real mode, **Mail that could not be sent** comes first on **Home**. It shows the address, the kind of mail, the reason and what to do, never the subject, the text or the deal.

**Switches** also holds the number of reminders, **Days between payment reminders (0 for none)**, the **Address for complaints**, the working days to answer a proposed new amount and to reconfirm changed terms, and the note on fees shown when a deal is cancelled. Urgent mails, such as those telling an investor not to pay, have fixed words that nobody can edit.

**How long things are kept** also covers payments: **Years payment details are kept, counted from each payment (at most 10)**. When that time passes, the payer's details are taken out and the amounts stay. A deal's own records go a set time after the deal ended, unless a hold stops it. Two more periods cover a deal's expected-investor list: **Days after a deal's list ends that it keeps someone who never answered**, and **Months untouched after which a draft, or a deal sent back for changes, counts as ended for its list**. They start at 90 days and 12 months; the rows are then deleted.

**Investment certificate** holds the wording of the certificate each investor gets after the company is paid. It lists the slots you can use and the ones every certificate must name, such as the shares and the share price. **Save as a new version**: an approver approves it before certificates use it in the real mode. The shipped text is a placeholder, and the real mode sends no certificate with it.

## Operations

**Operations** (staff) has three parts.

- **To do**: one list across every deal, with filters by kind, deal and who is on it. Each item shows the person, amount, days waiting and what it is about; assign it to a colleague. Items on deals where you have a stake are left out and someone else handles them.
- **Deals**: every deal with its stage, target date, money and flags. Open a deal to see its **Decisions**, **Changes to review**, the **Investor list** read only, and **Goten roster and ledger**.
- **Complaints**: complaints made in the app and ones you enter from email (**Enter a complaint that came by email**). **Acknowledge and email them**, or record that you acknowledged by email.

On a deal:

- **Decisions** (reviewer): a request to cancel (**Confirm the cancellation** or **Decline** with a note; whoever asked cannot decide), withdrawals the lead recorded (**Accept the withdrawal** or **Decline**), and people who did not reconfirm in time (**Exclude them and refund**, with how they were told). **Take back the request to close** and **Archive the deal** (once a cancelled deal has no refund left and no money held) are here too, and **Ask to cancel this deal**, which another reviewer confirms.
- **Changes to review** (reviewer): a lead's change to a live deal. Changes to what investors get, such as a higher price, the carry or the fees, are always reconfirmed; for other changes, decide whether investors are only told or must reconfirm. Or **Return it to the lead**. Where content approval is asked for (always on a real instance, in the sandbox if an admin turned it on), an approver then approves it. A change to one person's terms takes effect on your decision.
- **Evidence pack** (reviewer or admin): for each investor, a PDF to read and a JSON list to check, with everything the site recorded for that person and deal, and their statements, warnings, assessment and identity checks. Each export is in the audit log. Someone with a stake in the deal cannot export it.
- **Goten roster and ledger**: **Make the roster for Goten** gives a CSV to copy into Goten. **Read back a Goten ledger** checks Goten's ledger against what is recorded; you decide each row.
- **Refunds after the final amounts** (reviewer or admin): see [Closing a deal](#closing-a-deal).
- **Holdings** (admin, once the company is paid): who still holds the deal's investment. Once you know a holding has ended, for example after a sale or a write-off, click **Record that the holding ended** and confirm. It is recorded once and cannot be undone: that person's retention period starts from it.

A reviewer also sees **Open the deal's review page** here, which leads to closing (below). For a draft, or a deal the reviewer has a stake in, there is no such page for them, and this page says why instead.

## Money

**Money: bank statements, unassigned money, refunds and held money**, from **Operations**. Bulma never moves money: you record what you do at the bank.

- **Bank statement**: choose the **Receiving account** and paste or choose the CSV, then **Check the statement**. One statement covers every deal paid into the account; lines are matched by reference, and a line already taken in is not counted again. Nothing is recorded until you decide each row: **Record it for this person**, **Same transfer as a receipt already recorded**, **List it as unallocated money** or **Skip it**.
- **Money not yet assigned**: money nobody could be matched to, oldest first, with who it may be for. **Take it over**, then assign it or split it between people. **Ask to return it** to the payer; someone else approves the return. Money recorded for the wrong person can be moved, with the reason.
- **Refunds and held money**: everyone with money due back, held, to check, or a refund under way. **Prepare the refund** (to another account only with evidence), someone else clicks **Approve the refund**, then **Mark as sent** and **Record the refund**. Only one refund per person is under way at a time.
- **Held after a refused identity check**: the money stays held until you record the steps (**Record the disclosure and consent step**, **Record that release is allowed**), each with its basis, and then **Release** it.
- **Payments to check**: money from someone other than the investor, to accept or decline, and reports of a wrong reference.

Money that arrives after someone's part ended is recorded and listed for refund.

### Bulma and Goten count some things differently

Bulma's matching is its own code, not Goten's. The roster and the reconciliation ledger pass between them, and at closing the allocation and Goten's result (see [Closing a deal](#closing-a-deal)). Where the two count money differently:

- **Refunds.** Both count money received net of refunds made or under way. Goten does not see a refund in a statement, because it skips lines of money out: it takes the figure from the roster's `refunded` column. Make the roster again after refunds change.
- **`refund_only`.** The roster marks everyone in a final state, not only those who withdrew, so their money is matched and not chased: `withdrawn` for those who withdrew, `closed` for the others.
- **The roster's columns.** It also gives each person's own fee terms and carry. Reading all of them takes Goten 0.9.
- **The same statement twice.** Bulma recognises lines it already has, even without a transaction ID. Goten lists such lines as possible duplicates.
- **Nothing is recorded by itself.** Bulma records a statement line only after you decide it.
- **References only.** Bulma matches by exact reference and does not suggest near matches; anything else goes to **Money not yet assigned**.
- **Amounts.** The amount does not take part in the match: a line for a different amount is still matched to that person.
- **Currency.** It comes from the receiving account you choose. A line in another currency goes to **Money not yet assigned**.
- **One statement for every deal.** References are unique across the instance.
- **Lines after the cut-off date.** Goten leaves lines dated after its cut-off out of that reconciliation. Bulma has no cut-off and still matches them, so the money received for a person can differ.
- **Dates before 2000.** Bulma refuses the whole statement. Goten accepts such lines.
- **Late money.** Money that arrives after someone's part ended (removed, withdrawn, excluded or cancelled) is marked as late and listed for refund. Goten has nothing like this.
- **Money already recorded.** When a statement line has the same person and amount as money you already recorded, Bulma asks whether it is the same transfer, so it is counted once. Goten has nothing like this.

## Closing a deal

A reviewer does the closing work on the deal's review page. To get there from **Operations**, open the deal and click **Open the deal's review page**, or click **Open** on a to-do item for **Closing**, **Release sheet to approve** or **Payout to sort out**. Anyone with a stake in the deal cannot do this work. The page shows only what fits the deal's state.

### Before closing

- **People who own or control the company.** The lead lists them, and each person sends an identity document and a proof of address through their own link. Download each person's files, then **Pass** them, **Send back** or **Refuse**. Sending back or refusing needs a reason, which the lead sees. Refusing takes a second click, and a refused check cannot be sent again. Then check the list against the company's own records, tick the box and click **Confirm the list is complete**. Any change to the list needs a new confirmation. The deal cannot close until the list is confirmed and everyone who needs a check has passed.
- **The company's bank account.** The lead gives the account the company is paid into. Check it outside this software, for example by calling the company on a number you already know, or from a bank letter. Write how you checked it, then click **The account is checked** or **Do not accept it**. If you do not accept it, the lead gets your reason by email.

### Start closing

After the lead asks to close, **Closing** shows the lead's closing decisions, read only, for everyone who has not paid in full or cannot go into the allocation. **Start closing** applies them, starts the task list and tells the lead; the button's note says how many people are excluded and refunded. It is refused while a decision is still needed, or while something the lead's request to close needed is missing again (for example the minimum raise, once the decisions apply). **Take back the request to close**, on the deal's operations page under **Decisions**, reopens the deal instead.

While the deal is closing, **Send the deal back to live** reopens the links and ends the decisions and the task list. The lead is told your reason. If a release sheet is open, also say how you know no money went to the company. Going back to live voids the sheet, and any confirmed final amounts no longer count.

**Closing tasks** has five stages: **Fees and final amounts** (the lead), **Waiting for the company's agreement** (the company), **Reviewing and signing the agreement** (the lead), **Paying the company** and **Documents to investors, then closed** (the operator). Each shows its expected date and whether it is late, and the lead is emailed as each one starts. You end the second and third with **Mark ... done**, adding a note if you like. The third cannot end until the company's bank account is checked, and neither can end while a payout is to be sorted out. At the payout stage you can fill in **Where the payout can be followed** and click **Save the tracking**. The other stages end on their own: the first when the lead confirms the final amounts, the fourth when the payout is recorded, the last when you close the deal. The working days for each stage, and whom each waits on, come from the regime pack; without its own numbers they are 3, 10, 5, 3 and 5 working days, and the company's bank account is due 5 working days before the payout is expected.

### The allocation in Goten

Under **The allocation in Goten**, click **Export the allocation**. The file is shown with **Save the file** and a fingerprint. Work the allocation out in Goten, then paste Goten's result or choose its file, and click **Read the result back**.

- A file with problems is not taken, and the problems are listed.
- If Goten cannot close the allocation as it is, its reasons are listed.
- In both cases nothing is kept.

A result counts only for the latest export, and only while the deal's figures stay the same. If anything changes, for example a payment is reversed, export again. Once a result is taken, the lead checks the final amounts and confirms them. Confirming ends every payment instruction for the deal, and excludes and refunds anyone the allocation leaves out. If the deal's figures change after the lead confirmed, the confirmation ends: any release sheet is voided, the task list goes back to the first stage, and the lead is emailed. Export and read back again, and the lead confirms again.

### Refunds after the final amounts

On the deal's operations page, **Refunds after the final amounts** lists what the allocation did not use, for each person. Click **Prepare these refunds as one batch**. Someone else clicks **Approve the batch**, which works only once the company is paid. **Cancel the batch** takes a second click. If the confirmation of the final amounts ends while a batch waits for approval, the batch is cancelled with it and says so; once the final amounts are confirmed again, prepare the refunds again. An approved batch gives **Make the file for the bank**, a CSV for your bank's portal. Then, on the refunds list under **Money**, click **Mark as sent** and **Record the refund** for each one, as for other refunds. Refunds that cannot go into a batch are listed under **Done one by one, on the refunds list**, with the reason.

### The release sheet and the payout

At the payout stage, once the company's account is checked, **Release sheet** shows what the system draws up: the deal, the payee, the account with its version, the amount, the day the lead confirmed the final amounts, a fingerprint, and how many payments were recorded by hand without a matching bank line. Click **Prepare the release sheet**. Someone else then clicks **Approve the release sheet**; if they cannot, the reason shows instead. Anything that changes after that, such as a reversal, a new account or a hold, voids the sheet and emails both of them. The draft then shows again. Once the company is paid, the review page keeps the approved sheet, read only, also after the deal is closed: it says what was approved, and the payout record on the same page says what was paid.

Pay the company from your bank. Then, under **Payout to the company**, give **Paid on**, **Amount** and **How you know it went** (the bank's reference or statement line), and click **Record the payout**.

- If it matches the approved release sheet, the deal's status becomes **Company paid** and the lead is told.
- A payout is always recorded, even when something is not in order: no approved release sheet, a different amount, or a deal not ready. It is then kept as **To sort out**, with the reasons, and the deal stays in or returns to **Closing**. Refunds on the deal are not approved until it is sorted out.
- Someone other than the person who recorded it sorts it out. **Accept the payout**, with a reason, settles the deal on final amounts confirmed for today's figures. **The money came back** records what the company sent back: choose the payout it came from (when there is more than one), the amount (at most what is still out on that payout), the day, the evidence and your reason. The card shows what is **still with the company**. Once nothing is still out, the release goes again with a new sheet. If only part came back, the payout stays to sort out: record more as it comes back, or accept the payout, which accepts the amount still with the company as paid.
- If the company was paid before every closing decision was made, the lead can still decide, and each decision applies at once.
- If the company was paid after the deal was cancelled, **People the cancellation ended** lists them, with the money held and what happens to each refund. Someone other than the person who recorded the payout can **Bring** each person **back**, with a reason. The record of the cancellation is kept, and whoever is not brought back is still refunded.

### After the payout

**After the payout** on the review page covers the last stage.

- **Documents for the investors** lists each investor, what they invested and their certificate. A warning shows while the certificate wording is still the placeholder. **Send the documents** gives each investor their certificate and emails them to download their documents. If they cannot be sent yet, for example because a certificate is missing something or the wording would be too long once each investor's details are filled in, the page says why.
- **Tax document**, for each investor: choose the **Kind** (**SEIS3 certificate**, **EIS3 certificate** or **Other tax document**), mark it **Not yet** or **Expected on a day**, and click **Save where it is**. Adding the file marks it as arrived and emails the investor; the email names no company, amount or person. If the file is wrong, add the right one.
- **The company's signed investment agreement**: add the file. A newer file replaces it on screen, and the older one stays on record. The lead and the people who invested see it; people who did not invest do not.
- **Close the deal**, then **Yes, close the deal**, ends the last stage and tells the lead. It is refused until the documents are sent, every earlier stage is done and the confirmed final amounts still hold. From then on, the lead writes to investors only through company updates, which reach only the people who hold an investment in the deal.
