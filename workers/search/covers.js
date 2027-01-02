/**
 * Covers people add: the admins of publishers' and authors' pages for the
 * books on them, and any member, with a photo, for a book that has none, also
 * many at once with a list of books that has them (lists.js).
 * docs/covers.md says who may replace or remove what.
 *
 * A cover is two JPEGs in D1, one for lists and one for the book's page.
 * `books.cover` holds the address of the small one, so everything that shows
 * covers shows these too. `cover_records` says which records were given it and
 * what they had before.
 *
 * `write` and `newId` are market.js's, passed in as to the other modules.
 */
import BookUrl from '../../site/book-url.js';
import { findBook } from './book.js';
import { runsPageOf } from './page-admin.js';

/** Covers the admin of a page may add in a rolling day. They do not count
 * towards DAILY_WRITES, which a publisher's first upload would use up. */
export const PAGE_COVERS_DAILY = 2000;
/** The action of those, for write() to leave out of its count. */
export const PAGE_COVER = 'cover.page';
/** The same for covers that come with a member's list. */
export const LIST_COVER = 'cover.list';

/* The site sends 1,000 px on the long side, about 150 KB, and 320 px across. */
const LARGE_BYTES = 600 * 1024;
const SMALL_BYTES = 120 * 1024;
export const COVER_BODY = Math.ceil((LARGE_BYTES + SMALL_BYTES) / 3) * 4 + 1024;
const SIDE_MIN = 100;
const SIDE_MAX = 2000;

const DIR = '/api/covers/';
const OURS = /\/api\/covers\/([0-9a-z]+)\.jpg$/;

class CoverError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const now = () => new Date().toISOString();
const holes = (list) => list.map(() => '?').join(',');
const all = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);
const idIn = (url) => (OURS.exec(url || '') || [])[1] || '';

/* ------------------------------------------------------------------ the picture */

/**
 * The JPEG in `base64` without what a camera writes beside the picture, such
 * as where it was taken. The site's own pictures have none of that, but the
 * picture becomes public, so it does not rest on the site alone.
 */
export function cleanJpeg(base64, most) {
  let raw;
  try { raw = atob(String(base64 || '')); } catch (err) { raw = ''; }
  if (raw.length > most) throw new CoverError(413, 'the picture is too large');
  const b = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  const wrong = new CoverError(400, 'the picture should be a JPEG');
  if (b[0] !== 0xff || b[1] !== 0xd8) throw wrong;
  const kept = [raw.slice(0, 2)];
  let size = null;
  for (let at = 2; ;) {
    if (b[at] !== 0xff || at + 4 > b.length) throw wrong;
    const kind = b[at + 1];
    const end = at + 2 + ((b[at + 2] << 8) | b[at + 3]);
    if (end < at + 4 || end > b.length) throw wrong;
    // SOF0 to SOF15, but for the three that are other tables.
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) {
      size = { height: (b[at + 5] << 8) | b[at + 6], width: (b[at + 7] << 8) | b[at + 8] };
    }
    if (kind === 0xda) {
      // The picture itself, up to its end: some phones put more after that.
      const last = raw.indexOf('\xff\xd9', end);
      if (last === -1 || !size) throw wrong;
      kept.push(raw.slice(at, last + 2));
      return { jpeg: btoa(kept.join('')), ...size };
    }
    // APP1 to APP15 and comments; APP0 only says that it is a JPEG.
    if (!(kind >= 0xe1 && kind <= 0xef) && kind !== 0xfe) kept.push(raw.slice(at, end));
    at = end;
  }
}

function pictureOf(input) {
  const large = cleanJpeg(input.image, LARGE_BYTES);
  const small = cleanJpeg(input.small, SMALL_BYTES);
  for (const { width, height } of [large, small]) {
    if (Math.min(width, height) < SIDE_MIN) throw new CoverError(400, 'the picture is too small');
    if (Math.max(width, height) > SIDE_MAX) throw new CoverError(413, 'the picture is too large');
  }
  return { large: large.jpeg, small: small.jpeg };
}

/* Where BookBuddy keeps the photos its users take: PHOTO in site/book-list.js. */
const PHOTO = /^https?:\/\/(s3\.amazonaws\.com\/kimicoapps-bookbuddy\/[\w-]{1,80}(?:\.\w{1,5})?)$/;
const PHOTO_BYTES = 5 * 1024 * 1024;

