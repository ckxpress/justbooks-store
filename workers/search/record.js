/**
 * A book someone adds by hand, turned into the same three things an import
 * produces: the `books` row, the search text, and the full record.
 *
 * The normalisation is the importers' own (tools/lib/normalize.js, which in
 * turn shares site/derive.js and site/entities.js), and the search text is
 * site/tokenize.js — the same rule CONTRIBUTING.md states for the browser and
 * the build: one implementation, every consumer. A community record that
 * tokenised differently from a registry one would be a record search cannot
 * find.
 */
import N from '../../tools/lib/normalize.js';
import tokenize from '../../site/tokenize.js';
import Ean13 from '../../site/ean13.js';
import AuthorNames from '../../site/author-names.js';
import Corrections from '../../tools/lib/corrections.js';

export const COMMUNITY = 'community';

/* Registry rows are numbered from 1 by build-sqlite.js and tools/d1/sync.js
 * allocates new ones above the highest it sees. Community rows start far
 * above anything an import will reach, and sync.js leaves this range alone,
 * so an import planned while someone is adding a book cannot hand out the
 * same rowid and overwrite it with INSERT OR REPLACE. */
export const COMMUNITY_ROWID_BASE = 1000000000000;

const { CJK } = Corrections;

const LIMITS = {
  title: 300, subtitle: 300, parallelTitle: 300, author: 120, authors: 10,
  publisher: 200, series: 200, volume: 40, classification: 100, notes: 2000, description: 2000, language: 8,
};

const LANGS = new Set(['zh', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'pt', 'it', 'ru', 'vi', 'th', 'id', 'ms', 'und']);

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function text(v, max) {
  const s = N.clean(v);
  if (s.length > max) throw new InputError('too long: ' + s.slice(0, 20) + '…');
  return s;
}

/**
 * Validates what a reader typed and returns the record in importer shape,
 * without id (the caller mints it). Throws InputError on anything it cannot
 * accept.
 */
export function buildCommunityRecord(input) {
  input = input || {};
  const title = text(input.title, LIMITS.title);
  if (!title) throw new InputError('a title is required');

  const rawAuthors = Array.isArray(input.authors)
    ? input.authors
    : String(input.authors || '').split(/[,，、;；\n]/);
  const named = rawAuthors.map((a) => text(a, LIMITS.author)).filter(Boolean);
  const authors = [...named, ...contributorsMissing(named, input.contributors, input.publisher)]
    .slice(0, LIMITS.authors)
    .map((name) => {
      const display = N.displayName(name);
      return display === name ? { name } : { name, display };
    });

  // A magazine's number is as often given as its ISBN, which it is not.
  const issn = Ean13.issnFrom(input.issn) || Ean13.issnFrom(input.isbn);
  if (input.issn && !issn) throw new InputError('that is not an ISSN');
  const isbns = Ean13.issnFrom(input.isbn) ? [] : isbnsOf(input.isbn);
  const year = yearOf(input.year);
  const language = languageOf(input.language, title);
  const seriesTitle = text(input.series, LIMITS.series);
  const volume = text(input.volume, LIMITS.volume); // its number in the series

  const rec = {
    id: '',
    dataset: COMMUNITY,
    title,
    subtitle: text(input.subtitle, LIMITS.subtitle),
    parallelTitle: text(input.parallelTitle, LIMITS.parallelTitle),
    authors,
    publisher: text(input.publisher, LIMITS.publisher),
    year,
    series: seriesTitle ? { title: seriesTitle, ...(volume ? { number: volume } : {}) } : null,
    classification: text(input.classification, LIMITS.classification),
    notes: text(input.notes, LIMITS.notes),
    isbn: isbns.length ? isbns[0].isbn13 || isbns[0].isbn10 : '',
    isbns,
    ...(issn || {}),
    language,
  };
  const blurb = text(input.description, LIMITS.description);
  if (blurb) rec.description = { text: blurb, source: GIVEN };
  // The Open Library edition its details came from, when they did (lookup.js).
  if (/^OL\d+M$/.test(input.openlibrary || '')) rec.openlibrary = input.openlibrary;
  return describe(rec);
}

/** Where a description came from when somebody wrote it, not site/derive.js. */
const GIVEN = 'given';

const fold = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Those of `contributors`, such as "王強 譯；Barry Moser 插圖", whom `authors`
 * does not name yet, each as written. A name inside another is the same person:
 * a registry shortens some. The publisher as its own editor is left out.
 */
export function contributorsMissing(authors, contributors, publisher) {
  const have = AuthorNames.names(authors.join(', ')).map(fold);
  const house = fold(publisher);
  const out = [];
  for (const one of String(contributors || '').split(/[,，、;；\n]/)) {
    // 譯者：王強 is 王強.
    const said = text(one, LIMITS.author).replace(/^[^：:]{1,8}[：:]\s*/, '');
    const name = fold(AuthorNames.nameOf(said));
    if (!name || (house && house.includes(name)) || have.some((h) => h === name || (h.length > 1 && (h.includes(name) || name.includes(h))))) continue;
    have.push(name);
    out.push(said);
  }
  return out;
}

function describe(rec) {
  if (rec.description && rec.description.source === GIVEN) return { ...rec, copyright: N.buildCopyright(rec) };
  // The generated one says a book was published in Hong Kong; these were not.
  rec.description = rec.openlibrary ? null : N.buildDescription(rec);
  rec.copyright = N.buildCopyright(rec);
  return rec;
}

