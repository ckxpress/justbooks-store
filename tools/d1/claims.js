'use strict';

/**
 * What publishers.js and authors.js need of the pages that members run
 * (workers/search/page-admin.js). `kind` is 'publisher' or 'author'.
 */

const { lit } = require('./statements.js');

const has = (reader, table) => reader.query('SELECT name FROM sqlite_master WHERE name = ' + lit(table)).rows.length > 0;

/** The names the pages' admins chose, each with the recorded name it is for.
 * Books that later come in under a chosen name then belong to that page. */
function readChosen(reader, kind) {
  if (!has(reader, kind + '_pages')) return [];
  return reader.query(`SELECT ${kind} AS recorded, name FROM ${kind}_pages WHERE name <> ''`).rows.map((r) => [r.recorded, r.name]);
}

/** The recorded names that members' claims and pages are kept under. */
function readAnchors(reader, kind) {
  if (!has(reader, kind + '_claims')) return [];
  return reader.query(`SELECT ${kind} AS recorded FROM ${kind}_pages UNION SELECT ${kind} FROM ${kind}_claims`).rows.map((r) => r.recorded);
}

/** SQL for the anchors no book has any more, such as a spelling an import
 * corrected: what was under it goes to another name of the same page. `names`
 * has every recorded name, and `want` the rows the table should have. */
function moves(kind, anchors, held, want, names = want) {
  const out = [];
  for (const name of anchors) {
    if (names.has(name) || !held.has(name)) continue;
    const { main } = held.get(name);
    const other = [...held.values()].find((h) => h.main === main && names.has(h.name));
    if (!other) continue;
    const to = want.has(other.name) ? want.get(other.name).main : other.name;
    for (const table of ['_pages', '_claims', '_addresses', ...(kind === 'publisher' ? ['_profiles'] : [])]) {
      out.push(`UPDATE OR IGNORE ${kind}${table} SET ${kind} = ${lit(to)} WHERE ${kind} = ${lit(name)};`);
    }
  }
  return out;
}

module.exports = { readChosen, readAnchors, moves };
