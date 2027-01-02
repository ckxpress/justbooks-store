# Author pages

Every named author has a page at `justbooks.store/author/<name>/`, in small
letters, however few books they have. A book by several people is on the page of
each. Other spellings of a name, and its address with any capitals, move to its
page (301). Each book still shows its authors as they were recorded.

## Who a book's authors are

A book has one line for all of them. `site/author-names.js` takes it apart: it
splits co-authors, puts back names that hold a comma (`ABC Co., Ltd.`,
`Beethoven, Ludwig van, 1770-1827`), and leaves out what is not the name, such
as 等, 編寫, `illustrated by` and dates. 佚名, Various and the like get no page.
Translators and illustrators whom a source lists as authors have pages too.

## Which names are one author

The rules are in `tools/authors/names.js`: names that differ only in how they
are written, a role left on the end (王文華文) and a translated name with or
without the original in brackets. Of the 222,000 names in git (Dec 2026), about
6,500 are another spelling.

Nothing in the catalogue tells two people with the same name apart, so they
share a page. The exception is where a library added a note, 陳大為 (法律),
which has its own.

`tools/authors/hand.json` overrules the rules:

- `same`: these names are one author, and the first is the one shown.
- `apart`: these are never merged.

The next Worker deploy, which editing that file starts, applies it.

## An author's own page

An author, or someone acting for them, can ask to run their page with the
申請管理此頁 link under its books. It works as for publishers
([publisher-pages.md](publisher-pages.md#a-publishers-own-admin)): the shop's
admins approve each claim under 管理 → 出版社及作者申請, **nobody can
change a page before that**, and a page has **one admin at most**, besides the
shop's: once a claim is approved, the others waiting for that author are
refused, and nobody can claim the page until the admin gives up the role or the
shop ends it.

An author's admin sets the **name**, the **address** (`/author/<slug>/`), a
**photo** (cut square in the browser, a JPEG of 400 px), a **description** of up
to 1,000 characters and **how to reach them** (website, email, WhatsApp,
Signal, Instagram, Threads and Facebook). The rules for each are the publishers'. Two
things differ:

- **People with the same name share a page**, so one of them would run it for
  all. The form asks the member to say so, and whoever approves should look at
  the books first. A page cannot be split yet.
- **What is set is about a person**, so it goes when the member who set it
  deletes their account: name, photo, description, contacts, every address they
  chose or a chosen name gave, and the text in `revisions`. `author_pages.uid`
  says whose it is.

They can also add books and correct those on the page
([adding-books.md](adding-books.md)), and add their covers
([covers.md](covers.md)). That reaches the books of everyone with
the name, another reason to look at them before approving.

The tables are `author_claims`, `author_pages`, `author_profiles` (the address
and contacts) and `author_addresses` in `tools/d1/marketplace.sql`.

### The author's own member page

Who runs a page is not shown, as `/privacy` says. The member can choose to show
it, with the switch under 我管理的作者頁面 in 我的帳戶. Their own page then has a
作者 tag that leads to the author's, which has a 書友 tag that leads back. It is
off until they turn it on, as some run a page for someone else, and it ends with
the role. `shown_authors` holds who did. Publishers have no such link.

## How it works

There is no column to look an author up by. The Worker
(`workers/search/author.js`) finds the books whose author line may have the
name with the search index, then reads each line. So a book added a moment ago
is on its authors' pages at once.

`tools/d1/authors.js` keeps the `authors` table in D1, which has only the names
with several spellings, five or more books, or an address that lost part of the
name (`Viction:ary`). It runs after each Worker deploy, each rebuild that syncs
D1, and each load of English titles. Until then a new name in the last group
has no page, and a new spelling has one of its own.

This needs one route, set once in the Cloudflare dashboard:

> justbooks.store → Workers Routes → Add route
> Route `justbooks.store/author/*`, Worker `jimbocho-search`

Then run **Deploy site** once. `publish-dir.sh` checks that the route works, and
only then links authors to these pages and lists those with five or more books
in `sitemap-authors-1.xml`. Until then an author's name is a search, as before.
瀏覽 lists authors with 100 or more.

Test: `npm run test:authors`.
