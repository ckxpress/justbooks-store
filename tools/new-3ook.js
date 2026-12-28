#!/usr/bin/env node
'use strict';

/**
 * Prints how many 3ook.com titles the catalogue does not hold yet.
 *
 *   npm run 3ook && node tools/new-3ook.js
 *
 * .github/workflows/3ook.yml runs it once a day and starts a rebuild only
 * when the answer is not 0. The number goes to stdout and the titles to
 * stderr, so the workflow can read one and the log keeps both.
 */

const fs = require('fs');
const path = require('path');
const { hasTitle } = require('./adapters/3ook');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'site', 'data');
const FEED = path.join(ROOT, 'cache', '3ook-feed.json');

/** Feed records the import would add. One it would drop must not count, or
 *  that record would start a rebuild every day. */
function newTitles(feed, records) {
  const held = new Set(records.map((r) => r.ref));
  return feed.filter((b) => hasTitle(b) && !held.has(String(b.id)));
}

function readRecords() {
  const shards = fs.readdirSync(DATA).filter((f) => /^3ook\.full\.\d+\.json$/.test(f));
  // None at all would make every title look new; better to stop.
  if (!shards.length) throw new Error('no 3ook.full.*.json in site/data');
  return shards.flatMap((f) => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')));
}

if (require.main === module) {
  const added = newTitles(JSON.parse(fs.readFileSync(FEED, 'utf8')), readRecords());
  for (const b of added) console.error('  new: ' + b.id + '  ' + JSON.stringify(b.name));
  console.log(added.length);
}

module.exports = { newTitles };
