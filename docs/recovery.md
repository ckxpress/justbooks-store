# Backups, and getting the shop back

What the shop needs is with several companies. This page says what is copied
where, how to set the backup up, and what to do when one of them is lost.

| What | Where it lives | Its copy |
|---|---|---|
| Members, shelves, orders, messages, added books and covers | Cloudflare D1 | Nightly, encrypted, in the backup bucket |
| Code, catalogue sources, docs | GitHub | Weekly in the backup bucket, and any clone |
| The catalogue | Cloudflare D1 and R2 | Built again from git |
| Sign-ins | Firebase | Made again from the nightly copy, with the same ids |
| Payments and payouts | Airwallex | The shop's side of them is in the nightly copy |
| Secrets and dashboard settings | GitHub, Cloudflare, Firebase | **None.** They are entered again: [the list](#settings-that-are-in-no-file) |

`.github/workflows/backup.yml` makes the copies at about 04:17 Hong Kong time.
It is encrypted with [age](https://age-encryption.org) before it is sent, to the
public key in `tools/backup/recipient.txt`. **The other half of that key opens the
backups and nothing else does.** Keep it in two places that are neither GitHub
nor Cloudflare, such as a password manager and a drive. It never belongs in this
repository, a GitHub secret or the bucket.

Each name in `members/` is written over after 30 days, and each in `code/` after
four weeks. If backups stop, the last ones stay.

## Setting it up

1. Open a [Backblaze B2](https://www.backblaze.com/sign-up/cloud-storage)
   account, with an email address that does not depend on justbooks.store. The
   first 10 GB are free.
2. Buckets → Create a Bucket: **private**, any unused name. In its Lifecycle
   Settings choose **Keep only the last version of the file**: this is what
   makes the 30 days on the privacy page true. Note its *Endpoint*.
3. Application Keys → Add a New Application Key: only that bucket, **Write
   Only**. Someone who got into GitHub could then not read what is there.
4. GitHub → Settings → Secrets and variables → Actions → New repository secret,
   four times: `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_KEY_ID`
   (keyID) and `BACKUP_S3_KEY` (applicationKey).
5. Actions → **Back up** → Run workflow. The summary names the two files it
   stored. Then [rehearse](#rehearsing) once with the real file.

Any other storage that speaks S3 will do, if its address has the region second,
as in `s3.us-west-004.backblazeb2.com`. Then change the privacy page too.

GitHub emails the owner when a run fails. It sends nothing if runs stop, so look
at the Actions tab now and then.

To change the key, run `age-keygen -o new-key.txt` on your own computer and put
the public half in `recipient.txt`. Keep the old key for 30 days.

## Rehearsing

Do this after setting it up, and every few months. It touches nothing live.

1. Download the newest file in `members/` from the bucket.
2. In a clone of this repository, with age and Node 22.13 or later:

   ```bash
   age -d -i backup-key.txt -o members.ndjson.gz 07.ndjson.gz.age
   node --no-warnings tools/backup/restore.mjs members.ndjson.gz restored
   ```

It builds the database again, compares every row, and lists each table with its
rows. Check that the date is last night's and that the numbers of `users` and
`requests` look right. Then delete both files and the folder: they hold
everyone's details in the clear.

## When something is lost

### Data was deleted or damaged, and Cloudflare still works

Do not use the backup. D1 can go back to any minute of the last 30 days:

```bash
npx wrangler d1 time-travel restore jimbocho-search --timestamp=2027-01-02T03:00:00Z
```

Everything written since is undone, so note new orders and payments first. To
get a few rows back instead, rehearse as above and look in `restored/members.db`.

### The Cloudflare account

1. Save the newest file in `members/` and `restore.mjs` what is in it, as above.
2. Make a new account with Workers Paid, and a D1 database:
   `npx wrangler d1 create jimbocho-search --location apac`. Put its id in
   `workers/search/wrangler.toml`.
3. Load the catalogue, then the members, and only then deploy. The deploy gives
   books numbers and members usernames, which must come from the backup:

   ```bash
   npm run build:db -- --db-url ""
   node tools/build-d1.js
   sh tools/d1/import.sh jimbocho-search
   for f in restored/sql/*.sql; do
     npx wrangler d1 execute jimbocho-search --remote --yes --file="$f" || break
   done
   ```

   If one fails, start again from that file. Do not commit what `build:db`
   changed in `site/data/manifest.json`.
4. Point the site's addresses in Cloudflare at the new account (the domain's
   nameservers, at the registrar), and do [the settings](#settings-that-are-in-no-file).
   If the domain is registered with the lost account, get Cloudflare's support to
   release it first: nothing else here can replace that.
5. The Worker's address ends in the account's own name. Change it in `api` in
   `site/data/manifest.json`, in `workers/search/page.js`, and at Airwallex.
6. Make an R2 bucket for the offline catalogue, and change `db.jimbocho.app` in
   `rebuild.yml` if that domain is not back.
7. Run **Deploy API Worker**, **Rebuild catalogue** with both ticks, and
   **English titles** with *load*.
8. Members who deleted their account after the backup was made are back in it.
   Compare `users` with Firebase, and delete those who are not there.
9. Compare `payments` with Airwallex from the time of the backup on.

### GitHub, or this repository

The API goes on working. The site does too until Cloudflare's copies expire, so
be quick.

1. Take the newest copy: a clone, or a file from `code/`:

   ```bash
   git clone code.bundle justbooks-store
   ```

2. Push it to a new repository, here or elsewhere. At another company the
   workflows have to be rewritten, and the site can be served by Cloudflare:
   `sh tools/publish-dir.sh _site` builds it into `_site/`.
3. On GitHub: Settings → Pages → Source: GitHub Actions, and the custom domain.
   If the owner's name changed, so does the `www` record.
4. Enter the secrets and variables again. All can be made new where they came
   from. Make new ones even if you have the old, in case someone else does.

### Firebase

1. Make a new project as in [marketplace.md](marketplace.md#turning-it-on).
2. `firebase auth:import restored/firebase-users.json --project <new id>`.
   Members keep their ids, so their shelves and orders are still theirs.
3. Change `site/auth-config.js`, `FIREBASE_API_KEY` in
   `workers/search/wrangler.toml`, the variable `FIREBASE_PROJECT_ID` and the
   secret `FIREBASE_SERVICE_ACCOUNT`.

### The domain

An expired domain can usually be renewed by its owner for about a month. After
that anyone may take it. Both are needed: justbooks.store for the site and
staff@, jimbocho.app for the offline catalogue.

If it is gone for good, follow [domain-move.md](domain-move.md) with the new one.

### Airwallex

Delete the `AIRWALLEX_` secrets from GitHub and from the Worker: orders go on, and
buyers and sellers settle between themselves. The members' payout details are in
the database.

### The apps

Google can [replace a lost upload key](https://support.google.com/googleplay/android-developer/answer/9842756).
Apple's keys are made again on developer.apple.com ([app/README.md](../app/README.md)).

## Settings that are in no file

**GitHub**, Settings → Secrets and variables → Actions. Secrets:
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCOUNT_ID`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `AIRWALLEX_CLIENT_ID`,
`AIRWALLEX_API_KEY`, `AIRWALLEX_WEBHOOK_SECRET`, `FIREBASE_SERVICE_ACCOUNT`,
`APPLE_TEAM_ID`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_API_KEY`,
`APNS_KEY`, `APNS_KEY_ID`, and the four of the backup. Variables:
`FIREBASE_PROJECT_ID`, `ADMIN_UIDS`, `PLATFORM_FEE_PERCENT`, `AUTO_PAYOUT`, and
where used `AUTO_REFUND`, `OPEN_SIGNUP`, `AIRWALLEX_BASE`. Keep a note of the
variables' values: GitHub is the only place that has them.

**Cloudflare**, justbooks.store:

- DNS for GitHub Pages ([domain-move.md](domain-move.md)).
- Workers Routes to `jimbocho-search`: `/isbn/*`, `/book/*`, `/@*`, `/author/*`,
  `/publisher/*`, `/mcp*` and `/.well-known/oauth-*`.
- The redirect of `/terms*` to eink.justbooks.store.
- Email Routing, which forwards staff@, and Email Sending.
- Web Analytics.

**Cloudflare**, jimbocho.app: the redirect to justbooks.store, and
`db.jimbocho.app` as the R2 bucket's own domain, with its CORS policy.

**Firebase**: the sign-in method, the authorized domain, and the service account
([marketplace.md](marketplace.md)).

**Airwallex**: the API key and the webhook ([marketplace.md](marketplace.md#fps-payments-airwallex)).
