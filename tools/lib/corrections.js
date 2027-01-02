'use strict';

/**
 * What the admins of publishers' and authors' pages corrected in a book's
 * record (workers/search/books.js), over the row an import made of it.
 *
 * A correction names columns of `books` and their new values; so does a cover
 * added on the site, which goes the same way. The sources never
 * learn of it, so the database builder and tools/d1/sync.js lay it over their
 * rows again each time; without that, a rebuild would put the old words back.
 *
 * Bundled into the Worker, so nothing here may use Node.
 */

const CJK = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/;

/** The columns that can be corrected. */
const COLUMNS = ['title', 'subtitle', 'parallel_title', 'authors', 'publisher', 'year', 'isbn', 'series', 'language'];

/** What a correction can hold that is not a column of `books`: what a publisher's
 * list filled in, and a magazine's ISSN or barcode, which is in `issns`. Only the
 * book's page reads these; the builder and sync.js have no use for them. */
const DETAILS = ['description', 'notes', 'issn'];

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

/* What D1 has for the records after an id (given twice): what was corrected,
 * and the cover somebody added on the site (workers/search/covers.js), which
 * the sources do not know of either. */
const ALL = 'SELECT id, MAX(fields) AS fields, MAX(cover) AS cover FROM (' +
  'SELECT id, fields, NULL AS cover FROM corrections WHERE id > ?' +
  ' UNION ALL SELECT c.id, NULL, b.cover FROM cover_records c JOIN books b ON b.id = c.id WHERE c.id > ?) GROUP BY id';

/** A row of ALL as columns of `books` and their values. */
function fieldsOf(row) {
  const fields = row.fields ? JSON.parse(row.fields) : {};
  for (const d of DETAILS) delete fields[d];
  return { ...fields, ...(row.cover ? { cover: row.cover } : {}) };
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

module.exports = { CJK, COLUMNS, DETAILS, displayTitle, apply, ALL, fieldsOf, fetchAll };