function isbnsOf(given) {
  if (!given) return [];
  const isbns = N.parseIsbns(String(given));
  if (!isbns.length) throw new InputError('that ISBN is not 10 or 13 digits');
  for (const i of isbns) {
    if (!validIsbn13(i.isbn13)) throw new InputError('that ISBN has a wrong check digit');
  }
  return isbns;
}

function yearOf(given) {
  if (given === undefined || given === null || given === '') return null;
  const year = parseInt(given, 10);
  const max = new Date().getUTCFullYear() + 2;
  if (!Number.isFinite(year) || year < 1400 || year > max) throw new InputError('year should be between 1400 and ' + max);
  return year;
}

function languageOf(given, title) {
  const language = String(given || '').trim().toLowerCase().slice(0, LIMITS.language) || (CJK.test(title) ? 'zh' : 'und');
  if (!LANGS.has(language)) throw new InputError('unknown language code');
  return language;
}

/* A corrected column from what was typed. Authors stay one line, as `books`
 * has them, so that "Beethoven, Ludwig van" is not taken apart. */
const CORRECTED = {
  title: (v) => text(v, LIMITS.title),
  subtitle: (v) => text(v, LIMITS.subtitle),
  parallel_title: (v) => text(v, LIMITS.parallelTitle),
  authors: (v) => text(v, 1200).split(/[,，、;；]/).map((a) => a.trim()).filter(Boolean).join(', '),
  publisher: (v) => text(v, LIMITS.publisher),
  year: yearOf,
  isbn: (v) => (isbnsOf(v)[0] || { isbn13: '' }).isbn13,
  series: (v) => text(v, LIMITS.series),
  language: (v, title) => languageOf(v, title),
};

/** What `input` changes in `row`, by column. What is left out, or is as it
 * was, is not in it, so an old value this form would refuse can stay. */
export function correctedFields(input, row) {
  const same = (a, b) => N.clean(a === null ? '' : a) === N.clean(b === null ? '' : b);
  const out = {};
  for (const column of Corrections.COLUMNS) {
    if (!(column in input) || same(input[column], row[column])) continue;
    // `row.issn` is the magazine's number, which the form has in the same box.
    const issn = column === 'isbn' && Ean13.issnFrom(input.isbn);
    if (issn) {
      if (!same(issn.barcode || issn.issn, row.issn || '')) out.issn = issn.barcode || issn.issn;
      continue;
    }
    const value = CORRECTED[column](input[column], input.title || row.title);
    if (!same(value, row[column])) out[column] = value;
  }
  if ('isbn' in input && !input.isbn && !row.isbn && row.issn) out.issn = '';
  if ('title' in out && !out.title) throw new InputError('a title is required');
  return out;
}

/** A member's record with corrected columns in it. */
export function correctedRecord(rec, fields) {
  const out = { ...rec };
  for (const [column, value] of Object.entries(fields)) {
    if (column === 'parallel_title') out.parallelTitle = value;
    else if (column === 'series') out.series = value ? { title: value } : null;
    else if (column === 'authors') out.authors = AuthorNames.split(value).map((name) => ({ name }));
    else if (column === 'description') out.description = value ? { text: value, source: GIVEN } : null;
    else if (column === 'issn') Object.assign(out, Ean13.issnFrom(value) || { issn: '', barcode: '' });
    else if (column === 'isbn') Object.assign(out, { isbn: value, isbns: isbnsOf(value) });
    else out[column] = value;
  }
  return describe(out);
}

function validIsbn13(d) {
  if (!/^\d{13}$/.test(d || '')) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(d[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(d[12]);
}

/** The `books` row, column for column as tools/build-sqlite.js insertBook() writes it. */
export function bookRow(rec) {
  const authors = (rec.authors || []).map((a) => a.display || a.name).join(', ');
  const display = Corrections.displayTitle(rec.title, rec.parallelTitle);
  return {
    id: rec.id,
    dataset: COMMUNITY,
    title: rec.title || '',
    parallel_title: rec.parallelTitle || '',
    title_display: display,
    zh_first: CJK.test(display) ? 0 : 1,
    subtitle: rec.subtitle || '',
    authors,
    publisher: rec.publisher || '',
    year: rec.year || null,
    isbn: rec.isbn || '',
    classification: rec.classification || '',
    language: rec.language || '',
    series: rec.series ? rec.series.title : '',
    ref: rec.ref || '',
    src: 0,
    price: null,
    currency: '',
    forsale: null,
    cover: '',
  };
}

/** The FTS text, built from the fields and in the order insertBook() uses. */
export function searchText(row) {
  return tokenize.indexTokens(
    [row.title, row.subtitle, row.parallel_title, row.authors, row.publisher,
      row.series, row.classification, row.isbn, row.ref, row.year]
      .filter(Boolean)
      .join(' ')
  ).join(' ');
}

export const BOOK_COLUMNS = [
  'id', 'dataset', 'title', 'parallel_title', 'title_display', 'zh_first',
  'subtitle', 'authors', 'publisher', 'year', 'isbn', 'classification',
  'language', 'series', 'ref', 'src', 'price', 'currency', 'forsale', 'cover',
];

export { N as normalize };
