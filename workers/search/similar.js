/**
 * Whether a book someone is about to add may be one the catalogue has.
 *
 * One with its ISBN and title is that book. Anything less is a guess, which
 * the person adding it decides (site/market.js): a title much the same, under
 * the same publisher or author. Records with two different ISBNs are never
 * offered: those are two editions, and each has its own entry.
 */
import AuthorNames from '../../site/author-names.js';
import BookUrl from '../../site/book-url.js';
import ScopePath from '../../site/scope-path.js';
import Tokenize from '../../site/tokenize.js';
import { asBooks, recordsNaming } from './book.js';
import { publisherNamed } from './publisher.js';
import { BOOK_COLUMNS } from './record.js';

const SHOWN = 3;
const CANDIDATES = 40;
const WORDS = 24;

const COLUMNS = BOOK_COLUMNS.map((c) => 'b.' + c).join(', ');
const all = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);

/** Letters and digits only, the same however wide or punctuated. */
const fold = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/臺/g, '台').replace(/[^\p{L}\p{N}]+/gu, '');

const DIGITS = '一二三四五六七八九';
/** Which volume, edition or year a title says it is: 第三冊 and 3 are the same. */
function numbers(title) {
  const found = String(title || '').normalize('NFKC').toLowerCase()
    .match(/\d+[a-z]?|(?<=第)[一二三四五六七八九十百]+|[一二三四五六七八九十]+(?=[冊册卷集輯部篇版])|[上中下](?=[冊册卷集篇)]|$)/g) || [];
  return found.map((n) => (DIGITS.includes(n) ? DIGITS.indexOf(n) + 1 : n)).join(' ');
}

/** How alike two texts are, by the pairs of characters they share: 0 to 1. */
function likeness(a, b) {
  if (a === b) return 1;
  const pairs = (s) => [...s].slice(1).map((c, i) => [...s][i] + c);
  const [x, y] = [pairs(a), pairs(b)];
  if (!x.length || !y.length) return 0;
  const left = [...y];
  let shared = 0;
  for (const p of x) {
    const at = left.indexOf(p);
    if (at !== -1) { shared++; left.splice(at, 1); }
  }
  return (2 * shared) / (x.length + y.length);
}

