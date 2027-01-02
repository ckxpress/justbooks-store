// @ts-check
/**
 * What members write to the catalogue itself: a book added, a publisher's list
 * of them, and corrections by whoever added the book and the admins of
 * publishers' and authors' pages (page-admin.js). docs/adding-books.md says how each behaves.
 *
 * `write` and `newId` are market.js's, passed in as to the other modules.
 */
import BookUrl from '../../site/book-url.js';
import Ean13 from '../../site/ean13.js';
import Corrections from '../../tools/lib/corrections.js';
import { docsOf, findBook, recordsNaming } from './book.js';
import { orNone } from './chosen.js';
import { coversOfBooks } from './covers.js';
import { pageFor, runsPageOf } from './page-admin.js';
import {
  BOOK_COLUMNS, bookRow, buildCommunityRecord, COMMUNITY, COMMUNITY_ROWID_BASE, contributorsMissing, correctedFields, correctedRecord, InputError, searchText,
} from './record.js';
import { findSimilar, likely } from './similar.js';
import { added, always, filled, start } from './states.js';
import { offensive } from './words.js';

/** Books of a list in one request: each takes a few queries to check. */
export const LIST_ROWS = 25;
/** Books one member may add by list in a rolling day. */
export const LIST_BOOKS_DAILY = 2000;
export const LIST_BODY = 256 * 1024;

export class BookError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const now = () => new Date().toISOString();
const holes = (list) => list.map(() => '?').join(',');
const all = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);

/* ------------------------------------------------------------------ counts */

/* The whole-catalogue total is the sum of facet_counts' dataset rows (see
 * count() in index.js), so the community row has to move with every add and
 * hide or the total printed above the grid drifts. tools/d1/sync.js leaves
 * this one row alone. */
function communityCount(env, delta) {
  return [
    env.DB.prepare(
      "INSERT INTO facet_counts (scope, facet, value, n) SELECT '', 'dataset', ?, 0" +
      " WHERE NOT EXISTS (SELECT 1 FROM facet_counts WHERE scope = '' AND facet = 'dataset' AND value = ?)"
    ).bind(COMMUNITY, COMMUNITY),
    env.DB.prepare(
      "UPDATE facet_counts SET n = MAX(0, n + ?) WHERE scope = '' AND facet = 'dataset' AND value = ?"
    ).bind(delta, COMMUNITY),
  ];
}

/* The totals on publishers', years' and languages' pages are precomputed too.
 * A value with no row is counted live, so only existing rows move. `changes`
 * are [row of books, +1 or -1]. */
function facetCounts(env, changes) {
  const moved = new Map();
  for (const [row, delta] of changes) {
    for (const facet of ['publisher', 'year', 'language']) {
      if (row[facet] === null || row[facet] === undefined || row[facet] === '') continue;
      const key = JSON.stringify([facet, String(row[facet])]);
      moved.set(key, (moved.get(key) || 0) + delta);
    }
  }
  return [...moved].filter(([, delta]) => delta).map(([key, delta]) => env.DB.prepare(
    "UPDATE facet_counts SET n = MAX(0, n + ?) WHERE scope = '' AND facet = ? AND value = ?"
  ).bind(delta, ...JSON.parse(key)));
}

/* ------------------------------------------------------------------ adding */

export function recordOf(input) {
  let rec;
  try {
    rec = buildCommunityRecord(input);
  } catch (err) {
    if (err instanceof InputError) throw new BookError(400, err.message);
    throw err;
  }
  if (offensive(String(input.notes || '')) || offensive(String(input.description || ''))) throw new BookError(400, 'offensive words');
  return rec;
}

/** A record's ISSN for the search, or '' over one it had. */
const issnRow = (env, id, { issn, barcode }) =>
  env.DB.prepare('INSERT OR REPLACE INTO issns (id, issn, code) VALUES (?, ?, ?)').bind(id, issn, barcode || '');

/** Puts new records in the catalogue, live, and returns their rows of `books`.
 * They are `owner`'s, and what `also` makes of those rows is written with them.
 * @param {any} ctx @param {any} write @param {() => string} newId @param {any[]} recs @param {string} action
 * @param {(recs: any[]) => string} target @param {(recs: any[]) => any} after
 * @param {{ owner?: any, also?: (rows: any[]) => any[] }} [options] */
