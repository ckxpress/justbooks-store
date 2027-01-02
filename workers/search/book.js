/**
 * Which book an address names, and which address a book has. The rules are
 * site/book-url.js; this is the part that needs the database.
 */
import BookUrl from '../../site/book-url.js';
import Ean13 from '../../site/ean13.js';
import Outside from '../../tools/d1/outside.js';
import BookFormat from '../../tools/lib/format.js';
import Card from '../../tools/lib/card.js';
import docCodec from '../../tools/lib/doc-codec.js';
import { normalize as N } from './record.js';

export const COLUMNS =
  'b.id, b.dataset, b.title, b.parallel_title, b.subtitle, b.authors, b.publisher,' +
  ' b.year, b.isbn, b.classification, b.language, b.series, b.ref, b.src,' +
  ' b.price, b.currency, b.forsale, b.cover';

// The most records one ISBN has is 166 (Halsbury's Laws of Hong Kong).
const SHARED_MAX = 400;

const all = (env, sql, params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);

/** `make(holes)` run over `values` in batches under D1's 100-binding limit. */
async function inChunks(env, values, make) {
  const jobs = [];
  for (let i = 0; i < values.length; i += 90) {
    const chunk = values.slice(i, i + 90);
    jobs.push(all(env, make(chunk.map(() => '?').join(',')), chunk));
  }
  return (await Promise.all(jobs)).flat();
}

function missingTable(err) {
  return /no such table/.test(String(err && err.message));
}

/** id -> permanent number. Empty before tools/d1/book-numbers.sql has run. */
async function numbersOf(env, ids) {
  try {
    const rows = await inChunks(env, ids, (holes) => 'SELECT id, n FROM book_numbers WHERE id IN (' + holes + ')');
    return new Map(rows.map((r) => [r.id, r.n]));
  } catch (err) {
    if (missingTable(err)) return new Map();
    throw err;
  }
}

const NUMBERS_PAGE = 10000;

/**
 * The numbers handed out after `after`, as [n, id], for the build to list
 * these books in the sitemap. `next` is the `after` of the next page, or null.
 */
export async function listNumbers(env, after) {
  const rows = await all(env, 'SELECT n, id FROM book_numbers WHERE n > ? ORDER BY n LIMIT ' + NUMBERS_PAGE, [after]);
  return {
    numbers: rows.map((r) => [r.n, r.id]),
    next: rows.length === NUMBERS_PAGE ? rows[rows.length - 1].n : null,
  };
}

const numbered = (id, numbers) => (numbers.has(id) ? BookUrl.numberKey(numbers.get(id)) : BookUrl.encodeId(id));

/** isbn -> every record that carries it. */
async function sharing(env, isbns) {
  const rows = await inChunks(env, [...new Set(isbns)], (holes) =>
    'SELECT ' + COLUMNS + ' FROM books b WHERE b.isbn IN (' + holes + ')');
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.isbn)) out.set(r.isbn, []);
    out.get(r.isbn).push(r);
  }
  return out;
}

/** The details as sync.js stores them, deflated and read as hex. */
export async function inflate(hex) {
  const bytes = Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return docCodec.decodeDoc(JSON.parse(await new Response(stream).text()));
}

/**
 * id -> the book each of `rows` belongs to, as its formats: the leading one
 * first, each a list of the records that share its ISBN, representative first.
 * Which ISBNs are one book is in `editions` (tools/lib/editions.js).
 */
