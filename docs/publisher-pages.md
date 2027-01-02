# Publisher pages

Every named publisher has a page at `justbooks.store/publisher/<name>/`, in
small letters, however few books it has. Other spellings of its name move there
(301), and so does the address with any capitals: `/publisher/Kubrick/` moves to
`/publisher/kubrick/`. Names that differ only in capitals are always one
publisher. Each book keeps the name it was recorded with.

## Which names are one publisher

The rules are in `tools/publishers/names.js`: names that differ only in how they
are written, or in words such as 有限公司 and Ltd, checked against the publisher
part of their ISBNs. `tools/publishers/hand.json` overrules them:

- `same`: these names are one publisher, and the first is the one shown.
- `apart`: these are never merged.

To correct a wrong merge, edit that file. The next Worker deploy, which the edit
starts, applies it.

Of the 38,784 names in git (Dec 2026), about 3,100 are another spelling. Names
that also carry a distributor (`木馬文化…出版 : 遠足文化…發行`, about 1,850) are
not taken apart: each has its own page.

## A publisher's own admin

A signed-in member can ask to run a publisher's page, with the 申請管理此頁
link under its books. The shop's admins see each claim, with the member's sign-in email and what
they wrote about themselves, under 管理 → 出版社及作者申請, and approve or
refuse it there. **Nobody can change a page before that.** A publisher can have
**several admins**, each approved on their own and all with the same rights. So
the link stays on a page that has an admin. An admin cannot remove another: each
can give up the role, and the shop can end it. What was set stays until someone
edits it. The shop's admins can edit every page. The form sends only what was
changed, so two admins who edit different things do not undo each other.

### Telling the member

When a claim is approved or refused, the member gets an email at once, and the
number on 帳戶 counts it until they open that page or press 知道了 on the line
under the tabs of 我的帳戶, which says the result. So do those refused because
another member was approved for the same author. Ending a role, and an admin's
decision on a claim of their own, tell nobody. `claim_news` holds what is not
seen yet, written in the same batch as the decision. If the email cannot be sent
the reason is in the Worker's logs, and the site still tells them. A refusal
gives no reason; the email says to reply to it.

### What the admin sets

A publisher's admin sets:

- **The name**, on the page, in 瀏覽 and in the sitemap. A name that belongs to
  another publisher is refused. Books still show the
  name they were recorded with, and `hand.json` is still how spellings are
  merged. Books that later arrive under the chosen name join that publisher.
- **The address**, `/publisher/<slug>/`, apart from the name: changing the name
  leaves it as it is. Left empty, it is made from the name. Words and numbers of
  any language, in small letters, with single `-`, `_` or `.` between them, up to 80 characters.
  Every earlier address, every chosen name and every recorded spelling move to
  it. An address that leads, or once led, to another publisher is refused,
  whatever its capitals. If
  books later arrive under a name that would give the same address, the
  publisher that chose it keeps it.
- **How to reach it**: website, email, WhatsApp, Signal, Instagram, Threads and
  Facebook, each optional. Those filled in are icons under the description. What each may
  hold, and where it leads, is in `tools/lib/contacts.js`. They are public.
- **A logo**, shrunk in the browser to a JPEG of at most 400 px on white.
- **A description** of up to 1,000 characters, which is also what search engines
  and shared links show.

They can also add books to the page, one or a list at a time, and correct those
on it: [adding-books.md](adding-books.md). Their covers, one or many at a time,
are in [covers.md](covers.md).

Authors' pages work the same way, but with one admin at most ([author-pages.md](author-pages.md)). The API
of both is `workers/search/page-admin.js`; the tables are
`publisher_claims`, `publisher_pages`, `publisher_profiles` (the address and
contacts) and `publisher_addresses` in `tools/d1/marketplace.sql`. They refer to a publisher by one of its recorded
names, so they stay with its books when the main name changes. Each edit is in
`revisions` with what was there before it, but for the logo, to undo it by hand.

瀏覽 and the sitemap are files, so a new name or address shows there after the next
site deploy. Until then their links redirect.

## How it works

`tools/d1/publishers.js` reads every book in D1 and keeps the `publishers` table
there up to date. It runs after each Worker deploy, each rebuild that syncs D1,
and each load of English titles. A publisher added in between has a page at once,
but is not merged until then.

The Worker draws the page (`publisherPage` in `workers/search/page.js`) with the
layout `tools/build-pages.js` uses for categories, years and languages. The books
are 50 a page (`/publisher/<name>/2`; the older `?page=2` moves there), each once however many records or formats it has, and
the total counts them the same way. 瀏覽 and the search count records, so their
number for a publisher can be a little higher.

This needs one route, set once in the Cloudflare dashboard:

> justbooks.store → Workers Routes → Add route
> Route `justbooks.store/publisher/*`, Worker `jimbocho-search`

Add it only after a Worker with these pages is deployed: until then the Worker
would answer 404 for the pages that exist as files. Then run **Deploy site**
once. `publish-dir.sh` checks that the route works, and only then links books to
these pages, stops writing files for the largest publishers, and lists
publishers with five or more books in `sitemap-publishers.xml`. 瀏覽 lists those
with 200 or more.

Test: `npm run test:publishers`.
