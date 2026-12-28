# Adding and correcting books

Members add books the catalogue lacks, and the admins of publishers' and
authors' pages ([publisher-pages.md](publisher-pages.md),
[author-pages.md](author-pages.md)) add and correct the books on them. The code
is `workers/search/books.js`, `workers/search/similar.js` and `site/market.js`.

## The same book twice

A book with the ISBN **and** title of one in the catalogue is not added again:
the member is sent to the one that exists. Anything less certain is a question,
是否其中一本？, with up to three books and the choice to add it anyway. It is
asked everywhere a book can be added, when a book in the catalogue has

- the same ISBN under another title, or
- a title much the same (in other characters, with or without its subtitle, or
  a few characters off) **and** the same publisher or an author in common, or
- the very same title, and does not say whose it is.

It is never asked about books with two different ISBNs, which are two editions,
nor when the titles give different volume or edition numbers. An older copy of
the site, still open somewhere, does not send `ask` and is not asked.

Records already in the catalogue twice are left alone.

## A publisher's list

上載書單, on the publisher's page, takes cells pasted from a spreadsheet or a CSV
file (`site/book-list.js`; Excel's own format is not read). The first line names
the columns; only 書名 is needed. Every line is checked as above, 25 at a time,
and shown as new, already there, perhaps there, or wrong, before anything is
added. All books go under the publisher of the page, whatever the list says. A
list has up to 2,000 books, and so has a day.

## Corrections

更正書目資料, on a book's page, shows for the admin of its publisher's or one of
its authors' pages, and for the shop's admins. It covers imported records and
those members added.

- Every record the page combines for that ISBN is corrected, not only the first.
- The book must still be on a page the member runs afterwards, so nobody can
  move books to another's page.
- An ISBN can be added where there is none. It cannot be changed: it is the
  book's address, and joins its records.
- People with the same name share an author's page, so its admin can correct the
  books of all of them. The shop sees each correction, old and new, under
  我的帳戶 → 管理：最近新增, and 還原 puts back what the source had. A whole list
  can be hidden there too.

### Surviving a rebuild

The sources never learn of a correction. It is kept in D1's `corrections`, with
the values it replaced, and laid over the imported row (`tools/lib/corrections.js`)
by `tools/build-sqlite.js`, which asks `/api/corrections`, and again by
`tools/d1/sync.js`. Search and book pages change at once; the home page and other
lists made by the build follow at the next rebuild.

A record that arrives later for the same ISBN is not corrected.
