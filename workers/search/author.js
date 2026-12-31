/**
 * Which author an address names, and the books that name them.
 *
 * `books.authors` is one line for all of a book's authors, so there is no
 * column to look an author up by. The search index finds the lines that might
 * name one and site/author-names.js reads who they do name. The `authors`
 * table, made by tools/d1/authors.js, only says which names are one author.
 */
import AuthorNames from '../../site/author-names.js';
import ScopePath from '../../site/scope-path.js';
import Tokenize from '../../site/tokenize.js';
import { asBooks, COLUMNS, numberedPage } from './book.js';
import { addressOf, all, anyCase, chosenNames, chosenSlugs, orNone, ownerOf, pageOf, shown } from './chosen.js';

// The most spellings one name has is under ten.
const NAMES_MAX = 30;
// The most books one name has is about a thousand.
const LINES_MAX = 5000;

/** Rows of the books whose author line has every word of one of `names`. */
function linesWith(env, names, columns) {
  const words = names.map((name) => [...new Set(Tokenize.indexTokens(name))]).filter((w) => w.length);
  if (!words.length) return [];
  const match = words.map((w) => '(' + w.map((t) => '"' + t + '"').join(' AND ') + ')').join(' OR ');
  // The index has the title and publisher too. A word of the name has to be
  // in the author line itself.
  const longest = [...new Set(words.map((w) => w.reduce((a, b) => (b.length > a.length ? b : a))))];
  return all(env,
    'SELECT ' + columns + ' FROM books_fts f JOIN books b ON b.rowid = f.rowid' +
      ' WHERE f.books_fts MATCH ? AND (' + longest.map(() => 'instr(lower(b.authors), ?) > 0').join(' OR ') + ')' +
      ' LIMIT ' + LINES_MAX,
    match, ...longest);
}

/**
 * { name, slug, main, names, total, page }, or null. `name` is the one shown:
 * what the author chose (page-admin.js), else `main`. `slug` is their address:
 * also what they chose, else made from the name. `names` are the recorded
 * spellings, the main one first. `total` is null for an author who is not in
 * the table.
 */
export async function findAuthor(env, key) {
  const [own, [hit]] = await Promise.all([
    ownerOf(env, 'author', key),
    all(env, 'SELECT main, total FROM authors WHERE slug = ? LIMIT 1', key).catch(orNone),
  ]);
  // First, so that a name that comes in later does not take the address over.
  const chosen = own && await authorNamed(env, own);
  if (chosen) return chosen;
  if (hit) return described(env, hit);
  // An address or name the author chose, now or before.
  // Before the names not in the table: one written in two ways is in it.
  const recorded = await addressOf(env, 'author', key) || await anyCase(env, 'author', key);
  return recorded ? authorNamed(env, recorded) : unlisted(env, key, key, true);
}

/** The same, by one of the recorded names. */
export async function authorNamed(env, name) {
  const [hit] = await all(env, 'SELECT main, total FROM authors WHERE name = ?', name).catch(orNone);
  return hit ? described(env, hit) : unlisted(env, name, ScopePath.scopeSlug(name));
}

async function described(env, { main, total }) {
  const spellings = await all(env, 'SELECT name FROM authors WHERE main = ? LIMIT ' + NAMES_MAX, main);
  const names = [main, ...spellings.map((r) => r.name).filter((n) => n !== main)];
  const page = await pageOf(env, 'author', names);
  return { ...shown(page, main), main, names, total, page };
}

/** The table leaves out authors of few books whose address has the very words
 * of the name, for the index to find. With `loose`, capitals do not count if
 * nobody has the address as it is written. */
async function unlisted(env, words, slug, loose = false) {
  if (ScopePath.isPlaceholder(words)) return null;
  const found = new Set();
  for (const row of await linesWith(env, [words], 'b.authors')) {
    for (const name of AuthorNames.names(row.authors)) if (ScopePath.scopeSlug(name).toLowerCase() === slug.toLowerCase()) found.add(name);
  }
  const exact = [...found].filter((name) => ScopePath.scopeSlug(name) === slug);
  const names = (exact.length || !loose ? exact : [...found]).sort().slice(0, NAMES_MAX);
  if (!names.length) return null;
  const page = await pageOf(env, 'author', names);
  return { ...shown(page, names[0]), main: names[0], names, total: null, page };
}

/** Every record that names the author, by one of `names`. */
async function recordsBy(env, names) {
  const wanted = new Set(names);
  return (await linesWith(env, names, COLUMNS + ', b.title_display, b.zh_first'))
    .filter((row) => AuthorNames.names(row.authors).some((name) => wanted.has(name)));
}

/** All of an author's books, each once, as numberedPage's `books`. */
export async function allAuthorBooks(env, { names }) {
  return (await numberedPage(env, await recordsBy(env, names), 0)).books;
}

/**
 * Page `n` of an author's books, each once whichever formats it is in, as
 * { rows, total, page, pages, near }. `near` are the people they share most
 * books with.
 */
export async function authorBooks(env, { names }, n) {
  const wanted = new Set(names);
  const lines = await recordsBy(env, names);
  const { books, slice, pages } = await numberedPage(env, lines, n);
  const counts = new Map();
  for (const row of books) {
    for (const name of AuthorNames.names(row.authors)) {
      if (!wanted.has(name) && !ScopePath.isPlaceholder(name)) counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  const near = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name]) => name);
  const [chosen, slugs] = await Promise.all([chosenNames(env, 'author', near), chosenSlugs(env, 'author', near)]);
  return {
    rows: await asBooks(env, slice.map(({ title_display, zh_first, ...row }) => row)),
    total: books.length,
    page: n,
    pages,
    // By address: two of the names can be one author's.
    near: [...new Map(near.map((recorded) => {
      const name = chosen.get(recorded) || recorded;
      const slug = slugs.get(recorded) || ScopePath.scopeSlug(name);
      return [slug, { name, slug }];
    })).values()],
  };
}

/** Every author with at least `min` books, as [name, total], and their
 * address if they chose one. So with the name. */
export async function listAuthors(env, min) {
  const rows = await all(env, 'SELECT name, total FROM authors WHERE name = main AND total >= ? ORDER BY name', min);
  const chosen = new Map((await all(env,
    "SELECT p.main, g.name FROM author_pages g JOIN authors p ON p.name = g.author WHERE g.name <> '' ORDER BY g.created_at DESC").catch(orNone))
    .map((r) => [r.main, r.name]));
  const slugs = await chosenSlugs(env, 'author');
  return rows.map((r) => [chosen.get(r.name) || r.name, r.total, ...(slugs.has(r.name) ? [slugs.get(r.name)] : [])]);
}