/** A title and its subtitle, wherever the subtitle was written. */
function parts({ title, subtitle }) {
  const [main, ...rest] = String(title || '').normalize('NFKC').split(/\s*[:;(\/=—─–【]\s*|\s+-\s+/);
  const more = [...rest, subtitle || ''].join(' ');
  return { full: fold(title) + fold(subtitle), main: fold(main) || fold(title), rest: fold(more), said: numbers(title + ' ' + (subtitle || '')), mainSaid: numbers(main) };
}

/** 2 for the same words, 1 for much the same, 0 for another book. */
function alike(a, b) {
  const [x, y] = [parts(a), parts(b)];
  if (!x.full || !y.full) return 0;
  if (x.full === y.full) return 2;
  // A subtitle only one of them has says nothing against the other.
  if (x.main === y.main && x.mainSaid === y.mainSaid && (!x.rest || !y.rest)) return 1;
  if (x.said !== y.said) return 0;
  if (x.main === y.main && likeness(x.rest, y.rest) >= 0.6) return 1;
  return likeness(x.full, y.full) >= 0.75 ? 1 : 0;
}

/** The best fit between any of the titles each goes by. */
function sameTitle(a, b) {
  const forms = (r) => [{ title: r.title, subtitle: r.subtitle }, ...(r.parallel_title ? [{ title: r.parallel_title, subtitle: '' }] : [])];
  return Math.max(...forms(a).flatMap((x) => forms(b).map((y) => alike(x, y))));
}

/** Whether one title could be the other's, for books known to share an ISBN.
 * Only another volume of a set must not pass: each often has the set's. */
function related(a, b) {
  const [x, y] = [parts(a), parts(b)];
  const [m, n] = [x.said, y.said].map((s) => s.split(' ').filter(Boolean));
  if (m.length && n.length && !m.every((s) => n.includes(s)) && !n.every((s) => m.includes(s))) return false;
  return x.full.includes(y.main) || y.full.includes(x.main) || likeness(x.main, y.main) >= 0.5;
}

const ENDING = /(股份有限公司|有限公司|companylimited|coltd|limited|ltd|inc|llc)$/;
const TRADE = /(出版社|出版公司|出版事業|出版|publishing|publishers|publications|press|books)$/;
/** A publisher's name without what only says that it is one. */
function core(name) {
  if (ScopePath.isPlaceholder(name || '')) return '';
  const cut = (s, ending) => (s.replace(ending, '').length >= 2 ? s.replace(ending, '') : s);
  return cut(cut(fold(name), ENDING), TRADE);
}

const authorsOf = (row) => AuthorNames.names(row.authors).map(fold);

/** 1 if they share a publisher or an author, 0 if not, null if one of them does not say. */
function samePeople(row, other, publishers) {
  const [p, q] = [core(row.publisher), core(other.publisher)];
  if (p && q && (publishers.has(q) || p.includes(q) || q.includes(p))) return 1;
  const [a, b] = [authorsOf(row), authorsOf(other)];
  if (a.some((name) => b.includes(name))) return 1;
  return (p && q) || (a.length && b.length) ? 0 : null;
}

/**
 * How likely `other` is the book in `row`, 0 for not. Both are rows of `books`,
 * and `publishers` the core of every spelling of `row`'s publisher.
 */
export function likely(row, other, publishers = new Set([core(row.publisher)])) {
  if (row.isbn && row.isbn === other.isbn) return 4;
  if (row.isbn && other.isbn) return 0;
  const title = sameTitle(row, other);
  const people = title && samePeople(row, other, publishers);
  if (people) return 1 + title;
  // The very same title, and nothing to say whose either is.
  return title === 2 && people === null ? 1 : 0;
}

const quoted = (words, joint) => '(' + words.map((w) => '"' + w + '"').join(joint) + ')';
const tokens = (text) => [...new Set(Tokenize.indexTokens(String(text || '').normalize('NFKC')))].slice(0, WORDS);

function matching(env, match) {
  return all(env, 'SELECT ' + COLUMNS + ' FROM books_fts f JOIN books b ON b.rowid = f.rowid WHERE f.books_fts MATCH ? ORDER BY f.rank LIMIT ' + CANDIDATES, match);
}

/**
 * { have, similar } for a row about to be added: `have` is the record that is
 * this very book, or null, and `similar` up to three books it may be, as cards
 * of a search. `spellings` are the recorded names of its publisher, if known.
 * `same` is the one of those with the very same title, and a publisher or
 * author in common, unless their years differ; null for none. `numbered` is the
 * only book with its ISBN, when the title is written another way there.
 */
export async function findSimilar(env, row, spellings) {
  const names = spellings || (row.publisher && (await publisherNamed(env, row.publisher) || {}).names) || [row.publisher];
  const publishers = new Set([row.publisher, ...names].map(core).filter(Boolean));

  const title = tokens(row.title);
  const people = [...[...publishers].slice(0, 6), ...AuthorNames.names(row.authors).slice(0, 4)]
    .map(tokens).filter((w) => w.length).map((w) => quoted(w, ' AND '));
  const [shared, naming, near, titled] = await Promise.all([
    row.isbn ? all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.isbn = ? LIMIT 20', row.isbn) : [],
    row.isbn ? recordsNaming(env, row.isbn) : [],
    title.length && people.length ? matching(env, quoted(title, ' OR ') + ' AND (' + people.join(' OR ') + ')') : [],
    // One word is in too many titles to rank them all, unless it is all there is.
    title.length > 1 || (title.length && !people.length) ? matching(env, quoted(title, ' AND ')) : [],
  ]);
  // The rule since before this file: that book, whoever is said to have made it.
  const have = shared.find((r) => fold(r.title) === fold(row.title) || fold(r.title_display) === fold(row.title)) || null;
  if (have) return { have, similar: [], same: null, numbered: null };
  const numbered = shared.length && BookUrl.books(shared).length === 1 ? BookUrl.books(shared)[0][0] : null;

  const named = naming.length
    ? await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.id IN (' + naming.map(() => '?').join(',') + ')', ...naming.map((r) => r.id)) : [];
  const scores = new Map();
  for (const r of named) scores.set(r.id, [r, 4]);
  for (const r of [...shared, ...near, ...titled]) {
    const score = scores.has(r.id) ? 0 : likely(row, r, publishers);
    if (score) scores.set(r.id, [r, score]);
  }
  const ranked = [...scores.values()].sort((a, b) => b[1] - a[1]);
  const best = ranked.slice(0, SHOWN * 3).map(([r]) => r);
  const twin = ranked.find(([r, score]) => score === 3 && (!row.year || !r.year || Number(row.year) === Number(r.year)));
  return {
    have: null,
    similar: best.length ? (await asBooks(env, best)).slice(0, SHOWN) : [],
    same: twin ? (await asBooks(env, [twin[0]]))[0] : null,
    numbered: numbered && related(row, numbered) ? numbered : null,
  };
}
