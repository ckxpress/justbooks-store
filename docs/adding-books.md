# Adding and correcting books

Members add books the catalogue lacks, one at a time or as a list, and the admins of publishers' and
authors' pages ([publisher-pages.md](publisher-pages.md),
[author-pages.md](author-pages.md)) add and correct the books on them. The code
is `workers/search/books.js`, `lists.js` and `similar.js` beside it, and `site/market.js`.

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

## Magazines

A magazine has an ISSN, not an ISBN, and its barcode begins with 977: the ISSN
without its check digit, two digits some publishers use for the issue, and a
check digit. Two or five more digits beside it may say the issue too.

- The ISBN box, and the ISBN column of a list, take either number. A list can
  also have an ISSN column. The whole barcode is better than the ISSN, since it
  may tell one issue from another.
- The number is kept in `issns` and on the record, never as its ISBN: issues
  can share one, and would become one book. Their pages are /isbn/na<number>.
- Searching for a barcode gives the issues recorded with that very barcode. If
  there are none, or an ISSN was typed, it gives every issue under the ISSN
  (`issuesOf()` in `workers/search/book.js`).
- A photo of the barcode always asks which issue it is, even if there is only one.
- Imported records with an ISSN are put in `issns` by `tools/d1/editions.js`.
- A member's book with a magazine's number is not taken for another issue of it:
  only the title and names count, as above.

## A publisher's list

上載書單, on the publisher's page, takes cells pasted from a spreadsheet, an .xlsx
or .ods file (`site/xlsx.js`) or a CSV file. A file with several sheets that list books
asks which; rows a filter hides are taken too, and counted. `site/book-list.js`
finds the columns by their names, which are on the first line or a little below
it; only 書名 is needed. 備註 is not read: in people's own lists it holds
remarks to themselves, and what is read as notes shows on the book's page. Every line is checked as above, 25 at a time,
and shown as new, already there, perhaps there, or wrong, before anything is
added. All books go under the publisher of the page, whatever the list says. A
list has up to 2,000 books, and so has a day.

A line with the ISBN of a book in the catalogue is that book even if its title is
written another way there, unless it gives another volume or the ISBN has several
books. 不是同一本，加入新書 is there for the exceptions.

### What the list knows and the catalogue does not

A line of a book the catalogue has adds no book, but fills in what the book lacks:

- **簡介**, when it has none. The sentence the site makes up from the other
  fields (推算) does not count as one, nor does a registry's 附註.
- **譯者／編者**, the people among them not yet in its authors. They go after the
  authors, with what they did as the list says it: 李家真 譯註.

Nothing already there is replaced, and the page says what will be filled in
before it is. It is only done to books recorded under the page's own names. Each
is a correction, as below: it survives a rebuild, and the shop can put it back
under 管理：最近新增. `corrections` then also holds `description`, which is not a
column of `books`: only the book's page reads it.

## A member's list

批量新增, on 我的書架 (`#/list`, `workers/search/lists.js`), takes the same from
any member: a collector's spreadsheet, mostly of books the catalogue lacks. The
file that 匯出書架 saves goes in there too. It differs from a publisher's list:

- 書名, and 作者 or 出版社, are needed for a book that is added. One the
  catalogue has needs only enough to be found.
- A missing author is saved as 佚名, a missing publisher as 不詳. Neither
  has a page, so nobody can ask to run one, and two books that both have it do
  not count as alike for that.
- A line with the ISBN of a book in the catalogue is that book, as in a
  publisher's list, and the member can say it is not.
- Old books have no ISBN. A line with the very title, and the publisher or an
  author, of a book in the catalogue counts as that book, unless the years
  differ. The member can say it is not.
- A member's first list waits for the shop's admins, under 管理 →
  書友的書單, in `list_books`, not in the catalogue. After one is approved
  their next lists go straight in, until the shop hides one of them.
- Approving adds 25 books a request, for as long as the admin's page is open;
  繼續加入 goes on with a list that was left halfway. What the catalogue got
  while the list waited is not added again.
- With 我有這些書, on by default, the whole list goes on the member's shelf:
  what the catalogue has at once, new books when they are added.
  A line with `own: false` is left off it.
- 2,000 books a day. A refused or withdrawn list does not count.
- The member sees each list, and why one was refused, on `#/list`. A decision
  counts in the dot on their picture until they look. For the admins, waiting lists count on 管理
  ("管理" in [marketplace.md](marketplace.md)).

An AI app that the member allowed to can send a list too:
[ai-connector.md](ai-connector.md).

### From BookBuddy

The CSV file that the BookBuddy app exports goes in 批量新增 as it is, or saved
again by a spreadsheet. `site/book-list.js` knows it by its headings:

- Books on the Wish List, or Previously Owned, go to the catalogue but not on
  the shelf.
- It has a line for each copy. Copies of a book are one line here, in hand if
  any of them is.
- Translator, Editor, Illustrator, Photographer and Narrator are added to the
  authors with what they did: 王強 譯. 未知作者 is nobody.
- Volume is the number in the series. Where the title is only the name of the
  series, it is added to the title too.
- Notes, Category, and when, where and for how much a book was bought are never
  sent.
- Photos of covers that the member took in BookBuddy become the covers of books
  that have none, unless they untick it. See [covers.md](covers.md).

## Corrections

更正書目資料, on a book's page, shows for the member who added the book, one at
a time or in a list, for the admin of its publisher's or one of its authors'
pages, and for the shop's admins. The admins' covers imported records and those
members added.

- Every record the page combines for that ISBN is corrected, not only the first.
- A member can correct a book they added only while every record combined for
  that ISBN is theirs. Once an import or another member has one too, it is for
  the admins. They can change its publisher and authors to any, as when adding it.
- For an admin of a page, the book must still be on a page they run afterwards,
  so nobody can move others' books to another's page.
- An ISBN can be added where there is none. It cannot be changed: it is the
  book's address, and joins its records. An ISSN can be added, changed and
  taken away.
- People with the same name share an author's page, so its admin can correct the
  books of all of them. The shop sees each correction, old and new, under
  管理 → 最近新增, and 還原 puts back what the source had. A whole list
  can be hidden there too.

### Surviving a rebuild

The sources never learn of a correction. It is kept in D1's `corrections`, with
the values it replaced, and laid over the imported row (`tools/lib/corrections.js`)
by `tools/build-sqlite.js`, which asks `/api/corrections`, and again by
`tools/d1/sync.js`. Search and book pages change at once; the home page and other
lists made by the build follow at the next rebuild.

A record that arrives later for the same ISBN is not corrected.