export async function save(ctx, write, newId, recs, action, target, after, { owner = ctx.user, also = () => [] } = {}) {
  const { env } = ctx;
  const at = now();
  for (const rec of recs) {
    rec.id = COMMUNITY + ':' + newId();
    rec.contributor = { uid: owner.uid, name: owner.name };
    rec.addedAt = at;
  }
  const rows = recs.map(bookRow);
  // Two people adding in the same instant take the same rowid. The loser's
  // INSERT fails on the primary key, with all else in the batch, and goes again.
  for (let tries = 1; ; tries++) {
    const max = await env.DB.prepare('SELECT MAX(rowid) AS m FROM books WHERE rowid >= ?').bind(COMMUNITY_ROWID_BASE).first('m');
    const first = Math.max(COMMUNITY_ROWID_BASE, Number(max || 0) + 1);
    const statements = rows.flatMap((row, i) => [
      env.DB.prepare('INSERT INTO books (rowid, ' + BOOK_COLUMNS.join(', ') + ') VALUES (?, ' + holes(BOOK_COLUMNS) + ')')
        .bind(first + i, ...BOOK_COLUMNS.map((c) => row[c])),
      env.DB.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').bind(first + i, searchText(row)),
      env.DB.prepare('INSERT INTO community_docs (id, uid, doc, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(row.id, owner.uid, JSON.stringify(recs[i]), start('record', 'live'), at, at),
      env.DB.prepare('INSERT OR IGNORE INTO book_numbers (id) VALUES (?)').bind(row.id),
      ...(recs[i].issn ? [issnRow(env, row.id, recs[i])] : []),
    ]);
    try {
      await write(ctx, action, target(recs), null, after(recs), [
        ...statements, ...communityCount(env, rows.length), ...facetCounts(env, rows.map((row) => [row, 1])), ...also(rows),
      ]);
      return rows;
    } catch (err) {
      if (tries === 3 || !/UNIQUE|PRIMARY KEY/i.test(String(err && err.message))) throw err;
    }
  }
}

/**
 * POST /api/books. If the ISBN is already catalogued under the same title,
 * that record is returned instead of a duplicate: the reader almost always
 * wants to list a copy of it, not a second card. With `ask`, a book that may
 * be one of the catalogue's is not saved either, and `similar` says which;
 * the same request without `ask` then saves it.
 */
export async function addBook(ctx, write, newId, input) {
  const rec = recordOf(input);
  if (!input.force) {
    const { have, similar } = await findSimilar(ctx.env, bookRow(rec));
    if (have) return { duplicate: true, book: have };
    if (input.ask && similar.length) return { duplicate: false, similar };
  }
  const [row] = await save(ctx, write, newId, [rec], 'book.add', ([r]) => 'book:' + r.id, ([r]) => r);
  return { duplicate: false, book: row };
}

/** @typedef {import('./states.js').Line} Line */
/** @typedef {import('./states.js').NewLine} NewLine */
/** @typedef {import('./states.js').HaveLine} HaveLine */

/**
 * What each line of a list is, from `look`, which says one of { have },
 * { waiting }, or { rec, row, sure, similar }, or throws a BookError. Answers
 * { results, fresh }: a result for each line, and [what look said, index] for
 * those to add, with its line.
 * @returns {Promise<{ results: Line[], fresh: [any, number, NewLine][] }>}
 */
export async function checkLines(given, look) {
  const checked = await Promise.all(given.map(async (one) => {
    try {
      return await look(one);
    } catch (err) {
      if (!(err instanceof BookError)) throw err;
      return { error: err.message };
    }
  }));
  /** @type {Line[]} */
  const results = [];
  /** @type {[any, number, NewLine][]} */
  const fresh = [];
  checked.forEach((c, i) => {
    if (c.error) { results.push({ state: 'error', error: c.error }); return; }
    if (c.have) { results.push({ state: 'have', book: c.have, ...(c.guess ? { guess: true } : {}) }); return; }
    if (c.waiting) { results.push({ state: 'waiting' }); return; }
    const repeats = checked.findIndex((other, j) => j < i && other.row && likely(c.row, other.row));
    if (!c.sure && (c.similar.length || repeats !== -1)) {
      results.push({ state: 'similar', similar: c.similar, ...(repeats === -1 ? {} : { repeats }) });
      return;
    }
    /** @type {NewLine} */
    const line = { state: 'new' };
    results.push(line);
    fresh.push([c, i, line]);
  });
  return { results, fresh };
}

/**
 * POST /api/publisher/books: up to LIST_ROWS books of a publisher, from its
 * page's admin. Without `save` it only says what would happen to each:
 *
 *   new      it would be added; `added` with its id, once it is
 *   have     the catalogue has it: `book`. With `guess`, by its ISBN alone,
 *            unless the row says `new: true`. `fills` is what the line has and
 *            the book lacks: `description`, and `contributors` by name
 *   filled   the same, once `save` has put that in
 *   similar  it may be one of `similar`, or repeats line `repeats` of this
 *            request (from 0). Not added unless the row says `new: true`
 *   error    it cannot be added: `error`
 *
 * `list` is what the first answer called the list, so that the shop can hide
 * all of it at once.
 */
export async function addList(ctx, write, newId, input) {
  const { env, user } = ctx;
  const page = await pageFor(ctx, 'publisher', input.publisher);
  if (!page.can_edit) throw new BookError(403, 'not an admin of this publisher');
  const given = Array.isArray(input.books) ? input.books : [];
  if (!given.length || given.length > LIST_ROWS) throw new BookError(400, 'send 1 to ' + LIST_ROWS + ' books');

  const { results, fresh } = await checkLines(given, async (one) => {
    const rec = recordOf({ ...one, publisher: page.publisher });
    const row = bookRow(rec);
    const sure = !!(one && one.new);
    const { have, similar, numbered } = await findSimilar(env, row, page.names);
    if (have) return { have };
    return numbered && !sure ? { have: numbered, guess: true } : { rec, row, sure, similar };
  });
  const fills = await fillsOf(env, page, given, results);
  for (const f of fills) f.line.fills = { description: !!f.fields.description, contributors: f.contributors };
  if (input.save && fills.length) {
    await fill(ctx, write, page, fills);
    for (const f of fills) results[f.i] = filled(f.line);
  }
  if (!input.save || !fresh.length) return { list: input.list || '', results };

  if (user.role !== 'admin') {
    const since = new Date(Date.now() - 86400000).toISOString();
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM community_docs WHERE uid = ? AND created_at > ?').bind(user.uid, since).first('n');
    if (n + fresh.length > LIST_BOOKS_DAILY) throw new BookError(429, 'daily limit reached; try again tomorrow');
  }
  let list = String(input.list || '');
  if (list && !(await env.DB.prepare("SELECT 1 AS yes FROM revisions WHERE target = ? AND action = 'book.list' AND uid = ?").bind('list:' + list, user.uid).first())) {
    throw new BookError(404, 'no such list');
  }
  list = list || newId();
  const rows = await save(ctx, write, newId, fresh.map(([c]) => c.rec), 'book.list', () => 'list:' + list,
    (recs) => ({ publisher: page.publisher, n: recs.length, ids: recs.map((r) => r.id) }));
  fresh.forEach(([, i, line], k) => { results[i] = added(line, rows[k].id); });
  return { list, results };
}

/* ------------------------------------------------------------------ filling in */

/**
 * What the lines of a publisher's list say that the books they are lack: a
 * description, and the translators and others not among the authors. Nothing
 * that is there is replaced. Only for books recorded under the page's names.
 * [{ i, line, book, fields, contributors, records }], `records` being the rows of
 * `books` the page combines for that ISBN, each with its `doc` if a member's.
 * Exported for types/site.fixture.ts.
 * @param {any} env @param {any} page @param {any[]} given @param {Line[]} results
 * @returns {Promise<{ i: number, line: HaveLine, book: any, fields: Record<string, any>, contributors: string[], records: any[] }[]>}
 */
export async function fillsOf(env, page, given, results) {
  const wanted = results.flatMap((r, i) => {
    const one = given[i] || {};
    return r.state === 'have' && page.names.includes(r.book.publisher) && (one.description || one.contributors) ? [{ r, i, one }] : [];
  });
  if (!wanted.length) return [];
  const isbns = [...new Set(wanted.map(({ r }) => r.book.isbn).filter(Boolean))];
  const ids = wanted.map(({ r }) => r.book.id);
  const columns = 'SELECT rowid, ' + BOOK_COLUMNS.join(', ') + ' FROM books WHERE ';
  const [shared, own] = await Promise.all([
    isbns.length ? all(env, columns + 'isbn IN (' + holes(isbns) + ')', ...isbns) : [],
    all(env, columns + 'id IN (' + holes(ids) + ')', ...ids),
  ]);
  const unitOf = (book) => {
    const same = book.isbn && BookUrl.sameBook(shared.filter((r) => r.isbn === book.isbn), book.id);
    return same ? same.records : own.filter((r) => r.id === book.id);
  };
  const units = new Map(wanted.map(({ r, i }) => [i, unitOf(r.book)]));
  const rows = [...new Map([...units.values()].flat().map((r) => [r.id, r])).values()];
  const [docs, members, corrected] = await Promise.all([
    docsOf(env, rows),
    byIds(env, 'SELECT id, doc FROM community_docs WHERE id IN ', rows),
    byIds(env, 'SELECT id, fields FROM corrections WHERE id IN ', rows),
  ]);
  for (const r of members) docs.set(r.id, JSON.parse(r.doc));
  const filled = new Set(corrected.filter((c) => JSON.parse(c.fields).description).map((c) => c.id));
  const described = (r) => {
    const { description } = docs.get(r.id) || {};
    return filled.has(r.id) || !!(description && description.text && description.source !== 'derived');
  };

  const out = [];
  const taken = new Set();
  for (const { r: line, i, one } of wanted) {
    const records = units.get(i);
    if (!records.length || taken.has(records[0].id)) continue;
    const lead = BookUrl.combine(records);
    const fields = {};
    const rec = recordOf({ title: '書', description: one.description });
    if (rec.description.source !== 'derived' && !records.some(described)) {
      fields.description = rec.description.text;
      // Lists used to put it there.
      const { notes } = docs.get(records[0].id) || {};
      if (records[0].dataset === COMMUNITY && notes === fields.description) fields.notes = '';
    }
    const contributors = contributorsMissing([lead.authors], one.contributors, page.publisher);
    if (contributors.length) fields.authors = [lead.authors, ...contributors].filter(Boolean).join(', ');
    if (!Object.keys(fields).length) continue;
    taken.add(records[0].id);
    out.push({ i, line, book: lead, fields, contributors, records: records.map((r) => ({ ...r, notes: (docs.get(r.id) || {}).notes || '' })) });
  }
  return out;
}

async function byIds(env, sql, rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += 90) {
    const some = rows.slice(i, i + 90).map((r) => r.id);
    out.push(...await all(env, sql + '(' + holes(some) + ')', ...some));
  }
  return out;
}

