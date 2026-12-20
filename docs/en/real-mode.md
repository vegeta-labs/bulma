# What the real mode asks for

The instance stays a sandbox until all of this is in place. The switch page lists what is still missing. A second admin approves the switch, and there is no way back to the sandbox. Everything done in the sandbox stops counting at that moment: statements, assessments, warnings, waiting periods, identity checks, investing entities and their files. People without a role confirm their address again. The rows stay until retention removes them. This software does not take on the operator's regulatory duties: get your own legal advice first.

- A regulatory status. An appointed representative cannot use this version.
- The name of the operator accountable person and the date they confirmed. This is what the operator writes; it does not mean a lawyer has looked at anything.
- An active pack of your own, with no placeholder text left. Give it its own name: names like `uk-...-template` are kept for packs shipped with the software.
- Two admins and a reviewer, three different people, and at least one promotion approver.
- Payment instructions, from a file.

Once in the real mode, every change of role, and disabling anyone who holds a role, waits for a second admin. Shortening how long things are kept, and lifting a retention hold, wait for a second admin too, because deletion cannot be undone. That includes emergencies: if you need to cut someone off at once, both admins must be reachable, or you must stop the app.

A real instance sends mail through your own SMTP server: see [sending mail](#sending-mail). Without it, registration and password resets are refused, and other mail is never sent.

Set `PUBLIC_URL` to the address people reach the app on: links in mail are built from it, and the app will not start in the real mode without it.

For KYC through Sumsub, sign your own contract, mount its secrets in [your own Compose file](#your-own-compose-file) and set `SUMSUB_APP_TOKEN_FILE`, `SUMSUB_SECRET_KEY_FILE`, `SUMSUB_WEBHOOK_SECRET_FILE` and `SUMSUB_LEVEL_NAME` in `.env`; Compose passes them through. Set all four or none: a partial setting stops the start. Point the webhook at `/api/kyc/webhook/sumsub` with HMAC-SHA256 or SHA-512. A result always goes to a reviewer; it decides nothing by itself. People can always choose the manual route, without a face scan. The person continues on Sumsub's own page through a link, which also opens on a phone. When a person's data reaches the end of retention, the job removes it here; removing the applicant at Sumsub is yours, under your contract, and the audit log records the applicant id to follow up.

## Order of the steps

Each approval counts only for the instance as it was when it was asked. If two changes wait at once, approving one makes the other fail with `The instance changed after this was asked. Ask again.` So ask for one change at a time, and have it approved before the next.

1. Give the roles: two admins, a reviewer and an approver, each with two-step sign-in on.
2. Add your regime pack, ask to activate it, and have it approved. See [writing your own pack](configuration.md#write-your-own-pack).
3. Create the [payment instructions file](#the-payment-instructions-file), the mail files ([sending mail](#sending-mail)) and [your own Compose file](#your-own-compose-file). Do not start anything yet.
4. Only now, in `.env`, set `COMPOSE_FILE` to all three Compose files, as shown [below](#your-own-compose-file), and set `PUBLIC_URL` and the paths of the mail files. Then run `docker compose up -d`.
5. On **Home**, under **Instance mode**, fill in the operator profile and click **Ask to switch to the real mode**. **Save the profile** on its own is not needed first.
6. The second admin reads the payment details shown and approves.

Before the first real deal, also replace the wording that is not in the pack: **Deal sheet** and **Investment certificate** on **Home**. An approver approves each. Until then nobody can sign a deal sheet, and no certificate is sent. Check **Mail to investors**, the **Address for complaints** and the periods under **How long things are kept** too.

## Your own Compose file

Your own entries go in `deploy/compose.local.yml`. Git ignores that file and it is never copied into the image, so an upgrade does not touch it. Do not edit `docker-compose.yml` or `deploy/compose.real.yml`: the next upgrade would stop on your changes.

Create the file first, then add it to the end of `COMPOSE_FILE` in `.env`. With the real-mode extras, for which the [payment instructions file](#the-payment-instructions-file) must exist already:

```
COMPOSE_FILE=docker-compose.yml:deploy/compose.real.yml:deploy/compose.local.yml
```

Without them, `COMPOSE_FILE=docker-compose.yml:deploy/compose.local.yml`. There is one `COMPOSE_FILE` line, and it must list every file you use: leave yours out, and the app stops with `ENOENT` for a file under `/run/secrets`.

A secret needs two entries: one under the `app` service and one at the top level that names its file. This one has the mail settings and password:

```yaml
services:
  app:
    secrets: [smtp_settings, smtp_password]
secrets:
  smtp_settings:
    file: ./secrets/smtp_settings
  smtp_password:
    file: ./secrets/smtp_password
```

The files are then at `/run/secrets/smtp_settings` and `/run/secrets/smtp_password` inside the container, and those are the paths to give in `.env`. Paths in this file are relative to the project folder, not to `deploy`. Compose merges these lists with the ones in `docker-compose.yml`. `docker compose config -q` prints nothing when Compose can read these files. It does not look for the secret files or the payment file; check those with `ls`.

Put it in your backups: without it, a restored instance does not start. See [Upgrades and backups](upgrade-and-backup.md).

## Sending mail

Mail goes through an SMTP server you choose. Put the settings in a JSON file and the password in a file of its own, for example `secrets/smtp_settings` and `secrets/smtp_password`. Mount both in [your own Compose file](#your-own-compose-file), and add to `.env`:

```
SMTP_SETTINGS_FILE=/run/secrets/smtp_settings
SMTP_PASSWORD_FILE=/run/secrets/smtp_password
```

The settings file:

```json
{ "host": "smtp.deals.example", "port": 587, "secure": false, "user": "bulma@deals.example", "from": "deals@deals.example" }
```

`secure: true` uses TLS from the start (usually port 465). With `secure: false`, STARTTLS is required: mail is never sent in plain text. `user` is optional. If your server's certificate is signed by your own authority, the app must be told to trust it: mount the authority's certificate the same way, for example as `smtp_ca`, and add `environment: { NODE_EXTRA_CA_CERTS: /run/secrets/smtp_ca }` under `app` in that file. A password file without a settings file stops the start.

After you change one of these mail files, run `docker compose up -d --force-recreate app`. A plain `up -d` does not notice the change, and the app goes on with the old settings.

Mail waits in a queue in the database and is tried again if the server does not take it. Before each try the app checks again whether it should still go, so a reminder for a step already done is not sent. The sandbox never sends mail.

**Mail that could not be sent** on an admin's **Home** lists mail the server did not take, 50 at most with the total: the address, the kind of mail, the reason, when it is tried next and what to do. A mail is tried six times over about 31 hours and then given up; it stays on the list for 30 days. Urgent notices about payment, such as "do not send money", come first, and are listed even before a try if they have waited 10 minutes: contact that person another way at once. The people who asked for a link are still told "We sent a link", because the page must not say whether an address has an account. An empty list does not mean that every mail arrived: the app knows only what your server took.

After the switch, try it: ask for a password reset for your own account, and check that the mail arrives.

## The payment instructions file

Nobody can type in the payment instructions investors pay to, so they come from a file you mount. They enter the database only when the second admin approves the switch; that admin sees them first. Do not change the file between asking and approving, or the approval is refused.

```json
[
  {
    "currency": "GBP",
    "account_fields": { "sort_code": "11-22-33", "account_number": "12345678" },
    "holder": "Example Client Money Ltd",
    "holder_capacity": "Regulated client money provider",
    "holder_frn": "123456",
    "asserted_client_money": true,
    "your_money_text_key": "your_money",
    "refund_days": 10,
    "receipt_check_note": "Checked against the bank statement each morning."
  }
]
```

There is one entry per currency. `holder_frn` may be `null`. `your_money_text_key` names a legal text in the active pack that is not a placeholder. The software records these values and does not judge them.

Save it as `config/local/payment-instructions.json`. **Then** mount it by adding `deploy/compose.real.yml` to `COMPOSE_FILE` in `.env`, between `docker-compose.yml` and your own file if you have one (this also adds the ClamAV virus scanner, which the real mode needs for every upload; without it uploads are refused after the switch), so every later command keeps it. Without the file the app does not start, so keep it there after the switch too, and in your backups. That folder is left out of Git and of image builds, so the details stay on your machine.

If a folder has that name instead of the file, the app does start. It cannot load payment details from the file, and in the real mode **Home** does not say so; a receiving account approved earlier stays in use. Check with `ls -ld config/local/payment-instructions.json`.