/**
 * POST /api/lists/picture { url }: a member's photo in BookBuddy, as `image` in
 * base64. Their browser cannot read it from there itself (no CORS), and is what
 * makes a cover of it. Nothing else is fetched, or this would fetch anything.
 */
export async function photoOf({ env, user }, input) {
  if (user.status !== 'active') throw new CoverError(403, 'this account is suspended');
  const [, where] = PHOTO.exec(String(input.url || '')) || [];
  if (!where) throw new CoverError(400, 'not a picture of BookBuddy');
  let res;
  try { res = await (env.__photoFetch || fetch)('https://' + where, { redirect: 'manual' }); } catch (err) { res = null; }
  if (!res || res.status >= 500) throw new CoverError(502, 'the picture did not come');
  if (!res.ok) throw new CoverError(404, 'no such picture');
  if (Number(res.headers.get('content-length') || 0) > PHOTO_BYTES) throw new CoverError(413, 'the picture is too large');
  const b = new Uint8Array(await res.arrayBuffer());
  if (b.length > PHOTO_BYTES) throw new CoverError(413, 'the picture is too large');
  let raw = '';
  for (let at = 0; at < b.length; at += 8192) raw += String.fromCharCode(...b.subarray(at, at + 8192));
  return { image: btoa(raw) };
}

/** GET /api/covers/<id>.jpg, or <id>-L.jpg for the large one. */
export async function coverImage(env, name) {
  const [, id, large] = /^([0-9a-z]+)(-L)?\.jpg$/.exec(name) || [];
  const cover = id && await env.DB.prepare(`SELECT book, ${large ? 'large' : 'small'} AS jpeg FROM covers WHERE id = ?`).bind(id).first();
  if (cover && cover.jpeg) {
    return new Response(Uint8Array.from(atob(cover.jpeg), (c) => c.charCodeAt(0)), {
      headers: {
        'content-type': 'image/jpeg',
        'x-content-type-options': 'nosniff',
        // Not for good: one that is taken down should go from browsers too.
        'cache-control': 'public, max-age=86400',
      },
    });
  }
  // Replaced or removed. Lists made by the build name it until the next one,
  // so they are sent to what the book has now.
  const has = cover && await env.DB.prepare('SELECT cover FROM books WHERE id = ?').bind(cover.book).first('cover');
  return /^https:\/\//.test(has || '') && idIn(has) !== id
    ? new Response(null, { status: 302, headers: { location: has, 'cache-control': 'no-store' } })
    : new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
}

/* ------------------------------------------------------------------ Google's blanks */

const GOOGLE = /^https:\/\/books\.google\.com\/books\/content\?/;
/* What Google sends for a book it has no cover of: GB_PLACEHOLDERS in site/app.js. */
const BLANKS = ['128x170', '128x184'];

/** Width x height of a PNG or a JPEG, or ''. */
function sizeIn(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b.length > 24) {
    const v = new DataView(b.buffer, b.byteOffset);
    return v.getUint32(16) + 'x' + v.getUint32(20);
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return '';
  for (let at = 2; at + 9 < b.length && b[at] === 0xff; at += 2 + ((b[at + 2] << 8) | b[at + 3])) {
    const kind = b[at + 1];
    if (kind >= 0xc0 && kind <= 0xc3) return ((b[at + 7] << 8) | b[at + 8]) + 'x' + ((b[at + 5] << 8) | b[at + 6]);
  }
  return '';
}

/**
 * Whether the cover a record names is one Google had when the catalogue was
 * built, and has dropped since. The site says so too, but is not taken at its
 * word: anyone could then replace a real cover.
 */
async function isBlank(env, cover) {
  if (!GOOGLE.test(cover || '')) return false;
  let res;
  try { res = await (env.__coverFetch || fetch)(cover); } catch (err) { res = null; }
  if (!res || !res.ok) throw new CoverError(503, 'could not check the cover; try again later');
  return BLANKS.includes(sizeIn(new Uint8Array(await res.arrayBuffer())));
}

/* ------------------------------------------------------------------ who may */

