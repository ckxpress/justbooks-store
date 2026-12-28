'use strict';

/**
 * What the admins of publishers' and authors' pages corrected in a book's
 * record (workers/search/books.js), over the row an import made of it.
 *
 * A correction names columns of `books` and their new values. The sources never
 * learn of it, so the database builder and tools/d1/sync.js lay it over their
 * rows again each time; without that, a rebuild would put the old words back.
 *
 * Bundled into the Worker, so nothing here may use Node.
 */

const CJK = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/;

/** The columns that can be corrected. */
const COLUMNS = ['title', 'subtitle', 'parallel_title', 'authors', 'publisher', 'year', 'isbn', 'series', 'language'];

/** The Chinese title where a record has one: what the site shows and sorts by. */
function displayTitle(title, parallel) {
  return !CJK.test(title || '') && CJK.test(parallel || '') ? parallel : title || '';
}

/** `row` of `books` with `fields` laid over it. */
function apply(row, fields) {
  if (!fields) return row;
  const out = { ...row, ...fields };
  if ('title' in fields || 'parallel_title' in fields) {
    out.title_display = displayTitle(out.title, out.parallel_title);
    out.zh_first = CJK.test(out.title_display) ? 0 : 1;
  }
  return out;
}

/** The corrections the live site holds, id -> fields. */
async function fetchAll(api, get = fetch) {
  const out = new Map();
  for (let after = ''; after !== null;) {
    const res = await get(api + '/api/corrections?after=' + encodeURIComponent(after), { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const { corrections, next } = await res.json();
    for (const [id, fields] of corrections) out.set(id, fields);
    after = next;
  }
  return out;
}

module.exports = { CJK, COLUMNS, displayTitle, apply, fetchAll };
