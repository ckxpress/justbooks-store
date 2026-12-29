/**
 * Which publisher an address names, and every spelling of it. The table is
 * made by tools/d1/publishers.js; the rules are tools/publishers/names.js.
 */
import ScopePath from '../../site/scope-path.js';
import { asBooks, COLUMNS, numberedPage } from './book.js';
import { addressOf, all, chosenNames, holes, orNone, pageOf } from './chosen.js';

// Bindings D1 takes in one query, less those the rest of it needs. The most
// spellings a publisher has is about a dozen.
const NAMES_MAX = 90;

/**
 * { name, slug, main, names, total, near, page }, or null. `name` is the one
 * shown: what the publisher's admin chose, else `main`. `slug` is its address:
 * also what the admin chose, else made from the name. `names` are the recorded
 * spellings, for finding its books. `total` is null for a publisher added since
 * the table was last made, and `near` are six of about its size, as
 * { name, slug }.
 */
export async function findPublisher(env, key) {
  const [[own], [hit]] = await Promise.all([
    all(env, 'SELECT publisher FROM publisher_profiles WHERE slug = ?', key).catch(orNone),
    all(env, 'SELECT main, total FROM publishers WHERE slug = ? LIMIT 1', key).catch(orNone),
  ]);
  // First, so that a name that comes in later does not take the address over.
  const chosen = own && await publisherNamed(env, own.publisher);
  if (chosen) return chosen;
  if (hit) return described(env, hit);
  // An address or name its admin chose, now or before.
  const recorded = await addressOf(env, 'publisher', key);
  if (recorded) return publisherNamed(env, recorded);
  // Not in the table yet. The address has dashes where the name may have spaces.
  return unlisted(env, [...new Set([key, key.replace(/-/g, ' ')])]);
}

/** The same, by one of its recorded names. */
export async function publisherNamed(env, name) {
  const [hit] = await all(env, 'SELECT main, total FROM publishers WHERE name = ?', name).catch(orNone);
  return hit ? described(env, hit) : unlisted(env, [name]);
}

async function unlisted(env, names) {
  names = names.filter((n) => !ScopePath.isPlaceholder(n));
  if (!names.length) return null;
  const [book] = await all(env, 'SELECT publisher FROM books WHERE publisher IN (' + holes(names) + ') LIMIT 1', ...names);
  if (!book) return null;
  const page = await pageOf(env, 'publisher', [book.publisher]);
  return { ...shown(page, book.publisher), main: book.publisher, names: [book.publisher], total: null, near: [], page };
}

function shown(page, main) {
  const name = page.chosen || main;
  return { name, slug: page.slug || ScopePath.scopeSlug(name) };
}

/** main name -> the address its admin chose, for those that have one, or for
 * those of `mains` only. */
async function chosenSlugs(env, mains) {
  if (mains && !mains.length) return new Map();
  const rows = await all(env,
    'SELECT p.main, x.slug FROM publisher_profiles x JOIN publisher_pages g ON g.publisher = x.publisher JOIN publishers p ON p.name = x.publisher' +
    " WHERE x.slug <> ''" + (mains ? ' AND p.main IN (' + holes(mains) + ')' : '') + ' ORDER BY g.created_at DESC', ...(mains || [])).catch(orNone);
  return new Map(rows.map((r) => [r.main, r.slug]));
}

async function described(env, { main, total }) {
  const [names, below, above] = await Promise.all([
    all(env, 'SELECT name FROM publishers WHERE main = ? LIMIT ' + NAMES_MAX, main),
    all(env, 'SELECT name FROM publishers WHERE name = main AND (total, name) < (?, ?) ORDER BY total DESC, name DESC LIMIT 3', total, main),
    all(env, 'SELECT name FROM publishers WHERE name = main AND (total, name) > (?, ?) ORDER BY total, name LIMIT 3', total, main),
  ]);
  // The main one first: it is the one shown on the filter.
  const spellings = [main, ...names.map((r) => r.name).filter((n) => n !== main)].slice(0, NAMES_MAX);
  const near = [...above.reverse(), ...below].map((r) => r.name);
  const [page, chosen, slugs] = await Promise.all([pageOf(env, 'publisher', spellings), chosenNames(env, 'publisher', near), chosenSlugs(env, near)]);
  return {
    ...shown(page, main),
    main,
    names: spellings,
    total,
    near: near.map((n) => {
      const name = chosen.get(n) || n;
      return { name, slug: slugs.get(n) || ScopePath.scopeSlug(name) };
    }),
    page,
  };
}

/**
 * Page `n` of a publisher's books, each once whichever formats it is in, as
 * { rows, total, page, pages }.
 */
export async function publisherBooks(env, { names }, n) {
  // Only what it takes to tell books apart and sort them. The largest
  // publishers have ten thousand, of which a page shows fifty.
  const records = await all(env,
    "SELECT id, dataset, title, parallel_title, subtitle, isbn, CASE cover WHEN '' THEN '' ELSE '1' END AS cover, zh_first, title_display" +
    ' FROM books WHERE publisher IN (' + holes(names) + ')', ...names);
  const { books, slice, pages } = await numberedPage(env, records, n);
  const ids = slice.map((r) => r.id);
  const found = ids.length ? await all(env, 'SELECT ' + COLUMNS + ' FROM books b WHERE b.id IN (' + holes(ids) + ')', ...ids) : [];
  const byId = new Map(found.map((r) => [r.id, r]));
  return {
    rows: await asBooks(env, ids.filter((id) => byId.has(id)).map((id) => byId.get(id))),
    total: books.length,
    page: n,
    pages,
  };
}

/** All of a publisher's books, each once, as numberedPage's `books`. */
export async function allPublisherBooks(env, { names }) {
  const records = await all(env, 'SELECT ' + COLUMNS + ', b.title_display, b.zh_first FROM books b WHERE b.publisher IN (' + holes(names) + ')', ...names);
  return (await numberedPage(env, records, 0)).books;
}

/** Every publisher with at least `min` books, as [name, total, other names],
 * and its address if its admin chose one. So with the name. */
export async function listPublishers(env, min) {
  const rows = await all(env, 'SELECT name, main, total FROM publishers WHERE total >= ? ORDER BY main, name', min);
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.main)) out.set(r.main, [r.main, r.total, []]);
    if (r.name !== r.main) out.get(r.main)[2].push(r.name);
  }
  const chosen = await all(env,
    "SELECT p.main, g.name FROM publisher_pages g JOIN publishers p ON p.name = g.publisher WHERE g.name <> '' ORDER BY g.created_at DESC").catch(orNone);
  for (const { main, name } of chosen) {
    const row = out.get(main);
    if (!row) continue;
    row[0] = name;
    row[2] = [...new Set([main, ...row[2]])].filter((n) => n !== name);
  }
  for (const [main, slug] of await chosenSlugs(env)) if (out.has(main)) out.get(main)[3] = slug;
  return [...out.values()];
}
