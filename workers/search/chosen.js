/**
 * What the admin of a publisher's or an author's page set on it, for the page
 * itself. It is written by page-admin.js.
 *
 * `kind` is 'publisher' or 'author' throughout. Each has its own tables, alike
 * but for the name: publisher_pages.publisher, author_pages.author. Both are
 * names as the books have them.
 */
import ScopePath from '../../site/scope-path.js';

export const all = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);

export const orNone = (err) => {
  if (/no such table/.test(String(err && err.message))) return [];
  throw err;
};

export const holes = (list) => list.map(() => '?').join(',');

/** Where a page's picture is served, before its id. */
export const PICTURES = { publisher: '/api/publisher-logos/', author: '/api/author-photos/' };

/** recorded name -> the name its admin chose, for those of `names` that have one. */
export async function chosenNames(env, kind, names) {
  if (!names.length) return new Map();
  const rows = await all(env,
    `SELECT n.name AS recorded, g.name, g.created_at FROM ${kind}s n JOIN ${kind}s p ON p.main = n.main JOIN ${kind}_pages g ON g.${kind} = p.name` +
    ` WHERE g.name <> '' AND n.name IN (${holes(names)})` +
    // One of few books is not in the table of authors.
    ` UNION ALL SELECT ${kind}, name, created_at FROM ${kind}_pages WHERE name <> '' AND ${kind} IN (${holes(names)})` +
    ' ORDER BY 3 DESC', ...names, ...names).catch(orNone);
  return new Map(rows.map((r) => [r.recorded, r.name]));
}

/** recorded name -> the address its admin chose, for those that have one, or
 * for those of `names` only. */
export async function chosenSlugs(env, kind, names) {
  if (names && !names.length) return new Map();
  const only = (column) => (names ? ` AND ${column} IN (${holes(names)})` : '');
  const rows = await all(env,
    `SELECT n.name AS recorded, x.slug, g.created_at FROM ${kind}_profiles x JOIN ${kind}_pages g ON g.${kind} = x.${kind}` +
    ` JOIN ${kind}s p ON p.name = x.${kind} JOIN ${kind}s n ON n.main = p.main WHERE x.slug <> ''` + only('n.name') +
    // As in chosenNames.
    ` UNION ALL SELECT x.${kind}, x.slug, g.created_at FROM ${kind}_profiles x JOIN ${kind}_pages g ON g.${kind} = x.${kind}` +
    ` WHERE x.slug <> ''` + only('x.' + kind) + ' ORDER BY 3 DESC', ...(names || []), ...(names || [])).catch(orNone);
  return new Map(rows.map((r) => [r.recorded, r.slug]));
}

/** The name a page shows and its address. The admin can choose either; an
 * address they did not choose is made from the name. */
export function shown(page, main) {
  const name = page.chosen || main;
  return { name, slug: page.slug || ScopePath.scopeSlug(name) };
}

/** Whose page has the address `slug`, as its recorded name, or null. */
export async function ownerOf(env, kind, slug) {
  const [own] = await all(env, `SELECT ${kind} AS anchor FROM ${kind}_profiles WHERE slug = ?`, slug).catch(orNone);
  return own ? own.anchor : null;
}

/**
 * The recorded name `slug` leads to when capitals do not count: 'Kubrick' for
 * kubrick. Or null. Only for an address that leads nowhere as it is written.
 * A to Z only, as NOCASE is; other capitals are rare in the catalogue.
 */
export async function anyCase(env, kind, slug) {
  if (!/[a-z]/i.test(slug)) return null;
  const [[own], [listed], [address]] = await Promise.all([
    all(env, `SELECT ${kind} AS recorded FROM ${kind}_profiles WHERE slug = ? COLLATE NOCASE LIMIT 1`, slug).catch(orNone),
    all(env, `SELECT main AS recorded FROM ${kind}s WHERE slug = ? COLLATE NOCASE ORDER BY total DESC, main LIMIT 1`, slug).catch(orNone),
    all(env, `SELECT ${kind} AS recorded FROM ${kind}_addresses WHERE slug = ? COLLATE NOCASE LIMIT 1`, slug).catch(orNone),
  ]);
  const hit = own || listed || address;
  return hit ? hit.recorded : null;
}

/** What a page's admin wrote, by any of its recorded names. `anchor` is the
 * recorded name it is kept under, which stays the same when the main one changes. */
export async function pageOf(env, kind, names) {
  const [[page], [claimed]] = await Promise.all([
    all(env, `SELECT g.${kind} AS anchor, g.name, g.description, g.logo_id, x.slug, x.contacts FROM ${kind}_pages g LEFT JOIN ${kind}_profiles x ON x.${kind} = g.${kind} WHERE g.${kind} IN (${holes(names)})` +
      ' ORDER BY g.created_at LIMIT 1', ...names).catch(orNone),
    all(env, `SELECT 1 AS yes FROM ${kind}_claims WHERE status = 'approved' AND ${kind} IN (${holes(names)}) LIMIT 1`, ...names)
      .catch(orNone),
  ]);
  return {
    anchor: page ? page.anchor : names[0],
    chosen: page ? page.name : '',
    description: page ? page.description : '',
    logo: page && page.logo_id ? PICTURES[kind] + page.logo_id : '',
    slug: (page && page.slug) || '',
    contacts: JSON.parse((page && page.contacts) || '{}'),
    claimed: !!claimed,
  };
}

/** The recorded name an address leads to, if the page's admin gave it that one. */
export async function addressOf(env, kind, slug) {
  const [address] = await all(env, `SELECT ${kind} AS anchor FROM ${kind}_addresses WHERE slug = ?`, slug).catch(orNone);
  return address ? address.anchor : null;
}