async function booksOfRows(env, rows) {
  const shared = await sharing(env, rows.map(BookUrl.isbnOf).filter(Boolean));
  const unitOf = (row) => {
    const same = BookUrl.isbnOf(row) && BookUrl.sameBook(shared.get(row.isbn) || [row], row.id);
    return same ? same.records : [row];
  };
  const units = new Map(rows.map((row) => [row.id, unitOf(row)]));

  let members = [];
  try {
    members = await inChunks(env, [...new Set([...units.values()].map((u) => u[0].id))], (holes) =>
      'SELECT DISTINCT m.lead, ' + COLUMNS + ' FROM editions e JOIN editions m ON m.lead = e.lead' +
      ' JOIN books b ON b.id = m.id WHERE e.id IN (' + holes + ')');
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
  const more = [...new Set(members.map(BookUrl.isbnOf))].filter((isbn) => isbn && !shared.has(isbn));
  for (const [isbn, found] of await sharing(env, more)) shared.set(isbn, found);

  const byLead = new Map();
  const leadOf = new Map();
  for (const { lead, ...row } of members) {
    if (leadOf.has(row.id)) continue;
    leadOf.set(row.id, lead);
    if (!byLead.has(lead)) byLead.set(lead, []);
    byLead.get(lead)[row.id === lead ? 'unshift' : 'push'](unitOf(row));
  }
  return new Map([...units].map(([id, unit]) => {
    const book = byLead.get(leadOf.get(unit[0].id));
    // Not if the table is older than the books, and its lead is gone.
    const whole = book && book[0][0].id === leadOf.get(unit[0].id);
    return [id, whole ? book : [unit]];
  }));
}

/** id -> the details of each of `rows` that has some. */
export async function docsOf(env, rows) {
  // Neither of these has a row in docs.
  const ids = [...new Set(rows.map((r) => r.id))].filter((id) => !/^(community|open-library):/.test(id));
  let docs = [];
  try {
    docs = await inChunks(env, ids, (holes) =>
      'SELECT b.id, hex(d.doc) AS doc FROM books b JOIN docs d ON d.rowid = b.rowid WHERE b.id IN (' + holes + ')');
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
  return new Map(await Promise.all(docs.filter((d) => d.doc).map(async (d) => [d.id, await inflate(d.doc).catch(() => null)])));
}

/** id -> { card, path } of the book each of `rows` belongs to. */
async function cardsOf(env, rows) {
  const books = await booksOfRows(env, rows);
  const distinct = [...new Map([...books.values()].map((units) => [units[0][0].id, units])).values()];
  const [docs, paths] = await Promise.all([docsOf(env, distinct.flat(2)), pathsOf(env, distinct.map((u) => u[0]))]);
  const cards = new Map(distinct.map((units) => {
    const id = units[0][0].id;
    return [id, { ...Card.cardOf(units, (r) => docs.get(r.id)), path: paths.get(id) }];
  }));
  return { books, docs, cards: new Map(rows.map((row) => [row.id, cards.get(books.get(row.id)[0][0].id)])) };
}

/** The key of each book, by the id of the record that represents it. */
async function pathsOf(env, units) {
  const isFirst = (unit) => BookUrl.isbnOf(unit[0]);
  const shared = await sharing(env, units.map(isFirst).filter(Boolean));
  const own = units.map((u) => u[0]).filter((row) => {
    const same = BookUrl.isbnOf(row) && BookUrl.sameBook(shared.get(row.isbn) || [row], row.id);
    return !same || !same.first;
  });
  const numbers = own.length ? await numbersOf(env, own.map((r) => r.id)) : new Map();
  const apart = new Set(own.map((r) => r.id));
  return new Map(units.map(([row]) => [row.id, apart.has(row.id) ? numbered(row.id, numbers) : row.isbn]));
}

/**
 * Each row as it is, with its own `format` and the `path` of its book's page:
 * its key, which BookUrl.at() makes an address. For what names a particular
 * record, such as a shelf or a barcode that was scanned. One without a cover
 * has the one its page shows, from the book's other records.
 */
export async function withPaths(env, rows) {
  const { books, docs, cards } = await cardsOf(env, rows);
  return rows.map((row) => {
    const unit = books.get(row.id).find((u) => u.some((r) => r.id === row.id));
    const of = (r) => BookFormat.of(r, docs.get(r.id));
    return {
      ...row,
      cover: row.cover || (unit.find((r) => r.cover) || cards.get(row.id)).cover,
      format: BookFormat.settle(of(row), unit.map(of)) || BookFormat.ASSUMED,
      path: cards.get(row.id).path,
    };
  });
}

/** id -> the cover its book's page shows, for records without one of their own. */
export async function coversByBook(env, ids) {
  const rows = await inChunks(env, [...new Set(ids)], (holes) =>
    'SELECT ' + COLUMNS + ' FROM books b WHERE b.id IN (' + holes + ')');
  return new Map((await withPaths(env, rows)).map((r) => [r.id, r.cover]));
}

/** One row for each book among `rows`, whichever of its formats they are. */
export async function asBooks(env, rows) {
  const { cards } = await cardsOf(env, rows);
  const out = new Map();
  for (const row of rows) {
    const { isbns, ...card } = cards.get(row.id);
    const had = out.get(card.id);
    if (!had) out.set(card.id, row.holders ? { ...card, holders: row.holders } : card);
    else if (row.holders) had.holders = (had.holders || 0) + row.holders;
  }
  return [...out.values()];
}

/** Books on one page of a shelf, a publisher or an author. Also SHELF_PAGE in
 * site/app.js and PAGE_BOOKS in tools/build-pages.js. */
export const PAGE = 50;

/**
 * Page `n` of the books that `rows` are records of, each once whichever formats
 * it is in: { books, slice, pages }. The rows need what site/book-url.js reads,
 * `cover`, `zh_first` and `title_display`.
 */
export async function numberedPage(env, rows, n) {
  const books = await distinct(env, rows);
  const text = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  // As a search lists them: books with a cover first, then Chinese, by title.
  books.sort((a, b) => !a.cover - !b.cover || a.zh_first - b.zh_first || text(a.title_display, b.title_display) || text(a.id, b.id));
  return {
    books,
    slice: Number.isInteger(n) && n > 0 ? books.slice((n - 1) * PAGE, n * PAGE) : [],
    pages: Math.ceil(books.length / PAGE),
  };
}

/** One row for each book: records that share an ISBN, or are its formats, are one. */
async function distinct(env, rows) {
  const byIsbn = new Map();
  const units = [];
  for (const row of rows) {
    const isbn = BookUrl.isbnOf(row);
    if (!isbn) units.push(row);
    else if (byIsbn.has(isbn)) byIsbn.get(isbn).push(row);
    else byIsbn.set(isbn, [row]);
  }
  for (const same of byIsbn.values()) units.push(...BookUrl.books(same).map((book) => BookUrl.combine(book)));

  const leads = new Map();
  try {
    // One parameter: the largest publishers have ten thousand books.
    const found = await all(env, 'SELECT id, lead FROM editions WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(units.map((r) => r.id))]);
    for (const r of found) leads.set(r.id, r.lead);
  } catch (err) {
    if (!missingTable(err)) throw err;
  }
  const out = new Map();
  for (const row of units) {
    const book = leads.get(row.id) || row.id;
    if (!out.has(book) || row.id === book) out.set(book, row);
  }
  return [...out.values()];
}

/** id -> the ids of every record of the same book, itself included. */
export async function sameBookIds(env, ids) {
  const rows = await inChunks(env, [...new Set(ids)], (holes) =>
    'SELECT ' + COLUMNS + ' FROM books b WHERE b.id IN (' + holes + ')');
  const books = await booksOfRows(env, rows);
  return new Map(ids.map((id) => [id, books.has(id) ? books.get(id).flat().map((r) => r.id) : [id]]));
}

/**
 * The records of a magazine's number, for when someone searches for one or scans
 * its barcode: those with that very barcode, or else every issue under the ISSN.
 * Some sources give the barcode as an ISBN. Empty when it is no such number.
 */
export async function issuesOf(env, text) {
  const wanted = Ean13.issnFrom(text);
  if (!wanted) return [];
  const start = '977' + wanted.issn.replace('-', '').slice(0, 7);
  let rows;
  try {
    rows = await all(env, 'SELECT id, code FROM (SELECT b.id, i.code, b.year FROM issns i JOIN books b ON b.id = i.id WHERE i.issn = ?' +
      ' UNION SELECT b.id, b.isbn, b.year FROM books b WHERE b.isbn >= ? AND b.isbn < ?) ORDER BY year DESC, id LIMIT 1000', [wanted.issn, start, start + ':']);
  } catch (err) {
    if (missingTable(err)) return [];
    throw err;
  }
  // The digits beside the barcode are often left out, here or there.
  const { barcode } = wanted;
  const exact = [barcode, barcode.slice(0, 13)].map((code) => (code ? rows.filter((r) => r.code.startsWith(code)) : [])).find((some) => some.length);
  return [...new Set((exact || rows).map((r) => r.id))].slice(0, 90);
}

/**
 * The ISBNs to search for when someone searches for one. A record may name
 * more ISBNs than the one it is indexed by, and people type hyphens and the
 * older ten digits. For a magazine's number { ids }, its issues: see buildWhere()
 * in index.js. Null when the search is not for either.
 */
export async function isbnSearch(env, match) {
  const typed = match.replace(/ AND |["*]/g, '');
  if (!/^(97[89]\d{10}|\d{9}[\dx])$/i.test(typed)) {
    const ids = await issuesOf(env, typed);
    return ids.length ? { ids } : null;
  }
  const { isbn } = BookUrl.parse(typed);
  if (!isbn) return null;
  const more = await recordsNaming(env, isbn);
  return [isbn, ...new Set(more.map((r) => r.isbn).filter(Boolean))].map((s) => '"' + s + '"').join(' OR ');
}

/** Records that give this ISBN only among their details. */
export async function recordsNaming(env, isbn) {
  try {
    return await all(env, 'SELECT b.id, b.isbn FROM other_isbns o JOIN books b ON b.id = o.id WHERE o.isbn = ? LIMIT 40', [isbn]);
  } catch (err) {
    if (missingTable(err)) return [];
    throw err;
  }
}

/**
 * Everything a book page shows, for whatever key was asked: an ISBN,
 * a number, or a record's id.
 *
 *   row      the book: tools/lib/card.js, led by the paperback
 *   doc      its deflated details as hex, or `full` for one a reader added
 *   corrected  the columns a page's admin corrected (books.js), over `doc`
 *   description  the one a publisher's list gave a book that had none
 *   issn     { issn, barcode } a page's admin gave it, over those of `doc`
 *   path     its own key; differs from the key when the page has moved, or
 *            the key names another of its formats
 *   same     the records combined into it, itself first
 *   siblings other books carrying the same ISBN, each with its path
 *
 * Null when there is no such book.
 */
export async function findBook(env, key) {
  const want = BookUrl.parse(key);
  let id = want.id;
  let row = null;
  if (want.number) {
    const hit = await all(env, 'SELECT id FROM book_numbers WHERE n = ?', [want.number])
      .catch((err) => { if (missingTable(err)) return []; throw err; });
    if (!hit.length) return null;
    id = hit[0].id;
  }
  if (want.isbn) {
    const rows = await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.isbn = ? LIMIT ' + SHARED_MAX, [want.isbn]);
    if (rows.length) row = BookUrl.books(rows)[0][0];
    else id = ((await recordsNaming(env, want.isbn))[0] || {}).id;
    if (!row && !id) {
      // Its page, if the barcode is that of one issue only.
      const ids = await issuesOf(env, want.isbn);
      if (ids.length === 1) id = ids[0];
    }
  }
  if (!row && id) row = (await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.id = ?', [id]))[0];
  if (!row) return null;

  const { books, cards } = await cardsOf(env, [row]);
  const units = books.get(row.id);
  const { path, ids, ...card } = cards.get(row.id);
  const lead = units[0][0];

  // One address per book: the other volumes of a set, each once.
  const shared = BookUrl.isbnOf(lead) ? (await sharing(env, [lead.isbn])).get(lead.isbn) : [lead];
  const others = BookUrl.isbnOf(lead) ? BookUrl.books(shared).filter((b) => b[0].id !== lead.id) : [];
  const paths = await pathsOf(env, others);
  return {
    row: card,
    ...(await details(env, lead)),
    path,
    same: units.flat(),
    siblings: others.map(([r]) => ({ ...r, path: paths.get(r.id) })),
  };
}

async function details(env, row) {
  const id = row.id;
  if (id.startsWith('community:')) {
    const d = await all(env, "SELECT doc FROM community_docs WHERE id = ? AND status = 'live'", [id]);
    return { doc: null, full: d.length ? JSON.parse(d[0].doc) : null };
  }
  const corrected = await all(env, 'SELECT fields FROM corrections WHERE id = ?', [id])
    .catch((err) => { if (missingTable(err)) return []; throw err; });
  const { description, notes, issn, ...fields } = corrected.length ? JSON.parse(corrected[0].fields) : {};
  if (row.dataset === Outside.DATASET) {
    const full = outsideRecord(row);
    return { doc: null, full: description ? { ...full, description: { text: description, source: 'given' } } : full };
  }
  const over = { ...(corrected.length ? { corrected: Object.keys(fields) } : {}), ...(description ? { description } : {}), ...(issn === undefined ? {} : { issn: Ean13.issnFrom(issn) || { issn: '', barcode: '' } }) };
  try {
    const d = await all(env, 'SELECT hex(d.doc) AS doc FROM books b JOIN docs d ON d.rowid = b.rowid WHERE b.id = ?', [id]);
    return { doc: d.length ? d[0].doc : null, ...over };
  } catch (err) {
    if (missingTable(err)) return { doc: null, ...over };
    throw err;
  }
}

/** An Open Library title is only its row: there is no more to keep of it. */
function outsideRecord(row) {
  const rec = {
    id: row.id,
    dataset: row.dataset,
    title: row.title,
    subtitle: row.subtitle || '',
    parallelTitle: '',
    authors: (row.authors || '').split(', ').filter(Boolean).map((name) => ({ name })),
    publisher: row.publisher || '',
    year: row.year,
    series: null,
    classification: '',
    notes: '',
    isbn: row.isbn,
    isbns: N.parseIsbns(row.isbn),
    language: row.language,
    openlibrary: row.id.slice(Outside.DATASET.length + 1),
  };
  // No description: the generated one would say it was published in Hong Kong.
  rec.copyright = N.buildCopyright(rec);
  return rec;
}