async function look(ctx, key) {
  const { env, user } = ctx;
  const found = await findBook(env, key);
  if (!found) throw new CoverError(404, 'no such book');
  const id = idIn(found.row.cover);
  const [cover, runs] = await Promise.all([
    id ? env.DB.prepare('SELECT id, uid, kind FROM covers WHERE id = ?').bind(id).first() : null,
    runsPageOf(ctx, found.row),
  ]);
  const own = !!cover && cover.uid === user.uid;
  return { found, runs, can_set: runs || own || !found.row.cover, can_remove: !!cover && (own || user.role === 'admin') };
}

/** GET /api/books/<key>/cover: what this member may do about it. One Google
 * has dropped still counts as a cover here; putCover() finds out. */
export async function coverRights(ctx, key) {
  const { runs, can_set, can_remove } = await look(ctx, key);
  return { runs, can_set, can_remove };
}

/* ------------------------------------------------------------------ adding */

/**
 * PUT /api/books/<key>/cover, { image, small }: both JPEGs in base64. An ISBN
 * as the key gives it to that format of the book first of all; the book's other
 * formats get it too where they have none, or only a member's photo. With
 * `page`, only for a book on a page the member runs. With `list`, it came with
 * a member's list and only fills a gap, whoever they are.
 */
export async function putCover(ctx, write, newId, key, input) {
  const { env, user, url } = ctx;
  const { found, runs, can_set } = await look(ctx, key);
  if (input.page && !runs) throw new CoverError(403, 'this book is not on a page you run');
  const { large, small } = pictureOf(input);
  // Not with a list: thousands of them come at once, each asking Google.
  const blank = !input.list && !can_set && await isBlank(env, found.row.cover) ? found.row.cover : '';
  if ((!can_set && !blank) || (input.list && found.row.cover)) throw new CoverError(409, 'this book has a cover');
  const action = input.list ? LIST_COVER : runs ? PAGE_COVER : 'cover.add';
  if (action !== 'cover.add' && user.role !== 'admin') {
    const since = new Date(Date.now() - 86400000).toISOString();
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM revisions WHERE uid = ? AND at > ? AND action = ?').bind(user.uid, since, action).first('n');
    if (n >= PAGE_COVERS_DAILY) throw new CoverError(429, 'daily limit reached; try again tomorrow');
  }

  const { isbn, id } = BookUrl.parse(key);
  const named = found.same.find((r) => (isbn ? r.isbn === isbn : r.id === id)) || found.same[0];
  const theirs = [...new Set(found.same.map((r) => idIn(r.cover)).filter(Boolean))].slice(0, 90);
  const photos = theirs.length
    ? (await all(env, "SELECT id FROM covers WHERE kind = 'member' AND id IN (" + holes(theirs) + ')', ...theirs)).map((c) => c.id) : [];
  const ids = found.same.filter((r) => r.id === named.id || (named.isbn && r.isbn === named.isbn) || !r.cover || r.cover === blank || photos.includes(idIn(r.cover)))
    .map((r) => r.id).slice(0, 90);

  const cover = newId();
  const address = url.origin + DIR + cover + '.jpg';
  await write(ctx, action, 'book:' + found.row.id, null, { cover, of: BookUrl.titleOf(found.row) }, [
    env.DB.prepare('INSERT INTO covers (id, book, uid, kind, large, small, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(cover, named.id, user.uid, action === PAGE_COVER ? 'page' : 'member', large, small, now()),
    // `base` stays what the source had, however often the cover changes.
    env.DB.prepare('INSERT INTO cover_records (id, cover, base) SELECT id, ?, cover FROM books WHERE id IN (' + holes(ids) + ')' +
      ' ON CONFLICT(id) DO UPDATE SET cover = excluded.cover').bind(cover, ...ids),
    env.DB.prepare('UPDATE books SET cover = ? WHERE id IN (' + holes(ids) + ')').bind(address, ...ids),
    // The pictures of those no record has any more. Their rows stay, to lead
    // lists made before to what the book has now.
    ...(theirs.length ? [env.DB.prepare("UPDATE covers SET large = '', small = '' WHERE id IN (" + holes(theirs) + ')' +
      ' AND id NOT IN (SELECT cover FROM cover_records)').bind(...theirs)] : []),
  ]);
  return { id: cover, cover: address, path: found.path, ids };
}

/**
 * PUT /api/lists/covers/<id>, { image, small }: for a book of theirs that waits.
 * If it was added in the meantime, the cover goes straight to it.
 */
export async function putListCover(ctx, write, newId, id, input) {
  const { env, user } = ctx;
  if (user.status !== 'active') throw new CoverError(403, 'this account is suspended');
  const waits = await env.DB.prepare('SELECT c.book FROM list_covers c JOIN member_lists l ON l.id = c.list WHERE c.id = ? AND l.uid = ?').bind(id, user.uid).first();
  if (!waits) throw new CoverError(404, 'no such book');
  const drop = () => env.DB.prepare('DELETE FROM list_covers WHERE id = ?').bind(id).run();
  if (!waits.book) {
    const { large, small } = pictureOf(input);
    await env.DB.prepare('UPDATE list_covers SET large = ?, small = ? WHERE id = ?').bind(large, small, id).run();
    const now = await env.DB.prepare('SELECT book FROM list_covers WHERE id = ?').bind(id).first();
    if (!now || !now.book) return { ok: true };
    waits.book = now.book; // added in between
  }
  const saved = await putCover(ctx, write, newId, waits.book, { ...input, page: false, list: true });
  await drop();
  return saved;
}

/** The statements that give the cover `waits`, of list_covers, to the records
 * `ids` of a book that was just added for `uid`, and has none. One whose
 * picture has not come yet is kept for putListCover(). */
export function coverFromList({ env, url }, newId, waits, uid, ids) {
  const cover = newId();
  const come = ' AND EXISTS (SELECT 1 FROM covers WHERE id = ?)';
  const some = ids.slice(0, 90);
  return [
    env.DB.prepare("INSERT INTO covers (id, book, uid, kind, large, small, at) SELECT ?, ?, ?, 'member', large, small, ? FROM list_covers WHERE id = ? AND small <> ''")
      .bind(cover, some[0], uid, now(), waits),
    env.DB.prepare('INSERT INTO cover_records (id, cover, base) SELECT id, ?, cover FROM books WHERE id IN (' + holes(some) + ')' + come +
      ' ON CONFLICT(id) DO UPDATE SET cover = excluded.cover').bind(cover, ...some, cover),
    env.DB.prepare('UPDATE books SET cover = ? WHERE id IN (' + holes(some) + ')' + come).bind(url.origin + DIR + cover + '.jpg', ...some, cover),
    env.DB.prepare("DELETE FROM list_covers WHERE id = ? AND small <> ''").bind(waits),
    env.DB.prepare('UPDATE list_covers SET book = ? WHERE id = ?').bind(some[0], waits),
  ];
}

/* ------------------------------------------------------------------ removing */

/** The statements that take down the covers `which` picks from `covers`, and
 * put back what the source had. */
function takeDown(env, which, value) {
  const records = `SELECT id FROM cover_records WHERE cover IN (SELECT id FROM covers WHERE ${which})`;
  return [
    env.DB.prepare(`UPDATE books SET cover = (SELECT base FROM cover_records c WHERE c.id = books.id) WHERE id IN (${records})`).bind(value),
    env.DB.prepare(`DELETE FROM cover_records WHERE id IN (${records})`).bind(value),
    env.DB.prepare(`UPDATE covers SET large = '', small = '' WHERE ${which}`).bind(value),
  ];
}

/** All of a suspended member's, for the shop's admins. */
export const coversOf = (env, uid) => takeDown(env, 'uid = ?', uid);

/** Those of books that are being hidden. */
export function coversOfBooks(env, ids) {
  return [
    env.DB.prepare("UPDATE covers SET large = '', small = '' WHERE id IN (SELECT cover FROM cover_records WHERE id IN (" + holes(ids) + '))').bind(...ids),
    env.DB.prepare('DELETE FROM cover_records WHERE id IN (' + holes(ids) + ')').bind(...ids),
  ];
}

/** DELETE /api/covers/<id>, by who added it or one of the shop's admins. */
export async function dropCover(ctx, write, id) {
  const { env, user } = ctx;
  const cover = await env.DB.prepare("SELECT book, uid FROM covers WHERE id = ? AND small <> ''").bind(id).first();
  if (!cover) throw new CoverError(404, 'no such cover');
  if (cover.uid !== user.uid && user.role !== 'admin') throw new CoverError(403, 'not your cover');
  await write(ctx, 'cover.remove', 'book:' + cover.book, { cover: id }, null, takeDown(env, 'id = ?', id));
  return { ok: true };
}
