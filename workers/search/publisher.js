/**
 * Which publisher an address names, and every spelling of it. The table is
 * made by tools/d1/publishers.js; the rules are tools/publishers/names.js.
 */
import ScopePath from '../../site/scope-path.js';

const all = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);

const orNone = (err) => {
  if (/no such table/.test(String(err && err.message))) return [];
  throw err;
};

// Bindings D1 takes in one query, less those the rest of it needs. The most
// spellings a publisher has is about a dozen.
const NAMES_MAX = 90;

const holes = (list) => list.map(() => '?').join(',');

/** main name -> the name its admin chose for it (publisher-admin.js). */
async function chosenNames(env, mains) {
  if (!mains.length) return new Map();
  const rows = await all(env,
    "SELECT p.main, g.name FROM publisher_pages g JOIN publishers p ON p.name = g.publisher WHERE g.name <> '' AND p.main IN (" +
    holes(mains) + ') ORDER BY g.created_at DESC', ...mains).catch(orNone);
  return new Map(rows.map((r) => [r.main, r.name]));
}

/** What a publisher's admin wrote, by any of its recorded names. `anchor` is the
 * recorded name it is kept under, which stays the same when the main one changes. */
async function pageOf(env, names) {
  const [[page], [claimed]] = await Promise.all([
    all(env, 'SELECT publisher, name, description, logo_id FROM publisher_pages WHERE publisher IN (' + holes(names) +
      ') ORDER BY created_at LIMIT 1', ...names).catch(orNone),
    all(env, "SELECT 1 AS yes FROM publisher_claims WHERE status = 'approved' AND publisher IN (" + holes(names) + ') LIMIT 1', ...names)
      .catch(orNone),
  ]);
  return {
    anchor: page ? page.publisher : names[0],
    chosen: page ? page.name : '',
    description: page ? page.description : '',
    logo: page && page.logo_id ? '/api/publisher-logos/' + page.logo_id : '',
    claimed: !!claimed,
  };
}

/**
 * { name, main, names, total, near, page }, or null. `name` is the one shown
 * and the one the address is made from: what the publisher's admin chose, else
 * `main`. `names` are the recorded spellings, for finding its books. `total` is
 * null for a publisher added since the table was last made, and `near` are six
 * of about its size.
 */
export async function findPublisher(env, key) {
  const [hit] = await all(env, 'SELECT main, total FROM publishers WHERE slug = ? LIMIT 1', key).catch(orNone);
  if (hit) return described(env, hit);
  // A name its admin chose, now or before.
  const [address] = await all(env, 'SELECT publisher FROM publisher_addresses WHERE slug = ?', key).catch(orNone);
  if (address) return publisherNamed(env, address.publisher);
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
  const page = await pageOf(env, [book.publisher]);
  return { name: page.chosen || book.publisher, main: book.publisher, names: [book.publisher], total: null, near: [], page };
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
  const [page, chosen] = await Promise.all([pageOf(env, spellings), chosenNames(env, near)]);
  return {
    name: page.chosen || main,
    main,
    names: spellings,
    total,
    near: near.map((n) => chosen.get(n) || n),
    page,
  };
}

/** Every publisher with at least `min` books, as [name, total, other names].
 * The name is the one its admin chose, if any. */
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
  return [...out.values()];
}
