# Upgrades and backups

Run these from the folder holding `.env` and `secrets`. Compose reads `.env` on every command, so no setting has to be exported first.

## What to back up

| What | Why |
|---|---|
| The database | Accounts, deals, payments and the audit log. |
| The `files` volume | Identity documents and deal files, encrypted. They are not in the database. |
| `secrets` | The keys. Without them the files and the audit log cannot be read or checked. |
| `.env` | The settings. |
| `config/local` | The payment instructions file, if you have one. The app does not start without it once `deploy/compose.real.yml` is in use. |
| `deploy/compose.local.yml` | Your own Compose entries, if you have them. The app does not start without them. |

Stop the expiry job while you copy, or it can delete a file between the two:

```
mkdir -p -m 700 ~/bulma-backups &&
STAMP=$(date +%F-%H%M%S) &&
docker compose stop maintenance &&
docker compose exec -T db pg_dump -U postgres -Fc bulma > ~/bulma-backups/bulma-$STAMP.dump &&
docker compose run --rm --no-deps -T --entrypoint tar app czf - -C /var/lib/bulma/files . > ~/bulma-backups/files-$STAMP.tgz &&
docker compose exec -T db pg_restore -f /dev/null < ~/bulma-backups/bulma-$STAMP.dump &&
tar tzf ~/bulma-backups/files-$STAMP.tgz > /dev/null &&
[ -f .env ] && [ -f secrets/master_keys ] &&
(umask 077 && tar czhf ~/bulma-backups/settings-$STAMP.tgz $(ls -d .env secrets config/local deploy/compose.local.yml 2>/dev/null)) &&
echo "The backup is made: $STAMP"
docker compose start maintenance
```

The backup is whole only if it says `The backup is made:` with its name. It has three files: the database dump, the files archive and the settings archive, with `.env`, `secrets` and, if you have them, `config/local` and `deploy/compose.local.yml`; a link among them is stored as the file it points to. The last line starts the expiry job again either way. The files are read through the app's own image, as the user the app runs as.

A sandbox keeps uploaded files in memory only, so they are not in the backup and go whenever the app stops.

Before it says so, it reads the dump and the files archive back. Move the settings archive somewhere else: whoever has it and the other two can read everything. A dump holds accounts, password hashes and any payment details, so keep it out of this folder and out of Git.

## Before every upgrade

