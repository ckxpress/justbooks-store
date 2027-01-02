# The marketplace

Jimbocho is becoming a place to pass secondhand books on: anyone, a reader or
a bookshop, can list the copies they have, for sale or free, and ask for
copies other people list. Jimbocho holds no stock. For now it holds no money
either. Buyer and seller agree payment between themselves (FPS, PayMe)
in the request's messages, and the seller sends the book by SF to the buyer's
順豐自提點. There are no meet-ups, and it is Hong Kong only.

Design and decisions: [Live catalogue design doc](https://claude.ai/artifact/3b2ZBZoPyBk67z5wZ9XPBm).

## What a person can do

| | Where |
|---|---|
| Sign in with a 6-digit code sent by email (no password) | 帳戶 in the menu → `#/signin` |
| Set a picture, and choose a username, once ([usernames.md](usernames.md)) | `#/me` |
| Set a display name, phone and 順豐自提點 (found by address, area or number) | `#/me` |
| Add a book the catalogue lacks, searchable at once | photograph it (camera icon): with no match, the form appears under the photo, filled in. From a shelf photo, `#/add` |
| Add an English book without typing it | the same, but when its ISBN starts 978-0, 978-1 or 979-8, or its title is in English, the details come from Open Library to be checked first (`GET /api/lookup`, `lookup.js`). 200 a day per member; the search box never asks it |
| See all trades, or only 出售 / 買入, as a grid or a list | 交易 tab next to 我的帳戶 → `#/requests`, `?show=sold`, `?show=bought` |
| List a copy: price (0 = free), condition (needs a mobile, and an FPS account name for a priced copy) | `#/shelf` → 放售 under the book, which opens the form on its page, or 放售 beside 已在我的書架 on the page itself. Someone already selling the book is shown that listing instead |
| List a book just photographed | one book: 放售這本書 over its page, where the photo led. Several: 放售 under each book once it is on the shelf, with the form in the list. The price is asked only after that tap |
| Change the price, condition or note of a listed copy, until someone orders it | `#/me` → 我放售的書 → 更改, or the book page |
| See who has a copy | any book page → 書友手上的這本書 |
| Buy or take a copy at once, then talk and settle | book page → 購買 / 免費索取 → `#/request/<id>` |
| Take a book off sale and keep it: it stays on 我的書架, and joins it if it was not there | `#/me` → 我放售的書 → 停止放售, or the book page |
| Say a sold book is gone: cancels the order, unlists the copy | order page → 這本書已沒有了 |
| Connect Claude or another AI app ([ai-connector.md](ai-connector.md)) | `#/me` → 連接 AI 助手 |
| Delete the account, for good | `#/me` → 刪除帳戶; explained at `/delete-account` |
| Report a member, listing, order or added book; block a member | their page, the book page, the order |
| Ask to run a publisher's page, and then set its name, logo and description ([publisher-pages.md](publisher-pages.md)) | the publisher's page |
| The same for an author: name, photo and description ([author-pages.md](author-pages.md)) | the author's page |
| Approve or refuse those claims (admins) | 管理 tab → `#/admin` → 出版社及作者申請 |
| Hide a book or copy, suspend an account (admins) | 管理 tab → `#/admin` |

Buying is direct: there is no seller approval. Pressing 購買 places the
order (**accepted**) and reserves the copy in one D1 batch, so two buyers
pressing at once cannot both get it. It then goes **accepted → posted →
received**, or ends cancelled. The seller sees the buyer's mobile from
the start, which SF needs for the parcel. The buyer is not sent the seller's
(it is also their FPS number); they write through the order's messages. Email
addresses are never shown.

A buyer needs a phone and a 順豐自提點 (`sf_points` table, `sf_point` on
`PATCH /api/me`) before ordering. Only the seller sees it, as `ship_to` on the
order, and only while the order is open. The list of points is
`site/data/sf-points.json`, built by hand from the PDFs SF publishes
(`tools/fetch-sf-points.py`, which says how old each is); the search
(`site/sf-points.js`) runs in the browser, so what someone types about where
they live is not sent anywhere. The locker list lags SF's, so a well-formed
number that is not on it is accepted and shown as unlisted.

A listed copy can be edited (`PATCH /api/copies/:id`) only while nobody has
ordered it, so an order keeps the price and condition it was placed at. The
buyer's page sends what it was showing (`seen` on `POST /api/requests`); if the
seller has changed it since, the order is refused and the page reloads. An
order that is cancelled or lapses frees the copy to be edited again.

**停止放售** is `PATCH /api/copies/:id` with `{ status: 'gone', keep: true }`. If
someone has ordered the copy meanwhile it is refused, and the order stands.

The seller can press **這本書已沒有了** (`POST /api/requests/:id/gone`, or
`PATCH /api/copies/:id` with status `gone`) until the book is posted: the
order is cancelled, the copy unlisted, and a paid order goes to 待退款.

Requests made before buying went direct (**asked**) can still be accepted or
declined; a new order on the same copy declines them.

## The dot for order updates

A dot in the accent color shows on the member's picture and on the 交易 tab,
with the number of such orders in it, and on the order in the list, when the
order's status changed and not by their own doing: a new (paid) order, posted,
received, cancelled, lapsed, money sent or refunded. Messages do not count.
While there is such a number on the tab, it replaces the grey count of open
orders.

The number goes once the 交易 tab has shown those orders, or the member opens
them. They come first in the list, whatever their date, and keep their dots
until the list is drawn again. A payout or refund does not touch the order's
own status or date, so the list shows the payment's status too.

`order_news` holds one row for each member and order until then.
`workers/search/news.js` writes it in the same batch as the change;
`GET /api/requests/:id` and `POST /api/requests/seen` delete it, and `GET /api/me/news` counts them. The
site asks when it opens, and as the reader moves about or comes back to it, at
most once a minute. The number on the picture also counts decisions on the
member's lists of books ([adding-books.md](adding-books.md)) and on their claims
to pages ([publisher-pages.md](publisher-pages.md#telling-the-member)).

## 管理: the admins' dot, and what waits

For an admin the number on the picture also counts what came to 管理 since they
last looked there: members who used up the day's photos, reports, members' lists, claims to publishers' and authors'
pages, and payouts or refunds to make by hand. The 管理 tab shows the same number
in mint. Opening the tab clears it (`admin_seen`, one row an admin), and the tab
then shows in grey how many still wait. `workers/search/admin-items.js` counts
them. A refund Airwallex is working on does not count; a book posted 14 days ago
and never confirmed does, from its 14th day.

### A member who used up the day's photos

拍照找書 reads 60 photos a day for each member (`DAILY_PHOTOS` in
`workers/search/recognize.js`). The day ends at 8 in the morning in Hong Kong.
With the 60th, every admin is told at once: by email, on their iPhone if they
turned notifications on, and by the dot. The email and 管理 give the member's
username and email; the iPhone notice only the display name, as it passes
through Apple. 管理 lists the member on top, and
one press on 再加 60 張 gives them 60 more for that day. If they use those too,
the admins are told again. Nobody has to answer: what waits is gone at the
reset. `workers/search/photo-cap.js` does this, in `photo_caps`. The covers that
a page's admin has read count apart and are not part of it.

## The daily email

At 8 in the morning in Hong Kong (`crons` in `wrangler.toml`),
`workers/search/daily-mail.js` writes to each active member who has something to
do, and to nobody else:

- a seller with a book to post (paid, or free), or an old request to answer;
- a buyer with a book that was posted and that they have not marked 已收到;
- an admin with anything waiting on 管理, new or not.

Orders not paid yet are left out: they lapse in 30 minutes. The email names the
books and links to each order, and says nothing about the other person.
`daily_mail` keeps the day of each member's last one, so nobody gets two.

It is sent by [Cloudflare Email Service](https://developers.cloudflare.com/email-service/)
from staff@justbooks.store, which needs Workers Paid (3,000 emails a month
included) and one step by hand: Cloudflare → Compute → Email Service → Email
Sending → **Onboard Domain** → justbooks.store. Until then nothing is sent and the
cron run shows as failed in the Worker's logs.

## The daily totals

The same run sends PostHog one `daily_totals` event for the day that just ended
in Hong Kong (`workers/search/totals.js`): members, books on shelves, books and
covers, sellers, orders and sales, each as one number for the whole site. The
KPI dashboard there draws them, beside the visits that `site/analytics.js`
counts. `totals_sent` keeps the days that were sent, so a missed one is sent the
next morning. The first run sends every day since the first member, without the
four numbers the database has no history of (`NOW` in that file).

## How it fits together

```
browser ── Firebase Auth REST ──► ID token
   │
   └──► Worker (workers/search) ──► D1 jimbocho-search
          /api/search          catalogue search, as before
          /api/me, /api/books, /api/copies,
          /api/requests, /api/admin/*        marketplace
```

- `site/market.js` is the UI. It talks to Firebase's REST API directly, with
  no SDK. `site/auth-config.js` holds the public Firebase config; while it is
  empty the marketplace is hidden and the site is exactly the catalogue.
- `workers/search/auth.js` verifies Firebase ID tokens with WebCrypto against
  Google's published keys. `market.js` is the API; `record.js` turns a typed
  book into a catalogue row using the importers' own normaliser and the
  site's tokenizer.
- `tools/d1/marketplace.sql` holds the tables. A book someone adds goes into
  `books` and `books_fts` with dataset `community` and a rowid from 10^12, so
  it is searchable the moment it is saved. `tools/d1/sync.js` leaves those
  rows alone, and `tools/d1/import.sh` refuses a full re-import that would
  drop them. [adding-books.md](adding-books.md) has the rules: the same book
  twice, publishers' lists, and corrections. Covers people add are in
  [covers.md](covers.md).
- Every write is logged in `revisions`: the moderation trail, and the
  per-account limit of 400 writes a day.

## Turning it on

1. **Firebase** (free Spark plan is enough for email link):
   create a project; Authentication → Sign-in method → Email/Password →
   enable **Email link (passwordless sign-in)**; Settings → Authorized domains
   → add `justbooks.store`. (The action URL can stay Firebase's default: its
   handler sends the reader back to the page that asked for the link.) Then copy the web app's `apiKey`
   and `projectId` into `site/auth-config.js`.
2. **Cloudflare**: give the `CLOUDFLARE_API_TOKEN` repository secret
   *Account → Workers Scripts : Edit* as well as D1 : Edit. Workers Paid
   (US$5/month) is recommended before real traffic: book pages and
   marketplace reads add D1 row reads.
3. **GitHub** → Settings → Secrets and variables → Actions → Variables:
   `FIREBASE_PROJECT_ID` = the project id, and `ADMIN_UIDS` = your Firebase
   uid (shown in Firebase → Authentication → Users after you first sign in).
4. Merge. `worker.yml` runs the tests, creates the tables and deploys the
   Worker; `deploy.yml` publishes the site.

## FPS payments (Airwallex)

When the Worker has Airwallex keys, a priced copy is paid for through
Jimbocho by FPS. Free copies, and everything when the keys are absent, work
as before: the two people settle between themselves.

1. Listing a priced copy needs a **手機號碼** on 我的帳戶 and a
   **收款戶口名稱**, which Airwallex requires for every payout. The name is
   asked for once, in the listing form of the first book with a price, and
   can then be corrected on 我的帳戶. The one mobile is for the courier and for FPS; the country code
   starts at +852 and can be changed, and with +852 the number must be a Hong
   Kong mobile (8 digits, starting 4-9). Members who saved a different FPS
   (another number, an email, an FPS ID) when it had its own field are still
   paid there until they tick 改用上面的手機號碼收款.
   A buyer orders.
   An order not paid within **30 minutes** lapses: it is cancelled and the
   copy freed the next time anyone opens the book page or tries to buy it
   (no timer). Each new QR restarts the 30 minutes.
2. Buyer taps **以 FPS 付款**. The Worker creates an Airwallex PaymentIntent
   (HKD, the copy's price) and confirms it as an FPS web QR; the page draws
   it (`site/vendor/qrcode.js`, MIT) and offers it as an image for paying
   from the same phone. A QR lasts 10 minutes; tapping again makes a new one
   for the same intent.
3. Airwallex calls `POST /api/airwallex/webhook` with
   `payment_intent.succeeded`; the page also polls, and the Worker asks
   Airwallex directly, in case the webhook is late. The seller can mark the
   book posted only once it is paid.
4. Buyer confirms receipt → the payment is **待轉賬給賣家**. An admin sees it
   under 管理 → 待轉賬／退款, with the seller's FPS and the amount
   less `PLATFORM_FEE_PERCENT`, pays it from Airwallex, and records it.
5. Cancelled after paying, or a QR paid after cancelling → **待退款**, and the
   Worker refunds the buyer at once (below). Books posted 14 days ago and never confirmed show there too.

**Shipping.** The buyer pays it, to SF: the seller sends the parcel 到付 and
the buyer pays SF's price when collecting it, for free books too. The site
charges nothing for it; the book page, the question before ordering, the order,
the listing form and `/member-terms` say so.

**Automatic payouts.** With the repository variable `AUTO_PAYOUT` = `1`, the
buyer's 確認收到 makes the Worker pay the seller straight away: an Airwallex
transfer (`/api/v1/transfers/create`, LOCAL, FPS) of the amount less the fee,
from the HKD wallet, to the seller's FPS (`fps_identifier` for a 7 or 9 digit
ID, `phone_number` +852-nnnnnnnn for a mobile (or its own country code), `email_address`). The transfer's
request id is `payout-<payment id>`, so a retry cannot pay twice. The payment
becomes 已轉賬 with `settled_ref` `airwallex:<transfer id>`. If Airwallex
refuses (not enough balance — FPS takings settle T+1 —, a key without
transfer access, a bad FPS ID), the payment stays on the admin list with the
reason and a 以 Airwallex 轉賬 button to try again; paying by hand still works.
The API key then needs Payouts access (create and read transfers) as well as
Payment Acceptance.

**Automatic refunds.** `workers/search/refunds.js`, on wherever payments are;
the repository variable `AUTO_REFUND` = `0` turns it off. A cancelled order that
was paid is refunded in full with `POST /api/v1/pa/refunds/create`, which sends
the money back the way it came, and Airwallex charges the shop a fee for each
one. The payment becomes 已退款 once Airwallex says `ACCEPTED`, with
`settled_ref` `airwallex:<refund id>`. If it says `FAILED`, even after that, or
refuses, the payment is on the admin list as 待退款 with the reason and a
以 Airwallex 退款 button; refunding by hand still works. A refund draws on
takings not yet settled or on the HKD wallet, and one of the two must cover it.

- It cannot be sent twice: Airwallex is asked first what it has refunded of the
  payment, the request id (`refund-<payment id>-<failed so far>`) stays the same
  until a refund has failed, and Airwallex refunds no more than was paid.
- Refunds owed from before this was built are not sent by themselves, since one
  may have been paid by hand already; the admin presses the button.
- A book posted 14 days ago and never confirmed is still refunded by hand.
- The API key needs Payment Acceptance write access, as for taking payments.

**The name on bank records.** The Worker sends "Just Books" (`STATEMENT_NAME`
in `pay.js`) as the payment's `descriptor` and at the start of each payout's
`reference`. That does not replace the other party's name:

- Buyer paying: Airwallex's
  [FPS page](https://www.airwallex.com/docs/payments/payment-methods/apac/fps)
  says "Airwallex (Hong Kong) Limited will appear as the recipient", so the
  descriptor cannot change the payee.
- Seller being paid: the payer is the Airwallex account owner by default.
  Another payer name needs Pay On Behalf Of, which Airwallex
  [approves case by case](https://www.airwallex.com/docs/payouts/transfers/create-a-transfer).
  Whether the reference is shown depends on the seller's bank.

Setup:

1. Airwallex → Developer → API keys: create a key with Payment Acceptance
   access. Make sure FPS is enabled as a payment method.
2. Airwallex → Developer → Webhooks: add
   `https://jimbocho-search.likerland.workers.dev/api/airwallex/webhook`
   for `payment_intent.succeeded`, `refund.accepted`, `refund.settled` and
   `refund.failed`, and copy its secret. Without the refund events the Worker
   still learns how a refund went, but only when an admin opens the list.
3. GitHub → Settings → Secrets and variables → Actions → **Secrets**:
   `AIRWALLEX_CLIENT_ID`, `AIRWALLEX_API_KEY`, `AIRWALLEX_WEBHOOK_SECRET`.
   **Variables** (optional): `PLATFORM_FEE_PERCENT` (default 0), and
   `AIRWALLEX_BASE` = `https://api-demo.airwallex.com` to try the sandbox.
4. Re-run the *Deploy API Worker* workflow. Its summary says whether
   payments are on.

## 我的書架 and the ranking

The shelf lives in the `shelves` table (`GET /api/me/shelf`, `POST
/api/me/shelf/merge`, `PUT`/`DELETE /api/me/shelf/:id`) and is read from there
on each page load; the page keeps it in memory only. Adding a book needs an
account, so ＋ sends a signed-out reader to sign in. A shelf left in a
browser from before (localStorage `shelf.owned`, or carried from jimbocho.app)
is merged into the account at the next signed-in load and then removed.
Writes are optimistic and undone with a message if the API refuses them.
A book bought here joins the buyer's shelf when they press 已收到, unless they
have it there already, and `POST /api/requests/:id/received` then answers with
it as `shelf`. Orders finished before that was built were caught up once
(`tools/d1/shelve-bought.sql`). If the book is on the
seller's shelf, the order (its page, and its row in 交易) asks them whether it
should leave the shelf too; the copy itself always goes off sale. The answer
(`POST /api/requests/:id/sold`, `sold.js`) is remembered in `after_sale` and
later sales follow it without asking; the order then says what was done. 我的帳戶
→ 書賣出後 changes it, or goes back to asking (`after_sale` on `PATCH
/api/me`). Orders finished before this was built are not asked about.
With sign-in not configured (local `npm start` without auth-config), the
shelf falls back to localStorage.

A member's shelf is on their public page (`GET /api/users/:key/shelf`, 50 books
at a time), without the prices they noted. The page is one list: the books they
have for sale first, one card a book with the price and condition of each copy
(`copies` of `GET /api/users/:key`, each with its `book`), then the rest of the
shelf (`?unlisted=1`), so no book is there twice. When there are both, 全部 / 放售 / 收藏 over them
shows one kind; the choice is in the address (`?show=sale`, `?show=shelf`). A book for sale does
not say its format: often the only record is the e-book's, and the copy is on
paper. A member can turn the shelf off in 我的帳戶
(`shelf_private` on `PATCH /api/me`, a row in `private_shelves`); the API then
refuses the shelf to everyone else, and the page says nothing about it. A
private shelf still counts in the ranking, which names nobody.

The default ranking counts, per book, the distinct readers who have it on
their shelf or have a copy listed (available or reserved).

## Sign-in emails with a code

A link in an email opens in the browser, not in the app or the Home Screen app
that asked for it. So the email carries a 6-digit code, and no link, to type
into the page or app that asked.

- `POST /api/signin-email` (`{ email, invite }`) does the invite check below,
  then sends the email from staff@justbooks.store and returns an `id` that
  only the asking page holds. `POST /api/signin-code` (`{ id, code }`) swaps a
  right code for a one-time Firebase `oobCode`, and the page signs in with it
  as it would with the one in a link. Accounts are the same Firebase users
  either way.
- A code lasts 10 minutes, works once and allows 5 tries. An address is sent
  at most 5 an hour and 10 a day. Codes and ids are stored only as hashes
  (`signin_codes`), for a day.
- Whenever the Worker cannot send one (not set up, over a limit, Google or
  Cloudflare failing), it answers `{ sent: false }` and the site asks Firebase
  for its own email, with a link only. The reason is in the Worker's logs.

It is off until both of these are done:

1. **Cloudflare**: onboard justbooks.store, as for [the daily email](#the-daily-email).
2. **Google Cloud**, project `justbooks-store` → IAM & Admin → Service
   Accounts → create one with only the role **Firebase Authentication Admin** →
   Keys → Add key → JSON. Save the whole file as the repository secret
   `FIREBASE_SERVICE_ACCOUNT`, then run the *Deploy API Worker* workflow.

To go back to Firebase's email, delete the secret from GitHub and from the
Worker (Settings → Variables and Secrets).

## Changing the email

我的帳戶 → 更改, beside the email. An account is its Firebase uid, so the shelf, listings,
orders and username are not touched: only the address on the Firebase user and
in `users` changes (`workers/search/change-email.js`).

- `POST /api/me/email` (`{ email }`) sends a 6-digit code to the new address,
  within the same limits as the sign-in codes. An address that has an account
  is refused; two accounts are never joined. `POST /api/me/email/code`
  (`{ id, code }`) makes the change. Such a code only works for the member who
  asked, and not to sign in.
- The old address is not asked to agree, as people also change because they
  lost it. It is sent a notice afterwards, and `revisions` (`user.email`) keeps
  it, so an admin can undo a change the member did not make.
- Firebase ends all sign-ins of the account. The page that made the change
  signs in again by itself; other devices need the new address.
- It needs the setup above: with no service account there is no fallback, and
  the page says to try later.

## Invite-only sign-up

A new account needs an invite. Before the sign-in email is sent,
`POST /api/signin-email` (or `/api/signin-check`, which only checks) looks at
`{ email, invite }`; an address that is not a member's, with no unused invite,
gets 403 and the page says the shop is invite only instead of sending anything. That answer reveals whether an
address is a member's, so one connection gets 20 of either per clock hour, then
429 (`signin_checks`).

The check is a courtesy, not the lock: Firebase itself would send an email to
anyone, but the Worker only creates a member (`users` row) for an admin, or
for a request that carries an unused invite code in `x-invite`; anyone else
gets 403 `invite only`, and the site signs them out with an explanation.

Each member can make 1 invite (`GET`/`POST /api/me/invites`, `DELETE
/api/me/invites/:code` withdraws an unused one); admins have no limit. (It was 3
until 2026-12-27; invites made before then still work.) A link
is `https://justbooks.store/#/invite/<code>`: the site keeps the code, sends
the reader to sign in, and also puts it in the link of Firebase's sign-in email
(`?invite=`) in case that is opened in another browser. Existing members are
unaffected. Repository variable `OPEN_SIGNUP` = `1` lets anyone join again.

## The app stores' reviewers

They cannot open our sign-in email, so the sign-in page has a small
**App reviewer sign-in** that takes a password (Firebase's email link needs the
password provider on anyway). To make their account:

1. Invite an address you can read, sign in with the email it gets, and fill in
   the profile. Joining by email is what marks the address as verified, and
   the Worker refuses one that is not.
2. Firebase console → Authentication → Users → that address → Reset password,
   and choose one from the email it sends.
3. Put the address and password in each store's review notes, nowhere else.

A reviewer may delete the account to test that. Then make it again.

## Terms, reports and blocks

`safety.js`. Both app stores ask for these wherever strangers write to each other.

- **Words** (`workers/search/words.js`): a short list of slurs and abuse, refused
  with `offensive words` in names, usernames, profiles, notes and messages.
  Titles are not checked. Text saved before stays until it is changed.
- **Terms** (`/member-terms`; Cloudflare sends `/terms` to eink.justbooks.store): `write()` refuses with `accept the terms first` until
  the member has agreed to the version in `TERMS`. The site then shows a sheet,
  records the answer (`POST /api/me/terms`) and tries again. A new `TERMS` date
  asks everyone again.
- **Reports** (`POST /api/reports`): a member, a listing, an order (with its
  messages), or a book a member added. They wait on `#/admin` → 舉報 for an
  admin, who hides the content, suspends the account, or closes the report.
  Nothing is hidden automatically, and nobody is emailed.
- **Blocks** (`PUT`/`DELETE /api/me/blocks/:uid`): the site hides that member's
  listings from the one who blocked them, neither can order from the other, and
  messages stop except on an order still under way.

## Deleting an account

`DELETE /api/me` (`delete-account.js`, whose header lists what goes and what
stays). Refused while an order is open or money is owed, for admins (take the
uid out of `ADMIN_UIDS` first) and for suspended members. The Worker asks
Firebase to delete the sign-in with the member's own token, then empties
everything else in one batch; Firebase may want a fresh sign-in first, and the
page then offers one. Both app stores require this, and Google Play also the
public page `/delete-account`.

## Testing

```sh
npm run test:market   # the whole API flow on node:sqlite, real RS256 tokens (Node 22+)
npm run test:sf       # the 順豐自提點 search and its list
npm run test:worker   # the search API's metering, as before
```

## Not yet

- Automatic payouts to sellers (made by hand from Airwallex for now).
- Community books reach the R2 database, and so offline use and the static
  browse pages, only once the nightly export exists. Search and book pages
  have them at once.
- 我的書架 and listed copies are still separate: putting a book on the shelf
  never asks for a price, and only a listed copy (`copies`) can be bought. The
  shelf's 「放售」 opens the listing form, which asks for it. Prices noted on
  shelves before this are kept, private, and fill in that form.
