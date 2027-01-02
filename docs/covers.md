# Covers people add

Most covers come from the sources. These kinds are added on the site, and
the API of both is `workers/search/covers.js`.

- **Publishers and authors** add covers to the books on the pages they run. On a
  book's page, 上載圖片 or 更換封面 takes one picture. On their own page, 上載封面
  takes many. One with the book's ISBN in its file name goes to that book. The
  others are read by the AI of 拍照找書 (`covers: true` to `/api/recognize`, up to
  2,000 a day, counted apart from photos) and looked for among the books of that
  page only. The admin checks what was found, and chooses the book where it is
  not certain, before anything is uploaded. They may replace any cover, and add
  up to 2,000 a day.
- **Members** get 影封面 on a book without a cover, on its page and on their own
  shelf. Their photo fills a gap: they cannot replace a cover, except one they
  took themselves. It shows at once, without approval, and counts towards the
  400 changes a day.
- **拍照找書** does the same by itself: when a member's photo is of a front cover
  and leads to a book without one, or to a book they then add, the photo becomes
  its cover. The book's page says so, with 重拍封面 and 移除封面. A photo read by
  its barcode, of a back or of spines is never used. When the edges are not
  clear, or what is inside them is under 30% of the photo, nothing is sent: the
  page offers 用剛才的照片, where the member marks the corners.

- **A BookBuddy export** in 批量新增 has links to the photos its owner took of
  covers. They fill gaps only, even for someone who may replace covers, up to
  2,000 a day and apart from the 400 changes. Only BookBuddy's own storage is
  read (`PHOTO` in `covers.js` and `site/book-list.js`), through the API because
  it sends no CORS headers; links to shops and libraries are left alone. Where
  the edges found are under 60% of the photo, the whole photo is used. In a list
  that waits for approval the covers wait in `list_covers`. Importing the same
  file again adds those that did not come the first time.

A cover goes to the format with that ISBN, and to the book's other formats when
they have none or only a member's photo.

## The photo

`site/cover-crop.js` finds the four edges of the book in the photo and makes the
cover straight, in the browser. The corners can be dragged, or the whole picture
used. For 拍照找書 nobody checks the corners, so 1% is also trimmed off each side.
A photo then has its light, colour and sharpness mended (`enhance`), within
limits so that a dark or pale design stays one; a file is left as it is.

Only the finished cover is sent, drawn again as two JPEGs, so the place a
phone writes in its photos stays behind. The API also drops everything from the
JPEGs it does not need to show them.

## Landscape and square books

Covers are shown in an upright 2:3 frame, which cuts a little off most. One
that is landscape, square or nearly so (width at least 0.9 of the height) is
shown whole instead, in its own shape (`.cover.wide`), known from the picture
once it has loaded. Nothing is stored about it.

## Google's covers

The catalogue keeps the address of Google's thumbnail (`zoom=1`, 128px wide).
The book's page enlarges it by adding `w=300`, which gives the same picture.
`zoom=2` does not: of 400 covers sampled on 2 January 2027, 98 were "image not
available", 6 the same blank page and 18 a strip 48px high. With `w=300` about 8 differed, and all but 2 or 3 of those have
another shape than the thumbnail, so the page keeps the thumbnail for them.

Google also drops covers it had when the build asked: 6 of 300 sampled on
2 January 2027 were its placeholder by then. The record still names such a
cover, but the site draws one instead and offers 影封面 as for a book without.
Before it takes the photo, the API asks Google for the picture itself
(`isBlank` in `covers.js`), so nobody can replace a real cover this way. A
BookBuddy export does not fill these.

## Shown at once

The API's answers are kept for five minutes by Cloudflare and five more by the
browser, so a list asked for before the photo does not know of it. The device
that added a cover therefore remembers it for 15 minutes (`newCovers` in
`site/app.js`) and shows it over what those answers say. Other devices see it
within ten minutes.

## Taking one down

舉報 is under every cover people added. Whoever added it,
and the shop's admins, see 移除封面 instead. The admins also see new covers under
管理 → 最近新增, with one line a day for each publisher or author.
Suspending an account takes down all its covers, and hiding a book takes down
its own. What the source had comes back. Covers stay when an account is
deleted, without its name.

## Surviving a rebuild

`cover_records` says which records have which cover, and what the source had.
It is laid over the imported rows the same way as corrections
([adding-books.md](adding-books.md)). Search and book pages change at once. The
home page and other lists made by the build follow at the next rebuild. Until
then the address of a replaced cover leads to the new one.

## Space

The pictures are in D1, in `covers`: about 120 KB a book for both sizes. A
database holds up to 10 GB, and the catalogue takes about 0.6 GB. Move the
pictures to R2 well before 50,000 covers. The address of each can stay the same.

Tests: `npm run test:cover` for the photo, `npm run test:market` for the rest.