1. **Look for files you edited**: `git status --short` should show nothing. Move port changes to `BULMA_PORT` in `.env` and other entries to [your own Compose file](real-mode.md#your-own-compose-file), then put the originals back with `git checkout -- <file>`. Otherwise Git refuses to change version, and your entries are not in the backup. Coming from 0.4.0 or earlier, do the [two extra steps](#from-040-or-earlier) instead.
2. **Back up**, as above.
3. **Export the audit head** and keep it elsewhere: `docker compose run --rm -T app audit head`. Later, `audit check-head <seq> <hash>` compares the database with it. `audit export` writes the whole log to standard output.
4. **Check deals in progress.** Read the release notes for changes to gates, warnings and calculations, and decide what they mean for those deals. A live deal keeps the pack version it went live with.

## Upgrade

```
git fetch --tags
git checkout v0.4.2
docker compose config -q
docker compose build
docker compose up -d
docker compose run --rm -T app audit verify
```

Use the tag of the version you want. `docker compose config -q` prints nothing when Compose can read your settings and Compose files. It does not check that the files in `secrets` and `config/local` are there. Migrations run on start and only go forward. If you use a proxy, [compare its address](run-and-deploy.md#the-address-of-your-proxy) with `TRUST_PROXY`.

### From 0.4.0 or earlier

Do these before the backup, in this order. Do not run `docker compose up` until you have the new version: 0.4.0 does not know `BULMA_PORT`. The backup commands are safe.

1. **If `COMPOSE_FILE` in `.env` has `deploy/compose.real.yml`**, run `ls -ld config/local/payment-instructions.json`.
   - A file: go on.
   - A folder (the line starts with `d`): Docker made it because the file was missing. Remove it with `rmdir` (on Linux it may belong to root: `sudo rmdir`) and put the real file there.
   - Nothing there: put the file back. If the instance is still a sandbox and you have no file yet, take `deploy/compose.real.yml` out of `COMPOSE_FILE` until you do.
2. **If `git status --short` lists files**, move your changes out of them:
   - a port you changed in `docker-compose.yml` goes to `.env`, for example `BULMA_PORT=8090`;
   - entries you added to `deploy/compose.real.yml` go to `deploy/compose.local.yml`, and that file goes at the end of `COMPOSE_FILE`. See [your own Compose file](real-mode.md#your-own-compose-file).
   - Then `git checkout -- docker-compose.yml deploy/compose.real.yml`.

Pages that were open during the upgrade ask to be reloaded when you send the operator profile from them.

## Roll back

Migrations do not reverse. To roll back, restore the backup made before the upgrade on another machine, at the earlier version, as [below](#restore-on-a-fresh-machine), using the tag of that version. Nothing on the machine in use is changed, so it is still there if anything goes wrong.

1. Stop the instance in use: `docker compose stop` on its machine. Its database, files and settings stay as they are. Stop it first, so the two never both send mail or run the expiry job.
2. On the new machine, restore the backup with the earlier version's tag, and set up HTTPS in front of it as on the old machine ([a reverse proxy](run-and-deploy.md#a-reverse-proxy)): the app listens only on that machine's own address. Check it: the restore ends with `audit verify`; in the real mode, also open a document on an entity that was there before the backup.
3. Point your DNS at the new machine.

Anything recorded after the backup is not in the restored database: compare against the exported audit head and re-enter it. To go back, stop the new instance, run `docker compose start` on the old machine and point the DNS back. Remove the old instance only once you are sure.

Version 0.4.0 does not know `BULMA_PORT`: it listens on port 8080.

## Restore on a fresh machine

Get the code at the same version ([clone and checkout](run-and-deploy.md#start-an-instance)), and put `.env`, `secrets`, `config/local` and `deploy/compose.local.yml` from the backup in its folder: `tar xzf ~/bulma-backups/settings-YYYY-MM-DD-HHMMSS.tgz`. In `.env`, set `BULMA_UID` and `BULMA_GID` to your user on this machine. If `.env` sets `COMPOSE_PROJECT_NAME`, write that name in place of `bulma` in `bulma_files` below.

**If this is only a rehearsal**, do it on another machine. On the machine that runs the live instance, these commands would act on its containers, its volumes and its data, because both are called `bulma`. And take both `SMTP_SETTINGS_FILE` and `SMTP_PASSWORD_FILE` out of the copy's `.env` before you start it. Mail that was waiting when the backup was made would otherwise go out twice. Leaving only the password setting stops the start.

Build first: nothing below builds the image. A dump holds the grants but not the database roles they name, so the roles are created before it is read.

```
docker compose build app
docker compose up -d db
docker compose run --rm -T migrate migrate --roles-only
docker compose exec -T db pg_restore -U postgres --exit-on-error -d bulma < ~/bulma-backups/bulma-YYYY-MM-DD-HHMMSS.dump
docker run --rm -e OWNER="$(id -u):$(id -g)" -v bulma_files:/data -v ~/bulma-backups:/backup alpine sh -c 'tar xzf /backup/files-YYYY-MM-DD-HHMMSS.tgz -C /data && chown -R "$OWNER" /data'
docker compose up -d
docker compose run --rm -T app audit verify
```

The archive keeps the owner from the old machine, and the app and the expiry job cannot write to or delete files they do not own, hence the `chown`. Compose may warn that the volume `bulma_files` was not created by Compose; that is the line above, and it is harmless.

Afterwards [set `TRUST_PROXY` again](run-and-deploy.md#the-address-of-your-proxy), because the network is new. Then open a document on an entity and upload one: the audit check does not look at the files.

Test this on a separate machine before you need it.
