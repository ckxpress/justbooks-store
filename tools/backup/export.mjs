#!/usr/bin/env node
/**
 * Writes what exists only in the live database to one file: members, shelves,
 * orders, messages, added books and covers. backup.yml encrypts and stores it.
 *
 *   node tools/backup/export.mjs <file.ndjson.gz>
 *
 * Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. It only reads.
 *
 * It reads in pages rather than with `wrangler d1 export`, which refuses a
 * database with a full-text index and holds up every other request meanwhile.
 * So the file is not one instant: something written while it runs can be in
 * one table and not yet in another.
 *
 * The logs of this repository are public. Nothing here may print a row, a
 * table's name or a count of members, and errors say only which step failed.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { LEFT_OUT, OWN_BOOKS, isInternal } from './tables.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FORMAT = 1;
const PAGE_BYTES = 4e6;
const MOST_ROWS = 5000;
const TRIES = 4;

const quote = (name) => '"' + name.replace(/"/g, '""') + '"';

/** Runs one SELECT against D1's REST API. */
export function d1(accountId, databaseId, token, send = fetch, wait = 2000) {
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + accountId + '/d1/database/' + databaseId + '/query';
  return async (sql, params = []) => {
    for (let tries = 1; ; tries++) {
      let why;
      try {
        const res = await send(url, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ sql, params }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data && data.success) return data.result[0].results;
        // The codes only: a message can quote the query.
        why = 'HTTP ' + res.status + ((data && data.errors) || []).map((e) => ', code ' + e.code).join('');
      } catch {
        why = 'no answer';
      }
      if (tries === TRIES) throw new Error('Cloudflare refused a query: ' + why);
      await new Promise((done) => setTimeout(done, wait * tries));
    }
  };
}

/** Every row of a table, in pages sized by how big its rows turn out to be. */
async function* rowsOf(query, table, where) {
  const name = quote(table.name);
  const keyed = !/WITHOUT\s+ROWID/i.test(table.sql);
  let size = 20;
  let after = null;
  let seen = 0;
  for (;;) {
    let page;
    const conditions = [where && '(' + where + ')', after !== null && 'rowid > ' + after].filter(Boolean);
    const sql = (limit) => 'SELECT ' + (keyed ? 'rowid AS _at, ' : '') + '* FROM ' + name +
      (conditions.length ? ' WHERE ' + conditions.join(' AND ') : '') +
      (keyed ? ' ORDER BY rowid LIMIT ' + limit : ' LIMIT ' + limit + ' OFFSET ' + seen);
    for (;;) {
      try { page = await query(sql(size)); break; } catch (err) {
        if (size === 1) throw err;
        size = Math.ceil(size / 8); // too much for one answer, perhaps
      }
    }
    if (!page.length) return;
    let bytes = 0;
    for (const row of page) {
      if (keyed) { after = row._at; delete row._at; }
      for (const value of Object.values(row)) {
        // D1 gives a BLOB as a list of numbers. No table kept here has one.
        if (value !== null && typeof value === 'object') throw new Error('a table holds binary data, which this cannot keep yet');
        bytes += typeof value === 'string' ? value.length : 8;
      }
      yield row;
    }
    seen += page.length;
    if (page.length < size) return;
    size = Math.max(1, Math.min(MOST_ROWS, size * 10, Math.floor(PAGE_BYTES / (bytes / page.length || 1))));
  }
}

/** Writes the backup, and returns how many tables it has. */
export async function exportTo(file, query, at = new Date()) {
  const gzip = zlib.createGzip();
  const out = fs.createWriteStream(file, { mode: 0o600 });
  gzip.pipe(out);
  const put = async (line) => { if (!gzip.write(JSON.stringify(line) + '\n')) await once(gzip, 'drain'); };

  const all = await query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type = 'table' DESC, name");
  const kept = (name) => !isInternal(name) && !LEFT_OUT.has(name);
  const tables = all.filter((o) => o.type === 'table' && kept(o.name));
  for (const needed of ['users', 'shelves', 'copies', 'requests', 'payments']) {
    if (!tables.some((t) => t.name === needed)) throw new Error('this is not the live database: its main tables are missing');
  }
  const schema = all.filter((o) => (o.type === 'view' ? !isInternal(o.name) : kept(o.tbl_name) && !isInternal(o.name)));
  await put({ backup: FORMAT, at: at.toISOString(), schema: schema.map(({ type, name, sql }) => ({ type, name, sql })) });

  let rows = 0;
  const books = all.find((o) => o.type === 'table' && o.name === 'books');
  for (const table of books ? [...tables, books] : tables) {
    // `books` has its rowid as a column, and it is how a member's is told apart.
    for await (const row of rowsOf(query, table, table === books ? OWN_BOOKS : '')) {
      await put({ t: table.name, r: row });
      rows++;
    }
  }
  // Last, so that a file cut short is known for one.
  await put({ end: true, rows });
  gzip.end();
  await once(out, 'close');
  return tables.length;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
  if (!file || !token || !account) {
    console.error('usage: CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node tools/backup/export.mjs <file.ndjson.gz>');
    process.exit(2);
  }
  const database = /database_id = "([^"]+)"/.exec(fs.readFileSync(path.join(ROOT, 'workers/search/wrangler.toml'), 'utf8'))[1];
  try {
    await exportTo(file, d1(account, database, token));
    console.log('Read the live database: ' + (fs.statSync(file).size / 1e6).toFixed(1) + ' MB');
  } catch (err) {
    console.error('✗ ' + err.message);
    process.exit(1);
  }
}
