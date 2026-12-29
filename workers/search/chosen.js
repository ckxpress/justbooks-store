/**
 * What the admin of a publisher's or an author's page set on it, for the page
 * itself. It is written by page-admin.js.
 *
 * `kind` is 'publisher' or 'author' throughout. Each has its own tables, alike
 * but for the name: publisher_pages.publisher, author_pages.author. Both are
 * names as the books have them.
 */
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

/** What a page's admin wrote, by any of its recorded names. `anchor` is the
 * recorded name it is kept under, which stays the same when the main one changes. */
export async function pageOf(env, kind, names) {
  // Only publishers have an address and contacts of their own.
  const more = kind === 'publisher'
    ? ['x.slug, x.contacts', ' LEFT JOIN publisher_profiles x ON x.publisher = g.publisher']
    : ["'' AS slug, NULL AS contacts", ''];
  const [[page], [claimed]] = await Promise.all([
    all(env, `SELECT g.${kind} AS anchor, g.name, g.description, g.logo_id, ${more[0]} FROM ${kind}_pages g${more[1]} WHERE g.${kind} IN (${holes(names)})` +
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
