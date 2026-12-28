# Covers people add

Most covers come from the sources. These two kinds are added on the site, and
the API of both is `workers/search/covers.js`.

- **Publishers and authors** add covers to the books on the pages they run. On a
  book's page, 上載圖片 or 更換封面 takes one picture. On their own page, 上載封面
  takes many, each with the book's ISBN in its file name. They may replace any
  cover, and add up to 2,000 a day.
- **Members** get 影封面 on a book without a cover, on its page and on their own
  shelf. Their photo fills a gap: they cannot replace a cover, except one they
  took themselves. It shows at once, without approval, and counts towards the
  400 changes a day.

A cover goes to the format with that ISBN, and to the book's other formats when
they have none or only a member's photo.

## The photo

`site/cover-crop.js` finds the four edges of the book in the photo and makes the
cover straight, in the browser. The corners can be dragged, or the whole picture
used. Only the finished cover is sent, drawn again as two JPEGs, so the place a
phone writes in its photos stays behind. The API also drops everything from the
JPEGs it does not need to show them.

## Taking one down

舉報 is under every cover people added. Whoever added it,
and the shop's admins, see 移除封面 instead. The admins also see new covers under
我的帳戶 → 管理：最近新增, with one line a day for each publisher or author.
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
