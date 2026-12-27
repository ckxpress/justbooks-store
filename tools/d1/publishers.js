#!/usr/bin/env node
'use strict';

/**
 * Brings the `publishers` table (publishers.sql) up to date with the books D1
 * holds: which names are one publisher (tools/publishers/names.js), and how
 * many books it has. Only what changed is written.
 *
 *   node tools/d1/publishers.js <database-name>
 *   node tools/d1/publishers.js <database-name> --dry             plan only
 *   node tools/d1/publishers.js <database-name> --against <file.db>  read a file
 *
 * It reads D1 rather than the build's books.db because the English titles and
 * the books members add are only there. Run after every Worker deploy and
 * whenever books were added; until then a new name still has its page, only
 * not merged with its other spellings.
 */

const path = require('path');
const { makeReader } = require('./remote.js');
const { lit, batch, apply } = require('./statements.js');
const { mainNames, registrant } = require('../publishers/names.js');
const HAND = require('../publishers/hand.json');
const { scopeSlug } = require('../../site/scope-path.js');

const SCHEMA = path.join(__dirname, 'publishers.sql');

// Three short columns, so a page can be far larger than one of whole books.
const PAGE = 50000;

function readBooks(reader) {
  const publishers = new Map();
  for (let after = -1; ;) {
    const { rows } = reader.query(
      'SELECT rowid, publisher, isbn FROM books WHERE rowid > ' + after + ' ORDER BY rowid LIMIT ' + PAGE);
    if (!rows.length) return publishers;
    for (const r of rows) {
      if (!r.publisher) continue;
      let p = publishers.get(r.publisher);
      if (!p) publishers.set(r.publisher, p = { n: 0, ranges: new Set() });
      p.n++;
      const range = registrant(r.isbn);
      if (range) p.ranges.add(range);
    }
    after = rows[rows.length - 1].rowid;
  }
}

function readHeld(reader) {
  const held = new Map();
  if (!reader.query("SELECT name FROM sqlite_master WHERE name = 'publishers'").rows.length) return held;
  for (let after = ''; ;) {
    const { rows } = reader.query(
      'SELECT name, slug, main, total FROM publishers WHERE name > ' + lit(after) + ' ORDER BY name LIMIT ' + PAGE);
    if (!rows.length) return held;
    for (const r of rows) held.set(r.name, r);
    after = rows[rows.length - 1].name;
  }
}

/** The names publishers' admins chose, each with the recorded name it is for.
 * Books that later come in under a chosen name are then that publisher's. */
function readChosen(reader) {
  if (!reader.query("SELECT name FROM sqlite_master WHERE name = 'publisher_pages'").rows.length) return [];
  return reader.query("SELECT publisher, name FROM publisher_pages WHERE name <> ''").rows.map((r) => [r.publisher, r.name]);
}

/** The recorded names that members' claims and pages are kept under. */
function readAnchors(reader) {
  if (!reader.query("SELECT name FROM sqlite_master WHERE name = 'publisher_claims'").rows.length) return [];
  return reader.query('SELECT publisher FROM publisher_pages UNION SELECT publisher FROM publisher_claims').rows.map((r) => r.publisher);
}

/** SQL for the anchors no book has any more, such as a spelling an import
 * corrected: what was under it goes to another name of the same publisher. */
function moves(anchors, held, want) {
  const out = [];
  for (const name of anchors) {
    if (want.has(name) || !held.has(name)) continue;
    const { main } = held.get(name);
    const other = [...held.values()].find((h) => h.main === main && want.has(h.name));
    if (!other) continue;
    for (const table of ['publisher_pages', 'publisher_claims', 'publisher_addresses']) {
      out.push('UPDATE OR IGNORE ' + table + ' SET publisher = ' + lit(want.get(other.name).main) + ' WHERE publisher = ' + lit(name) + ';');
    }
  }
  return out;
}

/** The rows the table should have, by name. */
function wanted(publishers, held, chosen = []) {
  const hand = { same: [...HAND.same, ...chosen], apart: HAND.apart };
  const main = mainNames(publishers, new Map([...held].map(([name, r]) => [name, r.main])), hand);
  const totals = new Map();
  for (const [name, m] of main) totals.set(m, (totals.get(m) || 0) + publishers.get(name).n);
  return new Map([...main].map(([name, m]) => [name, { name, slug: scopeSlug(name), main: m, total: totals.get(m) }]));
}

/** SQL that turns `held` into `want`. */
function statements(held, want) {
  const sets = [...want.values()].filter((w) => {
    const h = held.get(w.name);
    return !h || h.slug !== w.slug || h.main !== w.main || h.total !== w.total;
  });
  const dels = [...held.keys()].filter((name) => !want.has(name));
  const out = [
    ...batch(dels.map(lit), 'DELETE FROM publishers WHERE name IN (', ');'),
    ...batch(sets.map((s) => '(' + [s.name, s.slug, s.main, s.total].map(lit).join(',') + ')'),
      'INSERT OR REPLACE INTO publishers (name, slug, main, total) VALUES ', ';'),
  ];
  return { sql: out, sets: sets.length, dels: dels.length };
}

function main(args) {
  const dbName = args[0];
  const at = args.indexOf('--against');
  const against = at === -1 ? null : args[at + 1];
  if (!dbName || dbName.startsWith('--')) {
    console.error('usage: node tools/d1/publishers.js <database-name> [--dry] [--against <file.db>]');
    process.exit(2);
  }
  const reader = makeReader({ dbName, against });
  const publishers = readBooks(reader);
  const held = readHeld(reader);
  const want = wanted(publishers, held, readChosen(reader));
  // An answer cut short must not take the pages of half the publishers down.
  if (want.size < held.size / 2) {
    throw new Error('found ' + want.size + ' publisher names where there were ' + held.size + ': not writing');
  }
  const plan = statements(held, want);
  // First, as `held` is what says where they go.
  plan.sql.unshift(...moves(readAnchors(reader), held, want));
  const pages = new Set([...want.values()].map((w) => w.main)).size;
  console.log(want.size.toLocaleString('en-US') + ' names, ' + pages.toLocaleString('en-US') + ' publishers; ' +
    plan.sets.toLocaleString('en-US') + ' rows to write, ' + plan.dels.toLocaleString('en-US') + ' to remove');
  if (args.includes('--dry') || against) return;

  apply(dbName, 'publishers', SCHEMA, plan.sql);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { wanted, statements, moves };