/** Saves those as corrections, which outlive a rebuild and can be undone. */
async function fill(ctx, write, page, fills) {
  const { env, user } = ctx;
  const records = fills.flatMap((f) => f.records);
  const earlier = new Map((await byIds(env, 'SELECT id, book, fields, base FROM corrections WHERE id IN ', records)).map((r) => [r.id, r]));
  const statements = [];
  const books = [];
  for (const { book, fields, records } of fills) {
    const lead = (records.map((r) => earlier.get(r.id)).find(Boolean) || { book: records[0].id }).book;
    books.push([lead, BookUrl.titleOf(book)]);
    for (const { notes, ...held } of records) {
      statements.push(...await rewrite(env, held, fields),
        correction(env, held.id, lead, earlier.get(held.id), fields, { ...held, notes, description: '' }, user.uid));
    }
  }
  await write(ctx, 'book.fill', 'publisher:' + page.publisher, null, { publisher: page.publisher, n: books.length, books }, statements);
}

/** The row of `corrections` once `fields` are added to what it `had`. What the
 * record held before the first change of each is kept, for undoing. */
function correction(env, id, book, had, fields, held, uid) {
  const base = { ...Object.fromEntries(Object.keys(fields).map((c) => [c, held[c]])), ...(had ? JSON.parse(had.base) : {}) };
  const merged = { ...(had ? JSON.parse(had.fields) : {}), ...fields };
  return env.DB.prepare('INSERT OR REPLACE INTO corrections (id, book, fields, base, uid, at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, book, JSON.stringify(merged), JSON.stringify(base), uid, now());
}

/* ------------------------------------------------------------------ hiding */

/** Takes members' books off the site, for the shop's admins. */
export async function hideBooks(env, ids) {
  const at = now();
  const statements = [];
  for (let i = 0; i < ids.length; i += 90) {
    const some = ids.slice(i, i + 90);
    const rows = await all(env, 'SELECT rowid, id, publisher, year, language FROM books WHERE id IN (' + holes(some) + ')', ...some);
    statements.push(
      env.DB.prepare(always('record', 'hidden', ['updated_at = ?'], 'id IN (' + holes(some) + ')')).bind(at, ...some),
      env.DB.prepare(always('copy', 'hidden', ['updated_at = ?'], 'book_id IN (' + holes(some) + ')')).bind(at, ...some),
      ...coversOfBooks(env, some)
    );
    if (!rows.length) continue;
    const rowids = rows.map((r) => r.rowid);
    statements.push(
      env.DB.prepare('DELETE FROM books_fts WHERE rowid IN (' + holes(rowids) + ')').bind(...rowids),
      env.DB.prepare('DELETE FROM books WHERE rowid IN (' + holes(rowids) + ')').bind(...rowids),
      ...communityCount(env, -rows.length), ...facetCounts(env, rows.map((r) => [r, -1]))
    );
  }
  return statements;
}

/** The books of an uploaded list, by its id. */
export async function listed(env, list) {
  const revisions = await all(env, "SELECT after FROM revisions WHERE target = ? AND action = 'book.list'", 'list:' + list);
  return revisions.flatMap((r) => JSON.parse(r.after).ids);
}

/* ------------------------------------------------------------------ correcting */

/** The ids of the records a correction of this book changes. */
function recordsOf({ same }) {
  const [lead] = same;
  return lead.isbn ? same.filter((r) => r.isbn === lead.isbn).map((r) => r.id).slice(0, 90) : [lead.id];
}

/** Whether this member added all of those: one from elsewhere is not theirs to change. */
async function addedAll({ env, user }, ids) {
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM community_docs WHERE uid = ? AND status = 'live' AND id IN (" + holes(ids) + ')')
    .bind(user.uid, ...ids).first('n');
  return n === ids.length;
}

/** The book, as its page has it, if this member may correct it. `own` is
 * whether they added it, and so may move it to any page, as when adding it. */
async function editable(ctx, id) {
  const found = await findBook(ctx.env, id);
  if (!found) throw new BookError(404, 'no such book');
  const own = await addedAll(ctx, recordsOf(found));
  if (!own && !(await runsPageOf(ctx, found.row))) throw new BookError(403, 'this book is not on a page you run, nor one you added');
  const { issn, code } = await ctx.env.DB.prepare('SELECT issn, code FROM issns WHERE id = ?').bind(found.same[0].id).first() || {};
  return { ...found, own, row: { ...found.row, issn: code || issn || '' } };
}

function answer({ row, path }) {
  const fields = Object.fromEntries(Corrections.COLUMNS.map((c) => [c, row[c] === null || row[c] === undefined ? '' : row[c]]));
  if (!fields.isbn) fields.isbn = row.issn || '';
  return { id: row.id, path, fields, isbn_fixed: !!(row.isbn || row.show_isbn) };
}

/** GET /api/books/<id>: what the form to correct it starts from. */
export async function bookToCorrect(ctx, id) {
  return answer(await editable(ctx, id));
}

/** The statements that give the record in `held`, a row of `books` with its
 * rowid, these values, in the row, the search index and its own details. */
async function rewrite(env, held, fields) {
  const { rowid, ...before } = held;
  const after = Corrections.apply(before, fields);
  const columns = BOOK_COLUMNS.filter((c) => after[c] !== before[c]);
  const issn = 'issn' in fields ? [issnRow(env, held.id, Ean13.issnFrom(fields.issn) || { issn: '', barcode: '' })] : [];
  const statements = !columns.length ? issn : [
    ...issn,
    env.DB.prepare('UPDATE books SET ' + columns.map((c) => c + ' = ?').join(', ') + ' WHERE rowid = ?').bind(...columns.map((c) => after[c]), rowid),
    env.DB.prepare('DELETE FROM books_fts WHERE rowid = ?').bind(rowid),
    env.DB.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').bind(rowid, searchText(after)),
    ...facetCounts(env, [[before, -1], [after, 1]]),
  ];
  if (held.dataset === COMMUNITY && (columns.length || Corrections.DETAILS.some((d) => d in fields))) {
    const doc = await env.DB.prepare('SELECT doc FROM community_docs WHERE id = ?').bind(held.id).first('doc');
    if (doc) {
      statements.push(env.DB.prepare('UPDATE community_docs SET doc = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(correctedRecord(JSON.parse(doc), fields)), now(), held.id));
    }
  }
  return statements;
}

const rowsOf = (env, ids) => all(env, 'SELECT rowid, ' + BOOK_COLUMNS.join(', ') + ' FROM books WHERE id IN (' + holes(ids) + ')', ...ids);

/** The ids of the records in one book with `id`, of those sharing an ISBN. */
const together = (rows, id) => (/** @type {{ records: any[] }} */ (BookUrl.sameBook(rows, id))).records.map((r) => r.id).sort().join(' ');

/**
 * PATCH /api/books/<id>: any of Corrections.COLUMNS.
 *
 * Every record the page combines for that ISBN takes the new values: if only
 * the first did, the others would still be found under the old ones, and two
 * registry records whose titles differ count as two volumes of a set.
 */
export async function correctBook(ctx, write, id, input) {
  const { env, user } = ctx;
  const found = await editable(ctx, id);
  const { row } = found;
  let fields;
  try {
    fields = correctedFields(input, row);
  } catch (err) {
    if (err instanceof InputError) throw new BookError(400, err.message);
    throw err;
  }
  if (!Object.keys(fields).length) return answer(found);
  // Else a member could put books on the page of any publisher or author.
  if (!found.own && !(await runsPageOf(ctx, { ...row, ...fields }))) throw new BookError(400, 'the book must stay on a page you run');
  if ('isbn' in fields) {
    // Its ISBN is its address, and joins it to other records.
    if (row.isbn || row.show_isbn) throw new BookError(400, 'an ISBN can be added, not changed');
    const [taken] = [...await all(env, 'SELECT id FROM books WHERE isbn = ? LIMIT 1', fields.isbn), ...await recordsNaming(env, fields.isbn)];
    if (taken) throw new BookError(409, 'another book has that ISBN');
  }

  const lead = found.same[0];
  const ids = recordsOf(found);
  const held = await rowsOf(env, ids);
  if (lead.isbn) {
    const shared = await all(env, 'SELECT ' + BOOK_COLUMNS.join(', ') + ' FROM books WHERE isbn = ?', lead.isbn);
    const after = shared.map((r) => (ids.includes(r.id) ? Corrections.apply(r, fields) : r));
    if (together(shared, lead.id) !== together(after, lead.id)) throw new BookError(409, 'another volume has that title');
  }

  const earlier = new Map((await all(env, 'SELECT id, fields, base FROM corrections WHERE id IN (' + holes(ids) + ')', ...ids)).map((r) => [r.id, r]));
  const statements = [];
  for (const one of held) {
    statements.push(...await rewrite(env, one, fields), correction(env, one.id, lead.id, earlier.get(one.id), fields, { ...one, issn: row.issn }, user.uid));
  }
  const before = Object.fromEntries(Object.keys(fields).map((c) => [c, row[c]]));
  await write(ctx, 'book.correct', 'book:' + lead.id, before, { ...fields, of: BookUrl.titleOf(row) }, statements);
  return answer(await editable(ctx, lead.id));
}

/** For the shop's admins: puts back what the sources had, whoever changed it. */
export async function undoCorrection(ctx, write, id) {
  const { env } = ctx;
  const corrections = await all(env, 'SELECT id, fields, base FROM corrections WHERE book = ?', id);
  if (!corrections.length) throw new BookError(404, 'no correction to undo');
  const held = new Map((await rowsOf(env, corrections.map((c) => c.id))).map((r) => [r.id, r]));
  const statements = [env.DB.prepare('DELETE FROM corrections WHERE book = ?').bind(id)];
  for (const c of corrections) {
    if (held.has(c.id)) statements.push(...await rewrite(env, held.get(c.id), JSON.parse(c.base)));
  }
  await write(ctx, 'book.uncorrect', 'book:' + id, JSON.parse(corrections[0].fields), JSON.parse(corrections[0].base), statements);
  return { ok: true };
}

const CORRECTIONS_PAGE = 5000;

/** Every correction and every cover added on the site, for the database builder. */
export async function listCorrections(env, after) {
  const rows = await all(env, Corrections.ALL + ' ORDER BY id LIMIT ' + CORRECTIONS_PAGE, after, after).catch(orNone);
  return {
    corrections: rows.map((r) => [r.id, Corrections.fieldsOf(r)]),
    next: rows.length === CORRECTIONS_PAGE ? rows[rows.length - 1].id : null,
  };
}
