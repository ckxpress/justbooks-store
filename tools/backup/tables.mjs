/**
 * What the nightly backup leaves out: what the next rebuild or deploy makes
 * again, and what is gone within a day anyway.
 *
 * It is a list of what NOT to keep, so that a table nobody told it about is
 * backed up rather than forgotten.
 */
export const LEFT_OUT = new Set([
  // The catalogue, from git (tools/d1/import.sh, sync.js) and its tables of names.
  // The books members added are kept: see OWN_BOOKS.
  'books', 'docs', 'facet_counts', 'publishers', 'authors', 'editions', 'other_isbns',
  // Open Library's answers, asked again when needed.
  'outside_books',
  // Counts and codes of the day.
  'outside_lookups', 'signin_codes', 'signin_checks', 'photo_reads', 'photo_caps',
]);

/** SQLite's and Cloudflare's own tables, and the search index. */
export const isInternal = (name) => /^(sqlite_|_cf_|d1_|books_fts|probe)/.test(name);

/** The rows of `books` that are not in git: members' own, and the English titles
 * (tools/d1/outside.js) that a member has or ordered. The other English titles
 * come back by running english-titles.yml. */
export const OWN_BOOKS = 'rowid >= 500000000000 AND (rowid >= 1000000000000 OR id IN (' +
  'SELECT book_id FROM shelves UNION SELECT book_id FROM copies UNION SELECT book_id FROM requests))';
